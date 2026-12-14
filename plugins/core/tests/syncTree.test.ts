import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { VaultAdapter } from '../src/sync/adapter';
import type { FeedEvent, NodeView, OpResult, TreeOp, TreeSnapshot } from '../src/sync/contract';
import type { FileHooks } from '../src/sync/files';
import { sha256Bytes } from '../src/sync/hash';
import { PlacedRootAdapter } from '../src/sync/placedAdapter';
import { PlacementIndex } from '../src/sync/placements';
import { migrateLegacyBinding, openRegistry, type RootRecord } from '../src/sync/registry';
import { RoleGate } from '../src/sync/roleGate';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { TreeSync, type DocHooks, type TreeApi } from '../src/sync/tree';
import { deferred } from './helpers';
import { MemoryVault } from './memoryVault';

const VAULT_ID = '10101010101010101010101010101010';
const NOTE_ID = '20202020202020202020202020202020';
const FOLDER_ID = '30303030303030303030303030303030';
const SERVER_FOLDER_ID = '40404040404040404040404040404040';
const CHILD_ID = '50505050505050505050505050505050';
const COLLISION_ID = '60606060606060606060606060606060';

const view = (overrides: Partial<NodeView> = {}): NodeView => ({
  id: NOTE_ID,
  parent_id: null,
  name: 'Note.md',
  kind: 'note',
  revision: 1,
  text_sha256: null,
  ...overrides,
  content: overrides.content ?? null,
  mount: overrides.mount ?? null,
});

const localNode = (overrides: Partial<LocalNode> = {}): LocalNode => ({
  id: NOTE_ID,
  parentId: null,
  name: 'Note.md',
  kind: 'note',
  revision: 1,
  path: 'Note.md',
  syncedSha256: null,
  mtime: 1,
  size: 4,
  ...overrides,
});

class RecordingDocs implements DocHooks {
  readonly created: string[] = [];
  readonly changed: string[][] = [];
  readonly removed: string[] = [];
  readonly uploads: string[] = [];

  async noteCreatedLocally(nodeId: string): Promise<void> {
    this.created.push(nodeId);
  }

  async noteChangedRemotely(nodeIds: string[]): Promise<void> {
    this.changed.push(nodeIds);
  }

  async noteRemoved(nodeId: string): Promise<void> {
    this.removed.push(nodeId);
  }

  async upload(nodeId: string): Promise<void> {
    this.uploads.push(nodeId);
  }
}

class RecordingFiles implements FileHooks {
  readonly created: string[] = [];
  readonly changed: string[] = [];
  readonly removed: string[] = [];
  readonly beforeRemoval: string[] = [];

  async fileCreatedLocally(id: string): Promise<void> { this.created.push(id); }
  async fileContentChanged(id: string): Promise<void> { this.changed.push(id); }
  async fileRemoved(id: string): Promise<void> { this.removed.push(id); }
  async beforeRemoteRemoval(id: string, _mode: 'permanent' | 'trash'): Promise<void> { this.beforeRemoval.push(id); }
}

const makeStore = (() => {
  let sequence = 0;
  return () => openLocalStore(`tree-sync-${sequence++}`, new IDBFactory());
})();

const makeTree = (
  api: TreeApi,
  store: LocalStore,
  adapter: VaultAdapter,
  docs = new RecordingDocs(),
  files = new RecordingFiles(),
  maxFileBytes = () => 268_435_456,
) => ({
  docs,
  files,
  tree: new TreeSync({ api, store, adapter, vaultId: VAULT_ID, deviceName: 'Phone', docs, files, maxFileBytes }),
});

function captureFileRenames(adapter: MemoryVault): (tree: TreeSync) => Promise<void> {
  const events: { oldPath: string; path: string }[] = [];
  const rename = adapter.rename.bind(adapter);
  adapter.rename = async (oldPath, path) => {
    await rename(oldPath, path);
    events.push({ oldPath, path });
  };
  return async (tree) => {
    for (const event of events.splice(0)) {
      await tree.onLocalChange({ type: 'rename', kind: 'file', ...event });
    }
  };
}

const okFor = (op: TreeOp, revision = 1): OpResult => ({
  op_id: op.op_id,
  status: 'ok',
  node: op.type === 'delete'
    ? null
    : view({
      id: op.node_id,
      parent_id: op.parent_id ?? null,
      name: op.name ?? 'Note.md',
      kind: op.kind ?? 'note',
      revision,
    }),
});

beforeAll(() => {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('TreeSync local operation queue', () => {
  describe.each(['none', 'ancestry', 'source path'] as const)('vacated mount path with %s retained ownership', (ownership) => {
    async function renamedMount() {
      const store = await makeStore();
      const retained = ownership === 'none' ? [] : [localNode({ id: CHILD_ID,
        parentId: ownership === 'ancestry' ? FOLDER_ID : null, path: 'Shared/x.md', name: 'x.md' })];
      await store.mutate({ putNodes: [localNode({ id: FOLDER_ID, name: 'Shared', path: 'Shared', kind: 'folder' }), ...retained] });
      const adapter = new MemoryVault(ownership === 'none' ? {} : { 'Shared/x.md': 'retained draft' });
      await adapter.createFolder('Shared');
      const api = { getTree: vi.fn(async (): Promise<TreeSnapshot> => ({ seq: 1, nodes: [] })),
        applyOps: vi.fn(async (_root: string, ops: TreeOp[]) => ({ results: ops.map((op) => okFor(op)) })) };
      const mount = view({ id: FOLDER_ID, name: 'Renamed', kind: 'folder', revision: 2,
        mount: { rootId: SERVER_FOLDER_ID, kind: 'folder' } });
      const first = makeTree(api, store, adapter);
      await first.tree.applyRemote([{ seq: 1, kind: 'root.mounted', node_id: FOLDER_ID, node: mount }]);
      first.tree.dispose();
      // Identity ownership must survive restart, without reserving the old path.
      const next = makeTree(api, store, adapter);
      await next.tree.start();
      return { ...next, api, adapter, store, retained, mount };
    }

    it('sends local folder and note creates at the vacated mount path to the parent', async () => {
      const f = await renamedMount();
      try {
        await f.adapter.createFolder('Shared');
        await f.tree.onLocalChange({ type: 'create', path: 'Shared', kind: 'folder' });
        await f.adapter.writeText('Shared/x.md', 'new parent note');
        await f.tree.onLocalChange({ type: 'create', path: 'Shared/x.md', kind: 'file' });
        const calls = f.api.applyOps.mock.calls;
        expect(calls.map(([root]) => root)).toEqual([VAULT_ID, VAULT_ID]);
        const ops = calls.flatMap(([, operations]) => operations);
        expect(ops).toEqual([
          expect.objectContaining({ type: 'create', name: 'Shared', kind: 'folder', parent_id: null }),
          expect.objectContaining({ type: 'create', name: 'x.md', kind: 'note', parent_id: ops[0]?.node_id }),
        ]);
        expect(ops.map(({ node_id }) => node_id)).not.toContain(CHILD_ID);
        expect(f.docs.created).toEqual([ops[1]!.node_id]);
        expect(f.tree.trackedNodes().get(ops[1]!.node_id)?.path).toBe('Shared/x.md');
        await f.adapter.rename('Shared', 'Reused');
        await f.tree.onLocalChange({ type: 'rename', oldPath: 'Shared', path: 'Reused', kind: 'folder' });
        expect((await f.store.nodes()).filter(({ id }) => id === CHILD_ID)).toEqual(f.retained);
        expect(await f.adapter.readText('Reused/x.md')).toBe('new parent note');
        if (ownership !== 'none') expect(await f.adapter.readText('Renamed/x.md')).toBe('retained draft');
        expect(await f.store.queued()).toEqual([]);
      } finally { f.tree.dispose(); f.store.close(); }
    });

    it('applies remote folder and note upserts at the vacated mount path to disk', async () => {
      const f = await renamedMount();
      try {
        const folder = view({ id: COLLISION_ID, name: 'Shared', kind: 'folder' });
        const note = view({ id: NOTE_ID, parent_id: COLLISION_ID, name: 'x.md', text_sha256: 'a'.repeat(64) });
        await f.tree.applyRemote([
          { seq: 2, kind: 'node.upsert', node_id: folder.id, node: folder },
          { seq: 3, kind: 'node.upsert', node_id: note.id, node: note },
        ]);
        expect(await f.adapter.stat('Shared/x.md')).toMatchObject({ size: 0 });
        expect(await f.adapter.readText('Shared/x.md')).toBe('');
        expect(f.docs.changed).toEqual([[NOTE_ID]]);
        expect(f.tree.trackedNodes().get(NOTE_ID)?.path).toBe('Shared/x.md');
        // A subsequent relist must preserve both the handed-over row and new parent content.
        f.api.getTree.mockResolvedValue({ seq: 3, nodes: [f.mount, folder, note] });
        await f.tree.relist();
        await f.tree.applyRemote([{ seq: 4, kind: 'node.upsert', node_id: folder.id,
          node: { ...folder, name: 'Reused', revision: 2 } }]);
        expect(f.tree.trackedNodes().get(NOTE_ID)?.path).toBe('Reused/x.md');
        expect(await f.adapter.readText('Reused/x.md')).toBe('');
        expect((await f.store.nodes()).filter(({ id }) => id === CHILD_ID)).toEqual(f.retained);
        expect(f.api.applyOps).not.toHaveBeenCalled();
        expect(f.adapter.calls.filter(({ method }) => method === 'trash' || method === 'deleteFile')).toEqual([]);
        if (ownership !== 'none') expect(await f.adapter.readText('Renamed/x.md')).toBe('retained draft');
      } finally { f.tree.dispose(); f.store.close(); }
    });
  });

  describe.each([
    ['replacement < retained < mount', NOTE_ID, FOLDER_ID, SERVER_FOLDER_ID],
    ['replacement < mount < retained', NOTE_ID, SERVER_FOLDER_ID, FOLDER_ID],
    ['retained < replacement < mount', FOLDER_ID, NOTE_ID, SERVER_FOLDER_ID],
    ['retained < mount < replacement', SERVER_FOLDER_ID, NOTE_ID, FOLDER_ID],
    ['mount < replacement < retained', FOLDER_ID, SERVER_FOLDER_ID, NOTE_ID],
    ['mount < retained < replacement', SERVER_FOLDER_ID, FOLDER_ID, NOTE_ID],
  ])('restart after mount path reuse (%s)', (_order, replacementId, retainedId, mountId) => {
    it.each(['delete', 'rename'] as const)('sends a local %s of the replacement to the parent', async (action) => {
      const store = await makeStore();
      const retained = localNode({ id: retainedId, parentId: mountId, name: 'x.md', path: 'Shared/x.md' });
      await store.mutate({ putNodes: [localNode({ id: mountId, name: 'Shared', path: 'Shared', kind: 'folder' }), retained] });
      const adapter = new MemoryVault({ 'Shared/x.md': 'retained draft' });
      const api = { getTree: vi.fn(async (): Promise<TreeSnapshot> => ({ seq: 3, nodes: [] })),
        applyOps: vi.fn(async (_root: string, ops: TreeOp[]) => ({
          results: ops.map((op) => okFor({ ...op, parent_id: COLLISION_ID }, 2)),
        })) };
      const first = makeTree(api, store, adapter);
      const restarted = makeTree(api, store, adapter);
      try {
        const mount = view({ id: mountId, name: 'Renamed', kind: 'folder', revision: 2,
          mount: { rootId: CHILD_ID, kind: 'folder' } });
        await first.tree.applyRemote([{ seq: 1, kind: 'root.mounted', node_id: mountId, node: mount }]);
        const folder = view({ id: COLLISION_ID, name: 'Shared', kind: 'folder' });
        const replacement = view({ id: replacementId, parent_id: COLLISION_ID, name: 'x.md' });
        await first.tree.applyRemote([
          { seq: 2, kind: 'node.upsert', node_id: folder.id, node: folder },
          { seq: 3, kind: 'node.upsert', node_id: replacement.id, node: replacement },
        ]);
        await adapter.writeText('Shared/x.md', 'new parent note');
        expect((await store.nodes()).find(({ id }) => id === replacementId)).toMatchObject({ path: 'Shared/x.md' });
        expect((await store.nodes()).find(({ id }) => id === mountId)).toMatchObject({ mountRetainedNodeIds: [retainedId] });
        first.tree.dispose();

        // Restart only after both identities occupy the same durable source path.
        await restarted.tree.start();
        expect(api.applyOps).not.toHaveBeenCalled();
        if (action === 'delete') {
          await adapter.deleteFile('Shared/x.md');
          await restarted.tree.onLocalChange({ type: 'delete', path: 'Shared/x.md', kind: 'file' });
        } else {
          await adapter.rename('Shared/x.md', 'Shared/y.md');
          await restarted.tree.onLocalChange({ type: 'rename', oldPath: 'Shared/x.md', path: 'Shared/y.md', kind: 'file' });
        }
        expect(api.applyOps).toHaveBeenCalledExactlyOnceWith(VAULT_ID, [expect.objectContaining({
          type: action, node_id: replacementId, expected_revision: 1,
          ...(action === 'rename' ? { name: 'y.md' } : {}),
        })]);
        const nodes = await store.nodes();
        expect(nodes.find(({ id }) => id === retainedId)).toEqual(retained);
        expect(await adapter.readText('Renamed/x.md')).toBe('retained draft');
        expect(restarted.docs.removed).toEqual(action === 'delete' ? [replacementId] : []);
        if (action === 'delete') expect(nodes.find(({ id }) => id === replacementId)).toBeUndefined();
        else {
          expect(nodes.find(({ id }) => id === replacementId)).toMatchObject({ parentId: COLLISION_ID, path: 'Shared/y.md' });
          expect(await adapter.readText('Shared/y.md')).toBe('new parent note');
        }
        expect(await store.queued()).toEqual([]);
      } finally { first.tree.dispose(); restarted.tree.dispose(); store.close(); }
    });
  });

  it('parent relist after a split never removes the subtree', async () => {
    const store = await makeStore();
    const subtree = [localNode({ id: CHILD_ID, parentId: FOLDER_ID, path: 'Shared/Note.md' }),
      localNode({ id: COLLISION_ID, parentId: FOLDER_ID, name: 'asset.bin', kind: 'file', path: 'Shared/asset.bin' })];
    await store.mutate({ putNodes: [localNode({ id: FOLDER_ID, name: 'Shared', path: 'Shared', kind: 'folder' }), ...subtree] });
    const adapter = new MemoryVault({ 'Shared/Note.md': 'unsynced words', 'Shared/asset.bin': 'bytes' });
    const mount = view({ id: FOLDER_ID, name: 'Shared', kind: 'folder', mount: { rootId: SERVER_FOLDER_ID, kind: 'folder' } });
    const api = { getTree: vi.fn(async () => ({ seq: 1, nodes: [mount] })), applyOps: vi.fn(async () => ({ results: [] })) };
    const onMounted = vi.fn(async () => undefined);
    const docs = new RecordingDocs();
    const files = new RecordingFiles();
    const tree = new TreeSync({ api, store, adapter, vaultId: VAULT_ID, deviceName: 'Phone', docs, files,
      maxFileBytes: () => 1000, host: { onMounted } });
    await tree.relist();
    await tree.onLocalChange({ type: 'create', path: 'Shared/New.md', kind: 'file' });
    await tree.onLocalChange({ type: 'delete', path: 'Shared/Note.md', kind: 'file' });
    await tree.adoptUntrackedFiles();
    await tree.relist();
    expect(adapter.calls.filter(({ method }) => method === 'trash' || method === 'deleteFile')).toEqual([]);
    expect(api.applyOps).not.toHaveBeenCalled();
    expect(await store.queued()).toEqual([]);
    expect((await store.nodes()).filter(({ id }) => id !== FOLDER_ID)).toEqual(subtree);
    expect(await adapter.readText('Shared/Note.md')).toBe('unsynced words');
    expect(await adapter.readText('Shared/asset.bin')).toBe('bytes');
    expect(docs.removed).toEqual([]);
    expect(files.removed).toEqual([]);
    expect(onMounted).toHaveBeenCalledExactlyOnceWith(FOLDER_ID, SERVER_FOLDER_ID, 'folder');
    tree.dispose(); store.close();
  });

  it('an old upsert carrying mount starts the mount once', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ id: FOLDER_ID, name: 'Shared', path: 'Shared', kind: 'folder', revision: 4 })] });
    const adapter = new MemoryVault({ 'Shared/Note.md': 'local' });
    const onMounted = vi.fn(async () => undefined);
    const tree = new TreeSync({ api: { getTree: async () => ({ seq: 0, nodes: [] }), applyOps: async () => ({ results: [] }) },
      store, adapter, vaultId: VAULT_ID, deviceName: 'Phone', docs: new RecordingDocs(), files: new RecordingFiles(),
      maxFileBytes: () => 1000, host: { onMounted } });
    const node = view({ id: FOLDER_ID, name: 'Shared', kind: 'folder', mount: { rootId: SERVER_FOLDER_ID, kind: 'folder' } });
    await tree.applyRemote([{ seq: 2, kind: 'node.upsert', node_id: FOLDER_ID, node },
      { seq: 3, kind: 'root.mounted', node_id: FOLDER_ID, node }]);
    expect(onMounted).toHaveBeenCalledExactlyOnceWith(FOLDER_ID, SERVER_FOLDER_ID, 'folder');
    expect((await store.nodes())[0]!.revision).toBe(4);
    tree.dispose(); store.close();
  });

  it('a file mount preserves the moved file and pending hooks through restart', async () => {
    const store = await makeStore();
    const original = localNode();
    await store.mutate({ putNodes: [original] });
    const adapter = new MemoryVault({ 'Note.md': 'draft' });
    const mount = view({ id: FOLDER_ID, mount: { rootId: SERVER_FOLDER_ID, kind: 'file' } });
    const api = { getTree: async () => ({ seq: 1, nodes: [mount] }), applyOps: vi.fn(async () => ({ results: [] })) };
    const { tree, docs } = makeTree(api, store, adapter);
    await tree.relist();
    await store.mutate({ putPendingHooks: [{ nodeId: NOTE_ID, kind: 'upload' }] });
    tree.dispose();
    const next = makeTree(api, store, adapter, docs);
    await next.tree.start(); await next.tree.relist();
    expect((await store.nodes()).find(({ id }) => id === NOTE_ID)).toEqual(original);
    expect(await store.pendingHooks()).toEqual([{ nodeId: NOTE_ID, kind: 'upload' }]);
    expect(next.tree.trackedNodes().size).toBe(0);
    expect(docs.uploads).toEqual([]); expect(docs.changed).toEqual([]);
    expect(adapter.calls.filter(({ method }) => method === 'trash' || method === 'deleteFile' || method === 'createEmptyFile')).toEqual([]);
    expect(api.applyOps).not.toHaveBeenCalled();
    expect(await adapter.readText('Note.md')).toBe('draft');
    next.tree.dispose(); store.close();
  });

  it('moved results leave the queued operation untouched for adoption', async () => {
    const store = await makeStore();
    const operation = { op_id: CHILD_ID, type: 'rename' as const, node_id: NOTE_ID, name: 'Edited.md', expected_revision: 1 };
    await store.mutate({ putNodes: [localNode()], enqueueOps: [operation] });
    const api = { getTree: async () => ({ seq: 0, nodes: [] }), applyOps: vi.fn(async () => ({ results: [
      { op_id: CHILD_ID, status: 'moved' as const, rootId: SERVER_FOLDER_ID, node: null },
    ] })) };
    const { tree } = makeTree(api, store, new MemoryVault({ 'Note.md': 'local' }));
    await tree.flush();
    expect(await store.queued()).toEqual([operation]);
    expect(await store.nodes()).toEqual([localNode()]);
    tree.dispose(); store.close();
  });

  it.each(['file', 'note', 'folder', 'mount'] as const)('defers a missing-source %s move over an unverified occupant', async (item) => {
    const store = await makeStore();
    const kind = item === 'mount' ? 'folder' : item;
    const mount = item === 'mount' ? { rootId: SERVER_FOLDER_ID, kind: 'folder' as const } : undefined;
    const name = kind === 'file' ? 'New.bin' : kind === 'note' ? 'New.md' : 'New';
    const old = localNode({ kind, path: 'Old', name: 'Old', mount });
    await store.mutate({ putNodes: [old] });
    const adapter = new MemoryVault();
    if (kind === 'file') adapter.addHiddenFile(name, 'private');
    else if (kind === 'note') await adapter.writeText(name, 'private');
    else await adapter.createFolder(name);
    const { tree } = makeTree({ getTree: vi.fn(), applyOps: vi.fn() }, store, adapter);
    await expect(tree.applyRemotePage([
      { seq: 2, kind: 'node.upsert', node_id: NOTE_ID, node: view({ kind, name, revision: 2, mount }) },
      { seq: 3, kind: 'node.removed', node_id: NOTE_ID, node: null },
    ], false, 3)).rejects.toThrow();
    expect(await store.nodes()).toEqual([old]);
    expect(await store.deferred()).toHaveLength(2);
    expect(await adapter.pathExists(name)).toBe(true);
  });

  it('owner removal leaves a folder that replaced a tracked note untouched', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode()] });
    const adapter = new MemoryVault({ 'Note.md/Private.md': 'local' });
    const { tree } = makeTree(fileApi(), store, adapter);
    await tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 2);
    expect(await adapter.readText('Note.md/Private.md')).toBe('local');
    expect(await store.nodes()).toEqual([]);
    tree.dispose();
    store.close();
  });

  it.each([false, true])('a removal whose local path is already absent skips trashing (removed by hook=%s)', async (removedByHook) => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault(removedByHook ? { 'scan.pdf': '' } : {});
    const { tree, files } = makeTree(fileApi(), store, adapter);
    if (removedByHook) files.beforeRemoteRemoval = async () => adapter.deleteFile('scan.pdf');
    await tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 2);
    expect(adapter.calls.some((call) => call.method === 'trash')).toBe(false);
    expect(await store.nodes()).toEqual([]);
    expect(await store.deferred()).toEqual([]);
    tree.dispose();
    store.close();
  });

  it('persists an op before sending and retries it after a network failure without duplicating', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'text' });
    const calls: TreeOp[][] = [];
    let attempt = 0;
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        calls.push(ops);
        expect((await store.queued()).map(
          ({ retryCount: _retryCount, originPath: _originPath, ...wire }) => wire,
        )).toEqual(ops);
        if (attempt++ === 0) throw new Error('offline');
        return { results: ops.map((op) => okFor(op)) };
      }),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'create', path: 'Note.md', kind: 'file' });
    const queued = await store.queued();
    expect(queued).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(queued.map(({ retryCount: _retryCount, originPath: _originPath, ...wire }) => wire));

    await tree.flush();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(await store.queued()).toEqual([]);
    expect(docs.created).toEqual([queued[0]!.node_id]);
    expect(docs.uploads).toEqual([queued[0]!.node_id]);
  });

  it('keeps the post-create upload hook durable and replays it after restart', async () => {
    const idb = new IDBFactory();
    const databaseName = 'tree-sync-upload-hook-restart';
    const firstStore = await openLocalStore(databaseName, idb);
    const adapter = new MemoryVault({ 'Closed.md': 'closed note text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: ops.map((operation) => okFor(operation)),
      })),
    };
    const failingDocs = new RecordingDocs();
    failingDocs.upload = vi.fn(async () => {
      throw new Error('upload unavailable');
    });
    const first = makeTree(api, firstStore, adapter, failingDocs).tree;

    await expect(first.onLocalChange({ type: 'create', path: 'Closed.md', kind: 'file' }))
      .rejects.toThrow('upload unavailable');
    const created = (await firstStore.nodes()).find((node) => node.path === 'Closed.md')!;
    expect(await firstStore.queued()).toEqual([]);
    expect(await firstStore.pendingHooks()).toEqual([{ kind: 'upload', nodeId: created.id }]);

    const reopened = await openLocalStore(databaseName, idb);
    const replayed = new RecordingDocs();
    await makeTree(api, reopened, adapter, replayed).tree.start();

    expect(replayed.uploads).toEqual([created.id]);
    expect(await reopened.pendingHooks()).toEqual([]);
  });

  it('case-only rename round trips', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ name: 'note.md', path: 'note.md' })] });
    const adapter = new MemoryVault({ 'note.md': 'text' });
    await adapter.rename('note.md', 'Note.md');
    adapter.calls.splice(0);
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        sent.push(...ops);
        return { results: ops.map((op) => okFor(op, 2)) };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'rename', oldPath: 'note.md', path: 'Note.md', kind: 'file' });
    expect(sent).toMatchObject([{ type: 'rename', node_id: NOTE_ID, name: 'Note.md' }]);

    await tree.applyRemote([{
      seq: 2,
      kind: 'node.upsert',
      node_id: NOTE_ID,
      node: view({ name: 'note.md', revision: 3 }),
    }]);

    expect(adapter.calls).toContainEqual({ method: 'rename', from: 'Note.md', to: 'note.md' });
    expect(await store.nodes()).toContainEqual(expect.objectContaining({ path: 'note.md', name: 'note.md' }));
  });

  it('re-applies a conflicting rename once on the current revision with a fresh operation id', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ name: 'Before.md', path: 'Before.md' })] });
    const adapter = new MemoryVault({ 'Before.md': 'text' });
    await adapter.rename('Before.md', 'Local.md');
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        sent.push(...ops);
        const operation = ops[0]!;
        if (sent.length === 1) {
          return {
            results: [{
              op_id: operation.op_id,
              status: 'conflict' as const,
              node: view({ name: 'Remote.md', revision: 2 }),
            }],
          };
        }
        return {
          results: [{
            op_id: operation.op_id,
            status: 'ok' as const,
            node: view({ name: 'Local.md', revision: 3 }),
          }],
        };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'rename', oldPath: 'Before.md', path: 'Local.md', kind: 'file' });

    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      type: 'rename',
      node_id: NOTE_ID,
      name: 'Local.md',
      expected_revision: 2,
    });
    expect(sent[1]!.op_id).not.toBe(sent[0]!.op_id);
    expect(await store.queued()).toEqual([]);
  });

  it('two devices creating the same folder end with one folder and reparent local children', async () => {
    const store = await makeStore();
    const provisionalFolder = localNode({
      id: FOLDER_ID,
      name: 'Shared',
      kind: 'folder',
      path: 'Shared',
      mtime: 0,
      size: 0,
    });
    const child = localNode({ id: CHILD_ID, parentId: FOLDER_ID, name: 'Child.md', path: 'Shared/Child.md' });
    await store.mutate({
      putNodes: [provisionalFolder, child],
      enqueueOps: [{
        op_id: '70707070707070707070707070707070',
        type: 'create',
        node_id: FOLDER_ID,
        parent_id: null,
        name: 'Shared',
        kind: 'folder',
      }, {
        op_id: '80808080808080808080808080808080',
        type: 'create',
        node_id: CHILD_ID,
        parent_id: FOLDER_ID,
        name: 'Child.md',
        kind: 'note',
      }],
    });
    const adapter = new MemoryVault({ 'Shared/Child.md': 'child' });
    const batches: TreeOp[][] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        batches.push(ops);
        if (batches.length === 1) {
          return {
            results: [
              {
                op_id: ops[0]!.op_id,
                status: 'name_taken' as const,
                node: view({ id: SERVER_FOLDER_ID, name: 'Shared', kind: 'folder' }),
              },
              { op_id: ops[1]!.op_id, status: 'invalid_parent' as const, node: null },
            ],
          };
        }
        return { results: ops.map((op) => okFor(op)) };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.flush();

    const nodes = await store.nodes();
    expect(nodes).not.toContainEqual(expect.objectContaining({ id: FOLDER_ID }));
    expect(nodes).toContainEqual(expect.objectContaining({ id: SERVER_FOLDER_ID, path: 'Shared' }));
    expect(nodes).toContainEqual(expect.objectContaining({ id: CHILD_ID, parentId: SERVER_FOLDER_ID }));
    expect(batches[1]).toEqual([
      expect.objectContaining({ type: 'create', node_id: CHILD_ID, parent_id: SERVER_FOLDER_ID }),
    ]);
    expect(await store.queued()).toEqual([]);
  });

  it('a note name taken on the server keeps both with "(from <device>)"', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'local' });
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        sent.push(...ops);
        const op = ops[0]!;
        if (sent.length === 1) {
          return {
            results: [{
              op_id: op.op_id,
              status: 'name_taken' as const,
              node: view({ id: COLLISION_ID }),
            }],
          };
        }
        return { results: [okFor(op)] };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'create', path: 'Note.md', kind: 'file' });

    expect(sent.map((op) => op.name)).toEqual(['Note.md', 'Note (from Phone).md']);
    expect(adapter.calls).toContainEqual({
      method: 'rename',
      from: 'Note.md',
      to: 'Note (from Phone).md',
    });
    expect(await adapter.stat('Note.md')).not.toBeNull();
    expect(await adapter.readText('Note (from Phone).md')).toBe('local');
    expect(await store.queued()).toEqual([]);
  });

  it('renames an offline rename collision to a conflict copy and retries once', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ name: 'Before.md', path: 'Before.md' })] });
    const adapter = new MemoryVault({ 'Before.md': 'local text' });
    await adapter.rename('Before.md', 'Taken.md');
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [view({ name: 'Before.md' })] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        sent.push(...ops);
        return {
          results: ops.map((op) => sent.length === 1
            ? { op_id: op.op_id, status: 'name_taken' as const, node: view({ id: COLLISION_ID, name: 'Taken.md' }) }
            : { op_id: op.op_id, status: 'ok' as const, node: view({ name: op.name ?? 'Before.md', revision: 2 }) }),
        };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'rename', oldPath: 'Before.md', path: 'Taken.md', kind: 'file' });

    expect(sent.map((operation) => operation.name)).toEqual(['Taken.md', 'Taken (from Phone).md']);
    expect(await adapter.readText('Taken (from Phone).md')).toBe('local text');
    expect(await adapter.stat('Taken.md')).toBeNull();
    expect(await store.queued()).toEqual([]);
  });

  it('turns an offline move collision into a server rename followed by the move', async () => {
    const from = localNode({ id: FOLDER_ID, name: 'From', kind: 'folder', path: 'From', mtime: 0, size: 0 });
    const to = localNode({ id: SERVER_FOLDER_ID, name: 'To', kind: 'folder', path: 'To', mtime: 0, size: 0 });
    const note = localNode({ parentId: FOLDER_ID, path: 'From/Note.md' });
    const store = await makeStore();
    await store.mutate({ putNodes: [from, to, note] });
    const adapter = new MemoryVault({ 'From/Note.md': 'local text', 'To/keep.pdf': 'attachment' });
    await adapter.rename('From/Note.md', 'To/Note.md');
    const batches: TreeOp[][] = [];
    let serverName = 'Note.md';
    let serverParent = FOLDER_ID;
    let revision = 1;
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        batches.push(ops);
        if (batches.length === 1) {
          return { results: [{
            op_id: ops[0]!.op_id,
            status: 'name_taken' as const,
            node: view({ id: COLLISION_ID, parent_id: SERVER_FOLDER_ID }),
          }] };
        }
        return { results: ops.map((op) => {
          if (op.type === 'rename') serverName = op.name!;
          if (op.type === 'move') serverParent = op.parent_id!;
          return {
            op_id: op.op_id,
            status: 'ok' as const,
            node: view({ name: serverName, parent_id: serverParent, revision: ++revision }),
          };
        }) };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'rename', oldPath: 'From/Note.md', path: 'To/Note.md', kind: 'file' });

    expect(batches[1]?.map((operation) => operation.type)).toEqual(['rename', 'move']);
    expect(batches[1]?.[0]?.name).toBe('Note (from Phone).md');
    expect(batches[1]?.[1]?.parent_id).toBe(SERVER_FOLDER_ID);
    expect(await adapter.readText('To/Note (from Phone).md')).toBe('local text');
    expect(await store.queued()).toEqual([]);
  });

  it('dequeues invalid_parent, adopts the server placement and leaves a visible note', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ name: 'Note.md', path: 'Missing/Note.md' })],
      enqueueOps: [{
        op_id: 'abababababababababababababababab',
        type: 'move',
        node_id: NOTE_ID,
        parent_id: FOLDER_ID,
        expected_revision: 1,
        originPath: 'Missing/Note.md',
      }],
    });
    const adapter = new MemoryVault({ 'Missing/Note.md': 'local text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 1, nodes: [view()] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: [{ op_id: ops[0]!.op_id, status: 'invalid_parent' as const, node: null }],
      })),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.flush();

    expect(await store.queued()).toEqual([]);
    expect(await adapter.readText('Note.md')).toBe('local text');
    expect(await store.unsyncable()).toContainEqual(expect.objectContaining({
      path: 'Note.md',
      nodeId: NOTE_ID,
    }));
  });

  it('re-creates a rename whose server node disappeared and unblocks its removal event', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ name: 'Mine.md', path: 'Mine.md' })],
      enqueueOps: [{
        op_id: 'acacacacacacacacacacacacacacacac',
        type: 'rename',
        node_id: NOTE_ID,
        name: 'Mine.md',
        expected_revision: 1,
        originPath: 'Mine.md',
      }],
      putDeferred: [{
        key: 'feed:2',
        event: { seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null },
      }],
    });
    const adapter = new MemoryVault({ 'Mine.md': 'local text' });
    let first = true;
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: ops.map((op) => {
          if (first) {
            first = false;
            return { op_id: op.op_id, status: 'not_found' as const, node: null };
          }
          return okFor(op);
        }),
      })),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.flush();

    const nodes = await store.nodes();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ path: 'Mine.md', kind: 'note' });
    expect(nodes[0]!.id).not.toBe(NOTE_ID);
    expect(await adapter.readText('Mine.md')).toBe('local text');
    expect(await store.queued()).toEqual([]);
    expect(await store.deferred()).toEqual([]);
    expect(docs.created).toContain(nodes[0]!.id);
    expect(docs.uploads).toContain(nodes[0]!.id);
  });

  it('lets a later offline delete win when rename recovery finds the server node missing', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ name: 'Mine.md', path: 'Mine.md' })],
      enqueueOps: [{
        op_id: 'bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc',
        type: 'rename',
        node_id: NOTE_ID,
        name: 'Mine.md',
        expected_revision: 1,
        originPath: 'Mine.md',
      }, {
        op_id: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
        type: 'delete',
        node_id: NOTE_ID,
        expected_revision: 1,
        originPath: 'Mine.md',
      }],
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, operations: TreeOp[]) => ({
        results: operations.map((operation) => ({
          op_id: operation.op_id,
          status: 'not_found' as const,
          node: null,
        })),
      })),
    };
    const { tree, docs } = makeTree(api, store, new MemoryVault());

    await tree.flush();

    expect(await store.queued()).toEqual([]);
    expect(await store.nodes()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(docs.created).toEqual([]);
    expect(docs.removed).toEqual([NOTE_ID]);
  });

  it('drops a delete that the server already considers absent', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode()],
      enqueueOps: [{
        op_id: 'adadadadadadadadadadadadadadadad',
        type: 'delete',
        node_id: NOTE_ID,
        expected_revision: 1,
      }],
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: [{ op_id: ops[0]!.op_id, status: 'not_found' as const, node: null }],
      })),
    };
    const { tree } = makeTree(api, store, new MemoryVault());

    await tree.flush();

    expect(await store.queued()).toEqual([]);
    expect(await store.nodes()).toEqual([]);
  });

  it('a refused delete reads as refused for a forget that shares its queued operation', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ id: FOLDER_ID, name: 'Shared', path: 'Shared', kind: 'folder' })] });
    const answer = deferred<void>();
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [view({ id: FOLDER_ID, name: 'Shared', kind: 'folder' })] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        await answer.promise;
        return { results: ops.map((op) => ({ op_id: op.op_id, status: 'nested_root' as const, node: null })) };
      }),
    };
    const { tree } = makeTree(api, store, new MemoryVault());
    const flush = vi.spyOn(tree, 'flush');

    const deleting = tree.onLocalChange({ type: 'delete', path: 'Shared', kind: 'folder' });
    await vi.waitFor(() => expect(api.applyOps).toHaveBeenCalledOnce());
    const forgetting = tree.forgetSubtree(FOLDER_ID);
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(2));
    answer.resolve();
    await deleting;

    await expect(forgetting).resolves.toBe(false);
    expect(api.applyOps).toHaveBeenCalledOnce();
    expect(await store.queued()).toEqual([]);
  });

  it('a refused delete whose restore fails stays queued and is retried', async () => {
    const timers: Array<() => void> = [];
    vi.stubGlobal('window', {
      setTimeout: (callback: () => void) => { timers.push(callback); return timers.length; },
      clearTimeout: () => undefined,
    });
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ id: FOLDER_ID, name: 'Shared', path: 'Shared', kind: 'folder' })],
      enqueueOps: [{ op_id: 'adadadadadadadadadadadadadadadad', type: 'delete', node_id: FOLDER_ID, expected_revision: 1 }],
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [view({ id: FOLDER_ID, name: 'Shared', kind: 'folder' })] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: ops.map((op) => ({ op_id: op.op_id, status: 'nested_root' as const, node: null })),
      })),
    };
    let failures = 1;
    const host = {
      onMounted: vi.fn(async () => undefined),
      prepareNestedDeleteUndo: vi.fn(async () => { if (failures-- > 0) throw new Error('disk busy'); }),
    };
    const tree = new TreeSync({ api, store, adapter: new MemoryVault(), vaultId: VAULT_ID, deviceName: 'Phone',
      docs: new RecordingDocs(), files: new RecordingFiles(), maxFileBytes: () => 268_435_456, host });

    try {
      await expect(tree.flush()).rejects.toThrow('disk busy');
      expect((await store.queued()).map(({ op_id }) => op_id)).toEqual(['adadadadadadadadadadadadadadadad']);
      expect(timers).toHaveLength(1);

      timers[0]!();
      await vi.waitFor(async () => expect(await store.queued()).toEqual([]));
      expect(api.applyOps).toHaveBeenCalledTimes(2);
      expect(host.prepareNestedDeleteUndo).toHaveBeenCalledTimes(2);
    } finally {
      vi.stubGlobal('window', { setTimeout, clearTimeout });
    }
  });

  it('sends at most 100 persisted operations per request and preserves order', async () => {
    const store = await makeStore();
    for (let index = 0; index < 101; index++) {
      const suffix = index.toString(16).padStart(32, '0');
      await store.mutate({ enqueueOps: [{ op_id: suffix, type: 'delete', node_id: suffix }] });
    }
    const sizes: number[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        sizes.push(ops.length);
        return { results: ops.map((op) => ({ op_id: op.op_id, status: 'ok' as const, node: null })) };
      }),
    };
    const { tree } = makeTree(api, store, new MemoryVault());

    await tree.flush();

    expect(sizes).toEqual([100, 1]);
    expect(await store.queued()).toEqual([]);
  });

  it('ignores local events for excluded and invalid paths without touching the adapter', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({
      '.obsidian/photo.png': 'binary-ish',
      '.trash/README': 'extensionless',
      'bad:name.md': 'invalid',
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter);
    const changes = [
      { type: 'create', path: '.obsidian/photo.png', kind: 'file' },
      { type: 'modify', path: '.obsidian/photo.png', kind: 'file' },
      { type: 'rename', oldPath: 'old.png', path: '.obsidian/photo.png', kind: 'file' },
      { type: 'delete', path: '.obsidian/photo.png', kind: 'file' },
      { type: 'create', path: '.trash/README', kind: 'file' },
      { type: 'modify', path: '.trash/README', kind: 'file' },
      { type: 'rename', oldPath: 'OLD', path: '.trash/README', kind: 'file' },
      { type: 'delete', path: '.trash/README', kind: 'file' },
      { type: 'create', path: 'bad:name.md', kind: 'file' },
      { type: 'modify', path: 'bad:name.md', kind: 'file' },
      { type: 'rename', oldPath: 'old.md', path: 'bad:name.md', kind: 'file' },
      { type: 'delete', path: 'bad:name.md', kind: 'file' },
    ] as const;

    for (const change of changes) await tree.onLocalChange(change);

    expect(await store.queued()).toEqual([]);
    expect(adapter.calls).toEqual([]);
    expect(api.applyOps).not.toHaveBeenCalled();
  });

  it('does not expose local metadata when the atomic node-and-queue commit fails', async () => {
    const durable = await makeStore();
    let fail = true;
    const store = new Proxy(durable, {
      get(target, property, receiver) {
        if (property === 'mutate') {
          return async (mutation: Parameters<LocalStore['mutate']>[0]) => {
            if (fail) throw new Error('simulated transaction abort');
            await durable.mutate(mutation);
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const adapter = new MemoryVault({ 'Crash.md': 'text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => { throw new Error('offline'); }),
    };
    const { tree } = makeTree(api, store, adapter);

    await expect(tree.onLocalChange({ type: 'create', path: 'Crash.md', kind: 'file' }))
      .rejects.toThrow('simulated transaction abort');
    expect(await durable.nodes()).toEqual([]);
    expect(await durable.queued()).toEqual([]);

    fail = false;
    await tree.onLocalChange({ type: 'create', path: 'Crash.md', kind: 'file' });
    expect(await durable.nodes()).toHaveLength(1);
    expect(await durable.queued()).toHaveLength(1);
  });

  it('persists invalid-name status, leaves the file, and retries only after rename', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Rejected.md': 'local' });
    const seen: TreeOp[] = [];
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        seen.push(...ops);
        return {
          results: ops.map((operation) => seen.length === 1
            ? { op_id: operation.op_id, status: 'invalid_name' as const, node: null }
            : okFor(operation)),
        };
      }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'create', path: 'Rejected.md', kind: 'file' });
    expect(await adapter.readText('Rejected.md')).toBe('local');
    expect(await store.unsyncable()).toEqual([
      expect.objectContaining({ path: 'Rejected.md', reason: 'invalid_name' }),
    ]);

    adapter.calls.splice(0);
    await tree.onLocalChange({ type: 'create', path: 'Rejected.md', kind: 'file' });
    expect(seen).toHaveLength(1);
    expect(adapter.calls).toEqual([]);

    await adapter.rename('Rejected.md', 'Accepted.md');
    await tree.onLocalChange({
      type: 'rename',
      oldPath: 'Rejected.md',
      path: 'Accepted.md',
      kind: 'file',
    });
    expect(seen.at(-1)).toMatchObject({ type: 'create', name: 'Accepted.md' });
    expect(await store.unsyncable()).toEqual([]);
  });
});

describe('TreeSync remote reconciliation', () => {
  it('preserves an occupied untracked note before adopting a remote create and uploads the copy', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'local-only text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: ops.map((operation) => okFor(operation)),
      })),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.applyRemote([{
      seq: 1,
      kind: 'node.upsert',
      node_id: NOTE_ID,
      node: view({ text_sha256: 'a'.repeat(64) }),
    }]);

    expect(await adapter.readText('Note (from Phone).md')).toBe('local-only text');
    expect(await adapter.readText('Note.md')).toBe('');
    const copy = (await store.nodes()).find((node) => node.path === 'Note (from Phone).md');
    expect(copy).toBeDefined();
    expect(docs.changed).toContainEqual([NOTE_ID]);
    expect(docs.created).toContain(copy!.id);
    expect(docs.uploads).toContain(copy!.id);
    expect(await store.bindingJournal()).toEqual([]);
  });

  // Final review C1: the create after the inventory used writeText, which replaced the racing note.
  it('a remote create never overwrites a note that appeared after the relist inventory', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault();
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 3, nodes: [view({ text_sha256: 'a'.repeat(64) })] })),
      applyOps: vi.fn(async (_vaultId: string, operations: TreeOp[]) => ({
        results: operations.map((operation) => okFor(operation)),
      })),
    };
    const list = adapter.list.bind(adapter);
    let raced = false;
    vi.spyOn(adapter, 'list').mockImplementation(async () => {
      const entries = await list();
      if (!raced) {
        raced = true;
        await adapter.writeText('Note.md', 'racing local text');
      }
      return entries;
    });
    const { tree } = makeTree(api, store, adapter);

    await tree.relist();

    expect(raced).toBe(true);
    expect(await adapter.readText('Note (from Phone).md')).toBe('racing local text');
    expect(await adapter.readText('Note.md')).toBe('');
    expect((await store.nodes()).map((stored) => stored.path).sort()).toEqual(['Note (from Phone).md', 'Note.md']);
  });

  it('re-creating a tracked note never overwrites a local note that appeared after the relist inventory', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ syncedSha256: 'a'.repeat(64) })] });
    const adapter = new MemoryVault();
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 3, nodes: [view({ text_sha256: 'a'.repeat(64) })] })),
      applyOps: vi.fn(async (_vaultId: string, operations: TreeOp[]) => ({
        results: operations.map((operation) => okFor(operation)),
      })),
    };
    const list = adapter.list.bind(adapter);
    let raced = false;
    vi.spyOn(adapter, 'list').mockImplementation(async () => {
      const entries = await list();
      if (!raced) {
        raced = true;
        await adapter.writeText('Note.md', 'racing local text');
      }
      return entries;
    });
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.relist();

    expect(raced).toBe(true);
    // The tracked branch re-creates a missing note; the racing file stays, and the note's
    // changed hook (not an overwrite) reconciles it with the shared text.
    expect(await adapter.readText('Note.md')).toBe('racing local text');
    expect(adapter.calls).not.toContainEqual({ method: 'writeText', path: 'Note.md', text: '' });
    expect(docs.changed).toContainEqual([NOTE_ID]);
    expect((await store.nodes()).map((stored) => stored.path)).toEqual(['Note.md']);
  });

  it.each(['viewer', 'editor'] as const)('retiring a displaced id preserves the relist replacement for a %s', async (role) => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'old work' });
    await store.mutate({ putNodes: [localNode()] });
    const gate = new RoleGate({ adapter, store, clock: { now: () => 0 }, notice: vi.fn(),
      tree: { trackedNodes: () => new Map(), restore: vi.fn() } });
    await gate.initialize({ serviceUrl: 'https://example.test', vaultId: VAULT_ID, userId: CHILD_ID,
      vaultName: 'Shared', boundAt: 0, role });
    const docs = new RecordingDocs();
    const changed = docs.noteChangedRemotely.bind(docs);
    docs.noteChangedRemotely = async (ids) => {
      await changed(ids);
      if (ids.includes(CHILD_ID)) await adapter.writeText('Note.md', 'new content');
    };
    const tree = new TreeSync({ store, adapter, roleGate: gate, docs, files: new RecordingFiles(),
      api: { getTree: async () => ({ seq: 2, nodes: [view({ id: CHILD_ID, text_sha256: 'a'.repeat(64) })] }),
        applyOps: vi.fn() }, vaultId: VAULT_ID, deviceName: 'Phone', maxFileBytes: () => 268_435_456 });
    try {
      await tree.start();
      await tree.relist();
      expect(await adapter.readText('Note.md')).toBe('new content');
      expect(tree.shareableNodeId('Note.md', 'note')).toBe(CHILD_ID);
      expect(docs.removed).toContain(NOTE_ID);
      expect((await store.nodes()).map((n) => n.id)).not.toContain(NOTE_ID);
      if (role === 'editor') expect(await adapter.readText('Note (from Phone).md')).toBe('old work');
    } finally { tree.dispose(); gate.dispose(); store.close(); }
  });

  it('keeps a newly queued conflict copy protected through the rest of a relist', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'local-only text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({
        seq: 3,
        nodes: [view({ text_sha256: 'a'.repeat(64) })],
      })),
      applyOps: vi.fn(async (_vaultId: string, operations: TreeOp[]) => ({
        results: operations.map((operation) => okFor(operation)),
      })),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.relist();

    expect(await adapter.readText('Note (from Phone).md')).toBe('local-only text');
    expect((await store.nodes()).map((stored) => stored.path).sort()).toEqual([
      'Note (from Phone).md',
      'Note.md',
    ]);
    expect(adapter.calls).not.toContainEqual({ method: 'trash', path: 'Note (from Phone).md' });
  });

  it('updates every descendant path atomically after a remote folder rename', async () => {
    const folder = localNode({ id: FOLDER_ID, name: 'Before', kind: 'folder', path: 'Before', mtime: 0, size: 0 });
    const child = localNode({ parentId: FOLDER_ID, path: 'Before/Note.md' });
    const store = await makeStore();
    await store.mutate({ putNodes: [folder, child] });
    const adapter = new MemoryVault({ 'Before/Note.md': 'child text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.applyRemote([{
      seq: 2,
      kind: 'node.upsert',
      node_id: FOLDER_ID,
      node: view({ id: FOLDER_ID, name: 'After', kind: 'folder', revision: 2 }),
    }]);
    const storedChild = (await store.nodes()).find((node) => node.id === NOTE_ID)!;
    await adapter.processText(storedChild.path, (text) => `${text} edited`);

    expect(storedChild.path).toBe('After/Note.md');
    expect(await adapter.readText('After/Note.md')).toBe('child text edited');
    expect(adapter.calls).toContainEqual({ method: 'processText', path: 'After/Note.md' });
  });

  it('records a changed hook for a differing relist and replays it after restart', async () => {
    const idb = new IDBFactory();
    const databaseName = 'tree-sync-changed-hook-restart';
    const firstStore = await openLocalStore(databaseName, idb);
    await firstStore.mutate({ putNodes: [localNode({ syncedSha256: 'old-hash' })] });
    const adapter = new MemoryVault({ 'Note.md': 'old text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({
        seq: 2,
        nodes: [view({ revision: 2, text_sha256: 'new-hash' })],
      })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const failingDocs = new RecordingDocs();
    failingDocs.noteChangedRemotely = vi.fn(async () => {
      throw new Error('document pull unavailable');
    });
    const first = makeTree(api, firstStore, adapter, failingDocs).tree;

    await expect(first.relist()).rejects.toThrow('document pull unavailable');
    expect(await firstStore.pendingHooks()).toEqual([{ kind: 'noteChangedRemotely', nodeId: NOTE_ID }]);

    const reopened = await openLocalStore(databaseName, idb);
    const replayed = new RecordingDocs();
    await makeTree(api, reopened, adapter, replayed).tree.start();

    expect(replayed.changed).toEqual([[NOTE_ID]]);
    expect(await reopened.pendingHooks()).toEqual([]);
  });

  it('removes tracked notes from a remote folder deletion but preserves an untracked attachment', async () => {
    const folder = localNode({ id: FOLDER_ID, name: 'Folder', kind: 'folder', path: 'Folder', mtime: 0, size: 0 });
    const child = localNode({ parentId: FOLDER_ID, path: 'Folder/Note.md' });
    const store = await makeStore();
    await store.mutate({ putNodes: [folder, child] });
    const adapter = new MemoryVault({
      'Folder/Note.md': 'tracked',
      'Folder/local.pdf': 'not synced',
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.applyRemote([{ seq: 2, kind: 'node.removed', node_id: FOLDER_ID, node: null }]);

    expect(await adapter.stat('Folder/Note.md')).toBeNull();
    expect(await adapter.readText('Folder/local.pdf')).toBe('not synced');
    expect(await adapter.stat('Folder')).not.toBeNull();
    expect(adapter.calls).not.toContainEqual({ method: 'trash', path: 'Folder' });
    expect(await store.nodes()).toEqual([]);
  });

  it('replays a remote folder removal after a transient listing failure', async () => {
    const folder = localNode({ id: FOLDER_ID, kind: 'folder', name: 'Folder', path: 'Folder' });
    const store = await makeStore();
    await store.mutate({ putNodes: [folder] });
    const adapter = new MemoryVault();
    await adapter.createFolder('Folder');
    const list = adapter.listPath.bind(adapter);
    const listing = vi.spyOn(adapter, 'listPath').mockImplementation(async (path) => {
      if (path === 'Folder') throw new Error('listing unavailable');
      return list(path);
    });
    const { tree } = makeTree({ getTree: vi.fn(), applyOps: vi.fn() }, store, adapter);
    const event: FeedEvent = { seq: 2, kind: 'node.removed', node_id: FOLDER_ID, node: null };
    await expect(tree.applyRemotePage([event], false, 2)).rejects.toThrow('listing unavailable');
    expect(await store.nodes()).toEqual([folder]);
    expect(await store.deferred()).toMatchObject([{ event }]);
    expect(await adapter.pathExists('Folder')).toBe(true);
    listing.mockRestore();
    await tree.applyRemotePage([], false, 2);
    expect(await adapter.pathExists('Folder')).toBe(false);
    expect(await store.nodes()).toEqual([]);
    expect(await store.deferred()).toEqual([]);
  });

  it.each(['feed', 'relist', 'interrupted child commit', 'interrupted absent child commit'])(
    'protects a replacement at a cleared child path across shared folder replay (%s)', async (route) => {
      const folder = localNode({ id: FOLDER_ID, kind: 'folder', name: 'Folder', path: 'Folder' });
      const child = localNode({ parentId: FOLDER_ID, path: 'Folder/Note.md' });
      const store = await makeStore();
      await store.mutate({ putNodes: [folder, child] });
      const absent = route === 'interrupted absent child commit';
      const adapter = new MemoryVault(absent ? {} : { [child.path]: 'tracked' });
      if (absent) await adapter.createFolder(folder.path);
      const roleGate = new RoleGate({ adapter, store, clock: { now: () => 0 }, notice: vi.fn(),
        tree: { trackedNodes: () => new Map([[folder.id, folder], [child.id, child]]), restore: vi.fn() } });
      await roleGate.initialize({ serviceUrl: 'https://example.test', vaultId: VAULT_ID, userId: CHILD_ID,
        vaultName: 'Shared', boundAt: 0, role: 'editor' });
      const docs = new RecordingDocs();
      const openTree = () => new TreeSync({ store, adapter, roleGate, docs, files: new RecordingFiles(),
        api: { getTree: async () => ({ seq: 2, nodes: [] }), applyOps: vi.fn() },
        vaultId: VAULT_ID, deviceName: 'Phone', maxFileBytes: () => 268_435_456 });
      const event: FeedEvent = { seq: 2, kind: 'node.removed', node_id: FOLDER_ID, node: null };
      const first = openTree();
      if (route === 'feed') {
        // A failure before the first attempt leaves the original child retryable.
        vi.spyOn(adapter, 'pathExists').mockRejectedValueOnce(new Error('lookup unavailable'));
        await expect(first.applyRemotePage([event], false, 2)).rejects.toThrow('lookup unavailable');
        expect((await store.nodes()).find((node) => node.id === child.id)).toEqual(child);
      }
      const interrupted = route === 'interrupted child commit' || absent;
      const list = adapter.listPath.bind(adapter);
      const mutate = store.mutate.bind(store);
      const failure = interrupted
        ? vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
          if (mutation.deleteNodeIds?.includes(child.id)) throw new Error('commit unavailable');
          await mutate(mutation);
        })
        : vi.spyOn(adapter, 'listPath').mockImplementation(async (path) => {
          if (path === folder.path) throw new Error('listing unavailable');
          return list(path);
        });
      await expect(route === 'relist' ? first.relist() : first.applyRemotePage([event], false, 2))
        .rejects.toThrow(interrupted ? 'commit unavailable' : 'listing unavailable');
      first.dispose();
      failure.mockRestore();
      expect(await adapter.pathExists(child.path)).toBe(false);
      if (!interrupted) expect.soft(await store.nodes()).toEqual([folder]);
      if (route !== 'relist') expect(await store.deferred()).toMatchObject([{ event }]);
      await adapter.writeText(child.path, 'private replacement');
      const restarted = openTree();
      if (route === 'relist') await restarted.relist();
      else if (interrupted) await expect.soft(restarted.applyRemotePage([], false, 2)).rejects.toThrow('Unverified');
      else await restarted.applyRemotePage([], false, 2);
      expect(adapter.calls.filter((c) => c.method === 'removePermanent' && c.path === child.path)).toHaveLength(absent ? 0 : 1);
      expect(await adapter.readText(child.path)).toBe('private replacement');
      if (interrupted) {
        expect(await store.deferred()).toMatchObject([{ event }]);
        await adapter.rename(child.path, 'Private.md');
        await restarted.applyRemotePage([], false, 2);
        expect(await adapter.readText('Private.md')).toBe('private replacement');
      }
      expect(docs.removed.filter((id) => id === child.id)).toHaveLength(1);
      expect(await store.nodes()).toEqual([]);
      expect(await store.deferred()).toEqual([]);
      restarted.dispose();
      roleGate.dispose();
    });

  it('keeps a rejected removal hook durable and completes it on retry', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode()] });
    const adapter = new MemoryVault({ 'Note.md': 'text' });
    let reject = true;
    const docs = new RecordingDocs();
    docs.noteRemoved = vi.fn(async (nodeId: string) => {
      docs.removed.push(nodeId);
      if (reject) throw new Error('document hook unavailable');
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter, docs);

    await expect(tree.applyRemotePage([
      { seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null },
    ], false, 1)).rejects.toThrow('document hook unavailable');

    expect(await store.cursor()).toBe(1);
    expect(await store.deferred()).toEqual([]);
    expect(await store.nodes()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([{ kind: 'noteRemoved', nodeId: NOTE_ID }]);

    reject = false;
    await tree.flush();

    expect(docs.removed).toEqual([NOTE_ID, NOTE_ID]);
    expect(await store.pendingHooks()).toEqual([]);
  });

  it('replays a removal hook after reopening between its commit and invocation', async () => {
    const idb = new IDBFactory();
    const databaseName = 'tree-sync-hook-commit-restart';
    const durable = await openLocalStore(databaseName, idb);
    await durable.mutate({ putNodes: [localNode()] });
    let crashAfterCommit = true;
    const crashingStore = new Proxy(durable, {
      get(target, property, receiver) {
        if (property === 'mutate') {
          return async (mutation: Parameters<LocalStore['mutate']>[0]) => {
            await durable.mutate(mutation);
            if (crashAfterCommit && (mutation.putPendingHooks?.length ?? 0) > 0) {
              crashAfterCommit = false;
              throw new Error('simulated crash after hook commit');
            }
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const adapter = new MemoryVault({ 'Note.md': 'text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const firstDocs = new RecordingDocs();
    const first = makeTree(api, crashingStore, adapter, firstDocs).tree;

    await expect(first.applyRemotePage([
      { seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null },
    ], false, 1)).rejects.toThrow('simulated crash after hook commit');

    expect(firstDocs.removed).toEqual([]);
    expect(await durable.cursor()).toBe(1);
    expect(await durable.deferred()).toEqual([]);
    expect(await durable.pendingHooks()).toEqual([{ kind: 'noteRemoved', nodeId: NOTE_ID }]);

    const reopened = await openLocalStore(databaseName, idb);
    const secondDocs = new RecordingDocs();
    await makeTree(api, reopened, adapter, secondDocs).tree.start();

    expect(secondDocs.removed).toEqual([NOTE_ID]);
    expect(await reopened.pendingHooks()).toEqual([]);
  });

  it('reopens and replays a deferred page after an offline acknowledgement', async () => {
    const idb = new IDBFactory();
    const databaseName = 'tree-sync-deferred-restart';
    const firstStore = await openLocalStore(databaseName, idb);
    await firstStore.mutate({
      putNodes: [localNode({ name: 'Local.md', path: 'Local.md' })],
      enqueueOps: [{
        op_id: '91919191919191919191919191919191',
        type: 'rename',
        node_id: NOTE_ID,
        name: 'Local.md',
        expected_revision: 1,
        retryCount: 0,
        originPath: 'Local.md',
      }],
    });
    const adapter = new MemoryVault({ 'Local.md': 'text' });
    const offline: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => { throw new Error('offline'); }),
    };
    const first = makeTree(offline, firstStore, adapter).tree;
    const remote = {
      seq: 2,
      kind: 'node.upsert' as const,
      node_id: NOTE_ID,
      node: view({ name: 'Remote.md', revision: 3 }),
    };

    await first.applyRemotePage([remote], false, 2);
    expect(await firstStore.cursor()).toBe(2);
    expect(await firstStore.deferred()).toHaveLength(1);
    expect(await adapter.stat('Local.md')).not.toBeNull();

    const reopened = await openLocalStore(databaseName, idb);
    const online: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: ops.map((operation) => okFor(operation, 2)),
      })),
    };
    const second = makeTree(online, reopened, adapter).tree;
    await second.flush();

    expect(await reopened.queued()).toEqual([]);
    expect(await reopened.deferred()).toEqual([]);
    expect(await adapter.stat('Remote.md')).not.toBeNull();
  });

  it('sends a conflict copy queued by a deferred upsert in the same reconciliation', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'local-only draft' });
    await store.mutate({ putDeferred: [{ key: 'feed:1', event: {
      seq: 1, kind: 'node.upsert', node_id: NOTE_ID,
      node: view({ text_sha256: 'a'.repeat(64) }),
    } }] });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, operations: TreeOp[]) => ({
        results: operations.map((operation) => okFor(operation)),
      })),
    };
    const { tree, docs } = makeTree(api, store, adapter);
    try {
      await tree.flush();
      expect(api.applyOps).toHaveBeenCalledExactlyOnceWith(VAULT_ID, [expect.objectContaining({
        type: 'create', name: 'Note (from Phone).md', kind: 'note',
      })]);
      expect(await store.queued()).toEqual([]);
      expect(await store.deferred()).toEqual([]);
      expect(await adapter.readText('Note (from Phone).md')).toBe('local-only draft');
      const copy = (await store.nodes()).find(({ name }) => name === 'Note (from Phone).md')!;
      expect(docs.created).toContain(copy.id);
    } finally {
      tree.dispose(); store.close();
    }
  });

  it('remote events for a path with unsent local ops wait for the queue', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ name: 'Local.md', path: 'Local.md' })],
      enqueueOps: [{
        op_id: '90909090909090909090909090909090',
        type: 'rename',
        node_id: NOTE_ID,
        name: 'Local.md',
        expected_revision: 1,
      }],
    });
    const adapter = new MemoryVault({ 'Local.md': 'text' });
    let online = false;
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        if (!online) throw new Error('offline');
        return { results: ops.map((op) => ({
          op_id: op.op_id,
          status: 'ok' as const,
          node: view({ name: 'Local.md', revision: 3 }),
        })) };
      }),
    };
    const { tree } = makeTree(api, store, adapter);
    const remote: FeedEvent = {
      seq: 2,
      kind: 'node.upsert',
      node_id: NOTE_ID,
      node: view({ name: 'Remote.md', revision: 2 }),
    };

    await tree.applyRemote([remote]);
    expect(adapter.calls.filter((call) => call.method === 'rename')).toEqual([]);

    online = true;
    await tree.flush();

    expect(await store.queued()).toEqual([]);
    expect(adapter.calls.filter((call) => call.method === 'rename')).toEqual([]);
    expect(await adapter.stat('Local.md')).not.toBeNull();
  });

  it('feed reset relists and reconciles without deleting local-only files', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Local only.md': 'keep me' });
    const snapshot: TreeSnapshot = {
      seq: 7,
      nodes: [
        view({ id: FOLDER_ID, name: 'Remote', kind: 'folder' }),
        view({ id: NOTE_ID, parent_id: FOLDER_ID, name: 'Server.md' }),
      ],
    };
    const api: TreeApi = {
      getTree: vi.fn(async () => snapshot),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.relist();

    expect(await adapter.readText('Local only.md')).toBe('keep me');
    expect(await adapter.stat('Remote')).not.toBeNull();
    expect(await adapter.stat('Remote/Server.md')).not.toBeNull();
    expect(adapter.calls).not.toContainEqual({ method: 'trash', path: 'Local only.md' });
    expect(await store.nodes()).toHaveLength(2);
  });

  it('relist defers snapshot placement for nodes whose queue remains offline', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode({ name: 'Local.md', path: 'Local.md' })],
      enqueueOps: [{
        op_id: '92929292929292929292929292929292',
        type: 'rename',
        node_id: NOTE_ID,
        name: 'Local.md',
        expected_revision: 1,
        retryCount: 0,
        originPath: 'Local.md',
      }],
    });
    const adapter = new MemoryVault({ 'Local.md': 'text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({
        seq: 4,
        nodes: [view({ name: 'Server.md', revision: 2 })],
      })),
      applyOps: vi.fn(async () => { throw new Error('offline'); }),
    };
    const { tree } = makeTree(api, store, adapter);

    await tree.relist();

    expect(await adapter.stat('Local.md')).not.toBeNull();
    expect(await adapter.stat('Server.md')).toBeNull();
    expect(await store.deferred()).toHaveLength(1);
  });

  it('persists the conflict retry and adopts the server placement after restart', async () => {
    const idb = new IDBFactory();
    const name = 'tree-sync-conflict-restart';
    const firstStore = await openLocalStore(name, idb);
    await firstStore.mutate({ putNodes: [localNode({ name: 'Local.md', path: 'Local.md' })] });
    const adapter = new MemoryVault({ 'Local.md': 'text' });
    let attempts = 0;
    const firstApi: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        attempts++;
        if (attempts > 1) throw new Error('offline after retry persisted');
        return {
          results: [{
            op_id: ops[0]!.op_id,
            status: 'conflict' as const,
            node: view({ name: 'Server.md', revision: 2 }),
          }],
        };
      }),
    };
    const first = makeTree(firstApi, firstStore, adapter).tree;

    await adapter.rename('Local.md', 'Mine.md');
    await first.onLocalChange({ type: 'rename', oldPath: 'Local.md', path: 'Mine.md', kind: 'file' });
    const retry = (await firstStore.queued())[0]!;
    expect(retry).toMatchObject({ retryCount: 1, originPath: 'Mine.md', expected_revision: 2 });

    const reopened = await openLocalStore(name, idb);
    const secondApi: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: [{
          op_id: ops[0]!.op_id,
          status: 'conflict' as const,
          node: view({ name: 'Server.md', revision: 3 }),
        }],
      })),
    };
    await makeTree(secondApi, reopened, adapter).tree.flush();

    expect(await reopened.queued()).toEqual([]);
    expect(await adapter.stat('Server.md')).not.toBeNull();
    expect(await reopened.unsyncable()).toContainEqual({
      path: 'Server.md',
      reason: 'kept Server.md; your change was Mine.md',
      nodeId: NOTE_ID,
      kind: 'note',
    });
  });

  it('drops a repeatedly conflicting delete and restores the server node', async () => {
    const store = await makeStore();
    await store.mutate({
      putNodes: [localNode()],
      enqueueOps: [{
        op_id: '93939393939393939393939393939393',
        type: 'delete',
        node_id: NOTE_ID,
        expected_revision: 1,
        retryCount: 0,
        originPath: 'Note.md',
      }],
    });
    const adapter = new MemoryVault();
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
        results: [{
          op_id: ops[0]!.op_id,
          status: 'conflict' as const,
          node: view({ revision: 3 }),
        }],
      })),
    };

    const { tree, docs } = makeTree(api, store, adapter);
    await tree.flush();

    expect(await store.queued()).toEqual([]);
    expect(await adapter.stat('Note.md')).not.toBeNull();
    expect(docs.changed).toEqual([[NOTE_ID]]);
    expect(await store.pendingHooks()).toEqual([]);
  });

  it('preserves lifecycle sequence and clears removal dedup after restoration', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode()] });
    const adapter = new MemoryVault({ 'Note.md': 'text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.applyRemote([
      { seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null },
      { seq: 2, kind: 'node.upsert', node_id: NOTE_ID, node: view({ revision: 2 }) },
    ]);
    expect(await adapter.stat('Note.md')).not.toBeNull();
    expect(docs.removed).toEqual([NOTE_ID]);
    expect(docs.changed).toEqual([[NOTE_ID]]);

    await tree.applyRemote([{ seq: 3, kind: 'node.removed', node_id: NOTE_ID, node: null }]);
    expect(docs.removed).toEqual([NOTE_ID, NOTE_ID]);
  });

  it('uses adapter rename and trash for remote moves and removals and batches content hooks', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ name: 'Old.md', path: 'Old.md' })] });
    const adapter = new MemoryVault({ 'Old.md': 'text' });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.applyRemote([
      { seq: 1, kind: 'node.upsert', node_id: NOTE_ID, node: view({ name: 'New.md', revision: 2 }) },
      { seq: 2, kind: 'note.content', node_id: NOTE_ID, node: null },
      { seq: 3, kind: 'node.removed', node_id: NOTE_ID, node: null },
    ]);

    expect(adapter.calls).toContainEqual({ method: 'rename', from: 'Old.md', to: 'New.md' });
    expect(adapter.calls).toContainEqual({ method: 'trash', path: 'New.md' });
    expect(docs.changed).toEqual([[NOTE_ID]]);
    expect(docs.removed).toEqual([NOTE_ID]);
  });
});

const FILE_VERSION = '70707070707070707070707070707070';
const fileContent = { version_id: FILE_VERSION, sha256: 'a'.repeat(64), size: 4, seq: 1 };
const incomingContent = {
  sha256: 'b'.repeat(64),
  size: 100,
  received: 25,
  device_name: 'Android phone',
  thumbnail: false,
};
const fileView = (overrides: Partial<NodeView> = {}): NodeView => view({
  name: 'scan.pdf', kind: 'file', content: fileContent, ...overrides,
});
const fileNode = (overrides: Partial<LocalNode> = {}): LocalNode => localNode({
  name: 'scan.pdf', path: 'scan.pdf', kind: 'file', syncedSha256: fileContent.sha256,
  contentVersionId: FILE_VERSION, contentSize: fileContent.size, contentSeq: fileContent.seq, ...overrides,
});
const fileApi = (nodes: NodeView[] = []): TreeApi => ({
  getTree: vi.fn(async () => ({ seq: 1, nodes })),
  applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({ results: ops.map((op) => okFor(op)) })),
});
const upsertFile = (node = fileView(), seq = 1): FeedEvent => ({
  seq, kind: 'node.upsert', node_id: node.id, node,
});

describe('TreeSync file nodes', () => {
  it('local files become file nodes and queue an upload hook', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Assets/scan.pdf': 'data', README: '', 'photo.png': 'image' });
    const api = fileApi();
    const { tree, files, docs } = makeTree(api, store, adapter);
    for (const path of ['Assets/scan.pdf', 'README', 'photo.png']) {
      await tree.onLocalChange({ type: 'create', path, kind: 'file' });
    }
    const nodes = await store.nodes();
    expect(nodes.filter((node) => node.kind === 'file')).toHaveLength(3);
    for (const node of nodes.filter((node) => node.kind === 'file')) {
      expect(files.created).toContain(node.id);
      expect(node.contentVersionId).toBeNull();
    }
    expect(nodes.find((node) => node.path === 'Assets/scan.pdf')?.parentId)
      .toBe(nodes.find((node) => node.path === 'Assets')?.id);
    expect(docs.created).toEqual([]);
    expect(docs.removed).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
  });

  it('a file over the limit is listed too large, not created', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Assets/scan.pdf': 'oversize' });
    const api = fileApi();
    const { tree, files } = makeTree(api, store, adapter, undefined, undefined, () => 4);
    await tree.onLocalChange({ type: 'create', path: 'Assets/scan.pdf', kind: 'file' });
    expect(await store.nodes()).toEqual([]);
    expect(await store.unsyncable()).toEqual([
      { path: 'Assets/scan.pdf', reason: 'too-large', kind: 'file', nodeId: expect.stringMatching(/^[a-f0-9]{32}$/),
        disk: await adapter.stat('Assets/scan.pdf') },
    ]);
    expect(api.applyOps).not.toHaveBeenCalled();
    expect(files.created).toEqual([]);
    expect(adapter.calls.some((call) => call.method === 'readBinary')).toBe(false);
    await adapter.writeText('Assets/scan.pdf', 'fits');
    await tree.onLocalChange({ type: 'modify', path: 'Assets/scan.pdf', kind: 'file' });
    expect((await store.nodes()).filter((node) => node.kind === 'file')).toHaveLength(1);
    expect(await store.unsyncable()).toEqual([]);
  });

  it('a content-only upsert with the same revision reaches the file hooks', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const { tree, files, docs } = makeTree(fileApi(), store, new MemoryVault());
    const content = { ...fileContent, version_id: '80808080808080808080808080808080', sha256: 'b'.repeat(64), size: 9 };
    await tree.applyRemotePage([upsertFile(fileView({ content }))], false, 1);
    expect(files.changed).toEqual([NOTE_ID]);
    expect((await store.nodes())[0]).toMatchObject({
      revision: 1, contentVersionId: content.version_id, syncedSha256: content.sha256, contentSize: 9,
    });
    await tree.applyRemotePage([upsertFile(fileView({ content }), 2)], false, 2);
    expect(files.changed).toEqual([NOTE_ID]);
    expect(docs.changed).toEqual([]);
    expect(await store.deferred()).toEqual([]);
  });

  it('stores incoming metadata and fires a file hook when only incoming changes', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode({
      syncedSha256: null,
      contentVersionId: null,
      contentSize: undefined,
      contentSeq: undefined,
      incoming: null,
    })] });
    const { tree, files } = makeTree(fileApi(), store, new MemoryVault());

    await tree.applyRemotePage([
      upsertFile(fileView({ content: null, incoming: incomingContent })),
    ], false, 1);

    const expected = {
      sha256: incomingContent.sha256,
      size: 100,
      received: 25,
      deviceName: 'Android phone',
      thumbnail: false,
    };
    expect(tree.trackedNodes().get(NOTE_ID)?.incoming).toEqual(expected);
    expect((await store.nodes())[0]?.incoming).toEqual(expected);
    expect(files.changed).toEqual([NOTE_ID]);
  });

  it('fires a file hook when only the current content thumbnail flag changes', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode({ contentThumbnail: false })] });
    const { tree, files } = makeTree(fileApi(), store, new MemoryVault());

    await tree.applyRemotePage([
      upsertFile(fileView({ content: { ...fileContent, thumbnail: true } })),
    ], false, 1);

    expect(tree.trackedNodes().get(NOTE_ID)?.contentThumbnail).toBe(true);
    expect((await store.nodes())[0]?.contentThumbnail).toBe(true);
    expect(files.changed).toEqual([NOTE_ID]);
  });

  it('ignores an older revision even when its incoming metadata differs', async () => {
    const store = await makeStore();
    const currentIncoming = {
      sha256: incomingContent.sha256,
      size: incomingContent.size,
      received: 50,
      deviceName: 'Android phone',
      thumbnail: false,
    };
    await store.mutate({ putNodes: [fileNode({
      revision: 2,
      syncedSha256: null,
      contentVersionId: null,
      contentSize: undefined,
      contentSeq: undefined,
      incoming: currentIncoming,
    })] });
    const { tree, files } = makeTree(fileApi(), store, new MemoryVault());

    await tree.applyRemotePage([upsertFile(fileView({
      revision: 1,
      content: null,
      incoming: { ...incomingContent, received: 75 },
    }))], false, 1);

    expect(tree.trackedNodes().get(NOTE_ID)?.incoming).toEqual(currentIncoming);
    expect((await store.nodes())[0]?.incoming).toEqual(currentIncoming);
    expect(files.changed).toEqual([]);
  });

  it.each(['relist', 'feed'] as const)('records file content metadata through %s', async (route) => {
    const store = await makeStore();
    const adapter = new MemoryVault();
    const { tree, files } = makeTree(fileApi([fileView()]), store, adapter);
    if (route === 'relist') await tree.relist();
    else await tree.applyRemotePage([upsertFile()], false, 1);
    expect(tree.trackedNodes().get(NOTE_ID)).toMatchObject({
      syncedSha256: fileContent.sha256, contentVersionId: FILE_VERSION, contentSize: 4,
    });
    expect((await store.nodes())[0]).toMatchObject({
      syncedSha256: fileContent.sha256, contentVersionId: FILE_VERSION, contentSize: 4,
    });
    expect(files.changed).toEqual([NOTE_ID]);
    expect(await adapter.stat('scan.pdf')).toBeNull();
    expect(adapter.calls.some((call) => call.method === 'writeText' || call.method === 'writeBinary')).toBe(false);
  });

  it('a remote file node without content creates no local file', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault();
    const { tree } = makeTree(fileApi(), store, adapter);
    await tree.applyRemotePage([upsertFile(fileView({ content: null }))], false, 1);
    expect((await store.nodes())[0]).toMatchObject({ kind: 'file', contentVersionId: null, syncedSha256: null });
    expect(await adapter.stat('scan.pdf')).toBeNull();
    expect(adapter.calls.some((call) => call.method === 'writeText' || call.method === 'writeBinary')).toBe(false);
  });

  it('an identical untracked file at a server file\'s path links without a copy on both upgrading devices', async () => {
    const content = { ...fileContent, sha256: await sha256Bytes(new TextEncoder().encode('data')) };
    for (const route of ['relist', 'feed']) {
      const store = await makeStore();
      const adapter = new MemoryVault({ 'scan.pdf': 'data' });
      const api = fileApi([fileView({ content })]);
      const { tree, files } = makeTree(api, store, adapter);
      if (route === 'relist') await tree.relist();
      else await tree.applyRemotePage([upsertFile(fileView({ content }))], false, 1);
      expect(await tree.adoptUntrackedFiles()).toEqual({ created: 0, linked: 1, copies: 0 });
      expect((await store.nodes()).map((node) => node.id)).toEqual([NOTE_ID]);
      expect(await adapter.readText('scan.pdf')).toBe('data');
      expect(adapter.calls.some((call) => call.method === 'rename')).toBe(false);
      expect(files.created).toEqual([]);
      expect(files.changed).toEqual([NOTE_ID]);
      expect(api.applyOps).not.toHaveBeenCalled();
    }
  });

  it('a server file without content adopts the local file', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const { tree, files } = makeTree(fileApi(), store, adapter);
    await tree.applyRemotePage([upsertFile(fileView({ content: null }))], false, 1);
    expect(files.created).toEqual([NOTE_ID]);
    expect((await store.nodes())[0]).toMatchObject({ contentVersionId: null, syncedSha256: null });
    expect(await tree.adoptUntrackedFiles()).toEqual({ created: 0, linked: 1, copies: 0 });
    expect(adapter.calls.some((call) => call.method === 'rename')).toBe(false);
  });

  it('a different untracked file at a server file\'s path is kept beside', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const deliverRenames = captureFileRenames(adapter);
    const { tree, files } = makeTree(fileApi(), store, adapter);
    await tree.applyRemotePage([upsertFile()], false, 1);
    await deliverRenames(tree);
    const copy = (await store.nodes()).find((node) => node.id !== NOTE_ID)!;
    expect(copy).toMatchObject({ path: 'scan (from Phone).pdf', kind: 'file', contentVersionId: null });
    expect(await adapter.readText(copy.path)).toBe('local');
    expect(await adapter.stat('scan.pdf')).toBeNull();
    expect(files.created).toContain(copy.id);
    expect(files.changed).toEqual([NOTE_ID]);
    expect(await tree.adoptUntrackedFiles()).toEqual({ created: 0, linked: 0, copies: 1 });
    expect(await store.bindingJournal()).toEqual([]);
  });

  it.each([
    ['scan.pdf', 'scan.md', 'file', 'note'],
    ['scan.md', 'scan.pdf', 'note', 'file'],
  ] as const)('renaming %s to %s deletes the old node and creates a %s-to-%s replacement', async (oldPath, path, oldKind, kind) => {
    const store = await makeStore();
    await store.mutate({ putNodes: [localNode({ path: oldPath, name: oldPath, kind: oldKind })] });
    const adapter = new MemoryVault({ [path]: 'keep bytes' });
    const api = fileApi();
    const { tree, docs, files } = makeTree(api, store, adapter);
    await tree.onLocalChange({ type: 'rename', oldPath, path, kind: 'file' });
    const sent = vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]);
    expect(sent).toMatchObject([
      { type: 'delete', node_id: NOTE_ID, expected_revision: 1 },
      { type: 'create', kind, name: path },
    ]);
    const nodes = await store.nodes();
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ path, kind });
    expect(nodes[0]!.id).not.toBe(NOTE_ID);
    expect(oldKind === 'file' ? files.removed : docs.removed).toContain(NOTE_ID);
    expect(kind === 'file' ? files.created : docs.created).toContain(nodes[0]!.id);
    expect(files.beforeRemoval).toEqual([]);
    expect(await adapter.readText(path)).toBe('keep bytes');
  });

  it('a remote delete waits for beforeRemoteRemoval', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'unsent' });
    const files = new RecordingFiles();
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    files.beforeRemoteRemoval = async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    };
    const { tree, docs } = makeTree(fileApi(), store, adapter, undefined, files);
    const removal = tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 2);
    await waiting;
    expect(await adapter.readText('scan.pdf')).toBe('unsent');
    expect(await store.nodes()).toHaveLength(1);
    release();
    await removal;
    expect(await adapter.stat('scan.pdf')).toBeNull();
    expect(files.removed).toEqual([NOTE_ID]);
    expect(docs.removed).toEqual([]);
    expect(await store.nodes()).toEqual([]);
  });

  it.each(['feed', 'relist'] as const)('trashes an oversized owner file and its remotely removed folder through %s', async (route) => {
    const store = await makeStore();
    await store.mutate({ putNodes: [
      localNode({ id: FOLDER_ID, kind: 'folder', name: 'Assets', path: 'Assets' }),
      fileNode({ parentId: FOLDER_ID, path: 'Assets/scan.pdf' }),
    ] });
    const adapter = new MemoryVault({ 'Assets/scan.pdf': 'oversized' });
    const files = new RecordingFiles();
    const { tree } = makeTree(fileApi(), store, adapter, undefined, files, () => 4);
    vi.spyOn(files, 'beforeRemoteRemoval');
    if (route === 'feed') {
      await tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: FOLDER_ID, node: null }], false, 2);
    } else await tree.relist();
    expect(files.beforeRemoteRemoval).toHaveBeenCalledWith(NOTE_ID, 'trash');
    expect(adapter.calls.filter((call) => call.method === 'trash')).toEqual([
      { method: 'trash', path: 'Assets/scan.pdf' }, { method: 'trash', path: 'Assets' },
    ]);
    expect(await adapter.stat('Assets')).toBeNull();
    expect(await store.unsyncable()).toEqual([]);
    expect(await store.nodes()).toEqual([]);
    expect(files.removed).toEqual([NOTE_ID]);
  });

  it('a local-only preservation journal survives a crash and stays excluded after restart', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'unsent' });
    const api = fileApi();
    let tree = makeTree(api, store, adapter).tree;
    await tree.start();
    const rename = adapter.rename.bind(adapter);
    adapter.rename = async (from, to) => { await rename(from, to); throw new Error('crash after rename'); };
    await expect(tree.splitOccupiedFile(NOTE_ID, true)).rejects.toThrow('crash after rename');
    tree.dispose();
    adapter.rename = rename;
    tree = makeTree(api, store, adapter).tree;
    await tree.start();
    const copy = 'scan (from Phone).pdf';
    await tree.onLocalChange({ type: 'rename', oldPath: 'scan.pdf', path: copy, kind: 'file' });
    await tree.applyRemotePage([{ seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 1);
    await tree.onLocalChange({ type: 'modify', path: copy, kind: 'file' });
    await tree.adoptUntrackedFiles();
    expect(await adapter.readText(copy)).toBe('unsent');
    expect(await store.unsyncable()).toMatchObject([{ path: copy, reason: 'preserved-local' }]);
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(api.applyOps).not.toHaveBeenCalled();
    tree.dispose();
  });

  it.each([
    ['Moved', 'local'], ['Target/Moved', 'local'], ['Moved', 'feed'], ['Target/Moved', 'feed'],
  ] as const)('local-only exclusions follow ancestor moves to %s through %s and disappear on deletion', async (destination, source) => {
    const store = await makeStore();
    await store.mutate({ putNodes: [
      localNode({ id: FOLDER_ID, kind: 'folder', name: 'Assets', path: 'Assets' }),
      fileNode({ parentId: FOLDER_ID, path: 'Assets/scan.pdf' }),
    ] });
    const adapter = new MemoryVault({ 'Assets/scan.pdf': 'unsent' });
    const api = fileApi();
    let tree = makeTree(api, store, adapter).tree;
    await tree.start();
    await tree.splitOccupiedFile(NOTE_ID, true);
    await tree.applyRemotePage([{ seq: 1, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 1);
    if (source === 'local') {
      if (destination.includes('/')) await adapter.createFolder('Target');
      await adapter.rename('Assets', destination);
      await tree.onLocalChange({ type: 'rename', oldPath: 'Assets', path: destination, kind: 'folder' });
    } else {
      if (destination.includes('/')) await tree.applyRemotePage([{
        seq: 2, kind: 'node.upsert', node_id: SERVER_FOLDER_ID,
        node: view({ id: SERVER_FOLDER_ID, kind: 'folder', name: 'Target' }),
      }], false, 2);
      await tree.applyRemotePage([{
        seq: 3, kind: 'node.upsert', node_id: FOLDER_ID,
        node: view({ id: FOLDER_ID, kind: 'folder', name: 'Moved', revision: 2,
          parent_id: destination.includes('/') ? SERVER_FOLDER_ID : null }),
      }], false, 3);
    }
    tree.dispose();
    tree = makeTree(api, store, adapter).tree;
    try {
      await tree.start();
      await tree.adoptUntrackedFiles();
      const copy = `${destination}/scan (from Phone).pdf`;
      const operations = vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]);
      expect(operations.filter((op) => op.type === 'create' && op.kind === 'file')).toEqual([]);
      expect(await store.unsyncable()).toMatchObject([{ path: copy, reason: 'preserved-local' }]);
      await adapter.trash(destination);
      await tree.onLocalChange({ type: 'delete', path: destination, kind: 'folder' });
      expect(await store.unsyncable()).toEqual([]);
    } finally { tree.dispose(); }
  });

  it('splitting an occupied file never renames the server node and consumes its vault event exactly once', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'local', 'scan (from Phone).pdf': 'reserved' });
    const api = fileApi();
    const { tree, files } = makeTree(api, store, adapter);
    await tree.start();
    const rename = adapter.rename.bind(adapter);
    adapter.rename = async (from, to) => {
      await rename(from, to);
      await tree.onLocalChange({ type: 'rename', oldPath: from, path: to, kind: 'file' });
    };
    expect(await tree.splitOccupiedFile(NOTE_ID)).toBe('scan (from Phone 2).pdf');
    await tree.flush();
    expect(tree.trackedNodes().get(NOTE_ID)?.path).toBe('scan.pdf');
    const sent = vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'create', kind: 'file', name: 'scan (from Phone 2).pdf' });
    expect(sent[0]!.node_id).not.toBe(NOTE_ID);
    expect(files.beforeRemoval).toEqual([]);
    // A later real rename using the same paths must be processed.
    await adapter.writeText('scan.pdf', 'later change');
    await adapter.trash('scan (from Phone 2).pdf');
    await adapter.rename('scan.pdf', 'scan (from Phone 2).pdf');
    expect(vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]))
      .toContainEqual(expect.objectContaining({ type: 'rename', node_id: NOTE_ID }));
  });

  it.each(['feed', 'relist'] as const)('retains syncable split copies and recreates removed ancestors through %s', async (route) => {
    const store = await makeStore();
    const root = view({ id: SERVER_FOLDER_ID, kind: 'folder', name: 'Library' });
    await store.mutate({ putNodes: [
      localNode({ id: root.id, kind: 'folder', name: 'Library', path: 'Library' }),
      localNode({ id: FOLDER_ID, parentId: root.id, kind: 'folder', name: 'Assets', path: 'Library/Assets' }),
      localNode({ id: CHILD_ID, parentId: FOLDER_ID, kind: 'folder', name: 'Nested', path: 'Library/Assets/Nested' }),
      fileNode({ parentId: CHILD_ID, path: 'Library/Assets/Nested/scan.pdf' }),
    ] });
    const adapter = new MemoryVault({ 'Library/Assets/Nested/scan.pdf': 'unsent' });
    const files = new RecordingFiles();
    const api = fileApi([root]);
    api.applyOps = vi.fn(async () => { throw new Error('offline'); });
    const { tree } = makeTree(api, store, adapter, undefined, files);
    // An earlier edit/edit conflict already queued a separate local create.
    await tree.splitOccupiedFile(NOTE_ID);
    if (route === 'feed') {
      await tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: FOLDER_ID, node: null }], false, 2);
    } else await tree.relist();
    tree.dispose();
    const copyPath = 'Library/Assets/Nested/scan (from Phone).pdf';
    expect(await adapter.readText(copyPath)).toBe('unsent');
    expect(files.beforeRemoval).toEqual([NOTE_ID]);
    expect(files.removed).toEqual([NOTE_ID]);
    const nodes = await store.nodes();
    const copy = nodes.find((node) => node.path === copyPath);
    expect(copy).toMatchObject({ kind: 'file' });
    expect(nodes.map((node) => node.id)).not.toContain(FOLDER_ID);
    expect(nodes.map((node) => node.id)).not.toContain(CHILD_ID);
    expect(nodes.map((node) => node.id)).not.toContain(NOTE_ID);
    const queued = await store.queued();
    expect(queued.map((op) => op.name)).toEqual(['Assets', 'Nested', 'scan (from Phone).pdf']);
    const server = new Map([[root.id, root]]);
    api.applyOps = vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
      results: ops.map((op) => {
        expect(op.type).toBe('create');
        expect(op.parent_id === null || server.has(op.parent_id!)).toBe(true);
        const result = okFor(op);
        if (result.node !== null) server.set(op.node_id, result.node);
        return result;
      }),
    }));
    const restarted = makeTree(api, store, adapter).tree;
    await restarted.start();
    expect(await store.queued()).toEqual([]);
    expect(server.get(copy!.id)).toMatchObject({ kind: 'file', name: 'scan (from Phone).pdf' });
    expect(restarted.trackedNodes().get(copy!.id)?.parentId).toBe(server.get(copy!.id)?.parent_id);
    expect(await adapter.readText(copyPath)).toBe('unsent');
  });

  it.each([
    'child-first feed', 'parent-first feed', 'child-first feed pages', 'parent-first feed pages', 'relist',
  ])('creates the preserved file copy on the server after %s folder removal', async (route) => {
    const idb = new IDBFactory();
    const databaseName = `tree-file-removal-chain-${route}`;
    let store = await openLocalStore(databaseName, idb);
    const root = view({ id: SERVER_FOLDER_ID, kind: 'folder', name: 'Library' });
    await store.mutate({ putNodes: [
      localNode({ id: root.id, kind: 'folder', name: 'Library', path: 'Library' }),
      localNode({ id: FOLDER_ID, parentId: root.id, kind: 'folder', name: 'Assets', path: 'Library/Assets' }),
      localNode({ id: CHILD_ID, parentId: FOLDER_ID, kind: 'folder', name: 'Nested', path: 'Library/Assets/Nested' }),
      fileNode({ parentId: CHILD_ID, path: 'Library/Assets/Nested/scan.pdf' }),
    ] });
    const adapter = new MemoryVault({ 'Library/Assets/Nested/scan.pdf': 'unsent' });
    const deliverRenames = captureFileRenames(adapter);
    const files = new RecordingFiles();
    const api = fileApi([root]);
    api.applyOps = vi.fn(async () => { throw new Error('offline'); });
    const { tree } = makeTree(api, store, adapter, undefined, files);
    // An earlier edit/edit conflict already queued a separate local create.
    await tree.splitOccupiedFile(NOTE_ID);
    if (route === 'relist') {
      await tree.relist();
    } else {
      const ids = route.startsWith('child-first')
        ? [NOTE_ID, CHILD_ID, FOLDER_ID] : [FOLDER_ID, CHILD_ID, NOTE_ID];
      const events: FeedEvent[] = ids.map((id, index) => ({
        seq: index + 2, kind: 'node.removed', node_id: id, node: null,
      }));
      if (route.endsWith('pages')) {
        for (const event of events) await tree.applyRemotePage([event], false, event.seq);
      } else await tree.applyRemotePage(events, false, 4);
    }
    tree.dispose();
    const copyPath = 'Library/Assets/Nested/scan (from Phone).pdf';
    const copy = (await store.nodes()).find((node) => node.path === copyPath)!;
    expect(copy).toMatchObject({ kind: 'file' });
    expect(files.beforeRemoval).toEqual([NOTE_ID]);
    expect(files.removed).toEqual([NOTE_ID]);
    expect.soft((await store.queued()).map((op) => op.name))
      .toEqual(['Assets', 'Nested', 'scan (from Phone).pdf']);
    store.close();
    store = await openLocalStore(databaseName, idb);
    const server = new Map([[root.id, root]]);
    const results: OpResult[] = [];
    api.getTree = vi.fn(async () => ({ seq: 4, nodes: [...server.values()] }));
    api.applyOps = vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
      results: ops.map((op): OpResult => {
        const result: OpResult = op.parent_id != null && !server.has(op.parent_id)
          ? { op_id: op.op_id, status: 'invalid_parent', node: null }
          : okFor(op);
        if (result.node !== null) server.set(op.node_id, result.node);
        results.push(result);
        return result;
      }),
    }));
    const restarted = makeTree(api, store, adapter).tree;
    await restarted.start();
    await deliverRenames(restarted);
    restarted.dispose();
    expect(await store.queued()).toEqual([]);
    expect(server.get(copy.id)).toMatchObject({ kind: 'file', name: 'scan (from Phone).pdf', parent_id: copy.parentId });
    const nested = server.get(copy.parentId!)!;
    expect(nested).toMatchObject({ name: 'Nested' });
    expect(server.get(nested.parent_id!)).toMatchObject({ name: 'Assets', parent_id: root.id });
    expect(server.has(CHILD_ID)).toBe(false);
    expect(server.has(FOLDER_ID)).toBe(false);
    expect(results.every((result) => result.status === 'ok')).toBe(true);
    expect(await store.deferred()).toEqual([]);
    expect(restarted.trackedNodes().get(copy.id)?.parentId).toBe(copy.parentId);
    expect(await adapter.readText(copyPath)).toBe('unsent');
    store.close();
  });

  it('keeps transitive creates, renames, and moves ordered after ancestor recreation', async () => {
    const store = await makeStore();
    const root = view({ id: SERVER_FOLDER_ID, kind: 'folder', name: 'Library' });
    await store.mutate({ putNodes: [
      localNode({ id: root.id, kind: 'folder', name: 'Library', path: 'Library' }),
      localNode({ id: FOLDER_ID, parentId: root.id, kind: 'folder', name: 'Assets', path: 'Library/Assets' }),
      localNode({ id: CHILD_ID, parentId: FOLDER_ID, kind: 'folder', name: 'Nested', path: 'Library/Assets/Nested' }),
      fileNode({ parentId: CHILD_ID, path: 'Library/Assets/Nested/scan.pdf' }),
    ] });
    const adapter = new MemoryVault({ 'Library/Assets/Nested/scan.pdf': 'unsent' });
    const api = fileApi([root]);
    api.applyOps = vi.fn(async () => { throw new Error('offline'); });
    const { tree } = makeTree(api, store, adapter);
    await tree.splitOccupiedFile(NOTE_ID);
    await tree.applyRemotePage([{ seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null }], false, 2);
    const oldPath = 'Library/Assets/Nested/scan (from Phone).pdf';
    const path = 'Library/Assets/Nested/Local/Deep/kept.pdf';
    for (const folder of ['Library/Assets/Nested/Local', 'Library/Assets/Nested/Local/Deep']) {
      await adapter.createFolder(folder);
      await tree.onLocalChange({ type: 'create', path: folder, kind: 'folder' });
    }
    await adapter.rename(oldPath, path);
    await tree.onLocalChange({ type: 'rename', oldPath, path, kind: 'file' });
    // An unrelated create must remain intact while the entire dependent chain moves.
    await adapter.writeText('Other.pdf', 'other');
    await tree.onLocalChange({ type: 'create', path: 'Other.pdf', kind: 'file' });
    const unrelated = (await store.queued()).find((op) => op.name === 'Other.pdf')!;
    await tree.applyRemotePage([
      { seq: 3, kind: 'node.removed', node_id: CHILD_ID, node: null },
      { seq: 4, kind: 'node.removed', node_id: FOLDER_ID, node: null },
    ], false, 4);
    tree.dispose();
    const nodes = await store.nodes();
    const copy = nodes.find((node) => node.path === path)!;
    const deep = nodes.find((node) => node.path === 'Library/Assets/Nested/Local/Deep')!;
    const queued = await store.queued();
    expect(queued.find((op) => op.op_id === unrelated.op_id)).toEqual(unrelated);
    expect.soft(queued.filter((op) => op.op_id !== unrelated.op_id).map((op) => [op.type, op.name]))
      .toEqual([
        ['create', 'Assets'], ['create', 'Nested'], ['create', 'scan (from Phone).pdf'],
        ['create', 'Local'], ['create', 'Deep'], ['rename', 'kept.pdf'], ['move', undefined],
      ]);
    const server = new Map([[root.id, root]]);
    const results: OpResult[] = [];
    api.getTree = vi.fn(async () => ({ seq: 4, nodes: [...server.values()] }));
    api.applyOps = vi.fn(async (_vaultId: string, ops: TreeOp[]) => ({
      results: ops.map((op): OpResult => {
        const current = server.get(op.node_id);
        let result: OpResult;
        if (op.parent_id != null && !server.has(op.parent_id)) {
          result = { op_id: op.op_id, status: 'invalid_parent', node: null };
        } else if (op.type === 'create') {
          result = okFor(op);
        } else if (current === undefined) {
          result = { op_id: op.op_id, status: 'not_found', node: null };
        } else if (op.expected_revision !== current.revision) {
          result = { op_id: op.op_id, status: 'conflict', node: current };
        } else {
          result = { op_id: op.op_id, status: 'ok', node: {
            ...current, revision: current.revision + 1,
            ...(op.type === 'rename' ? { name: op.name! } : { parent_id: op.parent_id ?? null }),
          } };
        }
        if (result.status === 'ok' && result.node !== null) server.set(op.node_id, result.node);
        results.push(result);
        return result;
      }),
    }));
    const restarted = makeTree(api, store, adapter).tree;
    await restarted.start();
    restarted.dispose();
    expect(results.map((result) => result.status)).not.toContain('invalid_parent');
    expect(results.map((result) => result.status)).not.toContain('not_found');
    expect(server.get(copy.id)).toMatchObject({ kind: 'file', name: 'kept.pdf', parent_id: deep.id });
    expect(server.get(deep.id)).toMatchObject({ name: 'Deep', parent_id: deep.parentId });
    expect(await store.queued()).toEqual([]);
    expect(await store.deferred()).toEqual([]);
    expect(await adapter.readText(path)).toBe('unsent');
  });

  const copyPath = 'scan (from Phone).pdf';
  const interrupted = {
    id: 'interrupted', vaultId: VAULT_ID, action: 'remote', stage: 'conflict-linked', kind: 'file',
    path: 'scan.pdf', node: fileView(), conflictPath: copyPath, conflictNodeId: COLLISION_ID,
    localOnly: true, reserveLocal: true,
  } as const;

  it.each(['replay', 'reset'] as const)('an interrupted preservation copy stays local across accounts after %s', async (recovery) => {
    const idb = new IDBFactory();
    const installId = 'interrupted-copy';
    const scope = { serviceUrl: 'https://service.test', userId: CHILD_ID };
    const root: RootRecord = { rootId: VAULT_ID, storeName: 'placed', path: 'Projects', name: 'Projects',
      kind: 'folder', role: 'editor', ownerName: 'Alex', state: 'active' };
    const original = await openRegistry(installId, idb, scope);
    await original.putRoot(root);
    original.close();
    const store = await openLocalStore(root.storeName, idb);
    const binding = { ...scope, vaultId: VAULT_ID, vaultName: root.name, role: 'editor', boundAt: 1 } as const;
    await store.setBinding(binding);
    await store.mutate({ putNodes: [fileNode()], putBindingJournal: [interrupted],
      putUnsyncable: [{ path: copyPath, kind: 'file', nodeId: COLLISION_ID, reason: 'preserved-local' }] });
    store.close();

    const path = `Projects/${copyPath}`;
    const vault = new MemoryVault({ [path]: 'private bytes' });
    const registry = await openRegistry(installId, idb, scope, vault);
    const reopened = await openLocalStore(root.storeName, idb);
    if (recovery === 'reset') {
      await reopened.resetRefusedWork({ ...binding, role: 'viewer' });
    } else {
      const index = new PlacementIndex([root], new Map(), vault.configDir, await registry.localPaths());
      const { tree } = makeTree(fileApi([fileView()]), reopened, new PlacedRootAdapter(vault, root, index));
      await tree.start();
      tree.dispose();
    }
    expect(await reopened.bindingJournal()).toEqual([]);
    reopened.close();
    registry.close();

    const other = await openRegistry(installId, idb, { ...scope, userId: FOLDER_ID }, vault);
    expect(await other.roots()).toEqual([]);
    expect(await other.localPaths()).toEqual([path]);
    const top = { ...root, rootId: FOLDER_ID, path: '' };
    const index = new PlacementIndex([top], new Map(), vault.configDir, await other.localPaths());
    expect(index.resolve(path)).toBeNull();
    expect(index.resolve('Projects/scan.pdf')?.rootId).toBe(top.rootId);
    expect(await vault.readText(path)).toBe('private bytes');
    other.close();
  });

  it.each(['before', 'after'])('keeps private bytes in place when interrupted %s a planned preservation rename', async (when) => {
    const idb = new IDBFactory();
    const installId = 'planned-copy';
    const registry = await openRegistry(installId, idb);
    const store = await openLocalStore(`akashic-records-sync:${installId}`, idb);
    const path = when === 'before' ? interrupted.path : copyPath;
    const vault = new MemoryVault({ [path]: 'private bytes' });
    const plan = { ...interrupted, stage: 'planned' as const };
    await store.mutate({ putBindingJournal: [plan] });
    await migrateLegacyBinding(registry, store, installId, async () => undefined, vault);
    const { tree } = makeTree(fileApi(), store, vault);
    await tree.start();
    tree.dispose();
    expect(await registry.localPaths()).toContain(path);
    expect(await vault.readText(path)).toBe('private bytes');
    expect(vault.calls.filter((call) => call.method === 'rename')).toEqual([]);
    store.close();
    registry.close();
  });

  it('retries a failed legacy copy reservation before allowing journal recovery', async () => {
    const idb = new IDBFactory();
    const installId = 'retry-copy';
    const name = `akashic-records-sync:${installId}`;
    const registry = await openRegistry(installId, idb);
    const store = await openLocalStore(name, idb);
    const vault = new MemoryVault({ [copyPath]: 'private bytes' });
    await store.mutate({ putBindingJournal: [interrupted] });
    vi.spyOn(registry, 'reserveLocalPath').mockRejectedValueOnce(new Error('reservation failed'));
    await expect(migrateLegacyBinding(registry, store, installId, async () => undefined, vault))
      .rejects.toThrow('reservation failed');
    expect(await store.bindingJournal()).toEqual([interrupted]);
    expect(await registry.localPaths()).toEqual([]);
    store.close();
    registry.close();

    const again = await openRegistry(installId, idb);
    const reopened = await openLocalStore(name, idb);
    await migrateLegacyBinding(again, reopened, installId, async () => undefined, vault);
    expect(await again.localPaths()).toEqual([copyPath]);
    const [replay] = await reopened.bindingJournal();
    expect(replay).toMatchObject({ stage: 'conflict-linked', localOnly: true, conflictPath: copyPath });
    expect(replay).not.toHaveProperty('reserveLocal');
    expect(await vault.readText(copyPath)).toBe('private bytes');
    reopened.close();
    again.close();
  });

  it.each(['planned', 'local-renamed', 'conflict-linked'] as const)('recovers an occupied file split after a crash at %s', async (stage) => {
    const idb = new IDBFactory();
    const databaseName = `tree-file-rename-receipt-${stage}`;
    let store = await openLocalStore(databaseName, idb);
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const deliverRenames = captureFileRenames(adapter);
    const api = fileApi();
    const first = makeTree(api, store, adapter).tree;
    await first.start();
    const mutate = store.mutate.bind(store);
    const crash = vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.putBindingJournal?.some((entry) => entry.stage === stage)) throw new Error('split crash');
    });
    await expect(first.splitOccupiedFile(NOTE_ID)).rejects.toThrow('split crash');
    first.dispose();
    crash.mockRestore();
    store.close();
    store = await openLocalStore(databaseName, idb);
    const recovered = makeTree(api, store, adapter).tree;
    await recovered.start();
    recovered.dispose();
    store.close();
    store = await openLocalStore(databaseName, idb);
    // The event can arrive even after recovery itself has completed and restarted.
    const { tree, files } = makeTree(api, store, adapter);
    await tree.start();
    await deliverRenames(tree);
    expect(await adapter.readText('scan (from Phone).pdf')).toBe('local');
    expect(tree.trackedNodes().get(NOTE_ID)?.path).toBe('scan.pdf');
    expect([...tree.trackedNodes().values()].filter((node) => node.id !== NOTE_ID))
      .toMatchObject([{ path: 'scan (from Phone).pdf', kind: 'file' }]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(files.beforeRemoval).toEqual([]);
    expect(vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]).every((op) => op.type === 'create')).toBe(true);
  });

  it.each(['local-renamed', 'conflict-linked'] as const)('does not restore a consumed rename expectation after a crash at %s', async (stage) => {
    const idb = new IDBFactory();
    const databaseName = `tree-file-consumed-rename-${stage}`;
    const store = await openLocalStore(databaseName, idb);
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const api = fileApi();
    let active = makeTree(api, store, adapter).tree;
    await active.start();
    const rename = adapter.rename.bind(adapter);
    adapter.rename = async (from, to) => {
      await rename(from, to);
      await active.onLocalChange({ type: 'rename', oldPath: from, path: to, kind: 'file' });
    };
    const mutate = store.mutate.bind(store);
    const crash = vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.putBindingJournal?.some((entry) => entry.stage === stage)) throw new Error('split crash');
    });
    await expect(active.splitOccupiedFile(NOTE_ID)).rejects.toThrow('split crash');
    active.dispose();
    crash.mockRestore();
    store.close();
    const reopened = await openLocalStore(databaseName, idb);
    active = makeTree(api, reopened, adapter).tree;
    await active.start();
    expect(await reopened.bindingJournal()).toEqual([]);
    expect(active.trackedNodes().get(NOTE_ID)?.path).toBe('scan.pdf');
    await adapter.writeText('scan.pdf', 'later change');
    await adapter.trash('scan (from Phone).pdf');
    await adapter.rename('scan.pdf', 'scan (from Phone).pdf');
    expect(vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]))
      .toContainEqual(expect.objectContaining({ type: 'rename', node_id: NOTE_ID }));
  });

  it('adoptUntrackedFiles creates only untracked syncable files and reports counts', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({
      'scan.pdf': 'local', 'new.png': 'new', 'Note.md': 'note',
      'large.mp4': '123456789', '.obsidian/settings.json': '{}', '.trash/old.pdf': 'old',
      'Akashic Records backups/save.pdf': 'old', 'invalid:name.png': 'old',
    });
    const { tree } = makeTree(fileApi(), store, adapter, undefined, undefined, () => 5);
    await tree.applyRemotePage([upsertFile()], false, 1);
    expect(await tree.adoptUntrackedFiles()).toEqual({ created: 1, linked: 0, copies: 1 });
    expect((await store.nodes()).map((node) => node.path).sort())
      .toEqual(['new.png', 'scan (from Phone).pdf', 'scan.pdf']);
    expect(await store.unsyncable()).toMatchObject([{ path: 'large.mp4', reason: 'too-large' }]);
    expect(await tree.adoptUntrackedFiles()).toEqual({ created: 0, linked: 0, copies: 1 });
  });

  it.each(['fileCreatedLocally', 'fileContentChanged', 'fileRemoved'] as const)('durably replays a failed %s hook after restart', async (kind) => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'data' });
    const files = new RecordingFiles();
    files[kind] = vi.fn(async () => { throw new Error('hook unavailable'); });
    if (kind !== 'fileCreatedLocally') await store.mutate({ putNodes: [fileNode()] });
    const { tree } = makeTree(fileApi(), store, adapter, undefined, files);
    const work = kind === 'fileCreatedLocally'
      ? tree.onLocalChange({ type: 'create', path: 'scan.pdf', kind: 'file' })
      : tree.applyRemotePage([kind === 'fileRemoved'
        ? { seq: 2, kind: 'node.removed', node_id: NOTE_ID, node: null }
        : upsertFile(fileView({ content: { ...fileContent, version_id: COLLISION_ID } }))], false, 2);
    await expect(work).rejects.toThrow('hook unavailable');
    const pending = await store.pendingHooks();
    expect(pending).toMatchObject([{ kind }]);
    tree.dispose();
    const next = makeTree(fileApi(), store, adapter);
    await next.tree.start();
    expect(kind === 'fileCreatedLocally' ? next.files.created : kind === 'fileContentChanged' ? next.files.changed : next.files.removed)
      .toContain(pending[0]!.nodeId);
    expect(await store.pendingHooks()).toEqual([]);
  });

  it('recordFileCommitted durably updates the tracked content and leaves a failed write unacknowledged', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const { tree } = makeTree(fileApi(), store, new MemoryVault());
    await tree.start();
    const content = { version_id: COLLISION_ID, sha256: 'c'.repeat(64), size: 20, seq: 2 };
    const crash = vi.spyOn(store, 'mutate').mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(tree.recordFileCommitted(NOTE_ID, content)).rejects.toThrow('storage unavailable');
    expect(tree.trackedNodes().get(NOTE_ID)?.contentVersionId).toBe(FILE_VERSION);
    crash.mockRestore();
    await tree.recordFileCommitted(NOTE_ID, content);
    const restarted = makeTree(fileApi(), store, new MemoryVault()).tree;
    await restarted.start();
    expect(restarted.trackedNodes().get(NOTE_ID)).toMatchObject({
      contentVersionId: COLLISION_ID, syncedSha256: content.sha256, contentSize: 20,
    });
    expect(await store.nodes()).toMatchObject([{ contentVersionId: COLLISION_ID }]);
  });

  it('a late or repeated acknowledgement preserves the newer tracked sequence across restart', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const { tree } = makeTree(fileApi(), store, new MemoryVault());
    await tree.start();
    const newer = { ...fileContent, version_id: COLLISION_ID, seq: 2 };
    await tree.applyRemotePage([upsertFile(fileView({ content: newer }), 2)], false, 2);
    await tree.recordFileCommitted(NOTE_ID, fileContent);
    await tree.recordFileCommitted(NOTE_ID, newer);
    const restarted = makeTree(fileApi(), store, new MemoryVault()).tree;
    await restarted.start();
    expect(restarted.trackedNodes().get(NOTE_ID)).toMatchObject({ contentVersionId: COLLISION_ID, contentSeq: 2 });
  });
});

describe('TreeSync file adoption recovery', () => {
  it.each([
    ['identical', false], ['empty', false], ['identical', true], ['empty', true],
  ] as const)('retargets offline edits atomically when adopting a %s server file (move: %s)', async (mode, move) => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'data' });
    if (move) {
      await store.mutate({ putNodes: [localNode({ id: FOLDER_ID, kind: 'folder', name: 'Assets', path: 'Assets' })] });
      await adapter.createFolder('Assets');
    }
    const renamedPath = move ? 'Assets/Renamed.pdf' : 'Renamed.pdf';
    let server = fileView({
      revision: 7,
      content: mode === 'empty' ? null : {
        ...fileContent, sha256: await sha256Bytes(new TextEncoder().encode('data')),
      },
    });
    const api = fileApi();
    api.applyOps = vi.fn(async () => { throw new Error('offline'); });
    const first = makeTree(api, store, adapter).tree;
    await first.onLocalChange({ type: 'create', path: 'scan.pdf', kind: 'file' });
    await adapter.rename('scan.pdf', renamedPath);
    await first.onLocalChange({ type: 'rename', oldPath: 'scan.pdf', path: renamedPath, kind: 'file' });
    const original = await store.queued();
    expect(original.map((op) => op.type)).toEqual(move ? ['create', 'rename', 'move'] : ['create', 'rename']);
    first.dispose();
    const provisionalId = original[0]!.node_id;
    const sent: TreeOp[] = [];
    api.applyOps = vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
      sent.push(...ops);
      return { results: ops.map((op): OpResult => {
        if (op.type === 'create') return { op_id: op.op_id, status: 'name_taken', node: server };
        if (op.node_id !== server.id) return { op_id: op.op_id, status: 'not_found', node: null };
        expect(op.expected_revision).toBe(server.revision);
        expect(original.map((operation) => operation.op_id)).not.toContain(op.op_id);
        server = { ...server, revision: server.revision + 1,
          ...(op.type === 'move' ? { parent_id: op.parent_id! } : { name: op.name! }),
        };
        return { op_id: op.op_id, status: 'ok', node: server };
      }) };
    });
    const mutate = store.mutate.bind(store);
    const crash = vi.spyOn(store, 'mutate').mockImplementation(async (mutation) => {
      await mutate(mutation);
      if (mutation.deleteNodeIds?.includes(provisionalId)) throw new Error('adoption committed');
    });
    const recovering = makeTree(api, store, adapter).tree;
    await expect(recovering.start()).rejects.toThrow('adoption committed');
    recovering.dispose();
    crash.mockRestore();
    expect(await store.queued()).toMatchObject([
      { type: 'rename', node_id: NOTE_ID, expected_revision: 7, name: 'Renamed.pdf' },
      ...(move ? [{ type: 'move', node_id: NOTE_ID, expected_revision: 8, parent_id: FOLDER_ID }] : []),
    ]);
    const restarted = makeTree(api, store, adapter).tree;
    await restarted.start();
    expect(await store.queued()).toEqual([]);
    expect(server.name).toBe('Renamed.pdf');
    expect(server.parent_id).toBe(move ? FOLDER_ID : null);
    expect((await store.nodes()).find((node) => node.id === NOTE_ID))
      .toMatchObject({ name: server.name, path: renamedPath, parentId: server.parent_id });
    expect(sent.filter((op) => op.node_id === NOTE_ID)).toHaveLength(move ? 2 : 1);
    expect(await adapter.readText(renamedPath)).toBe('data');
  });

  it.each([false, true])('name-taken file recovery consumes a delayed rename receipt (crash=%s)', async (crash) => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'local bytes' });
    const server = fileView();
    const serverNodes = new Map([[server.id, server]]);
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: async () => ({ seq: 1, nodes: [...serverNodes.values()] }),
      applyOps: async (_vault, ops) => ({ results: ops.map((op): OpResult => {
        sent.push(op);
        const collision = [...serverNodes.values()].find((node) => node.name === op.name && node.id !== op.node_id);
        if (collision) return { op_id: op.op_id, status: 'name_taken', node: collision };
        const result = okFor(op);
        if (result.node) serverNodes.set(result.node.id, result.node);
        return result;
      }) }),
    };
    const rename = adapter.rename.bind(adapter);
    let crashed = false;
    adapter.rename = async (from, to) => {
      await rename(from, to);
      if (crash && !crashed) { crashed = true; throw new Error('crash after rename'); }
    };
    let tree = makeTree(api, store, adapter).tree;
    if (crash) {
      await tree.adoptUntrackedFiles().catch(() => undefined);
      tree.dispose();
      tree = makeTree(api, store, adapter).tree;
      await tree.start();
    } else await tree.adoptUntrackedFiles();
    const before = sent.length;
    await tree.onLocalChange({ type: 'rename', oldPath: 'scan.pdf', path: 'scan (from Phone).pdf', kind: 'file' });
    expect(sent.slice(before)).toEqual([]);
    expect(serverNodes.get(server.id)?.name).toBe('scan.pdf');
    expect((await store.nodes()).map((node) => node.path).sort()).toEqual(['scan (from Phone).pdf', 'scan.pdf']);
    expect(await adapter.readText('scan (from Phone).pdf')).toBe('local bytes');
    expect(await store.queued()).toEqual([]);
    tree.dispose();
  });

  it.each(['identical', 'empty', 'different'] as const)('reconciles a simultaneous file create when the server file is %s', async (mode) => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'data' });
    const content = mode === 'empty' ? null : {
      ...fileContent,
      sha256: mode === 'identical' ? await sha256Bytes(new TextEncoder().encode('data')) : fileContent.sha256,
    };
    const server = fileView({ content });
    const sent: TreeOp[] = [];
    const api: TreeApi = {
      getTree: async () => ({ seq: 1, nodes: [server] }),
      applyOps: async (_vaultId, ops) => {
        sent.push(...ops);
        return { results: ops.map((op) => op.name === 'scan.pdf'
          ? { op_id: op.op_id, status: 'name_taken' as const, node: server }
          : okFor(op)) };
      },
    };
    const { tree, files } = makeTree(api, store, adapter);
    expect(await tree.adoptUntrackedFiles()).toEqual({
      created: 1, linked: mode === 'different' ? 0 : 1, copies: mode === 'different' ? 1 : 0,
    });
    expect(await store.queued()).toEqual([]);
    expect(tree.trackedNodes().get(NOTE_ID)).toMatchObject({ path: 'scan.pdf', contentVersionId: content?.version_id ?? null });
    if (mode === 'different') {
      expect(await adapter.readText('scan (from Phone).pdf')).toBe('data');
      expect(await adapter.stat('scan.pdf')).toBeNull();
      expect((await store.nodes()).filter((node) => node.kind === 'file')).toHaveLength(2);
      expect(files.changed).toContain(NOTE_ID);
    } else {
      expect(await adapter.readText('scan.pdf')).toBe('data');
      expect(adapter.calls.some((call) => call.method === 'rename')).toBe(false);
      expect(files.removed).toContain(sent[0]!.node_id);
      expect(mode === 'empty' ? files.created : files.changed).toContain(NOTE_ID);
      expect(await store.nodes()).toHaveLength(1);
    }
  });

  it('skips adoption of an unstable oversized receipt until the bytes can be verified', async () => {
    const store = await makeStore();
    const path = 'scan.pdf';
    const adapter = new MemoryVault({ [path]: 'data' });
    const disk = { ...(await adapter.stat(path))!, sha256: await sha256Bytes(await adapter.readBinary(path)) };
    await store.mutate({ putUnsyncable: [{ path, disk, nodeId: NOTE_ID, kind: 'file', reason: 'too-large' }] });
    const roleGate = new RoleGate({ adapter, store, clock: { now: () => 0 }, notice: vi.fn(),
      tree: { trackedNodes: () => new Map(), restore: vi.fn() } });
    const api = fileApi();
    const tree = new TreeSync({ store, adapter, roleGate, api, docs: new RecordingDocs(), files: new RecordingFiles(),
      vaultId: VAULT_ID, deviceName: 'Phone', maxFileBytes: () => 10 });
    const read = adapter.readBinary.bind(adapter);
    vi.spyOn(adapter, 'readBinary').mockImplementationOnce(async (path) => {
      const bytes = await read(path);
      await adapter.writeText(path, 'data');
      return bytes;
    });
    try {
      expect((await tree.adoptUntrackedFiles()).created).toBe(0);
      expect(api.applyOps).not.toHaveBeenCalled();
      expect(await store.unsyncable()).toMatchObject([{ path, disk }]);
      expect((await tree.adoptUntrackedFiles()).created).toBe(1);
    } finally { tree.dispose(); roleGate.dispose(); store.close(); }
  });

  it('preserves an oversized untracked occupant without allocating its bytes', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'oversized' });
    const { tree } = makeTree(fileApi(), store, adapter, undefined, undefined, () => 4);
    await tree.applyRemotePage([upsertFile()], false, 1);
    expect(adapter.calls.some((call) => call.method === 'readBinary')).toBe(false);
    expect(await adapter.readText('scan (from Phone).pdf')).toBe('oversized');
    expect(await store.nodes()).toMatchObject([{ id: NOTE_ID, path: 'scan.pdf' }]);
    expect(await store.unsyncable()).toMatchObject([{ path: 'scan (from Phone).pdf', reason: 'too-large' }]);
    expect(await tree.adoptUntrackedFiles()).toEqual({ created: 0, linked: 0, copies: 1 });
  });

  it('clears a too-large record when its local-only file is renamed or deleted', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'scan.pdf': 'oversized' });
    const { tree } = makeTree(fileApi(), store, adapter, undefined, undefined, () => 4);
    await tree.onLocalChange({ type: 'create', path: 'scan.pdf', kind: 'file' });
    await adapter.rename('scan.pdf', 'large.pdf');
    await tree.onLocalChange({ type: 'rename', oldPath: 'scan.pdf', path: 'large.pdf', kind: 'file' });
    expect(await store.unsyncable()).toMatchObject([{ path: 'large.pdf', reason: 'too-large' }]);
    await adapter.trash('large.pdf');
    await tree.onLocalChange({ type: 'delete', path: 'large.pdf', kind: 'file' });
    expect(await store.unsyncable()).toEqual([]);
  });

  it('recovers the same copy if the rename completes before its journal stage is saved', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const deliverRenames = captureFileRenames(adapter);
    const first = makeTree(fileApi(), store, adapter).tree;
    await first.start();
    const rename = adapter.rename.bind(adapter);
    const crash = vi.spyOn(adapter, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      throw new Error('renamed before crash');
    });
    await expect(first.splitOccupiedFile(NOTE_ID)).rejects.toThrow('renamed before crash');
    first.dispose();
    crash.mockRestore();
    const { tree } = makeTree(fileApi(), store, adapter);
    // Deliver before start too: onLocalChange must load and consume the durable receipt.
    await deliverRenames(tree);
    await tree.start();
    expect((await adapter.list()).filter((entry) => entry.kind === 'file').map((entry) => entry.path))
      .toEqual(['scan (from Phone).pdf']);
    expect((await store.nodes()).map((node) => node.path).sort()).toEqual(['scan (from Phone).pdf', 'scan.pdf']);
    expect(await store.bindingJournal()).toEqual([]);
  });

  it('a kind-crossing rename durably records both operations before replaying a failing hook', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.md': 'local bytes' });
    const docs = new RecordingDocs();
    docs.noteCreatedLocally = async () => { throw new Error('hook crash'); };
    const first = makeTree(fileApi(), store, adapter, docs).tree;
    await expect(first.onLocalChange({ type: 'rename', oldPath: 'scan.pdf', path: 'scan.md', kind: 'file' }))
      .rejects.toThrow('hook crash');
    first.dispose();
    expect(await store.queued()).toMatchObject([{ type: 'delete', node_id: NOTE_ID }, { type: 'create', kind: 'note' }]);
    const { tree } = makeTree(fileApi(), store, adapter);
    await tree.start();
    expect(await store.nodes()).toMatchObject([{ path: 'scan.md', kind: 'note' }]);
    expect(await adapter.readText('scan.md')).toBe('local bytes');
  });
});

describe('TreeSync asynchronous file splits', () => {
  it('schedules the conflict copy create when FileManager splits outside a tree flush', async () => {
    const store = await makeStore();
    await store.mutate({ putNodes: [fileNode()] });
    const adapter = new MemoryVault({ 'scan.pdf': 'local' });
    const api = fileApi();
    const { tree } = makeTree(api, store, adapter);
    await tree.start();
    const timer = vi.spyOn(window, 'setTimeout');
    try {
      await tree.splitOccupiedFile(NOTE_ID);
      expect(timer).toHaveBeenCalled();
      await vi.waitFor(() => expect(api.applyOps).toHaveBeenCalled(), { timeout: 2_000 });
      expect(vi.mocked(api.applyOps).mock.calls.flatMap((call) => call[1]))
        .toMatchObject([{ type: 'create', kind: 'file', name: 'scan (from Phone).pdf' }]);
    } finally {
      tree.dispose();
      timer.mockRestore();
    }
  });
});
