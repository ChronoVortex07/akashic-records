"""Small in-memory sliding-window rate limiter."""

from __future__ import annotations

import math
import threading
from collections import deque
from dataclasses import dataclass

from knowledge_api.clock import Clock


@dataclass
class _Bucket:
    hits: deque[float]


class RateLimiter:
    """Thread-safe sliding-window limiter for a single application process."""

    def __init__(self, clock: Clock) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: dict[tuple[str, int, float], _Bucket] = {}

    def allow(self, key: str, limit: int, window_s: float) -> bool:
        """Consume a hit in the independent ``(key, limit, window_s)`` bucket."""

        if limit < 0:
            raise ValueError("rate limit cannot be negative")
        if not math.isfinite(window_s) or window_s <= 0:
            raise ValueError("rate limit window must be a positive finite number")

        with self._lock:
            now = self._clock.now().timestamp()
            self._prune(now)
            if limit == 0:
                return False

            policy = (key, limit, window_s)
            bucket = self._buckets.get(policy)
            if bucket is None:
                bucket = _Bucket(hits=deque())
                self._buckets[policy] = bucket

            if len(bucket.hits) >= limit:
                return False
            bucket.hits.append(now)
            return True

    def _prune(self, now: float) -> None:
        expired_policies: list[tuple[str, int, float]] = []
        for policy, bucket in self._buckets.items():
            self._prune_bucket(bucket, now, window_s=policy[2])
            if not bucket.hits:
                expired_policies.append(policy)
        for policy in expired_policies:
            del self._buckets[policy]

    @staticmethod
    def _prune_bucket(bucket: _Bucket, now: float, *, window_s: float) -> None:
        cutoff = now - window_s
        while bucket.hits and bucket.hits[0] <= cutoff:
            bucket.hits.popleft()
