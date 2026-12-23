import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { Notice } from './stubs/obsidian';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import { describe, expect, it, vi } from 'vitest';

import { containedRoots, prunePlacementParents, sweepPlacement, type SweepInput } from '../src/sync/accessCleanup';
import { ByteBudget } from '../src/sync/byteBudget';
import { PluginDeleteReceipts } from '../src/sync/changeRouter';
import { sha256Bytes } from '../src/sync/hash';
import { openRegistry, type RootRecord } from '../src/sync/registry';
import { openLocalStore, type LocalNode } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const lost: RootRecord = { rootId: '1'.repeat(32), name: 'Secret', ownerName: 'Owner', role: 'editor',
  kind: 'folder', path: 'A', storeName: 'lost-store', state: 'leaving' };
const note: LocalNode = { id: '2'.repeat(32), path: 'Note.md', name: 'Note.md', parentId: null,
  kind: 'note', revision: 1, syncedSha256: null, mtime: 1, size: 4 };

function input(vault: MemoryVault, record = lost): SweepInput {
  return { adapter: vault, record, current: async () => ({ ...record }), tracked: [note],
    partial: { located: () => true, unlocated: () => false, removeFiles: vi.fn() },
    createdFolders: async () => [], byteBudget: new ByteBudget(),
    protectedPaths: [], receipts: new PluginDeleteReceipts(), hostError: vi.fn() };
}

describe('access cleanup', () => {
  it('contains whole folded segments, including inactive placements', () => {
    const setup: RootRecord = { ...lost, rootId: '2'.repeat(32), path: 'a/Keep', state: 'setting-up' };
    const nested = { ...setup, rootId: '3'.repeat(32), path: 'A/Keep/Inner', adoptionNeeded: true as const };
    const records = [lost, setup, nested, { ...setup, rootId: '4'.repeat(32), path: 'AB' }];
    expect(containedRoots(lost, records)).toEqual([setup, nested]);
    expect(containedRoots({ ...lost, kind: 'file' }, records)).toEqual([]);
  });

  it('permanent sweep includes the omitted placement top and every physical occupant', async () => {
    const vault = new MemoryVault({ 'A/Note.md': 'note', 'A/Extra.bin': 'bytes', 'A/Keep/Own.md': 'extra',
      'AB/Other.md': 'other', '.trash/sentinel': 'untouched' }, '.obsidian',
    { 'A/.hidden': 'dot', 'A/unindexed/sub/file?.bin': 'raw' });
    const sweep = input(vault);
    expect(await sweepPlacement(sweep)).toEqual({ gone: true, protectedPaths: [] });
    const calls = vault.calls.slice();
    expect(await vault.pathExists('A')).toBe(false);
    expect(await vault.readText('AB/Other.md')).toBe('other');
    expect(calls.filter((c) => c.method === 'trash')).toEqual([]);
    expect(calls.some((c) => 'path' in c && c.path.startsWith('.trash'))).toBe(false);
    expect(await vault.readText('.trash/sentinel')).toBe('untouched');
    expect(sweep.hostError).not.toHaveBeenCalled();
    expect(await sweepPlacement(sweep)).toMatchObject({ gone: true });
  });

  it('defers a placeholder with an unavailable physical stat before sealing the top', async () => {
    const path = 'top.bin';
    const vault = new MemoryVault({ [path]: '' });
    const sealTop = vi.fn();
    vi.spyOn(vault, 'stat').mockResolvedValue(null);
    const sweep = { ...input(vault, { ...lost, kind: 'file', path }), placeholders: new Set([path]), sealTop };
    expect(await sweepPlacement(sweep)).toMatchObject({ gone: false });
    expect(sealTop).not.toHaveBeenCalled();
    expect(await vault.pathExists(path)).toBe(true);
  });

  it('leaves a placeholder retryable when only the second physical stat throws', async () => {
    const path = 'top.bin';
    const vault = new MemoryVault({ [path]: '' });
    const stat = vault.stat.bind(vault);
    vi.spyOn(vault, 'stat').mockImplementationOnce(stat).mockRejectedValueOnce(new Error('stat unavailable'));
    const sealTop = vi.fn();
    const sweep = { ...input(vault, { ...lost, kind: 'file', path }), placeholders: new Set([path]), sealTop };
    await expect(sweepPlacement(sweep)).rejects.toThrow('stat unavailable');
    expect(sealTop).not.toHaveBeenCalled();
    expect(await vault.pathExists(path)).toBe(true);
    expect(await sweepPlacement(sweep)).toMatchObject({ gone: true });
    expect(sealTop).toHaveBeenCalledOnce();
    expect(vault.calls.filter((c) => c.method === 'deleteFile')).toEqual([{ method: 'deleteFile', path }]);
  });

  it('never permanently deletes owner bytes that reach a placeholder during the seal', async () => {
    const path = 'top.bin';
    const vault = new MemoryVault({ [path]: '' });
    // The external save is visible on disk before Obsidian delivers its change event.
    vi.spyOn(vault, 'fileRevision').mockReturnValue(0);
    const sweep = { ...input(vault, { ...lost, role: 'owner', kind: 'file', path }),
      tracked: [{ ...note, path, kind: 'file' as const }], placeholders: new Set([path]),
      ownerTrash: { pending: new Map(), prepare: vi.fn() }, sealTop: () => vault.writeText(path, 'new bytes') };
    expect(await sweepPlacement(sweep)).toMatchObject({ gone: false });
    expect(await vault.readText(path)).toBe('new bytes');
    expect(vault.calls.some((c) => c.method === 'deleteFile')).toBe(false);
  });

  it('a replacement stays protected after an attempted file-root placeholder deletion', async () => {
    const path = 'top.bin';
    const vault = new MemoryVault({ [path]: '' });
    const sealTop = vi.fn();
    const sweep = { ...input(vault, { ...lost, kind: 'file', path }), placeholders: new Set([path]), sealTop };
    const remove = vault.deleteFile.bind(vault);
    vi.spyOn(vault, 'deleteFile').mockImplementationOnce(async (at) => {
      expect(sealTop).toHaveBeenCalledOnce();
      await remove(at);
      await vault.writeText(at, 'replacement');
      throw new Error('interrupted');
    });
    await expect(sweepPlacement(sweep)).rejects.toThrow('interrupted');
    expect(await sweepPlacement({ ...sweep, sealed: true })).toMatchObject({ gone: false });
    expect(await vault.readText(path)).toBe('replacement');
    expect(vault.deleteFile).toHaveBeenCalledOnce();
  });

  it('preserves a folded survivor and its ancestors while removing safe siblings', async () => {
    const vault = new MemoryVault({ 'A/Group/Keep/Own.md': 'own', 'A/Group/Keep2/Other': 'lost', 'A/Extra': 'lost' });
    const result = await sweepPlacement({ ...input(vault), protectedPaths: ['a/group/KEEP'] });
    expect(result).toEqual({ gone: false, protectedPaths: ['a/group/KEEP'] });
    expect(await vault.readText('A/Group/Keep/Own.md')).toBe('own');
    expect(await vault.pathExists('A/Group/Keep2')).toBe(false);
    expect(await vault.pathExists('A/Extra')).toBe(false);
    expect(vault.calls).not.toContainEqual({ method: 'listPath', path: 'A/Group/Keep' });
  });

  it('cold loss removes only files at tracked paths without reading their contents', async () => {
    const vault = new MemoryVault({ 'A/Note.md': 'edited', 'A/Sub/Private.md': 'mine',
      'A/WasFile/Private.md': 'mine too' }, '.obsidian', { 'A/Sub/Raw.bin': 'unindexed' });
    const sweep = input(vault);
    sweep.partial!.located = () => false;
    const read = vi.spyOn(vault, 'readBinary');
    const tracked = [note, { ...note, path: 'Sub', kind: 'folder' as const },
      { ...note, path: 'Sub/Raw.bin', kind: 'file' as const }, { ...note, path: 'WasFile' }];
    expect(await sweepPlacement({ ...sweep, tracked, revoked: true })).toMatchObject({ gone: false, trackedOnly: true });
    expect(read).not.toHaveBeenCalled();
    expect(await vault.pathExists('A/Note.md')).toBe(false);
    expect(await vault.pathExists('A/Sub/Raw.bin')).toBe(false);
    expect(await vault.readText('A/Sub/Private.md')).toBe('mine');
    expect(await vault.readText('A/WasFile/Private.md')).toBe('mine too');
    expect(vault.calls).not.toContainEqual({ method: 'listPath', path: 'A/WasFile' });
  });

  it('defers the cold loss notice when a tracked path becomes protected during verification', async () => {
    const vault = new MemoryVault({ 'A/Note.md': 'private' });
    const sweep = input(vault);
    sweep.partial!.located = () => false;
    const protectedPaths: string[] = [];
    const remove = vault.removePermanent.bind(vault);
    vi.spyOn(vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      protectedPaths.push('A/Note.md');
      await remove(...args);
    });
    const cold = { ...sweep, revoked: true, protectedPaths };
    await expect(sweepPlacement(cold)).rejects.toThrow('Cleanup boundary changed');
    expect((await sweepPlacement(cold)).trackedOnly).toBeFalsy();
    expect(await vault.readText('A/Note.md')).toBe('private');
  });

  it.each(['existing', 'hidden', 'protected', 'empty', 'replaced'])('prunes only empty created parents of a file (%s)', async (mode) => {
    const group = 'Shared with me/Group', path = `${group}/Local.md`;
    const vault = new MemoryVault();
    const registry = await openRegistry('cleanup', new IDBFactory());
    registry.folderCreatedAt = vault.folderCreatedAt.bind(vault);
    try {
      for (const parent of ['Shared with me', group]) {
        await vault.createFolderExclusive(parent);
        if (mode !== 'existing' || parent !== group) await registry.setCreatedFolder(parent, true);
      }
      if (mode === 'replaced') {
        await vault.removePermanent(group, 'folder');
        await vault.createFolder(group);
      }
      await vault.writeText(path, 'note');
      if (mode === 'hidden') vault.addHiddenFile(`${group}/.hidden`, 'dot');
      const sweep = input(vault, { ...lost, kind: 'file', path });
      expect(await sweepPlacement(sweep)).toMatchObject({ gone: true });
      expect(await vault.pathExists(path)).toBe(false);
      await prunePlacementParents(vault, registry, path, mode === 'protected' ? [`${group}/Keep`] : [], sweep.receipts);
      expect(await vault.pathExists(group)).toBe(mode !== 'empty');
      expect(await vault.pathExists('Shared with me')).toBe(mode !== 'empty');
      if (mode === 'empty') expect(await registry.createdFolders()).toEqual([]);
    } finally { registry.close(); }
  });

  it('resumes pruning after a crash immediately after removing the group', async () => {
    const vault = new MemoryVault(), idb = new IDBFactory();
    const outer = 'Shared with me', group = `${outer}/Group`, file = `${group}/Note.md`;
    const registry = await openRegistry('cleanup', idb);
    registry.folderCreatedAt = vault.folderCreatedAt.bind(vault);
    for (const folder of [outer, group]) {
      await vault.createFolderExclusive(folder);
      await registry.setCreatedFolder(folder, true);
    }
    const remove = vault.removePermanent.bind(vault);
    vi.spyOn(vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      await remove(...args);
      throw new Error('crash after rmdir');
    });
    await expect(prunePlacementParents(vault, registry, file, [], new PluginDeleteReceipts())).rejects.toThrow('crash');
    expect(await vault.pathExists(group)).toBe(false);
    expect(await vault.pathExists(outer)).toBe(true);
    registry.close();
    const reopened = await openRegistry('cleanup', idb);
    reopened.folderCreatedAt = vault.folderCreatedAt.bind(vault);
    try {
      await prunePlacementParents(vault, reopened, file, [], new PluginDeleteReceipts());
      expect(await vault.pathExists(outer)).toBe(false);
      expect(await reopened.createdFolders()).toEqual([]);
    } finally { reopened.close(); }
  });

  it('retries a partial delete after a raw listing failure', async () => {
    const vault = new MemoryVault({ 'A/Note.md': 'note', 'A/Sub/Other': 'extra' });
    const list = vault.listPath.bind(vault);
    const listing = vi.spyOn(vault, 'listPath').mockImplementation(async (path) => {
      if (path === 'A/Sub') throw new Error('unreadable');
      return list(path);
    });
    await expect(sweepPlacement(input(vault))).rejects.toThrow('unreadable');
    expect(await vault.pathExists('A/Note.md')).toBe(false);
    expect(await vault.pathExists('A/Sub/Other')).toBe(true);
    listing.mockRestore();
    expect(await sweepPlacement(input(vault))).toMatchObject({ gone: true });
  });

  it.each(['AB/Other', 'A/../Other', 'A/Nested/File', 'A/Bad\\Name', '.trash/sentinel'])(
    'rejects malformed raw children (%s)', async (child) => {
      const vault = new MemoryVault({ 'A/Note.md': 'note', [child]: 'outside' });
      const list = vault.listPath.bind(vault);
      vi.spyOn(vault, 'listPath').mockImplementation((path) => path === 'A'
        ? Promise.resolve({ files: [child], folders: [] }) : list(path));
      await expect(sweepPlacement(input(vault))).rejects.toThrow();
      expect(vault.calls.some(({ method }) => method === 'removePermanent')).toBe(false);
    });

  it.each([null, { ...lost, storeName: 'replacement' }, { ...lost, rootId: note.id },
    { ...lost, kind: 'file' as const }, { ...lost, path: 'AB' },
    { ...lost, pendingPlacement: { intentId: note.id, path: 'A' } }])(
    'unverified, moved or vault-top placement restricts removal to provable tracked entries (%j)', async (current) => {
      const vault = new MemoryVault({ 'A/Note.md': 'unknown', 'A/Extra': 'extra', 'AB/Note.md': 'outside' });
      const sweep = input(vault);
      expect(await sweepPlacement({ ...sweep, current: async () => current })).toMatchObject({ gone: false });
      expect(sweep.hostError).toHaveBeenCalledWith(new Error(`Unverified cleanup placement: ${lost.rootId}`));
      expect(vault.calls.some(({ method }) => method === 'listPath')).toBe(false);
      expect(await vault.readText('A/Extra')).toBe('extra');
      expect(await vault.readText('AB/Note.md')).toBe('outside');
    });

  it('bounds the vault-top fallback to tracked files and empty created folders', async () => {
    const vault = new MemoryVault({ 'Note.md': 'note', 'Other': 'outside', '.trash/sentinel': 'kept', 'Keep/Note.md': 'own' });
    await vault.createFolder('Made');
    await vault.createFolder('Existing');
    const sweep = input(vault, { ...lost, path: '' });
    const tracked = [note, { ...note, kind: 'folder' as const, path: 'Existing' },
      ...['.trash/sentinel', '../Other', 'Keep/Note.md'].map((path) => ({ ...note, path }))];
    expect(await sweepPlacement({ ...sweep, tracked, createdFolders: async () => ['Made'], protectedPaths: ['keep'] }))
      .toMatchObject({ gone: false });
    expect(sweep.hostError).toHaveBeenCalledTimes(1);
    expect(vault.calls.flatMap((c) => c.method === 'removePermanent' ? [c.path] : []))
      .toEqual(['Note.md', 'Made']);
    expect(vault.calls).not.toContainEqual({ method: 'listPath', path: '' });
    expect(vault.calls.some((c) => 'path' in c && c.path.startsWith('.trash'))).toBe(false);
  });

  it('without a record requires independent file proof and bounds created folders to the saved placement', async () => {
    const vault = new MemoryVault({ 'A/Note.md': 'note', 'A/Changed': 'replacement', 'A/Extra': 'private' });
    await vault.createFolder('A/Made');
    await vault.createFolder('AB/Made');
    const tracked = { ...note, syncedSha256: await sha256Bytes(new TextEncoder().encode('note')) };
    const result = await sweepPlacement({ ...input(vault), current: async () => null, createdFolders: async () => ['AB/Made', 'A/Made'],
      tracked: [tracked, { ...tracked, path: 'Changed' }, { ...tracked, path: '../Extra' }] });
    expect(result.gone).toBe(false);
    expect(vault.calls).not.toContainEqual({ method: 'listPath', path: 'A' });
    expect(await vault.pathExists('A/Note.md')).toBe(false);
    expect(await vault.pathExists('A/Made')).toBe(false);
    expect(await vault.pathExists('AB/Made')).toBe(true);
    expect(await vault.readText('A/Changed')).toBe('replacement');
    expect(await vault.readText('A/Extra')).toBe('private');
  });

  it('rechecks fallback creation provenance after the last empty listing', async () => {
    const vault = new MemoryVault(), registry = await openRegistry('cleanup', new IDBFactory());
    registry.folderCreatedAt = vault.folderCreatedAt.bind(vault);
    try {
      const folder = 'A/Made';
      await vault.createFolderExclusive(folder);
      await registry.setCreatedFolder(folder, true);
      vi.spyOn(vault, 'listPath').mockImplementationOnce(async (path) => {
        expect(path).toBe(folder);
        await vault.removePermanent(folder, 'folder');
        await vault.createFolder(folder);
        return { files: [], folders: [] };
      });
      await sweepPlacement({ ...input(vault), current: async () => null, createdFolders: () => registry.createdFolders() });
      expect(await vault.pathExists(folder)).toBe(true);
    } finally { registry.close(); }
  });

  it('rechecks the placement and survivor boundaries after a suspended listing', async () => {
    for (const changed of ['path', 'survivor']) {
      const vault = new MemoryVault({ 'A/Extra': 'extra' });
      const sweep = input(vault), paths: string[] = [];
      let current = lost;
      const entered = deferred<void>(), resume = deferred<void>();
      const list = vault.listPath.bind(vault);
      vi.spyOn(vault, 'listPath').mockImplementation(async (path) => {
        if (path === 'A') { entered.resolve(); await resume.promise; }
        return list(path);
      });
      const work = sweepPlacement({ ...sweep, protectedPaths: paths, current: async () => current });
      await entered.promise;
      if (changed === 'path') current = { ...lost, path: 'AB' };
      else paths.push('A/Extra');
      resume.resolve();
      expect(await work).toMatchObject({ gone: false });
      expect(sweep.hostError).toHaveBeenCalledTimes(changed === 'path' ? 1 : 0);
      expect(await vault.readText('A/Extra')).toBe('extra');
    }
  });
});


async function cleanupHost() {
  const idb = new IDBFactory();
  const registry = await openRegistry('cold', idb);
  const placement = 'Shared with me/Test vault';
  const record = { ...lost, ownerName: 'Alex', name: 'Test vault', path: placement, state: 'active' as const };
  await registry.putRoot(record);
  const vault = new MemoryVault();
  await vault.createFolderExclusive('Shared with me');
  await vault.writeText(`${placement}/Note.md`, 'file');
  await vault.writeText(`${placement}/image.png`, 'data');
  const clock = new FakeClock();
  const open = () => openLocalStore(record.storeName, idb);
  const store = await open();
  const userId = '3'.repeat(32), serviceUrl = 'https://service.test/';
  await store.setBinding({ userId, serviceUrl, vaultId: record.rootId, vaultName: record.name,
    role: record.role, ownerName: record.ownerName, boundAt: 1 });
  const digest = (text: string) => sha256Bytes(new TextEncoder().encode(text));
  const received = new Y.Doc();
  received.getText('content').insert(0, 'newer');
  await store.appendUpdate(note.id, Y.encodeStateAsUpdate(received));
  received.destroy();
  await store.mutate({ putNodes: [
    { ...note, syncedSha256: await digest('newer'), fileBehind: [await digest('file')] },
    { ...note, path: 'image.png', name: 'image.png', kind: 'file', id: '4'.repeat(32), syncedSha256: await digest('data'),
      contentVersionId: '6'.repeat(32), contentSize: 4 },
  ] });
  const listRoots = vi.fn(async () => [] as Awaited<ReturnType<NonNullable<SyncEngineApi['listRoots']>>>);
  const create = () => new SyncEngine({
    api: { listRoots } as unknown as SyncEngineApi, registry, adapter: vault, clock, userId, serviceUrl,
    openStore: open, deviceName: 'test', deviceSessionId: '5'.repeat(32),
    createThumbnailRenderer: () => ({ render: async () => null }),
  });
  const engine = create();
  // Only the original host saw the live grant before the test interrupts it.
  await engine['livePlacements'].refresh();
  engine['livePlacements'].observeGrant(record);
  await registry.setCreatedFolder('Shared with me', true);
  return { registry, record, store, vault, clock, engine, create, placement, listRoots };
}

describe('host cleanup recovery', () => {
  it('received-only removal clears the complete placement and reports zero', async () => {
    const { engine, registry, record, vault, placement, store } = await cleanupHost();
    const start = Notice.messages.length;
    try {
      await engine.stopRoot(record.rootId, 'removed');
      expect(await vault.pathExists(placement)).toBe(false);
      expect(await vault.pathExists('Shared with me')).toBe(false);
      expect(await vault.pathExists('Unsynced changes')).toBe(false);
      expect(vault.calls.filter((c) => c.method === 'trash')).toEqual([]);
      expect(await registry.roots()).toEqual([]);
      expect(await registry.pendingCleanups()).toEqual([]);
      expect(await store.updates(note.id)).toEqual([]);
      expect(Notice.messages.slice(start)).toEqual(['Alex stopped sharing Test vault with you']);
    } finally { await engine.stop(); store.close(); registry.close(); }
  });

  it('shutdown during a suspended physical check cannot remove the entry', async () => {
    const { engine, registry, record, vault, placement, store } = await cleanupHost();
    const remove = vault.removePermanent.bind(vault);
    const entered = deferred<void>(), release = deferred<void>();
    vi.spyOn(vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      await remove(...args);
    });
    const start = Notice.messages.length;
    const cleanup = engine.stopRoot(record.rootId, 'removed');
    try {
      await entered.promise;
      const stopping = engine.stop();
      release.resolve();
      await expect(cleanup).rejects.toThrow('retired');
      await stopping;
      expect(await vault.readText(`${placement}/Note.md`)).toBe('file');
      expect(await vault.readText(`${placement}/image.png`)).toBe('data');
      expect(await registry.pendingCleanups()).toHaveLength(1);
      expect(Notice.messages.slice(start)).toEqual([]);
    } finally { release.resolve(); await engine.stop(); store.close(); registry.close(); }
  });

  it('never re-enters a reused placement after clearing its store', async () => {
    const { engine, registry, record, vault, placement, store, create } = await cleanupHost();
    const next = create();
    try {
      vi.spyOn(registry, 'deleteRoot').mockRejectedValueOnce(new Error('interrupted'));
      await expect(engine.stopRoot(record.rootId, 'removed')).rejects.toThrow('interrupted');
      expect(await store.getBinding()).toBeNull();
      await engine.stop();
      await vault.writeText(`${placement}/Mine.md`, 'replacement');
      await next.startAll();
      expect(await vault.readText(`${placement}/Mine.md`)).toBe('replacement');
      expect(await registry.pendingCleanups()).toHaveLength(1);
    } finally { await engine.stop(); await next.stop(); store.close(); registry.close(); }
  });

  it('an old intent cannot clear a new binding at the same path and store', async () => {
    const { engine, registry, record, vault, placement, store, create } = await cleanupHost();
    const next = create();
    try {
      vi.spyOn(vault, 'removePermanent').mockRejectedValueOnce(new Error('interrupted'));
      await expect(engine.stopRoot(record.rootId, 'removed')).rejects.toThrow('interrupted');
      await engine.stop();
      await store.setBinding({ ...(await store.getBinding())!, boundAt: 2 });
      await vault.writeText(`${placement}/Note.md`, 'replacement');
      await next.startAll();
      expect(await vault.readText(`${placement}/Note.md`)).toBe('replacement');
      expect((await store.getBinding())?.boundAt).toBe(2);
    } finally { await engine.stop(); await next.stop(); store.close(); registry.close(); }
  });

  it.each(['intent', 'file', 'prune', 'prune with replacement', 'store', 'root', 'before claim', 'after claim', 'after display'])(
    'cleanup restarts after every durable boundary (%s)', async (point) => {
    const { engine, registry, record, vault, placement, store, create } = await cleanupHost();
    const start = Notice.messages.length;
    await vault.writeText(`${placement}/Note.md`, 'offline');
    await registry.deferVaultChanges([{ type: 'modify', path: `${placement}/Note.md`, kind: 'file' }]);
    const crash = () => { throw new Error('interrupted'); };
    const save = registry.putCleanup.bind(registry), remove = vault.removePermanent.bind(vault);
    const claim = registry.claimCleanupNotice.bind(registry), drop = registry.deleteRoot.bind(registry);
    if (point === 'intent') vi.spyOn(registry, 'putCleanup').mockImplementationOnce(async (...args) => {
      await save(...args); crash();
    });
    if (point === 'file' || point.startsWith('prune')) {
      let interrupted = false;
      vi.spyOn(vault, 'removePermanent').mockImplementation(async (...args) => {
        if (args[0] === placement) {
          const claim = args[2]!.beforeDelete!;
          args[2]!.beforeDelete = async () => {
            const start = await claim();
            expect((await registry.pendingCleanups())[0]?.sealed).toContain(record.rootId);
            return start;
          };
        }
        await remove(...args);
        if (!interrupted && args[0] === (point === 'file' ? `${placement}/Note.md` : 'Shared with me')) {
          interrupted = true;
          crash();
        }
      });
    }
    if (point === 'root' || point === 'store') vi.spyOn(registry, 'deleteRoot').mockImplementationOnce(async (...args) => {
      expect(await store.nodes()).toEqual([]);
      if (point === 'root') await drop(...args);
      crash();
    });
    if (point.endsWith('claim')) vi.spyOn(registry, 'claimCleanupNotice').mockImplementationOnce(async (id) => {
      if (point === 'after claim') await claim(id);
      return crash();
    });
    const complete = vi.spyOn(registry, 'completeCleanup');
    if (point === 'after display') complete.mockRejectedValueOnce(new Error('interrupted'));
    const next = create();
    try {
      await expect(engine.stopRoot(record.rootId, 'removed')).rejects.toThrow('interrupted');
      expect(Notice.messages.slice(start)).toHaveLength(point === 'after display' ? 1 : 0);
      const [intent] = await registry.pendingCleanups();
      expect(intent).toMatchObject({ count: 1, noticeClaimed: ['after claim', 'after display'].includes(point) });
      await engine.stop();
      complete.mockClear();
      if (point === 'prune with replacement') await vault.writeText(`${placement}/Mine.md`, 'unrelated');
      await next.startAll();
      if (point === 'intent' || point === 'file') {
        await next.resumeCleanups();
        expect(await vault.pathExists(`${placement}/image.png`)).toBe(false);
        expect(await vault.pathExists(`${placement}/Note.md`)).toBe(false);
        expect(await vault.pathExists(placement)).toBe(true);
        expect(await registry.pendingCleanups()).toMatchObject([{ count: 1, cleared: [], noticeClaimed: true }]);
        expect(next.status().roots.get(record.rootId)?.state).toBe('error');
        expect(complete).not.toHaveBeenCalled();
        expect(Notice.messages.slice(start)).toEqual(['Alex stopped sharing Test vault with you · 1 unsent changes discarded']);
        return;
      }
      if (point === 'prune with replacement') {
        expect(await vault.readText(`${placement}/Mine.md`)).toBe('unrelated');
        expect(await registry.pendingCleanups()).toHaveLength(1);
        expect(complete).not.toHaveBeenCalled();
        expect(Notice.messages.slice(start)).toEqual([]);
        return;
      }
      await next.resumeCleanups();
      expect(complete).toHaveBeenCalledExactlyOnceWith(intent!.id);
      expect(await registry.pendingCleanups()).toEqual([]);
      expect(await registry.roots()).toEqual([]);
      expect(await registry.deferredVaultChanges()).toEqual([]);
      expect(await vault.pathExists('Shared with me')).toBe(false);
      expect(Notice.messages.slice(start)).toEqual(point === 'after claim' ? [] :
        ['Alex stopped sharing Test vault with you · 1 unsent changes discarded']);
    } finally { await engine.stop(); await next.stop(); store.close(); registry.close(); }
  });
});
