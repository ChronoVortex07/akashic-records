import { IDBFactory } from 'fake-indexeddb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { FeedEvent, NodeView, OpResult, TreeOp, TreeSnapshot } from '../src/sync/contract';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { TreeSync, type DocHooks, type TreeApi } from '../src/sync/tree';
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

  async noteCreatedLocally(nodeId: string): Promise<void> {
    this.created.push(nodeId);
  }

  async noteChangedRemotely(nodeIds: string[]): Promise<void> {
    this.changed.push(nodeIds);
  }

  async noteRemoved(nodeId: string): Promise<void> {
    this.removed.push(nodeId);
  }
}

const makeStore = (() => {
  let sequence = 0;
  return () => openLocalStore(`tree-sync-${sequence++}`, new IDBFactory());
})();

const makeTree = (
  api: TreeApi,
  store: LocalStore,
  adapter: MemoryVault,
  docs = new RecordingDocs(),
) => ({
  docs,
  tree: new TreeSync({ api, store, adapter, vaultId: VAULT_ID, deviceName: 'Phone', docs }),
});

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
  it('persists an op before sending and retries it after a network failure without duplicating', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({ 'Note.md': 'text' });
    const calls: TreeOp[][] = [];
    let attempt = 0;
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_vaultId: string, ops: TreeOp[]) => {
        calls.push(ops);
        expect(await store.queued()).toEqual(ops);
        if (attempt++ === 0) throw new Error('offline');
        return { results: ops.map((op) => okFor(op)) };
      }),
    };
    const { tree, docs } = makeTree(api, store, adapter);

    await tree.onLocalChange({ type: 'create', path: 'Note.md' });
    const queued = await store.queued();
    expect(queued).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(queued);

    await tree.flush();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(await store.queued()).toEqual([]);
    expect(docs.created).toEqual([queued[0]!.node_id]);
  });

  it('case-only rename round trips', async () => {
    const store = await makeStore();
    await store.putNode(localNode({ name: 'note.md', path: 'note.md' }));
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

    await tree.onLocalChange({ type: 'rename', oldPath: 'note.md', path: 'Note.md' });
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
    await store.putNode(localNode({ name: 'Before.md', path: 'Before.md' }));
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
    await store.putNode(provisionalFolder);
    await store.putNode(child);
    await store.enqueue({
      op_id: '70707070707070707070707070707070',
      type: 'create',
      node_id: FOLDER_ID,
      parent_id: null,
      name: 'Shared',
      kind: 'folder',
    });
    await store.enqueue({
      op_id: '80808080808080808080808080808080',
      type: 'create',
      node_id: CHILD_ID,
      parent_id: FOLDER_ID,
      name: 'Child.md',
      kind: 'note',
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

    await tree.onLocalChange({ type: 'create', path: 'Note.md' });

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

  it('sends at most 100 persisted operations per request and preserves order', async () => {
    const store = await makeStore();
    for (let index = 0; index < 101; index++) {
      const suffix = index.toString(16).padStart(32, '0');
      await store.enqueue({ op_id: suffix, type: 'delete', node_id: suffix });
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

  it('ignores local events for non-markdown and invalid paths without touching the adapter', async () => {
    const store = await makeStore();
    const adapter = new MemoryVault({
      'photo.png': 'binary-ish',
      'bad:name.md': 'invalid',
    });
    const api: TreeApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => ({ results: [] })),
    };
    const { tree } = makeTree(api, store, adapter);
    const changes = [
      { type: 'create', path: 'photo.png', kind: 'file' },
      { type: 'modify', path: 'photo.png', kind: 'file' },
      { type: 'rename', oldPath: 'old.png', path: 'photo.png', kind: 'file' },
      { type: 'delete', path: 'photo.png', kind: 'file' },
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
});

describe('TreeSync remote reconciliation', () => {
  it('remote events for a path with unsent local ops wait for the queue', async () => {
    const store = await makeStore();
    await store.putNode(localNode({ name: 'Local.md', path: 'Local.md' }));
    await store.enqueue({
      op_id: '90909090909090909090909090909090',
      type: 'rename',
      node_id: NOTE_ID,
      name: 'Local.md',
      expected_revision: 1,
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

  it('uses adapter rename and trash for remote moves and removals and batches content hooks', async () => {
    const store = await makeStore();
    await store.putNode(localNode({ name: 'Old.md', path: 'Old.md' }));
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
