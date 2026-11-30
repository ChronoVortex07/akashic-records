# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases: **Phase 0 only** until the owner approves Phase 1. Design decisions are in
`docs/decisions.md` (ADR-010 is the latest), and evidence is in `docs/test-matrix.md`.

## State (2026-11-30)

- **Phase 0 is built and verified locally** with `scripts/check.sh`: backend 72 tests; plugin lint (Obsidian's
  rules, 0 errors, 0 warnings) + typecheck + 84 tests + build + packaging gate; live client/server e2e 8 tests; compose
  checks. Key controls were mutation-checked.
- **Remote:** the author's deployment answers at `https://knowledge-api.chronovortex.dev` through Cloudflare
  Tunnel. S1–S3 and S5 pass. The shared tunnel showed about 1 in 10 requests slow or failing with a 520 (S6),
  which is not this service.
- **Distribution:** renamed from the provisional "Learning Suite" to **Akashic Records** (`akashic-records`),
  made public under MIT, released through GitHub Actions from `x.y.z` tags. Submitted to the directory
  2026-11-30: page live, scan passed with one warning, fixed in `0.1.1`; in-app search listing pending
  (`docs/community-directory.md`). The earlier self-hosted update channel
  (ADR-009) was removed because directory policy forbids self-updating plugins.
- **Devices:** Windows desktop passed D1–D13, D16 and I4 on 2026-12-01 (Obsidian 1.15.1, Windows 10.0.26200,
  plugin 0.1.1 installed manually; token `windows-desktop`). D14 waits for the Android round. **Not verified:** Android, iPad and iPhone
  (`docs/test-matrix.md` §3), and the directory's automated review.

## Next steps

1. Confirm `0.1.1`'s scan is clean and the plugin appears in in-app search (Obsidian says within 24 hours of passing); fix anything the review flags and release again (`scripts/release.sh x.y.z`).
2. Device matrix: Android next (plus Windows D14), then iPad and iPhone. Install on iPad/iPhone with BRAT until the listing is live.
3. If devices hit the tunnel flakiness (S6), consider cloudflared `--protocol http2` (shared ingress: needs the
   owner's approval).
4. Present the Phase 0 gate summary. **Do not start Phase 1 without explicit approval.** Phase 1 has to settle
   whether later modules live inside this plugin or in separate repos (open question Q9).

## Gotchas

- On the author's server, never run repo code on the host: `scripts/*.sh` wrap everything in containers (CI
  runs the same scripts). The worktree is mounted read-only for backend tests.
- A group-only umask leaves files 0660 on that server. The backend Dockerfile's `chmod -R a+rX` is
  load-bearing, and new files read by containers (e.g. `.github/`) need `a+r`.
- **TypeScript is pinned to 6.0.3, not 7**: typescript-eslint (and so Obsidian's lint rules) can't use the
  native TypeScript 7 compiler. Lint runs from the **repo root** so it also checks the root manifest, LICENSE
  and package.json.
- `manifest.json` and `versions.json` live at the **repo root** (the directory reads them there).
  `scripts/release.sh` bumps them together with `plugins/core/package.json`. The release workflow refuses a tag
  that doesn't equal the manifest version.
- pnpm 12 refuses unapproved install scripts; `allowBuilds: {esbuild: false}` is deliberate.
- Starlette 1.10 wants `httpx2` for its TestClient. pytest runs with `filterwarnings=error`.
- vitest: `beforeEach(() => mock.mockReset())` returns the mock, which vitest then runs as **teardown**. Use braces.
- `requestUrl` can't be aborted: cancel/timeout settle state immediately and ignore late responses (ADR-004).
- Obsidian typings are pinned to `minAppVersion` (1.11.4) on purpose (ADR-005). Raising the floor means
  bumping both, plus `versions.json`.
- The plugin's default clock uses `window` timers (popout-safe, per Obsidian's lint), so code running under
  Node must pass its own `Clock`.
- Contract change checklist: `docs/api-contract.md` § "Changing the contract".
