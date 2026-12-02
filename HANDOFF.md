# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases. **Phase 0 is complete** (owner approved the gate 2026-12-01) and **Phase 1
(capture sessions + handwriting evaluation) is approved and starting**. Design decisions are in `docs/decisions.md`
(ADR-012 is the latest), and evidence is in `docs/test-matrix.md`.

## State (Phase 0, 2026-12-01)

- **Phase 0 is built and verified locally** with `scripts/check.sh`: backend 72 tests; plugin lint (Obsidian's
  rules, 0 errors, 0 warnings) + typecheck + 84 tests + build + packaging gate; live client/server e2e 8 tests; compose
  checks. Key controls were mutation-checked.
- **Remote:** the author's deployment answers at `https://knowledge-api.chronovortex.dev` through Cloudflare
  Tunnel. S1–S3 and S5 pass. The shared tunnel showed about 1 in 10 requests slow or failing with a 520 (S6),
  which is not this service.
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

## Milestone 1 (accounts) — built on branch `m1-accounts`, 2026-12-02

- **Tasks 1–15 are built and reviewed** on local branch `m1-accounts` (not pushed, not merged, not deployed):
  SQLite + migrations, credentials/audit/rate limits, accounts with join modes and roles, device sessions with
  PKCE codes and rotating refresh tokens (30 s retry grace), email codes, Google/generic OIDC, API v2 with a
  guard on every route, browser sign-in/account/admin pages, deployment config + runbook "Accounts (API v2)",
  plugin PKCE/session manager/sign-in flow/UI, live e2e on v2, and a BRAT beta channel (GitHub pre-releases,
  ADR-012; BRAT ≥ 1.1.0 ignores `manifest-beta.json`, so there is none).
- Every task had a Codex review (Astra on the security-heavy ones) and fix rounds; a two-seat final review then a
  fix wave. `scripts/check.sh` passed at the branch head on 2026-12-02: backend 883, plugin 246, live e2e 9 with a
  clean log scan, compose safety. Mutation checks are in `docs/test-matrix.md` §1.
- **Three residuals were parked** after the final review (see the SDD ledger
  `.superpowers/sdd/2026-12-01-m1-accounts/progress.md`, gitignored): the mail sender's shutdown can block
  (bounded in practice by Docker's stop timeout), and two tests that cannot fail as intended (post-write audit
  rollback; audit-details escaping). A ~small follow-up fixes all three.
- **Remaining = Task 16, owner-gated at each step:** merge, push, deploy to `/srv/prod/stacks/akashic-records`
  following the runbook (check that uid 1000 can write `/srv/prod/data/akashic-records` and read `secrets/`
  before rolling), `scripts/release.sh --beta 0.2.0-beta.1`, then the owner's device check (matrix §4 rows
  A1–A8). Google OAuth client and an SMTP sender are optional at first (email backend starts `disabled`).

## Next steps

1. **Finish milestone 1** (Task 16 above), then milestone 2 (personal sync) gets its own plan. The design is
   `docs/superpowers/specs/2026-12-01-accounts-live-sync-sharing-design.md` (ADR-011); milestones are accounts →
   personal sync → sharing → hardening and go-live. Capture sessions and the handwriting evaluation (brief §6)
   are designed afterwards, on top of the platform.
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
