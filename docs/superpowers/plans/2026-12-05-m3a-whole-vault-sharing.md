# Milestone 3A — Whole-Vault Sharing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner can share a whole vault with another account as viewer, editor or manager by invitation. The
friend accepts in Obsidian, opens the vault in an empty Obsidian vault, and edits it live with named cursors, within
the friend's role. Every rule is enforced by the server. Role changes and removals take effect within 5 s.

**Architecture:** A `vault_shares` table (schema 7) feeds the existing single policy module, so every route, the feed
and pass issuance pick up shares unchanged. A new `ShareService` owns invitations and people. A new kick kind
`user_vault` disconnects one person from one vault's notes and feed without touching their other vaults. The plugin
binds a shared vault like its own, plus a role. A `RoleGate` in front of the tree and upload paths keeps viewers'
changes local in `Unsynced changes/`. An `AccessMonitor` re-reads the role and handles losing access. The sync server
verifies each cursor's user id, and the plugin labels cursors from the server's people list.

**Tech Stack:** unchanged (Python/FastAPI/SQLite, Hocuspocus 4.9.0 sync server, TypeScript plugin; no new
dependencies).

**Spec:** `docs/superpowers/specs/2026-12-05-m3-sharing-design.md` §3–§7 (owner-approved 2026-12-05). The platform
design §9–§10 still applies where the spec doesn't change it.

**Branch:** `m3a-sharing` (cut from `main` 8c4a76b; holds the design and this plan). Merge only after the final review.

## Global Constraints

- Everything in the 2B/2B.1/2B.2 plans' Global Constraints still holds: Docker-only scripts (`ch run` wraps them),
  `filterwarnings = error`, TS 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, 32-hex ids, logs carry ids only
  (never emails, names, tokens or content), `a+r` on new files, one guard per route, route-inventory entry for every
  new route, mutation-check each security control and record it in `docs/test-matrix.md` §1.
- **Roles** (spec §4.1): `Permission` gains `SHARE` (manager, owner). Version restore of a note or file needs
  **`WRITE`** (was `RESTORE`); trash restore stays `RESTORE`; empty trash stays owner-only. A manager may grant
  `viewer`/`editor`/`manager`, change or remove any non-owner; nobody changes or removes the owner.
- **Share statuses:** `waiting`, `active`, `declined`, `withdrawn`, `expired`, `removed`, `left`. Only `active` with
  an `active` grantee user grants anything.
- **Invitations:** match **only** `users.email` = casefolded invited email (never `identities.email`). Expire after
  **30 days** (`INVITATION_TTL = 30 days`). Rate limit **20 per account per hour** plus the existing per-address limit.
  The `POST …/invitations` response is **byte-identical** for an unknown email, a pending, suspended or active
  account, and someone who already has access: `202` and `{}`. Every branch does the same queries.
- **Kicks:** any role change, removal, leave or withdrawal of an active share queues `user_vault` with target
  `"{user_id}:{vault_id}"` in the same transaction. Bound: connections closed **≤ 5 s** after the commit. A
  `user_vault` kick installs **no** 300-s denial (`KICK_DENY_SECONDS` stays for `session`/`user`/`node`), because
  every admission and renewal is re-validated by Python.
- **Listing:** `GET /v2/vaults` without `include=shared` returns exactly today's answer (owned vaults). With
  `?include=shared` it adds active shared vaults. `VaultInfo` gains `owner_name: str` (the vault owner's display
  name, also on owned vaults).
- **Local-only rescue folder:** `Unsynced changes` at the vault root, or `Unsynced changes (Akashic)`,
  `Unsynced changes (2)`, … if taken (casefolded), recorded per binding. Nothing under it is ever created on the
  server or uploaded, under any role, in shared bindings.
- **Opening a shared vault** is allowed only into an Obsidian vault with nothing but `.obsidian/`.
- **Invitation checks:** at startup, on opening settings and every **15 min** (`INVITATION_POLL_MS = 900_000`) while
  signed in.
- **Copy (sentence case):** "{name} wants to share {vault} with you as {role}"; "{owner} stopped sharing {vault} with
  you"; "You left {vault}"; "{vault} — shared by {owner} · you are {role}"; "Copies already on someone's device can't
  be recalled."; "A shared vault opens only in an empty Obsidian vault. Create a new vault for it."; "{name} can't be
  synced (view only). Your version is in {folder}."; storage-full messages name the vault owner, as today.
- 0.4.0-beta.4 and directory 0.1.1 clients keep working unchanged against the new server.
- Release: BRAT beta **`0.5.0-beta.1`** (Task 10 prepares it; publishing is a deploy step the owner approves).

## Review Focus

1. **One device holds the friend's own vault and a shared vault (two Obsidian vaults).** Removing the friend from
   the shared vault must not disconnect, deny or stall their own vault. Test: Task 3
   `user_vault kick leaves the user's other vault connected and admissible`.
2. **A downgrade while the friend has unsent offline edits on several notes and files.** Every refused change is
   kept in the rescue folder; none is lost or pushed later. Test: Task 6
   `downgrade with queued edits on several nodes rescues each one`.
3. **A viewer renames, moves or deletes a shared file locally** (not just edits it). The shared file returns to its
   path and nothing reaches the server. Test: Task 5 `viewer rename, move or delete of a shared file is undone
   locally`.
4. **An invitation sent before the friend has an account.** It stays invisible while their account is pending, then
   appears once they're active, and still expires at 30 days. Test: Task 2
   `invitation waits for a later account and appears only once it is active`.
5. **A device that was offline during removal.** On its next contact it takes the access-lost path once (notice,
   files to trash, rescue folder kept, unbound), and does not loop on refusals. Test: Task 6
   `an offline device takes the access-lost path on its next contact`.

---

### Task 1: Server — schema 7, shares in the policy, version restore for editors

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0007_shares.sql`
- Modify: `backend/src/knowledge_api/sync/policy.py`, `sync/files.py` (file version restore → `WRITE`),
  `api_sync.py` (note version restore → `WRITE`)
- Test: `backend/tests/test_sync_policy.py`, `test_sync_schema.py`, new `test_sharing_matrix.py`

**Interfaces:**
- Migration 0007: `vault_shares(id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE
  CASCADE, user_id TEXT REFERENCES users(id), email TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN
  ('viewer','editor','manager')), status TEXT NOT NULL CHECK (status IN (…the seven statuses…)), invited_by TEXT NOT
  NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT NOT NULL)`. Partial
  unique index on `(vault_id, user_id) WHERE status = 'active'` and on `(vault_id, email) WHERE status = 'waiting'`.
  `kick_outbox` is rebuilt with `kind IN ('session','user','node','user_vault')`, keeping rows, ids and the three
  existing triggers.
- Produces: `policy.Permission.SHARE`. `policy.vault_role(conn, user_id, vault_id) -> VaultRole | None` returns the
  owner, else the role of an `active` share whose grantee has `users.status = 'active'`, else `None`.
  `require`/`require_node` signatures unchanged.
- Test helper (in `backend/tests/conftest.py`): `make_share(db, vault_id, user_id, role, status='active') -> str`.

- [ ] **Step 1: Failing tests:** `test_migration_0007_from_schema_6` (kick_outbox rows and triggers survive; insert of
  `user_vault` accepted); `test_vault_role_from_active_share`; `test_inactive_share_statuses_grant_nothing`
  (parametrised over the six non-active statuses); `test_suspended_grantee_gets_nothing`; `test_editor_can_restore_a_version_but_not_from_trash`.
  `test_sharing_matrix.py` is a parametrised matrix over `{none, waiting, declined, expired, withdrawn, removed, left,
  viewer, editor, manager, owner, suspended-editor}` × the operations `get_tree`, `feed`, `apply_ops` (create, rename,
  move, delete, restore-from-trash), `empty_trash`, note read/versions/version restore, file content/versions/version
  restore/upload start/thumbnail PUT/thumbnail GET, `issue_batch` (mode), `validate` (mode). Expected outcomes come
  from the spec §4.1 table. Every denial must equal the response for a nonexistent id.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_policy.py tests/test_sync_schema.py tests/test_sharing_matrix.py -q"` → FAIL.
- [ ] **Step 3: Implement** the migration and `vault_role`, and change the two version-restore requirements.
- [ ] **Step 4: Run** → PASS; then `ch run "scripts/test-backend.sh -q"` → PASS.
- [ ] **Step 5: Mutation checks** (record in test-matrix §1): drop the share lookup from `vault_role`; count `waiting`
  as active; drop the grantee-status check; make `issue_batch` return `edit` for a viewer. Each must fail the matrix.
- [ ] **Step 6: Commit** `git commit -m "server: vault shares in the policy (schema 7); editors restore versions"`.

### Task 2: Server — invitations, people, leave and shared listing

**Files:**
- Create: `backend/src/knowledge_api/sync/shares.py`, `backend/src/knowledge_api/api_shares.py`
- Modify: `sync/tree.py` (`list_vaults`), `sync/models.py`, `schemas.py`, `api_sync.py` (`GET /vaults` query),
  `app.py` (router, service), `sync/maintenance.py` (expiry), `contracts/openapi.json`, `contracts/examples/sync/`
  (new examples for each new response)
- Test: new `backend/tests/test_sync_shares.py`, `test_api_shares.py`; `test_route_inventory.py`, `test_contracts.py`,
  `test_api_sync.py`

**Interfaces:**
- Consumes: Task 1 (`vault_shares`, `Permission.SHARE`, `make_share`).
- Produces `ShareService(db, audit, clock)`:
  `invite(actor_id, session_id, vault_id, email, role) -> None`;
  `withdraw(actor_id, session_id, vault_id, invitation_id) -> None`;
  `set_role(actor_id, session_id, vault_id, user_id, role) -> Person`;
  `remove(actor_id, session_id, vault_id, user_id) -> None`; `leave(user_id, session_id, vault_id) -> None`;
  `people(user_id, vault_id) -> PeopleView`; `my_invitations(user_id) -> list[Invitation]`;
  `accept(user_id, session_id, invitation_id) -> Vault`; `decline(user_id, session_id, invitation_id) -> None`;
  `expire(now) -> int`.
  Models: `Person(user_id, display_name, role, email: str | None)` (email only for owner/manager callers);
  `PendingInvitation(id, email, role, status, created_at)`; `PeopleView(people: list[Person], invitations:
  list[PendingInvitation] | None)`; `Invitation(id, vault_id, vault_name, from_name, role, created_at)`.
  `Vault` gains `owner_name: str`. `TreeService.list_vaults(user_id, include_shared: bool = False)`. `people` lists
  the owner plus `active` shares whose grantee account is `active` (suspended or deleted grantees are not shown).
- Routes (all `/v2`, `device_session` guard, route inventory entries):
  `GET /vaults?include=shared`; `GET /vaults/{vault_id}/people` (READ); `POST /vaults/{vault_id}/invitations` body
  `{email, role}` (SHARE; `202 {}`); `DELETE /vaults/{vault_id}/invitations/{invitation_id}` (SHARE; 204);
  `PUT /vaults/{vault_id}/people/{user_id}` body `{role}` (SHARE; 200 `Person`); `DELETE
  /vaults/{vault_id}/people/{user_id}` (SHARE; 204); `POST /vaults/{vault_id}/leave` (READ, non-owner; 204);
  `GET /invitations` (200 `{invitations}`); `POST /invitations/{id}/accept` (200 `{vault: VaultInfo}`);
  `POST /invitations/{id}/decline` (204). Inaccessible equals nonexistent (404, as today). Invitations visible only to
  the active account whose `users.email` matches; others get 404.
- Audit actions: `share.invited`, `share.accepted`, `share.declined`, `share.withdrawn`, `share.expired`,
  `share.role_changed`, `share.removed`, `share.left` (ids and roles only).
- Kicks: `set_role` (any change), `remove`, `leave` insert `user_vault` rows in their transaction (Task 3 delivers
  them).
- Maintenance runs `expire(now)` in its existing periodic pass.

- [ ] **Step 1: Failing tests:** `test_invite_response_is_identical_for_every_recipient` (unknown, pending, suspended,
  active, already-active; compare status and raw body); `test_invitation_visible_only_to_matching_primary_email`
  (an account with the email only on a second identity sees nothing); `test_invitation_waits_for_a_later_account_and_appears_only_once_it_is_active`
  (Review Focus 4); `test_invitation_expires_after_30_days`; `test_accept_makes_vault_listed_with_include_shared`;
  `test_listing_without_include_is_unchanged`; `test_decline_shows_declined_to_sharer_only`;
  `test_manager_can_grant_manager_and_remove_other_managers`; `test_nobody_changes_or_removes_the_owner`;
  `test_editor_and_viewer_cannot_share`; `test_people_shows_emails_and_invitations_to_owner_and_managers_only`;
  `test_role_change_remove_and_leave_queue_user_vault_kick`; `test_invite_rate_limit_20_per_hour`;
  `test_share_audit_events_carry_no_email`; `test_reinvite_after_decline_creates_a_new_waiting_invitation`;
  `test_people_lists_only_active_grantees_with_active_accounts`; route inventory and contract examples.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_shares.py tests/test_api_shares.py tests/test_route_inventory.py tests/test_contracts.py tests/test_api_sync.py -q"` → FAIL.
- [ ] **Step 3: Implement**; regenerate `contracts/openapi.json` (`python -m knowledge_api.cli openapi` inside the test
  image) and update `docs/api-contract.md` per its "Changing the contract" checklist.
- [ ] **Step 4: Run** → PASS; `ch run "scripts/test-backend.sh -q"` → PASS.
- [ ] **Step 5: Mutation checks:** match `identities.email` instead of `users.email`; skip the owner-protection rule;
  return the invitation id for a new invitation only. Each must fail.
- [ ] **Step 6: Commit** `git commit -m "server: invitations, people, leave and the shared vault listing"`.

### Task 3: Server + sync server — per-person, per-vault kicks

**Files:**
- Modify: `backend/src/knowledge_api/sync/kicks.py`, `sync/sync_client.py`, `feed_ws.py` (`_FeedConnection.vault_id`,
  `close_matching('user_vault', …)`), `internal_api.py` (`/internal/passes/validate` returns `{mode, vault_id}`),
  `sync/passes.py` (`validate` returns mode and vault id); `services/sync-server/src/kapi.ts`, `server.ts`
  (`SyncContext.vaultId`, `kick('user_vault', …)`), `internal.ts` (`KickKind`; the internal kick route accepts the new kind)
- Test: `backend/tests/test_sync_kicks.py`, `test_feed_ws.py`, `test_internal_api.py`, `test_sync_passes.py`;
  `services/sync-server/tests/server.test.ts`, `kapi.test.ts`

**Interfaces:**
- Consumes: Task 2's queued `user_vault` rows.
- Produces: `PassService.validate(...) -> tuple[PassMode, str] | None` (mode, vault id). Internal response
  `{"mode": "read"|"edit", "vault_id": "<32hex>"}`, and the sync server's `kapi.validatePass` returns `{mode,
  vaultId}`. `KickKind` adds `'user_vault'` with id `"{userId}:{vaultId}"`. A sync-server `user_vault` kick
  terminates matching connections with the existing `KICKED` close (4403 `access-revoked`), revokes matching pending
  admissions, and calls no `rememberDenied`. Feed sockets with matching `(user_id, vault_id)` close with the existing
  unauthorized code.

- [ ] **Step 1: Failing tests:** Python `test_user_vault_kick_closes_only_that_vault_feed`;
  `test_validate_returns_vault_id`; `test_user_vault_drained_to_sync_server`. Sync server: `user_vault kick closes the
  user's connections in that vault only`; `user_vault kick leaves the user's other vault connected and admissible`
  (Review Focus 1: a fresh pass for the other vault is admitted at once, and a fresh read pass for the same vault is
  admitted at once after a downgrade); `pending admission in the kicked vault is revoked`; `downgraded edit pass
  reconnects read-only`. Bound: `kick reaches connections within 5 s of the commit` (fake clock through
  `drain_kicks`).
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_kicks.py tests/test_feed_ws.py tests/test_internal_api.py tests/test_sync_passes.py -q"` and `ch run "scripts/plugin.sh --filter @akashic-records/sync-server test"` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both → PASS; `ch run "scripts/test-backend.sh -q"` and `ch run "scripts/plugin.sh check"` → PASS.
- [ ] **Step 5: Mutation checks:** drop the `user_vault` enqueue on downgrade; make the sync server kick by user
  instead of user and vault. Each must fail.
- [ ] **Step 6: Commit** `git commit -m "kicks: user_vault closes one person's connections to one vault"`.

### Task 4: Plugin — contract, API, binding fields and opening a shared vault

**Files:**
- Modify: `plugins/core/src/sync/contract.ts`, `sync/api.ts`, `sync/store.ts` (`Binding`), `ui/BindModal.ts`,
  `main.ts` (`openBindModal` lists with `include=shared`; empty-vault check)
- Test: `plugins/core/tests/syncApi.test.ts`, `syncStore.test.ts`, `syncBinding.test.ts`, `syncUi.test.ts`

**Interfaces:**
- Consumes: Task 2's routes and shapes.
- Produces: parsers and `SyncApi` methods `listVaults({ includeShared }: { includeShared: boolean })`, `people(vaultId)`,
  `invite(vaultId, email, role)`, `withdrawInvitation(vaultId, id)`, `setRole(vaultId, userId, role)`,
  `removePerson(vaultId, userId)`, `leave(vaultId)`, `myInvitations()`, `acceptInvitation(id)`,
  `declineInvitation(id)`. Types `Person { userId: string; displayName: string; role: VaultRole; email: string | null }`,
  `PeopleView { people: Person[]; invitations: PendingInvitation[] | null }`, `PendingInvitation { id; email; role;
  status; createdAt }`, `Invitation { id; vaultId; vaultName; fromName; role; createdAt }`.
  `VaultInfo.ownerName: string` (absent from an older server ⇒ `''`).
  `Binding` gains optional `role?: VaultRole`, `ownerName?: string`, `rescueFolder?: string`; absent ⇒ an owned
  vault with today's behaviour (no IndexedDB version bump unless the store requires one). `isSharedBinding(binding)
  => binding.role !== undefined && binding.role !== 'owner'`.
- `BindModal` shows "Shared with you" (vault name, owner, role) beneath the user's own vaults. Choosing one in a vault
  that has anything besides `.obsidian/` shows the refusal copy and binds nothing. Binding a shared vault never runs
  the import/upload plan.

- [ ] **Step 1: Failing tests:** each new parser accepts its contract example and rejects malformed input; `listVaults
  sends include=shared only when asked`; `binding a shared vault into a non-empty vault is refused`; `binding a shared
  vault into an empty vault stores role and owner and plans no uploads`; `a stored binding without role loads as
  owned`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh check"` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: sharing contract and API; open a shared vault into an empty vault"`.

### Task 5: Plugin — viewer mode and the rescue folder

**Files:**
- Create: `plugins/core/src/sync/roleGate.ts`
- Modify: `sync/engine.ts` (route every `LocalChange` through the gate before `tree.onLocalChange`), `sync/files.ts`
  (the S11 single upload entry refuses rescue paths; viewer bindings never announce or post thumbnails),
  `sync/editor.ts` (read-only compartment), `sync/tree.ts` (create path refuses rescue paths)
- Test: new `plugins/core/tests/syncRoleGate.test.ts`; `syncEngine.test.ts`, `syncEditor.test.ts`, `syncFiles.test.ts`

**Interfaces:**
- Consumes: Task 4 `Binding.role`, `Binding.rescueFolder`, `isSharedBinding`.
- Produces: `class RoleGate { constructor(deps: { adapter; tree; store; notice; clock }); role(): VaultRole;
  setRole(role: VaultRole): void; rescueFolder(): string; isRescuePath(path: string): boolean;
  admit(change: LocalChange): Promise<'pass' | 'handled'>; rescue(path: string, bytes: Uint8Array | string): Promise<string> }`.
  The rescue copy is named `<rescueFolder>/<basename> (<YYYY-MM-DD HH-mm>)<ext>`, with ` 2`, ` 3`… if taken.
  `chooseRescueFolder(rootNames: string[]) -> string` follows the Global Constraints order and is recorded in the
  binding at bind time. When a remote node arrives at the rescue folder's path, the gate renames the local rescue
  folder to the next free name and records it.
- Viewer behaviour in `admit`: modified shared file → rescue the local bytes, then restore the synced content;
  created file → move into the rescue folder; rename/move → rename back; delete → restore from the synced state
  (download for files, synced text for notes). Changes under the rescue folder always return `'handled'` (never
  synced). Editor/manager/owner → `'pass'`, except rescue paths.
- Editor: `EditorState.readOnly` + `EditorView.editable` in a `Compartment`, reconfigured by `setRole` without
  reopening the note.

- [ ] **Step 1: Failing tests:** `viewer edit is rescued and the shared note restored`; `viewer-created file moves to
  the rescue folder`; `viewer rename, move or delete of a shared file is undone locally` (Review Focus 3);
  `rescue folder never syncs, even after an upgrade to editor`; `rescue folder name avoids a shared root entry`;
  `a remote node at the rescue path renames the local rescue folder`; `viewer binding sends no thumbnails or
  announcements`; `editor becomes read-only in place when the role drops to viewer`; `owned bindings are unaffected`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh check"` → FAIL → implement → PASS.
- [ ] **Step 5: Mutation check:** remove the rescue-path refusal from the upload entry; the test must fail.
- [ ] **Step 6: Commit** `git commit -m "plugin: viewer mode and the local-only rescue folder"`.

### Task 6: Plugin — role changes and losing access

**Files:**
- Create: `plugins/core/src/sync/access.ts`
- Modify: `sync/engine.ts` (feed connect/reconnect and refusals call the monitor), `sync/docs.ts` (a 4403
  `access-revoked` on a shared binding defers to the monitor), `sync/tree.ts` and `sync/files.ts` (a `not_found`
  refusal on a shared binding asks the monitor before treating it as a conflict), `main.ts` (unbind on loss)
- Test: new `plugins/core/tests/syncAccess.test.ts`; `syncEngine.test.ts`, `syncDocs.test.ts`

**Interfaces:**
- Consumes: Task 4 `listVaults({ includeShared: true })`; Task 5 `RoleGate.setRole`/`rescue`.
- Produces: `class AccessMonitor { check(reason: 'feed' | 'refusal' | 'kick'): Promise<'unchanged' | 'changed' |
  'lost'> }`, single-flight. `'changed'` → `RoleGate.setRole`, live documents reconnect for the new pass mode, and
  unsent local edits refused under the new role are rescued. `'lost'` (the vault is absent from the shared listing
  while the session is valid) → stop sync, show "{owner} stopped sharing {vault} with you" (or "You left {vault}"
  after a leave), move synced files to Obsidian's trash through `obsidianAdapter`'s existing trash path, keep the
  rescue folder, clear the binding. Runs at most once per binding.

- [ ] **Step 1: Failing tests:** `role re-read on every feed reconnect`; `upgrade switches editors to editable and
  reconnects edit passes`; `downgrade with queued edits on several nodes rescues each one` (Review Focus 2);
  `removal trashes synced files, keeps the rescue folder and unbinds`; `an offline device takes the access-lost path
  on its next contact` (Review Focus 5: one notice, no refusal loop); `kick on an owned binding keeps today's
  behaviour`; `leaving uses the left wording`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh check"` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: follow role changes; losing access trashes the shared files"`.

### Task 7: Plugin UI — share dialog, people, invitations, leave

**Files:**
- Create: `plugins/core/src/ui/ShareModal.ts`, `plugins/core/src/sync/invitations.ts`
- Modify: `ui/SyncSection.ts` (settings rows), `ui/SettingsTab.ts`, `main.ts` (command "Share this vault…",
  invitation poller lifecycle)
- Test: new `plugins/core/tests/shareModal.test.ts`, `invitations.test.ts`; `settingsTab.test.ts`

**Interfaces:**
- Consumes: Task 4 API; Task 6 `AccessMonitor` (after Leave).
- Produces: `ShareModal` (invite by email + role; people list with role change and remove for owner/manager; waiting and
  declined rows with withdraw; the "copies can't be recalled" line). `InvitationPoller` (`start()`, `stop()`,
  `checkNow()`; startup, settings open, `INVITATION_POLL_MS`; a notice once per new invitation id). Settings rows:
  "People with access" (opens the modal; owner/manager only), "Invitations" (accept / decline each), and for a shared
  binding the header line plus a "Leave" button (confirm first). After Accept, the row offers "Open in an empty vault"
  instructions; it doesn't bind the current vault.
- UI follows the declarative-settings rules in `SettingsTab.ts`: rows read state inside `render`.

- [ ] **Step 1: Failing tests:** `share modal invites and shows the waiting row`; `share actions hidden for editors and
  viewers`; `owner row has no role or remove controls`; `poller notifies once per new invitation`; `accept and decline
  call the API and refresh`; `leave asks to confirm, then runs the access-lost path with the left wording`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh check"` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: share dialog, people with access, invitations and leave"`.

### Task 8: Sync server + plugin — verified cursor names

**Files:**
- Modify: `services/sync-server/src/server.ts` (`beforeHandleMessage` awareness check), `plugins/core/src/sync/editor.ts`
  (local state `user: { uid, name, color }`), new `plugins/core/src/sync/presence.ts`
- Test: `services/sync-server/tests/server.test.ts`; new `plugins/core/tests/syncPresence.test.ts`

**Interfaces:**
- Consumes: Task 3 `SyncContext.userId`; Task 4 `people(vaultId)`.
- Produces: the sync server drops an awareness message from a connection if any non-null state in it lacks
  `user.uid === context.userId`. Other message types are untouched. `class Presence { constructor(people: () =>
  Promise<Person[]>); normalise(awareness: Awareness): () => void }` rewrites each remote state's `user.name` and
  `user.color` from the people list by `uid` (unknown uid → "Someone"; colour derived from uid) before the view renders.
  The people list is refreshed on binding start and on each feed reconnect. On owned unshared vaults the label is the
  device name, as today.

- [ ] **Step 1: Failing tests:** sync server `awareness with another user's uid is dropped`; `awareness with own uid is
  relayed`; `read-only connections still relay awareness`. Plugin `remote label comes from the people list, not the
  state's name`; `unknown uid shows Someone`; `colour is stable per person`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh check"` → FAIL → implement → PASS.
- [ ] **Step 5: Mutation check:** remove the uid comparison; the sync-server test must fail.
- [ ] **Step 6: Commit** `git commit -m "presence: server-verified cursor identity, names from the people list"`.

### Task 9: Headless end-to-end with two accounts

**Files:**
- Modify: `scripts/e2e.sh` (a second active member account; the e2e join mode or the admin CLI approves it),
  new `plugins/core/tests/e2e/sharing.test.ts`
- Test: `ch run scripts/e2e.sh`

**Interfaces:**
- Consumes: Tasks 1–8. Two headless clients (owner A, friend B) on the real containers, as `live.test.ts` does.

- [ ] **Step 1: Failing scenarios** (the spec §6.5 sequence): A invites B's email and an unknown email (same
  response); B accepts and binds into an empty vault; concurrent edits converge and B's label on A is B's display
  name; A downgrades B mid-edit → B's late edit is not stored and is in B's rescue folder, B reconnects read-only; A
  removes B → B's connections close within 5 s and B's files go to trash; B's other (own) vault keeps syncing
  throughout. Each scenario name is a log canary, and the existing log scans must stay clean (no emails, tokens or
  content).
- [ ] **Step 2–4:** `ch run scripts/e2e.sh` → FAIL → fix → PASS.
- [ ] **Step 5: Commit** `git commit -m "e2e: whole-vault sharing across two accounts"`.

### Task 10: Documentation and deployment preparation

**Files:**
- Modify: `docs/decisions.md` (ADR-017: whole-vault sharing, invitations matched on `users.email`, `user_vault`
  kicks without denial, local-only rescue folder, listing gated by `include=shared`), `docs/test-matrix.md` (§1
  mutation rows from Tasks 1–3, 5, 8; new §9 "Whole-vault sharing (milestone 3A)" with deployment checks — migration
  0007 counts, kick_outbox rows carried, `/v2/vaults` unchanged without the query — and device rows S1–S7 from the spec
  §7 with the server evidence to collect), `docs/deployment-runbook.md` (schema 7, backup first, gateway unchanged),
  `README.md` (sharing disclosure: shared vaults' storage counts against the owner; copies can't be recalled),
  `HANDOFF.md`
- Test: `ch run scripts/check.sh` → green (backend, plugin incl. sync server, e2e, compose safety)

- [ ] **Step 1:** write the docs; **Step 2:** `ch run scripts/check.sh` → PASS; **Step 3: Commit**
  `git commit -m "docs: ADR-017, 3A device matrix and runbook"`.
