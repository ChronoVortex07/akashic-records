# Per-file sync status and no-trace access loss — design (2026-12-13)

Status: **APPROVED by the owner 2026-12-13 (as written)**. Piece 1 of 2 from the 2026-12-12/13 brainstorm (piece 2, managed note media in
`Akashic Media/`, gets its own design). Brainstormed with codex-astra (GPT-6.3); its report and a builder check by
astra are the evidence for "Today". Calls marked *(my call)* are the controller's and are listed for the owner in §11.

## 1. Intent

The owner revoked a recipient's access to a shared folder and the recipient's vault kept a local folder holding
`Unsynced changes/`. The owner wants:

- **No relocation as a sync signal.** Each file tracks its own sync status in place and syncs when it can; the plugin
  never moves files into a separate folder because something could not sync.
- **No trail after losing access.** Revocation (and leaving) removes what was shared, completely: no rescue folder, no
  Obsidian-trash copy, no empty placement folders.

**Owner principle (ruling 2026-12-13): access controls hold more weight than saving files.** Where access is the
reason a write cannot land, the write is discarded, not kept. This supersedes the 3A/ADR-017 rule "on downgrade or
access loss, preserving data wins" and the rescue lines in the folder design §5.3/§5.5.

## 2. Today (verified in code)

- Viewer edits, edits refused after a downgrade, and unadmitted local edits at removal/leave are moved into a
  local-only `Unsynced changes/` folder — inside the root's placement for folder roots, at the vault level for file
  roots (`sync/engine.ts:1428-1438`) (`sync/roleGate.ts` `chooseRescueFolder`, `.akashic-rescue` marker; F2 provenance
  in `main.ts:526-571`, which only accepts vault-top folders; `sync/rootRuntime.ts` `settleAccess`,
  `rescueAccessEdits*`).
- On loss, synced files go to Obsidian's `.trash` (`obsidianAdapter.ts:189-193` `vault.trash(file, false)`), the
  rescue folder stays, the root is unbound (`engine.ts` `removeHeldRoot`, `deleteRootStorage`, which keeps a path
  reservation, `engine.ts:1510-1518`). Owner roots also enter this path today, e.g. when the owner trashes the root
  from another device (`tests/syncMultiRootEngine.test.ts:1657-1682`).
- **Bug — false rescue:** on removal `rescueAccessEdits` runs with `everyCache = true`, so every note with a non-empty
  Yjs update log is copied into `Unsynced changes/` without comparing it to the synced text
  (`rootRuntime.ts:940-953`). Remote updates are persisted in that log too (`docs.ts:880-900`), so a recipient who
  only *received* notes gets a rescue folder. Astra also reproduced rescues from a download interrupted between its
  disk write and its durable receipt, and from an unchanged attachment whose recorded mtime differs. This is very
  likely what the owner saw.
- **Bug — empty placement left behind:** the placement top is omitted from the root-relative inventory
  (`placedAdapter.ts:40-46`), so the placement folder can remain even with no rescue.
- Survivor relocation (`engine.ts:444-506`) considers only registered mount relationships and continues the parent's
  cleanup when one child's relocation fails.
- Per-file badges exist for attachments only: transferring, arriving, waiting for storage, too large, not synced, not
  downloaded (`rootRuntime.ts:~490-530`, `ui/explorer.ts` `syncBadgeView`, `ui/noteHeader.ts`). Notes have no real
  status: the explorer shows "synced" by default (`ui/explorer.ts:406-422`) and the pending-note count measures local
  persistence work, not server acknowledgement (`docs.ts:236-250`).
- Durability: a relay acknowledgement precedes the backend's store. Hocuspocus stores after a 1 s debounce (3 s max
  while edits continue), and failed stores retry with backoff (`services/sync-server/src/server.ts:147-148,492-553`),
  so the gap is usually ≤ 3 s but is not bounded. The device's own Yjs state covers it (`docs/decisions.md:191-195`).
  The sync server has an internal per-note `flush` (`server.ts:802`, used by restore via `SyncClient.flush`).
- Leave today: deleting a standalone shared root's top prompts *Leave ‘X’?* → Leave / Move back
  (`rootActions.ts:582-599`); a mounted top's deletion is kept, not a Leave. The root menu offers *Stop syncing*
  (per device; files stay behind as local files, folder design §5.2).
- Companion grants (embedded files shared with a note, ADR-019) are independent direct grants: removing a person from
  the note ends only that one share row (`backend/.../sync/shares.py:625-643`), so they keep the note's images.

## 3. Goals

1. Every Markdown note and attachment in an Akashic root shows its own sync status in place (explorer row + note
   header), and pending work retries automatically.
2. Losing access to a root you don't own (removal by an owner/manager, removal of an ancestor grant, the owner trashing
   the root) leaves **nothing** of that root in your vault: not in the folder tree, not in Obsidian's trash (from the
   plugin's own actions), no empty folders.
3. Unsent edits are discarded on access loss and counted in the one existing access notice.
4. Leave never loses work the device can still upload: it uploads first; discarding needs "Leave anyway".
5. The `Unsynced changes/` mechanism is removed entirely, which also removes the false-rescue bug.
6. Removing someone from a shared note also removes them from the files that were shared with it.

## 4. Non-goals

- Recalling copies already exported, copied by the user, backed up, held in another app, or put in the trash by the
  user's **own** delete (their Obsidian "Deleted files" setting applies). The plugin never reads or purges `.trash`.
- Per-edit durable server receipts (approach B) — not built; see §6.
- Folder rows showing an aggregate status. *(my call)*
- Managed media (piece 2).

## 5. Anti-goals (would be a failure even if it works)

- Deleting anything outside the lost root's own placement, or any path holding a root the person still has.
- A device publishing edits it refused locally as a viewer after an upgrade or reconnect.
- One notice per file (owner rule: one notice per access change; edit attempts on view-only content at most one
  notice every few seconds, as today).
- Explanatory helper text in the UI (owner ruling 2026-12-07).

## 6. Approaches considered (owner picked A, 2026-12-13)

- **A — plugin rework + small server changes (picked).** Remove rescue; delete instead of trash on access loss; prune
  plugin-created folders; per-file badges; the Leave endpoint has the sync server store that root's in-flight edits
  before ending the membership. "Synced" means relay-acknowledged everywhere except Leave, where the flush makes it
  stored. (The companion cascade in §7.6 is a second small server change that follows from goal 6.)
- **B — durable per-edit receipts.** The server acknowledges only once an edit is on disk; "synced" always means
  stored. Changes the plugin ↔ sync-server protocol, larger roll; only matters in the store gap A closes for Leave.
- *Ruled out:* shared items opened only inside plugin views (no vault files) — loses Obsidian search, backlinks and
  offline use; astra's "private drafts" (refused work kept in plugin storage) — contradicts the owner principle.

## 7. Design

### 7.1 Per-file sync status

Each tracked note and attachment has one status, persisted with the root's local state so it survives restarts:

| Status | Meaning | Badge (explorer + note header) | What happens |
|---|---|---|---|
| Synced | Server has acknowledged the current local content | none | — |
| Not uploaded | Local changes the server hasn't acknowledged (offline, connecting, queued), incl. queued creates/renames/moves/deletes | upload-pending icon, label "Not uploaded" | Retries automatically |
| Uploading / Downloading / Arriving | (existing) | existing progress badges | existing |
| Waiting for storage | (existing quota park) | existing | existing |
| Too large / Not synced / Not downloaded | (existing) | existing | existing |

- **Notes are new here.** A note is *Not uploaded* when a local change (editor or disk ingestion) produced a Yjs
  update the relay has not acknowledged, or its file on disk differs from the last synced text and has not been
  ingested yet (the existing `fileBehind` rule still counts as unchanged). It returns to *Synced* on acknowledgement.
  The flag is per note, durable, and is never set by received (remote) updates — the distinction the false rescue
  lacked. The explorer must stop defaulting notes to "synced".
- **Upgrade from older versions** *(my call)*: older Yjs logs don't separate local from received updates. On first
  start a note is *Not uploaded* only if its disk text differs from the synced text (and isn't `fileBehind`);
  otherwise *Synced*. The first online sync re-sends anything the server lacks (state-vector exchange), as today. A
  discard count on a device revoked before it ever reconnects is therefore best-effort.
- The Akashic panel's root status shows "N not uploaded" when N > 0 *(my call: a count, no list)*.
- Badge labels are the only text; no explanatory copy.

### 7.2 Writes refused because of access

The rule: **restore the shared version, discard the write.** No copy is kept anywhere.

- **Viewer edits** (only possible from other apps or core actions; editors are already read-only for viewers): a
  modified note/file is rewritten with the synced content; a created file or folder inside the view-only root is
  deleted permanently; a rename/move/delete is undone (the existing undo paths stay; only their rescue half goes). One
  notice per few seconds at most (existing throttle).
- **Downgrade to viewer with unsent edits:** discarded; files restored to the server version; the one existing "now
  view-only" notice appends the count: *"{item} is now view-only for you · {n} unsent changes discarded"* (clause
  only when n > 0).
- **Upgrade viewer → editor:** viewer-era differences were already reverted; reconcile from the server; nothing the
  device refused as a viewer is published (replaces the `upgradeReset` rescue).
- **Offline role changes** *(my call)*: a device that was offline through a downgrade and back never learns of the
  viewer period; the server's role when the upload arrives decides. No role history is added.
- Any other permission refusal of a queued write follows the same rule. Transient failures (offline, quota, 5xx, rate
  limit) are **not** refusals: the file stays *Not uploaded* / *Waiting for storage* and retries.

### 7.3 Access loss for a root you don't own

Covers removal, ancestor removal, the owner trashing the root, and Leave (§7.4). Per lost root, resumable after a
crash (persist a cleanup intent before step 4; re-runs are idempotent):

1. **Confirm loss** with an authenticated listing, as `AccessMonitor` does today (network errors and expired sessions
   are never loss). An offline device confirms on reconnect **before** sending any pending note or file write.
2. **Freeze:** stop editors, transfers, retries and event ingestion for the root (existing `stopComponents` /
   `drainRetiredFiles`).
3. **Count unsent work** = files under the placement with any unsent change: *Not uploaded*, uploading, waiting for
   storage, too large, or a queued tree operation. *(my call)*
4. **Relocate survivors first.** A survivor is any root this device holds whose placement lies under the lost
   placement — found by path containment over all held roots, not only registered mounts — that the person still has
   (nested roots with their own grant, their own roots placed inside). Existing `prepareMountedLossNow` moves them to
   their own placements.
5. **Delete the placement subtree permanently** — every file and folder under the lost root's recorded placement path,
   including unsent work, files too large to sync, and unindexed occupants (e.g. OS dot-files), via permanent delete,
   never `vault.trash`. *(my call: the whole subtree, not only tracked nodes.)* Safety rules:
   - A survivor whose relocation failed keeps its path: the delete skips it, the cleanup intent stays open, and it
     retries (never delete a path holding a live root).
   - The path deleted is exactly the registry's recorded placement of that root. If it can't be verified (no record,
     record points elsewhere, the vault top), delete only tracked nodes and plugin-made folders and record a host
     error.
6. **Prune empty plugin-made parents:** `Shared with me/` (and any group folder) if now empty. Never prune a folder the
   plugin did not create.
7. **Clear** the root's local store, caches and placement record (existing `deleteRootStorage`; whether its path
   reservation is still needed once the folder is gone is the builder's call).
8. **Notify once** (existing persisted claim): *"{owner} stopped sharing {item} with you"* (or *"You left {item}"*)
   + *" · {n} unsent changes discarded"* when n > 0. Companions lost with a note are covered by that one notice.

Related cases:

- **Your own root trashed from another device** *(my call)*: this is a delete of your own content, not an access
  change. Your other devices handle it like a remote delete (below), so a copy with unsent edits lands in your
  Obsidian trash, and the root is restorable from server trash for 30 days.
- **Remote deletes** *(my call, extends the principle)*: when someone else deletes a file in a root **you don't own**,
  your device deletes it permanently; in roots **you own**, remote deletes still go to Obsidian's trash as today. A
  mounted shared subtree deleted while its parent stays visible is a remote delete (ADR-019, no sharing notice), so it
  is permanent on non-owner devices too.
- **Stop syncing a root you don't own** *(my call, changes folder design §5.2 for shared roots only)*: this vault stops
  holding it and its files are removed (same steps 2–7, no notice), rather than left behind as local copies that a
  later revocation could never reach. *Add to this vault* brings it back. Your own roots keep today's behaviour (files
  stay as local files).

### 7.4 Leave

1. Entry points as today (deleting a standalone shared root's top → *Leave ‘X’?*; any panel/menu Leave). Leave needs
   a connection: offline, the prompt offers only *Move back* *(my call)*.
2. If anything under the placement (nested roots included) is *Not uploaded* or uploading, the prompt shows
   "Uploading {n} changes…" and waits; when they finish it proceeds automatically.
3. If items remain that can't progress (refused, waiting for storage, too large), the prompt offers **Leave anyway** /
   **Move back**.
4. The plugin calls `POST /v2/vaults/{id}/leave`. **Server change:** before ending the membership, the backend has the
   sync server store now every loaded document under the left root that has unstored changes; then it ends the
   membership and emits kicks. If storing fails, the leave fails (no membership change) and the plugin surfaces the
   error with *Move back* / retry. *(Shape is the builder's: a new internal call "store dirty documents under these
   roots", or `flush` over the root's loaded notes — never loading cold documents.)*
5. Then §7.3 runs with reason "left".

Accepted residuals *(my calls, per the principle)*:
- If the relay crashed after acknowledging an edit and before storing it, and that note was never re-opened, the
  flush can't recover it and Leave deletes the device's copy. Same boundary as today (ADR-017 durability).
- Leave ends access for the whole account. Another of the person's devices that is offline with unsent edits discards
  them on reconnect, with the count in its notice.
- When Leave starts from deleting the top, Obsidian has already applied the person's own "Deleted files" setting to
  those files; that copy is the person's own action and the plugin doesn't purge it.

### 7.5 Companion cascade (server)

When a person's membership of a note ends (removed or left), the server also ends their direct grants on that note's
companions **from the same invitation group**, unless another grant they still hold covers that companion (e.g. the
same image is a companion of another note they still have). One audit entry per share row; access events and kicks as
for any removal. *(my call: follows from goal 6. Piece 2 replaces companions for new embeds; this covers existing
ones.)*

### 7.6 Removing the rescue mechanism

- Delete: rescue folder choice/marker/provenance (`RESCUE_MARKER`, `chooseRescueFolder`, `rescueEntries`,
  `rescueRenames`, `rescueFolderMove`, F2 adoption, `akashic-records-rescue-folders` local-storage key), rescue-count
  notices, `onRescueFolderReady`, and rescue exclusions in the empty-vault check.
- **Existing `Unsynced changes/` folders on devices** *(my call)*: not deleted automatically. They hold content an
  earlier version promised to keep, and most can't be proven plugin-made (F2 proof only covers vault-top ones). They
  become ordinary local folders; the release notes say they can be deleted. (The owner's current leftover is one.)
- Store schema: drop rescue fields from bindings/root records with a migration that tolerates their presence.

### 7.7 Docs and decisions

- New **ADR-020**: the owner principle, superseded ADR-017/§5.2/§5.3/§5.5 rules, Leave's server flush, the companion
  cascade, the status model.
- Test matrix: deployment checks for the Leave flush and companion cascade; device rows for Android + iPad only (owner
  rule): viewer edit reverted; downgrade mid-edit discards with count; removal leaves nothing (explorer + `.trash`);
  removing someone from a note with images removes the images; offline-then-revoked device cleans up on reconnect;
  Leave waits then leaves; Leave anyway; Stop syncing a shared root removes it.

## 8. Constraints

- Obsidian public API only; desktop + Android + iPad; community-directory policy (no private API, no self-update).
- Server enforces access; client behaviour is courtesy. Existing kicks/feeds/notices unchanged except as stated.
- Server changes ship as a normal roll (backend + sync server; no schema change expected — *builder to confirm*).
- Live e2e must cover: removal with received-only notes leaves no folder (the false-rescue regression); downgrade
  mid-edit discards; Leave waits for uploads; offline-then-revoked; companion cascade; a failed survivor relocation
  keeps the survivor. The existing `tests/e2e/sharing.test.ts` rescue assertions are replaced, not deleted. Run
  race-prone e2e under the CPU-limited loop (project lesson).

## 9. Left to the builder

- How per-note *Not uploaded* is tracked durably and cleared on ack (must ignore remote updates).
- The internal sync-server call for Leave's flush and its timeout.
- Ordering inside `settleAccess` / `prepareMountedLossNow` / `removeHeldRoot`, provided §7.3's order (confirm → freeze
  → count → survivors → delete → prune → clear → notify) and crash-resumability hold.
- How the plugin learns which folders it created (placement folders, `Shared with me/`, group folders).
- Badge icon for *Not uploaded* (Lucide, consistent with existing badges).
- Release slotting (beta.4 vs a separate beta) — owner's call at plan time.

## 10. Owner rulings this design rests on

- 2026-12-13: access controls outweigh saving files; revocation discards unsent recipient work (option a).
- 2026-12-13: approach A (plugin rework + Leave server flush).
- 2026-12-13: Leave waits for uploads and offers "Leave anyway".
- 2026-12-03: device checks on Android + iPad only. 2026-12-07: no helper text in UI.

## 11. Controller calls for the owner to check

1. Removing someone from a note also removes them from its images/files (companion cascade, §7.5).
2. *Stop syncing* a root you don't own removes its files instead of leaving local copies (§7.3).
3. Remote deletes in roots you don't own are permanent; in your own roots they still go to Obsidian's trash (§7.3).
4. Your own root trashed from another device → your other devices put it in Obsidian's trash, unsent edits included
   (§7.3).
5. Access loss deletes the whole placement folder, including anything else put inside it (§7.3 step 5).
6. Existing `Unsynced changes/` folders are left for you to delete (§7.6).
7. Leave needs a connection; Leave from one device discards unsent edits on your other offline devices (§7.4).
