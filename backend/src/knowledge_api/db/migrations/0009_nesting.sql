ALTER TABLE vaults
ADD COLUMN parent_root_id TEXT REFERENCES vaults(id);

ALTER TABLE vaults ADD COLUMN mount_node_id TEXT;
ALTER TABLE vaults ADD COLUMN trash_batch TEXT;

CREATE UNIQUE INDEX vaults_mount ON vaults(mount_node_id)
WHERE mount_node_id IS NOT NULL;

CREATE INDEX vaults_parent ON vaults(parent_root_id)
WHERE parent_root_id IS NOT NULL;

ALTER TABLE nodes
ADD COLUMN mount_root_id TEXT REFERENCES vaults(id);

ALTER TABLE account_feed_events
ADD COLUMN nested INTEGER NOT NULL DEFAULT 0 CHECK (nested IN (0, 1));

CREATE TABLE feed_events_v9 (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (
        kind IN ('node.upsert', 'node.removed', 'note.content', 'root.mounted')
    ),
    at TEXT NOT NULL,
    PRIMARY KEY (vault_id, seq)
);

INSERT INTO feed_events_v9(vault_id, seq, node_id, kind, at)
SELECT vault_id, seq, node_id, kind, at
FROM feed_events;

DROP TABLE feed_events;
ALTER TABLE feed_events_v9 RENAME TO feed_events;
CREATE INDEX feed_events_retention ON feed_events(at);

CREATE TABLE split_intents (
    intent_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    root_id TEXT NOT NULL REFERENCES vaults(id),
    node_id TEXT NOT NULL REFERENCES nodes(id),
    new_root_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);

ALTER TABLE vault_shares ADD COLUMN group_id TEXT;

CREATE INDEX vault_shares_group ON vault_shares(group_id)
WHERE group_id IS NOT NULL;

CREATE TABLE companions (
    root_id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    lead_root_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
);
