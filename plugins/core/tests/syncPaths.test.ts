import { describe, expect, it } from 'vitest';

import { childPath, classify, conflictCopyPath, PathIndex } from '../src/sync/paths';
import { MemoryVault } from './memoryVault';

describe('sync path mapping', () => {
  it('maps NFD, NFC and case variants to the same node without crossing segment counts', () => {
    const index = new PathIndex();
    index.set('node-1', 'Caf\u00e9/Note.md');

    expect(index.byPath('cafe\u0301/nOtE.MD')).toBe('node-1');
    expect(index.byPath('Caf\u00e9')).toBeNull();
    expect(index.byPath('Prefix/Caf\u00e9/Note.md')).toBeNull();
    expect(index.byId('node-1')).toBe('Caf\u00e9/Note.md');
  });

  it('updates both sides of the index when a node moves or is deleted', () => {
    const index = new PathIndex([['node-1', 'Old.md']]);

    index.set('node-1', 'New.md');
    expect(index.byPath('old.md')).toBeNull();
    expect(index.byPath('new.md')).toBe('node-1');

    index.delete('node-1');
    expect(index.byId('node-1')).toBeNull();
    expect(index.byPath('New.md')).toBeNull();
  });

  it.each(['..', 'a/b', '/absolute', 'a\\b'])('refuses the unsafe child name %j', (name) => {
    expect(childPath('Folder', name)).toBeNull();
  });

  it('refuses an unsafe parent and joins valid vault-relative paths', () => {
    expect(childPath('..', 'Note.md')).toBeNull();
    expect(childPath('/outside', 'Note.md')).toBeNull();
    expect(childPath('Folder/../outside', 'Note.md')).toBeNull();
    expect(childPath('', 'Note.md')).toBe('Note.md');
    expect(childPath('Folder', 'Note.md')).toBe('Folder/Note.md');
  });

  it('classifies the configured root config directory instead of assuming .obsidian', () => {
    expect(classify('_settings/plugins/example/data.json', 'file', '_settings')).toBe('excluded');
    expect(classify('_settings', 'folder', '_settings')).toBe('excluded');
    expect(classify('settings/config/plugin/data.json', 'file', 'settings/config')).toBe('excluded');
    expect(classify('.obsidian/Note.md', 'file', '_settings')).toBe('note');
  });

  it('compares root exclusions by shared name identity and keeps them root-only', () => {
    expect(classify('.TRASH/deleted.md', 'file', '.obsidian')).toBe('excluded');
    expect(classify('.Trash', 'folder', '.obsidian')).toBe('excluded');
    expect(classify('akashic records backups/copy.md', 'file', '.obsidian')).toBe('excluded');
    expect(classify('Projects/.trash/kept.md', 'file', '.obsidian')).toBe('note');
    expect(classify('Projects/Akashic Records backups/kept.md', 'file', '.obsidian')).toBe('note');
  });

  it('compares every config path segment through shared name identity', () => {
    expect(classify('SYSTEM/Cafe\u0301 Settings/plugin/data.json', 'file', 'system/Caf\u00e9 Settings')).toBe(
      'excluded',
    );
  });

  it('classifies files and folders from the actual entry kind', () => {
    expect(classify('attachments/photo.png', 'file', '.obsidian')).toBe('file');
    expect(classify('LICENSE', 'file', '.obsidian')).toBe('file');
    expect(classify('Research.v2', 'folder', '.obsidian')).toBe('folder');
    expect(classify('Notes.md', 'folder', '.obsidian')).toBe('folder');
    expect(classify('Notes.md/inner.md', 'file', '.obsidian')).toBe('note');
    expect(classify('bad:name/Note.md', 'file', '.obsidian')).toBe('not-synced');
    expect(classify('Projects', 'folder', '.obsidian')).toBe('folder');
    expect(classify('Projects/Note.md', 'file', '.obsidian')).toBe('note');
  });

  it.each([
    ['photo.png', 'photo (from iPad).png'],
    ['.env', '.env (from iPad)'],
    ['Note.md', 'Note (from iPad).md'],
  ])('keeps the extension when making a conflict copy of %s', (path, expected) => {
    expect(conflictCopyPath(path, 'iPad', 1)).toBe(expected);
  });

  it('shortens a maximum-length name without dropping its extension', () => {
    const path = `${'a'.repeat(251)}.png`;

    const conflict = conflictCopyPath(path, 'iPad', 1);

    expect(conflict.endsWith('.png')).toBe(true);
    expect(classify(conflict, 'file', '.obsidian')).toBe('file');
  });
});

describe('MemoryVault', () => {
  it('implements the adapter seam with deterministic contents and a call log', async () => {
    const vault = new MemoryVault({ 'Folder/Note.md': 'hello' }, '_settings');

    expect(vault.configDir).toBe('_settings');
    expect(await vault.readText('Folder/Note.md')).toBe('hello');
    expect(await vault.list()).toEqual([
      { path: 'Folder', kind: 'folder', mtime: 0, size: 0 },
      { path: 'Folder/Note.md', kind: 'file', mtime: 1, size: 5 },
    ]);

    await vault.writeText('New/Nested.md', 'world');
    await vault.rename('New/Nested.md', 'New/Renamed.md');
    expect(await vault.stat('New/Renamed.md')).toEqual({ mtime: 3, size: 5 });
    await vault.trash('New/Renamed.md');
    expect(await vault.stat('New/Renamed.md')).toBeNull();
    expect(vault.calls.map((call) => call.method)).toEqual([
      'readText', 'list', 'writeText', 'rename', 'stat', 'trash', 'stat',
    ]);
  });

  it('emits changes only when asked and releases listeners', async () => {
    const vault = new MemoryVault();
    const changes: string[] = [];
    const unsubscribe = vault.onChange((change) => changes.push(`${change.type}:${change.path}`));

    await vault.writeText('Note.md', 'local write');
    expect(changes).toEqual([]);
    vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
    unsubscribe();
    unsubscribe();
    vault.emit({ type: 'delete', path: 'Note.md', kind: 'file' });

    expect(changes).toEqual(['modify:Note.md']);
  });
});
