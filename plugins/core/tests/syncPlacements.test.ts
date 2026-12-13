import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import type { FakeEl } from './stubs/obsidian';

import { PlacedRootAdapter } from '../src/sync/placedAdapter';
import { PlacementIndex } from '../src/sync/placements';
import { classify, isAlwaysLocal } from '../src/sync/paths';
import type { RootRecord } from '../src/sync/registry';
import { removeSyncedEntries } from '../src/sync/tree';
import { MemoryVault } from './memoryVault';
import { deferred } from './helpers';

const FIRST = '11111111111111111111111111111111';
const SECOND = '22222222222222222222222222222222';
const FILE = '33333333333333333333333333333333';

function root(
  rootId: string,
  path: string,
  overrides: Partial<RootRecord> = {},
): RootRecord {
  return {
    rootId,
    name: path.split('/').at(-1) || 'Vault',
    kind: 'folder',
    role: 'owner',
    ownerName: 'Me',
    storeName: `akashic-records-sync:install:${rootId}`,
    path,
    state: 'active',
    ...overrides,
  };
}

describe('placement index', () => {
  it('the parent adapter can rename a mount top but cannot read or write its content', async () => {
    const parent = root(FIRST, 'A');
    const nested = root(SECOND, 'A/Shared.md', { kind: 'file', mount: { parentRootId: FIRST, mountNodeId: FILE } });
    const vault = new MemoryVault({ 'A/Shared.md': 'private bytes' });
    const index = new PlacementIndex([parent, nested], new Map(), '.obsidian');
    const adapter = new PlacedRootAdapter(vault, parent, index);
    expect(await adapter.list()).toEqual([]);
    await expect(adapter.readText('Shared.md')).rejects.toThrow('Path is outside this root');
    expect(() => adapter.writeText('Shared.md', 'wrong owner')).toThrow('Path is outside this root');
    await adapter.trash('Shared.md');
    expect(await vault.readText('A/Shared.md')).toBe('private bytes');
    await adapter.rename('Shared.md', 'Renamed.md');
    expect(await vault.readText('A/Renamed.md')).toBe('private bytes');
  });

  it('a nested root is never offered on its own while its parent is visible', async () => {
    const outer = { id: FIRST, name: 'Outer', kind: 'folder' as const, role: 'owner' as const,
      ownerName: 'Owner', parent: null, leadRootId: null };
    const addRoots = vi.fn(async () => undefined);
    const modal = new AddRootsModal({} as App, [outer, { ...outer, id: SECOND, name: 'Nested',
      parent: { rootId: FIRST, mountNodeId: FILE } }], true, { addRoots, setAutoAdd: async () => undefined });
    modal.onOpen();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.map(({ nameEl }) => nameEl.text)).toEqual(['Outer', 'Add new items automatically', '']);
    (content.settings.at(-1)!.controls[1] as unknown as { handler: () => void }).handler();
    await Promise.resolve();
    expect(addRoots).toHaveBeenCalledExactlyOnceWith([FIRST]);
  });

  it('an include exempts only its own root and exact reservation, retaining nested exclusions', () => {
    const records = [root(FIRST, 'Physics'), root(SECOND, 'Physics/Private/OtherRoot')];
    const pending = [{ rootId: FIRST, rel: 'Private', including: true as const }];
    const index = new PlacementIndex(records, new Map(), '.obsidian',
      ['Physics/Private', 'Physics/Private/Nested', 'Physics/PrivateOther'], undefined, pending);
    expect(index.resolve('Physics/private/Note.md')).toEqual({ rootId: FIRST, rel: 'private/Note.md' });
    expect(index.resolve('Physics/Private/Nested/secret.bin')).toBeNull();
    expect(index.resolve('Physics/Private/OtherRoot/secret.bin')).toBeNull();
    expect(index.resolve('Physics/PrivateOther/secret.bin')).toBeNull();
    const otherAccount = new PlacementIndex(records, new Map(), '.obsidian', ['Physics/Private']);
    expect(otherAccount.resolve('Physics/Private/Note.md')).toBeNull();
  });

  it('pending includes remain rename boundaries independently of reservations and exclusions', () => {
    const index = new PlacementIndex([root(FIRST, 'Physics')], new Map(), '.obsidian', [], undefined,
      [{ rootId: FIRST, rel: 'Private/Folder', including: true }]);
    expect(index.hasBoundariesWithin('Physics/Private')).toBe(true);
    expect(index.hasBoundariesWithin('Physics/Private/Folder')).toBe(true);
    expect(index.hasBoundariesWithin('Physics/Other')).toBe(false);
  });

  it('localItemAt matches only the recorded item', () => {
    const index = new PlacementIndex([root(FIRST, 'Physics')], new Map([[FIRST, ['Private']]]), '.obsidian');
    expect(index.localItemAt('Physics/Private')).toEqual({ rootId: FIRST, rel: 'Private' });
    expect(index.localItemAt('Physics/private')).toEqual({ rootId: FIRST, rel: 'Private' });
    expect(index.localItemAt('Physics/Private/a.md')).toBeNull();
    expect(index.localItemAt('Physics/Other')).toBeNull();
    expect(index.localItemAt('Physics')).toBeNull();
  });

  it('resolve picks the innermost placement', () => {
    const index = new PlacementIndex([
      root(FIRST, ''),
      root(SECOND, 'Projects/Shared'),
    ], new Map(), '.obsidian');

    expect(index.resolve('Projects/Own.md')).toEqual({ rootId: FIRST, rel: 'Projects/Own.md' });
    expect(index.resolve('Projects/Shared/Inside.md')).toEqual({ rootId: SECOND, rel: 'Inside.md' });
    expect(index.resolve('Projects/Shared')).toEqual({ rootId: SECOND, rel: '' });
  });

  it('exposes a root display name independently of its placement path', () => {
    const index = new PlacementIndex([
      root(FIRST, '', { name: 'My knowledge base' }),
    ], new Map(), '.obsidian');

    expect(index.rootName(FIRST)).toBe('My knowledge base');
  });

  it('local items and Shared with me resolve to null', () => {
    const index = new PlacementIndex(
      [root(FIRST, '')],
      new Map([[FIRST, ['Local folder']]]),
      '.obsidian',
    );

    expect(index.resolve('Local folder')).toBeNull();
    expect(index.resolve('local folder/Note.md')).toBeNull();
    expect(index.resolve('Shared with me')).toBeNull();
    expect(index.resolve('.OBSIDIAN/plugins/example/data.json')).toBeNull();
    expect(index.resolve('.Trash/Deleted.md')).toBeNull();
    expect(index.resolve('Akashic Records backups/backup.json')).toBeNull();
    expect(isAlwaysLocal('Shared with me/Alex · Notes/Note.md', '.obsidian')).toBe(false);
  });

  it('case-folded placement match', () => {
    const index = new PlacementIndex([root(FIRST, 'Notes')], new Map(), '.obsidian');

    expect(index.resolve('notes/Today.md')).toEqual({ rootId: FIRST, rel: 'Today.md' });
    expect(index.resolve('NOTES')).toEqual({ rootId: FIRST, rel: '' });
  });

  it('translations round-trip for 200 random paths', () => {
    const index = new PlacementIndex([root(FIRST, 'Akashic')], new Map(), '.obsidian');
    let state = 0x1234_5678;
    const random = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };

    for (let count = 0; count < 200; count += 1) {
      const depth = random() % 5 + 1;
      const parts = Array.from({ length: depth }, (_unused, index) =>
        `segment-${index}-${random().toString(16)}`);
      if (count % 3 === 0) parts[parts.length - 1] += '.md';
      const rel = parts.join('/');

      expect(index.resolve(index.toVault(FIRST, rel))).toEqual({ rootId: FIRST, rel });
    }
  });
});

describe('placed root adapter', () => {
  it('removes an exact non-syncable child and empty directory beside a protected placement', async () => {
    const parent = root(FIRST, 'A');
    const adjacent = root(SECOND, 'A/Adjacent');
    const mount = root(FILE, 'A/File.md', { kind: 'file', mount: { parentRootId: FIRST, mountNodeId: SECOND } });
    const index = new PlacementIndex([parent, adjacent, mount], new Map([[FIRST, ['Private']]]), '.obsidian', ['A/Reserved']);
    const child = '.cache?/.item*';
    const protectedPaths = ['Adjacent', 'File.md', 'Private', 'Reserved'];
    const vault = new MemoryVault({}, '.obsidian', {
      [`A/${child}`]: 'remove', [`AB/${child}`]: 'keep',
      ...Object.fromEntries(protectedPaths.map((path) => [`A/${path}/${child}`, 'keep'])),
    });
    const adapter = new PlacedRootAdapter(vault, parent, index);
    for (const path of [...protectedPaths, '../AB', '.cache?/../Adjacent']) {
      await expect(adapter.removePermanent(`${path}/${child}`, 'file')).rejects.toThrow();
    }
    expect(vault.calls.filter(({ method }) => method === 'removePermanent')).toEqual([]);
    await expect(adapter.removePermanent('.cache?', 'folder')).rejects.toThrow('Folder is not empty');
    await adapter.removePermanent(child, 'file');
    expect(await adapter.pathExists('.cache?')).toBe(true);
    await adapter.removePermanent('.cache?', 'folder');
    expect(await vault.pathExists('A/.cache?')).toBe(false);
    expect(await vault.readText(`AB/${child}`)).toBe('keep');
    for (const path of protectedPaths) expect(await vault.readText(`A/${path}/${child}`)).toBe('keep');
  });

  it('lists physical names through owned ancestors without exposing another placement', async () => {
    const parent = root(FIRST, 'A');
    const index = new PlacementIndex([parent, root(SECOND, 'A/Adjacent')], new Map(), '.obsidian');
    const vault = new MemoryVault({}, '.obsidian', {
      'A/.cache?/.item*': 'own', 'A/Adjacent/.cache?/.item*': 'keep',
    });
    const adapter = new PlacedRootAdapter(vault, parent, index);
    expect(await adapter.listPath('')).toEqual({ files: [], folders: ['.cache?'] });
    expect(await adapter.listPath('.cache?')).toEqual({ files: ['.cache?/.item*'], folders: [] });
    expect(await adapter.listPath('Adjacent/.cache?')).toEqual({ files: [], folders: [] });
    expect(await adapter.pathExists('Adjacent/.cache?/.item*')).toBe(false);
    expect(await adapter.pathExists('.cache?/.item*')).toBe(true);
    expect(await adapter.list()).toEqual([]);
    await expect(adapter.readText('.cache?/.item*')).rejects.toThrow('Path is outside this root');
  });

  it('rechecks ownership if a hidden child gains a protected ancestor during verification', async () => {
    const parent = root(FIRST, 'A');
    const child = 'Sub/.cache?/.item*';
    const vault = new MemoryVault({}, '.obsidian', { [`A/${child}`]: 'keep' });
    let index = new PlacementIndex([parent], new Map(), '.obsidian');
    const adapter = new PlacedRootAdapter(vault, parent, () => index);
    const remove = vault.removePermanent.bind(vault);
    vi.spyOn(vault, 'removePermanent').mockImplementationOnce((...args) => {
      index = new PlacementIndex([parent, root(SECOND, 'A/Sub')], new Map(), '.obsidian');
      return remove(...args);
    });
    await expect(adapter.removePermanent(child, 'file')).rejects.toThrow('Unverified root placement');
    expect(await vault.readText(`A/${child}`)).toBe('keep');
  });

  it('a placed delete cannot cross its mount or placement', async () => {
    const parent = root(FIRST, 'A');
    const mount = root(SECOND, 'A/Mount', { mount: { parentRootId: FIRST, mountNodeId: FILE } });
    const nested = root(FILE, 'A/Other/Placed');
    const index = new PlacementIndex([parent, mount, nested], new Map([[FIRST, ['Private']]]), '.obsidian');
    const vault = new MemoryVault({
      'A/Own.md': 'remove', 'AB/Own.md': 'keep', 'A/Mount/x': 'keep', 'A/Private/x': 'keep',
    }, '.obsidian', { 'A/Folder/.hidden': 'hidden' });
    const adapter = new PlacedRootAdapter(vault, parent, index);
    await vault.createFolder('A/Other');
    for (const path of ['', 'Mount', 'Mount/x', 'Other/Placed', 'Other', 'Private/x', '../AB/Own.md', '/Own.md']) {
      await expect(adapter.removePermanent(path, path.includes('/') ? 'file' : 'folder')).rejects.toThrow();
    }
    expect(vault.calls.filter(({ method }) => method === 'removePermanent')).toEqual([]);
    await expect(adapter.removePermanent('Folder', 'folder')).rejects.toThrow();
    await adapter.removePermanent('Folder/.hidden', 'file');
    await adapter.removePermanent('Folder', 'folder');
    await adapter.removePermanent('Own.md', 'file');
    expect(vault.calls).toContainEqual({ method: 'removePermanent', path: 'A/Own.md', kind: 'file' });
    expect(await vault.pathExists('A/Own.md')).toBe(false);
    expect(await vault.readText('AB/Own.md')).toBe('keep');
    expect(await vault.readText('A/Mount/x')).toBe('keep');
    expect(await vault.readText('A/Private/x')).toBe('keep');
    expect(vault.calls.some(({ method }) => method === 'trash' || method === 'deleteFile')).toBe(false);
  });

  it('a placed delete cannot follow a placement move during verification', async () => {
    let record = root(FIRST, 'Before');
    const vault = new MemoryVault({ 'Before/Note.md': 'old', 'After/Note.md': 'new' });
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined,
      async () => { record = root(FIRST, 'After'); });
    await expect(adapter.removePermanent('Note.md', 'file')).rejects.toThrow();
    expect(await vault.readText('Before/Note.md')).toBe('old');
    expect(await vault.readText('After/Note.md')).toBe('new');
  });

  it('keeps descendants protected when a file mount has become a directory on disk', async () => {
    const parent = root(FIRST, 'A');
    const mount = root(SECOND, 'A/File.md', { kind: 'file', mount: { parentRootId: FIRST, mountNodeId: FILE } });
    const vault = new MemoryVault({ 'A/File.md/child': 'keep' });
    const adapter = new PlacedRootAdapter(vault, parent, new PlacementIndex([parent, mount], new Map(), '.obsidian'));
    await expect(adapter.removePermanent('File.md/child', 'file')).rejects.toThrow();
    expect(await vault.readText('A/File.md/child')).toBe('keep');
  });

  it('checks both the recorded placement and live boundaries at the point of removal', async () => {
    const record = root(FIRST, 'A');
    const vault = new MemoryVault({ 'A/Note.md': 'keep', 'B/Note.md': 'keep' });
    let index = new PlacementIndex([root(FIRST, 'B')], new Map(), '.obsidian');
    const adapter = new PlacedRootAdapter(vault, record, () => index);
    await expect(adapter.removePermanent('Note.md', 'file')).rejects.toThrow();
    index = new PlacementIndex([record], new Map(), '.obsidian');
    const remove = vault.removePermanent.bind(vault);
    vi.spyOn(vault, 'removePermanent').mockImplementationOnce((...args) => {
      index = new PlacementIndex([record, root(SECOND, 'A/Note.md', { kind: 'file' })], new Map(), '.obsidian');
      return remove(...args);
    });
    await expect(adapter.removePermanent('Note.md', 'file')).rejects.toThrow();
    expect(await vault.readText('A/Note.md')).toBe('keep');
    expect(await vault.readText('B/Note.md')).toBe('keep');
  });

  it('skips listing an absent placement but surfaces errors listing an existing one', async () => {
    const record = root(FIRST, 'Shared with me/Owner · templates');
    const vault = new MemoryVault();
    const list = vi.spyOn(vault, 'listPath').mockRejectedValue(new Error('Directory unreadable'));
    const adapter = new PlacedRootAdapter(vault, record, new PlacementIndex([record], new Map(), '.obsidian'));
    expect(await adapter.listPath('')).toEqual({ files: [], folders: [] });
    expect(list).not.toHaveBeenCalled();
    await vault.createFolder(record.path);
    await expect(adapter.listPath('')).rejects.toThrow('Directory unreadable');
  });

  it.each(['readText', 'readBinary', 'stat', 'pathExists', 'listPath', 'list'] as const)(
    'Z1 re-resolves %s once after a placement publication', async (method) => {
      let record = root(FIRST, 'Before');
      const vault = new MemoryVault({ 'Before/Note.md': 'kept' });
      const published = deferred<void>(), attempted = deferred<void>();
      const adapter = new PlacedRootAdapter(vault, () => record,
        () => new PlacementIndex([record], new Map(), '.obsidian'), undefined,
        () => { attempted.resolve(); return published.promise; });
      await vault.rename('Before', 'After');
      const access = vi.spyOn(vault, method);
      const reading = (method === 'list' ? adapter.list() : method === 'listPath' ? adapter.listPath('')
        : adapter[method]('Note.md')).then((value) => ({ value }), (error: unknown) => ({ error }));
      await attempted.promise;
      record = { ...record, path: 'After' };
      published.resolve();
      const expected = {
        readText: 'kept', readBinary: new TextEncoder().encode('kept'), stat: { mtime: expect.any(Number), size: 4 },
        pathExists: true, listPath: { files: ['Note.md'], folders: [] },
        list: [{ path: 'Note.md', kind: 'file', mtime: expect.any(Number), size: 4 }],
      };
      expect(await reading).toEqual({ value: expected[method] });
      // The old directory is absent, so only the retry actually lists a directory.
      if (method === 'listPath') expect(access.mock.calls).toEqual([['After']]);
      else expect(access).toHaveBeenCalledTimes(2);
      access.mockRestore();
    });

  it('Z1 preserves a read error when placement did not change', async () => {
    const record = root(FIRST, 'Work');
    const vault = new MemoryVault();
    const read = vi.spyOn(vault, 'readText');
    const adapter = new PlacedRootAdapter(vault, record, new PlacementIndex([record], new Map(), '.obsidian'));
    await expect(adapter.readText('Missing.md')).rejects.toThrow('Expected a file');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('Z1 propagates a missing read after its one placement retry', async () => {
    let record = root(FIRST, 'Before');
    const vault = new MemoryVault();
    const read = vi.spyOn(vault, 'readText');
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined,
      async () => { record = { ...record, path: 'After' }; });
    await expect(adapter.readText('Missing.md')).rejects.toThrow('Expected a file');
    expect(read.mock.calls).toEqual([['Before/Missing.md'], ['After/Missing.md']]);
  });

  it('Z1 rejects absence if placement moves again during the retry', async () => {
    let record = root(FIRST, 'Before');
    const vault = new MemoryVault();
    const stat = vi.spyOn(vault, 'stat');
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined,
      async () => { record = { ...record, path: record.path === 'Before' ? 'After' : 'Again' }; });
    await expect(adapter.stat('Note.md')).rejects.toThrow('Root placement changed during read');
    expect(stat.mock.calls).toEqual([['Before/Note.md'], ['After/Note.md']]);
  });

  it('Z1 re-resolves a missed read even when placement moves back to its original path', async () => {
    let record = root(FIRST, 'Before');
    const vault = new MemoryVault({ 'Before/Note.md': 'kept' });
    await vault.rename('Before', 'Away');
    const stat = vi.spyOn(vault, 'stat');
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined, async () => {
        if (await vault.pathExists('Away')) {
          await vault.rename('Away', 'Before');
          record = { ...record };
        }
      });
    await expect(adapter.stat('Note.md')).resolves.toMatchObject({ size: 4 });
    expect(stat).toHaveBeenCalledTimes(2);
  });

  it('Z1 propagates publication failure instead of returning a transient absence', async () => {
    let record = root(FIRST, 'Before');
    const vault = new MemoryVault();
    const stat = vi.spyOn(vault, 'stat');
    let waiting = true;
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined, async () => {
        if (waiting) {
          waiting = false;
          record = { ...record, path: 'After' };
          throw new Error('publication failed');
        }
      });
    await expect(adapter.stat('Note.md')).rejects.toThrow('publication failed');
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('Z1 does not confuse metadata publication with another placement move during retry', async () => {
    let record = root(FIRST, 'Before'), version = 0;
    const vault = new MemoryVault({ 'After/Note.md': 'kept' });
    const adapter = new PlacedRootAdapter(vault, () => record,
      () => new PlacementIndex([record], new Map(), '.obsidian'), undefined, async () => {
        if (version === 0) { record = { ...record, path: 'After' }; version++; }
        else record = { ...record, ownerName: 'Updated' };
      }, () => version);
    await expect(adapter.readText('Note.md')).resolves.toBe('kept');
    expect(vault.calls.filter(({ method }) => method === 'readText')).toEqual([
      { method: 'readText', path: 'Before/Note.md' }, { method: 'readText', path: 'After/Note.md' },
    ]);
  });

  it.each(['permanent', 'trash'] as const)('removal handles tracked disk entries missing from the loaded index (%s)', async (mode) => {
    const record = root(FIRST, 'Work');
    const vault = new MemoryVault({}, '.obsidian', { 'Work/Assets/doc.pdf': 'shared' });
    const adapter = new PlacedRootAdapter(vault, record, new PlacementIndex([record], new Map(), '.obsidian'));
    const folder = { id: FIRST, parentId: null, name: 'Assets', kind: 'folder' as const, revision: 1,
      path: 'Assets', syncedSha256: null, mtime: 0, size: 0 };
    const remove = () => removeSyncedEntries(adapter, [folder, { ...folder, id: FILE, parentId: FIRST, name: 'doc.pdf',
      kind: 'file', path: 'Assets/doc.pdf' }], mode);
    if (mode === 'trash') {
      await expect(remove()).rejects.toThrow();
      expect(await vault.readText('Work/Assets/doc.pdf')).toBe('shared');
      expect(vault.calls.some((call) => call.method === 'trash')).toBe(false);
      vault.indexHiddenFile('Work/Assets/doc.pdf');
    }
    await remove();
    if (mode === 'trash') expect(vault.calls).toContainEqual({ method: 'trash', path: 'Work/Assets/doc.pdf' });
    expect(await vault.pathExists('Work/Assets/doc.pdf')).toBe(false);
    expect(await vault.pathExists('Work/Assets')).toBe(false);
  });

  it.each([
    ['Make local', 'trash'], ['Make local', 'permanent'], ['child placement', 'trash'], ['child placement', 'permanent'],
  ] as const)('P2a F6 cleanup preserves physically nonempty folders containing %s (%s)', async (boundary, mode) => {
    const records = [root(FIRST, 'Work')];
    if (boundary === 'child placement') records.push(root(SECOND, 'Work/Projects/Private'));
    const index = new PlacementIndex(records,
      new Map([[FIRST, boundary === 'Make local' ? ['Projects/Private'] : []]]), '.obsidian');
    const vault = new MemoryVault({ 'Work/Projects/Private/secret.pdf': 'private bytes' });
    const adapter = new PlacedRootAdapter(vault, records[0]!, index);
    await removeSyncedEntries(adapter, [{ id: FILE, parentId: null, name: 'Projects',
      kind: 'folder', revision: 1, path: 'Projects', syncedSha256: null, mtime: 0, size: 0 }], mode);

    expect(await vault.readText('Work/Projects/Private/secret.pdf')).toBe('private bytes');
    expect(vault.calls).not.toContainEqual({ method: 'trash', path: 'Work/Projects' });
    await vault.createFolder('Work/Empty');
    await removeSyncedEntries(adapter, [{ id: FILE, parentId: null, name: 'Empty',
      kind: 'folder', revision: 1, path: 'Empty', syncedSha256: null, mtime: 0, size: 0 }], mode);
    expect(vault.calls).toContainEqual(mode === 'trash' ? { method: 'trash', path: 'Work/Empty' }
      : { method: 'removePermanent', path: 'Work/Empty', kind: 'folder' });
    expect(await vault.pathExists('Work/Empty')).toBe(false);
  });

  it('placed adapter never lists a nested placement or a local sibling', async () => {
    const records = [
      root(FIRST, 'Akashic'),
      root(SECOND, 'Akashic/Nested'),
    ];
    const index = new PlacementIndex(
      records,
      new Map([[FIRST, ['Local']]]),
      '.obsidian',
    );
    const vault = new MemoryVault({
      'Akashic/Own.md': 'own',
      'Akashic/Nested/Secret.md': 'secret',
      'Akashic/Local/Private.md': 'private',
      'Sibling.md': 'local sibling',
    });
    const adapter = new PlacedRootAdapter(vault, records[0]!, index);

    expect(await adapter.list()).toEqual([
      { path: 'Own.md', kind: 'file', mtime: expect.any(Number), size: 3 },
    ]);
    expect(await adapter.listPath('')).toEqual({ files: ['Own.md'], folders: [] });
  });

  it('file root maps its node to the placement path independently of its display name', async () => {
    const record = root(FILE, 'Inbox/Placed.md', { kind: 'file', name: 'Display.md' });
    const index = new PlacementIndex([record], new Map(), '.obsidian', [], () => ({ id: FIRST, path: 'Original.md' }));
    const vault = new MemoryVault({ 'Inbox/Placed.md': 'text' });
    const adapter = new PlacedRootAdapter(vault, record, index);

    expect(index.resolve('Inbox/Placed.md')).toEqual({ rootId: FILE, rel: 'Original.md' });
    expect(index.toVault(FILE, 'Original.md')).toBe('Inbox/Placed.md');
    expect(await adapter.list()).toEqual([
      { path: 'Original.md', kind: 'file', mtime: 1, size: 4 },
    ]);
    expect(await adapter.listPath('')).toEqual({ files: ['Original.md'], folders: [] });
    await expect(adapter.readText('Original.md')).resolves.toBe('text');
    expect(vault.calls.at(-1)).toEqual({ method: 'readText', path: 'Inbox/Placed.md' });
  });

  it('translates reads, writes and changes without exposing another root', async () => {
    const records = [root(FIRST, 'Akashic'), root(SECOND, 'Akashic/Nested')];
    const index = new PlacementIndex(records, new Map(), '.obsidian');
    const vault = new MemoryVault({ 'Akashic/Note.md': 'old', 'Akashic/Nested/Other.md': 'other' });
    const adapter = new PlacedRootAdapter(vault, records[0]!, index);
    const changes: unknown[] = [];
    const off = adapter.onChange((change) => changes.push(change));

    await adapter.writeText('Note.md', 'new');
    vault.emit({ type: 'modify', path: 'Akashic/Note.md', kind: 'file' });
    vault.emit({ type: 'modify', path: 'Akashic/Nested/Other.md', kind: 'file' });

    expect(await vault.readText('Akashic/Note.md')).toBe('new');
    expect(changes).toEqual([{ type: 'modify', path: 'Note.md', kind: 'file' }]);
    off();
  });

  it('does not treat vault-top local names as special inside a placed root', async () => {
    const record = root(FIRST, 'Akashic');
    const index = new PlacementIndex([record], new Map(), '.obsidian');
    const vault = new MemoryVault({
      'Akashic/.trash/Kept.md': 'kept',
      'Akashic/Akashic Records backups/Kept.md': 'kept',
    });
    const adapter = new PlacedRootAdapter(vault, record, index);

    expect((await adapter.list()).filter(({ kind }) => kind === 'file').map(({ path }) => path)).toEqual([
      '.trash/Kept.md',
      'Akashic Records backups/Kept.md',
    ]);
    expect(classify('.trash/Kept.md', 'file', adapter.configDir)).toBe('note');
    expect(classify('Akashic Records backups/Kept.md', 'file', adapter.configDir)).toBe('note');
  });

  it('folder renames emit child-path events like Obsidian', async () => {
    const vault = new MemoryVault({ 'Before/Child.md': 'child', 'Before/Sub/Deep.md': 'deep' });
    const changes: unknown[] = [];
    vault.onChange((change) => changes.push(change));

    await vault.renameFolderFromVault('Before', 'After');

    expect(changes).toEqual([
      { type: 'rename', oldPath: 'Before', path: 'After', kind: 'folder' },
      { type: 'rename', oldPath: 'Before/Child.md', path: 'After/Child.md', kind: 'file' },
      { type: 'rename', oldPath: 'Before/Sub', path: 'After/Sub', kind: 'folder' },
      { type: 'rename', oldPath: 'Before/Sub/Deep.md', path: 'After/Sub/Deep.md', kind: 'file' },
    ]);
  });
});
