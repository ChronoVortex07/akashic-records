# Deployment runbook — Akashic Records services

Secrets rule: tokens are printed **once** by `tokens create` and must go straight into the device's Obsidian secret
storage or a password manager. Never paste them into notes, chat, tickets, screenshots or env files.

## A. Local (any machine with Docker)

```bash
cd deploy && cp .env.example .env          # set KAPI_UID/KAPI_GID to `id -u` / `id -g`
mkdir -p ../.local-data ../.local-secrets ../.local-config
chmod 700 ../.local-data ../.local-secrets ../.local-config
printf '[]\n' > ../.local-config/oidc-providers.json
docker compose build
# A separate writable alias exists only for this command; /run/secrets remains read-only.
docker compose run --rm -v ../.local-secrets:/run/secrets-write tokens \
  secret init --path /run/secrets-write/kapi_secret_key
docker compose run --rm -v ../.local-secrets:/run/secrets-write tokens \
  secret init --path /run/secrets-write/kapi_internal_secret
docker compose run --rm -v ../.local-secrets:/run/secrets-write tokens \
  secret init-pass-key --path /run/secrets-write/kapi_pass_signing_key
docker compose run --rm tokens check-config
docker compose up -d                        # API :8792 and sync :8793, both on 127.0.0.1 only
docker compose run --rm tokens admin create-owner --email owner@example.com --name Owner
docker compose run --rm tokens tokens create --name windows-desktop
curl -s http://127.0.0.1:8792/healthz     # {"status":"ok"}
```

In Obsidian on the same machine, use the service URL `http://127.0.0.1:8792` (http and `ws` are allowed only for
loopback). Python advertises the local sync endpoint as `ws://127.0.0.1:8793/sync`.

Attachment settings use these defaults in both Compose files: `KAPI_MAX_FILE_BYTES=268435456` (256 MiB, allowed
range 1 MiB–2 GiB), `KAPI_MOBILE_DOWNLOAD_BYTES=20971520` (20 MiB, allowed range 0–the file limit), and
`KAPI_FILE_REQUEST_TIMEOUT_S=60`. Override them in `.env` before `docker compose up`; lowering the file limit
affects new uploads only. The fixed piece size advertised to clients is 4,194,304 bytes (4 MiB). Blobs are stored
under `/data/blobs/`, and incomplete resumable uploads under `/data/staging/`, on the same data volume as SQLite.
The mobile byte threshold remains for pre-0.6 clients; 0.6 `notes-downloaded` mode deliberately ignores it and
leaves every eligible non-note file on demand regardless of size.

Milestone 2B.2 stores opaque thumbnails per file and content SHA-256. A device that has the attachment bytes creates
a JPEG or WebP thumbnail no larger than 49,152 bytes or 320 px on the long side; the server checks only the declared
type and magic bytes and never decodes media. `PUT /v2/files/{node_id}/thumbnails/{sha256}` requires WRITE permission
and a version or open/committing upload for that content; `GET` requires READ permission. The 2B.1
`/v2/files/{node_id}/versions/{version_id}/thumbnail` routes remain aliases for 0.4.0-beta.2 clients. PUT and GET keep
their 120/600 requests-per-minute-per-session limits, first valid PUT wins, GET uses the attachment download headers,
and a missing thumbnail is 404. Thumbnails live in `/data/blobs/`, count toward the owner's quota, and are collected
when no version or open upload references that node/content pair. Node content and incoming descriptions advertise
thumbnail availability through ordinary `node.upsert` events; no new feed kind is added, `content.seq` does not
change, and thumbnails are not audited.

## B. cvms02 — stage the stack (private, no public route)

Run as the `chronovortex` account from the worktree. These staging commands change nothing that is reachable from
outside; continue with **Accounts (API v2)** before starting the service.

```bash
W=/srv/dev/worktrees/akashic-records/main; cd "$W"
scripts/check.sh                                          # all gates green first
SHA=$(git rev-parse --short=12 HEAD)
docker build -t knowledge-api:$SHA backend                # 1. image tagged by commit
docker build -t akashic-sync:$SHA -f services/sync-server/Dockerfile .
KAPI_TAG=$SHA SYNC_TAG=$SHA /srv/bootstrap/scripts/validate-compose.sh deploy/cvms02/compose.yaml --prod
/srv/bootstrap/scripts/verify-no-secrets-in-image.sh knowledge-api:$SHA
/srv/bootstrap/scripts/verify-no-secrets-in-image.sh akashic-sync:$SHA

S=/srv/prod/stacks/akashic-records
install -d -m 0700 "$S"                                   # 2. stage stack files
install -m 0644 deploy/cvms02/compose.yaml "$S/compose.yaml"
install -m 0600 deploy/cvms02/.env.example "$S/.env"      # 3. then set both image tags in $S/.env
sed -i "s/^KAPI_TAG=.*/KAPI_TAG=$SHA/" "$S/.env"
sed -i "s/^SYNC_TAG=.*/SYNC_TAG=$SHA/" "$S/.env"
```

## Accounts (API v2)

The commands below configure the staged cvms02 stack. They do not add public ingress; that remains the
owner-gated step in section C.

1. Create the stack-local secrets and config directories. The secrets directory must be mode `0700`, and it and
   every secret file must be owned by uid 1000. Start with an empty provider list; `/config` is always mounted
   read-only in the containers.

   ```bash
   S=/srv/prod/stacks/akashic-records; D=/srv/prod/data/akashic-records
   install -d -m 0700 -o 1000 -g 1000 "$S/secrets" "$S/config"
   printf '[]\n' > "$S/config/oidc-providers.json"
   chown 1000:1000 "$S/config/oidc-providers.json"
   chmod 0644 "$S/config/oidc-providers.json"
   ```

2. Create the three mandatory service secrets. The additional `/run/secrets-write` bind is writable for these
   commands only; the running services keep their secret mounts read-only. `secret init` creates exactly 32 random
   bytes with mode `0600`, and `secret init-pass-key` creates an Ed25519 PKCS#8 private key with mode `0600`.
   Both commands refuse to overwrite and print only the path.

   `secret init` exists only in the accounts image, and the new compose file is what mounts `secrets/` and
   `config/`: on a stack still running the Phase 0 image, first back up `$D`, `$S/compose.yaml` and `$S/.env`,
   then build the new image and point the stack at it WITHOUT starting it (found during the 2026-12-02 roll):

   ```bash
   W=/srv/dev/worktrees/akashic-records/main; cd "$W"
   SHA=$(git rev-parse --short=12 HEAD)
   docker build -t knowledge-api:$SHA backend
   docker build -t akashic-sync:$SHA -f services/sync-server/Dockerfile .
   /srv/bootstrap/scripts/verify-no-secrets-in-image.sh knowledge-api:$SHA   # flags pip's public certifi bundle only
   /srv/bootstrap/scripts/verify-no-secrets-in-image.sh akashic-sync:$SHA
   cp deploy/cvms02/compose.yaml "$S/compose.yaml"
   sed -i "s/^KAPI_TAG=.*/KAPI_TAG=$SHA/" "$S/.env"
   sed -i "s/^SYNC_TAG=.*/SYNC_TAG=$SHA/" "$S/.env"
   ```

   ```bash
   cd "$S"
   docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
     secret init --path /run/secrets-write/kapi_secret_key
   docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
     secret init --path /run/secrets-write/kapi_internal_secret
   docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
     secret init-pass-key --path /run/secrets-write/kapi_pass_signing_key
   ```

   `knowledge-api` and `sync-server` read the same `kapi_internal_secret` file. The bearer sent on their private
   Unix-socket APIs is the lowercase hexadecimal encoding of those raw secret bytes; never create or configure a
   second textual bearer. Only Python reads the pass-signing private key; the sync server fetches public keys over
   the authenticated internal socket.

3. Make `/data` writable by uid 1000. SQLite creates `/data/akashic.db` and its `-wal` and `-shm` files; attachment
   versions live in `/data/blobs/`, and incomplete resumable uploads in `/data/staging/`. Making only the database
   file writable is therefore insufficient.

   ```bash
   install -d -m 0700 -o 1000 -g 1000 "$D"
   chown -R 1000:1000 "$D"
   chmod 0700 "$D"
   ```

4. Update the stack `.env`. Keep the client-IP header empty until the complete Cloudflare → gateway → app chain
   has been measured. Until then all rate limits key on the gateway address and are global, which is acceptable
   for a few users. Terms and privacy paths stay commented until their files exist under `$S/config`.

   ```dotenv
   KAPI_PUBLIC_URL=https://akashic-records.chronovortex.dev
   KAPI_JOIN_MODE=approval
   KAPI_SECRET_KEY_FILE=/run/secrets/kapi_secret_key
   KAPI_EMAIL_BACKEND=disabled
   KAPI_OIDC_PROVIDERS_FILE=/config/oidc-providers.json
   KAPI_CLIENT_IP_HEADER=
   KAPI_INTERNAL_SOCKET=/run/akashic/kapi.sock
   KAPI_SYNC_SOCKET=/run/akashic/sync.sock
   KAPI_INTERNAL_SECRET_FILE=/run/secrets/kapi_internal_secret
   KAPI_PASS_SIGNING_KEY_FILE=/run/secrets/kapi_pass_signing_key
   KAPI_PASS_PREVIOUS_KEY_FILE=
   KAPI_SYNC_URL=wss://api.chronovortex.dev/akashic-records/sync
   KAPI_MAX_CONNECTIONS=256
   KAPI_MAX_FILE_BYTES=268435456
   KAPI_MOBILE_DOWNLOAD_BYTES=20971520
   KAPI_FILE_REQUEST_TIMEOUT_S=60
   SYNC_INTERNAL_SOCKET=/run/akashic/sync.sock
   SYNC_INTERNAL_SECRET_FILE=/run/secrets/kapi_internal_secret
   SYNC_KAPI_TIMEOUT_MS=10000
   # KAPI_TERMS_FILE=/config/terms.md
   # KAPI_PRIVACY_FILE=/config/privacy.md
   ```

   **Milestone 2B.2 roll:** back up before changing either image tag. Follow section F's backup rule: take a
   SQLite-consistent copy of the database and `blobs/` from the same point, exclude disposable `staging/`, and back
   up the stack configuration. Record the schema-5 thumbnail row count before the roll. Roll `knowledge-api` and
   `sync-server` from the same reviewed commit. API startup applies migration 0006: it re-keys existing thumbnails
   through their versions to `(node_id, content_sha256)` and adds the upload progress-announcement columns; it does
   not decode or rewrite attachment or thumbnail blobs. After startup, record the schema-6 thumbnail count and
   verify every carried row still names the expected node, content hash, blob hash, size and creation time. Confirm
   the startup log says `database schema version 6`, both services are healthy, and the backup's integrity check is
   `ok` before proceeding to the public-path checks in section D. Do not roll back to an image pair that is not
   schema-6-compatible.

   **Milestone 3A roll:** back up before changing either image tag. Follow section F's backup rule: take a
   SQLite-consistent copy of `akashic.db` and `blobs/` from the same point, exclude disposable `staging/`, back up
   the stack configuration, and confirm the backup database's integrity check is `ok`. Before the roll, record
   schema version 6 and the `kick_outbox` total, pending/done counts by kind, maximum id and `sqlite_sequence`
   high-water mark; retain a private comparison of the rows, without putting target ids in public evidence. Also
   record the ordered owned-vault ids returned to the owner and second test account by authenticated
   `GET /v2/vaults` without a query.

   Roll `knowledge-api` and `sync-server` from the same reviewed commit. API startup applies migration 0007: it
   creates `vault_shares`, rebuilds `kick_outbox` to admit `user_vault`, carries every existing row and preserves
   its AUTOINCREMENT high-water mark. After startup, confirm `database schema version 7`, `PRAGMA integrity_check`
   and `PRAGMA foreign_key_check`, record the empty pre-sharing `vault_shares` count by status, and confirm every
   pre-roll kick id is still present with the same kind and target. Pending kicks may acquire expected delivery
   metadata after the services start; account for those updates rather than treating them as migration loss.
   Confirm both services are healthy and both image tags match before the public-path checks in section D. Do not
   roll back to an image pair that is not schema-7-compatible.

   Milestone 3A requires **no gateway edit**: all sharing requests remain in the ordinary 64 KB handle. After the
   roll, compare authenticated `GET /v2/vaults` without a query against the recorded owned-vault ids for both test
   accounts; the owned set and order must be unchanged, and a shared vault must appear only with
   `?include=shared`. Verify all nine new sharing routes return 401 `auth_missing` without a session as shown in
   section D.

   **Milestone 3R-1 schema-8 roll (owner approval required; preparation only):** build both images from the same
   reviewed commit, but do not change either tag until the following stopped-service backup and pre-roll evidence
   are complete. The working production recipe copies SQLite through its backup API into the persistent `/data`
   bind. Do not copy a database to the container's `/tmp`: that directory is tmpfs, and `docker cp` cannot recover
   the backup from the removed one-off container.

   ```bash
   set -euo pipefail

   S=/srv/prod/stacks/akashic-records
   D=/srv/prod/data/akashic-records
   ROLL_DATE=$(date -u +%Y%m%d)
   ARCHIVE="/srv/dev/archives/akashic-records-pre-3r1-$ROLL_DATE"
   BACKUP_NAME="akashic-pre-3r1-$ROLL_DATE.db"

   [[ ! -e "$ARCHIVE" ]] || { printf 'archive already exists: %s\n' "$ARCHIVE" >&2; exit 1; }
   [[ ! -e "$D/$BACKUP_NAME" ]] || { printf 'backup already exists: %s\n' "$D/$BACKUP_NAME" >&2; exit 1; }
   mkdir -m 0700 -- "$ARCHIVE"
   cd "$S"
   docker compose stop knowledge-api sync-server
   docker compose run --rm -T --no-deps --entrypoint python \
     -e AKASHIC_BACKUP_FILE="/data/$BACKUP_NAME" tokens -c '
   import os, sqlite3

   backup_file = os.environ["AKASHIC_BACKUP_FILE"]
   descriptor = os.open(backup_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
   os.close(descriptor)
   source = sqlite3.connect("file:/data/akashic.db?mode=ro", uri=True)
   target = sqlite3.connect(backup_file)
   with target:
       source.backup(target)
   integrity = target.execute("PRAGMA integrity_check").fetchone()[0]
   print(integrity)
   if integrity != "ok":
       raise SystemExit("backup integrity check failed")
   '

   cp -a "$D/$BACKUP_NAME" "$ARCHIVE/akashic.db"
   cp -a "$D/blobs" "$ARCHIVE/blobs"
   cp -a "$D/tokens.json" "$ARCHIVE/tokens.json"
   cp -a "$S/.env" "$ARCHIVE/.env"
   cp -a "$S/compose.yaml" "$ARCHIVE/compose.yaml"
   cp -a "$S/config" "$ARCHIVE/config"
   ```

   The backup command must print `ok`. The archive contains the consistent database plus `blobs/`, `tokens.json`,
   `.env`, `compose.yaml` and `config/`; it deliberately excludes disposable `staging/` and does not duplicate
   service secrets into this archive. With the services still stopped, capture table-by-table counts and kick-kind
   counts from the backup. This function prints schema names and counts only—never row values.

   ```bash
   set -euo pipefail

   count_3r1_db() {
     docker compose run --rm -T --no-deps --entrypoint python tokens - "$1" <<'PY'
   import sqlite3, sys

   connection = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
   tables = [
       row[0]
       for row in connection.execute(
           "SELECT name FROM sqlite_schema "
           "WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
       )
   ]
   for table in tables:
       quoted = '"' + table.replace('"', '""') + '"'
       count = connection.execute(f"SELECT count(*) FROM {quoted}").fetchone()[0]
       print(f"table,{table},{count}")
   print(f"schema_version,{connection.execute('SELECT max(version) FROM schema_version').fetchone()[0]}")
   for kind, count in connection.execute(
       "SELECT kind, count(*) FROM kick_outbox GROUP BY kind ORDER BY kind"
   ):
       print(f"kick_kind,{kind},{count}")
   print(f"kick_max_id,{connection.execute('SELECT coalesce(max(id), 0) FROM kick_outbox').fetchone()[0]}")
   kick_sequence = connection.execute(
       "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'kick_outbox'), 0)"
   ).fetchone()[0]
   print(f"kick_sequence,{kick_sequence}")
   PY
   }

   count_3r1_db "/data/$BACKUP_NAME" > "$ARCHIVE/pre-counts.txt"
   ```

   Record the pre-roll maximum `kick_outbox.id` and its `sqlite_sequence` high-water mark as counts/ids only. Complete
   step 5 only through the image-tag updates and `tokens check-config`, with both tags set to the same reviewed
   commit; do **not** run `docker compose up` yet. Keep `knowledge-api` and `sync-server` stopped. Apply
   `0008_roots.sql` once from the staged knowledge-api image in the network-disabled `tokens` one-off container, then
   capture the post-migration counts and proof while API, relay, clients and public traffic remain unable to write.
   The migration adds root kind/trash/revision columns to `vaults`, creates `placements`, `account_feed_state` and
   `account_feed_events`, and rebuilds `kick_outbox`, rewriting every `user_vault` kind to `user_root` without
   changing its id or target.

   ```bash
   set -euo pipefail

   cd "$S"
   docker compose run --rm -T --no-deps --entrypoint python tokens -c '
   from pathlib import Path

   from knowledge_api.db import Database

   version = Database(Path("/data/akashic.db")).migrate()
   print(f"database schema version {version}")
   if version != 8:
       raise SystemExit(f"expected schema version 8, got {version}")
   '

   count_3r1_db /data/akashic.db > "$ARCHIVE/post-counts.txt"
   docker compose run --rm -T --no-deps --entrypoint python tokens - \
     /data/akashic.db "/data/$BACKUP_NAME" <<'PY' > "$ARCHIVE/migration-0008.txt"
   import sqlite3, sys

   connection = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
   connection.execute("ATTACH DATABASE ? AS old", (sys.argv[2],))
   integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
   foreign_key_violations = len(connection.execute("PRAGMA foreign_key_check").fetchall())
   schema_version = connection.execute("SELECT max(version) FROM schema_version").fetchone()[0]
   print("integrity", integrity)
   print("foreign_key_violations", foreign_key_violations)
   print("schema_version", schema_version)

   old_tables = [
       row[0]
       for row in connection.execute(
           "SELECT name FROM old.sqlite_schema "
           "WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
       )
   ]
   count_mismatches = 0
   for table in old_tables:
       quoted = '"' + table.replace('"', '""') + '"'
       before = connection.execute(f"SELECT count(*) FROM old.{quoted}").fetchone()[0]
       after = connection.execute(f"SELECT count(*) FROM main.{quoted}").fetchone()[0]
       expected = before + 1 if table == "schema_version" else before
       if after != expected:
           count_mismatches += 1
           print("count_mismatch", table, before, after)
   print("preexisting_table_count_mismatches", count_mismatches)

   kick_mismatches = connection.execute(
       """SELECT count(*) FROM old.kick_outbox AS o
          LEFT JOIN main.kick_outbox AS n ON n.id = o.id
          WHERE n.id IS NULL OR n.target_id <> o.target_id
             OR n.created_at <> o.created_at OR n.attempts <> o.attempts
             OR n.next_attempt_at <> o.next_attempt_at
             OR coalesce(n.done_at, '') <> coalesce(o.done_at, '')
             OR n.kind <> CASE WHEN o.kind = 'user_vault' THEN 'user_root' ELSE o.kind END"""
   ).fetchone()[0]
   print("kick_rewrite_mismatches", kick_mismatches)
   old_kick_rows = connection.execute("SELECT count(*) FROM old.kick_outbox").fetchone()[0]
   kick_rows = connection.execute("SELECT count(*) FROM kick_outbox").fetchone()[0]
   old_kick_max_id = connection.execute("SELECT coalesce(max(id), 0) FROM old.kick_outbox").fetchone()[0]
   kick_max_id = connection.execute("SELECT coalesce(max(id), 0) FROM kick_outbox").fetchone()[0]
   old_kick_sequence = connection.execute(
       "SELECT coalesce((SELECT seq FROM old.sqlite_sequence WHERE name = 'kick_outbox'), 0)"
   ).fetchone()[0]
   kick_sequence = connection.execute(
       "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'kick_outbox'), 0)"
   ).fetchone()[0]
   print("old_kick_rows", old_kick_rows)
   print("kick_rows", kick_rows)
   print("old_kick_max_id", old_kick_max_id)
   print("kick_max_id", kick_max_id)
   print("old_kick_sequence", old_kick_sequence)
   print("kick_sequence", kick_sequence)
   non_folder_migrated_roots = connection.execute(
       "SELECT count(*) FROM vaults WHERE kind <> 'folder'"
   ).fetchone()[0]
   nonzero_migrated_root_revision = connection.execute(
       "SELECT count(*) FROM vaults WHERE min_client_revision <> 0"
   ).fetchone()[0]
   migrated_trashed_roots = connection.execute(
       "SELECT count(*) FROM vaults "
       "WHERE deleted_at IS NOT NULL OR deleted_by_session IS NOT NULL OR purge_after IS NOT NULL"
   ).fetchone()[0]
   print("non_folder_migrated_roots", non_folder_migrated_roots)
   print("nonzero_migrated_root_revision", nonzero_migrated_root_revision)
   print("migrated_trashed_roots", migrated_trashed_roots)
   new_table_rows = 0
   for table in ("placements", "account_feed_state", "account_feed_events"):
       rows = connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
       new_table_rows += rows
       print(table, rows)

   proof_failed = any((
       integrity != "ok",
       foreign_key_violations != 0,
       schema_version != 8,
       count_mismatches != 0,
       kick_mismatches != 0,
       old_kick_rows != kick_rows,
       old_kick_max_id != kick_max_id,
       old_kick_sequence != kick_sequence,
       non_folder_migrated_roots != 0,
       nonzero_migrated_root_revision != 0,
       migrated_trashed_roots != 0,
       new_table_rows != 0,
   ))
   if proof_failed:
       raise SystemExit("migration 0008 proof failed")
   PY
   ```

   Expect schema 7 → 8, integrity `ok`, zero foreign-key violations, zero pre-existing-table count mismatches, zero
   kick rewrite mismatches, the same kick row count/max id/high-water mark, and every migrated vault row at
   `kind='folder'`, `min_client_revision=0` with no root-trash timestamp. The three new account tables start empty.
   The proof exits nonzero on any mismatch. Retain `pre-counts.txt`, `post-counts.txt` and `migration-0008.txt` for the
   table-by-table record; the public matrix records only counts and statuses. Only after that stopped-stack proof
   exits zero, start both services and confirm health:

   ```bash
   set -euo pipefail

   cd "$S"
   docker compose up -d
   docker compose ps  # knowledge-api and sync-server must both be healthy before public-path checks
   ```

   Do not roll back to an image pair that is not schema-8-compatible.

   Schema 8 requires **no gateway edit**. The checked-in Caddy evidence is the existing
   `@akashic_api path /healthz /v1/* /v2/*` matcher, which already sends every new root, placement and account-feed
   HTTP route and the multiplexed `/v2/feed/ws` WebSocket upgrade to `knowledge-api:8080`; Caddy's `reverse_proxy`
   handles the upgrade automatically. The separate `/sync` matcher remains only for document collaboration at
   `akashic-sync:8090`. All new request bodies fit the ordinary 64 KB handle. Validate the unchanged live Caddyfile,
   but do not edit or reload it for 3R-1.

   **Milestone 3R-2a schema-9 roll (owner approval required; preparation only):** the structure is the schema-8 roll
   above. Build both images from the same reviewed commit and change neither tag until the stopped-service backup and
   pre-roll counts are complete. Use `ARCHIVE=/srv/dev/archives/akashic-records-pre-3r2a-$ROLL_DATE` and
   `BACKUP_NAME=akashic-pre-3r2a-$ROLL_DATE.db`, stop `knowledge-api` and `sync-server`, take the SQLite backup-API
   copy into `/data` (it must print `ok`), archive `akashic.db`, `blobs/`, `tokens.json`, `.env`, `compose.yaml` and
   `config/`, and capture `pre-counts.txt` with the same per-table `count_3r1_db` function, which prints schema names
   and counts only. Also capture, from the backup, the feed and revision baseline (ids and counts only):

   ```bash
   docker compose run --rm -T --no-deps --entrypoint python tokens - "/data/$BACKUP_NAME" <<'PY' > "$ARCHIVE/pre-feed.txt"
   import sqlite3, sys

   connection = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
   print("feed_rows", connection.execute("SELECT count(*) FROM feed_events").fetchone()[0])
   for vault_id, high, rows in connection.execute(
       "SELECT vault_id, max(seq), count(*) FROM feed_events GROUP BY vault_id ORDER BY vault_id"
   ):
       print("feed_root", vault_id, high, rows)
   for vault_id, floor in connection.execute(
       "SELECT id, min_client_revision FROM vaults ORDER BY id"
   ):
       print("root_floor", vault_id, floor)
   PY
   ```

   With the services still stopped, set both tags to the reviewed commit, run `tokens check-config`, and apply
   `0009_nesting.sql` once in the network-disabled `tokens` one-off container
   (`Database(Path("/data/akashic.db")).migrate()` must print schema version 9; exit nonzero otherwise). The migration
   adds `parent_root_id`, `mount_node_id` and `trash_batch` to `vaults`, `mount_root_id` to `nodes`, `nested` to
   `account_feed_events` and `group_id` to `vault_shares`, rebuilds `feed_events` to allow the `root.mounted` kind, and
   creates `split_intents` and `companions`. Capture `post-counts.txt` and the same feed/floor listing as
   `post-feed.txt`, then run the proof with the backup attached as `old`. It exits nonzero on any mismatch:

   ```bash
   docker compose run --rm -T --no-deps --entrypoint python tokens - \
     /data/akashic.db "/data/$BACKUP_NAME" <<'PY' > "$ARCHIVE/migration-0009.txt"
   import sqlite3, sys

   connection = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
   connection.execute("ATTACH DATABASE ? AS old", (sys.argv[2],))
   integrity = connection.execute("PRAGMA integrity_check").fetchone()[0]
   foreign_key_violations = len(connection.execute("PRAGMA foreign_key_check").fetchall())
   schema_version = connection.execute("SELECT max(version) FROM schema_version").fetchone()[0]
   print("integrity", integrity)
   print("foreign_key_violations", foreign_key_violations)
   print("schema_version", schema_version)

   old_tables = [
       row[0]
       for row in connection.execute(
           "SELECT name FROM old.sqlite_schema "
           "WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
       )
   ]
   count_mismatches = 0
   for table in old_tables:
       quoted = '"' + table.replace('"', '""') + '"'
       before = connection.execute(f"SELECT count(*) FROM old.{quoted}").fetchone()[0]
       after = connection.execute(f"SELECT count(*) FROM main.{quoted}").fetchone()[0]
       expected = before + 1 if table == "schema_version" else before
       if after != expected:
           count_mismatches += 1
           print("count_mismatch", table, before, after)
   print("preexisting_table_count_mismatches", count_mismatches)

   feed_columns = "vault_id, seq, node_id, kind, at"
   feed_only_old = connection.execute(
       f"SELECT count(*) FROM (SELECT {feed_columns} FROM old.feed_events "
       f"EXCEPT SELECT {feed_columns} FROM main.feed_events)"
   ).fetchone()[0]
   feed_only_new = connection.execute(
       f"SELECT count(*) FROM (SELECT {feed_columns} FROM main.feed_events "
       f"EXCEPT SELECT {feed_columns} FROM old.feed_events)"
   ).fetchone()[0]
   print("feed_rows_only_in_old", feed_only_old)
   print("feed_rows_only_in_new", feed_only_new)

   floors_only_old = connection.execute(
       "SELECT count(*) FROM (SELECT id, min_client_revision FROM old.vaults "
       "EXCEPT SELECT id, min_client_revision FROM main.vaults)"
   ).fetchone()[0]
   floors_only_new = connection.execute(
       "SELECT count(*) FROM (SELECT id, min_client_revision FROM main.vaults "
       "EXCEPT SELECT id, min_client_revision FROM old.vaults)"
   ).fetchone()[0]
   print("root_floor_rows_only_in_old", floors_only_old)
   print("root_floor_rows_only_in_new", floors_only_new)

   sequences_only_old = connection.execute(
       "SELECT count(*) FROM (SELECT name, seq FROM old.sqlite_sequence "
       "EXCEPT SELECT name, seq FROM main.sqlite_sequence)"
   ).fetchone()[0]
   sequences_only_new = connection.execute(
       "SELECT count(*) FROM (SELECT name, seq FROM main.sqlite_sequence "
       "EXCEPT SELECT name, seq FROM old.sqlite_sequence)"
   ).fetchone()[0]
   print("sqlite_sequence_rows_only_in_old", sequences_only_old)
   print("sqlite_sequence_rows_only_in_new", sequences_only_new)

   nested_roots = connection.execute(
       "SELECT count(*) FROM vaults WHERE parent_root_id IS NOT NULL "
       "OR mount_node_id IS NOT NULL OR trash_batch IS NOT NULL"
   ).fetchone()[0]
   mounted_nodes = connection.execute(
       "SELECT count(*) FROM nodes WHERE mount_root_id IS NOT NULL"
   ).fetchone()[0]
   nested_feed_events = connection.execute(
       "SELECT count(*) FROM account_feed_events WHERE nested <> 0"
   ).fetchone()[0]
   grouped_shares = connection.execute(
       "SELECT count(*) FROM vault_shares WHERE group_id IS NOT NULL"
   ).fetchone()[0]
   new_table_rows = 0
   for table in ("split_intents", "companions"):
       rows = connection.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
       new_table_rows += rows
       print(table, rows)
   print("roots_with_nesting_columns", nested_roots)
   print("nodes_with_mount_root", mounted_nodes)
   print("nested_account_feed_events", nested_feed_events)
   print("grouped_shares", grouped_shares)

   proof_failed = any((
       integrity != "ok",
       foreign_key_violations != 0,
       schema_version != 9,
       count_mismatches != 0,
       feed_only_old != 0,
       feed_only_new != 0,
       floors_only_old != 0,
       floors_only_new != 0,
       sequences_only_old != 0,
       sequences_only_new != 0,
       nested_roots != 0,
       mounted_nodes != 0,
       nested_feed_events != 0,
       grouped_shares != 0,
       new_table_rows != 0,
   ))
   if proof_failed:
       raise SystemExit("migration 0009 proof failed")
   PY
   ```

   Expect schema 8 → 9, integrity `ok`, zero foreign-key violations, zero count mismatches, `feed_events` identical
   row by row (every seq unchanged), every existing root's `min_client_revision` unchanged, `sqlite_sequence`
   identical row by row, and every new column null/0 on existing rows with `split_intents` and `companions` empty.

   Only after the proof exits zero, start both services and confirm health:

   ```bash
   cd "$S"
   docker compose up -d
   docker compose ps  # knowledge-api and sync-server must both be healthy before public-path checks
   ```

   **If the proof fails (or either service is unhealthy after the start):** leave both services stopped and do not
   serve traffic on the migrated database. Restore the pre-roll state from the archive taken in this roll. Remove the
   migrated database's WAL and shared-memory files first, so SQLite never pairs a schema-9 WAL with the restored
   schema-8 file:

   ```bash
   cd "$S"
   docker compose stop knowledge-api sync-server
   rm -f "$D/akashic.db-wal" "$D/akashic.db-shm"
   cp -a "$ARCHIVE/akashic.db" "$D/akashic.db"
   rsync -a --delete "$ARCHIVE/blobs/" "$D/blobs/"
   ```

   Then set `KAPI_TAG` and `SYNC_TAG` in `$S/.env` back to the previous schema-8 commit (recorded before the roll)
   and run `tokens check-config` and `docker compose up -d`. Confirm `database schema version 8` in the startup log
   and re-run the pre-roll counts against the live database before reopening. Once any client has written on
   schema 9, restoring the archive discards those writes; report that to the owner rather than restoring silently.
   Keep the failed `migration-0009.txt` and the archive.

   Do not roll back to an image pair that is not schema-9-compatible. Schema 9 needs **no gateway edit**: the new
   `POST /v2/roots/{root_id}/split` and `POST /v2/roots/{root_id}/companions` routes sit under the existing
   `/v2/*` matcher, and their bodies fit the ordinary 64 KB handle. Validate the unchanged live Caddyfile but do not
   edit or reload it. After the roll, both routes (zero id, no body) must return 401 `auth_missing` with
   `WWW-Authenticate: Bearer` through the public API path, and `/v2/capabilities` must advertise revision 7. Then
   run the §13 deployment checks before publishing `0.7.0-beta.1`.

   **No-trace access schema-10 roll (owner approval required; preparation only)**

   This sequence replaces step 5 for the schema 9 → 10 transition. Keep client traffic quiescent through the
   stopped proof. Allow only controlled verification until the paired services pass. No public ingress change
   or plugin distribution is part of this procedure.

   1. **Identify both pairs.** Record the running `knowledge-api` and `sync-server` image ids and tags,
      the last backup location in the private operations record and the approved reviewed SHA. Build and
      scan `knowledge-api:$SHA` and `akashic-sync:$SHA` as in step 5. Leave the running tags alone.
   2. **Take the §F stopped backup.** Use the schema-8 backup block above with a fresh
      `ARCHIVE=/srv/dev/archives/akashic-records-pre-no-trace-$ROLL_DATE` and
      `BACKUP_NAME=akashic-pre-no-trace-$ROLL_DATE.db`. Stop both writers with
      `docker compose stop knowledge-api sync-server`. Keep them stopped. Use the SQLite backup API in
      `tokens` to write the copy under `/data`. Require integrity `ok`. Archive it as `akashic.db` with
      the same-point `blobs/`, `tokens.json`, `.env`, `compose.yaml` and `config/`. Exclude `staging/`.
      Before migration, compare the archive against the stopped sources, verify the archived database
      against the backup copy and confirm a readable, restorable set with both previous images available.
      Keep the archive private. Run `count_3r1_db "/data/$BACKUP_NAME" > "$ARCHIVE/pre-counts.txt"`.
      Require schema 9. Record root and share counts, each root's `min_client_revision` and the id,
      `sequence` and `prune_watermark` from both `vault_feed_state` and `account_feed_state` in the
      private baseline. Use the schema-9 feed capture above for per-root feed counts and high-water marks.
   3. **Migrate once and prove the result.** With both services stopped, set `KAPI_TAG` and `SYNC_TAG`
      to the approved SHA and run `docker compose run --rm tokens check-config`. Apply
      `0010_companion_coverage.sql` through the staged image's migrator. This one-off compares the new
      database to the backup without printing account, share or document contents. Require exit zero.

      ```bash
      set -euo pipefail
      cd "$S"
      docker compose run --rm -T --no-deps --entrypoint python tokens - \
        "/data/$BACKUP_NAME" <<'PY' > "$ARCHIVE/migration-0010.txt"
      import sqlite3, sys
      from pathlib import Path
      from knowledge_api.db import Database

      path = Path("/data/akashic.db")
      db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
      db.execute("ATTACH DATABASE ? AS old", (f"file:{sys.argv[1]}?mode=ro",))
      def require(ok, label):
          if not ok:
              raise SystemExit("failed " + label)
          print("ok", label)

      for schema in ("old", "main"):
          require(db.execute(f"SELECT max(version) FROM {schema}.schema_version").fetchone() == (9,),
                  schema + " schema 9")
      def now():
          return db.execute("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')").fetchone()[0]

      start = now()
      require(Database(path).migrate() == 10, "schema 10")
      finish = now()
      require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "integrity")
      require(not db.execute("PRAGMA foreign_key_check").fetchall(), "zero foreign-key violations")

      def same(label, before, after):
          for a, b in ((before, after), (after, before)):
              require(db.execute(f"SELECT count(*) FROM ({a} EXCEPT {b})").fetchone() == (0,), label)

      for table in ("vaults", "companions", "audit_events", "vault_feed_state", "account_feed_state",
                    "feed_events", "account_feed_events", "sqlite_sequence"):
          cols = ",".join('"' + r[1].replace('"', '""') + '"'
                          for r in db.execute(f"PRAGMA old.table_info({table})"))
          same(table, f"SELECT {cols} FROM old.{table}", f"SELECT {cols} FROM main.{table}")

      # Compute whole invitations from the backup, including pre-group standalone offers.
      def shares(schema):
          rows = db.execute(f"SELECT * FROM {schema}.vault_shares")
          cols = [c[0] for c in rows.description]
          return {row[0]: dict(zip(cols, row)) for row in rows}

      old, new = shares("old"), shares("main")
      require(old.keys() == new.keys(), "all share ids")
      emails = dict(db.execute("SELECT id, email FROM old.users"))
      history = {(s["vault_id"], s["email"] if s["user_id"] is None else emails[s["user_id"]])
                 for s in old.values() if s["status"] != "waiting"}
      def group(s):
          return s["email"], s["group_id"] if s["group_id"] is not None else s["id"]

      withdrawn = {group(s) for s in old.values() if s["status"] == "waiting"
                   and (s["vault_id"], s["email"]) in history}
      print("withdrawn invitations", len(withdrawn))
      for key, s in old.items():
          expected = s.copy()
          if s["status"] == "waiting" and group(s) in withdrawn:
              stamp = new[key]["updated_at"]
              if not start <= stamp <= finish:
                  raise SystemExit("failed withdrawal timestamp")
              expected.update(status="withdrawn", updated_at=stamp)
          if expected != {col: new[key][col] for col in s}:
              raise SystemExit("failed historical share comparison")
      print("ok historical shares")
      same("retained file grants",
           """SELECT s.id, s.role FROM old.vault_shares s JOIN old.vaults v ON v.id=s.vault_id
              WHERE s.status='active' AND v.kind='file'""",
           "SELECT id, legacy_role FROM main.vault_shares WHERE legacy_role IS NOT NULL")

      # A collision is an acceptance in the current uninterrupted membership.
      live = {(s["vault_id"], s["user_id"]): k for k, s in old.items() if s["status"] == "active"}
      accepted, decisions = {}, {}
      roles = ("viewer", "editor", "manager")
      for seq, action, key, actor, vault, role, user in db.execute("""
              SELECT seq,action,target_id,actor_user_id,json_extract(details_json,'$.vault_id'),
                     json_extract(details_json,'$.role'),json_extract(details_json,'$.user_id')
              FROM old.audit_events WHERE target_type='share' AND action IN
                  ('share.accepted','share.removed','share.left','share.role_changed','share.raised')
              ORDER BY seq"""):
          if key not in old:
              continue
          s = old[key]
          pair = s["vault_id"], s["user_id"]
          if action in ("share.removed", "share.left"):
              accepted.pop(pair, None)
          elif action == "share.accepted":
              if pair == (vault, actor) and role in roles:
                  accepted.setdefault(pair, {})[key] = (seq, role)
          elif live.get((vault, user)) == key and role in roles:
              decisions[key] = (seq, role)
      resolved = {k: k for k, s in old.items() if s["status"] in ("active", "waiting")}
      direct = {k: (0, old[k]["role"]) for k in live.values() if old[k]["group_id"] == k}
      for pair, survivor in live.items():
          for key, offer in accepted.get(pair, {}).items():
              if old[key]["status"] in ("active", "removed"):
                  resolved[key] = survivor
                  if old[key]["group_id"] in (None, key):
                      direct[survivor] = offer
      edges = {(resolved[l], resolved[m]) for l, m in db.execute("""
          SELECT l.id, m.id FROM old.vault_shares l
          JOIN old.vault_shares m ON m.group_id=l.id AND m.id<>l.id AND m.vault_id<>l.vault_id
          JOIN old.vaults r ON r.id=l.vault_id
          JOIN old.vaults f ON f.id=m.vault_id AND f.owner_id=r.owner_id AND f.kind='file'
          WHERE l.group_id=l.id AND ((l.status IN ('active','removed') AND m.status IN ('active','removed')
              AND l.user_id=m.user_id) OR
              (l.status='waiting' AND m.status='waiting' AND l.email=m.email
               AND l.user_id IS NULL AND m.user_id IS NULL))""") if l in resolved and m in resolved}
      require(edges == set(db.execute("SELECT lead_share_id, companion_share_id FROM main.companion_coverage")),
              "grouped edges including accepted collisions")
      members = {m for _, m in edges if old[m]["group_id"] not in (None, m)} - direct.keys()
      require(members == {k for k, s in new.items() if s["grant_origin"] == "companion"}, "companion origins")
      require(direct.keys() == {k for k, s in new.items() if s["grant_origin"] == "independent"},
              "direct acceptances")
      expected_roles = {}
      for key, (seq, role) in direct.items():
          if key in decisions:
              changed, decision = decisions[key]
              role = decision if changed > seq else min(role, decision, key=roles.index)
          expected_roles[key] = role
      require(expected_roles == {k: s["direct_role"] for k, s in new.items() if s["direct_role"] is not None},
              "direct roles")
      PY
      count_3r1_db /data/akashic.db > "$ARCHIVE/post-counts.txt"
      ```

      Compare the count files. Only the new schema version row and the new coverage table are expected.
      The only historical share changes allowed are `waiting` to `withdrawn` and a refreshed `updated_at`
      for every waiting row of an invitation that overlaps this recipient's history on any included item.
      Record the withdrawal count. Owners can send fresh invitations after rollout. All other historical
      fields, feed rows, sequences, watermarks and revision floors must match. Keep unknown origins null.
      Use the acceptance audit for collisions. The first-lead `companions` table cannot prove a second supplier.
      Every active file share keeps its pre-upgrade role when a supplying note ends. Remove the file
      share explicitly to end it. A pending invitation grants access only on acceptance, so new grants
      follow the schema-10 cascade. Only a direct manager grant permits a non-owner to re-share.
   4. **Start the matched pair together.** Run `docker compose up -d knowledge-api sync-server`, then
      `docker compose ps`. Check both image ids, both health checks and schema 10 in the startup log.
      Verify uid/gid 1000:1000, `/run/akashic` mode 0770 and `kapi.sock` and `sync.sock` mode 0660.
      Confirm the configured backend client can call private `POST /documents/flush-dirty` on `sync.sock`
      with `{"node_ids":[]}` and receive 200 `{}`. An unauthenticated call returns 404. Use the existing
      internal authentication without exposing the secret. Never publish this route or change the gateway.
      Run §D externally and [test-matrix §14](test-matrix.md#14-no-trace-access-loss) deployment checks
      before distributing the plugin. Require public API revision 7.
   5. **On failure keep traffic stopped.** Stop both services. Save the failed proof. Follow the stopped
      rollback above with this roll's archive and **schema-9 pair**. If any client has written since the
      backup, report the loss window to the owner before restoring. Remove the migrated WAL and shared-memory
      sidecars, restore matching database, blobs and configuration, and leave staging empty and writable as
      in §F. Restore both previous tags, check config, start together and recheck schema 9, counts, feed state
      and health before reopening. There is no downgrade migration. Never continue with a mixed pair.

5. Roll both images. Build and verify them from the worktree, update both staged tags to the same commit, validate
   all configuration before starting, then recreate the services. Python startup applies database migrations
   before accepting traffic and logs only the schema version. (If step 2 already built the images and set both
   tags, skip to `cd "$S"`.) For schema 8, 9 or 10 use the corresponding stopped-stack sequence above.
   Change tags only at its specified step and start only after the migration proof passes.

   ```bash
   W=/srv/dev/worktrees/akashic-records/main; cd "$W"
   scripts/check.sh
   SHA=$(git rev-parse --short=12 HEAD)
   docker build -t knowledge-api:$SHA backend
   docker build -t akashic-sync:$SHA -f services/sync-server/Dockerfile .
   /srv/bootstrap/scripts/verify-no-secrets-in-image.sh knowledge-api:$SHA
   /srv/bootstrap/scripts/verify-no-secrets-in-image.sh akashic-sync:$SHA
   sed -i "s/^KAPI_TAG=.*/KAPI_TAG=$SHA/" "$S/.env"
   sed -i "s/^SYNC_TAG=.*/SYNC_TAG=$SHA/" "$S/.env"
   cd "$S"
   docker compose run --rm tokens check-config
   docker compose up -d
   docker compose ps                                      # knowledge-api and sync-server should be healthy
   ```

6. Create the sole owner with the owner's email. This command is idempotently protected: it refuses to create a
   second owner. The printed value is the new account id, not a credential.

   ```bash
   cd "$S"
   read -rp "Owner email: " OWNER_EMAIL
   docker compose run --rm tokens admin create-owner --email "$OWNER_EMAIL" --name Owner
   unset OWNER_EMAIL
   ```

7. Choose the join mode in `$S/.env`: `approval` (the recommended default) queues unknown identities for an
   owner/admin decision; `invite` admits only invited addresses; `open` admits any successfully verified identity.
   Apply a change with:

   ```bash
   sed -i 's/^KAPI_JOIN_MODE=.*/KAPI_JOIN_MODE=approval/' "$S/.env"  # or invite / open
   cd "$S" && docker compose up -d --force-recreate knowledge-api
   ```

8. To enable Google sign-in, configure the Google OAuth consent screen and create a **Web application** OAuth
   client. Its redirect URI must be exactly
   `https://akashic-records.chronovortex.dev/auth/oidc/google/callback`; request only the `openid email profile`
   scopes. Store the client secret in its own file, then replace `GOOGLE_CLIENT_ID` below with the client id (the
   client id is non-secret).

   ```bash
   umask 077
   read -rsp "Google client secret: " GOOGLE_SECRET; printf '\n'
   printf '%s' "$GOOGLE_SECRET" > "$S/secrets/google_client_secret"
   unset GOOGLE_SECRET
   chown 1000:1000 "$S/secrets/google_client_secret"
   chmod 0600 "$S/secrets/google_client_secret"
   cat > "$S/config/oidc-providers.json" <<'JSON'
   [
     {
       "name": "google",
       "display_name": "Google",
       "issuer": "https://accounts.google.com",
       "client_id": "GOOGLE_CLIENT_ID",
       "client_secret_file": "/run/secrets/google_client_secret",
       "trusted_for_linking": true,
       "scopes": ["openid", "email", "profile"]
     }
   ]
   JSON
   chown 1000:1000 "$S/config/oidc-providers.json"
   chmod 0644 "$S/config/oidc-providers.json"
   cd "$S" && docker compose run --rm tokens check-config
   docker compose up -d --force-recreate knowledge-api
   ```

   Use one distinct `client_secret_file` under `/run/secrets` for every additional OIDC provider.

9. To enable email codes, first provision an SMTP sender and publish/verify SPF and DKIM for its sending domain.
   Store its password separately, set the non-secret relay fields in `$S/.env`, validate, and recreate the service.

   ```bash
   umask 077
   read -rsp "SMTP password: " SMTP_SECRET; printf '\n'
   printf '%s' "$SMTP_SECRET" > "$S/secrets/smtp_password"
   unset SMTP_SECRET
   chown 1000:1000 "$S/secrets/smtp_password"
   chmod 0600 "$S/secrets/smtp_password"
   sed -i 's/^KAPI_EMAIL_BACKEND=.*/KAPI_EMAIL_BACKEND=smtp/' "$S/.env"
   $EDITOR "$S/.env"  # set KAPI_SMTP_HOST, KAPI_SMTP_PORT, KAPI_SMTP_USERNAME, KAPI_SMTP_FROM, KAPI_SMTP_STARTTLS
   cd "$S" && docker compose run --rm tokens check-config
   docker compose up -d --force-recreate knowledge-api
   ```

10. Read account audit events as an owner/admin at
    `https://akashic-records.chronovortex.dev/admin/audit`. Application logs carry request/session identifiers and
    status, but never credentials, codes, or note content.

11. Sign out a lost device immediately. A user opens `/account` and chooses **Sign out** beside that device; this
    signs out one API v2 device at a time. The same page has a separate **Sign out of this browser** action. To sign
    the user out of every API v2 device and browser session, an owner/admin opens `/admin/users`, finds the user,
    and chooses **Sign out everywhere**. Legacy v1 tokens are managed separately with `tokens list` / `tokens
    revoke`.

12. Rotate secrets one at a time. Validate before each restart; the service or services named below must be
    recreated so they reread the files.

    - Service secret:

      ```bash
      cd "$S"
      docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
        secret init --path /run/secrets-write/kapi_secret_key.next
      mv "$S/secrets/kapi_secret_key.next" "$S/secrets/kapi_secret_key"
      docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api
      ```

      Rotation voids pending email codes and CSRF tokens for in-progress sign-in forms only. It does **not** revoke
      API v2 access/refresh tokens or device sessions, v1 device tokens, web-session cookies, or the per-web-session
      CSRF tokens (those use a database-stored session secret); it does not change accounts or stored data.

    - Pass-signing key: retain the old key through one full pass lifetime (**300 seconds**) so already-issued
      passes remain verifiable. Python publishes both public keys during this overlap; the sync server fetches
      the new set when it sees the new key id.

      ```bash
      cd "$S"
      docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
        secret init-pass-key --path /run/secrets-write/kapi_pass_signing_key.next
      mv "$S/secrets/kapi_pass_signing_key" "$S/secrets/kapi_pass_signing_key.previous"
      mv "$S/secrets/kapi_pass_signing_key.next" "$S/secrets/kapi_pass_signing_key"
      sed -i 's|^KAPI_PASS_PREVIOUS_KEY_FILE=.*|KAPI_PASS_PREVIOUS_KEY_FILE=/run/secrets/kapi_pass_signing_key.previous|' "$S/.env"
      docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api
      # Wait at least 300 seconds from this restart before removing the previous key.
      sed -i 's|^KAPI_PASS_PREVIOUS_KEY_FILE=.*|KAPI_PASS_PREVIOUS_KEY_FILE=|' "$S/.env"
      rm "$S/secrets/kapi_pass_signing_key.previous"
      docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api
      ```

    - Internal secret: create the replacement, install it, then recreate **both** services in the same Compose
      operation. Never restart just one service onto a different internal secret. A brief mismatch fails closed;
      duplicate kick delivery is harmless.

      ```bash
      cd "$S"
      docker compose run --rm -v "$S/secrets:/run/secrets-write" tokens \
        secret init --path /run/secrets-write/kapi_internal_secret.next
      mv "$S/secrets/kapi_internal_secret.next" "$S/secrets/kapi_internal_secret"
      docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api sync-server
      ```

    - SMTP password: rotate the credential at the SMTP provider, then install that same value and recreate the
      service:

      ```bash
      umask 077
      read -rsp "New SMTP password: " SMTP_SECRET; printf '\n'
      printf '%s' "$SMTP_SECRET" > "$S/secrets/smtp_password.next"
      unset SMTP_SECRET
      chown 1000:1000 "$S/secrets/smtp_password.next"
      chmod 0600 "$S/secrets/smtp_password.next"
      mv "$S/secrets/smtp_password.next" "$S/secrets/smtp_password"
      cd "$S" && docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api
      ```

    - OIDC client secrets: rotate a provider at its issuer, set `OIDC_SECRET_FILE` to that provider's configured
      file name, and replace only that file. Repeat for every configured provider.

      ```bash
      OIDC_SECRET_FILE=google_client_secret
      umask 077
      read -rsp "New OIDC client secret: " OIDC_SECRET; printf '\n'
      printf '%s' "$OIDC_SECRET" > "$S/secrets/$OIDC_SECRET_FILE.next"
      unset OIDC_SECRET
      chown 1000:1000 "$S/secrets/$OIDC_SECRET_FILE.next"
      chmod 0600 "$S/secrets/$OIDC_SECRET_FILE.next"
      mv "$S/secrets/$OIDC_SECRET_FILE.next" "$S/secrets/$OIDC_SECRET_FILE"
      unset OIDC_SECRET_FILE
      cd "$S" && docker compose run --rm tokens check-config
      docker compose up -d --force-recreate knowledge-api
      ```

      Existing signed-in device and web sessions continue; only new sign-ins through a mismatched provider fail
      during a bad rotation.

13. Read storage use on the signed-in user's `/account` page or from authenticated `GET /v2/storage`; the response
    includes `used_bytes`, `quota_bytes`, `max_file_bytes`, `piece_bytes`, and `mobile_download_bytes`. Owners and
    admins can see each user's usage on `/admin/users` and set that user's quota there in GiB. The owner may also
    set their own quota there. A lower quota never deletes data; it refuses only new attachment bytes, while note
    editing and synchronization continue. Every change records `user.quota_changed` in `/admin/audit`.

Legacy v1 device tokens keep working alongside API v2 until milestone 4.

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

Record the release: `/srv/bootstrap/scripts/record-release.sh akashic-records $SHA` (see that script's usage).

## C. Exposure: needs owner approval (changes public ingress)

1. **Gateway (owner approval required)**: paste `deploy/cvms02/Caddyfile.snippet` into
   `/srv/infra/gateway/Caddyfile` above the `:80`
   block. Edit that file **in place**: it is a single-file bind mount, so an editor that replaces it leaves the
   container reading the old inode. The attachment-piece matcher must remain first: after `handle_path` strips the
   application prefix, `^/v2/uploads/[^/]+/pieces/[0-9]+$` gets a 5 MB Caddy limit and proxies to
   `knowledge-api:8080`. Every other handle owns its existing 64 KB limit; do not restore a block-level limit,
   because nested Caddy limits compose and 64 KB would still reject a valid piece. The `/akashic-records/sync`
   WebSocket route continues to go to `akashic-sync:8090`. Validate and reload from `/srv/infra/gateway`; this
   affects every hostname served by the gateway and must not be done before the owner approves it.

   **Milestone 2B.2 requires no gateway edit:** both the new content-thumbnail route and the retained 2B.1 alias stay
   in the ordinary handle because the 49,152-byte PUT fits the existing 64 KB limit. Do not add a thumbnail matcher
   or change the existing piece-route exception.

   **Milestone 3A also requires no gateway edit:** every sharing route stays in the ordinary 64 KB handle. Do not
   add a sharing matcher or change either existing request-body limit.

   **Milestone 3R-1 also requires no gateway edit:** its HTTP routes and multiplexed feed socket all begin `/v2/`,
   so the existing `@akashic_api` matcher sends them to `knowledge-api:8080` and preserves WebSocket upgrades. Do not
   route `/v2/feed/ws` to `akashic-sync`; that service continues to own only `/sync` document sockets.
   ```bash
   cd /srv/infra/gateway
   docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile
   docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
   curl -si -H 'Host: api.chronovortex.dev' http://127.0.0.1/akashic-records/healthz
   curl -si -H 'Host: akashic-records.chronovortex.dev' http://127.0.0.1/
   curl -si -H 'Host: knowledge-api.chronovortex.dev' http://127.0.0.1/healthz
   ```

   Before the live edit, load the snippet into a throwaway `caddy:2.11.1` container on a private Docker network
   with a stub named `knowledge-api` that reads the request body and returns `200` plus its length. Send these four
   requests to the replica with `Host: api.chronovortex.dev` and assert the exact outcomes:

   | Request | Expected at the replica |
   |---|---|
   | 4,194,304-byte `PUT /akashic-records/v2/uploads/0123456789abcdef0123456789abcdef/pieces/0` | `200`; stub reports 4,194,304 bytes |
   | 6,000,000-byte `PUT` to the same path | `413` from Caddy; stub is not reached |
   | 71,680-byte `POST /akashic-records/v2/vaults/x/ops` | `413` from Caddy; stub is not reached |
   | 1,024-byte `POST` to that operations path | `200`; stub reports 1,024 bytes |

   Remove the replica containers and network after the check. The command transcript and last verified results are
   recorded in [test-matrix.md](test-matrix.md) §6. After the approved rollout, repeat the 4 MiB piece check through
   Cloudflare with a real authenticated upload, then verify a ranged download and authenticated `GET /v2/storage`.
2. **Cloudflare (dashboard, owner)**: Zero Trust → Networks → Tunnels → the cvms02 tunnel → Public hostnames.
   Route both `api.chronovortex.dev` and `akashic-records.chronovortex.dev` to
   `http://gateway-caddy-1:80` (not `caddy`: two stacks use that alias). Keep the existing
   `knowledge-api.chronovortex.dev` route to the same service for Phase 0 / directory `0.1.1` devices until they
   migrate, then remove it by milestone 4 at the latest. Do not add a Cloudflare Access application (see
   ADR-007). If Bot Fight Mode or a WAF challenge is on for the zone, add skip rules for these hostnames.
   Otherwise the plugin reports "blocked before reaching the service".
3. Create one token per device: `docker compose run --rm tokens tokens create --name ipad` (and `windows-desktop`,
   `phone`). Transfer each one to its device through a password manager.

## D. Remote verification (from outside the server, e.g. a laptop on another network)

```bash
API=https://api.chronovortex.dev/akashic-records
WEB=https://akashic-records.chronovortex.dev
LEGACY=https://knowledge-api.chronovortex.dev

curl -si "$API/healthz"                    # 200; X-Application: akashic-records; {"status":"ok"}
curl -si "$API/v2/me"                       # 401 auth_missing envelope
curl -si "$API/account"                     # 404; browser pages are not served on the API host
curl -si "$API/auth/start?probe=1"          # 302 Location: $WEB/auth/start?probe=1

curl -si "$WEB/auth/start"                  # 200 sign-in page
curl -si "$WEB/"                            # 302 Location: /account
curl -si "$WEB/v2/me"                       # 404; API routes are not served on the user host

curl -si "$LEGACY/healthz"                  # 200 while the Phase 0 compatibility host remains
curl -s "$LEGACY/v1/capabilities"           # 401 auth_missing envelope
read -rs T; curl -s -H "Authorization: Bearer $T" "$API/v1/capabilities"; unset T  # 200, your token_name
```

After the owner-approved milestone 3A roll, and before publishing the beta, verify that the sharing routes reach
the application and authenticate before parsing ids or bodies. Each request below must return the normal 401
`auth_missing` envelope with `WWW-Authenticate: Bearer`; a gateway 404/413 or an application 404/422 is a failure.

```bash
API=https://api.chronovortex.dev/akashic-records
ZERO_ID=00000000000000000000000000000000

curl -si "$API/v2/vaults/$ZERO_ID/people"
curl -si -X POST "$API/v2/vaults/$ZERO_ID/invitations"
curl -si -X DELETE "$API/v2/vaults/$ZERO_ID/invitations/$ZERO_ID"
curl -si -X PUT "$API/v2/vaults/$ZERO_ID/people/$ZERO_ID"
curl -si -X DELETE "$API/v2/vaults/$ZERO_ID/people/$ZERO_ID"
curl -si -X POST "$API/v2/vaults/$ZERO_ID/leave"
curl -si "$API/v2/invitations"
curl -si -X POST "$API/v2/invitations/$ZERO_ID/accept"
curl -si -X POST "$API/v2/invitations/$ZERO_ID/decline"

unset ZERO_ID
```

Using short-lived sessions for the owner and second test account, compare each account's ordered vault ids from
authenticated `GET /v2/vaults` with its pre-roll record. Only owned vaults may be present. After the device check
accepts a share, repeat the request for the second account: the default result must still contain only its owned
vaults, while `GET /v2/vaults?include=shared` must add the active shared vault. Record only ids, counts, statuses and
response sizes, never access tokens, email addresses, names or content. Put the sanitized schema, route and listing
results in [test-matrix.md](test-matrix.md) §9.

After the owner-approved 3R-1 schema-8 roll and before publishing the beta, verify every new route through the
public API path. Without authorization, the ten HTTP requests below must return 401 `auth_missing` with
`WWW-Authenticate: Bearer` before id or body validation. A WebSocket attempt on `/v2/feed/ws` without the existing
bearer subprotocol must not receive a usable subscription and must close as unauthenticated; with a short-lived
session it must negotiate `akashic.feed.v2` plus `akashic.client-revision.6`.

```bash
API=https://api.chronovortex.dev/akashic-records
ZERO_ID=00000000000000000000000000000000

curl -si "$API/v2/roots"
curl -si -X POST "$API/v2/roots"
curl -si -X PATCH "$API/v2/roots/$ZERO_ID"
curl -si -X POST "$API/v2/roots/$ZERO_ID/trash"
curl -si -X POST "$API/v2/roots/$ZERO_ID/restore"
curl -si "$API/v2/roots/trash"
curl -si "$API/v2/placements"
curl -si -X PUT "$API/v2/placements/$ZERO_ID"
curl -si -X DELETE "$API/v2/placements/$ZERO_ID"
curl -si "$API/v2/account/feed"

unset ZERO_ID
```

With short-lived authenticated sessions kept out of commands and logs, confirm revision 6 capabilities, create one
disposable file root and one untouched folder root, and exercise tree, ops, feed, upload start, pass issuance and
feed subscription. Revision 6 must succeed. Repeating with `X-Akashic-Client-Revision: 5` (or no header) must return
426 `update_required` for the file root while the untouched folder root still works; old `GET /v2/vaults` must omit
the file root. Confirm an unknown, trashed and forbidden root each produces the same `denied` mux frame, account
sequences are contiguous per user, and a malformed frame closes with 4400. Record only ids, counts, sizes, statuses,
timing bounds, sequence numbers and audit actions in [test-matrix.md](test-matrix.md) §10—never credentials, passes,
names, paths or content.

After the owner-approved 2B.2 roll, and before publishing the beta, verify the new content-thumbnail route and the
retained 2B.1 version alias through the public path. Use a disposable owner-controlled file version that does not
yet have a thumbnail. Obtain a short-lived API v2 access token through the normal sign-in flow; read it without echo
and keep it out of command arguments, output and the test matrix.

```bash
API=https://api.chronovortex.dev/akashic-records
read -rp "Node id: " NODE_ID
read -rp "Current version id: " VERSION_ID
read -rp "Current content SHA-256: " CONTENT_SHA256
read -rp "Unreferenced SHA-256 for this node: " UNREFERENCED_SHA256

AUTH_CONFIG=$(mktemp); THUMB_OK=$(mktemp); THUMB_BIG=$(mktemp)
THUMB_BAD=$(mktemp); THUMB_GOT_CONTENT=$(mktemp); THUMB_GOT_VERSION=$(mktemp)
chmod 0600 "$AUTH_CONFIG" "$THUMB_OK" "$THUMB_BIG" "$THUMB_BAD" \
  "$THUMB_GOT_CONTENT" "$THUMB_GOT_VERSION"
read -rsp "Short-lived API v2 access token: " ACCESS_TOKEN; printf '\n'
printf 'header = "Authorization: Bearer %s"\n' "$ACCESS_TOKEN" > "$AUTH_CONFIG"
unset ACCESS_TOKEN

truncate -s 49152 "$THUMB_OK" "$THUMB_BAD"
printf '\xFF\xD8\xFF' | dd of="$THUMB_OK" bs=1 conv=notrunc status=none
cp "$THUMB_OK" "$THUMB_BIG"; truncate -s 49153 "$THUMB_BIG"

CONTENT_URL="$API/v2/files/$NODE_ID/thumbnails/$CONTENT_SHA256"
VERSION_URL="$API/v2/files/$NODE_ID/versions/$VERSION_ID/thumbnail"
UNREFERENCED_URL="$API/v2/files/$NODE_ID/thumbnails/$UNREFERENCED_SHA256"
curl -si -X PUT -H 'Content-Type: image/jpeg' --data-binary @"$THUMB_OK" "$CONTENT_URL"  # 401 auth_missing
curl -si "$CONTENT_URL"                                                                    # 401 auth_missing
curl -si -X PUT -H 'Content-Type: image/jpeg' --data-binary @"$THUMB_OK" "$VERSION_URL"  # 401 auth_missing
curl -si "$VERSION_URL"                                                                    # 401 auth_missing
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: image/jpeg' \
  --data-binary @"$THUMB_BIG" "$CONTENT_URL"                                              # 413 payload_too_large; limit 49152
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: image/jpeg' \
  --data-binary @"$THUMB_BAD" "$CONTENT_URL"                                              # 422 validation_failed
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: text/html' \
  --data-binary @"$THUMB_OK" "$CONTENT_URL"                                               # 422 validation_failed
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: image/jpeg' \
  --data-binary @"$THUMB_OK" "$UNREFERENCED_URL"                                         # 404 concealed as not found
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: image/jpeg' \
  --data-binary @"$THUMB_OK" "$CONTENT_URL"                                               # 200, empty body
curl -si --config "$AUTH_CONFIG" -X PUT -H 'Content-Type: image/jpeg' \
  --data-binary @"$THUMB_OK" "$VERSION_URL"                                               # 200 idempotent alias
curl -sS --config "$AUTH_CONFIG" -D - -o "$THUMB_GOT_CONTENT" "$CONTENT_URL"            # 200 + four download headers
curl -sS --config "$AUTH_CONFIG" -D - -o "$THUMB_GOT_VERSION" "$VERSION_URL"            # same bytes and headers
cmp "$THUMB_OK" "$THUMB_GOT_CONTENT"
cmp "$THUMB_GOT_CONTENT" "$THUMB_GOT_VERSION"

rm -f "$AUTH_CONFIG" "$THUMB_OK" "$THUMB_BIG" "$THUMB_BAD" \
  "$THUMB_GOT_CONTENT" "$THUMB_GOT_VERSION"
unset NODE_ID VERSION_ID CONTENT_SHA256 UNREFERENCED_SHA256 CONTENT_URL VERSION_URL UNREFERENCED_URL
```

The accepted 49,152-byte body must reach the application through the unchanged 64 KB gateway handle; 49,153 bytes
must reach the application and produce its JSON 413. The successful GET must return `application/octet-stream`,
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`. Around the valid
PUT, record server-side counts showing one ordinary `node.upsert` for thumbnail availability while `content.seq`,
file-version count and audit-row count do not change; quota use includes the distinct thumbnail blob. Separately
announce one disposable first-version upload while holding its pieces: the upload-start `node.upsert` must carry
`incoming`, use no new feed kind, and leave `content.seq` unchanged until commit. Put the sanitized results in
[test-matrix.md](test-matrix.md) §8; never record the token, file names, paths or content.

After the approved sync rollout, run the controller's WebSocket S-checks through
`wss://api.chronovortex.dev/akashic-records/sync`: an upgrade with a valid per-note pass must answer `101`, and an
upgrade without a pass must close without gaining document access. Do not put a pass in a command line, URL, log,
or this matrix. Then run the milestone 2A matrix in [test-matrix.md](test-matrix.md) §5.

**Schema 10 external verification.** Use the unchanged public routes and disposable test accounts. Confirm
authenticated `/v2/capabilities` reports revision 7 (the earlier revision-6 check belongs to schema 8).
Repeat the unauthenticated sharing and nested-route checks and the authenticated WebSocket checks above.
Execute [§14](test-matrix.md#14-no-trace-access-loss) against the approved pair. Keep an owner connected
when checking stored text immediately after Leave so a last disconnect cannot mask a missed flush. Exercise
the unavailable-socket case on an isolated matching stack without interrupting production. Record id-only
evidence with counts, status codes, audit actions and timings. Exclude names, paths, contents, emails,
tokens, passes and secrets. Leave unperformed checks pending.

## E. Plugin releases (GitHub → community directory, ADR-010)

```bash
cd /srv/dev/worktrees/akashic-records/main
scripts/release.sh 0.1.1     # clean main only: bumps manifest/versions/package, runs every check, commits, tags, pushes
# Milestone 2A controller step after the approved rollout and S-checks:
scripts/release.sh --beta 0.3.0-beta.1
# Milestone 2B controller step only after the approved attachment rollout and public piece/range/storage checks:
scripts/release.sh --beta 0.4.0-beta.1
# Milestone 2B.1 controller step only after merge, approved schema-5 rollout, and §7 public thumbnail checks:
scripts/release.sh --beta 0.4.0-beta.2
# Milestone 2B.2 controller step only after final review, merge, approved schema-6 rollout, and §8 deployment checks:
scripts/release.sh --beta 0.4.0-beta.3
# Milestone 3A controller step only after final review, merge, approved schema-7 rollout, and §9 deployment checks (device rows S1–S7 run on the beta):
scripts/release.sh --beta 0.5.0-beta.1
# Milestone 3R-1 controller step only after final review, merge, approved schema-8 roll, and §10 deployment checks (device rows R1–R10 run on the beta):
scripts/release.sh --beta 0.6.0-beta.1
# Milestone 3R-2a controller step only after final review, merge, approved schema-9 roll, and §13 deployment checks (device rows N1–N10 run on the beta):
scripts/release.sh --beta 0.7.0-beta.1
```

Beta releases use `AKASHIC_RELEASE_VERSION` while packaging, so `0.6.0-beta.1` does not change the stable
`manifest.json`, `versions.json` or plugin package version and does not create `manifest-beta.json`. Do not invoke
this command during roll preparation: it tags and pushes after running the gate. When the owner approves the beta,
let the generic workflow create the prerelease, then edit that GitHub release and paste
[`docs/release-notes/0.6.0-beta.1.md`](release-notes/0.6.0-beta.1.md) above the workflow-generated BRAT and
build-provenance paragraphs. Retain those generated paragraphs; release-specific prose does not belong in the
workflow.

The tag triggers `.github/workflows/release.yml`. It verifies the tag equals `manifest.json`'s version, runs lint
(Obsidian's rules), typecheck, tests and build, attests build provenance, and publishes the release: `main.js`,
`manifest.json`, `styles.css`, an install zip and `SHA256SUMS`. The community directory, BRAT and manual installs
all take their files from there. If a release is bad, publish a fixed higher version; never re-tag.

## F. Operations

- **Schema 10** requires the owner-approved stopped backup, paired migration proof and rollback sequence
  in Accounts (API v2) §B. Keep both previous images and the same-point data archive until verification ends.
  The generic roll below cannot substitute for that procedure.
- **Roll**: build `knowledge-api:<sha>` and `akashic-sync:<sha>` from the same worktree commit, bump `KAPI_TAG` and
  `SYNC_TAG` together in `$S/.env`, validate, then `docker compose up -d`. Startup applies pending migrations
  before serving. **Rollback** only to a pair of images compatible with the current schema, then set both tags and
  run `up -d`.
- **Revoke a legacy v1 device**: `docker compose run --rm tokens tokens list`, then `… tokens revoke <id>`.
  It is effective on the next request, with no restart. For API v2, a user signs out one device at a time (or the
  current browser session) at `/account`; an owner/admin signs the user out everywhere at `/admin/users`.
- **Rotate a v1 token**: create the replacement, update the device's secret, then revoke the old token.
- **Logs**: `docker compose logs knowledge-api sync-server` emits structured lines and never tokens, passes, the
  internal secret, note text, or note/folder names or paths. A user-visible request id maps to one Python access-log
  line. If Python commits a revocation but cannot complete its kick before the response deadline, it logs the exact
  warning `kick delivery pending` with counts only and retries in the background. In that degraded mode, if Python
  cannot reach the sync server, a revoked device can keep an already-live connection for at most one pass lifetime
  (**300 seconds**); delivery duplicates are harmless.
- **Live-edit durability boundary**: a relay acknowledgement means the update reached the relay and connected Yjs
  replicas. The relay calls Python after a 1-second debounce and at least every 3 seconds during continuous edits.
  Each device keeps its own durable Yjs state; after a relay restart, state-vector synchronization re-sends any
  update that the relay acknowledged but had not yet stored through Python. The relay intentionally has no local
  journal, so investigate repeated Python-store failures promptly even though connected devices retain the state.
  Leave flushes loaded dirty documents before changing membership. A crash before storage can still lose an
  acknowledged edit if the note was never reopened. On 503 `sync_unavailable` check both services and private
  socket permissions, confirm membership remains active and retry Leave after recovery.
- **Backup**: back up the entire `/srv/prod/data/akashic-records` directory, including `akashic.db`, `blobs/`, and
  legacy `tokens.json`, with a SQLite-consistent backup while the services are stopped or through SQLite's backup
  API, but **exclude `staging/`**: it contains disposable incomplete transfers, not committed attachment data.
  `akashic.db` contains accounts, audit data, document CRDT state, upload metadata, and version metadata; `blobs/`
  contains the content-addressed note and attachment version bodies; `tokens.json` contains legacy token hashes
  only. Keep the database and `blobs/` from the same backup point. Milestone 4 runs and records the full restore
  drill; until then, a backup is not considered restore-verified.
- **Restore incomplete uploads**: restore the database and `blobs/` from the same backup with services stopped,
  leave `staging/` empty and writable by the API container user, then start the matching API and relay images.
  Devices replay their saved upload intents. The API recreates missing or incorrectly sized staging files and
  clears their received-piece bitmaps on upload start or a piece write, so devices resend the missing pieces.
  Reservations remain counted once until completion, cancellation, or 24 hours of inactivity. Committed
  receipts remain usable without staging; do not delete upload rows manually.
- **Unexpose**: remove the gateway block and reload; delete the Cloudflare hostname.
