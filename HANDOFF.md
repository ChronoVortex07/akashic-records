# HANDOFF — learning-suite

**Read first.** Canonical repo `/srv/git/repositories/learning-suite.git` (origin: private GitHub `ChronoVortex07/learning-suite`), worktree
`/srv/dev/worktrees/learning-suite/main`. The brief is the owner's "Obsidian Learning Suite master prompt".
Phases are gated: **Phase 0 only** until the owner approves Phase 1.

## State (2026-11-30, session 1)

- Phase 0 is **built, and verified locally** with `scripts/check.sh`: backend 72 tests, plugin 77 tests +
  typecheck + build + packaging gate, live e2e 8 tests against the real image, and compose safety (`--prod`).
  Key controls were mutation-checked (see `docs/test-matrix.md` §1).
- **Not verified**: remote HTTPS (needs gateway block + Cloudflare route; owner approval), and every physical-device
  test (owner-run, `docs/test-matrix.md` §3; order: Windows → Android → iPad → iPhone).
- **Staged on cvms02 (private)**: stack `/srv/prod/stacks/learning-suite` (image `knowledge-api:efc316acb428`,
  container `learning-suite-knowledge-api-1`, `edge` alias `knowledge-api`, no published ports), data
  `/srv/prod/data/learning-suite` (0700). Verified from inside `edge`: healthz, 401 without a token,
  capabilities, nonce round trip. The two `staging-check*` tokens are revoked, so there are **no active device
  tokens** yet. **Gateway block added and reloaded 2026-11-30** (owner-approved; backup
  `/srv/infra/gateway/Caddyfile.bak-20261130-162356`; all existing sites' status codes unchanged). **The Cloudflare
  route is still owed by the owner**, so the service is not yet reachable from outside. Re-check with
  `cd /srv/prod/stacks/learning-suite && docker compose ps` before assuming anything.

## Next steps

1. Owner adds the Cloudflare route (runbook §C.2) and creates one token per device (§C.3).
2. Runbook §D from outside the LAN, then the device matrix. Fill in results in `docs/test-matrix.md` with dates and Obsidian versions.
3. Fix whatever the devices surface (most likely candidates: Cloudflare bot challenge → Q4; mobile layout).
4. Present the Phase 0 gate summary. **Do not start Phase 1 without explicit approval.**

## Gotchas

- Never run repo code on the host: `scripts/*.sh` wrap everything in containers. The worktree is mounted
  read-only for the backend tests.
- This server's group-only umask leaves files 0660. The backend Dockerfile `chmod -R a+rX` is load-bearing.
- pnpm 12 refuses unapproved install scripts. `allowBuilds: {esbuild: false}` in `pnpm-workspace.yaml` is
  deliberate (esbuild works without its postinstall).
- Starlette 1.10 deprecates `httpx` for its TestClient; the dev lock uses `httpx2`. pytest runs with
  `filterwarnings=error`, so new deprecations fail loudly.
- vitest: `beforeEach(() => mock.mockReset())` returns the mock, and vitest runs a returned function as
  **teardown**. Use braces.
- `requestUrl` cannot be aborted: cancel/timeout settle state immediately and ignore late responses (ADR-004).
  Don't "fix" this by adding fetch + AbortController without testing mobile.
- Obsidian typings are pinned to `minAppVersion` (1.11.4) on purpose (ADR-005). Raising the floor means bumping
  both, plus `versions.json`.
- Contract change checklist: `docs/api-contract.md` § "Changing the contract".
