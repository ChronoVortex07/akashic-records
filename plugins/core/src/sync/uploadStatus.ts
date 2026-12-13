import { nameKey, TEXT_KEY } from '@akashic-records/sync-shared';
import * as Y from 'yjs';

import type { LocalChange, LocalEntry, VaultAdapter } from './adapter';
import type { ByteBudget } from './byteBudget';
import type { NodeKind } from './contract';
import type { FilesStatus } from './files';
import { sha256Bytes } from './hash';
import { classify, pathKey } from './paths';
import type { FileState, LocalNode, LocalStore, QueuedOp, Transfer } from './store';
import { belowMount, ownsTreeOperation, type TreeRefusal } from './tree';

export function discardSuffix(count: number): string {
  return count > 0 ? ` · ${count} unsent changes discarded` : '';
}

export interface UploadEntry {
  key: string;
  nodeId: string | null;
  path: string;
  state: 'pending' | 'uploading' | 'quota' | 'too-large' | 'refused' | 'blocked';
  error?: string;
  kind: NodeKind;
  /** Stable disk difference for which no queue, hook or live producer has claimed work. */
  diskGeneration?: string;
  /** Discard consent covers only the observed version, even if its badge stays the same. */
  blockedVersion?: string;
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
  topDeleted?: boolean;
  transfersPaused?: boolean;
  blockedNotes?: ReadonlySet<string>;
  adoptingMounts?: ReadonlySet<string>;
  isMount?: (path: string) => boolean;
  observedPaths?: ObservedPaths;
  refusals?: readonly TreeRefusal[];
  owns: (path: string) => boolean;
  byteBudget: ByteBudget;
  maxFileBytes?: number;
  hashes?: UploadHashes;
  /** An external write can precede the vault index and its change callback. */
  verifyDisk?: boolean;
}

type Placement = Pick<UploadEntry, 'nodeId' | 'path' | 'kind'>;
export type UploadHashes = Map<string, { revision: number; mtime: number; size: number; hash: string }>;
/** Last unresolved placement per tracked identity, for status only. Never an input to sync. */
export type ObservedPaths = Map<string, { path: string; deleted: boolean }>;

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

/** Listing metadata is only a hint. A lease is for one stable version of one file. */
async function diskEvidence(input: UploadInventory, file: LocalEntry, limit: number, tracked: boolean) {
  const { adapter, byteBudget, hashes } = input;
  const { path } = file;
  const cached = hashes?.get(path);
  if (!input.verifyDisk && cached && cached.revision === adapter.fileRevision(path) &&
      cached.size === file.size && cached.mtime === file.mtime) return cached;
  // A fresh hash may describe newer physical bytes than the index. Keep using
  // the physical stat while admitting that edit on the next drain.
  const physical = input.verifyDisk || cached?.revision === adapter.fileRevision(path);
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = adapter.fileRevision(path);
    const stat = await adapter.stat(path, physical);
    if (!stat || revision === null || adapter.fileRevision(path) !== revision) continue;
    const { size, mtime } = stat;
    if (size > limit || !tracked) return { revision, size, mtime, hash: undefined };
    const stable = async () => {
      const current = await adapter.stat(path, physical);
      return current?.size === size && current.mtime === mtime && adapter.fileRevision(path) === revision;
    };
    const release = await byteBudget.read(size);
    try {
      if (!await stable()) continue;
      const bytes = await adapter.readBinary(path);
      if (bytes.length !== size) continue;
      const hash = await sha256Bytes(bytes);
      if (!await stable()) continue;
      const evidence = { revision, size, mtime, hash };
      hashes?.set(path, evidence);
      return evidence;
    } finally { release(); }
  }
  throw new Error('File changed during the sync check. Retry when the write finishes.');
}

async function matchesText(updates: readonly Uint8Array[], hash: string): Promise<boolean> {
  if (!updates.length) return false;
  const baseline = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(baseline, update);
    return hash === await sha256Bytes(new TextEncoder().encode(baseline.getText(TEXT_KEY).toJSON()));
  } finally { baseline.destroy(); }
}

/** A committed upload supersedes older receipts, including a later revert to their exact bytes.
 * A newer server announcement can also have reached disk before its receipt was saved. */
function matchesFile(hash: string, node: LocalNode, receipt?: FileState, ack?: Transfer): boolean {
  const seq = ack?.acknowledgedSeq;
  return hash === ack?.sha256 && (receipt?.seq ?? -1) <= (seq ?? -1)
    || hash === node.syncedSha256 && (seq === undefined || (node.contentSeq ?? -1) >= seq)
    || receipt?.status === 'synced' && hash === receipt.sha256 && (seq === undefined || (receipt.seq ?? -1) >= seq);
}

const priority = { refused: 0, pending: 1, quota: 2, uploading: 3, 'too-large': 4, blocked: 5 };

/** Project local work onto its current physical file. Nothing here admits, retries or acknowledges work. */
export async function collectUploads(
  input: UploadInventory,
  rows?: Awaited<ReturnType<typeof uploadRows>>,
): Promise<UploadSnapshot> {
  const { adapter, files, changes } = input;
  const { nodes, queued, unsyncable, hooks, notes, states, transfers } = rows ?? await uploadRows(input.store);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const mounts = new Map(nodes.filter((node) => node.mount != null || input.adoptingMounts?.has(node.id))
    .map((node) => [node.id, node]));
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
  const runnable = queued.filter((op) => ownsTreeOperation(op, byId, mounts));
  const pending = new Set(runnable.map((op) => op.node_id));
  const excluded = new Set<string>();
  for (const [id, item] of placed) if (!owns(item.path, id)) {
    excluded.add(id);
    placed.delete(id);
  }

  // A queued delete can outlive its node row. Only the exact mounted
  // placement belongs to the parent, never the child's files below it.
  const mountOperation = (id: string, path?: string) => mounts.has(id) ||
    (!byId.has(id) && path !== undefined && input.isMount?.(path));
  let folderPending = runnable.some((op) => mountOperation(op.node_id, op.originPath));
  // A folder operation dirties its files, never the folder badge or the file counts itself.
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

  const listing = await adapter.list();
  const deleting = new Set(queued.filter((op) => op.type === 'delete').map((op) => op.node_id));
  const priorPaths = new Map<string, Placement>();
  // Routing can end without a queue row (offline startup or a failed enqueue). Remember
  // only observed changes to missing tracked paths, never infer a delete from absence.
  const observed = input.observedPaths;
  const present = new Set(input.topDeleted || observed && (observed.size || changes.length)
    ? listing.map(({ path }) => pathKey(path)) : []);
  for (const [id, last] of observed ?? []) {
    if (input.topDeleted && last.deleted) { observed?.delete(id); continue; }
    const item = placed.get(id);
    const reconciled = last.deleted ? present.has(pathKey(last.path)) : item?.path === last.path;
    if (!item || !byId.has(id) || deleting.has(id) || !owns(last.path, id) || reconciled || present.has(pathKey(item.path))) {
      observed?.delete(id);
      continue;
    }
    priorPaths.set(pathKey(item.path), item);
    item.path = last.path;
    pending.add(id);
    if (item.kind === 'folder') folderPending = true;
  }

  // Deferred events precede live arrivals. Carry the identity through each rename, including descendants.
  const unadmitted = new Map<string, Placement>();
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
      // A delete for a previous owner of this path must not follow the next occupant's rename.
      if (item.nodeId && deleting.has(item.nodeId)) continue;
      if (pathKey(item.path) !== pathKey(from) && !(change.kind === 'folder' && under(item.path, from))) continue;
      if (item.nodeId) pending.add(item.nodeId);
      else unadmitted.delete(pathKey(item.path));
      if (change.type === 'rename') {
        priorPaths.set(pathKey(item.path), item);
        item.path = [change.path, ...item.path.split('/').slice(from.split('/').length)].join('/');
        if (!item.nodeId) unadmitted.set(pathKey(item.path), item);
      }
      if (observed && item.nodeId) {
        const node = byId.get(item.nodeId);
        if (node && !present.has(pathKey(node.path))) {
          observed.set(node.id, { path: item.path, deleted: change.type === 'delete' });
        }
      }
    }
  }

  const byPath = new Map([...placed.values()].map((item) => [pathKey(item.path), item]));
  const work = new Map<string, UploadEntry>();
  const add = (item: Placement | undefined, state: UploadEntry['state'], error?: string) => {
    if (!item || item.kind === 'folder' && state !== 'refused' && state !== 'blocked') return;
    const key = item.nodeId ?? pathKey(item.path);
    const previous = work.get(key);
    if (!previous || priority[state] > priority[previous.state] || error) {
      work.set(key, { key, nodeId: item.nodeId, kind: item.kind, path: item.path, state, ...(error && { error }) });
    }
  };
  const atPath = (path: string): Placement | undefined => byPath.get(pathKey(path)) ?? priorPaths.get(pathKey(path)) ??
    (owns(path) ? { path, nodeId: null, kind: 'file' } : undefined);
  const localWork = (nodeId: string, kind: NodeKind, path = nodeId) => {
    const item = placed.get(nodeId);
    if (!item && !excluded.has(nodeId)) {
      add({ nodeId, kind, path }, 'blocked', 'Could not resolve the queued change to a vault path.');
    }
    return item;
  };
  // A restored refusal still requires consent. A durable "Not synced" badge alone says
  // nothing about a refusal or whether independent bytes remain on disk.
  for (const refusal of input.refusals ?? []) {
    const item = placed.get(refusal.nodeId) ?? refusal;
    // The parent submits the operation on a mount itself. Its contents still belong to the child.
    if (!mountOperation(refusal.nodeId, item.path) && !owns(item.path, refusal.nodeId)) continue;
    if (refusal.error) add(item, 'blocked', refusal.error);
    else add(item, 'refused');
  }
  const unsyncableIds = new Set(unsyncable.filter((row) => row.reason !== 'too-large').map((row) => row.nodeId));
  // Size refusals belong to one disk version. Keep them for missing files, but
  // let a verified replacement compete on its own merits with other work.
  const oversized = new Map<string, { item: Placement; stat?: { size: number; mtime: number } }>();
  const rememberSize = (item?: Placement, stat?: { size: number; mtime: number }) => {
    // Only the attachment limit can establish that a file now fits.
    if (item?.kind === 'file') oversized.set(item.nodeId ?? pathKey(item.path), { item, stat });
    else add(item, 'too-large');
  };
  for (const path of files.tooLarge) rememberSize(atPath(path));
  for (const record of unsyncable) if (record.reason === 'too-large') rememberSize(placed.get(record.nodeId), record.disk);
  for (const state of states) if (state.status === 'too-large') rememberSize(placed.get(state.nodeId), state);
  for (const op of queued) if (!placed.has(op.node_id)) localWork(op.node_id, op.kind ?? 'file', op.name ?? op.node_id);
  for (const id of pending) add(placed.get(id), 'pending');
  for (const [key, item] of unadmitted) if (!byPath.has(key) && !placeholders.has(key)) add(item, 'pending');
  const pendingNotes = new Set([...input.pendingNotes, ...notes.map((note) => note.nodeId)]);
  for (const id of pendingNotes) add(localWork(id, 'note'), input.blockedNotes?.has(id) ? 'blocked' : 'pending');

  const receipts = new Map(states.map((state) => [state.nodeId, state]));
  const acknowledged = new Map<string, Transfer>();
  const quota = files.quotaBlocked;
  const parkedUploads = quota !== null || transfers.some((transfer) =>
    transfer.quotaBlocked && transfer.acknowledgedSeq === undefined && placed.has(transfer.nodeId));
  const addContent = (item: Placement | undefined) => {
    if (item?.nodeId && unsyncableIds.has(item.nodeId)) add(item, 'blocked');
    else if (input.topDeleted && item?.kind === 'file' && !present.has(pathKey(item.path)) &&
      !(files.transfer?.direction === 'up' && files.transfer.path === item.path)) add(item, 'blocked');
    else if (item?.kind === 'file' && parkedUploads) add(item, 'quota');
    else if (item?.kind === 'file' && input.transfersPaused) add(item, 'blocked');
    else add(item, 'pending');
  };
  for (const transfer of transfers) {
    if (transfer.acknowledgedSeq !== undefined) acknowledged.set(transfer.nodeId, transfer);
    else addContent(localWork(transfer.nodeId, 'file'));
  }
  const incomingNotes = new Set<string>();
  for (const hook of hooks) {
    if (hook.kind === 'noteChangedRemotely') incomingNotes.add(hook.nodeId);
    if (hook.kind === 'upload' || hook.kind === 'noteCreatedLocally') {
      const note = localWork(hook.nodeId, 'note');
      if (input.blockedNotes?.has(hook.nodeId) || (input.topDeleted && note && hook.kind === 'noteCreatedLocally' &&
          !present.has(pathKey(note.path)) && !pendingNotes.has(hook.nodeId))) add(note, 'blocked');
      else addContent(note);
    }
    if (hook.kind === 'fileCreatedLocally' && !acknowledged.has(hook.nodeId)) addContent(localWork(hook.nodeId, 'file'));
  }
  if (quota) {
    const parked = quota.nodeId ? placed.get(quota.nodeId) : atPath(quota.path);
    if (!parked?.nodeId || !acknowledged.has(parked.nodeId)) add(parked, 'quota');
  }
  let sending: string | undefined;
  if (files.transfer?.direction === 'up') {
    const active = atPath(files.transfer.path);
    if (active && (!active.nodeId || !acknowledged.has(active.nodeId))) {
      if (!quota) sending = active.nodeId ?? pathKey(active.path);
      add(active, quota ? 'quota' : 'uploading');
    }
  }

  if (input.hashes) {
    const paths = new Set(listing.map((entry) => entry.path));
    for (const path of input.hashes.keys()) if (!paths.has(path)) input.hashes.delete(path);
  }
  for (const file of listing) {
    if (file.kind !== 'file' || !owns(file.path)) continue;
    const kind = classify(file.path, 'file', adapter.configDir);
    if (kind !== 'file' && kind !== 'note') continue;
    const key = pathKey(file.path);
    const item = byPath.get(key) ?? { path: file.path, nodeId: null, kind };
    const id = item.nodeId;
    const identity = id ?? key;
    const alreadyPending = work.get(identity)?.state === 'pending';
    let disk: Awaited<ReturnType<typeof diskEvidence>> | undefined;
    try {
      // Even a file already counted for a rename needs evidence for FileManager's cold reconciliation.
      const node = id && byId.get(id);
      const limit = kind === 'file' ? input.maxFileBytes ?? 268_435_456 : Infinity;
      disk = await diskEvidence(input, file, limit, !!node);
      const prior = oversized.get(identity)?.stat;
      oversized.delete(identity);
      if (disk.size > limit || prior && prior.size === disk.size && prior.mtime === disk.mtime) {
        add(item, 'too-large');
        continue;
      }
      if (disk.size === 0 && placeholders.has(key)) continue;
      if (!id || !node || disk.hash === undefined) { addContent(item); continue; }
      const receipt = receipts.get(id);
      if (disk.size === 0 && (receipt?.status === 'placeholder' || receipt?.status === 'placeholder-pending'
        || node.incoming || incomingNotes.has(id))) continue;
      const { hash } = disk;
      if (kind === 'file') {
        if (matchesFile(hash, node, receipt, acknowledged.get(id))) continue;
      } else {
        if (hash === node.syncedSha256 || node.fileBehind?.includes(hash)) continue;
        const initial = node.syncedSha256 === null && node.size === disk.size && node.mtime === disk.mtime;
        if (initial && !node.diskBaseline && !unsyncableIds.has(id)) continue;
        if (node.diskBaseline && (initial || incomingNotes.has(id) || node.noteUploadsTracked) &&
            await matchesText([node.diskBaseline], hash)) continue;
        // Only tracked logs distinguish received/acknowledged text from untagged legacy edits.
        // A pending generation above still counts independently of the disk comparison.
        if (node.noteUploadsTracked && !pendingNotes.has(id) && await matchesText(await input.store.updates(id), hash)) continue;
      }
      addContent(item);
    } catch (error) {
      input.hashes?.delete(file.path);
      add(item, 'blocked', error instanceof Error && error.message || 'Could not check the local file.');
    } finally {
      // Only the final entry tells us whether a disk-only edit is parked by quota.
      const entry = work.get(identity);
      if (disk && entry && entry.state !== 'uploading') {
        const version = [disk.revision, disk.mtime, disk.size, disk.hash].join('/');
        if (entry.state !== 'pending') entry.blockedVersion = version;
        else if (!alreadyPending) entry.diskGeneration = version;
      }
    }
  }

  for (const { item } of oversized.values()) add(item, 'too-large');
  const entries = [...work.values()];
  const notUploaded = entries.filter((entry) => entry.state === 'pending').length;
  // A blocked disk check cannot stop an already captured transfer or an independent tree write.
  const progressing = entries.filter((entry) => entry.state === 'pending' || entry.key === sending ||
    (entry.kind !== 'folder' && placed.has(entry.key) && pending.has(entry.key))).length;
  // A refusal can require Leave consent after the write has already been undone.
  const discardCount = entries.filter((entry) => entry.kind !== 'folder' && entry.state !== 'refused').length;
  return { entries, notUploaded, progressing, blocked: entries.length - progressing, discardCount, folderPending };
}
