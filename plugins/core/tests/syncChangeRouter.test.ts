import { IDBFactory } from 'fake-indexeddb';
import { type App, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import {
  MoveBackReceipts,
  PluginDeleteReceipts,
  routeChange,
  type Routed,
} from '../src/sync/changeRouter';
import type { LocalChange } from '../src/sync/adapter';
import { ObsidianVaultAdapter } from '../src/sync/obsidianAdapter';
import { PlacedRootAdapter } from '../src/sync/placedAdapter';
import { PlacementIndex } from '../src/sync/placements';
import type { RootRecord } from '../src/sync/registry';
import { RoleGate } from '../src/sync/roleGate';
import { openLocalStore } from '../src/sync/store';
import { deferred } from './helpers';
import { MemoryVault } from './memoryVault';

const FIRST = '11111111111111111111111111111111';
const SECOND = '22222222222222222222222222222222';

function root(rootId: string, path: string, name = path.split('/').at(-1) || 'Whole vault'): RootRecord {
  return {
    rootId,
    name,
    kind: 'folder',
    role: 'owner',
    ownerName: 'Me',
    storeName: `akashic-records-sync:install:${rootId}`,
    path,
    state: 'active',
  };
}

function placementIndex(
  records: readonly RootRecord[] = [root(FIRST, 'Akashic')],
  localItems: ReadonlyMap<string, readonly string[]> = new Map(),
): PlacementIndex {
  return new PlacementIndex(records, localItems, '.obsidian');
}

function captureRoutes(
  vault: MemoryVault,
  index: PlacementIndex,
  receipts = new MoveBackReceipts(),
): { changes: LocalChange[]; routes: Routed[] } {
  const changes: LocalChange[] = [];
  const routes: Routed[] = [];
  vault.onChange((change) => {
    changes.push(change);
    routes.push(...routeChange(change, index, receipts));
  });
  return { changes, routes };
}

describe('change router', () => {
  it.each(['stat', 'delete'] as const)('routes a genuine indexed top deletion once while plugin %s is paused', async (step) => {
    const record = { ...root(FIRST, 'Placed.md'), kind: 'file' as const };
    const index = placementIndex([record]);
    const vault = new Vault();
    const original = await vault.create(record.path, 'shared');
    const paused = deferred<void>(), resume = deferred<void>();
    const pause = async () => { paused.resolve(); await resume.promise; };
    Object.assign(vault.adapter, {
      list: async () => ({ files: [record.path], folders: [] }),
      stat: async () => {
        if (step === 'stat') await pause();
        return { type: 'file' };
      },
    });
    const userDelete = vault.delete.bind(vault);
    const pluginDelete = vi.spyOn(vault, 'delete');
    if (step === 'delete') pluginDelete.mockImplementationOnce(async () => {
      await pause();
      throw new Error('Original moved');
    });
    const raw = new ObsidianVaultAdapter({ vault } as App);
    const deletes = new PluginDeleteReceipts(), moves = new MoveBackReceipts();
    const routes: Routed[] = [];
    raw.onChange((change) => {
      if (!deletes.consume(change)) routes.push(...routeChange(change, index, moves));
    });
    const placed = new PlacedRootAdapter(raw, record, index, deletes);
    const store = await openLocalStore('racing-delete', new IDBFactory());
    const gate = new RoleGate({ adapter: placed, store, tree: { trackedNodes: () => new Map(), restore: async () => {} },
      notice: () => {}, clock: { now: () => 0 } });
    try {
      await gate.initialize({ serviceUrl: 'https://example.test', vaultId: FIRST, userId: SECOND,
        vaultName: 'Shared', boundAt: 0, role: 'editor' }, false);
      const changes: LocalChange[] = [];
      gate.adapter.onChange((change) => changes.push(change));
      const removing = gate.adapter.removePermanent(record.path, 'file');
      await paused.promise;
      if (step === 'delete') {
        await vault.rename(original, 'Moved.md');
        await vault.create(record.path, 'replacement');
      }
      await userDelete(vault.getAbstractFileByPath(record.path)!);
      resume.resolve();
      await expect(removing).rejects.toThrow(step === 'stat' ? 'Vault index disagrees' : 'Original moved');
      expect(pluginDelete).toHaveBeenCalledTimes(step === 'stat' ? 0 : 1);
      expect(routes).toEqual([{ type: 'topDeleted', rootId: FIRST, mounted: false }]);
      expect(changes).toHaveLength(1);
      expect(await gate.admit(changes[0]!)).toBe('pass');
    } finally {
      gate.dispose();
      store.close();
    }
  });

  it('consumes a delayed folder deletion while the plugin is waiting for the physical existence check', async () => {
    const vault = new Vault();
    const folder = await vault.createFolder('Akashic');
    const checking = deferred<void>(), exists = deferred<boolean>();
    const rmdir = vi.fn(async () => {}); // Physical removal finishes before the vault updates its index.
    Object.assign(vault.adapter, {
      list: async (path: string) => ({ files: [], folders: path ? [] : [folder.path] }),
      stat: async () => ({ type: 'folder' }),
      rmdir,
      exists: () => { checking.resolve(); return exists.promise; },
    });
    const adapter = new ObsidianVaultAdapter({ vault } as App);
    const deletes = new PluginDeleteReceipts(), moves = new MoveBackReceipts();
    const index = placementIndex();
    const routes: Routed[] = [];
    adapter.onChange((change) => {
      if (!deletes.consume(change)) routes.push(...routeChange(change, index, moves));
    });

    const removing = adapter.removePermanent(folder.path, 'folder');
    await checking.promise;
    expect(rmdir).toHaveBeenCalledExactlyOnceWith(folder.path, false);
    await vault.delete(folder); // Obsidian catches up while exists() is pending.
    expect(routes).toEqual([]);
    exists.resolve(false);
    await removing;
    vault.trigger('delete', folder);
    expect(routes).toEqual([]);
    await vault.delete(await vault.createFolder(folder.path));
    expect(routes).toEqual([{ type: 'topDeleted', rootId: FIRST, mounted: false }]);
  });

  it('a permanent plugin delete is consumed before top-deletion routing', async () => {
    const record = { ...root(FIRST, 'Inbox/Placed.md'), kind: 'file' as const };
    const index = placementIndex([record]);
    const vault = new MemoryVault({ [record.path]: 'shared' });
    const deletes = new PluginDeleteReceipts();
    const placed = new PlacedRootAdapter(vault, record, index, deletes);
    const routes: Routed[] = [];
    const moves = new MoveBackReceipts();
    vault.onChange((change) => {
      if (!deletes.consume(change)) routes.push(...routeChange(change, index, moves));
    });
    await placed.removePermanent('Placed.md', 'file');
    expect(routes).toEqual([]);
    expect(await vault.pathExists(record.path)).toBe(false);
    await vault.writeText(record.path, 'user');
    await vault.deleteFile(record.path);
    expect(routes).toEqual([{ type: 'topDeleted', rootId: FIRST, mounted: false }]);
  });

  it('retires the vault receipt on a silent, absent or failed permanent delete', async () => {
    const vault = new MemoryVault({ 'A/keep.md': 'keep' }, '.obsidian', { 'A/.hidden': 'silent' });
    const deletes = new PluginDeleteReceipts();
    const remove = (path: string) => deletes.perform(path, () => vault.removePermanent(path, 'file'));
    await remove('A/.hidden');
    await remove('A/missing');
    await expect(remove('A')).rejects.toThrow();
    for (const path of ['A/.hidden', 'A/missing', 'A']) {
      expect(deletes.consume({ type: 'delete', path, kind: 'file' })).toBe(false);
    }
  });

  it('RoleGate handles a permanent echo once and retires silent and failed deletes', async () => {
    const vault = new MemoryVault({ 'Note.md': 'shared', 'A/keep.md': 'keep' }, '.obsidian', { '.hidden': 'silent' });
    const store = await openLocalStore('delete', new IDBFactory());
    const gate = new RoleGate({ adapter: vault, store, tree: { trackedNodes: () => new Map(), restore: async () => {} },
      notice: () => {}, clock: { now: () => 0 } });
    try {
      await gate.initialize({ serviceUrl: 'https://example.test', vaultId: FIRST, userId: SECOND,
        vaultName: 'Shared', boundAt: 0, role: 'editor' }, false);
      const echoes: LocalChange[] = [];
      gate.adapter.onChange((change) => echoes.push(change));
      await gate.adapter.removePermanent('Note.md', 'file');
      expect(await gate.admit(echoes[0]!)).toBe('handled');
      await gate.adapter.removePermanent('.hidden', 'file');
      await gate.adapter.removePermanent('missing', 'file');
      await expect(gate.adapter.removePermanent('A', 'file')).rejects.toThrow();
      expect(echoes).toHaveLength(1);
      for (const path of ['Note.md', '.hidden', 'missing', 'A']) {
        expect(await gate.admit({ type: 'delete', path, kind: 'file' })).toBe('pass');
      }
    } finally {
      gate.dispose();
      store.close();
    }
  });

  it('local rename of a mounted top is a tree rename in the parent', () => {
    const index = placementIndex([root(FIRST, 'A'), { ...root(SECOND, 'A/Shared'),
      mount: { parentRootId: FIRST, mountNodeId: '3'.repeat(32) } }]);
    expect(routeChange({ type: 'rename', oldPath: 'A/Shared', path: 'A/Renamed', kind: 'folder' }, index,
      new MoveBackReceipts())).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'rename', oldPath: 'Shared', path: 'Renamed', kind: 'folder' } },
    ]);
  });

  it('moving a parent placement never writes an account placement for its mounted child', () => {
    const index = placementIndex([root(FIRST, 'A'), { ...root(SECOND, 'A/Shared'),
      mount: { parentRootId: FIRST, mountNodeId: '3'.repeat(32) } }]);
    expect(routeChange({ type: 'rename', oldPath: 'A', path: 'Moved', kind: 'folder' }, index,
      new MoveBackReceipts())).toEqual([{ type: 'placement', rootId: FIRST, from: 'A', to: 'Moved' }]);
  });

  it.each([
    ['A/Note.md', 'A/Shared/Note.md'], ['A/Shared/Note.md', 'A/Note.md'],
    ['Local.md', 'A/Shared/Note.md'], ['A/Shared', 'Local'], ['A/Shared', 'A/Other/Shared'],
  ])('into or out of a mounted root moves back (%s → %s)', (oldPath, path) => {
    const index = placementIndex([root(FIRST, 'A'), { ...root(SECOND, 'A/Shared'),
      mount: { parentRootId: FIRST, mountNodeId: '3'.repeat(32) } }, root('4'.repeat(32), 'A/Other')]);
    expect(routeChange({ type: 'rename', oldPath, path, kind: oldPath.endsWith('.md') ? 'file' : 'folder' },
      index, new MoveBackReceipts())).toEqual([expect.objectContaining({ type: 'moveBack', from: path, to: oldPath })]);
  });

  it.each([
    ['a sibling create', { type: 'create', path: 'Beside.md', kind: 'file' }],
    ['a sibling modify', { type: 'modify', path: 'Beside.md', kind: 'file' }],
    ['a sibling delete', { type: 'delete', path: 'Beside.md', kind: 'file' }],
    ['a sibling rename', {
      type: 'rename', oldPath: 'Before.md', path: 'After.md', kind: 'file',
    }],
    ['a Make-local item', { type: 'modify', path: 'Akashic/Private/Note.md', kind: 'file' }],
    ['Shared with me itself', { type: 'rename', oldPath: 'Shared with me', path: 'Shared', kind: 'folder' }],
    ['the config directory', { type: 'modify', path: '.obsidian/plugins/data.json', kind: 'file' }],
    ['Obsidian trash', { type: 'delete', path: '.trash/Deleted.md', kind: 'file' }],
  ] satisfies [string, LocalChange][])('local paths never route to a root: %s', (_label, change) => {
    const vault = new MemoryVault();
    const { routes } = captureRoutes(
      vault,
      placementIndex([root(FIRST, 'Akashic')], new Map([[FIRST, ['Private']]])),
    );

    vault.emit(change);

    expect(routes).toEqual([{ type: 'local' }]);
  });

  it('within-root rename is one root change', () => {
    const vault = new MemoryVault({ 'Akashic/Before.md': 'before' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({
      type: 'rename', oldPath: 'Akashic/Before.md', path: 'Akashic/After.md', kind: 'file',
    });

    expect(routes).toEqual([{
      type: 'root',
      rootId: FIRST,
      change: { type: 'rename', oldPath: 'Before.md', path: 'After.md', kind: 'file' },
    }]);
  });

  it('a within-root folder move routes the complete emitted sequence as one root change', async () => {
    const vault = new MemoryVault({
      'Akashic/Before/Child.md': 'child',
      'Akashic/Before/Sub/Deep.md': 'deep',
    });
    const { changes, routes } = captureRoutes(vault, placementIndex());

    await vault.renameFolderFromVault('Akashic/Before', 'Akashic/After');

    expect(changes).toEqual([
      { type: 'rename', oldPath: 'Akashic/Before', path: 'Akashic/After', kind: 'folder' },
      {
        type: 'rename',
        oldPath: 'Akashic/Before/Child.md',
        path: 'Akashic/After/Child.md',
        kind: 'file',
      },
      {
        type: 'rename',
        oldPath: 'Akashic/Before/Sub',
        path: 'Akashic/After/Sub',
        kind: 'folder',
      },
      {
        type: 'rename',
        oldPath: 'Akashic/Before/Sub/Deep.md',
        path: 'Akashic/After/Sub/Deep.md',
        kind: 'file',
      },
    ]);
    expect(routes).toEqual([
      {
        type: 'root',
        rootId: FIRST,
        change: { type: 'rename', oldPath: 'Before', path: 'After', kind: 'folder' },
      },
      { type: 'local' },
      { type: 'local' },
      { type: 'local' },
    ]);
  });

  it('folder descendant suppression clears on the next unrelated event', () => {
    const vault = new MemoryVault();
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({
      type: 'rename', oldPath: 'Akashic/Before', path: 'Akashic/After', kind: 'folder',
    });
    vault.emit({
      type: 'rename', oldPath: 'Local/Before.md', path: 'Local/After.md', kind: 'file',
    });
    vault.emit({
      type: 'rename',
      oldPath: 'Akashic/Before/Later.md',
      path: 'Akashic/After/Later.md',
      kind: 'file',
    });

    expect(routes).toEqual([
      {
        type: 'root',
        rootId: FIRST,
        change: { type: 'rename', oldPath: 'Before', path: 'After', kind: 'folder' },
      },
      { type: 'local' },
      {
        type: 'root',
        rootId: FIRST,
        change: {
          type: 'rename', oldPath: 'Before/Later.md', path: 'After/Later.md', kind: 'file',
        },
      },
    ]);
  });

  it.each(['create', 'modify', 'delete'] as const)('within-root %s translates its path', (type) => {
    const vault = new MemoryVault({ 'Akashic/Note.md': 'note' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({ type, path: 'Akashic/Note.md', kind: 'file' });

    expect(routes).toEqual([{
      type: 'root',
      rootId: FIRST,
      change: { type, path: 'Note.md', kind: 'file' },
    }]);
  });

  it('a file-root modification routes with the file node path', () => {
    const record = { ...root(FIRST, 'Inbox/Placed.md', 'Original.md'), kind: 'file' as const };
    const vault = new MemoryVault({ 'Inbox/Placed.md': 'note' });
    const { routes } = captureRoutes(vault, new PlacementIndex([record], new Map(), '.obsidian', [],
      () => ({ id: SECOND, path: 'Original.md' })));

    vault.emit({ type: 'modify', path: 'Inbox/Placed.md', kind: 'file' });

    expect(routes).toEqual([{
      type: 'root',
      rootId: FIRST,
      change: { type: 'modify', path: 'Original.md', kind: 'file' },
    }]);
  });

  it('into a root is a create', () => {
    const vault = new MemoryVault({ 'Local.md': 'local' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({
      type: 'rename', oldPath: 'Local.md', path: 'Akashic/Local.md', kind: 'file',
    });

    expect(routes).toEqual([{
      type: 'into',
      rootId: FIRST,
      change: { type: 'create', path: 'Local.md', kind: 'file' },
    }]);
  });

  it('root top move is placement-only', () => {
    const vault = new MemoryVault({ 'Akashic/Note.md': 'note' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({ type: 'rename', oldPath: 'Akashic', path: 'Moved', kind: 'folder' });

    expect(routes).toEqual([{
      type: 'placement', rootId: FIRST, from: 'Akashic', to: 'Moved',
    }]);
  });

  it('out of a root moves back', () => {
    const vault = new MemoryVault({ 'Akashic/Note.md': 'note' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({
      type: 'rename', oldPath: 'Akashic/Note.md', path: 'Local/Note.md', kind: 'file',
    });

    expect(routes).toEqual([{
      type: 'moveBack',
      from: 'Local/Note.md',
      to: 'Akashic/Note.md',
      rootName: 'Akashic',
    }]);
  });

  it('a folder moved out of a root routes the complete emitted sequence as one move-back', async () => {
    const vault = new MemoryVault({
      'Akashic/Folder/Child.md': 'child',
      'Akashic/Folder/Sub/Deep.md': 'deep',
    });
    const { changes, routes } = captureRoutes(vault, placementIndex());

    await vault.renameFolderFromVault('Akashic/Folder', 'Local/Folder');

    expect(changes).toHaveLength(4);
    expect(routes).toEqual([
      {
        type: 'moveBack',
        from: 'Local/Folder',
        to: 'Akashic/Folder',
        rootName: 'Akashic',
      },
      { type: 'local' },
      { type: 'local' },
      { type: 'local' },
    ]);
    expect(routes.filter(({ type }) => type === 'moveBack')).toHaveLength(1);
  });

  it('a move-back out of a whole-vault root uses the root display name', () => {
    const records = [root(FIRST, '', 'My knowledge base')];
    const vault = new MemoryVault({ 'Folder/Note.md': 'note' });
    const { routes } = captureRoutes(
      vault,
      placementIndex(records, new Map([[FIRST, ['Local']]])),
    );

    vault.emit({
      type: 'rename', oldPath: 'Folder/Note.md', path: 'Local/Note.md', kind: 'file',
    });

    expect(routes).toEqual([{
      type: 'moveBack',
      from: 'Local/Note.md',
      to: 'Folder/Note.md',
      rootName: 'My knowledge base',
    }]);
  });

  it('root A to root B moves back', () => {
    const vault = new MemoryVault({ 'Akashic A/Note.md': 'note', 'Akashic B/Other.md': 'other' });
    const index = placementIndex([root(FIRST, 'Akashic A'), root(SECOND, 'Akashic B')]);
    const { routes } = captureRoutes(vault, index);

    vault.emit({
      type: 'rename', oldPath: 'Akashic A/Note.md', path: 'Akashic B/Note.md', kind: 'file',
    });

    expect(routes).toEqual([{
      type: 'moveBack',
      from: 'Akashic B/Note.md',
      to: 'Akashic A/Note.md',
      rootName: 'Akashic A',
    }]);
  });

  it('delete of a root top is topDeleted', () => {
    const vault = new MemoryVault({ 'Akashic/Note.md': 'note' });
    const { routes } = captureRoutes(vault, placementIndex());

    vault.emit({ type: 'delete', path: 'Akashic', kind: 'folder' });

    expect(routes).toEqual([{ type: 'topDeleted', rootId: FIRST, mounted: false }]);
  });

  it('delete covering a mounted top routes one parent delete and suppresses nested deletes', () => {
    const index = placementIndex([root(FIRST, 'A'), { ...root(SECOND, 'A/Shared'),
      mount: { parentRootId: FIRST, mountNodeId: '3'.repeat(32) } }]);
    const receipts = new MoveBackReceipts();

    expect(routeChange({ type: 'delete', path: 'A/Shared', kind: 'folder' }, index, receipts)).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'delete', path: 'Shared', kind: 'folder' } },
      { type: 'topDeleted', rootId: SECOND, mounted: true },
    ]);
    expect(routeChange({ type: 'delete', path: 'A/Shared/Note.md', kind: 'file' }, index, receipts))
      .toEqual([{ type: 'local' }]);
    expect(routeChange({ type: 'delete', path: 'A/Own.md', kind: 'file' }, index, receipts)).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'delete', path: 'Own.md', kind: 'file' } },
    ]);
    expect(routeChange({ type: 'delete', path: 'A/Shared/Again.md', kind: 'file' }, index, receipts)).toEqual([
      { type: 'root', rootId: SECOND, change: { type: 'delete', path: 'Again.md', kind: 'file' } },
    ]);
  });

  it('a late delete beneath a folder covering a mount is suppressed in every root', () => {
    const index = placementIndex([root(FIRST, 'A'), { ...root(SECOND, 'A/Container/Shared'),
      mount: { parentRootId: FIRST, mountNodeId: '3'.repeat(32) } }]);
    const receipts = new MoveBackReceipts();

    expect(routeChange({ type: 'delete', path: 'A/Container', kind: 'folder' }, index, receipts)).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'delete', path: 'Container', kind: 'folder' } },
      { type: 'topDeleted', rootId: SECOND, mounted: true },
    ]);
    for (const path of ['A/Container/Own.md', 'A/Container/Shared/Note.md', 'A/Container/Shared']) {
      expect(routeChange({ type: 'delete', path, kind: 'file' }, index, receipts)).toEqual([{ type: 'local' }]);
    }
    expect(routeChange({ type: 'delete', path: 'A/Note.md', kind: 'file' }, index, receipts)).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'delete', path: 'Note.md', kind: 'file' } },
    ]);
    expect(routeChange({ type: 'delete', path: 'A/Container/Own.md', kind: 'file' }, index, receipts)).toEqual([
      { type: 'root', rootId: FIRST, change: { type: 'delete', path: 'Container/Own.md', kind: 'file' } },
    ]);
  });

  it("a folder rename containing a placement top is placement-only for that root and a tree rename for its parent root's own children", async () => {
    const records = [root(FIRST, '', 'Whole vault'), root(SECOND, 'Projects/Shared')];
    const vault = new MemoryVault({
      'Projects/Own.md': 'own',
      'Projects/Shared/Nested.md': 'nested',
    });
    const { changes, routes } = captureRoutes(vault, placementIndex(records));

    await vault.renameFolderFromVault('Projects', 'Archive');

    expect(changes).toEqual([
      { type: 'rename', oldPath: 'Projects', path: 'Archive', kind: 'folder' },
      { type: 'rename', oldPath: 'Projects/Own.md', path: 'Archive/Own.md', kind: 'file' },
      { type: 'rename', oldPath: 'Projects/Shared', path: 'Archive/Shared', kind: 'folder' },
      {
        type: 'rename',
        oldPath: 'Projects/Shared/Nested.md',
        path: 'Archive/Shared/Nested.md',
        kind: 'file',
      },
    ]);
    expect(routes).toEqual([
      { type: 'placement', rootId: SECOND, from: 'Projects/Shared', to: 'Archive/Shared' },
      {
        type: 'root',
        rootId: FIRST,
        change: { type: 'rename', oldPath: 'Projects', path: 'Archive', kind: 'folder' },
      },
      { type: 'local' },
      { type: 'local' },
      { type: 'local' },
    ]);
  });

  it('move-back echo is ignored', () => {
    const vault = new MemoryVault({ 'Local/Note.md': 'note' });
    const receipts = new MoveBackReceipts();
    const { routes } = captureRoutes(vault, placementIndex(), receipts);
    receipts.record('Local/Note.md', 'Akashic/Note.md');

    vault.emit({
      type: 'rename', oldPath: 'Local/Note.md', path: 'Akashic/Note.md', kind: 'file',
    });

    expect(routes).toEqual([{ type: 'local' }]);
    expect(receipts.consume('Local/Note.md', 'Akashic/Note.md')).toBe(false);
  });

  it('a folder move-back echo and all emitted children are ignored', async () => {
    const vault = new MemoryVault({
      'Local/Folder/Child.md': 'child',
      'Local/Folder/Sub/Deep.md': 'deep',
    });
    const receipts = new MoveBackReceipts();
    const { changes, routes } = captureRoutes(vault, placementIndex(), receipts);
    receipts.record('Local/Folder', 'Akashic/Folder');

    await vault.renameFolderFromVault('Local/Folder', 'Akashic/Folder');

    expect(changes).toHaveLength(4);
    expect(routes).toEqual([
      { type: 'local' },
      { type: 'local' },
      { type: 'local' },
      { type: 'local' },
    ]);
    expect(receipts.consume('Local/Folder', 'Akashic/Folder')).toBe(false);
  });
});
