import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import type { DocManager } from '../src/sync/docs';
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
  afterClose?: boolean;
  editAfterFault?: boolean;
  undoPrefix?: boolean;
  overlap?: { disk: string; remote: string; expected: string[]; tracked?: 'received' | 'upload' };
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

// Both clients insert at the same base position. Yjs orders the two
// insertions by client ID, so allow either order but require both in full.
const overlaps: Row[] = [
  { name: 'S3/S5 independent X in Xhello survives [X]hello!', source: 'legacy',
    overlap: { disk: 'Xhello', remote: '[X]hello!', expected: ['X[X]hello!', '[X]Xhello!'] } },
  { name: 'S3/S5 independent longer disk insertion contains the relay insertion', source: 'legacy',
    overlap: { disk: 'he[XY]llo', remote: 'heXYllo!', expected: ['he[XY]XYllo!', 'heXY[XY]llo!'] } },
  { name: 'S3/S5 independent identical insertions both survive', source: 'legacy',
    overlap: { disk: 'heXYllo', remote: 'heXYllo!', expected: ['heXYXYllo!'] } },
  { name: 'S3/S5 independent disk insertion overlaps an already cached relay edit', source: 'legacy',
    overlap: { disk: 'hello!?', remote: '[X]hello!', expected: ['[X]hello!!?', '[X]hello!?!'] } },
  { name: 'S2/S5 independent edit overlaps a tracked received insertion without an upload', source: 'disk',
    overlap: { tracked: 'received', disk: 'hello!?', remote: '[X]hello!', expected: ['[X]hello!!?', '[X]hello!?!'] } },
  { name: 'S2/S5 tracked editor suffix is shared but the incoming prefix is independent', source: 'disk',
    overlap: { tracked: 'upload', disk: 'Xhello!?', remote: '[X]hello!', expected: ['X[X]hello!?', '[X]Xhello!?'] } },
];

// Inapplicable cells, including the S5/S6 variants:
// S1/S8 × F2 — already live at the edit, so there is no pass request.
// S1 × F4/F5 — only after closing. Obsidian owns the open file. The closed
// hook reuses the cached pass, with no new local generation for F3/F6.
// S4/S8 × F3/F6 — received text and an effective no-op have no local relay acknowledgement.
// S7 × F6 — the reset is intrinsic to S7, exercised even on its control run.
// R adds an independent disk edit to S2–S5 and the rename variants. While
// S1 (including S5/S6) is open the editor saves its own visible text. R
// applies again after close. S7 holds an existing upload and S8 tests a
// no-op. Neither starts with a user disk edit or an initial download.
function faults({ source, afterClose }: Row): Fault[] {
  if (source === 'editor') return afterClose ? ['F4', 'F5'] : ['F3', 'F6'];
  const result: Fault[] = ['F4', 'F5'];
  if (source !== 'deletion') result.push('F2');
  if (source !== 'incoming' && source !== 'deletion') {
    result.push('F3');
    if (source !== 'held') result.push('F6');
  }
  return result;
}

function cellName(row: Row, fault: Fault): string {
  if (!row.editAfterFault) return row.name + ' × ' + fault;
  if (row.source === 'incoming' && !row.cachedDownload && !row.afterStartup && fault === 'F4') {
    return 'S4×F4×R typing draft into the undelivered placeholder preserves hello';
  }
  if (row.source === 'disk' && row.prefix && fault === 'F5') {
    return 'S2/S5×F5×R another edit after a completed merge preserves remote exactly once';
  }
  return row.name + ' × ' + fault + ' × R';
}

async function setup({ source, overlap }: Row) {
  if (source === 'legacy' || source === 'held' || overlap) {
    const f = await mixedLegacyNote(overlap ? '!' : undefined);
    if (overlap) {
      // The relay knows the cached ! by identity. A separate client edits
      // that document while the independent disk edit is still offline.
      await f.vault.writeText(path, overlap.disk);
      f.server.kapi.documents.set(id, f.diskState);
      await f.server.replaceText(id, overlap.remote);
      expect(await persistedText(f.store, id)).toBe('hello!');
      const node = (await f.store.nodes())[0]!;
      expect(node.noteUploadsTracked).toBeUndefined();
      if (overlap.tracked) {
        await f.store.mutate({ putNodes: [{ ...node, noteUploadsTracked: true }] });
        if (overlap.tracked === 'upload') await f.store.appendUpdate(id, f.diskState, 'a'.repeat(32));
      }
    }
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
  const { store, vault, server } = await setup(row);
  if (row.cachedDownload) await store.appendUpdate(id, server.kapi.documents.get(id)!);
  const original = (await store.nodes())[0]!;
  const hook = { nodeId: id, kind: 'noteChangedRemotely' as const };
  if (row.afterStartup) await store.mutate({ deleteNodeIds: [id], deletePendingHooks: [hook] });
  const startsLive = source === 'editor' || source === 'deletion' || source === 'another edit';
  const initial = source === 'incoming' ? 'hello' : source === 'deletion' ? 'remote hell'
    : prefix || source === 'held' || source === 'another edit' ? merged : local;
  const closeEditor = row.afterClose;
  let editorOpen = source === 'editor';
  let lastSave: string | undefined;
  const result = closeEditor ? 'closed ' + initial : initial;
  let expectedTexts = row.overlap?.expected ?? [result];
  const finalPath = rename ? moved : path;
  const clock = new FakeClock();
  const trace: Fault[] = [];
  const pending: string[] = [];
  const uploads: string[] = [];
  let armed = !startsLive && !row.afterStartup;
  let injected = false;
  let renamed = false;
  let reset: DocManager | undefined;
  let appended = false;
  let written = false;
  let manager!: DocManager;
  let editorRemote = prefix && source === 'editor';
  let holdingAck = false;
  const outstanding: boolean[] = [];
  function checkReconciliation() {
    // A remote hook can bypass the replay queue. Inspect the current
    // manager's note at the failure boundary, before any hook redelivery.
    if (manager.isOpenInEditor(id)) return;
    const work = manager['notes'].get(id);
    if (closeEditor) expect(work?.live).toBeUndefined();
    outstanding.push(work?.reconcileDisk === true);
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
    expect(editorOpen, 'manager attempted an editor-owned write').toBe(false);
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
    if (row.afterClose && editorOpen) return;
    const label = mutation ? 'mutate(' + Object.keys(mutation).sort().join('+') + ')' : key;
    const start = 'F1 ' + label + ' #';
    const point: Fault = `F1 ${label} #${1 + trace.filter((call) => call.startsWith(start)).length}`;
    trace.push(point);
    fail(point);
    if (key === 'acknowledgeNote') fail('F3');
    if (mutation?.putNoteReceipts) {
      if (!injected && fault === 'initial receipt' && rename) await vault.rename(path, moved);
      fail('initial receipt');
      if (written && mutation.putNoteReceipts.some((receipt) => receipt.syncedSha256 !== undefined)) fail('F5');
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
    manager.isOpenInEditor = (nodeId) => nodeId === id && editorOpen;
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
  // MemoryVault.writeText is silent. Route the modify event exactly as
  // RootRuntime does, with the file read under DocManager's lifecycle.
  async function notifySave() {
    let ingestion: Promise<boolean> | undefined;
    const unsubscribe = vault.onChange((change) => {
      if (change.type === 'modify' && change.path === finalPath) ingestion = attempt(manager.ingestDisk(id));
    });
    vault.emit({ type: 'modify', path: finalPath, kind: 'file' });
    unsubscribe();
    expect(ingestion).toBeDefined();
    await ingestion;
  }
  async function saveEditor(visible: string) {
    expect(manager.isOpenInEditor(id)).toBe(true);
    await vault.writeText(finalPath, visible);
    lastSave = visible;
    await notifySave();
    expect(await vault.readText(finalPath)).toBe(visible);
  }
  if (prefix && !startsLive) await server.replaceText(id, remote);
  const first = start();
  try {
    let hookFailed = false;
    if (startsLive) {
      const doc = await first.attach(id, 'live');
      if (source !== 'editor') {
        const incoming = source === 'deletion' && !row.raceDeletion ? 'remote hell' : remote;
        await server.replaceText(id, incoming);
        await waitFor(() => doc.getText('content').toString() === incoming, 'remote edit missing');
      }
      if (editorOpen) await first.noteChangedRemotely([id]);
      armed = true;
      if (source === 'editor') {
        doc.getText('content').insert(doc.getText('content').length, ' local');
        await waitFor(() => !first.pendingNoteIds().size || injected && !holdingAck, 'editor acknowledgement missing');
        // A failed first append precedes the checkpoint that normally
        // introduces S5's concurrent remote edit.
        if (editorRemote) {
          editorRemote = false;
          await server.replaceText(id, remote);
        }
        await saveEditor(doc.getText('content').toString());
        if (closeEditor) {
          editorOpen = false;
          first.detach(id);
          await waitFor(() => first.ydoc(id) === null || injected, 'editor did not detach');
          await server.replaceText(id, result);
          await store.mutate({ putPendingHooks: [hook] });
          // A failed detach compact leaves the remote hook queued for recovery.
          hookFailed = injected || !await attempt(first.noteChangedRemotely([id]));
          // Check the failed write before hook redelivery can repair it.
          if (hookFailed && (fault === 'F4' || fault === 'F5')) checkReconciliation();
        }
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
      hookFailed = !!row.editAfterFault && injected || !await attempt(first.noteChangedRemotely([id]));
    } else {
      // Join the constructor's first flight without advancing any retry timer.
      await attempt(first.retryPendingNotes());
    }
    if (fault === 'initial receipt' && rename) {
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
    let delayedModify = false;
    if (row.editAfterFault) {
      expect(injected, fault).toBe(true);
      // Early F1 rejections can precede the rename's triggering transaction.
      const editPath = renamed ? moved : path;
      const current = await vault.readText(editPath);
      const beforeEdit = (await store.nodes())[0]!;
      if (fault === 'initial receipt') {
        expect(current).toBe(local);
        expect(beforeEdit.syncedSha256).toBe(await hash('hello'));
        expect(await store.noteUploads()).toEqual([]);
        expect(beforeEdit.unreceiptedWrite).toEqual({ legacySave: Y.mergeUpdates(await store.updates(id)) });
        // A tree refresh must keep the proof that this exact save was seen.
        await store.mutate({ putTreeNodes: [original] });
      }
      if (source === 'incoming') {
        expect(pending).toEqual([]);
        expect(uploads).toEqual([]);
        if (fault === 'F4') {
          expect(current).toBe('');
          expect(await persistedText(store, id)).toBe('hello');
          if (row.afterStartup) expect(beforeEdit.diskBaseline).toEqual(Y.mergeUpdates([]));
        }
      }
      if (source === 'disk' && prefix && fault === 'F5') {
        expect(current).toBe(merged);
        expect(beforeEdit.syncedSha256).toBe(await hash('hello'));
        const staged = new Y.Doc();
        Y.applyUpdate(staged, beforeEdit.diskBaseline!);
        expect(staged.getText('content').toString()).toBe(local);
        staged.destroy();
        expect(await persistedText(store, id)).toBe(merged);
      }
      // Concurrent insertions into an empty Y.Text can sort either way.
      const typingIntoPlaceholder = source === 'incoming' && current === '';
      expectedTexts = typingIntoPlaceholder ? ['hellodraft', 'drafthello'] : [(row.undoPrefix ? local : result) + '!'];
      await vault.writeText(editPath, typingIntoPlaceholder ? 'draft' : (row.undoPrefix ? local : current) + '!');
      if (row.afterStartup && (fault === 'F4' || fault === 'F5')) {
        // Tree refresh can replace the original placeholder stats. Both the
        // empty baseline and a completed write must survive that replacement.
        await store.mutate({ putTreeNodes: [{ ...original, ...await vault.stat(editPath) }] });
      }
      // A failed checkpoint or release can leave an already receipted file
      // with no disk retry. In that case the new edit has its own modify event.
      delayedModify = beforeEdit.syncedSha256 === await hash(current) && !hookFailed;
    }
    if (mode === 'restart') {
      editorOpen = false;
      await first.dispose();
      await start().retryPendingNotes();
    } else if (source === 'another edit') await first.ingestDisk(id);
    const hashes = await Promise.all(expectedTexts.map(hash));
    // Only fire the manager's actual scheduled retries. No attach, explicit sweep
    // or manual write-back here: a dropped disk job must leave the cell red.
    let settled = false;
    await waitFor(async () => {
      if (reset === manager && !resumed) {
        resumed = true;
        await attempt(manager.resume(startsLive && !closeEditor ? [id] : []));
      }
      if (clock.timers.size) clock.advance(60_000);
      // TreeSync retains a rejected download hook and re-delivers it.
      if (hookFailed) hookFailed = !await attempt(manager.noteChangedRemotely([id]));
      if (mode === 'retry' && delayedModify) {
        delayedModify = false;
        await notifySave();
      }
      const visible = manager.ydoc(id)?.getText('content').toString();
      if (editorOpen && visible !== undefined && visible !== lastSave) await saveEditor(visible);
      // Firing the timer dequeues it before the retry has loaded the note.
      // A legacy receipt can already have the target hash in that gap.
      const current = (await store.nodes())[0];
      settled = !hookFailed && manager.pendingNoteIds().size === 0 && manager.getStatusSummary().pendingUpdates === 0
        && !clock.timers.size && (startsLive && !closeEditor && manager === first || manager.ydoc(id) === null)
        && !current?.unreceiptedWrite && hashes.includes(current?.syncedSha256 ?? '') && (!rename || renamed);
      return settled;
    }, 'unsettled', 1500).catch((error: unknown) => {
      if (!(error instanceof Error && error.message === 'unsettled')) throw error;
    });
    expect(injected, fault).toBe(fault !== undefined);
    if (source === 'held') expect(reset).toBeDefined();
    // Only a remote change guarantees a stale closed file. Purely local
    // saves can finish by acknowledging already matching bytes on retry.
    if (closeEditor || row.overlap || prefix && source !== 'editor'
      || ['incoming', 'held', 'deletion', 'another edit'].includes(source)) {
      expect(outstanding.length, 'stale closed note had no reconciliation observation').toBeGreaterThan(0);
    }
    expect(outstanding).not.toContain(false);
    const node = (await store.nodes())[0]!;
    expect(node.unreceiptedWrite).toBeUndefined();
    expect({ path: node.path, revision: node.revision }).toEqual({ path: finalPath, revision: rename ? 2 : 1 });
    const durable = await persistedText(store, id);
    const expected = expectedTexts.find((text) => text === durable) ?? expectedTexts[0]!;
    const saved = await hash(expected);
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
    if (source === 'incoming' && !row.editAfterFault) expect(pending).toEqual([]);
    if (source === 'incoming' && !row.editAfterFault || source === 'deletion' && !row.raceDeletion) expect(uploads).toEqual([]);
    return [...trace];
  } finally {
    await manager.dispose();
    await server.stop();
  }
}

it('S1/S5 editor ownership alone does not make a received insertion part of an independent file edit', async () => {
  const { store, vault, server } = await setup({ name: 'open', source: 'editor' });
  const { manager } = makeManager(server, store, vault, [id]);
  manager.isOpenInEditor = () => true;
  const doc = await manager.attach(id, 'live');
  await server.replaceText(id, 'hello!');
  await waitFor(() => doc.getText('content').toString() === 'hello!', 'missing received insertion');
  expect(await store.noteUploads()).toEqual([]);
  expect(await vault.readText(path)).toBe('hello');
  await vault.writeText(path, 'hello!?');
  await manager.ingestDisk(id);
  const visible = doc.getText('content').toString();
  expect(['hello!!?', 'hello!?!']).toContain(visible);
  expect(await vault.readText(path)).toBe('hello!?');
  await vault.writeText(path, visible);
  await manager.ingestDisk(id);
  expect(await vault.readText(path)).toBe(visible);
  expect(await persistedText(store, id)).toBe(visible);
  expect((await server.flush(id)).text).toBe(visible);
  expect(manager.pendingNoteIds().size).toBe(0);
  expect(await store.noteUploads()).toEqual([]);
});

describe.each(['retry', 'restart'] as const)('DocManager fault matrix / %s', (mode) => {
  function sweep(row: Row) {
    const dimension = row.editAfterFault ? ' × R' : '';
    it(row.name + ' × F1 each store transaction' + dimension, async () => {
      const trace = await exercise({ ...row, editAfterFault: false }, 'retry');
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
    for (const fault of faults(row)) {
      it(cellName(row, fault), async () => { await exercise(row, mode, fault); });
    }
  }
  for (const row of rows) {
    sweep(row);
    if (row.source === 'editor') {
      const closed = { ...row, name: row.name + ' after editor closes', afterClose: true };
      sweep(closed);
      sweep({ ...closed, editAfterFault: true });
    }
    if (['disk', 'legacy', 'incoming'].includes(row.source)) sweep({ ...row, editAfterFault: true });
  }
  for (const row of overlaps) {
    it(row.name, async () => { await exercise(row, mode); });
  }
  sweep(overlaps[0]!);
  it('S3×F1×R an observed legacy save survives rejection of its first receipt and another edit', () =>
    exercise({ name: 'observed', source: 'legacy', editAfterFault: true }, mode, 'initial receipt'));

  // The same restart bytes as S2/S5×F4×R ("hello local!"). Here the user
  // actually saw the remote prefix on disk and deliberately removed it.
  it('S2/S5×F5×R deleting a delivered prefix differs from editing before delivery', () =>
    exercise({ name: 'undo', source: 'disk', prefix: true, editAfterFault: true, undoPrefix: true }, mode, 'F5'));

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
