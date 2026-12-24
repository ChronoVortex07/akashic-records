from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta

import pytest

from knowledge_api.audit import AuditLog
from knowledge_api.clock import format_utc
from knowledge_api.db import Database
from knowledge_api.sync.account_feed import AccountFeed, AccountFeedCoordinator
from knowledge_api.sync.blobs import LocalBlobStore
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.maintenance import run_maintenance
from knowledge_api.sync.models import TreeOp
from knowledge_api.sync.roots import RootService
from knowledge_api.sync.shares import ShareService
from knowledge_api.sync.tree import TreeService
from tests.conftest import FakeClock, legacy_companion_links, make_share
from tests.test_accounts import insert_user
from tests.test_api_sync import FakeSyncClient


OWNER_ID = "01" * 16
MEMBER_ID = "02" * 16
OTHER_ID = "03" * 16
SESSION_ID = "10" * 16
ROOT_ID = "20" * 16
NESTED_ID = "21" * 16
TOP_LEVEL_ID = "22" * 16


class CommitCheckingNotifier:
    def __init__(self, database: Database) -> None:
        self.database = database
        self.account: list[tuple[str, int]] = []

    def publish(self, root_id: str, seq: int) -> None:
        pass

    def publish_account(self, user_id: str, seq: int) -> None:
        with self.database.connect() as conn:
            row = conn.execute(
                "SELECT kind FROM account_feed_events WHERE user_id = ? AND seq = ?",
                (user_id, seq),
            ).fetchone()
        assert row is not None, "account event was published before commit"
        self.account.append((user_id, seq))


@dataclass(frozen=True)
class AccountCase:
    database: Database
    clock: FakeClock
    feed: AccountFeed
    notifier: CommitCheckingNotifier
    roots: RootService
    shares: ShareService


@pytest.fixture
def account_case(database: Database, clock: FakeClock) -> AccountCase:
    for user_id, name in (
        (OWNER_ID, "Owner"),
        (MEMBER_ID, "Member"),
        (OTHER_ID, "Other"),
    ):
        insert_user(
            database,
            clock,
            user_id,
            email=f"{name.lower()}@example.com",
            display_name=name,
        )
    feed = AccountFeed(database, clock)
    notifier = CommitCheckingNotifier(database)
    account_events = AccountFeedCoordinator(feed, notifier)
    roots = RootService(database, clock, account_events)
    shares = ShareService(
        database,
        AuditLog(database, clock),
        clock,
        account_events,
        sync_client=FakeSyncClient(),
    )
    roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=ROOT_ID,
        name="Personal",
        kind="folder",
    )
    return AccountCase(database, clock, feed, notifier, roots, shares)


def append(case: AccountCase, user_id: str, kind: str = "root.updated") -> int:
    with case.database.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        return case.feed.append(conn, user_id, kind, ROOT_ID)


@pytest.mark.parametrize("missing", ["feed", "notifier"])
def test_account_feed_coordinator_rejects_unpaired_dependencies(
    database: Database,
    clock: FakeClock,
    missing: str,
) -> None:
    feed = None if missing == "feed" else AccountFeed(database, clock)
    notifier = None if missing == "notifier" else CommitCheckingNotifier(database)

    with pytest.raises(ValueError, match="configured together"):
        AccountFeedCoordinator(feed, notifier)


def test_account_sequence_is_per_user(account_case: AccountCase) -> None:
    assert append(account_case, MEMBER_ID) == 1
    assert append(account_case, OWNER_ID) == 2
    assert append(account_case, OWNER_ID) == 3
    assert append(account_case, MEMBER_ID) == 2

    member = account_case.feed.page(MEMBER_ID, after=0)
    assert [event.seq for event in member.events] == [1, 2]
    assert member.cursor == 2
    with account_case.database.connect() as conn:
        assert [tuple(row) for row in conn.execute(
            "SELECT user_id, sequence FROM account_feed_state ORDER BY user_id"
        )] == [(OWNER_ID, 3), (MEMBER_ID, 2)]


def test_root_removed_reaches_every_grantee_and_the_owner_on_trash(
    account_case: AccountCase,
) -> None:
    make_share(account_case.database, ROOT_ID, MEMBER_ID, "editor")
    make_share(account_case.database, ROOT_ID, OTHER_ID, "viewer")

    account_case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)

    for user_id in (OWNER_ID, MEMBER_ID, OTHER_ID):
        page = account_case.feed.page(user_id, after=0)
        removed = [event for event in page.events if event.kind == "root.removed"]
        assert [(event.root_id, event.root) for event in removed] == [(ROOT_ID, None)]
    assert account_case.notifier.account[-3:] == [
        (OWNER_ID, 2),
        (MEMBER_ID, 1),
        (OTHER_ID, 1),
    ]


def test_revision_6_omits_purged_nested_event_and_keeps_top_level_event(
    account_case: AccountCase,
) -> None:
    for root_id, name in (
        (NESTED_ID, "Nested"),
        (TOP_LEVEL_ID, "Top level"),
    ):
        account_case.roots.create_root(
            OWNER_ID,
            SESSION_ID,
            root_id=root_id,
            name=name,
            kind="folder",
        )

    with account_case.database.connect() as conn:
        conn.execute(
            "UPDATE vaults SET parent_root_id = ? WHERE id = ?",
            (ROOT_ID, NESTED_ID),
        )
        nested_seq = account_case.feed.append(
            conn, OWNER_ID, "root.updated", NESTED_ID
        )
        top_level_seq = account_case.feed.append(
            conn, OWNER_ID, "root.updated", TOP_LEVEL_ID
        )
        conn.execute(
            "DELETE FROM vaults WHERE id IN (?, ?)",
            (NESTED_ID, TOP_LEVEL_ID),
        )
        assert [
            tuple(row)
            for row in conn.execute(
                """SELECT seq, root_id FROM account_feed_events
                   WHERE user_id = ? AND seq >= ? ORDER BY seq""",
                (OWNER_ID, nested_seq),
            )
        ] == [
            (nested_seq, NESTED_ID),
            (top_level_seq, TOP_LEVEL_ID),
        ]

    legacy = account_case.feed.page(
        OWNER_ID,
        after=nested_seq - 1,
        client_revision=6,
    )
    assert [(event.seq, event.root_id) for event in legacy.events] == [
        (top_level_seq, TOP_LEVEL_ID)
    ]
    assert legacy.cursor == top_level_seq

    current = account_case.feed.page(
        OWNER_ID,
        after=nested_seq - 1,
        client_revision=7,
    )
    assert [(event.seq, event.root_id) for event in current.events] == [
        (nested_seq, NESTED_ID),
        (top_level_seq, TOP_LEVEL_ID),
    ]


def test_accept_adds_root_added_for_the_accepter_and_refreshes_the_owner(
    account_case: AccountCase,
) -> None:
    account_case.shares.invite(
        OWNER_ID,
        SESSION_ID,
        ROOT_ID,
        "member@example.com",
        "editor",
    )
    with account_case.database.connect() as conn:
        invitation_id = conn.execute(
            "SELECT id FROM vault_shares WHERE status = 'waiting'"
        ).fetchone()[0]
    owner_cursor = account_case.feed.page(OWNER_ID, after=0).cursor

    account_case.shares.accept(MEMBER_ID, SESSION_ID, invitation_id)

    assert [(event.kind, event.root_id, event.root.role) for event in account_case.feed.page(
        OWNER_ID, after=owner_cursor,
    ).events] == [("root.updated", ROOT_ID, "owner")]
    event, = account_case.feed.page(MEMBER_ID, after=0).events
    assert (event.kind, event.root_id, event.root.role) == (
        "root.added",
        ROOT_ID,
        "editor",
    )


@pytest.mark.parametrize(
    "operation",
    ["create", "decline", "withdraw", "expiry"],
)
def test_invitation_lifecycle_leaves_both_account_feeds_unchanged(
    account_case: AccountCase,
    operation: str,
) -> None:
    cursors = {
        user_id: account_case.feed.page(user_id, after=0).cursor
        for user_id in (OWNER_ID, MEMBER_ID)
    }
    publications = list(account_case.notifier.account)

    account_case.shares.invite(
        OWNER_ID,
        SESSION_ID,
        ROOT_ID,
        "member@example.com",
        "editor",
    )
    with account_case.database.connect() as conn:
        invitation_id = conn.execute(
            "SELECT id FROM vault_shares WHERE status = 'waiting'"
        ).fetchone()[0]
    if operation == "decline":
        account_case.shares.decline(MEMBER_ID, SESSION_ID, invitation_id)
    elif operation == "withdraw":
        account_case.shares.withdraw(
            OWNER_ID,
            SESSION_ID,
            ROOT_ID,
            invitation_id,
        )
    elif operation == "expiry":
        account_case.clock.advance(30 * 24 * 60 * 60)
        assert account_case.shares.expire(account_case.clock.now()) == 1

    for user_id in (OWNER_ID, MEMBER_ID):
        page = account_case.feed.page(user_id, after=cursors[user_id])
        assert page.cursor == cursors[user_id]
        assert page.events == []
    assert account_case.notifier.account == publications


def test_role_change_emits_root_updated_with_the_new_role(
    account_case: AccountCase,
) -> None:
    make_share(account_case.database, ROOT_ID, MEMBER_ID, "viewer")

    account_case.shares.set_role(
        OWNER_ID,
        SESSION_ID,
        ROOT_ID,
        MEMBER_ID,
        "manager",
    )

    owner = account_case.feed.page(OWNER_ID, after=1)
    member = account_case.feed.page(MEMBER_ID, after=0)
    # Another person's change refreshes the owner's people view.
    assert [(event.kind, event.root_id, event.root.role) for event in owner.events] == [
        ("root.updated", ROOT_ID, "owner")
    ]
    assert [(event.kind, event.root.role) for event in member.events] == [
        ("root.updated", "manager")
    ]


@pytest.mark.parametrize("operation", ["remove", "leave"])
def test_remove_and_leave_remove_the_root_for_the_affected_user_and_refresh_the_owner(
    account_case: AccountCase,
    operation: str,
) -> None:
    make_share(account_case.database, ROOT_ID, MEMBER_ID, "editor")
    if operation == "remove":
        account_case.shares.remove(OWNER_ID, SESSION_ID, ROOT_ID, MEMBER_ID)
    else:
        account_case.shares.leave(MEMBER_ID, SESSION_ID, ROOT_ID)

    assert [(event.kind, event.root_id) for event in account_case.feed.page(OWNER_ID, after=1).events] == [
        ("root.updated", ROOT_ID)
    ]
    event, = account_case.feed.page(MEMBER_ID, after=0).events
    assert (event.kind, event.root_id, event.root) == (
        "root.removed",
        ROOT_ID,
        None,
    )


@pytest.mark.parametrize("change", [None, "raise_first", "lower_first", "lower_manager"])
def test_incremental_feed_names_the_supplier_of_companion_write_access(
    account_case: AccountCase, change: str | None,
) -> None:
    case = account_case
    first, manager, image = NESTED_ID, TOP_LEVEL_ID, "23" * 16
    for root, name in ((first, "B.md"), (manager, "A.md"), (image, "Image.png")):
        case.roots.create_root(OWNER_ID, SESSION_ID, root_id=root, name=name, kind="file")

    def accept(lead, role):
        case.shares.invite(OWNER_ID, SESSION_ID, lead, "member@example.com", role, [image])
        invitation, = case.shares.my_invitations(MEMBER_ID)
        case.shares.accept(MEMBER_ID, SESSION_ID, invitation.id)

    cursor = 0

    def image_events():
        nonlocal cursor
        page = case.feed.page(MEMBER_ID, cursor)
        cursor = page.cursor
        return [(e.kind, e.root.role, e.root.lead_root_id) for e in page.events if e.root_id == image]

    initial = "manager" if change == "lower_first" else "viewer"
    accept(first, initial)
    assert image_events() == [("root.added", initial, first)]
    if change == "raise_first":
        # A higher note role does not change the viewer selection already made.
        case.shares.set_role(OWNER_ID, SESSION_ID, first, MEMBER_ID, "manager")
        assert image_events() == []

    accept(manager, "manager")
    if change == "lower_first":
        # Equally strong suppliers keep the original lead until its grant falls.
        assert image_events() == []
        case.shares.set_role(OWNER_ID, SESSION_ID, first, MEMBER_ID, "viewer")
    assert image_events() == [("root.updated", "manager", manager)]
    if change == "lower_manager":
        # The image stays writable until recomputation, but neither viewer
        # can prove it stays writable on Leave. Keep the supplier unresolved.
        case.shares.set_role(OWNER_ID, SESSION_ID, manager, MEMBER_ID, "viewer")
        assert image_events() == [("root.updated", "manager", None)]

    case.shares.leave(MEMBER_ID, SESSION_ID, manager)
    assert image_events() == [("root.updated", "viewer", first)]


@pytest.mark.parametrize("selection", ["grant", "invite", "accept"])
def test_incremental_feed_reparents_reciprocal_companions_without_kicking_them(
    account_case: AccountCase, selection: str,
) -> None:
    case = account_case
    x, y = "23" * 16, "24" * 16
    for root in (TOP_LEVEL_ID, x, y):
        case.roots.create_root(OWNER_ID, SESSION_ID, root_id=root, name=f"{root}.md", kind="file")
    tree = TreeService(case.database, AuditLog(case.database, case.clock), case.clock, case.notifier)
    node = "25" * 16
    result, = tree.apply_ops(OWNER_ID, SESSION_ID, x, [
        TreeOp(node, "create", node, name=f"{x}.md", kind="note"),
    ])
    assert result.status == "ok"
    make_share(case.database, ROOT_ID, MEMBER_ID, "editor")
    with legacy_companion_links():
        for lead, target in ((ROOT_ID, x), (x, y), (y, x)):
            case.shares.grant_companions(OWNER_ID, SESSION_ID, lead, [target])
    cursor = case.feed.page(MEMBER_ID, 0).cursor
    cached = {r.id: r.lead_root_id for r in case.roots.list_roots(MEMBER_ID, 7)}
    assert cached == {ROOT_ID: None, x: ROOT_ID, y: x}

    def consume():
        nonlocal cursor
        page = case.feed.page(MEMBER_ID, cursor)
        cursor = page.cursor
        for event in page.events:
            if event.kind == "root.removed":
                del cached[event.root_id]
            else:
                cached[event.root_id] = event.root.lead_root_id
        return [(e.root_id, e.kind) for e in page.events if e.root_id in (x, y)]

    if selection != "accept":
        make_share(case.database, TOP_LEVEL_ID, MEMBER_ID, "editor")
        cached[TOP_LEVEL_ID] = None
    with legacy_companion_links():
        if selection == "grant":
            case.shares.grant_companions(OWNER_ID, SESSION_ID, TOP_LEVEL_ID, [y])
        else:
            case.shares.invite(OWNER_ID, SESSION_ID, TOP_LEVEL_ID, "member@example.com", "editor", [y])
    if selection == "accept":
        invitation, = case.shares.my_invitations(MEMBER_ID)
        case.shares.accept(MEMBER_ID, SESSION_ID, invitation.id)
    added = consume()
    case.shares.remove(OWNER_ID, SESSION_ID, ROOT_ID, MEMBER_ID)
    removed = consume()
    case.roots.rename_root(OWNER_ID, x, "Renamed.md")
    assert consume() == [(x, "root.updated")]
    assert cached == {TOP_LEVEL_ID: None, x: y, y: TOP_LEVEL_ID}
    assert added == [(y, "root.updated")]
    assert removed == [(x, "root.updated")]
    with case.database.connect() as conn:
        assert [r[0] for r in conn.execute("SELECT target_id FROM kick_outbox")] == [f"{MEMBER_ID}:{ROOT_ID}"]
    case.shares.remove(OWNER_ID, SESSION_ID, TOP_LEVEL_ID, MEMBER_ID)
    assert consume() == [(x, "root.removed"), (y, "root.removed")]
    assert cached == {}


def test_feed_reprojects_a_companion_using_only_currently_visible_suppliers(account_case: AccountCase) -> None:
    case = account_case
    image = "23" * 16
    case.roots.create_root(OWNER_ID, SESSION_ID, root_id=image, name="Image.png", kind="file")
    case.roots.create_root(OWNER_ID, SESSION_ID, root_id=TOP_LEVEL_ID, name="Second.md", kind="file")
    for lead in (ROOT_ID, TOP_LEVEL_ID):
        make_share(case.database, lead, MEMBER_ID, "editor")
        case.shares.grant_companions(OWNER_ID, SESSION_ID, lead, [image])

    cursor = 0

    def image_lead():
        nonlocal cursor
        page = case.feed.page(MEMBER_ID, cursor)
        event, = [e for e in page.events if e.root_id == image]
        assert event.kind == ("root.added" if cursor == 0 else "root.updated")
        cursor = page.cursor
        return event.root.lead_root_id

    assert image_lead() == ROOT_ID
    case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)
    assert image_lead() == TOP_LEVEL_ID
    case.roots.trash_root(OWNER_ID, SESSION_ID, TOP_LEVEL_ID)
    assert image_lead() is None


def test_rename_and_restore_emit_updates_for_every_visible_user(
    account_case: AccountCase,
) -> None:
    make_share(account_case.database, ROOT_ID, MEMBER_ID, "viewer")
    account_case.roots.rename_root(OWNER_ID, ROOT_ID, "Renamed")
    for user_id, role in ((OWNER_ID, "owner"), (MEMBER_ID, "viewer")):
        event = account_case.feed.page(user_id, after=0).events[-1]
        assert (event.kind, event.root.name, event.root.role) == (
            "root.updated",
            "Renamed",
            role,
        )

    account_case.roots.trash_root(OWNER_ID, SESSION_ID, ROOT_ID)
    account_case.roots.restore_root(OWNER_ID, SESSION_ID, ROOT_ID)
    for user_id in (OWNER_ID, MEMBER_ID):
        event = account_case.feed.page(user_id, after=0).events[-1]
        assert (event.kind, event.root_id) == ("root.added", ROOT_ID)


def test_pruned_cursor_answers_reset(
    account_case: AccountCase,
    tmp_path,
) -> None:
    append(account_case, MEMBER_ID)
    account_case.clock.advance(timedelta(days=30, seconds=1).total_seconds())
    append(account_case, MEMBER_ID)

    report = run_maintenance(
        account_case.database,
        LocalBlobStore(tmp_path / "blobs"),
        account_case.clock,
    )

    page = account_case.feed.page(MEMBER_ID, after=0)
    assert report.account_feed_events_deleted == 2
    assert page.reset is True
    assert [event.seq for event in page.events] == [2]
    assert page.cursor == 2


def test_events_are_written_in_the_mutations_transaction(
    account_case: AccountCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_append = account_case.feed.append

    def fail_after_append(*args, **kwargs):
        real_append(*args, **kwargs)
        raise RuntimeError("injected account-feed failure")

    monkeypatch.setattr(account_case.feed, "append", fail_after_append)
    with pytest.raises(RuntimeError, match="injected account-feed failure"):
        account_case.roots.rename_root(OWNER_ID, ROOT_ID, "Must roll back")

    with account_case.database.connect() as conn:
        assert conn.execute(
            "SELECT name FROM vaults WHERE id = ?", (ROOT_ID,)
        ).fetchone()[0] == "Personal"
        assert conn.execute(
            "SELECT sequence FROM account_feed_state WHERE user_id = ?", (OWNER_ID,)
        ).fetchone()[0] == 1
        assert conn.execute(
            "SELECT count(*) FROM account_feed_events WHERE user_id = ?", (OWNER_ID,)
        ).fetchone()[0] == 1


def test_publish_happens_after_commit(account_case: AccountCase) -> None:
    # CommitCheckingNotifier opens a second connection and requires the event row
    # to be visible each time publish_account is called.
    account_case.roots.rename_root(OWNER_ID, ROOT_ID, "Committed")
    assert account_case.notifier.account[-1] == (OWNER_ID, 2)


def test_page_validates_cursor_and_limit(account_case: AccountCase) -> None:
    with pytest.raises(ValueError, match="cursor"):
        account_case.feed.page(OWNER_ID, after=-1)
    for limit in (0, 501):
        with pytest.raises(ValueError, match="limit"):
            account_case.feed.page(OWNER_ID, after=0, limit=limit)


def test_account_notifier_is_separate_from_root_channels() -> None:
    notifier = FeedNotifier()
    notifier.publish_account(OWNER_ID, 1)

    async def scenario() -> None:
        notifier.bind(asyncio.get_running_loop())
        account_waiter = asyncio.create_task(
            notifier.wait_account(OWNER_ID, after=1, timeout_s=1)
        )
        root_waiter = asyncio.create_task(
            notifier.wait(OWNER_ID, after=1, timeout_s=0)
        )
        await asyncio.sleep(0)
        notifier.publish_account(OWNER_ID, 3)
        assert await account_waiter == 3
        assert await root_waiter == 1

    asyncio.run(scenario())

