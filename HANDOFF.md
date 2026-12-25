# HANDOFF — Akashic Records

Notes for whoever (human or agent) picks this up next. Public repo `ChronoVortex07/akashic-records` (MIT). The
project brief is gated into phases. **Phase 0 is complete** (owner approved the gate 2026-12-01) and the **Phase 1
platform is in progress**. Design decisions are in `docs/decisions.md` (ADR-019 is the latest), and evidence is in
`docs/test-matrix.md`.

**2026-12-25: 0.7.0-beta.5 RELEASED** (owner approved push + release). `main` pushed (CI green on `1ac95a6`);
production rolled to the `1ac95a6b6571` pair (no migration, schema 10, revision 7; stopped 04:00:00Z → healthy
04:00:15Z; backup `/srv/dev/archives/akashic-records-pre-beta5-20261225`; rollback pair `353a2afac068` kept);
§15 deployment row recorded (`6deee37`); BRAT pre-release `0.7.0-beta.5` built by Actions from `6deee37` (published
manifest/main.js checksums verified, main.js 902,204 B). **Owner device check §15 PASSED 2026-12-25 (F1–F3).**
NEXT: the receiver slice on `managed-media` (rebase onto main). Deferred minors: the beta.5 ledger below.

**2026-12-24 (later): 0.7.0-beta.5 MERGED into local `main` `4c63398`** (fast-forward from `e5aa6ad`, worktree
`/srv/dev/worktrees/akashic-records/beta4`).
Full gate green on the merged tree (backend 2,699, plugin 3,101, live e2e 9/5/9/20/12/15). Final Claude Opus review: no
Critical; I2 (folder listing repeated people requests) and I1 (ending a raise ended the files shared through it; owner
ruling D5: those from outside the folder move onto the folder's share) fixed; nine minors deferred in the ledger. The owner's beta.4 device check (§14) passed apart from
three findings, diagnosed from the production access log and a read-only database copy:
F1 stale **Shared with N people** badge (the owner's device was never told of others' roster changes), F2 folder shares
skipped the images their notes embed from outside the folder (single-note-only by design), F3 a raised role on a note
inside a viewer-shared folder could not go back to viewer (409 `role_inherited` shown as "try again"). Owner rulings
D1–D4: the server sends `root.updated` to every other member of a root whose people changed, and of its nested roots
(no migration); an interim ticked folder prompt; role menus start at the folder's role, picking it removes the raise,
no Remove while a folder grants access; beta.5 before the receiver slice. Bundle guard → 1 MB (owner). Spec
`docs/superpowers/specs/2026-12-24-beta5-device-check-fixes-design.md`, plan
`docs/superpowers/plans/2026-12-24-beta5-device-check-fixes.md`, ledger
`.superpowers/sdd/2026-12-24-beta5-device-check-fixes/progress.md`, release notes `docs/release-notes/0.7.0-beta.5.md`,
device rows test-matrix §15. NEXT (each needs the owner): push `main`; paired same-SHA server roll (no schema change)
and `scripts/release.sh --beta 0.7.0-beta.5` together (beta.4 clients take the full path on the new roster events);
device check §15; then the receiver slice on `managed-media`.

**2026-12-24: 0.7.0-beta.4 RELEASED** (BRAT pre-release from `main` `b9defbf`; production rolled to schema 10 on
`353a2afac068`, backup `/srv/dev/archives/akashic-records-pre-no-trace-20261223`, 0 invitations withdrawn; rollback pair
`241d65094eb8` kept). CI green on `353a2af` after 4 load-regression rounds (2 real races fixed incl. a beta.4 activation-
fence race; CI caps plugin test workers at 2). NEXT: owner device check (test-matrix §14; watch nested sharing — one
intermittent CI nesting e2e failure is undiagnosed — and F5 rename timing); then the cut-down receiver slice on
`managed-media` (rebase onto main). The beta4 worktree is now on `main`.

**Quick resume (2026-12-23) — beta.4 READY FOR OWNER CHECKPOINTS (branch `beta4` = local main `51bba96` + 18 commits,
worktree `/srv/dev/worktrees/akashic-records/beta4`; ledger `.superpowers/sdd/2026-12-23-beta4/progress.md`, rulings B0–B6).**
Owner re-scope L57/L58 (2026-12-22/23): ship piece 1 (no-trace access) as 0.7.0-beta.4 first, then the cut-down ledger slice
(`managed-media` ledger `.superpowers/sdd/2026-12-17-ownership-ledger-redesign/rescope-consult.md`). beta.4 fixed: voluntary
Stop deletes nothing; revocation cleanup — in-session = whole folder, cold path (restart/first discovery) = every tracked file
(edited or not), untracked additions kept as Needs attention (owner B2′); Stop/cleanup fences at every activation; F1–F11;
backend: one acceptance merge rule, explicit decisions always recorded, re-sharing only from a DIRECT manager grant (owner
B5/B5a), pre-upgrade companion grants keep beta.3 semantics (owner B6), 0010 rebuilds decisions from the audit log and
withdraws overlapping waiting invitations (B4). FULL GATE GREEN on `88146cc` (`scripts/check.sh` + `E2E_CPUS=0.5` e2e);
main.js 897,572 B (guard 900,000). NEXT (each needs the owner): merge beta4 → main + push; schema-10 roll per
docs/deployment-runbook.md "No-trace access schema-10 roll"; `scripts/release.sh --beta 0.7.0-beta.4`; device check
(test-matrix §14; also check F5 rename-callback timing). Backlog: B2-C1 review 12 non-blocking notes, B2-C2 NB3/NB4,
backend NB (same-role audit, runbook column checks, owner-trash cascade), piece-1 backlog (b2-triage.md). Production is
still schema 9 (`241d65094eb8`). Codex refused several plugin reviews on its content filter → Claude Opus took them.

## NOW (2026-12-14) — read first: no-trace access (piece 1 of the 2026-12-13 brainstorm) is on local `main`

- **Merged into local `main` (fast-forward, owner's choice 2026-12-14); NOT pushed, NOT deployed, no beta.** 79 commits over
  `950df81` (= origin/main). Full gate green on the merged result. Branch `no-trace-access` deleted.
  Spec `docs/superpowers/specs/2026-12-13-no-trace-access-design.md` (owner-approved), plan
  `docs/superpowers/plans/2026-12-13-no-trace-access.md`, as-built ADR-020, draft notes `docs/release-notes/0.7.0-beta.4.md`.
- Owner principle (2026-12-13): **access controls outweigh saving files** — no `Unsynced changes/`, access loss deletes the
  placement permanently, refused writes discarded with a count, Leave uploads first then "Leave anyway".
- Server roll needed when shipped: **schema 10** (companion coverage) + sync-server internal `POST /documents/flush-dirty`
  (runbook section added). Bundle guard raised to **900 KB** (owner, 2026-12-13).
- Gate: `ch run scripts/check.sh` all green at `5bb063b`. CPU-limited e2e: `E2E_CPUS=0.5 E2E_SUITES="sharing nesting"`.
- **Residual Criticals round DONE 2026-12-14 (owner: fix first, before piece 2), fast-forwarded into local `main` at
  `142fb44`; full gate `ch run scripts/check.sh` "all gates passed".** Ledger `.superpowers/sdd/2026-12-14-piece1-criticals/progress.md`
  (rulings R0–R5). Fixed + reviewed:
  - server `ddefc0b`: a coverage contribution never exceeds the role its supplier granted (+3 sibling paths) — review clean;
  - plugin `90e0870`: removal re-proves identity from a fresh stat AFTER the digest;
  - plugin `c4c8c7d` → `afe1ab5` (C2, was mis-tallied as Important): live roots located by vault object identity at
    deletion time (R1); an unlocated root only defers sweeping UNTRACKED leftovers, never tracked removal or ordinary
    sync (R3); stale pre-account registry copies retired on open; also blocks a stale foreign record routing another
    account's file into the active root as an upload (pre-existing, confirmed);
  - plugin `142fb44`: the role-change pass no longer fails the root start when a note changes while hashed (root cause of
    the intermittent `keeps it at its mount` test, ~12–28% of nine-suite runs, also on old main; now 0/65); Move back
    rebinds a user-restored folder.
  - Documented residual (R4, covered by the owner's "anything else put inside it" call): a folder moved INTO a shared
    folder with a file manager (Obsidian closed or not) is indistinguishable from new files there and is removed on
    revocation. Parked Minor (R5): `verifyHandover` checks `revision === null` before `!stat` → a contrived upgrade-retry
    case retries quietly instead of a hard error (fix: check `!stat` first).
  - Codex refused two reviews of this material on its content filter; reviews of C2 rounds went to Claude Opus.
- Still open from the piece 1 final review: ~12 Important (list in `.superpowers/sdd/2026-12-13-no-trace-access/progress.md`).
- DocManager persistence-under-faults hardening is a separate follow-up (Task 6b fault matrix reverted; design in the ledger).
- **Piece 2 (managed media) DESIGNED + PLANNED, branch `managed-media` (rebased on `142fb44`):** spec
  `docs/superpowers/specs/2026-12-14-managed-media-design.md` (owner-approved as written), plan
  `docs/superpowers/plans/2026-12-14-managed-media.md` (44 tasks, schema 11, bundle guard → 1 MB in Task 1). Owner:
  run in TWO STAGES, subagent-driven with Astra — stage 1 = Tasks 1–34 + Task 42 + whole-branch review; stage 2 =
  Tasks 35–41, 43, 44 + second review.

## State (Phase 0, 2026-12-01)

- **Phase 0 is built and verified locally** with `scripts/check.sh`: backend 72 tests; plugin lint (Obsidian's
  rules, 0 errors, 0 warnings) + typecheck + 84 tests + build + packaging gate; live client/server e2e 8 tests; compose
  checks. Key controls were mutation-checked.
- **Remote:** the author's deployment uses the shared API host
  `https://api.chronovortex.dev/akashic-records` and the user-side browser host
  `https://akashic-records.chronovortex.dev` through Cloudflare Tunnel. The legacy
  `https://knowledge-api.chronovortex.dev` host remains for Phase 0 / directory `0.1.1` devices until migration
  (milestone 4 at the latest). S1–S3 and S5 pass. The shared tunnel showed about 1 in 10 requests slow or failing
  with a 520 (S6), which is not this service.
- **Distribution:** renamed from the provisional "Learning Suite" to **Akashic Records** (`akashic-records`),
  made public under MIT, released through GitHub Actions from `x.y.z` tags. **Listed in the community directory**
  by 2026-12-01 (in `community-plugins.json`); the `0.1.1` scan has one info-only note
  (`docs/community-directory.md`). Account-capable betas reach the owner's devices as GitHub pre-releases through
  BRAT (*Add beta plugin* → `ChronoVortex07/akashic-records` → track latest); the community directory stays on
  `0.1.1` until milestone 4. The earlier self-hosted update channel (ADR-009) was removed because directory policy
  forbids self-updating plugins.
- **Devices:** Windows desktop passed D1–D13, D16 and I4 with server-side evidence (2026-12-01, Obsidian 1.15.1,
  Windows 10.0.26200, token `windows-desktop`). Android, iPad and iPhone are **owner-reported** passing
  (2026-12-01). The access log holds three mobile round trips (`android-phone` ×2, `ipad` ×1), no iPhone token,
  and no `401` from mobile; D9 (operator revocation) did not run on mobile. Details in `docs/test-matrix.md` §3.

## Milestone 1 (accounts) — COMPLETE 2026-12-03 (deployed, beta 0.2.0-beta.2, device check passed)

- **Tasks 1–15 are built, reviewed and merged** into `main` and pushed (CI green); deployed to cvms02 as `knowledge-api:062365165d4b` (backup of the
  pre-roll data/config in `/srv/dev/archives/akashic-records-pre-m1-20261202`); beta `0.2.0-beta.1` is a GitHub
  pre-release for BRAT. Owner account created for the owner's email; join mode `approval`; email codes `disabled`:
  SQLite + migrations, credentials/audit/rate limits, accounts with join modes and roles, device sessions with
  PKCE codes and rotating refresh tokens (30 s retry grace), email codes, Google/generic OIDC, API v2 with a
  guard on every route, browser sign-in/account/admin pages, deployment config + runbook "Accounts (API v2)",
  plugin PKCE/session manager/sign-in flow/UI, live e2e on v2, and a BRAT beta channel (GitHub pre-releases,
  ADR-012; BRAT ≥ 1.1.0 ignores `manifest-beta.json`, so there is none).
- **Production host split:** API clients use `https://api.chronovortex.dev/akashic-records`; sign-in, account and
  admin pages use `https://akashic-records.chronovortex.dev`; `https://knowledge-api.chronovortex.dev` remains
  the legacy Phase 0 / directory `0.1.1` host until those devices migrate (milestone 4 at the latest).
- Every task had a Codex review (Astra on the security-heavy ones) and fix rounds; a two-seat final review then a
  fix wave. `scripts/check.sh` passed at the branch head on 2026-12-02: backend 883, plugin 246, live e2e 9 with a
  clean log scan, compose safety. Mutation checks are in `docs/test-matrix.md` §1.
- The three residuals the final review left (mail-sender shutdown bound, two tests that could not fail) were fixed
  and re-reviewed before the merge; `scripts/check.sh` on merged `main`: backend 886, plugin 246, live e2e 9.
- **Milestone 1 is COMPLETE (2026-12-03).** Beta `0.2.0-beta.2` (iOS opens the sign-in page synchronously on tap;
  Test connection row restored). Device check passed on Android and iPad with server-side evidence
  (`docs/test-matrix.md` §4). The owner skips Windows and iPhone device checks from now on and reports issues there.
  Two pending/approved test accounts exist (`Zedong Lin` member, `John Skibidi` pending). Google client is in
  Testing mode: only its listed test users can sign in.

## Milestone 2A (notes sync) — COMPLETE 2026-12-03 (deployed, beta `0.3.0-beta.1`, device check passed)

- **Deployed** on cvms02 as `knowledge-api:1d4d6e5d0b85` + `akashic-sync:1d4d6e5d0b85` (schema 3; pre-roll backup
  `/srv/dev/archives/akashic-records-pre-m2a-20261203`). The gateway routes
  `https://api.chronovortex.dev/akashic-records/sync` to `akashic-sync:8090` (owner-approved; Caddyfile backup
  `Caddyfile.bak-20261203-*`). Public checks: WebSocket upgrade 101 through Cloudflare, forged pass refused; a 300 KB
  WebSocket frame passes the gateway's Caddy 2.11.1 with its 64 KB `request_body` limit (isolated replica). The
  Cloudflare leg for large notes is device check B8. `main` is pushed (CI green at `9165842`); BRAT beta
  `0.3.0-beta.1` is a GitHub pre-release built from that tag (main.js byte-identical to the local build).
- **Device check passed 2026-12-03** on Android and iPad: B1–B9 all pass with server-side evidence (test matrix §5),
  including a 300,018-byte note over the public path. Images and other non-Markdown files do not sync yet (by design).

- Built subagent-driven from `docs/superpowers/plans/2026-12-03-m2a-notes-sync.md`; every task had a Codex task review
  and fix rounds, then a four-pass final review whose findings were fixed in one wave plus owner-approved residual
  fixes, each re-checked. The controller's rulings that refined the plan (R1–R52 and the final adjudications) are
  archived in `/srv/dev/archives/akashic-records-m2a-sdd-ledger-20261203.md`. Known deferral: a revoked note stops
  showing as an error in the Sync panel once it is closed (fix with milestone 3's sharing UI). Historical B8 evidence:
  during the 2A device check on beta `0.3.0-beta.1`, a 300,018-byte note synced through the public path, confirming that
  the gateway's `request_body` limit does not apply to the WebSocket.

- The complete notes-sync slice is built and container-tested: vault/tree operations and a filtered per-vault
  change feed; Yjs documents, versions and 30-day trash; 300-second Ed25519 per-note passes and revocation kicks;
  the hardened Hocuspocus sync service; durable IndexedDB client state; live CodeMirror binding; offline merge;
  binding/import with backup; version/trash UI; and two-device headless end-to-end coverage. Task 16 measured
  **21.6 ms p95** loopback propagation (21.2 ms after its fix round) across 50 edits.

## Milestone 2B (attachment sync) — DEPLOYED 2026-12-04 (`a1391fba50c0`, beta `0.4.0-beta.1`), 2B.1 follow-up identified

- Non-Markdown vault files sync as immutable whole-file blob versions in resumable 4 MiB HTTPS pieces, with a
  256 MiB default limit, restart-safe transfer state, SHA-256 verification, ranged downloads, newest-arrival wins,
  every version retained, file history/restore/trash, and owner-scoped de-duplication. The 2A duplicate
  before-restore version is removed. No new feed kind was added: commits and restores use `node.upsert` with
  `content`, and file restores reuse `version.restored` / reason `restored` (ADR-014).
- Phones and tablets download files above the 20 MiB default threshold only on demand from note embeds/links or
  the Sync panel. Existing 2A-bound devices reconcile attachments once without duplicate uploads; oversized files
  remain local and visible as too large to sync. Quota reservations cover open uploads, quota failures park only
  attachment work, and note editing continues.
- Deployment configuration now carries `KAPI_MAX_FILE_BYTES=268435456`,
  `KAPI_MOBILE_DOWNLOAD_BYTES=20971520`, and `KAPI_FILE_REQUEST_TIMEOUT_S=60`; committed blobs and disposable
  `staging/` share `/data`. Backups include `blobs/` and exclude `staging/`. The proposed gateway snippet gives
  only `/v2/uploads/<id>/pieces/<index>` a 5 MB Caddy allowance and keeps 64 KB on every other handle.
- The gateway rule passed an isolated `caddy:2.11.1` replica: 4 MiB piece `200`, 6,000,000-byte piece `413`,
  70 KiB operations body `413`, and small operations body `200` (test matrix §6). Nothing was copied to `/srv/prod`,
  and the live `/srv/infra/gateway/Caddyfile` was not edited. No manifest or version was bumped.
- Built subagent-driven from `docs/superpowers/plans/2026-12-03-m2b-attachments.md` (14 tasks; Sol implementers,
  Astra on tasks 4, 9, 10 and every review of them). A four-pass Astra final review found ~20 issues (one critical:
  a late commit acknowledgement could hide a newer remote version), fixed in one two-part wave, then an owner-approved
  residual round (N1–N5) and one structural follow-up. Additions beyond the plan, all in ADR-014's spirit and the
  ledger's rulings R20–R29: per-node `content_seq` ordering for file content, idempotent upload `intent_id`s with
  30-day receipts, cancel-by-intent with tombstones, physical orphan-blob GC, staging-loss recovery, and a disposed
  FileManager that never mutates durable state. Ledger (rulings R1–R29): `/srv/dev/archives/akashic-records-m2b-sdd-ledger-20261203.md`.
- `scripts/check.sh` passed on the merged tree (backend 1,328; plugin 747; sync-shared 55; sync-server 60; live e2e
  incl. two-device attachment tests and log scans; compose safety).
- Parked (benign): a delegated commit acknowledgement can still be written to the tree after a FileManager is disposed;
  it records a server-confirmed commit and is advance-only by `content_seq`, so it cannot regress newer content.
- **Deployed 2026-12-04** with the owner's approval: `main` pushed (CI green at `a1391fb`), both images
  `a1391fba50c0` rolled (schema 4; backup `/srv/dev/archives/akashic-records-pre-m2b-20261204`), the live gateway
  edited in place (piece route first with 5 MB, 64 KB on every other handle; backup `Caddyfile.bak-20261204-000646`),
  public-path checks recorded in test matrix §6, BRAT beta `0.4.0-beta.1` published. The Android + iPad findings in
  §6 led to 2B.1; its C4/C5/C7 evidence gaps are carried into §7. Windows and iPhone are skipped by owner ruling.
- CI flake FIXED 2026-12-04: `test_feed_ws.py` tests intermittently failed on GitHub runners with `CancelledError`
  (3/64 locally under 4-way CPU contention). Root cause: `feed_ws._cancel()` awaited `asyncio.gather` on helper
  tasks; when the handler was cancelled during that wait, gather re-raised a child's message-less `CancelledError`,
  which AnyIO's cancel scope (Starlette's test client teardown) no longer recognised as its own. Now `asyncio.wait`;
  deterministic regression test; 0/128 loaded runs after the fix.

## Milestone 2B.1 (attachments in place) — DEPLOYED 2026-12-04 (`c3713c16353e`, schema 5, beta `0.4.0-beta.2`); device check pending

- The 2B device check drove this follow-up: mobile on-demand files now use plugin-created, exactly 0-byte
  placeholders at their real vault paths instead of appearing only in a Sync panel. FileState is authoritative;
  placeholders are mobile-only, are never uploaded while empty, never replace existing bytes, and become ordinary
  same-node local edits if another app fills them. Explorer icons, file menus and note previews carry per-file state.
- Placeholder embeds render preview cards. A device holding the source creates a JPEG or WebP thumbnail for images,
  video and PDFs; the server never decodes media. Thumbnails are at most 49,152 bytes and 320 px on the long side,
  belong to one file version, count toward quota, and use first-upload-wins storage. Missing or unsupported previews
  use an info card. The separate Sync panel, view type and command are removed; aggregate controls and lists moved to
  settings.
- Schema 5 adds thumbnail metadata and the guarded
  `PUT`/`GET /v2/files/{node_id}/versions/{version_id}/thumbnail` routes. There is no thumbnail contract field or
  feed event, and uploading one does not change `content.seq`. The gateway configuration does not change: the maximum
  49,152-byte thumbnail PUT fits the existing 64 KB ordinary-route limit.
- **Deployed 2026-12-04** with the owner's approval: `main` `c3713c1` (CI green), both images `c3713c16353e` rolled to
  schema 5 (backup `/srv/dev/archives/akashic-records-pre-m2b1-20261204`, integrity `ok`); gateway unchanged. Public
  path: both thumbnail routes answer 401 without a session, a 49,152-byte thumbnail PUT reaches the app, 49,153 bytes
  get the app's 413, 2B's 4 MiB piece still passes. BRAT beta `0.4.0-beta.2` published (`main.js` byte-identical).
  **Next: the owner's Android + iPad matrix, test matrix §7 (incl. the C4/C5/C7 re-runs).**
- Built subagent-driven (9 tasks; Task 3 hit the 5-round cap on rename/version races during downloads, fixed
  structurally), a three-pass Astra final review, one two-part fix wave and an owner-approved residual round (N1–N8).
  Ledger, rulings S1–S11 and review reports: `/srv/dev/archives/akashic-records-m2b1-sdd-ledger-20261204.md`.
- **Parked (owner-informed, milestone 4 hardening):** (1) after a crash during placeholder creation, an offline rename
  of that leftover and a turn-off/on, one extra empty file can upload as a new node (the original is untouched);
  (2) in a crash/race corner, turning sync off can delete a user-created *empty* file at a placeholder path (zero
  bytes); (3) an in-place edit made during the milliseconds of post-download verification is kept as a local-only copy
  beside the file instead of uploading; plus 2B's parked delegated-acknowledgement item.

## Milestone 2B.2 (preview first) — COMPLETE 2026-12-05 (`9588fcd89586`, schema 6, beta `0.4.0-beta.4`)

- **Owner request (2026-12-04, after the 2B.1 check — "other parts look right"):** files should reach other devices
  almost as fast as text. Measured cause: a file existed for other devices only after its last byte was committed (a
  70 MB Android video took 90 s to appear on Windows, all of it the phone's ~0.8 MB/s uplink). Owner chose "preview
  first" over relaying unfinished bytes.
- **What shipped:** the sender announces every queued upload (and posts its thumbnail) before sending pieces; node
  views carry `incoming {sha256, size, received, device_name, thumbnail}` with throttled `node.upsert` events (no new
  feed kind, `content.seq` unchanged); thumbnails belong to (node, content SHA-256) with the 2B.1 version routes kept as
  aliases; receivers show an incoming placeholder on every platform (desktop only while incoming), explorer badge and
  card "Uploading from {device} — {n}%" / "Waiting for {device} — {n}%" after 2 min, and an open view that opens the
  file when the upload finishes. Long transfers yield between pieces/ranges under one shared 20 MiB byte budget
  (FileManager + thumbnail reads); batch admission waits at most 1 s so files dropped together are announced first.
  See ADR-016 and test-matrix §8.
- **Deploy (2026-12-05):** main `9588fcd` (fast-forward), backup `/srv/dev/archives/akashic-records-pre-m2b2-20261205`
  (integrity ok, 33 thumbnails, 36 file versions, blobs and stack config), both images `9588fcd89586`, schema 6, all 33
  thumbnail rows carried identically, gateway unchanged. Public-path checks: both thumbnail route shapes 401 without
  a session; 49,152 bytes admitted by the gateway, 49,153 → 413. Authenticated production checks need an owner session
  and were not run (covered by the e2e suite at the deployed commit).
- **Review history:** 10 tasks, each reviewed; the four-area final review found 1 Critical (an advertised incoming hash
  could become a false synced baseline → later remote version overwrote unsent bytes) and ~13 Important, all fixed and
  re-reviewed in one wave. Ledger with every ruling archived at
  `/srv/dev/archives/akashic-records-m2b2-sdd-ledger-20261205.md`.
- **Parked for M4:** (1) a thumbnail whose source exceeds 20 MiB can wait behind a continuously replenished download
  queue (renders when it drains); (2) disposal between a rejected byte reservation and its catch leaves one deferred
  thumbnail job unsettled; (3) explorer badges attach only to the main window (pre-existing); (4) the plugin parser
  accepts `received > size` (server never sends it; display clamps).
- **Device check (2026-12-05, beta.3, Windows → Android):** Q1 and Q3–Q6 pass. Q2 failed in live preview: the note
  synced ahead of the photo, Obsidian drew its own embed while the file was missing, healed it into the 0-byte
  placeholder and kept that widget (Obsidian reuses one per link target until the note is reopened; media loads once),
  so the photo stayed broken after the download. Fixed in beta `0.4.0-beta.4` (`reloadStaleEmbeds`: reload failed
  image/video/audio embeds once the file has bytes, on a card stepping aside and on viewport changes). Verified in
  headless Obsidian 1.15.1 (released build reproduces, fixed build renders; recipe in the project memory).
- **Complete:** Q2 passed its re-check on beta `0.4.0-beta.4` and the owner marked 2B.2 complete (2026-12-05). The
  iPad column of §8 was not run.

## Milestone 3A (whole-vault sharing) — DEPLOYED 2026-12-07 (`cc584f18f4cd`, schema 7, beta `0.5.0-beta.1`); device check pending

- **What shipped:** an owner or manager invites by email (the answer is an identical `202 {}` whether or not the address
  has an account); the invitee accepts and opens the shared vault only into an empty Obsidian vault. Roles viewer /
  editor / manager / owner are enforced by the server: editors may restore versions, trash restore is manager+, empty
  trash is owner-only. Viewer mode makes editors read-only and role-gates every disk→Yjs path; local edits a viewer
  makes are rescued into a local-only `Unsynced changes/` folder that never syncs under any role. Role changes and
  removal use a new `user_vault` kick with no denial window (every shared connection closes within 5 s); losing access
  moves shared files to Obsidian's trash and keeps rescue copies. Live cursors are labelled from the server-verified
  people list (the sync server stamps/drops awareness by the pass-verified user). Shared vaults are listed only with
  `GET /v2/vaults?include=shared`, so 0.4 betas never see them. Design `docs/superpowers/specs/2026-12-05-m3-sharing-design.md`,
  plan `docs/superpowers/plans/2026-12-05-m3a-whole-vault-sharing.md`, ADR-017, test-matrix §9.
- **Deployed 2026-12-07** with the owner's approval: `main` fast-forwarded and pushed (CI green at `cc584f1`); services
  stopped for a SQLite-consistent backup `/srv/dev/archives/akashic-records-pre-m3a-20261207` (integrity ok, blobs,
  `tokens.json`, stack `.env`/compose/config, private pre/post evidence files); both images `cc584f18f4cd`, schema 7
  (~20 s down; `.env.bak-20261207-m3a`); gateway unchanged. §9 deployment checks: migration carried every table's
  rows, `kick_outbox` identical (ids, kinds, targets, high-water mark), `vault_shares` empty with both unique indexes,
  owned vaults unchanged per account; all nine sharing routes 401 `auth_missing` over the public path. The
  authenticated listing comparison had no owner session and moves to device row S2. BRAT beta `0.5.0-beta.1` is
  tagged from the commit carrying this handoff; check the unauthenticated GitHub releases LIST shows it before telling
  devices to update.
- **Parked for M4** (full list: the `- Fix wave: parked (M4)` lines of the archived ledger
  `/srv/dev/archives/akashic-records-m3a-sdd-ledger-20261207.md`): D3 Obsidian core file-menu items for viewers (R19,
  needs private API); `can_read_blob` per-reference cost and trashed references; awareness client ids not bound to the
  sending connection; suspending an owner cuts grantees at their next renewal instead of an immediate kick; the
  `awareness_name` race on last-share removal; the unisolated awareness-rebind listener chain; TrashModal not
  re-checking the role while open; undo across an awareness rebind losing the cursor; P2a corners (4)/(5); a provenance
  write racing a rescue-folder relocation intent.
- **Build history:** **Milestone 3 (sharing) DESIGN APPROVED 2026-12-05**: `docs/superpowers/specs/2026-12-05-m3-sharing-design.md` on local
   branch `m3a-sharing` (since merged into `main` and deleted). Owner rulings: three stages — **3A** whole-vault sharing by invite/accept (no
   account probing), **3B** web makeover + read-only anonymous browser links + reader (mockups and rendering approach
   at 3B start), **3C** folder/file shares in `Shared with me` + per-person filtered feed. **3A plan written**:
   `docs/superpowers/plans/2026-12-05-m3a-whole-vault-sharing.md` (10 tasks). Plan-time finding: a sync-server `user`
   kick denies that user for 300 s, so role changes use a new `user_vault` kick with no denial window.
   **Execution (subagent-driven, owner 2026-12-05): server tasks 1–3 COMPLETE** on `m3a-sharing` (not pushed):
   T1 `12e5714` schema 7 shares in the policy + editors restore versions; T2 `dba4bdf`+`5afd1fb` invitations/people/
   leave/`?include=shared` listing, `API_REVISION` 5; T3 `754b64d`+`fccf1b4` `user_vault` kicks (feed + sync server, no
   denial). Each reviewed clean by Codex Astra (T2/T3 after one fix round). Backend 1,798, sync server 70, live e2e pass.
   **Plugin task 4 COMPLETE** (`b50efd3`+`219d6dc`, Sol, one fix round): sharing contract/API, `Binding.role/ownerName/
   rescueFolder`, opening a shared vault only into an empty Obsidian vault (re-checked right before commit);
   `scripts/plugin.sh check` fully green again (1,106 passed). **Task 5 COMPLETE** (`7136ff3`+`33427ff`, Astra, one fix
   round): viewer mode — `RoleGate` on every disk→Yjs path (engine handler, `docs.ts` startup/write-back/creation
   replay), read-only editors, local-only rescue folder whose provenance survives rename chains (plugin 1,274 passed).
   Carried to Task 7: hiding write actions in Obsidian's file menus for viewers (R11). **Task 6 COMPLETE** (`abad7c8`+`14dd547`, Astra, one
   fix round): `AccessMonitor` follows role changes (editors flip read-only/editable in place, edits refused after a
   downgrade are rescued) and losing access (one persisted notice, shared files to Obsidian's trash, rescue folder
   kept, unbound); a feed 4401 on a shared binding goes through the monitor before any sign-out (plugin 1,305 passed). **Task 7 COMPLETE** (`3ea6427`..`ecd6dcf`, Sol,
   three fix rounds): "Share this vault…" dialog, people with access, invitations (poller: startup, settings, 15 min;
   resets with the service), Leave (always reaches the access-lost path, only on the live engine), viewer file-menu
   gating (plugin 1,323 passed). **Task 8 COMPLETE** (`5bc200f`+`2241b97`, Astra, one fix round): the sync server
   drops awareness whose `user.uid` isn't the pass-verified user; the plugin labels cursors from the people list and
   rebuilds a cursor whose label changes (plugin 1,341 passed; e2e green). **Task 9 COMPLETE** (`7dbb907`+`604815c`,
   Sol, one fix round): two-account e2e `tests/e2e/sharing.test.ts` (invite incl. unknown email, accept, live edits with
   server-verified names, downgrade mid-edit → rescue, removal → every connection closed ≤ 5 s, owner's own vault
   unaffected), shared helpers in `tests/e2e/support.ts`; e2e 43/43. **Task 10 COMPLETE** (`8423e05`): ADR-017,
   test-matrix §9 (deployment checks + device rows S1–S7), runbook schema-7 roll, README sharing disclosure;
   `scripts/check.sh` green (backend 1,798, plugin 1,341, e2e 43). **All 10 tasks done. Final whole-branch review
   (4 Astra area passes, reports `final-{A,B,C,D}-review.md` in the SDD workspace) found 5 Critical + ~13 Important**,
   mostly cross-task seams: upload dedupe can hand a shared editor the owner's PRIVATE blob by hash; an in-flight note
   restore can write after losing access; a remote note create can overwrite a racing local note; shutdown loses
   rescue provenance; an upgrade publishes viewer-era edits; legacy (0.4) cursors dropped; new collaborators shown as
   "Someone". **Fix wave in progress** in three sequential parts (ruling R18): P1 server+sync server (Astra), P2a
   plugin data safety, P2b plugin UI/presence/e2e — each with one scoped re-review. **P1 committed `bf42560`** (backend
   1,826, plugin 1,346, e2e 43; re-review pending). Codex 5h hit 81%, so P2a/P2b and re-reviews run on Claude Opus
   subagents (ruling R22). P1 re-review: all 5 ADDRESSED. **P2a committed `b9be94d`** (plugin data safety; 1,359
   passed; re-review: all 5 ADDRESSED, one new path closed by ruling R28 in P2b). **P1b committed `8dc93c4`** (owned
   vaults keep device labels R23; awareness identity cached per connection R24; an inactive owner's vault grants
   nothing R25; backend 1,876; re-review: all ADDRESSED, one narrow awareness_name race parked for M4). **P2b committed `e947380`**
   (2026-12-07, Opus; UI/presence/e2e + R28 resume-on-role-change refusal + R30 the `files.test.ts:504` assertion
   race; plugin 1,382 passed, e2e 43/43; the two new e2e markers added to `scripts/e2e.sh` log canaries). P2b re-review:
   all nine ADDRESSED, two minors (matrix evidence → fixed `efb44b8`; an unisolated awareness-rebind listener chain with
   no reachable trigger → parked M4). **Full `scripts/check.sh` green on `e947380`** (backend 1,876, shared 55, sync
   server 84, plugin 1,243, e2e 43, log scans clean, compose OK). **FIX WAVE ADJUDICATED 2026-12-07: all final-review
   findings addressed.** The owner then approved push, deploy and beta (2026-12-07; see "Deployed" above). Rulings
   R1–R30 are in the SDD ledger `.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/progress.md` (git-ignored;
   archived copy `/srv/dev/archives/akashic-records-m3a-sdd-ledger-20261207.md`).

## Next steps (2026-12-07, late session — read this first)

0. **State**: `main` (pushed, = origin) = `d07d193` (beta `0.5.0-beta.1`) +
   the 3A.1 fixes (`6dfa254`, `fd125e8`, `e341120`) + the approved Akashic folders design (merge of `akashic-folders`).
   The worktree is on `main`; the merged local branches `m3a1-fixes` and `akashic-folders` were deleted.
   - **0a. 3A.1 fixes → beta `0.5.0-beta.2`: RELEASED 2026-12-07** (owner approved; Release + CI green, in the
     unauthenticated releases list at once, main.js/styles.css/manifest.json digests = local build). Device-check
     defects: iPad share-dialog email field squeezed; a notice per file on downgrade/removal; Start dead after removal +
     rejoin (empty-vault check counted `.trash` and the plugin's own `Unsynced changes/`). Built by Sonnet; independent
     Codex Sol review → REJECT (5 findings) → Sol fix round 2 → Sol re-review (3 narrower findings) → Sol fix round 3 +
     one controller fix → stopped on falling severity. **Ruling F2:** a leftover rescue folder is adopted only when the
     plugin itself created it — a `.akashic-rescue` marker whose nonce matches the per-vault+device record in Obsidian
     local storage `akashic-records-rescue-folders`, exactly one case-fold match, re-proved at the commit boundary;
     anything else blocks and is named in the dialog. Notices: one per access change (batch opened synchronously in
     `changeAccess`, closed after producers drain), the claim persisted and scoped to one role transition; edit attempts
     throttled to one notice per 10 s. Gate on `e341120`: `ch run scripts/check.sh` all green (backend 1,876, shared 55,
     sync server 84, plugin 1,269 + 43 skipped, e2e 43). Ledger `.superpowers/sdd/2026-12-07-m3a1-fixes/` (spec,
     reviews, reports, progress). **Owner re-check on beta.2 PASSED 2026-12-07**; S3 (grantee upload) and S7
     (Leave) WAIVED by the owner (sharing is reworked by 3R). Ledgers archived:
     `/srv/dev/archives/akashic-records-m3a1-sdd-ledger-20261207.md` (+ the 3A one); both SDD workspaces deleted.
     Lesson: `main.test.ts` mocks `engine.bind` and the e2e drives the engine directly, so the ORDER of the host
     callbacks (`beforeApply` / `beforeCommit`) against `applyBinding` is untested by construction. Sol's round-3 wiring
     moved the emptiness check after apply, which would have refused every real bind of a non-empty shared vault; it was
     caught only by reading the engine. A regression now simulates apply's writes between the callbacks.
   - **0e. 3R-2a "sharing part of an Akashic folder" — MERGED + PUSHED + DEPLOYED 2026-12-11 (main `241d650`, prod
     `241d65094eb8` schema 9, BRAT `0.7.0-beta.1`); device check N1–N10 PENDING.** All 13 tasks done and reviewed (server nesting/split/inheritance, contracts,
     mounted roots, adoption, delete rules, Share UI, embed groups, explorer invitations, live nesting e2e, docs).
     Design ADR-019, test matrix §13 (schema-9 checks + device rows N1–N10), runbook "Milestone 3R-2a schema-9 roll",
     release notes `docs/release-notes/0.7.0-beta.1.md`. The git-ignored SDD ledger
     `.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/progress.md` holds every ruling and the deferred minors.
     Last full gate: backend 2,460, plugin 1,922 (64 skipped), live e2e 9/9 with nesting; bundle 712,245 B under the
     owner-approved 800 KB guard. **Wrap-up 2026-12-11:** final whole-branch review (two Opus areas) → final fix wave
     `c6bf35b` (+ owner ruling: the note-header Share shares only that note) → codex-astra re-reviews drove fix waves
     2 (`599d186`: group answers cover trashed companions; a copied hand-over keeps the survivor's store; durable
     `restorePending` on re-placement; survivors leave `adoptingRoots`), 3 (`10343ab`: a restored note is created
     WITH its text — the empty residue was confirmed to reach the relay, i.e. shared loss; re-placed survivors always
     start; `registry.rebasePaths` re-addresses deferred changes) and N1 (`0f1ce2b`: a deferred change whose
     destination is gone is dropped again — retention replayed stale renames onto unrelated files). Fix wave 4
     (`2fa05ef`) fixed Y1 — a PRE-EXISTING production race (reproduced on `c6bf35b`): a deferred modify read the
     disk text before DocManager startup's merged write-back and applied it stale (` remote` deleted, then re-inserted
     by a new client) — rule: ingestion reads inside the document lifecycle queue; plus N1b (drops wait for
     failed-restore roots and serialize with placements). Fix wave 5 (`bbdaada`) fixed Z1 — a pre-existing
     startup-vs-placement race (local absence only, nothing sent): placed reads wait for a move's publication and
     re-resolve once. N1c (controller, codex-sol reviewed): wave 4's replay trigger looped forever on a deferred
     ancestor rename and overlapping triggers routed one entry 3x → single-flight replay, ack-after-route, and a
     placement committing during routing's wait leaves the entry unrouted. **Known edge, PARKED (falling severity):**
     Z2 — a user delete during unfinished DocManager startup can fail a read at the current placement and poison a
     later refused-delete restore (local-only; `fixwave5-report.md`). The adoption-test 23≠16 failure first seen in
     wave 2 was Y1. Ledger `progress.md` holds every ruling. Also parked: Z1b — moves that rename on disk BEFORE telling the engine (`TreeSync.applyMount` mount-path refresh,
     an Obsidian-originated ancestor rename) register placement publication too late, so Z1's startup-read gap remains
     on those paths (local absence only; codex-sol `z1-review.md`). CI watch: the first CI run of `241d650` hung once in
     live `sync.test.ts` 'signing device B out mid-edit…' (30 s, no waitFor message); re-run green, 0/23 local runs
     with step markers; no branch change on that path (relay + auth unchanged) — unexplained. **Owner approved merge +
     push + roll + beta (2026-12-11).** Roll: stopped 12:19:07Z → healthy 12:20:08Z; archive
     `/srv/dev/archives/akashic-records-pre-3r2a-20261211` (previous tags `cb5fceda7dc6`); proof all zero; §13
     deployment rows recorded (`9ee7863`). Ledger archived `/srv/dev/archives/akashic-records-3r2a-sdd-ledger-20261211.md`
     (workspace kept until the device check passes). **POST-RELEASE DATA-LOSS FINDING (Y3, 2026-12-11) — device check
     ON HOLD:** CI then failed live nesting 'typing on B across the split lands in the nested root'; reproduced with
     every e2e container at `--cpus 0.5` (HEAD 3/10, pre-session `c6bf35b` 2/10 → pre-existing 3R-2a defect, in the
     published 0.7.0-beta.1). Root cause (traced, `.claude/spool/y3/`): typing between the editor's attach and its
     first bind ingest puts unsaved text in the bind snapshot; `bindOnce` → `engine.ingestDisk(nodeId, snapshot)`
     treats the editor snapshot as DISK text and `persistIngestBaseline` makes it the disk baseline while the file
     still lacks it (Obsidian has not saved). The split's nested root imports that baseline, `finishOnce`
     aligns (clearing the handover) and `performWriteBack` diffs the stale file against it → the typed text is
     DELETED, durably and through the relay (shared loss). 0.6.0-beta.3 has the same snapshot-as-disk bookkeeping but
     no handover/split path (0.6 refuses split roots), so devices should stay on 0.6.0-beta.3. The fix needs a design
     (a stale-file read vs an editor-ahead baseline, without duplicating the text when Obsidian later saves —
     `mergeHandoverText`'s 'saved insertion including further typing' rule is the relevant mechanism). Repro harness:
     `.claude/spool/y3/nest-loop.sh` (NEST_RUNS, NEST_CPUS). **Owner: 0.7.0-beta.1 release turned back into a DRAFT
     (BRAT lists 0.6.0-beta.3); design approach 2 approved** (`docs/superpowers/specs/2026-12-11-y3-file-behind-design.md`,
     plan `docs/superpowers/plans/2026-12-11-y3-file-behind.md`, native execution). **Y3 FIX BUILT on local branch
     `y3-file-behind`** (T1 `7527f96` store marker, T2 `e99cde5` DocManager rule, T3 `10b45db` split regression + docs +
     `docs/release-notes/0.7.0-beta.2.md`, final-review fixes `27c700e`): the note record's `fileBehind` lists the hashes
     of the file's own text and older editor snapshots; reading one is never an edit; catch-up clears it. codex-astra's
     final review found 2 Critical + 4 Important in the first version (all reproduced, all fixed RED→GREEN in one pass).
     Gate green (backend 2,474, plugin 2,015, e2e); CPU-limited nesting 30/30 before the review fixes. **Merged + pushed
     2026-12-12 (main `3505327`)**; beta.2 publishing approved by the owner (and deleting the 0.7.0-beta.1 draft), held for H1.
     **CI hang H1 ROOT-CAUSED + FIXED 2026-12-12 on local branch `h1-session-keys` (`b0a6197`, not merged/pushed).**
     Every document provider was addressed by the bare note id on the engine's shared doc socket; after a one-shot
     release, the server's late replies to the released provider (its SyncStatus ack; the Close Hocuspocus echoes back
     from `Connection.close()`) reached the next provider for the same note → it counted itself synced before it had the
     server state (stale write-back), or its session ended, it never re-authenticated, `runConnect` waited on `onSynced`
     forever and the RootRuntime change queue stalled. Pre-existing (reproduced on `c6bf35b` and `47199ba` =
     0.6.0-beta.3). Fix: `sessionAwareness: true` (address `nodeId\0sid`; the 4.9.0 server supports it, admission routes
     are released on connection close). Red test in `syncDocs.test.ts` (50 ms inbound-latency shared socket); four
     tests that probed `providerMap` by the bare id now match `provider.configuration.name` (three had become checks that
     could not fail). CPU-limited live `sync.test.ts`: 0 of 120 runs failed after the fix vs 2 of 40 for the pre-fix control at
     the same load. Evidence: test matrix §1 "CI hang H1"; traces, instrumentation patch and loop scripts in
     `.claude/spool/h1/`. Independent review (Opus subagent; Codex 5h was at 93%): fix correct, also closes a kick →
     'unchanged' → new-provider variant; regression test fails 6/6 without the fix. **Follow-ups (not in beta.2):**
     H1-F1 (server, Important): a released provider whose server route is already gone (refused auth, kick, or CLOSE
     frames queued during a reconnect backoff and flushed after) leaves a pending Hocuspocus document per session
     address; at `maxPendingDocuments` (100) the server resets that socket (4205) — every live note on it reconnects
     and re-syncs, no hang, no loss. Before the fix the orphan was keyed per note. Fix shape: in
     `installAdmissionCancellation` drop non-Auth frames to a session address whose route was released (short tombstone).
     Needs a server roll. H1-F2: a server-initiated per-document CLOSE without an akashic-close signal still leaves
     `runConnect`/`renew` waiting (only shutdown, malformed frames or a 4408 during renewal reach it) — minimal handler:
     provider `onClose` while the shared socket is Connected and `state.provider === provider` rejects the sync waiters
     so `renewalFailed` backoff takes over. H1-F3 (note): `claimAdmission` matches node + token, not the exact address.
     **Owner APPROVED (2026-12-12): merge + push + release beta.2 once CI is green; F1 next as its own server fix.**
     **Nesting e2e blocker RESOLVED 2026-12-12 (`9f349d6`):** the 5 of 9 `nesting.test.ts` failures were two TEST
     probe defects (role change, removing C: `documentClosedAt` was keyed by the full frame address `nodeId\0sid`
     while `assertDocumentClosedWithin` looked up the bare node id) and three cascades from them (the image test
     failed because outer-folder removal was skipped; delete/restore and 0.6 refusal followed). No product
     regression. Base `3505327` 9/9, branch before 4/9, after 9/9 at `--cpus 4` and `0.5` (codex-astra GPT-6.3).
     Full `scripts/check.sh` green on `9f349d6`: backend 2,474, plugin 2,016 (64 skipped), sync-shared 55,
     sync-server 88, live e2e all files (nesting 9/9), compose safety.
     **0.7.0-beta.2 PUBLISHED 2026-12-12** (BRAT pre-release from `2ffd937`; `0.7.0-beta.1` draft deleted). Its first
     Release build failed on an unhandled rejection that exposed a PRE-EXISTING race (S-R1, below); owner chose
     "release now, fix after" and the failed build was re-run on the same commit. **Next: owner device check N1–N10
     (N9 on a 0.6.0-beta.3 device BEFORE upgrading it).**
     **S-R1 (open, pre-existing on 3505327 and 0.6.0-beta.3): startup reconcile vs a mount.** DocManager's background
     `reconcileStartup` (docs.ts ~172/~503) reads a note inside its lifecycle; `TreeSync.applyMount` (tree.ts ~1558)
     renames the folder before committing the new ownership boundary (~1568) → the read rejects the shared
     `this.startup` promise: unhandled rejection, every later document operation on that manager fails until
     restart, real adoption fails at handOver. It FAILS CLOSED, and that latch is load-bearing: codex-astra showed
     catch-and-continue loses offline edits (2 reproduced cases + 5 handover tests fail). Two algorithm rewrites
     (local branch `startup-race-attempt-abandoned`, never pushed) each drew a fresh astra review of 2–3 P1 + 2 P2
     data-loss findings IN THE FIX — do not resume them. Direction (astra counter-proposal): isolate startup failures
     PER NODE — keep reconciling unrelated notes, keep each failed node's error and reject later operations on that
     node until it reconciles; allow handover of a failed-read node once the published mount shows the parent no
     longer owns it; keep transaction/write-back failures propagating; keep a background rejection observer
     (`store.nodes()` can still reject). Residual on base too: an offline edit to a note a remote rename moves during
     startup is not ingested by startup. Evidence, specs, both reviews, both attempt reports: `.claude/spool/startup-race/`.
     Under `--cpus 0.5` the full plugin suite shows contention-only failures that also fail on BASE (e.g. "grantee top
     deletion Leave" 1/6 on `2ffd937`).
     **0.7.0-beta.3 MERGED to main 2026-12-12 (was branch `beta3-n1-fixes`; final gate green at `24673f8`; round-8 full review 0 P1 and no grant-affecting finding; scoped round-9 review clean at P1/P2 for its commit) — owner N1 findings on beta.2 + rulings
     2026-12-12; owner: ship ALL of it together; S-R1 → beta.4.** Commits: `f675906` hover Share targets the hovered folder
     (was always the root, since 3R-1) + invitations checked on panel open/reveal, real `Shared with me` expand, foreground,
     reconnect, 60 s while visible (ruling: device-side; ADR-018 keeps invitations out of the account feed) + a refresh button
     on the panel Invitations section + storage bar from the account (missing with zero roots); `34c8202` an accepted shared
     FOLDER never started on a real file system ("Could not accept the invitation" although server 200/204): RoleGate listed
     the root top before its placement folder existed → ENOENT; MemoryVault answers empty, so every test passed (follow-up:
     make MemoryVault strict for missing directories); `dcba83c` linked files — embedding a file in a note the owner/manager
     shared prompts "Share {file} with the people who have {note}?" [Share] [Always] [Not now]; Always turns on setting
     "Share linked files automatically" (default off); `4a1d9f5` quota refusal refreshes account storage; `0800807` linked-files
     review round 1 (3 P1 + 3 P2 fixed). Review round 2 of 215f819..0800807: 1 P1 + 6 P2 (all linked files) → round 3 in
     progress (keep occurrence tracking per editor view, positive local syntax evidence before silent grants; astra rejected
     paste/drop correlation: no causal link in Obsidian 1.15.1). Also under `--cpus 0.5`: syncFiles "refuses every durable
     write after disposal across committed replay awaits" failed 2/2 at HEAD vs 0/2 base — treat as a possible regression.
     Full gate green at `0800807`. Evidence/specs/reviews: `/tmp/claude-1000/.../scratchpad/` (ephemeral) — copy what matters
     into `.claude/spool/beta3/`. Then: fresh full-diff astra review until clean → gate → merge/push → CI → `scripts/release.sh
     --beta 0.7.0-beta.3` → owner resumes N1–N10 (account 2 holds `templates` as editor with nothing on disk; beta.3
     startup should start it — verify a tree GET for ec933f2f in the API log).
     **beta.3 review rounds (astra GPT-6.3, reviews in `.claude/spool/beta3/astra-review-b3*.out`):** linked files did not
     converge with the silent mode (P1s 3→1→3→4) → owner ruling: PROMPT-ONLY in beta.3. Rounds 5–7 then mined the
     pre-existing sharing surface. **BETA.4 BACKLOG (pre-existing in 0.7.0-beta.2 unless noted):** (1) SERVER-SIDE grant
     precondition — split/invite/companion grants carry the expected node id + content version (and path), the server
     refuses a mismatch; closes the client→server file-swap window and r7 #1 (queued rename binds a replacement note to the
     old id during bulk changes); then bring back **Always** + "Share linked files automatically" with PER-ACCOUNT consent
     and a verified metadata baseline; (2) r7 #3 account-feed pagination can cross an account switch (bind AccountSync /
     account-scoped API instances to their generation, invalidate synchronously in setSyncState); (3) r7 P3s #6–#10
     (fail-safe lost/duplicate prompts: source rename, resolution gap, duplicate prompt after commit, metadata during a
     plugin write, direct-file dialog after a completed replacement) and r8 P3s (restored embed turned into code by
     offset-preserving fences — path stays visible; second invite after a split in the same dialog; an unrelated open prompt
     expiring a ready attachment; reconnect joining a doomed invitation check) and r9 (rename of a restored note before its
     restored index loads, with the tree publishing the new path before the vault rename → image missing from Share until
     re-index; fail-safe); (4) S-R1 per-node startup isolation; (5) make
     MemoryVault strict for missing directories (it hid the accepted-folder ENOENT); (6) H1-F1 server fix.
     Then: merge + push; CI green; then `scripts/release.sh --beta 0.7.0-beta.2`,
     delete the 0.7.0-beta.1 draft, N1–N10, 3R-2b. Known one-off live flakes, each failed once
     and passed on re-run: `files.test.ts` thumbnail-prefetch commit timeout, and "replacing the same file on both
     offline … later committer" notice. Deferred: partial group placement if a companion start fails after the lead
     is accepted. Owner ruling S1 (2026-12-10): 3R-2 ships as two betas.
     Plan (local branch
     `akashic-3r2a`, plan `docs/superpowers/plans/2026-12-10-3r2a-share-part-of-a-folder.md`, 13 tasks, beta
     `0.7.0-beta.1`, schema 9, API revision 7). **Owner ruling S1 (2026-12-10):** 3R-2 ships as two betas — 3R-2a sharing
     sub-folders/single files/notes with embeds, per-file panel People/Share, Share titled with the clicked item,
     invitations under `Shared with me` in the explorer, old-client refusal; **3R-2b** (move prompts, out-to-local as its
     own root, cross-root moves with history, *Make my own copy here*) is planned after 2a merges. Builder's calls C1–C11
     are in the plan header.
   - **0d. Panel panes + Share frame → plugin beta `0.6.0-beta.3` — PUBLISHED 2026-12-09; owner Android + iPad device
     check PASSED 2026-12-10 (G1, G2a–G2e, test-matrix §12).** Tag on `6ef9d8e`; release assets identical to the local
     build. G1: the Share dialog's empty right strip was Obsidian's 560 px `--dialog-width` frame around our 30rem
     content → the frame (`modalEl.akashic-share-modal`) fits the content, phones untouched. G2: panel sections keep their
     order (VS Code-style panes); open panes share the height by weight (`flex-grow` from `--akashic-section-weight`,
     200 ms transition, off under reduced motion); drag handles (pointer + arrow keys, bound to the pointer that started
     the drag) move weight between two open panes; open set and weights persist per device
     (`akashic-records-panel-collapsed` unchanged + new `akashic-records-panel-weights`). The panel no longer rebuilds
     its DOM on every UI change: a signed-in skeleton persists, panes refresh in place, scroll and focus (by
     `data-focus-key`) survive transfer ticks, collapsed bodies are `inert`. **Owner ruling:** the Share title names the
     clicked note/folder only in 3R-2 (in 3R-1 Share grants the whole Akashic folder). Design
     `docs/superpowers/specs/2026-12-09-panel-sections-design.md`, plan `docs/superpowers/plans/2026-12-09-panel-sections.md`,
     ledger `/srv/dev/archives/akashic-records-0.6.0b3-sdd-ledger-20261209.md`; codex-astra final review → 4 Important,
     all fixed in `cb7fce7`. Lab driver `/srv/dev/archives/akashic-obsidian-lab/drive-panes.mjs` (`DRIVER=` env on
     `lab-signed-in.sh`).
     **CI live-e2e flakes on `6ef9d8e` — FIXED (owner approved, test-only):**
     (1) `files.test.ts` "quota refusal…": the server allows 60 `GET /v2/storage` per minute per device session; the
     suite's shared device A session makes ~67 in ~13 s and crosses the limit right where that test (18th of 20) ran.
     A 429 on the forced storage refresh after `onResume()` leaves the upload quota-parked (the plugin retries storage
     with backoff, but the window lasts ~60 s) → the 10 s `waitForFile` failed. Reproduced deterministically by
     exhausting A's budget before quota restoration. Fix: the test runs first in the file. A fresh session for it is
     not possible: the owner email's 3-codes-per-15-min budget is already spent by A, B and the admin browser.
     (2) `roots.test.ts` "note edits converge while a 50 MB file transfers": a single `engine.attach` landed while a
     root runtime was briefly not accepting work (restart/catch-up); the plugin's editor binding retries such attaches,
     the test did not. Not reproduced locally (4 full-file runs, ready at file arrival every time); fixed by an
     `attachLive` helper that retries only on `Sync engine is not running` and logs `attach retried: root … is <state>`
     so a future CI hit shows the state. Proven with an injected transient failure (old: fails; new: passes).
     Every e2e run still logs ~6–7 storage 429s near the end of `files.test.ts` (budget, not a bug); a storage-sensitive
     assertion added late in that file will hit it.
   - **0c. 3R-1 fixes → plugin beta `0.6.0-beta.2` — MERGED into `main` + PUSHED 2026-12-09 (owner approved merge,
     push and beta); BRAT `0.6.0-beta.2` tagged from this commit; owner Android+iPad rows F1–F8 (§11) owed.** The owner's 3R-1 device check (2026-12-09): "tests pass" (server evidence: R1, R5 and part of R10 evidenced;
     R2–R4 and R6–R9 left no server trace; test-matrix §10) plus 9 UX findings. Owner chose a plugin-only fix beta now; the
     panel's per-FILE People/Share moves to 3R-2 (needs the split). Design `docs/superpowers/specs/2026-12-09-3r1-fixes-design.md`
     (+ mockups, canvas https://claude.ai/artifact/1d2XgwHQAK8HQjpKbLGj83), plan `docs/superpowers/plans/2026-12-09-3r1-fixes.md`.
     F1 Make it Akashic again (two-phase include into the SAME root; keeps the vault-wide reservation until complete; refuses
     while a Make-local delete is unsent; rename-rebased; per-item recovery isolation; view-only rollback), F2 phone note
     actions via `ItemView.addAction`, F3/F5/F6 collapsible docking panel + accent Share + icon account bar, F4 person access
     menu (busy-guarded), F7 explorer badge column, F8 Google-Docs-style Share dialog (owner first). Subagent-driven (Astra on
     F1, Sol on UI), every task reviewed, Astra two-area final review + one fix wave + Astra re-review. Real-Obsidian proof:
     signed-in lab `/srv/dev/archives/akashic-obsidian-lab/lab-signed-in.sh` (control vs branch, desktop + 390 px phone;
     test-matrix §11). **Parked:** A4 differing-kind `name_taken` keep-both (generic TreeSync path, pre-existing);
     gate log noise. N1 (stale role after a failed People refresh) and the person-row font nit were FIXED before merge
     (owner: fix first). Full `scripts/check.sh` green on merged main (backend 1,984, plugin 1,633, sync-server 87, live
     e2e). SDD workspace `.superpowers/sdd/2026-12-09-3r1-fixes/` (git-ignored) kept until the device check passes.
     **Next:** owner Android+iPad rows F1–F8 (§11); then 3R-2 (incl. per-file People/Share in the panel).
   - **0b. 3R-1 "Akashic folders" — DEPLOYED 2026-12-09; BRAT beta `0.6.0-beta.1` PUBLISHED; owner device check owed.**
     main `96b6923` pushed (CI green on `cb5fced`); prod `knowledge-api` + `akashic-sync` `cb5fceda7dc6`, schema 8
     (stopped-stack migration proof exit 0; backup `/srv/dev/archives/akashic-records-pre-3r1-20261209`); gateway
     unchanged; §10 deployment checks recorded. Beta `0.6.0-beta.1` (tag on `96b6923`; main.js/styles.css/manifest.json
     identical to the local build; notes from `docs/release-notes/0.6.0-beta.1.md`). The final four-area review's
     cross-task defects were all fixed before merge (contracts in ADR-018). **Next:** the owner's Android + iPad device
     check, `docs/test-matrix.md` §10 rows R1–R10 (incl. a device still on 0.5.0-beta.2 for the old-client row and the
     signed-in UI against the approved mockups); the controller records server evidence per row. SDD workspace
     `.superpowers/sdd/2026-12-07-3r1-akashic-folders/` (git-ignored) is kept until that passes; ledger copy
     `/srv/dev/archives/akashic-records-3r1-sdd-ledger-20261209.md`.
     **Deferred (follow-up/M4):** registry scans on every UI signal; detached
     explorer `rowEvents`; fresh-vault server line + account-bar glyphs; test log noise; "pinned" wording; an
     interrupted reservation move may leave an extra (fail-safe) exclusion; deletes within 250 ms of unload are
     discarded (restored from the server next start).
1. **Owner device check for 3A** — done 2026-12-07 (owner: "tests pass"; gaps above). Original row text:
   test-matrix §9 rows S1–S7 on beta `0.5.0-beta.1`, Android + iPad (Windows and
   iPhone skipped by ruling). Needs the owner plus a second active account (e.g. the `Zedong Lin` member) signed in on
   the other device. Collect server evidence per row (ids, counts, statuses, audit actions only). The SDD workspace
   `.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/` is kept until the check passes (any device-check fix starts
   from its rulings R1–R30), then delete it.
   **Verify command (whole tree):** `ch run scripts/check.sh` (backend, plugin, sync server, live e2e, compose).
   Then: milestone **3B** (web makeover + read-only anonymous browser links + reader; mockups and the server-vs-browser
   rendering approach are settled with the owner at 3B start), **3C** (folder/file shares in `Shared with me` +
   per-person filtered feed), and milestone 4 hardening/go-live including the parked 2B/2B.1/2B.2/3A items.
2. If devices hit the tunnel flakiness (S6), consider cloudflared `--protocol http2` (shared ingress: needs the
   owner's approval).

## Gotchas

- On the author's server, never run repo code on the host: `scripts/*.sh` wrap everything in containers (CI
  runs the same scripts). The worktree is mounted read-only for backend tests.
- A group-only umask leaves files 0660 on that server. The backend Dockerfile's `chmod -R a+rX` is
  load-bearing, and new files read by containers (e.g. `.github/`) need `a+r`.
- **TypeScript is pinned to 6.0.3, not 7**: typescript-eslint (and so Obsidian's lint rules) can't use the
  native TypeScript 7 compiler. Lint runs from the **repo root** so it also checks the root manifest, LICENSE
  and package.json.
- `manifest.json` and `versions.json` live at the **repo root** (the directory reads them there).
  Stable `scripts/release.sh x.y.z` bumps them together with `plugins/core/package.json`; beta
  `scripts/release.sh --beta x.y.z-beta.N` leaves all three untouched. The release workflow requires stable tags
  to equal the root manifest and beta tags to equal the packaged manifest.
- pnpm 12 refuses unapproved install scripts; `allowBuilds: {esbuild: false}` is deliberate.
- Starlette 1.10 wants `httpx2` for its TestClient. pytest runs with `filterwarnings=error`.
- vitest: `beforeEach(() => mock.mockReset())` returns the mock, which vitest then runs as **teardown**. Use braces.
- `requestUrl` can't be aborted: cancel/timeout settle state immediately and ignore late responses (ADR-004).
- Obsidian typings are pinned to `minAppVersion` (1.11.4) on purpose (ADR-005). Raising the floor means
  bumping both, plus `versions.json`.
- The plugin's default clock uses `window` timers (popout-safe, per Obsidian's lint), so code running under
  Node must pass its own `Clock`.
- Contract change checklist: `docs/api-contract.md` § "Changing the contract".
