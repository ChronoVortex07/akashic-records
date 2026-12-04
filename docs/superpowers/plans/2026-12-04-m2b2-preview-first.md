# Milestone 2B.2 — Preview First Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A new file added on one device appears on the owner's other devices — in the explorer and as a preview card
with its thumbnail and upload progress — within about a second of the sender announcing it, instead of after its last
byte is uploaded.

**Architecture:** The sender starts each upload (the "announcement") as soon as the file is queued and posts its
thumbnail before sending pieces. Python describes an open first-version upload on the node (`incoming`) and announces
every change to it, and to thumbnail availability, through ordinary `node.upsert` feed events. Thumbnails move from
"per version" to "per (file, content hash)" so an upload's thumbnail is its version's. Receivers create 2B.1
placeholders for incoming files on every platform and show progress in the explorer, preview cards and the open view.
Long transfers stop monopolising FileManager's serial section, so announcements and incoming files are handled while
another file is being sent or fetched.

**Tech Stack:** unchanged (no new dependencies).

**Spec:** `docs/superpowers/specs/2026-12-04-m2b2-preview-first-design.md` (owner-approved), on top of the 2B and 2B.1
designs and ADR-014/015.

**Branch:** `m2b2-preview-first` (cut from `main` 3ac62e8, holds the design). Merge only after the final review.

## Global Constraints

- Everything in the 2B and 2B.1 plans' Global Constraints still holds (Docker-only scripts, `filterwarnings = error`,
  TS 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, 32-hex ids, logs carry ids only, `a+r` on new files, one
  guard per route, mutation-check security controls and record them in `docs/test-matrix.md` §1; placeholders are
  exactly 0 bytes, plugin-made only, never uploaded while empty, never written over bytes, FileState is the authority).
  **Change:** placeholders are no longer mobile-only — any platform creates one for an **incoming** file.
- **`incoming`** (node views only, `null` otherwise): `{ "sha256", "size", "received", "device_name", "thumbnail" }`,
  present only for a `file` node with **no current version** and at least one upload in status `open` or
  `committing`; the most recently active such upload is described (`last_activity_at DESC, id`). `received` = bytes
  of verified pieces (the last piece counts its real length); `device_name` = `device_sessions.name` of the uploading
  session (nullable); `thumbnail` = a thumbnail exists for (node, that sha256).
- **`content.thumbnail`** (bool): a thumbnail exists for (node, current version's sha256). Absent from the plugin's
  view of an older server ⇒ "unknown" ⇒ 2B.1 behaviour.
- **Announcement events:** `node.upsert` for the node when `incoming` appears or changes sha, on progress **at most once
  per upload every 2 s and only after ≥ 5 % of `size` more arrived since the last progress event**, when a thumbnail
  is stored for the node's current or incoming sha256, and when `incoming` disappears without a commit (cancel, intent
  cancel, mismatch discard, expiry). None of them changes `content.seq`. No new feed kind.
- **Thumbnail routes:** `PUT /v2/files/{node_id}/thumbnails/{sha256}` (WRITE; accepted only while the node has a
  version or an `open`/`committing` upload with that sha256, else 404; raw body ≤ **49,152** bytes;
  `image/jpeg` `FF D8 FF` or `image/webp` `RIFF`…`WEBP`; magic only, never decoded; first wins, later PUTs 200
  no-ops; rate 120/min/session) and `GET` (READ; 2B download headers; rate 600/min/session). The 2B.1
  `…/versions/{version_id}/thumbnail` routes stay as aliases of (node, version.sha256). Not audited.
- **Unchanged limits:** 4 MiB pieces, 8 open uploads per user, 24 h upload expiry, 20 MiB mobile threshold, 256 MiB
  file cap, thumbnail ≤ 320 px and 10 s render timeout.
- **Memory:** a transfer may hold one file's bytes; while one is active, other work may read at most
  **`INTERLEAVED_READ_LIMIT = 20 * 1024 * 1024`** more bytes (larger local files wait until the transfer ends).
  Announce-time thumbnails read bytes only for images and PDFs at or under that limit; videos render from the path.
  **Ruling (plan):** the design's memory anti-goal wins over §5.1's "announced as soon as queued" in one case: a local
  file over 20 MiB added *while another file is transferring* is announced when that transfer ends. Files dropped
  together are all announced at once (they are queued before any transfer starts). Cost if wrong: a second large
  video waits for the first one's upload before other devices see it.
- **Copy (sentence case):** "Uploading from {device} — {n}%", "Waiting for {device} — {n}%" (after
  **`STALLED_MS = 120_000`** without a `received` change, measured on the receiving device), "Opens when the upload
  finishes"; `{device}` falls back to "another device".
- 0.4.0-beta.2 devices must keep working against the new server unchanged (they see files at commit).

## Review Focus

1. **Interleaving touches the active transfer's node.** A hook for the node being sent or fetched (local edit, rename,
   remote delete) must wait for the transfer step to end. Test: Task 4 `hooks for the active node wait for its
   transfer`.
2. **A placeholder filled on the receiver while the sender is still uploading.** Both commits must survive (newest
   wins, the other stays in history); neither device loses bytes. Test: Task 7 `writing into an incoming placeholder
   uploads a competing first version`.
3. **Progress churn.** A slow 256 MiB upload must emit at most ~20 progress events, and an unchanged node event must be
   a no-op on 0.4.0-beta.2 code. Tests: Task 2 `progress events are throttled by time and fraction`; Task 3
   `an unchanged node upsert is a no-op` (written first, against today's code).
4. **An abandoned upload on a file the receiver opened.** Expiry removes the still-empty placeholder even if pinned,
   and an open view of it closes its card without errors. Tests: Task 7 `incoming placeholder removed when the upload
   goes away`; Task 8 `open view of an incoming file that disappears`.
5. **A thumbnail for content that has been replaced.** A PUT for a sha256 that is no longer current or incoming is
   refused, and a device never shows an old content's thumbnail on new content. Tests: Task 1
   `thumbnail for unreferenced content is refused`; Task 6 `thumbnail follows the content hash, not the node`.

---

### Task 1: Server — thumbnails per content, migration 0006

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0006_preview_first.sql`
- Modify: `backend/src/knowledge_api/sync/files.py`, `sync/quota.py`, `sync/maintenance.py`, `api_files.py`, `app.py`
  (body-limit override `r"/v2/files/[^/]+/thumbnails/[^/]+"` → 49,152), `contracts/openapi.json` (regenerate)
- Test: `backend/tests/test_sync_files.py`, `test_api_files.py`, `test_sync_quota.py`, `test_sync_maintenance.py`,
  `test_sync_schema.py`, `test_route_inventory.py`, `test_contracts.py`

**Interfaces:**
- Migration 0006: `thumbnails` becomes `(node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, content_sha256
  TEXT NOT NULL, sha256 TEXT NOT NULL REFERENCES blobs(sha256), size INTEGER NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, content_sha256))`, existing rows carried over through their version (`INSERT OR IGNORE … SELECT
  v.node_id, v.sha256, t.sha256, t.size, t.created_at`); `uploads` gains `announced_received INTEGER NOT NULL DEFAULT 0`
  and `announced_at TEXT` (used by Task 2).
- Produces: `FileService.put_content_thumbnail(user_id, session_id, node_id, sha256, data, content_type) -> bool`
  (True when stored); `FileService.get_content_thumbnail(user_id, node_id, sha256) -> bytes` (`NotVisible` when
  absent); `put_thumbnail`/`get_thumbnail` (version routes) resolve the version's sha256 and delegate;
  `FileService._publish_if_visible(conn, node, sha256) -> int | None` writes the `node.upsert` event when sha256 is the
  node's current content or the sha256 of an open/committing upload on a node with no current version (callers
  publish after the transaction). Quota and blob GC join thumbnails through `node_id`. Maintenance deletes thumbnail
  rows with no version and no open/committing upload of (node, content_sha256) before its blob GC pass.
- **Ruling (plan):** unreferenced thumbnail rows are collected by the 60-second maintenance pass (plus the node
  cascade), not inline in every cancel/expiry/version-delete path as the design's wording suggests. One sweep cannot be
  missed by a future deletion path. Cost if wrong: a cancelled upload's ≤ 48 KiB thumbnail counts toward quota for up
  to a minute.

- [ ] **Step 1: Failing tests:** `test_migration_0006_from_schema_5` (rows re-keyed, counts equal);
  `test_content_thumbnail_round_trip`; `test_thumbnail_accepted_for_open_upload_before_commit`;
  `test_thumbnail_for_unreferenced_content_is_refused` (Review Focus 5);
  `test_upload_thumbnail_becomes_the_version_thumbnail` (no second PUT);
  `test_restored_version_keeps_its_thumbnail`; `test_version_thumbnail_routes_alias_content`;
  `test_thumbnail_store_announces_current_and_incoming_only` (feed row written, `content.seq` unchanged; none for an
  older version's sha256); `test_unreferenced_thumbnail_rows_and_blobs_are_collected` (after upload cancel/expiry);
  `test_thumbnail_counts_in_quota_once` (adjusted); existing 2B.1 validation, permission and header tests re-pointed at
  both route shapes; route inventory and body-limit boundary (49,152 → 200, 49,153 → 413) for the new route.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_files.py tests/test_api_files.py tests/test_sync_quota.py tests/test_sync_maintenance.py tests/test_sync_schema.py tests/test_route_inventory.py tests/test_contracts.py -q"` → FAIL.
- [ ] **Step 3: Implement**, regenerate `contracts/openapi.json` (`python -m knowledge_api.cli openapi`, inside the test
  image), review the API diff.
- [ ] **Step 4: Run** the same command → PASS; then `ch run scripts/test-backend.sh -q` → PASS.
- [ ] **Step 5: Commit** `git commit -m "server: thumbnails belong to (file, content hash); migration 0006"`.

### Task 2: Server — `incoming` on node views and announcement events

**Files:**
- Create: `backend/src/knowledge_api/sync/node_rows.py`
- Modify: `sync/models.py`, `sync/tree.py` (the three node SELECTs and `_encode_result`/`_decode_result`),
  `sync/files.py` (`_result`, `_start_upload`, `put_piece`, `cancel_upload`, `cancel_upload_intent`,
  `_discard_upload_in_transaction`, `expire_uploads`), `schemas.py`, `contracts/openapi.json`,
  `contracts/examples/sync/NodeView--incoming.json` (new), `NodeView--file.json` (adds `thumbnail`)
- Test: `backend/tests/test_sync_files.py`, `test_sync_tree.py`, `test_sync_feed.py`, `test_contracts.py`

**Interfaces:**
- Produces: `models.IncomingContent(sha256: str, size: int, received: int, device_name: str | None, thumbnail: bool)`;
  `FileContent.thumbnail: bool = False`; `NodeView.incoming: IncomingContent | None = None` (defaults keep existing
  constructors valid); `node_rows.NODE_COLUMNS` / `node_rows.NODE_JOINS` (SQL for alias `n`, including the content
  thumbnail flag, the described upload, its device name and its thumbnail flag) and `node_rows.node_view(row) ->
  NodeView`, used by every node SELECT and by `FileService._result`; schemas mirror the dataclasses. Stored op results
  without the new fields decode with the defaults.
- Events per Global Constraints. Progress state lives in `uploads.announced_received` / `announced_at` (written in the
  same transaction as the event). An upload on a node that already has a current version never emits announcement
  events.

- [ ] **Step 1: Failing tests:** `test_tree_and_feed_describe_an_open_first_upload`; `test_incoming_received_counts_verified_piece_bytes`
  (short last piece); `test_incoming_names_the_uploading_device`; `test_incoming_absent_for_a_new_version_of_existing_content`;
  `test_most_recently_active_upload_is_described`; `test_upload_start_announces_a_new_file`;
  `test_progress_events_are_throttled_by_time_and_fraction` (Review Focus 3: fake clock; 64 pieces → ≤ 20 events; none
  before 2 s; none before +5 %); `test_cancel_intent_and_expiry_announce_the_disappearance`;
  `test_announcement_events_leave_content_seq_unchanged`; `test_stored_op_result_without_new_fields_decodes`;
  `test_commit_result_carries_thumbnail_flag`; contract examples validate.
- [ ] **Step 2: Run** `ch run "scripts/test-backend.sh tests/test_sync_files.py tests/test_sync_tree.py tests/test_sync_feed.py tests/test_contracts.py -q"` → FAIL.
- [ ] **Step 3: Implement**; regenerate `contracts/openapi.json`.
- [ ] **Step 4: Run** → PASS; `ch run scripts/test-backend.sh -q` → PASS.
- [ ] **Step 5: Commit** `git commit -m "server: node views describe incoming uploads; announcement events"`.

### Task 3: Plugin — contract, API, store v8 and tree carry the new fields

**Files:**
- Modify: `plugins/core/src/sync/contract.ts`, `api.ts`, `store.ts`, `tree.ts`
- Test: `plugins/core/tests/syncApi.test.ts`, `syncStore.test.ts`, `syncTree.test.ts`, `syncFiles.test.ts`, `units.test.ts`

**Interfaces:**
- Produces: `contract.IncomingContent { sha256: string; size: number; received: number; device_name: string | null;
  thumbnail: boolean }`; `FileContent.thumbnail?: boolean`; `NodeView.incoming?: IncomingContent | null` (a present but
  malformed `incoming` fails the node parse, like `content`). `SyncApi.putContentThumbnail(nodeId: string, sha256:
  string, data: Uint8Array, type: ThumbnailType): Promise<void>`; `SyncApi.getContentThumbnail(nodeId: string, sha256:
  string): Promise<Uint8Array | null>` (404 → null). `store.LocalIncoming { sha256; size; received; deviceName: string |
  null; thumbnail: boolean }`; `LocalNode.incoming?: LocalIncoming | null`; `LocalNode.contentThumbnail?: boolean`
  (undefined = server did not say); `DATABASE_VERSION = 8`: object store `contentThumbnails` keyed by `key =
  \`${nodeId}:${sha256}\`` with `ContentThumbnailRecord { key; nodeId; sha256; data: Uint8Array | null; type: string |
  null; fetchedAt: number }` and `LocalStore.contentThumbnail(nodeId, sha256)` / `putContentThumbnail(record)`; the v7
  `thumbnails` store is deleted on upgrade (a cache). `TreeSync.applyUpsert` treats a change of `incoming` or of the
  content thumbnail flag as a change (persist, fire `fileContentChanged`); `withNewestFileContent` keeps
  `contentThumbnail` with the content it describes.

- [ ] **Step 1: Write first, against today's code, and commit separately:** `an unchanged node upsert is a no-op`
  (FileManager receives `fileContentChanged` for a node whose content and state are unchanged → no transfer, no
  FileState write, no disk write; Review Focus 3). Then failing tests: contract parse of `NodeView--incoming.json` and
  malformed `incoming`; API routes and 404 → null; `store v7 → v8 keeps nodes, file states and transfers`; `tree stores
  incoming and fires a hook when only incoming changes`; `tree ignores a stale view with an older revision even if its
  incoming differs`.
- [ ] **Step 2–4:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin test"` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: contract, API, store v8 and tree carry incoming and thumbnail flags"`.

### Task 4: Plugin — transfers yield between pieces and ranges

**Files:**
- Modify: `plugins/core/src/sync/files.ts`
- Test: `plugins/core/tests/syncFiles.test.ts`

**Interfaces:**
- Produces: `FileManager.serviceBetweenSteps(active: Job): Promise<void>` (private), called after every piece PUT in the
  upload loop and after every range GET in the download loop, inside the existing serial section. It processes queued
  hooks in order **except** hooks for `active.nodeId` (left queued, in order); a `local` hook whose file is larger than
  `INTERLEAVED_READ_LIMIT` is left queued too; it never calls `drain()` (new jobs join the queue and run in order after
  the active one). The outer transfer re-reads node, transfer and stat after it returns, as it already does between
  pieces. No new concurrency: everything still runs in the one serial section.

- [ ] **Step 1: Failing tests** (hold a piece PUT / range GET with a deferred): `a remote incoming node is handled
  while another file uploads`; `a small local file created during an upload is queued before the upload ends`; `a large
  local file created during an upload waits for it`; `hooks for the active node wait for its transfer` (Review Focus 1:
  edit, rename and remote delete of the active node each wait, then apply in order); `no nested drain while
  interleaving`; `a download yields between ranges`.
- [ ] **Step 2–4:** run the plugin tests → FAIL → implement → PASS; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: long transfers yield to other files between pieces and ranges"`.

### Task 5: Plugin — the sender announces before sending

**Files:**
- Modify: `plugins/core/src/sync/files.ts`, `plugins/core/src/sync/engine.ts` (wire `afterAnnounce`)
- Test: `plugins/core/tests/syncFiles.test.ts`, `syncEngine.test.ts`

**Interfaces:**
- Consumes: Task 4's interleaving (announcements of files queued during a transfer happen between its pieces).
- Produces: `FileManager.announce(nodeId: string, disk: DiskSnapshot): Promise<StartUploadResponse | null>` (private):
  the **single upload entry** — runs the S11 `mayUploadEmpty` check first (refused ⇒ null, nothing sent), calls
  `startUpload` with the transfer's intent, checkpoints `uploadId`, then calls `deps.afterAnnounce(nodeId, sha256, path,
  { size, mtime })` once per (node, sha256). `queueUpload` calls it right after persisting the transfer (errors there
  are swallowed and left to the sender, which repeats the idempotent start in its turn); `sendUpload` calls it instead
  of its own start. `FileManagerDeps.afterAnnounce(nodeId: string, sha256: string, path: string, stat: { size: number;
  mtime: number }): void`. The file's bytes are released after announcing unless it is the next to send.
- **Ruling (plan):** the thumbnail is *requested* right after the start answers and renders alongside the pieces; it
  does not hold them. Holding would delay every upload by up to the 10 s render limit, and order no longer matters
  because thumbnail availability is announced (design §5.3). Cost if wrong: a preview can trail the start by the render
  time (≤ 10 s), never by the upload.

- [ ] **Step 1: Failing tests:** `three files dropped together are all announced before the first piece`; `announcing
  is refused for a plugin-made empty placeholder` (S11 through the early path); `a file queued during an upload is
  announced between that upload's pieces`; `announce failure leaves the transfer for the sender` (quota, 8-upload cap,
  network); `an announced file edited before its turn is re-announced` (mismatch path); `announcing keeps at most one
  extra file's bytes` (spy on reads); `afterAnnounce runs before the first piece of that file`.
- [ ] **Step 2–4:** run → FAIL → implement → PASS; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: announce every queued upload before sending pieces"`.

### Task 6: Plugin — thumbnails by content, fetched when the server says they exist

**Files:**
- Modify: `plugins/core/src/sync/thumbnails.ts`, `thumbnailRenderer.ts` (`bytes: Uint8Array | null`; video ignores
  it), `files.ts` (deps below), `engine.ts`, `embeds.ts` (callers switch keys)
- Test: `plugins/core/tests/syncThumbnails.test.ts`, `previewCard.test.ts`, `syncEmbeds.test.ts`

**Interfaces:**
- Produces: `ThumbnailService.afterAnnounce(nodeId, sha256, path, stat)` (serial job: skip if a thumbnail is already
  known for (node, sha256); skip if the file's stat no longer equals `stat`; read bytes only for images/PDFs ≤
  `INTERLEAVED_READ_LIMIT`; render; re-check stat; `putContentThumbnail`; cache);
  `afterCommit(nodeId, sha256, path)` becomes the fallback (only when no thumbnail is known for that content; keeps
  2B.1's hash check); `thumbnailFor(nodeId, sha256)`, `subscribe(nodeId, sha256, listener)`, `prefetch(nodeId,
  sha256)` replace the version-keyed forms; `FileManagerDeps.prefetchThumbnail(nodeId: string, sha256: string)`
  replaces the version-keyed dep; `FileManagerDeps.thumbnailSignal(node: LocalNode): void` is called by FileManager for
  every `remote` hook it handles (Task 3 makes every `incoming`/flag change fire one) and the engine wires it to
  `ThumbnailService.notifyNode(node)`, which fetches and notifies listeners when the node's flag (`contentThumbnail` or
  `incoming.thumbnail`) turned true. When the
  flag is `false` nothing is fetched; when it is `undefined` (older server) 2B.1's fetch-and-remember-404 behaviour
  remains. Backfill keys by content.

- [ ] **Step 1: Failing tests:** `announce renders from the local file and posts by content hash`; `video renders
  without reading bytes`; `a changed file is not thumbnailed with the announced hash`; `no fetch while the flag is
  false`; `a flag turning true fetches and notifies once`; `thumbnail follows the content hash, not the node` (Review
  Focus 5); `older server without flags keeps the 10-minute memory`; `commit fallback skips content that already has a
  thumbnail`; backfill by content.
- [ ] **Step 2–4:** run → FAIL → implement → PASS; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: thumbnails keyed by content, fetched on the server's signal"`.

### Task 7: Plugin — incoming placeholders on every platform

**Files:**
- Modify: `plugins/core/src/sync/files.ts`, `engine.ts`
- Test: `plugins/core/tests/syncFiles.test.ts`, `syncEngine.test.ts`

**Interfaces:**
- Produces: `FileState.incoming?: true` (set while the placeholder stands for an upload with no version);
  `FilesStatus.incoming: Array<{ nodeId: string; path: string; sha256: string; size: number; received: number;
  deviceName: string | null; thumbnail: boolean }>`; `FileManager.openPlaceholder` may return `'incoming'` (pins it; no
  download yet). Rules: a node with no content, non-null `incoming` and an empty path gets a 2B.1 placeholder
  (`placeholder-pending` first) on **any** platform; when content arrives, a still-empty incoming placeholder downloads
  at once on desktop and follows the threshold/pinned rule on mobile (pinned by opening ⇒ downloads); when `incoming`
  becomes null with no content, a still-empty plugin-made placeholder is deleted outright (2B.1's outright-delete path,
  no tree op) and its state dropped, even if pinned; a placeholder that gained content is an ordinary same-node local
  change (2B.1). The sender never creates one for its own file (its path is occupied).

- [ ] **Step 1: Failing tests:** `an incoming file becomes a placeholder on desktop and mobile`; `desktop downloads
  over its incoming placeholder at commit`; `mobile keeps a large incoming file as a placeholder at commit`; `opening an
  incoming file pins it and downloads it at commit`; `incoming placeholder removed when the upload goes away` (Review
  Focus 4); `writing into an incoming placeholder uploads a competing first version` (Review Focus 2);
  `progress-only updates do not rewrite the placeholder`; `restart with an incoming placeholder state recovers it`.
- [ ] **Step 2–4:** run → FAIL → implement → PASS; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: incoming files appear as placeholders on every platform"`.

### Task 8: Plugin UI — explorer, preview card and open view for incoming files

**Files:**
- Modify: `plugins/core/src/sync/engine.ts` (`badgeFor`, stall tracking), `ui/explorerDecorations.ts`,
  `ui/PreviewCard.ts`, `sync/embeds.ts`, `ui/PlaceholderOpenView.ts`, `main.ts`, `styles.css` if needed
- Test: `plugins/core/tests/explorerDecorations.test.ts`, `previewCard.test.ts`, `syncEmbeds.test.ts`,
  `syncEngine.test.ts`, `main.test.ts`

**Interfaces:**
- Produces: `FileSyncBadge` gains `'arriving'` (icon from Obsidian's set, e.g. `cloud-upload`, with `aria-label`), detail
  per Global Constraints copy, `progress = received / size`; the engine records, per incoming node, when `received` last
  changed (local clock) and schedules one refresh at `STALLED_MS`; `PreviewCardInput.state` gains `'incoming'` with
  `incoming: { deviceName: string | null; percent: number; waiting: boolean }` (no Download button); the embed index
  includes incoming entries (keyed by path, thumbnails by (nodeId, sha256)); the open view of an incoming file shows the
  card plus "Opens when the upload finishes" and, when the file is downloaded, re-opens it through 2B.1's flow; if the
  incoming file disappears, the open view clears its card.

- [ ] **Step 1: Failing tests:** `explorer shows uploading from the sending device with percent`; `explorer says waiting
  after two minutes without progress`; `card shows incoming progress without a download button`; `card swaps in the
  thumbnail when its flag arrives`; `card becomes the 2B.1 card or the real embed at commit without reload`; `open view
  of an incoming file waits, then opens the real file`; `open view of an incoming file that disappears` (Review Focus 4);
  `unknown device name says another device`.
- [ ] **Step 2–4:** run → FAIL → implement → PASS; `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: incoming files in the explorer, preview cards and open view"`.

### Task 9: Headless end-to-end for preview-first

**Files:**
- Modify: `plugins/core/tests/e2e/files.test.ts`
- Test: same (`scripts/e2e.sh`)

**Interfaces:**
- Consumes: Tasks 1–8. Hold A's `putPiece` with a deferred to observe B before any bytes move.

- [ ] **Step 1: Failing scenarios:** `B (desktop) shows an incoming placeholder and thumbnail before A's first piece,
  then downloads at commit`; `B (mobile) keeps a large incoming file as a placeholder at commit`; `deleting the file on A
  mid-upload removes B's placeholder`; `a file whose bytes the server holds shows its thumbnail on B with no 404`;
  `a 0.4.0-beta.2-shaped client (version routes only) still gets thumbnails`. Each new scenario name is a log canary
  (as in 2B.1).
- [ ] **Step 2–4:** `ch run scripts/e2e.sh` → FAIL → fix → PASS.
- [ ] **Step 5: Commit** `git commit -m "e2e: preview-first across two devices"`.

### Task 10: Documentation and deployment preparation

**Files:**
- Modify: `docs/decisions.md` (ADR-016), `docs/test-matrix.md` (§8: deployment checks — migration 0006 counts,
  both thumbnail route shapes, 49,152/49,153 boundary through the unchanged gateway, an announcement event with
  unchanged `content.seq`; device rows Q1–Q6 from the design §6 with the server evidence to collect),
  `docs/deployment-runbook.md` (schema 6, backup first, gateway unchanged), `HANDOFF.md`
- Test: `ch run scripts/check.sh` → green (backend, relay, plugin, e2e)

- [ ] **Step 1:** write the docs; **Step 2:** `ch run scripts/check.sh` → PASS; **Step 3: Commit**
  `git commit -m "docs: ADR-016, 2B.2 device matrix and runbook"`.
