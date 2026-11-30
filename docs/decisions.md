# Architecture decisions

Short records; newest last. Status: **accepted** unless noted.

## ADR-001 — New repository, pnpm monorepo, FastAPI backend (2026-11-30)

No existing learning-suite code or Obsidian repository was on the server, so the brief's preferred stack applies
unchanged: TypeScript Obsidian plugins in a pnpm workspace (`plugins/*`) and a Python FastAPI service (`backend/`).
The canonical repo is `/srv/git/repositories/learning-suite.git` (local only, with no GitHub remote yet), following the
server convention of bare repo plus `/srv/dev/worktrees/<repo>/<branch>`. On cvms02 repo code runs only in
containers, so every build and test entry point (`scripts/*.sh`) is container-based.

## ADR-002 — Device tokens in a hashed file store (2026-11-30)

One bearer token per device (`kapi_<id>_<secret>`, 256-bit secret), stored as SHA-256 in `tokens.json` (0600,
atomic replace, flock for concurrent admin writes). The server reloads on (inode, mtime, size) change, so `revoke`
works without a restart. A corrupt file **fails closed** (503) rather than keeping a stale snapshot that might
still hold a just-revoked token. A fast hash is right for random secrets (no password-hash cost is needed).
*Rejected:* a single shared env token (it can't revoke one lost phone), or a database (Phase 0 forbids new infra,
and a JSON file is enough for a handful of devices).

## ADR-003 — Auth first, explicit versioning, lenient clients (2026-11-30)

Auth runs before body parsing and before the version check, so unauthenticated callers learn nothing (the
connection-test body is parsed in the handler for exactly this reason). Versioning uses three layers: path (`/v1`,
breaking), `api.revision` (additive), and the `X-Knowledge-Api-Version` request header. The server validates
requests strictly (`extra="forbid"`), while clients ignore unknown response fields so that revisions stay
backward-compatible.

## ADR-004 — Client networking: `requestUrl`, generation-based cancel/timeout, no polling (2026-11-30)

`requestUrl` is Obsidian's supported, mobile-compatible HTTP API and bypasses CORS. It has no abort or timeout
parameter (verified in `obsidian.d.ts` 1.11.4 and 1.14.4), so `ConnectionService` races each request against a
deadline and a cancel signal. On timeout or cancel the state settles immediately, the late response is ignored by
generation number, and its rejection is swallowed. Concurrent `test()` calls share one in-flight check. Changing
settings invalidates the check in flight. Nothing runs in the background, and `onunload` disposes the service.
Streaming transport is deferred to Phase 2, as the brief requires.

## ADR-005 — Credentials in Obsidian SecretStorage; `minAppVersion` 1.11.4 (2026-11-30)

`app.secretStorage` / `SecretComponent` (`@since 1.11.4`, signatures identical in 1.14.4) keep the token out of
`data.json`: plugin settings hold only the secret's **name**. Obsidian's guide says the value is "stored in local
storage, keyed to the specific vault", so it is per-device and per-vault. The docs do **not** say whether it is
encrypted at rest or OS-keychain-backed; test D14 in the test matrix checks that it does not sync. To make the floor
enforceable, the `obsidian` typings are pinned to exactly 1.11.4, and the package check fails if they drift from
`minAppVersion`, so an API newer than the floor fails to compile. *Rejected:* `data.json` (synced plaintext) and a
custom encrypted store (a key would still have to live somewhere on the device).

## ADR-006 — HTTPS except loopback; URL hygiene (2026-11-30)

The client accepts `http://` only for `localhost`, `127.0.0.1` and `[::1]`, and rejects credentials, query
strings, fragments and a trailing `/vN` in the base URL. On cvms02, Cloudflare terminates TLS, and the hop from
the tunnel to the gateway runs over the private `edge` docker network.

## ADR-007 — Deployment on cvms02: edge network, gateway caddy, Cloudflare tunnel (2026-11-30)

This follows the established pattern (hear-me-out, tcg): stack in `/srv/prod/stacks/learning-suite`, image tagged
by commit with `pull_policy: never`, no published ports, `edge` alias `knowledge-api` (the service is not named
`backend` or `app`, both already taken on `edge`), and a gateway site block that maps the hostname to it. Hardening
is a read-only rootfs, `cap_drop: ALL`, `no-new-privileges`, uid 1000, and `/data` mounted **read-only** into the
server. Only the profile-gated `tokens` admin service (no network) can write it. *No Cloudflare Access policy*: the
plugin cannot complete an interactive Access login, and the API already requires a device token. A service-token
Access policy is an option for later (it would add a second credential to the plugin).

## ADR-008 — Shared fixtures plus OpenAPI drift test instead of code generation (2026-11-30)

The v1 surface is three endpoints. Rather than add a codegen toolchain, the backend's pydantic models and the
plugin's hand-written validators are both tested against the same `contracts/examples` files (valid and invalid,
pydantic in strict mode to match the TS validators), and the committed `openapi.json` must equal the generated
one. Revisit if the contract grows past roughly 10 endpoints.

## ADR-009 — Self-hosted, signed update channel inside Core (2026-11-30)

Owner ruling: plugin builds reach devices through the suite's own service, as a startup check plus
a notice with an Install button, with a per-device toggle for silent auto-install. *Rejected:* BRAT + GitHub Releases
(needs a third-party plugin, plus a GitHub token on every device for the private repo) and the community directory (public
repo, final names, manual review, no test builds).

- **Trust model.** `scripts/release.sh` signs `release.json` (seq, commit, SHA-256 and size of every file) with
  an ECDSA P-256 key at `/srv/infra/learning-suite/release-signing.key` (0600, outside the repo and outside every
  container except the one-shot signing step). The public key is compiled into the plugin. The API only serves
  bytes from a read-only mount, so **a compromised API or tunnel cannot push code**: it can only withhold
  updates or replay an older signed release, and the plugin labels that as a rollback. P-256 rather than Ed25519
  because WebCrypto supports ECDSA P-256 on every target webview.
- **Client order of operations.** Verify the signature over the exact bytes, then parse. Check plugin id, release
  id, seq and min app version. Download all files and verify size and hash. Validate the manifest. Then write
  styles, manifest and main.js, and the `release.json` completion marker last, re-reading each file. An
  interrupted install leaves no marker and is offered again. If vault sync already delivered the files, it only
  reloads.
- **Versions.** `release_id = <manifest version>-b<seq>`. `seq` is assigned at publish, never reused (yanked
  releases count), and stamped into the bundle (`__LS_RELEASE__`), so test builds need no version-bump commits.
  The current release is the highest unyanked seq. Yanking the current one rolls every device back to the
  previous release.
- **Reload** uses Obsidian's unofficial `app.plugins.disablePlugin/enablePlugin`, falling back to "restart
  Obsidian" if they are missing. Obsidian's directory rules forbid self-updating plugins, so the channel must be
  compiled out of any future public directory build.
- **Requests.** Only the startup check is automatic: one `GET /v1/plugins` after layout-ready, only when
  configured, silent on failure. It can be turned off (synced setting).
