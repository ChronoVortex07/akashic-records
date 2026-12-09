# Design: panel sections and Share dialog width for plugin beta 0.6.0-beta.3

Status: **DRAFT, awaiting owner approval** (2026-12-09). It follows `docs/superpowers/specs/2026-12-09-3r1-fixes-design.md`
(F3 and F8) and changes only the plugin.

## 1. Intent

The owner signed off the `0.6.0-beta.2` device rows F1–F8 on 2026-12-09 and gave two more findings. The F3 behaviour,
where collapsed sections jump to a dock at the bottom, feels abrupt. The owner wants it smoother: sections keep their
place, and expanding one grows it into the free space. The Share dialog also leaves an empty strip on its right.

## 2. Scope

| # | Owner's finding | Root cause found | Fix |
|---|---|---|---|
| G1 | Share dialog: a lot of empty margin on the right | `.akashic-share` fixes the content at `min(30rem, 100%)` inside Obsidian's modal frame, which keeps its own `--dialog-width` (560 px) | Size the **frame** (a class on `modalEl`) to fit the content, and let the content fill it. Phone layout unchanged |
| G2 | Panel: instead of collapsed sections moving to the bottom, expanding a section maximises it with an animation, pushing the sections below it to the bottom. Several expanded sections share the height equally by default and can be resized | F3 split the sections into an open stack and a bottom dock. The panel also rebuilds its whole DOM on every UI change (several per second during transfers), so a transition or a drag would restart on each tick | See §4 |

**Non-goals:** the Share dialog's title naming the clicked note or folder. In 3R-1 every Share button shares the whole
Akashic folder, so that title would misstate what Invite grants. **Owner ruling 2026-12-09:** the title switches to the
clicked item in 3R-2, when Share becomes per item. Also not in scope: any server, schema or gateway change; Windows and
iPhone device rows (owner ruling).

**Anti-goals:** helper or explanatory text (owner ruling 2026-12-07). Losing a drag, focus or scroll position because a
transfer tick re-rendered the panel. Motion for users who asked their system for reduced motion.

## 3. Approaches (owner picked A, 2026-12-09)

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | The layout engine sizes the sections. Each open section is a flex item whose `flex-grow` is its weight (1 by default); a collapsed section is its header alone. Expanding and collapsing animate `flex-grow` with a CSS transition; the handle between two open sections moves weight between them | Small, no new library, identical on desktop, iPad and Android; reduced motion is one media query |
| B | Code computes every section's pixel height and animates it frame by frame (VS Code's split view) | Exact control (minimum sizes, snap-to-collapse), but several times the code and tests for nothing the owner asked for |

Both need the same groundwork: section elements that persist across updates.

## 4. Panel behaviour (G2)

```
 nothing open         Transfers open        People open           Transfers + People open
 ┌───────────────┐    ┌───────────────┐     ┌───────────────┐     ┌───────────────┐
 │ › Transfers 2 │    │ ⌄ Transfers 2 │     │ › Transfers 2 │     │ ⌄ Transfers 2 │
 │ › Invitations │    │  report.pdf   │     │ › Invitations │     │  report.pdf   │
 │ › People · SN │    │  lecture.mp4  │     │ ⌄ People · SN │     │  ════════════ │ ← handle
 │               │    │               │     │  Owner (you)  │     │ › Invitations │
 │               │    │ › Invitations │     │  Zedong Lin   │     │ ⌄ People · SN │
 │               │    │ › People · SN │     │  [ Share ]    │     │  Owner (you)  │
 ├───────────────┤    ├───────────────┤     ├───────────────┤     ├───────────────┤
 │ Storage       │    │ Storage       │     │ Storage       │     │ Storage       │
 │ Account bar   │    │ Account bar   │     │ Account bar   │     │ Account bar   │
 └───────────────┘    └───────────────┘     └───────────────┘     └───────────────┘
```

Decided by the owner:
- Sections never change order (Transfers, Invitations, People). Expanding a section grows it, with an animation, into the
  free space; collapsed headers above it stay at the top and those after it end up at the bottom.
- Several open sections share the height equally by default and can be resized.

My calls:
- With nothing open, the headers stack at the top.
- A drag handle sits between each open section and the nearest open section above it, even when a collapsed header lies
  between them. Dragging moves height between those two only. It shows as the existing divider line, with a larger hit
  area on touch devices, the `row-resize` cursor, `role="separator"`, and arrow keys for keyboard use.
- While dragging, an open section never gets shorter than its header plus about two rows.
- A section you open joins at the average weight of the sections already open, so it gets an equal share without undoing
  your earlier resizing. Collapsing a section drops its weight.
- Each device remembers which sections are open (the existing `akashic-records-panel-collapsed` key, unchanged) and their
  weights (a new local-storage key; a missing or malformed value means equal).
- Each open section scrolls its own contents; its header stays visible at the top.
- The animation lasts about 200 ms, never runs when the panel first opens, and is off under `prefers-reduced-motion`.
- The collapsed Transfers header keeps its progress (`2 · 52%`), and People keeps its folder name (`· Study Notes`).
- The pending-setup block and the "Deleted Akashic folders" view are unchanged.

Constraints for the builder:
- The three section elements (header plus body) are created once per panel open. A UI change refreshes header text and
  body contents in place; it does not rebuild the stack. A transfer tick must not restart a running transition, end a
  drag in progress, steal focus from a header, or reset a section's scroll position.
- F3's `splitSections` and the bottom dock go away.

## 5. Verification

- Unit (vitest): open/close keeps the order; weight rules (equal default, average on open, drag clamps at the minimum,
  persistence, malformed storage); the same section elements survive a UI update; the share frame class is applied.
- Layout: signed-in screenshots from the headless Obsidian 1.15.1 lab (`lab-signed-in.sh`, desktop and 390 px phone)
  against `0.6.0-beta.2` as the control. They cover nothing open, each section alone, two and three open, after a
  drag, and the Share dialog with no right-hand gap.
- Whole tree: `ch run scripts/check.sh`.
- Device check: new test-matrix rows on Android and iPad, run by the owner on `0.6.0-beta.3`. §11 records F1–F8 as
  passed (owner sign-off 2026-12-09).
