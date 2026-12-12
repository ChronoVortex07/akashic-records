import { describe, expect, it, vi } from 'vitest';

import type { DocManager } from '../src/sync/docs';
import { NoteReplayQueue } from '../src/sync/noteReplay';
import type { LocalStore, TreeMutation } from '../src/sync/store';
import { FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';
import {
  hash, makeManager, makeStore, mixedLegacyNote, NOTE_ID as id, persistedText, putNote, serverWith, waitFor,
} from './syncDocsFixtures';

const path = 'Note.md';
const moved = 'Renamed.md';
const local = 'hello local';
const remote = 'remote hello';
const merged = 'remote hello local';

type Source = 'editor' | 'disk' | 'legacy' | 'incoming' | 'held' | 'deletion' | 'another edit';
interface Row {
  name: string;
  source: Source;
  prefix?: boolean;
  rename?: boolean;
  cachedDownload?: boolean;
  afterStartup?: boolean;
  raceDeletion?: boolean;
}
type Mode = 'retry' | 'restart';
type Fault = 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'initial receipt' | 'ingest baseline' | `F1 ${string}`;

// S5 and S6 each run against all three local sources. S7 holds the checkpoint
// across receipt of a remote update and resets the socket before releasing it.
const sources: Row[] = [
  { name: 'S1 open editor', source: 'editor' },
  { name: 'S2 closed disk edit', source: 'disk' },
  { name: 'S3 mixed legacy cache', source: 'legacy' },
];
const rows: Row[] = [
  ...sources,
  { name: 'S4 incoming placeholder', source: 'incoming' },
  { name: 'S4 placeholder created after startup', source: 'incoming', afterStartup: true },
  { name: 'S4 placeholder after a received append', source: 'incoming', cachedDownload: true },
  ...sources.map((row) => ({ ...row, name: 'S5 remote edit during ' + row.name, prefix: true })),
  ...sources.map((row) => ({ ...row, name: 'S6 rename during ' + row.name, rename: true })),
  { name: 'S7 reset with checkpoint held', source: 'held' },
  { name: 'S8 already-applied deletion', source: 'deletion' },
];

// Inapplicable cells, including the S5/S6 variants:
// S1/S8 × F2 — already live at the edit, so there is no pass request.
// S4/S8 × F3/F6 — received text and an effective no-op have no local relay acknowledgement.
// S7 × F6 — the reset is intrinsic to S7, exercised even on its control run.
function faults({ source }: Row): Fault[] {
  const result: Fault[] = ['F4', 'F5'];
  if (source !== 'editor' && source !== 'deletion') result.push('F2');
  if (source !== 'incoming' && source !== 'deletion') {
    result.push('F3');
    if (source !== 'held') result.push('F6');
  }
  return result;
}

async function setup(source: Source) {
  if (source === 'legacy' || source === 'held') {
    const f = await mixedLegacyNote();
    if (source === 'held') {
      await f.store.mutate({
        putNodes: [{ ...(await f.store.nodes())[0]!, syncedSha256: await hash(local),
          noteUploadsTracked: true, diskBaseline: f.diskState }],
        appendUpdates: [{ nodeId: id, update: f.diskState, uploadId: 'a'.repeat(32) }],
      });
    }
    return f;
  }
  const server = await serverWith([[id, 'hello']]);
  const vault = new MemoryVault({ [path]: source === 'incoming' ? '' : 'hello' });
  const store = await makeStore();
  await putNote(store, vault, id, path);
  const node = { ...(await store.nodes())[0]!, syncedSha256: await hash('hello') };
  if (source === 'incoming') {
    await store.mutate({ putNodes: [node], putPendingHooks: [{ nodeId: id, kind: 'noteChangedRemotely' }] });
  } else {
    const base = server.kapi.documents.get(id)!;
    await store.mutate({ putNodes: [{ ...node, diskBaseline: base, noteUploadsTracked: true }] });
    await store.appendUpdate(id, base);
    if (source === 'disk') await vault.writeText(path, local);
  }
  return { server, vault, store };
}

// Trace every store call made by the manager, including reads. Number repeats by
// method, so two independent operations can finish in either order. Fixture and
// assertion traffic uses the unwrapped store and never consumes a fault.
function traceStore(store: LocalStore, intercept: (key: string, args: unknown[]) => Promise<void>): LocalStore {
  return new Proxy(store, {
    get(target, key: keyof LocalStore) {
      return async (...args: unknown[]) => {
        await intercept(key, args);
        return Reflect.apply(target[key], target, args);
      };
    },
  });
}

async function exercise(row: Row, mode: Mode, fault?: Fault) {
  const { source, prefix, rename } = row;
  const { store, vault, server } = await setup(source);
  if (row.cachedDownload) await store.appendUpdate(id, server.kapi.documents.get(id)!);
  const original = (await store.nodes())[0]!;
  const hook = { nodeId: id, kind: 'noteChangedRemotely' as const };
  if (row.afterStartup) await store.mutate({ deleteNodeIds: [id], deletePendingHooks: [hook] });
  const live = source === 'editor' || source === 'deletion' || source === 'another edit';
  const expected = source === 'incoming' ? 'hello' : source === 'deletion' ? 'remote hell'
    : prefix || source === 'held' || source === 'another edit' ? merged : local;
  const finalPath = rename ? moved : path;
  const clock = new FakeClock();
  const trace: Fault[] = [];
  const pending: string[] = [];
  const uploads: string[] = [];
  let armed = !live && !row.afterStartup;
  let injected = false;
  let renamed = false;
  let reset: DocManager | undefined;
  let appended = false;
  let written = false;
  let manager!: DocManager;
  let editorRemote = prefix && source === 'editor';
  let holdingAck = false;
  const replay = vi.spyOn(NoteReplayQueue.prototype, 'enqueue');
  const outstanding: boolean[] = [];
  function checkReconciliation() {
    if (!live && source !== 'incoming') outstanding.push(replay.mock.calls.at(-1)?.[0].reconcileDisk === true);
  }
  const rejected = new Error('injected ' + fault);
  function fail(point: Fault) {
    if (armed && !injected && fault === point) {
      injected = true;
      throw rejected;
    }
  }
  async function moveTree() {
    await store.mutate({ putTreeNodes: [{ ...original, name: moved, path: moved, revision: 2 }] });
    renamed = true;
  }
  const process = vault.processText.bind(vault);
  vi.spyOn(vault, 'processText').mockImplementation(async (file, fn) => {
    checkReconciliation();
    fail('F4');
    await process(file, fn);
    written = true;
  });
  const wrapped = traceStore(store, async (key, args) => {
    if (!armed) return;
    const mutation = key === 'mutate' ? args[0] as TreeMutation : undefined;
    const generation = key === 'appendUpdate' ? args[2] as string | undefined : mutation?.appendUpdates?.[0]?.uploadId;
    if (generation) uploads.push(generation);
    if (row.raceDeletion && generation && uploads.length === 1) {
      await server.replaceText(id, 'remote hell');
      await waitFor(() => manager.ydoc(id)?.getText('content').toString() === 'remote hell',
        'racing deletion never reached the provider');
    }
    if (rename && !renamed && fault !== 'initial receipt' && generation) {
      await vault.rename(path, moved);
      await moveTree();
    }
    if (key === 'acknowledgeNote') {
      if (editorRemote || source === 'held' && !reset) {
        holdingAck = true;
        editorRemote = false;
        await server.replaceText(id, merged);
        await waitFor(() => manager.ydoc(id)?.getText('content').toString() === merged
          || manager.getNoteState(id)?.kind === 'persistence_retry', 'held checkpoint missed remote edit');
        holdingAck = false;
      }
      if (!reset && (source === 'held' || fault === 'F6')) {
        checkReconciliation();
        reset = manager;
        if (fault === 'F6') injected = true;
        manager.resetNetwork([id]);
      }
    }
    const label = mutation ? 'mutate(' + Object.keys(mutation).sort().join('+') + ')' : key;
    const start = 'F1 ' + label + ' #';
    const point: Fault = `F1 ${label} #${1 + trace.filter((call) => call.startsWith(start)).length}`;
    trace.push(point);
    fail(point);
    if (key === 'acknowledgeNote') fail('F3');
    if (mutation?.putNoteReceipts) {
      if (!injected && fault === 'initial receipt') await vault.rename(path, moved);
      fail('initial receipt');
      if (written) fail('F5');
    }
    // The split implementation writes the baseline *after* appendUpdate.
    // Once atomic, reject the single transaction containing both instead.
    if (mutation && (appended || generation)) fail('ingest baseline');
    if (generation) appended = true;
  });
  function start() {
    const fixture = makeManager(server, wrapped, vault, [id], 300, undefined, undefined, undefined, undefined,
      () => pending.push(...fixture.manager.pendingNoteIds()), { set: clock.setTimeout, clear: clock.clearTimeout });
    manager = fixture.manager;
    const issue = vi.mocked(fixture.api.issuePasses).getMockImplementation()!;
    vi.mocked(fixture.api.issuePasses).mockImplementation(async (ids) => {
      fail('F2');
      return issue(ids);
    });
    return manager;
  }
  async function attempt(job: Promise<void>) {
    try {
      await job;
      return true;
    } catch (error) {
      if (error !== rejected && !(reset && error instanceof Error && error.message === 'Document transport was reset')) {
        throw error;
      }
      return false;
    }
  }
  if (prefix && !live) await server.replaceText(id, remote);
  const first = start();
  try {
    let hookFailed = false;
    if (live) {
      const doc = await first.attach(id, 'live');
      if (source !== 'editor') {
        const incoming = source === 'deletion' && !row.raceDeletion ? 'remote hell' : remote;
        await server.replaceText(id, incoming);
        await waitFor(() => doc.getText('content').toString() === incoming, 'remote edit missing');
      }
      armed = true;
      if (source === 'editor') {
        doc.getText('content').insert(doc.getText('content').length, ' local');
        await waitFor(() => !first.pendingNoteIds().size || injected && !holdingAck, 'editor acknowledgement missing');
        // A rejected first append has no durable bytes yet. On restart the
        // editor's normal file save is the surviving copy of the keystrokes.
        if (mode === 'restart' && first.getStatusSummary().pendingUpdates) {
          await vault.writeText(finalPath, doc.getText('content').toString());
        } else await attempt(first.writeBack(id));
      } else if (source === 'deletion') {
        await vault.writeText(path, 'hell');
        await attempt(first.ingestDisk(id));
      } else {
        await attempt(first.writeBack(id));
        expect(await vault.readText(path)).toBe(remote);
        await vault.writeText(path, merged);
      }
    } else if (source === 'incoming') {
      if (row.afterStartup) {
        await first.retryPendingNotes();
        await store.mutate({ putNodes: [original], putPendingHooks: [hook] });
        armed = true;
      }
      if (row.cachedDownload) await attempt(first.retryPendingNotes());
      hookFailed = !await attempt(first.noteChangedRemotely([id]));
    } else {
      // Join the constructor's first flight without advancing any retry timer.
      await attempt(first.retryPendingNotes());
    }
    if (fault === 'initial receipt') {
      // Give replay one full attempt at the old missing path before TreeSync catches up.
      await first.retryPendingNotes();
      await moveTree();
    }
    let resumed = false;
    if (reset === first && !injected && fault) {
      // S7's write-back (and its store reads) happen only after resume.
      // Inject there before restarting so disposal cannot skip the window.
      resumed = true;
      await attempt(first.resume([]));
      await waitFor(() => injected, 'fault was never reached: ' + fault);
    }
    if (mode === 'restart') {
      await first.dispose();
      await start().retryPendingNotes();
    } else if (source === 'another edit') await first.ingestDisk(id);
    const saved = await hash(expected);
    // Only fire the manager's actual scheduled retries. No attach, explicit sweep
    // or manual write-back here: a dropped disk job must leave the cell red.
    let settled = false;
    await waitFor(async () => {
      if (reset === manager && !resumed) {
        resumed = true;
        await attempt(manager.resume(live ? [id] : []));
      }
      if (clock.timers.size) clock.advance(60_000);
      // TreeSync retains a rejected download hook and re-delivers it.
      if (hookFailed) hookFailed = !await attempt(manager.noteChangedRemotely([id]));
      settled = !hookFailed && manager.pendingNoteIds().size === 0 && manager.getStatusSummary().pendingUpdates === 0
        && !clock.timers.size && (live && manager === first || manager.ydoc(id) === null)
        && (await store.nodes())[0]?.syncedSha256 === saved && (!rename || renamed);
      return settled;
    }, 'unsettled', 1500).catch((error: unknown) => {
      if (!(error instanceof Error && error.message === 'unsettled')) throw error;
    });
    expect(injected, fault).toBe(fault !== undefined);
    if (source === 'held') expect(reset).toBeDefined();
    expect(outstanding).not.toContain(false);
    const node = (await store.nodes())[0]!;
    expect({ path: node.path, revision: node.revision }).toEqual({ path: finalPath, revision: rename ? 2 : 1 });
    const durable = await persistedText(store, id);
    expect({
      disk: await vault.readText(finalPath), document: manager.ydoc(id)?.getText('content').toString() ?? durable,
      log: durable, relay: server.liveText(id) ?? server.kapi.text(id),
      pending: [...manager.pendingNoteIds()], durableUploads: await store.noteUploads(),
      receipt: node.syncedSha256 === saved, retries: clock.timers.size, settled,
    }).toEqual({
      disk: expected, document: expected, log: expected, relay: expected,
      pending: [], durableUploads: [], receipt: true, retries: 0, settled: true,
    });
    expect((await server.flush(id)).text).toBe(expected);
    expect(server.kapi.text(id)).toBe(expected);
    if (source === 'incoming') expect(pending).toEqual([]);
    if (source === 'incoming' || source === 'deletion' && !row.raceDeletion) expect(uploads).toEqual([]);
    return [...trace];
  } finally {
    replay.mockRestore();
    await manager.dispose();
    await server.stop();
  }
}

describe.each(['retry', 'restart'] as const)('DocManager fault matrix / %s', (mode) => {
  for (const row of rows) {
    it(row.name + ' × F1 each store transaction', async () => {
      const trace = await exercise(row, 'retry');
      expect(trace.length).toBeGreaterThan(0);
      const failures: string[] = [];
      for (const point of trace) {
        try {
          await exercise(row, mode, point);
        } catch (error) {
          failures.push(point + ' — ' + String(error) + ' ' + JSON.stringify((error as { actual?: unknown }).actual));
        }
      }
      expect(failures).toEqual([]);
    }, 60_000);
    it.each(faults(row))(row.name + ' × %s', async (fault) => { await exercise(row, mode, fault); });
  }

  it('round-4: delayed tree rename bypasses a failed initial receipt (S3×F1 + S6)', () =>
    exercise({ name: 'delayed', source: 'legacy', prefix: true, rename: true }, mode, 'initial receipt'));
  it('round-4: persistIngestBaseline rejects after the local append (S2×F1)', () =>
    exercise({ name: 'baseline', source: 'disk', prefix: true }, mode, 'ingest baseline'));
  it('round-4: network reset while acknowledgeNote is held after a remote edit (S2/S5×F6)', () =>
    exercise({ name: 'held', source: 'held' }, mode, 'F6'));
  it('round-5: retry after a failed first pass on an incoming placeholder (S4×F2)', () =>
    exercise({ name: 'download', source: 'incoming' }, mode, 'F2'));
  it('round-5: ordinary ingestion vs a rename committed just before its transaction (S2×S6)', () =>
    exercise({ name: 'rename', source: 'disk', prefix: true, rename: true }, mode));
  it('round-5: failed write-back receipt, then another disk edit (S5×F5)', () =>
    exercise({ name: 'another', source: 'another edit' }, mode, 'F5'));
  it('round-5: already-applied deletion ingested from disk (S8)', () =>
    exercise({ name: 'deletion', source: 'deletion' }, mode));
  it('S8 deletion reaches the provider while the disk transaction is committing', () =>
    exercise({ name: 'race', source: 'deletion', raceDeletion: true }, mode));
});
