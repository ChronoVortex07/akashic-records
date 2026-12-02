"""Bounded, unambiguous URL-encoded forms, without a multipart dependency."""

import re
from urllib.parse import parse_qsl

from fastapi import Request
from starlette.exceptions import HTTPException


async def read_form(request: Request) -> dict[str, str]:
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type != "application/x-www-form-urlencoded":
        raise HTTPException(415)
    raw = await request.body()
    try:
        text = raw.decode("utf-8", errors="strict")
        if re.search(r"%(?![0-9a-fA-F]{2})", text):
            raise ValueError("invalid percent encoding")
        pairs = parse_qsl(text, keep_blank_values=True, strict_parsing=True,
                          encoding="utf-8", errors="strict", max_num_fields=20)
        form = dict(pairs)
        if len(form) != len(pairs):
            raise ValueError("duplicate form field")
    except (UnicodeError, ValueError):
        raise HTTPException(400) from None
    return form
