import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ByteBudget } from '../src/sync/byteBudget';
import {
  DownloadModeController,
  resolveDownloadMode,
} from '../src/sync/downloadModes';
import { FileManager, type FilesApi } from '../src/sync/files';
import { sha256Bytes } from '../src/sync/hash';
import * as hashing from '../src/sync/hash';
import type { DownloadMode, Registry } from '../src/sync/registry';
import { openLocalStore, type FileState, type LocalNode, type LocalStore } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const ROOT = '1'.repeat(32);
const FOLDER = '2'.repeat(32);
const NESTED = '3'.repeat(32);
const CLEAN = '4'.repeat(32);
const MODIFIED = '5'.repeat(32);
const VERSION = '6'.repeat(32);
const OPEN = '7'.repeat(32);
const OFFLINE = '8'.repeat(32);
const UNRELATED_FOLDER = '9'.repeat(32);
const UNRELATED = 'a'.repeat(32);
const SERVER_BYTES = 'server bytes';

const managers: FileManager[] = [];
const stores: LocalStore[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
});

function registry(modes: Map<string, DownloadMode> = new Map()): Registry {
  return {
    downloadMode: vi.fn(async (rootId: string, folderNodeId: string) => modes.get(`${rootId}:${folderNodeId}`) ?? null),
    setDownloadMode: vi.fn(async (rootId: string, folderNodeId: string, mode: DownloadMode) => {
      modes.set(`${rootId}:${folderNodeId}`, mode);
    }),
  } as unknown as Registry;
}

function folder(id: string, parentId: string | null, path: string): LocalNode {
  return {
    id,
    parentId,
    name: path.split('/').at(-1)!,
    kind: 'folder',
    revision: 1,
    path,
    syncedSha256: null,
    mtime: 1,
    size: 0,
  };
}

function file(id: string, parentId: string, path: string, sha256: string): LocalNode {
  return {
    id,
    parentId,
    name: path.split('/').at(-1)!,
    kind: 'file',
    revision: 1,
    path,
    syncedSha256: sha256,
    contentVersionId: VERSION,
    contentSize: SERVER_BYTES.length,
    contentSeq: 1,
    mtime: 1,
    size: SERVER_BYTES.length,
  };
}

async function modeFixture() {
  const baseline = await sha256Bytes(new TextEncoder().encode(SERVER_BYTES));
  const vault = new MemoryVault({
    'Folder/clean.bin': SERVER_BYTES,
    'Folder/modified.bin': 'local change',
    'Folder/open.pdf': SERVER_BYTES,
    'Folder/Child/offline.bin': SERVER_BYTES,
    'Other/other.bin': SERVER_BYTES,
  });
  const nodes = new Map<string, LocalNode>([
    [FOLDER, folder(FOLDER, null, 'Folder')],
    [NESTED, folder(NESTED, FOLDER, 'Folder/Child')],
    [UNRELATED_FOLDER, folder(UNRELATED_FOLDER, null, 'Other')],
    [CLEAN, file(CLEAN, FOLDER, 'Folder/clean.bin', baseline)],
    [MODIFIED, file(MODIFIED, FOLDER, 'Folder/modified.bin', baseline)],
    [OPEN, file(OPEN, FOLDER, 'Folder/open.pdf', baseline)],
    [OFFLINE, file(OFFLINE, NESTED, 'Folder/Child/offline.bin', baseline)],
    [UNRELATED, file(UNRELATED, UNRELATED_FOLDER, 'Other/other.bin', baseline)],
  ]);
  const store = await openLocalStore(`download-modes-${Math.random()}`, new IDBFactory());
  stores.push(store);
  await store.mutate({ putTreeNodes: [...nodes.values()] });
  for (const nodeId of [CLEAN, MODIFIED, OPEN, OFFLINE, UNRELATED]) {
    const node = nodes.get(nodeId)!;
    const stat = await vault.stat(node.path);
    await store.putFileState({
      nodeId,
      versionId: VERSION,
      sha256: baseline,
      size: SERVER_BYTES.length,
      mtime: stat!.mtime,
      status: 'synced',
      pinned: false,
    });
  }
  const modes = registry(new Map([[`${ROOT}:${NESTED}`, 'available-offline']]));
  const budget = new ByteBudget();
  const api = {
    storage: vi.fn(async () => ({ used_bytes: 0, quota_bytes: 1_000, max_file_bytes: 1_000,
      piece_bytes: 4, mobile_download_bytes: 20 })),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }),
    putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }),
    cancelUpload: vi.fn(async () => undefined),
    cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async (_nodeId: string, _version: string, start: number, end: number) =>
      new TextEncoder().encode(SERVER_BYTES).slice(start, end + 1)),
  } satisfies FilesApi;
  const open = new Set(['Folder/open.pdf']);
  const manager = new FileManager({
    byteBudget: budget,
    api,
    store,
    adapter: vault,
    nodes: () => nodes,
    splitOccupied: async () => null,
    recordCommitted: async () => undefined,
    afterAnnounce: () => undefined,
    afterCommit: () => undefined,
    prefetchThumbnail: () => undefined,
    thumbnailSignal: () => undefined,
    vaultId: ROOT,
    isMobile: false,
    downloadMode: (chain) => resolveDownloadMode(modes, ROOT, chain, false),
    isOpen: (path) => open.has(path),
    downloadThreshold: () => 20,
    maxFileBytes: () => 1_000,
    pieceBytes: () => 4,
    onNotice: () => undefined,
    onStatus: () => undefined,
    clock: new FakeClock(),
  });
  managers.push(manager);
  return { baseline, budget, manager, modes, nodes, open, store, vault };
}

describe('download modes', () => {
  it('mode writes stay ordered when a root has no active file manager', async () => {
    const modes = registry();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const write = vi.mocked(modes.setDownloadMode).getMockImplementation()!;
    vi.mocked(modes.setDownloadMode).mockImplementation(async (rootId, folderId, mode) => {
      if (rootId === ROOT && mode === 'notes-downloaded') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await write(rootId, folderId, mode);
    });
    const controller = new DownloadModeController(modes, () => null);
    const first = controller.applyModeChange(ROOT, FOLDER, 'notes-downloaded');
    await firstStarted.promise;
    const second = controller.applyModeChange(ROOT, FOLDER, 'available-offline');
    // An independent root still progresses while this root's write is held.
    await controller.applyModeChange('b'.repeat(32), '', 'available-offline');
    releaseFirst.resolve();
    await Promise.all([first, second]);

    expect(await modes.downloadMode(ROOT, FOLDER)).toBe('available-offline');
  });

  it('mode change through FileManager evicts only clean closed files outside offline overrides', async () => {
    const fixture = await modeFixture();
    const controller = new DownloadModeController(fixture.modes,
      (rootId) => rootId === ROOT ? fixture.manager : null);

    await controller.applyModeChange(ROOT, FOLDER, 'notes-downloaded');

    expect((await fixture.vault.stat('Folder/clean.bin'))?.size).toBe(0);
    expect(await fixture.vault.readText('Folder/modified.bin')).toBe('local change');
    expect(await fixture.vault.readText('Folder/open.pdf')).toBe(SERVER_BYTES);
    expect(await fixture.vault.readText('Folder/Child/offline.bin')).toBe(SERVER_BYTES);
    expect(await fixture.modes.downloadMode(ROOT, FOLDER)).toBe('notes-downloaded');
  });

  it('an edit while eviction hashing is suspended is kept', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const hashingStarted = deferred<void>();
    const releaseHash = deferred<void>();
    const realHash = hashing.sha256Bytes;
    vi.spyOn(hashing, 'sha256Bytes').mockImplementation(async (data) => {
      hashingStarted.resolve();
      await releaseHash.promise;
      return realHash(data);
    });

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await hashingStarted.promise;
    await fixture.vault.writeText('Folder/clean.bin', 'edited during hash');
    releaseHash.resolve();
    await eviction;

    expect(await fixture.vault.readText('Folder/clean.bin')).toBe('edited during hash');
    expect((await fixture.store.fileStates()).find(({ nodeId }) => nodeId === CLEAN)?.status).toBe('synced');
  });

  it('an attachment opened while eviction hashing is suspended is kept', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const hashingStarted = deferred<void>();
    const releaseHash = deferred<void>();
    const realHash = hashing.sha256Bytes;
    vi.spyOn(hashing, 'sha256Bytes').mockImplementation(async (data) => {
      hashingStarted.resolve();
      await releaseHash.promise;
      return realHash(data);
    });

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await hashingStarted.promise;
    fixture.open.add('Folder/clean.bin');
    releaseHash.resolve();
    await eviction;

    expect(await fixture.vault.readText('Folder/clean.bin')).toBe(SERVER_BYTES);
  });

  it('an offline override requested while eviction hashing is suspended keeps the file', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const hashingStarted = deferred<void>();
    const releaseHash = deferred<void>();
    const realHash = hashing.sha256Bytes;
    vi.spyOn(hashing, 'sha256Bytes').mockImplementation(async (data) => {
      hashingStarted.resolve();
      await releaseHash.promise;
      return realHash(data);
    });

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await hashingStarted.promise;
    const controller = new DownloadModeController(fixture.modes, () => fixture.manager);
    const modeChange = controller.applyModeChange(ROOT, FOLDER, 'available-offline');
    releaseHash.resolve();
    await Promise.all([eviction, modeChange]);
    await fixture.manager.settled();

    expect(await fixture.vault.readBinary('Folder/clean.bin')).toEqual(new TextEncoder().encode(SERVER_BYTES));
  });

  it('an offline mode requested during the final eviction stat keeps the file', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const finalStatStarted = deferred<void>();
    const releaseFinalStat = deferred<void>();
    const stat = fixture.vault.stat.bind(fixture.vault);
    let cleanStats = 0;
    vi.spyOn(fixture.vault, 'stat').mockImplementation(async (path) => {
      const result = await stat(path);
      if (path === 'Folder/clean.bin' && ++cleanStats === 2) {
        finalStatStarted.resolve();
        await releaseFinalStat.promise;
      }
      return result;
    });
    const controller = new DownloadModeController(fixture.modes,
      (rootId) => rootId === ROOT ? fixture.manager : null);

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await finalStatStarted.promise;
    const modeChange = controller.applyModeChange(ROOT, FOLDER, 'available-offline');
    releaseFinalStat.resolve();
    await Promise.all([eviction, modeChange]);
    await fixture.manager.settled();

    expect(await fixture.vault.readBinary('Folder/clean.bin')).toEqual(new TextEncoder().encode(SERVER_BYTES));
    expect((await fixture.store.fileStates()).find(({ nodeId }) => nodeId === CLEAN)?.status).toBe('synced');
    expect(await fixture.modes.downloadMode(ROOT, FOLDER)).toBe('available-offline');
  });

  it('an unrelated mode request during eviction revalidates and still replaces the file', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const finalStatStarted = deferred<void>();
    const releaseFinalStat = deferred<void>();
    const stat = fixture.vault.stat.bind(fixture.vault);
    let cleanStats = 0;
    vi.spyOn(fixture.vault, 'stat').mockImplementation(async (path) => {
      const result = await stat(path);
      if (path === 'Folder/clean.bin' && ++cleanStats === 2) {
        finalStatStarted.resolve();
        await releaseFinalStat.promise;
      }
      return result;
    });
    const controller = new DownloadModeController(fixture.modes,
      (rootId) => rootId === ROOT ? fixture.manager : null);

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await finalStatStarted.promise;
    const modeChange = controller.applyModeChange(ROOT, UNRELATED_FOLDER, 'notes-downloaded');
    releaseFinalStat.resolve();
    await Promise.all([eviction, modeChange]);

    expect((await fixture.vault.stat('Folder/clean.bin'))?.size).toBe(0);
    expect((await fixture.store.fileStates()).find(({ nodeId }) => nodeId === CLEAN)?.status)
      .toBe('placeholder');
    expect((await fixture.vault.stat('Other/other.bin'))?.size).toBe(0);
    expect(await fixture.modes.downloadMode(ROOT, UNRELATED_FOLDER)).toBe('notes-downloaded');
    // An unrelated mode request must not restart A's budgeted read/hash job.
    expect(fixture.vault.calls.filter((call) => call.method === 'readBinary' && call.path === 'Folder/clean.bin'))
      .toHaveLength(1);
  });

  it.each([false, true])('A keeps its bytes when offline is requested while eviction waits behind B (offline first: %s)',
    async (offlineFirst) => {
      const fixture = await modeFixture();
      await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
      const writeStarted = deferred<void>();
      const releaseWrite = deferred<void>();
      const write = vi.mocked(fixture.modes.setDownloadMode).getMockImplementation()!;
      vi.spyOn(fixture.modes, 'setDownloadMode').mockImplementation(async (rootId, folderId, mode) => {
        if (folderId === UNRELATED_FOLDER) {
          writeStarted.resolve();
          await releaseWrite.promise;
        }
        await write(rootId, folderId, mode);
      });
      const controller = new DownloadModeController(fixture.modes, () => fixture.manager);
      const otherMode = controller.applyModeChange(ROOT, UNRELATED_FOLDER, 'notes-downloaded');
      await writeStarted.promise;
      // Cover both sides of the queue boundary: a waiting retry before the
      // offline request, and a pending offline write before the eviction.
      const offline = () => controller.applyModeChange(ROOT, FOLDER, 'available-offline');
      const evict = () => fixture.manager.replaceWithPlaceholder(CLEAN);
      const first = offlineFirst ? offline() : evict();
      const second = offlineFirst ? evict() : offline();
      expect(await fixture.modes.downloadMode(ROOT, FOLDER)).toBe('notes-downloaded');
      releaseWrite.resolve();
      await Promise.all([otherMode, first, second]);
      await fixture.manager.settled();

      expect(await fixture.vault.readBinary('Folder/clean.bin')).toEqual(new TextEncoder().encode(SERVER_BYTES));
      expect((await fixture.store.fileStates()).find(({ nodeId }) => nodeId === CLEAN)?.status).toBe('synced');
      expect(await fixture.modes.downloadMode(ROOT, FOLDER)).toBe('available-offline');
      expect((await fixture.vault.stat('Other/other.bin'))?.size).toBe(0);
      expect(await fixture.vault.readText('Folder/modified.bin')).toBe('local change');
      expect(await fixture.vault.readText('Folder/Child/offline.bin')).toBe(SERVER_BYTES);
    });

  it('eviction reads and hashes once under the shared byte budget', async () => {
    const fixture = await modeFixture();
    await fixture.modes.setDownloadMode(ROOT, FOLDER, 'notes-downloaded');
    const admitted = deferred<void>();
    const releaseBudget = deferred<void>();
    const releaseLease = vi.fn();
    vi.spyOn(fixture.budget, 'read').mockImplementation(async () => {
      admitted.resolve();
      await releaseBudget.promise;
      return releaseLease;
    });

    const eviction = fixture.manager.replaceWithPlaceholder(CLEAN);
    await admitted.promise;
    expect(fixture.vault.calls.filter((call) => call.method === 'readBinary' && call.path === 'Folder/clean.bin'))
      .toHaveLength(0);
    releaseBudget.resolve();
    await eviction;

    expect(fixture.vault.calls.filter((call) => call.method === 'readBinary' && call.path === 'Folder/clean.bin'))
      .toHaveLength(1);
    expect(releaseLease).toHaveBeenCalledOnce();
  });

  it('mode inherits from the nearest folder', async () => {
    const modes = registry(new Map([
      [`${ROOT}:`, 'notes-downloaded'],
      [`${ROOT}:${FOLDER}`, 'available-offline'],
      [`${ROOT}:${NESTED}`, 'notes-downloaded'],
    ]));

    await expect(resolveDownloadMode(modes, ROOT, [FOLDER, NESTED], false)).resolves.toBe('notes-downloaded');
    await expect(resolveDownloadMode(modes, ROOT, [FOLDER], false)).resolves.toBe('available-offline');
  });

  it('mobile default is notes downloaded', async () => {
    await expect(resolveDownloadMode(registry(), ROOT, [], true)).resolves.toBe('notes-downloaded');
    await expect(resolveDownloadMode(registry(), ROOT, [], false)).resolves.toBe('available-offline');
  });
});
