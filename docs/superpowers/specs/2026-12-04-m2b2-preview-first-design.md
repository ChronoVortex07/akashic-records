# Design: milestone 2B.2 — files show up at once (preview before the upload finishes)

Status: **approach approved by the owner 2026-12-04** ("Preview first"); the rest of this document is builder calls
awaiting the owner's review. A follow-up to the deployed stages 2B
([`2026-12-03-m2b-attachments-design.md`](2026-12-03-m2b-attachments-design.md), ADR-014) and 2B.1
([`2026-12-04-m2b1-attachments-in-place-design.md`](2026-12-04-m2b1-attachments-in-place-design.md), ADR-015).
Everything not mentioned here stays as 2B and 2B.1 built it. **(owner)** marks owner rulings; **(call)** marks
builder calls the owner may revisit.

## 1. Intent

After the 2B.1 device check the owner wrote: "I would like for sharing of files to be done faster. Even if a file is
not completely uploaded to the server yet, it should show as the preview version as fast as the server can handle
it. I expect it to be almost instant like how text sync is. Other parts look right." ("Sharing" here means a file
reaching the owner's other devices, not M3 sharing.)

The production access log of that check (2026-12-04, Android phone and Windows desktop) shows where the time goes:

| File | Direction | Until the other device had anything |
|---|---|---|
| 556 KB pasted images | Windows → Android | 0.3 s |
| 42 MB video whose bytes the server already held | Windows → Android | 0.36 s (no bytes moved) |
| 237 MB installer | Windows → Android | 18 s |
| 70 MB video | Android → Windows | **90 s** |

The note embedding the video reached Windows at once (live text), but **a file exists for other devices only after
its last byte is committed** (`FileManager.queueDownload` ignores a node with no content). The phone uploaded at
~0.8 MB/s and the server spent under 0.1 s per 4 MiB piece, so the wait was the sender's connection; no server change
makes the full file arrive sooner. What can be almost instant is the file's **presence and preview**.

The same log shows a 2B.1 defect: a device that asks for a thumbnail before the sender has posted it (Android asked
76 ms early at 13:23:13) is told "none" and does not ask again for 10 minutes, because the sender renders the
thumbnail only after the commit and its arrival is not announced.

## 2. Owner rulings

1. **Preview first** (owner, chosen over also relaying bytes to other devices during the upload): the sending device
   announces a file and posts its thumbnail before sending the bytes; other devices show the file (explorer entry
   and preview card with progress) within about a second of the announcement; the file itself is available when the
   upload ends (desktop downloads it automatically, phones and the iPad follow the 20 MB rule).

## 3. Goals, non-goals, anti-goals

**Goals.** A new file added on one device appears on the owner's other devices — in the explorer and as a preview card
in notes that embed it — within about a second of the sender announcing it, with upload progress, on phones, the
iPad and desktop. Thumbnails appear as soon as they exist; no device waits on a remembered "no thumbnail".

**Non-goals.** Making the full file arrive sooner (the sender's uplink is the limit); relaying or serving bytes of an
unfinished upload; progress for **new versions of a file other devices already have** (they keep the current version
until the new one is committed, as today) **(call)**; changing the 20 MiB on-demand threshold, the 4 MiB piece size
or any 2B/2B.1 rule not named here.

**Anti-goals** (2B and 2B.1 anti-goals stand):
- The server never serves the bytes of an uncommitted upload to anyone, including the uploader.
- An incoming placeholder is a 2B.1 placeholder: never uploaded while empty, never written over a file with content.
- Announcing must not make the sender hold more file bytes in memory than today (one file's bytes at a time).
- The server never decodes media; thumbnails stay opaque, magic-byte-checked blobs served with download headers.
- Plugin 0.4.0-beta.2 devices keep working unchanged against the new server (they simply see files at commit).

## 4. Approaches considered

| Decision | Options | Chosen |
|---|---|---|
| What other devices get early | the preview and an "uploading" state; also the bytes, relayed piece by piece during the upload (saves only the final download, 2–5 s in the owner's test, and serves unverified bytes) | **preview only (owner)** |
| How other devices learn of an upload | the node itself carries an `incoming` description and every change to it writes a `node.upsert` feed event (existing push channel, no new event kind — older plugins reject unknown kinds); a separate progress endpoint polled while a card is visible (no explorer progress, more requests) | **`incoming` on the node + feed events (call)** |
| What a thumbnail belongs to | the file's content (file + content hash), so an upload's thumbnail is its version's thumbnail with no second request; one version (2B.1), which cannot exist before the commit | **file + content hash (call)** |
| How a device knows a thumbnail exists | a `thumbnail` flag on the node's content and incoming descriptions, with a feed event when one is posted; keep asking and remembering 404s for 10 minutes (2B.1) | **flag + event (call)**, replacing the 10-minute memory |

## 5. Decisions (all **call** unless marked)

### 5.1 The sender announces before sending bytes

- A file's upload has two steps: **announce** (hash the file, `POST …/uploads` as today, then render and post its
  thumbnail) and **send** (pieces, then commit). Announcing is part of the single upload entry that 2B.1's S11
  invariant guards: a plugin-made empty placeholder is never announced, exactly as it is never uploaded.
- **Every queued upload is announced as soon as it is queued**, one file at a time, ahead of the piece sender; pieces
  still go one file at a time in queue order. The server's limit of 8 open uploads per user stays; files beyond it
  are announced as slots free up.
- Announcing reads and hashes a file without keeping its bytes; the sender re-reads them when that file's turn to
  send comes. If the file changed in between, 2B's existing mismatch path cancels the announced upload and announces
  the new content. (The file about to be sent may keep its bytes from the announce read, as today.)
- **Thumbnail order:** the thumbnail is rendered from the bytes being uploaded and posted right after the start
  request answers (open, or committed at once when the server already held the bytes), before the first piece. The
  render keeps 2B.1's limits (≤ 320 px, ≤ 49,152 bytes, JPEG or WebP, give up after 10 s). It is posted only if the
  local file still has the hashed size and mtime; otherwise the new content gets its own announcement.
- Timing the owner should expect: announcing waits for the hash (about 1.4 s for the 70 MB video on the Android
  phone, 0.8 s for the 237 MB installer on Windows); the preview follows when the thumbnail is rendered.

### 5.2 The server's `incoming` description

- A file node with **no current version** that has an open upload carries
  `incoming: { sha256, size, received, device_name, thumbnail }` in every node view (tree snapshot, feed, op
  results): `received` is the bytes of verified pieces, `device_name` the uploading session's device name,
  `thumbnail` whether a thumbnail exists for that content. Otherwise `incoming` is `null`. If several open uploads
  target the same new node, the most recently active one is described.
- **Feed events:** the server writes a `node.upsert` event for the node when `incoming` appears (upload start), when
  it changes content (a cancelled upload replaced by a new one), when its thumbnail is posted, on progress — **at most
  one progress event per upload every 2 s, and only after at least another 5 % of the file arrived** — and when it
  disappears (commit, which already writes one; cancellation; the 24-hour expiry of an abandoned upload; the node's
  deletion, which already writes `node.removed`).
- None of these events change `content.seq` (2B's per-node content ordering); a node's content is unchanged until
  the commit.

### 5.3 Thumbnails belong to content, and their arrival is announced

- A thumbnail is stored per **(file node, content sha256)**: `PUT/GET /v2/files/{node_id}/thumbnails/{sha256}`.
  PUT needs WRITE permission and is accepted only while the node has a version or an open upload with that hash;
  otherwise 404. All other 2B.1 rules stay: raw body ≤ 49,152 bytes, `image/jpeg` or `image/webp`, magic bytes
  checked and never decoded, first thumbnail wins, idempotent, stored in the blob store and counted in the owner's
  quota, GET with READ permission and 2B's download headers.
- A version's thumbnail is the thumbnail of (its node, its sha256), so an upload's thumbnail becomes the committed
  version's at once, and a restored version (which points at old bytes) gets its thumbnail back.
- A thumbnail is deleted when no version and no open upload of that node has that hash any more (with the paths that
  delete versions, purge nodes and expire or cancel uploads).
- `content` gains `thumbnail: bool` beside `incoming.thumbnail`. Posting a thumbnail for a node's current or incoming
  content writes a `node.upsert` event (this reverses 2B.1's "no feed event for thumbnails").
- 2B.1's version routes (`…/versions/{version_id}/thumbnail`) stay as aliases of (node, that version's sha256) so
  0.4.0-beta.2 devices keep working.
- The plugin fetches a thumbnail only when the flag says one exists, and fetches again when a flag turns true; the
  10-minute "missing" memory goes. Against a server without the flag (an older operator), the plugin keeps 2B.1's
  behaviour.

### 5.4 What other devices show

- **Incoming placeholder, on every platform.** When a node has `incoming` and nothing exists at its path, the device
  creates a 2B.1 placeholder there (0-byte file, plugin-made, crash-safe `placeholder-pending` first) with a new
  FileState marker that it is incoming. This extends 2B.1 placeholders to desktop, **only while a file is incoming**:
  at the commit, desktop downloads over its placeholder at once, and phones and the iPad download it if it is at or
  under the threshold or pinned, or keep it as an ordinary placeholder (Download button) above it. The sender never
  creates one for its own announcement (its file is at the path).
- **Explorer:** an "uploading from another device" icon with the label "Uploading from Android phone — 40%";
  after 2 minutes without a progress change (measured on the receiving device), "Waiting for Android phone — 40%".
- **Preview card** (2B.1's card, reading view and live preview): the thumbnail when `incoming.thumbnail` is true,
  else the info card; name, size and "Uploading from Android phone — 40%" (or "Waiting for …") in place of the
  Download button. The thumbnail swaps in when its event arrives. At the commit the card becomes 2B.1's card (or the
  real embed once downloaded) with no reload.
- **Opening an incoming file** (tap in the explorer, or a link): it is pinned, the open view shows the card with
  progress and "Opens when the upload finishes", and when the commit arrives it downloads and re-opens as 2B.1's
  open-placeholder flow does.
- **The upload goes away without a commit** (cancelled, expired after 24 hours, or the sender deleted the file): a
  still-empty incoming placeholder is deleted outright (it holds nothing; the server has no version). If the user
  wrote content into it meanwhile, it is an ordinary local change under 2B.1's rules (uploaded; newest wins).
- **Mixed devices:** a receiving device on 0.4.0-beta.2 ignores `incoming` (response parsers ignore unknown fields)
  and sees the file at the commit, as today. The extra `node.upsert` events for an unchanged node are no-ops there; a
  test on today's FileManager proves that before the change lands.

### 5.5 Timing targets and evidence

- **Target:** a receiving device that is online shows the incoming file within **2 s** of the sender's upload start,
  and its thumbnail within 2 s of the thumbnail PUT.
- **Evidence:** the access log already gives both ends: the sender's `POST …/uploads` and thumbnail `PUT`, and the
  receiver's thumbnail `GET`. The e2e harness asserts the receiver's incoming placeholder and thumbnail before the
  sender's first piece (by holding the sender's pieces).

## 6. Device check (Android + iPad; Windows and iPhone skipped by owner ruling)

| # | Check |
|---|---|
| Q1 | A ~70 MB video added on one device: within a few seconds the other shows it in the explorer with the uploading icon and, in a note that embeds it, a card with its still frame and a rising percentage; at the end the card offers Download (over 20 MB). Server: receiver's thumbnail GET within 2 s of the sender's thumbnail PUT |
| Q2 | A photo under 20 MB: appears and downloads on its own within about a second plus the upload |
| Q3 | Tapping the file while it is still uploading says it opens when the upload finishes, then opens it |
| Q4 | Turning the sender's network off mid-upload: the receiver shows "Waiting for …" after 2 minutes; turning it back on resumes and completes |
| Q5 | Deleting the file on the sender mid-upload removes it from the receiver |
| Q6 | Re-adding a file whose bytes the server already holds: the preview appears at once (the 13:23:13 race) |

## 7. Left to the plan and the builder

The thumbnails table migration (re-key existing rows by their version's node and sha256), where the progress
throttle lives (a per-upload "last announced" column or in-process state), the FileState shape for the incoming
marker and its IndexedDB bump, the thumbnail cache key on the device (content hash rather than version id), icon
choice and copy within Obsidian's conventions and the directory lint rules, and how the announce step shares the
upload state machine (intent ids, receipts, cancel-by-intent) without a second upload path.
