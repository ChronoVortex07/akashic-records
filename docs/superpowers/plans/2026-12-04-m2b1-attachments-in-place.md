# Milestone 2B.1 — Attachments In Place Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On phones and the iPad, not-downloaded attachments exist as 0-byte placeholders shown in the file explorer
with a download icon, notes show a real thumbnail (or info card) with a Download button instead of "file does not
exist", and the separate Sync panel is replaced by explorer icons, preview cards and settings.

**Architecture:** FileManager gains a placeholder lifecycle (crash-safe creation, own-event suppression, same-node
uploads when a placeholder gains content, outright deletion on remote delete). A new `ThumbnailService` makes JPEG/WebP
thumbnails on the device that holds the bytes, uploads them per file version, prefetches and caches them. Python stores
thumbnails as opaque blobs per version (migration 0005) behind two guarded routes. The UI moves from the Sync panel to
explorer decorations, preview cards in notes and the settings tab.

**Tech Stack:** unchanged (no new dependencies). Thumbnails use the WebView's `createImageBitmap`, `<video>`, canvas
and Obsidian's `loadPdfJs`.

**Spec:** `docs/superpowers/specs/2026-12-04-m2b1-attachments-in-place-design.md` (owner-approved), on top of
`docs/superpowers/specs/2026-12-03-m2b-attachments-design.md` and ADR-014.

**Branch:** `m2b1-in-place` (cut from `main` 4ca36d1, holds the design). Merge only after the final review.

## Global Constraints

- Everything in the 2B plan's Global Constraints still holds (Docker-only scripts, `filterwarnings = error`, TS 6.0.3,
  `minAppVersion` 1.11.4, Obsidian lint 0 errors, 32-hex ids, logs carry ids only, `a+r` on new files, one guard per
  route, mutation-check security controls and record them in `docs/test-matrix.md` §1).
- **Placeholders:** exactly 0 bytes; created only by the plugin, only on mobile (`isMobile`), only for files above the
  download threshold that are not pinned; never uploaded while empty; never written over existing bytes; FileState is
  the authority, never the size alone. States: `placeholder-pending` (persisted before creating the file) →
  `placeholder`. 2B's `not-downloaded` state is migrated away.
- **Thumbnails:** JPEG (`FF D8 FF`) or WebP (`RIFF`…`WEBP` at bytes 8–11) only; ≤ **49,152** bytes; ≤ **320** px on the
  long side; render timeout **10 s**; one per file version, first upload wins (later PUTs are 200 no-ops); 404 cached
  for **10 min** on the device; prefetch and backfill one at a time. The server never decodes them; GET uses 2B's four
  download headers. Thumbnails count toward the owner's quota and are deleted with their version.
- **Routes:** `PUT /v2/files/{node_id}/versions/{version_id}/thumbnail` (raw body, `Content-Type: image/jpeg` or
  `image/webp`, body limit 49,152, rate 120/min/session, WRITE permission) and `GET …/thumbnail` (rate 600/min/session,
  READ permission). Error codes: invalid bytes or type → 422 `validation_failed`; missing → 404. Not audited.
- **No contract field and no feed event for thumbnails**; `content.seq` is unchanged by a thumbnail.
- **No Sync panel:** `SyncView`, `VIEW_TYPE_SYNC` and the `open-sync-panel` command are removed; a stored workspace
  leaf of that type must not break loading.
- UI copy is sentence case; icons from Obsidian's set via `setIcon`; every icon has an `aria-label`.

## Review Focus

1. **Our own placeholder writes and deletes echo back.** The `create` event for a new placeholder must not upload; the
   delete of a placeholder during a remote removal must not become a local delete op. Tests: Task 3
   `own placeholder creation is not a local change` and `deleting a placeholder for a remote removal queues no op`.
2. **A user's empty file is not a placeholder.** A 0-byte file already at the path is user content (occupied-path
   rule), and a server version that is itself 0 bytes is downloaded. Tests: Task 3
   `a pre-existing empty file is never adopted as a placeholder`, `an empty server version is downloaded, not placeheld`.
3. **Placeholder gains content.** Pasting a real file over a placeholder uploads a new version of the same node with
   the current server version as base; nothing is split beside. Test: Task 3 `content written into a placeholder
   uploads as a new version of the same node`.
4. **Thumbnail trust.** A thumbnail is attacker-controlled bytes from any of the owner's devices: the server checks
   magic bytes and size only, serves it as an attachment, counts it in quota, and GC keeps a blob referenced only by a
   thumbnail. Tests: Task 1 `thumbnail with html bytes is refused`, `blob referenced only by a thumbnail survives GC`.
5. **Opening a placeholder while offline.** Tapping it must show a clear "not downloaded — no connection" state and keep
   the placeholder, never a broken viewer or a lost tap. Test: Task 6 `opening a placeholder offline shows the card
   and retries on reconnect`.

---

### Task 1: Server — thumbnails, migration 0005, disconnect fix

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0005_thumbnails.sql`
- Modify: `backend/src/knowledge_api/sync/files.py`, `sync/quota.py` (count thumbnail blobs), `sync/maintenance.py`
  (GC treats thumbnail references as live), `api_files.py`, `app.py` (body override for the thumbnail PUT),
  `schemas.py` (none needed unless the OpenAPI export requires a response model), `docs/api-contract.md`,
  `contracts/openapi.json`
- Test: `backend/tests/test_sync_files.py`, `test_api_files.py`, `test_sync_quota.py`, `test_sync_maintenance.py`,
  `test_sync_schema.py`, `test_route_inventory.py`, `test_contracts.py`

**Interfaces:**
- Produces (SQL): `thumbnails(version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE, sha256 TEXT NOT
  NULL REFERENCES blobs(sha256), size INTEGER NOT NULL, created_at TEXT NOT NULL)`.
- Produces: `FileService.put_thumbnail(user_id, session_id, node_id, version_id, data: bytes, content_type: str) ->
  bool` (True when stored, False when one already existed) and `FileService.get_thumbnail(user_id, node_id,
  version_id) -> bytes`; exception `InvalidThumbnail`. `quota.recompute` adds distinct thumbnail blobs of the owner's
  vaults (dedupe across versions and file blobs); blob GC treats `thumbnails.sha256` as a reference.
- Produces routes per Global Constraints. `put_piece` catches `starlette.requests.ClientDisconnect` and logs one
  info-level line (no `ERROR`, no traceback); the response status for a disconnected client is irrelevant (no one
  reads it) but must not be counted as a 500.

- [ ] **Step 1: Failing tests:** `test_migration_0005_from_schema_4`; `test_thumbnail_round_trip_jpeg_and_webp`;
  `test_thumbnail_with_html_bytes_is_refused` (and PNG, truncated JPEG header, 49,153 bytes → refused);
  `test_first_thumbnail_wins`; `test_thumbnail_requires_write_and_read_permission` (other owner → 404, trashed node →
  404 on GET); `test_thumbnail_counts_in_quota_once`; `test_blob_referenced_only_by_a_thumbnail_survives_gc`;
  `test_thumbnail_deleted_with_its_version` (purge); `test_thumbnail_get_has_download_headers`;
  `test_thumbnail_routes_rate_limited_and_guarded`; `test_piece_client_disconnect_is_not_an_error`.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_files.py tests/test_api_files.py tests/test_sync_quota.py tests/test_sync_maintenance.py tests/test_sync_schema.py tests/test_route_inventory.py tests/test_contracts.py -q` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same → PASS; `scripts/test-backend.sh -q` → green.
- [ ] **Step 5: Mutation check:** magic-byte check, size limit, READ permission on GET. Record in §1.
- [ ] **Step 6: Commit** `git commit -m "backend: per-version thumbnails (opaque, validated by magic bytes), quota and GC; quiet client disconnects"`.

### Task 2: Plugin API, store v7 and adapter primitives

**Files:**
- Modify: `plugins/core/src/sync/api.ts`, `contract.ts` (none unless a parser is needed), `store.ts`, `adapter.ts`,
  `obsidianAdapter.ts`, `plugins/core/tests/memoryVault.ts`
- Create: `plugins/core/src/sync/imageType.ts`
- Test: `syncApi.test.ts`, `syncStore.test.ts`, `obsidianAdapter.test.ts`

**Interfaces:**
- Produces (`SyncApi`): `putThumbnail(nodeId, versionId, data: Uint8Array, type: 'image/jpeg' | 'image/webp'):
  Promise<void>`; `getThumbnail(nodeId, versionId): Promise<Uint8Array | null>` (`null` on 404).
- Produces (`imageType.ts`): `thumbnailType(data: Uint8Array): 'image/jpeg' | 'image/webp' | null` (magic bytes).
- Produces (`store.ts`, `DATABASE_VERSION = 7`): `FileState.status` = `'synced' | 'placeholder-pending' | 'placeholder'
  | 'too-large'`; the v7 upgrade rewrites stored `'not-downloaded'` states to `'placeholder-pending'` (Task 3's startup
  materialises or applies the occupied-path rule); new store `thumbnails` keyed by version id:
  `{ versionId: string; data: Uint8Array | null; type: string | null; fetchedAt: number }` (`data: null` = remembered
  404) with `thumbnail(versionId)`, `putThumbnail(record)`, `deleteThumbnailsExcept(versionIds: Set<string>)`.
- Produces (`VaultAdapter`): `createEmptyFile(path: string): Promise<boolean>` (creates a 0-byte file only if nothing
  exists; false otherwise) and `deleteFile(path: string): Promise<void>` (permanent delete, used only for empty
  placeholders); memory vault fires `create`/`delete` events like Obsidian.

- [ ] **Step 1: Failing tests:** API exact method/path/headers/body for both thumbnail calls and 404 → null;
  `thumbnailType` vectors (JPEG, WebP, PNG → null, short buffer → null); v6 → v7 upgrade keeps everything and rewrites
  `not-downloaded`; thumbnail cache round trip incl. remembered 404; `createEmptyFile` refuses an existing path;
  `deleteFile` removes and fires `delete`.
- [ ] **Step 2–4:** run `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL → implement → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: thumbnail API, store v7 (placeholder states, thumbnail cache), empty-file adapter primitives"`.

### Task 3: FileManager placeholder lifecycle

**Files:**
- Modify: `plugins/core/src/sync/files.ts`, `plugins/core/src/sync/tree.ts` (only: a removal whose local path is
  already absent skips trashing; no other change), `plugins/core/src/sync/engine.ts` (route `file-open` of a placeholder
  path to `openPlaceholder`)
- Test: `plugins/core/tests/syncFiles.test.ts`, `syncTree.test.ts`, `syncEngine.test.ts`

**Interfaces:**
- Produces: `FileManager.openPlaceholder(nodeId: string): Promise<'downloaded' | 'offline' | 'failed'>` (downloads,
  pins, resolves when the real bytes are on disk or the attempt failed); `FileManager.isPlaceholder(path: string):
  boolean`; `FilesStatus.notDownloaded` becomes `placeholders: Array<{ nodeId; path; size; versionId }>`.
- Rules (each pinned by a test): placeholder creation per Global Constraints and design §5.1 (pending persisted
  before `createEmptyFile`, then `placeholder`); our own `create` event is a no-op; startup recreates a missing
  placeholder and materialises `placeholder-pending`, applying 2B's occupied-path rule if the path holds a file; a
  still-empty placeholder is never a local change; a placeholder that gains content is a same-node local change with
  the current server version as base (replaces 2B's split-beside for placeholder paths only); a newer server version
  keeps the placeholder (unless pinned or at/below the threshold, then downloads over it); `beforeRemoteRemoval` on a
  still-empty placeholder deletes it with `deleteFile` and returns at once, and the resulting vault `delete` event queues
  no op; a remote move renames the placeholder; `downloadAll()` and `download()` replace placeholders; a server
  version of 0 bytes is downloaded, never placeheld; desktop never creates placeholders.

- [ ] **Step 1: Failing tests** (names from Review Focus 1–3 plus): `a large remote file becomes a placeholder on
  mobile only`; `placeholder-pending survives a crash and is materialised at start`; `a missing placeholder is recreated
  at start`; `a newer server version keeps the placeholder`; `a pinned placeholder downloads newer versions`;
  `opening a placeholder downloads it and pins it`; `a remote move renames the placeholder`; `upgrade: not-downloaded
  states become placeholders without transfers`; `upgrade: an occupied not-downloaded path follows the occupied-path rule`.
- [ ] **Step 2–4:** run the plugin tests → FAIL → implement → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: placeholder lifecycle for not-downloaded files on mobile"`.

### Task 4: Thumbnail generation, upload, prefetch and backfill

**Files:**
- Create: `plugins/core/src/sync/thumbnails.ts`, `plugins/core/src/sync/thumbnailRenderer.ts`
- Modify: `plugins/core/src/sync/files.ts` (call `ThumbnailService.afterCommit` after a commit is acknowledged),
  `plugins/core/src/sync/engine.ts` (construct and dispose the service per generation)
- Test: `plugins/core/tests/syncThumbnails.test.ts`

**Interfaces:**
- Produces (`thumbnailRenderer.ts`): `interface ThumbnailRenderer { render(input: { path: string; bytes: Uint8Array |
  null; extension: string }): Promise<{ data: Uint8Array; type: 'image/jpeg' | 'image/webp' } | null> }` and
  `createBrowserThumbnailRenderer(app: App): ThumbnailRenderer` (images via `createImageBitmap(new Blob([bytes]))`;
  videos via a muted, `playsInline` `<video>` on `adapter.getResourcePath(path)` seeked to 1 s (or 10% of a shorter
  duration); PDFs via `loadPdfJs()` first page; draw to a canvas ≤ 320 px; encode WebP if `canvas.toBlob` returns WebP,
  else JPEG; step quality 0.8 → 0.4 until ≤ 49,152 bytes; give up after 10 s or on any error).
- Produces (`thumbnails.ts`): `class ThumbnailService` with deps `{ api: Pick<SyncApi, 'putThumbnail' |
  'getThumbnail'>; store: LocalStore; renderer: ThumbnailRenderer; clock: Clock; nodes: () => ReadonlyMap<string,
  LocalNode>; fileStates: () => Promise<FileState[]> }` and methods `afterCommit(nodeId, versionId, path)`,
  `thumbnailFor(nodeId, versionId): Promise<{ url: string; revoke(): void } | null>` (cache → network; respects the
  10-minute 404 memory), `prefetch(nodeId, versionId)`, `startBackfill()` (idle, one at a time: downloaded files whose
  current version has no thumbnail on the server — GET 404 — get one rendered and uploaded), `dispose()`.

- [ ] **Step 1: Failing tests** (fake renderer, fake API, fake-indexeddb, FakeClock): `a commit uploads a thumbnail
  once`; `a renderer failure uploads nothing and does not retry for that version`; `a thumbnail over the limit from the
  renderer is not uploaded`; `thumbnailFor uses the cache offline`; `a 404 is remembered for ten minutes`;
  `placeholders prefetch their thumbnails one at a time`; `backfill renders only downloaded files missing a thumbnail`;
  `dispose stops prefetch and backfill`. The browser renderer's size/quality loop is tested with a stub canvas
  (`encodeWithinLimit`), and the renderer is otherwise verified on devices (P3/P5).
- [ ] **Step 2–4:** run → FAIL → implement → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: thumbnails made by the uploading device; prefetch, cache and backfill"`.

### Task 5: Preview cards in notes

**Files:**
- Modify: `plugins/core/src/sync/embeds.ts` (detect links that resolve to placeholders; keep R17's scanner for what is
  a link), `plugins/core/src/main.ts`
- Create: `plugins/core/src/ui/PreviewCard.ts`
- Test: `plugins/core/tests/syncEmbeds.test.ts`, `plugins/core/tests/previewCard.test.ts`

**Interfaces:**
- Produces: `renderPreviewCard(container: HTMLElement, input: { name: string; size: number; extension: string;
  thumbnail: { url: string } | null; state: 'idle' | 'downloading' | 'offline' | 'failed'; progress?: number;
  onDownload: () => void }): void` — thumbnail image (with `alt` = file name) or a type icon; name; size; a
  **Download** button (sentence case); a progress line while downloading; "Not downloaded — no connection" when
  offline.
- Behaviour: in reading view and live preview, an embed of a placeholder (`![[…]]`, `![](…)`) renders the card in
  place of Obsidian's embed of the 0-byte file; a plain link to a placeholder keeps 2B's inline Download button; after
  a successful download the note re-renders and the real embed shows (2B's re-render path). Step 1 is a spike against
  the Obsidian 1.15.1 bundle (the controller supplies the path) for how a resolved embed of a 0-byte image, video and
  PDF is rendered in each view, to choose the replacement hook; prefer documented APIs and DOM classes; degrade to the
  inline button if the hook is absent.

- [ ] **Step 1: Spike (no commit).** Record findings in the commit message.
- [ ] **Step 2: Failing tests:** `an image embed of a placeholder renders the thumbnail card`; `a placeholder without a
  thumbnail renders the info card`; `a non-placeholder embed is untouched`; `download from the card re-renders the real
  embed`; `download failure shows the failed state and keeps the card`; `a plain link keeps the inline button`; card
  accessibility (button label, image alt).
- [ ] **Step 3–4:** implement → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: preview cards with thumbnails for not-downloaded attachments"`.

### Task 6: Explorer decorations, opening placeholders, file menu

**Files:**
- Create: `plugins/core/src/ui/explorerDecorations.ts`
- Modify: `plugins/core/src/main.ts`, `plugins/core/src/sync/engine.ts` (a per-path state query)
- Test: `plugins/core/tests/explorerDecorations.test.ts`, `main.test.ts`

**Interfaces:**
- Produces: `type FileSyncBadge = 'not-downloaded' | 'transferring' | 'waiting-for-storage' | 'too-large' |
  'not-synced' | 'needs-attention'`; `SyncEngine.badgeFor(path: string): { badge: FileSyncBadge; detail: string;
  progress?: number } | null`; `class ExplorerDecorations` (register once per plugin load; decorates the explorer's
  rendered file rows by `data-path`; re-applies on explorer re-render and on engine status/node changes; clicking the
  not-downloaded icon calls `download`; degrades to no decoration if the explorer markup is not found — spike the
  1.15.1 bundle for the row markup first).
- Behaviour: Obsidian's `file-open` on a placeholder calls `openPlaceholder` and then re-opens the file in the same leaf
  (Review Focus 5); the `file-menu` adds "Download" for placeholders, keeps "Show version history" for tracked files,
  and adds one disabled explanation item for any badge.

- [ ] **Step 1: Spike (no commit)** for the explorer row markup and re-render signal.
- [ ] **Step 2: Failing tests:** each badge renders with icon + `aria-label`; tapping the download icon downloads;
  decorations follow a rename and clear when the state clears; absent explorer markup → no error; `opening a
  placeholder offline shows the card and retries on reconnect`; file-menu items per state.
- [ ] **Step 3–4:** implement → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: sync state in the file explorer; opening a placeholder downloads it"`.

### Task 7: Remove the Sync panel; settings and notices take its content

**Files:**
- Delete: `plugins/core/src/ui/SyncView.ts`
- Modify: `plugins/core/src/main.ts`, `plugins/core/src/ui/SettingsTab.ts`, `plugins/core/src/ui/SyncSection.ts`,
  `plugins/core/styles.css` (if panel styles exist), tests that referenced the panel
- Test: `syncUi.test.ts`, `settingsTab.test.ts`, `main.test.ts`

**Interfaces:**
- Settings (Sync section, shown when bound; rows read state inside `render`, 1.15.1 declarative path): "Storage"
  (`2.1 GB of 10 GB used`, plus the last quota refusal), "Attachments" (`3 transferring · 5 not downloaded`) with a
  **Download all** button, "Not synced" (list of invalid/duplicate names and too-large files with reasons), "Notes
  needing attention" (list). Command `download-all-attachments` ("Download all attachments"). The first-run
  reconciliation summary is shown once as a Notice and kept as a line in settings.
- A saved workspace leaf of the removed view type must not throw on load (Obsidian shows an empty leaf; the plugin
  detaches leaves of `akashic-records-sync` once on layout ready).

- [ ] **Step 1: Failing tests** for each settings row, the command, the one-time Notice, and the stale-leaf detach.
- [ ] **Step 2–4:** remove the view, implement → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: remove the Sync panel; storage, attachments and lists in settings"`.

### Task 8: Headless end-to-end for placeholders and thumbnails

**Files:**
- Modify: `plugins/core/tests/e2e/files.test.ts`

- [ ] **Step 1: Tests** (a mobile device B via R18's `isMobile`, a fake thumbnail renderer on A): `a large file
  becomes a 0-byte placeholder on B and is never uploaded` (server: one version); `B opening the placeholder downloads
  the real bytes`; `renaming and deleting a placeholder on B syncs to A` (server: rename op, trash); `writing content
  into a placeholder on B creates a second version of the same node`; `A's commit uploads a thumbnail that B can fetch
  while offline after prefetch`; `a remote delete removes B's placeholder outright`; plus the 2A/2B suites and log scan.
- [ ] **Step 2: Run** `scripts/e2e.sh` → PASS.
- [ ] **Step 3: Commit** `git commit -m "e2e: placeholders and thumbnails across two devices"`.

### Task 9: Documentation and deployment preparation

**Files:**
- Modify: `docs/decisions.md` (ADR-015), `docs/deployment-runbook.md` (thumbnail routes; gateway unchanged — the
  49,152-byte PUT fits the 64 KB limit; roll notes for schema 5), `docs/test-matrix.md` (§7: P1–P6 and the C4/C5/C7
  re-runs from design §6, with server-side evidence columns), `HANDOFF.md`, `README.md` (attachments in place)

- [ ] **Step 1: Run** `scripts/check.sh` → every gate passes.
- [ ] **Step 2: Commit** `git commit -m "docs: ADR-015, runbook and 2B.1 device matrix"`.
- [ ] **Step 3 (controller, after the final review and merge, with the owner's approval):** back up, roll both images
  (schema 5), verify thumbnail routes through the public path (401 unauthenticated, 413/422 boundaries), release
  `scripts/release.sh --beta 0.4.0-beta.2`, and ask the owner for §7.
