-- NULL leaves unproven legacy grants protected and pending leads unanswered.
ALTER TABLE vault_shares ADD COLUMN grant_origin TEXT
    CHECK (grant_origin IN ('independent', 'companion'));
-- Keep the standalone role separate from the maximum materialized in role.
ALTER TABLE vault_shares ADD COLUMN independent_role TEXT
    CHECK (independent_role IN ('viewer', 'editor', 'manager'));
-- Only an accepted standalone or group lead can authorize onward sharing.
-- A companion decision or a raise over inheritance can also set independent_role.
ALTER TABLE vault_shares ADD COLUMN direct_role TEXT
    CHECK (direct_role IN ('viewer', 'editor', 'manager'));
-- Preserve the file grant in force at upgrade, even when it exceeds both
-- an accepted direct offer and an earlier audited decision. Immediate grants
-- and raises left no reliable supplier record. Waiting offers grant nothing yet.
ALTER TABLE vault_shares ADD COLUMN legacy_role TEXT
    CHECK (legacy_role IN ('viewer', 'editor', 'manager'));

UPDATE vault_shares SET legacy_role = role
WHERE status = 'active' AND vault_id IN (SELECT id FROM vaults WHERE kind = 'file');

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

-- beta.3 audited each accepted offer, even when a collision left the offer
-- 'removed' and raised an existing membership instead. Resolve both ends of
-- each group to the surviving share. A real removal or Leave ends that history.
CREATE TEMP TABLE beta3_offers (
    id TEXT PRIMARY KEY, survivor TEXT NOT NULL, role TEXT NOT NULL, accepted_seq INTEGER
);

INSERT INTO beta3_offers
WITH ended AS (
    SELECT s.vault_id, s.user_id, max(e.seq) AS last_end
    FROM audit_events e JOIN vault_shares s ON s.id = e.target_id
    WHERE e.target_type = 'share' AND e.action IN ('share.removed', 'share.left')
    GROUP BY s.vault_id, s.user_id
)
SELECT offer.id, live.id, json_extract(e.details_json, '$.role'), e.seq
FROM audit_events e
JOIN vault_shares offer ON offer.id = e.target_id
JOIN vault_shares live ON live.vault_id = offer.vault_id AND live.user_id = offer.user_id
LEFT JOIN ended ON ended.vault_id = live.vault_id AND ended.user_id = live.user_id
WHERE e.action = 'share.accepted' AND e.target_type = 'share'
  AND e.actor_user_id = offer.user_id AND e.seq > coalesce(ended.last_end, 0)
  AND offer.status IN ('active', 'removed') AND live.status = 'active'
  AND json_extract(e.details_json, '$.vault_id') = offer.vault_id
  AND json_extract(e.details_json, '$.role') IN ('viewer', 'editor', 'manager');

-- Waiting groups and active memberships also have structural evidence. Never
-- use a removed row without its acceptance, or a placement as a supplier.
INSERT OR IGNORE INTO beta3_offers
SELECT id, id, role, NULL FROM vault_shares WHERE status IN ('active', 'waiting');

-- Role changes target the active share, never the discarded collision row.
-- Use audit sequence even when several decisions have the same timestamp.
CREATE TEMP TABLE beta3_decisions AS
WITH latest AS (
    SELECT max(e.seq) AS seq
    FROM audit_events e JOIN vault_shares s ON s.id = e.target_id
    WHERE e.target_type = 'share' AND e.action IN ('share.role_changed', 'share.raised')
      AND s.status = 'active' AND s.user_id = json_extract(e.details_json, '$.user_id')
      AND s.vault_id = json_extract(e.details_json, '$.vault_id')
      AND json_extract(e.details_json, '$.role') IN ('viewer', 'editor', 'manager')
    GROUP BY s.user_id, s.vault_id
)
SELECT target_id AS id, seq, json_extract(details_json, '$.role') AS role
FROM audit_events JOIN latest USING (seq);

-- A self-grouped active lead proves acceptance. Pre-group standalone
-- invitations need their audit to distinguish them from immediate grants.
-- A decision after acceptance sets the direct role. An earlier decision
-- on a colliding membership can cap the offer but cannot promote it.
UPDATE vault_shares AS live
SET grant_origin = 'independent', independent_role = accepted.role,
    direct_role = CASE WHEN decision.seq > coalesce(accepted.accepted_seq, 0) THEN decision.role
                       WHEN accepted.role = 'viewer' OR decision.role = 'viewer' THEN 'viewer'
                       WHEN accepted.role = 'editor' OR decision.role = 'editor' THEN 'editor'
                       ELSE 'manager' END
FROM beta3_offers accepted JOIN vault_shares offer ON offer.id = accepted.id
LEFT JOIN beta3_decisions decision ON decision.id = accepted.survivor
WHERE live.id = accepted.survivor AND live.status = 'active'
  AND (offer.group_id = offer.id OR (offer.group_id IS NULL AND accepted.accepted_seq IS NOT NULL));

-- Recover the original contribution, not the merged maximum. Only an explicit
-- decision after that offer can further cap it. B4 handles pending overlap below.
INSERT INTO companion_coverage(lead_share_id, companion_share_id, role)
SELECT source.survivor, item.survivor,
       CASE WHEN item.role = 'viewer' OR decision.role = 'viewer' THEN 'viewer'
            WHEN item.role = 'editor' OR decision.role = 'editor' THEN 'editor'
            ELSE 'manager' END
FROM vault_shares lead
JOIN vault_shares member ON member.group_id = lead.id
JOIN beta3_offers source ON source.id = lead.id
JOIN beta3_offers item ON item.id = member.id
JOIN vaults root ON root.id = lead.vault_id
JOIN vaults file ON file.id = member.vault_id
LEFT JOIN beta3_decisions decision ON decision.id = item.survivor
    AND decision.seq > coalesce(item.accepted_seq, 0)
WHERE lead.id = lead.group_id
  AND member.id <> lead.id AND member.vault_id <> lead.vault_id
  AND file.kind = 'file' AND file.owner_id = root.owner_id
  AND ((lead.status IN ('active', 'removed') AND member.status IN ('active', 'removed')
        AND member.user_id = lead.user_id)
       OR (lead.status = 'waiting' AND member.status = 'waiting' AND member.email = lead.email
           AND lead.user_id IS NULL AND member.user_id IS NULL));

-- Leave unclassified grants protected. A second selection can also cover
-- an independently accepted file without changing its origin.
UPDATE vault_shares SET grant_origin = 'companion'
WHERE id <> group_id AND direct_role IS NULL
  AND id IN (SELECT companion_share_id FROM companion_coverage);

-- Unknown origins already retain their materialized role. Do not turn that
-- fallback into a decision without an audit targeting this membership.
UPDATE vault_shares AS live SET independent_role = decision.role
FROM beta3_decisions decision WHERE live.id = decision.id;

DROP TABLE beta3_decisions;
DROP TABLE beta3_offers;

-- Schema 9 cannot order the offer and the decision. Keep the same ceiling
-- as set_role on every pending offer, even if the active grant ends first.
UPDATE vault_shares AS pending SET independent_role = active.independent_role
FROM vault_shares AS active JOIN users ON users.id = active.user_id
WHERE active.status = 'active' AND active.independent_role IS NOT NULL
  AND pending.status = 'waiting' AND pending.email = users.email
  AND pending.vault_id = active.vault_id;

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
