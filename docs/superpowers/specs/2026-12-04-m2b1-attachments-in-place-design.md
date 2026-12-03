# Design: milestone 2B.1 — attachments in place (explorer, previews, no sync panel)

Status: **approved by the owner 2026-12-04** (the three rulings in §2 and every **(call)** below). A follow-up to the deployed stage 2B
([`2026-12-03-m2b-attachments-design.md`](2026-12-03-m2b-attachments-design.md), ADR-014). Everything not mentioned
here stays as 2B built it. **(owner)** marks owner rulings; **(call)** marks builder calls the owner may revisit.

## 1. Intent

The owner's 2B device check (2026-12-04) passed functionally, but on the phone and the iPad a file that is not
downloaded yet feels missing: the file explorer does not show it, a note that embeds it says the file does not exist,
and sync state lives in a separate Sync panel. The owner wants attachments to feel present everywhere: **the file is
in the explorer with a download icon, the note shows a real preview with a Download option, and sync state is part of
the explorer and the notes instead of a separate drawer.**

## 2. Owner rulings

1. **No separate sync drawer** (owner): sync state is shown in the file explorer and in notes. The Sync panel view and
   its "Open sync panel" command are removed.
2. **Placeholder files** (owner, chosen over drawing fake explorer rows through Obsidian internals): on phones and
   tablets, a file that is not downloaded exists on disk as a **0-byte placeholder** at its real path, shown with a
   download icon. It behaves like a real file: search, links, opening it (which downloads it and opens it), and
   renaming, moving or deleting it all sync like any file. The plugin never uploads a placeholder. Accepted
   trade-off: other apps that see the vault folder (iOS Files, backups) see an empty file until it is downloaded.
3. **Real thumbnails** (owner): a note's preview of a not-downloaded file is a small picture of the actual image, a
   still frame of a video, or the first page of a PDF, made by **the device that uploaded the file** and synced
   alongside it. The server never decodes media. Other file types, and files whose thumbnail is not available, get an
   info card (type icon, name, type, size). Either way the preview has a Download button.

## 3. Goals, non-goals, anti-goals

**Goals.** Not-downloaded files are visible and usable from the explorer and from notes on phones and the iPad;
previews show what the file is before downloading; every per-file sync state is visible where the file is; nothing a
user could rely on is lost from the removed panel.

**Non-goals.** Placeholders on desktop (desktop downloads everything, as in 2B). Evicting downloaded files to free
space. Thumbnails for every format (audio, archives, office files get the info card). Server-side thumbnail
generation. Changing the 20 MiB on-demand threshold or any 2B sync rule not named here.

**Anti-goals** (2B's anti-goals stand; these sharpen them for placeholders):
- A placeholder is **never uploaded**, never written over a file that has content, and never counted as a local
  change while it is still empty.
- Deleting or renaming a placeholder is a real delete or rename (the owner accepted this); it must never silently
  delete anything else.
- The server never decodes, resizes or inspects uploaded media; thumbnails are opaque small blobs it only stores and
  serves.
- A thumbnail is never served as active content (same download headers as 2B's file content).

## 4. Approaches considered

| Decision | Options | Chosen |
|---|---|---|
| Showing not-downloaded files in the explorer | 0-byte placeholder on disk; drawing rows into the explorer through undocumented internals | **placeholder (owner)** |
| Where thumbnails come from | the uploading device renders them (it has the bytes); the server generates them (needs Pillow/ffmpeg-class decoders on untrusted media, a new attack surface) | **uploading device (owner)** |
| Where the removed panel's content goes | per-file state in the explorer + previews in notes + the rest in the plugin's settings; a status-bar item (desktop only — phones have no status bar) | **explorer + notes + settings (call)** |

## 5. Decisions (all **call** unless marked)

### 5.1 Placeholders (phones and tablets only)

- When a file node's content is above the download threshold and not pinned (2B's on-demand rule), FileManager
  creates a **0-byte file** at the node's path if nothing exists there, and records FileState status `placeholder`
  (replacing 2B's `not-downloaded`, which carried no local file). Creation is crash-safe: FileState
  `placeholder-pending` is persisted **before** the file is created and becomes `placeholder` once the file exists;
  the vault `create` event for our own placeholder is a no-op (state is `placeholder`/`placeholder-pending` and the
  file is 0 bytes). **Only files the plugin created are placeholders**: a 0-byte file that was already at the path is
  user content, and 2B's occupied-path rule applies to it (link if identical, else kept beside); a placeholder is
  never written over existing bytes.
- **Startup:** a `placeholder` or `placeholder-pending` state whose file is missing is **recreated** (an interrupted
  creation, or an outside deletion while Obsidian was closed — 2A/2B never turn an offline outside deletion into a
  remote delete, and placeholders follow that rule) **(call)**.
- **Opening a placeholder** (tapping it in the explorer or opening a link to it, Obsidian's `file-open` event)
  downloads the file (progress shown on the explorer row and in the open view), pins it, then re-opens it so the
  normal viewer shows the real file. The download icon on the explorer row does the same without opening.
- **Local changes:** a placeholder that is still 0 bytes is never a local change. If it gains content (the user or
  another app wrote a real file there), that is an ordinary **same-node** local change: uploaded with the current
  server version as its base, newest wins, the server's previous version stays in history. This **replaces** 2B's
  "split beside" rule for paths holding a placeholder (2B's rule still applies to files the plugin did not create).
  Likewise, the download write guard overwrites a still-empty placeholder freely, and treats a placeholder that gained
  content as an unsent local change (upload first, newest wins). Rename, move and delete of a placeholder are
  ordinary tree operations.
- **Remote changes:** a newer server version of a not-pinned file keeps the placeholder (no download); a server
  version at or below the threshold, or a pinned file, downloads over the placeholder as 2B downloads today; a remote
  move renames the placeholder. A **remote delete of a still-empty placeholder** has nothing to preserve:
  `beforeRemoteRemoval` returns at once and the placeholder is **deleted outright** rather than moved to Obsidian's
  trash (it holds no bytes; the server keeps the file in its trash) **(call)**. A placeholder that gained content
  follows 2B's removal rules (upload first / keep beside).
- **Upgrading a 0.4.0-beta.1 device:** an existing `not-downloaded` FileState whose path is empty gets a placeholder
  on the first start; if the path is occupied, 2B's occupied-path rule applies as before (the plugin never adopts a
  file it did not create as a placeholder). The upgrade itself downloads nothing.
- **A server version that is itself 0 bytes** is simply downloaded (no placeholder), so an empty placeholder is never
  ambiguous with a real empty file: FileState, not the size, is the authority.

### 5.2 Explorer decorations

Each file-explorer row of a tracked file whose state is not plain "synced" gets one small icon (Obsidian's `setIcon`
set) with an accessible label: **not downloaded** (download icon; tapping it downloads), **uploading / downloading**
(progress), **waiting for storage** (quota refusal), **too large to sync**, **not synced** (invalid or duplicate
name), **needs attention** (a note or file with a sync error). The file menu (long-press on mobile; Obsidian's
`file-menu` event) offers "Download", "Show version history" and a one-line explanation of the state. Decorations
attach to the explorer's rendered rows by path and re-apply when the explorer re-renders; if the explorer's markup is
not found, the plugin degrades to the file menu and settings (never errors).

### 5.3 Previews in notes

- Where a note embeds (`![[…]]`, `![](…)`) or links to a placeholder, reading view and live preview show a **preview
  card** in place of Obsidian's broken embed: the thumbnail if one exists, else the info card; plus name, size and a
  **Download** button (and progress while downloading). After the download the real embed renders (2B's re-render
  path). Plain links (not embeds) keep the 2B inline Download button.
- Because placeholders make links resolve, detection is "the link resolves to a file whose FileState is
  `placeholder`" instead of 2B's unresolved-link index; 2B's Markdown-aware scanner (R17) still decides what counts as
  a link.

### 5.4 Thumbnails

- **Made by the device that commits a version and has its bytes** (any platform), right after a successful commit:
  images the WebView can decode (via `createImageBitmap`), videos (a frame about one second in, via a `<video>`
  element on the file's resource URL), and PDFs (first page via Obsidian's `loadPdfJs`). Output: **JPEG** (WebP where
  the WebView can encode it), at most **320 px** on the long side and **48 KiB**; quality steps down until it fits; if
  it cannot fit or rendering fails or takes over 10 s, no thumbnail (info card).
- **Backfill:** a device that holds a downloaded file whose current version has no thumbnail generates and uploads
  one, idle-time, one at a time — so the owner's existing attachments gain thumbnails without re-uploading.
- **Server:** a thumbnail belongs to one file version: `PUT /v2/files/{node_id}/versions/{version_id}/thumbnail`
  (raw body ≤ 49,152 bytes, `Content-Type: image/jpeg` or `image/webp`; the server checks the magic bytes only, never
  decodes; WRITE permission; idempotent, first thumbnail wins) and
  `GET …/thumbnail` (READ permission; 2B's download headers: `application/octet-stream`, attachment, nosniff,
  no-store; the plugin creates the blob URL with the recorded type). Stored in the content-addressed blob store,
  counted in the owner's quota, deleted with its version. **No contract field and no feed event** for thumbnails
  (uploading one does not change `content.seq` or the node): devices ask for a version's thumbnail when they need it;
  a `404` is remembered for 10 minutes, then asked again **(call)**. The client derives the image type from the
  thumbnail's magic bytes (JPEG `FF D8 FF`, WebP `RIFF….WEBP`), which the server already validated.
- **Device cache and prefetch:** thumbnails are cached in the plugin's IndexedDB by version id. When a placeholder is
  created or its version changes, the device prefetches that version's thumbnail in the background (≤ 48 KiB each,
  one at a time), so a preview card also renders offline **(call)**.

### 5.5 Where the Sync panel's content goes

| Panel item | New home |
|---|---|
| Not downloaded list, Download per file | placeholders in the explorer (icon, tap) and preview cards |
| Download all | command "Download all attachments" + a button in the plugin's settings |
| Transfers | progress on the explorer row and the preview card; a count in settings |
| Too large to sync / Not synced (invalid, duplicate names) | explorer icon + file-menu explanation; a list in settings |
| Notes needing attention | explorer "needs attention" icon + file menu; a list in settings |
| Storage used of quota, last quota refusal | settings (plus the existing quota Notice) |
| First-run reconciliation summary | a one-time Notice (and the line in settings) |
| Connection state, last error | settings (already there) |

### 5.6 Server follow-up from the 2B device check

`PUT …/pieces/{index}` answers a client that disconnects mid-body (`starlette.requests.ClientDisconnect`) with a
quiet client-error log line instead of an unhandled 500 (seen once during C2; the upload resumed correctly).

## 6. Device check (Android + iPad)

| # | Check |
|---|---|
| P1 | A file over 20 MB added on one device appears on the other in the explorer with a download icon; no Sync panel exists |
| P2 | Tapping it in the explorer downloads it and opens the real file; the icon disappears |
| P3 | A note embedding a not-downloaded image shows its thumbnail card; a video shows a still frame; a PDF shows its first page; another type shows an info card; Download in the card renders the real embed |
| P4 | Renaming, moving and deleting a placeholder syncs like a file; the placeholder is never uploaded (server: no new version) |
| P5 | Existing attachments gain thumbnails over time (backfill) without new file versions |
| P6 | Settings show storage, Download all, and the lists formerly in the panel; explorer icons show uploading / waiting for storage |
| C4, C5, C7 | Re-run 2B's checks that lacked server evidence: edit the same `.canvas` on both devices offline (two versions), restore the older one, and confirm a quota-blocked file uploads after the quota is restored |

## 7. Left to the plan and the builder

Exact explorer markup hooks (spike against the Obsidian 1.15.1 bundle; degrade gracefully), the live-preview
mechanics for replacing a resolved-but-placeholder embed, thumbnail encode support per WebView (JPEG fallback), the
IndexedDB schema bump for thumbnail cache and the `placeholder` state, icon choices and copy within Obsidian's
conventions and the directory lint rules.
