"""Whole-vault grants exercised through the real service entry points (design §4.1)."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass
from pathlib import Path
from secrets import token_hex
from types import SimpleNamespace

import pytest
from starlette.requests import Request

from knowledge_api.api_sync import _restore_version
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.config import Settings
from knowledge_api.db import Database
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.documents import DocumentService, Editor
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.files import FileService
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.passes import PassIssuer, PassService, load_pass_keys
from knowledge_api.sync.policy import NotVisible, VaultRole, vault_role
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import ShareService
from knowledge_api.sync.staging import StagingStore
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, make_share
from tests.test_api_sync import FakeSyncClient, _document_state
from tests.test_sync_passes import _decode_and_verify, _write_key
from tests.test_sync_policy import insert_user

OWNER, GRANTEE, VAULT = "01" * 16, "02" * 16, "10" * 16
OWNER_SESSION, GRANTEE_SESSION = "30" * 16, "31" * 16
NOTE, FILE, FOLDER, TRASH = (value * 16 for value in ("40", "41", "42", "43"))
CONTENT = b"file content"
CONTENT_SHA = hashlib.sha256(CONTENT).hexdigest()
JPEG = b"\xff\xd8\xffthumbnail"

READ_OPS = {
    "get_tree", "feed", "list_trash", "note_read", "note_versions",
    "file_content", "file_versions", "thumbnail_get", "version_thumbnail_get",
    "issue_batch", "validate_read", "validate_edit",
}
WRITE_OPS = {
    "create", "rename", "move", "delete", "note_version_restore",
    "file_version_restore", "upload_start", "thumbnail_put", "version_thumbnail_put",
}
OPERATIONS = sorted(READ_OPS | WRITE_OPS | {"restore_from_trash", "empty_trash"})
# Expected outcomes are specified here, independently of the production policy.
ALLOWED = {
    "viewer": READ_OPS,
    "editor": READ_OPS | WRITE_OPS,
    "manager": READ_OPS | WRITE_OPS | {"restore_from_trash"},
    "owner": set(OPERATIONS),
}
STATES = [
    "none", "waiting", "declined", "expired", "withdrawn", "removed", "left",
    "viewer", "editor", "manager", "owner", "suspended-editor",
    # R25: an active manager grant in a vault whose owner is no longer active.
    "owner-suspended", "owner-deleted",
]
# How each inactive-owner state changes the owner's account row (deletion mirrors the tombstone).
INACTIVE_OWNER = {
    "owner-suspended": "UPDATE users SET status = 'suspended' WHERE id = ?",
    "owner-deleted": """UPDATE users SET status = 'deleted', email = NULL,
                               display_name = 'Deleted user' WHERE id = ?""",
}


@dataclass
class SharingCase:
    db: Database
    tree: TreeService
    documents: DocumentService
    files: FileService
    passes: PassService
    issuer: PassIssuer
    clock: FakeClock
    audit: AuditLog
    note_version: str
    file_version: str

    def restore_note(self, user: str, session: str, node: str):
        sync = FakeSyncClient(flushed_text="original note", previous_text="original note")
        sync.on_replace = lambda node_id, text: self.documents.store(
            node_id, _document_state(text), [Editor(user, session)],
        )
        request = Request({
            "type": "http",
            "state": {"user": SimpleNamespace(id=user), "device_session": SimpleNamespace(id=session)},
            "app": SimpleNamespace(state=SimpleNamespace(
                database=self.db, documents=self.documents, sync_client=sync, audit_log=self.audit,
                clock=self.clock,
            )),
        })
        return _restore_version(request, node, self.note_version)

    def invoke(self, operation: str, user: str, session: str, *, missing: bool = False):
        vault = token_hex(16) if missing else VAULT
        note = token_hex(16) if missing else NOTE
        file = token_hex(16) if missing else FILE
        trash = token_hex(16) if missing else TRASH
        if operation == "get_tree":
            result = self.tree.get_tree(user, vault)
            assert {row.id for row in result.nodes} == {NOTE, FILE, FOLDER}
        elif operation == "feed":
            assert self.tree.feed(user, vault, after=0).events
        elif operation == "list_trash":
            assert [row.node_id for row in self.tree.list_trash(user, vault)] == [TRASH]
        elif operation in {"create", "rename", "move", "delete", "restore_from_trash"}:
            ops = {
                "create": TreeOp(token_hex(16), "create", token_hex(16), name="created.md", kind="note"),
                "rename": TreeOp(token_hex(16), "rename", note, name="renamed.md", expected_revision=1),
                "move": TreeOp(token_hex(16), "move", note, parent_id=FOLDER, expected_revision=1),
                "delete": TreeOp(token_hex(16), "delete", note, expected_revision=1),
                "restore_from_trash": TreeOp(token_hex(16), "restore", trash),
            }
            result, = self.tree.apply_ops(user, session, vault, [ops[operation]])
            assert result.status == "ok"
        elif operation == "empty_trash":
            self.tree.empty_trash(user, session, vault)
            assert self.tree.list_trash(user, vault) == []
        elif operation == "note_read":
            assert self.documents.version_text(user, note, self.note_version) == "original note"
        elif operation == "note_versions":
            assert self.note_version in [v.id for v in self.documents.list_versions(user, note)]
        elif operation == "note_version_restore":
            assert self.restore_note(user, session, note).restored is True
            assert any(v.reason == "restored" for v in self.documents.list_versions(user, note))
        elif operation == "file_content":
            assert self.files.read_range(user, file, self.file_version, 0, None) == (CONTENT, 0, len(CONTENT))
        elif operation == "file_versions":
            assert self.file_version in [v.id for v in self.files.list_versions(user, file)]
        elif operation == "file_version_restore":
            restored = self.files.restore_version(user, session, file, self.file_version)
            assert restored.content.version_id != self.file_version
            assert restored.content.sha256 == CONTENT_SHA
        elif operation == "upload_start":
            upload = self.files.start_upload(
                user, session, vault, file, hashlib.sha256(b"new").hexdigest(), 3,
                self.file_version, token_hex(16),
            )
            assert upload.status == "open"
        elif operation == "thumbnail_put":
            # A valid but absent thumbnail ensures this tests a write, not only a no-op.
            assert self.files.put_content_thumbnail(user, session, file, CONTENT_SHA, JPEG, "image/jpeg") is True
        elif operation == "thumbnail_get":
            assert self.files.get_content_thumbnail(user, file, CONTENT_SHA) == JPEG
        elif operation == "version_thumbnail_put":
            assert self.files.put_thumbnail(user, session, file, self.file_version, JPEG, "image/jpeg") is True
        elif operation == "version_thumbnail_get":
            assert self.files.get_thumbnail(user, file, self.file_version) == JPEG
        elif operation == "issue_batch":
            return self.passes.issue_batch(user, session, [note])
        elif operation.startswith("validate_"):
            return self.passes.validate(session, user, note, operation.removeprefix("validate_"))
        else:
            raise AssertionError(operation)
        return None


@pytest.fixture
def sharing_case(database: Database, settings: Settings, clock: FakeClock, tmp_path: Path):
    now = format_utc(clock.now())
    with database.connect() as conn:
        for user, session in ((OWNER, OWNER_SESSION), (GRANTEE, GRANTEE_SESSION)):
            insert_user(conn, user, f"{user}@example.com", now)
            conn.execute(
                """INSERT INTO device_sessions
                   (id, user_id, name, created_at, last_seen_at, expires_at)
                   VALUES (?, ?, 'Device', ?, ?, '2030-01-01T00:00:00Z')""",
                (session, user, now, now),
            )
    notifier = FeedNotifier()
    audit = AuditLog(database, clock)
    tree = TreeService(database, audit, clock, notifier)
    tree.create_vault(OWNER, OWNER_SESSION, VAULT, "Shared")
    for node, name, kind in (
        (NOTE, "note.md", "note"), (FILE, "file.bin", "file"),
        (FOLDER, "Folder", "folder"), (TRASH, "Trash", "folder"),
    ):
        tree.apply_ops(OWNER, OWNER_SESSION, VAULT, [TreeOp(token_hex(16), "create", node, name=name, kind=kind)])
    tree.apply_ops(OWNER, OWNER_SESSION, VAULT, [TreeOp(token_hex(16), "delete", TRASH, expected_revision=1)])
    blobs = LocalBlobStore(tmp_path / "blobs")
    documents = DocumentService(database, blobs, clock, notifier)
    documents.store(NOTE, _document_state("original note"), [Editor(OWNER, OWNER_SESSION)])
    note_version = documents.list_versions(OWNER, NOTE)[0].id
    files = FileService(database, blobs, StagingStore(tmp_path / "staging"), clock, notifier, audit, settings)
    upload = files.start_upload(OWNER, OWNER_SESSION, VAULT, FILE, CONTENT_SHA, len(CONTENT), None, token_hex(16))
    files.put_piece(OWNER, OWNER_SESSION, upload.upload_id, 0, CONTENT, CONTENT_SHA)
    committed = files.commit_upload(OWNER, OWNER_SESSION, upload.upload_id)
    key = tmp_path / "pass.pem"
    _write_key(key)
    issuer = PassIssuer(load_pass_keys(key, None), clock)
    return SharingCase(
        database, tree, documents, files, PassService(database, issuer), issuer,
        clock, audit, note_version, committed.node.content.version_id,
    )


@pytest.mark.parametrize("state", STATES)
@pytest.mark.parametrize("operation", OPERATIONS)
@pytest.mark.parametrize("inherited", [False, True], ids=["direct", "ancestor"])
def test_sharing_matrix(sharing_case: SharingCase, state: str, operation: str, inherited: bool):
    case = sharing_case
    grant_root = VAULT
    if inherited:
        grant_root = "11" * 16
        case.tree.create_vault(OWNER, OWNER_SESSION, grant_root, "Parent")
        with case.db.connect() as conn:
            conn.execute("UPDATE vaults SET parent_root_id = ? WHERE id = ?", (grant_root, VAULT))
    user, session = (OWNER, OWNER_SESSION) if state == "owner" else (GRANTEE, GRANTEE_SESSION)
    # Fixture content is written while the owner is still active.
    if operation in {"thumbnail_get", "version_thumbnail_get"}:
        case.files.put_content_thumbnail(OWNER, OWNER_SESSION, FILE, CONTENT_SHA, JPEG, "image/jpeg")
    if state not in {"none", "owner"}:
        role = state if state in {"viewer", "editor", "manager"} else "editor"
        role = "manager" if state in INACTIVE_OWNER else role
        status = state if state in {"waiting", "declined", "expired", "withdrawn", "removed", "left"} else "active"
        make_share(case.db, grant_root, user, role, status)
        if state == "suspended-editor":
            with case.db.connect() as conn:
                conn.execute("UPDATE users SET status = 'suspended' WHERE id = ?", (user,))
        if state in INACTIVE_OWNER:
            with case.db.connect() as conn:
                conn.execute(INACTIVE_OWNER[state], (OWNER,))

    allowed = operation in ALLOWED.get(state, set())
    if operation == "issue_batch":
        grants = case.invoke(operation, user, session)
        if not allowed:
            assert grants == case.invoke(operation, user, session, missing=True) == []
        else:
            grant, = grants
            expected_mode = "read" if state == "viewer" else "edit"
            assert (grant.node_id, grant.mode) == (NOTE, expected_mode)
            claims = _decode_and_verify(grant.token, case.issuer, case.clock)
            assert (claims["sub"], claims["sid"], claims["doc"], claims["mode"]) == (user, session, NOTE, expected_mode)
    elif operation.startswith("validate_"):
        result = case.invoke(operation, user, session)
        if not allowed:
            assert result == case.invoke(operation, user, session, missing=True) is None
        else:
            assert result == ("read" if operation == "validate_read" or state == "viewer" else "edit", VAULT)
    elif allowed:
        case.invoke(operation, user, session)
    else:
        with pytest.raises(NotVisible) as denied:
            case.invoke(operation, user, session)
        with pytest.raises(NotVisible) as missing:
            case.invoke(operation, user, session, missing=True)
        assert type(denied.value) is type(missing.value)
        assert denied.value.args == missing.value.args == ()


def test_editor_can_restore_a_version_but_not_from_trash(sharing_case: SharingCase):
    case = sharing_case
    make_share(case.db, VAULT, GRANTEE, "editor")
    case.invoke("note_version_restore", GRANTEE, GRANTEE_SESSION)
    case.invoke("file_version_restore", GRANTEE, GRANTEE_SESSION)
    with pytest.raises(NotVisible):
        case.invoke("restore_from_trash", GRANTEE, GRANTEE_SESSION)
    assert [entry.node_id for entry in case.tree.list_trash(GRANTEE, VAULT)] == [TRASH]


@pytest.mark.parametrize("state", sorted(INACTIVE_OWNER))
@pytest.mark.parametrize("actor", ["owner", "manager"])
def test_inactive_owner_vault_grants_no_role(sharing_case: SharingCase, state: str, actor: str):
    """R25: an inactive owner's vault grants nothing to anyone, the owner included."""
    case = sharing_case
    make_share(case.db, VAULT, GRANTEE, "manager")
    user = OWNER if actor == "owner" else GRANTEE
    with case.db.connect() as conn:
        assert vault_role(conn, user, VAULT) is VaultRole(actor)
        conn.execute(INACTIVE_OWNER[state], (OWNER,))
        assert vault_role(conn, user, VAULT) is None


@pytest.mark.parametrize("role", ["owner", "manager", "editor", "viewer"])
@pytest.mark.parametrize("inherited", [False, True], ids=["direct", "ancestor"])
def test_grant_companions_requires_share_on_lead_and_file_root(
    sharing_case: SharingCase,
    role: str,
    inherited: bool,
):
    case = sharing_case
    shares = ShareService(case.db, case.audit, case.clock)
    companion = "44" * 16
    roots = RootService(case.db, case.clock)
    roots.create_root(
        OWNER,
        OWNER_SESSION,
        root_id=companion,
        name="Image.png",
        kind="file",
    )
    actor = OWNER if role == "owner" else GRANTEE
    if inherited:
        parent = "45" * 16
        roots.create_root(
            OWNER,
            OWNER_SESSION,
            root_id=parent,
            name="Parent",
            kind="folder",
        )
        with case.db.connect() as conn:
            conn.execute(
                "UPDATE vaults SET parent_root_id = ? WHERE id IN (?, ?)",
                (parent, VAULT, companion),
            )
        if role != "owner":
            make_share(case.db, parent, GRANTEE, role)
    elif role != "owner":
        for root in (VAULT, companion):
            shares.invite(OWNER, OWNER_SESSION, root, f"{GRANTEE}@example.com", role)
            invite, = shares.my_invitations(GRANTEE)
            shares.accept(GRANTEE, GRANTEE_SESSION, invite.id)

    if role == "owner" or (role == "manager" and not inherited):
        shares.grant_companions(
            actor,
            GRANTEE_SESSION if actor == GRANTEE else OWNER_SESSION,
            VAULT,
            [companion],
        )
        with case.db.connect() as conn:
            assert conn.execute(
                "SELECT lead_root_id FROM companions WHERE root_id = ?",
                (companion,),
            ).fetchone()[0] == VAULT
    else:
        with pytest.raises(NotVisible):
            shares.grant_companions(
                actor,
                GRANTEE_SESSION,
                VAULT,
                [companion],
            )
        with case.db.connect() as conn:
            assert conn.execute(
                "SELECT 1 FROM companions WHERE root_id = ?", (companion,)
            ).fetchone() is None
