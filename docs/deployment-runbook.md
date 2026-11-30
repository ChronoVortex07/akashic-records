# Deployment runbook — knowledge-api

Secrets rule: tokens are printed **once** by `tokens create` and must go straight into the device's Obsidian secret
storage or a password manager. Never paste them into notes, chat, tickets, screenshots or env files.

## A. Local (any machine with Docker)

```bash
cd deploy && cp .env.example .env        # set KAPI_UID/KAPI_GID to `id -u` / `id -g`
mkdir -p ../.local-data
docker compose up -d --build              # publishes 127.0.0.1:8792 only
docker compose run --rm tokens tokens create --name windows-desktop
curl -s http://127.0.0.1:8792/healthz     # {"status":"ok"}
```

In Obsidian on the same machine, use the service URL `http://127.0.0.1:8792` (http is allowed only for loopback).

## B. cvms02 — stage the stack (private, no public route)

Run as the `chronovortex` account from the worktree. Steps 1–5 change nothing that is reachable from outside.

```bash
W=/srv/dev/worktrees/learning-suite/main; cd "$W"
scripts/check.sh                                          # all gates green first
SHA=$(git rev-parse --short=12 HEAD)
docker build -t knowledge-api:$SHA backend                # 1. image tagged by commit
KAPI_TAG=$SHA /srv/bootstrap/scripts/validate-compose.sh deploy/cvms02/compose.yaml --prod
/srv/bootstrap/scripts/verify-no-secrets-in-image.sh knowledge-api:$SHA

S=/srv/prod/stacks/learning-suite; D=/srv/prod/data/learning-suite
mkdir -p "$S" "$D" && chmod 700 "$D"                      # 2. stack + data dirs (data owned by uid 1000)
install -m 0644 deploy/cvms02/compose.yaml "$S/compose.yaml"
install -m 0600 deploy/cvms02/.env.example "$S/.env"      # 3. then set KAPI_TAG=$SHA in $S/.env
sed -i "s/^KAPI_TAG=.*/KAPI_TAG=$SHA/" "$S/.env"
cd "$S" && docker compose up -d                           # 4. joins `edge`, publishes nothing
docker compose ps                                         #    expect (healthy)
docker compose run --rm tokens tokens list                # 5. token admin (no network)
```

Verify from inside `edge` (no public exposure needed). Use a short-lived token that never touches the terminal:

```bash
umask 077; T=$(mktemp)
docker compose run --rm tokens tokens create --name staging-check 2>/dev/null > "$T"
# --user matters: the token file is 0600 and owned by you; the image's default uid cannot read it.
docker run --rm --network edge --user "$(id -u):$(id -g)" -v "$T":/t:ro knowledge-api:$SHA python -c '
import urllib.request as u; t = open("/t").read().strip()
print(u.urlopen("http://knowledge-api:8080/healthz").read())
r = u.Request("http://knowledge-api:8080/v1/capabilities", headers={"Authorization": "Bearer " + t})
print(u.urlopen(r).read())'
docker compose run --rm tokens tokens revoke "$(cut -d_ -f2 "$T")"; rm -f "$T"
```

`verify-no-secrets-in-image.sh` flags `pip/_vendor/certifi/cacert.pem`. That is the public CA bundle, matched by its
extension, and it is expected.

Record the release: `/srv/bootstrap/scripts/record-release.sh learning-suite $SHA` (see that script's usage).

## C. Exposure: needs owner approval (changes public ingress)

1. **Gateway**: paste `deploy/cvms02/Caddyfile.snippet` into `/srv/infra/gateway/Caddyfile` above the `:80`
   block, validate, then reload. This affects every hostname served by the gateway.
   ```bash
   docker exec gateway-caddy-1 caddy validate --config /etc/caddy/Caddyfile
   docker exec gateway-caddy-1 caddy reload --config /etc/caddy/Caddyfile
   curl -s -H 'Host: knowledge-api.chronovortex.dev' http://127.0.0.1/healthz   # {"status":"ok"}
   ```
2. **Cloudflare (dashboard, owner)**: Zero Trust → Networks → Tunnels → the cvms02 tunnel → Public hostnames → add
   `knowledge-api.chronovortex.dev` → service `http://gateway-caddy-1:80` (not `caddy`: two stacks use that alias).
   No Access application (see ADR-007). If Bot Fight Mode or a WAF challenge is on for the zone, add a skip rule
   for this hostname. Otherwise the plugin reports "blocked before reaching the service".
3. Create one token per device: `docker compose run --rm tokens tokens create --name ipad` (and `windows-desktop`,
   `phone`). Transfer each one to its device through a password manager.

## D. Remote verification (from outside the server, e.g. a laptop on another network)

```bash
H=https://knowledge-api.chronovortex.dev
curl -sv $H/healthz 2>&1 | grep -E 'subject:|issuer:|HTTP/|status'    # valid cert, 200, {"status":"ok"}
curl -s $H/v1/capabilities                                            # 401 auth_missing envelope
read -rs T; curl -s -H "Authorization: Bearer $T" $H/v1/capabilities; unset T   # 200, your token_name
```

Then run the device matrix in [test-matrix.md](test-matrix.md).

## E. Plugin releases (self-hosted update channel, ADR-009)

```bash
cd /srv/dev/worktrees/learning-suite/main
scripts/release.sh --keygen          # ONCE per server: /srv/infra/learning-suite/release-signing.key (0600) + committed public key
git commit …                         # releases require a clean tree (the commit is recorded and signed)
scripts/release.sh                   # full check, stamped build, sign, atomic publish -> /srv/prod/data/learning-suite/releases
scripts/release.sh --yank 0.1.0-b7 "crashes on Android"   # withdraw; devices are offered the previous release
```

Devices pick it up on their next Obsidian start (or *Check for plugin updates*). No restart of the API is needed:
it reads the release directory per request. **Key loss**: generate a new key, then ship a build containing the
new public key by manual install on each device (an old build cannot verify the new key's releases). **Key
compromise**: the same, plus delete `releases/`. Back up the key with the server's other secrets.

## F. Operations

- **Roll**: build a new `knowledge-api:<sha>`, bump `KAPI_TAG` in `$S/.env`, then `docker compose up -d`.
  **Rollback**: set the previous tag back and `up -d`. There is no data migration in Phase 0.
- **Revoke a device** (lost phone): `docker compose run --rm tokens tokens list`, then `… tokens revoke <id>`.
  It is effective on the next request, with no restart.
- **Rotate**: create the new token, update the device's secret, then revoke the old token.
- **Logs**: `docker compose logs knowledge-api` emits JSON lines (`request_id`, `token_id`, status; never
  tokens). A user-visible request id maps to exactly one line.
- **Backup**: `/srv/prod/data/learning-suite/tokens.json` holds hashes only. Losing it means re-issuing tokens,
  not a breach. Add it to the server's project-data backups when that tooling lands.
- **Unexpose**: remove the gateway block and reload; delete the Cloudflare hostname.
