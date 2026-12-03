import type { Binding, LocalNode } from '../src/sync/store';

/** The 2A v5 schema deliberately has no attachment metadata stores. */
export async function seedLegacyStore(
  idb: IDBFactory, name: string, binding: Binding, nodes: LocalNode[], cursor: number,
): Promise<void> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = idb.open(name, 5);
    request.onupgradeneeded = () => {
      const db = request.result;
      const meta = db.createObjectStore('meta', { keyPath: 'key' });
      meta.put({ key: 'binding', value: binding });
      meta.put({ key: 'cursor', value: cursor });
      const tree = db.createObjectStore('nodes', { keyPath: 'id' });
      for (const node of nodes) tree.put(node);
      const queue = db.createObjectStore('queue', { keyPath: 'sequence', autoIncrement: true });
      queue.createIndex('op_id', 'op_id', { unique: true });
      db.createObjectStore('deferred', { keyPath: 'key' });
      db.createObjectStore('unsyncable', { keyPath: 'path' });
      const hooks = db.createObjectStore('pendingHooks', { keyPath: 'sequence', autoIncrement: true });
      hooks.createIndex('hook_id', ['kind', 'nodeId']);
      db.createObjectStore('bindingJournal', { keyPath: 'id' });
      const updates = db.createObjectStore('updates', { keyPath: 'sequence', autoIncrement: true });
      updates.createIndex('node_id', 'node_id');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  database.close();
}
