import { afterAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import type { DocManager } from '../src/sync/docs';
import type { LocalStore, TreeMutation } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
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
  remoteAfterSave?: boolean;
  saveDuringAppend?: boolean;
  outsideEdit?: boolean;
  interruptedSave?: boolean;
  cachedPrefix?: boolean;
  olderReceipt?: boolean;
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
  { name: 'S1/S5 remote edit after acknowledged editor save', source: 'editor', remoteAfterSave: true },
  { name: 'S1 editor saves while its local append is in flight', source: 'editor', saveDuringAppend: true },
  { name: 'S1/S5 editor ownership alone does not make a received insertion part of an independent file edit',
    source: 'editor', outsideEdit: true },
  { name: 'S1/S5 saved before a rejected local append could flush', source: 'disk', prefix: true, interruptedSave: true },
  { name: 'S2/S5/S6 rename during ordinary ingestion', source: 'disk', prefix: true, rename: true },
  { name: 'S3/S5/S6 rename during legacy ingestion', source: 'legacy', prefix: true, rename: true },
  { name: 'S5 another edit after write-back', source: 'another edit' },
  { name: 'S8 deletion reaches the provider while the disk transaction is committing',
    source: 'deletion', raceDeletion: true },
  { name: 'S7 reset with checkpoint held', source: 'held' },
  { name: 'S8 already-applied deletion', source: 'deletion' },
];

const trackedSuffix = {
  tracked: 'upload' as const, disk: 'Xhello!?', remote: '[X]hello!', expected: ['X[X]hello!?', '[X]Xhello!?'],
};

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
    overlap: trackedSuffix },
  { name: 'S2/S5 tracked suffix still pending after the prefix was cached', source: 'disk',
    overlap: trackedSuffix, cachedPrefix: true },
  { name: 'S1/S5 older receipt retries after the next editor generation was acknowledged', source: 'disk',
    overlap: trackedSuffix, olderReceipt: true },
];

// Exercise every column. A live editor owns disk, so expire its pass and
// drive a real closed hook for F2/F4/F5. For received-only or no-op rows
// verify the absence of uploads before typing to exercise F3/F6.
const faults = ['F2', 'F3', 'F4', 'F5', 'F6'] as const;

function cellName(row: Row, fault: Fault): string {
  if (!row.editAfterFault) return row.name + ' × ' + fault;
  if (row.source === 'incoming' && !row.cachedDownload && !row.afterStartup && fault === 'F4') {
    return 'S4×F4×R typing draft into the undelivered placeholder preserves hello';
  }
  if (row.source === 'disk' && row.prefix && !row.rename && !row.interruptedSave && fault === 'F5') {
    return 'S2/S5×F5×R another edit after a completed merge preserves remote exactly once';
  }
  return row.name + ' × ' + fault + ' × R';
}

async function setup({ source, overlap, interruptedSave, cachedPrefix, olderReceipt }: Row) {
  if (interruptedSave) {
    // Process stopped with the confirmed editor save in IndexedDB. Its
    // failed append never got the final flush offered by graceful disposal.
    const f = await mixedLegacyNote();
    const node = (await f.store.nodes())[0]!;
    await f.store.compact(id, node.diskBaseline!);
    await f.store.mutate({ putNodes: [{ ...node, noteUploadsTracked: true, unreceiptedWrite: f.diskState }] });
    return f;
  }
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
        if (olderReceipt) {
          // A failed receipt for hello is still outstanding when the
          // next editor generation commits and is acknowledged.
          await f.store.mutate({ journalNoteWrites: [{ nodeId: id, write: node.diskBaseline! }] });
          await f.store.appendUpdate(id, f.diskState, 'b'.repeat(32), f.diskState);
          expect(await f.store.acknowledgeNote(id, 'b'.repeat(32))).toBe(true);
        }
        if (cachedPrefix) {
          // The prior provider persisted the relay prefix, then stopped
          // before either the checkpoint or the disk ingestion committed.
          await f.store.mutate({
            putNoteReceipts: [{ nodeId: id, sharedSave: { state: f.diskState, uploadId: 'a'.repeat(32) } }],
            appendUpdates: [{ nodeId: id, update: f.server.kapi.documents.get(id)! }],
          });
          expect(await persistedText(f.store, id)).toBe(overlap.remote);
        }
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
  const cachedSuffix = row.overlap?.tracked === 'upload' ? Y.mergeUpdates(await store.updates(id)) : undefined;
  const hook = { nodeId: id, kind: 'noteChangedRemotely' as const };
  if (row.afterStartup) await store.mutate({ deleteNodeIds: [id], deletePendingHooks: [hook] });
  const startsLive = source === 'editor' || source === 'deletion' || source === 'another edit';
  const initial = source === 'incoming' ? 'hello' : source === 'deletion' ? 'remote hell'
    : prefix || row.remoteAfterSave || source === 'held' || source === 'another edit' ? merged : local;
  const closeEditor = row.afterClose || source === 'editor' && (fault === 'F2' || fault === 'F4' || fault === 'F5');
  let editorOpen = source === 'editor';
  let lastSave: string | undefined;
  const result = closeEditor ? 'closed ' + initial : initial;
  const outside = ['hello!!?', 'hello!?!'];
  let expectedTexts = row.outsideEdit ? outside : row.overlap?.expected ?? [result];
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
  let followUp = false;
  const observedSave = deferred<void>();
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
    if (row.saveDuringAppend) {
      if (mutation?.journalNoteWrites) observedSave.resolve();
      if (key === 'appendUpdate' && generation) await observedSave.promise;
    }
    if (generation) uploads.push(generation);
    if (row.overlap?.tracked === 'upload' && generation && !injected && fault !== 'F6') {
      // Reject the ingestion *after* the cached ! has been acknowledged.
      await waitFor(() => !manager['notes'].get(id)?.upload || injected, 'cached suffix not acknowledged');
    }
    if (row.raceDeletion && generation && uploads.length === 1) {
      await server.replaceText(id, 'remote hell');
      await waitFor(() => manager.ydoc(id)?.getText('content').toString() === 'remote hell'
        || manager.getNoteState(id)?.kind === 'persistence_retry',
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
        // R can have reached the relay before S7's held checkpoint.
        // Apply the prefix to the actual acknowledged bytes.
        const acknowledged = server.liveText(id) ?? server.kapi.text(id);
        const prefixed = 'remote ' + acknowledged;
        await server.replaceText(id, prefixed);
        await waitFor(() => manager.ydoc(id)?.getText('content').toString().startsWith(merged)
          || manager.getNoteState(id)?.kind === 'persistence_retry', 'held checkpoint missed remote edit');
        holdingAck = false;
      }
      if (!reset && (source === 'held' || fault === 'F6' && !(row.afterClose && editorOpen))) {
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
    if (key === 'acknowledgeNote' && !(row.afterClose && editorOpen)) fail('F3');
    if (mutation?.putNoteReceipts?.some((receipt) => receipt.syncedSha256 !== undefined)) {
      if (!injected && fault === 'initial receipt' && rename) await vault.rename(path, moved);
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
    return await ingestion;
  }
  async function saveEditor(visible: string) {
    expect(manager.isOpenInEditor(id)).toBe(true);
    await vault.writeText(finalPath, visible);
    lastSave = visible;
    const saved = await notifySave();
    expect(await vault.readText(finalPath)).toBe(visible);
    return saved;
  }
  if (prefix && !startsLive) await server.replaceText(id, remote);
  const first = start();
  try {
    let hookFailed = false;
    if (startsLive) {
      const doc = await first.attach(id, 'live');
      if (source !== 'editor' || row.outsideEdit) {
        const incoming = row.outsideEdit ? 'hello!' : source === 'deletion' && !row.raceDeletion ? 'remote hell' : remote;
        await server.replaceText(id, incoming);
        await waitFor(() => doc.getText('content').toString() === incoming, 'remote edit missing');
      }
      if (editorOpen) await first.noteChangedRemotely([id]);
      if (fault === 'F2' && source === 'deletion') {
        first.resetNetwork([id]);
        await first.resume([]);
      }
      armed = true;
      if (source === 'editor') {
        if (row.outsideEdit) {
          expect(await store.noteUploads()).toEqual([]);
          expect(await vault.readText(path)).toBe('hello');
          if (await saveEditor('hello!?')) {
            expect(outside).toContain(doc.getText('content').toString());
            await saveEditor(doc.getText('content').toString());
          }
        } else {
          doc.getText('content').insert(doc.getText('content').length, ' local');
          if (row.saveDuringAppend) await saveEditor(local);
          // A receipt failure can precede a successful relay submission.
          // Let it land before a second client prepends to the relay text.
          await waitFor(() => !first.pendingNoteIds().size || injected && !holdingAck
            && (!!first['notes'].get(id)?.failedCheckpoint || first.getNoteState(id)?.kind === 'persistence_retry'),
            'editor acknowledgement missing');
          // A failed first append precedes the checkpoint that normally
          // introduces S5's concurrent remote edit.
          if (editorRemote) {
            editorRemote = false;
            await server.replaceText(id, remote);
          }
          if (row.remoteAfterSave && !injected) {
            expect(await store.noteUploads()).toEqual([]);
            expect((await store.nodes())[0]!.sharedSave?.state).toEqual(Y.encodeStateAsUpdate(doc));
          }
          if (!row.saveDuringAppend) await saveEditor(doc.getText('content').toString());
          if (row.remoteAfterSave) {
            if (fault === 'F1 mutate(putNoteReceipts) #1' && injected) {
              expect((await store.nodes())[0]!.unreceiptedWrite).toEqual(Y.encodeStateAsUpdate(doc));
              await store.mutate({ putTreeNodes: [original] });
            }
            // The relay edits *after* Obsidian's modify event, before any
            // retry or second editor save. On receipt failure the original
            // generation has already gone away.
            expect(lastSave).toBe(local);
            const sent = first.getNoteState(id)?.kind !== 'persistence_retry';
            await server.replaceText(id, sent ? merged : remote);
            if (reset) {
              // The provider was already offline when the relay changed.
              await store.mutate({ putPendingHooks: [hook] });
              hookFailed = true;
            }
            if (!reset && sent) await waitFor(() => doc.getText('content').toString() === merged
              || first.getNoteState(id)?.kind === 'persistence_retry', 'late prefix missing');
            if (!injected) await saveEditor(doc.getText('content').toString());
          }
        }
        if (closeEditor) {
          editorOpen = false;
          first.detach(id);
          await waitFor(() => first.ydoc(id) === null || injected, 'editor did not detach');
          // F1 also covers every live transaction in an after-close
          // scenario. If that phase failed, its typing might still be
          // offline. This second relay client only adds its own prefix.
          if (row.outsideEdit) expectedTexts = outside.map((text) => 'closed ' + text);
          const relay = server.liveText(id) ?? server.kapi.text(id);
          await server.replaceText(id, 'closed ' + relay);
          first['passes'].invalidate(id);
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
        const current = await vault.readText(path);
        if (!injected || fault === 'F5') expect(current).toBe(remote);
        await vault.writeText(path, current + ' local');
        if (!injected) {
          if (fault === 'F2') {
            first.resetNetwork([id]);
            await first.resume([]);
          }
          await notifySave();
        }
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
    if (row.overlap?.tracked === 'upload' && fault === 'F1 mutate(appendUpdates+putNoteReceipts) #1') {
      expect(injected).toBe(true);
      expect(await store.noteUploads()).toEqual([]);
      expect(await persistedText(store, id)).toBe('[X]hello!');
      expect(await vault.readText(path)).toBe('Xhello!?');
      await store.mutate({ putTreeNodes: [original] });
      const [stored] = await store.nodes();
      expect(stored!.diskBaseline).toEqual(original.diskBaseline);
      expect(stored!.sharedSave?.state).toEqual(original.sharedSave?.state ?? cachedSuffix);
    }
    if ((fault === 'F3' || fault === 'F6') && !injected
      && (row.afterClose || source === 'incoming' || source === 'deletion' && !row.raceDeletion)) {
      if (source === 'incoming') expect(pending).toEqual([]);
      if (!row.afterClose) expect(uploads).toEqual([]);
      expect(await store.noteUploads()).toEqual([]);
      // TreeSync removes a completed hook before the next local edit.
      await store.mutate({ deletePendingHooks: [hook] });
      followUp = true;
      expectedTexts = expectedTexts.map((text) => text + ' next');
      await vault.writeText(finalPath, await vault.readText(finalPath) + ' next');
      await notifySave();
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
      if (source === 'incoming' && !followUp) {
        expect(pending).toEqual([]);
        expect(uploads).toEqual([]);
        if (fault === 'F4') {
          expect(current).toBe('');
          expect(await persistedText(store, id)).toBe('hello');
          if (row.afterStartup) expect(beforeEdit.diskBaseline).toEqual(Y.mergeUpdates([]));
        }
      }
      if (source === 'disk' && prefix && !row.interruptedSave && fault === 'F5') {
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
      // Use a distinct position inside the base when concurrent suffixes
      // could otherwise put R on either side of a relay insertion.
      const edit = (text: string) => row.overlap || row.outsideEdit ? text.replace('ll', 'l~l') : text + '!';
      expectedTexts = typingIntoPlaceholder ? ['hellodraft', 'drafthello']
        : expectedTexts.map((text) => edit(row.undoPrefix ? local : text));
      await vault.writeText(editPath, typingIntoPlaceholder ? 'draft' : edit(row.undoPrefix ? local : current));
      if (row.afterStartup && (fault === 'F4' || fault === 'F5')) {
        // Tree refresh can replace the original placeholder stats. Both the
        // empty baseline and a completed write must survive that replacement.
        await store.mutate({ putTreeNodes: [{ ...original, ...await vault.stat(editPath) }] });
      }
      // A failed checkpoint or release can leave an already receipted file
      // with no disk retry. In that case the new edit has its own modify event.
      delayedModify = editorOpen || !hookFailed && (source === 'another edit' || beforeEdit.syncedSha256 === await hash(current));
    }
    if (mode === 'restart') {
      editorOpen = false;
      await first.dispose();
      await start().retryPendingNotes();
    } else if (source === 'another edit' && injected && !reset && !delayedModify) await first.ingestDisk(id);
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
      // An automatic disk retry reads the failed save before Obsidian
      // can overwrite it with a newer visible value.
      if (editorOpen) await manager['notes'].get(id)?.retry?.catch(() => undefined);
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
    expect(node.sharedSave).toBeUndefined();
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
    if (!row.editAfterFault && !followUp) {
      if (source === 'incoming') expect(pending).toEqual([]);
      if (source === 'incoming' || source === 'deletion' && !row.raceDeletion) expect(uploads).toEqual([]);
    }
    return [...trace];
  } finally {
    observedSave.resolve();
    await manager.dispose();
    await server.stop();
  }
}

let storeFaults = 0;
afterAll(() => {
  if (storeFaults) console.info('F1 store transactions exercised', storeFaults);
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
          storeFaults++;
        } catch (error) {
          failures.push(point + ' — ' + String(error) + ' ' + JSON.stringify((error as { actual?: unknown }).actual));
        }
      }
      expect(failures).toEqual([]);
    }, 60_000);
    for (const fault of faults) {
      it(cellName(row, fault), async () => { await exercise(row, mode, fault); });
    }
  }
  for (const row of [...rows, ...overlaps]) {
    it(row.name, async () => { await exercise(row, mode); });
    sweep(row);
    sweep({ ...row, editAfterFault: true });
    if (row.source === 'editor') {
      const closed = { ...row, name: row.name + ' after editor closes', afterClose: true };
      sweep(closed);
      sweep({ ...closed, editAfterFault: true });
    }
  }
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
});
