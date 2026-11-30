# knowledge-api contract — v1 (Phase 0)

Machine-readable: [`contracts/openapi.json`](../contracts/openapi.json) (generated, drift-tested) and
[`contracts/examples/`](../contracts/examples) (fixtures validated by both the backend and the plugin).

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/healthz` | none | Liveness. Always `{"status":"ok"}`: no version, instance or config details. |
| GET | `/v1/capabilities` | bearer | Service identity, API version, capability list, and which device token was used. |
| POST | `/v1/connection-test` | bearer | Authenticated round trip: echoes `nonce`, adds `server_time` and `request_id`. Persists nothing. |

`/docs` and `/openapi.json` are served only when `KAPI_EXPOSE_DOCS=true` (off by default).

### `GET /v1/capabilities` → 200

```json
{
  "service": {"name": "knowledge-api", "instance": "cvms02", "version": "0.1.0"},
  "api": {"version": 1, "revision": 0, "supported_versions": [1]},
  "capabilities": [{"id": "connection-test", "version": 1}],
  "auth": {"token_id": "3f9a1c0be472", "token_name": "ipad"}
}
```

`auth.token_id` is the token's public id (also used in server logs), never secret material.

### `POST /v1/connection-test`

Request (`Content-Type: application/json`): `{"nonce": "<16-128 chars of [A-Za-z0-9_-]>"}`. Unknown fields are
rejected. Response 200: `{"nonce": "...", "server_time": "2026-11-30T08:15:02.481Z", "request_id": "req_<32 hex>"}`.

## Authentication

`Authorization: Bearer kapi_<12-hex id>_<43-char secret>` — one **device token** per device, created and revoked
with the operator CLI. The server stores only SHA-256 hashes, and re-reads the token file on change, so
revocation takes effect on the next request. Authentication is evaluated **before** the request body is parsed
and before the version check: an unauthenticated caller gets 401 and nothing else, never a 422 that would reveal
the schema.

## Versioning

- **Path** `/v1` = breaking-change version. A breaking change ships as `/v2` alongside `/v1`.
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
| 401 | `auth_missing` | No `Authorization` header (`WWW-Authenticate: Bearer`) |
| 401 | `auth_invalid` | Malformed, unknown, wrong or revoked token |
| 404 | `not_found` | No such endpoint |
| 405 | `method_not_allowed` | Wrong method |
| 413 | `payload_too_large` | Body over `KAPI_MAX_BODY_BYTES` (by Content-Length or streamed) |
| 415 | `unsupported_media_type` | POST body not `application/json` |
| 422 | `validation_failed` | Body failed validation; `details: [{loc, msg}]` (no input values) |
| 500 | `internal_error` | Unhandled error (details only in server log, by `request_id`) |
| 503 | `auth_unavailable` | Token file unreadable/corrupt: fails closed |
| 503 | `request_timeout` | Handling exceeded `KAPI_REQUEST_TIMEOUT_S` |

## Limits and headers

- Body ≤ 16 KiB (`KAPI_MAX_BODY_BYTES`), request handling ≤ 10 s (`KAPI_REQUEST_TIMEOUT_S`), keep-alive 5 s,
  ≤ 64 concurrent connections per process, 16 KiB max incomplete HTTP event.
- All responses: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Request-ID`; no `Server` header. No CORS headers: Obsidian's `requestUrl` is not subject to CORS.
- Logs: one JSON line per request with `request_id, method, path (no query), status, duration_ms, token_id`.
  Headers and bodies are never logged.

## Changing the contract

1. Change `backend/src/knowledge_api/schemas.py` (and `app.py`), then the plugin's `src/client/contract.ts`.
2. Add or adjust fixtures in `contracts/examples/` (+ `invalid/`). Both suites load every file.
3. Regenerate `contracts/openapi.json` (see [contracts/README](../contracts/README.md)) and review its diff as the
   API change. Additive → bump `API_REVISION`; breaking → new `/vN` prefix and `API_VERSION`.
