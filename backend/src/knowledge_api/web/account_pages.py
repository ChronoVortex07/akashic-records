"""Signed-in account profile, linked methods, and device controls."""

from __future__ import annotations

from decimal import Decimal

from fastapi import APIRouter, Depends, Request
from starlette.exceptions import HTTPException
from starlette.responses import RedirectResponse, Response

from knowledge_api.guards import WEB_SESSION_COOKIE, WebSessionContext, web_session

from .forms import read_form
from .security import check_csrf, clear_cookie, csrf_token, html_headers, page


def human_bytes(value: int) -> str:
    """Format a non-negative byte count compactly using binary units."""

    amount = Decimal(value)
    units = ("B", "KiB", "MiB", "GiB", "TiB", "PiB")
    unit = units[0]
    for candidate in units[1:]:
        if amount < 1024:
            break
        amount /= 1024
        unit = candidate
    if unit == "B":
        number = str(value)
    else:
        number = f"{amount:.2f}".rstrip("0").rstrip(".")
    return f"{number} {unit}"


def _redirect(path: str) -> Response:
    return html_headers(RedirectResponse(path, status_code=303))


def _check_csrf(context: WebSessionContext, form: dict[str, str]) -> None:
    if not check_csrf(context.session, form):
        raise HTTPException(403)


def build_account_router() -> APIRouter:
    router = APIRouter(include_in_schema=False)

    @router.get("/account")
    def account(
        request: Request,
        context: WebSessionContext = Depends(web_session),
    ) -> Response:
        services = request.app.state
        return page(
            "account.html",
            user=context.user,
            devices=services.session_service.list_devices(context.user.id),
            identities=services.account_service.list_identities(context.user.id),
            csrf=csrf_token(context.session),
            usage=f"{human_bytes(context.user.used_bytes)} of {human_bytes(context.user.quota_bytes)}",
        )

    @router.post("/account/devices/{id}/sign-out")
    def sign_out_device(
        id: str,
        request: Request,
        context: WebSessionContext = Depends(web_session),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        revoked = request.app.state.session_service.revoke_device(
            context.user.id,
            id,
            "revoked_by_user",
        )
        if not revoked:
            raise HTTPException(404)
        return _redirect("/account")

    @router.post("/account/sign-out")
    def sign_out(
        request: Request,
        context: WebSessionContext = Depends(web_session),
        form: dict[str, str] = Depends(read_form),
    ) -> Response:
        _check_csrf(context, form)
        request.app.state.session_service.end_web_session(
            request.cookies.get(WEB_SESSION_COOKIE, "")
        )
        response = _redirect("/auth/start?client=web")
        clear_cookie(response, WEB_SESSION_COOKIE)
        return response

    return router
