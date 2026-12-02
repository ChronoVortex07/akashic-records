CREATE TABLE vaults (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES nodes(id),
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folder', 'note', 'file')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    deleted_by_session TEXT,
    trash_batch TEXT,
    trash_root INTEGER NOT NULL DEFAULT 0,
    original_parent_id TEXT,
    purge_after TEXT
);

CREATE UNIQUE INDEX nodes_live_name
ON nodes(vault_id, COALESCE(parent_id, ''), name_key)
WHERE deleted_at IS NULL;

CREATE TABLE documents (
    node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
    state BLOB NOT NULL,
    text_sha256 TEXT,
    text_size INTEGER,
    updated_at TEXT NOT NULL,
    changed_at TEXT,
    last_snapshot_at TEXT,
    last_snapshot_sha256 TEXT,
    pending_editors_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE blobs (
    sha256 TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE versions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (
        reason IN ('idle', 'interval', 'before-restore', 'restored')
    ),
    author_user_id TEXT,
    device_session_id TEXT,
    sha256 TEXT NOT NULL REFERENCES blobs(sha256),
    size INTEGER NOT NULL
);

CREATE TABLE feed_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    vault_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (
        kind IN ('node.upsert', 'node.removed', 'note.content')
    ),
    at TEXT NOT NULL
);

CREATE TABLE tree_ops (
    device_session_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    vault_id TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (device_session_id, op_id)
);

CREATE TABLE kick_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('session', 'user', 'node')),
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    done_at TEXT
);

CREATE TRIGGER device_sessions_revoked_kick
AFTER UPDATE OF revoked_at ON device_sessions
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
    INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
    VALUES (
        'session',
        NEW.id,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
END;

CREATE TRIGGER users_disabled_kick
AFTER UPDATE OF status ON users
WHEN OLD.status <> NEW.status AND NEW.status IN ('suspended', 'deleted')
BEGIN
    INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
    VALUES (
        'user',
        NEW.id,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
END;

CREATE TRIGGER notes_trashed_kick
AFTER UPDATE OF deleted_at ON nodes
WHEN OLD.deleted_at IS NULL
     AND NEW.deleted_at IS NOT NULL
     AND NEW.kind = 'note'
BEGIN
    INSERT INTO kick_outbox(kind, target_id, created_at, next_attempt_at)
    VALUES (
        'node',
        NEW.id,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    );
END;
