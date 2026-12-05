from __future__ import annotations

import sqlite3

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync import policy
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.policy import NotVisible, Permission, VaultRole
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, make_share


OWNER_ID = "01" * 16
OTHER_ID = "02" * 16
VAULT_ID = "10" * 16
UNKNOWN_VAULT_ID = "ff" * 16
SESSION_ID = "30" * 16


def insert_user(conn: sqlite3.Connection, user_id: str, email: str, now: str) -> None:
    conn.execute(
        """INSERT INTO users
           (id, email, display_name, role, status, plan, quota_bytes,
            used_bytes, created_at, updated_at)
           VALUES (?, ?, ?, 'member', 'active', 'default', 4096, 0, ?, ?)""",
        (user_id, email, user_id, now, now),
    )


@pytest.fixture
def service(database: Database, clock: FakeClock) -> TreeService:
    now = format_utc(clock.now())
    with database.connect() as conn:
        insert_user(conn, OWNER_ID, "owner@example.com", now)
        insert_user(conn, OTHER_ID, "other@example.com", now)
    tree = TreeService(database, AuditLog(database, clock), clock, FeedNotifier())
    tree.create_vault(OWNER_ID, SESSION_ID, VAULT_ID, "Private")
    return tree


@pytest.mark.parametrize("need", list(Permission))
@pytest.mark.parametrize("role", list(VaultRole))
def test_require_follows_the_permission_matrix(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    role: VaultRole,
    need: Permission,
) -> None:
    monkeypatch.setattr(policy, "vault_role", lambda conn, user_id, vault_id: role)
    allowed = {
        VaultRole.VIEWER: {Permission.READ},
        VaultRole.EDITOR: {Permission.READ, Permission.WRITE},
        VaultRole.MANAGER: {
            Permission.READ, Permission.WRITE, Permission.RESTORE, Permission.SHARE,
        },
        VaultRole.OWNER: set(Permission),
    }

    with database.connect() as conn:
        if need in allowed[role]:
            assert policy.require(conn, OWNER_ID, VAULT_ID, need) is None
        else:
            with pytest.raises(NotVisible):
                policy.require(conn, OWNER_ID, VAULT_ID, need)


@pytest.mark.parametrize(
    "invoke",
    [
        lambda tree, user_id, vault_id: tree.get_tree(user_id, vault_id),
        lambda tree, user_id, vault_id: tree.apply_ops(user_id, SESSION_ID, vault_id, []),
        lambda tree, user_id, vault_id: tree.list_trash(user_id, vault_id),
        lambda tree, user_id, vault_id: tree.empty_trash(user_id, SESSION_ID, vault_id),
        lambda tree, user_id, vault_id: tree.feed(user_id, vault_id, after=0),
    ],
    ids=["get_tree", "apply_ops", "list_trash", "empty_trash", "feed"],
)
def test_every_vault_service_method_conceals_foreign_and_unknown_vaults(
    service: TreeService,
    invoke,
) -> None:
    with pytest.raises(NotVisible) as foreign:
        invoke(service, OTHER_ID, VAULT_ID)
    with pytest.raises(NotVisible) as unknown:
        invoke(service, OTHER_ID, UNKNOWN_VAULT_ID)

    assert foreign.value.args == unknown.value.args == ()


def test_create_vault_is_idempotent_for_owner_and_conceals_an_id_collision(
    service: TreeService,
) -> None:
    original, created = service.create_vault(
        OWNER_ID, SESSION_ID, VAULT_ID, "Ignored rename"
    )
    assert original.name == "Private"
    assert created is False

    with pytest.raises(NotVisible) as foreign:
        service.create_vault(OTHER_ID, SESSION_ID, VAULT_ID, "Collision")
    assert foreign.value.args == ()


def test_list_vaults_only_returns_visible_vaults(service: TreeService) -> None:
    assert [vault.id for vault in service.list_vaults(OWNER_ID)] == [VAULT_ID]
    assert service.list_vaults(OTHER_ID) == []


@pytest.mark.parametrize("role", ["viewer", "editor", "manager"])
def test_vault_role_from_active_share(service, database, role):
    make_share(database, VAULT_ID, OTHER_ID, role)
    with database.connect() as conn:
        assert policy.vault_role(conn, OTHER_ID, VAULT_ID) == VaultRole(role)
        assert policy.vault_role(conn, OTHER_ID, UNKNOWN_VAULT_ID) is None
    # Shared listings are opt-in in the next task; legacy clients see owned vaults.
    assert service.list_vaults(OTHER_ID) == []


@pytest.mark.parametrize(
    "status", ["waiting", "declined", "expired", "withdrawn", "removed", "left"],
)
def test_inactive_share_statuses_grant_nothing(service, database, status):
    make_share(database, VAULT_ID, OTHER_ID, "editor", status)
    with database.connect() as conn:
        assert policy.vault_role(conn, OTHER_ID, VAULT_ID) is None


@pytest.mark.parametrize("status", ["suspended", "deleted", "pending"])
def test_suspended_grantee_gets_nothing(service, database, status):
    make_share(database, VAULT_ID, OTHER_ID, "editor")
    with database.connect() as conn:
        conn.execute("UPDATE users SET status = ? WHERE id = ?", (status, OTHER_ID))
        assert policy.vault_role(conn, OTHER_ID, VAULT_ID) is None


def test_owner_role_takes_precedence_over_share(service, database):
    make_share(database, VAULT_ID, OWNER_ID, "viewer")
    with database.connect() as conn:
        assert policy.vault_role(conn, OWNER_ID, VAULT_ID) == VaultRole.OWNER


def test_require_node_conceals_foreign_unknown_and_live_access_to_trash(
    service: TreeService,
    database: Database,
) -> None:
    node_id = "11" * 16
    result, = service.apply_ops(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        [
            TreeOp(
                op_id="21" * 16,
                type="create",
                node_id=node_id,
                name="Trash me",
                kind="folder",
            )
        ],
    )
    assert result.node is not None
    service.apply_ops(
        OWNER_ID,
        SESSION_ID,
        VAULT_ID,
        [
            TreeOp(
                op_id="22" * 16,
                type="delete",
                node_id=node_id,
                expected_revision=1,
            )
        ],
    )

    with database.connect() as conn:
        with pytest.raises(NotVisible) as foreign:
            policy.require_node(conn, OTHER_ID, node_id, Permission.RESTORE)
        with pytest.raises(NotVisible) as unknown:
            policy.require_node(conn, OTHER_ID, "ee" * 16, Permission.RESTORE)
        assert foreign.value.args == unknown.value.args == ()
        with pytest.raises(NotVisible):
            policy.require_node(conn, OWNER_ID, node_id, Permission.READ)
        row = policy.require_node(conn, OWNER_ID, node_id, Permission.RESTORE)
        assert row["id"] == node_id
