ALTER TABLE uploads
ADD COLUMN announced_received INTEGER NOT NULL DEFAULT 0;

ALTER TABLE uploads
ADD COLUMN announced_at TEXT;

ALTER TABLE thumbnails RENAME TO thumbnails_v5;

CREATE TABLE thumbnails (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    content_sha256 TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (node_id, content_sha256)
);

INSERT OR IGNORE INTO thumbnails(
    node_id,
    content_sha256,
    sha256,
    size,
    created_at
)
SELECT v.node_id,
       v.sha256,
       t.sha256,
       t.size,
       t.created_at
FROM thumbnails_v5 AS t
JOIN versions AS v ON v.id = t.version_id;

DROP TABLE thumbnails_v5;
