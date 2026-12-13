import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalChange } from '../src/sync/adapter';
import { PlacedRootAdapter } from '../src/sync/placedAdapter';
import { PlacementIndex } from '../src/sync/placements';
import { RESCUE_MARKER, RoleGate, chooseRescueFolder } from '../src/sync/roleGate';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../src/sync/store';
import { MemoryVault } from './memoryVault';

const stores: LocalStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

async function fixture(role: Binding['role'] = 'viewer') {
  const store = await openLocalStore('gate', new IDBFactory());
  stores.push(store);
  const binding: Binding = { serviceUrl: 'https://example.test', vaultId: '1'.repeat(32),
    userId: '2'.repeat(32), vaultName: 'Shared', boundAt: 0, ...(role ? { role } : {}) };
  await store.setBinding(binding);
  const vault = new MemoryVault({ 'Note.md': 'shared' });
  const node: LocalNode = { id: '3'.repeat(32), name: 'Note.md', path: 'Note.md', parentId: null,
    kind: 'note', revision: 1, syncedSha256: null, mtime: 1, size: 6 };
  const nodes = new Map([[node.id, node]]);
  const restore = vi.fn(async (entry: LocalNode) => { await gate.adapter.writeText(entry.path, 'shared'); });
  const notice = vi.fn();
  const gate = new RoleGate({ adapter: vault, store, tree: { trackedNodes: () => nodes, restore }, notice,
    clock: { now: () => new Date(2026, 11, 6, 14, 5).getTime() } });
  await gate.initialize(binding);
  return { gate, vault, store, restore, notice, nodes };
}

describe('RoleGate', () => {
  it('restores a visible viewer edit under .trash inside a placed root', async () => {
    const f = await fixture();
    const binding = (await f.store.getBinding())!;
    const root = { rootId: binding.vaultId, path: 'Akashic', name: 'Shared', ownerName: 'Owner',
      role: 'viewer', storeName: 'gate', kind: 'folder', state: 'active' } as const;
    const adapter = new PlacedRootAdapter(f.vault, root, new PlacementIndex([root], new Map(), f.vault.configDir));
    const node = [...f.nodes.values()][0]!;
    node.path = '.trash/Kept.md';
    node.name = 'Kept.md';
    await f.vault.writeText('Akashic/.trash/Kept.md', 'private edit');
    await f.vault.writeText('.trash/Kept.md', 'vault trash');
    const gate = new RoleGate({ adapter, store: f.store, clock: { now: () => 0 }, notice: f.notice,
      tree: { trackedNodes: () => f.nodes, restore: (entry) => adapter.writeText(entry.path, 'shared') } });
    await gate.initialize(binding);
    expect(await gate.admit({ type: 'modify', path: node.path, kind: 'file' })).toBe('handled');
    expect(await f.vault.readText('Akashic/.trash/Kept.md')).toBe('shared');
    expect(await f.vault.readText('.trash/Kept.md')).toBe('vault trash');
    gate.dispose();
  });

  it('viewer edit is discarded and the shared note restored', async () => {
    const f = await fixture();
    await f.vault.writeText('Note.md', 'private');
    expect(await f.gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' })).toBe('handled');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await f.vault.readText('Note.md')).toBe('shared');
    expect(f.notice).toHaveBeenCalledWith("Note.md can't be synced (view only).");
  });

  it('repeated viewer edits show one notice within the throttle window, then again later', async () => {
    let now = new Date(2026, 11, 6, 14, 5).getTime();
    const f = await fixture();
    const gate = new RoleGate({ adapter: f.vault, store: f.store, notice: f.notice, clock: { now: () => now },
      tree: { trackedNodes: () => f.nodes, restore: f.restore } });
    await gate.initialize((await f.store.getBinding())!);
    for (let i = 0; i < 5; i++) {
      await f.vault.writeText('Note.md', `private ${i}`);
      await gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' });
    }
    expect(f.notice).toHaveBeenCalledTimes(1);
    now += 9_999;
    await f.vault.writeText('Note.md', 'still throttled');
    await gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' });
    expect(f.notice).toHaveBeenCalledTimes(1);
    now++;
    await f.vault.writeText('Note.md', 'later');
    await gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' });
    expect(f.notice).toHaveBeenCalledTimes(2);
  });

  it('suppresses viewer attempt notices while a role change drains', async () => {
    const f = await fixture();
    f.gate.freeze();
    f.gate.refusedWrite('a.md');
    f.gate.refusedWrite('b.md');
    expect(f.notice).not.toHaveBeenCalled();
  });

  it('keeps the matching marker nonce when later rescues use an adopted folder', async () => {
    const f = await fixture('editor');
    const binding = (await f.store.getBinding())!;
    const nonce = 'a'.repeat(32);
    await f.vault.createFolder('Unsynced changes');
    await f.vault.writeText(`Unsynced changes/${RESCUE_MARKER}`, nonce);
    binding.rescueFolder = 'Unsynced changes';
    binding.rescueFolderNonce = nonce;
    await f.store.setBinding(binding);
    f.gate.dispose();
    const adopted = new RoleGate({
      adapter: f.vault,
      store: f.store,
      tree: { trackedNodes: () => f.nodes, restore: f.restore },
      notice: f.notice,
      clock: { now: () => new Date(2026, 11, 6, 14, 5).getTime() },
    });
    await adopted.initialize(binding);

    await adopted.rescue('First.md', 'first');
    await adopted.rescue('Second.md', 'second');

    expect(await f.vault.readText(`Unsynced changes/${RESCUE_MARKER}`)).toBe(nonce);
    expect((await f.store.getBinding())?.rescueFolderNonce).toBe(nonce);
    adopted.dispose();
  });

  it('does not retrofit a marker into a chosen folder that appeared before the first rescue', async () => {
    const f = await fixture('editor');
    await f.vault.writeText('Unsynced changes/User.md', 'ordinary local note');

    await f.gate.rescue('Late.md', 'late private edit');

    expect(await f.vault.readText('Unsynced changes/User.md')).toBe('ordinary local note');
    expect(await f.vault.pathExists(`Unsynced changes/${RESCUE_MARKER}`)).toBe(false);
    expect((await f.store.getBinding())?.rescueFolderNonce).toBeUndefined();
  });

  it('deletes new viewer folders bottom-up and consumes its own events', async () => {
    const f = await fixture();
    const echoes: LocalChange[] = [];
    f.gate.adapter.onChange((change) => echoes.push(change));
    await f.vault.writeText('New folder/sub/new.bin', 'private');
    await f.gate.admit({ type: 'create', path: 'New folder', kind: 'folder' });
    expect(await f.vault.pathExists('New folder')).toBe(false);
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent').map(({ path }) => path))
      .toEqual(['New folder/sub/new.bin', 'New folder/sub', 'New folder']);
    for (const event of echoes) expect(await f.gate.admit(event)).toBe('handled');
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
    expect(f.notice).toHaveBeenCalledOnce();
  });

  it('keeps mount descendants and local exclusions when a parent has new viewer files', async () => {
    const f = await fixture();
    const folder = { ...[...f.nodes.values()][0]!, id: '4'.repeat(32), kind: 'folder' as const,
      name: 'Mount', path: 'New/Mount', mount: { rootId: '5'.repeat(32), kind: 'folder' as const } };
    await f.store.mutate({ putNodes: [folder], putUnsyncable: [
      { path: 'New/Local', kind: 'folder', nodeId: '6'.repeat(32), reason: 'preserved-local' },
    ] });
    await f.vault.writeText('New/Mount/keep.md', 'mounted');
    await f.vault.writeText('New/Local/keep.md', 'local');
    await f.vault.writeText('New/refused.md', 'refused');
    await f.gate.admit({ type: 'create', path: 'New', kind: 'folder' });
    expect(await f.vault.pathExists('New/refused.md')).toBe(false);
    expect(await f.vault.readText('New/Mount/keep.md')).toBe('mounted');
    expect(await f.vault.readText('New/Local/keep.md')).toBe('local');
  });

  it('restores a tracked note replaced by a viewer folder during live admission', async () => {
    const f = await fixture();
    await f.vault.trash('Note.md');
    await f.vault.writeText('Note.md/sub/private.bin', 'private');
    await f.gate.admit({ type: 'create', kind: 'folder', path: 'Note.md' });
    expect(await f.vault.readText('Note.md')).toBe('shared');
    expect(await f.vault.pathExists('Note.md/sub')).toBe(false);
  });

  it('ignores the stale folder kind when a shared note already occupies the path', async () => {
    const f = await fixture();
    await f.gate.admit({ type: 'create', kind: 'folder', path: 'Note.md' });
    expect(await f.vault.readText('Note.md')).toBe('shared');
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent')).toEqual([]);
  });

  it('keeps a hidden occupant outside viewer discard even when the physical listing sees it', async () => {
    const f = await fixture();
    f.vault.addHiddenFile('Hidden.bin', 'local');
    await f.gate.discard('Hidden.bin');
    expect(await f.vault.readText('Hidden.bin')).toBe('local');
  });

  it('restores an occupied source without keeping either viewer version', async () => {
    const f = await fixture();
    await f.vault.rename('Note.md', 'Moved.md');
    await f.vault.writeText('Note.md', 'replacement');
    await f.vault.writeText('Moved.md', 'edited');
    await f.gate.admit({ type: 'rename', oldPath: 'Note.md', path: 'Moved.md', kind: 'file' });
    expect(await f.vault.readText('Note.md')).toBe('shared');
    expect(await f.vault.pathExists('Moved.md')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it.each(['rename', 'move', 'delete', 'config move', 'rescue move'] as const)('viewer %s of a shared file is undone locally', async (type) => {
    const f = await fixture();
    if (type === 'delete') {
      await f.vault.trash('Note.md');
      await f.gate.admit({ type, path: 'Note.md', kind: 'file' });
    } else {
      const path = type === 'rename' ? 'Renamed.md' : type === 'config move' ? '.obsidian/Note.md'
        : type === 'rescue move' ? 'Unsynced changes/Note.md' : 'folder/Note.md';
      await f.vault.rename('Note.md', path);
      await f.gate.admit({ type: 'rename', path, oldPath: 'Note.md', kind: 'file' });
      expect(await f.vault.stat(path)).toBeNull();
    }
    expect(await f.vault.readText('Note.md')).toBe('shared');
  });

  it.each(['editor', 'manager', 'owner'] as const)('rescue folder never syncs, even after an upgrade to %s', async (role) => {
    const f = await fixture();
    f.gate.setRole(role);
    expect(await f.gate.admit({ type: 'create', path: 'Unsynced changes/a.md', kind: 'file' })).toBe('handled');
    expect(f.gate.isRescuePath('UNSYNCED CHANGES/a.md')).toBe(true);
    expect(f.gate.isRescuePath('Unsynced changes elsewhere/a.md')).toBe(false);
  });

  it('rescue folder name avoids a shared root entry', () => {
    expect(chooseRescueFolder([])).toBe('Unsynced changes');
    expect(chooseRescueFolder(['UNSYNCED CHANGES'])).toBe('Unsynced changes (Akashic)');
    expect(chooseRescueFolder(['Unsynced changes', 'unsynced changes (akashic)', 'Unsynced changes (2)']))
      .toBe('Unsynced changes (3)');
  });

  it('a remote node at the rescue path renames the local rescue folder', async () => {
    const f = await fixture();
    await f.gate.rescue('Note.md', 'private');
    await f.gate.prepareRemotePath('UNSYNCED CHANGES');
    expect(f.gate.rescueFolder()).toBe('Unsynced changes (Akashic)');
    expect((await f.store.getBinding())?.rescueFolder).toBe('Unsynced changes (Akashic)');
    expect(await f.vault.readText('Unsynced changes (Akashic)/Note (2026-12-06 14-05).md')).toBe('private');
  });

  it('serializes colliding rescue names and preserves every copy', async () => {
    const f = await fixture();
    const paths = await Promise.all([f.gate.rescue('Note.md', 'one'), f.gate.rescue('Note.md', 'two')]);
    expect(paths).toEqual(['Unsynced changes/Note (2026-12-06 14-05).md', 'Unsynced changes/Note (2026-12-06 14-05) 2.md']);
  });

  it('a rescue-folder relocation interrupted after rename recovers before syncing', async () => {
    const f = await fixture('editor');
    await f.gate.rescue('Note.md', 'private');
    const save = f.store.setBinding.bind(f.store);
    vi.spyOn(f.store, 'setBinding').mockImplementation(async (binding) => {
      if (binding?.rescueFolder === 'Unsynced changes (Akashic)') throw new Error('storage unavailable');
      await save(binding);
    });
    await expect(f.gate.prepareRemotePath('Unsynced changes')).rejects.toThrow('storage unavailable');
    expect(f.gate.isRescuePath('Unsynced changes (Akashic)/Note.md')).toBe(true);
    const pending = await f.store.getBinding();
    expect(pending?.rescueFolderMove).toEqual({ from: 'Unsynced changes', to: 'Unsynced changes (Akashic)' });
    vi.restoreAllMocks();
    f.gate.dispose();
    const next = new RoleGate({ adapter: f.vault, store: f.store, clock: { now: () => 0 }, notice: f.notice,
      tree: { trackedNodes: () => f.nodes, restore: f.restore } });
    await next.initialize(pending!);
    expect(next.rescueFolder()).toBe('Unsynced changes (Akashic)');
    expect((await f.store.getBinding())?.rescueFolderMove).toBeUndefined();
    expect(await f.vault.readText('Unsynced changes (Akashic)/Note (2026-12-06 14-05).md')).toBe('private');
    expect(next.isRescuePath('Unsynced changes')).toBe(false);
    next.dispose();
  });

  it('consumes plugin writes but reverts an external edit racing their delayed event', async () => {
    const f = await fixture();
    await f.gate.adapter.writeText('Note.md', 'remote');
    await f.gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' });
    expect(f.restore).not.toHaveBeenCalled();
    await f.gate.adapter.writeText('Note.md', 'remote next');
    await f.vault.writeText('Note.md', 'external race');
    await f.gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' });
    expect(f.restore).toHaveBeenCalledOnce();
  });

  it('owned bindings are unaffected', async () => {
    const f = await fixture('owner');
    expect(await f.gate.admit({ type: 'modify', path: 'Note.md', kind: 'file' })).toBe('pass');
    expect(await f.gate.admit({ type: 'create', path: 'Unsynced changes/a.md', kind: 'file' })).toBe('pass');
  });

  it('rescue-folder renames cannot publish rescued content after an upgrade', async () => {
    const f = await fixture('editor');
    await f.gate.rescue('Note.md', 'private');
    await f.vault.rename('Unsynced changes', 'Publish');
    await f.gate.admit({ type: 'rename', oldPath: 'Unsynced changes', path: 'Publish', kind: 'folder' });
    expect(await f.vault.pathExists('Publish')).toBe(false);
    expect(await f.vault.pathExists('Unsynced changes')).toBe(true);
  });

  it.each<{ name: string; moves: Array<[string, string]> }>([
    { name: 'root chain', moves: [['Unsynced changes', 'Temp'], ['Temp', 'Published']] },
    { name: 'ancestor move', moves: [['Unsynced changes/private.bin', 'Temp/private.bin'], ['Temp', 'Published'],
      ['Published/private.bin', 'Public.bin']] },
    { name: 'split child', moves: [['Unsynced changes', 'Temp'], ['Temp/private.bin', 'Private.bin'],
      ['Private.bin', 'Public.bin'], ['Temp', 'Published']] },
    { name: 'return and leave', moves: [['Unsynced changes', 'Temp'], ['Temp', 'Unsynced changes'],
      ['Unsynced changes', 'Published']] },
    { name: 'nested return and split', moves: [['Unsynced changes', 'Temp'], ['Temp/private.bin', 'Private.bin'],
      ['Private.bin', 'Temp/dir/renamed.bin'], ['Temp/other.bin', 'Temp/dir/other.bin'],
      ['Temp/dir', 'Published']] },
  ])('keeps rescue provenance through queued rename sequence: $name', async ({ moves }) => {
    const f = await fixture('editor');
    await f.vault.writeText('Unsynced changes/private.bin', 'private attachment');
    await f.vault.writeText('Unsynced changes/other.bin', 'another private attachment');
    const queued: LocalChange[] = [];
    f.gate.adapter.onChange((change) => queued.push(change));
    for (const [oldPath, path] of moves) {
      await f.vault.rename(oldPath, path);
      f.vault.emit({ type: 'rename', oldPath, path,
        kind: oldPath.endsWith('.bin') ? 'file' : 'folder' });
    }
    for (const entry of (await f.vault.list()).filter((entry) => entry.path.endsWith('.bin'))) {
      expect(f.gate.isRescuePath(entry.path)).toBe(true);
    }
    for (const change of queued) await f.gate.admit(change);
    const files = (await f.vault.list()).filter((entry) => entry.path.endsWith('.bin'));
    expect(files).toHaveLength(2);
    expect(files.every((entry) => entry.path.startsWith('Unsynced changes/'))).toBe(true);
    expect((await Promise.all(files.map((entry) => f.vault.readText(entry.path)))).sort())
      .toEqual(['another private attachment', 'private attachment']);
  });

  it('queued rescue renames do not capture an unrelated entry reusing an intermediate path', async () => {
    const f = await fixture('editor');
    await f.vault.writeText('Unsynced changes/private.bin', 'private');
    const queued: LocalChange[] = [];
    f.gate.adapter.onChange((change) => queued.push(change));
    await f.vault.rename('Unsynced changes', 'Temp');
    f.vault.emit({ type: 'rename', oldPath: 'Unsynced changes', path: 'Temp', kind: 'folder' });
    await f.vault.rename('Temp', 'Published');
    f.vault.emit({ type: 'rename', oldPath: 'Temp', path: 'Published', kind: 'folder' });
    await f.vault.writeText('Temp/public.bin', 'public');
    expect(f.gate.isRescuePath('Temp/public.bin')).toBe(false);
    for (const change of queued) expect(await f.gate.admit(change)).toBe('handled');
    expect(await f.vault.readText('Temp/public.bin')).toBe('public');
    expect(await f.gate.admit({ type: 'create', path: 'Temp/public.bin', kind: 'file' })).toBe('pass');
    expect(await f.vault.readText('Unsynced changes/private.bin')).toBe('private');
  });

  it('viewer deletion of a folder restores its descendants', async () => {
    const f = await fixture();
    const note = [...f.nodes.values()][0]!;
    const folder = { ...note, id: '4'.repeat(32), kind: 'folder' as const, path: 'folder', name: 'folder' };
    f.nodes.set(folder.id, folder);
    f.nodes.set(note.id, { ...note, path: 'folder/Note.md', parentId: folder.id });
    await f.vault.rename('Note.md', 'folder/Note.md');
    await f.vault.trash('folder');
    await f.gate.admit({ type: 'delete', path: 'folder', kind: 'folder' });
    expect(await f.vault.readText('folder/Note.md')).toBe('shared');
  });

  // Final review C2: provenance lived only in the gate, so a crash before admission lost it.
  it('rescue provenance survives a crash before its queued rename is admitted', async () => {
    const f = await fixture('editor');
    await f.vault.writeText('Unsynced changes/private.bin', 'private attachment');
    await f.vault.rename('Unsynced changes', 'Published');
    f.vault.emit({ type: 'rename', oldPath: 'Unsynced changes', path: 'Published', kind: 'folder' });
    await vi.waitFor(async () => {
      expect((await f.store.getBinding())?.rescueRenames).toEqual([{ path: 'Published', original: 'Unsynced changes' }]);
    });
    f.gate.dispose(); // A crash: no admission and no drain.
    const next = new RoleGate({ adapter: f.vault, store: f.store, clock: { now: () => 0 }, notice: f.notice,
      tree: { trackedNodes: () => f.nodes, restore: f.restore } });
    await next.initialize((await f.store.getBinding())!);
    expect(await f.vault.pathExists('Published')).toBe(false);
    expect(await f.vault.readText('Unsynced changes/private.bin')).toBe('private attachment');
    expect(next.isRescuePath('Unsynced changes/private.bin')).toBe(true);
    expect((await f.store.getBinding())?.rescueRenames).toBeUndefined();
    next.dispose();
  });

  // Final review C-I1: the first handler found Temp.md gone and left the shared note missing.
  it.each(['Final.md', 'Note.md'])('viewer chained renames Note.md → Temp.md → %s restore the shared note without loss', async (last) => {
    const f = await fixture();
    const queued: LocalChange[] = [];
    f.gate.adapter.onChange((change) => queued.push(change));
    for (const [oldPath, path] of [['Note.md', 'Temp.md'], ['Temp.md', last]] as const) {
      await f.vault.rename(oldPath, path);
      f.vault.emit({ type: 'rename', oldPath, path, kind: 'file' });
    }
    await f.vault.writeText(last, 'viewer edit');
    for (const change of queued) expect(await f.gate.admit(change)).toBe('handled');
    expect(await f.vault.readText('Note.md')).toBe('shared');
    const files = (await f.vault.list()).filter((entry) => entry.kind === 'file');
    expect(files.map(({ path }) => path)).toEqual(['Note.md']);
  });
});
