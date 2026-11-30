"""Plugin release channel: selection, verbatim bytes, allowlist, traversal, yanking, auth."""

from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from knowledge_api.app import create_app
from knowledge_api.config import Settings
from knowledge_api.releases import ReleaseStore
from knowledge_api.schemas import PluginsResponse

from .conftest import auth

PLUGIN = "learning-suite-core"
SIG = base64.b64encode(b"\x01" * 64).decode()


def publish(root: Path, n: int, *, version: str = "0.1.0", plugin: str = PLUGIN, files=None, **overrides) -> Path:
    """Write release number n; keyword overrides replace release.json fields (including seq)."""
    release_id = overrides.pop("release_id", f"{version}-b{n}")
    d = root / plugin / release_id
    d.mkdir(parents=True)
    files = files or {"manifest.json": b'{"id":"%s"}' % plugin.encode(), "main.js": b"module.exports=1;" + bytes([n]), "styles.css": b""}
    for name, data in files.items():
        (d / name).write_bytes(data)
    doc = {
        "format": 1,
        "plugin_id": plugin,
        "release_id": release_id,
        "version": version,
        "seq": n,
        "commit": "0" * 40,
        "min_app_version": "1.11.4",
        "created_at": "2026-11-30T09:00:00Z",
        "files": [{"name": n, "sha256": hashlib.sha256(b).hexdigest(), "size": len(b)} for n, b in files.items()],
    }
    doc.update(overrides)
    # Deliberately unusual whitespace: the server must pass these bytes through verbatim.
    (d / "release.json").write_text(json.dumps(doc, indent=3) + "\n\n")
    (d / "release.json.sig").write_text(SIG + "\n")
    return d


@pytest.fixture
def releases(tmp_path: Path) -> Path:
    return tmp_path / "releases"


@pytest.fixture
def rclient(tokens_file: Path, releases: Path):
    settings = Settings(tokens_file=tokens_file, releases_dir=releases)
    with TestClient(create_app(settings), raise_server_exceptions=False) as c:
        yield c


def test_no_releases_dir_lists_nothing(rclient: TestClient, token: str) -> None:
    resp = rclient.get("/v1/plugins", headers=auth(token))
    assert resp.status_code == 200 and resp.json() == {"plugins": []}


def test_current_is_highest_unyanked_seq_and_bytes_are_verbatim(rclient: TestClient, token: str, releases: Path) -> None:
    publish(releases, 1)
    d2 = publish(releases, 2)
    (publish(releases, 3) / "YANKED").write_text("bad build\n")
    resp = rclient.get("/v1/plugins", headers=auth(token))
    body = PluginsResponse.model_validate(resp.json())
    [entry] = body.plugins
    assert entry.id == PLUGIN
    assert entry.current.release_id == "0.1.0-b2" and entry.current.seq == 2
    assert entry.current.release_json == (d2 / "release.json").read_text()  # exact text, whitespace included
    assert entry.current.signature == SIG


@pytest.mark.parametrize(
    "breakage",
    [
        "no-sig",
        "bad-json",
        "wrong-plugin",
        "id-mismatch",
        "missing-main",
        "bad-name",
        "bool-seq",
        "bad-sig",
        "format-2",
    ],
)
def test_invalid_releases_are_skipped(rclient: TestClient, token: str, releases: Path, breakage: str) -> None:
    publish(releases, 1)
    if breakage == "no-sig":
        (publish(releases, 2) / "release.json.sig").unlink()
    elif breakage == "bad-json":
        (publish(releases, 2) / "release.json").write_text("{nope")
    elif breakage == "wrong-plugin":
        publish(releases, 2, plugin_id="someone-else")
    elif breakage == "id-mismatch":
        publish(releases, 2).rename(releases / PLUGIN / "0.1.0-b9")
    elif breakage == "missing-main":
        (publish(releases, 2) / "main.js").unlink()
    elif breakage == "bad-name":
        publish(releases, 2, files={"manifest.json": b"{}", "main.js": b"x", "data.json": b"{}"})
    elif breakage == "bool-seq":
        publish(releases, 2, seq=True)
    elif breakage == "bad-sig":
        (publish(releases, 2) / "release.json.sig").write_text("not base64 !!")
    elif breakage == "format-2":
        publish(releases, 2, format=2)
    [entry] = rclient.get("/v1/plugins", headers=auth(token)).json()["plugins"]
    assert entry["current"]["release_id"] == "0.1.0-b1"


def test_file_download_returns_exact_bytes(rclient: TestClient, token: str, releases: Path) -> None:
    d = publish(releases, 1)
    resp = rclient.get(f"/v1/plugins/{PLUGIN}/releases/0.1.0-b1/files/main.js", headers=auth(token))
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/octet-stream"
    assert resp.content == (d / "main.js").read_bytes()


@pytest.mark.parametrize(
    "path",
    [
        f"/v1/plugins/{PLUGIN}/releases/0.1.0-b1/files/release.json.sig",
        f"/v1/plugins/{PLUGIN}/releases/0.1.0-b1/files/data.json",
        f"/v1/plugins/{PLUGIN}/releases/0.1.0-b1/files/..%2F..%2Ftokens.json",
        f"/v1/plugins/{PLUGIN}/releases/..%2F..%2F/files/main.js",
        f"/v1/plugins/..%2F/releases/0.1.0-b1/files/main.js",
        f"/v1/plugins/{PLUGIN}/releases/0.1.0-b404/files/main.js",
        f"/v1/plugins/{PLUGIN}/releases/0.1.0-b2/files/main.js",  # yanked
        "/v1/plugins/Bad_Id/releases/0.1.0-b1/files/main.js",
    ],
)
def test_file_download_refuses_anything_else(rclient: TestClient, token: str, releases: Path, tokens_file: Path, path: str) -> None:
    publish(releases, 1)
    (publish(releases, 2) / "YANKED").write_text("")
    resp = rclient.get(path, headers=auth(token))
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "not_found"


def test_symlink_out_of_the_release_tree_is_refused(tmp_path: Path, releases: Path) -> None:
    d = publish(releases, 1)
    secret = tmp_path / "outside.txt"
    secret.write_text("outside")
    (d / "styles.css").unlink()
    (d / "styles.css").symlink_to(secret)
    assert ReleaseStore(releases).file_bytes(PLUGIN, "0.1.0-b1", "styles.css") is None
    assert ReleaseStore(releases).file_bytes(PLUGIN, "0.1.0-b1", "main.js") is not None


@pytest.mark.parametrize("path", ["/v1/plugins", f"/v1/plugins/{PLUGIN}/releases/0.1.0-b1/files/main.js"])
def test_release_endpoints_require_auth(rclient: TestClient, releases: Path, path: str) -> None:
    publish(releases, 1)
    resp = rclient.get(path)
    assert resp.status_code == 401 and resp.json()["error"]["code"] == "auth_missing"


def test_capabilities_advertise_plugin_updates(rclient: TestClient, token: str) -> None:
    caps = rclient.get("/v1/capabilities", headers=auth(token)).json()
    assert {"id": "plugin-updates", "version": 1} in caps["capabilities"]
    assert caps["api"]["revision"] == 1
