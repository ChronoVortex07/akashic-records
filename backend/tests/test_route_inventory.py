from __future__ import annotations

from collections.abc import Iterable, Iterator
from typing import Any

from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute
from starlette.routing import Mount

from knowledge_api.guards import GUARDS, web_admin, web_owner

V1_PATHS_GUARDED_BY_TOKEN = {"/v1/capabilities", "/v1/connection-test"}


def walk_dependants(dependant: Dependant) -> Iterator[Dependant]:
    yield dependant
    for child in dependant.dependencies:
        yield from walk_dependants(child)


def walk_routes(routes: Iterable[Any]) -> Iterator[APIRoute]:
    """Flatten FastAPI's deferred included-router wrappers."""

    for route in routes:
        if isinstance(route, APIRoute):
            yield route
            continue
        original_router = getattr(route, "original_router", None)
        if original_router is not None:
            yield from walk_routes(original_router.routes)


def test_every_route_has_exactly_one_guard(app) -> None:
    for route in walk_routes(app.fastapi.routes):
        if route.path in V1_PATHS_GUARDED_BY_TOKEN:
            continue
        guards = [d.call for d in walk_dependants(route.dependant) if d.call in GUARDS]
        assert len(guards) == 1, f"{route.methods} {route.path} has {len(guards)} guards"


def test_every_admin_route_has_exactly_one_admin_guard(app) -> None:
    role_route_found = False
    for route in walk_routes(app.fastapi.routes):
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


def test_static_is_the_only_allowed_mount(app) -> None:
    mounts = [route for route in app.fastapi.routes if isinstance(route, Mount)]
    assert len(mounts) == 1
    assert all(route.path == "/static" for route in mounts)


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
        for method in route.methods:
            if (method, route.path) in expected:
                assert [d.call for d in walk_dependants(route.dependant) if d.call in GUARDS] == [public]
                found.add((method, route.path))
    assert found == expected
