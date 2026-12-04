ALTER TABLE uploads
ADD COLUMN announced_received INTEGER NOT NULL DEFAULT 0;

ALTER TABLE uploads
ADD COLUMN announced_at TEXT;

CREATE INDEX uploads_incoming_node_activity
ON uploads(node_id, last_activity_at DESC, id)
WHERE status IN ('open', 'committing');

ALTER TABLE thumbnails RENAME TO thumbnails_v5;

CREATE TABLE thumbnails (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    content_sha256 TEXT NOT NULL,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (node_id, content_sha256)
);

INSERT INTO thumbnails(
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
JOIN versions AS v ON v.id = t.version_id
WHERE NOT EXISTS (
    SELECT 1
    FROM thumbnails_v5 AS earlier_t
    JOIN versions AS earlier_v ON earlier_v.id = earlier_t.version_id
    WHERE earlier_v.node_id = v.node_id
      AND earlier_v.sha256 = v.sha256
      AND (
          earlier_t.created_at < t.created_at
          OR (
              earlier_t.created_at = t.created_at
              AND earlier_t.version_id < t.version_id
          )
      )
);

DROP TABLE thumbnails_v5;
