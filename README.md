# Akashic Records

An Obsidian plugin, and the self-hosted service behind it, for turning what you capture into durable,
well-linked knowledge and remembering it: **capture → processing and verification → notes → active recall →
feedback.** Your notes stay plain Markdown in your vault. The server does the processing.

> **Status: early (Phase 0).** Today the plugin connects a vault to your Akashic Records server and verifies the
> link from any device: authenticated, with clear diagnostics, on desktop and mobile. Capture, processing and
> recall arrive in later phases ([roadmap](docs/roadmap.md)).

## Requirements and disclosures

- **A self-hosted server is required.** The plugin talks to an Akashic Records *knowledge service* that you run
  (this repository's `backend/`; see [Self-hosting](#self-hosting)). It is useless without one.
- **Network use.** The plugin sends requests **only** to the service URL you configure, and only when you click
  *Test connection* or run that command. Nothing runs in the background, and nothing goes to any third party.
- **An access token is required.** Each device uses its own token, issued by your server. Tokens are stored in
  Obsidian's secret storage on that device, never in your vault or in the plugin's settings file.
- No telemetry, no ads, no payment. Free and open source under the [MIT license](LICENSE).

## Install

- **Community plugins** (once listed): Settings → Community plugins → Browse → "Akashic Records".
- **BRAT** (before the listing, works on iPad/iPhone too): install the *BRAT* plugin, then *Add beta plugin*
  → `ChronoVortex07/akashic-records`.
- **Manually**: download `akashic-records-<version>.zip` from [Releases](https://github.com/ChronoVortex07/akashic-records/releases)
  and put the `akashic-records` folder into `<vault>/.obsidian/plugins/`.

Then follow the **[setup guide](docs/setup-guide.md)**: service URL, device token, *Test connection*.

## Self-hosting

The knowledge service is a small FastAPI app shipped as a Docker image. It needs no database for now:
device tokens live hashed in a file.

```bash
git clone https://github.com/ChronoVortex07/akashic-records && cd akashic-records/deploy
cp .env.example .env && mkdir -p ../.local-data          # set KAPI_UID/KAPI_GID to `id -u` / `id -g`
docker compose up -d --build                             # listens on 127.0.0.1:8792 only
docker compose run --rm tokens tokens create --name my-laptop   # prints a device token once
```

Put it behind HTTPS (a reverse proxy or tunnel) to reach it from other devices. The plugin refuses plain
`http://` except for localhost. The [deployment runbook](docs/deployment-runbook.md) covers production
(Caddy + Cloudflare Tunnel), token revocation and operations. The [API contract](docs/api-contract.md)
documents the endpoints.

## Repository layout

| Path | What |
|---|---|
| `manifest.json`, `versions.json` | Plugin release metadata (read by Obsidian from the repository root) |
| `plugins/core/` | The Obsidian plugin (TypeScript, desktop + mobile, Obsidian ≥ 1.11.4) |
| `backend/` | `knowledge-api`: Python 3.13 / FastAPI service, device-token auth, operator CLI |
| `contracts/` | OpenAPI spec (generated, drift-tested) + JSON fixtures validated by both sides |
| `deploy/` | Docker Compose for local use; `cvms02/` is the author's production stack, as an example |
| `docs/` | [setup guide](docs/setup-guide.md) · [roadmap](docs/roadmap.md) · [decisions](docs/decisions.md) · [API contract](docs/api-contract.md) · [runbook](docs/deployment-runbook.md) · [test matrix](docs/test-matrix.md) · [licenses](docs/upstream-register.md) · [community directory](docs/community-directory.md) · [open questions](docs/open-questions.md) |

## Development

Everything runs in containers (Docker is the only host requirement):

```bash
scripts/check.sh            # all gates: backend tests, plugin lint (Obsidian's rules) + typecheck + tests + build, live e2e
scripts/test-backend.sh     # backend tests only
scripts/plugin.sh check     # plugin only -> plugins/core/dist/akashic-records/
scripts/release.sh 0.1.1    # bump version, check, commit, tag, push; GitHub Actions builds and publishes the release
```

Python dependencies are hash-locked (`backend/requirements*.lock`). JS dependencies come from `pnpm-lock.yaml`,
with no dependency install scripts allowed. Base images are pinned by digest, and CI actions by commit SHA.
