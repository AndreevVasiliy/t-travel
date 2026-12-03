import asyncio
from datetime import datetime, timezone

from sqlalchemy import select
from .db import SessionLocal
from .models import TripRecord, StepRecord, EventRecord
from .suppliers import book, check, cancel
from .config import TIME_SCALE

MAX_BOOK_ERRORS = 3
MAX_UNKNOWN_CHECKS = 8
MAX_CANCEL_ATTEMPTS = 5

ORDER = ["flight", "hotel", "insurance", "transfer"]


def now():
    return datetime.now(timezone.utc)


async def event(session, trip_id, name, step=None, details=None):
    session.add(EventRecord(
        trip_id=trip_id,
        step=step,
        event=name,
        details=details,
    ))


async def load_trip(session, trip_id):
    trip = await session.get(TripRecord, trip_id)
    if trip is None:
        return None, []
    result = await session.execute(
        select(StepRecord)
        .where(StepRecord.trip_id == trip_id)
        .order_by(StepRecord.id)
    )
    return trip, list(result.scalars().all())


async def process_trip(trip_id):
    async with SessionLocal() as session:
        trip, steps = await load_trip(session, trip_id)
        if trip is None or trip.status in ("CONFIRMED", "CANCELLED"):
            return
        if trip.status == "FAILED":
            return
        if trip.cancel_requested:
            await begin_compensation(trip_id)
            return
        if trip.status == "NEW":
            trip.status = "IN_PROGRESS"
            await event(session, trip_id, "TRIP_STARTED")
            await session.commit()

    for step_type in ORDER:
        async with SessionLocal() as session:
            trip, steps = await load_trip(session, trip_id)
            if trip is None:
                return
            step = next((s for s in steps if s.type == step_type), None)
            if step is None:
                continue
            if trip.cancel_requested:
                break
            if step.status == "CONFIRMED":
                continue
            if step.status in ("FAILED", "CANCELLED"):
                break

        success = await run_step(trip_id, step_type)
        if not success:
            break

    async with SessionLocal() as session:
        trip, steps = await load_trip(session, trip_id)
        if trip is None:
            return
        if trip.cancel_requested or any(s.status == "FAILED" for s in steps):
            should_compensate = True
        elif all(s.status == "CONFIRMED" for s in steps):
            trip.status = "CONFIRMED"
            await event(session, trip_id, "TRIP_CONFIRMED")
            await session.commit()
            return
        else:
            should_compensate = False

    if should_compensate:
        await begin_compensation(trip_id)


async def run_step(trip_id, step_type):
    errors = 0
    unknown_checks = 0

    while True:
        async with SessionLocal() as session:
            trip, steps = await load_trip(session, trip_id)
            if trip is None:
                return False
            step = next((s for s in steps if s.type == step_type), None)
            if step is None or trip.cancel_requested:
                return False

            details = dict(step.details or {})
            supplier = step_type
            hotel_ids = [details.get("hotelId")] + details.get("alternativeHotelIds", [])
            hotel_ids = [x for x in hotel_ids if x]
            hotel_index = int(details.get("hotelIndex", 0))

            request_id = f"{trip_id}:{step_type}"
            if step_type == "hotel" and hotel_ids:
                request_id += f":{hotel_ids[hotel_index]}"

            current_status = step.status
            if current_status in ("BOOKING", "UNKNOWN"):
                action = "check"
            else:
                action = "book"
                step.status = "BOOKING"
                step.attempts += 1
                await event(session, trip_id, "BOOKING_STARTED", step_type)
            await session.commit()

        try:
            if action == "check":
                result = await check(supplier, request_id)
            else:
                result = await book(supplier, request_id, trip_id)
        except Exception as exc:
            errors += 1
            async with SessionLocal() as session:
                trip, steps = await load_trip(session, trip_id)
                step = next((s for s in steps if s.type == step_type), None)
                if step:
                    step.last_error = str(exc)
                    await event(session, trip_id, "BOOKING_ERROR", step_type, str(exc))
                    if errors >= MAX_BOOK_ERRORS:
                        step.status = "FAILED"
                        await session.commit()
                        return False
                await session.commit()
            await asyncio.sleep(0.8 * TIME_SCALE)
            continue

        status = result["status"]

        async with SessionLocal() as session:
            trip, steps = await load_trip(session, trip_id)
            step = next((s for s in steps if s.type == step_type), None)
            if step is None:
                return False

            if status == "CONFIRMED":
                step.status = "CONFIRMED"
                step.booking_ref = result.get("booking_ref")
                step.last_error = None
                await event(session, trip_id, "BOOKING_CONFIRMED", step_type, step.booking_ref)
                await session.commit()
                return True

            if status == "REJECTED":
                details = dict(step.details or {})
                alternatives = details.get("alternativeHotelIds", [])
                index = int(details.get("hotelIndex", 0))
                if step_type == "hotel" and index < len(alternatives):
                    details["hotelIndex"] = index + 1
                    details["hotelId"] = alternatives[index]
                    step.details = details
                    step.status = "PENDING"
                    step.last_error = result.get("reason")
                    await event(session, trip_id, "HOTEL_ALTERNATIVE", step_type, details["hotelId"])
                    await session.commit()
                    continue
                step.status = "FAILED"
                step.last_error = result.get("reason") or "REJECTED"
                await event(session, trip_id, "BOOKING_FAILED", step_type, step.last_error)
                await session.commit()
                return False

            if status == "ERROR":
                errors += 1
                step.last_error = result.get("reason") or "SUPPLIER_ERROR"
                if errors >= MAX_BOOK_ERRORS:
                    step.status = "FAILED"
                    await event(session, trip_id, "BOOKING_FAILED", step_type, step.last_error)
                    await session.commit()
                    return False
                step.status = "PENDING"
                await session.commit()
                await asyncio.sleep(0.8 * TIME_SCALE)
                continue

            if status == "UNKNOWN":
                step.status = "UNKNOWN"
                step.last_error = result.get("reason")
                unknown_checks += 1
                await event(session, trip_id, "BOOKING_UNKNOWN", step_type, step.last_error)
                if unknown_checks >= MAX_UNKNOWN_CHECKS:
                    step.status = "FAILED"
                    step.last_error = "UNKNOWN_TIMEOUT"
                    await event(session, trip_id, "BOOKING_FAILED", step_type, step.last_error)
                    await session.commit()
                    return False
                await session.commit()
                await asyncio.sleep(1 * TIME_SCALE)
                continue

            if status == "NOT_FOUND":
                step.status = "PENDING"
                await session.commit()
                continue

            if status == "PENDING":
                step.status = "UNKNOWN"
                unknown_checks += 1
                if unknown_checks >= MAX_UNKNOWN_CHECKS:
                    step.status = "FAILED"
                    step.last_error = "UNKNOWN_TIMEOUT"
                    await session.commit()
                    return False
                await session.commit()
                await asyncio.sleep(1 * TIME_SCALE)
                continue

            if status == "CANCELLED":
                step.status = "PENDING"
                await session.commit()
                continue

            step.status = "FAILED"
            step.last_error = f"Unexpected supplier status: {status}"
            await session.commit()
            return False


async def begin_compensation(trip_id):
    async with SessionLocal() as session:
        trip, steps = await load_trip(session, trip_id)
        if trip is None or trip.status == "CANCELLED":
            return
        trip.status = "COMPENSATING"
        await event(session, trip_id, "COMPENSATION_STARTED")
        await session.commit()
    await compensate(trip_id)


async def compensate(trip_id):
    failed = False

    for step_type in reversed(ORDER):
        async with SessionLocal() as session:
            trip, steps = await load_trip(session, trip_id)
            if trip is None:
                return
            step = next((s for s in steps if s.type == step_type), None)
            if step is None or step.status == "CANCELLED":
                continue
            if step.status == "PENDING":
                step.status = "CANCELLED"
                step.note = "не бронировалась"
                await session.commit()
                continue
            if step.status == "FAILED" and step.last_error != "UNKNOWN_TIMEOUT":
                continue

            details = dict(step.details or {})
            hotel_ids = [details.get("hotelId")] + details.get("alternativeHotelIds", [])
            hotel_ids = [x for x in hotel_ids if x]
            index = int(details.get("hotelIndex", 0))
            request_id = f"{trip_id}:{step_type}"
            if step_type == "hotel" and hotel_ids:
                request_id += f":{hotel_ids[min(index, len(hotel_ids)-1)]}"

            if not step.booking_ref and step.status != "FAILED":
                step.status = "CANCELLED"
                await session.commit()
                continue

            step.status = "CANCELLING"
            await event(session, trip_id, "CANCELLATION_STARTED", step_type)
            await session.commit()

        cancelled = False
        for attempt in range(MAX_CANCEL_ATTEMPTS):
            try:
                result = await cancel(step_type, request_id)
                if result["status"] in ("CANCELLED", "NOT_FOUND"):
                    cancelled = True
                    break
            except Exception as exc:
                async with SessionLocal() as session:
                    _, steps = await load_trip(session, trip_id)
                    step = next((s for s in steps if s.type == step_type), None)
                    if step:
                        step.last_error = str(exc)
                    await session.commit()
            await asyncio.sleep(1 * TIME_SCALE)

        async with SessionLocal() as session:
            _, steps = await load_trip(session, trip_id)
            step = next((s for s in steps if s.type == step_type), None)
            if step:
                if cancelled:
                    step.status = "CANCELLED"
                    await event(session, trip_id, "CANCELLATION_CONFIRMED", step_type)
                else:
                    step.status = "FAILED"
                    failed = True
                    await event(session, trip_id, "CANCELLATION_FAILED", step_type)
            await session.commit()

    async with SessionLocal() as session:
        trip, steps = await load_trip(session, trip_id)
        if trip:
            trip.status = "FAILED" if failed else "CANCELLED"
            await event(session, trip_id, "COMPENSATION_FAILED" if failed else "TRIP_CANCELLED")
            await session.commit()
