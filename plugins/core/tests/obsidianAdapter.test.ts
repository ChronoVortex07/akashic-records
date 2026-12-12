import type { App } from 'obsidian';
import { TFile, TFolder, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import { ObsidianVaultAdapter } from '../src/sync/obsidianAdapter';
import { MemoryVault } from './memoryVault';

const makeAdapter = (configDir = '.obsidian') => {
  const vault = new Vault();
  vault.configDir = configDir;
  const fileManager = { renameFile: vi.fn() };
  const app = { vault, fileManager } as unknown as App;
  return { adapter: new ObsidianVaultAdapter(app), fileManager, vault };
};

describe('ObsidianVaultAdapter', () => {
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
