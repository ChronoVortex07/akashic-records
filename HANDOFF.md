# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases. **Phase 0 is complete** (owner approved the gate 2026-12-01) and the **Phase 1
platform is in progress**. Design decisions are in `docs/decisions.md` (ADR-013 is the latest), and evidence is in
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
- **Next:** stage 2B (attachments): images/PDFs/other files as whole-file blobs, resumable uploads, large files on
  demand on phones, quota. Also: de-duplicate the double before-restore version (test matrix §5 note).

- Built subagent-driven from `docs/superpowers/plans/2026-12-03-m2a-notes-sync.md`; every task had a Codex task review
  and fix rounds, then a four-pass final review whose findings were fixed in one wave plus owner-approved residual
  fixes, each re-checked. The controller's rulings that refined the plan (R1–R52 and the final adjudications) are
  archived in `/srv/dev/archives/akashic-records-m2a-sdd-ledger-20261203.md`. Known deferral: a revoked note stops
  showing as an error in the Sync panel once it is closed (fix with milestone 3's sharing UI). Before the beta, verify
  through the public path that a note larger than 64 KB syncs (test matrix B8): the gateway's `request_body` limit
  must not apply to the WebSocket.

- The complete notes-sync slice is built and container-tested: vault/tree operations and a filtered per-vault
  change feed; Yjs documents, versions and 30-day trash; 300-second Ed25519 per-note passes and revocation kicks;
  the hardened Hocuspocus sync service; durable IndexedDB client state; live CodeMirror binding; offline merge;
  binding/import with backup; version/trash UI; and two-device headless end-to-end coverage. Task 16 measured
  **21.6 ms p95** loopback propagation (21.2 ms after its fix round) across 50 edits.
- Deployment configuration is prepared for `knowledge-api:<commit>` plus `akashic-sync:<commit>`, a private shared
  Unix-socket tmpfs, stack-local internal/pass secrets, and the public
  `wss://api.chronovortex.dev/akashic-records/sync` route. It has **not** been copied to `/srv/prod`, rolled, or
  released; the live gateway has not been edited.
- Deployment needs the owner's approval for the shared gateway change that routes `/akashic-records/sync` to
  `akashic-sync:8090`. After approval, the controller builds and rolls both images from the reviewed commit, runs
  the public-path S-checks, publishes beta `0.3.0-beta.1`, and asks the owner to run `docs/test-matrix.md` §5 on
  Android and iPad. Windows and iPhone are skipped by the owner's 2026-12-03 ruling.

## Next steps

1. Get owner approval, deploy milestone 2A, publish beta `0.3.0-beta.1`, and complete the Android + iPad notes-sync
   matrix. Then start **milestone 2B (attachments)**; its design is
   `docs/superpowers/specs/2026-12-03-m2-personal-sync-design.md`. Sharing follows in milestone 3, then hardening
   and go-live in milestone 4. Capture sessions and the handwriting evaluation are designed afterwards on top of
   the platform.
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
