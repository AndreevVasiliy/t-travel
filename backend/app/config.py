import os

DATABASE_URL = os.environ["DATABASE_URL"]
RABBITMQ_URL = os.environ["RABBITMQ_URL"]
QUEUE_NAME = os.getenv("QUEUE_NAME", "ttravel.trips")
TIME_SCALE = float(os.getenv("TIME_SCALE", "1"))
