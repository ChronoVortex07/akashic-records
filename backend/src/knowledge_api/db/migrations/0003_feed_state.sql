CREATE TABLE vault_feed_state (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
    prune_watermark INTEGER NOT NULL DEFAULT 0 CHECK (
        prune_watermark >= 0 AND prune_watermark <= sequence
    )
);

-- Schema 2 used one process-wide AUTOINCREMENT value. Preserve every exposed
-- cursor for vaults that still have rows. For an already-empty legacy feed,
-- the only remaining evidence is sqlite_sequence; using it as both values is
-- deliberately conservative and forces one harmless relist rather than
-- declaring a potentially stale device caught up.
INSERT INTO vault_feed_state(vault_id, sequence, prune_watermark)
SELECT v.id,
       COALESCE(MAX(f.seq), legacy.last_sequence, 0),
       CASE
           WHEN COUNT(f.seq) > 0 THEN MAX(MIN(f.seq) - 1, 0)
           ELSE COALESCE(legacy.last_sequence, 0)
       END
FROM vaults AS v
LEFT JOIN feed_events AS f ON f.vault_id = v.id
LEFT JOIN (
    SELECT seq AS last_sequence
    FROM sqlite_sequence
    WHERE name = 'feed_events'
) AS legacy ON 1 = 1
GROUP BY v.id;

CREATE TABLE feed_events_v3 (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (
        kind IN ('node.upsert', 'node.removed', 'note.content')
    ),
    at TEXT NOT NULL,
    PRIMARY KEY (vault_id, seq)
);

INSERT INTO feed_events_v3(vault_id, seq, node_id, kind, at)
SELECT vault_id, seq, node_id, kind, at
FROM feed_events;

DROP TABLE feed_events;
ALTER TABLE feed_events_v3 RENAME TO feed_events;
CREATE INDEX feed_events_retention ON feed_events(at);

CREATE TRIGGER vault_feed_state_insert
AFTER INSERT ON vaults
BEGIN
    INSERT INTO vault_feed_state(vault_id, sequence, prune_watermark)
    VALUES (NEW.id, 0, 0);
END;
