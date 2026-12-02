import { parseTreeOp, type NodeKind, type TreeOp } from './contract';

export interface Binding {
  serviceUrl: string;
  vaultId: string;
  vaultName: string;
  userId: string;
  boundAt: number;
}

export interface LocalNode {
  id: string;
  parentId: string | null;
  name: string;
  kind: NodeKind;
  revision: number;
  path: string;
  syncedSha256: string | null;
  mtime: number;
  size: number;
}

export type QueuedOp = TreeOp;

export type LocalStoreErrorKind = 'corrupt' | 'invalid_argument';

export class LocalStoreError extends Error {
  constructor(readonly kind: LocalStoreErrorKind, message: string) {
    super(message);
    this.name = 'LocalStoreError';
  }
}

export interface LocalStore {
  getBinding(): Promise<Binding | null>;
  setBinding(binding: Binding | null): Promise<void>;
  nodes(): Promise<LocalNode[]>;
  putNode(node: LocalNode): Promise<void>;
  deleteNode(id: string): Promise<void>;
  enqueue(op: QueuedOp): Promise<void>;
  queued(): Promise<QueuedOp[]>;
  dequeue(opId: string): Promise<void>;
  cursor(): Promise<number>;
  setCursor(sequence: number): Promise<void>;
  appendUpdate(nodeId: string, update: Uint8Array): Promise<void>;
  updates(nodeId: string): Promise<Uint8Array[]>;
  compact(nodeId: string, state: Uint8Array): Promise<void>;
  deleteDoc(nodeId: string): Promise<void>;
  clear(): Promise<void>;
}

const DATABASE_VERSION = 1;
const META = 'meta';
const NODES = 'nodes';
const QUEUE = 'queue';
const UPDATES = 'updates';
const OP_ID = 'op_id';
const NODE_ID = 'node_id';

interface MetaRecord {
  key: string;
  value: unknown;
}

interface QueueRecord {
  sequence?: number;
  op_id: string;
  op: QueuedOp;
}

interface UpdateRecord {
  sequence?: number;
  node_id: string;
  update: Uint8Array;
}

export async function openLocalStore(name: string, idb: IDBFactory): Promise<LocalStore> {
  const database = await openDatabase(name, idb);
  return new IndexedDbLocalStore(database);
}

class IndexedDbLocalStore implements LocalStore {
  constructor(private readonly database: IDBDatabase) {}

  async getBinding(): Promise<Binding | null> {
    const record = await this.readMeta('binding');
    if (record === undefined) return null;
    if (!isBinding(record.value)) throw invalidStoredValue('binding');
    return record.value;
  }

  async setBinding(binding: Binding | null): Promise<void> {
    const transaction = this.database.transaction(META, 'readwrite');
    if (binding === null) transaction.objectStore(META).delete('binding');
    else transaction.objectStore(META).put({ key: 'binding', value: binding } satisfies MetaRecord);
    await transactionDone(transaction);
  }

  async nodes(): Promise<LocalNode[]> {
    const transaction = this.database.transaction(NODES, 'readonly');
    const stored = await requestResult(transaction.objectStore(NODES).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalNode)) throw invalidStoredValue('nodes');
    return stored;
  }

  async putNode(node: LocalNode): Promise<void> {
    const transaction = this.database.transaction(NODES, 'readwrite');
    transaction.objectStore(NODES).put(node);
    await transactionDone(transaction);
  }

  async deleteNode(id: string): Promise<void> {
    const transaction = this.database.transaction(NODES, 'readwrite');
    transaction.objectStore(NODES).delete(id);
    await transactionDone(transaction);
  }

  async enqueue(op: QueuedOp): Promise<void> {
    const transaction = this.database.transaction(QUEUE, 'readwrite');
    transaction.objectStore(QUEUE).add({ op_id: op.op_id, op } satisfies QueueRecord);
    await transactionDone(transaction);
  }

  async queued(): Promise<QueuedOp[]> {
    const transaction = this.database.transaction(QUEUE, 'readonly');
    const stored = await requestResult(transaction.objectStore(QUEUE).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored)) throw invalidStoredValue('operation queue');
    const operations: QueuedOp[] = [];
    for (const record of stored) {
      if (!isObject(record) || typeof record.op_id !== 'string') throw invalidStoredValue('operation queue');
      const operation = parseTreeOp(record.op);
      if (!operation.ok || operation.value.op_id !== record.op_id) throw invalidStoredValue('operation queue');
      operations.push(operation.value);
    }
    return operations;
  }

  async dequeue(opId: string): Promise<void> {
    const transaction = this.database.transaction(QUEUE, 'readwrite');
    const store = transaction.objectStore(QUEUE);
    const keyRequest = store.index(OP_ID).getKey(opId);
    keyRequest.onsuccess = () => {
      if (keyRequest.result !== undefined) store.delete(keyRequest.result);
    };
    await transactionDone(transaction);
  }

  async cursor(): Promise<number> {
    const record = await this.readMeta('cursor');
    if (record === undefined) return 0;
    if (!isCursor(record.value)) throw invalidStoredValue('cursor');
    return record.value;
  }

  async setCursor(sequence: number): Promise<void> {
    if (!isCursor(sequence)) {
      throw new LocalStoreError('invalid_argument', 'Local sync cursor must be a non-negative safe integer');
    }
    const transaction = this.database.transaction(META, 'readwrite');
    transaction.objectStore(META).put({ key: 'cursor', value: sequence } satisfies MetaRecord);
    await transactionDone(transaction);
  }

  async appendUpdate(nodeId: string, update: Uint8Array): Promise<void> {
    const transaction = this.database.transaction(UPDATES, 'readwrite');
    transaction.objectStore(UPDATES).add({ node_id: nodeId, update: update.slice() } satisfies UpdateRecord);
    await transactionDone(transaction);
  }

  async updates(nodeId: string): Promise<Uint8Array[]> {
    const transaction = this.database.transaction(UPDATES, 'readonly');
    const stored = await requestResult(
      transaction.objectStore(UPDATES).index(NODE_ID).getAll(nodeId),
    );
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isUpdateRecord)) throw invalidStoredValue('document updates');
    return stored.map(({ update }) => new Uint8Array(update));
  }

  async compact(nodeId: string, state: Uint8Array): Promise<void> {
    const transaction = this.database.transaction(UPDATES, 'readwrite');
    replaceUpdates(transaction.objectStore(UPDATES), nodeId, state);
    await transactionDone(transaction);
  }

  async deleteDoc(nodeId: string): Promise<void> {
    const transaction = this.database.transaction(UPDATES, 'readwrite');
    replaceUpdates(transaction.objectStore(UPDATES), nodeId, null);
    await transactionDone(transaction);
  }

  async clear(): Promise<void> {
    const transaction = this.database.transaction([META, NODES, QUEUE, UPDATES], 'readwrite');
    transaction.objectStore(META).clear();
    transaction.objectStore(NODES).clear();
    transaction.objectStore(QUEUE).clear();
    transaction.objectStore(UPDATES).clear();
    await transactionDone(transaction);
  }

  private async readMeta(key: string): Promise<MetaRecord | undefined> {
    const transaction = this.database.transaction(META, 'readonly');
    const record = await requestResult(transaction.objectStore(META).get(key));
    await transactionDone(transaction);
    if (record === undefined) return undefined;
    if (!isObject(record) || record.key !== key || !('value' in record)) throw invalidStoredValue('metadata');
    return { key, value: record.value };
  }
}

function openDatabase(name: string, idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore(META, { keyPath: 'key' });
      database.createObjectStore(NODES, { keyPath: 'id' });
      const queue = database.createObjectStore(QUEUE, { keyPath: 'sequence', autoIncrement: true });
      queue.createIndex(OP_ID, OP_ID, { unique: true });
      const updates = database.createObjectStore(UPDATES, { keyPath: 'sequence', autoIncrement: true });
      updates.createIndex(NODE_ID, NODE_ID);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open local sync storage'));
    request.onblocked = () => reject(new Error('Local sync storage upgrade was blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}

function requestResult(request: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => {
      const result: unknown = request.result;
      resolve(result);
    };
    request.onerror = () => reject(request.error ?? new Error('Local sync storage request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Local sync storage transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Local sync storage transaction aborted'));
  });
}

function replaceUpdates(store: IDBObjectStore, nodeId: string, state: Uint8Array | null): void {
  const keys = store.index(NODE_ID).getAllKeys(nodeId);
  keys.onsuccess = () => {
    for (const key of keys.result) store.delete(key);
    if (state !== null) store.add({ node_id: nodeId, update: state.slice() } satisfies UpdateRecord);
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBinding(value: unknown): value is Binding {
  return isObject(value) &&
    typeof value.serviceUrl === 'string' &&
    typeof value.vaultId === 'string' &&
    typeof value.vaultName === 'string' &&
    typeof value.userId === 'string' &&
    typeof value.boundAt === 'number' && Number.isFinite(value.boundAt);
}

function isLocalNode(value: unknown): value is LocalNode {
  return isObject(value) &&
    typeof value.id === 'string' &&
    (value.parentId === null || typeof value.parentId === 'string') &&
    typeof value.name === 'string' &&
    (value.kind === 'folder' || value.kind === 'note' || value.kind === 'file') &&
    typeof value.revision === 'number' && Number.isInteger(value.revision) && value.revision >= 1 &&
    typeof value.path === 'string' &&
    (value.syncedSha256 === null || typeof value.syncedSha256 === 'string') &&
    typeof value.mtime === 'number' && Number.isFinite(value.mtime) &&
    typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0;
}

function isUpdateRecord(value: unknown): value is UpdateRecord {
  return isObject(value) && typeof value.node_id === 'string' && value.update instanceof Uint8Array;
}

function isCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function invalidStoredValue(name: string): LocalStoreError {
  return new LocalStoreError('corrupt', `Local sync storage contains invalid ${name}`);
}
