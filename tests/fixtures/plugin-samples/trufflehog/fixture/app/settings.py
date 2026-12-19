import os

# Secrets come from the environment, never from the source.
DATABASE_URL = os.environ["DATABASE_URL"]
API_TOKEN = os.environ.get("API_TOKEN", "")
