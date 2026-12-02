from __future__ import annotations

import hashlib
import re
import threading
from concurrent.futures import ThreadPoolExecutor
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

_VALID_CREDENTIAL_ID = "0123456789abcdef"
_VALID_CREDENTIAL_SECRET = "A" * 43
_VALID_CREDENTIAL = f"kat_{_VALID_CREDENTIAL_ID}_{_VALID_CREDENTIAL_SECRET}"
_CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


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


def test_credential_generation_uses_secrets_module(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, int]] = []

    def token_hex(byte_count: int) -> str:
        calls.append(("token_hex", byte_count))
        return "ab" * 8

    def token_urlsafe(byte_count: int) -> str:
        calls.append(("token_urlsafe", byte_count))
        return "Z" * 43

    monkeypatch.setattr(credentials.secrets, "token_hex", token_hex)
    monkeypatch.setattr(credentials.secrets, "token_urlsafe", token_urlsafe)

    credential = new_credential("kat")

    assert credential.id == "ab" * 8
    assert credential.plaintext == f"kat_{'ab' * 8}_{'Z' * 43}"
    assert calls == [("token_hex", 8), ("token_urlsafe", 32)]


def test_all_credential_prefixes_have_the_strict_format() -> None:
    for prefix in ("kat", "krt", "kws", "kfl", "kin"):
        credential = new_credential(prefix)

        assert looks_like(prefix, credential.plaintext)
        assert not looks_like(prefix, credential.plaintext.replace("_", ".", 1))


@pytest.mark.parametrize(
    "malformed",
    [
        f"krt_{_VALID_CREDENTIAL_ID}_{_VALID_CREDENTIAL_SECRET}",
        f"kat_0123456789abcdeF_{_VALID_CREDENTIAL_SECRET}",
        f"kat_{_VALID_CREDENTIAL_ID[:-1]}_{_VALID_CREDENTIAL_SECRET}",
        f"kat_{_VALID_CREDENTIAL_ID}0_{_VALID_CREDENTIAL_SECRET}",
        f"kat_{_VALID_CREDENTIAL_ID}_{_VALID_CREDENTIAL_SECRET[:-1]}",
        f"kat_{_VALID_CREDENTIAL_ID}_{_VALID_CREDENTIAL_SECRET}A",
        f"kat_{_VALID_CREDENTIAL_ID}_{'A' * 42}+",
        f"kat__{_VALID_CREDENTIAL_ID}_{_VALID_CREDENTIAL_SECRET}",
        f"{_VALID_CREDENTIAL}_",
        f" {_VALID_CREDENTIAL}",
        f"{_VALID_CREDENTIAL}\n",
    ],
    ids=[
        "wrong-prefix",
        "upper-case-hex-id",
        "short-id",
        "long-id",
        "short-secret",
        "long-secret",
        "non-base64url-secret",
        "extra-separator",
        "extra-trailing-underscore",
        "leading-whitespace",
        "trailing-whitespace",
    ],
)
def test_looks_like_rejects_malformed_credentials(malformed: str) -> None:
    assert not looks_like("kat", malformed)


def test_user_code_uses_crockford_alphabet_and_has_separate_display_format() -> None:
    code = new_user_code()

    assert re.fullmatch(r"[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{10}", code)
    assert format_user_code(code) == f"{code[:5]}-{code[5:]}"


def test_user_code_generation_uses_secrets_module(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    expected = "0123456789"
    characters = iter(expected)
    alphabets: list[str] = []

    def choice(alphabet: str) -> str:
        alphabets.append(alphabet)
        return next(characters)

    monkeypatch.setattr(credentials.secrets, "choice", choice)

    assert new_user_code() == expected
    assert alphabets == [_CROCKFORD_ALPHABET] * 10


def test_user_code_normalisation() -> None:
    assert normalize_user_code(" abcde-fghjk ") == "ABCDEFGHJK"
    assert normalize_user_code("0O1IL-0o1il") == "0011100111"
    assert normalize_user_code("AB CDE-FG HJK") == "ABCDEFGHJK"
    assert normalize_user_code("ABCD-EFGH") is None
    assert normalize_user_code("ABCDE-UFGHJ") is None


@pytest.mark.parametrize(
    "malformed",
    [
        "",
        "012345678",
        "01234567890",
        "ABCDEUFGHJ",
        "ABCDE_FGHJ",
        "ABCDE/FGHJ",
        "ABCDE\tFGHJK",
        "ABCDÉFGHJK",
    ],
    ids=[
        "empty",
        "short",
        "long",
        "excluded-crockford-character",
        "underscore",
        "punctuation",
        "inner-tab",
        "non-ascii",
    ],
)
def test_normalize_user_code_rejects_malformed_input(malformed: str) -> None:
    assert normalize_user_code(malformed) is None


def test_email_code_is_six_zero_padded_digits(monkeypatch: pytest.MonkeyPatch) -> None:
    upper_bounds: list[int] = []

    def randbelow(upper: int) -> int:
        upper_bounds.append(upper)
        return 42

    monkeypatch.setattr(credentials.secrets, "randbelow", randbelow)

    assert new_email_code() == "000042"
    assert upper_bounds == [10**6]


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

    clock.advance(9)
    assert limiter.allow("first", limit=2, window_s=10)

    clock.advance(2)
    assert limiter.allow("first", limit=2, window_s=10)

    clock.advance(1)
    # Both fixed-window variants allow here; a sliding window must refuse.
    assert not limiter.allow("first", limit=2, window_s=10)

    clock.advance(7.5)
    # The refused call recorded nothing, and only the t=11 hit remains.
    assert limiter.allow("first", limit=2, window_s=10)


def test_rate_limiter_is_thread_safe_for_one_key() -> None:
    limiter = RateLimiter(FakeClock())
    limit = 7
    contenders = 24
    start = threading.Barrier(contenders)

    def attempt() -> bool:
        start.wait(timeout=10)
        return limiter.allow("shared", limit=limit, window_s=60)

    with ThreadPoolExecutor(max_workers=contenders) as executor:
        results = list(executor.map(lambda _: attempt(), range(contenders)))

    assert results.count(True) == limit
    assert results.count(False) == contenders - limit


def test_rate_limiter_removes_stale_buckets_and_bounds_hits() -> None:
    clock = FakeClock()
    limiter = RateLimiter(clock)

    assert limiter.allow("stale", limit=2, window_s=5)
    assert limiter.allow("stale", limit=2, window_s=5)
    for _ in range(10):
        assert not limiter.allow("stale", limit=2, window_s=5)

    stale_bucket = limiter._buckets[("stale", 2, 5.0)]
    assert len(stale_bucket.hits) == 2

    clock.advance(5)
    assert limiter.allow("fresh", limit=1, window_s=30)

    assert set(limiter._buckets) == {("fresh", 1, 30.0)}


def test_rate_limiter_same_key_has_independent_window_policies() -> None:
    clock = FakeClock()
    limiter = RateLimiter(clock)

    assert limiter.allow("shared", limit=1, window_s=1)
    assert limiter.allow("shared", limit=1, window_s=100)

    clock.advance(2)

    assert limiter.allow("shared", limit=1, window_s=1)
    assert not limiter.allow("shared", limit=1, window_s=100)


def test_rate_limiter_same_key_has_independent_limit_policies() -> None:
    limiter = RateLimiter(FakeClock())

    assert limiter.allow("shared", limit=1, window_s=60)
    assert limiter.allow("shared", limit=2, window_s=60)
    assert limiter.allow("shared", limit=2, window_s=60)
    assert not limiter.allow("shared", limit=1, window_s=60)
    assert not limiter.allow("shared", limit=2, window_s=60)

