"""Shared SQL projection and decoder for synchronized node views."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, cast

from knowledge_api.config import PIECE_BYTES

from .models import FileContent, IncomingContent, MountView, NodeKind, NodeView, RootKind

NODE_COLUMNS = """
    n.id, n.parent_id, n.name, n.kind, n.revision,
    n.mount_root_id, mount_root.kind AS mount_kind,
    d.text_sha256,
    v.id AS content_version_id,
    v.sha256 AS content_sha256,
    v.size AS content_size,
    v.content_seq,
    (content_thumbnail.node_id IS NOT NULL) AS content_thumbnail,
    incoming_upload.sha256 AS incoming_sha256,
    incoming_upload.size AS incoming_size,
    incoming_upload.received_json AS incoming_received_json,
    incoming_device.name AS incoming_device_name,
    (incoming_thumbnail.node_id IS NOT NULL) AS incoming_thumbnail
"""

NODE_JOINS = """
    LEFT JOIN vaults AS mount_root ON mount_root.id = n.mount_root_id
    LEFT JOIN documents AS d ON d.node_id = n.id
    LEFT JOIN versions AS v
      ON v.id = n.current_version_id AND n.kind = 'file'
    LEFT JOIN thumbnails AS content_thumbnail
      ON content_thumbnail.node_id = n.id
     AND content_thumbnail.content_sha256 = v.sha256
    LEFT JOIN uploads AS incoming_upload
      ON incoming_upload.id = (
          SELECT candidate.id
          FROM uploads AS candidate
          WHERE candidate.node_id = n.id
            AND n.kind = 'file'
            AND n.current_version_id IS NULL
            AND candidate.status IN ('open', 'committing')
          ORDER BY candidate.last_activity_at DESC, candidate.id
          LIMIT 1
      )
    LEFT JOIN device_sessions AS incoming_device
      ON incoming_device.id = incoming_upload.device_session_id
    LEFT JOIN thumbnails AS incoming_thumbnail
      ON incoming_thumbnail.node_id = n.id
     AND incoming_thumbnail.content_sha256 = incoming_upload.sha256
"""


@dataclass(frozen=True)
class DescribedIncomingUpload:
    id: str
    sha256: str
    received: int
    thumbnail: bool


def received_bytes(size: int, received_json: str) -> int:
    """Return verified bytes, including the short final piece at its real size."""

    indexes = set(json.loads(received_json))
    return sum(min(PIECE_BYTES, size - index * PIECE_BYTES) for index in indexes)


def described_incoming_upload(
    conn: sqlite3.Connection, node_id: str
) -> DescribedIncomingUpload | None:
    """Return the upload selected by the shared node-view projection."""

    row = conn.execute(
        f"""SELECT incoming_upload.id,
                   incoming_upload.sha256,
                   incoming_upload.size,
                   incoming_upload.received_json,
                   (incoming_thumbnail.node_id IS NOT NULL) AS thumbnail
            FROM nodes AS n
            {NODE_JOINS}
            WHERE n.id = ?""",
        (node_id,),
    ).fetchone()
    if row is None or row["id"] is None:
        return None
    return DescribedIncomingUpload(
        id=row["id"],
        sha256=row["sha256"],
        received=received_bytes(row["size"], row["received_json"]),
        thumbnail=bool(row["thumbnail"]),
    )


def node_view(row: sqlite3.Row | Mapping[str, Any]) -> NodeView:
    content = None
    if row["kind"] == "file" and row["content_version_id"] is not None:
        content = FileContent(
            version_id=row["content_version_id"],
            sha256=row["content_sha256"],
            size=row["content_size"],
            seq=row["content_seq"],
            thumbnail=bool(row["content_thumbnail"]),
        )

    incoming = None
    if row["kind"] == "file" and row["incoming_sha256"] is not None:
        incoming = IncomingContent(
            sha256=row["incoming_sha256"],
            size=row["incoming_size"],
            received=received_bytes(
                row["incoming_size"], row["incoming_received_json"]
            ),
            device_name=row["incoming_device_name"],
            thumbnail=bool(row["incoming_thumbnail"]),
        )

    mount = None
    if row["mount_root_id"] is not None:
        mount = MountView(
            root_id=row["mount_root_id"],
            kind=cast(RootKind, row["mount_kind"]),
        )

    return NodeView(
        id=row["id"],
        parent_id=row["parent_id"],
        name=row["name"],
        kind=cast(NodeKind, row["kind"]),
        revision=row["revision"],
        text_sha256=row["text_sha256"],
        content=content,
        incoming=incoming,
        mount=mount,
    )
