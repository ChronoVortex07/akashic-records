from __future__ import annotations

from collections.abc import Iterable, Iterator
from dataclasses import replace
from typing import Any

import pytest
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, APIWebSocketRoute
from starlette.routing import Host, Mount, Route, Router, WebSocketRoute

from knowledge_api.app import build_fastapi
from knowledge_api.guards import (
    GUARDS,
    INTERNAL_GUARDS,
    device_session,
    internal_service,
    web_admin,
    web_owner,
)
from knowledge_api.tokens import TokenStore

V1_PATHS_GUARDED_BY_TOKEN = {"/v1/capabilities", "/v1/connection-test"}
DOCS_ROUTES = {"/docs", "/docs/oauth2-redirect", "/openapi.json"}
FILE_ROUTES = {
    ("GET", "/v2/storage"),
    ("POST", "/v2/vaults/{vault_id}/uploads"),
    ("PUT", "/v2/uploads/{upload_id}/pieces/{index}"),
    ("POST", "/v2/uploads/{upload_id}/commit"),
    ("DELETE", "/v2/uploads/{upload_id}"),
    ("DELETE", "/v2/upload-intents/{intent_id}"),
    ("GET", "/v2/files/{node_id}/content"),
    ("GET", "/v2/files/{node_id}/versions"),
    ("POST", "/v2/files/{node_id}/versions/{version_id}/restore"),
    ("PUT", "/v2/files/{node_id}/versions/{version_id}/thumbnail"),
    ("GET", "/v2/files/{node_id}/versions/{version_id}/thumbnail"),
    ("PUT", "/v2/files/{node_id}/thumbnails/{sha256}"),
    ("GET", "/v2/files/{node_id}/thumbnails/{sha256}"),
}
SHARING_ROUTES = {
    ("GET", "/v2/vaults"),
    ("GET", "/v2/vaults/{vault_id}/people"),
    ("POST", "/v2/vaults/{vault_id}/invitations"),
    ("DELETE", "/v2/vaults/{vault_id}/invitations/{invitation_id}"),
    ("PUT", "/v2/vaults/{vault_id}/people/{user_id}"),
    ("DELETE", "/v2/vaults/{vault_id}/people/{user_id}"),
    ("POST", "/v2/vaults/{vault_id}/leave"),
    ("GET", "/v2/invitations"),
    ("POST", "/v2/invitations/{id}/accept"),
    ("POST", "/v2/invitations/{id}/decline"),
}
ROOT_ROUTES = {
    ("POST", "/v2/roots/{root_id}/companions"),
    ("POST", "/v2/roots/{root_id}/split"),
    ("GET", "/v2/roots"),
    ("POST", "/v2/roots"),
    ("PATCH", "/v2/roots/{root_id}"),
    ("POST", "/v2/roots/{root_id}/trash"),
    ("POST", "/v2/roots/{root_id}/restore"),
    ("GET", "/v2/roots/trash"),
}
ACCOUNT_ROUTES = {
    ("GET", "/v2/placements"),
    ("PUT", "/v2/placements/{root_id}"),
    ("DELETE", "/v2/placements/{root_id}"),
    ("GET", "/v2/account/feed"),
}
FEED_WS_ROUTES = {
    "/v2/vaults/{vault_id}/feed/ws",
    "/v2/feed/ws",
}


def walk_dependants(dependant: Dependant) -> Iterator[Dependant]:
    yield dependant
    for child in dependant.dependencies:
        yield from walk_dependants(child)


def _nested_routes(route: Any) -> Iterable[Any] | None:
    if isinstance(route, (Host, Router)):
        return route.routes
    original_router = getattr(route, "original_router", None)
    if original_router is not None:
        return original_router.routes
    return None


def walk_routes(routes: Iterable[Any]) -> Iterator[APIRoute | APIWebSocketRoute]:
    """Flatten every router container while retaining typed FastAPI routes."""

    for route in routes:
        if isinstance(route, (APIRoute, APIWebSocketRoute)):
            yield route
            continue
        nested = _nested_routes(route)
        if nested is not None:
            yield from walk_routes(nested)


def assert_route_inventory(
    routes: Iterable[Any],
    *,
    expose_docs: bool,
    internal: bool = False,
) -> None:
    for route in routes:
        if isinstance(route, APIRoute):
            if route.path in V1_PATHS_GUARDED_BY_TOKEN:
                internal_guards = [
                    dependant.call
                    for dependant in walk_dependants(route.dependant)
                    if dependant.call in INTERNAL_GUARDS
                ]
                assert not internal_guards, (
                    f"{route.methods} {route.path} carries internal_service on the public app"
                )
                continue
            guards = [
                dependant.call
                for dependant in walk_dependants(route.dependant)
                if dependant.call in GUARDS + INTERNAL_GUARDS
            ]
            if internal:
                assert guards == [internal_service], (
                    f"{route.methods} {route.path} must have exactly internal_service; "
                    f"found {[getattr(guard, '__name__', repr(guard)) for guard in guards]}"
                )
            else:
                assert internal_service not in guards, (
                    f"{route.methods} {route.path} carries internal_service on the public app"
                )
                assert len(guards) == 1, (
                    f"{route.methods} {route.path} has {len(guards)} guards"
                )
            continue

        if isinstance(route, APIWebSocketRoute):
            guards = [
                dependant.call
                for dependant in walk_dependants(route.dependant)
                if dependant.call in GUARDS + INTERNAL_GUARDS
            ]
            assert not internal
            assert internal_service not in guards, (
                f"WebSocket {route.path} carries internal_service on the public app"
            )
            assert len(guards) == 1, (
                f"WebSocket {route.path} has {len(guards)} guards"
            )
            continue

        if isinstance(route, Mount):
            assert route.path == "/static", f"unsupported Mount {route.path}"
            assert not internal
            assert_route_inventory(route.routes, expose_docs=expose_docs)
            continue

        if isinstance(route, Route):
            assert expose_docs and route.path in DOCS_ROUTES, (
                f"unsupported Starlette Route {route.path}"
            )
            continue

        if isinstance(route, WebSocketRoute):
            raise AssertionError(f"unsupported Starlette WebSocketRoute {route.path}")

        nested = _nested_routes(route)
        if nested is not None:
            assert_route_inventory(
                nested,
                expose_docs=expose_docs,
                internal=internal,
            )
            if isinstance(route, Host):
                raise AssertionError(f"unsupported Host {route.host}")
            continue

        raise AssertionError(f"unsupported route type {type(route).__name__}")


def test_every_route_has_exactly_one_guard(app) -> None:
    assert_route_inventory(app.fastapi.routes, expose_docs=False)


def test_public_file_route_inventory_is_complete(app) -> None:
    found = {
        (method, route.path)
        for route in walk_routes(app.fastapi.routes)
        if isinstance(route, APIRoute)
        for method in route.methods
        if (method, route.path) in FILE_ROUTES
    }
    assert found == FILE_ROUTES


def test_sharing_route_inventory_is_complete_and_device_guarded(app) -> None:
    found = set()
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods:
            if (method, route.path) in SHARING_ROUTES:
                assert [d.call for d in walk_dependants(route.dependant) if d.call in GUARDS] == [device_session]
                found.add((method, route.path))
    assert found == SHARING_ROUTES


def test_root_route_inventory_is_complete_and_device_guarded(app) -> None:
    found = set()
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods:
            if (method, route.path) in ROOT_ROUTES:
                assert [
                    dependant.call
                    for dependant in walk_dependants(route.dependant)
                    if dependant.call in GUARDS
                ] == [device_session]
                found.add((method, route.path))
    assert found == ROOT_ROUTES


def test_account_route_inventory_is_complete_and_device_guarded(app) -> None:
    found = set()
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods:
            if (method, route.path) in ACCOUNT_ROUTES:
                assert [
                    dependant.call
                    for dependant in walk_dependants(route.dependant)
                    if dependant.call in GUARDS
                ] == [device_session]
                found.add((method, route.path))
    assert found == ACCOUNT_ROUTES


def test_feed_websocket_route_inventory_is_complete_and_guarded(app) -> None:
    found = set()
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIWebSocketRoute):
            continue
        if route.path in FEED_WS_ROUTES:
            guards = [
                dependant.call
                for dependant in walk_dependants(route.dependant)
                if dependant.call in GUARDS
            ]
            assert len(guards) == 1
            found.add(route.path)
    assert found == FEED_WS_ROUTES


def test_docs_routes_are_allowed_only_when_enabled(settings) -> None:
    configured = replace(settings, expose_docs=True)
    docs_app = build_fastapi(configured, TokenStore(configured.tokens_file))
    assert_route_inventory(docs_app.routes, expose_docs=True)
    with pytest.raises(AssertionError, match="unsupported Starlette Route"):
        assert_route_inventory(docs_app.routes, expose_docs=False)


def test_inventory_rejects_unguarded_starlette_route(app) -> None:
    async def endpoint(request):
        return None

    app.fastapi.routes.append(Route("/unguarded-starlette", endpoint))

    with pytest.raises(AssertionError, match="unsupported Starlette Route"):
        assert_route_inventory(app.fastapi.routes, expose_docs=False)


def test_inventory_rejects_unguarded_websocket_route(app) -> None:
    async def endpoint(websocket):
        return None

    app.fastapi.websocket("/unguarded-websocket")(endpoint)

    with pytest.raises(
        AssertionError,
        match=r"WebSocket /unguarded-websocket has 0 guards",
    ):
        assert_route_inventory(app.fastapi.routes, expose_docs=False)


def test_inventory_rejects_starlette_websocket_route(app) -> None:
    async def endpoint(websocket):
        return None

    app.fastapi.routes.append(
        WebSocketRoute("/starlette-websocket", endpoint)
    )

    with pytest.raises(
        AssertionError,
        match="unsupported Starlette WebSocketRoute",
    ):
        assert_route_inventory(app.fastapi.routes, expose_docs=False)


def test_every_admin_route_has_exactly_one_admin_guard(app) -> None:
    role_route_found = False
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIRoute):
            continue
        if route.path != "/admin" and not route.path.startswith("/admin/"):
            continue
        guards = [
            dependant.call
            for dependant in walk_dependants(route.dependant)
            if dependant.call in (web_admin, web_owner)
        ]
        assert len(guards) == 1, (
            f"{route.methods} {route.path} has {len(guards)} admin guards"
        )
        if route.path == "/admin/users/{id}/role" and route.methods == {"POST"}:
            assert guards == [web_owner]
            role_route_found = True
    assert role_route_found, "POST /admin/users/{id}/role is missing"


def test_auth_pages_are_present_and_public(app) -> None:
    expected = {
        ("GET", "/auth/start"), ("POST", "/auth/email"), ("GET", "/auth/email"),
        ("POST", "/auth/email/verify"), ("GET", "/auth/oidc/{name}/start"),
        ("GET", "/auth/oidc/{name}/callback"), ("GET", "/auth/done"),
        ("GET", "/auth/waiting"), ("GET", "/auth/suspended"),
        ("GET", "/auth/invite-required"), ("GET", "/terms"), ("GET", "/privacy"),
    }
    from knowledge_api.guards import public
    found = set()
    for route in walk_routes(app.fastapi.routes):
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods:
            if (method, route.path) in expected:
                assert [d.call for d in walk_dependants(route.dependant) if d.call in GUARDS] == [public]
                found.add((method, route.path))
    assert found == expected
