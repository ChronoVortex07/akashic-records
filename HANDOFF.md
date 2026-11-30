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

- **Session 1, later (2026-11-30)**: the owner added the Cloudflare route; remote checks S1–S3 and S5 pass from cvms02.
  The tunnel is flaky (S6: about 1 in 10 requests slow or a 520, on every hostname; not this service).
  **Self-hosted signed update channel built (ADR-009)**: `GET /v1/plugins` + file endpoint, `scripts/release.sh`,
  Core updater with notice/Install, per-device auto-install. Signing key `/srv/infra/learning-suite/release-signing.key`
  (0600). Releases are in `/srv/prod/data/learning-suite/releases` (mounted read-only into the API).

## Next steps

1. Owner creates one token per device (runbook §C.3) and installs the newest release folder once by hand (docs/setup-guide.md).
2. Device matrix D1–D15 and U1–U6. From then on, ship changes with `scripts/release.sh`.
3. If devices hit the S6 tunnel flakiness: propose cloudflared `--protocol http2` (a shared ingress change, needs owner approval). Fill in results in `docs/test-matrix.md` with dates and Obsidian versions.
4. Fix whatever the devices surface (most likely candidates: Cloudflare bot challenge → Q4; mobile layout).
5. Present the Phase 0 gate summary. **Do not start Phase 1 without explicit approval.**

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
- Release builds are stamped (`__LS_RELEASE__`) and signed. Never publish by hand-copying into `releases/`:
  `release.sh` assigns the seq, checks that the key pair matches the compiled-in public key, and renames atomically.
- The e2e test publishes the **existing** dist with a throwaway key, and never rebuilds with it, so no artifact
  embeds a test key.
