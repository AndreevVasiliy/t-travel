import asyncio
import logging
import aio_pika
from sqlalchemy import select

from .queue import connect, close
from .config import RABBITMQ_URL, QUEUE_NAME
from .db import SessionLocal
from .models import Base, TripRecord
from .db import engine
from .orchestrator import process_trip, compensate

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("ttravel-worker")


async def recover():
    async with SessionLocal() as session:
        result = await session.execute(
            select(TripRecord.trip_id, TripRecord.status)
            .where(TripRecord.status.in_(["NEW", "IN_PROGRESS", "COMPENSATING"]))
        )
        trips = result.all()

    connection = await aio_pika.connect_robust(RABBITMQ_URL)
    async with connection:
        channel = await connection.channel()
        queue = await channel.declare_queue(QUEUE_NAME, durable=True)
        for trip_id, status in trips:
            await channel.default_exchange.publish(
                aio_pika.Message(
                    body=trip_id.encode(),
                    delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                ),
                routing_key=QUEUE_NAME,
            )
            log.info("Recovery queued: %s (%s)", trip_id, status)


async def main():
    await engine.begin().__aenter__() if False else asyncio.sleep(0)
    await connect()
    await recover()

    connection = await aio_pika.connect_robust(RABBITMQ_URL)
    channel = await connection.channel()
    await channel.set_qos(prefetch_count=1)
    queue = await channel.declare_queue(QUEUE_NAME, durable=True)

    async with queue.iterator() as iterator:
        async for message in iterator:
            async with message.process(requeue=True):
                trip_id = message.body.decode()
                log.info("Processing trip %s", trip_id)
                async with SessionLocal() as session:
                    trip = await session.get(TripRecord, trip_id)
                    status = trip.status if trip else None

                if status == "COMPENSATING":
                    await compensate(trip_id)
                else:
                    await process_trip(trip_id)

                log.info("Finished trip %s", trip_id)


if __name__ == "__main__":
    asyncio.run(main())
