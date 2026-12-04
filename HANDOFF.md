# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases. **Phase 0 is complete** (owner approved the gate 2026-12-01) and the **Phase 1
platform is in progress**. Design decisions are in `docs/decisions.md` (ADR-016 is the latest), and evidence is in
`docs/test-matrix.md`.

## State (Phase 0, 2026-12-01)

- **Phase 0 is built and verified locally** with `scripts/check.sh`: backend 72 tests; plugin lint (Obsidian's
  rules, 0 errors, 0 warnings) + typecheck + 84 tests + build + packaging gate; live client/server e2e 8 tests; compose
  checks. Key controls were mutation-checked.
- **Remote:** the author's deployment uses the shared API host
  `https://api.chronovortex.dev/akashic-records` and the user-side browser host
  `https://akashic-records.chronovortex.dev` through Cloudflare Tunnel. The legacy
  `https://knowledge-api.chronovortex.dev` host remains for Phase 0 / directory `0.1.1` devices until migration
  (milestone 4 at the latest). S1–S3 and S5 pass. The shared tunnel showed about 1 in 10 requests slow or failing
  with a 520 (S6), which is not this service.
- **Distribution:** renamed from the provisional "Learning Suite" to **Akashic Records** (`akashic-records`),
  made public under MIT, released through GitHub Actions from `x.y.z` tags. **Listed in the community directory**
  by 2026-12-01 (in `community-plugins.json`); the `0.1.1` scan has one info-only note
  (`docs/community-directory.md`). Account-capable betas reach the owner's devices as GitHub pre-releases through
  BRAT (*Add beta plugin* → `ChronoVortex07/akashic-records` → track latest); the community directory stays on
  `0.1.1` until milestone 4. The earlier self-hosted update channel (ADR-009) was removed because directory policy
  forbids self-updating plugins.
- **Devices:** Windows desktop passed D1–D13, D16 and I4 with server-side evidence (2026-12-01, Obsidian 1.15.1,
  Windows 10.0.26200, token `windows-desktop`). Android, iPad and iPhone are **owner-reported** passing
  (2026-12-01). The access log holds three mobile round trips (`android-phone` ×2, `ipad` ×1), no iPhone token,
  and no `401` from mobile; D9 (operator revocation) did not run on mobile. Details in `docs/test-matrix.md` §3.

## Milestone 1 (accounts) — COMPLETE 2026-12-03 (deployed, beta 0.2.0-beta.2, device check passed)

- **Tasks 1–15 are built, reviewed and merged** into `main` and pushed (CI green); deployed to cvms02 as `knowledge-api:062365165d4b` (backup of the
  pre-roll data/config in `/srv/dev/archives/akashic-records-pre-m1-20261202`); beta `0.2.0-beta.1` is a GitHub
  pre-release for BRAT. Owner account created for the owner's email; join mode `approval`; email codes `disabled`:
  SQLite + migrations, credentials/audit/rate limits, accounts with join modes and roles, device sessions with
  PKCE codes and rotating refresh tokens (30 s retry grace), email codes, Google/generic OIDC, API v2 with a
  guard on every route, browser sign-in/account/admin pages, deployment config + runbook "Accounts (API v2)",
  plugin PKCE/session manager/sign-in flow/UI, live e2e on v2, and a BRAT beta channel (GitHub pre-releases,
  ADR-012; BRAT ≥ 1.1.0 ignores `manifest-beta.json`, so there is none).
- **Production host split:** API clients use `https://api.chronovortex.dev/akashic-records`; sign-in, account and
  admin pages use `https://akashic-records.chronovortex.dev`; `https://knowledge-api.chronovortex.dev` remains
  the legacy Phase 0 / directory `0.1.1` host until those devices migrate (milestone 4 at the latest).
- Every task had a Codex review (Astra on the security-heavy ones) and fix rounds; a two-seat final review then a
  fix wave. `scripts/check.sh` passed at the branch head on 2026-12-02: backend 883, plugin 246, live e2e 9 with a
  clean log scan, compose safety. Mutation checks are in `docs/test-matrix.md` §1.
- The three residuals the final review left (mail-sender shutdown bound, two tests that could not fail) were fixed
  and re-reviewed before the merge; `scripts/check.sh` on merged `main`: backend 886, plugin 246, live e2e 9.
- **Milestone 1 is COMPLETE (2026-12-03).** Beta `0.2.0-beta.2` (iOS opens the sign-in page synchronously on tap;
  Test connection row restored). Device check passed on Android and iPad with server-side evidence
  (`docs/test-matrix.md` §4). The owner skips Windows and iPhone device checks from now on and reports issues there.
  Two pending/approved test accounts exist (`Zedong Lin` member, `John Skibidi` pending). Google client is in
  Testing mode: only its listed test users can sign in.

## Milestone 2A (notes sync) — COMPLETE 2026-12-03 (deployed, beta `0.3.0-beta.1`, device check passed)

- **Deployed** on cvms02 as `knowledge-api:1d4d6e5d0b85` + `akashic-sync:1d4d6e5d0b85` (schema 3; pre-roll backup
  `/srv/dev/archives/akashic-records-pre-m2a-20261203`). The gateway routes
  `https://api.chronovortex.dev/akashic-records/sync` to `akashic-sync:8090` (owner-approved; Caddyfile backup
  `Caddyfile.bak-20261203-*`). Public checks: WebSocket upgrade 101 through Cloudflare, forged pass refused; a 300 KB
  WebSocket frame passes the gateway's Caddy 2.11.1 with its 64 KB `request_body` limit (isolated replica). The
  Cloudflare leg for large notes is device check B8. `main` is pushed (CI green at `9165842`); BRAT beta
  `0.3.0-beta.1` is a GitHub pre-release built from that tag (main.js byte-identical to the local build).
- **Device check passed 2026-12-03** on Android and iPad: B1–B9 all pass with server-side evidence (test matrix §5),
  including a 300,018-byte note over the public path. Images and other non-Markdown files do not sync yet (by design).

- Built subagent-driven from `docs/superpowers/plans/2026-12-03-m2a-notes-sync.md`; every task had a Codex task review
  and fix rounds, then a four-pass final review whose findings were fixed in one wave plus owner-approved residual
  fixes, each re-checked. The controller's rulings that refined the plan (R1–R52 and the final adjudications) are
  archived in `/srv/dev/archives/akashic-records-m2a-sdd-ledger-20261203.md`. Known deferral: a revoked note stops
  showing as an error in the Sync panel once it is closed (fix with milestone 3's sharing UI). Historical B8 evidence:
  during the 2A device check on beta `0.3.0-beta.1`, a 300,018-byte note synced through the public path, confirming that
  the gateway's `request_body` limit does not apply to the WebSocket.

- The complete notes-sync slice is built and container-tested: vault/tree operations and a filtered per-vault
  change feed; Yjs documents, versions and 30-day trash; 300-second Ed25519 per-note passes and revocation kicks;
  the hardened Hocuspocus sync service; durable IndexedDB client state; live CodeMirror binding; offline merge;
  binding/import with backup; version/trash UI; and two-device headless end-to-end coverage. Task 16 measured
  **21.6 ms p95** loopback propagation (21.2 ms after its fix round) across 50 edits.

## Milestone 2B (attachment sync) — DEPLOYED 2026-12-04 (`a1391fba50c0`, beta `0.4.0-beta.1`), 2B.1 follow-up identified

- Non-Markdown vault files sync as immutable whole-file blob versions in resumable 4 MiB HTTPS pieces, with a
  256 MiB default limit, restart-safe transfer state, SHA-256 verification, ranged downloads, newest-arrival wins,
  every version retained, file history/restore/trash, and owner-scoped de-duplication. The 2A duplicate
  before-restore version is removed. No new feed kind was added: commits and restores use `node.upsert` with
  `content`, and file restores reuse `version.restored` / reason `restored` (ADR-014).
- Phones and tablets download files above the 20 MiB default threshold only on demand from note embeds/links or
  the Sync panel. Existing 2A-bound devices reconcile attachments once without duplicate uploads; oversized files
  remain local and visible as too large to sync. Quota reservations cover open uploads, quota failures park only
  attachment work, and note editing continues.
- Deployment configuration now carries `KAPI_MAX_FILE_BYTES=268435456`,
  `KAPI_MOBILE_DOWNLOAD_BYTES=20971520`, and `KAPI_FILE_REQUEST_TIMEOUT_S=60`; committed blobs and disposable
  `staging/` share `/data`. Backups include `blobs/` and exclude `staging/`. The proposed gateway snippet gives
  only `/v2/uploads/<id>/pieces/<index>` a 5 MB Caddy allowance and keeps 64 KB on every other handle.
- The gateway rule passed an isolated `caddy:2.11.1` replica: 4 MiB piece `200`, 6,000,000-byte piece `413`,
  70 KiB operations body `413`, and small operations body `200` (test matrix §6). Nothing was copied to `/srv/prod`,
  and the live `/srv/infra/gateway/Caddyfile` was not edited. No manifest or version was bumped.
- Built subagent-driven from `docs/superpowers/plans/2026-12-03-m2b-attachments.md` (14 tasks; Sol implementers,
  Astra on tasks 4, 9, 10 and every review of them). A four-pass Astra final review found ~20 issues (one critical:
  a late commit acknowledgement could hide a newer remote version), fixed in one two-part wave, then an owner-approved
  residual round (N1–N5) and one structural follow-up. Additions beyond the plan, all in ADR-014's spirit and the
  ledger's rulings R20–R29: per-node `content_seq` ordering for file content, idempotent upload `intent_id`s with
  30-day receipts, cancel-by-intent with tombstones, physical orphan-blob GC, staging-loss recovery, and a disposed
  FileManager that never mutates durable state. Ledger (rulings R1–R29): `/srv/dev/archives/akashic-records-m2b-sdd-ledger-20261203.md`.
- `scripts/check.sh` passed on the merged tree (backend 1,328; plugin 747; sync-shared 55; sync-server 60; live e2e
  incl. two-device attachment tests and log scans; compose safety).
- Parked (benign): a delegated commit acknowledgement can still be written to the tree after a FileManager is disposed;
  it records a server-confirmed commit and is advance-only by `content_seq`, so it cannot regress newer content.
- **Deployed 2026-12-04** with the owner's approval: `main` pushed (CI green at `a1391fb`), both images
  `a1391fba50c0` rolled (schema 4; backup `/srv/dev/archives/akashic-records-pre-m2b-20261204`), the live gateway
  edited in place (piece route first with 5 MB, 64 KB on every other handle; backup `Caddyfile.bak-20261204-000646`),
  public-path checks recorded in test matrix §6, BRAT beta `0.4.0-beta.1` published. The Android + iPad findings in
  §6 led to 2B.1; its C4/C5/C7 evidence gaps are carried into §7. Windows and iPhone are skipped by owner ruling.
- CI flake FIXED 2026-12-04: `test_feed_ws.py` tests intermittently failed on GitHub runners with `CancelledError`
  (3/64 locally under 4-way CPU contention). Root cause: `feed_ws._cancel()` awaited `asyncio.gather` on helper
  tasks; when the handler was cancelled during that wait, gather re-raised a child's message-less `CancelledError`,
  which AnyIO's cancel scope (Starlette's test client teardown) no longer recognised as its own. Now `asyncio.wait`;
  deterministic regression test; 0/128 loaded runs after the fix.

## Milestone 2B.1 (attachments in place) — DEPLOYED 2026-12-04 (`c3713c16353e`, schema 5, beta `0.4.0-beta.2`); device check pending

- The 2B device check drove this follow-up: mobile on-demand files now use plugin-created, exactly 0-byte
  placeholders at their real vault paths instead of appearing only in a Sync panel. FileState is authoritative;
  placeholders are mobile-only, are never uploaded while empty, never replace existing bytes, and become ordinary
  same-node local edits if another app fills them. Explorer icons, file menus and note previews carry per-file state.
- Placeholder embeds render preview cards. A device holding the source creates a JPEG or WebP thumbnail for images,
  video and PDFs; the server never decodes media. Thumbnails are at most 49,152 bytes and 320 px on the long side,
  belong to one file version, count toward quota, and use first-upload-wins storage. Missing or unsupported previews
  use an info card. The separate Sync panel, view type and command are removed; aggregate controls and lists moved to
  settings.
- Schema 5 adds thumbnail metadata and the guarded
  `PUT`/`GET /v2/files/{node_id}/versions/{version_id}/thumbnail` routes. There is no thumbnail contract field or
  feed event, and uploading one does not change `content.seq`. The gateway configuration does not change: the maximum
  49,152-byte thumbnail PUT fits the existing 64 KB ordinary-route limit.
- **Deployed 2026-12-04** with the owner's approval: `main` `c3713c1` (CI green), both images `c3713c16353e` rolled to
  schema 5 (backup `/srv/dev/archives/akashic-records-pre-m2b1-20261204`, integrity `ok`); gateway unchanged. Public
  path: both thumbnail routes answer 401 without a session, a 49,152-byte thumbnail PUT reaches the app, 49,153 bytes
  get the app's 413, 2B's 4 MiB piece still passes. BRAT beta `0.4.0-beta.2` published (`main.js` byte-identical).
  **Next: the owner's Android + iPad matrix, test matrix §7 (incl. the C4/C5/C7 re-runs).**
- Built subagent-driven (9 tasks; Task 3 hit the 5-round cap on rename/version races during downloads, fixed
  structurally), a three-pass Astra final review, one two-part fix wave and an owner-approved residual round (N1–N8).
  Ledger, rulings S1–S11 and review reports: `/srv/dev/archives/akashic-records-m2b1-sdd-ledger-20261204.md`.
- **Parked (owner-informed, milestone 4 hardening):** (1) after a crash during placeholder creation, an offline rename
  of that leftover and a turn-off/on, one extra empty file can upload as a new node (the original is untouched);
  (2) in a crash/race corner, turning sync off can delete a user-created *empty* file at a placeholder path (zero
  bytes); (3) an in-place edit made during the milliseconds of post-download verification is kept as a local-only copy
  beside the file instead of uploading; plus 2B's parked delegated-acknowledgement item.

## Milestone 2B.2 (preview first) — implementation in progress on branch, not merged or deployed

- **Tasks 1–7 and 10 are committed and reviewed on branch `m2b2-preview-first`; Task 8 (incoming UI) and Task 9
  (two-device e2e) are in progress.** The milestone is not yet complete, merged or deployed.
- The committed Tasks 1–7 provide the server and plugin foundations: new first-version uploads are announced before
  their pieces finish; other devices receive ordinary `node.upsert` events with `incoming` progress and create an
  exactly 0-byte plugin-owned placeholder on desktop as well as mobile. At commit, desktop downloads immediately;
  Android and iPad retain the 20 MiB threshold and pin/open behavior. No uncommitted attachment bytes are served.
- Task 8 is planned to add the incoming-file UI in the explorer, preview card and open view: uploading/waiting status,
  progress and thumbnail updates, the "Opens when the upload finishes" state, transition to the committed file, and
  cleanup when an incoming file disappears. This UI must not be treated as implemented until Task 8 is complete and
  reviewed.
- Task 9 is planned to validate the preview-first flow across two devices, including pre-piece placeholders and
  thumbnails, desktop and mobile commit behavior, mid-upload deletion, server-held bytes, and the 0.4.0-beta.2
  version-route compatibility case.
- Thumbnails are keyed by `(node, content SHA-256)` and can arrive before commit. The new content routes coexist with
  the 2B.1 per-version aliases, and thumbnail availability is announced with the existing feed kind without changing
  `content.seq`. A 0.4.0-beta.2 client ignores the additive fields and still sees the file at commit. Schema 6 re-keys
  the existing thumbnail rows and adds progress-announcement state; the gateway remains unchanged because the
  49,152-byte thumbnail limit fits its ordinary 64 KB handle.
- The memory ruling deliberately delays a file over 20 MiB that is added while another transfer is active until that
  transfer ends; files dropped together can all be announced before the first piece. This preserves the active
  transfer's one-file memory boundary while allowing smaller interleaved work.
- The live controller ledger, including rulings P1–P5 and task/review state, is
  `.superpowers/sdd/2026-12-04-m2b2-preview-first/progress.md`. The approved design and plan are under
  `docs/superpowers/specs/2026-12-04-m2b2-preview-first-design.md` and
  `docs/superpowers/plans/2026-12-04-m2b2-preview-first.md`.
- **Next, in order:** Task 8 → Task 9 → `scripts/check.sh` → final review → merge → owner-approved backup-first deploy
  (schema 6) → publish beta `0.4.0-beta.3` → owner device check in `docs/test-matrix.md` §8. Windows and iPhone remain
  skipped by owner ruling. Track the live state in
  `.superpowers/sdd/2026-12-04-m2b2-preview-first/progress.md`.

## Next steps

1. Complete the 2B.2 final review, merge, deploy schema 6 from one reviewed commit after the backup, publish beta
   `0.4.0-beta.3`, and run test matrix §8 on Android and iPad. Then begin milestone 3 sharing; milestone 4 is
   hardening/go-live (including the parked 2B/2B.1 items).
2. If devices hit the tunnel flakiness (S6), consider cloudflared `--protocol http2` (shared ingress: needs the
   owner's approval).

## Gotchas

- On the author's server, never run repo code on the host: `scripts/*.sh` wrap everything in containers (CI
  runs the same scripts). The worktree is mounted read-only for backend tests.
- A group-only umask leaves files 0660 on that server. The backend Dockerfile's `chmod -R a+rX` is
  load-bearing, and new files read by containers (e.g. `.github/`) need `a+r`.
- **TypeScript is pinned to 6.0.3, not 7**: typescript-eslint (and so Obsidian's lint rules) can't use the
  native TypeScript 7 compiler. Lint runs from the **repo root** so it also checks the root manifest, LICENSE
  and package.json.
- `manifest.json` and `versions.json` live at the **repo root** (the directory reads them there).
  Stable `scripts/release.sh x.y.z` bumps them together with `plugins/core/package.json`; beta
  `scripts/release.sh --beta x.y.z-beta.N` leaves all three untouched. The release workflow requires stable tags
  to equal the root manifest and beta tags to equal the packaged manifest.
- pnpm 12 refuses unapproved install scripts; `allowBuilds: {esbuild: false}` is deliberate.
- Starlette 1.10 wants `httpx2` for its TestClient. pytest runs with `filterwarnings=error`.
- vitest: `beforeEach(() => mock.mockReset())` returns the mock, which vitest then runs as **teardown**. Use braces.
- `requestUrl` can't be aborted: cancel/timeout settle state immediately and ignore late responses (ADR-004).
- Obsidian typings are pinned to `minAppVersion` (1.11.4) on purpose (ADR-005). Raising the floor means
  bumping both, plus `versions.json`.
- The plugin's default clock uses `window` timers (popout-safe, per Obsidian's lint), so code running under
  Node must pass its own `Clock`.
- Contract change checklist: `docs/api-contract.md` § "Changing the contract".
