from __future__ import annotations

import hashlib
import secrets
from dataclasses import dataclass

import pytest

from knowledge_api.schemas import FeedPage
from knowledge_api.sync.models import TreeOp
from tests.conftest import make_share
from tests.test_api_sync import (
    NOTE_ID, OTHER_VAULT_ID, VAULT_ID, SyncCase,
    _version_reasons_and_texts, _without_request_id, sync_case,
)
from tests.test_api_v2 import _auth, _error


X, SUB, B, C, OUTSIDE = (f"{n:032x}" for n in range(100, 105))
N, N2, INTENT = (f"{n:032x}" for n in range(110, 113))


@dataclass
class SplitCase:
    base: SyncCase
    session: str

    @property
    def app(self):
        return self.base.app

    @property
    def headers(self):
        return {**self.base.headers, "X-Akashic-Client-Revision": "7"}

    def split(self, node=X, root=VAULT_ID, new=N, intent=INTENT, headers=None):
        return self.base.client.post(
            f"/v2/roots/{root}/split", headers=headers or self.headers,
            json={"node_id": node, "new_root_id": new, "intent_id": intent},
        )

    def op(self, operation, node, *, root=VAULT_ID, user=None, op_id=None, **kwargs):
        return self.app.tree_service.apply_ops(
            user or self.base.owner_id, self.session, root,
            [TreeOp(op_id or secrets.token_hex(16), operation, node, **kwargs)],
        )[0]

    def rows(self, sql, params=()):
        with self.app.database.connect() as conn:
            return [tuple(row) for row in conn.execute(sql, params)]

    def start(self, data=b"pending", node=B, intent=None):
        return self.app.files.start_upload(
            self.base.owner_id, self.session, VAULT_ID, node,
            hashlib.sha256(data).hexdigest(), len(data), None,
            intent or secrets.token_hex(16),
        )


@pytest.fixture
def split_case(sync_case):
    with sync_case.app.database.connect() as conn:
        session = conn.execute(
            "SELECT id FROM device_sessions WHERE user_id = ?", (sync_case.owner_id,),
        ).fetchone()[0]
    case = SplitCase(sync_case, session)
    for node, parent, name, kind in (
        (X, None, "x", "folder"), (SUB, X, "sub", "folder"),
        (B, SUB, "b.png", "file"), (C, X, "c.md", "note"),
        (OUTSIDE, None, "outside", "folder"),
    ):
        assert case.op("create", node, parent_id=parent, name=name, kind=kind).status == "ok"
    assert case.op("move", NOTE_ID, parent_id=X).status == "ok"
    assert case.op("rename", NOTE_ID, name="a.md").status == "ok"
    assert case.op("delete", C).status == "ok"
    # A trash root is located by original_parent_id, even without a live link.
    with case.app.database.connect() as conn:
        conn.execute("UPDATE nodes SET parent_id = NULL WHERE id = ?", (C,))
    return case


def test_split_keeps_ids_documents_versions_and_thumbnails(split_case):
    c = split_case
    data = b"image payload"
    upload_intent = secrets.token_hex(16)
    upload = c.start(data, intent=upload_intent)
    c.app.files.put_piece(c.base.owner_id, c.session, upload.upload_id, 0, data, hashlib.sha256(data).hexdigest())
    committed = c.app.files.commit_upload(c.base.owner_id, c.session, upload.upload_id)
    c.app.files.put_thumbnail(c.base.owner_id, c.session, B, committed.version_id, b"\xff\xd8\xffthumbnail-jpeg", "image/jpeg")
    tables = ("documents", "versions", "thumbnails", "blobs")
    before = {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}
    quota = c.rows("SELECT used_bytes FROM users WHERE id = ?", (c.base.owner_id,))
    response = c.split()
    assert response.status_code == 200, response.text
    assert response.json()["parent"] == {"root_id": VAULT_ID, "mount_node_id": X}
    assert {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables} == before
    assert c.rows("SELECT used_bytes FROM users WHERE id = ?", (c.base.owner_id,)) == quota
    parent = {n.id: n for n in c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).nodes}
    assert set(parent) == {X, OUTSIDE}
    assert parent[X].mount.root_id == N
    assert parent[X].revision == 2
    nested = {n.id: n for n in c.app.tree_service.get_tree(c.base.owner_id, N).nodes}
    assert {node: n.parent_id for node, n in nested.items()} == {NOTE_ID: None, SUB: None, B: SUB}
    assert [(n.node_id, n.original_parent_id) for n in c.app.tree_service.list_trash(c.base.owner_id, N)] == [(C, None)]
    assert c.rows("SELECT vault_id FROM uploads WHERE id = ?", (upload.upload_id,)) == [(N,)]
    replay = c.app.files.start_upload(
        c.base.owner_id, c.session, N, B, hashlib.sha256(data).hexdigest(), len(data), None, upload_intent,
    )
    assert replay.status == "committed" and replay.result.version_id == committed.version_id
    assert c.rows("PRAGMA foreign_key_check") == []


def test_split_emits_one_root_mounted_and_no_removals(split_case):
    c = split_case
    make_share(c.app.database, VAULT_ID, c.base.other_id, "viewer")
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq
    before = c.rows("SELECT * FROM kick_outbox ORDER BY id")
    assert c.split().status_code == 200
    feed = c.app.tree_service.feed(c.base.owner_id, VAULT_ID, cursor)
    assert [(e.kind, e.node_id) for e in feed.events] == [("root.mounted", X)]
    assert feed.events[0].node.mount.root_id == N
    assert c.app.tree_service.get_tree(c.base.owner_id, N).seq == 0
    assert c.app.tree_service.feed(c.base.owner_id, N, 0).events == []
    assert c.rows("SELECT * FROM kick_outbox ORDER BY id") == before
    assert set(c.rows("SELECT user_id, kind FROM account_feed_events WHERE root_id = ?", (N,))) == {
        (c.base.owner_id, "root.added"), (c.base.other_id, "root.added"),
    }
    assert c.rows("SELECT action, target_id FROM audit_events WHERE action = 'root.split'") == [("root.split", N)]


@pytest.mark.parametrize("node", [NOTE_ID, B])
def test_file_split_creates_a_mount_node(split_case, node):
    c = split_case
    original = next(n for n in c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).nodes if n.id == node)
    response = c.split(node=node)
    assert response.status_code == 200, response.text
    mount_id = response.json()["parent"]["mount_node_id"]
    assert mount_id != node
    mount = next(n for n in c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).nodes if n.id == mount_id)
    assert (mount.parent_id, mount.name, mount.kind) == (original.parent_id, original.name, original.kind)
    assert (mount.mount.root_id, mount.mount.kind, mount.content, mount.text_sha256) == (N, "file", None, None)
    nested = c.app.tree_service.get_tree(c.base.owner_id, N).nodes
    assert [(n.id, n.parent_id, n.name) for n in nested] == [(node, None, original.name)]
    assert c.rows("SELECT node_id FROM documents WHERE node_id = ?", (mount_id,)) == []


def test_split_is_idempotent_by_intent(split_case):
    c = split_case
    first = c.split()
    assert first.status_code == 200
    events = c.rows("SELECT * FROM feed_events ORDER BY vault_id, seq")
    assert c.split().json() == first.json()
    assert c.rows("SELECT * FROM feed_events ORDER BY vault_id, seq") == events
    for kwargs in ({"node": OUTSIDE}, {"new": N2}, {"root": OTHER_VAULT_ID}):
        response = c.split(**kwargs)
        _error(response, 409, "conflict")
    make_share(c.app.database, VAULT_ID, c.base.other_id, "manager")
    response = c.split(headers={**_auth(c.base.other_token), "X-Akashic-Client-Revision": "7"})
    _error(response, 409, "conflict")
    assert c.rows("SELECT count(*) FROM split_intents") == [(1,)]


@pytest.mark.parametrize("status", ["open", "committing"])
def test_split_refuses_while_busy(split_case, status):
    c = split_case
    upload = c.start()
    with c.app.database.connect() as conn:
        conn.execute("UPDATE uploads SET status = ? WHERE id = ?", (status, upload.upload_id))
    before = c.rows("SELECT * FROM nodes ORDER BY id")
    response = c.split()
    _error(response, 409, "split_busy")
    assert c.rows("SELECT * FROM nodes ORDER BY id") == before
    assert c.rows("SELECT id FROM vaults WHERE id = ?", (N,)) == []
    assert c.rows("SELECT * FROM split_intents") == []


@pytest.mark.parametrize("role", ["editor", "viewer"])
def test_split_needs_share_permission(split_case, role):
    c = split_case
    make_share(c.app.database, VAULT_ID, c.base.other_id, role)
    headers = {**_auth(c.base.other_token), "X-Akashic-Client-Revision": "7"}
    assert _without_request_id(c.split(headers=headers)) == _without_request_id(c.split(root="ff" * 16, headers=headers))
    assert c.rows("SELECT id FROM vaults WHERE id = ?", (N,)) == []


@pytest.mark.parametrize("direct_only", [False, True])
def test_split_of_a_folder_holding_a_nested_root_reparents_it(split_case, direct_only):
    c = split_case
    if not direct_only:
        make_share(c.app.database, VAULT_ID, c.base.other_id, "viewer")
    assert c.split(node=SUB, new=N2, intent=secrets.token_hex(16)).status_code == 200
    if direct_only:
        make_share(c.app.database, N2, c.base.other_id, "viewer")
    before = c.rows("SELECT * FROM kick_outbox ORDER BY id")
    with c.app.database.connect() as conn:
        conn.execute("DELETE FROM account_feed_events")
    assert c.split().status_code == 200
    assert c.rows("SELECT parent_root_id, owner_id FROM vaults WHERE id = ?", (N2,)) == [(N, c.base.owner_id)]
    expected = {
        (user, root, kind) for user in (c.base.owner_id, c.base.other_id)
        for root, kind in ((N, "root.added"), (N2, "root.updated"))
    }
    if direct_only:
        expected.remove((c.base.other_id, N, "root.added"))
        roots = c.app.root_service.list_roots(c.base.other_id, 7)
        assert next(root for root in roots if root.id == N2).parent is None
        assert N not in {root.id for root in roots}
    assert set(c.rows("SELECT user_id, root_id, kind FROM account_feed_events")) == expected
    assert c.rows("SELECT * FROM kick_outbox ORDER BY id") == before


@pytest.mark.parametrize("later", ["delete_mount", "split_ancestor"])
def test_root_mounted_serves_a_null_node_once_the_mount_leaves_the_root(split_case, later):
    # A device whose cursor sits before the split reads the event after the mount left R.
    c = split_case
    cursor = c.app.tree_service.get_tree(c.base.owner_id, VAULT_ID).seq
    if later == "delete_mount":
        assert c.split().status_code == 200
        assert c.op("delete", X).status == "ok"
        expected = [("root.mounted", X, None), ("node.removed", X, None)]
    else:
        assert c.split(node=SUB, new=N2, intent=secrets.token_hex(16)).status_code == 200
        assert c.split().status_code == 200
        expected = [("root.mounted", SUB, None), ("root.mounted", X, N)]
    response = c.base.client.get(f"/v2/vaults/{VAULT_ID}/feed?after={cursor}", headers=c.headers)
    assert response.status_code == 200, response.text
    page = response.json()
    FeedPage.model_validate(page, strict=True)
    assert [
        (e["kind"], e["node_id"], None if e["node"] is None else e["node"]["mount"]["root_id"])
        for e in page["events"]
    ] == expected
    assert page["events"][0]["node"] is None


@pytest.mark.parametrize("reparent", [False, True])
def test_depth_9_is_refused(split_case, reparent):
    c = split_case
    parent = VAULT_ID
    for depth in range(2, 9):
        node, new = f"{200 + depth:032x}", f"{300 + depth:032x}"
        assert c.op("create", node, root=parent, kind="folder", name=f"level{depth}").status == "ok"
        assert c.split(node=node, root=parent, new=new, intent=secrets.token_hex(16)).status_code == 200
        parent = new
    if reparent:
        # Inserting a root above an existing depth-eight chain must also fail.
        top_mount = f"{202:032x}"
        assert c.op("move", top_mount, parent_id=X).status == "ok"
        response = c.split()
    else:
        assert c.op("create", X, root=parent, name="collision", kind="folder").status == "conflict"
        node = f"{400:032x}"
        assert c.op("create", node, root=parent, name="deep", kind="folder").status == "ok"
        response = c.split(node=node, root=parent)
    _error(response, 409, "too_deep")


@pytest.mark.parametrize("floor", [0, 9])
def test_split_bumps_both_client_floors(split_case, floor):
    c = split_case
    with c.app.database.connect() as conn:
        conn.execute("UPDATE vaults SET min_client_revision = ? WHERE id = ?", (floor, VAULT_ID))
    assert c.split().status_code == 200
    assert dict(c.rows("SELECT id, min_client_revision FROM vaults WHERE id IN (?, ?)", (VAULT_ID, N))) == {VAULT_ID: max(floor, 7), N: 7}
    assert c.rows("SELECT min_client_revision FROM vaults WHERE id = ?", (OTHER_VAULT_ID,)) == [(0,)]
    old = {**c.base.headers, "X-Akashic-Client-Revision": "6"}
    response = c.base.client.get(f"/v2/vaults/{VAULT_ID}/tree", headers=old)
    assert response.status_code == 426


@pytest.mark.parametrize("during", [False, True])
def test_a_version_restore_racing_a_split_still_lands(split_case, during):
    c = split_case
    if during:
        replace = c.base.sync.on_replace
        def replace_after_split(node, text):
            assert c.split().status_code == 200
            replace(node, text)
        c.base.sync.on_replace = replace_after_split
    else:
        assert c.split().status_code == 200
    response = c.base.client.post(
        f"/v2/notes/{NOTE_ID}/versions/{c.base.version_id}/restore", headers=c.headers, json={},
    )
    assert response.status_code == 200, response.text
    assert c.app.documents.current_text(NOTE_ID) == "old text"
    assert ("before-restore", "current text") in _version_reasons_and_texts(c.base)
    assert _version_reasons_and_texts(c.base)[-1] == ("restored", "old text")


def test_split_route_guard_and_validation(split_case):
    c = split_case
    assert c.base.client.post(f"/v2/roots/{VAULT_ID}/split", json={}).status_code == 401
    for field in ("node_id", "new_root_id", "intent_id"):
        body = {"node_id": X, "new_root_id": N, "intent_id": INTENT, field: "invalid"}
        assert c.base.client.post(f"/v2/roots/{VAULT_ID}/split", headers=c.headers, json=body).status_code == 422


def test_nested_root_lifecycle_requires_the_mount(split_case):
    c = split_case
    assert c.split().status_code == 200
    for action in ("trash", "restore"):
        response = c.base.client.post(f"/v2/roots/{N}/{action}", headers=c.headers)
        _error(response, 409, "conflict")
    assert c.op("delete", X).status == "ok"
    response = c.base.client.post(f"/v2/roots/{N}/restore", headers=c.headers)
    _error(response, 409, "conflict")


def test_split_is_one_transaction_and_publishes_only_after_commit(split_case, monkeypatch):
    import knowledge_api.sync.split as split_module
    c = split_case
    tables = ("nodes", "vaults", "uploads", "split_intents", "feed_events", "vault_feed_state",
              "audit_events", "account_feed_events", "account_feed_state", "kick_outbox")
    before = {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables}
    published = []
    monkeypatch.setattr(c.app.feed_notifier, "publish", lambda *args: published.append(args))
    monkeypatch.setattr(c.app.feed_notifier, "publish_account", lambda *args: published.append(args))
    original = split_module.apply_access_change
    def fail_after_events(*args):
        assert original(*args)
        raise RuntimeError("injected split rollback")
    monkeypatch.setattr(split_module, "apply_access_change", fail_after_events)
    assert c.split().status_code == 500
    assert {table: c.rows(f"SELECT * FROM {table} ORDER BY rowid") for table in tables} == before
    assert published == []
    monkeypatch.setattr(split_module, "apply_access_change", original)
    def committed(root_id, seq):
        assert c.rows("SELECT seq FROM feed_events WHERE vault_id = ? AND seq = ?", (root_id, seq)) == [(seq,)]
        assert c.rows("SELECT id FROM vaults WHERE id = ?", (N,)) == [(N,)]
        published.append((root_id, seq))
    monkeypatch.setattr(c.app.feed_notifier, "publish", committed)
    assert c.split().status_code == 200
    assert len(published) == 2


def test_manager_split_preserves_parent_owner(split_case):
    c = split_case
    make_share(c.app.database, VAULT_ID, c.base.other_id, "manager")
    response = c.split(headers={**_auth(c.base.other_token), "X-Akashic-Client-Revision": "7"})
    assert response.status_code == 200
    assert response.json()["role"] == "manager"
    assert c.rows("SELECT owner_id FROM vaults WHERE id = ?", (N,)) == [(c.base.owner_id,)]


def test_split_refuses_mount_trashed_and_foreign_nodes_and_file_roots(split_case):
    c = split_case
    for node in (C, "ff" * 16):
        assert c.split(node=node).status_code == 404
    assert c.split(node=B).status_code == 200
    mount = c.rows("SELECT mount_node_id FROM vaults WHERE id = ?", (N,))[0][0]
    assert c.split(node=mount, new=N2, intent=secrets.token_hex(16)).status_code == 404
    assert c.split(node=B, root=N, new=N2, intent=secrets.token_hex(16)).status_code == 404
    assert c.split(node=B, root=OTHER_VAULT_ID, new=N2, intent=secrets.token_hex(16)).status_code == 404


def test_upload_cannot_attach_content_to_a_mount(split_case):
    from knowledge_api.sync.policy import NotVisible
    c = split_case
    response = c.split(node=B)
    assert response.status_code == 200
    mount = response.json()["parent"]["mount_node_id"]
    with pytest.raises(NotVisible):
        c.start(node=mount)


def test_split_intent_cannot_reuse_an_existing_root_id(split_case):
    c = split_case
    before = c.rows("SELECT * FROM nodes ORDER BY id")
    response = c.split(new=OTHER_VAULT_ID)
    _error(response, 409, "conflict")
    assert c.rows("SELECT * FROM nodes ORDER BY id") == before
