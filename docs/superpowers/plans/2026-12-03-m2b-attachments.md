# Milestone 2B — Attachments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every non-Markdown file in a bound vault (images, PDFs, audio, video, anything) syncs between the owner's
devices as a whole file: resumable 4 MiB-piece uploads, every version kept, newest wins, on-demand downloads of large
files on phones and tablets, and storage counted against the vault owner's quota.

**Architecture:** Python (`knowledge-api`) stays the only writer. A new `FileService` stages uploaded pieces under
the data directory, verifies them, adopts the verified file into the existing content-addressed blob store, and
records a `file` version as the node's current content, announced through the existing `node.upsert` feed event. A
new `api_files.py` router serves uploads, ranged downloads, file versions, restore and storage usage. The sync
server (Hocuspocus) is untouched. In the plugin, `TreeSync` learns the `file` node kind, and a new `FileManager`
(`src/sync/files.ts`) owns file content: an upload queue persisted in IndexedDB, ranged downloads, the
phone/tablet download policy and notices.

**Tech Stack:** unchanged from 2A (Python 3.13, FastAPI, stdlib `sqlite3`; TypeScript 6.0.3 plugin, vitest,
`fake-indexeddb`). **No new dependencies**: SHA-256 is `hashlib` on the server and `crypto.subtle` in the plugin.

**Spec:** `docs/superpowers/specs/2026-12-03-m2b-attachments-design.md` (this stage, owner-approved), on top of
`docs/superpowers/specs/2026-12-03-m2-personal-sync-design.md` and the platform design
`docs/superpowers/specs/2026-12-01-accounts-live-sync-sharing-design.md` (§8.4, §8.5). Read the 2B design first.

**Branch:** `m2b-attachments` (already cut from `main` in this worktree, holds the design). Merge only after the
final review.

## Global Constraints

- Everything from the 2A plan's Global Constraints still holds (containers only: `scripts/test-backend.sh`,
  `scripts/plugin.sh --filter <package> test`, `scripts/e2e.sh`, `scripts/check.sh`; `filterwarnings = error`;
  TypeScript **6.0.3**; `minAppVersion` 1.11.4; Obsidian lint 0 errors; ids are 32 lowercase hex; logs carry ids
  only — never file names, paths, content, tokens; new files read by containers need `a+r`).
- **Values:** max file size `KAPI_MAX_FILE_BYTES` default **268,435,456** (256 MiB; min 1 MiB, max 2 GiB); piece size
  **4,194,304** bytes (4 MiB, a constant served to clients); mobile download threshold `KAPI_MOBILE_DOWNLOAD_BYTES`
  default **20,971,520** (20 MiB; 0 … max file size), overridable per device in plugin settings; open uploads per
  user **≤ 8**; an upload expires after **24 h** without activity; piece/commit/content routes time out after
  **60 s** (`KAPI_FILE_REQUEST_TIMEOUT_S`), everything else keeps 10 s.
- **Body limits:** the piece route accepts **4,259,840** bytes (4 MiB + 64 KiB); all other new routes keep 16 KiB.
- **Rate limits** (per device session per minute): upload start **120**, piece **600**, commit **120**, content
  **600**, file restore **30**, storage **60**.
- **Feed compatibility:** no new feed kind. A committed or restored file version is a `node.upsert` event whose
  node carries `content`; content commits never bump the node's tree `revision`. 2A plugins (0.3.0-beta.1) must keep
  parsing every page the server sends.
- **Never synced:** `app.vault.configDir`, `.trash`, `Akashic Records backups/`, invalid names, and files larger
  than the max file size (listed "too large to sync").
- **Downloads** are always `application/octet-stream`, `Content-Disposition: attachment`,
  `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- **De-duplication** skips a transfer only when the blob is referenced by a version in a vault **owned by the same
  user** as the target vault. Never across owners.
- **New error codes** (exact): `quota_exceeded` (409, extra `used_bytes`, `quota_bytes`, `owner`: `"you"` or the
  owner's display name), `file_too_large` (413, extra `max_file_bytes`), `piece_mismatch` (422),
  `upload_mismatch` (422), `too_many_uploads` (409), `range_not_satisfiable` (416).
- **New audit actions** (exact): `file.committed` (target node id, details `{size}`), `quota.refused` (details
  `{size}`); file restores reuse `version.restored`.
- **Conflict-copy names keep the extension:** `photo.png` → `photo (from iPad).png`.
- Each control in a task's "Mutation check" step is broken once in a scratch copy and its test shown to fail;
  record the result in `docs/test-matrix.md` §1.

## Review Focus

1. **Our own writes echo back as user changes.** A download's `modify` event re-uploaded as a new version, or the
   rename that moves an occupying local file beside a server file renaming the server node. Tests: Task 9
   `a download's own modify event uploads nothing`; Task 10 `splitting an occupied file never renames the server
   node`.
2. **Server races on one upload.** A piece written after commit verified the staged file; expiry deleting a staging
   file mid-write; blob GC unlinking a blob a concurrent commit just adopted. Tests: Task 4
   `a piece sent during commit is refused and the committed blob matches its hash`; Task 6
   `blob GC never removes a blob adopted by a concurrent commit`.
3. **Two devices upgrading with the same attachments** (both bound in 2A, both already holding `photo.png`). One
   creates the node while the other relists before any content is committed. No conflict copies may appear for
   identical files. Tests: Task 10 `an identical untracked file at a server file's path links without a copy` and
   `a server file without content adopts the local file`; Task 13 `two upgraded devices with identical attachments
   create no copies`.
4. **A device still on 0.3.0-beta.1** while the other runs 2B: its feed must not stall, and it must not create
   empty files for `file` nodes. Test: Task 1 `file content changes are emitted as node.upsert`, Task 7
   `a 2A-shaped node without content parses with content null`.
5. **iOS suspends Obsidian mid-transfer.** On resume the upload continues from the server's missing-piece list; an
   upload id that expired meanwhile restarts from piece 0 without losing the local change. Tests: Task 9
   `a restarted manager resumes from the missing pieces` and `an expired upload id restarts the upload`.

---

### Task 1: Schema 0004, domain shapes and settings

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0004_attachments.sql`
- Modify: `backend/src/knowledge_api/sync/models.py`, `backend/src/knowledge_api/sync/tree.py` (`_node_view`),
  `backend/src/knowledge_api/schemas.py`, `backend/src/knowledge_api/config.py`, `backend/src/knowledge_api/errors.py`
- Modify: `contracts/examples/sync/NodeView--ok.json` + new examples (`NodeView--file.json`, `StorageInfo--ok.json`,
  `StartUploadRequest--ok.json`, `StartUploadResponse--{open,committed}.json`, `PieceResponse--ok.json`,
  `CommitResponse--ok.json`, `FileVersionsResponse--ok.json`, `RestoreFileResponse--ok.json`), `contracts/openapi.json`
- Test: `backend/tests/test_sync_schema.py`, `backend/tests/test_sync_tree.py`, `backend/tests/test_contracts.py`,
  `backend/tests/test_db_config.py`

**Interfaces:**
- Produces (SQL): `nodes.current_version_id TEXT` (no FK, NULL until the first commit); `versions` rebuilt with
  `kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','file'))` and reason CHECK
  `('idle','interval','before-restore','restored','upload')`, every 0002 index recreated, plus
  `CREATE INDEX versions_sha256 ON versions(sha256)`; table `uploads(id TEXT PK, vault_id → vaults ON DELETE
  CASCADE, node_id → nodes ON DELETE CASCADE, user_id, device_session_id, sha256, size INTEGER CHECK (size >= 0),
  base_version_id, received_json TEXT DEFAULT '[]', status TEXT CHECK (status IN ('open','committing')) DEFAULT
  'open', created_at, last_activity_at)` with `UNIQUE (device_session_id, node_id, sha256)`.
- Produces (Python domain, `sync/models.py`): `@dataclass(frozen=True) class FileContent: version_id: str;
  sha256: str; size: int`; `NodeView.content: FileContent | None` (None for folders and notes).
- Produces (schemas): `FileContent`, `NodeView.content: FileContent | None` (always present), `StorageInfo{used_bytes,
  quota_bytes, max_file_bytes, piece_bytes, mobile_download_bytes}`, `StartUploadRequest{node_id, sha256, size,
  base_version_id: str | None}`, `StartUploadResponse{status: 'open'|'committed', upload_id: str | None,
  piece_bytes, missing: list[int], result: CommitResponse | None}`, `PieceResponse{missing: list[int]}`,
  `CommitUploadRequest{}`, `CommitResponse{node: NodeView, version_id, replaced: ReplacedVersion | None}`,
  `ReplacedVersion{version_id, device_name: str | None}`, `FileVersionInfo{id, created_at, reason:
  'upload'|'restored', size, sha256, device_name: str | None, author_display_name: str | None}`,
  `FileVersionsResponse{versions}`, `RestoreFileRequest{}`, `RestoreFileResponse{node: NodeView}`.
- Produces (settings): `max_file_bytes: int`, `mobile_download_bytes: int`, `file_request_timeout_s: float`,
  `staging_dir` property `= data_dir / "staging"`; module constant `PIECE_BYTES = 4 * 1024 * 1024`.
- Produces (`ErrorCode`): `QUOTA_EXCEEDED`, `FILE_TOO_LARGE`, `PIECE_MISMATCH`, `UPLOAD_MISMATCH`,
  `TOO_MANY_UPLOADS`, `RANGE_NOT_SATISFIABLE` (string values as in Global Constraints).

- [ ] **Step 1: Write the failing tests.** `test_migration_0004_from_schema_3_keeps_versions` (seed schema 3 with a
  note, two text versions and a blob; migrate; versions keep ids, reasons, sha256 and get `kind='text'`);
  `test_versions_reject_unknown_kind_and_reason`; `test_uploads_unique_resume_key`;
  `test_file_node_view_carries_content` (a `file` node with `current_version_id` set → `NodeView.content ==
  FileContent(...)`; a note → `content is None`); `test_file_content_changes_are_emitted_as_node_upsert` (feed kinds
  stay within `{'node.upsert','node.removed','note.content'}`); config bounds for both new variables; contract
  examples validate against the schemas.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_schema.py tests/test_sync_tree.py tests/test_contracts.py tests/test_db_config.py -q` → FAIL.
- [ ] **Step 3: Implement** the migration (table rebuild inside the migration transaction, as 0003 did), the domain
  and schema shapes, settings, error codes and examples; `_node_view` joins `versions` on `current_version_id` for
  `file` nodes (every query feeding `_node_view` selects the three content columns). Regenerate
  `contracts/openapi.json` the way 2A did.
- [ ] **Step 4: Run** the same command → PASS; then `scripts/test-backend.sh -q` → whole backend green.
- [ ] **Step 5: Commit** `git commit -m "backend: schema 0004 (file versions, uploads), file content in NodeView, 2B settings"`.

### Task 2: Staging store, blob adoption and per-upload locks

**Files:**
- Create: `backend/src/knowledge_api/sync/staging.py`
- Modify: `backend/src/knowledge_api/sync/blobs.py`
- Test: `backend/tests/test_sync_staging.py`

**Interfaces:**
- Produces: `class StagingStore(root: Path)` with `create(upload_id: str, size: int) -> None` (sparse file of
  `size` bytes), `write(upload_id: str, offset: int, data: bytes) -> None` (fsync), `sha256(upload_id: str) -> str`
  (streaming, 1 MiB reads), `path(upload_id: str) -> Path`, `delete(upload_id: str) -> None`,
  `ids() -> set[str]`. Upload ids are validated as 32 hex before touching the filesystem.
- Produces: `class KeyedLocks` with `hold(key: str) -> contextlib.AbstractContextManager[None]` (a
  `threading.Lock` per key, entries dropped when free). One process serves the API, so this serialises piece
  writes, commit and expiry for one upload.
- Produces (`BlobStore` protocol + `LocalBlobStore`): `adopt(source: Path, sha256: str) -> None` (moves an
  already-verified file into its content address with `os.replace`, fsyncs the directory; if the blob already
  exists, deletes `source`); `size(sha256: str) -> int`; `read_range(sha256: str, start: int, length: int) ->
  bytes`. The staging directory must be on the blob store's filesystem (`data_dir/staging` and `data_dir/blobs`).

- [ ] **Step 1: Write the failing tests.** `test_staging_writes_pieces_at_offsets_out_of_order`;
  `test_staging_sha256_streams_whole_file`; `test_staging_rejects_non_hex_upload_id` (`../x` → `ValueError`, no file
  created); `test_adopt_moves_file_into_content_address`; `test_adopt_existing_blob_discards_source`;
  `test_read_range_returns_exact_slice`; `test_keyed_locks_serialise_same_key_only`.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_staging.py -q` → FAIL.
- [ ] **Step 3: Implement** `staging.py` and the blob additions with those signatures.
- [ ] **Step 4: Run** the same command → PASS.
- [ ] **Step 5: Commit** `git commit -m "backend: upload staging store, blob adoption and per-upload locks"`.

### Task 3: Quota accounting

**Files:**
- Create: `backend/src/knowledge_api/sync/quota.py`
- Test: `backend/tests/test_sync_quota.py`

**Interfaces:**
- Produces: `class QuotaExceeded(Exception)` with `used_bytes: int`, `quota_bytes: int`, `owner_user_id: str`,
  `owner_display_name: str`; `vault_owner(conn, vault_id: str) -> str`;
  `holds_blob(conn, owner_id: str, sha256: str) -> bool` (any version, of any node live or trashed, in a vault
  `owner_id` owns, references `sha256`); `recompute(conn, owner_id: str) -> int` (writes and returns
  `users.used_bytes`); `require_room(conn, owner_id: str, new_bytes: int) -> None` (raises `QuotaExceeded` when
  `used_bytes + new_bytes > quota_bytes`; `new_bytes == 0` never raises).
- Definition (`recompute`): sum of sizes of **distinct** blobs referenced by versions of nodes in the owner's vaults
  + `SUM(LENGTH(documents.state))` for their notes + `SUM(uploads.size)` of open uploads into their vaults.

- [ ] **Step 1: Write the failing tests.** `test_recompute_counts_distinct_blobs_once` (two file nodes and a text
  version sharing one blob → counted once); `test_recompute_includes_trashed_nodes_and_doc_state_and_open_uploads`;
  `test_recompute_ignores_other_owners_vaults`; `test_holds_blob_is_scoped_to_owner` (blob held only by another
  user → False); `test_require_room_allows_zero_new_bytes_at_quota`; `test_require_room_raises_with_owner_details`.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_quota.py -q` → FAIL.
- [ ] **Step 3: Implement** `quota.py`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "backend: per-owner storage accounting"`.

### Task 4: File service — uploads, newest wins, versions, restore, storage

**Files:**
- Create: `backend/src/knowledge_api/sync/files.py`
- Modify: `backend/src/knowledge_api/sync/policy.py` (`require_node(..., allow_trashed: bool = False)`),
  `backend/src/knowledge_api/app.py` (construct `FileService`, `app.state.files`)
- Test: `backend/tests/test_sync_files.py`

**Interfaces:**
- Consumes: Task 2 `StagingStore`, `KeyedLocks`, `BlobStore.adopt/size/read_range`; Task 3 `quota.*`;
  `feed_store.write_event`, `FeedNotifier.publish`, `AuditLog.record`, `policy.require_node`.
- Produces: exceptions `FileTooLarge(max_file_bytes)`, `PieceMismatch`, `UploadMismatch`, `TooManyUploads`,
  `RangeNotSatisfiable(size)`; dataclasses `ReplacedVersion(version_id, device_name)`,
  `CommitResult(node: NodeView, version_id: str, replaced: ReplacedVersion | None)`,
  `UploadStart(status: Literal['open','committed'], upload_id: str | None, missing: list[int], result:
  CommitResult | None)`, `FileVersionView(id, created_at, reason, size, sha256, device_name,
  author_display_name)`, `StorageView(used_bytes, quota_bytes, max_file_bytes, piece_bytes,
  mobile_download_bytes)`.
- Produces: `class FileService(db, blobs, staging, clock, notifier, audit, settings)` with
  `start_upload(user_id, session_id, vault_id, node_id, sha256, size, base_version_id) -> UploadStart`,
  `put_piece(user_id, session_id, upload_id, index: int, data: bytes, piece_sha256: str) -> list[int]`,
  `commit_upload(user_id, session_id, upload_id) -> CommitResult`,
  `read_range(user_id, node_id, version_id, start: int, end_inclusive: int | None) -> tuple[bytes, int, int]`
  (data, first byte, total size), `list_versions(user_id, node_id) -> list[FileVersionView]`,
  `restore_version(user_id, session_id, node_id, version_id) -> NodeView`, `storage(user_id) -> StorageView`,
  `expire_uploads() -> int`.
- Rules: start/commit need `Permission.WRITE` on a `file` node with `allow_trashed=True` (design §5.5: a replacement
  racing a delete is kept as the trashed file's newest version); start refuses `size > max_file_bytes`
  (`FileTooLarge`), more than 8 open uploads for the user (`TooManyUploads`), and no room for the new bytes
  (`QuotaExceeded`, audited `quota.refused`). Start commits at once (no transfer) when `sha256` equals the node's
  current content (returns the current version, no new version) or `holds_blob(owner, sha256)`; otherwise it
  returns the existing open upload for `(session, node, sha256)` with its missing pieces, or creates one and
  reserves its size (`recompute` inside the same `BEGIN IMMEDIATE`). Pieces: index `i` covers
  `[i*PIECE_BYTES, min(size, (i+1)*PIECE_BYTES))`, exact length required, `piece_sha256` checked, only the
  starting session may write (else `NotVisible`), refused unless status `open`. Commit: under
  `KeyedLocks.hold(upload_id)` set status `committing`, stream-verify the staged file (`UploadMismatch` → staging
  deleted, row deleted, reservation released), then in one `BEGIN IMMEDIATE`: `adopt`, insert `blobs` (OR IGNORE)
  and a `versions` row (`kind='file'`, `reason='upload'`), set `current_version_id`, `node.upsert` feed event,
  delete the upload row, `recompute`, audit `file.committed`; `replaced` is set when `base_version_id` differs from
  the node's previous current version (and that version exists). Commit is idempotent: a second commit of a
  committed upload returns the same result (keep the result on the version row lookup by `(node, sha256,
  session)`, not the deleted upload row). Restore: `Permission.RESTORE`, a new version (`reason='restored'`, same
  `sha256`) becomes current, `node.upsert`, audit `version.restored`. Read range: `Permission.READ`, version must
  belong to the node.

- [ ] **Step 1: Write the failing tests** (real SQLite + temp dirs, as 2A's service tests):
  `test_start_commits_immediately_when_content_unchanged`, `test_start_skips_transfer_when_owner_holds_blob`,
  `test_start_never_skips_for_blob_held_by_another_owner`, `test_resume_returns_missing_pieces`,
  `test_piece_hash_mismatch_is_refused`, `test_piece_from_other_session_is_not_visible`,
  `test_commit_verifies_whole_file` (staged bytes tampered → `UploadMismatch`, no version, reservation released),
  `test_commit_sets_current_and_emits_node_upsert_without_revision_bump`,
  `test_newest_wins_keeps_previous_and_reports_replaced`, `test_commit_into_trashed_node_is_kept_as_its_newest_version`,
  `test_commit_is_idempotent`, `test_zero_byte_file_commits_without_pieces`, `test_size_over_limit_is_refused`,
  `test_quota_refusal_audits_and_reserves_nothing`, `test_concurrent_starts_cannot_both_pass_quota`,
  `test_ninth_open_upload_is_refused`, `test_a_piece_sent_during_commit_is_refused_and_the_committed_blob_matches_its_hash`,
  `test_restore_creates_new_current_version_without_new_bytes`, `test_read_range_checks_permission_and_version`,
  `test_storage_reports_usage_and_limits`.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_files.py -q` → FAIL.
- [ ] **Step 3: Implement** `files.py`, the `allow_trashed` parameter and the app wiring.
- [ ] **Step 4: Run** → PASS; `scripts/test-backend.sh -q` → green.
- [ ] **Step 5: Mutation check:** piece hash check, whole-file verification, session binding of pieces, quota
  check, owner scope of `holds_blob`. Record in test matrix §1.
- [ ] **Step 6: Commit** `git commit -m "backend: file service (resumable uploads, newest wins, versions, restore, quota)"`.

### Task 5: Public file routes, body and timeout overrides

**Files:**
- Create: `backend/src/knowledge_api/api_files.py`
- Modify: `backend/src/knowledge_api/app.py` (include router; body override `r"/v2/uploads/[^/]+/pieces/[0-9]+"` →
  4,259,840; timeout overrides), `backend/src/knowledge_api/middleware.py` (`TimeoutMiddleware(app, timeout_s,
  overrides: list[tuple[re.Pattern[str], float]] | None = None)`), `docs/api-contract.md`, `contracts/openapi.json`
- Test: `backend/tests/test_api_files.py`, `backend/tests/test_route_inventory.py`, `backend/tests/test_contracts.py`

**Interfaces:**
- Consumes: Task 4 `FileService` (as `request.app.state.files`); 2A's `authenticated` dependency list pattern, rate
  limiter and `_json_body` from `api_sync.py`.
- Produces routes (all `/v2`, all with the 2A `authenticated` guards, one guard each per the inventory test):
  `GET /storage` → `StorageInfo`; `POST /vaults/{vault_id}/uploads` (`StartUploadRequest`) →
  `StartUploadResponse`; `PUT /uploads/{upload_id}/pieces/{index}` (raw body, `Content-Type:
  application/octet-stream`, header `X-Piece-Sha256`) → `PieceResponse`; `POST /uploads/{upload_id}/commit`
  (`CommitUploadRequest`) → `CommitResponse`; `GET /files/{node_id}/content?version_id=…` (optional `Range:
  bytes=a-b`; required and ≤ `PIECE_BYTES` long when the file is larger than `PIECE_BYTES`; `206` with
  `Content-Range`, or `200` for a whole small file; the download headers from Global Constraints);
  `GET /files/{node_id}/versions` → `FileVersionsResponse`; `POST /files/{node_id}/versions/{version_id}/restore`
  (`RestoreFileRequest`) → `RestoreFileResponse`.
- Error mapping: `NotVisible` → 404; `QuotaExceeded` → 409 `quota_exceeded` with `owner: "you"` when the owner is
  the requester; `FileTooLarge` → 413; `PieceMismatch`/`UploadMismatch` → 422; `TooManyUploads` → 409;
  `RangeNotSatisfiable` → 416.

- [ ] **Step 1: Write the failing tests.** Route-level: each happy path; `test_piece_route_accepts_4_mib_and_rejects_more`
  (4,194,304 + framing OK, 4,259,841 → 413 `payload_too_large`); `test_other_new_routes_keep_16_kib_limit`;
  `test_piece_route_gets_60_second_timeout` (override applied by pattern, default elsewhere);
  `test_download_headers_never_render` (exact four headers, for an uploaded `.html` and `.svg` too);
  `test_large_download_requires_bounded_range`; `test_quota_error_names_the_owner`; rate-limit 429s; unauthenticated
  401 for every new route; the inventory test lists the seven routes.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_api_files.py tests/test_route_inventory.py tests/test_contracts.py -q` → FAIL.
- [ ] **Step 3: Implement** the router, middleware overrides and contract docs (`docs/api-contract.md` gains the
  routes and error codes; follow its "Changing the contract" checklist).
- [ ] **Step 4: Run** → PASS; `scripts/test-backend.sh -q` → green.
- [ ] **Step 5: Mutation check:** piece body limit, download headers, read permission on content. Record in §1.
- [ ] **Step 6: Commit** `git commit -m "backend: public file routes (uploads, ranged downloads, versions, storage)"`.

### Task 6: Maintenance and the 2A before-restore duplicate

**Files:**
- Modify: `backend/src/knowledge_api/sync/maintenance.py`, `backend/src/knowledge_api/sync/tree.py`
  (`empty_trash` recomputes the owner's usage in its transaction), `backend/src/knowledge_api/sync/documents.py`
  (`store` with `snapshot='before-restore'`)
- Test: `backend/tests/test_sync_maintenance.py`, `backend/tests/test_sync_documents.py`,
  `backend/tests/test_api_sync.py`

**Interfaces:**
- Consumes: Task 4 `FileService.expire_uploads`, Task 3 `quota.recompute`, Task 2 `StagingStore.ids/delete`.
- Produces: `MaintenanceReport` gains `uploads_expired: int`, `staging_orphans_deleted: int`,
  `owners_recomputed: int`. Version thinning (both `DELETE`s) applies to `kind = 'text'` only. After purging nodes
  and blobs, every owner whose vault lost data is recomputed; then every owner is recomputed as the safety net.
  Expired uploads (`last_activity_at` older than 24 h) are deleted with their staging files under
  `KeyedLocks.hold(id)`; staging files with no upload row are deleted.
- 2A fix: a forced `before-restore` store records **no** new version when the node's newest version is a
  `before-restore` version with the same `sha256` (one restore → one before-restore version).

- [ ] **Step 1: Write the failing tests.** `test_file_versions_survive_thinning_and_365_day_cutoff`;
  `test_emptying_the_trash_recomputes_usage`;
  `test_purged_file_drops_versions_and_unreferenced_blobs_and_recomputes_quota`;
  `test_expired_upload_deletes_staging_and_releases_reservation`; `test_orphan_staging_files_are_deleted`;
  `test_blob_gc_never_removes_a_blob_adopted_by_a_concurrent_commit` (GC candidate list taken, then a commit adopts
  that sha, then GC continues → blob and row survive); `test_one_restore_records_one_before_restore_version`
  (through `_restore_version` with a relay stub that stores the flagged pre-replace state).
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_sync_maintenance.py tests/test_sync_documents.py tests/test_api_sync.py -q` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `scripts/test-backend.sh -q` → green.
- [ ] **Step 5: Commit** `git commit -m "backend: file retention, upload expiry, quota safety net; one before-restore version per restore"`.

### Task 7: Plugin transport, contract, API client and vault adapter

**Files:**
- Modify: `plugins/core/src/client/transport.ts` (+ the Obsidian and test transports that implement it),
  `plugins/core/src/sync/contract.ts`, `plugins/core/src/sync/api.ts`, `plugins/core/src/sync/adapter.ts`,
  `plugins/core/src/sync/obsidianAdapter.ts`, `plugins/core/tests/memoryVault.ts`
- Create: `plugins/core/src/sync/hash.ts`
- Test: `plugins/core/tests/syncApi.test.ts`, `plugins/core/tests/obsidianAdapter.test.ts`

**Interfaces:**
- Produces (transport): `HttpRequest.method` adds `'PUT'`; `body?: string | ArrayBuffer`;
  `responseType?: 'text' | 'bytes'`; `HttpResponse.bytes?: ArrayBuffer` (set when `responseType === 'bytes'`).
- Produces (contract): `interface FileContent { version_id: string; sha256: string; size: number }`;
  `NodeView.content: FileContent | null` (absent → `null`, so 2A servers still parse); `StorageInfo`,
  `StartUploadResponse`, `PieceResponse`, `CommitResponse`, `ReplacedVersion`, `FileVersionInfo`,
  `FileVersionsResponse`, `RestoreFileResponse` with parsers `parseStorageInfo`, `parseStartUploadResponse`,
  `parsePieceResponse`, `parseCommitResponse`, `parseFileVersionsResponse`, `parseRestoreFileResponse` (same
  field names as Task 1).
- Produces (`SyncApi`): `storage(): Promise<StorageInfo>`; `startUpload(vaultId, request: {node_id, sha256, size,
  base_version_id: string | null}): Promise<StartUploadResponse>`; `putPiece(uploadId, index, data: Uint8Array,
  sha256: string): Promise<PieceResponse>`; `commitUpload(uploadId): Promise<CommitResponse>`;
  `downloadRange(nodeId, versionId, start, endInclusive): Promise<Uint8Array>`; `listFileVersions(nodeId)`;
  `restoreFileVersion(nodeId, versionId)`. Piece, commit and range calls use a separate `transferTimeoutMs`
  (60,000) constructor argument. `SyncApiErrorKind` adds `'quota_exceeded' | 'file_too_large' | 'upload_mismatch'
  | 'conflict'`; `SyncApiError` gains `details?: { usedBytes: number; quotaBytes: number; owner: string } |
  { maxFileBytes: number }`, read from the error envelope's code (not only the status).
- Produces (`VaultAdapter`): `readBinary(path: string): Promise<Uint8Array>`; `writeBinary` now creates **or
  replaces** (Obsidian: `vault.modifyBinary` for an existing `TFile`, `createBinary` otherwise); the memory vault
  implements both and fires `modify`/`create` events like Obsidian.
- Produces (`hash.ts`): `sha256Bytes(data: Uint8Array): Promise<string>` (lowercase hex, `crypto.subtle`).

- [ ] **Step 1: Write the failing tests.** `a 2A-shaped node without content parses with content null`;
  `startUpload/putPiece/commitUpload send the exact method, path, headers and body`; `putPiece sends the bytes as an
  ArrayBuffer with X-Piece-Sha256`; `downloadRange sends Range and returns bytes`; `quota_exceeded carries used,
  quota and owner`; `file_too_large carries the limit`; `transfer calls use the transfer timeout`;
  `writeBinary replaces an existing file through modifyBinary`; `sha256Bytes matches a known vector`.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: binary transport, file contract and API client, readBinary"`.

### Task 8: Local store v6 and path rules

**Files:**
- Modify: `plugins/core/src/sync/store.ts`, `plugins/core/src/sync/paths.ts`, `plugins/core/src/sync/binding.ts`
  (non-note files leave `notSynced`; `BindingPlan.attachments: number`), `plugins/core/src/main.ts`
  (`getNotSyncedFiles` keeps only invalid names and too-large files)
- Test: `plugins/core/tests/syncStore.test.ts`, `plugins/core/tests/syncPaths.test.ts`,
  `plugins/core/tests/syncBinding.test.ts`

**Interfaces:**
- Produces (`paths.ts`): `PathClassification = 'note' | 'file' | 'folder' | 'excluded' | 'not-synced'`; a valid
  non-`.md` file is `'file'`. `conflictCopyPath(path, deviceLabel, ordinal)` keeps the extension after the last
  `.` of the name when that `.` is not the first character (`photo.png` → `photo (from iPad).png`, `.env` →
  `.env (from iPad)`, `Note.md` unchanged from 2A).
- Produces (`store.ts`, `DATABASE_VERSION = 6`): `LocalNode` gains tree-owned `contentVersionId?: string | null` and
  `contentSize?: number` (from `NodeView.content`; `syncedSha256` holds `content.sha256` for files);
  `interface FileState { nodeId: string; versionId: string | null; sha256: string | null; size: number; mtime:
  number; status: 'synced' | 'not-downloaded' | 'too-large'; pinned: boolean }` (FileManager-owned, the state of
  the file **on this device's disk**); `interface Transfer { nodeId: string; uploadId: string | null; sha256:
  string; size: number; baseVersionId: string | null; queuedAt: number }`; `LocalStore` gains `fileStates()`,
  `putFileState(state)`, `deleteFileState(nodeId)`, `transfers()`, `putTransfer(transfer)`,
  `deleteTransfer(nodeId)`, `filesReconciledAt(): Promise<number | null>`, `setFilesReconciledAt(at: number)`;
  `PendingHook.kind` adds `'fileCreatedLocally' | 'fileContentChanged' | 'fileRemoved'`; `clear()` clears the new
  stores. `putTreeNodes` preserves nothing new (FileState lives in its own store).

- [ ] **Step 1: Write the failing tests.** `upgrade from v5 keeps nodes, queue and updates and adds empty file
  stores`; `file states and transfers round trip and clear`; `classify returns file for a valid non-md file and
  not-synced for an invalid name`; `conflict copies keep every extension` (table of cases above, plus a 255-byte
  name still valid); `binding plan no longer lists attachments as not synced and counts them`.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: local store v6 (file states, transfers), file path class, extension-keeping conflict copies"`.

### Task 9: FileManager — uploads, downloads, download policy, notices

**Files:**
- Create: `plugins/core/src/sync/files.ts`
- Test: `plugins/core/tests/syncFiles.test.ts` (memory vault + fake `FilesApi` + `fake-indexeddb`)

**Interfaces:**
- Consumes: Task 7 `SyncApi` file methods (through `interface FilesApi`, the subset FileManager calls),
  `sha256Bytes`, `VaultAdapter.readBinary/writeBinary/stat`; Task 8 store methods.
- Produces: `interface FileHooks { fileCreatedLocally(nodeId: string): Promise<void>; fileContentChanged(nodeId:
  string): Promise<void>; fileRemoved(nodeId: string): Promise<void>; beforeRemoteRemoval(nodeId: string):
  Promise<void> }` (idempotent; replayed at least once, like 2A's `DocHooks`).
- Produces: `type FileNotice = { kind: 'replaced'; path: string; deviceName: string | null } | { kind: 'quota';
  path: string; owner: string; usedBytes: number; quotaBytes: number } | { kind: 'too-large'; path: string }`;
  `interface FilesStatus { transfer: { path: string; doneBytes: number; totalBytes: number; direction: 'up' |
  'down' } | null; queued: number; notDownloaded: Array<{ nodeId: string; path: string; size: number }>;
  tooLarge: string[]; storage: { usedBytes: number; quotaBytes: number } | null; quotaBlocked: { path: string;
  owner: string } | null }`.
- Produces: `class FileManager implements FileHooks` with constructor deps `{ api: FilesApi; store: LocalStore;
  adapter: VaultAdapter; nodes: () => ReadonlyMap<string, LocalNode>; splitOccupied: (nodeId: string) =>
  Promise<string | null>; vaultId: string; isMobile: boolean;
  downloadThreshold: () => number; maxFileBytes: () => number; pieceBytes: () => number; onNotice: (notice:
  FileNotice) => void; onStatus: () => void; clock: Clock }` and methods `start(): Promise<void>`,
  `dispose(): void`, `localChanged(nodeId: string): Promise<void>`, `download(nodeId: string): Promise<void>`
  (user-initiated, sets `pinned`), `downloadAll(): Promise<void>`, `status(): FilesStatus`,
  `refreshStorage(): Promise<void>`.
- Behaviour (each pinned by a test below): one transfer at a time, FIFO, pieces in order, failed piece retried
  with backoff 1 s → 60 s; a `Transfer` is persisted before the first request and resumed by `start()` (missing
  pieces come from `startUpload`); an upload whose id expired (404) restarts with a fresh `startUpload`; before
  sending, the file is re-read and re-hashed, and a changed hash restarts the transfer with the new content;
  `quota_exceeded` parks uploads (status + one `quota` notice) and retries on `refreshStorage()` showing room, on
  the next local change, and every 15 minutes; `file_too_large` → FileState `too-large` + notice; a commit whose
  `replaced` is set raises a `replaced` notice. Download policy: desktop downloads everything; on mobile a file
  larger than `downloadThreshold()` stays `not-downloaded` unless `pinned`; downloads fetch `pieceBytes()` ranges
  into **one** preallocated buffer, verify `sha256`, and before writing re-check the local file against its
  FileState — if the local file changed and was never uploaded, upload it first (newest wins) and skip the
  download; if it is `too-large`, `splitOccupied` moves it beside first, then the download is written. A local file
  that appears for a node with no FileState or a `not-downloaded` one (design §5.5) is hashed: equal to the server
  content → `synced`; server content `null` → uploaded with base `null`; different → `splitOccupied`, then the
  normal download policy. After any write, FileState records the post-write `mtime`/`size`, so the echo `modify` is a no-op.
  `beforeRemoteRemoval` waits for (or performs) the upload of an unsent local change. `start()` compares every
  FileState's `mtime`/`size` with disk and re-hashes only those that differ.

- [ ] **Step 1: Write the failing tests.** `a new local file uploads in pieces and records its version`;
  `an unchanged file re-uploads nothing`; `a restarted manager resumes from the missing pieces`;
  `an expired upload id restarts the upload`; `a file changed mid-upload restarts with its new hash`;
  `a failed piece retries with backoff`; `remote content downloads, verifies and writes once`;
  `a download's own modify event uploads nothing`; `a corrupted download is discarded and retried`;
  `on mobile a file above the threshold stays not-downloaded until download()`; `a pinned file follows later
  versions`; `the per-device threshold override wins over the server default`; `desktop downloads every size`;
  `an unsent local change is uploaded before a remote version overwrites it`; `replaced commits raise a notice`;
  `quota refusal parks uploads, notices once and resumes when room appears`; `a file over the limit becomes too-large`;
  `beforeRemoteRemoval uploads the unsent change first`; `startup re-hashes only files whose mtime or size changed`;
  `a file appearing at a not-downloaded path with the same bytes is marked synced`; `a different file appearing at
  a not-downloaded path is split beside, never uploaded over the server version`; `a too-large local file is moved
  beside before a newer remote version is written`.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL.
- [ ] **Step 3: Implement** `files.ts`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: FileManager (resumable uploads, verified ranged downloads, mobile download policy)"`.

### Task 10: TreeSync learns file nodes

**Files:**
- Modify: `plugins/core/src/sync/tree.ts`
- Test: `plugins/core/tests/syncTree.test.ts`

**Interfaces:**
- Consumes: Task 8 path class `'file'`, store fields; Task 9 `FileHooks`.
- Produces: `TreeSyncDeps` gains `files: FileHooks` and `maxFileBytes: () => number`; new methods
  `trackedNodes(): ReadonlyMap<string, LocalNode>` (for `FileManager.nodes`),
  `adoptUntrackedFiles(): Promise<{ created: number; linked: number; copies: number }>` (creates nodes for syncable
  local files that no node tracks; returns counts for the first-run summary) and `splitOccupiedFile(nodeId: string):
  Promise<string | null>` (moves the local file at a tracked file node's path beside it as a conflict copy, journaled
  like `preserveRemoteCreateConflict`, and tracks the copy as a new node unless it is too large; returns the copy's
  path).
- Rules: `classifyLocal` returns `'file'` too; `createLocal` for a file larger than `maxFileBytes()` records an
  `UnsyncableRecord` with reason `'too-large'` instead of a node; a file create queues the pending hook
  `fileCreatedLocally`. `applyUpsert` for a `file` node: content-only changes pass the revision guard (compare
  `content.version_id` with `contentVersionId`) and queue `fileContentChanged`; a remote file node never creates a
  local entry (`createRemoteEntry` stays a no-op for files); an **untracked** local file already at the node's path
  is hashed: equal to `content.sha256` → linked; `content === null` → linked and uploaded (base `null`); different →
  the 2A remote-conflict journal moves the local file beside (`conflictCopyPath`). A rename that crosses the `.md`
  boundary enqueues a delete of the old node and creates a new node of the new kind. A remote removal of a file node
  calls `files.beforeRemoteRemoval(id)` before the local trash, then queues `fileRemoved`. `splitOccupiedFile`
  records the expected self-rename so the vault event it causes is ignored exactly once.

- [ ] **Step 1: Write the failing tests.** `local files become file nodes and queue an upload hook`;
  `a file over the limit is listed too large, not created`; `a content-only upsert with the same revision reaches
  the file hooks`; `a remote file node without content creates no local file`; `an identical untracked file at a
  server file's path links without a copy`; `a server file without content adopts the local file`; `a different
  untracked file at a server file's path is kept beside`; `renaming scan.pdf to scan.md deletes the file node and
  creates a note`; `a remote delete waits for beforeRemoteRemoval`; `splitting an occupied file never renames the
  server node`; `adoptUntrackedFiles creates only untracked syncable files and reports counts`; and every existing
  2A tree test still passes.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "plugin: tree sync for file nodes (adoption, conflicts, kind-crossing renames)"`.

### Task 11: Engine wiring and the Sync panel, settings, notices, history and trash

**Files:**
- Modify: `plugins/core/src/sync/engine.ts`, `plugins/core/src/main.ts`, `plugins/core/src/settings.ts`,
  `plugins/core/src/ui/SyncView.ts`, `plugins/core/src/ui/SettingsTab.ts`, `plugins/core/src/ui/HistoryModal.ts`,
  `plugins/core/src/ui/TrashModal.ts`, `plugins/core/src/ui/BindModal.ts`, `plugins/core/src/ui/format.ts`
- Test: `plugins/core/tests/syncEngine.test.ts`, `plugins/core/tests/syncUi.test.ts`, `plugins/core/tests/main.test.ts`

**Interfaces:**
- Consumes: Tasks 7–10.
- Produces: the engine builds one `FileManager` per binding generation (`isMobile` from Obsidian's
  `Platform.isMobile`, which is true on the iPad; `nodes` and `splitOccupied` wired to `tree.trackedNodes()` and
  `tree.splitOccupiedFile`) and passes it to `TreeSync` as `files`;
  routes vault `modify` (and a `create` on a path a file node already tracks) to `files.localChanged(nodeId)`; after
  the first feed catch-up of each start calls `tree.adoptUntrackedFiles()` then `files.start()`; calls
  `api.storage()` at start and after each commit for limits and usage (defaults from Global Constraints until the
  first answer); on the first start with no `filesReconciledAt`, records it and shows the summary ("120 attachments
  matched, 3 uploaded, 1 kept beside") in the Sync panel. `SyncStatus` gains `files: FilesStatus` and
  `filesSummary: string | null`.
- Settings: `mobileDownloadMb: number | null` (null = server default), shown only when sync is set up, as a
  declarative row reading settings inside `render` (the 1.15.1 path from M1).
- UI copy (exact): Sync panel sections "Transfers", "Not downloaded" (row: name, size, **Download**; header button
  **Download all**), "Too large to sync" (row: name, "over 256 MB" with the live limit), "Storage" ("2.1 GB of
  10 GB used"). Notices: `replaced` → "{name}: your version replaced a newer one from {device}. Theirs is in the
  file's history."; `quota` → "{name} was not uploaded: your storage is full ({used} of {quota})." (milestone 3
  substitutes "{owner}'s storage is full"); `too-large` → "{name} is over {limit} and will not sync."
- History: the `show-version-history` command becomes a `checkCallback` on `workspace.getActiveFile()` for a
  tracked note **or** file, and the file menu gains "Show version history" for tracked files. `HistoryModal` gets a
  file mode (`listFileVersions`, rows "date · device · size · reason", **Restore**, no preview). TrashModal lists
  files like notes. BindModal shows "{n} attachments (matched after binding)".

- [ ] **Step 1: Write the failing tests.** Engine: `modify on a tracked file reaches the file manager`; `a create
  on a not-downloaded file's path is checked, not uploaded blindly`; `first start after 2B records the
  reconciliation summary once`; `storage limits come from the server`. UI: `the Sync panel lists not-downloaded
  files with Download and Download all`; `too-large files are listed with the limit`; `storage shows used of quota`;
  `the history command opens for a tracked file and shows no preview`; `the file menu offers version history only
  for tracked files`; `the threshold setting reads the current value in render`.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `scripts/plugin.sh check` → lint 0 errors, typecheck, all package tests, build.
- [ ] **Step 5: Commit** `git commit -m "plugin: file sync wiring, Sync panel, settings, notices, file history"`.

### Task 12: Download buttons in notes (reading view and live preview)

**Files:**
- Create: `plugins/core/src/sync/embeds.ts`
- Modify: `plugins/core/src/main.ts` (register once per plugin load; feed it `FilesStatus.notDownloaded`)
- Test: `plugins/core/tests/syncEmbeds.test.ts`

**Interfaces:**
- Consumes: Task 9 `FileManager.download`, `FilesStatus.notDownloaded`.
- Produces: `class NotDownloadedIndex` with `update(entries: Array<{ nodeId: string; path: string; size: number }>):
  void` and `resolve(linkpath: string, sourcePath: string): { nodeId: string; size: number } | null` (match, in
  order: the exact vault path, the path relative to the source note's folder, then a basename that is unique among
  not-downloaded files; comparisons use `nameKey`; `#heading` and `|alias` parts stripped);
  `registerDownloadButtons(plugin: Plugin, index: NotDownloadedIndex, download: (nodeId: string) => Promise<void>):
  void` — a Markdown post-processor for reading view (unresolved `.internal-embed`, `a.internal-link`, and
  Markdown image/link targets) and a CodeMirror 6 view plugin for live preview that adds a widget after
  `![[…]]`, `[[…]]` and `![](…)` links whose target resolves. The button text is "Download ({size})"; after a
  successful download the view re-renders (`workspace.updateOptions()`).

- [ ] **Step 1: Spike (no commit).** In the Obsidian 1.15.1 app bundle (the asar, as in M1), confirm the DOM Obsidian
  renders for an unresolved embed and link in reading view and whether a widget decoration after the link text
  survives live preview's own embed rendering. Adjust the selectors in Step 3 to what the bundle shows and note it
  in the commit message.
- [ ] **Step 2: Write the failing tests.** `resolve matches exact, relative and unique basename paths`; `an
  ambiguous basename resolves to nothing`; `headings and aliases are ignored`; `the reading-view processor adds one
  button per unresolved target`; `the live-preview plugin adds a widget only for not-downloaded targets`; `clicking
  calls download with the node id`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin test` → PASS; `scripts/plugin.sh check` → green.
- [ ] **Step 5: Commit** `git commit -m "plugin: download buttons for not-downloaded files in reading view and live preview"`.

### Task 13: Two-device end-to-end check for files

**Files:**
- Create: `plugins/core/tests/e2e/files.test.ts`
- Modify: `scripts/e2e.sh` only if the harness needs the new settings (small `KAPI_MAX_FILE_BYTES` and a low quota
  for the quota case, via a second backend profile or per-test admin call)

**Interfaces:**
- Consumes: the 2A two-device harness (`tests/e2e/sync.test.ts`, memory vaults, real API + sync server).

- [ ] **Step 1: Write the tests.** `an image added on A appears on B with identical bytes`; `a 9 MiB file uploads in
  three pieces and downloads identically`; `an upload interrupted after one piece resumes without resending it`
  (server-side: the upload row's received pieces); `replacing the same file on both offline keeps both versions and
  notices the later committer`; `a mobile device leaves a large file not downloaded until asked`; `deleting a file
  trashes it on the other device and restoring brings it back`; `restoring an older file version reaches the other
  device`; `an upload over quota is refused with the owner named and notes keep syncing`; `two upgraded devices with
  identical attachments create no copies`; and the 2A log scan passes (no names, paths or tokens in logs).
- [ ] **Step 2: Run** `scripts/e2e.sh` → PASS (all 2A e2e tests plus these).
- [ ] **Step 3: Commit** `git commit -m "e2e: two devices syncing attachments (resume, newest wins, on demand, quota)"`.

### Task 14: Deployment configuration, gateway rule, documentation and beta

**Files:**
- Modify: `deploy/compose.yaml`, `deploy/cvms02/compose.yaml` (new `KAPI_*` variables; staging lives in the data
  volume beside `blobs/`), `deploy/cvms02/Caddyfile.snippet`, `docs/deployment-runbook.md`, `docs/decisions.md`
  (ADR-014), `docs/test-matrix.md` (§6), `HANDOFF.md`, `docs/roadmap.md`, `README.md` (attachments sync)

**Interfaces:**
- Caddy (inside `handle_path /akashic-records/*` on `api.chronovortex.dev`): `@akashic_pieces path_regexp
  ^/v2/uploads/[^/]+/pieces/[0-9]+$` handled **first** with `request_body { max_size 5MB }` →
  `reverse_proxy knowledge-api:8080`; the block-level `request_body max_size 64KB` moves into each remaining handle
  (Caddy applies nested limits together, so the smaller one would still win). The legacy `knowledge-api` host is
  unchanged.
- Runbook: new variables and defaults; backups include `blobs/` and exclude `staging/`; how to read a user's usage
  and set a quota; how to verify the gateway rule (a 4 MiB piece passes, a 6 MB body is refused by Caddy, a 70 KB
  body to any other route is refused).
- ADR-014: whole-file blobs in 4 MiB pieces over HTTPS on a dedicated route; 256 MiB limit; newest wins by
  arrival; owner-scoped de-duplication; quota blocks attachment bytes only; no new feed kind.
- Test matrix §6 (Android + iPad; Windows and iPhone skipped): C1–C8 exactly as design §6, each with the
  server-side evidence to collect (audit `file.committed`/`quota.refused`/`version.restored`, `versions` rows,
  upload rows during C2).

- [ ] **Step 1: Run** `scripts/check.sh` → every gate passes (backend, plugin, e2e, compose checks).
- [ ] **Step 2: Verify the gateway rule on an isolated Caddy replica** (same image as the gateway, as in 2A) with
  the three requests from the runbook; record results in the test matrix.
- [ ] **Step 3: Commit** `git commit -m "deploy+docs: attachments config, gateway piece route, runbook, ADR-014, 2B matrix"`.
- [ ] **Step 4 (controller, after the final review and merge, with the owner's approval of the gateway edit):**
  back up the data directory, build and roll `knowledge-api` (and `akashic-sync`, unchanged code, same tag),
  edit the gateway Caddyfile **in place** (inode kept), run the public-path checks (a real 4 MiB piece through
  Cloudflare and the gateway, a ranged download, `GET /v2/storage`), release `scripts/release.sh --beta
  0.4.0-beta.1`, confirm it in the unauthenticated releases list, then ask the owner for device check §6.
