import { newId } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import {
  LocalStoreError,
  isSharedBinding,
  openLocalStore,
  withNewestFileContent,
  type Binding,
  type BindingJournalEntry,
  type ContentThumbnailRecord,
  type DeferredRemote,
  type FileState,
  type LocalNode,
  type PendingHook,
  type QueuedOp,
  type Transfer,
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

const fileState: FileState = {
  nodeId: '40404040404040404040404040404040',
  versionId: '50505050505050505050505050505050',
  sha256: 'a'.repeat(64),
  size: 12,
  mtime: 456,
  status: 'synced',
  pinned: true,
};

const transfer: Transfer = {
  nodeId: fileState.nodeId,
  uploadId: '60606060606060606060606060606060',
  sha256: 'a'.repeat(64),
  size: fileState.size,
  baseVersionId: fileState.versionId,
  queuedAt: 1_700_000_000_001,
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
  it.each(['binding', 'pendingBinding'])('leaves a malformed legacy upgradeReset untouched in %s', async (key) => {
    const idb = new IDBFactory();
    const store = await openLocalStore('bad-reset', idb);
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open('bad-reset');
      request.onsuccess = () => resolve(request.result);
    });
    const original = { key, value: { ...binding, role: 'editor', upgradeReset: null, rescueFolder: 'Local' } };
    const write = raw.transaction('meta', 'readwrite');
    write.objectStore('meta').put(original);
    await new Promise<void>((resolve) => { write.oncomplete = () => resolve(); });
    await expect(store.migrateLocalPaths(async () => undefined)).rejects.toThrow(`invalid ${key}`);
    const read = raw.transaction('meta');
    const saved = read.objectStore('meta').get(key);
    await new Promise<void>((resolve) => { read.oncomplete = () => resolve(); });
    expect(saved.result).toEqual(original);
    raw.close();
    store.close();
  });

  it('old pending and committed bindings migrate without losing a reset or access-loss claim', async () => {
    const idb = new IDBFactory();
    const name = 'old-bindings';
    const store = await openLocalStore(name, idb);
    await store.appendUpdate(node.id, new Uint8Array([1]), newId());
    const beforeUploads = await store.noteUploads();
    expect(beforeUploads).toHaveLength(1);
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
    });
    const old = { ...binding, role: 'editor', ownerName: 'Alex', rescueFolder: 'Unsynced changes',
      rescueFolderNonce: 'a'.repeat(32), rescueFolderMove: { from: 'Unsynced changes', to: 'Local' },
      rescueRenames: [{ path: 'Renamed', original: 'Unsynced changes' }], rescueExtra: 1 };
    const tx = raw.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: 'binding', value: { ...old, accessLost: 'removed', accessLossNotified: true,
      accessReset: true, accessDiscardCount: 3, accessNoticeClaimed: true, roleEpoch: 5, upgradeEpoch: 4, upgradeReset: true } });
    tx.objectStore('meta').put({ key: 'pendingBinding', value: { ...old, upgradeReset: true } });
    await new Promise<void>((resolve) => { tx.oncomplete = () => resolve(); });

    const migrated = await store.getBinding();
    const pending = await store.getPendingBinding();
    expect(migrated).toMatchObject({ accessLost: 'removed', accessLossNotified: true });
    expect(Object.keys(migrated!).filter((key) => key.startsWith('rescue'))).toEqual([]);
    expect(migrated).toEqual({ ...binding, role: 'editor', ownerName: 'Alex', accessLost: 'removed',
      accessLossNotified: true, accessReset: true, accessDiscardCount: 3, accessNoticeClaimed: true,
      roleEpoch: 5, upgradeEpoch: 4 });
    expect(pending).toMatchObject({ ...binding, role: 'editor', ownerName: 'Alex',
      accessReset: true, roleEpoch: 1, upgradeEpoch: 1 });
    expect(pending).not.toHaveProperty('upgradeReset');
    expect(Object.keys(pending!).filter((key) => key.startsWith('rescue'))).toEqual([]);
    expect(await store.noteUploads()).toEqual(beforeUploads);
    store.close();
    const read = raw.transaction('meta');
    const saved = read.objectStore('meta').get('binding');
    const savedPending = read.objectStore('meta').get('pendingBinding');
    await new Promise<void>((resolve) => { read.oncomplete = () => resolve(); });
    expect(saved.result).toEqual({ key: 'binding', value: migrated });
    expect(savedPending.result).toEqual({ key: 'pendingBinding', value: pending });
    expect(raw.version).toBe(8);
    raw.close();
    const reopened = await openLocalStore(name, idb);
    expect(await reopened.getBinding()).toEqual(migrated);
    expect(await reopened.getPendingBinding()).toEqual(pending);
    expect(await reopened.noteUploads()).toEqual(beforeUploads);
    reopened.close();
  });

  it('carries the admission epoch through ID replacement and a consumed local hook', async () => {
    const store = await openLocalStore('adoption', new IDBFactory());
    const editor = { role: 'editor', epoch: 4 } as const;
    const provisional = { ...node, kind: 'file' as const, name: 'new.bin', path: 'new.bin' };
    const adopted = { ...provisional, id: newId() };
    store.setAdmission(editor);
    await store.mutate({ putTreeNodes: [provisional], enqueueOps: [{
      type: 'create', node_id: provisional.id, op_id: op.op_id, parent_id: null, name: provisional.name, kind: 'file',
    }] });
    const [creation] = await store.queued();
    expect((await store.nodes())[0]?.admission).toEqual(editor);
    store.setAdmission({ role: 'manager', epoch: 5 });
    const created = { nodeId: adopted.id, kind: 'fileCreatedLocally' as const };
    await store.mutate({
      admitNode: { nodeId: adopted.id, admission: creation!.admission },
      putTreeNodes: [adopted], deleteNodeIds: [provisional.id], dequeueOpIds: [creation!.op_id],
      putPendingHooks: [created],
    });
    expect(await store.pendingHooks()).toEqual([{ ...created, admission: editor }]);
    await store.mutate({ deletePendingHooks: [created], putTreeNodes: [{ ...adopted, revision: 2 }] });
    expect(await store.nodes()).toEqual([{ ...adopted, revision: 2, admission: editor }]);
    expect(await store.resetRefusedWork({ ...binding, role: 'manager', roleEpoch: 5, accessReset: true, upgradeEpoch: 4 }))
      .toEqual(new Set([adopted.id]));
    store.close();
  });

  it('keeps the writable admission epoch across reopen, retry and reset, until a new downgrade', async () => {
    const idb = new IDBFactory();
    const store = await openLocalStore('epochs', idb);
    const upgrade: Binding = { ...binding, role: 'editor', roleEpoch: 4, accessReset: true, upgradeEpoch: 4 };
    const editor = { role: 'editor', epoch: 4 } as const;
    await store.setBinding(upgrade);
    const viewerId = newId();
    store.setAdmission({ role: 'viewer', epoch: 3 });
    await store.mutate({ enqueueOps: [{ ...op, node_id: viewerId, op_id: newId() }],
      putPendingHooks: [{ kind: 'upload', nodeId: viewerId }] });
    await store.appendUpdate(viewerId, new Uint8Array([1]), newId());
    await store.appendUpdate(node.id, new Uint8Array([1]), newId());
    await store.putTransfer({ ...transfer, nodeId: viewerId });
    store.setAdmission(editor);
    await store.mutate({ enqueueOps: [op], putPendingHooks: [{ kind: 'upload', nodeId: node.id }],
      appendUpdates: [{ nodeId: node.id, update: new Uint8Array([2]), uploadId: newId() }] });
    await store.putTransfer(transfer);
    store.close();

    const reopened = await openLocalStore('epochs', idb);
    const queued = await reopened.queued();
    expect(queued.map((row) => row.admission)).toEqual([{ role: 'viewer', epoch: 3 }, editor]);
    reopened.setAdmission({ role: 'manager', epoch: 5 });
    const retry = { ...queued[1]!, retryCount: 1, op_id: newId() };
    await reopened.mutate({ dequeueOpIds: [op.op_id], enqueueOps: [retry] });
    await reopened.resetRefusedWork({ ...upgrade, role: 'manager', roleEpoch: 5 });
    expect(await reopened.queued()).toEqual([{ ...retry, admission: editor }]);
    expect(await reopened.pendingHooks()).toEqual([{ kind: 'upload', nodeId: node.id, admission: editor }]);
    expect(await reopened.transfers()).toEqual([{ ...transfer, admission: editor }]);
    expect(await reopened.noteUploads()).toMatchObject([{ nodeId: node.id, admission: editor }]);
    expect(await reopened.updates(node.id)).toEqual([new Uint8Array([2])]);
    expect(await reopened.updates(viewerId)).toEqual([]);
    await reopened.resetRefusedWork({ ...binding, role: 'viewer', roleEpoch: 6, accessReset: true });
    expect(await reopened.queued()).toEqual([]);
    expect(await reopened.transfers()).toEqual([]);
    expect(await reopened.noteUploads()).toEqual([]);
    expect(await reopened.updates(node.id)).toEqual([]);
    reopened.close();
  });

  it('loads a legacy binding as owned and preserves optional shared-vault fields', async () => {
    const store = await openLocalStore('sharing-binding-fields', new IDBFactory());

    await store.setBinding(binding);
    const legacy = await store.getBinding();
    expect(legacy).toEqual(binding);
    expect(isSharedBinding(legacy!)).toBe(false);

    const shared: Binding = {
      ...binding,
      role: 'editor',
      ownerName: 'Alex',
    };
    await store.setBinding(shared);
    expect(await store.getBinding()).toEqual(shared);
    expect(isSharedBinding(shared)).toBe(true);
    expect(isSharedBinding({ ...shared, role: 'owner' })).toBe(false);
    store.close();
  });

  it.each([undefined, true, false, 'true'])('validates the optional incoming FileState marker (%s)', async (incoming) => {
    const store = await openLocalStore('incoming-state', new IDBFactory());
    const state = { ...fileState, versionId: null, status: 'placeholder',
      ...(incoming === undefined ? {} : { incoming }) };
    await store.putFileState(state as FileState);
    if (incoming === undefined || incoming === true) expect(await store.fileStates()).toEqual([state]);
    else await expect(store.fileStates()).rejects.toThrow('file states');
    store.close();
  });

  it('keeps optional intent, sequence and quota fields across a v8 reopen while reading older rows', async () => {
    const idb = new IDBFactory();
    const name = 'file-contract-v6';
    const store = await openLocalStore(name, idb);
    await store.putFileState(fileState);
    await store.putTransfer(transfer);
    expect(await store.fileStates()).toEqual([fileState]);
    expect(await store.transfers()).toEqual([transfer]);
    const updated: Transfer = { ...transfer, intentId: 'a'.repeat(32), acknowledgedSeq: 7, quotaBlocked: true };
    await store.putTransfer(updated);
    await store.putFileState({ ...fileState, seq: 7 });
    store.close();
    const reopened = await openLocalStore(name, idb);
    expect(await reopened.transfers()).toEqual([updated]);
    expect(await reopened.fileStates()).toEqual([{ ...fileState, seq: 7 }]);
    reopened.close();
    const raw = await new Promise<IDBDatabase>((resolve) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
    });
    expect(raw.version).toBe(8);
    raw.close();
  });

  it.each([false, 'true'])('rejects an invalid stored quota marker (%s)', async (quotaBlocked) => {
    const store = await openLocalStore('invalid-quota-marker', new IDBFactory());
    await store.putTransfer({ ...transfer, quotaBlocked } as Transfer);
    await expect(store.transfers()).rejects.toMatchObject({ kind: 'corrupt' });
    store.close();
  });

  it('upgrades v6 to v8 without losing records and rewrites not-downloaded file states', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:v6-placeholder-migration';
    const deferred: DeferredRemote = {
      key: 'feed:8',
      event: { seq: 8, kind: 'note.content', node_id: node.id, node: null },
    };
    const unsyncable: UnsyncableRecord = {
      path: node.path,
      reason: 'invalid_name',
      nodeId: node.id,
      kind: node.kind,
    };
    const legacyState = { ...fileState, status: 'not-downloaded' };
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name, 6);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta', { keyPath: 'key' })
          .put({ key: 'binding', value: binding });
        request.result.createObjectStore('nodes', { keyPath: 'id' }).put(node);
        const queue = request.result.createObjectStore('queue', { keyPath: 'sequence', autoIncrement: true });
        queue.createIndex('op_id', 'op_id', { unique: true });
        queue.put({ op_id: op.op_id, op });
        request.result.createObjectStore('deferred', { keyPath: 'key' }).put(deferred);
        request.result.createObjectStore('unsyncable', { keyPath: 'path' }).put(unsyncable);
        const hooks = request.result.createObjectStore('pendingHooks', {
          keyPath: 'sequence', autoIncrement: true,
        });
        hooks.createIndex('hook_id', ['kind', 'nodeId']);
        hooks.put(hook);
        request.result.createObjectStore('bindingJournal', { keyPath: 'id' }).put(bindingJournal);
        const updates = request.result.createObjectStore('updates', {
          keyPath: 'sequence', autoIncrement: true,
        });
        updates.createIndex('node_id', 'node_id');
        updates.put({ node_id: node.id, update: new Uint8Array([1, 2, 3]) });
        request.result.createObjectStore('fileStates', { keyPath: 'nodeId' }).put(legacyState);
        request.result.createObjectStore('transfers', { keyPath: 'nodeId' }).put(transfer);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();

    const store = await openLocalStore(name, idb);

    expect(await store.getBinding()).toEqual(binding);
    expect(await store.nodes()).toEqual([node]);
    expect(await store.queued()).toEqual([op]);
    expect(await store.deferred()).toEqual([deferred]);
    expect(await store.unsyncable()).toEqual([unsyncable]);
    expect(await store.pendingHooks()).toEqual([hook]);
    expect(await store.bindingJournal()).toEqual([bindingJournal]);
    expect(await store.updates(node.id)).toEqual([new Uint8Array([1, 2, 3])]);
    expect(await store.noteUploads()).toEqual([]);
    expect(await store.fileStates()).toEqual([{ ...fileState, status: 'placeholder-pending' }]);
    expect(await store.transfers()).toEqual([transfer]);
  });

  it('upgrades v7 to v8, clears the legacy thumbnail cache and preserves durable file data', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:v7-content-thumbnails';
    const legacyThumbnail = {
      versionId: fileState.versionId!,
      data: Uint8Array.from([0xff, 0xd8, 0xff]),
      type: 'image/jpeg',
      fetchedAt: 1_700_000_000_003,
    };
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name, 7);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('nodes', { keyPath: 'id' }).put(node);
        request.result.createObjectStore('fileStates', { keyPath: 'nodeId' }).put(fileState);
        request.result.createObjectStore('transfers', { keyPath: 'nodeId' }).put(transfer);
        request.result.createObjectStore('thumbnails', { keyPath: 'versionId' }).put(legacyThumbnail);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();

    const store = await openLocalStore(name, idb);

    expect(await store.nodes()).toEqual([node]);
    expect(await store.fileStates()).toEqual([fileState]);
    expect(await store.transfers()).toEqual([transfer]);
    expect(await store.contentThumbnail(node.id, 'b'.repeat(64))).toBeNull();
    store.close();

    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(upgraded.version).toBe(8);
    expect([...upgraded.objectStoreNames]).toContain('contentThumbnails');
    upgraded.close();
  });

  it('a stale tree write cannot overwrite a newer durable file descriptor', async () => {
    const store = await openLocalStore('file-content-order', new IDBFactory());
    const newer: LocalNode = { ...node, kind: 'file', contentSeq: 2, contentVersionId: 'b'.repeat(32),
      contentSize: 2, contentThumbnail: true, syncedSha256: 'b'.repeat(64) };
    await store.mutate({ putTreeNodes: [newer] });
    await store.mutate({ putTreeNodes: [{ ...newer, contentSeq: 1,
      contentVersionId: 'a'.repeat(32), syncedSha256: 'a'.repeat(64), contentSize: 1,
      contentThumbnail: false }] });
    expect(await store.nodes()).toEqual([newer]);
    expect(withNewestFileContent({ ...newer, contentSeq: 1, contentThumbnail: false }, newer))
      .toEqual(newer);
    store.close();
  });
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
      appendUpdates: [{ nodeId: node.id, update: new Uint8Array([1]), uploadId: newId() }],
      enqueueOps: [op, op],
      putPendingHooks: [hook],
      putBindingJournal: [bindingJournal],
      cursor: 9,
    })).rejects.toBeDefined();

    expect(await store.nodes()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.cursor()).toBe(0);
  });

  it('preserves the node, updates and generation when a later update buffer is detached', async () => {
    const store = await openLocalStore('note-upload-detached', new IDBFactory());
    const original = new Uint8Array([1]);
    const pending = { nodeId: node.id, uploadId: newId() };
    await store.mutate({ putNodes: [node], appendUpdates: [{ ...pending, update: original }] });
    const detached = new Uint8Array([3]);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });

    await expect(store.mutate({
      putNodes: [{ ...node, revision: 2 }],
      appendUpdates: [
        { nodeId: node.id, update: new Uint8Array([2]), uploadId: newId() },
        { nodeId: node.id, update: detached, uploadId: newId() },
      ],
    })).rejects.toThrow(TypeError);

    expect({
      nodes: await store.nodes(),
      updates: await store.updates(node.id),
      uploads: await store.noteUploads(),
    }).toEqual({ nodes: [node], updates: [original], uploads: [pending] });
    store.close();
  });

  it('aborts queued writes when a later request throws synchronously', async () => {
    const store = await openLocalStore('note-upload-scheduling-error', new IDBFactory());
    const uncloneable = { ...hook, callback: () => node.id };

    await expect(store.mutate({
      putNodes: [node],
      appendUpdates: [{ nodeId: node.id, update: new Uint8Array([1]), uploadId: newId() }],
      putPendingHooks: [uncloneable],
    })).rejects.toMatchObject({ name: 'DataCloneError' });

    expect(await store.nodes()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    store.close();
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
    expect(await store.noteUploads()).toEqual([]);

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

  it('upgrades from version 5 without losing nodes, queued operations or document updates', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:v5-file-store-migration';
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name, 5);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('meta', { keyPath: 'key' });
        request.result.createObjectStore('nodes', { keyPath: 'id' }).put(node);
        const queue = request.result.createObjectStore('queue', { keyPath: 'sequence', autoIncrement: true });
        queue.createIndex('op_id', 'op_id', { unique: true });
        queue.put({ op_id: op.op_id, op });
        request.result.createObjectStore('deferred', { keyPath: 'key' });
        request.result.createObjectStore('unsyncable', { keyPath: 'path' });
        const hooks = request.result.createObjectStore('pendingHooks', {
          keyPath: 'sequence', autoIncrement: true,
        });
        hooks.createIndex('hook_id', ['kind', 'nodeId']);
        request.result.createObjectStore('bindingJournal', { keyPath: 'id' });
        const updates = request.result.createObjectStore('updates', {
          keyPath: 'sequence', autoIncrement: true,
        });
        updates.createIndex('node_id', 'node_id');
        updates.put({ node_id: node.id, update: new Uint8Array([1, 2, 3]) });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();

    const store = await openLocalStore(name, idb);

    expect(await store.nodes()).toEqual([node]);
    expect(await store.queued()).toEqual([op]);
    expect(await store.updates(node.id)).toEqual([new Uint8Array([1, 2, 3])]);
    expect(await store.fileStates()).toEqual([]);
    expect(await store.transfers()).toEqual([]);
    expect(await store.filesReconciledAt()).toBeNull();
  });

  it('round trips, deletes and clears file states, transfers and reconciliation time', async () => {
    const store = await openLocalStore('akashic-records-sync:file-state', new IDBFactory());

    await store.putFileState(fileState);
    await store.putTransfer(transfer);
    await store.setFilesReconciledAt(1_700_000_000_002);

    expect(await store.fileStates()).toEqual([fileState]);
    expect(await store.transfers()).toEqual([transfer]);
    expect(await store.filesReconciledAt()).toBe(1_700_000_000_002);

    await store.deleteFileState(fileState.nodeId);
    await store.deleteTransfer(transfer.nodeId);
    expect(await store.fileStates()).toEqual([]);
    expect(await store.transfers()).toEqual([]);

    await store.putFileState(fileState);
    await store.putTransfer(transfer);
    await store.clear();
    expect(await store.fileStates()).toEqual([]);
    expect(await store.transfers()).toEqual([]);
    expect(await store.filesReconciledAt()).toBeNull();
  });

  it('round trips content thumbnail bytes by node and sha256', async () => {
    const store = await openLocalStore('akashic-records-sync:content-thumbnails', new IDBFactory());
    const sha256 = 'b'.repeat(64);
    const record: ContentThumbnailRecord = {
      key: `${node.id}:${sha256}`,
      nodeId: node.id,
      sha256,
      data: Uint8Array.from([0xff, 0xd8, 0xff]),
      type: 'image/jpeg',
      fetchedAt: 1_700_000_000_005,
    };

    await store.putContentThumbnail(record);

    expect(await store.contentThumbnail(node.id, sha256)).toEqual(record);
    expect(await store.contentThumbnail(node.id, 'c'.repeat(64))).toBeNull();
    await store.clear();
    expect(await store.contentThumbnail(node.id, sha256)).toBeNull();
  });

  it('updates tree-owned file content metadata without absorbing FileManager state', async () => {
    const store = await openLocalStore('akashic-records-sync:file-ownership', new IDBFactory());
    const original: LocalNode = {
      ...node,
      kind: 'file',
      name: 'image.png',
      path: 'image.png',
      syncedSha256: 'a'.repeat(64),
      contentVersionId: '70707070707070707070707070707070',
      contentSize: 12,
      diskBaseline: new Uint8Array([1, 2, 3]),
    };
    const changed: LocalNode = {
      ...original,
      syncedSha256: 'b'.repeat(64),
      contentVersionId: '80808080808080808080808080808080',
      contentSize: 20,
      diskBaseline: undefined,
    };
    await store.mutate({ putNodes: [original] });
    await store.putFileState(fileState);

    await store.mutate({ putTreeNodes: [changed] });

    expect(await store.nodes()).toEqual([{ ...changed, diskBaseline: new Uint8Array([1, 2, 3]) }]);
    expect(await store.fileStates()).toEqual([fileState]);
  });

  it('keeps a DocManager file-behind marker across a tree-owned node write (rename)', async () => {
    const store = await openLocalStore('akashic-records-sync:file-behind-rename', new IDBFactory());
    const marked: LocalNode = { ...node, fileBehind: ['a'.repeat(64)] };
    const renamed: LocalNode = { ...node, name: 'renamed.md', path: 'renamed.md' };
    await store.mutate({ putNodes: [marked] });

    await store.mutate({ putTreeNodes: [renamed] });

    expect(await store.nodes()).toEqual([{ ...renamed, fileBehind: ['a'.repeat(64)] }]);
  });

  it('applies a note receipt to the current row without undoing a rename or removal', async () => {
    const store = await openLocalStore('note-receipt-rename', new IDBFactory());
    const renamed = { ...node, name: 'new.md', path: 'new.md', revision: 2 };
    const baseline = {
      syncedSha256: 'a'.repeat(64), diskBaseline: new Uint8Array([1, 2]), noteUploadsTracked: true as const,
      fileBehind: ['b'.repeat(64)],
    };
    const receipt = {
      nodeId: node.id, ...baseline, file: { path: node.path, revision: node.revision, mtime: 456, size: 11 },
    };
    await store.mutate({ putTreeNodes: [renamed] });
    await store.mutate({ putNoteReceipts: [receipt] });
    expect(await store.nodes()).toEqual([{ ...renamed, ...baseline }]);

    await store.mutate({ deleteNodeIds: [node.id] });
    await store.mutate({ putNoteReceipts: [receipt] });
    expect(await store.nodes()).toEqual([]);
  });

  it('tree rename and restart preserve upload ownership', async () => {
    const idb = new IDBFactory();
    const name = 'note-upload-rename';
    const store = await openLocalStore(name, idb);
    const uploadId = newId();
    const update = new Uint8Array([1, 2]);
    const baselines = {
      syncedSha256: 'a'.repeat(64), diskBaseline: update, handoverBaseline: new Uint8Array([3]),
      fileBehind: ['b'.repeat(64)], noteUploadsTracked: true as const,
    };
    const renamed = { ...node, name: 'renamed.md', path: 'renamed.md', syncedSha256: baselines.syncedSha256 };
    await store.mutate({
      putNodes: [{ ...node, ...baselines }],
      appendUpdates: [{ nodeId: node.id, update, uploadId }],
    });
    await store.mutate({ putTreeNodes: [renamed] });
    store.close();

    const reopened = await openLocalStore(name, idb);
    expect(await reopened.updates(node.id)).toEqual([update]);
    expect(await reopened.noteUploads()).toEqual([{ nodeId: node.id, uploadId }]);
    expect(await reopened.acknowledgeNote(node.id, uploadId)).toBe(true);
    expect(await reopened.nodes()).toEqual([{ ...renamed, ...baselines }]);
    reopened.close();
  });

  it('a tree-owned write never sets the file-behind marker', async () => {
    const store = await openLocalStore('akashic-records-sync:file-behind-tree', new IDBFactory());

    await store.mutate({ putTreeNodes: [{ ...node, fileBehind: ['b'.repeat(64)], noteUploadsTracked: true }] });

    const [stored] = await store.nodes();
    expect(stored).toEqual(node);
    expect(stored).not.toHaveProperty('fileBehind');
    expect(stored).not.toHaveProperty('noteUploadsTracked');
  });

  it('rejects a non-string file-behind marker', async () => {
    const idb = new IDBFactory();
    const name = 'akashic-records-sync:file-behind-corrupt';
    const store = await openLocalStore(name, idb);
    await store.mutate({ putNodes: [node] });
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction('nodes', 'readwrite');
    transaction.objectStore('nodes').put({ ...node, fileBehind: [5] });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();

    await expect(store.nodes()).rejects.toMatchObject({ name: 'LocalStoreError', kind: 'corrupt' });
  });

  it('exportSubtree carries the file-behind marker into the destination', async () => {
    const idb = new IDBFactory();
    const source = await openLocalStore('akashic-records-sync:file-behind-source', idb);
    const destination = await openLocalStore('akashic-records-sync:file-behind-destination', idb);
    const folder: LocalNode = { ...node, id: '21212121212121212121212121212121', name: 'Shared', kind: 'folder', path: 'Shared' };
    const note: LocalNode = {
      ...node, parentId: folder.id, path: 'Shared/note.md', fileBehind: ['c'.repeat(64)],
      diskBaseline: new Uint8Array([4, 5, 6]),
    };
    await source.mutate({ putNodes: [folder, note] });

    await destination.importSubtree(await source.exportSubtree(folder.id, 'folder'));

    const imported = (await destination.nodes()).find((entry) => entry.id === note.id);
    expect(imported?.fileBehind).toEqual(['c'.repeat(64)]);
  });

  it('adoption moves pending notes and quota parks', async () => {
    const idb = new IDBFactory();
    const source = await openLocalStore('note-upload-source', idb);
    const destination = await openLocalStore('note-upload-destination', idb);
    const folder: LocalNode = { ...node, id: newId(), name: 'Shared', kind: 'folder', path: 'Shared' };
    const note = { ...node, parentId: folder.id, path: 'Shared/note.md' };
    const file: LocalNode = { ...note, id: transfer.nodeId, kind: 'file', name: 'a.png', path: 'Shared/a.png' };
    const outside = { ...node, id: newId() };
    const pending = { nodeId: note.id, uploadId: newId() };
    const other = { nodeId: outside.id, uploadId: newId() };
    const parked: Transfer = { ...transfer, quotaBlocked: true };
    await source.mutate({ putNodes: [folder, note, file, outside] });
    await source.appendUpdate(note.id, new Uint8Array([1]), pending.uploadId);
    await source.appendUpdate(outside.id, new Uint8Array([2]), other.uploadId);
    await source.putTransfer(parked);

    const data = await source.exportSubtree(folder.id, 'folder');
    expect(data.noteUploads).toEqual([pending]);
    await destination.importSubtree(data);
    expect(await destination.noteUploads()).toEqual([pending]);
    expect(await destination.updates(note.id)).toEqual([new Uint8Array([1])]);
    expect(await destination.updates(outside.id)).toEqual([]);
    expect(await destination.transfers()).toEqual([parked]);

    await source.forgetNodes(data.nodeIds);
    expect(await source.noteUploads()).toEqual([other]);
    expect(await source.transfers()).toEqual([]);
    source.close();
    destination.close();
  });

  it.each(['fileCreatedLocally', 'fileContentChanged', 'fileRemoved'] as const)(
    'round trips the %s pending file hook',
    async (kind) => {
      const store = await openLocalStore(`akashic-records-sync:hook-${kind}`, new IDBFactory());
      const fileHook: PendingHook = { kind, nodeId: fileState.nodeId };

      await store.mutate({ putPendingHooks: [fileHook] });

      expect(await store.pendingHooks()).toEqual([fileHook]);
    },
  );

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

  it('an old acknowledgement cannot clear the next local update', async () => {
    const store = await openLocalStore('note-upload-stale-ack', new IDBFactory());
    const id = node.id;
    const a = newId();
    const b = newId();
    await store.appendUpdate(id, new Uint8Array([1]), a);
    await store.appendUpdate(id, new Uint8Array([2]), b);
    expect(await store.acknowledgeNote(id, a)).toBe(false);
    expect(await store.noteUploads()).toEqual([{ nodeId: id, uploadId: b }]);
    expect(await store.acknowledgeNote(id, b)).toBe(true);
    expect(await store.noteUploads()).toEqual([]);
    expect(await store.acknowledgeNote(id, b)).toBe(false);
    store.close();
  });

  it('only one concurrent acknowledgement can claim a generation', async () => {
    const store = await openLocalStore('note-upload-ack-race', new IDBFactory());
    const uploadId = newId();
    await store.appendUpdate(node.id, new Uint8Array([1]), uploadId);
    const results = await Promise.all([
      store.acknowledgeNote(node.id, uploadId),
      store.acknowledgeNote(node.id, uploadId),
    ]);
    expect(results).toEqual([true, false]);
    store.close();
  });

  it('a remote append and compaction keep an outstanding local generation', async () => {
    const store = await openLocalStore('note-upload-compact', new IDBFactory());
    const id = node.id;
    const b = newId();
    const receivedUpdate = new Uint8Array([2]);
    const merged = new Uint8Array([1, 2]);
    await store.appendUpdate(id, new Uint8Array([1]), b);
    await store.appendUpdate(id, receivedUpdate);
    expect(await store.noteUploads()).toEqual([{ nodeId: id, uploadId: b }]);
    await store.compact(id, merged);
    expect(await store.noteUploads()).toEqual([{ nodeId: id, uploadId: b }]);
    expect(await store.acknowledgeNote(id, b)).toBe(true);
    expect(await store.noteUploads()).toEqual([]);
    expect(await store.updates(id)).toEqual([merged]);
    store.close();
  });

  it('forgetting a document forgets its upload generation', async () => {
    const store = await openLocalStore('note-upload-delete', new IDBFactory());
    await store.appendUpdate(node.id, new Uint8Array([1]), newId());
    await store.deleteDoc(node.id);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    store.close();
  });

  it('rejects invalid note and upload ids before writing any part of a mutation', async () => {
    const store = await openLocalStore('note-upload-invalid', new IDBFactory());
    const update = new Uint8Array([1]);
    await expect(store.appendUpdate('bad', update, newId())).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(store.appendUpdate(node.id, update, 'bad')).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(store.acknowledgeNote(node.id, 'bad')).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(store.mutate({
      putNodes: [node],
      appendUpdates: [
        { nodeId: node.id, update, uploadId: newId() },
        { nodeId: node.id, update, uploadId: 'bad' },
      ],
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(await store.nodes()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    store.close();
  });

  it('rejects an unmarked append with an invalid node id without writing an update', async () => {
    const store = await openLocalStore('unmarked-invalid', new IDBFactory());
    await expect(store.appendUpdate('bad', new Uint8Array([1]))).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(await store.updates('bad')).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    store.close();
  });

  it('rejects the whole batch if an unmarked append has an invalid node id', async () => {
    const store = await openLocalStore('unmarked-invalid-batch', new IDBFactory());
    await expect(store.mutate({
      putNodes: [node],
      appendUpdates: [
        { nodeId: node.id, update: new Uint8Array([1]), uploadId: newId() },
        { nodeId: 'bad', update: new Uint8Array([2]) },
      ],
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    expect(await store.nodes()).toEqual([]);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.updates('bad')).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
    store.close();
  });

  it.each([
    { nodeId: 'bad', value: node.id },
    { nodeId: node.id, value: 'bad' },
    { nodeId: node.id, value: 123 },
  ])('rejects malformed note upload metadata for $nodeId with value $value', async ({ nodeId, value }) => {
    const idb = new IDBFactory();
    const name = 'note-upload-corrupt';
    const store = await openLocalStore(name, idb);
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction('meta', 'readwrite');
    transaction.objectStore('meta').put({ key: `noteUpload:${nodeId}`, value });
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();

    await expect(store.noteUploads()).rejects.toMatchObject({ kind: 'corrupt' });
    if (nodeId === node.id) {
      await expect(store.acknowledgeNote(nodeId, newId())).rejects.toMatchObject({ kind: 'corrupt' });
    }
    store.close();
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
    await store.appendUpdate(node.id, new Uint8Array([1]), newId());

    await store.clear();

    expect(await store.getBinding()).toBeNull();
    expect(await store.nodes()).toEqual([]);
    expect(await store.queued()).toEqual([]);
    expect(await store.pendingHooks()).toEqual([]);
    expect(await store.bindingJournal()).toEqual([]);
    expect(await store.cursor()).toBe(0);
    expect(await store.updates(node.id)).toEqual([]);
    expect(await store.noteUploads()).toEqual([]);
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
