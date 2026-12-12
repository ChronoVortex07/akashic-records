# Per-file sync status and no-trace access loss: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show outstanding work on each file in place, discard writes refused by access, remove a lost shared placement completely and safely, and finish uploadable work before Leave. End the associated companion grants when a note's membership ends.

**Architecture:** A durable per-note upload generation and the existing tree and attachment records feed one per-file status calculation, also used for discard counts and Leave. The multi-root host owns resumable removal, survivor relocation and notice claims, while each runtime owns write admission, quiescence and restoration. The backend flushes loaded dirty documents through the private sync socket before committing Leave and computes companion removals in the membership transaction.

**Tech Stack:** TypeScript 6.0.3, Obsidian public API, IndexedDB, Yjs, Hocuspocus 4.9.0, Python/FastAPI, SQLite, pytest, vitest (fake-indexeddb, in-process relay `TestServer`), live e2e via `scripts/e2e.sh`.

**Spec:** `docs/superpowers/specs/2026-12-13-no-trace-access-design.md` (owner-approved 2026-12-13, including §11).

## Global Constraints

- Docker-only execution through `ch run` (`scripts/plugin.sh …`, `scripts/test-backend.sh …`, `scripts/e2e.sh`, `scripts/check.sh`). Never run repo code on the host.
- TypeScript 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, `a+r` on every new file.
- Logs carry ids only. Never names, paths, note text, attachment bytes, email addresses, tokens or socket secrets.
- Bundle guard `MAX_BUNDLE_BYTES = 800_000` (owner ruling 2026-12-10). Do not raise it.
- Public Obsidian API only, desktop + Android + iPad, no private API or self-update.
- No helper text in UI. Badge labels, counts, existing prompts and the notices specified below only.
- Every data-safety regression gets a mutation row in `docs/test-matrix.md` §1. Run the mutation, restore it and record the actual result.
- Server enforces access. Preserve existing pass validation, kick delivery, feed sequencing, read-only enforcement and the five-second kick checks.
- Backend + sync-server roll required. SQLite schema 9 → 10 for companion coverage (Task 2). No public API-revision, client floor, OpenAPI shape, shared contract fixture or document protocol change. Keep `API_REVISION = 7` and `X-Akashic-Client-Revision: 7`.
- Private socket contract adds `POST /documents/flush-dirty`. Add the paired roll to `docs/deployment-runbook.md`, Accounts (API v2), §B, after the Milestone 3R-2a schema-9 roll.
- Plugin IndexedDB databases stay at local store version 8 and registry version 1. Use existing `meta` stores and compatible optional fields, with a read/write migration for old records.
- Never inspect, recover from or purge the user's `.trash`. Preserve the distinction between the user's own top deletion and deletion performed by the plugin.
- Preserve Y3 `fileBehind: string[]`, H1 `sessionAwareness: true`, split hand-over, placement boundaries, placeholder ownership, byte budgets and transfer-lane limits.
- Run race-prone live e2e in a 30-run loop with **every** container at `--cpus 0.5`. Keep the normal unrestricted gate too.
- Base is `no-trace-access` at `1ef0fd0`. Codex workers cannot write git metadata on this machine. The controller executes each commit step after its review gate.
- No deploy, push, tag, manifest version bump or release in these tasks. Draft the release notes separately from selecting the beta slot.

## Review Focus

1. **An acknowledgement for the wrong edit.** The relay acknowledges A while B is still in memory, or a released provider answers after its replacement connected. B stays pending through restart and adoption. Pinned in Tasks 5–6.
2. **A received file looks local.** A remote-only Yjs log, an earlier Obsidian save, a download interrupted after writing the bytes, or a changed mtime with identical bytes must contribute zero to a discard count. Pinned in Tasks 6–7 and 14.
3. **A survivor is invisible to the mount graph.** A separately held root lies physically inside the lost placement, possibly mid-adoption or between a successful rename and a failed registry write. A sibling move fails. Nothing holding a survivor may be deleted or counted as discarded. Pinned in Tasks 10–11 and 14.
4. **An upload escapes during reconnection.** A cached pass, queued websocket frame, HTTP request waiting for a token, retry timer or suspended editor binding resumes before an authenticated listing, or after a downgrade. Pinned in Tasks 12–13.
5. **Leave races its own queues and the server's store.** The top is already absent, a nested upload is running, a store is in flight, a delete-only Yjs edit arrives during that store, or the membership is replaced during the callback. No deadlock, premature Leave, silent discard or removal of the replacement grant. Pinned in Tasks 1, 4 and 16–17.

---

### Task 1: Flush loaded dirty documents through the private sync socket

**Files:**
- Modify: `services/sync-server/src/internal.ts` (~10–105, `InternalHandlers`, `createInternalServer`).
- Modify: `services/sync-server/src/server.ts` (~125–148, 375–402, 421–553, 750–841).
- Modify: `services/sync-server/src/testing.ts` (~78–150, 169–185, 215–255).
- Test: `services/sync-server/tests/internal.test.ts` (~13–140).
- Test: `services/sync-server/tests/server.test.ts` (~640–750, 1597–1740).

**Interfaces:**
- Consumes: `runStoreAttempt(documentName: string, document: Document, attempt: () => Promise<void>, retry?: boolean): Promise<void>`, `persistDocumentWithSnapshot(documentName: string, document: Document, snapshotReason?: StoreSnapshot): Promise<Y.Snapshot>`.
- Produces: `InternalHandlers.flushDirty(nodeIds: readonly string[]): Promise<void>`, `TestServer.flushDirty(nodeIds: readonly string[]): Promise<void>`.
- Produces: authenticated UDS `POST /documents/flush-dirty`, body `{ "node_ids": string[] }`, success `200 {}`, unavailable `503`. The existing single-note `flush` and `replace-text` retain their contracts.

- [ ] **Step 1: Write the failing tests.** Add `flush-dirty authenticates and accepts only document ids` to `internal.test.ts`. Supply a `flushDirty` spy in each existing handler fixture.

  ```ts
  expect((await post(socketPath, secret, '/documents/flush-dirty',
    { node_ids: [DOC_A, DOC_B] })).status).toBe(200);
  expect(flushDirty).toHaveBeenCalledWith([DOC_A, DOC_B]);
  expect((await post(socketPath, secret, '/documents/flush-dirty',
    { node_ids: ['bad'] })).status).toBe(422);
  expect((await post(socketPath, secret, '/documents/flush-dirty',
    { node_ids: [], root_id: DOC_A })).status).toBe(422);
  ```

  Also assert `404` with the wrong bearer, `422` for a non-array, and `503` for `InternalUnavailableError`.

  In `server.test.ts`, use `startTestServer`, `openClient`, `MemoryKapi`, and promise barriers around `store`. Add these tests.

  - `Leave flush stores acknowledged edits without loading cold notes or storing clean ones`. A is dirty, B is loaded and clean, C has never been opened. Capture the load and store arrays immediately before the call.

    ```ts
    await server.flushDirty([DOC_A, DOC_B, DOC_C, DOC_A]);
    expect(kapi.text(DOC_A)).toBe('accepted edit A');
    expect(kapi.loads).toEqual(loadsBefore);
    expect(kapi.stores.slice(storesBefore).map((s) => s.nodeId)).toEqual([DOC_A]);
    expect(server.isDocumentLoaded(DOC_C)).toBe(false);
    expect(server.directConnectionCount(DOC_A)).toBe(0);
    ```

  - `Leave flush waits for an in-flight store and includes a deletion during that store`. Hold the first store of `abc`, delete `b`, wait for the relay acknowledgement, release the store. Expect `kapi.text(DOC_A) === 'ac'` when the flush resolves.
  - `Leave flush retries a failed store after the last provider disconnects`. Inject a failure, expect `await expect(server.flushDirty([DOC_A])).rejects.toThrow('503')`, retained pending state, then successful persistence and normal unload after recovery.
  - `Leave flush cannot consume an unrelated document's dirty state`. Flush only A with dirty B. The new store calls contain no B and B still persists through its own store path.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/sync-server exec vitest run tests/internal.test.ts tests/server.test.ts"`. Expected new route returns 404 and `server.flushDirty` is missing.
- [ ] **Step 3: Implement** the interface and handler in `internal.ts`. Use the existing bearer check, `readJson`, 32 MiB body bound and exact key checks. Every id matches `/^[0-9a-f]{32}$/`. Deduplicate before dispatch. Return `{}` only after the handler resolves.
- [ ] **Step 4: Implement** `async function flushDirty(nodeIds: readonly string[]): Promise<void>` beside `flush` in `server.ts`. Use the loaded `publicServer.hocuspocus.documents` map and retained `pendingStores`. Never call `openDirectConnection` on this path. Dirty evidence is a nonempty `editorVersions` entry, an outstanding store or a required retry. Preserve the existing store retry and unload machinery.

  The serialization rule matters here. Register the operation with `runStoreAttempt` before awaiting the document's save mutex. Recheck the loaded identity and dirty evidence inside the mutex, excluding the flush's own operation. A preceding successful store can make the document clean. Persist through `persistDocumentWithSnapshot` and repeat while the current document differs from the stored snapshot or has newer editor versions. Use `Y.equalSnapshots`, including the delete set. Recheck the selected loaded documents after the awaited batch. A failed store, shutdown, conflicting document identity or exhausted request deadline fails the call. A retry timer must survive failure.

- [ ] **Step 5: Expose** the test helper in `testing.ts` using its existing authenticated `post` helper. Keep the ordinary debounce at 1,000 ms and maximum at 3,000 ms.
- [ ] **Step 6: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh --filter @akashic-records/sync-server typecheck"`. All pass. Mutate the snapshot comparison to a state-vector-only comparison and confirm the deletion test fails. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add services/sync-server/src/internal.ts services/sync-server/src/server.ts services/sync-server/src/testing.ts services/sync-server/tests/internal.test.ts services/sync-server/tests/server.test.ts
  git commit -m "sync server: flush loaded dirty documents before Leave"
  ```

### Task 2: Record which invitation grants cover each companion

**Files:**
- Create: `backend/src/knowledge_api/db/migrations/0010_companion_coverage.sql`.
- Modify: `backend/src/knowledge_api/sync/shares.py` (~134–153, 260–523, 715–795).
- Test: `backend/tests/test_sync_schema.py` (~128–155, 184–860, new schema-9 upgrade case).
- Test: `backend/tests/test_db_config.py` (~15–49).
- Test: `backend/tests/test_tokens_config_cli.py` (~260–280).
- Test: `backend/tests/test_sync_invitation_groups.py` (~43–125, 212–275, 309–360, 539–557).
- Test: `backend/tests/test_sync_shares.py` (~380–465).

**Interfaces:**
- Consumes: `ShareService.invite(self, actor_id: str, session_id: str, vault_id: str, email: str, role: str, with_roots: Sequence[str] = ()) -> None`, `grant_companions(self, actor_id: str, session_id: str, lead_root_id: str, root_ids: Sequence[str]) -> None`.
- Produces: `companion_coverage(lead_share_id TEXT, companion_root_id TEXT)` with primary key `(lead_share_id, companion_root_id)`, foreign keys to `vault_shares(id)` and `vaults(id)` with `ON DELETE CASCADE`, and reverse index `(companion_root_id, lead_share_id)`.
- Produces: `ShareService._record_coverage(conn: sqlite3.Connection, lead_share_id: str, root_ids: Sequence[str]) -> None` (static method).

- [ ] **Step 1: Write the failing tests.** Add `test_migration_0010_from_schema_9` alongside the schema-8 upgrade test. Seed an accepted group, a waiting group, an unrelated direct grant, a null-group row and another recipient's grant. Migrate twice.

  ```python
  assert database.migrate() == 10
  assert database.migrate() == 10
  assert coverage == {(accepted_lead, image), (waiting_lead, attachment)}
  assert before_shares == after_shares
  assert before_feed_state == after_feed_state
  assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
  ```

  Update latest-version expectations and the complete migration sequence to `list(range(1, 11))`. Keep the historical setup scripts and assertions for migrations 1–9.

  Add `test_same_recipient_second_lead_records_coverage_when_the_image_is_already_held`. Accept `LEAD` with `IMAGE`, create `Second.md` (`"15" * 16`), invite Ana to it with the same image and accept.

  ```python
  assert case.rows(
      "SELECT lead_share_id FROM companion_coverage WHERE companion_root_id=? ORDER BY 1",
      (IMAGE,),
  ) == sorted([(first_id,), (second_id,)])
  assert case.rows(
      "SELECT count(*) FROM vault_shares WHERE user_id=? AND vault_id=? AND status='active'",
      (ANA, IMAGE),
  ) == [(1,)]
  assert case.rows("SELECT lead_root_id FROM companions WHERE root_id=?", (IMAGE,)) == [(LEAD,)]
  ```

  Add `test_waiting_declined_and_other_recipient_coverage_is_not_active`, `test_active_companion_grant_records_its_lead_without_relabelling_an_independent_grant` and `test_accept_collision_retains_the_effective_lead_id`. Exercise `invite` in all three modes and `grant_companions` for existing grantees.

- [ ] **Step 2: Run red:** `ch run "scripts/test-backend.sh -q tests/test_sync_schema.py tests/test_db_config.py tests/test_tokens_config_cli.py tests/test_sync_invitation_groups.py tests/test_sync_shares.py"`. Expected schema remains 9 and the coverage table is missing.
- [ ] **Step 3: Implement** the migration. Backfill only a provable lead/member pair with matching non-null `group_id`, lead `id = group_id`, different share and root ids, file companion, same recipient identity, same owner and compatible active or waiting status. Migration discovery is automatic in `db/__init__.py`. No change to `0009_nesting.sql`, feed rows, floors, cursors, existing share ids or `companions.root_id` uniqueness.
- [ ] **Step 4: Implement** `_record_coverage` with idempotent inserts. Capture the actual lead share id for a new invitation, an existing waiting group and an active lead. Record the validated selection before an already-held companion is skipped. On acceptance collision, attach the coverage to the surviving effective lead row. Only an active lead for the same recipient supplies coverage. Preserve the first-lead placement rule in `_link_companions`.
- [ ] **Step 5: Associate new companion grants** created for an existing grouped lead with that lead's invitation group. An existing independent direct grant keeps its identity and group. Never infer membership from a globally linked image, a matching filename or the owner's other shares. Keep uniform invitation responses and the existing unknown-email query checks.
- [ ] **Step 6: Run green:** repeat Step 2. Confirm `test_a_companion_keeps_its_first_lead` and the uniform-query tests still pass. Move `_record_coverage` below the already-held skip temporarily. The second-lead test must fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  chmod a+r backend/src/knowledge_api/db/migrations/0010_companion_coverage.sql
  git add backend/src/knowledge_api/db/migrations/0010_companion_coverage.sql backend/src/knowledge_api/sync/shares.py backend/tests/test_sync_schema.py backend/tests/test_db_config.py backend/tests/test_tokens_config_cli.py backend/tests/test_sync_invitation_groups.py backend/tests/test_sync_shares.py
  git commit -m "backend: retain recipient-specific companion coverage in schema 10"
  ```

### Task 3: End same-group companion memberships in the removal transaction

**Files:**
- Modify: `backend/src/knowledge_api/sync/shares.py` (~519–561, 625–650).
- Modify: `backend/src/knowledge_api/sync/root_projection.py` (~11–40).
- Test: `backend/tests/test_sync_invitation_groups.py` (~212–360, 411–557, 729 onward).
- Test: `backend/tests/test_sync_access_change.py` (~45–120, 172–208).
- Test: `backend/tests/test_account_feed.py` (~280–340).

**Interfaces:**
- Consumes: Task 2's coverage table, `_inherited_role(conn: sqlite3.Connection, vault_id: str, user_id: str) -> VaultRole | None`, `capture_access(conn: sqlite3.Connection, root_ids: Iterable[str]) -> AccessSnapshot`.
- Produces: `ShareService._ending_rows(conn: sqlite3.Connection, lead: sqlite3.Row) -> list[sqlite3.Row]` (static method, lead first).
- Preserves: `remove(self, actor_id: str, session_id: str, vault_id: str, user_id: str) -> None`, `leave(self, user_id: str, session_id: str, vault_id: str) -> None`, `project_root(conn: sqlite3.Connection, row: sqlite3.Row | dict[str, object], role: VaultRole, user_id: str) -> Root`.

- [ ] **Step 1: Write the failing tests.** Parameterize `test_ending_a_note_ends_its_group_companions_atomically` over `removed` and `left`. Use the `invitation_group_case` fixture and accept `LEAD`, `IMAGE`, `ATTACHMENT` for Ana. Capture the share ids, feed cursor, audit and kick positions before ending the lead.

  ```python
  assert case.rows(
      "SELECT vault_id, status FROM vault_shares WHERE user_id=? ORDER BY vault_id", (ANA,)
  ) == sorted([(LEAD, status), (IMAGE, status), (ATTACHMENT, status)])
  assert sorted(audited_share_ids) == sorted(share_ids)
  assert sorted(kicked_targets) == sorted(f"{ANA}:{root}" for root in (LEAD, IMAGE, ATTACHMENT))
  assert sorted(removed_root_ids) == sorted([LEAD, IMAGE, ATTACHMENT])
  assert case.roots.list_roots(ANA, 7) == []
  ```

  - `test_second_note_keeps_the_image_until_the_last_covering_grant_ends`, both ending orders. After the first removal, expect the image active and no image kick or `root.removed`. After the second, expect exactly one image removal and audit.
  - `test_removing_an_image_does_not_remove_its_lead_or_siblings`. Also exercise an independent active image grant, inherited coverage, a waiting second lead, another recipient, a different invitation group and an unrelated null-group share.
  - `test_companion_audit_failure_rolls_back_the_whole_group`. Raise from `_audit_change` on the second row. Expect the original shares, audit events, kick outbox and account feed unchanged and no publication.
  - `test_recipient_projection_uses_a_visible_covering_lead`. When the first global lead belongs to another recipient, expect the recipient's visible lead id. Never expose an inaccessible lead id.

- [ ] **Step 2: Run red:** `ch run "scripts/test-backend.sh -q tests/test_sync_invitation_groups.py tests/test_sync_access_change.py tests/test_account_feed.py"`. Expected active companion rows remain after the lead ends.
- [ ] **Step 3: Implement** `_ending_rows` in `shares.py`. Only an active lead can initiate a cascade. Select same-recipient active companion rows originating in that group. For a shared image already retained by an earlier ended group, follow its original proven group and active coverage edges to the last covering lead. Exclude independent grants. Check other active covering leads and effective inherited access with the ending grant excluded. Do not count waiting, declined, expired, removed or inaccessible leads as coverage.
- [ ] **Step 4: Modify** `_end_membership(self, actor_id: str, session_id: str, vault_id: str, user_id: str, status: Literal["removed", "left"]) -> None`. Keep `_member`, `policy.require`, owner concealment and `role_inherited` checks. Inside one `BEGIN IMMEDIATE`, capture access once over the union of affected roots, update each qualifying row once, call `_audit_change` once per row, then `apply_access_change` once over the before/after union. Its descendant expansion and effective-role comparison own kicks and feed events. Publish only after commit.
- [ ] **Step 5: Modify** `project_root` to select a visible active recipient-specific lead for a grouped companion where necessary. Prefer the originating lead while it still covers the item. Preserve the first-lead fallback for existing placement metadata and the final `vault_role` privacy check. No new response field.
- [ ] **Step 6: Run green:** repeat Step 2. Temporarily ignore the other active coverage edge. The two-lead test must fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add backend/src/knowledge_api/sync/shares.py backend/src/knowledge_api/sync/root_projection.py backend/tests/test_sync_invitation_groups.py backend/tests/test_sync_access_change.py backend/tests/test_account_feed.py
  git commit -m "backend: cascade note membership endings to uncovered invitation companions"
  ```

### Task 4: Make Leave fail closed until the relay has stored the root

**Files:**
- Modify: `backend/src/knowledge_api/sync/sync_client.py` (~18–120).
- Modify: `backend/src/knowledge_api/sync/shares.py` (~90–105, 561–574, 625–650).
- Modify: `backend/src/knowledge_api/app.py` (~405–425).
- Modify: `backend/src/knowledge_api/api_shares.py` (~55–66, 109–113).
- Test: `backend/tests/test_api_sync.py` (~75–109, `FakeSyncClient`).
- Test: `backend/tests/test_api_shares.py` (~15–25, 95–120).
- Test: `backend/tests/test_sync_kicks.py` (~170–180, 616–699).
- Test: `backend/tests/test_sync_shares.py` (~30–35, 212–224, 284–375).
- Test: `backend/tests/test_sync_access_change.py` (~45–80, 109–120, 172–208).
- Test: `backend/tests/test_account_feed.py` (~50–80, 304–320).
- Test: `backend/tests/test_sync_invitation_groups.py` (~65–100 and Task 3 cases).

**Interfaces:**
- Consumes: Task 1's UDS endpoint, Task 3's `_ending_rows`, `policy.descendant_roots(conn: sqlite3.Connection, root_id: str, *, include_trashed: bool = False) -> list[str]`.
- Produces: `SyncClient.flush_dirty(self, node_ids: Sequence[str], *, timeout: float) -> None`, implemented by `UnixSyncClient`.
- Produces: `ShareService.__init__(self, db: Database, audit: AuditLog, clock: Clock, account_events: AccountFeedCoordinator | None = None, *, sync_client: SyncClient | None = None) -> None`.
- Produces: `ShareService._leave_scope(conn: sqlite3.Connection, user_id: str, vault_id: str) -> tuple[str, tuple[str, ...], tuple[str, ...]]` returning the direct membership id, affected root ids and live note ids.
- Preserves: `POST /v2/vaults/{vault_id}/leave` → empty `204` or the existing error envelope.

- [ ] **Step 1: Write the failing tests.** Extend `FakeSyncClient` with recorded `flush_dirty` calls, a failure and a callback. Inject it in service fixtures that exercise Leave. In `test_api_shares.py` add `test_leave_flushes_live_nested_notes_before_membership_and_kicks`. Seed a root note, nested note, tombstone, mount, attachment and unrelated note. In the fake callback assert active membership, unchanged feed/outbox, and acquire and release a separate SQLite write transaction.

  ```python
  assert set(flushed_ids) == {root_note, nested_note}
  assert 0 < timeout <= 3.0
  assert response.status_code == 204
  assert response.content == b""
  assert membership_status == "left"
  ```

  Add `test_leave_store_failure_keeps_membership_and_all_companions`, including a timeout and malformed internal reply.

  ```python
  _error(response, 503, "sync_unavailable")
  assert after == before  # shares, audit events, account feed and kick outbox
  assert published == []
  ```

  Add `test_leave_rechecks_membership_after_the_store_callback`, replacing the grant with a new id during the callback. Expect no modification to the new share. Repeat with a newly nested note during the callback. `test_remove_owner_and_inherited_leave_do_not_flush` asserts zero calls for removal, concealed owner/non-member and inherited-only Leave. Extend `test_unix_sync_client_uses_expected_internal_requests_and_wraps_failures` with the exact path, JSON body, timeout and `{}` response.

- [ ] **Step 2: Run red:** `ch run "scripts/test-backend.sh -q tests/test_api_shares.py tests/test_sync_kicks.py tests/test_sync_shares.py tests/test_sync_access_change.py tests/test_account_feed.py tests/test_sync_invitation_groups.py"`. Expected Leave commits without a flush, including the failure case.
- [ ] **Step 3: Implement** `UnixSyncClient.flush_dirty` and widen `_post`'s JSON body type to `dict[str, object] | None`. Require a successful `{}` reply, wrap failures in `SyncUnavailable`. Use a **3.0 s total monotonic deadline**, chunks of at most 1,024 note ids and the remaining timeout for each request. Skip the socket call for an empty scope.
- [ ] **Step 4: Implement** `_leave_scope` in `shares.py`. Authenticate and require direct membership before making any internal request. Include the left root itself, its live descendant roots and any companion roots whose grants end in this transaction. Select distinct live `nodes.id` with `kind = 'note'`, `deleted_at IS NULL`, `mount_root_id IS NULL` under those current `vault_id`s. Use parameterized bounded queries. Never materialize document text or open notes. Do not derive current root membership from a relay connection admitted before a split.
- [ ] **Step 5: Implement** the two-phase `leave` path. Finish the read transaction and close its connection before `flush_dirty`. `DocumentService.store` needs a separate `BEGIN IMMEDIATE`. Inside the final membership transaction, repeat authorization, `_member`, `_ending_rows` and scope calculation. Require the same share id and scope. On a changed scope fail closed for retry with the existing unavailable response. Retain normal access errors if authorization disappeared. A missing sync client cannot silently bypass the flush.
- [ ] **Step 6: Wire** the single configured `app_sync_client` into `ShareService` in `app.py`. Map `SyncUnavailable` in `api_shares.py` to `ApiError(503, ErrorCode.SYNC_UNAVAILABLE, "Sync service is temporarily unavailable")`. The router's `_ERROR_RESPONSES` already covers 503. Preserve empty 204, no request body, no user-controlled flush ids and no flush on owner/manager removal.
- [ ] **Step 7: Run green:** repeat Step 2, then `ch run scripts/test-backend.sh`. Temporarily commit the membership before flushing. The callback and failure tests must fail. Restore.
- [ ] **Step 8: Commit (controller):**

  ```sh
  git add backend/src/knowledge_api/sync/sync_client.py backend/src/knowledge_api/sync/shares.py backend/src/knowledge_api/app.py backend/src/knowledge_api/api_shares.py backend/tests/test_api_sync.py backend/tests/test_api_shares.py backend/tests/test_sync_kicks.py backend/tests/test_sync_shares.py backend/tests/test_sync_access_change.py backend/tests/test_account_feed.py backend/tests/test_sync_invitation_groups.py
  git commit -m "backend: store dirty live notes before committing Leave"
  ```

### Task 5: Persist per-note upload generations independently of disk baselines

**Files:**
- Modify: `plugins/core/src/sync/store.ts` (~156–166, 193–220, 232–303, 350–450, 664–780, 942–1010).
- Test: `plugins/core/tests/syncStore.test.ts` (~81–137, 543–600, subtree and compaction cases).

**Interfaces:**
- Produces: `NoteUpload = { nodeId: string; uploadId: string }`.
- Produces: `LocalStore.noteUploads(): Promise<NoteUpload[]>`, `LocalStore.acknowledgeNote(nodeId: string, uploadId: string): Promise<boolean>`.
- Extends: `LocalStore.appendUpdate(nodeId: string, update: Uint8Array, uploadId?: string): Promise<void>`, `TreeMutation.appendUpdates?: ReadonlyArray<{ nodeId: string; update: Uint8Array; uploadId?: string }>`, `SubtreeExport.noteUploads: NoteUpload[]`.
- Extends: `Transfer.quotaBlocked?: true`. Existing rows without the new fields remain valid.

- [ ] **Step 1: Write the failing tests.** Use `newId()` for the two upload generations. Add `an old acknowledgement cannot clear the next local update`, `a remote append and compaction keep an outstanding local generation`, `tree rename and restart preserve upload ownership`, `adoption moves pending notes and quota parks`, and `forgetting a document forgets its upload generation`.

  ```ts
  await store.appendUpdate(id, firstUpdate, a);
  await store.appendUpdate(id, secondUpdate, b);
  expect(await store.acknowledgeNote(id, a)).toBe(false);
  expect(await store.noteUploads()).toEqual([{ nodeId: id, uploadId: b }]);
  await store.appendUpdate(id, receivedUpdate);
  await store.compact(id, merged);
  expect(await store.noteUploads()).toEqual([{ nodeId: id, uploadId: b }]);
  expect(await store.acknowledgeNote(id, b)).toBe(true);
  expect(await store.noteUploads()).toEqual([]);
  ```

  Inject an aborted transaction containing both `appendUpdates` and `putNodes`. Expect neither the update nor the generation committed. Export/import a subtree with another root's pending note outside it. Expect only the selected generations and `quotaBlocked: true` in the destination. An old store containing Yjs updates and no markers returns `[]`.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncStore.test.ts"`. Expected missing upload methods and lost subtree metadata.
- [ ] **Step 3: Implement** the interfaces in `store.ts`. Store `noteUpload:<nodeId>` → `uploadId` in the existing `META` store. Use one read/write transaction for the Yjs append and optional generation, including `mutate`. Implement compare-and-delete in a single read/write transaction. Validate ids with `ID_PATTERN` and reject malformed stored values. Keep `syncedSha256`, `diskBaseline`, `handoverBaseline` and `fileBehind` exclusively about the file.
- [ ] **Step 4: Carry** selected generations through `exportSubtree` and `importSubtree`. Clear them on `forgetNodes`, `deleteDoc` and `clear`, retain them on compaction and tree writes. Preserve quota parks through transfer writes, validation and subtree export. No scan of old update logs to infer origin.
- [ ] **Step 5: Run green:** repeat Step 2. Replace compare-and-delete with unconditional deletion temporarily. The old-ack test must fail. Restore.
- [ ] **Step 6: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/store.ts plugins/core/tests/syncStore.test.ts
  git commit -m "plugin store: persist note upload generations and attachment quota parks"
  ```

### Task 6: Track local note updates through relay acknowledgement, restart and split

**Files:**
- Modify: `plugins/core/src/sync/docs.ts` (~55–119, 157–178, 236–306, 426–468, 503–650, 795–921, 989–1024, 1182–1225, 1278–1311).
- Test: `plugins/core/tests/syncDocs.test.ts` (~43–185, 227–280, 727–790, 901–1020, 1183–1479, 1482–1739).
- Test: `plugins/core/tests/syncAdoption.test.ts` (~167–243, 541–725).

**Interfaces:**
- Consumes: Task 5's `appendUpdate`, `noteUploads`, `acknowledgeNote`, `TreeMutation.appendUpdates`.
- Produces: `DocManager.pendingNoteIds(): ReadonlySet<string>`, `DocManager.retryPendingNotes(): Promise<void>`, `DocManager.pendingAccessText(): ReadonlyMap<string, string>`.
- Preserves: `ingestDisk(nodeId: string, text?: string, baseline?: Y.Doc): Promise<void>`, `getStatusSummary(): DocumentStatusSummary`, `attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc>`, `handOver(nodeIds: readonly string[]): Promise<void>`.

- [ ] **Step 1: Write the failing tests.** Use the existing `serverWith`, `makeManager`, `putNote`, `latencySocket`, `storeWithAppend` and `waitFor` helpers. Block acknowledgement independently of IndexedDB persistence.

  - `an editor update stays pending after local persistence until the relay acknowledges it`:

    ```ts
    expect(manager.getStatusSummary().pendingUpdates).toBe(0);
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(await store.noteUploads()).toHaveLength(1);
    // Release the relay's acknowledgement.
    await waitFor(() => !manager.pendingNoteIds().has(NOTE_ID), 'ack did not settle');
    expect(await store.noteUploads()).toEqual([]);
    ```

  - `a received-only update never becomes pending`. Apply another client's edit, await persistence and write-back. Expect `(await store.updates(NOTE_ID)).length > 0`, `await store.noteUploads()` equal to `[]`, and no transient pending status.
  - `ack A with B waiting for append leaves B pending`. Hold B's append, release A's ack, then release B. Repeat with a retired provider and a failed acknowledgement write. Only B's successful relay acknowledgement clears B.
  - `an offline disk difference is visible before connect completes`. Change `hello` to `other` with identical size and recorded mtime. Expect pending before the pass promise resolves, then one ingestion and one acknowledgement.
  - `legacy logs are quiet unless disk differs from the synced baseline`. Seed a remote log and an old mixed log independently. Test matching disk, changed disk, `fileBehind` containing the actual file hash and an earlier editor snapshot. Expected pending counts `0, 1, 0, 0`. A first online state-vector exchange still delivers legacy local text absent from the relay.
  - `reopening neither the note nor its editor is required for pending work to retry`. Close a disconnected editor, restart with the same store, reconnect. Expect the relay text and a cleared generation.
  - In `syncAdoption.test.ts`, `an unacknowledged editor update follows the split without counting the stale file twice`. Use `f.split()` and the existing typing-before-save fixture.

    ```ts
    expect(await source.noteUploads()).toEqual([]);
    expect(await nested.noteUploads()).toHaveLength(1);
    expect(f.engine.runtime(N)!.ydoc(NOTE)!.getText('content').toString()).toBe('base typed');
    ```

    After acknowledgement expect zero pending and exactly one `typed` at the relay.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncDocs.test.ts tests/syncAdoption.test.ts"`. Expected no durable local/remote distinction and no pending state after persistence.
- [ ] **Step 3: Implement** in `docs.ts`. Give local `PendingUpdate`s a `newId()` at `retainUpdate`, immediately expose them in memory, and persist the id with the update in `runPersistence` before forwarding to `networkDocument`. The `REMOTE_RELAY` and `LOCAL_RELAY` paths must never generate a second local id. Set an id for a genuine local `ingestHandover` change in its existing atomic mutation. Loading a cached update, receiving one or rewriting a baseline sets none.
- [ ] **Step 4: Implement** the acknowledgement rule in `createProvider`. Keep `sessionAwareness: true`. Associate each provider generation with the last local generation actually submitted, including the durable generation sent through initial state-vector exchange. Accept `onUnsyncedChanges({ number: 0 })` only from the current provider after its exchange has begun. `onSynced` alone is insufficient. Snapshot the submitted generation at the callback, serialize the compare-and-delete, retain newer volatile or durable ids, and notify status only after the matching acknowledgement. Retry failed checkpoint writes. Ignore late callbacks after release, reset or hand-over.
- [ ] **Step 5: Implement** the disk check in `reconcileStartup` and `ingestDiskAfterStartup` before the first connect wait. Compare the actual text hash with `syncedSha256` and **every** `fileBehind` hash. A matching stale file does not clear a real pending Yjs generation. Keep the pre-ingest difference until it becomes a local generation or a verified matching baseline. Use the existing ingest and acknowledgement paths for `noteCreatedLocally`, matching saves and write-back. Preserve Y3's distinction between an editor snapshot and actual disk.
- [ ] **Step 6: Implement** `retryPendingNotes` using existing one-shot synchronization for closed notes, with one flight per id, bounded retries and normal lifecycle cancellation. Run first online reconciliation of legacy cached notes without marking them pending solely from their logs. `pendingAccessText` returns current text only for genuine local work, including failed appends. Retain `pendingUpdates` as the persistence diagnostic.
- [ ] **Step 7: Run green:** repeat Step 2. Mutate the remote append to assign an upload id, then separately clear on `onSynced`. Confirm the corresponding tests fail and restore both mutations.
- [ ] **Step 8: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/docs.ts plugins/core/tests/syncDocs.test.ts plugins/core/tests/syncAdoption.test.ts
  git commit -m "plugin: track local note changes until their relay acknowledgement"
  ```

### Task 7: Derive one status and one discard contribution per file

**Files:**
- Create: `plugins/core/src/sync/uploadStatus.ts`.
- Create: `plugins/core/tests/syncUploadStatus.test.ts`.
- Modify: `plugins/core/src/sync/files.ts` (~50–100, 852–975, 1239–1285, 1795–1850, 1993–2050).
- Modify: `plugins/core/src/sync/tree.ts` (~540–590, 728–810, 923–980, 1749–1815).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~39–75, 467–530, 1190–1310, 1867–1950).
- Modify: `plugins/core/src/sync/engine.ts` (~1037–1050, 1211–1218, 1946–1969, 2012–2055).
- Test: `plugins/core/tests/syncFiles.test.ts` (quota, reconciliation, restart and acknowledgement cases).
- Test: `plugins/core/tests/syncEngine.test.ts` (~87–168, 1101–1149, 1328–1385, 3360 onward).

**Interfaces:**
- Consumes: Task 6's note ids, `LocalStore.nodes()`, `queued()`, `pendingHooks()`, `fileStates()`, `transfers()`, `unsyncable()` and `FileManager`'s `FilesStatus`.
- Produces: `UploadEntry = { key: string; nodeId: string | null; path: string; state: 'pending' | 'uploading' | 'quota' | 'too-large' | 'refused'; kind: 'note' | 'file' | 'folder' }`.
- Produces: `UploadSnapshot = { entries: UploadEntry[]; notUploaded: number; progressing: number; blocked: number; discardCount: number }`.
- Produces: `collectUploads(input: UploadInventory): Promise<UploadSnapshot>` in `uploadStatus.ts`, with `UploadInventory = { store: LocalStore; adapter: VaultAdapter; pendingNotes: ReadonlySet<string>; files: FilesStatus; changes: readonly LocalChange[]; owns: (path: string) => boolean }`.
- Produces: `RootRuntime.uploadSnapshot(): Promise<UploadSnapshot>`, `SyncStatus.notUploaded: number`, `FileSyncBadge` extended with `'not-uploaded'`. `badgeFor(path: string): FileSyncBadgeState | null` keeps its signature.

- [ ] **Step 1: Write the failing tests.** Use real fake-indexeddb stores and `MemoryVault` in the new suite.

  - `one id with an edit, rename, move and upload counts once`. Queue several operations for the same file, a second file delete with `originPath`, one too-large file, one quota park, one active upload and one pending note. Include a folder operation with an affected child. Assert the exact unique file identities and counts.

    ```ts
    expect(snapshot.entries.filter((e) => e.nodeId === renamedId)).toHaveLength(1);
    expect(snapshot.entries.find((e) => e.nodeId === renamedId)?.path).toBe('New.md');
    expect(snapshot.notUploaded).toBe(3);
    expect(snapshot.progressing).toBe(4);
    expect(snapshot.blocked).toBe(2);
    expect(snapshot.discardCount).toBe(6);
    ```

    Here the three pending files are the renamed note, the other note and the queued delete. Folder operations cover their affected files. A folder-only pending operation still blocks Leave until acknowledged without inventing a file badge or a discarded file.

  - `a changed mtime, a downloaded file before its receipt, remote Yjs logs and incoming placeholders contribute zero`.

    ```ts
    expect(snapshot.entries).toEqual([]);
    expect(snapshot.discardCount).toBe(0);
    ```

  - `a real disk edit, a queued create without a node yet and failed local persistence count once each`. Include a `fileBehind` match, an unindexed dot-file and a live mount underneath. Neither the stale file, dot-file nor mount contributes a false edit.
  - `quota survives restart and clears when the upload succeeds`. Assert the persisted transfer flag, fresh manager's `quotaBlocked`, and its removal on successful retry or cancellation.
  - `one badge wins and restarts preserve its meaning`. For pending notes and queued attachments expect `{ badge: 'not-uploaded', detail: 'Not uploaded' }`. Check existing transfer percentages, incoming, quota, too-large, not-synced, error and placeholder states and `null` after acknowledgement.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncUploadStatus.test.ts tests/syncFiles.test.ts tests/syncEngine.test.ts"`. Expected missing collector and badge, and a lost quota park.
- [ ] **Step 3: Implement** `collectUploads` in `uploadStatus.ts`. Build one entry per node id, falling back to the folded physical path for an unadmitted local create. Resolve queued operations using `node_id`, `originPath`, current node and parent chain. Fold repeated changes and hooks into the latest placement path. Include queued creates, moves, renames and deletes, active uploads, durable parks, too-large work and real pending notes. For a queued folder operation enumerate its affected files once and keep an independent operation barrier for Leave. Exclude received-only and download hooks, acknowledged transfers, placeholders, purely local reservations and other runtimes' mounts. A remote document cache alone supplies no evidence.
- [ ] **Step 4: Implement** content comparisons using the existing `sha256Bytes`, known node content hash and `FileState` receipt. A disk file identical to the announced server content is received even if its durable receipt is interrupted. Compare bytes for ambiguous differences using `ByteBudget`, including same-size changes. Preserve too-large classification without loading an oversized file into memory. Refresh on relevant events and transitions, avoiding a full-vault hash scan per render.
- [ ] **Step 5: Persist** `quotaBlocked` in `parkQuota`, reconstruct it on `FileManager` load and clear it in `unpark`, commit and cancellation paths. Retain existing automatic retry/backoff and its 15-minute quota retry. Classify uncommitted upload intent separately from a live upload. Exclude committed `acknowledgedSeq` work awaiting local bookkeeping.
- [ ] **Step 6: Wire** the snapshot into `RootRuntime.refreshStatus`, `getStatus`, `setStatus` comparison, `badgeFor` and the engine's translation, aggregation and empty status. Keep errors and existing specific progress/blocked badges, then pending, then clean `null`. Use the owner's definition of `notUploaded` for pending files only, `progressing` for pending plus uploading, `blocked` for refused/quota/too-large, and `discardCount` for the unique union. Count only the owning runtime's files. Retain deleted-file entries in the count even without a visible row.
- [ ] **Step 7: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Mutate content comparison to mtime-only and count each queue row separately. Both regressions must be detected. Restore.
- [ ] **Step 8: Commit (controller):**

  ```sh
  chmod a+r plugins/core/src/sync/uploadStatus.ts plugins/core/tests/syncUploadStatus.test.ts
  git add plugins/core/src/sync/uploadStatus.ts plugins/core/src/sync/files.ts plugins/core/src/sync/tree.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/engine.ts plugins/core/tests/syncUploadStatus.test.ts plugins/core/tests/syncFiles.test.ts plugins/core/tests/syncEngine.test.ts
  git commit -m "plugin: derive file badges, pending counts and discard counts from the same work"
  ```

### Task 8: Show pending badges in place and the root count in the panel

**Files:**
- Modify: `plugins/core/src/ui/explorer.ts` (~344–424, 577–605).
- Modify: `plugins/core/src/ui/noteHeader.ts` (~1–25, 104–190, 231–290, 319–340).
- Modify: `plugins/core/src/ui/uiState.ts` (~38–46, 232–275).
- Modify: `plugins/core/src/ui/AkashicPanel.ts` (~356–393, 442–491).
- Modify: `plugins/core/src/main.ts` (~2484, status construction).
- Test: `plugins/core/tests/explorer.test.ts` (~87–101, 214–290).
- Test: `plugins/core/tests/noteHeader.test.ts` (~58–225).
- Test: `plugins/core/tests/akashicPanel.test.ts` (~1282–1350, 1510 onward).
- Test: `plugins/core/tests/main.test.ts` (status fixtures).
- Test: `plugins/core/tests/stubs/obsidian.ts` (~41–51, 687–730).

**Interfaces:**
- Consumes: Task 7's `SyncEngine.badgeFor(path: string): FileSyncBadgeState | null` and `EngineStatus.roots`.
- Produces: `RootView.notUploaded: number`, `badgeView(path: string, root: RootView): BadgeView | null`.
- Produces: `syncBadgeView(state: FileSyncBadgeState): BadgeView` with Lucide `cloud-upload` and label `Not uploaded`.

- [ ] **Step 1: Write the failing tests.** Add `a pending note or attachment has one upload badge and acknowledgement removes it` to both explorer and header suites. Exercise ordinary Markdown, file-root Markdown and attachment paths, desktop and mobile header actions.

  ```ts
  expect(badge.getAttribute('aria-label')).toBe('Not uploaded');
  expect(badge.querySelector('[data-icon="cloud-upload"]')).not.toBeNull();
  expect(row.querySelectorAll('.akashic-explorer-badge')).toHaveLength(1);
  // Clear the engine badge and refresh the same recycled row.
  expect(row.querySelector('[aria-label="Synced"]')).toBeNull();
  expect(row.querySelector('[aria-label="Not uploaded"]')).toBeNull();
  ```

  Update the existing header test that expects `Synced`. Keep the people, Share, viewer and panel actions. Add `the panel shows only the positive root count, never a file list`.

  ```ts
  expect(panel.textContent).toContain('3 not uploaded');
  expect(panel.textContent).not.toContain('0 not uploaded');
  expect(panel.textContent).not.toContain('Private pending note.md');
  ```

  Check removal at zero, switching roots, different counts in two roots, no folder aggregate, progress badges and preserved placeholder download actions.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/explorer.test.ts tests/noteHeader.test.ts tests/akashicPanel.test.ts tests/main.test.ts"`. Expected default `Synced`, no upload icon and no root count.
- [ ] **Step 3: Implement** `badgeView` and `renderBadge` in `explorer.ts`. Remove stale injected DOM when the result is `null`. Remove the unconditional checkmark and the root's connection-state fallback as a per-file status. Keep the existing presence, view-only, people and local indicators. Add `cloud-upload` in `syncBadgeView`.
- [ ] **Step 4: Implement** the same `Not uploaded` state in `noteHeader.ts`, including `stateIconName`, mobile `addAction` and cleanup. Use the public `FileView` surface for attachment views that expose a file and header, retaining Markdown-specific editor behavior. Extend the Obsidian stub accordingly. A clean file has no sync badge. Keep unrelated header actions usable when the state action disappears.
- [ ] **Step 5: Project** the count in `uiState.ts`'s `rootView`. Render `${root.notUploaded} not uploaded` at that root's status in the panel, including the active root when no transfer is currently running. Show nothing at zero. No file list or explanatory line. Update status fixtures and `main.ts`'s empty status.
- [ ] **Step 6: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Verify 0 Obsidian lint errors and bundle ≤ 800,000 B.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/ui/explorer.ts plugins/core/src/ui/noteHeader.ts plugins/core/src/ui/uiState.ts plugins/core/src/ui/AkashicPanel.ts plugins/core/src/main.ts plugins/core/tests/explorer.test.ts plugins/core/tests/noteHeader.test.ts plugins/core/tests/akashicPanel.test.ts plugins/core/tests/main.test.ts plugins/core/tests/stubs/obsidian.ts
  git commit -m "plugin UI: show Not uploaded on files and a pending count per root"
  ```

### Task 9: Add permanent deletion of one verified file or empty folder

**Files:**
- Modify: `plugins/core/src/sync/adapter.ts` (~1–47).
- Modify: `plugins/core/src/sync/obsidianAdapter.ts` (~15–75, 142–203, 225–260).
- Modify: `plugins/core/src/sync/placedAdapter.ts` (~40–75, 102–151).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~1979–2010, `RoutedRootAdapter`).
- Modify: `plugins/core/src/sync/roleGate.ts` (~80–163, adapter receipts).
- Modify: `plugins/core/src/sync/changeRouter.ts` (~14–34).
- Test: `plugins/core/tests/memoryVault.ts` (~1–55, delete and directory methods).
- Test: `plugins/core/tests/obsidianAdapter.test.ts` (directory and deletion cases).
- Test: `plugins/core/tests/syncPlacements.test.ts` (placed adapter cases).
- Test: `plugins/core/tests/syncChangeRouter.test.ts` (plugin delete receipts).

**Interfaces:**
- Consumes: `VaultAdapter.pathExists(path: string): Promise<boolean>`, `listPath(path: string): Promise<LocalDirectoryListing>`, `PluginDeleteReceipts.perform(path: string, action: () => Promise<void>): Promise<void>`.
- Produces: `VaultAdapter.removePermanent(path: string, kind: 'file' | 'folder'): Promise<void>`.
- Preserves: `deleteFile(path: string): Promise<void>` for plugin-created empty placeholders and `trash(path: string): Promise<void>` for owner content.

- [ ] **Step 1: Write the failing tests.** Add `permanent deletion removes indexed and hidden files and only an empty exact directory`, `a changed kind or new occupant prevents directory removal`, `a permanent plugin delete is consumed before top-deletion routing` and `a placed delete cannot cross its mount or placement`.

  ```ts
  await adapter.removePermanent('Shared/.hidden', 'file');
  expect(raw.remove).toHaveBeenCalledWith('Shared/.hidden');
  await adapter.removePermanent('Shared', 'folder');
  expect(vault.trash).not.toHaveBeenCalled();
  await expect(adapter.removePermanent('', 'folder')).rejects.toThrow();
  await expect(adapter.removePermanent('../Other', 'file')).rejects.toThrow();
  ```

  Include absent-path idempotence, `.trash`, config directory, siblings `A`/`AB`, a hidden child, a directory reoccupied after listing, a failed deletion and a second genuine user delete. `MemoryVault` must preserve unindexed files in its raw listing until explicitly removed.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/obsidianAdapter.test.ts tests/syncPlacements.test.ts tests/syncChangeRouter.test.ts"`. Expected missing method and receipt behavior.
- [ ] **Step 3: Implement** `removePermanent` in `ObsidianVaultAdapter`. Use public `Vault.delete` for indexed entries, the existing bound-method pattern, and `DataAdapter.remove` or non-recursive `rmdir(path, false)` for unindexed entries. Require an exact, nonempty, vault-relative path, no traversal or ambiguous separators, correct kind and a fresh physical empty listing before directory deletion. For hidden names that cannot be sync names, accept only exact direct children returned by the raw listing. Never issue a recursive directory deletion. Treat proven absence as success. Propagate other errors.
- [ ] **Step 4: Delegate** through `RoutedRootAdapter`, `PlacedRootAdapter` and `RoleGate` with their existing receipt handling. Retain mount protection and physical emptiness checks. A hidden entry that emits no Obsidian event must not leave a receipt capable of swallowing a later user delete. Record distinct `removePermanent` calls in `MemoryVault`. Keep the host's raw adapter separate for deleting a placement top.
- [ ] **Step 5: Run green:** repeat Step 2. Mutate the folder operation to ignore a hidden child in the memory fixture. The reoccupied/hidden-folder tests must fail. Restore.
- [ ] **Step 6: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/adapter.ts plugins/core/src/sync/obsidianAdapter.ts plugins/core/src/sync/placedAdapter.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/roleGate.ts plugins/core/src/sync/changeRouter.ts plugins/core/tests/memoryVault.ts plugins/core/tests/obsidianAdapter.test.ts plugins/core/tests/syncPlacements.test.ts plugins/core/tests/syncChangeRouter.test.ts
  git commit -m "plugin vault: permanently remove verified files and empty folders with delete receipts"
  ```

### Task 10: Journal cleanup and remember which placement parents the plugin created

**Files:**
- Modify: `plugins/core/src/sync/registry.ts` (~8–65, 93–140, 167–276, 478–560, 596–658, root validation).
- Modify: `plugins/core/src/sync/engine.ts` (~320–390, 674–700, 837–858, 898–1028, 1337–1390, 1499–1521).
- Modify: `plugins/core/src/sync/accountSync.ts` (~155–268).
- Test: `plugins/core/tests/syncRegistry.test.ts` (~135–151, scoped registry and rebase cases).
- Test: `plugins/core/tests/syncAccountSync.test.ts` (~328 onward, registry fixture).
- Test: `plugins/core/tests/syncRootActions.test.ts` (~1282 onward, registry fixture).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~1598–1730, 2600–2748, 3220–3280).

**Interfaces:**
- Extends: `RootRecord.leadRootId?: string | null`, sourced from `RootInfo.leadRootId`.
- Produces: `CleanupReason = 'removed' | 'left' | 'stop' | 'remote-delete' | 'owner-trash'`.
- Produces: `SurvivorMove = { rootId: string; from: string; to: string }`.
- Produces: `CleanupIntent = { id: string; reason: CleanupReason; leadRootId: string; roots: RootRecord[]; count: number; moves: SurvivorMove[]; cleared: string[]; noticeClaimed: boolean }`.
- Produces: `Registry.pendingCleanups(): Promise<CleanupIntent[]>`, `putCleanup(intent: CleanupIntent): Promise<void>`, `completeCleanup(id: string): Promise<void>`, `claimCleanupNotice(id: string): Promise<boolean>`.
- Produces: `Registry.createdFolders(): Promise<string[]>`, `setCreatedFolder(path: string, created: boolean): Promise<void>`, `deleteRoot(rootId: string, options?: { placementGone?: boolean }): Promise<void>`.
- Produces: `SyncEngine.ensurePlacementParents(path: string, includeTop: boolean): Promise<void>`.

- [ ] **Step 1: Write the failing tests.** Add `cleanup survives root deletion, store deletion and registry reopen`, `a notice claim commits once across competing recoveries`, `only verified removal drops a placement reservation`, and `plugin-made parents follow moves and disappear on user replacement`.

  ```ts
  await registry.putCleanup(intent);
  await registry.deleteRoot(rootId, { placementGone: true });
  expect(await reopened.pendingCleanups()).toEqual([intent]);
  expect(await reopened.localPaths()).not.toContain(intent.roots[0]!.path);
  expect(await Promise.all([
    reopened.claimCleanupNotice(intent.id), reopened.claimCleanupNotice(intent.id),
  ])).toEqual([true, false]);
  ```

  Also assert default `deleteRoot` still reserves the path across account scopes. A user-created `Shared with me` and a pre-existing group folder must never enter `createdFolders`. With two auto-placed roots sharing an exclusively created parent, expect exactly one durable parent entry. Carry `leadRootId` through mount, account update and restart.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncRegistry.test.ts tests/syncAccountSync.test.ts tests/syncRootActions.test.ts tests/syncMultiRootEngine.test.ts"`. Expected missing journal/parent methods and an unconditional reservation.
- [ ] **Step 3: Implement** the registry methods in the existing `META` stores. Cleanup intents are account-scoped and retain the original placement identity, owner, item and notice reason after local stores disappear. Created-folder provenance is vault-scoped, serialized with boundary writes. Make claims a single read/modify/write transaction, and remove a completed intent only after the final claim/notification decision. Reject invalid ids, negative or non-integer counts, malformed paths and inconsistent move records.
- [ ] **Step 4: Implement** `ensurePlacementParents` in `engine.ts`. Walk prefixes from the vault outward and use `createFolderExclusive` for each missing prefix **before** a placement write can cause implicit parent creation. Record only a returned `true`. Cover first placement, group placement, deferred restore and survivor moves. Keep pre-existing paths unowned even on a create race. Rebase provenance with engine-controlled renames. Invalidate it on user removal/replacement or an ambiguous interrupted move.
- [ ] **Step 5: Preserve** `leadRootId` in `createRootRecord`, `mountRootNow`, `updateAccountPlacement` and account refresh. Keep old records valid. Extend `deleteRootNow` in both the scoped and unscoped branches to skip creating a new reservation when the placement has been verified absent. Preserve explicit local/include reservations and all existing stop/rollback behavior by default.
- [ ] **Step 6: Run green:** repeat Step 2. Mutate parent tracking to mark a pre-existing folder as created. Its ownership test must fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/registry.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/accountSync.ts plugins/core/tests/syncRegistry.test.ts plugins/core/tests/syncAccountSync.test.ts plugins/core/tests/syncRootActions.test.ts plugins/core/tests/syncMultiRootEngine.test.ts
  git commit -m "plugin registry: journal access cleanup and track exclusively created placement parents"
  ```

### Task 11: Relocate survivors and sweep only the verified lost placement

**Files:**
- Create: `plugins/core/src/sync/accessCleanup.ts`.
- Create: `plugins/core/tests/syncAccessCleanup.test.ts`.
- Modify: `plugins/core/src/sync/engine.ts` (~436–506, 859–990, 1351–1370, 2083 onward).
- Modify: `plugins/core/src/sync/adoption.ts` (~7–75).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~513–685, 1139–1212, 1598–1730, 1786–1883, 3079–3280).
- Test: `plugins/core/tests/syncAdoption.test.ts` (~167–243, 541–725).

**Interfaces:**
- Consumes: Tasks 9–10's raw adapter and registry, `selectPlacement(engine: Pick<AccountSyncEngine, 'placementAvailable'>, preferred: string, fallback: string, rootId?: string, check?: () => void): Promise<string>`, `adoptSubtree(adoption: Adoption, host: AdoptionHost): Promise<void>`.
- Produces: `containedRoots(lost: RootRecord, records: readonly RootRecord[]): RootRecord[]`.
- Produces: `sweepPlacement(input: SweepInput): Promise<{ gone: boolean; protectedPaths: string[] }>`, with `SweepInput = { adapter: VaultAdapter; record: RootRecord; current: () => Promise<RootRecord | null>; protectedPaths: readonly string[]; tracked: readonly LocalNode[]; createdFolders: readonly string[]; receipts: PluginDeleteReceipts; hostError: (error: unknown) => void }`.
- Produces: `prunePlacementParents(adapter: VaultAdapter, registry: Registry, path: string, protectedPaths: readonly string[], receipts: PluginDeleteReceipts): Promise<void>`.
- Produces: `SyncEngine.relocateSurvivors(intent: CleanupIntent, visible: ReadonlyMap<string, RootInfo>): Promise<string[]>` returning still-protected physical paths.

- [ ] **Step 1: Write the failing tests.** Build a raw `MemoryVault` with `A/Note.md`, `A/Extra.bin`, `A/.hidden`, an unindexed subdirectory, `A/Keep/Own.md`, sibling `AB/Other.md` and a `.trash` sentinel. Test `permanent sweep includes the omitted placement top and every physical occupant`.

  ```ts
  expect(await vault.pathExists('A')).toBe(false);
  expect(await vault.readText('AB/Other.md')).toBe('other');
  expect(vault.calls.filter((c) => c.method === 'trash')).toEqual([]);
  expect(vault.calls.some((c) => 'path' in c && c.path.startsWith('.trash'))).toBe(false);
  ```

  Inspect the sentinel separately after capturing the plugin calls. Also cover one-file roots, existing group folders, hidden occupants that keep a parent nonempty, and a second run after a partial delete.

  - `unverified, moved or vault-top placement restricts removal to provable tracked entries`. Test a missing record, different `storeName`, different path, `''`, a pending placement, and a path changing while enumeration waits. Expect an id-only host error, outside paths untouched and no raw subtree sweep.
  - `a failed separately held survivor move protects its whole path and ancestors`. Include a mounted survivor and an independently placed owned root reachable only by containment. Fail the second rename. Expect its complete original bytes, no deletion of `A/Keep` or `A`, removal of safe siblings and an open intent. Release the failure and retry.
  - `restart after survivor rename but before placement publication completes the same move`. Assert one destination, no `(2)`, no loss of nested reservations and no deletion at either survivor location.
  - `loss during copying and copied adoption preserves the survivor's pending editor generation`. Exercise both sides of `markAdoptionCopied`, including a missing disk top.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAccessCleanup.test.ts tests/syncMultiRootEngine.test.ts tests/syncAdoption.test.ts"`. Expected missing cleanup helpers, missed independent roots and parent cleanup proceeding after a failed relocation.
- [ ] **Step 3: Implement** `containedRoots` using folded **segment** containment (`nameKey`/`pathKey` semantics). Include every held or registered root, including inactive setup/adoption records. `A` does not contain `AB`. Build the survivor set from current authenticated visibility, moving outermost surviving placements first and rebasing their descendants together. Treat ambiguous or overlapping boundaries as protected.
- [ ] **Step 4: Implement** `relocateSurvivors` from `prepareMountedLossNow` using `queuePlacement`, `withPlacementChange`, `updateRootRecord`, `rebasePaths` and the existing receipts. Choose `Shared with me/${surviving.ownerName} · ${surviving.name}` with `selectPlacement` collision handling, outside every lost subtree. Journal the chosen destination before the rename. Recovery distinguishes source-only, destination-only, both and neither. Publish the verified completed move, retry a source-only move, protect ambiguous occupancy and use `restorePending` for a genuinely missing top. Never clear a surviving store merely because adoption was interrupted.
- [ ] **Step 5: Preserve** the adoption authority rule. While `copying`, finish the stopped source's export/import and durable copied checkpoint before retiring source rows. While `copied`, use `finishCopiedAdoption`. Reuse the data portion of `adoptSubtree` with activation deferred until the new placement commits. Keep all notes, generation markers, transfers, local items and download modes. A surviving child that could not move stays protected and keeps the intent open.
- [ ] **Step 6: Implement** `sweepPlacement` and `prunePlacementParents` in `accessCleanup.ts`. Use the raw adapter, never `PlacedRootAdapter.list()` as the removal inventory.

  ```text
  Verify saved root id, store name, kind, exact path and current placement under the placement lock.
  If verification fails, report a host error and remove only independently proven tracked paths
  and empty plugin-created directories. Never expand a guessed path.
  Otherwise enumerate the exact file, or walk raw direct children of the exact folder post-order.
  Reject malformed children. Skip protected subtrees and every ancestor needed to hold one.
  Before each destructive operation recheck the placement generation and surviving boundaries.
  Remove a file or a freshly verified empty folder through the permanent-delete receipt.
  Re-list the top. Return gone only on proven absence.
  Walk parents outward while each is recorded as plugin-created, physically empty and unprotected.
  Stop at the vault top, a pre-existing directory or any remaining occupant.
  ```

  Keep a retryable error distinct from confirmed absence. Do not swallow an adapter listing failure and treat it as an empty directory.

- [ ] **Step 7: Run green:** repeat Step 2. Mutate containment back to `mount.parentRootId` only, then skip the failed-move protection separately. Both survivor regressions must fail. Restore.
- [ ] **Step 8: Commit (controller):**

  ```sh
  chmod a+r plugins/core/src/sync/accessCleanup.ts plugins/core/tests/syncAccessCleanup.test.ts
  git add plugins/core/src/sync/accessCleanup.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/adoption.ts plugins/core/tests/syncAccessCleanup.test.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/syncAdoption.test.ts
  git commit -m "plugin: relocate held survivors before sweeping a verified placement"
  ```

### Task 12: Revert viewer writes in place and reset refused work on role changes

**Files:**
- Modify: `plugins/core/src/sync/roleGate.ts` (~73–169, 224–277, 400–420, 484–495).
- Modify: `plugins/core/src/sync/docs.ts` (~255–306, 512–588, 665–760).
- Modify: `plugins/core/src/sync/files.ts` (~1043–1108, 1215–1260, 1733–1755, 1952–1985).
- Modify: `plugins/core/src/sync/tree.ts` (~547–555, 728–810, 923–938, 1472–1490, 1613–1630).
- Modify: `plugins/core/src/sync/access.ts` (~65–104).
- Modify: `plugins/core/src/sync/store.ts` (~14–40, 232–276, 664–780, 942–964).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~765–908, 999–1105, 1421–1550, 1658–1715).
- Modify: `plugins/core/src/sync/editor.ts` (~140–230, binding retirement).
- Modify: `plugins/core/src/sync/engine.ts` (~991–1028, 1542–1566).
- Test: `plugins/core/tests/syncRoleGate.test.ts` (viewer admission and receipt cases).
- Test: `plugins/core/tests/syncDocs.test.ts` (~65–185, Y3 viewer cases).
- Test: `plugins/core/tests/syncFiles.test.ts` (~403–450, viewer and conflict cases).
- Test: `plugins/core/tests/syncEngine.test.ts` (~69–252, 406–452, 501–622, 742–1070).
- Test: `plugins/core/tests/syncEditor.test.ts` (binding replacement and hand-over cases).

**Interfaces:**
- Consumes: `RoleGate.admit(change: LocalChange): Promise<'pass' | 'handled'>`, `DocManager.restoreSynced(nodeId: string): Promise<void>`, `RoleGate.restoreDeletedSubtree(node: LocalNode, mounts?: readonly LocalNode[], failed?: (error: unknown) => void): Promise<void>`, Tasks 7 and 9.
- Produces: `Binding.accessDiscardCount?: number`, `LocalStore.resetRefusedWork(binding: Binding): Promise<void>`.
- Produces: `RoleGate.refusedWrite(path: string): void`, `RootRuntime.restoreSharedState(binding: Binding, generation: number): Promise<void>`.
- Produces: `discardSuffix(count: number): string`, returning `''` or exactly ` · ${count} unsent changes discarded`.

- [ ] **Step 1: Replace the viewer and downgrade rescue assertions with failing behavioral tests.** Keep the existing delayed admissions, startup races, persistence failures and editor reconnect fixtures.

  - `viewer writes restore the shared bytes and delete new files and folders permanently`. Modify a note and a binary file, create a folder with descendants, rename, move and delete a tracked entry, then replay the plugin's events.

    ```ts
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.readBinary('scan.pdf')).toEqual(sharedBytes);
    expect(await f.vault.pathExists('private.bin')).toBe(false);
    expect(await f.vault.pathExists('New folder')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
    expect(await f.store.queued()).toEqual([]);
    ```

    Repeat at viewer startup, offline with a trusted cached note, during a racing `processText`, and with a remote create landing on a viewer-created file. The viewer attempt throttle admits one notice in 10,000 ms, then another at the next window.

  - `downgrade with two unsent files resets all refused state and announces once`. Include multiple edits and a rename of the same note, an uploading attachment, a received-only note and a suspended admission.

    ```ts
    expect(messages.slice(start)).toEqual([
      'Test vault is now view-only for you · 2 unsent changes discarded',
    ]);
    expect(await f.store.noteUploads()).toEqual([]);
    expect(await f.store.queued()).toEqual([]);
    expect(await f.store.transfers()).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    ```

    For zero use exactly `['Test vault is now view-only for you']`. For one use `['Test vault is now view-only for you · 1 unsent changes discarded']`.

  - `an interrupted downgrade retries restoration before replaying any work`. Fail snapshot persistence, then server restore, then notice claim separately. Restart. Expect the original count, one claim and no uploaded refused text.
  - `a viewer-era difference never publishes after an upgrade`. Cover live, stopped, pending binding and an interrupted admission. Rebind an editor holding stale text and invoke undo. Neither relay, disk nor reopened editor may contain that text. No upgrade rescue notice.
  - `an offline editor that missed both role changes uploads when the server admits it`. Preserve the approved no-role-history rule.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncRoleGate.test.ts tests/syncDocs.test.ts tests/syncFiles.test.ts tests/syncEngine.test.ts tests/syncEditor.test.ts"`. Expected rescue files, old notice copy and viewer-era differences surviving.
- [ ] **Step 3: Implement** viewer admission in `roleGate.ts`. Keep the receipt machinery, undo rename/move/delete, restore indexed descendants through `tree.restore` and permanently remove new viewer files/folders within the verified boundary. Protect mounts and local-only paths. Replace preservation of an occupied source with restoration of the authoritative entry. `refusedWrite` uses the existing `NOTICE_WINDOW_MS = 10_000` and the view-only portion of the existing notice, with no rescue location or extra explanation. Suppress attempt notices during an access transition.
- [ ] **Step 4: Implement** viewer-specific restoration in `docs.ts`, `files.ts` and `tree.ts`. Remove `preserveViewerText` and the rescue/write-back loop. Viewer `processText` replaces with trusted shared text without applying the rejected current text to Yjs. Use existing file download/reconciliation paths for attachments. When no trusted bytes are cached, remove the refused replacement and retain a retryable restore obligation. Never split a viewer change into another file. Preserve ordinary writable conflict handling and `refusedDelete`'s mounted-sharing rule.
- [ ] **Step 5: Implement** the role-transition branch in `changeAccess`, `settleAccess`, `startNow` and `AccessMonitor.read`. Freeze first and drain old admissions, document persistence, files and thumbnails. Calculate Task 7's count once, including volatile pending edits. Persist the role, reset obligation and count before clearing refused data. `resetRefusedWork` removes pending mutations, stale deferred work, local hooks, rejected Yjs state and upload markers, stale hand-over baselines, transfer and thumbnail state and interrupted journals that could republish a write. Retain the metadata needed to identify rejected creates, renamed paths, trusted remote identities, local exclusions and mount boundaries until they have been reconciled.
- [ ] **Step 6: Implement** `restoreSharedState` using an authoritative tree relist and freshly seeded server documents/downloads with local ingestion disabled. Undo refused renames, restore missing entries and remove rejected creates before making the runtime writable. An upgrade from a known viewer runs this same read-first reconciliation. Honor a legacy `upgradeReset` as a pending reconciliation, then retire it. Do not overwrite a saved previous role in `bindingFor` before deciding whether reset is required. In `editor.ts` invalidate the old binding and its undo history and align the replacement without ingesting the rejected snapshot.
- [ ] **Step 7: Implement** `discardSuffix` in `uploadStatus.ts` and `announceAccessChange` in `rootRuntime.ts`. Claim the downgrade notice durably, preserve its count through retries and clear the reset only after successful restoration. The copy is exactly `${binding.vaultName} is now view-only for you${discardSuffix(count)}`. An upgrade emits no replacement preservation notice. Leave removal cleanup on its existing branch until Task 14.
- [ ] **Step 8: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Temporarily allow ordinary editor-snapshot ingestion during upgrade. The viewer-era publication test must fail. Restore.
- [ ] **Step 9: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/roleGate.ts plugins/core/src/sync/docs.ts plugins/core/src/sync/files.ts plugins/core/src/sync/tree.ts plugins/core/src/sync/access.ts plugins/core/src/sync/store.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/editor.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/uploadStatus.ts plugins/core/tests/syncRoleGate.test.ts plugins/core/tests/syncDocs.test.ts plugins/core/tests/syncFiles.test.ts plugins/core/tests/syncEngine.test.ts plugins/core/tests/syncEditor.test.ts
  git commit -m "plugin: revert viewer writes and discard refused work on role transitions"
  ```

### Task 13: Require fresh authenticated access before reconnecting producers

**Files:**
- Modify: `plugins/core/src/sync/access.ts` (~1–116).
- Modify: `plugins/core/src/sync/api.ts` (~117–132, 249–357, 416–430, 468–571).
- Modify: `plugins/core/src/sync/docs.ts` (~363–421, 989–1130).
- Modify: `plugins/core/src/sync/feed.ts` (~343–442).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~349–425, 999–1110, 1240–1310, 1752–1770, 1832–1867).
- Modify: `plugins/core/src/sync/engine.ts` (~1164–1195, 1390–1428, 1601–1630).
- Modify: `plugins/core/src/sync/tree.ts` (~728–810, 2043 onward).
- Modify: `plugins/core/src/sync/files.ts` (~1239–1285, 1795–1850, 1993–2050).
- Test: `plugins/core/tests/syncAccess.test.ts`, `plugins/core/tests/syncApi.test.ts`, `plugins/core/tests/syncFeed.test.ts` (existing refresh, retry and kick suites).
- Test: `plugins/core/tests/syncDocs.test.ts` (~65–88, 227–280).
- Test: `plugins/core/tests/syncEngine.test.ts` (~49–87, 348–501, 730–774).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~1139–1212).

**Interfaces:**
- Consumes: `AccessMonitor.check(reason: AccessReason): Promise<AccessResult>`, `SyncApi.listRoots(): Promise<RootInfo[]>`, `ShareGuard.verify(): Promise<void>`, `ShareGuard.check(): void`.
- Produces: `AccessMonitor.invalidate(): void`, `AccessMonitor.confirmWrites(): Promise<void>`, `AccessMonitor.writeGuard(): ShareGuard`.
- Extends: `AccessReason` with `'reconnect'`. Add trailing `guard?: ShareGuard` to `SyncApi.applyOps`, `issuePasses`, `startUpload`, `putPiece`, `commitUpload`, `cancelUpload`, `cancelUploadIntent`, `putContentThumbnail`, `putVersionThumbnail`. Return types and wire bodies stay unchanged.

- [ ] **Step 1: Write the failing tests.** Add `no shared producer sends before fresh listing on startup, resume or ordinary socket reconnect`. Block `listRoots` and exercise cached passes, notes with durable local updates, a queued tree create, an attachment retry and a thumbnail.

  ```ts
  expect(api.applyOps).not.toHaveBeenCalled();
  expect(api.startUpload).not.toHaveBeenCalled();
  expect(api.putPiece).not.toHaveBeenCalled();
  expect(api.commitUpload).not.toHaveBeenCalled();
  expect(api.putContentThumbnail).not.toHaveBeenCalled();
  expect(relayText).toBe('hello');
  ```

  Resolve the listing first as absent and then, in separate runs, as viewer and editor. Absence takes the confirmed loss path. Viewer restores. Editor uploads once.

  - `a token refresh cannot release a retired generation's request`. Pause after request creation and during the 401 retry, invalidate, then resolve credentials. Assert zero retired transport mutations.
  - `reconnecting a shared socket cannot replay its old provider queue`. Delay a frame, drop the physical socket and reconnect after revocation. Assert no rejected text on the relay. A single root kick keeps the unrelated connected owner's session usable.
  - `offline, expired session, 429, quota and 5xx never confirm loss`. Expect the binding, pending generation, files and retries retained. A 4401 follows the sign-out path. A 4403 or concealed write refusal obtains a fresh authenticated listing. Preserve the unchanged-access behavior for moved nodes, `nested_root`, collisions and ordinary `not_found`.
  - `a kick arriving during a stale successful listing queues a fresh read`. The first response cannot release the new epoch.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAccess.test.ts tests/syncApi.test.ts tests/syncFeed.test.ts tests/syncDocs.test.ts tests/syncEngine.test.ts tests/syncMultiRootEngine.test.ts"`. Expected at least one write or provider reconnect before the listing resolves.
- [ ] **Step 3: Implement** a per-runtime epoch in `AccessMonitor`. Start shared roots unconfirmed. Invalidate synchronously on offline/socket loss, resume, kick, permission refusal and lifecycle retirement. Single-flight a fresh authenticated listing per epoch. Existing special ordering for queued kick and Leave checks stays intact. Only a successful current response can admit writes. A changed role starts Task 12's transition. A missing root freezes producers before loss cleanup. A rejected listing leaves the epoch closed and schedules retry without deleting user work.
- [ ] **Step 4: Guard** all write-producing API wrappers in `rootRuntime.ts`. Reuse the local `ShareGuard` hook in `api.ts` after each token wait and immediately before transport, including the second request after 401. Gate automatic tree flush, upload start/pieces/commit, thumbnail posting, cached and renewed passes, deferred work and retry timers. Read-only requests needed for restoration remain possible. Recheck a confirmed access refusal before choosing reset or loss. Keep transient failures in their existing pending/parked queues.
- [ ] **Step 5: Gate** provider creation and replacement in `docs.ts`. On actual physical disconnect, retire the old shared websocket and attached providers through the engine's socket owner so an automatic transport reconnect cannot replay queued frames. Rebuild providers from their local documents after confirmation, preserving the one shared socket and provider-specific `sessionAwareness`. A per-root kick retires only that root's producers. Discard stale pass-cache entries. Restart one-shot notes and attachment retries after an admitted listing. Do not wait for `settleAccess` from the producer being drained.
- [ ] **Step 6: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Temporarily remove the post-token check and then allow old socket replay separately. Confirm both delayed tests fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/access.ts plugins/core/src/sync/api.ts plugins/core/src/sync/docs.ts plugins/core/src/sync/feed.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/tree.ts plugins/core/src/sync/files.ts plugins/core/tests/syncAccess.test.ts plugins/core/tests/syncApi.test.ts plugins/core/tests/syncFeed.test.ts plugins/core/tests/syncDocs.test.ts plugins/core/tests/syncEngine.test.ts plugins/core/tests/syncMultiRootEngine.test.ts
  git commit -m "plugin: confirm shared access before reconnecting note and file producers"
  ```

### Task 14: Run confirmed loss as a resumable host cleanup with one notice

**Files:**
- Modify: `plugins/core/src/sync/access.ts` (~65–116).
- Modify: `plugins/core/src/sync/accountSync.ts` (~155–240).
- Modify: `plugins/core/src/sync/engine.ts` (~80–98, 169–255, 436–506, 567–620, 1164–1204, 1390–1521, 1634–1701).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~80–115, 412–430, 758–985, 999–1105, 1658–1715).
- Modify: `plugins/core/src/sync/accessCleanup.ts` (Task 11).
- Modify: `plugins/core/src/sync/registry.ts` (Task 10's cleanup metadata).
- Modify: `plugins/core/src/main.ts` (~1825–1845, access-loss callback).
- Test: `plugins/core/tests/syncEngine.test.ts` (~253–369, 623–774, 3360 onward).
- Test: `plugins/core/tests/syncAccountSync.test.ts` (removal and snapshot reconciliation).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~513–685, 1139–1212, 1598–1730, 1786–1883, 2600–2748, 2998–3078).
- Test: `plugins/core/tests/syncAccessCleanup.test.ts` (recovery and claims).

**Interfaces:**
- Consumes: Tasks 7, 10–13, `RootRuntime.stopComponents(): Promise<void>`, `drainRetiredFiles(check?: () => void): Promise<void>`, `SyncEngine.deleteRootStorage(record: RootRecord): Promise<void>`.
- Produces: `RootRuntime.freezeForCleanup(): Promise<UploadSnapshot>`, `SyncEngine.cleanupRoot(rootId: string, reason: CleanupReason): Promise<void>`, `SyncEngine.resumeCleanups(): Promise<void>`.
- Produces: `RootRuntimeDeps.onConfirmedLoss?: (reason: 'removed' | 'left') => void`, `SyncEngineDeps.onAccessLost?: () => void`.
- Preserves: `SyncEngine.stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void>`, `SyncEngine.accessSettled: Promise<void>`.

- [ ] **Step 1: Write the failing tests.** Replace the loss-preservation cases with `received-only removal clears the complete placement and reports zero`, `removal reports the unique frozen file count`, `an approaching disk save cannot become a second discarded edit` and `revocation while append retries counts the editor once`.

  ```ts
  expect(await vault.pathExists(placement)).toBe(false);
  expect(await vault.pathExists('Shared with me')).toBe(false);
  expect(await vault.pathExists('Unsynced changes')).toBe(false);
  expect(vault.calls.filter((c) => c.method === 'trash')).toEqual([]);
  expect(await registry.roots()).toEqual([]);
  expect(await registry.pendingCleanups()).toEqual([]);
  expect(messages.slice(start)).toEqual(['Alex stopped sharing Test vault with you']);
  ```

  With three unadmitted local files in a verified placed root expect exactly `['Alex stopped sharing Test vault with you · 3 unsent changes discarded']`. With a received log, matching attachment bytes and stale disk expect no suffix. For a migrated vault-top binding assert only independently tracked entries are removed and the fallback host error is recorded.

  - `companion-first, child-first and simultaneous kick/feed loss announce the lead once`. Reverse event order and hold each listing. Expect one combined count across the lost note and images, no companion notice, no surviving-root contribution and no damage to another active root.
  - `a mounted subtree removed while its parent is visible raises no sharing notice`.
  - `a stale account removal cannot delete a regranted placement`. Confirm the fresh authenticated list, role update and re-bound root remain intact.
  - `cleanup restarts after every durable boundary`. Stop after intent write, survivor rename, individual file deletion, parent prune, store clear, root deletion and notice claim. Reopen with only the registry and stores. Expect exactly one completed cleanup, no second notice and no work replayed.
  - `storage failure before intent persistence prevents all destructive operations`. A failed notice-claim write leaves retryable state. A legacy `accessLossNotified: true` is honored.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncEngine.test.ts tests/syncAccountSync.test.ts tests/syncMultiRootEngine.test.ts tests/syncAccessCleanup.test.ts"`. Expected rescue copies, trash calls, an omitted placement top and premature claims.
- [ ] **Step 3: Implement** the loss hand-off in `AccessMonitor`, `changeAccess`, `settleAccess` and `createHeld`. A confirmed loss synchronously closes producer admission. Schedule the host cleanup outside the triggering lifecycle and transfer queues. `freezeForCleanup` retires editors and sockets, preserves only the in-memory pending evidence needed for counting, drains admitted changes, calls `stopComponents` and `drainRetiredFiles`, then takes the stable snapshot. Stop all participating runtimes before any sweep. Expose host completion through `accessSettled`.
- [ ] **Step 4: Implement** `cleanupRoot` and `resumeCleanups` in `engine.ts`. Route account `root.removed`, snapshot gaps, startup refusal, kick, monitor loss and successful Leave to the same serialized host operation. Reconfirm with an authenticated full listing before acting, including the branch where the registry has a root and `held` has none. A visible direct or inherited grant keeps its root. A visible parent with a missing mount selects silent remote deletion. Use `leadRootId` and the full missing set to coalesce companion and ancestor notifications even when their events arrive first.

  ```text
  1. Confirm current absence and identify the lost group and surviving boundaries.
  2. Close admission, detach editors and drain producers for the lost group.
  3. Count unique unsent files, excluding surviving boundaries and duplicate adoption rows.
     Persist the intent, original count and reason before any survivor move or delete.
  4. Relocate survivors. Keep failed paths protected, retain the intent and schedule retry.
  5. Sweep each verified lost placement, deepest first, excluding every remaining live boundary.
  6. Prune only recorded, physically empty plugin-created parents.
  7. Clear stores, in-memory caches, thumbnails, pending downloads, subscriptions and registry rows.
     Checkpoint cleared ids in the intent. Release the removed placement only on proven absence.
  8. Claim the group notice, display once, then complete the intent.
  ```

  A failed survivor move permits sweeping independent safe siblings. It cannot advance the affected ancestor through clear/notify. Keep original counts on recovery. Retry on resume, connectivity recovery and bounded backoff. Before resuming a destructive phase recheck current identity and visibility so a regrant or reused path cannot be swept by an old intent.

- [ ] **Step 5: Implement** restart recovery before activating ordinary roots or replaying `deferredVaultChanges` in `startAllNow`. Handle existing `Binding.accessLost` and `accessLossNotified` records without creating new rescue or trash work. Remove access-loss calls to `rescueAccessEdits`, `trashSyncedEntries` and early notice claims. Keep account/service scope checks and lifecycle-generation checks through shutdown. Preserve ordinary sign-out and failed setup rollback.
- [ ] **Step 6: Implement** the notification with `discardSuffix` from Task 12. Use exactly `${owner} stopped sharing ${item} with you` or `You left ${item}`, followed by ` · ${count} unsent changes discarded` only for a positive count. Use the existing owner fallback `The owner` when necessary. Companion losses share the lead's message and count. A failed claim cannot display a notice. No notice for silent remote deletion, Stop or owner trash.
- [ ] **Step 7: Run green:** repeat Step 2. Temporarily count every nonempty Yjs log, then remove the persisted claim separately. Confirm received-only and restart regressions fail. Restore.
- [ ] **Step 8: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/access.ts plugins/core/src/sync/accountSync.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/accessCleanup.ts plugins/core/src/sync/registry.ts plugins/core/src/main.ts plugins/core/tests/syncEngine.test.ts plugins/core/tests/syncAccountSync.test.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/syncAccessCleanup.test.ts
  git commit -m "plugin: resume no-trace access cleanup and announce each loss once"
  ```

### Task 15: Apply the ownership rule to remote deletes and Stop syncing

**Files:**
- Modify: `plugins/core/src/sync/tree.ts` (~228–270, 1749–1815, 2229–2255).
- Modify: `plugins/core/src/sync/files.ts` (~658–680, removal and split paths).
- Modify: `plugins/core/src/sync/docs.ts` (~426–468, note removal).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~412–430, 1282–1305, file-removal hooks).
- Modify: `plugins/core/src/sync/engine.ts` (~567–620, 1499–1521, 1701–1827).
- Modify: `plugins/core/src/sync/rootActions.ts` (~512–528, 582–600).
- Modify: `plugins/core/src/main.ts` (~1599–1645, `turnOffSync`).
- Test: `plugins/core/tests/syncTree.test.ts` (~354, 1574, 1848 and remote deletion cases).
- Test: `plugins/core/tests/syncFiles.test.ts` (~1831, 2228, 2885, 3828).
- Test: `plugins/core/tests/syncRootActions.test.ts` (~515–600).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~513–685, 1657–1730, 1786–1883, 2600–2748).
- Test: `plugins/core/tests/main.test.ts` (turn-off and sign-out cases).

**Interfaces:**
- Consumes: Task 14's `cleanupRoot`, Task 6's `pendingAccessText`, Task 9's permanent deletion and `Registry.setStopped(rootId: string, stopped: boolean): Promise<void>`.
- Produces: `removeSyncedEntries(adapter: VaultAdapter, nodes: LocalNode[], mode: 'permanent' | 'trash', beforeRemoval?: (id: string) => Promise<void>): Promise<void>` replacing the shared `trashSyncedEntries` policy.
- Extends: `FileManager.beforeRemoteRemoval(nodeId: string, mode: 'permanent' | 'trash'): Promise<void>`.
- Preserves: `RootActions.stopSyncing(rootId: string): Promise<void>`, `RootActions.onTopDeleted(rootId: string, mounted?: boolean): Promise<'left' | 'kept'>`.

- [ ] **Step 1: Write the failing tests.** Parameterize `remote file deletion follows ownership even with a pending upload` over owner, manager, editor and viewer. Include a modified attachment, queued note update, zero-byte placeholder and a folder removal with a live nested boundary.

  ```ts
  expect(await vault.pathExists(path)).toBe(false);
  expect(vault.calls.some((c) => c.method === 'trash' && c.path === path)).toBe(role === 'owner');
  expect(vault.calls.some((c) => c.method === 'removePermanent' && c.path === path))
    .toBe(role !== 'owner');
  expect(await store.transfers()).toEqual([]);
  expect(await vault.pathExists('Unsynced changes')).toBe(false);
  ```

  - `owner root trashed on another device puts the newest unsaved text and files in local trash`. Spy on `trash` to read bytes immediately before deletion. Include editor-ahead-of-file, failed append, ordinary modified disk and clean file variants. Expect `base typed`, the modified attachment bytes, no sharing notice and no permanent deletion of owner content.
  - `a mounted shared subtree deleted under a visible parent is permanent and silent`. Repeat on an owner's other device and expect trash.
  - `Stop removes a non-owner placement, leaves no notice and permits Add to this vault`. Assert `await registry.stopped(id) === true`, no `api.leave` or `api.trashRoot`, no auto-add on account replay, explicit Add restores it and clears the stopped flag. A held survivor remains available.
  - `owner Stop retains local files and its reservation`. Retain owner placeholder cleanup, sign-out, rollback, local-only and unbind regressions.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncTree.test.ts tests/syncFiles.test.ts tests/syncRootActions.test.ts tests/syncMultiRootEngine.test.ts tests/main.test.ts"`. Expected uniform trash/preservation or retained shared files on Stop.
- [ ] **Step 3: Implement** `removeSyncedEntries` and pass the current ownership policy through `TreeSync.removeTrackedEntries` and `beforeRemoteRemoval`. Preserve the tree queue's local-I/O-only rule. Invalidate transfer epochs, remove jobs, retire placeholders and cancel outstanding uploads off the tree queue. For a non-owner remote deletion, eliminate the removed file's unsent work and any removal-only conflict copy. Retain unrelated queued local creates and the existing dependency repair in `commitRemoval`. Keep normal writable edit/edit conflicts intact.
- [ ] **Step 4: Implement** the `'owner-trash'` branch in the engine. Capture pending editor text before teardown and materialize it at its existing tracked path if disk is behind. Keep genuinely newer disk bytes and existing attachment edits. Trash tracked owner content through `vault.trash(file, false)` without invoking rescue or sending a sharing notice. Preserve the server's existing 30-day root restore behavior. Keep unrelated local occupants and visible roots safe. A mounted deletion selects the parent ownership policy.
- [ ] **Step 5: Implement** the shared Stop branch in `stopRootNow`, `stopSyncing` and the legacy `turnOffSync` entry point. Persist the stopped intent and perform §7.3 steps 2–7 with no notice or membership mutation. A missing connection cannot make a held nested placement disposable. Protect held descendants pending safe relocation. Keep the existing owner Stop behavior and ordinary plugin shutdown separate. Remove any shared Stop copy promising that files remain local. Keep the existing confirmation actions.
- [ ] **Step 6: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Mutate the mode selection to always trash, then separately drop the owner editor snapshot. Both ownership regressions must fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/tree.ts plugins/core/src/sync/files.ts plugins/core/src/sync/docs.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/rootActions.ts plugins/core/src/main.ts plugins/core/tests/syncTree.test.ts plugins/core/tests/syncFiles.test.ts plugins/core/tests/syncRootActions.test.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/main.test.ts
  git commit -m "plugin: permanently remove shared remote deletes and shared Stop placements"
  ```

### Task 16: Drain uploadable work under the entire Leave placement

**Files:**
- Modify: `plugins/core/src/sync/engine.ts` (~812–858, 1634–1776, 1823–1840).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~467–530, 721–758, 1867–1950).
- Modify: `plugins/core/src/sync/docs.ts` (~627–665, 1182–1225 and Task 6's retry path).
- Modify: `plugins/core/src/sync/tree.ts` (~728–810, 2043 onward).
- Modify: `plugins/core/src/sync/files.ts` (~1239–1285, 1795–1850, 1993–2050).
- Modify: `plugins/core/src/sync/rootActions.ts` (~19–51, engine interface).
- Modify: `plugins/core/src/sync/uploadStatus.ts` (Task 7).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~513–685, 2600–2748, nested fixtures).
- Test: `plugins/core/tests/syncEngine.test.ts` (attachment retry and pending-note cases).
- Test: `plugins/core/tests/syncRootActions.test.ts` (~1282 onward, engine fixture).

**Interfaces:**
- Consumes: `RootRuntime.uploadSnapshot(): Promise<UploadSnapshot>`, `RootRuntime.restoreDeletedRoot(failed: (error: unknown) => void): Promise<void>`, `DocManager.retryPendingNotes(): Promise<void>`.
- Produces: `LeaveReadiness = { state: 'ready' | 'blocked' | 'offline'; count: number }`.
- Produces: `RootActionEngine.prepareLeave(rootId: string, progress: (count: number) => void, signal: AbortSignal): Promise<LeaveReadiness>`, implemented by `SyncEngine`.
- Produces: `RootRuntime.retryUploads(): Promise<void>`, `RootActionEngine.finishLeave(rootId: string, committed: boolean): Promise<void>`.

- [ ] **Step 1: Write the failing tests.** Add `Leave waits for an acknowledged note, the nested file commit and queued tree operations`. Hold each progress source separately, including a pending delete whose row has disappeared. Start from inside the engine's top-delete route.

  ```ts
  expect(progress).toHaveBeenCalledWith(3);
  expect(leave).not.toHaveBeenCalled();
  // Acknowledge the note and tree, keep the nested attachment open.
  expect(progress).toHaveBeenLastCalledWith(1);
  expect(leave).not.toHaveBeenCalled();
  // Release commit.
  await expect(prepared).resolves.toEqual({ state: 'ready', count: 0 });
  ```

  - `a new local edit while draining is included before Leave`. Resolve the first acknowledgement after enqueueing a second. Expect no ready result until both settle.
  - `quota, too-large and confirmed refusal offer a blocked result only after uploadable work drains`. Assert `{ state: 'blocked', count: 3 }`, and no tight retry loop.
  - `offline returns move-back readiness and retains all pending work`. Expect `{ state: 'offline', count: 0 }`. Aborting progress cancels the wait only and releases temporary admission barriers.
  - `a user-deleted top does not turn missing upload bytes into a successful upload`. Keep an in-flight upload with captured bytes, a pending note recoverable from Yjs and a queued attachment whose bytes are gone. The first two finish, the missing attachment remains blocked. No `.trash` read.
  - `Move back works from durable state without a listing`. Include absent nested folders, cached text, placeholders and an unavailable binary requiring a later download. Verify the restore obligation survives restart.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncMultiRootEngine.test.ts tests/syncEngine.test.ts tests/syncRootActions.test.ts"`. Expected no `prepareLeave`, immediate Leave or a restore that requires online relisting.
- [ ] **Step 3: Implement** `prepareLeave` in `engine.ts`. Collect the root and every held root under its recorded placement by segment containment. Obtain authenticated access, capture outstanding work before top-delete reconciliation can retire missing jobs, and suppress the top's descendant delete batch. Keep recoverable pending bytes/documents usable. Neither `prepareLeave` nor a callback it awaits may drain the engine's `changeTail` that is currently running `onTopDeleted`.
- [ ] **Step 4: Implement** the wait using runtime status subscriptions and producer-owned completion signals. Start retries through `retryUploads`, existing tree flush, note one-shot sync and file transfer scheduling. Avoid holding a transfer-lane or byte-budget lease while waiting. Recompute unique latest work after each change. Preserve a refusal outcome for the current Leave attempt even if the rejected write has already been restored. A network outage returns offline or retry, never implicit discard.

  ```text
  While any uploadable work remains, publish its positive count and await a change or abort.
  When none remains, close admission for the short final check and resample the participating roots.
  If new work appeared, reopen admission and continue.
  Return blocked for the remaining unprogressable identities, otherwise ready.
  Keep the final barrier until finishLeave. Release it on cancellation or failed Leave.
  ```

- [ ] **Step 5: Implement** `restoreRoot`'s offline Move back path using `restoreDeletedRoot` and the existing mounted deletion restoration. Recreate missing placement parents, restore trusted cached content and recreate only owned placeholders. Keep `restorePending` for bytes requiring a later fetch. Never synthesize empty note content over a pending Yjs state. The user's own deletion setting still owns any copy of the original files.
- [ ] **Step 6: Run green:** repeat Step 2. Mutate the participant set to the lead runtime only and then base readiness on `pendingDocumentUpdates` alone. Both drain tests must fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/engine.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/docs.ts plugins/core/src/sync/tree.ts plugins/core/src/sync/files.ts plugins/core/src/sync/rootActions.ts plugins/core/src/sync/uploadStatus.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/syncEngine.test.ts plugins/core/tests/syncRootActions.test.ts
  git commit -m "plugin: wait for uploadable work across the Leave placement"
  ```

### Task 17: Wire Leave progress, explicit discard, Move back and retry

**Files:**
- Modify: `plugins/core/src/sync/rootActions.ts` (~19–68, 167–215, 582–600, 916–1000).
- Modify: `plugins/core/src/sync/engine.ts` (~98–110, 567–620, 1701–1738, 1776–1827).
- Modify: `plugins/core/src/sync/registry.ts` (cleanup and pending Leave metadata).
- Modify: `plugins/core/src/sync/accountSync.ts` (~155–240).
- Modify: `plugins/core/src/sync/access.ts` (~27–66, 104–116).
- Modify: `plugins/core/src/main.ts` (~1101–1135, root action construction).
- Test: `plugins/core/tests/syncRootActions.test.ts` (~515–600, 1282 onward).
- Test: `plugins/core/tests/syncMultiRootEngine.test.ts` (~513–685, 1139–1212, 2660–2748).
- Test: `plugins/core/tests/main.test.ts` (Leave entry and modal cases).

**Interfaces:**
- Consumes: Task 16's `prepareLeave`/`finishLeave`, `RootActionsApi.leave(rootId: string): Promise<void>`, Task 14's `cleanupRoot`.
- Produces: `RootActions.leave(rootId: string, topDeleted?: boolean): Promise<'left' | 'kept'>`.
- Extends: `RootActionPromptRequest` with `signal?: AbortSignal` and `onProgress?: (setMessage: (message: string) => void) => () => void`. `RootActionPrompt` remains `(request: RootActionPromptRequest) => Promise<string | null>`.
- Produces: `Registry.setLeavePending(rootId: string, pending: boolean): Promise<void>`, `Registry.leavePending(rootId: string): Promise<boolean>`.

- [ ] **Step 1: Write the failing tests.** Add `standalone top Leave has exact copy, waits and proceeds automatically`, `blocked Leave needs explicit Leave anyway`, `offline has only Move back`, `store failure holds membership and offers retry`, and `the legacy Leave entry uses the same action`.

  ```ts
  expect(first.message).toBe('Leave ‘Projects’?');
  expect(first.actions.map((a) => a.label)).toEqual(['Leave', 'Move back']);
  expect(progressMessages).toEqual(['Uploading 3 changes…', 'Uploading 1 changes…']);
  expect(api.leave).not.toHaveBeenCalled();
  // Release the final acknowledgement.
  expect(api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A);
  ```

  ```ts
  expect(blocked.actions.map((a) => a.label)).toEqual(['Leave anyway', 'Move back']);
  expect(offline.actions.map((a) => a.label)).toEqual(['Move back']);
  expect(failed.actions.map((a) => a.label)).toEqual(['Move back', 'Retry']);
  ```

  Assert cancellation/close and Move back issue no POST and preserve the binding. On failed POST, expect no cleanup or loss notice, and retry must check readiness again. On acknowledged Leave with two outstanding blocked files expect exactly `['You left Projects · 2 unsent changes discarded']`. Clean Leave expects `['You left Projects']`.

  - `a membership kick before the HTTP reply still announces You left once`. Repeat after restarting between POST and cleanup. A failed POST with membership still visible clears the pending marker. Authenticated loss on another device is a normal removal there.
  - `mounted top deletion is kept and an owner's top deletion calls trashRoot`. Neither opens the shared Leave prompt. Include a user deleting a whole folder whose descendant delete events arrive first.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncRootActions.test.ts tests/syncMultiRootEngine.test.ts tests/main.test.ts"`. Expected immediate POST, old trash confirmation, no progress or missing retry.
- [ ] **Step 3: Implement** `RootActions.leave` once. `onTopDeleted` retains the owner and mounted branches and delegates the standalone recipient case. Route `main.ts`'s `leaveSharedVault` and existing Leave actions through the same coordinator. Keep `Leave ‘${root.name}’?`, `Leave` and `Move back` when connected. Offline offers only `Move back`. Do not add an unrelated menu item or helper paragraph.
- [ ] **Step 4: Implement** progress in `RootActionModal`. Keep one prompt alive while work drains, update its message to `Uploading ${n} changes…` only for a positive count, and let Move back abort the wait. Automatically proceed when ready. For blocked work offer exactly `Leave anyway` and `Move back`. Proceed only on the explicit warning action. On a failed server flush surface the existing Leave error and offer `Move back` / `Retry`. Never let a 503 or timeout become consent to discard.
- [ ] **Step 5: Coordinate** the final POST with `RootActionCoordinator` and a durable pending flag established immediately before the request. A pending request alone never authorizes a sweep. Serialize late feed/kick loss and the HTTP result. After success confirm current absence, select reason `'left'`, then invoke the host's cleanup once. A still-visible inherited grant or regrant retains its placement and reconciles its effective role. Recover a pending request by listing before making any cleanup decision. Use the internal stop path when already inside top-deletion routing. Clear the flag after the outcome is durably resolved.
- [ ] **Step 6: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Temporarily bypass the blocked prompt and separately remove the pending Leave coordination. Confirm both consent and early-kick tests fail. Restore.
- [ ] **Step 7: Commit (controller):**

  ```sh
  git add plugins/core/src/sync/rootActions.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/registry.ts plugins/core/src/sync/accountSync.ts plugins/core/src/sync/access.ts plugins/core/src/main.ts plugins/core/tests/syncRootActions.test.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/main.test.ts
  git commit -m "plugin: wait before Leave and require explicit consent to discard blocked changes"
  ```

### Task 18: Remove rescue provenance, F2 adoption and old binding fields

**Files:**
- Modify: `plugins/core/src/main.ts` (~45–109, 526–571, 1397–1558, 1825–1845, 2263–2320).
- Modify: `plugins/core/src/sync/roleGate.ts` (~1–77, 163–224, 279–399, 422–497).
- Modify: `plugins/core/src/sync/store.ts` (~14–40, 193–200, 466–493, 942–964).
- Modify: `plugins/core/src/sync/registry.ts` (~40–65, 236–251, 658 onward, legacy migration and validation).
- Modify: `plugins/core/src/sync/rootRuntime.ts` (~80–115, 765–985, 1052–1105, 1282–1305, 1421–1550).
- Modify: `plugins/core/src/sync/engine.ts` (~83–84, 130–131, 216, 1428–1475).
- Modify: `plugins/core/src/sync/docs.ts` (~665–760).
- Modify: `plugins/core/src/sync/files.ts` (~1215–1260, 1733–1755).
- Modify: `plugins/core/src/sync/tree.ts` (~156–166, 547–555, 1472–1490, 1613–1630, 1926–1935).
- Test: `plugins/core/tests/main.test.ts` (~1625–1840, 4551 onward).
- Test: `plugins/core/tests/syncStore.test.ts`, `plugins/core/tests/syncRegistry.test.ts` (legacy raw record cases).
- Test: `plugins/core/tests/syncRoleGate.test.ts`, `plugins/core/tests/syncDocs.test.ts`, `plugins/core/tests/syncFiles.test.ts`, `plugins/core/tests/syncEngine.test.ts`, `plugins/core/tests/syncMultiRootEngine.test.ts`, `plugins/core/tests/syncRootActions.test.ts` (remaining rescue-specific fixtures).
- Test: `plugins/core/tests/e2e/sharing.test.ts` (~20, 65–70, 240–357, marker import and assertions).

**Interfaces:**
- Consumes: Tasks 12–17's replacement behavior, `LocalStore.getBinding(): Promise<Binding | null>`, `getPendingBinding(): Promise<Binding | null>`.
- Produces: `obsidianVaultBlockers(adapter: VaultAdapter): Promise<string[]>`, `RoleGate.initialize(binding: Binding): Promise<void>`, `SyncEngineDeps.onAccessLost?: () => void`.
- Removes: `RescueNamespace`, `RescueEntry`, `RescueEvent`, `RESCUE_MARKER`, `chooseRescueFolder`, `rescueEntries`, `rescueFolder`, `rescueFolderNonce`, `rescueFolderMove`, `rescueRenames`, `onRescueFolderReady`, rescue batching, preservation callbacks, F2 adoption and the writable `upgradeReset` field.

- [ ] **Step 1: Write the failing migration and ordinary-folder tests.** Replace the F2 adoption tests with `an old rescue folder and marker are ordinary occupants and survive upgrade`, including vault-top, renamed and inside-placement examples. Seed the old local-storage key and a matching nonce.

  ```ts
  expect(await vault.readText('Unsynced changes/Private.md')).toBe('old promise');
  expect(await vault.readText('Unsynced changes/.akashic-rescue')).toBe(nonce);
  expect(blockers).toContain('Unsynced changes');
  expect(localStorage.getItem('akashic-records-rescue-folders')).toBeNull();
  expect(vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
  ```

  Add `old pending and committed bindings migrate without losing a reset or access-loss claim`. Seed raw metadata including old rename/move records and an unknown extra rescue field on a root. Read, persist and reopen.

  ```ts
  expect(migrated).toMatchObject({ accessLost: 'removed', accessLossNotified: true });
  expect(Object.keys(migrated!).filter((key) => key.startsWith('rescue'))).toEqual([]);
  expect(await store.noteUploads()).toEqual(beforeUploads);
  ```

  Test that a newly created ordinary shared folder named `Unsynced changes` can be tracked without a reservation based on its name. An existing saved local-only reservation still protects its contents. Keep the historical Y3 stale-file viewer regression as a no-write/no-copy assertion.

- [ ] **Step 2: Run red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/main.test.ts tests/syncStore.test.ts tests/syncRegistry.test.ts tests/syncRoleGate.test.ts tests/syncDocs.test.ts tests/syncFiles.test.ts tests/syncEngine.test.ts tests/syncMultiRootEngine.test.ts tests/syncRootActions.test.ts"`. Expected F2 exemption, retained rescue fields or automatic rescue initialization.
- [ ] **Step 3: Implement** a compatible read/write migration in `store.ts` for both binding keys. Accept old records, retain identity, role, valid reset and notice claims, convert an old pending upgrade to Task 12's read-first reset, strip obsolete fields and persist the clean record. In `registry.ts` normalize old root records without requiring rescue fields that `RootRecord` never formally declared. Keep versions 8 and 1. A migration failure must leave the old persisted record readable for retry.
- [ ] **Step 4: Remove** `recordedRescueFolders`, `recordRescueFolder`, `proveRescueFolderAdoption`, `sameRescueFolderRecord`, `RESCUE_FOLDERS_KEY` and adoption-specific blocker/resume logic from `main.ts`. Retire the old key once on upgrade without opening or deleting any marker or folder. Preserve ordinary local-only boundaries for previously recorded local content before stripping old binding metadata. Do not confer provenance on a folder merely because of its name. Keep the standard empty-vault/config/trash checks.
- [ ] **Step 5: Remove** all remaining rescue code from `RoleGate`, `RootRuntime`, `SyncEngine`, `TreeSync`, `FileManager` and `DocManager`. Delete folder initialization, relocation, rename capture, provenance writes, rescue-path filtering, preservation-only journals and counters, and associated callbacks. Keep receipts, normal conflict-copy journals, local-only reservations, placeholder management, viewer undo and access-reset recovery. Remove preservation-only calls to `drain`, `beginBatch` and `endBatch`. Preserve the access-loss callback used to update the host UI.
- [ ] **Step 6: Update** the live `sharing.test.ts` import and replace its rescue-file reads with negative copy and positive restored-text assertions so the live file remains executable. Task 19 expands the live checks. Search the source and tests for `RESCUE_MARKER`, `chooseRescueFolder`, `rescueEntries`, `rescueFolderMove`, `rescueRenames`, `onRescueFolderReady`, `rescueAccessEdits` and `akashic-records-rescue-folders`. Only migration cleanup and legacy fixture literals may remain.
- [ ] **Step 7: Run green:** repeat Step 2, then `ch run "scripts/plugin.sh check"`. Mutate the ordinary-folder blocker to exempt the old F2 proof. The upgrade test must fail. Restore.
- [ ] **Step 8: Commit (controller):**

  ```sh
  git add plugins/core/src/main.ts plugins/core/src/sync/roleGate.ts plugins/core/src/sync/store.ts plugins/core/src/sync/registry.ts plugins/core/src/sync/rootRuntime.ts plugins/core/src/sync/engine.ts plugins/core/src/sync/docs.ts plugins/core/src/sync/files.ts plugins/core/src/sync/tree.ts plugins/core/tests/main.test.ts plugins/core/tests/syncStore.test.ts plugins/core/tests/syncRegistry.test.ts plugins/core/tests/syncRoleGate.test.ts plugins/core/tests/syncDocs.test.ts plugins/core/tests/syncFiles.test.ts plugins/core/tests/syncEngine.test.ts plugins/core/tests/syncMultiRootEngine.test.ts plugins/core/tests/syncRootActions.test.ts plugins/core/tests/e2e/sharing.test.ts
  git commit -m "plugin: retire rescue folders, marker provenance and F2 adoption"
  ```

### Task 19: Prove no-trace loss, Leave durability and survivor safety against the live stack

**Files:**
- Modify: `plugins/core/tests/e2e/sharing.test.ts` (~20–95, 240–357, runtime and persistence helpers).
- Modify: `plugins/core/tests/e2e/nesting.test.ts` (~410–579, 588–650, 818–840, 916 onward).
- Modify: `plugins/core/tests/e2e/support.ts` (~138–185, 225–275).
- Modify: `scripts/e2e.sh` (~25–46, 79–102, 102–136).
- Reference: `.claude/spool/y3/nest-loop.sh` (existing local scratch loop, do not commit).

**Interfaces:**
- Consumes: `signInDevice`, `persistedText`, `waitFor`, the live Hocuspocus transport, `RootActions.leave`, `SyncEngine.prepareLeave`, `SyncApi.removePerson`, `SyncApi.listRoots`, `SyncEngine.rootRecord`.
- Produces: optional `E2E_CPUS=0.5` mode in `scripts/e2e.sh`. No change to default suite selection, limiter resets, health checks or log canaries.

- [ ] **Step 1: Write the live regressions.** Keep the existing sharing and nesting fixtures, real HTTP/UDS persistence checks and request-sent timing. Use promise barriers for order, never timing sleeps as proof.

  - `downgrade mid-edit discards the late edit, announces once and reconnects read-only`. Retain `KICK_BOUND_MS = 5_000`, the delayed `listRoots`, transmitted read-pass refusal, own-vault socket check and the owner's next persisted edit.

    ```ts
    expect(await persistedText(sharedNoteId)).toBe(sharedAcceptedText);
    expect(await friendShared.vault.readText(SHARED_PATH)).toBe(sharedAcceptedText);
    expect(await friendShared.vault.pathExists('Unsynced changes')).toBe(false);
    expect(messages.slice(start)).toEqual([
      `${SHARED_VAULT_NAME} is now view-only for you · 1 unsent changes discarded`,
    ]);
    ```

  - `removal closes shared connections within five seconds and permanently deletes tracked files`. Replace the old trash and rescued-text expectations. Assert the binding/store are cleared, no plugin trash call for `SHARED_PATH`, no `LATE_EDIT` anywhere, the own-vault markers still converge and access is absent. The legacy vault-top fixture exercises the restricted fallback.
  - In `nesting.test.ts`, strengthen `owner deletes the shared sub-folder → C gets one notice; restoring brings it back`. C has only received the note. Assert a nonempty received log before deletion, then exact placement absence, zero rescue/trash and one unsuffixed notice. On restoration require `restoredPath === placed`, removing the existing `(2)` allowance.
  - `failed relocation keeps the directly granted sub-folder until retry`. In the outer removal scenario, hold/fail C's first survivor rename. Assert both note and binary at their original paths and an open cleanup intent before releasing the retry. Expect the existing standalone path, correct bytes and removal of the lost parent after success.
  - `removing C from a note removes the invited image with one notice`. Use the existing embedded note/image invitation **after** the old-client listing tests that still need `embedNoteId` visible.

    ```ts
    expect((await deviceC.api.listRoots()).some((r) =>
      r.id === embedNoteId || r.id === embedImageId)).toBe(false);
    expect(await c.vault.pathExists(notePath)).toBe(false);
    expect(await c.vault.pathExists(imagePath)).toBe(false);
    expect(noticeCount(`${OWNER_NAME} stopped sharing ${EMBED_NOTE} with you`) - before).toBe(1);
    ```

    Assert both placements and any now-empty plugin-made group are gone, no separate image notice, and the owner's original note and image still exist.

  - `Leave waits for the last upload and stores relay-acknowledged note text before 204`. Use a new shared root and active editor, pause the final attachment commit, make a live note edit, start the actual Leave action, and spy on its HTTP request. Confirm `Uploading ${n} changes…` and zero Leave POSTs while blocked. Release the commit and assert one POST, durable Python text immediately on its successful return, no pre-check call to the single-note `flush` helper, correct attachment bytes for the owner, and C's exact `You left ${item}` notice.
  - `offline recipient cleans up before sending on reconnect`. Persist an outstanding local note generation and queued file work, stop connectivity, revoke the membership, then restart the same device/store. Record outbound pass, tree, upload and document activity. Expect no rejected write sent, no changed owner text, one correctly suffixed removal notice, no placement, no rescue and no plugin trash.
  - `Leave on one device discards another offline device's pending edit on reconnect`. Use the same account's distinct device sessions. The initiating device sees `You left ${item}`. The offline session obeys confirmed loss and never uploads the edit.

- [ ] **Step 2: Establish red controls:** `ch run scripts/e2e.sh` with the new checks against the pre-fix behavior in a controller-provided disposable worktree or with the relevant implementation hunk temporarily reverted. Exercise the former rescue behavior, missed survivor protection, immediate Leave and missing cascade separately. Expected failures are the corresponding disk, ordering, membership and persistence assertions. Restore the implementation before the green run. Keep test setup changes necessary for the new checks.
- [ ] **Step 3: Implement** the fixture barriers and assertions in `sharing.test.ts`, `nesting.test.ts` and `support.ts`. Scope `Notice.messages` deltas to the devices under test. Stop filtering `Unsynced changes` from inventory helpers. Keep existing H1/Y3 convergence, old-client privacy, five-second closure, restored mount and attachment proofs. Read backend persistence through the existing test support. Do not introduce a production debug endpoint.
- [ ] **Step 4: Implement** the CPU-limited mode in `scripts/e2e.sh`. Read an optional `E2E_CPUS` into an argument array and apply `--cpus "$E2E_CPUS"` to **every** `docker run`, including `cli`, both secret-init containers, API, relay and every `run_live_test` container. Keep images built from this worktree. The local `nest-loop.sh` is a reference for the load condition and fresh stack setup. Its nesting-only selection and hardcoded checkout are insufficient for this proof.
- [ ] **Step 5: Run green:** `ch run scripts/e2e.sh` → all six live suites pass with the existing log canaries. Then run the complete CPU-limited loop.

  ```sh
  for run in $(seq 1 30); do
    printf 'No-trace live run %s/30\n' "$run"
    ch run "E2E_CPUS=0.5 scripts/e2e.sh" || exit 1
  done
  ```

  Expected 30/30 full runs. Record suite, test, iteration and the id-only failure evidence on any failure. Diagnose and fix races, rerun the affected unit mutation, then repeat the final loop. No timeout increases, weaker assertions or retry-until-green result reporting.

- [ ] **Step 6: Commit (controller):**

  ```sh
  git add plugins/core/tests/e2e/sharing.test.ts plugins/core/tests/e2e/nesting.test.ts plugins/core/tests/e2e/support.ts scripts/e2e.sh
  git commit -m "e2e: prove no-trace access loss, durable Leave and survivor recovery under load"
  ```

### Task 20: Record ADR-020, mutation evidence, deployment checks, device checks and release notes

**Files:**
- Modify: `docs/decisions.md` (~280–358, ADR-017/018, ~359–465, ADR-019, append ADR-020).
- Modify: `docs/test-matrix.md` (§1, ~2462–2473 §9, ~2526 §10, ~2649 §13, append §14).
- Modify: `docs/deployment-runbook.md` (Accounts (API v2), §B ~427–607, §D ~878–1026, §F ~1061 onward).
- Modify: `docs/api-contract.md` (~143–179, sharing and Leave semantics, ~263–279, nested roots).
- Create: `docs/release-notes/0.7.0-beta.4.md` (working release-note slot, subject to the owner's beta selection).
- Test: `scripts/check.sh` (full gate), `scripts/e2e.sh` (Task 19 load proof).

**Interfaces:**
- Consumes: Tasks 1–19's implemented interfaces, recorded mutation failures, restored green runs, CPU-limited results and measured bundle size.
- Produces: ADR-020, a schema-10 paired roll procedure, deployment verification rows, eight Android + iPad device rows and user-facing beta notes. Public revision remains 7.

- [ ] **Step 1: Establish the documentation failures.** Check the existing decisions, matrix and runbook against the approved behavior. The pre-change documents still describe rescue, retained shared Stop files, trash on recipient loss and the schema-9 roll. Verify the new sections are absent before editing.

  ```sh
  rg -n 'ADR-020|No-trace access schema-10 roll|No-trace access loss' docs/decisions.md docs/deployment-runbook.md docs/test-matrix.md
  ```

  Expected no matching new decision, roll section or matrix heading. Use the existing passing code assertions as the documentation acceptance checks.

  ```ts
  expect(await registry.pendingCleanups()).toEqual([]);
  expect(messages.slice(start)).toEqual(['Alex stopped sharing Projects with you']);
  expect(await recipient.pathExists(placement)).toBe(false);
  ```

  ```python
  assert database.migrate() == 10
  assert response.status_code == 204
  assert membership_after_failed_flush == membership_before_failed_flush
  ```

- [ ] **Step 2: Write ADR-020** in `docs/decisions.md`, dated 2026-12-13, and link the superseded passages in ADR-017, ADR-018 and ADR-019. Record the owner principle that access controls outweigh preservation of refused writes. Supersede the rescue rules and folder design §5.2 for shared Stop, §5.3 and §5.5. Record the exact file-status model, durable local generation versus disk baseline, relay acknowledgement, Y3 handling, best-effort legacy count, viewer restoration, offline role rule, cleanup order and ownership split. Include the whole-placement decision, survivor safety, pruning, silent mounted deletion, companion coverage and atomic cascade, Leave confirmation, explicit discard and server flush. Preserve ordinary owner Stop and 30-day owner restore.
- [ ] **Step 3: Document the durability boundary** in ADR-020 and the semantic notes in `docs/api-contract.md`. A relay acknowledgement is the normal synced boundary. Leave flushes loaded dirty documents before the membership transaction. A relay crash after acknowledgement and before persistence can still lose an edit if the note was never reopened. Leave applies to the account, offline devices discard outstanding work on confirmed loss, and a user's own top deletion may already have sent a copy to their configured trash. Keep the public request, 204, inherited-role conflict and existing 503 error shape unchanged. No per-edit durable receipt protocol.
- [ ] **Step 4: Add the §1 mutation table** in `docs/test-matrix.md`. Each row names the concrete mutation, failing test, observed red result and restored green result. Include all additional data-safety regressions discovered during implementation. At minimum record these controls.

  | Mutation | Regression that must fail |
  |---|---|
  | Compare only state vectors during flush | Deletion during an in-flight store, Task 1 |
  | Record coverage after the already-held skip | Second lead for the same recipient and image, Task 2 |
  | Ignore other active covering grants | Last-covering-note removal, Task 3 |
  | End membership before storing | Leave callback ordering and rollback, Task 4 |
  | Clear a note generation unconditionally | Late acknowledgement of A after B, Task 5 |
  | Mark received updates local or clear on initial sync | Remote-only and unacknowledged editor cases, Task 6 |
  | Ignore `fileBehind` or drop a generation during adoption | Restart and split typing cases, Task 6 |
  | Count queue rows or compare attachment mtimes alone | Deduplication and interrupted download cases, Task 7 |
  | Ignore hidden occupancy or claim a pre-existing parent | Exact removal and parent provenance, Tasks 9–10 |
  | Select only mounted survivors or continue after a failed move | Independent survivor and interrupted relocation, Task 11 |
  | Admit old editor text on viewer upgrade | Refused edits published after upgrade, Task 12 |
  | Omit the post-token check or replay a stale socket queue | Reconnect before authenticated confirmation, Task 13 |
  | Count every received log or skip the durable notice claim | False rescue/count and repeated notice, Task 14 |
  | Always trash or omit the owner editor snapshot | Recipient remote delete and owner unsaved recovery, Task 15 |
  | Ignore nested uploads or use persistence counts for Leave | Premature Leave, Task 16 |
  | Bypass Leave anyway or pending-Leave coordination | Explicit consent and early kick, Task 17 |
  | Restore the F2 blocker exemption | Ordinary legacy folder protection, Task 18 |

  Record Task 19's normal and CPU-limited results, including any failures and their fixes. Annotate obsolete S4–S7, R7 and N8 expectations as superseded by ADR-020. Keep historical results intact.

- [ ] **Step 5: Add deployment verification and device rows** as §14 of `docs/test-matrix.md`. Deployment rows cover the paired revision, schema/FK check, a loaded dirty nested note immediately stored on Leave, an unavailable sync socket leaving membership intact, same-group companion removal with one audit per changed row, retained independently covered images, and the unchanged kick deadline. Leave these unperformed checks `⏳`.

  Device rows have exactly **Android** and **iPad** result columns. Do not add a desktop device column. Mark both `⏳` until actually performed.

  | Check | Android | iPad |
  |---|---|---|
  | Viewer changes a note/file and creates a folder. Original content returns, new content disappears and no rescue folder appears. | ⏳ | ⏳ |
  | Downgrade mid-edit restores the shared version and shows one view-only notice with the correct discarded-file count. Upgrade publishes none of the refused text. | ⏳ | ⏳ |
  | Removal leaves nothing in the explorer or plugin-created Obsidian trash, including an empty placement or group folder. A received-only note adds no suffix. | ⏳ | ⏳ |
  | Remove a person from a note with images. Its invitation companions disappear with one notice and an independently covered image remains. | ⏳ | ⏳ |
  | Edit offline, revoke access, reconnect. The pending badge disappears with the placement before any rejected changes upload. | ⏳ | ⏳ |
  | Leave waits through pending note and nested attachment uploads, then finishes automatically. The owner has the final content. | ⏳ | ⏳ |
  | Leave anyway requires explicit consent for blocked work. Move back retains access and restores the top. Offline offers only Move back. | ⏳ | ⏳ |
  | Stop syncing a shared root removes its files silently. Add to this vault brings it back. Owner Stop keeps local files. | ⏳ | ⏳ |

- [ ] **Step 6: Add `No-trace access schema-10 roll (owner approval required; preparation only)`** in the Accounts (API v2) §B sequence of `docs/deployment-runbook.md` immediately after the schema-9 subsection and before the next numbered roll step. Use the existing stopped-stack, image-tag, backup and verification conventions. Include these specific checks.

  1. Identify the approved same-SHA backend and sync-server images. Record the running pair, schema 9, root/share counts, feed sequence/floor values and current backup location.
  2. Quiesce both writers and use §F's stopped backup procedure for SQLite and blobs, excluding staging. Confirm a restorable archive before migration.
  3. Apply migration 0010 once, verify schema 10 and zero foreign-key violations, unchanged share rows and feed state, and the expected grouped coverage count. Never infer missing historical secondary edges from the first-lead table.
  4. Roll the matched sync server and backend together. Verify health, existing socket permissions, authenticated private flush support and public API revision 7. No public ingress change. Run §D's external verification and the new deployment rows before distributing the plugin.
  5. On failure keep traffic stopped and restore the matching image pair and pre-roll data archive using the existing rollback procedure. Do not promise a schema downgrade or continue a mixed pair. Record id-only operational evidence.

- [ ] **Step 7: Draft the release notes** following `docs/release-notes/0.7.0-beta.2.md`'s style. Explain the in-place `Not uploaded` badge and root count, viewer reversion, removal of shared files and their placement contents, owner trash behavior, shared Stop, upload-first Leave and `Leave anyway`, companion removal, and required server roll. State that existing `Unsynced changes/` folders from earlier versions are left alone on upgrade and users may inspect and delete them themselves. Mention the user's own delete setting and the other-offline-device consequence. Use beta.4 as the draft filename only. The owner selects the release slot before publication.
- [ ] **Step 8: Verify the documentation:** `rg -n 'ADR-020|No-trace access schema-10 roll|No-trace access loss' docs/decisions.md docs/deployment-runbook.md docs/test-matrix.md`. Expected the decision, roll and matrix section. Review the diff for obsolete current-behavior promises, invented device passes, logged sensitive values and unapproved release instructions.
- [ ] **Step 9: Run the full gate:** `ch run scripts/check.sh`. Expected backend tests, plugin lint with 0 Obsidian errors, TypeScript checks, unit suites, build/package with `MAX_BUNDLE_BYTES = 800_000` unchanged, all live e2e and compose safety green, ending in `all gates passed`. Record actual test counts, bundle bytes and the final 30/30 CPU-limited evidence in §1. Repeat the gate after any code fix.
- [ ] **Step 10: Commit (controller):**

  ```sh
  chmod a+r docs/release-notes/0.7.0-beta.4.md
  git add docs/decisions.md docs/test-matrix.md docs/deployment-runbook.md docs/api-contract.md docs/release-notes/0.7.0-beta.4.md
  git commit -m "ADR-020: document no-trace access, schema-10 roll and verification evidence"
  ```

## Spec notes for the controller

- **§7.5 cannot recover every historical second-note association.** Schema 9 stores one global `companions.lead_root_id` per image. `ShareService.invite` skips an already-held image before recording the association, and active companion additions can have a null `group_id`. Two historical invitation histories requiring different cascade outcomes can therefore have identical stored rows. Task 2 adds schema 10 for future coverage and backfills provable group relationships only. Existing independent and unattributable grants must not be swept by inference.
- **§7.3 and §7.6 overlap for an old rescue folder inside a subsequently lost placement.** The old folder-root implementation could create that folder inside the placement, while F2 proof covers only vault-top folders. The plan preserves old folders on upgrade and honors the approved whole-subtree deletion rule on a later verified loss. Preserving such a folder indefinitely inside a revoked placement would contradict that rule, and moving it elsewhere would reintroduce the prohibited relocation behavior.
