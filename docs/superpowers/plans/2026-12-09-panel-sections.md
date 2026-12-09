# Panel sections and Share frame (plugin beta 0.6.0-beta.3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the empty strip on the Share dialog's right (G1). Make the Akashic panel's sections keep their order and
share the free height with an animation and drag handles (G2).

**Architecture:** G1 is one class on Obsidian's modal frame plus CSS. For G2, a pure layout model in `panelSections.ts`
(weights normalised to a mean of 1, a pair resize, and the partner of each handle) replaces F3's open/dock split. The
panel stops rebuilding its DOM on every UI change: a signed-in skeleton (body, three persistent panes, Storage, account
bar) is built once, and each change refreshes contents in place. Each open pane's `flex-grow` is its weight, set
through the CSS variable `--akashic-section-weight`. Expanding and collapsing animate `flex-grow` with a CSS
transition. Handles between open panes move weight between two panes.

**Tech Stack:** unchanged (TypeScript 6.0.3 plugin, vitest + happy-dom, Obsidian typings pinned to 1.11.4; no new
dependencies).

**Spec:** `docs/superpowers/specs/2026-12-09-panel-sections-design.md` (owner-approved 2026-12-09). F3 and F8 in
`docs/superpowers/specs/2026-12-09-3r1-fixes-design.md` still hold, except where this spec replaces them.

**Branch:** `panel-sections` (from `main` `660996d`; design commits `03c571d`, `909e932`).

## Global Constraints

- **Plugin only.** Nothing under `backend/`, `services/` or `packages/` changes; no contract, schema or gateway change.
- Public API in the pinned `obsidian.d.ts` (1.11.4) only. No `element.style` writes: dynamic values go through
  `el.setCssProps({ '--akashic-section-weight': … })`, and everything else through classes in `plugins/core/styles.css`.
  Use popout-safe globals (`el.doc`, `el.win`), never bare `document` or `window`. Lint must report 0 errors.
- **No helper text** (owner ruling). The only new user-facing string is the handle's `aria-label`, `Resize`.
- Section order is always Transfers, Invitations, People (`PANEL_SECTION_ORDER`).
- The existing key `akashic-records-panel-collapsed` keeps its format (an array of collapsed ids). Weights go under the
  new key `akashic-records-panel-weights`, stored as an object `{ [id]: number }` for open panes only.
- Animation: `flex-grow 200ms ease`. It is off under `@media (prefers-reduced-motion: reduce)` and while dragging. It
  never runs when the panel first opens: classes and weights are set in the same turn the panes are created, so the
  browser has no earlier style to transition from.
- Pane header height is fixed: `--akashic-section-header: 2rem`, or `2.75rem` under `body.is-mobile`. The drag minimum
  for an open pane is its measured header height plus `MIN_PANE_BODY_PX = 56`.
- Commands run in containers. Focused tests:
  `ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run tests/<file>"`. Gate:
  `ch run "scripts/plugin.sh check"` (lint, `tsc -p tsconfig.test.json`, tests, build, packaging, bundle guard). Finish
  every task with the full gate.
- New files get `a+r` (the server's umask leaves 0660).

## Review Focus

1. **A transfer tick arrives during a drag or an animation.** This happens constantly while syncing. The drag keeps
   following the pointer, and no transition restarts. Owned by Task 4 (`a UI update during a drag keeps dragging`) and
   Task 3 (`panes survive a UI update`).
2. **An open pane is scrolled when an update refreshes its rows.** In a real browser, emptying a container clamps its
   `scrollTop` to 0, so a naive refresh jumps the list back to the top. Owned by Task 3 (`keeps a pane's scroll
   position across an update`, with a clamping `scrollTop` as a positive control).
3. **Stored layout is junk, from an older build, or names a pane as open with no weight.** The panes fall back to
   equal heights. Owned by Task 2 (`parseWeights` cases) and Task 3 (`ignores invalid weight storage`).
4. **The Deleted Akashic folders view opens and closes, or the account signs out and back in.** The panes hide, then
   return with the same open set and weights; signing out rebuilds the skeleton. Owned by Task 3 (`Deleted view hides
   the panes and Back restores them`, `sign-out then sign-in rebuilds the skeleton`).
5. **The panel is too short for every open pane** (phone landscape, a short split): each pane keeps at least its
   header, and Storage and the account bar stay pinned. CSS `min-height` covers this; Task 5 verifies it in the lab at
   390 × 480.

---

### Task 1: G1 — the Share dialog frame fits its content

**Files:**
- Modify: `plugins/core/src/ui/ShareModal.ts` (`onOpen`)
- Modify: `plugins/core/styles.css` (`.akashic-share` block, ~146–151)
- Modify: `plugins/core/tests/stubs/obsidian.ts` (`Modal`: add `modalEl`, built the same way as `contentEl`)
- Test: `plugins/core/tests/shareModal.test.ts`

**Interfaces:** none shared.

- [ ] **Step 1: Write the failing test** `marks the modal frame so it can fit the content`. Open a `ShareModal` and assert
  `modal.modalEl.cls` contains `akashic-share-modal`.
- [ ] **Step 2: Run it.** Expect FAIL (`modalEl` undefined).
- [ ] **Step 3: Implement.** In `onOpen`, add `this.modalEl.addClass('akashic-share-modal')`. CSS:
  `body:not(.is-phone) .modal.akashic-share-modal { --dialog-width: <30rem plus the modal's horizontal padding> }`.
  Obsidian 1.15.1 sets `--dialog-width: 560px` on desktop, and phones keep its own `100vw`, so the rule must not match
  phones. Change `.akashic-share` from `width: min(30rem, 100%)` to `width: 100%`. Read the modal's padding variable
  from Obsidian's stylesheet in the lab image (`grep -a` over `/opt/obsidian/resources/obsidian.asar`) rather than
  guessing.
- [ ] **Step 4: Run** the focused test, then the gate. Expect PASS. The measured gap is proven in Task 5.
- [ ] **Step 5: Commit** `plugin UI: Share dialog frame fits its content (G1)`.

### Task 2: G2 layout model — weights, pair resize, handle partner

**Files:**
- Modify: `plugins/core/src/ui/panelSections.ts` (remove `splitSections`; keep `PanelSectionId`, `PANEL_SECTION_ORDER`,
  `PANEL_SECTIONS_KEY`, `parseCollapsed`)
- Create: `plugins/core/tests/panelSections.test.ts`

**Interfaces — Produces:**
```ts
export const PANEL_WEIGHTS_KEY = 'akashic-records-panel-weights';
export const MIN_PANE_BODY_PX = 56;
export type SectionWeights = ReadonlyMap<PanelSectionId, number>;
/** Strict: a plain object whose keys are all known ids and whose values are all finite and > 0; anything else → empty. */
export function parseWeights(raw: unknown): Map<PanelSectionId, number>;
/** Keeps only `open` ids (missing → 1) and scales them to a mean of 1. Empty `open` → empty map. */
export function normalizeWeights(weights: SectionWeights, open: ReadonlySet<PanelSectionId>): Map<PanelSectionId, number>;
export function weightsToStorage(weights: SectionWeights): Record<string, number>;
export interface PaneMeasure { weight: number; height: number; min: number }
/** Moves `delta` px from `below` to `above` (negative moves the other way). Keeps the pair's total weight and total
 *  height; clamps so each pane keeps at least its `min`; returns new weights proportional to the new heights. If the
 *  pair is shorter than both minimums, it returns the old weights. */
export function resizePair(above: PaneMeasure, below: PaneMeasure, delta: number): { above: number; below: number };
/** The nearest open pane before `section` in PANEL_SECTION_ORDER; null when `section` is collapsed or none is open above it. */
export function handlePartner(open: ReadonlySet<PanelSectionId>, section: PanelSectionId): PanelSectionId | null;
```

- [ ] **Step 1: Write the failing tests** (use `toBeCloseTo` for weights):
  - `normalizeWeights(new Map(), {transfers})` → `{transfers: 1}`.
  - `normalizeWeights({transfers: .6, people: 1.4}, {transfers, invitations, people})` → `.6, 1, 1.4`.
  - `normalizeWeights({transfers: .6, invitations: 1, people: 1.4}, {transfers, invitations})` → `.75, 1.25`.
  - `normalizeWeights(anything, ∅)` → empty.
  - `parseWeights` returns empty for `null`, `42`, `'{'`, `[]`, `{bogus: 1}`, `{transfers: 2, bogus: 1}`,
    `{transfers: 0}`, `{transfers: -1}`, `{transfers: 'x'}`, `{transfers: Infinity}`; and
    `{transfers: 2, people: .5}` → that map.
  - `resizePair({weight 1, height 200, min 80}, {1, 200, 80}, 50)` → `{1.25, .75}`; delta `500` → `{1.6, .4}`;
    delta `-500` → `{.4, 1.6}`; heights `{100, 50}` with mins `80, 80` → the old weights.
  - `handlePartner`: open `{transfers, people}`, `people` → `transfers`; open `{transfers, invitations, people}`,
    `people` → `invitations`; open `{people}`, `people` → null; `invitations` collapsed → null; `transfers` → null.
  - `weightsToStorage` round-trips through `parseWeights`.
- [ ] **Step 2: Run** `tests/panelSections.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** the functions above. Leave `splitSections` in place until Task 3 removes its last caller.
- [ ] **Step 4: Run** the focused test, then the gate. Expect PASS.
- [ ] **Step 5: Commit** `plugin UI: panel layout model — weights, pair resize, handle partner (G2)`.

### Task 3: G2 panel — persistent skeleton, panes in fixed order, animated expand

**Files:**
- Modify: `plugins/core/src/ui/AkashicPanel.ts` (`render`, `renderSignedIn`, the three section renderers,
  `collapsibleSection`, `renderSectionToggle`, `toggleSection`, `renderStorage`, `renderAccountBar`; remove
  `sectionFocusTarget` and the dock)
- Modify: `plugins/core/src/ui/panelSections.ts` (delete `splitSections`)
- Modify: `plugins/core/styles.css` (panel block ~370–467: remove `.akashic-panel-dock*`, add the pane rules)
- Modify: `plugins/core/tests/stubs/obsidian.ts` (`FakeEl`: `cssProps: Record<string, string>` + `setCssProps`)
- Create: `plugins/core/tests/realDom.ts`: `installObsidianDomShim(): void`, which is `uiFocus.test.ts`'s `beforeAll`
  prototype shim moved here, plus `setCssProps` (via `style.setProperty`) and `doc`/`win` getters. Also
  `plugins/core/tests/panelPanes.test.ts` (`// @vitest-environment happy-dom`)
- Test: `plugins/core/tests/akashicPanel.test.ts` (replace the four F3 dock tests); `plugins/core/tests/uiFocus.test.ts`
  (uses the shared shim; its first test now expects the **same** toggle element)

**Interfaces:**
- Consumes (Task 2): `parseWeights`, `normalizeWeights`, `weightsToStorage`, `PANEL_WEIGHTS_KEY`.
- Produces (for Task 4): DOM `div.akashic-panel-panes` > `section.akashic-panel-pane[data-section=<id>]` (class
  `is-open` when open) > `button.akashic-panel-section-toggle` + `div.akashic-panel-pane-body`. These pane names avoid
  `.akashic-panel-section`, which the pending-setup and Deleted blocks still use. Private state Task 4 reads:
  `openSections: Set<PanelSectionId>`, `weights: Map<PanelSectionId, number>`, `panes: Map<PanelSectionId, PaneEls>`,
  `applyLayout(): void` (sets `is-open`, `aria-expanded`, the chevron and the weight CSS variable on every pane), and
  `saveLayout(): void` (writes both keys).

Behaviour:
- `render()` builds a skeleton once per account kind. Signed out, it rebuilds the sign-in page wholesale, as today.
  Signed in, it builds header, `.akashic-panel-body` (a pending-setup slot, `.akashic-panel-panes`, a Deleted slot),
  `.akashic-panel-storage` and `.akashic-panel-account`. Later renders refresh in place. In each pane, update the
  header's context and count text and refill the body, saving `scrollTop` before emptying it and restoring it after.
  Storage and the account bar empty and refill their own elements.
- In the Deleted view, `.akashic-panel-panes` gets `is-hidden` and the Deleted slot is filled. Back reverses both.
- Toggling a pane flips its id in `openSections`, recomputes `weights` with `normalizeWeights`, then calls
  `applyLayout()`, `saveLayout()` and a render. Focus stays on the same toggle element without any focus bookkeeping.
- CSS: `.akashic-panel-panes { flex: 1; min-height: 0; display: flex; flex-direction: column }`.
  `.akashic-panel-pane { flex: 0 1 0px; min-height: var(--akashic-section-header); overflow: hidden; display: flex;
  flex-direction: column; transition: flex-grow 200ms ease }` and
  `.akashic-panel-pane.is-open { flex-grow: var(--akashic-section-weight, 1) }`. The toggle's height is
  `var(--akashic-section-header)`. `.akashic-panel-pane-body { flex: 1; min-height: 0; overflow-y: auto }`. Add the
  reduced-motion rule and `.akashic-panel-panes.is-hidden { display: none }`.

- [ ] **Step 1: Write the failing tests** (FakeEl, `akashicPanel.test.ts`):
  - `panes keep their order and toggle in place`: the three panes in the panes container are always titled
    `Transfers, Invitations, People`. Collapsing People keeps the order; its pane loses `is-open`, `aria-expanded` is
    `'false'` and the chevron is `chevron-right`. `saveLocalStorage` is last called with `(PANEL_SECTIONS_KEY,
    ['people'])` and `(PANEL_WEIGHTS_KEY, {transfers: 1, invitations: 1})`. The root's children are `header, body,
    storage, account`.
  - `restores open panes and weights per device`: local storage `PANEL_SECTIONS_KEY → ['invitations']` and
    `PANEL_WEIGHTS_KEY → {transfers: .5, people: 1.5}` → Transfers `cssProps['--akashic-section-weight'] === '0.5'`, People `'1.5'`, Invitations not
    `is-open`.
  - `ignores invalid weight storage`: weights `{bogus: 1}` with nothing collapsed → all three weights `'1'`.
  - `opening a pane joins at an equal share`: start `{transfers: .5, people: 1.5}` with Invitations collapsed, open
    Invitations → `.5, 1, 1.5`.
  - Keep `collapsed Transfers shows count and progress` (`2 · 52%`), now read from the Transfers pane header.
  - `Deleted view hides the panes and Back restores them`; `sign-out then sign-in rebuilds the skeleton`.
- [ ] **Step 2: Write the failing happy-dom tests** (`panelPanes.test.ts`, plus the changed focus test in `uiFocus.test.ts`):
  - `panes survive a UI update`: capture each pane `section` and toggle element, `emit()` twice → all `toBe` the
    captured ones.
  - Change the existing toggle-focus test to expect the same element with focus kept after collapse and expand.
  - `keeps a pane's scroll position across an update`: on the People pane body, define a `scrollTop` property whose
    setter stores `0` whenever the element has no child elements (this mimics the browser clamp). Set it to `40`,
    `emit()`, and expect `40`. First run it against a refresh without save/restore and see it fail (positive control).
- [ ] **Step 3: Run** both files. Expect FAIL.
- [ ] **Step 4: Implement** the behaviour above and delete `splitSections`.
- [ ] **Step 5: Run** the focused tests, then the gate. Expect PASS.
- [ ] **Step 6: Commit** `plugin UI: panel panes keep their order and share the height; skeleton survives updates (G2)`.

### Task 4: G2 drag handles

**Files:**
- Modify: `plugins/core/src/ui/AkashicPanel.ts` (create the handles with the skeleton; `applyLayout` updates them)
- Modify: `plugins/core/styles.css`
- Test: `plugins/core/tests/panelPanes.test.ts` (happy-dom; pointer and keyboard events)

**Interfaces:**
- Consumes: Task 2 `resizePair`, `handlePartner`, `MIN_PANE_BODY_PX`; Task 3 `panes`, `openSections`, `weights`,
  `applyLayout`, `saveLayout`.

Behaviour:
- Two persistent handles, `div.akashic-panel-sash[data-section=invitations|people]`, sit in `.akashic-panel-panes`
  directly before their pane. A handle is active (`is-active`) when
  `handlePartner(openSections, its section) !== null`. An active handle has `role="separator"`,
  `aria-orientation="horizontal"`, `aria-label="Resize"`, `tabindex="0"` and `aria-valuenow`, which is the partner's
  share of the pair as a rounded percent. An inactive handle has `aria-hidden="true"` and no tabindex.
- Pointer: `pointerdown` on an active handle measures both panes (`getBoundingClientRect().height`; the minimum is the
  toggle's measured height plus `MIN_PANE_BODY_PX`) and adds `is-resizing` to the panes container. It then listens
  for `pointermove`, `pointerup` and `pointercancel` on `handle.doc`. Each move applies
  `resizePair(partner, below, clientY - startY)` against the measurements taken at the start, then `applyLayout()`.
  Up or cancel removes the listeners and `is-resizing`, then calls `saveLayout()`.
- Keyboard: ArrowUp and ArrowDown move by ∓16 px through the same `resizePair`, then `applyLayout()` and
  `saveLayout()`.
- A UI update during a drag touches neither the handles nor the drag state.
- CSS: the handle is `flex: none; height: var(--border-width); background: var(--background-modifier-border);
  position: relative`. Its hit area is `::before { position: absolute; inset: -4px 0 }`, or `-10px 0` under
  `body.is-mobile`. An active handle gets `cursor: row-resize; touch-action: none`, and the accent colour on hover,
  focus-visible and while dragging. Add
  `.akashic-panel-panes.is-resizing .akashic-panel-pane { transition: none }`.

- [ ] **Step 1: Write the failing tests** (stub `getBoundingClientRect` on the two panes and their toggles with
  `vi.spyOn`; dispatch `PointerEvent`/`KeyboardEvent`):
  - `dragging a handle moves height between its two panes`: all open, each pane 200 px high with a 32 px header. Drag
    the People handle (partner Invitations) up 50 px → Invitations `'0.75'`, People `'1.25'`, Transfers `'1'`. On
    `pointerup`, `saveLocalStorage(PANEL_WEIGHTS_KEY, …)` gets those values, and `is-resizing` is set during the drag
    and cleared after.
  - `a handle pairs with the nearest open pane above`: Invitations collapsed → the People handle is active, its partner
    is Transfers, and the Invitations handle has `aria-hidden="true"` and no tabindex.
  - `the drag stops at the minimum`: a drag of −1000 px leaves the partner at 32 + 56 = 88 px, i.e. weights
    `88/400 × 2` and the rest.
  - `a UI update during a drag keeps dragging`: pointerdown, `emit()`, then pointermove → weights still change, and the
    handle element is the same object.
  - `arrow keys resize`: ArrowDown on the People handle → the partner grows by 16 px worth of weight, and the layout is
    saved.
- [ ] **Step 2: Run** `tests/panelPanes.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the focused test, then the gate. Expect PASS.
- [ ] **Step 5: Commit** `plugin UI: drag handles between open panel panes (G2)`.

### Task 5 (controller): proof in real Obsidian, gate, docs

**Files:**
- Create: `docs/release-notes/0.6.0-beta.3.md`
- Modify: `docs/test-matrix.md` (§11: F1–F8 passed on the owner's sign-off, 2026-12-09; new §12 with rows G1, G2a–G2e)
- Modify: `HANDOFF.md`
- Lab scripts go in `/srv/dev/archives/akashic-obsidian-lab/` (outside the repo).

- [ ] **Step 1: Signed-in lab, control first.** Run `lab-signed-in.sh` with `0.6.0-beta.2`, then with the branch build,
  on desktop and on a 390 px phone (`app.emulateMobile(true)`). Over CDP, measure the Share dialog: the gap from the
  Invite button's right edge to the frame must equal the gap from the frame's left edge to the email box, ±2 px. The
  control must fail this check.
- [ ] **Step 2: Panel states.** Take screenshots with nothing open, each pane alone, two open, three open, and after
  a CDP mouse drag on a handle. Capture a frame about 100 ms into an expand (mid-animation proof). With
  `Emulation.setEmulatedMedia` reduced motion on, the pane's computed `transition-duration` is `0s`. At
  390 × 480 with all three open, every header is visible and Storage and the account bar stay pinned.
- [ ] **Step 3: Live tick.** While a large upload is running, read an open pane's `scrollTop` and a running drag
  across several transfer ticks. Both hold.
- [ ] **Step 4: Gate.** Run `ch run scripts/check.sh` on the branch head. All green.
- [ ] **Step 5: Docs** (release notes in plain language, the §11 sign-off, §12 device rows for Android and iPad
  including a touch drag in the right sidebar drawer, HANDOFF). Commit. Merging, pushing,
  `scripts/release.sh --beta 0.6.0-beta.3` and the device check each need the owner's approval.
