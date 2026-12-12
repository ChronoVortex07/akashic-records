-- NULL leaves unproven legacy grants protected and pending leads unanswered.
ALTER TABLE vault_shares ADD COLUMN grant_origin TEXT
    CHECK (grant_origin IN ('independent', 'companion'));

CREATE TABLE companion_coverage (
    lead_share_id TEXT NOT NULL REFERENCES vault_shares(id) ON DELETE CASCADE,
    companion_root_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    PRIMARY KEY (lead_share_id, companion_root_id)
);

CREATE INDEX companion_coverage_root
ON companion_coverage(companion_root_id, lead_share_id);

-- Only schema 9 needs reconstruction from the original invitation. Mark the
-- exact member rows before projecting their roots into coverage edges.
UPDATE vault_shares SET grant_origin = 'independent'
WHERE status = 'active' AND id = group_id;

UPDATE vault_shares SET grant_origin = 'companion'
WHERE id IN (
    SELECT member.id
    FROM vault_shares AS lead
    JOIN vault_shares AS member ON member.group_id = lead.id
    JOIN vaults AS root ON root.id = lead.vault_id
    JOIN vaults AS file ON file.id = member.vault_id
    WHERE lead.id = lead.group_id
      AND member.id <> lead.id AND member.vault_id <> lead.vault_id
      AND file.kind = 'file' AND file.owner_id = root.owner_id
      AND member.status = lead.status
      AND (
          (lead.status = 'active' AND member.user_id = lead.user_id)
          OR (lead.status = 'waiting' AND member.email = lead.email
              AND lead.user_id IS NULL AND member.user_id IS NULL)
      )
);

INSERT INTO companion_coverage(lead_share_id, companion_root_id)
SELECT group_id, vault_id FROM vault_shares WHERE grant_origin = 'companion';
