# Akashic Records

An Obsidian plugin, and the self-hosted service behind it, for turning what you capture into durable,
well-linked knowledge and remembering it: **capture → processing and verification → notes → active recall →
feedback.** Your notes stay plain Markdown in your vault. The server does the processing.

> **Status: early (Phase 1).** Accounts, live Markdown and attachment sync, previews and sharing are deployed in
> beta. Independently placed Akashic folders are in the 0.6 beta, and sharing part of a folder is prepared for 0.7; capture, processing and recall arrive in
> later phases ([roadmap](docs/roadmap.md)).

## Requirements and disclosures

- **A self-hosted server is required.** The plugin talks to an Akashic Records *knowledge service* that you run
  (this repository's `backend/`; see [Self-hosting](#self-hosting)). It is useless without one.
- **An account on the operator's server is required.** Each device signs in to that account. Legacy v1 device
  tokens continue to work only through milestone 4.
- **What the server stores.** It stores the account email and display name, sign-in identities, device
  names/platforms/last-seen times, audit events, synced vault/folder metadata, Markdown note content, version
  history, attachment bytes and versions, resumable-upload metadata, storage usage, and recoverable trash metadata.
  In 2B.1, it also stores device-made attachment thumbnails as opaque blobs.
- **The operator can read server-side notes and attachments.** Akashic Records is not end-to-end encrypted.
  Whoever operates the server can read every note and attachment version stored there.
- **Shared roots use the owner's storage.** Notes, attachments and thumbnails added to a shared root count against
  that root owner's storage quota, including bytes added by another member. Copies already on someone's device
  can't be recalled.
- **What syncs.** Only folders or files made into Akashic roots sync. Markdown (`.md`) notes sync live; other files
  sync as whole-file attachments up to the operator's limit (256 MiB by default). Desktop roots default to
  **Available offline**. Phones and tablets default to **Notes downloaded, files on open**: note text downloads,
  while other files occupy their real paths as plugin-owned 0-byte placeholders until opened, embedded or pinned,
  regardless of the old 20 MiB threshold. The server stores and serves device-made thumbnails but never decodes
  media. Root and transfer state appears in the Akashic panel, explorer, note header and desktop status bar. The
  Obsidian config directory, `.trash`, `Akashic Records backups`, the top-level `Shared with me` folder, items made
  local, invalid names and their contents never route to a root.
- **Network use.** The plugin connects to the service URL you configure for sign-in, session refresh, API requests,
  and sync. A browser sign-in may also contact an identity provider configured by the operator. There is no
  telemetry or advertising traffic.
- **Device credentials are secret.** API v2 refresh credentials and legacy v1 tokens are stored in Obsidian's
  device-local secret storage, never in the vault or the plugin settings file.
- No telemetry, no ads, no payment. Free and open source under the [MIT license](LICENSE).

## Sharing part of a folder

You can share a sub-folder, a single file or a note without sharing the whole Akashic folder around it. Choose
**Share** on the item and invite someone; it keeps its place in your vault and gets its own list of people. When you
share a note, you can include the images and files it uses. People who already have access through a folder above
appear with a lock and can be given more access but not less from the item itself. Invitations show up under
**Shared with me** in the explorer and in the Akashic panel, and accepting a note's invitation brings its files with
it. Deleting an item that holds something with its own sharing needs that item's owner or a manager. Devices on
older plugin versions are asked to update before they can open a folder that has been split; they keep their files.

## Install

- **Community plugins**: Settings → Community plugins → Browse → "Akashic Records".
- **BRAT** (beta builds, works on iPad/iPhone too): install the *BRAT* plugin, then *Add beta plugin*
  → `ChronoVortex07/akashic-records`.
- **Manually**: download `akashic-records-<version>.zip` from [Releases](https://github.com/ChronoVortex07/akashic-records/releases)
  and put the `akashic-records` folder into `<vault>/.obsidian/plugins/`.

Then follow the **[setup guide](docs/setup-guide.md)** for account sign-in, or for the legacy v1 device-token flow
that remains available until milestone 4.

## Self-hosting

The knowledge service is a small FastAPI app shipped as a Docker image. Accounts, sessions, sync metadata, and
quota usage use SQLite under `/data`; committed note and attachment versions live under `/data/blobs/`, incomplete
resumable uploads under `/data/staging/`, and legacy device tokens remain hashed in `tokens.json`.

```bash
git clone https://github.com/ChronoVortex07/akashic-records && cd akashic-records/deploy
cp .env.example .env                                     # set KAPI_UID/KAPI_GID to `id -u` / `id -g`
mkdir -p ../.local-data ../.local-secrets ../.local-config
chmod 700 ../.local-data ../.local-secrets ../.local-config
printf '[]\n' > ../.local-config/oidc-providers.json
docker compose build
docker compose run --rm -v ../.local-secrets:/run/secrets-write tokens \
  secret init --path /run/secrets-write/kapi_secret_key
docker compose run --rm tokens check-config
docker compose up -d                                     # listens on 127.0.0.1:8792 only
docker compose run --rm tokens admin create-owner --email owner@example.com --name Owner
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
| `backend/` | `knowledge-api`: Python 3.13 / FastAPI service, accounts, SQLite, legacy device-token auth, operator CLI |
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
