"""Short-lived, note-scoped Ed25519 passes for the sync server."""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
import warnings
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
)
from joserfc import jwt
from joserfc.errors import SecurityWarning
from joserfc.jwk import OKPKey

from knowledge_api.clock import Clock, format_utc
from knowledge_api.config import ConfigError
from knowledge_api.db import Database

from .policy import NotVisible, Permission, require_node
from .roots import require_root_revision

PassMode = Literal["read", "edit"]


@dataclass(frozen=True)
class PassKey:
    private_key: OKPKey
    public_jwk: dict[str, str]
    kid: str


@dataclass(frozen=True)
class PassKeys:
    current: PassKey
    previous: PassKey | None = None


@dataclass(frozen=True)
class PassGrant:
    node_id: str
    token: str
    mode: PassMode
    expires_in: int


def _load_pass_key(path: Path) -> PassKey:
    try:
        encoded = path.read_bytes()
        if not encoded.startswith(b"-----BEGIN PRIVATE KEY-----\n"):
            raise ValueError("not PKCS#8 PEM")
        private = serialization.load_pem_private_key(encoded, password=None)
    except (OSError, TypeError, ValueError) as exc:
        raise ConfigError(f"pass signing key file {path} is not a valid Ed25519 PKCS#8 PEM") from exc
    if not isinstance(private, Ed25519PrivateKey):
        raise ConfigError(f"pass signing key file {path} is not a valid Ed25519 PKCS#8 PEM")

    public = private.public_key()
    raw = public.public_bytes(
        serialization.Encoding.Raw,
        serialization.PublicFormat.Raw,
    )
    kid = hashlib.sha256(raw).hexdigest()[:16]
    public_jwk = OKPKey.import_key(public).as_dict()
    public_jwk.update({"kid": kid, "alg": "EdDSA", "use": "sig"})
    return PassKey(
        private_key=OKPKey.import_key(private),
        public_jwk=public_jwk,
        kid=kid,
    )


def load_pass_keys(current: Path, previous: Path | None) -> PassKeys:
    """Load the active signing key and optional rotation predecessor."""

    return PassKeys(
        current=_load_pass_key(current),
        previous=None if previous is None else _load_pass_key(previous),
    )


class PassIssuer:
    def __init__(self, keys: PassKeys, clock: Clock) -> None:
        self.keys = keys
        self._clock = clock

    def issue(
        self,
        user_id: str,
        session_id: str,
        node_id: str,
        mode: PassMode,
    ) -> str:
        if mode not in ("read", "edit"):
            raise ValueError("pass mode must be read or edit")
        issued_at = int(self._clock.now().timestamp())
        # The protocol contract requires the JOSE name EdDSA. joserfc 1.8
        # warns about RFC 9864's algorithm-status change even when EdDSA is
        # explicitly allowlisted, so suppress that one warning at this call.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", SecurityWarning)
            return jwt.encode(
                {
                    "alg": "EdDSA",
                    "typ": "akashic-pass",
                    "kid": self.keys.current.kid,
                },
                {
                    "iss": "knowledge-api",
                    "aud": "akashic-sync",
                    "sub": user_id,
                    "sid": session_id,
                    "doc": node_id,
                    "mode": mode,
                    "iat": issued_at,
                    "exp": issued_at + 300,
                    "jti": secrets.token_hex(16),
                },
                self.keys.current.private_key,
                algorithms=["EdDSA"],
            )

    def public_jwks(self) -> list[dict[str, str]]:
        keys = [dict(self.keys.current.public_jwk)]
        if self.keys.previous is not None:
            keys.append(dict(self.keys.previous.public_jwk))
        return keys

    def now(self) -> datetime:
        """Return the issuer clock's current time for admission revalidation."""

        return self._clock.now()


class PassService:
    def __init__(self, db: Database, issuer: PassIssuer) -> None:
        self._db = db
        self._issuer = issuer

    def awareness_name(self, user_id: str, vault_id: str) -> str | None:
        """The relay's cursor label: the people-list name in a shared vault.

        ``None`` when the roster is the owner alone, so the relay keeps the
        sender's own device label (the owner's devices only see each other).
        """

        from .shares import people_rows

        with self._db.connect() as conn:
            rows = people_rows(conn, vault_id)
        if all(row["role"] == "owner" for row in rows):
            return None
        return next((row["display_name"] for row in rows if row["user_id"] == user_id), "Someone")

    def validate(
        self,
        session_id: str,
        user_id: str,
        node_id: str,
        mode: PassMode,
        client_revision: int = 5,
    ) -> tuple[PassMode, str] | None:
        """Recompute admissibility and return the allowed mode and authoritative vault.

        ``None`` deliberately collapses revoked/expired sessions, inactive users,
        and absent, trashed, foreign, or non-note nodes into one denial.
        """

        now = format_utc(self._issuer.now())
        with self._db.connect() as conn:
            session = conn.execute(
                """SELECT 1
                   FROM device_sessions AS s
                   JOIN users AS u ON u.id = s.user_id
                   WHERE s.id = ? AND s.user_id = ?
                     AND s.revoked_at IS NULL
                     AND julianday(s.expires_at) > julianday(?)
                     AND u.status = 'active'""",
                (session_id, user_id, now),
            ).fetchone()
            if session is None:
                return None
            try:
                node = require_node(conn, user_id, node_id, Permission.READ)
            except NotVisible:
                return None
            require_root_revision(conn, node["vault_id"], client_revision)
            if node["kind"] != "note":
                return None

            if mode == "read":
                return "read", node["vault_id"]
            try:
                require_node(conn, user_id, node_id, Permission.WRITE)
            except NotVisible:
                return "read", node["vault_id"]
            return "edit", node["vault_id"]

    def issue_batch(
        self,
        user_id: str,
        session_id: str,
        node_ids: list[str],
        client_revision: int = 5,
    ) -> list[PassGrant]:
        grants: list[PassGrant] = []
        with self._db.connect() as conn:
            for node_id in node_ids:
                try:
                    node = require_node(
                        conn,
                        user_id,
                        node_id,
                        Permission.READ,
                    )
                except NotVisible:
                    if self._is_member_of_trashed_root(conn, user_id, node_id):
                        raise
                    continue
                require_root_revision(conn, node["vault_id"], client_revision)
                if node["kind"] != "note":
                    continue
                mode: PassMode = "read"
                try:
                    require_node(
                        conn,
                        user_id,
                        node_id,
                        Permission.WRITE,
                    )
                except NotVisible:
                    pass
                else:
                    mode = "edit"
                grants.append(
                    PassGrant(
                        node_id=node_id,
                        token=self._issuer.issue(
                            user_id,
                            session_id,
                            node_id,
                            mode,
                        ),
                        mode=mode,
                        expires_in=300,
                    )
                )
        return grants

    @staticmethod
    def _is_member_of_trashed_root(
        conn: sqlite3.Connection,
        user_id: str,
        node_id: str,
    ) -> bool:
        row = conn.execute(
            """SELECT 1
               FROM nodes AS n
               JOIN vaults AS v ON v.id = n.vault_id
               LEFT JOIN vault_shares AS s
                 ON s.vault_id = v.id AND s.user_id = ?
                    AND s.status = 'active'
               WHERE n.id = ? AND v.deleted_at IS NOT NULL
                 AND (v.owner_id = ? OR s.user_id IS NOT NULL)
               LIMIT 1""",
            (user_id, node_id, user_id),
        ).fetchone()
        return row is not None
