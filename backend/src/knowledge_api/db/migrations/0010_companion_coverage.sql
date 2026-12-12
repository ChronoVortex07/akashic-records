CREATE TABLE companion_coverage (
    lead_share_id TEXT NOT NULL REFERENCES vault_shares(id) ON DELETE CASCADE,
    companion_root_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    PRIMARY KEY (lead_share_id, companion_root_id)
);

CREATE INDEX companion_coverage_root
ON companion_coverage(companion_root_id, lead_share_id);

-- Schema 9 identified an invitation's lead by its own share id. Placement in
-- companions is global and cannot prove which files a recipient was offered.
INSERT INTO companion_coverage(lead_share_id, companion_root_id)
SELECT lead.id, member.vault_id
FROM vault_shares AS lead
JOIN vault_shares AS member ON member.group_id = lead.group_id
JOIN vaults AS root ON root.id = lead.vault_id
JOIN vaults AS file ON file.id = member.vault_id
WHERE lead.group_id IS NOT NULL AND lead.id = lead.group_id
  AND member.id <> lead.id AND member.vault_id <> lead.vault_id
  AND file.kind = 'file' AND file.owner_id = root.owner_id
  AND member.status = lead.status
  AND (
      (lead.status = 'active' AND member.user_id = lead.user_id)
      OR (lead.status = 'waiting' AND member.email = lead.email
          AND lead.user_id IS NULL AND member.user_id IS NULL)
  );
