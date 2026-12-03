import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import {
  LocalStoreError,
  openLocalStore,
  type Binding,
  type BindingJournalEntry,
  type DeferredRemote,
  type LocalNode,
  type PendingHook,
  type QueuedOp,
  type UnsyncableRecord,
} from '../src/sync/store';

const binding: Binding = {
  serviceUrl: 'https://service.test',
  vaultId: '10101010101010101010101010101010',
  vaultName: 'Personal',
  userId: 'user-1',
  boundAt: 1_700_000_000_000,
};

const node: LocalNode = {
  id: '20202020202020202020202020202020',
  parentId: null,
  name: 'note.md',
  kind: 'note',
  revision: 1,
  path: 'note.md',
  syncedSha256: null,
  mtime: 123,
  size: 5,
};

const op: QueuedOp = {
  op_id: '30303030303030303030303030303030',
  type: 'delete',
  node_id: node.id,
};

const hook: PendingHook = {
  kind: 'noteRemoved',
  nodeId: node.id,
};

const bindingJournal: BindingJournalEntry = {
  id: `${binding.vaultId}:server:${node.id}`,
  vaultId: binding.vaultId,
  action: 'server',
  stage: 'planned',
  path: node.path,
  nodeId: node.id,
  kind: 'note',
};

describe('LocalStore', () => {
  it('close releases the IndexedDB connection so deletion is not blocked', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:close-contract';
    const store = await openLocalStore(name, idb);

    store.close();

    await new Promise<void>((resolve, reject) => {
      const request = idb.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error ?? new Error('database deletion failed'));
      request.onblocked = () => reject(new Error('database deletion was blocked by an open LocalStore'));
    });
  });

  it('atomically commits tree state, queue, deferred events, status, hooks and cursor', async () => {
    const store = await openLocalStore('akashic-records-sync:atomic-mutation', new IDBFactory());
    const deferred: DeferredRemote = {
      key: 'feed:8',
      event: { seq: 8, kind: 'note.content', node_id: node.id, node: null },
    };
    const status: UnsyncableRecord = {
      path: node.path,
      reason: 'invalid_name',
      nodeId: node.id,
      kind: node.kind,
    };

    await store.mutate({
      putNodes: [node],
      enqueueOps: [{ ...op, retryCount: 1, originPath: node.path }],
      putDeferred: [deferred],
      putUnsyncable: [status],
      putPendingHooks: [hook],
      putBindingJournal: [bindingJournal],
      cursor: 8,
    });

    expect(await store.nodes()).toEqual([node]);
    expect(await store.queued()).toEqual([{ ...op, retryCount: 1, originPath: node.path }]);
    expect(await store.deferred()).toEqual([deferred]);
    expect(await store.unsyncable()).toEqual([status]);
    expect(await store.pendingHooks()).toEqual([hook]);
    expect(await store.bindingJournal()).toEqual([bindingJournal]);
    expect(await store.cursor()).toBe(8);
  });

  it('aborts every tree-state write when one part of an atomic mutation fails', async () => {
    const store = await openLocalStore('akashic-records-sync:atomic-abort', new IDBFactory());

    await expect(store.mutate({
      putNodes: [node],
      enqueueOps: [op, op],
      putPendingHooks: [hook],
      putBindingJournal: [bindingJournal],
      cursor: 9,
    })).rejects.toBeDefined();

    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.cursor()).toBe(0);
  });

  it('round trips binding, nodes, queued operations, cursor and document updates', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000001', new IDBFactory());

    expect(await store.getBinding()).toBeNull();
    expect(await store.getPendingBinding()).toBeNull();
    expect(await store.cursor()).toBe(0);
    await store.setPendingBinding(binding);
    await store.setBinding(binding);
    await store.mutate({
      putNodes: [node],
      enqueueOps: [op],
      putBindingJournal: [bindingJournal],
      cursor: 7,
    });
    await store.appendUpdate(node.id, new Uint8Array([1, 2, 3]));
    await store.appendUpdate(node.id, new Uint8Array([4, 5]));

    expect(await store.getBinding()).toEqual(binding);
    expect(await store.getPendingBinding()).toEqual(binding);
    expect(await store.nodes()).toEqual([node]);
    expect(await store.queued()).toEqual([op]);
    expect(await store.cursor()).toBe(7);
    expect(await store.bindingJournal()).toEqual([bindingJournal]);
    expect(await store.updates(node.id)).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);

    await store.setBinding(null);
    await store.setPendingBinding(null);
    await store.mutate({
      deleteNodeIds: [node.id],
      dequeueOpIds: [op.op_id],
      deleteBindingJournalIds: [bindingJournal.id],
    });
    await store.deleteDoc(node.id);
    expect(await store.getBinding()).toBeNull();
    expect(await store.getPendingBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
  });

  it('cancels setup by clearing every local sync record without touching files', async () => {
    const store = await openLocalStore('akashic-records-sync:cancel-pending', new IDBFactory());
    const foreign = { ...bindingJournal, id: `foreign:${node.id}`, vaultId: 'f'.repeat(32) };
    const deferred: DeferredRemote = {
      key: 'feed:8',
      event: { seq: 8, kind: 'note.content', node_id: node.id, node: null },
    };
    const status: UnsyncableRecord = {
      path: node.path,
      reason: 'invalid_name',
      nodeId: node.id,
      kind: node.kind,
    };
    await store.setBinding(binding);
    await store.setPendingBinding(binding);
    await store.mutate({
      putBindingJournal: [bindingJournal, foreign],
      putNodes: [node],
      enqueueOps: [op],
      putDeferred: [deferred],
      putUnsyncable: [status],
      putPendingHooks: [hook],
      cursor: 8,
    });
    await store.appendUpdate(node.id, new Uint8Array([1, 2, 3]));

    await store.cancelPendingBinding();

    expect(await store.getBinding()).toBeNull();
    expect(await store.getPendingBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.deferred()).toEqual([]);
    expect(await store.unsyncable()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.cursor()).toBe(0);
    expect(await store.updates(node.id)).toEqual([]);
  });

  it('upgrades a version-4 database by discarding journals without a vault id', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:v4-journal-migration';
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name, 4);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta', { keyPath: 'key' });
        request.result.createObjectStore('nodes', { keyPath: 'id' });
        const queue = request.result.createObjectStore('queue', { keyPath: 'sequence', autoIncrement: true });
        queue.createIndex('op_id', 'op_id', { unique: true });
        request.result.createObjectStore('deferred', { keyPath: 'key' });
        request.result.createObjectStore('unsyncable', { keyPath: 'path' });
        const hooks = request.result.createObjectStore('pendingHooks', {
          keyPath: 'sequence', autoIncrement: true,
        });
        hooks.createIndex('hook_id', ['kind', 'nodeId']);
        request.result.createObjectStore('bindingJournal', { keyPath: 'id' }).put({
          id: 'legacy-journal',
          action: 'server',
          stage: 'done',
          path: 'Note.md',
          kind: 'note',
        });
        const updates = request.result.createObjectStore('updates', {
          keyPath: 'sequence', autoIncrement: true,
        });
        updates.createIndex('node_id', 'node_id');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();

    const store = await openLocalStore(name, idb);

    expect(await store.bindingJournal()).toEqual([]);
  });

  it('keeps queued operations in insertion order', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000002', new IDBFactory());
    const first = { ...op, op_id: 'ffffffffffffffffffffffffffffffff' };
    const second = { ...op, op_id: '00000000000000000000000000000000' };
    await store.mutate({ enqueueOps: [first] });
    await store.mutate({ enqueueOps: [second] });
    expect(await store.queued()).toEqual([first, second]);
  });

  it('compact atomically replaces a document update list with one state', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000003', new IDBFactory());
    await store.appendUpdate(node.id, new Uint8Array([1]));
    await store.appendUpdate(node.id, new Uint8Array([2]));

    await store.compact(node.id, new Uint8Array([9, 8, 7]));

    expect(await store.updates(node.id)).toEqual([new Uint8Array([9, 8, 7])]);
  });

  it('clear empties every store and resets the cursor', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000004', new IDBFactory());
    await store.setBinding(binding);
    await store.mutate({
      putNodes: [node],
      enqueueOps: [op],
      putPendingHooks: [hook],
      putBindingJournal: [bindingJournal],
      cursor: 42,
    });
    await store.appendUpdate(node.id, new Uint8Array([1]));

    await store.clear();

    expect(await store.getBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.cursor()).toBe(0);
    expect(await store.updates(node.id)).toEqual([]);
  });

  it('isolates databases with different full per-install names', async () => {
    const idb = new IDBFactory();
    const first = await openLocalStore('akashic-records-sync:aaaaaaaaaaaaaaaa', idb);
    const second = await openLocalStore('akashic-records-sync:bbbbbbbbbbbbbbbb', idb);
    await first.setBinding(binding);
    await first.mutate({ putNodes: [node] });

    expect(await second.getBinding()).toBeNull();
    expect(await second.nodes()).toEqual([]);
  });

  it('rejects corrupt persisted cursors and invalid cursor writes', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:corrupt-cursor';
    const store = await openLocalStore(name, idb);

    await expect(store.mutate({ cursor: -1 })).rejects.toMatchObject({
      name: 'LocalStoreError',
      kind: 'invalid_argument',
    });
    await expect(store.mutate({ cursor: Number.MAX_SAFE_INTEGER + 1 })).rejects.toBeInstanceOf(LocalStoreError);

    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    for (const value of [undefined, 'not-a-sequence'] as const) {
      const transaction = database.transaction('meta', 'readwrite');
      transaction.objectStore('meta').put({ key: 'cursor', value });
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });

      await expect(store.cursor()).rejects.toMatchObject({
        name: 'LocalStoreError',
        kind: 'corrupt',
        message: 'Local sync storage contains invalid cursor',
      });
    }
  });
});
