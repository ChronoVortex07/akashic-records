import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BindingPlan } from '../src/sync/binding';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import { RootActions, type RootActionEngine, type RootActionPrompt } from '../src/sync/rootActions';
import type { Registry, RootRecord } from '../src/sync/registry';
import type { RootInfo } from '../src/sync/rootsContract';
import { openLocalStore, type LocalNode } from '../src/sync/store';
import { NOOP_FILE_HOOKS, TreeSync } from '../src/sync/tree';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import { MemoryVault } from './memoryVault';
import { FakeEl } from './stubs/obsidian';

const ROOT = '11111111111111111111111111111111';
const OTHER = '22222222222222222222222222222222';
const INVITE = '33333333333333333333333333333333';
const EMPTY_PLAN: BindingPlan = {
  identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0, reservedLocalPaths: [],
};

afterEach(() => vi.unstubAllGlobals());

describe('RootActions', () => {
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
    const fixture = setup();
    fixture.prompt.mockResolvedValue('stop');
    fixture.engine.placeholderCount.mockReturnValue(2);

    await fixture.actions.stopSyncing(ROOT);

    expect(fixture.prompt).toHaveBeenCalledWith({
      message: "Stop syncing ‘Projects’ on this device? 2 files not downloaded here will be removed.",
      actions: [{ id: 'stop', label: 'Stop syncing', warning: true }, { id: 'cancel', label: 'Cancel' }],
    });
    expect(fixture.engine.stopRoot).toHaveBeenCalledExactlyOnceWith(ROOT, 'stop');
    expect(fixture.engine.stopRoot).not.toHaveBeenCalledWith(OTHER, expect.anything());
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

  it('owner deleting a top trashes the root', async () => {
    const fixture = setup();

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(fixture.prompt).not.toHaveBeenCalled();
  });

  it.each([
    ['leave', 'Leave', async (fixture: ReturnType<typeof setup>) => {
      expect(fixture.api.leave).toHaveBeenCalledWith(ROOT);
      expect(fixture.engine.stopRoot).toHaveBeenCalledWith(ROOT, 'left');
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
    fixture.api.acceptInvitation.mockResolvedValue({
      vault: { id: OTHER, name: 'Research', role: 'editor', ownerName: 'Alex' },
    });

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.path).toBe('Shared with me/Alex · Research');
    expect(fixture.api.putPlacement).toHaveBeenCalledWith(OTHER, 'Shared with me/Alex · Research');
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({ rootId: OTHER }));
  });

  it('renaming an owned root in place updates its placement and root name', async () => {
    const fixture = setup();

    await fixture.actions.placementMoved(ROOT, 'Renamed');

    expect(fixture.api.putPlacement).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.api.renameRoot).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.engine.updatePlacement).toHaveBeenCalledWith(ROOT, 'Renamed', 'Renamed');
  });
});

function setup(selected: RootRecord = record()) {
  const roots = [selected, record(OTHER, 'Other')];
  const localItems = new Map<string, string[]>();
  const order: string[] = [];
  const registry: Registry = {
    close: vi.fn(),
    roots: vi.fn(async () => roots),
    putRoot: vi.fn(async () => undefined),
    deleteRoot: vi.fn(async () => undefined),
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
  };
  const engine = {
    rootRecord: vi.fn((rootId: string) => roots.find((candidate) => candidate.rootId === rootId) ?? null),
    createRootRecord: vi.fn((info: RootInfo, path: string, state: RootRecord['state'] = 'active') => ({
      rootId: info.id, name: info.name, kind: info.kind, role: info.role, ownerName: info.ownerName,
      storeName: `akashic-records-sync:test:${info.id}`, path, state,
    })),
    placementAvailable: vi.fn(async () => true),
    planRootBinding: vi.fn(async () => EMPTY_PLAN),
    bindRoot: vi.fn(async () => ({ committed: true, connected: true })),
    startRoot: vi.fn(async () => undefined),
    stopRoot: vi.fn(async () => undefined),
    placeholderCount: vi.fn(() => 0),
    refreshPlacements: vi.fn(async () => { order.push('refresh'); }),
    forgetSubtree: vi.fn(async (_rootId: string, rel: string) => { order.push(`forget:${rel}`); }),
    restoreRoot: vi.fn(async () => undefined),
    updatePlacement: vi.fn(async () => undefined),
  };
  const api = {
    createRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    putPlacement: vi.fn(async () => undefined),
    renameRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    trashRoot: vi.fn(async () => undefined),
    leave: vi.fn(async () => undefined),
    acceptInvitation: vi.fn(),
    listRoots: vi.fn(async () => []),
    listPlacements: vi.fn(async () => []),
  };
  const prompt = vi.fn<RootActionPrompt>(async () => null);
  const actions = new RootActions({ engine: engine as RootActionEngine, registry, api, prompt });
  return { actions, engine, registry, api, prompt, order };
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
