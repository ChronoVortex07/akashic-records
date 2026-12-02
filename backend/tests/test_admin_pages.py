from __future__ import annotations

import re
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from knowledge_api.accounts.models import Role, UserStatus
from knowledge_api.app import build_fastapi, create_app
from knowledge_api.config import Settings
from knowledge_api.guards import WEB_SESSION_COOKIE
from knowledge_api.tokens import TokenStore
from knowledge_api.web.security import csrf_token
from tests.test_accounts import identity, insert_user, resolve
from tests.test_sessions import exchange, issue_code


def _admin_paths() -> list[str]:
    settings = Settings(tokens_file=Path("/nonexistent/tokens.json"))
    app = build_fastapi(settings, TokenStore(settings.tokens_file))

    def routes(items):
        for route in items:
            if isinstance(route, APIRoute):
                yield route
            elif getattr(route, "original_router", None) is not None:
                yield from routes(route.original_router.routes)

    return sorted({
        route.path
        for route in routes(app.routes)
        if route.path.startswith("/admin")
    })


ADMIN_PATHS = _admin_paths()
HTTP_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")


@pytest.fixture
def site(settings, database, clock, mailer):
    configured = replace(settings, public_url="https://accounts.example")
    app = create_app(configured, clock=clock, mailer=mailer)
    with TestClient(
        app,
        base_url="https://accounts.example",
        raise_server_exceptions=False,
    ) as client:
        yield app, client


def _session(app: Any, user: Any) -> tuple[str, str]:
    cookie, _ = app.session_service.start_web_session(user.id)
    session = app.session_service.get_web_session(cookie)
    assert session is not None
    return cookie, csrf_token(session)


def _headers(cookie: str) -> dict[str, str]:
    return {"Cookie": f"{WEB_SESSION_COOKIE}={cookie}"}


def _post(
    client: TestClient,
    path: str,
    cookie: str,
    csrf: str,
    **fields: str,
):
    return client.post(
        path,
        data={"csrf": csrf, **fields},
        headers=_headers(cookie),
        follow_redirects=False,
    )


def _without_request_id(response) -> tuple[int, bytes, dict[str, str]]:
    headers = dict(response.headers)
    headers.pop("x-request-id", None)
    return response.status_code, response.content, headers


@pytest.mark.parametrize("path", ADMIN_PATHS)
@pytest.mark.parametrize("method", HTTP_METHODS)
@pytest.mark.parametrize("trailing_slash", [False, True])
@pytest.mark.parametrize("visitor", ["anonymous", "member"])
def test_every_admin_route_is_indistinguishable_from_unknown_for_non_admins(
    site,
    method: str,
    path: str,
    trailing_slash: bool,
    visitor: str,
) -> None:
    app, client = site
    headers: dict[str, str] = {}
    if visitor == "member":
        member = insert_user(app.database, app.clock, "member")
        cookie, _ = _session(app, member)
        headers = _headers(cookie)
    concrete = re.sub(r"\{[^}]+\}", "missing", path)
    if trailing_slash:
        concrete += "/"
    unknown = "/admin/route-that-does-not-exist" + ("/" if trailing_slash else "")
    request_headers = {**headers, "Content-Type": "application/x-www-form-urlencoded"}
    denied = client.request(
        method,
        concrete,
        headers=request_headers,
        content=b"",
        follow_redirects=False,
    )
    missing = client.request(
        method,
        unknown,
        headers=request_headers,
        content=b"",
        follow_redirects=False,
    )
    assert _without_request_id(denied) == _without_request_id(missing)


def test_admin_concealment_does_not_intercept_other_route_families(site) -> None:
    _, client = site

    assert client.get("/account", follow_redirects=False).status_code == 303
    assert client.get("/auth/start?client=web", follow_redirects=False).status_code == 200
    assert client.get("/v1/capabilities", follow_redirects=False).status_code == 401
    assert client.get("/v2/me", follow_redirects=False).status_code == 401


def test_admin_can_approve_and_suspend_member_but_not_owner_or_admin(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    admin = insert_user(app.database, app.clock, "admin", role=Role.ADMIN)
    other_admin = insert_user(app.database, app.clock, "other-admin", role=Role.ADMIN)
    pending = resolve(
        app.account_service,
        app.database,
        identity("pending", email="pending@example.com"),
    ).user
    assert pending is not None
    cookie, csrf = _session(app, admin)

    approved = _post(
        client,
        f"/admin/requests/{pending.id}/approve",
        cookie,
        csrf,
    )
    assert approved.status_code == 303 and approved.headers["location"] == "/admin"
    assert app.account_service.get_user(pending.id).status is UserStatus.ACTIVE

    suspended = _post(
        client,
        f"/admin/users/{pending.id}/suspend",
        cookie,
        csrf,
    )
    assert suspended.status_code == 303
    assert app.account_service.get_user(pending.id).status is UserStatus.SUSPENDED

    for target in (owner, other_admin):
        denied = _post(
            client,
            f"/admin/users/{target.id}/suspend",
            cookie,
            csrf,
        )
        assert denied.status_code == 403


def test_sign_out_everywhere_rereads_admin_after_route_guard(
    site,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, client = site
    admin = insert_user(app.database, app.clock, "admin", role=Role.ADMIN)
    member = insert_user(app.database, app.clock, "member")
    pair = exchange(
        app.session_service,
        issue_code(app.session_service, member),
    )
    cookie, csrf = _session(app, admin)
    original = app.account_service.sign_out_everywhere
    mutation_called = False

    def demote_after_guard(actor, user_id):
        nonlocal mutation_called
        mutation_called = True
        with app.database.connect() as connection:
            connection.execute(
                "UPDATE users SET role = 'member' WHERE id = ?",
                (admin.id,),
            )
        return original(actor, user_id)

    monkeypatch.setattr(
        app.account_service,
        "sign_out_everywhere",
        demote_after_guard,
    )

    denied = _post(
        client,
        f"/admin/users/{member.id}/sign-out-everywhere",
        cookie,
        csrf,
    )

    assert mutation_called
    assert denied.status_code == 403
    assert app.session_service.authenticate(pair.access_token) is not None
    assert not any(
        event.action == "device.revoked" and event.target_id == member.id
        for event in app.audit_log.page(before_seq=None)
    )


def test_admin_role_change_is_concealed_as_unknown(site) -> None:
    app, client = site
    admin = insert_user(app.database, app.clock, "admin", role=Role.ADMIN)
    member = insert_user(app.database, app.clock, "member")
    cookie, csrf = _session(app, admin)

    denied = _post(
        client,
        f"/admin/users/{member.id}/role",
        cookie,
        csrf,
        role="admin",
    )
    missing = client.post(
        "/admin/route-that-does-not-exist",
        data={"csrf": csrf, "role": "admin"},
        headers=_headers(cookie),
    )
    assert _without_request_id(denied) == _without_request_id(missing)
    assert app.account_service.get_user(member.id).role is Role.MEMBER


def test_all_forms_check_csrf_before_changing_state(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    active = insert_user(app.database, app.clock, "active")
    suspended = insert_user(
        app.database,
        app.clock,
        "suspended",
        status=UserStatus.SUSPENDED,
    )
    pending = resolve(
        app.account_service,
        app.database,
        identity("pending", email="pending@example.com"),
    ).user
    assert pending is not None
    invite_id, _ = app.account_service.create_invite(owner)
    pair = exchange(
        app.session_service,
        issue_code(app.session_service, active),
    )
    cookie, _ = _session(app, owner)
    cases = [
        (f"/admin/requests/{pending.id}/approve", {}),
        (f"/admin/requests/{pending.id}/reject", {}),
        (f"/admin/users/{active.id}/suspend", {}),
        (f"/admin/users/{suspended.id}/reactivate", {}),
        (f"/admin/users/{active.id}/delete", {}),
        (f"/admin/users/{active.id}/quota", {"quota_gib": "1.5"}),
        (f"/admin/users/{active.id}/sign-out-everywhere", {}),
        (f"/admin/users/{active.id}/role", {"role": "admin"}),
        ("/admin/invites", {}),
        (f"/admin/invites/{invite_id}/revoke", {}),
        (f"/account/devices/{pair.device_session_id}/sign-out", {}),
        ("/account/sign-out", {}),
    ]

    with app.database.connect() as connection:
        before = "\n".join(connection.iterdump())
    for path, fields in cases:
        response = client.post(
            path,
            content=urlencode(fields),
            headers={
                **_headers(cookie),
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        assert response.status_code == 403, path
    with app.database.connect() as connection:
        after = "\n".join(connection.iterdump())
    assert after == before
    assert app.session_service.authenticate(pair.access_token) is not None


def test_invite_link_is_displayed_once_and_plaintext_is_not_stored(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    cookie, csrf = _session(app, owner)

    created = _post(client, "/admin/invites", cookie, csrf)
    assert created.status_code == 303
    assert created.headers["location"] == "/admin/invites"
    assert "kin_" not in created.text and "kin_" not in created.headers["location"]

    shown = client.get("/admin/invites", headers=_headers(cookie))
    match = re.search(
        r"https://accounts\.example/auth/start\?client=web&amp;invite=(kin_[A-Za-z0-9_-]+)",
        shown.text,
    )
    assert match is not None
    plaintext = match.group(1)
    reloaded = client.get("/admin/invites", headers=_headers(cookie))
    assert plaintext not in reloaded.text
    with app.database.connect() as connection:
        assert all(
            plaintext not in str(value)
            for row in connection.execute("SELECT * FROM invites")
            for value in row
        )


def test_account_device_sign_out_and_admin_delete_revoke_access_tokens(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    member = insert_user(app.database, app.clock, "member")
    member_cookie, member_csrf = _session(app, member)
    first = exchange(
        app.session_service,
        issue_code(app.session_service, member),
    )

    response = _post(
        client,
        f"/account/devices/{first.device_session_id}/sign-out",
        member_cookie,
        member_csrf,
    )
    assert response.status_code == 303
    assert client.get(
        "/v2/me", headers={"Authorization": f"Bearer {first.access_token}"}
    ).status_code == 401

    second = exchange(
        app.session_service,
        issue_code(app.session_service, member),
    )
    owner_cookie, owner_csrf = _session(app, owner)
    deleted = _post(
        client,
        f"/admin/users/{member.id}/delete",
        owner_cookie,
        owner_csrf,
    )
    assert deleted.status_code == 303
    assert client.get(
        "/v2/me", headers={"Authorization": f"Bearer {second.access_token}"}
    ).status_code == 401


def test_account_cannot_sign_out_another_users_device_and_browser_sign_out_clears_cookie(
    site,
) -> None:
    app, client = site
    member = insert_user(app.database, app.clock, "member")
    other = insert_user(app.database, app.clock, "other")
    other_pair = exchange(
        app.session_service,
        issue_code(app.session_service, other),
    )
    cookie, csrf = _session(app, member)

    denied = _post(
        client,
        f"/account/devices/{other_pair.device_session_id}/sign-out",
        cookie,
        csrf,
    )
    assert denied.status_code == 404
    assert app.session_service.authenticate(other_pair.access_token) is not None

    signed_out = _post(client, "/account/sign-out", cookie, csrf)
    assert signed_out.status_code == 303
    assert signed_out.headers["location"] == "/auth/start?client=web"
    assert f"{WEB_SESSION_COOKIE}=\"\"" in signed_out.headers["set-cookie"]
    assert "Max-Age=0" in signed_out.headers["set-cookie"]
    assert app.session_service.get_web_session(cookie) is None


def test_quota_is_gib_in_forms_and_human_readable_on_users_page(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    member = insert_user(app.database, app.clock, "member")
    cookie, csrf = _session(app, owner)

    changed = _post(
        client,
        f"/admin/users/{member.id}/quota",
        cookie,
        csrf,
        quota_gib="1.5",
    )
    assert changed.status_code == 303
    assert app.account_service.get_user(member.id).quota_bytes == int(1.5 * 1024**3)
    page = client.get("/admin/users", headers=_headers(cookie))
    assert "0 B of 1.5 GiB" in page.text

    for invalid in ("-1", "1.001", "1000000.01", "nan", "1e3"):
        rejected = _post(
            client,
            f"/admin/users/{member.id}/quota",
            cookie,
            csrf,
            quota_gib=invalid,
        )
        assert rejected.status_code == 400


def test_audit_page_shows_actions_actor_names_and_escaped_details(site) -> None:
    app, client = site
    hostile_details = "<script>x-detail-7f3</script>"
    owner = insert_user(
        app.database,
        app.clock,
        "owner",
        display_name="Owner <script>",
        role=Role.OWNER,
    )
    member = insert_user(app.database, app.clock, "member")
    cookie, csrf = _session(app, owner)
    _post(
        client,
        f"/admin/users/{member.id}/quota",
        cookie,
        csrf,
        quota_gib="2",
    )
    with app.database.connect() as connection:
        app.audit_log.record(
            connection,
            action="hostile.details",
            actor_user_id=owner.id,
            device_session_id='device-<img src=x onerror="alert(3)">',
            target_type="user",
            target_id=member.id,
            details={"message": hostile_details},
        )
        app.audit_log.record(
            connection,
            action="deleted.target",
            actor_user_id=owner.id,
            target_type="user",
            target_id="deleted-<target>",
        )

    audit = client.get("/admin/audit", headers=_headers(cookie))
    assert audit.status_code == 200
    assert "user.quota_changed" in audit.text
    assert "Owner &lt;script&gt;" in audit.text
    assert member.id in audit.text and member.display_name in audit.text
    assert "device-&lt;img src=x onerror=&#34;alert(3)&#34;&gt;" in audit.text
    assert "deleted-&lt;target&gt;" in audit.text
    assert "&lt;script&gt;x-detail-7f3&lt;/script&gt;" in audit.text
    assert hostile_details not in audit.text
    assert "<script>" not in audit.text


def test_every_admin_mutation_uses_its_registered_audit_action_name(site) -> None:
    app, client = site
    owner = insert_user(app.database, app.clock, "owner", role=Role.OWNER)
    approved = resolve(
        app.account_service,
        app.database,
        identity("approved", email="approved@example.com"),
    ).user
    rejected = resolve(
        app.account_service,
        app.database,
        identity("rejected", email="rejected@example.com"),
    ).user
    managed = insert_user(app.database, app.clock, "managed")
    deleted = insert_user(app.database, app.clock, "deleted")
    cookie, csrf = _session(app, owner)
    assert approved is not None and rejected is not None

    paths = [
        f"/admin/requests/{approved.id}/approve",
        f"/admin/requests/{rejected.id}/reject",
        f"/admin/users/{managed.id}/suspend",
        f"/admin/users/{managed.id}/reactivate",
    ]
    for path in paths:
        assert _post(client, path, cookie, csrf).status_code == 303
    assert _post(
        client,
        f"/admin/users/{managed.id}/quota",
        cookie,
        csrf,
        quota_gib="3",
    ).status_code == 303
    assert _post(
        client,
        f"/admin/users/{managed.id}/role",
        cookie,
        csrf,
        role="admin",
    ).status_code == 303
    assert _post(
        client,
        f"/admin/users/{managed.id}/role",
        cookie,
        csrf,
        role="member",
    ).status_code == 303
    assert _post(
        client,
        f"/admin/users/{deleted.id}/delete",
        cookie,
        csrf,
    ).status_code == 303

    created = _post(client, "/admin/invites", cookie, csrf)
    assert created.status_code == 303
    invite_id = app.account_service.list_invites()[0].id
    assert _post(
        client,
        f"/admin/invites/{invite_id}/revoke",
        cookie,
        csrf,
    ).status_code == 303

    device_user = insert_user(app.database, app.clock, "device-user")
    exchange(
        app.session_service,
        issue_code(app.session_service, device_user),
    )
    assert _post(
        client,
        f"/admin/users/{device_user.id}/sign-out-everywhere",
        cookie,
        csrf,
    ).status_code == 303

    revocation = next(
        event
        for event in app.audit_log.page(before_seq=None)
        if event.action == "device.revoked" and event.target_id == device_user.id
    )
    assert revocation.actor_user_id == owner.id
    assert revocation.target_type == "user"
    assert revocation.details == {"reason": "signed_out_by_admin", "count": 1}

    audit = client.get("/admin/audit", headers=_headers(cookie))
    for action in {
        "enrolment.approved",
        "enrolment.rejected",
        "user.suspended",
        "user.reactivated",
        "user.deleted",
        "user.role_changed",
        "user.quota_changed",
        "invite.created",
        "invite.revoked",
        "device.revoked",
    }:
        assert action in audit.text

