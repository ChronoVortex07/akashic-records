import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { ByteBudget } from '../src/sync/byteBudget';
import { sha256Bytes } from '../src/sync/hash';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { collectUploads, type UploadInventory } from '../src/sync/uploadStatus';
import { MemoryVault } from './memoryVault';

const id = (digit: string) => digit.repeat(32);
const hash = (text: string) => sha256Bytes(new TextEncoder().encode(text));
const stores: LocalStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  vi.restoreAllMocks();
});

function node(digit: string, path: string, overrides: Partial<LocalNode> = {}): LocalNode {
  return {
    id: id(digit), path, name: path.split('/').at(-1)!, parentId: null, revision: 1,
    kind: path.endsWith('.md') ? 'note' : 'file', syncedSha256: null, mtime: 0, size: 0, ...overrides,
  };
}

async function inventory(vault = new MemoryVault()): Promise<UploadInventory> {
  const store = await openLocalStore('uploads', new IDBFactory());
  stores.push(store);
  return {
    store, adapter: vault, pendingNotes: new Set(), changes: [], owns: () => true,
    byteBudget: new ByteBudget(), files: {
      queued: 0, transfer: null, placeholders: [], incoming: [], storage: null, tooLarge: [], quotaBlocked: null,
    },
  };
}

it('one id with an edit, rename, move and upload counts once', async () => {
  const input = await inventory(new MemoryVault({ 'New.md': 'edit', 'Folder/Other.md': 'other' }));
  const renamedId = id('1');
  await input.store.mutate({
    putNodes: [
      node('1', 'New.md'), node('2', 'Folder/Other.md', { parentId: id('7') }),
      node('4', 'big.pdf'), node('5', 'parked.pdf'), node('6', 'sending.pdf'),
      node('7', 'Folder', { kind: 'folder' }),
    ],
    enqueueOps: [
      { op_id: id('a'), node_id: renamedId, type: 'rename', name: 'New.md', originPath: 'Old/New.md' },
      { op_id: id('b'), node_id: renamedId, type: 'move', parent_id: null, originPath: 'New.md' },
      { op_id: id('c'), node_id: id('3'), type: 'delete', originPath: 'deleted.pdf' },
      { op_id: id('d'), node_id: id('7'), type: 'rename', name: 'Folder' },
    ],
    putPendingHooks: [{ nodeId: renamedId, kind: 'upload' }],
    putUnsyncable: [{ path: 'big.pdf', nodeId: id('4'), kind: 'file', reason: 'too-large' }],
  });
  for (const digit of ['5', '6']) {
    await input.store.putTransfer({ nodeId: id(digit), queuedAt: 1, uploadId: id('f'), sha256: await hash('a'),
      size: 1, baseVersionId: null, ...(digit === '5' ? { quotaBlocked: true as const } : {}) });
  }
  input.files.transfer = { path: 'sending.pdf', direction: 'up', doneBytes: 0, totalBytes: 1 };
  input.files.tooLarge = ['big.pdf'];
  input.pendingNotes = new Set([renamedId, id('2')]);
  const snapshot = await collectUploads(input);
  expect(snapshot.entries.filter((e) => e.nodeId === renamedId)).toHaveLength(1);
  expect(snapshot.entries.find((e) => e.nodeId === renamedId)?.path).toBe('New.md');
  expect(snapshot.entries.map((e) => [e.nodeId, e.path, e.state]).sort()).toEqual([
    [renamedId, 'New.md', 'pending'], [id('2'), 'Folder/Other.md', 'pending'],
    [id('3'), 'deleted.pdf', 'pending'], [id('4'), 'big.pdf', 'too-large'],
    [id('5'), 'parked.pdf', 'quota'], [id('6'), 'sending.pdf', 'uploading'],
  ]);
  expect(snapshot.notUploaded).toBe(3);
  expect(snapshot.progressing).toBe(4);
  expect(snapshot.blocked).toBe(2);
  expect(snapshot.discardCount).toBe(6);
});

it('versions disk-only quota blockers even when the path and count stay the same', async () => {
  const vault = new MemoryVault({ 'edit.bin': 'one' });
  const input = await inventory(vault);
  input.files.quotaBlocked = { path: 'parked.bin', owner: 'you' };
  await input.store.mutate({ putNodes: [node('1', 'edit.bin', { syncedSha256: await hash('old') })] });
  const version = async () => {
    const snapshot = await collectUploads(input);
    expect(snapshot).toMatchObject({ blocked: 2, progressing: 0, discardCount: 2 });
    const edit = snapshot.entries.find(({ path }) => path === 'edit.bin');
    expect(edit?.state).toBe('quota');
    return edit?.blockedVersion;
  };
  const first = await version();
  expect(await version()).toBe(first);
  await vault.writeText('edit.bin', 'two');
  expect(await version()).not.toBe(first);
});

it('a deferred rename then delete follows the tracked identity, leaving an older delete at the reused path', async () => {
  const input = await inventory();
  await input.store.mutate({
    putNodes: [node('1', 'A.md')],
    enqueueOps: [{ op_id: id('a'), node_id: id('2'), type: 'delete', originPath: 'A.md' }],
  });
  input.changes = [
    { type: 'rename', oldPath: 'A.md', path: 'B.md', kind: 'file' },
    { type: 'rename', oldPath: 'B.md', path: 'C.md', kind: 'file' },
    { type: 'delete', path: 'C.md', kind: 'file' },
  ];
  const both = await collectUploads(input);
  expect(both.entries.map((entry) => [entry.nodeId, entry.path]).sort()).toEqual([
    [id('1'), 'C.md'], [id('2'), 'A.md'],
  ]);
  expect(both).toMatchObject({ notUploaded: 2, progressing: 2, discardCount: 2 });
  await input.store.mutate({ dequeueOpIds: [id('a')] });
  expect(await collectUploads(input)).toMatchObject({
    entries: [{ nodeId: id('1'), path: 'C.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
  });
});

it('only a queued delete of the observed identity takes over its pending status', async () => {
  const input = await inventory();
  input.observedPaths = new Map();
  await input.store.mutate({
    putNodes: [node('1', 'B.md'), node('3', 'never-downloaded.bin')],
    enqueueOps: [{ op_id: id('a'), node_id: id('2'), type: 'delete', originPath: 'B.md' }],
  });
  input.changes = [{ type: 'delete', path: 'B.md', kind: 'file' }];
  expect((await collectUploads(input)).entries.map((entry) => entry.nodeId).sort()).toEqual([id('1'), id('2')]);
  input.changes = [];
  await input.store.mutate({ dequeueOpIds: [id('a')] });
  expect(await collectUploads(input)).toMatchObject({
    entries: [{ nodeId: id('1'), path: 'B.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
  });
  await input.store.mutate({
    enqueueOps: [{ op_id: id('b'), node_id: id('1'), type: 'delete', originPath: 'B.md' }],
  });
  expect(await collectUploads(input)).toMatchObject({ notUploaded: 1, discardCount: 1 });
  await input.store.mutate({ dequeueOpIds: [id('b')] });
  expect((await collectUploads(input)).entries).toEqual([]);
});

it('an empty folder independently holds Leave until acknowledgement, without a file count', async () => {
  const input = await inventory();
  await input.store.mutate({
    putNodes: [node('1', 'Empty', { kind: 'folder' })],
    enqueueOps: [{ op_id: id('a'), node_id: id('1'), type: 'delete', originPath: 'Empty' }],
  });
  expect(await collectUploads(input)).toMatchObject({
    folderPending: true, entries: [], notUploaded: 0, progressing: 0, blocked: 0, discardCount: 0,
  });
  await input.store.mutate({ dequeueOpIds: [id('a')] });
  expect((await collectUploads(input)).folderPending).toBe(false);
});

it('a folder operation alone covers descendants and folds later changes into their final paths', async () => {
  const input = await inventory();
  await input.store.mutate({
    putNodes: [node('1', 'A', { kind: 'folder' }), node('2', 'A/B', { kind: 'folder', parentId: id('1') }),
      node('3', 'A/B/N.md', { parentId: id('2') }), node('4', 'A/file.bin', { parentId: id('1') })],
    enqueueOps: [{ op_id: id('a'), node_id: id('1'), type: 'rename', name: 'A' }],
  });
  input.changes = [
    { type: 'rename', kind: 'folder', oldPath: 'A', path: 'Moved' },
    { type: 'rename', kind: 'file', oldPath: 'Moved/B/N.md', path: 'Latest.md' },
  ];
  expect((await collectUploads(input)).entries.map((e) => [e.nodeId, e.path]).sort())
    .toEqual([[id('3'), 'Latest.md'], [id('4'), 'Moved/file.bin']]);
});

it('a changed mtime, a downloaded file before its receipt, remote Yjs logs and incoming placeholders contribute zero', async () => {
  const input = await inventory(new MemoryVault({
    'same.pdf': 'one', 'received.pdf': 'two', 'remote.md': 'remote', 'incoming.bin': '', 'empty.pdf': '',
  }));
  await input.store.mutate({
    putNodes: [node('1', 'same.pdf'), node('2', 'received.pdf', { syncedSha256: await hash('two') }),
      node('3', 'remote.md', { syncedSha256: await hash('remote') }), node('4', 'incoming.bin'), node('5', 'empty.pdf')],
    putPendingHooks: [{ nodeId: id('2'), kind: 'fileContentChanged' }, { nodeId: id('3'), kind: 'noteChangedRemotely' }],
  });
  const remote = new Y.Doc();
  remote.getText('content').insert(0, 'remote');
  await input.store.appendUpdate(id('3'), Y.encodeStateAsUpdate(remote));
  remote.destroy();
  const receipt = { versionId: id('d'), mtime: 123, size: 3, pinned: false, sha256: await hash('one') };
  await input.store.putFileState({ ...receipt, nodeId: id('1'), status: 'synced' });
  await input.store.putFileState({ ...receipt, nodeId: id('2'), status: 'synced' });
  await input.store.putFileState({ ...receipt, nodeId: id('4'), status: 'placeholder', incoming: true });
  await input.store.putFileState({ ...receipt, nodeId: id('5'), status: 'placeholder-pending' });
  input.files.transfer = { direction: 'down', path: 'received.pdf', doneBytes: 3, totalBytes: 3 };
  input.changes = [{ type: 'modify', kind: 'file', path: 'same.pdf' }];
  const snapshot = await collectUploads(input);
  expect(snapshot.entries).toEqual([]);
  expect(snapshot.discardCount).toBe(0);
});

it('a real disk edit, a queued create without a node yet and failed local persistence count once each', async () => {
  const vault = new MemoryVault({
    'edit.bin': 'new', 'stale.md': 'stale', 'created.md': 'local', 'failed.md': 'ok',
    'mount/n.md': 'local', 'reserved.md': 'local', 'local.bin': 'private',
  }, '.obsidian', { '.hidden': 'unindexed' });
  const input = await inventory(vault);
  input.owns = (path) => path !== 'reserved.md';
  await input.store.mutate({
    putNodes: [
      node('1', 'edit.bin', { syncedSha256: await hash('old') }),
      node('2', 'stale.md', { syncedSha256: await hash('editor'), fileBehind: [await hash('stale')] }),
      node('3', 'failed.md', { syncedSha256: await hash('ok') }),
      node('4', 'mount', { kind: 'folder', mount: { kind: 'folder', rootId: id('a') } }),
      node('5', 'mount/n.md', { parentId: id('4') }),
    ],
    putUnsyncable: [{ nodeId: id('6'), path: 'local.bin', kind: 'file', reason: 'preserved-local' }],
  });
  await input.store.putFileState({ nodeId: id('1'), versionId: id('a'), status: 'synced', pinned: false,
    sha256: await hash('old'), ...(await vault.stat('edit.bin'))! });
  input.pendingNotes = new Set([id('3'), id('5')]);
  input.changes = [
    { type: 'create', kind: 'file', path: 'Created.md' }, { type: 'create', kind: 'file', path: 'created.md' },
    { type: 'modify', kind: 'file', path: 'stale.md' }, { type: 'create', kind: 'file', path: 'mount/hidden.md' },
  ];
  const budget = vi.spyOn(input.byteBudget, 'read');
  const snapshot = await collectUploads(input);
  expect(snapshot.entries.map((e) => e.path).sort()).toEqual(['created.md', 'edit.bin', 'failed.md']);
  expect(snapshot.entries.find((e) => e.path === 'created.md')?.nodeId).toBeNull();
  expect(snapshot.discardCount).toBe(3);
  expect(budget).toHaveBeenCalledWith(3);
});

it('a queued intent is pending until active and an acknowledgement covers only the committed bytes', async () => {
  const vault = new MemoryVault({ 'test.pdf': 'new' });
  const input = await inventory(vault);
  await input.store.mutate({ putNodes: [node('1', 'test.pdf', { syncedSha256: await hash('old') })] });
  const transfer = { nodeId: id('1'), queuedAt: 1, uploadId: id('b'), sha256: await hash('new'),
    size: 3, baseVersionId: null };
  await input.store.putTransfer(transfer);
  expect(await collectUploads(input)).toMatchObject({ notUploaded: 1, progressing: 1, discardCount: 1 });
  input.files.transfer = { direction: 'up', path: 'test.pdf', doneBytes: 3, totalBytes: 3 };
  await input.store.putTransfer({ ...transfer, acknowledgedSeq: 7 });
  expect((await collectUploads(input)).entries).toEqual([]);
  await vault.writeText('test.pdf', 'yet');
  expect((await collectUploads(input)).notUploaded).toBe(1);
});

it('tracked received text survives an interrupted receipt without hiding a legacy edit', async () => {
  const input = await inventory(new MemoryVault({ 'received.md': 'new text', 'legacy.md': 'new text' }));
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'old');
  const previous = { syncedSha256: await hash('old'), diskBaseline: Y.encodeStateAsUpdate(doc) };
  doc.getText('content').delete(0, 3);
  doc.getText('content').insert(0, 'new text');
  await input.store.mutate({ putNodes: [
    node('1', 'received.md', { ...previous, noteUploadsTracked: true }),
    node('2', 'legacy.md', { ...previous, diskBaseline: Y.encodeStateAsUpdate(doc) }),
  ] });
  for (const digit of ['1', '2']) await input.store.appendUpdate(id(digit), Y.encodeStateAsUpdate(doc));
  doc.destroy();
  expect(await collectUploads(input)).toMatchObject({
    entries: [{ path: 'legacy.md', state: 'pending' }], discardCount: 1,
  });
  input.pendingNotes = new Set([id('1')]);
  expect((await collectUploads(input)).discardCount).toBe(2);
});

it('an unsyncable record is no refusal and cannot hide an independent disk edit', async () => {
  const vault = new MemoryVault({ 'refused.md': 'clean' });
  const input = await inventory(vault);
  await input.store.mutate({ putNodes: [node('1', 'refused.md', { syncedSha256: await hash('clean') })], putUnsyncable: [
    { nodeId: id('1'), path: 'refused.md', kind: 'note', reason: 'invalid_name' },
  ] });
  expect((await collectUploads(input)).entries).toEqual([]);
  await vault.writeText('refused.md', 'edited');
  expect(await collectUploads(input)).toMatchObject({
    entries: [{ path: 'refused.md' }], blocked: 1, progressing: 0, discardCount: 1,
  });
});

it('re-stats growth before allocation and again after waiting for the lease', async () => {
  const vault = new MemoryVault({ 'grow.bin': 'a' });
  const input = await inventory(vault);
  input.maxFileBytes = 4;
  await input.store.mutate({ putNodes: [node('1', 'grow.bin')] });
  const stale = await vault.list();
  vi.spyOn(vault, 'list').mockResolvedValueOnce(stale);
  await vault.writeText('grow.bin', 'abc');
  const read = input.byteBudget.read.bind(input.byteBudget);
  const lease = vi.spyOn(input.byteBudget, 'read').mockImplementationOnce(async (size) => {
    await vault.writeText('grow.bin', 'oversized');
    return read(size);
  });
  expect(await collectUploads(input)).toMatchObject({ entries: [{ state: 'too-large' }], discardCount: 1 });
  expect(lease.mock.calls).toEqual([[3]]);
  expect(vault.calls.some((call) => call.method === 'readBinary')).toBe(false);
});

it('retries a changed revision during reading and blocks an unresolved snapshot', async () => {
  const vault = new MemoryVault({ 'moving.bin': 'old' });
  const input = await inventory(vault);
  await input.store.mutate({ putNodes: [node('1', 'moving.bin', { syncedSha256: await hash('old') })] });
  const read = vault.readBinary.bind(vault);
  vi.spyOn(vault, 'readBinary').mockImplementationOnce(async (path) => {
    const data = await read(path);
    await vault.writeText(path, 'new');
    return data;
  });
  expect(await collectUploads(input)).toMatchObject({ notUploaded: 1, discardCount: 1 });
  let revision = 0;
  vi.spyOn(vault, 'fileRevision').mockImplementation(() => ++revision);
  expect(await collectUploads(input)).toMatchObject({ blocked: 1, progressing: 0, discardCount: 1 });
});

it('an operation whose parent cannot be resolved is blocked and still counted', async () => {
  const input = await inventory();
  await input.store.mutate({ enqueueOps: [
    { op_id: id('a'), type: 'create', node_id: id('1'), name: 'N.md', kind: 'note', parent_id: id('2') },
  ] });
  expect(await collectUploads(input)).toMatchObject({
    entries: [{ nodeId: id('1') }], blocked: 1, progressing: 0, discardCount: 1,
  });
});

it('missing placements cannot erase a local generation or queued transfer', async () => {
  const input = await inventory();
  input.pendingNotes = new Set([id('1')]);
  await input.store.putTransfer({ nodeId: id('2'), queuedAt: 1, uploadId: null, sha256: await hash('a'),
    size: 1, baseVersionId: null });
  expect(await collectUploads(input)).toMatchObject({ blocked: 2, progressing: 0, discardCount: 2 });
});

it('queued parents resolve a create, and path-only transfer progress follows a deferred rename', async () => {
  const input = await inventory(new MemoryVault({ 'A/N.md': 'edit', 'latest.bin': 'file' }));
  await input.store.mutate({
    putNodes: [node('3', 'old.bin')],
    enqueueOps: [
      { op_id: id('a'), type: 'create', node_id: id('1'), name: 'A', kind: 'folder', parent_id: null },
      { op_id: id('b'), type: 'create', node_id: id('2'), name: 'N.md', kind: 'note', parent_id: id('1') },
    ],
    putPendingHooks: [{ kind: 'fileCreatedLocally', nodeId: id('3') }],
  });
  input.changes = [{ type: 'rename', oldPath: 'old.bin', path: 'latest.bin', kind: 'file' }];
  input.files.transfer = { direction: 'up', path: 'old.bin', doneBytes: 1, totalBytes: 4 };
  const snapshot = await collectUploads(input);
  expect(snapshot.entries.map((e) => [e.nodeId, e.path, e.state]).sort()).toEqual([
    [id('2'), 'A/N.md', 'pending'], [id('3'), 'latest.bin', 'uploading'],
  ]);
});

it('live placeholders and incoming files do not need another receipt to be excluded', async () => {
  const input = await inventory(new MemoryVault({ 'incoming.bin': '', 'placeholder.bin': '' }));
  input.files.incoming.push({ nodeId: id('1'), path: 'incoming.bin', deviceName: null, sha256: await hash('one'),
    received: 1, size: 3, thumbnail: false });
  input.files.placeholders.push({ nodeId: id('2'), path: 'placeholder.bin', versionId: id('c'),
    size: 3, sha256: await hash('two') });
  expect((await collectUploads(input)).entries).toEqual([]);
});

it('reuses only stable disk hashes and notices a same-length note edit before ingestion', async () => {
  const vault = new MemoryVault({ 'disk.md': 'old' });
  const input = await inventory(vault);
  input.hashes = new Map();
  await input.store.mutate({ putNodes: [node('1', 'disk.md', { syncedSha256: await hash('old') })] });
  expect((await collectUploads(input)).entries).toEqual([]);
  expect((await collectUploads(input)).entries).toEqual([]);
  expect(vault.calls.filter((call) => call.method === 'readBinary')).toHaveLength(1);
  await vault.writeText('disk.md', 'new');
  expect(await collectUploads(input)).toMatchObject({ notUploaded: 1, discardCount: 1 });
  expect(vault.calls.filter((call) => call.method === 'readBinary')).toHaveLength(2);
});

it('keeps a note refusal versioned when the attachment size limit would allow it', async () => {
  const vault = new MemoryVault({ 'note.md': 'one' });
  const input = await inventory(vault);
  await input.store.mutate({
    putNodes: [node('1', 'note.md', { syncedSha256: await hash('one') })],
    putUnsyncable: [{ nodeId: id('1'), kind: 'note', path: 'note.md', reason: 'too-large' }],
  });
  const before = await collectUploads(input);
  expect(before).toMatchObject({ blocked: 1, entries: [{ state: 'too-large', blockedVersion: expect.any(String) }] });
  await vault.writeText('note.md', 'two');
  const after = await collectUploads(input);
  expect(after).toMatchObject({ blocked: 1, entries: [{ state: 'too-large', blockedVersion: expect.any(String) }] });
  expect(after.entries[0]!.blockedVersion).not.toBe(before.entries[0]!.blockedVersion);
});

it('an oversized attachment is blocked without reading it', async () => {
  const vault = new MemoryVault({ 'big.bin': 'oversized' });
  const input = await inventory(vault);
  await input.store.mutate({ putNodes: [node('1', 'big.bin')] });
  input.maxFileBytes = 4;
  expect(await collectUploads(input)).toMatchObject({ entries: [{ state: 'too-large' }], blocked: 1, discardCount: 1 });
  expect(vault.calls.some((call) => call.method === 'readBinary')).toBe(false);
});
