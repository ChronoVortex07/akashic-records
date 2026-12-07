# Milestone 3R-1 — Akashic Folders (Roots, Multi-Root Engine, New UI) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sync and sharing move from "this Obsidian vault is a server vault" to **Akashic folders and files** that live
anywhere in an ordinary vault next to local files. In 3R-1 a person can make a local folder or file Akashic, keep it on
all their devices, move things freely inside it, carve local space out of it, stop syncing it on one device, and see
sync state in a new panel, the explorer, the note header and the status bar. An existing vault migrates in place
with no re-upload or re-download. 3A's whole-root sharing keeps working.

**Architecture:** On the server, today's `vaults` rows become **roots** (schema 8 adds `kind`, a root-level trash and a
per-root minimum client revision). A per-user **placements** table and a per-user **account feed** carry
where each root sits and which roots a person has. **One multiplexed WebSocket** replaces the one-socket-per-vault feed.
The existing tree, document, file, share and pass machinery stays per root, unchanged, and keeps the `vault_id` names
internally. In the plugin, a per-vault **registry** lists the roots this Obsidian vault holds. Each root keeps its own
existing `LocalStore`, so the migrated root reuses the legacy database untouched and migration copies nothing. A
`PlacementIndex` and `PlacedRootAdapter` translate between vault paths and root-relative paths. A `ChangeRouter`
classifies every vault event before any root sees it. `SyncEngine` runs one `RootRuntime` per held root (today's
per-binding machinery) on a shared doc socket, a shared `FeedHub`, and a shared `TransferLane` that never blocks
note text.

**Tech Stack:** unchanged (Python 3/FastAPI/SQLite, Hocuspocus 4.9.0 relay, TypeScript plugin, vitest, pytest; no new
dependencies).

**Spec:** `docs/superpowers/specs/2026-12-07-akashic-folders-design.md` (owner-approved 2026-12-07) §5–§8 and the
3R-1 row of §9, with the planning rulings below. UI reference: the mockups in
`docs/superpowers/specs/2026-12-07-akashic-folders-mockups/` (inline styles are reference only; implement with classes).
The platform design and the 3A spec (`2026-12-05-m3-sharing-design.md`) still apply where these don't change them.

**Branch:** `akashic-3r1` (from `main` `4ea3319`). Ledger: `.superpowers/sdd/2026-12-07-3r1-akashic-folders/` (git-ignored; the
code maps `map-A..D-report.md` there carry `path:line` references for every module named below).

**Planning rulings (owner, 2026-12-07):** P1: moving an item **out** of an Akashic folder into a local folder (it
would become its own root) moves to **3R-2** with the split machinery. In 3R-1 every drag out of an Akashic folder,
or between two Akashic folders, **moves back** with one notice. P2: **Make local** (§5.2) **is in 3R-1**.

## Global Constraints

- Everything in the 2B/2B.1/2B.2/3A plans' Global Constraints still holds. That covers Docker-only scripts through
  `ch run`, `filterwarnings = error`, TS 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, and 32-hex ids. Logs
  carry ids only, never emails, names, paths, tokens or content. New files get `a+r`. Every route has one guard and a
  route-inventory entry. Mutation-check each security control and record it in `docs/test-matrix.md` §1.
- **Names:** server keeps the `vaults` table and every internal `vault_id`; new public surfaces say **root**
  (`RootInfo`, `/v2/roots`, `root_id`). A root is one `vaults` row. `kind ∈ {'folder','file'}`.
- **Revisions:** `API_REVISION` 5 → **6**. The 3R plugin sends **`X-Akashic-Client-Revision: 6`** on every HTTP request
  and as the WS subprotocol `akashic.client-revision.6`. Missing = revision 5. A root with
  `min_client_revision` above the caller's revision answers **426 `update_required`** on tree, ops, feed, uploads,
  passes and feed subscription. `GET /v2/vaults` (old clients) omits roots whose `min_client_revision` > 5. File roots
  get `min_client_revision = 6` at creation.
- **Root trash:** owner only; `deleted_at`, `purge_after = deleted_at + 30 days`; a trashed root is invisible to every
  policy call (one change in `vault_role`), listed only in the owner's root trash; restore by the owner within 30 days.
  Maintenance purges after `purge_after`.
- **Account feed:** per-user sequence, kinds `root.added`, `root.updated`, `root.removed`, `placement.changed`, written
  in the same transaction as the change, published after commit. **No invitation events** (a per-invite event would
  break 3A's "every branch does the same queries" rule); invitations stay polled. Retention like the root feed; a pruned
  cursor answers `reset`.
- **Multiplexed feed:** `WS /v2/feed/ws`, subprotocol `akashic.feed.v2` (+ the existing bearer subprotocol). Client →
  server: `{"type":"subscribe","root_id"}`, `{"type":"unsubscribe","root_id"}`. Server → client:
  `{"type":"seq","root_id","seq"}`, `{"type":"account","seq"}`, `{"type":"denied","root_id"}` (byte-identical for an
  unknown, trashed or forbidden root), `{"type":"revoked","root_id"}` (a `user_root` kick on a subscribed root),
  `{"type":"ping"}`. At most **512** subscriptions per socket; a malformed frame closes with **4400**. The old per-vault
  socket stays for old clients.
- **Kicks:** `user_vault` becomes **`user_root`** (same `"{user_id}:{root_id}"` target; migration rewrites existing
  outbox rows; the relay accepts `user_vault` as an alias). It still installs no 300-s denial.
- **Placements:** one row per `(user_id, root_id)` with a vault-relative `path` (`''` = the vault's top). The path never
  affects access and is never visible to anyone but its user. A device whose vault cannot use the account path (taken,
  or another root already sits at `''`) places the root at a keep-both name (`{name}`, then `{name} (2)`, …) and keeps
  that local path without rewriting the account row.
- **Plugin storage:** registry DB **`akashic-records-vault:{installId}`** (roots held, local items, download modes,
  account cursor, flags). Each root keeps a full `LocalStore`: the migrated root keeps the legacy name
  `akashic-records-sync:{installId}`, and new roots use `akashic-records-sync:{installId}:{rootId}`. Stop syncing /
  removal deletes only that root's database.
- **Always local** (never routed to any root): the config dir, `.trash`, `Akashic Records backups`, the top-level
  `Shared with me` folder itself (its children are placements), and every path in the registry's local items (Make
  local). The 3A rescue folder rules are unchanged, per root.
- **Download modes (per device, per folder, stored in the registry):** `available-offline` (desktop default) and
  `notes-downloaded` (mobile default: note text always, other files placeholders until opened or embedded on screen).
  Inherited by folder node id. *Online only* is 3R-3.
- **Accepted shares** are placed at `Shared with me/{owner} · {name}` (keep-both suffix on collision). No empty-vault
  rule anywhere.
- **Moves (3R-1):** within one root = ordinary tree move. Local → into a root = create in that root. A root's top moved
  elsewhere = placement only (own root renamed in place also renames the root). Out of a root, or root A → root B,
  **moves back** (plugin renames it back) with one notice `Moved ‘{name}’ back to ‘{root}’.` Deleting a root's top:
  owner → root trash; grantee → confirmation *Leave* / *Move back* (Move back re-downloads).
- **Copy (sentence case, no helper text anywhere):** menu items `Make it an Akashic folder`, `Share…`,
  `Notes downloaded, files on open`, `Available offline`, `Version history`, `Show transfers`, `Stop syncing`,
  `Make local`; confirmations `Stop syncing ‘{name}’ on this device?` (+ `{n} files not downloaded here will be removed.`
  when n > 0), `Make ‘{name}’ local? It leaves your other devices and everyone it's shared with.`, `Leave ‘{name}’?`;
  first-vault modal title `Add your Akashic folders` with one checkbox per root and a toggle `Add new items
  automatically` (default on); update notice `Update Akashic Records to open ‘{name}’.`
- Old clients (0.5.0-beta.2, directory 0.1.1) keep working on untouched folder roots.
- Release: BRAT beta **`0.6.0-beta.1`** (Task 13 prepares it; publishing and the schema-8 roll are owner-approved
  deploy steps).

## Review Focus

1. **A local file beside or inside an Akashic folder is edited, renamed or deleted.** That covers a sibling of a
   placement, anything inside a Make-local item, `Shared with me/` itself and the config dir. Nothing reaches any root.
   Test: Task 6 `local paths never route to a root`.
2. **Upgrading a device mid-sync.** A 0.5 binding with queued ops, an open upload, placeholders and an unacked note
   update starts 0.6: the migrated root resumes from the same cursor and journals. Apart from catch-up, zero uploads,
   downloads, creates or deletes go to the API. Test: Task 7 `migrated binding resumes with no transfers`.
3. **Two old vaults of one account are both placed at `''`.** Adding both to one new vault puts the second at its
   keep-both name, and neither overwrites the other. Test: Task 8 `second root at the top lands at its name`.
4. **The owner trashes a root while another device has unsynced edits in it.** The other device keeps those edits in
   its rescue folder before trashing the root's files, and restore brings the root back. Test: Task 8
   `root removed with unsynced edits rescues first`.
5. **A person who lost access to a root learns nothing more about it.** Subscribing answers `denied` exactly as for an
   unknown id, and their account sequence has no gaps from other people's changes. Test: Task 3
   `denied is identical for unknown, trashed and forbidden roots` and Task 2 `account sequence is per user`.

---

### Task 1: Server — schema 8, roots, root trash, client-revision gate

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0008_roots.sql`, `backend/src/knowledge_api/sync/roots.py`,
  `backend/src/knowledge_api/api_roots.py`, `backend/tests/test_sync_roots.py`
- Modify: `__init__.py` (API_REVISION 6), `errors.py` (`UPDATE_REQUIRED = "update_required"`, status 426),
  `schemas.py` (`RootInfo`, `RootsResponse`, `CreateRootRequest`, `RenameRootRequest`), `sync/policy.py`
  (`vault_role` returns None for a trashed root), `sync/tree.py` (`list_vaults` filter), `sync/maintenance.py` (purge),
  `guards.py`/`app.py` (client revision on request state), `api_sync.py`/`api_files.py` (revision gate),
  `sync/passes.py` (gate in `issue_batch`/`validate`), `tests/test_sync_schema.py`, `tests/test_route_inventory.py`,
  `contracts/openapi.json` (regenerated)

**Interfaces:**
- Produces: `RootService(database, clock, notifier, account_feed=None)` with `create_root(user_id, session_id, *,
  root_id, name, kind) -> tuple[Root, bool]` (idempotent like `create_vault`),
  `list_roots(user_id) -> list[RootInfo]` (owned + active direct grants, not trashed),
  `rename_root(user_id, root_id, name)` (owner/manager), `trash_root(user_id, session_id, root_id)` (owner),
  `restore_root(user_id, session_id, root_id)` (owner), `list_root_trash(user_id) -> list[RootInfo]`.
  `client_revision(request) -> int`; `require_root_revision(conn, root_id, revision)` raises `UPDATE_REQUIRED`.
  `RootInfo = {id, name, kind, role, owner_name}`. Routes: `GET/POST /v2/roots`, `PATCH /v2/roots/{root_id}`,
  `POST /v2/roots/{root_id}/trash`, `POST /v2/roots/{root_id}/restore`, `GET /v2/roots/trash`.
- Task 2 hooks `account_feed` into every RootService mutation; Task 3 uses the gate for subscriptions.

- [ ] **Step 1: Write the failing tests.** `test_migration_0008_from_schema_7`: every pre-roll row of `vaults`,
  `nodes`, `documents`, `versions`, `vault_shares`, `vault_feed_state`, `feed_events`, `uploads`, `thumbnails`,
  `kick_outbox`, plus `sqlite_sequence`, is identical after; new columns read `kind='folder'`, `min_client_revision=0`,
  `deleted_at IS NULL`; pending `user_vault` outbox rows now read `user_root` with the same id/target; `integrity_check` ok,
  `foreign_key_check` empty. `test_sync_roots.py`: `create_root` idempotent on the same id/name/kind, conflict on a
  different one; a file root gets `min_client_revision == 6`; `list_roots` excludes trashed roots and roots of a
  suspended owner; `trash_root` by a manager/editor/viewer → `NotVisible`; after trash, tree/feed/ops/passes/uploads on
  that root answer not-found for the owner and grantees; `restore_root` within 30 days restores everything;
  `maintenance purges a trashed root after 30 days` (nodes, versions, shares gone; blobs left to GC; owner quota
  recomputed). `test_api_sync.py`: `GET /v2/vaults` omits a file root and a trashed root;
  `old client gets update_required on a revision-6 root` across tree, ops, feed, uploads and passes (426,
  `update_required`) while `X-Akashic-Client-Revision: 6` succeeds; a non-integer header → 400 `validation_failed`.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_schema.py tests/test_sync_roots.py tests/test_api_sync.py -q"` → the new tests fail.
- [ ] **Step 3: Implement.** 0008 uses `ALTER TABLE vaults ADD COLUMN` for `kind TEXT NOT NULL DEFAULT 'folder'
  CHECK (kind IN ('folder','file'))`, `deleted_at`, `deleted_by_session`, `purge_after`,
  `min_client_revision INTEGER NOT NULL DEFAULT 0`. It rebuilds `kick_outbox` to allow `user_root`, using the 0007
  rebuild pattern that preserves ids and the AUTOINCREMENT high-water mark, then `UPDATE … SET kind='user_root' WHERE
  kind='user_vault'`. Route-level rename only; services keep `vault_id`. Trash/restore enqueue `user_root` kicks for
  every active grantee **and** the owner, in the same transaction, with an audit `root.trashed` / `root.restored`.
- [ ] **Step 4: Run** the Step 2 command → pass; then `ch run "scripts/test-backend.sh -q"` → all pass.
- [ ] **Step 5: Mutation checks** (record in test-matrix §1): drop the trashed-root branch in `vault_role`; skip the
  revision gate on one route; let a manager trash. Each must fail a named test.
- [ ] **Step 6: Commit** `server: schema 8 roots — kind, root trash, client-revision gate`.

### Task 2: Server — placements and the account feed

**Files:**
- Create: `backend/src/knowledge_api/sync/placements.py`, `backend/src/knowledge_api/sync/account_feed.py`,
  `backend/src/knowledge_api/api_account.py`, `backend/tests/test_sync_placements.py`, `backend/tests/test_account_feed.py`
- Modify: `0008_roots.sql` (same migration, still unreleased: `placements`, `account_feed_state`,
  `account_feed_events`), `sync/roots.py`, `sync/shares.py` (accept/remove/leave/role change emit events),
  `sync/maintenance.py` (account feed retention), `schemas.py`, `sync/feed_notify.py` (account channel), route inventory

**Interfaces:**
- Produces: tables `placements(user_id, root_id, path, updated_at, PRIMARY KEY(user_id, root_id))` (FK root ON DELETE
  CASCADE), `account_feed_state(user_id PRIMARY KEY, sequence, prune_watermark)`,
  `account_feed_events(user_id, seq, kind, root_id, at, PRIMARY KEY(user_id, seq))`.
  `AccountFeed.append(conn, user_id, kind, root_id) -> int`; `AccountFeed.page(user_id, after, limit=500) ->
  AccountFeedPage {events: [{seq, kind, root_id, root: RootInfo | None, placement: str | None}], cursor, reset}`
  (`root` filled for added/updated when still visible; `placement` for `placement.changed`).
  `FeedNotifier.publish_account(user_id, seq)`.
  `PlacementService.list(user_id) -> list[{root_id, path}]`, `put(user_id, root_id, path)` (root must be visible to
  the user; path validated with the shared name rules per segment, `''` allowed), `delete(user_id, root_id)`.
  Routes: `GET /v2/placements`, `PUT /v2/placements/{root_id}`, `DELETE /v2/placements/{root_id}`,
  `GET /v2/account/feed?after=&limit=`.
- Event sources: `create_root` → `root.added` (owner); `rename_root`, role change → `root.updated` (everyone who sees it);
  `trash_root`, removal, leave → `root.removed` (each affected user); `restore_root`, accept → `root.added`; placement
  put/delete → `placement.changed` (that user only).

- [ ] **Step 1: Write the failing tests.** `account sequence is per user`: user A's events never advance user B's
  sequence, and B's page shows consecutive seqs only. `placement path is private`: B (a grantee) cannot read or infer
  A's placement through any route. `put placement on an invisible root is not-found` (identical to an unknown id).
  `root.removed reaches every grantee and the owner on trash`; `accept adds root.added for the accepter only`;
  `role change emits root.updated with the new role`; `pruned cursor answers reset`; events written in the mutation's
  transaction (a forced failure after the append leaves no event); publish happens after commit.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_placements.py tests/test_account_feed.py tests/test_sync_shares.py -q"` → fail.
- [ ] **Step 3: Implement** per Interfaces; reuse the root feed's prune/reset logic and `FeedNotifier` waiters.
- [ ] **Step 4: Run** Step 2 → pass; full backend suite → pass.
- [ ] **Step 5: Mutation checks:** global instead of per-user sequence; placement readable by a grantee; event outside
  the transaction.
- [ ] **Step 6: Commit** `server: placements and per-user account feed`.

### Task 3: Server + relay — one multiplexed feed socket, `user_root` kicks

**Files:**
- Create: `backend/src/knowledge_api/feed_mux.py`, `backend/tests/test_feed_mux.py`
- Modify: `feed_ws.py` (shared registry: `FeedSockets` tracks mux connections; `close_matching('user_root', …)` sends
  `revoked` and drops one subscription), `sync/kicks.py`, `sync/shares.py` (`_kick` → `user_root`), `guards.py`
  (`akashic.feed.v2`), `internal_api.py` (`/internal/passes/validate` returns `root_id`),
  `services/sync-server/src/{internal,kapi,server}.ts` (`KickKind` gains `user_root`, `user_vault` alias; `vaultId` →
  `rootId`), their tests, route inventory

**Interfaces:**
- Produces: `WS /v2/feed/ws` per Global Constraints; on connect it sends `{"type":"account","seq":current}`. Each
  `subscribe` re-checks read permission and the client-revision gate inside the registration discipline of
  `feed_ws.py` (pre- and post-registration checks). It answers either `{"type":"seq","root_id","seq":current}` or
  `denied`; `update_required` answers `denied` too (the HTTP catch-up tells the client why). Session/user kicks close
  the socket; `user_root` sends `revoked` and unsubscribes only that root. Caps: 4 sockets per session (unchanged),
  512 subscriptions per socket (513th → `denied`).

- [ ] **Step 1: Write the failing tests** (`test_feed_mux.py`, using the `FeedCase` helpers): `one socket carries many
  roots` (3 roots, a mutation in each → three tagged `seq` frames); `denied is identical for unknown, trashed and
  forbidden roots` (byte-equal frames; same code path); `user_root kick revokes one subscription and keeps the others`;
  `session kick closes the socket`; `malformed frame closes 4400`; `513th subscription is denied`;
  `subscribe racing a removal yields denied, never seq`; `account frame on a placement change`. Relay
  (`services/sync-server/tests/server.test.ts`): `user_root kick closes that root's documents only`, `user_vault alias
  still kicks`, `validate returns root_id`.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_feed_mux.py tests/test_feed_ws.py tests/test_sync_kicks.py tests/test_internal_api.py -q"` and `ch run "scripts/plugin.sh --filter @akashic-records/sync-server test"` → fail.
- [ ] **Step 3: Implement.** Keep the old per-vault socket route working (old clients) and share the 1,024 global cap.
- [ ] **Step 4: Run** Step 2 → pass; full backend + sync-server suites → pass.
- [ ] **Step 5: Mutation checks:** `user_root` closing the whole socket; a distinguishable denial for forbidden roots;
  subscribe without the post-registration recheck.
- [ ] **Step 6: Commit** `server+relay: multiplexed feed socket; user_root kicks`.

### Task 4: Plugin — contracts and API client for roots, placements, account feed, mux frames

**Files:**
- Create: `contracts/examples/sync/roots/*.json`, `contracts/examples/sync/feed-v2/*.json` (valid + invalid fixtures),
  `plugins/core/src/sync/rootsContract.ts`
- Modify: `plugins/core/src/sync/api.ts`, `plugins/core/src/client/contract.ts` (`CLIENT_REVISION = 6`,
  `CLIENT_REVISION_HEADER = 'X-Akashic-Client-Revision'`), `plugins/core/src/sync/contract.ts` (error code
  `update_required`), `backend/tests/test_contracts.py` (fixtures validated by the server models),
  `plugins/core/tests/syncApi.test.ts`

**Interfaces:**
- Produces (in `api.ts`): `listRoots(): Promise<RootInfo[]>`, `createRoot(id, name, kind)`, `renameRoot(id, name)`,
  `trashRoot(id)`, `restoreRoot(id)`, `listRootTrash()`, `listPlacements(): Promise<Placement[]>`,
  `putPlacement(rootId, path)`, `deletePlacement(rootId)`, `getAccountFeed(after): Promise<AccountFeedPage>`; every
  request carries the revision header. `rootsContract.ts`: `parseRootInfo`, `parseAccountFeedPage`,
  `parseMuxServerFrame(data): MuxServerFrame | null` (unknown `type` → null, never throws),
  `muxSubscribe(rootId)`, `muxUnsubscribe(rootId)`. `SyncApiError.code === 'update_required'` is distinguishable.

- [ ] **Step 1: Write the failing tests:** every new fixture is accepted by both the plugin parser and the Pydantic
  model, and every invalid fixture is rejected by both. `parseMuxServerFrame` returns null for an unknown type and for
  missing fields. The revision header appears on every `SyncApi` request (`scripted` transport records headers).
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncApi.test.ts"` and the contract test → fail.
- [ ] **Step 3: Implement.** Mirror the server models by hand, as the existing contract does.
- [ ] **Step 4: Run** → pass. **Step 5: Commit** `plugin: roots, placements, account feed and mux contracts`.

### Task 5: Plugin — registry store, zero-copy migration, placements and the placed adapter

**Files:**
- Create: `plugins/core/src/sync/registry.ts`, `plugins/core/src/sync/placements.ts`,
  `plugins/core/src/sync/placedAdapter.ts`, `plugins/core/tests/syncRegistry.test.ts`,
  `plugins/core/tests/syncPlacements.test.ts`
- Modify: `plugins/core/src/sync/paths.ts` (`isAlwaysLocal(path, configDir)`), `plugins/core/tests/memoryVault.ts`
  (folder renames emit child-path events like Obsidian)

**Interfaces:**
- Produces: `RootRecord {rootId, name, kind, role, ownerName, storeName, path, state: 'active'|'setting-up'|'leaving'}`;
  `openRegistry(installId, idb): Promise<Registry>` with `roots()`, `putRoot(r)`, `deleteRoot(rootId)`,
  `localItems(rootId): string[]` (root-relative), `addLocalItem(rootId, rel)`, `downloadMode(rootId, folderNodeId|'')`,
  `setDownloadMode(…)`, `accountCursor()`/`setAccountCursor(n)`, `autoAdd()`/`setAutoAdd(b)`.
  `migrateLegacyBinding(registry, legacyStore, installId, backup): Promise<RootRecord | null>`. It runs once, is
  idempotent, and writes only the registry plus one JSON backup (binding without secrets, cursor, counts) into
  `Akashic Records backups/`. It never writes the legacy DB. A committed binding becomes `state:'active'`, a pending one
  `'setting-up'`, both with `path ''` and `storeName` = the legacy name.
  `PlacementIndex` (pure): `constructor(records, localItems, configDir)`, `resolve(vaultPath): {rootId, rel} | null`
  (innermost placement wins; always-local and local items → null), `toVault(rootId, rel): string`, `tops(): string[]`.
  `PlacedRootAdapter implements VaultAdapter` for one root: translates every path. `list()`/`listPath()` return only
  the root's subtree, minus nested placements, local items and always-local entries. For a file root the root-relative
  path is the file's name.

- [ ] **Step 1: Write the failing tests:** `migration copies nothing` (legacy DB byte-for-byte equal before/after, incl.
  nodes, queue, updates, fileStates, transfers, cursor); `migration is idempotent`; `pending legacy binding migrates as
  setting-up`; `resolve picks the innermost placement`; `local items and Shared with me resolve to null`;
  `case-folded placement match` (`Notes/` vs `notes/`); `placed adapter never lists a nested placement or a local
  sibling`; `file root maps its name to the placement path`; translations round-trip for 200 random paths.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncRegistry.test.ts tests/syncPlacements.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass. **Step 5: Mutation:** drop the nested-placement exclusion → a
  named test fails. **Step 6: Commit** `plugin: registry, zero-copy migration, placement index, placed adapter`.

### Task 6: Plugin — the change router

**Files:**
- Create: `plugins/core/src/sync/changeRouter.ts`, `plugins/core/tests/syncChangeRouter.test.ts`

**Interfaces:**
- Consumes: `PlacementIndex` (Task 5).
- Produces: `routeChange(change: LocalChange, index: PlacementIndex, kind): Routed[]`, where `Routed` is one of
  `{type:'root', rootId, change}` (paths root-relative), `{type:'into', rootId, change}` (local → root: a create in
  that root), `{type:'placement', rootId, from, to}` (a root's top moved/renamed), `{type:'moveBack', from, to,
  rootName}` (out of a root, or root A → root B), `{type:'topDeleted', rootId}`, or `{type:'local'}` (ignored).
  `MoveBackReceipts` holds the paths the plugin itself renamed back, so their echo events route as `local`.

- [ ] **Step 1: Write the failing tests** (table-driven over `MemoryVault` events): `local paths never route to a root`
  (sibling of a placement, inside a local item, `Shared with me` itself, config dir, `.trash`); `within-root rename is
  one root change`; `into a root is a create`; `root top move is placement-only`; `out of a root moves back`;
  `root A to root B moves back`; `delete of a root top is topDeleted`; `a folder rename containing a placement top is
  placement-only for that root and a tree rename for its parent root's own children`; `move-back echo is ignored`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncChangeRouter.test.ts"` → fail.
- [ ] **Step 3: Implement** (pure; no I/O). **Step 4: Run** → pass.
- [ ] **Step 5: Mutation:** route a sibling of a placement into the root → `local paths never route to a root` fails.
- [ ] **Step 6: Commit** `plugin: change router classifies every vault event before any root`.

### Task 7: Plugin — multi-root engine core

**Files:**
- Create: `plugins/core/src/sync/rootRuntime.ts`, `plugins/core/src/sync/feedHub.ts`,
  `plugins/core/tests/syncMultiRootEngine.test.ts`, `plugins/core/tests/syncFeedHub.test.ts`
- Modify: `plugins/core/src/sync/engine.ts` (becomes the multi-root host), `feed.ts` (per-root catch-up without its
  own socket: `RootFeed`), `docs.ts` (accepts an injected shared `HocuspocusProviderWebsocket`), `presence.ts`,
  `access.ts` (re-lists roots; per-root outcome), `roleGate.ts` (per-root), `plugins/core/tests/syncEngine.test.ts`
  (fixtures move to one migrated root)

**Interfaces:**
- Consumes: Tasks 4–6.
- Produces: `RootRuntime` = today's per-binding machinery (`startNow` body: TreeSync, FileManager, DocManager,
  RoleGate, AccessMonitor, Presence, binding apply) for one root over a `PlacedRootAdapter` and its own `LocalStore`,
  with its own generation. `SyncEngine` deps add `registry: Registry` and replace `store`. Methods:
  `startAll()`, `startRoot(record)`, `stopRoot(rootId, mode: 'stop'|'removed'|'left')`, `bindRoot(record, plan,
  onProgress)`, `runtime(rootId)`, `rootForPath(vaultPath)`, `status(): EngineStatus` (aggregate + per-root map).
  The engine owns the single `adapter.onChange` listener and dispatches `routeChange` results. `FeedHub` keeps one
  mux socket with `subscribe(rootId, onSeq)`, `unsubscribe(rootId)`, `onAccount(cb)` and `onRevoked(cb)`, plus
  reconnect with the existing backoff. A `revoked` triggers that root's `AccessMonitor` check.
  Per-root access loss, rescue and trash act on one root and never touch another root's files or store.

- [ ] **Step 1: Write the failing tests:** `migrated binding resumes with no transfers` (Review Focus 2: a seeded v8
  legacy store with a queued op, an open upload, placeholders and an unacked update; first start → API log has only
  feed catch-up and the already-queued op/upload continuation; no new creates/deletes/downloads);
  `two roots run independently` (an error/offline in one leaves the other syncing); `one socket for all roots`;
  `access loss in one root leaves the other root's files and store untouched`; `stopRoot removes only that root's
  database`; `notes in a root placed under a folder sync with translated paths`; all existing `syncEngine.test.ts`
  scenarios pass against one migrated root at `''`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncMultiRootEngine.test.ts tests/syncFeedHub.test.ts tests/syncEngine.test.ts"` → fail.
- [ ] **Step 3: Implement.** Move code rather than rewrite it: `startNow`'s body becomes `RootRuntime.start`, and
  the 3A.1 notice batching moves with it (one notice per access change, per root).
- [ ] **Step 4: Run** → pass; `ch run "scripts/plugin.sh check"` → pass.
- [ ] **Step 5: Mutation:** let access loss call the global trash over all roots → the isolation test fails.
- [ ] **Step 6: Commit** `plugin: multi-root engine on one feed socket and one doc socket`.

### Task 8: Plugin — account sync and root actions

**Files:**
- Create: `plugins/core/src/sync/accountSync.ts`, `plugins/core/src/sync/rootActions.ts`,
  `plugins/core/src/ui/AddRootsModal.ts`, `plugins/core/tests/syncAccountSync.test.ts`,
  `plugins/core/tests/syncRootActions.test.ts`
- Modify: `plugins/core/src/main.ts` (registry open + migration on load; remove the empty-vault binding path),
  `plugins/core/src/sync/engine.ts`, `plugins/core/src/sync/tree.ts` (`forgetSubtree(nodeId)`: queue a server delete
  without touching disk)

**Interfaces:**
- Consumes: Tasks 4–7.
- Produces: `AccountSync(engine, registry, api, feedHub)` keeps the account cursor and applies events. On `root.added`
  with auto-add on, it places the root at the account path, or the keep-both name if the path is unusable, and starts
  it. `root.updated` renames the local top when it was placed under the old name, and changes role. `root.removed`
  stops the runtime (mode `'removed'`, rescue first) and deletes the record. On `placement.changed`, if the root is held
  and the new path is free, it moves the top locally (placement-only); otherwise it keeps the current path.
  `rootActions`: `makeAkashic(vaultPath, kind)` → `createRoot` + `putPlacement` + `bindRoot` with the local subtree
  as local-only content (reuses `planBinding`/`applyBinding` through the placed adapter); `stopSyncing(rootId)`
  (confirm; placeholders inside removed; files stay; record + DB removed; account placement kept);
  `makeLocal(rootId, rel)` (confirm; `addLocalItem` FIRST, then `forgetSubtree`); `onTopDeleted(rootId)` (owner →
  `trashRoot`; grantee → `Leave`/`Move back`); `placementMoved(rootId, to)` (`putPlacement`; own root renamed in the
  same parent → also `renameRoot`); `acceptInvitation(id)` → placement `Shared with me/{owner} · {name}` → start;
  `addRoots(rootIds)`. `AddRootsModal` runs on the first signed-in start of a vault whose registry is empty while the
  account has roots.

- [ ] **Step 1: Write the failing tests:** `second root at the top lands at its name` (Review Focus 3);
  `root removed with unsynced edits rescues first` (Review Focus 4); `make local keeps the files and deletes on the
  server` (no local trash, later edits stay local); `make local is durable before the server call` (crash between →
  restart keeps it local and finishes the delete); `stop syncing leaves notes and downloaded files, removes
  placeholders, keeps other roots`; `make Akashic uploads the folder's notes and files into a new root`; `owner
  deleting a top trashes the root`; `grantee deleting a top asks Leave or Move back`; `placement change from another
  device moves the top locally when free and keeps it when taken`; `accepted share lands under Shared with me`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAccountSync.test.ts tests/syncRootActions.test.ts tests/main.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; plugin check → pass.
- [ ] **Step 5: Mutation:** reorder make local (server call before `addLocalItem`) → the durability test fails.
- [ ] **Step 6: Commit** `plugin: account sync; make Akashic, stop syncing, make local, top delete, placements`.

### Task 9: Plugin — transfer lane and download modes

**Files:**
- Create: `plugins/core/src/sync/transferLane.ts`, `plugins/core/src/sync/downloadModes.ts`,
  `plugins/core/tests/syncTransferLane.test.ts`, `plugins/core/tests/syncDownloadModes.test.ts`
- Modify: `plugins/core/src/sync/files.ts` (jobs go to the lane; `shouldDownload` uses the resolved mode; desktop
  placeholders allowed where the mode is `notes-downloaded`), `thumbnails.ts` (lowest priority on the lane),
  `byteBudget.ts` (one global instance)

**Interfaces:**
- Produces: `TransferLane` with `submit(job: {rootId, nodeId, path, direction, size, priority:
  'demand'|'upload'|'download'|'thumbnail', run(signal)})`, round-robin across roots within a priority,
  `pause()`/`resume()`, `transfers(): TransferView[]` (`{rootId, nodeId, path, direction, done, total,
  state:'queued'|'active'|'paused'|'failed'}`), and `subscribe(cb)`. Jobs yield between pieces, as today.
  `resolveDownloadMode(registry, rootId, folderChain: string[], isMobile) -> DownloadMode`, with inheritance by
  folder node id and defaults `available-offline` on desktop and `notes-downloaded` on mobile.
  `applyModeChange(rootId, folderNodeId, mode)`: to offline → queue downloads of placeholders under it; to
  notes-downloaded → replace files that are synced, unmodified (disk hash = baseline), unpinned and not open with
  placeholders.

- [ ] **Step 1: Write the failing tests:** `note text syncs while a 200 MB transfer runs` (tree/doc work never awaits
  the lane); `roots share the lane fairly`; `pause holds every transfer and resume continues`; `demand outranks
  background downloads`; `desktop folder switched to files-on-open turns synced files into placeholders and keeps a
  modified one`; `mode inherits from the nearest folder`; `mobile default is notes downloaded`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncTransferLane.test.ts tests/syncDownloadModes.test.ts tests/syncFiles.test.ts tests/syncThumbnails.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; plugin check → pass.
- [ ] **Step 5: Mutation:** skip the disk-hash check in `applyModeChange` → the modified-file test fails.
- [ ] **Step 6: Commit** `plugin: shared transfer lane; per-device download modes`.

### Task 10: Plugin UI — state projection, Akashic panel, status bar, settings shrink

**Files:**
- Create: `plugins/core/src/ui/uiState.ts`, `plugins/core/src/ui/AkashicPanel.ts`, `plugins/core/src/ui/statusBar.ts`,
  `plugins/core/tests/akashicPanel.test.ts`, `plugins/core/tests/statusBar.test.ts`
- Modify: `plugins/core/src/main.ts` (register `VIEW_TYPE_AKASHIC = 'akashic-panel'`; the ribbon opens it),
  `plugins/core/src/ui/SettingsTab.ts`, `plugins/core/styles.css`, `plugins/core/tests/stubs/obsidian.ts`
  (status bar, views), `plugins/core/tests/settingsTab.test.ts`
- Delete: `plugins/core/src/ui/ConnectionView.ts`, `plugins/core/src/ui/BindModal.ts`, `plugins/core/src/ui/SyncSection.ts`
  (and their tests, after moving any still-valid assertions)

**Interfaces:**
- Produces: `AkashicUiState {account, connection, roots: RootView[], transfers: TransferView[], overall: {state,
  done, total}, invitations, peopleFor(rootId), storage}` with `subscribe(cb)`, derived only from roots this account
  can see. `AkashicPanel extends ItemView`. Signed out, it is the sign-in page (Continue in browser, Use a code, the
  server address with Change; it reuses `signIn()`/`openSignInCodeModal()`). Signed in, it shows Transfers (per-file
  progress, Pause all), Invitations (Accept/Decline → `acceptInvitation`), People (for the active note's root; Share…),
  Storage, and the bottom account bar (name, device, Devices, Settings, menu with `Add from Akashic…` → `AddRootsModal`
  for roots this vault doesn't hold, `Deleted Akashic folders` → owner's root trash with Restore, and Sign out). `StatusBar` is desktop
  only (`Platform.isMobile` → none): one line of state + progress, and a click opens the panel. Settings keep only
  sign-in, server and device rows.

- [ ] **Step 1: Write the failing tests:** `signed-out panel is the sign-in page`; `panel lists transfers with progress
  and Pause all pauses the lane`; `accept from the panel places the share under Shared with me`; `status bar absent on
  mobile`; `status bar click opens the panel`; `Add from Akashic lists only roots this vault does not hold`;
  `restore from Deleted Akashic folders brings the root back`; `settings have only sign-in, server and device rows`; `no view
  reference is stored on the plugin` (lint rule passes); no explanatory paragraph elements in the panel (DOM test).
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/akashicPanel.test.ts tests/statusBar.test.ts tests/settingsTab.test.ts"` → fail.
- [ ] **Step 3: Implement** to the mockups (`SignedOut.dc.html`, `Main.dc.html` panel and status bar), using classes
  in `styles.css` and theme variables. **Step 4: Run** → pass; plugin check → pass.
- [ ] **Step 5: Commit** `plugin UI: Akashic panel, status bar, settings shrink`.

### Task 11: Plugin UI — explorer, note header, context menus, notices

**Files:**
- Create: `plugins/core/src/ui/explorer.ts` (replaces `explorerDecorations.ts`), `plugins/core/src/ui/noteHeader.ts`,
  `plugins/core/src/ui/menus.ts`, `plugins/core/tests/explorer.test.ts`, `plugins/core/tests/noteHeader.test.ts`,
  `plugins/core/tests/menus.test.ts`
- Modify: `plugins/core/src/main.ts`, `plugins/core/styles.css`, `plugins/core/src/ui/ShareModal.ts`/`HistoryModal.ts`/
  `TrashModal.ts` (capture `{rootId, generation}`), the obsidian stub (file-menu, leaves)

**Interfaces:**
- Consumes: `AkashicUiState` (Task 10), `rootActions` (Task 8), download modes (Task 9).
- Produces: Explorer: Akashic folders/files get their own icon + colour class. Each item gets one badge: synced,
  syncing, `%` downloading/uploading, shared + count, view only, or people in a note now. A summary row at the top of
  the explorer shows overall progress and opens the panel on click. Hovering an Akashic folder swaps its badge for New
  note / New folder / Share / More. It is driven by the existing selector + `MutationObserver` seam, fail-soft, with
  every injected node cleaned up on unload; there is no private API. Note header: a plugin-owned action group on each
  `MarkdownView`'s `containerEl` (people now, state, Share). Menus via `workspace.on('file-menu')`: Akashic items get
  Share…, the two download modes, Version history, Show transfers, Make local (inside a root) and Stop syncing (root top
  only); local items get Make it an Akashic folder and Share…. Notices: one per access change per root, one per
  move-back, one per update-required root (`Update Akashic Records to open ‘{name}’.`).

- [ ] **Step 1: Write the failing tests:** `badge follows a reused explorer row` (path changes in a recycled row);
  `summary row shows overall progress`; `hover swaps the folder badge for actions`; `menu items per item kind` (local
  folder, root top, item inside a root, viewer root without Make local); `note header shows people and Share`;
  `one notice for a move-back`; `unload removes every injected node`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/explorer.test.ts tests/noteHeader.test.ts tests/menus.test.ts tests/main.test.ts"` → fail.
- [ ] **Step 3: Implement** to `Main.dc.html`, `Menus.dc.html`, `PhoneNote.dc.html` and `PhoneFiles.dc.html`, without
  3R-2/3R-3 items (no explorer invitations, no move prompts, no online-only). **Step 4: Run** → pass; plugin check →
  pass.
- [ ] **Step 5: Commit** `plugin UI: explorer badges, summary and hover actions; note header; menus`.

### Task 12: Live end-to-end on the new model

**Files:**
- Create: `plugins/core/tests/e2e/roots.test.ts`
- Modify: `scripts/e2e.sh` (add the suite and its log canaries), existing e2e fixtures (bind via a migrated root)

- [ ] **Step 1: Write the scenarios** (two devices, real backend + relay): `make Akashic on A appears on B at the same
  path`; `a local sibling never reaches B`; `make local on A removes it from B and keeps A's copy`; `stop syncing on A
  leaves B syncing`; `root top moved on A moves on B`; `owner trashes a root → B removes it, restore brings it back`;
  `one feed socket per device with three roots`; `note edits converge while a 50 MB file transfers`; `0.5-style
  binding migrates and keeps syncing with zero re-uploads`; `old client gets update_required on a file root and still
  syncs an untouched folder root`.
- [ ] **Step 2: Run** `ch run scripts/e2e.sh` → the new suite fails until wiring gaps are fixed. **Step 3: Fix** only
  wiring defects in plugin code (anything else goes back to its task). **Step 4: Run** `ch run scripts/check.sh` →
  all gates pass.
- [ ] **Step 5: Commit** `e2e: Akashic folders on two devices`.

### Task 13: Documentation and deployment preparation

**Files:**
- Modify: `docs/decisions.md` (ADR-018: roots, placements, account feed, mux feed, zero-copy migration, P1/P2),
  `docs/test-matrix.md` (§10 schema-8 roll checks + device rows R1–R10 for Android + iPad), runbook/README sections that
  name binding or the settings sync rows, `HANDOFF.md`, `manifest-beta`/version files via the release scripts' checks
- [ ] **Step 1:** Write ADR-018 and the §10 rows. Each row takes the form *check → expected → server evidence to
  collect*, covering the Task 12 scenarios on real devices plus migration of the owner's existing vault.
- [ ] **Step 2:** Prepare the schema-8 roll (backup recipe, pre/post counts per table, `min_client_revision` and
  `user_root` evidence) and the beta `0.6.0-beta.1` notes; do not deploy or publish.
- [ ] **Step 3:** `ch run scripts/check.sh` → green. **Step 4: Commit** `docs: 3R-1 decisions, test matrix §10, roll prep`.
