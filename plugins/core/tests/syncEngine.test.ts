import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { Notice, Platform } from 'obsidian';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapabilitiesV2 } from '../src/client/contract';
import type { Clock } from '../src/client/connection';
import { SyncApi, SyncApiError } from '../src/sync/api';
import type { BindingPlan } from '../src/sync/binding';
import type { FeedPage, NodeView, TreeOp } from '../src/sync/contract';
import { SyncEngine, fileNoticeText, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { FileManager, type FileManagerDeps } from '../src/sync/files';
import { DocManager } from '../src/sync/docs';
import { sha256Bytes } from '../src/sync/hash';
import { migrateLegacyBinding, openRegistry, type Registry, type RootRecord } from '../src/sync/registry';
import { AdmissionChanged, RoleGate } from '../src/sync/roleGate';
import type { ThumbnailRenderer } from '../src/sync/thumbnailRenderer';
import { ThumbnailService } from '../src/sync/thumbnails';
import { TreeSync } from '../src/sync/tree';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
import { seedLegacyStore } from './legacyStore';
import { MemoryVault } from './memoryVault';

const NOTE_ID = '11111111111111111111111111111111';
const FILE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const VAULT_ID = '22222222222222222222222222222222';
const USER_ID = '33333333333333333333333333333333';
const SESSION_ID = '44444444444444444444444444444444';
const THUMBNAIL_VERSION = '55555555555555555555555555555555';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);

const writeGuard = expect.objectContaining({ check: expect.any(Function), verify: expect.any(Function) });
const runningServers: TestServer[] = [];
const runningEngines: SyncEngine[] = [];
const runningRegistries: Registry[] = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const engine of runningEngines.splice(0)) await engine.stop();
  for (const registry of runningRegistries.splice(0)) registry.close();
  for (const server of runningServers.splice(0)) await server.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SyncEngine lifecycle', () => {
  it('Leave retries a durable pending note without its deleted disk file', async () => {
    const f = await makeFixture();
    const doc = new Y.Doc();
    Y.applyUpdate(doc, f.server.kapi.documents.get(NOTE_ID)!);
    doc.getText('content').insert(5, ' queued');
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(doc), 'a'.repeat(32));
    doc.destroy();
    const retry = vi.spyOn(DocManager.prototype, 'retryPendingNotes').mockResolvedValueOnce(undefined);
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    retry.mockClear();
    await f.vault.trash('Note.md');
    expect(await f.store.noteUploads()).toHaveLength(1);
    const progress = vi.fn();
    await expect(f.engine.prepareLeave(VAULT_ID, progress, new AbortController().signal))
      .resolves.toEqual({ state: 'ready', count: 0 });
    expect(progress).toHaveBeenCalledWith(1);
    expect(retry).toHaveBeenCalledOnce();
    expect(await f.store.noteUploads()).toEqual([]);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello queued');
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it.each(['vault', 'editor'])('Leave reopens admission for a new edit during the final check (%s)', async (source) => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const runtime = runtimeOf(f.engine);
    const read = runtime.uploadSnapshot.bind(runtime);
    let injected = false;
    let ingest: Promise<void> | undefined;
    vi.spyOn(runtime, 'uploadSnapshot').mockImplementation(async () => {
      const snapshot = await read();
      if (!injected && f.engine.isReadOnly('Note.md')) {
        injected = true;
        if (source === 'editor') ingest = runtime.ingestDisk(NOTE_ID, 'hello again');
        else {
          await f.vault.writeText('Note.md', 'hello again');
          f.vault.emit({ type: 'modify', kind: 'file', path: 'Note.md' });
        }
      }
      return snapshot;
    });
    const abort = new AbortController();
    const progress = vi.fn();
    await expect(f.engine.prepareLeave(VAULT_ID, progress, abort.signal)).resolves.toEqual({ state: 'ready', count: 0 });
    expect(injected).toBe(true);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello again');
    await ingest;
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
    abort.abort();
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it('Leave returns offline on a network outage while draining a queued delete', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    f.api.applyOps = vi.fn(async () => { throw new SyncApiError('network', 'connection lost'); });
    await f.store.mutate({ enqueueOps: [{ type: 'delete', node_id: 'd'.repeat(32),
      op_id: 'e'.repeat(32), originPath: 'Gone.md' }] });
    await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'offline', count: 0 });
    expect(await f.store.queued()).toHaveLength(1);
    expect(f.api.applyOps).toHaveBeenCalledOnce();
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it('Leave waits for the access check confirming a refusal during the drain', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const listing = await f.api.listVaults();
    const confirmation = deferred<typeof listing>();
    const requests = vi.spyOn(f.api, 'listVaults').mockResolvedValueOnce(listing).mockReturnValueOnce(confirmation.promise);
    f.api.applyOps = vi.fn(async () => { throw new SyncApiError('not_found', 'restore denied'); });
    await f.store.mutate({ enqueueOps: [{ type: 'restore', node_id: NOTE_ID,
      op_id: 'b'.repeat(32), originPath: 'Note.md' }] });
    const settled = vi.fn();
    const prepared = f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal).then(settled);
    try {
      await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
      expect(settled).not.toHaveBeenCalled();
    } finally { confirmation.resolve(listing); }
    await prepared;
    expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'blocked', count: 1 });
    expect(await f.store.queued()).toEqual([]);
    expect((await runtimeOf(f.engine).uploadSnapshot()).discardCount).toBe(0);
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it('quota, too-large and confirmed refusal offer a blocked result only after uploadable work drains', async () => {
    const f = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      startUpload: vi.fn(async () => {
        throw new SyncApiError('quota_exceeded', 'full', { usedBytes: 100, quotaBytes: 100, owner: 'you' });
      }),
      applyOps: async (_server, _root, ops) => ({
        results: ops.map(({ op_id }) => ({ op_id, status: 'invalid_name', node: null })),
      }),
    });
    await putFile(f.store, f.vault);
    await f.store.mutate({ enqueueOps: [{ type: 'rename', node_id: NOTE_ID,
      op_id: 'b'.repeat(32), originPath: 'Note.md', name: 'Note.md' }] });
    await f.start({ ...binding(f.server), role: 'editor' });
    await waitFor(() => !!f.engine.getStatus().files.quotaBlocked, 'attachment was not quota blocked');
    const attempts = vi.mocked(f.api.startUpload).mock.calls.length;
    const answer = deferred<void>();
    f.api.applyOps = vi.fn<SyncEngineApi['applyOps']>(async (_root, ops) => {
      await answer.promise;
      return { results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })) };
    });
    await f.store.mutate({
      putUnsyncable: [{ nodeId: 'c'.repeat(32), path: 'big.bin', reason: 'too-large', kind: 'file' }],
      enqueueOps: [{ type: 'delete', node_id: 'd'.repeat(32), op_id: 'e'.repeat(32), originPath: 'Gone.md' }],
    });
    const progress = vi.fn(), settled = vi.fn();
    const prepared = f.engine.prepareLeave(VAULT_ID, progress, new AbortController().signal).then(settled);
    try {
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(1));
      expect(settled).not.toHaveBeenCalled();
    } finally { answer.resolve(); }
    await prepared;
    expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'blocked', count: 3 });
    expect(f.api.startUpload).toHaveBeenCalledTimes(attempts);
    expect((await runtimeOf(f.engine).uploadSnapshot()).discardCount).toBe(2);
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it.each([true, false])('Leave uploads a smaller replacement without a vault callback (tracked %s)', async (tracked) => {
    const f = await makeFixture({
      storage: async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: 4,
        piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
      getTree: async () => ({ seq: 0, nodes: tracked ? [nodeView(), fileNodeView()] : [nodeView()] }),
      applyOps: async (_server, _root, ops) => ({ results: ops.map((op) => ({
        op_id: op.op_id, status: 'ok' as const, node: { ...fileNodeView(), id: op.node_id },
      })) }),
      startUpload: vi.fn<SyncEngineApi['startUpload']>(async (_root, request) => ({
        status: 'committed', upload_id: null, piece_bytes: 4_194_304, missing: [],
        result: { version_id: THUMBNAIL_VERSION, replaced: null, node: { ...fileNodeView(), id: request.node_id,
          content: { version_id: THUMBNAIL_VERSION, seq: 1, sha256: request.sha256, size: request.size } } },
      })),
    });
    if (tracked) await putFile(f.store, f.vault);
    await f.start({ ...binding(f.server), role: 'editor' });
    const runtime = runtimeOf(f.engine);
    await runtime.attachmentsReady();
    if (!tracked) {
      await f.vault.writeBinary('scan.pdf', new Uint8Array(16));
      await routingSettled(f.engine);
    }
    expect((await runtime.uploadSnapshot()).entries).toMatchObject([{ state: 'too-large' }]);
    await f.vault.writeText('scan.pdf', 'fits');
    expect((await runtime.uploadSnapshot(true)).entries).toMatchObject([
      { state: 'pending', diskGeneration: expect.any(String) },
    ]);
    await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'ready', count: 0 });
    expect(vi.mocked(f.api.startUpload).mock.calls[0]?.[1]).toMatchObject({ size: 4, sha256: await sha256('fits') });
    expect(await f.store.unsyncable()).toEqual([]);
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it('Leave counts a second pending upload parked behind the root quota', async () => {
    const f = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      startUpload: vi.fn(async () => {
        throw new SyncApiError('quota_exceeded', 'full', { usedBytes: 100, quotaBytes: 100, owner: 'you' });
      }),
    });
    await putFile(f.store, f.vault);
    await f.start({ ...binding(f.server), role: 'editor' });
    await waitFor(() => !!f.engine.getStatus().files.quotaBlocked, 'quota did not park');
    const attempts = vi.mocked(f.api.startUpload).mock.calls.length;
    await f.vault.writeText('second.bin', 'pending');
    const progress = vi.fn();
    await expect(f.engine.prepareLeave(VAULT_ID, progress, new AbortController().signal))
      .resolves.toEqual({ state: 'blocked', count: 2 });
    expect(progress).not.toHaveBeenCalled();
    expect(f.api.startUpload).toHaveBeenCalledTimes(attempts);
    await f.engine.finishLeave(VAULT_ID, false);

    // The same quota-parked identity can still have a runnable tree mutation.
    f.api.applyOps = vi.fn<SyncEngineApi['applyOps']>(async (_root, ops) => ({
      results: ops.map(({ op_id }) => ({ op_id, status: 'ok', node: fileNodeView() })),
    }));
    await f.store.mutate({ enqueueOps: [{ type: 'rename', node_id: FILE_ID, name: 'scan.pdf',
      originPath: 'old.pdf', op_id: 'b'.repeat(32) }] });
    await expect(f.engine.prepareLeave(VAULT_ID, progress, new AbortController().signal))
      .resolves.toEqual({ state: 'blocked', count: 2 });
    expect(await f.store.queued()).toEqual([]);
    expect(f.api.startUpload).toHaveBeenCalledTimes(attempts);
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it('Leave drains a rename while missing attachment bytes require consent', async () => {
    const f = await makeFixture({ getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }) });
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const runtime = runtimeOf(f.engine);
    vi.spyOn(runtime as unknown as { topDeleted(): boolean }, 'topDeleted').mockReturnValue(true);
    await f.store.putTransfer({ nodeId: FILE_ID, sha256: await sha256('gone'), uploadId: null, queuedAt: 1,
      size: 4, baseVersionId: null });
    await f.store.mutate({ enqueueOps: [{ type: 'rename', node_id: FILE_ID, name: 'scan.pdf',
      originPath: 'old.pdf', op_id: 'b'.repeat(32) }] });
    const answer = deferred<void>(), settled = vi.fn(), progress = vi.fn();
    f.api.applyOps = vi.fn<SyncEngineApi['applyOps']>(async (_root, ops) => {
      await answer.promise;
      return { results: ops.map(({ op_id }) => ({ op_id, status: 'ok', node: fileNodeView() })) };
    });
    const prepared = f.engine.prepareLeave(VAULT_ID, progress, new AbortController().signal).then(settled);
    try {
      await vi.waitFor(() => expect(f.api.applyOps).toHaveBeenCalled());
      expect(progress).toHaveBeenCalledWith(1);
      expect(settled).not.toHaveBeenCalled();
    } finally { answer.resolve(); }
    await prepared;
    expect(await f.store.queued()).toEqual([]);
    expect(await f.store.transfers()).toHaveLength(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'blocked', count: 1 });
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it('Leave admits a second disk-only edit after the first retry pass', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const cancel = new AbortController();
    await f.vault.writeText('Note.md', 'hello first');
    const listing = await f.api.listVaults();
    const retry = vi.spyOn(runtimeOf(f.engine), 'retryUploads');
    vi.spyOn(f.api, 'listVaults').mockResolvedValueOnce(listing).mockImplementationOnce(async () => {
      // The first generation is acknowledged. No vault callback for the next one.
      expect(retry).toHaveBeenCalledOnce();
      expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello first');
      await f.vault.writeText('Note.md', 'hello second');
      return listing;
    });
    const settled = vi.fn();
    const prepared = f.engine.prepareLeave(VAULT_ID, vi.fn(), cancel.signal);
    void prepared.then(settled, settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'ready', count: 0 }));
      expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello second');
      expect(await f.store.noteUploads()).toEqual([]);
      await f.engine.finishLeave(VAULT_ID, false);
    } finally { cancel.abort(); }
  });

  it('Leave propagates unexpected listing errors and releases admission at either check', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const listing = await f.api.listVaults();
    const requests = vi.spyOn(f.api, 'listVaults');
    for (const final of [false, true]) {
      for (const error of [new SyncApiError('invalid_response', 'bad listing'),
        new SyncApiError('unavailable', 'server failed'), new Error('unexpected')]) {
        if (final) requests.mockResolvedValueOnce(listing);
        requests.mockRejectedValueOnce(error);
        await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal)).rejects.toBe(error);
        expect(f.engine.isReadOnly('Note.md')).toBe(false);
      }
      if (final) requests.mockResolvedValueOnce(listing);
      requests.mockRejectedValueOnce(new SyncApiError('auth', 'signed out'));
      await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
        .resolves.toEqual({ state: 'offline', count: 0 });
      expect(f.engine.isReadOnly('Note.md')).toBe(false);
    }
    await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'ready', count: 0 });
    await f.engine.finishLeave(VAULT_ID, false);
  });

  it('offline returns move-back readiness and retains all pending work', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const op = { type: 'delete' as const, node_id: 'd'.repeat(32), op_id: 'e'.repeat(32), originPath: 'Gone.md' };
    await f.store.mutate({ enqueueOps: [op] });
    f.api.listVaults = vi.fn(async () => { throw new SyncApiError('network', 'offline'); });
    await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'offline', count: 0 });
    expect(f.api.listVaults).toHaveBeenCalled();
    expect(await f.store.queued()).toMatchObject([op]);
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it.each([true, false])('Leave waits for folder-only work without counting files (abort: %s)', async (abort) => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const answer = deferred<void>();
    f.api.applyOps = vi.fn<SyncEngineApi['applyOps']>(async (_root, ops) => {
      await answer.promise;
      return { results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })) };
    });
    await f.store.mutate({ enqueueOps: [{ type: 'delete', node_id: 'd'.repeat(32),
      op_id: 'e'.repeat(32), kind: 'folder', originPath: 'Empty' }] });
    const progress = vi.fn(), settled = vi.fn(), cancel = new AbortController();
    const prepared = f.engine.prepareLeave(VAULT_ID, progress, cancel.signal);
    void prepared.then(settled, settled);
    try {
      await vi.waitFor(() => expect(f.api.applyOps).toHaveBeenCalled());
      expect(progress).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      if (abort) {
        cancel.abort();
        await expect(prepared).rejects.toMatchObject({ name: 'AbortError' });
        expect(f.engine.isReadOnly('Note.md')).toBe(false);
        expect(await f.store.queued()).toHaveLength(1);
      }
    } finally { answer.resolve(); }
    if (!abort) {
      await expect(prepared).resolves.toEqual({ state: 'ready', count: 0 });
      expect(f.engine.isReadOnly('Note.md')).toBe(true);
      await f.engine.finishLeave(VAULT_ID, false);
    }
    await vi.waitFor(async () => expect(await f.store.queued()).toEqual([]));
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it('one badge wins and restarts preserve its meaning', async () => {
    const f = await makeFixture();
    expect(f.engine.getStatus().notUploaded).toBe(0);
    await putFile(f.store, f.vault);
    const update = new Y.Doc();
    update.getText('content').insert(0, 'local');
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(update), 'a'.repeat(32));
    update.destroy();
    await f.store.putTransfer({ nodeId: FILE_ID, sha256: await sha256('local attachment'),
      uploadId: null, queuedAt: 1, size: 16, baseVersionId: null });
    await f.store.mutate({ putUnsyncable: [
      { nodeId: 'b'.repeat(32), path: 'big.bin', reason: 'too-large', kind: 'file' },
      { nodeId: 'c'.repeat(32), path: 'bad.pdf', reason: 'invalid_name', kind: 'file' },
    ] });
    f.api.capabilities = async () => { throw new SyncApiError('network', 'offline'); };
    for (let attempt = 0; attempt < 2; attempt++) {
      await f.start(binding(f.server)).catch(() => undefined);
      expect(f.engine.getStatus().state).toBe('offline');
      expect(f.engine.status().roots.get(VAULT_ID)?.notUploaded).toBe(2);
      expect(f.engine.getStatus().notUploaded).toBe(2);
      expect(f.engine.badgeFor('Note.md')).toEqual({ badge: 'not-uploaded', detail: 'Not uploaded' });
      expect(f.engine.badgeFor('scan.pdf')).toEqual({ badge: 'not-uploaded', detail: 'Not uploaded' });
      expect(f.engine.badgeFor('big.bin')).toEqual({ badge: 'too-large', detail: 'Too large to sync' });
      expect(f.engine.badgeFor('bad.pdf')).toEqual({ badge: 'not-synced', detail: 'Not synced' });
      expect(await runtimeOf(f.engine).uploadSnapshot()).toMatchObject({ blocked: 1, discardCount: 3 });
    }
    await f.store.acknowledgeNote(NOTE_ID, 'a'.repeat(32));
    await f.store.putTransfer({ ...(await f.store.transfers())[0]!, acknowledgedSeq: 1 });
    await f.start(binding(f.server)).catch(() => undefined);
    expect(f.engine.badgeFor('Note.md')).toBeNull();
    expect(f.engine.badgeFor('scan.pdf')).toBeNull();
    expect(f.engine.getStatus().notUploaded).toBe(0);
  });

  it('a deletion counts once while awaiting routing and while queued without a visible file', async () => {
    const fixture = await makeFixture({ applyOps: async () => { throw new SyncApiError('network', 'offline'); } });
    await fixture.start(binding(fixture.server));
    const runtime = runtimeOf(fixture.engine);
    await fixture.vault.deleteFile('Note.md');
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_ID, path: 'Note.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
    advanceDeleteWindow(fixture);
    await waitFor(() => fixture.engine.getStatus().queued === 1, 'delete was not queued');
    expect(fixture.engine.getStatus().notUploaded).toBe(1);
    expect((await runtime.uploadSnapshot()).discardCount).toBe(1);
  });

  it.each([false, true])('a failed delete enqueue stays pending after routing (queued rename to B.md: %s)', async (rename) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await makeFixture({ applyOps: async () => { throw new SyncApiError('network', 'offline'); } });
    await f.start(binding(f.server));
    const runtime = runtimeOf(f.engine);
    const path = rename ? 'B.md' : 'Note.md';
    if (rename) {
      await f.vault.rename('Note.md', path);
      f.vault.emit({ type: 'rename', oldPath: 'Note.md', path, kind: 'file' });
      await routingSettled(f.engine);
      expect(await f.store.queued()).toMatchObject([{ type: 'rename', node_id: NOTE_ID, originPath: path }]);
    }
    const mutate = runtime.store.mutate.bind(runtime.store);
    let failed = false;
    vi.spyOn(runtime.store, 'mutate').mockImplementation(async (mutation) => {
      if (!failed && mutation.enqueueOps?.some((op) => op.type === 'delete')) {
        failed = true;
        throw new Error('queue busy');
      }
      return mutate(mutation);
    });
    await f.vault.deleteFile(path);
    advanceDeleteWindow(f);
    await routingSettled(f.engine);
    expect(failed).toBe(true);
    if (rename) {
      const renamed = { ...nodeView(), name: path, revision: 2, text_sha256: await sha256('hello') };
      f.api.applyOps = async (_root, ops) => ({
        results: ops.map(({ op_id }) => ({ op_id, status: 'ok', node: renamed })),
      });
      await (runtime as unknown as { tree: TreeSync }).tree.flush();
    }
    expect(await f.store.queued()).toEqual([]);
    await waitFor(() => runtime.getStatus().queued === 0, 'rename acknowledgement was not published');
    expect(runtime.getStatus().notUploaded).toBe(1);
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_ID, path, state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
    expect(await f.registry.deferredVaultChanges()).toEqual([]);
    await f.vault.writeText(path, 'hello');
    expect((await runtime.uploadSnapshot()).entries).toEqual([]);
  });

  it('a trailing refresh retains a failed delete when another status request arrives after routing', async () => {
    const f = await makeFixture();
    await f.start(binding(f.server));
    const runtime = runtimeOf(f.engine);
    const status = runtime as unknown as { refreshStatus(): Promise<void> };
    const listing = deferred<void>(), release = deferred<void>();
    const list = f.vault.list.bind(f.vault);
    vi.spyOn(f.vault, 'list').mockImplementationOnce(async () => {
      listing.resolve();
      await release.promise;
      return list();
    });
    const mutate = runtime.store.mutate.bind(runtime.store);
    vi.spyOn(runtime.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.enqueueOps?.some((op) => op.type === 'delete')) throw new Error('queue busy');
      return mutate(mutation);
    });
    const reading = status.refreshStatus();
    try {
      await listing.promise;
      await f.vault.deleteFile('Note.md');
      advanceDeleteWindow(f);
      const routing = f.engine as unknown as { arrivals: Map<unknown, number> };
      await waitFor(() => routing.arrivals.size === 0, 'delete was not routed');
      void status.refreshStatus();
    } finally { release.resolve(); }
    await reading;
    expect(runtime.getStatus().lastError).toContain('queue busy');
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_ID, path: 'Note.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
  });

  it.each([false, true])('a cold offline deletion stays visible after routing without new deferral (renamed: %s)', async (rename) => {
    const f = await makeFixture();
    f.api.capabilities = async () => { throw new SyncApiError('network', 'offline'); };
    await f.start(binding(f.server)).catch(() => undefined);
    const runtime = runtimeOf(f.engine);
    expect(runtime.canHandleChanges()).toBe(false);
    const journal = vi.spyOn(f.registry, 'deferVaultChanges');
    const path = rename ? 'B.md' : 'Note.md';
    if (rename) {
      await f.vault.rename('Note.md', path);
      f.vault.emit({ type: 'rename', oldPath: 'Note.md', path, kind: 'file' });
      await routingSettled(f.engine);
      expect((await runtime.uploadSnapshot()).entries).toMatchObject([{ nodeId: NOTE_ID, path }]);
    }
    await f.vault.deleteFile(path);
    advanceDeleteWindow(f);
    await routingSettled(f.engine);
    expect(await f.store.queued()).toEqual([]);
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_ID, path, state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
    expect(f.engine.getStatus().notUploaded).toBe(1);
    expect(journal).not.toHaveBeenCalled();
    await f.engine.onResume();
    expect((await runtime.uploadSnapshot()).entries).toMatchObject([{ nodeId: NOTE_ID, path }]);
    await f.vault.writeText('Note.md', 'hello');
    expect((await runtime.uploadSnapshot()).entries).toEqual([]);
  });

  it('a rejected rename requires consent while independent text on the same note counts once', async () => {
    const f = await makeFixture({ applyOps: async (_server, _root, ops) => ({
      results: ops.map(({ op_id }) => ({ op_id, status: 'invalid_name', node: null })),
    }) });
    await f.store.mutate({ enqueueOps: [{ type: 'rename', node_id: NOTE_ID,
      op_id: 'b'.repeat(32), originPath: 'Note.md', name: 'Note.md' }] });
    await f.start(binding(f.server));
    const runtime = runtimeOf(f.engine);
    expect(await f.store.queued()).toEqual([]);
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ state: 'refused', nodeId: NOTE_ID }], blocked: 1, progressing: 0, discardCount: 0,
    });
    await f.vault.writeText('Note.md', 'independent edit');
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_ID }], blocked: 1, progressing: 0, discardCount: 1,
    });
  });

  it('a rejected delete without a restorable node fails closed for that identity', async () => {
    const f = await makeFixture({ applyOps: async (_server, _root, ops) => ({
      results: ops.map(({ op_id }) => ({ op_id, status: 'nested_root', node: null })),
    }) });
    await f.store.mutate({ enqueueOps: [{ type: 'delete', node_id: FILE_ID,
      op_id: 'b'.repeat(32), originPath: 'lost.pdf' }] });
    await f.start(binding(f.server));
    const runtime = runtimeOf(f.engine);
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: FILE_ID }], blocked: 1, progressing: 0, discardCount: 1,
    });
    expect(runtime.getStatus().lastError).toContain('lost.pdf');
  });

  it('a failed inventory still publishes its queued trailing refresh', async () => {
    const f = await makeFixture();
    f.api.capabilities = async () => { throw new SyncApiError('network', 'offline'); };
    await f.start(binding(f.server)).catch(() => undefined);
    const runtime = runtimeOf(f.engine);
    const list = vi.spyOn(f.vault, 'list').mockRejectedValueOnce(new Error('vault unavailable'));
    await f.vault.writeText('Note.md', 'changed');
    const change = { type: 'modify', kind: 'file', path: 'Note.md' } as const;
    await Promise.allSettled([runtime.handleChange(change), runtime.handleChange(change)]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(runtime.getStatus().notUploaded).toBe(1);
    expect(runtime.getStatus().state).toBe('offline');
  });

  it('an unreadable attachment blocks Leave while startup and working notes proceed', async () => {
    const clock = new FakeClock();
    const f = await makeFixture({ clock, getTree: async () => ({ seq: 1, nodes: [nodeView(), fileNodeView()] }) });
    await putFile(f.store, f.vault);
    const read = f.vault.readBinary.bind(f.vault);
    const unreadable = vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      if (path === 'scan.pdf') throw new Error('permission denied');
      return read(path);
    });
    await f.start(binding(f.server));
    const runtime = runtimeOf(f.engine);
    expect(runtime.canHandleChanges()).toBe(true);
    expect(await runtime.uploadSnapshot()).toMatchObject({
      entries: [{ path: 'scan.pdf' }], blocked: 1, progressing: 0, discardCount: 1,
    });
    expect(runtime.getStatus().lastError).toMatch(/scan\.pdf.*permission denied/);
    expect(f.engine.badgeFor('scan.pdf')?.badge).toBe('needs-attention');
    const doc = await f.engine.attach(NOTE_ID, 'live');
    doc.getText('content').insert(5, ' world');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'hello world', 'working note did not sync');
    unreadable.mockRestore();
    clock.advance(1_000);
    await runtime.attachmentsReady();
    await waitFor(() => runtime.getStatus().notUploaded === 1 && !runtime.getStatus().lastError,
      'attachment recovery was not published');
  });

  it('a revoked root rechecks roles without spending the signed-out allowance', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const refresh = vi.spyOn(f.api, 'onUnauthorized');
    const list = vi.spyOn(f.api, 'listVaults');
    for (const role of ['manager', 'editor', 'manager'] as const) {
      list.mockResolvedValue({ vaults: [{ id: VAULT_ID, name: 'Test vault', role, ownerName: 'Alex'}] });
      const socketCount = f.feedSockets.length;
      f.feedSockets.at(-1)!.message({ type: 'revoked', root_id: VAULT_ID });
      await waitForAsync(async () => (await f.store.getBinding())?.role === role, 'shared role was not refreshed');
      await f.engine.accessSettled;
      expect((await f.store.getBinding())?.role).toBe(role);
      expect(f.engine.getStatus().state).not.toBe('signed-out');
      expect(f.feedSockets).toHaveLength(socketCount + 1);
      expect(f.feedSockets[socketCount - 1]?.closes).toEqual([{ code: 1000, reason: 'revoked' }]);
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(list.mock.calls.every(([options]) => options?.includeShared === true)).toBe(true);
  });

  it('persists the first shared binding even when the listing confirms its role', async () => {
    const f = await makeFixture();
    const viewer = { ...binding(f.server), role: 'viewer' as const, ownerName: 'Alex' };
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    await f.engine.start(viewer);
    expect(await f.store.getBinding()).toEqual(viewer);
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
  });

  it('upgrade switches editors to editable and reconnects edit passes', async () => {
    const f = await makeFixture({ openPaths: ['Note.md'] });
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    await f.engine.attach(NOTE_ID, 'live');
    const passes = vi.spyOn(f.api, 'issuePasses');
    const sockets = f.docSockets.length;
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex'}] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
    expect(f.docSockets.length).toBe(sockets);
    expect(passes).toHaveBeenCalledWith([NOTE_ID], writeGuard);
    const doc = await f.engine.attach(NOTE_ID, 'live');
    doc.getText('content').insert(5, ' editable');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'hello editable', 'upgraded edit did not sync');
  });

  it('downgrade with two unsent files resets all refused state and announces once', async () => {
    const f = await makeFixture();
    const note = (await f.store.nodes())[0]!;
    const received = 'e'.repeat(32);
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'received');
    f.server.kapi.documents.set(received, Y.encodeStateAsUpdate(doc));
    await f.store.appendUpdate(received, Y.encodeStateAsUpdate(doc));
    await f.vault.writeText('Received.md', 'received');
    await f.vault.rename('Note.md', 'Private.md');
    await f.vault.writeText('Private.md', 'private');
    await f.store.mutate({
      putNodes: [{ ...note, path: 'Private.md', name: 'Private.md', handoverBaseline: Y.encodeStateAsUpdate(doc) },
        { ...note, id: received, path: 'Received.md', name: 'Received.md', syncedSha256: await sha256('received') }],
      enqueueOps: [{ type: 'rename', node_id: NOTE_ID, name: 'Private.md', op_id: 'b'.repeat(32), originPath: 'Note.md' }],
      putPendingHooks: [{ kind: 'noteCreatedLocally', nodeId: NOTE_ID }],
    });
    for (const letter of ['c', 'd']) {
      doc.getText('content').insert(0, letter);
      await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(doc), letter.repeat(32));
    }
    doc.destroy();
    await putFile(f.store, f.vault);
    await f.store.putTransfer({ nodeId: FILE_ID, uploadId: 'a'.repeat(32), sha256: await sha256('local attachment'),
      size: 16, baseVersionId: null, queuedAt: 1 });
    const sharedBytes = new TextEncoder().encode('shared');
    f.api.downloadRange = vi.fn(async () => sharedBytes);
    f.api.getTree = async () => ({ seq: 1, nodes: [nodeView(),
      { ...nodeView(), id: received, name: 'Received.md', text_sha256: await sha256('received') },
      { ...fileNodeView(), content: { version_id: THUMBNAIL_VERSION, seq: 1, sha256: await sha256('shared'), size: 6 } }] });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    await f.start({ ...binding(f.server), role: 'editor' });
    expect(messages.slice(start)).toEqual(['Test vault is now view-only for you · 2 unsent changes discarded']);
    expect(await f.store.noteUploads()).toEqual([]);
    expect(await f.store.queued()).toEqual([]);
    expect(await f.store.transfers()).toEqual([]);
    expect(await f.store.pendingHooks()).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.readText('Received.md')).toBe('received');
    expect(await f.vault.readBinary('scan.pdf')).toEqual(sharedBytes);
    expect(await f.vault.pathExists('Private.md')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  async function rejectedRenameFixture() {
    const f = await makeFixture();
    const id = 'b'.repeat(32);
    await f.vault.writeText('Renamed/local.bin', 'keep me');
    await f.vault.writeText('Renamed/refused.md', 'discard me');
    const exclusion = { nodeId: 'd'.repeat(32), path: 'Renamed/local.bin', kind: 'file', reason: 'preserved-local' } as const;
    await f.store.mutate({
      putNodes: [{ id, name: 'Renamed', path: 'Renamed', parentId: null, kind: 'folder',
        revision: 1, syncedSha256: null, mtime: 0, size: 0 }],
      putUnsyncable: [exclusion],
      enqueueOps: [{ type: 'rename', node_id: id, name: 'Renamed', op_id: 'c'.repeat(32), originPath: 'Shared' }],
    });
    f.api.getTree = async () => ({ seq: 1, nodes: [nodeView(), { ...nodeView(), id, kind: 'folder', name: 'Shared' }] });
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    const moved = { ...exclusion, path: 'Shared/local.bin' };
    const editor = { ...binding(f.server), role: 'editor' as const };
    return { f, id, editor, exclusion, moved };
  }

  it('downgrade keeps preserved-local children under a rejected rename when the authoritative folder is occupied', async () => {
    const { f, id, editor, exclusion } = await rejectedRenameFixture();
    await f.vault.createFolder('Shared');
    await f.start(editor);
    expect(await f.vault.readText('Renamed/local.bin')).toBe('keep me');
    expect(await f.store.unsyncable()).toEqual([exclusion]);
    expect(await f.vault.pathExists('Renamed/refused.md')).toBe(false);
    expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id, path: 'Shared' }));
  });

  it('downgrade keeps preserved-local children in place if destination protection cannot be saved', async () => {
    const { f, editor, exclusion, moved } = await rejectedRenameFixture();
    const rename = vi.spyOn(f.vault, 'rename');
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.putUnsyncable?.some(({ path }) => path === moved.path)) throw new Error('cannot protect destination');
      await mutate(mutation);
    });
    await expect(f.start(editor)).rejects.toThrow('cannot protect destination');
    expect(rename).not.toHaveBeenCalled();
    expect(await f.vault.readText(exclusion.path)).toBe('keep me');
    expect(await f.store.unsyncable()).toEqual([exclusion]);
  });

  it('downgrade keeps preserved-local children protected if the rename cannot be observed', async () => {
    const { f, editor, exclusion, moved } = await rejectedRenameFixture();
    vi.spyOn(f.vault, 'rename').mockResolvedValueOnce(undefined);
    await expect(f.start(editor)).rejects.toThrow('Could not verify rename');
    expect(await f.store.unsyncable()).toEqual([exclusion, moved]);
    expect(await f.vault.readText(exclusion.path)).toBe('keep me');
    await f.start((await f.store.getBinding())!);
    expect(await f.vault.readText(moved.path)).toBe('keep me');
    expect(await f.store.unsyncable()).toEqual([moved]);
  });

  it.each([false, true])('downgrade keeps preserved-local children after moving a folder (exclusion write fails: %s)', async (fail) => {
    const { f, id, editor, exclusion, moved } = await rejectedRenameFixture();
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, to) => {
      expect.soft(await f.store.unsyncable()).toEqual([exclusion, moved]);
      await rename(from, to);
    });
    if (fail) {
      const mutate = f.store.mutate.bind(f.store);
      const fault = vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
        if (mutation.deleteUnsyncablePaths?.includes(exclusion.path)) throw new Error('cannot retire exclusion');
        await mutate(mutation);
      });
      await expect(f.start(editor)).rejects.toThrow('cannot retire exclusion');
      fault.mockRestore();
      expect(await f.vault.readText(moved.path)).toBe('keep me');
      expect.soft(await f.store.unsyncable()).toEqual([exclusion, moved]);
      // Commit the observed move before dropping either exclusion. Restart
      // must not infer that this occupant moved just because the source is gone.
      expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id, path: 'Shared' }));
      await f.start((await f.store.getBinding())!);
    } else await f.start(editor);
    expect(await f.vault.readText(moved.path)).toBe('keep me');
    expect(await f.store.unsyncable()).toEqual(fail ? [exclusion, moved] : [moved]);
    expect(await f.vault.pathExists('Shared/refused.md')).toBe(false);
    expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id, path: 'Shared' }));
  });

  it('a protected destination alone cannot prove a folder move after interrupted publication', async () => {
    const { f, id, editor, exclusion, moved } = await rejectedRenameFixture();
    const mutate = f.store.mutate.bind(f.store);
    const fault = vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.putTreeNodes?.some((node) => node.id === id && node.path === 'Shared')) throw new Error('cannot record move');
      await mutate(mutation);
    });
    await expect(f.start(editor)).rejects.toThrow('cannot record move');
    fault.mockRestore();
    expect(await f.store.unsyncable()).toEqual([exclusion, moved]);
    expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id, path: 'Renamed' }));
    await f.vault.rename('Shared', 'Aside');
    await f.vault.writeText('Shared/private.md', 'unrelated');
    await expect(f.start((await f.store.getBinding())!)).rejects.toThrow('Unverified remote move destination');
    expect(await f.vault.readText('Shared/private.md')).toBe('unrelated');
    expect(await f.vault.readText('Aside/local.bin')).toBe('keep me');
    expect(await f.store.unsyncable()).toEqual([exclusion, moved]);
    expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id, path: 'Renamed' }));
  });

  it('downgrade with zero unsent files announces only the change of role', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(start)).toEqual(['Test vault is now view-only for you']);
  });

  it('an offline editor that missed both role changes uploads when the server admits it', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const };
    await f.start(shared);
    await f.engine.attach(NOTE_ID, 'once');
    await f.engine.stop();
    await f.vault.writeText('Note.md', 'hello offline');
    await f.start(shared);
    await f.engine.attach(NOTE_ID, 'live');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'hello offline', 'offline edit did not upload');
  });

  it('a confirmed queued restore refusal discards only the manager-only operation without a downgrade', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const forbidden = 'b'.repeat(32);
    const tree = (runtimeOf(f.engine) as unknown as { tree: TreeSync }).tree;
    const apply = vi.spyOn(f.api, 'applyOps').mockRejectedValueOnce(new SyncApiError('not_found', 'not visible'));
    const listing = vi.spyOn(f.api, 'listVaults');
    await f.store.mutate({ enqueueOps: [
      { op_id: 'a'.repeat(32), type: 'restore', node_id: forbidden },
      { op_id: 'c'.repeat(32), type: 'rename', node_id: NOTE_ID, name: 'Note.md', expected_revision: 1 },
    ] });
    await tree.flush();
    expect(listing).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenLastCalledWith(VAULT_ID, [expect.objectContaining({ node_id: NOTE_ID })], writeGuard);
    expect(await f.store.queued()).toEqual([]);
    expect(f.engine.roleGate?.role()).toBe('editor');
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('counts a volatile edit even when the local append never succeeds', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const doc = await f.engine.attach(NOTE_ID, 'live');
    const append = f.store.appendUpdate.bind(f.store);
    vi.spyOn(f.store, 'appendUpdate').mockImplementation(async (id, update, uploadId) => {
      if (uploadId) throw new Error('disk full');
      await append(id, update, uploadId);
    });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    doc.getText('content').insert(5, ' memory only');
    await waitFor(() => f.engine.getStatus().pendingDocumentUpdates > 0, 'pending edit was not retained');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(start)).toEqual(['Test vault is now view-only for you · 1 unsent changes discarded']);
    expect(await f.store.noteUploads()).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.server.liveText(NOTE_ID)).toBe('hello');
  });

  it('a queued rename retries transient errors and reverts on a confirmed write refusal without a kick', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const ops = vi.spyOn(f.api, 'applyOps').mockRejectedValue(new SyncApiError('unavailable', 'try again'));
    await f.vault.rename('Note.md', 'Private.md');
    f.vault.emit({ type: 'rename', oldPath: 'Note.md', path: 'Private.md', kind: 'file' });
    await routingSettled(f.engine);
    expect(await f.store.queued()).toHaveLength(1);
    expect(await f.vault.readText('Private.md')).toBe('hello');
    ops.mockImplementation(async () => {
      f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
      throw new SyncApiError('not_found', 'write refused');
    });
    await (runtimeOf(f.engine) as unknown as { tree: TreeSync }).tree.flush();
    await f.engine.accessSettled;
    expect(await f.store.queued()).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.pathExists('Private.md')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
  });

  it('downgrade removes rejected creates and restores tracked edits before replay', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'offline note');
    await putFile(f.store, f.vault);
    await f.vault.writeText('New.md', 'offline creation');
    const id = 'c'.repeat(32);
    await f.store.mutate({ putNodes: [{ id, name: 'New.md', path: 'New.md', parentId: null,
      kind: 'note', revision: 1, syncedSha256: null, mtime: 0, size: 16 }],
      enqueueOps: [{ op_id: 'd'.repeat(32), type: 'create', node_id: id, parent_id: null,
        name: 'New.md', kind: 'note' }] });
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    const apply = vi.spyOn(f.api, 'applyOps');
    await f.start(shared);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.vault.pathExists('New.md')).toBe(false);
    expect(await f.vault.pathExists('scan.pdf')).toBe(false);
    expect(f.vault.calls.filter((call) => call.method === 'trash')).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.store.queued()).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
  });

  it.each(['kick', 'left'] as const)('a migrated vault-top loss removes only tracked files and records the restricted fallback (%s)', async (reason) => {
    const f = await makeFixture();
    const old = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex',
      rescueFolder: 'Unsynced changes', rescueFolderNonce: 'a'.repeat(32) };
    await f.vault.writeText('Unsynced changes/keep.md', 'private');
    await f.start(old);
    expect(f.engine.rootForPath('Unsynced changes/keep.md')).toBeNull();
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const noticeStart = messages.length;
    f.api.listVaults = async () => ({ vaults: [] });
    const monitor = f.engine.accessMonitor!;
    await monitor.check(reason);
    await f.engine.accessSettled;
    await monitor.check('refusal');
    expect(await f.store.getBinding()).toBeNull();
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    expect(f.vault.calls.filter((c) => c.method === 'trash')).toEqual([]);
    expect(f.engine.getStatus().lastError).toContain('Unverified cleanup placement');
    expect(await f.vault.readText('Unsynced changes/keep.md')).toBe('private');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(messages.slice(noticeStart).filter((message) => message === (reason === 'left'
      ? 'You left Test vault' : 'Alex stopped sharing Test vault with you'))).toHaveLength(1);
  });

  it('a downgrade with many unsynced files shows one notice, with the discard count', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'offline note');
    await f.vault.writeText('A.md', 'a');
    await f.vault.writeText('B.md', 'b');
    await f.vault.writeText('C.md', 'c');
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const noticeStart = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    await f.start(shared);
    await f.engine.accessSettled;
    expect(messages.slice(noticeStart)).toEqual(['Test vault is now view-only for you · 4 unsent changes discarded']);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('a live downgrade shows one notice even with many unsynced files', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    await f.vault.writeText('A.md', 'a');
    await f.vault.writeText('B.md', 'b');
    await f.vault.writeText('C.md', 'c');
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const noticeStart = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(noticeStart)).toEqual(['Test vault is now view-only for you · 3 unsent changes discarded']);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('counts deferred admissions once after the role flips but before old work drains', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const gate = f.engine.roleGate!;
    const admit = gate.admit.bind(gate);
    const entered = deferred<void>();
    const release = deferred<void>();
    let blocked = true;
    vi.spyOn(gate, 'admit').mockImplementation(async (change) => {
      if (blocked) {
        blocked = false;
        entered.resolve();
        await release.promise;
      }
      return admit(change);
    });
    await f.vault.writeBinary('A.bin', new TextEncoder().encode('a'));
    await f.vault.writeBinary('B.bin', new TextEncoder().encode('b'));
    await f.vault.writeBinary('C.bin', new TextEncoder().encode('c'));
    await entered.promise;
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const noticeStart = messages.length;
    f.api.listVaults = async () => ({ vaults: [{
      id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }] });

    await f.engine.accessMonitor!.check('kick');
    release.resolve();
    await f.engine.accessSettled;

    expect(messages.slice(noticeStart)).toEqual(['Test vault is now view-only for you · 3 unsent changes discarded']);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('drains a suspended admission before propagating failed role persistence', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const gate = f.engine.roleGate!;
    const entered = deferred<void>();
    const release = deferred<void>();
    const admissionFinished = deferred<void>();
    await f.vault.writeText('Late.bin', 'late');
    const admission = (async () => {
      entered.resolve();
      await release.promise;
      await gate.admit({ type: 'create', path: 'Late.bin', kind: 'file' });
      admissionFinished.resolve();
    })();
    (runtimeOf(f.engine) as unknown as { changeTail: Promise<void> }).changeTail = admission;
    await entered.promise;
    const persistBinding = f.store.setBinding.bind(f.store);
    let failRoleCheckpoint = true;
    vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (failRoleCheckpoint && next?.role === 'viewer' && next.accessReset === true) {
        failRoleCheckpoint = false;
        throw new Error('role checkpoint unavailable');
      }
      await persistBinding(next);
    });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const noticeStart = messages.length;
    f.api.listVaults = async () => ({ vaults: [{
      id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }] });

    await expect(f.engine.accessMonitor!.check('kick')).rejects.toThrow('role checkpoint unavailable');
    let batchEnded = false;
    let batchError: unknown;
    const settled = f.engine.accessSettled.then(
      () => { batchEnded = true; },
      (error: unknown) => { batchEnded = true; batchError = error; },
    );
    await Promise.resolve();
    const endedBeforeRelease = batchEnded;
    release.resolve();
    await admissionFinished.promise;
    await settled;

    expect(endedBeforeRelease).toBe(false);
    expect(batchError).toEqual(new Error('role checkpoint unavailable'));
    expect(messages.slice(noticeStart)).toEqual([]);
  });

  it('removal reports the unique frozen file count', async () => {
    const onAccessLost = vi.fn();
    const f = await makeFixture({ onAccessLost });
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.registry.putRoot({ rootId: VAULT_ID, path: 'Placed', kind: 'folder', state: 'active',
      name: shared.vaultName, role: 'editor', ownerName: 'Alex', storeName: f.storeName });
    await f.vault.rename('Note.md', 'Placed/Note.md');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    for (const name of ['A', 'B', 'C']) await f.vault.writeText(`Placed/${name}.md`, name);
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    f.api.listVaults = async () => ({ vaults: [] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(start)).toEqual(['Alex stopped sharing Test vault with you · 3 unsent changes discarded']);
    expect(onAccessLost).toHaveBeenCalledExactlyOnceWith();
    expect(await f.vault.pathExists('Placed')).toBe(false);
  });

  it('an approaching disk save cannot become a second discarded edit', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const pending = new Y.Doc();
    pending.getText('content').insert(0, 'pending');
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(pending), 'a'.repeat(32));
    pending.destroy();
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    f.api.listVaults = async () => ({ vaults: [] });
    await f.vault.writeText('Note.md', 'pending');
    f.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
    await f.engine.accessMonitor!.check('left');
    await f.engine.accessSettled;
    expect(messages.slice(start)).toEqual(['You left Test vault · 1 unsent changes discarded']);
    expect(await f.vault.pathExists('Note.md')).toBe(false);
  });

  it('a stopped engine does not clean up a Leave queued behind its role change', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const beforeLeave = deferred<Awaited<ReturnType<SyncEngineApi['listVaults']>>>();
    const afterLeave = deferred<Awaited<ReturnType<SyncEngineApi['listVaults']>>>();
    const listing = vi.spyOn(f.api, 'listVaults')
      .mockReturnValueOnce(beforeLeave.promise)
      .mockReturnValueOnce(afterLeave.promise);
    const trash = vi.spyOn(f.vault, 'trash');
    const monitor = f.engine.accessMonitor!;
    const checking = monitor.check('feed');
    const leaving = monitor.check('left');
    beforeLeave.resolve({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    await expect(checking).resolves.toBe('changed');
    await waitFor(() => listing.mock.calls.length === 2, 'queued Leave listing did not start');

    const stopping = f.engine.stop();
    afterLeave.resolve({ vaults: [] });
    await expect(leaving).resolves.toBe('unchanged');
    await stopping;

    expect(trash).not.toHaveBeenCalled();
    expect(await f.vault.pathExists('Note.md')).toBe(true);
    expect(await f.store.getBinding()).toMatchObject({ vaultId: VAULT_ID, role: 'viewer' });
    expect((await f.store.getBinding())?.accessLost).toBeUndefined();
  });

  it('a replacement engine alone cleans up a Leave pending on the stopped engine', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const beforeLeave = deferred<Awaited<ReturnType<SyncEngineApi['listVaults']>>>();
    const afterLeave = deferred<Awaited<ReturnType<SyncEngineApi['listVaults']>>>();
    const listing = vi.spyOn(f.api, 'listVaults')
      .mockReturnValueOnce(beforeLeave.promise)
      .mockReturnValueOnce(afterLeave.promise)
      .mockResolvedValue({ vaults: [] });
    const trash = vi.spyOn(f.vault, 'trash');
    const monitor = f.engine.accessMonitor!;
    const checking = monitor.check('feed');
    const leaving = monitor.check('left');
    beforeLeave.resolve({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    await expect(checking).resolves.toBe('changed');
    await waitFor(() => listing.mock.calls.length === 2, 'queued Leave listing did not start');

    const stopping = f.engine.stop();
    afterLeave.resolve({ vaults: [] });
    await expect(leaving).resolves.toBe('unchanged');
    await stopping;
    expect(trash).not.toHaveBeenCalled();
    expect(await f.vault.pathExists('Note.md')).toBe(true);

    const persisted = await f.store.getBinding();
    if (persisted === null) throw new Error('stopped engine removed the binding');
    const onAccessLost = vi.fn();
    const replacement = new SyncEngine({ api: f.api, registry: f.registry,
      openStore: async () => f.store, legacyStoreName: f.storeName, adapter: f.vault,
      deviceName: 'Laptop', deviceSessionId: SESSION_ID, onAccessLost,
      clock: new FakeClock(), createThumbnailRenderer: () => ({ render: async () => null }),
    });
    runningEngines.push(replacement);
    await startRegistered(replacement, f.registry, persisted);
    await replacement.accessSettled;

    expect(trash).not.toHaveBeenCalled();
    expect(onAccessLost).toHaveBeenCalledOnce();
    expect(await f.store.getBinding()).toBeNull();
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    expect(listing.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  describe.each(['startup', 'resume', 'socket'] as const)('%s', (trigger) => {
    it.each(['absent', 'viewer', 'editor'] as const)(
      'no shared producer sends before fresh listing on startup, resume or ordinary socket reconnect (%s)', async (role) => {
        const clock = new FakeClock();
        const f = await makeFixture({ clock,
          getTree: async () => ({ seq: 0, nodes: [{ ...nodeView(), text_sha256: await sha256('hello') }, fileNodeView()] }),
          startUpload: vi.fn(async () => { throw new SyncApiError('unavailable', 'try later'); }),
        });
        const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
        await putFile(f.store, f.vault);
        await f.start(shared);
        const runtime = runtimeOf(f.engine);
        await runtime.attachmentsReady();
        const doc = await f.engine.attach(NOTE_ID, 'live');
        const old = f.docSockets.at(-1)!;
        old.webSocket!.send = vi.fn();
        doc.getText('content').insert(5, ' queued');
        await waitForAsync(async () => (await f.store.noteUploads()).length === 1, 'edit was not durable');
        expect(await f.store.transfers()).toHaveLength(1);
        const folder = 'c'.repeat(32);
        await f.store.mutate({ enqueueOps: [{ op_id: 'd'.repeat(32), type: 'create', node_id: folder,
          parent_id: null, name: 'Pending', kind: 'folder' }] });
        if (trigger === 'startup') await f.engine.stop();

        const api = f.api;
        api.applyOps = vi.fn(async (_id: string, ops: TreeOp[]) => ({ results: ops.map((op) => ({
          op_id: op.op_id, status: 'ok' as const, node: { ...nodeView(), id: folder, kind: 'folder' as const, name: 'Pending' },
        })) }));
        api.startUpload = vi.fn(async () => ({ status: 'open' as const, upload_id: FILE_ID,
          piece_bytes: 4_194_304, missing: [0], result: null }));
        const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('local attachment'), size: 16 };
        api.commitUpload = vi.fn(async () => ({ node: { ...fileNodeView(), content },
          version_id: content.version_id, replaced: null }));
        const passes = vi.spyOn(api, 'issuePasses');
        const listing = deferred<void>();
        const list = vi.fn(async () => {
          await listing.promise;
          return role === 'absent' ? [] : [{ id: VAULT_ID, name: 'Test vault', kind: 'folder' as const,
            role, ownerName: 'Alex', parent: null, leadRootId: null }];
        });
        api.listRoots = list;
        const work: Promise<unknown>[] = [];
        if (trigger === 'startup') work.push(f.start(shared));
        else {
          const { tree, thumbnails } = runtime as unknown as { tree: TreeSync,
            thumbnails: { deps: { api: Pick<SyncEngineApi, 'putContentThumbnail' | 'putVersionThumbnail'> } } };
          if (trigger === 'resume') work.push(f.engine.onResume());
          else old.webSocket!.close();
          await waitFor(() => list.mock.calls.length > 0 || f.server.liveText(NOTE_ID) === 'hello queued',
            'disconnect did not request access');
          work.push(tree.flush(), thumbnails.deps.api.putContentThumbnail(FILE_ID, content.sha256, JPEG, 'image/jpeg'),
            thumbnails.deps.api.putVersionThumbnail(FILE_ID, THUMBNAIL_VERSION, JPEG, 'image/jpeg'));
          clock.advance(2_000);
        }
        const done = Promise.allSettled(work);
        try {
          await waitFor(() => list.mock.calls.length > 0, 'missing access check', 500);
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(api.applyOps).not.toHaveBeenCalled();
          expect(api.startUpload).not.toHaveBeenCalled();
          expect(api.putPiece).not.toHaveBeenCalled();
          expect(api.commitUpload).not.toHaveBeenCalled();
          expect(api.putContentThumbnail).not.toHaveBeenCalled();
          expect(api.putVersionThumbnail).not.toHaveBeenCalled();
          expect(passes).not.toHaveBeenCalled();
          const relayText = f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID);
          expect(relayText).toBe('hello');
        } finally {
          listing.resolve();
          await done;
        }
        if (role === 'editor') {
          await waitFor(() => f.server.liveText(NOTE_ID) === 'hello queued' || f.server.kapi.text(NOTE_ID) === 'hello queued',
            'pending note did not resume');
          await waitForAsync(async () => !(await f.store.transfers()).length && !(await f.store.queued()).length,
            'pending file and create did not resume');
          expect(api.applyOps).toHaveBeenCalledOnce();
          expect(api.putPiece).toHaveBeenCalledOnce();
          expect(api.commitUpload).toHaveBeenCalledOnce();
          if (trigger !== 'startup') {
            expect(api.putContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE_ID, content.sha256, JPEG, 'image/jpeg', writeGuard);
            expect(api.putVersionThumbnail).toHaveBeenCalledExactlyOnceWith(FILE_ID, THUMBNAIL_VERSION, JPEG, 'image/jpeg', writeGuard);
          }
          expect(passes).toHaveBeenCalled();
        } else {
          await waitForAsync(async () => role === 'absent' ? (await f.store.getBinding()) === null
            : (await f.store.getBinding())?.role === 'viewer', 'access change was not applied');
          await f.engine.accessSettled;
          if (role === 'viewer') expect(await f.vault.readText('Note.md')).toBe('hello');
          expect(api.applyOps).not.toHaveBeenCalled();
          expect(api.startUpload).not.toHaveBeenCalled();
          expect(api.putContentThumbnail).not.toHaveBeenCalled();
          expect(api.putVersionThumbnail).not.toHaveBeenCalled();
          expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
        }
      });
  });

  it('a new admission cannot release either cancellation waiting for credentials', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const token = deferred<string>();
    const transport = vi.fn(async () => ({ status: 204, headers: {}, text: '' }));
    const auth = { getAccessToken: vi.fn(() => token.promise), onUnauthorized: async () => null };
    const api = new SyncApi(transport, auth, 'https://service.test', 1_000);
    f.api.cancelUpload = api.cancelUpload.bind(api);
    f.api.cancelUploadIntent = api.cancelUploadIntent.bind(api);
    const files = (runtimeOf(f.engine) as unknown as { files: { deps: FileManagerDeps } }).files;
    const pending = Promise.allSettled([
      files.deps.api.cancelUpload(FILE_ID), files.deps.api.cancelUploadIntent(FILE_ID),
    ]);
    expect(auth.getAccessToken).toHaveBeenCalledTimes(2);
    await f.engine.accessMonitor!.check('kick');
    token.resolve('current');
    expect((await pending).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(transport).not.toHaveBeenCalled();
  });

  it('reconnecting a shared socket cannot replay its old provider queue', async () => {
    const outbound = vi.fn();
    let recording = false;
    class RecordingSocket extends WebSocket {
      override send(data: Parameters<WebSocket['send']>[0]): void {
        if (recording) outbound(data);
        super.send(data);
      }
    }
    let socket!: HocuspocusProviderWebsocket;
    const f = await makeFixture({ createDocSocket: (url) => {
      socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: RecordingSocket,
        delay: 10, minDelay: 10, maxDelay: 20, jitter: false });
      return socket;
    } });
    await f.start({ ...binding(f.server), role: 'editor' });
    const doc = await f.engine.attach(NOTE_ID, 'live');
    const old = socket;
    const held = vi.spyOn(old.webSocket!, 'send').mockImplementation(() => undefined);
    doc.getText('content').insert(5, ' rejected');
    await waitFor(() => held.mock.calls.length > 0, 'no delayed frame');
    await waitForAsync(async () => (await f.store.noteUploads()).length === 1, 'missing pending upload');
    const listing = deferred<never[]>();
    f.api.listRoots = () => listing.promise;
    recording = true;
    old.webSocket!.close();
    await waitFor(() => old.webSocket === null || old.identifier > 1, 'physical socket did not close');
    try {
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(outbound).not.toHaveBeenCalled();
      expect(old.configuration.providerMap.size).toBe(0);
      expect(old.shouldConnect).toBe(false);
    } finally {
      listing.resolve([]);
    }
    await waitForAsync(async () => await f.store.getBinding() === null, 'loss was not confirmed');
    await f.engine.accessSettled;
    expect(outbound).not.toHaveBeenCalled();
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it.each(['success', 'rejected then editor', 'rejected then absent'] as const)(
    'a kick during the startup listing keeps startup closed until the newer read succeeds (%s)', async (outcome) => {
      const f = await makeFixture();
      const initial = deferred<void>();
      const fresh = deferred<void>();
      const list = f.api.listRoots!;
      const listing = vi.spyOn(f.api, 'listRoots')
        .mockImplementationOnce(async () => { await initial.promise; return list(); })
        .mockImplementationOnce(async () => { await fresh.promise; return outcome === 'rejected then absent' ? [] : list(); });
      if (outcome === 'rejected then absent') listing.mockResolvedValue([]);
      const ops = vi.spyOn(f.api, 'applyOps');
      await f.store.mutate({ enqueueOps: [{ op_id: 'b'.repeat(32), type: 'rename', node_id: NOTE_ID,
        name: 'Note.md', expected_revision: 1 }] });
      const starting = f.start({ ...binding(f.server), role: 'editor' });
      await waitFor(() => listing.mock.calls.length === 1, 'initial listing missing');
      const kicked = runtimeOf(f.engine).checkAccess('kick');
      const finished = Promise.allSettled([starting, kicked]);
      if (outcome === 'success') initial.resolve();
      else initial.reject(new SyncApiError('network', 'superseded'));
      try {
        await waitFor(() => listing.mock.calls.length === 2, 'kick listing missing');
        expect(ops).not.toHaveBeenCalled();
      } finally {
        fresh.resolve();
      }
      expect((await finished).map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
      if (outcome === 'rejected then absent') {
        await f.engine.accessSettled;
        expect(await f.store.getBinding()).toBeNull();
        expect(ops).not.toHaveBeenCalled();
        return;
      }
      expect(ops).toHaveBeenCalledOnce();
      expect(f.engine.getStatus().state).toBe('live');
    });

  async function twoLiveNotes() {
    const clock = new FakeClock();
    const f = await makeFixture({ clock });
    const sibling = 'e'.repeat(32);
    f.server.kapi.documents.set(sibling, f.server.kapi.documents.get(NOTE_ID)!);
    await f.vault.writeText('Second.md', 'hello');
    await f.store.mutate({ putNodes: [{ ...(await f.store.nodes())[0]!, id: sibling, path: 'Second.md', name: 'Second.md' }] });
    const node = { ...nodeView(), text_sha256: await sha256('hello') };
    f.api.getTree = async () => ({ seq: 0, nodes: [node, { ...node, id: sibling, name: 'Second.md' }] });
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.attach(NOTE_ID, 'live');
    const other = await f.engine.attach(sibling, 'live');
    return { f, clock, sibling, other };
  }

  it.each(['editor', 'absent'] as const)(
    'an omitted resume grant rechecks access before revoking the note (%s)', async (role) => {
      const { f, clock, sibling, other } = await twoLiveNotes();
      const monitor = f.engine.accessMonitor!;
      const list = f.api.listRoots!;
      const fresh = deferred<void>();
      const listing = vi.spyOn(f.api, 'listRoots')
        .mockImplementationOnce(list)
        .mockImplementationOnce(async () => { await fresh.promise; return role === 'editor' ? list() : []; });
      if (role === 'absent') listing.mockResolvedValue([]);
      const issue = f.api.issuePasses;
      const passes = vi.spyOn(f.api, 'issuePasses').mockImplementation((ids) => issue(ids.filter((id) => id !== NOTE_ID)));
      const ops = vi.spyOn(f.api, 'applyOps');
      const revoked = () => f.engine.getStatus().documentFailures.some((failure) => failure.kind === 'revoked');
      try {
        await expect(monitor.check('kick')).resolves.toBe('unchanged');
        await waitFor(() => listing.mock.calls.length === 2 || revoked(), 'no decision after omitted grant');
        expect(listing).toHaveBeenCalledTimes(2);
        expect(monitor.ready).toBe(false);
        expect(revoked()).toBe(false);
        expect(f.engine.awareness(sibling)).toBeNull();
        await f.vault.createFolder('New');
        f.vault.emit({ type: 'create', path: 'New', kind: 'folder' });
        await routingSettled(f.engine);
        expect(ops).not.toHaveBeenCalled();
        expect(passes).toHaveBeenCalledOnce();
      } finally {
        fresh.resolve();
      }
      if (role === 'absent') {
        await waitForAsync(async () => await f.store.getBinding() === null, 'loss was not confirmed');
        await f.engine.accessSettled;
        expect(ops).not.toHaveBeenCalled();
        expect(passes).toHaveBeenCalledOnce();
      } else {
        await waitFor(revoked, 'moved note was not revoked');
        await waitFor(() => ops.mock.calls.length === 1, 'other writes did not resume');
        expect(monitor.ready).toBe(true);
        expect(passes).toHaveBeenCalledOnce();
        clock.advance(1_000);
        await waitFor(() => f.engine.awareness(sibling) !== null, 'granted sibling did not resume');
        other.getText('content').insert(5, ' sibling');
        await waitFor(() => f.server.liveText(sibling) === 'hello sibling', 'granted sibling did not sync');
        expect(passes).toHaveBeenCalledTimes(2);
        expect(passes).toHaveBeenLastCalledWith([sibling], writeGuard);
        expect(listing).toHaveBeenCalledTimes(2);
        expect(f.engine.awareness(NOTE_ID)).toBeNull();
      }
    });

  it('a previously revoked sibling gets a fresh pass after a mixed resume grant', async () => {
    const { f, clock, sibling, other } = await twoLiveNotes();
    const runtime = runtimeOf(f.engine);
    const issue = f.api.issuePasses;
    const passes = vi.spyOn(f.api, 'issuePasses').mockResolvedValueOnce({ passes: [] })
      .mockImplementation((ids) => issue(ids.filter((id) => id === sibling)));
    const checks = vi.spyOn(runtime.accessMonitor!, 'check');
    await runtime.onResume();
    await waitFor(() => runtime.getStatus().documentFailures.filter(({ kind }) => kind === 'revoked').length === 2,
      'both notes should initially be revoked');

    await runtime.onResume();
    expect(passes).toHaveBeenCalledTimes(2);
    expect(passes).toHaveBeenLastCalledWith([NOTE_ID, sibling], writeGuard);
    expect(checks.mock.calls.filter(([reason]) => reason === 'refusal')).toHaveLength(2);
    expect(runtime.accessMonitor!.ready).toBe(true);
    expect(runtime.awareness(sibling)).toBeNull();
    clock.advance(1_000);
    await vi.waitFor(() => expect(passes).toHaveBeenCalledTimes(3));
    expect(passes).toHaveBeenLastCalledWith([sibling], writeGuard);
    await waitFor(() => runtime.awareness(sibling) !== null, 'previously revoked sibling did not resume');
    other.getText('content').insert(5, ' restored');
    await waitFor(() => f.server.liveText(sibling) === 'hello restored', 'restored sibling did not sync');
    expect(runtime.awareness(NOTE_ID)).toBeNull();
    expect(runtime.getStatus().documentFailures).toMatchObject([{ nodeId: NOTE_ID, kind: 'revoked' }]);
  });

  it.each(['editor', 'owner'] as const)(
    'backs off repeated failed document handshakes until the relay responds (%s)', async (role) => {
      const clock = new FakeClock();
      class SilentSocket extends EventTarget {
        readyState = WebSocket.OPEN;
        send = vi.fn();
        close() {}
      }
      let silent = false;
      const sockets: HocuspocusProviderWebsocket[] = [];
      const f = await makeFixture({ clock, createDocSocket: (url) => {
        const socket = new HocuspocusProviderWebsocket({ url, maxAttempts: 1,
          WebSocketPolyfill: silent ? SilentSocket : WebSocket });
        sockets.push(socket);
        return socket;
      } });
      await f.start({ ...binding(f.server), role });
      await f.engine.attach(NOTE_ID, 'live');
      const passes = vi.spyOn(f.api, 'issuePasses');
      const listings = vi.spyOn(f.api, 'listRoots');
      silent = true;
      sockets[0]!.webSocket!.close();
      const failHandshake = async (attempt: number, delay: number, recover = false) => {
        await waitFor(() => sockets[attempt]?.configuration.providerMap.size === 1, 'no replacement provider');
        const ws = sockets[attempt]!.webSocket!;
        ws.dispatchEvent(new Event('open'));
        await waitFor(() => vi.mocked(ws.send).mock.calls.length > 0, 'no handshake');
        ws.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
        if (role === 'editor') expect(f.engine.accessMonitor!.ready).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        clock.advance(delay - 1);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(listings).toHaveBeenCalledTimes(role === 'editor' ? attempt : 0);
        expect(passes).toHaveBeenCalledTimes(attempt);
        expect(sockets).toHaveLength(attempt + 1);
        silent = !recover;
        clock.advance(1);
      };
      const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000];
      for (const [i, delay] of delays.entries()) await failHandshake(i + 1, delay, i === delays.length - 1);
      const recovered = delays.length + 1;
      await waitFor(() => [...(sockets[recovered]?.configuration.providerMap.values() ?? [])].some((p) => p.synced),
        'relay did not recover');
      silent = true;
      sockets[recovered]!.webSocket!.close();
      await failHandshake(recovered + 1, 1_000);
      await waitFor(() => sockets.length === recovered + 3, 'backoff did not reset after a successful handshake');
    });

  it('retries a cold failed listing with the original queued work', async () => {
    const clock = new FakeClock();
    const f = await makeFixture({ clock });
    const op = { op_id: 'b'.repeat(32), type: 'rename' as const, node_id: NOTE_ID, name: 'Note.md', expected_revision: 1 };
    await f.store.mutate({ enqueueOps: [op] });
    vi.spyOn(f.api, 'listRoots').mockRejectedValueOnce(new SyncApiError('network', 'offline'));
    const apply = vi.spyOn(f.api, 'applyOps');
    await expect(f.start({ ...binding(f.server), role: 'editor' })).rejects.toThrow('offline');
    expect(apply).not.toHaveBeenCalled();
    expect(await f.store.queued()).toMatchObject([op]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    clock.advance(2_000);
    await waitFor(() => f.engine.getStatus().state === 'live', 'cold access retry did not recover');
    expect(apply).toHaveBeenCalledOnce();
    expect(await f.store.queued()).toEqual([]);
  });

  it.each([1006, 4401, 4403])('feed close %s immediately retires document and transfer access', async (code) => {
    const refreshing = deferred<string | null>();
    const f = await makeFixture({ onUnauthorized: () => refreshing.promise });
    await f.start({ ...binding(f.server), role: 'editor' });
    const doc = await f.engine.attach(NOTE_ID, 'live');
    const old = f.engine.accessMonitor!.writeGuard();
    old.check();
    f.feedSockets.at(-1)!.serverClose(code);
    expect(() => old.check()).toThrow();
    expect(f.engine.awareness(NOTE_ID)).toBeNull();
    doc.getText('content').insert(5, ' offline');
    await waitForAsync(async () => (await f.store.noteUploads()).length === 1, 'missing offline edit');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    if (code === 4401) {
      refreshing.resolve(null);
      await waitFor(() => f.engine.getStatus().state === 'signed-out', 'session did not sign out');
    } else {
      await f.engine.onResume();
      await waitFor(() => f.server.liveText(NOTE_ID) === 'hello offline', 'note did not resume');
    }
  });

  it('an unchanged listing after an ordinary not_found preserves the tree retry backoff', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const apply = vi.spyOn(f.api, 'applyOps').mockRejectedValueOnce(new SyncApiError('not_found', 'missing'));
    const listing = vi.spyOn(f.api, 'listRoots');
    await f.vault.createFolder('New');
    f.vault.emit({ type: 'create', path: 'New', kind: 'folder' });
    await routingSettled(f.engine);
    expect(listing).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledOnce();
    expect(await f.store.queued()).toHaveLength(1);
  });

  it('keeps the pending generation and retries a failed authenticated listing without another kick', async () => {
    const clock = new FakeClock();
    const f = await makeFixture({ clock });
    await f.start({ ...binding(f.server), role: 'editor' });
    const doc = await f.engine.attach(NOTE_ID, 'live');
    const list = vi.spyOn(f.api, 'listRoots').mockRejectedValueOnce(new SyncApiError('rate_limited', 'later'));
    await expect(f.engine.accessMonitor!.check('kick')).rejects.toThrow('later');
    doc.getText('content').insert(5, ' pending');
    await waitForAsync(async () => (await f.store.noteUploads()).length === 1, 'edit was lost');
    expect(await f.store.getBinding()).not.toBeNull();
    expect(await f.vault.pathExists('Note.md')).toBe(true);
    clock.advance(2_000);
    await waitFor(() => list.mock.calls.length === 2, 'access did not retry');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'hello pending', 'edit did not resume');
  });

  it('an offline device takes the access-lost path on its next contact without a refusal loop', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'offline private edit');
    const listing = vi.spyOn(f.api, 'listVaults').mockResolvedValue({ vaults: [] });
    const feed = vi.spyOn(f.api, 'getFeed');
    const operations = vi.spyOn(f.api, 'applyOps');
    await f.start(shared);
    await f.engine.accessSettled;
    expect(await f.store.getBinding()).toBeNull();
    expect(listing.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(feed).not.toHaveBeenCalled();
    expect(operations).not.toHaveBeenCalled();
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.vault.calls.some(({ method }) => method === 'trash')).toBe(false);
  });

  it('shared 4401 with an invalid session signs out without trashing or unbinding', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    f.api.listVaults = async () => { throw new SyncApiError('auth', 'invalid session'); };
    f.feedSockets.at(-1)!.serverClose(4401);
    await waitFor(() => f.engine.getStatus().state === 'signed-out', 'session did not sign out');
    expect(await f.store.getBinding()).not.toBeNull();
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.vault.calls.some((call) => call.method === 'trash')).toBe(false);
  });

  it('a feed kick closes the last document socket before the access listing settles', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.attach(NOTE_ID, 'live');
    const transport = f.docSockets.at(-1)!;
    const physical = transport.webSocket!;
    expect(physical.readyState).toBe(WebSocket.OPEN);
    const feed = f.feedSockets.at(-1)!;
    const roots = await f.api.listVaults();
    const listing = deferred<typeof roots>();
    const list = vi.spyOn(f.api, 'listVaults').mockReturnValue(listing.promise);
    const passes = vi.spyOn(f.api, 'issuePasses');
    try {
      // The feed wins the race. Detaching the provider can leave the relay
      // with no document route to kick, so no server close will follow.
      feed.message({ type: 'revoked', root_id: VAULT_ID });
      expect(feed.readyState).toBe(WebSocket.CLOSED);
      expect(transport.configuration.providerMap.size).toBe(0);
      expect(physical.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
      await waitFor(() => physical.readyState === WebSocket.CLOSED, 'document socket stayed open');
      expect(list).toHaveBeenCalled();
      expect(passes).not.toHaveBeenCalled();
    } finally {
      listing.resolve(roots);
    }
    await waitFor(() => [...f.docSockets.at(-1)!.configuration.providerMap.values()].some((p) => p.synced),
      'confirmed access did not restore the document');
    expect(f.docSockets.at(-1)).not.toBe(transport);
  });

  it('settles a simultaneous document kick and mux revocation during a delayed downgrade check', async () => {
    const f = await makeFixture({ openPaths: ['Note.md'] });
    f.server.kapi.vaults.set(NOTE_ID, VAULT_ID);
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const document = await f.engine.attach(NOTE_ID, 'live');
    const accessStarted = deferred<void>();
    const releaseAccess = deferred<void>();
    f.api.listVaults = async () => {
      accessStarted.resolve();
      await releaseAccess.promise;
      return { vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] };
    };

    const kicked = f.server.kick('user_vault', `${USER_ID}:${VAULT_ID}`);
    f.feedSockets.at(-1)!.message({ type: 'revoked', root_id: VAULT_ID });
    await accessStarted.promise;
    document.getText('content').insert(5, ' private');
    releaseAccess.resolve();
    await kicked;
    await waitFor(() => f.engine.isReadOnly('Note.md'), 'downgrade was not applied');
    await f.engine.accessSettled;

    expect(f.engine.getStatus().state).toBe('live');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('live downgrade resets every disconnected editor and never replays refused text after upgrade', async () => {
    const second = 'e'.repeat(32);
    const f = await makeFixture({ openPaths: ['Note.md', 'Second.md'] });
    const initial = new Y.Doc();
    initial.getText('content').insert(0, 'second');
    f.server.kapi.documents.set(second, Y.encodeStateAsUpdate(initial));
    initial.destroy();
    await f.vault.writeText('Second.md', 'second');
    await f.store.mutate({ putNodes: [{ ...(await f.store.nodes())[0]!, id: second,
      path: 'Second.md', name: 'Second.md', syncedSha256: await sha256('second'), size: 6 }] });
    f.api.getTree = async () => ({ seq: 0, nodes: [{ ...nodeView(), text_sha256: await sha256('hello') },
      { ...nodeView(), id: second, name: 'Second.md', text_sha256: await sha256('second') }] });
    let role: 'editor' | 'viewer' = 'editor';
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role, ownerName: 'Alex'}] });
    f.api.issuePasses = async (ids) => ({ passes: ids.map((id) => {
      const mode = role === 'viewer' ? 'read' as const : 'edit' as const;
      const now = Math.floor(Date.now() / 1000);
      return { node_id: id, mode, expires_in: 300, pass: f.server.keys.mintPass({ sub: USER_ID,
        sid: SESSION_ID, doc: id, mode, iat: now, exp: now + 300 }) };
    }) });
    await f.start({ ...binding(f.server), role, ownerName: 'Alex' });
    const firstDoc = await f.engine.attach(NOTE_ID, 'live');
    const secondDoc = await f.engine.attach(second, 'live');
    for (const socket of f.docSockets) socket.disconnect();
    firstDoc.getText('content').insert(5, ' private first');
    secondDoc.getText('content').insert(6, ' private second');
    role = 'viewer';
    f.feedSockets.at(-1)!.message({ type: 'revoked', root_id: VAULT_ID });
    await waitFor(() => f.engine.roleGate?.role() === 'viewer', 'downgrade was not read');
    await f.engine.accessSettled;
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.store.noteUploads()).toEqual([]);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.readText('Second.md')).toBe('second');
    expect(f.engine.isReadOnly('Note.md')).toBe(true);
    expect(f.server.liveText(NOTE_ID)).toBe('hello');
    expect(f.server.liveText(second)).toBe('second');
    expect(f.server.kapi.validations.slice(-2).every((pass) => pass.mode === 'read')).toBe(true);
    role = 'editor';
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(f.server.liveText(NOTE_ID)).toBe('hello');
    expect(f.server.liveText(second)).toBe('second');
  });

  it('a shared document user_vault 4403 renews access without a permanent revoked error', async () => {
    const f = await makeFixture({ openPaths: ['Note.md'] });
    f.server.kapi.vaults.set(NOTE_ID, VAULT_ID);
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    await f.engine.attach(NOTE_ID, 'live');
    const passes = vi.spyOn(f.api, 'issuePasses');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex'}] });
    await f.server.kick('user_vault', `${USER_ID}:${VAULT_ID}`);
    await waitFor(() => f.engine.roleGate?.role() === 'editor', 'document kick did not check access');
    await f.engine.accessSettled;
    expect(f.engine.getStatus().documentFailures).toEqual([]);
    expect(passes).toHaveBeenCalledWith([NOTE_ID], writeGuard);
    const doc = await f.engine.attach(NOTE_ID, 'live');
    doc.getText('content').insert(5, ' after kick');
    await waitFor(() => f.server.liveText(NOTE_ID) === 'hello after kick', 'document did not reconnect');
  });

  it('tree not_found refusal checks access before recreating a renamed shared node', async () => {
    const f = await makeFixture({ applyOps: async (_server, _vault, ops) => ({
      results: ops.map((op) => ({ op_id: op.op_id, status: 'not_found', node: null })) }) });
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const listing = vi.spyOn(f.api, 'listVaults').mockResolvedValue({ vaults: [] });
    const operations = vi.spyOn(f.api, 'applyOps');
    await f.vault.rename('Note.md', 'Renamed.md');
    f.vault.emit({ type: 'rename', oldPath: 'Note.md', path: 'Renamed.md', kind: 'file' });
    await waitForAsync(async () => await f.store.getBinding() === null, 'refusal did not unbind');
    await f.engine.accessSettled;
    expect(listing.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(operations).toHaveBeenCalledOnce();
    expect(f.engine.getStatus().lastError).toContain('Unverified cleanup placement');
  });

  it('attachment not_found refusal stops retries and takes the access-lost path', async () => {
    const f = await makeFixture({ getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }) });
    await putFile(f.store, f.vault);
    f.api.startUpload = vi.fn(async () => {
      f.api.listVaults = async () => ({ vaults: [] });
      throw new SyncApiError('not_found', 'not found');
    });
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    await waitForAsync(async () => await f.store.getBinding() === null, 'upload refusal did not unbind');
    await f.engine.accessSettled;
    expect(f.api.startUpload).toHaveBeenCalledOnce();
    expect(f.engine.getStatus().lastError).toContain('Unverified cleanup placement');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.vault.calls.some(({ method }) => method === 'trash')).toBe(false);
  });

  it('an interrupted downgrade retries restoration before replaying any work', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'interrupted private edit');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    const save = f.store.setBinding.bind(f.store);
    let failSnapshot = true;
    let failClaim = true;
    vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (next?.accessDiscardCount === 1 && failSnapshot) {
        failSnapshot = false;
        throw new Error('snapshot unavailable');
      }
      if (next?.accessNoticeClaimed && failClaim) {
        failClaim = false;
        throw new Error('claim unavailable');
      }
      await save(next);
    });
    await expect(f.start(shared)).rejects.toThrow('snapshot unavailable');
    expect(await f.vault.readText('Note.md')).toBe('interrupted private edit');
    await expect(f.start((await f.store.getBinding())!)).rejects.toThrow('claim unavailable');
    expect(messages.slice(start)).toEqual([]);
    expect(await f.store.getBinding()).toMatchObject({ role: 'viewer', accessReset: true, accessDiscardCount: 1 });
    vi.spyOn(f.api, 'getTree').mockRejectedValueOnce(new Error('server unavailable'));
    await expect(f.start((await f.store.getBinding())!)).rejects.toThrow('server unavailable');
    expect(await f.store.getBinding()).toMatchObject({ accessReset: true, accessDiscardCount: 1, accessNoticeClaimed: true });
    await f.start((await f.store.getBinding())!);
    expect(messages.slice(start)).toEqual(['Test vault is now view-only for you · 1 unsent changes discarded']);
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
    expect((await f.store.getBinding())?.accessDiscardCount).toBeUndefined();
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('a downgrade notice claimed before failed recovery is not repeated after restart', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'private edit');
    f.api.listVaults = async () => ({ vaults: [{
      id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }] });
    const save = f.store.setBinding.bind(f.store);
    let claimed = false;
    vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (claimed && !next?.accessReset) throw new Error('clear unavailable');
      await save(next);
      claimed ||= next?.accessNoticeClaimed === true;
    });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;

    await expect(f.start(shared)).rejects.toThrow('clear unavailable');
    expect((await f.store.getBinding())?.accessNoticeClaimed).toBe(true);
    expect(messages.slice(before).filter((message) => message.includes('is now view-only'))).toHaveLength(1);
    await f.engine.stop();

    const store = await f.reopenStore();
    const restarted = new SyncEngine({
      api: f.api,
      registry: f.registry,
      openStore: async () => store,
      legacyStoreName: f.storeName,
      adapter: f.vault,
      deviceName: 'Laptop',
      deviceSessionId: SESSION_ID,
      clock: new FakeClock(),
      openFeedSocket: () => new FeedSocket(),
      createThumbnailRenderer: () => ({ render: async () => null }),
    });
    runningEngines.push(restarted);
    await startRegistered(restarted, f.registry, (await store.getBinding())!);

    expect(messages.slice(before).filter((message) => message.includes('is now view-only'))).toHaveLength(1);
    expect((await store.getBinding())?.accessReset).toBeUndefined();
    expect((await store.getBinding())?.accessNoticeClaimed).toBeUndefined();
  });

  it('claims an interrupted downgrade notice on upgrade with the original persisted count', async () => {
    const f = await makeFixture();
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex' }] });
    await f.start({ ...binding(f.server), role: 'viewer', accessReset: true, accessDiscardCount: 3 });
    await f.start((await f.store.getBinding())!);
    expect(messages.slice(before)).toEqual(['Test vault is now view-only for you · 3 unsent changes discarded']);
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it('announces the discard count once across failed downgrade recovery and a later upgrade', async () => {
    const f = await makeFixture();
    const shared = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    await f.store.setBinding(shared);
    await f.vault.writeText('Note.md', 'private downgrade edit');
    f.api.listVaults = async () => ({ vaults: [{
      id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }] });
    vi.spyOn(f.api, 'getTree').mockRejectedValueOnce(new Error('tree unavailable'));
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;

    await expect(f.start(shared)).rejects.toThrow('tree unavailable');
    const expected = ['Test vault is now view-only for you · 1 unsent changes discarded'];
    expect(messages.slice(before)).toEqual(expected);
    expect(await f.store.getBinding()).toMatchObject({ accessReset: true, accessNoticeClaimed: true });
    await f.engine.stop();

    await f.vault.writeText('Note.md', 'private viewer edit');
    f.api.listVaults = async () => ({ vaults: [{
      id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
    }] });
    vi.spyOn(f.api, 'getTree').mockRejectedValueOnce(new Error('restore unavailable'));
    const upgrading = new SyncEngine({
      api: f.api,
      registry: f.registry,
      openStore: async () => f.store,
      legacyStoreName: f.storeName,
      adapter: f.vault,
      deviceName: 'Laptop',
      deviceSessionId: SESSION_ID,
      clock: new FakeClock(),
      openFeedSocket: () => new FeedSocket(),
      createThumbnailRenderer: () => ({ render: async () => null }),
    });
    runningEngines.push(upgrading);
    await expect(startRegistered(upgrading, f.registry, (await f.store.getBinding())!))
      .rejects.toThrow('restore unavailable');
    expect(await f.store.getBinding()).toMatchObject({ role: 'editor', accessReset: true });
    expect(messages.slice(before)).toEqual(expected);
    await upgrading.stop();

    const store = await f.reopenStore();
    const restarted = new SyncEngine({
      api: f.api,
      registry: f.registry,
      openStore: async () => store,
      legacyStoreName: f.storeName,
      adapter: f.vault,
      deviceName: 'Laptop',
      deviceSessionId: SESSION_ID,
      clock: new FakeClock(),
      openFeedSocket: () => new FeedSocket(),
      createThumbnailRenderer: () => ({ render: async () => null }),
    });
    runningEngines.push(restarted);
    await startRegistered(restarted, f.registry, (await store.getBinding())!);

    expect(messages.slice(before)).toEqual(expected);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect((await store.getBinding())?.accessReset).toBeUndefined();
    expect((await store.getBinding())?.accessNoticeClaimed).toBeUndefined();
  });

  it('storage failure before intent persistence prevents all destructive operations', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;
    f.api.listVaults = async () => ({ vaults: [] });
    vi.spyOn(f.registry, 'putCleanup').mockRejectedValueOnce(new Error('storage unavailable'));
    const clear = vi.spyOn(f.store, 'clear');
    await f.engine.accessMonitor!.check('kick');
    await expect(f.engine.accessSettled).rejects.toThrow('storage unavailable');
    expect(clear).not.toHaveBeenCalled();
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.vault.calls.filter(({ method }) => ['trash', 'rename', 'removePermanent'].includes(method))).toEqual([]);
    expect(messages.slice(before)).toEqual([]);
    await f.vault.writeText('Note.md', 'arrived after freeze');
    await f.engine.onResume();
    await f.engine.accessSettled;
    expect(await f.store.getBinding()).toBeNull();
    expect(messages.slice(before)).toEqual(['Alex stopped sharing Test vault with you']);
  });

  it('honors a legacy accessLossNotified claim', async () => {
    const f = await makeFixture();
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;
    f.api.listVaults = async () => ({ vaults: [] });
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex', accessLost: 'removed', accessLossNotified: true });
    await f.engine.accessSettled;
    expect(await f.store.getBinding()).toBeNull();
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    expect(messages.slice(before)).toEqual([]);
  });

  it.each(['pass', 'relay'])('rechecks a downgrade during startup with a persisted upload hook (%s)', async (at) => {
    const f = await makeFixture();
    const local = new Y.Doc();
    Y.applyUpdate(local, f.server.kapi.documents.get(NOTE_ID)!);
    local.getText('content').insert(5, ' refused');
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(local), 'a'.repeat(32));
    local.destroy();
    await f.store.mutate({ putPendingHooks: [{ nodeId: NOTE_ID, kind: 'upload' }] });
    let role: 'editor' | 'viewer' = 'editor';
    let validationsBeforeRecheck: number | undefined;
    f.api.listVaults = vi.fn(async () => {
      if (role === 'viewer') {
        validationsBeforeRecheck ??= f.server.kapi.validations.length;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return { vaults: [{ id: VAULT_ID, name: 'Test vault', role, ownerName: 'Alex' }] };
    });
    f.api.issuePasses = vi.fn<SyncEngineApi['issuePasses']>(async (ids) => {
      const mode = at === 'pass' || role === 'viewer' ? 'read' : 'edit';
      role = 'viewer';
      const now = Math.floor(Date.now() / 1_000);
      return { passes: ids.map((id) => ({ node_id: id, mode, expires_in: 300, pass: f.server.keys.mintPass({
        sub: USER_ID, sid: SESSION_ID, doc: id, mode, iat: now, exp: now + 300,
      }) })) };
    });
    f.server.kapi.validatePassImpl = async () => 'read';
    const starting = f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const finished = Promise.allSettled([starting]);
    try {
      await vi.waitFor(() => expect(f.engine.roleGate?.role()).toBe('viewer'));
      await starting;
      await f.engine.accessSettled;
      expect(validationsBeforeRecheck).toBe(at === 'pass' ? 0 : 1);
      expect(f.engine.isReadOnly('Note.md')).toBe(true);
      expect(await f.store.noteUploads()).toEqual([]);
      expect(await f.store.pendingHooks()).toEqual([]);
      expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
      expect(await f.vault.readText('Note.md')).toBe('hello');
      expect(f.server.kapi.validations.at(-1)?.mode).toBe('read');
    } finally {
      await f.engine.stop();
      await finished;
    }
  });

  it('blocks a refused closed upload after unload while the root stays visible', async () => {
    const f = await makeFixture();
    const note = new Y.Doc();
    Y.applyUpdate(note, f.server.kapi.documents.get(NOTE_ID)!);
    note.getText('content').insert(5, ' local');
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(note), 'a'.repeat(32));
    note.destroy();
    const issue = f.api.issuePasses;
    const passes = vi.spyOn(f.api, 'issuePasses').mockResolvedValue({ passes: [] });
    const listings = vi.spyOn(f.api, 'listRoots');
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.engine.rootsSettled();
    const runtime = runtimeOf(f.engine);
    const docs = (runtime as unknown as { docs: DocManager }).docs;
    expect(passes).toHaveBeenCalled();
    expect(listings.mock.calls.length).toBeGreaterThan(1);
    expect(runtime.accessMonitor!.ready).toBe(true);
    await waitFor(() => docs.ydoc(NOTE_ID) === null, 'refused document did not unload');
    expect(await f.store.noteUploads()).toHaveLength(1);
    expect(await runtime.uploadSnapshot()).toMatchObject({ progressing: 0, blocked: 1, entries: [{ state: 'blocked' }] });
    await expect(f.engine.prepareLeave(VAULT_ID, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'blocked', count: 1 });
    await f.engine.finishLeave(VAULT_ID, false);
    passes.mockImplementation(issue);
    await docs.resume([]);
    await docs.noteChangedRemotely([NOTE_ID]);
    await docs.retryPendingNotes();
    expect((await runtime.uploadSnapshot()).entries).toEqual([]);
    expect(docs.getStatusSummary().failures).toEqual([]);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello local');
  });

  it('restarts an open note after a disconnect supersedes its startup refusal', async () => {
    const clock = new FakeClock();
    const f = await makeFixture({ clock, openPaths: ['Note.md'] });
    const refused = deferred<void>(), resume = deferred<void>();
    const list = f.api.listRoots!;
    const passes = vi.spyOn(f.api, 'issuePasses').mockImplementationOnce(async () => {
      vi.spyOn(f.api, 'listRoots').mockImplementationOnce(async () => {
        refused.resolve();
        await resume.promise;
        return list();
      });
      return { passes: [] };
    });
    const start = f.start({ ...binding(f.server), role: 'editor' });
    await refused.promise;
    const runtime = runtimeOf(f.engine);
    runtime.documentDisconnected(1006);
    resume.resolve();
    await expect(start).rejects.toThrow('Document transport was reset');
    // A successful transport recheck cannot recover a torn-down manager.
    await runtime.checkAccess('reconnect');
    expect(runtime.canHandleChanges()).toBe(false);
    clock.advance(1_000);
    await vi.waitFor(() => expect(runtime.canHandleChanges()).toBe(true));
    expect(passes).toHaveBeenCalledTimes(2);
    expect(runtime.awareness(NOTE_ID)).not.toBeNull();
    expect(await f.vault.readText('Note.md')).toBe('hello');
  });

  it.each([false, true])('retries viewer startup through the clock after a tree outage (reset %s)', async (reset) => {
    const clock = new FakeClock();
    const f = await makeFixture({ clock });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;
    const tree = vi.spyOn(f.api, 'getTree')
      .mockRejectedValueOnce(new SyncApiError('unavailable', 'temporary 503'))
      .mockRejectedValueOnce(new SyncApiError('unavailable', 'second 503'));
    if (reset) await f.vault.writeText('Note.md', 'private');
    await expect(f.start({ ...binding(f.server), role: 'viewer', ...(reset && { accessReset: true }) }))
      .rejects.toThrow('temporary 503');
    const runtime = runtimeOf(f.engine);
    expect(runtime.canHandleChanges()).toBe(false);
    clock.advance(1_000);
    await vi.waitFor(() => expect(runtime.getStatus().lastError).toBe('second 503'));
    clock.advance(1_999);
    expect(tree).toHaveBeenCalledTimes(2);
    clock.advance(1);
    await vi.waitFor(() => expect(runtime.canHandleChanges()).toBe(true));
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
    expect(messages.slice(before).filter((message) => message.includes('now view-only'))).toHaveLength(reset ? 1 : 0);
    expect(runtime.isReadOnly()).toBe(true);
  });

  it('a startup tree refusal rechecks a removal that raced the initial listing', async () => {
    const f = await makeFixture();
    f.api.getTree = async () => {
      f.api.listVaults = async () => ({ vaults: [] });
      throw new SyncApiError('not_found', 'not found');
    };
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    await f.engine.accessSettled;
    expect(await f.store.getBinding()).toBeNull();
    expect(f.engine.getStatus().lastError).toContain('Unverified cleanup placement');
  });

  it('revocation while append retries counts the editor once', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    let failAppend = false;
    const f = await makeFixture({ wrapStore: (durable) => new Proxy(durable, {
      get(target, property, receiver) {
        if (property === 'appendUpdate') return async (...args: Parameters<LocalStore['appendUpdate']>) => {
          if (failAppend) throw new Error('append failed');
          await durable.appendUpdate(...args);
        };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) });
    await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
    const doc = await f.engine.attach(NOTE_ID, 'live');
    failAppend = true;
    doc.getText('content').insert(5, ' memory only');
    await waitFor(() => f.engine.getStatus().pendingDocumentUpdates > 0, 'pending edit was not retained');
    f.api.listVaults = async () => ({ vaults: [] });
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const before = messages.length;
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(before)).toEqual(['Alex stopped sharing Test vault with you · 1 unsent changes discarded']);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.store.getBinding()).toBeNull();
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('exposes the paused download until a viewer reset can complete', async () => {
    const data = new TextEncoder().encode('server');
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, size: data.length, sha256: await sha256Bytes(data) };
    const f = await makeFixture({ getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }) });
    f.api.downloadRange = vi.fn(async () => data);
    f.engine.pauseTransfers();
    const starting = f.start({ ...binding(f.server), role: 'viewer', accessReset: true });
    try {
      await vi.waitFor(() => expect(f.engine.transfers()).toMatchObject([{ direction: 'down', state: 'paused' }]));
      expect(runtimeOf(f.engine).getStatus().state).toBe('starting');
      expect((await f.store.getBinding())?.accessReset).toBe(true);
    } finally {
      f.engine.resumeTransfers();
      await starting;
    }
    expect(f.vault.binary('scan.pdf')).toEqual(data);
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
  });

  it('viewer writes restore the shared bytes and delete new files and folders permanently', async () => {
    const f = await makeFixture();
    const operations = vi.spyOn(f.api, 'applyOps');
    const ingest = vi.spyOn(DocManager.prototype, 'ingestDisk');
    const changed = vi.spyOn(FileManager.prototype, 'localChanged');
    await f.start({ ...binding(f.server), role: 'viewer' });
    await f.vault.writeText('Note.md', 'private note');
    f.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
    await waitForAsync(async () => await f.vault.stat('Note.md') !== null
      && await f.vault.readText('Note.md') === 'hello', 'viewer note was not restored');
    await f.vault.writeBinary('private.bin', new TextEncoder().encode('private bytes'));
    await waitForAsync(async () => await f.vault.stat('private.bin') === null, 'viewer file was not removed');
    await f.vault.writeText('New folder/nested/private.md', 'private');
    f.vault.emit({ type: 'create', path: 'New folder', kind: 'folder' });
    await waitForAsync(async () => !await f.vault.pathExists('New folder'), 'viewer folder was not removed');
    await f.vault.rename('Note.md', 'Moved.md');
    f.vault.emit({ type: 'rename', oldPath: 'Note.md', path: 'Moved.md', kind: 'file' });
    await waitForAsync(async () => await f.vault.stat('Note.md') !== null, 'viewer move was not undone');
    await f.vault.trash('Note.md');
    f.vault.emit({ type: 'delete', path: 'Note.md', kind: 'file' });
    advanceDeleteWindow(f);
    await waitForAsync(async () => await f.vault.stat('Note.md') !== null, 'viewer delete was not undone');
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(operations).not.toHaveBeenCalled();
    expect(ingest).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
    expect(f.api.putVersionThumbnail).not.toHaveBeenCalled();
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.store.queued()).toEqual([]);
  });

  it('a shared editor can create and track an ordinary Unsynced changes folder', async () => {
    const f = await makeFixture({ applyOps: async (_server, _vault, ops) => ({
      results: ops.map((op) => ({ op_id: op.op_id, status: 'ok' as const, node: {
        id: op.node_id, parent_id: null, name: op.name!, kind: 'folder' as const, revision: 1,
        text_sha256: null, content: null, mount: null,
      } })),
    }) });
    await f.start({ ...binding(f.server), role: 'editor' });
    await f.vault.createFolder('Unsynced changes');
    f.vault.emit({ type: 'create', path: 'Unsynced changes', kind: 'folder' });
    await routingSettled(f.engine);
    expect(await f.registry.localPaths()).toEqual([]);
    expect(f.engine.shareableNodeId('Unsynced changes', 'folder')).not.toBeNull();
    expect(await f.store.getBinding()).not.toHaveProperty('rescueFolder');
  });

  it.each(['viewer', 'editor'] as const)('a case-only rename before migration keeps private bytes local (%s)', async (role) => {
    const f = await makeFixture();
    const operations = vi.spyOn(f.api, 'applyOps');
    const old = { ...binding(f.server), role, rescueFolder: 'Unsynced changes' };
    await f.vault.writeText('Unsynced changes/private.md', 'private note');
    await f.vault.writeBinary('Unsynced changes/private.bin', new Uint8Array([1, 2, 3]));
    await f.vault.rename(old.rescueFolder, 'UNSYNCED CHANGES');
    f.vault.calls.length = 0;

    await f.start(old);
    await f.engine.rootsSettled();
    f.vault.emit({ type: 'create', path: 'UNSYNCED CHANGES/private.bin', kind: 'file' });
    await routingSettled(f.engine);
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent')).toEqual([]);
    expect(f.engine.rootForPath('UNSYNCED CHANGES/private.md')?.rootId).toBeUndefined();
    expect(f.engine.rootForPath('Unsynced changes/private.bin')?.rootId).toBeUndefined();
    expect(await f.vault.readText('UNSYNCED CHANGES/private.md')).toBe('private note');
    expect(await f.vault.readBinary('UNSYNCED CHANGES/private.bin')).toEqual(new Uint8Array([1, 2, 3]));
    expect((await f.store.nodes()).map((node) => node.path)).toEqual(['Note.md']);
    expect(await f.store.queued()).toEqual([]);
    expect(operations).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['viewer', 'editor'] as const)('a saved local reservation protects old contents for a %s', async (role) => {
    const f = await makeFixture();
    const operations = vi.spyOn(f.api, 'applyOps');
    await f.registry.reserveLocalPath('Unsynced changes');
    await f.vault.writeText('Unsynced changes/private.bin', 'private');
    await f.vault.writeText('Unsynced changes/private.md', 'private note');
    await f.start({ ...binding(f.server), role });
    expect(f.engine.rootForPath('Unsynced changes/private.md')).toBeNull();
    expect(f.engine.shareableNodeId('Unsynced changes/private.md', 'note')).toBeNull();
    expect(operations).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(await f.vault.readText('Unsynced changes/private.bin')).toBe('private');
    expect(await f.vault.readText('Unsynced changes/private.md')).toBe('private note');
    expect((await f.store.nodes()).map((node) => node.path)).toEqual(['Note.md']);
  });

  it('viewer tracked attachment modify and create events discard bytes and reuse downloads', async () => {
    const data = new TextEncoder().encode('shared file');
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('shared file'), size: data.length };
    const f = await makeFixture({ getTree: async () => ({ seq: 1,
      nodes: [nodeView(), { ...fileNodeView(), content }] }) });
    f.api.downloadRange = vi.fn(async () => data);
    const changed = vi.spyOn(FileManager.prototype, 'localChanged');
    await f.start({ ...binding(f.server), role: 'viewer' });
    await waitForAsync(async () => f.vault.binary('scan.pdf')?.length === data.length, 'initial download missing');
    await f.vault.writeBinary('scan.pdf', new TextEncoder().encode('private modification'));
    await waitForAsync(async () => f.vault.binary('scan.pdf')?.length === data.length, 'modified file not restored');
    await f.vault.trash('scan.pdf');
    await f.vault.writeBinary('scan.pdf', new TextEncoder().encode('private recreation'));
    await waitForAsync(async () => f.vault.binary('scan.pdf')?.length === data.length, 'recreated file not restored');
    expect(changed).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).toHaveBeenCalledTimes(3);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.vault.readBinary('scan.pdf')).toEqual(data);
  });

  it('viewer startup replays pending local creation without ingesting private text', async () => {
    const f = await makeFixture();
    await f.vault.writeText('Note.md', 'private creation');
    await putNote(f.store, f.vault); // Matching metadata makes the durable hook the only ingestion path.
    await f.store.mutate({ putPendingHooks: [{ kind: 'noteCreatedLocally', nodeId: NOTE_ID }] });
    expect(await f.store.updates(NOTE_ID)).toEqual([]);
    await f.start({ ...binding(f.server), role: 'viewer' });
    expect(await f.store.pendingHooks()).toEqual([]);
    expect((await f.engine.attach(NOTE_ID, 'live')).getText('content').toString()).toBe('hello');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('viewer thumbnail posting is refused even for previously queued preview work', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'editor' });
    const service = (runtimeOf(f.engine) as unknown as { thumbnails: ThumbnailService }).thumbnails;
    const api = (service as unknown as { deps: { api: Pick<SyncEngineApi, 'putContentThumbnail' | 'putVersionThumbnail'> } }).deps.api;
    f.engine.roleGate!.setRole('viewer');
    await api.putContentThumbnail(FILE_ID, 'a'.repeat(64), JPEG, 'image/jpeg');
    await api.putVersionThumbnail(FILE_ID, THUMBNAIL_VERSION, JPEG, 'image/jpeg');
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
    expect(f.api.putVersionThumbnail).not.toHaveBeenCalled();
    f.engine.roleGate!.setRole('editor');
    await api.putContentThumbnail(FILE_ID, 'a'.repeat(64), JPEG, 'image/jpeg');
    expect(f.api.putContentThumbnail).toHaveBeenCalledOnce();
  });

  it('viewer startup removes untracked notes created while stopped', async () => {
    const f = await makeFixture();
    await f.vault.writeText('Offline.md', 'private offline note');
    await f.start({ ...binding(f.server), role: 'viewer' });
    expect(await f.vault.pathExists('Offline.md')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it.each(['file', 'folder'] as const)('viewer startup replaces a %s occupying the opposite shared kind', async (kind) => {
    const f = await makeFixture();
    const path = 'Other.md';
    if (kind === 'folder') {
      await f.vault.writeText(`${path}/Nested/private.md`, 'private');
      f.server.kapi.documents.set(FILE_ID, f.server.kapi.documents.get(NOTE_ID)!);
    } else await f.vault.writeText(path, 'private');
    f.api.getTree = async () => ({ seq: 1, nodes: [nodeView(), {
      ...nodeView(), id: FILE_ID, name: path, kind: kind === 'folder' ? 'note' : 'folder',
      text_sha256: kind === 'folder' ? await sha256('hello') : null,
    }] });
    const apply = vi.spyOn(f.api, 'applyOps');
    await f.start({ ...binding(f.server), role: 'viewer' });
    if (kind === 'folder') {
      expect(await f.vault.readText(path)).toBe('hello');
      expect(await f.vault.pathExists(`${path}/Nested`)).toBe(false);
    } else expect(await f.vault.placementKind(path)).toBe('folder');
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent')).toEqual([
      ...(kind === 'folder' ? [
        { method: 'removePermanent', path: `${path}/Nested/private.md`, kind: 'file' },
        { method: 'removePermanent', path: `${path}/Nested`, kind: 'folder' },
      ] : []),
      { method: 'removePermanent', path, kind },
    ]);
    expect(apply).not.toHaveBeenCalled();
  });

  it('drains a stale file creation after relist has restored the authoritative folder', async () => {
    const f = await makeFixture();
    f.api.getTree = async () => {
      await f.vault.writeBinary('Shared', new Uint8Array([1, 2, 3]));
      await routingSettled(f.engine);
      return { seq: 1, nodes: [nodeView(), { ...nodeView(), id: FILE_ID, name: 'Shared', kind: 'folder' }] };
    };
    const apply = vi.spyOn(f.api, 'applyOps');
    await f.start({ ...binding(f.server), role: 'viewer' });
    expect(await f.vault.placementKind('Shared')).toBe('folder');
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent')).toEqual([
      { method: 'removePermanent', path: 'Shared', kind: 'file' },
    ]);
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  // Final review C1: the remote create replaced a note created after the tree's directory inventory.
  it('viewer startup discards a note created between the tree inventory and the remote create', async () => {
    const other = 'f'.repeat(32);
    const f = await makeFixture();
    const initial = new Y.Doc();
    initial.getText('content').insert(0, 'shared other');
    f.server.kapi.documents.set(other, Y.encodeStateAsUpdate(initial));
    initial.destroy();
    const getTree = f.api.getTree;
    let inventoried = false;
    f.api.getTree = async (vaultId) => {
      const snapshot = await getTree(vaultId);
      inventoried = true;
      return { ...snapshot, nodes: [...snapshot.nodes,
        { ...nodeView(), id: other, name: 'Other.md', text_sha256: await sha256('shared other') }] };
    };
    const list = f.vault.list.bind(f.vault);
    let raced = false;
    vi.spyOn(f.vault, 'list').mockImplementation(async () => {
      const entries = await list();
      if (inventoried && !raced) {
        raced = true;
        await f.vault.writeText('Other.md', 'private racing note');
      }
      return entries;
    });
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    await waitForAsync(async () => await f.vault.pathExists('Other.md')
      && await f.vault.readText('Other.md') === 'shared other', 'shared note was not created');
    expect(raced).toBe(true);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.server.liveText(other) ?? f.server.kapi.text(other)).toBe('shared other');
  });

  it('honors a saved pending viewer binding when the registry already says editor', async () => {
    const f = await makeFixture();
    const viewer = { ...binding(f.server), role: 'viewer' as const, ownerName: 'Alex' };
    await f.store.setPendingBinding(viewer);
    await f.vault.writeText('Note.md', 'private pending binding edit');
    const plan: BindingPlan = { identical: [], differ: [], localOnly: [], notSynced: [], attachments: 0,
      serverOnly: [], reservedLocalPaths: [] };
    const record: RootRecord = { rootId: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex',
      kind: 'folder', storeName: f.storeName, path: '', state: 'setting-up' };
    await f.engine.bindRoot(record, plan, vi.fn());
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect((await f.store.getBinding())?.role).toBe('editor');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('a viewer deletion still waiting for its quiet window cannot delete the restored note after an upgrade', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'viewer' });
    await f.vault.deleteFile('Note.md');
    const apply = vi.spyOn(f.api, 'applyOps');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    advanceDeleteWindow(f);
    await routingSettled(f.engine);
    expect(apply).not.toHaveBeenCalled();
    expect(await f.vault.readText('Note.md')).toBe('hello');
  });

  it('does not publish a new attachment created during upgrade restoration', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    const process = f.vault.processText.bind(f.vault);
    vi.spyOn(f.vault, 'processText').mockImplementationOnce(async (path, transform) => {
      await f.vault.writeBinary('racing.bin', new Uint8Array([1, 2, 3]));
      await process(path, transform);
    });
    const apply = vi.spyOn(f.api, 'applyOps');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(await f.vault.pathExists('racing.bin')).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each([
    'routed', 'quiet window', 'retry', 'stop', 'second save fails',
  ] as const)('discards an attachment created during the final upgrade binding save (%s)', async (route) => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    const saving = deferred<void>(), release = deferred<void>();
    const save = f.store.setBinding.bind(f.store);
    const relist = vi.spyOn(f.api, 'getTree');
    const saves: { reset?: boolean; readOnly: boolean; late: boolean }[] = [];
    const writes = vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (next?.role === 'editor' && relist.mock.calls.length) {
        saves.push({ reset: next.accessReset, readOnly: f.engine.isReadOnly('Note.md'), late: await f.vault.pathExists('late.bin') });
        if (saves.length === 1) {
          saving.resolve();
          await release.promise;
        } else if (route === 'second save fails') throw new Error('binding unavailable');
      }
      await save(next);
    });
    const apply = vi.spyOn(f.api, 'applyOps');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    let stopping: Promise<void> | undefined;
    try {
      await saving.promise;
      expect(f.engine.isReadOnly('Note.md')).toBe(true);
      if (route === 'quiet window') await f.vault.deleteFile('Note.md');
      await f.vault.writeBinary('late.bin', new Uint8Array([1, 2, 3]));
      if (route !== 'quiet window') await routingSettled(f.engine);
      if (route === 'retry') vi.spyOn(f.vault, 'removePermanent').mockRejectedValueOnce(new Error('disk busy'));
      if (route === 'stop') stopping = f.engine.stop();
    } finally { release.resolve(); }
    if (route === 'retry' || route === 'stop' || route === 'second save fails') {
      if (route === 'stop') await stopping;
      else await expect(f.engine.accessSettled).rejects.toThrow(route === 'retry' ? 'disk busy' : 'binding unavailable');
      writes.mockRestore();
      const interrupted = (await f.store.getBinding())!;
      expect.soft(interrupted.accessReset).toBe(true);
      if (route === 'second save fails') expect(f.engine.isReadOnly('Note.md')).toBe(true);
      await f.start(interrupted);
      expect(relist).toHaveBeenCalledTimes(2);
    } else await f.engine.accessSettled;
    expect(saves).toEqual([
      { reset: true, readOnly: true, late: false },
      ...(['stop', 'retry'].includes(route) ? [] : [{ reset: undefined, readOnly: false, late: false }]),
    ]);
    if (route === 'quiet window') advanceDeleteWindow(f);
    await routingSettled(f.engine);
    expect(await f.vault.pathExists('late.bin')).toBe(false);
    expect((await f.store.nodes()).map((node) => node.path)).toEqual(['Note.md']);
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it.each([false, true])('keeps a writable admission epoch deletion after relist (parent deleted: %s)', async (parent) => {
    const folder = { ...fileNodeView(), name: 'Folder', kind: 'folder' as const };
    const f = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: parent ? [folder, { ...nodeView(), parent_id: FILE_ID }] : [nodeView()] }),
      applyOps: async (_server, _root, ops) => ({
        results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      }),
    });
    const apply = vi.spyOn(f.api, 'applyOps');
    await f.vault.deleteFile('Note.md');
    const nodeId = parent ? FILE_ID : NOTE_ID;
    const path = parent ? 'Folder' : 'Note.md';
    if (parent) await f.store.mutate({ putNodes: [
      { ...(await f.store.nodes())[0]!, parentId: FILE_ID, path: 'Folder/Note.md' },
      { id: FILE_ID, name: path, path, kind: 'folder', parentId: null, revision: 1, syncedSha256: null, size: 0, mtime: 1 },
    ] });
    f.store.setAdmission({ epoch: 2, role: 'editor' });
    await f.store.mutate({ enqueueOps: [{ op_id: '7'.repeat(32), type: 'delete', node_id: nodeId,
      expected_revision: 1, originPath: path }] });
    await f.start({ ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true });
    expect(apply).toHaveBeenCalledExactlyOnceWith(VAULT_ID, [
      { op_id: '7'.repeat(32), type: 'delete', node_id: nodeId, expected_revision: 1 },
    ], writeGuard);
    expect(await f.vault.pathExists(path)).toBe(false);
    expect(await f.store.nodes()).toEqual([]);
  });

  it('resumes a writable admission epoch note and discards a pre-downgrade too-large attachment', async () => {
    const f = await makeFixture({ storage: async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: 2,
      piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }) });
    const text = 'hello editor';
    const doc = new Y.Doc();
    Y.applyUpdate(doc, f.server.kapi.documents.get(NOTE_ID)!);
    doc.getText('content').insert(5, ' editor');
    await f.vault.writeText('Note.md', text);
    await f.vault.writeBinary('large.bin', new Uint8Array([1, 2, 3]));
    f.store.setAdmission({ epoch: 0, role: 'editor' });
    await f.store.mutate({ putUnsyncable: [{ path: 'large.bin', reason: 'too-large', nodeId: FILE_ID, kind: 'file' }] });
    await f.vault.writeBinary('viewer.bin', new Uint8Array([9]));
    f.store.setAdmission({ epoch: 2, role: 'editor' });
    await f.store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(doc), '7'.repeat(32));
    doc.destroy();
    await f.start({ ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true });
    await runtimeOf(f.engine).attachmentsReady();
    await waitFor(() => (f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)) === text, 'note did not upload');
    expect(await f.vault.readText('Note.md')).toBe(text);
    expect(f.vault.calls).toContainEqual({ method: 'removePermanent', path: 'large.bin', kind: 'file' });
    expect(await f.vault.pathExists('large.bin')).toBe(false);
    expect(await f.store.unsyncable()).toEqual([]);
    expect(await f.vault.pathExists('viewer.bin')).toBe(false);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('counts and permanently removes a too-large attachment on downgrade', async () => {
    const f = await makeFixture({ storage: async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: 2,
      piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }) });
    await f.start({ ...binding(f.server), role: 'editor' });
    await runtimeOf(f.engine).attachmentsReady();
    await f.vault.writeBinary('large.bin', new Uint8Array([1, 2, 3]));
    await routingSettled(f.engine);
    expect(await f.store.unsyncable()).toMatchObject([{ path: 'large.bin', reason: 'too-large',
      admission: { role: 'editor', epoch: 0 }, disk: await f.vault.stat('large.bin') }]);
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
    await f.engine.accessMonitor!.check('kick');
    await f.engine.accessSettled;
    expect(messages.slice(start)).toEqual(['Test vault is now view-only for you · 1 unsent changes discarded']);
    expect(f.vault.calls).toContainEqual({ method: 'removePermanent', path: 'large.bin', kind: 'file' });
    expect(await f.vault.pathExists('large.bin')).toBe(false);
    expect(await f.store.unsyncable()).toEqual([]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each([true, false])('binds an oversized admission to its bytes across a limit increase (replaced %s)', async (replaced) => {
    let limit = 2;
    const f = await makeFixture({
      storage: async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: limit,
        piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
      applyOps: async (_server, _root, ops) => ({ results: ops.map((op) => ({
        op_id: op.op_id, status: 'ok' as const, node: { ...fileNodeView(), id: op.node_id, name: op.name! },
      })) }),
      startUpload: vi.fn<SyncEngineApi['startUpload']>(async (_root, request) => ({
        status: 'committed', upload_id: null, piece_bytes: 4_194_304, missing: [],
        result: { version_id: THUMBNAIL_VERSION, replaced: null, node: { ...fileNodeView(), id: request.node_id,
          name: 'large.bin', content: { version_id: THUMBNAIL_VERSION, seq: 1, sha256: request.sha256, size: request.size } } },
      })),
    });
    const path = 'large.bin';
    const apply = vi.spyOn(f.api, 'applyOps');
    const save = f.store.setBinding.bind(f.store);
    const upgrade: Binding = { ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true };
    const writes = vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (next && !next.accessReset) {
        await f.vault.writeBinary(path, new TextEncoder().encode('own'));
        await routingSettled(f.engine);
        throw new Error('interrupted handover');
      }
      await save(next);
    });
    await expect(f.start(upgrade)).rejects.toThrow('interrupted handover');
    writes.mockRestore();
    await f.engine.stop();
    const stat = await f.vault.stat(path);
    expect(await f.store.unsyncable()).toMatchObject([{ path, disk: stat, admission: { epoch: 2, role: 'editor' } }]);
    if (replaced) f.vault.replacePreservingMtime(path, 'bad');
    expect(await f.vault.stat(path)).toEqual(stat);
    await f.start((await f.store.getBinding())!);
    await runtimeOf(f.engine).attachmentsReady();
    limit = 4;
    await f.start((await f.store.getBinding())!);
    await runtimeOf(f.engine).attachmentsReady();
    if (replaced) {
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(await f.vault.pathExists(path)).toBe(false);
    } else {
      expect(vi.mocked(f.api.startUpload).mock.calls[0]?.[1]).toMatchObject({ sha256: await sha256('own') });
      expect(await f.vault.readBinary(path)).toEqual(new TextEncoder().encode('own'));
    }
    expect(await f.store.unsyncable()).toEqual([]);
  });

  async function tooLargeRetry(remote: NodeView[] = [], viewer = false, limit = 2) {
    const path = 'large.bin';
    const f = await makeFixture({
      storage: async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: limit,
        piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
      getTree: async () => ({ seq: 1, nodes: [nodeView(), ...remote] }),
      applyOps: async (_server, _root, ops) => ({ results: ops.map((op) => ({
        op_id: op.op_id, status: 'ok' as const, node: { ...fileNodeView(), id: op.node_id, name: op.name! },
      })) }),
    });
    const apply = vi.spyOn(f.api, 'applyOps');
    const original = new Uint8Array([1, 2, 3]);
    await f.vault.writeBinary(path, original);
    f.store.setAdmission(viewer ? { epoch: 1, role: 'viewer' } : { epoch: 2, role: 'editor' });
    await f.store.mutate({ putUnsyncable: [{ path, reason: 'too-large', nodeId: FILE_ID, kind: 'file',
      disk: { ...(await f.vault.stat(path))!, sha256: await sha256Bytes(original) } }] });
    const upgrade: Binding = { ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true };
    return { f, path, original, apply, upgrade };
  }

  it('waits for stable handover bytes and retries without failing startup or releasing writes', async () => {
    const { f, path, apply, upgrade, original } = await tooLargeRetry();
    const verify = RoleGate.prototype.verifyHandover;
    vi.spyOn(RoleGate.prototype, 'verifyHandover').mockImplementationOnce(async function (this: RoleGate, limit) {
      const read = f.vault.readBinary.bind(f.vault);
      const writing = vi.spyOn(f.vault, 'readBinary').mockImplementation(async (file) => {
        const bytes = await read(file);
        if (file === path) await f.vault.writeText(path, new TextDecoder().decode(original));
        return bytes;
      });
      try { return await verify.call(this, limit); } finally { writing.mockRestore(); }
    });
    await f.start(upgrade);
    // Include the status refresh queued when the old attachment manager was disposed.
    await runtimeOf(f.engine)['refreshing'];
    expect(f.engine.isReadOnly(path)).toBe(true);
    expect(f.engine.getStatus().state).toBe('starting');
    expect((await f.store.getBinding())?.accessReset).toBe(true);
    const ready = runtimeOf(f.engine).attachmentsReady();
    (f.clock as FakeClock).advance(1_000);
    await ready;
    expect(f.engine.isReadOnly(path)).toBe(false);
    expect(await f.vault.readBinary(path)).toEqual(original);
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['bad', 'different size'])('keeps oversized admission bound to its digest through the last viewer removal (%s)', async (replacement) => {
    const { f, path, apply, upgrade } = await tooLargeRetry();
    const read = vi.spyOn(f.vault, 'readBinary');
    await f.vault.writeText('z.bin', 'viewer');
    const remove = f.vault.removePermanent.bind(f.vault);
    let replaced = false;
    vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
      if (args[0] === 'z.bin') {
        expect(f.engine.isReadOnly(path)).toBe(true);
        vi.spyOn(f.vault, 'emit').mockImplementationOnce(() => undefined);
        f.vault.replacePreservingMtime(path, replacement);
        read.mockClear();
        replaced = true;
      }
      await remove(...args);
    });
    await expect(f.start(upgrade)).rejects.toThrow('attachment changed during recovery');
    expect(replaced).toBe(true);
    if (replacement !== 'bad') expect(read).not.toHaveBeenCalledWith(path);
    expect((await f.store.getBinding())?.accessReset).toBe(true);
    f.api.storage = async () => ({ used_bytes: 0, quota_bytes: 100, max_file_bytes: 4,
      piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 });
    await f.start((await f.store.getBinding())!);
    await runtimeOf(f.engine).attachmentsReady();
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(await f.vault.pathExists(path)).toBe(false);
  });

  it('checks the recovered digest at upload after a larger limit allows the create', async () => {
    const { f, path, apply, upgrade, original } = await tooLargeRetry([], false, 4);
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    apply.mockImplementationOnce(async (_root, ops) => {
      vi.spyOn(f.vault, 'emit').mockImplementationOnce(() => undefined);
      f.vault.replacePreservingMtime(path, 'bad');
      return { results: ops.map((op) => ({
        op_id: op.op_id, status: 'ok' as const, node: { ...fileNodeView(), id: op.node_id, name: op.name! },
      })) };
    });
    await f.start(upgrade);
    const runtime = runtimeOf(f.engine);
    await vi.waitFor(() => expect(vi.mocked(f.api.startUpload).mock.calls.length > 0 ||
      runtime.getStatus().lastError?.includes('changed during recovery')).toBe(true));
    expect(apply).toHaveBeenCalledOnce();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect((await f.store.nodes()).find((row) => row.path === path)?.recoverySha256).toBe(await sha256Bytes(original));
    expect(f.api.putPiece).not.toHaveBeenCalled();
  });

  it('leaves an interrupted oversized admission read-only if only metadata survived', async () => {
    const { f, path, original, apply, upgrade } = await tooLargeRetry();
    const [receipt] = await f.store.unsyncable();
    await f.store.mutate({ putUnsyncable: [{ ...receipt!, disk: (await f.vault.stat(path))! }] });
    await expect(f.start(upgrade)).rejects.toThrow('Cannot verify an oversized attachment');
    expect((await f.store.getBinding())?.accessReset).toBe(true);
    expect(f.vault.binary(path)).toEqual(original);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(['smaller', 'same stat', 'checkpoint'])('rejects a viewer replacement at an interrupted conflict-copy destination (%s)', async (how) => {
    const server = { ...fileNodeView(), id: 'b'.repeat(32), name: 'large.bin',
      content: { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('ok'), size: 2 } };
    const { f, path, original, apply, upgrade } = await tooLargeRetry([server], false, how === 'checkpoint' ? 4 : 2);
    const copy = 'large (from Laptop).bin';
    const shared = new TextEncoder().encode('ok');
    f.api.downloadRange = vi.fn(async () => shared);
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      throw new Error('interrupted after moving the file');
    });
    await expect(f.start(upgrade)).rejects.toThrow('interrupted after moving the file');
    expect(f.vault.binary(copy)).toEqual(original);
    expect(await f.store.bindingJournal()).toContainEqual(expect.objectContaining({ path, conflictPath: copy, stage: 'planned' }));
    let replaced = false;
    if (how === 'checkpoint') {
      const save = f.store.setBinding.bind(f.store);
      vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
        if (next?.accessReset && f.vault.binary(path)) {
          expect(f.engine.isReadOnly(copy)).toBe(true);
          await f.vault.writeText(copy, 'x');
          replaced = true;
        }
        await save(next);
      });
    } else if (how === 'smaller') await f.vault.writeText(copy, 'x');
    else f.vault.replacePreservingMtime(copy, 'bad');
    await f.start((await f.store.getBinding())!);
    await runtimeOf(f.engine).attachmentsReady();
    expect(replaced).toBe(how === 'checkpoint');
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(await f.vault.pathExists(copy)).toBe(false);
    expect(f.vault.binary(path)).toEqual(shared);
    expect(await f.store.unsyncable()).toEqual([]);
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
  });

  it.each(['viewer replacement', 'silent replacement', 'unchanged editor file', 'missing editor file', 'smaller before retry'] as const)(
    'reconciles a former too-large path during an upgrade retry (%s)', async (collision) => {
      const { f, path, original, apply, upgrade } = await tooLargeRetry();
      if (collision === 'missing editor file') await f.vault.deleteFile(path);
      if (collision === 'smaller before retry') await f.vault.writeBinary(path, new Uint8Array([9]));
      const save = f.store.setBinding.bind(f.store);
      const relist = vi.spyOn(f.api, 'getTree');
      let replaced = false;
      vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
        if (collision.endsWith('replacement') && next?.accessReset && relist.mock.calls.length) {
          expect(f.engine.isReadOnly(path)).toBe(true);
          if (collision === 'silent replacement') await f.vault.writeText(path, 'x');
          else await f.vault.writeBinary(path, new Uint8Array([9]));
          await routingSettled(f.engine);
          replaced = true;
        }
        await save(next);
      });
      await f.start(upgrade);
      await runtimeOf(f.engine).attachmentsReady();
      expect(replaced).toBe(collision.endsWith('replacement'));
      expect(apply).not.toHaveBeenCalled();
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(await f.vault.pathExists(path)).toBe(collision === 'unchanged editor file');
      expect(f.vault.binary(path)).toEqual(collision === 'unchanged editor file' ? original : null);
      expect((await f.store.nodes()).filter((node) => node.path === path)).toEqual([]);
      if (collision === 'unchanged editor file') {
        expect(await f.store.unsyncable()).toMatchObject([{ path, reason: 'too-large' }]);
      } else expect(await f.store.unsyncable()).toEqual([]);
      expect((await f.store.getBinding())?.accessReset).toBeUndefined();
      expect(f.engine.isReadOnly(path)).toBe(false);
    });

  it.each([
    'remote create', 'viewer file', 'changed file', 'first copy name taken',
    'interrupted after rename', 'unobserved rename', 'viewer replacement after failed rename',
    'overlapping rename and download echoes', 'rename echo in flight through adoption',
  ] as const)('handles a remote create at a former too-large path during an upgrade retry (%s)', async (scenario) => {
    const server = { ...fileNodeView(), id: 'b'.repeat(32), name: 'large.bin',
      content: { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('ok'), size: 2 } };
    const sibling = { ...server, id: 'c'.repeat(32), name: 'large (from Laptop).bin' };
    const taken = scenario === 'first copy name taken';
    const copy = taken ? 'large (from Laptop 2).bin' : sibling.name;
    const { f, path, original, apply, upgrade } = await tooLargeRetry(taken ? [server, sibling] : [server],
      scenario === 'viewer file');
    const shared = new TextEncoder().encode('ok');
    f.api.downloadRange = vi.fn(async () => shared);
    const moved = scenario === 'interrupted after rename';
    const failed = scenario === 'viewer replacement after failed rename';
    const unobserved = scenario === 'unobserved rename';
    const release = deferred<void>();
    // A rename echo still in flight makes attachment adoption skip the copy, which
    // otherwise restamps its receipt. Hold the echo until adoption has run (CI order).
    const echoHeld = scenario === 'rename echo in flight through adoption';
    const adopted = deferred<void>();
    if (echoHeld) {
      const adopt = TreeSync.prototype.adoptUntrackedFiles;
      vi.spyOn(TreeSync.prototype, 'adoptUntrackedFiles').mockImplementation(async function (this: TreeSync, ...args) {
        try { return await adopt.apply(this, args); } finally { adopted.resolve(); }
      });
    }
    if (scenario === 'overlapping rename and download echoes' || echoHeld) {
      const rename = f.vault.rename.bind(f.vault);
      vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, to) => {
        await rename(from, to);
        // Both vault events share one status refresh until the read-only checkpoint.
        const status = runtimeOf(f.engine) as unknown as { readStatus(): Promise<void> };
        vi.spyOn(status, 'readStatus').mockImplementationOnce(() => release.promise);
        f.vault.emit({ type: 'rename', kind: 'file', oldPath: from, path: to });
      });
    }
    if (moved || failed || unobserved) {
      const rename = f.vault.rename.bind(f.vault);
      vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, to) => {
        if (unobserved) return;
        if (moved) await rename(from, to);
        throw new Error('rename interrupted');
      });
      await expect(f.start(upgrade)).rejects.toThrow(unobserved ? 'Could not verify rename' : 'rename interrupted');
      expect(f.vault.binary(moved ? copy : path)).toEqual(original);
      expect(await f.store.bindingJournal()).toContainEqual(expect.objectContaining({
        path, conflictPath: copy, stage: 'planned', admission: { role: 'editor', epoch: 2 },
      }));
    }
    if (failed || scenario === 'changed file') await f.vault.writeBinary(path, new Uint8Array([9]));
    const discard = failed || scenario === 'changed file' || scenario === 'viewer file';
    const save = f.store.setBinding.bind(f.store);
    const relist = vi.spyOn(f.api, 'getTree');
    vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
      if (next?.accessReset && relist.mock.calls.length) {
        if (echoHeld) void adopted.promise.then(() => release.resolve());
        else release.resolve();
        expect(f.engine.isReadOnly(path)).toBe(true);
        expect(f.vault.binary(path)).toEqual(shared);
        expect(f.vault.binary(copy)).toEqual(discard ? null : original);
      }
      await save(next);
    });
    await f.start(moved || failed || unobserved ? (await f.store.getBinding())! : upgrade);
    await runtimeOf(f.engine).attachmentsReady();
    expect(f.vault.binary(path)).toEqual(shared);
    expect(f.vault.binary(copy)).toEqual(discard ? null : original);
    if (discard) expect((await f.vault.list()).map((entry) => entry.path).sort()).toEqual(['Note.md', path]);
    if (taken) expect(f.vault.binary(sibling.name)).toEqual(shared);
    expect((await f.store.nodes()).filter((node) => node.path === path).map((node) => node.id)).toEqual([server.id]);
    expect(f.engine.shareableNodeId(path, 'file')).toBe(server.id);
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent' && call.path === path))
      .toHaveLength(discard ? 1 : 0);
    if (discard) expect(await f.store.unsyncable()).toEqual([]);
    else expect(await f.store.unsyncable()).toMatchObject([{ path: copy, reason: 'too-large',
      admission: { epoch: 2, role: 'editor' }, disk: await f.vault.stat(copy) }]);
    expect(apply).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
    expect(f.engine.isReadOnly(path)).toBe(false);
  });

  it.each([
    'node', 'transfer', 'replaced copy', 'checkpoint copy', 'unstable source', 'unstable copy',
  ])('keeps the editor file when a remote create reuses its path on upgrade retry (%s)', async (stamp) => {
    const server = { ...fileNodeView(), id: 'b'.repeat(32),
      content: { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 } };
    const copy = 'scan (from Laptop).pdf';
    let created: NodeView | undefined;
    const f = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), server] }),
      applyOps: async (_server, _root, ops) => ({ results: ops.map((op) => {
        if (op.type === 'rename') return { op_id: op.op_id, status: 'not_found' as const, node: null };
        created = { ...fileNodeView(), name: op.name!, id: op.node_id };
        return { op_id: op.op_id, status: 'ok' as const, node: created };
      }) }),
      startUpload: vi.fn(async () => ({ status: 'open' as const, upload_id: FILE_ID,
        piece_bytes: 4_194_304, missing: [0], result: null })),
    });
    const editor = new TextEncoder().encode('local attachment');
    const shared = new TextEncoder().encode('remote');
    const content = { seq: 1, version_id: '6'.repeat(32), sha256: await sha256('local attachment'), size: editor.length };
    f.api.downloadRange = vi.fn(async () => shared);
    f.api.commitUpload = vi.fn(async () => ({
      node: { ...created!, content }, version_id: content.version_id, replaced: null,
    }));
    await putFile(f.store, f.vault);
    f.store.setAdmission({ epoch: 2, role: 'editor' });
    if (stamp !== 'transfer') await f.store.mutate({ admitNode: { nodeId: FILE_ID } });
    else await f.store.putTransfer({ nodeId: FILE_ID, sha256: content.sha256, uploadId: null, queuedAt: 1,
      size: editor.length, baseVersionId: null, intentId: '7'.repeat(32) });
    if (stamp === 'replaced copy' || stamp === 'checkpoint copy') {
      const rename = f.vault.rename.bind(f.vault);
      vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, to) => {
        await rename(from, to);
        throw new Error('interrupted tracked rename');
      });
      await expect(f.start({ ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true }))
        .rejects.toThrow('interrupted tracked rename');
      expect(f.vault.binary(copy)).toEqual(editor);
      const replace = () => f.vault.replacePreservingMtime(copy, 'x'.repeat(editor.length));
      if (stamp === 'replaced copy') replace();
      else {
        const save = f.store.setBinding.bind(f.store);
        vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
          if (next?.accessReset && f.vault.binary(server.name)) {
            expect(f.engine.isReadOnly(copy)).toBe(true);
            expect(await f.store.bindingJournal()).toEqual([]);
            vi.spyOn(f.vault, 'emit').mockImplementationOnce(() => undefined);
            replace();
          }
          await save(next);
        });
      }
      await expect(f.start((await f.store.getBinding())!)).rejects.toThrow('Conflict-copy attachment changed');
      if (stamp === 'checkpoint copy') vi.mocked(f.store.setBinding).mockRestore();
      await expect(f.start((await f.store.getBinding())!)).rejects.toThrow('Conflict-copy attachment changed');
      expect((await f.store.getBinding())?.accessReset).toBe(true);
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(created).toBeUndefined();
      return;
    }
    const unstable = stamp === 'unstable source' ? server.name : stamp === 'unstable copy' ? copy : undefined;
    if (unstable) {
      const hash = RoleGate.prototype.admissionHash;
      const sample = vi.spyOn(RoleGate.prototype, 'admissionHash').mockImplementation(async function (this: RoleGate, path, stat) {
        if (path !== unstable) return hash.call(this, path, stat);
        sample.mockRestore();
        throw new AdmissionChanged();
      });
    }
    await f.start({ ...binding(f.server), role: 'editor', roleEpoch: 2, upgradeEpoch: 2, accessReset: true });
    if (unstable) {
      await runtimeOf(f.engine)['refreshing'];
      expect(f.engine.getStatus().state).toBe('starting');
      expect(f.engine.isReadOnly(unstable)).toBe(true);
      expect(f.vault.binary(unstable)).toEqual(editor);
      expect(f.api.startUpload).not.toHaveBeenCalled();
      (f.clock as FakeClock).advance(1_000);
    }
    await runtimeOf(f.engine).attachmentsReady();
    expect(f.vault.binary(server.name)).toEqual(shared);
    expect(f.vault.binary(copy)).toEqual(editor);
    expect(f.engine.shareableNodeId(server.name, 'file')).toBe(server.id);
    expect(created?.name).toBe(copy);
    const starts = vi.mocked(f.api.startUpload).mock.calls.map(([, request]) => request);
    expect(new Set(starts.map((request) => request.node_id))).toEqual(new Set([created!.id]));
    expect(new Set(starts.map((request) => request.intent_id)).size).toBe(1);
    expect(f.api.putPiece).toHaveBeenCalledExactlyOnceWith(FILE_ID, 0, editor, content.sha256, writeGuard);
    expect(f.api.commitUpload).toHaveBeenCalledExactlyOnceWith(FILE_ID, writeGuard);
    expect(await f.store.queued()).toEqual([]);
  });

  it.each([
    'queued', 'acknowledged', 'modified', 'transfer', 'admitted', 'suspended modify', 'deferred modify', 'name_taken',
  ] as const)(
    'uploads an editor attachment admitted during a failed second upgrade save after restart (%s)', async (stage) => {
      vi.stubGlobal('window', { setTimeout, clearTimeout });
      const previous = { seq: 1, version_id: '6'.repeat(32), sha256: await sha256('old'), size: 3 };
      const tracked = stage === 'modified' || stage === 'suspended modify' || stage === 'deferred modify';
      let remote: NodeView | undefined = tracked
        ? { ...fileNodeView(), name: 'editor.bin', content: previous } : undefined;
      let restarted = false;
      const bytes = new TextEncoder().encode('editor bytes');
      const content = { seq: 2, version_id: THUMBNAIL_VERSION, sha256: await sha256('editor bytes'), size: bytes.length };
      const f = await makeFixture({
        getTree: async () => ({ seq: 1, nodes: [nodeView(), ...(remote ? [remote] : [])] }),
        applyOps: async (_server, _root, ops) => {
          if (!restarted && stage === 'queued') throw new SyncApiError('network', 'offline');
          return { results: ops.map((op) => {
            if (stage === 'name_taken') {
              remote = { ...fileNodeView(), name: op.name! };
              return { op_id: op.op_id, status: 'name_taken' as const, node: remote };
            }
            remote = { ...fileNodeView(), id: op.node_id, name: op.name! };
            return { op_id: op.op_id, status: 'ok' as const, node: remote };
          }) };
        },
        startUpload: vi.fn(async () => ({ status: 'open' as const, upload_id: FILE_ID,
          piece_bytes: 4_194_304, missing: [0], result: null })),
      });
      f.api.downloadRange = vi.fn(async () => new TextEncoder().encode('old'));
      f.api.commitUpload = vi.fn(async () => ({
        node: { ...remote!, content }, version_id: content.version_id, replaced: null,
      }));
      await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
      await runtimeOf(f.engine).attachmentsReady();
      const save = f.store.setBinding.bind(f.store);
      const relist = vi.spyOn(f.api, 'getTree');
      const apply = vi.spyOn(f.api, 'applyOps');
      const entered = deferred<void>(), release = deferred<void>();
      const intentId = '7'.repeat(32);
      const admitted = deferred<void>();
      const writes = vi.spyOn(f.store, 'setBinding').mockImplementation(async (next) => {
        if (next?.role === 'editor' && relist.mock.calls.length) {
          if (next.accessReset) {
            await f.vault.writeBinary('viewer.bin', new Uint8Array([9]));
            await routingSettled(f.engine);
          } else {
            entered.resolve();
            await release.promise;
            throw new Error('binding unavailable');
          }
        }
        await save(next);
      });
      f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex' }] });
      await f.engine.accessMonitor!.check('kick');
      try {
        await entered.promise;
        expect(f.engine.isReadOnly('Note.md')).toBe(false);
        expect(await f.vault.pathExists('viewer.bin')).toBe(false);
        if (stage === 'deferred modify') {
          const runtime = runtimeOf(f.engine) as unknown as { files: FileManager; changeTail: Promise<void> };
          const disposed = vi.spyOn(runtime.files, 'dispose');
          // Hold the preceding change until the new event has been delivered and the failed save retires the manager.
          runtime.changeTail = runtime.changeTail.then(() => waitFor(() => disposed.mock.calls.length > 0, 'files not stopped'));
          const root = runtimeOf(f.engine);
          const handleChange = root.handleChange.bind(root);
          vi.spyOn(root, 'handleChange').mockImplementationOnce((change) => {
            const work = handleChange(change);
            admitted.resolve();
            return work;
          });
        } else if (stage === 'suspended modify') {
          const files = (runtimeOf(f.engine) as unknown as { files: FileManager }).files;
          const changed = files.localChanged.bind(files);
          const disposed = vi.spyOn(files, 'dispose');
          vi.spyOn(files, 'localChanged').mockImplementationOnce(async (id) => {
            admitted.resolve();
            await waitFor(() => disposed.mock.calls.length > 0, 'save failure did not stop files');
            await changed(id);
          });
        } else if (stage === 'admitted') {
          const tree = (runtimeOf(f.engine) as unknown as { tree: TreeSync }).tree;
          const onLocalChange = tree.onLocalChange.bind(tree);
          const treeDisposed = vi.spyOn(tree, 'dispose');
          vi.spyOn(tree, 'onLocalChange').mockImplementationOnce(async (change) => {
            // The gate has admitted the editor change, but the tree has not persisted it yet.
            admitted.resolve();
            await waitFor(() => treeDisposed.mock.calls.length > 0, 'save failure did not stop tree');
            await onLocalChange(change);
          });
        }
        await f.vault.writeBinary('editor.bin', bytes);
        if (stage === 'admitted' || stage === 'suspended modify' || stage === 'deferred modify') await admitted.promise;
        else {
          await routingSettled(f.engine);
          expect(await f.store.queued()).toHaveLength(stage === 'queued' ? 1 : 0);
          if (stage !== 'modified') expect(apply.mock.calls[0]?.[1]).toMatchObject([{ type: 'create', name: 'editor.bin' }]);
          if (stage === 'name_taken') {
            expect(apply.mock.calls[0]![1][0]!.node_id).not.toBe(FILE_ID);
            expect((await f.store.nodes()).find((node) => node.path === 'editor.bin')?.id).toBe(FILE_ID);
            expect(await f.store.pendingHooks()).toEqual([]);
          }
          if (stage === 'transfer') await f.store.putTransfer({ nodeId: remote!.id, sha256: content.sha256,
            size: bytes.length, queuedAt: 1, baseVersionId: null, uploadId: null, intentId });
          expect(f.api.startUpload).not.toHaveBeenCalled();
        }
      } finally { release.resolve(); }
      await expect(f.engine.accessSettled).rejects.toThrow('binding unavailable');
      writes.mockRestore();
      const reopened = await f.reopenStore();
      const interrupted = (await reopened.getBinding())!;
      expect(interrupted).toMatchObject({ role: 'editor', roleEpoch: 1, upgradeEpoch: 1, accessReset: true });
      const queued = await reopened.queued();
      const stored = (await reopened.nodes()).find((node) => node.path === 'editor.bin');
      const hooks = await reopened.pendingHooks();
      reopened.close();
      restarted = true;
      await f.start(interrupted);
      await runtimeOf(f.engine).attachmentsReady();
      expect(f.vault.binary('editor.bin')).toEqual(bytes);
      expect(stored?.admission).toEqual({ role: 'editor', epoch: 1 });
      if (stage === 'admitted') expect(hooks).toEqual([{
        kind: 'fileCreatedLocally', nodeId: stored!.id, admission: { role: 'editor', epoch: 1 },
      }]);
      expect(await f.store.pendingHooks()).toEqual([]);
      expect(await f.vault.pathExists('viewer.bin')).toBe(false);
      expect(f.api.putPiece).toHaveBeenCalledWith(FILE_ID, 0, bytes, content.sha256, writeGuard);
      expect(f.api.commitUpload).toHaveBeenCalledWith(FILE_ID, writeGuard);
      if (stage === 'name_taken') expect(f.api.startUpload).toHaveBeenCalledWith(VAULT_ID,
        expect.objectContaining({ node_id: FILE_ID, base_version_id: null }), writeGuard);
      if (tracked) expect(f.api.startUpload).toHaveBeenCalledWith(VAULT_ID,
        expect.objectContaining({ base_version_id: previous.version_id }), writeGuard);
      if (stage === 'transfer') expect(f.api.startUpload).toHaveBeenCalledWith(VAULT_ID,
        expect.objectContaining({ intent_id: intentId }), writeGuard);
      expect((await f.store.getBinding())?.accessReset).toBeUndefined();
      expect(await f.store.queued()).toEqual([]);
      if (stage === 'queued') {
        expect(queued).toMatchObject([{ admission: { epoch: 1, role: 'editor' } }]);
        expect(apply.mock.calls[1]?.[1]).toEqual(apply.mock.calls[0]?.[1]);
      }
      for (const [, ops] of apply.mock.calls) expect(ops[0]).not.toHaveProperty('admission');
    });

  // Final review C3: startup took the editor role before reconciling viewer-era disk changes.
  it('reconciles an old unversioned pending upgrade before allowing uploads, without a downgrade notice', async () => {
    const f = await makeFixture();
    const messages = (Notice as unknown as { messages: string[] }).messages;
    const start = messages.length;
    const selected = { ...binding(f.server), role: 'editor' as const, ownerName: 'Alex' };
    const old = { ...selected, upgradeReset: true };
    await f.vault.writeText('Note.md', 'private viewer edit');
    const operations = vi.spyOn(f.api, 'applyOps');
    await f.start(old);
    expect(await f.vault.readText('Note.md')).toBe('hello');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await f.store.getBinding()).toEqual({ ...selected, roleEpoch: 1 });
    expect(messages.slice(start)).toEqual([]);
    expect(operations).not.toHaveBeenCalled();
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  it('an upgrade while stopped discards viewer-era note and attachment edits before going writable', async () => {
    const data = new TextEncoder().encode('shared file');
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('shared file'), size: data.length };
    const f = await makeFixture({ getTree: async () => ({ seq: 1,
      nodes: [{ ...nodeView(), text_sha256: await sha256('hello') }, { ...fileNodeView(), content }] }) });
    f.api.downloadRange = vi.fn(async () => data);
    const viewer = { ...binding(f.server), role: 'viewer' as const, ownerName: 'Alex' };
    await f.store.setBinding(viewer);
    await f.start(viewer);
    await waitForAsync(async () => f.vault.binary('scan.pdf')?.length === data.length, 'initial download missing');
    await f.engine.attach(NOTE_ID, 'once');
    expect((await f.store.updates(NOTE_ID)).length).toBeGreaterThan(0); // A viewer cache of server text.
    await f.engine.stop();
    await f.vault.writeText('Note.md', 'private viewer edit');
    await f.vault.writeBinary('scan.pdf', new TextEncoder().encode('private attachment edit'));
    await f.vault.writeBinary('private.bin', new TextEncoder().encode('private new file'));
    const operations = vi.spyOn(f.api, 'applyOps');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex'}] });
    await f.start((await f.store.getBinding())!);
    await waitForAsync(async () => await f.vault.readText('Note.md') === 'hello', 'shared note was not restored');
    await waitForAsync(async () => new TextDecoder().decode(f.vault.binary('scan.pdf') ?? new Uint8Array()) === 'shared file',
      'shared attachment was not restored');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.vault.pathExists('private.bin')).toBe(false);
    expect(operations).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(await f.store.getBinding()).toMatchObject({ role: 'editor' });
    expect((await f.store.getBinding())?.accessReset).toBeUndefined();
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  // Final review C3: a viewer edit whose queued event was interrupted by the upgrade reached the server.
  it('a live upgrade discards a viewer edit whose queued event the upgrade interrupted', async () => {
    const f = await makeFixture();
    await f.start({ ...binding(f.server), role: 'viewer', ownerName: 'Alex' });
    const gate = f.engine.roleGate!;
    const release = deferred<void>();
    const admit = gate.admit.bind(gate);
    vi.spyOn(gate, 'admit').mockImplementationOnce(async (change) => {
      await release.promise;
      return admit(change);
    });
    await f.vault.writeText('Note.md', 'private racing edit');
    f.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex'}] });
    await expect(f.engine.accessMonitor!.check('kick')).resolves.toBe('changed');
    release.resolve();
    await f.engine.accessSettled;
    await waitForAsync(async () => await f.vault.readText('Note.md') === 'hello', 'shared note was not restored');
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.engine.isReadOnly('Note.md')).toBe(false);
  });

  // Final review C-I2: a resumed setup continues over its own download and discards an intervening edit.
  it('a resumed viewer setup discards an edit to a note its interrupted attempt downloaded', async () => {
    const f = await makeFixture(); // The store and disk hold Note.md as the first attempt placed it.
    await f.store.mutate({ putBindingJournal: [{ id: `${VAULT_ID}:server:${NOTE_ID}`, vaultId: VAULT_ID,
      action: 'server', stage: 'done', path: 'Note.md', serverPath: 'Note.md', nodeId: NOTE_ID, kind: 'note',
      node: nodeView() }] });
    await f.vault.writeText('Note.md', 'edited during the interruption');
    f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex'}] });
    const operations = vi.spyOn(f.api, 'applyOps');
    const plan: BindingPlan = { identical: [], differ: [], localOnly: [], notSynced: [], attachments: 0,
      serverOnly: [{ path: 'Note.md', serverPath: 'Note.md', nodeId: NOTE_ID, kind: 'note', node: nodeView() }],
      reservedLocalPaths: [] };
    const selected = { ...binding(f.server), role: 'viewer' as const, ownerName: 'Alex' };
    await expect(f.engine.bind(selected, plan, vi.fn())).resolves.toMatchObject({ committed: true });
    await waitForAsync(async () => await f.vault.readText('Note.md') === 'hello', 'shared note was not restored');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.server.liveText(NOTE_ID) ?? f.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(operations).not.toHaveBeenCalled();
    expect(await f.store.getBinding()).toMatchObject({ role: 'viewer' });
  });

  async function offlinePlaceholderFixture(incoming = false) {
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 };
    const announcement = { sha256: content.sha256, size: 6, received: 3, device_name: 'iPad', thumbnail: false };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(),
        content: incoming ? null : content, incoming: incoming ? announcement : null }] }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    await fixture.vault.writeBinary('scan.pdf', new Uint8Array());
    await fixture.store.mutate({ putNodes: [{
      id: FILE_ID, parentId: null, name: 'scan.pdf', kind: 'file', revision: 1,
      path: 'scan.pdf', syncedSha256: incoming ? null : content.sha256, contentVersionId: incoming ? null : THUMBNAIL_VERSION,
      contentSeq: 1, contentSize: 6, size: 0, mtime: 0,
      ...(incoming ? { incoming: { sha256: content.sha256, size: 6, received: 3, deviceName: 'iPad', thumbnail: false } } : {}),
    }] });
    await fixture.store.putFileState({
      nodeId: FILE_ID, versionId: incoming ? null : THUMBNAIL_VERSION, sha256: content.sha256,
      size: 6, mtime: 0, pinned: false, status: 'placeholder', placeholderPath: 'scan.pdf',
      ...(incoming ? { incoming: true } : {}),
    } as Parameters<LocalStore['putFileState']>[0]);
    const capabilities = fixture.api.capabilities;
    fixture.api.capabilities = async () => { throw new SyncApiError('network', 'offline'); };
    await fixture.start(binding(fixture.server)).catch(() => undefined);
    return { ...fixture, get engine() { return fixture.engine; }, capabilities };
  }

  it('a cold offline incoming placeholder retains its open intent through reconnect and commit', async () => {
    const f = await offlinePlaceholderFixture(true);
    expect(f.engine.isPlaceholder('scan.pdf')).toBe(true);
    expect(await f.engine.nodeIdForPath('scan.pdf')).toBe(FILE_ID);
    expect(f.engine.getStatus().files.incoming).toMatchObject([{ nodeId: FILE_ID, received: 3 }]);
    const saved = vi.spyOn(f.store, 'putFileState');
    expect(await f.engine.openPlaceholder('scan.pdf')).toBe('offline');
    expect(saved).not.toHaveBeenCalled();
    f.api.capabilities = f.capabilities;
    await f.engine.onResume();
    await waitForAsync(async () => (await f.store.fileStates())[0]?.pinned === true, 'offline incoming open was lost');
    expect(await f.engine.openPlaceholder('scan.pdf')).toBe('incoming');
    const content = { seq: 2, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 };
    f.api.getFeed = async (_vault, after) => ({ events: after < 2
      ? [{ seq: 2, kind: 'node.upsert', node_id: FILE_ID, node: { ...fileNodeView(), content, incoming: null } }] : [],
    last_seq: Math.max(2, after), reset: false });
    f.api.downloadRange = vi.fn(async () => new TextEncoder().encode('remote'));
    await f.engine.onResume();
    await waitForAsync(async () => (await f.store.fileStates())[0]?.status === 'synced', 'incoming commit did not download');
    expect(f.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('remote'));
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['fill', 'delete'] as const)('a cold offline incoming snapshot excludes a placeholder after %s', async (change) => {
    const f = await offlinePlaceholderFixture(true);
    if (change === 'fill') await f.vault.writeBinary('scan.pdf', new TextEncoder().encode('user bytes'));
    else {
      await f.vault.deleteFile('scan.pdf');
      advanceDeleteWindow(f);
    }
    expect(await f.engine.openPlaceholder('scan.pdf')).toBeNull();
    expect(await f.engine.nodeIdForPath('scan.pdf')).toBeNull();
    await waitFor(() => f.engine.getStatus().files.incoming.length === 0, 'stale incoming snapshot');
    expect(f.engine.isPlaceholder('scan.pdf')).toBe(false);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['rename', 'empty replacement'] as const)(
    'N2 unbind leaves the file in place when %s persistence is still queued', async (change) => {
      const f = await offlinePlaceholderFixture();
      if (change === 'rename') {
        await MemoryVault.prototype.rename.call(f.vault, 'scan.pdf', 'renamed.pdf');
        f.vault.emit({ type: 'rename', oldPath: 'scan.pdf', path: 'renamed.pdf', kind: 'file' });
      } else {
        await f.vault.deleteFile('scan.pdf');
        await f.vault.writeBinary('scan.pdf', new Uint8Array());
        advanceDeleteWindow(f);
      }
      await f.engine.clearBinding();
      expect(await f.store.fileStates()).toEqual([]);
      expect(f.vault.binary(change === 'rename' ? 'renamed.pdf' : 'scan.pdf')).toEqual(new Uint8Array());
    },
  );

  it('N2 unbind captures an adapter rename that completes after disposal', async () => {
    const f = await offlinePlaceholderFixture();
    await f.engine.stop();
    const entered = deferred<void>();
    const release = deferred<void>();
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementation(async (from, to) => {
      entered.resolve();
      await release.promise;
      await rename(from, to);
    });
    await f.start(binding(f.server)).catch(() => undefined);
    const manager = (runtimeOf(f.engine) as unknown as {
      files: { deps: FileManagerDeps };
    }).files;
    const moved = manager.deps.adapter.rename('scan.pdf', 'renamed.pdf').catch(() => undefined);
    await entered.promise;
    const clearing = f.engine.clearBinding();
    release.resolve();
    await Promise.all([moved, clearing]);
    expect(f.vault.binary('renamed.pdf')).toEqual(new Uint8Array());
    expect(await f.store.fileStates()).toEqual([]);
  });

  it('N3 unbind drains creation initiated by an already-stopped manager', async () => {
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 };
    const f = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    const entered = deferred<void>();
    const release = deferred<void>();
    const create = f.vault.createEmptyFile.bind(f.vault);
    vi.spyOn(f.vault, 'createEmptyFile').mockImplementation(async (path) => {
      entered.resolve();
      await release.promise;
      return create(path);
    });
    await f.start(binding(f.server));
    await entered.promise;
    await f.engine.stop();
    const cleared = f.engine.clearBinding();
    // Observe whether clear overtakes the outstanding filesystem operation.
    const clearStore = vi.spyOn(f.store, 'clear');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const clearedEarly = clearStore.mock.calls.length > 0;
    release.resolve();
    await cleared;
    expect(clearedEarly).toBe(false);
    expect(f.vault.binary('scan.pdf')).toEqual(new Uint8Array());
    expect(await f.store.fileStates()).toEqual([]);
  });

  it('N4 unbind keeps recovered crash artifacts in place', async () => {
    const f = await offlinePlaceholderFixture();
    await f.engine.stop();
    const [state] = await f.store.fileStates();
    await f.store.putFileState({ ...state!, status: 'placeholder-pending' });
    f.api.capabilities = f.capabilities;
    await f.start(binding(f.server));
    await waitForAsync(async () => (await f.store.unsyncable()).some((row) => row.reason === 'preserved-local'), 'crash artifact was not recovered');
    // Recovery writes the preserved row before it recreates the placeholder. Snapshot only the settled vault.
    await waitForAsync(async () => (await f.store.fileStates()).some((row) => row.status === 'placeholder'), 'placeholder was not recreated');
    const before = await f.vault.list();
    await f.engine.clearBinding();
    expect(await f.vault.list()).toEqual(before);
    await f.start(binding(f.server));
    await f.engine.rootsSettled();
    await waitForAsync(async () => (await f.store.fileStates()).some((row) => row.status === 'placeholder'), 'rebind incomplete');
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('N6 authoritative membership includes a placeholder during an existing download', async () => {
    const f = await offlinePlaceholderFixture();
    f.api.capabilities = f.capabilities;
    await f.engine.onResume();
    const entered = deferred<void>();
    const release = deferred<void>();
    f.api.downloadRange = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return new TextEncoder().encode('remote');
    });
    const downloading = f.engine.downloadFile(FILE_ID);
    await entered.promise;
    await waitFor(() => f.engine.badgeFor('scan.pdf')?.badge === 'transferring', 'download did not start');
    const placeholderDuringTransfer = f.engine.isPlaceholder('scan.pdf');
    const opening = f.engine.openPlaceholder('scan.pdf');
    release.resolve();
    await downloading;
    expect(placeholderDuringTransfer).toBe(true);
    expect(await opening).toBe('downloaded');
    expect(f.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('remote'));
  });

  it.each(['replace', 'fill'] as const)('N7 offline ownership changes invalidate snapshot and open intent (%s)', async (change) => {
    const f = await offlinePlaceholderFixture();
    expect(await f.engine.openPlaceholder('scan.pdf')).toBe('offline');
    if (change === 'replace') {
      await f.vault.deleteFile('scan.pdf');
      advanceDeleteWindow(f);
    }
    await f.vault.writeBinary('scan.pdf', new TextEncoder().encode('user bytes'));
    expect(await f.engine.openPlaceholder('scan.pdf')).toBeNull();
    await waitFor(() => f.engine.getStatus().files.placeholders.length === 0, 'stale offline placeholder');
    expect(f.engine.badgeFor('scan.pdf')?.badge).not.toBe('not-downloaded');
    expect(await f.engine.nodeIdForPath('scan.pdf')).toBeNull();
    expect((runtimeOf(f.engine) as unknown as { pendingDownloads: Set<string> }).pendingDownloads.size).toBe(0);
  });

  it.each([false, true])('N8 a cold offline placeholder rename reconnects as the same node without an empty upload (hold=%s)', async (hold) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await offlinePlaceholderFixture();
    await MemoryVault.prototype.rename.call(f.vault, 'scan.pdf', 'renamed.pdf');
    f.vault.emit({ type: 'rename', oldPath: 'scan.pdf', path: 'renamed.pdf', kind: 'file' });
    await waitForAsync(async () => (await f.store.fileStates()).some((row) =>
      (row as { placeholderPath?: string }).placeholderPath === 'renamed.pdf'), 'rename receipt missing');
    let remote = { ...fileNodeView(), content: { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 } };
    const applyOps = vi.fn<SyncEngineApi['applyOps']>(async (_vaultId, operations) => {
      if (hold) throw new SyncApiError('network', 'hold queued ops');
      return { results: operations.map((op) => {
        const node = op.type === 'create'
          ? { ...fileNodeView(), id: op.node_id, name: op.name!, content: null }
          : { ...remote, name: op.name!, revision: remote.revision + 1 };
        if (op.node_id === FILE_ID) remote = { ...remote, name: node.name, revision: node.revision };
        return { op_id: op.op_id, status: 'ok', node };
      }) };
    });
    f.api.getTree = async () => ({ seq: 1, nodes: [nodeView(), remote] });
    f.api.applyOps = applyOps;
    f.api.capabilities = f.capabilities;
    await f.engine.onResume();
    await waitFor(() => applyOps.mock.calls.length > 0, 'rename was not sent');
    expect(applyOps.mock.calls.flatMap(([, ops]) => ops).every((op) => op.type === 'rename' && op.node_id === FILE_ID)).toBe(true);
    if (hold) expect((await f.store.queued()).map((op) => ({ type: op.type, node_id: op.node_id })))
      .toEqual([{ type: 'rename', node_id: FILE_ID }]);
    else {
      await waitForAsync(async () => (await f.store.fileStates()).some((row) => row.status === 'placeholder'), 'reconnect reconciliation incomplete');
      await (runtimeOf(f.engine) as unknown as { files: FileManager }).files.settled();
      expect(await f.store.queued()).toEqual([]);
    }
    expect((await f.store.nodes()).filter((node) => node.kind === 'file')).toMatchObject([{ id: FILE_ID, path: 'renamed.pdf' }]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['pending', 'missing', 'filled', 'other-path', 'unowned'] as const)(
    'offline hydration does not expose an invalid placeholder (%s) or mutate its ownership', async (kind) => {
      const fixture = await makeFixture({ isMobile: true, mobileDownloadMb: () => 0 });
      await fixture.vault.writeBinary('scan.pdf', new TextEncoder().encode(kind === 'filled' ? 'user bytes' : ''));
      if (kind === 'missing') await fixture.vault.deleteFile('scan.pdf');
      await fixture.store.mutate({ putNodes: [{
        id: FILE_ID, parentId: null, name: 'scan.pdf', kind: 'file', revision: 1,
        path: 'scan.pdf', syncedSha256: await sha256('remote'), contentVersionId: THUMBNAIL_VERSION,
        contentSeq: 1, contentSize: 6, size: 0, mtime: 0,
      }] });
      const state = {
        nodeId: FILE_ID, versionId: THUMBNAIL_VERSION, sha256: await sha256('remote'),
        size: 6, mtime: 0, pinned: false,
        status: kind === 'pending' ? 'placeholder-pending' as const : 'placeholder' as const,
        ...(kind === 'unowned' ? {} : { placeholderPath: kind === 'other-path' ? 'other.pdf' : 'scan.pdf' }),
      };
      await fixture.store.putFileState(state);
      fixture.api.capabilities = async () => { throw new SyncApiError('network', 'offline'); };
      const mutate = vi.spyOn(fixture.store, 'mutate');
      const putState = vi.spyOn(fixture.store, 'putFileState');
      await fixture.start(binding(fixture.server)).catch(() => undefined);
      expect(fixture.engine.getStatus().files.placeholders).toEqual([]);
      expect(await fixture.engine.openPlaceholder('scan.pdf')).toBeNull();
      expect(await fixture.store.fileStates()).toEqual([state]);
      expect(mutate).not.toHaveBeenCalled();
      expect(putState).not.toHaveBeenCalled();
      expect(fixture.api.downloadRange).not.toHaveBeenCalled();
      expect(fixture.api.startUpload).not.toHaveBeenCalled();
    },
  );

  it('cold offline startup exposes owned placeholders and cached previews and retains open intent for recovery', async () => {
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('remote'), size: 6 };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    await fixture.vault.writeBinary('scan.pdf', new Uint8Array());
    await fixture.store.mutate({ putNodes: [{
      id: FILE_ID, parentId: null, name: 'scan.pdf', kind: 'file', revision: 1,
      path: 'scan.pdf', syncedSha256: content.sha256, contentVersionId: THUMBNAIL_VERSION,
      contentSeq: 1, contentSize: 6, size: 0, mtime: 0,
    }] });
    const state = {
      nodeId: FILE_ID, versionId: THUMBNAIL_VERSION, sha256: content.sha256,
      size: 6, mtime: 0, pinned: false, status: 'placeholder' as const, placeholderPath: 'scan.pdf',
    };
    await fixture.store.putFileState(state);
    await fixture.store.putContentThumbnail({
      key: `${FILE_ID}:${content.sha256}`,
      nodeId: FILE_ID,
      sha256: content.sha256,
      data: JPEG,
      type: 'image/jpeg',
      fetchedAt: 0,
    });
    const capabilities = fixture.api.capabilities;
    fixture.api.capabilities = vi.fn(async () => { throw new SyncApiError('network', 'offline'); });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:offline-preview');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    await fixture.start(binding(fixture.server)).catch(() => undefined);
    expect(fixture.engine.getStatus().state).toBe('offline');
    expect(fixture.engine.getStatus().files.placeholders).toEqual([{
      nodeId: FILE_ID, path: 'scan.pdf', size: 6, versionId: THUMBNAIL_VERSION, sha256: content.sha256,
    }]);
    expect(fixture.engine.badgeFor('scan.pdf')?.badge).toBe('not-downloaded');
    expect(await fixture.engine.nodeIdForPath('scan.pdf')).toBe(FILE_ID);
    const thumbnail = await fixture.engine.thumbnailFor(FILE_ID, content.sha256);
    expect(thumbnail?.url).toBe('blob:offline-preview');
    expect(createObjectURL).toHaveBeenCalledOnce();
    thumbnail?.revoke();
    expect(revokeObjectURL).toHaveBeenCalledOnce();
    expect(fixture.api.getContentThumbnail).not.toHaveBeenCalled();
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBe('offline');
    await expect(fixture.engine.downloadFile(FILE_ID)).rejects.toMatchObject({ kind: 'network' });
    expect(fixture.api.downloadRange).not.toHaveBeenCalled();
    fixture.api.capabilities = capabilities;
    fixture.api.downloadRange = vi.fn(async () => new TextEncoder().encode('remote'));
    await fixture.engine.onResume();
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'synced', 'offline open was lost');
    expect(fixture.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('remote'));
    expect(await fixture.store.fileStates()).toMatchObject([{ pinned: true }]);
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
    await fixture.engine.stop();
    expect(await fixture.engine.thumbnailFor(FILE_ID, content.sha256)).toBeNull();
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBeNull();
  });

  it('owns one thumbnail service per generation and starts backfill after files', async () => {
    const order: string[] = [];
    const startFiles = FileManager.prototype.start;
    vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager) {
      order.push('files');
      return startFiles.call(this);
    });
    const startBackfill = ThumbnailService.prototype.startBackfill;
    vi.spyOn(ThumbnailService.prototype, 'startBackfill').mockImplementation(function (this: ThumbnailService) {
      order.push('backfill');
      startBackfill.call(this);
    });
    const dispose = vi.spyOn(ThumbnailService.prototype, 'dispose');
    const createThumbnailRenderer = vi.fn((): ThumbnailRenderer => ({ render: async () => null }));
    const fixture = await makeFixture({ createThumbnailRenderer });

    await fixture.start(binding(fixture.server));
    await waitFor(() => order.includes('backfill'), 'thumbnail backfill did not start');
    expect(order.indexOf('files')).toBeLessThan(order.indexOf('backfill'));
    expect(createThumbnailRenderer).toHaveBeenCalledTimes(1);

    await fixture.start(binding(fixture.server));
    await waitFor(() => order.filter((item) => item === 'backfill').length === 2, 'replacement backfill did not start');
    expect(createThumbnailRenderer).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(1);

    await fixture.engine.stop();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('thumbnailFor delegates to the active generation and returns null after disposal', async () => {
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: 'a'.repeat(64), size: 6, thumbnail: true };
    const getContentThumbnail = vi.fn(async () => JPEG);
    const fixture = await makeFixture({
      getContentThumbnail,
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true,
      mobileDownloadMb: () => 0,
    });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:engine-thumbnail');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    await fixture.start(binding(fixture.server));

    const thumbnail = await fixture.engine.thumbnailFor(FILE_ID, content.sha256);

    expect(getContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE_ID, content.sha256);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(thumbnail?.url).toBe('blob:engine-thumbnail');
    thumbnail?.revoke();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:engine-thumbnail');

    await fixture.engine.stop();
    await expect(fixture.engine.thumbnailFor(FILE_ID, '6'.repeat(64))).resolves.toBeNull();
    expect(getContentThumbnail).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('turn-off and rebind never upload a placeholder and preserve user content (filled=%s)', async (filled) => {
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true, mobileDownloadMb: () => 0, clock: new FakeClock(),
    });
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    await fixture.engine.stop();
    if (filled) await fixture.vault.writeBinary('scan.pdf', new TextEncoder().encode('user content'));
    await fixture.engine.clearBinding();
    if (filled) expect(fixture.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('user content'));
    else expect(fixture.vault.binary('scan.pdf')).toEqual(new Uint8Array());
    await fixture.start(binding(fixture.server));
    await fixture.engine.rootsSettled();
    await waitForAsync(async () => (await fixture.store.fileStates()).length > 0, 'rebind did not reconcile files');
    const requests = vi.mocked(fixture.api.startUpload).mock.calls;
    expect(requests.every(([, request]) => request.size > 0)).toBe(true);
    if (!filled) {
      expect(requests).toHaveLength(0);
      const [kept] = await fixture.store.unsyncable();
      expect(kept).toMatchObject({ reason: 'preserved-local' });
      expect(fixture.vault.binary(kept!.path)).toEqual(new Uint8Array());
      expect(fixture.engine.isPlaceholder('scan.pdf')).toBe(true);
      const before = await fixture.vault.list();
      await fixture.engine.clearBinding();
      expect(await fixture.vault.list()).toEqual(before);
      await fixture.start(binding(fixture.server));
      await fixture.engine.rootsSettled();
      expect(fixture.engine.isPlaceholder('scan.pdf')).toBe(true);
      expect(fixture.api.startUpload).not.toHaveBeenCalled();
    }
  });

  it('file-open of a placeholder routes to openPlaceholder and waits for real bytes', async () => {
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    fixture.api.downloadRange = vi.fn(async () => new TextEncoder().encode('remote'));
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    const open = vi.spyOn(FileManager.prototype, 'openPlaceholder');
    expect(await fixture.engine.openPlaceholder('Note.md')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBe('downloaded');
    expect(open).toHaveBeenCalledExactlyOnceWith(FILE_ID);
    expect(fixture.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('remote'));
    expect(await fixture.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBeNull();
  });

  it('incoming status and open intent follow feed progress through commit', async () => {
    const incoming = { sha256: await sha256('remote'), size: 6, received: 0, device_name: 'iPad', thumbnail: false };
    let remote = { ...fileNodeView(), content: null, incoming } as NodeView;
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), remote] }),
      getFeed: async (_vault, after) => ({ events: events.filter((event) => event.seq > after), last_seq: events.at(-1)?.seq ?? after, reset: false }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    fixture.api.downloadRange = vi.fn(async () => new TextEncoder().encode('remote'));
    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.isPlaceholder('scan.pdf'), 'incoming placeholder missing');
    const status = fixture.engine.getStatus();
    expect(status.files.incoming).toEqual([{ nodeId: FILE_ID, path: 'scan.pdf', sha256: incoming.sha256,
      size: 6, received: 0, deviceName: 'iPad', thumbnail: false }]);
    status.files.incoming[0]!.received = 6;
    expect(fixture.engine.getStatus().files.incoming[0]?.received).toBe(0);
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBe('incoming');
    remote = { ...remote, incoming: { ...incoming, received: 3 } };
    events = [{ seq: 2, kind: 'node.upsert', node_id: FILE_ID, node: remote }];
    await fixture.engine.onResume();
    await waitFor(() => fixture.engine.getStatus().files.incoming[0]?.received === 3, 'incoming progress missing');
    expect(fixture.api.downloadRange).not.toHaveBeenCalled();
    remote = { ...remote, incoming: null, content: {
      seq: 1, version_id: THUMBNAIL_VERSION, sha256: incoming.sha256, size: 6,
    } };
    events.push({ seq: 3, kind: 'node.upsert', node_id: FILE_ID, node: remote });
    await fixture.engine.onResume();
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'synced', 'pinned incoming did not download');
    expect(fixture.vault.binary('scan.pdf')).toEqual(new TextEncoder().encode('remote'));
    expect(fixture.engine.getStatus().files.incoming).toEqual([]);
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
  });

  it('explorer shows uploading from the sending device with percent', async () => {
    const incoming = {
      sha256: await sha256('remote'), size: 100, received: 40,
      device_name: 'Android phone', thumbnail: false,
    };
    const fixture = await makeFixture({
      getTree: async () => ({
        seq: 1,
        nodes: [nodeView(), { ...fileNodeView(), content: null, incoming }],
      }),
    });

    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.getStatus().files.incoming.length === 1, 'incoming status missing');

    expect(fixture.engine.badgeFor('scan.pdf')).toEqual({
      badge: 'arriving',
      detail: 'Uploading from Android phone — 40%',
      progress: 0.4,
    });
    expect(fixture.engine.getStatus().notUploaded).toBe(0);
  });

  it('unknown incoming device name says another device', async () => {
    const fixture = await makeFixture({
      getTree: async () => ({
        seq: 1,
        nodes: [nodeView(), { ...fileNodeView(), content: null, incoming: {
          sha256: await sha256('remote'), size: 4, received: 1,
          device_name: null, thumbnail: false,
        } }],
      }),
    });

    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.getStatus().files.incoming.length === 1, 'incoming status missing');

    expect(fixture.engine.badgeFor('scan.pdf')?.detail)
      .toBe('Uploading from another device — 25%');
  });

  it('explorer says waiting after two minutes without progress', async () => {
    const clock = new FakeClock();
    const incoming = {
      sha256: await sha256('remote'), size: 100, received: 40,
      device_name: 'Android phone', thumbnail: false,
    };
    let remote = { ...fileNodeView(), content: null, incoming } as NodeView;
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      clock,
      getTree: async () => ({
        seq: 1,
        nodes: [nodeView(), remote],
      }),
      getFeed: async (_vault, after) => ({
        events: events.filter((event) => event.seq > after),
        last_seq: events.at(-1)?.seq ?? after,
        reset: false,
      }),
    });
    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.getStatus().files.incoming.length === 1, 'incoming status missing');
    const changed = vi.fn();
    fixture.engine.subscribe(changed);

    clock.advance(119_999);
    expect(fixture.engine.badgeFor('scan.pdf')?.detail)
      .toBe('Uploading from Android phone — 40%');
    clock.advance(1);

    expect(fixture.engine.badgeFor('scan.pdf')).toEqual({
      badge: 'arriving',
      detail: 'Waiting for Android phone — 40%',
      progress: 0.4,
    });
    expect(changed).toHaveBeenCalled();

    remote = { ...remote, incoming: { ...incoming, received: 50 } };
    events = [{ seq: 2, kind: 'node.upsert', node_id: FILE_ID, node: remote }];
    await fixture.engine.onResume();
    await waitFor(() => fixture.engine.getStatus().files.incoming[0]?.received === 50, 'progress did not refresh');
    expect(fixture.engine.badgeFor('scan.pdf')?.detail)
      .toBe('Uploading from Android phone — 50%');
    clock.advance(120_000);
    expect(fixture.engine.badgeFor('scan.pdf')?.detail)
      .toBe('Waiting for Android phone — 50%');
  });

  it.each([false, true])('incoming placeholder removed when the upload goes away queues no tree op (delayed echo=%s)', async (delayed) => {
    const remote: NodeView = { ...fileNodeView(), content: null, incoming: {
      sha256: await sha256('remote'), size: 6, received: 3, device_name: null, thumbnail: false,
    } };
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), remote] }),
      getFeed: async (_vault, after) => ({ events: events.filter((event) => event.seq > after), last_seq: events.at(-1)?.seq ?? after, reset: false }),
    });
    const echoes: Array<() => void> = [];
    const onChange = fixture.vault.onChange.bind(fixture.vault);
    vi.spyOn(fixture.vault, 'onChange').mockImplementation((callback) => onChange((change) => {
      if (delayed && change.type === 'delete') echoes.push(() => callback(change));
      else callback(change);
    }));
    const enqueue = vi.spyOn(fixture.store, 'mutate');
    const applyOps = vi.spyOn(fixture.api, 'applyOps');
    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.isPlaceholder('scan.pdf'), 'incoming placeholder missing');
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBe('incoming');
    events = [{ seq: 2, kind: 'node.upsert', node_id: FILE_ID, node: { ...remote, incoming: null } }];
    await fixture.engine.onResume();
    await waitForAsync(async () => (await fixture.store.fileStates()).length === 0, 'incoming removal did not finish');
    for (const echo of echoes) echo();
    await (runtimeOf(fixture.engine) as unknown as { changeTail: Promise<void> }).changeTail;
    expect(await fixture.vault.stat('scan.pdf')).toBeNull();
    expect(await fixture.engine.openPlaceholder('scan.pdf')).toBeNull();
    expect(fixture.engine.getStatus().files.incoming).toEqual([]);
    expect((await fixture.store.nodes()).some((node) => node.id === FILE_ID)).toBe(true);
    expect(applyOps).not.toHaveBeenCalled();
    expect(enqueue.mock.calls.flatMap(([mutation]) => mutation.enqueueOps ?? [])).toEqual([]);
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
  });

  it.each([false, true])('deleting a placeholder for a remote removal queues no op (delayed echo=%s)', async (delayed) => {
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      getFeed: async (_vault, after) => ({ events: events.filter((event) => event.seq > after), last_seq: events.at(-1)?.seq ?? after, reset: false }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    const echoes: Array<() => void> = [];
    const onChange = fixture.vault.onChange.bind(fixture.vault);
    vi.spyOn(fixture.vault, 'onChange').mockImplementation((callback) => onChange((change) => {
      if (delayed && change.type === 'delete') echoes.push(() => callback(change));
      else callback(change);
    }));
    const applyOps = vi.spyOn(fixture.api, 'applyOps');
    const enqueue = vi.spyOn(fixture.store, 'mutate');
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    events = [{ seq: 2, kind: 'node.removed', node_id: FILE_ID, node: null }];
    await fixture.engine.onResume();
    for (const echo of echoes) echo();
    await waitForAsync(async () => (await fixture.store.fileStates()).length === 0, 'removal hook did not finish');
    // Wait for the shared vault/feed queue to finish the echoed delete too.
    await (runtimeOf(fixture.engine) as unknown as { changeTail: Promise<void> }).changeTail;
    expect(await fixture.vault.stat('scan.pdf')).toBeNull();
    expect(fixture.vault.calls.filter((call) => call.method === 'deleteFile')).toEqual([{ method: 'deleteFile', path: 'scan.pdf' }]);
    expect(fixture.vault.calls.some((call) => call.method === 'trash')).toBe(false);
    expect(applyOps).not.toHaveBeenCalled();
    expect(enqueue.mock.calls.flatMap(([mutation]) => mutation.enqueueOps ?? [])).toEqual([]);
    expect(await fixture.store.queued()).toEqual([]);
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
  });

  it('a remote move renames the placeholder', async () => {
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      getFeed: async (_vault, after) => ({ events: events.filter((event) => event.seq > after), last_seq: events.at(-1)?.seq ?? after, reset: false }),
      isMobile: true, mobileDownloadMb: () => 0,
    });
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    const folder = { ...nodeView(), id: 'c'.repeat(32), kind: 'folder' as const, name: 'Media' };
    events = [
      { seq: 2, kind: 'node.upsert', node_id: folder.id, node: folder },
      { seq: 3, kind: 'node.upsert', node_id: FILE_ID, node: { ...fileNodeView(), name: 'moved.pdf', parent_id: folder.id, revision: 2, content } },
    ];
    await fixture.engine.onResume();
    expect(await fixture.vault.stat('scan.pdf')).toBeNull();
    expect(fixture.vault.binary('Media/moved.pdf')).toEqual(new Uint8Array());
    await waitFor(() => fixture.engine.getStatus().files.placeholders[0]?.path === 'Media/moved.pdf', 'placeholder path did not follow move');
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
    expect(fixture.api.downloadRange).not.toHaveBeenCalled();
  });

  it('a placeholder deletion echo queues no op even when recording the remote removal fails', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    let events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      getFeed: async (_vault, after) => ({ events: events.filter((event) => event.seq > after), last_seq: events.at(-1)?.seq ?? after, reset: false }),
      isMobile: true, mobileDownloadMb: () => 0, clock: new FakeClock(),
    });
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    const mutate = fixture.store.mutate.bind(fixture.store);
    const enqueue = vi.spyOn(fixture.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.deleteNodeIds?.includes(FILE_ID)) throw new Error('cannot record removal yet');
      await mutate(mutation);
    });
    events = [{ seq: 2, kind: 'node.removed', node_id: FILE_ID, node: null }];
    await fixture.engine.onResume().catch(() => undefined);
    await (runtimeOf(fixture.engine) as unknown as { changeTail: Promise<void> }).changeTail;
    expect(enqueue.mock.calls.flatMap(([mutation]) => mutation.enqueueOps ?? [])).toEqual([]);
    expect(await fixture.vault.stat('scan.pdf')).toBeNull();
  });

  it.each(['rename', 'delete'] as const)('a local placeholder %s remains an ordinary tree operation', async (operation) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      isMobile: true, mobileDownloadMb: () => 0, clock: new FakeClock(),
    });
    await fixture.start(binding(fixture.server));
    await waitForAsync(async () => (await fixture.store.fileStates())[0]?.status === 'placeholder', 'placeholder missing');
    fixture.api.applyOps = vi.fn(async () => { throw new Error('offline'); });
    if (operation === 'rename') {
      await fixture.vault.rename('scan.pdf', 'renamed.pdf');
      fixture.vault.emit({ type: 'rename', oldPath: 'scan.pdf', path: 'renamed.pdf', kind: 'file' });
    } else {
      await fixture.vault.deleteFile('scan.pdf');
      advanceDeleteWindow(fixture);
    }
    await waitForAsync(async () => (await fixture.store.queued()).some((op) => op.type === operation), 'local operation was suppressed');
    expect(await fixture.store.queued()).toEqual(expect.arrayContaining([expect.objectContaining({ type: operation, node_id: FILE_ID })]));
    expect(fixture.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['resume', 'backoff', 'reconnect'] as const)('a failed first attachment relist recovers on %s and keeps its failure visible', async (recovery) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    const clock = new FakeClock();
    let available = false;
    const getTree = vi.fn(async () => {
      if (!available) throw new Error('snapshot temporarily unavailable');
      return { seq: 0, nodes: [nodeView(), fileNodeView()] };
    });
    const started = vi.spyOn(FileManager.prototype, 'start');
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('local attachment'), size: 16 };
    const startUpload = vi.fn(async () => ({ status: 'committed' as const, upload_id: null,
      piece_bytes: 4_194_304, missing: [], result: { node: { ...fileNodeView(), content }, version_id: content.version_id, replaced: null } }));
    const fixture = await makeFixture({ getTree, clock, startUpload });
    await putFile(fixture.store, fixture.vault);
    const plan: BindingPlan = { identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [],
      attachments: 0, reservedLocalPaths: [] };
    await fixture.engine.bind(binding(fixture.server), plan, vi.fn());
    await waitFor(() => fixture.engine.getStatus().lastError !== undefined, 'relist error missing');
    expect(started).not.toHaveBeenCalled();
    // A healthy feed must not conceal the failed attachment initialization.
    fixture.feedSockets[0]!.readyState = 1;
    fixture.feedSockets[0]!.onopen?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fixture.engine.getStatus().state).toBe('error');
    expect(fixture.engine.getStatus().lastError).toContain('snapshot temporarily unavailable');
    available = true;
    if (recovery === 'resume') await fixture.engine.onResume();
    else if (recovery === 'reconnect') {
      fixture.feedSockets[0]!.serverClose(1006);
      await waitFor(() => fixture.feedSockets.length === 2, 'feed did not reconnect');
      fixture.feedSockets[1]!.readyState = 1;
      fixture.feedSockets[1]!.onopen?.();
    }
    else {
      const attempts = getTree.mock.calls.length;
      clock.advance(1_999);
      expect(getTree).toHaveBeenCalledTimes(attempts);
      clock.advance(1);
    }
    await waitFor(() => started.mock.calls.length === 1, 'FileManager did not recover');
    await waitForAsync(async () => await fixture.store.filesReconciledAt() !== null, 'reconciliation marker missing');
    await waitFor(() => startUpload.mock.calls.length === 2, 'local attachment did not upload');
    await waitFor(() => fixture.engine.getStatus().lastError === undefined, 'relist error did not clear');
    expect(fixture.engine.getStatus().state).toBe('live');
  });

  it('a failed attachment relist cannot mask sign-out or retry after the feed signs out', async () => {
    const clock = new FakeClock();
    const getTree = vi.fn(async () => { throw new Error('snapshot temporarily unavailable'); });
    const fixture = await makeFixture({ getTree, clock, onUnauthorized: async () => null });
    await fixture.start(binding(fixture.server));
    expect(getTree).toHaveBeenCalledOnce();
    fixture.feedSockets[0]!.serverClose(4401);
    await waitFor(() => fixture.engine.getStatus().state === 'signed-out', 'attachment failure hid sign-out');
    clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getTree).toHaveBeenCalledOnce();
    expect(await fixture.store.filesReconciledAt()).toBeNull();
  });

  it('an attachment relist interrupted by sign-out is retried when the session resumes', async () => {
    const snapshot = deferred<Awaited<ReturnType<SyncEngineApi['getTree']>>>();
    const getTree = vi.fn().mockReturnValueOnce(snapshot.promise).mockResolvedValue({ seq: 0, nodes: [nodeView()] });
    const started = vi.spyOn(FileManager.prototype, 'start');
    const fixture = await makeFixture({ getTree, clock: new FakeClock(), onUnauthorized: async () => null });
    const starting = fixture.start(binding(fixture.server));
    await waitFor(() => getTree.mock.calls.length === 1, 'relist did not begin');
    fixture.feedSockets[0]!.serverClose(4401);
    await waitFor(() => fixture.engine.getStatus().state === 'signed-out', 'feed did not sign out');
    snapshot.resolve({ seq: 0, nodes: [nodeView()] });
    await starting;
    expect(started).not.toHaveBeenCalled();
    expect(await fixture.store.filesReconciledAt()).toBeNull();
    await fixture.engine.onResume();
    await waitFor(() => started.mock.calls.length === 1, 'interrupted initialization stayed cached');
    expect(getTree).toHaveBeenCalledTimes(2);
    expect(await fixture.store.filesReconciledAt()).not.toBeNull();
  });

  it('a v5 device with an advanced cursor authoritatively relists attachments once', async () => {
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('remote'), size: 6 };
    const getTree = vi.fn(async () => ({ seq: 100, nodes: [nodeView(), { ...fileNodeView(), content }] }));
    const fixture = await makeFixture({ legacyFile: true, getTree, isMobile: true, mobileDownloadMb: () => 0 });
    expect(await fixture.store.cursor()).toBe(100);
    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.getStatus().files.placeholders.length === 1, 'consumed attachment is missing');
    expect(getTree).toHaveBeenCalledOnce();
    expect(await fixture.store.filesReconciledAt()).not.toBeNull();
    await fixture.start(binding(fixture.server));
    expect(getTree).toHaveBeenCalledOnce();
  });

  it('signals a shareable attachment only after its first commit, even without a feed echo', async () => {
    const uploading = deferred<void>();
    const content = { seq: 1, version_id: 'b'.repeat(32), sha256: await sha256('local attachment'), size: 16 };
    const startUpload = vi.fn(async () => {
      await uploading.promise;
      return {
        status: 'committed' as const, upload_id: null, piece_bytes: 4_194_304, missing: [],
        result: { node: { ...fileNodeView(), content }, version_id: content.version_id, replaced: null },
      };
    });
    const f = await makeFixture({ getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }), startUpload });
    await putFile(f.durableStore, f.vault);
    await f.start(binding(f.server));
    await waitFor(() => startUpload.mock.calls.length > 0, 'attachment did not start');
    const seen: Array<string | null> = [];
    try {
      expect(await f.engine.nodeIdForPath('scan.pdf')).toBe(FILE_ID);
      expect(f.engine.shareableNodeId('scan.pdf', 'file')).toBe(FILE_ID);
      expect(f.engine.shareableNodeId('scan.pdf', 'note')).toBeNull();
      expect(f.engine.shareableNodeId('Note.md', 'note')).toBe(NOTE_ID);
      expect(f.engine.committedFileId('scan.pdf')).toBeNull();
      f.engine.subscribeNodes(() => seen.push(f.engine.committedFileId('scan.pdf')));
    } finally { uploading.resolve(); }
    await waitFor(() => seen.includes(FILE_ID), 'commit did not wake pending embeds');
    expect(f.engine.committedFileId('Note.md')).toBeNull();
  });

  it('note modifications and editor startup proceed while an attachment request is pending', async () => {
    const blocked = deferred<Awaited<ReturnType<SyncEngineApi['startUpload']>>>();
    const startUpload = vi.fn(() => blocked.promise);
    const ingest = vi.spyOn(DocManager.prototype, 'ingestDisk');
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }), startUpload, clock: new FakeClock(),
    });
    await putFile(fixture.durableStore, fixture.vault);
    let started = false;
    const starting = fixture.start(binding(fixture.server)).then(() => { started = true; });
    await waitFor(() => startUpload.mock.calls.length > 0, 'attachment did not start');
    try {
      await waitFor(() => started, 'editor startup waits for attachment network');
      fixture.vault.emit({ type: 'modify', path: 'scan.pdf', kind: 'file' });
      fixture.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
      await waitFor(() => ingest.mock.calls.length > 0, 'note modify is blocked by attachment network');
    } finally {
      blocked.reject(new Error('offline'));
      await starting;
    }
  });

  it('replayed durable file hooks wait until the initial feed catch-up', async () => {
    const catchUp = deferred<FeedPage>();
    const getFeed = vi.fn(() => catchUp.promise);
    const startUpload = vi.fn(async () => { throw new Error('offline'); });
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }), getFeed, startUpload, clock: new FakeClock(),
    });
    await putFile(fixture.durableStore, fixture.vault);
    await fixture.durableStore.mutate({ putPendingHooks: [{ nodeId: FILE_ID, kind: 'fileCreatedLocally' }] });
    const starting = fixture.start(binding(fixture.server));
    await waitFor(() => getFeed.mock.calls.length > 0, 'catch-up did not start');
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(startUpload).not.toHaveBeenCalled();
    } finally {
      catchUp.resolve({ events: [], last_seq: 0, reset: false });
      await starting;
    }
    await waitFor(() => startUpload.mock.calls.length > 0, 'hook did not run after catch-up');
  });

  it('does not load or delete persisted transfers before deferred first catch-up', async () => {
    const catchUp = deferred<FeedPage>();
    const getFeed = vi.fn(() => catchUp.promise);
    const managerStart = vi.spyOn(FileManager.prototype, 'start');
    const localSha256 = await sha256('local attachment');
    const content = {
      seq: 1,
      version_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sha256: localSha256,
      size: new TextEncoder().encode('local attachment').length,
    };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      getFeed,
      startUpload: vi.fn(async () => ({
        status: 'committed' as const,
        upload_id: null,
        piece_bytes: 4_194_304,
        missing: [],
        result: {
          node: { ...fileNodeView(), content },
          version_id: content.version_id,
          replaced: null,
        },
      })),
    });
    await putFile(fixture.durableStore, fixture.vault);
    const transfer = {
      nodeId: FILE_ID,
      uploadId: null,
      sha256: localSha256,
      size: new TextEncoder().encode('local attachment').length,
      baseVersionId: null,
      queuedAt: 1,
    };
    await fixture.durableStore.putTransfer(transfer);

    const starting = fixture.start(binding(fixture.server));
    await waitFor(() => getFeed.mock.calls.length === 1, 'first feed catch-up did not defer');

    try {
      expect(managerStart).not.toHaveBeenCalled();
      expect(await fixture.durableStore.transfers()).toEqual([transfer]);
      expect(fixture.api.startUpload).not.toHaveBeenCalled();
    } finally {
      catchUp.resolve({ events: [], last_seq: 0, reset: false });
      await starting;
    }
    expect(managerStart).toHaveBeenCalledOnce();
  });

  it('modify on a tracked file reaches the file manager', async () => {
    const localChanged = vi.spyOn(FileManager.prototype, 'localChanged').mockResolvedValue();
    vi.spyOn(FileManager.prototype, 'start').mockResolvedValue();
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
    });
    await putFile(fixture.durableStore, fixture.vault);
    await fixture.start(binding(fixture.server));

    fixture.vault.emit({ type: 'modify', path: 'scan.pdf', kind: 'file' });
    await waitFor(() => localChanged.mock.calls.length === 1, 'tracked file change was not checked');

    expect(localChanged).toHaveBeenCalledExactlyOnceWith(FILE_ID);
  });

  it("a create on a not-downloaded file's path is checked, not uploaded blindly", async () => {
    const localChanged = vi.spyOn(FileManager.prototype, 'localChanged').mockResolvedValue();
    const created = vi.spyOn(FileManager.prototype, 'fileCreatedLocally').mockResolvedValue();
    vi.spyOn(FileManager.prototype, 'start').mockResolvedValue();
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
    });
    await putFile(fixture.durableStore, fixture.vault);
    await fixture.start(binding(fixture.server));

    fixture.vault.emit({ type: 'create', path: 'scan.pdf', kind: 'file' });
    await waitFor(() => localChanged.mock.calls.length === 1, 'occupied file create was not checked');

    expect(localChanged).toHaveBeenCalledExactlyOnceWith(FILE_ID);
    expect(created).not.toHaveBeenCalled();
  });

  it('first start after 2B records the reconciliation summary once', async () => {
    const adopt = vi.spyOn(TreeSync.prototype, 'adoptUntrackedFiles')
      .mockResolvedValue({ created: 3, linked: 120, copies: 1 });
    vi.spyOn(FileManager.prototype, 'start').mockResolvedValue();
    const fixture = await makeFixture();

    await fixture.start(binding(fixture.server));

    expect(fixture.engine.getStatus().filesSummary)
      .toBe('120 attachments matched, 3 queued, 1 kept beside');
    expect(await fixture.durableStore.filesReconciledAt()).not.toBeNull();

    await fixture.start(binding(fixture.server));

    expect(adopt).toHaveBeenCalledTimes(2);
    expect(fixture.engine.getStatus().filesSummary).toBeNull();
  });

  it('storage limits come from the server', async () => {
    const fixture = await makeFixture({
      storage: vi.fn(async () => ({
        used_bytes: 2_255_000_000,
        quota_bytes: 10_737_418_240,
        max_file_bytes: 67_108_864,
        piece_bytes: 2_097_152,
        mobile_download_bytes: 8_388_608,
      })),
    });

    await fixture.start(binding(fixture.server));

    expect(fixture.api.storage).toHaveBeenCalled();
    expect(fixture.engine.getStatus().files).toMatchObject({
      maxFileBytes: 67_108_864,
      storage: { usedBytes: 2_255_000_000, quotaBytes: 10_737_418_240 },
    });
  });

  it('retries storage failures with backoff and on reconnect or resume while keeping the error in status', async () => {
    const clock = new FakeClock();
    const storage = vi.fn()
      .mockRejectedValueOnce(new Error('transient storage failure'))
      .mockResolvedValue({
        used_bytes: 2_255_000_000,
        quota_bytes: 10_737_418_240,
        max_file_bytes: 67_108_864,
        piece_bytes: 2_097_152,
        mobile_download_bytes: 8_388_608,
      });
    const fixture = await makeFixture({ storage, clock });

    await fixture.start(binding(fixture.server));

    expect(storage).toHaveBeenCalledOnce();
    expect(fixture.engine.getStatus()).toMatchObject({
      lastError: expect.stringContaining('transient storage failure'),
      files: { maxFileBytes: 268_435_456, storage: null },
    });
    clock.advance(999);
    expect(storage).toHaveBeenCalledOnce();
    clock.advance(1);
    await waitFor(() => storage.mock.calls.length === 2, 'storage backoff did not retry');
    await waitFor(() => fixture.engine.getStatus().files.storage !== null, 'retried storage was not applied');
    expect(fixture.engine.getStatus()).toMatchObject({
      files: {
        maxFileBytes: 67_108_864,
        storage: { usedBytes: 2_255_000_000, quotaBytes: 10_737_418_240 },
      },
    });
    expect(fixture.engine.getStatus().lastError).toBeUndefined();

    storage.mockRejectedValueOnce(new Error('reconnect storage failure'));
    fixture.feedSockets[0]!.readyState = 1;
    fixture.feedSockets[0]!.onopen?.();
    await waitFor(() => storage.mock.calls.length === 3, 'reconnect did not refresh storage');
    await waitFor(() => fixture.engine.getStatus().lastError !== undefined, 'reconnect failure was not exposed');
    expect(fixture.engine.getStatus().lastError).toContain('reconnect storage failure');

    await fixture.engine.onResume();
    await waitFor(() => storage.mock.calls.length === 4, 'resume did not refresh storage');
    await waitFor(() => fixture.engine.getStatus().lastError === undefined, 'resume did not clear storage failure');
  });

  it('clamps a mobile threshold override to a reduced server file limit', async () => {
    Platform.isMobile = true;
    let threshold: number | null = null;
    vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager) {
      threshold = (this as unknown as { deps: { downloadThreshold(): number } }).deps.downloadThreshold();
      return Promise.resolve();
    });
    try {
      const fixture = await makeFixture({
        mobileDownloadMb: () => 128,
        storage: vi.fn(async () => ({
          used_bytes: 0,
          quota_bytes: 10_737_418_240,
          max_file_bytes: 67_108_864,
          piece_bytes: 4_194_304,
          mobile_download_bytes: 20_971_520,
        })),
      });

      await fixture.start(binding(fixture.server));

      expect(threshold).toBe(67_108_864);
    } finally {
      Platform.isMobile = false;
    }
  });

  it('an injected isMobile overrides Platform.isMobile', async () => {
    Platform.isMobile = true;
    let isMobile: boolean | null = null;
    vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager) {
      isMobile = (this as unknown as { deps: { isMobile: boolean } }).deps.isMobile;
      return Promise.resolve();
    });
    try {
      const fixture = await makeFixture({ isMobile: false });

      await fixture.start(binding(fixture.server));

      expect(isMobile).toBe(false);
    } finally {
      Platform.isMobile = false;
    }
  });

  it('signals node path changes after remote rename and delete', async () => {
    const events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      getFeed: async (_vaultId, after) => ({
        events: events.filter((event) => event.seq > after),
        last_seq: events.at(-1)?.seq ?? after,
        reset: false,
      }),
    });
    await fixture.start(binding(fixture.server));
    const changed = vi.fn();
    fixture.engine.subscribeNodes(changed);

    events.push({
      seq: 1,
      kind: 'node.upsert',
      node_id: FILE_ID,
      node: { ...fileNodeView(), name: 'renamed.pdf', revision: 2 },
    });
    fixture.feedSockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'seq', root_id: VAULT_ID, seq: 1 }) });
    await waitForAsync(
      async () => (await fixture.durableStore.nodes()).some((node) => node.path === 'renamed.pdf'),
      'remote file rename was not applied',
    );
    expect(changed).toHaveBeenCalledTimes(1);

    events.push({ seq: 2, kind: 'node.removed', node_id: FILE_ID, node: null });
    fixture.feedSockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'seq', root_id: VAULT_ID, seq: 2 }) });
    await waitForAsync(
      async () => !(await fixture.durableStore.nodes()).some((node) => node.id === FILE_ID),
      'remote file delete was not applied',
    );
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('recreates restored note content after a remote delete on the shared document socket', async () => {
    const events: FeedPage['events'] = [];
    const restoredNode = { ...nodeView(), text_sha256: await sha256('hello') };
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [restoredNode] }),
      getFeed: async (_rootId, after) => ({
        events: events.filter((event) => event.seq > after),
        last_seq: events.at(-1)?.seq ?? after,
        reset: false,
      }),
    });
    await fixture.start(binding(fixture.server));
    const document = await fixture.engine.attach(NOTE_ID, 'live');
    expect(document.getText('content').toString()).toBe('hello');

    events.push({ seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null });
    fixture.feedSockets[0]!.message({ type: 'seq', root_id: VAULT_ID, seq: 1 });
    await waitForAsync(async () => await fixture.vault.stat('Note.md') === null
      && fixture.engine.ydoc(NOTE_ID) === null, 'remote delete did not settle');
    // Editors release after the removal hook has already erased the node index.
    fixture.engine.detach(NOTE_ID);

    events.push({ seq: 2, kind: 'node.upsert', node_id: NOTE_ID,
      node: { ...restoredNode, revision: 2 } });
    fixture.feedSockets[0]!.message({ type: 'seq', root_id: VAULT_ID, seq: 2 });
    await waitForAsync(async () => await fixture.vault.stat('Note.md') !== null,
      'restored note entry did not settle');
    await waitForAsync(async () => (await fixture.store.pendingHooks()).length === 0,
      'restored note content hook did not settle');
    expect(fixture.server.liveText(NOTE_ID) ?? fixture.server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await persistedText(fixture.store, NOTE_ID)).toBe('hello');
    expect(await fixture.vault.readText('Note.md')).toBe('hello');
  });

  it.each([false, true])('retries a pending same-stat edit found by the cold disk inventory (queued rename: %s)', async (renamed) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const content = { seq: 1, version_id: THUMBNAIL_VERSION, sha256: await sha256('old'), size: 3 };
    const startUpload = vi.fn<SyncEngineApi['startUpload']>(async () => { throw new SyncApiError('network', 'offline'); });
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 1, nodes: [nodeView(), { ...fileNodeView(), content }] }),
      applyOps: async () => { throw new SyncApiError('network', 'offline'); },
      startUpload,
    });
    await fixture.vault.writeBinary('scan.pdf', new TextEncoder().encode('new'));
    const stat = (await fixture.vault.stat('scan.pdf'))!;
    await fixture.store.mutate({ putNodes: [{
      id: FILE_ID, parentId: null, name: 'scan.pdf', kind: 'file', revision: 1,
      path: 'scan.pdf', syncedSha256: content.sha256, contentVersionId: content.version_id,
      contentSeq: content.seq, contentSize: content.size, ...stat,
    }], enqueueOps: renamed ? [{ type: 'rename', node_id: FILE_ID, op_id: 'b'.repeat(32),
      name: 'scan.pdf', originPath: 'old.pdf', expected_revision: 1 }] : [] });
    await fixture.store.putFileState({ nodeId: FILE_ID, versionId: content.version_id, sha256: content.sha256,
      ...stat, status: 'synced', pinned: false });
    await fixture.start(binding(fixture.server));
    await runtimeOf(fixture.engine).attachmentsReady();
    if (renamed) {
      fixture.api.applyOps = async (_rootId, ops) => ({ results: ops.map((op) => ({
        op_id: op.op_id, status: 'ok', node: { ...fileNodeView(), content, revision: 2 },
      })) });
      await (runtimeOf(fixture.engine) as unknown as { tree: TreeSync }).tree.flush();
      expect(await fixture.store.queued()).toEqual([]);
    }
    expect(fixture.engine.badgeFor('scan.pdf')).toEqual({ badge: 'not-uploaded', detail: 'Not uploaded' });
    expect(startUpload.mock.calls[0]?.[1].sha256).toBe(await sha256('new'));
  });

  it('moves a waiting-for-storage badge with a real attachment rename', async () => {
    const fixture = await makeFixture({
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      applyOps: async () => {
        throw new SyncApiError('network', 'offline');
      },
      startUpload: vi.fn(async () => {
        throw new SyncApiError('quota_exceeded', 'full', {
          usedBytes: 100,
          quotaBytes: 100,
          owner: 'you',
        });
      }),
    });
    await putFile(fixture.durableStore, fixture.vault);
    await fixture.start(binding(fixture.server));
    await waitFor(
      () => fixture.engine.badgeFor('scan.pdf')?.badge === 'waiting-for-storage',
      'attachment was not quota blocked',
    );
    expect(fixture.engine.getStatus().files.quotaBlocked).toEqual({
      nodeId: FILE_ID,
      path: 'scan.pdf',
      owner: 'you',
    });

    await fixture.vault.rename('scan.pdf', 'renamed.pdf');
    fixture.vault.emit({ type: 'rename', oldPath: 'scan.pdf', path: 'renamed.pdf', kind: 'file' });

    await waitForAsync(
      async () => (await fixture.durableStore.nodes()).some((node) =>
        node.id === FILE_ID && node.path === 'renamed.pdf'),
      'local attachment rename was not applied',
    );
    await waitFor(
      () => fixture.engine.badgeFor('renamed.pdf')?.badge === 'waiting-for-storage',
      'quota badge did not follow the attachment rename',
    );
    expect(fixture.engine.badgeFor('scan.pdf')).toBeNull();
    expect((await runtimeOf(fixture.engine).uploadSnapshot()).entries).toMatchObject([
      { nodeId: FILE_ID, path: 'renamed.pdf', state: 'quota' },
    ]);
  });

  it('refreshes storage after an attachment commit', async () => {
    const storage = vi.fn(async () => ({
      used_bytes: 0,
      quota_bytes: 10_737_418_240,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    }));
    const content = {
      seq: 1,
      version_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sha256: await sha256('local attachment'),
      size: new TextEncoder().encode('local attachment').length,
    };
    const fixture = await makeFixture({
      storage,
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      startUpload: vi.fn(async () => ({
        status: 'committed' as const,
        upload_id: null,
        piece_bytes: 4_194_304,
        missing: [],
        result: {
          node: { ...fileNodeView(), content },
          version_id: content.version_id,
          replaced: null,
        },
      })),
    });
    await putFile(fixture.durableStore, fixture.vault);

    await fixture.start(binding(fixture.server));
    await waitFor(() => storage.mock.calls.length >= 2, 'storage was not refreshed after commit');
    await waitForAsync(async () => (await fixture.store.fileStates()).some((state) => state.status === 'synced'),
      'committed attachment was not acknowledged');
    // Announce and send can both replay a committed start; their refreshes may coalesce.
    expect(storage.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(storage.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('an explicit resume refreshes storage and resumes a quota-refused attachment', async () => {
    let usedBytes = 100;
    const staleStorage = deferred<Awaited<ReturnType<SyncEngineApi['storage']>>>();
    const storageInfo = (used: number): Awaited<ReturnType<SyncEngineApi['storage']>> => ({
      used_bytes: used,
      quota_bytes: 100,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    });
    const storage = vi.fn(() => storage.mock.calls.length === 2
      ? staleStorage.promise
      : Promise.resolve(storageInfo(usedBytes)));
    const content = {
      seq: 1,
      version_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sha256: await sha256('local attachment'),
      size: new TextEncoder().encode('local attachment').length,
    };
    const startUpload = vi.fn(async () => {
      if (usedBytes === 100) {
        throw new SyncApiError('quota_exceeded', 'full', {
          usedBytes: 100,
          quotaBytes: 100,
          owner: 'you',
        });
      }
      return {
        status: 'committed' as const,
        upload_id: null,
        piece_bytes: 4_194_304,
        missing: [],
        result: {
          node: { ...fileNodeView(), content },
          version_id: content.version_id,
          replaced: null,
        },
      };
    });
    const fixture = await makeFixture({
      storage,
      startUpload,
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
    });
    await putFile(fixture.durableStore, fixture.vault);
    await fixture.start(binding(fixture.server));
    await waitFor(() => fixture.engine.getStatus().files.quotaBlocked !== null,
      'attachment was not quota blocked');
    expect(storage).toHaveBeenCalledTimes(2);

    const runtime = runtimeOf(fixture.engine);
    const refreshStorage = (runtime as unknown as {
      refreshCurrentStorage: ((force?: boolean) => Promise<void>) | null;
    }).refreshCurrentStorage;
    if (refreshStorage === null) throw new Error('storage reader was not started');
    const inFlight = refreshStorage();
    expect(storage).toHaveBeenCalledTimes(2); // Joins the refresh triggered by the refusal.
    usedBytes = 0;
    const readerRefresh = vi.spyOn((runtime as unknown as {
      storageReader: { refresh(): Promise<Awaited<ReturnType<SyncEngineApi['storage']>>> };
    }).storageReader, 'refresh');
    const resumed = fixture.engine.onResume();
    await waitFor(() => readerRefresh.mock.calls.length === 1, 'resume did not force the in-flight storage request');
    staleStorage.resolve(storageInfo(100));
    await Promise.all([inFlight, resumed]);
    await waitForAsync(async () => (await fixture.store.fileStates()).some((state) => state.status === 'synced'),
      'attachment did not resume after quota recovery');

    expect(startUpload.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(storage.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fixture.engine.getStatus().files.storage).toEqual({ usedBytes: 0, quotaBytes: 100 });
    expect(fixture.engine.getStatus().files.quotaBlocked).toBeNull();
  });

  it('live creates announce the whole admitted batch before pieces despite a delayed tree acknowledgement', async () => {
    const acknowledged = deferred<void>();
    const releaseAck = deferred<void>();
    const releasePiece = deferred<void>();
    const clock = new FakeClock();
    const announced: string[] = [];
    const fixture = await makeFixture({ clock,
      applyOps: async (_server, _vault, operations) => {
        const results = operations.map((operation) => {
          if (operation.type !== 'create') throw new Error('expected create');
          return { op_id: operation.op_id, status: 'ok' as const, node: {
            id: operation.node_id, name: operation.name!, parent_id: operation.parent_id ?? null, kind: operation.kind!,
            revision: 1, text_sha256: null, content: null, mount: null,
          } };
        });
        if (results[0]?.node.name === 'first.bin') { acknowledged.resolve(); await releaseAck.promise; }
        return { results };
      },
      startUpload: async (_vault, request) => {
        if (!announced.includes(request.node_id)) announced.push(request.node_id);
        return { status: 'open', upload_id: request.node_id, missing: [0], piece_bytes: 32 * 1024 * 1024, result: null };
      },
    });
    fixture.api.putPiece = vi.fn(async () => { await releasePiece.promise; throw new SyncApiError('network', 'held'); });
    await fixture.start(binding(fixture.server));
    await fixture.vault.writeBinary('first.bin', new Uint8Array(4));
    await fixture.vault.writeBinary('second.bin', new Uint8Array(21 * 1024 * 1024));
    fixture.vault.emit({ type: 'create', path: 'first.bin', kind: 'file' });
    fixture.vault.emit({ type: 'create', path: 'second.bin', kind: 'file' });
    try {
      await acknowledged.promise;
      await waitFor(() => announced.length === 1, 'first file was not announced');
      await waitFor(() => fixture.engine.badgeFor('first.bin')?.badge === 'not-uploaded', 'queued create was hidden');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fixture.api.putPiece).not.toHaveBeenCalled();
      releaseAck.resolve();
      await waitFor(() => vi.mocked(fixture.api.putPiece).mock.calls.length === 1, 'batch never started sending');
      expect(announced).toHaveLength(2);
      expect(await fixture.store.transfers()).toHaveLength(2);
    } finally {
      releaseAck.resolve(); releasePiece.resolve(); clock.advance(1_000);
      await fixture.engine.stop();
    }
  });

  it('wires afterAnnounce to render and upload by content while an attachment waits to send', async () => {
    const release = deferred<void>();
    const clock = new FakeClock();
    const startUpload = vi.fn<SyncEngineApi['startUpload']>(async () => ({
      status: 'open', upload_id: 'b'.repeat(32), piece_bytes: 4_194_304, missing: [0], result: null,
    }));
    const render = vi.fn(async () => ({ data: JPEG, type: 'image/jpeg' as const }));
    const fixture = await makeFixture({
      startUpload,
      getTree: async () => ({ seq: 0, nodes: [nodeView(), fileNodeView()] }),
      createThumbnailRenderer: () => ({ render }),
      clock,
    });
    await putFile(fixture.store, fixture.vault);
    fixture.api.putPiece = vi.fn(async () => { await release.promise; throw new SyncApiError('network', 'offline'); });
    try {
      await fixture.start(binding(fixture.server));
      await waitFor(() => vi.mocked(fixture.api.putPiece).mock.calls.length === 1, 'attachment did not send');
      await waitFor(() => fixture.engine.badgeFor('scan.pdf')?.badge === 'transferring', 'upload progress missing');
      expect(fixture.engine.badgeFor('scan.pdf')).toEqual({
        badge: 'transferring', detail: 'Uploading — 0%', progress: 0,
      });
      expect(await runtimeOf(fixture.engine).uploadSnapshot()).toMatchObject({
        notUploaded: 0, progressing: 1, blocked: 0, discardCount: 1,
      });
      const files = (runtimeOf(fixture.engine) as unknown as { files: { deps: FileManagerDeps } }).files;
      expect(files.deps.afterAnnounce).toBeTypeOf('function');
      await waitFor(() => {
        clock.advance(0);
        return render.mock.calls.length === 1;
      }, 'announced thumbnail did not render');
      const announcedSha256 = startUpload.mock.calls[0]![1].sha256;
      expect(render).toHaveBeenCalledExactlyOnceWith({
        path: 'scan.pdf', bytes: new TextEncoder().encode('local attachment'), extension: 'pdf',
      });
      expect(fixture.api.putContentThumbnail).toHaveBeenCalledExactlyOnceWith(
        FILE_ID, announcedSha256, JPEG, 'image/jpeg',
      );
      expect(startUpload).toHaveBeenCalledTimes(2);
      expect(startUpload.mock.calls[1]![1].intent_id).toBe(startUpload.mock.calls[0]![1].intent_id);
      expect(await fixture.store.transfers()).toMatchObject([{ nodeId: FILE_ID, uploadId: 'b'.repeat(32) }]);
    } finally {
      release.resolve();
      await fixture.engine.stop();
    }
  });

  it('coalesces attachment commits into a trailing storage refresh during an active refresh', async () => {
    const staleRefresh = deferred<Awaited<ReturnType<SyncEngineApi['storage']>>>();
    const storageInfo = (usedBytes: number) => ({
      used_bytes: usedBytes,
      quota_bytes: 10_737_418_240,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    });
    const storage = vi.fn()
      .mockResolvedValueOnce(storageInfo(0))
      .mockImplementationOnce(() => staleRefresh.promise)
      .mockResolvedValue(storageInfo(16));
    const content = {
      seq: 1,
      version_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      sha256: await sha256('local attachment'),
      size: new TextEncoder().encode('local attachment').length,
    };
    const startUpload = vi.fn(async () => ({
      status: 'committed' as const,
      upload_id: null,
      piece_bytes: 4_194_304,
      missing: [],
      result: {
        node: { ...fileNodeView(), content },
        version_id: content.version_id,
        replaced: null,
      },
    }));
    const fixture = await makeFixture({
      storage,
      startUpload,
    });
    await fixture.start(binding(fixture.server));

    fixture.feedSockets[0]!.readyState = 1;
    fixture.feedSockets[0]!.onopen?.();
    await waitFor(() => storage.mock.calls.length === 2, 'reconnect storage refresh did not start');
    const manager = (runtimeOf(fixture.engine) as unknown as { files: FileManager | null }).files;
    if (manager === null) throw new Error('file manager did not start');
    const filesApi = (manager as unknown as {
      deps: { api: Pick<SyncEngineApi, 'startUpload'> };
    }).deps.api;
    const uploadRequest = {
      intent_id: 'c'.repeat(32),
      node_id: FILE_ID,
      sha256: content.sha256,
      size: content.size,
      base_version_id: null,
    };
    await filesApi.startUpload(VAULT_ID, uploadRequest);
    await filesApi.startUpload(VAULT_ID, uploadRequest);

    staleRefresh.resolve(storageInfo(0));
    await waitFor(() => storage.mock.calls.length === 3, 'post-commit storage refresh was discarded', 250);
    await waitFor(
      () => fixture.engine.getStatus().files.storage?.usedBytes === 16,
      'trailing storage refresh was not applied',
    );

    expect(startUpload).toHaveBeenCalledTimes(2);
    expect(storage).toHaveBeenCalledTimes(3);
  });

  it('formats attachment notices with the required copy', () => {
    expect(fileNoticeText({ kind: 'replaced', path: 'Media/photo.png', deviceName: 'iPad' }, 268_435_456))
      .toBe("photo.png: your version replaced a newer one from iPad. Theirs is in the file's history.");
    expect(fileNoticeText({
      kind: 'quota', path: 'Media/photo.png', owner: 'you',
      usedBytes: 9 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3,
    }, 268_435_456)).toBe('photo.png was not uploaded: your storage is full (9 GB of 10 GB).');
    expect(fileNoticeText({ kind: 'too-large', path: 'Media/movie.mp4' }, 268_435_456))
      .toBe('movie.mp4 is over 256 MB and will not sync.');
  });

  it('applies an initial plan and makes the binding durable before reporting live', async () => {
    const fixture = await makeFixture();
    const serverNode = nodeView();
    const plan: BindingPlan = {
      identical: [{ path: 'Note.md', nodeId: NOTE_ID, kind: 'note', node: serverNode }],
      differ: [],
      localOnly: [],
      serverOnly: [],
      notSynced: [],
      attachments: 0,
      reservedLocalPaths: ['Note.md'],
    };
    const progress = vi.fn();
    const selected = binding(fixture.server);

    await fixture.engine.bind(selected, plan, progress);

    expect(await fixture.durableStore.getBinding()).toEqual(selected);
    expect(progress).toHaveBeenCalledExactlyOnceWith({ done: 1, total: 1, phase: 'notes' });
    expect(fixture.engine.getStatus().state).toBe('live');
  });

  it('runs the final initial-bind check after setup and before plan mutation or commit', async () => {
    const fixture = await makeFixture();
    const selected = binding(fixture.server);
    const plan: BindingPlan = {
      identical: [{ path: 'Note.md', nodeId: NOTE_ID, kind: 'note', node: nodeView() }],
      differ: [],
      localOnly: [],
      serverOnly: [],
      notSynced: [],
      attachments: 0,
      reservedLocalPaths: ['Note.md'],
    };
    const progress = vi.fn();
    const beforeApply = vi.fn(async () => { throw new Error('vault became non-empty'); });

    await expect(fixture.engine.bind(selected, plan, progress, beforeApply))
      .rejects.toThrow('vault became non-empty');

    expect(beforeApply).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalled();
    expect(await fixture.durableStore.getBinding()).toBeNull();
    expect(await fixture.durableStore.bindingJournal()).toEqual([]);
  });

  it('keeps a committed binding and retries after initial catch-up fails', async () => {
    let runRetry: (() => void) | undefined;
    vi.stubGlobal('window', {
      setTimeout: vi.fn((callback: () => void) => {
        runRetry = callback;
        return 1;
      }),
      clearTimeout: vi.fn(),
      setInterval: vi.fn(() => 2),
      clearInterval: vi.fn(),
    });
    const getFeed = vi.fn()
      .mockRejectedValueOnce(new Error('initial catch-up failed'))
      .mockResolvedValue({ events: [], last_seq: 0, reset: false });
    const fixture = await makeFixture({ getFeed });
    const selected = binding(fixture.server);
    const plan: BindingPlan = {
      identical: [{ path: 'Note.md', nodeId: NOTE_ID, kind: 'note', node: nodeView() }],
      differ: [],
      localOnly: [],
      serverOnly: [],
      notSynced: [],
      attachments: 0,
      reservedLocalPaths: ['Note.md'],
    };

    const result = await fixture.engine.bind(selected, plan, vi.fn());

    expect(result).toEqual({ committed: true, connected: false });
    expect(await fixture.durableStore.getBinding()).toEqual(selected);
    expect(fixture.engine.getStatus()).toMatchObject({
      state: 'error',
      lastError: 'initial catch-up failed',
    });
    await expect(fixture.engine.nodeIdForPath('Note.md')).resolves.toBe(NOTE_ID);
    expect(runRetry).toBeTypeOf('function');

    runRetry?.();
    await waitFor(() => getFeed.mock.calls.length === 2, 'feed catch-up was not retried');
    await waitFor(() => fixture.engine.getStatus().state === 'live', 'engine did not recover after retry');

    expect(fixture.engine.getStatus().lastError).toBeUndefined();
  });

  it('does not recover work when a catch-up response arrives after a second 4401 signs out', async () => {
    let runRetry: (() => void) | undefined;
    vi.stubGlobal('window', {
      setTimeout: vi.fn((callback: () => void) => {
        runRetry = callback;
        return 1;
      }),
      clearTimeout: vi.fn(),
      setInterval: vi.fn(() => 2),
      clearInterval: vi.fn(),
    });
    const response = deferred<FeedPage>();
    const getFeed = vi.fn()
      .mockRejectedValueOnce(new Error('initial catch-up failed'))
      .mockReturnValueOnce(response.promise);
    const onUnauthorized = vi.fn().mockResolvedValueOnce('renewed-feed-token');
    const fixture = await makeFixture({ getFeed, onUnauthorized });
    const selected = binding(fixture.server);
    const plan: BindingPlan = {
      identical: [{ path: 'Note.md', nodeId: NOTE_ID, kind: 'note', node: nodeView() }],
      differ: [],
      localOnly: [],
      serverOnly: [],
      notSynced: [],
      attachments: 0,
      reservedLocalPaths: ['Note.md'],
    };
    await fixture.engine.bind(selected, plan, vi.fn());

    runRetry?.();
    await waitFor(() => getFeed.mock.calls.length === 2, 'feed catch-up was not retried');
    fixture.feedSockets[0]!.serverClose(4401);
    await waitFor(() => fixture.feedSockets.length === 2, 'feed did not reconnect after token renewal');
    fixture.feedSockets[1]!.serverClose(4401);
    await waitFor(() => fixture.engine.getStatus().state === 'signed-out', 'engine did not sign out');

    response.resolve({ events: [], last_seq: 0, reset: false });
    await response.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(fixture.engine.getStatus().state).toBe('signed-out');
    await expect(fixture.engine.nodeIdForPath('Note.md')).resolves.toBeNull();
    await expect(fixture.engine.attach(NOTE_ID, 'live')).rejects.toThrow('not running');
  });

  it('engine stops cleanly on sign-out and leaves files untouched', async () => {
    const fixture = await makeFixture();
    const before = await vaultTexts(fixture.vault);
    await fixture.start(binding(fixture.server));
    await fixture.engine.attach(NOTE_ID, 'live');

    const stopping = fixture.engine.stop();
    const lookupAfterStop = fixture.engine.nodeIdForPath('Note.md');
    await expect(lookupAfterStop).resolves.toBeNull();
    await stopping;
    fixture.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });

    expect(await vaultTexts(fixture.vault)).toEqual(before);
    expect(fixture.feedSockets[0]?.closes).toEqual([{ code: 1000, reason: 'stopped' }]);
    expect(fixture.engine.getStatus().state).toBe('signed-out');
    await expect(fixture.engine.attach(NOTE_ID, 'live')).rejects.toThrow('not running');
  });

  it.each(['callback', 'startup', 'cold recovery'])('uploads a new closed note without opening it (%s)', async (source) => {
    const fixture = await makeFixture({
      applyOps: async (server, _vaultId, operations) => ({
        results: operations.map((operation) => {
          if (operation.type === 'create' && operation.kind === 'note') {
            const empty = new Y.Doc();
            server.kapi.documents.set(operation.node_id, Y.encodeStateAsUpdate(empty));
            empty.destroy();
          }
          return {
            op_id: operation.op_id,
            status: 'ok' as const,
            node: operation.type === 'delete' ? null : {
              id: operation.node_id,
              parent_id: operation.parent_id ?? null,
              name: operation.name ?? '',
              kind: operation.kind ?? 'note',
              revision: 1,
              text_sha256: null,
              content: null,
              mount: null,
            },
          };
        }),
      }),
    });
    if (source !== 'callback') {
      await fixture.vault.writeText('Closed.md', 'created while closed');
      await fixture.vault.writeText('Private/Keep.md', 'local only');
      await fixture.registry.reserveLocalPath('Private');
      if (source === 'cold recovery') {
        vi.spyOn(fixture.api, 'listRoots').mockRejectedValueOnce(new SyncApiError('network', 'offline'));
        await expect(fixture.start({ ...binding(fixture.server), role: 'editor' })).rejects.toThrow('offline');
        await fixture.engine.onResume();
      } else await fixture.start({ ...binding(fixture.server), role: 'editor' });
      await fixture.engine.rootsSettled();
      expect((await fixture.store.nodes()).map((row) => row.path).sort()).toEqual(['Closed.md', 'Note.md']);
    } else {
      await fixture.start(binding(fixture.server));
      await fixture.vault.writeText('Closed.md', 'created while closed');
      fixture.vault.emit({ type: 'create', path: 'Closed.md', kind: 'file' });
    }

    let closedId: string | undefined;
    await waitForAsync(async () => {
      closedId = (await fixture.store.nodes()).find((node) => node.path === 'Closed.md')?.id;
      return closedId !== undefined;
    }, 'closed note was not linked');
    await waitFor(() => serverDocumentText(fixture.server, closedId!) === 'created while closed',
      'closed note text was not uploaded');
    await waitFor(() => fixture.engine.ydoc(closedId!) === null, 'one-shot upload did not release');

    expect(fixture.engine.ydoc(closedId!)).toBeNull();
  });

  it('preserves a durable remote edit across rename, stop, disk change and restart', async () => {
    let treeSequence = 0;
    let remoteNode = { ...nodeView(), text_sha256: await sha256('hello') };
    const events: FeedPage['events'] = [];
    const fixture = await makeFixture({
      getTree: async () => ({ seq: treeSequence, nodes: [{ ...remoteNode }] }),
      getFeed: async (_vaultId, after) => {
        const pending = events.filter((event) => event.seq > after);
        return {
          events: pending,
          last_seq: pending.at(-1)?.seq ?? after,
          reset: false,
        };
      },
    });
    await fixture.start(binding(fixture.server));
    const firstDocument = await fixture.engine.attach(NOTE_ID, 'live');

    await fixture.server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(
      () => firstDocument.getText('content').toString() === 'hello remote',
      'remote suffix was not received by the live document',
    );
    expect(await fixture.vault.readText('Note.md')).toBe('hello');
    await waitForAsync(
      async () => (await fixture.durableStore.nodes())[0]?.diskBaseline !== undefined,
      'pre-remote disk baseline was not persisted',
    );

    remoteNode = {
      ...remoteNode,
      name: 'Renamed.md',
      revision: 2,
      text_sha256: await sha256('hello remote'),
    };
    events.push({ seq: 1, kind: 'node.upsert', node_id: NOTE_ID, node: { ...remoteNode } });
    treeSequence = 1;
    fixture.feedSockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'seq', root_id: VAULT_ID, seq: 1 }) });
    await waitForAsync(
      async () => await fixture.vault.stat('Renamed.md') !== null,
      'remote rename was not applied',
    );

    await fixture.engine.stop();
    await fixture.vault.writeText('Renamed.md', 'local hello');
    await fixture.start(binding(fixture.server));
    const reconciled = await fixture.engine.attach(NOTE_ID, 'live');

    expect(reconciled.getText('content').toString()).toBe('local hello remote');
    await waitFor(
      () => fixture.server.liveText(NOTE_ID) === 'local hello remote',
      'restart reconciliation erased the remote suffix',
    );
  });

  it.each(['preview mode', 'a source editor whose explicit bind is delayed'])(
    'never writes through processText while a note is workspace-open in %s',
    async (mode) => {
      const fixture = await makeFixture({
        openPaths: ['Note.md'],
        getFeed: async (_vaultId, after) => after === 0 ? {
          events: [{ seq: 1, kind: 'note.content', node_id: NOTE_ID, node: null }],
          last_seq: 1,
          reset: false,
        } : { events: [], last_seq: after, reset: false },
      });
      await fixture.server.replaceText(NOTE_ID, 'hello remote');
      if (mode.includes('source editor')) await fixture.vault.writeText('Note.md', 'hello local');
      const processText = vi.spyOn(fixture.vault, 'processText');

      await fixture.start(binding(fixture.server));

      expect(processText).not.toHaveBeenCalled();
      if (mode.includes('source editor')) await fixture.engine.attach(NOTE_ID, 'live');
      expect(processText).not.toHaveBeenCalled();
    },
  );

  it('drains an in-flight socket feed page before sign-out completes', async () => {
    const renameStarted = deferred<void>();
    const releaseRename = deferred<void>();
    let pageAvailable = false;
    const fixture = await makeFixture({
      getFeed: async (_vaultId, after) => pageAvailable && after === 0 ? {
        events: [{
          seq: 1,
          kind: 'node.upsert',
          node_id: NOTE_ID,
          node: { ...nodeView(), name: 'Renamed.md', revision: 2 },
        }],
        last_seq: 1,
        reset: false,
      } : { events: [], last_seq: after, reset: false },
    });
    const rename = fixture.vault.rename.bind(fixture.vault);
    vi.spyOn(fixture.vault, 'rename').mockImplementation(async (from, to) => {
      if (to === 'Renamed.md') {
        renameStarted.resolve();
        await releaseRename.promise;
      }
      await rename(from, to);
    });
    await fixture.start(binding(fixture.server));
    pageAvailable = true;
    fixture.feedSockets[0]?.onmessage?.({ data: JSON.stringify({ type: 'seq', root_id: VAULT_ID, seq: 1 }) });
    await renameStarted.promise;

    const stopping = fixture.engine.stop();
    const stateBeforeRelease = await Promise.race([
      stopping.then(() => 'stopped' as const),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20)),
    ]);
    releaseRename.resolve();
    await stopping;
    expect(stateBeforeRelease).toBe('pending');
    expect(await fixture.durableStore.cursor()).toBe(1);
    expect(await fixture.vault.stat('Renamed.md')).not.toBeNull();
    expect(fixture.engine.getStatus().state).toBe('signed-out');
  });

  it.each(['sign-out', 'plugin unload'])('%s cancels a blocked document sync and keeps the accepted update durable',
    async () => {
      const fixture = await makeFixture();
      await fixture.start(binding(fixture.server));
      const document = await fixture.engine.attach(NOTE_ID, 'live');
      const socket = fixture.docSockets[0]!;
      const before = (await fixture.durableStore.updates(NOTE_ID)).length;
      if (socket.webSocket === null) throw new Error('document socket did not connect');
      socket.webSocket.send = vi.fn();
      await fixture.vault.writeText('Note.md', 'hello durable');
      fixture.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
      await waitForAsync(
        async () => (await fixture.durableStore.updates(NOTE_ID)).length > before,
        'accepted edit was not persisted before shutdown',
      );

      await fixture.engine.stop();

      expect(await persistedText(fixture.durableStore, NOTE_ID)).toBe('hello durable');
      expect(document.getText('content').toString()).toBe('hello durable');
      expect(fixture.engine.getStatus().state).toBe('signed-out');
    });

  it('interrupts startup while a document hook is blocked on synchronization', async () => {
    let blockedSocket: HocuspocusProviderWebsocket | null = null;
    const fixture = await makeFixture({
      createDocSocket: (url) => {
        const socket = new HocuspocusProviderWebsocket({
          url,
          WebSocketPolyfill: WebSocket,
          autoConnect: false,
        });
        socket.connect = vi.fn(async () => undefined);
        blockedSocket = socket;
        return socket;
      },
    });
    await fixture.store.mutate({
      putPendingHooks: [{ kind: 'noteChangedRemotely', nodeId: NOTE_ID }],
    });

    const starting = fixture.start(binding(fixture.server));
    await waitFor(
      () => blockedSocket !== null && hasProviderFor(blockedSocket, NOTE_ID),
      'startup document synchronization did not block',
    );
    const stopping = fixture.engine.stop();

    await expect(starting).rejects.toThrow('retired');
    await stopping;
    expect(fixture.engine.getStatus().state).toBe('signed-out');
  });

  it('propagates remote page failures and does not report live', async () => {
    const applyError = new Error('remote page failed');
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const fixture = await makeFixture({
      getFeed: async (_vaultId, after) => ({ events: [], last_seq: after + 1, reset: false }),
    });
    const mutate = fixture.store.mutate.bind(fixture.store);
    vi.spyOn(fixture.store, 'mutate').mockImplementation(async (mutation) => {
      if (mutation.cursor !== undefined) throw applyError;
      await mutate(mutation);
    });

    await expect(fixture.start(binding(fixture.server))).rejects.toBe(applyError);
    expect(fixture.engine.getStatus().state).not.toBe('live');
  });

  it('onResume force-resets stale-open feed and document sockets and sends the exact queued edit', async () => {
    const fixture = await makeFixture();
    await fixture.start(binding(fixture.server));
    const document = await fixture.engine.attach(NOTE_ID, 'live');
    await waitFor(() => fixture.docSockets.length === 1, 'shared socket was not created');
    await waitFor(() => fixture.feedSockets.length === 1, 'feed socket was not created');
    const shared = fixture.docSockets[0]!;
    if (shared.webSocket === null) throw new Error('document socket did not connect');
    shared.webSocket.send = vi.fn();
    const before = (await fixture.durableStore.updates(NOTE_ID)).length;
    document.getText('content').insert(5, ' queued');
    await waitForAsync(
      async () => (await fixture.durableStore.updates(NOTE_ID)).length > before,
      'queued edit was not durable',
    );
    expect(fixture.server.liveText(NOTE_ID)).toBe('hello');
    await waitFor(() => fixture.engine.getStatus().notUploaded === 1, 'queued note status missing');
    expect(fixture.engine.badgeFor('Note.md')).toEqual({ badge: 'not-uploaded', detail: 'Not uploaded' });

    await fixture.engine.onResume();

    expect(fixture.feedSockets).toHaveLength(2);
    expect(fixture.docSockets).toHaveLength(2);
    expect(fixture.feedSockets[0]?.closes).toEqual([{ code: 1000, reason: 'resumed' }]);
    await waitFor(() => fixture.server.liveText(NOTE_ID) === 'hello queued', 'queued edit was not resumed');
    await waitFor(() => fixture.engine.badgeFor('Note.md') === null, 'acknowledged note remained pending');
    expect(fixture.engine.getStatus().notUploaded).toBe(0);
    expect(fixture.server.liveText(NOTE_ID)).toBe('hello queued');
    expect(fixture.engine.getStatus().state).toBe('live');
  });

  it('aggregates document persistence failures and pending updates into engine status, then recovers', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
    let failAppend = false;
    const fixture = await makeFixture({
      wrapStore: (durable) => new Proxy(durable, {
        get(target, property, receiver) {
          if (property === 'appendUpdate') return async (...args: Parameters<LocalStore['appendUpdate']>) => {
            if (failAppend) throw new Error('IndexedDB append failed');
            await durable.appendUpdate(...args);
          };
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    await fixture.start(binding(fixture.server));
    const document = await fixture.engine.attach(NOTE_ID, 'live');
    failAppend = true;

    document.getText('content').insert(5, ' pending');
    await waitFor(() => fixture.engine.getStatus().documentFailures.length === 1,
      'document failure was not aggregated');

    expect(fixture.engine.getStatus()).toMatchObject({
      state: 'error',
      notUploaded: 1,
      pendingDocumentUpdates: 1,
      lastError: '1 note need attention',
      documentFailures: [{
        nodeId: NOTE_ID,
        path: 'Note.md',
        kind: 'persistence',
        error: 'IndexedDB append failed',
      }],
    });
    expect(fixture.engine.badgeFor('Note.md')?.badge).toBe('needs-attention');
    failAppend = false;
    await waitFor(() => fixture.engine.getStatus().state === 'live', 'document status did not recover', 4_000);
    expect(fixture.engine.getStatus().pendingDocumentUpdates).toBe(0);
    expect(fixture.engine.getStatus().documentFailures).toEqual([]);
  });
});

class FeedSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  send(): void {}
  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 3;
  }
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  message(value: unknown): void {
    this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) });
  }
}

interface Fixture {
  server: TestServer;
  store: LocalStore;
  durableStore: LocalStore;
  reopenStore(): Promise<LocalStore>;
  vault: MemoryVault;
  engine: SyncEngine;
  registry: Registry;
  storeName: string;
  start(binding: Binding): Promise<void>;
  api: SyncEngineApi;
  feedSockets: FeedSocket[];
  docSockets: HocuspocusProviderWebsocket[];
  clock: Clock;
}

interface FixtureOptions {
  legacyFile?: boolean;
  openPaths?: string[];
  getTree?: SyncEngineApi['getTree'];
  getFeed?: SyncEngineApi['getFeed'];
  onUnauthorized?: SyncEngineApi['onUnauthorized'];
  wrapStore?: (store: LocalStore) => LocalStore;
  applyOps?: (server: TestServer, vaultId: string, operations: TreeOp[]) =>
    ReturnType<SyncEngineApi['applyOps']>;
  createDocSocket?: (url: string) => HocuspocusProviderWebsocket;
  storage?: SyncEngineApi['storage'];
  startUpload?: SyncEngineApi['startUpload'];
  getContentThumbnail?: SyncEngineApi['getContentThumbnail'];
  createThumbnailRenderer?: () => ThumbnailRenderer;
  clock?: Clock;
  mobileDownloadMb?: () => number | null;
  isMobile?: boolean;
  onAccessLost?: () => void;
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const server = await startTestServer();
  runningServers.push(server);
  const initial = new Y.Doc();
  initial.getText('content').insert(0, 'hello');
  server.kapi.documents.set(NOTE_ID, Y.encodeStateAsUpdate(initial));
  initial.destroy();
  const installId = `sync-engine-${databaseSequence++}`;
  const dbName = `akashic-records-sync:${installId}`;
  const idb = new IDBFactory();
  if (options.legacyFile) await seedLegacyStore(idb, dbName, binding(server), [{
    id: FILE_ID, parentId: null, name: 'scan.pdf', kind: 'file', revision: 1,
    path: 'scan.pdf', syncedSha256: null, mtime: 0, size: 0,
  }], 100);
  const durableStore = await openLocalStore(dbName, idb);
  const vault = new MemoryVault({ 'Note.md': 'hello' });
  await putNote(durableStore, vault);
  const store = options.wrapStore?.(durableStore) ?? durableStore;
  const registry = await openRegistry(installId, idb);
  runningRegistries.push(registry);
  const feedSockets: FeedSocket[] = [];
  const docSockets: HocuspocusProviderWebsocket[] = [];
  const clock = options.clock ?? new FakeClock();
  const api = apiFor(server);
  if (options.getTree !== undefined) api.getTree = options.getTree;
  if (options.getFeed !== undefined) api.getFeed = options.getFeed;
  if (options.onUnauthorized !== undefined) api.onUnauthorized = options.onUnauthorized;
  if (options.storage !== undefined) api.storage = options.storage;
  if (options.startUpload !== undefined) api.startUpload = options.startUpload;
  if (options.getContentThumbnail !== undefined) api.getContentThumbnail = options.getContentThumbnail;
  if (options.applyOps !== undefined) {
    api.applyOps = (vaultId, operations) => options.applyOps!(server, vaultId, operations);
  }
  api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault',
    role: (await store.getBinding())?.role ?? 'editor', ownerName: 'Alex' }] });
  const createEngine = () => new SyncEngine({
    api,
    registry,
    openStore: async (name) => {
      if (name !== dbName) throw new Error(`Unexpected root store: ${name}`);
      return store;
    },
    legacyStoreName: dbName,
    adapter: vault,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    ...(options.onAccessLost === undefined ? {} : { onAccessLost: options.onAccessLost }),
    createThumbnailRenderer: options.createThumbnailRenderer ?? (() => ({ render: async () => null })),
    ...(options.openPaths === undefined ? {} : {
      openNotes: {
        current: () => options.openPaths ?? [],
        onChange: () => () => undefined,
      },
    }),
    openFeedSocket: () => {
      const socket = new FeedSocket();
      feedSockets.push(socket);
      return socket;
    },
    createDocSocket: options.createDocSocket ?? ((url) => {
      const socket = new HocuspocusProviderWebsocket({
        url,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        minDelay: 10,
        maxDelay: 20,
        jitter: false,
        maxAttempts: 3,
      });
      docSockets.push(socket);
      return socket;
    }),
    clock,
    ...(options.mobileDownloadMb === undefined ? {} : { mobileDownloadMb: options.mobileDownloadMb }),
    ...(options.isMobile === undefined ? {} : { isMobile: options.isMobile }),
  });
  let engine = createEngine();
  runningEngines.push(engine);
  let started = false;
  let migrationAttempted = false;
  const start = async (selected: Binding): Promise<void> => {
    // Production replaces the host on a new lifecycle; a retired host cannot restart.
    if (started) {
      await engine.stop();
      engine = createEngine();
      runningEngines.push(engine);
    }
    started = true;
    await durableStore.setBinding(selected);
    if (!migrationAttempted) {
      await migrateLegacyBinding(registry, durableStore, installId, async () => undefined, vault);
      migrationAttempted = true;
    }
    const existing = (await registry.roots()).find(({ rootId }) => rootId === selected.vaultId);
    const record: RootRecord = existing === undefined ? {
      rootId: selected.vaultId,
      name: selected.vaultName,
      kind: 'folder',
      role: selected.role ?? 'owner',
      ownerName: selected.ownerName ?? '',
      storeName: dbName,
      path: '',
      state: 'active',
    } : { ...existing, name: selected.vaultName, role: selected.role ?? 'owner',
      ownerName: selected.ownerName ?? '', state: 'active' };
    // This fixture explicitly rebinds the selected vault after turn-off.
    await registry.putRoot(record, undefined, { explicit: true, since: await registry.stopVersions() });
    await engine.startAll();
  };
  return { server, store, durableStore, reopenStore: () => openLocalStore(dbName, idb),
    vault, get engine() { return engine; }, registry, storeName: dbName, start, api, feedSockets, docSockets, clock };
}

async function startRegistered(engine: SyncEngine, registry: Registry, selected: Binding): Promise<void> {
  const record = (await registry.roots()).find(({ rootId }) => rootId === selected.vaultId);
  if (record === undefined) throw new Error('Migrated root is missing from the registry');
  await registry.putRoot({ ...record, name: selected.vaultName, role: selected.role ?? 'owner',
    ownerName: selected.ownerName ?? '', state: 'active' });
  await engine.startAll();
}

function apiFor(server: TestServer): SyncEngineApi {
  const treeNode = nodeView();
  const api: SyncEngineApi = {
    listVaults: async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'editor', ownerName: 'Alex'}] }),
    people: async () => ({ people: [], invitations: null }),
    capabilities: async () => capabilities(server.url),
    getTree: async () => ({ seq: 0, nodes: [{ ...treeNode, text_sha256: await sha256('hello') }] }),
    applyOps: async (_vaultId: string, operations: TreeOp[]) => ({
      results: operations.map((operation) => ({ op_id: operation.op_id, status: 'ok' as const, node: treeNode })),
    }),
    getAccessToken: async () => 'feed-access-token',
    onUnauthorized: async () => null,
    getFeed: async (_vaultId: string, after: number): Promise<FeedPage> => ({
      events: [], last_seq: after, reset: false,
    }),
    issuePasses: async (nodeIds) => {
      const now = Math.floor(Date.now() / 1_000);
      return {
        passes: nodeIds.map((nodeId) => ({
          node_id: nodeId,
          pass: server.keys.mintPass({
            sub: USER_ID,
            sid: SESSION_ID,
            doc: nodeId,
            mode: 'edit',
            iat: now,
            exp: now + 300,
          }),
          mode: 'edit' as const,
          expires_in: 300,
        })),
      };
    },
    storage: vi.fn(async () => ({
      used_bytes: 0,
      quota_bytes: 10_737_418_240,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    })),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }),
    putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }),
    cancelUpload: vi.fn(async () => undefined),
    cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async () => new Uint8Array()),
    putContentThumbnail: vi.fn(async () => undefined),
    getContentThumbnail: vi.fn(async () => null),
    putVersionThumbnail: vi.fn(async () => undefined),
    getVersionThumbnail: vi.fn(async () => null),
  };
  api.listRoots = async () => (await api.listVaults({ includeShared: true })).vaults
    .map((vault) => ({ ...vault, kind: 'folder' as const, parent: null, leadRootId: null }));
  return api;
}

function runtimeOf(engine: SyncEngine) {
  const runtime = engine.runtime(VAULT_ID);
  if (runtime === null) throw new Error('migrated root is not running');
  return runtime;
}

async function putNote(store: LocalStore, vault: MemoryVault): Promise<void> {
  const stats = await vault.stat('Note.md');
  if (stats === null) throw new Error('missing test note');
  const note: LocalNode = {
    id: NOTE_ID,
    parentId: null,
    name: 'Note.md',
    kind: 'note',
    revision: 1,
    path: 'Note.md',
    syncedSha256: await sha256('hello'),
    mtime: stats.mtime,
    size: stats.size,
  };
  await store.mutate({ putNodes: [note] });
}

async function putFile(store: LocalStore, vault: MemoryVault): Promise<void> {
  await vault.writeBinary('scan.pdf', new TextEncoder().encode('local attachment'));
  const stats = await vault.stat('scan.pdf');
  if (stats === null) throw new Error('missing test file');
  await store.mutate({ putNodes: [{
    id: FILE_ID,
    parentId: null,
    name: 'scan.pdf',
    kind: 'file',
    revision: 1,
    path: 'scan.pdf',
    syncedSha256: null,
    contentVersionId: null,
    mtime: stats.mtime,
    size: stats.size,
  }] });
}

function nodeView(): NodeView {
  return {
    id: NOTE_ID,
    parent_id: null,
    name: 'Note.md',
    kind: 'note',
    revision: 1,
    text_sha256: null,
    content: null,
    mount: null,
  };
}

function fileNodeView(): NodeView {
  return {
    id: FILE_ID,
    parent_id: null,
    name: 'scan.pdf',
    kind: 'file',
    revision: 1,
    text_sha256: null,
    content: null,
    mount: null,
  };
}

function binding(server: TestServer): Binding {
  const service = new URL(server.url);
  service.protocol = service.protocol === 'wss:' ? 'https:' : 'http:';
  return {
    serviceUrl: service.toString(),
    vaultId: VAULT_ID,
    vaultName: 'Test vault',
    userId: USER_ID,
    boundAt: Date.now(),
  };
}

function capabilities(syncUrl: string): CapabilitiesV2 {
  return {
    service: { name: 'knowledge-api', instance: 'test', version: 'test' },
    api: { version: 2, revision: 0, supported_versions: [2] },
    capabilities: [],
    auth: {
      user: { id: USER_ID, email: null, display_name: 'User', role: 'owner' },
      device_session_id: SESSION_ID,
      device_name: 'Laptop',
    },
    sync: { url: syncUrl },
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function vaultTexts(vault: MemoryVault): Promise<Record<string, string>> {
  const texts: Record<string, string> = {};
  for (const entry of await vault.list()) {
    if (entry.kind === 'file') texts[entry.path] = await vault.readText(entry.path);
  }
  return texts;
}

function serverDocumentText(server: TestServer, nodeId: string): string | null {
  const update = server.kapi.documents.get(nodeId);
  if (update === undefined) return null;
  const document = new Y.Doc();
  Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

async function persistedText(store: LocalStore, nodeId: string): Promise<string> {
  const document = new Y.Doc();
  for (const update of await store.updates(nodeId)) Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}


/** Provider addresses carry a per-session suffix; match a note by the provider's document name. */
function hasProviderFor(socket: HocuspocusProviderWebsocket, nodeId: string): boolean {
  return [...socket.configuration.providerMap.values()].some((provider) => provider.configuration.name === nodeId);
}

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForAsync(check: () => Promise<boolean>, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function advanceDeleteWindow(fixture: Pick<Fixture, 'clock'>): void {
  if (!(fixture.clock instanceof FakeClock)) throw new Error('Delete-window test requires a manual clock');
  fixture.clock.advance(250);
}

async function routingSettled(engine: SyncEngine): Promise<void> {
  const routing = engine as unknown as { changeTail: Promise<void>; arrivals: Map<unknown, number> };
  await routing.changeTail;
  await waitFor(() => routing.arrivals.size === 0, 'routing did not settle');
  await (runtimeOf(engine) as unknown as { changeTail: Promise<void> }).changeTail;
}

it('a real downgrade restores the current text without copying the known stale file (Y3)', async () => {
  const f = await makeFixture({ openPaths: ['Note.md'] });
  await f.start({ ...binding(f.server), role: 'editor', ownerName: 'Alex' });
  await f.engine.attach(NOTE_ID, 'live');
  await f.engine.ingestDisk(NOTE_ID, 'hello typed');
  await f.engine.ingestDisk(NOTE_ID, 'hello typed');
  await waitFor(() => f.server.liveText(NOTE_ID) === 'hello typed', 'typing did not reach server');
  expect((await f.store.nodes())[0]!.fileBehind).toBeDefined();
  f.api.listVaults = async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault', role: 'viewer', ownerName: 'Alex' }] });
  await f.engine.accessMonitor!.check('kick');
  await f.engine.accessSettled;
  expect((await f.vault.list()).map((entry) => entry.path)).toEqual(['Note.md']);
  expect(await f.vault.readText('Note.md')).toBe('hello typed');
});
