# Design: Akashic folders and files — milestone 3, redesigned (3R)

Status: **APPROVED by the owner 2026-12-07** ("Looks right"). Supersedes stage 3C of
`docs/superpowers/specs/2026-12-05-m3-sharing-design.md` and changes how 3A's whole-vault binding works; 3B (links,
web reader, web makeover) follows this redesign and builds on it. UI mockups (owner-approved 2026-12-07): the canvas
https://claude.ai/artifact/QrXGYJD43G7VeE38PJonS6 (private to the owner) and its sources in
`docs/superpowers/specs/2026-12-07-akashic-folders-mockups/` (one HTML file per screen, inline styles; the numbered
legend is in that folder's README).

## 1. Intent

**(owner)** Replicate the Google Drive + Google Docs ecosystem inside Obsidian: how Drive shares files and how Docs edits
across devices and people. The owner's reasons, from the 3A device check (2026-12-07):

- Sharing a whole vault does not fit how people work: they share **a few files or a group of files**, not their stash.
- People need to **navigate files from different people in one vault**, without creating a vault per person.
- Syncing a vault with large files **takes long, shows no progress, and blocks live-edit syncs while it runs.**
- Sync status is **hidden in settings**; it belongs in the places people already look: the sidebar, the top-right of a
  note, the file explorer.

So sync and sharing move from "this Obsidian vault is a server vault" to **Akashic folders and files**: a special kind of
folder or file that can live anywhere inside an ordinary vault, next to ordinary local files.

## 2. Goals, non-goals, anti-goals

**Goals**

1. Any folder or file in a vault can be made Akashic; Akashic items sync to the owner's devices and can be shared.
   A vault share is just a folder share. Files outside Akashic items never leave the device.
2. Sharing works on Akashic folders **and single files**, with the existing roles; access flows down a folder.
3. Things shared with you appear in your own vault (first under `Shared with me/`) and can be placed anywhere.
4. Akashic items can be moved and organised freely without breaking sync; moves that change who has access ask first.
5. Downloads follow per-folder modes (§5.6); large files never hold up note text or live edits, and progress is visible.
6. Sync and sharing state is visible in the explorer, the note header, the status bar and an Akashic sidebar panel
   (mockups); settings keep only sign-in, server and device options.
7. Existing data and devices carry over with no loss (§8).

**Non-goals (this redesign)**: read-only links and the web reader (3B, next); browser editing (never); comments;
end-to-end encryption; shared drives owned by a team; a desktop-OS file-system mount.

**Anti-goals — a failure even if it technically works**

- Any path by which one person's action, an old client, a split or a migration **deletes or overwrites** someone's
  notes or files (every such path must fail safe: refuse, keep both, or move to trash with history).
- Leaking that items exist or changed in parts of a tree a person cannot see (no feed gaps, counts, names or timing).
- A flood of notifications; helper text cluttering the UI (owner ruling: none in any design).
- Note editing that waits on a file transfer.

## 3. Constraints

- **Obsidian has no public hook to stop a drag or a rename.** The plugin learns of a move after it happened
  (`vault.on('rename')`). Every "ask before" in this design is "ask right after, offer to move it back".
- Obsidian indexes what is on disk: a placeholder note (no text yet) is invisible to search, backlinks, graph and tags.
- Directory policy: no self-updating code; no private API (core file-menu items cannot be removed — 3A ruling R19 stands).
- Mobile Obsidian has no status bar; the iPad and Android are the device-check platforms (Windows/iPhone skipped by
  owner ruling).
- Server: one Python system of record + the Hocuspocus relay, single host, SQLite; the security baseline of the
  platform design (server-enforced permissions with mutation-checked tests, audit log, rate limits, 30-day trash,
  version history) applies to everything here.
- Betas reach devices through BRAT; the community directory stays on 0.1.1 until milestone 4.

## 4. Approaches (owner picked A, 2026-12-07)

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | **Every shared or separately synced item is its own container ("root").** Today's server vault becomes a root. Sharing a sub-folder or a single file inside a root splits it into a **nested root** in place; access flows down from outer to nested roots; each device places the roots its user can see. | Reuses 3A's roles, invitations, kicks, live editing and file sync per root; privacy by construction, since every feed stays per root. New: moving items between roots with their history, nesting, placements, one multiplexed connection. The split moves data between containers behind the scenes and must be exact. |
| B | One tree per account; every item carries its own access list; each person gets a filtered feed with its own sequence. | Closest to Drive internally, no splitting; but rewrites the policy (~60 call sites), quota, kicks and the feed, and the filtered feed is the hardest and most security-sensitive part (gaps would leak). |
| dropped | Keep whole vaults; make each Akashic folder a whole server vault; share only whole Akashic folders. | Fails the main reason: sharing just a few files. |

The plugin-side work (multi-root mapping, placements, download modes, UI) is the same under A and B.

## 5. The model

### 5.1 Terms

- **Akashic item**: a folder or file in an Obsidian vault that is backed by the server. Everything else in the vault is
  **local** and never syncs.
- **Root**: a server container (today's `vaults` row, generalised) holding one Akashic folder's subtree, or one single
  file. Every Akashic item belongs to exactly one root. A root has one **owner** (whose storage it counts against) and
  **grants** (3A's `vault_shares`, generalised to roots).
- **Nested root**: a root whose position is inside another root's folder (its **parent root**), recorded on the server
  as a mount point in the parent's tree. People with access to the parent root can reach the nested root (access flows
  down); a nested root may add people of its own.
- **Placement**: where a root appears in a particular user's vault (a vault-relative path). Placements are per user;
  nobody's placement changes what anyone else sees.

### 5.2 Your own items (owner rulings + my calls)

- Right-click a local folder or file → **Make it an Akashic folder** (or **Share…**, which makes it Akashic first). The
  item becomes a new root owned by you, placed where it is.
- *(my call)* Your Akashic items belong to your **account**, not to one vault: signing in on another device (or the same
  vault on another device) places them where you placed them before. Placements of your own roots sync across your
  devices; a friend's placement of your root is theirs alone.
- *(my call)* Several Obsidian vaults on one device: each vault records which of your roots it holds; a new vault starts
  empty and offers your roots to add (an "Add from Akashic…" action in the panel). One vault per device is the common case
  and needs no choice.
- *(my call)* Placements are per account (the path of each root). Every Obsidian vault keeps a local list of the roots it
  holds. The first vault you sign into on a device offers **Add your Akashic folders** (all ticked); after that, new
  roots — yours, or shares you accept on any device — are added automatically to vaults with "Add new items
  automatically" on (default on for the first vault on a device, asked for each further vault). Signing into a vault
  that already has files lists what will arrive first; a name collision keeps both (existing collision rules), never
  overwrites.
- *(my call)* **Stop syncing** exists only on a root's top (an Akashic item as placed) and is **per device**: this vault
  stops holding the root and its files stay behind as local files; the root stays on the server and on your other
  devices. **Add to this vault** (panel) places it again; files already at that path are reconciled with the collision
  rules. Making the leftover local folder Akashic again would create a second root, so the plugin offers "Add the
  existing one" when one of your roots has that name.
- *(my call)* **Make local** on an item *inside* a root removes it from the server (server trash, 30 days — it leaves your
  other devices and everyone it is shared with, and the confirmation says so) and keeps its files here as local files.
  This is how a migrated vault (§8, one root at the top) gains local space.
- *(my call)* **Deleting**: an ordinary delete inside a root is a server delete (trash, 30 days), as today. The owner
  deleting a root's top trashes the whole root, nested roots included; its people get one notice; it is restorable from
  trash. A person deleting the top of a root **shared with them** gets a confirmation and it becomes **Leave** (no server
  delete; *Leave* / *Move back*). Deleting a folder that contains a nested root is allowed only for the nested root's
  owner/manager; for anyone else the delete is undone with a notice (fail safe: people granted only the nested root never
  lose it to someone else's delete).
- *(my call)* A root's folder may hold placements of other roots (e.g. a friend's share dragged into your Akashic
  folder) and the plugin-managed `Shared with me/` folder: these are **local mounts** — the containing root never syncs a
  placed root's contents.

### 5.3 Sharing

- Roles unchanged from 3A: viewer, editor, manager, owner; same invitation flow (identical answer whether or not the
  email has an account); same kicks on role change and removal (≤ 5 s), same viewer read-only mode with local-only
  `Unsynced changes/`.
- **Access flows down** (Drive): a person with a role on a root has at least that role on every root nested inside it.
  A nested root can add people or raise a role; it cannot lower an inherited role.
- Sharing a **sub-folder or single file** inside a root splits it into a nested root (§6.2); on screen nothing moves.
  Nested roots always have the same owner as their parent (owner ruling 2026-12-07, below).
- **Sharing a single note (owner ruling 2026-12-07):** the Share dialog lists the files the note embeds, all ticked
  ("Also share 3 images it uses"); files embedded later are offered the next time Share is opened. The recipient sees the
  note with its embeds rendering. An embedded file is visible only to the people the owner ticked it for. How the note
  and its embedded files are represented (e.g. one single-file nested root per embedded file with the same grants, placed
  beside the note for the recipient so `![[name]]` resolves) is the builder's call.
- Accepting a share places it under **`Shared with me/<owner> · <item>`** first; from there the person can move it
  anywhere in their vault (§5.4). *(my call: the folder name; Drive's "Shared with me" is the model.)*
- Invitations show in the Akashic panel **and in the file explorer** under `Shared with me` (desktop and mobile) with
  Accept / Decline (owner, mockups).
- Leaving or losing access: one notice; the item's files go to Obsidian's trash; rescue copies stay local (3A rules).

### 5.4 Moving things (owner rulings; prompts come right after the drop)

| Move | Result |
|---|---|
| Within one root | A normal move for everyone who sees the root (editors may reorganise inside a shared folder, as in Drive). |
| Local → into an Akashic folder | The item becomes Akashic in that root. If the root is shared: **"Share ‘X’ too?"** with the root's people listed → *Share and sync* / *Move back*. |
| Akashic → out to a local folder (your own item) | It stays Akashic and keeps syncing (it becomes its own root, placed there). If people would lose access: **"Ana and Ben lose access"** → *Continue* / *Keep sharing with them* (the new root keeps those grants) / *Move back*. |
| Your own item into **someone else's** Akashic folder (owner ruling 2026-12-07) | **It becomes theirs**: "This becomes part of Ana's folder — her storage; you keep access while you have access to the folder" → *Move* / *Make a copy there* / *Move back*. Its history moves with it; its file bytes are re-referenced in the new owner's storage (de-duplication stays per owner; never a cross-owner hash hand-off). |
| Between Akashic folders with the same people | No prompt. |
| Between Akashic folders with different people | A prompt listing who gains and who loses access → *Move* / *Move back*. |
| **Someone else's item dragged out of their shared folder** | **Moves back** with **"Make my own copy here"** (owner ruling B): the copy is a new local file (or Akashic, if dropped into one of your Akashic folders). |
| A whole shared root you were given (its top) | Placement only: moves freely, no prompt, affects only you. |

A prompt that is dismissed (app closed, prompt ignored) resolves to **Move back** on the next start: nothing changes
access without an answer. *(my call; fail safe)*

### 5.5 Notifications

One notice per change of access (downgrade, removal, leave), with a rescue count when relevant; an attempt to edit a
view-only note shows one notice at most every few seconds; never one per file (owner, 2026-12-07; the 3A.1 fix applies
the same rule to 0.5).

### 5.6 What downloads when (owner ruling C)

Each Akashic folder has a download mode, set from its menu, inherited by what is inside it unless changed. **The mode is
per device** (stored locally; owner ruling 2026-12-07): **desktop defaults to Available offline** (as today), **phones and
tablets default to Notes downloaded, files on open**; any folder can be switched on any device.

- **Notes downloaded, files on open** (mobile default): note text always downloads, so search, backlinks, graph and tags
  work; other files (images, video, PDFs…) are placeholders until opened or embedded on screen.
- **Available offline** (desktop default): everything downloads. On desktop, switching a folder to files-on-open or
  online-only brings placeholders to desktop for that folder only (2B.1's placeholders are mobile-only today; the
  builder extends them where a desktop folder opts in).
- **Online only**: notes are placeholders too. Opening a note downloads it and then the notes and files it embeds or
  links to directly (one level), so the page renders and its links open quickly. *(my call: one level.)*

Placeholders reuse 2B.1/2B.2: 0-byte files that FileState marks as placeholders, explorer badges, preview cards with
device-made thumbnails, "Waiting for {device}". A placeholder **note** opens a loading view and is never treated as an
empty note: typing into one before it loads is impossible (the view is not an editor), and the plugin never uploads a
plugin-made empty note (the 2B.1 single-entry rule extended to notes).

### 5.7 Transfers never block notes

Note text, live edits and tree changes have their own lane; attachment transfers run in a separate, yielding queue with a
shared byte budget (2B.2) and can be paused. The first sync of a large root sends note text first, then files. Progress
(per transfer and overall) feeds the explorer summary row, badges, the status bar and the panel.

## 6. Server (approach A)

### 6.1 Roots

- Rename the concept, keep the data: today's `vaults` rows are roots; each gets `kind` (`folder` | `file`) and an optional
  `parent_root_id` + `mount_node_id` (the folder in the parent root where it sits). Grants (`vault_shares`) apply per root.
  Every policy call site keeps working per root; the policy adds inheritance: effective role on a root = the highest of
  its own grants and its parent chain's; a nested root always has its parent's owner (§5.3, §5.4). Depth is bounded
  *(my call: 8)*. Deleting a root (owner only) is new: root-level trash, restore and purge, with feed events and kicks
  for everyone who could reach it (§5.2 Deleting).
- A root's tree, Yjs documents, versions, trash, uploads, blobs/dedupe and quota stay per root and per owner, as today.
- **Feed**: still per root with its own sequence. A parent root's feed shows a nested root only as its mount node
  (name + `root_id`), never its contents. A person who can reach a nested root only through the parent subscribes to
  both. One WebSocket carries many root feeds (multiplexed subscribe/unsubscribe) so a device with dozens of roots holds
  one connection. *(my call: multiplexing is required; dozens of sockets is not acceptable on mobile.)*
- **Kicks**: a role change on a root kicks every connection of affected people on that root **and its nested roots**
  (inheritance changed); the `user_vault` kick generalises to `user_root`.

### 6.2 Split, and moves between roots

- **Split** (sharing a sub-item, or moving your item out to a local folder): one server transaction moves the subtree's
  nodes, documents, versions, trash entries, thumbnails and blob references from the parent root to a new nested root,
  keeping node ids, document ids and version history, then records the mount node. Feed events: the parent root emits
  the subtree's removal **as a mount, not a deletion** (a new feed event kind `root.mounted`), the new root starts its
  own sequence. Idempotent by a client-supplied `intent_id` (2B pattern), refused if any affected node has an open upload
  or a pending restore.
- **Cross-root move** (between two of your roots, or within a shared root's nesting): the same machinery, between two
  existing roots. Moves that change who has access require the client to send the confirmed access outcome (§5.4); the
  server re-checks permissions on both sides (editor+ on the source for a move inside a shared root; owner/manager to
  move an item out of a root; nobody may move another owner's item out of that owner's roots).
- **Join** (the reverse of a split when an item moves back into its old parent with the same people) is optional
  *(builder's call)*; nested roots with no grants of their own may stay nested.
- Every split/move/join is audited, mutation-checked in tests, and covered by an e2e where two devices watch it happen.

### 6.3 Placements and "Shared with me"

- A `placements` table per user (and per vault for the several-vaults case, §5.2) maps root → vault-relative path;
  the plugin writes it, the server only stores it (it never affects access). Placements of your own roots sync to your
  devices through your account feed (a small per-user feed; it carries only your placements, invitations and root list).
- `GET` of the roots a person can see: owned, granted directly, and reachable through a parent (the last listed only via
  the parent's mount).

### 6.4 Compatibility

- **Old clients (0.4/0.5 betas) must never read a split or a cross-root move as a deletion.** The redesign bumps
  `API_REVISION`; the server refuses feed and tree access to older plugin revisions on any root that has a nested root
  or has had a cross-root move, with a clear "update the plugin" error, and keeps serving untouched whole-vault roots to
  them until devices update. *(my call; owner + a few friends use betas, so "update required" is acceptable.)*
- The 3A invitation and role routes keep working; new routes take a root id.

## 7. Plugin

- **Multi-root engine**: one sync engine manages many roots, each mapped to its placement; path translation between a
  root's server paths and its placement; rename events classified as within-root, across roots, into/out of Akashic, or
  placement-only (§5.4). The empty-vault binding of 3A goes away: making a folder Akashic or accepting a share never
  needs an empty vault. Conflicting names at a placement get the existing collision rules (keep both, no overwrite).
- **Download modes** per root and per folder (§5.6), extending FileManager's placeholders to notes for online-only.
- **UI** (mockups are the reference; no helper text anywhere):
  - **Akashic panel** (right sidebar view, opened from a ribbon icon, the status bar and the explorer summary row):
    signed out = the sign-in page (Continue in browser, Use a code, server address with Change); signed in = Transfers
    (per-file progress, Pause all), Invitations (Accept/Decline), People, Storage; a bottom **account bar** with name,
    device, Devices, Settings and a menu (sign out etc.).
  - **File explorer**: Akashic folders/files with their own icon and colour; a per-item badge (synced, syncing,
    download/upload %, online only, shared + count, view only, people in a note now); a **summary row** at the top with
    overall progress; **hovering a folder** swaps its badge for New note, New folder, Share, More; invitations under
    `Shared with me`.
  - **Note header** (view actions, top right): people in the note now, this note's state, Share.
  - **Status bar** (desktop): one-line state + progress; click opens the panel. Mobile has none; the header and the
    summary row carry the state.
  - **Context menus**: Akashic items — Share…, Copy link (after 3B), the three download modes, Version history, Show
    transfers, Stop syncing; local folders/files — Make it an Akashic folder, Share….
  - **Move prompts** (§5.4) and **one notice per access change** (§5.5).
  - **Settings** shrink to sign-in, server and device options.
- Live editing, cursors, viewer mode, rescue folders, version history and trash modals carry over per root.

## 8. Migration (my calls)

- Every existing server vault becomes a root of kind `folder`, owned by its owner, with its grants and history intact.
- Every existing binding (an Obsidian vault bound to a server vault) becomes that root **placed at the vault's top
  level** — the vault behaves as today (everything in it is Akashic) until the owner reorganises. A shared vault opened
  under 3A becomes a placement of that root at the same place.
- The first start of the new plugin migrates the local binding store in one step with a backup (2A's backup pattern) and
  never re-uploads or re-downloads content that is already in sync.

## 9. Delivery (my proposal; owner may re-cut)

Like milestones 2 and 3: each stage has its own plan, BRAT beta and Android + iPad device check (owner + a second
account), and is merged before the next starts.

| Stage | Delivers |
|---|---|
| **3R-1** | Roots on the server (vaults generalised, placements, multiplexed feed, account feed), the multi-root plugin engine, Akashic folders for your own notes (make Akashic, Stop syncing, free moves within your roots, out-to-local as its own root), migration (§8), download modes *Notes downloaded* and *Available offline*, transfers in their own lane, and the **whole new UI** (panel incl. sign-in and account bar, explorer badges/summary/hover actions, note header, status bar, menus, notices). 3A's whole-root sharing keeps working on the new model. |
| **3R-2** | Sharing sub-folders and single files (split into nested roots, inheritance, kicks across nesting), `Shared with me` placements and invitations in the explorer, move prompts and "Make my own copy here", cross-root moves with history, the old-client refusal (§6.4). |
| **3R-3** | *Online only* mode: placeholder notes, loading view, one-level reference loading. |
| then **3B** | Links and the web reader, built on roots and items. |

**Planning rulings (owner, 2026-12-07):** moving an item out of an Akashic folder into a local folder (its own root) moves
from 3R-1 to **3R-2** with the split machinery — in 3R-1 such a drag, and any drag between two Akashic folders, moves back
with one notice; **Make local** (§5.2) is delivered in **3R-1**.

## 10. Left to the builder

Table and route names; the multiplexed feed protocol; the account feed's shape; join (§6.2); the placeholder-note
loading view's look (within the mockups' style); exact badge glyphs; how the engine schedules roots; nesting depth
limit within reason; which existing modules are split or rewritten.

## 11. Carried over

3A's parked items (R19 core file-menu items for viewers; the M4 list in `/srv/dev/archives/akashic-records-m3a-sdd-ledger-20261207.md`)
and the 2B/2B.1/2B.2 M4 items stay parked for milestone 4 unless a stage touches them anyway.
