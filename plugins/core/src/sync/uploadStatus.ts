import { nameKey, TEXT_KEY } from '@akashic-records/sync-shared';
import * as Y from 'yjs';

import type { LocalChange, LocalEntry, VaultAdapter } from './adapter';
import type { ByteBudget } from './byteBudget';
import type { NodeKind } from './contract';
import type { FilesStatus } from './files';
import { sha256Bytes } from './hash';
import { classify, pathKey } from './paths';
import type { LocalNode, LocalStore, QueuedOp } from './store';
import { belowMount } from './tree';

export interface UploadEntry {
  key: string;
  nodeId: string | null;
  path: string;
  state: 'pending' | 'uploading' | 'quota' | 'too-large' | 'refused';
  kind: NodeKind;
}

export interface UploadSnapshot {
  entries: UploadEntry[];
  notUploaded: number;
  progressing: number;
  blocked: number;
  discardCount: number;
  /** Leave also waits for folder operations, even when there are no files to count. */
  folderPending: boolean;
}

export interface UploadInventory {
  store: LocalStore;
  adapter: VaultAdapter;
  pendingNotes: ReadonlySet<string>;
  files: FilesStatus;
  changes: readonly LocalChange[];
  owns: (path: string) => boolean;
  byteBudget: ByteBudget;
  maxFileBytes?: number;
  hashes?: UploadHashes;
}

type Placement = Pick<UploadEntry, 'nodeId' | 'path' | 'kind'>;
export type UploadHashes = Map<string, { revision: number; mtime: number; size: number; hash: string }>;

/** Share these reads with the runtime's other status fields. */
export async function uploadRows(store: LocalStore) {
  const [nodes, queued, unsyncable, hooks, notes, states, transfers] = await Promise.all([
    store.nodes(), store.queued(), store.unsyncable(), store.pendingHooks(), store.noteUploads(),
    store.fileStates(), store.transfers(),
  ]);
  return { nodes, queued, unsyncable, hooks, notes, states, transfers };
}

function under(path: string, folder: string): boolean {
  return nameKey(path).startsWith(`${nameKey(folder)}/`);
}

/** TreeSync repaths nodes optimistically. Older queue rows can still name a previous location. */
function placements(nodes: readonly LocalNode[], queued: readonly QueuedOp[]): Map<string, Placement> {
  const result = new Map<string, Placement>(nodes.map((node) =>
    [node.id, { nodeId: node.id, path: node.path, kind: node.kind }]));
  const missing = new Map<string, QueuedOp>();
  for (const op of queued) {
    if (!result.has(op.node_id)) missing.set(op.node_id, { ...missing.get(op.node_id), ...op });
  }
  // An interrupted admission can have only the operation, including a queued parent.
  const resolve = (id: string): Placement | undefined => {
    const op = missing.get(id);
    if (!op) return result.get(id);
    missing.delete(id);
    const parent = op.parent_id == null ? '' : resolve(op.parent_id)?.path;
    const path = op.originPath ?? (op.name && parent !== undefined ? (parent ? `${parent}/${op.name}` : op.name) : null);
    if (!path) return;
    const kind = op.kind ?? (nameKey(path).endsWith('.md') ? 'note' : 'file');
    const item = { nodeId: id, path, kind };
    result.set(id, item);
    return item;
  };
  for (const id of missing.keys()) resolve(id);
  return result;
}

async function diskHash(input: UploadInventory, file: LocalEntry): Promise<string | null> {
  const { adapter, byteBudget, hashes } = input;
  const { path, size, mtime } = file;
  const revision = adapter.fileRevision(path);
  const cached = hashes?.get(path);
  if (cached && cached.revision === revision && cached.size === size && cached.mtime === mtime) return cached.hash;
  const release = await byteBudget.read(size);
  try {
    if (adapter.fileRevision(path) !== revision) return null;
    const hash = await sha256Bytes(await adapter.readBinary(path));
    if (revision !== null && adapter.fileRevision(path) === revision) {
      hashes?.set(path, { revision, size, mtime, hash });
    }
    return hash;
  } catch (error) {
    if (await adapter.stat(path) === null) return null;
    throw error;
  } finally { release(); }
}

/** A tree upsert can announce newer text while the previous disk receipt is still current. */
async function matchesBaseline(node: LocalNode, hash: string): Promise<boolean> {
  if (node.fileBehind?.includes(hash)) return true;
  if (!node.diskBaseline) return false;
  const baseline = new Y.Doc();
  try {
    Y.applyUpdate(baseline, node.diskBaseline);
    return hash === await sha256Bytes(new TextEncoder().encode(baseline.getText(TEXT_KEY).toJSON()));
  } finally { baseline.destroy(); }
}

const priority = { refused: 0, pending: 1, uploading: 2, quota: 3, 'too-large': 4 };

/** Project local work onto its current physical file. Nothing here admits, retries or acknowledges work. */
export async function collectUploads(
  input: UploadInventory,
  rows?: Awaited<ReturnType<typeof uploadRows>>,
): Promise<UploadSnapshot> {
  const { adapter, files, changes } = input;
  const { nodes, queued, unsyncable, hooks, notes, states, transfers } = rows ?? await uploadRows(input.store);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const mounts = new Map(nodes.filter((node) => node.mount != null).map((node) => [node.id, node]));
  const reserved = new Set(unsyncable.filter((row) => row.reason === 'preserved-local').map((row) => pathKey(row.path)));
  const placeholders = new Set([...files.incoming, ...files.placeholders].map((file) => pathKey(file.path)));
  for (const state of states) {
    if ((state.status === 'placeholder' || state.status === 'placeholder-pending') && state.placeholderPath) {
      placeholders.add(pathKey(state.placeholderPath));
    }
  }
  const owns = (path: string, id?: string) => input.owns(path) && !reserved.has(pathKey(path))
    && !(id && mounts.has(id)) && !belowMount(path, id, byId, mounts);
  const placed = placements(nodes, queued);
  for (const row of unsyncable) if (!placed.has(row.nodeId)) placed.set(row.nodeId, { ...row });
  const pending = new Set(queued.map((op) => op.node_id));
  for (const [id, item] of placed) if (!owns(item.path, id)) placed.delete(id);

  // A folder operation dirties its files, never the folder badge or the file counts itself.
  let folderPending = false;
  const folders = new Set<string>();
  for (const id of pending) if (placed.get(id)?.kind === 'folder') folders.add(id);
  if (folders.size) {
    folderPending = true;
    for (const [id, item] of placed) {
      if (item.kind === 'folder') continue;
      let parent = byId.get(id)?.parentId;
      const seen = new Set<string>();
      while (parent && !seen.has(parent)) {
        if (folders.has(parent)) { pending.add(id); break; }
        seen.add(parent);
        parent = byId.get(parent)?.parentId;
      }
    }
  }

  // Deferred events precede tree admission. Carry the identity through each rename, including descendants.
  const unadmitted = new Map<string, Placement>();
  const priorPaths = new Map<string, Placement>();
  for (const change of changes) {
    const from = change.type === 'rename' ? change.oldPath : change.path;
    if (!owns(from) || !owns(change.path) || change.type === 'modify') continue;
    if (change.kind === 'folder') folderPending = true;
    if (change.type === 'create') {
      if (change.kind === 'file') unadmitted.set(pathKey(change.path), { nodeId: null, path: change.path,
        kind: nameKey(change.path).endsWith('.md') ? 'note' : 'file' });
      continue;
    }
    for (const item of [...placed.values(), ...unadmitted.values()]) {
      if (pathKey(item.path) !== pathKey(from) && !(change.kind === 'folder' && under(item.path, from))) continue;
      if (item.nodeId) pending.add(item.nodeId);
      else unadmitted.delete(pathKey(item.path));
      if (change.type === 'rename') {
        priorPaths.set(pathKey(item.path), item);
        item.path = [change.path, ...item.path.split('/').slice(from.split('/').length)].join('/');
        if (!item.nodeId) unadmitted.set(pathKey(item.path), item);
      }
    }
  }

  const byPath = new Map([...placed.values()].map((item) => [pathKey(item.path), item]));
  const work = new Map<string, UploadEntry>();
  const add = (item: Placement | undefined, state: UploadEntry['state']) => {
    if (!item || item.kind === 'folder') return;
    const key = item.nodeId ?? pathKey(item.path);
    const previous = work.get(key);
    if (!previous || priority[state] >= priority[previous.state]) {
      work.set(key, { key, nodeId: item.nodeId, kind: item.kind, path: item.path, state });
    }
  };
  const atPath = (path: string): Placement | undefined => byPath.get(pathKey(path)) ?? priorPaths.get(pathKey(path)) ??
    (owns(path) ? { path, nodeId: null, kind: 'file' } : undefined);
  for (const record of unsyncable) add(placed.get(record.nodeId), record.reason === 'too-large' ? 'too-large' : 'refused');
  for (const id of pending) add(placed.get(id), 'pending');
  for (const [key, item] of unadmitted) if (!byPath.has(key) && !placeholders.has(key)) add(item, 'pending');
  for (const id of input.pendingNotes) add(placed.get(id), 'pending');
  for (const note of notes) add(placed.get(note.nodeId), 'pending');

  const receipts = new Map(states.map((state) => [state.nodeId, state]));
  const acknowledged = new Map<string, string>();
  for (const transfer of transfers) {
    if (transfer.acknowledgedSeq !== undefined) acknowledged.set(transfer.nodeId, transfer.sha256);
    else add(placed.get(transfer.nodeId), transfer.quotaBlocked ? 'quota' : 'pending');
  }
  const incomingNotes = new Set<string>();
  for (const hook of hooks) {
    if (hook.kind === 'noteChangedRemotely') incomingNotes.add(hook.nodeId);
    if (hook.kind === 'upload' || hook.kind === 'noteCreatedLocally' ||
        hook.kind === 'fileCreatedLocally' && !acknowledged.has(hook.nodeId)) add(placed.get(hook.nodeId), 'pending');
  }
  for (const state of states) if (state.status === 'too-large') add(placed.get(state.nodeId), 'too-large');
  for (const path of files.tooLarge) add(atPath(path), 'too-large');
  const quota = files.quotaBlocked;
  if (quota) {
    const parked = quota.nodeId ? placed.get(quota.nodeId) : atPath(quota.path);
    if (!parked?.nodeId || !acknowledged.has(parked.nodeId)) add(parked, 'quota');
  }
  if (files.transfer?.direction === 'up') {
    const active = atPath(files.transfer.path);
    if (!active?.nodeId || !acknowledged.has(active.nodeId)) add(active, 'uploading');
  }

  const disk = await adapter.list();
  if (input.hashes) {
    const paths = new Set(disk.map((entry) => entry.path));
    for (const path of input.hashes.keys()) if (!paths.has(path)) input.hashes.delete(path);
  }
  for (const file of disk) {
    if (file.kind !== 'file' || !owns(file.path)) continue;
    const kind = classify(file.path, 'file', adapter.configDir);
    if (kind !== 'file' && kind !== 'note') continue;
    const key = pathKey(file.path);
    if (file.size === 0 && placeholders.has(key)) continue;
    const item = byPath.get(key) ?? { path: file.path, nodeId: null, kind };
    const id = item.nodeId;
    if (kind === 'file' && file.size > (input.maxFileBytes ?? 268_435_456)) {
      add(item, 'too-large');
      continue;
    }
    if (id && work.has(id)) continue;
    const node = id && byId.get(id);
    if (!id || !node) { add(item, 'pending'); continue; }
    const receipt = receipts.get(id);
    if (file.size === 0 && (receipt?.status === 'placeholder' || receipt?.status === 'placeholder-pending'
      || node.incoming || incomingNotes.has(id))) continue;
    if (kind === 'note' && node.syncedSha256 === null && !node.diskBaseline &&
        node.size === file.size && node.mtime === file.mtime) continue;
    const hash = await diskHash(input, file);
    if (hash === null || hash === node.syncedSha256 || hash === acknowledged.get(id)
      || receipt?.status === 'synced' && hash === receipt.sha256
      || kind === 'note' && await matchesBaseline(node, hash)) continue;
    add(item, 'pending');
  }

  const entries = [...work.values()];
  const notUploaded = entries.filter((entry) => entry.state === 'pending').length;
  const progressing = notUploaded + entries.filter((entry) => entry.state === 'uploading').length;
  // A refusal can require Leave consent after the write has already been undone.
  const discardCount = entries.filter((entry) => entry.state !== 'refused').length;
  return { entries, notUploaded, progressing, blocked: entries.length - progressing, discardCount, folderPending };
}
