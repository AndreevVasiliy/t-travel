import asyncio
import uuid
from datetime import datetime, timezone, timedelta

from sqlalchemy import select
from .db import SessionLocal
from .models import ReservationRecord, FaultRecord
from .config import TIME_SCALE

PREFIX = {
    "flight": "FL",
    "hotel": "HT",
    "insurance": "IN",
    "transfer": "TR",
}


async def pause(seconds: float):
    await asyncio.sleep(seconds * TIME_SCALE)


async def get_fault(session, supplier):
    result = await session.execute(
        select(FaultRecord).where(FaultRecord.supplier == supplier)
    )
    fault = result.scalar_one_or_none()
    if fault is None:
        fault = FaultRecord(supplier=supplier, mode="ok", count=0)
        session.add(fault)
        await session.flush()
    mode = fault.mode if fault.count != 0 else "ok"
    if fault.count > 0:
        fault.count -= 1
    return mode


async def book(supplier: str, request_id: str, trip_id: str):
    await pause(1.5)

    async with SessionLocal() as session:
        async with session.begin():
            existing = await session.get(ReservationRecord, request_id)
            if existing:
                return {
                    "status": existing.status,
                    "booking_ref": existing.booking_ref,
                    "reason": existing.reason,
                }

            mode = await get_fault(session, supplier)

            if mode in ("reject", "error500"):
                status = "REJECTED" if mode == "reject" else "ERROR"
                reason = "NO_AVAILABILITY" if mode == "reject" else "500"
                reservation = ReservationRecord(
                    request_id=request_id,
                    trip_id=trip_id,
                    supplier=supplier.upper(),
                    status=status,
                    reason=reason,
                )
                session.add(reservation)
                return {"status": status, "booking_ref": None, "reason": reason}

            booking_ref = f"{PREFIX[supplier]}-{uuid.uuid4().hex[:8].upper()}"
            status = "CONFIRMED"
            reason = None
            confirm_at = None

            if mode == "ambiguous":
                status = "PENDING"
                confirm_at = datetime.now(timezone.utc) + timedelta(seconds=3 * TIME_SCALE)
            elif mode == "timeout":
                confirm_at = datetime.now(timezone.utc)
            elif mode == "slow":
                confirm_at = datetime.now(timezone.utc) + timedelta(seconds=2 * TIME_SCALE)

            reservation = ReservationRecord(
                request_id=request_id,
                trip_id=trip_id,
                supplier=supplier.upper(),
                status=status,
                booking_ref=booking_ref,
                reason=reason,
                confirm_at=confirm_at,
            )
            session.add(reservation)

            result = {
                "status": status,
                "booking_ref": booking_ref,
                "reason": reason,
            }

    if mode == "timeout":
        await pause(3)
        return {"status": "UNKNOWN", "booking_ref": None, "reason": "TIMEOUT"}
    if mode == "ambiguous":
        return {"status": "UNKNOWN", "booking_ref": booking_ref, "reason": "PROCESSING"}
    if mode == "slow":
        await pause(2)
        return {"status": "CONFIRMED", "booking_ref": booking_ref, "reason": None}
    return result


async def check(supplier: str, request_id: str):
    await pause(0.5)

    async with SessionLocal() as session:
        async with session.begin():
            reservation = await session.get(ReservationRecord, request_id)
            if reservation is None:
                return {"status": "NOT_FOUND", "booking_ref": None, "reason": None}

            if reservation.confirm_at and datetime.now(timezone.utc) >= reservation.confirm_at:
                reservation.status = "CONFIRMED"
                reservation.confirm_at = None

            return {
                "status": reservation.status,
                "booking_ref": reservation.booking_ref,
                "reason": reservation.reason,
            }


async def cancel(supplier: str, request_id: str):
    await pause(0.9)

    async with SessionLocal() as session:
        async with session.begin():
            reservation = await session.get(ReservationRecord, request_id)
            if reservation is None:
                return {"status": "NOT_FOUND"}

            if reservation.status == "CANCELLED":
                return {"status": "CANCELLED"}

            mode = await get_fault(session, supplier)
            if mode == "cancel_error":
                raise RuntimeError("Supplier cancellation failed: 500")

            reservation.status = "CANCELLED"
            reservation.confirm_at = None
            return {"status": "CANCELLED"}
