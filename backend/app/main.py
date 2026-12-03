import hashlib
import json
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI, Depends, HTTPException, Header, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .db import engine, get_session, SessionLocal
from .models import Base, TripRecord, StepRecord, EventRecord, FaultRecord, ReservationRecord
from .schemas import TripRequest, FaultRequest
from .queue import connect, publish, close


def iso(value):
    return value.isoformat() if value else None


def serialize_step(step):
    return {
        "type": step.type,
        "status": step.status,
        "bookingRef": step.booking_ref,
        "attempts": step.attempts,
        "details": step.details or {},
        "note": step.note,
        "lastError": step.last_error,
    }


async def trip_data(session, trip):
    result = await session.execute(
        select(StepRecord)
        .where(StepRecord.trip_id == trip.trip_id)
        .order_by(StepRecord.id)
    )
    steps = result.scalars().all()
    return {
        "tripId": trip.trip_id,
        "status": trip.status,
        "customer": trip.customer,
        "cancelRequested": trip.cancel_requested,
        "steps": [serialize_step(s) for s in steps],
        "createdAt": iso(trip.created_at),
        "updatedAt": iso(trip.updated_at),
    }


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    async with SessionLocal() as session:
        async with session.begin():
            for supplier in ("flight", "hotel", "insurance", "transfer"):
                if await session.get(FaultRecord, supplier) is None:
                    session.add(FaultRecord(supplier=supplier, mode="ok", count=0))

    await connect()
    yield
    await close()
    await engine.dispose()


app = FastAPI(title="T-Travel API", version="1.0.0", lifespan=lifespan)


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/api/v1/trips", status_code=202)
async def create_trip(
    body: TripRequest,
    idempotency_key: str = Header(..., alias="Idempotency-Key"),
    session: AsyncSession = Depends(get_session),
):
    if not 8 <= len(idempotency_key) <= 128:
        raise HTTPException(400, "Idempotency-Key must contain 8-128 characters")

    payload = body.model_dump(by_alias=True, mode="json", exclude_none=True)
    body_hash = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()

    existing = await session.scalar(
        select(TripRecord).where(TripRecord.idempotency_key == idempotency_key)
    )
    if existing:
        if existing.body_hash != body_hash:
            raise HTTPException(409, "Idempotency key already used with another request")
        return {"tripId": existing.trip_id, "status": existing.status, "duplicate": True}

    trip_id = str(uuid.uuid4())
    trip = TripRecord(
        trip_id=trip_id,
        idempotency_key=idempotency_key,
        body_hash=body_hash,
        request=payload,
        customer=payload["customer"],
        status="NEW",
        cancel_requested=False,
    )
    session.add(trip)
    await session.flush()

    for step_type in ("flight", "hotel", "insurance", "transfer"):
        details = payload.get(step_type)
        if details:
            session.add(StepRecord(
                trip_id=trip_id,
                type=step_type,
                status="PENDING",
                attempts=0,
                details=details,
            ))

    session.add(EventRecord(
        trip_id=trip_id,
        event="CREATED",
        details="Trip created",
    ))
    await session.commit()

    try:
        await publish(trip_id)
    except Exception:
        # Worker recovery will pick up this NEW trip after restart.
        pass

    return {"tripId": trip_id, "status": "NEW", "duplicate": False}


@app.get("/api/v1/trips")
async def list_trips(
    limit: int = Query(20, ge=1, le=100),
    session: AsyncSession = Depends(get_session),
):
    result = await session.execute(
        select(TripRecord).order_by(TripRecord.created_at.desc()).limit(limit)
    )
    return [
        {
            "tripId": trip.trip_id,
            "idempotencyKey": trip.idempotency_key,
            "status": trip.status,
            "createdAt": iso(trip.created_at),
        }
        for trip in result.scalars().all()
    ]


@app.get("/api/v1/trips/{trip_id}")
async def get_trip(trip_id: str, session: AsyncSession = Depends(get_session)):
    trip = await session.get(TripRecord, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    return await trip_data(session, trip)


@app.get("/api/v1/trips/{trip_id}/events")
async def get_events(trip_id: str, session: AsyncSession = Depends(get_session)):
    if not await session.get(TripRecord, trip_id):
        raise HTTPException(404, "Trip not found")

    result = await session.execute(
        select(EventRecord)
        .where(EventRecord.trip_id == trip_id)
        .order_by(EventRecord.id)
    )
    return [
        {
            "at": iso(event.at),
            "step": event.step,
            "event": event.event,
            "details": event.details,
        }
        for event in result.scalars().all()
    ]


@app.post("/api/v1/trips/{trip_id}/cancel")
async def cancel_trip(trip_id: str, session: AsyncSession = Depends(get_session)):
    trip = await session.get(TripRecord, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.status not in ("NEW", "IN_PROGRESS", "CONFIRMED", "COMPENSATING"):
        raise HTTPException(409, "Trip cannot be cancelled in its current state")

    trip.cancel_requested = True
    trip.updated_at = datetime.now(timezone.utc)
    session.add(EventRecord(trip_id=trip_id, event="CANCEL_REQUESTED"))
    await session.commit()

    if trip.status == "CONFIRMED":
        trip.status = "COMPENSATING"
        await session.commit()

    try:
        await publish(trip_id)
    except Exception:
        pass

    return {"tripId": trip_id, "status": trip.status, "cancelRequested": True}


@app.post("/api/v1/trips/{trip_id}/retry-compensation")
async def retry_compensation(trip_id: str, session: AsyncSession = Depends(get_session)):
    trip = await session.get(TripRecord, trip_id)
    if not trip:
        raise HTTPException(404, "Trip not found")
    if trip.status != "FAILED":
        raise HTTPException(409, "Only FAILED trips can retry compensation")

    trip.status = "COMPENSATING"
    trip.cancel_requested = True
    trip.updated_at = datetime.now(timezone.utc)
    session.add(EventRecord(trip_id=trip_id, event="COMPENSATION_RETRY"))
    await session.commit()

    try:
        await publish(trip_id)
    except Exception:
        pass

    return {"tripId": trip_id, "status": "COMPENSATING"}


@app.get("/api/v1/demo/faults")
async def get_faults(session: AsyncSession = Depends(get_session)):
    result = await session.execute(select(FaultRecord))
    faults = {
        fault.supplier: {"mode": fault.mode, "count": fault.count}
        for fault in result.scalars().all()
    }
    for supplier in ("flight", "hotel", "insurance", "transfer"):
        faults.setdefault(supplier, {"mode": "ok", "count": 0})
    return faults


@app.post("/api/v1/demo/faults")
async def set_fault(body: FaultRequest, session: AsyncSession = Depends(get_session)):
    fault = await session.get(FaultRecord, body.supplier)
    if fault is None:
        fault = FaultRecord(supplier=body.supplier)
        session.add(fault)

    fault.mode = body.mode
    fault.count = body.count
    await session.commit()
    return {"supplier": body.supplier, "mode": body.mode, "count": body.count}


@app.post("/api/v1/demo/reset-faults")
async def reset_faults(session: AsyncSession = Depends(get_session)):
    result = await session.execute(select(FaultRecord))
    for fault in result.scalars().all():
        fault.mode = "ok"
        fault.count = 0
    await session.commit()
    return {"status": "ok"}


@app.get("/api/v1/demo/supplier-reservations")
async def get_reservations(session: AsyncSession = Depends(get_session)):
    result = await session.execute(
        select(ReservationRecord).order_by(ReservationRecord.request_id)
    )
    reservations = {
        name: {"total": 0, "items": []}
        for name in ("flight", "hotel", "insurance", "transfer")
    }

    for item in result.scalars().all():
        name = item.supplier.lower()
        if name not in reservations:
            continue
        reservations[name]["total"] += 1
        reservations[name]["items"].append({
            "requestId": item.request_id,
            "status": item.status,
            "bookingRef": item.booking_ref,
            "reason": item.reason,
            "tripId": item.trip_id,
        })

    return reservations
