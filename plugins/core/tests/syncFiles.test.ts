import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncApiError } from '../src/sync/api';
import { ByteBudget } from '../src/sync/byteBudget';
import { ThumbnailService } from '../src/sync/thumbnails';
import { TransferLane } from '../src/sync/transferLane';
import type { CommitResponse, FileContent, StartUploadRequest, StartUploadResponse, StorageInfo } from '../src/sync/contract';
import { FileManager, resolvePlaceholdersBeforeUnbind, type FileManagerStartState, type FileNotice, type FilesApi } from '../src/sync/files';
import { sha256Bytes } from '../src/sync/hash';
import * as hashing from '../src/sync/hash';
import type { DownloadMode } from '../src/sync/registry';
import { openLocalStore, type FileState, type LocalNode, type LocalStore } from '../src/sync/store';
import { TreeSync } from '../src/sync/tree';
import { collectUploads } from '../src/sync/uploadStatus';
import { RoleGate } from '../src/sync/roleGate';
import { deferred, FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const FILE = '1'.repeat(32);
const OTHER = '2'.repeat(32);
const VAULT = '3'.repeat(32);
const VERSION = '4'.repeat(32);
const bytes = (text: string) => new TextEncoder().encode(text);
const managers: FileManager[] = [];
const stores: LocalStore[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

class FakeFilesApi implements FilesApi {
  info: StorageInfo = {
    used_bytes: 0, quota_bytes: 1_000_000_000, max_file_bytes: 268_435_456,
    piece_bytes: 4, mobile_download_bytes: 20_971_520,
  };
  readonly uploads = new Map<string, { request: StartUploadRequest; pieces: Map<number, Uint8Array> }>();
  readonly contents = new Map<string, Uint8Array>();
  readonly committed: Array<{ request: StartUploadRequest; data: Uint8Array; result: CommitResponse }> = [];
  replaced: CommitResponse['replaced'] = null;
  private sequence = 100;
  contentSequence = 0;
  readonly receipts = new Map<string, CommitResponse>();
  readonly cancelledIntents = new Set<string>();

  storage = vi.fn(async () => ({ ...this.info }));
  startUpload = vi.fn(async (_vault: string, request: StartUploadRequest): Promise<StartUploadResponse> => {
    if (this.cancelledIntents.has(request.intent_id)) throw new SyncApiError('upload_mismatch', 'cancelled');
    const original = this.committed.find((item) => item.request.intent_id === request.intent_id)?.request ??
      [...this.uploads.values()].find((item) => item.request.intent_id === request.intent_id)?.request;
    if (original && (original.node_id !== request.node_id || original.sha256 !== request.sha256 ||
        original.size !== request.size || original.base_version_id !== request.base_version_id)) {
      throw new SyncApiError('upload_mismatch', 'immutable intent');
    }
    const committed = this.committed.find((entry) => request.intent_id !== undefined &&
      entry.request.intent_id === request.intent_id);
    if (committed) return { status: 'committed', upload_id: null, piece_bytes: this.info.piece_bytes, missing: [], result: committed.result };
    let entry = [...this.uploads].find(([, upload]) =>
      request.intent_id !== undefined && upload.request.intent_id === request.intent_id);
    if (!entry) {
      if (this.uploads.size >= 8) throw new SyncApiError('conflict', 'full');
      const id = (++this.sequence).toString(16).padStart(32, '0');
      const upload = { request: { ...request }, pieces: new Map<number, Uint8Array>() };
      this.uploads.set(id, upload);
      entry = [id, upload];
      // Owner-held bytes create a NEW version for a new intent, just like the service.
      const held = this.committed.find((item) => item.request.sha256 === request.sha256);
      if (held) {
        for (let offset = 0; offset < held.data.length; offset += this.info.piece_bytes) {
          upload.pieces.set(offset / this.info.piece_bytes, held.data.slice(offset, offset + this.info.piece_bytes));
        }
        const result = await this.commitUpload(id);
        return { status: 'committed', upload_id: null, piece_bytes: this.info.piece_bytes, missing: [], result };
      }
    }
    const [id, upload] = entry;
    return {
      status: 'open' as const, upload_id: id, piece_bytes: this.info.piece_bytes,
      missing: Array.from({ length: Math.ceil(request.size / this.info.piece_bytes) }, (_, i) => i)
        .filter((i) => !upload.pieces.has(i)), result: null,
    };
  });
  putPiece = vi.fn(async (uploadId: string, index: number, data: Uint8Array, hash: string) => {
    expect(await sha256Bytes(data)).toBe(hash);
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new SyncApiError('not_found', 'expired');
    upload.pieces.set(index, data.slice());
    return { missing: [] };
  });
  commitUpload = vi.fn(async (uploadId: string) => {
    const receipt = this.receipts.get(uploadId);
    if (receipt) return receipt;
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new SyncApiError('not_found', 'expired');
    const data = new Uint8Array(upload.request.size);
    for (const [index, piece] of upload.pieces) data.set(piece, index * this.info.piece_bytes);
    expect(await sha256Bytes(data)).toBe(upload.request.sha256);
    const version = (++this.sequence).toString(16).padStart(32, '0');
    const result: CommitResponse = {
      node: {
        id: upload.request.node_id, parent_id: null, name: 'asset.bin', kind: 'file', revision: 1,
        text_sha256: null,
        content: { version_id: version, sha256: upload.request.sha256, size: data.length, seq: ++this.contentSequence },
        mount: null,
      },
      version_id: version, replaced: this.replaced,
    };
    this.committed.push({ request: upload.request, data, result });
    this.contents.set(version, data);
    this.uploads.delete(uploadId);
    this.receipts.set(uploadId, result);
    return result;
  });
  cancelUpload = vi.fn(async (uploadId: string) => { this.uploads.delete(uploadId); });
  cancelUploadIntent = vi.fn(async (intentId: string) => {
    if (this.committed.some((item) => item.request.intent_id === intentId)) return;
    this.cancelledIntents.add(intentId);
    for (const [id, upload] of this.uploads) if (upload.request.intent_id === intentId) this.uploads.delete(id);
  });
  downloadRange = vi.fn(async (_node: string, version: string, start: number, end: number) => {
    const content = this.contents.get(version);
    if (!content) throw new SyncApiError('not_found', 'missing');
    return content.slice(start, end + 1);
  });
}

async function fixture(options: { local?: string; remote?: string; mobile?: boolean; threshold?: number; max?: number;
  legacy?: boolean; mode?: DownloadMode; transferLane?: TransferLane } = {}) {
  const idb = new IDBFactory();
  if (options.legacy) {
    const legacy = {
      nodeId: FILE, versionId: VERSION, sha256: await sha256Bytes(bytes(options.remote!)),
      size: bytes(options.remote!).length, mtime: 0, pinned: false, status: 'not-downloaded',
    };
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open('files', 6);
      request.onupgradeneeded = () => request.result.createObjectStore('fileStates', { keyPath: 'nodeId' }).put(legacy);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();
  }
  const store = await openLocalStore('files', idb);
  stores.push(store);
  const vault = new MemoryVault(options.local === undefined ? {} : { 'asset.bin': options.local });
  const api = new FakeFilesApi();
  const clock = new FakeClock();
  const nodes = new Map<string, LocalNode>([[FILE, {
    id: FILE, parentId: null, name: 'asset.bin', kind: 'file', revision: 1, path: 'asset.bin',
    syncedSha256: null, contentVersionId: null, mtime: 0, size: 0,
  }]]);
  const notices: FileNotice[] = [];
  const splitOccupied = vi.fn(async (id: string, _localOnly?: boolean): Promise<string | null> => {
    const node = nodes.get(id)!;
    const path = node.path.replace('.bin', ' (from iPad).bin');
    await vault.rename(node.path, path);
    return path;
  });
  const recordCommitted = vi.fn(async (id: string, content: FileContent) => {
    if ((nodes.get(id)?.contentSeq ?? 0) >= content.seq) return;
    const node = { ...nodes.get(id)!, syncedSha256: content.sha256,
      contentVersionId: content.version_id, contentSize: content.size, contentSeq: content.seq, incoming: null };
    await store.mutate({ putTreeNodes: [node] });
    nodes.set(id, node);
  });
  const afterCommit = vi.fn((_nodeId: string, _sha256: string, _path: string) => undefined);
  const afterAnnounce = vi.fn((_nodeId: string, _sha256: string, _path: string, _stat: { size: number; mtime: number }) => undefined);
  const prefetchThumbnail = vi.fn((_nodeId: string, _sha256: string) => undefined);
  const thumbnailSignal = vi.fn((_node: LocalNode) => undefined);
  const onStatus = vi.fn();
  const startStates: FileManagerStartState[] = [];
  let mode: DownloadMode = options.mode ?? (options.mobile ? 'notes-downloaded' : 'available-offline');
  const deps = {
    roleGate: undefined as RoleGate | undefined,
    byteBudget: new ByteBudget(),
    ...(options.transferLane === undefined ? {} : { transferLane: options.transferLane }),
    localCreatesPending: (): Promise<void> | null => null,
    api, store, adapter: vault, nodes: (): ReadonlyMap<string, LocalNode> => nodes, splitOccupied, recordCommitted, vaultId: VAULT,
    afterCommit, afterAnnounce, prefetchThumbnail, thumbnailSignal,
    isMobile: options.mobile ?? false, downloadThreshold: () => options.threshold ?? 20_971_520,
    downloadMode: async () => mode,
    maxFileBytes: () => options.max ?? 268_435_456, pieceBytes: () => api.info.piece_bytes,
    onNotice: (notice: FileNotice) => notices.push(notice), onStatus,
    onStartState: (state: FileManagerStartState) => startStates.push(state), clock,
  };
  const makeManager = () => {
    const manager = new FileManager(deps);
    Object.assign(manager, { started: true });
    managers.push(manager);
    return manager;
  };
  const remote = async (text: string, version = VERSION, id = FILE) => {
    const data = bytes(text);
    const seq = api.committed.find((item) => item.result.version_id === version)?.result.node.content?.seq ?? ++api.contentSequence;
    api.contents.set(version, data);
    nodes.set(id, { ...nodes.get(id)!, syncedSha256: await sha256Bytes(data), contentVersionId: version, contentSize: data.length,
      contentSeq: seq, incoming: null });
  };
  if (options.remote !== undefined) await remote(options.remote);
  await store.mutate({ putTreeNodes: [...nodes.values()] });
  const baseline = async (text: string, overrides: Partial<FileState> = {}) => {
    const stat = await vault.stat('asset.bin');
    await store.putFileState({
      nodeId: FILE, versionId: VERSION, sha256: await sha256Bytes(bytes(text)), size: bytes(text).length,
      mtime: stat?.mtime ?? 0, status: 'synced', pinned: false, ...overrides,
    });
  };
  const incoming = async (text = 'arriving') => {
    const value = { sha256: await sha256Bytes(bytes(text)), size: bytes(text).length,
      received: 0, deviceName: 'iPad', thumbnail: true };
    nodes.set(FILE, { ...nodes.get(FILE)!, incoming: value });
    await store.mutate({ putTreeNodes: [...nodes.values()] });
    return value;
  };
  return {
    api, vault, store, clock, nodes, notices, splitOccupied, recordCommitted, afterCommit, afterAnnounce,
    prefetchThumbnail, thumbnailSignal,
    onStatus, startStates, deps, makeManager, remote, incoming, baseline, manager: makeManager(),
    setMode: (next: DownloadMode) => { mode = next; },
  };
}

const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
  await vi.waitFor(async () => expect(await predicate()).toBe(true), { timeout: 3000, interval: 5 });
};
// Hooks acknowledge durable intent, not transfer completion. Flush scheduled work in tests.
const idle = async (manager: FileManager) => {
  await manager.settled();
};
const changed = async (manager: FileManager, nodeId: string) => {
  await manager.localChanged(nodeId);
  await idle(manager);
};
const inventory = (f: Awaited<ReturnType<typeof fixture>>, manager = f.manager) => collectUploads({
  store: f.store, adapter: f.vault, byteBudget: f.deps.byteBudget, pendingNotes: new Set(),
  files: manager.status(), changes: [], owns: () => true,
});
const networkError = () => new SyncApiError('network', 'offline');
const quotaError = () => new SyncApiError('quota_exceeded', 'full', { usedBytes: 100, quotaBytes: 100, owner: 'you' });

function holdUploadPieces(api: FakeFilesApi) {
  const first = deferred<void>();
  const second = deferred<void>();
  const putPiece = api.putPiece.getMockImplementation()!;
  api.putPiece
    .mockImplementationOnce(async (...args) => { await first.promise; return putPiece(...args); })
    .mockImplementationOnce(async (...args) => { await second.promise; return putPiece(...args); });
  return { first, second };
}

async function placeholderTree() {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
  await f.manager.start();
  const tree = new TreeSync({
    api: { getTree: vi.fn(), applyOps: vi.fn().mockRejectedValue(networkError()) }, store: f.store, adapter: f.vault,
    vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
    docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
  });
  await tree.start();
  f.deps.nodes = () => tree.trackedNodes();
  f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
  f.recordCommitted.mockImplementation((id, content) => tree.recordFileCommitted(id, content));
  let renamed = Promise.resolve();
  const off = f.vault.onChange((change) => {
    if (change.type === 'rename') renamed = tree.onLocalChange(change);
  });
  return {
    ...f, tree,
    rename: async (path: string) => {
      const oldPath = tree.trackedNodes().get(FILE)!.path;
      // A vault-originated move must bypass FileManager's wrapped adapter method.
      await MemoryVault.prototype.rename.call(f.vault, oldPath, path);
      f.vault.emit({ type: 'rename', oldPath, path, kind: 'file' });
      await renamed;
      expect(tree.trackedNodes().get(FILE)?.path).toBe(path);
    },
    close: () => { off(); tree.dispose(); },
  };
}

describe('FileManager', () => {
  async function gateFor(f: Awaited<ReturnType<typeof fixture>>, role: 'viewer' | 'editor' | 'manager' | 'owner') {
    const gate = new RoleGate({ adapter: f.vault, store: f.store, clock: f.clock, notice: () => undefined,
      tree: { trackedNodes: () => f.nodes, restore: async () => undefined } });
    await gate.initialize({ serviceUrl: 'https://example.test', vaultId: VAULT, userId: OTHER,
      vaultName: 'Shared', boundAt: 0, role });
    f.deps.roleGate = gate;
    return gate;
  }

  it('disposing a manager settles its paused jobs without resuming another scope', async () => {
    const lane = new TransferLane();
    lane.pause();
    const otherRun = vi.fn(async () => undefined);
    const other = lane.submit({
      rootId: OTHER,
      nodeId: OTHER,
      path: 'other.bin',
      direction: 'down',
      size: 1,
      priority: 'download',
      scope: {},
      run: otherRun,
    });
    const f = await fixture({ remote: 'remote', mode: 'available-offline', transferLane: lane });
    await f.manager.fileContentChanged(FILE);
    await waitFor(() => lane.transfers().some(({ nodeId }) => nodeId === FILE));

    f.manager.dispose();
    const outcome = await Promise.race([
      f.manager.settled().then(() => 'settled'),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 50)),
    ]);
    try {
      expect(outcome).toBe('settled');
      expect(lane.transfers()).toMatchObject([{ nodeId: OTHER, state: 'paused' }]);
      expect(otherRun).not.toHaveBeenCalled();
    } finally {
      lane.resume();
      await Promise.allSettled([other, f.manager.settled()]);
    }
  });

  it('opening a queued background file promotes it ahead of an upload', async () => {
    const lane = new TransferLane();
    const activeStarted = deferred<void>();
    const releaseActive = deferred<void>();
    const active = lane.submit({
      rootId: OTHER,
      nodeId: 'active',
      path: 'active.bin',
      direction: 'down',
      size: 1,
      priority: 'download',
      run: async () => {
        activeStarted.resolve();
        await releaseActive.promise;
      },
    });
    await activeStarted.promise;
    const order: string[] = [];
    const upload = lane.submit({
      rootId: OTHER,
      nodeId: 'upload',
      path: 'upload.bin',
      direction: 'up',
      size: 1,
      priority: 'upload',
      run: async () => { order.push('upload'); },
    });
    const f = await fixture({ remote: 'remote', mode: 'available-offline', transferLane: lane });
    const downloadRange = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementation(async (...args) => {
      order.push('opened');
      return downloadRange(...args);
    });
    await f.manager.fileContentChanged(FILE);
    await waitFor(() => lane.transfers().some(({ nodeId, state }) => nodeId === FILE && state === 'queued'));
    const opening = f.manager.openPlaceholder(FILE);
    await waitFor(async () => (await f.store.fileStates()).some(({ nodeId, pinned }) => nodeId === FILE && pinned));

    releaseActive.resolve();
    await Promise.all([active, upload, opening]);

    expect(order[0]).toBe('opened');
  });

  it('a thumbnail submission keeps a failed FileManager row until its own retry clears it', async () => {
    const lane = new TransferLane();
    const f = await fixture({ remote: 'remote', mode: 'available-offline', transferLane: lane });
    f.api.downloadRange.mockRejectedValueOnce(networkError());

    await f.manager.fileContentChanged(FILE);
    await f.manager.settled();

    expect(lane.transfers()).toMatchObject([{
      rootId: VAULT,
      nodeId: FILE,
      direction: 'down',
      state: 'failed',
    }]);

    await lane.submit({
      rootId: VAULT,
      nodeId: FILE,
      path: 'asset.bin',
      direction: 'down',
      size: 1,
      priority: 'thumbnail',
      run: async () => undefined,
    });
    expect(lane.transfers()).toMatchObject([{
      rootId: VAULT,
      nodeId: FILE,
      direction: 'down',
      state: 'failed',
    }]);

    f.clock.advance(1_000);
    await f.manager.settled();
    expect(lane.transfers()).toEqual([]);
  });

  it('a resumed editor transfer under an ordinary Unsynced changes folder uploads normally', async () => {
    const f = await fixture({ local: 'private' });
    await gateFor(f, 'editor');
    const path = 'Unsynced changes/private.bin';
    await f.vault.rename('asset.bin', path);
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path, name: 'private.bin' });
    await f.store.putTransfer({ nodeId: FILE, uploadId: null, intentId: OTHER,
      sha256: await sha256Bytes(bytes('private')), size: 7, baseVersionId: null, queuedAt: 0 });
    await f.manager.start();
    await changed(f.manager, FILE);
    expect(f.api.startUpload).toHaveBeenCalled();
    expect(f.api.putPiece).toHaveBeenCalled();
    expect(await f.vault.readText(path)).toBe('private');
  });

  it('viewer binding sends no thumbnails or announcements and restores changed files', async () => {
    const f = await fixture({ local: 'shared', remote: 'shared' });
    await gateFor(f, 'viewer');
    await f.baseline('shared');
    await f.vault.writeText('asset.bin', 'private');
    await changed(f.manager, FILE);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.afterAnnounce).not.toHaveBeenCalled();
    expect(f.afterCommit).not.toHaveBeenCalled();
    expect(f.vault.binary('asset.bin')).toEqual(bytes('shared'));
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });
  describe('preview-first announcements', () => {
    async function addLocal(f: Awaited<ReturnType<typeof fixture>>, id: string, path: string, text: string) {
      f.nodes.set(id, { ...f.nodes.get(FILE)!, id, path, name: path,
        contentVersionId: null, syncedSha256: null, contentSize: undefined, contentSeq: undefined });
      await f.vault.writeBinary(path, bytes(text));
    }

    it('three files dropped together are all announced before the first piece', async () => {
      const f = await fixture({ local: 'abcdefgh' });
      const third = '5'.repeat(32);
      await addLocal(f, OTHER, 'other.bin', 'second');
      await addLocal(f, third, 'third.bin', 'third');
      const gates = holdUploadPieces(f.api);
      const starting = f.manager.start();
      try {
        await waitFor(() => f.api.putPiece.mock.calls.length === 1);
        expect([...f.api.uploads.values()].map(({ request }) => request.node_id)).toEqual([FILE, OTHER, third]);
        expect(await f.store.transfers()).toMatchObject([
          { nodeId: FILE, uploadId: expect.any(String) },
          { nodeId: OTHER, uploadId: expect.any(String) },
          { nodeId: third, uploadId: expect.any(String) },
        ]);
        expect(f.afterAnnounce.mock.calls.map(([id]) => id)).toEqual([FILE, OTHER, third]);
      } finally {
        gates.first.resolve();
        gates.second.resolve();
        await starting;
      }
      expect(f.api.committed.map(({ request }) => request.node_id)).toEqual([FILE, OTHER, third]);
      expect(f.afterAnnounce).toHaveBeenCalledTimes(3);
    });

    it('announcing is refused for a plugin-made empty placeholder', async () => {
      const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
      await f.manager.start();
      // Exercise the early queue entry itself; the sender separately deletes refused transfers.
      const entry = f.manager as unknown as {
        queueUpload(nodeId: string, disk: { data: null; sha256: string; size: number; mtime: number; path: string }): Promise<unknown>;
        mayUploadEmpty: (...args: unknown[]) => Promise<boolean>;
      };
      const guard = vi.spyOn(entry, 'mayUploadEmpty');
      await entry.queueUpload(FILE, { data: null, sha256: await sha256Bytes(bytes('')),
        ...(await f.vault.stat('asset.bin'))!, path: 'asset.bin' });
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(f.afterAnnounce).not.toHaveBeenCalled();
      expect(guard).toHaveBeenCalledOnce();
      await changed(f.manager, FILE);
      expect(await f.store.transfers()).toEqual([]);
      expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    });

    it.each(['quota', '8-upload cap', 'network'] as const)(
      'announce failure leaves the transfer for the sender (%s)', async (failure) => {
        const f = await fixture({ local: 'abcdefgh' });
        const gates = holdUploadPieces(f.api);
        const start = f.api.startUpload.getMockImplementation()!;
        await f.manager.fileCreatedLocally(FILE);
        try {
          await waitFor(() => f.api.putPiece.mock.calls.length === 1);
          f.api.startUpload.mockRejectedValueOnce(failure === 'quota' ? quotaError()
            : failure === 'network' ? networkError() : new SyncApiError('conflict', 'full'));
          await addLocal(f, OTHER, 'other.bin', 'second');
          await f.manager.fileCreatedLocally(OTHER);
          gates.first.resolve();
          await waitFor(() => f.api.putPiece.mock.calls.length === 2);
          const attempts = f.api.startUpload.mock.calls.filter(([, request]) => request.node_id === OTHER);
          expect(attempts).toHaveLength(1);
          expect(await f.store.transfers()).toContainEqual(expect.objectContaining({
            nodeId: OTHER, uploadId: null, intentId: attempts[0]![1].intent_id,
          }));
          expect(f.afterAnnounce.mock.calls.map(([id]) => id)).toEqual([FILE]);
          expect(f.manager.status().quotaBlocked).toBeNull();
        } finally {
          f.api.startUpload.mockImplementation(start);
          gates.first.resolve();
          gates.second.resolve();
          await idle(f.manager);
        }
        const attempts = f.api.startUpload.mock.calls.filter(([, request]) => request.node_id === OTHER);
        expect(attempts).toHaveLength(3); // Retried at the freed slot, then resumed by the sender.
        expect(attempts[1]![1].intent_id).toBe(attempts[0]![1].intent_id);
        expect(f.api.committed.map(({ request }) => request.node_id)).toEqual([FILE, OTHER]);
      },
    );

    it('files beyond the eight open uploads are announced as slots free up', async () => {
      const f = await fixture({ local: 'first' });
      for (let i = 2; i <= 10; i++) await addLocal(f, i.toString(16).repeat(32), `${i}.bin`, `file-${i}`);
      const gates = holdUploadPieces(f.api);
      const secondFile = deferred<void>();
      const resumeSecond = deferred<void>();
      const put = f.api.putPiece.getMockImplementation()!;
      f.api.putPiece.mockImplementation(async (...args) => {
        if (f.api.uploads.get(args[0])?.request.node_id === OTHER) {
          secondFile.resolve();
          await resumeSecond.promise;
        }
        return put(...args);
      });
      const starting = f.manager.start();
      try {
        await waitFor(() => f.api.putPiece.mock.calls.length === 1);
        expect(f.api.uploads.size).toBe(8);
        expect(await f.store.transfers()).toHaveLength(10);
        expect(f.afterAnnounce).toHaveBeenCalledTimes(8);
        gates.first.resolve();
        gates.second.resolve();
        await secondFile.promise;
        expect(f.api.uploads.size).toBe(8);
        expect(f.afterAnnounce.mock.calls.map(([id]) => id)).toContain('9'.repeat(32));
      } finally {
        resumeSecond.resolve();
        gates.first.resolve();
        gates.second.resolve();
        await starting;
      }
      expect(f.api.committed).toHaveLength(10);
      expect(f.afterAnnounce).toHaveBeenCalledTimes(10);
      expect(await f.store.transfers()).toEqual([]);
    });

    it('a transient first announcement failure cannot strand eight later reservations', async () => {
      const f = await fixture({ local: 'first' });
      for (let i = 2; i <= 9; i++) await addLocal(f, i.toString(16).repeat(32), `${i}.bin`, `file-${i}`);
      f.api.startUpload.mockRejectedValueOnce(networkError());
      await f.manager.start();
      f.clock.advance(60_000);
      await idle(f.manager);
      expect(f.api.committed.map(({ request }) => request.node_id)).toEqual(
        Array.from({ length: 9 }, (_, i) => (i + 1).toString(16).repeat(32)),
      );
      expect(f.api.uploads.size).toBe(0);
      expect(await f.store.transfers()).toEqual([]);
    });

    it.each(['cancel', 'checkpoint'] as const)('recovered reservations release a later slot durably across a failed %s', async (boundary) => {
      const f = await fixture({ local: 'first' });
      for (let i = 1; i <= 9; i++) {
        const id = i.toString(16).repeat(32);
        const path = i === 1 ? 'asset.bin' : `${i}.bin`;
        if (i > 1) await addLocal(f, id, path, `file-${i}`);
        const data = await f.vault.readBinary(path);
        const request = { node_id: id, intent_id: (i + 10).toString(16).padStart(32, '0'),
          sha256: await sha256Bytes(data), size: data.length, base_version_id: null };
        const uploadId = i === 1 ? null : (await f.api.startUpload(VAULT, request)).upload_id;
        await f.store.putTransfer({ nodeId: id, uploadId, intentId: request.intent_id, sha256: request.sha256,
          size: data.length, baseVersionId: null, queuedAt: i });
      }
      const last = (await f.store.transfers()).find((entry) => entry.nodeId === '9'.repeat(32))!;
      if (boundary === 'cancel') f.api.cancelUploadIntent.mockRejectedValueOnce(networkError());
      else {
        const put = f.store.putTransfer.bind(f.store);
        vi.spyOn(f.store, 'putTransfer').mockImplementationOnce(async (transfer) => {
          if (transfer.nodeId === last.nodeId && transfer.uploadId === null) throw networkError();
          await put(transfer);
        });
      }
      await f.manager.start();
      expect((await f.store.transfers()).find((entry) => entry.nodeId === last.nodeId)).toEqual(last);
      f.manager.dispose();
      const restarted = f.makeManager();
      await restarted.start();
      expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(last.intentId);
      expect(f.api.committed.map(({ request }) => request.node_id)).toEqual(
        Array.from({ length: 9 }, (_, i) => (i + 1).toString(16).repeat(32)),
      );
      expect(f.api.committed.at(-1)?.request.intent_id).not.toBe(last.intentId);
      expect(await f.store.transfers()).toEqual([]);
    });

    it('an announced file edited before its turn is re-announced', async () => {
      const f = await fixture({ local: 'abcdefgh' });
      await addLocal(f, OTHER, 'other.bin', 'before');
      const gates = holdUploadPieces(f.api);
      const starting = f.manager.start();
      let originalIntent: string | undefined;
      try {
        await waitFor(() => f.api.putPiece.mock.calls.length === 1);
        const transfer = (await f.store.transfers()).find((item) => item.nodeId === OTHER)!;
        originalIntent = transfer.intentId;
        expect(transfer.uploadId).not.toBeNull();
      } finally {
        await f.vault.writeBinary('other.bin', bytes('after'));
        gates.first.resolve();
        gates.second.resolve();
        await starting;
      }
      expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(originalIntent);
      expect(f.api.committed.at(-1)?.data).toEqual(bytes('after'));
      expect(f.api.committed.at(-1)?.request.intent_id).not.toBe(originalIntent);
      expect(f.afterAnnounce.mock.calls.filter(([id]) => id === OTHER).map(([, sha]) => sha))
        .toEqual([await sha256Bytes(bytes('before')), await sha256Bytes(bytes('after'))]);
    });

    it('announcing keeps at most one extra file\'s bytes', async () => {
      const f = await fixture({ local: 'abcdefgh' });
      const reader = f.manager as unknown as {
        readDisk(nodeId: string, limit?: number, retainData?: boolean): Promise<{ data: Uint8Array | null } | null>;
      };
      const snapshots: Array<{ data: Uint8Array | null }> = [];
      const readDisk = reader.readDisk.bind(reader);
      vi.spyOn(reader, 'readDisk').mockImplementation(async (...args) => {
        const snapshot = await readDisk(...args);
        if (snapshot) snapshots.push(snapshot);
        return snapshot;
      });
      const read = f.vault.readBinary.bind(f.vault);
      const reads: Array<{ path: string; held: number }> = [];
      vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
        reads.push({ path, held: snapshots.filter((snapshot) => snapshot.data !== null).length });
        return read(path);
      });
      const gates = holdUploadPieces(f.api);
      const third = '5'.repeat(32);
      await f.manager.fileCreatedLocally(FILE);
      try {
        await waitFor(() => f.api.putPiece.mock.calls.length === 1);
        await addLocal(f, OTHER, 'other.bin', 'second');
        await addLocal(f, third, 'third.bin', 'third');
        await f.manager.fileCreatedLocally(OTHER);
        await f.manager.fileCreatedLocally(third);
        gates.first.resolve();
        await waitFor(() => f.api.putPiece.mock.calls.length === 2);
        expect(f.afterAnnounce.mock.calls.map(([id]) => id)).toEqual([FILE, OTHER, third]);
        expect(reads.filter(({ path }) => path !== 'asset.bin')).toEqual([
          { path: 'other.bin', held: 1 }, { path: 'third.bin', held: 1 },
        ]);
        expect(snapshots.filter((snapshot) => snapshot.data !== null)).toHaveLength(1);
      } finally {
        gates.first.resolve();
        gates.second.resolve();
        await idle(f.manager);
      }
      expect(snapshots.every((snapshot) => snapshot.data === null)).toBe(true);
    });

    it.each([false, true])('afterAnnounce runs once before the first piece and cannot block it (throws=%s)', async (throws) => {
      const f = await fixture({ local: 'abcdefgh' });
      if (throws) f.afterAnnounce.mockImplementation(() => { throw new Error('optional preview failed'); });
      await f.manager.start();
      expect(f.afterAnnounce).toHaveBeenCalledExactlyOnceWith(FILE, await sha256Bytes(bytes('abcdefgh')),
        'asset.bin', await f.vault.stat('asset.bin'));
      expect(f.afterAnnounce.mock.invocationCallOrder[0]).toBeLessThan(f.api.putPiece.mock.invocationCallOrder[0]!);
      expect(f.api.committed).toHaveLength(1);
    });

    it('afterAnnounce also runs for an immediately committed start', async () => {
      const f = await fixture({ local: 'same' });
      await f.manager.start();
      await addLocal(f, OTHER, 'other.bin', 'same');
      f.api.putPiece.mockClear();
      await changed(f.manager, OTHER);
      expect(f.afterAnnounce.mock.calls.filter(([id]) => id === OTHER)).toEqual([
        [OTHER, await sha256Bytes(bytes('same')), 'other.bin', await f.vault.stat('other.bin')],
      ]);
      expect(f.api.putPiece).not.toHaveBeenCalled();
      expect(f.api.committed).toHaveLength(2);
    });
  });

  it('N1 unbind preserves a confirmed user empty file with a failed upload', async () => {
    const f = await fixture({ local: '' });
    f.api.startUpload.mockRejectedValue(networkError());
    await f.manager.start();
    f.manager.dispose();
    await resolvePlaceholdersBeforeUnbind(f.store, f.vault, () => undefined);
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes(''));
  });

  it('N1 upload entry rejects a queued empty artifact under a new node identity', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.vault.rename('asset.bin', 'renamed.bin');
    await idle(f.manager);
    f.manager.dispose();
    const node = { ...f.nodes.get(FILE)!, id: OTHER, path: 'renamed.bin', name: 'renamed.bin',
      contentVersionId: null, syncedSha256: null, contentSize: undefined };
    f.nodes.set(OTHER, node);
    await f.store.mutate({ putTreeNodes: [node] });
    await f.store.putTransfer({ nodeId: OTHER, uploadId: null, intentId: '9'.repeat(32),
      sha256: await sha256Bytes(bytes('')), size: 0, baseVersionId: null, queuedAt: 1 });
    const manager = f.makeManager();
    await manager.start();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(await f.store.transfers()).toEqual([]);
    expect(f.vault.binary('renamed.bin')).toEqual(bytes(''));
    manager.dispose();
    await resolvePlaceholdersBeforeUnbind(f.store, f.vault, () => undefined);
    await f.store.clear();
    expect(await f.vault.stat('renamed.bin')).toBeNull();
    expect(await f.vault.stat('asset.bin')).toBeNull();
  });

  it.each([false, true])('an incoming file becomes a placeholder on desktop and mobile (mobile=%s)', async (mobile) => {
    const f = await fixture({ mobile });
    const incoming = await f.incoming();
    const create = f.vault.createEmptyFile.bind(f.vault);
    vi.spyOn(f.vault, 'createEmptyFile').mockImplementation(async (path) => {
      expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder-pending', incoming: true,
        versionId: null, sha256: incoming.sha256, size: incoming.size }]);
      return create(path);
    });
    f.vault.onChange((change) => { if (change.type === 'create') void f.manager.localChanged(FILE); });
    await f.manager.start();
    await idle(f.manager);
    await changed(f.manager, FILE); // Delayed echoes also must not upload the empty file.
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', incoming: true, placeholderPath: 'asset.bin' }]);
    expect(f.manager.status().incoming).toEqual([{ nodeId: FILE, path: 'asset.bin', ...incoming }]);
    expect(f.manager.status().placeholders).toEqual([]);
    expect(f.prefetchThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, incoming.sha256);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it.each([
    { title: 'desktop downloads over its incoming placeholder at commit', mobile: false, text: 'arriving', kept: false },
    { title: 'mobile keeps a large incoming file as a placeholder at commit', mobile: true, text: 'arriving', kept: true },
    { title: 'mobile keeps a small incoming file as a placeholder at commit', mobile: true, text: 'four', kept: true },
    { title: 'mobile downloads an empty incoming file at commit', mobile: true, text: '', kept: false },
  ])('$title', async ({ mobile, text, kept }) => {
    const f = await fixture({ mobile, threshold: 4 });
    await f.incoming(text);
    await f.manager.start();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    await f.remote(text);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(kept ? '' : text));
    expect(await f.store.fileStates()).toMatchObject([{ status: kept ? 'placeholder' : 'synced', versionId: VERSION }]);
    expect((await f.store.fileStates())[0]?.incoming).toBeUndefined();
    expect(f.manager.status().incoming).toEqual([]);
    expect(f.manager.status().placeholders).toHaveLength(kept ? 1 : 0);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('opening an incoming file pins it and downloads it at commit', async () => {
    const f = await fixture({ mobile: true, threshold: 0 });
    await f.incoming();
    await f.manager.start();
    expect(await f.manager.openPlaceholder(FILE)).toBe('incoming');
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', incoming: true, pinned: true }]);
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    await f.remote('arriving');
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('arriving'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
  });

  it.each([false, true])('incoming placeholder removed when the upload goes away (pinned=%s)', async (pinned) => {
    const f = await fixture();
    await f.incoming();
    await f.manager.start();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    if (pinned) expect(await f.manager.openPlaceholder(FILE)).toBe('incoming');
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: null });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(await f.vault.stat('asset.bin')).toBeNull();
    expect(await f.store.fileStates()).toEqual([]);
    expect(f.manager.status().incoming).toEqual([]);
    expect(f.vault.calls.filter((call) => call.method === 'deleteFile')).toHaveLength(1);
    expect(f.vault.calls.some((call) => call.method === 'trash')).toBe(false);
    expect(f.manager.consumePlaceholderDelete('asset.bin')).toBe(true);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each([false, true])('writing into an incoming placeholder uploads a competing first version (abandoned=%s)', async (abandoned) => {
    const f = await fixture();
    await f.incoming();
    const sender = await f.api.startUpload(VAULT, { node_id: FILE, base_version_id: null,
      sha256: await sha256Bytes(bytes('sender')), size: 6, intent_id: OTHER });
    await f.manager.start();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    await f.vault.writeBinary('asset.bin', bytes('receiver'));
    if (abandoned) f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: null });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.committed[0]!.request).toMatchObject({ node_id: FILE, base_version_id: null });
    expect(f.api.committed[0]!.data).toEqual(bytes('receiver'));
    expect(f.vault.binary('asset.bin')).toEqual(bytes('receiver'));
    expect(f.splitOccupied).not.toHaveBeenCalled();
    expect((await f.store.fileStates())[0]?.incoming).toBeUndefined();
    if (!abandoned) {
      for (const [index, piece] of [bytes('send'), bytes('er')].entries()) {
        await f.api.putPiece(sender.upload_id!, index, piece, await sha256Bytes(piece));
      }
      const committed = await f.api.commitUpload(sender.upload_id!);
      await f.remote('sender', committed.version_id);
      await f.manager.fileContentChanged(FILE);
      await idle(f.manager);
      expect(f.vault.binary('asset.bin')).toEqual(bytes('sender'));
      expect(f.api.committed.map((entry) => entry.data)).toEqual([bytes('receiver'), bytes('sender')]);
    }
  });

  it('recovery never acknowledges receiver bytes against an abandoned incoming hash', async () => {
    const f = await fixture();
    await f.incoming('receiver');
    vi.spyOn(f.vault, 'createEmptyFile').mockRejectedValueOnce(new Error('interrupted create'));
    await expect(f.manager.start()).rejects.toThrow('interrupted create');
    expect(await f.store.fileStates()).toMatchObject([{
      status: 'placeholder-pending', versionId: null, incoming: true,
    }]);
    f.manager.dispose();
    await f.vault.writeBinary('asset.bin', bytes('receiver'));
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: null });
    const restarted = f.makeManager();
    await restarted.start();
    expect(f.api.committed.map((entry) => entry.data)).toEqual([bytes('receiver')]);
    await f.remote('later remote');
    await restarted.fileContentChanged(FILE);
    await idle(restarted);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('later remote'));
    expect(f.api.committed[0]?.data).toEqual(bytes('receiver'));
  });

  it('a commit during incoming cleanup keeps the open pin and downloads', async () => {
    const f = await fixture({ mobile: true, threshold: 0 });
    await f.incoming();
    await f.manager.start();
    expect(await f.manager.openPlaceholder(FILE)).toBe('incoming');
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: null });
    const stat = f.vault.stat.bind(f.vault);
    let reads = 0;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (path) => {
      const result = await stat(path);
      if (++reads === 2) {
        await f.remote('arriving');
        await f.manager.fileContentChanged(FILE);
      }
      return result;
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('arriving'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
    expect(f.vault.calls.some((call) => call.method === 'deleteFile')).toBe(false);
  });

  it.each([
    ['deleteFile', 'commit'], ['deleteTransfer', 'commit'], ['deleteFileState', 'commit'],
    ['deleteFile', 'incoming'], ['deleteTransfer', 'incoming'], ['deleteFileState', 'incoming'],
  ] as const)('a descriptor arriving during incoming cleanup %s retains the open pin (%s)', async (boundary, descriptor) => {
    const f = await fixture({ mobile: true, threshold: 4 });
    await f.incoming();
    await f.manager.start();
    expect(await f.manager.openPlaceholder(FILE)).toBe('incoming');
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', incoming: true, pinned: true }]);
    const paused = deferred<void>();
    const resume = deferred<void>();
    const pause = (operation: (target: string) => Promise<void>) => async (target: string) => {
      paused.resolve();
      await resume.promise;
      await operation(target);
    };
    if (boundary === 'deleteFile') {
      vi.spyOn(f.vault, boundary).mockImplementationOnce(pause(f.vault.deleteFile.bind(f.vault)));
    } else {
      vi.spyOn(f.store, boundary).mockImplementationOnce(pause(f.store[boundary].bind(f.store)));
    }
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: null });
    await f.manager.fileContentChanged(FILE);
    await paused.promise;
    const text = 'new arriving bytes';
    expect(bytes(text).length).toBeGreaterThan(f.deps.downloadThreshold());
    try {
      if (descriptor === 'commit') await f.remote(text);
      else await f.incoming(text);
      await f.manager.fileContentChanged(FILE);
    } finally {
      resume.resolve();
    }
    await idle(f.manager);
    expect(f.vault.calls.filter((call) => call.method === 'deleteFile')).toHaveLength(1);
    expect(f.manager.consumePlaceholderDelete('asset.bin')).toBe(true);
    if (descriptor === 'incoming') {
      expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
      expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', incoming: true, pinned: true }]);
      expect(f.manager.status().incoming).toMatchObject([{ nodeId: FILE, size: bytes(text).length }]);
      expect(f.api.downloadRange).not.toHaveBeenCalled();
      await f.remote(text);
      await f.manager.fileContentChanged(FILE);
      await idle(f.manager);
    }
    expect(f.vault.binary('asset.bin')).toEqual(bytes(text));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', versionId: VERSION, pinned: true }]);
    expect(f.manager.status().incoming).toEqual([]);
    expect(f.manager.status().placeholders).toEqual([]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('progress-only updates do not rewrite the placeholder', async () => {
    const f = await fixture();
    const incoming = await f.incoming();
    await f.manager.start();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    const saved = vi.spyOn(f.store, 'putFileState');
    const before = f.vault.calls.length;
    for (const received of [2, 4, 6]) {
      f.nodes.set(FILE, { ...f.nodes.get(FILE)!, incoming: { ...incoming, received } });
      await f.manager.fileContentChanged(FILE);
      await idle(f.manager);
      expect(f.manager.status().incoming[0]?.received).toBe(received);
    }
    expect(saved).not.toHaveBeenCalled();
    expect(f.vault.calls.slice(before).every((call) => call.method === 'stat')).toBe(true);
    expect(f.prefetchThumbnail).toHaveBeenCalledTimes(1);
    expect(f.thumbnailSignal).toHaveBeenCalledTimes(3);
  });

  it('opening an incoming placeholder that gained bytes completes the same-node local upload', async () => {
    const f = await fixture();
    await f.incoming();
    await f.manager.start();
    await f.vault.writeBinary('asset.bin', bytes('receiver'));
    expect(await f.manager.openPlaceholder(FILE)).toBe('downloaded');
    expect(f.api.committed[0]?.request).toMatchObject({ node_id: FILE, base_version_id: null });
    expect(f.api.committed[0]?.data).toEqual(bytes('receiver'));
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it.each(['placeholder', 'placeholder-pending'] as const)('restart with an incoming placeholder state recovers it (%s)', async (status) => {
    const f = await fixture();
    const incoming = await f.incoming();
    if (status === 'placeholder-pending') {
      vi.spyOn(f.vault, 'createEmptyFile').mockRejectedValueOnce(new Error('crash before create'));
      await expect(f.manager.start()).rejects.toThrow('crash before create');
    } else await f.manager.start();
    expect(await f.store.fileStates()).toMatchObject([{ status, incoming: true }]);
    f.manager.dispose();
    const restarted = f.makeManager();
    await restarted.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(restarted.status().incoming).toEqual([{ nodeId: FILE, path: 'asset.bin', ...incoming }]);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', incoming: true }]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['sender bytes', ''])('an incoming announcement never creates a placeholder over the sender file (%s)', async (local) => {
    const f = await fixture({ local });
    await f.incoming(local);
    await f.manager.start();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(false);
    expect(f.vault.calls.some((call) => call.method === 'createEmptyFile')).toBe(false);
    expect(f.api.committed[0]?.data).toEqual(bytes(local));
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it.each([true, false])('a large remote file becomes a placeholder on mobile only (mobile=%s)', async (mobile) => {
    const f = await fixture({ remote: 'large', mobile, threshold: 4 });
    await f.manager.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(mobile ? '' : 'large'));
    expect((await f.store.fileStates())[0]?.status).toBe(mobile ? 'placeholder' : 'synced');
    expect(f.manager.isPlaceholder('asset.bin')).toBe(mobile);
    expect(f.manager.isPlaceholder('unknown.bin')).toBe(false);
    expect(f.vault.calls.some((call) => call.method === 'createEmptyFile')).toBe(mobile);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('own placeholder creation is not a local change', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    const create = f.vault.createEmptyFile.bind(f.vault);
    vi.spyOn(f.vault, 'createEmptyFile').mockImplementation(async (path) => {
      expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder-pending' }]);
      return create(path);
    });
    f.vault.onChange((change) => { if (change.type === 'create') void f.manager.localChanged(FILE); });
    await f.manager.start();
    await idle(f.manager);
    await changed(f.manager, FILE); // Delayed create/modify echoes are equally harmless.
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    expect(await f.store.transfers()).toEqual([]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('S11 unbind deletes a still-empty interrupted creation artifact', async () => {
    const f = await fixture({ local: '', remote: 'large', mobile: true, threshold: 0 });
    await f.baseline('large', { status: 'placeholder-pending' });
    f.manager.dispose();
    await resolvePlaceholdersBeforeUnbind(f.store, f.vault, () => undefined);
    await f.store.clear();
    expect(await f.vault.stat('asset.bin')).toBeNull();
    const saved = (await f.vault.list()).filter((entry) => entry.kind === 'file');
    expect(saved).toEqual([]);
    expect(f.vault.calls.some((call) => call.method === 'deleteFile')).toBe(true);
  });

  it('failed unbind cleanup retains the ownership receipt for retry', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.manager.dispose();
    vi.spyOn(f.vault, 'deleteFile').mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(resolvePlaceholdersBeforeUnbind(f.store, f.vault, () => undefined)).rejects.toThrow('disk unavailable');
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', placeholderPath: 'asset.bin' }]);
    await resolvePlaceholdersBeforeUnbind(f.store, f.vault, () => undefined);
    expect(await f.vault.stat('asset.bin')).toBeNull();
  });

  it('placeholder-pending survives a crash and is materialised at start', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    vi.spyOn(f.vault, 'createEmptyFile').mockRejectedValueOnce(new Error('crash before create'));
    await expect(f.manager.start()).rejects.toThrow('crash before create');
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder-pending' }]);
    f.manager.dispose();
    await f.makeManager().start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it.each(['placeholder', 'placeholder-pending'] as const)('a missing placeholder is recreated at start (%s)', async (status) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.baseline('large', { status });
    await f.manager.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it.each([undefined, 'placeholder-pending'] as const)('a pre-existing empty file is never adopted as a placeholder (%s)', async (status) => {
    const f = await fixture({ local: '', remote: 'large', mobile: true, threshold: 0 });
    if (status) await f.baseline('large', { status });
    await f.manager.start();
    if (status === 'placeholder-pending') expect(f.splitOccupied).toHaveBeenCalledExactlyOnceWith(FILE, true);
    else expect(f.splitOccupied).toHaveBeenCalledExactlyOnceWith(FILE);
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes(''));
    expect(f.vault.calls.filter((call) => call.method === 'createEmptyFile')).toHaveLength(1);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('an occupied creation race preserves the user file before creating a placeholder', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    const create = f.vault.createEmptyFile.bind(f.vault);
    vi.spyOn(f.vault, 'createEmptyFile').mockImplementationOnce(async (path) => {
      await f.vault.writeBinary(path, bytes('user bytes'));
      return create(path);
    });
    await f.manager.start();
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes('user bytes'));
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it.each(['start', 'download before start'])('an interrupted placeholder creation stays local through real TreeSync recovery (%s)', async (recovery) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    const put = f.store.putFileState.bind(f.store);
    vi.spyOn(f.store, 'putFileState').mockImplementation(async (state) => {
      if (state.status === 'placeholder') throw new Error('crash after create');
      await put(state);
    });
    await expect(f.manager.start()).rejects.toThrow('crash after create');
    f.manager.dispose();
    vi.mocked(f.store.putFileState).mockImplementation(put);
    f.manager = f.makeManager();
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn().mockRejectedValue(networkError()) }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    try {
      await tree.start();
      f.deps.nodes = () => tree.trackedNodes();
      f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
      if (recovery === 'start') await f.manager.start();
      else await f.manager.download(FILE);
      await idle(f.manager);
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(await f.store.queued()).toEqual([]);
      expect(await f.store.unsyncable()).toMatchObject([{ path: 'asset (from iPad).bin', reason: 'preserved-local' }]);
      expect(f.vault.binary('asset (from iPad).bin')).toEqual(bytes(''));
      expect([...tree.trackedNodes().keys()]).toEqual([FILE]);
      expect(await f.store.fileStates()).toMatchObject([{ status: recovery === 'start' ? 'placeholder' : 'synced' }]);
    } finally { tree.dispose(); }
  });

  it('a shared move and removal preserve an unrelated occupant when the ordinary attachment is missing', async () => {
    const f = await fixture({ local: 'original', remote: 'original' });
    await f.baseline('original');
    await f.vault.trash('asset.bin');
    await f.vault.writeBinary('moved.bin', bytes('private'));
    const gate = await gateFor(f, 'editor');
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault, roleGate: gate,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    try {
      await tree.start();
      f.deps.nodes = () => tree.trackedNodes();
      const node = f.nodes.get(FILE)!;
      await tree.applyRemotePage([
        { seq: 2, kind: 'node.upsert', node_id: FILE, node: {
          id: FILE, parent_id: null, name: 'moved.bin', kind: 'file', revision: 2, text_sha256: null,
          content: { version_id: VERSION, sha256: node.syncedSha256!, size: node.contentSize!, seq: node.contentSeq! },
          incoming: null, mount: null,
        } },
        { seq: 3, kind: 'node.removed', node_id: FILE, node: null },
      ], false, 3);
      await idle(f.manager);
      expect(f.vault.binary('moved (from iPad).bin')).toEqual(bytes('private'));
      expect(await f.store.unsyncable()).toMatchObject([{ path: 'moved (from iPad).bin', reason: 'preserved-local' }]);
      expect(await f.vault.pathExists('moved.bin')).toBe(false);
      expect(await f.store.nodes()).toEqual([]);
      expect(await f.store.deferred()).toEqual([]);
      expect(f.api.startUpload).not.toHaveBeenCalled();
    } finally { tree.dispose(); gate.dispose(); }
  });

  it.each(['download', 'remote removal', 'download before start', 'remote removal before start'] as const)(
    'restart: a remote move with a missing placeholder source preserves an occupied destination through %s',
    async (next) => {
      vi.stubGlobal('window', { setTimeout, clearTimeout });
      const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
      await f.manager.start();
      f.manager.dispose();
      await f.vault.trash('asset.bin'); // Removed while the app was closed: no vault event.
      await f.vault.writeBinary('moved.bin', bytes(''));
      f.manager = f.makeManager();
      Object.assign(f.manager, { started: false });
      const tree = new TreeSync({
        api: { getTree: vi.fn(), applyOps: vi.fn().mockRejectedValue(networkError()) }, store: f.store, adapter: f.vault,
        vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
        docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
      });
      try {
        await tree.start();
        f.deps.nodes = () => tree.trackedNodes();
        f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
        f.recordCommitted.mockImplementation((id, content) => tree.recordFileCommitted(id, content));
        await f.manager.refreshStorage(); // Load ownership before TreeSync advances placement.
        const node = f.nodes.get(FILE)!;
        await tree.applyRemotePage([{ seq: 2, kind: 'node.upsert', node_id: FILE, node: {
          id: FILE, parent_id: null, name: 'moved.bin', kind: 'file', revision: 2, text_sha256: null,
          content: { version_id: VERSION, sha256: node.syncedSha256!, size: node.contentSize!, seq: 1 },
          mount: null,
        } }], false, 2);
        expect(f.vault.calls.some((call) => call.method === 'rename' && call.from === 'asset.bin')).toBe(false);
        expect(f.manager.isPlaceholder('moved.bin')).toBe(false);
        expect(f.manager.status().placeholders).toEqual([]);
        if (!next.endsWith('before start')) {
          await f.manager.start();
          expect.soft(f.vault.binary('moved (from iPad).bin')).toEqual(bytes(''));
          expect.soft(f.manager.isPlaceholder('moved (from iPad).bin')).toBe(false);
        }
        if (next.startsWith('download')) {
          await f.manager.download(FILE);
          expect(f.vault.binary('moved.bin')).toEqual(bytes('large'));
        }
        await tree.applyRemotePage([{ seq: 3, kind: 'node.removed', node_id: FILE, node: null }], false, 3);
        await idle(f.manager);
        expect(f.vault.binary('moved (from iPad).bin')).toEqual(bytes(''));
        expect(f.vault.calls.some((call) => call.method === 'deleteFile' && call.path === 'moved (from iPad).bin')).toBe(false);
      } finally { tree.dispose(); }
    },
  );

  it.each(['new', 'recreation', 'upgrade'] as const)(
    '%s: completing creation never assigns ownership to an unrelated new node path', async (origin) => {
      const f = await fixture({ remote: 'large', mobile: true, threshold: 0, legacy: origin === 'upgrade' });
      if (origin === 'recreation') {
        await f.manager.start();
        f.manager.dispose();
        await f.vault.trash('asset.bin');
        f.manager = f.makeManager();
      }
      await f.vault.writeBinary('moved.bin', bytes(''));
      const create = f.vault.createEmptyFile.bind(f.vault);
      vi.spyOn(f.vault, 'createEmptyFile').mockImplementationOnce(async (path) => {
        const created = await create(path);
        // Tree placement can advance while createEmptyFile is still settling.
        f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'moved.bin', name: 'moved.bin' });
        return created;
      });
      await f.manager.start();
      expect.soft(f.vault.binary('moved (from iPad).bin')).toEqual(bytes(''));
      await f.manager.download(FILE);
      await f.manager.beforeRemoteRemoval(FILE, 'trash');
      expect(f.vault.binary('moved (from iPad).bin')).toEqual(bytes(''));
    },
  );

  it('startup recreation does not reclaim a user file appearing after the missing-path check', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.manager.dispose();
    await f.vault.trash('asset.bin');
    f.manager = f.makeManager();
    const stat = f.vault.stat.bind(f.vault);
    vi.spyOn(f.vault, 'stat').mockImplementationOnce(async (path) => {
      const missing = await stat(path);
      await f.vault.writeBinary(path, bytes(''));
      return missing;
    });
    await f.manager.start();
    expect.soft(f.vault.binary('asset (from iPad).bin')).toEqual(bytes(''));
    await f.manager.download(FILE);
    await f.manager.beforeRemoteRemoval(FILE, 'trash');
    expect(f.vault.binary('asset (from iPad).bin')).toEqual(bytes(''));
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    'a verified placeholder rename retains ownership across restart (folder=%s, vaultOrigin=%s)', async (folder, vaultOrigin) => {
      const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
      if (folder) f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'Media/asset.bin' });
      await f.manager.start();
      const from = folder ? 'Media' : 'asset.bin';
      const to = folder ? 'Moved' : 'moved.bin';
      const path = folder ? 'Moved/asset.bin' : to;
      if (vaultOrigin) {
        await MemoryVault.prototype.rename.call(f.vault, from, to);
        f.vault.emit({ type: 'rename', oldPath: from, path: to, kind: folder ? 'folder' : 'file' });
      } else await f.vault.rename(from, to);
      f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path });
      await idle(f.manager);
      expect(f.manager.isPlaceholder(path)).toBe(true);
      f.manager.dispose();
      f.manager = f.makeManager();
      await f.manager.start();
      expect(f.manager.isPlaceholder(path)).toBe(true);
      expect(f.splitOccupied).not.toHaveBeenCalled();
      await f.manager.beforeRemoteRemoval(FILE, 'trash');
      expect(await f.vault.stat(path)).toBeNull();
      expect(f.api.startUpload).not.toHaveBeenCalled();
    },
  );

  it.each([
    { local: '', delayedVerification: false }, { local: 'pasted content', delayedVerification: false },
    { local: '', delayedVerification: true }, { local: 'pasted content', delayedVerification: true },
  ])('a vault rename during a deferred download retains placeholder ownership ($local, delayedVerification=$delayedVerification)', async ({ local, delayedVerification }) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn().mockRejectedValue(networkError()) }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    let rename = Promise.resolve();
    const off = f.vault.onChange((change) => {
      if (change.type === 'rename') rename = tree.onLocalChange(change);
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let releaseVerification!: () => void;
    const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
    const range = f.api.downloadRange.getMockImplementation()!;
    let fetched = false;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await gate;
      const result = await range(...args);
      fetched = true;
      return result;
    });
    try {
      await tree.start();
      f.deps.nodes = () => tree.trackedNodes();
      f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
      f.recordCommitted.mockImplementation((id, content) => tree.recordFileCommitted(id, content));
      const pending = f.manager.download(FILE);
      await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
      // Obsidian moved the file itself: bypass FileManager's wrapped adapter method.
      await MemoryVault.prototype.rename.call(f.vault, 'asset.bin', 'moved.bin');
      let verifying = false;
      if (delayedVerification) {
        const stat = f.vault.stat.bind(f.vault);
        vi.spyOn(f.vault, 'stat').mockImplementationOnce(async (path) => {
          expect(path).toBe('asset.bin');
          verifying = true;
          await verificationGate;
          return stat(path);
        });
      }
      f.vault.emit({ type: 'rename', oldPath: 'asset.bin', path: 'moved.bin', kind: 'file' });
      await rename;
      expect(tree.trackedNodes().get(FILE)?.path).toBe('moved.bin');
      if (local) await f.vault.writeBinary('moved.bin', bytes(local));
      if (delayedVerification) await waitFor(() => verifying);
      else await waitFor(() => f.manager.isPlaceholder('moved.bin'));
      release();
      if (delayedVerification) {
        // The range has returned, but the next destination resolution must wait
        // for ownership verification before it can authorize any disk write.
        await waitFor(() => fetched);
        expect(f.splitOccupied).not.toHaveBeenCalled();
        expect(f.vault.binary('moved.bin')).toEqual(bytes(local));
      }
      releaseVerification();
      await pending;
      await idle(f.manager);
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(await f.vault.stat('asset.bin')).toBeNull();
      expect(await f.vault.stat('moved (from iPad).bin')).toBeNull();
      expect(f.vault.binary('moved.bin')).toEqual(bytes(local || 'large'));
      expect(f.api.committed).toHaveLength(local ? 1 : 0);
      if (local) expect(f.api.committed[0]!.request).toMatchObject({ node_id: FILE, base_version_id: VERSION });
      expect(await f.store.fileStates()).toMatchObject([{ nodeId: FILE, status: 'synced', pinned: true }]);
    } finally { release(); releaseVerification(); off(); tree.dispose(); }
  });

  it.each(['range fetch', 'verification', 'guard stat', 'post-write verification'] as const)(
    'a vault rename during %s writes real bytes at the current TreeSync path', async (phase) => {
      const f = await placeholderTree();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let held = false;
      const hold = async <T>(operation: () => Promise<T>): Promise<T> => {
        const result = await operation();
        held = true;
        await gate;
        return result;
      };
      if (phase === 'range fetch') {
        const range = f.api.downloadRange.getMockImplementation()!;
        f.api.downloadRange.mockImplementationOnce((...args) => hold(() => range(...args)));
      } else if (phase === 'verification') {
        const hash = hashing.sha256Bytes;
        vi.spyOn(hashing, 'sha256Bytes').mockImplementationOnce((data) => hold(() => hash(data)));
      } else if (phase === 'guard stat') {
        const stat = f.vault.stat.bind(f.vault);
        vi.spyOn(f.vault, 'stat').mockImplementation((path) =>
          !held && f.api.downloadRange.mock.calls.length > 0 ? hold(() => stat(path)) : stat(path));
      } else {
        const read = f.vault.readBinary.bind(f.vault);
        vi.spyOn(f.vault, 'readBinary').mockImplementationOnce((path) => hold(() => read(path)));
      }
      const pending = f.manager.download(FILE).then(() => 'downloaded', (error: unknown) => error);
      try {
        await waitFor(() => held);
        await f.rename('moved.bin');
        release();
        expect(await pending).toBe('downloaded');
        await idle(f.manager);
        expect(f.vault.binary('moved.bin')).toEqual(bytes('large'));
        expect(await f.vault.stat('asset.bin')).toBeNull();
        expect(f.splitOccupied).not.toHaveBeenCalled();
        expect(f.api.startUpload).not.toHaveBeenCalled();
        expect(await f.store.fileStates()).toMatchObject([{ nodeId: FILE, status: 'synced', pinned: true }]);
        expect(f.manager.status().queued).toBe(0);
      } finally { release(); await pending; f.close(); }
    },
  );

  it.each([
    { phase: 'write completion', rename: false }, { phase: 'write completion', rename: true },
    { phase: 'post-write verification', rename: false }, { phase: 'post-write verification', rename: true },
    { phase: 'post-write stat lookup', rename: true }, { phase: 'post-write read lookup', rename: true },
    { phase: 'write completion', rename: 'remote' }, { phase: 'post-write verification', rename: 'remote' },
    { phase: 'post-write stat lookup', rename: 'remote' }, { phase: 'post-write read lookup', rename: 'remote' },
  ])('a newer version during $phase downloads without uploading our older bytes (rename=$rename)', async ({ phase, rename }) => {
    const f = await placeholderTree();
    const newer = bytes('newer remote content');
    const olderHash = await sha256Bytes(bytes('large'));
    const content = { version_id: OTHER, sha256: await sha256Bytes(newer), size: newer.length, seq: 2 };
    f.api.contents.set(OTHER, newer);
    f.api.contentSequence = content.seq;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    let written = false;
    const write = f.vault.writeBinary.bind(f.vault);
    vi.spyOn(f.vault, 'writeBinary').mockImplementationOnce(async (path, data) => {
      await write(path, data);
      written = true;
      if (phase === 'write completion') { held = true; await gate; }
    });
    const hold = async <T>(operation: () => Promise<T>): Promise<T> => {
      // A rename may settle either before the read reaches the adapter or while
      // its successful result is returning. Both must finish recording our write.
      if (phase.endsWith('lookup')) {
        held = true;
        await gate;
        return operation();
      }
      const result = await operation();
      held = true;
      await gate;
      return result;
    };
    if (phase === 'post-write stat lookup') {
      const stat = f.vault.stat.bind(f.vault);
      vi.spyOn(f.vault, 'stat').mockImplementation((path) => written && !held ? hold(() => stat(path)) : stat(path));
    } else if (phase !== 'write completion') {
      const read = f.vault.readBinary.bind(f.vault);
      vi.spyOn(f.vault, 'readBinary').mockImplementationOnce((path) => hold(() => read(path)));
    }
    let baselineBeforeNewerDownload: FileState[] | undefined;
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementation(async (...args) => {
      if (args[1] === OTHER && args[2] === 0) baselineBeforeNewerDownload = await f.store.fileStates();
      return range(...args);
    });
    const pending = f.manager.download(FILE).then(() => 'downloaded', (error: unknown) => error);
    try {
      await waitFor(() => held);
      expect(f.vault.binary('asset.bin')).toEqual(bytes('large'));
      await f.tree.applyRemotePage([{ seq: 2, kind: 'node.upsert', node_id: FILE, node: {
        id: FILE, parent_id: null, name: rename === 'remote' ? 'moved.bin' : 'asset.bin', kind: 'file',
        revision: rename === 'remote' ? 2 : 1, text_sha256: null, content, mount: null,
      } }], false, 2);
      if (rename === true) await f.rename('moved.bin');
      const path = rename ? 'moved.bin' : 'asset.bin';
      const writtenStat = await f.vault.stat(path);
      release();
      expect(await pending).toBe('downloaded');
      await idle(f.manager);
      expect(f.vault.binary(path)).toEqual(newer);
      if (rename) expect(await f.vault.stat('asset.bin')).toBeNull();
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.api.committed).toEqual([]);
      expect(f.recordCommitted).not.toHaveBeenCalled();
      expect(baselineBeforeNewerDownload).toEqual([{
        placeholderHistory: ['asset.bin'],
        nodeId: FILE, status: 'synced', pinned: true, versionId: VERSION, sha256: olderHash, seq: 1, ...writtenStat,
      }]);
      expect(await f.store.fileStates()).toEqual([{
        nodeId: FILE, status: 'synced', pinned: true, versionId: OTHER, sha256: content.sha256,
        placeholderHistory: ['asset.bin'],
        seq: content.seq, ...await f.vault.stat(path),
      }]);
      expect(f.tree.trackedNodes().get(FILE)).toMatchObject({ path, contentVersionId: OTHER, syncedSha256: content.sha256 });
      expect(await f.store.nodes()).toMatchObject([{ path, contentVersionId: OTHER, syncedSha256: content.sha256 }]);
      expect(await f.store.transfers()).toEqual([]);
      expect(f.manager.status().queued).toBe(0);
    } finally { release(); await pending; f.close(); }
  });

  it.each([
    'remote move', 'remote move before read', 'remote move with matching stat', 'replacement at the written path',
  ] as const)('post-write verification preserves identical user bytes after %s', async (placement) => {
    const f = await placeholderTree();
    const older = bytes('large');
    const newer = bytes('newer remote content');
    const content = { version_id: OTHER, sha256: await sha256Bytes(newer), size: newer.length, seq: 2 };
    f.api.contents.set(OTHER, newer);
    f.api.contentSequence = content.seq;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    const read = f.vault.readBinary.bind(f.vault);
    vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
      if (placement === 'remote move before read') {
        held = true;
        await gate;
        return read(path);
      }
      const data = await read(path);
      held = true;
      await gate;
      return data;
    });
    const synced = vi.spyOn(f.store, 'putFileState');
    const pending = f.manager.download(FILE).then(() => 'downloaded', (error: unknown) => error);
    try {
      await waitFor(() => held);
      expect(f.vault.binary('asset.bin')).toEqual(older);
      const writtenStat = await f.vault.stat('asset.bin');
      const path = placement === 'replacement at the written path' ? 'asset.bin' : 'moved.bin';
      // Matching bytes at the destination do not make it our write.
      await f.vault.trash('asset.bin');
      await f.vault.writeBinary(path, older);
      if (placement === 'remote move with matching stat') {
        const stat = f.vault.stat.bind(f.vault);
        vi.spyOn(f.vault, 'stat').mockImplementation(async (candidate) => {
          const actual = await stat(candidate);
          return candidate === path && actual?.size === older.length ? writtenStat : actual;
        });
      }
      await f.tree.applyRemotePage([{ seq: 2, kind: 'node.upsert', node_id: FILE, node: {
        id: FILE, parent_id: null, name: path, kind: 'file', revision: 2, text_sha256: null, content, mount: null,
      } }], false, 2);
      expect(f.tree.trackedNodes().get(FILE)?.path).toBe(path);
      expect(f.vault.calls.some((call) => call.method === 'rename' && call.from === 'asset.bin')).toBe(false);
      // A removal can follow immediately, before the verification read finishes.
      if (path !== 'asset.bin') expect(f.vault.binary('moved (from iPad).bin')).toEqual(older);
      release();
      expect(await pending).toBe('downloaded');
      await idle(f.manager);
      expect(f.vault.binary(path.replace('.bin', ' (from iPad).bin'))).toEqual(older);
      expect(f.vault.binary(path)).toEqual(newer);
      if (path !== 'asset.bin') expect(await f.vault.stat('asset.bin')).toBeNull();
      if (path === 'asset.bin') expect(f.splitOccupied).toHaveBeenCalledExactlyOnceWith(FILE, true);
      else expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(f.vault.calls.filter((call) => call.method === 'rename' && call.from === path)).toHaveLength(1);
      expect(synced.mock.calls.some(([state]) => state.status === 'synced' && state.versionId === VERSION)).toBe(false);
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.api.committed).toEqual([]);
      expect(f.recordCommitted).not.toHaveBeenCalled();
      expect(await f.store.fileStates()).toEqual([{
        nodeId: FILE, status: 'synced', pinned: true, versionId: OTHER, sha256: content.sha256,
        placeholderHistory: ['asset.bin'],
        seq: content.seq, ...await f.vault.stat(path),
      }]);
      expect(f.tree.trackedNodes().get(FILE)).toMatchObject({ path, contentVersionId: OTHER });
      expect((await f.store.nodes()).find((node) => node.id === FILE)).toMatchObject({ path, contentVersionId: OTHER });
      expect(await f.store.transfers()).toEqual([]);
      expect(f.manager.status().queued).toBe(0);
    } finally { release(); await pending; f.close(); }
  });

  it.each(['download', 'openPlaceholder'] as const)(
    '%s bounds repeated renames and retains the download for retries with backoff', async (method) => {
      const f = await placeholderTree();
      let renames = 0;
      const range = f.api.downloadRange.getMockImplementation()!;
      f.api.downloadRange.mockImplementation(async (...args) => {
        if (args[2] === 0 && renames < 6) await f.rename(`moved-${++renames}.bin`);
        return range(...args);
      });
      try {
        const outcome: unknown = await f.manager[method](FILE).catch((error: unknown) => error);
        if (method === 'download') expect(outcome).toMatchObject({ retryable: true });
        else expect(outcome).toBe('failed');
        expect(renames).toBe(3);
        expect(f.manager.status().queued).toBe(1);
        expect(f.vault.binary('moved-3.bin')).toEqual(bytes(''));
        expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', pinned: true }]);
        f.clock.advance(999);
        await idle(f.manager);
        expect(renames).toBe(3);
        f.clock.advance(1);
        await idle(f.manager);
        expect(renames).toBe(6);
        expect(f.manager.status().queued).toBe(1);
        expect(f.vault.binary('moved-6.bin')).toEqual(bytes(''));
        f.clock.advance(1_999);
        await idle(f.manager);
        expect(f.vault.binary('moved-6.bin')).toEqual(bytes(''));
        f.clock.advance(1);
        await idle(f.manager);
        expect(f.vault.binary('moved-6.bin')).toEqual(bytes('large'));
        expect(await f.vault.stat('asset.bin')).toBeNull();
        for (let i = 1; i < 6; i++) expect(await f.vault.stat(`moved-${i}.bin`)).toBeNull();
        expect(f.splitOccupied).not.toHaveBeenCalled();
        expect(f.api.startUpload).not.toHaveBeenCalled();
        expect(f.manager.status().queued).toBe(0);
        expect(f.clock.timers.size).toBe(0);
        expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
      } finally { f.close(); }
    },
  );

  it.each([false, true])('a delayed rename echo cannot move ownership of a new placeholder at the old path (restart=%s)', async (restart) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.vault.rename('asset.bin', 'moved.bin');
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'moved.bin', name: 'moved.bin' });
    await f.manager.download(FILE);
    await f.vault.writeBinary('moved.bin', bytes('')); // Now an ordinary downloaded file.
    if (restart) {
      f.manager.dispose();
      f.manager = f.makeManager();
      await f.manager.refreshStorage();
    }
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'asset.bin', name: 'asset.bin' });
    await f.manager.fileContentChanged(OTHER);
    await idle(f.manager);
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    f.vault.emit({ type: 'rename', oldPath: 'asset.bin', path: 'moved.bin', kind: 'file' });
    await idle(f.manager);
    expect(f.manager.isPlaceholder('asset.bin')).toBe(true);
    expect(f.manager.isPlaceholder('moved.bin')).toBe(false);
  });

  it.each(['download', 'remote removal'] as const)('a stale rename echo after restart cannot claim an occupied destination for %s', async (next) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.manager.dispose();
    await f.vault.trash('asset.bin');
    await f.vault.writeBinary('moved.bin', bytes(''));
    f.manager = f.makeManager();
    await f.manager.refreshStorage();
    f.vault.emit({ type: 'rename', oldPath: 'asset.bin', path: 'moved.bin', kind: 'file' });
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'moved.bin', name: 'moved.bin' });
    await idle(f.manager);
    expect.soft(f.manager.isPlaceholder('moved.bin')).toBe(false);
    if (next === 'download') await f.manager.download(FILE);
    else await f.manager.start();
    await f.manager.beforeRemoteRemoval(FILE, 'trash');
    expect(f.vault.binary('moved (from iPad).bin')).toEqual(bytes(''));
  });

  it('an empty server version is downloaded, not placeheld', async () => {
    const f = await fixture({ remote: '', mobile: true, threshold: 0 });
    await f.manager.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced' }]);
    expect(f.manager.isPlaceholder('asset.bin')).toBe(false);
    expect(f.vault.calls.some((call) => call.method === 'createEmptyFile')).toBe(false);
    await changed(f.manager, FILE);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('a newer server version keeps the placeholder', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.remote('new large', OTHER);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.manager.status().placeholders).toEqual([{
      nodeId: FILE, path: 'asset.bin', size: 9, versionId: OTHER,
      sha256: await sha256Bytes(bytes('new large')),
    }]);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', versionId: OTHER }]);
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('placeholder creation and a server version change each prefetch the current thumbnail', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });

    await f.manager.start();
    expect(f.prefetchThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, await sha256Bytes(bytes('large')));

    await f.remote('new large', OTHER);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);

    expect(f.prefetchThumbnail).toHaveBeenCalledTimes(2);
    expect(f.prefetchThumbnail).toHaveBeenLastCalledWith(FILE, await sha256Bytes(bytes('new large')));
  });

  it('every remote hook signals the latest node thumbnail metadata', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    const missing = { ...f.nodes.get(FILE)!, contentThumbnail: false };
    f.nodes.set(FILE, missing);

    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.thumbnailSignal).toHaveBeenCalledExactlyOnceWith(missing);

    const available = { ...missing, contentThumbnail: true };
    f.nodes.set(FILE, available);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);

    expect(f.thumbnailSignal).toHaveBeenCalledTimes(2);
    expect(f.thumbnailSignal).toHaveBeenLastCalledWith(available);
  });

  it('content written into a placeholder uploads as a new version of the same node', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.remote('newer remote', OTHER); // The feed advanced before its hook ran.
    await f.vault.writeBinary('asset.bin', bytes('local'));
    await changed(f.manager, FILE);
    expect(f.api.committed).toHaveLength(1);
    expect(f.api.committed[0]!.request).toMatchObject({ node_id: FILE, base_version_id: OTHER });
    expect(f.api.committed[0]!.data).toEqual(bytes('local'));
    expect(f.splitOccupied).not.toHaveBeenCalled();
    expect(f.manager.isPlaceholder('asset.bin')).toBe(false);
  });

  it('a download preserves content written into its placeholder during the request', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    const download = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await f.vault.writeBinary('asset.bin', bytes('local'));
      return download(...args);
    });
    await f.manager.download(FILE);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('local'));
    expect(f.api.committed[0]!.request).toMatchObject({ node_id: FILE, base_version_id: VERSION });
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('a download treats old server bytes pasted into a placeholder as an unsent local edit', async () => {
    const f = await fixture({ remote: 'old server', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.remote('new server', OTHER);
    const download = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await f.vault.writeBinary('asset.bin', bytes('old server'));
      return download(...args);
    });
    await f.manager.download(FILE);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('old server'));
    expect(f.api.committed[0]!.request).toMatchObject({ node_id: FILE, base_version_id: OTHER });
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('a stale automatic download keeps a placeholder when the latest version is above the threshold', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 4 });
    await f.manager.start();
    f.setMode('available-offline');
    await f.remote('tiny', OTHER);
    const download = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      f.setMode('notes-downloaded');
      await f.remote('new large', '5'.repeat(32));
      return download(...args);
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.api.downloadRange).toHaveBeenCalledTimes(1);
    expect(f.manager.status().placeholders).toEqual([{
      nodeId: FILE, path: 'asset.bin', size: 9, versionId: '5'.repeat(32),
      sha256: await sha256Bytes(bytes('new large')),
    }]);
  });

  it('a replacement upload intent for a filled placeholder uses the current server base', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.vault.writeBinary('asset.bin', bytes('local'));
    f.api.startUpload.mockImplementationOnce(async () => {
      await f.remote('new large', OTHER);
      throw new SyncApiError('upload_mismatch', 'expired intent');
    }).mockRejectedValueOnce(new SyncApiError('upload_mismatch', 'expired intent'));
    await changed(f.manager, FILE);
    f.clock.advance(1000);
    await idle(f.manager);
    expect(f.api.committed[0]!.request.base_version_id).toBe(OTHER);
    expect(f.api.committed[0]!.data).toEqual(bytes('local'));
  });

  it('a placeholder emptied again before an upload retry never uploads empty bytes', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.vault.writeBinary('asset.bin', bytes('local'));
    f.api.putPiece.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const transfer = (await f.store.transfers())[0]!;
    await f.vault.writeBinary('asset.bin', bytes(''));
    f.clock.advance(1000);
    await idle(f.manager);
    expect(f.api.committed).toEqual([]);
    expect(f.api.startUpload.mock.calls.every(([, request]) => request.size > 0)).toBe(true);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(transfer.intentId);
    expect(await f.store.transfers()).toEqual([]);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
  });

  it('opening a placeholder downloads it and pins it', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await expect(f.manager.openPlaceholder(FILE)).resolves.toBe('downloaded');
    expect(f.vault.binary('asset.bin')).toEqual(bytes('large'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
    expect(f.manager.status().placeholders).toEqual([]);
  });

  // Ruling R30: the e2e read the stored state in this window (bytes on disk, state still
  // `placeholder`). The window is by design: synced is persisted only for verified bytes.
  it('a placeholder download persists synced only after re-reading the bytes it wrote', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    const verification = deferred<void>();
    const read = f.vault.readBinary.bind(f.vault);
    let held = false;
    vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path: string) => {
      if (path === 'asset.bin' && !held && (f.vault.binary('asset.bin')?.length ?? 0) > 0) {
        held = true;
        await verification.promise;
      }
      return read(path);
    });

    const opening = f.manager.openPlaceholder(FILE);
    await vi.waitFor(() => expect(held).toBe(true));
    expect(f.vault.binary('asset.bin')).toEqual(bytes('large'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);

    verification.resolve();
    await expect(opening).resolves.toBe('downloaded');
    expect(await f.store.fileStates()).toMatchObject([
      { status: 'synced', sha256: await sha256Bytes(bytes('large')), ...(await f.vault.stat('asset.bin'))! },
    ]);
  });

  it.each(['network', 'invalid_response'] as const)('opening a placeholder reports %s and keeps the placeholder', async (kind) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.api.downloadRange.mockRejectedValueOnce(new SyncApiError(kind, 'failed'));
    await expect(f.manager.openPlaceholder(FILE)).resolves.toBe(kind === 'network' ? 'offline' : 'failed');
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder', pinned: true }]);
  });

  it('a pinned placeholder downloads newer versions', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.api.downloadRange.mockRejectedValueOnce(networkError());
    await f.manager.openPlaceholder(FILE);
    await f.remote('new large', OTHER);
    await f.manager.fileContentChanged(FILE);
    f.clock.advance(1000);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('new large'));
    expect(await f.store.fileStates()).toMatchObject([{ pinned: true, status: 'synced', versionId: OTHER }]);
  });

  it.each([
    { text: 'tiny', downloaded: false },
    { text: '', downloaded: true },
  ])('notes-downloaded keeps non-empty files on open and downloads empty files ($text)', async ({ text, downloaded }) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 4 });
    await f.manager.start();
    await f.remote(text, OTHER);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(downloaded ? text : ''));
    expect(await f.store.fileStates()).toMatchObject([{ status: downloaded ? 'synced' : 'placeholder', versionId: OTHER }]);
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('downloadAll replaces placeholders', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.manager.downloadAll();
    expect(f.vault.binary('asset.bin')).toEqual(bytes('large'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', pinned: true }]);
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it.each(['owner', 'manager', 'editor', 'viewer'] as const)(
    'remote file deletion follows ownership even with a pending upload (%s)', async (role) => {
      const path = 'asset.bin';
      const f = await fixture({ local: 'modified', remote: 'original' });
      await f.baseline('original');
      const gate = await gateFor(f, role);
      await f.store.putTransfer({ nodeId: FILE, uploadId: VERSION, intentId: OTHER,
        sha256: await sha256Bytes(bytes('modified')), size: 8, baseVersionId: VERSION, queuedAt: 1 });
      const tree = new TreeSync({
        api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault, roleGate: gate,
        vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100,
        docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
      });
      const before = vi.spyOn(f.manager, 'beforeRemoteRemoval');
      const trash = f.vault.trash.bind(f.vault);
      vi.spyOn(f.vault, 'trash').mockImplementation(async (at) => {
        expect(await f.vault.readBinary(at)).toEqual(bytes('modified'));
        await trash(at);
      });
      try {
        await tree.start();
        f.deps.nodes = () => tree.trackedNodes();
        await tree.applyRemote([{ seq: 1, kind: 'node.removed', node_id: FILE, node: null }]);
        await idle(f.manager);
        expect(await f.vault.pathExists(path)).toBe(false);
        expect(f.vault.calls.some((c) => c.method === 'trash' && c.path === path)).toBe(role === 'owner');
        expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.path === path)).toBe(role !== 'owner');
        if (role === 'owner') expect(before).toHaveBeenCalledWith(FILE, 'trash');
        else expect(before).toHaveBeenCalledWith(FILE, 'permanent', {
          revision: expect.any(Number), stat: expect.objectContaining({ size: 8 }),
        });
        expect(await f.store.transfers()).toEqual([]);
        expect(await f.store.fileStates()).toEqual([]);
        expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
        expect(f.splitOccupied).not.toHaveBeenCalled();
        expect(f.api.startUpload).not.toHaveBeenCalled();
        if (role !== 'viewer') expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(OTHER);
      } finally { tree.dispose(); gate.dispose(); }
    });

  async function sharedFolderRemoval(placeholder = false, throughGate = false) {
    const f = await fixture({ remote: 'shared', mode: placeholder ? 'notes-downloaded' : 'available-offline' });
    const folder: LocalNode = { id: OTHER, kind: 'folder', parentId: null, path: 'Shared', name: 'Shared',
      revision: 1, mtime: 0, size: 0, syncedSha256: null };
    const path = 'Shared/asset.bin';
    f.nodes.set(OTHER, folder);
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, parentId: OTHER, path });
    await f.store.mutate({ putTreeNodes: [...f.nodes.values()] });
    await f.vault.createFolder(folder.path);
    const gate = await gateFor(f, 'editor');
    const adapter = throughGate ? gate.adapter : f.vault;
    if (throughGate) Object.assign(f.deps, { adapter });
    const open = (files: FileManager) => new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter, roleGate: gate,
      vaultId: VAULT, deviceName: 'iPad', files, maxFileBytes: () => 100,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    let tree = open(f.manager);
    await tree.start();
    f.deps.nodes = () => tree.trackedNodes();
    if (placeholder) await f.manager.start();
    const event = { seq: 2, kind: 'node.removed' as const, node_id: OTHER, node: null };
    return { ...f, path, event, remove: () => tree.applyRemotePage([event], false, 2),
      restart: () => {
        tree.dispose();
        f.manager.dispose();
        tree = open(f.makeManager());
        return tree.applyRemotePage([], false, 2);
      },
      replay: () => tree.applyRemotePage([], false, 2), close: () => { tree.dispose(); gate.dispose(); } };
  }

  it('replays shared folder removal after disposal during the placeholder checkpoint', async () => {
    const f = await sharedFolderRemoval(true, true);
    const mutate = f.store.mutate.bind(f.store);
    const stop = vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) f.manager.dispose();
    });
    try {
      await expect(f.remove()).rejects.toThrow();
      stop.mockRestore();
      expect(await f.vault.readBinary(f.path)).toEqual(bytes(''));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      expect.soft(await f.store.nodes()).toContainEqual(f.nodes.get(FILE));
      await f.restart();
      expect(await f.vault.pathExists(f.path)).toBe(false);
      expect(await f.store.nodes()).toEqual([]);
      expect(await f.store.deferred()).toEqual([]);
    } finally { f.close(); }
  });

  it.each(['stat', 'presence'])('protects a revision change across a failed initial lookup (%s)', async (lookup) => {
    const f = await sharedFolderRemoval();
    await f.vault.writeBinary(f.path, bytes('shared'));
    const fail = async () => {
      f.vault.replacePreservingMtime(f.path, 'secret');
      throw new Error('lookup unavailable');
    };
    if (lookup === 'stat') vi.spyOn(f.vault, 'stat').mockImplementationOnce(fail);
    else vi.spyOn(f.vault, 'pathExists').mockImplementationOnce(fail);
    try {
      await expect(f.remove()).rejects.toThrow();
      await expect.soft(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('secret'));
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
    } finally { f.close(); }
  });

  it('protects a new revision during checkpoint recovery after disposal', async () => {
    const f = await sharedFolderRemoval(true, true);
    const mutate = f.store.mutate.bind(f.store);
    let armed = false;
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      const entry = mutation.putTreeNodes?.find((node) => node.id === FILE);
      if (entry?.removalAttempted) {
        armed = true;
        f.manager.dispose();
      } else if (armed && entry && !entry.removalProtected) {
        f.vault.replacePreservingMtime(f.path, '');
      }
    });
    try {
      await expect(f.remove()).rejects.toThrow('Unverified');
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
      await expect(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes(''));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { f.close(); }
  });

  it('keeps a private replacement across restart after an interrupted protection write', async () => {
    const f = await sharedFolderRemoval();
    await f.vault.writeBinary(f.path, bytes('shared'));
    vi.spyOn(f.store, 'fileStates').mockImplementationOnce(async () => {
      f.vault.replacePreservingMtime(f.path, 'secret');
      throw new Error('metadata unavailable');
    });
    const mutate = f.store.mutate.bind(f.store);
    let failed = false;
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      if (!failed && mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalProtected)) {
        failed = true;
        throw new Error('transaction aborted');
      }
      await mutate(mutation);
    });
    try {
      await expect(f.remove()).rejects.toThrow();
      expect(failed).toBe(true);
      await expect.soft(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('secret'));
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
    } finally { f.close(); }
  });

  it.each(['failed fileStates', 'checkpoint'] as const)(
    'protects a replacement with identical size and mtime across restart after %s', async (during) => {
      const f = await sharedFolderRemoval();
      await f.vault.writeBinary(f.path, bytes('shared'));
      const revision = f.vault.fileRevision(f.path);
      const original = await f.vault.stat(f.path);
      const replace = () => f.vault.replacePreservingMtime(f.path, 'secret');
      if (during === 'failed fileStates') {
        vi.spyOn(f.store, 'fileStates').mockImplementationOnce(async () => {
          replace();
          throw new Error('metadata unavailable');
        });
      } else {
        const mutate = f.store.mutate.bind(f.store);
        const checkpoint = vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
          await mutate(mutation);
          if (mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) {
            checkpoint.mockRestore();
            replace();
          }
        });
      }
      try {
        await expect(f.remove()).rejects.toThrow(during === 'failed fileStates' ? 'metadata unavailable' : 'Unverified');
        expect(await f.vault.stat(f.path, true)).toEqual(original);
        expect(f.vault.fileRevision(f.path)).not.toBe(revision);
        expect.soft(await f.store.nodes()).toContainEqual(expect.objectContaining({ id: FILE, removalProtected: true }));
        await expect.soft(f.restart()).rejects.toThrow('Unverified');
        expect(await f.vault.readBinary(f.path)).toEqual(bytes('secret'));
        expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      } finally { f.close(); }
    });

  it.each(['metadata read', 'placeholder stat'])('retries shared folder removal after a failed hook %s', async (failure) => {
    const placeholder = failure === 'placeholder stat';
    const f = await sharedFolderRemoval(placeholder);
    try {
      if (placeholder) vi.spyOn(f.vault, 'stat').mockRejectedValueOnce(new Error(failure));
      else {
        await f.vault.writeBinary(f.path, bytes('shared'));
        vi.spyOn(f.store, 'fileStates').mockRejectedValueOnce(new Error(failure));
      }
      await expect(f.remove()).rejects.toThrow(failure);
      expect(await f.vault.readBinary(f.path)).toEqual(bytes(placeholder ? '' : 'shared'));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      expect.soft((await f.store.nodes()).find((n) => n.id === FILE)).toEqual(f.nodes.get(FILE));
      await f.replay();
      await idle(f.manager);
      expect(f.vault.calls.filter((c) => c.method === (placeholder ? 'deleteFile' : 'removePermanent') &&
        c.path === f.path)).toHaveLength(1);
      expect(await f.vault.pathExists(f.path)).toBe(false);
      expect(await f.store.nodes()).toEqual([]);
      expect(await f.store.deferred()).toEqual([]);
    } finally { f.close(); }
  });

  it.each(['same size', 'same content', 'empty placeholder', 'unindexed', 'metadata failure', 'cached hash'] as const)(
    'protects a private replacement while fileStates is pending (%s)', async (replacement) => {
      const f = await sharedFolderRemoval();
      const placeholder = replacement === 'empty placeholder';
      const original = placeholder ? '' : 'shared';
      const occupant = replacement === 'same content' || placeholder ? original
        : replacement === 'unindexed' ? 'private' : 'secret';
      const hidden = replacement === 'unindexed' || replacement === 'cached hash';
      if (hidden) f.vault.addHiddenFile(f.path, original);
      else await f.vault.writeBinary(f.path, bytes(original));
      if (replacement === 'cached hash') {
        const stat = await f.vault.stat(f.path, true);
        vi.spyOn(f.vault, 'stat').mockResolvedValue(stat);
        const hash = await sha256Bytes(bytes(original));
        Object.assign(f.deps, { knownDiskHash: () => hash });
      }
      if (placeholder) {
        await f.store.putFileState({ nodeId: FILE, versionId: VERSION, sha256: f.nodes.get(FILE)!.syncedSha256,
          mtime: 0, size: 6, status: 'placeholder', pinned: false, placeholderPath: f.path });
      }
      const loading = deferred<void>();
      const finish = deferred<void>();
      const states = f.store.fileStates.bind(f.store);
      vi.spyOn(f.store, 'fileStates').mockImplementationOnce(async () => {
        loading.resolve();
        await finish.promise;
        if (replacement === 'metadata failure') throw new Error('metadata unavailable');
        return states();
      });
      try {
        const removing = f.remove();
        await loading.promise;
        if (hidden) f.vault.addHiddenFile(f.path, occupant);
        else await f.vault.writeBinary(f.path, bytes(occupant));
        finish.resolve();
        await expect.soft(removing).rejects.toThrow(replacement === 'metadata failure' ? 'metadata unavailable' : 'Unverified');
        await expect.soft(f.replay()).rejects.toThrow('Unverified');
        expect(f.vault.calls.filter((c) => (c.method === 'removePermanent' || c.method === 'deleteFile') &&
          c.path === f.path)).toEqual([]);
        expect(await f.vault.readBinary(f.path)).toEqual(bytes(occupant));
        expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      } finally { finish.resolve(); f.close(); }
    });

  it('retains the veto if checkpoint verification and recovery both lack a physical stat', async () => {
    const f = await sharedFolderRemoval();
    f.vault.addHiddenFile(f.path, 'shared');
    let outage = false;
    const stat = f.vault.stat.bind(f.vault);
    vi.spyOn(f.vault, 'stat').mockImplementation(async (...args) => {
      if (outage) throw new Error('stat outage');
      return stat(...args);
    });
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) outage = true;
    });
    try {
      await expect(f.remove()).rejects.toThrow('stat outage');
      expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id: FILE, removalProtected: true }));
      f.vault.addHiddenFile(f.path, 'secret');
      outage = false;
      await expect(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readText(f.path)).toBe('secret');
    } finally { f.close(); }
  });

  it.each(['same stat', 'stat unavailable'])('keeps an unindexed checkpoint replacement through restart (%s)', async (fault) => {
    const f = await sharedFolderRemoval();
    f.vault.addHiddenFile(f.path, 'shared');
    const original = await f.vault.stat(f.path, true);
    const stat = f.vault.stat.bind(f.vault);
    let replaced = false, unavailable = false;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (path, physical) => {
      if (path !== f.path || !physical || !replaced) return stat(path, physical);
      if (unavailable) throw new Error('stat unavailable');
      return stat(path, physical);
    });
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (!replaced && mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) {
        replaced = true;
        unavailable = fault === 'stat unavailable';
        f.vault.addHiddenFile(f.path, 'secret');
        if (!unavailable) f.vault['hiddenEntries'].get(f.path)!.mtime = original!.mtime;
      }
    });
    try {
      await expect.soft(f.remove()).rejects.toThrow();
      expect(replaced).toBe(true);
      unavailable = false;
      await expect.soft(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('secret'));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { f.close(); }
  });

  it('protects a private replacement reaching disk during the removal checkpoint before its vault event', async () => {
    const f = await sharedFolderRemoval();
    f.vault.addHiddenFile(f.path, 'shared');
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) {
        f.vault.addHiddenFile(f.path, 'private');
      }
    });
    try {
      await expect.soft(f.remove()).rejects.toThrow('Unverified');
      await expect.soft(f.replay()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('private'));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { f.close(); }
  });

  it.each([
    { placeholder: false, during: 'physical lookup' }, { placeholder: true, during: 'physical lookup' },
    { placeholder: false, during: 'checkpoint' }, { placeholder: true, during: 'checkpoint' },
  ])('defers a delayed vault event during the removal $during until the path clears (placeholder=$placeholder)', async ({ placeholder, during }) => {
    const f = await sharedFolderRemoval(placeholder);
    if (!placeholder) await f.vault.writeBinary(f.path, bytes('shared'));
    let delayed = true;
    const emit = () => {
      delayed = false;
      f.vault.emit({ type: 'modify', path: f.path, kind: 'file' });
    };
    if (during === 'checkpoint') {
      const mutate = f.store.mutate.bind(f.store);
      vi.spyOn(f.store, 'mutate').mockImplementation(async (mutation) => {
        await mutate(mutation);
        if (delayed && mutation.putTreeNodes?.some((node) => node.id === FILE && node.removalAttempted)) emit();
      });
    } else {
      const exists = f.vault.pathExists.bind(f.vault);
      let lookups = 0;
      vi.spyOn(f.vault, 'pathExists').mockImplementation(async (path) => {
        const present = await exists(path);
        if (path === f.path && ++lookups === 2) emit();
        return present;
      });
    }
    try {
      await expect(f.remove()).rejects.toThrow('Unverified');
      expect(delayed).toBe(false);
      expect(await f.vault.readBinary(f.path)).toEqual(bytes(placeholder ? '' : 'shared'));
      // A late modify increments the same revision as a same-stat replacement.
      // It cannot certify ownership, even when the bytes still match.
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
      const replayStart = f.vault.calls.length;
      await expect(f.replay()).rejects.toThrow('Unverified');
      await f.vault.rename(f.path, 'Local.bin');
      await f.replay();
      expect(f.vault.calls.slice(replayStart).filter((c) => c.method === (placeholder ? 'deleteFile' : 'removePermanent') &&
        c.path === f.path)).toHaveLength(0);
      expect(await f.vault.readBinary('Local.bin')).toEqual(bytes(placeholder ? '' : 'shared'));
      expect(await f.vault.pathExists(f.path)).toBe(false);
      expect(await f.store.nodes()).toEqual([]);
      expect(await f.store.deferred()).toEqual([]);
    } finally { f.close(); }
  });

  it('protects a same-size replacement of a download finishing during removal', async () => {
    const f = await sharedFolderRemoval();
    const writing = deferred<void>();
    const finish = deferred<void>();
    const write = f.vault.writeBinary.bind(f.vault);
    vi.spyOn(f.vault, 'writeBinary').mockImplementationOnce(async (path, data) => {
      writing.resolve();
      await finish.promise;
      await write(path, data);
      await write(path, bytes('secret'));
    });
    const before = f.manager.beforeRemoteRemoval.bind(f.manager);
    vi.spyOn(f.manager, 'beforeRemoteRemoval').mockImplementation(async (...args) => {
      finish.resolve();
      return before(...args);
    });
    const downloading = f.manager.start();
    try {
      await writing.promise;
      await expect.soft(f.remove()).rejects.toThrow('Unverified');
      await downloading;
      await expect.soft(f.replay()).rejects.toThrow('Unverified');
      expect(f.vault.calls).not.toContainEqual({ method: 'removePermanent', path: f.path, kind: 'file' });
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('secret'));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { finish.resolve(); await downloading; f.close(); }
  });

  it.each([false, true])('removes a shared download that finishes during the removal hook (delayed=%s)', async (delayed) => {
    const f = await sharedFolderRemoval();
    const writing = deferred<void>();
    const finish = deferred<void>();
    const write = f.vault.writeBinary.bind(f.vault);
    vi.spyOn(f.vault, 'writeBinary').mockImplementationOnce(async (path, data) => {
      writing.resolve();
      await finish.promise;
      // In the slower case the adapter doesn't finish until another local
      // transaction has completed. Cancelling the job cannot stop this write.
      if (delayed) expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      await write(path, data);
    });
    const before = f.manager.beforeRemoteRemoval.bind(f.manager);
    vi.spyOn(f.manager, 'beforeRemoteRemoval').mockImplementation(async (...args) => {
      finish.resolve();
      return before(...args);
    });
    const downloading = f.manager.start();
    try {
      await writing.promise;
      expect(await f.vault.pathExists(f.path)).toBe(false);
      await f.remove();
      await downloading;
      await idle(f.manager);
      expect(f.vault.calls).toContainEqual({ method: 'writeBinary', path: f.path, data: bytes('shared') });
      expect(await f.store.nodes()).toEqual([]);
      expect(await f.store.deferred()).toEqual([]);
      expect(await f.vault.pathExists(f.path)).toBe(false);
      expect(f.vault.calls).toContainEqual({ method: 'removePermanent', path: f.path, kind: 'file' });
    } finally { finish.resolve(); await downloading; f.close(); }
  });

  it.each(['vault event', 'disk only'])('defers shared removal if the file changes during the absence check (%s)', async (change) => {
    const f = await sharedFolderRemoval();
    const exists = f.vault.pathExists.bind(f.vault);
    vi.spyOn(f.vault, 'pathExists').mockImplementationOnce(async (path) => {
      if (change === 'disk only') {
        f.vault.addHiddenFile(path, 'racing write');
        return exists(path);
      }
      const present = await exists(path);
      await f.vault.writeBinary(path, bytes('racing write'));
      return present;
    });
    try {
      await expect(f.remove()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('racing write'));
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
      await expect(f.restart()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('racing write'));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { f.close(); }
  });

  it('retries shared folder removal after an unstable placeholder stat', async () => {
    const f = await sharedFolderRemoval(true);
    const stat = f.vault.stat.bind(f.vault);
    vi.spyOn(f.vault, 'stat').mockImplementationOnce(async (path) => {
      const empty = await stat(path);
      await f.vault.writeBinary(path, bytes('filled'));
      return empty;
    });
    try {
      await expect(f.remove()).rejects.toThrow('Unverified');
      expect(await f.store.nodes()).toContainEqual({ ...f.nodes.get(FILE), removalProtected: true });
      await expect(f.replay()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('filled'));
      await f.vault.rename(f.path, 'Filled.bin');
      await f.replay();
      expect(f.vault.calls).not.toContainEqual({ method: 'deleteFile', path: f.path });
      expect(f.vault.calls).not.toContainEqual({ method: 'removePermanent', path: f.path, kind: 'file' });
      expect(await f.vault.readBinary('Filled.bin')).toEqual(bytes('filled'));
      expect(await f.store.deferred()).toEqual([]);
    } finally { f.close(); }
  });

  it.each([true, false])('protects a replacement after an ambiguous shared placeholder deletion (throws=%s)', async (throws) => {
    const f = await sharedFolderRemoval(true);
    const remove = f.vault.deleteFile.bind(f.vault);
    vi.spyOn(f.vault, 'deleteFile').mockImplementationOnce(async (...args) => {
      await remove(...args);
      await f.vault.writeBinary(f.path, bytes('private'));
      if (throws) throw new Error('unknown deletion result');
    });
    try {
      await expect(f.remove()).rejects.toThrow(throws ? 'unknown deletion result' : 'Unverified');
      await expect(f.replay()).rejects.toThrow('Unverified');
      expect(await f.vault.readBinary(f.path)).toEqual(bytes('private'));
      expect(await f.store.nodes()).toContainEqual(expect.objectContaining({ id: FILE, removalAttempted: true }));
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
      expect(f.vault.deleteFile).toHaveBeenCalledTimes(1);
    } finally { f.close(); }
  });

  it('cannot restart a shared download after an interrupted child deletion', async () => {
    const f = await sharedFolderRemoval();
    await f.vault.writeBinary(f.path, bytes('shared'));
    const remove = f.vault.removePermanent.bind(f.vault);
    vi.spyOn(f.vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      await remove(...args);
      throw new Error('unknown deletion result');
    });
    try {
      await expect(f.remove()).rejects.toThrow('unknown deletion result');
      await idle(f.manager);
      f.manager.dispose();
      const tracked = new Map((await f.store.nodes()).map((n) => [n.id, n]));
      f.deps.nodes = () => tracked;
      await f.makeManager().start();
      expect(f.api.downloadRange).not.toHaveBeenCalled();
      expect(await f.vault.pathExists(f.path)).toBe(false);
      expect(await f.store.deferred()).toMatchObject([{ event: f.event }]);
    } finally { f.close(); }
  });

  it.each(['permanent', 'trash'] as const)('beforeRemoteRemoval deletes a still-empty placeholder outright without a transfer (%s)', async (mode) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.manager.beforeRemoteRemoval(FILE, mode);
    expect(await f.vault.stat('asset.bin')).toBeNull();
    expect(f.vault.calls.filter((call) => call.method === 'deleteFile')).toHaveLength(1);
    expect(f.vault.calls.some((call) => call.method === 'trash')).toBe(false);
    expect(f.splitOccupied).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it.each([false, true])('remote removal leaves a filled placeholder for the tree (refused=%s)', async (refused) => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    await f.vault.writeBinary('asset.bin', bytes('local'));
    if (refused) f.api.startUpload.mockRejectedValue(quotaError());
    await f.manager.beforeRemoteRemoval(FILE, 'trash');
    expect(f.vault.calls.some((call) => call.method === 'deleteFile')).toBe(false);
    expect(f.splitOccupied).not.toHaveBeenCalled();
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('local'));
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('upgrade: not-downloaded states become placeholders without transfers', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0, legacy: true });
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder-pending' }]);
    await f.manager.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it.each(['', 'user', 'large'])('upgrade: an occupied not-downloaded path follows the occupied-path rule (%s)', async (local) => {
    const f = await fixture({ local, remote: 'large', mobile: true, threshold: 0, legacy: true });
    await f.manager.start();
    if (local === 'large') {
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(await f.store.fileStates()).toMatchObject([{ status: 'synced' }]);
    } else {
      expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes(local));
      expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
      expect(await f.store.fileStates()).toMatchObject([{ status: 'placeholder' }]);
    }
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('a disposed manager receiving upload_mismatch cannot replace a newer pending commit intent', async () => {
    const f = await fixture({ local: 'A' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.api.startUpload.mockImplementationOnce(async () => {
      await gate;
      throw new SyncApiError('upload_mismatch', 'late mismatch');
    });
    const oldRequest = changed(f.manager, FILE);
    await waitFor(() => f.api.startUpload.mock.calls.length === 1);
    f.manager.dispose();

    await f.vault.writeBinary('asset.bin', bytes('B'));
    f.recordCommitted.mockRejectedValueOnce(new Error('interrupted acknowledgement'));
    const replacement = f.makeManager();
    await replacement.start();
    const pendingB = (await f.store.transfers())[0]!;
    expect(pendingB.intentId).toBe(f.api.committed[0]!.request.intent_id);
    replacement.dispose();

    const hashC = await sha256Bytes(bytes('C'));
    const other = await f.api.startUpload(VAULT, {
      node_id: FILE, intent_id: 'c'.repeat(32), sha256: hashC, size: 1, base_version_id: null,
    });
    await f.api.putPiece(other.upload_id!, 0, bytes('C'), hashC);
    const winner = await f.api.commitUpload(other.upload_id!);
    await f.remote('C', winner.version_id);
    await f.store.mutate({ putTreeNodes: [...f.nodes.values()] });
    const cancellations = f.api.cancelUploadIntent.mock.calls.length;
    release();
    await oldRequest;
    expect.soft(await f.store.transfers()).toEqual([pendingB]);
    expect.soft(f.api.cancelUploadIntent).toHaveBeenCalledTimes(cancellations);

    await f.makeManager().start();
    expect.soft(f.api.committed.map((entry) => entry.data)).toEqual([bytes('B'), bytes('C')]);
    expect.soft(f.vault.binary('asset.bin')).toEqual(bytes('C'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it.each([
    'upload', 'committed replay', 'superseded upload', 'removed intent', 'legacy removal',
    'mismatch', 'expired upload', 'too large', 'server refusal', 'unchanged queued file',
    'download', 'occupied download', 'deferred download', 'removal',
    'placeholder download', 'placeholder removal',
  ] as const)('refuses every durable write after disposal across %s awaits', async (scenario) => {
    const exercise = async (stopAfter: number) => {
      const placeholder = scenario.startsWith('placeholder');
      const downloading = scenario.includes('download');
      const f = await fixture(placeholder ? { remote: 'remote', mobile: true, threshold: 0 } : downloading
        ? { remote: 'remote', ...(scenario === 'occupied download' ? { local: 'occupied' } : {}),
          mobile: scenario === 'deferred download', threshold: 0 }
        : { local: scenario === 'unchanged queued file' ? 'A' : 'B', max: scenario === 'too large' ? 0 : 100 });
      if (placeholder) await f.manager.start();
      if (['superseded upload', 'removed intent', 'legacy removal', 'unchanged queued file', 'too large'].includes(scenario)) {
        await f.baseline('A');
        await f.store.putTransfer({
          nodeId: FILE, uploadId: VERSION, sha256: await sha256Bytes(bytes('A')), size: 1,
          baseVersionId: null, queuedAt: 1,
          ...(scenario === 'legacy removal' ? {} : { intentId: 'a'.repeat(32) }),
        });
        if (scenario === 'removed intent' || scenario === 'legacy removal') f.nodes.clear();
      }
      if (scenario === 'committed replay') {
        f.recordCommitted.mockRejectedValueOnce(networkError());
        await changed(f.manager, FILE);
        f.manager.dispose();
        f.manager = f.makeManager();
      }
      if (scenario === 'mismatch') f.api.startUpload.mockRejectedValue(new SyncApiError('upload_mismatch', 'mismatch'));
      if (scenario === 'expired upload') f.api.putPiece.mockRejectedValue(new SyncApiError('not_found', 'expired'));
      if (scenario === 'server refusal') f.api.startUpload.mockRejectedValue(new SyncApiError('file_too_large', 'limit'));
      if (scenario === 'removal') f.api.startUpload.mockRejectedValue(quotaError());

      const boundaries: string[] = [];
      const lateWrites: string[] = [];
      let disposed = false;
      const dispose = () => { f.manager.dispose(); disposed = true; };
      // The root's upload-readiness listener must also be inert after disposal.
      f.afterCommit.mockImplementation(() => {
        if (disposed) lateWrites.push('afterCommit');
        return undefined;
      });
      // Complete an operation already in flight, then dispose before its caller resumes.
      // Sweep every observed boundary, including rejected operations and repeated writes.
      const observe = <Args extends unknown[], Result>(name: string, call: (...args: Args) => Promise<Result>, writes = false) =>
        async (...args: Args): Promise<Result> => {
          if (writes && disposed) lateWrites.push(name);
          try { return await call(...args); }
          finally {
            boundaries.push(name);
            if (boundaries.length === stopAfter) dispose();
          }
        };
      f.store.fileStates = observe('fileStates', f.store.fileStates.bind(f.store));
      f.store.transfers = observe('transfers', f.store.transfers.bind(f.store));
      f.store.putTransfer = observe('putTransfer', f.store.putTransfer.bind(f.store), true);
      f.store.deleteTransfer = observe('deleteTransfer', f.store.deleteTransfer.bind(f.store), true);
      f.store.putFileState = observe('putFileState', f.store.putFileState.bind(f.store), true);
      f.store.deleteFileState = observe('deleteFileState', f.store.deleteFileState.bind(f.store), true);
      f.store.mutate = observe('tree acknowledgement', f.store.mutate.bind(f.store), true);
      f.vault.stat = observe('stat', f.vault.stat.bind(f.vault));
      f.vault.readBinary = observe('readBinary', f.vault.readBinary.bind(f.vault));
      f.vault.writeBinary = observe('writeBinary', f.vault.writeBinary.bind(f.vault), true);
      f.vault.createEmptyFile = observe('createEmptyFile', f.vault.createEmptyFile.bind(f.vault), true);
      f.vault.deleteFile = observe('deleteFile', f.vault.deleteFile.bind(f.vault), true);
      f.recordCommitted.mockImplementation(observe('recordCommitted', f.recordCommitted.getMockImplementation()!, true));
      f.splitOccupied.mockImplementation(observe('splitOccupied', f.splitOccupied.getMockImplementation()!, true));
      f.api.startUpload.mockImplementation(observe('startUpload', f.api.startUpload.getMockImplementation()!, true));
      f.api.putPiece.mockImplementation(observe('putPiece', f.api.putPiece.getMockImplementation()!, true));
      f.api.commitUpload.mockImplementation(observe('commitUpload', f.api.commitUpload.getMockImplementation()!, true));
      f.api.cancelUpload.mockImplementation(observe('cancelUpload', f.api.cancelUpload.getMockImplementation()!, true));
      f.api.cancelUploadIntent.mockImplementation(observe('cancelUploadIntent', f.api.cancelUploadIntent.getMockImplementation()!, true));
      f.api.downloadRange.mockImplementation(observe('downloadRange', f.api.downloadRange.getMockImplementation()!));

      try {
        if (stopAfter === 0) dispose();
        const operation = scenario === 'removal' || scenario === 'placeholder removal' ? f.manager.beforeRemoteRemoval(FILE, 'trash')
          : scenario === 'download' || scenario === 'placeholder download' ? f.manager.downloadAll() : f.manager.start();
        await operation.catch((error: unknown) => { if (!disposed) throw error; });
        await idle(f.manager);
        if (Number.isFinite(stopAfter)) {
          expect(disposed, `unreached boundary ${stopAfter}`).toBe(true);
          // Public entry points and scheduled retries must remain inert too.
          await f.manager.start();
          await f.manager.fileCreatedLocally(FILE);
          await f.manager.localChanged(FILE);
          await f.manager.fileContentChanged(FILE);
          await f.manager.fileRemoved(FILE);
          await f.manager.download(FILE);
          await f.manager.downloadAll();
          await f.manager.refreshStorage();
          await expect(f.manager.beforeRemoteRemoval(FILE, 'trash')).rejects.toThrow('disposed');
          f.clock.advance(60 * 60_000);
          await idle(f.manager);
          expect(lateWrites, `disposed after ${stopAfter}: ${boundaries[stopAfter - 1] ?? 'entry'}`).toEqual([]);
        }
        return boundaries;
      } finally {
        f.manager.dispose();
        f.store.close();
      }
    };
    const uninterrupted = await exercise(Infinity);
    expect(uninterrupted.length).toBeGreaterThan(0);
    // Each boundary repeats a full IndexedDB setup and transfer. Allow the
    // entire sweep to finish even with concurrent workers sharing half a CPU.
    for (let boundary = 0; boundary <= uninterrupted.length; boundary++) await exercise(boundary);
  }, 20_000);

  it('cancelling a start that never reached the server cannot recommit abandoned owner-held bytes', async () => {
    const f = await fixture({ local: 'A' });
    await changed(f.manager, FILE);
    await f.vault.writeBinary('asset.bin', bytes('B'));
    await changed(f.manager, FILE);
    await f.vault.writeBinary('asset.bin', bytes('A'));
    f.api.startUpload.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const abandoned = (await f.store.transfers())[0]!;
    f.manager.dispose();
    await f.vault.writeBinary('asset.bin', bytes('B'));
    const starts = f.api.startUpload.mock.calls.length;
    await f.makeManager().start();
    expect(f.api.committed.map((entry) => entry.data)).toEqual([bytes('A'), bytes('B')]);
    expect(f.api.startUpload).toHaveBeenCalledTimes(starts);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(abandoned.intentId);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('B'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it('an intent retains its explicit null base after downloadAll records a newer remote baseline', async () => {
    const f = await fixture({ local: 'A' });
    f.api.putPiece.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const intent = (await f.store.transfers())[0]!.intentId;
    await f.remote('B');
    await f.manager.downloadAll().catch(() => undefined);
    f.clock.advance(1_000);
    await idle(f.manager);
    f.clock.advance(2_000);
    await idle(f.manager);
    expect(f.api.startUpload.mock.calls.map(([, request]) => request.base_version_id)).toEqual([null, null, null]);
    expect(f.api.committed.at(-1)?.request.intent_id).toBe(intent);
    expect(f.api.committed.at(-1)?.data).toEqual(bytes('A'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it('an upload mismatch cancels the old intent and retries a new intent from current state', async () => {
    const f = await fixture({ local: 'old' });
    await f.baseline('old');
    await f.vault.writeBinary('asset.bin', bytes('new'));
    const start = f.api.startUpload.getMockImplementation()!;
    let rejectedIntent: string | undefined;
    f.api.startUpload.mockImplementation(async (...args) => {
      rejectedIntent ??= args[1].intent_id;
      if (args[1].intent_id === rejectedIntent) throw new SyncApiError('upload_mismatch', 'immutable intent');
      return start(...args);
    });
    await changed(f.manager, FILE);
    f.clock.advance(1_000);
    await idle(f.manager);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(rejectedIntent);
    expect(f.api.committed.at(-1)?.request).toMatchObject({ base_version_id: VERSION });
    expect(f.api.committed.at(-1)?.request.intent_id).not.toBe(rejectedIntent);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('growth past the limit during owner removal still goes to trash', async () => {
    const f = await fixture({ local: 'fits', max: 4 });
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 4,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    await tree.start();
    f.deps.nodes = () => tree.trackedNodes();
    f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
    Object.assign(f.manager, { started: false });
    await f.vault.writeBinary('asset.bin', bytes('now too large'));
    try {
      await tree.applyRemotePage([{ seq: 1, kind: 'node.removed', node_id: FILE, node: null }], false, 1);
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.vault.calls).toContainEqual({ method: 'trash', path: 'asset.bin' });
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(await f.store.unsyncable()).toEqual([]);
      expect(await f.store.cursor()).toBe(1);
    } finally { tree.dispose(); }
  });

  it('an unreadable attachment leaves other files free to upload during startup retry', async () => {
    const f = await fixture({ local: 'unreadable' });
    await f.vault.writeText('other.bin', 'working');
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin', name: 'other.bin' });
    await f.store.mutate({ putNodes: [...f.nodes.values()] });
    const read = f.vault.readBinary.bind(f.vault);
    vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      if (path === 'asset.bin') throw new Error('permission denied');
      return read(path);
    });
    await expect(f.manager.start()).rejects.toThrow('permission denied');
    await idle(f.manager);
    expect(f.api.committed.map(({ request }) => request.node_id)).toEqual([OTHER]);
    expect(await inventory(f)).toMatchObject({ blocked: 1, progressing: 0, discardCount: 1 });
  });

  it('background startup retries a transient disk failure without another vault event', async () => {
    const f = await fixture({ local: 'unsent' });
    vi.spyOn(f.vault, 'stat').mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    await expect(f.manager.start()).rejects.toThrow('disk temporarily unavailable');
    expect(f.startStates).toEqual([
      { state: 'starting' },
      { state: 'failed', error: expect.objectContaining({ message: 'disk temporarily unavailable' }), retryPending: true },
    ]);
    f.clock.advance(1_000);
    await idle(f.manager);
    expect(f.startStates.map(({ state }) => state)).toEqual(['starting', 'failed', 'starting', 'started']);
    expect(f.api.committed).toHaveLength(1);
  });

  it.each(['download', 'downloadAll'] as const)('%s demand joins an in-flight start and coalesces one follow-up reconciliation', async (method) => {
    const f = await fixture({ local: 'same', remote: 'same' });
    await f.baseline('same');
    const first = deferred<void>();
    const second = deferred<void>();
    const probe = f.manager as unknown as {
      waitForLaneJobs(keys?: ReadonlySet<string>, throwErrors?: boolean): Promise<void>;
    };
    const wait = probe.waitForLaneJobs.bind(f.manager);
    let passes = 0;
    let active = 0;
    let maximum = 0;
    vi.spyOn(probe, 'waitForLaneJobs').mockImplementation(async (keys, throwErrors) => {
      if (keys === undefined && throwErrors === false) {
        const pass = ++passes;
        maximum = Math.max(maximum, ++active);
        try { await (pass === 1 ? first : second).promise; }
        finally { active--; }
      }
      await wait(keys, throwErrors);
    });
    const starts = vi.spyOn(f.manager, 'start');
    const initial = f.manager.start();
    const completed = vi.fn();
    let demand: Promise<void> | undefined;
    const joined: Promise<void>[] = [];
    try {
      await vi.waitFor(() => expect(passes).toBe(1));
      demand = (method === 'download' ? f.manager.download(FILE) : f.manager.downloadAll()).then(completed);
      await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(2));
      expect(starts.mock.results[1]?.value).toBe(initial);
      joined.push(f.manager.start(), f.manager.start());
      for (const promise of joined) expect(promise).toBe(initial);
      expect(passes).toBe(1);
      // Finish the demand's serial work, then add a file only a full new pass sees.
      await f.manager.hydrateStatus();
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, name: 'late.bin', path: 'late.bin' });
      await f.remote('arrived during startup', '5'.repeat(32), OTHER);
      await f.store.mutate({ putTreeNodes: [f.nodes.get(OTHER)!] });
      first.resolve();
      await vi.waitFor(() => expect(passes).toBe(2));
      expect(maximum).toBe(1);
      expect(completed).not.toHaveBeenCalled();
      expect(f.startStates.some(({ state }) => state === 'started')).toBe(false);
      second.resolve();
      await Promise.all([initial, demand, ...joined]);
      expect(passes).toBe(2);
      expect(completed).toHaveBeenCalledOnce();
      expect(f.startStates.at(-1)).toEqual({ state: 'started' });
      expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('same'));
      expect(f.vault.binary('late.bin')).toEqual(bytes('arrived during startup'));
    } finally {
      first.resolve();
      second.resolve();
      await Promise.allSettled([initial, demand, ...joined]);
    }
  });

  it.each(['download', 'downloadAll'] as const)('publishes cancelled startup retry before %s demand work', async (method) => {
    const f = await fixture({ remote: 'remote bytes' });
    const failure = new Error('disk temporarily unavailable');
    vi.spyOn(f.vault, 'stat').mockRejectedValueOnce(failure);
    await expect(f.manager.start()).rejects.toThrow(failure);
    expect(f.clock.timers.size).toBe(1);
    const pin = deferred<void>();
    vi.spyOn(f.store, 'putFileState').mockImplementationOnce(async () => { await pin.promise; });
    const demand = method === 'download' ? f.manager.download(FILE) : f.manager.downloadAll();
    const outcome = demand.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(f.clock.timers.size).toBe(0));
      expect(f.startStates.at(-1)).toEqual({ state: 'failed', error: failure, retryPending: false });
    } finally {
      pin.reject(new Error('pin failed'));
      await outcome;
    }
    expect(await outcome).toMatchObject({ message: 'pin failed' });
    await (method === 'download' ? f.manager.download(FILE) : f.manager.downloadAll());
    expect(f.startStates.at(-1)).toEqual({ state: 'started' });
    expect(f.vault.binary('asset.bin')).toEqual(bytes('remote bytes'));
  });

  it('publishes terminal startup failure when disposal cancels its retry', async () => {
    const f = await fixture({ local: 'unsent' });
    vi.spyOn(f.vault, 'stat').mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    await expect(f.manager.start()).rejects.toThrow('disk temporarily unavailable');
    f.manager.dispose();
    expect(f.clock.timers.size).toBe(0);
    expect(f.startStates.at(-1)).toMatchObject({ state: 'failed', retryPending: false });
    f.clock.advance(1_000);
    expect(f.api.committed).toHaveLength(0);
  });

  it('removal after consecutive upload failures does not retry the network', async () => {
    const f = await fixture({ local: 'unsent' });
    f.api.startUpload.mockRejectedValue(networkError());
    await changed(f.manager, FILE);
    f.clock.advance(1_000);
    await idle(f.manager);
    expect(f.api.startUpload).toHaveBeenCalledTimes(3); // Early announce plus two sender attempts.
    await f.manager.beforeRemoteRemoval(FILE, 'trash');
    expect(f.api.startUpload).toHaveBeenCalledTimes(3);
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('unsent'));
  });

  it.each(['paused', 'pending', 'announcement'] as const)('P3 F20 / P3b F20r a %s upload cannot block removal and the following note edit', async (state) => {
    const lane = new TransferLane();
    const f = await fixture({ local: 'old', remote: 'old', transferLane: lane });
    await f.baseline('old');
    await f.manager.start();
    const note = { ...f.nodes.get(FILE)!, id: OTHER, name: 'Note.md', path: 'Note.md', kind: 'note' as const };
    await f.vault.writeText('Note.md', 'note');
    await f.store.mutate({ putTreeNodes: [note] });
    const docs = { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() };
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100, docs,
    });
    await tree.start();
    f.deps.nodes = () => tree.trackedNodes();
    f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
    const gate = deferred<void>();
    const entered = deferred<void>();
    const startUpload = f.api.startUpload.getMockImplementation()!;
    const putPiece = f.api.putPiece.getMockImplementation()!;
    if (state === 'paused') lane.pause();
    else if (state === 'announcement') f.api.startUpload.mockImplementation(async (...args) => {
      entered.resolve(); await gate.promise; return startUpload(...args);
    });
    else f.api.putPiece.mockImplementation(async (...args) => { await gate.promise; return putPiece(...args); });
    await f.vault.writeBinary('asset.bin', bytes('unsent'));
    await f.manager.localChanged(FILE);
    if (state === 'announcement') await entered.promise;
    else await waitFor(() => lane.transfers().length > 0);
    const applying = tree.applyRemotePage([
      { seq: 1, kind: 'node.removed', node_id: FILE, node: null },
      { seq: 2, kind: 'note.content', node_id: OTHER, node: null },
    ], false, 2);
    try {
      await waitFor(() => docs.noteChangedRemotely.mock.calls.length === 1);
      await applying;
      expect(f.vault.calls).toContainEqual({ method: 'trash', path: 'asset.bin' });
      expect(await f.store.cursor()).toBe(2);
      expect(await f.store.unsyncable()).toEqual([]);
      gate.resolve();
      lane.resume();
      await idle(f.manager);
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.api.committed).toEqual([]);
    } finally {
      f.manager.dispose(); gate.resolve(); await applying.catch(() => undefined); tree.dispose();
    }
  });

  it.each(['quota', 'network'] as const)('a %s-blocked removal trashes owner bytes and processes the following note event', async (failure) => {
    const f = await fixture({ local: 'unsent' });
    const note = { ...f.nodes.get(FILE)!, id: OTHER, name: 'Note.md', path: 'Note.md', kind: 'note' as const };
    await f.vault.writeText('Note.md', 'note');
    await f.store.mutate({ putTreeNodes: [note] });
    const docs = { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() };
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'iPad', files: f.manager, maxFileBytes: () => 100, docs,
    });
    await tree.start();
    f.deps.nodes = () => tree.trackedNodes();
    f.splitOccupied.mockImplementation((id, localOnly) => tree.splitOccupiedFile(id, localOnly));
    f.api.startUpload.mockRejectedValue(failure === 'quota' ? quotaError() : networkError());
    // Ordinary hooks are gated; the removal hook still runs.
    Object.assign(f.manager, { started: false });
    const applying = tree.applyRemotePage([
      { seq: 1, kind: 'node.removed', node_id: FILE, node: null },
      { seq: 2, kind: 'note.content', node_id: OTHER, node: null },
    ], false, 2);
    try {
      await waitFor(() => docs.noteChangedRemotely.mock.calls.length === 1);
      await applying;
      expect(f.api.startUpload).not.toHaveBeenCalled();
      expect(f.vault.calls).toContainEqual({ method: 'trash', path: 'asset.bin' });
      expect(await f.vault.stat('asset.bin')).toBeNull();
      expect(await f.store.unsyncable()).toEqual([]);
      expect((await f.store.nodes()).map((node) => node.path)).toEqual(['Note.md']);
      expect(await f.store.queued()).toEqual([]);
      expect(await f.store.cursor()).toBe(2);
    } finally {
      f.manager.dispose();
      await applying.catch(() => undefined);
      tree.dispose();
    }
  });

  it('explicit download rejects range failures while background retries remain queued', async () => {
    const f = await fixture({ remote: 'remote', mobile: true, threshold: 0 });
    await f.manager.start();
    f.api.downloadRange.mockRejectedValueOnce(networkError());
    await expect(f.manager.download(FILE)).rejects.toMatchObject({ kind: 'network' });
    expect(f.manager.status().queued).toBe(1);
    f.clock.advance(1_000);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('remote'));
  });

  it('a newer feed event before a delayed commit acknowledgement ends with the newer bytes on disk', async () => {
    const f = await fixture({ local: 'A' });
    const tree = new TreeSync({
      api: { getTree: vi.fn(), applyOps: vi.fn() }, store: f.store, adapter: f.vault,
      vaultId: VAULT, deviceName: 'A', files: f.manager, maxFileBytes: () => 100,
      docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() },
    });
    await tree.start();
    f.deps.nodes = () => tree.trackedNodes();
    f.recordCommitted.mockImplementation((id, content) => tree.recordFileCommitted(id, content));
    const commit = f.api.commitUpload.getMockImplementation()!;
    f.api.commitUpload.mockImplementation(async (id) => {
      const ack = await commit(id);
      const content = { version_id: VERSION, sha256: await sha256Bytes(bytes('B')), size: 1, seq: 2 };
      f.api.contents.set(VERSION, bytes('B'));
      await tree.applyRemotePage([{ seq: 2, kind: 'node.upsert', node_id: FILE,
        node: { ...ack.node, content } }], false, 2);
      expect(tree.trackedNodes().get(FILE)?.contentVersionId).toBe(VERSION);
      return ack;
    });
    try {
      await changed(f.manager, FILE);
      await idle(f.manager);
      expect(f.vault.binary('asset.bin')).toEqual(bytes('B'));
      expect(await f.store.fileStates()).toMatchObject([{ versionId: VERSION, seq: 2 }]);
      expect(await f.store.transfers()).toEqual([]);
    } finally { tree.dispose(); }
  });

  it('a revert to the previous receipt after acknowledgement is pending and uploads on restart', async () => {
    const f = await fixture({ local: 'A', remote: 'A' });
    await f.baseline('A', { seq: 1 });
    await f.vault.writeText('asset.bin', 'B');
    f.recordCommitted.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    expect(await f.store.transfers()).toMatchObject([{ acknowledgedSeq: 2 }]);
    expect((await inventory(f)).entries).toEqual([]);
    await f.vault.writeText('asset.bin', 'A');
    expect(await inventory(f)).toMatchObject({ notUploaded: 1, discardCount: 1 });
    f.manager.dispose();
    const restarted = f.makeManager();
    await restarted.start();
    await idle(restarted);
    expect(f.api.committed.map(({ data }) => data)).toEqual([bytes('B'), bytes('A')]);
    expect((await inventory(f, restarted)).entries).toEqual([]);
  });

  it('acknowledgement recovery hands the original intent and later revert to the new root after a split', async () => {
    const f = await fixture({ local: 'A', remote: 'A' });
    await f.baseline('A', { seq: 1 });
    await f.vault.writeText('asset.bin', 'B');
    f.recordCommitted.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const original = f.api.committed[0]!;
    const checkpoint = await f.store.transfers();
    expect(checkpoint).toMatchObject([{ intentId: original.request.intent_id, acknowledgedSeq: 2 }]);
    f.manager.dispose();
    await f.vault.writeText('asset.bin', 'A');

    const onMoved = vi.fn();
    const parent = new FileManager({ ...f.deps, onMoved });
    managers.push(parent);
    f.api.startUpload.mockClear().mockRejectedValueOnce(new SyncApiError('moved', 'Moved', { rootId: OTHER }));
    await parent.start();
    await idle(parent);
    expect(onMoved).toHaveBeenCalledExactlyOnceWith(OTHER);
    f.clock.advance(60_000);
    await idle(parent);
    expect(f.api.startUpload.mock.calls).toEqual([[VAULT, original.request]]);
    expect(await f.store.transfers()).toEqual(checkpoint);

    await parent.handOver([FILE]);
    const child = await fixture({ local: 'A', remote: 'A' });
    child.manager.dispose();
    await child.store.importSubtree(await f.store.exportSubtree(FILE, 'file'));
    await f.store.forgetNodes([FILE]);
    const nested = new FileManager({ ...child.deps, vaultId: OTHER, api: f.api });
    managers.push(nested);
    await nested.start();
    await idle(nested);
    expect(f.api.startUpload.mock.calls[1]).toEqual([OTHER, original.request]);
    expect(f.api.startUpload.mock.calls.slice(1).every(([root]) => root === OTHER)).toBe(true);
    expect(f.api.committed.map(({ data }) => data)).toEqual([bytes('B'), bytes('A')]);
    expect(f.api.committed[1]!.request.base_version_id).toBe(original.result.version_id);
    expect(await child.store.transfers()).toEqual([]);
    expect((await inventory(child, nested)).entries).toEqual([]);
  });

  it('a lost acknowledgement resumes its original intent after an intervening winner', async () => {
    const f = await fixture({ local: 'A' });
    f.recordCommitted.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const original = f.api.committed[0]!;
    expect(await f.store.transfers()).toMatchObject([{ acknowledgedSeq: original.result.node.content!.seq }]);
    f.manager.dispose();
    const other = await f.api.startUpload(VAULT, { ...original.request, intent_id: 'b'.repeat(32),
      sha256: await sha256Bytes(bytes('B')) });
    await f.api.putPiece(other.upload_id!, 0, bytes('B'), await sha256Bytes(bytes('B')));
    const winner = await f.api.commitUpload(other.upload_id!);
    await f.remote('B', winner.version_id);
    const resumed = f.makeManager();
    await resumed.start();
    await idle(resumed);
    expect(f.api.committed).toHaveLength(2);
    expect(f.api.startUpload.mock.calls[0]![1].intent_id).toMatch(/^[0-9a-f]{32}$/);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('B'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it('superseding an upload ten times cancels each old reservation', async () => {
    const f = await fixture({ local: 'version-0' });
    const piece = f.api.putPiece.getMockImplementation()!;
    let replacements = 0;
    f.api.putPiece.mockImplementation(async (...args) => {
      const response = await piece(...args);
      if (replacements < 10) await f.vault.writeBinary('asset.bin', bytes(`version-${++replacements}`));
      return response;
    });
    await changed(f.manager, FILE);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledTimes(10);
    expect(f.api.uploads.size).toBe(0);
    expect(f.api.committed.at(-1)?.data).toEqual(bytes('version-10'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it('a lost immediately committed start replays its receipt after a later winner', async () => {
    const f = await fixture({ local: 'A' });
    const seed = await f.api.startUpload(VAULT, { node_id: OTHER, intent_id: 'c'.repeat(32),
      sha256: await sha256Bytes(bytes('A')), size: 1, base_version_id: null });
    await f.api.putPiece(seed.upload_id!, 0, bytes('A'), await sha256Bytes(bytes('A')));
    await f.api.commitUpload(seed.upload_id!);
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockImplementationOnce(async (...args) => { await start(...args); throw networkError(); })
      .mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const saved = (await f.store.transfers())[0]!;
    expect(saved.uploadId).toBeNull();
    expect(saved.intentId).toMatch(/^[0-9a-f]{32}$/);
    f.manager.dispose();
    const later = await f.api.startUpload(VAULT, { node_id: FILE, intent_id: 'd'.repeat(32),
      sha256: await sha256Bytes(bytes('B')), size: 1, base_version_id: null });
    await f.api.putPiece(later.upload_id!, 0, bytes('B'), await sha256Bytes(bytes('B')));
    const winner = await f.api.commitUpload(later.upload_id!);
    await f.remote('B', winner.version_id);
    await f.makeManager().start();
    expect(f.api.committed).toHaveLength(3);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('B'));
    expect(await f.store.transfers()).toEqual([]);
  });

  it('supersession cancels a lost start by intent and retains cleanup intent until cancellation succeeds', async () => {
    const f = await fixture({ local: 'A' });
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockImplementationOnce(async (...args) => { await start(...args); throw networkError(); })
      .mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const original = (await f.store.transfers())[0]!;
    f.manager.dispose();
    await f.vault.writeBinary('asset.bin', bytes('B'));
    f.api.cancelUploadIntent.mockRejectedValueOnce(networkError());
    const second = f.makeManager();
    await second.start();
    expect(await f.store.transfers()).toEqual([original]);
    expect(f.api.uploads.size).toBe(1);
    second.dispose();
    await f.makeManager().start();
    expect(f.api.uploads.size).toBe(0);
    expect(f.api.committed.map((entry) => entry.data)).toEqual([bytes('B')]);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('abandoning a removed node cancels its persisted upload', async () => {
    const f = await fixture({ local: 'pending' });
    f.api.putPiece.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    const intent = (await f.store.transfers())[0]!.intentId;
    f.nodes.delete(FILE);
    await f.manager.fileRemoved(FILE);
    await idle(f.manager);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledWith(intent);
    expect(f.api.uploads.size).toBe(0);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('a new local file uploads in pieces and records its version', async () => {
    const f = await fixture({ local: 'abcdefghij' });
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockImplementationOnce(async (...args) => {
      expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE, uploadId: null, size: 10 }]);
      return start(...args);
    });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    expect(f.api.putPiece.mock.calls.map((call) => call[1])).toEqual([0, 1, 2]);
    expect(f.api.committed[0]!.data).toEqual(bytes('abcdefghij'));
    expect(f.api.committed[0]!.request.base_version_id).toBeNull();
    expect(await f.store.fileStates()).toMatchObject([{
      nodeId: FILE, status: 'synced', versionId: f.api.committed[0]!.result.version_id,
      sha256: await sha256Bytes(bytes('abcdefghij')), ...await f.vault.stat('asset.bin'),
    }]);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('an unchanged file re-uploads nothing', async () => {
    const f = await fixture({ local: 'abc' });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    const starts = f.api.startUpload.mock.calls.length;
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    await changed(f.manager, FILE);
    await f.vault.writeBinary('asset.bin', bytes('abc'));
    await changed(f.manager, FILE);
    expect(f.api.startUpload).toHaveBeenCalledTimes(starts);
  });

  it('a restarted manager resumes from the missing pieces', async () => {
    const f = await fixture({ local: 'abcdefghij' });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementation(async (...args) => {
      if (args[1] === 1) throw networkError();
      return piece(...args);
    });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    expect((await f.store.transfers())[0]!.uploadId).not.toBeNull();
    f.manager.dispose();
    expect(f.clock.timers.size).toBe(0);
    f.api.putPiece.mockImplementation(piece).mockClear();
    await f.makeManager().start();
    expect(f.api.putPiece.mock.calls.map((call) => call[1])).toEqual([1, 2]);
    expect(f.api.committed).toHaveLength(1);
    expect(await f.store.transfers()).toEqual([]);
  });

  it.each(['piece', 'commit'] as const)('an expired upload id restarts the upload at %s', async (phase) => {
    const f = await fixture({ local: 'abcdefgh' });
    if (phase === 'piece') f.api.putPiece.mockImplementationOnce(async () => {
      f.api.uploads.clear();
      throw new SyncApiError('not_found', 'expired');
    });
    else f.api.commitUpload.mockImplementationOnce(async () => {
      f.api.uploads.clear();
      throw new SyncApiError('not_found', 'expired');
    });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    f.clock.advance(1000);
    await waitFor(() => f.api.committed.length === 1);
    expect(f.api.startUpload.mock.results.length).toBe(3);
    expect(f.api.committed[0]!.data).toEqual(bytes('abcdefgh'));
  });

  it('a file changed mid-upload restarts with its new hash', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementationOnce(async (...args) => {
      const response = await piece(...args);
      await f.vault.writeBinary('asset.bin', bytes('new contents'));
      return response;
    });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    expect(f.api.startUpload.mock.calls.map((call) => call[1].sha256)).toEqual([
      await sha256Bytes(bytes('abcdefgh')), await sha256Bytes(bytes('abcdefgh')),
      await sha256Bytes(bytes('new contents')), await sha256Bytes(bytes('new contents')),
    ]);
    expect(f.api.committed).toHaveLength(1);
    expect(f.api.committed[0]!.data).toEqual(bytes('new contents'));
  });

  it.each(['commit', 'change', 'retry'] as const)('upload snapshots release their payload before rereading or committing (%s)', async (phase) => {
    const f = await fixture({ local: 'abcdefgh' });
    // Observe the actual snapshots held by the manager, without relying on GC timing.
    const reader = f.manager as unknown as {
      readDisk(nodeId: string, limit?: number, retainData?: boolean): Promise<{ data: Uint8Array | null } | null>;
    };
    const snapshots: Array<{ data: Uint8Array | null }> = [];
    const readDisk = reader.readDisk.bind(reader);
    vi.spyOn(reader, 'readDisk').mockImplementation(async (...args) => {
      const snapshot = await readDisk(...args);
      if (snapshot) snapshots.push(snapshot);
      return snapshot;
    });
    const ownedAtRead: boolean[] = [];
    const read = f.vault.readBinary.bind(f.vault);
    vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      ownedAtRead.push(snapshots.some((snapshot) => snapshot.data !== null));
      return read(path);
    });
    const ownedAtCommit: boolean[] = [];
    const commit = f.api.commitUpload.getMockImplementation()!;
    f.api.commitUpload.mockImplementation(async (...args) => {
      ownedAtCommit.push(snapshots.some((snapshot) => snapshot.data !== null));
      return commit(...args);
    });
    const piece = f.api.putPiece.getMockImplementation()!;
    if (phase === 'change') f.api.putPiece.mockImplementationOnce(async (...args) => {
      const response = await piece(...args);
      await f.vault.writeBinary('asset.bin', bytes('new contents'));
      return response;
    });
    if (phase === 'retry') f.api.putPiece.mockRejectedValueOnce(networkError());
    await changed(f.manager, FILE);
    if (phase === 'retry') { f.clock.advance(1000); await idle(f.manager); }
    expect(f.api.committed).toHaveLength(1);
    expect(ownedAtRead.length).toBeGreaterThanOrEqual(3);
    expect(ownedAtRead).not.toContain(true);
    expect(ownedAtCommit).toEqual([false]);
    expect(snapshots.every((snapshot) => snapshot.data === null)).toBe(true);
  });

  it('a failed piece retries with backoff from 1 second to 60 seconds', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    f.api.putPiece.mockRejectedValue(networkError());
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      const attempts = f.api.putPiece.mock.calls.length;
      expect([...f.clock.timers.values()].map((timer) => timer.at - f.clock.monotonic())).toContain(delay);
      f.clock.advance(delay - 1);
      expect(f.api.putPiece).toHaveBeenCalledTimes(attempts);
      f.clock.advance(1);
      await waitFor(() => f.api.putPiece.mock.calls.length === attempts + 1 && f.clock.timers.size > 0);
    }
  });

  it('remote content downloads, verifies and writes once', async () => {
    const f = await fixture({ remote: 'abcdefghij' });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.downloadRange.mock.calls.map((call) => call.slice(2))).toEqual([[0, 3], [4, 7], [8, 9]]);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('abcdefghij'));
    expect(f.vault.calls.filter((call) => call.method === 'writeBinary')).toHaveLength(1);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', versionId: VERSION, ...await f.vault.stat('asset.bin') }]);
  });

  it('download ranges, hashing, digest and writeBinary share the same destination buffer', async () => {
    const f = await fixture({ remote: 'abcdefghij' });
    const destinations: Uint8Array[] = [];
    const set = Uint8Array.prototype.set;
    vi.spyOn(Uint8Array.prototype, 'set').mockImplementation(function (this: Uint8Array, source, offset) {
      if (this.length === 10) destinations.push(this);
      return set.call(this, source, offset);
    });
    const hash = vi.spyOn(hashing, 'sha256Bytes');
    const digest = vi.spyOn(crypto.subtle, 'digest');
    const write = vi.spyOn(f.vault, 'writeBinary');
    await f.manager.download(FILE);
    expect(destinations).toHaveLength(3);
    const destination = destinations[0]!;
    expect(destinations.every((data) => data === destination)).toBe(true);
    expect(hash.mock.calls[0]![0]).toBe(destination);
    expect(digest.mock.calls[0]![1]).toBe(destination);
    expect(write.mock.calls[0]![1]).toBe(destination);
    expect(destination).toEqual(bytes('abcdefghij'));
  });

  it.each(['revert', 'grow', 'server-refusal', 'disappear'] as const)(
    'a remote version received during a pending upload converges when the upload ends without committing (%s)', async (ending) => {
      const f = await fixture({ local: 'A', remote: 'A', max: 4 });
      await f.manager.start();
      await f.vault.writeBinary('asset.bin', bytes('B'));
      f.api.putPiece.mockRejectedValueOnce(networkError());
      await changed(f.manager, FILE);
      expect(await f.store.transfers()).toHaveLength(1);
      await f.remote('C', '5'.repeat(32));
      await f.manager.fileContentChanged(FILE);
      await idle(f.manager);
      expect(f.api.downloadRange).not.toHaveBeenCalled();
      if (ending === 'revert') await f.vault.writeBinary('asset.bin', bytes('A'));
      else if (ending === 'grow') await f.vault.writeBinary('asset.bin', bytes('too large'));
      else if (ending === 'disappear') await f.vault.trash('asset.bin');
      else f.api.startUpload.mockRejectedValueOnce(new SyncApiError('file_too_large', 'limit', { maxFileBytes: 0 }));
      // Only the existing retry fires: no local hook, new remote event, or restart.
      f.clock.advance(1000);
      await idle(f.manager);
      expect(f.vault.binary('asset.bin')).toEqual(bytes('C'));
      expect(await f.store.transfers()).toEqual([]);
      expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', versionId: '5'.repeat(32) }]);
      expect(f.api.committed).toEqual([]);
      if (ending === 'grow' || ending === 'server-refusal') {
        expect(f.splitOccupied).toHaveBeenCalledOnce();
        expect(f.vault.binary('asset (from iPad).bin')).toEqual(bytes(ending === 'grow' ? 'too large' : 'B'));
      } else expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(f.manager.status()).toMatchObject({ transfer: null, queued: 0 });
      expect(f.clock.timers.size).toBe(0);
    },
  );

  it("a download's own create and modify events upload nothing, including delayed echoes", async () => {
    const f = await fixture({ remote: 'first' });
    const echoes: Promise<void>[] = [];
    f.vault.onChange((change) => {
      if (change.type === 'create' || change.type === 'modify') echoes.push(changed(f.manager, FILE));
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    await f.remote('second', '5'.repeat(32));
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    await Promise.all(echoes);
    await changed(f.manager, FILE);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.vault.binary('asset.bin')).toEqual(bytes('second'));
  });

  it('a corrupted download is discarded and retried', async () => {
    const f = await fixture({ remote: 'abcdefgh' });
    f.api.downloadRange.mockResolvedValueOnce(bytes('BAD!'));
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(await f.vault.stat('asset.bin')).toBeNull();
    expect(f.vault.calls.filter((call) => call.method === 'writeBinary')).toHaveLength(0);
    f.clock.advance(1000);
    await waitFor(async () => (await f.store.fileStates())[0]?.status === 'synced');
    expect(f.vault.binary('asset.bin')).toEqual(bytes('abcdefgh'));
  });

  it('on mobile a file above the threshold stays not-downloaded until download()', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 4 });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    expect(f.manager.status().placeholders).toEqual([{
      nodeId: FILE, path: 'asset.bin', size: 5, versionId: VERSION,
      sha256: await sha256Bytes(bytes('large')),
    }]);
    await f.manager.download(FILE);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('large'));
    expect(await f.store.fileStates()).toMatchObject([{ pinned: true, status: 'synced' }]);
  });

  it('a pinned file follows later versions and retains its pin after restart', async () => {
    const f = await fixture({ remote: 'first', mobile: true, threshold: 0 });
    await f.manager.download(FILE);
    f.manager.dispose();
    const manager = f.makeManager();
    await f.remote('second version', '5'.repeat(32));
    await manager.fileContentChanged(FILE);
    await idle(manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('second version'));
    expect(await f.store.fileStates()).toMatchObject([{ pinned: true }]);
  });

  it('the old per-device threshold override does not bypass notes-downloaded mode', async () => {
    const f = await fixture({ remote: '12345', mobile: true, threshold: 4 });
    f.api.info.mobile_download_bytes = 20_971_520;
    await f.manager.refreshStorage();
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    f.deps.downloadThreshold = () => 5;
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes(''));
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('desktop downloads every size, including versions above a lowered upload limit', async () => {
    const f = await fixture({ remote: 'large content', threshold: 0, max: 1 });
    await f.manager.start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes('large content'));
  });

  it('verifies a synced destination even when no read fits beside the download', async () => {
    const f = await fixture({ local: 'old', remote: 'old' });
    await f.baseline('old');
    await f.remote('remote', '5'.repeat(32));
    const release = await f.deps.byteBudget.read(20 * 1024 * 1024);
    try {
      await f.manager.fileContentChanged(FILE);
      await idle(f.manager);
      expect(f.vault.binary('asset.bin')).toEqual(bytes('remote'));
    } finally { release(); }
  });

  it('keeps a same-stat modification reported while a download range is suspended', async () => {
    const f = await fixture({ local: 'old', remote: 'old' });
    await f.baseline('old');
    const path = 'asset.bin';
    const revision = f.vault.fileRevision(path);
    const old = await sha256Bytes(bytes('old'));
    Object.assign(f.deps, { knownDiskHash: () => f.vault.fileRevision(path) === revision ? old : undefined });
    await f.remote('remote', '5'.repeat(32));
    const hold = deferred<void>();
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => { await hold.promise; return range(...args); });
    await f.manager.fileContentChanged(FILE);
    try {
      await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
      const before = await f.vault.stat(path);
      f.vault.replacePreservingMtime(path, 'new');
      expect(await f.vault.stat(path)).toEqual(before);
      expect(f.vault.fileRevision(path)).not.toBe(revision);
      await f.manager.localChanged(FILE);
    } finally { hold.resolve(); }
    await idle(f.manager);
    expect(await f.vault.readBinary(path)).toEqual(bytes('new'));
    expect(f.api.committed.map(({ data }) => data)).toEqual([bytes('new')]);
    expect(f.vault.calls.some((call) => call.method === 'writeBinary')).toBe(false);
  });

  it('an unsent local change is uploaded before a remote version overwrites it', async () => {
    const f = await fixture({ local: 'old', remote: 'remote version' });
    await f.baseline('old');
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await f.vault.writeBinary('asset.bin', bytes('unsent edit'));
      return range(...args);
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.committed[0]!.data).toEqual(bytes('unsent edit'));
    expect(f.vault.binary('asset.bin')).toEqual(bytes('unsent edit'));
    expect(f.vault.calls.filter((call) => call.method === 'writeBinary')).toHaveLength(1);
  });

  it('replaced commits raise a notice', async () => {
    const f = await fixture({ local: 'new' });
    f.api.replaced = { version_id: VERSION, device_name: 'iPad' };
    await changed(f.manager, FILE);
    expect(f.notices).toEqual([{ kind: 'replaced', path: 'asset.bin', deviceName: 'iPad' }]);
  });

  it('rejects an observed same-stat change while reading the sharing snapshot', async () => {
    const f = await fixture({ local: 'private', remote: 'private' });
    await f.baseline('private');
    await f.manager.start();
    const stat = await f.vault.stat('asset.bin');
    vi.spyOn(f.vault, 'stat').mockResolvedValue(stat);
    const read = f.vault.readBinary.bind(f.vault);
    vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
      const old = await read(path);
      await f.vault.writeBinary(path, bytes('partial'));
      return old;
    });
    expect(await f.manager.contentCommitted(FILE)).toBe(false);
  });

  it.each(['read', 'hash'])('does no further vault work after disposal during a sharing %s', async (stage) => {
    const f = await fixture({ local: 'private', remote: 'private' });
    await f.baseline('private');
    await f.manager.start();
    const stat = vi.spyOn(f.vault, 'stat');
    const paused = deferred<void>();
    const pending = deferred<void>();
    const wait = async () => { paused.resolve(); await pending.promise; };
    if (stage === 'read') {
      const read = f.vault.readBinary.bind(f.vault);
      vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
        const data = await read(path);
        await wait();
        return data;
      });
    } else {
      const hash = hashing.sha256Bytes;
      vi.spyOn(hashing, 'sha256Bytes').mockImplementationOnce(async (data) => { await wait(); return hash(data); });
    }
    const check = f.manager.contentCommitted(FILE);
    await paused.promise;
    f.manager.dispose();
    stat.mockClear();
    pending.resolve();
    expect(await check).toBe(false);
    expect(stat).not.toHaveBeenCalled();
  });

  it('requires the current attachment bytes and a completed replacement upload before sharing', async () => {
    const f = await fixture({ local: 'private', remote: 'private' });
    await f.baseline('private');
    await f.manager.start();
    expect(await f.manager.contentCommitted(FILE)).toBe(true);
    expect(f.manager.committedVersion(FILE)).toBe(VERSION);
    // Even before the vault event, the same-length replacement mismatches the committed hash.
    await f.vault.writeBinary('asset.bin', bytes('partial'));
    expect(await f.manager.contentCommitted(FILE)).toBe(false);
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockRejectedValue(quotaError());
    f.api.info.used_bytes = f.api.info.quota_bytes;
    await changed(f.manager, FILE);
    expect(f.manager.status().quotaBlocked?.nodeId).toBe(FILE);
    expect(f.nodes.get(FILE)?.contentVersionId).toBe(VERSION);
    expect(await f.manager.contentCommitted(FILE)).toBe(false);
    expect(f.manager.committedVersion(FILE)).toBeNull();
    f.api.info.used_bytes = 0;
    f.api.startUpload.mockImplementation(start);
    await f.manager.refreshStorage();
    expect(f.nodes.get(FILE)?.syncedSha256).toBe(await sha256Bytes(bytes('partial')));
    expect(await f.manager.contentCommitted(FILE)).toBe(true);
    expect(f.manager.committedVersion(FILE)).toBe(f.nodes.get(FILE)?.contentVersionId);
  });

  it('counts a held commit as progressing even when the disk check fails', async () => {
    const f = await fixture({ local: 'send this' });
    const hold = deferred<void>();
    const commit = f.api.commitUpload.getMockImplementation()!;
    f.api.commitUpload.mockImplementationOnce(async (id) => { await hold.promise; return commit(id); });
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.commitUpload.mock.calls.length === 1);
      vi.spyOn(f.vault, 'readBinary').mockRejectedValue(new Error('disk unavailable'));
      expect(await inventory(f)).toMatchObject({
        entries: [{ state: 'blocked', error: 'disk unavailable' }], progressing: 1, blocked: 0, discardCount: 1,
      });
    } finally { hold.resolve(); }
    await idle(f.manager);
    expect(f.api.committed[0]?.data).toEqual(bytes('send this'));
    expect(await inventory(f)).toMatchObject({ progressing: 0, blocked: 1, discardCount: 1 });
  });

  it('a sustained quota park blocks both queued uploads before and after restart', async () => {
    const f = await fixture({ local: 'first' });
    await f.vault.writeText('other.bin', 'second');
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin', name: 'other.bin' });
    await f.store.mutate({ putNodes: [...f.nodes.values()] });
    f.api.startUpload.mockRejectedValue(quotaError());
    f.api.info.used_bytes = f.api.info.quota_bytes;
    await f.manager.start();
    await idle(f.manager);
    const blocked = { blocked: 2, progressing: 0, notUploaded: 0, discardCount: 2 };
    expect(f.manager.status().queued).toBe(2);
    expect(await inventory(f)).toMatchObject(blocked);
    f.manager.dispose();
    const restarted = f.makeManager();
    await restarted.hydrateStatus();
    expect(await inventory(f, restarted)).toMatchObject(blocked);
    await restarted.start();
    f.clock.advance(900_000);
    await idle(restarted);
    expect(await inventory(f, restarted)).toMatchObject(blocked);
    expect(f.api.committed).toEqual([]);
  });

  it('quota survives restart and clears when the upload succeeds', async () => {
    const f = await fixture({ local: 'new' });
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockRejectedValue(quotaError());
    await changed(f.manager, FILE);
    expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE, quotaBlocked: true }]);
    f.manager.dispose();
    const restarted = f.makeManager();
    expect((await restarted.hydrateStatus()).quotaBlocked).toEqual({ nodeId: FILE, path: 'asset.bin', owner: 'you' });
    f.api.startUpload.mockImplementation(start).mockClear();
    await restarted.start();
    f.clock.advance(899_999);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    f.clock.advance(1);
    await waitFor(() => f.api.committed.length === 1);
    await idle(restarted);
    expect(restarted.status().quotaBlocked).toBeNull();
    expect(await f.store.transfers()).toEqual([]);
  });

  it('cancelling a parked upload retires the quota timer and durable park', async () => {
    const f = await fixture({ local: 'new' });
    f.api.startUpload.mockRejectedValue(quotaError());
    await changed(f.manager, FILE);
    f.nodes.delete(FILE);
    await f.manager.fileRemoved(FILE);
    await idle(f.manager);
    expect(f.manager.status().quotaBlocked).toBeNull();
    expect(await f.store.transfers()).toEqual([]);
    expect(f.api.cancelUploadIntent).toHaveBeenCalledOnce();
    f.api.startUpload.mockClear();
    f.clock.advance(900_000);
    await idle(f.manager);
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('quota refusal parks uploads, notices once and resumes when room appears', async () => {
    const f = await fixture({ local: 'new' });
    const start = f.api.startUpload.getMockImplementation()!;
    f.api.startUpload.mockRejectedValue(quotaError());
    f.api.info.used_bytes = f.api.info.quota_bytes;
    await changed(f.manager, FILE);
    expect(f.manager.status().quotaBlocked).toEqual({ nodeId: FILE, path: 'asset.bin', owner: 'you' });
    expect(f.manager.status().queued).toBe(1);
    await f.manager.refreshStorage();
    expect(f.api.startUpload).toHaveBeenCalledTimes(2);
    await changed(f.manager, FILE);
    expect(f.api.startUpload).toHaveBeenCalledTimes(3);
    expect(f.notices.filter((notice) => notice.kind === 'quota')).toEqual([
      { kind: 'quota', path: 'asset.bin', owner: 'you', usedBytes: 100, quotaBytes: 100 },
    ]);
    f.api.info.used_bytes = 0;
    f.api.startUpload.mockImplementation(start);
    await f.manager.refreshStorage();
    expect(f.api.committed).toHaveLength(1);
    expect(f.manager.status().quotaBlocked).toBeNull();
    expect(f.manager.status().queued).toBe(0);
  });

  it('quota refusal retries every 15 minutes and permits downloads while parked', async () => {
    const f = await fixture({ local: 'local' });
    f.api.startUpload.mockRejectedValue(quotaError());
    await changed(f.manager, FILE);
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
    await f.remote('download', '6'.repeat(32), OTHER);
    await f.manager.fileContentChanged(OTHER);
    await idle(f.manager);
    expect(f.vault.binary('other.bin')).toEqual(bytes('download'));
    f.clock.advance(899_999);
    expect(f.api.startUpload).toHaveBeenCalledTimes(2);
    f.clock.advance(1);
    await waitFor(() => f.api.startUpload.mock.calls.length === 3);
    expect(f.notices.filter((notice) => notice.kind === 'quota')).toHaveLength(1);
  });

  it('a file over the limit becomes too-large without reading it and can later shrink', async () => {
    const f = await fixture({ local: 'too large', max: 4 });
    await f.manager.fileCreatedLocally(FILE);
    await idle(f.manager);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.vault.calls.filter((call) => call.method === 'readBinary')).toHaveLength(0);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'too-large' }]);
    expect(f.notices).toEqual([{ kind: 'too-large', path: 'asset.bin' }]);
    expect(f.manager.status().tooLarge).toEqual(['asset.bin']);
    await f.vault.writeBinary('asset.bin', bytes('fits'));
    await changed(f.manager, FILE);
    expect(f.api.committed[0]!.data).toEqual(bytes('fits'));
    expect(f.manager.status().tooLarge).toEqual([]);
  });

  it('a server file_too_large refusal records state and notices once', async () => {
    const f = await fixture({ local: 'contents' });
    f.api.startUpload.mockRejectedValue(new SyncApiError('file_too_large', 'limit', { maxFileBytes: 4 }));
    await changed(f.manager, FILE);
    await changed(f.manager, FILE);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'too-large' }]);
    expect(f.notices).toEqual([{ kind: 'too-large', path: 'asset.bin' }]);
  });

  it('beforeRemoteRemoval leaves the unsent change in place for owner trash', async () => {
    const f = await fixture({ local: 'old' });
    await f.baseline('old');
    await f.vault.writeBinary('asset.bin', bytes('unsent'));
    await f.manager.beforeRemoteRemoval(FILE, 'trash');
    expect(f.api.committed).toHaveLength(0);
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('unsent'));
    // TreeSync removes the durable node and its in-memory descriptor before the hook.
    await f.store.mutate({ deleteNodeIds: [FILE] });
    f.nodes.delete(FILE);
    await f.manager.fileRemoved(FILE);
    await idle(f.manager);
    await f.manager.fileRemoved(FILE);
    await idle(f.manager);
    expect(await f.store.fileStates()).toEqual([]);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('a local modification checks the bytes even when size and mtime match the receipt', async () => {
    const f = await fixture({ local: 'new', remote: 'old' });
    await f.baseline('old');
    await changed(f.manager, FILE);
    expect(f.api.committed[0]?.data).toEqual(bytes('new'));
  });

  it('startup re-hashes only files whose mtime or size changed', async () => {
    const f = await fixture({ local: 'old', remote: 'old' });
    await f.baseline('old');
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
    await f.vault.writeBinary('other.bin', bytes('same'));
    await f.store.putFileState({ ...(await f.store.fileStates())[0]!, nodeId: OTHER,
      sha256: await sha256Bytes(bytes('same')), ...await f.vault.stat('other.bin')! });
    await f.remote('same', VERSION, OTHER);
    await f.vault.writeBinary('asset.bin', bytes('new'));
    f.vault.calls.length = 0;
    await f.manager.start();
    expect(f.vault.calls.filter((call) => call.method === 'readBinary').every((call) => call.path === 'asset.bin')).toBe(true);
    expect(f.api.committed[0]!.data).toEqual(bytes('new'));
  });

  it.each([false, true])('a file appearing with the same bytes is marked synced (not-downloaded=%s)', async (hasState) => {
    const f = await fixture({ local: 'same', remote: 'same', mobile: true, threshold: 0 });
    if (hasState) await f.baseline('same', { status: 'placeholder-pending', mtime: 0 });
    await changed(f.manager, FILE);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced' }]);
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it.each([false, true])('a different appearing file is split beside, never uploaded over the server version (not-downloaded=%s)', async (hasState) => {
    const f = await fixture({ local: '', remote: 'server', mobile: true, threshold: 0 });
    if (hasState) await f.baseline('server', { status: 'placeholder-pending', mtime: 0 });
    await changed(f.manager, FILE);
    if (hasState) expect(f.splitOccupied).toHaveBeenCalledWith(FILE, true);
    else expect(f.splitOccupied).toHaveBeenCalledWith(FILE);
    expect(await f.vault.stat('asset (from iPad).bin')).toMatchObject({ size: 0 });
    expect(await f.vault.stat('asset.bin')).toMatchObject({ size: 0 });
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
    expect(f.manager.status().placeholders).toHaveLength(1);
  });

  it('a too-large local file is moved beside before a newer remote version is written', async () => {
    const f = await fixture({ local: 'oversized local', remote: 'old', max: 4 });
    await f.baseline('old', { status: 'too-large' });
    await f.remote('new', '5'.repeat(32));
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.splitOccupied).toHaveBeenCalledWith(FILE);
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes('oversized local'));
    expect(f.vault.binary('asset.bin')).toEqual(bytes('new'));
    expect(f.api.startUpload).not.toHaveBeenCalled();
    const operations = f.vault.calls.filter((call) => call.method === 'rename' || call.method === 'writeBinary');
    expect(operations.map((call) => call.method)).toEqual(['rename', 'writeBinary']);
  });

  it('an occupied file is never overwritten if splitting fails to move it', async () => {
    const f = await fixture({ local: 'local', remote: 'server' });
    f.splitOccupied.mockResolvedValue(null);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.clock.timers.size).toBeGreaterThan(0);
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('local'));
    expect(f.api.startUpload).not.toHaveBeenCalled();
  });

  it('a null server content never creates a placeholder, but adopts a local file with base null', async () => {
    const f = await fixture();
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(await f.vault.stat('asset.bin')).toBeNull();
    await f.vault.writeBinary('asset.bin', bytes('local'));
    await changed(f.manager, FILE);
    expect(f.api.committed[0]!.request.base_version_id).toBeNull();
  });

  it('zero-byte files upload and download without invalid ranges', async () => {
    const f = await fixture({ local: '' });
    await changed(f.manager, FILE);
    expect(f.api.putPiece).not.toHaveBeenCalled();
    expect(f.api.committed[0]!.data).toHaveLength(0);
    const remote = await fixture({ remote: '' });
    await remote.manager.download(FILE);
    expect(remote.vault.binary('asset.bin')).toEqual(new Uint8Array(0));
    expect(remote.api.downloadRange).not.toHaveBeenCalled();
  });

  it('downloadAll pins all deferred files', async () => {
    const f = await fixture({ remote: 'first', mobile: true, threshold: 0 });
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
    await f.remote('second', '6'.repeat(32), OTHER);
    await f.manager.start();
    await f.manager.downloadAll();
    expect((await f.store.fileStates()).every((state) => state.pinned && state.status === 'synced')).toBe(true);
    expect(f.vault.binary('other.bin')).toEqual(bytes('second'));
  });

  it('a remote incoming node is handled while another file uploads', async () => {
    const f = await fixture({ local: 'abcdefgh', mobile: true, threshold: 0 });
    const gates = holdUploadPieces(f.api);
    const incoming = '5'.repeat(32);
    const reconcile = vi.spyOn(f.manager as unknown as {
      reconcile(nodeId: string, remote: boolean): Promise<void>;
    }, 'reconcile');
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      f.nodes.set(incoming, { ...f.nodes.get(FILE)!, id: incoming, path: 'incoming.bin', incoming: {
        sha256: await sha256Bytes(bytes('arriving')), size: 8, received: 4, deviceName: 'iPad', thumbnail: true,
      } });
      await f.manager.fileContentChanged(incoming);
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      // Incoming and committed placeholders both appear between upload pieces.
      await f.remote('remote', VERSION, OTHER);
      await f.manager.fileContentChanged(OTHER);
      expect(await f.vault.stat('other.bin')).toBeNull();
      expect(reconcile).not.toHaveBeenCalledWith(incoming, true);
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(reconcile).toHaveBeenCalledWith(incoming, true);
      expect(await f.store.fileStates()).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: OTHER, status: 'placeholder' }),
        expect.objectContaining({ nodeId: incoming, status: 'placeholder', incoming: true }),
      ]));
      expect(f.vault.binary('incoming.bin')).toEqual(bytes(''));
      expect(f.vault.binary('other.bin')).toEqual(bytes(''));
      expect(f.prefetchThumbnail).toHaveBeenCalledWith(OTHER, await sha256Bytes(bytes('remote')));
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.api.downloadRange).not.toHaveBeenCalled();
    } finally {
      gates.first.resolve();
      gates.second.resolve();
      await idle(f.manager);
    }
  });

  it.each([6, 20 * 1024 * 1024])('a file queued during an upload is announced between that upload\'s pieces (size=%s)', async (size) => {
    const f = await fixture({ local: 'abcdefgh' });
    const gates = holdUploadPieces(f.api);
    const read = vi.spyOn(f.vault, 'readBinary');
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.vault.writeBinary('other.bin', new Uint8Array(size));
      await f.manager.fileCreatedLocally(OTHER);
      expect(read).not.toHaveBeenCalledWith('other.bin');
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE }, { nodeId: OTHER, size, uploadId: expect.any(String) }]);
      expect(read.mock.calls.filter(([path]) => path === 'other.bin')).toHaveLength(1);
      expect(f.afterAnnounce).toHaveBeenCalledWith(OTHER, expect.any(String), 'other.bin', await f.vault.stat('other.bin'));
      expect(f.afterAnnounce.mock.invocationCallOrder[1]).toBeGreaterThan(f.api.putPiece.mock.invocationCallOrder[0]!);
      expect(f.afterAnnounce.mock.invocationCallOrder[1]).toBeLessThan(f.api.putPiece.mock.invocationCallOrder[1]!);
      expect(f.api.commitUpload).not.toHaveBeenCalled();
    } finally {
      // Keep the boundary-sized fixture to one piece when its own turn arrives.
      gates.first.resolve();
      gates.second.resolve();
      // The active upload's fake server must still assemble its original four-byte pieces.
      const commit = f.api.commitUpload.getMockImplementation()!;
      f.api.commitUpload.mockImplementationOnce(async (...args) => {
        const result = await commit(...args);
        f.api.info.piece_bytes = 20 * 1024 * 1024;
        return result;
      });
      await idle(f.manager);
    }
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
  });

  it('thumbnail rendering retains the shared twenty MiB source budget between upload pieces', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const size = 20 * 1024 * 1024;
    await f.vault.writeBinary('thumb.png', new Uint8Array(size));
    const rendering = deferred<void>();
    const rendered = deferred<void>();
    const service = new ThumbnailService({
      ...f.deps, fileStates: () => f.store.fileStates(),
      api: { putContentThumbnail: async () => undefined, getContentThumbnail: async () => null,
        putVersionThumbnail: async () => undefined, getVersionThumbnail: async () => null },
      readBinary: (path) => f.vault.readBinary(path), stat: (path) => f.vault.stat(path),
      renderer: { render: async () => { rendering.resolve(); await rendered.promise; return null; } },
    });
    const gates = holdUploadPieces(f.api);
    const read = vi.spyOn(f.vault, 'readBinary');
    await f.manager.fileCreatedLocally(FILE);
    await waitFor(() => f.api.putPiece.mock.calls.length === 1);
    const thumbnail = service.afterAnnounce('5'.repeat(32), 'a'.repeat(64), 'thumb.png', (await f.vault.stat('thumb.png'))!);
    f.clock.advance(0);
    await rendering.promise;
    try {
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.vault.writeBinary('other.bin', new Uint8Array(size));
      await f.manager.fileCreatedLocally(OTHER);
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(read).not.toHaveBeenCalledWith('other.bin');
    } finally {
      rendered.resolve();
      await thumbnail;
      service.dispose();
      const commit = f.api.commitUpload.getMockImplementation()!;
      f.api.commitUpload.mockImplementationOnce(async (...args) => {
        const result = await commit(...args); f.api.info.piece_bytes = size; return result;
      });
      gates.first.resolve(); gates.second.resolve();
      await idle(f.manager);
    }
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
  });

  it.each(['fallback', 'backfill'] as const)('oversized thumbnail %s waits for the active download buffer', async (mode) => {
    const f = await fixture({ remote: 'x' });
    const size = 40 * 1024 * 1024;
    const payload = new Uint8Array(size);
    f.api.contents.set(VERSION, payload);
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, contentSize: size, syncedSha256: await sha256Bytes(payload) });
    f.api.info.piece_bytes = size;
    const source = new Uint8Array(21 * 1024 * 1024);
    const hash = await sha256Bytes(source);
    await f.vault.writeBinary('thumb.png', source);
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'thumb.png', syncedSha256: hash,
      contentSize: source.length, contentThumbnail: false });
    await f.store.putFileState({ nodeId: OTHER, versionId: VERSION, sha256: hash,
      ...(await f.vault.stat('thumb.png'))!, pinned: false, status: 'synced' });
    const hold = deferred<void>();
    const download = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementation(async (...args) => { await hold.promise; return download(...args); });
    const rendered = vi.fn(async () => null);
    const read = vi.spyOn(f.vault, 'readBinary');
    const service = new ThumbnailService({
      ...f.deps, fileStates: () => f.store.fileStates(),
      api: { putContentThumbnail: async () => undefined, getContentThumbnail: async () => null,
        putVersionThumbnail: async () => undefined, getVersionThumbnail: async () => null },
      readBinary: (path) => f.vault.readBinary(path), stat: (path) => f.vault.stat(path), renderer: { render: rendered },
    });
    await f.manager.fileContentChanged(FILE);
    await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
    if (mode === 'fallback') void service.afterCommit(OTHER, hash, 'thumb.png');
    else service.startBackfill();
    try {
      for (let i = 0; i < 10; i++) { f.clock.advance(0); await new Promise((resolve) => setTimeout(resolve, 5)); }
      expect(read).not.toHaveBeenCalledWith('thumb.png');
    } finally { hold.resolve(); await idle(f.manager); }
    await waitFor(() => { f.clock.advance(0); return rendered.mock.calls.length === 1; });
    service.dispose();
  });

  it('a grown destination releases the download buffer before reading and preserving its bytes', async () => {
    const f = await fixture({ local: 'old', remote: 'remote' });
    await f.baseline('old', { versionId: 'b'.repeat(32) });
    const size = 21 * 1024 * 1024;
    f.api.info.piece_bytes = size;
    const hold = deferred<void>();
    const get = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => { await hold.promise; return get(...args); });
    const read = f.vault.readBinary.bind(f.vault);
    const held: boolean[] = [];
    vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      if ((await f.vault.stat(path))?.size === size) held.push(
        (f.manager as unknown as { downloadBufferHeld: boolean }).downloadBufferHeld,
      );
      return read(path);
    });
    await f.manager.fileContentChanged(FILE);
    await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
    await f.vault.writeBinary('asset.bin', new Uint8Array(size));
    hold.resolve();
    await idle(f.manager);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((value) => value === false)).toBe(true);
    expect(f.api.committed.at(-1)?.data.length).toBe(size);
    expect(f.vault.binary('asset.bin')?.length).toBe(size);
  });

  it('a large local file created during an upload waits for it', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const gates = holdUploadPieces(f.api);
    const read = vi.spyOn(f.vault, 'readBinary');
    const large = '5'.repeat(32);
    const later = '6'.repeat(32);
    const nextStarted = deferred<void>();
    const resumeNext = deferred<void>();
    const put = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementation(async (...args) => {
      if (f.api.uploads.get(args[0])?.request.node_id === OTHER) {
        nextStarted.resolve();
        await resumeNext.promise;
      }
      return put(...args);
    });
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      for (const [id, path, size] of [[large, 'large.bin', 20 * 1024 * 1024 + 1],
        [OTHER, 'other.bin', 1], [later, 'later.bin', 20 * 1024 * 1024 + 2]] as const) {
        f.nodes.set(id, { ...f.nodes.get(FILE)!, id, path });
        await f.vault.writeBinary(path, new Uint8Array(size));
        await f.manager.fileCreatedLocally(id);
      }
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(read).not.toHaveBeenCalledWith('large.bin');
      expect(read).not.toHaveBeenCalledWith('later.bin');
      expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE }, { nodeId: OTHER }]);
      expect((f.manager as unknown as { hooks: unknown[] }).hooks).toEqual([
        { nodeId: large, kind: 'local' }, { nodeId: later, kind: 'local' },
      ]);
    } finally {
      const commit = f.api.commitUpload.getMockImplementation()!;
      f.api.commitUpload.mockImplementationOnce(async (...args) => {
        const result = await commit(...args);
        f.api.info.piece_bytes = 32 * 1024 * 1024;
        return result;
      });
      gates.first.resolve();
      gates.second.resolve();
      await nextStarted.promise;
      try {
        expect(read).toHaveBeenCalledWith('large.bin');
        expect(read).toHaveBeenCalledWith('later.bin');
        expect(f.afterAnnounce.mock.calls.map(([id]) => id)).toEqual([FILE, OTHER, large, later]);
      } finally { resumeNext.resolve(); }
      await idle(f.manager);
    }
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER, large, later]);
    expect(read).toHaveBeenCalledWith('large.bin');
    expect(read).toHaveBeenCalledWith('later.bin');
  });

  it('a remote hook for a grown synced file retains both hooks until the active upload ends', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const size = 30 * 1024 * 1024;
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
    await f.vault.writeBinary('other.bin', bytes('before'));
    await f.remote('before', VERSION, OTHER);
    const baseline: FileState = {
      nodeId: OTHER, versionId: VERSION, sha256: f.nodes.get(OTHER)!.syncedSha256!,
      ...(await f.vault.stat('other.bin'))!, status: 'synced', pinned: false,
    };
    await f.store.putFileState(baseline);
    const gates = holdUploadPieces(f.api);
    const read = vi.spyOn(f.vault, 'readBinary');
    const queue = f.manager as unknown as { hooks: Array<{ nodeId: string; kind: string }> };
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      await f.vault.writeBinary('other.bin', new Uint8Array(size));
      await f.manager.localChanged(OTHER);
      await f.manager.fileContentChanged(OTHER);
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(read).not.toHaveBeenCalledWith('other.bin');
      expect(queue.hooks).toEqual([{ nodeId: OTHER, kind: 'local' }, { nodeId: OTHER, kind: 'remote' }]);
      expect(await f.store.fileStates()).toEqual([baseline]);
      expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE }]);
      expect(f.api.startUpload.mock.calls.map(([, request]) => request.node_id)).toEqual([FILE, FILE]);
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(f.notices).toEqual([]);
    } finally {
      const commit = f.api.commitUpload.getMockImplementation()!;
      f.api.commitUpload.mockImplementationOnce(async (...args) => {
        const result = await commit(...args);
        f.api.info.piece_bytes = size;
        return result;
      });
      gates.first.resolve();
      gates.second.resolve();
      await idle(f.manager);
    }
    expect(queue.hooks).toEqual([]);
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
    expect(f.api.committed[1]!.request).toMatchObject({ size, base_version_id: VERSION });
  });

  it.each([1, 2])('a local file growing after stat %s stays queued until the active upload ends', async (growAfterStat) => {
    const f = await fixture({ local: 'abcdefgh' });
    const size = 30 * 1024 * 1024;
    const gates = holdUploadPieces(f.api);
    const read = vi.spyOn(f.vault, 'readBinary');
    const queue = f.manager as unknown as { hooks: Array<{ nodeId: string; kind: string }> };
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.vault.writeBinary('other.bin', bytes('small'));
      const stat = f.vault.stat.bind(f.vault);
      let stats = 0;
      vi.spyOn(f.vault, 'stat').mockImplementation(async (path) => {
        const snapshot = await stat(path);
        // Grow after either eligibility's stat or reconciliation's stat. The
        // read's own stat must enforce the budget even when both earlier checks pass.
        if (path === 'other.bin' && ++stats === growAfterStat) {
          await f.vault.writeBinary(path, new Uint8Array(size));
        }
        return snapshot;
      });
      await f.manager.fileCreatedLocally(OTHER);
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(stats).toBeGreaterThan(growAfterStat);
      expect(read).not.toHaveBeenCalledWith('other.bin');
      expect(queue.hooks).toEqual([{ nodeId: OTHER, kind: 'local' }]);
      expect(await f.store.fileStates()).toEqual([]);
      expect(await f.store.transfers()).toMatchObject([{ nodeId: FILE }]);
      expect(f.api.startUpload.mock.calls.map(([, request]) => request.node_id)).toEqual([FILE, FILE]);
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(f.splitOccupied).not.toHaveBeenCalled();
      expect(f.notices).toEqual([]);
    } finally {
      const commit = f.api.commitUpload.getMockImplementation()!;
      f.api.commitUpload.mockImplementationOnce(async (...args) => {
        const result = await commit(...args);
        f.api.info.piece_bytes = size;
        return result;
      });
      gates.first.resolve();
      gates.second.resolve();
      await idle(f.manager);
    }
    expect(queue.hooks).toEqual([]);
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
    expect(f.api.committed[1]!.request.size).toBe(size);
  });

  it('cancelled uploads retain edit, rename and remote-delete hook order', async () => {
    const f = await fixture({ local: 'abcdefgh', mobile: true, threshold: 0 });
    const gates = holdUploadPieces(f.api);
    const queue = f.manager as unknown as {
      hooks: Array<{ nodeId: string; kind: string }>;
      activeJob: { nodeId: string } | null;
      reconcile(nodeId: string, remote: boolean): Promise<void>;
      forget(nodeId: string): Promise<void>;
    };
    const reconcile = queue.reconcile.bind(queue);
    const forget = queue.forget.bind(queue);
    const handled: unknown[] = [];
    vi.spyOn(queue, 'reconcile').mockImplementation(async (id, remote) => {
      if (id === FILE && queue.hooks[0]?.nodeId === FILE) handled.push(queue.hooks[0]);
      await reconcile(id, remote);
    });
    vi.spyOn(queue, 'forget').mockImplementation(async (id) => {
      if (id === FILE) handled.push(queue.hooks[0]);
      await forget(id);
    });
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      handled.length = 0;
      await f.vault.writeBinary('asset.bin', bytes('edited!!'));
      await f.manager.localChanged(FILE);
      const edit = queue.hooks.at(-1)!;
      await f.vault.rename('asset.bin', 'renamed.bin');
      f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'renamed.bin' });
      await f.manager.localChanged(FILE);
      const rename = queue.hooks.at(-1)!;
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.remote('remote', VERSION, OTHER);
      await f.manager.fileContentChanged(OTHER);
      f.nodes.delete(FILE);
      await f.manager.fileRemoved(FILE);
      const removal = queue.hooks.at(-1)!;
      const observed = deferred<void>();
      let during: unknown;
      f.prefetchThumbnail.mockImplementation(() => {
        during = { active: queue.activeJob?.nodeId, hooks: [...queue.hooks], handled: [...handled] };
        observed.resolve();
      });
      gates.first.resolve();
      await observed.promise;
      // Removal may retire the upload before other-node work resumes. The ordered
      // hooks still drain exactly once without uploading the removed node again.
      expect(during).toBeDefined();
      await idle(f.manager);
      expect(handled).toEqual([edit, rename, removal]);
      expect(f.api.putPiece).toHaveBeenCalledTimes(1);
      expect(f.api.commitUpload).not.toHaveBeenCalled();
      expect(await f.store.transfers()).toEqual([]);
      expect(await f.vault.readBinary('renamed.bin')).toEqual(bytes('edited!!'));
    } finally {
      gates.first.resolve();
      gates.second.resolve();
      await idle(f.manager);
    }
  });

  it.each([
    ['up', 'edit'], ['up', 'rename'], ['down', 'edit'], ['down', 'rename'],
  ] as const)('active %s replays an independent %s while its node survives', async (direction, change) => {
    const f = await fixture({ local: direction === 'up' ? 'abcdefgh' : 'baseline',
      ...(direction === 'down' ? { remote: 'abcdefgh' } : {}) });
    if (direction === 'down') await f.baseline('baseline', { versionId: 'b'.repeat(32) });
    const release = deferred<void>();
    if (direction === 'up') {
      const put = f.api.putPiece.getMockImplementation()!;
      f.api.putPiece.mockImplementationOnce(async (...args) => { await release.promise; return put(...args); });
      await f.manager.fileCreatedLocally(FILE);
    } else {
      const get = f.api.downloadRange.getMockImplementation()!;
      f.api.downloadRange.mockImplementationOnce(async (...args) => { await release.promise; return get(...args); });
      await f.manager.fileContentChanged(FILE);
    }
    const queue = f.manager as unknown as { hooks: Array<{ nodeId: string; kind: string }> };
    try {
      await waitFor(() => (direction === 'up' ? f.api.putPiece : f.api.downloadRange).mock.calls.length === 1);
      if (change === 'edit') await f.vault.writeBinary('asset.bin', bytes('edited!!'));
      else {
        await f.vault.rename('asset.bin', 'renamed.bin');
        f.nodes.set(FILE, { ...f.nodes.get(FILE)!, path: 'renamed.bin' });
      }
      await f.manager.localChanged(FILE);
      expect(queue.hooks).toContainEqual({ nodeId: FILE, kind: 'local' });
      expect(f.nodes.has(FILE)).toBe(true);
    } finally { release.resolve(); await idle(f.manager); }
    const path = change === 'rename' ? 'renamed.bin' : 'asset.bin';
    expect(queue.hooks).toEqual([]);
    expect(f.nodes.get(FILE)?.path).toBe(path);
    expect(await f.vault.readBinary(path)).toEqual(bytes(change === 'edit' ? 'edited!!' : 'abcdefgh'));
    expect(await f.store.fileStates()).toMatchObject([{ nodeId: FILE, status: 'synced' }]);
    if (change === 'edit' || direction === 'up') expect(f.api.committed.at(-1)?.data)
      .toEqual(bytes(change === 'edit' ? 'edited!!' : 'abcdefgh'));
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });

  it('local batch admission advances when removal cancels a transfer', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const batch = deferred<void>();
    f.deps.localCreatesPending = () => batch.promise;
    await f.manager.fileCreatedLocally(FILE);
    await waitFor(() => f.api.startUpload.mock.calls.length === 1);
    const removing = f.manager.beforeRemoteRemoval(FILE, 'trash').then(() => batch.resolve());
    f.clock.advance(999);
    expect(f.api.putPiece).not.toHaveBeenCalled();
    f.clock.advance(1);
    await removing;
    await idle(f.manager);
    expect(f.api.committed).toHaveLength(0);
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('abcdefgh'));
    expect(f.clock.timers.size).toBe(0);
  });

  it('no nested drain while interleaving', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    const gates = holdUploadPieces(f.api);
    const queue = f.manager as unknown as { drain(): Promise<void>; jobs: Array<{ nodeId: string; direction: string }> };
    const drain = vi.spyOn(queue, 'drain');
    const download = '5'.repeat(32);
    await f.manager.fileCreatedLocally(FILE);
    try {
      await waitFor(() => f.api.putPiece.mock.calls.length === 1);
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.vault.writeBinary('other.bin', bytes('second'));
      await f.manager.fileCreatedLocally(OTHER);
      f.nodes.set(download, { ...f.nodes.get(FILE)!, id: download, path: 'download.bin' });
      await f.remote('third', VERSION, download);
      await f.manager.fileContentChanged(download);
      gates.first.resolve();
      await waitFor(() => f.api.putPiece.mock.calls.length === 2);
      expect(queue.jobs).toEqual([
        { nodeId: FILE, direction: 'up' }, { nodeId: OTHER, direction: 'up' }, { nodeId: download, direction: 'down' },
      ]);
      expect(drain).toHaveBeenCalledTimes(1);
      expect(f.api.startUpload.mock.calls.map(([, request]) => request.node_id)).toEqual([FILE, FILE, OTHER]);
      expect(f.api.downloadRange).not.toHaveBeenCalled();
      expect(f.manager.status().transfer).toEqual({ path: 'asset.bin', direction: 'up', doneBytes: 4, totalBytes: 8 });
    } finally {
      gates.first.resolve();
      gates.second.resolve();
      await idle(f.manager);
    }
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
    expect(f.vault.binary('download.bin')).toEqual(bytes('third'));
  });

  it('a download yields between ranges', async () => {
    const f = await fixture({ remote: 'abcdefgh', mobile: true, threshold: 8, mode: 'available-offline' });
    const first = deferred<void>();
    const second = deferred<void>();
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange
      .mockImplementationOnce(async (...args) => { await first.promise; return range(...args); })
      .mockImplementationOnce(async (...args) => { await second.promise; return range(...args); });
    await f.manager.fileContentChanged(FILE);
    try {
      await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
      f.setMode('notes-downloaded');
      f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
      await f.remote('large remote', '5'.repeat(32), OTHER);
      await f.manager.fileContentChanged(OTHER);
      expect(await f.vault.stat('other.bin')).toBeNull();
      first.resolve();
      await waitFor(() => f.api.downloadRange.mock.calls.length === 2);
      expect(f.vault.binary('other.bin')).toEqual(bytes(''));
      expect(f.prefetchThumbnail).toHaveBeenCalledWith(OTHER, await sha256Bytes(bytes('large remote')));
      expect(await f.vault.stat('asset.bin')).toBeNull();
      expect(f.manager.status().transfer).toEqual({ path: 'asset.bin', direction: 'down', doneBytes: 4, totalBytes: 8 });
    } finally {
      first.resolve();
      second.resolve();
      await idle(f.manager);
    }
    expect(f.vault.binary('asset.bin')).toEqual(bytes('abcdefgh'));
  });

  it('transfers run one at a time in FIFO order and expose progress', async () => {
    const f = await fixture({ local: 'abcdefgh' });
    f.nodes.set(OTHER, { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin' });
    await f.vault.writeBinary('other.bin', bytes('second'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementationOnce(async (...args) => { await gate; return piece(...args); });
    const first = changed(f.manager, FILE);
    await waitFor(() => f.api.putPiece.mock.calls.length === 1);
    const second = changed(f.manager, OTHER);
    expect(f.manager.status().transfer).toEqual({ path: 'asset.bin', direction: 'up', doneBytes: 0, totalBytes: 8 });
    expect(f.api.startUpload.mock.calls.map(([, request]) => request.node_id)).toEqual([FILE, FILE]);
    release();
    await Promise.all([first, second]);
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
    expect(f.manager.status().transfer).toBeNull();
  });

  it('dispose during a suspended range prevents a late disk write', async () => {
    const f = await fixture({ remote: 'remote' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => { await gate; return range(...args); });
    const pending = f.manager.fileContentChanged(FILE);
    await waitFor(() => f.api.downloadRange.mock.calls.length === 1);
    f.manager.dispose();
    release();
    await pending;
    expect(await f.vault.stat('asset.bin')).toBeNull();
    expect(f.clock.timers.size).toBe(0);
  });

  it('a write finished by another app after ours is uploaded, not recorded synced', async () => {
    const f = await fixture({ local: 'old', remote: 'remote' });
    await f.baseline('old');
    await f.remote('remote', '5'.repeat(32));
    const saved = vi.spyOn(f.store, 'putFileState');
    const write = f.vault.writeBinary.bind(f.vault);
    vi.spyOn(f.vault, 'writeBinary').mockImplementationOnce(async (path, data) => {
      await write(path, data);
      await write(path, bytes('newest'));
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('newest'));
    expect(f.api.committed[0]!.data).toEqual(bytes('newest'));
    expect(saved.mock.calls.some(([state]) => state.status === 'synced' && state.versionId === '5'.repeat(32))).toBe(false);
    expect(await f.store.fileStates()).toMatchObject([{ versionId: f.api.committed[0]!.result.version_id }]);
  });

  it('a replayed remote hook after our commit does not roll back the winner', async () => {
    const f = await fixture({ local: 'old', remote: 'remote' });
    await f.baseline('old');
    await f.vault.writeBinary('asset.bin', bytes('unsent edit'));
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.api.committed[0]!.data).toEqual(bytes('unsent edit'));
    expect(f.recordCommitted).toHaveBeenCalledTimes(1);
    // The acknowledgement updates TreeSync before its feed consumes our commit.
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('unsent edit'));
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('a restart between commit and acknowledgement records the commit without re-uploading', async () => {
    const f = await fixture({ local: 'winner' });
    f.recordCommitted.mockRejectedValueOnce(new Error('interrupted acknowledgement'));
    await changed(f.manager, FILE);
    expect(f.api.committed).toHaveLength(1);
    expect(await f.store.transfers()).toHaveLength(1);
    expect(await f.store.fileStates()).toEqual([]);
    f.manager.dispose();
    f.nodes.clear();
    for (const node of await f.store.nodes()) f.nodes.set(node.id, node);
    f.api.putPiece.mockClear();
    await f.makeManager().start();
    expect(f.api.putPiece).not.toHaveBeenCalled();
    expect(f.api.commitUpload).toHaveBeenCalledTimes(1);
    expect(f.recordCommitted).toHaveBeenCalledTimes(2);
    expect(await f.store.transfers()).toEqual([]);
    expect(await f.store.nodes()).toMatchObject([{ contentVersionId: f.api.committed[0]!.result.version_id }]);
  });

  it('commit acknowledgement precedes FileState and transfer deletion', async () => {
    const f = await fixture({ local: 'winner' });
    const order: string[] = [];
    const record = f.recordCommitted.getMockImplementation()!;
    f.recordCommitted.mockImplementation(async (...args) => {
      expect(f.api.committed).toHaveLength(1);
      expect(await f.store.fileStates()).toEqual([]);
      expect(await f.store.transfers()).toHaveLength(1);
      await record(...args);
      order.push('recordCommitted');
    });
    const put = f.store.putFileState.bind(f.store);
    vi.spyOn(f.store, 'putFileState').mockImplementation(async (state) => {
      expect((await f.store.nodes())[0]!.contentVersionId).toBe(state.versionId);
      expect(await f.store.transfers()).toHaveLength(1);
      await put(state);
      order.push('putFileState');
    });
    f.afterCommit.mockImplementation(() => { order.push('afterCommit'); });
    await changed(f.manager, FILE);
    expect(f.recordCommitted).toHaveBeenCalledTimes(1);
    expect(f.afterCommit).toHaveBeenCalledExactlyOnceWith(
      FILE,
      f.api.committed[0]!.request.sha256,
      'asset.bin',
    );
    expect(order).toEqual(['recordCommitted', 'putFileState', 'afterCommit']);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('a thumbnail callback failure never affects committed sync state', async () => {
    const f = await fixture({ local: 'winner' });
    f.afterCommit.mockImplementationOnce(() => { throw new Error('thumbnail failed'); });

    await changed(f.manager, FILE);

    expect(f.afterCommit).toHaveBeenCalledTimes(1);
    expect(await f.store.fileStates()).toMatchObject([{
      nodeId: FILE,
      versionId: f.api.committed[0]!.result.version_id,
      status: 'synced',
    }]);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('dispose prevents later thumbnail callbacks', async () => {
    const f = await fixture({ remote: 'large', mobile: true, threshold: 0 });
    await f.manager.start();
    f.prefetchThumbnail.mockClear();

    f.manager.dispose();
    await f.remote('new large', OTHER);
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);

    expect(f.prefetchThumbnail).not.toHaveBeenCalled();
    expect(f.afterCommit).not.toHaveBeenCalled();
  });

  it('a synced file missing on disk is downloaded again, including after restart', async () => {
    const f = await fixture({ remote: 'server' });
    await f.manager.download(FILE);
    await f.vault.trash('asset.bin');
    await f.manager.download(FILE);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('server'));
    await f.vault.trash('asset.bin');
    f.manager.dispose();
    await f.makeManager().start();
    expect(f.vault.binary('asset.bin')).toEqual(bytes('server'));
  });

  it('growth before the pre-commit reread is rejected before allocating local bytes', async () => {
    const f = await fixture({ local: 'fits', max: 4 });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementationOnce(async (...args) => {
      await piece(...args);
      await f.vault.writeBinary('asset.bin', bytes('now too large'));
      f.vault.calls.length = 0;
      return { missing: [] };
    });
    await changed(f.manager, FILE);
    expect(f.vault.calls.filter((call) => call.method === 'readBinary')).toEqual([]);
    expect(f.api.commitUpload).not.toHaveBeenCalled();
    expect(await f.store.fileStates()).toMatchObject([{ status: 'too-large' }]);
    expect(await f.store.transfers()).toEqual([]);
  });

  it('growth during download is split before allocating local bytes in the final guard', async () => {
    const f = await fixture({ local: 'old', remote: 'new', max: 4 });
    await f.baseline('old');
    await f.remote('new', '5'.repeat(32));
    const range = f.api.downloadRange.getMockImplementation()!;
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await f.vault.writeBinary('asset.bin', bytes('now too large'));
      f.vault.calls.length = 0;
      return range(...args);
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    const splitIndex = f.vault.calls.findIndex((call) => call.method === 'rename');
    expect(splitIndex).toBeGreaterThanOrEqual(0);
    expect(f.vault.calls.slice(0, splitIndex).filter((call) => call.method === 'readBinary')).toEqual([]);
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes('now too large'));
    expect(f.vault.binary('asset.bin')).toEqual(bytes('new'));
  });

  it.each(['start', 'piece', 'commit'] as const)('a server size refusal at %s racing a shrink uploads the smaller file', async (phase) => {
    const f = await fixture({ local: 'large' });
    const refuse = async () => {
      await f.vault.writeBinary('asset.bin', bytes('fits'));
      throw new SyncApiError('file_too_large', 'limit', { maxFileBytes: 4 });
    };
    if (phase === 'start') f.api.startUpload.mockImplementationOnce(refuse);
    else if (phase === 'piece') f.api.putPiece.mockImplementationOnce(refuse);
    else f.api.commitUpload.mockImplementationOnce(refuse);
    await changed(f.manager, FILE);
    expect(f.api.committed[0]?.data).toEqual(bytes('fits'));
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced', size: 4 }]);
    expect(f.notices.filter((notice) => notice.kind === 'too-large')).toEqual([]);
  });

  it('status callbacks never observe a negative queued count when an active upload is removed', async () => {
    const f = await fixture({ local: 'new' });
    const commit = f.api.commitUpload.getMockImplementation()!;
    f.api.commitUpload.mockImplementationOnce(async (...args) => {
      const result = await commit(...args);
      await f.vault.writeBinary('asset.bin', bytes('new'));
      return result;
    });
    const counts: number[] = [];
    f.onStatus.mockImplementation(() => counts.push(f.manager.status().queued));
    await changed(f.manager, FILE);
    expect(counts.length).toBeGreaterThan(0);
    expect(Math.min(...counts)).toBe(0);
  });

  it('a hook fired during splitOccupied does not deadlock', async () => {
    const f = await fixture({ local: 'occupied', remote: 'server' });
    const split = f.splitOccupied.getMockImplementation()!;
    let returned = false;
    f.splitOccupied.mockImplementationOnce(async (id) => {
      const path = await split(id);
      await f.manager.fileCreatedLocally(OTHER);
      await f.manager.fileContentChanged(FILE);
      await f.manager.fileRemoved(OTHER);
      returned = true;
      return path;
    });
    const pending = f.manager.fileContentChanged(FILE);
    await waitFor(() => returned);
    await pending;
    await idle(f.manager);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('server'));
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes('occupied'));
  });

  it('hooks return while a transfer is pending and restart reconstructs their durable intent', async () => {
    const f = await fixture({ local: 'first' });
    const other = { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin', name: 'other.bin' };
    f.nodes.set(OTHER, other);
    await f.store.mutate({ putTreeNodes: [other] });
    await f.vault.writeBinary('other.bin', bytes('second'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementationOnce(async (...args) => { await gate; return piece(...args); });
    const pending = changed(f.manager, FILE);
    await waitFor(() => f.api.putPiece.mock.calls.length === 1);
    let returned = false;
    void f.manager.fileCreatedLocally(OTHER).then(() => { returned = true; });
    await waitFor(() => returned);
    f.manager.dispose();
    release();
    await pending;
    f.nodes.clear();
    for (const node of await f.store.nodes()) f.nodes.set(node.id, node);
    await f.makeManager().start();
    expect(f.api.committed.map((entry) => entry.request.node_id)).toEqual([FILE, OTHER]);
  });

  it('a node removed during the final disk guard cancels the download without retrying a stale path', async () => {
    const f = await fixture({ local: 'old', remote: 'new' });
    await f.baseline('old');
    await f.remote('new', '5'.repeat(32));
    const range = f.api.downloadRange.getMockImplementation()!;
    const read = f.vault.readBinary.bind(f.vault);
    const stat = f.vault.stat.bind(f.vault);
    f.api.downloadRange.mockImplementationOnce(async (...args) => {
      await f.vault.writeBinary('asset.bin', bytes('old')); // Force the final guard to rehash.
      vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
        const data = await read(path);
        f.nodes.delete(FILE);
        await f.manager.fileRemoved(FILE);
        // The read already in flight may finish; subsequent attempts must stop.
        let checks = 0;
        vi.spyOn(f.vault, 'stat').mockImplementation(async (candidate) => {
          if (++checks > 1) throw new Error('Repeated a stale guard');
          return stat(candidate);
        });
        return data;
      });
      return range(...args);
    });
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.clock.timers.size).toBe(0);
    expect(f.vault.binary('asset.bin')).toEqual(bytes('old'));
    expect(await f.store.fileStates()).toEqual([]);
  });

  it('a tracked too-large FileState remains visible after restart without rereading bytes', async () => {
    const f = await fixture({ local: 'too large', max: 4 });
    await changed(f.manager, FILE);
    f.manager.dispose();
    f.vault.calls.length = 0;
    const manager = f.makeManager();
    await manager.start();
    expect(manager.status().tooLarge).toEqual(['asset.bin']);
    expect(f.vault.calls.filter((call) => call.method === 'readBinary')).toEqual([]);
    expect(f.notices).toEqual([{ kind: 'too-large', path: 'asset.bin' }]);
  });

  it('too-large reporting uses tracked FileState across split and restart, leaving local-only copies to TreeSync', async () => {
    const f = await fixture({ local: 'oversized local', remote: 'old', max: 4 });
    await f.baseline('old', { status: 'too-large' });
    await f.remote('new', '5'.repeat(32));
    await f.manager.fileContentChanged(FILE);
    await idle(f.manager);
    expect(f.manager.status().tooLarge).toEqual([]);
    expect(await f.vault.readBinary('asset (from iPad).bin')).toEqual(bytes('oversized local'));
    f.manager.dispose();
    const manager = f.makeManager();
    await manager.start();
    expect(manager.status().tooLarge).toEqual([]);
    expect(await f.store.fileStates()).toMatchObject([{ status: 'synced' }]);
  });

  it('remote removal leaves a quota-parked upload in place for the tree', async () => {
    const f = await fixture({ local: 'fits', max: 4 });
    f.api.startUpload.mockRejectedValue(quotaError());
    await changed(f.manager, FILE);
    await f.manager.beforeRemoteRemoval(FILE, 'permanent');
    expect(f.splitOccupied).not.toHaveBeenCalled();
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('fits'));
    expect(f.api.committed).toEqual([]);
  });

  it('restart completes a removal hook acknowledged while another transfer was pending', async () => {
    const f = await fixture({ local: 'first' });
    const other = { ...f.nodes.get(FILE)!, id: OTHER, path: 'other.bin', name: 'other.bin' };
    f.nodes.set(OTHER, other);
    await f.store.mutate({ putTreeNodes: [other] });
    await f.store.putFileState({ nodeId: OTHER, versionId: VERSION, sha256: await sha256Bytes(bytes('old')),
      size: 3, mtime: 1, status: 'synced', pinned: false });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const piece = f.api.putPiece.getMockImplementation()!;
    f.api.putPiece.mockImplementationOnce(async (...args) => { await gate; return piece(...args); });
    const pending = changed(f.manager, FILE);
    await waitFor(() => f.api.putPiece.mock.calls.length === 1);
    await f.store.mutate({ deleteNodeIds: [OTHER] });
    f.nodes.delete(OTHER);
    await f.manager.fileRemoved(OTHER);
    f.manager.dispose();
    release();
    await pending;
    expect((await f.store.fileStates()).some((state) => state.nodeId === OTHER)).toBe(true);
    f.nodes.clear();
    for (const node of await f.store.nodes()) f.nodes.set(node.id, node);
    await f.makeManager().start();
    expect((await f.store.fileStates()).some((state) => state.nodeId === OTHER)).toBe(false);
  });

  it.each([false, true])('a remote delete leaves a too-large local file for the tree (server refusal=%s)', async (serverRefusal) => {
    const f = await fixture({ local: 'old', max: serverRefusal ? 100 : 4 });
    await f.baseline('old');
    await f.vault.writeBinary('asset.bin', bytes('oversized local'));
    if (serverRefusal) f.api.startUpload.mockRejectedValue(new SyncApiError('file_too_large', 'limit', { maxFileBytes: 4 }));
    await changed(f.manager, FILE);
    await f.manager.beforeRemoteRemoval(FILE, 'permanent');
    expect(await f.vault.readBinary('asset.bin')).toEqual(bytes('oversized local'));
    expect(f.api.committed).toEqual([]);
    f.nodes.delete(FILE);
    await f.manager.fileRemoved(FILE);
    await idle(f.manager);
    expect(await f.store.fileStates()).toEqual([]);
    await f.manager.beforeRemoteRemoval(FILE, 'permanent');
    expect(f.splitOccupied).not.toHaveBeenCalled();
  });
});
