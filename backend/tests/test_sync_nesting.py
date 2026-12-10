from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.clock import format_utc
from knowledge_api.config import Settings
from knowledge_api.db import Database
from knowledge_api.sync import policy
from knowledge_api.sync.feed_store import write_event
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import VaultRole
from tests.conftest import FakeClock, make_share
from tests.test_api_sync import _sync_settings
from tests.test_api_v2 import _auth, _exchange, _user


ROOT_ID = "10" * 16
NESTED_ID = "11" * 16
DEEP_ID = "12" * 16
MOUNT_ID = "20" * 16
DEEP_MOUNT_ID = "21" * 16
BELOW_MOUNT_ID = "22" * 16
UNKNOWN_ID = "ff" * 16


def nest(
    conn: sqlite3.Connection,
    parent: str,
    child: str,
    mount_node: str,
) -> None:
    conn.execute(
        """UPDATE vaults
           SET parent_root_id = ?, mount_node_id = ?
           WHERE id = ?""",
        (parent, mount_node, child),
    )
    conn.execute(
        "UPDATE nodes SET mount_root_id = ? WHERE id = ? AND vault_id = ?",
        (child, mount_node, parent),
    )


@dataclass(frozen=True)
class NestingCase:
    app: object
    client: TestClient
    owner_id: str
    member_id: str
    owner_session_id: str
    member_session_id: str
    owner_headers: dict[str, str]
    member_headers: dict[str, str]


@pytest.fixture
def nesting_case(
    settings: Settings,
    tmp_path,
    clock: FakeClock,
    mailer,
) -> NestingCase:
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(configured, clock=clock, mailer=mailer)
    with TestClient(app, raise_server_exceptions=False) as client:
        owner = _exchange(client, app, _user(app, "owner"))
        member = _exchange(client, app, _user(app, "member"))
        app.root_service.create_root(
            owner.user.id,
            owner.device_session_id,
            root_id=ROOT_ID,
            name="Projects",
            kind="folder",
        )
        app.root_service.create_root(
            owner.user.id,
            owner.device_session_id,
            root_id=NESTED_ID,
            name="Shared",
            kind="folder",
        )
        app.root_service.create_root(
            owner.user.id,
            owner.device_session_id,
            root_id=DEEP_ID,
            name="Deep",
            kind="folder",
        )
        app.tree_service.apply_ops(
            owner.user.id,
            owner.device_session_id,
            ROOT_ID,
            [TreeOp("40" * 16, "create", MOUNT_ID, name="Shared", kind="folder")],
        )
        app.tree_service.apply_ops(
            owner.user.id,
            owner.device_session_id,
            ROOT_ID,
            [
                TreeOp(
                    "42" * 16,
                    "create",
                    BELOW_MOUNT_ID,
                    parent_id=MOUNT_ID,
                    name="inside.md",
                    kind="note",
                )
            ],
        )
        app.tree_service.apply_ops(
            owner.user.id,
            owner.device_session_id,
            NESTED_ID,
            [
                TreeOp(
                    "41" * 16,
                    "create",
                    DEEP_MOUNT_ID,
                    name="Deep",
                    kind="folder",
                )
            ],
        )
        with app.database.connect() as conn:
            nest(conn, ROOT_ID, NESTED_ID, MOUNT_ID)
            nest(conn, NESTED_ID, DEEP_ID, DEEP_MOUNT_ID)
        yield NestingCase(
            app=app,
            client=client,
            owner_id=owner.user.id,
            member_id=member.user.id,
            owner_session_id=owner.device_session_id,
            member_session_id=member.device_session_id,
            owner_headers={
                **_auth(owner.access_token),
                "X-Akashic-Client-Revision": "7",
            },
            member_headers={
                **_auth(member.access_token),
                "X-Akashic-Client-Revision": "7",
            },
        )


def test_access_flows_down(nesting_case: NestingCase) -> None:
    make_share(nesting_case.app.database, ROOT_ID, nesting_case.member_id, "editor")

    with nesting_case.app.database.connect() as conn:
        assert (
            policy.vault_role(conn, nesting_case.member_id, NESTED_ID)
            is VaultRole.EDITOR
        )
        assert (
            policy.vault_role(conn, nesting_case.member_id, DEEP_ID)
            is VaultRole.EDITOR
        )


def test_the_highest_grant_wins(nesting_case: NestingCase) -> None:
    outer = make_share(
        nesting_case.app.database, ROOT_ID, nesting_case.member_id, "editor"
    )
    inner = make_share(
        nesting_case.app.database, NESTED_ID, nesting_case.member_id, "viewer"
    )
    with nesting_case.app.database.connect() as conn:
        assert (
            policy.vault_role(conn, nesting_case.member_id, NESTED_ID)
            is VaultRole.EDITOR
        )
        conn.execute("UPDATE vault_shares SET role = 'viewer' WHERE id = ?", (outer,))
        conn.execute("UPDATE vault_shares SET role = 'manager' WHERE id = ?", (inner,))
        assert (
            policy.vault_role(conn, nesting_case.member_id, NESTED_ID)
            is VaultRole.MANAGER
        )


def test_trashed_ancestor_hides_nested(nesting_case: NestingCase) -> None:
    make_share(nesting_case.app.database, ROOT_ID, nesting_case.member_id, "manager")
    with nesting_case.app.database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET deleted_at = ? WHERE id = ?",
            (format_utc(nesting_case.app.clock.now()), ROOT_ID),
        )
        for root_id in (NESTED_ID, DEEP_ID):
            assert policy.vault_role(conn, nesting_case.owner_id, root_id) is None
            assert policy.vault_role(conn, nesting_case.member_id, root_id) is None


def test_suspended_owner_grants_nothing_on_nested(nesting_case: NestingCase) -> None:
    make_share(nesting_case.app.database, ROOT_ID, nesting_case.member_id, "editor")
    with nesting_case.app.database.connect() as conn:
        conn.execute(
            "UPDATE users SET status = 'suspended' WHERE id = ?",
            (nesting_case.owner_id,),
        )
        assert policy.vault_role(conn, nesting_case.owner_id, NESTED_ID) is None
        assert policy.vault_role(conn, nesting_case.member_id, DEEP_ID) is None


_REQUEST_ID_VALUE = re.compile(rb'("request_id"\s*:\s*")([^"]*)(")')


def _stable_error(response) -> bytes:
    assert response.status_code == 404, response.text
    match = _REQUEST_ID_VALUE.search(response.content)
    assert match is not None
    return (
        response.content[: match.start(2)]
        + b"<request-id>"
        + response.content[match.end(2) :]
    )


def test_nested_grantee_does_not_see_parent(nesting_case: NestingCase) -> None:
    make_share(nesting_case.app.database, NESTED_ID, nesting_case.member_id, "viewer")
    with nesting_case.app.database.connect() as conn:
        conn.execute(
            """INSERT INTO companions(root_id, lead_root_id, created_at)
               VALUES (?, ?, ?)""",
            (NESTED_ID, ROOT_ID, format_utc(nesting_case.app.clock.now())),
        )
        nesting_case.app.account_feed.append(
            conn, nesting_case.member_id, "root.added", NESTED_ID
        )
        assert policy.vault_role(conn, nesting_case.member_id, ROOT_ID) is None

    member_roots = nesting_case.client.get(
        "/v2/roots", headers=nesting_case.member_headers
    )
    assert member_roots.status_code == 200, member_roots.text
    nested = next(
        root for root in member_roots.json()["roots"] if root["id"] == NESTED_ID
    )
    assert nested["parent"] is None
    assert nested["lead_root_id"] is None
    account_page = nesting_case.client.get(
        "/v2/account/feed?after=0", headers=nesting_case.member_headers
    )
    assert account_page.status_code == 200, account_page.text
    account_root = account_page.json()["events"][0]["root"]
    assert account_root["parent"] is None
    assert account_root["lead_root_id"] is None

    owner_roots = nesting_case.client.get(
        "/v2/roots", headers=nesting_case.owner_headers
    ).json()["roots"]
    owner_nested = next(root for root in owner_roots if root["id"] == NESTED_ID)
    assert owner_nested["parent"] == {
        "root_id": ROOT_ID,
        "mount_node_id": MOUNT_ID,
    }
    assert owner_nested["lead_root_id"] == ROOT_ID

    forbidden = nesting_case.client.get(
        f"/v2/vaults/{ROOT_ID}/tree", headers=nesting_case.member_headers
    )
    unknown = nesting_case.client.get(
        f"/v2/vaults/{UNKNOWN_ID}/tree", headers=nesting_case.member_headers
    )
    assert _stable_error(forbidden) == _stable_error(unknown)


def test_mount_node_renders_as_mount(nesting_case: NestingCase) -> None:
    now = format_utc(nesting_case.app.clock.now())
    with nesting_case.app.database.connect() as conn:
        seq = write_event(conn, ROOT_ID, MOUNT_ID, "root.mounted", now)

    tree = nesting_case.app.tree_service.get_tree(nesting_case.owner_id, ROOT_ID)
    mount = next(node for node in tree.nodes if node.id == MOUNT_ID)
    assert mount.mount is not None
    assert (mount.mount.root_id, mount.mount.kind) == (NESTED_ID, "folder")
    assert BELOW_MOUNT_ID not in {node.id for node in tree.nodes}

    page = nesting_case.app.tree_service.feed(
        nesting_case.owner_id, ROOT_ID, after=seq - 1
    )
    assert [(event.kind, event.node.mount) for event in page.events] == [
        ("root.mounted", mount.mount)
    ]


def test_chain_helpers_and_chain_past_8_raises(nesting_case: NestingCase) -> None:
    sibling_id = "19" * 16
    nesting_case.app.root_service.create_root(
        nesting_case.owner_id,
        nesting_case.owner_session_id,
        root_id=sibling_id,
        name="Sibling",
        kind="folder",
    )
    with nesting_case.app.database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET parent_root_id = ? WHERE id = ?",
            (ROOT_ID, sibling_id),
        )
        assert [row["id"] for row in policy.root_chain(conn, DEEP_ID)] == [
            DEEP_ID,
            NESTED_ID,
            ROOT_ID,
        ]
        assert policy.nesting_depth(conn, DEEP_ID) == 3
        assert policy.descendant_roots(conn, ROOT_ID) == [
            NESTED_ID,
            sibling_id,
            DEEP_ID,
        ]
        conn.execute(
            "UPDATE vaults SET deleted_at = ? WHERE id = ?",
            (format_utc(nesting_case.app.clock.now()), NESTED_ID),
        )
        assert policy.descendant_roots(conn, ROOT_ID) == [sibling_id]
        assert policy.descendant_roots(
            conn, ROOT_ID, include_trashed=True
        ) == [NESTED_ID, sibling_id, DEEP_ID]
        conn.execute("UPDATE vaults SET deleted_at = NULL WHERE id = ?", (NESTED_ID,))

    parent = DEEP_ID
    for index in range(3, 9):
        root_id = f"{0x10 + index:02x}" * 16
        mount_id = f"{0x20 + index:02x}" * 16
        nesting_case.app.root_service.create_root(
            nesting_case.owner_id,
            nesting_case.owner_session_id,
            root_id=root_id,
            name=f"Depth {index + 1}",
            kind="folder",
        )
        nesting_case.app.tree_service.apply_ops(
            nesting_case.owner_id,
            nesting_case.owner_session_id,
            parent,
            [
                TreeOp(
                    f"{0x40 + index:02x}" * 16,
                    "create",
                    mount_id,
                    name=f"Depth {index + 1}",
                    kind="folder",
                )
            ],
        )
        with nesting_case.app.database.connect() as conn:
            nest(conn, parent, root_id, mount_id)
        parent = root_id

    with nesting_case.app.database.connect() as conn:
        with pytest.raises(RuntimeError, match="root nesting exceeds 8"):
            policy.root_chain(conn, parent)


def test_nested_roots_must_keep_the_parent_owner(nesting_case: NestingCase) -> None:
    other_root = "1a" * 16
    nesting_case.app.root_service.create_root(
        nesting_case.member_id,
        nesting_case.member_session_id,
        root_id=other_root,
        name="Other owner",
        kind="folder",
    )
    with nesting_case.app.database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET parent_root_id = ? WHERE id = ?",
            (ROOT_ID, other_root),
        )
        with pytest.raises(RuntimeError, match="nested roots must share one owner"):
            policy.vault_role(conn, nesting_case.member_id, other_root)
