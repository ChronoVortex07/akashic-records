import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BindingPlan } from '../src/sync/binding';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import { sha256Bytes } from '../src/sync/hash';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { RootActions, type RootActionEngine, type RootActionPrompt } from '../src/sync/rootActions';
import { openRegistry, type Registry, type RootRecord } from '../src/sync/registry';
import type { RootInfo } from '../src/sync/rootsContract';
import { openLocalStore, type Binding, type FileState, type LocalNode } from '../src/sync/store';
import { NOOP_FILE_HOOKS, TreeSync } from '../src/sync/tree';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import { MemoryVault } from './memoryVault';
import { deferred, FakeClock } from './helpers';
import { FakeEl } from './stubs/obsidian';

const ROOT = '11111111111111111111111111111111';
const OTHER = '22222222222222222222222222222222';
const INVITE = '33333333333333333333333333333333';
const EMPTY_PLAN: BindingPlan = {
  identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0, reservedLocalPaths: [],
};

afterEach(() => vi.unstubAllGlobals());

describe('RootActions', () => {
  it('P2c F31 retries an unresolved root after restart and completes the pending server delete', async () => {
    const idb = new IDBFactory();
    const first = await openRegistry('p2c-pending', idb);
    await first.putRoot(record());
    await first.addLocalItem(ROOT, 'Private');
    first.close();
    const registry = await openRegistry('p2c-pending', idb);
    const store = await openLocalStore('p2c-pending-tree', idb);
    const folderId = '4'.repeat(32);
    await store.mutate({ putNodes: [node(folderId, null, 'Private', 'Private', 'folder')] });
    const vault = new MemoryVault({ 'Private/Note.md': 'keep me' });
    const api = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_id: string, ops: Array<{ op_id: string }>) => ({
        results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recoveredTree = tree(store, vault, api);
    await recoveredTree.start();
    const fixture = setup(record(), registry);
    const clock = new FakeClock();
    const actions = new RootActions({ ...fixture, clock });
    fixture.engine.rootRecord.mockReturnValue(null);
    fixture.engine.forgetSubtree.mockImplementation(async () => recoveredTree.forgetSubtree(folderId));
    try {
      actions.start();
      await actions.retryPending();
      expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private' }]);
      expect(api.applyOps).not.toHaveBeenCalled();
      fixture.engine.rootRecord.mockReturnValue(record());
      clock.advance(1_000);
      await vi.waitFor(() => expect(api.applyOps).toHaveBeenCalledWith(ROOT,
        [expect.objectContaining({ type: 'delete', node_id: folderId })]));
      await vi.waitFor(async () => expect(await registry.pendingLocalItems()).toEqual([]));
      expect(await vault.readText('Private/Note.md')).toBe('keep me');
    } finally {
      actions.stop(); recoveredTree.dispose(); store.close(); registry.close();
    }
  });

  it('AddRootsModal shows one selected checkbox per root and the default-on auto-add toggle', async () => {
    const addRoots = vi.fn(async () => undefined);
    const setAutoAdd = vi.fn(async () => undefined);
    const modal = new AddRootsModal({} as App, [rootInfo('One', ROOT), rootInfo('Two', OTHER)], {
      addRoots,
      setAutoAdd,
    });

    modal.open();

    const content = modal.contentEl as unknown as FakeEl;
    expect(modal.titleEl.textContent).toBe('Add your Akashic folders');
    expect(content.settings.map(({ nameEl }) => nameEl.text)).toEqual([
      'One', 'Two', 'Add new items automatically', '',
    ]);
    expect(content.settings.slice(0, 3).map(({ controls }) => controls[0])).toEqual([
      expect.objectContaining({ value: true }),
      expect.objectContaining({ value: true }),
      expect.objectContaining({ value: true }),
    ]);
    (content.settings[1]!.controls[0] as unknown as { handler: (value: boolean) => void }).handler(false);
    (content.settings[2]!.controls[0] as unknown as { handler: (value: boolean) => void }).handler(false);
    (content.settings[3]!.controls[1] as unknown as { handler: () => void }).handler();
    await Promise.resolve();
    await Promise.resolve();

    expect(addRoots).toHaveBeenCalledWith([ROOT]);
    expect(setAutoAdd).toHaveBeenCalledWith(false);
  });

  it('make local keeps the files and deletes on the server', async () => {
    const fixture = setup();
    fixture.prompt.mockResolvedValue('make-local');

    await fixture.actions.makeLocal(ROOT, 'Private');

    expect(fixture.order).toEqual(['local:Private', 'refresh', 'forget:Private']);
    expect(fixture.engine.forgetSubtree).toHaveBeenCalledWith(ROOT, 'Private');
    expect(fixture.engine.stopRoot).not.toHaveBeenCalled();
    expect(fixture.api.trashRoot).not.toHaveBeenCalled();
  });

  it('make local rechecks write access after confirmation', async () => {
    const selected = record();
    const fixture = setup(selected);
    fixture.prompt.mockImplementation(async () => {
      selected.role = 'viewer';
      return 'make-local';
    });

    await fixture.actions.makeLocal(ROOT, 'Private');

    expect(fixture.prompt).toHaveBeenCalledOnce();
    expect(fixture.engine.forgetSubtree).not.toHaveBeenCalled();
    expect(fixture.order).toEqual([]);
  });

  it('make local is durable before the server call', async () => {
    const fixture = setup();
    fixture.prompt.mockResolvedValue('make-local');
    fixture.engine.forgetSubtree.mockImplementation(async () => {
      expect(await fixture.registry.localItems(ROOT)).toEqual(['Private']);
      throw new Error('crashed before the server reply');
    });

    await expect(fixture.actions.makeLocal(ROOT, 'Private')).rejects.toThrow('crashed');

    expect(await fixture.registry.localItems(ROOT)).toEqual(['Private']);
    expect(fixture.order.slice(0, 2)).toEqual(['local:Private', 'refresh']);
  });

  it('make local survives a restart before the delete is queued and finishes the server delete', async () => {
    const idb = new IDBFactory();
    const folderId = '44444444444444444444444444444444';
    const noteId = '55555555555555555555555555555555';
    const store = await openLocalStore('make-local-crash-store', idb);
    await store.mutate({ putNodes: [
      node(folderId, null, 'Private', 'Private', 'folder'),
      node(noteId, folderId, 'Note.md', 'Private/Note.md', 'note'),
    ] });
    const vault = new MemoryVault({ 'Private/Note.md': 'kept after restart' });
    const firstRegistry = await openRegistry('make-local-crash', idb);
    await firstRegistry.putRoot(record());
    const first = setup(record(), firstRegistry);
    first.prompt.mockResolvedValue('make-local');
    first.engine.forgetSubtree.mockRejectedValueOnce(new Error('crash before queue'));

    await expect(first.actions.makeLocal(ROOT, 'Private')).rejects.toThrow('crash before queue');
    expect(await firstRegistry.localItems(ROOT)).toEqual(['Private']);
    expect(await firstRegistry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private' }]);
    firstRegistry.close();

    const reopened = await openRegistry('make-local-crash', idb);
    const recoveredApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_rootId: string, operations: Array<{ op_id: string }>) => ({
        results: operations.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recoveredTree = tree(store, vault, recoveredApi);
    await recoveredTree.start();
    const recovered = setup(record(), reopened);
    recovered.engine.forgetSubtree.mockImplementation(async () => recoveredTree.forgetSubtree(folderId));
    await recovered.actions.retryPending();

    expect(recoveredApi.applyOps).toHaveBeenCalledWith(ROOT, [expect.objectContaining({
      type: 'delete', node_id: folderId,
    })]);
    expect(await store.nodes()).toEqual([]);
    expect(await vault.readText('Private/Note.md')).toBe('kept after restart');
    expect(vault.calls.some(({ method }) => method === 'trash')).toBe(false);
    expect(await reopened.localItems(ROOT)).toEqual(['Private']);
    expect(await reopened.pendingLocalItems()).toEqual([]);
    recoveredTree.dispose();
    store.close();
    reopened.close();
  });

  it('a durable forget retry deletes the server subtree without touching local disk', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const idb = new IDBFactory();
    const store = await openLocalStore('make-local-retry', idb);
    const folderId = '44444444444444444444444444444444';
    const noteId = '55555555555555555555555555555555';
    await store.mutate({ putNodes: [
      node(folderId, null, 'Private', 'Private', 'folder'),
      node(noteId, folderId, 'Note.md', 'Private/Note.md', 'note'),
    ] });
    const vault = new MemoryVault({ 'Private/Note.md': 'kept here' });
    const failedApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => { throw new Error('offline'); }),
    };
    const first = tree(store, vault, failedApi);
    await first.start();

    await first.forgetSubtree(folderId);

    expect(await store.queued()).toMatchObject([{ type: 'delete', node_id: folderId }]);
    expect(await vault.readText('Private/Note.md')).toBe('kept here');
    first.dispose();

    const recoveredApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_rootId: string, operations: Array<{ op_id: string }>) => ({
        results: operations.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recovered = tree(store, vault, recoveredApi);
    await recovered.start();

    expect(recoveredApi.applyOps).toHaveBeenCalledWith(ROOT, [expect.objectContaining({
      type: 'delete', node_id: folderId,
    })]);
    expect(await store.nodes()).toEqual([]);
    expect(await vault.readText('Private/Note.md')).toBe('kept here');
    expect(vault.calls.some(({ method }) => method === 'trash')).toBe(false);
    recovered.dispose();
    store.close();
  });

  it('stop syncing leaves notes and downloaded files, removes placeholders, keeps other roots', async () => {
    const fixture = await realStopFixture();

    await fixture.actions.stopSyncing(ROOT);

    expect(fixture.prompt).toHaveBeenCalledWith({
      message: "Stop syncing ‘Projects’ on this device? 1 file not downloaded here will be removed.",
      actions: [{ id: 'stop', label: 'Stop syncing', warning: true }, { id: 'cancel', label: 'Cancel' }],
    });
    expect(await fixture.vault.readText('Projects/Note.md')).toBe('note stays');
    expect(await fixture.vault.readText('Projects/download.bin')).toBe('download stays');
    expect(await fixture.vault.pathExists('Projects/cold.bin')).toBe(false);
    expect(await fixture.vault.readText('Other/Note.md')).toBe('other stays');
    expect(fixture.engine.runtime(ROOT)).toBeNull();
    expect(fixture.engine.runtime(OTHER)).not.toBeNull();
    expect((await fixture.registry.roots()).map(({ rootId }) => rootId)).toEqual([OTHER]);
    expect((await fixture.idb.databases()).some(({ name }) => name === 'stop-store-a')).toBe(false);
    expect((await fixture.idb.databases()).some(({ name }) => name === 'stop-store-b')).toBe(true);
    expect((await fixture.otherStore.nodes()).map(({ id }) => id)).toEqual([fixture.otherNoteId]);
    expect(fixture.api.putPlacement).not.toHaveBeenCalled();

    await fixture.engine.stop();
    fixture.otherStore.close();
    fixture.registry.close();
  });

  it("make Akashic uploads the folder's notes and files into a new root", async () => {
    const fixture = setup();
    fixture.api.createRoot.mockResolvedValue(rootInfo('Folder', ROOT));
    const vault = new MemoryVault({
      'Folder/Note.md': 'note',
      'Folder/file.bin': 'attachment',
      'Sibling.md': 'stays local',
    });
    const planning = new SyncEngine({
      api: {
        getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      } as unknown as SyncEngineApi,
      registry: fixture.registry,
      openStore: vi.fn(),
      legacyStoreName: 'akashic-records-sync:test',
      adapter: vault,
      serviceUrl: 'https://service.test',
      userId: '66666666666666666666666666666666',
      deviceName: 'Laptop',
      deviceSessionId: '77777777777777777777777777777777',
      createThumbnailRenderer: () => ({ render: async () => null }),
    });
    const planned = await planning.planRootBinding(
      planning.createRootRecord(rootInfo('Folder', ROOT), 'Folder', 'setting-up'),
    );
    fixture.engine.planRootBinding.mockResolvedValue(planned);

    const made = await fixture.actions.makeAkashic('Folder', 'folder');

    expect(fixture.api.createRoot).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{32}$/), 'Folder', 'folder');
    expect(fixture.api.putPlacement).toHaveBeenCalledWith(made.rootId, 'Folder');
    expect(fixture.engine.planRootBinding).toHaveBeenCalledWith(expect.objectContaining({ path: 'Folder' }));
    expect(fixture.engine.bindRoot).toHaveBeenCalledWith(
      expect.objectContaining({ rootId: made.rootId, state: 'setting-up' }),
      expect.objectContaining({
        attachments: 1,
        localOnly: [expect.objectContaining({ path: 'Note.md', kind: 'note' })],
      }),
      expect.any(Function),
    );
    expect(planned.reservedLocalPaths).not.toContain('Sibling.md');
  });

  it('failed Make Akashic rolls back locally and trashes the provisional server root', async () => {
    const fixture = setup();
    const vault = new MemoryVault({ 'Folder/Note.md': 'user bytes stay' });
    fixture.engine.bindRoot.mockImplementation(async (record: RootRecord) => {
      await fixture.registry.putRoot(record);
      throw new Error('binding failed');
    });

    await expect(fixture.actions.makeAkashic('Folder', 'folder')).rejects.toThrow('binding failed');

    const rootId = fixture.api.createRoot.mock.calls[0]![0];
    expect(fixture.engine.rollbackRootSetup).toHaveBeenCalledExactlyOnceWith(rootId);
    expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(rootId);
    expect(fixture.order.slice(-2)).toEqual([`rollback:${rootId}`, `trash:${rootId}`]);
    await expect(fixture.coordinator.wait(rootId)).resolves.toBe('cancelled');
    expect(fixture.engine.rootRecord(rootId)).toBeNull();
    expect((await fixture.registry.roots()).some((root) => root.rootId === rootId)).toBe(false);
    expect(await vault.readText('Folder/Note.md')).toBe('user bytes stay');
  });

  it.each(['createRoot', 'putPlacement'] as const)(
    'disposing while %s is pending rolls back without binding or touching user files',
    async (pendingCall) => {
      const fixture = setup();
      const gate = deferred<void>();
      const vault = new MemoryVault({ 'Folder/Note.md': 'user bytes stay' });
      fixture.api.createRoot.mockImplementation(async (id: string, name: string) => {
        if (pendingCall === 'createRoot') await gate.promise;
        return rootInfo(name, id);
      });
      fixture.api.putPlacement.mockImplementation(async () => {
        if (pendingCall === 'putPlacement') await gate.promise;
      });
      fixture.engine.bindRoot.mockImplementation(async () => {
        await vault.writeText('Folder/Note.md', 'binding touched user bytes');
        return { committed: true, connected: true };
      });

      const making = fixture.actions.makeAkashic('Folder', 'folder');
      await vi.waitFor(() => {
        expect(fixture.api[pendingCall]).toHaveBeenCalledOnce();
      });
      fixture.actions.stop();
      gate.resolve();

      await expect(making).rejects.toThrow();
      const rootId = fixture.api.createRoot.mock.calls[0]![0];
      expect(fixture.engine.bindRoot).not.toHaveBeenCalled();
      expect(fixture.engine.rollbackRootSetup).toHaveBeenCalledExactlyOnceWith(rootId);
      expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(rootId);
      expect(fixture.order.slice(-2)).toEqual([`rollback:${rootId}`, `trash:${rootId}`]);
      expect(fixture.engine.rootRecord(rootId)).toBeNull();
      expect((await fixture.registry.roots()).some((root) => root.rootId === rootId)).toBe(false);
      expect(await vault.readText('Folder/Note.md')).toBe('user bytes stay');
    },
  );

  it('an uncommitted Make Akashic restores the descriptive interruption message', async () => {
    const fixture = setup();
    fixture.engine.bindRoot.mockResolvedValue({ committed: false, connected: false });

    await expect(fixture.actions.makeAkashic('Folder', 'folder'))
      .rejects.toThrow('Akashic folder setup was interrupted');
  });

  it('stopping root actions cancels outstanding setup claims', async () => {
    const fixture = setup();
    const claim = fixture.coordinator.claim(ROOT);
    const waiting = fixture.coordinator.wait(ROOT);

    fixture.actions.stop();

    await expect(waiting).resolves.toBe('cancelled');
    expect(() => claim.complete()).not.toThrow();
  });

  it('owner deleting a top trashes the root', async () => {
    const fixture = setup();

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(fixture.prompt).not.toHaveBeenCalled();
  });

  it.each([
    ['leave', 'Leave', async (fixture: ReturnType<typeof setup>) => {
      expect(fixture.api.leave).toHaveBeenCalledWith(ROOT);
      expect(fixture.engine.stopRoot).not.toHaveBeenCalled();
    }],
    ['move-back', 'Move back', async (fixture: ReturnType<typeof setup>) => {
      expect(fixture.engine.restoreRoot).toHaveBeenCalledWith(ROOT);
      expect(fixture.api.leave).not.toHaveBeenCalled();
    }],
  ] as const)('grantee deleting a top asks Leave or Move back (%s)', async (choice, _label, assertion) => {
    const fixture = setup({ ...record(), role: 'editor', ownerName: 'Alex' });
    fixture.prompt.mockResolvedValue(choice);

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.prompt).toHaveBeenCalledWith({
      message: "Leave ‘Projects’?",
      actions: [{ id: 'leave', label: 'Leave', warning: true }, { id: 'move-back', label: 'Move back' }],
    });
    await assertion(fixture);
  });

  it('dismissing a grantee top-delete confirmation moves the root back', async () => {
    const fixture = setup({ ...record(), role: 'editor', ownerName: 'Alex' });
    fixture.prompt.mockResolvedValue(null);

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.engine.restoreRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(fixture.api.leave).not.toHaveBeenCalled();
  });

  it('accepted share lands under Shared with me', async () => {
    const fixture = setup();
    fixture.engine.startRoot.mockImplementation(async (root: RootRecord): Promise<undefined> => {
      await fixture.registry.putRoot(root);
      return undefined;
    });
    fixture.api.acceptInvitation.mockResolvedValue({
      vault: { id: OTHER, name: 'Research', role: 'editor', ownerName: 'Alex' },
    });
    fixture.api.listRoots.mockResolvedValue([{
      id: OTHER, name: 'Research', kind: 'folder', role: 'editor', ownerName: 'Alex',
    }]);

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.path).toBe('Shared with me/Alex · Research');
    expect(fixture.api.putPlacement).toHaveBeenCalledWith(OTHER, 'Shared with me/Alex · Research');
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({ rootId: OTHER }));
    expect(await fixture.registry.roots()).toContainEqual(expect.objectContaining({
      rootId: OTHER,
      path: 'Shared with me/Alex · Research',
    }));
  });

  it('accepted file share starts with its authoritative kind', async () => {
    const fixture = setup();
    fixture.api.acceptInvitation.mockResolvedValue({
      vault: { id: OTHER, name: 'Map.canvas', role: 'editor', ownerName: 'Alex' },
    });
    fixture.api.listRoots.mockResolvedValue([{
      id: OTHER, name: 'Map.canvas', kind: 'file', role: 'editor', ownerName: 'Alex',
    }]);

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.kind).toBe('file');
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({
      rootId: OTHER, kind: 'file', path: 'Shared with me/Alex · Map.canvas',
    }));
  });

  it('renaming an owned root in place updates its placement and root name', async () => {
    const fixture = setup();

    await fixture.actions.placementMoved(ROOT, 'Renamed');

    expect(fixture.api.putPlacement).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.api.renameRoot).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.engine.stagePlacement).toHaveBeenCalledWith(ROOT, 'Renamed', 'Renamed');
    expect(fixture.engine.completePlacement).toHaveBeenCalledWith(ROOT, 'f'.repeat(32));
  });
});

function setup(selected: RootRecord = record(), suppliedRegistry?: Registry) {
  const roots = [selected, record(OTHER, 'Other')];
  const localItems = new Map<string, string[]>();
  const order: string[] = [];
  const memoryRegistry: Registry = {
    close: vi.fn(),
    stopped: vi.fn(async () => false),
    setStopped: vi.fn(async () => undefined),
    roots: vi.fn(async () => roots),
    putRoot: vi.fn(async (root) => {
      const index = roots.findIndex(({ rootId }) => rootId === root.rootId);
      if (index < 0) roots.push(root);
      else roots[index] = root;
    }),
    deleteRoot: vi.fn(async (rootId) => {
      const index = roots.findIndex((root) => root.rootId === rootId);
      if (index >= 0) roots.splice(index, 1);
    }),
    localItems: vi.fn(async (rootId) => [...(localItems.get(rootId) ?? [])]),
    addLocalItem: vi.fn(async (rootId, rel) => {
      localItems.set(rootId, [...(localItems.get(rootId) ?? []), rel]);
      order.push(`local:${rel}`);
    }),
    downloadMode: vi.fn(async () => null),
    setDownloadMode: vi.fn(async () => undefined),
    accountCursor: vi.fn(async () => 0),
    setAccountCursor: vi.fn(async () => undefined),
    autoAdd: vi.fn(async () => true),
    setAutoAdd: vi.fn(async () => undefined),
    pendingLocalItems: vi.fn(async () => []),
    completeLocalItem: vi.fn(async () => undefined),
    localPaths: vi.fn(async () => []),
    reserveLocalPath: vi.fn(async () => undefined),
    rebasePaths: vi.fn(async () => undefined),
    deferredVaultChanges: vi.fn(async () => []),
    deferVaultChanges: vi.fn(async () => undefined),
    completeVaultChange: vi.fn(async () => undefined),
  };
  const registry = suppliedRegistry ?? memoryRegistry;
  const engine = {
    rootRecord: vi.fn((rootId: string) => roots.find((candidate) => candidate.rootId === rootId) ?? null),
    createRootRecord: vi.fn((info: RootInfo, path: string, state: RootRecord['state'] = 'active') => ({
      rootId: info.id, name: info.name, kind: info.kind, role: info.role, ownerName: info.ownerName,
      storeName: `akashic-records-sync:test:${info.id}`, path, state,
    })),
    placementAvailable: vi.fn(async () => true),
    planRootBinding: vi.fn(async () => EMPTY_PLAN),
    bindRoot: vi.fn<RootActionEngine['bindRoot']>(async () => ({ committed: true, connected: true })),
    startRoot: vi.fn(async (_record: RootRecord) => undefined),
    stopRoot: vi.fn(async () => undefined),
    rollbackRootSetup: vi.fn(async (rootId: string) => {
      await registry.deleteRoot(rootId);
      order.push(`rollback:${rootId}`);
    }),
    placeholderCount: vi.fn(() => 0),
    refreshPlacements: vi.fn(async () => { order.push('refresh'); }),
    forgetSubtree: vi.fn(async (_rootId: string, rel: string) => { order.push(`forget:${rel}`); }),
    restoreRoot: vi.fn(async () => undefined),
    updatePlacement: vi.fn(async () => undefined),
    stagePlacement: vi.fn(async (rootId: string, path: string, name?: string) => {
      const pendingPlacement = { intentId: 'f'.repeat(32), path, ...(name === undefined ? {} : { name }) };
      const root = roots.find((candidate) => candidate.rootId === rootId)!;
      await registry.putRoot({ ...root, path, pendingPlacement });
      return pendingPlacement;
    }),
    completePlacement: vi.fn(async (rootId: string, intentId: string) => {
      const root = (await registry.roots()).find((candidate) => candidate.rootId === rootId);
      if (root?.pendingPlacement?.intentId !== intentId) return;
      const updated = { ...root };
      delete updated.pendingPlacement;
      await registry.putRoot(updated);
    }),
  };
  const api = {
    createRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    putPlacement: vi.fn(async () => undefined),
    renameRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    trashRoot: vi.fn(async (rootId: string) => { order.push(`trash:${rootId}`); }),
    leave: vi.fn(async () => undefined),
    acceptInvitation: vi.fn(),
    listRoots: vi.fn(async (): Promise<RootInfo[]> => []),
    listPlacements: vi.fn(async () => []),
  };
  const prompt = vi.fn<RootActionPrompt>(async () => null);
  const coordinator = new RootActionCoordinator();
  const actions = new RootActions({ engine: engine as RootActionEngine, registry, api, prompt, coordinator });
  return { actions, engine, registry, api, prompt, coordinator, order };
}

function record(rootId = ROOT, name = 'Projects'): RootRecord {
  return {
    rootId, name, kind: 'folder', role: 'owner', ownerName: 'Me',
    storeName: `akashic-records-sync:test:${rootId}`, path: name, state: 'active',
  };
}

function rootInfo(name: string, id: string): RootInfo {
  return { id, name, kind: 'folder', role: 'owner', ownerName: 'Me' };
}

function node(
  id: string,
  parentId: string | null,
  name: string,
  path: string,
  kind: LocalNode['kind'],
): LocalNode {
  return { id, parentId, name, path, kind, revision: 1, syncedSha256: null, mtime: 1, size: 1 };
}

function tree(
  store: Awaited<ReturnType<typeof openLocalStore>>,
  vault: MemoryVault,
  api: ConstructorParameters<typeof TreeSync>[0]['api'],
): TreeSync {
  return new TreeSync({
    api,
    store,
    adapter: vault,
    vaultId: ROOT,
    deviceName: 'Laptop',
    docs: {
      noteCreatedLocally: vi.fn(async () => undefined),
      noteChangedRemotely: vi.fn(async () => undefined),
      noteRemoved: vi.fn(async () => undefined),
      upload: vi.fn(async () => undefined),
    },
    files: NOOP_FILE_HOOKS,
    maxFileBytes: () => 1024,
  });
}

async function realStopFixture() {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const idb = new IDBFactory();
  const registry = await openRegistry('stop-real-engine', idb);
  const noteA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const downloaded = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const placeholder = 'cccccccccccccccccccccccccccccccc';
  const noteB = 'dddddddddddddddddddddddddddddddd';
  const version = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const userId = '66666666666666666666666666666666';
  const sessionId = '77777777777777777777777777777777';
  const records: RootRecord[] = [
    { rootId: ROOT, name: 'Projects', kind: 'folder', role: 'owner', ownerName: 'Me',
      storeName: 'stop-store-a', path: 'Projects', state: 'active' },
    { rootId: OTHER, name: 'Other', kind: 'folder', role: 'owner', ownerName: 'Me',
      storeName: 'stop-store-b', path: 'Other', state: 'active' },
  ];
  for (const item of records) await registry.putRoot(item);
  const noteHash = await hashText('note stays');
  const downloadHash = await hashText('download stays');
  const otherHash = await hashText('other stays');
  const storeA = await openLocalStore('stop-store-a', idb);
  await storeA.setBinding(testBinding(ROOT, 'Projects', userId));
  await storeA.mutate({ putNodes: [
    { ...node(noteA, null, 'Note.md', 'Note.md', 'note'), syncedSha256: noteHash, size: 10 },
    { ...node(downloaded, null, 'download.bin', 'download.bin', 'file'),
      syncedSha256: downloadHash, size: 14, contentVersionId: version, contentSize: 14 },
    { ...node(placeholder, null, 'cold.bin', 'cold.bin', 'file'), syncedSha256: null,
      size: 0, contentVersionId: version, contentSize: 25 * 1024 * 1024 },
  ] });
  await storeA.putFileState({ nodeId: placeholder, versionId: version, sha256: await hashText('remote cold'),
    size: 25 * 1024 * 1024, mtime: 0, status: 'placeholder', pinned: false,
    placeholderPath: 'cold.bin' } as FileState & { placeholderPath: string });
  storeA.close();
  const storeB = await openLocalStore('stop-store-b', idb);
  await storeB.setBinding(testBinding(OTHER, 'Other', userId));
  await storeB.mutate({ putNodes: [
    { ...node(noteB, null, 'Note.md', 'Note.md', 'note'), syncedSha256: otherHash, size: 11 },
  ] });
  storeB.close();
  const vault = new MemoryVault({
    'Projects/Note.md': 'note stays',
    'Projects/download.bin': 'download stays',
    'Projects/cold.bin': '',
    'Other/Note.md': 'other stays',
  });
  const roots = new Map<string, Array<Record<string, unknown>>>([
    [ROOT, [
      serverNode(noteA, 'Note.md', 'note', noteHash),
      serverNode(downloaded, 'download.bin', 'file', null, version, downloadHash, 14),
      serverNode(placeholder, 'cold.bin', 'file', null, version, await hashText('remote cold'), 25 * 1024 * 1024),
    ]],
    [OTHER, [serverNode(noteB, 'Note.md', 'note', otherHash)]],
  ]);
  const runtimeApi = {
    listVaults: async () => ({ vaults: [] }),
    listRoots: async () => records.map((item) => ({ id: item.rootId, name: item.name,
      kind: item.kind, role: item.role, ownerName: item.ownerName })),
    people: async () => ({ people: [], invitations: null }),
    capabilities: async () => ({
      service: { name: 'test', instance: 'test', version: 'test' },
      api: { version: 2, revision: 0, supported_versions: [2] },
      capabilities: [],
      auth: { user: { id: userId, email: null, display_name: 'Me', role: 'owner' },
        device_session_id: sessionId, device_name: 'Laptop' },
      sync: { url: 'ws://service.test/v2/sync' },
    }),
    getTree: async (rootId: string) => ({ seq: 0, nodes: roots.get(rootId) ?? [] }),
    applyOps: vi.fn(async () => ({ results: [] })),
    getAccessToken: async () => 'token',
    onUnauthorized: async () => null,
    getFeed: async (_rootId: string, after: number) => ({ events: [], last_seq: after, reset: false }),
    issuePasses: async () => ({ passes: [] }),
    storage: async () => ({ used_bytes: 0, quota_bytes: 1_000_000_000,
      max_file_bytes: 268_435_456, piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }),
    putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }),
    cancelUpload: vi.fn(async () => undefined),
    cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async () => new Uint8Array()),
    putContentThumbnail: vi.fn(async () => undefined),
    getContentThumbnail: vi.fn(async () => null),
    putVersionThumbnail: vi.fn(async () => undefined),
    getVersionThumbnail: vi.fn(async () => null),
  } as unknown as SyncEngineApi;
  const engine = new SyncEngine({
    api: runtimeApi,
    registry,
    openStore: (name) => openLocalStore(name, idb),
    deleteStore: (name) => deleteTestDatabase(idb, name),
    adapter: vault,
    serviceUrl: 'https://service.test/',
    userId,
    deviceName: 'Laptop',
    deviceSessionId: sessionId,
    openFeedSocket: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
      send: () => undefined, close: () => undefined }),
    clock: new FakeClock(),
    isMobile: true,
    createThumbnailRenderer: () => ({ render: async () => null }),
  });
  await engine.startAll();
  const api = {
    createRoot: vi.fn(), putPlacement: vi.fn(async () => undefined), renameRoot: vi.fn(),
    trashRoot: vi.fn(), leave: vi.fn(), acceptInvitation: vi.fn(),
    listRoots: vi.fn(async () => []), listPlacements: vi.fn(async () => []),
  };
  const prompt = vi.fn<RootActionPrompt>(async () => 'stop');
  const actions = new RootActions({
    engine, registry, api, prompt, coordinator: new RootActionCoordinator(), clock: new FakeClock(),
  });
  const otherStore = await openLocalStore('stop-store-b', idb);
  return { idb, registry, vault, engine, api, prompt, actions, otherStore, otherNoteId: noteB };
}

function testBinding(rootId: string, name: string, userId: string): Binding {
  return { serviceUrl: 'https://service.test/', vaultId: rootId, vaultName: name,
    userId, boundAt: 1, role: 'owner', ownerName: 'Me' };
}

function serverNode(
  id: string,
  name: string,
  kind: 'note' | 'file',
  textSha256: string | null,
  versionId?: string,
  sha256?: string,
  size?: number,
) {
  return { id, parent_id: null, name, kind, revision: 1, text_sha256: textSha256,
    content: versionId === undefined ? null : {
      version_id: versionId, sha256: sha256!, size: size!, seq: 1,
    } };
}

async function hashText(text: string): Promise<string> {
  return sha256Bytes(new TextEncoder().encode(text));
}

function deleteTestDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('database deletion failed'));
    request.onblocked = () => reject(new Error('database deletion blocked'));
  });
}
