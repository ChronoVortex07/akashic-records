# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases. **Phase 0 is complete** (owner approved the gate 2026-12-01) and **Phase 1
(capture sessions + handwriting evaluation) is approved and starting**. Design decisions are in `docs/decisions.md`
(ADR-012 is the latest), and evidence is in `docs/test-matrix.md`.

## State (2026-12-01)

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

## Next steps

1. **Phase 1 = the platform** (owner redirect 2026-12-01, ADR-011): accounts, live server sync, sharing. The
   approved design is `docs/superpowers/specs/2026-12-01-accounts-live-sync-sharing-design.md`; milestones are
   accounts → personal sync → sharing → hardening and go-live. **Milestone 1 (accounts) plan approved 2026-12-01:**
   `docs/superpowers/plans/2026-12-01-m1-accounts.md` (16 tasks). The owner chose to build it in a fresh session
   once the Codex window resets (13:23Z on 2026-12-02), task by task with reviews (subagent-driven), Codex Sol as
   implementer, on a branch `m1-accounts`. Task 16 (deploy, first beta, device check) needs the owner's go-ahead
   at each outward step.
   Capture sessions and the handwriting evaluation (brief §6) are designed afterwards, on top of the platform.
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
