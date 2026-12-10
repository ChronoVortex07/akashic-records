from __future__ import annotations

import asyncio
import json
import secrets
from dataclasses import dataclass
from typing import get_args

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync import models
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.feed_store import write_event
from knowledge_api.sync.models import OpResult, TreeOp
from knowledge_api.sync.policy import NotVisible, VaultRole
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock
from tests.test_sync_split import split_case, sync_case, X, SUB, B, C, N, N2, OUTSIDE
from tests.test_api_sync import NOTE_ID, OTHER_VAULT_ID as SPLIT_OTHER_ROOT


VAULT_ID = "10" * 16
OTHER_VAULT_ID = "20" * 16
SESSION_ID = "30" * 16


def test_ops_on_moved_nodes_answer_moved(split_case):
    c = split_case
    assert c.split().status_code == 200
    response = c.base.client.post(
        f"/v2/vaults/{VAULT_ID}/ops", headers=c.headers,
        json={"ops": [{"op_id": hex_id(599), "type": "rename", "node_id": NOTE_ID,
                       "name": "queued.md", "expected_revision": 3}]},
    )
    assert response.status_code == 200
    assert response.json()["results"][0] == {"op_id": hex_id(599), "status": "moved", "node": None, "root_id": N}
    for kind, node, kwargs in (
        ("rename", NOTE_ID, {"name": "renamed.md"}),
        ("delete", NOTE_ID, {}),
        ("move", NOTE_ID, {"parent_id": None}),
        ("create", hex_id(600), {"parent_id": X, "name": "new.md", "kind": "note"}),
        ("create", hex_id(601), {"parent_id": SUB, "name": "new.md", "kind": "note"}),
    ):
        op_id = secrets.token_hex(16)
        result = c.op(kind, node, op_id=op_id, **kwargs)
        assert (result.status, result.root_id, result.node) == ("moved", N, None)
        assert c.op(kind, node, op_id=op_id, **kwargs) == result
    assert c.op("move", OUTSIDE, parent_id=X).status == "invalid_parent"
    response = c.base.client.post(
        f"/v2/vaults/{VAULT_ID}/uploads", headers=c.headers,
        json={"node_id": B, "sha256": "ab" * 32, "size": 10, "base_version_id": None, "intent_id": hex_id(700)},
    )
    assert (response.status_code, response.json()["error"]["code"], response.json()["error"]["root_id"]) == (409, "moved", N)
    assert c.split(node=NOTE_ID, root=N, new=N2, intent=hex_id(702)).status_code == 200
    assert c.op("rename", NOTE_ID, name="deep.md").root_id == N2
    result = c.op("rename", NOTE_ID, root=SPLIT_OTHER_ROOT, user=c.base.other_id, name="hidden.md")
    assert result.status == "not_found" and result.root_id is None


def test_redirected_op_can_land_once_in_the_nested_root(split_case):
    c = split_case
    assert c.split().status_code == 200
    op_id = hex_id(710)
    before = next(n for n in c.app.tree_service.get_tree(c.base.owner_id, N).nodes if n.id == NOTE_ID)
    assert c.op("rename", NOTE_ID, op_id=op_id, name="landed.md").status == "moved"
    result = c.op("rename", NOTE_ID, root=N, op_id=op_id, name="landed.md")
    assert result.status == "ok" and result.node.name == "landed.md"
    assert result.node.revision == before.revision + 1
    assert c.op("rename", NOTE_ID, root=N, op_id=op_id, name="landed.md") == result


@pytest.mark.parametrize("operation", ["create", "rename", "move", "restore"])
@pytest.mark.parametrize("split_file", [False, True])
def test_completed_op_receipt_after_split_has_current_parent_without_reexecution(
    split_case, operation, split_file,
):
    c = split_case
    node = {"create": hex_id(730), "rename": NOTE_ID, "move": B, "restore": C}[operation]
    op = {"op_id": hex_id(731), "type": operation, "node_id": node}
    if operation == "create":
        op.update(parent_id=X, name="created.md", kind="note")
    elif operation == "rename":
        op.update(name="renamed.md", expected_revision=3)
    elif operation == "move":
        op.update(parent_id=X, expected_revision=1)

    def send(root):
        response = c.base.client.post(
            f"/v2/vaults/{root}/ops", headers=c.headers, json={"ops": [op]},
        )
        assert response.status_code == 200, response.text
        return response.json()["results"][0]

    # The operation commits, but its response is lost before the split.
    completed = send(VAULT_ID)
    assert completed["status"] == "ok" and completed["node"]["parent_id"] == X
    assert c.split(node=node if split_file else X).status_code == 200
    snapshot = c.base.client.get(f"/v2/vaults/{N}/tree", headers=c.headers).json()
    current = next(item for item in snapshot["nodes"] if item["id"] == node)
    assert current["parent_id"] is None
    tables = ("nodes", "documents", "tree_ops", "feed_events", "account_feed_events", "audit_events")
    before = {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}

    assert send(VAULT_ID) == {"op_id": op["op_id"], "status": "moved", "node": None, "root_id": N}
    replay = send(N)
    assert replay == {"op_id": op["op_id"], "status": "ok", "node": current, "root_id": None}
    assert send(N) == replay
    assert {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables} == before


def test_moved_receipt_does_not_reveal_a_trashed_nested_root(split_case):
    c = split_case
    assert c.split().status_code == 200
    op_id = hex_id(711)
    assert c.op("rename", NOTE_ID, op_id=op_id, name="queued.md").status == "moved"
    assert c.op("delete", X).status == "ok"
    result = c.op("rename", NOTE_ID, op_id=op_id, name="queued.md")
    assert (result.status, result.root_id) == ("not_found", None)


@pytest.mark.parametrize("file", [False, True])
def test_renaming_a_mount_renames_its_root(split_case, file):
    c = split_case
    response = c.split(node=NOTE_ID if file else X)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    assert c.op("rename", mount, name="new.md").status == "ok"
    assert c.rows("SELECT name FROM vaults WHERE id = ?", (N,)) == [("new.md",)]
    if file:
        assert c.rows("SELECT name FROM nodes WHERE id = ?", (NOTE_ID,)) == [("new.md",)]
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq
    c.app.root_service.rename_root(c.base.owner_id, N, "again.md")
    assert c.rows("SELECT name FROM nodes WHERE id = ?", (mount,)) == [("again.md",)]
    events = c.app.tree_service.feed(c.base.owner_id, VAULT_ID, cursor).events
    assert [(e.kind, e.node_id) for e in events] == [("node.upsert", mount)]


def test_renaming_a_nested_file_node_keeps_its_mount_and_root_named_together(split_case):
    c = split_case
    response = c.split(node=NOTE_ID)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    assert c.op("rename", NOTE_ID, root=N, name="renamed.md").status == "ok"
    assert c.rows("SELECT name FROM nodes WHERE id = ?", (mount,)) == [("renamed.md",)]
    assert c.rows("SELECT name FROM vaults WHERE id = ?", (N,)) == [("renamed.md",)]


@pytest.mark.parametrize("file", [False, True])
def test_parent_mount_rename_collision_is_per_op_and_leaves_root_unchanged(split_case, file):
    c = split_case
    response = c.split(node=NOTE_ID if file else X)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    parent = X if file else None
    sibling = hex_id(740)
    assert c.op("create", sibling, parent_id=parent, name="taken.md", kind="note").status == "ok"
    before = c.rows("SELECT * FROM vaults WHERE id = ?", (N,))
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq
    results = c.app.tree_service.apply_ops(c.base.owner_id, c.session, VAULT_ID, [
        TreeOp(hex_id(741), "rename", mount, name="taken.md"),
        TreeOp(hex_id(742), "create", hex_id(743), name="unrelated", kind="folder"),
    ])
    assert [result.status for result in results] == ["name_taken", "ok"]
    assert results[0].node.id == sibling
    assert c.rows("SELECT * FROM vaults WHERE id = ?", (N,)) == before
    assert [(e.kind, e.node_id) for e in c.app.tree_service.feed(c.base.owner_id, VAULT_ID, cursor).events] == [
        ("node.upsert", hex_id(743)),
    ]


@pytest.mark.parametrize("rename_first", [False, True])
def test_nested_file_rename_collision_does_not_abort_tree_batch(split_case, rename_first):
    c = split_case
    assert c.op("create", hex_id(750), parent_id=X, name="taken.md", kind="note").status == "ok"
    response = c.split(node=NOTE_ID)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq
    rename = {"op_id": hex_id(751), "type": "rename", "node_id": NOTE_ID, "name": "taken.md", "expected_revision": 3}
    create = {"op_id": hex_id(752), "type": "create", "node_id": hex_id(753), "parent_id": None, "name": "unrelated.md", "kind": "note"}
    response = c.base.client.post(
        f"/v2/vaults/{N}/ops", headers=c.headers,
        json={"ops": [rename, create] if rename_first else [create, rename]},
    )
    assert response.status_code == 200, response.text
    assert [result["status"] for result in response.json()["results"]] == ["ok", "ok"]
    assert {n.id: n.name for n in c.app.tree_service.get_tree(c.base.owner_id, N).nodes} == {
        NOTE_ID: "taken.md", hex_id(753): "unrelated.md",
    }
    assert c.rows("SELECT name FROM vaults WHERE id = ?", (N,)) == [("taken.md",)]
    assert c.rows("SELECT name FROM nodes WHERE id = ?", (mount,)) == [("taken (restored).md",)]
    events = c.app.tree_service.feed(c.base.owner_id, VAULT_ID, cursor).events
    assert [(e.kind, e.node_id) for e in events] == [("node.upsert", mount)]


@pytest.mark.parametrize("delete_mount", [False, True])
def test_delete_over_a_mount(split_case, delete_mount):
    from tests.conftest import make_share
    c = split_case
    assert c.split(node=SUB, new=N2, intent=hex_id(720)).status_code == 200
    assert c.split().status_code == 200
    make_share(c.app.database, VAULT_ID, c.base.other_id, "editor")
    if not delete_mount:
        assert c.op("move", X, parent_id=OUTSIDE).status == "ok"
    target = X if delete_mount else OUTSIDE
    before = c.rows("SELECT * FROM nodes ORDER BY id")
    result = c.op("delete", target, user=c.base.other_id)
    assert result.status == "nested_root"
    assert c.rows("SELECT * FROM nodes ORDER BY id") == before
    with c.app.database.connect() as conn:
        conn.execute("DELETE FROM vault_shares WHERE user_id = ?", (c.base.other_id,))
    make_share(c.app.database, N, c.base.other_id, "viewer")
    assert c.op("delete", target).status == "ok"
    batch = c.rows("SELECT trash_batch, deleted_at, purge_after FROM nodes WHERE id = ?", (target,))[0]
    assert c.rows("SELECT trash_batch, deleted_at, purge_after FROM vaults WHERE id IN (?, ?)", (N, N2)) == [batch, batch]
    assert c.app.root_service.list_root_trash(c.base.owner_id) == []
    assert set(c.rows("SELECT root_id FROM account_feed_events WHERE user_id = ? AND kind = 'root.removed'", (c.base.other_id,))) == {(N,), (N2,)}
    kicks = c.rows("SELECT target_id FROM kick_outbox WHERE kind = 'user_root'")
    assert (f"{c.base.other_id}:{N}",) in kicks and (f"{c.base.other_id}:{N2}",) in kicks
    # A connection admitted before the split can still carry the parent tag.
    # A real delete must close it immediately, even before its next renewal.
    assert (NOTE_ID,) in c.rows("SELECT target_id FROM kick_outbox WHERE kind = 'node'")
    assert c.op("restore", target).status == "ok"
    assert c.rows("SELECT trash_batch, deleted_at, purge_after FROM vaults WHERE id IN (?, ?)", (N, N2)) == [(None, None, None)] * 2
    assert {r.id for r in c.app.root_service.list_roots(c.base.other_id, 7)} >= {N, N2}


def hex_id(number: int) -> str:
    return f"{number:032x}"


@dataclass
class RecordingNotifier:
    database: Database
    published: list[tuple[str, int]]
    rows_were_committed: list[bool]

    def publish(self, vault_id: str, seq: int) -> None:
        with self.database.connect() as conn:
            visible = conn.execute(
                "SELECT 1 FROM feed_events WHERE vault_id = ? AND seq = ?",
                (vault_id, seq),
            ).fetchone()
        self.published.append((vault_id, seq))
        self.rows_were_committed.append(visible is not None)


@pytest.fixture
def owner(database: Database, clock: FakeClock) -> str:
    user_id = "01" * 16
    now = format_utc(clock.now())
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO users
               (id, email, display_name, role, status, plan, quota_bytes,
                used_bytes, created_at, updated_at)
               VALUES (?, ?, 'Owner', 'owner', 'active', 'default', 4096, 0, ?, ?)""",
            (user_id, "owner@example.com", now, now),
        )
    return user_id


@pytest.fixture
def notifier(database: Database) -> RecordingNotifier:
    return RecordingNotifier(database, [], [])


@pytest.fixture
def tree(
    database: Database,
    clock: FakeClock,
    notifier: RecordingNotifier,
) -> TreeService:
    return TreeService(database, AuditLog(database, clock), clock, notifier)


@pytest.fixture
def vault(tree: TreeService, owner: str) -> str:
    tree.create_vault(owner, SESSION_ID, VAULT_ID, "Personal")
    return VAULT_ID


def apply(tree: TreeService, owner: str, vault_id: str, op: TreeOp) -> OpResult:
    result, = tree.apply_ops(owner, SESSION_ID, vault_id, [op])
    return result


def create(
    tree: TreeService,
    owner: str,
    vault_id: str,
    *,
    op_number: int,
    node_number: int,
    name: str,
    kind: str = "folder",
    parent_id: str | None = None,
) -> OpResult:
    return apply(
        tree,
        owner,
        vault_id,
        TreeOp(
            op_id=hex_id(op_number),
            type="create",
            node_id=hex_id(node_number),
            parent_id=parent_id,
            name=name,
            kind=kind,
        ),
    )


def test_file_node_view_carries_content(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    file_result = create(
        tree,
        owner,
        vault,
        op_number=90,
        node_number=90,
        name="photo.png",
        kind="file",
    )
    note_result = create(
        tree,
        owner,
        vault,
        op_number=91,
        node_number=91,
        name="note.md",
        kind="note",
    )
    assert file_result.node is not None
    assert note_result.node is not None
    version_id = hex_id(92)
    sha256 = "ab" * 32
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 123, ?)",
            (sha256, "2026-01-01T00:00:00.000Z"),
        )
        connection.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size, content_seq)
               VALUES (?, ?, ?, 'file', 'upload', ?, 123, 1)""",
            (
                version_id,
                file_result.node.id,
                "2026-01-01T00:00:00.000Z",
                sha256,
            ),
        )
        connection.execute(
            "UPDATE nodes SET current_version_id = ?, content_seq = 1 WHERE id = ?",
            (version_id, file_result.node.id),
        )

    by_id = {node.id: node for node in tree.get_tree(owner, vault).nodes}

    assert by_id[file_result.node.id].content == models.FileContent(
        version_id=version_id,
        sha256=sha256,
        size=123,
        seq=1,
    )
    assert by_id[note_result.node.id].content is None


def test_file_content_changes_are_emitted_as_node_upsert(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
    clock: FakeClock,
) -> None:
    created = create(
        tree,
        owner,
        vault,
        op_number=93,
        node_number=93,
        name="manual.pdf",
        kind="file",
    )
    assert created.node is not None
    before = tree.get_tree(owner, vault).seq
    version_id = hex_id(94)
    sha256 = "cd" * 32
    with database.connect() as connection:
        connection.execute(
            "INSERT INTO blobs(sha256, size, created_at) VALUES (?, 456, ?)",
            (sha256, format_utc(clock.now())),
        )
        connection.execute(
            """INSERT INTO versions
               (id, node_id, created_at, kind, reason, sha256, size, content_seq)
               VALUES (?, ?, ?, 'file', 'upload', ?, 456, 1)""",
            (version_id, created.node.id, format_utc(clock.now()), sha256),
        )
        connection.execute(
            "UPDATE nodes SET current_version_id = ?, content_seq = 1 WHERE id = ?",
            (version_id, created.node.id),
        )
        write_event(
            connection,
            vault,
            created.node.id,
            "node.upsert",
            format_utc(clock.now()),
        )

    page = tree.feed(owner, vault, after=before)

    assert set(get_args(models.FeedKind)) == {
        "node.upsert",
        "node.removed",
        "note.content",
        "root.mounted",
    }
    assert {event.kind for event in page.events} <= {
        "node.upsert",
        "node.removed",
        "note.content",
        "root.mounted",
    }
    assert len(page.events) == 1
    assert page.events[0].kind == "node.upsert"
    assert page.events[0].node is not None
    assert page.events[0].node.content == models.FileContent(
        version_id=version_id,
        sha256=sha256,
        size=456,
        seq=1,
    )


def test_retried_create_returns_the_stored_result_and_creates_once(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    original_op = TreeOp(
        op_id=hex_id(101),
        type="create",
        node_id=hex_id(1),
        name="Original.md",
        kind="note",
    )
    first = apply(tree, owner, vault, original_op)
    renamed = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(102),
            type="rename",
            node_id=hex_id(1),
            name="Renamed.md",
            expected_revision=1,
        ),
    )
    retried = apply(tree, owner, vault, original_op)

    assert first.status == "ok"
    assert renamed.status == "ok"
    assert retried == first
    assert retried.node is not None and retried.node.name == "Original.md"
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM nodes WHERE id = ?", (hex_id(1),)).fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM documents WHERE node_id = ?", (hex_id(1),)).fetchone()[0] == 1


def test_stored_op_result_without_new_fields_decodes() -> None:
    encoded = json.dumps(
        {
            "op_id": hex_id(103),
            "status": "ok",
            "node": {
                "id": hex_id(3),
                "parent_id": None,
                "name": "legacy.bin",
                "kind": "file",
                "revision": 1,
                "text_sha256": None,
                "content": {
                    "version_id": hex_id(4),
                    "sha256": "ab" * 32,
                    "size": 12,
                    "seq": 1,
                },
            },
        }
    )

    result = TreeService._decode_result(encoded)

    assert result.node is not None
    assert result.node.content is not None
    assert result.node.content.thumbnail is False
    assert result.node.incoming is None


def test_create_after_lost_op_record_with_same_shape_is_ok(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    operation = TreeOp(
        op_id=hex_id(103),
        type="create",
        node_id=hex_id(2),
        name="Folder",
        kind="folder",
    )
    first = apply(tree, owner, vault, operation)
    with database.connect() as conn:
        conn.execute(
            "DELETE FROM tree_ops WHERE device_session_id = ? AND op_id = ?",
            (SESSION_ID, operation.op_id),
        )
        feed_count = conn.execute("SELECT count(*) FROM feed_events").fetchone()[0]

    retried = apply(tree, owner, vault, operation)

    assert retried == first
    with database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM nodes WHERE id = ?", (operation.node_id,)).fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM feed_events").fetchone()[0] == feed_count


def test_create_with_an_id_from_another_vault_is_a_non_revealing_conflict(
    tree: TreeService,
    owner: str,
    vault: str,
) -> None:
    tree.create_vault(owner, SESSION_ID, OTHER_VAULT_ID, "Other")
    create(
        tree,
        owner,
        OTHER_VAULT_ID,
        op_number=104,
        node_number=3,
        name="Secret",
    )

    result = create(
        tree,
        owner,
        vault,
        op_number=105,
        node_number=3,
        name="Secret",
    )

    assert result == OpResult(hex_id(105), "conflict", None)


def test_name_taken_is_case_and_normalisation_insensitive(
    tree: TreeService,
    owner: str,
    vault: str,
) -> None:
    existing = create(
        tree,
        owner,
        vault,
        op_number=106,
        node_number=4,
        name="Note.md",
        kind="note",
    )
    case_conflict = create(
        tree,
        owner,
        vault,
        op_number=107,
        node_number=5,
        name="note.md",
        kind="note",
    )
    folder = create(
        tree,
        owner,
        vault,
        op_number=108,
        node_number=6,
        name="Unicode",
    )
    assert folder.node is not None
    nfd = create(
        tree,
        owner,
        vault,
        op_number=109,
        node_number=7,
        name="cafe\u0301.md",
        kind="note",
        parent_id=folder.node.id,
    )
    nfc_conflict = create(
        tree,
        owner,
        vault,
        op_number=110,
        node_number=8,
        name="caf\u00e9.md",
        kind="note",
        parent_id=folder.node.id,
    )

    assert case_conflict.status == "name_taken"
    assert case_conflict.node == existing.node
    assert nfc_conflict.status == "name_taken"
    assert nfc_conflict.node == nfd.node


def test_case_only_rename_is_allowed(tree: TreeService, owner: str, vault: str) -> None:
    created = create(
        tree,
        owner,
        vault,
        op_number=111,
        node_number=9,
        name="note.md",
        kind="note",
    )
    assert created.node is not None

    renamed = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(112),
            type="rename",
            node_id=created.node.id,
            name="Note.md",
            expected_revision=created.node.revision,
        ),
    )

    assert renamed.status == "ok"
    assert renamed.node is not None
    assert (renamed.node.name, renamed.node.revision) == ("Note.md", 2)


def test_stale_revision_returns_conflict_with_current_node(
    tree: TreeService,
    owner: str,
    vault: str,
) -> None:
    created = create(
        tree,
        owner,
        vault,
        op_number=113,
        node_number=10,
        name="one.md",
        kind="note",
    )
    assert created.node is not None
    current = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(114),
            type="rename",
            node_id=created.node.id,
            name="two.md",
            expected_revision=1,
        ),
    )

    stale = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(115),
            type="rename",
            node_id=created.node.id,
            name="three.md",
            expected_revision=1,
        ),
    )

    assert stale == OpResult(hex_id(115), "conflict", current.node)


def test_move_into_own_descendant_is_invalid_parent(
    tree: TreeService,
    owner: str,
    vault: str,
) -> None:
    parent = create(
        tree, owner, vault, op_number=116, node_number=11, name="Parent"
    )
    assert parent.node is not None
    child = create(
        tree,
        owner,
        vault,
        op_number=117,
        node_number=12,
        name="Child",
        parent_id=parent.node.id,
    )
    assert child.node is not None

    result = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(118),
            type="move",
            node_id=parent.node.id,
            parent_id=child.node.id,
            expected_revision=1,
        ),
    )

    assert result == OpResult(hex_id(118), "invalid_parent", None)


def test_delete_folder_trashes_subtree_and_restore_brings_it_back(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    folder = create(
        tree, owner, vault, op_number=119, node_number=13, name="Folder"
    )
    assert folder.node is not None
    note = create(
        tree,
        owner,
        vault,
        op_number=120,
        node_number=14,
        name="Note.md",
        kind="note",
        parent_id=folder.node.id,
    )
    assert note.node is not None

    deleted = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(121),
            type="delete",
            node_id=folder.node.id,
            expected_revision=1,
        ),
    )

    assert deleted == OpResult(hex_id(121), "ok", None)
    with database.connect() as conn:
        rows = conn.execute(
            """SELECT id, revision, deleted_at, trash_batch, trash_root,
                      original_parent_id, purge_after
               FROM nodes WHERE id IN (?, ?) ORDER BY id""",
            (folder.node.id, note.node.id),
        ).fetchall()
        assert len({row["trash_batch"] for row in rows}) == 1
        assert all(row["deleted_at"] is not None for row in rows)
        assert all(row["purge_after"] is not None for row in rows)
        assert [row["trash_root"] for row in rows] == [1, 0]
        assert [row["revision"] for row in rows] == [2, 2]
        assert conn.execute("SELECT count(*) FROM versions").fetchone()[0] == 0
        assert conn.execute(
            "SELECT count(*) FROM kick_outbox WHERE kind = 'node' AND target_id = ?",
            (note.node.id,),
        ).fetchone()[0] == 1

    restored = apply(
        tree,
        owner,
        vault,
        TreeOp(op_id=hex_id(122), type="restore", node_id=folder.node.id),
    )

    assert restored.status == "ok"
    assert restored.node is not None and restored.node.revision == 3
    snapshot = tree.get_tree(owner, vault)
    by_id = {node.id: node for node in snapshot.nodes}
    assert by_id[note.node.id].parent_id == folder.node.id
    assert by_id[note.node.id].revision == 3
    assert tree.list_trash(owner, vault) == []


def test_restore_into_missing_parent_goes_to_restored_folder_with_suffix(
    tree: TreeService,
    owner: str,
    vault: str,
) -> None:
    original_parent = create(
        tree, owner, vault, op_number=123, node_number=15, name="Old parent"
    )
    assert original_parent.node is not None
    note = create(
        tree,
        owner,
        vault,
        op_number=124,
        node_number=16,
        name="report.md",
        kind="note",
        parent_id=original_parent.node.id,
    )
    assert note.node is not None
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(125),
            type="delete",
            node_id=note.node.id,
            expected_revision=1,
        ),
    )
    restored_folder = create(
        tree, owner, vault, op_number=126, node_number=17, name="Restored"
    )
    assert restored_folder.node is not None
    create(
        tree,
        owner,
        vault,
        op_number=127,
        node_number=18,
        name="report.md",
        kind="note",
        parent_id=restored_folder.node.id,
    )
    create(
        tree,
        owner,
        vault,
        op_number=128,
        node_number=19,
        name="report (restored).md",
        kind="note",
        parent_id=restored_folder.node.id,
    )
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(129),
            type="delete",
            node_id=original_parent.node.id,
            expected_revision=1,
        ),
    )

    restored = apply(
        tree,
        owner,
        vault,
        TreeOp(op_id=hex_id(130), type="restore", node_id=note.node.id),
    )

    assert restored.status == "ok"
    assert restored.node is not None
    assert restored.node.parent_id == restored_folder.node.id
    assert restored.node.name == "report (restored 2).md"


@pytest.mark.parametrize(
    ("original", "expected_stem"),
    [
        ("a" * 252 + ".md", "a" * 241),
        ("é" * 126 + ".md", "é" * 120),
    ],
)
def test_restore_collision_truncates_stem_within_utf8_budget(
    tree: TreeService,
    owner: str,
    vault: str,
    original: str,
    expected_stem: str,
) -> None:
    trashed = create(
        tree,
        owner,
        vault,
        op_number=160,
        node_number=160,
        name=original,
        kind="note",
    )
    assert trashed.node is not None
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(161),
            type="delete",
            node_id=trashed.node.id,
            expected_revision=1,
        ),
    )
    collision = create(
        tree,
        owner,
        vault,
        op_number=162,
        node_number=162,
        name=original,
        kind="note",
    )
    assert collision.node is not None

    restored = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(163),
            type="restore",
            node_id=trashed.node.id,
        ),
    )

    assert restored.node is not None
    assert restored.node.name == expected_stem + " (restored).md"
    assert len(restored.node.name.encode("utf-8")) <= 255


def test_feed_returns_events_after_seq_and_reset_when_too_old(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
    clock: FakeClock,
) -> None:
    first = create(
        tree, owner, vault, op_number=131, node_number=20, name="First"
    )
    second = create(
        tree, owner, vault, op_number=132, node_number=21, name="Second"
    )
    assert first.node is not None and second.node is not None
    with database.connect() as conn:
        seqs = [
            row["seq"]
            for row in conn.execute(
                "SELECT seq FROM feed_events WHERE vault_id = ? ORDER BY seq", (vault,)
            )
        ]

    page = tree.feed(owner, vault, after=seqs[0], limit=500)
    assert [event.seq for event in page.events] == [seqs[1]]
    assert page.events[0].node == second.node
    assert page.last_seq == seqs[1]
    assert page.reset is False

    clock.advance(1)
    renamed = apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(133),
            type="rename",
            node_id=second.node.id,
            name="Current second",
            expected_revision=1,
        ),
    )
    current_page = tree.feed(owner, vault, after=seqs[0], limit=500)
    assert renamed.node is not None
    assert current_page.events[0].node == renamed.node

    with database.connect() as conn:
        conn.execute("DELETE FROM feed_events WHERE seq <= ?", (seqs[0],))
        conn.execute(
            """UPDATE vault_feed_state
               SET prune_watermark = ? WHERE vault_id = ?""",
            (seqs[0], vault),
        )
    reset_page = tree.feed(owner, vault, after=0, limit=500)
    assert reset_page.reset is True


def test_removed_and_content_feed_events_never_carry_nodes(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
    clock: FakeClock,
) -> None:
    note = create(
        tree,
        owner,
        vault,
        op_number=134,
        node_number=22,
        name="Feed.md",
        kind="note",
    )
    assert note.node is not None
    with database.connect() as conn:
        write_event(
            conn,
            vault,
            note.node.id,
            "note.content",
            format_utc(clock.now()),
        )
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(135),
            type="delete",
            node_id=note.node.id,
            expected_revision=1,
        ),
    )

    page = tree.feed(owner, vault, after=0)

    assert [event.kind for event in page.events] == [
        "node.upsert",
        "note.content",
        "node.removed",
    ]
    assert all(event.node is None for event in page.events)


def test_empty_retained_feed_still_resets_stale_cursor_and_tree_keeps_seq(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    created = create(
        tree,
        owner,
        vault,
        op_number=164,
        node_number=164,
        name="Pruned.md",
        kind="note",
    )
    assert created.node is not None
    sequence = tree.get_tree(owner, vault).seq
    with database.connect() as connection:
        connection.execute(
            "DELETE FROM feed_events WHERE vault_id = ?",
            (vault,),
        )
        connection.execute(
            """UPDATE vault_feed_state
               SET prune_watermark = sequence
               WHERE vault_id = ?""",
            (vault,),
        )

    page = tree.feed(owner, vault, after=0)

    assert page.events == []
    assert page.reset is True
    assert tree.get_tree(owner, vault).seq == sequence


def test_publish_is_called_after_commit_not_before(
    tree: TreeService,
    owner: str,
    vault: str,
    notifier: RecordingNotifier,
) -> None:
    create(
        tree, owner, vault, op_number=136, node_number=23, name="Published"
    )
    assert notifier.published
    assert all(notifier.rows_were_committed)
    before = list(notifier.published)

    failed = create(
        tree, owner, vault, op_number=137, node_number=24, name="bad/name"
    )

    assert failed.status == "invalid_name"
    assert notifier.published == before


def test_empty_trash_requires_owner_and_purges_now(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    node = create(
        tree, owner, vault, op_number=138, node_number=25, name="Discard"
    )
    assert node.node is not None
    child = create(
        tree,
        owner,
        vault,
        op_number=139,
        node_number=27,
        name="Child.md",
        kind="note",
        parent_id=node.node.id,
    )
    assert child.node is not None
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(144),
            type="delete",
            node_id=node.node.id,
            expected_revision=1,
        ),
    )

    monkeypatch.setattr(
        "knowledge_api.sync.policy.vault_role",
        lambda conn, user_id, vault_id: VaultRole.MANAGER,
    )
    with pytest.raises(NotVisible):
        tree.empty_trash(owner, SESSION_ID, vault)
    monkeypatch.undo()

    assert tree.empty_trash(owner, SESSION_ID, vault) == 2
    with database.connect() as conn:
        assert conn.execute("SELECT 1 FROM nodes WHERE id = ?", (node.node.id,)).fetchone() is None
        assert conn.execute("SELECT 1 FROM nodes WHERE id = ?", (child.node.id,)).fetchone() is None


def test_audit_records_trash_restore_and_empty_without_names(
    tree: TreeService,
    owner: str,
    vault: str,
    database: Database,
) -> None:
    node = create(
        tree, owner, vault, op_number=140, node_number=26, name="Private name.md", kind="note"
    )
    assert node.node is not None
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(141),
            type="delete",
            node_id=node.node.id,
            expected_revision=1,
        ),
    )
    restored = apply(
        tree,
        owner,
        vault,
        TreeOp(op_id=hex_id(142), type="restore", node_id=node.node.id),
    )
    assert restored.node is not None
    apply(
        tree,
        owner,
        vault,
        TreeOp(
            op_id=hex_id(143),
            type="delete",
            node_id=node.node.id,
            expected_revision=restored.node.revision,
        ),
    )
    tree.empty_trash(owner, SESSION_ID, vault)

    with database.connect() as conn:
        rows = conn.execute(
            """SELECT action, target_id, details_json FROM audit_events
               WHERE action IN ('node.trashed', 'node.restored', 'trash.emptied')
               ORDER BY seq"""
        ).fetchall()

    assert [row["action"] for row in rows] == [
        "node.trashed",
        "node.restored",
        "node.trashed",
        "trash.emptied",
    ]
    assert all("Private name" not in row["details_json"] for row in rows)
    assert all(row["target_id"] in {node.node.id, vault} for row in rows)
    for row in rows:
        details = json.loads(row["details_json"])
        assert all(isinstance(value, int) or value in {vault, node.node.id} or len(value) == 32 for value in details.values())


def test_feed_notifier_is_threadsafe_after_binding_and_noop_before_binding() -> None:
    notifier = FeedNotifier()
    notifier.publish(VAULT_ID, 1)

    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        notifier.bind(loop)
        assert await notifier.wait(VAULT_ID, after=1, timeout_s=0) == 1
        waiter = asyncio.create_task(notifier.wait(VAULT_ID, after=1, timeout_s=1))
        await asyncio.sleep(0)
        notifier.publish(VAULT_ID, 3)
        assert await waiter == 3
        assert await notifier.wait(VAULT_ID, after=3, timeout_s=0) == 3

    asyncio.run(scenario())
