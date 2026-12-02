from __future__ import annotations

import base64
import hashlib
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import FrozenInstanceError, replace
from datetime import timedelta
from pathlib import Path

import pytest

from knowledge_api.accounts import sessions
from knowledge_api.accounts.models import Role, UserStatus
from knowledge_api.accounts.service import AccountService
from knowledge_api.accounts.sessions import SessionError, SessionService
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.credentials import format_user_code, hash_credential, looks_like, new_credential
from knowledge_api.db import Database
from tests.conftest import FakeClock
from tests.test_accounts import insert_user

VERIFIER = "a" * 43
SESSION_SECONDS = 90 * 24 * 60 * 60


class FakeTimer:
    def __init__(self, interval, function):
        self.interval = interval
        self.function = function
        self.daemon = False
        self.started = False
        self.cancelled = False
        self.fired = False

    def start(self):
        assert not self.started
        self.started = True

    def cancel(self):
        self.cancelled = True

    def fire(self):
        assert self.started and not self.cancelled and not self.fired
        self.fired = True
        self.function()


class FakeTimerFactory:
    def __init__(self):
        self.timers = []

    def __call__(self, interval, function):
        timer = FakeTimer(interval, function)
        self.timers.append(timer)
        return timer

    @property
    def pending(self):
        return [timer for timer in self.timers if timer.started and not timer.cancelled and not timer.fired]

    def fire_next(self):
        timer, = self.pending
        timer.fire()


def challenge(verifier: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")


@pytest.fixture
def clock():
    return FakeClock()


@pytest.fixture
def db(tmp_path: Path):
    database = Database(tmp_path / "sessions.db")
    database.migrate()
    return database


@pytest.fixture
def audit(db, clock):
    return AuditLog(db, clock)


@pytest.fixture
def timer_factory():
    return FakeTimerFactory()


@pytest.fixture
def svc(db, audit, clock, timer_factory):
    return SessionService(db, audit, clock, timer_factory=timer_factory)


@pytest.fixture
def user(db, clock):
    return insert_user(db, clock, "alex", email="alex@example.com")


def start(svc, **overrides):
    arguments = dict(
        client="obsidian", purpose="sign_in", code_challenge=challenge(VERIFIER),
        client_state="s" * 16, device_name="  Laptop  ", platform="linux",
        link_user_id=None, invite_id=None,
    )
    arguments.update(overrides)
    return svc.start_flow(**arguments)


def issue_code(svc, user, **overrides):
    cookie = start(svc, **overrides)
    flow = svc.get_flow(cookie)
    assert flow is not None
    code = svc.complete_flow(flow, user)
    assert code is not None
    return code


def exchange(svc, code, **overrides):
    arguments = dict(code=code, code_verifier=VERIFIER, device_name="  Laptop  ", platform="linux")
    arguments.update(overrides)
    return svc.exchange_code(**arguments)


@pytest.fixture
def pair(svc, user):
    return exchange(svc, issue_code(svc, user))


def assert_error(code, call, *args, **kwargs):
    with pytest.raises(SessionError) as caught:
        call(*args, **kwargs)
    assert caught.value.code == code
    assert str(caught.value) == code


def test_flow_cookie_hash_only_in_db(svc, db, clock):
    cookie = start(svc)
    flow = svc.get_flow(cookie)
    assert looks_like("kfl", cookie)
    assert flow.id_hash == hash_credential(cookie)
    assert flow.device_name == "Laptop"
    assert flow.expires_at == format_utc(clock.now() + timedelta(seconds=900))
    with db.connect() as conn:
        dump = "\n".join(conn.iterdump())
    assert cookie not in dump
    assert hash_credential(cookie) in dump
    with pytest.raises(FrozenInstanceError):
        flow.client = "web"


@pytest.mark.parametrize("overrides", [
    {"client": "other"}, {"purpose": "other"}, {"purpose": "link"},
    {"code_challenge": None}, {"code_challenge": 123}, {"code_challenge": "a" * 42},
    {"code_challenge": "a" * 129}, {"code_challenge": "a" * 42 + "="},
    {"client_state": None}, {"client_state": 123}, {"client_state": "s" * 15},
    {"client_state": "s" * 129}, {"client_state": "s" * 15 + "."},
    {"client": "web", "client_state": None},
    {"client": "web", "code_challenge": None},
    {"device_name": " "}, {"device_name": "a" * 65},
    {"device_name": "my\nlaptop"}, {"platform": "plan9"},
])
def test_start_flow_rejects_invalid_input(svc, db, overrides):
    with pytest.raises(ValueError):
        start(svc, **overrides)
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM auth_flows").fetchone()[0] == 0


def test_start_flow_accepts_upper_bounds_and_link(svc, user):
    cookie = start(svc, purpose="link", link_user_id=user.id,
                   code_challenge="_-" * 64, client_state="_-" * 64,
                   device_name="a" * 64, platform="ios")
    flow = svc.get_flow(cookie)
    assert flow.purpose == "link" and flow.link_user_id == user.id
    assert len(flow.device_name) == 64


def test_get_flow_rejects_unknown_malformed_expired_and_completed(svc, user, clock):
    assert svc.get_flow("not-a-cookie") is None
    assert svc.get_flow(new_credential("kfl").plaintext) is None
    cookie = start(svc)
    clock.advance(899)
    assert svc.get_flow(cookie) is not None
    clock.advance(1)
    assert svc.get_flow(cookie) is None
    cookie = start(svc)
    svc.complete_flow(svc.get_flow(cookie), user)
    assert svc.get_flow(cookie) is None


@pytest.mark.parametrize("client", ["obsidian", "web"])
def test_complete_flow_records_outcome_and_cannot_be_repeated(svc, db, user, clock, client):
    options = {} if client == "obsidian" else dict(code_challenge=None, client_state=None)
    cookie = start(svc, client=client, **options)
    flow = svc.get_flow(cookie)
    code = svc.complete_flow(flow, user)
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM auth_flows WHERE id_hash=?", (flow.id_hash,)).fetchone()
    assert row["outcome_user_id"] == user.id
    assert row["completed_at"] == format_utc(clock.now())
    if client == "obsidian":
        assert row["auth_code_hash"] == hash_credential(code)
        assert row["auth_code_expires_at"] == format_utc(clock.now() + timedelta(seconds=300))
    else:
        assert code is None and row["auth_code_hash"] is None
    assert_error("invalid_grant", svc.complete_flow, flow, user)
    if code is not None:
        assert exchange(svc, code).user == user


def test_complete_flow_rejects_expired_snapshot(svc, user, clock):
    flow = svc.get_flow(start(svc))
    clock.advance(900)
    assert_error("invalid_grant", svc.complete_flow, flow, user)


def test_complete_flow_uses_stored_challenge_and_client(svc, user):
    flow = svc.get_flow(start(svc))
    altered = replace(flow, code_challenge=challenge("b" * 43), client="web")
    code = svc.complete_flow(altered, user)
    assert code is not None
    assert exchange(svc, code).user == user


def test_exchange_requires_matching_pkce_verifier(svc, db, user):
    code = issue_code(svc, user)
    assert_error("invalid_grant", exchange, svc, code, code_verifier="b" * 43)
    assert_error("invalid_grant", exchange, svc, code)
    with db.connect() as conn:
        assert conn.execute("SELECT auth_code_hash FROM auth_flows").fetchone()[0] is None
        assert conn.execute("SELECT count(*) FROM device_sessions").fetchone()[0] == 0


@pytest.mark.parametrize("verifier", ["a" * 42, "a" * 129, "a" * 42 + "=", "é" * 43, "a" * 42 + "\n"])
def test_invalid_verifier_is_rejected_even_when_its_hash_matches(svc, user, verifier):
    code = issue_code(svc, user, code_challenge=challenge(verifier))
    assert_error("invalid_grant", exchange, svc, code, code_verifier=verifier)
    assert_error("invalid_grant", exchange, svc, code)


def test_missing_verifier_burns_code(svc, user):
    code = issue_code(svc, user)
    assert_error("invalid_grant", exchange, svc, code, code_verifier=None)
    assert_error("invalid_grant", exchange, svc, code)


@pytest.mark.parametrize("verifier", ["a" * 43, "a" * 128, "a" * 39 + "._~-"])
def test_pkce_verifier_accepts_all_valid_characters_and_lengths(svc, user, verifier):
    code = issue_code(svc, user, code_challenge=challenge(verifier))
    assert exchange(svc, code, code_verifier=verifier).user == user


@pytest.mark.parametrize("overrides", [
    {"device_name": None}, {"device_name": ""}, {"device_name": " "}, {"device_name": "a" * 65},
    {"device_name": "my\tlaptop"}, {"device_name": "my\x00laptop"}, {"platform": "plan9"},
])
def test_exchange_invalid_device_input_burns_code(svc, user, overrides):
    code = issue_code(svc, user)
    assert_error("invalid_grant", exchange, svc, code, **overrides)
    assert_error("invalid_grant", exchange, svc, code)


@pytest.mark.parametrize("platform", ["windows", "macos", "linux", "android", "ios"])
def test_exchange_creates_device_and_audits(svc, db, audit, user, clock, platform):
    pair = exchange(svc, issue_code(svc, user), platform=platform)
    device = svc.authenticate(pair.access_token)
    assert pair.user == user and pair.expires_in == 900
    assert looks_like("kat", pair.access_token) and looks_like("krt", pair.refresh_token)
    assert device.id == pair.device_session_id and device.user_id == user.id
    assert device.name == "Laptop" and device.platform == platform
    assert device.created_at == device.last_seen_at == format_utc(clock.now())
    assert device.expires_at == format_utc(clock.now() + timedelta(days=90))
    assert device.revoked_at is None
    event = audit.page(before_seq=None)[0]
    assert event.action == "auth.sign_in" and event.actor_user_id == user.id
    assert event.device_session_id == device.id
    assert event.details == {"client": "obsidian", "platform": platform}
    with pytest.raises(FrozenInstanceError):
        device.name = "changed"


def test_auth_code_is_single_use(svc, user):
    code = issue_code(svc, user)
    exchange(svc, code)
    assert_error("invalid_grant", exchange, svc, code)


def test_code_stays_burned_if_session_creation_fails(svc, user, db, audit, monkeypatch):
    code = issue_code(svc, user)

    def fail_audit(*args, **kwargs):
        raise RuntimeError("simulated audit failure")

    with monkeypatch.context() as patch:
        patch.setattr(audit, "record", fail_audit)
        assert_error("invalid_grant", exchange, svc, code)
    assert_error("invalid_grant", exchange, svc, code)
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM device_sessions").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM access_tokens").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM refresh_tokens").fetchone()[0] == 0


def test_auth_code_race_has_exactly_one_winner(svc, user, db):
    code = issue_code(svc, user)
    barrier = threading.Barrier(2)

    def attempt():
        barrier.wait(timeout=5)
        try:
            return exchange(svc, code)
        except SessionError as exc:
            return exc.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))
    assert sum(result == "invalid_grant" for result in results) == 1
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM device_sessions").fetchone()[0] == 1


def test_exchange_normalises_typed_auth_code(svc, user, monkeypatch):
    monkeypatch.setattr(sessions, "new_user_code", lambda: "01ABCDE234")
    code = issue_code(svc, user)
    typed = "  " + format_user_code(code).lower().replace("0", "o").replace("1", "l") + "  "
    assert exchange(svc, typed).user == user
    assert_error("invalid_grant", exchange, svc, code)


@pytest.mark.parametrize("seconds", [300, 301])
def test_auth_code_expires_after_300s(svc, user, clock, db, seconds):
    code = issue_code(svc, user)
    clock.advance(seconds)
    assert_error("invalid_grant", exchange, svc, code)
    with db.connect() as conn:
        assert conn.execute("SELECT auth_code_hash FROM auth_flows").fetchone()[0] is None


def test_code_lifetime_is_independent_of_completed_flow_expiry(svc, user, clock):
    flow = svc.get_flow(start(svc))
    clock.advance(899)
    code = svc.complete_flow(flow, user)
    clock.advance(299)
    assert exchange(svc, code).user == user


@pytest.mark.parametrize("code", ["", "bad", "ZZZZZ-ZZZZZ"])
def test_unknown_or_malformed_code_is_invalid_grant(svc, code):
    assert_error("invalid_grant", exchange, svc, code)


@pytest.mark.parametrize("status", ["pending", "suspended", "deleted"])
def test_exchange_requires_current_active_user_and_burns_code(svc, user, db, status):
    code = issue_code(svc, user)
    with db.connect() as conn:
        conn.execute("UPDATE users SET status=? WHERE id=?", (status, user.id))
    assert_error("invalid_grant", exchange, svc, code)
    with db.connect() as conn:
        conn.execute("UPDATE users SET status='active' WHERE id=?", (user.id,))
    assert_error("invalid_grant", exchange, svc, code)


def test_access_token_expires_after_900s(svc, pair, clock):
    clock.advance(899)
    assert svc.authenticate(pair.access_token) is not None
    clock.advance(1)
    assert svc.authenticate(pair.access_token) is None


def test_refresh_rotates_and_old_access_token_dies(svc, pair, db, clock):
    clock.advance(100)
    rotated = svc.refresh(pair.refresh_token)
    assert rotated.access_token != pair.access_token
    assert rotated.refresh_token != pair.refresh_token
    assert rotated.device_session_id == pair.device_session_id and rotated.user == pair.user
    assert svc.authenticate(pair.access_token) is None
    device = svc.authenticate(rotated.access_token)
    assert device.expires_at == format_utc(clock.now() + timedelta(days=90))
    with db.connect() as conn:
        old = conn.execute("SELECT * FROM refresh_tokens WHERE hash=?", (hash_credential(pair.refresh_token),)).fetchone()
        assert old["used_at"] == format_utc(clock.now())
        assert old["replaced_by_hash"] == hash_credential(rotated.refresh_token)
        assert old["replacement_access_hash"] == hash_credential(rotated.access_token)
        assert conn.execute("SELECT count(*) FROM access_tokens").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM refresh_tokens").fetchone()[0] == 2


def test_refresh_failure_rolls_back_rotation_and_does_not_cache_pair(svc, pair, db, monkeypatch):
    original = svc._store_pair

    def fail_after_insertion(*args):
        original(*args)
        raise RuntimeError("simulated storage failure")

    with monkeypatch.context() as patch:
        patch.setattr(svc, "_store_pair", fail_after_insertion)
        with pytest.raises(RuntimeError, match="simulated storage failure"):
            svc.refresh(pair.refresh_token)
    assert svc.authenticate(pair.access_token) is not None
    assert not svc._refresh_grace
    with db.connect() as conn:
        assert conn.execute("SELECT used_at FROM refresh_tokens").fetchall()[0][0] is None
        assert conn.execute("SELECT count(*) FROM refresh_tokens").fetchone()[0] == 1
    fresh = svc.refresh(pair.refresh_token)
    assert svc.authenticate(fresh.access_token) is not None


def test_refresh_retry_within_grace_returns_same_pair(svc, pair, clock, db):
    first = svc.refresh(pair.refresh_token)
    clock.advance(5)
    again = svc.refresh(pair.refresh_token)
    assert again == first
    clock.advance(24.999)
    assert svc.refresh(pair.refresh_token) == first
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM refresh_tokens").fetchone()[0] == 2
        assert conn.execute("SELECT count(*) FROM access_tokens").fetchone()[0] == 1


def test_refresh_retry_crossing_grace_while_acquiring_transaction_revokes(
    svc, pair, clock, db, audit, monkeypatch,
):
    rotated = svc.refresh(pair.refresh_token)
    clock.advance(29)
    original_connect = db.connect
    advanced = False

    class WaitingConnection:
        def __init__(self, connection):
            self._connection = connection

        def execute(self, statement, *args):
            nonlocal advanced
            result = self._connection.execute(statement, *args)
            if not advanced and statement == "BEGIN IMMEDIATE":
                assert self._connection.in_transaction
                clock.advance(2)
                advanced = True
            return result

        def __getattr__(self, name):
            return getattr(self._connection, name)

    class WaitingConnect:
        def __init__(self, connection_manager):
            self._connection_manager = connection_manager

        def __enter__(self):
            connection = self._connection_manager.__enter__()
            return WaitingConnection(connection)

        def __exit__(self, *args):
            return self._connection_manager.__exit__(*args)

    with monkeypatch.context() as patch:
        patch.setattr(db, "connect", lambda: WaitingConnect(original_connect()))
        assert_error("session_revoked", svc.refresh, pair.refresh_token)

    assert advanced
    assert svc.authenticate(rotated.access_token) is None
    with db.connect() as conn:
        session = conn.execute(
            "SELECT revoked_at, revoked_reason FROM device_sessions WHERE id = ?",
            (pair.device_session_id,),
        ).fetchone()
    assert session["revoked_at"] == format_utc(clock.now())
    assert session["revoked_reason"] == "refresh_reuse"
    events = [event for event in audit.page(before_seq=None) if event.action == "auth.refresh_reuse"]
    assert len(events) == 1 and events[0].device_session_id == pair.device_session_id


def test_concurrent_refreshes_rotate_only_once(svc, pair, db):
    barrier = threading.Barrier(2)

    def attempt():
        barrier.wait(timeout=5)
        return svc.refresh(pair.refresh_token)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))
    assert results[0] == results[1]
    assert svc.authenticate(results[0].access_token) is not None
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM refresh_tokens WHERE used_at IS NOT NULL").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM refresh_tokens WHERE used_at IS NULL").fetchone()[0] == 1


@pytest.mark.parametrize("seconds", [30, 31])
def test_refresh_reuse_after_grace_revokes_session(svc, pair, clock, db, audit, seconds):
    rotated = svc.refresh(pair.refresh_token)
    clock.advance(seconds)
    assert_error("session_revoked", svc.refresh, pair.refresh_token)
    assert svc.authenticate(pair.access_token) is None
    assert svc.authenticate(rotated.access_token) is None
    assert_error("session_revoked", svc.refresh, rotated.refresh_token)
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM device_sessions WHERE id=?", (pair.device_session_id,)).fetchone()
    assert row["revoked_reason"] == "refresh_reuse" and row["revoked_at"] == format_utc(clock.now())
    events = [e for e in audit.page(before_seq=None) if e.action == "auth.refresh_reuse"]
    assert len(events) == 1 and events[0].device_session_id == pair.device_session_id
    assert events[0].actor_user_id == pair.user.id


def test_refresh_reuse_after_replacement_used_revokes_session(svc, pair):
    first = svc.refresh(pair.refresh_token)
    second = svc.refresh(first.refresh_token)
    assert_error("session_revoked", svc.refresh, pair.refresh_token)
    assert svc.authenticate(second.access_token) is None
    assert_error("session_revoked", svc.refresh, second.refresh_token)


def test_refresh_after_restart_without_grace_plaintexts_revokes(
    svc, pair, db, audit, clock, timer_factory,
):
    rotated = svc.refresh(pair.refresh_token)
    restarted = SessionService(db, audit, clock, timer_factory=timer_factory)
    assert_error("session_revoked", restarted.refresh, pair.refresh_token)
    assert svc.authenticate(rotated.access_token) is None
    assert_error("session_revoked", svc.refresh, pair.refresh_token)


def test_idle_timer_evicts_expired_grace_plaintexts(svc, pair, clock, timer_factory):
    svc.refresh(pair.refresh_token)
    assert hash_credential(pair.refresh_token) in svc._refresh_grace
    assert len(timer_factory.pending) == 1
    assert timer_factory.pending[0].daemon

    clock.advance(31)
    timer_factory.fire_next()

    assert svc._refresh_grace == {}
    assert timer_factory.pending == []


def test_grace_cache_keeps_at_most_one_pending_timer(svc, pair, clock, timer_factory):
    first = svc.refresh(pair.refresh_token)
    assert len(timer_factory.pending) == 1
    assert svc.refresh(pair.refresh_token) == first
    assert len(timer_factory.pending) == 1

    clock.advance(5)
    svc.refresh(first.refresh_token)
    assert len(timer_factory.pending) == 1

    clock.advance(26)
    timer_factory.fire_next()
    assert hash_credential(pair.refresh_token) not in svc._refresh_grace
    assert hash_credential(first.refresh_token) in svc._refresh_grace
    assert len(timer_factory.pending) == 1

    clock.advance(5)
    timer_factory.fire_next()
    assert svc._refresh_grace == {}
    assert timer_factory.pending == []


def test_authenticate_evicts_expired_grace_plaintexts(svc, pair, clock, timer_factory):
    rotated = svc.refresh(pair.refresh_token)
    clock.advance(31)

    assert svc.authenticate(rotated.access_token) is not None
    assert hash_credential(pair.refresh_token) not in svc._refresh_grace
    assert timer_factory.pending == []


@pytest.mark.parametrize("bad", ["", "krt_bad", "kat_" + "a" * 60, "unknown"])
def test_malformed_refresh_is_invalid_grant(svc, bad):
    assert_error("invalid_grant", svc.refresh, bad)


def test_unknown_refresh_is_invalid_grant(svc):
    assert_error("invalid_grant", svc.refresh, new_credential("krt").plaintext)


def test_session_expiry_is_enforced_even_with_unexpired_access(svc, pair, db, clock):
    with db.connect() as conn:
        conn.execute("UPDATE access_tokens SET expires_at=?", (format_utc(clock.now() + timedelta(days=91)),))
    clock.advance(SESSION_SECONDS)
    assert svc.authenticate(pair.access_token) is None
    assert svc.list_devices(pair.user.id) == []
    assert_error("session_revoked", svc.refresh, pair.refresh_token)


def test_refresh_before_session_expiry_slides_90_days(svc, pair, clock):
    clock.advance(SESSION_SECONDS - 1)
    fresh = svc.refresh(pair.refresh_token)
    clock.advance(2)
    assert svc.authenticate(fresh.access_token) is not None
    assert svc.list_devices(pair.user.id)[0].expires_at == format_utc(clock.now() + timedelta(days=90, seconds=-2))


@pytest.mark.parametrize("status", ["pending", "suspended", "deleted"])
def test_authenticate_checks_user_status_independently_of_revocation(svc, pair, db, status):
    with db.connect() as conn:
        conn.execute("UPDATE users SET status=? WHERE id=?", (status, pair.user.id))
    assert svc.authenticate(pair.access_token) is None
    assert_error("session_revoked", svc.refresh, pair.refresh_token)


def test_suspended_user_tokens_stop_working(svc, pair, db, audit, clock, settings):
    owner = insert_user(db, clock, "owner", role=Role.OWNER)
    accounts = AccountService(db, audit, clock, settings)
    cookie, _ = svc.start_web_session(pair.user.id)
    accounts.suspend(owner, pair.user.id)
    assert svc.authenticate(pair.access_token) is None
    assert svc.get_web_session(cookie) is None
    assert_error("session_revoked", svc.refresh, pair.refresh_token)
    accounts.reactivate(owner, pair.user.id)
    assert svc.authenticate(pair.access_token) is None


def test_authenticate_rejects_wrong_format_even_if_hash_is_stored(svc, pair, db):
    with db.connect() as conn:
        conn.execute("UPDATE access_tokens SET hash=?", (hash_credential("malformed"),))
    assert svc.authenticate("malformed") is None
    assert svc.authenticate(new_credential("kat").plaintext) is None
    assert svc.authenticate(pair.refresh_token) is None


def test_last_seen_writes_at_most_once_per_60_seconds(svc, pair, clock, db):
    with db.connect() as conn:
        conn.executescript("""
            CREATE TABLE seen_writes (at TEXT);
            CREATE TRIGGER count_seen AFTER UPDATE OF last_seen_at ON device_sessions
            BEGIN INSERT INTO seen_writes VALUES (NEW.last_seen_at); END;
        """)
    for seconds in (0, 30, 29.9999):
        clock.advance(seconds)
        assert svc.authenticate(pair.access_token) is not None
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM seen_writes").fetchone()[0] == 0
    clock.advance(0.0001)
    assert svc.authenticate(pair.access_token).last_seen_at == format_utc(clock.now())
    assert svc.authenticate(pair.access_token) is not None
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM seen_writes").fetchone()[0] == 1


def test_list_devices_filters_and_orders(svc, pair, user, clock, db):
    clock.advance(10)
    second = exchange(svc, issue_code(svc, user), device_name="Phone")
    assert [d.id for d in svc.list_devices(user.id)] == [second.device_session_id, pair.device_session_id]
    clock.advance(50)
    svc.authenticate(pair.access_token)
    assert [d.id for d in svc.list_devices(user.id)] == [pair.device_session_id, second.device_session_id]
    svc.sign_out(second.device_session_id)
    assert len(svc.list_devices(user.id)) == 1
    assert svc.list_devices("someone-else") == []
    with db.connect() as conn:
        conn.execute("UPDATE device_sessions SET expires_at=?", (format_utc(clock.now()),))
    assert svc.list_devices(user.id) == []


def test_revoke_device_of_another_user_returns_false(svc, pair, audit):
    before = audit.page(before_seq=None)
    assert not svc.revoke_device("someone-else", pair.device_session_id, "admin")
    assert not svc.revoke_device(pair.user.id, "unknown", "manual")
    assert audit.page(before_seq=None) == before
    assert svc.authenticate(pair.access_token) is not None


@pytest.mark.parametrize("action,reason", [("sign_out", "signed_out"), ("revoke_device", "manual")])
def test_device_revocation_is_durable_and_audited(svc, pair, db, audit, action, reason):
    if action == "sign_out":
        svc.sign_out(pair.device_session_id)
    else:
        assert svc.revoke_device(pair.user.id, pair.device_session_id, reason)
    assert svc.authenticate(pair.access_token) is None
    assert_error("session_revoked", svc.refresh, pair.refresh_token)
    with db.connect() as conn:
        assert conn.execute("SELECT revoked_reason FROM device_sessions").fetchone()[0] == reason
    event = audit.page(before_seq=None)[0]
    assert event.action == ("device.signed_out" if action == "sign_out" else "device.revoked")
    assert event.actor_user_id == pair.user.id and event.device_session_id == pair.device_session_id


def test_revoke_all_devices_uses_shared_helper_and_includes_web(svc, pair, user, db, clock, audit, monkeypatch):
    cookie, _ = svc.start_web_session(user.id)
    exchange(svc, issue_code(svc, user))
    other = insert_user(db, clock, "other")
    other_pair = exchange(svc, issue_code(svc, other))
    calls = []
    original = sessions.revoke_user_sessions

    def recording_helper(conn, user_id, reason, now):
        calls.append((user_id, reason, now))
        return original(conn, user_id, reason, now)

    monkeypatch.setattr(sessions, "revoke_user_sessions", recording_helper)
    assert svc.revoke_all_devices(
        user.id,
        "everywhere",
        actor_user_id="operator",
    ) == 3
    assert calls == [(user.id, "everywhere", format_utc(clock.now()))]
    assert svc.get_web_session(cookie) is None
    assert svc.authenticate(pair.access_token) is None
    assert svc.authenticate(other_pair.access_token) is not None
    event = audit.page(before_seq=None)[0]
    assert event.action == "device.revoked" and event.details == {"reason": "everywhere", "count": 3}
    assert event.actor_user_id == "operator"
    assert event.target_type == "user" and event.target_id == user.id
    assert svc.revoke_all_devices(user.id, "again", actor_user_id=None) == 0
    assert audit.page(before_seq=None)[0].actor_user_id is None


def test_web_session_lifetime_csrf_and_logout(svc, user, clock):
    cookie, csrf = svc.start_web_session(user.id)
    assert looks_like("kws", cookie) and re.fullmatch(r"[0-9a-f]{64}", csrf)
    web = svc.get_web_session(cookie)
    assert web.hash == hash_credential(cookie) and web.csrf_secret == csrf
    assert web.user_id == user.id and web.expires_at == format_utc(clock.now() + timedelta(hours=12))
    with pytest.raises(FrozenInstanceError):
        web.user_id = "other"
    clock.advance(12 * 3600 - 1)
    assert svc.get_web_session(cookie) is not None
    clock.advance(1)
    assert svc.get_web_session(cookie) is None
    cookie, _ = svc.start_web_session(user.id)
    svc.end_web_session(cookie)
    assert svc.get_web_session(cookie) is None
    svc.end_web_session(cookie)
    svc.end_web_session("malformed")
    assert svc.get_web_session("malformed") is None
    assert svc.get_web_session(new_credential("kws").plaintext) is None


@pytest.mark.parametrize("status", [UserStatus.PENDING, UserStatus.SUSPENDED, UserStatus.DELETED])
def test_web_sessions_require_current_active_user(svc, user, db, status):
    cookie, _ = svc.start_web_session(user.id)
    with db.connect() as conn:
        conn.execute("UPDATE users SET status=? WHERE id=?", (status, user.id))
    assert svc.get_web_session(cookie) is None
    assert_error("session_revoked", svc.start_web_session, user.id)
    assert_error("session_revoked", svc.start_web_session, "unknown")
    with db.connect() as conn:
        assert conn.execute("SELECT count(*) FROM web_sessions").fetchone()[0] == 1


def test_plaintext_credentials_never_enter_database_or_logs(svc, user, db, caplog):
    cookie = start(svc)
    code = svc.complete_flow(svc.get_flow(cookie), user)
    web_cookie, _ = svc.start_web_session(user.id)
    with db.connect() as conn:
        before = "\n".join(conn.iterdump())
    pair = exchange(svc, code)
    rotated = svc.refresh(pair.refresh_token)
    with db.connect() as conn:
        after = "\n".join(conn.iterdump())
    for secret in (cookie, code, web_cookie, VERIFIER, pair.access_token, pair.refresh_token,
                   rotated.access_token, rotated.refresh_token):
        assert secret not in before + after + caplog.text
    for secret in (web_cookie, pair.refresh_token, rotated.access_token, rotated.refresh_token):
        assert hash_credential(secret) in after
