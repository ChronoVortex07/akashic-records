from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Callable

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient

import knowledge_api.app as app_module
import knowledge_api.sync.kicks as kicks_module
from knowledge_api import cli
from knowledge_api.accounts.models import Role
from knowledge_api.accounts.sessions import SessionService
from knowledge_api.app import create_app
from knowledge_api.audit import AuditLog
from knowledge_api.clock import Clock, SystemClock, format_utc
from knowledge_api.config import Settings
from knowledge_api.credentials import hash_credential, new_credential
from knowledge_api.db import Database
from knowledge_api.guards import WEB_SESSION_COOKIE
from knowledge_api.sync.kicks import drain_kicks
from knowledge_api.sync.sync_client import SyncUnavailable, UnixSyncClient
from knowledge_api.web.security import csrf_token
from tests.conftest import FakeClock, make_share
from tests.test_accounts import insert_user
from tests.test_api_v2 import _auth, _exchange, _user


USER_ID = "01" * 16
SESSION_ID = "02" * 16
NODE_ID = "03" * 16
VAULT_ID = "10" * 16


@pytest.mark.parametrize("role", ["viewer", "manager"])
@pytest.mark.parametrize("retry", [False, True], ids=["request-drain", "retry"])
def test_user_root_drained_to_sync_server(
    settings: Settings, tmp_path: Path, database: Database,
    kick_clock: ControlledKickClock, monkeypatch: pytest.MonkeyPatch,
    role: str, retry: bool,
) -> None:
    clock = kick_clock
    sync = RecordingSyncClient(clock, fail_first=retry)
    local = FakeLocalTarget()
    app = create_app(_sync_settings(settings, tmp_path), clock=clock, sync_client=sync, local=local)
    committed = record_share_commit(app, clock, monkeypatch)
    with TestClient(app) as client:
        owner = _exchange(client, app, _user(app, "04" * 16))
        member = _user(app, USER_ID)
        app.tree_service.create_vault(owner.user.id, owner.device_session_id, VAULT_ID, "Shared")
        make_share(database, VAULT_ID, member.id, "editor")
        response = client.put(
            f"/v2/vaults/{VAULT_ID}/people/{member.id}",
            headers=_auth(owner.access_token), json={"role": role},
        )
        assert response.status_code == 200, response.text
        assert len(committed) == 1
        # The request must attempt delivery itself; only failures need the live retry loop.
        assert len(sync.calls) == 1
        assert bool(sync.delivered_at) is not retry
        assert client.portal is not None
        client.portal.call(clock.run_until, lambda: bool(sync.delivered_at))
        assert sync.delivered_at, "the application's kick loop never delivered the share change"
        assert 0 < sync.delivered_at[0] - committed[0] <= 5
        expected = [("user_root", f"{member.id}:{VAULT_ID}")] * (2 if retry else 1)
        assert sync.calls == local.calls == expected
        with database.connect() as conn:
            row = conn.execute("SELECT attempts, done_at FROM kick_outbox").fetchone()
        assert row["attempts"] == int(retry) and row["done_at"] is not None
        assert drain_kicks(database, sync, clock, local) == 0
        assert sync.calls == local.calls == expected


class ControlledKickClock(FakeClock):
    """One elapsed-time source for outbox dates, drain deadlines, and app scheduling."""

    def __init__(self) -> None:
        super().__init__()
        self.started = self.now()
        self.sleepers: dict[asyncio.Task, tuple[float, asyncio.Future]] = {}
        self.scheduled = asyncio.Event()

    def monotonic(self) -> float:
        return (self.now() - self.started).total_seconds()

    async def sleep(self, seconds: float) -> None:
        task = asyncio.current_task()
        assert task is not None
        future = asyncio.get_running_loop().create_future()
        self.sleepers[task] = (self.monotonic() + seconds, future)
        self.scheduled.set()
        try:
            await future
        finally:
            self.sleepers.pop(task)

    async def run_until(self, observed: Callable[[], bool]) -> None:
        # Run actual periodic tasks at their requested wakeups, including the DB
        # next_attempt_at filter. Ten virtual seconds lets late delivery be observed
        # and rejected by the five-second assertion instead of hanging on receive.
        limit = self.monotonic() + 10
        while not observed() and self.monotonic() < limit:
            assert self.sleepers, "no application retry task is scheduled"
            next_due = min(due for due, _ in self.sleepers.values())
            self.advance(max(0, min(next_due, limit) - self.monotonic()))
            ready = {
                task: sleeper for task, sleeper in self.sleepers.items()
                if sleeper[0] <= self.monotonic()
            }
            for _, future in ready.values():
                future.set_result(None)
            # A tick is complete only when the real threadpool drain has finished
            # and its periodic task has scheduled its next sleep.
            while any(
                not task.done() and (task not in self.sleepers or self.sleepers[task] is sleeper)
                for task, sleeper in ready.items()
            ):
                self.scheduled.clear()
                await asyncio.wait_for(self.scheduled.wait(), timeout=2)


@pytest.fixture
def kick_clock(monkeypatch: pytest.MonkeyPatch) -> ControlledKickClock:
    clock = ControlledKickClock()
    # Patch only these module references, leaving the test client's event loop and
    # cancellation/watchdog timers on real time. Production scheduling stays intact.
    monkeypatch.setattr(app_module, "asyncio", SimpleNamespace(**{**vars(asyncio), "sleep": clock.sleep}))
    monkeypatch.setattr(kicks_module, "time", SimpleNamespace(monotonic=clock.monotonic, sleep=clock.advance))
    return clock


def record_share_commit(app, clock: ControlledKickClock, monkeypatch: pytest.MonkeyPatch) -> list[float]:
    committed: list[float] = []
    set_role = app.share_service.set_role

    def recorded(*args):
        result = set_role(*args)
        # set_role has exited Database.connect(), which commits the transaction.
        committed.append(clock.monotonic())
        return result

    monkeypatch.setattr(app.share_service, "set_role", recorded)
    return committed


@dataclass
class FakeSyncClient:
    fail: bool = False
    calls: list[tuple[str, str]] = field(default_factory=list)
    timeouts: list[float | None] = field(default_factory=list)

    def kick(
        self,
        kind: str,
        target_id: str,
        *,
        timeout: float | None = None,
    ) -> None:
        self.calls.append((kind, target_id))
        self.timeouts.append(timeout)
        if self.fail:
            raise SyncUnavailable

    def replace_text(self, node_id: str, text: str, *, user_id: str, session_id: str) -> str:
        raise AssertionError("replace_text was not expected")

    def flush(self, node_id: str) -> str:
        raise AssertionError("flush was not expected")

    def flush_dirty(self, node_ids: Sequence[str], *, timeout: float) -> None:
        raise AssertionError("flush_dirty was not expected")


@dataclass
class FakeLocalTarget:
    calls: list[tuple[str, str]] = field(default_factory=list)

    def close_matching(self, kind: str, target_id: str) -> None:
        self.calls.append((kind, target_id))


class RecordingSyncClient(FakeSyncClient):
    def __init__(self, clock: ControlledKickClock, *, fail_first: bool) -> None:
        super().__init__()
        self.clock = clock
        self.fail_first = fail_first
        self.delivered_at: list[float] = []

    def kick(self, kind: str, target_id: str, *, timeout: float | None = None) -> None:
        super().kick(kind, target_id, timeout=timeout)
        # Model transport elapsed time before observing successful receipt.
        self.clock.advance(0.125)
        if self.fail_first and len(self.calls) == 1:
            raise SyncUnavailable
        self.delivered_at.append(self.clock.monotonic())


def _enqueue(
    database: Database,
    clock: Clock,
    *,
    kind: str = "session",
    target_id: str = SESSION_ID,
    age_s: float = 0,
) -> int:
    created = format_utc(clock.now() - timedelta(seconds=age_s))
    with database.connect() as conn:
        cursor = conn.execute(
            """INSERT INTO kick_outbox
               (kind, target_id, created_at, next_attempt_at)
               VALUES (?, ?, ?, ?)""",
            (kind, target_id, created, created),
        )
        assert cursor.lastrowid is not None
        return cursor.lastrowid


def test_drain_kicks_sends_oldest_first_and_marks_success_done(
    database: Database,
    clock: FakeClock,
) -> None:
    _enqueue(database, clock, kind="user", target_id=USER_ID, age_s=2)
    _enqueue(database, clock, kind="session", target_id=SESSION_ID, age_s=1)
    client = FakeSyncClient()
    local = FakeLocalTarget()

    assert drain_kicks(database, client, clock, local) == 2

    assert client.calls == [("user", USER_ID), ("session", SESSION_ID)]
    assert local.calls == client.calls
    with database.connect() as conn:
        rows = conn.execute(
            "SELECT attempts, done_at FROM kick_outbox ORDER BY id"
        ).fetchall()
    assert [(row["attempts"], row["done_at"] is not None) for row in rows] == [
        (0, True),
        (0, True),
    ]


@pytest.mark.parametrize("kind", ["user_root", "user_vault"])
def test_both_root_kick_spellings_drain_to_local_and_relay_targets(
    database: Database,
    clock: FakeClock,
    kind: str,
) -> None:
    target_id = f"{USER_ID}:{VAULT_ID}"
    _enqueue(database, clock, kind=kind, target_id=target_id)
    client = FakeSyncClient()
    local = FakeLocalTarget()

    assert drain_kicks(database, client, clock, local) == 1
    assert local.calls == [(kind, target_id)]
    assert client.calls == [(kind, target_id)]


def test_drain_kicks_failure_uses_exponential_retry_backoff(
    database: Database,
    clock: FakeClock,
) -> None:
    row_id = _enqueue(database, clock)
    client = FakeSyncClient(fail=True)

    assert drain_kicks(database, client, clock) == 0
    with database.connect() as conn:
        row = conn.execute(
            "SELECT attempts, next_attempt_at, done_at FROM kick_outbox WHERE id = ?",
            (row_id,),
        ).fetchone()
    assert row["attempts"] == 1
    assert row["next_attempt_at"] == format_utc(clock.now() + timedelta(seconds=2))
    assert row["done_at"] is None

    client.fail = False
    clock.advance(1)
    assert drain_kicks(database, client, clock) == 0
    clock.advance(1)
    assert drain_kicks(database, client, clock) == 1
    assert client.calls == [
        ("session", SESSION_ID),
        ("session", SESSION_ID),
    ]


def test_drain_kicks_gives_up_unsent_after_360_seconds(
    database: Database,
    clock: FakeClock,
) -> None:
    row_id = _enqueue(database, clock, age_s=361)
    with database.connect() as conn:
        conn.execute(
            "UPDATE kick_outbox SET next_attempt_at = ? WHERE id = ?",
            (format_utc(clock.now() + timedelta(seconds=30)), row_id),
        )
    client = FakeSyncClient()
    local = FakeLocalTarget()

    assert drain_kicks(database, client, clock, local) == 1

    assert client.calls == [] and local.calls == []
    with database.connect() as conn:
        row = conn.execute(
            "SELECT done_at FROM kick_outbox WHERE id = ?", (row_id,)
        ).fetchone()
    assert row["done_at"] == format_utc(clock.now())


def test_drain_kicks_has_no_write_transaction_open_during_client_call(
    database: Database,
    clock: FakeClock,
) -> None:
    _enqueue(database, clock)

    class LockCheckingClient(FakeSyncClient):
        def kick(
            self,
            kind: str,
            target_id: str,
            *,
            timeout: float | None = None,
        ) -> None:
            with database.connect() as connection:
                connection.execute("PRAGMA busy_timeout=0")
                connection.execute("BEGIN IMMEDIATE")
            super().kick(kind, target_id, timeout=timeout)

    client = LockCheckingClient()

    assert drain_kicks(database, client, clock) == 1
    assert client.calls == [("session", SESSION_ID)]


def _insert_session(database: Database, now: datetime) -> None:
    stamp = format_utc(now)
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, 'owner@example.com', 'Owner', 'owner', 'active',
                       'default', 4096, 0, ?, ?)""",
            (USER_ID, stamp, stamp),
        )
        conn.execute(
            """INSERT INTO device_sessions
               (id, user_id, name, platform, created_at, last_seen_at, expires_at)
               VALUES (?, ?, 'Phone', 'android', ?, ?, ?)""",
            (
                SESSION_ID,
                USER_ID,
                stamp,
                stamp,
                format_utc(now + timedelta(days=1)),
            ),
        )


def test_session_service_sign_out_leads_to_exactly_one_kick_after_one_drain(
    database: Database,
) -> None:
    clock = SystemClock()
    _insert_session(database, clock.now())
    service = SessionService(database, AuditLog(database, clock), clock)
    client = FakeSyncClient()

    service.sign_out(SESSION_ID)

    assert drain_kicks(database, client, clock) == 1
    assert client.calls == [("session", SESSION_ID)]
    assert drain_kicks(database, client, clock) == 0
    assert client.calls == [("session", SESSION_ID)]


def _write_pass_key(path: Path) -> None:
    path.write_bytes(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )


def _sync_settings(settings: Settings, tmp_path: Path) -> Settings:
    internal_secret = tmp_path / "internal.secret"
    internal_secret.write_bytes(bytes(range(16)) + bytes(range(0x80, 0x90)))
    pass_key = tmp_path / "pass-key.pem"
    _write_pass_key(pass_key)
    return replace(
        settings,
        internal_socket=tmp_path / "kapi.sock",
        sync_socket=tmp_path / "sync.sock",
        internal_secret_file=internal_secret,
        pass_signing_key_file=pass_key,
        sync_url="wss://sync.example.test",
    )


def test_sign_out_response_arrives_after_the_kick(
    settings: Settings,
    tmp_path: Path,
) -> None:
    configured = _sync_settings(settings, tmp_path)
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    now = datetime.now(UTC)
    _insert_session(database, now)
    access = new_credential("kat")
    with database.connect() as conn:
        conn.execute(
            "INSERT INTO access_tokens(hash, device_session_id, expires_at) VALUES (?, ?, ?)",
            (
                hash_credential(access.plaintext),
                SESSION_ID,
                format_utc(now + timedelta(hours=1)),
            ),
        )
    sync = FakeSyncClient()
    app = create_app(configured, sync_client=sync)

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.post(
            "/v2/auth/sign-out",
            headers={"Authorization": f"Bearer {access.plaintext}"},
        )
        calls_when_response_arrived = list(sync.calls)

    assert response.status_code == 200
    assert calls_when_response_arrived == [("session", SESSION_ID)]


def test_slow_older_backlog_does_not_delay_current_request_kick(
    settings: Settings,
    tmp_path: Path,
) -> None:
    configured = _sync_settings(settings, tmp_path)
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    clock = SystemClock()
    _insert_session(database, clock.now())
    older_targets = ("04" * 16, "05" * 16)
    for target in older_targets:
        _enqueue(database, clock, target_id=target, age_s=10)
    access = new_credential("kat")
    with database.connect() as conn:
        conn.execute(
            "INSERT INTO access_tokens(hash, device_session_id, expires_at) VALUES (?, ?, ?)",
            (
                hash_credential(access.plaintext),
                SESSION_ID,
                format_utc(clock.now() + timedelta(hours=1)),
            ),
        )

    class SlowBacklogClient(FakeSyncClient):
        def kick(
            self,
            kind: str,
            target_id: str,
            *,
            timeout: float | None = None,
        ) -> None:
            if target_id in older_targets:
                time.sleep(1.6)
            super().kick(kind, target_id, timeout=timeout)

    sync = SlowBacklogClient()
    app = create_app(configured, sync_client=sync)

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.post(
            "/v2/auth/sign-out",
            headers={"Authorization": f"Bearer {access.plaintext}"},
        )
        calls_when_response_arrived = list(sync.calls)

    assert response.status_code == 200
    assert calls_when_response_arrived == [("session", SESSION_ID)]


def test_admin_suspension_delivers_user_kick_before_response(
    settings: Settings,
    tmp_path: Path,
) -> None:
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    sync = FakeSyncClient()
    app = create_app(configured, sync_client=sync)
    admin = insert_user(app.database, app.clock, "admin", role=Role.ADMIN)
    member = insert_user(app.database, app.clock, "member")
    cookie, _ = app.session_service.start_web_session(admin.id)
    session = app.session_service.get_web_session(cookie)
    assert session is not None

    with TestClient(
        app,
        base_url="https://accounts.example",
        raise_server_exceptions=False,
    ) as client:
        response = client.post(
            f"/admin/users/{member.id}/suspend",
            data={"csrf": csrf_token(session)},
            headers={"Cookie": f"{WEB_SESSION_COOKIE}={cookie}"},
            follow_redirects=False,
        )
        calls_when_response_arrived = list(sync.calls)

    assert response.status_code == 303
    assert ("user", member.id) in calls_when_response_arrived


def test_failing_request_kick_warns_and_remains_pending_for_loop(
    settings: Settings,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    configured = _sync_settings(settings, tmp_path)
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    clock = SystemClock()
    _insert_session(database, clock.now())
    access = new_credential("kat")
    with database.connect() as conn:
        conn.execute(
            "INSERT INTO access_tokens(hash, device_session_id, expires_at) VALUES (?, ?, ?)",
            (
                hash_credential(access.plaintext),
                SESSION_ID,
                format_utc(clock.now() + timedelta(hours=1)),
            ),
        )
    app = create_app(configured, sync_client=FakeSyncClient(fail=True))

    with caplog.at_level(logging.WARNING, logger="knowledge_api"):
        with TestClient(app, raise_server_exceptions=False) as client:
            response = client.post(
                "/v2/auth/sign-out",
                headers={"Authorization": f"Bearer {access.plaintext}"},
            )

    with database.connect() as conn:
        row = conn.execute(
            """SELECT attempts, done_at FROM kick_outbox
               WHERE kind = 'session' AND target_id = ?""",
            (SESSION_ID,),
        ).fetchone()
    assert response.status_code == 200
    assert row["attempts"] == 1 and row["done_at"] is None
    assert "kick delivery pending (delivered=0 pending=1)" in caplog.messages
    assert SESSION_ID not in " ".join(caplog.messages)


def test_request_deadline_holds_when_client_sleeps_longer_than_three_seconds(
    settings: Settings,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    configured = _sync_settings(settings, tmp_path)
    database = Database(configured.data_dir / "akashic.db")
    database.migrate()
    clock = SystemClock()
    _insert_session(database, clock.now())
    access = new_credential("kat")
    with database.connect() as conn:
        conn.execute(
            "INSERT INTO access_tokens(hash, device_session_id, expires_at) VALUES (?, ?, ?)",
            (
                hash_credential(access.plaintext),
                SESSION_ID,
                format_utc(clock.now() + timedelta(hours=1)),
            ),
        )

    class SleepingClient(FakeSyncClient):
        finished = threading.Event()

        def kick(
            self,
            kind: str,
            target_id: str,
            *,
            timeout: float | None = None,
        ) -> None:
            self.calls.append((kind, target_id))
            self.timeouts.append(timeout)
            time.sleep(3.4)
            self.finished.set()

    sync = SleepingClient()
    app = create_app(configured, sync_client=sync)

    with caplog.at_level(logging.WARNING, logger="knowledge_api"):
        with TestClient(app, raise_server_exceptions=False) as client:
            started = time.monotonic()
            response = client.post(
                "/v2/auth/sign-out",
                headers={"Authorization": f"Bearer {access.plaintext}"},
            )
            elapsed = time.monotonic() - started
            assert not sync.finished.is_set()
            assert sync.finished.wait(1)

    assert response.status_code == 200
    assert elapsed < 3.3
    assert sync.timeouts and sync.timeouts[0] is not None
    assert 0 < sync.timeouts[0] <= 3.0
    assert "kick delivery pending (delivered=0 pending=1)" in caplog.messages


def test_unix_sync_client_uses_expected_internal_requests_and_wraps_failures(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    observed: dict[str, object] = {}

    class Response:
        status_code = 200
        def raise_for_status(self) -> None:
            if observed.get("fail"):
                raise RuntimeError("request body must never escape")

        def json(self):
            default = (
                {"text": "previous value"}
                if str(observed.get("last_path", "")).endswith("/flush")
                else {"previous_text": "previous value"}
            )
            payload = observed.get("response_json", default)
            if isinstance(payload, Exception):
                raise payload
            return payload

    class Client:
        def __init__(self, **kwargs):
            observed["client_kwargs"] = kwargs

        def post(self, path: str, **kwargs):
            observed["last_path"] = path
            observed.setdefault("posts", []).append((path, kwargs))
            return Response()

    import knowledge_api.sync.sync_client as sync_client_module

    binary_secret = bytes(range(16)) + bytes(range(0x80, 0x90))
    monkeypatch.setattr(cli.secrets, "token_bytes", lambda length: binary_secret)
    secret_file = tmp_path / "internal.secret"
    assert cli.main(["secret", "init", "--path", str(secret_file)]) == 0
    capsys.readouterr()
    monkeypatch.setattr(sync_client_module.httpx2, "Client", Client)
    client = UnixSyncClient(tmp_path / "sync.sock", secret_file.read_bytes())

    client.kick("session", SESSION_ID)
    client.kick("user", USER_ID, timeout=1.25)
    client.kick("user_root", f"{USER_ID}:{VAULT_ID}")
    client.kick("user_vault", f"{USER_ID}:{VAULT_ID}")
    assert client.flush(NODE_ID) == "previous value"
    assert client.replace_text(NODE_ID, "replacement", user_id=USER_ID, session_id=SESSION_ID) == "previous value"
    observed["response_json"] = {}
    assert client.flush_dirty((NODE_ID, "04" * 16), timeout=1.75) is None

    kwargs = observed["client_kwargs"]
    assert kwargs["timeout"] == 3.0
    assert kwargs["base_url"] == "http://sync.internal"
    assert kwargs["headers"]["Authorization"] == "Bearer " + binary_secret.hex()
    assert observed["posts"] == [
        ("/kick", {"json": {"kind": "session", "id": SESSION_ID}}),
        (
            "/kick",
            {"json": {"kind": "user", "id": USER_ID}, "timeout": 1.25},
        ),
        ("/kick", {"json": {"kind": "user_root", "id": f"{USER_ID}:{VAULT_ID}"}}),
        ("/kick", {"json": {"kind": "user_root", "id": f"{USER_ID}:{VAULT_ID}"}}),
        (
            f"/documents/{NODE_ID}/flush",
            {},
        ),
        (
            f"/documents/{NODE_ID}/replace-text",
            {"json": {"text": "replacement", "user_id": USER_ID, "session_id": SESSION_ID}},
        ),
        (
            "/documents/flush-dirty",
            {"json": {"node_ids": [NODE_ID, "04" * 16]}, "timeout": 1.75},
        ),
    ]

    observed["fail"] = True
    with pytest.raises(SyncUnavailable) as failure:
        client.kick("session", SESSION_ID)
    assert "request body" not in str(failure.value)
    with pytest.raises(SyncUnavailable):
        client.flush_dirty([NODE_ID], timeout=1.0)

    observed["fail"] = False
    for invalid in (None, [], {"extra": True}, ValueError("not JSON")):
        observed["response_json"] = invalid
        with pytest.raises(SyncUnavailable):
            client.flush_dirty([NODE_ID], timeout=1.0)
    observed["response_json"] = {}
    Response.status_code = 202
    with pytest.raises(SyncUnavailable):
        client.flush_dirty([NODE_ID], timeout=1.0)
    Response.status_code = 200
    for invalid in (
        None,
        {},
        {"previous_text": 1},
        {"previous_text": "value", "extra": True},
        ValueError("not JSON"),
    ):
        observed["response_json"] = invalid
        with pytest.raises(SyncUnavailable):
            client.replace_text(NODE_ID, "replacement", user_id=USER_ID, session_id=SESSION_ID)
