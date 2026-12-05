CREATE TABLE vault_shares (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'editor', 'manager')),
    status TEXT NOT NULL CHECK (
        status IN ('waiting', 'active', 'declined', 'withdrawn', 'expired', 'removed', 'left')
    ),
    invited_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE UNIQUE INDEX vault_shares_active_user
ON vault_shares(vault_id, user_id) WHERE status = 'active';

CREATE UNIQUE INDEX vault_shares_waiting_email
ON vault_shares(vault_id, email) WHERE status = 'waiting';

DROP TRIGGER device_sessions_revoked_kick;
DROP TRIGGER users_disabled_kick;
DROP TRIGGER notes_trashed_kick;

CREATE TABLE kick_outbox_v7 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('session', 'user', 'node', 'user_vault')),
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    done_at TEXT
);

-- Retain the high-water mark even if the highest id, or every row, was purged.
INSERT INTO sqlite_sequence(name, seq)
SELECT 'kick_outbox_v7', seq FROM sqlite_sequence WHERE name = 'kick_outbox';

INSERT INTO kick_outbox_v7(id, kind, target_id, created_at, attempts, next_attempt_at, done_at)
SELECT id, kind, target_id, created_at, attempts, next_attempt_at, done_at
FROM kick_outbox;

DROP TABLE kick_outbox;
ALTER TABLE kick_outbox_v7 RENAME TO kick_outbox;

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
