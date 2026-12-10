from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

import pytest

import knowledge_api.sync.roots as roots_module
from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.maintenance import run_maintenance
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import NotVisible, vault_role
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, make_share
from tests.test_api_sync import NOTE_ID, VAULT_ID, sync_case
from tests.test_api_v2 import _auth
from tests.test_sync_split import N, X, split_case


OWNER_ID = "01" * 16
OTHER_OWNER_ID = "02" * 16
MEMBER_ID = "03" * 16
SESSION_ID = "10" * 16
ROOT_ID = "20" * 16
OTHER_ROOT_ID = "21" * 16
FILE_ROOT_ID = "22" * 16
NODE_ID = "30" * 16
VERSION_ID = "31" * 16
VERSION_SHA256 = "ab" * 32


@pytest.mark.parametrize("file", [False, True])
def test_nested_only_manager_rename_conceals_parent_name_collisions(split_case, file):
    c = split_case
    response = c.split(node=NOTE_ID if file else X)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    parent = X if file else None
    for index, name in enumerate(("taken.md", "taken (restored).md", "TAKEN (restored 2).md")):
        assert c.op("create", f"{760 + index:032x}", parent_id=parent, name=name, kind="note").status == "ok"
    make_share(c.app.database, N, c.base.other_id, "manager")
    headers = {**_auth(c.base.other_token), "X-Akashic-Client-Revision": "7"}
    assert N in {root.id for root in c.app.root_service.list_roots(c.base.other_id, 7)}
    assert VAULT_ID not in {root.id for root in c.app.root_service.list_roots(c.base.other_id, 7)}
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq

    taken = c.base.client.patch(f"/v2/roots/{N}", headers=headers, json={"name": "taken.md"})
    assert taken.status_code == 200, taken.text
    assert taken.json()["parent"] is None
    assert taken.json()["name"] == "taken.md"
    assert c.rows("SELECT name FROM vaults WHERE id = ?", (N,)) == [("taken.md",)]
    assert c.rows("SELECT name FROM nodes WHERE id = ?", (mount,)) == [("taken (restored 3).md",)]
    if file:
        assert c.rows("SELECT name FROM nodes WHERE id = ?", (NOTE_ID,)) == [("taken.md",)]
    events = c.app.tree_service.feed(c.base.owner_id, VAULT_ID, cursor).events
    assert [(e.kind, e.node_id, e.node.name) for e in events] == [("node.upsert", mount, "taken (restored 3).md")]

    # Repeating the requested name must reuse the mount's free keep-both name.
    repeat = c.base.client.patch(f"/v2/roots/{N}", headers=headers, json={"name": "taken.md"})
    assert repeat.status_code == 200 and repeat.content == taken.content
    assert c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq == events[0].seq

    free = c.base.client.patch(f"/v2/roots/{N}", headers=headers, json={"name": "free.md"})
    assert free.status_code == 200, free.text
    assert c.rows("SELECT name FROM nodes WHERE id = ?", (mount,)) == [("free.md",)]
    assert taken.content.replace(b'"taken.md"', b'"free.md"') == free.content


@dataclass(frozen=True)
class RootCase:
    database: Database
    clock: FakeClock
    roots: RootService
    tree: TreeService


@pytest.fixture
def root_case(database: Database, clock: FakeClock) -> RootCase:
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.executemany(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, ?, 'member', 'active', 'default', 1048576, 0, ?, ?)""",
            (
                (OWNER_ID, "owner@example.com", "Owner", now, now),
                (OTHER_OWNER_ID, "other-owner@example.com", "Other owner", now, now),
                (MEMBER_ID, "member@example.com", "Member", now, now),
            ),
        )
    notifier = FeedNotifier()
    roots = RootService(database, clock)
    tree = TreeService(database, AuditLog(database, clock), clock, notifier)
    roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=ROOT_ID,
        name="Personal",
        kind="folder",
    )
    return RootCase(database, clock, roots, tree)


def test_create_root_is_exactly_idempotent_and_file_roots_require_revision_6(
    root_case: RootCase,
) -> None:
    original, created = root_case.roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=ROOT_ID,
        name="Personal",
        kind="folder",
    )
    assert created is False
    assert (original.id, original.name, original.kind) == (
        ROOT_ID,
        "Personal",
        "folder",
    )

    for name, kind in (("Renamed", "folder"), ("Personal", "file")):
        with pytest.raises(NotVisible):
            root_case.roots.create_root(
                OWNER_ID,
                SESSION_ID,
                root_id=ROOT_ID,
                name=name,
                kind=kind,
            )

    file_root, created = root_case.roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=FILE_ROOT_ID,
        name="index.md",
        kind="file",
    )
    assert created is True and file_root.kind == "file"
    with root_case.database.connect() as conn:
        minimum = conn.execute(
            "SELECT min_client_revision FROM vaults WHERE id = ?", (FILE_ROOT_ID,)
        ).fetchone()[0]
    assert minimum == 6


def test_file_root_rename_keeps_node_identity_and_history_and_emits_node_upsert(
    root_case: RootCase,
) -> None:
    root_case.roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=FILE_ROOT_ID,
        name="note.md",
        kind="file",
    )
    root_case.tree.apply_ops(
        OWNER_ID,
        SESSION_ID,
        FILE_ROOT_ID,
        [TreeOp("32" * 16, "create", NODE_ID, name="note.md", kind="note")],
    )
    before_seq = root_case.tree.get_tree(OWNER_ID, FILE_ROOT_ID).seq
    now = format_utc(root_case.clock.now())
    with root_case.database.connect() as conn:
        conn.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 7, ?)",
            (VERSION_SHA256, now),
        )
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, author_user_id,
                device_session_id, sha256, size)
               VALUES (?, ?, ?, 'text', 'interval', ?, ?, ?, 7)""",
            (
                VERSION_ID,
                NODE_ID,
                now,
                OWNER_ID,
                SESSION_ID,
                VERSION_SHA256,
            ),
        )
        history_before = [
            tuple(row)
            for row in conn.execute(
                "SELECT id, node_id, kind, reason, sha256, size FROM versions WHERE node_id = ?",
                (NODE_ID,),
            )
        ]

    renamed = root_case.roots.rename_root(
        OWNER_ID,
        FILE_ROOT_ID,
        "renamed.md",
    )

    snapshot = root_case.tree.get_tree(OWNER_ID, FILE_ROOT_ID)
    assert (renamed.id, renamed.name, renamed.kind) == (
        FILE_ROOT_ID,
        "renamed.md",
        "file",
    )
    assert [
        (node.id, node.name, node.revision) for node in snapshot.nodes
    ] == [(NODE_ID, "renamed.md", 2)]
    event, = root_case.tree.feed(OWNER_ID, FILE_ROOT_ID, before_seq).events
    assert (event.kind, event.node_id, event.node.id, event.node.name) == (
        "node.upsert",
        NODE_ID,
        NODE_ID,
        "renamed.md",
    )
    with root_case.database.connect() as conn:
        assert [
            tuple(row)
            for row in conn.execute(
                "SELECT id, node_id, kind, reason, sha256, size FROM versions WHERE node_id = ?",
                (NODE_ID,),
            )
        ] == history_before


def test_file_root_rename_rolls_back_root_and_node_if_feed_write_fails(
    root_case: RootCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root_case.roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=FILE_ROOT_ID,
        name="note.md",
        kind="file",
    )
    root_case.tree.apply_ops(
        OWNER_ID,
        SESSION_ID,
        FILE_ROOT_ID,
        [TreeOp("33" * 16, "create", NODE_ID, name="note.md", kind="note")],
    )

    def fail_feed_write(*_args) -> int:
        raise RuntimeError("injected feed failure")

    monkeypatch.setattr(roots_module, "write_event", fail_feed_write)
    with pytest.raises(RuntimeError, match="injected feed failure"):
        root_case.roots.rename_root(OWNER_ID, FILE_ROOT_ID, "renamed.md")

    with root_case.database.connect() as conn:
        assert conn.execute(
            "SELECT name FROM vaults WHERE id = ?", (FILE_ROOT_ID,)
        ).fetchone()[0] == "note.md"
        assert tuple(conn.execute(
            "SELECT id, name, revision FROM nodes WHERE vault_id = ?",
            (FILE_ROOT_ID,),
        ).fetchone()) == (NODE_ID, "note.md", 1)


def test_list_roots_includes_direct_grants_but_not_trashed_or_suspended_owners(
    root_case: RootCase,
) -> None:
    make_share(root_case.database, ROOT_ID, MEMBER_ID, "editor")
    assert [
        (root.id, root.role)
        for root in root_case.roots.list_roots(MEMBER_ID, client_revision=7)
    ] == [
        (ROOT_ID, "editor")
    ]

    root_case.roots.create_root(
        OTHER_OWNER_ID,
        SESSION_ID,
        root_id=OTHER_ROOT_ID,
        name="Unavailable",
        kind="folder",
    )
    make_share(root_case.database, OTHER_ROOT_ID, MEMBER_ID, "viewer")
    with root_case.database.connect() as conn:
        conn.execute(
            "UPDATE users SET status = 'suspended' WHERE id = ?", (OTHER_OWNER_ID,)
        )
    root_case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)

    assert root_case.roots.list_roots(MEMBER_ID, client_revision=7) == []
    assert root_case.roots.list_roots(OWNER_ID, client_revision=7) == []
    assert [root.id for root in root_case.roots.list_root_trash(OWNER_ID)] == [ROOT_ID]


@pytest.mark.parametrize("role", ["manager", "editor", "viewer"])
def test_only_the_owner_can_trash_a_root(root_case: RootCase, role: str) -> None:
    make_share(root_case.database, ROOT_ID, MEMBER_ID, role)
    with pytest.raises(NotVisible):
        root_case.roots.trash_root(MEMBER_ID, SESSION_ID, ROOT_ID)


def test_trash_conceals_every_policy_path_and_restore_within_30_days_restores_it(
    root_case: RootCase,
) -> None:
    make_share(root_case.database, ROOT_ID, MEMBER_ID, "editor")
    root_case.tree.apply_ops(
        OWNER_ID,
        SESSION_ID,
        ROOT_ID,
        [TreeOp("40" * 16, "create", NODE_ID, name="note.md", kind="note")],
    )

    root_case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)
    for user_id in (OWNER_ID, MEMBER_ID):
        with root_case.database.connect() as conn:
            assert vault_role(conn, user_id, ROOT_ID) is None
        for call in (
            lambda: root_case.tree.get_tree(user_id, ROOT_ID),
            lambda: root_case.tree.feed(user_id, ROOT_ID, 0),
            lambda: root_case.tree.apply_ops(user_id, SESSION_ID, ROOT_ID, []),
        ):
            with pytest.raises(NotVisible):
                call()

    with root_case.database.connect() as conn:
        root = conn.execute(
            "SELECT deleted_at, purge_after FROM vaults WHERE id = ?", (ROOT_ID,)
        ).fetchone()
        kicks = [tuple(row) for row in conn.execute(
            "SELECT kind, target_id FROM kick_outbox ORDER BY id"
        )]
        audit = conn.execute(
            "SELECT action, target_type, target_id FROM audit_events ORDER BY seq DESC LIMIT 1"
        ).fetchone()
    assert root[0] == format_utc(root_case.clock.now())
    assert root[1] == format_utc(root_case.clock.now() + timedelta(days=30))
    assert kicks == [
        ("user_root", f"{OWNER_ID}:{ROOT_ID}"),
        ("user_root", f"{MEMBER_ID}:{ROOT_ID}"),
    ]
    assert tuple(audit) == ("root.trashed", "root", ROOT_ID)

    root_case.clock.advance(29 * 24 * 60 * 60)
    root_case.roots.restore_root(OWNER_ID, SESSION_ID, ROOT_ID)
    assert [node.id for node in root_case.tree.get_tree(MEMBER_ID, ROOT_ID).nodes] == [
        NODE_ID
    ]
    with root_case.database.connect() as conn:
        assert tuple(conn.execute(
            "SELECT deleted_at, deleted_by_session, purge_after FROM vaults WHERE id = ?",
            (ROOT_ID,),
        ).fetchone()) == (None, None, None)
        assert conn.execute(
            "SELECT action FROM audit_events ORDER BY seq DESC LIMIT 1"
        ).fetchone()[0] == "root.restored"


def test_maintenance_purges_a_root_after_30_days_and_recomputes_owner_quota(
    root_case: RootCase,
    tmp_path,
) -> None:
    make_share(root_case.database, ROOT_ID, MEMBER_ID, "viewer")
    root_case.tree.apply_ops(
        OWNER_ID,
        SESSION_ID,
        ROOT_ID,
        [TreeOp("41" * 16, "create", NODE_ID, name="file.bin", kind="file")],
    )
    blob_store = LocalBlobStore(tmp_path / "blobs")
    sha256 = blob_store.put(b"root bytes")
    with root_case.database.connect() as conn:
        conn.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 10, ?)",
            (sha256, format_utc(root_case.clock.now())),
        )
        conn.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size, content_seq)
               VALUES (?, ?, ?, 'file', 'upload', ?, 10, 1)""",
            ("50" * 16, NODE_ID, format_utc(root_case.clock.now()), sha256),
        )
        conn.execute("UPDATE users SET used_bytes = 10 WHERE id = ?", (OWNER_ID,))

    root_case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)
    assert blob_store.get(sha256) == b"root bytes"
    root_case.clock.advance(30 * 24 * 60 * 60)
    run_maintenance(root_case.database, blob_store, root_case.clock)

    with root_case.database.connect() as conn:
        for table, where, value in (
            ("vaults", "id", ROOT_ID),
            ("nodes", "vault_id", ROOT_ID),
            ("versions", "node_id", NODE_ID),
            ("vault_shares", "vault_id", ROOT_ID),
        ):
            assert conn.execute(
                f"SELECT count(*) FROM {table} WHERE {where} = ?", (value,)
            ).fetchone()[0] == 0
        assert conn.execute(
            "SELECT used_bytes FROM users WHERE id = ?", (OWNER_ID,)
        ).fetchone()[0] == 0
