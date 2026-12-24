# knowledge-api contract — v1 and v2

Machine-readable: [`contracts/openapi.json`](../contracts/openapi.json) (generated, drift-tested) and
[`contracts/examples/`](../contracts/examples) (shared fixtures, including the sync schemas under
`examples/sync/`, consumed by both the backend and plugin parsers).

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/healthz` | none | Liveness. Always `{"status":"ok"}`: no version, instance or config details. |
| GET | `/v1/capabilities` | bearer | Service identity, API version, capability list, and which device token was used. |
| POST | `/v1/connection-test` | bearer | Authenticated round trip: echoes `nonce`, adds `server_time` and `request_id`. Persists nothing. |
| POST | `/v2/auth/token` | none | Exchange a PKCE authorization code or rotating refresh token for a device token pair. |
| POST | `/v2/auth/sign-out` | device bearer | Revoke the current device session. |
| GET | `/v2/capabilities` | device bearer | v2 service capabilities and the current user/device identity. |
| POST | `/v2/connection-test` | device bearer | The v1 round trip authenticated by an account device session. |
| GET | `/v2/me` | device bearer | Current user and device. |
| GET | `/v2/devices` | device bearer | Current user's active devices. |
| DELETE | `/v2/devices/{device_id}` | device bearer | Revoke one of the current user's devices. |
| GET | `/v2/vaults` | device bearer | List vaults visible to the current user. |
| POST | `/v2/vaults` | device bearer | Create or idempotently retrieve a vault. |
| GET | `/v2/vaults/{vault_id}/tree` | device bearer | Read the current live tree and feed sequence. |
| POST | `/v2/vaults/{vault_id}/ops` | device bearer | Apply up to 100 idempotent tree operations. |
| GET | `/v2/vaults/{vault_id}/feed` | device bearer | Read changes after a sequence cursor. |
| WS | `/v2/vaults/{vault_id}/feed/ws` | device subprotocol bearer | Notify a device when the vault feed sequence advances. |
| GET | `/v2/vaults/{vault_id}/trash` | device bearer | List trash roots. |
| POST | `/v2/vaults/{vault_id}/trash/empty` | device bearer | Permanently empty the vault trash. |
| POST | `/v2/passes` | device bearer | Issue short-lived sync passes for up to 200 notes. |
| GET | `/v2/notes/{node_id}/versions` | device bearer | List a note's text snapshots. |
| GET | `/v2/notes/{node_id}/versions/{version_id}` | device bearer | Read one snapshot's text. |
| POST | `/v2/notes/{node_id}/versions/{version_id}/restore` | device bearer | Restore one snapshot through the live sync service. |
| GET | `/v2/storage` | device bearer | Read storage usage, quota, and file-transfer limits. |
| POST | `/v2/vaults/{vault_id}/uploads` | device bearer | Start or resume an attachment upload. |
| PUT | `/v2/uploads/{upload_id}/pieces/{index}` | device bearer | Upload one raw 4 MiB piece with its SHA-256. |
| DELETE | `/v2/upload-intents/{intent_id}` | device bearer | Cancel an intent without starting an upload; retain a tombstone for unknown intents. |
| POST | `/v2/uploads/{upload_id}/commit` | device bearer | Verify and commit an immutable file version. |
| DELETE | `/v2/uploads/{upload_id}` | device bearer | Cancel an unfinished upload; idempotent 204 with no body. |
| GET | `/v2/files/{node_id}/content?version_id={version_id}` | device bearer | Download a small file or one bounded range. |
| GET | `/v2/files/{node_id}/versions` | device bearer | List an attachment's immutable versions. |
| POST | `/v2/files/{node_id}/versions/{version_id}/restore` | device bearer | Restore an attachment version. |

`/docs` and `/openapi.json` are served only when `KAPI_EXPOSE_DOCS=true` (off by default).

### `GET /v1/capabilities` → 200

```json
{
  "service": {"name": "knowledge-api", "instance": "cvms02", "version": "0.1.0"},
  "api": {"version": 1, "revision": 0, "supported_versions": [1, 2]},
  "capabilities": [{"id": "connection-test", "version": 1}],
  "auth": {"token_id": "3f9a1c0be472", "token_name": "ipad"}
}
```

`auth.token_id` is the token's public id (also used in server logs), never secret material.

### `POST /v1/connection-test`

Request (`Content-Type: application/json`): `{"nonce": "<16-128 chars of [A-Za-z0-9_-]>"}`. Unknown fields are
rejected. Response 200: `{"nonce": "...", "server_time": "2026-11-30T08:15:02.481Z", "request_id": "req_<32 hex>"}`.

## API v2 accounts

All v2 JSON request bodies require `Content-Type: application/json`. Authentication runs before the version
check and before body parsing. Account access tokens expire after 900 seconds; refresh tokens rotate on every
successful use.

### `POST /v2/auth/token`

Authorization-code grant:

```json
{"grant_type":"authorization_code","code":"ABCDE-FGHIJ","code_verifier":"<PKCE verifier>","device_name":"Laptop","platform":"linux"}
```

Refresh grant: `{"grant_type":"refresh_token","refresh_token":"krt_..."}`. A successful response is a
`TokenResponse` containing `access_token`, `refresh_token`, `expires_in`, `device_session_id`, and
`user: {id, email, display_name, role}`. `email` may be `null`. A retry of the same old refresh token within
30 seconds, before its replacement is used, returns the same replacement pair. Other reuse revokes the device.
The endpoint permits 10 attempts per 60 seconds per configured client-address key and answers 429 with an
integer `Retry-After` when exceeded.

### Account and device responses

`GET /v2/capabilities` advertises API version 2 revision 7 and the `connection-test` v1 and `accounts` v1
capabilities. Its `auth` object contains the current `user`, `device_session_id`, and `device_name`. When all sync
settings are configured it also advertises `{"id":"sync","version":1}` and
`"sync":{"url":"wss://..."}`; both are absent when sync is disabled.

`GET /v2/me` returns `{"user": UserInfo, "device": DeviceInfo}`. `GET /v2/devices` returns
`{"devices": [DeviceInfo]}` where each device has `id`, `name`, `platform`, `created_at`, `last_seen_at`, and
`current`. Deleting an unknown device or a device owned by another user produces the same 404 `not_found`
envelope. `POST /v2/auth/sign-out` returns `{"signed_out":true}`; successful deletion returns
`{"revoked":true}`.

## API v2 notes sync

All sync routes use the same device-session and API-version checks as the account routes. When sync is not fully
configured, every route returns 404 `sync_disabled`. A vault or note belonging to another user is concealed with
the same 404 `not_found` envelope as an unknown id.

`GET /v2/vaults` returns owned vaults as `{"vaults":[{"id","name","role","owner_name"}]}`.
`GET /v2/vaults?include=shared` also includes active shared vaults; the owner's display name is included on
both owned and shared vaults. `POST /v2/vaults` accepts `{"id","name"}`
and returns `201 {"vault":...}` on creation or 200 with the original vault on an idempotent repeat. Tree snapshots
contain `seq` and live nodes (`id`, `parent_id`, `name`, `kind`, `revision`, `text_sha256`). Operations accept
`{"ops":[...]}` and return one stored `OpResult` per operation. The catch-up feed accepts non-negative `after`
(default 0) and `limit` from 1 through 500 (default 500), returning `events`, `last_seq`, and `reset`.
Create operations require explicit `parent_id` (use `null` for the root), `name`, and `kind`; rename, move, and
delete operations require `expected_revision`. Missing operation-specific fields fail the whole request with
422 `validation_failed` before any operation runs.

The change-feed WebSocket client offers subprotocols `akashic.feed.v1` and
`akashic.bearer.<access token>`; the server selects only `akashic.feed.v1`. If the public protocol was not offered,
the server accepts without a subprotocol and closes `4401`. Missing or invalid authentication, access-token expiry,
revoked sessions, disabled sync, and foreign or unknown vaults are likewise accepted and then closed `4401`.
The server sends `{"type":"seq","seq":n}` on open and when the durable feed advances, plus `{"type":"ping"}`
every 25 seconds. Client messages are ignored, and feed event bodies remain on the HTTP catch-up endpoint.

A device session may hold at most four feed sockets. Admitting a fifth closes that session's oldest feed socket
with `4409`. A process admits at most 1024 feed sockets; an otherwise authenticated connection beyond that cap is
accepted and closed with `1013`, so clients should retry with backoff. An unexpected server failure after acceptance
closes `1011`.

Trash listing returns roots with their original parent, deletion time, and purge time. Emptying trash requires an
empty JSON object and returns `{"purged":n}`. Pass issuance accepts `{"node_ids":[...]}` and silently omits ids
that are absent, foreign, deleted, or not notes; each returned pass includes `node_id`, `pass`, `mode`, and
`expires_in`. The relay accepts only the exact signed claim set (`iss`, `aud`, `sub`, `sid`, `doc`, `mode`, `iat`,
`exp`, `jti`), rejects extra or ill-typed claims and future `iat` values (no future-clock allowance), and asks
Python to recompute the live session, user, note, and mode policy on every authentication and renewal.

Version listing returns `id`, `created_at`, `reason`, UTF-8 `size`, and nullable `author_display_name`; version
text is returned as `{"text":"..."}`. Restore requires `{}`. Python first asks the relay to flush and durably
stores a forced `before-restore` snapshot of the returned live text. It then replaces the live text. On success,
one database transaction records an additional forced `before-restore` snapshot if edits arrived after the flush,
the forced `restored` snapshot, and `version.restored`. A flush failure returns 503 `sync_unavailable` before any
snapshot; a replacement failure returns 503 while retaining the already committed recovery snapshot.

Per device session, passes are limited to 600/minute, tree-operation batches to 120/minute, and restores to
30/minute. A rejected request returns 429 `rate_limited` with `Retry-After: 60`.

## API v2 whole-vault sharing (revision 5)

All sharing routes require one device-session guard, API-version validation, and sync enabled. Access checks
use the vault policy; inaccessible objects and unknown ids return the same 404 `not_found` envelope.
The owner may grant `viewer`, `editor`, or `manager`, change any non-owner's role, or remove any non-owner.
A non-owner may invite others to an item, add companions to it, or change another person's role on it only
while holding a **direct** `manager` grant on that exact item (an accepted standalone invitation to it, or the
lead of an accepted group); a role that comes from companion coverage never confers these rights, and such a
request returns 404 `not_found`. Removing a non-owner needs only effective manager access. Nobody can change
or remove the owner, and the owner cannot leave.

| Route | Request | Success response |
|---|---|---|
| `GET /v2/vaults/{vault_id}/people` | — | 200 `PeopleView` |
| `POST /v2/vaults/{vault_id}/invitations` | `{"email","role"}` | 202 `{}` |
| `DELETE /v2/vaults/{vault_id}/invitations/{invitation_id}` | — | 204, empty body |
| `PUT /v2/vaults/{vault_id}/people/{user_id}` | `{"role"}` | 200 `Person` |
| `DELETE /v2/vaults/{vault_id}/people/{user_id}` | — | 204, empty body |
| `POST /v2/vaults/{vault_id}/leave` | — | 204, empty body |
| `GET /v2/invitations` | — | 200 `{"invitations":[Invitation]}` |
| `POST /v2/invitations/{id}/accept` | — | 200 `{"vault":VaultInfo}` |
| `POST /v2/invitations/{id}/decline` | — | 204, empty body |

`Person` contains `user_id`, `display_name`, `role`, and nullable `email`. `PeopleView` contains `people`
(the owner and active shares of active accounts) and nullable `invitations`. Only owners and managers see
emails and waiting/declined invitations; other readers receive null email fields and null invitations.
Each sharer's invitation contains `id`, normalized `email`, `role`, `status`, and `created_at`.
Each recipient's `Invitation` contains `id`, `vault_id`, `vault_name`, `from_name`, `role`, and `created_at`.

Invitations match only the account's normalized primary `users.email`, never a secondary identity email.
They wait for an unknown or pending account to become active, expire after 30 days, and do not bypass
account approval. Only the matching active account can list, accept, or decline an unexpired waiting
invitation. A sharer can withdraw waiting invitations and invite again after decline. Repeated invitations
and invitations to someone who already has access leave the existing grant in place. An invitation with
companions can still record another source of coverage for an already-held file.

Invitation requests run the same queries and return exactly status 202 and body `{}` for unknown, pending,
suspended, active, and already-shared recipients. Authorized invite requests are audited uniformly, including
no-ops, using only the vault id and requested role. Other share changes and their audit events commit together;
effective access changes queue `user_root` kicks in that transaction (formerly `user_vault`). Waiting-invitation
withdrawal queues no kick. Periodic maintenance expires unanswered invitations and audits each expiry.

The invitation limit is **20 per account per 3600 seconds**, shared by all device sessions; rejection is
429 `rate_limited` with `Retry-After: 3600`. Existing address-based limits remain unchanged.
The additive `VaultInfo.owner_name` field is also returned on vault creation, repeated creation, and acceptance.
Existing clients ignore unknown response fields and continue to receive owned vaults by default.

### Nested roots, removal and Leave

The schema-10 roll keeps **public API revision 7** and the existing request and response shapes.
`POST /v2/vaults/{vault_id}/leave` takes no body and returns 204, empty body. A direct membership can end
while an inherited role remains. With inherited access alone, removal or Leave here returns 409 `role_inherited`.
The parent grant must be managed at its source.

Each `Person` in `GET /v2/vaults/{vault_id}/people` also carries the additive `inherited_role`: the role that
person holds from folders above (`manager`, `editor` or `viewer`), or `null` when they hold none or are the
owner. It is returned only to owners and managers, like `email`; other readers get `null`. `inherited` stays
true exactly when `role` equals `inherited_role`. Ending a direct raise above `inherited_role` uses
`DELETE /v2/vaults/{vault_id}/people/{user_id}`; the person keeps `inherited_role`, and files the raise shared from
outside the folder above move onto that folder's share (at most its role), so they end with it. Feed `root.updated` events
also reach every other member of a root whose people changed, and of each root nested below it (beta.5).

Removal and Leave also end the recipient's unsupported direct companion memberships in the same transaction.
Companion grants that existed before the schema-10 upgrade keep their earlier semantics: ending the note's
membership leaves them in place until they are removed explicitly. Grants made after the upgrade follow the
rules below. The upgrade withdraws waiting invitations whose items overlap any earlier share of the same
recipient; those invitations can be sent again.
For the same invitation group, `companion_coverage` connects the effective lead and companion **share ids**.
The invitation group id alone never authorizes removal. A separately accepted share survives, as does a companion
reachable from another active visible source. A cycle alone supplies no access. An inherited role remains effective
through its folder only. Each changed share gets one audit. Account events and kicks reflect effective access,
with publication after commit. The existing `lead_root_id` can identify a supporting lead on a transitive path.

Before ending membership, Leave asks the relay over the authenticated private socket to store loaded dirty
documents across the affected roots, their descendants and ending companions. Cold notes stay closed.
Within one three-second budget it checks all notes together after any batches and revalidates the ending shares,
root and note ids in the write transaction. A failed flush, unavailable socket, timeout or scope mismatch
fails the Leave with the existing 503 `sync_unavailable` error envelope. No Leave membership, audit or kick
commits on that failure. The private flush adds no public route or per-edit durable receipt.

A relay acknowledgement is the normal synced boundary. If the relay crashes after acknowledging an edit
and before persistence, Leave cannot recover it from a note that was never reopened. The initiating device
waits for uploads or explicit discard consent through the last readiness check before HTTP dispatch.
Leave applies to the whole account. Other offline devices discard outstanding work when they confirm loss.
Deleting a shared top yourself may already have sent a copy to your configured trash. The plugin leaves it alone.
See [ADR-020](decisions.md#adr-020).

## API v2 attachment sync

All attachment routes use the notes-sync device-session, API-version, and sync-enabled checks. Unknown,
foreign, wrong-kind, deleted, or unauthorized resources are concealed as the same 404 `not_found`. File bytes,
names, paths, and bearer material are never logged.

`GET /v2/storage` returns `used_bytes`, `quota_bytes`, `max_file_bytes`, `piece_bytes`, and
`mobile_download_bytes`. Starting an upload accepts required `intent_id` (32 lowercase hex, generated by the
client and persisted before its first request), `node_id`, the whole-file `sha256`, `size`, and nullable
`base_version_id`. Its response is either `open`, with an `upload_id` and missing zero-based piece indexes, or
`committed`, with the same `CommitResponse` returned by the commit route. A repeated commit returns its stored
result. Replaying `(device session, intent_id)` returns the original upload or receipt, including an immediately
committed start, even after another device replaces the current version. Reusing an intent with different
node/hash/size/base fields returns `upload_mismatch`. A deliberate new edit, including a return to old bytes,
uses a new intent. Committed receipts expire 30 days after commitment; open uploads expire after 24 hours of
inactivity. At most eight uploads may be open for one user.

Cancellation is bound to the initiating session and serialized with piece writes and commits. It releases staging,
reservation, and the open-upload slot. A missing upload or committed receipt returns 204 without changing file
history; another session's upload returns 404. Cancellation shares the commit rate limit (120/minute).
`DELETE /v2/upload-intents/{intent_id}` is the safe cleanup operation when a start response is missing. It uses
only the caller's session and a 32 lowercase hex intent, returns 204 for repeated cancellation, and never creates
a version. An open upload is discarded under its upload lock; a committed receipt is unchanged. An unknown or
unfinished intent gets a tombstone in the same transaction as cleanup. Late starts return 409 `upload_mismatch`
(the immutable-field/content mismatch remains 422), so clients must choose a new intent. Tombstones last 30 days
from cancellation, independent of node deletion; repeated cancellation does not extend that lifetime. Another
session's matching intent is unaffected. This bodyless route has one device-session guard, the shared commit
limiter (120/minute), and the standard 16 KiB body limit and 10 s timeout.

File nodes carry `content: {version_id, sha256, size, seq}` or null. Each new file version or restore receives the
next per-node `seq`, independently of tree revision. Receipt content keeps its original sequence. Clients must
retain a newer observed sequence when an older HTTP acknowledgement arrives, then reconcile local bytes with
the newer version. `seq` is required in every non-null file descriptor; 2A nodes without content remain accepted.

Usage is recomputed within text snapshot, restore, and retention transactions. Ordinary per-write Yjs state
stores do not recompute usage; displayed usage can lag note-state growth by up to one maintenance interval.
Upload and thumbnail admission always recompute usage before checking quota, and the storage endpoint also
refreshes it. Thumbnail blobs are de-duplicated with file-version blobs and with other thumbnails for quota
accounting.

Pieces use `Content-Type: application/octet-stream` and a required `X-Piece-Sha256` lowercase-hex header. The
piece body is raw bytes. A client that disconnects while sending a piece is logged quietly and is not reported as
a server error. Thumbnail PUT bodies are also raw bytes; other attachment request bodies are JSON, and commit and
restore require `{}`.
Commit responses contain the updated file node, `version_id`, and an optional replaced version/device. Version
history entries contain `id`, `created_at`, `reason`, `size`, `sha256`, and nullable device and author names.

Content requests require `version_id`. A file no larger than 4,194,304 bytes may be returned whole with 200.
Larger files require a single explicit `Range: bytes=a-b` of at most 4,194,304 bytes and return 206 with
`Content-Range`; malformed, missing, overlong, or unsatisfiable ranges return 416. Every successful content
response uses `Content-Type: application/octet-stream`, `Content-Disposition: attachment`,
`X-Content-Type-Options: nosniff`, and `Cache-Control: no-store` (plus `Content-Range` for 206).

`PUT /v2/files/{node_id}/versions/{version_id}/thumbnail` accepts at most 49,152 raw bytes with
`Content-Type: image/jpeg` or `image/webp`. JPEG bytes must start `FF D8 FF`; WebP bytes must start `RIFF` and
contain `WEBP` at bytes 8–11. Other types or magic bytes return 422 `validation_failed`. The first thumbnail for a
version wins; later PUTs are 200 no-ops. `GET` on the same path returns the opaque bytes with the four safe
download headers above, or 404 when absent. Thumbnail writes require WRITE, reads require READ, and neither changes
the node, advances `content.seq`, emits a feed event, nor creates an audit event. Deleting the version deletes its
thumbnail reference; blob garbage collection retains thumbnail-only blobs until then.

Per device session per minute, upload starts and commits are limited to 120, pieces and content ranges to 600,
thumbnail PUTs to 120, thumbnail GETs to 600, restores to 30, and storage reads to 60. File versions have no
additional route-specific limit. A quota refusal returns `quota_exceeded` with `used_bytes`, `quota_bytes`, and
`owner` (`"you"` for the requester; otherwise the vault owner's display name).

## HTTP authentication

`Authorization: Bearer kapi_<12-hex id>_<43-char secret>` — one **device token** per device, created and revoked
with the operator CLI. The server stores only SHA-256 hashes, and re-reads the token file on change, so
revocation takes effect on the next request. Authentication is evaluated **before** the request body is parsed
and before the version check: an unauthenticated caller gets 401 and nothing else, never a 422 that would reveal
the schema.

API v2 uses `Authorization: Bearer kat_<16-hex id>_<43-char secret>`. An unknown, malformed, or expired access
token returns `auth_invalid`; a token belonging to a revoked session or non-active user returns
`session_revoked`.

## Versioning

- **Path** `/v1` = breaking-change version. A breaking change ships as `/v2` alongside `/v1`.
- **Path** `/v2` adds account device sessions and is served alongside v1. The server reports supported versions
  `[1, 2]`.
- **`api.revision`** = changes within v1 that don't break the endpoints listed here: new optional fields,
  capabilities added or withdrawn. Revision 1 added `plugin-updates`, and revision 2 withdrew it (plugin delivery moved
  to the Obsidian community directory, ADR-010). Clients **must ignore unknown fields** and check capabilities
  rather than assume them. Revision 3 added personal notes sync; revision 4 added attachment sync;
  revision 5 added whole-vault sharing routes and `VaultInfo.owner_name`. Revision 6 added roots and placements.
  Revision 7 added nested roots, splits and companions. Schema 10 leaves client revision floors unchanged. The plugin's
  validators are lenient by design, while the server validates requests strictly.
- **Request header** `X-Knowledge-Api-Version: <int>` (optional; the plugin always sends it). An unsupported value
  gets 400 `unsupported_api_version` with `supported_versions`.
- **Capabilities**: the client checks `api.supported_versions` and that the capabilities it needs are listed;
  either failing is reported as *incompatible version*.

## HTTP errors

Every non-2xx response: `{"error": {"code", "message", "request_id", ...}}` with `X-Request-ID` matching
`request_id`. Messages are safe to display; input values and credentials are never echoed.

| HTTP | `code` | Meaning |
|---|---|---|
| 400 | `unsupported_api_version` | Client API version not supported (`supported_versions` included) |
| 400 | `bad_request` | Malformed request (e.g. invalid Content-Length) |
| 400 | `invalid_grant` | Authorization code or refresh token is invalid or expired |
| 401 | `auth_missing` | No `Authorization` header (`WWW-Authenticate: Bearer`) |
| 401 | `auth_invalid` | Malformed, unknown, wrong or revoked token |
| 401 | `session_revoked` | Account device session was revoked or its user is no longer active |
| 404 | `not_found` | No such endpoint |
| 404 | `sync_disabled` | Sync is not configured on this server |
| 405 | `method_not_allowed` | Wrong method |
| 413 | `payload_too_large` | Body over `KAPI_MAX_BODY_BYTES` (by Content-Length or streamed) |
| 413 | `file_too_large` | Attachment exceeds `KAPI_MAX_FILE_BYTES` (`max_file_bytes` included) |
| 415 | `unsupported_media_type` | POST body not `application/json` |
| 422 | `validation_failed` | Body failed validation; `details: [{loc, msg}]` (no input values) |
| 422 | `too_many_ids` | A sync batch exceeds its operation or node-id limit |
| 422 | `piece_mismatch` | Piece bounds, size, hash, or upload state does not match |
| 422 | `upload_mismatch` | Complete staged bytes or immutable intent fields do not match the declaration |
| 409 | `upload_mismatch` | The session's upload intent was cancelled; retry a deliberate edit with a new intent |
| 409 | `quota_exceeded` | Owner storage is full (`used_bytes`, `quota_bytes`, and `owner` included) |
| 409 | `too_many_uploads` | The user already has eight open uploads |
| 409 | `role_inherited` | Access from a folder above cannot be lowered or removed here |
| 416 | `range_not_satisfiable` | File range is missing, malformed, over one piece, or outside the version |
| 429 | `rate_limited` | Too many requests for the endpoint (`Retry-After` included) |
| 500 | `internal_error` | Unhandled error (details only in server log, by `request_id`) |
| 503 | `auth_unavailable` | Token file unreadable/corrupt: fails closed |
| 503 | `request_timeout` | Handling exceeded `KAPI_REQUEST_TIMEOUT_S` |
| 503 | `sync_unavailable` | The live sync service could not complete a restore or Leave safely |

## Limits and headers

- Body ≤ 16 KiB (`KAPI_MAX_BODY_BYTES`), except `/v2/passes` and `/v2/vaults/{vault_id}/ops` at 64 KiB and
  `/v2/uploads/{upload_id}/pieces/{index}` at 4,259,840 bytes. Request handling ≤ 10 s
  (`KAPI_REQUEST_TIMEOUT_S`), except piece, commit, and file-content requests at 60 s
  (`KAPI_FILE_REQUEST_TIMEOUT_S`); keep-alive 5 s,
  ≤ 256 concurrent connections per process by default (`KAPI_MAX_CONNECTIONS`, configurable from 64 to 4096),
  16 KiB max incomplete HTTP event.
- All responses: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Request-ID`; no `Server` header. No CORS headers: Obsidian's `requestUrl` is not subject to CORS.
- Logs: one JSON line per request with `request_id, method, path (no query), status, duration_ms, token_id,
  session_id`.
  Headers and bodies are never logged.

## Changing the contract

1. Change `backend/src/knowledge_api/schemas.py` and the relevant routes, then the plugin's
   `src/client/contract.ts` or `src/sync/contract.ts`, API methods, and persisted transfer fields.
2. Add or adjust fixtures in `contracts/examples/` (+ `invalid/`, including `sync/invalid/`). Both suites load
   every file. Cover required fields, replay semantics, and any new route's guard and rate limit.
3. Regenerate `contracts/openapi.json` (see [contracts/README](../contracts/README.md)) and review its diff as the
   API change. Additive → bump `API_REVISION`; breaking → new `/vN` prefix and `API_VERSION`.
   The unreleased 2B attachment contract remains revision 4: its required upload intent and content sequence
   are finalized in place along with migration 0004. Released 2A routes and feed kinds remain compatible.
   Milestone 3A sharing is additive revision 5; shared listings require explicit `include=shared`.
4. Run backend tests, plugin check, and the live e2e contract suite after both sides agree.
