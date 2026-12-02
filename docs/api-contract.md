# knowledge-api contract — v1 and v2

Machine-readable: [`contracts/openapi.json`](../contracts/openapi.json) (generated, drift-tested) and
[`contracts/examples/`](../contracts/examples) (fixtures validated by both the backend and the plugin).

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

`GET /v2/capabilities` advertises API version 2 revision 0 and the `connection-test` v1 and `accounts` v1
capabilities. Its `auth` object contains the current `user`, `device_session_id`, and `device_name`.

`GET /v2/me` returns `{"user": UserInfo, "device": DeviceInfo}`. `GET /v2/devices` returns
`{"devices": [DeviceInfo]}` where each device has `id`, `name`, `platform`, `created_at`, `last_seen_at`, and
`current`. Deleting an unknown device or a device owned by another user produces the same 404 `not_found`
envelope. `POST /v2/auth/sign-out` returns `{"signed_out":true}`; successful deletion returns
`{"revoked":true}`.

## Authentication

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
  rather than assume them; the plugin's validators are lenient by design, while the server validates requests strictly.
- **Request header** `X-Knowledge-Api-Version: <int>` (optional; the plugin always sends it). An unsupported value
  gets 400 `unsupported_api_version` with `supported_versions`.
- **Capabilities**: the client checks `api.supported_versions` and that the capabilities it needs are listed;
  either failing is reported as *incompatible version*.

## Errors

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
| 405 | `method_not_allowed` | Wrong method |
| 413 | `payload_too_large` | Body over `KAPI_MAX_BODY_BYTES` (by Content-Length or streamed) |
| 415 | `unsupported_media_type` | POST body not `application/json` |
| 422 | `validation_failed` | Body failed validation; `details: [{loc, msg}]` (no input values) |
| 429 | `rate_limited` | Too many token requests (`Retry-After` included) |
| 500 | `internal_error` | Unhandled error (details only in server log, by `request_id`) |
| 503 | `auth_unavailable` | Token file unreadable/corrupt: fails closed |
| 503 | `request_timeout` | Handling exceeded `KAPI_REQUEST_TIMEOUT_S` |

## Limits and headers

- Body ≤ 16 KiB (`KAPI_MAX_BODY_BYTES`), request handling ≤ 10 s (`KAPI_REQUEST_TIMEOUT_S`), keep-alive 5 s,
  ≤ 64 concurrent connections per process, 16 KiB max incomplete HTTP event.
- All responses: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Request-ID`; no `Server` header. No CORS headers: Obsidian's `requestUrl` is not subject to CORS.
- Logs: one JSON line per request with `request_id, method, path (no query), status, duration_ms, token_id,
  session_id`.
  Headers and bodies are never logged.

## Changing the contract

1. Change `backend/src/knowledge_api/schemas.py` (and `app.py`), then the plugin's `src/client/contract.ts`.
2. Add or adjust fixtures in `contracts/examples/` (+ `invalid/`). Both suites load every file.
3. Regenerate `contracts/openapi.json` (see [contracts/README](../contracts/README.md)) and review its diff as the
   API change. Additive → bump `API_REVISION`; breaking → new `/vN` prefix and `API_VERSION`.
