# 0.7.0-beta.5 device-check fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the three beta.4 device-check findings: stale people badges (D1), folder shares that skip the images their notes use (D2), and the role floor under a shared folder (D3).

**Architecture:** D1 adds roster `root.updated` events in the server's single access-diff point, plus a plugin feed callback into the existing badge invalidation. D3 adds an additive `inherited_role` to the people response and one pure plugin helper that drives both role menus. D2 is plugin-only: it adds a folder `CompanionSource` that reuses the single-note `embeddedCompanions` pipeline per note, and relaxes two source checks in `RootActions` to accept a folder primary.

**Tech Stack:** Python 3 / FastAPI / SQLite backend (pytest), TypeScript Obsidian plugin (vitest, esbuild), all run in containers.

**Spec:** `docs/superpowers/specs/2026-12-24-beta5-device-check-fixes-design.md`

## Global Constraints

- Never run repo code on the host. Backend: `scripts/test-backend.sh <pytest args>`. Plugin: `scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run <file>` (single file) or `scripts/plugin.sh check`. Full gate: `ch run scripts/check.sh`.
- No migration. Feed kind stays `root.updated`. `RootInfo` gains no keys, because the plugin's `RootInfo` parser rejects unknown keys.
- `Person.inherited_role` is additive and nullable. beta.4's `parsePerson` must keep working against the new server.
- No new UI copy beyond the spec's: `Also share N image(s)/file(s) its notes use` and `Their access comes from a folder above.` (no-helper-text ruling).
- Bundle guard 900,000 B for `main.js` (currently 897,572 B). If the build exceeds it, stop and ask the owner. Do not raise the guard unasked.
- Folder prompt scan cap: 500 notes. A larger folder offers no prompt.
- Codex workers cannot write git metadata on cvms02. The controller commits each task.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Owner mid-split or mid-adoption receives a roster `root.updated` for the root being split.** The adoption and activation fences must not see a Stop, and no `mountRoot` re-run may occur. The test is in Task 3.
2. **A recipient with a pending loss receives a roster `root.updated`.** It must still resume the regrant; the "unchanged" skip must not swallow it. The test is in Task 3.
3. **A folder whose notes embed a file that also lives inside the folder.** It is not offered, because the folder grant covers it. The test is in Task 5.
4. **A note moved out of the folder between list and Invite.** Invite fails with "The shared note changed" and shares nothing. The test is in Task 5.
5. **A folder shared before the raise, then the folder's role raised to equal the note's raise.** The person becomes `inherited`, the menu shows only higher roles, and there is no Remove. The test is in Task 4.

---

### Task 1: Server roster events (D1)

**Files:**
- Modify: `backend/src/knowledge_api/sync/access_change.py` (`apply_access_change`)
- Test: `backend/tests/test_sync_access_change.py`, `backend/tests/test_account_feed.py`

**Interfaces:**
- Produces: `apply_access_change(...)` keeps its signature and return type. For every root whose roster changed, it also emits one `root.updated` per (other current member, root), the owner included.

- [ ] **Step 1: Write the failing tests** in `test_sync_access_change.py`:

```python
def test_accept_notifies_the_owner_for_the_root_and_its_nested_roots(access_case): ...
    # invite MEMBER on ROOT, accept → case.events(OWNER) == [("root.updated", r) for r in (ROOT, NESTED, DEEP)]
    # case.events(MEMBER) unchanged from today: [("root.added", ROOT), ...] with no duplicate root.updated

@pytest.mark.parametrize("operation", ["remove", "leave", "set_role"])
def test_roster_change_notifies_every_other_member_once(access_case, operation): ...
    # ROOT: MEMBER editor, DIRECT viewer. Change MEMBER.
    # case.events(DIRECT) == [("root.updated", r) for r in (ROOT, NESTED, DEEP)]
    # case.events(OWNER) == same list; each (user, root) appears exactly once

def test_waiting_invitation_emits_nothing(access_case): ...
    # invite only → case.events(OWNER) == [] and case.events(DIRECT) == []

def test_a_nested_only_member_hears_a_parent_roster_change(access_case): ...
    # DIRECT holds NESTED only; MEMBER added on ROOT → case.events(DIRECT) == [("root.updated", NESTED), ("root.updated", DEEP)]
```

- [ ] **Step 2: Update the owner-silence assertions** at `test_sync_access_change.py:101,124` and `test_account_feed.py:231,302,319` to the new expected owner events. Replace the comment at `test_account_feed.py:300` with: "Another person's change refreshes the owner's people view."
- [ ] **Step 3: Run and see them fail.** Run: `scripts/test-backend.sh tests/test_sync_access_change.py tests/test_account_feed.py -q`. Expected: the new and updated assertions FAIL (owner events `[]`).
- [ ] **Step 4: Implement in `apply_access_change`.** After the existing loop, compute `changed = {root for (user, root) in keys if before.get(...) != after.get(...)}`. Then, for each `root` in `sorted(changed)` and each `(user, r)` in `sorted(after)` with `r == root`, where the user's own role is unchanged and `(user, root)` was not notified above, call `account_events.append(conn, user, "root.updated", root)`. Track notified pairs in one set shared with the existing loop.
- [ ] **Step 5: Run.** `scripts/test-backend.sh -q`. Expected: all pass.
- [ ] **Step 6: Commit** `backend: roster changes send root.updated to every other member of the root and its nested roots (beta.5 D1)`.

### Task 2: `inherited_role` in the people response (D3, server)

**Files:**
- Modify: `backend/src/knowledge_api/sync/shares.py` (`people_rows`, `ShareService.people`), `backend/src/knowledge_api/sync/models.py:60` (`Person`), `backend/src/knowledge_api/schemas.py:178` (`Person`), `docs/api-contract.md` (people response, next to line 194)
- Test: `backend/tests/test_api_shares.py`

**Interfaces:**
- Produces: JSON `Person.inherited_role: "manager" | "editor" | "viewer" | null`, from `_inherited_role(conn, vault_id, user_id)`. It is `null` for the owner and when the root has no parent.

- [ ] **Step 1: Write the failing test** `test_people_reports_the_inherited_floor_of_a_raised_member`. Set ROOT viewer for MEMBER, NESTED raised to editor, and GET `/v2/vaults/{NESTED}/people`. Assert MEMBER is `{"role": "editor", "inherited": False, "inherited_role": "viewer"}`, the owner has `inherited_role` `None`, and GET on ROOT gives MEMBER `inherited_role` `None`.
- [ ] **Step 2: Run** `scripts/test-backend.sh tests/test_api_shares.py -q -k inherited_floor`. Expected: FAIL (KeyError `inherited_role`).
- [ ] **Step 3: Implement.** Add `inherited_role: VaultRole | None = None` to `models.Person` and `inherited_role: Literal["manager", "editor", "viewer"] | None = None` to `schemas.Person`, and fill it in `people_rows`. Document it in `api-contract.md`, one sentence: the role held from folders above, or null.
- [ ] **Step 4: Run** `scripts/test-backend.sh -q`. Expected: PASS. The OpenAPI snapshot test, if any, is updated in the same commit.
- [ ] **Step 5: Commit** `backend: people report each member's inherited floor (beta.5 D3)`.

### Task 3: Plugin badge refresh from the feed (D1, plugin)

**Files:**
- Modify: `plugins/core/src/sync/accountSync.ts` (constructor option, `apply`, `reconcileSnapshot`, `applyEvent` `root.updated` branch), `plugins/core/src/sync/engine.ts` (new `rootInfoApplied`), `plugins/core/src/main.ts:1943` (wiring), `plugins/core/src/ui/uiState.ts` (new `allPeopleChanged`), `plugins/core/src/ui/explorer.ts` (`consumeChange`)
- Test: `plugins/core/tests/syncAccountSync.test.ts`, `plugins/core/tests/explorer.test.ts`

**Interfaces:**
- Consumes: Task 1's events (behavior only).
- Produces:
  - `new AccountSync(engine, registry, api, hub, coordinator, clock?, onRootEvent?: (rootId: string | null) => void)`. `null` means every root (gap reconcile).
  - `engine.rootInfoApplied(root: RootInfo): Promise<boolean>`, true iff it is held, no loss is pending, no mount flight is in progress, the record has no `adoptionNeeded` or `pendingPlacement` and the registry has no pending adoption for it, and role, name, kind, ownerName, leadRootId and parent (rootId + mountNodeId) are all equal.
  - `uiState.allPeopleChanged(generation: number): void`, which emits `{ type: 'people', rootId: null, generation }`. The `AkashicUiChange` `people` variant takes `rootId: string | null`.

- [ ] **Step 1: Write the failing tests:**
  - `syncAccountSync`: `'reports the root of every applied event, and null after a gap reconcile'`. The callback's calls equal `[ROOT, NESTED]` for two events, then `[null]` after a cursor gap.
  - `syncAccountSync`: `'an unchanged root.updated skips the engine update'`. With `rootInfoApplied` → true, `updateRootFromAccount` is not called and the callback still fires.
  - `syncAccountSync`: `'a root.updated for a root with a pending loss still resumes the regrant'`. With `rootInfoApplied` → false because of the pending loss, `updateRootFromAccount` is called once (Review Focus 2).
  - `syncAccountSync`: `'an unchanged roster event during an in-flight split neither waits nor reconciles'`. The coordinator holds the root and `rootInfoApplied` → true. `listRoots` and `mountRoot` are never called, the pending action's promise is not awaited, and the callback fires once (Review Focus 1).
  - `syncAccountSync`: `'a changed root.updated during an in-flight action keeps the wait-then-reconcile path'`. With `rootInfoApplied` → false, today's behaviour holds: wait, then `listRoots` once.
  - `engine` (in `syncMultiRootEngine.test.ts`): `'rootInfoApplied is false while an adoption or placement is pending'`.
  - `explorer`: `'a people change with a null root drops every cached count'`. Two roots cached at 2, then `allPeopleChanged`; both reload and the badge shows the new counts.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAccountSync.test.ts tests/explorer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** At the top of `apply`, before `coordinator.wait`, handle a `root.updated` with `event.root !== null && await engine.rootInfoApplied(event.root)`: call `onRootEvent(event.rootId)` and return. That means no wait, no `applyEvent` and no reconcile. Do **not** add the skip to `applySnapshot`: its unconditional `mountRoot` also resumes adoptions after restart. Otherwise, call `onRootEvent(event.rootId)` at the end of `apply` (after any reconcile), and `onRootEvent(null)` at the end of a full (`only === undefined`) `reconcileSnapshot`. In `main.ts`, pass `(rootId) => rootId === null ? this.uiState.allPeopleChanged(generation) : this.uiState.peopleChanged(rootId, generation)`. In `explorer.consumeChange`, a `null` rootId clears the whole `people` map.
- [ ] **Step 4: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncAccountSync.test.ts tests/explorer.test.ts tests/main.test.ts tests/syncMultiRootEngine.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `plugin: feed events refresh people badges; unchanged root updates skip engine work (beta.5 D1)`.

### Task 4: Role floor in both menus (D3, plugin)

**Files:**
- Create: `plugins/core/src/ui/personAccess.ts`
- Modify: `plugins/core/src/sync/contract.ts:360` (`parsePerson`, `Person` type), `plugins/core/src/ui/ShareModal.ts` (`renderPerson`, `openPersonMenu`, `act` error), `plugins/core/src/ui/AkashicPanel.ts:518-640` (`renderPeople`, `openPersonMenu`, `runPersonAccessChange`)
- Test: `plugins/core/tests/syncApi.test.ts`, `plugins/core/tests/shareModal.test.ts`, `plugins/core/tests/akashicPanel.test.ts`

**Interfaces:**
- Consumes: Task 2's `inherited_role`.
- Produces:
  - `Person.inheritedRole: ShareRole | null`. It is parsed from `inherited_role`. Absent or `null` gives `null`; any other value fails the parse.
  - `personAccess(person: Person, splitPending: boolean): { floor: ShareRole | null; roles: readonly ShareRole[]; removable: boolean; lowerToFloorRemoves: boolean }` in `personAccess.ts`, as in spec D3.
  - The string constant `ROLE_INHERITED_MESSAGE = 'Their access comes from a folder above.'` is exported from `personAccess.ts`.

- [ ] **Step 1: Write the failing tests:**
  - `syncApi`: `'parses inherited_role and defaults it to null'`. It accepts `"viewer"`, `null` and an absent field, and rejects `"owner"`.
  - `shareModal`: `'a raised person offers roles from the folder floor; the floor removes the raise'`. Lee is editor, `inheritedRole: 'viewer'`, not inherited. The menu is `['Viewer', 'Editor', 'Manager']` with no Remove, and there is a lock. Clicking Viewer calls `removePerson(VAULT_ID, lee.userId)` once, never `setRole`. The notice is `Lee is now a viewer.`.
  - `shareModal`: `'role_inherited shows the folder-above message and reloads'`. `setRole` rejects with `SyncApiError('role_inherited')`. The inline error equals `ROLE_INHERITED_MESSAGE` and `people` is called again.
  - `shareModal`: `'a folder raised to the note role makes the person inherited'` (Review Focus 5). The person is inherited editor with `inheritedRole: 'editor'`. The menu is `['Manager']` with no Remove.
  - `akashicPanel`: the same three cases through the panel menu. On refusal the panel shows `new Notice(ROLE_INHERITED_MESSAGE)` instead of `Could not change access. Try again.`.
  - The existing `'inherited person offers only higher roles and no Remove'` stays green unchanged.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncApi.test.ts tests/shareModal.test.ts tests/akashicPanel.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `personAccess` and use it in both menus. The ShareModal's `splitPending` is `this.rel !== ''`; the panel always passes `false`. The panel's `canManage` drops its `!person.inherited` clause in favour of `personAccess(...).roles.length > 1 || removable`.
- [ ] **Step 4: Run** the step 2 command plus `tests/menus.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `plugin: role menus respect the folder floor; lowering to it removes the raise (beta.5 D3)`.

### Task 5: Folder shares offer the files their notes embed (D2)

**Files:**
- Modify: `plugins/core/src/main.ts:672` (`companionSource`), `plugins/core/src/sync/companions.ts` (new `folderCompanions`), `plugins/core/src/sync/rootActions.ts:327-361` (`primarySplit`, `shareCompanions` source checks; `groupFolder` name), `plugins/core/src/ui/ShareModal.ts:508` (`embedsTitle`)
- Test: `plugins/core/tests/syncCompanions.test.ts`, `plugins/core/tests/syncRootActions.test.ts`, `plugins/core/tests/shareModal.test.ts`

**Interfaces:**
- Produces:
  - `folderCompanions(cache, notes: readonly TFile[], folderPath: string, engine, peopleOf, noteCheck: (note: TFile) => { current: (source, embed) => boolean; verifyText?: () => Promise<boolean> } | null, folderLeads: ReadonlySet<string>): Promise<CompanionCandidate[]>` in `companions.ts`. It calls `embeddedCompanions` per note in path order, drops files at or below `folderPath`, de-duplicates by `nodeId` (first source wins), and keeps only `grantFrom` ids in `folderLeads`.
  - `FOLDER_SCAN_LIMIT = 500` is exported from `companions.ts`.
  - `embedsTitle(offered, folder: boolean)`.

- [ ] **Step 1: Write the failing tests:**
  - `syncCompanions`: `'a folder offers outside files its notes embed, each once'`. Two notes embed the same outside image, and one also embeds an image inside the folder (Review Focus 3). The result is one candidate, the outside image, whose source is the first note by path.
  - `syncCompanions`: `'a folder over the scan limit offers nothing'`. 501 notes give `[]`.
  - `syncCompanions`: `'later folder embeds go only to the folder leads'`. `grantFrom` is filtered to `folderLeads`.
  - `syncRootActions`: `'folder invite splits the folder and each ticked companion, then invites once with their roots'`. `api.invite` is called once with the folder's new root id and both companion root ids.
  - `syncRootActions`: `'a source note moved out of the folder before Invite shares nothing'` (Review Focus 4). It throws `The shared note changed`, and no `invite` or `splitRoot` follows.
  - `syncRootActions`: `'a folder lead group folder keeps its full name'`. `v1.2 notes` gives `Shared with me/Owner · v1.2 notes`.
  - `shareModal`: `'a folder lists the files its notes use'`. The title is `Also share 1 image its notes use`.
- [ ] **Step 2: Run** `scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/syncCompanions.test.ts tests/syncRootActions.test.ts tests/shareModal.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `main.companionSource`, add a `primary.kind === 'folder'` branch. It lists `.md` files at or below `primary.path` (stopping past `FOLDER_SCAN_LIMIT`). For each note, it builds the same per-note `noteCheck` the note branch uses (index, revision, `verifiedLinks`, `matchesNoteText`, `matchesSavedText`), then calls `folderCompanions`. `grant` calls `shareCompanions(leadRootId, items)`.
  - In `primarySplit`, accept `kind === 'folder'`. Each item's source must still match its note node (`matchesNode(engine, source, 'note')`) with a vault path at or below the pinned folder path, and each file's path must stay outside it.
  - In `shareCompanions`, accept a source whose root is `leadRootId` or mounted (through `mount.parentRootId`, transitively) under it.
  - In `groupFolder`, strip the extension only for a file lead.
- [ ] **Step 4: Run** the step 2 command plus `tests/finalReview.test.ts`. Expected: PASS.
- [ ] **Step 5: Measure the bundle.** Run `scripts/plugin.sh --filter @akashic-records/obsidian-plugin build`. Expected: passes the 900,000 B guard. If it fails, stop and ask the owner (Global Constraints).
- [ ] **Step 6: Commit** `plugin: sharing a folder offers the files its notes embed from outside it (beta.5 D2)`.

### Task 6: Live e2e, docs, gate

**Files:**
- Modify: `plugins/core/tests/e2e/sharing.test.ts`, `plugins/core/tests/e2e/nesting.test.ts`, `docs/test-matrix.md` (new §15), `docs/release-notes/0.7.0-beta.5.md` (create), `HANDOFF.md` (top block)

- [ ] **Step 1: Write the live tests:**
  - `sharing`: `'the owner feed hears a recipient leave'`. The owner's account feed receives `root.updated` for the root after the recipient's Leave, and the people count drops to 1.
  - `nesting`: `'a folder invite carries an outside image and the recipient resolves the embed'`. After acceptance, the recipient holds the image root in the same `Shared with me/<owner> · <folder>/` group.
- [ ] **Step 2: Run** `E2E_CPUS=0.5 E2E_SUITES="sharing nesting" scripts/e2e.sh`. Expected: PASS. Record pass counts in the ledger.
- [ ] **Step 3: Docs.**
  - test-matrix §15 lists device rows F1 (badge drops after Leave and appears after a folder acceptance, without a restart), F2 (folder share brings an outside image, which renders for the recipient) and F3 (raised person: Viewer works, no Remove while the folder grants access). It also has the deployment row "paired roll, no migration, public API revision unchanged".
  - The release notes cover the three user-facing changes in the beta.4 notes' style.
  - The HANDOFF top block is updated.
- [ ] **Step 4: Full gate.** `ch run scripts/check.sh`. Expected: `all gates passed`.
- [ ] **Step 5: Commit** `docs: beta.5 device-check fixes — test matrix §15, release notes, handoff`.
