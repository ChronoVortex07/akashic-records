import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  type HocuspocusProviderConfiguration,
} from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CheckAccess } from '../src/sync/access';
import { DocManager, type DocManagerDeps } from '../src/sync/docs';
import { RESCUE_MARKER, RoleGate } from '../src/sync/roleGate';
import { PassCache, type PassApi } from '../src/sync/passes';
import { sha256Bytes } from '../src/sync/hash';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const NOTE_ID = '10101010101010101010101010101010';
const OTHER_ID = '20202020202020202020202020202020';

interface ManagerFixture {
  manager: DocManager;
  sockets: HocuspocusProviderWebsocket[];
  api: PassApi;
}

const runningServers: TestServer[] = [];
const runningSockets: HocuspocusProviderWebsocket[] = [];
const attached: Array<{ manager: DocManager; nodeIds: string[] }> = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const entry of attached.splice(0)) {
    for (const nodeId of entry.nodeIds) entry.manager.detach(nodeId);
    await entry.manager.dispose();
  }
  for (const socket of runningSockets.splice(0)) socket.destroy();
  for (const server of runningServers.splice(0)) await server.stop();
  vi.restoreAllMocks();
});

describe('local note uploads', () => {
  const hash = (text: string) => sha256Bytes(new TextEncoder().encode(text));

  async function editorFixture() {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const socket = latencySocket(server.url, 5);
    const pending: boolean[] = [];
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined, undefined, socket,
      () => pending.push(manager.pendingNoteIds().has(NOTE_ID)));
    const doc = await manager.attach(NOTE_ID, 'live');
    const provider = [...socket.configuration.providerMap.values()][0]!;
    await waitFor(() => !provider.hasUnsyncedChanges, 'initial exchange did not settle');
    return { server, store, vault, manager, doc, provider, socket, pending };
  }

  // Delay the actual SyncStatus replies, independently of persistence and the initial synced event.
  function holdAcks(provider: HocuspocusProvider) {
    const release = provider.decrementUnsyncedChanges.bind(provider);
    const replies = vi.spyOn(provider, 'decrementUnsyncedChanges').mockImplementation(() => undefined);
    return { release, replies };
  }

  function manualRetries() {
    const clock = new FakeClock();
    return {
      scheduler: { set: clock.setTimeout, clear: clock.clearTimeout },
      fire: (ms = 1_000) => clock.advance(ms),
    };
  }

  it('defers document replay during a queued create and uploads after server creation', async () => {
    const server = await serverWith([]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'created offline' });
    const retries = manualRetries();
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined,
      undefined, undefined, undefined, retries.scheduler);
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockImplementation((ids) => issue(ids.filter((id) => server.kapi.documents.has(id))));
    await manager.retryPendingNotes();
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const opId = 'a'.repeat(32);
    await store.mutate({ enqueueOps: [{
      type: 'create', op_id: opId, node_id: NOTE_ID, parent_id: null, name: 'Note.md', kind: 'note',
    }] });
    await manager.noteCreatedLocally(NOTE_ID);
    retries.fire();
    await manager.retryPendingNotes();
    await expect(manager.upload(NOTE_ID)).rejects.toThrow('creation is still queued');
    expect(api.issuePasses).not.toHaveBeenCalled();
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(await store.noteUploads()).toHaveLength(1);

    server.kapi.documents.set(NOTE_ID, encodedText(''));
    await store.mutate({ dequeueOpIds: [opId], putPendingHooks: [{ nodeId: NOTE_ID, kind: 'upload' }] });
    await manager.upload(NOTE_ID);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('created offline');
    expect(await store.noteUploads()).toEqual([]);
    expect(manager.pendingNoteIds().size).toBe(0);
  });

  it('rejects an upload hook when the relay pass is omitted', async () => {
    const server = await serverWith([]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'created offline' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockResolvedValue({ passes: [] });
    await manager.noteCreatedLocally(NOTE_ID);
    await expect(manager.upload(NOTE_ID)).rejects.toThrow('upload did not complete');
    expect(await store.noteUploads()).toHaveLength(1);
  });

  async function mixedLegacyNote() {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello local' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const base = server.kapi.documents.get(NOTE_ID)!;
    const syncedSha256 = await hash('hello');
    await store.mutate({ putNodes: [{ ...(await store.nodes())[0]!, syncedSha256, diskBaseline: base }] });
    const mixed = new Y.Doc();
    Y.applyUpdate(mixed, base);
    const before = Y.encodeStateVector(mixed);
    mixed.getText('content').insert(5, ' local');
    await store.appendUpdate(NOTE_ID, base);
    await store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(mixed, before));
    const diskState = Y.encodeStateAsUpdate(mixed);
    mixed.destroy();
    return { server, store, vault, syncedSha256, diskState };
  }

  it('keeps a disk difference matching a mixed legacy log pending until relay acknowledgement', async () => {
    const { server, store, vault, diskState } = await mixedLegacyNote();
    const gate = deferred<void>();
    let ack!: ReturnType<typeof holdAcks>;
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const saved = await hash('hello local');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => {
      ack = holdAcks(provider);
    });
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockImplementation(async (ids) => { await gate.promise; return issue(ids); });
    try {
      await waitFor(() => vi.mocked(api.issuePasses).mock.calls.length > 0, 'missing legacy exchange');
      expect(manager.pendingNoteIds()).toEqual(new Set([NOTE_ID]));
      expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
      expect((await store.nodes())[0]).toMatchObject({ syncedSha256: saved, diskBaseline: diskState });
      expect(await store.noteUploads()).toHaveLength(1);
    } finally {
      gate.resolve();
    }
    await waitFor(() => ack?.replies.mock.calls.length === 1, 'missing legacy acknowledgement');
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    const [pending] = await store.noteUploads();
    expect(pending?.nodeId).toBe(NOTE_ID);
    expect(checkpoint).not.toHaveBeenCalled();
    ack.release();
    await manager.retryPendingNotes();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(NOTE_ID, pending!.uploadId);
    expect(await store.noteUploads()).toEqual([]);
    expect((await store.nodes())[0]!.syncedSha256).toBe(saved);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('hello local');
    await manager.dispose();
    const next = makeManager(server, store, vault, [NOTE_ID]);
    await next.manager.retryPendingNotes();
    expect(next.api.issuePasses).not.toHaveBeenCalled();
  });

  it('restarts with the same legacy generation when the matching disk receipt precedes a blocked pass', async () => {
    const { server, store, vault, diskState } = await mixedLegacyNote();
    const gate = deferred<void>();
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockImplementation(async () => { await gate.promise; return { passes: [] }; });
    await waitFor(() => vi.mocked(api.issuePasses).mock.calls.length === 1, 'missing initial pass');
    await manager.dispose();
    gate.resolve();
    const uploads = await store.noteUploads();
    expect(uploads).toHaveLength(1);
    expect((await store.nodes())[0]).toMatchObject({ diskBaseline: diskState, syncedSha256: await hash('hello local') });
    let ack!: ReturnType<typeof holdAcks>;
    const next = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => { ack = holdAcks(provider); });
    await waitFor(() => ack?.replies.mock.calls.length === 1, 'missing replay acknowledgement');
    expect(await store.noteUploads()).toEqual(uploads);
    expect(next.manager.pendingNoteIds()).toEqual(new Set([NOTE_ID]));
    expect(next.manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
    ack.release();
    await next.manager.retryPendingNotes();
    expect(await store.noteUploads()).toEqual([]);
    expect(next.manager.pendingNoteIds().size).toBe(0);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
  });

  it('keeps the disk change visible if the legacy generation cannot be persisted', async () => {
    const { server, store, vault, syncedSha256 } = await mixedLegacyNote();
    const mutate = store.mutate.bind(store);
    const append = vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.appendUpdates) throw new Error('store unavailable');
      await mutate(mutation);
    });
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    expect(manager.pendingNoteIds()).toEqual(new Set([NOTE_ID]));
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
    expect(await store.noteUploads()).toEqual([]);
    expect((await store.nodes())[0]!.syncedSha256).toBe(syncedSha256);
    expect(api.issuePasses).not.toHaveBeenCalled();
    append.mockRestore();
    await manager.retryPendingNotes();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(manager.getStatusSummary().failures).toEqual([]);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash('hello local'));
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
  });

  it('preserves the submitted identities across a rename during legacy acknowledgement', async () => {
    const { server, store, vault, diskState } = await mixedLegacyNote();
    let ack!: ReturnType<typeof holdAcks>;
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => {
      ack = holdAcks(provider);
    });
    await waitFor(() => ack?.replies.mock.calls.length === 1, 'missing legacy acknowledgement');
    const node = (await store.nodes())[0]!;
    await vault.rename('Note.md', 'Renamed.md');
    await store.mutate({ putTreeNodes: [{ ...node, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
    ack.replies.mockRestore();
    ack.release();
    await manager.retryPendingNotes();
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('hello local');
    expect(await vault.readText('Renamed.md')).toBe('hello local');
    expect((await store.nodes())[0]).toMatchObject({
      path: 'Renamed.md', revision: 2, syncedSha256: await hash('hello local'), diskBaseline: diskState,
    });
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  });

  async function moveBeforeLegacyAck() {
    const note = await mixedLegacyNote();
    const { server, store, vault } = note;
    // TreeSync may have read its row before the local receipt was saved.
    const original = (await store.nodes())[0]!;
    const retries = manualRetries();
    let ack!: ReturnType<typeof holdAcks>;
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => {
      ack ??= holdAcks(provider);
    }, undefined, undefined, undefined, undefined, retries.scheduler);
    await waitFor(() => ack?.replies.mock.calls.length === 1, 'missing legacy acknowledgement');
    const merged = 'remote hello local';
    await server.replaceText(NOTE_ID, merged);
    await waitFor(() => manager.ydoc(NOTE_ID)?.getText('content').toString() === merged, 'missing remote edit');

    // The vault has moved the file, but TreeSync still points write-back at the missing path.
    await vault.rename('Note.md', 'Renamed.md');
    ack.replies.mockRestore();
    return { ...note, manager, merged, original, release: ack.release, retries };
  }

  it('recovers the first receipt failure after a rename and a concurrent remote edit', async () => {
    const { server, store, vault, manager, merged, original, release } = await moveBeforeLegacyAck();
    await store.mutate({ putTreeNodes: [{ ...original, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
    const mutate = store.mutate.bind(store);
    let rejected = false;
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (!rejected && mutation.putNoteReceipts) {
        rejected = true;
        throw new Error('first receipt failed');
      }
      await mutate(mutation);
    });
    release();
    await manager.retryPendingNotes();
    expect(rejected).toBe(true);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(await persistedText(store, NOTE_ID)).toBe(merged);

    await manager.retryPendingNotes();
    expect(await vault.readText('Renamed.md')).toBe(merged);
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe(merged);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash(merged));
    expect(await store.noteUploads()).toEqual([]);
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  });

  it('automatically reconciles a renamed file after repeated write-back failures', async () => {
    const { server, store, vault, manager, merged, release, retries } = await moveBeforeLegacyAck();
    release();
    await manager.retryPendingNotes();
    expect(vault.calls).toContainEqual({ method: 'processText', path: 'Note.md' });
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    const receipt = (await store.nodes())[0]!;
    await store.mutate({ putTreeNodes: [{ ...receipt, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
    const write = vi.spyOn(vault, 'processText').mockRejectedValueOnce(new Error('second write failed'));
    retries.fire();
    await waitFor(() => write.mock.calls.length === 1 && manager.ydoc(NOTE_ID) === null,
      'no scheduled retry after the first write-back failure', 1_000);
    expect(await vault.readText('Renamed.md')).toBe('hello local');
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toEqual([]);

    retries.fire(2_000);
    await waitFor(() => write.mock.calls.length === 2 && manager.ydoc(NOTE_ID) === null,
      'no scheduled retry after the second write-back failure', 1_000);
    expect(await vault.readText('Renamed.md')).toBe(merged);
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe(merged);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash(merged));
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('retries write-back after ordinary ingestion when the legacy log lacks the disk edit', async () => {
    const { server, store, vault } = await mixedLegacyNote();
    await store.compact(NOTE_ID, server.kapi.documents.get(NOTE_ID)!);
    await server.replaceText(NOTE_ID, 'remote hello');
    const write = vi.spyOn(vault, 'processText').mockRejectedValueOnce(new Error('file busy'));
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    expect(write).toHaveBeenCalledOnce();
    expect(await vault.readText('Note.md')).toBe('hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('remote hello local');
    expect(manager.pendingNoteIds().size).toBe(0);
    await manager.retryPendingNotes();
    expect(await vault.readText('Note.md')).toBe('remote hello local');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('remote hello local');
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('cannot bypass a rejected local receipt while the tree rename is delayed through retry', async () => {
    const { server, store, vault } = await mixedLegacyNote();
    const original = (await store.nodes())[0]!;
    const updates = await store.updates(NOTE_ID);
    await server.replaceText(NOTE_ID, 'remote hello');
    const mutate = store.mutate.bind(store);
    let rejected = false;
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (!rejected && (mutation.putNoteReceipts || mutation.appendUpdates)) {
        rejected = true;
        await vault.rename('Note.md', 'Renamed.md');
        const op = { op_id: 'receipt', type: 'rename' as const, node_id: NOTE_ID, name: 'Other.md', expected_revision: 1 };
        return mutate({ ...mutation, enqueueOps: [op, op] });
      }
      return mutate(mutation);
    });
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    expect(rejected).toBe(true);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    const afterFailure = await store.noteUploads();
    const log = await store.updates(NOTE_ID);
    expect((await store.nodes())[0]).toEqual(original);
    // The vault moved first. Give replay a full turn at the missing path.
    await manager.retryPendingNotes();
    const passes = vi.mocked(api.issuePasses).mock.calls.length;
    const pending = manager.pendingAccessText().get(NOTE_ID);
    await store.mutate({ putTreeNodes: [{ ...original, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
    await manager.retryPendingNotes();
    expect(await vault.readText('Renamed.md')).toBe('remote hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('remote hello local');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('remote hello local');
    expect(afterFailure).toEqual([]);
    expect(log).toEqual(updates);
    expect(passes).toBe(0);
    expect(pending).toBe('hello local');
    expect(checkpoint).toHaveBeenCalledOnce();
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash('remote hello local'));
    expect(await store.noteUploads()).toEqual([]);
    expect(manager.pendingNoteIds().size).toBe(0);
  });

  it('retries a rejected ordinary ingestion baseline after cleanup without repeating the local suffix', async () => {
    const { server, store, vault } = await mixedLegacyNote();
    const base = server.kapi.documents.get(NOTE_ID)!;
    await store.compact(NOTE_ID, base);
    await server.replaceText(NOTE_ID, 'remote hello');
    const mutate = store.mutate.bind(store);
    let rejected = false;
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (!rejected && (mutation.putNodes?.[0]?.diskBaseline || mutation.appendUpdates)) {
        rejected = true;
        const op = { op_id: 'ingest', type: 'rename' as const, node_id: NOTE_ID, name: 'Other.md', expected_revision: 1 };
        return mutate({ ...mutation, enqueueOps: [op, op] });
      }
      return mutate(mutation);
    });
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    expect(rejected).toBe(true);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect((await store.nodes())[0]!.diskBaseline).toEqual(base);
    const log = await persistedText(store, NOTE_ID);
    const uploads = await store.noteUploads();
    const pending = manager.pendingAccessText().get(NOTE_ID);
    await manager.retryPendingNotes();
    expect(await vault.readText('Note.md')).toBe('remote hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('remote hello local');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('remote hello local');
    expect(log).toBe('remote hello');
    expect(uploads).toEqual([]);
    expect(pending).toBe('hello local');
    expect(checkpoint).toHaveBeenCalledOnce();
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash('remote hello local'));
    expect(await store.noteUploads()).toEqual([]);
    expect(manager.pendingNoteIds().size).toBe(0);
  });

  it('resumes closed-note write-back after a network reset during the checkpoint', async () => {
    const { server, store, vault } = await mixedLegacyNote();
    const gate = deferred<void>();
    const acknowledge = store.acknowledgeNote.bind(store);
    const checkpoint = vi.spyOn(store, 'acknowledgeNote').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return acknowledge(...args);
    });
    let ack!: ReturnType<typeof holdAcks>;
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => {
      ack ??= holdAcks(provider);
    });
    const merged = 'remote hello local';
    try {
      await waitFor(() => ack?.replies.mock.calls.length === 1, 'missing legacy acknowledgement');
      await server.replaceText(NOTE_ID, merged);
      await waitFor(() => manager.ydoc(NOTE_ID)?.getText('content').toString() === merged, 'missing remote edit');
      ack.release();
      await waitFor(() => checkpoint.mock.calls.length === 1, 'missing checkpoint');
      manager.resetNetwork();
    } finally {
      gate.resolve();
    }
    await manager.retryPendingNotes();
    expect(await checkpoint.mock.results[0]!.value).toBe(true);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(await store.noteUploads()).toEqual([]);
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(await vault.readText('Note.md')).toBe('hello local');
    await manager.resume([]);
    await manager.retryPendingNotes();
    expect(await vault.readText('Note.md')).toBe(merged);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash(merged));
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe(merged);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  });

  it.each(['retry', 'restart'])('retries a delayed tree rename during legacy acknowledgement (%s)', async (mode) => {
    const { server, store, vault, diskState, manager, merged, original, release } = await moveBeforeLegacyAck();
    release();
    await manager.retryPendingNotes();
    expect(vault.calls).toContainEqual({ method: 'processText', path: 'Note.md' });
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(await vault.readText('Renamed.md')).toBe('hello local');

    const receipt = (await store.nodes())[0]!;
    if (mode === 'restart') await manager.dispose();
    const node = mode === 'restart' ? original : receipt;
    await store.mutate({ putTreeNodes: [{ ...node, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
    const observed: string[] = [];
    const next = mode === 'restart' ? makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined,
      undefined, undefined, () => observed.push(...next.pendingNoteIds())).manager : manager;
    await next.retryPendingNotes();
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(await vault.readText('Renamed.md')).toBe(merged);
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe(merged);
    expect(receipt).toMatchObject({ diskBaseline: diskState, syncedSha256: await hash('hello local') });
    expect((await store.nodes())[0]).toMatchObject({ path: 'Renamed.md', revision: 2, syncedSha256: await hash(merged) });
    expect(observed).toEqual([]);
    expect(next.pendingNoteIds().size).toBe(0);
    expect(next.ydoc(NOTE_ID)).toBeNull();
  });

  it.each(['none', 'local', 'write-back'])('keeps a racing tree rename at the local receipt (failure: %s)', async (failure) => {
    const { server, store, vault, diskState } = await mixedLegacyNote();
    const original = (await store.nodes())[0]!;
    const merged = 'remote hello local';
    await server.replaceText(NOTE_ID, 'remote hello');
    const mutate = store.mutate.bind(store);
    let receipts = 0;
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.putNoteReceipts) {
        if (++receipts === 1) {
          await vault.rename('Note.md', 'Renamed.md');
          await mutate({ putTreeNodes: [{ ...original, name: 'Renamed.md', path: 'Renamed.md', revision: 2 }] });
          if (failure === 'local') throw new Error('local receipt failed');
        } else if (failure === 'write-back' && receipts === 2) throw new Error('write-back receipt failed');
      }
      await mutate(mutation);
    });
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    if (failure === 'local') {
      expect(api.issuePasses).not.toHaveBeenCalled();
      expect(manager.ydoc(NOTE_ID)).toBeNull();
      expect(manager.pendingNoteIds()).toEqual(new Set([NOTE_ID]));
      expect(await store.noteUploads()).toEqual([]);
      expect((await store.nodes())[0]!.diskBaseline).toEqual(original.diskBaseline);
      await manager.retryPendingNotes();
    }
    expect((await store.nodes())[0]).toMatchObject({ path: 'Renamed.md', revision: 2 });
    expect(vault.calls).toContainEqual({ method: 'processText', path: 'Renamed.md' });
    expect(await vault.readText('Renamed.md')).toBe(merged);
    if (failure === 'write-back') {
      expect((await store.nodes())[0]!.diskBaseline).toEqual(diskState);
      expect(manager.ydoc(NOTE_ID)).toBeNull();
      await manager.retryPendingNotes();
    }
    expect(await persistedText(store, NOTE_ID)).toBe(merged);
    expect(await vault.readText('Renamed.md')).toBe(merged);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash(merged));
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe(merged);
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('frees a replay slot on revocation during legacy acknowledgement without a relay reply', async () => {
    const { server, store, vault, diskState } = await mixedLegacyNote();
    const queued = '5'.repeat(32);
    const others = ['2'.repeat(32), '3'.repeat(32), '4'.repeat(32), queued];
    for (const id of others) {
      server.kapi.documents.set(id, encodedText(''));
      await vault.createTextFile(id + '.md', id);
      await putNote(store, vault, id, id + '.md');
      await store.appendUpdate(id, encodedText(id), id);
    }
    const held = new Map<string, ReturnType<typeof holdAcks>>();
    let legacy!: HocuspocusProvider;
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID, ...others], 300, (provider) => {
      const id = provider.configuration.name;
      if (id === NOTE_ID) legacy = provider;
      if (id !== queued) held.set(id, holdAcks(provider));
    });
    await waitFor(() => held.size === 4 && [...held.values()].every((ack) => ack.replies.mock.calls.length > 0),
      'replay slots did not fill');
    expect(manager.ydoc(queued)).toBeNull();
    expect(manager.pendingNoteIds().has(queued)).toBe(true);
    legacy.receiveStateless(JSON.stringify({ type: 'akashic-close', code: 4403, reason: 'access-revoked' }));
    await waitFor(() => !manager.pendingNoteIds().has(queued), 'revocation did not free a replay slot', 1_000);
    expect(server.liveText(queued) ?? server.kapi.text(queued)).toBe(queued);
    expect(hasProviderFor(sockets[0]!, NOTE_ID)).toBe(false);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
    expect((await store.nodes())[0]!.diskBaseline).toEqual(diskState);
    expect(await store.noteUploads()).toContainEqual({ nodeId: NOTE_ID, uploadId: expect.any(String) });
  });

  it('retries a failed legacy receipt and its generation together before opening a provider', async () => {
    const { server, store, vault, syncedSha256 } = await mixedLegacyNote();
    const { manager, sockets, api } = makeManager(server, store, vault, [NOTE_ID]);
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const mutate = store.mutate.bind(store);
    let first = true;
    let submitted: string | undefined;
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (first && mutation.putNoteReceipts) {
        first = false;
        throw new Error('receipt failed');
      }
      if (mutation.putNoteReceipts && mutation.appendUpdates) submitted = mutation.appendUpdates[0]!.uploadId;
      await mutate(mutation);
    });
    await manager.retryPendingNotes();
    expect(api.issuePasses).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(await store.noteUploads()).toEqual([]);
    expect((await store.nodes())[0]!.syncedSha256).toBe(syncedSha256);
    await manager.retryPendingNotes();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(submitted).toBeDefined();
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(NOTE_ID, submitted);
    expect(await store.noteUploads()).toEqual([]);
    expect((await store.nodes())[0]!.syncedSha256).toBe(await hash('hello local'));
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
  });

  it('recovers a pending upload after the first live attachment fails without a detach or reopen', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'offline' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('offline'), 'a'.repeat(32));
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockRejectedValueOnce(new Error('offline'));
    await expect(manager.attach(NOTE_ID, 'live')).rejects.toThrow('offline');
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    await waitFor(() => manager.pendingNoteIds().size === 0, 'failed live attachment suppressed retry');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('offline');
    expect(await store.noteUploads()).toEqual([]);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'failed live attachment retained ownership');
  });

  it('isolates an inventory read failure and retries that note after the file becomes readable', async () => {
    const server = await serverWith([[NOTE_ID, ''], [OTHER_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello', 'Other.md': 'other' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await putNote(store, vault, OTHER_ID, 'Other.md');
    const syncedSha256 = await hash('hello');
    await store.mutate({ putNodes: (await store.nodes()).map((node) => ({ ...node, syncedSha256 })) });
    await store.appendUpdate(NOTE_ID, encodedText('hello'));
    const read = vault.readText.bind(vault);
    const failure = vi.spyOn(vault, 'readText').mockImplementation(async (path) => {
      if (path === 'Note.md') throw new Error('file busy');
      return read(path);
    });
    const { manager } = makeManager(server, store, vault, [NOTE_ID, OTHER_ID]);
    const other = await manager.attach(OTHER_ID, 'live');
    expect(other.getText('content').toString()).toBe('other');
    expect(server.liveText(OTHER_ID)).toBe('other');
    expect(manager.getStatusSummary().failures).toEqual([
      { nodeId: NOTE_ID, kind: 'persistence', error: 'file busy' },
    ]);
    failure.mockRestore();
    await waitFor(() => (server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)) === 'hello',
      'inventory did not recover');
    expect(manager.getStatusSummary().failures).toEqual([]);
  });

  it('replays a closed durable upload after deletion of the placement top without recreating it', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Shared/Note.md': 'offline' });
    await putNote(store, vault, NOTE_ID, 'Shared/Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('offline'), 'a'.repeat(32));
    await vault.trash('Shared');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.retryPendingNotes();
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('offline');
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toEqual([]);
    expect(await vault.list()).toEqual([]);
    expect(vault.calls.some(({ method }) => method === 'processText' || method.startsWith('create'))).toBe(false);
  });

  it('bounds concurrent pass requests when backoff timers fire together', async () => {
    const ids = Array.from({ length: 9 }, (_, index) => String(index + 1).repeat(32));
    const server = await serverWith(ids.map((id) => [id, ''] as const));
    const store = await makeStore();
    const vault = new MemoryVault(Object.fromEntries(ids.map((id) => [id + '.md', id])));
    for (const id of ids) {
      await putNote(store, vault, id, id + '.md');
      await store.appendUpdate(id, encodedText(id), id);
    }
    const retries = manualRetries();
    const { manager, api } = makeManager(server, store, vault, ids, 300, undefined, undefined,
      undefined, undefined, undefined, retries.scheduler);
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockRejectedValue(new Error('offline'));
    await manager.retryPendingNotes();
    expect(manager.pendingNoteIds().size).toBe(ids.length);
    let concurrent = 0;
    let peak = 0;
    vi.mocked(api.issuePasses).mockImplementation(async (batch) => {
      peak = Math.max(peak, ++concurrent);
      await delay(50);
      concurrent--;
      return issue(batch);
    });
    retries.fire();
    await waitFor(() => manager.pendingNoteIds().size === 0, 'scheduled retries did not finish');
    expect(peak).toBeLessThanOrEqual(4);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('an editor update stays pending after local persistence until the relay acknowledges it', async () => {
    const { manager, store, doc, provider } = await editorFixture();
    const ack = holdAcks(provider);
    doc.getText('content').insert(5, ' local');
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
    await waitFor(() => ack.replies.mock.calls.length === 1, 'edit did not reach relay');
    expect(manager.getStatusSummary().pendingUpdates).toBe(0);
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(await store.noteUploads()).toHaveLength(1);
    ack.release();
    await waitFor(() => !manager.pendingNoteIds().has(NOTE_ID), 'ack did not settle');
    expect(await store.noteUploads()).toEqual([]);
    expect(manager.pendingAccessText().size).toBe(0);
  });

  it('commits a detached editor snapshot with its baseline and stale file marker', async () => {
    const { manager, doc, store, vault, provider } = await editorFixture();
    const baseline = new Y.Doc();
    const before = Y.encodeStateAsUpdate(doc);
    Y.applyUpdate(baseline, before);
    // Keep an editor identity that the destination has not received yet.
    baseline.getText('content').insert(5, ' type');
    const detached = Y.encodeStateAsUpdate(baseline);
    const ack = holdAcks(provider);
    const write = vi.spyOn(store, 'mutate').mockRejectedValueOnce(new Error('snapshot failed'));
    await expect(manager.ingestDisk(NOTE_ID, 'hello typed', baseline)).rejects.toThrow('snapshot failed');
    expect(Y.encodeStateAsUpdate(baseline)).toEqual(detached);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    expect(await persistedText(store, NOTE_ID)).toBe('hello');
    expect((await store.nodes())[0]!.fileBehind).toBeUndefined();
    expect(await store.noteUploads()).toEqual([]);
    await manager.ingestDisk(NOTE_ID, 'hello typed', baseline);
    await waitFor(() => ack.replies.mock.calls.length === 1, 'missing snapshot acknowledgement');
    const [upload] = await store.noteUploads();
    expect(upload?.nodeId).toBe(NOTE_ID);
    expect(write.mock.calls[1]![0]).toMatchObject({
      appendUpdates: [upload],
      putNodes: [{ diskBaseline: Y.encodeStateAsUpdate(baseline), fileBehind: [await hash('hello')] }],
    });
    expect(await vault.readText('Note.md')).toBe('hello');
    expect(await persistedText(store, NOTE_ID)).toBe('hello typed');
    expect(doc.getText('content').toString()).toBe('hello typed');
    expect(Y.encodeStateAsUpdate(doc)).toEqual(Y.encodeStateAsUpdate(baseline));
    ack.release();
    await waitFor(() => manager.pendingNoteIds().size === 0, 'snapshot did not settle');
    baseline.destroy();
  });

  it('a received-only update never becomes pending', async () => {
    const { server, store, vault, manager, doc, pending } = await editorFixture();
    const remote = await openRaw(server, NOTE_ID);
    try {
      remote.document.getText('content').insert(5, ' remote');
      await waitFor(() => doc.getText('content').toString() === 'hello remote', 'remote update missing');
      await manager.writeBack(NOTE_ID);
      await manager.ingestDisk(NOTE_ID);
      expect(await vault.readText('Note.md')).toBe('hello remote');
      expect((await store.updates(NOTE_ID)).length).toBeGreaterThan(0);
      expect(await store.noteUploads()).toEqual([]);
      expect(pending).not.toContain(true);
      expect(manager.pendingAccessText().size).toBe(0);
    } finally {
      remote.provider.destroy();
    }
  });

  it.each(['current', 'retired', 'failed write'])('ack A with B waiting for append leaves B pending (%s)', async (mode) => {
    const { manager, doc, store, provider, socket, pending } = await editorFixture();
    const ack = holdAcks(provider);
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    doc.getText('content').insert(5, ' A');
    await waitFor(() => ack.replies.mock.calls.length === 1, 'missing A reply');
    const [a] = await store.noteUploads();
    const gate = deferred<void>();
    const append = store.appendUpdate.bind(store);
    const blocked = vi.spyOn(store, 'appendUpdate').mockImplementationOnce(async (...args) => {
      await gate.promise;
      await append(...args);
    });
    pending.length = 0;
    doc.getText('content').insert(7, ' B');
    try {
      expect(blocked).toHaveBeenCalledOnce();
      if (mode === 'retired') {
        manager.resetNetwork();
        provider.configuration.onUnsyncedChanges({ number: 0 });
        await delay(10);
        expect(checkpoint).not.toHaveBeenCalled();
        expect(await store.noteUploads()).toEqual([a]);
      } else {
        if (mode === 'failed write') checkpoint.mockRejectedValueOnce(new Error('checkpoint failed'));
        ack.release();
        await waitFor(() => checkpoint.mock.calls.length === 1, 'A was not checkpointed');
        expect(checkpoint).toHaveBeenCalledWith(NOTE_ID, a!.uploadId);
        expect(await store.noteUploads()).toEqual(mode === 'current' ? [] : [a]);
      }
      expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
      expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello A B');
    } finally {
      gate.resolve();
    }
    await waitFor(() => manager.getStatusSummary().pendingUpdates === 0, 'B did not persist');
    const [b] = await store.noteUploads();
    expect(b!.uploadId).not.toBe(a!.uploadId);
    if (mode === 'retired') {
      const attach = socket.attach.bind(socket);
      let next!: ReturnType<typeof holdAcks>;
      socket.attach = (current) => { next = holdAcks(current); attach(current); };
      await manager.resume([NOTE_ID]);
      await waitFor(() => next.replies.mock.calls.length === 1, 'missing replacement reply');
      provider.configuration.onUnsyncedChanges({ number: 0 });
      expect(await store.noteUploads()).toEqual([b]);
      expect(pending).not.toContain(false);
      next.release();
    } else {
      await waitFor(() => ack.replies.mock.calls.length === 2, 'missing B reply');
      expect(pending).not.toContain(false);
      ack.release();
    }
    await waitFor(() => !manager.pendingNoteIds().has(NOTE_ID), 'B did not settle');
    expect(checkpoint).toHaveBeenLastCalledWith(NOTE_ID, b!.uploadId);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('retries a failed acknowledgement checkpoint without another edit', async () => {
    const { manager, doc, store } = await editorFixture();
    const checkpoint = vi.spyOn(store, 'acknowledgeNote').mockRejectedValueOnce(new Error('write failed'));
    doc.getText('content').insert(5, ' A');
    await waitFor(() => checkpoint.mock.calls.length === 1, 'missing checkpoint');
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(await store.noteUploads()).toHaveLength(1);
    await waitFor(() => !manager.pendingNoteIds().has(NOTE_ID), 'checkpoint was not retried');
    expect(checkpoint.mock.calls[1]).toEqual(checkpoint.mock.calls[0]);
    expect(await store.noteUploads()).toEqual([]);
  });

  it('a delayed checkpoint for A cannot delete or hide a durable B', async () => {
    const { manager, store, doc, provider, pending } = await editorFixture();
    const ack = holdAcks(provider);
    const gate = deferred<void>();
    const acknowledge = store.acknowledgeNote.bind(store);
    const checkpoint = vi.spyOn(store, 'acknowledgeNote').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return acknowledge(...args);
    });
    pending.length = 0;
    doc.getText('content').insert(5, ' A');
    await waitFor(() => ack.replies.mock.calls.length === 1, 'missing A reply');
    ack.release();
    await waitFor(() => checkpoint.mock.calls.length === 1, 'missing A checkpoint');
    doc.getText('content').insert(7, ' B');
    await waitFor(() => ack.replies.mock.calls.length === 2, 'missing B reply');
    const [b] = await store.noteUploads();
    gate.resolve();
    expect(await checkpoint.mock.results[0]!.value).toBe(false);
    expect(await store.noteUploads()).toEqual([b]);
    expect(pending).not.toContain(false);
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    ack.release();
    await waitFor(() => manager.pendingNoteIds().size === 0, 'B did not settle');
    expect(await store.noteUploads()).toEqual([]);
  });

  it('a received write-back interrupted before its disk receipt stays quiet on restart', async () => {
    const { manager, vault, store, doc, server } = await editorFixture();
    await manager.writeBack(NOTE_ID);
    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(() => doc.getText('content').toString() === 'hello remote', 'missing remote edit');
    vi.spyOn(store, 'mutate').mockRejectedValueOnce(new Error('interrupted receipt'));
    await expect(manager.writeBack(NOTE_ID)).rejects.toThrow('interrupted receipt');
    await manager.dispose();
    const observed: string[] = [];
    const next = makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined, undefined, undefined,
      () => observed.push(...next.manager.pendingNoteIds()));
    await next.manager.attach(NOTE_ID, 'live');
    await next.manager.writeBack(NOTE_ID);
    expect(observed).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    expect(await vault.readText('Note.md')).toBe('hello remote');
  });

  it.each([true, false])('an empty disk file is a local deletion only after download (incoming: %s)', async (incoming) => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': '' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.mutate({
      putNodes: [{ ...(await store.nodes())[0]!, syncedSha256: await hash('hello') }],
      putPendingHooks: incoming ? [{ nodeId: NOTE_ID, kind: 'noteChangedRemotely' }] : [],
    });
    const observed: string[] = [];
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined, undefined, undefined,
      () => observed.push(...manager.pendingNoteIds()));
    if (incoming) {
      await manager.noteChangedRemotely([NOTE_ID]);
      expect(observed).toEqual([]);
      expect(await vault.readText('Note.md')).toBe('hello');
    } else {
      const doc = await manager.attach(NOTE_ID, 'live');
      expect(observed).toContain(NOTE_ID);
      expect(doc.getText('content').toString()).toBe('');
      expect(server.liveText(NOTE_ID)).toBe('');
    }
    expect(await store.noteUploads()).toEqual([]);
  });

  it('retries a closed note once across concurrent requests and retires its provider on hand-over', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('hello'), 'a'.repeat(32));
    let current!: HocuspocusProvider;
    let ack!: ReturnType<typeof holdAcks>;
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 300, (provider) => {
      current = provider;
      provider.configuration.onUnsyncedChanges({ number: 0 });
      ack = holdAcks(provider);
    });
    const retries = Promise.all([manager.retryPendingNotes(), manager.retryPendingNotes()]);
    await waitFor(() => ack?.replies.mock.calls.length === 1 && current.synced, 'missing initial exchange');
    expect(api.issuePasses).toHaveBeenCalledOnce();
    expect(await store.noteUploads()).toHaveLength(1);
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello');
    await manager.handOver([NOTE_ID]);
    current.configuration.onUnsyncedChanges({ number: 0 });
    await retries;
    await manager.retryPendingNotes();
    expect(api.issuePasses).toHaveBeenCalledOnce();
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(await store.noteUploads()).toHaveLength(1);
  });

  it('a blocked startup pass cannot hold disposal or issue a late upload', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('hello'), 'a'.repeat(32));
    const gate = deferred<void>();
    const { manager, api, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockImplementation(async (ids) => { await gate.promise; return issue(ids); });
    await waitFor(() => vi.mocked(api.issuePasses).mock.calls.length === 1, 'startup never requested a pass');
    try {
      await expect(Promise.race([manager.dispose().then(() => 'disposed'), delay(500).then(() => 'blocked')]))
        .resolves.toBe('disposed');
    } finally {
      gate.resolve();
    }
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(await store.noteUploads()).toHaveLength(1);
    expect(sockets).toHaveLength(0);
  });

  it('an offline disk difference is visible before connect completes', async () => {
    const server = await serverWith([[NOTE_ID, 'hello'], [OTHER_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'other', 'Other.md': 'other' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await putNote(store, vault, OTHER_ID, 'Other.md');
    const syncedSha256 = await hash('hello');
    await store.mutate({ putNodes: (await store.nodes()).map((node) => ({ ...node, syncedSha256 })) });
    const local: string[] = [];
    const mutate = store.mutate.bind(store);
    vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      for (const { nodeId, uploadId } of mutation.appendUpdates ?? []) {
        if (uploadId !== undefined) local.push(nodeId);
      }
      await mutate(mutation);
    });
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const gate = deferred<void>();
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID, OTHER_ID]);
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockImplementation(async (ids) => { await gate.promise; return issue(ids); });
    try {
      await waitFor(() => vi.mocked(api.issuePasses).mock.calls.length > 0, 'startup did not request a pass');
      expect(manager.pendingNoteIds()).toEqual(new Set([NOTE_ID, OTHER_ID]));
      expect(manager.pendingAccessText().get(OTHER_ID)).toBe('other');
    } finally {
      gate.resolve();
    }
    await waitFor(() => manager.pendingNoteIds().size === 0, 'offline edits did not settle');
    expect(local.sort()).toEqual([NOTE_ID, OTHER_ID]);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(await persistedText(store, NOTE_ID)).toBe('other');
    expect(await persistedText(store, OTHER_ID)).toBe('other');
  });

  it.each([
    ['matching', 'hello', 0],
    ['changed', 'other', 1],
    ['actual file', 'old', 0],
    ['earlier snapshot', 'earlier', 0],
  ] as const)('legacy logs are quiet unless disk differs from the synced baseline (%s)', async (kind, disk, count) => {
    const server = await serverWith([[NOTE_ID, 'hello'], [OTHER_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': disk, 'Other.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await putNote(store, vault, OTHER_ID, 'Other.md');
    const fileBehind = await Promise.all([hash('old'), hash('earlier')]);
    const syncedSha256 = await hash('hello');
    for (const node of await store.nodes()) {
      const base = server.kapi.documents.get(node.id)!;
      await store.mutate({ putNodes: [{ ...node, syncedSha256, diskBaseline: base,
        fileBehind: node.id === NOTE_ID && fileBehind.includes(await hash(disk)) ? fileBehind : undefined }] });
      await store.appendUpdate(node.id, base);
    }
    const mixed = new Y.Doc();
    Y.applyUpdate(mixed, server.kapi.documents.get(OTHER_ID)!);
    const before = Y.encodeStateVector(mixed);
    mixed.getText('content').insert(5, ' local');
    await store.appendUpdate(OTHER_ID, Y.encodeStateAsUpdate(mixed, before));
    mixed.destroy();
    const gate = deferred<void>();
    const observed: string[] = [];
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID, OTHER_ID], 300, undefined, undefined,
      undefined, undefined, () => observed.push(...manager.pendingNoteIds()));
    const issue = vi.mocked(api.issuePasses).getMockImplementation()!;
    vi.mocked(api.issuePasses).mockImplementation(async (ids) => { await gate.promise; return issue(ids); });
    try {
      await waitFor(() => vi.mocked(api.issuePasses).mock.calls.length > 0, 'first online sync never started');
      expect(manager.pendingNoteIds().size).toBe(count);
      expect(await store.noteUploads()).toEqual([]);
    } finally {
      gate.resolve();
    }
    await waitFor(() => (server.liveText(OTHER_ID) ?? server.kapi.text(OTHER_ID)) === 'hello local',
      'the mixed log was not re-sent without a disk difference');
    await waitFor(() => manager.pendingNoteIds().size === 0, 'disk change did not settle');
    expect(observed).not.toContain(OTHER_ID);
    if (kind !== 'changed') expect(observed).not.toContain(NOTE_ID);
    if (kind === 'matching') {
      await manager.retryPendingNotes();
      await manager.dispose();
      const next = makeManager(server, store, vault, [NOTE_ID, OTHER_ID]);
      await next.manager.retryPendingNotes();
      expect(next.api.issuePasses).not.toHaveBeenCalled();
    }
  });

  it('reopening neither the note nor its editor is required for pending work to retry', async () => {
    const { server, store, vault, manager, socket, doc, provider } = await editorFixture();
    socket.disconnect();
    await waitFor(() => !provider.synced, 'provider did not disconnect');
    doc.getText('content').insert(5, ' offline');
    manager.detach(NOTE_ID);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'closed editor was not released');
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    await manager.dispose();
    expect(await store.noteUploads()).toHaveLength(1);
    const next = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(next.api.issuePasses).mockRejectedValueOnce(new Error('still offline'));
    await waitFor(() => next.manager.pendingNoteIds().has(NOTE_ID), 'restart missed the generation');
    await waitFor(() => (server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)) === 'hello offline',
      'closed note did not retry');
    await waitFor(() => next.manager.pendingNoteIds().size === 0, 'restart did not checkpoint the replay');
    expect(await store.noteUploads()).toEqual([]);
  });

  it('keeps a pending edit through an offline replay when only the synced hash identifies the file', async () => {
    const { server, store, vault, diskState, syncedSha256 } = await mixedLegacyNote();
    await vault.writeText('Note.md', 'hello');
    const original = (await store.nodes())[0]!;
    await store.mutate({
      putNodes: [{ ...original, syncedSha256, diskBaseline: undefined }],
      appendUpdates: [{ nodeId: NOTE_ID, update: diskState, uploadId: NOTE_ID }],
    });
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockRejectedValueOnce(new Error('offline'));
    await manager.retryPendingNotes();
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello local');
    expect(await vault.readText('Note.md')).toBe('hello');
    await manager.retryPendingNotes();
    expect(await vault.readText('Note.md')).toBe('hello local');
    expect(await persistedText(store, NOTE_ID)).toBe('hello local');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello local');
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(NOTE_ID, NOTE_ID);
    expect(manager.pendingNoteIds().size).toBe(0);
  });
});

describe('DocManager', () => {
  it.each([false, true])('restore creates durable text before a failed follow-up write (editor open: %s)', async (open) => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, server.kapi.documents.get(NOTE_ID)!);
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    manager.isOpenInEditor = () => open;
    await vault.trash('Note.md');
    vi.spyOn(vault, 'processText').mockRejectedValueOnce(new Error('write interrupted'));

    await expect(manager.restoreSynced(NOTE_ID)).rejects.toThrow('write interrupted');

    expect(await vault.readText('Note.md')).toBe('hello');
    expect(vault.calls.filter((call) => call.method === 'createEmptyFile')).toEqual([]);
    await manager.restoreSynced(NOTE_ID);
    expect(await vault.readText('Note.md')).toBe('hello');
  });

  async function viewerFixture() {
    const server = await serverWith([[NOTE_ID, 'shared']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'shared' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const nodes = new Map((await store.nodes()).map((node) => [node.id, node]));
    const gate = new RoleGate({ adapter: vault, store, notice: () => undefined,
      clock: { now: () => 0 }, tree: { trackedNodes: () => nodes, restore: async () => undefined } });
    await gate.initialize({ serviceUrl: server.url, vaultId: 'a'.repeat(32), userId: 'b'.repeat(32),
      vaultName: 'Shared', boundAt: 0, role: 'viewer' });
    return { server, store, vault, gate };
  }

  it('shared 4403 defers to the monitor and reconnects when access is unchanged', async () => {
    const f = await viewerFixture();
    const check = vi.fn<CheckAccess>(async () => 'unchanged');
    const { manager, api } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate, check);
    await manager.attach(NOTE_ID, 'live');
    const before = vi.mocked(api.issuePasses).mock.calls.length;
    await f.server.kick('user_vault', `${'b'.repeat(32)}:${'1'.repeat(32)}`);
    await waitFor(() => check.mock.calls.length > 0 && vi.mocked(api.issuePasses).mock.calls.length > before,
      'shared kick did not recheck access and renew');
    expect(check).toHaveBeenCalledWith('kick');
    expect(manager.getStatusSummary().failures).toEqual([]);
  });

  it('viewer startup rescues changed disk text without applying it to Yjs', async () => {
    const f = await viewerFixture();
    await f.vault.writeText('Note.md', 'private startup');
    const { manager } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    const document = await manager.attach(NOTE_ID, 'live');
    expect(document.getText('content').toString()).toBe('shared');
    expect(f.server.liveText(NOTE_ID)).toBe('shared');
    expect(await f.vault.readText('Note.md')).toBe('shared');
    const copies = (await f.vault.list()).filter((entry) => entry.kind === 'file'
      && f.gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(1);
    expect(await f.vault.readText(copies[0]!.path)).toBe('private startup');
  });

  it('a handed-over editor baseline still obeys the viewer write gate', async () => {
    const f = await viewerFixture();
    const { manager } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    const document = await manager.attach(NOTE_ID, 'live');
    const baseline = new Y.Doc(); Y.applyUpdate(baseline, Y.encodeStateAsUpdate(document));
    await manager.ingestDisk(NOTE_ID, 'private typing during handover', baseline);
    expect(document.getText('content').toString()).toBe('shared');
    expect(f.server.liveText(NOTE_ID)).toBe('shared');
    const copies = (await f.vault.list()).filter((entry) => entry.kind === 'file' &&
      f.gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(1);
    expect(await f.vault.readText(copies[0]!.path)).toBe('private typing during handover');
    baseline.destroy();
  });

  it('viewer local creation replay with no stored updates preserves text and leaves Yjs unchanged', async () => {
    const f = await viewerFixture();
    f.server.kapi.documents.set(NOTE_ID, encodedText(''));
    await f.vault.writeText('Note.md', 'private creation');
    await putNote(f.store, f.vault, NOTE_ID, 'Note.md');
    expect(await f.store.updates(NOTE_ID)).toEqual([]);
    const { manager } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    await manager.noteCreatedLocally(NOTE_ID);
    expect(Y.encodeStateAsUpdate(manager.ydoc(NOTE_ID)!)).toEqual(encodedText(''));
    expect(await f.store.updates(NOTE_ID)).toEqual([]);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('');
    expect(await f.vault.readText('Note.md')).toBe('');
    const copies = (await f.vault.list()).filter((entry) => entry.kind === 'file'
      && f.gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(1);
    expect(await f.vault.readText(copies[0]!.path)).toBe('private creation');
  });

  it('viewer write-back rescues racing disk text before restoring synced Yjs text', async () => {
    const f = await viewerFixture();
    const { manager } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    const document = await manager.attach(NOTE_ID, 'live');
    const updates = vi.fn();
    document.on('update', updates);
    const process = f.vault.processText.bind(f.vault);
    vi.spyOn(f.vault, 'processText').mockImplementationOnce(async (path, fn) => {
      await f.vault.writeText(path, 'racing private text');
      await process(path, fn);
      expect(await f.vault.readText(path)).toBe('racing private text');
    });
    await manager.writeBack(NOTE_ID);
    expect(document.getText('content').toString()).toBe('shared');
    expect(updates).not.toHaveBeenCalled();
    expect(f.server.liveText(NOTE_ID)).toBe('shared');
    expect(await f.vault.readText('Note.md')).toBe('shared');
    const copies = (await f.vault.list()).filter((entry) => entry.kind === 'file'
      && f.gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(1);
    expect(await f.vault.readText(copies[0]!.path)).toBe('racing private text');
  });

  it('viewer rescue failure leaves racing disk content intact', async () => {
    const f = await viewerFixture();
    const { manager } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    const document = await manager.attach(NOTE_ID, 'live');
    await f.vault.writeText('Note.md', 'must survive');
    vi.spyOn(f.gate, 'rescue').mockRejectedValueOnce(new Error('disk full'));
    await expect(manager.writeBack(NOTE_ID)).rejects.toThrow('disk full');
    expect(await f.vault.readText('Note.md')).toBe('must survive');
    expect(document.getText('content').toString()).toBe('shared');
  });

  it('viewer startup and deletion restore durable synced text without a network connection', async () => {
    const f = await viewerFixture();
    await f.store.appendUpdate(NOTE_ID, encodedText('shared'));
    await f.vault.writeText('Note.md', 'private offline');
    const { manager, api } = makeManager(f.server, f.store, f.vault, [NOTE_ID], 300, undefined, f.gate);
    vi.mocked(api.issuePasses).mockRejectedValue(new Error('offline'));
    await manager.restoreSynced(NOTE_ID);
    expect(await f.vault.readText('Note.md')).toBe('shared');
    await f.vault.trash('Note.md');
    await manager.restoreSynced(NOTE_ID);
    expect(await f.vault.readText('Note.md')).toBe('shared');
    expect(api.issuePasses).not.toHaveBeenCalled();
    const copies = (await f.vault.list()).filter((entry) => entry.kind === 'file'
      && f.gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(1);
    expect(await f.vault.readText(copies[0]!.path)).toBe('private offline');
  });
  it('adopting server state for an identical file leaves the text unchanged', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.noteChangedRemotely([NOTE_ID]);

    expect(server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await vault.readText('Note.md')).toBe('hello');
    const persisted = await persistedText(store, NOTE_ID);
    expect(persisted).toBe('hello');
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  });

  it('uses a fresh transport for an edit after a changed hook releases the last provider', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': '' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.noteChangedRemotely([NOTE_ID]);

    expect(await vault.readText('Note.md')).toBe('hello');
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.shouldConnect).toBe(false);

    await vault.writeText('Note.md', 'hello after restore');
    await manager.ingestDisk(NOTE_ID, 'hello after restore');

    expect(sockets).toHaveLength(2);
    await waitFor(
      () => (server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)) === 'hello after restore',
      'fresh transport did not deliver the post-restore edit',
    );
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello after restore');
  });

  it('a note synced again right after its release ignores the released provider\'s late replies on the shared socket', async () => {
    // H1: replies to a released provider (its update acknowledgement, the answer to its Close) arrive after the
    // next provider for the same note has attached to the shared socket. They must not reach that provider.
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': '' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const socket = latencySocket(server.url, 50);
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, undefined, undefined, undefined, socket);

    await manager.noteChangedRemotely([NOTE_ID]);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(socket.configuration.providerMap.size).toBe(0);
    await server.replaceText(NOTE_ID, 'hello again');

    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      manager.noteChangedRemotely([NOTE_ID]).then(() => 'synced'),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve('hung'), 3_000); }),
    ]).finally(() => clearTimeout(timer));

    expect(outcome).toBe('synced');
    expect(await vault.readText('Note.md')).toBe('hello again');
  });

  it('a locally created note initializes its Yjs history exactly once', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.noteCreatedLocally(NOTE_ID);
    await manager.noteCreatedLocally(NOTE_ID);
    await manager.attach(NOTE_ID, 'once');

    expect(await persistedText(store, NOTE_ID)).toBe('hello');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('ingests a disk file whose metadata changed while the plugin was stopped', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await vault.writeText('Note.md', 'local abc');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    const document = await manager.attach(NOTE_ID, 'live');

    expect(document.getText('content').toString()).toBe('local abc');
    expect(server.liveText(NOTE_ID)).toBe('local abc');
  });

  it('write-back followed by its modify event produces no Yjs update', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    await manager.writeBack(NOTE_ID);
    const echoedText = await vault.readText('Note.md');
    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(
      () => document.getText('content').toString() === 'hello remote',
      'remote edit did not reach the manager',
    );
    let updates = 0;
    document.on('update', () => { updates += 1; });

    await manager.ingestDisk(NOTE_ID, echoedText);

    expect(document.getText('content').toString()).toBe('hello remote');
    expect(updates).toBe(0);
  });

  it('merges a modify concurrent with a blocked write-back instead of overwriting it', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');
    await server.replaceText(NOTE_ID, 'abc remote');
    await waitFor(
      () => document.getText('content').toString() === 'abc remote',
      'remote edit did not reach the manager',
    );

    let releaseProcess!: () => void;
    let processStarted!: () => void;
    const processGate = new Promise<void>((resolve) => { releaseProcess = resolve; });
    const started = new Promise<void>((resolve) => { processStarted = resolve; });
    const processText = vault.processText.bind(vault);
    vi.spyOn(vault, 'processText').mockImplementationOnce(async (path, fn) => {
      processStarted();
      await processGate;
      await processText(path, fn);
    });

    const writeBack = manager.writeBack(NOTE_ID);
    await started;
    await vault.writeText('Note.md', 'local abc');
    releaseProcess();
    await writeBack;

    expect(await vault.readText('Note.md')).toBe('local abc remote');
    expect(document.getText('content').toString()).toBe('local abc remote');
  });

  it('keeps a remote update after the write callback out of the disk baseline', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    let releaseProcess!: () => void;
    let callbackReturned!: () => void;
    const processGate = new Promise<void>((resolve) => { releaseProcess = resolve; });
    const returned = new Promise<void>((resolve) => { callbackReturned = resolve; });
    const processText = vault.processText.bind(vault);
    vi.spyOn(vault, 'processText').mockImplementationOnce(async (path, fn) => {
      await processText(path, (current) => {
        const output = fn(current);
        callbackReturned();
        return output;
      });
      await processGate;
    });

    const writeBack = manager.writeBack(NOTE_ID);
    await returned;
    await server.replaceText(NOTE_ID, 'abc remote');
    await waitFor(
      () => document.getText('content').toString() === 'abc remote',
      'remote update did not arrive while write-back was committing',
    );
    releaseProcess();
    await writeBack;

    await vault.writeText('Note.md', 'local abc');
    await manager.ingestDisk(NOTE_ID, 'local abc');

    expect(await vault.readText('Note.md')).toBe('local abc remote');
    expect(document.getText('content').toString()).toBe('local abc remote');
  });

  it('restarts from the persisted disk baseline without erasing a durable remote edit', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const first = makeManager(server, store, vault, [NOTE_ID]);
    const firstDocument = await first.manager.attach(NOTE_ID, 'live');
    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(
      () => firstDocument.getText('content').toString() === 'hello remote',
      'remote suffix was not durable before restart',
    );
    await first.manager.dispose();
    await vault.writeText('Note.md', 'local hello');

    const second = makeManager(server, store, vault, [NOTE_ID]);
    const reconciled = await second.manager.attach(NOTE_ID, 'live');

    expect(reconciled.getText('content').toString()).toBe('local hello remote');
    await waitFor(
      () => server.liveText(NOTE_ID) === 'local hello remote',
      'restart reconciliation was not uploaded',
    );
  });

  it.each([
    { base: 'base', live: 'base before', disk: 'base before during', expected: 'base before during' },
    { base: 'abc', live: 'abc remote', disk: 'local abc', expected: 'local abc remote' },
    { base: 'abc', live: 'abc remote', disk: 'local abc remote typed', expected: 'local abc remote typed' },
    { base: 'abc', live: 'a', disk: 'abXc', expected: 'aX' },
    { base: 'abcd', live: 'ad', disk: 'aXbcd', expected: 'aXd' },
    { base: 'abcd', live: 'ad', disk: 'abcXd', expected: 'aXd' },
    { base: 'abcde', live: 'abe', disk: 'ade', expected: 'ae' },
    { base: 'abc', live: 'abXc', disk: 'abXc', expected: 'abXc' },
    { base: '', live: 'remote', disk: 'local', expected: 'remotelocal' },
    { base: 'abc', live: 'abc remote', disk: 'ac', expected: 'ac remote' },
    { base: 'abc', live: 'abc remote', disk: 'aBc', expected: 'aBc remote' },
    { base: 'abc', live: 'aBc', disk: 'local aBc typed', expected: 'local aBc typed' },
    { base: 'abc', live: 'ac', disk: 'local abc', expected: 'local ac' },
    { base: 'abc', live: 'abc remote', disk: 'abc local', expected: 'abc remote local' },
    { base: 'abc', live: 'abc 🌍', disk: 'local abc 🌍 typed', expected: 'local abc 🌍 typed' },
  ])('handover merges base "$base", live "$live", disk "$disk"', async ({ base, live, disk, expected }) => {
    const server = await serverWith([[NOTE_ID, base]]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': base });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const first = makeManager(server, store, vault, [NOTE_ID]);
    await first.manager.attach(NOTE_ID, 'live');
    await server.replaceText(NOTE_ID, live);
    await waitFor(() => first.manager.ydoc(NOTE_ID)!.getText('content').toString() === live, 'live edit did not arrive');
    await first.manager.handOver([NOTE_ID]); await first.manager.dispose();
    await vault.writeText('Note.md', disk);
    const checkpoint = vi.spyOn(store, 'acknowledgeNote');
    const second = makeManager(server, store, vault, [NOTE_ID]);
    const reconciled = await second.manager.attach(NOTE_ID, 'live');
    expect(reconciled.getText('content').toString()).toBe(expected);
    await waitFor(() => server.liveText(NOTE_ID) === expected, 'handover merge did not reach relay');
    expect(checkpoint).toHaveBeenCalledTimes(expected === live ? 0 : 1);
    expect(await store.noteUploads()).toEqual([]);
    expect(await vault.readText('Note.md')).toBe(expected);
    expect((await store.nodes())[0]!.handoverBaseline).toBeUndefined();
    const update = Y.encodeStateAsUpdate(reconciled);
    const emitted = vi.fn();
    reconciled.on('update', emitted);
    await second.manager.ingestDisk(NOTE_ID, await vault.readText('Note.md'));
    await second.manager.writeBack(NOTE_ID);
    expect(reconciled.getText('content').toString()).toBe(expected);
    expect(emitted).not.toHaveBeenCalled();
    expect(Y.encodeStateAsUpdate(reconciled)).toEqual(update);
    expect(await vault.readText('Note.md')).toBe(server.liveText(NOTE_ID));
    reconciled.off('update', emitted);
  });

  it.each([
    { live: 'abc remote', disk: 'local abc', expected: 'local abc remote', nextDisk: 'local abc', nextExpected: 'local abc remote' },
    { live: 'a', disk: 'abXc', expected: 'aX', nextDisk: 'abXc', nextExpected: 'aX' },
    { live: 'abc remote', disk: 'local abc', expected: 'local abc remote', nextDisk: 'next local abc', nextExpected: 'next local abc remote' },
    { live: 'a', disk: 'abXc', expected: 'aX', nextDisk: 'abXYc', nextExpected: 'aXY' },
  ])('retries a handover merge after restart before disk write-back ($disk → $nextDisk)', async ({ live, disk, expected, nextDisk, nextExpected }) => {
    const base = 'abc';
    const server = await serverWith([[NOTE_ID, base]]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': base });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const first = makeManager(server, store, vault, [NOTE_ID]);
    await first.manager.attach(NOTE_ID, 'live');
    await server.replaceText(NOTE_ID, live);
    await waitFor(() => first.manager.ydoc(NOTE_ID)!.getText('content').toString() === live, 'live edit did not arrive');
    await first.manager.handOver([NOTE_ID]); await first.manager.dispose();
    await vault.writeText('Note.md', disk);
    const process = vi.spyOn(vault, 'processText').mockRejectedValue(new Error('write-back failed'));
    const second = makeManager(server, store, vault, [NOTE_ID]);
    await expect(second.manager.attach(NOTE_ID, 'live')).rejects.toThrow('write-back failed');
    const durable = new Y.Doc();
    for (const update of await store.updates(NOTE_ID)) Y.applyUpdate(durable, update);
    expect(durable.getText('content').toString()).toBe(expected);
    const ingested = (await store.nodes())[0]!;
    expect(ingested.handoverBaseline).toBeUndefined();
    const baseline = new Y.Doc();
    Y.applyUpdate(baseline, ingested.diskBaseline!);
    expect(baseline.getText('content').toString()).toBe(disk);
    baseline.destroy();
    await second.manager.dispose(); process.mockRestore();
    if (nextDisk !== disk) await vault.writeText('Note.md', nextDisk);
    const third = makeManager(server, store, vault, [NOTE_ID]);
    const reconciled = await third.manager.attach(NOTE_ID, 'live');
    expect(reconciled.getText('content').toString()).toBe(nextExpected);
    if (nextDisk === disk) expect(Y.encodeStateAsUpdate(reconciled)).toEqual(Y.encodeStateAsUpdate(durable));
    await waitFor(() => server.liveText(NOTE_ID) === nextExpected, 'retried merge did not reach relay');
    expect(await vault.readText('Note.md')).toBe(nextExpected);
    expect((await store.nodes())[0]!.handoverBaseline).toBeUndefined();
    durable.destroy();
  });

  it('a failed handover ingestion transaction keeps the original baseline and update together for retry', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const first = makeManager(server, store, vault, [NOTE_ID]);
    const original = await first.manager.attach(NOTE_ID, 'live');
    await server.replaceText(NOTE_ID, 'a');
    await waitFor(() => original.getText('content').toString() === 'a', 'live deletion did not arrive');
    await first.manager.handOver([NOTE_ID]); await first.manager.dispose();
    const beforeNode = (await store.nodes())[0]!;
    const beforeUpdates = await store.updates(NOTE_ID);
    await vault.writeText('Note.md', 'abXc');
    const mutate = store.mutate.bind(store);
    const failed = vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.appendUpdates !== undefined) {
        // Duplicate queue keys abort the real transaction after its node and
        // document writes have been issued, exercising IndexedDB rollback.
        const op = { op_id: 'failed-ingest', type: 'rename' as const, node_id: NOTE_ID, name: 'Other.md', expected_revision: 1 };
        return mutate({ ...mutation, enqueueOps: [op, op] });
      }
      return mutate(mutation);
    });
    const second = makeManager(server, store, vault, [NOTE_ID]);
    await expect(second.manager.attach(NOTE_ID, 'live')).rejects.toThrow();
    expect((await store.nodes())[0]).toEqual(beforeNode);
    expect(await store.updates(NOTE_ID)).toEqual(beforeUpdates);
    expect(server.liveText(NOTE_ID)).toBe('a');
    expect(await vault.readText('Note.md')).toBe('abXc');
    failed.mockRestore();
    await second.manager.dispose();
    const third = makeManager(server, store, vault, [NOTE_ID]);
    const reconciled = await third.manager.attach(NOTE_ID, 'live');
    expect(reconciled.getText('content').toString()).toBe('aX');
    await waitFor(() => server.liveText(NOTE_ID) === 'aX', 'retried transaction did not reach relay');
    expect(await vault.readText('Note.md')).toBe('aX');
    expect((await store.nodes())[0]!.handoverBaseline).toBeUndefined();
  });

  it('keeps a live promotion attached while one-shot cleanup is finishing', async () => {
    const server = await serverWith([[NOTE_ID, 'remote']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'local' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    let releaseProcess!: () => void;
    let processStarted!: () => void;
    const processGate = new Promise<void>((resolve) => { releaseProcess = resolve; });
    const started = new Promise<void>((resolve) => { processStarted = resolve; });
    const processText = vault.processText.bind(vault);
    vi.spyOn(vault, 'processText').mockImplementationOnce(async (path, fn) => {
      processStarted();
      await processGate;
      await processText(path, fn);
    });

    const oneShot = manager.noteChangedRemotely([NOTE_ID]);
    await started;
    const live = manager.attach(NOTE_ID, 'live');
    releaseProcess();
    await oneShot;
    const document = await live;

    expect(manager.awareness(NOTE_ID)).not.toBeNull();
    document.getText('content').insert(document.getText('content').length, ' live');
    await waitFor(
      () => server.liveText(NOTE_ID)?.endsWith(' live') === true,
      'promoted document did not stay live',
    );
  });

  it('an external edit while closed becomes a minimal diff and keeps a concurrent remote edit', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const offline = await openRaw(server, NOTE_ID);
    offline.provider.destroy();
    offline.document.getText('content').insert(3, ' remote');

    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'local abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.ingestDisk(NOTE_ID, 'local abc');
    const reconnected = await openRaw(server, NOTE_ID, offline.document);
    await waitFor(
      () => server.liveText(NOTE_ID) === 'local abc remote',
      'the concurrent remote insertion was not merged',
    );

    expect(reconnected.document.getText('content').toString()).toBe('local abc remote');
    reconnected.provider.destroy();
  });

  it('updates are in IndexedDB before they are sent', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    let releaseAppend!: () => void;
    let appendStarted!: () => void;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const started = new Promise<void>((resolve) => { appendStarted = resolve; });
    let appendCount = 0;
    const store = storeWithAppend(durable, async (...args) => {
      appendCount += 1;
      if (appendCount === 1) {
        await durable.appendUpdate(...args);
        return;
      }
      appendStarted();
      await appendGate;
      await durable.appendUpdate(...args);
    });
    let provider: HocuspocusProvider | null = null;
    const { manager } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (attachedProvider) => { provider = attachedProvider; },
    );
    const document = await manager.attach(NOTE_ID, 'live');
    let outgoingMessages = 0;
    provider!.on('outgoingMessage', () => { outgoingMessages += 1; });
    const sentBeforeEdit = outgoingMessages;

    document.getText('content').insert(5, ' local');
    await started;
    expect(outgoingMessages).toBe(sentBeforeEdit);
    expect(await durable.updates(NOTE_ID)).toHaveLength(1);

    releaseAppend();
    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello local',
      'persisted edit was not sent',
    );
    expect((await durable.updates(NOTE_ID)).length).toBeGreaterThan(1);
  });

  it('rejects a local hook on append failure and retries the retained update in order', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    const write = vi.spyOn(durable, 'mutate').mockRejectedValueOnce(new Error('IndexedDB append failed'));
    const { manager } = makeManager(server, durable, vault, [NOTE_ID]);

    await expect(manager.noteCreatedLocally(NOTE_ID)).rejects.toThrow('IndexedDB append failed');
    expect(await durable.updates(NOTE_ID)).toHaveLength(0);
    expect(await durable.noteUploads()).toEqual([]);
    expect((await durable.nodes())[0]!.diskBaseline).toBeUndefined();
    expect(manager.pendingNoteIds().has(NOTE_ID)).toBe(true);
    expect(manager.pendingAccessText().get(NOTE_ID)).toBe('hello');
    expect(manager.getStatusSummary()).toMatchObject({
      pendingUpdates: 1,
      failures: [{ nodeId: NOTE_ID, kind: 'persistence', error: 'IndexedDB append failed' }],
    });
    await waitFor(
      async () => (await persistedText(durable, NOTE_ID)) === 'hello',
      'failed local update was not retried',
      3_000,
    );
    expect(write.mock.calls[1]![0].appendUpdates).toEqual(write.mock.calls[0]![0].appendUpdates);
    expect((await durable.nodes())[0]!.diskBaseline).toEqual(write.mock.calls[1]![0].putNodes![0]!.diskBaseline);
    await expect(manager.noteCreatedLocally(NOTE_ID)).resolves.toBeUndefined();
  });

  it('retries a rejected remote append before exposing the update to the editor', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    let attempts = 0;
    const store = storeWithAppend(durable, async (...args) => {
      attempts += 1;
      if (attempts === 1) throw new Error('IndexedDB append failed');
      await durable.appendUpdate(...args);
    });
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await expect(manager.attach(NOTE_ID, 'live')).rejects.toThrow('IndexedDB append failed');
    expect(manager.ydoc(NOTE_ID)?.getText('content').toString()).toBe('');
    expect(manager.pendingNoteIds().size).toBe(0);
    expect(manager.pendingAccessText().size).toBe(0);
    await waitFor(
      () => manager.ydoc(NOTE_ID)?.getText('content').toString() === 'hello',
      'failed remote update was not retried before reaching the editor',
      3_000,
    );
  });

  it('resume with expired pass renews and sends edits made while disconnected', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, sockets, api } = makeManager(server, store, vault, [NOTE_ID], 2);
    const document = await manager.attach(NOTE_ID, 'live');
    const socket = sockets[0]!;
    const callsBeforeDisconnect = vi.mocked(api.issuePasses).mock.calls.length;

    socket.disconnect();
    await delay(50);
    document.getText('content').insert(5, ' offline');
    await delay(2_100);

    await manager.attach(NOTE_ID, 'live');

    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello offline',
      'offline edit was not sent after resume',
    );
    expect(vi.mocked(api.issuePasses).mock.calls.length).toBeGreaterThan(callsBeforeDisconnect);
  }, 10_000);

  it('a server-expired document fetches a fresh pass and re-attaches', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 2);
    const document = await manager.attach(NOTE_ID, 'live');
    const callsBeforeExpiry = vi.mocked(api.issuePasses).mock.calls.length;

    await waitFor(
      () => vi.mocked(api.issuePasses).mock.calls.length > callsBeforeExpiry
        && manager.getNoteState(NOTE_ID)?.kind === 'live',
      'the expired logical document did not finish re-attaching',
      5_000,
    );
    expect(manager.awareness(NOTE_ID)).not.toBeNull();
    document.getText('content').insert(5, ' renewed');

    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello renewed',
      'edit was not relayed after logical pass renewal',
    );
  }, 10_000);

  it('renews a 4408 while a one-shot waits for unsynced changes', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    let expired = false;
    const { manager, api } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (provider) => {
        provider.on('synced', () => {
          if (expired) return;
          expired = true;
          provider.incrementUnsyncedChanges();
          provider.receiveStateless(JSON.stringify({
            type: 'akashic-close',
            code: 4408,
            reason: 'pass-expired',
          }));
          provider.onClose();
        });
      },
    );

    await manager.attach(NOTE_ID, 'once');

    expect(expired).toBe(true);
    expect(api.issuePasses).toHaveBeenCalledTimes(2);
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  }, 10_000);

  it('surfaces a failed renewal and retries until a replacement pass recovers it', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 2);
    const issuePasses = vi.mocked(api.issuePasses);
    const issue = issuePasses.getMockImplementation();
    if (issue === undefined) throw new Error('missing pass mock');
    let failRenewal = false;
    issuePasses.mockImplementation(async (nodeIds) => {
      if (failRenewal) throw new Error('pass endpoint unavailable');
      return issue(nodeIds);
    });
    const document = await manager.attach(NOTE_ID, 'live');
    failRenewal = true;

    await waitFor(
      () => manager.getNoteState(NOTE_ID)?.kind === 'renewal_retry',
      'renewal failure was not exposed',
      5_000,
    );
    expect(manager.getNoteState(NOTE_ID)?.error).toContain('pass endpoint unavailable');
    expect(manager.getStatusSummary().failures).toEqual([expect.objectContaining({
      nodeId: NOTE_ID,
      kind: 'renewal',
      error: 'pass endpoint unavailable',
    })]);
    failRenewal = false;
    try {
      await waitFor(
        () => manager.getNoteState(NOTE_ID)?.kind === 'live',
        'failed renewal did not recover',
        5_000,
      );
    } catch {
      throw new Error(`failed renewal did not recover: ${JSON.stringify(manager.getNoteState(NOTE_ID))}`);
    }
    document.getText('content').insert(5, ' recovered');
    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello recovered',
      'edit was not sent after renewal recovery',
    );
  }, 12_000);

  it('fifty open notes share one socket', async () => {
    const ids = Array.from({ length: 50 }, (_, index) => (index + 1).toString(16).padStart(32, '0'));
    const server = await serverWith(ids.map((id) => [id, ''] as const));
    const store = await makeStore();
    const files = Object.fromEntries(ids.map((id, index) => [`Note ${index}.md`, '']));
    const vault = new MemoryVault(files);
    for (const [index, id] of ids.entries()) await putNote(store, vault, id, `Note ${index}.md`);
    const fixture = makeManager(server, store, vault, ids);

    await Promise.all(ids.map((id) => fixture.manager.attach(id, 'live')));

    expect(fixture.sockets).toHaveLength(1);
    expect(fixture.sockets[0]!.configuration.providerMap.size).toBe(50);
  }, 15_000);

  it('a kicked document (4403) stops syncing and keeps local text', async () => {
    const server = await serverWith([[NOTE_ID, 'hello'], [OTHER_ID, 'other']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    await server.kick('node', NOTE_ID);
    await waitFor(() => manager.awareness(NOTE_ID) === null, 'kicked document stayed attached');
    expect(manager.getStatusSummary().failures).toEqual([expect.objectContaining({
      nodeId: NOTE_ID,
      kind: 'revoked',
    })]);
    document.getText('content').insert(5, ' local');
    await waitFor(
      async () => (await persistedText(store, NOTE_ID)) === 'hello local',
      'post-kick edit was not persisted locally',
    );
    await delay(75);

    expect(document.getText('content').toString()).toBe('hello local');
    expect(server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('never re-attaches a detached document after a 4403 revocation', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.attach(NOTE_ID, 'live');
    await server.kick('node', NOTE_ID);
    await waitFor(
      () => manager.getNoteState(NOTE_ID)?.kind === 'revoked',
      'document revocation was not exposed',
    );
    const callsAfterKick = vi.mocked(api.issuePasses).mock.calls.length;

    manager.detach(NOTE_ID);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'revoked document did not detach');
    const document = await manager.attach(NOTE_ID, 'live');
    await delay(75);

    expect(vi.mocked(api.issuePasses)).toHaveBeenCalledTimes(callsAfterKick);
    expect(document.getText('content').toString()).toBe('hello');
    expect(hasProviderFor(sockets[0]!, NOTE_ID)).toBe(false);
    expect(manager.getNoteState(NOTE_ID)?.kind).toBe('revoked');
  });

  it('clears manager revocation only after a changed hook receives a fresh pass', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    let provider: HocuspocusProvider | null = null;
    const { manager, api } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (attachedProvider) => { provider = attachedProvider; },
    );
    await manager.attach(NOTE_ID, 'live');
    provider!.receiveStateless(JSON.stringify({
      type: 'akashic-close',
      code: 4403,
      reason: 'access-revoked',
    }));
    await waitFor(() => manager.getNoteState(NOTE_ID)?.kind === 'revoked', 'note was not revoked');
    const passCalls = vi.mocked(api.issuePasses).mock.calls.length;

    await manager.noteChangedRemotely([NOTE_ID]);

    expect(api.issuePasses).toHaveBeenCalledTimes(passCalls + 1);
    expect(manager.getNoteState(NOTE_ID)?.kind).toBe('live');
    expect(manager.awareness(NOTE_ID)).not.toBeNull();
  });

  it('uses a fresh socket when a changed hook restores a revoked note', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    let provider: HocuspocusProvider | null = null;
    const { manager, sockets } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (attachedProvider) => { provider = attachedProvider; },
    );
    await manager.attach(NOTE_ID, 'live');
    provider!.receiveStateless(JSON.stringify({
      type: 'akashic-close',
      code: 4403,
      reason: 'access-revoked',
    }));
    await waitFor(() => manager.getNoteState(NOTE_ID)?.kind === 'revoked', 'note was not revoked');
    sockets[0]!.disconnect();
    manager.detach(NOTE_ID);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'revoked document did not detach');

    await manager.noteChangedRemotely([NOTE_ID]);

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.shouldConnect).toBe(false);
    expect(sockets[1]!.shouldConnect).toBe(false);
    expect(await vault.readText('Note.md')).toBe('hello');
  });

  it('uses a fresh pass to resume a local edit after a restored note is kicked again', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    let provider: HocuspocusProvider | null = null;
    const { manager, api } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (attachedProvider) => { provider = attachedProvider; },
    );
    await manager.attach(NOTE_ID, 'live');
    provider!.receiveStateless(JSON.stringify({
      type: 'akashic-close',
      code: 4403,
      reason: 'access-revoked',
    }));
    await waitFor(() => manager.getNoteState(NOTE_ID)?.kind === 'revoked', 'note was not revoked');
    const passCalls = vi.mocked(api.issuePasses).mock.calls.length;
    await vault.writeText('Note.md', 'hello restored edit');

    await manager.ingestDisk(NOTE_ID, 'hello restored edit');

    expect(api.issuePasses).toHaveBeenCalledTimes(passCalls + 1);
    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello restored edit',
      'freshly authorized local edit did not resume syncing',
    );
  });

  it('restarts a logically closed provider before sending the next disk edit', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    let provider: HocuspocusProvider | null = null;
    const { manager } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (attachedProvider) => { provider = attachedProvider; },
    );
    await manager.attach(NOTE_ID, 'live');
    const closed = provider!;
    closed.onClose();
    await vault.writeText('Note.md', 'hello after close');

    await manager.ingestDisk(NOTE_ID, 'hello after close');

    expect(provider).toBe(closed);
    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello after close',
      'replacement provider did not send the disk edit',
    );
  });

  it('treats document hooks for a file deleted by later intent as successful no-ops', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault();
    await store.mutate({ putNodes: [{
      id: NOTE_ID,
      parentId: null,
      name: 'Missing.md',
      kind: 'note',
      revision: 1,
      path: 'Missing.md',
      syncedSha256: null,
      mtime: 0,
      size: 0,
    }] });
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);

    await expect(manager.noteCreatedLocally(NOTE_ID)).resolves.toBeUndefined();
    await expect(manager.noteChangedRemotely([NOTE_ID])).resolves.toBeUndefined();
    await expect(manager.upload(NOTE_ID)).resolves.toBeUndefined();

    expect(api.issuePasses).not.toHaveBeenCalled();
    expect(manager.ydoc(NOTE_ID)).toBeNull();
  });

  it('treats a node omitted from issuePasses after restart as revoked', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('hello'));
    const { manager, api, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockResolvedValue({ passes: [] });

    const document = await manager.attach(NOTE_ID, 'live');
    expect(document.getText('content').toString()).toBe('hello');
    expect(manager.getNoteState(NOTE_ID)?.kind).toBe('revoked');
    expect(sockets).toHaveLength(0);
    expect(api.issuePasses).toHaveBeenCalledOnce();

    manager.detach(NOTE_ID);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'omitted document did not detach');
    await manager.attach(NOTE_ID, 'live');

    expect(api.issuePasses).toHaveBeenCalledOnce();
    expect(manager.getNoteState(NOTE_ID)?.kind).toBe('revoked');
  });

  it('releases a one-shot whose pass is omitted while keeping local text', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello local' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('hello local'));
    const { manager, api, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    vi.mocked(api.issuePasses).mockResolvedValue({ passes: [] });

    await manager.attach(NOTE_ID, 'once');

    expect(await persistedText(store, NOTE_ID)).toBe('hello local');
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.getNoteState(NOTE_ID)).toBeNull();
    expect(sockets).toHaveLength(0);
  });

  it('releases a one-shot receiving 4403 while keeping local text', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello local' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await store.appendUpdate(NOTE_ID, encodedText('hello local'));
    let kicked = false;
    const { manager, sockets } = makeManager(
      server,
      store,
      vault,
      [NOTE_ID],
      300,
      (provider) => {
        provider.on('synced', () => {
          if (kicked) return;
          kicked = true;
          provider.receiveStateless(JSON.stringify({
            type: 'akashic-close',
            code: 4403,
            reason: 'access-revoked',
          }));
        });
      },
    );

    await manager.attach(NOTE_ID, 'once');

    expect(kicked).toBe(true);
    expect(await persistedText(store, NOTE_ID)).toBe('hello local');
    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.getNoteState(NOTE_ID)).toBeNull();
    expect(hasProviderFor(sockets[0]!, NOTE_ID)).toBe(false);
  });

  it('releases documents and listeners after detach persistence completes', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');
    const observed = vi.fn();
    document.on('update', observed);

    manager.detach(NOTE_ID);
    await waitFor(() => manager.ydoc(NOTE_ID) === null, 'detached state was not released');

    expect(hasProviderFor(sockets[0]!, NOTE_ID)).toBe(false);
    expect(manager.getNoteState(NOTE_ID)).toBeNull();
  });

  it('dispose releases every document and destroys the shared socket', async () => {
    const server = await serverWith([[NOTE_ID, 'hello'], [OTHER_ID, 'other']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello', 'Other.md': 'other' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await putNote(store, vault, OTHER_ID, 'Other.md');
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID, OTHER_ID]);
    await manager.attach(NOTE_ID, 'live');
    await manager.attach(OTHER_ID, 'live');
    const destroy = vi.spyOn(sockets[0]!, 'destroy');

    await manager.dispose();

    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(manager.ydoc(OTHER_ID)).toBeNull();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('dispose waits for an in-flight load and tears down the loaded state', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    let releaseLoad!: () => void;
    let loadStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const started = new Promise<void>((resolve) => { loadStarted = resolve; });
    const store = storeWithOverrides(durable, {
      updates: async (nodeId) => {
        loadStarted();
        await loadGate;
        return durable.updates(nodeId);
      },
    });
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    const attaching = manager.attach(NOTE_ID, 'live');
    await started;

    const firstDispose = manager.dispose();
    const secondDispose = manager.dispose();
    const rejectedAttach = expect(attaching).rejects.toThrow('Document manager is disposed');
    expect(secondDispose).toBe(firstDispose);
    releaseLoad();
    await Promise.all([firstDispose, rejectedAttach]);

    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(sockets).toHaveLength(0);
  });

  it('dispose destroys the socket and unloads state when release persistence fails', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    const store = storeWithOverrides(durable, {
      compact: async () => { throw new Error('IndexedDB compact failed'); },
    });
    const { manager, sockets } = makeManager(server, store, vault, [NOTE_ID]);
    await manager.attach(NOTE_ID, 'live');
    const destroy = vi.spyOn(sockets[0]!, 'destroy');

    const firstDispose = manager.dispose();
    const secondDispose = manager.dispose();
    expect(secondDispose).toBe(firstDispose);
    await expect(firstDispose).resolves.toBeUndefined();

    expect(manager.ydoc(NOTE_ID)).toBeNull();
    expect(destroy).toHaveBeenCalledOnce();
  });
});

describe('DocManager when the file is behind the editor (Y3)', () => {
  const fileHash = (text: string) => sha256Bytes(new TextEncoder().encode(text));
  const markerOf = async (store: LocalStore) => (await store.nodes()).find((node) => node.id === NOTE_ID)?.fileBehind;

  /** An editor-owned note whose snapshot ran the disk baseline ahead of the unsaved file. */
  async function aheadOfFile(initial = 'base') {
    const server = await serverWith([[NOTE_ID, initial]]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': initial });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const fixture = makeManager(server, store, vault, [NOTE_ID]);
    const document = await fixture.manager.attach(NOTE_ID, 'live');
    fixture.manager.isOpenInEditor = () => true;
    await fixture.manager.ingestDisk(NOTE_ID, `${initial} typed`);
    return { server, store, vault, document, ...fixture };
  }

  it('an editor snapshot ahead of the file never reads the stale file as a deletion', async () => {
    const f = await aheadOfFile();
    await f.manager.ingestDisk(NOTE_ID, 'base typed');
    expect(await f.vault.readText('Note.md')).toBe('base');
    expect(await markerOf(f.store)).toEqual([await fileHash('base')]);

    f.manager.isOpenInEditor = () => false;
    await f.manager.ingestDisk(NOTE_ID);

    expect(f.document.getText('content').toString()).toBe('base typed');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'base typed', 'the relay lost the editor text');
    expect(await f.vault.readText('Note.md')).toBe('base typed');
    expect(await markerOf(f.store)).toBeUndefined();
  });

  it("the editor's save after a stale reconcile adds nothing twice", async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;
    await f.manager.ingestDisk(NOTE_ID);

    await f.vault.writeText('Note.md', 'base typed more');
    await f.manager.ingestDisk(NOTE_ID);

    expect(f.document.getText('content').toString()).toBe('base typed more');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'base typed more', 'the save did not reach the relay once');
  });

  it('write-back against the stale file keeps the editor text', async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;

    await f.manager.writeBack(NOTE_ID);

    expect(f.document.getText('content').toString()).toBe('base typed');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'base typed', 'the relay lost the editor text');
    expect(await f.vault.readText('Note.md')).toBe('base typed');
    expect(await markerOf(f.store)).toBeUndefined();
  });

  it('restart with the marker keeps the editor text', async () => {
    const f = await aheadOfFile();
    await f.manager.dispose();
    expect(await f.vault.readText('Note.md')).toBe('base');
    expect(await markerOf(f.store)).toEqual([await fileHash('base')]);

    const second = makeManager(f.server, f.store, f.vault, [NOTE_ID]);
    const document = await second.manager.attach(NOTE_ID, 'live');
    expect(document.getText('content').toString()).toBe('base typed');
    second.manager.isOpenInEditor = () => true;
    await second.manager.ingestDisk(NOTE_ID, 'base');

    expect(document.getText('content').toString()).toBe('base typed');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'base typed', 'the relay lost the editor text');
    await second.manager.dispose();
  });

  it('a real outside edit clears the marker and merges as today', async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;
    await f.vault.writeText('Note.md', 'base edited');

    await f.manager.ingestDisk(NOTE_ID);

    expect(await markerOf(f.store)).toBeUndefined();
    // The accepted trade-off: unsaved editor text is lost to an outside edit of the stale file.
    expect(f.document.getText('content').toString()).toBe('base edited');
  });

  it("a viewer's stale read makes no rescue copy", async () => {
    const server = await serverWith([[NOTE_ID, 'base']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'base' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const nodes = new Map((await store.nodes()).map((node) => [node.id, node]));
    const gate = new RoleGate({ adapter: vault, store, notice: () => undefined,
      clock: { now: () => 0 }, tree: { trackedNodes: () => nodes, restore: async () => undefined } });
    await gate.initialize({ serviceUrl: server.url, vaultId: 'a'.repeat(32), userId: 'b'.repeat(32),
      vaultName: 'Shared', boundAt: 0, role: 'editor' });
    const { manager } = makeManager(server, store, vault, [NOTE_ID], 300, undefined, gate);
    const document = await manager.attach(NOTE_ID, 'live');
    manager.isOpenInEditor = () => true;
    await manager.ingestDisk(NOTE_ID, 'base typed');
    expect(await markerOf(store)).toEqual([await fileHash('base')]);

    gate.setRole('viewer');
    manager.isOpenInEditor = () => false;
    await manager.ingestDisk(NOTE_ID);

    const copies = (await vault.list()).filter((entry) => entry.kind === 'file' &&
      gate.isRescuePath(entry.path) && !entry.path.endsWith(`/${RESCUE_MARKER}`));
    expect(copies).toHaveLength(0);
    expect(document.getText('content').toString()).toBe('base typed');
  });

  it('an earlier Obsidian save racing a second ingest keeps the newer typing', async () => {
    const f = await aheadOfFile();
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.appendUpdates) await f.vault.writeText('Note.md', 'base typed');
      await mutate(mutation);
    });
    await f.manager.ingestDisk(NOTE_ID, 'base typed more');
    expect(await f.vault.readText('Note.md')).toBe('base typed');
    await f.manager.ingestDisk(NOTE_ID);
    expect(f.document.getText('content').toString()).toBe('base typed more');
  });

  it('saving the acknowledged snapshot clears the marker', async () => {
    const f = await aheadOfFile();
    await f.manager.ingestDisk(NOTE_ID, 'base typed');
    await f.vault.writeText('Note.md', 'base typed');
    await f.manager.ingestDisk(NOTE_ID);
    expect(await markerOf(f.store)).toBeUndefined();
  });

  it('a genuine revert after the snapshot was saved is ingested', async () => {
    const f = await aheadOfFile();
    await f.manager.ingestDisk(NOTE_ID, 'base typed');
    await f.vault.writeText('Note.md', 'base typed');
    await f.manager.ingestDisk(NOTE_ID);
    f.manager.isOpenInEditor = () => false;
    await f.vault.writeText('Note.md', 'base');
    await f.manager.ingestDisk(NOTE_ID);
    expect(f.document.getText('content').toString()).toBe('base');
    expect(await f.vault.readText('Note.md')).toBe('base');
  });

  it('marker validation keeps a concurrent rename', async () => {
    const f = await aheadOfFile();
    await f.manager.dispose();
    await f.vault.writeText('Note.md', 'base typed');
    const stats = await f.vault.stat('Note.md');
    const node = (await f.store.nodes())[0]!;
    await f.store.mutate({ putNodes: [{ ...node, ...stats! }] });
    const readText = f.vault.readText.bind(f.vault);
    let reads = 0;
    vi.spyOn(f.vault, 'readText').mockImplementation(async (path) => {
      const text = await readText(path);
      // loadAttachmentState reads first; marker validation reads second.
      if (++reads === 2) {
        await f.vault.rename('Note.md', 'Renamed.md');
        await f.store.mutate({ putTreeNodes: [{ ...node, ...stats!, name: 'Renamed.md', path: 'Renamed.md' }] });
      }
      return text;
    });
    const next = makeManager(f.server, f.store, f.vault, [NOTE_ID]);
    await next.manager.attach(NOTE_ID, 'live');
    expect((await f.store.nodes())[0]!.path).toBe('Renamed.md');
    await next.manager.dispose();
  });

  it('typing survives detach and state unload before write-back', async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;
    f.manager.detach(NOTE_ID);
    await waitFor(() => f.manager.ydoc(NOTE_ID) === null, 'state did not unload');
    await f.manager.writeBack(NOTE_ID);
    expect(await f.vault.readText('Note.md')).toBe('base typed');
    expect(await persistedText(f.store, NOTE_ID)).toBe('base typed');
  });

  it('a newer save arriving at the stale write-back is kept', async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;
    const process = f.vault.processText.bind(f.vault);
    vi.spyOn(f.vault, 'processText').mockImplementationOnce(async (path, fn) => {
      await f.vault.writeText(path, 'base typed more');
      await process(path, fn);
    });
    await f.manager.ingestDisk(NOTE_ID);
    expect(f.document.getText('content').toString()).toBe('base typed more');
    expect(await f.vault.readText('Note.md')).toBe('base typed more');
  });

  it('the stale write-back yields when an editor takes the file at the callback', async () => {
    const f = await aheadOfFile();
    f.manager.isOpenInEditor = () => false;
    const process = f.vault.processText.bind(f.vault);
    vi.spyOn(f.vault, 'processText').mockImplementationOnce(async (path, fn) => {
      f.manager.isOpenInEditor = () => true;
      await process(path, fn);
    });
    await f.manager.ingestDisk(NOTE_ID);
    expect(await f.vault.readText('Note.md')).toBe('base');
    expect(await markerOf(f.store)).toBeDefined();
  });

  it('a completed file write whose node write failed recovers without duplicating remote text', async () => {
    const f = await aheadOfFile();
    await f.server.replaceText(NOTE_ID, 'base typed remote');
    await waitFor(() => f.document.getText('content').toString() === 'base typed remote', 'remote text missing');
    f.manager.isOpenInEditor = () => false;
    vi.spyOn(f.store, 'mutate').mockRejectedValueOnce(new Error('interrupted node write'));
    await expect(f.manager.writeBack(NOTE_ID)).rejects.toThrow('interrupted node write');
    expect(await f.vault.readText('Note.md')).toBe('base typed remote');
    expect(await markerOf(f.store)).toBeDefined();
    await f.manager.dispose();
    const next = makeManager(f.server, f.store, f.vault, [NOTE_ID]);
    const doc = await next.manager.attach(NOTE_ID, 'live');
    await next.manager.ingestDisk(NOTE_ID, 'base typed remote');
    expect(doc.getText('content').toString()).toBe('base typed remote');
    expect(await markerOf(f.store)).toBeUndefined();
    await next.manager.dispose();
  });

  it('a creation hook never ingests the stale file into an empty marked document', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'base' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    manager.isOpenInEditor = () => true;
    const doc = await manager.attach(NOTE_ID, 'live');
    await manager.ingestDisk(NOTE_ID, '');
    expect(await markerOf(store)).toBeDefined();
    expect(await store.updates(NOTE_ID)).toHaveLength(0);
    await manager.noteCreatedLocally(NOTE_ID);
    expect(doc.getText('content').toString()).toBe('');
  });

  it('after revocation an editor snapshot still protects the stale file', async () => {
    const server = await serverWith([[NOTE_ID, 'base']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'base' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID]);
    const doc = await manager.attach(NOTE_ID, 'live');
    manager.isOpenInEditor = () => true;
    await server.kick('node', NOTE_ID);
    await waitFor(() => manager.getNoteState(NOTE_ID)?.kind === 'revoked', 'revocation not delivered');
    vi.mocked(api.issuePasses).mockResolvedValue({ passes: [] });
    await manager.ingestDisk(NOTE_ID, 'base typed');
    expect(doc.getText('content').toString()).toBe('base typed');
    expect(await markerOf(store)).toBeDefined();
    await manager.ingestDisk(NOTE_ID);
    expect(doc.getText('content').toString()).toBe('base typed');
  });

  it('a handover is never merged against the stale file', async () => {
    const f = await aheadOfFile();
    const handover = Y.encodeStateAsUpdate(f.document);
    const node = (await f.store.nodes()).find((entry) => entry.id === NOTE_ID)!;
    await f.store.mutate({ putNodes: [{ ...node, handoverBaseline: handover }] });
    await f.manager.dispose();
    expect(await f.vault.readText('Note.md')).toBe('base');

    const destination = makeManager(f.server, f.store, f.vault, [NOTE_ID]);
    await destination.manager.writeBack(NOTE_ID);

    expect(await persistedText(f.store, NOTE_ID)).toBe('base typed');
    expect(await f.vault.readText('Note.md')).toBe('base typed');
    expect(await markerOf(f.store)).toBeUndefined();
    await destination.manager.dispose();
  });
});

describe('PassCache', () => {
  it('batches at 200 and renews passes with less than 60 seconds remaining', async () => {
    let now = 1_000;
    const api: PassApi = {
      issuePasses: vi.fn(async (nodeIds: string[]) => ({
        passes: nodeIds.map((nodeId) => ({
          node_id: nodeId,
          pass: `pass-${nodeId}`,
          mode: 'edit' as const,
          expires_in: 300,
        })),
      })),
    };
    const cache = new PassCache(api, () => now);
    const ids = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(32, '0'));

    expect(await cache.get(ids)).toHaveLength(201);
    expect(vi.mocked(api.issuePasses).mock.calls.map(([batch]) => batch.length)).toEqual([200, 1]);
    await cache.get(ids);
    expect(api.issuePasses).toHaveBeenCalledTimes(2);

    now += 241;
    await cache.get(ids);
    expect(vi.mocked(api.issuePasses).mock.calls.map(([batch]) => batch.length)).toEqual([200, 1, 200, 1]);
  });
});

async function serverWith(entries: ReadonlyArray<readonly [string, string]>): Promise<TestServer> {
  const server = await startTestServer();
  runningServers.push(server);
  for (const [nodeId, text] of entries) server.kapi.documents.set(nodeId, encodedText(text));
  return server;
}

async function makeStore(): Promise<LocalStore> {
  return openLocalStore(`sync-docs-${databaseSequence++}`, new IDBFactory());
}

async function putNote(
  store: LocalStore,
  vault: MemoryVault,
  id: string,
  path: string,
): Promise<void> {
  const stats = await vault.stat(path);
  if (stats === null) throw new Error(`missing fixture note ${path}`);
  const node: LocalNode = {
    id,
    parentId: null,
    name: path,
    kind: 'note',
    revision: 1,
    path,
    syncedSha256: null,
    mtime: stats.mtime,
    size: stats.size,
  };
  await store.mutate({ putNodes: [node] });
}

function makeManager(
  server: TestServer,
  store: LocalStore,
  adapter: MemoryVault,
  nodeIds: string[],
  lifetimeSeconds = 300,
  onProviderAttached?: (provider: HocuspocusProvider) => void,
  roleGate?: RoleGate,
  checkAccess?: CheckAccess,
  sharedSocket?: HocuspocusProviderWebsocket,
  onStatusChange?: () => void,
  retryScheduler?: DocManagerDeps['retryScheduler'],
): ManagerFixture {
  const sockets: HocuspocusProviderWebsocket[] = [];
  const api: PassApi = {
    issuePasses: vi.fn(async (requested: string[]) => {
      const now = Math.floor(Date.now() / 1_000);
      return {
        passes: requested.map((nodeId) => ({
          node_id: nodeId,
          pass: server.keys.mintPass({
            sub: 'b'.repeat(32),
            sid: 'c'.repeat(32),
            doc: nodeId,
            mode: 'edit',
            iat: now,
            exp: now + lifetimeSeconds,
          }),
          mode: 'edit' as const,
          expires_in: lifetimeSeconds,
        })),
      };
    }),
  };
  const manager = new DocManager({
    onStatusChange,
    ...(checkAccess === undefined ? {} : { checkAccess }),
    ...(roleGate === undefined ? {} : { roleGate }),
    api,
    store,
    adapter: roleGate?.adapter ?? adapter,
    syncUrl: server.url,
    ...(sharedSocket === undefined ? {} : { socket: () => sharedSocket }),
    createSocket: (url) => {
      const socket = new HocuspocusProviderWebsocket({
        url,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        minDelay: 10,
        maxDelay: 20,
        jitter: false,
        maxAttempts: 3,
      });
      if (onProviderAttached !== undefined) {
        const attachProvider = socket.attach.bind(socket);
        socket.attach = (provider) => {
          onProviderAttached(provider);
          attachProvider(provider);
        };
      }
      sockets.push(socket);
      runningSockets.push(socket);
      return socket;
    },
    now: () => Date.now() / 1_000,
    retryScheduler: retryScheduler ?? {
      set: (callback, delayMs) => setTimeout(callback, delayMs),
      clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
  attached.push({ manager, nodeIds });
  return { manager, sockets, api };
}

/** A long-lived document socket (as the engine shares one) whose inbound frames arrive after a network delay, in order. */
function latencySocket(url: string, latencyMs: number): HocuspocusProviderWebsocket {
  class LatencyWebSocket extends WebSocket {
    private readonly delayed = new Map<EventListenerOrEventListenerObject, EventListener>();

    override addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void {
      if (type !== 'message' || typeof listener !== 'function') {
        super.addEventListener(type, listener, options);
        return;
      }
      const delayed: EventListener = (event) => { setTimeout(() => listener.call(this, event), latencyMs); };
      this.delayed.set(listener, delayed);
      super.addEventListener(type, delayed, options);
    }

    override removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ): void {
      const delayed = type === 'message' ? this.delayed.get(listener) : undefined;
      if (delayed !== undefined) this.delayed.delete(listener);
      super.removeEventListener(type, delayed ?? listener, options);
    }
  }
  const socket = new HocuspocusProviderWebsocket({
    url,
    WebSocketPolyfill: LatencyWebSocket,
    delay: 10,
    minDelay: 10,
    maxDelay: 20,
    jitter: false,
    maxAttempts: 3,
  });
  runningSockets.push(socket);
  return socket;
}


/** Provider addresses carry a per-session suffix; match a note by the provider's document name. */
function hasProviderFor(socket: HocuspocusProviderWebsocket, nodeId: string): boolean {
  return [...socket.configuration.providerMap.values()].some((provider) => provider.configuration.name === nodeId);
}

async function openRaw(
  server: TestServer,
  nodeId: string,
  document = new Y.Doc(),
): Promise<{ document: Y.Doc; provider: HocuspocusProvider }> {
  const now = Math.floor(Date.now() / 1_000);
  const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw provider sync timed out')), 4_000);
    let candidate!: HocuspocusProvider;
    candidate = new HocuspocusProvider({
      url: server.url,
      name: nodeId,
      document,
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      token: server.keys.mintPass({
        sub: 'remote-user',
        sid: `remote-${Math.random()}`,
        doc: nodeId,
        mode: 'edit',
        iat: now,
        exp: now + 300,
      }),
      onSynced: () => {
        clearTimeout(timer);
        resolve(candidate);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(reason));
      },
    } as HocuspocusProviderConfiguration);
  });
  return { document, provider };
}

function storeWithAppend(
  store: LocalStore,
  appendUpdate: LocalStore['appendUpdate'],
): LocalStore {
  return storeWithOverrides(store, { appendUpdate });
}

function storeWithOverrides(
  store: LocalStore,
  overrides: Partial<Pick<LocalStore, 'appendUpdate' | 'updates' | 'compact'>>,
): LocalStore {
  return {
    exportSubtree: (id, kind) => store.exportSubtree(id, kind),
    importSubtree: (data) => store.importSubtree(data),
    adoptionSource: () => store.adoptionSource(),
    forgetNodes: (ids) => store.forgetNodes(ids),
    relistRequired: () => store.relistRequired(),
    setRelistRequired: (required) => store.setRelistRequired(required),
    close: () => store.close(),
    getBinding: () => store.getBinding(),
    setBinding: (binding) => store.setBinding(binding),
    getPendingBinding: () => store.getPendingBinding(),
    setPendingBinding: (binding) => store.setPendingBinding(binding),
    cancelPendingBinding: () => store.cancelPendingBinding(),
    nodes: () => store.nodes(),
    queued: () => store.queued(),
    deferred: () => store.deferred(),
    unsyncable: () => store.unsyncable(),
    pendingHooks: () => store.pendingHooks(),
    bindingJournal: () => store.bindingJournal(),
    fileStates: () => store.fileStates(),
    putFileState: (state) => store.putFileState(state),
    deleteFileState: (nodeId) => store.deleteFileState(nodeId),
    contentThumbnail: (nodeId, sha256) => store.contentThumbnail(nodeId, sha256),
    putContentThumbnail: (record) => store.putContentThumbnail(record),
    transfers: () => store.transfers(),
    putTransfer: (transfer) => store.putTransfer(transfer),
    deleteTransfer: (nodeId) => store.deleteTransfer(nodeId),
    filesReconciledAt: () => store.filesReconciledAt(),
    setFilesReconciledAt: (at) => store.setFilesReconciledAt(at),
    cursor: () => store.cursor(),
    mutate: (mutation) => store.mutate(mutation),
    appendUpdate: overrides.appendUpdate ?? ((...args) => store.appendUpdate(...args)),
    noteUploads: () => store.noteUploads(),
    acknowledgeNote: (nodeId, uploadId) => store.acknowledgeNote(nodeId, uploadId),
    updates: overrides.updates ?? ((nodeId) => store.updates(nodeId)),
    compact: overrides.compact ?? ((nodeId, state) => store.compact(nodeId, state)),
    deleteDoc: (nodeId) => store.deleteDoc(nodeId),
    clear: () => store.clear(),
  };
}

function encodedText(text: string): Uint8Array {
  const document = new Y.Doc();
  if (text !== '') document.getText('content').insert(0, text);
  const state = Y.encodeStateAsUpdate(document);
  document.destroy();
  return state;
}

async function persistedText(store: LocalStore, nodeId: string): Promise<string> {
  const document = new Y.Doc();
  for (const update of await store.updates(nodeId)) Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(10);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
