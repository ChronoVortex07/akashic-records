# 0.7.0-beta.5 — device-check fixes (design)

Status: owner rulings D1–D4 given 2026-12-24 (all four recommended options). Source: the owner's 0.7.0-beta.4
device check (test-matrix §14), three findings. Each was traced through the production access log and a
read-only copy of the production database (ids only), then through the code. The other §14 rows were reported
as working.

## Findings and root causes

### F1 — "Shared with N people" badge goes stale

*Seen:* after account 2 left an image (by deleting it), the owner's explorer still showed **Shared with 2
people** on the image, while the image's Share page listed only the owner. A note inside a folder that had just
been shared showed no badge.

*Cause:* `ExplorerDecorator` caches one people count per root (`explorer.ts`, `people` map). It invalidates the
count only through `uiState.peopleChanged`, which `main.ts` calls only after **this device's own** Share-dialog
or panel actions on **that exact root**. The server's `apply_access_change` writes feed events only for the user
whose access changed, so the owner's device learns nothing when someone accepts, leaves, is removed elsewhere,
or gains or loses access through a folder above. The count stays wrong until Obsidian restarts. This has been
the case since 3R-1 (2026-12-08), so it is not a beta.4 regression.

### F2 — sharing a folder does not share the images its notes use

*Seen:* the image embedded by a note inside a newly shared folder was not shared. The owner had to open the
note's Share page to share it.

*Cause:* this is the designed scope. The folders design §5.3 offers "Also share N images it uses" only when
sharing a single note. `main.ts companionSource` returns no candidates unless the pinned primary is a note.
Folder coverage was assigned to managed media (spec 2026-12-14 §7.13), which is paused. In the owner's test,
the image lives in the parent folder, outside the shared folder.

### F3 — "Viewer" fails on a note inside a folder shared as viewer, and Remove leaves a viewer

*Seen:* the owner set account 2 from editor back to viewer on a note and got "The sharing change could not be
saved. Try again." **Remove access** turned them into a viewer, and there was then no way to remove that.

*Cause:* the note is a nested root under a folder that account 2 holds as **viewer**. The editor role on the
note is a separate direct raise. `ShareService.set_role` refuses any role at or below the inherited one with 409
`role_inherited`, which the plugin shows as a generic retry message. `remove` ends only the direct raise, so the
folder's viewer remains, as folders design §5.3 requires ("a nested root can add people or raise a role; it
cannot lower an inherited role"). Neither the Share dialog nor the panel knows the inherited floor of a person
who also holds a direct raise. Both offer every role and **Remove access**.

## Rulings

- **D1 (F1):** the server notifies. When an item's people change, the server sends the existing `root.updated`
  feed event to every other current member of that root and of every root nested below it, the owner included.
  The plugin refreshes those badges live.
- **D2 (F2):** an interim prompt now. Sharing a folder offers, ticked, the images and files that notes inside
  it embed from outside it, using the single-note prompt. It is a prompt only, never silent. Managed media
  replaces it later.
- **D3 (F3):** the floor rule stays. A person's menu offers only roles at or above what the folder above gives.
  Choosing that role removes the raise. **Remove access** is not offered while a folder above grants access, and
  the row shows the folder-above lock.
- **D4:** these ship as 0.7.0-beta.5 with a paired server roll, before the managed-media receiver slice resumes.
- **D5 (final review, owner 2026-12-24):** when a raise ends while a folder above still gives access, the files it
  shared from outside that folder move onto the folder's share, at most at the folder's role. The person keeps them,
  and removing the person from the folder later removes them too. Files inside the folder already follow its grant.

## Design

### D1 — roster events

Server (`backend/src/knowledge_api/sync/access_change.py`). `apply_access_change` already compares an access
snapshot that covers each changed root and all its descendants, for every user with access. A root's roster
changed if any user's role on it differs between `before` and `after`. For each such root, every user who holds
access in `after` and whose own role on that root did not change receives one `root.updated` for that root.
Users whose own role changed keep exactly the events they get today. Events are de-duplicated per (user, root),
including against the existing leads-changed `root.updated`. Users who already lost access receive nothing new.
Invitations that are still waiting do not change access, so they emit nothing. This needs no migration, because
the feed `kind` CHECK already allows `root.updated`. `RootInfo` stays unchanged, because the plugin's
`RootInfo` parser rejects unknown keys.

This deliberately reverses the earlier rule that another person's change emits nothing to the owner
(`test_account_feed.py`: "RootInfo contains no member roster/count"). Tests that assert owner silence are
updated, not deleted.

Plugin. `AccountSync` reports the `rootId` of every applied feed event through a new optional callback, and
`main.ts` forwards it to `uiState.peopleChanged(rootId, generation)`. A full reconcile (`reconcileSnapshot`)
invalidates every cached count. An unchanged `root.updated` must not re-run `mountRoot`/placement work and must
not join an in-flight action. Such an event matches the held record on role, name, kind, owner name, covering
lead and parent mount, and has no pending loss, mount flight, adoption or placement. It is acknowledged at the
top of `AccountSync.apply`, which skips the action wait, the event's engine update and the snapshot reconcile.
The snapshot reconcile itself is unchanged, because its unconditional `mountRoot` also resumes adoptions. beta.4 clients will
re-run the existing idempotent update path on these events, as members already do today.

### D2 — folder prompt

Plugin only. The server already accepts `with_roots` and `/companions` file roots for a folder lead.
Acceptance already places a lead with loose companions together in `Shared with me/<owner> · <item>/`.

- **Sources:** every `.md` note at or below the shared folder's vault path that the user can share
  (`companionNote` non-null), including notes in nested roots mounted inside it. The scan stops at **500
  notes**. A larger folder offers no prompt, and sharing proceeds as today.
- **Candidates:** for each source, the existing `embeddedCompanions` pipeline, with that note's own revision
  and text verification. Keep only files whose vault path is **outside** the folder, since the folder's own
  grant covers anything inside it. De-duplicate by node id, keeping the first source in path order.
- **Who receives later embeds:** on a shared folder, a candidate's `grantFrom` is restricted to
  `companionLeads(folder root)`. Candidates already visible to all of the folder's direct grantees show as
  shared.
- **Verification at Invite and Done:** the folder primary is still current. Every source still matches its
  note node and lies at or below the folder path. Every file still matches its node and lies outside the folder.
  The existing per-file committed-content guard still applies.
- **Copy:** the single-note title stays `Also share N image(s)/file(s) it uses`. For a folder it is
  `Also share N image(s)/file(s) its notes use`. No other new UI text (no-helper-text ruling).
- **Recipient group folder name:** a folder lead keeps its full name (`noteBasename` only strips an extension
  for a file lead). This fixes `v1.2 notes` → `v1`.

### D3 — role floor

Server. Each `Person` in the people response gains `inherited_role`, the role a non-owner holds from the
nearest ancestor chain (`_inherited_role`), or `null`. It is `null` for the owner and for top-level roots. The
field is additive. beta.4's `parsePerson` ignores unknown keys. `set_role` is unchanged. `remove` moves the files a
raise shared onto the folder share above it before ending the raise (D5).

Plugin. A new pure helper `personAccess(person, splitPending)` decides both menus (Share dialog and panel):

- `floor` = `person.role` when the item is not yet split (`splitPending`) or `person.inherited`. Otherwise it is
  `person.inheritedRole`, which may be `null`.
- `roles` = the share roles ranked at or above `floor`, or all of them when `floor` is `null`.
- Choosing a role equal to `floor` while `person.role` is above it calls **remove** (which ends the raise). Any
  other choice calls `setRole`. The success notice is `${name} is now ${withArticle(role)}.`
- `removable` = `floor === null`. The lock (`aria-label` "Access from a folder above") shows when
  `floor !== null`.
- A fixed role label replaces the button when `roles` has only the current role.
- A 409 `role_inherited` (a race with a folder change) shows **"Their access comes from a folder above."** in
  the dialog and the panel, then reloads the people list.

## Out of scope

Per-item exclusion below a folder's role. Roster events for account disable or deletion. Managed media and
Tidy. Any change to companion coverage semantics.

## Delivery

Branch `beta5` from `main` `e5aa6ad`. Full gate (`ch run scripts/check.sh`) plus CPU-limited e2e
(`E2E_CPUS=0.5 E2E_SUITES="sharing nesting"`). The bundle guard is 900,000 B with about 2.4 KB headroom
(`main.js` 897,572 B). If D2 exceeds it, stop and ask the owner. Paired same-SHA server roll (no schema change)
per the runbook. BRAT `0.7.0-beta.5`. Owner device check: new test-matrix §15 rows for F1–F3.
