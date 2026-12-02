"""Browser email and OIDC sign-in, bound to a short-lived flow cookie."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
from pathlib import Path
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, Request
from starlette.exceptions import HTTPException
from starlette.responses import RedirectResponse, Response

from knowledge_api.accounts.email import normalize_email
from knowledge_api.accounts.models import VerifiedIdentity
from knowledge_api.accounts.oidc import OidcError
from knowledge_api.accounts.sessions import Flow, SessionError
from knowledge_api.client_key import client_key
from knowledge_api.config import Settings
from knowledge_api.credentials import format_user_code
from knowledge_api.guards import _web_context, public

from .forms import read_form
from .security import (
    DONE_COOKIE, FLOW_COOKIE, clear_cookie, error_page, flow_csrf_token,
    html_headers, page, set_done_cookie, set_flow_cookie, set_session_cookie,
)


def _redirect(path: str, status_code: int = 303) -> Response:
    return html_headers(RedirectResponse(path, status_code=status_code))


def _rate_limited() -> Response:
    response = error_page(429)
    response.headers["Retry-After"] = "600"
    return response


def _allow_route(request: Request, settings: Settings, name: str, limit: int) -> bool:
    key = client_key(request, settings)
    return request.app.state.rate_limiter.allow(f"{name}:{key}", limit, 600)


def _flow(request: Request) -> Flow:
    flow = request.app.state.session_service.get_flow(request.cookies.get(FLOW_COOKIE, ""))
    if flow is None:
        raise HTTPException(400)
    return flow


def _form_flow(request: Request, form: dict[str, str]) -> Flow:
    flow = _flow(request)
    expected = flow_csrf_token(request.app.state.secret_key, request.cookies[FLOW_COOKIE])
    if not hmac.compare_digest(expected.encode("utf-8"), form.get("csrf", "").encode("utf-8")):
        raise HTTPException(403)
    return flow


def _sign_in_page(request: Request, cookie: str, *, invalid_email: bool = False) -> Response:
    return page("sign_in.html", status_code=400 if invalid_email else 200,
                providers=request.app.state.oidc_registry.names(),
                csrf=flow_csrf_token(request.app.state.secret_key, cookie),
                invalid_email=invalid_email)


def _denied(request: Request, flow: Flow, reason: str, user_id: str | None = None) -> None:
    with request.app.state.database.connect() as conn:
        request.app.state.audit_log.record(
            conn, action="auth.sign_in_denied", actor_user_id=user_id,
            target_type="user" if user_id is not None else None,
            target_id=user_id,
            details={"reason": reason, "client": flow.client},
        )


def _finish(request: Request, flow: Flow, identity: VerifiedIdentity) -> Response:
    services = request.app.state
    # Linking remains authorized only while the same browser user is signed in.
    if flow.purpose == "link":
        context = _web_context(request)
        if context is None or context.user.id != flow.link_user_id:
            _denied(request, flow, "link_conflict")
            return error_page()
    with services.database.connect() as conn:
        outcome = services.account_service.resolve_sign_in(
            conn, identity, invite_id=flow.invite_id, link_user_id=flow.link_user_id,
            record_sign_in=False,
        )
    if outcome.kind != "active":
        _denied(request, flow, outcome.kind, outcome.user.id if outcome.user else None)
        destination = {"pending": "/auth/waiting", "suspended": "/auth/suspended",
                       "invite_required": "/auth/invite-required"}.get(outcome.kind)
        response = _redirect(destination) if destination else error_page()
        clear_cookie(response, FLOW_COOKIE)
        clear_cookie(response, DONE_COOKIE)
        return response

    assert outcome.user is not None
    try:
        code = services.session_service.complete_flow(flow, outcome.user)
        if flow.client == "web":
            response = _redirect("/account")
            clear_cookie(response, FLOW_COOKIE)
            clear_cookie(response, DONE_COOKIE)
            if flow.purpose == "link":
                return response
            cookie, _ = services.session_service.start_web_session(outcome.user.id)
            set_session_cookie(response, cookie)
            with services.database.connect() as conn:
                services.audit_log.record(
                    conn, action="auth.sign_in", actor_user_id=outcome.user.id,
                    details={"client": "web"},
                )
            return response
    except SessionError:
        _denied(request, flow, "invalid_grant")
        return error_page()

    assert code is not None
    response = _redirect("/auth/done")
    set_flow_cookie(response, request.cookies[FLOW_COOKIE], max_age=300)
    set_done_cookie(response, code)
    return response


def build_auth_router(settings: Settings) -> APIRouter:
    router = APIRouter(dependencies=[Depends(public)], include_in_schema=False)

    @router.get("/auth/start")
    def start(request: Request) -> Response:
        params = request.query_params
        if len(params.multi_items()) != len(params):
            return error_page()
        purpose = params.get("purpose", "sign_in")
        client = params.get("client", "web")
        if client not in {"obsidian", "web"} or purpose not in {"sign_in", "link"}:
            return error_page()
        if not _allow_route(request, settings, "auth-start", 30):
            return _rate_limited()
        link_user_id = None
        if purpose == "link":
            context = _web_context(request)
            if context is None:
                return _redirect("/auth/start?client=web")
            link_user_id = context.user.id
            client = "web"
        if client == "obsidian" and ("device_name" not in params or "platform" not in params):
            return error_page()
        invite_id = request.app.state.account_service.find_invite(params.get("invite", ""))
        try:
            request.app.state.session_service.cleanup_expired_flows()
            cookie = request.app.state.session_service.start_flow(
                client=client, purpose=purpose, code_challenge=params.get("code_challenge"),
                client_state=params.get("state"), device_name=params.get("device_name"),
                platform=params.get("platform"), link_user_id=link_user_id, invite_id=invite_id,
            )
        except ValueError:
            return error_page()
        response = _sign_in_page(request, cookie)
        set_flow_cookie(response, cookie)
        clear_cookie(response, DONE_COOKIE)
        return response

    @router.post("/auth/email")
    def email(request: Request, form: dict[str, str] = Depends(read_form)) -> Response:
        flow = _form_flow(request, form)
        address = normalize_email(form.get("email", ""))
        if address is None:
            return _sign_in_page(request, request.cookies[FLOW_COOKIE], invalid_email=True)
        if request.app.state.rate_limiter.allow(f"email-client:{client_key(request, settings)}", 10, 900):
            request.app.state.email_codes.request(flow, address)
        return _redirect("/auth/email")

    @router.get("/auth/email")
    def email_form(request: Request) -> Response:
        _flow(request)
        return page("email_code.html", csrf=flow_csrf_token(
            request.app.state.secret_key, request.cookies[FLOW_COOKIE]))

    @router.post("/auth/email/verify")
    def verify_email(request: Request, form: dict[str, str] = Depends(read_form)) -> Response:
        flow = _form_flow(request, form)
        if not _allow_route(request, settings, "email-verify", 10):
            return _rate_limited()
        identity, attempted = request.app.state.email_codes.verify_attempt(
            flow,
            form.get("code", ""),
        )
        if identity is None:
            if attempted:
                _denied(request, flow, "invalid_grant")
            return page("email_code.html", status_code=400, invalid_code=True,
                        csrf=flow_csrf_token(request.app.state.secret_key, request.cookies[FLOW_COOKIE]))
        return _finish(request, flow, identity)

    @router.get("/auth/oidc/{name}/start")
    def oidc_start(name: str, request: Request) -> Response:
        flow = _flow(request)
        if not _allow_route(request, settings, "oidc-start", 30):
            return _rate_limited()
        registry = request.app.state.oidc_registry
        provider = registry.get(name)
        if provider is None or not settings.public_url:
            return error_page()
        state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode("ascii").rstrip("=")
        try:
            url = registry.authorization_url(provider, state=state, nonce=nonce,
                code_challenge=challenge, redirect_uri=f"{settings.public_url}/auth/oidc/{name}/callback",
                deadline=getattr(request.state, "request_deadline", None))
            request.app.state.session_service.set_flow_oidc(
                flow, provider=name, state=state, nonce=nonce, verifier=verifier,
            )
        except (OidcError, SessionError):
            _denied(request, flow, "invalid_grant")
            return error_page()
        return _redirect(url, 302)

    @router.get("/auth/oidc/{name}/callback")
    def oidc_callback(name: str, request: Request) -> Response:
        flow = _flow(request)
        if not _allow_route(request, settings, "oidc-callback", 30):
            return _rate_limited()
        params = request.query_params
        registry = request.app.state.oidc_registry
        provider = registry.get(name)
        if (
            provider is None or not settings.public_url or "error" in params
            or len(params.multi_items()) != len(params)
            or not params.get("code") or not flow.oidc_state
            or flow.oidc_provider != name or not flow.oidc_nonce or not flow.oidc_verifier
            or not hmac.compare_digest(flow.oidc_state.encode("utf-8"), params.get("state", "").encode("utf-8"))
        ):
            _denied(request, flow, "invalid_grant")
            return error_page()
        if not request.app.state.session_service.consume_flow_oidc(flow):
            _denied(request, flow, "invalid_grant")
            return error_page()
        try:
            identity = registry.complete(provider, code=params["code"],
                code_verifier=flow.oidc_verifier, nonce=flow.oidc_nonce,
                redirect_uri=f"{settings.public_url}/auth/oidc/{name}/callback",
                deadline=getattr(request.state, "request_deadline", None))
        except OidcError:
            _denied(request, flow, "invalid_grant")
            return error_page()
        return _finish(request, flow, identity)

    @router.get("/auth/done")
    def done(request: Request) -> Response:
        code = request.cookies.get(DONE_COOKIE, "")
        flow = request.app.state.session_service.get_completed_obsidian_flow(
            request.cookies.get(FLOW_COOKIE, ""), code,
        )
        if flow is None:
            return page("done.html", flow=None)
        url = "obsidian://akashic-records-auth?" + urlencode({"code": code, "state": flow.client_state})
        return page("done.html", flow=flow, code=format_user_code(code), obsidian_url=url)

    @router.get("/auth/waiting")
    def waiting() -> Response:
        return page("waiting.html")

    @router.get("/auth/suspended")
    def suspended() -> Response:
        return page("suspended.html")

    @router.get("/auth/invite-required")
    def invite_required() -> Response:
        return page("invite_required.html")

    def operator_text(path: Path | None, title: str) -> Response:
        if path is None:
            return error_page(404)
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            return error_page(404)
        return page("text_page.html", title=title, paragraphs=re.split(r"\n\s*\n", text.strip()))

    @router.get("/terms")
    def terms() -> Response:
        return operator_text(settings.terms_file, "Terms")

    @router.get("/privacy")
    def privacy() -> Response:
        return operator_text(settings.privacy_file, "Privacy")

    return router
