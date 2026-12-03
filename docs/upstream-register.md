# Upstream and license register

Project license: **MIT** (2026-11-30, `LICENSE`). Policy: prefer MIT/BSD/Apache-2.0. Copyleft, restricted or
unlicensed code needs explicit approval before it is incorporated. No vendored or forked code exists yet.

## 1. Dependencies in use (Phase 0)

Versions are exact pins from `backend/requirements*.lock` (hash-locked) and `pnpm-lock.yaml`. Licenses were read
from installed package metadata on 2026-11-30, 2026-12-02 and 2026-12-03, not from memory.

### Shipped at runtime: backend image (`knowledge-api`)

| Package | Version | License | Why |
|---|---|---|---|
| fastapi | 0.165.0 | MIT | HTTP framework |
| starlette | 1.10.0 | BSD-3-Clause | ASGI toolkit (via fastapi) |
| pydantic / pydantic-core | 2.14.4 / 2.50.5 | MIT | Schemas and validation |
| uvicorn | 0.55.0 | BSD-3-Clause | ASGI server |
| wsproto | 1.3.2 | MIT | WebSocket protocol implementation selected by uvicorn for long-lived sync feed sockets |
| anyio | 4.16.0 | MIT | Timeouts (via starlette and pycrdt) |
| h11 | 0.16.0 | MIT | HTTP/1.1 parser (via uvicorn) |
| click | 8.5.1 | BSD-3-Clause | via uvicorn |
| idna | 3.20 | BSD-3-Clause | via anyio |
| Jinja2 | 3.1.6 | BSD-3-Clause | HTML and email templates |
| MarkupSafe | 3.0.4 | BSD-3-Clause | via Jinja2 |
| joserfc | 1.8.0 | BSD-3-Clause | OIDC/JWT verification |
| cryptography | 51.0.0 | Apache-2.0 OR BSD-3-Clause | via joserfc |
| cffi | 2.1.1 | MIT-0 | via cryptography |
| pycparser | 3.12 | BSD-3-Clause | via cffi |
| httpx2 | 2.16.2 | BSD-3-Clause | Runtime OIDC HTTP client |
| httpcore2 | 2.16.2 | BSD-3-Clause | via httpx2 |
| truststore | 0.10.5 | MIT | via httpx2/httpcore2 |
| pycrdt | 0.14.13 | MIT | Reads and merges stored Yjs document updates; depends on anyio |
| opentelemetry-api | 1.45.2 | Apache-2.0 | via fastapi (new hard dependency; not configured or exporting) |
| annotated-doc, annotated-types, typing-inspection | 0.0.7, 0.8.0, 0.4.5 | MIT | via fastapi/pydantic |
| typing-extensions | 4.16.0 | PSF-2.0 | via pydantic |
| Base image `python:3.13-slim-trixie` | digest `sha256:168d3a5d…` | Debian packages (various) + PSF | Pinned by digest. The IDE scanner reported 6 high CVEs in base packages at pin time; re-pin on each release. |

### Shipped at runtime: plugin bundle (`main.js`)

The sync libraries below are approved for the plugin bundle. `obsidian`, `@codemirror/state`, and
`@codemirror/view` remain external and are provided by Obsidian. The packaging gate rejects any other external
`require`, Node `process` APIs, inline source maps, or a bundle at least 600 KB. It also requires the complete
[`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) inventory and copies it into every release package. Installed
package metadata and license files were checked on 2026-12-03. The lock resolves one `yjs@13.6.33` for the
workspace.

| Package | Version | License | Why / transitive packages |
|---|---|---|---|
| @akashic-records/sync-shared | 0.1.0 | MIT | First-party shared ids, name validation and text-diff adapter; depends on fast-diff |
| @hocuspocus/provider | 4.9.0 | MIT | Browser/mobile live-document provider; depends on @hocuspocus/common and @lifeomic/attempt and peers with yjs/y-protocols |
| @hocuspocus/common | 4.9.0 | MIT | Provider wire protocol; transitive, depends on lib0 |
| @lifeomic/attempt | 3.1.0 | MIT | Provider retry/backoff helper; transitive, no runtime dependencies |
| yjs | 13.6.33 | MIT | CRDT document; depends on lib0 |
| y-protocols | 1.0.7 | MIT | Sync and awareness protocols; peers with yjs and depends on lib0 |
| lib0 | 0.2.120 | MIT | Yjs/Hocuspocus primitives; depends on isomorphic.js |
| isomorphic.js | 0.2.5 | MIT | Browser-compatible platform helpers; transitive, no runtime dependencies |
| y-codemirror.next | 0.3.6 | MIT | CodeMirror 6/Yjs editor binding; depends on lib0 and peers with Obsidian's CodeMirror and yjs |
| fast-diff | 1.3.0 | Apache-2.0 | Character-level minimal text diff; no runtime dependencies |
| fflate | 0.8.3 | MIT | Browser/mobile zip writer for pre-import backups; no runtime dependencies |

### Shipped at runtime: sync-server image

Installed package metadata and the exact Hocuspocus 4.9.0 source were reviewed on 2026-12-03. Hocuspocus is
MIT and declares Node ≥ 22. The image bundles one physical `yjs@13.6.33` copy shared by the server,
`y-protocols`, and `@akashic-records/sync-shared`.

| Package | Version | License | Why / transitive packages |
|---|---|---|---|
| @hocuspocus/server / @hocuspocus/common | 4.9.0 / 4.9.0 | MIT | Collaboration server and shared wire protocol |
| yjs / y-protocols | 13.6.33 / 1.0.7 | MIT / MIT | CRDT document and sync/awareness protocol peers |
| lib0 / isomorphic.js | 0.2.120 / 0.2.5 | MIT / MIT | Hocuspocus and Yjs primitives; lib0's only runtime dependency |
| crossws | 0.4.17 | MIT | Node WebSocket adapter; its `srvx` peer is optional and is not installed |
| async-mutex / tslib | 0.5.0 / 2.9.1 | MIT / 0BSD | Per-document durable-store serialization and TypeScript helpers |
| kleur | 4.1.5 | MIT | Hocuspocus server diagnostics |

Reuse review at 4.9.0: `MessageReceiver.ts` rejects both sync-step-2 and ordinary Yjs updates when
`connection.readOnly` is set, while its awareness path remains enabled. `Connection.requestToken()` emits the
token-sync request that makes an open provider call its current token callback, and `ClientConnection.ts` sends
that reply through `onTokenSync`. `Hocuspocus.closeConnections()` performs per-document logical closes, which is
important for a socket multiplexing many documents. `Server.destroy()` closes connections, calls
`flushPendingStores()`, and waits for documents to unload, so the wrapper delegates graceful shutdown to it.
`openDirectConnection()` uses the same load/store hooks and its disconnect waits for persistence. No upstream
source was copied or modified.

### Development and test only (never shipped)

- Python: pytest 9.2.0 (MIT), pluggy, iniconfig (MIT), packaging (Apache-2.0 OR BSD-2), Pygments 2.21.0
  (BSD-2), pip (MIT).
- JS (325 packages, re-read 2026-12-03 after adding the editor test runtime and real history coverage): MIT ×275,
  Apache-2.0 ×25 (incl. typescript 6.0.3), ISC ×9, BSD-2/3 ×9, BlueOak-1.0.0 ×3, Python-2.0 ×1 (argparse),
  and **MPL-2.0 ×3**: lightningcss (via vite) and
  eslint-plugin-no-unsanitized (via eslint-plugin-obsidianmd). MPL is file-level copyleft. It is acceptable here
  because these are build/lint tools, never bundled or distributed. Direct dev deps: esbuild 0.28.2, vitest 5.1.2,
  typescript 6.0.3, obsidian typings 1.11.4, **happy-dom 21.0.4 (MIT; editor tests only)**,
  **@codemirror/commands 6.8.1 (MIT; editor history test only)**, eslint 9.39.5,
  eslint-plugin-obsidianmd 0.6.0, typescript-eslint 8.74.0. happy-dom's exact transitives are
  @types/whatwg-mimetype 3.0.2 (MIT), @types/ws 8.18.2 (MIT), buffer-image-size 0.6.4 (MIT), entities 7.0.1
  (BSD-2-Clause), whatwg-mimetype 3.0.0 (MIT), and ws 8.23.1 (MIT). @codemirror/commands' newly resolved exact
  transitives are @codemirror/language 6.13.1 (MIT), @codemirror/streamparser 6.0.0 (MIT), @lezer/common 1.5.7
  (MIT), @lezer/highlight 1.2.5 (MIT), and @lezer/lr 1.4.13 (MIT); its other dependencies were already present.
  Installed package metadata and license files for all thirteen additions were checked on 2026-12-03; 21.0.4
  was the latest exact happy-dom 21.x release, while commands 6.8.1 was selected to match Obsidian 1.11.4's
  CodeMirror 6.5 state API.
- GitHub Actions (CI/release, pinned by commit SHA): actions/checkout v7.0.1, actions/setup-node v7.1.0,
  pnpm/action-setup v6.1.1, actions/attest-build-provenance v4.2.2.
- Tooling images: `node:22-bookworm-slim@sha256:be979e55…` (+ pnpm 12.23.0), `ghcr.io/astral-sh/uv:python3.13-trixie-slim`
  (lockfile generation only).
- pnpm policy: `allowBuilds: {esbuild: false}`, so **no dependency install scripts run**. esbuild's binary arrives
  as its platform optional dependency.

## 2. Candidates for later phases: NOT evaluated, NOT approved

Each needs, at an exact revision: source inspected, license (wrapper vs underlying library), transitive deps,
architecture, tests, platform support (incl. mobile), maturity, file format, performance, and dependence on
paid/proprietary services. Then the cheapest reuse mechanism is chosen (pinned bundled library, extracted
component, controlled fork, or original).

| Phase | Candidates | Notes to check |
|---|---|---|
| 1 Handwriting | HandNote, FineNotes (incl. older permissive revisions), Excalidraw, perfect-freehand | Writing quality on the real iPad vs Goodnotes first; FineNotes' license history; Excalidraw library (MIT) vs plugin |
| 1 Capture | QuickAdd, PDF++, Advanced Audio Recorder, Audio Timestamp Player, Whisper, Lecture Companion, Obsidian Web Clipper | Mobile support, recording + ink concurrency |
| 2 Agent | AgentHub, Agent Sidebar, Copilot, Agent Client Protocol SDK | Server-side runtime fit, provider lock-in |
| 3 Recall | Flashcard Studio, True Recall, Obsidian Spaced Repetition, MCQ Tracker, ts-fsrs | ts-fsrs (scheduling library) vs plugin wrappers |
| 4 Interactive | Excalidraw library, Plot, Plotly.js | Bundle size on mobile, renderer safety |
| 2 Backend extraction | faster-whisper, Docling, FFmpeg, document parsers | FFmpeg build licensing (LGPL vs GPL builds) |

## 3. Forks and extracted sources

None. When one is added, record: upstream URL, exact commit, license and notice files kept, local changes, and
update procedure (reviewed, tested release only, with no automatic upstream pulls).
