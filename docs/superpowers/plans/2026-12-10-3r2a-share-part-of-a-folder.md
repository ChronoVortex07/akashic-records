# Milestone 3R-2a — Sharing Part of an Akashic Folder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner or manager can share any sub-folder, single note or file inside an Akashic folder, and a note
together with the files it embeds. On screen nothing moves: the server splits the item into a **nested root** in one
exact transaction, access flows down from the outer folder, and every device holding the outer folder hands the
subtree's local state to the nested root in place with zero transfers. Share names the clicked item, the panel's
People/Share follow the open file, invitations wait under `Shared with me` in the file explorer, and 0.6 betas are
refused on any split root instead of misreading it.

**Architecture:** Schema 9 adds nesting to roots (`parent_root_id`, `mount_node_id`, `trash_batch` on `vaults`;
`mount_root_id` on `nodes`), a `root.mounted` root-feed kind, split intents, invitation groups and companion links.
`vault_role` walks the parent chain (depth ≤ 8), so every existing policy call site gains inheritance unchanged. One
choke point, `capture_access` / `apply_access_change`, diffs effective roles before and after every grant, split and
trash mutation and emits the `user_root` kicks and account events for every affected root, nested ones included. A
split re-labels node rows (documents, versions and thumbnails follow node ids untouched), writes one `root.mounted`
event in the parent and no removals, and raises the parent's `min_client_revision` to 7. In the plugin, a nested root of
a held root is always held, **mounted** at its mount node's path (no account placement). An **adoption** journal in the
registry moves the subtree's records from the parent's `LocalStore` into the nested root's, crash-safe, then the nested
runtime relists once against its snapshot. Ops that reach the parent after a split answer `moved` and are re-queued to
the nested root instead of being read as `not_found` (which today recreates or removes the node).

**Tech Stack:** unchanged (Python 3/FastAPI/SQLite, Hocuspocus 4.9.0 relay, TypeScript plugin, vitest, pytest; no new
dependencies).

**Spec:** `docs/superpowers/specs/2026-12-07-akashic-folders-design.md` (owner-approved 2026-12-07) §5.2 *Deleting*,
§5.3, §6.1–§6.4, §7 and the 3R-2 row of §9, cut by planning ruling S1 below. UI reference: the mockups in
`docs/superpowers/specs/2026-12-07-akashic-folders-mockups/` (`Main.dc.html` item 4 and `PhoneFiles.dc.html` for
`Shared with me`; inline styles are reference only). ADR-018 (3R-1) and the 3A spec still apply where these don't
change them.

**Branch:** `akashic-3r2a` (from `main` `47199ba`). Ledger: `.superpowers/sdd/2026-12-10-3r2a-share-part/`
(git-ignored).

**Planning rulings (owner, 2026-12-10):** **S1:** 3R-2 ships as two betas. **3R-2a** (this plan): sharing sub-folders,
single files and notes with their embeds (split, nesting, inheritance, kicks across nesting), the panel's per-file
People/Share, Share titled with the clicked item, invitations under `Shared with me` in the explorer, the old-client
refusal. **3R-2b** (planned after 2a merges): move prompts, out-to-local as its own root, cross-root moves with
history, *Make my own copy here*. Until then every drag between roots — into or out of a mounted nested root included —
moves back with the 3R-1 notice. Carried: the Share title names the clicked item only from 3R-2 (2026-12-09); the
panel's People/Share per current file moved to 3R-2 (2026-12-09).

**Builder's calls (spec §5.3 and §10 leave these open; recorded here so tasks agree):**
- **C1 Mounts.** A folder split keeps the folder node in the parent as the **mount** (`mount_root_id` set) and moves its
  descendants. A file split moves the file node into the new file root and creates a new content-less mount node in the
  parent at the same position and name. A mount never lists children and never carries content. Mount node name =
  nested root name (= the file root's node name): renaming one renames the other in the same transaction.
- **C2 Split on first grant.** Opening Share never splits; the first invitation (or companion grant) for an item that is
  not a root top does.
- **C3 Inherited people.** A nested root's People list includes inherited people with `inherited: true` and nothing
  naming the ancestor. Raising an inherited person creates a direct grant without an invitation; lowering below the
  inherited role or removing an inherited person answers 409 `role_inherited`.
- **C4 No join.** A nested root left with no grants of its own stays nested.
- **C5 Embeds.** A note's invitations to one person form a **group** (`group_id`); the recipient sees one invitation
  (the note's) and accepting or declining answers the whole group atomically. Companions are file roots split from the
  owner's embedded files, linked to the note's root. The recipient places a group **flat** in one plugin-made local
  folder `Shared with me/{owner} · {note basename}/` (keep-both names on collision), so bare-name embeds (Obsidian's
  default shortest-path links) resolve; path-style embeds are a device-check row, not an assumption. Only embeds that are
  Akashic files in roots with the note's owner where the sharer has manager+ are offered.
- **C6 Deleting over mounts.** A delete whose subtree holds mounts needs manager+ on every nested root it reaches;
  otherwise the op answers `nested_root` and the plugin undoes the delete with one notice. When allowed, the nested
  roots are root-trashed in the node delete's batch (`vaults.trash_batch` = the batch, same `purge_after`), restored
  with it, absent from the owner's root-trash list, and purged with it.
- **C7 Revision.** `API_REVISION` 6 → **7**; the plugin sends 7. A split sets the parent's `min_client_revision` to
  `max(current, 7)` and the nested root's to 7. For revision < 7, `GET /v2/roots`, `GET /v2/placements` and account
  feed pages omit every root with a `parent_root_id` (0.6 never sees a nested root; the split parent answers 426 and the
  existing update notice shows).
- **C8 Busy.** A split answers 409 `split_busy` while any subtree node has an `open`/`committing` upload or a pending
  note restore; the plugin retries after 1, 2, 4, 8… s up to 120 s total, then shows one notice.
- **C9 Live documents.** A split enqueues no document kicks. A relay connection still tagged with the parent re-validates
  at its next renewal (≤ 300 s; a root mismatch already terminates it) and reconnects tagged with the nested root.
  Because every role change on a root also kicks that user on every root nested below it, a stale tag never hides a
  revocation.
- **C10 Mounted vs standalone.** A nested root is mounted on every device that holds its parent, regardless of
  `Add new items automatically`; its `RootRecord.mount` is set, its path is the parent's placement + the mount node's
  path, and no account placement row is written. A nested root whose parent the person cannot see (`parent: null`) is
  placed standalone under `Shared with me/` (3R-1 rules). Standalone → mounted (the parent becomes held) and
  mounted → standalone (the parent is lost, a direct grant remains) are placement moves on disk, done before the
  parent's own setup or cleanup touches that area.
- **C11 Depth.** At most 8 roots in a chain (the outermost is depth 1); a split that would make depth 9 answers 409
  `too_deep`.

## Global Constraints

- Everything in the 3R-1 plan's Global Constraints still holds. That covers Docker-only scripts through `ch run`,
  `filterwarnings = error`, TS 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, 32-hex ids, logs carrying ids only
  (never emails, names, paths, tokens or content), `a+r` on new files, one guard plus a route-inventory entry per route,
  every security control mutation-checked and recorded in `docs/test-matrix.md` §1, and the 700 KB bundle guard (if the
  build exceeds it, stop and ask; do not raise it).
- **Names:** server keeps `vaults`/`vault_id` internally; public surfaces say root. New error codes: `split_busy` (409),
  `too_deep` (409), `role_inherited` (409); `update_required` (426) is reused. New op statuses `moved` (with
  `root_id`) and `nested_root`. New feed kind `root.mounted`.
- **Revisions:** server `API_REVISION = 7`; plugin `CLIENT_REVISION = 7` (header `X-Akashic-Client-Revision: 7`,
  subprotocol `akashic.client-revision.7`). Untouched roots keep their floor, so 0.6 betas keep syncing every root that
  was never split.
- **Inheritance:** effective role on a root = the highest of the owner check and every active grant on the root and
  its ancestors; any trashed ancestor or an inactive owner makes the whole chain invisible. Nested roots always have
  their parent's owner (asserted in the split and in policy).
- **Privacy:** a person reaching a nested root only through a direct grant learns nothing about its parent: `parent` is
  `null` in their `RootInfo`, the parent's routes answer exactly as for an unknown id, People rows carry no ancestor
  name, and their account feed never names the parent.
- **No deletion by split:** a split never writes `node.removed`; a device never deletes files because a subtree left a
  root's tree. The only way subtree files leave a disk is the 3A/3R-1 access-loss and trash paths.
- **Copy (sentence case, no helper text; curly quotes as in 3A):** Share title `Share “{item}”` (note basename, file
  name, or folder name); embeds row `Also share {n} images it uses` when every candidate is an image, otherwise
  `Also share {n} files it uses` (`1 image`/`1 file` singular); later embeds `Also share {n} new files it uses`; refused
  nested delete notice `‘{name}’ has its own sharing. Only its owner or a manager can delete it.`; busy notice
  `Could not share ‘{name}’ yet. Try again in a moment.`; explorer invitation row `{owner} · {name}` with `Accept` /
  `Decline`; `Shared with me` badge `{n} new`; phone card `{owner} shared “{name}” with you`. Inherited People rows show a
  lock icon whose `aria-label` is `Access from a folder above`; no visible extra text.
- **Release:** BRAT beta **`0.7.0-beta.1`**; Task 13 prepares it. Publishing and the schema-9 roll are owner-approved
  deploy steps. Device checks: Android + iPad only (owner ruling); owner + a second active account.

## Review Focus

1. **Another device has a queued rename, a create or live typing inside the folder at the moment it is shared.** The
   edits and the rename land once, in the nested root; nothing is recreated beside it, duplicated or removed. Tests:
   Task 3 `ops on moved nodes answer moved`; Task 7 `queued ops on handed-over nodes land in the nested root`.
2. **The parent root relists (feed `reset`, restart catch-up) right after a split.** Its snapshot no longer lists the
   subtree; the parent must not classify those local nodes as deleted. Test: Task 6
   `parent relist after a split never removes the subtree`.
3. **Obsidian closes in the middle of an adoption.** On restart the adoption resumes from its journal: no transfers, no
   duplicate or lost Yjs updates, no file left owned by neither root. Test: Task 7
   `adoption resumes after a crash at every step`.
4. **A person is removed from the outer folder but keeps a direct grant on the nested one.** Their nested files and
   unsynced edits survive (re-placed under `Shared with me`) while the outer folder's files go to trash. Test: Task 6
   `losing the parent keeps a directly granted nested root`.
5. **A device still on 0.6.0-beta.3 holds the outer folder when it is split.** It gets the update notice, keeps every
   file, and never sees the nested root in its listings. Tests: Task 1 `revision 6 is refused on a split root`;
   Task 12 `0.6 client is refused and deletes nothing`.

---

### Task 1: Server — schema 9, nesting in the policy, revision 7

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0009_nesting.sql`, `backend/tests/test_sync_nesting.py`
- Modify: `__init__.py` (`API_REVISION = 7`), `sync/models.py` (`FeedKind` + `"root.mounted"`; `MountView`,
  `NodeView.mount`; `RootParent`, `Root.parent`, `Root.lead_root_id`), `sync/policy.py`, `sync/roots.py`
  (`list_roots`), `sync/tree.py` (mount views in snapshots and feed pages), `sync/account_feed.py` and
  `sync/placements.py` (revision filter), `api_roots.py`/`api_account.py` (pass the client revision), `schemas.py`,
  `tests/test_sync_schema.py`, `tests/test_sync_policy.py`, `tests/test_route_inventory.py`, `contracts/openapi.json`
  (regenerated)

**Interfaces:**
- Produces: schema 9 — `vaults.parent_root_id TEXT REFERENCES vaults(id)`, `vaults.mount_node_id TEXT`,
  `vaults.trash_batch TEXT`, unique index `vaults_mount(mount_node_id) WHERE mount_node_id IS NOT NULL`, index
  `vaults_parent(parent_root_id) WHERE parent_root_id IS NOT NULL`; `nodes.mount_root_id TEXT REFERENCES vaults(id)`;
  `feed_events` rebuilt (0003 pattern, rows and `(vault_id, seq)` preserved) with kinds `node.upsert`, `node.removed`,
  `note.content`, `root.mounted`; `split_intents(intent_id PRIMARY KEY, user_id, root_id, node_id, new_root_id,
  created_at)`; `vault_shares.group_id TEXT` + index `vault_shares_group(group_id) WHERE group_id IS NOT NULL`;
  `companions(root_id PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE, lead_root_id NOT NULL REFERENCES vaults(id)
  ON DELETE CASCADE, created_at)`. (Tasks 3–4 use the last three; one migration, unreleased.)
- `policy.vault_role(conn, user_id, vault_id)` keeps its signature and applies the Global Constraints' inheritance.
  New in `policy.py`: `root_chain(conn, root_id) -> list[sqlite3.Row]` (self first, ≤ 8, raises `RuntimeError` past 8),
  `descendant_roots(conn, root_id, *, include_trashed=False) -> list[str]` (breadth-first, ordered by id per level),
  `nesting_depth(conn, root_id) -> int`.
- `MountView = {root_id, kind}`; `NodeView.mount: MountView | None` (set on mount nodes only).
  `RootInfo` gains `parent: {root_id, mount_node_id} | null` (non-null only when the caller's role on the parent is not
  None) and `lead_root_id: str | null` (non-null only when the caller can see the lead).
- `list_roots(user_id, client_revision)`: every root with a role (inherited included); revision < 7 drops roots with a
  `parent_root_id`. `AccountFeed.page(user_id, after, limit=500, client_revision=7)` drops events whose root has a
  `parent_root_id` for revision < 7. `PlacementService.list(user_id, client_revision)` likewise.

- [ ] **Step 1: Write the failing tests.** `test_migration_0009_from_schema_8`: every pre-roll row of `vaults`, `nodes`,
  `feed_events` (incl. seqs), `vault_feed_state`, `vault_shares`, `placements`, `account_feed_*`, `kick_outbox` and
  `sqlite_sequence` is identical after; new columns read NULL; `feed_events` accepts `root.mounted` and rejects
  `root.other`; `integrity_check` ok, `foreign_key_check` empty. `test_sync_nesting.py` (fixture helper
  `nest(conn, parent, child, mount_node)` writes the columns directly): `access flows down` (editor on R → editor on N
  and on N2 under N); `the highest grant wins` (viewer on N + editor on R → editor; manager on N + viewer on R →
  manager); `trashed ancestor hides nested` (owner and grantees get None on N and N2); `suspended owner grants nothing
  on nested`; `nested grantee does not see parent` (grant only on N → `vault_role(R)` None, `RootInfo(N).parent` is
  None, `GET /v2/vaults/R/tree` answers byte-identically to an unknown id); `mount node renders as mount` (tree view of
  R has `mount: {root_id: N, kind: 'folder'}` and no children for it); `chain past 8 raises`.
  `test_api_sync.py`: `revision 6 is refused on a split root` (R with `min_client_revision` 7 → 426 `update_required` on
  tree, ops, feed, uploads and passes at revision 6; revision 7 succeeds) and `revision 6 never lists a nested root`
  (`GET /v2/roots`, `GET /v2/placements`, account feed page at revision 6 omit N; revision 7 includes it).
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_schema.py tests/test_sync_nesting.py tests/test_sync_policy.py tests/test_api_sync.py -q"` → the new tests fail.
- [ ] **Step 3: Implement** per Interfaces. `vault_role` reads the chain once (one recursive CTE or a bounded loop),
  checks `deleted_at` and the owner's status on every row, then takes the highest active grant over the chain.
- [ ] **Step 4: Run** Step 2 → pass; then `ch run "scripts/test-backend.sh -q"` → all pass.
- [ ] **Step 5: Mutation checks** (record in test-matrix §1): ignore the chain in `vault_role`; fill `parent` for a
  direct-only grantee; drop the revision filter in `list_roots`. Each fails a named test.
- [ ] **Step 6: Commit** `server: schema 9 nesting — inheritance, mount views, revision 7`.

### Task 2: Server — access changes across nesting through one choke point; people of nested roots

**Files:**
- Create: `backend/src/knowledge_api/sync/access_change.py`, `backend/tests/test_sync_access_change.py`
- Modify: `sync/shares.py` (every grant mutation through the choke point; inherited people; raise-only for inherited),
  `sync/roots.py` (`trash_root`/`restore_root` through it, descendants included), `sync/models.py`
  (`Person.inherited: bool = False`), `errors.py` (`ROLE_INHERITED`), `schemas.py`, `api_shares.py`,
  `tests/test_sync_shares.py`, `tests/test_sharing_matrix.py`, `contracts/openapi.json`

**Interfaces:**
- Consumes: `vault_role`, `descendant_roots` (Task 1).
- Produces: `capture_access(conn, root_ids: Iterable[str]) -> AccessSnapshot` — `{(user_id, root_id): VaultRole}` for
  every user with a role on any listed root or any root below it. `apply_access_change(conn, before, after, now,
  account_events) -> list[AccountFeedNotification]` — for each `(user, root)` whose role differs: a `user_root` kick
  `"{user}:{root}"` when `before` had a role; account `root.added` (None → role), `root.updated` (role → other role),
  `root.removed` (role → None). Callers: `capture` → mutate → `capture` → `apply`, all in one transaction, publish after
  commit. Task 3 (split, deletes over mounts) and Task 4 (groups, companions) use the same pair.
- `people(user_id, vault_id)` for a nested root: direct people and grants as in 3A, plus every person whose effective
  role comes from an ancestor, with that role and `inherited: true`; no ancestor id or name anywhere in the response.
  `set_role(…)` on an inherited person: higher than inherited → creates or updates an active direct grant (audit
  `share.raised`); lower or equal → `ROLE_INHERITED`. `remove(…)` of an inherited-only person → `ROLE_INHERITED`.

- [ ] **Step 1: Write the failing tests.** `role change on the parent kicks nested roots` (editor → viewer on R for U ⇒
  kicks `U:R`, `U:N`, `U:N2`; `root.updated` for each; a direct editor grant for U on N leaves N untouched — no kick,
  no event); `removal from the parent keeps a direct nested grant` (U removed from R, viewer on N ⇒ `root.removed` R,
  `root.updated` N whose page `RootInfo.parent` is now null, kicks `U:R`, `U:N`); `trash of parent removes nested for
  everyone` and `restore re-adds them`; `nested grantee learns nothing of the parent` (a manager only on N: People of N
  has inherited rows with `inherited: true` and no key or value naming R; their account feed never carries R; R's feed,
  tree and people answer as for an unknown id); `inherited role cannot be lowered or removed` (409 `role_inherited`;
  raise to manager ⇒ active direct grant, no invitation row, kick `U:N`, `root.updated`); `access events share the
  mutation's transaction` (a forced failure after `apply_access_change` leaves no kick and no event); `sharing matrix`
  rows for each role on R × action on N.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_access_change.py tests/test_sync_shares.py tests/test_sharing_matrix.py tests/test_sync_roots.py -q"` → fail.
- [ ] **Step 3: Implement.** Replace the per-call `_kick`/`append_visible` sites in `shares.py` and `roots.py` with the
  pair; keep 3A's equal-query invitation path unchanged.
- [ ] **Step 4: Run** Step 2 → pass; full backend suite → pass.
- [ ] **Step 5: Mutation checks:** `capture_access` without descendants; allow lowering an inherited role; leak the
  ancestor's name into People. **Step 6: Commit** `server: one access-change choke point across nesting; inherited people`.

### Task 3: Server — split, mounts, `moved` results, deletes over mounts

**Files:**
- Create: `backend/src/knowledge_api/sync/split.py`, `backend/tests/test_sync_split.py`
- Modify: `sync/tree.py` (statuses `moved`/`nested_root`; mount renames rename the root; batch trash/restore of nested
  roots), `sync/roots.py` (`rename_root` of a nested root renames its mount node; `list_root_trash`/`restore_root` skip
  `trash_batch` roots), `sync/maintenance.py` (purge batch-trashed roots with their batch), `sync/files.py` (upload
  start on a node now in a nested root → `moved`), `sync/models.py` (`OpStatus` + `"moved"`, `"nested_root"`;
  `OpResult.root_id: str | None`), `api_roots.py` (route), `errors.py` (`SPLIT_BUSY`, `TOO_DEEP`), `schemas.py`,
  `tests/test_sync_tree.py`, `tests/test_sync_maintenance.py`, `tests/test_route_inventory.py`, `contracts/openapi.json`,
  `services/sync-server/tests/server.test.ts` (C9 proof only; no relay code change expected)

**Interfaces:**
- Consumes: Task 1 schema and policy, Task 2 `capture_access`/`apply_access_change`.
- Produces: `SplitService(database, clock, account_events, root_notifier).split(user_id, session_id, *, root_id,
  node_id, new_root_id, intent_id) -> Root` (the nested root, `parent` filled). Route `POST /v2/roots/{root_id}/split`
  body `{node_id, new_root_id, intent_id}` → `RootInfo`. Requirements: `Permission.SHARE` on `root_id` (otherwise
  not-found, identical to an unknown root); folder-kind root; `node_id` live in it and not a mount; depth ≤ 8 after
  (`too_deep`); no open/committing upload or pending restore in the subtree (`split_busy`); replay of the same
  `(intent_id, user, root, node, new_root_id)` returns the same root, any other tuple under that intent → 409 `conflict`.
- One transaction: subtree = every node, live or trashed, whose parent chain (trash roots via `original_parent_id`)
  reaches `node_id`. **Folder:** subtree minus the folder → `vault_id = N`; the folder's direct children get
  `parent_id NULL` (trash roots: `original_parent_id NULL`); the folder gets `mount_root_id = N`, `revision + 1`.
  **File:** the node moves (`vault_id = N`, `parent_id NULL`); a new node in R at its parent with its name and kind and
  `mount_root_id = N`. Roots mounted inside the subtree get `parent_root_id = N`. Committed upload rows for moved nodes
  follow (`vault_id = N`). New `vaults` row: R's owner, the item's name and kind, `parent_root_id R`, `mount_node_id`,
  `min_client_revision 7`; R's floor → `max(R, 7)`; `vault_feed_state` for N at 0 (no events: clients bind from the
  snapshot). R's feed gets exactly one `root.mounted` event at the mount node. Documents, versions, thumbnails, blobs
  and quota are untouched. Audit `root.split` (target N). `apply_access_change` then emits `root.added` N for everyone
  who reaches R and `root.updated` for re-parented roots.
- Tree ops in R: an op naming a node now in a root nested (transitively) under R → `{status: 'moved', root_id}`; a
  create whose parent is a mount → `moved` with the mount's root; moving any node into a mount → `invalid_parent`. A
  delete whose subtree contains mounts (or is one) needs manager+ on every nested root reached, else
  `{status: 'nested_root'}` and nothing changes; if allowed, the node batch is trashed as today and those roots get
  `deleted_at`, `purge_after` and `trash_batch` from it (restore of the batch clears them), through the access pair.

- [ ] **Step 1: Write the failing tests.** `split keeps ids, documents, versions and thumbnails` (R with
  `x/{a.md, sub/b.png, trashed c.md}`: every moved node keeps its id; `documents`, `versions`, `thumbnails` rows are
  byte-identical; R's tree shows `x` as a mount with no descendants; N's tree has `a`, `sub` (parent null) and `b`; N's
  trash has `c`; the owner's quota is unchanged); `split emits one root.mounted and no removals`; `file split creates a
  mount node` (R: new node at the same parent and name with `mount {N, 'file'}`; N: the file with parent null);
  `split is idempotent by intent`; `split refuses while busy` (open upload on `b` → `split_busy`; pending restore →
  `split_busy`); `split needs share permission` (editor and viewer get the unknown-root answer); `split of a folder
  holding a nested root re-parents it`; `depth 9 is refused`; `split bumps both client floors`; `ops on moved nodes
  answer moved` (rename `a` via R → `moved` + `root_id N`; create under `x` via R → `moved`; move into `x` →
  `invalid_parent`; upload start for `b` via R → `moved`); `renaming a mount renames its root` (and `rename_root(N)`
  renames the mount, one R feed event); `delete over a mount` (editor on R without manager on N → `nested_root`, nothing
  trashed; owner → node batch trashed, N root-trashed with the batch, direct grantees of N get `root.removed` and kicks;
  restoring the batch brings N back; N is absent from `list_root_trash`; maintenance purges N with the batch). Relay:
  `a connection tagged with the parent closes at renewal once validation names the nested root` (and reconnects with
  the nested root's tag; no 300-s denial).
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_split.py tests/test_sync_tree.py tests/test_sync_maintenance.py tests/test_api_sync.py -q"` and `ch run "scripts/plugin.sh --filter @akashic-records/sync-server test"` → fail.
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Run** Step 2 → pass; full backend suite → pass.
- [ ] **Step 5: Mutation checks:** write `node.removed` for the descendants; skip the busy check; answer `not_found`
  for an op on a moved node; let an editor delete over a mount. **Step 6: Commit**
  `server: split into nested roots; moved results; deletes over mounts`.

### Task 4: Server — invitation groups and companion files

**Files:**
- Modify: `sync/shares.py`, `api_shares.py` (invite body `with_roots`), `api_roots.py` (companions route),
  `sync/models.py` (`Invitation.companions: list[CompanionView]`), `schemas.py`, `tests/test_sync_shares.py`,
  `tests/test_sharing_matrix.py`, `tests/test_route_inventory.py`, `contracts/openapi.json`
- Create: `backend/tests/test_sync_invitation_groups.py`

**Interfaces:**
- Consumes: Task 1 tables (`group_id`, `companions`), Task 2 access pair.
- Produces: `ShareService.invite(actor_id, session_id, vault_id, email, role, with_roots: Sequence[str] = ())` — each
  `with_roots` entry must be a file root with the lead's owner where the actor has SHARE (else the whole call is
  not-found); one invitation per root with one new `group_id` and the same role; `companions(root, lead)` rows upserted;
  the query path is identical for every email, with or without an account. `my_invitations` folds a group into its
  lead's row: `Invitation.companions = [{root_id, name, kind}]`. `accept`/`decline` answer every waiting invitation in
  the group in one transaction. `ShareService.grant_companions(actor_id, session_id, lead_root_id, root_ids)` → for
  every **direct** active grantee of the lead, an active grant on each companion at the grantee's lead role unless they
  already hold that role or higher there; route `POST /v2/roots/{root_id}/companions` body `{root_ids}` → 204.
  `RootInfo.lead_root_id` comes from `companions`.

- [ ] **Step 1: Write the failing tests.** `group invitation shows once with companions`; `accept answers the group
  atomically` (a forced failure on the second member leaves all waiting); `decline answers the group`; `equal queries
  for an unknown email with companions` (statement trace identical to a known email, 3A's harness);
  `companion must share the owner` (another owner's root → not-found, no rows written); `grant_companions gives current
  direct grantees the files` (editor and viewer keep their roles, `root.added` each, no invitation rows, inherited
  people excluded); `an unticked companion stays invisible` (shared to Ana with the image, to Ben without: Ben's
  `vault_role` on the image root is None).
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_invitation_groups.py tests/test_sync_shares.py tests/test_sharing_matrix.py -q"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; full backend suite → pass.
- [ ] **Step 5: Mutation checks:** accept only the lead; grant companions to inherited people; skip the same-owner
  check. **Step 6: Commit** `server: invitation groups and companion files`.

### Task 5: Plugin — contracts and API client for nesting, split and groups

**Files:**
- Modify: `plugins/core/src/client/contract.ts` (`CLIENT_REVISION = 7`), `plugins/core/src/sync/rootsContract.ts`,
  `plugins/core/src/sync/contract.ts`, `plugins/core/src/sync/api.ts`, `contracts/examples/sync/**` (valid + invalid
  fixtures for every new shape), `plugins/core/tests/syncApi.test.ts`, `backend/tests/test_contracts.py`

**Interfaces:**
- Produces: `RootInfo.parent: {rootId, mountNodeId} | null`, `RootInfo.leadRootId: string | null` (both default null
  when absent); `FeedEventKind` + `'root.mounted'`; `NodeView.mount: {rootId, kind: RootKind} | null`;
  `OpResult.status` + `'moved' | 'nested_root'`, `OpResult.rootId?: string`; `Person.inherited: boolean`;
  `Invitation.companions: {rootId, name, kind}[]`. `SyncApi.splitRoot(rootId, nodeId, newRootId, intentId):
  Promise<RootInfo>`; `invite(rootId, email, role, withRoots: readonly string[] = [])`;
  `grantCompanions(leadRootId, rootIds): Promise<void>`. `SyncApiError.kind` gains `'split_busy' | 'too_deep' |
  'role_inherited' | 'moved'`.

- [ ] **Step 1: Write the failing tests:** parsers accept every valid fixture and reject every invalid one (a
  `root.mounted` event without a mount node view; `moved` without `rootId`; `parent` with a malformed id); each new API
  call sends `X-Akashic-Client-Revision: 7` and maps its 409/426 codes; backend `test_contracts.py` validates the same
  fixtures against `openapi.json`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncApi.test.ts"` and `ch run "scripts/test-backend.sh tests/test_contracts.py -q"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass. **Step 5: Commit** `plugin: contracts for nesting, split and groups`.

### Task 6: Plugin — mounted roots in the engine

**Files:**
- Modify: `sync/registry.ts` (`RootRecord.mount?: {parentRootId: string; mountNodeId: string}`), `sync/placements.ts`,
  `sync/engine.ts`, `sync/accountSync.ts`, `sync/changeRouter.ts`, `sync/tree.ts`, `sync/rootRuntime.ts`,
  `sync/access.ts`; tests `syncMultiRootEngine.test.ts`, `syncAccountSync.test.ts`, `syncChangeRouter.test.ts`,
  `syncTree.test.ts`, `syncPlacements.test.ts`

**Interfaces:**
- Consumes: Task 5 shapes.
- Produces: `SyncEngine.mountedPath(rootId): string | null` (parent placement + mount node's path in the parent's
  store; null while either is unknown). `TreeSyncHost.onMounted(mountNodeId: string, rootId: string, kind: RootKind):
  Promise<void>` — called once per mount, from a `root.mounted` event **or** any node view carrying `mount` (an older
  upsert served after the split, or a relist), idempotent. Task 7 implements the adoption it starts; this task covers a
  mount with nothing local to adopt (a fresh bind of R after a split) and every placement rule.
- Rules: `root.added` with `parent` whose root is held → mounted record (no `putPlacement`, auto-add ignored); with
  `parent: null` → 3R-1 standalone rules. The parent's tree sync treats a mount node as a boundary: it never downloads,
  uploads, creates, deletes or relists anything under it, and a remote rename/move of the mount node renames the folder
  on disk once and refreshes the nested record's path (no disk op by the nested root, no account write). The change
  router routes a local rename/move of a mounted top within its parent as a `root` change of the mount node in the
  parent plus a path refresh; into or out of a mounted root → `moveBack` (S1). Losing the parent with a direct nested
  grant left re-places the nested root at `Shared with me/{owner} · {name}` (keep-both) before the parent's access-loss
  cleanup starts; a standalone root whose parent becomes held moves to its mount path before the parent binds.
  *Add your Akashic folders* and *Add from Akashic…* never list a root whose `parent` is non-null (it arrives with its
  parent). A mounted root with no download mode of its own inherits the parent's resolved mode at the mount.

- [ ] **Step 1: Write the failing tests:** `nested root of a held root is always held at its mount` (auto-add off);
  `parent relist after a split never removes the subtree` (local subtree present, parent snapshot shows only the mount
  → zero deletes on disk, zero delete ops, subtree records untouched until adoption); `an old upsert carrying mount
  starts the mount once`; `mounted path follows a remote rename of the mount node`; `local rename of a mounted top is a
  tree rename in the parent`; `into or out of a mounted root moves back`; `losing the parent keeps a directly granted
  nested root` (unsynced nested edits intact, the parent's files trashed, nested files at the `Shared with me` path);
  `standalone root becomes mounted when its parent is held` (disk move, zero transfers); `fresh bind of a split root
  places the nested root at its mount`; `trashing the parent root removes the mounted root once` (one rescue pass, one
  notice, restore brings both back); `a nested root is never offered on its own while its parent is visible`; `a
  mounted root inherits the parent's mode at the mount`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncMultiRootEngine.test.ts tests/syncAccountSync.test.ts tests/syncChangeRouter.test.ts tests/syncTree.test.ts tests/syncPlacements.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Mutation:** let the parent's relist classify subtree nodes as absent → the relist test fails.
  **Step 6: Commit** `plugin: mounted nested roots — boundaries, derived placement, standalone transitions`.

### Task 7: Plugin — adoption: handing a subtree to its nested root in place

**Files:**
- Create: `plugins/core/src/sync/adoption.ts`, `plugins/core/tests/syncAdoption.test.ts`
- Modify: `sync/registry.ts` (adoption journal), `sync/store.ts` (subtree export/import/forget, relist flag),
  `sync/engine.ts` (run adoptions before starting the nested runtime; defer vault changes under the mount meanwhile),
  `sync/tree.ts` (re-queue `moved` results), `sync/files.ts`/`sync/transferLane.ts` (transfers follow their nodes),
  `sync/docs.ts`/`sync/editor.ts` (open editors on handed-over notes reattach), `sync/downloadModes.ts`

**Interfaces:**
- Consumes: Task 6 `onMounted`, `RootRecord.mount`; Task 5 op statuses.
- Produces: `Adoption {rootId, fromRootId, mountNodeId, kind: RootKind, step: 'copying' | 'copied'}`;
  `Registry.pendingAdoptions(): Promise<Adoption[]>`, `beginAdoption(a)`, `markAdoptionCopied(rootId)`,
  `completeAdoption(rootId)`. `LocalStore.exportSubtree(topNodeId: string, kind: RootKind): Promise<SubtreeExport>`
  (nodes re-relativized with the mount's children as tops, or the file as the single top; Yjs updates per note after the
  parent flushes and detaches those docs; file states; content thumbnails; transfers; queued ops naming subtree nodes,
  with parent ids rewritten; unsyncable records and pending hooks under the subtree); `importSubtree(data:
  SubtreeExport): Promise<void>` (clears first, so it is idempotent); `forgetNodes(nodeIds: readonly string[]):
  Promise<void>`; `relistRequired()`/`setRelistRequired(b)`. Download modes `(R, folderNodeId)` under the subtree move to
  `(N, folderNodeId)` and the mount folder's own mode to `(N, '')`; local items under the subtree move to N re-relativized.
- Order: begin journal → parent stops the subtree, vault changes under the mount are deferred → export → import into
  N's new store (binding N, cursor 0, relist flag) → `markAdoptionCopied` → forget in the parent + registry rows →
  record active → start N (its first catch-up runs `relist()` because of the flag; matching ids and hashes mean zero
  transfers) → `completeAdoption` → replay deferred vault changes. Restart with `copying` re-runs export/import;
  with `copied` re-runs forget. A `moved` result moves the queued op to N's queue (parent rewritten) and never takes the
  `not_found` path; a `moved` upload start re-queues the transfer under N.

- [ ] **Step 1: Write the failing tests:** `adoption hands over with zero transfers` (folder and file split: API spy
  sees no upload start, piece, download range or create; disk unchanged byte-for-byte); `queued ops on handed-over nodes
  land in the nested root` (a queued rename and a queued create under the mount at split time are sent to N once, never
  to R, nothing recreated); `moved results are re-queued, not recreated`; `unacked note updates survive the handover`
  (Yjs updates appended before the split reach N's relay doc); `open editor reattaches to the nested root` (typing during
  adoption is kept); `a pre-split rename seen late is applied by the relist`; `download modes and local items follow the
  subtree`; `adoption resumes after a crash at every step` (fault injected after each step; every run converges to one
  N store with the same records and an R store without them; zero transfers; no update lost or duplicated).
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAdoption.test.ts tests/syncTree.test.ts tests/syncFiles.test.ts tests/syncMultiRootEngine.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Mutation:** forget in the parent before `markAdoptionCopied`; route a `moved` result to the `not_found`
  path. Each fails a named test. **Step 6: Commit** `plugin: adopt a split subtree into its nested root in place`.

### Task 8: Plugin — deletes over mounted roots

**Files:**
- Modify: `sync/changeRouter.ts` (a delete covering a mounted top → one `topDeleted` with `mounted: true`, its
  descendant deletes suppressed for the nested root), `sync/engine.ts`, `sync/rootActions.ts` (`onTopDeleted` for
  mounted roots), `sync/tree.ts` (`nested_root` result → undo), `sync/roleGate.ts` (reuse the refused-delete restore);
  tests `syncChangeRouter.test.ts`, `syncRootActions.test.ts`, `syncMultiRootEngine.test.ts`

**Interfaces:**
- Consumes: Task 3 `nested_root` and batch trash; Task 6 mounted records.
- Produces: a delete covering a mounted top sends **no** deletes to the nested root; it waits for the parent's op result.
  `ok` → the nested root stops as `removed` when its `root.removed` arrives (nothing to rescue on this device). 
  `nested_root` → the parent restores its own part from the server copy, the nested root re-downloads its files, and one
  notice `‘{name}’ has its own sharing. Only its owner or a manager can delete it.` Deleting the top of a standalone
  nested root stays 3R-1's *Leave* / *Move back*.

  *Make local* on an item whose subtree holds a mount follows the same server ruling (refused → nothing changes and the
  same notice; allowed → its 3R-1 confirmation, then the batch trash).

- [ ] **Step 1: Write the failing tests:** `deleting a folder holding a mounted root without manager is undone` (both
  parts back on disk, one notice, zero ops to N); `owner deleting a mounted folder trashes it as one batch` (one delete
  op to R, zero to N); `other device gets one trash pass with unsynced nested edits rescued`; `standalone nested top
  delete is still Leave`; `make local over a mount follows the delete ruling`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncChangeRouter.test.ts tests/syncRootActions.test.ts tests/syncMultiRootEngine.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass. **Step 5: Commit** `plugin: deletes over mounted roots follow the server's ruling`.

### Task 9: Plugin UI — Share any item, split on first invite, inherited people, panel per file

**Files:**
- Modify: `ui/ShareModal.ts`, `ui/menus.ts` (`share(target: ShareTarget, generation)`), `ui/AkashicPanel.ts` (People
  header names the open item; Share opens it), `sync/rootActions.ts`, `main.ts`, `styles.css`; tests `shareModal.test.ts`,
  `menus.test.ts`, `akashicPanel.test.ts`, `syncRootActions.test.ts`

**Interfaces:**
- Consumes: Task 5 API; Task 6 `mountedPath`.
- Produces: `ShareTarget {rootId, rel, name, kind: RootKind}` (`rel === ''` = a root top). `RootActions.shareItem(target,
  invite: {email, role, withRoots: readonly string[]}): Promise<string>` → for `rel !== ''` splits first (fresh
  `newRootId`/`intentId`, persisted on the dialog's claim so a retry replays the same intent; C8 retry; `too_deep` → the
  3A failure notice), then invites on the nested root; returns the root id the dialog now targets. The dialog shows the
  target root's effective people (inherited rows: lock icon, role menu lists only higher roles, no Remove) and its title
  per Global Constraints. The menu on a mounted top is the nested root's (Share…, download modes, Version history, Show
  transfers) without *Stop syncing* or *Make local*; items inside it get the ordinary in-root menu.

- [ ] **Step 1: Write the failing tests:** `Share title names the clicked item` (note basename, file name, folder name);
  `opening Share does not split`; `first invite on a sub-item splits once then invites` (second invite → no split);
  `a retried split replays the same intent`; `split busy retries then one notice` (fake clock, 120 s cap);
  `inherited person offers only higher roles and no Remove`; `panel People follows the open file and Share opens it`
  (file inside N → N's people; inside R → R's people, header names the file); `viewers and editors see no Share`;
  `a mounted top offers neither Stop syncing nor Make local`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/shareModal.test.ts tests/menus.test.ts tests/akashicPanel.test.ts tests/syncRootActions.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass. **Step 5: Commit** `plugin UI: share any item; split on first invite; panel per file`.

### Task 10: Plugin — sharing a note with its embeds; the recipient's group folder

**Files:**
- Create: `plugins/core/src/sync/companions.ts`, `plugins/core/tests/syncCompanions.test.ts`
- Modify: `ui/ShareModal.ts` (embeds row), `sync/rootActions.ts` (split ticked companions, invite with `withRoots`,
  `grantCompanions` for later embeds; accepting a group places it), `sync/accountSync.ts` (a companion whose lead is
  held standalone lands in the lead's group folder), `ui/AkashicPanel.ts` (a group shows as one invitation)

**Interfaces:**
- Consumes: Task 4 groups; Task 9 `shareItem`.
- Produces: `embeddedCompanions(cache: MetadataCache, note: TFile, engine: CompanionEngine): CompanionCandidate[]`
  (`{path, rootId, rel, name, isImage, shared: boolean}`: embeds resolved with `getFirstLinkpathDest`, non-note Akashic
  files whose root has the note's owner and where the sharer is manager+, de-duplicated, in embed order; `shared` =
  every current direct grantee of the note's root already reaches it). `groupFolderName(ownerName, noteBasename):
  string` → `` `${ownerName} · ${noteBasename}` ``. The dialog row is ticked by default; unticking excludes a file.
  Opening Share on a note with unshared candidates shows `Also share {n} new files it uses` (ticked) and applies it with
  `grantCompanions` on confirm.

- [ ] **Step 1: Write the failing tests:** `embeds of a note are offered ticked` (copy per Global Constraints for images
  vs mixed); `local, foreign and note embeds are not offered`; `an unticked embed is not shared`; `group accept places
  the note and its files flat in one folder` (MemoryVault + fake MetadataCache: `![[img.png]]` resolves to the placed
  file; keep-both on a name collision); `new embeds are offered next time and granted to current people only`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncCompanions.test.ts tests/shareModal.test.ts tests/syncRootActions.test.ts tests/syncAccountSync.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass. **Step 5: Commit** `plugin: share a note with the files it embeds`.

### Task 11: Plugin UI — invitations under `Shared with me` in the explorer

**Files:**
- Create: `plugins/core/src/sync/invitationActions.ts` (one in-flight/settled set shared by the panel and the explorer)
- Modify: `ui/explorer.ts`, `ui/AkashicPanel.ts` (use the shared actions), `ui/uiState.ts`, `main.ts`, `styles.css`;
  tests `explorer.test.ts`, `akashicPanel.test.ts`, `invitations.test.ts`

**Interfaces:**
- Consumes: `uiState.invitations` (3R-1), Task 10 group placement on accept.
- Produces: `InvitationActions.answer(id, accept): Promise<void>`, `inFlight(id): boolean`, `subscribe(listener)`.
  Explorer: while invitations wait, the always-local `Shared with me` folder exists (created by the plugin only then);
  its row shows the `{n} new` badge; its children container shows one injected row per invitation (`{owner} · {name}`,
  `Accept`, `Decline`; injected rows are marked like the summary row and never become vault files). Under 600 px the
  rows render as cards `{owner} shared “{name}” with you` at the bottom of the drawer (PhoneFiles mockup).

- [ ] **Step 1: Write the failing tests:** `invitation rows render under Shared with me with Accept and Decline`;
  `answering from the explorer disables both surfaces`; `Shared with me is created only while an invitation waits`;
  `the folder badge counts waiting invitations`; `phone width renders cards`; `injected rows never reach the vault`.
- [ ] **Step 2: Run** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/explorer.test.ts tests/akashicPanel.test.ts tests/invitations.test.ts"` → fail.
- [ ] **Step 3: Implement.** **Step 4: Run** → pass; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `plugin UI: invitations wait under Shared with me in the explorer`.

### Task 12: Live end-to-end — sharing part of a folder

**Files:**
- Create: `plugins/core/tests/e2e/nesting.test.ts`
- Modify: `scripts/e2e.sh` (add the suite and its log canaries), `plugins/core/tests/e2e/support.ts` (helpers only)

- [ ] **Step 1: Write the scenarios** (real backend + relay; owner devices A and B, second account C; reuse the
  suite's sessions — the owner email allows 3 codes per 15 min, and device storage reads are capped at 60/min):
  `share a sub-folder: B hands it over with zero transfers`; `C sees only the sub-folder under Shared with me and edits
  converge`; `typing on B across the split lands in the nested root`; `a rename queued on B at the split lands once`;
  `role change on the outer folder kicks C's nested connections`; `removing C from the sub-folder closes C's
  connections within 5 s`; `share a note with its image: C sees both and the embed resolves`; `owner deletes the shared
  sub-folder → C gets one notice; restoring brings it back`; `0.6 client is refused and deletes nothing` (raw API at
  revision 6 on the split root → 426 on tree, feed and ops; its listings omit the nested root).
- [ ] **Step 2: Run** `ch run scripts/e2e.sh` → the new suite fails until wiring gaps are fixed. **Step 3: Fix** only
  wiring defects (anything else goes back to its task). **Step 4: Run** `ch run scripts/check.sh` → all gates pass.
- [ ] **Step 5: Commit** `e2e: sharing part of an Akashic folder on three devices`.

### Task 13: Documentation and deployment preparation

**Files:**
- Modify: `docs/decisions.md` (ADR-019: nesting, inheritance, split, mounts, adoption, groups, C1–C11, S1),
  `docs/test-matrix.md` (§13: schema-9 roll checks + device rows N1–N10), the runbook (schema-9 roll), `README.md`
  (sharing part of a folder), `docs/release-notes/0.7.0-beta.1.md`, `HANDOFF.md`

- [ ] **Step 1:** Write ADR-019 and §13. Rows (*check → expected → server evidence to collect*): N1 the owner shares a
  sub-folder from the iPad with the second account on Android; N2 the owner's other device hands it over with no
  downloads (transfer counts); N3 live edits converge between the accounts; N4 a note with two images (one bare-name
  embed, one path-style embed — record whether the path-style one resolves); N5 Accept/Decline from the explorer,
  phone card; N6 the panel's People/Share follow the open file; N7 a role change on the outer folder reaches the nested
  share (kick timing); N8 delete rules (refused for an editor, allowed for the owner, restore); N9 a device still on
  0.6.0-beta.3 when the folder is split — update notice, nothing deleted (run **before** upgrading it); N10 the second
  account removed from the outer folder keeps a direct sub-folder grant.
- [ ] **Step 2:** Prepare the schema-9 roll (stopped-stack backup recipe per the runbook, pre/post row counts per table,
  `feed_events` seqs identical, `min_client_revision` unchanged on every existing root) and the beta notes; do not deploy
  or publish.
- [ ] **Step 3:** `ch run scripts/check.sh` → green. **Step 4: Commit** `docs: 3R-2a decisions, test matrix §13, roll prep`.
