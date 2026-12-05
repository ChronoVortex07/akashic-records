# Design: milestone 3 — sharing (3A whole vaults, 3B links and the browser reader, 3C folders and files)

Status: **approved by the owner 2026-12-05** (three stages, invite/accept, read-only anonymous links, the approach in §3, then the whole design including every **(call)**). This is an addendum to the platform design
[`2026-12-01-accounts-live-sync-sharing-design.md`](2026-12-01-accounts-live-sync-sharing-design.md) (ADR-011), §9
"Sharing". Everything that design says about sharing still holds unless this document changes it. The parts milestone 2
built (live notes, attachments, placeholders, preview first; ADR-013 to ADR-016) stay as they are unless named here.
**(owner)** marks the owner's rulings; **(call)** marks builder calls the owner may revisit.

## 1. Intent

The owner wants Google-Docs-like sharing with a few close friends. Inside Obsidian, people work on a shared vault
together, with their own role and live cursors. **(owner, 2026-12-05)** The owner also wants **read-only links**, so
anyone can browse the owner's notes in a web browser **without an account, Obsidian or this plugin**. The owner's
reasons: browser editing would be "a security nightmare" and would need an editor on the website, so links never grant
write access. Finally, the browser pages (sign-in, account, admin) get a visual makeover, and the new reader is built
in that style.

What exists today (2026-12-05, main `8c4a76b`):

- **One policy module** (`backend/src/knowledge_api/sync/policy.py`) decides access for every vault and node
  operation, about 60 call sites in total. It only knows vault ownership: `vault_role()` returns `owner` or nothing.
  The roles `viewer`/`editor`/`manager` and their permission sets already exist but are never assigned.
- **The live-editing server already enforces read-only passes.** `mode: "read"` opens a Hocuspocus `readOnly`
  connection, and Python re-validates every pass at connect time. Live cursors are already wired (`yCollab` plus
  awareness), but the label is the client-chosen device name.
- **Kicks**: `kick_outbox` kinds `session`, `user` and `node` close sync-server connections and feed sockets.
- **The change feed is per vault** (`/v2/vaults/{id}/feed/ws` with a vault-wide sequence), not per user as the
  platform design assumed.
- **Quota already charges the vault owner** for every byte in the vault (`quota.vault_owner`), and the quota error
  carries the owner's id.
- **The plugin assumes one server vault per Obsidian vault** in about 12,000 lines of sync code. `GET /v2/vaults`
  lists only owned vaults. Response parsers ignore unknown fields, so additive response changes are safe.

## 2. Delivery: three stages (owner)

Like milestone 2, each stage has its own plan and BRAT beta. Each ends with an owner device check on **Android +
iPad**, using the owner's account and a **second test account** (Windows and iPhone are skipped by owner ruling), and
is merged before the next stage starts.

| Stage | What it delivers | Detail in this document |
|---|---|---|
| **3A** | Sharing a **whole vault** with other accounts by invitation: roles, a share dialog in Obsidian, accepting invitations, opening a shared vault as its own Obsidian vault, viewer read-only, revocation, named cursors | Full (§3–§7) |
| **3B** | The **web makeover** (all browser pages), **read-only links** to a vault, folder or note, and the **anonymous browser reader**; folder- and note-level access in the policy | Agreed scope only (§8). Mockups and the rendering approach are settled with the owner at the start of 3B |
| **3C** | **Folder and single-file shares** with accounts, shown under `Shared with me` in the friend's own vault; the per-person filtered feed; move warnings; "Make a copy" | Agreed scope only (§9); the platform design §9 already specifies most of it |

Order rationale (owner agreed): 3B delivers the main reason for links, letting people browse the owner's notes, without
waiting for the hardest plugin work. 3C's plugin change (one Obsidian vault holding parts of several people's vaults)
is the largest single change in the milestone.

## 3. Approaches (3A)

| Approach | Trade-off | Outcome |
|---|---|---|
| **Grants in the existing policy module; a shared vault is bound exactly like an own vault plus a role** | Every one of the ~60 call sites, the per-vault feed, passes, kicks and quota apply unchanged. The plugin's sync engine is not restructured | **Chosen** (owner accepted 2026-12-05: "Proceed") |
| A server-side copy of the vault per grantee | Doubles storage, splits version history, needs loop-free copy sync | Rejected |
| Build the per-person filtered feed now | Whole-vault grantees see every event anyway, so 3A would not use it; it delays 3A | Rejected for 3A; built in 3C, where the plugin first needs it (§9) |

## 4. 3A: sharing model

### 4.1 Roles (platform design §9, unchanged except where marked)

| | viewer | editor | manager | owner |
|---|---|---|---|---|
| Read notes, files, tree, feed, versions, trash list | ✓ | ✓ | ✓ | ✓ |
| Edit, create, rename, move, upload, delete to trash | | ✓ | ✓ | ✓ |
| Restore a **version** of a note or file | | ✓ **(call)** | ✓ | ✓ |
| Restore from **trash** | | | ✓ | ✓ |
| Invite, change roles, remove people (never the owner) | | | ✓ | ✓ |
| Empty trash, delete the vault | | | | ✓ |
| Leave the share | ✓ | ✓ | ✓ | — |

- **Version restore for editors (call).** Today both version restores require `RESTORE` (manager and up). A restore
  is an ordinary edit that creates a new version without rewriting history, and an editor could paste the old text
  anyway. Google Docs lets editors restore versions, so version restore moves to `WRITE`. Trash restore stays at
  manager and up, as the platform design says.
- A manager can grant any role up to manager, change any non-owner's role (including other managers'), and remove
  any non-owner. Nobody can change or remove the owner. **(call, reading "below owner" in the platform design)**
- Writes from the plugin made by devices that cannot write (viewer thumbnails, incoming announcements, uploads) are
  refused by the server like any other write. The plugin does not attempt them for a viewer binding.

### 4.2 Invitations (owner: "invite, they accept")

- An owner or manager invites by **exact email address** and role. **The response is identical whether or not an
  account with that email exists, is pending, or is suspended** (same status, body shape and timing class), so
  sharing can never be used to probe which emails have accounts. **(owner)**
- An invitation is a pending share tied to the casefolded email. **(call)** It becomes visible only to the account
  whose **`users.email`** equals it. That column is unique and is set only from a verified identity of a provider
  trusted for linking (`AccountService`), so at most one account can ever match. A verified email held only on an
  identity (an untrusted provider, or a second identity) does not receive invitations. If no such account exists
  yet, the invitation waits. It **never bypasses the join mode**: someone invited who has no
  account goes through the operator's normal approval or invite flow, and sees the invitation once they're active.
  **(owner: "works for friends who haven't joined")**
- The invitee sees "*{display name}* wants to share *{vault name}* with you as *{role}*" in Obsidian and chooses
  **Accept** or **Decline**. The sharer sees the typed email with status `waiting`, then the person's display name
  and email once they accept. A decline shows `declined`. This reveals that an account exists only after its holder
  chose to answer, which the owner's ruling accepts.
- Invitations expire after **30 days** unanswered **(call)**. A sharer can withdraw a waiting invitation or send
  another after a decline. Rate limit: **20 invitations per account per hour**, plus the existing per-address limits
  **(call)**.
- One account can hold at most one share per vault. Inviting someone who already has access changes nothing and
  answers the same way **(call)**.
- **Who sees whom (call):** everyone with access sees the display names and roles of the others with access (needed
  for cursor names). Only owners and managers see email addresses and waiting/declined invitations.

### 4.3 Server: grants and policy

- A new table holds shares: vault, grantee user id (null while waiting), invited email (casefolded), role, status
  (`waiting`/`active`/`declined`/`withdrawn`/`expired`/`removed`/`left`), granted_by, and timestamps. Exact columns,
  plus whether waiting invitations live in the same table, are left to the builder. A migration from schema 6, with a
  test from empty and from schema 6 (as every earlier migration).
- `policy.vault_role()` returns the owner role, else the role of an **active** share, else nothing. **It remains the
  only place any route, the feed or pass issuance decides access.** A waiting, declined, withdrawn, expired, removed
  or left share grants nothing.
- Suspended or deleted grantees get nothing: suspension already kicks the user, and the policy also checks the
  grantee's status. Deleting a vault removes its shares. Deleting a grantee account removes their shares.
- **Revocation, downgrade and leaving**: in the same transaction as the share change, Python queues kicks so the
  affected user's live connections to that vault's notes and their feed sockets for that vault close (target: within
  5 s, the same bound as M2's revocation tests). The affected user then gets passes, and so modes, only from the new
  role. A downgrade from editor to viewer must reconnect existing edit connections as read-only. The kick mechanism is
  the builder's choice: a new `kick_outbox` kind scoped to (user, vault), or a user-wide kick followed by automatic
  re-issue. A user-wide kick must not lose or duplicate anything on the user's *other* vaults.
- **Upgrades take effect the same way (call):** *any* role change, up or down, queues the same kick, so a read-only
  connection reconnects as an edit connection within the same bound. The plugin re-reads its role for a binding on
  every feed (re)connect and after any refusal, so the UI (read-only editor, share actions) follows the new role.
- **Feed for grantees**: grantees use the existing per-vault feed unchanged. A whole-vault grantee may see every event
  in the vault, so the vault-wide sequence reveals nothing they can't already read.
- **Listing**: `GET /v2/vaults` keeps its current answer for old clients. Shared vaults are included only when the
  client asks (e.g. `?include=shared`), with the role and the owner's display name **(call)**. This way a 0.4 beta
  never shows a shared vault it can't handle in its picker.
- New guarded routes (names to the builder): list, invite, change role, remove, withdraw for a vault's people; list,
  accept, decline invitations for the signed-in user; leave a share; list the people of a vault the user can read
  (names and roles, for cursors). Every route goes through the policy module and is in the route-inventory test.
- **Quota**: unchanged. A grantee's uploads count against the vault owner. The plugin's quota message names the owner
  ("Alex's storage is full"), so the quota error response carries the owner's display name to callers who can read
  that vault.
- **Audit** (no content, no tokens): `share.invited`, `share.accepted`, `share.declined`, `share.withdrawn`,
  `share.expired`, `share.role_changed`, `share.removed`, `share.left`.

### 4.4 Live cursors

- A cursor shows the person's **display name** and a colour stable per person. Each of the person's devices gets its
  own cursor **(call)**.
- **Names cannot be spoofed**: the label comes from the server's people list for that vault, keyed by the user id
  the sync server verified from the pass. Text a client puts in its awareness state is never used as a name. The
  mechanism is the builder's: e.g. the sync server stamps the verified user id into each connection's awareness, and
  the plugin looks the name up.
- Viewers' cursors and selections are shown too (awareness from read-only connections is already allowed).

## 5. 3A: the plugin

### 5.1 Sharing your vault

- Command **"Share this vault…"** and a **"People with access"** section in settings. Both are shown only on a bound
  vault the user owns or manages. They provide: invite by email + role, the people list with role changes and removal,
  waiting/declined invitations with withdraw, and a line saying that **copies already on someone's device can't be
  recalled**. **(call, consistent with the owner's ruling to keep version history inside Obsidian)**
- Exact layout is left to the builder, within Obsidian's settings and modal conventions and the plugin's lint rules.

### 5.2 Receiving a share

- Invitations appear in settings ("Invitations": Accept / Decline). A notice also appears when a check finds a new one.
  Checks run at startup, on opening settings and every 15 minutes while signed in. 3A has no push channel **(call)**.
- **Opening a shared vault**: in an Obsidian vault that is **empty** (nothing but `.obsidian/`), the binding picker
  offers "Shared with you" vaults next to the user's own. Binding a shared vault into a vault with any notes or files
  is refused with an explanation **(call, owner agreed 2026-12-05)**. That way a friend's own notes never upload into
  someone else's vault and use their storage. The binding import path is therefore never used for shared vaults.
- Each binding already has its own device session per Obsidian vault (platform design §8.1), so a person can have
  their own vault and several shared vaults open as separate Obsidian vaults on one device.
- The settings header of a shared binding shows "*{vault}* — shared by *{owner}* · you are *{role}*" and a **Leave**
  action.

### 5.3 Viewer mode

- Notes open **read-only** in the editor. File menus hide write actions. Thumbnails and incoming announcements are
  never sent.
- **One local-only folder, `Unsynced changes/`, at the vault root (call, owner agreed 2026-12-05)**, is the only place
  local-only content lives in a shared binding. It **never syncs, under any role, including after an upgrade to
  editor**. This is the single choke point: the upload/create path refuses anything under it.
- **Name collisions with the rescue folder (call):** the binding records which local folder is its rescue folder.
  It is `Unsynced changes`, or `Unsynced changes (Akashic)`, `(2)`, … if the shared vault already has a root entry
  with that name (casefolded), the same rule the platform design uses for `Shared with me`. If a shared node later
  arrives at the rescue folder's path, the plugin renames its *local* rescue folder to the next free name, which
  costs nothing because it never syncs, and records the new name. The shared content always gets its real path.
  Rescued content never syncs and shared content is never hidden.
- When a viewer's copy of a shared file changes on disk (external editor, another plugin) or a viewer creates a file,
  the plugin moves the changed or new content to `Unsynced changes/<name> (<date>)<ext>`, restores the shared file
  from the synced state, and tells the user. Nothing is pushed or silently discarded (platform design §9).
- **Offline edits refused after a downgrade or revocation** are saved the same way. The owner never receives them.

### 5.4 Losing access

- On a kick or refusal caused by removal or leaving, the plugin stops syncing that binding at once. It tells the user
  "*{owner}* stopped sharing *{vault}* with you" (or "You left…"), moves the binding's synced files to Obsidian's
  trash using the existing remote-delete path (never a permanent delete), keeps `Unsynced changes/`, and unbinds. This
  also closes the M2A deferral: a revoked note no longer silently stops showing as an error.
- On a downgrade, open editors switch to read-only without reopening the note. Any unsent local edits go to
  `Unsynced changes/`.

## 6. 3A: security requirements (platform design §10, applied)

1. **Authorization matrix**: every role (none, waiting, declined, expired, withdrawn, removed, left, viewer, editor,
   manager, owner, suspended grantee) × every vault/node/file/version/trash/pass/feed/people/invitation operation. The
   expected outcome comes from §4.1, and inaccessible looks identical to nonexistent.
2. **No account probing**: tests assert the invite response is byte-identical for an existing active account, a
   pending account, a suspended account and an unknown email. Invitations are listed only to the verified-email
   holder.
3. **Sync-server enforcement**: viewer updates rejected. An editor downgraded mid-edit loses the late edit (not
   stored) and reconnects read-only. A removed user is disconnected within the bound. Forged or out-of-role awareness
   names do not appear as labels.
4. **Mutation checks** (recorded in `docs/test-matrix.md` §1 as before): break the share lookup in the policy, the
   status filter (waiting/declined counted as active), the verified-email match, the owner-protection rule, read-only
   passes for viewers, the kick on removal/downgrade, the invite response equality, and the `Unsynced changes/` upload
   refusal. Each must fail its test.
5. **Live two-client e2e** against the real containers: the owner and a second account on separate headless clients.
   Invite → accept → concurrent edits converge with named cursors → downgrade mid-edit → late edit lost and kept in
   `Unsynced changes/` → removal → files to trash.

## 7. 3A: compatibility, deployment and device check

- API stays v2. All changes are additive. The 0.4 betas and the directory's 0.1.1 keep working, with listings
  unchanged for them (§4.3). Contract tests, fixtures and the OpenAPI drift check cover the new routes (contract change
  checklist in `docs/api-contract.md`).
- No gateway change is expected: every new request body is small.
- Release: plugin beta `0.5.0-beta.1`. Deployment as in milestone 2: backup, schema migration, both images rolled,
  public-path checks.
- **Device check (Android + iPad, owner + the second test account)**:
  1. The owner invites the second account's email and also an unknown email. The answers look the same.
  2. The friend accepts on one device and opens the vault in an empty Obsidian vault.
  3. The friend, as editor, edits live both ways with named cursors, and uploads a file. It counts against the
     owner's storage.
  4. The owner downgrades the friend to viewer while the friend is typing. The friend's editor goes read-only, and
     the late text lands in `Unsynced changes/`.
  5. The viewer modifies a file outside Obsidian or creates a note. The change is rescued into `Unsynced changes/`
     and nothing reaches the owner.
  6. The owner removes the friend. The friend is told, and the files go to Obsidian's trash.
  7. A re-invite, then the friend leaves.

  Each step is recorded with server-side evidence (audit events, access log, feed sequence).

## 8. 3B: links, the browser reader and the web makeover (scope agreed; detail at 3B start)

**Owner rulings (2026-12-05):** links are **read-only**; visitors browse **anonymously in a browser**, with no account;
there is **no browser editing**; the browser pages get a **makeover**, and the reader uses it. Links are browser-only;
getting something into Obsidian stays invite-only (call; this drops "open in Obsidian" from the owner's first ask,
since a visitor has no account).

Agreed scope **(calls the owner accepted 2026-12-05)**:

- **Links**: "Copy read-only link" on a vault, folder or note, available to owners and managers. Each link is listed
  with the people with access, can be revoked on its own, and has an optional expiry (never, 7 days, 30 days). The
  owner sees an open count and when it was last opened.
- **Reader**: a folder tree plus the rendered note, with images and PDFs inline; large files (above the 20 MiB mobile
  threshold) are offered as downloads. Content is current at page load, not live.
- **No leaks beyond the link**: wikilinks and embeds that point outside the link's scope render as plain text or
  nothing. A revoked, expired or unknown link gets an identical response. Version history, trash and people are never
  shown. Moving a note out of a linked folder removes it from the link.
- **Folder- and note-level access** joins the policy here (effective access = highest of vault ownership, vault
  shares, ancestor-folder shares and a share on the node itself; a node can have more access than its folder, never
  less). Links are its first user; 3C reuses it for people.

Security requirements to carry into the 3B design (not decided here beyond the requirement):

- Link tokens are long and random, stored hashed, and revocation is checked on every request. Responses are
  `Cache-Control: private, no-store` (so Cloudflare never caches a revoked page), `X-Robots-Tag: noindex` and
  `Referrer-Policy: no-referrer` (the token is in the URL and must not leak through outbound links).
- Notes are untrusted content served on the operator's domain. The rendered HTML is sanitized, no script or style
  from a note runs, a strict Content-Security-Policy applies, and SVG and other active formats are never served inline.
- Per-link and per-address rate limits. Visits are counted without storing visitor addresses beyond the existing
  access log.

**Settled with the owner at the start of 3B:** the look (mockups for every page), and whether notes are rendered on the
server or in the visitor's browser.

## 9. 3C: folder and file shares in `Shared with me` (scope agreed; detail at 3C start)

As the platform design §9 specifies: invite to a folder or single note/file (same invitation flow as §4.2), the
friend's `Shared with me/<owner> - <item>` local mapping, viewer rules, `Unsynced changes/` in the user's own part of
the vault, move-across-boundary warnings, "Make a copy", and revocation removing just those items. It adds the
**per-person filtered feed**: a grantee of part of a vault must not learn of activity elsewhere in it, so 3C gives each
grantee a feed of only the nodes they can see, with its own sequence. The vault-wide sequence's gaps would otherwise
reveal activity elsewhere. The plugin's multi-root mapping is the main work and gets its own design pass.

## 10. Left to the builder

- Table shapes, route names and the exact kick mechanism (§4.3), within the stated outcomes.
- The cursor-name mechanism (§4.4).
- Share dialog, people list and invitation UI layout (§5), within Obsidian's conventions.
- How viewer read-only is enforced in the editor and how disk changes are detected (reuse M2's disk-change detection).

## 11. Milestone 4 carry-overs (unchanged)

The parked 2B/2B.1/2B.2 items, the measured proxy chain and rate limits, an external security review, the backup
restore drill, the real-vault import and the directory release.
