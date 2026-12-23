-- NULL leaves unproven legacy grants protected and pending leads unanswered.
ALTER TABLE vault_shares ADD COLUMN grant_origin TEXT
    CHECK (grant_origin IN ('independent', 'companion'));
-- Keep the standalone role separate from the maximum materialized in role.
ALTER TABLE vault_shares ADD COLUMN independent_role TEXT
    CHECK (independent_role IN ('viewer', 'editor', 'manager'));

-- A new grant on the same file must never pick up an earlier grant's suppliers.
CREATE TABLE companion_coverage (
    lead_share_id TEXT NOT NULL REFERENCES vault_shares(id) ON DELETE CASCADE,
    companion_share_id TEXT NOT NULL REFERENCES vault_shares(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('viewer', 'editor', 'manager')),
    PRIMARY KEY (lead_share_id, companion_share_id)
);

CREATE INDEX companion_coverage_member
ON companion_coverage(companion_share_id, lead_share_id);

-- Check the other direction of a placement before selecting a file as a companion.
CREATE INDEX companions_lead ON companions(lead_root_id);

-- Only schema 9 needs reconstruction from the original invitation. Mark the
-- exact member rows before recording their coverage edges.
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

UPDATE vault_shares SET independent_role = role
WHERE status = 'active' AND grant_origin IS NOT 'companion';

-- Schema 9 proves one supplier per group member. Compare with that lead
-- before using the member's materialized role as the selection limit below.
-- A differing role is a decision that still needs a live supplier.
UPDATE vault_shares AS member SET independent_role = member.role
FROM vault_shares AS lead
WHERE member.grant_origin = 'companion' AND member.group_id = lead.id
  AND member.role <> lead.role;

-- Schema 9 cannot order the offer and the decision. Keep the same ceiling
-- as set_role on every pending offer, even if the active grant ends first.
UPDATE vault_shares AS pending SET independent_role = active.independent_role
FROM vault_shares AS active JOIN users ON users.id = active.user_id
WHERE active.status = 'active' AND active.independent_role IS NOT NULL
  AND pending.status = 'waiting' AND pending.email = users.email
  AND pending.vault_id = active.vault_id;

INSERT INTO companion_coverage(lead_share_id, companion_share_id, role)
SELECT group_id, id, role FROM vault_shares WHERE grant_origin = 'companion';

-- An ended grant or equal roles can hide a schema 9 decision. Withdraw the
-- entire waiting invitation if any item has history for this recipient.
-- Answered shares follow the user's primary email. Unanswered history (e.g.
-- expired offers) has only an email. Pre-group invitations use their own id.
UPDATE vault_shares
SET status = 'withdrawn', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE status = 'waiting' AND (email, COALESCE(group_id, id)) IN (
    SELECT pending.email, COALESCE(pending.group_id, pending.id)
    FROM vault_shares AS history
    LEFT JOIN users AS recipient ON recipient.id = history.user_id
    JOIN vault_shares AS pending
      ON pending.vault_id = history.vault_id
     AND pending.email = CASE WHEN history.user_id IS NULL THEN history.email ELSE recipient.email END
    WHERE history.status <> 'waiting' AND pending.status = 'waiting'
);
