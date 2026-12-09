# Design: 3R-1 fixes for plugin beta 0.6.0-beta.2

Status: **APPROVED by the owner on 2026-12-09** (mockups: "Looks right"; this document approved the same day). It follows
`docs/superpowers/specs/2026-12-07-akashic-folders-design.md` (3R) and changes only the plugin.
The mockups are on the canvas https://claude.ai/artifact/1d2XgwHQAK8HQjpKbLGj83 (private to the owner); their sources are in
`docs/superpowers/specs/2026-12-09-3r1-fixes-mockups/`.

## 1. Intent

The owner ran the 3R-1 device check on beta `0.6.0-beta.1` (Android and iPad) and reported on 2026-12-09 that "the tests
pass, but there's a few problems". Those problems are usability defects in the UI that 3R-1 introduced. This round fixes
them in a plugin-only beta so the owner's devices get them quickly, before 3R-2 starts.

## 2. Scope

**Goals** (F1–F8; each is the owner's finding, and the fix follows the approved mockups):

| # | Owner's finding | Root cause found | Fix |
|---|---|---|---|
| F1 | After an item is made local, the context menu has no way to make it Akashic again | A made-local item is excluded from its root, so `rootForPath` returns null and `menus.ts` falls back to the local items. `main.ts`'s `canMakeAkashic` then hides those too, because it refuses any path inside a folder root (making a nested root is 3R-2 work). The item ends up with no Akashic entries at all | On an item you made local, which means a path recorded in the registry's local items for a root, the menu offers **Make it an Akashic folder** (or **…file**). This puts the item back in the **same** root: the plugin removes its local exclusion and uploads it as new content. No new root is created and nothing is shared |
| F2 | On phones, the share and sync icons appear at the bottom of the screen, behind the navigation bar | `styles.css`'s `@media (max-width: 600px)` rule sets `.akashic-note-header` to `position: static`. The group is appended to the end of `view.containerEl`, so it renders after the note | On phones the state icon, the people avatars and Share go in the note's **title bar at the top**, beside More options, as the approved 3R `PhoneNote` mockup shows. A narrow pane on desktop or tablet must never push the group below the note either |
| F3 | Transfers, Invitations and People should collapse; collapsed sections go to the bottom and open ones align to the top | The sections are not collapsible | Each section header becomes a toggle (chevron, title, count). Open sections stack at the top in their usual order (Transfers, Invitations, People). Collapsed headers stack at the bottom in the same order, just above Storage and the account bar. A collapsed Transfers header also shows overall progress (`2 · 52%`) |
| F4 | Tapping a person under People should bring up their access controls | People rows are plain text | For an owner or manager, tapping a person (other than the owner or yourself) opens a menu: Viewer, Editor and Manager, with the current role ticked, then **Remove access**. These use the existing `setRole` and `removePerson` routes. Everyone else sees plain rows |
| F5 | The Share button blends in | The panel's `Share…` is a plain button | It becomes a full-width accent (`mod-cta`) button with the share icon |
| F6 | On iPad the device name is right-aligned under the account name, and the account bar should sit lower | `.akashic-panel-value` (`margin-inline-start: auto`) is reused on the device line inside the column-direction identity block. The panel is not a full-height column, so `margin-top: auto` on the account bar does nothing | The name and device line up on the left. The panel becomes a full-height column, with Storage and the account bar pinned to the bottom |
| F7 | The PNG, JPEG and MP4 tags in the file explorer are not aligned | Obsidian 1.15.1 right-aligns the tag (`.tree-item-flair-outer { margin-inline-start: auto }`). Our badge is appended after it with its own `margin-inline-start: auto`, so the free space is split between the two and each tag floats by a different amount | In a vault that holds Akashic items, every row's extension tag sits in one column, local rows included, and the sync badge sits in a fixed-width column at the right edge |
| F8 | Lay out the Share screen like Google Docs: less space for text, cleaner. Declined people go under a collapsible list | ShareModal is built from Obsidian `Setting` rows, which reserve half the width for the name and description | Compact layout as in the mockups. The email box, role picker and Invite sit on one line (stacked on a phone). Under **People with access**, each row has an avatar, the name with the email underneath, and the role on the right. A role opens Viewer, Editor and Manager, then **Remove access**. The owner row shows "Owner" and can't be changed. Pending invitations are rows marked "Pending"; their menu offers only **Withdraw invitation**. **Declined · N** starts collapsed, and its rows are read-only. **Done** closes the dialog |

**Non-goals:** making the panel's People and Share act on the current *file* (owner ruling below: 3R-2); Copy link and
General access (3B); changing an invitation's role (the server has no route for it); re-inviting a declined address
from its row (the owner can invite it again from the email box); any server, schema or gateway change; Windows and
iPhone device rows (owner ruling).

**Anti-goals:** helper or explanatory text anywhere (owner ruling 2026-12-07). Any regression in 3R-1's
sync or data-safety behaviour: F1 must never upload into a root the user can no longer edit, and never overwrite a
server item.

## 3. Approaches (owner picked A, 2026-12-09)

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | Ship F1–F8 now as plugin-only beta `0.6.0-beta.2`, with no server roll. The panel becomes per-file as part of 3R-2 | Quick and low-risk; the owner gets the fixes in one short round. The panel still covers a whole Akashic folder until 3R-2 |
| B | Fold F1–F8 into 3R-2 and ship one beta with one device check | Fewer betas, but the fixes reach devices much later |

**Owner ruling (2026-12-09):** the Akashic panel's sharing should be for the file currently open, not the whole vault.
Sharing one file inside an Akashic folder is 3R-2's split, so this moves to 3R-2. In 3R-2 the panel's People shows who
can reach the current note, including access inherited from its folders, and its Share shares that note.

## 4. My calls (shown on the canvas stickies; the owner approved the mockups with them)

- Sharing outcomes ("Invitation sent", "Removed Ben") become one Obsidian notice instead of status text inside the
  dialog. Errors stay inline under the email box. Controls stay disabled while a change is saving (3A rule).
- Until 3R-2, the People header names the Akashic folder it covers (`People · Physics 2026`). That label states what the
  section covers rather than explaining anything, so the no-helper-text ruling allows it.
- Each device remembers which sections are open or collapsed (`app.saveLocalStorage`). By default all are open.
- Tapping a person is offered only when the current role can manage (owner or manager), never on the owner row or your
  own row. The server stays the authority, and a refused change shows one notice and reloads the list.
- F1 takes the item back as **new content**. The copy trashed by Make local stays in server trash for 30 days, so its
  history is still restorable from there. The menu entry appears only on the item that was made local, not on things
  inside it, because those come back with it. It requires editor or higher on the root and goes through the same
  vault-wide reservation and name-collision rules as any local create.
- The F1 label matches the item's kind: "Make it an Akashic folder" for a folder, "Make it an Akashic file" for a file.
  The same fix applies to ordinary local files outside any root, which currently also say "folder".
- F2: on phones, use Obsidian's public `ItemView.addAction` header actions or an equivalent placement inside the view
  header. On tablets and desktop the approved floating group stays, but a narrow pane must never move it below the
  note.

## 5. Verification

- Unit tests for each behaviour. F1: menu entries for recorded local items only; the exclusion is removed and the item
  is uploaded into the same root; refused for viewers. F3: toggle, dock order, and persistence. F4: menu offered only to
  managers, and it calls the right routes. F8: row model, the declined count and collapse, pending-row actions, and
  notices on outcomes. Run `plugins/core/scripts/plugin.sh check` (lint, `tsc -p tsconfig.test.json`, tests, build,
  packaging), then `ch run scripts/check.sh` on the branch head.
- Layout (F2, F3, F5, F6, F7, F8): screenshots from the headless Obsidian 1.15.1 lab
  (`/srv/dev/archives/akashic-obsidian-lab/`). Take them at desktop width and with `app.emulateMobile(true)` at phone
  width, released `0.6.0-beta.1` first as the positive control, then the fix, and compare each against the mockups.
- Device check: new test-matrix rows F1–F8 on Android and iPad, run by the owner on `0.6.0-beta.2`, with server
  evidence where a row touches the server (F1 upload and audit, F4 role change, kick, removal).

## 6. Left to the builder

Module structure (for example, splitting the panel sections into components), CSS class names, how F7 reserves the
badge column (a CSS-only approach is preferred), the exact header-action mechanics for F2, and the test seams.

## 7. Carried over

The 3R-1 deferred list in HANDOFF.md §0b stays deferred. The controller still owes the server evidence for the owner's
3R-1 device check (§10 R1–R10, owner-reported pass on 2026-12-09) and records it before this beta's check.
