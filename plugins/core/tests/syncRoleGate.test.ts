import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalChange } from '../src/sync/adapter';
import { PlacedRootAdapter } from '../src/sync/placedAdapter';
import { PlacementIndex } from '../src/sync/placements';
import { RoleGate } from '../src/sync/roleGate';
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
  it('does not stamp or retain oversized bytes that change during admission', async () => {
    const { gate, vault, store } = await fixture('editor');
    await gate.initialize({ ...(await store.getBinding())!, upgradeEpoch: 2, roleEpoch: 2 });
    gate.upgradePending = true;
    const path = 'large.bin';
    await vault.writeText(path, 'own');
    const stat = (await vault.stat(path))!;
    const disk = await gate.oversizedReceipt(path, stat);
    expect(disk?.sha256).toBeDefined();
    const read = vault.readBinary.bind(vault);
    vi.spyOn(vault, 'readBinary').mockImplementation(async (path) => {
      const bytes = await read(path);
      await vault.writeText(path, 'new');
      return bytes;
    });
    expect((await gate.oversizedReceipt(path, stat))?.sha256).toBeUndefined();
    expect(await gate.retainedFileAdmission({ path, disk, reason: 'too-large', nodeId: '4'.repeat(32),
      kind: 'file', admission: { role: 'editor', epoch: 2 } }, await vault.stat(path))).toBeUndefined();
  });

  it('recognizes a file removed during the admission read', async () => {
    const { gate, vault } = await fixture();
    const stat = (await vault.stat('Note.md'))!;
    const read = vault.readBinary.bind(vault);
    vi.spyOn(vault, 'readBinary').mockImplementationOnce(async (path) => {
      await vault.trash(path);
      return read(path);
    });
    expect(await gate.tryAdmissionHash('Note.md', stat)).toBeUndefined();
  });

  it('propagates an adapter failure even with the same message as an unstable hash', async () => {
    const { gate, vault } = await fixture('editor');
    gate.upgradePending = true;
    const failure = new Error('Attachment changed during verification');
    vi.spyOn(vault, 'readBinary').mockRejectedValueOnce(failure);
    await expect(gate.oversizedReceipt('Note.md', (await vault.stat('Note.md'))!)).rejects.toBe(failure);
  });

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

  it('does not reserve a folder name or rewrite a shared binding on initialization', async () => {
    const f = await fixture('editor');
    expect(await f.store.getBinding()).not.toHaveProperty('rescueFolder');
    expect(f.vault.calls.filter((c) => c.method === 'listPath')).toEqual([]);
    expect(await f.gate.admit({ type: 'create', path: 'Unsynced changes', kind: 'folder' })).toBe('pass');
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

  it.each(['rename', 'move', 'delete', 'config move', 'ordinary folder move'] as const)('viewer %s of a shared file is undone locally', async (type) => {
    const f = await fixture();
    if (type === 'delete') {
      await f.vault.trash('Note.md');
      await f.gate.admit({ type, path: 'Note.md', kind: 'file' });
    } else {
      const path = type === 'rename' ? 'Renamed.md' : type === 'config move' ? '.obsidian/Note.md'
        : type === 'ordinary folder move' ? 'Unsynced changes/Note.md' : 'folder/Note.md';
      await f.vault.rename('Note.md', path);
      await f.gate.admit({ type: 'rename', path, oldPath: 'Note.md', kind: 'file' });
      expect(await f.vault.stat(path)).toBeNull();
    }
    expect(await f.vault.readText('Note.md')).toBe('shared');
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
