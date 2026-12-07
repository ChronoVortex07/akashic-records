ALTER TABLE vaults
ADD COLUMN kind TEXT NOT NULL DEFAULT 'folder'
CHECK (kind IN ('folder', 'file'));

ALTER TABLE vaults ADD COLUMN deleted_at TEXT;
ALTER TABLE vaults ADD COLUMN deleted_by_session TEXT;
ALTER TABLE vaults ADD COLUMN purge_after TEXT;

ALTER TABLE vaults
ADD COLUMN min_client_revision INTEGER NOT NULL DEFAULT 0;

CREATE INDEX vaults_root_purge ON vaults(purge_after)
WHERE deleted_at IS NOT NULL;

CREATE TABLE placements (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    root_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, root_id)
);

CREATE TABLE account_feed_state (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
    prune_watermark INTEGER NOT NULL DEFAULT 0 CHECK (prune_watermark >= 0)
);

CREATE TABLE account_feed_events (
    user_id TEXT NOT NULL REFERENCES account_feed_state(user_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq > 0),
    kind TEXT NOT NULL CHECK (
        kind IN ('root.added', 'root.updated', 'root.removed', 'placement.changed')
    ),
    root_id TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (user_id, seq)
);

CREATE INDEX account_feed_events_retention ON account_feed_events(at);

DROP TRIGGER device_sessions_revoked_kick;
DROP TRIGGER users_disabled_kick;
DROP TRIGGER notes_trashed_kick;

CREATE TABLE kick_outbox_v8 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (
        kind IN ('session', 'user', 'node', 'user_vault', 'user_root')
    ),
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    done_at TEXT
);

-- Retain the high-water mark even if the highest id, or every row, was purged.
INSERT INTO sqlite_sequence(name, seq)
SELECT 'kick_outbox_v8', seq FROM sqlite_sequence WHERE name = 'kick_outbox';

INSERT INTO kick_outbox_v8(
    id,
    kind,
    target_id,
    created_at,
    attempts,
    next_attempt_at,
    done_at
)
SELECT id,
       kind,
       target_id,
       created_at,
       attempts,
       next_attempt_at,
       done_at
FROM kick_outbox;

DROP TABLE kick_outbox;
ALTER TABLE kick_outbox_v8 RENAME TO kick_outbox;

UPDATE kick_outbox SET kind = 'user_root' WHERE kind = 'user_vault';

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
