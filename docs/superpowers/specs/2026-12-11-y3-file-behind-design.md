# Y3 — the file can be behind the editor (design, 0.7.0-beta.2)

Status: approach chosen by the owner 2026-12-11 ("proceed with 2"). Plugin-only; the schema-9 server is unchanged.

## Why

After the 3R-2a roll, live CI failed `nesting.test.ts` "typing on B across the split lands in the nested root".
It reproduces with every e2e container at `--cpus 0.5` (HEAD 3/10, pre-session `c6bf35b` 2/10). Traces
(`.claude/spool/y3/t4.txt`, `t5.txt`) show text that was typed and already persisted on the server being
**deleted on every device**:

1. Typing lands between the editor's attach and its first bind ingest, so the bind snapshot holds unsaved text.
   `bindOnce` calls `engine.ingestDisk(nodeId, snapshot)`. `ingestDiskAfterStartup` treats the snapshot as disk
   text, merges it correctly, and records it as the disk baseline (and synced hash). The file itself still
   lacks the text until Obsidian autosaves (~2 s).
2. The split hands the note to the nested root, which imports that baseline. `finishOnce` aligns it, clearing
   the handover, and `performWriteBack`'s `processText` callback diffs the stale file against the baseline:
   "the disk deleted the text". The deletion is stored durably and sent through the relay.

The snapshot-as-disk ingest dates from M2A (`9a02e45`). It is harmless while the editor stays open, because
the plugin never touches an editor-owned file and Obsidian's save brings the file level. It becomes destructive
whenever the editor detaches before that save and something reconciles the stale file. 3R-2a's hand-over does
exactly that. `0.7.0-beta.1` (where this ships) was turned back into a draft; devices stay on `0.6.0-beta.3`.

## Goals

- A file that has not caught up with text the plugin already holds is never read as an edit: no deletion, on
  this device or through the relay.
- Obsidian's later save of that text is not inserted twice.
- The split hand-over (N3: typing on a device that holds the folder at the moment of the split) keeps every
  keystroke.

**Non-goals:** changing how genuine disk edits merge, server or contract changes, and the parked Z1b/Z2 edges.

**Anti-goals:** any fix that trades the deletion for a duplicate on save, and a per-path guard at one call site.

## Approaches

1. *The file is the only disk truth.* Keep the baseline equal to the real file, layer editor keystrokes on top,
   and make every disk read a three-way merge. Principled, but it rewrites every disk-read path and Task 7's
   merge tables.
2. ***Remember when the file is behind (chosen).*** Keep today's bookkeeping, record when the baseline runs
   ahead of the file, and route every disk read through one choke point that refuses to read the stale file as
   an edit.
3. *Force a save before detaching.* Ask Obsidian to save before a hand-over or detach. It depends on Obsidian,
   misses crashes and restarts, and only works as a complement.

Chosen: 2, the smallest structural change, aimed at the traced failure. Accepted trade-off (owner): if an
outside tool edits the file while keystrokes are still unsaved, those keystrokes can be lost. This is rare,
because Obsidian saves the open note anyway.

## Design

- **Shipped revision (final review, 2026-12-11):** the marker is a list, `fileBehind`: the hashes of the file's own
  text and of every older editor snapshot the baseline moved past, because Obsidian can autosave any of them. A read
  equal to the baseline clears it, through a transactional store clear. The original single-hash wording follows.
- **The marker.** The local note node gets an optional durable field, `fileBehindSha256`: the SHA-256 of what
  the file actually holds while the disk baseline / `syncedSha256` describe newer text. The DocManager state
  also keeps that file text in memory (`fileBehindText`), because the write-back check runs inside the
  synchronous `processText` callback, where no async hash can run. When a state loads with the marker set, read
  the file. If its hash matches, keep the text in memory. Otherwise the file has moved on: clear the marker and
  ingest normally.
- **Set it at one place.** Whenever the baseline advances from text that was *not* read from the file (the
  editor-snapshot ingest), read the real file inside the same document lifecycle (the Y1 rule). If the file
  differs from the ingested text, write the marker in the same store mutation that writes the new baseline.
  If they are equal, write no marker.
- **Consult it at one choke point.** Every consumer that turns file text into a document edit asks one question
  first: "is this the stale file?" (`text === fileBehindText`, or its hash equals the marker). If it is, there is
  no disk edit: no `applyDiskText`, no handover merge, no acknowledgement. The consumers are vault-event and
  deferred-replay ingests, the startup reconcile, the write-back `processText` callback, and `ingestHandover`'s
  disk text. A pending handover stays pending for the editor's own ingest.
- **Clear it.** (a) Write-back wrote the document to the file: the marker is cleared in the same mutation that
  sets `syncedSha256`. (b) A read of different text (Obsidian's save, an outside edit) is ingested as today
  against the ahead baseline, so a save of the same text inserts nothing new. The marker is cleared with that
  baseline update. (c) The node is removed.
- **Carry it.** The marker travels with the node through adoption export/import and the split hand-over, exactly
  like `diskBaseline`.
- **Unchanged:** `alignDiskBaseline` may still align equal texts (the marker survives it), the editor's
  handover-baseline ingest path, and viewer rescue.

## Proof

- Deterministic unit regressions, red first: the editor snapshot is ahead of the file, then a hand-over, then
  the nested write-back against the stale file → nothing deleted locally or at the relay, the file caught up,
  the marker cleared. Then Obsidian saves the full text → no duplicate. Also: each consumer given the stale file
  (vault event, startup reconcile, deferred modify), a restart with the marker set, and a genuine outside edit
  (marker cleared, merged as today).
- Mutation: removing the choke point check turns the regressions red.
- Live: the CPU-limited nesting loop (`.claude/spool/y3/nest-loop.sh`, `NEST_CPUS=0.5`) passes ≥30 runs with zero
  failures, plus `scripts/check.sh` green and CI green before `0.7.0-beta.2` is published.

## Left to the builder

The exact field and function names, where the choke point lives (DocManager helper vs adapter-level), how the
in-memory text is held across reloads, and whether a store-schema validator needs widening.
