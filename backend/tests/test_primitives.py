from __future__ import annotations

import hashlib
import re
from pathlib import Path

import pytest

import knowledge_api.credentials as credentials
from knowledge_api.audit import AuditLog
from knowledge_api.config import ConfigError
from knowledge_api.credentials import (
    format_user_code,
    hash_credential,
    keyed_hash,
    load_secret_key,
    looks_like,
    new_credential,
    new_email_code,
    new_user_code,
    normalize_user_code,
)
from knowledge_api.db import Database
from knowledge_api.ratelimit import RateLimiter
from tests.conftest import FakeClock


def test_credential_format_and_hash_round_trip() -> None:
    credential = new_credential("kat")

    assert re.fullmatch(r"kat_[0-9a-f]{16}_[A-Za-z0-9_-]{43}", credential.plaintext)
    assert credential.id == credential.plaintext.split("_")[1]
    assert credential.hash == hash_credential(credential.plaintext)
    assert credential.hash == hashlib.sha256(credential.plaintext.encode()).hexdigest()
    assert credential.hash != credential.plaintext
    assert looks_like("kat", credential.plaintext)
    assert not looks_like("krt", credential.plaintext)
    assert not looks_like("kat", f"{credential.plaintext}extra")


def test_all_credential_prefixes_have_the_strict_format() -> None:
    for prefix in ("kat", "krt", "kws", "kfl", "kin"):
        credential = new_credential(prefix)

        assert looks_like(prefix, credential.plaintext)
        assert not looks_like(prefix, credential.plaintext.replace("_", ".", 1))


def test_user_code_uses_crockford_alphabet_and_has_separate_display_format() -> None:
    code = new_user_code()

    assert re.fullmatch(r"[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{10}", code)
    assert format_user_code(code) == f"{code[:5]}-{code[5:]}"


def test_user_code_normalisation() -> None:
    assert normalize_user_code(" abcde-fghjk ") == "ABCDEFGHJK"
    assert normalize_user_code("0O1IL-0o1il") == "0011100111"
    assert normalize_user_code("AB CDE-FG HJK") == "ABCDEFGHJK"
    assert normalize_user_code("ABCD-EFGH") is None
    assert normalize_user_code("ABCDE-UFGHJ") is None


def test_email_code_is_six_zero_padded_digits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(credentials.secrets, "randbelow", lambda upper: 42)

    assert new_email_code() == "000042"


def test_keyed_hash_depends_on_the_key() -> None:
    first = keyed_hash(b"a" * 32, "same value")
    second = keyed_hash(b"b" * 32, "same value")

    assert re.fullmatch(r"[0-9a-f]{64}", first)
    assert first != second


def test_load_secret_key_reads_raw_bytes_and_rejects_short_files(tmp_path: Path) -> None:
    valid = tmp_path / "valid-secret-key"
    valid.write_bytes(b"\x00" * 31 + b"\n")
    short = tmp_path / "short-secret-key"
    short.write_bytes(b"x" * 31)

    assert load_secret_key(valid) == b"\x00" * 31 + b"\n"
    with pytest.raises(ConfigError, match="secret key file"):
        load_secret_key(short)
    with pytest.raises(ConfigError, match="secret key file"):
        load_secret_key(tmp_path / "missing-secret-key")


def _database(path: Path) -> Database:
    db = Database(path)
    db.migrate()
    return db


def test_audit_record_participates_in_callers_transaction(tmp_path: Path) -> None:
    db = _database(tmp_path / "audit.db")
    audit = AuditLog(db, FakeClock())

    with pytest.raises(RuntimeError), db.connect() as connection:
        audit.record(
            connection,
            action="owner.created",
            actor_user_id="owner",
            details={"method": "cli"},
        )
        raise RuntimeError("roll back")

    assert audit.page(before_seq=None) == []


def test_audit_page_is_newest_first_and_before_seq_is_exclusive(tmp_path: Path) -> None:
    db = _database(tmp_path / "audit.db")
    clock = FakeClock()
    audit = AuditLog(db, clock)

    for number in range(1, 4):
        with db.connect() as connection:
            audit.record(
                connection,
                action=f"test.event_{number}",
                actor_user_id=None,
                device_session_id=f"device-{number}",
                target_type="user",
                target_id=str(number),
                details={"number": number, "ok": True},
            )
        clock.advance(1)

    page = audit.page(before_seq=None, limit=2)
    older = audit.page(before_seq=page[-1].seq, limit=2)

    assert [event.seq for event in page] == [3, 2]
    assert [event.seq for event in older] == [1]
    assert page[0].at == "2026-01-01T00:00:02Z"
    assert page[0].details == {"number": 3, "ok": True}


@pytest.mark.parametrize(
    "key",
    ["token", "authCode", "client_secret_hint", "PASSWORD-reset", "passcode_hint"],
)
def test_audit_details_refuse_sensitive_key_substrings(tmp_path: Path, key: str) -> None:
    db = _database(tmp_path / "audit.db")
    audit = AuditLog(db, FakeClock())

    with pytest.raises(ValueError, match="sensitive"):
        with db.connect() as connection:
            audit.record(
                connection,
                action="auth.sign_in_denied",
                actor_user_id=None,
                details={key: "must not be stored"},
            )


def test_audit_details_refuse_non_scalar_values(tmp_path: Path) -> None:
    db = _database(tmp_path / "audit.db")
    audit = AuditLog(db, FakeClock())

    with pytest.raises(ValueError, match="values"):
        with db.connect() as connection:
            audit.record(
                connection,
                action="test.invalid_details",
                actor_user_id=None,
                details={"nested": ["not allowed"]},  # type: ignore[dict-item]
            )


def test_rate_limiter_uses_a_sliding_window_per_key() -> None:
    clock = FakeClock()
    limiter = RateLimiter(clock)

    assert limiter.allow("first", limit=2, window_s=10)
    clock.advance(1)
    assert limiter.allow("first", limit=2, window_s=10)
    assert not limiter.allow("first", limit=2, window_s=10)
    assert limiter.allow("other", limit=2, window_s=10)

    clock.advance(9)

    assert limiter.allow("first", limit=2, window_s=10)

