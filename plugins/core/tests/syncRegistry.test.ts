import { IDBFactory } from 'fake-indexeddb';
import { type App, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import { ObsidianVaultAdapter } from '../src/sync/obsidianAdapter';
import { PlacementIndex } from '../src/sync/placements';
import {
  migrateLegacyBinding,
  accountScopeKey,
  openRegistry,
  type CleanupIntent,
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
import { MemoryVault } from './memoryVault';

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

async function putRawRoot(idb: IDBFactory, record: RootRecord): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = idb.open(`akashic-records-vault:${INSTALL_ID}`);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const transaction = database.transaction('roots', 'readwrite');
  transaction.objectStore('roots').put(record);
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  database.close();
}

describe('sync registry', () => {
  const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
  const intent: CleanupIntent = {
    id: NOTE_ID, reason: 'removed', leadRootId: ROOT_ID,
    roots: [{ ...root, role: 'viewer', ownerName: 'Alex', leadRootId: null }],
    count: 2, moves: [{ rootId: FILE_ID, from: 'Projects/Note.md', to: 'Shared with me/Note.md' }],
    cleared: [], noticeClaimed: false,
  };

  it.each(['stop', 'cleanup'] as const)('checks the committed grandparent on publication and resume (%s)', async (reason) => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    const other = await openRegistry(INSTALL_ID, idb, scope);
    const parent = { ...root, rootId: FILE_ID, storeName: 'parent', path: 'Projects/Outer',
      mount: { parentRootId: ROOT_ID, mountNodeId: NOTE_ID } };
    const child = { ...root, rootId: NOTE_ID, storeName: 'child', path: 'Projects/Outer/Inner',
      mount: { parentRootId: FILE_ID, mountNodeId: FILE_ID } };
    await registry.putRoot(root);
    await registry.putRoot(parent);
    await registry.putRoot({ ...child, restorePending: true });
    const since = await registry.stopVersions();
    if (reason === 'stop') await other.setStopped(ROOT_ID, true);
    else await other.putCleanup(intent);
    await expect(registry.putRoot(child, undefined, { since, explicit: true })).rejects.toThrow('awaiting cleanup');
    // A stale standalone record cannot skip a mount that has since committed.
    const standalone: RootRecord = { ...child };
    delete standalone.mount;
    await expect(registry.putRoot(standalone, undefined, { since })).rejects.toThrow('awaiting cleanup');
    await expect(registry.checkActivation(child)).rejects.toThrow('awaiting cleanup');
    expect((await registry.roots()).find((r) => r.rootId === NOTE_ID)?.restorePending).toBe(true);
    expect(await registry.stopped(ROOT_ID)).toBe(reason === 'stop');
    expect(await registry.pendingCleanups()).toEqual(reason === 'stop' ? [] : [intent]);
    other.close(); registry.close();
  });

  it('only consumes the Stop visible when explicit Add began', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    await a.setStopped(ROOT_ID, true);
    const since = await a.stopVersions();
    await b.setStopped(ROOT_ID, true);
    await expect(a.putRoot(root, undefined, { since, explicit: true })).rejects.toThrow('Root stopped');
    expect(await a.stopped(ROOT_ID)).toBe(true);
    expect(await a.roots()).toEqual([]);
    await a.putRoot(root, undefined, { since: await a.stopVersions(), explicit: true });
    expect(await b.stopped(ROOT_ID)).toBe(false);
    await expect(b.putRoot({ ...root, path: 'Stale' }, undefined, { since })).rejects.toThrow('Root stopped');
    expect(await b.roots()).toEqual([root]);
    a.close(); b.close();
  });

  it('keeps a sole legacy boundary until its account imports it, then removes old copies on any open', async () => {
    const idb = new IDBFactory();
    const legacy = await openRegistry(INSTALL_ID, idb);
    await legacy.putRoot(root);
    const store = await openLocalStore(root.storeName, idb);
    await store.setBinding(binding);
    store.close();
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID });
    expect(await other.foreignPlacementPaths()).toEqual([root.path]);
    expect(await legacy.roots()).toEqual([root]);
    const own = await openRegistry(INSTALL_ID, idb, scope);
    expect(await own.roots()).toEqual([root]);
    expect(await legacy.roots()).toEqual([]);
    await own.putRoot({ ...root, path: 'Moved' });
    own.close();
    await putRawRoot(idb, root);
    const reopened = await openRegistry(INSTALL_ID, idb);
    expect(await reopened.roots()).toEqual([]);
    expect(await other.foreignPlacementPaths()).toEqual(['Moved']);
    reopened.close(); other.close(); legacy.close();
  });

  it('binds a top with an old null location from its persisted placement on startup', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    await putRawRoot(idb, { ...root, physicalPath: null });
    const vault = new MemoryVault({ 'Projects/Note.md': 'text' });
    const { bindings } = await registry.vaultPlacements(vault);
    expect([...bindings.values()][0]?.identity?.currentPath()).toBe('Projects');
    expect(await registry.roots()).toEqual([root]);
    registry.close();
  });

  it('reserves old paths across unopened scopes and normalizes the stored root itself', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    const placed = { ...root, role: 'editor' as const, restorePending: true as const };
    await registry.putRoot(placed);
    registry.close();
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open(`akashic-records-vault:${INSTALL_ID}:${accountScopeKey(scope)}`);
      request.onsuccess = () => resolve(request.result);
    });
    const tx = raw.transaction('roots', 'readwrite');
    tx.objectStore('roots').put({ ...placed, rescueFolder: 'Former', rescueUnknown: 123 });
    await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); });
    // A scope can move an imported root while its unscoped record still has the old path.
    await putRawRoot(idb, { ...placed, path: 'Before' });
    const store = await openLocalStore(root.storeName, idb);
    const legacy = { ...binding, rescueFolder: 'Unsynced changes', rescueFolderNonce: 'a'.repeat(32),
      rescueFolderMove: { from: 'Unsynced changes', to: 'Moved' },
      rescueRenames: [{ path: 'Renamed/Private.md', original: 'Unsynced changes/Private.md' }] };
    await store.setBinding(legacy);
    const pending = { ...legacy, rescueFolder: 'Pending' };
    await store.setPendingBinding(pending);
    store.close();

    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: '6'.repeat(32) });
    expect(await other.localPaths()).toEqual(expect.arrayContaining(['Projects/Former', 'Projects/Unsynced changes',
      'Projects/Moved', 'Projects/Renamed/Private.md', 'Projects/Pending']));
    other.close();
    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    expect(await reopened.roots()).toEqual([placed]);
    const read = raw.transaction('roots');
    const saved = read.objectStore('roots').get(ROOT_ID);
    await new Promise<void>((resolve) => { read.oncomplete = () => resolve(); });
    expect(saved.result).toEqual(placed);
    expect(raw.version).toBe(1);
    raw.close();
    reopened.close();
  });

  it('retries an interrupted migration between local-only reservations without losing either path', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    const store = await seedLegacy(idb);
    const old = { ...binding, rescueFolder: 'Unsynced changes', rescueFolderNonce: 'a'.repeat(32),
      rescueRenames: [{ path: 'Private.md', original: 'Unsynced changes/Private.md' }] };
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open(`akashic-records-sync:${INSTALL_ID}`);
      request.onsuccess = () => resolve(request.result);
    });
    const tx = raw.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: 'binding', value: old });
    await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); });
    const reserve = registry.reserveLocalPath.bind(registry);
    vi.spyOn(registry, 'reserveLocalPath').mockImplementationOnce(reserve)
      .mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(migrateLegacyBinding(registry, store, INSTALL_ID, async () => undefined))
      .rejects.toThrow('storage unavailable');
    expect(await registry.localPaths()).toHaveLength(1);
    const read = raw.transaction('meta');
    const original = read.objectStore('meta').get('binding');
    await new Promise<void>((resolve) => { read.oncomplete = () => resolve(); });
    expect(original.result).toEqual({ key: 'binding', value: old });
    raw.close();
    store.close();
    registry.close();

    const again = await openRegistry(INSTALL_ID, idb);
    const reopened = await openLocalStore(`akashic-records-sync:${INSTALL_ID}`, idb);
    await migrateLegacyBinding(again, reopened, INSTALL_ID, async () => undefined);
    expect((await again.localPaths()).sort()).toEqual(['Private.md', 'Unsynced changes']);
    expect(await reopened.getBinding()).toEqual(binding);
    reopened.close();
    again.close();
  });

  it('protects folded and ambiguous legacy destinations across placement and directory renames', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    await registry.putRoot(root);
    registry.close();
    const store = await openLocalStore(root.storeName, idb);
    const old = { ...binding, rescueFolder: 'Local', rescueRenames: [
      { path: 'Straße/Private.md' }, { path: 'Mixed/Private.md' }, { path: 'Unused/Private.md' },
    ] };
    await store.setBinding(old);
    store.close();
    const vault = new MemoryVault({
      'PROJECTS/LOCAL/a.md': 'first', 'PROJECTS/local/b.md': 'second',
      'PROJECTS/MIXED/a.md': 'other', 'PROJECTS/mixed/PRIVATE.md': 'private',
      'PROJECTS/Unused/other.md': 'public',
    }, '.obsidian', { 'PROJECTS/STRASSE/PRIVATE.MD': 'hidden' });
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID }, vault);
    const index = new PlacementIndex([root], new Map(), vault.configDir, await other.localPaths());
    for (const path of ['PROJECTS/LOCAL/a.md', 'PROJECTS/local/b.md', 'PROJECTS/mixed/PRIVATE.md',
      'PROJECTS/STRASSE/PRIVATE.MD']) expect(index.resolve(path)).toBeNull();
    expect(index.resolve('PROJECTS/Unused/Private.md')?.rootId).toBe(ROOT_ID);
    expect(index.resolve('PROJECTS/MIXED/a.md')?.rootId).toBe(ROOT_ID);
    other.close();
  });

  it('rejects vault-top trash destinations before any migration adapter probe', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    const store = await openLocalStore(`akashic-records-sync:${INSTALL_ID}`, idb);
    const old = { ...binding, rescueFolder: '.TRASH', rescueRenames: [{ path: '.trash/Private.md' }] };
    await store.setBinding(old);
    const vault = { configDir: '.obsidian', pathExists: vi.fn(async () => false),
      listPath: vi.fn(async () => ({ files: [], folders: [] })) };
    await migrateLegacyBinding(registry, store, INSTALL_ID, async () => undefined, vault);
    expect(vault.pathExists).not.toHaveBeenCalled();
    expect(vault.listPath).not.toHaveBeenCalled();
    expect(await registry.localPaths()).toEqual([]);
    expect(await store.getBinding()).toEqual(binding);
    store.close();
    registry.close();
  });

  it('file bindings reserve only occupied vault-top locations, leaving unused choices available', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    await registry.putRoot({ ...root, kind: 'file', path: 'Projects/Note.md' });
    registry.close();
    const store = await openLocalStore(root.storeName, idb);
    const old = { ...binding, rescueFolder: 'Unsynced changes', rescueFolderMove: { from: 'Unsynced changes', to: 'Moved' } };
    await store.setBinding(old);
    store.close();
    const vault = new MemoryVault({ 'Moved/Private.md': 'private' });
    const again = await openRegistry(INSTALL_ID, idb, undefined, vault);
    expect(await again.localPaths()).toEqual(['Moved']);
    again.close();
  });

  it('cleanup survives root deletion, store deletion and registry reopen', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    await registry.putRoot(intent.roots[0]!);
    const store = await openLocalStore(root.storeName, idb);
    await store.setBinding(binding);
    store.close();
    await registry.putCleanup(intent);
    await registry.deleteRoot(ROOT_ID, { placementGone: true });
    await new Promise<void>((resolve, reject) => {
      const request = idb.deleteDatabase(root.storeName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
    registry.close();
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID });
    expect(await other.pendingCleanups()).toEqual([]);
    other.close();
    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    expect(await reopened.roots()).toEqual([]);
    expect(await reopened.pendingCleanups()).toEqual([intent]);
    expect(await reopened.localPaths()).not.toContain(root.path);
    expect((await idb.databases()).filter(({ name }) => name?.startsWith('akashic-records-vault:'))
      .every(({ version }) => version === 1)).toBe(true);
    reopened.close();
  });

  it('a notice claim commits once across competing recoveries', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    await a.putCleanup(intent);
    await expect(a.completeCleanup(intent.id)).rejects.toThrow('notice');
    const claims = await Promise.all([a.claimCleanupNotice(intent.id), b.claimCleanupNotice(intent.id)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    await b.putCleanup({ ...intent, cleared: [ROOT_ID] }); // stale recovery cannot undo the claim
    a.close(); b.close();
    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    expect(await reopened.pendingCleanups()).toEqual([{ ...intent, cleared: [ROOT_ID], noticeClaimed: true }]);
    expect(await reopened.claimCleanupNotice(intent.id)).toBe(false);
    await reopened.completeCleanup(intent.id);
    expect(await reopened.pendingCleanups()).toEqual([]);
    expect(await reopened.claimCleanupNotice(intent.id)).toBe(false);
    reopened.close();
  });

  it('stale progress cannot resurrect a completed cleanup, even after reopen', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    await a.putCleanup(intent);
    const [stale] = await b.pendingCleanups();
    expect(await a.claimCleanupNotice(intent.id)).toBe(true);
    await a.completeCleanup(intent.id);
    await b.putCleanup({ ...stale!, cleared: [ROOT_ID] });
    expect(await b.pendingCleanups()).toEqual([]);
    expect(await b.claimCleanupNotice(intent.id)).toBe(false);
    a.close(); b.close();

    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    await reopened.putCleanup(stale!);
    expect(await reopened.pendingCleanups()).toEqual([]);
    expect(await reopened.claimCleanupNotice(intent.id)).toBe(false);
    await reopened.putCleanup({ ...intent, id: FILE_ID });
    expect(await reopened.claimCleanupNotice(FILE_ID)).toBe(true);
    reopened.close();
  });

  it('a cancelled pre-delete seal stays cancelled across stale progress and cannot release a later claim', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    await a.putCleanup(intent);
    const sealed = { ...intent, sealed: [ROOT_ID] };
    const cancel = await a.putCleanup(sealed, undefined, ROOT_ID);
    const [stale] = await b.pendingCleanups();
    expect(cancel).toBeTypeOf('function');
    if (!cancel) throw new Error('Missing seal cancellation');
    await cancel();
    await b.putCleanup(stale!);
    expect((await b.pendingCleanups())[0]?.sealed ?? []).toEqual([]);
    await b.putCleanup(sealed, undefined, ROOT_ID);
    await cancel();
    expect((await a.pendingCleanups())[0]?.sealed).toEqual([ROOT_ID]);
    a.close(); b.close();
  });

  it('progress preserves the original cleanup snapshot, notice decision and durable checkpoints', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    const folderCtimes = { [ROOT_ID]: 123 };
    await a.putCleanup({ ...intent, moves: [], folderCtimes, trackedCount: 1 });
    const [stale] = await b.pendingCleanups();
    const sealed = { ...intent, sealed: [ROOT_ID], folderCtimes, trackedCount: 1 };
    await a.putCleanup(sealed, undefined, ROOT_ID);
    await expect(b.putCleanup(sealed, undefined, ROOT_ID)).rejects.toThrow('already attempted');
    await b.putCleanup({ ...stale!, reason: 'stop', count: 0, trackedCount: 0, leadRootId: FILE_ID, noticeClaimed: true,
      folderCtimes: { [ROOT_ID]: 456 },
      roots: [{ ...root, path: 'Elsewhere', name: 'Changed', storeName: 'other-store' }], cleared: [ROOT_ID] });
    expect(await a.pendingCleanups()).toEqual([{ ...sealed, cleared: [ROOT_ID] }]);
    await a.putCleanup(intent);
    expect(await b.pendingCleanups()).toEqual([{ ...sealed, cleared: [ROOT_ID] }]);
    await expect(b.completeCleanup(intent.id)).rejects.toThrow('notice');
    a.close(); b.close();
  });

  it('reserves nested moves deepest first at original sources and rejects rebased sources', async () => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    const outer = { rootId: FILE_ID, from: 'Projects/Keep', to: 'Shared with me/Keep' };
    const inner = { rootId: NOTE_ID, from: `${outer.from}/Lost/Inner`, to: 'Shared with me/Inner' };
    const roots = [...intent.roots, { ...root, rootId: INSTALL_ID.repeat(2), path: 'Projects/Keep/Lost' }];
    const stale = { ...intent, roots, moves: [inner] };
    try {
      await expect(registry.putCleanup({ ...stale, moves: [outer, { ...inner, from: `${outer.to}/Lost/Inner` }] }))
        .rejects.toThrow();
      await expect(registry.putCleanup({ ...stale, moves: [outer, inner] })).rejects.toThrow();
      await expect(registry.putCleanup({ ...stale, moves: [{ ...inner, from: `${outer.from}/Private` }, outer] }))
        .rejects.toThrow();
      await registry.putCleanup(stale);
      await registry.putCleanup({ ...stale, moves: [inner, outer] });
      await registry.putCleanup(stale);
      expect((await registry.pendingCleanups())[0]!.moves).toEqual([inner, outer]);
    } finally { registry.close(); }
  });

  it('reads pre-upgrade rename phases as reservations only', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(`akashic-records-vault:${INSTALL_ID}`);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const move = intent.moves[0]!;
      const old = { ...intent, moves: [{ ...move, phase: 'renamed' }] };
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key: 'cleanups', value: [old] });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      expect(await registry.pendingCleanups()).toEqual([intent]);
      await expect(registry.rebasePaths(move.from, move.to)).rejects.toThrow('survivor rename');
      await registry.putCleanup({ ...intent, cleared: [ROOT_ID] });
      expect(await registry.pendingCleanups()).toEqual([{ ...intent, cleared: [ROOT_ID] }]);
    } finally { db.close(); registry.close(); }
  });

  it('a reservation cannot publish a rename across connections, stale writes or reopen', async () => {
    const idb = new IDBFactory();
    const a = await openRegistry(INSTALL_ID, idb, scope);
    const b = await openRegistry(INSTALL_ID, idb, scope);
    const move = intent.moves[0]!;
    const survivor = { ...root, rootId: move.rootId, path: move.from };
    const updated = { ...survivor, path: move.to };
    try {
      await a.putRoot(survivor);
      await a.putCleanup(intent);
      const [stale] = await b.pendingCleanups();
      await b.putCleanup({ ...stale!, cleared: [ROOT_ID] });
      await expect(b.rebasePaths(move.from, move.to, updated)).rejects.toThrow('survivor rename');
      expect(await a.roots()).toEqual([survivor]);
      expect((await a.pendingCleanups())[0]).toMatchObject({ moves: [move], cleared: [ROOT_ID] });
    } finally { a.close(); b.close(); }
    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    try {
      await expect(reopened.rebasePaths(move.from, move.to)).rejects.toThrow('survivor rename');
      expect(await reopened.roots()).toEqual([survivor]);
    } finally { reopened.close(); }
  });

  it('rejects conflicting survivor checkpoints against the original moves and placements', async () => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    await registry.putCleanup(intent);
    const move = intent.moves[0]!;
    await expect(registry.putCleanup({ ...intent, moves: [{ ...move, to: 'Other.md' }] })).rejects.toThrow();
    await expect(registry.putCleanup({ ...intent, roots: [{ ...root, path: 'Elsewhere' }],
      moves: [{ rootId: binding.userId, from: 'Elsewhere/New.md', to: 'New.md' }] })).rejects.toThrow();
    expect(await registry.pendingCleanups()).toEqual([intent]);
    registry.close();
  });

  it.each(['stop', 'remote-delete', 'owner-trash'] as const)('completes silent %s cleanup without a notice', async (reason) => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    await registry.putCleanup({ ...intent, reason, cleared: [ROOT_ID] });
    await registry.completeCleanup(intent.id);
    expect(await registry.pendingCleanups()).toEqual([]);
    registry.close();
  });

  it('rejects malformed journal entries, paths and inconsistent survivor moves', async () => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    const move = intent.moves[0]!;
    for (const invalid of [
      { id: 'bad' }, { reason: 'trash' }, { leadRootId: '' }, { count: -1 }, { count: 0.1 },
      { trackedCount: -1 }, { trackedCount: 0.5 }, { trackedCount: intent.count + 1 },
      { roots: [] }, { roots: [root, root] }, { roots: [{ ...root, path: 'a/../b' }] },
      { roots: [{ ...root, leadRootId: 'bad' }] }, { cleared: [FILE_ID] }, { noticeClaimed: 0 },
      { sealed: [FILE_ID] }, { retained: [ROOT_ID] }, { retained: [FILE_ID], cleared: [ROOT_ID] },
      { folderCtimes: { [FILE_ID]: 1 } }, { folderCtimes: { [ROOT_ID]: 0 } }, { folderCtimes: { [ROOT_ID]: Infinity } },
      { roots: [root, { ...root, rootId: FILE_ID, path: move.from }], cleared: [FILE_ID] },
      { roots: [root, { ...root, rootId: FILE_ID, path: 'Projects/Other' }], retained: [FILE_ID], cleared: [FILE_ID] },
      ...['unknown', 'renamed', 'renaming', 'checking', 'contradicted', 'restore'].map((phase) => ({ moves: [{ ...move, phase }] })),
      ...[{ from: '' }, { from: 'Elsewhere' }, { to: '/bad' }, { to: move.from }, { to: 'Projects/Other' },
        { rootId: ROOT_ID }, { rootId: 'bad' }].map((patch) => ({ moves: [{ ...move, ...patch }] })),
      { moves: [move, move] }, { moves: [move, { ...move, rootId: NOTE_ID, to: 'Elsewhere.md' }] },
      { moves: [move, { ...move, rootId: NOTE_ID, from: 'Projects/Other.md' }] },
      { moves: [{ ...move, to: '.trash/Note.md' }] },
    ]) await expect(registry.putCleanup({ ...intent, ...invalid } as CleanupIntent)).rejects.toThrow();
    await expect(registry.putRoot({ ...root, leadRootId: 'bad' })).rejects.toThrow();
    await expect(registry.claimCleanupNotice('')).rejects.toThrow();
    await expect(registry.completeCleanup('bad')).rejects.toThrow();
    await expect(registry.setCreatedFolder('', true)).rejects.toThrow();
    await expect(registry.setCreatedFolder('a//b', true)).rejects.toThrow();
    expect(await registry.pendingCleanups()).toEqual([]);
    registry.close();
  });

  it.each([false, true])('only verified removal drops a placement reservation (scoped=%s)', async (scoped) => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scoped ? scope : undefined);
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID });
    await registry.putRoot(root);
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.beginInclude(ROOT_ID, 'Private');
    await registry.deleteRoot(ROOT_ID, { placementGone: true });
    expect(await other.localPaths()).toEqual(['Projects/Private']);
    expect(await other.includePaths()).toEqual(['Projects/Private']);
    await registry.putRoot(root);
    await registry.deleteRoot(ROOT_ID);
    expect(await other.localPaths()).toContain(root.path);
    await registry.putRoot(root);
    await registry.deleteRoot(ROOT_ID, { placementGone: true });
    expect(await other.localPaths()).toContain(root.path);
    registry.close(); other.close();
  });

  it.each([false, true])('serializes vault-wide folder ownership with boundary moves (scoped=%s)', async (scoped) => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scoped ? scope : undefined);
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID });
    await Promise.all([
      registry.setCreatedFolder('Old/Group', true),
      registry.setCreatedFolder('Old/Group', true),
      registry.setCreatedFolder('Older', true),
      registry.rebasePaths('Old', 'New'),
    ]);
    expect(await other.createdFolders()).toEqual(['New/Group', 'Older']);
    await other.setCreatedFolder('New/Group', false);
    expect(await registry.createdFolders()).toEqual(['Older']);
    registry.close(); other.close();
  });

  it.each([false, true])('rejects a rebase into .trash before publishing any boundaries (scoped=%s)', async (scoped) => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb, scoped ? scope : undefined);
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: FILE_ID });
    const original = { ...root, path: 'Old/Group' };
    await registry.putRoot(original);
    await registry.setCreatedFolder(original.path, true);
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.beginInclude(ROOT_ID, 'Private');
    await registry.deferVaultChanges([{ type: 'create', kind: 'file', path: 'Old/Group/Note.md' }]);
    const pending = await registry.deferredVaultChanges();

    for (const to of ['.trash', '.TrAsH/Subfolder']) {
      await expect(registry.rebasePaths('Old', to)).rejects.toThrow('Invalid placement path');
      expect(await registry.roots()).toEqual([original]);
      expect(await registry.deferredVaultChanges()).toEqual(pending);
      expect(await other.localPaths()).toEqual(['Old/Group/Private']);
      expect(await other.includePaths()).toEqual(['Old/Group/Private']);
      expect(await other.createdFolders()).toEqual([original.path]);
    }
    await other.setCreatedFolder('Unrelated', true);
    await registry.rebasePaths('Old', 'New');
    expect(await other.createdFolders()).toEqual(['New/Group', 'Unrelated']);
    expect(await other.localPaths()).toEqual(['New/Group/Private']);
    expect(await other.includePaths()).toEqual(['New/Group/Private']);
    expect((await registry.roots())[0]?.path).toBe('New/Group');
    expect((await registry.deferredVaultChanges())[0]?.change.path).toBe('New/Group/Note.md');
    registry.close(); other.close();
  });

  it('checks Obsidian folder identity during a claim and creation time across adapter restart', async () => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    const vault = new Vault();
    const adapter = new ObsidianVaultAdapter({ vault } as App);
    registry.folderCreatedAt = adapter.folderCreatedAt.bind(adapter);
    let ctime = 100;
    Object.assign(vault.adapter, { stat: async () => ({ type: 'folder', ctime }) });
    await adapter.createFolderExclusive('Original');
    await adapter.createFolderExclusive('Raced');
    await vault.delete(vault.getAbstractFileByPath('Raced')!);
    await vault.createFolder('Raced');
    await registry.setCreatedFolder('Original', true);
    await registry.setCreatedFolder('Raced', true);
    expect(await registry.createdFolders()).toEqual(['Original']);
    const next = new ObsidianVaultAdapter({ vault } as App);
    registry.folderCreatedAt = next.folderCreatedAt.bind(next);
    expect(await registry.createdFolders()).toEqual(['Original']);
    ctime++;
    expect(await registry.createdFolders()).toEqual([]);
    registry.close();
  });

  it('persists a pending root restore across registry reopen and validates its marker', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    await registry.putRoot({ ...root, restorePending: true });
    registry.close();
    const reopened = await openRegistry(INSTALL_ID, idb);
    expect(await reopened.roots()).toEqual([{ ...root, restorePending: true }]);
    await expect(reopened.putRoot({ ...root, restorePending: false } as unknown as RootRecord)).rejects.toThrow('Invalid root registry record');
    await reopened.putRoot(root);
    expect(await reopened.roots()).toEqual([root]);
    reopened.close();
  });

  it.each([false, true])('include retains its vault reservation until completion (scoped=%s)', async (scoped) => {
    const idb = new IDBFactory();
    const scope = scoped ? { serviceUrl: binding.serviceUrl, userId: binding.userId } : undefined;
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    await registry.putRoot(root);
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.completeLocalItem(ROOT_ID, 'Private');
    await registry.reserveLocalPath('Projects/Private/Nested');
    await registry.reserveLocalPath('Projects/PrivateOther');

    const includeId = await registry.beginInclude(ROOT_ID, 'private');

    expect(await registry.localItems(ROOT_ID)).toEqual([]);
    expect(await registry.localPaths()).toEqual(['Projects/Private', 'Projects/Private/Nested', 'Projects/PrivateOther']);
    expect(await registry.includePaths()).toEqual(['Projects/Private']);
    expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT_ID, rel: 'Private', including: true, includeId: expect.any(String) }]);
    // A stale Make-local retry cannot turn an include back into a delete or re-reserve it.
    await registry.prepareLocalItem(ROOT_ID, 'Private');
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.completeLocalItem(ROOT_ID, 'Private');
    expect(await registry.localItems(ROOT_ID)).toEqual([]);
    expect(await registry.localPaths()).toContain('Projects/Private');
    expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT_ID, rel: 'Private', including: true, includeId: expect.any(String) }]);
    registry.close();

    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    expect(await reopened.pendingLocalItems()).toEqual([{ rootId: ROOT_ID, rel: 'Private', including: true, includeId: expect.any(String) }]);
    expect(await reopened.beginInclude(ROOT_ID, 'Private')).toBe(includeId);
    await reopened.completeInclude(ROOT_ID, 'Private');
    expect(await reopened.localPaths()).toEqual(['Projects/Private/Nested', 'Projects/PrivateOther']);
    expect(await reopened.includePaths()).toEqual([]);
    expect(await reopened.pendingLocalItems()).toEqual([]);
    expect(await reopened.localItems(ROOT_ID)).toEqual([]);
    reopened.close();
  });

  it('a cross-database include keeps its intent if completion cannot release the reservation', async () => {
    const idb = new IDBFactory();
    const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
    const registry = await openRegistry(INSTALL_ID, idb, scope);
    await registry.putRoot(root);
    await registry.addLocalItem(ROOT_ID, 'Private');
    await registry.completeLocalItem(ROOT_ID, 'Private');
    vi.spyOn(registry, 'releaseLocalPath').mockRejectedValueOnce(new Error('interrupted'));
    await registry.beginInclude(ROOT_ID, 'Private');
    await expect(registry.completeInclude(ROOT_ID, 'Private')).rejects.toThrow('interrupted');
    expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT_ID, rel: 'Private', including: true, includeId: expect.any(String) }]);
    expect(await registry.localPaths()).toContain('Projects/Private');
    registry.close();

    const reopened = await openRegistry(INSTALL_ID, idb, scope);
    await reopened.beginInclude(ROOT_ID, 'Private');
    expect(await reopened.localPaths()).toContain('Projects/Private');
    await reopened.completeInclude(ROOT_ID, 'Private');
    expect(await reopened.localPaths()).toEqual([]);
    expect(await reopened.pendingLocalItems()).toEqual([]);
    reopened.close();
  });

  it('releaseLocalPath releases only the exact case-folded reservation', async () => {
    const registry = await openRegistry(INSTALL_ID, new IDBFactory());
    for (const path of ['Projects', 'Projects/Private', 'Projects/Private/Nested', 'Projects/PrivateOther']) {
      await registry.reserveLocalPath(path);
    }
    await registry.releaseLocalPath('projects/PRIVATE');
    expect(await registry.localPaths()).toEqual(['Projects', 'Projects/Private/Nested', 'Projects/PrivateOther']);
    registry.close();
  });

  it('P2c F17r publishes reservations to already-open scopes before deleting or moving boundaries', async () => {
    const idb = new IDBFactory();
    const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
    const first = await openRegistry(INSTALL_ID, idb, scope);
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: '6'.repeat(32) });
    await first.putRoot(root);
    await first.addLocalItem(ROOT_ID, 'Private');
    expect(await other.localPaths()).toContain('Projects/Private');
    await first.rebasePaths('Projects', 'Archive');
    expect(await first.roots()).toEqual([expect.objectContaining({ path: 'Archive' })]);
    expect(await other.localPaths()).toEqual(['Archive/Private']);
    await first.deleteRoot(ROOT_ID);
    expect(await other.localPaths()).toContain('Archive');
    first.close(); other.close();
  });

  it('P2c F17r migrates reservations and Make-local exclusions from unopened scopes once', async () => {
    const idb = new IDBFactory();
    const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
    // Seed the P2b schema directly; do not use the new reservation writer.
    const old = await openRegistry(INSTALL_ID, idb, scope);
    await old.putRoot(root);
    old.close();
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open(`akashic-records-vault:${INSTALL_ID}:${accountScopeKey(scope)}`);
      request.onsuccess = () => resolve(request.result);
    });
    const tx = raw.transaction(['meta', 'localItems'], 'readwrite');
    tx.objectStore('meta').put({ key: 'localPaths', value: ['Projects/Rescue'] });
    tx.objectStore('localItems').put({ key: `${ROOT_ID}:private`, rootId: ROOT_ID, rel: 'Private', pendingDelete: true });
    await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); });
    raw.close();
    const other = await openRegistry(INSTALL_ID, idb, { ...scope, userId: '6'.repeat(32) });
    expect(await other.localPaths()).toEqual(expect.arrayContaining(['Projects/Rescue', 'Projects/Private']));
    expect(await other.roots()).toEqual([]);
    expect(await other.pendingLocalItems()).toEqual([]);
    await other.rebasePaths('Projects', 'Archive');
    other.close();
    const again = await openRegistry(INSTALL_ID, idb, scope);
    expect(await again.localPaths()).toEqual(expect.arrayContaining(['Archive/Rescue', 'Archive/Private']));
    expect(await again.localPaths()).not.toContain('Projects/Rescue');
    expect(await again.pendingLocalItems()).toEqual([{ rootId: ROOT_ID, rel: 'Private' }]);
    again.close();
  });

  it('P2a F8 every root deletion reserves its retained path before removing the boundary', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    await registry.putRoot({ ...root, path: 'Team/Private' });
    await registry.deleteRoot(ROOT_ID);
    registry.close();
    const reopened = await openRegistry(INSTALL_ID, idb);
    expect(await reopened.roots()).toEqual([]);
    expect(await reopened.localPaths()).toEqual(['Team/Private']);
    reopened.close();
  });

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
    expect(Object.keys(saved).sort()).toEqual(['binding', 'counts', 'cursor', 'version']);
    expect(Object.keys(saved.binding as Record<string, unknown>).sort()).toEqual([
      'boundAt',
      'name',
      'ownerName',
      'role',
      'rootId',
      'state',
      'userId',
    ]);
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

  it('rejects malformed root and non-empty folder-node ids at the persistence boundary', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    const malformedRootId = 'A'.repeat(32);
    const malformedFolderNodeId = 'f'.repeat(31);

    await expect(registry.putRoot({ ...root, rootId: malformedRootId })).rejects.toThrow();
    await expect(registry.deleteRoot(malformedRootId)).rejects.toThrow();
    await expect(registry.localItems(malformedRootId)).rejects.toThrow();
    await expect(registry.addLocalItem(malformedRootId, 'Private')).rejects.toThrow();
    await expect(registry.downloadMode(malformedRootId, '')).rejects.toThrow();
    await expect(registry.setDownloadMode(malformedRootId, '', 'available-offline')).rejects.toThrow();
    await expect(registry.downloadMode(ROOT_ID, malformedFolderNodeId)).rejects.toThrow();
    await expect(
      registry.setDownloadMode(ROOT_ID, malformedFolderNodeId, 'notes-downloaded'),
    ).rejects.toThrow();
    await expect(registry.downloadMode(ROOT_ID, '')).resolves.toBeNull();
    registry.close();
  });

  it('refuses a stored root record with a malformed id', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry(INSTALL_ID, idb);
    await putRawRoot(idb, { ...root, rootId: 'not-a-root-id' });

    await expect(registry.roots()).rejects.toThrow('Invalid root registry records');
    registry.close();
  });
});


it('P2b F13 isolates roots cursor preferences and deferred work by service and account', async () => {
  const idb = new IDBFactory();
  const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
  const first = await openRegistry(INSTALL_ID, idb, scope);
  await first.putRoot(root);
  await first.setAccountCursor(100);
  await first.setAutoAdd(false);
  await first.setStopped(ROOT_ID, true);
  await first.deferVaultChanges([{ type: 'create', path: 'Projects/New.md', kind: 'file' }]);
  first.close();
  for (const other of [{ ...scope, userId: '6'.repeat(32) }, { ...scope, serviceUrl: 'https://elsewhere.test' }]) {
    const registry = await openRegistry(INSTALL_ID, idb, other);
    expect(await registry.roots()).toEqual([]);
    expect(await registry.accountCursor()).toBe(0);
    expect(await registry.autoAdd()).toBe(true);
    expect(await registry.deferredVaultChanges()).toEqual([]);
    expect(await registry.stopped(ROOT_ID)).toBe(false);
    registry.close();
  }
  const restored = await openRegistry(INSTALL_ID, idb, { ...scope, serviceUrl: `${scope.serviceUrl}/` });
  expect(await restored.roots()).toEqual([root]);
  expect(await restored.accountCursor()).toBe(100);
  expect(await restored.autoAdd()).toBe(false);
  expect(await restored.stopped(ROOT_ID)).toBe(true);
  expect(await restored.deferredVaultChanges()).toHaveLength(1);
  restored.close();
});


it('P2b F13 imports only legacy bindings with proven scope and does not resurrect retired roots', async () => {
  const idb = new IDBFactory();
  const legacy = await seedLegacy(idb);
  const old = await openRegistry(INSTALL_ID, idb);
  await migrateLegacyBinding(old, legacy, INSTALL_ID, async () => undefined);
  await old.setAccountCursor(100);
  await old.setAutoAdd(false);
  old.close(); legacy.close();
  const wrong = await openRegistry(INSTALL_ID, idb, { serviceUrl: binding.serviceUrl, userId: '6'.repeat(32) });
  expect(await wrong.roots()).toEqual([]);
  wrong.close();
  const scope = { serviceUrl: binding.serviceUrl, userId: binding.userId };
  const own = await openRegistry(INSTALL_ID, idb, scope);
  expect(await own.roots()).toHaveLength(1);
  // The legacy cursor/preference carry no ownership proof; rescan instead of guessing.
  expect(await own.accountCursor()).toBe(0);
  expect(await own.autoAdd()).toBe(true);
  await own.setStopped(ROOT_ID, true);
  await own.deleteRoot(ROOT_ID);
  own.close();
  const again = await openRegistry(INSTALL_ID, idb, scope);
  expect(await again.roots()).toEqual([]);
  expect(await again.foreignPlacementPaths()).toEqual([]);
  expect(await again.stopped(ROOT_ID)).toBe(true);
  again.close();
});

it('P2b F11r preserves repeated arrivals separated by a rename', async () => {
  const registry = await openRegistry(INSTALL_ID, new IDBFactory());
  const first = { type: 'create' as const, path: 'New.md', kind: 'file' as const };
  const rename = { type: 'rename' as const, oldPath: 'New.md', path: 'Fresh.md', kind: 'file' as const };
  await registry.deferVaultChanges([first, rename, first]);
  expect((await registry.deferredVaultChanges()).map(({ change }) => change)).toEqual([first, rename, first]);
  registry.close();
});

it('placement rebases every deferred path in the same durable transaction', async () => {
  const idb = new IDBFactory();
  const registry = await openRegistry(INSTALL_ID, idb);
  const root: RootRecord = { rootId: ROOT_ID, name: 'Shared', kind: 'folder', role: 'editor', ownerName: '',
    storeName: 'nested', path: 'A/Shared', state: 'active' };
  await registry.putRoot(root);
  await registry.deferVaultChanges([
    { type: 'rename', kind: 'file', oldPath: 'a/shared/Old.md', path: 'A/Shared/New.md' },
    { type: 'rename', kind: 'file', oldPath: 'A/Shared/New.md', path: 'Outside/New.md' },
    { type: 'create', kind: 'file', path: 'A/Shared/Deep/New.md' },
    { type: 'modify', kind: 'file', path: 'A/Sharedness/Unrelated.md' },
    { type: 'delete', kind: 'file', path: 'A/Shared/Deleted.md' },
  ], true);
  const ids = (await registry.deferredVaultChanges()).map(({ id }) => id);
  await registry.rebasePaths(root.path, 'New', { ...root, path: 'New', restorePending: true });
  registry.close();
  const reopened = await openRegistry(INSTALL_ID, idb);
  expect(await reopened.roots()).toEqual([{ ...root, path: 'New', restorePending: true }]);
  expect((await reopened.deferredVaultChanges()).map(({ id }) => id)).toEqual(ids);
  expect((await reopened.deferredVaultChanges()).map(({ change }) => change)).toEqual([
    { type: 'rename', kind: 'file', oldPath: 'New/Old.md', path: 'New/New.md' },
    { type: 'rename', kind: 'file', oldPath: 'New/New.md', path: 'Outside/New.md' },
    { type: 'create', kind: 'file', path: 'New/Deep/New.md' },
    { type: 'modify', kind: 'file', path: 'A/Sharedness/Unrelated.md' },
    { type: 'delete', kind: 'file', path: 'New/Deleted.md' },
  ]);
  reopened.close();
});
