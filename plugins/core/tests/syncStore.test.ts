import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import {
  LocalStoreError,
  openLocalStore,
  type Binding,
  type LocalNode,
  type QueuedOp,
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

describe('LocalStore', () => {
  it('round trips binding, nodes, queued operations, cursor and document updates', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000001', new IDBFactory());

    expect(await store.getBinding()).toBeNull();
    expect(await store.cursor()).toBe(0);
    await store.setBinding(binding);
    await store.putNode(node);
    await store.enqueue(op);
    await store.setCursor(7);
    await store.appendUpdate(node.id, new Uint8Array([1, 2, 3]));
    await store.appendUpdate(node.id, new Uint8Array([4, 5]));

    expect(await store.getBinding()).toEqual(binding);
    expect(await store.nodes()).toEqual([node]);
    expect(await store.queued()).toEqual([op]);
    expect(await store.cursor()).toBe(7);
    expect(await store.updates(node.id)).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]);

    await store.setBinding(null);
    await store.deleteNode(node.id);
    await store.dequeue(op.op_id);
    await store.deleteDoc(node.id);
    expect(await store.getBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
  });

  it('keeps queued operations in insertion order', async () => {
    const store = await openLocalStore('akashic-records-sync:0000000000000002', new IDBFactory());
    const first = { ...op, op_id: 'ffffffffffffffffffffffffffffffff' };
    const second = { ...op, op_id: '00000000000000000000000000000000' };
    await store.enqueue(first);
    await store.enqueue(second);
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
    await store.putNode(node);
    await store.enqueue(op);
    await store.setCursor(42);
    await store.appendUpdate(node.id, new Uint8Array([1]));

    await store.clear();

    expect(await store.getBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.cursor()).toBe(0);
    expect(await store.updates(node.id)).toEqual([]);
  });

  it('isolates databases with different full per-install names', async () => {
    const idb = new IDBFactory();
    const first = await openLocalStore('akashic-records-sync:aaaaaaaaaaaaaaaa', idb);
    const second = await openLocalStore('akashic-records-sync:bbbbbbbbbbbbbbbb', idb);
    await first.setBinding(binding);
    await first.putNode(node);

    expect(await second.getBinding()).toBeNull();
    expect(await second.nodes()).toEqual([]);
  });

  it('rejects corrupt persisted cursors and invalid cursor writes', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:corrupt-cursor';
    const store = await openLocalStore(name, idb);

    await expect(store.setCursor(-1)).rejects.toMatchObject({
      name: 'LocalStoreError',
      kind: 'invalid_argument',
    });
    await expect(store.setCursor(Number.MAX_SAFE_INTEGER + 1)).rejects.toBeInstanceOf(LocalStoreError);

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
