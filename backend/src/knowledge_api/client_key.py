"""The shared, operator-configured client key for authentication rate limits."""

from fastapi import Request

from .config import Settings


def client_key(request: Request, settings: Settings) -> str:
    header = request.headers.get(settings.client_ip_header) if settings.client_ip_header else None
    if header is not None:
        return header.strip()[:64]
    return request.client.host if request.client is not None else "unknown"
