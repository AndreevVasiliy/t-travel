import aio_pika
from .config import RABBITMQ_URL, QUEUE_NAME

_connection = None
_channel = None
_queue = None


async def connect():
    global _connection, _channel, _queue
    _connection = await aio_pika.connect_robust(RABBITMQ_URL)
    _channel = await _connection.channel()
    await _channel.set_qos(prefetch_count=1)
    _queue = await _channel.declare_queue(QUEUE_NAME, durable=True)


async def publish(trip_id: str):
    global _channel, _queue
    if _channel is None or _channel.is_closed:
        await connect()
    await _channel.default_exchange.publish(
        aio_pika.Message(
            body=trip_id.encode(),
            delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
        ),
        routing_key=QUEUE_NAME,
    )


async def close():
    global _connection, _channel, _queue
    if _connection and not _connection.is_closed:
        await _connection.close()
    _connection = _channel = _queue = None
