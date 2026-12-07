import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';

import {
  migrateLegacyBinding,
  openRegistry,
  type MigrationBackupWriter,
  type RootRecord,
} from '../src/sync/registry';
import {
  openLocalStore,
  type Binding,
  type FileState,
  type LocalNode,
  type LocalStore,
  type QueuedOp,
  type Transfer,
} from '../src/sync/store';

const INSTALL_ID = '1010101010101010';
const ROOT_ID = '20202020202020202020202020202020';
const NOTE_ID = '30303030303030303030303030303030';
const FILE_ID = '40404040404040404040404040404040';

const binding: Binding = {
  serviceUrl: 'https://service.test',
  vaultId: ROOT_ID,
  vaultName: 'Legacy vault',
  userId: '50505050505050505050505050505050',
  boundAt: 1_700_000_000_000,
  role: 'editor',
  ownerName: 'Alex',
};

const note: LocalNode = {
  id: NOTE_ID,
  parentId: null,
  name: 'Note.md',
  kind: 'note',
  revision: 3,
  path: 'Note.md',
  syncedSha256: null,
  diskBaseline: new Uint8Array([7, 8, 9]),
  mtime: 123,
  size: 12,
};

const file: LocalNode = {
  id: FILE_ID,
  parentId: null,
  name: 'asset.bin',
  kind: 'file',
  revision: 2,
  path: 'asset.bin',
  syncedSha256: 'a'.repeat(64),
  contentVersionId: '60606060606060606060606060606060',
  contentSize: 8,
  contentSeq: 4,
  mtime: 456,
  size: 8,
};

const queued: QueuedOp = {
  op_id: '70707070707070707070707070707070',
  type: 'rename',
  node_id: NOTE_ID,
  name: 'Renamed.md',
};

const fileState: FileState = {
  nodeId: FILE_ID,
  versionId: file.contentVersionId!,
  sha256: file.syncedSha256,
  size: file.size,
  mtime: file.mtime,
  status: 'placeholder',
  pinned: false,
};

const transfer: Transfer = {
  intentId: '80808080808080808080808080808080',
  nodeId: FILE_ID,
  uploadId: '90909090909090909090909090909090',
  sha256: 'b'.repeat(64),
  size: 32,
  baseVersionId: file.contentVersionId!,
  queuedAt: 1_700_000_000_100,
};

async function seedLegacy(idb: IDBFactory, pending = false): Promise<LocalStore> {
  const store = await openLocalStore(`akashic-records-sync:${INSTALL_ID}`, idb);
  if (pending) await store.setPendingBinding(binding);
  else await store.setBinding(binding);
  await store.mutate({ putNodes: [note, file], enqueueOps: [queued], cursor: 41 });
  await store.appendUpdate(NOTE_ID, new Uint8Array([1, 2, 3, 4]));
  await store.putFileState(fileState);
  await store.putTransfer(transfer);
  return store;
}

async function legacySnapshot(store: LocalStore) {
  const nodes = await store.nodes();
  return {
    binding: await store.getBinding(),
    pendingBinding: await store.getPendingBinding(),
    nodes,
    queued: await store.queued(),
    updates: await Promise.all(nodes.map(async ({ id }) => [id, await store.updates(id)] as const)),
    fileStates: await store.fileStates(),
    transfers: await store.transfers(),
    cursor: await store.cursor(),
  };
}

function backupSpy() {
  const writes: Array<{ path: string; contents: string }> = [];
  const backup: MigrationBackupWriter = vi.fn(async (path, contents) => {
    writes.push({ path, contents });
  });
  return { backup, writes };
}

describe('sync registry', () => {
  it('migration copies nothing', async () => {
    const idb = new IDBFactory();
    const legacy = await seedLegacy(idb);
    const registry = await openRegistry(INSTALL_ID, idb);
    const before = await legacySnapshot(legacy);
    const { backup, writes } = backupSpy();

    const migrated = await migrateLegacyBinding(registry, legacy, INSTALL_ID, backup);

    expect(migrated).toEqual({
      rootId: ROOT_ID,
      name: 'Legacy vault',
      kind: 'folder',
      role: 'editor',
      ownerName: 'Alex',
      storeName: `akashic-records-sync:${INSTALL_ID}`,
      path: '',
      state: 'active',
    });
    expect(await legacySnapshot(legacy)).toStrictEqual(before);
    expect(await registry.roots()).toEqual([migrated]);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.path.startsWith('Akashic Records backups/')).toBe(true);
    expect(writes[0]!.path.endsWith('.json')).toBe(true);
    const saved = JSON.parse(writes[0]!.contents) as Record<string, unknown>;
    expect(saved).not.toHaveProperty('serviceUrl');
    expect(saved).toMatchObject({
      binding: { rootId: ROOT_ID, userId: binding.userId, state: 'active' },
      cursor: 41,
      counts: { nodes: 2, queued: 1, updates: 1, fileStates: 1, transfers: 1 },
    });
    registry.close();
    legacy.close();
  });

  it('migration is idempotent', async () => {
    const idb = new IDBFactory();
    const legacy = await seedLegacy(idb);
    const registry = await openRegistry(INSTALL_ID, idb);
    const { backup } = backupSpy();

    const first = await migrateLegacyBinding(registry, legacy, INSTALL_ID, backup);
    const second = await migrateLegacyBinding(registry, legacy, INSTALL_ID, backup);

    expect(second).toEqual(first);
    expect(await registry.roots()).toEqual([first]);
    expect(backup).toHaveBeenCalledOnce();

    await registry.deleteRoot(ROOT_ID);
    expect(await migrateLegacyBinding(registry, legacy, INSTALL_ID, backup)).toBeNull();
    expect(await registry.roots()).toEqual([]);
    expect(backup).toHaveBeenCalledOnce();
    registry.close();
    legacy.close();
  });

  it('pending legacy binding migrates as setting-up', async () => {
    const idb = new IDBFactory();
    const legacy = await seedLegacy(idb, true);
    const registry = await openRegistry(INSTALL_ID, idb);
    const { backup } = backupSpy();

    const migrated = await migrateLegacyBinding(registry, legacy, INSTALL_ID, backup);

    expect(migrated?.state).toBe('setting-up');
    expect(migrated?.path).toBe('');
    expect(migrated?.storeName).toBe(`akashic-records-sync:${INSTALL_ID}`);
    expect(await legacy.getPendingBinding()).toEqual(binding);
    registry.close();
    legacy.close();
  });

  it('persists roots, local items, modes, the account cursor and flags per vault', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    const root: RootRecord = {
      rootId: ROOT_ID,
      name: 'Projects',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Me',
      storeName: `akashic-records-sync:${INSTALL_ID}:${ROOT_ID}`,
      path: 'Projects',
      state: 'active',
    };

    expect(await registry.accountCursor()).toBe(0);
    expect(await registry.autoAdd()).toBe(true);
    expect(await registry.downloadMode(ROOT_ID, '')).toBeNull();
    await registry.putRoot(root);
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.addLocalItem(ROOT_ID, 'private');
    await registry.setDownloadMode(ROOT_ID, '', 'available-offline');
    await registry.setDownloadMode(ROOT_ID, NOTE_ID, 'notes-downloaded');
    await registry.setAccountCursor(12);
    await registry.setAutoAdd(false);
    registry.close();

    const reopened = await openRegistry(INSTALL_ID, idb);
    expect(await reopened.roots()).toEqual([root]);
    expect(await reopened.localItems(ROOT_ID)).toEqual(['Private']);
    expect(await reopened.downloadMode(ROOT_ID, '')).toBe('available-offline');
    expect(await reopened.downloadMode(ROOT_ID, NOTE_ID)).toBe('notes-downloaded');
    expect(await reopened.accountCursor()).toBe(12);
    expect(await reopened.autoAdd()).toBe(false);

    await reopened.deleteRoot(ROOT_ID);
    expect(await reopened.roots()).toEqual([]);
    expect(await reopened.localItems(ROOT_ID)).toEqual([]);
    expect(await reopened.downloadMode(ROOT_ID, '')).toBeNull();
    reopened.close();
  });
});
