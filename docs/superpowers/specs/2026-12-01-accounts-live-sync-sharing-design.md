# Design: accounts, live sync and sharing

Status: **approved by the owner 2026-12-01**, including the designer's calls. Replaces the original Phase 1
ordering in `docs/roadmap.md`. Decisions marked **(owner)** were made by the owner in the 2026-12-01 design conversation; those
marked **(call)** are the designer's and may be revisited by the owner; **(builder)** items are left to the
builder.

## 1. Intent

Akashic Records becomes the place where a person's notes live, not just a connection check. The owner found the
existing vault sync options "finicky in terms of live delay or other factors" and wants notes to update across
their devices instantly, like Google Docs **(owner)**. They want people to have **accounts** they sign into from any
device, instead of handling device tokens by hand **(owner)**, a separate collection of files per account
**(owner)**, and Google-Docs-style sharing of vaults, folders and single files with permission levels **(owner)**.

Audience: the owner and a few close friends on the owner's server now. The code is open source, so other
operators may run larger services; the server must work for an operator who isn't the owner **(owner)**.
Monetisation is not a focus. **Access control and application security are the priorities (owner)**.

This design covers the **platform**: accounts, live sync and sharing. Capture sessions and the handwriting
evaluation (the brief's original Phase 1, §6) are designed separately afterwards and are built on this platform:
a capture session becomes ordinary synced notes and attachments, and the brief's "idempotent, resumable upload
queue" becomes the sync itself **(owner accepted)**.

### Departures from the brief (owner rulings, 2026-12-01)

- The brief said "do not build a general-purpose vault synchronization engine; integrate with the user's existing
  vault sync". **Overridden:** the server is the sync.
- Phase 0's per-device tokens created with an operator CLI are **replaced** by user accounts and per-device
  sign-in sessions.
- The brief's "independently installable plugins" (Core, Capture, …) becomes **one plugin** (`akashic-records`)
  with modules that can be turned off, because the community directory accepts one plugin per repository
  (closes open question Q9).

## 2. Goals, non-goals, anti-goals

**Goals**

1. Sign in on any device through a browser with Google, any OpenID Connect provider the operator configures, or a
   one-time code sent by email. No passwords are stored.
2. Joining is controlled by the operator: open sign-up, request-and-approve, or invite only.
3. Text notes edited on one device appear on every other online device with the note open within about a
   second (target: p95 ≤ 1 s over the real public path), with live cursors of other people in the same note.
4. Offline edits on several devices merge on reconnect without conflict copies.
5. Attachments (images, PDFs, audio, video, ink files, anything non-text) sync as whole files.
6. Share a vault, folder or single file with another account as viewer, editor or manager; the server enforces
   every permission.
7. Nothing is lost: version history for every file, a 30-day trash, and an append-only audit log.

**Non-goals (this project)**

- Payments, invoices, subscriptions. Accounts carry a `plan` field as a hook only **(owner)**.
- Public "anyone with the link" shares **(call)**.
- End-to-end encryption. The server can read notes, like Google Docs; data is encrypted in transit and the
  operator is expected to use encrypted disks **(owner accepted)**. An E2E mode may come later as an operator
  option; nothing in this design should make it impossible, but nothing is built for it.
- Syncing Obsidian's own configuration (`.obsidian/`: settings, themes, other plugins). Each device keeps its own
  **(call)**.
- Capture sessions, handwriting, AI processing (later designs).
- Horizontal scaling. One server process of each kind; storage behind interfaces so a larger operator can swap
  SQLite and local disk later **(owner accepted)**. Do not build the Postgres/S3 variants now.
- Live co-editing of attachments (two people drawing on the same ink file at once). Attachments are whole-file.

**Anti-goals (failure even if it "works")**

- **Losing or silently overwriting a note.** Any sync path that can destroy content without a recoverable
  version is a defect, whatever the cause (bug, race, a friend with edit rights, a revoked share).
- **A permission that the plugin enforces but the server doesn't.** The plugin is never trusted.
- **Leaking the existence or names of files** to someone who has no access to them (e.g. through a shared tree,
  presence, error messages or ID enumeration).
- A security control that cannot fail its own test (see the project memory: mutation-check every control).
- Fighting the user's existing sync: two sync systems on one vault create duplicates; the plugin must detect
  and warn, never "repair" by deleting.

## 3. Constraints

- **Existing stack** (keep): Python 3.13 FastAPI service `knowledge-api` (`backend/`), TypeScript Obsidian plugin
  (`plugins/core/`), pnpm workspace, hash-locked dependencies, all repo code run in containers (`scripts/*.sh`),
  GitHub Actions CI and tag-built releases, `eslint-plugin-obsidianmd` with 0 errors, TypeScript 6.0.3.
- **Obsidian floor** `minAppVersion` 1.11.4 (typings pinned to it, ADR-005). APIs this design relies on exist in
  1.11.4 typings (checked 2026-12-01): `registerObsidianProtocolHandler`, `registerEditorExtension`,
  `SecretStorage`, `requestUrl` with `ArrayBuffer` bodies, `Vault.createBinary/readBinary/modifyBinary`,
  `Platform.isIosApp/isAndroidApp`. WebSocket is the browser's (mobile plugins use it as a client; nothing can
  listen on a device).
- **Mobile**: `isDesktopOnly: false`; no Node or Electron APIs (the build fails on them). iOS suspends Obsidian
  in the background: "live" means while Obsidian is open; on resume the device catches up.
- **Directory policy** (ADR-010): no self-updating code, README disclosures (network use, account required),
  reviewable source. Bundled third-party code now ships in `main.js`, so the upstream register and a
  third-party notices file must be kept current, and `scripts/check-package.mjs` must change from "first-party
  only" to "only the allow-listed bundled packages".
- **Reuse policy** (brief §4): every adopted component is inspected at an exact revision (license of wrapper and
  library, transitive deps, platform support, tests, maturity) and recorded in `docs/upstream-register.md`
  before it is used. Prefer MIT/BSD/Apache-2.0.
- **Deployment** (ADR-007, owner's server cvms02): loopback-only binds, the gateway Caddy on the shared edge
  network, Cloudflare Tunnel in front, one public hostname `knowledge-api.chronovortex.dev`. The tunnel showed
  ~1 in 10 requests slow or failing with a 520 (test matrix S6); long-lived WebSockets must survive it
  (reconnect with backoff, resume without loss). The candidate fix (cloudflared `--protocol http2`) needs owner
  approval.
- **Behind a proxy, client IPs are not knowable by reasoning.** Rate limits keyed on client address must be
  verified against the real Cloudflare → Caddy → app chain before they are trusted (project lesson: "measure the
  proxy").

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Everything in the Python service, live editing via `pycrdt` + `pycrdt-websocket` | One service, one language; but `pycrdt-websocket` describes itself as not production-ready, so the hardest layer would be ours | Rejected |
| **B** | **Python service owns accounts, permissions, file tree, storage, history, audit; a proven Yjs live-editing server relays keystrokes using short-lived per-note passes that Python issues** | Mature code for the riskiest part, one place for every permission decision, Phase 0 code and tests carry over; costs two services and one seam that needs its own tests | **Chosen (owner)** |
| C | Rewrite the server in TypeScript with Hocuspocus embedded | One process, same language as the plugin; discards Phase 0's backend and Python returns in Phase 2 (transcription, document parsing) anyway | Rejected |
| — | Fork an existing Obsidian sync (Relay, Self-hosted LiveSync) | Relay's sign-in server is closed source and it shares by folder; LiveSync replicates whole documents through CouchDB around E2E. The parts the owner cares most about would be rebuilt inside someone else's design | Rejected |

## 5. Architecture

```
 Obsidian (desktop / Android / iPad / iPhone)
   akashic-records plugin
     ├─ account: sign-in, device session (refresh token in SecretStorage)
     ├─ tree sync: file tree + attachments  ── HTTPS (requestUrl) ─────┐
     ├─ change feed                          ── WebSocket ─────────────┤
     └─ live text: Yjs doc per note          ── WebSocket ──┐          │
                                                            ▼          ▼
                                         sync server (Yjs relay)   knowledge-api (Python)
                                           checks passes,  ◀──────  issues passes, owns users,
                                           read-only enforced, ───▶  grants, tree, blobs, versions,
                                           kick on revoke    internal  trash, audit, admin web UI
                                                             network   SQLite + blob store on disk
```

### 5.1 knowledge-api (Python) is the system of record

It owns, and is the only writer of: users, identities, enrolment requests, invites, device sessions, vaults,
the file tree, grants, attachment blobs, versions, trash, quotas, the audit log, and the signing key for passes.
**Every authorization decision is made here.**

Requirement on document content: Python must be able to read every note's current text and every stored version
**without the sync server running** (backups, version history, restore, later search and AI). Whether the sync
server loads and stores documents through Python (storage hooks) or writes them to storage Python can read is
**(builder)**, decided during the sync-server evaluation (§5.2).

### 5.2 The live-editing server

A Yjs WebSocket server, chosen between **Hocuspocus** (Node) and **y-sweet** (Rust; Relay's Obsidian server is a
y-sweet fork) after the reuse review **(builder)**. It must satisfy, and the evaluation must demonstrate:

1. Accepts a connection only with a valid pass (§7.3) for that document; verifies it without trusting the client.
2. **Read-only connections**: updates from a viewer's connection are rejected and never reach storage or other
   clients. Awareness (cursor) messages from viewers are allowed.
3. **Forced disconnect**: an internal, authenticated API lets Python close every connection for a (user,
   document) or (device session) immediately.
4. Persists through the §5.1 requirement; restart loses nothing that was acknowledged.
5. Many documents per device connection (multiplexing), or an equivalent, so a device can follow hundreds of
   notes without hundreds of sockets.
6. Catch-up: a reconnecting client exchanges state vectors and receives only what it lacks.
7. Runs as a non-root, read-only-rootfs container with all capabilities dropped (as Phase 0's service does).

It never decides who may access what; it only checks passes and obeys kicks.

### 5.3 The plugin

One plugin, `akashic-records`, with modules: **Account** (sign-in, devices), **Sync** (tree, attachments, live
text, change feed), **Sharing** (share dialogs, "Shared with me"), later **Capture** and others. Modules can be
turned off; Sync off means the vault behaves as plain local Obsidian.

Bundled libraries: `yjs`, `y-codemirror.next` (binds Obsidian's CodeMirror 6 editor), the chosen server's client,
and a local Yjs persistence layer (IndexedDB is available in Obsidian on every platform; library **(builder)**).
**Gotcha:** `@codemirror/state` and `@codemirror/view` must be externals resolved to Obsidian's own instances;
bundling a second copy breaks editor extensions.

## 6. Data model (Python)

SQLite (WAL) with **versioned migrations** from the first table, a migration test from empty and from the
previous release's schema, and storage behind small interfaces (database, blob store) **(call)**. Library choice
**(builder)**. All IDs are random (UUIDv7 or similar). IDs are unguessable but **never** relied on for access.

| Entity | Key fields | Notes |
|---|---|---|
| user | id, email, display_name, role (`owner`/`admin`/`member`), status (`pending`/`active`/`suspended`/`deleted`), plan, quota_bytes, used_bytes | `owner` is the operator (one); `plan` is a hook only |
| identity | user_id, provider (`google`, `oidc:<name>`, `email`), subject, email, email_verified | Several per user |
| enrolment_request | id, email, provider identity, note, status, decided_by | `approval` join mode |
| invite | id, code hash, created_by, expires_at, used_by | `invite` join mode; single use |
| device_session | id, user_id, name, platform, created_at, last_seen_at, refresh_hash, revoked_at | One per signed-in device |
| vault | id, owner_id, name | A user may own several |
| node | id, vault_id, parent_id, name, kind (`folder`/`note`/`file`), revision, deleted_at, deleted_by | The file tree; `revision` increments on every change |
| blob | sha256, size, storage path | Content-addressed; shared between versions |
| version | id, node_id, created_at, author_id, kind (`text-snapshot`/`blob`), sha256, size | Retention below |
| grant | id, target (vault or node), grantee user_id, role (`viewer`/`editor`/`manager`), granted_by | |
| audit_event | seq, at, actor, device_session, action, target, details | Append-only; no note content, no secrets |
| feed_event | seq, user_id, kind, node_id, revision | Per-user change feed, resumable by `seq` |

**Text notes** are Yjs documents keyed by node id (one `Y.Text`). **Attachments** are blobs; a node points at its
current version.

## 7. Accounts and sign-in

### 7.1 Methods

- **Google** (OIDC) and **generic OIDC** providers, configured by the operator (issuer, client id, client
  secret). Authorization Code with PKCE; validate `iss`, `aud`, `nonce`, signature, expiry.
- **Email one-time code**: 6 digits, 10-minute expiry, 5 attempts, rate-limited per address and per client;
  sent through operator-configured SMTP. The response to "send me a code" is identical whether or not the address
  has an account (no account enumeration).
- No passwords **(owner accepted)**. Passkeys and other OAuth-only providers (GitHub) are later additions.

### 7.2 Signing in from Obsidian

1. The plugin creates a PKCE verifier and `state`, opens the system browser at the server's sign-in page.
2. The user signs in there; the server redirects to `obsidian://akashic-records-auth?code=…&state=…`.
3. The plugin's protocol handler checks `state` and exchanges `code` + verifier for a **device session**.
4. Fallback when the redirect back to Obsidian fails (some Android browsers, in-app browsers): the page shows a
   short one-time code that the user types into the plugin (device-authorization style). Both paths are tested on
   all four platforms.

Device session: a short-lived access token (≈15 min) for HTTPS and pass requests, and a **rotating refresh
token** stored only in Obsidian's SecretStorage on that device (never in `data.json`, never synced). Reusing an
old refresh token revokes the whole device session (theft signal). Tokens are stored hashed on the server.
Users see their devices (name, platform, last seen) and can sign any of them out; admins can sign out any
user's devices. Signing out kicks that device's live connections.

### 7.3 Passes for live documents

Python issues a pass per (device session, note): signed (Ed25519 or the chosen server's native token format),
expiring in a few minutes, carrying the user, device session, document id and `read`/`edit`. To the live-editing
server a "document" is exactly one note id **(call)**. Passes are requested **in batches** (one call returns a
pass for each requested note the user can access; inaccessible and nonexistent ids are both simply absent), and
creating a note returns its first pass, so a new note in a shared folder needs no extra round trip. Folder or
vault grants are never sent to the live-editing server: Python expands them when issuing passes. The plugin
renews passes while it follows a note. Python checks the grant again at every issue, so a revoked or downgraded user gets
no new pass; and on any revocation, downgrade, suspension, sign-out or deletion Python **kicks** the affected
connections at once (§5.2.3) rather than waiting for expiry. Signing key rotation is supported (key id in the
pass).

### 7.4 Joining

Operator setting `join_mode`: `open` | `approval` (default) | `invite`. In `approval`, signing in with an unknown
identity creates a `pending` request that admins approve or reject; pending users can sign in but see only a
"waiting for approval" page. The first owner is created with the operator CLI (`knowledge-api admin
create-owner --email …`), never by "first sign-in wins".

**Suspension and deletion (call)**: suspending a user revokes their device sessions and kicks their connections;
their vaults stay, and grants they made keep working for others. Deleting a user does the same, then their vaults
wait 30 days (an admin can undo) and are purged with their blobs and versions; grants they made or received go
with them. Versions and audit events they authored in other people's vaults are kept, attributed to "Deleted
user". Transferring a vault to another owner is out of scope.

**Account linking**: a user can attach more sign-in methods from a signed-in session. Automatic linking of a new
identity to an existing account happens only when the provider asserts `email_verified` **and** the operator
marks that provider as trusted for linking (Google: yes by default; generic OIDC: no by default).

### 7.5 Admin web pages

Server-rendered pages served by Python (no third-party scripts): sign-in, pending requests, users (approve,
suspend, delete, quota, role), invites, audit log, operator terms/privacy text. Cookie session for these pages
only: `HttpOnly`, `Secure`, `SameSite=Lax`, CSRF tokens on every form, strict CSP. The JSON API uses bearer tokens
only (no cookies), so it has no CSRF surface.

## 8. Sync

### 8.1 Binding a vault

The first time a user turns Sync on, the plugin binds this Obsidian vault to one server vault (new or existing)
and records the binding in local plugin data (not synced by other tools, and per device). **Importing an existing
vault** uploads every file once and deletes nothing locally. Before the first import the plugin offers to save a
local zip backup. The plugin detects signs of another sync in the same folder (an `.obsidian/sync`-style marker,
iCloud's placeholder files, `.stfolder`, conflict-copy name patterns) and warns; the owner turns the old sync off.

What syncs: notes (`.md`) and attachments. Not synced: `.obsidian/`, the plugin's own data, Obsidian's `.trash`.

**Binding when the server vault already has files (call)**: the usual case for the owner's second and later
devices, which already hold the vault from the old sync. The plugin compares by path and content hash and shows a
summary before changing anything ("312 identical, 3 differ, 5 only on this device, 2 only on the server").
Identical files are linked without upload; files only on the device are uploaded; files only on the server are
downloaded; a path that differs on the two sides keeps the server version in place and saves the device's
version beside it as `<name> (from <device name>).<ext>`, which the user resolves. Nothing is deleted.

**One device session per bound Obsidian vault (call)**: each Obsidian vault that binds gets its own device
session and stores its refresh token under its own SecretStorage name. Obsidian's secret storage is shared across
vaults on a device, so two vaults sharing one rotating refresh token would trip reuse detection (§7.2) and sign
each other out.

### 8.2 The tree

The tree (folders, names, moves, renames, deletes) lives in Python and changes only through HTTPS calls that
carry the node's expected `revision`. Python filters everything per user: a device only ever learns about nodes
the user can see.

- **Change feed**: one WebSocket (or long-poll fallback) per device session from Python delivering `feed_event`s
  for everything that Obsidian vault shows (its bound server vault, plus share roots when it shows `Shared with
  me`); on reconnect the device sends its last `seq` and receives everything since. If the gap is too old, it
  re-lists the tree.
- **Offline and retries**: the device queues tree operations with **client-generated node ids**, so creating a
  file twice (a retry) is a no-op, not a duplicate.
- **Conflicts**: a stale `revision` returns a conflict with the current node; the plugin re-applies the user's
  intent where unambiguous (rename vs. edit) or keeps both under a clear name. Never discards either side.
- **Names**: unique per folder **case-insensitively** (Windows, macOS, iOS and Android filesystems disagree);
  reject or rename names that are invalid on any supported platform (`/ \ : * ? " < > |`, trailing dots/spaces,
  Windows reserved names, `..`). The plugin maps server paths to local paths and refuses anything that resolves
  outside the vault.
- **Remote deletes** move the local file to Obsidian's trash (`vault.trash`), never a permanent local delete.

### 8.3 Text notes (live)

- Each note is a Yjs document. When a note is open in an editor, `y-codemirror.next` binds it: keystrokes go out
  live, remote edits and cursors (Yjs awareness: display name and colour) come in.
- When a note is not open, remote updates are applied to the file on disk; edits made to the file outside the
  editor (other plugins, external editors) are detected through vault events (and on startup, by comparing a
  stored hash of the last synced text) and turned into Yjs updates by a **character-level minimal diff** against
  the last synced text, applied as inserts and deletes at those positions **(call)**. Concurrent remote edits
  elsewhere in the note survive; concurrent edits to the same span interleave by the CRDT's rules, which is
  accepted, because the text before the change is also kept as a version.
- Every device keeps each note's Yjs state locally, so offline edits merge on reconnect.
- Which notes a device follows live versus catches up through the change feed ("note X changed") is
  **(builder)**, bounded by §5.2.5 and the §2 latency goal for open notes.

### 8.4 Attachments

- Upload: content hash computed on the device; chunked, **resumable** uploads keyed by hash, so an interrupted
  upload resumes and a repeated upload is a no-op. The server verifies the hash before committing a version.
- Concurrent changes: whole-file, newest-wins **with every version kept**; when two devices replace the same
  file from the same base, the loser is kept as a version and the user is told.
- **Large files on phones**: files above a threshold (default 20 MB, operator- and user-adjustable) are not
  downloaded on Android/iOS until opened. Embeds of a missing file render a "Download (size)" button through a
  Markdown post-processor, and the Sync panel lists not-downloaded files. Desktop downloads everything.
- Quota: `used_bytes` counts everything stored for vaults a user owns, including versions and trash, **whoever
  uploaded it** (a friend's uploads into your shared folder count against yours, as content in your vault)
  **(call)**. Uploads over quota are refused with a message that says whose storage is full ("Alex's storage is
  full").

### 8.5 Versions, trash and retention

- Text: a snapshot after ~2 minutes without edits, at most one per 10 minutes while editing; all kept 30 days,
  then one per day for a year **(call)**. Attachments: every version kept until deleted from trash.
- Trash: deleting moves a node (and its subtree) to the vault's trash for 30 days, restorable to its original
  place (or a `Restored` folder if the parent is gone). Editors can delete; owners and managers can restore;
  only the vault owner can empty the trash early.
- Restoring a version creates a new version; history is never rewritten.

### 8.6 Tree and document lifecycle (call)

The note's id never changes, whatever happens to its place in the tree.

- **Stored state**: Python keeps each note's Yjs state (so reconnecting clients catch up by state vector) and the
  text snapshots used as versions (§8.5). Both satisfy §5.1.
- **Trash**: no new passes are issued for a trashed note, open connections are kicked, and the Yjs state is kept.
  Restoring from trash resumes the same document.
- **Move or rename**: a tree change only. If the move changes who can see the note, users who lost access are
  kicked (§9); everyone else keeps editing undisturbed.
- **Restoring a text version** is applied to the live document as an ordinary edit (the minimal diff from the
  current text to the restored text, as one transaction), never by replacing the document. Every client's state
  stays valid, and offline clients merge their edits on top when they reconnect.
- **Permanent deletion** (trash expiry or emptied) removes the Yjs state, versions and any blobs no longer
  referenced.

## 9. Sharing

**Targets**: a vault, a folder, or a single note or file **(owner)**. **Roles**: `viewer` (read), `editor` (read,
write, create, rename, move within the share, delete to trash), `manager` (editor + share, change and remove
others' access below `owner`), and the vault `owner` (everything, including emptying the trash and deleting the
vault) **(owner accepted)**.

**Effective permission** on a node = the highest of: vault ownership, grants on the vault, grants on any
ancestor folder, a grant on the node itself. A node can have **more** access than its folder, **never less**
(Google Drive's rule) **(call)**. This rule lives in one policy module and is the only way any endpoint, feed
or pass decides access.

**On the friend's devices**: each share root (the highest node shared with them whose parent they can't see)
appears under `Shared with me/<owner display name> - <item name>` in their own vault; a shared whole vault can
also be bound as its own Obsidian vault. Shared items can't be moved out of `Shared with me`; "Make a copy"
creates a private copy instead.

`Shared with me` is **a local mapping on the device, not a node on the server (call)**. Share roots are
addressed by node id; their descendants by path relative to the root. The plugin builds the local name, adds
` (2)`, ` (3)`… when two roots would collide (case-insensitively), and uses `Shared with me (Akashic)` if the user
already has a folder called `Shared with me`. A single shared note is a file directly in that folder. Obsidian
vaults the user owns show `Shared with me` by default; a vault bound directly to a shared server vault shows only
that vault.

**Viewer content** is opened read-only in the editor, and the server rejects writes regardless. If a viewer's
copy changes on disk anyway (an external editor, another plugin), the plugin never pushes it and never silently
discards it **(call)**: it moves the changed text to a private note `Unsynced changes/<name> (<date>).md` in the
user's own part of the vault, restores the shared file, and tells the user.

**Offline edits after access is lost** (queued before a revocation or downgrade): the server refuses them like
any other unauthorised write; the plugin keeps the content the same way, in `Unsynced changes/`, and tells the
user. The owner never receives them **(call)**.

**Moves across share boundaries** change who can see a node, so the plugin asks first ("This will share it with
Sam and Alex" / "Sam and Alex will lose access"). An editor can only move within the share they have access to.

**Revoking access** kicks live connections, stops the feed for those nodes, and on next contact the plugin removes
the items from that user's devices (to Obsidian's trash). Copies already made can't be recalled; the UI says so
when sharing.

**Names of people**: share dialogs look up users by exact email only; there is no user directory to browse.

## 10. Security requirements

Threats in scope: internet attackers; signed-in users reaching other users' data (IDOR, enumeration); a friend
escalating a role (viewer → write through the sync server, editor → share); a stolen or lost device; malicious
content in a shared note or file name; replayed or forged passes; a compromised plugin (it is the client, so the
server assumes it is hostile). The operator is trusted.

1. **One policy module** decides every access. A **route inventory test** enumerates every HTTP route and
   WebSocket handler and fails if any lacks a declared permission requirement, so an unguarded route can't be
   added silently.
2. **Authorization matrix tests**: every role × operation × node position (own, shared directly, inherited,
   unshared, in trash, in another user's vault) for the REST API, the change feed and pass issuance.
3. **Sync-server enforcement tests**: viewer writes rejected; expired, forged and wrong-document passes rejected;
   revocation mid-edit closes the connection within a bound and the late edit is not stored.
4. **Mutation checks**, as in Phase 0: break each control (policy check, read-only enforcement, kick, refresh
   token reuse detection, path-traversal guard, rate limit) in a scratch copy and show its test fails.
5. **No existence leaks**: an inaccessible node and a nonexistent node return the same response.
6. **Rate limits** on sign-in, code verification, enrolment, invites and pass issuance, keyed on account and on
   the client address **as measured** through Cloudflare → gateway → app.
7. **Logs**: no tokens, codes, passes, note content or file contents in any log. The audit log records actor,
   device, action and target (sign-ins, sign-outs, enrolment decisions, shares and permission changes, deletes,
   restores, admin actions, quota changes).
8. **Untrusted content**: file names validated (§8.2); notes are rendered by Obsidian's own renderer; the
   plugin never evaluates content.
9. **Secrets** (OIDC client secrets, SMTP credentials, pass signing key) come from files or env and are never
   logged; documented rotation for each.
10. **Dependencies**: pinned and hash-locked (Python) or lockfile-pinned (JS); licenses recorded before use.
11. **Backups**: the data directory (database, blobs, documents) is backed up by the operator; the runbook
    includes a restore drill, which is run once on the owner's server before the owner's real vault is imported.

## 11. Contract and compatibility

- API **v2** (`/v2/...`) with accounts, served **alongside** v1 on the same server through milestones 1–3, so the
  directory's `0.1.1` keeps working while BRAT betas use v2 **(call)**. v1 and the device tokens are withdrawn at
  go-live (milestone 4), when the signing-in release reaches the directory; the owner's three device tokens are
  revoked then.
- **Routing (call)**: the live-editing server is reached on the same public hostname under a path prefix (e.g.
  `/sync`), routed by the gateway Caddy to its container on the internal network. Cloudflare Tunnel carries
  WebSockets on the existing hostname, so no new hostname or tunnel change is needed. Editing this project's site
  block in the shared gateway is a deploy step the owner approves (§15). Contract tests, fixtures and the
  OpenAPI drift check (ADR-008) extend to v2.
- Development builds go to the owner's devices as **BRAT betas** (`manifest-beta.json` at the repo root, which
  BRAT reads) while the directory stays on `0.1.1` until the platform passes its acceptance **(call; builder
  verifies BRAT's current behaviour)**.
- README disclosures are updated (account required, what the server stores, that the operator can read notes).

## 12. Milestones

Each milestone ends with its automated tests green in CI, its mutation checks recorded, and a device check by
the owner where noted. Security tests ship with the feature, not at the end.

1. **Accounts**: sign-in (email code, Google, generic OIDC), join modes, roles, admin pages, device sessions,
   audit log, CLI owner bootstrap, plugin sign-in replacing tokens. Device check: sign in on all four platforms.
2. **Personal sync**: vault binding and import, tree + feed, live text, attachments with resumable upload,
   on-demand large files on phones, versions, trash, quota. One user, own devices. Device check: live edit
   iPad ↔ phone, offline edits merging, interrupted upload, large file on demand.
3. **Sharing**: grants, policy module across REST/feed/passes, `Shared with me`, presence, move warnings,
   revocation. Device check: the owner and a second test account on different devices.
4. **Hardening and go-live**: measured proxy chain and rate limits, external security review of the diff,
   backup restore drill, then import of the owner's real vault, then directory release.

## 13. Acceptance (platform)

- Everything in §10 passes, including mutation checks.
- Two automated headless clients (the plugin's sync engine with a fake vault adapter) against the real
  containers: concurrent edits converge; offline edits merge; a retried create doesn't duplicate; an interrupted
  upload resumes; revocation mid-edit loses the late edit and the client is told.
- Device run by the owner on Windows, Android, iPad and iPhone (new matrix in `docs/test-matrix.md`), recorded
  with server-side evidence, including p95 edit latency over the public path.
- The owner's real vault imported with nothing lost (file count and hashes compared before and after).

## 14. Left to the builder

- Hocuspocus vs y-sweet, after the reuse review at exact revisions, against §5.2.
- How documents are persisted so Python can read them (§5.1).
- Live-follow versus catch-up strategy for notes that aren't open (§8.3).
- Database library and migration tool; local Yjs persistence library; long-poll fallback details.
- Exact UI of the sign-in, device list, share dialog, Sync panel and download buttons, within Obsidian's
  conventions and the directory lint rules.

## 15. Owner-side setup this project will need (not design questions)

- A Google Cloud OAuth client (redirect URI on the service host) if Google sign-in is wanted.
- An SMTP sending service and SPF/DKIM DNS records for the sending domain, for email codes.
- A second test account (another email) for the sharing checks.
- Approval for any change to the shared Cloudflare tunnel (S6) if WebSockets suffer from it.
- Approval for the gateway Caddy change that routes `/sync` on `knowledge-api.chronovortex.dev` to the
  live-editing server (milestone 2 deploy).
