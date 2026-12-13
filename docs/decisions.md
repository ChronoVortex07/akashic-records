# Architecture decisions

Short records; newest last. Status: **accepted** unless noted.

## ADR-001 — New repository, pnpm monorepo, FastAPI backend (2026-11-30)

No existing akashic-records code or Obsidian repository was on the server, so the brief's preferred stack applies
unchanged: TypeScript Obsidian plugins in a pnpm workspace (`plugins/*`) and a Python FastAPI service (`backend/`).
The canonical repo is `/srv/git/repositories/akashic-records.git` (local only, with no GitHub remote yet), following the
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

This follows the established pattern (hear-me-out, tcg): stack in `/srv/prod/stacks/akashic-records`, image tagged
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

## ADR-009 — Self-hosted, signed update channel inside Core (2026-11-30) — SUPERSEDED by ADR-010

*Built, deployed and then removed the same day. The record is kept for the reasoning; the code is in git history
(`d63969b`).*

Owner ruling: plugin builds reach devices through the suite's own service, as a startup check plus
a notice with an Install button, with a per-device toggle for silent auto-install. *Rejected:* BRAT + GitHub Releases
(needs a third-party plugin, plus a GitHub token on every device for the private repo) and the community directory (public
repo, final names, manual review, no test builds).

- **Trust model.** `scripts/release.sh` signs `release.json` (seq, commit, SHA-256 and size of every file) with
  an ECDSA P-256 key at `/srv/infra/akashic-records/release-signing.key` (0600, outside the repo and outside every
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

## ADR-010 — Akashic Records: public, MIT, distributed through the community directory (2026-11-30)

Owner ruling: rename the project to **Akashic Records** (plugin id `akashic-records`, which is free in the
directory registry), license it MIT, make the repository public, and distribute through Obsidian's community
directory. Rationale: the directory gives install *and* update on every platform, including iPad/iPhone, where
`.obsidian` can't be reached by hand.

- **The self-update channel (ADR-009) is removed entirely**: plugin updater, `/v1/plugins` endpoints (API revision
  2 withdraws the `plugin-updates` capability), signing tools. The directory policy says plugins must not
  "install or update themselves", and the directory reviews the **source**, so compiling the channel out of one
  build flavour isn't enough. Before the listing is live, BRAT installs and updates from the same GitHub
  releases on every platform.
- **Release metadata at the repository root.** `manifest.json` and `versions.json` moved from `plugins/core/` to
  the root (the directory reads them there) and are the single source of truth. The packaging gate copies them
  into the release and enforces the directory's description rules.
- **Releases are built by GitHub Actions** from an `x.y.z` tag (`scripts/release.sh` bumps, checks, tags and
  pushes), with a build-provenance attestation, so the published build is traceable to committed source, as the
  directory's "build matches what's committed" scan expects.
- **Lint with Obsidian's own rules** (`eslint-plugin-obsidianmd`, run from the root so it also checks the root
  manifest, LICENSE and package.json). This forced **TypeScript 6.0.3** instead of 7: TypeScript 7's native
  compiler has no JavaScript API, so typescript-eslint can't use it.
- **Settings tab: one set of row builders, two rendering paths** (0.1.1, from the directory scan's only
  warning). Obsidian 1.13+ renders the tab from `getSettingDefinitions()` and indexes it for settings search;
  1.11.4–1.12 call `display()`. Each row is a "render" definition (name, description, `render(setting)`
  returning a cleanup), and `display()` replays the same rows, so both versions run the same code. The
  lifecycle was read from the Obsidian 1.15.1 app itself: name and description are set before `render`, the
  definitions are taken once at `addSettingTab()`, and each row's cleanup runs before the tab hides. Typings
  stay pinned to the 1.11.4 floor; a one-off compile against the 1.14.4 typings showed the rows are assignable
  to `SettingDefinitionItem[]`.
- **Kept as is:** the service name `knowledge-api`, its hostname and the `KAPI_*` settings (internal names, not
  branding), and the single-plugin layout under `plugins/core/`. Later modules (capture, agent, recall) must
  either live inside this one plugin or get their own repositories, because the directory takes one manifest
  per repository root. That decision belongs to Phase 1.

## ADR-011 — The server is the sync: accounts, live sync and sharing (2026-12-01)

Owner rulings in the Phase 1 design conversation, recorded in full in
[the design](superpowers/specs/2026-12-01-accounts-live-sync-sharing-design.md):

- **The server becomes the vault sync**, live like Google Docs. This overrides the brief's "do not build a
  general-purpose vault synchronization engine; integrate with the existing sync".
- **User accounts replace device tokens**: sign-in with Google, operator-configured OIDC providers or email codes;
  open, approval or invite-only joining; roles; per-account storage limits; a `plan` field as a hook only.
  Monetisation is not a focus; access control and application security are.
- **Sharing** of vaults, folders and single files as viewer, editor or manager.
- **Approach B**: the Python service stays the system of record and the only place permissions are decided; a
  proven Yjs live-editing server (Hocuspocus or y-sweet, chosen after the reuse review) relays edits using
  short-lived per-note passes and drops connections on revocation.
- **One plugin** (`akashic-records`) with modules that can be turned off, since the directory takes one plugin per
  repository (closes Q9).
- The server can read notes (no end-to-end encryption); audience is the owner and a few friends, but the server
  must work for other operators.

## ADR-012 — Beta channel = GitHub pre-releases for BRAT (2026-12-02)

BRAT 1.2.0 installs `manifest.json`, `main.js` and `styles.css` from GitHub release assets and, when tracking
latest, chooses the newest release or pre-release by semantic version. It ignores `manifest-beta.json`; the tag,
release name and released manifest version must match. Account-capable betas therefore use `x.y.z-beta.N` tags and
GitHub pre-releases while root directory metadata remains at `0.1.1` until milestone 4. Verified 2026-12-02 against
the [BRAT developer guide](https://github.com/TfTHacker/obsidian42-brat/blob/main/BRAT-DEVELOPER-GUIDE.md).

## ADR-013 — Milestone 2A sync: Hocuspocus relay, Python system of record (2026-12-03)

Milestone 2A implements the two-service choice from ADR-011. **Hocuspocus 4.9.0** is the live Yjs relay: at the
reviewed version it enforces read-only document connections while retaining awareness, multiplexes many documents
over one socket, renews tokens on an open connection, closes selected connections, exposes load/store hooks, and
flushes stores during shutdown. y-sweet 0.9.1 was rejected because it has no forced-disconnect mechanism, uses one
socket per document, owns a separate storage format, and had not released since 2025-09. The sync server runs as a
separate non-root, read-only-rootfs Node service; Python remains the only system of record and the only service that
decides access.

The two services expose their internal APIs only on `0660` Unix sockets under the shared tmpfs volume
`/run/akashic`; there are no internal TCP listeners. Both read the same raw 32-byte secret file. The internal
`Authorization` bearer is the lowercase hexadecimal encoding of those bytes, compared in constant time, and Node
places a 10-second deadline on Python calls. The sync service fetches public pass keys from Python rather than
reading the Ed25519 private key. Passes last 300 seconds; kicks are delivered from a durable outbox outside database
transactions, retried, and may be duplicated harmlessly. A committed revocation whose immediate kick is incomplete
logs `kick delivery pending`; if the services cannot communicate, an existing connection expires within one pass
lifetime.

**Note content enters and leaves only through the sync server.** Python's public HTTP API carries tree operations,
passes, feed events, and version previews, but never current note bodies. The Hocuspocus load/store hooks use
Python's internal API; Python CRDT-merges every stored update so a stale store cannot discard content. Failed stores
keep the document loaded and retry with bounded backoff. Restore first flushes and commits a forced recovery
snapshot, then uses the sync server's internal `replace-text` path before Python atomically records the final
versions and audit event. Logical per-document revocation and expiry notices use the built `akashic-close` messages
before closing, because one WebSocket can carry many notes.

A relay acknowledgement means the update has been relayed to the connected Yjs replicas, not that Python has
already committed it. Hocuspocus stores after a 1-second debounce and no later than 3 seconds while edits continue.
Every device durably retains its own Yjs state and state-vector synchronization re-sends missing updates after a
relay restart, so no relay-side journal is added. This is the explicit milestone-2A durability boundary; Python's
merged document state remains the durable server copy once the store hook completes.

Change-feed rows are stored **once per vault and filtered against current access when read**, rather than fanned out
per user at write time. This avoids stale per-user rows after later sharing changes and preserves concealment of
foreign resources. Client application of a feed page, cursor advancement, deferred events, queued operations, and
post-commit hooks is durable and atomic in IndexedDB; open notes use the live relay and closed notes catch up on
demand instead of keeping hundreds of mobile document connections alive.

## ADR-014 — Milestone 2B attachments: whole-file blobs over dedicated HTTPS pieces (2026-12-03)

Attachments are immutable whole-file versions stored as content-addressed blobs. A device uploads a file in fixed
4,194,304-byte (4 MiB) pieces over HTTPS to a dedicated piece route, then commits only after the staged whole file
matches its declared SHA-256. The gateway gives only that route a 5 MB request-body allowance; every other API
handle keeps 64 KB, while the application accepts at most 4 MiB + 64 KiB for a piece. The default per-file limit is
268,435,456 bytes (256 MiB), operator-adjustable from 1 MiB to 2 GiB. Larger files remain local and visible as too
large to sync. On mobile, downloads above the default 20 MiB threshold are on demand.

The commit that reaches the server last becomes current; device clocks are not trusted, and every prior version is
retained until permanent deletion. Restoring file content creates another version with the existing `restored`
reason and audit action `version.restored`. Blob de-duplication is scoped to vaults owned by the same user, so a
different owner's storage can never be probed through a skipped transfer. Quota accounts for distinct committed
blobs, document state, and open-upload reservations in the owner's vaults. Exceeding it blocks only new attachment
bytes—note editing and synchronization continue—and records `quota.refused`.

A committed or restored file is announced as the existing `node.upsert` feed kind with a `content` descriptor;
there is **no new feed kind**, and content changes do not bump the tree revision. This preserves compatibility with
milestone 2A clients, whose feed parser rejects unknown kinds. Downloads are always inert attachments
(`application/octet-stream`, `Content-Disposition: attachment`, `nosniff`, `no-store`). Sending attachment bytes
through the live-editing WebSocket was rejected because large transfers would contend with typing and would make
the relay forward data to Python; ~60 KB HTTP pieces were rejected because interrupted large uploads would require
thousands of requests.

## ADR-015 — Milestone 2B.1 attachments in place: placeholders and device-made thumbnails (2026-12-04)

On phones and tablets, an on-demand attachment now exists at its real vault path as an exactly 0-byte placeholder
created by the plugin. This was chosen over drawing synthetic file-explorer rows through Obsidian's undocumented
internals: ordinary links, search, file menus, moves, renames and deletes continue to operate on a real vault file.
`FileState`, never size alone, identifies a placeholder. The plugin persists `placeholder-pending` before creating
the file, never overwrites existing bytes, never uploads an empty placeholder, and downloads real empty server files
instead. Desktop behavior is unchanged.

Preview cards replace broken embeds for placeholders. Their image, video-frame or PDF-first-page thumbnails are made
by a device that holds the source bytes, limited to JPEG or WebP at 320 px on the long side and 49,152 bytes, and
stored once per file version. The server treats thumbnails as opaque blobs: it checks only content type, magic bytes
and size, never decodes media, counts the blob toward the owner's quota, and deletes it with the version. The first
valid upload wins. Thumbnail upload and download use dedicated guarded HTTP routes, while downloads retain 2B's inert
attachment headers.

Thumbnails add no field to the API contract's node/content shapes and no feed event; storing one does not change
`content.seq`. Clients ask for a version's thumbnail as needed, remember a 404 for 10 minutes, and cache successful
responses by version. The separate Sync panel, its command and its view type are removed. Per-file state and transfer
progress move to explorer rows, file menus and note previews; aggregate storage, Download all, reconciliation and
error lists move to settings. A stale stored workspace leaf for the removed view type is tolerated during loading.

## ADR-016 — Milestone 2B.2 preview first: announce files before their bytes finish (2026-12-04)

New files are announced as soon as the sender has hashed them, before their pieces finish uploading. A first-version
open upload appears on the node as `incoming` with its hash, size, verified byte count, sending device and thumbnail
availability. Receivers create the same plugin-owned, exactly 0-byte placeholder on desktop as well as mobile, show
upload progress in the explorer and preview card, and replace it under 2B.1's existing commit and download rules.
Desktop therefore has an incoming placeholder while bytes are still uploading; it downloads over that placeholder
at commit. Phones and the iPad continue to keep files over 20 MiB on demand unless they were opened or pinned.

Preview only was chosen over relaying uncommitted pieces to other devices: the sender's uplink remains the limit,
and serving unverified bytes would save only the final download. Carrying `incoming` on the node and announcing it
through ordinary `node.upsert` events was chosen over a separate progress endpoint, which would omit explorer
progress and add polling. No feed kind is added, and announcement, progress, thumbnail and disappearance events do
not change `content.seq`; 0.4.0-beta.2 clients ignore the additive fields and extra unchanged-node events and still
see files at commit.

Thumbnails now belong to `(file node, content SHA-256)`, chosen over keeping the 2B.1 per-version key because a
version does not exist before commit. A preview uploaded before commit therefore becomes that committed version's
thumbnail and returns when that content is restored. The new
`/v2/files/{node_id}/thumbnails/{sha256}` routes accept content referenced by a version or open/committing upload;
unreferenced content is concealed as not found. The 2B.1 per-version routes remain aliases for 0.4.0-beta.2
compatibility. Node content and incoming descriptions carry a thumbnail flag, and only current or incoming thumbnail
stores announce it; that ordinary `node.upsert` event replaces the old ten-minute remembered-404 race. The server
still treats thumbnails as opaque, magic-byte-checked JPEG/WebP blobs and never decodes them.

Announcements and transfers are interleaved without adding another full-file memory burden. A transfer may retain
one file's bytes, while interleaved reads are capped at 20 MiB. Consequently, a local file over 20 MiB added while
another file is already transferring waits until that transfer ends before it is announced; files dropped together
are queued before transfer begins and can all be announced first. This is the deliberate exception to "announce as
soon as queued" and preserves the design's memory anti-goal.

## ADR-017 — Milestone 3A whole-vault sharing (2026-12-06)

Whole vaults are shared through invitations and durable `vault_shares` rows. Invitations match only the normalized
primary `users.email`, never an email on `identities`; an invitation does not bypass account activation. Owners and
managers can grant viewer, editor or manager access, while the owner cannot be changed or removed. Existing clients
remain compatible: API v2 revision 5 is additive, `VaultInfo` gains `owner_name`, and `GET /v2/vaults` continues to
list only owned vaults unless the caller explicitly requests `include=shared`.

Every active-share role change, removal or leave queues a `user_vault` kick for that user and vault in the same
transaction. Unlike session, user and node kicks, a `user_vault` kick installs no denial window: admission and
renewal immediately re-check Python's authoritative policy, so an upgrade can reconnect without waiting. A feed
close with 4401 on a shared binding goes through the binding's access monitor before session sign-out is considered;
owned bindings retain the existing sign-out behaviour.

**Historical policy.** [ADR-020](#adr-020) supersedes the following rescue, preservation and recipient trash
rules. The at-most-once notice boundary still applies.

Viewer protection is one policy across every disk-to-Yjs path, including vault events, startup reconciliation,
creation replay and atomic write-back races. A viewer's local changes never enter Yjs or upload. They are moved to a
binding-specific, local-only `Unsynced changes` folder and the synced version is restored. Nothing under that folder
is created on the server. Plugin file menus and commands hide write actions for viewers, and the same policy still
undoes and rescues writes initiated through Obsidian core actions or outside Obsidian.

On downgrade or access loss, preserving data wins over avoiding harmless duplicates: recovery may leave an extra
rescue copy of content that was already synced. The access-loss notice is persisted and is **at most once per
binding**; a crash between recording and displaying it may omit the notice, but cleanup resumes and the unbound
state remains visible. Removal or leave trashes synced local files, retains rescue copies, and unbinds. Copies
already present on another person's device cannot be recalled.

## ADR-018 — Milestone 3R-1 Akashic folders (2026-12-09)

[ADR-020](#adr-020) changes shared Stop syncing, recipient cleanup and refused writes in the folder design.
Owner Stop, Make local and 30-day owner restore retain their separate meanings.

An Obsidian vault can now hold many independently synchronized roots instead of being one server container. The
server deliberately keeps the `vaults` table and internal `vault_id` names, while every new public surface says
root (`RootInfo`, `/v2/roots`, `root_id`); one root is one `vaults` row and its kind is `folder` or `file`. API
revision 6 identifies the new model. Revision-6 clients send `X-Akashic-Client-Revision: 6` on HTTP and
`akashic.client-revision.6` on WebSockets; a missing revision means 5. A visible root above the caller's
`min_client_revision` returns 426 `update_required` on every data route and subscription, old vault listings omit
such roots, and file roots start at revision 6. Untouched folder roots remain usable by 0.5.0-beta.2 and directory
0.1.1 clients. Owners can trash a root for 30 days; the single `vault_role` policy makes a trashed root invisible
everywhere else, including to former grantees, until owner restore or maintenance purge.

Placements are private account metadata: one `(user_id, root_id)` row carries a vault-relative path, with `''`
meaning the vault top. A placement never grants access and is never disclosed to another user. If a device cannot
use the account path, it chooses a keep-both local path and does not rewrite the account row. In particular, a root
already at `''` stays there on `placement.changed`, and another root is never moved to `''`: a vault-top root has no
disk entry to rename, and an account-side change must not unexpectedly move an entire migrated vault. Accepted
shares use a keep-both child under `Shared with me`; there is no empty-vault rule.

Root and placement discovery use a retained, per-user account feed. `root.added`, `root.updated`, `root.removed`
and `placement.changed` take the same transaction as their change and publish only after commit; pruning produces
`reset`. Invitation events remain polled because per-invitation events would violate 3A's equal-query privacy rule.
One `WS /v2/feed/ws` connection multiplexes the account high-water mark and up to 512 root subscriptions with
`akashic.feed.v2`. Unknown, trashed and forbidden subscriptions receive byte-identical `denied` frames; access loss
uses `revoked`, malformed frames close with 4400, and old per-vault sockets remain. The canonical kick is
`user_root`; migration rewrites queued `user_vault` rows, while the relay accepts the old spelling as an ingress
alias and installs no 300-second denial. The K1 socket rule retires a lone-root transport when it holds no root
other than the revoked one, including when unsubscribe wins the race, but keeps a transport that still holds any
other root.

Device-local state is split without copying sync history. The install registry
`akashic-records-vault:{installId}` owns roots, local-item exclusions, per-folder download modes, account cursor and
flags. Each root retains a full `LocalStore`: the migrated root keeps `akashic-records-sync:{installId}` and its
existing binding, cursor, journals, queued operations, uploads and placeholders; later roots use
`akashic-records-sync:{installId}:{rootId}`. Migration therefore performs zero uploads, downloads, creates or
deletes apart from ordinary catch-up, and removing one root deletes only that root's database. Shutdown discards a
pending 250 ms delete batch rather than routing an incomplete top-delete observation; the server copy restores it
on the next start.

Only paths inside a placement route to that root. The config directory, `.trash`, `Akashic Records backups`, the
top-level `Shared with me` folder and registry local items remain local. Download modes are inherited by folder node
id: desktop defaults to `available-offline`, while mobile `notes-downloaded` always downloads note text and leaves
other files as placeholders until opened, embedded or pinned, regardless of the old 20 MiB threshold. Online-only
notes remain 3R-3.

Planning ruling P1 defers splitting to 3R-2: in 3R-1 every drag out of a root or between roots moves back with one
notice; moves within a root remain ordinary, local-to-root creates there, and moving a root top changes only its
placement. Planning ruling P2 keeps Make local in 3R-1: it preserves this device's copy while removing the root for
other devices and grantees. The bundle guard was raised from 600 KB to 700 KB because 3R-1 legitimately adds the
multi-root engine and its UI; it still guards against accidentally bundling a large dependency without forcing
user-facing copy to be shortened.


## ADR-019 — Milestone 3R-2a sharing part of a folder (2026-12-10)

[ADR-020](#adr-020) supersedes the failed-relocation rule, rescue references, first-lead and already-held
rules for companion coverage, and the bundle limit below. The split and mounting model still applies.

Owner ruling S1 splits 3R-2 into two betas. 3R-2a, recorded here, lets the owner share a sub-folder, a single file or
a note with its embedded files. 3R-2b (move prompts, out-to-local as its own root, cross-root moves with history,
*Make my own copy here*) follows after 3R-2a merges. Schema 9 (`0009_nesting.sql`) and API revision 7 carry the
change. Names follow ADR-018: the server keeps `vaults`/`vault_id`, every public surface says root, and the new
error codes are `split_busy`, `too_deep` and `role_inherited` (all 409), with `update_required` (426) reused.

**Nesting and the split.** A root can have a parent. Sharing an item that is not a root top *splits* it into a new
nested root with its own grants, in one transaction: a folder split keeps the folder node in the parent as the
**mount** (`mount_root_id` set) and moves its descendants into the new root; a file split moves the file node into a
new file root and leaves a content-less mount node at the same position and name. A mount never lists children and
never carries content, and its name always equals the nested root's name (a rename of either renames both). A
nested root's owner is always its parent's owner. Chains are at most 8 roots deep (`too_deep`). A split never
writes `node.removed`; the moved nodes are answered `moved` (HTTP 409 `moved` with `root_id` on an upload start), and
the parent's feed gets one `root.mounted` event. A split is idempotent per persisted intent (`split_intents`), so
every retry of the same Share reuses the same nested root. It answers `split_busy` while any node of the subtree has
an open or committing upload; the plugin retries after 1, 2, 4, 8 seconds up to 120 seconds, then shows one notice.
A nested root left with no grants of its own stays nested (no join). The first invitation, companion grant or
raise for a non-top item splits (C2, amended: a raise of an inherited person from a sub-item's dialog splits first and
then raises on the nested root as a direct grant, so the person is never raised on the parent). Raising an inherited
person on a sub-item therefore always turns that sub-item into a nested root of its own, even when no one is invited.

**Inheritance and privacy.** The effective role on a root is the highest of the owner check and every active grant
on the root and its ancestors; a trashed ancestor or an inactive owner makes the whole chain invisible. A nested
root's People list carries inherited people with `inherited: true` and nothing naming the ancestor; raising one
creates a direct grant without an invitation, and lowering below the inherited role or removing one answers
`role_inherited`. A person who reaches a nested root only through a direct grant learns nothing about its parent:
`parent` is `null` in their `RootInfo`, the parent's routes answer exactly as for an unknown id, People rows carry no
ancestor name and their account feed never names the parent. Every role change on a root also kicks that user on each
root nested below it, so a stale relay tag never hides a revocation. A `root.mounted` feed row renders its node live,
so it carries `node: null` once the mount was deleted or moved into a newer nested root; clients read that as a null
upsert.

**Revision 7.** `API_REVISION` is 7 and the plugin sends `X-Akashic-Client-Revision: 7` or the subprotocol
`akashic.client-revision.7`. A split raises the parent's and the nested root's `min_client_revision` to 7; roots that
are never split keep their floor, so 0.6 betas keep syncing them. For revision 6 and below, root listings,
placements, account feed pages and the invitation list omit every nested root; nestedness is recorded on each account-feed event at
append time (`account_feed_events.nested`) so a purged top-level root's `root.removed` still reaches old clients. The
split parent answers 426 `update_required` and an old device shows the existing update notice, keeps every file and
never lists the nested root. The revision-6 feed-socket refusal is covered by backend unit tests only.

**Mounted roots on devices.** A nested root is mounted on every device holding its parent, regardless of *Add new
items automatically*; its path is the parent's placement plus the mount node's path, and no account placement row is
written. A nested root whose parent the person cannot see is placed standalone under `Shared with me` by the 3R-1
rules. Standalone to mounted and mounted to standalone are placement moves on disk done before the parent's own setup
or cleanup touches that area. A parent relist after a split must never classify the moved subtree as deleted; a
device never deletes files because a subtree left a root's tree. Losing the parent while keeping a direct grant
re-places the nested root under `Shared with me` with its files and unsynced edits intact; when its mount folder
went with a deleted parent top, its tracked copy is restored at the new placement, and a nested root whose adoption
has not reached the copied marker binds fresh there while the parent's own cleanup takes the subtree. Each nested root is re-placed on
its own, so one failure never stops the parent from finishing its loss. Accepting an invitation to a nested root
whose parent is held mounts it at its mount node; it is never placed. A sharing-loss notice
follows rule D2: a mounted root's loss never announces "stopped sharing" while its parent is still visible (it is a
tree delete in the parent); a standalone root, or a root left standalone by losing its parent, announces its loss once.

**Adoption.** A device that already holds the subtree hands it over to the nested root without transfers: the new
root's local store adopts the parent store's records, journals, queued operations and Yjs state through a journal
that resumes at every step after a crash, so no file is owned by neither root and no update is lost or doubled.
Queued operations on handed-over nodes land once in the nested root via the `moved` status. Adoption takes the
parent's binding as the engine resolves it, so it also works when the parent was started from its registry record
with no stored binding.
On parent loss, the adoption journal's copied marker preserves the nested store and finishes the data hand-over; missing files carry `restorePending` in the same placement write, retry on startup or `startRoot`, and clear it only after successful restoration.
Restoring a missing note exclusively creates it with its durable text in the same write, through the vault adapter; a crash must never leave an intermediate empty note that reconciliation can send as a shared edit.
Vault-event and restart ingestion read the note's disk text inside its document lifecycle queue, so an earlier merged write-back and its baseline update finish before that text is consumed.
An editor snapshot that runs the disk baseline ahead of the file records `fileBehind`: the hashes of the file's own text and of every older editor snapshot the baseline moved past (an Obsidian autosave can land any of them). A read of one of those texts is never an edit, by any consumer (ingest, write-back, handover, creation hook, access-loss rescue); a read equal to the baseline is a catch-up and clears the marker (transactionally, never by rewriting the node); any other text ingests as today; the marker travels with the node through a split.
Startup and runtime disk reads resolve through the live placement; a failed or absent read overlapping a placement move waits for index publication and re-resolves once (inventories also re-read), preserving errors instead of interpreting a moved path as deletion or empty content.
Deferred-change replay is single-flight (a trigger during a pass asks for one more pass over a fresh snapshot); a change routed under the pass's generation is acknowledged by id even when its own boundary move rebases the journal, while a placement that commits during routing's wait leaves the entry unrouted for the next pass.

**Deleting over mounts.** A delete whose subtree holds mounts needs manager or owner on every nested root it reaches;
otherwise the op answers `nested_root` and the plugin undoes the delete locally with one notice, naming the item that
has its own sharing (the first in path order). When allowed, nested roots are root-trashed in the delete's batch
(`vaults.trash_batch`, same `purge_after`), restored with it, absent from the owner's root-trash list and purged with
it; the purge takes a root with every root nested below it in one statement because the parent and mount keys have no
cascade. `trash_root`/`restore_root` called directly on a nested root answer 409 `conflict`. A rename that reaches a
nested root's name through the nested root never fails on the parent's namespace: if the name is taken among the
mount's siblings, the mount node takes the first free plain keep-both name (` (2)`, ` (3)`, … before the
extension) while the root and its node take the requested name. A restored version after a split lands in the nested root; there is no pending-restore busy state.

**Embeds and groups.** A note's invitations to one person form a group (`vault_shares.group_id`) and the recipient sees
one invitation, accepted or declined atomically. The note's embedded Akashic files in roots with the same owner
where the sharer is manager or better become *companions*: file roots split from the embeds and linked to the note's
root (`companions`). A file's companion link is first-wins: a file
embedded in two shared notes keeps the first note as its lead.
A group answer requires a live, visible lead and answers every waiting member, including trashed companions, at the invited role without lowering an active grant; trashed chains emit no access notifications, kicks or feed events until restoration.
An invitation under a
trashed ancestor is not listed or answerable. Recipient collision rules: an owner recipient makes the call a no-op; a waiting invitation on the
lead has companions join its group; an active direct grant on the lead grants companions directly at the lead's role;
otherwise a new group; companions the person already holds at that role or higher, or has waiting, are skipped. The
recipient places a group flat in one local folder `Shared with me/{owner} · {note basename}/`, so bare-name embeds
(Obsidian's default shortest-path links) resolve; whether path-style embeds resolve is a device row, not an
assumption. Embeds added later are offered as *Also share {n} new files it uses* and granted to current people only.

**Share entry points.** The file menu and the panel share the clicked or open item; owner ruling 2026-12-11: the
note header's Share shares only that note (the note as an item of the root holding it, or the top of its own file
root), titled with its basename, with the files it embeds offered.

**Explorer.** Invitations also appear under `Shared with me` in the explorer as `{owner} · {name}` with Accept and
Decline, with an `{n} new` badge, and as a phone card under 600 px. Inherited People rows show a lock icon labelled
*Access from a folder above*. The plugin bundle guard is raised from 700 KB to 800 KB by owner ruling (the build is
712,245 B at the final fix wave); it still guards against bundling a large dependency.

Builder's calls C1–C11 (mounts, split on first grant, inherited people, no join, embeds, deleting over mounts,
revision, busy, live documents, mounted vs standalone, depth) are as above and in the plan header
(`docs/superpowers/plans/2026-12-10-3r2a-share-part-of-a-folder.md`).

<a id="adr-020"></a>

## ADR-020 — Per-file sync status and no-trace access loss (2026-12-13)

**Decision.** Access controls outweigh saving files. Discard writes refused for lack of access. Keep retryable
work in place while the device has access. The server enforces permissions. Local cleanup cannot recall exports,
backups, another app's copies or a user's own trash. The plugin never searches or purges Obsidian's trash.

This [approved design](superpowers/specs/2026-12-13-no-trace-access-design.md) replaces ADR-017's rescue rule,
the [folder design](superpowers/specs/2026-12-07-akashic-folders-design.md) §5.2 for shared Stop, §5.3 for
access loss and §5.5 for notices, and the parts of ADR-018/019 marked above. The owner raised the bundle
guard to **900,000 B** on 2026-12-13 (`7f4b2c6`). A bundle at the limit fails.

### What counts as unsent

The explorer and note or attachment header show one status per file. The panel's Transfers pane shows
**N not uploaded** for each positive root count. Folders have no aggregate badge.

| Status | Evidence and action |
|---|---|
| Synced | Current content acknowledged and no outstanding change. No badge. |
| Not uploaded | A pending local note generation, unconsumed disk edit or queued work, including create, rename, move or delete. Show `cloud-upload` and retry automatically. |
| Uploading / Downloading / Arriving | Keep the existing progress indicators. Only outgoing work counts toward discard. |
| Waiting for storage | Quota has parked the upload. Retry when storage permits. |
| Too large to sync / Not synced / Not downloaded | Keep the specific badge. Too-large local content is unsent. A placeholder or a badge alone proves no refusal. |
| Needs attention | A file check or document operation failed. Show the error on that file. |

An editor update or disk ingestion gets a fresh generation. Its Yjs update and generation commit together in
IndexedDB before submission. The disk baseline records text already ingested and can advance independently.
Received updates never generate local work. Only the current provider's relay acknowledgement after an outstanding
submission can clear the matching generation. Initial sync, an empty persistence queue and a late acknowledgement
of A cannot clear B. The generation follows a note through adoption. Closed notes replay with bounded concurrency.
On writable startup of an existing folder, scan for Markdown files created while the plugin was stopped.
Use the same placement checks for disk discoveries during Leave. Respect local reservations, deferred
renames, other accounts and pending moves before queuing a create.

Y3 still applies. A hash in `fileBehind` identifies the lagging file or an older autosave. Ignore that read,
clear the marker on catch-up and ingest genuinely different text. Old logs mix local and received updates.
On upgrade use a real disk difference against synced text, excluding Y3, and persist pending work before advancing
a matching local baseline. Normal online exchange resends missing updates. The count before first reconnect is
best-effort. A nonempty log alone never counts.

Count a file once across its current identity, operations, hooks, transfers and disk state. Deduplicate overlapping
placements by physical path. Compare stable bytes with current server, upload and download evidence, including an
interrupted download. A changed mtime alone proves nothing. Isolate uncertain reads as blocked work with an error.
The root count covers **Not uploaded** only. Discard also counts uploads, quota, oversized and unresolved files.
An already undone refusal requires Leave consent but adds no discarded file. Folder and mount operations can delay
Leave without adding a file.

### Role changes and loss

A viewer gets the shared version back. Undo moves and deletes, remove creations permanently and restore modified
content. Throttle attempt notices to one per 10 seconds. On downgrade freeze writes, persist the count, discard
refused work including oversized files and restore from the server. Append the discard suffix below to
`{item} is now view-only for you`.
Stamp admitted work with its role epoch, including deferred operations and adoption. Reconcile viewer-era changes
before writable handover, preserving newly admitted editor work across reset retries. Protect both endpoints before
a conflict rename. Retain the admitted digest for oversized files and tracked conflict copies through the
last viewer cleanup and recheck it at upload. A fresh writable edit can replace that admission. Viewer
startup uses the shared read budget to verify notes. If a tree request fails transiently or reconnection
supersedes a startup refusal, retry startup with backoff and preserve any pending reset and notice claim.
Offline, quota, rate limits and server failures trigger retry. A device offline through a
downgrade and upgrade can know only the role at upload. There is no server role history.

1. Confirm loss by authenticated listing before reconnecting producers or sending pending writes. A network error
   or expired session proves no loss. Invalidate stale passes, queued frames and providers on a kick. Close an
   emptied document socket immediately and keep unrelated sessions alive.
2. Choose the reason before freezing editors, transfers, retries and events. Drain admitted work and count the
   missing group. Journal the original placements, reason, lead, count and progress in the account registry
   before any destructive step. Resume interrupted intents even when a root store has gone.
3. Protect all held roots by path containment, including independent placements, regrants, provisional roots
   and pending moves. Sweep **bottom-up in place**. First clear lost descendants inside survivors at their
   original locations, recursively protecting any deeper survivors. Then move survivors clear or restore a
   missing top from tracked state. Rename, verify and publish under one placement lock. Rename evidence is
   never reusable after interruption. Never sweep a relocated path on the strength of an earlier move.
   A failed or ambiguous move protects both paths and their ancestors and keeps cleanup pending for retry.
4. Permanently delete the **whole verified lost placement**, top included, even hidden, unindexed, local-only,
   newly added or oversized occupants. Recheck current identity and protected boundaries for each exact,
   non-recursive operation. For a missing or inconsistent record or vault top, report a host error and limit
   removal to provable tracked entries and plugin-created directories. Retain reservations without proof of absence.
5. Prune only physically empty parents with current plugin-creation evidence, including group folders and
   `Shared with me/`. Checkpoint the completed sweep before clearing local storage, caches and placement records
   so restart cannot sweep a replacement. Persist the notice claim before display.
   A crash in between can suppress the notice. The lead covers lost companions in one notice,
   `{owner} stopped sharing {item} with you` or `You left {item}`. Append ` · {n} unsent changes discarded`
   only for n > 0.

Removal, ancestor loss, owner trash and Leave use this recipient policy. A mounted subtree deleted while the
parent remains visible is a silent remote delete. Individual remote deletes are permanent for non-owners too.
For an owner, send remote deletions and a root trashed elsewhere to Obsidian trash with the newest available
local content, including editor snapshots. Server trash allows owner restore for 30 days. Check identity before
preparation, accept a racing transfer only with matching write evidence and arm the removal marker immediately
before the verified call. Keep a changed or uncertain occupant protected.

**Stop syncing** acts on this vault alone. Shared Stop runs the same silent cleanup without requiring revocation,
protects all other held roots and leaves membership intact. **Add to this vault** brings it back. Owner Stop
keeps local files. Upgrade retires rescue metadata, markers as ownership proof and the F2 empty-vault exception.
Existing `Unsynced changes/` folders stay ordinary local folders with occupied legacy paths protected from
automatic adoption. A later verified whole-placement removal includes any such folder inside it.

### Companion membership and Leave

Schema 10 records `companion_coverage(lead_share_id, companion_share_id)` for the recipient, including a second
selection of an already-held direct share. Merge edges onto surviving memberships at acceptance. A separately
accepted grant is independent. Invitation `group_id` still groups answers. Only explicit edges determine the
cascade. Backfill provable grouped relationships only. Protect legacy grants whose `grant_origin` is null.
The first lead in `companions` cannot reconstruct a missing second association or transfer coverage to a regrant.

On removal or Leave, follow the ending membership's edges transitively to companion-origin grants. Retain those
reachable from another active and visible grant with independent or unknown origin. Cycles cannot support themselves.
End unsupported direct rows even where a folder supplies inherited access. The inherited role lasts exactly as
long as that grant. Commit the cascade, one audit per changed row, effective access events and kicks together,
then publish. Revision 7 projects a supporting lead along a reachable path without changing the public shape.

Deleting a standalone shared top or choosing Leave asks **Leave ‘{item}’?** with **Leave** and **Move back**.
Offline only **Move back** is available. Restore a missing retained top. Wait for the lead, nested placements
and affected companions wherever placed, following supporting leads transitively. Uncertain support cannot
certify readiness. Show **Uploading {n} changes…**, retry runnable work and proceed automatically once drained.
Blocked work, including paused attachment uploads, needs explicit **Leave anyway** or **Move back**.
The panel offers **Resume all** even when startup is waiting on a paused download.
Persist the pending decision and revalidate
readiness with a fresh authenticated listing immediately before handing the request to HTTP. This is the
consent boundary. A later external edit, including during token refresh or a 401 retry, can be discarded.
HTTP completion, early kick and restart share one engine path. Resolve pending leads first and protect regrants.
Defer placement reconciliation during local publication and fetch fresh server state afterwards.
Keep the last confirmed path with the pending move. If a failed publication leaves the previous path
unchanged or absent, retry the local move. Honor a competing move found by the fresh read.

A relay acknowledgement is the normal synced boundary. `POST /v2/vaults/{vault_id}/leave` adds a private
authenticated flush before the membership transaction. Within one three-second budget, Python snapshots ending
shares, roots and live note ids, releases the reader and asks the relay to store loaded dirty documents,
including nested notes. Skip cold notes.
For more than 1,024 ids, send preliminary batches of up to 1,024. The final request covers every id together.
An empty scope needs no relay call. Compare Yjs snapshots including deletions across in-flight
stores. Recheck scope and membership identities under the writer lock. A failed store, timeout or changed scope
prevents this Leave from ending membership. On 503 `sync_unavailable`, offer **Retry** or **Move back**.
Owner or manager removal proceeds without a Leave flush. See the [API contract](api-contract.md).

There is no per-edit durable receipt. A relay crash after acknowledgement and before storage can lose an edit
if the note is never reopened. Leave applies to the account. Other offline devices discard outstanding work
on confirmed loss. Deleting the top yourself may already have created a copy per Obsidian's **Deleted files** setting.

### Known limits

- A historical second selection may be unknowable. An inherited-only selection has no direct edge. Losing that
  folder and then the note that supplied a direct image can remove the image despite another note's selection.
- Task 6b was reverted. Ordinary disk ingestion now commits the edit and baseline together. A failed initial
  receipt followed by rename or a restart after a failed merged write-back receipt can duplicate text. A reset during
  acknowledgement can leave a closed file stale. Typing in an empty placeholder after a failed initial download
  write and restarting can delete remote text.
- Failed enqueue, offline path reuse and case-only rename chains can undercount. A failed removal retry after
  recreation with a stale index can lose the original echo receipt and route a delayed echo as a user delete.
  A recreated empty parent with identical creation time can be pruned.
- Interrupted survivor moves or missing-top recovery can leave protected paths pending indefinitely. A recreated
  nested loss can travel with a survivor.
- During an interrupted viewer upgrade, a retained oversized attachment needs matching bytes before writable
  recovery. An unchanged-size file without a digest (including oversized files above the 20 MiB read budget)
  can stall recovery. A replaced tracked conflict copy or a recreated conflict source can also stall upgrade.
  An old pre-rename preservation journal can block an attachment and reset.
- Owner trash can capture the frozen edit before a later revert. Byte-budget contention can stall restricted owner
  cleanup or skip a missing-registration check. A download crossing initial lookup can leave shared bytes.
  An unindexed replacement during checkpointing can be deleted if stat fails through verification and recovery.
- After an ancestor stat failure, a child deletion can cancel unrelated Move back recovery or a recreated
  folder can suppress valid descendant deletes.
- A same-size, same-mtime replacement of an untracked quota blocker without a callback can reuse discard consent.
  A crash before recording placement acknowledgement can republish an older path. A concurrent remote move can
  drop a combined owner rename.
