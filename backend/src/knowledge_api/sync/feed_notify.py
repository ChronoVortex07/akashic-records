"""In-process wakeups for consumers of the durable per-vault feed."""

from __future__ import annotations

import asyncio


class FeedNotifier:
    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._latest: dict[str, int] = {}
        self._waiters: dict[
            str,
            set[tuple[int, asyncio.Future[int]]],
        ] = {}

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        if self._loop is not None and self._loop is not loop:
            raise RuntimeError("feed notifier is already bound to another event loop")
        self._loop = loop

    def publish(self, vault_id: str, seq: int) -> None:
        """Schedule a wakeup on the bound loop; publishing before binding is a no-op."""

        loop = self._loop
        if loop is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self._deliver, vault_id, seq)
        except RuntimeError:
            # The loop can close between is_closed() and call_soon_threadsafe().
            return

    async def wait(self, vault_id: str, after: int, timeout_s: float) -> int:
        loop = asyncio.get_running_loop()
        if self._loop is not loop:
            raise RuntimeError("feed notifier must be bound to the running event loop")
        latest = self._latest.get(vault_id, after)
        if latest > after:
            return latest

        future: asyncio.Future[int] = loop.create_future()
        waiter = (after, future)
        self._waiters.setdefault(vault_id, set()).add(waiter)
        try:
            return await asyncio.wait_for(asyncio.shield(future), timeout_s)
        except TimeoutError:
            return max(after, self._latest.get(vault_id, after))
        finally:
            waiters = self._waiters.get(vault_id)
            if waiters is not None:
                waiters.discard(waiter)
                if not waiters:
                    del self._waiters[vault_id]
            if not future.done():
                future.cancel()

    def _deliver(self, vault_id: str, seq: int) -> None:
        latest = max(seq, self._latest.get(vault_id, 0))
        self._latest[vault_id] = latest
        for after, future in tuple(self._waiters.get(vault_id, ())):
            if latest > after and not future.done():
                future.set_result(latest)
