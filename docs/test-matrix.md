# Test matrix — Phase 0

Legend: ✅ passed (evidence recorded) · ✅ owner: the owner reported it passing (2026-12-01), with no per-step record · ❌ failed · ⏳ not yet run · — not applicable. A device test is marked ✅ only
after someone has performed it on that device. Never record tokens in this file or in screenshots.

## 1. Automated (run on cvms02, in containers)

### No-trace access loss · ADR-020 (2026-12-14)

[ADR-020](decisions.md#adr-020) supersedes earlier rescue, recipient trash and bundle assumptions.
For beta.4 the owner’s 2026-12-23 Stop decision supersedes ADR-020’s shared Stop behavior. **Stop syncing**
leaves all vault contents in place and ends sync on this device, including offline. Revocation, Leave and
owner trash still follow their access-loss rules.
The earlier runs below remain historical evidence. §14 tracks the separate roll and device checks.

| Check | Observed result |
|---|---|
| Beta.4 Stop and access-loss recovery | Four regressions failed on `51bba96` and passed after B1. Restoring the Stop sweep deleted `A/Private.md` again. Stopping a parent with an unlocated foreign placement or a file at a mount’s old address retires the hierarchy. After interrupted revocation, the original tracked note is removed while a rejected replacement folder and its private contents survive. |
| Task 20 final gate | `ch run scripts/check.sh` passed on the first run (439.5 s). Backend 2,541, sync-shared 55, sync-server 100 and plugin 2,837 passed. Obsidian lint 0 errors, TypeScript, build, package and release checks passed. The 69 tests skipped in the unit phase ran live, 69/69 passed. Both log checks, Compose config and both safety checks passed. Ended with `all gates passed`. |
| Bundle guard | Owner ruling 2026-12-13, `7f4b2c6`. Limit **900,000 B**. Packaging accepts 899,999 and rejects 900,000 (6/6). Task 20 measured **856,148 B** for both built and packaged `main.js`, byte-identical. |
| Task 20 full constrained live gate | `ch run "E2E_CPUS=0.5 scripts/e2e.sh"` passed all 69 cases across six suites in 137.9 s. Both service log checks passed. |
| Task 19 full live gates | First unrestricted run failed owner trash in `roots.test.ts` (closed IndexedDB handle). Use fresh non-legacy test handles as in production. Restored roots 12/12, then unrestricted 69/69 and three full `E2E_CPUS=0.5` runs 69/69 each. |
| Task 19 load regression | Under 0.5 CPU, sharing + nesting failed at run 29 of 30, then 2/10 more. Both downgrade and removal missed the 5 s kick bound. Sharing alone had 0/8 failures. Pristine `a7a2a4f` had 0/10 combined failures at the same limit with the same bound. |
| Task 19 diagnostic runs before the fix | At `c6b2a8d`, **2/48** completed sharing + nesting runs at 0.5 CPU missed the 5 s bound (one clean pass plus 45 passes and two failures with tracing). Sharing failed once on removal alone and once on both downgrade and removal. Nesting passed throughout. Excluded one further attempt (exit 2). Both suites passed, but editing the runner during execution caused a Bash syntax error before the log checks. |
| Fix `2ebebef` | Synchronous invalidation detached the last provider before the relay matched its kick. The per-document Close released the route but left the empty transport open. Close the empty socket immediately and preserve other sessions. Unrestricted 69/69, **35 consecutive** `E2E_CPUS=0.5` sharing + nesting passes (20 + 15 = 35/35, exceeding T19-L's 30/30 target for these two suites). |
| Notice capture `a872b46` | Count caller notices too. Three further 0.5 CPU sharing + nesting runs passed 19/19 each and the full unrestricted run passed 69/69. |
| Timing triage | Invite revalidation in `main.test.ts` failed about one in three isolated runs on both base `a7a2a4f` and head. Zero-root storage refresh failed 1/6 constrained on head and 0/6 on base. Awaiting the second storage call fixed the new test timing issue in Task 15. |

#### Mutation evidence

Each row gives the observed failing test or focused test selector and the passing result after restoration at
that step. Counts apply to that selection or the named wider run. Round numbers follow the task number.
Superseded and reverted experiments are evidence of the failure mode only.

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 1 Compare only state vectors after Leave store | Leave flush repeats its store for a deletion without a newer editor version | 1 failed, deleted character remained (`abc` vs `ac`) | 2 passed |
| 1.1 Compare vectors in preceding-store dirty check | Leave flush persists an editorless deletion during a preceding ordinary store | 1 failed, same stale text | 5 passed |
| 2, 2.2 Record coverage after already-held skip | `same_recipient_second_lead_records_coverage` | One supplier instead of two in both runs | 1 passed, later 167 suite passes |
| 2.1 Empty acceptance groups (superseded design) | `colliding_member`, `accept_collision`, `accepting_a_standalone_file` | 9 wrong or missing group assignments | 9 passed |
| 2.2 Mark displaced invitation independent | `accepting_a_standalone_file` | 2 failed, effective survivor still a companion | 167 suite passes |
| 2.2 Skip coverage merge | `overlapping_selections_follow_both_survivors` | 2 failed, edges still on waiting shares | 167 suite passes |
| 2.2 Suppress other suppliers | Same, both ending orders | 2 failed, attachment returned with a live supplier | 167 suite passes |
| 3, 3.1 Ignore other active covering grants | `second_note_keeps_the_image_until_the_last_covering_grant_ends` | Both orders removed image at first removal | 2 passed each time |
| 3 Count an ending supplier as live | `ending_companion_cannot_keep_its_own_attachment_active` | 1 failed, attachment visible | 3 passed |
| 3.1 Skip inherited companions | `companion_inheritance`, `leaving_a_note_ends_direct` | 4 failed, direct access lingered | 4 passed |
| 3.1 Seed support from every active supplier | `reciprocal_companions`, `outside_companion` | 3 failed, cycle or hidden source kept access | 4 passed |
| 3.1 Match by vault instead of share id | `removing_an_image`, `leaving_an_image` | 2 failed, stale coverage reached new grant | 2 passed |
| 4 Commit membership before flush | `leave_flushes_live_nested_notes_before_membership_and_kicks`, `leave_store_failure_keeps_membership_and_all_companions` | Callback saw left (500 vs 204), three 503 cases changed rows and audits | 4 passed |
| 5, 5.1 Clear generation unconditionally | An old acknowledgement cannot clear the next local update | 1 failed, late A erased B | Store 43 then 47 passed |
| 5.1 Omit transaction abort | Aborts queued writes when a later request throws synchronously | 1 failed, committed node after clone error | Store 47 passed |

**Note generations, replay and status.** The first four controls were repeated through Task 6 rounds 1–5.
Restored selections passed 8, 16, 12, 14, 22 and 13 respectively. Round 4 is the retained design. Task 20
reran the four controls on the integrated tree (8 passed).

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 6 Mark received updates local | Received-only update never becomes pending | One durable upload row | 8 passed |
| 6 Clear on initial sync | Retired-provider A/B and concurrent closed replay | 2 failed, B or closed generation missing | 8 passed |
| 6 Ignore `fileBehind` during inventory | Legacy logs are quiet unless disk differs | 2 failed, actual file and older snapshot both signalled pending | 8 passed |
| 6 Drop generation before adoption | Unacknowledged editor update follows the split | Nested generation absent | 8 passed |
| 6.1 Disable queued-create check | Delayed create | Refused as incomplete upload | 16 passed |
| 6.1 Ignore refusal and outstanding work | Omitted pass | Hook resolved unexpectedly | 16 passed |
| 6.1 Trust unmarked cache text | Mixed legacy log | Empty pending set | 16 passed |
| 6.1 Skip live claim rollback | Failed live attachment | Retry suppressed | 16 passed |
| 6.1 Rethrow per-note inventory error | Other note attachment | File busy stopped startup | 16 passed |
| 6.1 Skip missing file replay | Deleted top | Offline text missing on relay | 16 passed |
| 6.1 Invoke retries from timers directly | Replay worker bound | 9 workers exceeded 4 | 16 passed |
| 6.2 Keep old baseline | Rename during legacy acknowledgement | Local suffix doubled | 12 passed |
| 6.2 Queue revocation behind pending exchange | Revocation during legacy acknowledgement | Replay slot never freed | 12 passed |
| 6.2 Release one-shot only on success | Failed legacy receipt | Provider stayed registered | 12 passed |
| 6.3 Omit durable receipt on invalid path | Delayed rename retry and restart | Local suffix doubled in both | 14 passed |
| 6.3 Disable closed replay on failed write-back | Same-manager retry | Remote prefix missing | 14 passed |
| 6.3 Apply stale stats unconditionally | Store path/revision receipt | Wrong mtime and size | 14 passed |
| 6.3 Skip pre-replay disk reconciliation | Racing rename after receipt failure | Remote prefix doubled | 14 passed |
| 6.4 Omit legacy upload id | Blocked-pass restart | No durable generation | 22 passed |
| 6.4 Skip local matching receipt during upload | Mixed log and blocked-pass restart | Both retained old baseline | 22 passed |
| 6.4 Skip closed write-back reconciliation | First receipt failure after rename | Old hash remained | 22 passed |
| 6.4 Clear reconciliation before retry | Repeated write-back failures | No second retry | 22 passed |
| 6.4 Skip ordinary ingestion obligation | Cache missing edit | Remote prefix absent | 22 passed |
| 6.4 Wait for awareness alone with existing provider | Saved-editor adoption | Both immediate Yjs checks failed | 2 passed with identity wait |
| 7 Use only mtime | Changed mtime, interrupted download, received logs and placeholders | 3 spurious entries and a real edit missed, 4 then 6 and 6 failures | 11, 16 and 18 collector passes |
| 7 Count queue rows | One id with edit, rename, move and upload | Count 2 vs 1 in all rounds | 391, 407 and 566 suite passes |
| 8 Omit cleared badge removal | Pending note or attachment, badge move and rename | 3 failed, stale upload icon remained | 413 passed |

<details>
<summary>Reverted persistence experiments (Task 6 round 5 and Task 6b)</summary>

These passes precede reverts `0c9a266` and `5b6358e`. The last 6b run covered 3,164 injected failures.
Review still found independent edits lost through text overlap and consumed evidence recreated on reload.
The matrix and recovery code were reverted together. See ADR-020 for the remaining faults. S and F identify
the report's scenario and fault, R an intervening disk edit.

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 6.5 Separate generation from receipt | Delayed tree rename | Repeated suffix | 13 passed |
| 6.5 Append before baseline transaction | Cleanup after abort | Orphan upload | 13 passed |
| 6.5 Mark reconciliation after settlement | Network reset | Stale closed file | 13 passed |
| 6.5 Apply staged baseline early | Detached snapshot after rejection | Baseline bytes changed | 13 passed |
| 6.5 Ingest unchanged hash against newer cache | Offline replay | Local suffix lost | 13 passed |
| 6b Write captured node at ingestion | S2×S6 rename | Revision reverted in both modes | 14 passed |
| 6b Force no-op generation | S8 applied deletion | Both attempted an upload | 14 passed |
| 6b Clear reconciliation before replay | S2/S5 F6 held acknowledgement | Both missed obligation | 14 passed |
| 6b.1 Omit empty baseline | S4 late hook F4 R | Missing empty update | 280 passed |
| 6b.1 Replace known baseline on empty log | S4 F2 R restart | Only draft survived | 280 passed |
| 6b.1 Infer placeholder from size alone | S4 F1 R restart | Draft replaced remote text | 280 passed |
| 6b.1 Omit post-write journal | S2/S5 F5 R restart | Remote duplicated or deleted prefix returned | 280 passed |
| 6b.1 Retain completed write | S2/S5 F5 R next edit | Journal remained | 280 passed |
| 6b.1 Drop journal on tree refresh | S4 late hook F5 R | Text doubled | 280 passed |
| 6b.1 Skip editor ownership | S1 F3 and S5/S6 | Manager wrote editor-owned file | 280 passed |
| 6b.1 Exclude live editors from save recovery | S5 during S1 F1 retry | Local suffix doubled | 280 passed |
| 6b.1 Require tracked shared save | S3 F1 R and S5/S6 | Local edit duplicated | 280 passed |
| 6b.1 Omit reset cleanup | Engine downgrade before download | Private bytes remained | 1 passed |
| 6b.2 Remove open-editor fallback | S5/S1 F1 retry | Local suffix doubled | 307 passed |
| 6b.2 Merge untracked exchanges | S3/S5 cached overlap | Independent punctuation lost | 307 passed |
| 6b.2 Merge against post-connect state | S2/S5 tracked suffix | Independent insertion lost | 307 passed |
| 6b.2 Skip rejected-save journal | S3 F1 R observed save | Both missing Yjs evidence | 307 passed |
| 6b.2 Back off first failed root read | S3 F1 R retry | Duplicate suffix | 307 passed |
| 6b.2 Clear reconciliation on failed release | S1 after close F4/F5 | False reconciliation signal | 307 passed |
| 6b.2 Skip initially live observations | S1 after close F4/F5 | Zero stale-file observations | 307 passed |
| 6b.2 Wait on failed incoming append | S5/S1 F1 restart | Local suffix doubled | 307 passed |
| 6b.2 Preserve only byte arrays on refresh | S3 F1 R restart | Disk and relay duplicated text | 307 passed |
| 6b.2 Drop save on local append rejection | S5/S1 F1 retry | Local suffix doubled | 307 passed |
| 6b.2 Substitute ownership for generation | S1/S5 open editor | Lost punctuation | 307 passed |
| 6b.3 Omit matching editor journal | S1/S5 F1 receipt after acknowledgement | Saved state missing | 942 passed |
| 6b.3 Skip pre-connect snapshot | Tracked suffix F1 | Duplicated insertion | 942 passed |
| 6b.3 Skip write-back journal | S2/S5 F5 R | Deleted prefix returned | 942 passed |
| 6b.3 Consume snapshot on any receipt | S1/S5 older receipt | Suffix doubled | 942 passed |
| 6b.3 Skip journal identity recovery | S1/S5 interrupted append | Lost local edit or observation | 942 passed |
| 6b.3 Omit atomic editor snapshot | S1/S5 after acknowledgement | State missing | 942 passed |
| 6b.3 Drop shared save on tree refresh | Tracked F1 append and receipt | Cached suffix evidence missing | 942 passed |

</details>

**Exact removal, survivor relocation and role changes.** Task 11 replaced the early reusable move
checkpoints with a single locked operation and an in-place sweep. Combined mutations are labelled as such.

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 9 Ignore hidden occupancy in memory | Reoccupied and unindexed directories, placed boundaries | Nonempty removal resolved, 3 then 4 and 4 failures | 102, 108 and 114 passed |
| 9 Ignore physical files in emptiness check | Exact empty directory and non-syncable child | 2 premature rmdir calls each run | 102, 108 and 114 passed |
| 9.1 Retain failed removal marker | Stale-index folder and failed file deletion | 2 genuine deletes tagged as echoes | 108 passed |
| 9.2 Drop receipt during existence check | Delayed folder deletion in router | Spurious topDeleted | 114 passed |
| 9.2 Omit shared in-flight removal | Overlapping deletion, reentrant listing and index error | 3 failed, lost marker and diverging outcomes | 114 passed |
| 10, 10.1 Claim existing parents | Never claims a pre-existing Shared with me, group or race winner | False provenance, later two attempted claims | 1 passed each |
| 11, 11.1, 11.4 Discover only mounts | Folded containment and failed separately held survivor | Independent placement missed, 2, 4 and 11 failures | 4, 7 and 14 passed |
| 11, 11.1, 11.4 Continue without failed-move protection | Failed separately held survivor and interrupted relocation | Missing protected paths, 3, 4 and 1 failures | 4, 7 and 14 passed |
| 11.1 Skip visibility protection | Immediate regrant | New location missing | 7 passed |
| 11.1 Accept any matching destination kind | Unrelated destination restart | Both protections missing | 7 passed |
| 11.1 Skip final fallback provenance check | Replacement during empty listing | Replacement gone | 7 passed |
| 11.2 Omit contradicted phase | Both-absent restart | 8 failed, false completion | 10 passed |
| 11.2 Allow stale renamed checkpoint | Interrupted evidence write and competing registry | 2 failed, unsafe completion or checkpoint error | 10 passed |
| 11.3 Republish saved destination by kind | Source returned during sweep | Unrelated destination adopted | 4 passed |
| 11.3 Rebuild publication from endpoints | File mid-walk | Relocated file deleted | 4 passed |
| 11.3 Reuse claimed move | Competing recovery at selection | False completion | 4 passed |
| 11.4 Sweep parent first | Alternating chain | 8 failed, cleanup incomplete | 14 passed |
| 11.4 Walk vacated source | Returned survivor source | Parent reported complete | 14 passed |
| 11.4 Rebase swept entries | In-place child reservation and alternating chain | 3 failed, original records changed | 14 passed |
| 11.4 Ignore fresh regrant | Regrant before sweep | Reported gone | 14 passed |
| 11.5 Let cleared id mask live registration | Registered root at cleared path | Reported gone with no protection | 1 passed |
| 12 Allow normal ingestion as soon as writable | Viewer-era difference never publishes after upgrade including undo | Private editor text replaced shared text | 1 passed |
| 12.1 Same plus delete reset count | Viewer-era difference and interrupted downgrade claim | Private text and missing notice (2 failures) | 2 passed |
| 12.2 Clear reset early, skip destination protection and use stale kind | Upgrade drain, protection write and stale creation | 10 failed, missing reset, unsafe rename and deleted child | 11 passed |
| 12.3 Stamp new editor work viewer and bypass placed kind | Handover attachments and placed note | 6 failed, lost or reverted bytes and invalid path | 15 passed |
| 12.4 Disable admission stamps, copy previous id only and exempt disk receipts | Suspended modify, adoption, viewer replacement and remote collision | 12 failed, old or missing bytes, viewer create and blocked path | 19 passed |
| 12.5 Invert restoration guard | Remote create at former too-large path on upgrade retry | 6 failed, lost bytes or unexpected success | 12 passed |

**Reconnect, cleanup and ownership.**

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 13, 13.1 Omit post-token guard | Token refresh cannot release a retired request and cancellation waits | Retired initial and 401 sends escaped, including two cancellations | 767 then 774 suite passes |
| 13, 13.1 Remove disconnect listener | Reconnecting a shared socket cannot replay its old provider queue | 4 physical sends before authenticated confirmation | 767 then 774 passed |
| 13.1 Use base provider | Two-root retired session on shared socket | Type 0 and 7 frames escaped | 774 passed |
| 13.2 Skip deferred live attachment | Root starting with an open note | Document null after backoff | 567 passed |
| 14 Count every nonempty Yjs log | Received-only removal clears the complete placement and reports zero | False suffix for one discarded change | 1 passed each round |
| 14 Report claim success without saving | Restart after claim and after display | Both saw noticeClaimed false, allowing repetition | 2 passed each round |
| 14.2 Compare old synced hash instead of exact baseline | Live pending owner edit | Trash lacked latest edit | 5 passed |
| 14.2 Trust revision without read-back | Restricted replacement after write | Private bytes reached trash | 5 passed |
| 14.2 Skip Stop check on survivor startup | Stop queued during group regrant | Stop lost | 5 passed |
| 15, 15.1 Always trash | Remote file deletion follows ownership with pending upload | Manager, editor and viewer all saw trash calls | 4 passed each |
| 15 Drop whole-root snapshot | Owner root trashed on another device, failed append | Unsaved suffix missing | 4 passed |
| 15 Drop individual snapshot | Individual owner note delete keeps newest text, failed append | Unsaved suffix missing | 3 passed |
| 15.1 Check only recorded placeholder collisions | Shared move and removal with missing attachment | Private destination disappeared | 1 passed |
| 15.1 Return no owner text | Individual and whole-root failed append | Both lost typing | 7 passed |
| 15.2 Trust uninitialized claim | Omitted-grant owner trash and snapshot map | 3 failed, empty text admitted | 3 passed |
| 15.2 Delay child commits | Cleared child path, feed and relist | Both kept row and stalled at replacement | 3 passed |
| 15.2 Ignore durable attempt | Interrupted child commit | Two permanent deletions | 3 passed |
| 15.2 Skip second size check | Second stat failure before sealing | Premature seal | 6 passed |
| 15.2 Skip seal cancellation | Stat failure during seal | Stop journal retained id | 6 passed |
| 15.2 Merge stale seals | Cancelled pre-delete seal | Second connection revived seal | 2 passed |
| 15.3 Mark before hook | Transient hook failures and unstable reads | 4 failed, blocked replay or armed rows | 9 passed |
| 15.3 Cancel without waiting for write | Delayed download | Bytes remained after commit | 9 passed |
| 15.3 Sample presence before hook | Immediate and delayed download | 4 failed, bytes remained | 9 passed |
| 15.3 Skip placeholder checkpoint | Replay over replacement | Both replayed unsafely | 9 passed |
| 15.3 Resume marked transfer | Restarted manager | Both ranges requested | 9 passed |
| 15.4 Ignore initial identity without transfer | Replacement during preparation | 4 private files reached deletion | 28 passed |
| 15.4 Disable unused-attempt recovery | Delayed deletion events | 5 failed, removals stranded | 28 passed |
| 15.4 Omit absence record | Child commit failure | Replay deleted new occupant | 28 passed |
| 15.4 Ignore download receipt hash | Same-size replacement | Different file deleted | 28 passed |
| 15.4 Drop transfer receipt | Both legitimate download timings | Both classified as replacements | 28 passed |
| 15.5 Arm before adapter guard | Individual index disagreement | 3 failed, marked or unverified child | 3 passed |
| 15.5 Disable unused attempt cancellation | Disposal during placeholder checkpoint | Restart blocked by armed row | 3 passed |
| 15.5 Ignore recovery revision | Same-stat replacement with failed fileStates | Replacement vanished | 3 passed |
| 15.5 Persist retry after observed change | Same-stat replacement during checkpoint | Row lost and replay deleted replacement | 3 passed |
| 15.5 Drop forwarded delete guard | Disposal during placeholder checkpoint | Placeholder removed before checkpoint | 3 passed |

**Leave, migration and live controls.** Task 16 repeated both mutations through round 3.

| Task and mutation | Failing regression | Observed RED | Restored GREEN |
|---|---|---|---|
| 16 Restrict scope to lead | Acknowledged note and nested commit, missing upload bytes, late edit | 3 failed, missed nested work and separately placed companion | 3 passed each run |
| 16 Use persistence counts for readiness | Same three Leave drains | No progress calls after local persistence settled | 3 passed each run |
| 17 Bypass Leave anyway | Blocked Leave needs explicit Leave anyway | 4 failed, unintended Leave or lost warning | 7 passed |
| 17 Ignore pending lead | Kick before HTTP reply from top and panel, crash recovery | 3 removal messages instead of Leave | 7 passed |
| 17.1 Make readiness validation always return true | Late vault, disk, marker, metadata and consent changes | 6 failed, stale POST or missing second warning | 12 passed |
| 17.1 Drop pending events | Placement after failed Leave, fresh grant or role after success | 4 failed, no reconciliation | 12 passed |
| 17.1 Omit snapshot version guard | Departed root during or between snapshot passes | Both restarted old grant | 12 passed |
| 17.2 Reuse pre-marker listing | Supplier switch and offline listing | One warning or premature POST | 9 passed |
| 17.2 Skip quota version | Disk-only quota replacement | 2 failed, consent reused | 9 passed |
| 17.2 Require null parent | Nested root without held parent | No move | 9 passed |
| 17.2 Drop pending placement checks | Role event during move | Old placement reapplied | 9 passed |
| 17.2 Ignore queued local intent | Queued placement and rename | Both moved incorrectly | 9 passed |
| 17.2 Hold placement queue through HTTP | Other root rename | No operation before reply | 9 passed |
| 17.3 Ignore pending publication at read | Ordinary page, targeted snapshot and reset | 3 stale or missing reads | 6 passed |
| 17.3 Refresh only on failure | Acknowledgement and targeted reconciliation | Both kept stale placement | 6 passed |
| 17.3 Require deferred marker even on failure | Failed publication settles during page | Lost rejection | 3 passed |
| 18 Reinstate F2 blocker exemption | Old rescue folder and marker are ordinary occupants | Unsynced changes missing from blockers | 1 passed |
| 18.1 Exempt blocker and stop on exact migration miss | Ordinary, case-renamed viewer/editor and ambiguous path | 4 failed, private data deletable or routed to share | 4 passed |
| 18.1 Invert journal filter and omit reset validation | Legacy reset and preservation reservation cases | 8 failed, invalid resets accepted or reservations lost | 8 passed |
| 19 Run new sharing assertions on base | Downgrade and removal | 2 failed, rescue files remained | 5 sharing passed on branch |
| 19 End only lead | Removing recipient from note with image | Image grant remained | 14 nesting passed |
| 19 POST immediately on consent | Last upload and other offline device | 2 failed, POST before progress and wrong notice | 14 nesting passed |
| 19 Omit Leave flush | Relay-acknowledged text before 204 | Initially 14 passed falsely on last disconnect. With owner attached, 1 failed twice, backend still held baseline at 204 | 14 nesting passed |
| 19 Ignore sweep protection | Failed relocation keeps directly granted sub-folder | Original path missing | 14 nesting passed |
| 19 Request pass before startup access check | Both offline reconnect cases | 2 early pass requests observed across cases | 14 nesting passed |
| 19.2 Duplicate caller notice after postLeave | Last upload and offline-device Leave | Both saw two notices | 14 nesting passed |
| 19.2 Add unattributed duplicate and separate installation probe | Downgrade attribution | 1 failed, unattributed notice. Other installation stayed separate | 5 sharing passed |
| 20 Replace Android pending result with a dash | §14 exact device table comparison against brief | Exit 1, Stop syncing row differed | Exit 0, all eight rows match |

**Area B final review (2026-12-14).** Each mutation ran separately in Docker. After the final
restoration all 1,248 tests in the ten covering suites passed, including the multi-root Leave cases.

| Mutation | Failing regression selector | Observed RED |
|---|---|---|
| B1 Ignore a confirmed baseline when the update log is empty | `independent insertions` | 1 failed, only the local insertion reached the relay |
| B2 Skip missing captured text | `captured disk text` | 2 failed, the verified edit stalled and the unverifiable one lacked a blocker |
| B2 Accept captured text without a baseline | `captured disk text` | 1 failed, the relay accepted the unverified edit |
| B3 Derive transfer progress from the winning badge | `held commit as progressing` | 1 failed, zero progressing during the commit |
| B4 Keep stale size refusals after disk verification | `smaller replacement without` | 2 failed, both replacements stayed too large |
| B4 Apply the attachment limit to notes | `keeps a note refusal` | 1 failed, the blocker disappeared before consent |
| B5 Authorize overwrite by size and mtime alone | `same-stat modification reported` | 1 failed, remote bytes replaced the edit |
| B5 Omit the comparison before allocating the download buffer | `no read fits beside` | 1 failed, the download never replaced the unchanged destination |
| B6 Accept a read pass for writable startup | `rechecks a downgrade during startup` | 1 failed, the relay saw a pass before the recheck |
| B6 Ignore the relay's read-only scope | `rechecks a downgrade during startup` | 1 failed, the role stayed editor |
| B7 Omit the closed note blocker | `blocks a refused closed upload` | 1 failed, the refused generation counted as progressing |
| T6/6b-C(b) Append before the receipt transaction | `failed ingestion baseline` | 3 failed, two partial commits and a doubled suffix after restart |
| T12 Skip the oversized receipt digest comparison | `binds an oversized admission` | 1 failed, two upload starts for viewer bytes |
| T12 Accept an oversized receipt without a digest | `only metadata survived` | 1 failed, the interrupted upgrade completed without proof |
| T12 Sweep before the viewer checkpoint | `silent replacement`, `rejects a viewer replacement at` | 2 failed, silent replacements reached writable admission |
| T12 Recreate a conflict copy directly during viewer recovery | `rejects a viewer replacement at` | 3 failed, smaller, same-stat and checkpoint replacements survived or started uploading |
| T12 Skip the tracked conflict destination check | `editor file when a remote create` | 1 failed, recovery accepted a replaced tracked copy |

No-trace access, Task 19 (2026-12-14). A feed revocation can detach the last document provider before
the relay finds it. The engine closes the empty WebSocket synchronously while the new access listing is pending.
Both focused tests passed with the guard in place.

| Kick handling mutation | Failing regression | Result |
|---|---|---|
| Leave the empty engine socket open after feed revocation (`c6b2a8d`) | `syncEngine.test.ts` → `a feed kick closes the last document socket before the access listing settles` | 1 failed, 1 control passed. The provider map was empty but the physical socket was still OPEN. |
| Close the document socket on every feed revocation, even with a remaining provider | `syncMultiRootEngine.test.ts` → `a single root kick keeps the unrelated connected owner's session usable` | 1 failed, 1 control passed. The owner's edit stalled. |

#### Additional safety regressions

The first two result columns preserve the original test-first runs. The last column connects each regression
to a deliberate mutation below or to an earlier control in **Mutation evidence**. Report references use
the local `.superpowers/sdd/2026-12-13-no-trace-access/` directory. See ADR-020 for remaining limits.

| Task and regression | Observed RED before fix | GREEN after fix | Mutation evidence |
|---|---|---|---|
| 1 Private flush validation and store failures | Authenticated bad body fell through to 404, missing dirty flush, 9 failures across internal and server tests | 80 passed after the preceding-store fix | M08, M09, M28–M30 |
| 2 `test_migration_0010_from_schema_9` and invitation suites | Schema stayed at 9, 26 failures across five suites | 153 passed initially. Final migration checks preserve feed and share values, backfill only proven active and waiting edges and verify both share foreign keys | M02. Already-held image in `task-2-report.md:74–103`. |
| 3 Companion audit rollback, inheritance and recipient projection | 14 failures after correcting the setup kick baseline, including no exception on injected audit failure and companion rows still active | 127 passed, then 132 with reachability and regrant coverage | M02. Inherited access in `task-3-report.md:559–597`. |
| 4 Leave deadlines, regrant and 1,025-note scope | Pre-commit expiry returned 204. Competing writer raised a database lock error | 20 API cases and writer case passed, 243 across covering suites including the final full-scope recheck | M03 |
| 5 Unmarked invalid ids and append failure | 4 failed, detached buffer or scheduling failure left writes and two invalid ids succeeded | 47 store tests passed | M10, M33 |
| 7 Revert after acknowledgement, quota, receipt, refusal and unstable reads | 11 failed across five suites. Stale evidence masked edits, quota appeared runnable and one bad read could stop other files | 704 passed in expanded run. Deferred rename/delete and coalesced refresh then went from empty snapshots to 2 and 1 passing cases in round 2 | M13–M16, M32 |
| 10 Cleanup restart, occupied restoration and trash rebase | 7 failed, stale writer revived cleanup, changed saved evidence and occupied or forbidden paths were accepted | 288 passed | M11 |
| 12 Protected child and delayed upgrade | 3 failed, protected child lost or late file admitted. 6 more failed on writable recreation, editor attachment, notice and opposite-kind restore | 3 and 6 passed | M17, M18, M25 |
| 13 Kick during startup, omitted grant and backoff | 6 failed including stale frames and duplicate handshake. Superseded refusal, sibling recovery and open-note backoff then failed separately | 8 and 3 passed | M19, M20. Retired frames in `task-13-report.md:275–306` and open-note retry in `task-13-report.md:394–421`. |
| 14 Restart after prune, provisional setup, group retry, Stop, regrant, Leave and owner trash | 8 failed including deletion of replacements and older content in trash. Expanded vault-top case completed without a byte lease | 9 passed | M21, M22, M24 |
| 15 Owner acknowledged text and Y3, unindexed placeholder, missing source and listing error | 7 failed, stale owner content, private destination deleted or incomplete removal treated as success | 8 passed | M23, M31. Missing source in `task-15-report.md:366–390`. |
| 16 `projection_reaches_reciprocal_companions_from_their_only_support` | Projected a cycle instead of the supporting note | 97 backend cases passed | M02 |
| 16 Companion cycle, mount operation, batched tops, child-only delete, rename, captured bytes, second edit, Move back and listing errors | All 9 failed, including ready with zero for blocked companions and losing the second top's transfer | 9 passed | M04, M05 |
| 16 Missing mount row, unrelated owner, transient ancestor stat and newer delete | 4 failed, premature or blocked Leave, dropped delete or stale restoration | 4 passed | M06, M26 |
| 16 Nested recovery, recreated occupant and concurrent Move back | 3 failed, stale restore, remote delete or reservation collision | 3 passed | M01, M06, M07, M27 |
| 18 Legacy protection, vault-top trash avoidance, reset and preference failure | 11 failed including missing cross-account reservations and unsafe case-only rename | 782 passed | M12. Renames, reservations and reset in `task-18-report.md:283–318`. |

##### Focused mutation results

M01–M33 identify the Docker runs in `task-20-report.md`, Fix round 1, on `6ec2dcb`. Each run used the
same test selection with the indicated changes and again after restoring the source. Repeated run IDs
denote changes tested together. RED describes the named test or selector. GREEN counts the entire
restored selection once per run, including any controls. Selections overlap.

**Private flush, companion grants, Leave and local storage**

| Task, run and mutation | Failing test or selector | Observed RED | Restored GREEN |
|---|---|---|---|
| 1 · M08 Unregister the private flush route with the same store changes as M09 | `flush-dirty authenticates and accepts only document ids` | 404 for the authenticated malformed body (expected 422). The four store cases could not reach the handler. | 5 passed |
| 1 · M09 Accept malformed IDs, tolerate rejected preceding stores, ignore shutdown and swallow drain errors | `flush-dirty authenticates`, `preceding single-note store`, `retries a failed store`, `fails if shutdown` | 200 instead of 422. The three failure paths resolved. The preceding success case passed. | 5 passed |
| 1 · M28 Wait for preceding stores with `allSettled` alone | `preceding single-note store that fails` | Flush resolved after a rejected store. The success control passed. | 2 passed |
| 1 · M29 Return success on a drain exception | `retries a failed store after the last provider disconnects` | Flush resolved instead of rejecting with 503. | 1 passed |
| 1 · M30 Ignore shutdown in the deadline check | `fails if shutdown begins during a store` | Flush resolved during shutdown. | 1 passed |
| 2 · M02 Omit the active recipient match in migration 0010 | `test_migration_0010_from_schema_9` | Backfilled the extra edge `('accepted', 'other-user')`. | 5 passed |
| 3 · M02 Audit only the lead | `companion_audit_failure_rolls_back_the_whole_group` | The injected second audit never raised `RuntimeError`. | 5 passed |
| 3 · M02 Project the global first lead | `recipient_projection_uses_a_visible_covering_lead`, `feed_reprojects_a_companion` | Both list and feed returned the wrong supplier for the recipient. | 5 passed |
| 4 · M03 Skip the final scope and share identity comparison | `leave_rechecks_membership_after_the_store_callback` | Lead regrant, companion regrant, nested note and nested root changes all returned 204 instead of 503. | 12 passed |
| 4 · M03 Skip the full-scope flush after the two batches | `leave_rechecks_earlier_batches_with_one_total_deadline` | Note 1 stayed dirty out of 1,025. Final failure and late reply returned 204. | 12 passed |
| 4 · M03 Omit the pre-commit deadline check and propagate SQLite busy errors | `leave_rolls_back_if_the_deadline_expires_before_commit`, `leave_limits_the_final_writer_wait` | 204 on expiry. Writer contention leaked `OperationalError: database is locked`. | 12 passed |
| 5 · M10 Skip unmarked ID validation, defer buffer copying until scheduling and omit transaction abort | `unmarked append`, `later update buffer is detached`, `later request throws synchronously` | Both invalid calls resolved. The detached buffer changed state and the clone error left a node. | 4 passed |
| 5 · M33 Defer copying and omit abort, retaining ID validation | `later update buffer is detached` | Revision advanced from 1 to 2, update `[2]` persisted and the upload ID changed. | 1 passed |

**Upload status and cleanup recovery**

| Task, run and mutation | Failing test or selector | Observed RED | Restored GREEN |
|---|---|---|---|
| 7 · M13 Accept old receipts regardless of sequence and trust matching file stats without the hash | `revert to the previous receipt`, `pending same-stat edit` | Revert had zero pending and discarded files. No upload with the edited hash, with or without a queued rename. | 4 passed |
| 7 · M13 Treat other content as runnable during a quota pause | `a sustained quota park` | One blocked and one progressing instead of two blocked. | 4 passed |
| 7 · M14 Count unsyncable warnings as refusals and drop operations with unknown parents, with both changes in M32 | `unsyncable record is no refusal`, `parent cannot be resolved` | A clean file gained an entry. The unresolved operation had no blocked entry. | 6 passed |
| 7 · M14 Always approve the size and revision checks around hashing | `re-stats growth`, `retries a changed revision` | Read the oversized file. A change during the read yielded zero pending files. | 6 passed |
| 7 · M32 Ignore tracked received text and omit refusal outcomes | `tracked received text`, `a restored nested delete` | Discard count rose from 1 to 2. The restored delete lost its consent barrier (blocked 0). | 2 passed |
| 7 · M15 Ignore the observed paths of pending changes | `a cold offline deletion`, `a failed delete enqueue`, `trailing refresh retains`, `a pending adoption attributes`, `only a queued delete` | Seven failures. Pending deletes vanished or lost their original identity, including the child’s deferred rename then delete. | 7 passed |
| 7 · M16 Drop the failure snapshot and queued refresh, and rethrow per-file read errors | `trailing refresh retains`, `queued trailing refresh`, `an unreadable attachment blocks Leave` | Empty inventory after failed enqueue, one listing instead of two and startup rejected with `permission denied`. | 3 passed |
| 10 · M11 Ignore completed cleanup IDs and replace the saved snapshot with incoming progress | `stale progress cannot resurrect`, `original cleanup snapshot` | Completed row returned after reopen. Changed progress caused `Invalid cleanup journal`. | 7 passed |
| 10 · M11 Skip destination validation and accept any existing placement kind | `rebase into .trash`, `empty deferred restore`, `empty mounted folder` | Both forbidden rebases and both collisions resolved. The mounted root reported live over a file. | 7 passed |

**Role changes and reconnect**

| Task, run and mutation | Failing test or selector | Observed RED | Restored GREEN |
|---|---|---|---|
| 12 · M17 Move folders without carrying local exclusions | `downgrade keeps preserved-local children` | The moved child `Shared/local.bin` disappeared and destination protection was missing. | 9 passed |
| 12 · M17 Skip the final drain of viewer changes | `final upgrade binding save` (routed and quiet window) | In both cases the binding save showed `late: true` when writing resumed. | 9 passed |
| 12 · M17 Ignore the occupied path’s kind on viewer upsert | `viewer startup replaces a file occupying the opposite shared kind` | File remained where a folder was required. The reverse direction still passed. | 9 passed |
| 12 · M25 Remove only the top occupant without walking its children | `viewer startup replaces a folder occupying the opposite shared kind` | `Shared path is occupied` blocked restoration of the note. | 2 passed |
| 12 · M18 Skip merging a writable save during restore and unlock the editor before alignment | `writable recreation`, `delayed upgrade attach` | Lost the suffix ` edited`. Early typing changed `shared` to `early shared`. | 4 passed |
| 12 · M18 Skip the downgrade announcement after discard | `interrupted downgrade retries`, `announces the discard count` | The claim failure never surfaced and the expected notice list was empty. | 4 passed |
| 13 · M19 Rethrow a superseded listing error and revoke omitted notes without rechecking access | `a kick during the startup listing`, `an omitted resume grant` | Startup rejected for both newer decisions. Both omitted grants made one listing call instead of two. | 7 passed |
| 13 · M19 Reconnect immediately on failed handshakes | `backs off repeated failed document handshakes` | Two listings for editor or two pass calls for owner before the retry deadline, expected one. | 7 passed |
| 13 · M20 Return normally after a superseded refusal and retain revocation on granted notes | `a superseded refusal`, `a previously revoked sibling` | Viewer restore resolved and called `createTextFile`. The sibling got two pass calls instead of three. | 2 passed |

**Cleanup, Stop and owner trash**

| Task, run and mutation | Failing test or selector | Observed RED | Restored GREEN |
|---|---|---|---|
| 14 · M21 Re-enter a sealed placement after restart | `prune with replacement` | The replacement `Shared with me/Test vault/Mine.md` disappeared. | 6 passed |
| 14 · M24 Exclude provisional roots from both survivor discovery and sweep protection | `protects provisional shared files` | `A/Local/Mine.md` disappeared. Removing only the two explicit setup checks in M21 left this test green. | 1 passed |
| 14 · M21 Forget other frozen participants and consume every request for the same root together | `every frozen participant`, `honours shared Stop queued during` | The lost root’s runtime survived retry and the stopped placement remained. | 6 passed |
| 14 · M21 Ignore retained moves during the sweep and drop the pending Leave reason | `child regranted after`, `real Leave after` | The lost ancestor remained. Restart announced removal instead of `You left A`. | 6 passed |
| 14 · M22 Ignore disk text that differs from the exact baseline and bypass the owner read lease | `after a live editor freezes`, `owner comparison defers` | Trash received `bravo older edit` instead of `newer disk save`. Two unleased reads at each top, including vault top. | 3 passed |
| 15 · M23 Require a pending upload before preparing owner text | `acknowledged live edit`, `restarted Y3 note` | Individual, whole-root and restart cases trashed `alpha` instead of `alpha typed`. | 7 passed |
| 15 · M31 Ignore `fileBehind` when checking whether the owner cache is ahead | `restarted Y3 note` | Trash again lacked ` typed` despite the acknowledged baseline. | 1 passed |
| 15 · M23 Skip the loaded-file check for placeholders and treat index lag as absence for owner trash | `file-root placeholder without sealing` (unindexed), `tracked disk entries missing` (trash) | Tried to delete unindexed `cold.bin`. Owner removal resolved without waiting for the index. | 7 passed |
| 15 · M23 Treat a failed folder listing as empty | `transient listing failure` | Remote removal resolved despite the read error. | 7 passed |

**Leave scope, deletion, Move back and legacy migration**

| Task, run and mutation | Failing test or selector | Observed RED | Restored GREEN |
|---|---|---|---|
| 16 · M02 Project the historical first lead instead of following active coverage | `projection_reaches_reciprocal_companions_from_their_only_support` | Image pointed to Brief instead of Note, closing the cycle. | 5 passed |
| 16 · M04 Exclude unresolved companions and ignore mount work, with the two deletion changes in M05 | `Leave protects separately placed companions`, `Leave waits for the parent` | Ready with 0 instead of blocked with 2. No parent rename request. | 9 passed |
| 16 · M05 Ignore mount work, protect only the first deleted top and skip standalone ancestor discovery | `Leave waits for the parent`, `Leave protects a sibling upload`, `Leave handles exclusively mounted descendants` | No parent request. The sibling lost its transfer. A child-only event sent a remote mount delete. | 3 passed |
| 16 · M04 Let a blocked file hide its runnable rename and delay progress until after announcement | `Leave drains a rename`, `Leave waits for captured bytes` | No rename call. Captured bytes returned blocked with 1 before transmission. | 9 passed |
| 16 · M04 Allow only one retry per runtime, skip online recovery and treat every listing error as offline | `Leave admits a second disk-only edit`, `online Move back`, `Leave propagates unexpected listing errors` | No ready callback for the second edit, no recovery listing and an unexpected failure resolved as offline. | 9 passed |
| 16 · M06 Ignore the origin path of a missing mount row and remove the owner match | `Leave waits for a queued mount delete`, `Leave ignores a separately placed file` | Readiness completed before acknowledgement. Another owner’s file blocked Leave with 1. | 5 passed |
| 16 · M06 Drop the uncertain arrival and keep old restorations valid on delete | `reclassifies a mounted note`, `a newer top deletion`, `a sibling callback invalidates` | The ancestor error vanished. Both stale recoveries recreated `A`. | 5 passed |
| 16 · M26 Do not requeue uncertain deletes on retry | `reclassifies a mounted note delete after a transient ancestor stat failure` | No child delete reached the server after recovery. | 1 passed |
| 16 · M27 Skip missing parents when invalidating a restoration | `a sibling callback invalidates nested Move back` | `A` returned before the delete quiet window closed. | 1 passed |
| 16 · M01 In `routeVaultChange`, retain arrival ordering but omit the final `pathExists` check | `syncMultiRootEngine.test.ts` → `a deferred delete cannot remove a recreated mounted note on retry` | `deleteOps` contained one remote `delete` at revision 1 for the recreated note instead of `[]`. | 1 passed |
| 16 · M07 Reject a stale reservation without waiting for its download to settle | `a second Move back restores the file while the first download is held` | `File restoration already in progress`. | 1 passed |
| 18 · M12 Remove the vault-top trash exclusion and suppress the preference retirement warning | `vault-top trash destinations`, `failed preference removal` | Two adapter probes instead of zero. No diagnostic on failure. | 2 passed |

#### No-trace final review · Area D (2026-12-14)

On top of `67ccda1` the restored selection passed 24/24 and the covering run passed 1,750/1,750
across 14 files. The groups below ran separately, with overlapping tests. Source checksums matched after
each restoration. See `final-D-fix-report.md` in the review directory for the test-first runs and gate results.

| Mutation | Regression and observed result |
|---|---|
| Ignore an unchanged server location and an earlier successful PUT, omit the retained digests, skip Markdown discovery and bypass the synthesized delete check | 11 failed, 4 controls passed. The local moves reverted or lost their pending intent. Three viewer replacements passed the handover. Three discovery cases missed a note and both recreated mounts received deletes. |
| Skip the recovered upload digest and the physical placement check during discovery | 3 failed. Replacement bytes reached upload start. Startup queued files under another account and a pending move. Initial setup also queued another account's file. |
| Use ordinary create events for Leave discoveries | 1 failed. Six create batches crossed protected boundaries. |
| Ignore the earlier placement acknowledgement, paused uploads, paused lane state, interrupted startup and the note read lease | 7 failed, 1 control passed. The second move lost its retry, Leave waited, Resume all disappeared, three cold starts stalled and the 11 MiB note read ran without a lease. |

`scripts/check.sh` always selects all six live suites. Direct `scripts/e2e.sh` runs accept a single line
of space-separated suite names in `E2E_SUITES` and print the validated selection. Seven script tests cover
an inherited filter, direct selection and invalid input.

| Gate | Observed result |
|---|---|
| Full live run | Five suites passed. Nesting setup timed out waiting for the selected folder's attachment and skipped 14 tests. After restoring discovery for the selected binding, the nesting diagnostic passed 14/14 and both service log checks passed. |
| Plugin check | The one combined run reached 2,924 passing core tests and one timeout in the adoption fixture. The fixture now creates a relay document for a successful note create and verifies the unrelated file has a distinct identity and text. The subsequent core run passed 2,925 tests with 69 live tests skipped. |
| Separate verification | TypeScript, workspace build, package and release checks passed. Built and packaged `main.js` matched at 873,633 B, below the 900,000 B guard. |

### Earlier automated evidence

CI hang H1 / 0.7.0-beta.2 (2026-12-12): live `sync.test.ts` tests timed out at 30 s with no `waitFor` message
(offline merge, p95, retried create, sign-out). Every document provider was addressed by the bare note id on the
engine's shared document socket. When a note synced again right after a one-shot sync released its provider, the
server's late replies to the released provider (its update acknowledgement, and the Close that Hocuspocus answers a
provider's Close with) reached the new provider: either it counted itself synced before it had the server's state
(a stale write-back), or its session ended and it never authenticated again, so the connect waited forever and the
root's change queue stalled behind it. Pre-existing: reproduced on `c6bf35b` and on `47199ba` (0.6.0-beta.3). Each
provider now has its own address (`sessionAwareness`, supported by the 4.9.0 server since milestone 2A).

| H1 check | Result |
|---|---|
| Mutation: `createProvider` without `sessionAwareness` | `syncDocs.test.ts` "a note synced again right after its release ignores the released provider's late replies on the shared socket" fails 3 of 3 (writes the stale `hello`; the shared socket delays inbound frames by 50 ms) |
| Live `sync.test.ts`, every container at `--cpus 0.5`, five loops in parallel | Fixed tree: 0 failed of 120 full-suite runs. Pre-fix control (`78fceed`) at the same load: 2 of 40 runs failed (three tests, each a 30 s timeout); with the instrumented tree 2 of 14 runs failed, `c6bf35b` 1 of 8, `47199ba` 2 of 55 runs of the offline-merge test alone |
| Traces (instrumented, `.claude/spool/h1/`) | All four timed-out tests across three failing runs show the new provider receiving a Close and never `onSynced` |

Milestone 3R-2a Y3 / 0.7.0-beta.2 (2026-12-11): typing that reached an editor snapshot before Obsidian saved it
became the disk baseline while the file lagged; the split's nested root then diffed the stale file against it and
deleted the typing on every device (live nesting e2e, ~3/10 runs with every container at `--cpus 0.5`, pre-existing
since the hand-over shipped). The local note record now carries `fileBehind` (hashes of the file's own text and of older editor snapshots);
a read of one of those is never an edit; a read equal to the baseline, write-back or any different read clears it.
The final review (codex-astra) reproduced six gaps in the first version (an autosave of an older snapshot, revoked
exits, catch-up through the fast path, the creation hook, a rename lost to marker validation, the access-loss rescue);
each is now a permanent regression.

| 3R-2a Y3 mutation | Failing regression | Result |
|---|---|---|
| `isStaleFile` always false | `syncDocs.test.ts` "DocManager when the file is behind the editor (Y3)" | 5 of 7 red (stale reconcile deletes `typed`; write-back; restart; viewer rescue copy; handover merged against the stale file); the two guard tests (save adds nothing twice, outside edit merges as today) stay green |
| Remember only the file's own text, not older snapshots | "an earlier Obsidian save racing a second ingest keeps the newer typing" | 1 failed: the autosave of the older snapshot deleted ` more` |
| No catch-up clear when the file equals the baseline | "saving the acknowledged snapshot clears the marker"; "a genuine revert after the snapshot was saved is ingested" | 2 failed: the marker stayed and the revert was discarded as stale |
| `docs.ts` before Y3 (`7527f96`) | `syncAdoption.test.ts` "typing ahead of the unsaved file survives the split hand-over" | 1 failed: the nested root's one-shot write-back left `base` (the typing deleted) |

Milestone 3R-2a N1c (2026-12-11): fix wave 4's replay trigger after boundary rebases looped forever on a deferred
ancestor rename (the route rebased its own entry to `Moved → Moved`, bumped the generation and refused the ack), and
overlapping triggers routed one entry three times. Replay is single-flight; a routed entry is acknowledged by id unless
the engine is stopping; a placement committing while routing waits returns the entry unrouted for a fresh pass.

| 3R-2a N1c mutation | Failing regression | Result |
|---|---|---|
| Engine before N1c (`bbdaada`) | `a deferred ancestor rename drains without replaying unchanged boundaries`; `overlapping replay triggers deliver a deferred change once` | 2 failed: three `Moved → Moved` rebases; the rename routed 3 times. |
| Remove routing's generation check after its placement wait | `a placement committed while replay routing waits leaves the entry for a fresh pass` | 1 failed: the stale path was routed as local-only and acknowledged (`[['A/Shared/Note.md', true]]`); the modify never reached the moved root. |

Milestone 3R-2a fix wave 5 (2026-12-11): Z1's startup read used the still-published old placement after
the directory had moved. Placed reads now wait for the affected root's move publication and re-resolve once;
inventories also re-read, and read/publication failures never become empty content or transient absence.
Placement versions detect a move away and back without confusing metadata updates with another move.
The original probe reproduced on `2fa05ef`; both startup-first and move-first orderings use promise barriers.
Focused validation: **346 passed**; **10/10** final full-package repetitions pass (1,989 tests each), with
zero failures of either startup/placement ordering. Complete gate, bundle and separate startup/delete concern evidence is recorded in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/fixwave5-report.md`.

| 3R-2a fix wave 5 mutation | Failing regression | Result and evidence (`.claude/spool/fixwave5/`) |
|---|---|---|
| Z1: bypass the placed adapter's wait for engine placement publication, retaining live resolution and retry | `a nested restore continues past an entry that fails (startup first)` | 1 failed: original old-placement startup rejection; reverse ordering passes (`mutation-final-barriers.log`, read-only Docker overlay). Earlier version also lost the final restored note (`mutation-validated.log`). Original HEAD RED: `red-probe.log`. |

Milestone 3R-2a fix wave 4 (2026-12-11): Y1's deferred modify captured disk text before startup's merged write,
then consumed it against the newer baseline. Vault-event and startup reads now join the document lifecycle.
The same 23-versus-16 vector failure reproduced at `c6bf35b` (full-package run 4), so it predates waves 2–3.
N1b waits for both recipients and pending restores before considering absence; drops re-read their journal entry
and re-check generation/absence inside the placement queue. Every committed boundary move and successful
`startRoot` retry triggers replay; a retired engine leaves its journal for its successor.
Validation: 330 focused tests; 256 loaded adoption-file runs with zero failures; ten wholly green package
repetitions (an eleventh passed adoption but exposed a separately reproduced older startup/placement race).
Plugin, live e2e and combined gates pass; bundle 716,588 B under the unchanged 800,000 B guard.
Full gates, loaded-run totals and bundle measurement are recorded in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/fixwave4-report.md`.
Numbered spool names below identify observed runs; top-level retention later pruned them. The report preserves
their commands/results and links retained evidence, including a fresh instrumented `c6bf35b` reproduction.

| 3R-2a fix wave 4 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Y1: capture the modify's disk text before joining the document lifecycle | `merges disk and durable edits ... replay before write-back: true` (imported, copied) | 2 failed, vector total 23 instead of 16; deterministic promise ordering, no timer (`2968-…` RED; isolated mutation `2975-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: drop before checking recipient readiness/pending restoration (pre-fix code) | `deferred changes wait for a failed survivor restore` (startup, ready runtime, rename source) | 3 failed, journal prematurely empty (`2971-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: ignore `restorePending` while retaining runtime readiness checks | same regression (ready runtime, rename source) | 2 failed; startup variant still passes (`2976-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: execute the drop outside `queuePlacement`, retaining its other checks | `a deferred drop waits for a queued survivor placement ...` | 1 failed; journal lost before rebase and rename never delivered (`2977-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: omit the queued destination-absence recheck | `a deferred drop rechecks absence ...` | 1 failed; returned file's entry acknowledged instead of retained for next replay (`2980-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: omit replay after boundary rebase | `a local placement move triggers deferred replay ...` | 1 failed; no rename delivered (`2972-…` RED; isolated mutation `2978-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: omit replay after successful root startup/restore retry | `deferred changes wait for a failed survivor restore` (all three cases) | 3 failed; retained entries never drain after recovery (`2981-scripts-plugin-sh-filter-akashic-records.log`) |
| N1b: allow new placement-triggered replay on a retired engine | existing `P2a F7 rebases descendant placements and exclusions ... ordinary ancestor moves` | 1 failed; excluded file incorrectly announced (`2979-scripts-plugin-sh-filter-akashic-records.log`); guard restored |

Milestone 3R-2a fix wave 3 (2026-12-11): note restoration creates the durable text in its creation write;
re-placement ensures a stopped survivor runs; the placement transaction rebases deferred events, retaining
undeliverable entries. X1's RED confirmed an empty-out update reached both the real test relay and its persisted
Yjs store, not just disk. Every isolated mutation below was killed and restored.
Focused coverage: **328 passed** (`2949-scripts-plugin-sh-filter-akashic-records.log`). Plugin, live e2e and
the final combined gate passed (`2950-scripts-plugin-sh-check.log`, `2951-scripts-e2e-sh.log`,
`2952-scripts-check-sh.log`): backend **2,474**, plugin **1,968 / 64 skipped**, nesting **9/9**.
Bundle **715,860 B**, below the unchanged, previously authorized **800,000 B** guard.

| 3R-2a fix wave 3 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| X1: restore creates an empty note before filling it | `partial survivor restore retries its unfinished note write without emptying the relay`; `restore creates durable text before a failed follow-up write` (editor open/closed) | 3 failed; disk and relay/store empty, expected durable text (`2944-scripts-plugin-sh-filter-akashic-records.log`); original RED `2936-…` |
| X2: ensure-running still requires `restorePending` (pre-fix code) | `stopped copied survivor resumes after parent Leave and sends its preserved edit once` | 1 failed; `canHandleChanges()` false (`2939-scripts-plugin-sh-filter-akashic-records.log`) |
| X3: omit deferred destination `path` rebase | `deferred survivor rename follows parent Leave placement` (rename/restore); `placement rebases every deferred path in the same durable transaction` | 3 failed; old destination retained, rename not delivered (`2945-scripts-plugin-sh-filter-akashic-records.log`) |
| X3: omit deferred rename `oldPath` rebase | same three cases | 3 failed; old source retained, rename not delivered (`2946-scripts-plugin-sh-filter-akashic-records.log`) |
| X3: acknowledge a missing destination without delivery | missing-folder placement and unaddressable deferred survivor | 2 failed; journal incorrectly empty (`2947-scripts-plugin-sh-filter-akashic-records.log`) |
| X3: acknowledge an existing destination with no routable root | `keeps an unaddressable deferred survivor change (destination exists: true)` | 1 failed; journal incorrectly empty (`2948-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a fix wave 2 (2026-12-11): group answers include trashed companions without announcing hidden access;
the adoption journal decides which store survives parent loss; a durable `restorePending` marker recovers missing
files after failure or a crash; resolved adoptions release routing and replay deferred changes. Real `adoptSubtree`
checkpoint interruptions cover copying, copied, forgotten and active phases, with Yjs identity and relay delivery
assertions. The old mocked-success survivor regression is replaced by real interrupted-adoption coverage.
Focused gates: backend **117 passed** and plugin **239 passed** (`2919-…`, `2926-…`). Full gates and bundle size are
recorded in `.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/fixwave2-report.md`.
Final `scripts/check.sh` passed (`2927-scripts-check-sh.log`): backend **2,474**, plugin **1,957 / 64 skipped**,
all six live suites including nesting **9/9**, log privacy and compose safety. Bundle: **715,017 B**.
The bundle guard remains the previously shipped 800,000 B owner ruling (2026-12-10); this wave does not raise it.

| 3R-2a fix wave 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Answer skips trashed companions (pre-fix code) | `test_answer_includes_a_trashed_companion_and_restores_it_answered` (accept, decline) | 2 failed: companion remains `waiting`, preventing restored access/re-invitation (`2898-scripts-test-backend-sh-tests-test-sync-.log`) |
| Answer ignores a group member's recipient | `test_group_answer_keeps_lead_visibility_and_recipient_gates[different recipient]` | 1 failed: did not raise `NotVisible`; restored (`2914-scripts-test-backend-sh-tests-test-sync-.log`) |
| Answer ignores the lead's trashed ancestor | `test_group_answer_keeps_lead_visibility_and_recipient_gates[lead trashed]` | 1 failed: did not raise `NotVisible`; restored (`2915-scripts-test-backend-sh-tests-test-sync-.log`) |
| Clear the survivor even after the copied marker | `parent Leave preserves the authoritative survivor…` (copied, forgotten, active, missing folder) | 4 failed: `base` instead of `base only in the survivor`; restored (`2910-scripts-plugin-sh-filter-akashic-records.log`); original RED also lost the Yjs edit (`2902-…`) |
| Omit `restorePending` from the placement write | `a failed survivor restore…` (restart, startRoot, entry failure); `a crash after the survivor record write…` | 4 failed: durable marker missing; restored (`2911-scripts-plugin-sh-filter-akashic-records.log`); original RED (`2901-…`) |
| Clear the marker despite a per-entry restore failure | `a failed survivor restore stays pending and retries on entry failure` | 1 failed: marker cleared on failure; restored (`2916-scripts-plugin-sh-filter-akashic-records.log`) |
| Reconcile a copied missing note before restoring its durable text (pre-fix startup ordering) | `parent Leave preserves the authoritative survivor at forgotten (missing: true)…` | 1 failed: ` only in the survivor` lost the original `base` text (`2906-scripts-plugin-sh-filter-akashic-records.log`); restoration now precedes reconciliation |
| Retry a failed startup using its stopped runtime (pre-fix retry path) | `a failed survivor restore stays pending and retries on startup retry` | 1 failed: `Sync engine is not running` (`2917-scripts-plugin-sh-filter-akashic-records.log`); marked failed starts are restarted |
| Resume ignores the pending restore (pre-fix resume path) | `a failed survivor restore stays pending and retries on resume` | 1 failed: restored note absent (`2925-scripts-plugin-sh-filter-akashic-records.log`); resume now honors the same marker |
| Keep the survivor in `adoptingRoots` | `parent Leave resolves a real adoption…` (imported, copied, forgotten) | 3 failed: no rename sent; restored (`2912-scripts-plugin-sh-filter-akashic-records.log`) |
| Omit deferred replay after re-placement | `parent Leave replays changes deferred during survivor startup…` (imported, copied) | 2 failed: no deferred rename sent; restored (`2913-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a final fix wave (2026-12-11): a `root.mounted` row whose mount has left the root (deleted, or moved
into a newer nested root) is served and parsed with `node: null`; a group invitation stays answerable when a
companion root is trashed; invitations honour the client revision and the trashed chain; companion links are
first-wins; the mount's keep-both name on a rename collision is ` (2)`, ` (3)`, …; Share reads a note's embeds from
every entry point, and (owner ruling 2026-12-11) the note header's Share shares only that note; accepting an
invitation to a nested root of a held root mounts it; losing a parent re-places each surviving nested root on its
own, restoring a mount folder deleted with the parent top and binding a not-yet-adopted root fresh. Rows marked
"pre-fix code" are the RED runs of the new regressions; the others were killed and restored.
The full gate passed (`2892-scripts-check-sh.log`): backend **2,471**, plugin **1,941** with **64 skipped**, and live
e2e with nesting at **9/9**. The build is 713,407 B.

| 3R-2a final fix wave mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Parser refuses a null-node `root.mounted` (pre-fix code) | `accepts FeedEvent--root-mounted-null-node.json`; `accepts root.mounted with a null node once the mount has left the root` | 2 failed; `root.mounted requires a mount node` (`2868-scripts-plugin-sh-filter-akashic-records.log`) |
| A group answer counts trashed members (pre-fix code) | `test_a_trashed_companion_leaves_the_group_answerable` (accept, decline) | 2 failed; `NotVisible` at the member count (`2864-scripts-test-backend-sh-tests-test-sync-.log`) |
| Invitation listing ignores the client revision | `test_old_clients_do_not_list_invitations_to_nested_roots`, `…_on_the_route` | 2 failed (`2888-scripts-test-backend-sh-tests-test-sync-.log`) |
| The invitations route does not pass the client revision | `test_old_clients_do_not_list_invitations_to_nested_roots_on_the_route` | 1 failed (`2886-scripts-test-backend-sh-tests-test-sync-.log`) |
| Invitation listing ignores a trashed ancestor | `test_an_invitation_under_a_trashed_ancestor_is_hidden_until_restored` | 1 failed (`2887-scripts-test-backend-sh-tests-test-sync-.log`) |
| A later lead overwrites a companion link (pre-fix code) | `test_a_companion_keeps_its_first_lead` | 1 failed; lead moved to the second note (`2864-scripts-test-backend-sh-tests-test-sync-.log`) |
| Share gates embeds on the title instead of the vault path (pre-fix code) | `menu Share on a note in a folder offers the files it embeds`; `panel Share on the open note offers the files it embeds` | 2 failed; no embeds row (`2869-scripts-plugin-sh-filter-akashic-records.log`) |
| A note file root's Share is titled with its extension | `explorer Share on a note file root is titled with its basename` | 1 failed (`2889-scripts-plugin-sh-filter-akashic-records.log`) |
| The note header shares the whole root (pre-fix code) | `note header Share on a note … shares only that note` (3 cases); `phone actions invoke callbacks only for the current Share context`; `note header shows people and Share` | 5 failed (`2875-scripts-plugin-sh-filter-akashic-records.log`, `2876-scripts-plugin-sh-filter-akashic-records.log`) |
| Accept places a nested root of a held root standalone (pre-fix code) | `accepting an invitation to a nested root of a held root mounts it` (held, waiting for adoption); `a companion whose parent is held is mounted, not placed in the group folder`; `accepting an invitation to a mounted nested root keeps it at its mount` | 4 failed; the real engine threw `Root placement is occupied` (`2871-…`, `2873-scripts-plugin-sh-filter-akashic-records.log`) |
| Parent loss renames a missing mount folder and keeps `adoptionNeeded` (pre-fix code) | `Leave after deleting a parent top whose mount folder is gone …`; `a survivor that fails to come back …`; `a restart after leaving a deleted parent top …`; `a survivor whose adoption is pending binds fresh …` | 4 failed; `Vault path does not exist: A/Shared`, parent record kept, `adoptionNeeded` kept (`2878-scripts-plugin-sh-filter-akashic-records.log`) |
| One survivor's failure aborts the parent's loss | `a survivor that fails to come back never keeps the parent from finishing its loss` | 1 failed (`2889-scripts-plugin-sh-filter-akashic-records.log`) |
| `invalid_response` drops the split intent (pre-fix code) | `a split whose answer could not be read keeps its intent for the retry` | 1 failed; a fresh intent (`2880-scripts-plugin-sh-filter-akashic-records.log`) |
| A refused-delete restore that throws schedules no retry (pre-fix code) | `a refused delete whose restore fails stays queued and is retried` | 1 failed; no retry timer (`2882-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 12 defect fixes (2026-12-10): adoption takes the
parent's binding as the engine resolves it, so it works when the parent was
started from its registry record with no binding stored (D1). A mounted
root's loss is never announced as "stopped sharing"; only a standalone root
announces its own loss (D2). The first two mutations below are the pre-fix code
(the RED run); the third was killed and restored.
The focused gate passed **267/267**
(`2854-scripts-plugin-sh-filter-akashic-records.log`). The full gate passed
(`2859-scripts-check-sh.log`): backend **2,460**, plugin **1,922** with
**64 skipped**, and live e2e with nesting at **9/9**. The build is 712,245 B.

| 3R-2a Task 12 fix mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Adoption reads only the parent store's binding (the pre-fix code) | `a parent started from its registry record hands over with zero transfers` (folder, file); `adoption under a record-started parent resumes after a crash at every step` (20 cases) | 22 failed; `Adoption source is not bound` (`2853-scripts-plugin-sh-filter-akashic-records.log`) |
| A mounted root announces while its parent is visible (the pre-fix code) | `deleting a mounted sub-folder is never announced as stopped sharing while its parent is held` (owner, editor) | 2 failed; `Owner stopped sharing Shared with you` (`2853-scripts-plugin-sh-filter-akashic-records.log`) |
| A standalone root never announces its loss | `a direct-only grantee is told once when the owner deletes the shared sub-folder` | 1 failed; no notice (`2856-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 9 (2026-12-10): Share works on any item (split on the
first invite, same intent on every retry, C8 busy retry capped at 120 s),
inherited people offer only higher roles and no Remove, a mounted top offers
neither Stop syncing nor Make local, and the panel's People and Share follow the
open file. Owner ruling 2026-12-10: the plugin bundle guard is raised to
800,000 B (`MAX_BUNDLE_BYTES`); the build is 701,568 B. Five mutations were
killed and restored; the full plugin gate passed **1,869** with **55 skipped**
(`2802-scripts-plugin-sh-check.log`).

| 3R-2a Task 9 mutation | Failing regression | Result |
|---|---|---|
| Role gate in `shareItem` removed | `a viewer or editor cannot share an item` | 1 failed |
| Fresh split ids on every retry | `a retried split replays the same intent` | 1 failed |
| Inherited person menu offers Remove | `inherited person offers only higher roles and no Remove` | 1 failed |
| Mounted top keeps Stop syncing | `a mounted top offers neither Stop syncing nor Make local` | 1 failed |
| Inherited person offered every role | `inherited person offers only higher roles and no Remove` | 1 failed |

Milestone 3R-2a Task 8 fix round 2 (2026-12-10): top-delete handling again sees
the whole batch, and the covered-delete drop now removes only deletes in the
covering delete's own root or in a mounted root. A placed root under a deleted
folder therefore keeps its 3R-1 top delete. Move back of a parent top also
restores its mounted roots from their local copies, even when the parent's
listing fails. A nested restore continues past a failing entry and records each
failure. An empty mounted root gets its folder back. The five mutations below
were killed and restored; the two halves of the first are redundant guards, and
each survives alone. The focused gate passed **337/337**
(`2787-scripts-plugin-sh-filter-akashic-records.log`); the full plugin gate
passed **1,852** with **55 skipped** (`2795-scripts-plugin-sh-check.log`); the
one-shot E2E run passed **55/55** (`2796-scripts-e2e-sh.log`).

| 3R-2a Task 8 fix round 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Top-delete handling on the filtered batch **and** a drop that ignores the resolved root (the round-1 code) | `deleting a folder holding a placed root with a mount runs that root's top delete` (owner, editor); `deleting a whole-vault folder holding a standalone root with a mount…` | 3 failed (`2794-scripts-plugin-sh-filter-akashic-records.log`). Each half alone is masked by the other (`2788`, `2789`: 131 passed) |
| Move back restores only the parent | `moving back a deleted parent top brings back its mounted root's files`; placed-root editor case | 2 failed (`2790-scripts-plugin-sh-filter-akashic-records.log`) |
| Mounted restore only after a successful parent relist | Same | 2 failed (`2791-scripts-plugin-sh-filter-akashic-records.log`) |
| Nested restore stops at its first failing entry | `a nested restore continues past an entry that fails` | 1 failed (`2792-scripts-plugin-sh-filter-akashic-records.log`) |
| No folder for an empty mounted root | `a refused delete brings back an empty mount nested inside the mounted root` | 1 failed (`2793-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 8 fix round 1 (2026-12-10): the highest delete in a batch
that covers a mount (or is one) is now the only delete for its subtree in every
root, in any event order; a late delete beneath it is suppressed by the router.
A refusal restores only entries missing on disk, names the first blocking mount
in path order, is announced once per operation after its dequeue, and a nested
restore failure is recorded instead of resending the operation. The nested root
restores from its tracked durable copy without a relist. All fourteen mutations
below were killed and restored; the focused gate passed **331/331**
(`2781-scripts-plugin-sh-filter-akashic-records.log`), the full plugin gate
**1,846** with **55 skipped** (`2782-scripts-plugin-sh-check.log`), and the
one-shot E2E run **55/55** (`2780-scripts-e2e-sh.log`). Evidence is appended
under `## Fix round 1` in the Task 8 report.

| 3R-2a Task 8 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Route the whole batch without dropping deletes beneath a covering delete | `deleting a folder holding a mounted root without manager is undone`; `owner deleting a mounted folder trashes it as one batch` (children first, mount before sibling) | 4 failed; sibling, mount and nested deletes sent separately (`2763-scripts-plugin-sh-filter-akashic-records.log`) |
| Key the late-delete receipt on the mount top | `a late delete beneath a folder covering a mount is suppressed in every root` | 1 failed; the parent's own child was routed (`2764-scripts-plugin-sh-filter-akashic-records.log`) |
| Engine path containment by equality only | Same four engine cases | 4 failed (`2765-scripts-plugin-sh-filter-akashic-records.log`) |
| Name the deleted item in the refusal notice | Container delete, Make-local and refusal-notice regressions | 7 failed; `‘Container’` instead of `‘Shared’` (`2766-scripts-plugin-sh-filter-akashic-records.log`) |
| Leave the reached mounts unsorted | `a refused delete reaching several mounts names the first in path order` | 1 failed (`2767-scripts-plugin-sh-filter-akashic-records.log`) |
| Let a nested restore failure propagate | `a refused delete whose nested restore fails is announced once and never resent` | 1 failed; resent with a second notice (`2768-scripts-plugin-sh-filter-akashic-records.log`) |
| Restore every entry of a refused subtree | `make local over a mount follows the delete ruling` | 1 failed; intact attachment re-downloaded (`2769-scripts-plugin-sh-filter-akashic-records.log`) |
| Announce the refusal before the parent restore | `a refused delete is announced once when its own restore has to be retried` | 1 failed; notice before a failed restore (`2772-scripts-plugin-sh-filter-akashic-records.log`) |
| Restore the delete markers in the plain local-delete path | `a refused delete reads as refused for a forget that shares its queued operation` | 1 failed; refusal read as accepted (`2773-scripts-plugin-sh-filter-akashic-records.log`) |
| Mark a standalone top delete as mounted | `standalone nested top delete is still Leave` | 1 failed; no Leave (`2774-scripts-plugin-sh-filter-akashic-records.log`) |
| Resolve the root before the mounted short-circuit | `a mounted top delete is a no-op even when the root is not in view` | 1 failed; threw (`2775-scripts-plugin-sh-filter-akashic-records.log`) |
| Relist the nested root before restoring it | Refused-delete regressions | 6 failed; nested note restored empty (`2776-scripts-plugin-sh-filter-akashic-records.log`) |
| Let the parent trash inside a mount | `other device gets one trash pass with unsynced nested edits rescued` | 1 failed (`2777-scripts-plugin-sh-filter-akashic-records.log`) |
| Let the parent trash non-empty folders | Same | 1 failed; unsynced disk edit trashed before rescue (`2778-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 8 (2026-12-10): deletes covering mounted roots now route
one parent-root delete while suppressing nested-root descendant operations. A
`nested_root` refusal rolls back any pending or completed Make-local boundary, restores both
trees and shows the exact one-per-attempt notice; an allowed delete remains one
parent batch. Mounted top markers never invoke standalone root trash/leave
actions. All eleven isolated mutations below were killed and restored; the final
focused gate passed **205/205** (`2749-scripts-plugin-sh-filter-akashic-records.log`),
and the full plugin gate passed **1,834** tests with **55 skipped**, lint,
typechecks, build and package checks (`2750-scripts-plugin-sh-check.log`).

| 3R-2a Task 8 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Disable mounted-top delete routing | `delete covering a mounted top routes one parent delete and suppresses nested deletes` | 1 failed; the delete became a standalone nested top deletion (`2721-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable mounted descendant-delete suppression | Same router regression | 1 failed; the nested note produced its own delete route (`2722-scripts-plugin-sh-filter-akashic-records.log`) |
| Route `nested_root` through the ordinary result cases | `deleting a folder holding a mounted root without manager is undone` | 1 failed; no refusal notice or restore occurred (`2723-scripts-plugin-sh-filter-akashic-records.log`) |
| Invert mounted versus standalone top-delete handling | `standalone nested top delete is still Leave`; `owner deleting a mounted folder trashes it as one batch` | 2 failed; standalone Leave was skipped and mounted root trash was called (`2724-scripts-plugin-sh-filter-akashic-records.log`) |
| Finalize Make local after a refused result | `make local stops finalization when the delete ruling refuses it` | 1 failed; the refused local item was completed (`2725-scripts-plugin-sh-filter-akashic-records.log`) |
| Keep the temporary Make-local boundary during refusal restore | `make local over a mount follows the delete ruling` | 1 failed; the boundary hid the restore path (`2726-scripts-plugin-sh-filter-akashic-records.log`) |
| Skip mounted-root redownload after restoring the parent | `deleting a folder holding a mounted root without manager is undone` | 1 failed; the nested note stayed absent (`2727-scripts-plugin-sh-filter-akashic-records.log`) |
| Remove the final period from the refused-delete notice | Same refused-delete regression | 1 failed; exact copy mismatch (`2728-scripts-plugin-sh-filter-akashic-records.log`) |
| Retain mounted-delete suppression after an unrelated event | `delete covering a mounted top routes one parent delete and suppresses nested deletes` | 1 failed; a later legitimate nested delete was swallowed (`2741-scripts-plugin-sh-filter-akashic-records.log`) |
| Ignore a completed Make-local boundary when a delayed refusal arrives | `late make local refusal rolls back its completed boundary` | 1 failed; the exclusion hid the restore path (`2742-scripts-plugin-sh-filter-akashic-records.log`) |
| Treat every child delete inside a mounted root as a missing mounted top | `deleting one item inside a mounted root stays inside that root` | 1 failed; the nested delete never reached its own root (`2746-scripts-plugin-sh-filter-akashic-records.log`) |

The required one-shot E2E run completed **54/55** tests; its only failure was the
pre-existing live thumbnail timing case waiting for `thumbnail-prefetch.png` to
commit (`2733-scripts-e2e-sh.log`). It was not rerun, per R-pre6.

Milestone 3R-2a Task 7 fix round 3 (2026-12-10): NB2 now consumes each handover
merge with an atomic document-update/disk-baseline commit and retires its marker.
The 15-row merge table checks exact text, a second ingestion/write-back with no
Yjs update, and disk/relay equality. Recovery covers failed write-back, further
disk edits and an actual IndexedDB transaction abort. This supersedes round 2's
requirement to retain the old handover marker until write-back: the newly
ingested disk text is now the durable baseline. All five mutations below were
killed and restored; evidence is appended under `## Fix round 3` in the Task 7 report.

| 3R-2a Task 7 fix round 3 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Keep the old in-memory disk baseline and handover marker after ingestion | `handover merges` table | 12 failed, including reviewer row `aXX` instead of `aX` (`2698-scripts-plugin-sh-filter-akashic-records.log`) |
| Append the merged update outside the baseline transaction | `a failed handover ingestion transaction keeps the original baseline and update together for retry` | 1 failed; aborted baseline transaction leaves an extra durable update (`2699-scripts-plugin-sh-filter-akashic-records.log`) |
| Omit live tombstones for disk baseline positions removed by the merge | `retries a handover merge ... (abXc → abXYc)` | 1 failed; subsequent `Y` insertion is lost (`2700-scripts-plugin-sh-filter-akashic-records.log`) |
| Forget parent rows before `markAdoptionCopied`, moving the forgotten checkpoint with it | `copy failure never forgets`; folder/file restart at `forgotten` | 3 failed; source missing before marker and recovery fails (`2701-scripts-plugin-sh-filter-akashic-records.log`) |
| Route `moved` receipts into `not_found` | `moved results are re-queued, not recreated` | 1 failed; second request goes to R instead of N (`2702-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 7 fix round 2 (2026-12-10): handover ingestion merges the
acknowledged disk baseline, durable Yjs text and current disk text. All three
required text/identity cases pass at both `imported` and `copied`; independent
disk edits preserve unseen durable text, while saved shared edits appear once.
The six isolated mutations below were killed and restored. Evidence is appended
under `## Fix round 2` in the Task 7 report.

| 3R-2a Task 7 fix round 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Replace durable text directly with disk text | `merges disk and durable edits on adoption restart` (independent disk edit, imported/copied) | 2 failed; relay loses ` remote` (`2681-scripts-plugin-sh-filter-akashic-records.log`) |
| Concatenate shared insertions instead of reusing them | `saved editor changes survive`; `merges disk and durable edits` | 6 failed; saved typing and replayed disk edits duplicate (`2682-scripts-plugin-sh-filter-akashic-records.log`) |
| Clear the handover marker before write-back succeeds | `retries a handover merge after restart before disk write-back without duplicating identities` | 1 failed; durable marker already absent after write-back failure (`2683-scripts-plugin-sh-filter-akashic-records.log`) |
| Infer durable changes from a fresh string diff instead of Yjs identities | `handover merges base "abc", live "ac", disk "local abc"` | 1 failed; repeat merge produces `local al ac` (`2684-scripts-plugin-sh-filter-akashic-records.log`) |
| Forget parent rows before `markAdoptionCopied`, moving the forgotten checkpoint with it | `copy failure never forgets`; folder/file restart at `forgotten` | 3 failed; source missing before marker and recovery fails (`2685-scripts-plugin-sh-filter-akashic-records.log`) |
| Route `moved` receipts into `not_found` | `moved results are re-queued, not recreated` | 1 failed; second request goes to R instead of N (`2686-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 7 fix round 1 (2026-12-10): deferred attachment discovery and
reconciliation preserve the original renamed node without transfers. Saved
editor typing survives adoption restarts at `imported` and `copied` with exact
relay text and original Yjs identities. All five isolated mutations below were
killed and restored; evidence is appended under `## Fix round 1` in the Task 7 report.

| 3R-2a Task 7 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Discover a deferred rename destination as an untracked attachment | `an attachment renamed during imported keeps one original node without create or upload` | 1 failed; a new-node create precedes the original rename (`2664-scripts-plugin-sh-filter-akashic-records.log`) |
| Reconcile the old attachment path before deferred rename replay | Same attachment regression | 1 failed; an unnecessary download range was requested (`2665-scripts-plugin-sh-filter-akashic-records.log`) |
| Omit durable handover baseline persistence | `saved editor changes survive adoption restart at imported/copied with their Yjs identity` | 2 failed; relay duplicates ` before` (`2666-scripts-plugin-sh-filter-akashic-records.log`) |
| Forget parent rows before `markAdoptionCopied`, retaining the forget checkpoint | `copy failure never forgets the parent before markAdoptionCopied`; folder/file crashes at `forgotten` | 3 failed; source absent before marker and restart cannot recover (`2667-scripts-plugin-sh-filter-akashic-records.log`) |
| Route `moved` results through `not_found` | `moved results are re-queued, not recreated` | 1 failed; second request reaches R instead of N (`2668-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 7 (2026-12-10): split adoption journals the local-store
handoff, flushes and detaches documents, preserves operation/transfer identities,
and retires parent state only after a durable copied marker. Folder and file
adoptions are restarted after all ten handoff checkpoints with byte preservation,
zero attachment transfers, exact Yjs state vectors and no duplicate update rows.
The eight isolated mutations below were killed and restored. Full TDD, store
inventory, gate and scope evidence is in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-7-report.md`.

| 3R-2a Task 7 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Forget parent rows before `markAdoptionCopied`, retaining the forget checkpoint | `copy failure never forgets the parent before markAdoptionCopied`; `adoption resumes after a crash at every step` (folder/file, forgotten) | 3 failed; source missing before the marker and recovery cannot converge (`2638-scripts-plugin-sh-filter-akashic-records.log`) |
| Route `moved` results through `not_found` | `moved results are re-queued, not recreated` | 1 failed; a second operation reached the parent instead of the nested root (`2639-scripts-plugin-sh-filter-akashic-records.log`) |
| Skip the durable adoption relist flag | `a pre-split rename seen late is applied by the relist` | 1 failed; the adoption relist flag remains uncleared (`2640-scripts-plugin-sh-filter-akashic-records.log`) |
| Let the initial relist recreate a path with a deferred local rename | `a vault rename during adoption reaches the nested root once` | 1 failed; an extra create remained in the vault-event journal (`2641-scripts-plugin-sh-filter-akashic-records.log`) |
| Bypass the viewer gate for a handed-over editor baseline | `a handed-over editor baseline still obeys the viewer write gate` | 1 failed; private typing entered the shared Yjs document (`2642-scripts-plugin-sh-filter-akashic-records.log`) |
| Permit late thumbnail cache writes by the retired owner | `an in-flight thumbnail cannot recreate parent state after adoption` | 1 failed; the parent cache row was recreated (`2643-scripts-plugin-sh-filter-akashic-records.log`) |
| Import without first clearing the destination | `subtree export imports every durable local record idempotently` | 1 failed; repeated import duplicated the Yjs update row (`2644-scripts-plugin-sh-filter-akashic-records.log`) |
| Adopt unsyncable records by historical path despite captured identities | `renamed adoption keeps new unsyncable records at the vacated path in the parent` | 1 failed; the replacement record disappeared from the parent (`2645-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 6 fix round 3 (2026-12-10): restarting after exact-filename
reuse preserves the replacement node in the parent path index. Delete and rename
coverage spans all six id orderings of replacement, retained row and mount. Both
isolated mutations below were killed and restored. Full evidence is appended
under `## Fix round 3` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-6-report.md`.

| 3R-2a Task 6 fix round 3 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Index durable rows before loading every mount's ownership | Restart after mount path reuse, replacement < retained < mount, local delete and rename | 2 failed / 10 passed; neither operation reached the parent (`2612-scripts-plugin-sh-filter-akashic-records.log`) |
| Classify mounted descendants as absent during parent relists | `parent relist after a split never removes the subtree` | 1 failed; both subtree files trashed (`2613-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 6 fix round 2 (2026-12-10): vacated mount paths can be
reused by local creates and remote upserts, while adoption ownership stays tied
to the originally retained node ids. Coverage includes exact-filename reuse,
restart, subsequent folder renames, and clearing ownership when adoption ends.
All six isolated mutations below were killed and restored. Full evidence is
appended under `## Fix round 2` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-6-report.md`.

| 3R-2a Task 6 fix round 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Treat the historical source path as a live boundary again | Local creates and remote upserts at the vacated mount path, with retained descendants | 4 failed; creates suppressed and remote file absent (`2597-scripts-plugin-sh-filter-akashic-records.log`) |
| Leave retained records in the parent's path index | Local note reusing the exact retained filename | 2 failed; only the folder create reached the server (`2598-scripts-plugin-sh-filter-akashic-records.log`) |
| Let replacement-folder renames repath retained records | Local and remote renames after vacated-path reuse | 4 failed; retained `Shared/x.md` row changed to `Reused/x.md` (`2599-scripts-plugin-sh-filter-akashic-records.log`) |
| Skip live ownership cleanup when adoption clears | `mount source ownership exists only while adoption is needed (account update)` | 1 failed; source marker remained (`2600-scripts-plugin-sh-filter-akashic-records.log`) |
| Ignore captured retained identities | Fix round 1's renamed-split source-path adoption regression | 1 failed; adoption barrier missing (`2601-scripts-plugin-sh-filter-akashic-records.log`) |
| Classify mounted descendants as absent during parent relists | `parent relist after a split never removes the subtree` | 1 failed; both subtree files trashed (`2602-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 6 fix round 1 (2026-12-10): regression coverage now includes
first discovery after a mount rename with unsynced descendants, local placement
refresh before a pending flush, overlapping discovery and a role downgrade, and
conflict-copy operations produced while draining deferred events. All six
isolated mutations below were killed and restored. Full TDD and gate evidence is
appended under `## Fix round 1` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-6-report.md`.

| 3R-2a Task 6 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Detect adoption only by the mount's current path | `first discovery of a renamed split preserves unsynced descendants` (ancestry and source path) | 2 failed; adoption flag missing (`2578-scripts-plugin-sh-filter-akashic-records.log`) |
| Omit the local tree commit's mounted-placement notification | `local rename of a mounted ... refreshes placement before a pending flush` (top and containing folder) | 2 failed; placements still used the old paths at `applyOps` entry (`2579-scripts-plugin-sh-filter-akashic-records.log`) |
| Return the in-flight discovery without applying newer account metadata | `overlapping tree discovery and account downgrade applies the latest role and checks access` | 1 failed; editor role and old name retained (`2580-scripts-plugin-sh-filter-akashic-records.log`) |
| Return unconditionally after draining deferred events | `sends a conflict copy queued by a deferred upsert in the same reconciliation` | 1 failed; zero `applyOps` calls (`2581-scripts-plugin-sh-filter-akashic-records.log`) |
| Let the parent relist classify nodes below a mount as absent | `parent relist after a split never removes the subtree` | 1 failed; both subtree files trashed (`2582-scripts-plugin-sh-filter-akashic-records.log`) |
| Drop the original mount source path from the durable boundary | `first discovery of a renamed split preserves unsynced descendants by source path for adoption` | 1 failed / 1 passed; path-only ownership lost while ancestry remained protected (`2583-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 6 (2026-12-10): mounted-root boundaries preserve handed-over
records through parent relists and restarts, keep surviving direct grants outside
parent cleanup, and retain the existing role gate and one-pass access-loss rescue.
All nine isolated mutations below were killed and restored before the final plugin gate.
Full implementation, TDD, gate and scope evidence is in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-6-report.md`.

| 3R-2a Task 6 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Let the parent relist classify nodes below a mount as absent | `parent relist after a split never removes the subtree` | 1 failed; both subtree files were trashed (`2547-scripts-plugin-sh-filter-akashic-records.log`) |
| Include handed-over records in parent document startup | `restart never ingests a handed-over file mount as a parent document` | 1 failed; startup ingested the moved note in the parent (`2548-scripts-plugin-sh-filter-akashic-records.log`) |
| Remove the parent adapter's mounted-content guard | `the parent adapter can rename a mount top but cannot read or write its content` | 1 failed; the parent read was admitted (`2549-scripts-plugin-sh-filter-akashic-records.log`) |
| Treat a surviving direct nested grant as lost with its parent | `losing the parent keeps a directly granted nested root` (account and kick) | 2 failed; the surviving nested record was removed (`2550-scripts-plugin-sh-filter-akashic-records.log`) |
| Include local notes below a mount in the parent's binding plan | `binding a parent never imports local notes below a snapshot mount` | 1 failed; the nested note entered the parent's upload plan (`2551-scripts-plugin-sh-filter-akashic-records.log`) |
| Bypass the mounted-top and local-to-mounted move-back guards | `into or out of a mounted root moves back` | 3 failed; moves became creates or placement writes (`2552-scripts-plugin-sh-filter-akashic-records.log`) |
| Skip the access check after a mounted account role change | `a mounted account role downgrade immediately closes the write gate` | 1 failed; the runtime retained editor access (`2557-scripts-plugin-sh-filter-akashic-records.log`) |
| Let overlapping removals restart the access-loss lifecycle | `trashing the parent root removes the mounted root once (overlapping=true)` | 1 failed; the nested rescue pass was skipped (`2558-scripts-plugin-sh-filter-akashic-records.log`) |
| Skip the role check when only a direct viewer grant survives parent loss | `losing inherited write access applies the surviving direct viewer grant` | 1 failed; the standalone runtime retained editor access (`2564-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 4 fix round 2 (2026-12-10): accepting an
invitation now merges with a newer active direct grant on every group member.
Equal or higher active roles and their grant rows remain unchanged; lower
active roles are raised in place; and the answered invitation no longer
competes as a second active row. The RED covering gate failed both new
regressions (`2500-scripts-test-backend-sh-tests-test-sync-.log`); the final
focused gate passed **724/724**
(`2502-scripts-test-backend-sh-tests-test-sync-.log`), and the full backend
gate passed **2,440/2,440** (`2505-scripts-test-backend-sh-q.log`). The isolated
mutation below failed and was restored before the final full gate. Full
evidence is appended under `## Fix round 2` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-4-report.md`.

| 3R-2a Task 4 fix round 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Restore unconditional replacement of an active grant during acceptance | `test_accept_preserves_a_higher_active_direct_grant` | 1 failed; accepting the viewer invitation replaced the manager grant and returned viewer access (`2503-scripts-test-backend-sh-tests-test-sync-.log`) |

Milestone 3R-2a Task 4 fix round 1 (2026-12-10): invitation collisions now
resolve atomically from the recipient's lead-root state. Owner recipients are a
no-op; companions join an existing waiting lead invitation or are granted at an
active direct grantee's lead role; existing waiting or equal/higher companion
access is skipped; and links are written only for companion invitations or
grants actually created. Withdrawing the lead withdraws the waiting group,
while withdrawing one companion leaves the rest answerable. Public invitation
responses now require `companions`. The RED covering gate failed the seven new
regressions (`2478-scripts-test-backend-sh-tests-test-sync-.log`); the final
covering gate passed **916/916**
(`2495-scripts-test-backend-sh-tests-test-sync-.log`), and the full backend gate
passed **2,438/2,438** (`2496-scripts-test-backend-sh-q.log`). All ten isolated
mutations below failed and were restored before the final gates. Full evidence
is appended under `## Fix round 1` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-4-report.md`.

| 3R-2a Task 4 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Upsert every companion link before resolving the lead collision | `test_inviting_the_owner_is_a_noop_and_does_not_relink_companions`; `test_invite_skips_a_companion_already_held_at_the_lead_role`; `test_invite_skips_a_companion_with_an_existing_waiting_invitation` | 3 failed; the owner link was reassigned and skipped active/waiting companions were linked (`2484-scripts-test-backend-sh-tests-test-sync-.log`) |
| Suppress companion members when the lead already has a waiting invitation | `test_companions_join_an_existing_waiting_lead_invitation` | 1 failed; the legacy lead remained visible without its requested companions (`2485-scripts-test-backend-sh-tests-test-sync-.log`) |
| Suppress companion grants for an active direct lead grantee | `test_active_lead_grantee_receives_direct_companion_grants` | 1 failed; both direct companion grants were absent (`2486-scripts-test-backend-sh-tests-test-sync-.log`) |
| Withdraw only the lead invitation | `test_withdrawing_the_lead_withdraws_the_group_and_allows_reinvite` | 1 failed; both companion invitations remained waiting (`2487-scripts-test-backend-sh-tests-test-sync-.log`) |
| Make public `Invitation.companions` optional again | `test_invitation_openapi_requires_companions` | 1 failed; OpenAPI omitted `companions` from `required` (`2488-scripts-test-backend-sh-tests-test-contr.log`) |
| Grant active recipients the newly requested role instead of their direct lead role | `test_active_lead_grantee_receives_direct_companion_grants` | 1 failed; viewer companion grants became manager grants (`2489-scripts-test-backend-sh-tests-test-sync-.log`) |
| Give joined companion invitations the newly requested role instead of the waiting lead role | `test_companions_join_an_existing_waiting_lead_invitation` | 1 failed; viewer group companions became manager invitations (`2490-scripts-test-backend-sh-tests-test-sync-.log`) |
| Ignore the recipient's equal/higher role on a companion | `test_invite_skips_a_companion_already_held_at_the_lead_role` | 1 failed; an existing manager grant was downgraded to editor (`2491-scripts-test-backend-sh-tests-test-sync-.log`) |
| Do not skip a companion with an existing waiting invitation | `test_invite_skips_a_companion_with_an_existing_waiting_invitation` | 1 failed; the duplicate insert hit the waiting-invitation uniqueness constraint (`2492-scripts-test-backend-sh-tests-test-sync-.log`) |
| Withdraw the complete group for any member, not only the lead | `test_withdrawing_the_lead_withdraws_the_group_and_allows_reinvite` | 1 failed; withdrawing one companion removed the lead and other companion from the recipient's list (`2494-scripts-test-backend-sh-tests-test-sync-.log`) |

Milestone 3R-2a Task 4 (2026-12-10): invitation groups expose one lead row
with companion file roots, answer the complete group atomically, and preserve
the recipient-independent invitation query path. Later companion grants copy
only direct active lead grants, preserve higher roles, raise lower roles, and
emit transactional account-feed access changes. The required RED gate had
**16 failures** (`2460-scripts-test-backend-sh-tests-test-sync-.log`); the final
required focused gate passed **716/716**
(`2472-scripts-test-backend-sh-tests-test-sync-.log`). The route/OpenAPI
covering gate passed **919/919**
(`2463-scripts-test-backend-sh-tests-test-sync-.log`), and the restored
mutation regression set passed **18/18**
(`2471-scripts-test-backend-sh-tests-test-sync-.log`). All six isolated
mutations below failed and were restored. The full backend gate passed
**2,431/2,431** with warnings treated as errors
(`2473-scripts-test-backend-sh-q.log`). Implementation and TDD details are in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-4-report.md`.

| 3R-2a Task 4 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Accept only the lead invitation | `test_accept_answers_the_group_atomically` | 1 failed; the injected second-member failure was never reached (`2465-scripts-test-backend-sh-tests-test-sync-.log`) |
| Grant companions to inherited People rows | `test_grant_companions_gives_current_direct_grantees_the_files` | 1 failed; two forbidden manager grants were created for the inherited-only person (`2466-scripts-test-backend-sh-tests-test-sync-.log`) |
| Skip the same-owner check | `test_companion_must_share_the_owner` | 1 failed; an authorized manager could attach another owner's root (`2467-scripts-test-backend-sh-tests-test-sync-.log`) |
| Allow a folder as a companion | `test_companion_must_be_a_file_root` | 1 failed; the folder was accepted instead of concealed (`2468-scripts-test-backend-sh-tests-test-sync-.log`) |
| Skip SHARE authorization on the lead and companions | `test_grant_companions_requires_share_on_lead_and_file_root` | 4 failed; direct and inherited editors/viewers attached the companion (`2469-scripts-test-backend-sh-tests-test-shari.log`) |
| Remove the companions route's device guard | `test_every_route_has_exactly_one_guard`; `test_companions_route_is_guarded_and_returns_no_content` | 2 failed; inventory found zero guards and an unauthenticated malformed body reached content-type validation (`2470-scripts-test-backend-sh-tests-test-route.log`) |

Task 3 fix round 1 (2026-12-10): completed operation receipts project their node
in the destination tree after a split without re-execution. Nested-root renames
resolve parent mount collisions with the existing keep-both convention; callers
authorized only on the nested root receive identical response bytes for taken
and free parent names, apart from the requested name. Parent-side mount renames
keep their ordinary per-operation collision result. The split route declares its
409 error envelope. After the create-first batch refinement and restoration of
all five isolated mutations below, the final covering gate passed **311/311**
(`2454-scripts-test-backend-sh-tests-test-sync-.log`). The initial covering run
passed **310/310** (`2442-scripts-test-backend-sh-tests-test-sync-.log`) and the
initial restored regression set passed **14/14**
(`2448-scripts-test-backend-sh-tests-test-sync-.log`). The final full backend
gate passed **2,413/2,413** (`2456-scripts-test-backend-sh-q.log`), relay tests
passed **88/88** (`2443-scripts-plugin-sh-filter-akashic-records.log`), and the
final live e2e run passed **55/55** with all 82 log canaries rejected
(`2455-scripts-e2e-sh.log`). Full commands and RED/GREEN
evidence are appended under `## Fix round 1` in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-3-report.md`.

| 3R-2a Task 3 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Return the original completed receipt's node after handoff | `test_completed_op_receipt_after_split_has_current_parent_without_reexecution` | 8 failed; folder/file split retries returned the old parent id (`2444-scripts-test-backend-sh-tests-test-sync-.log`) |
| Restore the parent collision error on the nested-root rename path | `test_nested_only_manager_rename_conceals_parent_name_collisions`; `test_nested_file_rename_collision_does_not_abort_tree_batch` | 3 failed; direct-only manager renames and the file rename batch returned 409 instead of 200 (`2445-scripts-test-backend-sh-tests-test-sync-.log`) |
| Bypass the ordinary parent-side mount rename collision guard | `test_parent_mount_rename_collision_is_per_op_and_leaves_root_unchanged` | 2 failed; folder/file mount renames returned `ok` instead of `name_taken` (`2446-scripts-test-backend-sh-tests-test-sync-.log`) |
| Remove the split route's 409 declaration | `test_split_openapi_declares_conflict_error_envelope` | 1 failed; the split operation had no 409 response (`2447-scripts-test-backend-sh-tests-test-contr.log`) |
| Omit the already identified file node from the tree rename helper call | `test_nested_file_rename_collision_does_not_abort_tree_batch[False]` | 1 failed, 1 control passed; the create-first batch returned 500 from the singleton lookup (`2453-scripts-test-backend-sh-tests-test-sync-.log`) |

Milestone 3R-2a Task 3 (2026-12-10): transactional splits preserve content and
ids, return moved-node redirects, and trash nested roots with their mount batch.
The required RED command had **24 failures** after correcting the fixture
(`2398-scripts-test-backend-sh-tests-test-sync-.log`); the required focused GREEN
command passed **132/132** (`2408-scripts-test-backend-sh-tests-test-sync-.log`).
Additional regressions cover HTTP redirect serialization, contentless mounts,
hidden redirect receipts, restore races, post-commit publication and stale
parent-tagged relay connections on actual deletion. All 19 isolated mutations
below failed and were restored. Relay tests passed **88/88**
(`2431-scripts-plugin-sh-filter-akashic-records.log`), relay typechecking passed
(`2433-scripts-plugin-sh-filter-akashic-records.log`), and the single live e2e
run passed **55/55** with all 82 log mutations rejected and clean service logs
(`2434-scripts-e2e-sh.log`). The full backend gate passed **2,399/2,399** with
warnings treated as errors (`2432-scripts-test-backend-sh-q.log`). Implementation
and TDD details are in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-3-report.md`.

| 3R-2a Task 3 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Write `node.removed` for split descendants | `test_split_emits_one_root_mounted_and_no_removals` | 1 failed; four forbidden removal events appeared (`2409-scripts-test-backend-sh-tests-test-sync-.log`) |
| Skip the open/committing upload busy check | `test_split_refuses_while_busy` | 2 failed; busy splits returned 200 instead of 409 (`2424-scripts-test-backend-sh-tests-test-sync-.log`) |
| Return `not_found` for a moved node | `test_ops_on_moved_nodes_answer_moved` | 1 failed; HTTP response lost the moved status and destination (`2411-scripts-test-backend-sh-tests-test-sync-.log`) |
| Allow editors to delete over mounts | `test_delete_over_a_mount` | 2 failed; refused deletes became successful (`2412-scripts-test-backend-sh-tests-test-sync-.log`) |
| Require READ instead of SHARE for split | `test_split_needs_share_permission` | 2 failed; editor/viewer requests returned 200 instead of concealed 404 (`2413-scripts-test-backend-sh-tests-test-sync-.log`) |
| Ignore the tuple bound to an intent | `test_split_is_idempotent_by_intent` | 1 failed; a conflicting tuple returned 200 (`2425-scripts-test-backend-sh-tests-test-sync-.log`) |
| Raise the explicit depth cap to nine | `test_depth_9_is_refused` | 2 failed; both direct and reparenting cases reached the policy invariant instead of returning 409 (`2415-scripts-test-backend-sh-tests-test-sync-.log`) |
| Omit the parent's revision-floor bump | `test_split_bumps_both_client_floors` | 1 failed; the parent floor stayed zero (`2416-scripts-test-backend-sh-tests-test-sync-.log`) |
| Make the sharer the new root's owner | `test_manager_split_preserves_parent_owner` | 1 failed; the same-owner invariant rejected the manager split (`2417-scripts-test-backend-sh-tests-test-sync-.log`) |
| Allow uploads on a mount | `test_upload_cannot_attach_content_to_a_mount` | 1 failed; upload start was accepted (`2418-scripts-test-backend-sh-tests-test-sync-.log`) |
| Replay a cached redirect without revalidation | `test_moved_receipt_does_not_reveal_a_trashed_nested_root` | 1 failed; the hidden destination id was returned (`2419-scripts-test-backend-sh-tests-test-sync-.log`) |
| Omit document kicks for batch-trashed roots | `test_delete_over_a_mount` | 2 failed; the moved note had no kick to close a stale parent tag (`2420-scripts-test-backend-sh-tests-test-sync-.log`) |
| Allow direct trash of a nested root | `test_nested_root_lifecycle_requires_the_mount` | 1 failed; trash returned 204 instead of 409 (`2426-scripts-test-backend-sh-tests-test-sync-.log`) |
| Skip the nested-root restore conflict | `test_nested_root_lifecycle_requires_the_mount` | 1 failed; restore returned 404 instead of the required 409 (`2422-scripts-test-backend-sh-tests-test-sync-.log`) |
| Commit the split before applying access events | `test_split_is_one_transaction_and_publishes_only_after_commit` | 1 failed; injected failure left changed database state (`2423-scripts-test-backend-sh-tests-test-sync-.log`) |
| Allow a mount as a move destination | `test_ops_on_moved_nodes_answer_moved` | 1 failed; the move returned ok instead of invalid_parent (`2427-scripts-test-backend-sh-tests-test-sync-.log`) |
| Omit descendants from root purge | `test_purging_a_trashed_parent_root_purges_its_nested_roots` | 1 failed, 2 controls passed; parent purge violated immediate FKs (`2428-scripts-test-backend-sh-tests-test-sync-.log`) |
| Remove the split route's device guard | `test_split_route_guard_and_validation`; `test_root_route_inventory_is_complete_and_device_guarded` | 2 failed; authentication and one-guard inventory checks caught it (`2429-scripts-test-backend-sh-tests-test-sync-.log`) |
| Remove the relay renewal root-mismatch check | `a connection tagged with the parent closes at renewal once validation names the nested root` | 1 failed, 63 skipped; the stale connection did not close (`2430-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-2a Task 2 (2026-12-10): one transactional access diff now drives
nested-root kicks and account events; People exposes effective inherited roles
without ancestor metadata. The required RED gate had 24 failing regressions
(`2377-scripts-test-backend-sh-tests-test-sync-.log`); the restored required
focused gate passed **747/747** (`2381-scripts-test-backend-sh-tests-test-sync-.log`).
The affected account-feed and sharing-API suites also passed in the **140/140**
covering run (`2379-scripts-test-backend-sh-tests-test-sync-.log`). The initial
API fixture's live-client teardown error was eliminated by reusing the existing
fake-client fixture. All four isolated mutations below failed and were restored.
The final full backend gate passed **2,362/2,362** with warnings treated as errors
(`2386-scripts-test-backend-sh-q.log`). Implementation details are recorded in
`.superpowers/sdd/2026-12-10-3r2a-share-part-of-a-folder/task-2-report.md`.

| 3R-2a Task 2 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Omit descendants from `capture_access` | `test_role_change_on_the_parent_kicks_nested_roots[False]` | 1 failed, 1 control passed; both nested kicks were missing (`2382-scripts-test-backend-sh-tests-test-sync-.log`) |
| Bypass the inherited-role floor in `set_role` | `test_inherited_role_cannot_be_lowered_or_removed[viewer]` and `[editor]` | 2 failed, 2 controls passed; lower/equal requests returned 200 instead of 409 (`2383-scripts-test-backend-sh-tests-test-sync-.log`) |
| Accept removal/leave of an inherited-only person | `test_inherited_role_cannot_be_lowered_or_removed[remove]` and `[leave]` | 2 failed, 2 controls passed; requests returned 204 instead of 409 (`2384-scripts-test-backend-sh-tests-test-sync-.log`) |
| Append the ancestor's name to an inherited People display name | `test_nested_grantee_learns_nothing_of_the_parent` | 1 failed; People contained the private ancestor name (`2385-scripts-test-backend-sh-tests-test-sync-.log`) |

Milestone 3R-2a Task 1 (2026-12-10): schema 9, nested-root inheritance,
private parent/lead metadata, mount views and revision-7 discovery are covered by
the focused backend gate. The initial RED run failed at the absent schema and
revision contracts (`2348-scripts-test-backend-sh-tests-test-sync-.log`); the
restored focused run passed all **128/128** cases
(`2360-scripts-test-backend-sh-tests-test-sync-.log`). The full backend gate
passed **1,995/1,995** (`2361-scripts-test-backend-sh-q.log`), and live e2e
passed **55/55** with all 82 log mutations detected and clean service logs
(`2362-scripts-e2e-sh.log`). All three required isolated mutations failed at
their intended assertions and were restored.

| 3R-2a Task 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Ignore ancestors in `vault_role` | `test_access_flows_down` | 1 failed; inherited editor role became invisible (`2357-scripts-test-backend-sh-tests-test-sync-.log`) |
| Fill `RootInfo.parent` without checking the caller's parent role | `test_nested_grantee_does_not_see_parent` | 1 failed; the direct-only grantee received the parent and mount ids (`2358-scripts-test-backend-sh-tests-test-sync-.log`) |
| Drop the revision filter from `list_roots` | `test_revision_6_never_lists_a_nested_root` | 1 failed; revision 6 listed the nested root (`2359-scripts-test-backend-sh-tests-test-api-s.log`) |

Task 1 fix round 1 added durable account-feed nesting provenance and corrected
the mount-descendant regression setup. Both isolated mutations failed at the
intended assertion and were restored.

| 3R-2a Task 1 fix round 1 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Replace recorded account-event nesting provenance with the live-vault `LEFT JOIN` | `test_revision_6_omits_purged_nested_event_and_keeps_top_level_event` | 1 failed; revision 6 received the purged nested root id while the top-level event remained (`2372-scripts-test-backend-sh-tests-test-accou.log`) |
| Disable descendant suppression below a mount node | `test_mount_node_renders_as_mount` | 1 failed; the parent snapshot exposed the node beneath the mount (`2368-scripts-test-backend-sh-tests-test-sync-.log`) |

Milestone 3R-1 final-review P4 (2026-12-09): F24–F30 now use root-scoped
trash context, Obsidian's positioned `Menu`, an all-root/pending-work completion
projection, the registry's saved auto-add preference, one shared people-change
invalidation, and the main workspace document. R5/R10 device expectations now
match item-subtree Make local and placement-only compatibility. The initial P4
RED run failed **10 cases** (`1818-scripts-plugin-sh-filter-akashic-records.log`);
the restored P4 set passed **13/13** (`1841`), and the final nine-suite focused
gate passed **227/227** (`1853`). Full plugin/live gates remain reserved for the
controller. All eleven isolated mutations below failed and were restored.
Commands, per-finding evidence and files changed:
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P4-report.md`.

| Final-review P4 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: require the legacy singleton binding before opening trash | `P4 F24 opens item trash for the active held root without a legacy binding` | 1 failed; command unavailable (`1842-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: build the account menu without calling `showAtMouseEvent` | `P4 F25 opens the account More actions in an Obsidian Menu` | 1 failed; native menu had zero show calls (`1843-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: ignore pending note/tree/file work in the completion projection | Three pending-work F26 cases | 3 failed; each reported `synced` instead of `syncing` (`1844-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: inspect only the aggregate's chosen transport state | F26 mixed live/offline case | 1 failed; reported `synced` instead of `offline` (`1845-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: force later Add selection's auto-add toggle back to true | `P4 F27 initializes later Add selection from the saved automatic-add preference` | 1 failed; toggle true instead of false (`1846-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: drop ShareModal's shared people-change publication | `P4 F28 publishes one people-change invalidation for every UI surface` | 1 failed; zero invalidations (`1847-scripts-plugin-sh-filter-akashic-records.log`) |
| M7: make the panel ignore the people-change invalidation | Panel F28 reload case | 1 failed; `peopleFor` remained at one call (`1848-scripts-plugin-sh-filter-akashic-records.log`) |
| M8: make the explorer ignore the people-change invalidation | Explorer F28 reload case | 1 failed; `peopleFor` remained at one call (`1849-scripts-plugin-sh-filter-akashic-records.log`) |
| M9: capture `activeDocument` instead of the workspace container document | `P4 F29 binds explorer and note-header DOM work to the main workspace document` | 1 failed; explorer held the popout document (`1850-scripts-plugin-sh-filter-akashic-records.log`) |
| M10: use the first listed root's role for trash | `P4 F24 looks up permissions for the captured root, not another held root` | 1 failed; viewer received Restore (`1851-scripts-plugin-sh-filter-akashic-records.log`) |
| M11: decorate Markdown views outside the bound main document | Note-header F29 main/popout case | 1 failed; popout received a header (`1852-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P3c (2026-12-09): F18rr and F20rr fixed through
the existing runtime change queue and conflict-copy journal. Retry timers enqueue;
Make local drains deferred work before readiness and remains retryable if that
drain cannot complete. Remote-removal copies retain their journal until the
vault-wide reservation succeeds, including feed retry and restart. Five new
regressions passed; the final six-suite focused gate passed **591/591**
(`1840-scripts-plugin-sh-filter-akashic-records.log`). An earlier focused gate
found the existing N4 crash-artifact cleanup regression; an optional journal
flag now limits reservation to actual removal rescues. No existing assertion was
weakened. Full lint/typecheck/build/e2e gates are reserved for the controller per
the P3c brief. Commands, RED/GREEN output and files changed:
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P3c-report.md`.

| Final-review P3c mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: retry timer calls flush directly | `P3c F18rr deferred retries share the Make-local commit queue and prepare late bytes` | 1 failed; flush ran during COMMIT (`1822-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: omit the pre-readiness deferred drain and completion check | Same deferred-retry regression | 1 failed; prepared bytes were not observed at deletion (`1838-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: delete the copy journal before reserving | Both `P3c F20rr completes a failed rescue reservation after %s` cases | 2 failed; bytes unreserved after retry/restart (`1829-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: skip unfinished reservation journals on removal retry | F20rr feed-retry case | 1 failed; reservation absent; restart control passed (`1831-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: restore relists outside the runtime queue | `P3c F18rr restore relisting waits for the runtime change queue` | 1 failed; relist ran before queued work completed (`1826-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: reserve every local-only split, including crash artifacts | Existing `N4 recovered crash artifacts are deleted before unbind drops their exclusion` | 1 failed; empty artifact survived cleanup (`1832-scripts-plugin-sh-filter-akashic-records.log`) |
| M7: accept an incomplete deferred drain | `P3c F18rr keeps preparation pending when deferred work cannot drain` | 1 failed; Make local resolved despite blocked work (`1839-scripts-plugin-sh-filter-akashic-records.log`) |

All seven mutations were isolated, failed as expected, and restored.

Milestone 3R-1 final-review P3b (2026-12-09): F18r, F20r and F21r now use
structural queue/lifecycle boundaries. Make local commits verification,
reservation/index publication and deletion in one runtime change-queue job;
remote removal preserves bytes without joining the upload queue; retirement
aborts runtime startup and joins in-flight starts. The restored P3b run passed
**7/7** cases (5 new, 2 strengthened existing transfer cases; spool 1807).
The broader four-suite run passed **468/468** (1799). The full plugin gate passed
with **exit 0, 30.3 seconds** (1809): lint, production/test typechecks,
**55 shared + 87 relay + 1,527 plugin tests**, builds, package/release checks.
The initial gate stopped at a callback-type lint error (1808), corrected before
the passing gate. The live gate passed **53/53** (1810): 9 API, 5 sharing,
9 note-sync, 20 file-sync and 10 roots tests, plus log-canary checks;
note propagation p95 was **21.1 ms**.
All six isolated mutations below failed at their intended assertions and were
restored. Commands, RED/GREEN outputs and files changed:
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P3b-report.md`.

| Final-review P3b mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: move Make-local readiness check outside the runtime queue job | `P3b F18r rechecks queued remote placeholders inside the Make-local commit` | 1 failed; late placeholder empty (`1801-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: wait on FileManager's serial queue before remote-removal preservation | F20r held `announcement` case in `syncFiles.test.ts` | 1 failed; following note event blocked (`1802-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: omit the rescue-copy vault-wide LR reservation | `P3b F20r remote removal rescues bytes with vault-wide LR while startUpload is held` | 1 failed; reservation absent (`1803-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: pass the runtime an unrelated AbortSignal | Both `P3b F21r retiring Add during runtime %s opens no sockets` cases | 2 failed; startup requested storage after retirement (`1804-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: return from retirement without joining starts | Same F21r cases | 2 failed; retirement finished before held startup settled (`1805-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: activate the shared feed hub during runtime construction | Same F21r cases | 2 failed; bearer acquired before runtime readiness (`1806-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P3 (2026-12-09): fixed F18–F23 with **22
regression cases**. Make local durably prepares and verifies placeholders through
the existing demand lane before the vault-wide LR commit; invitation acceptance
claims its root before the server mutation; root startup serializes and reuses
held runtimes; remote removal preserves unsent bytes without a transfer wait;
retirement cancels Add; the panel resumes/cancels legacy setup through its
existing journal; matching unheld owned roots can be reused with collision
planning. The restored seven-suite run passed **468/468** (spool 1758), the
lifecycle suite **121/121** (1776), and the full plugin gate passed after
gate-forced fixture corrections: **exit 0, 30.7 seconds** (1783), including lint,
production/test typechecks, **55 shared + 87 relay + 1,522 plugin tests**, builds,
package and release checks. The live gate then passed **53/53** with **exit 0,
59.7 seconds** (`1784-scripts-e2e-sh.log`): 9 API, 5 sharing, 9 note-sync,
20 file-sync and 10 roots tests, plus log-canary checks; note propagation p95
was **20.9 ms**. The first live run forced the same fresh-engine lifecycle
correction in its old migration/offline helpers; no live assertions were removed.
All 16 mutations below failed at their intended assertions and were restored.
Exact commands, original RED/GREEN excerpts, gate history, changed files and
lifecycle handoff:
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P3-report.md`.

| Final-review P3 mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: omit Make-local subtree preparation | Both `P3 F18` mobile mixed-folder/failed-verification cases | 2 failed; empty bytes / corrupt action resolved (`1761-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: omit durable preparation row | `P3 F18 failed verification keeps the server subtree and resumes durable preparation after restart` | 1 failed; pending preparation absent (`1762-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: bypass both demand-download SHA checks | Same failed-verification regression | 1 failed; corrupt action resolved (`1763-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: omit invitation acceptance claim | Both `P3 F19 acceptance claims the root before the server publishes its account event` event/reset cases | 2 failed; root started before acceptance response (`1764-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: bypass AccountSync claim waits | Same event/reset cases | 2 failed; premature root start (`1765-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: omit held-runtime reconciliation | `P3 F19 concurrent starts reconcile a held placement without replacing its runtime or duplicating bytes` | 1 failed; runtime identity changed (`1766-scripts-plugin-sh-filter-akashic-records.log`) |
| M7: restore upload/network wait in remote removal | Both `P3 F20 a %s upload cannot block removal and the following note edit` cases | 2 failed; following note blocked (`1767-scripts-plugin-sh-filter-akashic-records.log`) |
| M8: bypass RootActions retirement guard | Four `P3 F21 retirement cancels Add while %s is pending` cases | 4 failed; retired Add resolved (`1768-scripts-plugin-sh-filter-akashic-records.log`) |
| M9: bypass SyncEngine retirement guard | Four `P3 F21` engine retirement/start cases | 4 failed; retired startup resolved (`1769-scripts-plugin-sh-filter-akashic-records.log`) |
| M10: omit immediate main lifecycle retirement | `P3 F21 sign-out retires Add immediately while an earlier startup transition is pending` | 1 failed; late registry write (`1770-scripts-plugin-sh-filter-akashic-records.log`) |
| M11: hide pending setup controls | Both `P3 F22 real startup exposes an interrupted legacy journal in the panel` cases | 2 failed; Resume/Cancel missing (`1771-scripts-plugin-sh-filter-akashic-records.log`) |
| M12: omit cancelled setup registry cleanup | F22 Cancel case | 1 failed; setting-up row remains (`1772-scripts-plugin-sh-filter-akashic-records.log`) |
| M13: bypass existing-root chooser | Three `P3 F23 matching unheld owned roots offer reuse or creation` cases | 3 failed; choice never offered (`1773-scripts-plugin-sh-filter-akashic-records.log`) |
| M14: bypass existing-root collision planner | F23 action reuse and `P3 F23 reusing a stopped folder keeps both conflicting notes and its server identity` | 2 failed; planner unused / server note empty (`1774-scripts-plugin-sh-filter-akashic-records.log`) |
| M15: replace journal resume with ordinary root startup | F22 Resume case | 1 failed; pending binding remains (`1777-scripts-plugin-sh-filter-akashic-records.log`) |
| M16: expose preparing rows as local exclusions | F18 failed-verification case | 1 failed; Assets excluded prematurely (`1778-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P2c (2026-12-09): fixed F14r, F17r and F31
with eight regression cases. File identity network preparation runs outside the
account startup barrier; physical local reservations live in the unscoped vault
registry and migrate from unopened account/service scopes; pending-work retries
start after records load and reschedule unresolved roots. The original RED run
had **7 failures** (`1724-scripts-plugin-sh-filter-akashic-records.log`). The
final restored focused run passed **468/468**
(`1734-scripts-plugin-sh-filter-akashic-records.log`). The single required
`ch run "scripts/plugin.sh check"` passed with **exit 0, 30.6 seconds**
(`1735-scripts-plugin-sh-check.log`): lint/typechecks, **55 shared-package,
87 relay and 1,500 plugin tests**, builds/package and release checks; 53 live
tests remain for the controller. All six mutations failed as intended and were
restored. Full commands, per-finding RED/GREEN evidence and changed files:
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P2c-report.md`.
Conservative concern: an interruption during cross-database reservation rebasing
can leave both old and new paths excluded; protection commits before scoped
boundary changes, so the retained content remains local.

| Final-review P2c mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: put uncached file identity lookup back on the account startup barrier | `P2c F14r applies other account removals and additions while uncached file identity is pending` | 1 failed; account cursor stayed 0 instead of 2 (`1727-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: read local reservations from the scoped database | `P2c F17r publishes reservations to already-open scopes before deleting or moving boundaries` | 1 failed; other scope omitted `Projects/Private` (`1728-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: write local reservations to the scoped database | Same publication regression | 1 failed; other scope omitted `Projects/Private` (`1729-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: omit existing scoped reservation migration | `P2c F17r migrates reservations and Make-local exclusions from unopened scopes once` | 1 failed; imported paths empty (`1730-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: start RootActions before engine record loading | `P2c F31 loads engine records before starting pending-work retries` | 1 failed; action startup happened before loading completed (`1731-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: omit unresolved-root rescheduling | `P2c F31 retries an unresolved root after restart and completes the pending server delete` | 1 failed; server delete never called (`1732-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P2b (2026-12-09): fixed F12–F17 and residual
F11r with 16 added regression cases. Service/account validation precedes runtime
construction; persistent registries and new root stores use the same scope.
Account reconciliation starts before root network startup completes and can
rescue cached owner edits after offline removal. Device stop tombstones survive
reset. Single-file paths follow node identity across either rename-feed order.
File-root rescue uses a raw vault namespace with durable LR reservation and
authored-rename receipts. Unload persists one arrival-ordered non-delete journal.
The restored focused command passed **460/460**
(`.claude/spool/1715-scripts-plugin-sh-filter-akashic-records.log`). The single
required `ch run "scripts/plugin.sh check"` passed with **exit 0, 30.2 seconds**
(`.claude/spool/1716-scripts-plugin-sh-check.log`): lint, production/test
typechecks, **55 shared-package, 87 relay and 1,492 plugin tests**, builds,
package and release checks. All 53 live tests remain for the controller's
integration gate. All 13 final mutations were killed and restored. The early
removal-gate mutation initially survived; an explicit pre-gate removal test
was added and the final mutation failed. RED/GREEN commands, captured output,
fixture corrections, changed files and handoff interfaces are recorded in
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P2b-report.md`.
Conservative migration concern: legacy cursor/auto-add metadata has no account
ownership proof, so scoped migration uses defaults for those two values and
imports roots only when their saved binding proves service/account ownership.

| Final-review P2b mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| M1: bypass saved binding service validation | `P2b F12 rejects a different service before constructing a runtime or obtaining a feed bearer` | 1 failed, 1 passed; mismatch accepted (`1695-scripts-plugin-sh-filter-akashic-records.log`) |
| M2: bypass saved binding account validation | F12 account case | 1 failed, 1 passed; mismatch accepted (`1696-scripts-plugin-sh-filter-akashic-records.log`) |
| M3: collapse service/account registry namespace to one key | F13 direct registry, legacy migration and plugin account-switch cases | 3 failed; scope isolation lost (`1697-scripts-plugin-sh-filter-akashic-records.log`) |
| M4: omit local-ready account startup callback | `P2b F14 failed owned-root startup still reconciles removal and rescues disk edits` | 1 failed, 1 passed; account cursor remained 0 (`1713-scripts-plugin-sh-filter-akashic-records.log`) |
| M5: skip removal when no role gate has initialized | `P2b F14 rescues removal received before the local role gate initializes` | 1 failed, 1 passed; gate remained null (`1714-scripts-plugin-sh-filter-akashic-records.log`) |
| M6: omit persistent Stop syncing tombstone | `P2b F15 stopped selections survive restart and account reset until explicitly added` | 1 failed; stopped root re-added (`1700-scripts-plugin-sh-filter-akashic-records.log`) |
| M7: omit stopped-root check during account reset | Same F15 regression | 1 failed; stopped root re-added (`1701-scripts-plugin-sh-filter-akashic-records.log`) |
| M8: translate file paths through root name instead of node identity | Both `P2b F16 file-root rename preserves node identity through edit and restart` feed orders | 2 failed; renamed file lost its node lookup (`1702-scripts-plugin-sh-filter-akashic-records.log`) |
| M9: remove external file-root rescue namespace | F17 note, attachment and viewer cases | 3 failed (`1703-scripts-plugin-sh-filter-akashic-records.log`) |
| M10: skip durable rescue reservation | Same three F17 cases | 3 failed; LR reservation absent (`1704-scripts-plugin-sh-filter-akashic-records.log`) |
| M11: omit raw rescue-rename receipt | F17 viewer case with emitted rename callbacks | 1 failed, 2 passed; placement followed the rescue move (`1705-scripts-plugin-sh-filter-akashic-records.log`) |
| M12: reverse deferred event arrival order | `P2b F11r journals routed unfinished work before later pending renames and follows the surviving path` | 1 failed; Fresh.md create absent (`1706-scripts-plugin-sh-filter-akashic-records.log`) |
| M13: deduplicate equal deferred event payloads | `P2b F11r preserves repeated arrivals separated by a rename` | 1 failed; repeated arrival lost (`1711-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P1b F2r (2026-12-09): legacy
`POST /v2/vaults` now selects the legacy name policy at the shared root-creation
validator while retaining the single transactional `root.added` write and the
original-name response on retries. The concurrent-repeat regression now wraps
the route's actual `RootService.create_legacy_root` entry point and asserts that
both requests entered its barrier. The initial focused RED was **2 failed**
(`.claude/spool/1671-scripts-test-backend-sh-tests-test-api-s.log`): a `:` name
returned 500, and the obsolete `TreeService` barrier had zero calls. The
restored focused run passed **3/3**
(`.claude/spool/1678-scripts-test-backend-sh-tests-test-api-s.log`). The single
required full backend gate reached 100% with **1,983 passed / 1 unrelated
failure** in the pre-existing 100 ms OIDC timing test
(`.claude/spool/1679-scripts-test-backend-sh-q.log`); that exact test passed in
isolation (`.claude/spool/1682-scripts-test-backend-sh-tests-test-auth-.log`).
No F2r mutation remains.

| Final-review P1b mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Reapply modern root-name validation to the legacy compatibility path | `test_legacy_create_vault_preserves_legacy_name_rules_and_single_event` | 1 failed: `Legacy: root` raised `ValueError` and returned 500 (`1673-scripts-test-backend-sh-tests-test-api-s.log`) |
| Point the concurrency wrapper back at obsolete `TreeService.create_vault` | `test_concurrent_vault_repeats_return_one_created_and_one_existing` | 1 failed: the asserted barrier call count was 0 rather than 2 (`1674-scripts-test-backend-sh-tests-test-api-s.log`) |

Milestone 3R-1 final-review P2a (2026-12-09): fixed F6–F11 with 13
regression cases. Cleanup checks raw physical emptiness; plugin delete receipts
are consumed at the engine listener before root-top classification; the registry
atomically rebases placements and exclusions, and its shared reservation writer
preserves local namespaces across root/DB deletion. Folder imports inventory
the visible subtree. Unload discards deferred deletes and durably retains
unfinished creates/modifies/renames, including a newly created then renamed note.
The restored focused command passed **329/329** in
`.claude/spool/1663-scripts-plugin-sh-filter-akashic-records.log`.
The single final `ch run "scripts/plugin.sh check"` passed in
`.claude/spool/1664-scripts-plugin-sh-check.log` (**exit 0, 30.2 seconds**):
lint, production/test typechecks, 55 shared-package, 87 relay and **1,476 plugin
tests**, builds/package and release tests. All 53 live tests remain reserved for
the controller's integration gate. No mutation remains. RED evidence, exact
commands, per-finding results and handoff interfaces are in
`.superpowers/sdd/2026-12-07-3r1-akashic-folders/final-P2a-report.md`.

| P2a mutation | Failing regression | Result and evidence (`.claude/spool/`) |
|---|---|---|
| Bypass raw physical-emptiness authorization in placed `trash` | `P2a F6 cleanup preserves physically nonempty folders containing %s` | 2 failed; Make-local and child-placement bytes missing (`1652-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable descendant placement rebasing in the registry transaction | `P2a F7 rebases descendant placements and exclusions durably after %s moves` | 2 failed; account placement/rename retained the old child path (`1653-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable local-item exclusion rebasing | Same F7 regression | 3 failed; private content resolved into the containing root (`1654-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable the shared `reserveLocalPathIn` writer | Both F8 nested stop/removal cases and direct registry-deletion/reopen case | 3 failed; reservation absent before DB deletion and after registry reopen (`1662-scripts-plugin-sh-filter-akashic-records.log`) |
| Remove engine-entry plugin delete consumption | `P2a F9 file-root eviction consumes plugin deletes before root-top classification` | 1 failed; mode-change eviction called `trashRoot` (`1656-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable visible subtree inventory on folder import | `P2a F10 imports a moved folder subtree while preserving its nested boundaries` | 1 failed; visible descendant create absent (`1657-scripts-plugin-sh-filter-akashic-records.log`) |
| Disable durable unload retention | Both `P2a F11 unload retains creates modifies and renames queued beside deferred deletes` cases | 2 failed; new-note creates missing after restart (`1658-scripts-plugin-sh-filter-akashic-records.log`) |

Milestone 3R-1 final-review P1 server wave (2026-12-09): file-root renames
now change the root and its one live node in the same transaction, retain the
node/version identities, append ordinary `node.upsert`, and wake the root feed.
Legacy `POST /v2/vaults` uses the shared root-creation transaction while
retaining its response and retry-name behavior. Pending invitations share one
live-root predicate for listing and answering. New safety regressions cover
invitation-feed silence, whole-user mux kicks, subscription-cap release, the
mixed legacy/mux global cap, and malformed frame types. The initial focused RED
run had **7 failures / 130 passes**; the restored focused command passed
**137/137** and the required full backend gate passed **1,983/1,983**. Evidence:
`.claude/spool/1633-scripts-test-backend-sh-tests-test-sync-.log` (RED),
`.claude/spool/1636-scripts-test-backend-sh-tests-test-sync-.log` through
`.claude/spool/1648-scripts-test-backend-sh-tests-test-sync-.log` (mutations),
`.claude/spool/1649-scripts-test-backend-sh-tests-test-sync-.log` (restored
focused), and `.claude/spool/1651-scripts-test-backend-sh-q.log` (full gate).
No mutation remains.

| Final-review P1 mutation | Failing regression | Result |
|---|---|---|
| Commit the file-node rename before writing its root-feed event | `test_file_root_rename_rolls_back_root_and_node_if_feed_write_fails` | 1 failed: the root kept `note.md`, but the prematurely committed node became `renamed.md` at revision 2 |
| Skip the file-node rename and ordinary feed write | `test_file_root_rename_keeps_node_identity_and_history_and_emits_node_upsert` | 1 failed: the node remained `note.md` at revision 1 |
| Append `root.added` again on a legacy idempotent retry | `test_legacy_create_vault_emits_exactly_one_root_added_event_across_retries` | 1 failed: the account feed contained two `root.added` events |
| Remove the live-root predicate from the shared invitation query | `test_trashed_root_hides_and_refuses_invitation_until_restore` | 2 failed: both accept and decline cases still listed the trashed root invitation |
| Publish `root.updated` while creating an invitation | `test_invitation_lifecycle_leaves_both_account_feeds_unchanged` | 4 failed: create, decline, withdraw and expiry advanced the owner's cursor from 1 to 2 |
| Match whole-user kicks only against legacy sockets | `test_user_kick_closes_the_mux_socket` | 1 failed: the mux socket stayed open |
| Keep a root in the subscription set after unsubscribe | `test_513th_subscription_is_denied` | 1 failed: the released slot remained denied |
| Exempt mux sockets from the process-wide cap | `test_legacy_and_mux_sockets_share_the_global_cap` | 1 failed: the mux socket was admitted beside the cap-holding legacy socket |
| Remove the string-type check before mux command dispatch | `test_malformed_frame_type_field_closes_4400` | 2 failed: list/object types closed 1011 instead of 4400 |

Milestone 3R-1 Task 12 fix round 5 (2026-12-09): `FileManager.start()`
returns one shared promise while reconciliation is active. Demand marks that
job dirty at arrival; multiple requests coalesce into one full follow-up pass,
including after a failed pass. Readiness stays pending until the final pass
settles. Every pass has an increasing attempt ID; `updateStart()` drops stale
results before changing the retry timer, reconciliation requirement or published
state. It remains the sole writer of those fields. Five new cases cover both
demand methods, shared promise identity, concurrency bounded to one, coalescing,
full reconciliation of a newly arrived file, initial failure followed by success
or failure, and an old success delivered after a newer failure. The restored
required unit command passed **297/297**; lint and both TypeScript configurations
passed. Evidence: `.claude/spool/1604-scripts-plugin-sh-filter-akashic-records.log`
(5 RED cases), `.claude/spool/1606-scripts-plugin-sh-filter-akashic-records.log`
(required units), `.claude/spool/1607-scripts-plugin-sh-filter-akashic-records.log`
(typechecks), `.claude/spool/1608-scripts-plugin-sh-lint.log` (lint),
`.claude/spool/1609-scripts-plugin-sh-filter-akashic-records.log` (mutation),
and `.claude/spool/1610-scripts-plugin-sh-filter-akashic-records.log` (restored
required units). The single full-gate run passed in
`.claude/spool/1611-scripts-check-sh.log` (**exit 0, 310.4 seconds**): 1,970
backend, 55 shared-package, 87 relay and 1,463 plugin tests, then all 53 live
tests. Package/release, all 82 log-privacy mutations, clean service logs,
compose and both production-safety checks passed. The production bundle is
606,205 bytes under the unchanged 700,000-byte guard. No mutation remains.

| Task 12 fix round 5 mutation | Failing regression | Result |
|---|---|---|
| Remove the attempt-ID guard from `updateStart()` so a stale attempt may publish | `drops an older attempt success delivered after a newer failure` | 1 failed, 33 skipped: expected the newer failed state with its error and `retryPending: true`, received `{ state: 'started' }` from the delayed older success |

Milestone 3R-1 Task 12 fix round 4 (2026-12-08): one private
`FileManager.updateStart` method owns every retry-timer write and publishes the
resulting startup state, including demand cancellation and disposal. Successful
demand recovery completes the normal initial reconciliation before publishing
`started`. Runtime readiness and its startup error follow the latest publication;
a cancelled retry rejects the old wait, and a later successful attempt supplies
a fresh resolved readiness promise. Both single-file and download-all demand
paths have success, failure and recovery regressions. The restored required unit
command passed 292/292, including the round-3 ordinary retry and root-action
cancellation/rollback controls. Lint and production/test TypeScript checks passed.
Evidence: `.claude/spool/1591-scripts-plugin-sh-filter-akashic-records.log`
(7 RED regressions), `.claude/spool/1596-scripts-plugin-sh-filter-akashic-records.log`
(mutation), `.claude/spool/1597-scripts-plugin-sh-filter-akashic-records.log`
(restored required unit command), `.claude/spool/1599-scripts-plugin-sh-filter-akashic-records.log`
(final required unit command), `.claude/spool/1595-scripts-plugin-sh-lint.log`
(lint), and `.claude/spool/1594-scripts-plugin-sh-filter-akashic-records.log`
(typechecks). The full gate passed in
`.claude/spool/1598-scripts-check-sh.log`: 1,970 backend, 55 shared-package,
87 relay and 1,458 plugin tests, then all 53 live tests. Package/release,
all 82 log mutations, clean service logs, compose and both production-safety
checks passed. The production bundle is 605,428 bytes under the unchanged
700,000-byte guard. No mutation remains.

| Task 12 fix round 4 mutation | Failing regression | Result |
|---|---|---|
| Clear the retry timer directly in the shared demand path, bypassing `updateStart` and its publication | `publishes cancelled startup retry before %s demand work`; `rejects attachment readiness after %s demand cancels its retry and fails, then recovers` (both `download` and `downloadAll`) | 4 failed, 268 skipped: timer count reached zero while `retryPending` remained true; neither runtime rejection callback ran |

Milestone 3R-1 Task 12 fix round 3 (2026-12-08): `FileManager` now reports
every startup attempt as starting, failed (including whether its internal retry
is pending), or started-and-drained. Root readiness remains pending across a
retryable failure, surfaces that failure in root status, and clears the error
and resolves after the injected-clock retry succeeds. The exact unit command
passed 285/285. The full gate passed 1,970 backend, 55 shared-package, 87 relay
and 1,451 plugin tests, then all 53 live tests plus package, release, compose
and production-safety checks. Evidence:
`.claude/spool/1578-scripts-plugin-sh-filter-akashic-records.log` (RED),
`.claude/spool/1582-scripts-plugin-sh-filter-akashic-records.log` (exact unit
green), `.claude/spool/1583-scripts-plugin-sh-filter-akashic-records.log`
(mutation), `.claude/spool/1584-scripts-plugin-sh-filter-akashic-records.log`
(restored control), and `.claude/spool/1587-scripts-check-sh.log` (full gate).
No mutation remains.

| Task 12 fix round 3 mutation | Failing regression | Result |
|---|---|---|
| Permanently reject readiness on the first retryable `FileManager.start()` failure | `clears attachment startup failure after FileManager retry succeeds` | 1 failed, 26 skipped: `rootsSettled()` retained the first `disk temporarily unavailable` rejection instead of observing the successful retry |

Milestone 3R-1 Task 12 fix round 2 (2026-12-08): an in-flight Make
Akashic action now checks its lifecycle after every setup await and uses the
existing local rollback/server-trash path when disposal wins. Initial
attachment reconciliation is tracked per root lifecycle; `rootsSettled()`
waits until every held root has queued and drained that work, while startup
failure is visible in root status and through the rejected readiness API. The
live migration proof now awaits that public boundary before taking its server
observation snapshot. Backend regressions prove the observation route and
middleware are absent with insecure test features off, and present plus
internal-authenticated with the flag on. Focused backend passed 72/72; the
required plugin set passed 139/139. The full gate passed 1,970 backend, 55
shared-package, 87 relay and 1,450 plugin tests plus all 53 live tests, package,
compose and production-safety checks. Evidence:
`.claude/spool/1563-scripts-plugin-sh-filter-akashic-records.log` (RED),
`.claude/spool/1567-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1568-scripts-plugin-sh-filter-akashic-records.log` (restored
control), `.claude/spool/1569-scripts-plugin-sh-filter-akashic-records.log`
(focused plugin), `.claude/spool/1570-scripts-test-backend-sh-tests-test-inter.log`
(focused backend), and `.claude/spool/1573-scripts-check-sh.log` (full gate).
No mutation remains.

| Task 12 fix round 2 mutation | Failing regression | Result |
|---|---|---|
| Resolve `rootsSettled()` before initial attachment reconciliation runs | `rootsSettled waits for every initial attachment reconcile to drain` | 1 failed, 25 skipped: the readiness callback ran once while both held `FileManager.start()` calls were still blocked |

Milestone 3R-1 Task 12 fix round 1 (2026-12-08): root-action/account-feed
coordination is now owned by one plugin lifecycle, with disposal cancelling
waiters and separate simulated devices receiving separate coordinators. Failed
Make Akashic binding rolls back the provisional runtime, store and registry
record, trashes the provisional server root, leaves user files untouched, and
cancels the account echo. The three-root live proof captures three distinct
subscribe frames per device and sends a post-start change through every root in
both directions. Migration compares server-side upload, piece, file-version,
node and download-range observations before/after a real files-lane settle.
Revision 5 now opens the legacy per-vault socket, receives a new-client sequence
hint and catches up through revision-5 HTTP feed/tree. The focused unit command
passed 111/111; the live gate passed 53/53; the full gate passed 1,968 backend,
55 shared-package, 87 relay and 1,446 plugin tests plus all live, package,
compose and production-safety checks. Evidence:
`.claude/spool/1544-scripts-plugin-sh-filter-akashic-records.log` (unit RED),
`.claude/spool/1547-scripts-e2e-sh.log` and
`.claude/spool/1549-scripts-e2e-sh.log` (live RED boundaries),
`.claude/spool/1551-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1552-scripts-e2e-sh.log` (live green),
`.claude/spool/1554-scripts-plugin-sh-filter-akashic-records.log` (focused green),
and `.claude/spool/1559-scripts-check-sh.log` (full green). No mutation remains.

| Task 12 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Share one coordinator between the two simulated devices | `a disposed lifecycle unblocks its waiter without blocking a separate device coordinator` | 1 failed, 8 passed: the fresh device made zero `startRoot` calls while waiting on the other device's claim |

Milestone 3R-1 Task 12 (2026-12-08): the new live Akashic-folders suite
passed 10/10 against the real backend and relay on two headless devices. The
complete live gate passed 53/53: existing sync, sharing, and file fixtures now
build a 0.5-style store, migrate it into the root registry, and restart through
the multi-root engine. The RED run detected a local-create/account-feed race;
the restored per-root action claim prevents the account echo from starting the
same root before binding completes. All 82 log-privacy mutations were detected
(email code, sync pass, internal bearer, and 79 fixed strings), and the clean
API and relay logs contained none of them. The final full gate passed 1,968
backend tests, 55 shared-package tests, 87 relay tests, 1,440 plugin tests and
all 53 live tests; package, compose and production-safety checks also passed.
No mutation remains. Evidence:
`.claude/spool/1525-scripts-e2e-sh.log` (RED) and
`.claude/spool/1532-scripts-e2e-sh.log` (green live gate), and
`.claude/spool/1540-scripts-check-sh.log` (final full gate).

| Task 12 mutation | Failing regression | Result |
|---|---|---|
| Inject an email code, sync pass, internal bearer, or any of 79 fixed-string name/path/content canaries into a scanned service log | `scripts/e2e.sh` log mutation loop | 82/82 injected values rejected; clean API and relay logs passed |

Milestone 3R-1 Task 11 fix round 1 (2026-12-08): restored the complete
explorer-decoration seam suite, added live-role gates at render, click and
host/action boundaries, scoped people caching by account generation and root,
guarded old-engine notices, shared the presence/root projection, and covered a
cross-root move-back with exactly one notice. History and Trash now have direct
stale-generation response controls. The exact focused command passed 147/147.
The plugin gate passed 1,440 tests with 43 live tests skipped; lint, types,
builds, package and release checks passed. The live gate passed 43/43 with
health, fixed-string canary and token-material checks clean. All three required
mutations were detected, restored, and followed by the green gates; no mutation
remains. Evidence: `.claude/spool/1492-scripts-plugin-sh-filter-akashic-records.log`,
`.claude/spool/1493-scripts-plugin-sh-filter-akashic-records.log`, and
`.claude/spool/1494-scripts-plugin-sh-filter-akashic-records.log` (mutations),
`.claude/spool/1519-scripts-plugin-sh-filter-akashic-records.log` (final
focused), `.claude/spool/1520-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1521-scripts-e2e-sh.log` (live gate).

| Task 11 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Drop the click-time live-role re-check for Make local | `rechecks the live role after the menu opens` | 1 failed, 6 skipped: the downgraded viewer invoked Make local once |
| Skip History's post-response generation gate | `drops a version list response after its captured root generation changes` | 1 failed, 6 skipped: two stale version settings rendered instead of none |
| Skip Trash's post-response generation gate | `drops a trash response after its captured root generation changes` | 1 failed, 12 skipped: two stale trash settings rendered instead of none |

Milestone 3R-1 Task 11 (2026-12-08): explorer, Markdown note-header,
context-menu, modal-generation and notice behavior was added through public
Obsidian seams. Three security mutations were detected and restored: allowing
a captured Share response after its root generation changed exposed the old
account's people, allowing Make local to a viewer exposed a destructive action,
and allowing an always-local/Make-local item into the local action menu exposed
root-creation actions. The exact focused command passed 90/90. The plugin gate
passed 1,413 tests with 43 live tests skipped; lint, types, builds, package and
release checks passed. The live gate passed with health, fixed-string canary and
token-material checks clean. No mutation remains. Evidence:
`.claude/spool/1453-scripts-plugin-sh-filter-akashic-records.log` (RED),
`.claude/spool/1464-scripts-plugin-sh-filter-akashic-records.log`,
`.claude/spool/1465-scripts-plugin-sh-filter-akashic-records.log`, and
`.claude/spool/1466-scripts-plugin-sh-filter-akashic-records.log` (mutations),
`.claude/spool/1467-scripts-plugin-sh-filter-akashic-records.log` (restored
controls), `.claude/spool/1470-scripts-plugin-sh-filter-akashic-records.log`
(final focused), `.claude/spool/1471-scripts-plugin-sh-check.log` (plugin gate),
and `.claude/spool/1472-scripts-e2e-sh.log` (live gate).

| Task 11 mutation | Failing regression | Result |
|---|---|---|
| Skip the captured root-generation check when Share people resolve | `drops a people response for a captured root generation after the account changes` | 1 failed, 12 skipped: two stale people rows rendered instead of none |
| Offer Make local inside a viewer root | `menu items per item kind` | 1 failed, 3 skipped: the viewer menu exposed Make local |
| Offer root-creation actions for an always-local or Make-local path | `always-local and Make-local items do not get root actions` | 1 failed, 3 skipped: both root-creation actions appeared |

Milestone 3R-1 Task 10 fix round 1 (2026-12-08): account and engine
transitions now use one plugin-owned generation token across the UI projection
and panel requests. The required mutation removed the generation check from a
trash-list response; the account-switch regression exposed account A's trash
inside account B. The guard was restored immediately and the named control
passed. The final focused command passed 126/126. The plugin gate passed 1,415
tests with 43 live tests skipped; lint, types, builds, package and release
checks passed. The live gate passed 43/43 with health, fixed-string canary and
token-material checks clean. No mutation remains. Evidence:
`.claude/spool/1438-scripts-plugin-sh-filter-akashic-records.log` (mutation)
and `.claude/spool/1439-scripts-plugin-sh-filter-akashic-records.log`
(restored control), `.claude/spool/1447-scripts-plugin-sh-filter-akashic-records.log`
(focused), `.claude/spool/1448-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1449-scripts-e2e-sh.log` (live gate).

| Task 10 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Skip the account-generation check when a trash-list response resolves | `drops an old trash response after an account switch and a new trash request` | 1 failed, 14 skipped: account A's deleted root appeared in account B's open trash view |

Milestone 3R-1 Task 10 (2026-12-08): the Akashic UI projection filters
registry records through the current engine's account-visible root map before
exposing roots or allowing a people lookup. The required mutation removed that
filter; the named projection regression exposed the stale root. The filter was
restored immediately and the named control passed. The final focused command
passed 11/11. The plugin gate passed 1,378 tests with 43 live tests skipped;
lint, types, builds, package and release checks passed. The live gate passed
43/43 with health, fixed-string canary and token-material checks clean. No
mutation remains.
Evidence: `.claude/spool/1426-scripts-plugin-sh-filter-akashic-records.log`
(mutation) and `.claude/spool/1427-scripts-plugin-sh-filter-akashic-records.log`
(restored control), `.claude/spool/1429-scripts-plugin-sh-filter-akashic-records.log`
(focused), `.claude/spool/1430-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1431-scripts-e2e-sh.log` (live gate).

| Task 10 mutation | Failing regression | Result |
|---|---|---|
| Project every registry root instead of filtering through the current account-visible engine roots | `projects only roots this account can see` | 1 failed, 6 skipped: the stale root id appeared beside the visible root id |

Milestone 3R-1 Task 9 fix round 4 (2026-12-08): removed the mode-generation
and eviction-retry mechanism. Registry writes and complete eviction decisions
use the active root's FileManager serial queue; offline changes scan file
states after the write so they download placeholders created by earlier
evictions. Inactive-root mode writes also preserve request order. The required
mutation moved the eviction's effective-mode lookup before enqueueing the job;
both queue-order variants lost A's bytes. Restored focused suite: 278/278.
Plugin gate: 1,418 plugin tests passed, 43 skipped; lint, types, builds, and
release checks passed. Live gate: 43/43 passed, including log and health checks.
No mutation remains. Evidence:
`.claude/spool/1408-scripts-plugin-sh-filter-akashic-records.log` (RED),
`.claude/spool/1411-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1412-scripts-plugin-sh-filter-akashic-records.log` (restored focused),
`.claude/spool/1413-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1414-scripts-e2e-sh.log` (live gate).

| Task 9 fix round 4 mutation | Failing regression | Result |
|---|---|---|
| Resolve the effective mode outside the eviction's queued job, before enqueueing | `A keeps its bytes when offline is requested while eviction waits behind B (offline first: false/true)` | 2 failed, 10 skipped: both variants ended with an empty Uint8Array instead of the 12 server bytes |

Milestone 3R-1 Task 9 fix round 3 (2026-12-08): the required eviction
revalidation mutation was detected and restored. Treating a root-wide mode
generation change as abandonment left folder A byte-bearing after an unrelated
folder B mode write; restoring the serial-path retry made A repeat its complete
mode, identity, pin, open, stat, and hash eligibility checks. The restored
focused suite passed 251/251; the final plugin and live gates passed; no
mutation remains. Evidence:
`.claude/spool/1394-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1395-scripts-plugin-sh-filter-akashic-records.log` (focused),
`.claude/spool/1396-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1397-scripts-e2e-sh.log` (live gate).

| Task 9 fix round 3 mutation | Failing regression | Result |
|---|---|---|
| Abandon an eviction invalidated by a mode write instead of re-validating it on the serial path | `an unrelated mode request during eviction revalidates and still replaces the file` | 1 failed, 8 skipped: folder A's file retained 12 bytes instead of becoming a placeholder |

Milestone 3R-1 Task 9 fix round 2 (2026-12-08): the required serialized
download-mode-write mutation was detected and restored. Moving the registry
write outside the per-root FileManager serial path let an eviction use its
stale pre-stat mode and replace the file after the offline request. The
restored focused suite passed 321/321; the final plugin and live gates passed;
no mutation remains. Evidence:
`.claude/spool/1380-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1384-scripts-plugin-sh-filter-akashic-records.log` (focused),
`.claude/spool/1385-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1386-scripts-e2e-sh.log` (live gate).

| Task 9 fix round 2 mutation | Failing regression | Result |
|---|---|---|
| Write the requested mode directly instead of through the root's FileManager serial path | `an offline mode requested during the final eviction stat keeps the file` | 1 failed, 7 skipped: the file became a 0-byte placeholder instead of retaining `server bytes` |

Milestone 3R-1 Task 9 fix round 1 (2026-12-08): both required eviction
mutations were detected and restored. Moving the final stat ahead of hashing
deleted an edit made while hashing was suspended. Restricting open-path
tracking to `MarkdownView` omitted an attachment open in its native viewer.
The restored focused suite passed 319/319; the final plugin and live gates
passed; no mutation remains. Evidence:
`.claude/spool/1368-scripts-plugin-sh-filter-akashic-records.log` (stat
mutation), `.claude/spool/1369-scripts-plugin-sh-filter-akashic-records.log`
(open-view mutation), `.claude/spool/1371-scripts-plugin-sh-filter-akashic-records.log`
(focused), `.claude/spool/1374-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1373-scripts-e2e-sh.log` (live gate).

| Task 9 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Take the eviction's final stat before hashing | `an edit while eviction hashing is suspended is kept` | 1 failed, 6 skipped: the edited file was replaced by a 0-byte placeholder |
| Track only `MarkdownView` leaves as open | `tracks open attachments from every workspace leaf` | 1 failed, 78 skipped: `manual.pdf` was absent from the open-path set |

Milestone 3R-1 Task 9 (2026-12-08): the required download-mode disk-hash
mutation was detected and restored. Removing the baseline hash comparison made
the mode change replace a locally modified file with a placeholder. The
restored focused suite passed 289/289; the final plugin and live gates passed;
no mutation remains. Evidence: `.claude/spool/1349-scripts-plugin-sh-filter-akashic-records.log`
(mutation), `.claude/spool/1357-scripts-plugin-sh-check.log` (plugin gate), and
`.claude/spool/1358-scripts-e2e-sh.log` (live gate).

| Task 9 mutation | Failing regression | Result |
|---|---|---|
| Skip the disk-hash comparison before replacing a synced file with a placeholder | `desktop folder switched to files-on-open turns synced files into placeholders and keeps a modified one` | 1 failed, 2 skipped: both the clean and modified node ids were replaced instead of only the clean node |

Milestone 3R-1 Task 8 fix round 4 (2026-12-08): the N1 retry-snapshot
mutation was detected and restored. Passing the sweep's saved placement into
the per-root job instead of reading the registry at send time sent `Old` after
the newer `New` placement had completed. The restored exact focused command
passed 121/121; no mutation remains. Evidence:
`.claude/spool/1331-scripts-plugin-sh-filter-akashic-records.log` (mutation),
`.claude/spool/1332-scripts-plugin-sh-filter-akashic-records.log` (restored).

| Task 8 fix round 4 mutation | Failing regression | Result |
|---|---|---|
| Send the retry sweep's snapshotted intent instead of re-reading the current pending intent | `retry sweep sends only the current placement after a newer move (already completed: true)` | 1 failed, 1 passed, 21 skipped: target-root calls were `New`, `Old` instead of only `New` |

Milestone 3R-1 Task 8 fix round 3 (2026-12-08): both shutdown/placement
mutations were detected and restored. Retaining the pending quiet-window batch
made both engine-stop and sign-out regressions route the child delete. Bypassing
the per-root remote lane sent placement B while A was still in flight in both
the success and failure cases. No mutation remains.

| Task 8 fix round 3 mutation | Failing regression | Result |
|---|---|---|
| Wake the quiet-window drain without clearing its pending batch | `engine stop discards a pending child-delete batch while its top still exists`; `sign-out discards a pending child-delete batch while its top still exists` | 2 failed: `RootRuntime.handleChange` received the child delete once in each shutdown path |
| Send `placementMoved` directly instead of through the per-root lane | `serializes placement calls so the newest intent commits remotely last and clears pending last`; `sends a newer placement after the in-flight intent fails and never retries the superseded intent` | 2 failed: placement B was sent before placement A settled |

Milestone 3R-1 Task 8 fix round 2 (2026-12-08): the required disk-state
deletion mutation was detected and restored. Dropping the placement-top stat
check made descendant callbacks without a top callback become an ordinary
server delete instead of the root-top deletion flow. The restored
`syncMultiRootEngine.test.ts` file passed 18/18 on its own; the focused, full
plugin, and live gates are recorded in the Task 8 report. No mutation remains.

| Task 8 fix round 2 mutation | Failing regression | Result |
|---|---|---|
| Drop the `adapter.stat(top) === null` top-deletion check | `child callbacks alone run top deletion when the root top is gone on disk` | 1 failed: `trashRoot` was not called and the descendant was routed as an ordinary delete |

Milestone 3R-1 Task 7 K1 (2026-12-08): the required order-independent socket
retirement mutation was detected and restored. Reverting the revoked-frame root
predicate left the socket open when unsubscribe preceded `revoked`; the focused
regression failed. No mutation remains.

| Task 7 K1 mutation | Failing regression | Result |
|---|---|---|
| Restore the `this.roots.size === 1 && this.roots.has(frame.rootId)` revocation guard | `retires a lone-root socket when its unsubscribe crosses the revoked frame` | 1 failed: expected socket state `3`, received `1` |

Milestone 3R-1 Task 8 fix round 1 (2026-12-08): the required deletion-batch
mutation was detected and restored. Removing preclassification of a complete
vault deletion batch let a child-first delete reach the root API before the
grantee chose Move back. The restored focused and full gates are recorded in
the Task 8 report. No mutation remains.

| Task 8 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Forward deletes without first classifying the batch's deleted placement top | `child-first top deletion sends no server delete before move-back is decided` | 1 failed: a server delete reached `applyOps` before the prompt decision |

Milestone 3R-1 Task 8 (2026-12-08): the required Make-local durability
mutation was detected and restored. Calling the server-facing subtree forget
before persisting the registry's local-item exclusion made the named regression
observe no durable local item at the server-call boundary. The restored focused
test passed; final full plugin and live gates are recorded in the Task 8 report.
No mutation remains.

| Task 8 mutation | Failing regression | Result |
|---|---|---|
| Call `forgetSubtree` before `addLocalItem` | `make local is durable before the server call` | 1 failed: the server-call mock observed `[]` instead of the durable `['Private']` local-item row |

Milestone 3R-1 Task 7 fix round 2 (2026-12-08): the migrated-store lifecycle
mutation was detected and restored. Permanently returning the cached legacy
store and omitting root-stop invalidation made the same-session replacement
bind fail on the deleted database's closed connection. The restored focused
and full gates are recorded in the Task 7 report. No mutation remains.

| Task 7 fix round 2 mutation | Failing regression | Result |
|---|---|---|
| Retain the migrated store handle after root deletion and return it from `openStore` | `rebinds a stopped migrated root with a fresh store handle in the same session` | 1 failed: `startBinding` raised IndexedDB `InvalidStateError` on the closed connection |

Milestone 3R-1 Task 7 fix round 1 (2026-12-08): the required live-placement
mutation was detected and restored. Capturing the placement index and root
record when the runtime started lost the create queued behind an A→C placement
move. The restored focused and full gates are recorded in the Task 7 report.
No mutation remains.

| Task 7 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Make the running placed adapter retain its startup index and root record | `rebases a running root before routing changes after its placement moves` | 1 failed: the create arriving during the placement move was not routed at C |

Milestone 3R-1 Task 7 (2026-12-08): the required per-root access-cleanup
mutation was detected and restored. Deliberately trashing every placement when
one root lost access removed the unaffected root's note. The restored focused
and full plugin gates are recorded in the Task 7 report. No mutation remains.

| Task 7 mutation | Failing regression | Result |
|---|---|---|
| Let one root's access-loss callback trash every placed root | `access loss in one root leaves the other root's files and store untouched` | 1 failed: `B/Note.md` was removed with root A |

Milestone 3R-1 Task 6 fix round 1 (2026-12-08): the required descendant-event
suppression mutation was detected and restored. The complete-sequence move-out
regression received four `moveBack` routes instead of exactly one. The restored
focused suites passed 35 tests; the final full plugin gate is recorded in the
Task 6 report. No mutation remains.

| Task 6 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Route matching folder descendants instead of suppressing them | `a folder moved out of a root routes the complete emitted sequence as one move-back` | 1 failed: the folder and all three descendants each produced a `moveBack` route |

Milestone 3R-1 Task 6 (2026-12-08): the required local-path isolation
mutation was detected and restored. The final focused and full plugin gates
are recorded in the Task 6 report. No mutation remains.

| Task 6 mutation | Failing regression | Result |
|---|---|---|
| Route non-placement paths into the first root | `local paths never route to a root` | 6 failed: sibling create/modify/delete, Make-local content, config data and `.trash` reached the root |

Milestone 3R-1 Task 5 fix round 1 (2026-12-08): both registry-boundary
mutations were detected and restored. The final focused and full plugin gates
are recorded in the Task 5 report. No mutation remains.

| Task 5 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Accept any string in the registry ID predicate | `rejects malformed root and non-empty folder-node ids at the persistence boundary`; `refuses a stored root record with a malformed id` | 2 failed: malformed writes resolved and the corrupt stored root was returned |
| Include `serviceUrl` in the migrated backup binding | `migration copies nothing` | 1 failed: the exact binding-key assertion reported the added `serviceUrl` key |

Milestone 3R-1 Task 5 (2026-12-08): the required nested-placement isolation
mutation was detected and restored. The final focused and full plugin gates are
recorded in the Task 5 report. No mutation remains.

| Task 5 mutation | Failing regression | Result |
|---|---|---|
| Drop the parent adapter's nested-placement exclusion | `placed adapter never lists a nested placement or a local sibling` | 1 failed: the parent listed `Nested` and `Nested/Secret.md` |

Milestone 3R-1 Task 3 fix round 1 (2026-12-08): the required legacy-feed
revision-gate mutation was detected and restored. The final focused and full
backend gates are recorded in the Task 3 report. No mutation remains.

| Task 3 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Drop the legacy socket's root revision check | `test_legacy_socket_enforces_root_revision_and_preserves_folder_compatibility` | 1 failed: the missing-revision client connected to the revision-6 file root instead of receiving the concealed 4401 refusal |

Milestone 3R-1 Task 3 (2026-12-08): all three required multiplex-feed
security mutations were applied one at a time, detected by the named focused
backend test, and immediately restored. The restored controls passed together;
the final focused and full gates are recorded in the Task 3 report. No mutation
remains.

| Task 3 mutation | Failing regression | Result |
|---|---|---|
| Close the whole multiplexed socket for a `user_root` kick | `test_user_root_kick_revokes_one_subscription_and_keeps_the_others` | 1 failed: the socket closed with 4401 instead of sending `revoked` and preserving the other root |
| Send a distinct frame for a forbidden root | `test_denied_is_identical_for_unknown_trashed_and_forbidden_roots` | 1 failed: the forbidden response was `forbidden` while unknown and trashed responses were byte-identical `denied` frames |
| Subscribe without the post-registration policy recheck | `test_subscribe_racing_a_removal_yields_denied_never_seq` | 1 failed: the removed member received a root sequence instead of `denied` |

Milestone 3R-1 Task 2 fix round 1 (2026-12-08): the account-feed dependency
pairing mutation was detected and restored. Removing the shared coordinator's
feed/notifier pairing guard made both missing-dependency cases fail. The final
focused and full backend gates are recorded in the Task 2 report. No mutation
remains.

| Task 2 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Permit an account feed or notifier to be configured without its counterpart | `test_account_feed_coordinator_rejects_unpaired_dependencies` | 2 failed: neither unpaired configuration raised `ValueError` |

Milestone 3R-1 Task 2 (2026-12-08): all three required account isolation and
transaction mutations, plus the account-feed revision gate, were applied one at
a time, detected by the named focused backend test, and immediately restored.
The restored controls passed together; the final focused and full backend gates
are recorded in the Task 2 report. No mutation remains.

| Task 2 mutation | Failing regression | Result |
|---|---|---|
| Allocate a new user's first cursor from the largest account sequence | `test_account_sequence_is_per_user` | 1 failed: user B received sequence 2 instead of 1 |
| List every user's placement row to a grantee | `test_placement_path_is_private` | 1 failed: the grantee received the owner's private path |
| Commit a placement before appending its account event | `test_placement_write_and_event_are_one_transaction` | 1 failed: the placement survived the injected post-append failure |
| Treat every account-feed caller as client revision 6 | `test_account_feed_applies_each_roots_client_revision` | 1 failed: revision 5 received a revision-6 file root with HTTP 200 instead of 426 |

Milestone 3R-1 Task 1 fix round 1 (2026-12-07): the required ingress-alias
mutation was detected and restored. Removing the local feed target's
`user_vault` to `user_root` normalization made the durable legacy-spelling
drain regression fail; the final focused and full gate results are recorded in
the Task 1 report. No mutation remains.

| Task 1 fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Drop `user_vault` ingress-alias normalization from `FeedSockets.close_matching` | `test_both_root_kick_spellings_drain_to_the_matching_feed[user_vault]` | 1 failed: timed out after 5 seconds waiting for the matching feed socket to unregister |

Milestone 3R-1 Task 1 (2026-12-07): the three required security-control
mutations were applied one at a time, detected by the named focused backend
test, and immediately restored. The final focused Task 1 command passed 81
tests; the full backend gate passed 1,890 tests, including OpenAPI drift. No
mutation remains.

| Task 1 mutation | Failing regression | Result |
|---|---|---|
| Drop the trashed-root branch from `vault_role` | `test_trash_conceals_every_policy_path_and_restore_within_30_days_restores_it` | 1 failed: the owner retained `VaultRole.OWNER` |
| Skip the client-revision gate on the tree route | `test_revision_5_gets_update_required_across_root_data_routes` | 1 failed: revision 5 received the tree with HTTP 200 instead of 426 |
| Let a manager trash a root | `test_only_the_owner_can_trash_a_root[manager]` | 1 failed: `NotVisible` was not raised |

3A.1 fix round 3 (2026-12-07): all three re-review mutations were detected and
restored. The final plugin gate passed 1,407 JavaScript tests (shared 55,
sync-server 84, plugin 1,268; 43 live-service tests skipped). The one permitted
e2e run passed all 43 tests (live 9, sharing 5, sync 9, files 20); both log scans
were clean and all 53 injected secrets/canaries were rejected.

| Round 3 mutation | Failing regression(s) | Result |
|---|---|---|
| N1: omit the final host validation immediately before binding commit | `a case-fold rescue twin created during setup refuses Start and is named` | 1 failed; 74 skipped |
| N2: propagate failed role persistence before stopped producers drain | `drains a suspended admission before propagating failed role persistence` | 1 failed; 118 skipped |
| N3: retain the previous transition's durable notice claim | `a later upgrade gets its own notice after a claimed downgrade and failed recovery` | 1 failed; 118 skipped |
| N1 (controller): re-check vault emptiness at commit, after apply wrote the share's entries | `entries the apply step writes for the share never refuse the adopted binding at commit` | 1 failed; 75 passed |

3A.1 fix round 2 (2026-12-07): all five review-finding mutations were detected and restored.
The final plugin gate passed 1,403 JavaScript tests (shared 55, sync-server 84, plugin
1,264; 43 live-service tests skipped). The one permitted e2e run passed 42/43; its sole
failure counted the new `.akashic-rescue` marker as rescued content, and that assertion was
corrected without an e2e rerun per the working rule.

| Round 2 mutation | Failing regression(s) | Result |
|---|---|---|
| I1: adopt a recorded rescue name without a unique entry and matching marker nonce | recreated-folder, nonce-mismatch and case-ambiguous rescue regressions | 3 failed, 5 passed; 66 skipped |
| I2: omit the synchronous access-change batch start | `batches deferred admissions that rescue after the role flips but before old work drains` | 1 failed; 115 skipped |
| I3: ignore the durable role-change notice claim on recovery | `a downgrade notice claimed before failed recovery is not repeated after restart` | 1 failed; 115 skipped |
| M1: let the race monitor count changes inside the adopted rescue root | `a note created inside the adopted rescue folder during setup does not refuse Start` | 1 failed; 73 skipped |
| M2: delete the share email's `flex` and `width` declarations | `gives the email field its own full-width row above the role picker and Invite button` | 1 failed; 11 skipped |

Milestone 3A final-review P2b (2026-12-07): B3, B4/D1, D4, A4/D5, D6, D7, R28, the C1
tracked-node test gap and R30 each have a regression that failed before its fix (or, for C1
and R30, against a mutation restoring the unsafe behaviour). The final
`ch run "scripts/plugin.sh check"` passed lint, all typechecks, builds, package/release
checks and **1,382 tests** (shared 55, sync-server 84, plugin 1,243; 0 failed, 43
live-service tests skipped). The single gate `ch run scripts/e2e.sh` exited 0: **43 passed**
(live 9, sharing 5, sync 9, files 20), both log scans clean, all 51 injected canaries rejected.
The controller then added the two new sharing markers to `scripts/e2e.sh`'s log canaries and
ran `ch run scripts/check.sh` on the committed tree (`e947380`): exit 0 — backend 1,876,
shared 55, sync-server 84, plugin 1,243 (43 skipped), live e2e 43, all 53 log-scan injections
(50 fixed-string canaries) rejected, compose safety OK. D4 supersedes Task 7's viewer-gate
rows below: viewers now open version history and trash, and only the restore/empty actions
are gated by role.
R30: `files.ts` persists `synced` only after re-reading the written bytes; the files e2e now
waits for the persisted state (the P1b failure above was that window). D7: the sharing e2e
times the five-second bound from just before the mutation request is sent, and proves the
reconnected pass is enforced read-only by a refused write with a positive control. Every
command is recorded in the
[P2b report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/fix-P2b-report.md).

| P2b mutation | Failing regression(s) | Result |
|---|---|---|
| C1 gap: create remote notes with `writeText(path, '')` | `re-creating a tracked note never overwrites a local note that appeared after the relist inventory` | 1 failed; 90 skipped |
| A4/D5: offer Withdraw on every invitation row | `offers Withdraw only on waiting invitations, and Withdraw withdraws that invitation` | 1 failed, 10 passed |
| D6: do not re-render (disable) controls when a change starts | `disables every sharing control while a change and its refresh run, then shows the outcome` | 1 failed, 10 passed |
| D6: release the lock before the reload | the same test (a second change is sent during the reload) | 1 failed, 10 passed |
| D6: ignore a busy control silently | the same test (`Wait for the current change to finish.` missing) | 1 failed, 10 passed |
| D4: file-version Restore for viewers | `lets a viewer read file versions without restore actions`; `gives a viewer read-only version history and trash …` | 2 failed, 40 passed |
| D4: note `Restore this version` for viewers | `lets a viewer read note versions without a restore action` | 1 failed, 41 passed |
| D4: no role check after the restore confirmation | `refuses a version restore when the role dropped to viewer after the dialog opened` | 1 failed, 30 passed |
| D4: trash Restore for every role | `the viewer/editor role reads shared trash …`; `gives a viewer read-only …` | 3 failed, 39 passed |
| D4: trash reads the owned-only listing | `the manager role reads shared trash; restore=true, empty=false` | 1 failed, 41 passed |
| 3A.1-1: drop the full-width class from the invite email input | `gives the email field its own full-width row above the role picker and Invite button` | 1 failed |
| 3A.1-2: notify per rescue inside an access change (ignore the batch) | `a downgrade with many unsynced files shows one notice, with the rescue count`; `a live downgrade shows one notice …`; `removal with many unsynced files shows only the access-lost notice`; `rescues inside a batch raise no notice and are counted` | 4 failed |
| 3A.1-2: remove the edit-attempt notice throttle | `repeated viewer edits show one notice within the throttle window, then again later` | 1 failed |
| 3A.1-3: count Obsidian's `.trash` as vault content | `re-accepting a removed share can start: Obsidian trash does not make the vault non-empty` | 1 failed |
| 3A.1-3: refusal without the blocking entries | `names the entries that keep a shared vault from starting` | 1 failed |
| 3A.1-3 round 1: drop the recorded rescue-folder exclusion from the empty-vault check | `adopts the rescue folder this plugin made for the removed share and never uploads its content` | 1 failed, 68 passed |
| D4: history dialog always restorable (main wiring) | `gives a viewer read-only version history and trash …` | 1 failed, 41 passed |
| D4: viewer gate back on the trash command | the same test | 1 failed, 41 passed |
| R28: no role check when a setup resumes | `a shared setup interrupted as %s refuses to resume as %s and keeps its progress` (×3) | 3 failed, 6 passed; 56 skipped |
| R28: no preview refusal | the same three | 3 failed, 6 passed; 56 skipped |
| R28: BindModal ignores `sharedRefusal` | `shows the role-changed refusal for an interrupted shared setup and keeps Start disabled` | 1 failed, 31 passed |
| B3: DocManager never signals a replaced awareness | `an unchanged-access kick rebinds the open editor to the replacement awareness` | 1 failed; 12 skipped |
| B3: rebind by a plain reconfigure (y-codemirror keeps its old awareness) | the same test (cursor never reaches the replacement) | 1 failed; 12 skipped |
| B3: no verified identity on the replacement | the same test | 1 failed; 12 skipped |
| B3: Presence not reinstalled on the replacement | the same test (`Forged label` shown) | 1 failed; 12 skipped |
| B3: bind the awareness captured before the ingest | `binds the awareness current at installation when the provider is replaced during the ingest` | 1 failed, 13 passed |
| B4: no lookup for an unknown verified uid | `names a newly accepted collaborator through one bounded lookup`; `serialises unknown-uid lookups …` | 2 failed, 11 passed |
| B4: no per-uid lookup interval | the presence suite | worker aborted (OOM: unbounded lookup loop); run failed |
| B4: unserialised lookups | `serialises unknown-uid lookups: one in flight, one queued` | 1 failed (4 calls), 12 passed |
| R30: persist `synced` before the verification read | `a placeholder download persists synced only after re-reading the bytes it wrote` | 1 failed; 234 skipped |
| D7: deliver `user_vault` kicks 5.5 s late (backend `kicks.py`, e2e) | `downgrade mid-edit rejects the late edit, rescues it, and reconnects read-only` | failed: closed 5,509 ms after the request was sent (2,502 ms after the response, which the old bound accepted); removal not reached |

All **25 mutations were detected** (one by a worker crash rather than an assertion). Each was
applied to the working file, run through the focused Docker wrapper (`ch run scripts/e2e.sh`
for D7), and restored from a scratch copy; restoration was verified by SHA-256. No mutation remains.

Milestone 3A final-review P1b (2026-12-06): rulings R23, R24 and R25 were each
reproduced before their fixes (R23: an owner-only vault's device label arrived as
`Someone`; R24: 25 cursor frames made 25 extra Python validations; R25: 44 matrix
cases and 4 direct role checks still granted access in a suspended or deleted owner's
vault). R25 also legitimately broke two author-metadata tests that read versions as a
deleted *owner*; their deleted author is now a collaborator, with a positive control.
Gates: backend **1,876 passed**; sync server **84 passed**; the single `ch run scripts/e2e.sh`
run gave **42 passed, 1 failed** (files 19/20: `B (desktop) shows an incoming placeholder and thumbnail before A's first
piece, then downloads at commit` read B's stored state as `placeholder` right after the bytes landed, a
plugin-side timing window this change does not touch; not yet re-run). Both log scans were clean and all 51 canaries were rejected. Every command is recorded in the
[P1b report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/fix-P1b-report.md).

| P1b mutation | Failing regression(s) | Result |
|---|---|---|
| R25: drop the owner-status condition from `policy.vault_role` | `test_sharing_matrix[*-owner-suspended/owner-deleted]` (every operation but `empty_trash`, which a manager never holds); `test_inactive_owner_vault_grants_no_role[owner/manager × suspended/deleted]` | 48 failed, 279 passed |
| R23: the relay always stamps a name (`?? 'Someone'`) | `awareness in an owner-only vault keeps the device label and is still stamped` | 1 failed; 10 passed, 51 skipped |
| R23: omit the uid stamp on the owner-only branch | the same test | 1 failed; 10 passed, 51 skipped |
| R23: Python returns the owner's people-list name for an owner-only roster | `test_awareness_name_uses_current_people_list`; `test_pass_validation_recomputes_live_session_and_note_policy` | 2 failed, 31 passed |
| R24: validate with Python on every awareness frame again | `awareness frames cost no Python call beyond admission and renewal, which refreshes the label` | 1 failed; 10 passed, 51 skipped |
| R24: skip the cached label refresh at token renewal | the same test (`renewal did not refresh the label`) | 1 failed; 10 passed, 51 skipped |
| R24 (defence in depth, not a control): keep the cached identity after a kick | — | survived (84 passed): a kicked connection is already refused by the active-connection check before the cache is read |

All **six controlling mutations were detected**; the seventh row is recorded as
unobservable by design. Each was applied to the working file and restored from a
scratch copy; restoration was verified by SHA-256. No mutation remains.

Milestone 3A final-review P2a (2026-12-06): C1, C2, C3, C-I1 and C-I2 regressions
were reproduced before their fixes (all 10 initial regressions failed; a probe confirmed
both C3 scenarios delivered the viewer-era text to the test sync server). The final
`ch run "scripts/plugin.sh check"` passed lint, all typechecks, builds,
package/release checks and **1,359 tests** (shared 55, sync-server 82, plugin 1,222;
0 failed, 43 live-service tests skipped). No backend, e2e or device pass is claimed. Every
command is recorded in the [P2a report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/fix-P2a-report.md).

| P2a mutation | Failing regression(s) | Result |
|---|---|---|
| C1: create remote notes with `writeText(path, '')` again | `a remote create never overwrites a note that appeared after the relist inventory`; `viewer startup preserves a note created between the tree inventory and the remote create` | 2 failed; 198 skipped |
| C1: ignore an occupied exclusive create instead of taking the occupied-path policy | the same two regressions | 2 failed; 198 skipped |
| C2: never write rescue provenance to the committed binding | `rescue provenance survives a crash before its queued rename is admitted` | 1 failed, 1 passed; 135 skipped |
| C2: do not reload persisted rescue renames when a gate initializes | `rescue provenance survives a crash before its queued rename is admitted` | 1 failed, 1 passed; 135 skipped |
| C2: skip the rescue drain when the engine stops | `stopping before a queued rescue rename is admitted moves it back and keeps it local after restart` | 1 failed, 1 passed; 135 skipped |
| C3: omit the viewer-era (`upgradeReset`) marker on an upgrade | `an upgrade while stopped preserves viewer-era note and attachment edits before going writable`; `a live upgrade preserves a viewer edit whose queued event the upgrade interrupted` | 2 failed; 108 skipped |
| C3: ignore the marker at startup (preserve only on `accessReset`) | the same two regressions | 2 failed; 108 skipped |
| C3 (clutter, not a control): copy every viewer cache on an upgrade | `an upgrade while stopped preserves viewer-era note and attachment edits before going writable` | 1 failed, 1 passed; 108 skipped; the cached server text was rescued again |
| C-I1: no restore when a later event already moved the destination on | `viewer chained renames Note.md → Temp.md → Final.md restore the shared note without loss` | 1 failed, 1 passed; 25 skipped |
| C-I1: judge a rename's destination by the source node | `viewer chained renames Note.md → Temp.md → Note.md restore the shared note without loss` | 1 failed, 1 passed; 25 skipped |
| C-I2: a resumed setup admits any local entry | `a resumed shared setup still refuses unrelated local content and keeps its progress`; `… refuses content created during setup and keeps its progress`; `… refuses a root entry Obsidian does not index` | 3 failed, 2 passed; 56 skipped |
| C-I2: skip the unindexed root-entry check on resume | `a resumed shared setup refuses a root entry Obsidian does not index` | 1 failed, 4 passed; 56 skipped |
| C-I2: a refused resume clears its pending setup | `a resumed shared setup refuses content created during setup and keeps its progress` | 1 failed, 4 passed; 56 skipped |

All **13 mutations were detected**. Each was applied to the working file, run through
`ch run "scripts/plugin.sh --filter @akashic-records/obsidian-plugin exec vitest run …"`, and
restored from a scratch copy; restoration was verified by SHA-256 against the pre-mutation
tree. No mutation remains.

Milestone 3A final-review P1 (2026-12-06): A1, A2, A3, B1 and B2/D2 regressions
were reproduced before their fixes. The final backend gate passed **1,826 tests**;
`ch run "scripts/plugin.sh check"` passed lint, all typechecks, builds,
package/release checks and **1,346 tests** (shared 55, sync-server 82, plugin 1,209;
0 failed, 43 live-service tests skipped). R20 supplies roster-derived names in
owned vaults too. The single `ch run scripts/e2e.sh` invocation passed **43 tests** and both
service log scans; all 51 injected log canaries were rejected. Every command is
recorded in the [P1 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/fix-P1-report.md).

| P1 mutation | Failing regression(s) | Result |
|---|---|---|
| A1: use the destination owner's references instead of the caller's readable references | `test_shared_editor_cannot_dedupe_owners_private_blob[file/note/thumbnail]` | 3 failed; 98 deselected |
| A1: skip quota admission for a readable blob first charged to another owner | `test_readable_shared_blob_deduplication_charges_the_destination_owner` | 1 failed; 100 deselected |
| A2: remove the post-flush authorization check | `test_restore_revalidates_after_flush[downgrade/remove/revoke_session]` | 3 failed; 43 deselected |
| A2: bypass active/unexpired matching-session enforcement at the durable restore boundary | `test_restore_store_rechecks_actor_under_write_lock[session/expired]` | 2 failed, 3 passed; 28 deselected |
| A2: require READ instead of WRITE at the durable restore boundary | `test_restore_store_rechecks_actor_under_write_lock[downgrade]` | 1 failed, 4 passed; 28 deselected |
| A2: remove the write transaction enclosing authorization and persistence | `test_restore_commit_serializes_membership_change` | 1 failed; 32 deselected; membership committed between authorization and replacement |
| A2: omit the restore actor from the candidate-store RPC | `restore is denied at replacement commit after downgrade/remove/session` | 3 failed; 57 filtered |
| A2: apply/broadcast the replacement before its guarded commit succeeds | `restore is denied at replacement commit after downgrade/remove/session` | 3 failed; 57 filtered; live text changed despite denial |
| A3: omit share cleanup from account tombstoning | `test_delete_grantee_removes_shares_and_copied_email` (all seven statuses, user-id and email-only references) | 14 failed; 58 deselected |
| B1: count pending admissions without closing their routes | `kicks an authenticated connection while its document is still loading`; `pending admission in the kicked vault is revoked`; `cancels a pending multiplexed admission without closing other vaults or load waiters` | 3 failed; 57 filtered; closure absent while load remained blocked |
| B2: accept mismatched awareness UIDs | `awareness with another user's uid is dropped without interrupting document sync`; `drops the entire awareness message when a later state has a forged uid` | 2 failed; 58 filtered |
| B2: omit the verified UID stamp | `legacy awareness is stamped and labels come from people` (read/edit); `legacy awareness in an owned vault uses the roster label` | 3 failed; 57 filtered |
| D2: retain caller-supplied shared-vault names | `legacy awareness is stamped and labels come from people` (read/edit) | 2 failed; 58 filtered; raw legacy observer received `Forged owner` |
| D2: omit the authoritative roster name in Python | `test_awareness_name_uses_current_people_list` | 1 failed; 32 deselected |

All **14 mutations were detected in both rounds**, including the final R20
implementation, then restored byte-for-byte in a `finally`
block and checked against their original SHA-256 values. Mutation commands,
full log locations and restoration hashes are in the P1 report. No mutation
remains. The changes use the existing private service routes; public schemas and
API revision 5 remain unchanged.


Milestone 3A Task 8 (2026-12-06): `ch run "scripts/plugin.sh check"` passed
lint, all typechecks, builds, package/release checks and **1,340 tests**
(0 failed, 38 existing live-service tests skipped): shared 55, sync-server 77,
plugin 1,208. The new tests cover forged/missing awareness identities, atomic
batch rejection, continuing document sync after rejection, read-only presence,
null removals, rendered cursor labels/colours, roster refresh, split-view cleanup,
owned unshared device labels, binding changes and feed reconnects. Full commands
and intermediate results are in [the Task 8 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-8-report.md).

| Task 8 mutation | Failing regressions | Result |
|---|---|---|
| Remove `user.uid === userId` from the awareness guard, retaining the string/type checks | `awareness with another user's uid is dropped without interrupting document sync`; `drops the entire awareness message when a later state has a forged uid` | 2 failed, 6 passed, 47 filtered/skipped; forged states reached the observer |

The mutation was reverted with `apply_patch`, and `cmp` verified the restored
server source against `/tmp/akashic-task8-server.original`. Its SHA-256 is
`ff4b61a2bb40e3f4061367bb70d71a04479cc2c354f595f6203728dd86923a7c`.
The final full check ran after restoration. No mutation remains; no device or
live-service e2e pass is claimed.

Milestone 3A Task 8, Fix round 1 (2026-12-06): incoming awareness now rebuilds
local caret widgets when a client's normalized identity or label changes. The
new rendered regression replaces a client id's uid with another roster member
whose colour collides, checks a higher awareness clock, and verifies the new
label in both split views without extra wire updates. Before the fix it failed
with `expected [ 'Alex' ] to deeply equal [ 'Morgan' ]` (1 failed, 22 passed).
The covering presence/editor suites then passed all 23 tests. A single final
`ch run "scripts/plugin.sh check"` passed lint, typechecks, builds, package/release
checks and **1,341 tests** (0 failed, 38 existing live-service skips): shared 55,
sync-server 77, plugin 1,209. Full log: `.claude/spool/0727-scripts-plugin-sh-check.log`.

The required uid-comparison mutation was repeated this round: removing
`user.uid === userId` caused `awareness with another user's uid is dropped without
interrupting document sync` and `drops the entire awareness message when a later
state has a forged uid` to fail (2 failed, 6 passed, 47 filtered/skipped; full log
`.claude/spool/0726-scripts-plugin-sh-filter-akashic-records.log`). It was reverted
with `apply_patch`; `cmp services/sync-server/src/server.ts
/tmp/akashic-task8-fix1-server.original` passed, and the restored SHA-256 is
`ff4b61a2bb40e3f4061367bb70d71a04479cc2c354f595f6203728dd86923a7c`.
No mutation remains. The full check ran after restoration; exact commands and
results are appended in [the Task 8 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-8-report.md#fix-round-1).

Milestone 3A Task 7, fix round 2 (2026-12-06): the final covering invitation,
settings, sharing and access-monitor suites passed **38 tests** (0 failed, 0
skipped). `ch run "scripts/plugin.sh check"` ran once and passed lint, all
typechecks, builds, package/release checks and **1,321 tests** (0 failed, 38
existing live-service tests skipped): shared 55, sync-server 70, plugin 1,196.
The new access regression deactivates the old monitor generation from an
in-flight role change, then proves the queued Leave still makes a fresh listing
and runs the left-worded loss path exactly once. Exact commands and output are appended to
[the Task 7 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-7-report.md#fix-round-2).

The two remaining command-role mutations were restored with `apply_patch`; the
restored `plugins/core/src/main.ts` SHA-256 is
`085f41012ac7c1c4b59a19c0e915be25fea96ee25936451d8ea7819f13b3acd2`.
The first trash mutation run exposed a masked assertion because the fixture was
signed out; after making it signed in, the restored test passed and the repeated
mutation failed at the trash assertion. No mutation remains.

| Fix round 2 mutation | Failing regression | Result |
|---|---|---|
| Remove the viewer gate from the version-history command | `hides plugin write actions from a viewer file menu and commands` | 1 failed, 7 skipped; the viewer received the command |
| Remove the viewer gate from the trash command | `hides plugin write actions from a viewer file menu and commands` | 1 failed, 7 skipped; the viewer received the trash command |

Milestone 3A Task 7, fix round 1 (2026-12-06): the final covering invitation,
settings, sharing and access-monitor suites passed **37 tests** (0 failed, 0
skipped). `ch run "scripts/plugin.sh check"` ran once and passed lint, all
typechecks, builds, package/release checks and **1,320 tests** (0 failed, 38
existing live-service tests skipped): shared 55, sync-server 70, plugin 1,195.
Regressions cover service-scoped invitation state and immediate polling,
successful Accept/Decline with a failed refresh, a fresh post-Leave access check,
and distinct server-mutation versus local-cleanup failures. Exact commands and the
full workspace gate are appended to
[the Task 7 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-7-report.md#fix-round-1).

Both security-control mutations were detected, restored with `apply_patch`, and
verified byte-for-byte against `/tmp/akashic-task7-fix1-main.original`. No mutation
remains.

| Fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Remove the viewer gate from the plugin file-menu version-history action | `hides plugin write actions from a viewer file menu and commands` | 1 failed, 6 skipped; the viewer menu exposed `Show version history` |
| Replace the owner/manager share gate with a bound-vault check | `registers Share this vault only for owner and manager bindings` | 1 failed, 6 skipped; the editor received the share command |

Milestone 3A Task 6, fix round 1 (2026-12-06): covering access/engine suites passed
**113 tests** (0 failed, 0 skipped). `ch run "scripts/plugin.sh check"` ran once and
passed lint, all typechecks, builds, package/release checks and **1,305 tests**
(0 failed, 38 existing live-service tests skipped): shared 55, sync-server 70,
plugin 1,180. Four regressions reopen the durable store and create a new engine
after rescue/trash failures for removal/Leave, verifying one notice with successful
cleanup retries. A failed notification checkpoint also retries without early
notification or cleanup. Exact commands and output are appended to
[the Task 6 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-6-report.md#fix-round-1).

| Fix round 1 mutation | Failing regression | Result |
|---|---|---|
| Save the binding without the notification marker, retaining only its in-memory update | `a new engine resumes interrupted access loss without repeating the notice` for `(kick, rescue)`, `(kick, trash)`, `(left, rescue)`, `(left, trash)` | 4 failed, 99 filtered/skipped; each observed two loss notices instead of one |

The mutation was restored from `/tmp/akashic-task6-fix1-engine.original` and verified
byte-for-byte with `cmp` before the final covering suites and full check. No mutation remains.

Milestone 3A Task 6 (2026-12-06): `ch run "scripts/plugin.sh check"` passed lint,
all typechecks, builds, package/release checks and **1,298 tests** (0 failed,
38 existing live-service tests skipped): shared 55, sync-server 70, plugin 1,173.
The new regressions cover shared-feed 4401 versus session invalidation, actual
user_vault document kicks, upgrades, several nodes' queued and in-memory edits,
offline removal, Leave wording, tree/attachment refusals, and interrupted rescue/trash.
Full commands, intermediate failures, scope accounting and the conservative-cache
rescue concern are in [the Task 6 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-6-report.md).
No device or live-service e2e pass is claimed.

All ten mutations were detected. Each ran through the Docker wrapper, then its
source was restored byte-for-byte from `/tmp/akashic-task6-mutations/*.original`.
The final full check ran after all restorations. No mutation remains.

| Mutation | Failing test(s) | Result |
|---|---|---|
| Treat an absent shared vault as unchanged | `an offline device takes the access-lost path on its next contact without a refusal loop` | 1 failed | 96 skipped (97) |
| Convert failed authenticated listings into an empty listing | `auth failure is not access loss`; `network failure is not access loss` | 2 failed | 6 skipped (8) |
| Bypass the shared 4401 monitor branch | `shared feed 4401 role changes reconnect without spending the signed-out allowance` | 1 failed | 96 skipped (97) |
| Bypass the shared 4403 monitor branch | `a shared document user_vault 4403 renews access without a permanent revoked error` | 1 failed | 96 skipped (97) |
| Preserve cached edits for only the first node | `live downgrade rescues every disconnected editor and never replays refused text after upgrade` | 1 failed | 96 skipped (97) |
| Skip the monitor on non-ok tree results | `tree not_found refusal checks access before recreating a renamed shared node` | 1 failed | 96 skipped (97) |
| Skip not_found access checks for attachment announcements/transfers | `attachment not_found refusal stops retries and takes the access-lost path` | 1 failed | 96 skipped (97) |
| Omit the durable downgrade preservation marker | `an interrupted downgrade resumes rescue before any queued edits can replay` | 1 failed | 96 skipped (97) |
| Remove the once-per-binding loss latch | `loss is handled once per binding after kick`; `loss is handled once per binding after left` | 2 failed | 6 skipped (8) |
| Discard in-memory snapshots before their rescue is durable | `an in-memory edit survives both append failure and a failed first rescue` | 1 failed | 97 skipped (98) |


Milestone 3A Task 5, fix round 1 (2026-12-06): all three review findings are fixed.
The final covering plugin suites passed **391 tests** (0 failed, 0 skipped).
`ch run "scripts/plugin.sh check"` ran once and passed lint, all typechecks,
build/package/release checks and **1,274 tests** (0 failed, 38 existing live-service
tests skipped): shared 55, sync-server 70, plugin 1,149. Coverage includes rescue
provenance captured before queued rename admission, startup adoption after restart,
durable creation-hook replay with no stored updates, and existing viewer editors
becoming editable after both stop and turn-off (`clearBinding`). Exact commands,
pass/fail output and the unchanged UI scope concern are appended to
[the Task 5 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-5-report.md#fix-round-1).

All four mutations below were detected. Each source file was restored from
`/tmp/akashic-task5-fix1-originals` and verified byte-for-byte with `cmp` before
the final covering suites and full check. No mutation remains.

| Fix round 1 control disabled | Failing regression | Mutation result |
|---|---|---|
| Rescue provenance capture when an event arrives | `queued rescue renames remain excluded from startup adoption after restart` | 1 failed; startup submitted creates for `Published` and its rescued attachment |
| Viewer policy in `noteCreatedLocally` | `viewer local creation replay with no stored updates preserves text and leaves Yjs unchanged`; `viewer startup replays pending local creation without ingesting private text` | 2 failed; private disk text changed Yjs |
| Reset of viewer policy on unbinding | `viewer editor becomes editable in place after stop`; `viewer editor becomes editable in place after clearBinding` | 2 failed; the existing CodeMirror editor remained read-only |
| S11 rescue-path upload refusal (brief-required repeat) | `the single upload entry refuses rescue paths including resumed transfers after upgrade` | 1 failed; two forbidden upload starts |

Milestone 3A Task 5 (2026-12-06): `ch run "scripts/plugin.sh check"` passed lint,
all typechecks, builds, package/release checks and **1,263 tests** (0 failed,
38 existing live-service tests skipped): shared 55, sync-server 70, plugin 1,138.
Viewer tests cover all vault-event entry points, read-only editors before binding
and in-place role changes, startup/atomic-write-back disk races, offline note
restoration, attachment downloads, own-write events, rescue root collisions and
interrupted relocation recovery. Native write-menu visibility remains a UI scope
concern; see [the Task 5 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-5-report.md)
for exact commands, intermediate failures and scope notes. No device/e2e pass is claimed.

All eight mutations ran in `/tmp/akashic-task5-mutations.xGV2hL` and were restored
exactly after each run. Byte comparisons confirmed the seven scratch source files
match the final working tree. No mutation remains.

| Task 5 control disabled | Failing regression | Final mutation result |
|---|---|---|
| S11 rescue-path upload refusal | `the single upload entry refuses rescue paths including resumed transfers after upgrade` | 1 failed; two forbidden upload starts |
| Rescue-path tree creation refusal | `shared editor tree create and startup adoption refuse the rescue folder` | 1 failed; rescue entries produced tree creates |
| Engine admission before all queued local change branches | `viewer vault events are gated before note ingestion, file changes and tree operations` | 1 failed; viewer move was not undone |
| Viewer startup disk-ingestion policy | `viewer startup rescues changed disk text without applying it to Yjs` | 1 failed; local text reached Yjs |
| Viewer atomic write-back policy | `viewer write-back rescues racing disk text before restoring synced Yjs text` | 1 failed; racing local text reached Yjs |
| Editor transaction boundary | `viewer is read-only before attachment and local transactions never reach Yjs`; `editor becomes read-only in place when the role drops to viewer` | 2 failed; local editor changes were accepted |
| Viewer thumbnail posting refusal | `viewer thumbnail posting is refused even for previously queued preview work` | 1 failed; forbidden thumbnail posting occurred |
| Durable rescue-folder relocation intent | `a rescue-folder relocation interrupted after rename recovers before syncing` | 1 failed; recovery/exclusion intent was absent |

Milestone 3A Task 3, fix round 1 (2026-12-05): the final covering kick/feed suite passed **42 tests**
(0 failed, 0 skipped). The full backend suite ran once and passed **1,798 tests** in 166.96 seconds
(0 failed, 0 skipped). The role-change tests now issue API requests,
observe sync receipt and actual feed close sends, and drive the application's request drain and periodic
retry with one controlled elapsed-time source. Both immediate success and transient-failure retry are
covered; the original 4.9-second fixed-clock assertion did not establish the security deadline and is replaced.
Full commands and pass/fail output are appended to [the Task 3 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-3-report.md#fix-round-1).

All three mutations ran in `/tmp/akashic-m3a-task3-fix1.Ig1UFF` and were restored exactly with `cmp`
confirmation. The restored sync scoping cases passed **2 tests** (46 filtered/skipped).

| Fix round 1 mutation | Failing tests | Observed failure |
|---|---|---|
| Delay the outbox retry by replacing `delay = min(2**attempts, 30)` with `delay = 6` | `test_user_vault_drained_to_sync_server[retry-viewer]`; `test_user_vault_drained_to_sync_server[retry-manager]`; `test_user_vault_kick_closes_only_that_vault_feed[retry]` | 3 failed, 3 passed; successful sync delivery at 6.125 s and feed close sends at 6.25 s fail the actual five-second assertions |
| Skip the downgrade's `user_vault` enqueue | `test_user_vault_drained_to_sync_server[request-drain-viewer]`; `test_user_vault_kick_closes_only_that_vault_feed[request-drain]` | 2 failed; no request-drain delivery occurred (`0 == 1`) |
| Match sync kicks by user alone | `user_vault kick closes the user's connections in that vault only`; `user_vault kick leaves the user's other vault connected and admissible` | 2 failed, 46 filtered/skipped; closed 3 instead of 2, and 2 instead of 1 |

Milestone 3A Task 3 (2026-12-05): the final focused kick/feed/private-API/pass suite passed **76 tests**;
the final full backend suite passed **1,795 tests** (0 failed, 0 skipped), in 166.74 seconds.
Coverage includes user-and-vault feed scoping, authoritative validation vault ids, downgrade and upgrade
delivery through the outbox (deadline coverage corrected in fix round 1 above), multiplexed sync connections, immediate fresh
admissions without a user-wide denial, pending loads and validations, read-only downgrade reconnects,
upgrade reconnects, and renewal races. A reproduced feed registration/removal race now closes with 4401
before any sequence is sent; its regression passed after adding the existing policy's READ recheck.

The workspace check passed lint and all typechecks, sync-shared **55 tests**, and sync-server **70 tests**.
The plugin result is **1,073 passed, 23 failed, 38 skipped**; all failures are the expected Task 2 sharing
fixtures awaiting Task 4 parsers (R7). Workspace builds/package checks and release tests passed separately,
because those known test failures stop the combined gate before its build stage. Full commands, counts,
and spool logs are in [the Task 3 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-3-report.md).

Mutations ran only in `/tmp/akashic-m3a-task3-mutations.GZWZ9L`. Each was restored before the next;
`cmp` confirmed all three mutated files match the working implementation. No mutation remains.

| Task 3 control disabled in scratch copy | Failing test | Observed failure |
|---|---|---|
| Skip `user_vault` enqueue on downgrade to viewer | `tests/test_sync_kicks.py::test_user_vault_drained_to_sync_server[viewer]`; `tests/test_feed_ws.py::test_user_vault_kick_closes_only_that_vault_feed` | 2 failed; drain returned 0 instead of 1 |
| Match sync kicks by user alone | `user_vault kick closes the user's connections in that vault only`; `user_vault kick leaves the user's other vault connected and admissible` | 2 failed; closed 3 instead of 2, and 2 instead of 1 |
| Remove the post-registration READ policy recheck | `tests/test_feed_ws.py::test_share_removal_during_registration_closes_before_any_sequence` | 1 failed; a removed member received a sequence instead of a 4401 close |

Milestone 3A Task 2, fix round 1 (2026-12-05): the sharing service/API suite passed **68 tests**;
the full backend suite ran once and passed **1,789 tests** (0 failed, 0 skipped).
The reinvitation regression failed before the fix at and after the 30-day boundary, and now verifies an
actionable replacement before maintenance, unchanged unexpired invitations, expiry audit parity with
maintenance, and no duplicate expiry event. Rollback covers inline expiry plus replacement, and the
identical-response/SQL tests now cover eight recipient cases, including waiting and expired invitations.
The three required mutations were rerun in `/tmp/akashic-m3a-task2-fix1.OCaXHE` and restored exactly;
commands, counts, and logs are appended to [the Task 2 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-2-report.md).

| Fix round 1 control disabled in scratch copy | Failing test | Observed failure |
|---|---|---|
| Match `identities.email` instead of `users.email` | `tests/test_sync_shares.py::test_invitation_visible_only_to_matching_primary_email` | 1 failed; a secondary-identity holder saw the invitation |
| Skip explicit owner protection | `tests/test_sync_shares.py::test_nobody_changes_or_removes_the_owner` | 4 failed; owner/manager × set_role/remove did not raise `NotVisible` |
| Return an id only for newly inserted invitations | `tests/test_api_shares.py::test_invite_response_is_identical_for_every_recipient` | 1 failed; a response body contained an invitation id instead of `{}` |

Milestone 3A Task 2 (2026-12-05): the focused sharing/API/inventory/contract suite passed **255 tests**;
the full backend suite passed **1,785 tests** (0 failed, 0 skipped). Commands used the Docker wrapper with
`-o addopts= --strict-markers -q` to retain explicit counts. The live Docker e2e suite passed **38 tests**
(contract 9, notes 9, attachments 20), with clean API/sync logs and all injected log canaries rejected.
Coverage includes primary-email-only invitation matching, later account activation, the 30-day expiry boundary
and maintenance integration, identical 202 `{}` responses and SQL query sequences for all five recipient cases,
the account-wide 20/hour limit across sessions, owner protection, manager permissions, reader privacy,
transactional audit/kick rollback, and owned-only versus explicitly shared listings.

`scripts/plugin.sh check` passed lint and typechecking, sync-shared **55 tests**, and sync-server **60 tests**.
The plugin suite had **1,073 passed, 23 failed, 38 skipped**: all failures are the new sharing fixture inventory
and missing sharing validators assigned to Task 4. Its build/release stages were not reached. Existing-client
live e2e tests passed. This is an outstanding Task 4 dependency, not a green plugin gate.

The three required security mutations ran in `/tmp/akashic-m3a-task2-mutations.nficAg`. Each was reverted before
the next; both scratch source files were byte-compared against the working implementation afterward.
No mutation touched the working implementation. Full commands and logs are in
[the Task 2 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-2-report.md).

| Control disabled in scratch copy | Failing test | Observed failure |
|---|---|---|
| Match `identities.email` instead of `users.email` | `tests/test_sync_shares.py::test_invitation_visible_only_to_matching_primary_email` | 1 failed; secondary-identity holder saw another account's invitation |
| Skip explicit owner protection in membership changes | `tests/test_sync_shares.py::test_nobody_changes_or_removes_the_owner` | 4 failed; owner/manager changes or removal of a redundant owner share did not raise `NotVisible` |
| Return an invitation id only when a new invitation is inserted | `tests/test_api_shares.py::test_invite_response_is_identical_for_every_recipient` | 1 failed; new invitations returned an id body while existing access returned `{}` |

Milestone 3A Task 1 (2026-12-05): the focused policy/schema/sharing command
`ch run "scripts/test-backend.sh tests/test_sync_policy.py tests/test_sync_schema.py tests/test_sharing_matrix.py -q"`
passed **340 tests**; `ch run "scripts/test-backend.sh -q"` passed the full backend suite,
**1,695 tests** (0 failed, 0 skipped). Coverage includes schema 6 → 7 with kick rows, trigger definitions and
AUTOINCREMENT high-water marks preserved; active-share roles; all six inactive share statuses; inactive
grantees; editor version restores; owner-only default vault listings; and the 12-state × 23-operation service
matrix with inaccessible/unknown-id equality and signed pass modes.

The four required mutations ran in `/tmp/akashic-m3a-task1-mutations.982F4X`, using its Docker test wrapper
with the selectors below and `-o addopts= --strict-markers -q`. Each mutation was reverted before the next;
both scratch source files were byte-compared with the working implementation afterward. No mutation touched
the working implementation. Full commands and spool logs are recorded in
[the Task 1 report](../.superpowers/sdd/2026-12-05-m3a-whole-vault-sharing/task-1-report.md).

| Control disabled in scratch copy | Test in `tests/test_sharing_matrix.py` | Observed failure |
|---|---|---|
| Share lookup removed from `vault_role` | `test_sharing_matrix[get_tree-editor]` | 1 failed; active editor received `NotVisible` |
| `waiting` accepted alongside `active` | `test_sharing_matrix[get_tree-waiting]` | 1 failed; `DID NOT RAISE NotVisible` |
| Grantee `users.status = 'active'` predicate removed | `test_sharing_matrix[get_tree-suspended-editor]` | 1 failed; `DID NOT RAISE NotVisible` |
| `issue_batch` default mode changed from `read` to `edit` | `test_sharing_matrix[issue_batch-viewer]` | 1 failed; viewer grant mode was `edit` instead of `read` |

Milestone 2B.1 residual round (2026-12-04): all N1–N8 probes have RED/GREEN regression evidence in
[the residual report](../.superpowers/sdd/2026-12-04-m2b1-attachments-in-place/final-residual-report.md).
The focused Docker suite passed **355 tests**. The single final `scripts/check.sh` run passed: backend **1,355**,
sync-shared **55**, sync-server **60**, plugin **955**, and all **33 live e2e** tests (contract 9, note sync 9,
attachments 15). Lint: **0 errors, 0 warnings**; typechecks, build/package/release checks and both compose safety
validators passed. Existing log security mutation controls rejected injected email codes, sync passes, internal
bearers, and all **15 fixed-string canaries**; real API/sync logs contained no token material.
Full gate evidence: `/tmp/m2b1-residual-check.log`. No executable source or test changed after that gate.

Milestone 2B Task 4 (2026-12-03): `scripts/test-backend.sh tests/test_sync_files.py -o addopts= --strict-markers -q`
passed **49 tests** covering resumable attachment uploads, immutable pieces, whole-file verification,
session and node permissions, owner-scoped deduplication, quota reservations, concurrent starts/commits,
trash races, idempotent commits, version history/restores, range reads, expiry, and app wiring.
Failure injection also verifies that a failed transaction after blob adoption preserves staging for retry,
and that adoption holds SQLite's write lock against garbage collection.
The final complete backend run, `scripts/test-backend.sh -q`, passed with exit code 0 (2026-12-03).

Task 4 mutation checks ran only in `/tmp/akashic-task4-mutations.lsl7dI`, using its copy of
`scripts/test-backend.sh`; the working implementation was never mutated. Each invocation used the test
selectors below with `-o addopts= --strict-markers -q`:

| Control disabled in scratch copy | Test(s) in `tests/test_sync_files.py` | Observed failure |
|---|---|---|
| Piece SHA-256 comparison | `test_piece_hash_mismatch_is_refused` | 1 failed; `DID NOT RAISE PieceMismatch` |
| Staged whole-file SHA-256 comparison | `test_commit_verifies_whole_file` | 1 failed; `DID NOT RAISE UploadMismatch` |
| Upload session binding | `test_piece_from_other_session_is_not_visible` | 1 failed; `DID NOT RAISE NotVisible` |
| Quota admission | `test_quota_refusal_audits_and_reserves_nothing`, `test_concurrent_starts_cannot_both_pass_quota` | 2 failed; no `QuotaExceeded`, both concurrent starts admitted |
| Vault-owner scope of deduplication | `test_start_never_skips_for_blob_held_by_another_owner` | 1 failed; returned `committed` instead of `open` |

Milestone 2B Task 5 (2026-12-03): the focused route/contract command
`scripts/test-backend.sh tests/test_api_files.py tests/test_route_inventory.py tests/test_contracts.py -q`
passed. The final complete backend run, `scripts/test-backend.sh -q`, also passed with exit code 0. Isolated
mutation checks ran only in `/tmp/akashic-task5-mutations.gTlIAv`; the working implementation was never mutated.
Each used `-o addopts= --strict-markers -q`:

| Control disabled in scratch copy | Test(s) in `tests/test_api_files.py` | Observed failure |
|---|---|---|
| 4,259,840-byte piece body override reduced to 16 KiB | `test_piece_route_accepts_4_mib_and_rejects_more` | 1 failed; valid 4 MiB piece returned 413 instead of 200 |
| `Content-Disposition: attachment` removed | `test_download_headers_never_render` | 2 failed; header absent for uploaded HTML and SVG |
| Content read-permission check removed | `test_download_checks_read_permission` | 1 failed; another user received private bytes with 200 instead of concealed 404 |

Milestone 2B.1 Task 1 (2026-12-04): the focused thumbnail/schema/quota/GC/route/contract command from the task
brief passed with exit code 0. The first full run exposed three stale schema-version-4 assertions outside the
focused files; after updating those migration/startup expectations, their 42-test focused run and the final
complete `scripts/test-backend.sh -q` run both passed with exit code 0. Isolated mutation checks used copies
containing only `backend/`, `scripts/`, and `contracts/`; the working implementation was never mutated:

| Control disabled in scratch copy | Test(s) | Observed failure |
|---|---|---|
| JPEG magic-byte check (prior combined mutation in `/tmp/akashic-task1-magic.kmBe4m`) | `test_thumbnail_with_html_bytes_is_refused` | 3 failed: HTML, PNG, and the truncated JPEG header were accepted (`DID NOT RAISE InvalidThumbnail`) |
| WebP `RIFF`/`WEBP` magic-byte checks (`/tmp/akashic-task1-webp.LS8sTc`; only the WebP branch changed to accept arbitrary bytes) | `test_thumbnail_with_html_bytes_is_refused` | 3 failed: wrong `RIFF`, wrong `WEBP` fourcc, and a payload shorter than 12 bytes were accepted (`DID NOT RAISE InvalidThumbnail`) |
| 49,152-byte service limit (`/tmp/akashic-task1-size.6gXIvQ`) | `test_thumbnail_with_html_bytes_is_refused` | 1 failed: the 49,153-byte JPEG was accepted (`DID NOT RAISE InvalidThumbnail`) |
| READ permission on thumbnail GET (`/tmp/akashic-task1-read.U5Ylu5`) | `test_thumbnail_requires_write_and_read_permission` | 1 failed: another owner read the thumbnail (`DID NOT RAISE NotVisible`) |

Milestone 2B.2 security controls (2026-12-04): Task 1's focused Docker suite passed the content-thumbnail
eligibility regression `test_thumbnail_for_unreferenced_content_is_refused`; a PUT for a hash that is neither a
version nor an open/committing first upload is concealed as `NotVisible` (HTTP 404). Its task report records
RED/GREEN regression evidence but no control-removal mutation, so none is claimed here. Task 5 did record this
mutation against the working implementation and restored the guard before its final green gate:

| Control disabled for the mutation run | Test | Observed failure |
|---|---|---|
| S11 `mayUploadEmpty` check removed only from the early `announce` path (the sender guard remained) | `announcing is refused for a plugin-made empty placeholder` in `tests/syncFiles.test.ts` | 1 failed; the fake transport observed one forbidden start request with `size: 0` instead of no request |

The Task 1–7 reports record no other security-control mutation runs for milestone 2B.2.

| Suite | Command | Covers | Last result |
|---|---|---|---|
| Backend unit/API | `scripts/test-backend.sh` | auth ok / missing / malformed / unknown / wrong secret / revoked (no restart) / corrupt store fails closed; version header; schema + validation without input echo; 401-before-422; 413 (declared + streamed); 415; 404/405; request timeout 503; safe 500; docs off; access log fields with no secrets; token CLI; config validation; shared fixtures (strict); OpenAPI drift | ✅ 885 passed (2026-12-02) |
| Plugin unit | `scripts/plugin.sh check` | URL rules; settings never persist a token; state machine for all 8 states; 401→auth_failed; version/capability incompatibility; additive revision accepted; network error → offline → recovery; timeout + late-response ignored; invalid/foreign/proxy responses; nonce mismatch; token redaction on every displayed path; dedupe; cancel; reconfigure mid-check; dispose/unload; `requestUrl` adapter; shared fixtures | ✅ 260 passed (2026-12-02) |
| Settings tab | `scripts/plugin.sh check` | `display()` (Obsidian < 1.13) and `getSettingDefinitions()` (1.13+) build identical rows; settings read at render time, not at `addSettingTab()`; status subscription released by row cleanup and by `hide()`/re-display; URL validation and every control write through the plugin, in both paths. Mutation-checked | ✅ 11 passed (2026-12-02) |
| Lint | (in `check`) | `eslint-plugin-obsidianmd` recommended rules (the directory's rule set), run from the repo root | ✅ 0 errors, 0 warnings (no diagnostics printed; 2026-12-02) |
| Typecheck | (in `check`) | `tsc` 6.0.3 against obsidian **1.11.4** typings (= minAppVersion) | ✅ |
| Build + packaging | (in `check`) | esbuild `platform: browser` (Node builtins fail the build); manifest/versions/package consistency; `isDesktopOnly: false`; bundle requires only `obsidian`; no inline source map | ✅ |
| Live contract | `scripts/e2e.sh` | Real image (read-only, cap-drop ALL, non-root): v1 valid / revoked / forged device tokens, raw 401 envelopes and unsupported version; v2 owner email-code sign-in through `SignInFlow` / `SessionManager`, account-labelled `ConnectionService`, offline → recovery, refresh rotation, grace retry and replacement-used reuse revocation; approval-mode waiting, owner web-session CSRF approval, approved-member sign-in, `/account` device sign-out → `auth_failed`; server log scan plus injected-line self-check | ✅ 9 passed; real log clean and injected scratch log rejected (2026-12-02) |
| Compose safety | `validate-compose.sh` (`--prod` for cvms02) | loopback-only binds, no build/latest/source mounts in prod | ✅ |

Mutation checks (2026-11-30). Each control was broken in a scratch copy and the intended test failed: revocation
ignored, streamed body limit disabled, version check moved before auth, token redaction removed, bundle requiring
`fs`, `isDesktopOnly: true`, a Node import in plugin source. (The update-channel mutations from ADR-009 went with its code.) The redaction mutation exposed a test that could not
fail; it was strengthened.

Mutation checks (milestone 1). On 2026-12-02, removing the `trusted_for_linking` gate made
`test_untrusted_provider_never_auto_links` fail, and removing the explicit owner-target guard made
`test_admin_cannot_suspend_owner_or_admin` fail. Both mutations were run only in isolated scratch copies.
On 2026-12-02, Task 4's isolated scratch checks bypassed the PKCE comparison, making
`test_exchange_requires_matching_pkce_verifier` fail (1 failed); disabled refresh-reuse revocation, making
`test_refresh_reuse_after_grace_revokes_session` fail at both 30 s and 31 s (2 failed); and removed the active-user
check in `authenticate`, making `test_authenticate_checks_user_status_independently_of_revocation` fail for
pending, suspended, and deleted users (3 failed). The unchanged real implementation passed all 94 session tests
and the complete backend suite (254 passed).
On 2026-12-02, Task 5's isolated scratch check removed the email-code five-attempt guard, making
`test_sixth_attempt_fails_even_with_right_code` fail (1 failed). The real implementation was not mutated.
On 2026-12-02, Task 6's isolated scratch checks removed the OIDC nonce comparison, making
`test_complete_rejects_wrong_bound_claims[nonce-wrong-nonce]` fail (with the safe-logging nonce case also
failing; 2 failed), and accepted every OIDC audience, making both wrong-audience cases of
`test_complete_rejects_wrong_bound_claims` fail (2 failed). The real implementation was not mutated.
On 2026-12-02, Task 6 fix round 1's isolated scratch checks admitted HS256, making both matching published `oct`
JWK variants of `test_complete_rejects_hs256_with_matching_published_key` fail (2 failed); ignored the discovery
algorithm list, making `test_complete_rejects_valid_signature_with_algorithm_missing_from_discovery` fail
(1 failed); and removed both declared-length and streamed response-size enforcement, making both variants of
`test_authorization_url_rejects_oversize_valid_discovery` fail (2 failed). The real implementation was not
mutated.
On 2026-12-02, Task 7's isolated scratch checks removed the guard from `GET /v2/devices`, making
`test_every_route_has_exactly_one_guard` fail (1 failed), and removed the user-ownership predicate from device
revocation, making `test_deleting_another_users_device_matches_nonexistent` fail (1 failed). The real
implementation was not mutated.
On 2026-12-02, Task 8's isolated scratch check selected an OIDC flow by callback state alone, ignoring the
browser's flow cookie, making `test_oidc_callback_with_foreign_state_is_rejected` fail (303 instead of 400;
1 failed). A separate scratch check bypassed flow CSRF verification, making all eight variants of
`test_form_without_flow_csrf_is_rejected` fail (email request and verification; missing, wrong, non-ASCII,
and foreign-flow tokens). The real implementation was not mutated; its full backend suite passed 465 tests.
On 2026-12-02, Task 9's isolated scratch check replaced `web_admin` with `web_session` on `GET /admin/users`,
making the route-table-driven
`test_every_admin_route_is_indistinguishable_from_unknown_for_non_admins` fail for both anonymous and member
visitors (2 failed). The real implementation was not mutated; its full backend suite passed 502 tests.
On 2026-12-02, Task 9 fix round 1 repeated that isolated `web_admin` to `web_session` mutation on
`GET /admin/users`; with the new pre-router concealment layer intact, the admin-page suite correctly still passed
(375 passed). A second isolated copy kept the route mutation and bypassed the concealment layer; the route-derived
`test_every_admin_route_is_indistinguishable_from_unknown_for_non_admins` then failed (338 failed, 37 passed).
The real implementation was never mutated; its focused account/admin/session suites passed 523 tests and its full
backend suite passed 841 tests.
On 2026-12-02, Task 9 fix round 2's isolated scratch check changed only `GET /admin/users` from `web_admin` to
`web_session` while retaining the concealment layer; `test_every_admin_route_has_exactly_one_admin_guard` failed
because the route had zero admin guards (1 failed, 3 passed). A second isolated scratch check changed only
`POST /admin/users/{id}/role` from `web_owner` to `web_admin`; the same test failed its owner-only assertion
(1 failed, 3 passed). The real implementation was not mutated; its focused admin-page/route-inventory suites
passed 379 tests and its full backend suite passed 842 tests.
On 2026-12-02, Task 12's isolated scratch checks bypassed the redirect-state comparison, making
`rejects a redirect whose state does not match without cancelling the real sign-in` fail (1 failed), and kept
the pending PKCE flow only in memory, making `completes after restart from persisted pending sign-in` fail
(1 failed). The real implementation was never mutated; its full plugin check passed 129 tests with 8 live tests
skipped, linted with 0 errors, typechecked, and passed the browser build/package check.
On 2026-12-02, Task 12 fix round 1 repeated both mutations against the revised implementation in
`/tmp/akashic-task12-r1.4qzAtH`: bypassing the redirect-state comparison made
`rejects a redirect whose state does not match without cancelling the real sign-in` fail because the promise
resolved to `signed_in`; replacing pending SecretStorage reads/writes with an instance field made
`completes after restart from persisted pending sign-in` fail with `No sign-in request is pending`
(each run: 1 failed, 55 skipped). The first mutation was restored before applying the second; neither touched
the real implementation. The real focused suite passed 56 tests, and the full plugin check passed 164 tests
with 8 live tests skipped, lint 0 errors, both TypeScript projects, and the browser build/package check.
On 2026-12-02, Task 14 copied the real server log to the live harness's scratch directory and injected a
synthetic line containing a six-digit value after `code`; the extended credential scan rejected that copy while
accepting the unchanged real log. The real image run passed all 9 live tests.
On 2026-12-02, the final backend fix wave's isolated scratch check dropped the explicit verifying TLS context
from `SMTP.starttls`, making both `test_smtp_mailer_reads_password_at_construction_and_uses_email_message` and
`test_smtp_tls_failure_aborts_before_login_or_delivery` fail (2 failed). A separate scratch copy removed the
suspended-email denial, making all six email/Google × open/approval/invite variants of
`test_trusted_unknown_identity_matching_suspended_user_is_denied_without_writes` fail (6 failed). The unchanged
real implementation passed the 623-test focused backend set and the full 883-test backend suite; the live e2e
suite passed 9/9 with a clean server-log scan. Neither mutation touched the real tree.
On 2026-12-02, the final-review fix wave's isolated plugin checks broke P1 invalidation by removing the
`SignInFlow.cancel()` call, sign-out exchange-generation invalidation, and pending-state cancellation, making
`explicit sign-out through command cancels pending completions`,
`explicit sign-out through settings cancels pending completions`, and
`explicit sign-out invalidates PKCE generation before a pending secret exists` fail (3 failed, 15 skipped); broke
P4 token comparison by removing the branch for a current token different from the rejected token, making
`reuses the refreshed token for staggered 401s when connection refreshes first` and
`devices refreshes first` fail (2 failed, 16 skipped); and broke the P6 sink assertion by replacing its credential
exclusion loop with a vacuous string-type assertion, making all three
`credential sink assertion detects a deliberately broken ... sink` cases (`data`, `local`, `notice`) fail
(3 failed, 15 skipped). Neither mutation touched the real tree.
On 2026-12-02, the residual fix's isolated scratch check committed the suspended-user state before the injected
post-audit failure, making `test_failure_after_mutation_write_rolls_back_state_and_audit` fail because the member
remained suspended (1 failed). A separate scratch copy added `| safe` only to the audit-details rendering, making
`test_audit_page_shows_actions_actor_names_and_escaped_details` fail because the unique escaped details marker was
absent (1 failed). The real implementation was not mutated; its focused residual set passed 6 tests, its full
backend suite passed 885 tests, and the live e2e suite passed 9/9 with a clean server-log scan.
On 2026-12-02, beta 0.2.0-beta.2's isolated plugin checks inserted an `await` immediately before `window.open`,
making both same-tick sign-in tests (command and settings button) fail (2 failed, 13 passed), and removed the
fallback continuation modal, making `renders a real sign-in anchor when no prepared flow is available and does
not rely on window.open` fail (1 failed, 14 passed). Neither mutation touched the real tree.

Mutation checks (milestone 2A). On 2026-12-03, Task 1's isolated scratch check removed NFC normalization from
`nameKey`, making the NFD contract case `accepts and keys "café.md"` fail (1 failed, 40 passed). The unchanged
working-tree implementation passed all 48 shared-package tests; the real implementation was never mutated. On
2026-12-03, Task 2's isolated scratch checks replaced `COALESCE(parent_id, '')` with plain `parent_id`, making
`test_root_level_name_keys_collide` fail (`DID NOT RAISE IntegrityError`; 1 failed), and removed the device-session
revocation trigger, making `test_revoking_session_enqueues_one_kick_only_once` fail (`assert [] == [('session',
'session-1')]`; 1 failed). Both mutations were run only in the isolated scratch copy; the working-tree implementation
was not mutated.
On 2026-12-03, Task 3's isolated scratch checks made `vault_role` return `OWNER` for every user, making all five
variants of `test_every_vault_service_method_conceals_foreign_and_unknown_vaults` fail (`DID NOT RAISE
NotVisible`; 5 failed), and bypassed the `tree_ops` lookup, making
`test_retried_create_returns_the_stored_result_and_creates_once` fail on the duplicate operation record
(`UNIQUE constraint failed: tree_ops.device_session_id, tree_ops.op_id`; 1 failed). The first mutation was
restored before applying the second, both scratch edits were reverted and byte-compared with the real files, and
the working-tree implementation was not mutated.
On 2026-12-03, Task 4's isolated scratch check discarded the stored Yjs state instead of merging it with the
incoming state, making `test_store_merges_so_a_stale_state_cannot_drop_content` fail (`'hello'` instead of
`'hello world'`; 1 failed). The scratch edit was reverted; the working-tree implementation was not mutated.
On 2026-12-03, Task 5's isolated scratch checks compared only the first eight bytes of the internal secret,
making the short-secret case of `test_internal_secret_failures_are_concealed_as_404` fail (200 instead of 404;
1 failed, 3 passed); issued passes with `exp = iat + 3000`, making
`test_pass_expires_after_300_seconds` fail (`DID NOT RAISE`; 1 failed); and returned passes after node-policy
failure, making `test_another_users_note_response_equals_unknown` fail because both foreign and unknown ids
received distinct grants (1 failed). Each scratch mutation was reverted and byte-compared with the real file;
the working-tree implementation was not mutated.
On 2026-12-03, Task 5 fix round 1's isolated scratch check replaced the sync client's lowercase-hex bearer
encoding with ASCII decoding. The test that creates a binary secret through the real CLI path failed during
client construction on byte `0x80` (1 failed). The scratch mutation was reverted and byte-compared with the
working-tree file; the working tree was not mutated.
On 2026-12-03, Task 6's isolated scratch check removed the `TreeService.get_tree` policy requirement. The
foreign-vault tree case of `test_foreign_and_unknown_resources_have_identical_not_found_envelopes` failed because
the other user's tree was returned with 200 instead of the concealed 404 (1 failed, 7 passed). The mutation existed
only in `/tmp/akashic-task6-mutation.KzElgQ`, was reverted and byte-compared with the real file; the working-tree
implementation was not mutated.
On 2026-12-03, Task 7's isolated scratch check bypassed the `Permission.READ` vault check in
`device_session_ws`, making `test_foreign_and_unknown_vaults_both_close_4401` fail (`DID NOT RAISE
WebSocketDisconnect`; 1 failed, 10 deselected). The mutation existed only in
`/tmp/akashic-task7-mutation.LFcsjM`, was reverted, and both touched scratch files were byte-compared with the
real files; the working-tree implementation was not mutated.
On 2026-12-03, Task 7 fix round 1's isolated scratch checks replaced the access-expiry wake delay with the
heartbeat interval, making `test_feed_socket_closes_at_access_token_expiry` fail its 0.5-second deadline (1 failed);
removed the post-registration token revalidation, making
`test_sign_out_during_registration_closes_before_any_sequence` receive a sequence instead of raising
`WebSocketDisconnect` (1 failed); and changed the global-cap boundary from `>=` to `>`, making
`test_global_socket_saturation_closes_1013_and_recovers` admit the over-cap socket instead of raising
`WebSocketDisconnect` (1 failed). Each mutation existed only in
`/tmp/akashic-task7-fix1-mutation.6cqiNd`, was reverted, and the scratch source and test files were byte-compared
with the working tree; the real implementation was never mutated.
On 2026-12-03, Task 8's isolated scratch checks disabled `connectionConfig.readOnly`, making
`never applies or stores an update from a read-only pass, and still relays its awareness` fail because the editor
received `forbidden` (1 failed, 14 skipped); removed the pass `doc` comparison, making
`rejects a forged, expired, wrong-document or wrong-audience pass` fail with `invalid pass was accepted`
(1 failed, 14 skipped); skipped the connection expiry timer, making
`closes the connection with 4408 when the pass expires without renewal` fail its three-second deadline
(1 failed, 14 skipped); and made every connection match a kick, making
`kick by session, user and node closes exactly the matching connections with 4403` fail with `closed: 4` instead
of `closed: 1` (1 failed, 14 skipped). Every mutation existed only in
`/tmp/akashic-task8-mutation.MXLv8E`, was reverted, and both touched scratch source files were byte-compared with
the working tree; the real implementation was never mutated.
On 2026-12-03, Task 8 fix round 1's isolated mounted-source check disabled edit-to-read downgrade enforcement
during token renewal. The strengthened `keeps the connection when a renewed pass arrives before expiry` test
failed because the independent live observer received `allowed forbidden` instead of `allowed` (1 failed,
25 skipped), before the deterministic persistence assertion. The mutation existed only in
`/tmp/akashic-task8-fix1-server.fpkcCN.ts`, which was removed after the run; the working-tree implementation was
never mutated.
On 2026-12-03, Task 9's isolated scratch check added `fs` to the plugin bundle allowlist, making
`rejects a Node built-in require` fail because `checkBundle` returned no failures (1 failed). The scratch rule was
restored and byte-compared with the working-tree file; the working-tree implementation was never mutated.
Mutation checks (milestone 2A). On 2026-12-03, Task 10's isolated scratch check let `childPath` accept the `..`
traversal segment, making
`refuses the unsafe child name ".."` fail because it received `Folder/..` instead of `null` (1 failed, 11 passed).
The scratch source was restored and byte-compared with the working-tree file; the working-tree implementation was
never mutated.
On 2026-12-03, Task 11's isolated scratch check removed persistence of a local note-create operation before
`flush`, making `persists an op before sending and retries it after a network failure without duplicating` fail
because the durable queue had length 0 instead of 1 (1 failed, 9 skipped). The scratch source was restored and
byte-compared with the working-tree file; the working-tree implementation was never mutated.
On 2026-12-03, Task 11 fix round 1's isolated mounted-source checks broke three revised controls. Omitting the
queue half of the atomic node-and-operation mutation made `persists an op before sending and retries it after a
network failure without duplicating` fail because the queue had length 0 (1 failed, 16 skipped). Advancing the
feed cursor without inserting the page's deferred event made `reopens and replays a deferred page after an
offline acknowledgement` fail because no deferred event survived (1 failed, 16 skipped). Resetting reconnect
backoff in `onopen` made `keeps increasing reconnect backoff when opened sockets close before catch-up` fail by
opening a third socket before the required two-second delay (1 failed, 9 skipped). All mutations existed only in
scratch files under `/tmp/akashic-task11-fix-mutation-20261203` mounted read-only over the container source; the
working-tree implementation was never mutated.
On 2026-12-03, Task 12's isolated mounted-source checks broke both live-document history controls. Inserting the
disk file before the first server sync made `adopting server state for an identical file leaves the text unchanged`
fail with `hellohello` instead of `hello` (1 failed, 10 skipped). Removing the recorded SHA-256 comparison made
`write-back followed by its modify event produces no Yjs update` fail by reverting `hello remote` to the stale
echo `hello` (1 failed, 10 skipped). Both mutations existed only in
`/tmp/akashic-task12-mutation.7lviHB/docs.ts`, mounted read-only over the container source; the scratch file was
restored and byte-compared with the working-tree source after each check, and the real implementation was never
mutated.
On 2026-12-03, Task 12 fix round 1's isolated mounted-source checks broke two revised controls. Suppressing both
pending and immediate durability failures made
`rejects a local hook on append failure and retries the retained update in order` fail because the hook resolved
instead of rejecting (1 failed, 18 skipped). Omitting the atomic write-back's ingestion of the current disk text
made `merges a modify concurrent with a blocked write-back instead of overwriting it` fail because `abc remote`
overwrote the concurrent `local ` insertion (1 failed, 18 skipped). Both mutations existed only in
`/tmp/akashic-task12-fix1-mutation-20261203/docs.ts`, mounted read-only over the container source; the scratch file
was restored and byte-compared with the working-tree source after each check, and the real implementation was
never mutated.
On 2026-12-03, Task 13's isolated mounted-source check removed the `DocManager.attach` call after linking an
identical server note. `binding a second device with an identical file adopts the server Yjs state without changing
text` failed because the second device persisted empty Yjs state instead of `hello` (1 failed, 5 skipped). The
mutation existed only in `/tmp/akashic-task13-mutation-CoxfJf/binding.ts`, mounted read-only over the container
source; the scratch file was restored and byte-compared with the working-tree source, and the real implementation
was never mutated.
On 2026-12-03, Task 14's isolated mounted-source check added the remote test origin to the editor's local
`Y.UndoManager` tracked origins. `local undo does not undo a remote edit` failed because undo removed both the
local and remote insertions (`hello` instead of `remote hello`; 1 failed, 2 skipped). The mutation existed only in
`/tmp/akashic-task14-mutation.VBTXKw/editor.ts`, mounted read-only over the container source; the scratch file was
restored and byte-compared with the working-tree source, and the real implementation was never mutated.
On 2026-12-03, Task 14 fix round 1's isolated mounted-source checks broke five revised controls. Stopping the
stable-snapshot loop after typing won an ingest await made `attaches first and preserves typing while attach and
ingest are deferred` fail because the changed editor was not re-ingested (1 failed, 6 skipped). Removing
`Prec.highest` from the Yjs undo keymap made `local undo does not undo a remote edit` fail because the observed
CodeMirror history command ran once (1 failed, 6 skipped). Excluding `workspaceLive` from the write-back guard made
the preview-mode `never writes through processText while a note is workspace-open` case fail because
`processText` ran once (1 failed, 4 skipped). Skipping the engine's `changeTail` drain made `drains an in-flight
socket feed page before sign-out completes` fail because stop settled while the rename was still blocked (1 failed,
4 skipped). Turning `LocalStore.close()` into a no-op made `close releases the IndexedDB connection so deletion is
not blocked` fail on the blocked deletion (1 failed, 8 skipped). Every mutation existed only under
`/tmp/akashic-task14-fix1-mutations`, mounted read-only over the container source; each scratch file was restored
and byte-compared with the working-tree source, and the real implementation was never mutated.
On 2026-12-03, Task 15's isolated mounted-source check changed the bind modal's pre-sync backup checkbox default
from on to off. `shows competing-sync warnings before the plan and defaults backup on` failed because the toggle
value was false (1 failed, 6 passed). The mutation existed only in
`/tmp/akashic-task15-mutation/BindModal.ts`, mounted read-only over the container source; the scratch file was
restored and byte-compared with the working-tree source, and the real implementation was never mutated.
On 2026-12-03, Task 16's isolated scratch harness removed the compact-JWS expression from the credential log
scanner. Both live suites still passed (17 tests), but the injected-pass self-check failed with
`FAIL: log mutation check accepted an injected sync pass`, and the harness exited 1. The detector was restored,
the normalized scratch content was compared with `scripts/e2e.sh`, and the scratch file was removed; the real
implementation was never mutated.
Task 16 loopback performance (2026-12-03): the original green `scripts/e2e.sh` run reported **21.6 ms p95**, and
the restored fix-round run reported **21.2 ms p95**, for 50 sequential single-character propagations against the
real API and sync-server containers. The Node test container and sync server shared the API container's local
Docker network namespace, so document traffic used `ws://127.0.0.1:8090`; the required ceiling was 1,000 ms.
Task 16 fix round 1's scratch checks injected open feed and document paths after shutdown, duplicated the offline
base text, regenerated a create operation ID after its lost response, copied rather than moved a remotely renamed
note, appended ` LATE` only to the Python-bound persisted state, and removed the internal-bearer fixed-string log
scan. The corresponding live tests failed in each case (the combined identity/move/persistence run failed exactly
3 tests), while the scanner mutation left all 17 functional tests green but failed its injected-secret self-check.
Each mutation was reverted and the three touched source/test files were byte-compared with their pre-mutation
hashes. A separate UID-0 container invocation failed immediately at the harness's non-root guard.
On 2026-12-03, Task 17's isolated compose scratch check added a `build:` stanza to the cvms02 `sync-server`,
breaking the production image-only control. `validate-compose.sh <scratch-compose> --prod` failed with
`prod must not build from source (build: present)` (exit 1). The stanza was reverted, the scratch file was
byte-compared with `deploy/cvms02/compose.yaml`, and the scratch file was removed; the working compose was never
mutated.
On 2026-12-03, milestone 2A final-review fix wave part 1 used read-only mounted scratch sources to disable each
new pass/revocation control. Removing exact header validation made all four alg/typ/kid/extra-header cases fail;
removing canonical base64url validation made the re-signed non-canonical case fail; weakening exact claim/type
validation and future-`iat` rejection made all four missing/extra/ill-typed/future cases fail; accepting a wrong
JWK type/material made the key-type case fail; and removing unknown-key refresh made the successful-rotation case
fail. Removing renewal identity and sticky/read-downgrade controls made the Python read-only downgrade, changed
`sub`, changed `sid`, and read-to-edit renewal cases fail; independently removing the verifier's document binding
made the changed-`doc` renewal case fail. Skipping Python validation on authentication made the relay-restart case
fail, skipping it on renewal made the revoked-renewal case fail, and removing the post-validation deny-list check
made both exact-pass replay and in-flight-kick cases fail. Finally, bypassing feed wake-up authentication checks
made both direct session-revocation and user-suspension cases fail. The mutations reported respectively 4, 1, 4,
1, 1, 4, 1, 1, 1, 2, and 2 failed tests; none modified the working tree. The unchanged verifier suite passed all
13 tests. The first full live gate also exposed that retaining an older node kick after Python had authorized a
restored node broke the delete/restore scenario (1 of 8 live sync tests failed); generation-tracked node denials now
retire only when they predate a successful validation, while a kick arriving during validation still wins. The
unchanged final live gate passed all 8 sync tests.
On 2026-12-03, milestone 2A final-review fix wave part 2a mounted nine isolated scratch mutations read-only over
the plugin container. Removing the durable post-create upload hook failed 4 tree tests; omitting descendant node
writes on a remote folder rename failed the descendant write-back test; adopting an occupied untracked path
without its conflict-copy journal failed the local-survival test; recursively trashing a removed folder failed the
attachment-preservation test; ignoring rename/move `name_taken`, `invalid_parent`, and rename/move `not_found`
failed all 4 terminal-outcome tests; suppressing changed hooks failed the relist-replay and restore-content-hook
tests; disabling exact-path competing-sync checks failed all 4 detection tests; allocating a fresh vault id on
binding retry failed the pending-identity test; and removing vault-id journal filtering failed the cross-vault
journal test. Every mutation exited 1 and lived only under `/tmp/akashic-fw2a-mutations`; none modified the working
tree. The unchanged implementation passed 483 plugin tests, and the full plugin gate passed lint, typechecks,
55 shared tests, 54 sync-server tests, build, packaging, and release checks.
On 2026-12-03, milestone 2A final-review FW1 residuals used five isolated read-only mounted mutations. Removing
the relay's flagged pre-replacement store failed all 3 store-failure/lost-response before-image tests; allowing
`MemoryKapi` to load trashed documents failed the trash/debounce/restart regression; moving the pending-load wait
back outside the shutdown deadline failed the stalled-load cancellation test; suppressing Python's forced snapshot
failed the atomic snapshot-store test; and removing the non-null OpenAPI conditional properties from both the
generated and committed contract failed the dedicated conditional test while the drift test still passed. The
mutations reported respectively 3, 1, 1, 1, and 1 failed tests and lived only under
`/tmp/akashic-fw1r-mutations`; none modified the working tree. The unchanged focused backend set passed 176 tests,
the unchanged sync-server suite passed 58 tests, and its typecheck passed.
On 2026-12-03, milestone 2A final-review FW1r2 removed the relay's before-image state-vector loop, making
`repeats a stalled before-image store when a live edit arrives` fail. The mutation was
isolated from the working tree.
On 2026-12-03, milestone 2A final-review fix wave part 2b mounted isolated scratch mutations read-only over the
plugin container. Removing the editor file-identity transaction boundary failed the single-transaction switch
probe; ignoring the persisted disk baseline failed restart reconciliation; reusing the last provider's idle
shared transport failed the post-restore fresh-transport test; disabling the one-shot upload failed the closed-note
upload test; delaying transport disposal until after the accepted-work drain timed out both sign-out and unload;
omitting the resume reset failed the stale-open transport test; suppressing document status aggregation failed the
failure/pending/recovery test; sending before `appendUpdate` failed the deterministic outgoing-message barrier;
using the pre-upsert relist protection set failed the conflict-copy test; recreating after a later delete failed the
rename-then-delete test; retaining the version-4 schema failed the legacy-journal upgrade test; and retaining the
pending binding's journals failed the cancellation test. The mutations reported respectively 1, 1, 1, 1, 2, 1,
1, 1, 1, 1, 1, and 1 failed tests and lived only under `/tmp/akashic-fw2b-mutations`; none modified the working
tree.

On 2026-12-03, the milestone 2A residual fix used three isolated scratch mutations mounted read-only over the
tooling containers. Replacing Yjs snapshot equality with state-vector-only equality failed `repeats a stalled
before-image store when a live deletion arrives` because only one before-image was stored (1 failed, 59 passed).
Letting TreeSync overwrite the stored disk baseline failed `preserves a durable remote edit across rename, stop,
disk change and restart` with `local hello` instead of `local hello remote` (1 failed, 508 passed, 18 skipped).
Reducing setup cancellation to pending-identity removal failed both `cancels setup by clearing every local sync
record without touching files` and `creates every local note in a new vault after cancelling partial setup`; the
new vault emitted zero creates (2 failed, 507 passed, 18 skipped). The mutations lived only under
`/tmp/akashic-residual-mutations.SfK3WU`; none modified the working tree. The unchanged covering suites passed 60
sync-server tests and 509 plugin tests (18 skipped).

**What the automated tests do not prove**: `requestUrl` behaviour on real devices, real TLS, Cloudflare in the
path, SecretStorage persistence and isolation, or touch UI. Those are covered below.

## 2. Remote service (after exposure, runbook §D)

| # | Check | Result |
|---|---|---|
| S1 | `https://knowledge-api.chronovortex.dev/healthz` → 200 `{"status":"ok"}`, valid certificate | ✅ 2026-11-30: 200 `{"status":"ok"}`, cert CN=chronovortex.dev (Google Trust Services WE1), from cvms02 via Cloudflare NRT |
| S2 | `/v1/capabilities` without a token → 401 `auth_missing` envelope (not a Cloudflare page) | ✅ 2026-11-30: 401 `auth_missing` envelope; no bot challenge for curl, Obsidian-like or empty UA |
| S3 | With a device token → 200, correct `token_name` | ✅ 2026-11-30: capabilities + round trip 200, `token_name` correct; revoked → 401 immediately |
| S4 | From a network outside the server's LAN (e.g. phone hotspot) | ✅ owner (D5 on every device) |
| S6 | **Tunnel reliability** — 2026-11-30 from cvms02: ~1 in 10 requests took 5–16 s or got Cloudflare **520**, on every hostname (hearmeout too), never reaching the gateway; app time 1–2 ms. Watch for it on devices; candidate fix is cloudflared `--protocol http2` (shared ingress change, needs approval) | ⚠️ observed |
| S5 | Server log shows the request by `request_id` with no token material | ✅ 2026-11-30: request id matched one access-log line; 0 lines with token material |

## 3. Physical devices (owner-run)

Order agreed 2026-11-30: Windows → **Android phone first** → iPad → iPhone. One build serves all four: `isDesktopOnly: false`, and the build fails on any Node or Electron import.

| # | Step → expected | Windows desktop | Android phone | iPadOS | iPhone (iOS) |
|---|---|---|---|---|---|
| D1 | Install + enable plugin → enabled without errors (desktop: Ctrl+Shift+I console clean) | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D2 | Enter `http://knowledge-api.chronovortex.dev` → inline "Use https://" error; enter the https URL → error clears | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D3 | Create the secret, paste the device token → token not displayed after saving; `data.json` contains only `tokenSecretName` | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D4 | Test connection → **Connected**; shows instance `cvms02`, API `1.0`, this device's token name, latency, last success | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D5 | Same, on a network outside the server's LAN (cellular / other Wi-Fi) | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D6 | Airplane mode → Test → **Offline** within the timeout, actionable hint; notes still open and edit normally | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D7 | Network back → Test → **Connected** (recovery without restarting Obsidian) | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D8 | Put a wrong value in the secret → **Authentication failed** + token hint | ✅ 2026-12-01 | ✅ owner ᵃ | ✅ owner ᵃ | ✅ owner ᵃ |
| D9 | Operator revokes this device's token → next Test → **Authentication failed**; other devices still connect | ✅ 2026-12-01 | — not run ᵇ | — not run ᵇ | — not run ᵇ |
| D10 | URL with a typo'd host → **Offline** ("Could not reach the service: …") | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D11 | Timeout 2 s + URL `https://10.255.255.1` → **Offline** "No response within 2 s"; Cancel during a check → "Check cancelled" | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D12 | Disable the plugin while a check is running, re-enable → no errors; status view reopens | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D13 | Restart Obsidian → settings kept, token still in secret storage, **no network request until you test** | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |
| D14 | After vault sync, another device sees the URL and secret *name* but **not** the token value | ✅ owner | ✅ owner | ✅ owner | ✅ owner |
| D15 | Status view usable on touch: buttons tappable, text wraps, nothing clipped in portrait | — | ✅ owner | ✅ owner | ✅ owner |
| D16 | Obsidian 1.13+: Settings search for "service url" or "device token" finds this plugin's rows; the tab looks and behaves as in D2–D4 | ✅ 2026-12-01 | ✅ owner | ✅ owner | ✅ owner |

| I1 | Install via **BRAT** (`ChronoVortex07/akashic-records`) → plugin appears, enables, version `0.1.0` | — (installed manually, see I4) | ✅ owner | ✅ owner | ✅ owner |
| I2 | Publish `0.1.1` → BRAT updates it (or Settings → Community plugins → *Check for updates* once listed) | ✅ owner | ✅ owner | ✅ owner | ✅ owner |
| I3 | Install from the **community directory** (after listing) → same plugin, settings kept | ✅ owner | ✅ owner | ✅ owner | ✅ owner |
| I4 | Manual zip install (desktop/Android) → same result as I1 | ✅ 2026-12-01 | ✅ owner | — | — |

**Windows run (2026-11-30 15:57–16:21 UTC, i.e. up to 00:21 on 2026-12-01 in SGT):** all applicable steps passed on the owner's
desktop. Server-side evidence from the access log: D4 = token `windows-desktop` connection tests 200 from 15:57:45Z;
D8 = 401 with no token id at 16:10:02Z; D9 = throwaway token `windows-d9` connected 16:20:12Z, revoked 16:20:37Z,
401 at 16:20:53Z, then the real token connected again at 16:21:21Z; D13 = Obsidian restarted ~16:12Z and the next
request was the owner's own test at 16:20:12Z (none in between). Obsidian 1.15.1, Windows 10.0.26200 (Windows 11 25H2), plugin 0.1.1 (manual zip install).

Record each result as `✅ YYYY-MM-DD, Obsidian x.y.z, OS version` or `❌` + the request id and what was shown.

**Mobile round (owner-reported 2026-12-01; Phase 0 gate approved the same day):** the owner tested Android, iPad
and iPhone and reported every feature working, then approved moving to Phase 1. The service's access log since the
Windows run (16:25Z on 11-30, container log complete since its 10:31Z start) holds exactly three authenticated
round trips, all `200`: token `android-phone` at 03:59:24Z and 03:59:45Z, token `ipad` at 04:02:20Z on 12-01.
No iPhone token was ever issued and no third device appears, so at most one iOS device reached the service with
its own token. Obsidian and OS versions were not recorded.

- ᵃ D8 on mobile: the log has **no `401` from any client** since 16:21Z on 11-30, so no wrong token value reached
  the service from a phone or tablet. An *empty* secret is caught on the device (`not_configured`, no request),
  which may be what was tried. The server-side rejection itself passed on Windows (D8, D9) and in `scripts/e2e.sh`.
- ᵇ D9 needs the operator to revoke the device's token. Neither `android-phone` nor `ipad` was revoked and no
  throwaway token was issued after `windows-d9`, so it did not run on mobile. It's a server-side check, and it passed
  on Windows.

## 4. Accounts (milestone 1) — owner device check

Beta `0.2.0-beta.1` (GitHub pre-release, installed through BRAT) against `knowledge-api:062365165d4b`, deployed
2026-12-02 14:21Z. Evidence per row: the audit log (`/admin/audit`, `auth.sign_in` per device) and the access log
(`session_id`). **Result: passed on Android and iPad (2026-12-02).** The owner ruled on 2026-12-03 to skip the Windows and iPhone
columns for this and future device checks; issues found there are reported as they come up. Hosts since 2026-12-02: API `https://api.chronovortex.dev/akashic-records`,
pages `https://akashic-records.chronovortex.dev`.

Notes: on Android, BRAT installed the beta but Obsidian kept running the loaded 0.1.1 code until the app was fully
closed and reopened. Sign-out from Obsidian is evidenced server-side (audit #11, #15 `device.signed_out`; `/v2/auth/sign-out` 200).

iPad 0.2.0-beta.1: Sign in did not open the browser (iOS blocks window.open after an await); fixed in 0.2.0-beta.2.

| Row | Check | Windows | Android | iPad | iPhone |
|---|---|---|---|---|---|
| A1 | Install the beta through BRAT (*Add beta plugin* → `ChronoVortex07/akashic-records`, latest) | skipped (owner) | ✅ 2026-12-02 (after a full app restart; v2 calls from 15:26Z) | ✅ 2026-12-02 beta.2 (audit #24 `auth.sign_in` obsidian/ios) | skipped (owner) |
| A2 | Sign in with each configured method and land back in Obsidian (or use the typed code) | skipped (owner) | ✅ 2026-12-02 Google: audit #10 `auth.sign_in` obsidian/android, `/v2/auth/token` 200 | ✅ 2026-12-02 Google on beta.2 (beta.1 could not open the browser: iOS blocks `window.open` after an await) — audit #24 | skipped (owner) |
| A3 | The connection check shows the account and device name | skipped (owner) | ✅ 2026-12-02 via the *Test connection* command: `/v2/capabilities` + `/v2/connection-test` 200 on session `c534e852` (Owner, Android phone; audit #19) | ✅ 2026-12-02 16:26:15Z `/v2/capabilities` + `/v2/connection-test` 200 on session `5e4ea5ca` (iPad) | skipped (owner) |
| A4 | The devices list shows every signed-in device; signing one out makes its next check fail | skipped (owner) | ✅ 2026-12-02 signed out from the iPad (`DELETE /v2/devices/0172be0d…` 16:28:06Z, audit #27) → its next check 401 and refresh 401 at 16:28:10Z | ✅ 2026-12-02 signed out from the phone (`DELETE /v2/devices/06ed1702…` 16:28:47Z, audit #29) → next check 401 + refresh 401 at 16:28:53Z | skipped (owner) |
| A5 | Kill Obsidian while the browser is open, then finish signing in | skipped (owner) | ✅ 2026-12-02 owner-reported (an app restart is not visible server-side) | owner reported A5 working without naming the device | skipped (owner) |
| A6 | Leave Obsidian closed for 20 minutes, reopen, check (refresh works) | skipped (owner) | ✅ 2026-12-02 session `0172be0d` idle 15:46→16:27Z, then `/v2/auth/token` refresh 200 + `/v2/capabilities` 200 on the same session | not separately evidenced | skipped (owner) |
| A7 | A second email address requests to join, the owner approves it on `/admin`, it signs in | ✅ 2026-12-02 on Android: audit #12 `auth.sign_in_denied` pending (obsidian) → #13 `enrolment.approved` by owner → #14 `auth.sign_in` obsidian/android | — | — | — |
| A8 | The admin page refuses the member (404) | ✅ 2026-12-02 (web, any platform): Zedong Lin's web sign-in (audit #22, 15:44:59Z) → `GET /admin` 404 at 15:45:05Z | — | — | — |

## 5. Notes sync (milestone 2A) — owner device check

Run only after the approved server/gateway rollout and beta `0.3.0-beta.1`. Per the owner's 2026-12-03 ruling,
this matrix covers **Android and iPad only**; Windows and iPhone are not checked. Record the Obsidian/OS versions,
observed delay where requested, and the listed server-side evidence without copying note text, names, paths,
passes, tokens, or the internal secret into this file. **Run 2026-12-03 by the owner on Android and iPad (beta
`0.3.0-beta.1`, prod `1d4d6e5d0b85`): all nine rows pass.** Evidence below is from the production database and logs
(counts and sizes only).

| Row | Check → expected | Android | iPad | Server-side evidence to record |
|---|---|---|---|---|
| B1 | On iPad, bind a new server vault and import the existing local vault with **pre-sync backup enabled** → backup completes; notes/folders appear once; non-Markdown files are left alone | ✅ owner | ✅ owner | ✅ 1 `vault.created`; 32 live notes, 11 folders; images and other non-Markdown files left alone (they sync in stage 2B) |
| B2 | Bind Android to that same server vault → identical local files link to the existing nodes and **no text changes or duplicates** | ✅ owner | ✅ owner | ✅ second device read the server tree once and bound without new notes; every live note has exactly one stored document |
| B3 | Keep the same note open on both devices; edit iPad → Android, then Android → iPad → exact text arrives both ways; record both observed delays | ✅ owner | ✅ owner | ✅ 51 `note.content` feed events, 92 pass issuances, no errors in either service's logs |
| B4 | Take both devices offline, make different edits, then reconnect → CRDT merge contains both edits exactly once on both devices | ✅ owner | ✅ owner | ✅ merged edits persisted; no conflict copies; no relay store failures logged |
| B5 | Rename, move, then delete a note on one device → the same operations propagate to the other device without a duplicate or stale path | ✅ owner | ✅ owner | ✅ 6 `node.trashed` audit events, 6 `node.removed` feed events, 47 tree-op batches all 200 |
| B6 | Restore an earlier version in Obsidian → restored content reaches both devices and the pre-restore state remains in history | ✅ owner | ✅ owner | ✅ 1 `version.restored`; before-restore versions 300,018 B (×2, see note) and a restored version 18 B at 10:41:40Z |
| B7 | Restore the deleted note from Obsidian trash → it returns on both devices with its content | ✅ owner | ✅ owner | ✅ 1 `node.restored` audit event |
| B8 | Sync a **300 KB Markdown note** → both devices converge; no 64 KB gateway/body-limit failure occurs because content uses the sync server | ✅ owner | ✅ owner | ✅ a 300,018-byte note reached Python through Cloudflare + gateway + relay (recorded as its before-restore version); "almost instantly" (owner). A 300 KB frame also passed the gateway's Caddy 2.11.1 with its 64 KB `request_body` limit in an isolated replica |
| B9 | Sign Android out while it is editing → its live note closes, a late edit is not stored, and iPad remains connected | ✅ owner | ✅ owner | ✅ 1 `device.signed_out`; session kick delivered (`connections_kicked`); the device's next feed and pass requests answered 401 |

Note (B6): one restore records two identical before-restore versions — one from the flush step (R35) and one from the
relay's flagged pre-replace store (R50). Harmless; de-duplicate in stage 2B. Non-Markdown files (images, PDFs) are
not synced in 2A by design; the owner observed image links failing on the other device, which stage 2B addresses.

## 6. Attachment sync (milestone 2B) — owner device check

Run only after the approved server/gateway rollout and beta `0.4.0-beta.1`. Per the owner's 2026-12-03 ruling,
the hands-on matrix covers **Android and iPad only**; Windows and iPhone are explicitly skipped. Record
Obsidian/OS versions and only identifiers, counts, sizes, statuses, and audit actions—never file names, paths,
content, credentials, or passes.

The gateway rule was verified before deployment on 2026-12-03 with `caddy:2.11.1`, a private internal Docker
network, and a `python:3.13-slim` `BaseHTTPRequestHandler` stub carrying both `knowledge-api` and `akashic-sync`
network aliases. The replica image id was
`sha256:9068f76202c0a03545036d32bf2d424d3b46c1174f254070f605002a2dbc9657`, exactly matching the running
`gateway-caddy-1` image (read-only inspection). The command sequence was:

```text
docker network create --internal akashic-task14-gateway
docker run -d --name akashic-task14-upstream --network akashic-task14-gateway \
  --network-alias knowledge-api --network-alias akashic-sync python:3.13-slim \
  python -c '<HTTP stub: read Content-Length bytes; return 200 and X-Received-Bytes>'
docker run -d --name akashic-task14-caddy --network akashic-task14-gateway \
  -v "$PWD/deploy/cvms02/Caddyfile.snippet:/etc/caddy/Caddyfile:ro" \
  caddy:2.11.1 caddy run --config /etc/caddy/Caddyfile
docker run --rm --network akashic-task14-gateway python:3.13-slim \
  python -c '<http.client sends and asserts the four cases below>'
docker rm -f akashic-task14-caddy akashic-task14-upstream
docker network rm akashic-task14-gateway
```

The full inline stub and assertion programs are preserved in the Task 14 report beside the SDD task brief.

| Replica request | Status | Stub evidence | Result |
|---|---:|---:|---|
| 4,194,304-byte `PUT /akashic-records/v2/uploads/0123456789abcdef0123456789abcdef/pieces/0` | 200 | `X-Received-Bytes: 4194304` | ✅ valid piece passed |
| 6,000,000-byte `PUT` to the same piece path | 413 | no upstream header | ✅ Caddy refused it |
| 71,680-byte `POST /akashic-records/v2/vaults/x/ops` | 413 | no upstream header | ✅ 64 KB route limit held |
| 1,024-byte `POST` to the same operations path | 200 | `X-Received-Bytes: 1024` | ✅ ordinary small body passed |

The two throwaway containers and internal network were removed after the run.

**Deployed 2026-12-04** (owner-approved): `knowledge-api` + `akashic-sync` `a1391fba50c0` (schema 4; pre-roll backup
`/srv/dev/archives/akashic-records-pre-m2b-20261204`, integrity `ok`), live gateway edited in place (inode kept,
`caddy validate` + `reload`; backup `Caddyfile.bak-20261204-000646`), beta `0.4.0-beta.1` published by Actions
(`main.js` byte-identical to the local build). Public-path checks through Cloudflare, unauthenticated (an
authenticated upload, ranged download and `GET /v2/storage` need a signed-in device and are covered by C1–C3 and C7):

| Request through `https://api.chronovortex.dev/akashic-records` | Result | Meaning |
|---|---|---|
| 4,194,304-byte `PUT /v2/uploads/<id>/pieces/0` | 401 JSON `auth_missing` | ✅ the full piece crossed Cloudflare and the gateway and reached the app's auth check |
| 6,000,000-byte `PUT` to the same path | 413 JSON `payload_too_large` (4,259,840) | ✅ refused; the app's Content-Length check answered before Caddy had read 5 MB (both layers refuse) |
| 71,680-byte `POST /v2/vaults/x/ops` | 413, empty body | ✅ refused by Caddy's 64 KB limit |
| 1,024-byte `POST /v2/vaults/x/ops` | 401 JSON | ✅ small bodies pass |
| `GET /v2/storage`, ranged `GET /v2/files/<id>/content`, `DELETE /v2/upload-intents/<id>`, `GET /v2/me` | 401 JSON | ✅ routes deployed and guarded |
| `GET /healthz`; `/sync` WebSocket upgrade | 200; 101 | ✅ 2A paths unaffected |

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| C1 | An image added on one device appears and displays in its note on the other; both directions | skipped (owner) | ✅ owner | ✅ owner | skipped (owner) | ✅ 26 `file.committed` (Android 1, iPad 25 incl. C8 reconciliation); 43 ranged `206` downloads |
| C2 | Interrupted upload resumes: start a ~100 MB video upload, cut the connection mid-way, reconnect; the server shows it resumed, not restarted | skipped (owner) | ✅ owner | ✅ owner | skipped (owner) | ✅ upload `aa1b6358…`: 12 piece requests for 11 pieces — piece 1 cut off by the disconnect, re-sent, then committed (one `file.committed`, one version). The cut-off piece logged a **500** (`ClientDisconnect` unhandled in `put_piece`) — harmless, follow-up fix |
| C3 | A file over the download threshold shows "Download (size)" in its note and in the Sync panel; tapping downloads it and it opens; an embedded video plays | skipped (owner) | ✅ owner (function) | ✅ owner (function) | skipped (owner) | ✅ ranged `206` content requests; largest file 42,393,365 B. **Owner UX feedback 2026-12-04:** not-downloaded files should appear in the file explorer with a download icon and render a preview card in notes instead of "file does not exist"; sync should live in the explorer and notes rather than a separate panel → redesign |
| C4 | The same image replaced on both devices while offline: both versions in history, a notice on the device that committed last | skipped (owner) | ⚠️ not evidenced | ⚠️ not evidenced | skipped (owner) | ❌ no file node has more than one version (0 nodes with ≥2 `versions` rows) — rerun by editing the same attachment on both devices offline (a `.canvas` file is editable inside Obsidian on mobile) |
| C5 | Restore an earlier version of a file from the history modal; it reaches the other device | skipped (owner) | ⚠️ not evidenced | ⚠️ not evidenced | skipped (owner) | ❌ no `version.restored` audit since the rollout — rerun after C4 produces a second version |
| C6 | Delete a file: it goes to Obsidian's trash on the other device; restore it from the trash view; back on both | skipped (owner) | ✅ owner | ✅ owner | skipped (owner) | ✅ `node.trashed` by the iPad session, `node.restored` by the Android session, same node `8b3ce5ea…` |
| C7 | Over quota: with the quota lowered below usage, adding a file shows "storage is full" and notes still sync; restore the quota and the upload proceeds | skipped (owner) | ✅ owner (refusal) | ✅ owner (refusal) | skipped (owner) | ✅ two `user.quota_changed`; two `quota.refused` (409) for node `60058409…` while notes kept syncing. ⏳ recovery: no upload attempt yet for that node as of 16:38Z, one minute after the quota was restored (the plugin retries within 15 min or on the next start) — re-check |
| C8 | Both devices already holding the same attachments (bound in 2A) reconcile without duplicates or conflict copies | skipped (owner) | ✅ owner | ✅ owner | skipped (owner) | ✅ 27 live file nodes, 26 versions, 0 nodes with duplicate versions, 0 `(from …)` conflict copies |

## 7. Attachments in place (milestone 2B.1) — owner device check

Run the deployment checks after the owner-approved schema-5 rollout and before beta `0.4.0-beta.2`; run the device
rows only after that beta is published. 2B.1 deployed 2026-12-04 (prod `c3713c16353e`, beta `0.4.0-beta.2`). On 2026-12-04 the owner exercised it on the
Android phone with the Windows desktop as the other device and reported "Other parts look right", asking only for
files to appear sooner (stage 2B.2, `docs/superpowers/specs/2026-12-04-m2b2-preview-first-design.md`). The iPad,
C4, C5 and C7 were not exercised (no `version.restored` or `quota.refused` audit that day). Per the owner's standing ruling, hands-on coverage is Android and iPad only;
Windows and iPhone are explicitly skipped. Record Obsidian/OS versions and only identifiers, counts, sizes, statuses
and audit actions—never file names, paths, content, credentials or passes.

Before giving the beta to the owner, the controller records these deployment checks through the public path. Use
disposable owner-controlled file versions with no thumbnail so first-upload-wins cannot hide a validation result.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Back up and roll both images from the same commit | SQLite backup integrity `ok`; both image tags match; startup reports database schema version 5; both services healthy | not run |
| Unauthenticated thumbnail routes | A JPEG-magic `PUT` and `GET /v2/files/<node_id>/versions/<version_id>/thumbnail` each return 401 `auth_missing` | not run |
| Exact PUT boundary through the unchanged gateway | An authenticated 49,152-byte JPEG-magic body returns 200; 49,153 bytes returns 413 `payload_too_large` naming the 49,152-byte application limit; the existing 64 KB gateway limit does not reject the valid body | not run |
| Type and magic validation | On a version still lacking a thumbnail, an unsupported content type and invalid thumbnail magic each return 422 `validation_failed` | not run |
| Download and absence | The stored body returns 200 with `application/octet-stream`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`; a version without a thumbnail returns 404 | not run |
| No announcement or audit | A thumbnail PUT leaves the file's `content.seq`, feed rows, file-version count and audit rows unchanged; quota use includes the new distinct blob | not run |

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| P1 | A file over 20 MB added on one device appears on the other in the explorer with a download icon; no Sync panel exists | skipped (owner) | ✅ owner 2026-12-04 (sender Windows); server: Windows committed 237,329,344- and 42,393,365-byte versions; Android made no content request for either before P2 | not run | skipped (owner) | One current file version above 20,971,520 bytes; no content request from the receiving session before P2; no new file version or 0-byte commit when its placeholder appears |
| P2 | Tapping it in the explorer downloads it and opens the real file; the icon disappears | skipped (owner) | ✅ owner 2026-12-04; server: Android's 11 range requests (206) for the 42,393,365-byte node started 21 s after its thumbnail GET; file-version count unchanged | not run | skipped (owner) | A 200/206 content response for the same node/version from the receiving session; file-version count and `content.seq` unchanged; no `file.committed` from the download |
| P3 | A note embedding a not-downloaded image shows its thumbnail card; a video shows a still frame; a PDF shows its first page; another type shows an info card; Download in the card renders the real embed | skipped (owner) | ✅ owner 2026-12-04, video and info card only; server: video thumbnail GET 200, installer GET 404 (info card); image and PDF cards not isolated in the log | not run | skipped (owner) | Thumbnail PUT/GET statuses and stored sizes for the image, video and PDF versions (each ≤ 49,152 bytes); 404 for the unsupported version; content request only after Download; no thumbnail audit or feed row |
| P4 | Renaming, moving and deleting a placeholder syncs like a file; the placeholder is never uploaded | skipped (owner) | owner-reported ("other parts look right"); server: 8 `node.trashed` audits from both devices; no placeholder uploaded (10 file versions that day, none empty, smallest 46,554 bytes); placeholder rename not isolated | not run | skipped (owner) | Tree operations/feed rows for the same node id; file-version count and `content.seq` unchanged; no `file.committed` while the placeholder is empty |
| P5 | Existing attachments gain thumbnails over time (backfill) without new file versions | skipped (owner) | ✅ server: 33 thumbnail rows for 36 file versions in production; all 36 versions have reason `upload` (backfill made none) | not run | skipped (owner) | Thumbnail rows appear one at a time for existing current version ids; file-version count, `content.seq`, feed rows and `file.committed` audit count remain unchanged |
| P6 | Settings show storage, Download all, and the lists formerly in the panel; explorer icons show uploading / waiting for storage | skipped (owner) | owner-reported ("other parts look right") | not run | skipped (owner) | Authenticated storage values plus transfer statuses; when exercised with C7, the matching 409 `quota_exceeded` and `quota.refused` audit identify the waiting transfer without paths |
| C4 | Edit the same `.canvas` attachment on both devices while offline, then reconnect → both versions are in history and the device that commits last shows a notice | skipped (owner) | not run | not run | skipped (owner) | The one node has two new file versions and two `file.committed` audits; current content identifies the last server arrival; no conflict-copy node |
| C5 | Restore the older C4 version from the history modal → it reaches the other device and the pre-restore state remains in history | skipped (owner) | not run | not run | skipped (owner) | One `version.restored` audit; a new restored file version becomes current while both C4 versions remain; the other session requests the restored content |
| C7 | With quota below usage, add a file → storage-full state while notes still sync; restore quota → the parked upload proceeds | skipped (owner) | not run | not run | skipped (owner) | 409 `quota_exceeded` plus `quota.refused`; a note-content event while blocked; quota-change audits; then one `file.committed` and one file version for the parked node after quota is restored |

## 8. Preview first (milestone 2B.2)

Run the deployment checks after the owner-approved schema-6 rollout and before beta `0.4.0-beta.3`; run the device
rows only after that beta is published. The gateway is unchanged: both thumbnail route shapes remain in the ordinary
64 KB handle, which already admits the 49,152-byte maximum body. Per the owner's standing ruling, hands-on coverage
is Android and iPad only; Windows and iPhone are explicitly skipped. Record Obsidian/OS versions and only
identifiers, counts, sizes, statuses, event kinds and audit actions—never file names, paths, content, credentials or
passes. The Q1–Q6 expectations below come from the owner-approved design and implementation plan; all checks remain
unrun until deployment/device evidence is added.

Before giving the beta to the owner, the controller records these deployment checks through the public path. Use
disposable owner-controlled files and capture the pre/post database counts before removing them.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Back up and roll both images from the same commit | SQLite-consistent backup of `akashic.db` and `blobs/` from one point has integrity `ok`; stack config is backed up; both image tags match; startup reports database schema version 6; both services are healthy | ✅ 2026-12-05: backup integrity `ok` (schema 5, 33 thumbnails, 36 file versions; archived `/srv/dev/archives/akashic-records-pre-m2b2-20261205` with `blobs/` and stack config); both tags `9588fcd89586`; startup logged `database schema version 6`; both services healthy |
| Migration 0006 thumbnail rows before/after | Record the schema-5 thumbnail count before the roll and the schema-6 count after it; every carried row resolves through its version to the same node, content SHA-256, blob SHA-256, size and creation time, with no unexplained row loss | ✅ 2026-12-05: 33 before, 33 after; the set of (node, content SHA-256, blob SHA-256, size, created_at) is identical to the backup's rows resolved through their versions; 0 rows without a matching version; partial index `uploads_incoming_node_activity` present |
| Both thumbnail route shapes | Authenticated PUT/GET on `/v2/files/<node>/thumbnails/<sha256>` succeeds; `/v2/files/<node>/versions/<version>/thumbnail` aliases the same bytes and headers for 0.4.0-beta.2 compatibility; an unreferenced content hash returns concealed 404 | partial 2026-12-05: public path, unauthenticated GET and PUT on both shapes → 401 `auth_missing`. Authenticated behaviour (round trip, alias bytes/headers, concealed 404) is covered by the e2e suite against a server built from the deployed commit (`scripts/check.sh` at 9588fcd: all gates passed); not run against production (needs an owner session token) |
| Exact PUT boundary through the unchanged gateway | On the new content route, an authenticated 49,152-byte JPEG-magic body returns 200; 49,153 bytes returns 413 `payload_too_large` naming the 49,152-byte application limit; no gateway configuration changes | ✅ 2026-12-05 (public path, unauthenticated): a 49,152-byte JPEG-magic PUT reached the application (401 `auth_missing`, so the gateway admitted it); 49,153 bytes → 413 `payload_too_large` "Request body exceeds 49152 bytes"; gateway unchanged |
| Announcement ordering | Starting a disposable first-version upload writes an ordinary `node.upsert` whose node has `incoming`, while the node's `content.seq` is unchanged; no new feed kind, file version or audit row appears before commit | not run against production (needs an owner session); covered by backend feed tests and the e2e 'incoming placeholder before the first piece' scenario at 9588fcd |

Owner device check, 2026-12-05 (beta `0.4.0-beta.3`, Windows desktop → Android phone; the access log shows no iPad
session, so the iPad column stays unrun). Q2 found a live-preview defect: a note that syncs ahead of its file makes
Obsidian draw its own embed while the file is missing; Obsidian heals it into the 0-byte placeholder on create,
keeps that widget (reused per link target) until the note is reopened, and never reloads its media, so the photo
showed as its file name after the download. Reproduced in headless Obsidian 1.15.1 with the released build;
`0.4.0-beta.4` reloads failed image, video and audio embeds once the file has bytes. Reading view was unaffected.
Q2 passed its re-check on `0.4.0-beta.4`, and the owner marked milestone 2B.2 complete on 2026-12-05 with the iPad
column unrun.

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| Q1 | Add a ~70 MB video: the other device shows an uploading explorer row and an embedded card with a still frame and rising percentage within a few seconds; at commit the card offers Download because the file is over 20 MiB | skipped (owner) | ✅ owner 2026-12-05 on `0.4.0-beta.3`, Windows desktop as sender | not run | skipped (owner) | Sender upload-start and thumbnail-PUT timestamps; receiver's thumbnail GET within 2 s of the PUT; ordinary `node.upsert` progress events with rising verified-byte counts and unchanged `content.seq`; no receiver content GET before commit |
| Q2 | Add a photo under 20 MiB: it appears and downloads automatically within about a second plus the upload time | skipped (owner) | ❌ on `0.4.0-beta.3` (2026-12-05): the photo reached the phone in time (receiver thumbnail GET 0.19 s after the PUT, content GET 0.13 s after commit), but the live-preview embed stayed a broken image until the note was reopened; fixed in `0.4.0-beta.4`. ✅ Re-check 2026-12-05 on `0.4.0-beta.4` (owner: works): the re-added photo showed in place without reopening the note (receiver content GET 0.10 s and thumbnail GET 0.17 s after the sender's thumbnail PUT) | not run | skipped (owner) | Sender start, thumbnail PUT and single commit/version; receiver thumbnail GET within 2 s of the PUT and receiver content GET immediately after commit, without a manual-download interval |
| Q3 | Tap an incoming file: it says it opens when the upload finishes, then downloads and opens after commit | skipped (owner) | ✅ owner 2026-12-05 on `0.4.0-beta.3` | not run | skipped (owner) | No receiver content GET while the upload is open; after the same upload commits, a receiver content request for that node/hash, with no extra file version or receiver `file.committed` audit |
| Q4 | Turn the sender's network off mid-upload: after 2 minutes the receiver says Waiting; restoring the network resumes and completes | skipped (owner) | ✅ owner 2026-12-05 on `0.4.0-beta.3` | not run | skipped (owner) | A ≥120 s gap in piece/progress activity; resume on the same upload/intent with already accepted pieces not restarted; one final `file.committed`, one version and no duplicate upload |
| Q5 | Delete the file on the sender mid-upload: it disappears from the receiver | skipped (owner) | ✅ owner 2026-12-05 on `0.4.0-beta.3` | not run | skipped (owner) | Sender tree deletion/cancel, followed by `node.removed` or an incoming-disappearance `node.upsert`; no committed version or receiver content GET for the abandoned hash; any unreferenced thumbnail is swept |
| Q6 | Re-add a file whose bytes the server already holds: its preview appears at once, without the earlier thumbnail-404 race | skipped (owner) | ✅ owner 2026-12-05 on `0.4.0-beta.3` | not run | skipped (owner) | Start resolves from held bytes with no piece PUTs; thumbnail PUT and receiver GET succeed with no intervening 404, and the receiver GET occurs within 2 s of the PUT; only the expected committed version/event is present |

## 9. Whole-vault sharing (milestone 3A)

**S4–S7 are historical.** [ADR-020](decisions.md#adr-020) supersedes their rescue and recipient trash expectations.
Use §14 for viewer reversion, permanent removal and upload-first Leave.

Run the deployment checks after the owner-approved schema-7 rollout and before beta `0.5.0-beta.1`; run the device
rows only after that beta is published. The gateway is unchanged because every sharing request fits the ordinary
64 KB handle. The device check uses the owner and one active second test account across Android and iPad; record
which account is on each device and the Obsidian, plugin and OS versions. Per the owner's standing ruling, Windows
and iPhone are explicitly skipped. Record only ids, counts, sizes, statuses, timing bounds, feed sequence numbers
and audit actions—never email addresses, names, paths, content, credentials or passes. The device rows remain unrun until
device evidence is added.

Before giving the beta to the owner, the controller records these checks through the public path. Take the backup
before changing image tags. Capture the pre-roll schema, kick and default-listing evidence before starting the new
images, and compare it with the post-roll state.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Back up and roll both images from the same commit | A SQLite-consistent backup of `akashic.db` and `blobs/` from one point has integrity `ok`; stack configuration is backed up; both image tags match; startup reports database schema version 7; both services are healthy; gateway configuration is unchanged | ✅ 2026-12-07: services stopped, SQLite backup-API copy integrity `ok` (schema 6; 110 blob files identical to the 110 `blobs` rows); archived `/srv/dev/archives/akashic-records-pre-m3a-20261207` with `blobs/`, `tokens.json`, `.env`, `compose.yaml` and `config/`; both tags `cc584f18f4cd` (main, CI green); startup logged `database schema version 7`; both services healthy (~20 s down); gateway Caddyfile unchanged since 2026-12-04 |
| Migration 0007 sharing counts | Schema changes from 6 to 7; `PRAGMA integrity_check` is `ok` and `PRAGMA foreign_key_check` is empty; before the first invitation, `vault_shares` has 0 rows in every status; its active-user and waiting-email partial unique indexes exist | ✅ 2026-12-07: schema 6 → 7; integrity `ok`, 0 foreign-key violations; `vault_shares` 0 rows; `vault_shares_active_user` and `vault_shares_waiting_email` present; every other table's row count equals the pre-roll backup's |
| Migration 0007 carries `kick_outbox` | Pre/post total and pending/done counts by kind match at the migration boundary; every pre-roll id retains its kind and target; the maximum id and AUTOINCREMENT high-water mark do not fall; any later attempts or `done_at` changes are explained by ordinary delivery, not row loss | ✅ 2026-12-07: pre and post both 4 rows (node/done 3, session/done 1), max id 4, `sqlite_sequence` 4; the (id, kind, target) rows are identical (private comparison kept with the backup) |
| Default vault listing remains opt-in | For the owner and second account, authenticated `GET /v2/vaults` returns the same ordered owned-vault ids recorded before the roll. After S2, that default remains owned-only; `GET /v2/vaults?include=shared` adds the active shared vault | ◐ 2026-12-07: state evidence only — every account's owned-vault ids, in the listing's order (name, id), are identical pre/post roll (3 accounts: 1, 0, 0 vaults); no owner session was available for the authenticated request, so the API-level comparison moves to S2 (the e2e covers it at this commit) |
| New routes require a session | Without authorization, all nine people, invitation, role, removal and leave routes listed in the runbook return 401 `auth_missing` with `WWW-Authenticate: Bearer`; no request returns a gateway error or reaches id/body validation | ✅ 2026-12-07, public path: all nine routes (zero ids, no body) → 401 `auth_missing`, `WWW-Authenticate: Bearer`; `GET /v2/vaults` with and without `include=shared` → the same |

For S1–S7, keep one server-evidence worksheet keyed only by vault, share, user, session and request ids. Record the
audit rows, sanitized access-log statuses and relevant feed sequence before/after each step. A local-only rescue is
proved by the device result plus the absence of a corresponding server node, version, upload, audit or feed event.

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| S1 | The owner invites the second account's primary email and an unknown email as the same role → both responses are byte-identical 202 `{}` | skipped (owner) | not run | not run | skipped (owner) | Two invitation POST access-log entries with 202 and equal response size; two `share.invited` audits with the same vault/role and no email; one actionable waiting share for the second account and one unknown-email waiting share; feed sequence unchanged |
| S2 | The second account accepts on one device and opens the share in an Obsidian vault containing only `.obsidian/` → the shared files arrive and the binding names the owner and role | skipped (owner) | not run | not run | skipped (owner) | 200 accept request and one `share.accepted` audit; one active share row; the shared vault is absent from default `GET /v2/vaults` and present with `include=shared`; tree/feed requests from the second account's session and the initial feed sequence |
| S3 | As editor, the second account and owner edit live both ways with verified named cursors, then the second account uploads a file → edits converge and the new bytes count against the owner's storage, not the second account's | skipped (owner) | not run | not run | skipped (owner) | Shared document connections for both user ids and stored converged state; the upload's piece/commit requests, one file version, one `file.committed` audit and its `node.upsert` feed sequence; owner storage increases by the distinct committed bytes while the second account's owned-storage use does not |
| S4 | The owner downgrades the second account while that account is typing → every shared feed/document connection closes within 5 s, the editor becomes read-only, accepted text remains authoritative, and the late text is in `Unsynced changes/` | skipped (owner) | not run | not run | skipped (owner) | One `share.role_changed` audit (`editor` → `viewer`) and its `user_vault` kick row/delivery timing; close/access-log timing for every shared connection; the next pass is read-only; document state and feed sequence contain no event for the rejected late text |
| S5 | The viewer changes a file outside Obsidian and creates a note → both changes are rescued under `Unsynced changes/`, synced originals are restored, and nothing reaches the owner | skipped (owner) | not run | not run | skipped (owner) | Pre/post tree-node, document-version, file-version, upload and audit counts for the attempted changes are identical; no request names a rescue node; the vault feed sequence is unchanged and the owner receives no node/content event |
| S6 | The owner removes the second account → every shared connection closes within 5 s, the second account is told once, synced files move to Obsidian's trash, rescue copies remain, and the binding disappears | skipped (owner) | not run | not run | skipped (owner) | One `share.removed` audit and its `user_vault` kick row/delivery timing; close/access-log timing for every shared connection; the share status is `removed`; both default and shared-inclusive listings omit the vault for the second account; record the unchanged final feed sequence |
| S7 | The owner re-invites the second account, the second account accepts, then leaves → the left-worded notice appears once, synced files move to trash, rescue copies remain, and the binding disappears | skipped (owner) | not run | not run | skipped (owner) | New `share.invited`, `share.accepted` and `share.left` audits and the leave's `user_vault` kick/delivery timing; the new share row progresses `waiting` → `active` → `left`; the second account's listings omit the vault after leave; record access-log statuses and the unchanged final feed sequence |

Device check 2026-12-07 on beta `0.5.0-beta.1` (owner on iPad, second account on Android): owner reported the rows pass;
server evidence recorded for S1 (invitation + withdraw), S2 (accept), S4 (`role_changed`, `user_vault` kick delivered in
7 ms) and S6 (removal, kick delivered in 6 ms). The owner found three defects, fixed in beta `0.5.0-beta.2` (3A.1:
invite email field width on iPad, one notice per access change, Start after removal + rejoin); the owner's re-check on
beta `0.5.0-beta.2` PASSED 2026-12-07. **S3 (grantee upload) and S7 (Leave) WAIVED by the owner 2026-12-07**: sharing is
reworked by milestone 3R (Akashic folders), whose own device check covers them.

## 10. Akashic folders (milestone 3R-1)

**R7 is historical.** [ADR-020](decisions.md#adr-020) supersedes rescue with owner Obsidian trash including
unsent edits. The 30-day server restore remains. R6 and §14 use the beta.4 Stop decision for all roots.

Run the deployment checks only after the owner approves the schema-8 rollout and before publishing BRAT beta
`0.6.0-beta.1`; run R1–R10 only after that beta is published. Build and roll `knowledge-api` and `akashic-sync` from
the same reviewed commit. The prepared gateway conclusion is **no change**: the checked-in Caddyfile already sends
`/v2/*`, including the `/v2/feed/ws` WebSocket upgrade, to `knowledge-api:8080`; the separate `/sync` matcher remains
for document sockets. Live validation ran on 2026-12-09 (results below).

The device check uses Android and iPad. Per the owner's standing ruling, Windows and iPhone are explicitly skipped;
desktop-only status-bar and default-mode checks therefore retain their automated/controller-lab evidence rather than
a new Windows run. Record the Obsidian, plugin and OS versions and which device holds each test role, but in this
matrix and server worksheet record only ids, counts, sizes, statuses, timing bounds, feed sequence numbers and audit
actions—never emails, names, paths, content, credentials or passes. Keep screenshots containing names or content out
of the evidence worksheet. Every row remains unrun until device and server evidence are added.

Before changing image tags, stop both services, take the SQLite backup-API copy into the persistent `/data` bind,
and create `/srv/dev/archives/akashic-records-pre-3r1-<date>` as specified in the deployment runbook. Capture the
pre-roll schema/table/kick counts from that copy. Apply migration 0008 in the network-disabled one-off container and
capture the post-migration evidence while API and relay remain stopped; start the services only after the exact
preservation proof passes.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Back up and roll both images from the same commit | With both services stopped, the SQLite backup-API copy in `/data` has integrity `ok`; the archive contains `akashic.db`, `blobs/`, `tokens.json`, `.env`, `compose.yaml` and `config/`; both new image tags equal the reviewed commit; the one-off migration reports database schema version 8 and the stopped-stack proof passes before both services start and become healthy | ✅ 2026-12-09: services stopped, backup-API copy integrity `ok`; archived `/srv/dev/archives/akashic-records-pre-3r1-20261209` (`akashic.db`, `blobs/`, `tokens.json`, `.env`, `compose.yaml`, `config/`); both tags `cb5fceda7dc6` (main, CI green); `tokens check-config` valid; startup logged `database schema version 8`; both services healthy (~4 min down); image secret scan: only pip's public `cacert.pem` (same as the 3A image) |
| Migration 0008 counts every table | Schema changes 7 → 8; `PRAGMA integrity_check` is `ok` and `PRAGMA foreign_key_check` is empty; every pre-existing table count matches its backup count except the one new `schema_version` row; `placements`, `account_feed_state` and `account_feed_events` start at 0; every migrated `vaults` row is `kind='folder'`, has null root-trash fields and `min_client_revision=0` | ✅ 2026-12-09 (stopped stack): schema 7 → 8; integrity `ok`; 0 foreign-key violations; 0 pre-existing-table count mismatches (e.g. 1 vault, 95 nodes, 113 blobs, 3 users unchanged); 1 migrated root `kind='folder'`, `min_client_revision=0`, not trashed; `placements`, `account_feed_state`, `account_feed_events` 0 rows |
| Migration 0008 rewrites `kick_outbox` without loss | Pre/post total, maximum id and AUTOINCREMENT high-water mark match; every pre-roll row keeps its id, target, attempts and delivery fields; only `user_vault` becomes `user_root`, and every other kind is unchanged | ✅ 2026-12-09: 7 rows before and after; max id 7 → 7; `sqlite_sequence` 7 → 7; 0 rewrite mismatches; kinds node 3, session 2, `user_vault` 2 → `user_root` 2 |
| Revision 6 and old-client behavior | `/v2/capabilities` advertises revision 6; revision 6 succeeds on tree, ops, feed, uploads, passes and subscription; a missing header is revision 5; revision 5 gets 426 `update_required` on a file root and old `GET /v2/vaults` omits it, while an untouched migrated folder root still lists and synchronizes | ◐ 2026-12-09: no owner session available to the controller; covered at this commit by the live e2e (`roots.test.ts`: revision-5 legacy per-vault socket + HTTP on an untouched folder root, 426 `update_required` on a file root; 53/53 green) — real 0.5 client in device row R10 |
| New HTTP routes require a session | Without authorization, all six `/v2/roots...` and four placement/account-feed routes listed in the runbook return 401 `auth_missing` with `WWW-Authenticate: Bearer` before id/body validation; none returns a gateway error | ✅ 2026-12-09, public path: all ten routes (zero ids, no body) → 401 `auth_missing`, `WWW-Authenticate: Bearer`; `/healthz` 200 |
| Multiplexed feed admission and concealment | An unauthenticated `/v2/feed/ws` client gains no subscription; an authenticated revision-6 client negotiates `akashic.feed.v2`, receives account/root high-water marks, is limited to 512 roots, and malformed input closes with 4400; `denied` is byte-identical for unknown, trashed and forbidden root ids | ◐ 2026-12-09, public path: unauthenticated `/v2/feed/ws` (protocols `akashic.feed.v2`, `akashic.client-revision.6`, no bearer) upgrades, receives 0 frames and is closed 4401 after 86 ms (a subscribe frame was sent); the authenticated part (high-water marks, 512 cap, denied frames, 4400) is covered by backend `test_feed_mux.py` and the live e2e at this commit |
| Gateway configuration remains unchanged | The live Caddyfile still has `/v2/*` in the API matcher and `/sync` in the relay matcher; root/account HTTP probes and `/v2/feed/ws` reach `knowledge-api`, the mux socket upgrades through `reverse_proxy`, existing document `/sync` still upgrades to `akashic-sync`, and no Caddyfile edit or reload is needed | ✅ 2026-12-09: `/srv/infra/gateway/Caddyfile` unchanged since 2026-12-04, `caddy validate` valid, not reloaded; `@akashic_api` = `/healthz /v1/* /v2/*`, `@akashic_sync` = `/sync /sync/*`; the HTTP/1.1 mux upgrade returns 101 with `X-Application: akashic-records` |

Use one server-evidence worksheet keyed only by root, node, user, session, request, upload and audit ids. For R1,
take server observation counts and the sanitized access-log baseline before upgrading either device. Local-only
behavior is proved by device state plus the absence of a corresponding server node, upload, version, audit or feed
event. “One notice” is a device observation; server evidence records only the single causal access change.

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| R1 | Upgrade the owner's existing `0.5.0-beta.2` binding at `''` while it has queued operations, an open upload, placeholders and an unacknowledged note update → 0.6 migrates it to exactly one root at the vault top, resumes the same cursor/journals and catches up; apart from that catch-up there are zero uploads, downloads, creates or deletes and the existing bytes are neither re-uploaded nor re-downloaded | skipped (owner) | not run | not run | skipped (owner) | Pre/post root/node/version/open-upload counts and root/feed cursor; sanitized access-log counts for upload start/piece/commit, content range, tree ops and feed catch-up; all transfer/mutation deltas except the pre-existing work are 0 |
| R2 | Make a nested local folder Akashic on device A → device B places the same root at the account path and both sync; editing, renaming or deleting a local sibling, anything inside a Make local item, the config directory or the top-level `Shared with me` folder never reaches either root. Dragging an item out of a root or between roots moves it back with exactly one notice. Compare **Add your Akashic folders**, the signed-in panel, mobile explorer and note header with the approved mockups; mobile correctly has no status bar, while desktop panel/status-bar fidelity remains the standing skipped/lab check | skipped (owner) | not run | not run | skipped (owner) | One `root.created` audit, one placement row per account user as applicable, expected `root.added`/`placement.changed` account sequences and root node/feed counts; all counts and sequences remain unchanged for each local-only or moved-back operation |
| R3 | Add two legacy roots whose account placement is `''` to one device, then move a root top on A and rename an owned root in place → the first root stays at the vault top, the second lands at its keep-both name without overwrite, the placement move reaches B, and the rename changes the root; a root already at `''` stays there on `placement.changed` | skipped (owner) | not run | not run | skipped (owner) | Two distinct root ids remain with unchanged node/version counts; placement-change sequence numbers are per user; one `root.renamed` audit for the rename; no node move/create/delete or transfer request for a placement-only move |
| R4 | On Android and iPad a new root defaults to **Notes downloaded, files on open**: note text arrives but other files remain placeholders until opened or embedded. Switching a folder to **Available offline** downloads its files; inheritance follows folder node ids. While a 50 MiB file transfers, simultaneous note edits converge both ways. The desktop default is **Available offline** (Windows skipped by standing ruling) | skipped (owner) | not run | not run | skipped (owner) | One upload intent/version and expected piece/commit counts for the 50 MiB file; receiver content-range requests occur only on demand or after Available offline; note/root feed sequences converge during transfer; no extra version, upload or audit action |
| R5 | Choose **Make local** on an item inside root A and confirm `Make ‘{name}’ local? It leaves your other devices and everyone it's shared with.` → this device materializes and keeps that excluded item subtree, the server and device B remove only that subtree, root A stays held and syncing, later edits/renames/deletes inside the local copy remain local, and another root is unaffected | skipped (owner) | not run | not run | skipped (owner) | One root-A item-subtree delete with the expected root feed delta and retained trash/history; no root trash, account sequence or kick. After completion, no tree op, upload, version, audit or feed delta for the excluded local copy or the unaffected root; an ordinary root-A edit still produces its expected event/version |
| R6 | Choose **Stop syncing** on A. A retires the root and its mounted children while keeping every file, folder and placeholder in place. B keeps syncing and A’s other roots continue normally. | skipped (owner) | not run | not run | skipped (owner) | Stop makes no root, share or audit changes. B’s later change produces exactly one expected root event/version. A makes no later requests for the stopped root while its other roots continue normally. |
| R7 | With unsynced edits on the other device, the owner deletes the root top → the root enters owner trash, the other device rescues edits before removing synced files, and owner restore within 30 days re-adds and downloads the root without losing the rescue | skipped (owner) | not run | not run | skipped (owner) | One `root.trashed` and one `root.restored` audit; `purge_after` is 30 days after `deleted_at`; one `root.removed` then `root.added` account sequence per visible user; `user_root` kick delivery timing; no server node/version/upload/feed event for rescued edits |
| R8 | A grantee deletes a shared root top → the confirmation offers **Leave** / **Move back**. First choose Move back and verify re-download without leaving; repeat and choose Leave, which removes only that grantee. For a downgrade, removal and leave, the affected device shows exactly one access-change notice, not one per file | skipped (owner) | not run | not run | skipped (owner) | Move back has content-range counts only and no share audit; leave has one `share.left` audit plus one `user_root` kick/delivery bound and one account `root.removed`; role change/removal each has one causal audit/kick, with unchanged root feed sequence for rejected local work |
| R9 | Hold three roots on each device → each device uses exactly one `/v2/feed/ws` socket and three subscriptions; edits in every root arrive both ways. After access loss, subscribing returns the same `denied` bytes as unknown and trashed ids, `revoked` retires a lone-root socket regardless of unsubscribe ordering but keeps a multi-root socket, and a user's account sequence has no gaps from another user's changes | skipped (owner) | not run | not run | skipped (owner) | One mux upgrade per device with revision-6 subprotocol, three subscribe root ids per socket, expected per-root and account sequence numbers, byte sizes/status for the three denied cases, one `user_root` kick and close timing; no account-sequence gap or event from another user's private change |
| R10 | Keep one device on beta `0.5.0-beta.2` and update the other to `0.6.0-beta.1` → both devices continue syncing an untouched folder root in both directions. Opening a file root on the old device shows `Update Akashic Records to open ‘{name}’.` and refuses it with `update_required`. Move only the folder root's placement on the new device: the old device keeps syncing that compatible root at its local placement because a placement-only move does not raise the root revision | skipped (owner) | not run | not run | skipped (owner) | Sanitized access-log statuses: revision-5 folder-root tree/ops/feed requests still succeed before and after the placement-only move, the file-root requests return 426 `update_required`, and revision-6 requests succeed; record the placement account event without a root revision change, `X-Akashic-Client-Revision` absent/5 versus 6 and the old `akashic.feed.v1` versus new mux subprotocol, plus unchanged version counts outside expected edits |

**Owner result (2026-12-09):** the owner reported "the tests pass" on Android and iPad and sent UX feedback (now §11).
Server evidence collected by the controller at 09:37Z (prod `cb5fceda7dc6`; ids only): the first 0.6 client appeared at
08:12:46Z (`GET /v2/account/feed` ×30, `/v2/feed/ws` upgrades), with **no** `POST /v2/roots`, no placement writes, no
uploads, and no root trash/restore or share routes after the roll; tree ops ×15 and content range reads ×12
(08:13–08:36Z); audit `node.trashed` ×3 (08:25–08:36Z) followed by `node.restored` ×2 from the trash modal
(08:36:48–57Z); an old 0.5 client kept its per-vault feed sockets until 08:15:45Z. The database held one folder root,
no placements and no account-feed events. Reading: **R1** (migration: catch-up only, no re-upload) and **R5** (Make
local) are evidenced. **R10** is partly evidenced (0.5 and 0.6 overlapped). **R2, R3, R4, R6, R7, R8 and R9 left no
server trace** and are recorded as not exercised. In a migrated vault the whole vault is one root at the top, so the
menu cannot offer "Make it an Akashic folder" anywhere inside it; new separate roots inside that vault need 3R-2's
splitting. The two restores right after Make local are consistent with the owner's finding F1 (no menu way back).

## 11. 3R-1 fixes (plugin beta 0.6.0-beta.2)

Plugin-only: no server, schema or gateway change (prod stays `cb5fceda7dc6`, schema 8). Design
`docs/superpowers/specs/2026-12-09-3r1-fixes-design.md`; approved mockups in
`docs/superpowers/specs/2026-12-09-3r1-fixes-mockups/`.

**Controller lab (2026-12-09):** this was real Obsidian 1.15.1, headless (`/srv/dev/archives/akashic-obsidian-lab/`,
`lab-signed-in.sh`). The plugin was signed in with an email code to a throwaway API and sync-server pair built like
`scripts/e2e.sh`. The setup was an Akashic folder holding PNG, JPEG, MP4 and PDF files, a sub-folder made local, an
accepted editor, a declined invitation and a pending one. Each run took screenshots at desktop width and with
`app.emulateMobile(true)` at 390 px, first on the released `0.6.0-beta.1` (control) and then on the branch:

| Fix | Control 0.6.0-beta.1 | Branch (fix-wave build `387f55c`) |
|---|---|---|
| F1 menu on a made-local folder | no Akashic entry | `Make it an Akashic folder` |
| F2 phone note actions | floating group at 792–844 px of an 844 px screen (behind the navigation bar) | `Synced…` and `Share` view actions in the top bar (y≈59 px) beside reading view and More options |
| F3/F5/F6 panel | flat list; plain `Share…`; account name truncated; device under the name pushed right | collapsible sections, collapsed ones docked at the bottom; accent full-width `Share`; icon account bar; name and device left-aligned (same x) |
| F4 person menu | none | `Viewer`, `Editor ✓`, `Manager`, `Remove access` |
| F7 extension tags | tag right edges 255–291 px | every tag and badge in one column (272 px desktop, 256 px phone), local rows included |
| F8 Share dialog | Obsidian `Setting` rows | Google Docs-style rows, owner first with `(you)`, `Pending`, `Declined · 1` collapsed, `Done` |

Lab driver note: on desktop, clicking Obsidian's "Trust author" dialog stops later modals from opening in the lab, which
looked like a Make-local regression until the control build failed the same way. The driver now removes that dialog.

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| F1 | Make a folder inside an Akashic folder local, then right-click it → `Make it an Akashic folder` (a file says `…file`) → it syncs again into the **same** folder and reaches the other device; a made-local item shows a muted `local` badge. While a Make-local delete is still unsent (offline), the entry refuses with one notice and nothing changes | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | No `POST /v2/roots`; tree ops creating the item's nodes in the existing root id; no deletes or overwrites of other nodes |
| F2 | On the phone, the note's sync state and Share sit at the top of the note (title bar), never at the bottom | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | — (device observation) |
| F3 | Transfers, Invitations and People collapse; collapsed ones stack at the bottom (above Storage and the account bar), open ones at the top; the choice survives a restart on that device | skipped (owner) | works; finding → G2 (0.6.0-beta.3) | works; finding → G2 (0.6.0-beta.3) | skipped (owner) | — |
| F4 | Tap a person in the panel's People (as owner/manager) → role menu + Remove access; a change applies once and the list reloads | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | One `share.role_changed` or `share.removed` audit per change; `user_root` kick delivered |
| F5 | The panel's Share button is an accent button | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | — |
| F6 | On iPad the device name sits left-aligned under the account name, and the account bar is at the bottom of the panel | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | — |
| F7 | PNG/JPEG/MP4 tags in the file list line up in one column | skipped (owner) | pass (owner, 2026-12-09) | pass (owner, 2026-12-09) | skipped (owner) | — |
| F8 | Share dialog in the compact layout; declined invitations collapsed under `Declined · N` | skipped (owner) | works; finding → G1 (0.6.0-beta.3) | works; finding → G1 (0.6.0-beta.3) | skipped (owner) | Invite / withdraw audits as before |

**Owner device check (2026-12-09, Android + iPad):** F1, F2 and F4–F7 signed off as passed. F3 and F8 worked as
designed but gave two findings, fixed in plugin beta `0.6.0-beta.3` (§12): the Share dialog left an empty strip on its
right (G1), and the owner wants sections to keep their place and grow into the free space instead of docking (G2). The
owner also asked for the Share title to name the clicked file or folder; ruled for 3R-2, because in 3R-1 Share grants
the whole Akashic folder.

## 12. Panel panes and Share frame (plugin beta 0.6.0-beta.3)

Plugin-only: no server, schema or gateway change (prod stays `cb5fceda7dc6`, schema 8). Design
`docs/superpowers/specs/2026-12-09-panel-sections-design.md`, plan `docs/superpowers/plans/2026-12-09-panel-sections.md`.

**Controller lab (2026-12-09):** real Obsidian 1.15.1, headless, signed in (`lab-signed-in.sh` with
`DRIVER=drive-panes.mjs`; same setup as §11), at desktop width and with `app.emulateMobile(true)` at 390 px. The
control is the released `0.6.0-beta.2`; the branch build is `cb7fce7` (after the final-review fixes).

| Check | Control 0.6.0-beta.2 | Branch `cb7fce7` |
|---|---|---|
| G1 Share frame: gap left of the email box vs right of Invite | desktop 17 px vs **63 px** (frame 560 px); phone 16 / 16 | desktop **17 / 17** (frame 514 px); phone 16 / 16 (unchanged) |
| G2 order | open sections on top, collapsed ones docked at the bottom | always Transfers, Invitations, People; with one open, headers above it stay on top and later ones sit at the bottom; nothing open → all at the top |
| G2 animation | none | Transfers expanding from People-only: 32 → **229** px at ~100 ms → 257 px settled (desktop); 44 → 172 → 193 (phone); `transition-duration` 0.2 s, **0 s** under reduced motion |
| G2 drag (real mouse input on a handle, 80 px) | — | weights stored per device (`{transfers: 0.69, people: 1.31}` desktop) |
| G2 during uploads (20 × 4 MB) | — | a held drag survived **340** Transfers refreshes with 8 uploads running and still resized; a scrolled Transfers list stayed at 40 px through 222 refreshes |
| G2 keyboard | — | Tab from a collapsed header never enters its body (`inert`) |
| G2 short panel, all open | — | desktop 1280 × 480: all three headers visible, Storage and account pinned. Phone 390 × 480 leaves ~80 px for sections: each keeps its 44 px header, the list scrolls to the third, Storage and account pinned |

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| G1 | The Share dialog has even margins left and right (no empty strip on the right) | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | — |
| G2a | Transfers, Invitations and People stay in that order. Opening one grows it smoothly into the free space; headers after it slide to the bottom, headers before it stay at the top | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | — |
| G2b | With two or three open, they share the height equally; dragging the line between two open sections resizes them (touch on Android/iPad), and a second finger does not disturb the drag | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | — |
| G2c | Open sections and their sizes survive closing and reopening Obsidian on that device | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | — |
| G2d | While files transfer, the panel doesn't jump: a scrolled list stays put and a drag in progress continues | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | Upload/download activity in the sync and API logs during the check |
| G2e | Each open section scrolls on its own; Storage and the account bar stay at the bottom | skipped (owner) | pass (owner, 2026-12-10) | pass (owner, 2026-12-10) | skipped (owner) | — |

**Owner device check (2026-12-10, Android + iPad):** G1 and G2a–G2e all passed.

## 13. Sharing part of a folder (milestone 3R-2a)

**N8 and N10 are historical.** [ADR-020](decisions.md#adr-020) supersedes the cached-note rescue in N8 and
recipient trash in N10. Keep the surviving grant and remove the lost placement permanently. See §14.

Run the schema-9 checks only after the owner approves the roll and before publishing BRAT beta `0.7.0-beta.1`; run
N1–N10 only after that beta is published. Build and roll `knowledge-api` and `akashic-sync` from the same reviewed
commit, following the runbook's "Milestone 3R-2a schema-9 roll". The gateway conclusion is **no change**: the new
`/v2/roots/{id}/split` and `/v2/roots/{id}/companions` routes sit under the existing `/v2/*` matcher.

The device check uses Android and iPad only (owner ruling) and two active accounts: the owner and a second account.
Record the Obsidian, plugin and OS versions and which device holds each role, but record only ids, counts, sizes,
statuses, timing bounds, feed sequence numbers and audit actions — never emails, names, paths, content, credentials or
passes. Every row remains unrun until device and server evidence are added.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Back up and roll both images from the same commit | With both services stopped, the SQLite backup-API copy in `/data` has integrity `ok`; the archive holds `akashic.db`, `blobs/`, `tokens.json`, `.env`, `compose.yaml` and `config/`; both image tags equal the reviewed commit; the one-off migration reports schema version 9 and the stopped-stack proof passes before both services start and are healthy | ✅ 2026-12-11: services stopped 12:19:07Z, healthy 12:20:08Z (~1 min); backup-API copy `ok`; archive `/srv/dev/archives/akashic-records-pre-3r2a-20261211` (db, blobs, tokens.json, .env, compose.yaml, config, previous tags `cb5fceda7dc6`); both tags `241d65094eb8`; `check-config` valid; one-off migrate printed schema 9; proof exit 0 before start; both services healthy; startup log `database schema version 9`. Secret scan: only pip's certifi `cacert.pem` on knowledge-api, identical on `cb5fceda7dc6` (known false positive); sync image clean |
| Migration 0009 counts every table | Schema 8 → 9; `PRAGMA integrity_check` is `ok` and `PRAGMA foreign_key_check` is empty; every pre-existing table count matches its backup count except the one new `schema_version` row; `split_intents` and `companions` start at 0 | ✅ 2026-12-11 (`migration-0009.txt`): integrity `ok`, 0 foreign-key violations, schema 9, 0 pre-existing table count mismatches; `split_intents` 0, `companions` 0 |
| Migration 0009 preserves the feed | `feed_events` is rebuilt for the new `root.mounted` kind: row count, every `(vault_id, seq)` pair, `node_id`, `kind` and `at` are identical before and after; `account_feed_events` keeps every row with `nested = 0`; `vault_shares.group_id` is null on every row | ✅ 2026-12-11: 300 feed rows; 0 rows only in old / only in new; `sqlite_sequence` identical; 0 nested account feed events; 0 grouped shares |
| Existing roots keep their floor | Every pre-existing `vaults` row has `parent_root_id`, `mount_node_id` and `trash_batch` null and the same `min_client_revision` as before; every `nodes.mount_root_id` is null | ✅ 2026-12-11: 1 root; 0 floor rows differing; 0 roots with nesting columns; 0 nodes with `mount_root_id` |
| Revision 7 and old-client behavior | `/v2/capabilities` advertises revision 7; revision 7 succeeds on tree, ops, feed, uploads, passes and subscription; revision 6 still succeeds on every unsplit root; the two new routes return 401 `auth_missing` with `WWW-Authenticate: Bearer` without a session | ◐ 2026-12-11: the running image's `API_REVISION` is 7; both new routes (zero id, no body) answer 401 `auth_missing` + `WWW-Authenticate: Bearer` on the public API path; `/v2/capabilities` needs a session — no owner session available to the controller, so revision-7/6 behavior is covered at this commit by the live e2e (`nesting.test.ts` 9/9, `roots.test.ts` green); real 0.6 client in device row N9 |
| Gateway configuration remains unchanged | The live Caddyfile still has `/v2/*` in the API matcher; the new routes reach `knowledge-api`; no Caddyfile edit or reload is needed | ✅ 2026-12-11: live Caddyfile still has `/v2/*` in `@akashic_api`; the new routes reached `knowledge-api` (its JSON error envelope with request ids); no edit or reload |

Use one server-evidence worksheet keyed only by root, node, user, session, request, upload and audit ids. Before the
first row, take server observation counts and the sanitized access-log baseline, and record each existing root's
`min_client_revision`. Local-only behavior is proved by device state plus the absence of a corresponding server node,
upload, version, audit or feed event.

| Row | Check → expected | Windows | Android | iPad | iPhone | Server-side evidence to collect |
|---|---|---|---|---|---|---|
| N1 | The owner shares a sub-folder from the iPad with the second account on Android (Share on the folder, invite, accept on Android) → the folder becomes a nested root, still in place in the owner's explorer; the second account sees only that folder under `Shared with me` and cannot see its parent or siblings; the Share title names the clicked item | skipped (owner) | not run | not run | skipped (owner) | One `root.split` audit and one new root id with `parent` set and `min_client_revision` 7 (parent also raised to 7); one `root.mounted` feed event on the parent; one `share.invited` audit and one `share.accepted` audit; the second account's `RootInfo` shows `parent` null; no `node.removed` event for the subtree |
| N2 | The owner's other device, already holding the folder, hands it over with no downloads; renaming an attachment is not treated as an edit and nothing is re-uploaded | skipped (owner) | not run | not run | skipped (owner) | Transfer counts around the split: content-range reads, upload start/piece/commit and tree-op counts for the subtree all 0 beyond catch-up; no new version for any moved node; the same node ids exist in the nested root |
| N3 | Live edits to a note in the shared folder converge between the two accounts in both directions, including an edit typed on the owner's second device at the moment of the split — and text typed in the second before it, before Obsidian saves (Y3, fixed in 0.7.0-beta.2) | skipped (owner) | not run | not run | skipped (owner) | Relay connections re-tagged to the nested root within the 300 s renewal bound; per-root feed sequences converge; version counts match the number of committed saves; no duplicated text |
| N4 | Share a note with two images — one bare-name embed and one path-style embed — → the row reads `Also share 2 images it uses` (or `files` when not all are images); inviting sends the note and both files as one group, and the second account sees one invitation and accepts once, landing in `Shared with me/{owner} · {note}/`. Record whether the path-style embed resolves; a note held before its images were shared later is not moved into the group folder (bare-name embeds still resolve); adding an image later shows `Also share 1 new file it uses`, and inviting while that row shows sends every embed | skipped (owner) | not run | not run | skipped (owner) | One `group_id` shared by the lead and companion invitations; one split per embed and one `companions` row each; one accept answers the whole group; the later embed's grant exists only for people active at that time |
| N5 | Invitations appear in the explorer under `Shared with me` as `{owner} · {name}` with Accept and Decline, and the folder shows an `{n} new` badge; invitation rows show only while `Shared with me` is expanded; on a phone under 600 px the card reads `{owner} shared “{name}” with you`. Decline removes the row and nothing lands on disk | skipped (owner) | not run | not run | skipped (owner) | One `share.accepted` or `share.declined` audit per action; no download before Accept; the decline leaves no grant row active |
| N6 | The Akashic panel's People and Share follow the open file: opening a note inside the shared folder shows that nested root's people, with inherited rows carrying a lock icon labelled `Access from a folder above` and no extra visible text | skipped (owner) | not run | not run | skipped (owner) | `GET` people/shares requests carry the nested root id after the file switch; inherited rows carry `inherited: true` and no ancestor name |
| N7 | The owner raises or lowers the second account's role on the outer folder → the nested share follows; the second account's device changes as soon as the kick arrives, and lowering below an inherited role or removing an inherited person from the nested dialog is refused (`role_inherited`) | skipped (owner) | not run | not run | skipped (owner) | One role-change audit; one `user_root` kick for the outer root and one for each nested root; delivery time bound; 409 `role_inherited` for the refused attempts with no grant change |
| N8 | Delete rules: an editor deleting the shared sub-folder from inside the outer folder is refused with `‘{name}’ has its own sharing. Only its owner or a manager can delete it.` and the files reappear; the owner's delete is allowed and trashes the nested root with it, and restoring the folder brings both back. On access loss the second account's device rescues every cached note of the lost root, so it may get `Unsynced changes/` copies of notes it never edited, and a restored folder may come back as `… (2)` | skipped (owner) | not run | not run | skipped (owner) | `nested_root` op status for the refused delete and no node or version change; for the owner's delete, one `node.trashed` batch with the nested root's `trash_batch` equal to it and one `node.restored`; `purge_after` identical on both |
| N9 | Run before upgrading one device: a device still on `0.6.0-beta.3` holds the outer folder when the owner splits it → it shows the update notice, keeps every file, never lists the nested root and deletes nothing. Upgrading it afterwards resumes syncing. The feed-socket refusal for revision 6 is covered by backend unit tests only, so check the notice live | skipped (owner) | not run | not run | skipped (owner) | 426 `update_required` on the parent's tree, ops and subscription from the revision-6 client; no `X-Akashic-Client-Revision: 7` from that device; its listings omit the nested root; zero delete ops from it; unchanged node counts |
| N10 | The second account is removed from the outer folder but keeps a direct grant on the sub-folder → its nested files and unsynced edits survive, re-placed under `Shared with me`; the outer folder's other files go to trash. The device shows one access-change notice | skipped (owner) | not run | not run | skipped (owner) | One `share.removed` audit on the outer root and a `user_root` kick; the nested root's grant is untouched; the nested root's account feed shows `root.added` with `parent` null; no `node.removed` for nested nodes; the device uploads its unsynced edits to the nested root |

## 14. No-trace access loss

Follow the owner-approved schema-10 roll in [runbook §B](deployment-runbook.md#accounts-api-v2) and §D
before plugin distribution. Use disposable accounts. Record ids, versions, counts, statuses, timings, sequences
and audit actions only. Never record credentials, names, paths or content. Automated checks do not certify a
deployment or a device.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Paired roll | Approved same-SHA backend and sync server, stopped backup verified, both services healthy, private sockets 0660, authenticated flush succeeds, public API revision 7, unchanged ingress | ⏳ |
| Migration 0010 | Schema 9 → 10, integrity `ok`, zero foreign-key violations. Existing share values, feed rows, sequences, watermarks and revision floors unchanged. Coverage count and pairs match provable grouped memberships only | ⏳ |
| Leave with a loaded dirty nested note | Keep owner connected. Confirm the acknowledged edit is still unstored at dispatch. Immediately after 204 the backend holds the final text without reopening. Record only equality and timing | ⏳ |
| Sync socket unavailable on isolated pair | Leave a root with notes. Expect 503 `sync_unavailable`, unchanged membership including companion rows, no Leave audits, feed changes or kicks. Restore socket and retry | ⏳ |
| Same-group companion removal and Leave | Repeat with fresh grants for each action. Lead and unsupported companions disappear together, one `share.removed` or `share.left` audit per changed row, corresponding access events and kicks | ⏳ |
| Independent image coverage | Separately accepted image and image covered by a second note remain. End the second note and confirm only the latter disappears. A folder's inherited role ends with that folder | ⏳ |
| Kick deadline | With healthy delivery, every affected dedicated connection closes within 5 s of sending the downgrade or removal request. Unrelated sessions keep working | ⏳ |

### Device checks

Run on Android and iPad with the approved build. Record app, OS and plugin versions and which device held each
role. Use a clean placement so a prior personal delete cannot be mistaken for plugin-created trash.

| Check | Android | iPad |
|---|---|---|
| Viewer changes a note/file and creates a folder. Original content returns, new content disappears and no rescue folder appears. | ⏳ | ⏳ |
| Downgrade mid-edit restores the shared version and shows one view-only notice with the correct discarded-file count. Upgrade publishes none of the refused text. | ⏳ | ⏳ |
| Removal leaves nothing in the explorer or plugin-created Obsidian trash, including an empty placement or group folder. A received-only note adds no suffix. | ⏳ | ⏳ |
| Remove a person from a note with images. Its invitation companions disappear with one notice and an independently covered image remains. | ⏳ | ⏳ |
| Edit offline, revoke access, reconnect. The pending badge disappears with the placement before any rejected changes upload. | ⏳ | ⏳ |
| Leave waits through pending note and nested attachment uploads, then finishes automatically. The owner has the final content. | ⏳ | ⏳ |
| Leave anyway requires explicit consent for blocked work. Move back retains access and restores the top. Offline offers only Move back. | ⏳ | ⏳ |
| Stop syncing a shared or owned root offline. Files, folders, mounted contents and empty placeholders stay in place. They remain unsynced after restart and reconnect. Add to this vault starts sync again. | ⏳ | ⏳ |

Owner device check of 0.7.0-beta.4 (2026-12-24): reported working overall ("rest seem to work") apart from three
findings, F1–F3, fixed in 0.7.0-beta.5 (§15). Rows above were not recorded individually.

## 15. Device-check fixes (plugin beta 0.7.0-beta.5)

Design: [beta.5 device-check fixes](superpowers/specs/2026-12-24-beta5-device-check-fixes-design.md). Paired server
roll with no migration (schema stays 10, public API revision 7). Use disposable accounts and record ids, versions,
counts and timings only.

| Deployment check | Expected | Recorded result |
|---|---|---|
| Paired roll | Same-SHA backend and sync server, both healthy, schema 10 unchanged, public API revision 7, `GET people` carries `inherited_role` for owners and managers only | ✅ 2026-12-25: `1ac95a6b6571` pair (CI green), stopped 04:00:00Z → both healthy 04:00:15Z; backup integrity ok, schema 10, archive `/srv/dev/archives/akashic-records-pre-beta5-20261225`; startup log schema 10, `API_REVISION` 7; uid/gid 1000:1000, `/run/akashic` 0770, both sockets 0660; public healthz 200, people/leave/companions/roots routes 401 `auth_missing` + `Bearer` (same as pre-roll); served image carries `inherited_role` and the raise-file move (owner/manager-only exposure is covered by `test_people_reports_the_inherited_floor_of_a_raised_member`); rollback pair `353a2afac068` kept |

### Device checks

Run on Android and iPad. Record app, OS and plugin versions and which device held each role.

| Check | Android | iPad |
|---|---|---|
| F1. With Obsidian open on the owner's device, a recipient deletes (leaves) a shared file. The owner's **Shared with N people** badge drops without a restart. A recipient accepting a folder adds the badge to it, and to notes inside it that are their own shared items. | ✅ owner 2026-12-25 (0.7.0-beta.5) | ✅ owner 2026-12-25 (0.7.0-beta.5) |
| F2. Share a folder whose note embeds an image stored outside the folder. The dialog shows **Also share 1 image its notes use**, ticked. After acceptance the recipient sees the note with the image rendering. An image inside the folder is not listed. | ✅ owner 2026-12-25 (0.7.0-beta.5) | ✅ owner 2026-12-25 (0.7.0-beta.5) |
| F3. Share a folder as viewer, then raise the person to editor on a note inside it. Choosing **Viewer** on the note succeeds and leaves them a viewer. **Remove access** is not offered on the note, and the row shows the folder lock. Removing them from the folder ends their access to the note. | ✅ owner 2026-12-25 (0.7.0-beta.5) | ✅ owner 2026-12-25 (0.7.0-beta.5) |
