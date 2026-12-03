ALTER TABLE nodes ADD COLUMN current_version_id TEXT;
ALTER TABLE nodes ADD COLUMN content_seq INTEGER NOT NULL DEFAULT 0;

CREATE TABLE versions_v4 (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'file')),
    reason TEXT NOT NULL CHECK (
        reason IN ('idle', 'interval', 'before-restore', 'restored', 'upload')
    ),
    author_user_id TEXT,
    device_session_id TEXT,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL,
    content_seq INTEGER
);

INSERT INTO versions_v4(
    id,
    node_id,
    created_at,
    kind,
    reason,
    author_user_id,
    device_session_id,
    sha256,
    size
)
SELECT id,
       node_id,
       created_at,
       'text',
       reason,
       author_user_id,
       device_session_id,
       sha256,
       size
FROM versions;

DROP TABLE versions;
ALTER TABLE versions_v4 RENAME TO versions;
CREATE INDEX versions_sha256 ON versions(sha256);

CREATE TABLE uploads (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL,
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    device_session_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    base_version_id TEXT,
    received_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open' CHECK (
        status IN ('open', 'committing', 'committed')
    ),
    version_id TEXT,
    replaced_version_id TEXT,
    created_at TEXT NOT NULL,
    last_activity_at TEXT NOT NULL,
    UNIQUE (device_session_id, intent_id)
);

-- Independent of nodes/uploads: cancellation may precede the first start request.
CREATE TABLE cancelled_upload_intents (
    device_session_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
    intent_id TEXT NOT NULL,
    cancelled_at TEXT NOT NULL,
    PRIMARY KEY (device_session_id, intent_id)
);
CREATE INDEX cancelled_upload_intents_expiry ON cancelled_upload_intents(cancelled_at);
