# Roadmap

Gated phases. A phase is complete only when its acceptance criteria are **verified**, not when it compiles. Each
transition needs explicit owner approval. Plugins are created when their phase begins.

| Phase | Scope | Status |
|---|---|---|
| **0** | Service foundation (healthz, capabilities, connection-test, device tokens) + installable Core plugin (settings, secret token, connection view) + cross-device gate | **Complete: gate approved by the owner 2026-12-01** (evidence in [test-matrix](test-matrix.md)) |
| 1 | **Platform (redirected 2026-12-01):** user accounts (Google/OIDC/email codes, join requests, roles, admin), live server sync (Yjs, per-note passes), sharing of vaults/folders/files ([design](superpowers/specs/2026-12-01-accounts-live-sync-sharing-design.md)); milestones: accounts → personal sync → sharing → hardening and go-live. Then capture sessions + the handwriting evaluation vs Goodnotes on the real iPad (brief §6), designed separately on top of the platform; plugin modules inside `akashic-records` | **In progress. Milestone 1 accounts and milestone 2A notes sync are COMPLETE, deployed, and passed on Android + iPad (`0.2.0-beta.2`, `0.3.0-beta.1`). Milestone 2B attachment sync is in final integration: next = full gate/review, owner-approved gateway/stack roll, `0.4.0-beta.1`, and the Android + iPad attachment matrix; then milestone 3 sharing.** |
| 2 | Agent sidebar (Ask/Process/Research/Edit), server-side runtime with provider adapters, extraction pipeline with provenance, reviewable diffs and revision-checked commits; plugin: Agent | Not started |
| 3 | Recall: stable study items, FSRS scheduling (tested library), append-only review events, offline review, misconception tracking; plugin: Recall | Not started |
| 4 | Declarative interactive widgets (no arbitrary AI code), unified responsive workspace, contextual resurfacing; plugins: Interactive, Workspace | Not started |

## Phase 0 acceptance (from the brief) — evidence

| Criterion | Evidence | State |
|---|---|---|
| Working local service | `scripts/test-backend.sh` (72 tests), `scripts/e2e.sh` (real image, hardened container) | ✅ verified |
| Reproducibly installable plugin | `scripts/plugin.sh check` (lint with Obsidian's rules, typecheck, 84 tests, build, packaging gate); releases built by GitHub Actions from tags | ✅ verified (build); installed on all four platforms (Windows recorded, mobile owner-reported); listed in the community directory 2026-12-01 |
| Automated tests: auth ok, missing/invalid token, incompatible versions, network failure, timeouts, invalid responses, safe errors | backend `tests/`, plugin `tests/` (key controls mutation-checked), live e2e | ✅ verified |
| Deployment instructions for the candidate domain | [deployment-runbook](deployment-runbook.md) | ✅ written and used for the live deployment (S1–S5) |
| Remote HTTPS + auth from outside the LAN | test matrix S1–S6 | ✅ S1–S3, S5 from cvms02 through Cloudflare; S4 owner-reported on devices; ⚠️ S6 tunnel flakiness |
| Physical devices: Windows, Android (first), iPadOS, iPhone | test matrix D1–D16, I1–I4 | ✅ Windows with server-side evidence; Android, iPad, iPhone owner-reported 2026-12-01 (D9 not run on mobile; see the matrix notes) |

## Notes carried forward to later phases

- Streaming transport (Phase 2): `requestUrl` buffers whole responses. Evaluate SSE over `fetch` on mobile vs
  long-polling, and test both on the real devices before committing.
- Milestone 2B syncs non-Markdown vault files up to the operator's file-size limit (256 MiB by default) as whole
  files; larger media remains local/outside sync. The backend owns version and processing state, while the vault
  remains authoritative for approved notes.
- Phase 1 candidate evaluation (HandNote, FineNotes, Excalidraw, …) is tracked in
  [upstream-register](upstream-register.md) §2. Nothing there is approved yet.
