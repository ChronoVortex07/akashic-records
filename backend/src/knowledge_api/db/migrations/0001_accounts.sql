CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'suspended', 'deleted')),
    plan TEXT NOT NULL DEFAULT 'default',
    quota_bytes INTEGER NOT NULL,
    used_bytes INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX users_one_owner ON users(role) WHERE role = 'owner';

CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    email TEXT,
    email_verified INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    UNIQUE (provider, subject)
);

CREATE TABLE enrolment_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_by TEXT REFERENCES users(id),
    decided_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE invites (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_by TEXT REFERENCES users(id),
    used_at TEXT,
    revoked_at TEXT
);

CREATE TABLE auth_flows (
    id_hash TEXT PRIMARY KEY,
    client TEXT NOT NULL CHECK (client IN ('obsidian', 'web')),
    purpose TEXT NOT NULL CHECK (purpose IN ('sign_in', 'link')),
    link_user_id TEXT REFERENCES users(id),
    code_challenge TEXT,
    client_state TEXT,
    device_name TEXT,
    platform TEXT,
    invite_id TEXT REFERENCES invites(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    email TEXT,
    email_code_hash TEXT,
    email_code_expires_at TEXT,
    email_code_attempts INTEGER NOT NULL DEFAULT 0,
    oidc_provider TEXT,
    oidc_state TEXT UNIQUE,
    oidc_nonce TEXT,
    oidc_verifier TEXT,
    outcome_user_id TEXT REFERENCES users(id),
    auth_code_hash TEXT UNIQUE,
    auth_code_expires_at TEXT,
    completed_at TEXT
);

CREATE TABLE device_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT,
    platform TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    revoked_reason TEXT
);

CREATE TABLE refresh_tokens (
    hash TEXT PRIMARY KEY,
    device_session_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
    issued_at TEXT NOT NULL,
    used_at TEXT,
    replaced_by_hash TEXT,
    replacement_access_hash TEXT
);

CREATE TABLE access_tokens (
    hash TEXT PRIMARY KEY,
    device_session_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
);

CREATE TABLE web_sessions (
    hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_secret TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE TABLE audit_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor_user_id TEXT,
    device_session_id TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}'
);
