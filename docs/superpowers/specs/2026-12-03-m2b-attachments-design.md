# Design: milestone 2B — attachments

Status: **approved by the owner 2026-12-03** (the three rulings in §2 and every **(call)** below). An addendum to the platform design
[`2026-12-01-accounts-live-sync-sharing-design.md`](2026-12-01-accounts-live-sync-sharing-design.md) (§8.4, §8.5)
and the milestone 2 addendum [`2026-12-03-m2-personal-sync-design.md`](2026-12-03-m2-personal-sync-design.md)
(§2, stage 2B). Everything not mentioned here is as those documents say. **(owner)** marks owner rulings;
**(call)** marks builder calls the owner may revisit.

## 1. Intent

Stage 2A made notes sync between the owner's iPad and Android phone; images and other non-Markdown files were left
alone, so image links in a note broke on the other device (seen in the 2A device check). Stage 2B makes every
attachment (images, PDFs, audio, video, ink files, anything that is not a `.md` note) sync as a whole file, with
the same promise as notes: **nothing is ever lost.** Interrupted uploads resume, phones do not fill up with large
files they never open, and storage is counted against the vault owner's quota.

## 2. Owner rulings for 2B

1. **Per-file size limit 256 MB** (268,435,456 bytes), operator-adjustable (`KAPI_MAX_FILE_BYTES`). Files above
   it stay on the device that has them, still work there, and are listed in the Sync panel as "too large to sync".
2. **Videos must remain embeddable** (owner, 2026-12-03). This holds three ways: links to online videos (e.g.
   YouTube) are text in the note and embed as Obsidian normally does; video files up to the limit sync like any
   attachment (on phones, on demand above the download threshold, §5.6); larger video files stay local (ruling 1).
3. **Transport: ~4 MB pieces over HTTPS on a dedicated upload route**, with one extra gateway rule that gives that
   route a larger request-body limit (owner approves the gateway edit at deploy, as for `/sync`).

## 3. Goals, non-goals, anti-goals

**Goals.** An attachment added, replaced, renamed, moved or deleted on one device does the same on the other.
Every version of an attachment is kept until the file is permanently deleted from the trash. An upload cut off by
a lost connection, a closed app or a tunnel failure resumes where it stopped. On phones and tablets, files above a
threshold download only when wanted. The owner sees their storage use, and uploads over quota are refused with a
clear message.

**Non-goals.** Live co-editing of attachments (they are whole files). Previews in the version-history modal.
Syncing files over the size limit (would need per-platform streaming reads). Selective sync of folders.
Background transfers while Obsidian is closed. Sharing (milestone 3).

**Anti-goals** (failures even if everything else works):
- A missing, partial, placeholder or empty file ever replacing real content, locally or on the server.
- A quota refusal or a stuck upload ever blocking note editing.
- A phone silently downloading large files the user never opened.
- The API host serving an uploaded file as active content (an uploaded `.html` or `.svg` running script on
  `api.chronovortex.dev`).
- De-duplication that tells one user whether another user holds a given file.

## 4. Approaches considered

| Decision | Options | Chosen |
|---|---|---|
| How file bytes travel | (a) ~4 MB pieces over HTTPS to Python on a dedicated route, gateway rule with a larger body limit; (b) pieces over the live-sync WebSocket (no gateway change, but large transfers stall live typing on the same socket and the sync server would have to forward bytes to Python, adding code at the riskiest seam); (c) ~60 KB pieces under today's 64 KB gateway limit (no change, but ~350 requests for 20 MB and ~4,400 for 256 MB through a tunnel that fails about 1 request in 10) | **(a) (owner)** |
| Reading files on phones | read the whole file into memory (Obsidian's `readBinary`), with a size limit; per-platform streaming reads (Capacitor on mobile, Node `fs` on desktop) | **whole file, 256 MB limit (owner)** |
| Who "newest" is | the commit that reaches the server last; the file's modification time | **reaches the server last (call)**: device clocks are unreliable, and the other version is kept either way |
| De-duplication scope | global (skip the upload if anyone stored the bytes); within the vault owner's own storage | **owner's own storage (call)**: global skipping is a "does anyone have this file?" oracle; the blob store may still store identical bytes once |
| Over quota | refuse everything; refuse new attachment bytes only | **attachment bytes only (call)**: notes keep syncing (and still count), so typing is never blocked |

## 5. Decisions (all **call** unless marked)

### 5.1 What syncs as a file

Every vault file that is not a `.md` note and is not excluded (the config folder, Obsidian's `.trash`, the
plugin's backup folder, invalid names — the 2A `classify` rules) becomes a tree node of kind `file`. Files of
0 bytes sync as 0-byte files. Files over the limit are classified `too-large` and listed, not synced; if one later
shrinks under the limit it syncs.

- **A synced file that grows over the limit** stays bound to its node; the server keeps its last version, and the
  file is listed as "too large to sync". Its local content is never overwritten: if a newer version arrives from
  another device, the oversized local file is first renamed beside (`<name> (from <device>).<ext>`, local only,
  still listed) and the new version is downloaded at the path. **Lowering the operator limit** affects new
  uploads only; stored versions stay and still download.
- **A rename across the `.md` boundary** (`scan.pdf` → `scan.md`, or back) changes what kind of thing the file is,
  and node kinds are immutable (2A ignores such renames, `tree.ts` `classifyLocal`). It becomes **delete plus
  create**: the old node goes to the trash with its full history, and the renamed file is created as a new node of
  the new kind. Nothing is lost.
- **Conflict-copy names keep every extension.** The 2A helper `conflictCopyPath` (`paths.ts`) keeps only `.md`;
  2B generalises it so `photo.png` becomes `photo (from iPad).png`, not `photo.png (from iPad)`, which would break
  embeds and file-type recognition.

### 5.2 Server data model (migration `0004_attachments.sql`)

- `nodes` gains `current_version_id` (files only; NULL until the first commit). A file node with no committed
  version has **no content**: devices never create a local file for it (anti-goal 1).
- `versions` gains `kind` (`text` | `file`) and the reason `upload` (a file restore reuses `restored`); SQLite
  needs a table rebuild for the CHECK change. File versions reference `blobs` exactly as text versions do.
- `uploads` (staging): id, vault id, node id, uploading user and device session, expected sha256 and size, base
  version id, bytes received (piece bitmap), created/last-activity time. Staged bytes live under the data
  directory (`staging/<upload id>`), never in the blob store until verified.
- A committed version is announced as an ordinary `node.upsert` feed event whose node carries the new `content`
  (refined at planning: no new feed kind, because the 2A beta's feed parser rejects unknown kinds and would stall
  a device that has not upgraded yet). A content commit does **not** bump the node's tree `revision`, so a rename
  racing an upload is not a spurious conflict; devices compare `content`, not the revision.
- `NodeView` gains `content: {version_id, sha256, size} | null` for files.

### 5.3 Upload protocol

1. **Start** — `POST …/vaults/{vault}/uploads` with node id, whole-file sha256, size and `base_version_id` (the
   version the device last had, or null). The server checks edit permission, the size limit and the quota (§5.8).
   - If the owner's storage already holds a blob with that hash (referenced by any version in a vault the same
     user owns), the server commits at once: no bytes move.
   - If an unexpired upload already exists for (session, node, sha256), it is returned with the pieces it already
     has, so a restarted app resumes.
   - Otherwise it creates one. The response gives the upload id, the piece size (4 MiB) and the missing pieces.
2. **Piece** — `PUT …/uploads/{id}/pieces/{index}`, raw bytes ≤ 4 MiB, with the piece's sha256 in a header. The
   server verifies the piece hash and writes it at its offset. Repeating a piece is a no-op. Only the session that
   started the upload may send pieces.
3. **Commit** — `POST …/uploads/{id}/commit`. The server verifies the whole-file sha256 from the staged bytes,
   moves them into the blob store, and in one transaction: re-checks quota, creates the version, sets the node's
   current version (newest wins, §5.5), writes a `node.upsert` feed event and updates `used_bytes`. Committing
   twice returns the same result.

Abandoned uploads expire after 24 hours without activity (maintenance job). A user may hold at most 8 open
uploads. The plugin uploads one file at a time, pieces in order, retrying a failed piece with backoff; upload
state (id, pieces sent) is kept in the plugin's IndexedDB store so it survives restarts.

### 5.4 Download protocol

`GET …/files/{node_id}/content?version=<id>` with a `Range` header; the plugin fetches 4 MiB ranges, holds them in
memory, verifies the whole-file sha256, then writes the file (a failed range retries; a download interrupted by a
restart starts again). Responses are `application/octet-stream` with `Content-Disposition: attachment`,
`X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, so the API host never renders uploaded content
(anti-goal 4). Read permission is checked per request.

### 5.5 Concurrent changes (newest wins, every version kept)

Each commit carries the device's base version. If the base is the current version, it simply becomes current. If
not (another device committed since), the commit still becomes current, the version it replaced stays in history,
and the committing device shows a notice: "photo.png: your version replaced a newer one from iPad. Theirs is in
the file's history." A local file that appears at the path of a server file this device has **never downloaded**
(for example, Obsidian creating an empty file when a missing embed is tapped) is not a new version: if its hash
matches the server's it is linked; otherwise it is renamed beside as `<name> (from <device>).<ext>` and uploaded as
a new file, exactly as binding does (platform design §8.1). Before overwriting a local file with a downloaded
version, the plugin checks that the local file still matches the version it last synced; if not, the local change
is uploaded first and the newest-wins rule applies.

**A replacement racing a delete** (of the file or a folder above it): the deletion still wins in the tree, and the
replacement is **kept as the newest version of the trashed file**, so restoring from the trash brings back the
latest content. The server accepts a commit into a node that is in the trash (not one permanently deleted); a
device holding an unsent local change uploads it before applying a remote delete, which then moves the local file
to Obsidian's trash as in 2A.

### 5.6 The plugin

- **Tracking.** Per file node, the IndexedDB store records path, current version id, sha256, size and the local
  file's mtime/size at last sync. Local changes are detected from vault events and, on startup, by comparing
  mtime/size; the file is re-hashed only when those differ, so startup does not hash every attachment.
- **Large files on phones and tablets** (`Platform.isMobile`, which includes the iPad): files above the download
  threshold (default 20 MB; operator default served by the API, user override in settings) are not downloaded
  until wanted. A note that embeds or links one shows a "Download (size)" button in its place, **in both reading
  view and live preview** (live preview is the default editing view on phones; how to hook it is left to the
  builder, §7). The Sync panel lists not-downloaded files with a Download button each and "Download all". Once
  downloaded, a file stays synced like a small one. Desktop downloads everything.
- **Binding and import.** The 2A binding plan now includes files: identical (same hash) linked without upload,
  local-only uploaded, server-only downloaded (subject to the phone threshold), differing kept server-side in
  place with the device's copy saved beside. **Devices already bound in 2A** run the same file reconciliation once
  on first start of 2B and report a summary in the Sync panel ("120 attachments identical, 3 uploaded, 1 kept
  beside"). Nothing is deleted.
- **Sync panel.** Transfer progress (file, pieces, bytes), files too large to sync, not-downloaded files, storage
  used of quota, and the last quota refusal.
- **Version history and trash in Obsidian.** The 2A history modal is note-only today (command gated to tracked
  notes in `main.ts`, note-only routes in `api.ts`, a text preview in `HistoryModal.ts`). 2B adds a file entry
  point (the "Show version history" command and the file menu, for tracked attachments), file-version routes, and
  a no-preview mode: list versions (date, device, size, reason) and restore. Restoring creates a new version
  pointing at the old bytes (no new storage). Trashed files appear in the 2A trash view and restore the same way
  as notes.

### 5.7 Limits and application security

- Piece route body limit 4 MiB + 64 KiB, set through `BodyLimitMiddleware`'s per-route overrides; every other
  route keeps 16 KiB. Piece and range routes get a per-route timeout (60 s) instead of the global 10 s.
- Rate limits per device session on start/piece/commit/download (generous for pieces, e.g. 600 per minute), and
  the open-upload cap (§5.3).
- Every new route has exactly one guard (route-inventory test) and the policy module decides edit/read
  permission, as in 2A. Mutation-check the hash verification, the session binding of uploads, the quota check,
  the dedupe scope and the download headers.
- Audit: version committed (node id, size, no names), version restored, quota refusal. No file content or names
  in logs.

### 5.8 Quota

`used_bytes` for a user = the sizes of the **distinct** blobs referenced by any version (text or file) of any
node, live or trashed, in vaults they own, plus their notes' stored Yjs state, plus the **full expected size
reserved by each open upload** into those vaults. It is recomputed inside the transaction of every change that
moves it (upload start, commit, expiry, permanent delete, emptied trash, retention) and by the maintenance job as a
safety net, and stored in `users.used_bytes` (already shown on the account page).

Upload **start** computes the new bytes the upload would add: zero if the owner already holds that blob (§5.3
skips the transfer then), otherwise its size. It refuses when `used_bytes + new bytes > quota_bytes`, and
otherwise reserves the size in the same `BEGIN IMMEDIATE` transaction, so concurrent starts cannot together pass
the quota. Commit turns the reservation into the stored blob (adding nothing if the blob arrived meanwhile through
another upload); expiry releases it. The error names whose storage is full ("Your storage is full: 9.9 GB of 10 GB"; milestone 3 uses the
vault owner's display name). Lowering a quota below usage deletes nothing; it only refuses new attachment bytes.

### 5.9 Gateway

The `api.chronovortex.dev` `/akashic-records/*` block gets a handle for the piece route with
`request_body max_size 5MB`. The existing 64 KB limit moves from the block level into each other handle, because
Caddy applies nested body limits together and the smaller one would still win. Verified first on an isolated Caddy
replica (as in 2A), edited in place, owner-approved at deploy. Cloudflare's 100 MB body limit and 100 s origin
timeout are well above one piece. The legacy `knowledge-api` host is unchanged.

### 5.10 Retention and garbage collection

File versions are **excluded** from the 30-day text-version thinning: they are kept until the node is
permanently deleted (trash expiry or emptied), which then drops its versions; the existing blob GC removes blobs
no version references. Expired staging files are deleted by the maintenance job.

### 5.11 2A follow-up

One restore records two identical before-restore versions (test matrix §5, note on B6). Record it once.

## 6. Device check (Android + iPad; Windows and iPhone skipped by owner ruling)

| # | Check |
|---|---|
| C1 | An image added on one device appears and displays in its note on the other; both directions |
| C2 | Interrupted upload resumes: start a ~100 MB video upload, cut the connection mid-way, reconnect; the server shows it resumed, not restarted |
| C3 | A file over the download threshold shows "Download (size)" in its note and in the Sync panel; tapping downloads it and it opens; an embedded video plays |
| C4 | The same image replaced on both devices while offline: both versions in history, a notice on the device that committed last |
| C5 | Restore an earlier version of a file from the history modal; it reaches the other device |
| C6 | Delete a file: it goes to Obsidian's trash on the other device; restore it from the trash view; back on both |
| C7 | Over quota: with the quota lowered below usage, adding a file shows "storage is full" and notes still sync; restore the quota and the upload proceeds |
| C8 | Both devices already holding the same attachments (bound in 2A) reconcile without duplicates or conflict copies |

Evidence comes from the server (audit log, versions, staging records), as in 2A.

## 7. Left to the plan and the builder

Exact endpoint paths and shapes (in `docs/api-contract.md` and `contracts/`), the IndexedDB schema change, the
live-preview mechanics for the download button (spike it early; reading view uses a Markdown post-processor),
audit action names, piece-upload parallelism beyond one at a time, UI wording within Obsidian's conventions, and
the operator-facing config names beyond `KAPI_MAX_FILE_BYTES`.
