# Design: milestone 2 — personal sync (builder decisions)

Status: **approved by the owner 2026-12-03** (approach and stage split; version history and trash inside
Obsidian). This is an addendum to the approved platform design
[`2026-12-01-accounts-live-sync-sharing-design.md`](2026-12-01-accounts-live-sync-sharing-design.md) (ADR-011). It
records the calls that design left to the builder (§14) and how milestone 2 is delivered. Everything not
mentioned here is as the platform design says. **(owner)** marks owner rulings; **(call)** marks builder calls the
owner may revisit.

## 1. Intent

Milestone 2 makes the server the sync for one person's own devices: a vault bound on the iPad and the Android
phone shows the same notes, edits in an open note appear on the other device within about a second, offline
edits merge on reconnect, and nothing is ever lost (versions, trash). Sharing is milestone 3.

## 2. Delivery: two stages (owner)

Each stage has its own plan, ends with a BRAT beta and an owner device check on **Android + iPad** (Windows and
iPhone are skipped by owner ruling 2026-12-03), and is merged before the next starts.

| Stage | Scope | Device check |
|---|---|---|
| **2A — notes** | vaults, binding (new or existing server vault) and import of notes and folders, tree sync and change feed, live text (Hocuspocus), offline merge, version history and restore, trash and restore, the sync server deployed behind the gateway | live edit iPad ↔ Android; offline edits on both merge; rename/move/delete propagate; restore a version; restore from trash; bind a second device to an existing server vault |
| **2B — attachments** | non-Markdown files as whole-file blobs, chunked resumable uploads, newest-wins with every version kept, on-demand large files on phones (download button, Sync panel list), quota accounting and enforcement | interrupted upload resumes; large file on demand on a phone; over-quota message |

In 2A, files other than `.md` are **left alone**: not uploaded, not deleted, listed in the Sync panel as "not
synced until attachments support". Text notes count towards no quota in 2A (2B adds the accounting).

## 3. Approaches considered

| Decision | Options | Chosen |
|---|---|---|
| Live-editing server | **Hocuspocus 4.9.0** (MIT, Node ≥ 22, release 2026-11-20): read-only connections, many documents over one socket (`HocuspocusProviderWebsocket`), token renewal on an open connection (`onTokenSync`), `closeConnections`, load/store hooks, store flush on shutdown. **y-sweet 0.9.1** (MIT, Rust): no release since 2025-09, one socket per document, no forced disconnect, its own storage format | **Hocuspocus (call)** — meets platform design §5.2 out of the box; y-sweet fails §5.2.3 and §5.2.5 and looks unmaintained |
| How Python sees document content | (a) the sync server loads and stores through Python; (b) the sync server writes files Python parses | **(a) (call)**: one writer (Python) for stored state; Python reads text with `pycrdt` (MIT) |
| Notes not open in an editor | follow every note live; open notes live and the rest caught up from the change feed | **open notes live, the rest caught up (call)** — hundreds of live documents would cost memory on phones and on the server for no visible gain |
| Version history and trash UI | existing web account pages; inside Obsidian | **inside Obsidian (owner)**: a version-history modal for the current note (list, preview, restore) and a trash view (restore). Trash inside Obsidian too is a **call**, for consistency |
| Delivery | one plan; two stages | **two stages (owner)** |

## 4. Decisions (all **call** unless marked)

### 4.1 Services and internal seams

- New workspace package `services/sync-server` (TypeScript, Hocuspocus 4.9.0), bundled with esbuild into one
  file and run on a pinned `node:22` slim image as a non-root, read-only-rootfs container with all capabilities
  dropped. Repo code still runs only in containers (`scripts/*.sh`).
- **Internal APIs use Unix sockets** in a volume shared only by the two containers (`/run/akashic`), not network
  ports, so no proxy or network misconfiguration can expose them. Each request also carries a shared internal
  secret (file in the stack's secrets), compared in constant time. Python serves `/internal/*` on its socket with
  its own route inventory and guard; the sync server serves its kick and apply endpoints on its socket.
- **One path for note content, both ways**: note content enters and leaves only through the sync server (live
  connections for open notes, the plugin's short-lived connections to catch up or push notes that are not open,
  and Python's restore requests). Python's HTTP API carries tree metadata and version previews, never live content.
  Creating a note on the server creates an empty document; its text arrives through the sync server. This also
  keeps every HTTP body under the gateway's 64 KB limit. Python stores what the sync server's store hook sends and
  **merges** it with what it already holds (CRDT merge), so a stale or out-of-order store can never drop content.
- **A note's Yjs history is created exactly once**, by the device that creates the note. Every other replica
  starts from the server's state, including a device binding to a server vault that already holds an identical
  copy of the file. Two replicas each inserting the same text independently would duplicate it.

### 4.2 Passes and kicks

- Passes are EdDSA (Ed25519) compact JWS issued by Python (joserfc, already a dependency): `iss`, `aud`
  (`akashic-sync`), `sub` (user), `sid` (device session), `doc` (note id), `mode` (`read`/`edit`), `iat`, `exp`
  (5 minutes), `jti`, header `kid`. The sync server verifies them with `node:crypto` against public keys fetched
  from Python's internal API (refetched on an unknown `kid`), so key rotation needs no restart.
- The sync server closes a connection when its pass expires unless the plugin renewed it on the open connection.
  Passes are issued in batches; inaccessible and nonexistent ids are both simply absent.
- Kicks (sign-out, admin sign-out, suspension, deletion, trashing a note) go through a small outbox in Python:
  sent at once, retried until the sync server acknowledges or the longest pass lifetime has passed. In 2A the only
  user is the vault owner, but read-only connections are built and tested now (platform design §5.2.2).

### 4.3 Data model (Python, migration `0002_sync.sql`)

`vaults`, `nodes` (tree; unique live name per folder case-insensitively via a normalised `name_key`), `documents`
(merged Yjs state per note), `versions` (text snapshots; text stored in a content-addressed blob store on disk that
2B reuses for attachments), `feed_events`, `tree_ops` (idempotency records for client operation ids, kept 7
days), `kick_outbox`. **Feed events are recorded per vault and filtered per user when read** through the policy
module, rather than fanned out per user at write time as platform design §6 sketched. This keeps permission
changes in milestone 3 from leaving stale per-user rows.

### 4.4 Change feed

A WebSocket from Python per device session pushes feed events. Browsers cannot set an `Authorization` header on a
WebSocket, and query strings reach logs, so the access token travels in the `Sec-WebSocket-Protocol` header. A
non-blocking `GET …/feed?after=<seq>` serves catch-up on every reconnect and is polled every 30 s only while the
socket cannot connect. Uvicorn gains WebSocket support (`wsproto`), and its connection limit is raised and made
configurable, since sockets are long-lived.

### 4.5 The plugin

- `src/sync/` behind a `VaultAdapter` seam (Obsidian implementation plus an in-memory fake), so the same engine
  runs headless in tests and in the two-client end-to-end check.
- Local state (binding, node map, operation queue, feed cursor, Yjs updates) lives in **one IndexedDB database
  per Obsidian vault and device**, not in `data.json`, which other sync tools may copy between devices. It is
  written with a small first-party store; `y-indexeddb`'s one-database-per-document layout does not suit hundreds
  of notes. The note file on disk is the second copy: on startup the plugin compares it with the last synced
  text and turns differences into edits.
- Bundled libraries: `yjs`, `y-protocols`, `lib0`, `y-codemirror.next`, `@hocuspocus/provider` (+ its
  dependencies), a small diff library for the character-level minimal diff, and a zip writer for the pre-import
  backup. Each is reviewed at its exact version and recorded in `docs/upstream-register.md` before use;
  `check-package.mjs` moves from "first-party only" to an allow-list (and allows `@codemirror/state` and
  `@codemirror/view`, which Obsidian provides); a third-party notices file ships with the release.
- Obsidian's config folder is `app.vault.configDir`, not always `.obsidian`; it and Obsidian's `.trash` are never
  synced.

### 4.6 Routing

The live server is reached at `https://api.chronovortex.dev/akashic-records/sync` (the host was split in
milestone 1, after the platform design named `knowledge-api.chronovortex.dev/sync`). The change feed uses the
existing API path. The gateway change is a deploy step the owner approves.

## 5. Constraints carried from milestone 1

Global request body limit of 16 KiB and request timeout of 10 s (routes that need more get explicit per-route
limits); `filterwarnings = error`; hash-locked Python dependencies; TypeScript 6.0.3; `minAppVersion` 1.11.4;
Obsidian lint with 0 errors; every route carries exactly one guard (route inventory test); mutation-check every
security control.

## 6. Left to the stage plans

Exact endpoint shapes, retention job scheduling, the editor-binding mechanics for Obsidian's CodeMirror 6 editor
(Relay's Obsidian plugin is prior art; check its license before reading its code closely), the diff and zip libraries, and every UI detail within Obsidian's
conventions and the directory lint rules.
