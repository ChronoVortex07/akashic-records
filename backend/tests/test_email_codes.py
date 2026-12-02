from __future__ import annotations

import logging
import queue
import re
import ssl
import stat
import threading
import time
from dataclasses import replace
from datetime import timedelta
from email.message import EmailMessage
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from knowledge_api.accounts import email_codes
from knowledge_api.accounts.email_codes import EmailCodes
from knowledge_api.accounts.mailer import (
    BackgroundMailer,
    FileMailer,
    MemoryMailer,
    NullMailer,
    SmtpMailer,
    build_mailer,
)
from knowledge_api.accounts.sessions import Flow
from knowledge_api.clock import format_utc
from knowledge_api.config import ConfigError, Settings
from knowledge_api.credentials import keyed_hash
from knowledge_api.db import Database
from knowledge_api.ratelimit import RateLimiter
from tests.conftest import FakeClock

SUBJECT = "Your Akashic Records sign-in code"
SECRET_KEY = b"email-code-test-secret-key-00000"


@pytest.fixture
def clock() -> FakeClock:
    return FakeClock()


@pytest.fixture
def db(tmp_path: Path) -> Database:
    database = Database(tmp_path / "email-codes.db")
    database.migrate()
    return database


def insert_flow(db: Database, clock: FakeClock, number: int = 1) -> Flow:
    flow = Flow(
        id_hash=f"flow-{number}",
        client="web",
        purpose="sign_in",
        link_user_id=None,
        code_challenge=None,
        client_state=None,
        device_name=None,
        platform=None,
        invite_id=None,
        email=None,
        expires_at=format_utc(clock.now() + timedelta(seconds=900)),
    )
    with db.connect() as conn:
        conn.execute(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at)
               VALUES (?, ?, ?, ?, ?)""",
            (
                flow.id_hash,
                flow.client,
                flow.purpose,
                format_utc(clock.now()),
                flow.expires_at,
            ),
        )
    return flow


def make_service(
    db: Database,
    clock: FakeClock,
    mailer: MemoryMailer | object | None = None,
) -> tuple[EmailCodes, MemoryMailer | object]:
    selected_mailer = mailer or MemoryMailer()
    return (
        EmailCodes(db, selected_mailer, RateLimiter(clock), clock, SECRET_KEY),
        selected_mailer,
    )


def flow_row(db: Database, flow: Flow):
    with db.connect() as conn:
        return conn.execute(
            "SELECT * FROM auth_flows WHERE id_hash = ?", (flow.id_hash,)
        ).fetchone()


def test_request_stores_only_flow_bound_hash_and_exact_message(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, mailer = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "012345")

    assert service.request(flow, " Alex@Example.COM ") is None

    row = flow_row(db, flow)
    assert row["email"] == "alex@example.com"
    assert row["email_code_hash"] == keyed_hash(
        SECRET_KEY, f"email-code:{flow.id_hash}:012345"
    )
    assert row["email_code_hash"] != keyed_hash(SECRET_KEY, "012345")
    assert row["email_code_expires_at"] == format_utc(
        clock.now() + timedelta(seconds=600)
    )
    assert row["email_code_attempts"] == 0
    with db.connect() as conn:
        dump = "\n".join(conn.iterdump())
    assert "012345" not in dump
    assert mailer.messages == [
        (
            "alex@example.com",
            SUBJECT,
            "Your sign-in code is 012345. It expires in 10 minutes. "
            "If you didn't try to sign in, ignore this email.",
        )
    ]


@pytest.mark.parametrize(
    "raw_email",
    ["", "missing-at.example", "two@@example.com", "a@", "@example.com", "a\n@example.com"],
)
def test_request_rejects_invalid_email_without_storing_or_sending(
    db: Database, clock: FakeClock, raw_email: str
) -> None:
    flow = insert_flow(db, clock)
    service, mailer = make_service(db, clock)

    with pytest.raises(ValueError):
        service.request(flow, raw_email)

    row = flow_row(db, flow)
    assert row["email"] is None and row["email_code_hash"] is None
    assert mailer.messages == []


def test_verify_uses_current_database_fields_and_returns_identity(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "234567")
    service.request(flow, " Person@Example.COM ")

    stale_and_altered = replace(flow, email="attacker@example.net")
    identity = service.verify(stale_and_altered, "234567")

    assert identity is not None
    assert identity.provider == "email"
    assert identity.subject == "person@example.com"
    assert identity.email == "person@example.com"
    assert identity.email_verified is True
    assert identity.display_name is None
    assert identity.trusted_for_linking is True
    row = flow_row(db, flow)
    assert row["email_code_attempts"] == 1
    assert row["email_code_hash"] is None
    assert service.verify(flow, "234567") is None
    assert flow_row(db, flow)["email_code_attempts"] == 1


def test_request_replaces_code_and_resets_attempts(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    codes = iter(("111111", "222222"))
    monkeypatch.setattr(email_codes, "new_email_code", lambda: next(codes))
    service.request(flow, "alex@example.com")
    assert service.verify(flow, "000000") is None
    assert flow_row(db, flow)["email_code_attempts"] == 1

    service.request(flow, " ALEX@example.com ")

    row = flow_row(db, flow)
    assert row["email_code_attempts"] == 0
    assert service.verify(flow, "111111") is None
    assert service.verify(flow, "222222") is not None


def test_sixth_attempt_fails_even_with_right_code(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "654321")
    service.request(flow, "alex@example.com")

    for _ in range(5):
        assert service.verify(flow, "000000") is None
    assert service.verify(flow, "654321") is None

    row = flow_row(db, flow)
    assert row["email_code_attempts"] == 5
    assert row["email_code_hash"] is None


def test_attempt_after_exhaustion_writes_nothing(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "654321")
    service.request(flow, "alex@example.com")
    for _ in range(5):
        assert service.verify(flow, "000000") is None

    with db.connect() as conn:
        before = "\n".join(conn.iterdump())
    assert service.verify(flow, "654321") is None
    with db.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert after == before


@pytest.mark.parametrize("malformed", ["", "12345", "1234567", "12x456", "１２３４５６"])
def test_malformed_code_still_counts_as_an_attempt(
    db: Database,
    clock: FakeClock,
    monkeypatch: pytest.MonkeyPatch,
    malformed: str,
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "123456")
    service.request(flow, "alex@example.com")

    assert service.verify(flow, malformed) is None

    assert flow_row(db, flow)["email_code_attempts"] == 1


def test_code_is_expired_after_601_seconds(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock)
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "345678")
    service.request(flow, "alex@example.com")
    clock.advance(601)

    assert service.verify(flow, "345678") is None
    assert flow_row(db, flow)["email_code_attempts"] == 1


def test_fourth_request_to_address_is_silent_and_stores_nothing(
    db: Database, clock: FakeClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    flow = insert_flow(db, clock)
    service, mailer = make_service(db, clock)
    codes = iter(("100001", "100002", "100003", "100004"))
    monkeypatch.setattr(email_codes, "new_email_code", lambda: next(codes))
    for _ in range(3):
        service.request(flow, " Rate@Example.com ")
    before = dict(flow_row(db, flow))

    assert service.request(flow, "rate@example.COM") is None

    assert dict(flow_row(db, flow)) == before
    assert len(mailer.messages) == 3


def test_address_limit_rejection_does_not_consume_global_slot(
    db: Database, clock: FakeClock
) -> None:
    flow = insert_flow(db, clock)
    service, mailer = make_service(db, clock)
    for _ in range(4):
        service.request(flow, "limited@example.com")
    for number in range(27):
        service.request(flow, f"person-{number}@example.com")

    assert len(mailer.messages) == 30


def test_global_limit_rejection_does_not_consume_address_slot(
    db: Database, clock: FakeClock
) -> None:
    flow = insert_flow(db, clock)
    service, mailer = make_service(db, clock)
    for number in range(30):
        service.request(flow, f"person-{number}@example.com")
    clock.advance(3000)
    service.request(flow, "later@example.com")
    assert len(mailer.messages) == 30

    clock.advance(600)
    for _ in range(3):
        service.request(flow, "later@example.com")

    assert len(mailer.messages) == 33


def test_known_and_unknown_addresses_follow_the_same_path(
    db: Database, clock: FakeClock
) -> None:
    with db.connect() as conn:
        now = format_utc(clock.now())
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, quota_bytes, created_at, updated_at)
               VALUES ('known', 'known@example.com', 'Known', 'member', 'active', 1024, ?, ?)""",
            (now, now),
        )
    known_flow = insert_flow(db, clock, 1)
    unknown_flow = insert_flow(db, clock, 2)
    service, mailer = make_service(db, clock)

    assert service.request(known_flow, "known@example.com") is None
    assert service.request(unknown_flow, "unknown@example.com") is None

    assert len(mailer.messages) == 2
    for flow, address in (
        (known_flow, "known@example.com"),
        (unknown_flow, "unknown@example.com"),
    ):
        row = flow_row(db, flow)
        assert row["email"] == address
        assert row["email_code_hash"] is not None
        assert re.search(r"\b[0-9]{6}\b", mailer.messages.pop(0).body)


def test_mailer_failure_is_logged_without_address_or_code_and_does_not_escape(
    db: Database,
    clock: FakeClock,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    class FailingMailer:
        def send(self, to: str, subject: str, body: str) -> None:
            raise RuntimeError(f"failure for {to}: {body}")

    flow = insert_flow(db, clock)
    service, _ = make_service(db, clock, FailingMailer())
    monkeypatch.setattr(email_codes, "new_email_code", lambda: "456789")
    caplog.set_level(logging.ERROR, logger="knowledge_api.accounts.email_codes")

    assert service.request(flow, "private@example.com") is None

    assert len(caplog.records) == 1
    assert caplog.records[0].levelno == logging.ERROR
    assert "private@example.com" not in caplog.text
    assert "456789" not in caplog.text
    assert flow_row(db, flow)["email_code_hash"] is not None


def test_file_mailer_writes_unique_private_plaintext_files(tmp_path: Path) -> None:
    directory = tmp_path / "mail"
    mailer = FileMailer(directory)

    mailer.send("alex@example.com", SUBJECT, "First body")
    mailer.send("alex@example.com", SUBJECT, "Second body")

    files = sorted(directory.iterdir())
    assert len(files) == 2 and files[0].name != files[1].name
    assert {stat.S_IMODE(path.stat().st_mode) for path in files} == {0o600}
    assert {path.read_text() for path in files} == {
        f"To: alex@example.com\nSubject: {SUBJECT}\n\nFirst body",
        f"To: alex@example.com\nSubject: {SUBJECT}\n\nSecond body",
    }


def test_smtp_mailer_reads_password_at_construction_and_uses_email_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    password_file = tmp_path / "smtp-password"
    password_file.write_text("super-secret-password\n")
    settings = Settings(
        email_backend="smtp",
        smtp_host="smtp.example.com",
        smtp_port=2525,
        smtp_username="mailer-user",
        smtp_password_file=password_file,
        smtp_from="records@example.com",
        smtp_starttls=True,
    )
    smtp = MagicMock()
    smtp.__enter__.return_value = smtp
    smtp_factory = MagicMock(return_value=smtp)
    monkeypatch.setattr("knowledge_api.accounts.mailer.smtplib.SMTP", smtp_factory)

    mailer = SmtpMailer(settings)
    password_file.unlink()
    mailer.send("alex@example.com", SUBJECT, "Message body")

    smtp_factory.assert_called_once_with("smtp.example.com", 2525, timeout=8)
    smtp.starttls.assert_called_once()
    tls_context = smtp.starttls.call_args.kwargs["context"]
    assert tls_context.verify_mode == ssl.CERT_REQUIRED
    assert tls_context.check_hostname is True
    smtp.login.assert_called_once_with("mailer-user", "super-secret-password")
    message = smtp.send_message.call_args.args[0]
    assert isinstance(message, EmailMessage)
    assert message["From"] == "records@example.com"
    assert message["To"] == "alex@example.com"
    assert message["Subject"] == SUBJECT
    assert message.get_content() == "Message body\n"
    smtp.send_message.assert_called_once_with(
        message, to_addrs=["alex@example.com"]
    )
    assert "super-secret-password" not in repr(mailer)


def test_smtp_tls_failure_aborts_before_login_or_delivery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    password_file = tmp_path / "smtp-password"
    password_file.write_text("super-secret-password\n")
    settings = Settings(
        email_backend="smtp",
        smtp_host="smtp.example.com",
        smtp_username="mailer-user",
        smtp_password_file=password_file,
        smtp_from="records@example.com",
        smtp_starttls=True,
    )
    smtp = MagicMock()
    smtp.__enter__.return_value = smtp
    smtp.starttls.side_effect = ssl.SSLError("certificate verify failed")
    monkeypatch.setattr(
        "knowledge_api.accounts.mailer.smtplib.SMTP",
        MagicMock(return_value=smtp),
    )

    with pytest.raises(ssl.SSLError):
        SmtpMailer(settings).send("alex@example.com", SUBJECT, "Message body")

    tls_context = smtp.starttls.call_args.kwargs["context"]
    assert tls_context.verify_mode == ssl.CERT_REQUIRED
    assert tls_context.check_hostname is True
    smtp.login.assert_not_called()
    smtp.send_message.assert_not_called()


def test_background_mailer_has_one_bounded_sender_and_sanitized_overflow_log(
    caplog: pytest.LogCaptureFixture,
) -> None:
    entered = threading.Event()
    release = threading.Event()

    class BlockingMailer:
        def send(self, to: str, subject: str, body: str) -> None:
            entered.set()
            assert release.wait(2)

    mailer = BackgroundMailer(BlockingMailer(), capacity=100)
    caplog.set_level(logging.ERROR, logger="knowledge_api.accounts.mailer")
    mailer.start()
    try:
        mailer.send("private@example.com", SUBJECT, "code 123456")
        assert entered.wait(1)
        for number in range(100):
            mailer.send(
                f"private-{number}@example.com",
                SUBJECT,
                f"code {number:06d}",
            )
        mailer.send("overflow@example.com", SUBJECT, "code 999999")
        assert "mailer queue is full; message dropped" in caplog.text
        assert "overflow@example.com" not in caplog.text
        assert "999999" not in caplog.text
        assert mailer.thread_count == 1
    finally:
        release.set()
        mailer.stop()
    assert mailer.thread_count == 0


def test_background_mailer_normal_shutdown_delivers_queued_messages() -> None:
    transport = MemoryMailer()
    mailer = BackgroundMailer(transport, capacity=3)
    mailer.start()

    mailer.send("first@example.com", SUBJECT, "First body")
    mailer.send("second@example.com", SUBJECT, "Second body")
    mailer.send("third@example.com", SUBJECT, "Third body")
    mailer.stop()

    assert [message.to for message in transport.messages] == [
        "first@example.com",
        "second@example.com",
        "third@example.com",
    ]
    assert mailer.thread_count == 0


def test_background_mailer_full_queue_stop_race_exits_and_can_restart() -> None:
    release_first = threading.Event()
    first_entered = threading.Event()
    empty_get_entered = threading.Event()
    delivered: list[str] = []

    class StopRaceQueue(queue.Queue):
        race_enabled = False

        def put_nowait(self, item: object) -> None:
            if self.race_enabled:
                try:
                    super().put_nowait(item)
                except queue.Full:
                    release_first.set()
                    assert empty_get_entered.wait(1)
                    raise
                return
            super().put_nowait(item)

        def get(self, block: bool = True, timeout: float | None = None) -> object:
            if self.race_enabled and block and self.empty():
                empty_get_entered.set()
            return super().get(block, timeout)

    class RaceTransport:
        def send(self, to: str, subject: str, body: str) -> None:
            if body == "first":
                first_entered.set()
                assert release_first.wait(1)
            delivered.append(body)

    mailer = BackgroundMailer(RaceTransport(), capacity=1)
    race_queue = StopRaceQueue(maxsize=1)
    mailer._queue = race_queue
    mailer.start()
    try:
        mailer.send("first@example.com", SUBJECT, "first")
        assert first_entered.wait(1)
        mailer.send("queued@example.com", SUBJECT, "queued")
        race_queue.race_enabled = True

        started = time.monotonic()
        mailer.stop()
        elapsed = time.monotonic() - started

        assert elapsed < 1
        assert mailer.thread_count == 0
        assert delivered == ["first", "queued"]

        race_queue.race_enabled = False
        mailer.start()
        mailer.send("restarted@example.com", SUBJECT, "restarted")
        mailer.stop()

        assert delivered == ["first", "queued", "restarted"]
        assert mailer.thread_count == 0
    finally:
        race_queue.race_enabled = False
        mailer.stop()


def test_smtp_mailer_rejects_multiple_addresses_before_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = Settings(
        email_backend="smtp",
        smtp_host="smtp.example.com",
        smtp_from="records@example.com",
    )
    smtp_factory = MagicMock()
    monkeypatch.setattr("knowledge_api.accounts.mailer.smtplib.SMTP", smtp_factory)
    mailer = SmtpMailer(settings)

    with pytest.raises(ValueError):
        mailer.send("victim@example.com,localuser", SUBJECT, "Message body")

    smtp_factory.assert_not_called()


def test_build_mailer_selects_backend_and_validates_file_directory(tmp_path: Path) -> None:
    assert isinstance(build_mailer(Settings(email_backend="disabled")), NullMailer)
    file_mailer = build_mailer(
        Settings(email_backend="file", email_file_dir=tmp_path / "mail")
    )
    assert isinstance(file_mailer, FileMailer)
    with pytest.raises(ConfigError):
        build_mailer(Settings(email_backend="file", email_file_dir=None))
    with pytest.raises(ConfigError):
        build_mailer(Settings(email_backend="unknown"))
