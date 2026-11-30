# Upstream and license register

Project license: **not yet chosen** (open question Q5). Policy: prefer MIT/BSD/Apache-2.0. Copyleft, restricted or
unlicensed code needs explicit approval before it is incorporated. No vendored or forked code exists yet.

## 1. Dependencies in use (Phase 0)

Versions are exact pins from `backend/requirements*.lock` (hash-locked) and `pnpm-lock.yaml`. Licenses were read
from installed package metadata on 2026-11-30, not from memory.

### Shipped at runtime: backend image (`knowledge-api`)

| Package | Version | License | Why |
|---|---|---|---|
| fastapi | 0.165.0 | MIT | HTTP framework |
| starlette | 1.10.0 | BSD-3-Clause | ASGI toolkit (via fastapi) |
| pydantic / pydantic-core | 2.14.4 / 2.50.5 | MIT | Schemas and validation |
| uvicorn | 0.55.0 | BSD-3-Clause | ASGI server |
| anyio | 4.16.0 | MIT | Timeouts (via starlette) |
| h11 | 0.16.0 | MIT | HTTP/1.1 parser (via uvicorn) |
| click | 8.5.1 | BSD-3-Clause | via uvicorn |
| idna | 3.20 | BSD-3-Clause | via anyio |
| opentelemetry-api | 1.45.2 | Apache-2.0 | via fastapi (new hard dependency; not configured or exporting) |
| annotated-doc, annotated-types, typing-inspection | 0.0.7, 0.8.0, 0.4.5 | MIT | via fastapi/pydantic |
| typing-extensions | 4.16.0 | PSF-2.0 | via pydantic |
| Base image `python:3.13-slim-trixie` | digest `sha256:168d3a5d…` | Debian packages (various) + PSF | Pinned by digest. The IDE scanner reported 6 high CVEs in base packages at pin time; re-pin on each release. |

### Shipped at runtime: plugin bundle (`main.js`)

**First-party code only.** `obsidian` is external (provided by the app). The bundle contains no third-party code,
so it carries no third-party notices. `scripts/check-package.mjs` fails the release if the bundle `require`s
anything other than `obsidian`.

### Development and test only (never shipped)

- Python: pytest 9.2.0 (MIT), httpx2/httpcore2 2.16.2 (BSD-3), pluggy, iniconfig (MIT), packaging (Apache-2.0
  OR BSD-2), Pygments 2.21.0 (BSD-2), truststore 0.10.5 (MIT), pip (MIT).
- JS (51 packages): MIT ×43 (incl. esbuild 0.28.2, vitest 5.1.2, vite 8.4.0, rolldown 1.3.4, obsidian typings
  1.11.4, @codemirror/* peers), Apache-2.0 ×4 (typescript 7.0.2 and its native binary), BSD-3 ×1, ISC ×1,
  **MPL-2.0 ×2: lightningcss 1.33.0** (transitive via vite). MPL is file-level copyleft. It is acceptable here
  because it is a build/test tool that is never bundled or distributed.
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
