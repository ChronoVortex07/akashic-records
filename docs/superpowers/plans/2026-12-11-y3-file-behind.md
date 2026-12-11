# Y3 — the file can be behind the editor: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A note file that has not caught up with text the plugin already holds is never read as an edit (no deletion, locally or through the relay), and Obsidian's later save of that text is not inserted twice. Ships as plugin-only BRAT `0.7.0-beta.2`.

**Architecture:** The local note record gets an optional durable marker, `fileBehindSha256`. It is set only where the disk baseline advances from an editor snapshot that differs from the real file. DocManager keeps the stale file's text in memory and routes every file-text consumer through one check, `isStaleFile`. Write-back, or any real read of different text, clears the marker. It travels with the node record through the split hand-over.

**Tech Stack:** TypeScript 6.0.3, Yjs, vitest (fake-indexeddb, in-process relay `TestServer`), live e2e via `scripts/e2e.sh`.

**Spec:** `docs/superpowers/specs/2026-12-11-y3-file-behind-design.md` (owner-approved 2026-12-11).

## Global Constraints

- Docker-only execution through `ch run` (`scripts/plugin.sh …`, `scripts/e2e.sh`, `scripts/check.sh`); never run repo code on the host.
- TypeScript 6.0.3, `minAppVersion` 1.11.4, Obsidian lint 0 errors, `a+r` on every new file.
- Logs carry ids only: never names, paths, note text, tokens.
- Bundle guard `MAX_BUNDLE_BYTES = 800_000` (owner ruling 2026-12-10). Do not raise it.
- Plugin-only: no server, contract, API-revision or store-version change. The marker is an optional field on the existing note record.
- No helper text in UI; this fix adds no UI.
- Every data-safety regression gets a mutation row in `docs/test-matrix.md` §1.

## Review Focus

1. **Closed before save.** A note is typed in and closed (editor detached, not a hand-over) before Obsidian saves, then any write-back → nothing deleted. Pinned in Task 2 (`writeBack` variant).
2. **Restart with the file still stale** (Obsidian crashed before saving). After restart, the editor reopens showing the stale file and binds with a snapshot equal to it → no edit, and the editor aligns to the document. Pinned in Task 2 (restart and "editor reopens on the stale file" tests).
3. **Viewer.** Role lowered to viewer while the marker is set; a stale read must not produce a rescue copy. Pinned in Task 2.
4. **Rename.** The note is renamed while the marker is set; the marker survives tree-owned node writes. Pinned in Task 1.
5. **Repeated editor ingests.** Several editor-snapshot ingests while the file never changes keep the marker equal to the file's hash; they never point it at a snapshot. Pinned in Task 2 (second ingest in the main test).

---

### Task 1: The marker field in the local store

**Files:**
- Modify: `plugins/core/src/sync/store.ts`: `LocalNode` (~:50–71), the `putTreeNodes` preservation (~:675–687), `treeOwnedNode` (~:912–917), the node validator (~:955–964), and `sameNode`-style equality if the store has one for these fields.
- Modify: `plugins/core/src/sync/docs.ts`: the `sameNode` comparator (~:1460–1468) also compares `fileBehindSha256`.
- Test: `plugins/core/tests/syncStore.test.ts`

**Interfaces:**
- Produces: `LocalNode.fileBehindSha256?: string`, with the doc comment "SHA-256 (hex) of the note file's actual text while `diskBaseline`/`syncedSha256` describe newer editor text that the file has not received yet. Absent when the file matches." Like `diskBaseline`, it is DocManager-owned: tree-owned writes (`putTreeNodes`) keep the stored value and never set it. Export/import of a subtree copies it with the node.

- [ ] **Step 1: Write the failing tests** in `syncStore.test.ts`:
  - `keeps a DocManager file-behind marker across a tree-owned node write (rename)`: `putNodes` a note with `fileBehindSha256: 'a'.repeat(64)`, then `putTreeNodes` the same id with a new `name`/`path` and no marker. Expect the stored node to have the new path and `fileBehindSha256 === 'a'.repeat(64)`.
  - `a tree-owned write never sets the file-behind marker`: `putTreeNodes` a node that carries `fileBehindSha256`. Expect the stored node to have no marker.
  - `rejects a non-string file-behind marker`: a raw record with `fileBehindSha256: 5` fails the validator (use the file's existing raw-record helper for invalid rows).
  - `exportSubtree carries the file-behind marker into the destination`: export from one store, `importSubtree` into another. Expect the imported note's `fileBehindSha256` to equal the source's.
- [ ] **Step 2: Run them red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncStore.test.ts"`. Expected: the 4 new tests fail (the field is dropped, or the validator accepts 5).
- [ ] **Step 3: Implement** the field, preservation, strip, validator clause (`value.fileBehindSha256 === undefined || typeof value.fileBehindSha256 === 'string'`), and the `sameNode` comparison, mirroring `handoverBaseline` at each site.
- [ ] **Step 4: Run green:** same command → all pass. Then `ch run "scripts/plugin.sh check"` → green.
- [ ] **Step 5: Commit:** `plugin store: DocManager-owned file-behind marker survives tree writes and adoption`.

### Task 2: DocManager sets, consults and clears the marker

**Files:**
- Modify: `plugins/core/src/sync/docs.ts`: `ManagedDoc` state, `loadState` (~:760), `ingestDiskAfterStartup` (~:502–560), `acknowledgeMatchingDisk` (~:563), `persistIngestBaseline` (~:1303), `performWriteBack` (~:654–730), `ingestHandover` (~:1236).
- Test: `plugins/core/tests/syncDocs.test.ts`

**Interfaces:**
- Consumes: `LocalNode.fileBehindSha256` (Task 1).
- Produces (internal to `DocManager`): `ManagedDoc.fileBehindText: string | undefined`, and `private isStaleFile(state: ManagedDoc, text: string): boolean`, which returns `state.fileBehindText !== undefined && text === state.fileBehindText`.

Rules (from the spec, exact):
- **Set.** In `ingestDiskAfterStartup`, when `snapshot !== undefined` (an editor snapshot), read the real file inside the same lifecycle task. After the ingest's baseline write (`acknowledgeMatchingDisk` or `persistIngestBaseline`), the node's `fileBehindSha256` is `await sha256(fileText)` when `fileText !== snapshot`, and absent otherwise. It is written in the same store mutation as that baseline, and `state.fileBehindText` is set to `fileText` (or cleared). A missing file sets no marker.
- **Consult.** `isStaleFile` is checked before any file text becomes an edit:
  - in `ingestDiskAfterStartup`, right after the consumed text is known, for file reads and editor snapshots alike, before `preserveViewerText`, the revoked paths and `acknowledgeMatchingDisk` → return with no edit;
  - in the `performWriteBack` `processText` callback, a stale `current` skips `applyDiskText` (the document text is still written);
  - at the top of `ingestHandover` (after the existing `handoverBaseline` check) → return, leaving the handover pending.
- **Clear.** The `performWriteBack` store mutation that sets `syncedSha256` drops `fileBehindSha256`, and `state.fileBehindText` is cleared. Any ingest of non-stale file text writes its baseline with no marker. `ingestHandover`'s merge mutation drops it. `alignDiskBaseline` keeps it.
- **Load.** In `loadState`, a node with `fileBehindSha256` reads its file. A matching hash → `state.fileBehindText = text`. Otherwise drop the marker from the store, leave `fileBehindText` undefined, and ingest as today.

- [ ] **Step 1: Write the failing tests** in `syncDocs.test.ts` (fixture: `putNote` with `Note.md` = `'base'`, `makeManager`, `attach(NOTE_ID, 'live')`, wait for the live text `'base'`):
  - `an editor snapshot ahead of the file never reads the stale file as a deletion`: set `manager.isOpenInEditor = () => true`; `await manager.ingestDisk(NOTE_ID, 'base typed')`, then again with the same snapshot (Review Focus 5). Expect the store node's `fileBehindSha256 === await sha256('base')`. Set `manager.isOpenInEditor = () => false`; `await manager.ingestDisk(NOTE_ID)`. Expect the document text `'base typed'`, `server.liveText(NOTE_ID) === 'base typed'`, the file `'base typed'` (caught up), and the marker absent.
  - `the editor's save after a stale reconcile adds nothing twice`: continue from the state above. `vault.writeText('Note.md', 'base typed more')`; `await manager.ingestDisk(NOTE_ID)`. Expect the document `'base typed more'` (exactly one `typed`) and the relay the same.
  - `write-back against the stale file keeps the editor text` (Review Focus 1): same setup up to the marker, then `isOpenInEditor = () => false` and `await manager.writeBack(NOTE_ID)`. Expect the document and relay `'base typed'`, the file `'base typed'`, and the marker absent.
  - `restart with the marker keeps the editor text` (Review Focus 2): set the marker as above, close the manager, open a new `makeManager` over the same store and vault (file still `'base'`), `attach` live. Expect the document `'base typed'`. Then `await manager.ingestDisk(NOTE_ID, 'base')` with `isOpenInEditor = () => true` (the editor reopened on the stale file). Expect the document still `'base typed'` and nothing deleted at the relay.
  - `a real outside edit clears the marker and merges as today`: marker set, then `vault.writeText('Note.md', 'base edited')`; `ingestDisk(NOTE_ID)` → the marker is absent and the document equals what today's two-way ingest gives against the ahead baseline (`'base edited'`; the accepted trade-off, asserted so it stays visible).
  - `a viewer's stale read makes no rescue copy` (Review Focus 3): marker set, the role gate switched to viewer (the existing `viewerFixture` helpers), `ingestDisk(NOTE_ID)`. Expect no rescue entries and the document unchanged.
  - `a pending handover survives a stale disk ingest`: marker set, store a `handoverBaseline` (a `Y.encodeStateAsUpdate` of the document), stale `ingestDisk(NOTE_ID)`. Expect the node still to have `handoverBaseline` and the document `'base typed'`.
- [ ] **Step 2: Run them red:** `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncDocs.test.ts"`. Expected: the deletion tests fail with `'base'` where `'base typed'` was expected; the marker assertions fail on `undefined`.
- [ ] **Step 3: Implement** the rules above in `docs.ts`. Use `sha256` from `./hash`. The stale check is one helper, called at each consumer; no consumer inlines its own comparison.
- [ ] **Step 4: Run green:** the same file passes; then `ch run "scripts/plugin.sh check"` → green (lint, typecheck, all plugin tests, build under 800,000 B).
- [ ] **Step 5: Mutation:** temporarily make `isStaleFile` return `false` → the deletion tests go red; restore. Record the row in `docs/test-matrix.md` §1 in Task 3.
- [ ] **Step 6: Commit:** `plugin: a file that has not caught up with the editor is never read as an edit (Y3)`.

### Task 3: The split hand-over keeps typing; live proof, docs, beta notes

**Files:**
- Test: `plugins/core/tests/syncAdoption.test.ts`
- Modify: `docs/decisions.md` (one ADR-019 line), `docs/test-matrix.md` (§1 rows; §13 N3 note), `docs/release-notes/0.7.0-beta.2.md` (new)

**Interfaces:**
- Consumes: Task 2's behaviour through the engine (`SyncEngine.attach`, `ingestDisk`, `detach`, the fixture's `split()`).

- [ ] **Step 1: Write the failing engine-level regression** in `syncAdoption.test.ts`, `typing ahead of the unsaved file survives the split hand-over`:
  1. Default `fixture()` (`A/Shared/Note.md` = `'base'`). `await f.engine.attach(NOTE, 'live')`.
  2. With the parent runtime treating the note as editor-owned (keep the live attach), call `await f.engine.ingestDisk(NOTE, 'base typed')`. The file stays `'base'`.
  3. `f.engine.detach(NOTE)`; `await f.split(); await f.engine.rootsSettled()`.
  4. Expect the nested runtime's document (`f.engine.runtime(N)!.ydoc(NOTE)`, attaching first if needed) to be `'base typed'`, the relay text the same, and `A/Shared/Note.md` `'base typed'` after write-back.
  5. Then `vault.writeText` the path with `'base typed more'`, emit `modify`, and wait. Expect exactly one `typed`.
- [ ] **Step 2: Run red on the commit before Task 2** (check it out in a scratch `git worktree` under the scratchpad, or temporarily revert Task 2's `docs.ts` hunk) → fails with `'base'`. Run green on HEAD.
- [ ] **Step 3: Live proof:** `ch run scripts/e2e.sh` → all suites green. Then the CPU-limited nesting loop: `NEST_RUNS=30 NEST_CPUS=0.5 bash .claude/spool/y3/nest-loop.sh` (copy it to the scratchpad first; it builds images from the worktree). Expected: 30/30 with no `typing on B across the split` failure. Record any other failure verbatim and classify it.
- [ ] **Step 4: Docs.**
  - ADR-019, one line: "An editor snapshot that runs the disk baseline ahead of the file records the file's hash (`fileBehindSha256`); a read of that stale file is never an edit, write-back or any different read clears it, and it travels with the node through a split."
  - Test matrix §1: mutation rows for Task 2 Step 5 and Task 3 Step 2.
  - §13 N3: a note that typing-before-save is now covered.
  - `0.7.0-beta.2.md`: user-facing, matching the style of `0.7.0-beta.1.md`. It supersedes beta.1: typing in a note just before a folder containing it is shared could be lost on every device; fixed. Same server (schema 9).
- [ ] **Step 5: Gate:** `ch run scripts/check.sh` → all gates passed.
- [ ] **Step 6: Commit:** `3R-2a Y3: hand-over regression, live proof, docs and 0.7.0-beta.2 notes`.

### Controller (after review; owner-approved steps)

- Independent review of the branch diff (codex-sol `--read-only` if quota allows, else a fresh Claude reviewer), then fixes.
- Push `main`, CI green, then `scripts/release.sh --beta 0.7.0-beta.2` (owner approval). Delete the drafted `0.7.0-beta.1` release or leave it drafted (owner call at release time).
- Device check N1–N10 on beta.2, including N3 with typing right before the split.
