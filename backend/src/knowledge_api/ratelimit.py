"""Small in-memory sliding-window rate limiter."""

from __future__ import annotations

import math
import threading
from collections import deque
from dataclasses import dataclass

from knowledge_api.clock import Clock


@dataclass
class _Bucket:
    window_s: float
    hits: deque[float]


class RateLimiter:
    """Thread-safe sliding-window limiter for a single application process."""

    def __init__(self, clock: Clock) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: dict[str, _Bucket] = {}

    def allow(self, key: str, limit: int, window_s: float) -> bool:
        """Consume one permitted hit for ``key``, or refuse when its window is full."""

        if limit < 0:
            raise ValueError("rate limit cannot be negative")
        if not math.isfinite(window_s) or window_s <= 0:
            raise ValueError("rate limit window must be a positive finite number")

        with self._lock:
            now = self._clock.now().timestamp()
            self._prune(now)
            if limit == 0:
                return False

            bucket = self._buckets.get(key)
            if bucket is None:
                bucket = _Bucket(window_s=window_s, hits=deque())
                self._buckets[key] = bucket
            elif bucket.window_s != window_s:
                bucket.window_s = window_s
                self._prune_bucket(bucket, now)

            if len(bucket.hits) >= limit:
                return False
            bucket.hits.append(now)
            return True

    def _prune(self, now: float) -> None:
        expired_keys: list[str] = []
        for key, bucket in self._buckets.items():
            self._prune_bucket(bucket, now)
            if not bucket.hits:
                expired_keys.append(key)
        for key in expired_keys:
            del self._buckets[key]

    @staticmethod
    def _prune_bucket(bucket: _Bucket, now: float) -> None:
        cutoff = now - bucket.window_s
        while bucket.hits and bucket.hits[0] <= cutoff:
            bucket.hits.popleft()
