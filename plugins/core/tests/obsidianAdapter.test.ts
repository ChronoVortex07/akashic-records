import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { TFile, TFolder, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import { exactKind, sweepPlacement } from '../src/sync/accessCleanup';
import { ByteBudget } from '../src/sync/byteBudget';
import { PluginDeleteReceipts } from '../src/sync/changeRouter';
import { ObsidianVaultAdapter } from '../src/sync/obsidianAdapter';
import { RoleGate } from '../src/sync/roleGate';
import { openLocalStore } from '../src/sync/store';
import { NOOP_FILE_HOOKS, removeSyncedEntries, TreeSync } from '../src/sync/tree';
import { deferred, flush } from './helpers';
import { MemoryVault } from './memoryVault';

const makeAdapter = (configDir = '.obsidian') => {
  const vault = new Vault();
  vault.configDir = configDir;
  const fileManager = { renameFile: vi.fn() };
  const app = { vault, fileManager } as unknown as App;
  return { adapter: new ObsidianVaultAdapter(app), fileManager, vault };
};

function deletionFixture() {
  const { adapter, vault } = makeAdapter('_settings');
  const hidden = new Map<string, 'file' | 'folder'>();
  const entries = () => new Map([...hidden, ...vault.getAllLoadedFiles().map((file) =>
    [file.path, file instanceof TFolder ? 'folder' : 'file'] as const)]);
  const children = (parent: string) => [...entries()].filter(([path]) =>
    path.slice(0, Math.max(0, path.lastIndexOf('/'))) === parent);
  // Model the index update and event from the underlying adapter separately from calls to Vault.delete.
  const unindex = vault.delete.bind(vault);
  const raw = {
    exists: vi.fn(async (path: string) => entries().has(path)),
    stat: vi.fn(async (path: string) => entries().has(path) ? { type: entries().get(path) } : null),
    list: vi.fn(async (parent: string) => {
      const items = children(parent);
      return {
        files: items.filter(([, kind]) => kind === 'file').map(([path]) => path),
        folders: items.filter(([, kind]) => kind === 'folder').map(([path]) => path),
      };
    }),
    remove: vi.fn(async (path: string) => {
      if (hidden.get(path) !== 'file') throw new Error('Not a file');
      hidden.delete(path);
    }),
    rmdir: vi.fn(async (path: string, recursive: boolean) => {
      if (recursive || entries().get(path) !== 'folder' || children(path).length) throw new Error('Unsafe rmdir');
      if (!hidden.delete(path)) await unindex(vault.getAbstractFileByPath(path)!);
    }),
  };
  Object.assign(vault.adapter, raw);
  vi.spyOn(vault, 'trash');
  vi.spyOn(vault, 'delete');
  return { adapter, vault, hidden, raw, unindex };
}

describe('ObsidianVaultAdapter', () => {
  it.each(['production', 'memory'])('reports exact objects from successful plugin creation only (%s)', async (kind) => {
    const { adapter } = makeAdapter();
    const raw = kind === 'production' ? adapter : new MemoryVault();
    const created = vi.fn<import('../src/sync/adapter').PlacementCreated>();
    const off = raw.onPlacementCreated(created);
    expect(await raw.createFolderExclusive('Restored')).toBe(true);
    expect(await raw.createFolderExclusive('Restored')).toBe(false);
    expect(await raw.createTextFile('Restored/Note.md', 'text')).toBe(true);
    await raw.writeText('Restored/Note.md', 'modified');
    off();
    await raw.rename('Restored', 'Moved');
    await raw.createFolderExclusive('Restored');
    expect(created.mock.calls.map(([path, kind, identity]) => [path, kind, identity.currentPath()])).toEqual([
      ['Restored', 'folder', 'Moved'], ['Restored/Note.md', 'file', 'Moved/Note.md'],
    ]);
  });

  it.each(['production', 'memory'])('follows only the original vault object through ancestor renames (%s)', async (kind) => {
    const { adapter, vault } = makeAdapter();
    const raw = kind === 'production' ? adapter : new MemoryVault();
    await raw.createFolder('A/Private');
    const top = raw.placementIdentity('A/Private', 'folder')!;
    expect(raw.placementIdentity('A/Private', 'file')).toBeNull();
    await raw.rename('A', 'Moved');
    expect(top.currentPath()).toBe('Moved/Private');
    if (raw instanceof MemoryVault) await raw.renameExternally('Moved/Private', 'Elsewhere');
    else await vault.delete(vault.getAbstractFileByPath('Moved/Private')!);
    await raw.createFolder('Moved/Private');
    expect(top.currentPath()).toBeNull();
    expect(raw.placementIdentity('Moved/Private', 'folder')?.currentPath()).toBe('Moved/Private');
  });

  it('invalidates both paths of plugin writes even without a vault echo', async () => {
    const { adapter, vault } = makeAdapter();
    await vault.createBinary('before.bin', new ArrayBuffer(1));
    const before = adapter.fileRevision('before.bin');
    const after = adapter.fileRevision('after.bin');
    vi.spyOn(vault, 'modifyBinary').mockResolvedValueOnce(undefined);
    const writing = adapter.writeBinary('before.bin', new Uint8Array([2]));
    expect(adapter.fileRevision('before.bin')).toBeNull();
    expect(adapter.fileRevision('after.bin')).toBe(after);
    await writing;
    const written = adapter.fileRevision('before.bin');
    expect(written).not.toBe(before);
    await adapter.rename('before.bin', 'after.bin');
    expect(adapter.fileRevision('before.bin')).not.toBe(written);
    expect(adapter.fileRevision('after.bin')).not.toBe(after);
  });

  it('creates restored text in the creation write and never overwrites an occupied path', async () => {
    const { adapter, vault } = makeAdapter();
    const create = vi.spyOn(vault, 'create');
    await expect(adapter.createTextFile('Parent/Note.md', 'durable')).resolves.toBe(true);
    expect(create).toHaveBeenCalledExactlyOnceWith('Parent/Note.md', 'durable');
    await expect(adapter.createTextFile('Parent/Note.md', 'replacement')).resolves.toBe(false);
    expect(await adapter.readText('Parent/Note.md')).toBe('durable');
    Object.assign(vault.adapter, { exists: async (path: string) => path === 'Hidden.md' });
    await expect(adapter.createTextFile('Hidden.md', 'replacement')).resolves.toBe(false);
    expect(create).toHaveBeenCalledOnce();
  });

  it('keeps a racing creator and propagates failed text creation', async () => {
    const { adapter, vault } = makeAdapter();
    const original = vault.create.bind(vault);
    vi.spyOn(vault, 'create').mockImplementationOnce(async (path) => {
      await original(path, 'racing edit');
      throw new Error('occupied');
    });
    await expect(adapter.createTextFile('Note.md', 'durable')).resolves.toBe(false);
    expect(await adapter.readText('Note.md')).toBe('racing edit');
    vi.spyOn(vault, 'create').mockRejectedValueOnce(new Error('write failed'));
    await expect(adapter.createTextFile('Missing.md', 'durable')).rejects.toThrow('write failed');
    expect(await adapter.pathExists('Missing.md')).toBe(false);
  });

  it('passes full-span production binary buffers by identity and isolates partial views', async () => {
    const { adapter, vault } = makeAdapter();
    const create = vi.spyOn(vault, 'createBinary');
    const modify = vi.spyOn(vault, 'modifyBinary');
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await adapter.writeBinary('asset.bin', bytes);
    expect(create.mock.calls[0]![1]).toBe(bytes.buffer);
    await adapter.writeBinary('asset.bin', bytes);
    expect(modify.mock.calls[0]![1]).toBe(bytes.buffer);
    await adapter.writeBinary('slice.bin', bytes.subarray(1, 3));
    expect(create.mock.calls[1]![1]).not.toBe(bytes.buffer);
    expect(new Uint8Array(create.mock.calls[1]![1])).toEqual(new Uint8Array([2, 3]));
  });

  it('uses vault.rename for a remote rename and never the file manager', async () => {
    const { adapter, fileManager, vault } = makeAdapter();
    const file = await vault.create('Before.md', 'text');
    const rename = vi.spyOn(vault, 'rename');

    await adapter.rename('Before.md', 'After.md');

    expect(rename).toHaveBeenCalledOnce();
    expect(rename).toHaveBeenCalledWith(file, 'After.md');
    expect(fileManager.renameFile).not.toHaveBeenCalled();
  });

  it('moves a remote delete to local Obsidian trash and never permanently deletes it', async () => {
    const { adapter, vault } = makeAdapter();
    const file = await vault.create('Delete.md', 'text');
    const trash = vi.spyOn(vault, 'trash');
    const permanentDelete = vi.spyOn(vault, 'delete');

    await adapter.trash('Delete.md');

    expect(trash).toHaveBeenCalledOnce();
    expect(trash).toHaveBeenCalledWith(file, false);
    expect(permanentDelete).not.toHaveBeenCalled();
  });

  it('processes existing text and creates new text after missing parent folders', async () => {
    const { adapter, vault } = makeAdapter();
    const existing = await vault.create('Existing.md', 'old');
    const process = vi.spyOn(vault, 'process');
    const create = vi.spyOn(vault, 'create');
    const createFolder = vi.spyOn(vault, 'createFolder');

    await adapter.writeText('Existing.md', 'new');
    await adapter.processText('Existing.md', (current) => `${current} processed`);
    await adapter.writeText('Parent/Child/New.md', 'created');

    expect(process).toHaveBeenCalledTimes(2);
    expect(process.mock.calls[0]?.[0]).toBe(existing);
    expect(process.mock.calls[1]?.[0]).toBe(existing);
    expect(await vault.read(existing)).toBe('new processed');
    expect(createFolder.mock.calls.map(([path]) => path)).toEqual(['Parent', 'Parent/Child']);
    expect(create).toHaveBeenCalledWith('Parent/Child/New.md', 'created');
  });

  it('creates binary files after missing parent folders', async () => {
    const { adapter, vault } = makeAdapter();
    const createBinary = vi.spyOn(vault, 'createBinary');
    const bytes = new Uint8Array([0, 1, 2, 255]);

    await adapter.writeBinary('Backups/notes.zip', bytes);

    expect(createBinary).toHaveBeenCalledOnce();
    expect(createBinary.mock.calls[0]?.[0]).toBe('Backups/notes.zip');
    expect(new Uint8Array(createBinary.mock.calls[0]![1])).toEqual(bytes);
  });

  it('creates an empty file only when the path is unoccupied', async () => {
    const { adapter, vault } = makeAdapter();
    await vault.create('Existing.bin', 'content');
    const createBinary = vi.spyOn(vault, 'createBinary');

    await expect(adapter.createEmptyFile('Existing.bin')).resolves.toBe(false);
    await expect(adapter.createEmptyFile('Parent/Placeholder.bin')).resolves.toBe(true);
    await expect(adapter.readBinary('Parent/Placeholder.bin')).resolves.toEqual(new Uint8Array());

    expect(createBinary).toHaveBeenCalledOnce();
    expect(createBinary.mock.calls[0]?.[0]).toBe('Parent/Placeholder.bin');
    expect(createBinary.mock.calls[0]?.[1].byteLength).toBe(0);
  });

  it('refuses an empty file path occupied only in the raw adapter', async () => {
    const { adapter, vault } = makeAdapter();
    const rawExists = vi.fn(async (path: string) => path === 'RawOnly.bin');
    Object.assign(vault.adapter, { exists: rawExists });
    const createBinary = vi.spyOn(vault, 'createBinary');

    await expect(adapter.createEmptyFile('RawOnly.bin')).resolves.toBe(false);

    expect(vault.getAbstractFileByPath('RawOnly.bin')).toBeNull();
    expect(rawExists).toHaveBeenCalledExactlyOnceWith('RawOnly.bin');
    expect(createBinary).not.toHaveBeenCalled();
  });

  it('returns false when another creator occupies the exact path during empty-file creation', async () => {
    const { adapter, vault } = makeAdapter();
    const rawPaths = new Set<string>();
    const rawExists = vi.fn(async (path: string) => rawPaths.has(path));
    Object.assign(vault.adapter, { exists: rawExists });
    const creationConflict = new Error('Vault path already exists: Raced.bin');
    const createBinary = vi.spyOn(vault, 'createBinary').mockImplementation(async (path) => {
      rawPaths.add(path);
      throw creationConflict;
    });

    await expect(adapter.createEmptyFile('Raced.bin')).resolves.toBe(false);

    expect(createBinary).toHaveBeenCalledExactlyOnceWith('Raced.bin', expect.any(ArrayBuffer));
    expect(rawExists).toHaveBeenNthCalledWith(1, 'Raced.bin');
    expect(rawExists).toHaveBeenNthCalledWith(2, 'Raced.bin');
  });

  it('rethrows an empty-file creation failure when the exact path remains unoccupied', async () => {
    const { adapter, vault } = makeAdapter();
    const rawExists = vi.fn(async () => false);
    Object.assign(vault.adapter, { exists: rawExists });
    const unrelatedFailure = new Error('storage unavailable');
    vi.spyOn(vault, 'createBinary').mockRejectedValue(unrelatedFailure);

    await expect(adapter.createEmptyFile('Failed.bin')).rejects.toBe(unrelatedFailure);

    expect(rawExists).toHaveBeenCalledTimes(2);
  });

  it('permanently deletes a file without moving it to trash', async () => {
    const { adapter, vault } = makeAdapter();
    const file = await vault.createBinary('Placeholder.bin', new ArrayBuffer(0));
    const permanentDelete = vi.spyOn(vault, 'delete');
    const trash = vi.spyOn(vault, 'trash');
    const changes: unknown[] = [];
    const unsubscribe = adapter.onChange((change) => changes.push(change));

    await adapter.deleteFile('Placeholder.bin');
    unsubscribe();

    expect(permanentDelete).toHaveBeenCalledExactlyOnceWith(file);
    expect(trash).not.toHaveBeenCalled();
    expect(vault.getAbstractFileByPath('Placeholder.bin')).toBeNull();
    expect(changes).toEqual([{ type: 'delete', path: 'Placeholder.bin', kind: 'file' }]);
  });

  it.each(['initial', 'final', 'during checkpoint'] as const)(
    'retries an individual shared deletion after transient index disagreement (%s)', async (during) => {
      const { adapter, vault, raw } = deletionFixture();
      const file = await vault.create('Note.md', 'shared');
      const wrong = await vault.createFolder('Other');
      const node = { id: '1'.repeat(32), parentId: null, name: file.path, path: file.path, kind: 'note' as const,
        revision: 1, mtime: 1, size: 6, syncedSha256: null };
      raw.stat.mockImplementation(async () => ({ type: 'file' as const, size: 6, mtime: 1 }));
      const store = await openLocalStore('index', new IDBFactory());
      await store.mutate({ putTreeNodes: [node] });
      const vaultId = '2'.repeat(32);
      const roleGate = new RoleGate({ adapter, store, clock: { now: () => 0 }, notice: vi.fn(),
        tree: { trackedNodes: () => new Map([[node.id, node]]), restore: vi.fn() } });
      await roleGate.initialize({ serviceUrl: 'https://example.test', vaultId, userId: '3'.repeat(32),
        vaultName: 'Shared', boundAt: 0, role: 'editor' });
      const tree = new TreeSync({ store, adapter: roleGate.adapter, roleGate, files: NOOP_FILE_HOOKS,
        api: { getTree: vi.fn(), applyOps: vi.fn() }, vaultId, deviceName: 'Phone', maxFileBytes: () => 100,
        docs: { noteCreatedLocally: vi.fn(), noteChangedRemotely: vi.fn(), noteRemoved: vi.fn(), upload: vi.fn() } });
      const event = { seq: 2, kind: 'node.removed' as const, node_id: node.id, node: null };
      const lookup = vi.spyOn(vault, 'getAbstractFileByPath');
      if (during === 'initial') lookup.mockReturnValueOnce(wrong);
      if (during === 'final') lookup.mockReturnValueOnce(file).mockReturnValueOnce(null);
      let attempts = 0;
      const mutate = store.mutate.bind(store);
      vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
        await mutate(mutation);
        if (mutation.putTreeNodes?.some((n) => n.removalAttempted)) {
          attempts++;
          if (during === 'during checkpoint' && attempts === 1) lookup.mockReturnValueOnce(wrong);
        }
      });
      try {
        await expect(tree.applyRemotePage([event], false, 2)).rejects.toThrow('Vault index disagrees');
        expect(vault.delete).not.toHaveBeenCalled();
        expect.soft(attempts).toBe(during === 'during checkpoint' ? 1 : 0);
        expect.soft(await store.nodes()).toEqual([node]);
        expect(await store.deferred()).toMatchObject([{ event }]);
        lookup.mockRestore();
        await tree.applyRemotePage([], false, 2);
        expect(vault.delete).toHaveBeenCalledExactlyOnceWith(file);
        expect(await store.nodes()).toEqual([]);
        expect(await store.deferred()).toEqual([]);
      } finally { tree.dispose(); roleGate.dispose(); store.close(); }
    });

  it('checks the unindexed digest after the checkpoint lookup and before raw removal', async () => {
    const { adapter, vault, raw, hidden } = deletionFixture();
    const path = 'Note.md';
    hidden.set(path, 'file');
    let text = 'shared', armed = false;
    raw.stat.mockImplementation(async () => {
      if (armed) text = 'secret';
      return { type: 'file', size: 6, mtime: 1 };
    });
    Object.assign(vault.adapter, { readBinary: async () => new TextEncoder().encode(text).buffer });
    const node = { id: '1'.repeat(32), parentId: null, name: path, path, kind: 'note' as const,
      revision: 1, mtime: 1, size: 6, syncedSha256: null };
    const states: string[] = [];
    await expect(removeSyncedEntries(adapter, [node], 'permanent', undefined, undefined, async (_, state) => {
      states.push(state);
      if (state === 'attempt') armed = true;
    })).rejects.toThrow('Unverified');
    expect(states).toEqual(['attempt', 'protect']);
    expect(raw.remove).not.toHaveBeenCalled();
    expect(text).toBe('secret');
  });

  it('protects an unindexed replacement while the second removal read is outstanding', async () => {
    const { adapter, vault, raw, hidden } = deletionFixture();
    const path = 'Note.md';
    hidden.set(path, 'file');
    let text = 'shared', reads = 0;
    const captured = deferred<void>(), resume = deferred<void>();
    raw.stat.mockImplementation(async () => ({ type: 'file', size: text.length, mtime: 1 }));
    Object.assign(vault.adapter, { readBinary: async () => {
      const bytes = new TextEncoder().encode(text);
      if (++reads === 2) {
        captured.resolve();
        await resume.promise;
      }
      return bytes.buffer;
    } });
    const node = { id: '1'.repeat(32), parentId: null, name: path, path, kind: 'note' as const,
      revision: 1, mtime: 1, size: 6, syncedSha256: null };
    const states: string[] = [];
    const removing = removeSyncedEntries(adapter, [node], 'permanent', undefined, undefined, async (_, state) => {
      states.push(state);
    });
    await captured.promise;
    text = 'private'; // External replacement, same mtime and no vault event.
    resume.resolve();
    await expect.soft(removing).rejects.toThrow('Unverified file replacement');
    expect.soft(states).toEqual(['attempt', 'protect']);
    expect.soft(raw.remove).not.toHaveBeenCalled();
    expect(hidden.has(path)).toBe(true);
  });

  it('rechecks exact physical names after the verified removal checkpoint', async () => {
    const { adapter, vault, raw, hidden } = deletionFixture();
    const file = await vault.create('Note.md', 'shared');
    const node = { id: '1'.repeat(32), parentId: null, name: file.path, path: file.path, kind: 'note' as const,
      revision: 1, mtime: 1, size: 6, syncedSha256: null };
    raw.stat.mockImplementation(async () => ({ type: 'file' as const, size: 6, mtime: 1 }));
    const states: string[] = [];
    await expect(removeSyncedEntries(adapter, [node], 'permanent', undefined, undefined, async (_, state) => {
      states.push(state);
      if (state === 'attempt') hidden.set('note.md', 'file');
    })).rejects.toThrow('Unverified vault path');
    expect(vault.delete).not.toHaveBeenCalled();
    expect(states).toEqual(['attempt', 'retry']);
    expect(vault.getAbstractFileByPath(file.path)).toBe(file);
  });

  it.each(['event', 'replacement', 'transient mtime', 'stat failure'] as const)(
    'vetoes a stale shared removal before Vault.delete (%s)', async (change) => {
      const { adapter, vault, raw } = deletionFixture();
      const file = await vault.create('Note.md', 'shared');
      const node = { id: '1'.repeat(32), parentId: null, name: file.path, path: file.path, kind: 'note' as const,
        revision: 1, mtime: 1, size: 6, syncedSha256: null };
      let size = node.size;
      raw.stat.mockImplementation(async () => ({ type: 'file' as const, size, mtime: 1 }));
      const states: string[] = [];
      await expect(removeSyncedEntries(adapter, [node], 'permanent', undefined, undefined, async (_, state) => {
        states.push(state);
        if (state !== 'attempt') return;
        if (change === 'event') adapter.changed(file.path);
        else if (change === 'replacement') size++;
        else if (change === 'transient mtime') raw.stat.mockImplementationOnce(async () => ({ type: 'file', size, mtime: 2 }));
        else raw.stat.mockRejectedValueOnce(new Error('stat unavailable'));
      })).rejects.toThrow();
      expect(vault.delete).not.toHaveBeenCalled();
      expect(vault.getAbstractFileByPath(file.path)).toBe(file);
      expect(states).toEqual(['attempt', change === 'stat failure' ? 'retry' : 'protect']);
    });

  it('requires a loaded TFile before sealing a physically empty placeholder', async () => {
    const { adapter, vault } = makeAdapter();
    const path = 'cold.bin';
    await vault.createFolder(path);
    Object.assign(vault.adapter, {
      list: async () => ({ files: [path], folders: [] }),
      stat: async () => ({ type: 'file', size: 0, mtime: 1 }),
    });
    const record = { rootId: '1'.repeat(32), name: path, path, role: 'editor', kind: 'file',
      ownerName: 'Owner', storeName: 'store', state: 'active' } as const;
    const sealTop = vi.fn();
    const result = await sweepPlacement({ adapter, record, current: async () => record, tracked: [],
      placeholders: new Set([path]), sealTop, protectedPaths: [], receipts: new PluginDeleteReceipts(),
      createdFolders: async () => [], byteBudget: new ByteBudget(), hostError: vi.fn() });
    expect(result.gone).toBe(false);
    expect(sealTop).not.toHaveBeenCalled();
  });

  it('checks placement folders on disk even when the vault index is stale or missing', async () => {
    const { adapter, vault, hidden, raw } = deletionFixture();
    await vault.createFolder('Shared');
    hidden.set('Shared/Hidden', 'file');
    expect(await adapter.placementKind('Shared')).toBe('folder');
    expect(await adapter.placementKind('Shared/Hidden')).toBe('file');
    expect(await adapter.placementKind('Shared/Missing')).toBeNull();
    raw.stat.mockResolvedValueOnce({ type: 'file' });
    expect(await adapter.placementKind('Shared')).toBe('file');
  });

  it('permanent deletion removes indexed and hidden files and only an empty exact directory', async () => {
    const { adapter, vault, hidden, raw } = deletionFixture();
    await vault.createFolder('Shared');
    const note = await vault.create('Shared/Note.md', 'text');
    hidden.set('Shared/.hidden', 'file');
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    const revision = adapter.fileRevision('Shared/.hidden');

    await adapter.removePermanent(note.path, 'file');
    expect(vault.delete).toHaveBeenCalledExactlyOnceWith(note);
    expect(vault.getAbstractFileByPath(note.path)).toBeNull();
    await expect(adapter.removePermanent('Shared', 'folder')).rejects.toThrow();
    expect(raw.rmdir).not.toHaveBeenCalled();
    await adapter.removePermanent('Shared/.hidden', 'file');
    expect(raw.remove).toHaveBeenCalledWith('Shared/.hidden');
    expect(adapter.fileRevision('Shared/.hidden')).not.toBe(revision);
    await adapter.removePermanent('Shared/.hidden', 'file');
    await adapter.removePermanent('Shared', 'folder');
    await adapter.removePermanent('Shared', 'folder');
    await adapter.removePermanent('Shared/Absent.md', 'file');
    vault.trigger('delete', note); // delayed echo of the old object

    expect(raw.remove).toHaveBeenCalledOnce();
    expect(raw.rmdir).toHaveBeenCalledExactlyOnceWith('Shared', false);
    expect(vault.delete).toHaveBeenCalledOnce();
    expect(vault.trash).not.toHaveBeenCalled();
    expect(await adapter.list()).toEqual([]);
    expect(changes).toEqual([
      { type: 'delete', path: note.path, kind: 'file', permanentDeleteEcho: true },
      { type: 'delete', path: 'Shared', kind: 'folder', permanentDeleteEcho: true },
    ]);
  });

  it('lists an exact unindexed directory and removes its non-syncable child and then the directory', async () => {
    const { adapter, vault, raw, hidden } = deletionFixture();
    await vault.createFolder('A');
    hidden.set('A/.cache?', 'folder');
    hidden.set('A/.cache?/.item*', 'file');
    hidden.set('AB', 'folder');
    hidden.set('AB/.item*', 'file');
    expect(await adapter.listPath('A')).toEqual({ files: [], folders: ['A/.cache?'] });
    expect(await adapter.listPath('A/.cache?')).toEqual({ files: ['A/.cache?/.item*'], folders: [] });
    await expect(adapter.removePermanent('A', 'folder')).rejects.toThrow();
    await expect(adapter.removePermanent('A/.cache?', 'folder')).rejects.toThrow();
    expect(raw.rmdir).not.toHaveBeenCalled();
    await adapter.removePermanent('A/.cache?/.item*', 'file');
    expect(await adapter.pathExists('A/.cache?')).toBe(true);
    await adapter.removePermanent('A/.cache?', 'folder');
    expect(raw.rmdir).toHaveBeenCalledExactlyOnceWith('A/.cache?', false);
    await adapter.removePermanent('A', 'folder');
    expect([...hidden.keys()]).toEqual(['AB', 'AB/.item*']);
    expect(vault.trash).not.toHaveBeenCalled();
  });

  it('refuses a raw trash existence probe before any filesystem call', async () => {
    const { adapter, raw } = deletionFixture();
    for (const path of ['.trash', '.TRasH/Note.md']) await expect(adapter.pathExists(path)).rejects.toThrow();
    expect(raw.exists).not.toHaveBeenCalled();
    expect(raw.list).not.toHaveBeenCalled();
  });

  it('rejects ambiguous, traversing and protected paths before accessing them', async () => {
    const { adapter, vault, raw } = deletionFixture();
    await expect(adapter.removePermanent('', 'folder')).rejects.toThrow();
    await expect(adapter.removePermanent('../Other', 'file')).rejects.toThrow();
    for (const path of ['/', '/A', 'A/', 'A//B', 'A/./B', 'A/../B', 'A\\B', 'C:/A', 'A/\0B',
      '.trash', '.TRASH/.cache?/x', '_settings', '_SETTINGS/x']) {
      await expect(adapter.removePermanent(path, 'file')).rejects.toThrow();
    }
    expect(raw.list).not.toHaveBeenCalled();
    expect(raw.stat).not.toHaveBeenCalled();
    expect(raw.exists).not.toHaveBeenCalled();
    expect(raw.remove).not.toHaveBeenCalled();
    expect(raw.rmdir).not.toHaveBeenCalled();
    expect(vault.delete).not.toHaveBeenCalled();
  });

  it('sizes cleanup reads from the physical file even with a stale loaded stat', async () => {
    const { adapter, vault } = makeAdapter();
    await vault.create('Note.md', 'alpha');
    const size = 25 * 1024 * 1024;
    Object.assign(vault.adapter, { stat: async () => ({ type: 'file', mtime: 2, size }) });
    expect((await adapter.stat('Note.md', true))?.size).toBe(size);
    expect((await adapter.stat('Note.md'))?.size).toBe(5);
  });

  it('cleanup and permanent removal both reject a missing listing for a present intermediate component', async () => {
    const { adapter, raw, hidden } = deletionFixture();
    hidden.set('A', 'folder');
    raw.list.mockResolvedValue({ folders: [], files: [] });
    await expect(exactKind(adapter, 'A/Missing')).rejects.toThrow();
    await expect(adapter.removePermanent('A/Missing', 'file')).rejects.toThrow();
    expect(raw.remove).not.toHaveBeenCalled();
  });

  it('refuses aliases and unverified raw paths, even under a hidden folder', async () => {
    const { adapter, raw, hidden } = deletionFixture();
    hidden.set('A', 'folder');
    hidden.set('A/.raw?', 'folder');
    hidden.set('A/.raw?/file', 'file');
    raw.list.mockResolvedValueOnce({ folders: ['a'], files: [] });
    await expect(adapter.removePermanent('A/.raw?/file', 'file')).rejects.toThrow();
    const list = raw.list.getMockImplementation()!;
    raw.list.mockImplementation(async (path) => path === 'A' ? { folders: ['AB/.raw?'], files: [] } : list(path));
    await expect(adapter.listPath('A/.raw?')).rejects.toThrow();
    await expect(adapter.removePermanent('A/.raw?/file', 'file')).rejects.toThrow();
    expect(raw.list).not.toHaveBeenCalledWith('A/.raw?');
    expect(raw.remove).not.toHaveBeenCalled();
  });

  it('a changed kind or new occupant prevents directory removal', async () => {
    const { adapter, vault, raw, hidden } = deletionFixture();
    await vault.createFolder('A');
    await vault.create('Note.md', 'keep');
    await expect(adapter.removePermanent('Note.md', 'folder')).rejects.toThrow();
    await expect(adapter.removePermanent('A', 'file')).rejects.toThrow();
    expect(raw.rmdir).not.toHaveBeenCalled();
    expect(vault.delete).not.toHaveBeenCalled();
    const list = raw.list.getMockImplementation()!;
    raw.list.mockImplementation(async (path) => {
      const result = await list(path);
      if (path === 'A') hidden.set('A/.raced', 'file');
      return result;
    });
    await expect(adapter.removePermanent('A', 'folder')).rejects.toThrow('Unsafe rmdir');
    expect(raw.rmdir).toHaveBeenCalledExactlyOnceWith('A', false);
    expect(hidden.has('A/.raced')).toBe(true);
    expect(vault.getAbstractFileByPath('A')).toBeInstanceOf(TFolder);
    expect(vault.delete).not.toHaveBeenCalled();
    expect(vault.trash).not.toHaveBeenCalled();
  });

  it('does not delete through a stale index or report success while a removed folder is still indexed', async () => {
    const { adapter, vault, raw } = deletionFixture();
    const folder = await vault.createFolder('A');
    await vault.create('Note.md', 'keep');
    raw.stat.mockResolvedValueOnce({ type: 'folder' });
    await expect(adapter.removePermanent('Note.md', 'file')).rejects.toThrow();
    expect(vault.delete).not.toHaveBeenCalled();
    raw.rmdir.mockResolvedValueOnce(undefined);
    await expect(adapter.removePermanent('A', 'folder')).rejects.toThrow();
    expect(raw.rmdir).toHaveBeenCalledExactlyOnceWith('A', false);
    expect(vault.delete).not.toHaveBeenCalled();
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    await vault.delete(folder);
    expect(changes).toEqual([{ type: 'delete', path: 'A', kind: 'folder' }]);
  });

  it('keeps a late echo only for the physically removed folder while its index is stale', async () => {
    const { adapter, vault, raw, unindex } = deletionFixture();
    const folder = await vault.createFolder('A');
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    raw.rmdir.mockResolvedValueOnce(undefined);
    raw.exists.mockResolvedValueOnce(false);
    await expect(adapter.removePermanent(folder.path, 'folder')).rejects.toThrow('Vault path still indexed');
    await unindex(folder);
    expect(changes).toEqual([]);
    await vault.delete(await vault.createFolder(folder.path));
    expect(changes).toEqual([{ type: 'delete', path: 'A', kind: 'folder' }]);
  });

  it('joins overlapping file removals so a rejected duplicate cannot clear the first delete receipt', async () => {
    const { adapter, vault, unindex } = deletionFixture();
    const file = await vault.create('Note.md', 'shared');
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    const started = deferred<void>(), resume = deferred<void>();
    vi.mocked(vault.delete).mockImplementationOnce(async (target) => {
      started.resolve();
      await resume.promise;
      await unindex(target);
    }).mockRejectedValueOnce(new Error('Duplicate delete'));

    const first = adapter.removePermanent(file.path, 'file');
    await started.promise;
    const results = Promise.allSettled([first, adapter.removePermanent(file.path, 'file')]);
    await flush(); // Let any duplicate mutation reject and run its cleanup before the original emits.
    resume.resolve();
    const settled = await results;
    expect(changes).toEqual([{ type: 'delete', path: file.path, kind: 'file', permanentDeleteEcho: true }]);
    expect(vault.delete).toHaveBeenCalledExactlyOnceWith(file);
    expect(settled.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('shares verification even when another removal starts inside the first listing', async () => {
    const { adapter, vault, raw } = deletionFixture();
    const file = await vault.create('Note.md', 'shared');
    const list = raw.list.getMockImplementation()!;
    const started = deferred<void>();
    let joined!: Promise<void>;
    raw.list.mockImplementationOnce(async (parent) => {
      joined = adapter.removePermanent(file.path, 'file');
      started.resolve();
      return list(parent);
    });
    const original = adapter.removePermanent(file.path, 'file');
    await started.promise;
    await Promise.all([original, joined]);
    expect(raw.list).toHaveBeenCalledOnce();
    expect(vault.delete).toHaveBeenCalledExactlyOnceWith(file);
  });

  it('rejects a mismatched kind or placement without disturbing the pending folder deletion', async () => {
    const { adapter, vault, raw, unindex } = deletionFixture();
    const folder = await vault.createFolder('A');
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    raw.rmdir.mockImplementationOnce(async () => {
      await expect(adapter.removePermanent(folder.path, 'file')).rejects.toThrow();
      const verify = () => { throw new Error('Placement changed'); };
      await expect(adapter.removePermanent(folder.path, 'folder', { verify })).rejects.toThrow('Placement changed');
      await unindex(folder);
    });
    await adapter.removePermanent(folder.path, 'folder');
    expect(raw.rmdir).toHaveBeenCalledOnce();
    expect(changes).toEqual([{ type: 'delete', path: 'A', kind: 'folder', permanentDeleteEcho: true }]);
  });

  it('shares a failed index check with joiners and releases the object for a retry', async () => {
    const { adapter, vault, raw } = deletionFixture();
    const folder = await vault.createFolder('A');
    const checking = deferred<void>(), exists = deferred<boolean>();
    raw.rmdir.mockResolvedValueOnce(undefined);
    raw.exists.mockImplementationOnce(() => { checking.resolve(); return exists.promise; });
    const first = adapter.removePermanent(folder.path, 'folder');
    await checking.promise;
    const results = Promise.allSettled([first, adapter.removePermanent(folder.path, 'folder')]);
    await flush();
    const failure = new Error('Index check failed');
    exists.reject(failure);
    expect(await results).toEqual(Array(2).fill({ status: 'rejected', reason: failure }));
    expect(raw.rmdir).toHaveBeenCalledOnce();
    await adapter.removePermanent(folder.path, 'folder');
    expect(raw.rmdir).toHaveBeenCalledTimes(2);
    expect(vault.getAbstractFileByPath(folder.path)).toBeNull();
  });

  it('rejects an indexed file replaced during its physical check', async () => {
    const { adapter, vault, raw } = deletionFixture();
    const old = await vault.create('Note.md', 'old');
    raw.stat.mockImplementationOnce(async () => {
      await vault.rename(old, 'Moved.md');
      await vault.create('Note.md', 'replacement');
      return { type: 'file' };
    });
    await expect(adapter.removePermanent('Note.md', 'file')).rejects.toThrow();
    expect(await adapter.readText('Note.md')).toBe('replacement');
    expect(await adapter.readText('Moved.md')).toBe('old');
    expect(vault.delete).not.toHaveBeenCalled();
  });

  it('releases the verified object after a failed delete so its next deletion is genuine', async () => {
    const { adapter, vault } = deletionFixture();
    const file = await vault.create('Note.md', 'keep');
    const changes: unknown[] = [];
    adapter.onChange((change) => changes.push(change));
    vi.mocked(vault.delete).mockRejectedValueOnce(new Error('Storage unavailable'));
    await expect(adapter.removePermanent(file.path, 'file')).rejects.toThrow('Storage unavailable');
    await vault.delete(file);
    expect(changes).toEqual([{ type: 'delete', path: file.path, kind: 'file' }]);
  });

  it('propagates storage failures and leaves the original unindexed file in place', async () => {
    const { adapter, raw, hidden } = deletionFixture();
    hidden.set('.hidden', 'file');
    const failure = new Error('Storage unavailable');
    raw.list.mockRejectedValueOnce(failure);
    await expect(adapter.removePermanent('.hidden', 'file')).rejects.toBe(failure);
    expect(raw.remove).not.toHaveBeenCalled();
    raw.remove.mockRejectedValueOnce(failure);
    await expect(adapter.removePermanent('.hidden', 'file')).rejects.toBe(failure);
    expect(hidden.has('.hidden')).toBe(true);
  });

  it('reads binary files and replaces an existing file through modifyBinary', async () => {
    const { adapter, vault } = makeAdapter();
    const existing = await vault.createBinary('photo.png', Uint8Array.from([1, 2]).buffer);
    const createBinary = vi.spyOn(vault, 'createBinary');
    const modifyBinary = vi.spyOn(vault, 'modifyBinary');
    const replacement = Uint8Array.from([3, 4, 255]);

    await adapter.writeBinary('photo.png', replacement);

    expect(modifyBinary).toHaveBeenCalledOnce();
    expect(modifyBinary.mock.calls[0]?.[0]).toBe(existing);
    expect(new Uint8Array(modifyBinary.mock.calls[0]![1])).toEqual(replacement);
    expect(createBinary).not.toHaveBeenCalled();
    await expect(adapter.readBinary('photo.png')).resolves.toEqual(replacement);
  });

  it('lists files and folders, reads files, reports stats and exposes the real config dir', async () => {
    const { adapter, vault } = makeAdapter('_settings');
    await vault.createFolder('Folder');
    const file = await vault.create('Folder/Note.md', 'hello');
    file.stat.mtime = 42;

    expect(adapter.configDir).toBe('_settings');
    expect(await adapter.list()).toEqual([
      { path: 'Folder', kind: 'folder', mtime: 0, size: 0 },
      { path: 'Folder/Note.md', kind: 'file', mtime: 42, size: 5 },
    ]);
    expect(await adapter.readText('Folder/Note.md')).toBe('hello');
    expect(await adapter.stat('Folder/Note.md')).toEqual({ mtime: 42, size: 5 });
    expect(await adapter.stat('missing.md')).toBeNull();
  });

  it('uses the raw adapter only for exact hidden-path checks and listings', async () => {
    const { adapter, vault } = makeAdapter();
    const raw = {
      exists: vi.fn(async (path: string) => path === '.stfolder'),
      list: vi.fn(async () => ({ files: ['.Hidden.md.icloud'], folders: ['.stfolder'] })),
      read: vi.fn(async (path: string) => path === '.obsidian/core-plugins.json' ? '["sync"]' : ''),
    };
    Object.assign(vault, { adapter: raw });

    await expect(adapter.pathExists('.stfolder')).resolves.toBe(true);
    await expect(adapter.listPath('')).resolves.toEqual({
      files: ['.Hidden.md.icloud'],
      folders: ['.stfolder'],
    });
    await expect(adapter.readText('.obsidian/core-plugins.json')).resolves.toBe('["sync"]');

    expect(raw.exists).toHaveBeenCalledExactlyOnceWith('.stfolder');
    expect(raw.list).toHaveBeenCalledExactlyOnceWith('');
    expect(raw.read).toHaveBeenCalledExactlyOnceWith('.obsidian/core-plugins.json');
    expect(vault.getAllLoadedFiles()).toEqual([]);
  });

  it('creates folders idempotently and rejects a file in the requested folder path', async () => {
    const { adapter, vault } = makeAdapter();
    await adapter.createFolder('One/Two');
    await adapter.createFolder('One/Two');
    expect(vault.getAbstractFileByPath('One')).toBeInstanceOf(TFolder);
    expect(vault.getAbstractFileByPath('One/Two')).toBeInstanceOf(TFolder);

    await vault.create('File.md', 'text');
    await expect(adapter.createFolder('File.md/Child')).rejects.toThrow('File.md');
  });

  it('forwards all local vault changes and offrefs every listener on unsubscribe', async () => {
    const { adapter, vault } = makeAdapter();
    const file = await vault.create('Note.md', 'text');
    const changes: unknown[] = [];
    const offref = vi.spyOn(vault, 'offref');
    const unsubscribe = adapter.onChange((change) => changes.push(change));

    vault.trigger('create', file);
    vault.trigger('modify', file);
    vault.trigger('rename', file, 'Old.md');
    vault.trigger('delete', file);
    unsubscribe();
    unsubscribe();
    vault.trigger('modify', file);

    expect(changes).toEqual([
      { type: 'create', path: 'Note.md', kind: 'file' },
      { type: 'modify', path: 'Note.md', kind: 'file' },
      { type: 'rename', path: 'Note.md', oldPath: 'Old.md', kind: 'file' },
      { type: 'delete', path: 'Note.md', kind: 'file' },
    ]);
    expect(offref).toHaveBeenCalledTimes(4);
  });

  it('rejects text operations on folders and missing paths', async () => {
    const { adapter, vault } = makeAdapter();
    await vault.createFolder('Folder');

    await expect(adapter.readText('Folder')).rejects.toThrow('Folder');
    await expect(adapter.rename('missing.md', 'Other.md')).rejects.toThrow('missing.md');
    await expect(adapter.trash('missing.md')).rejects.toThrow('missing.md');
    expect(vault.getAbstractFileByPath('Folder')).not.toBeInstanceOf(TFile);
  });
});

describe('MemoryVault binary access', () => {
  it('refuses a directory reoccupied by a hidden child after an empty listing', async () => {
    const vault = new MemoryVault();
    await vault.createFolder('A');
    expect(await vault.listPath('A')).toEqual({ files: [], folders: [] });
    vault.addHiddenFile('A/.new', 'raced');
    await expect(vault.removePermanent('A', 'folder')).rejects.toThrow();
    expect(await vault.listPath('A')).toEqual({ files: ['A/.new'], folders: [] });
    expect(await vault.stat('A')).not.toBeNull();
  });

  it('keeps an unindexed directory and hidden child until each is explicitly removed', async () => {
    const vault = new MemoryVault({}, '.obsidian', { 'A/.raw/.hidden': 'keep' });
    await vault.createFolder('A');
    const changes: unknown[] = [];
    vault.onChange((change) => changes.push(change));
    expect((await vault.list()).map(({ path }) => path)).toEqual(['A']);
    await expect(vault.removePermanent('A/.raw', 'folder')).rejects.toThrow();
    expect(await vault.listPath('A/.raw')).toEqual({ files: ['A/.raw/.hidden'], folders: [] });
    await vault.removePermanent('A/.raw/.hidden', 'file');
    expect(await vault.listPath('A')).toEqual({ files: [], folders: ['A/.raw'] });
    await expect(vault.removePermanent('A', 'folder')).rejects.toThrow();
    await vault.removePermanent('A/.raw', 'folder');
    expect(changes).toEqual([]);
    await vault.removePermanent('A', 'folder');
    expect(changes).toEqual([{ type: 'delete', path: 'A', kind: 'folder', permanentDeleteEcho: true }]);
  });

  it('creates and replaces binary files while firing Obsidian-shaped events', async () => {
    const vault = new MemoryVault();
    const changes: unknown[] = [];
    vault.onChange((change) => changes.push(change));

    await vault.writeBinary('photo.png', Uint8Array.from([1, 2]));
    await expect(vault.readBinary('photo.png')).resolves.toEqual(Uint8Array.from([1, 2]));
    await vault.writeBinary('photo.png', Uint8Array.from([3, 4]));

    await expect(vault.readBinary('photo.png')).resolves.toEqual(Uint8Array.from([3, 4]));
    expect(changes).toEqual([
      { type: 'create', path: 'photo.png', kind: 'file' },
      { type: 'modify', path: 'photo.png', kind: 'file' },
    ]);
  });

  it('creates and deletes empty files while firing create and delete events', async () => {
    const vault = new MemoryVault({ 'Existing.bin': 'content' });
    const changes: unknown[] = [];
    vault.onChange((change) => changes.push(change));

    await expect(vault.createEmptyFile('Existing.bin')).resolves.toBe(false);
    await expect(vault.createEmptyFile('Placeholder.bin')).resolves.toBe(true);
    await expect(vault.createEmptyFile('Placeholder.bin')).resolves.toBe(false);
    await expect(vault.readBinary('Placeholder.bin')).resolves.toEqual(new Uint8Array());
    await vault.deleteFile('Placeholder.bin');

    await expect(vault.stat('Placeholder.bin')).resolves.toBeNull();
    expect(changes).toEqual([
      { type: 'create', path: 'Placeholder.bin', kind: 'file' },
      { type: 'delete', path: 'Placeholder.bin', kind: 'file' },
    ]);
  });
});
