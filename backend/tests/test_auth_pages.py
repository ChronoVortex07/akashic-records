from __future__ import annotations

import base64
import asyncio
import hashlib
import html
import json
import logging
import re
import threading
import time
from contextlib import ExitStack
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient
from fastapi import Depends

from knowledge_api.app import create_app
from knowledge_api.accounts.mailer import BackgroundMailer
from knowledge_api.accounts.models import UserStatus
from knowledge_api.clock import format_utc
from knowledge_api.credentials import hash_credential, keyed_hash
from knowledge_api.guards import public
from tests.fake_oidc import FakeOidcProvider
from tests.test_accounts import insert_user

FLOW = "__Host-kapi_flow"
DONE = "__Host-kapi_done"
SESSION = "__Host-kapi_session"
VERIFIER = "v" * 43
STATE = "s" * 32
CSP = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
EXPIRED = "This sign-in link has expired or was already used. Start again from Obsidian."


@pytest.fixture
def site(settings, database, clock, mailer, tmp_path):
    with ExitStack() as stack:
        def make(**overrides):
            fake = FakeOidcProvider(clock)
            secret = tmp_path / "oidc-secret"
            secret.write_text(fake.client_secret)
            providers = tmp_path / "providers.json"
            providers.write_text(json.dumps([
                {"name": name, "display_name": display, "issuer": fake.issuer,
                 "client_id": fake.client_id, "client_secret_file": str(secret),
                 "trusted_for_linking": name == "company"}
                for name, display in [("company", '<img src=x onerror="alert(1)">'),
                                      ("other", "Other provider")]
            ]))
            values = dict(join_mode="open", public_url="https://testserver",
                          oidc_providers_file=providers)
            values.update(overrides)
            http = stack.enter_context(fake.client())
            app = create_app(replace(settings, **values), clock=clock, mailer=mailer, oidc_http=http)
            client = stack.enter_context(TestClient(app, base_url="https://testserver",
                                                   raise_server_exceptions=False))
            return app, client, fake
        yield make


def start(browser, *, headers=None, **overrides):
    params = dict(client="obsidian", code_challenge=base64.urlsafe_b64encode(
        hashlib.sha256(VERIFIER.encode()).digest()).decode().rstrip("="),
        state=STATE, device_name="My phone", platform="android")
    params.update(overrides)
    return browser.get(
        "/auth/start",
        params=params,
        headers=headers,
        follow_redirects=False,
    )


def obtain_flow_cookie(client, precondition):
    for _ in range(5):
        response = precondition()
        if FLOW in client.cookies:
            return response
    pytest.fail(
        f"{FLOW} cookie was not set after 5 precondition requests; "
        f"last response status was {response.status_code}"
    )


def csrf(client):
    return keyed_hash(b"s" * 32, "csrf:" + client.cookies[FLOW])


def email_sign_in(client, mailer, email="alex@example.com"):
    sent = client.post("/auth/email", data={"email": email, "csrf": csrf(client)},
                       follow_redirects=False)
    assert sent.status_code == 303 and sent.headers["location"] == "/auth/email"
    code = re.search(r"\b[0-9]{6}\b", mailer.messages[-1].body).group()
    return client.post("/auth/email/verify", data={"code": code, "csrf": csrf(client)},
                       follow_redirects=False)


def assert_html(response, status=200):
    assert response.status_code == status
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["content-security-policy"] == CSP
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.text.count("<h1>") == 1
    assert "<script" not in response.text and "<style" not in response.text
    assert " style=" not in response.text


def assert_cookie(response, name, max_age=None):
    value = next(c for c in response.headers.get_list("set-cookie") if c.startswith(name + "="))
    for attribute in ["HttpOnly", "Secure", "SameSite=lax", "Path=/"]:
        assert attribute in value
    assert "Domain=" not in value
    if max_age is None:
        assert "Max-Age=" not in value
    else:
        assert f"Max-Age={max_age}" in value


def response_cookie(response, name):
    header = next(c for c in response.headers.get_list("set-cookie") if c.startswith(name + "="))
    parts = [part.strip() for part in header.split(";")]
    value = parts[0].split("=", 1)[1]
    max_age = int(next(part.split("=", 1)[1] for part in parts if part.lower().startswith("max-age=")))
    return value, max_age


def cookie_header_at(response, elapsed):
    values = []
    for name in (FLOW, DONE):
        value, max_age = response_cookie(response, name)
        if elapsed < max_age:
            values.append(f"{name}={value}")
    return "; ".join(values)


def auth_code(client):
    done = client.get("/auth/done")
    assert_html(done)
    link = html.unescape(re.search(r'href="(obsidian://[^"]+)"', done.text).group(1))
    query = parse_qs(urlsplit(link).query)
    assert query["state"] == [STATE]
    return query["code"][0]


def no_sessions(app):
    with app.database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM web_sessions").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM device_sessions").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM auth_flows WHERE auth_code_hash IS NOT NULL").fetchone()[0] == 0


def test_email_verify_redirects_to_done_page_not_obsidian(site, mailer):
    app, client, _ = site()
    response = start(client)
    assert_html(response)
    assert_cookie(response, FLOW, 900)
    assert f'name="csrf" value="{csrf(client)}"' in response.text
    response = email_sign_in(client, mailer, " Alex@Example.COM ")
    assert response.status_code == 303 and response.headers["location"] == "/auth/done"
    assert_cookie(response, FLOW, 300)
    assert_cookie(response, DONE, 300)
    done = client.get("/auth/done")
    assert_html(done)
    assert 'http-equiv="refresh"' in done.text
    assert "Only enter this code in Obsidian on your own device. Never share it with anyone." in done.text
    assert "My phone" in done.text and "android" in done.text
    assert re.search(r"[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}", done.text)
    assert "&amp;state=" in done.text
    assert mailer.messages[-1].to == "alex@example.com"
    with app.database.connect() as conn:
        row = conn.execute("SELECT auth_code_hash FROM auth_flows").fetchone()
        assert row[0] == hash_credential(client.cookies[DONE])


def test_done_code_exchanges_for_tokens_with_verifier(site, mailer):
    app, client, _ = site()
    start(client)
    email_sign_in(client, mailer)
    assert not any(e.action == "auth.sign_in" for e in app.audit_log.page(before_seq=None))
    code = auth_code(client)
    response = client.post("/v2/auth/token", json={"grant_type": "authorization_code", "code": code,
        "code_verifier": VERIFIER, "device_name": "My phone", "platform": "android"})
    assert response.status_code == 200
    assert response.json()["access_token"].startswith("kat_")
    assert EXPIRED in client.get("/auth/done").text
    events = app.audit_log.page(before_seq=None)
    sign_ins = [e for e in events if e.action == "auth.sign_in" and e.details.get("client") == "obsidian"]
    assert len(sign_ins) == 1


@pytest.mark.parametrize("failure", ["no_flow", "foreign_flow", "no_code", "wrong_code", "expired", "unfinished", "web"])
def test_done_requires_matching_live_unexchanged_completed_obsidian_flow(site, mailer, clock, failure):
    app, client, _ = site()
    start(client)
    email_sign_in(client, mailer)
    if failure == "no_flow":
        client.cookies.delete(FLOW)
    elif failure == "no_code":
        client.cookies.delete(DONE)
    elif failure == "wrong_code":
        client.cookies.set(DONE, "0123456789", domain="testserver.local", path="/")
    elif failure == "expired":
        clock.advance(300)
    elif failure in {"foreign_flow", "unfinished"}:
        cookie = client.cookies[DONE]
        start(client)
        client.cookies.set(DONE, cookie, domain="testserver.local", path="/")
    elif failure == "web":
        with app.database.connect() as conn:
            conn.execute("UPDATE auth_flows SET client = 'web'")
    done = client.get("/auth/done")
    assert_html(done)
    assert EXPIRED in done.text and "obsidian://" not in done.text


@pytest.mark.parametrize("endpoint", ["/auth/email", "/auth/email/verify"])
@pytest.mark.parametrize("token", [None, "wrong", "é", "other_flow"])
def test_form_without_flow_csrf_is_rejected(site, mailer, endpoint, token):
    app, client, _ = site()
    start(client)
    if token == "other_flow":
        token = csrf(client)
        start(client)
    data = {"email": "alex@example.com", "code": "123456"}
    if token is not None:
        data["csrf"] = token
    response = client.post(endpoint, data=data)
    assert_html(response, 403)
    assert not mailer.messages
    no_sessions(app)


@pytest.mark.parametrize("body,content_type,status", [
    ('{"email":"sentinel"}', "application/json", 415),
    ("csrf=x&csrf=y", "application/x-www-form-urlencoded", 400),
    ("&".join(f"f{i}=sentinel" for i in range(21)), "application/x-www-form-urlencoded", 400),
    ("email=%FF", "application/x-www-form-urlencoded", 400),
    ("email=%QZ", "application/x-www-form-urlencoded", 400),
])
def test_read_form_rejects_ambiguous_or_invalid_input(site, body, content_type, status):
    _, client, _ = site()
    start(client)
    response = client.post("/auth/email", content=body, headers={"Content-Type": content_type})
    assert_html(response, status)
    assert "sentinel" not in response.text


@pytest.mark.parametrize("mode,path,reason", [("approval", "/auth/waiting", "pending"),
                                             ("invite", "/auth/invite-required", "invite_required")])
def test_join_policy_denies_sessions_and_audits_outcome(site, mailer, mode, path, reason):
    app, client, _ = site(join_mode=mode)
    start(client)
    response = email_sign_in(client, mailer)
    assert response.status_code == 303 and response.headers["location"] == path
    assert_html(client.get(path))
    no_sessions(app)
    event = next(e for e in app.audit_log.page(before_seq=None) if e.action == "auth.sign_in_denied")
    assert event.details == {"reason": reason, "client": "obsidian"}


def test_web_success_sets_cookie_clears_flow_and_audits(site, mailer):
    app, client, _ = site()
    response = client.get("/auth/start?client=web")
    assert_html(response)
    response = email_sign_in(client, mailer)
    assert response.status_code == 303 and response.headers["location"] == "/account"
    assert_cookie(response, SESSION)
    assert FLOW not in client.cookies and DONE not in client.cookies
    assert app.session_service.get_web_session(client.cookies[SESSION]) is not None
    sign_ins = [e for e in app.audit_log.page(before_seq=None) if e.action == "auth.sign_in"]
    assert len(sign_ins) == 1 and sign_ins[0].details == {"client": "web"}


def oidc_start(client):
    response = client.get("/auth/oidc/company/start", follow_redirects=False)
    assert response.status_code == 302
    query = parse_qs(urlsplit(response.headers["location"]).query)
    assert query["redirect_uri"] == ["https://testserver/auth/oidc/company/callback"]
    assert query["code_challenge_method"] == ["S256"]
    return query


def test_oidc_callback_with_foreign_state_is_rejected(site):
    app, client, fake = site()
    start(client)
    oidc_start(client)
    with TestClient(app, base_url="https://testserver") as foreign:
        start(foreign)
        query = oidc_start(foreign)
    fake.claim_overrides["nonce"] = query["nonce"][0]
    response = client.get("/auth/oidc/company/callback", params={"state": query["state"][0], "code": "foreign-code"}, follow_redirects=False)
    assert_html(response, 400)
    assert fake.token_count == 0
    no_sessions(app)


@pytest.mark.parametrize("failure", ["no_cookie", "wrong_provider", "wrong_state", "unicode_state", "provider_error", "missing_code", "expired"])
def test_oidc_rejects_unbound_or_failed_callbacks(site, clock, failure):
    app, client, fake = site()
    start(client)
    query = oidc_start(client)
    params = {"state": query["state"][0], "code": "sentinel-code"}
    path = "/auth/oidc/company/callback"
    if failure == "no_cookie":
        client.cookies.delete(FLOW)
    elif failure == "wrong_provider":
        path = "/auth/oidc/other/callback"
    elif failure in {"wrong_state", "unicode_state"}:
        params["state"] = "é" if failure == "unicode_state" else "wrong"
    elif failure == "provider_error":
        params["error"] = "sentinel-provider-error"
    elif failure == "missing_code":
        del params["code"]
    else:
        clock.advance(900)
    response = client.get(path, params=params, follow_redirects=False)
    assert_html(response, 400)
    assert "sentinel" not in response.text
    assert fake.token_count == 0
    no_sessions(app)


def test_oidc_success_binds_nonce_pkce_and_cannot_replay(site):
    app, client, fake = site()
    start(client)
    query = oidc_start(client)
    fake.claim_overrides["nonce"] = query["nonce"][0]
    params = {"state": query["state"][0], "code": "provider-code"}
    response = client.get("/auth/oidc/company/callback", params=params, follow_redirects=False)
    assert response.status_code in (302, 303) and response.headers["location"] == "/auth/done"
    assert_cookie(response, DONE, 300)
    verifier = fake.token_form()["code_verifier"][0]
    assert base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=") == query["code_challenge"][0]
    assert fake.token_form()["redirect_uri"] == query["redirect_uri"]
    assert auth_code(client)
    assert_html(client.get("/auth/oidc/company/callback", params=params), 400)
    assert fake.token_count == 1


@pytest.mark.parametrize("params", [dict(code_challenge="sentinel"), dict(state="sentinel"),
    dict(device_name="sentinel\n"), dict(device_name="s" * 65), dict(platform="sentinel"),
    dict(client="sentinel"), dict(purpose="sentinel")])
def test_start_input_errors_are_generic_html(site, params):
    _, client, _ = site()
    # Interior control character is invalid even after whitespace trimming.
    if params.get("device_name") == "sentinel\n":
        params["device_name"] = "sentinel\nname"
    response = start(client, **params)
    assert_html(response, 400)
    assert "sentinel" not in response.text
    assert FLOW not in client.cookies


def test_sign_in_page_escapes_provider_display_name_and_done_metadata(site, mailer):
    _, client, _ = site()
    response = start(client, device_name='<img src=x onerror="alert(2)">')
    assert_html(response)
    assert "&lt;img" in response.text and "<img" not in response.text
    email_sign_in(client, mailer)
    done = client.get("/auth/done")
    assert_html(done)
    assert "&lt;img" in done.text and "<img" not in done.text


def test_email_client_limit_is_indistinguishable_and_uses_configured_header(site, mailer, clock):
    _, client, _ = site(client_ip_header="x-client-ip")
    start(client)
    responses = [client.post("/auth/email", data={"email": f"alex{i}@example.com", "csrf": csrf(client)},
                            headers={"x-client-ip": " client-one "}, follow_redirects=False)
                 for i in range(11)]
    assert len(mailer.messages) == 10
    for response in responses:
        assert (response.status_code, response.content, dict(response.headers)) == (
            responses[0].status_code, responses[0].content,
            {**dict(responses[0].headers), "x-request-id": response.headers["x-request-id"]})
    client.post("/auth/email", data={"email": "next@example.com", "csrf": csrf(client)}, headers={"x-client-ip": "client-two"})
    assert len(mailer.messages) == 11
    clock.advance(900)
    start(client)
    client.post("/auth/email", data={"email": "after@example.com", "csrf": csrf(client)}, headers={"x-client-ip": "client-one"})
    assert len(mailer.messages) == 12


def test_auth_start_limit_is_per_client_and_precedes_database_writes(site):
    app, client, _ = site(client_ip_header="x-client-ip")
    headers = {"x-client-ip": "client-one"}
    for _ in range(30):
        assert start(client, headers=headers).status_code == 200

    with app.database.connect() as conn:
        before = "\n".join(conn.iterdump())
    limited = start(client, headers=headers)
    with app.database.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert_html(limited, 429)
    assert limited.headers["retry-after"] == "600"
    assert after == before
    assert start(client, headers={"x-client-ip": "client-two"}).status_code == 200


def test_email_verify_limit_precedes_database_writes(site, mailer):
    app, client, _ = site()
    start(client)
    client.post(
        "/auth/email",
        data={"email": "alex@example.com", "csrf": csrf(client)},
    )
    for _ in range(10):
        response = client.post(
            "/auth/email/verify",
            data={"code": "000000", "csrf": csrf(client)},
        )
        assert_html(response, 400)

    with app.database.connect() as conn:
        before = "\n".join(conn.iterdump())
    limited = client.post(
        "/auth/email/verify",
        data={"code": "000000", "csrf": csrf(client)},
    )
    with app.database.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert_html(limited, 429)
    assert limited.headers["retry-after"] == "600"
    assert after == before


def test_void_email_code_causes_no_more_database_writes(site, mailer):
    app, client, _ = site()
    start(client)
    client.post(
        "/auth/email",
        data={"email": "alex@example.com", "csrf": csrf(client)},
    )
    for _ in range(5):
        assert_html(client.post(
            "/auth/email/verify",
            data={"code": "000000", "csrf": csrf(client)},
        ), 400)

    with app.database.connect() as conn:
        before = "\n".join(conn.iterdump())
    assert_html(client.post(
        "/auth/email/verify",
        data={"code": "000000", "csrf": csrf(client)},
    ), 400)
    with app.database.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert after == before


def test_oidc_start_limit_precedes_database_writes(site):
    app, client, _ = site()
    start(client)
    for _ in range(30):
        assert client.get(
            "/auth/oidc/company/start",
            follow_redirects=False,
        ).status_code == 302

    with app.database.connect() as conn:
        before = "\n".join(conn.iterdump())
    limited = client.get("/auth/oidc/company/start", follow_redirects=False)
    with app.database.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert_html(limited, 429)
    assert limited.headers["retry-after"] == "600"
    assert after == before


def test_oidc_callback_limit_precedes_database_writes(site):
    app, client, _ = site()
    start(client)
    query = oidc_start(client)
    params = {"state": "wrong-state", "code": "provider-code"}
    for _ in range(30):
        assert_html(client.get(
            "/auth/oidc/company/callback",
            params=params,
            follow_redirects=False,
        ), 400)

    with app.database.connect() as conn:
        before = "\n".join(conn.iterdump())
    limited = client.get(
        "/auth/oidc/company/callback",
        params=params,
        follow_redirects=False,
    )
    with app.database.connect() as conn:
        after = "\n".join(conn.iterdump())

    assert_html(limited, 429)
    assert limited.headers["retry-after"] == "600"
    assert after == before
    assert query["state"]


def test_auth_start_cleanup_is_bounded_clock_driven_and_preserves_live_codes(
    site, clock
):
    app, client, _ = site()
    cutoff = clock.now() - timedelta(seconds=3600)
    stale = format_utc(cutoff - timedelta(seconds=1))
    boundary = format_utc(cutoff)
    future = format_utc(clock.now() + timedelta(seconds=60))
    created = format_utc(clock.now() - timedelta(days=1))
    with app.database.connect() as conn:
        conn.executemany(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at)
               VALUES (?, 'web', 'sign_in', ?, ?)""",
            [(f"stale-{number:03d}", created, stale) for number in range(501)],
        )
        conn.execute(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at)
               VALUES ('expires-boundary', 'web', 'sign_in', ?, ?)""",
            (created, boundary),
        )
        conn.execute(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at,
                auth_code_hash, auth_code_expires_at)
               VALUES ('code-boundary', 'web', 'sign_in', ?, ?, 'boundary-hash', ?)""",
            (created, stale, boundary),
        )
        conn.execute(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at,
                auth_code_hash, auth_code_expires_at)
               VALUES ('live-code', 'web', 'sign_in', ?, ?, 'live-hash', ?)""",
            (created, stale, future),
        )

    assert client.get("/auth/start?client=web").status_code == 200
    with app.database.connect() as conn:
        assert conn.execute(
            "SELECT count(*) FROM auth_flows WHERE id_hash LIKE 'stale-%'"
        ).fetchone()[0] == 1
        assert conn.execute(
            "SELECT count(*) FROM auth_flows WHERE id_hash IN "
            "('expires-boundary', 'code-boundary', 'live-code')"
        ).fetchone()[0] == 3
        conn.execute(
            """INSERT INTO auth_flows
               (id_hash, client, purpose, created_at, expires_at)
               VALUES ('late-stale', 'web', 'sign_in', ?, ?)""",
            (created, stale),
        )

    assert client.get("/auth/start?client=web").status_code == 200
    with app.database.connect() as conn:
        assert conn.execute(
            "SELECT count(*) FROM auth_flows WHERE id_hash = 'late-stale'"
        ).fetchone()[0] == 1

    clock.advance(300)
    assert client.get("/auth/start?client=web").status_code == 200
    with app.database.connect() as conn:
        assert conn.execute(
            "SELECT count(*) FROM auth_flows WHERE id_hash = 'late-stale'"
        ).fetchone()[0] == 0
        assert conn.execute(
            "SELECT count(*) FROM auth_flows WHERE id_hash = 'live-code'"
        ).fetchone()[0] == 1


def test_invalid_email_rerenders_without_echo(site, mailer):
    _, client, _ = site()
    start(client)
    response = client.post("/auth/email", data={"email": "sentinel-invalid", "csrf": csrf(client)})
    assert_html(response, 400)
    assert 'name="email"' in response.text and "sentinel-invalid" not in response.text
    assert not mailer.messages


@pytest.mark.parametrize("path", ["/auth/done", "/auth/waiting", "/auth/suspended", "/auth/invite-required"])
def test_html_pages_carry_csp_and_no_store(site, path):
    _, client, _ = site()
    assert_html(client.get(path))


@pytest.mark.parametrize("path", ["/terms", "/privacy"])
def test_operator_text_is_escaped_paragraphs_or_html_404(site, tmp_path, path):
    text_file = tmp_path / "operator-text"
    text_file.write_text("First <script>alert(1)</script>\n\nSecond & last")
    _, client, _ = site(**{path[1:] + "_file": text_file})
    response = client.get(path)
    assert_html(response)
    assert "&lt;script&gt;" in response.text and "Second &amp; last" in response.text
    assert len(re.findall(r"<p(?:\s|>)", response.text)) >= 2


def test_missing_text_unknown_provider_and_unset_public_url_are_html(site):
    _, client, _ = site(public_url="")
    assert_html(client.get("/terms"), 404)
    assert_html(client.get("/privacy"), 404)
    start(client)
    assert_html(client.get("/auth/oidc/unknown/start"), 400)
    assert_html(client.get("/auth/oidc/company/start"), 400)


@pytest.mark.parametrize("path,method,status", [("/auth/missing", "get", 404),
    ("/auth/start", "post", 405), ("/auth/email", "get", 400)])
def test_html_route_errors_are_html(site, path, method, status):
    _, client, _ = site()
    assert_html(getattr(client, method)(path), status)


def test_body_limit_error_is_html_and_json_api_stays_json(site):
    _, client, _ = site()
    assert_html(client.post("/auth/email", content="x" * 1025), 413)
    response = client.post("/v2/auth/token", content="x" * 1025)
    assert response.status_code == 413 and response.headers["content-type"] == "application/json"


def test_static_serves_only_stylesheet(site):
    _, client, _ = site()
    response = client.get("/static/style.css")
    assert response.status_code == 200 and "prefers-color-scheme" in response.text
    assert client.get("/static/sign_in.html").status_code == 404


def test_link_requires_current_session_and_binds_user(site, mailer):
    app, client, _ = site()
    response = client.get("/auth/start?purpose=link", follow_redirects=False)
    assert response.status_code == 303 and response.headers["location"] == "/auth/start?client=web"
    client.get("/auth/start?client=web")
    email_sign_in(client, mailer)
    session = app.session_service.get_web_session(client.cookies[SESSION])
    response = client.get("/auth/start?purpose=link")
    assert_html(response)
    flow = app.session_service.get_flow(client.cookies[FLOW])
    assert flow.purpose == "link" and flow.link_user_id == session.user_id
    response = email_sign_in(client, mailer, "second@example.com")
    assert response.status_code == 303 and response.headers["location"] == "/account"
    with app.database.connect() as conn:
        assert conn.execute("SELECT user_id FROM identities WHERE subject = 'second@example.com'").fetchone()[0] == session.user_id


def test_link_keeps_existing_browser_session_and_logout_revokes_it(site, mailer):
    app, client, _ = site()
    client.get("/auth/start?client=web")
    email_sign_in(client, mailer, "first@example.com")
    original_cookie = client.cookies[SESSION]
    original_session = app.session_service.get_web_session(original_cookie)
    assert original_session is not None

    client.get("/auth/start?purpose=link")
    linked = email_sign_in(client, mailer, "second@example.com")

    assert linked.status_code == 303 and linked.headers["location"] == "/account"
    assert not any(
        value.startswith(SESSION + "=")
        for value in linked.headers.get_list("set-cookie")
    )
    assert client.cookies[SESSION] == original_cookie
    assert app.session_service.get_web_session(original_cookie) is not None
    from knowledge_api.web.security import csrf_token
    signed_out = client.post(
        "/account/sign-out",
        data={"csrf": csrf_token(original_session)},
        follow_redirects=False,
    )
    assert signed_out.status_code == 303
    assert app.session_service.get_web_session(original_cookie) is None
    with app.database.connect() as conn:
        assert conn.execute(
            """SELECT count(*) FROM web_sessions
               WHERE user_id = ? AND revoked_at IS NULL""",
            (original_session.user_id,),
        ).fetchone()[0] == 0


def test_flow_and_web_csrf_helpers_are_bound_and_constant_time_safe(site):
    from knowledge_api.web.security import csrf_token, check_csrf
    app, _, _ = site()
    owner = app.account_service.create_owner("owner@example.com", "Owner")
    cookie, _ = app.session_service.start_web_session(owner.id)
    session = app.session_service.get_web_session(cookie)
    token = csrf_token(session)
    assert token != session.csrf_secret and len(token) == 64
    assert check_csrf(session, {"csrf": token})
    for value in ["", "é", "wrong"]:
        assert not check_csrf(session, {"csrf": value})
    assert not check_csrf(session, {})


def test_no_credentials_in_application_logs(site, mailer, caplog):
    _, client, _ = site()
    with caplog.at_level(logging.INFO, logger="knowledge_api"):
        start(client)
        flow = client.cookies[FLOW]
        email_sign_in(client, mailer)
        code = auth_code(client)
    records = [r for r in caplog.records if r.name.startswith("knowledge_api")]
    logged = repr([r.__dict__ for r in records])
    assert flow not in logged and code not in logged and "alex@example.com" not in logged


def test_invite_allows_join_and_is_single_use(site, mailer):
    app, client, _ = site(join_mode="invite")
    owner = app.account_service.create_owner("owner@example.com", "Owner")
    _, invite = app.account_service.create_invite(owner)
    start(client, invite=invite)
    assert email_sign_in(client, mailer).headers["location"] == "/auth/done"
    assert auth_code(client)
    start(client, invite=invite)
    assert email_sign_in(client, mailer, "second@example.com").headers["location"] == "/auth/invite-required"


def test_suspended_user_is_denied_and_audited(site, mailer):
    app, client, _ = site()
    owner = app.account_service.create_owner("owner@example.com", "Owner")
    client.get("/auth/start?client=web")
    email_sign_in(client, mailer)
    user_id = app.session_service.get_web_session(client.cookies[SESSION]).user_id
    app.account_service.suspend(owner, user_id)
    start(client)
    response = email_sign_in(client, mailer)
    assert response.status_code == 303 and response.headers["location"] == "/auth/suspended"
    assert_html(client.get("/auth/suspended"))
    assert DONE not in client.cookies
    event = app.audit_log.page(before_seq=None)[0]
    assert event.action == "auth.sign_in_denied"
    assert event.details == {"reason": "suspended", "client": "obsidian"}


@pytest.mark.parametrize("join_mode", ["open", "approval", "invite"])
@pytest.mark.parametrize("method", ["email", "google"])
def test_unknown_trusted_identity_cannot_bypass_suspension(
    site, mailer, clock, join_mode, method
):
    app, client, fake = site(join_mode=join_mode)
    suspended = insert_user(
        app.database,
        clock,
        "suspended-user",
        email="alex@example.com",
        status=UserStatus.SUSPENDED,
    )
    start(client)
    if method == "email":
        response = email_sign_in(client, mailer, " Alex@Example.COM ")
    else:
        query = oidc_start(client)
        fake.claim_overrides.update({
            "nonce": query["nonce"][0],
            "email": " Alex@Example.COM ",
            "email_verified": True,
        })
        response = client.get(
            "/auth/oidc/company/callback",
            params={"state": query["state"][0], "code": "provider-code"},
            follow_redirects=False,
        )

    assert response.status_code == 303
    assert response.headers["location"] == "/auth/suspended"
    no_sessions(app)
    with app.database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM users").fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM identities").fetchone()[0] == 0
    event = app.audit_log.page(before_seq=None)[0]
    assert event.action == "auth.sign_in_denied"
    assert event.actor_user_id == suspended.id
    assert event.target_type == "user" and event.target_id == suspended.id


@pytest.mark.parametrize("failure", ["conflict", "revoked", "different_user"])
def test_link_cannot_attach_to_another_or_signed_out_user(site, mailer, failure):
    app, client, _ = site()
    client.get("/auth/start?client=web")
    email_sign_in(client, mailer, "first@example.com")
    original = client.cookies[SESSION]
    first = app.session_service.get_web_session(original)
    client.get("/auth/start?client=web")
    email_sign_in(client, mailer, "second@example.com")
    second = client.cookies[SESSION]
    client.cookies.set(SESSION, original, domain="testserver.local", path="/")
    assert_html(client.get("/auth/start?purpose=link"))
    if failure == "revoked":
        app.session_service.end_web_session(original)
    elif failure == "different_user":
        client.cookies.set(SESSION, second, domain="testserver.local", path="/")
    response = email_sign_in(client, mailer, "second@example.com" if failure == "conflict" else "third@example.com")
    assert_html(response, 400)
    event = app.audit_log.page(before_seq=None)[0]
    assert event.action == "auth.sign_in_denied"
    assert event.details == {"reason": "link_conflict", "client": "web"}
    with app.database.connect() as conn:
        assert conn.execute("SELECT subject FROM identities WHERE user_id = ?", (first.user_id,)).fetchall()[0][0] == "first@example.com"
        assert conn.execute("SELECT count(*) FROM identities WHERE subject = 'third@example.com'").fetchone()[0] == 0


def test_done_uses_code_expiry_even_if_original_flow_has_expired(site, mailer, clock):
    app, client, _ = site()
    start(client)
    original_flow = client.cookies[FLOW]
    clock.advance(899)
    completion = email_sign_in(client, mailer)

    with app.database.connect() as conn:
        expires_at = conn.execute("SELECT auth_code_expires_at FROM auth_flows").fetchone()[0]
    remaining = int((datetime.fromisoformat(expires_at) - clock.now()).total_seconds())
    flow_value, flow_max_age = response_cookie(completion, FLOW)
    _, done_max_age = response_cookie(completion, DONE)
    assert flow_value == original_flow
    assert remaining <= flow_max_age <= 300
    assert remaining <= done_max_age <= 300

    client.cookies.clear()
    clock.advance(201)
    done = client.get("/auth/done", headers={"Cookie": cookie_header_at(completion, 201)})
    assert_html(done)
    assert "obsidian://akashic-records-auth?code=" in done.text
    assert EXPIRED not in done.text

    clock.advance(101)
    expired = client.get("/auth/done", headers={"Cookie": cookie_header_at(completion, 302)})
    assert_html(expired)
    assert EXPIRED in expired.text and "obsidian://" not in expired.text


@pytest.mark.parametrize("failure", ["wrong", "expired", "sixth_attempt"])
def test_email_code_failures_do_not_issue_credentials(site, mailer, clock, failure):
    app, client, _ = site()
    start(client)
    client.post("/auth/email", data={"email": "alex@example.com", "csrf": csrf(client)})
    code = re.search(r"\b[0-9]{6}\b", mailer.messages[-1].body).group()
    if failure == "wrong":
        code = "not-a-code"
    elif failure == "expired":
        clock.advance(600)
    else:
        for _ in range(5):
            client.post("/auth/email/verify", data={"code": "wrong", "csrf": csrf(client)})
    response = client.post("/auth/email/verify", data={"code": code, "csrf": csrf(client)})
    assert_html(response, 400)
    assert code not in response.text
    no_sessions(app)
    assert app.audit_log.page(before_seq=None)[0].details == {"reason": "invalid_grant", "client": "obsidian"}


def test_email_requires_unexpired_flow_and_code_cannot_be_reused(site, mailer, clock):
    app, client, _ = site()
    start(client)
    token = csrf(client)
    cookie = client.cookies[FLOW]
    email_sign_in(client, mailer)
    code = re.search(r"\b[0-9]{6}\b", mailer.messages[-1].body).group()
    assert_html(client.post("/auth/email/verify", data={"code": code, "csrf": token}), 400)
    start(client)
    token = csrf(client)
    clock.advance(900)
    assert_html(client.post("/auth/email", data={"email": "next@example.com", "csrf": token}), 400)
    assert len(mailer.messages) == 1
    client.cookies.delete(FLOW)
    assert_html(client.post("/auth/email", data={"email": "next@example.com", "csrf": token}), 400)
    assert app.session_service.get_flow(cookie) is None


@pytest.mark.parametrize("mode,path", [("open", "/account"), ("approval", "/auth/waiting"),
                                      ("invite", "/auth/invite-required")])
def test_oidc_web_outcomes(site, mode, path):
    app, client, fake = site(join_mode=mode)
    client.get("/auth/start?client=web")
    query = oidc_start(client)
    fake.claim_overrides["nonce"] = query["nonce"][0]
    response = client.get("/auth/oidc/company/callback", params={"state": query["state"][0], "code": "oidc-code"}, follow_redirects=False)
    assert response.status_code == 303 and response.headers["location"] == path
    if mode == "open":
        assert_cookie(response, SESSION)
    else:
        no_sessions(app)


def test_oidc_token_validation_failure_is_generic_and_cannot_replay(site):
    app, client, fake = site()
    start(client)
    query = oidc_start(client)
    fake.claim_overrides["nonce"] = "wrong-nonce"
    params = {"state": query["state"][0], "code": "secret-provider-code"}
    assert_html(client.get("/auth/oidc/company/callback", params=params), 400)
    no_sessions(app)
    fake.claim_overrides["nonce"] = query["nonce"][0]
    assert_html(client.get("/auth/oidc/company/callback", params=params), 400)
    assert fake.token_count == 1


def test_unconfigured_forwarded_header_does_not_bypass_email_client_limit(site, mailer):
    _, client, _ = site()
    start(client)
    for i in range(11):
        response = client.post("/auth/email", data={"email": f"alex{i}@example.com", "csrf": csrf(client)},
            headers={"x-forwarded-for": f"client-{i}"}, follow_redirects=False)
        assert response.status_code == 303
    assert len(mailer.messages) == 10


def test_browser_form_body_limit_also_applies_to_streams(site):
    _, client, _ = site()
    def chunks():
        yield b"email="
        yield b"x" * 1025
    assert_html(client.post("/auth/email", content=chunks(), headers={
        "Content-Type": "application/x-www-form-urlencoded"}), 413)


def test_slow_mail_delivery_runs_after_the_request_deadline(
    settings, database, clock
):
    delivered = threading.Event()

    class SlowMailer:
        def __init__(self) -> None:
            self.messages = []

        def send(self, to: str, subject: str, body: str) -> None:
            time.sleep(0.35)
            self.messages.append((to, subject, body))
            delivered.set()

    slow = SlowMailer()
    queued = BackgroundMailer(slow)
    app = create_app(
        replace(
            settings,
            join_mode="open",
            public_url="https://testserver",
            request_timeout_s=0.1,
        ),
        clock=clock,
        mailer=queued,
    )
    with TestClient(
        app,
        base_url="https://testserver",
        raise_server_exceptions=False,
    ) as browser:
        obtain_flow_cookie(browser, lambda: browser.get("/auth/start?client=web"))
        started = time.monotonic()
        response = browser.post(
            "/auth/email",
            data={"email": "slow@example.com", "csrf": csrf(browser)},
            follow_redirects=False,
        )
        elapsed = time.monotonic() - started
        assert response.status_code == 303
        assert response.headers["location"] == "/auth/email"
        assert elapsed < 0.2
        assert delivered.wait(1)
        assert len(slow.messages) == 1
        assert queued.thread_count == 1
    assert queued.thread_count == 0


def test_mailer_shutdown_is_off_event_loop_bounded_and_drops_full_backlog(
    settings,
    clock,
    caplog,
):
    entered = threading.Event()
    release = threading.Event()

    class StuckMailer:
        def send(self, to: str, subject: str, body: str) -> None:
            entered.set()
            release.wait()

    class ObservedBackgroundMailer(BackgroundMailer):
        def __init__(self) -> None:
            super().__init__(StuckMailer(), capacity=2)
            self.start_caller: int | None = None
            self.stop_caller: int | None = None

        def start(self) -> None:
            self.start_caller = threading.get_ident()
            super().start()

        def stop(self) -> None:
            self.stop_caller = threading.get_ident()
            super().stop()

    queued = ObservedBackgroundMailer()
    app = create_app(
        replace(settings, public_url="https://testserver"),
        clock=clock,
        mailer=queued,
    )
    caplog.set_level(logging.ERROR, logger="knowledge_api.accounts.mailer")
    release_after_old_unbounded_stop = threading.Timer(2.5, release.set)
    release_after_old_unbounded_stop.daemon = True

    try:
        with TestClient(app, base_url="https://testserver"):
            queued.send("in-flight@example.com", "Private subject", "code 111111")
            assert entered.wait(1)
            queued.send("queued-one@example.com", "Private subject", "code 222222")
            queued.send("queued-two@example.com", "Private subject", "code 333333")
            release_after_old_unbounded_stop.start()
            shutdown_started = time.monotonic()

        elapsed = time.monotonic() - shutdown_started
        stop_caller = queued.stop_caller
        shutdown_logs = [
            record
            for record in caplog.records
            if "mailer shutdown" in record.getMessage()
        ]

        assert elapsed < 2.25
        assert stop_caller is not None and stop_caller != queued.start_caller
        assert len(shutdown_logs) == 1
        assert "2 queued messages dropped" in shutdown_logs[0].getMessage()
        assert "example.com" not in shutdown_logs[0].getMessage()
        assert "111111" not in shutdown_logs[0].getMessage()
        assert "222222" not in shutdown_logs[0].getMessage()
        assert "333333" not in shutdown_logs[0].getMessage()
    finally:
        release.set()
        release_after_old_unbounded_stop.cancel()
        queued.stop()


def test_slow_oidc_transport_exhausts_request_budget_without_late_credentials(site):
    app, client, fake = site(request_timeout_s=0.5)
    obtain_flow_cookie(client, lambda: start(client))
    query = oidc_start(client)
    fake.delays["/token"] = 1.0
    fake.claim_overrides["nonce"] = query["nonce"][0]

    response = client.get(
        "/auth/oidc/company/callback",
        params={"state": query["state"][0], "code": "provider-code"},
        follow_redirects=False,
    )
    time.sleep(1.1)

    assert_html(response, response.status_code)
    assert response.status_code in {400, 503}
    no_sessions(app)


def test_unexpected_errors_and_timeouts_are_html(site):
    app, client, _ = site(request_timeout_s=0.2)
    @app.fastapi.get("/auth/test-slow", dependencies=[Depends(public)])
    async def slow():
        await asyncio.sleep(5)
    @app.fastapi.get("/auth/test-error", dependencies=[Depends(public)])
    def boom():
        raise RuntimeError("internal-error")
    assert_html(client.get("/auth/test-slow"), 503)
    response = client.get("/auth/test-error")
    assert_html(response, 500)
    assert "internal-error" not in response.text
