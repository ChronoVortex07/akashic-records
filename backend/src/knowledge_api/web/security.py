"""Shared HTML rendering, browser cookies, and form authenticity."""

import hmac
from pathlib import Path
from typing import Any

from jinja2 import Environment, FileSystemLoader, select_autoescape
from starlette.responses import HTMLResponse, Response

from knowledge_api.accounts.sessions import WebSession
from knowledge_api.credentials import keyed_hash
from knowledge_api.guards import WEB_SESSION_COOKIE

FLOW_COOKIE = "__Host-kapi_flow"
DONE_COOKIE = "__Host-kapi_done"
WEB_ROOT = Path(__file__).parent
_templates = Environment(
    loader=FileSystemLoader(WEB_ROOT / "templates"),
    autoescape=select_autoescape(enabled_extensions=("html",), default=True),
)
_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"


def html_headers(response: Response) -> Response:
    response.headers.update({
        "Content-Security-Policy": _CSP,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
    })
    return response


def page(template: str, *, status_code: int = 200, **context: Any) -> Response:
    return html_headers(HTMLResponse(_templates.get_template(template).render(**context),
                                     status_code=status_code))


def error_page(status_code: int = 400) -> Response:
    return page("error.html", status_code=status_code)


def is_html_path(path: str) -> bool:
    return path in {"/terms", "/privacy", "/auth", "/account", "/admin"} or path.startswith(
        ("/auth/", "/account/", "/admin/")
    )


def set_flow_cookie(response: Response, value: str, *, max_age: int = 900) -> None:
    response.set_cookie(FLOW_COOKIE, value, max_age=max_age, httponly=True,
                        secure=True, samesite="lax", path="/")


def set_session_cookie(response: Response, value: str) -> None:
    response.set_cookie(WEB_SESSION_COOKIE, value, httponly=True,
                        secure=True, samesite="lax", path="/")


def set_done_cookie(response: Response, value: str) -> None:
    response.set_cookie(DONE_COOKIE, value, max_age=300, httponly=True,
                        secure=True, samesite="lax", path="/")


def clear_cookie(response: Response, name: str) -> None:
    response.delete_cookie(name, httponly=True, secure=True, samesite="lax", path="/")


def csrf_token(session: WebSession) -> str:
    return keyed_hash(session.csrf_secret.encode("utf-8"), "csrf:" + session.hash)


def check_csrf(session: WebSession, form: dict[str, str]) -> bool:
    return hmac.compare_digest(csrf_token(session).encode("utf-8"),
                               form.get("csrf", "").encode("utf-8"))


def flow_csrf_token(secret_key: bytes, flow_cookie: str) -> str:
    return keyed_hash(secret_key, "csrf:" + flow_cookie)
