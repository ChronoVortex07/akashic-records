from __future__ import annotations

from pycrdt import Doc, Text

from .conftest import CONTRACTS


def test_yjs_fixture_reads_with_pycrdt() -> None:
    doc = Doc()
    doc.apply_update((CONTRACTS / "sync" / "yjs-hello.bin").read_bytes())

    assert str(doc.get("content", type=Text)) == "hello"
