# Learning Suite (provisional name)

A self-hosted learning system built on Obsidian: **capture → processing and verification → durable notes →
active recall → feedback**. Markdown in the vault stays authoritative and portable. The backend owns processing.

**Status: Phase 0 (connection foundation).** Built and verified locally. Remote TLS and physical-device testing
are pending (see [docs/test-matrix.md](docs/test-matrix.md)). Later phases need explicit approval
([docs/roadmap.md](docs/roadmap.md)).

**Setting up a device?** Follow the [setup guide](docs/setup-guide.md) with the zip from the newest
[release](https://github.com/ChronoVortex07/learning-suite/releases).

## Layout

| Path | What |
|---|---|
| `backend/` | `knowledge-api`: Python 3.13 FastAPI service (`/healthz`, `/v1/capabilities`, `/v1/connection-test`), device-token auth, operator CLI |
| `plugins/core/` | **Learning Suite Core** Obsidian plugin (`learning-suite-core`, desktop + mobile, minAppVersion 1.11.4) |
| `contracts/` | `openapi.json` (generated, drift-tested) + shared fixtures validated by both sides |
| `deploy/` | `compose.yaml` (local, loopback-only), `cvms02/` (prod stack on the `edge` network + gateway snippet) |
| `docs/` | [roadmap](docs/roadmap.md) · [decisions](docs/decisions.md) · [API contract](docs/api-contract.md) · [runbook](docs/deployment-runbook.md) · [**setup guide**](docs/setup-guide.md) · [test matrix](docs/test-matrix.md) · [upstream/licenses](docs/upstream-register.md) · [open questions](docs/open-questions.md) · [community directory](docs/community-directory.md) |
| `scripts/` | Container-only entry points (nothing runs on the host) |

## Commands

```bash
scripts/check.sh            # every gate: backend tests, plugin typecheck+tests+build+package, live e2e, compose safety
scripts/test-backend.sh     # backend suite only (pytest args pass through)
scripts/plugin.sh check     # plugin: frozen install, typecheck, tests, build -> plugins/core/dist/learning-suite-core/
scripts/e2e.sh              # real plugin client vs real backend container (incl. signed release channel)
scripts/release.sh          # sign + publish a plugin release to the self-hosted update channel (clean tree)
scripts/release.sh --github # ...and mirror it to a GitHub release with the install zip (commit must be pushed)
```

Device tokens: `docker compose run --rm tokens tokens create --name <device>` (from `deploy/` or the cvms02
stack dir). The token is printed once; store it in that device's Obsidian secret storage.

Tooling is pinned: Python deps hash-locked (`backend/requirements*.lock`), JS via `pnpm-lock.yaml` (pnpm 12.23.0,
no dependency install scripts), and base images by digest.
