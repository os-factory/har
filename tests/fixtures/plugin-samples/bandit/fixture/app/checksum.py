import hashlib


def etag(body: bytes) -> str:
    # A cache key, not a security boundary: accepted with nosec.
    return hashlib.md5(body).hexdigest()  # nosec B324
