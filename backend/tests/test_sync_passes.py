from __future__ import annotations

import base64
import json
import stat
import warnings
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from joserfc import jwt
from joserfc.errors import SecurityWarning
from joserfc.jwk import KeySet, OKPKey
from joserfc.jwt import JWTClaimsRegistry

from knowledge_api import cli
from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.errors import ApiError, ErrorCode
from knowledge_api.sync.passes import PassIssuer, PassService, load_pass_keys
from tests.conftest import FakeClock, make_share


OWNER_ID = "01" * 16
OTHER_USER_ID = "02" * 16
SESSION_ID = "03" * 16
VAULT_ID = "10" * 16
OTHER_VAULT_ID = "11" * 16
NOTE_ID = "20" * 16
TRASHED_NOTE_ID = "21" * 16
FOLDER_ID = "22" * 16
OTHER_NOTE_ID = "23" * 16
UNKNOWN_ID = "ff" * 16


def _write_key(path: Path) -> Ed25519PrivateKey:
    key = Ed25519PrivateKey.generate()
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return key


@pytest.fixture
def issuer(tmp_path: Path, clock: FakeClock) -> PassIssuer:
    current = tmp_path / "current.pem"
    _write_key(current)
    return PassIssuer(load_pass_keys(current, None), clock)


def _decode_and_verify(
    token: str,
    issuer: PassIssuer,
    clock: FakeClock,
) -> dict[str, object]:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SecurityWarning)
        decoded = jwt.decode(
            token,
            KeySet.import_key_set({"keys": issuer.public_jwks()}),
            algorithms=["EdDSA"],
        )
    JWTClaimsRegistry(
        now=lambda: int(clock.now().timestamp()),
        iss={"essential": True, "value": "knowledge-api"},
        aud={"essential": True, "value": "akashic-sync"},
        sub={"essential": True},
        iat={"essential": True},
        exp={"essential": True},
        jti={"essential": True},
        sid={"essential": True},
        doc={"essential": True},
        mode={"essential": True, "values": ["read", "edit"]},
    ).validate(decoded.claims)
    return decoded.claims


def _encoded_part(value: dict[str, object]) -> str:
    return base64.urlsafe_b64encode(
        json.dumps(value, separators=(",", ":")).encode("utf-8")
    ).decode("ascii").rstrip("=")


def test_pass_round_trip_has_exact_header_and_claims(
    issuer: PassIssuer,
    clock: FakeClock,
) -> None:
    token = issuer.issue(OWNER_ID, SESSION_ID, NOTE_ID, "edit")
    header_part = token.split(".", 1)[0]
    header = json.loads(base64.urlsafe_b64decode(header_part + "=="))

    assert header == {
        "alg": "EdDSA",
        "typ": "akashic-pass",
        "kid": issuer.public_jwks()[0]["kid"],
    }
    claims = _decode_and_verify(token, issuer, clock)
    issued_at = int(clock.now().timestamp())
    assert claims == {
        "iss": "knowledge-api",
        "aud": "akashic-sync",
        "sub": OWNER_ID,
        "sid": SESSION_ID,
        "doc": NOTE_ID,
        "mode": "edit",
        "iat": issued_at,
        "exp": issued_at + 300,
        "jti": claims["jti"],
    }
    assert isinstance(claims["jti"], str) and claims["jti"]


def test_tampered_payload_fails_joserfc_verification(
    issuer: PassIssuer,
    clock: FakeClock,
) -> None:
    token = issuer.issue(OWNER_ID, SESSION_ID, NOTE_ID, "read")
    header, payload, signature = token.split(".")
    claims = json.loads(base64.urlsafe_b64decode(payload + "=="))
    claims["doc"] = UNKNOWN_ID
    tampered = ".".join((header, _encoded_part(claims), signature))

    with pytest.raises(Exception):
        _decode_and_verify(tampered, issuer, clock)


def test_wrong_audience_fails_claim_verification(
    tmp_path: Path,
    issuer: PassIssuer,
    clock: FakeClock,
) -> None:
    valid = _decode_and_verify(
        issuer.issue(OWNER_ID, SESSION_ID, NOTE_ID, "read"), issuer, clock
    )
    valid["aud"] = "some-other-service"
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SecurityWarning)
        token = jwt.encode(
            {
                "alg": "EdDSA",
                "typ": "akashic-pass",
                "kid": issuer.public_jwks()[0]["kid"],
            },
            valid,
            issuer.keys.current.private_key,
            algorithms=["EdDSA"],
        )
    with pytest.raises(Exception):
        _decode_and_verify(token, issuer, clock)


def test_pass_expires_after_300_seconds(
    issuer: PassIssuer,
    clock: FakeClock,
) -> None:
    token = issuer.issue(OWNER_ID, SESSION_ID, NOTE_ID, "read")
    clock.advance(301)

    with pytest.raises(Exception):
        _decode_and_verify(token, issuer, clock)


def test_unknown_kid_fails_even_with_a_valid_signature(
    issuer: PassIssuer,
    clock: FakeClock,
) -> None:
    claims = _decode_and_verify(
        issuer.issue(OWNER_ID, SESSION_ID, NOTE_ID, "read"), issuer, clock
    )
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SecurityWarning)
        token = jwt.encode(
            {"alg": "EdDSA", "typ": "akashic-pass", "kid": "unknown-key-id"},
            claims,
            issuer.keys.current.private_key,
            algorithms=["EdDSA"],
        )

    with pytest.raises(Exception):
        _decode_and_verify(token, issuer, clock)


def test_previous_key_is_published_second(tmp_path: Path, clock: FakeClock) -> None:
    current = tmp_path / "current.pem"
    previous = tmp_path / "previous.pem"
    current_private = _write_key(current)
    previous_private = _write_key(previous)

    issuer = PassIssuer(load_pass_keys(current, previous), clock)
    keys = issuer.public_jwks()

    assert len(keys) == 2
    assert keys[0]["kid"] != keys[1]["kid"]
    assert keys[0]["x"] == OKPKey.import_key(current_private).as_dict()["x"]
    assert keys[1]["x"] == OKPKey.import_key(previous_private).as_dict()["x"]
    assert all("d" not in key for key in keys)


def _insert_user(
    database: Database,
    clock: FakeClock,
    user_id: str,
    email: str,
    role: str,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, 'User', ?, 'active', 'default', 4096, 0, ?, ?)""",
            (user_id, email, role, now, now),
        )


def _insert_vault(
    database: Database,
    clock: FakeClock,
    vault_id: str,
    owner_id: str,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO vaults(id, owner_id, name, created_at, updated_at)
               VALUES (?, ?, 'Personal', ?, ?)""",
            (vault_id, owner_id, now, now),
        )


def _insert_node(
    database: Database,
    clock: FakeClock,
    node_id: str,
    vault_id: str,
    *,
    kind: str,
    deleted: bool = False,
) -> None:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO nodes
               (id, vault_id, name, name_key, kind, created_at, updated_at,
                deleted_at, purge_after)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                node_id,
                vault_id,
                node_id,
                node_id,
                kind,
                now,
                now,
                now if deleted else None,
                now if deleted else None,
            ),
        )


@pytest.mark.parametrize("mode", ["read", "edit"])
def test_validate_returns_vault_id(database: Database, clock: FakeClock, issuer: PassIssuer, mode) -> None:
    _insert_user(database, clock, OWNER_ID, "owner@example.com", "owner")
    _insert_user(database, clock, OTHER_USER_ID, "other@example.com", "member")
    _insert_vault(database, clock, VAULT_ID, OWNER_ID)
    _insert_vault(database, clock, OTHER_VAULT_ID, OTHER_USER_ID)
    _insert_node(database, clock, NOTE_ID, VAULT_ID, kind="note")
    _insert_node(database, clock, OTHER_NOTE_ID, OTHER_VAULT_ID, kind="note")
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO device_sessions
               (id, user_id, created_at, last_seen_at, expires_at)
               VALUES (?, ?, ?, ?, '2030-01-01T00:00:00Z')""",
            (SESSION_ID, OTHER_USER_ID, now, now),
        )
    make_share(database, VAULT_ID, OTHER_USER_ID, "editor")
    service = PassService(database, issuer)
    assert service.validate(SESSION_ID, OTHER_USER_ID, NOTE_ID, mode) == (mode, VAULT_ID)
    assert service.validate(SESSION_ID, OTHER_USER_ID, OTHER_NOTE_ID, mode) == (mode, OTHER_VAULT_ID)
    with database.connect() as conn:
        conn.execute("UPDATE vault_shares SET role = 'viewer'")
    assert service.validate(SESSION_ID, OTHER_USER_ID, NOTE_ID, mode) == ("read", VAULT_ID)
    with database.connect() as conn:
        conn.execute("UPDATE vault_shares SET status = 'removed'")
    assert service.validate(SESSION_ID, OTHER_USER_ID, NOTE_ID, mode) is None


def test_issue_batch_only_returns_visible_live_notes(
    database: Database,
    clock: FakeClock,
    issuer: PassIssuer,
) -> None:
    _insert_user(database, clock, OWNER_ID, "owner@example.com", "owner")
    _insert_user(database, clock, OTHER_USER_ID, "other@example.com", "member")
    _insert_vault(database, clock, VAULT_ID, OWNER_ID)
    _insert_vault(database, clock, OTHER_VAULT_ID, OTHER_USER_ID)
    _insert_node(database, clock, NOTE_ID, VAULT_ID, kind="note")
    _insert_node(
        database, clock, TRASHED_NOTE_ID, VAULT_ID, kind="note", deleted=True
    )
    _insert_node(database, clock, FOLDER_ID, VAULT_ID, kind="folder")
    _insert_node(database, clock, OTHER_NOTE_ID, OTHER_VAULT_ID, kind="note")
    service = PassService(database, issuer)

    grants = service.issue_batch(
        OWNER_ID,
        SESSION_ID,
        [NOTE_ID, TRASHED_NOTE_ID, FOLDER_ID, UNKNOWN_ID, OTHER_NOTE_ID],
    )

    assert [(grant.node_id, grant.mode, grant.expires_in) for grant in grants] == [
        (NOTE_ID, "edit", 300)
    ]
    assert _decode_and_verify(grants[0].token, issuer, clock)["doc"] == NOTE_ID
    assert service.issue_batch(OWNER_ID, SESSION_ID, [OTHER_NOTE_ID]) == []
    assert service.issue_batch(OWNER_ID, SESSION_ID, [UNKNOWN_ID]) == []


def test_revision_gate_applies_to_issuance_but_not_relay_validation(
    database: Database,
    clock: FakeClock,
    issuer: PassIssuer,
) -> None:
    _insert_user(database, clock, OWNER_ID, "owner@example.com", "owner")
    _insert_vault(database, clock, VAULT_ID, OWNER_ID)
    _insert_node(database, clock, NOTE_ID, VAULT_ID, kind="note")
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET min_client_revision = 6 WHERE id = ?",
            (VAULT_ID,),
        )
        conn.execute(
            """INSERT INTO device_sessions
               (id, user_id, created_at, last_seen_at, expires_at)
               VALUES (?, ?, ?, ?, '2030-01-01T00:00:00Z')""",
            (SESSION_ID, OWNER_ID, now, now),
        )
    service = PassService(database, issuer)

    with pytest.raises(ApiError) as refused:
        service.issue_batch(
            OWNER_ID,
            SESSION_ID,
            [NOTE_ID],
            client_revision=5,
        )
    assert (refused.value.status, refused.value.code) == (
        426,
        ErrorCode.UPDATE_REQUIRED,
    )

    grants = service.issue_batch(
        OWNER_ID,
        SESSION_ID,
        [NOTE_ID],
        client_revision=6,
    )
    assert [(grant.node_id, grant.mode) for grant in grants] == [
        (NOTE_ID, "edit")
    ]
    assert service.validate(SESSION_ID, OWNER_ID, NOTE_ID, "edit") == (
        "edit",
        VAULT_ID,
    )


def test_another_users_note_response_equals_unknown(
    database: Database,
    clock: FakeClock,
    issuer: PassIssuer,
) -> None:
    _insert_user(database, clock, OWNER_ID, "owner@example.com", "owner")
    _insert_user(database, clock, OTHER_USER_ID, "other@example.com", "member")
    _insert_vault(database, clock, VAULT_ID, OWNER_ID)
    _insert_vault(database, clock, OTHER_VAULT_ID, OTHER_USER_ID)
    _insert_node(database, clock, OTHER_NOTE_ID, OTHER_VAULT_ID, kind="note")
    service = PassService(database, issuer)

    foreign = service.issue_batch(OWNER_ID, SESSION_ID, [OTHER_NOTE_ID])
    unknown = service.issue_batch(OWNER_ID, SESSION_ID, [UNKNOWN_ID])

    assert foreign == unknown == []


def test_cli_init_pass_key_writes_pkcs8_pem_0600_and_refuses_overwrite(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    path = tmp_path / "pass-key.pem"

    assert cli.main(["secret", "init-pass-key", "--path", str(path)]) == 0
    original = path.read_bytes()
    loaded = serialization.load_pem_private_key(original, password=None)
    assert isinstance(loaded, Ed25519PrivateKey)
    assert original.startswith(b"-----BEGIN PRIVATE KEY-----\n")
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert capsys.readouterr().out.strip() == str(path)

    assert cli.main(["secret", "init-pass-key", "--path", str(path)]) == 2
    assert path.read_bytes() == original
    assert "already exists" in capsys.readouterr().err.lower()
