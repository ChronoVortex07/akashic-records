from __future__ import annotations

from dataclasses import dataclass

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.db import Database
from knowledge_api.sync.account_feed import AccountFeed, AccountFeedCoordinator
from knowledge_api.sync.feed_notify import FeedNotifier
from knowledge_api.sync.placements import PlacementService
from knowledge_api.sync.policy import NotVisible
from knowledge_api.sync.roots import RootService
from tests.conftest import FakeClock, make_share
from tests.test_accounts import insert_user
from tests.test_api_sync import FakeSyncClient, _sync_settings
from tests.test_api_v2 import _auth, _error, _exchange


OWNER_ID = "01" * 16
MEMBER_ID = "02" * 16
OTHER_ID = "03" * 16
SESSION_ID = "10" * 16
ROOT_ID = "20" * 16
OTHER_ROOT_ID = "21" * 16


class RecordingNotifier(FeedNotifier):
    def __init__(self) -> None:
        super().__init__()
        self.account: list[tuple[str, int]] = []

    def publish_account(self, user_id: str, seq: int) -> None:
        self.account.append((user_id, seq))


@dataclass(frozen=True)
class PlacementCase:
    database: Database
    feed: AccountFeed
    notifier: RecordingNotifier
    placements: PlacementService


@pytest.fixture
def placement_case(database: Database, clock: FakeClock) -> PlacementCase:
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
    notifier = RecordingNotifier()
    feed = AccountFeed(database, clock)
    account_events = AccountFeedCoordinator(feed, notifier)
    roots = RootService(database, clock, account_events)
    roots.create_root(
        OWNER_ID,
        SESSION_ID,
        root_id=ROOT_ID,
        name="Personal",
        kind="folder",
    )
    roots.create_root(
        OTHER_ID,
        SESSION_ID,
        root_id=OTHER_ROOT_ID,
        name="Other",
        kind="folder",
    )
    make_share(database, ROOT_ID, MEMBER_ID, "viewer")
    return PlacementCase(
        database,
        feed,
        notifier,
        PlacementService(database, clock, account_events),
    )


def test_put_list_delete_placement_and_account_events(
    placement_case: PlacementCase,
) -> None:
    assert placement_case.placements.list(OWNER_ID) == []

    placement_case.placements.put(OWNER_ID, ROOT_ID, "Projects/Personal")
    assert [
        (placement.root_id, placement.path)
        for placement in placement_case.placements.list(OWNER_ID)
    ] == [(ROOT_ID, "Projects/Personal")]
    changed = placement_case.feed.page(OWNER_ID, after=1)
    assert [(event.kind, event.root_id, event.placement) for event in changed.events] == [
        ("placement.changed", ROOT_ID, "Projects/Personal")
    ]

    placement_case.placements.delete(OWNER_ID, ROOT_ID)
    assert placement_case.placements.list(OWNER_ID) == []
    deleted = placement_case.feed.page(OWNER_ID, after=2)
    assert [(event.kind, event.root_id, event.placement) for event in deleted.events] == [
        ("placement.changed", ROOT_ID, None)
    ]
    assert placement_case.notifier.account[-2:] == [(OWNER_ID, 2), (OWNER_ID, 3)]


@pytest.mark.parametrize(
    "path",
    [
        "/leading",
        "trailing/",
        "two//segments",
        ".",
        "parent/..",
        "bad\\name",
        "bad:name",
        "CON/readme.md",
        "trailing. /name",
        f"{'x' * 256}/name",
    ],
)
def test_placement_path_uses_shared_name_rules_per_segment(
    placement_case: PlacementCase,
    path: str,
) -> None:
    with pytest.raises(ValueError, match="invalid placement path"):
        placement_case.placements.put(OWNER_ID, ROOT_ID, path)


def test_empty_placement_path_is_allowed(placement_case: PlacementCase) -> None:
    placement_case.placements.put(OWNER_ID, ROOT_ID, "")
    assert placement_case.placements.list(OWNER_ID)[0].path == ""


def test_put_placement_on_an_invisible_root_is_not_found(
    placement_case: PlacementCase,
) -> None:
    for root_id in (OTHER_ROOT_ID, "ff" * 16):
        with pytest.raises(NotVisible):
            placement_case.placements.put(MEMBER_ID, root_id, "Private")
    assert placement_case.placements.list(MEMBER_ID) == []


def test_placement_write_and_event_are_one_transaction(
    placement_case: PlacementCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_append = placement_case.feed.append

    def fail_after_append(*args, **kwargs):
        real_append(*args, **kwargs)
        raise RuntimeError("injected account-feed failure")

    monkeypatch.setattr(placement_case.feed, "append", fail_after_append)
    with pytest.raises(RuntimeError, match="injected account-feed failure"):
        placement_case.placements.put(OWNER_ID, ROOT_ID, "Atomic")

    assert placement_case.placements.list(OWNER_ID) == []
    assert placement_case.feed.page(OWNER_ID, after=1).events == []


@pytest.fixture
def placement_api(settings, tmp_path, clock, mailer):
    configured = _sync_settings(settings, tmp_path)
    Database(configured.data_dir / "akashic.db").migrate()
    app = create_app(
        configured,
        clock=clock,
        mailer=mailer,
        sync_client=FakeSyncClient(),
    )
    with TestClient(app, raise_server_exceptions=False) as client:
        users = {}
        pairs = {}
        for user_id, name in (
            (OWNER_ID, "Owner"),
            (MEMBER_ID, "Member"),
            (OTHER_ID, "Other"),
        ):
            users[user_id] = insert_user(
                app.database,
                clock,
                user_id,
                email=f"{name.lower()}@example.com",
                display_name=name,
            )
            pairs[user_id] = _exchange(client, app, users[user_id])
        app.root_service.create_root(
            OWNER_ID,
            pairs[OWNER_ID].device_session_id,
            root_id=ROOT_ID,
            name="Personal",
            kind="folder",
        )
        app.root_service.create_root(
            OTHER_ID,
            pairs[OTHER_ID].device_session_id,
            root_id=OTHER_ROOT_ID,
            name="Other",
            kind="folder",
        )
        make_share(app.database, ROOT_ID, MEMBER_ID, "viewer")
        yield app, client, pairs


def test_placement_path_is_private(placement_api) -> None:
    _, client, pairs = placement_api
    owner = _auth(pairs[OWNER_ID].access_token)
    member = _auth(pairs[MEMBER_ID].access_token)

    assert client.put(
        f"/v2/placements/{ROOT_ID}",
        headers=owner,
        json={"path": "Secret/Owner path"},
    ).status_code == 204
    assert client.get("/v2/placements", headers=owner).json() == {
        "placements": [{"root_id": ROOT_ID, "path": "Secret/Owner path"}]
    }
    assert client.get("/v2/placements", headers=member).json() == {
        "placements": []
    }
    member_feed = client.get(
        "/v2/account/feed?after=0", headers=member
    ).json()
    assert all(event["kind"] != "placement.changed" for event in member_feed["events"])

    for path in ("/v2/roots", f"/v2/vaults/{ROOT_ID}/people"):
        response = client.get(path, headers=member)
        assert response.status_code == 200
        assert b"Secret/Owner path" not in response.content


def test_invisible_and_unknown_placement_put_are_identical(placement_api) -> None:
    _, client, pairs = placement_api
    member = _auth(pairs[MEMBER_ID].access_token)
    responses = [
        client.put(
            f"/v2/placements/{root_id}",
            headers=member,
            json={"path": "Private"},
        )
        for root_id in (OTHER_ROOT_ID, "ff" * 16)
    ]
    bodies = [_error(response, 404, "not_found") for response in responses]
    for body in bodies:
        body.pop("request_id")
    assert bodies[0] == bodies[1]


def test_account_feed_applies_each_roots_client_revision(placement_api) -> None:
    _, client, pairs = placement_api
    owner = _auth(pairs[OWNER_ID].access_token)
    file_root_id = "22" * 16
    created = client.post(
        "/v2/roots",
        headers=owner,
        json={"id": file_root_id, "name": "index.md", "kind": "file"},
    )
    assert created.status_code == 201

    _error(
        client.get("/v2/account/feed?after=0", headers=owner),
        426,
        "update_required",
    )
    revision_6 = {**owner, "X-Akashic-Client-Revision": "6"}
    page = client.get("/v2/account/feed?after=0", headers=revision_6)
    assert page.status_code == 200
    assert file_root_id in {event["root_id"] for event in page.json()["events"]}

