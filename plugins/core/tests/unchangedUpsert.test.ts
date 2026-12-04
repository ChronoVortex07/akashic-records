import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';

import type { StorageInfo } from '../src/sync/contract';
import { ByteBudget } from '../src/sync/byteBudget';
import { FileManager, type FilesApi } from '../src/sync/files';
import { sha256Bytes } from '../src/sync/hash';
import { openLocalStore, type LocalNode } from '../src/sync/store';
import { FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const FILE = '1'.repeat(32);
const VAULT = '2'.repeat(32);
const VERSION = '3'.repeat(32);

describe('unchanged node upserts', () => {
  it('are a no-op when FileManager receives fileContentChanged', async () => {
    const store = await openLocalStore('unchanged-upsert', new IDBFactory());
    const vault = new MemoryVault({ 'asset.bin': 'same bytes' });
    const data = new TextEncoder().encode('same bytes');
    const sha256 = await sha256Bytes(data);
    const stat = await vault.stat('asset.bin');
    expect(stat).not.toBeNull();
    const node: LocalNode = {
      id: FILE,
      parentId: null,
      name: 'asset.bin',
      kind: 'file',
      revision: 1,
      path: 'asset.bin',
      syncedSha256: sha256,
      contentVersionId: VERSION,
      contentSize: data.length,
      contentSeq: 1,
      mtime: 0,
      size: 0,
    };
    await store.mutate({ putTreeNodes: [node] });
    await store.putFileState({
      nodeId: FILE,
      versionId: VERSION,
      sha256,
      size: stat!.size,
      mtime: stat!.mtime,
      seq: 1,
      status: 'synced',
      pinned: false,
    });
    const storage: StorageInfo = {
      used_bytes: 0,
      quota_bytes: 1_000_000,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    };
    const api = {
      storage: vi.fn(async () => storage),
      startUpload: vi.fn<FilesApi['startUpload']>(),
      putPiece: vi.fn<FilesApi['putPiece']>(),
      commitUpload: vi.fn<FilesApi['commitUpload']>(),
      cancelUpload: vi.fn<FilesApi['cancelUpload']>(),
      cancelUploadIntent: vi.fn<FilesApi['cancelUploadIntent']>(),
      downloadRange: vi.fn<FilesApi['downloadRange']>(),
    } satisfies FilesApi;
    const manager = new FileManager({
      byteBudget: new ByteBudget(),
      api,
      store,
      adapter: vault,
      nodes: () => new Map([[FILE, node]]),
      splitOccupied: vi.fn(async () => null),
      recordCommitted: vi.fn(async () => undefined),
      afterCommit: vi.fn(),
      afterAnnounce: vi.fn(),
      prefetchThumbnail: vi.fn(),
      thumbnailSignal: vi.fn(),
      vaultId: VAULT,
      isMobile: false,
      downloadThreshold: () => storage.mobile_download_bytes,
      maxFileBytes: () => storage.max_file_bytes,
      pieceBytes: () => storage.piece_bytes,
      onNotice: vi.fn(),
      onStatus: vi.fn(),
      clock: new FakeClock(),
    });
    try {
      await manager.start();
      vault.calls.splice(0);
      const putFileState = vi.spyOn(store, 'putFileState');
      const putTransfer = vi.spyOn(store, 'putTransfer');

      await manager.fileContentChanged(FILE);
      await manager.settled();

      expect(putFileState).not.toHaveBeenCalled();
      expect(putTransfer).not.toHaveBeenCalled();
      expect(await store.transfers()).toEqual([]);
      expect(api.startUpload).not.toHaveBeenCalled();
      expect(api.downloadRange).not.toHaveBeenCalled();
      expect(vault.calls.filter(({ method }) =>
        method === 'writeBinary' || method === 'createEmptyFile' || method === 'deleteFile' ||
        method === 'rename' || method === 'trash')).toEqual([]);
    } finally {
      manager.dispose();
      store.close();
    }
  });
});
