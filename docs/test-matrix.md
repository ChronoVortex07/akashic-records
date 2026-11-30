# Test matrix — Phase 0

Legend: ✅ passed (evidence recorded) · ❌ failed · ⏳ not yet run · — not applicable. A device test is marked ✅ only
after someone has performed it on that device. Never record tokens in this file or in screenshots.

## 1. Automated (run on cvms02, in containers)

| Suite | Command | Covers | Last result |
|---|---|---|---|
| Backend unit/API | `scripts/test-backend.sh` | auth ok / missing / malformed / unknown / wrong secret / revoked (no restart) / corrupt store fails closed; version header; schema + validation without input echo; 401-before-422; 413 (declared + streamed); 415; 404/405; request timeout 503; safe 500; docs off; access log fields with no secrets; token CLI; config validation; shared fixtures (strict); OpenAPI drift | ✅ 100 passed (2026-11-30, incl. release store: selection, verbatim bytes, allowlist, traversal, symlink, yank, auth) |
| Plugin unit | `scripts/plugin.sh check` | URL rules; settings never persist a token; state machine for all 8 states; 401→auth_failed; version/capability incompatibility; additive revision accepted; network error → offline → recovery; timeout + late-response ignored; invalid/foreign/proxy responses; nonce mismatch; token redaction on every displayed path; dedupe; cancel; reconfigure mid-check; dispose/unload; `requestUrl` adapter; shared fixtures | ✅ 102 passed (2026-11-30, incl. updater: signature/tamper/wrong key, hash/size, manifest mismatch, write order + read-back, rollback, on-disk, 520) |
| Typecheck | (in `check`) | `tsc` against obsidian **1.11.4** typings (= minAppVersion) | ✅ |
| Build + packaging | (in `check`) | esbuild `platform: browser` (Node builtins fail the build); manifest/versions/package consistency; `isDesktopOnly: false`; bundle requires only `obsidian`; no inline source map | ✅ |
| Live contract | `scripts/e2e.sh` | Real `ConnectionService` vs the real image (read-only, cap-drop ALL, non-root): connected / revoked / forged / no token / raw 401 envelopes / unsupported version / unreachable → offline → recovery; server log scanned for token material; **signed release channel**: Node-signed release verified by WebCrypto, yanked build skipped, installed bytes identical, real key rejects a foreign-key release | ✅ 10 passed (2026-11-30) |
| Compose safety | `validate-compose.sh` (`--prod` for cvms02) | loopback-only binds, no build/latest/source mounts in prod | ✅ |

Mutation checks (2026-11-30). Each control was broken in a scratch copy and the intended test failed: revocation
ignored, streamed body limit disabled, version check moved before auth, token redaction removed, bundle requiring
`fs`, `isDesktopOnly: true`, a Node import in plugin source; updater: signature ignored, download hash unchecked, marker written first, write read-back skipped. The redaction mutation exposed a test that could not
fail; it was strengthened.

**What the automated tests do not prove**: `requestUrl` behaviour on real devices, real TLS, Cloudflare in the
path, SecretStorage persistence and isolation, or touch UI. Those are covered below.

## 2. Remote service (after exposure, runbook §D)

| # | Check | Result |
|---|---|---|
| S1 | `https://knowledge-api.chronovortex.dev/healthz` → 200 `{"status":"ok"}`, valid certificate | ✅ 2026-11-30: 200 `{"status":"ok"}`, cert CN=chronovortex.dev (Google Trust Services WE1), from cvms02 via Cloudflare NRT |
| S2 | `/v1/capabilities` without a token → 401 `auth_missing` envelope (not a Cloudflare page) | ✅ 2026-11-30: 401 `auth_missing` envelope; no bot challenge for curl, Obsidian-like or empty UA |
| S3 | With a device token → 200, correct `token_name` | ✅ 2026-11-30: capabilities + round trip 200, `token_name` correct; revoked → 401 immediately |
| S4 | From a network outside the server's LAN (e.g. phone hotspot) | ⏳ (devices) |
| S6 | **Tunnel reliability** — 2026-11-30 from cvms02: ~1 in 10 requests took 5–16 s or got Cloudflare **520**, on every hostname (hearmeout too), never reaching the gateway; app time 1–2 ms. Watch for it on devices; candidate fix is cloudflared `--protocol http2` (shared ingress change, needs approval) | ⚠️ observed |
| S5 | Server log shows the request by `request_id` with no token material | ✅ 2026-11-30: request id matched one access-log line; 0 lines with token material |

## 3. Physical devices (owner-run)

Order agreed 2026-11-30: Windows → **Android phone first** → iPad → iPhone. One build serves all four: `isDesktopOnly: false`, and the build fails on any Node or Electron import.

| # | Step → expected | Windows desktop | Android phone | iPadOS | iPhone (iOS) |
|---|---|---|---|---|---|
| D1 | Install + enable plugin → enabled without errors (desktop: Ctrl+Shift+I console clean) | ⏳ | ⏳ | ⏳ | ⏳ |
| D2 | Enter `http://knowledge-api.chronovortex.dev` → inline "Use https://" error; enter the https URL → error clears | ⏳ | ⏳ | ⏳ | ⏳ |
| D3 | Create the secret, paste the device token → token not displayed after saving; `data.json` contains only `tokenSecretName` | ⏳ | ⏳ | ⏳ | ⏳ |
| D4 | Test connection → **Connected**; shows instance `cvms02`, API `1.0`, this device's token name, latency, last success | ⏳ | ⏳ | ⏳ | ⏳ |
| D5 | Same, on a network outside the server's LAN (cellular / other Wi-Fi) | ⏳ | ⏳ | ⏳ | ⏳ |
| D6 | Airplane mode → Test → **Offline** within the timeout, actionable hint; notes still open and edit normally | ⏳ | ⏳ | ⏳ | ⏳ |
| D7 | Network back → Test → **Connected** (recovery without restarting Obsidian) | ⏳ | ⏳ | ⏳ | ⏳ |
| D8 | Put a wrong value in the secret → **Authentication failed** + token hint | ⏳ | ⏳ | ⏳ | ⏳ |
| D9 | Operator revokes this device's token → next Test → **Authentication failed**; other devices still connect | ⏳ | ⏳ | ⏳ | ⏳ |
| D10 | URL with a typo'd host → **Offline** ("Could not reach the service: …") | ⏳ | ⏳ | ⏳ | ⏳ |
| D11 | Timeout 2 s + URL `https://10.255.255.1` → **Offline** "No response within 2 s"; Cancel during a check → "Check cancelled" | ⏳ | ⏳ | ⏳ | ⏳ |
| D12 | Disable the plugin while a check is running, re-enable → no errors; status view reopens | ⏳ | ⏳ | ⏳ | ⏳ |
| D13 | Restart Obsidian → settings kept, token still in secret storage; the only automatic request is one `GET /v1/plugins` (update check), none with the startup toggle off | ⏳ | ⏳ | ⏳ | ⏳ |
| D14 | After vault sync, another device sees the URL and secret *name* but **not** the token value | ⏳ | ⏳ | ⏳ | ⏳ |
| D15 | Status view usable on touch: buttons tappable, text wraps, nothing clipped in portrait | — | ⏳ | ⏳ | ⏳ |

| U1 | First install from a release folder → status view shows *Plugin build 0.1.0-bN (sha)* | ⏳ | ⏳ | ⏳ | ⏳ |
| U2 | Operator publishes a new release → restart Obsidian → notice *…-bN+1 is available* → **Install** → plugin reloads by itself, status shows the new build | ⏳ | ⏳ | ⏳ | ⏳ |
| U3 | Auto-install toggle on (this device only) → next release installs without a notice; another device still gets a notice | ⏳ | ⏳ | ⏳ | ⏳ |
| U4 | Operator yanks the current release → next check offers the previous one labelled *rollback* | ⏳ | ⏳ | ⏳ | ⏳ |
| U5 | Airplane mode at startup → no error notice; manual *Check for plugin updates* reports it can't reach the server | ⏳ | ⏳ | ⏳ | ⏳ |
| U6 | With vault sync of `.obsidian/plugins`: device B after A updated → notice says **Reload**, no download | ⏳ | ⏳ | ⏳ | ⏳ |

Record each result as `✅ YYYY-MM-DD, Obsidian x.y.z, OS version` or `❌` + the request id and what was shown.
