"""Server-rendered account administration pages."""

from __future__ import annotations

import json
import re
import threading
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Callable

from fastapi import APIRouter, Depends, Request
from starlette.exceptions import HTTPException
from starlette.responses import RedirectResponse, Response

from knowledge_api.accounts.models import InviteSummary, Role, User, UserStatus
from knowledge_api.accounts.service import AccountsError
from knowledge_api.config import Settings
from knowledge_api.guards import WebSessionContext, web_admin, web_owner

from .account_pages import human_bytes
from .forms import read_form
from .security import check_csrf, csrf_token, error_page, html_headers, page

_QUOTA_GIB = re.compile(r"[0-9]+(?:\.[0-9]{1,2})?")


class _InviteFlash:
    """A per-router, single-use plaintext flash with bounded lifetime."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._values: dict[str, tuple[str, datetime]] = {}

    def put(self, session_hash: str, link: str, now: datetime) -> None:
        with self._lock:
            self._values = {
                key: value for key, value in self._values.items() if value[1] > now
            }
            self._values[session_hash] = (link, now + timedelta(minutes=5))

    def pop(self, session_hash: str, now: datetime) -> str | None:
        with self._lock:
            value = self._values.pop(session_hash, None)
        if value is None or value[1] <= now:
            return None
        return value[0]


def _redirect(path: str) -> Response:
    return html_headers(RedirectResponse(path, status_code=303))


def _check_csrf(context: WebSessionContext, form: dict[str, str]) -> None:
    if not check_csrf(context.session, form):
        raise HTTPException(403)


def _account_error(exc: AccountsError) -> Response:
    return error_page({"forbidden": 403, "not_found": 404, "conflict": 409}[exc.code])


def _mutation(action: Callable[[], None], redirect: str) -> Response:
    try:
        action()
    except AccountsError as exc:
        return _account_error(exc)
    except ValueError:
        return error_page(400)
    return _redirect(redirect)


def _quota_bytes(raw: str) -> int:
    if _QUOTA_GIB.fullmatch(raw) is None:
        raise ValueError("invalid quota")
    try:
        value = Decimal(raw)
    except InvalidOperation as exc:
        raise ValueError("invalid quota") from exc
    if value > 1_000_000:
        raise ValueError("invalid quota")
    return int(value * 1024**3)


def _can_manage(actor: User, target: User) -> bool:
    if target.role is Role.OWNER:
        return False
    if actor.role is Role.OWNER:
        return True
    return actor.role is Role.ADMIN and target.role is Role.MEMBER


def _managed_target(request: Request, context: WebSessionContext, user_id: str) -> User:
    target = request.app.state.account_service.get_user(user_id)
    if target is None:
        raise AccountsError("not_found")
    if not _can_manage(context.user, target):
        raise AccountsError("forbidden")
    if target.status is UserStatus.DELETED:
        raise AccountsError("conflict")
    return target


def _invite_state(invite: InviteSummary, now: datetime) -> str:
    if invite.used_at is not None:
        return "used"
    if invite.revoked_at is not None:
        return "revoked"
    if datetime.fromisoformat(invite.expires_at) <= now:
        return "expired"
    return "active"


def build_admin_router(settings: Settings) -> APIRouter:
    router = APIRouter(include_in_schema=False)
    invite_flash = _InviteFlash()

    @router.get("/admin")
    def requests_page(
        request: Request,
        context: WebSessionContext = Depends(web_admin),
    ) -> Response:
        return page(
            "admin_requests.html",
            viewer=context.user,
            requests=request.app.state.account_service.list_pending_requests(),
            csrf=csrf_token(context.session),
        )

    @router.post("/admin/requests/{user_id}/approve")
    def approve(
        user_id: str,
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        return _mutation(
            lambda: request.app.state.account_service.approve(context.user, user_id),
            "/admin",
        )

    @router.post("/admin/requests/{user_id}/reject")
    def reject(
        user_id: str,
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        return _mutation(
            lambda: request.app.state.account_service.reject(context.user, user_id),
            "/admin",
        )

    @router.get("/admin/users")
    def users_page(
        request: Request,
        context: WebSessionContext = Depends(web_admin),
    ) -> Response:
        users = request.app.state.account_service.list_users()
        return page(
            "admin_users.html",
            viewer=context.user,
            users=users,
            csrf=csrf_token(context.session),
            human_bytes=human_bytes,
            can_manage=_can_manage,
        )

    def account_action(name: str, redirect: str = "/admin/users"):
        def endpoint(
            id: str,
            request: Request,
            context: WebSessionContext = Depends(web_admin),
            form: dict[str, str] = Depends(read_form),
        ) -> Response:
            _check_csrf(context, form)
            action = getattr(request.app.state.account_service, name)
            return _mutation(lambda: action(context.user, id), redirect)

        return endpoint

    router.add_api_route(
        "/admin/users/{id}/suspend",
        account_action("suspend"),
        methods=["POST"],
    )
    router.add_api_route(
        "/admin/users/{id}/reactivate",
        account_action("reactivate"),
        methods=["POST"],
    )
    router.add_api_route(
        "/admin/users/{id}/delete",
        account_action("delete"),
        methods=["POST"],
    )

    @router.post("/admin/users/{id}/quota")
    def quota(
        id: str,
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        try:
            value = _quota_bytes(form.get("quota_gib", form.get("quota", "")))
        except ValueError:
            return error_page(400)
        return _mutation(
            lambda: request.app.state.account_service.set_quota(context.user, id, value),
            "/admin/users",
        )

    @router.post("/admin/users/{id}/sign-out-everywhere")
    def sign_out_everywhere(
        id: str,
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)

        def revoke() -> None:
            target = _managed_target(request, context, id)
            request.app.state.session_service.revoke_all_devices(
                target.id,
                "revoked_by_admin",
            )

        return _mutation(revoke, "/admin/users")

    @router.post("/admin/users/{id}/role")
    def role(
        id: str,
        request: Request,
        context: WebSessionContext = Depends(web_owner),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        try:
            requested_role = Role(form.get("role", ""))
        except ValueError:
            return error_page(400)
        return _mutation(
            lambda: request.app.state.account_service.set_role(
                context.user,
                id,
                requested_role,
            ),
            "/admin/users",
        )

    @router.get("/admin/invites")
    def invites_page(
        request: Request,
        context: WebSessionContext = Depends(web_admin),
    ) -> Response:
        now = request.app.state.clock.now()
        return page(
            "admin_invites.html",
            viewer=context.user,
            invites=request.app.state.account_service.list_invites(),
            invite_link=invite_flash.pop(context.session.hash, now),
            invite_state=lambda invite: _invite_state(invite, now),
            csrf=csrf_token(context.session),
        )

    @router.post("/admin/invites")
    def create_invite(
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        try:
            _, code = request.app.state.account_service.create_invite(context.user)
        except AccountsError as exc:
            return _account_error(exc)
        link = f"{settings.public_url}/auth/start?client=web&invite={code}"
        invite_flash.put(context.session.hash, link, request.app.state.clock.now())
        return _redirect("/admin/invites")

    @router.post("/admin/invites/{id}/revoke")
    def revoke_invite(
        id: str,
        request: Request,
        context: WebSessionContext = Depends(web_admin),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        return _mutation(
            lambda: request.app.state.account_service.revoke_invite(context.user, id),
            "/admin/invites",
        )

    @router.get("/admin/audit")
    def audit_page(
        request: Request,
        before: int | None = None,
        context: WebSessionContext = Depends(web_admin),
    ) -> Response:
        events = request.app.state.audit_log.page(before_seq=before, limit=50)
        names = {
            user.id: user.display_name
            for user in request.app.state.account_service.list_users()
        }
        return page(
            "admin_audit.html",
            viewer=context.user,
            events=events,
            actor_names=names,
            details=lambda event: json.dumps(
                event.details,
                sort_keys=True,
                separators=(",", ":"),
            ),
            next_before=events[-1].seq if len(events) == 50 else None,
        )

    return router
