import {
  parseFeedEvent,
  parseNodeView,
  parseTreeOp,
  type FeedEvent,
  type NodeKind,
  type NodeView,
  type TreeOp,
  type VaultRole,
} from './contract';
import { ID_PATTERN } from '@akashic-records/sync-shared';
import type { RootKind } from './rootsContract';

export interface Admission {
  readonly epoch: number;
  readonly role: VaultRole;
}

export interface Binding {
  serviceUrl: string;
  vaultId: string;
  vaultName: string;
  userId: string;
  boundAt: number;
  role?: VaultRole;
  /** Local to this binding. Legacy bindings start in epoch zero. */
  roleEpoch?: number;
  /** First writable epoch after the last observed viewer role, until reconciliation commits. */
  upgradeEpoch?: number;
  ownerName?: string;
  /** Resume server reconciliation before admitting any work after an interrupted access transition. */
  accessReset?: boolean;
  accessDiscardCount?: number;
  /** Durably claimed before the one aggregate role-change notice is displayed. */
  accessNoticeClaimed?: boolean;
  accessLost?: 'removed' | 'left';
  /** Pin possible group members before the host can list and journal the loss. */
  lossFolderCtimes?: Record<string, number>;
  /** Claimed durably before showing the loss notice; cleanup may still need retries. */
  accessLossNotified?: boolean;
}

export function isSharedBinding(binding: Binding): boolean {
  return binding.role !== undefined && binding.role !== 'owner';
}

export interface LocalNode {
  /** A permanent deletion may have reached disk before its tracking row was retired. */
  removalAttempted?: true;
  /** The tracked file was absent or replaced. Replay may only retire an empty path. */
  removalProtected?: true;
  /** Content admitted before an interrupted viewer handover, until a fresh edit or upload. */
  recoverySha256?: string;
  /** A local create can leave the tree queue before its file manager has started. */
  admission?: Admission;
  mount?: NodeView['mount'];
  /** Source of the captured adoption records; never a boundary for new content. */
  mountSourcePath?: string;
  /** Fixed identities captured at split discovery, retired with the adoption seam. */
  mountRetainedNodeIds?: string[];
  id: string;
  parentId: string | null;
  name: string;
  kind: NodeKind;
  revision: number;
  path: string;
  syncedSha256: string | null;
  /** Current server file version; absent on legacy rows and non-file nodes. */
  contentVersionId?: string | null;
  /** Current server file size; absent on legacy rows and files without content. */
  contentSize?: number;
  contentSeq?: number;
  /** Whether the server says the current content has a thumbnail; absent on older servers. */
  contentThumbnail?: boolean;
  incoming?: LocalIncoming | null;
  mtime: number;
  size: number;
  /** Exact Yjs state corresponding to the last disk ingest/write-back. Absent on legacy rows. */
  diskBaseline?: Uint8Array;
  /** From this baseline onward every unacknowledged local append carries an upload ID. */
  noteUploadsTracked?: true;
  /** Detached editor state, retained until its next disk save or write-back. */
  handoverBaseline?: Uint8Array;
  /**
   * SHA-256s (hex) of texts the note file may still hold while `diskBaseline` describes newer editor text it has
   * not received yet: the file's own text when the baseline ran ahead, then each older editor snapshot the baseline
   * moved past. Absent when the file matches the baseline.
   */
  fileBehind?: string[];
}

export interface LocalIncoming {
  sha256: string;
  size: number;
  received: number;
  deviceName: string | null;
  thumbnail: boolean;
}

export interface BindingConflictRetry {
  sourcePath: string;
  deviceLabel: string;
  reservedPaths: string[];
  ordinal: number;
}

export interface PendingNameTakenRecovery {
  fromPath: string;
  serverNode: NodeView;
  stage: 'rename-planned' | 'local-renamed';
}

export interface PendingOperationCollision {
  fromPath: string;
  stage: 'rename-planned' | 'local-renamed';
  followupParentId?: string | null;
}

export type QueuedOp = TreeOp & {
  admission?: Admission;
  retryCount?: number;
  originPath?: string;
  bindingConflict?: BindingConflictRetry;
  pendingNameTaken?: PendingNameTakenRecovery;
  pendingCollision?: PendingOperationCollision;
};

export interface DeferredRemote {
  key: string;
  event: FeedEvent;
}

export interface UnsyncableRecord {
  admission?: Admission;
  /** Disk version of a local edit that has no tree node or transfer yet. */
  disk?: { size: number; mtime: number; sha256?: string };
  placeholderArtifact?: boolean;
  path: string;
  reason: string;
  nodeId: string;
  kind: NodeKind;
}

export interface PendingHook {
  admission?: Admission;
  kind: 'noteCreatedLocally' | 'noteChangedRemotely' | 'noteRemoved' | 'upload' |
    'fileCreatedLocally' | 'fileContentChanged' | 'fileRemoved';
  nodeId: string;
}

export interface FileState {
  placeholderPath?: string;
  placeholderHistory?: string[];
  incoming?: true;
  seq?: number;
  nodeId: string;
  versionId: string | null;
  sha256: string | null;
  size: number;
  mtime: number;
  status: 'synced' | 'placeholder-pending' | 'placeholder' | 'too-large';
  pinned: boolean;
}

export interface ContentThumbnailRecord {
  key: string;
  nodeId: string;
  sha256: string;
  data: Uint8Array | null;
  type: string | null;
  fetchedAt: number;
}

export interface Transfer {
  admission?: Admission;
  intentId?: string;
  acknowledgedSeq?: number;
  quotaBlocked?: true;
  nodeId: string;
  uploadId: string | null;
  sha256: string;
  size: number;
  baseVersionId: string | null;
  queuedAt: number;
}

export interface NoteUpload {
  admission?: Admission;
  nodeId: string;
  uploadId: string;
}

export type BindingJournalAction = 'folder' | 'server' | 'local' | 'differ' | 'remote';
export type BindingJournalStage =
  | 'planned'
  | 'local-renamed'
  | 'local-linked'
  | 'conflict-linked'
  | 'server-linked'
  | 'done';

/** Durable binding work sufficient to resume even when a fresh plan classifies the path differently. */
export interface BindingJournalEntry {
  admission?: Admission;
  id: string;
  vaultId: string;
  action: BindingJournalAction;
  stage: BindingJournalStage;
  path: string;
  serverPath?: string;
  nodeId?: string;
  kind: NodeKind;
  sha256?: string;
  node?: NodeView;
  conflictPath?: string;
  conflictNodeId?: string;
  deviceLabel?: string;
  reservedPaths?: string[];
  ordinal?: number;
  deferredKey?: string;
  /** Detached, completed remote journal row retained until its file rename event is consumed. */
  pendingFileRename?: boolean;
  /** Removal preservation that must stay local even when within the upload size limit. */
  localOnly?: boolean;
}

export interface TreeMutation {
  /** An edit without a tree op, or an admitted op moving to a server-assigned identity. */
  admitNode?: { nodeId: string; admission?: Admission };
  putNodes?: readonly LocalNode[];
  /** Commit ingestion, its disk baseline and any local upload generation together. */
  appendUpdates?: ReadonlyArray<{ nodeId: string; update: Uint8Array; uploadId?: string }>;
  /** TreeSync-owned fields; the stored DocManager-owned disk baseline is preserved atomically. */
  putTreeNodes?: readonly LocalNode[];
  /** Record a note baseline on the current row, even if its path changed during acknowledgement. */
  putNoteReceipts?: ReadonlyArray<{
    nodeId: string;
    /** An ingestion advances the merge base without acknowledging a disk write. */
    syncedSha256?: string;
    diskBaseline: Uint8Array;
    noteUploadsTracked?: true;
    fileBehind: string[] | undefined;
    file?: Pick<LocalNode, 'path' | 'revision' | 'mtime' | 'size'>;
  }>;
  /** Drop a node's file-behind marker on the stored record, only while it still holds `expected`. */
  clearFileBehind?: ReadonlyArray<{ nodeId: string; expected: readonly string[] }>;
  deleteNodeIds?: readonly string[];
  enqueueOps?: readonly QueuedOp[];
  dequeueOpIds?: readonly string[];
  putDeferred?: readonly DeferredRemote[];
  deleteDeferredKeys?: readonly string[];
  putUnsyncable?: readonly UnsyncableRecord[];
  deleteUnsyncablePaths?: readonly string[];
  putPendingHooks?: readonly PendingHook[];
  deletePendingHooks?: readonly PendingHook[];
  putBindingJournal?: readonly BindingJournalEntry[];
  deleteBindingJournalIds?: readonly string[];
  cursor?: number;
}

export type LocalStoreErrorKind = 'corrupt' | 'invalid_argument';

export class LocalStoreError extends Error {
  constructor(readonly kind: LocalStoreErrorKind, message: string) {
    super(message);
    this.name = 'LocalStoreError';
  }
}

type ReserveMigrationPath = (path: string, required?: boolean) => Promise<void>;

export interface LocalStore {
  setAdmission(admission: Admission): void;
  exportSubtree(topNodeId: string, kind: RootKind): Promise<SubtreeExport>;
  importSubtree(data: SubtreeExport): Promise<void>;
  adoptionSource(): Promise<SubtreeIdentity | null>;
  forgetNodes(nodeIds: readonly string[]): Promise<void>;
  relistRequired(): Promise<boolean>;
  setRelistRequired(required: boolean): Promise<void>;
  close(): void;
  migrateLocalPaths(reserve: ReserveMigrationPath): Promise<void>;
  getBinding(): Promise<Binding | null>;
  setBinding(binding: Binding | null): Promise<void>;
  getPendingBinding(): Promise<Binding | null>;
  setPendingBinding(binding: Binding | null): Promise<void>;
  cancelPendingBinding(): Promise<void>;
  nodes(): Promise<LocalNode[]>;
  queued(): Promise<QueuedOp[]>;
  deferred(): Promise<DeferredRemote[]>;
  unsyncable(): Promise<UnsyncableRecord[]>;
  pendingHooks(): Promise<PendingHook[]>;
  bindingJournal(): Promise<BindingJournalEntry[]>;
  fileStates(): Promise<FileState[]>;
  putFileState(state: FileState): Promise<void>;
  deleteFileState(nodeId: string): Promise<void>;
  contentThumbnail(nodeId: string, sha256: string): Promise<ContentThumbnailRecord | null>;
  putContentThumbnail(record: ContentThumbnailRecord): Promise<void>;
  transfers(): Promise<Transfer[]>;
  putTransfer(transfer: Transfer): Promise<void>;
  deleteTransfer(nodeId: string): Promise<void>;
  filesReconciledAt(): Promise<number | null>;
  setFilesReconciledAt(at: number): Promise<void>;
  cursor(): Promise<number>;
  mutate(mutation: TreeMutation): Promise<void>;
  /** Only local changes supply an upload id. Received updates leave it untouched. */
  appendUpdate(nodeId: string, update: Uint8Array, uploadId?: string): Promise<void>;
  noteUploads(): Promise<NoteUpload[]>;
  acknowledgeNote(nodeId: string, uploadId: string): Promise<boolean>;
  updates(nodeId: string): Promise<Uint8Array[]>;
  compact(nodeId: string, state: Uint8Array): Promise<void>;
  deleteDoc(nodeId: string): Promise<void>;
  resetRefusedWork(binding: Binding): Promise<ReadonlySet<string>>;
  clear(): Promise<void>;
}

export interface SubtreeIdentity {
  topNodeId: string;
  kind: RootKind;
  sourcePath: string;
  nodeIds: string[];
}

export interface SubtreeExport extends SubtreeIdentity {
  nodes: LocalNode[];
  queued: QueuedOp[];
  unsyncable: UnsyncableRecord[];
  pendingHooks: PendingHook[];
  bindingJournal: BindingJournalEntry[];
  updates: Array<{ node_id: string; update: Uint8Array }>;
  noteUploads: NoteUpload[];
  fileStates: FileState[];
  contentThumbnails: ContentThumbnailRecord[];
  transfers: Transfer[];
}

const DATABASE_VERSION = 8;
const META = 'meta';
const PENDING_LOCAL_PATHS = 'pendingLocalPaths';
const NOTE_UPLOAD_PREFIX = 'noteUpload:';
const NODES = 'nodes';
const QUEUE = 'queue';
const DEFERRED = 'deferred';
const UNSYNCABLE = 'unsyncable';
const PENDING_HOOKS = 'pendingHooks';
const BINDING_JOURNAL = 'bindingJournal';
const UPDATES = 'updates';
const FILE_STATES = 'fileStates';
const THUMBNAILS = 'thumbnails';
const CONTENT_THUMBNAILS = 'contentThumbnails';
const TRANSFERS = 'transfers';
const OP_ID = 'op_id';
const NODE_ID = 'node_id';
const HOOK_ID = 'hook_id';

interface MetaRecord {
  key: string;
  value: unknown;
  admission?: Admission;
}

interface QueueRecord {
  admission?: Admission;
  sequence?: number;
  op_id: string;
  op: TreeOp;
  retry_count?: number;
  origin_path?: string;
  binding_conflict?: BindingConflictRetry;
  pending_name_taken?: PendingNameTakenRecovery;
  pending_collision?: PendingOperationCollision;
}

type DeferredRecord = DeferredRemote;

interface UpdateRecord {
  admission?: Admission;
  sequence?: number;
  node_id: string;
  update: Uint8Array;
}

interface PreparedAppend {
  record: UpdateRecord;
  upload: MetaRecord | undefined;
}

type PendingHookRecord = PendingHook & { sequence?: number };

export async function openLocalStore(name: string, idb: IDBFactory): Promise<LocalStore> {
  const database = await openDatabase(name, idb);
  return new IndexedDbLocalStore(database);
}

class IndexedDbLocalStore implements LocalStore {
  constructor(private readonly database: IDBDatabase) {}

  private admission?: Admission;

  /** RootRuntime switches writers only after draining the preceding role. */
  setAdmission(admission: Admission): void {
    this.admission = admission;
  }

  /** Choose the epoch once, before scheduling any asynchronous IndexedDB callbacks.
   * Retries and replacement IDs carry their original admission across writable role changes. */
  private stamp<T extends { admission?: Admission }>(row: T, admission = this.admission): T {
    return row.admission || !admission ? row : { ...row, admission };
  }

  async exportSubtree(topNodeId: string, kind: RootKind): Promise<SubtreeExport> {
    const nodes = await this.nodes();
    const top = nodes.find((node) => node.id === topNodeId);
    if (top === undefined) throw new Error('Adoption mount is missing');
    const sourcePath = top.mountSourcePath ?? top.path;
    const ids = new Set(top.mountRetainedNodeIds ?? []);
    if (kind === 'file' && top.mount == null) ids.add(top.id);
    const queued = await this.queued();
    let previous = -1;
    while (previous !== ids.size) {
      previous = ids.size;
      for (const node of nodes) if (node.id !== topNodeId && node.parentId !== null &&
        (ids.has(node.parentId) || kind === 'folder' && node.parentId === topNodeId)) ids.add(node.id);
      for (const op of queued) if (op.parent_id != null &&
        (ids.has(op.parent_id) || kind === 'folder' && op.parent_id === topNodeId)) ids.add(op.node_id);
    }
    const relative = (path: string): string => kind === 'file' ? path.split('/').at(-1)!
      : path.startsWith(`${sourcePath}/`) ? path.slice(sourcePath.length + 1)
        : path.startsWith(`${top.path}/`) ? path.slice(top.path.length + 1) : path;
    const unsyncable = (await this.unsyncable()).filter((row) => ids.has(row.nodeId) ||
      top.mountRetainedNodeIds === undefined && row.path.startsWith(`${sourcePath}/`));
    for (const row of unsyncable) ids.add(row.nodeId);
    const parent = (id: string | null): string | null => id === topNodeId || !ids.has(id ?? '') ? null : id;
    const rebaseView = (node: NodeView): NodeView => ({ ...node, parent_id: parent(node.parent_id) });
    const journals = (await this.bindingJournal()).filter((row) => ids.has(row.nodeId ?? '') || ids.has(row.conflictNodeId ?? ''));
    const thumbnails = this.database.transaction(CONTENT_THUMBNAILS, 'readonly');
    const contentThumbnails = await requestResult(thumbnails.objectStore(CONTENT_THUMBNAILS).getAll());
    await transactionDone(thumbnails);
    if (!Array.isArray(contentThumbnails) || !contentThumbnails.every(isContentThumbnailRecord)) throw invalidStoredValue('content thumbnails');
    return {
      topNodeId, kind, sourcePath, nodeIds: [...ids],
      nodes: nodes.filter((node) => ids.has(node.id)).map((node) => ({ ...node, parentId: parent(node.parentId), path: relative(node.path) })),
      queued: queued.filter((op) => ids.has(op.node_id)).map((op) => ({ ...op,
        ...(op.parent_id === undefined ? {} : { parent_id: parent(op.parent_id) }),
        ...(op.originPath === undefined ? {} : { originPath: relative(op.originPath) }),
        ...(op.bindingConflict === undefined ? {} : { bindingConflict: { ...op.bindingConflict,
          sourcePath: relative(op.bindingConflict.sourcePath), reservedPaths: op.bindingConflict.reservedPaths.map(relative) } }),
        ...(op.pendingNameTaken === undefined ? {} : { pendingNameTaken: { ...op.pendingNameTaken,
          fromPath: relative(op.pendingNameTaken.fromPath), serverNode: rebaseView(op.pendingNameTaken.serverNode) } }),
        ...(op.pendingCollision === undefined ? {} : { pendingCollision: { ...op.pendingCollision,
          fromPath: relative(op.pendingCollision.fromPath), ...(op.pendingCollision.followupParentId === undefined ? {}
            : { followupParentId: parent(op.pendingCollision.followupParentId) }) } }),
      })),
      unsyncable: unsyncable.map((row) => ({ ...row, path: relative(row.path) })),
      pendingHooks: (await this.pendingHooks()).filter((row) => ids.has(row.nodeId)),
      bindingJournal: journals.map((row) => ({ ...row, path: relative(row.path),
        ...(row.serverPath === undefined ? {} : { serverPath: relative(row.serverPath) }),
        ...(row.conflictPath === undefined ? {} : { conflictPath: relative(row.conflictPath) }),
        ...(row.reservedPaths === undefined ? {} : { reservedPaths: row.reservedPaths.map(relative) }),
        ...(row.node === undefined ? {} : { node: rebaseView(row.node) }),
      })),
      updates: (await Promise.all([...ids].map(async (id) => (await this.updates(id)).map((update) => ({ node_id: id, update }))))).flat(),
      noteUploads: (await this.noteUploads()).filter((row) => ids.has(row.nodeId)),
      fileStates: (await this.fileStates()).filter((row) => ids.has(row.nodeId)).map((row) => ({ ...row,
        ...(row.placeholderPath === undefined ? {} : { placeholderPath: relative(row.placeholderPath) }),
        ...(row.placeholderHistory === undefined ? {} : { placeholderHistory: row.placeholderHistory.map(relative) }),
      })),
      contentThumbnails: contentThumbnails.filter((row) => ids.has(row.nodeId)),
      transfers: (await this.transfers()).filter((row) => ids.has(row.nodeId)),
    };
  }

  async importSubtree(data: SubtreeExport): Promise<void> {
    const uploads = data.noteUploads.map(({ nodeId, uploadId, admission }) => noteUploadRecord(nodeId, uploadId, admission));
    // This destination has never run. The copying journal remains authoritative
    // across every await, including an interrupted clear or metadata write.
    await this.clear();
    await this.mutate({ putNodes: data.nodes, enqueueOps: data.queued, putUnsyncable: data.unsyncable,
      putPendingHooks: data.pendingHooks, putBindingJournal: data.bindingJournal, cursor: 0 });
    const transaction = this.database.transaction([META, UPDATES, FILE_STATES, CONTENT_THUMBNAILS, TRANSFERS], 'readwrite');
    for (const row of data.updates) transaction.objectStore(UPDATES).add(row);
    for (const row of uploads) transaction.objectStore(META).put(row);
    for (const row of data.fileStates) transaction.objectStore(FILE_STATES).put(row);
    for (const row of data.contentThumbnails) transaction.objectStore(CONTENT_THUMBNAILS).put(row);
    for (const row of data.transfers) transaction.objectStore(TRANSFERS).put(row);
    const { topNodeId, kind, sourcePath, nodeIds } = data;
    transaction.objectStore(META).put({ key: 'adoptionSource', value: { topNodeId, kind, sourcePath, nodeIds } });
    transaction.objectStore(META).put({ key: 'relistRequired', value: true });
    await transactionDone(transaction);
  }

  async adoptionSource(): Promise<SubtreeIdentity | null> {
    const value = (await this.readMeta('adoptionSource'))?.value;
    if (value === undefined) return null;
    if (!isObject(value) || typeof value.topNodeId !== 'string' || !ID_PATTERN.test(value.topNodeId) ||
      (value.kind !== 'folder' && value.kind !== 'file') || typeof value.sourcePath !== 'string' ||
      !Array.isArray(value.nodeIds) || !value.nodeIds.every((id): id is string => typeof id === 'string' && ID_PATTERN.test(id))) {
      throw invalidStoredValue('adoption source');
    }
    return { topNodeId: value.topNodeId, kind: value.kind, sourcePath: value.sourcePath, nodeIds: value.nodeIds };
  }

  async forgetNodes(nodeIds: readonly string[]): Promise<void> {
    const ids = new Set(nodeIds);
    const names = [NODES, QUEUE, DEFERRED, UNSYNCABLE, PENDING_HOOKS, BINDING_JOURNAL, UPDATES, FILE_STATES, CONTENT_THUMBNAILS, TRANSFERS];
    const transaction = this.database.transaction([META, ...names], 'readwrite');
    for (const id of ids) transaction.objectStore(META).delete(NOTE_UPLOAD_PREFIX + id);
    for (const name of names) {
      const request = transaction.objectStore(name).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor === null) return;
        const row = cursor.value as Record<string, unknown>;
        const op = row.op as TreeOp | undefined;
        const event = row.event as FeedEvent | undefined;
        if ([row.id, row.nodeId, row.node_id, row.conflictNodeId, op?.node_id, event?.node_id]
          .some((id) => typeof id === 'string' && ids.has(id))) cursor.delete();
        cursor.continue();
      };
    }
    await transactionDone(transaction);
  }

  async relistRequired(): Promise<boolean> {
    const value = (await this.readMeta('relistRequired'))?.value;
    if (value !== undefined && typeof value !== 'boolean') throw invalidStoredValue('relist flag');
    return value === true;
  }

  async setRelistRequired(required: boolean): Promise<void> {
    const transaction = this.database.transaction(META, 'readwrite');
    transaction.objectStore(META).put({ key: 'relistRequired', value: required });
    await transactionDone(transaction);
  }

  close(): void {
    this.database.close();
  }

  getBinding(): Promise<Binding | null> { return this.bindingRecord('binding'); }
  getPendingBinding(): Promise<Binding | null> { return this.bindingRecord('pendingBinding'); }

  async setBinding(binding: Binding | null): Promise<void> {
    await this.bindingRecord('binding', binding);
  }

  async setPendingBinding(binding: Binding | null): Promise<void> {
    await this.bindingRecord('pendingBinding', binding);
  }

  private async bindingRecord(key: 'binding' | 'pendingBinding', next?: Binding | null): Promise<Binding | null> {
    if (next && !isBinding(next)) throw invalidStoredValue(key);
    const transaction = this.database.transaction(META, 'readwrite');
    const meta = transaction.objectStore(META);
    let value = next;
    if (next === undefined) {
      const stored = await requestResult(meta.get(key));
      if (stored !== undefined) {
        if (!isObject(stored) || stored.key !== key || !isBinding(stored.value)) throw invalidStoredValue(key);
        value = stored.value;
      }
    }
    const binding = value == null ? null : normalizeBinding(value);
    if (next === null) meta.delete(key);
    else if (binding !== null && (next !== undefined || binding !== value)) {
      // Keep the locations durable in this same transaction even when a binding
      // is read before its placement registry has opened.
      const paths = legacyLocalPaths(value);
      if (paths.length) {
        const pending = await requestResult(meta.get(PENDING_LOCAL_PATHS));
        meta.put({ key: PENDING_LOCAL_PATHS, value: [...new Set([...pendingPaths(pending), ...paths])] });
      }
      meta.put({ key, value: binding });
    }
    await transactionDone(transaction);
    return binding;
  }

  /** Reserve before rewriting either binding or letting replay/reset consume a
   * journal. Cross-database writes can fail partway through and must be repeatable. */
  async migrateLocalPaths(reserve: ReserveMigrationPath): Promise<void> {
    const [committed, pending, staged, journals] = await Promise.all([
      this.readMeta('binding'), this.readMeta('pendingBinding'), this.readMeta(PENDING_LOCAL_PATHS), this.bindingJournal(),
    ]);
    if (committed && !isBinding(committed.value)) throw invalidStoredValue('binding');
    if (pending && !isBinding(pending.value)) throw invalidStoredValue('pendingBinding');
    const paths = new Set([...legacyLocalPaths(committed?.value), ...legacyLocalPaths(pending?.value),
      ...pendingPaths(staged)]);
    const copies = journals.filter((entry) =>
      entry.action === 'remote' && 'reserveLocal' in entry && entry.reserveLocal === true);
    for (const entry of copies) {
      if (!entry.conflictPath) throw invalidStoredValue('binding journal');
      // Unlike a folder choice, a journal records an explicit reservation obligation.
      await reserve(entry.conflictPath, true);
      if (entry.stage === 'planned') {
        // The old rename may or may not have reached disk. Protect any remaining
        // source in place instead of attempting a new preservation rename.
        paths.add(entry.path);
      }
    }
    for (const path of paths) await reserve(path);
    if (committed) await this.getBinding();
    if (pending) await this.getPendingBinding();
    if (!paths.size && !copies.length) return;
    const transaction = this.database.transaction([META, BINDING_JOURNAL], 'readwrite');
    const journal = transaction.objectStore(BINDING_JOURNAL);
    for (const entry of copies) {
      // Never resurrect a consumed journal or roll replay back to an older stage.
      const current = await requestResult(journal.get(entry.id));
      if (!isBindingJournalEntry(current) || !('reserveLocal' in current) || current.reserveLocal !== true ||
        current.path !== entry.path || current.conflictPath !== entry.conflictPath) continue;
      if (current.stage === 'planned') journal.delete(current.id);
      else {
        delete current.reserveLocal;
        journal.put(current);
      }
    }
    const meta = transaction.objectStore(META);
    const remaining = pendingPaths(await requestResult(meta.get(PENDING_LOCAL_PATHS))).filter((path) => !paths.has(path));
    if (remaining.length) meta.put({ key: PENDING_LOCAL_PATHS, value: remaining });
    else meta.delete(PENDING_LOCAL_PATHS);
    await transactionDone(transaction);
  }

  async cancelPendingBinding(): Promise<void> {
    await this.clear();
  }

  async nodes(): Promise<LocalNode[]> {
    const transaction = this.database.transaction(NODES, 'readonly');
    const stored = await requestResult(transaction.objectStore(NODES).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalNode)) throw invalidStoredValue('nodes');
    return stored;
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
      if (record.retry_count !== undefined && !isRetryCount(record.retry_count)) {
        throw invalidStoredValue('operation queue');
      }
      if (record.origin_path !== undefined && typeof record.origin_path !== 'string') {
        throw invalidStoredValue('operation queue');
      }
      if (record.binding_conflict !== undefined && !isBindingConflictRetry(record.binding_conflict)) {
        throw invalidStoredValue('operation queue');
      }
      if (record.pending_name_taken !== undefined && !isPendingNameTakenRecovery(record.pending_name_taken)) {
        throw invalidStoredValue('operation queue');
      }
      if (record.pending_collision !== undefined && !isPendingOperationCollision(record.pending_collision)) {
        throw invalidStoredValue('operation queue');
      }
      const queued: QueuedOp = operation.value;
      if (record.admission !== undefined) {
        if (!isAdmission(record.admission)) throw invalidStoredValue('operation queue');
        queued.admission = record.admission;
      }
      if (record.retry_count !== undefined) queued.retryCount = record.retry_count;
      if (record.origin_path !== undefined) queued.originPath = record.origin_path;
      if (record.binding_conflict !== undefined) queued.bindingConflict = record.binding_conflict;
      if (record.pending_name_taken !== undefined) queued.pendingNameTaken = record.pending_name_taken;
      if (record.pending_collision !== undefined) queued.pendingCollision = record.pending_collision;
      operations.push(queued);
    }
    return operations;
  }

  async deferred(): Promise<DeferredRemote[]> {
    const transaction = this.database.transaction(DEFERRED, 'readonly');
    const stored = await requestResult(transaction.objectStore(DEFERRED).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isDeferredRecord)) {
      throw invalidStoredValue('deferred remote events');
    }
    return stored
      .map(({ key, event }) => ({ key, event }))
      .sort((left, right) => left.event.seq - right.event.seq || left.key.localeCompare(right.key));
  }

  async unsyncable(): Promise<UnsyncableRecord[]> {
    const transaction = this.database.transaction(UNSYNCABLE, 'readonly');
    const stored = await requestResult(transaction.objectStore(UNSYNCABLE).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isUnsyncableRecord)) {
      throw invalidStoredValue('unsyncable status');
    }
    return stored;
  }

  async pendingHooks(): Promise<PendingHook[]> {
    const transaction = this.database.transaction(PENDING_HOOKS, 'readonly');
    const stored = await requestResult(transaction.objectStore(PENDING_HOOKS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isPendingHook)) {
      throw invalidStoredValue('pending document hooks');
    }
    return stored.map(({ kind, nodeId, admission }) => ({ kind, nodeId, ...(admission && { admission }) }));
  }

  async bindingJournal(): Promise<BindingJournalEntry[]> {
    const transaction = this.database.transaction(BINDING_JOURNAL, 'readonly');
    const stored = await requestResult(transaction.objectStore(BINDING_JOURNAL).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isBindingJournalEntry)) {
      throw invalidStoredValue('binding journal');
    }
    return stored;
  }

  async fileStates(): Promise<FileState[]> {
    const transaction = this.database.transaction(FILE_STATES, 'readonly');
    const stored = await requestResult(transaction.objectStore(FILE_STATES).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isFileState)) throw invalidStoredValue('file states');
    return stored;
  }

  async putFileState(state: FileState): Promise<void> {
    const transaction = this.database.transaction(FILE_STATES, 'readwrite');
    transaction.objectStore(FILE_STATES).put(state);
    await transactionDone(transaction);
  }

  async deleteFileState(nodeId: string): Promise<void> {
    const transaction = this.database.transaction(FILE_STATES, 'readwrite');
    transaction.objectStore(FILE_STATES).delete(nodeId);
    await transactionDone(transaction);
  }

  async contentThumbnail(nodeId: string, sha256: string): Promise<ContentThumbnailRecord | null> {
    const transaction = this.database.transaction(CONTENT_THUMBNAILS, 'readonly');
    const stored = await requestResult(
      transaction.objectStore(CONTENT_THUMBNAILS).get(contentThumbnailKey(nodeId, sha256)),
    );
    await transactionDone(transaction);
    if (stored === undefined) return null;
    if (!isContentThumbnailRecord(stored)) throw invalidStoredValue('content thumbnail');
    return stored;
  }

  async putContentThumbnail(record: ContentThumbnailRecord): Promise<void> {
    const transaction = this.database.transaction(CONTENT_THUMBNAILS, 'readwrite');
    transaction.objectStore(CONTENT_THUMBNAILS).put(record);
    await transactionDone(transaction);
  }

  async transfers(): Promise<Transfer[]> {
    const transaction = this.database.transaction(TRANSFERS, 'readonly');
    const stored = await requestResult(transaction.objectStore(TRANSFERS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isTransfer)) throw invalidStoredValue('file transfers');
    return stored;
  }

  async putTransfer(transfer: Transfer): Promise<void> {
    const transaction = this.database.transaction(TRANSFERS, 'readwrite');
    transaction.objectStore(TRANSFERS).put(this.stamp(transfer));
    await transactionDone(transaction);
  }

  async deleteTransfer(nodeId: string): Promise<void> {
    const transaction = this.database.transaction(TRANSFERS, 'readwrite');
    transaction.objectStore(TRANSFERS).delete(nodeId);
    await transactionDone(transaction);
  }

  async filesReconciledAt(): Promise<number | null> {
    const record = await this.readMeta('filesReconciledAt');
    if (record === undefined) return null;
    if (!isTimestamp(record.value)) throw invalidStoredValue('file reconciliation time');
    return record.value;
  }

  async setFilesReconciledAt(at: number): Promise<void> {
    if (!isTimestamp(at)) {
      throw new LocalStoreError('invalid_argument', 'File reconciliation time must be a non-negative number');
    }
    const transaction = this.database.transaction(META, 'readwrite');
    transaction.objectStore(META).put({ key: 'filesReconciledAt', value: at } satisfies MetaRecord);
    await transactionDone(transaction);
  }

  async cursor(): Promise<number> {
    const record = await this.readMeta('cursor');
    if (record === undefined) return 0;
    if (!isCursor(record.value)) throw invalidStoredValue('cursor');
    return record.value;
  }

  async mutate(mutation: TreeMutation): Promise<void> {
    if (mutation.cursor !== undefined && !isCursor(mutation.cursor)) {
      throw new LocalStoreError('invalid_argument', 'Local sync cursor must be a non-negative safe integer');
    }
    const appends = (mutation.appendUpdates ?? []).map(({ nodeId, update, uploadId }) =>
      this.prepareAppend(nodeId, update, uploadId));
    await this.write(
      [META, NODES, QUEUE, DEFERRED, UNSYNCABLE, PENDING_HOOKS, BINDING_JOURNAL, UPDATES],
      (transaction) => this.queueMutation(transaction, mutation, appends),
    );
  }

  private queueMutation(transaction: IDBTransaction, mutation: TreeMutation, appends: PreparedAppend[]): void {
    const nodes = transaction.objectStore(NODES);
    const queue = transaction.objectStore(QUEUE);
    const deferred = transaction.objectStore(DEFERRED);
    const unsyncable = transaction.objectStore(UNSYNCABLE);
    const pendingHooks = transaction.objectStore(PENDING_HOOKS);
    const bindingJournal = transaction.objectStore(BINDING_JOURNAL);

    for (const node of mutation.putNodes ?? []) nodes.put(node);
    for (const append of appends) queueAppend(transaction, append);
    // Persist the same evidence on the queue, the local hook and the node that
    // outlives both. A remote-only tree write must not acquire a local stamp.
    const operations = mutation.enqueueOps?.map((op) => this.stamp(op)) ?? [];
    const admitted = new Map(operations.map((op) => [op.node_id, op.admission]));
    const edit = mutation.admitNode && this.stamp(mutation.admitNode);
    if (edit) admitted.set(edit.nodeId, edit.admission);
    for (const hook of mutation.putPendingHooks ?? []) {
      const stamped = this.stamp(hook, admitted.get(hook.nodeId));
      pendingHooks.add(stamped);
      if (hook.kind === 'fileCreatedLocally' || hook.kind === 'noteCreatedLocally' || hook.kind === 'upload') {
        admitted.set(hook.nodeId, stamped.admission);
      }
    }
    if (edit?.admission && !mutation.putTreeNodes?.some((node) => node.id === edit.nodeId)) {
      const { admission } = edit;
      const request = nodes.get(edit.nodeId);
      request.onsuccess = () => {
        const current: unknown = request.result;
        if (isLocalNode(current)) {
          delete current.recoverySha256;
          nodes.put({ ...current, admission });
        }
      };
    }
    for (const node of mutation.putTreeNodes ?? []) {
      const currentRequest = nodes.get(node.id);
      currentRequest.onsuccess = () => {
        const current: unknown = currentRequest.result;
        const next = treeOwnedNode(node);
        const previous = isLocalNode(current) ? current : undefined;
        const stamp = admitted.get(node.id) ?? previous?.admission;
        if (stamp) next.admission = stamp;
        if (isObject(current) && current.diskBaseline instanceof Uint8Array) {
          next.diskBaseline = current.diskBaseline;
        }
        if (isObject(current) && current.noteUploadsTracked === true) next.noteUploadsTracked = true;
        if (isObject(current) && current.handoverBaseline instanceof Uint8Array) {
          next.handoverBaseline = current.handoverBaseline;
        }
        if (isObject(current) && Array.isArray(current.fileBehind)) {
          next.fileBehind = current.fileBehind as string[];
        }
        nodes.put(withNewestFileContent(next, previous));
      };
    }
    for (const { nodeId, file, ...receipt } of mutation.putNoteReceipts ?? []) {
      const currentRequest = nodes.get(nodeId);
      currentRequest.onsuccess = () => {
        const current: unknown = currentRequest.result;
        if (!isLocalNode(current) || current.kind !== 'note') return;
        const next = { ...current, ...receipt, handoverBaseline: undefined };
        if (file && file.path === current.path && file.revision === current.revision) {
          next.mtime = file.mtime;
          next.size = file.size;
        }
        nodes.put(next);
      };
    }
    for (const { nodeId, expected } of mutation.clearFileBehind ?? []) {
      const currentRequest = nodes.get(nodeId);
      currentRequest.onsuccess = () => {
        const current: unknown = currentRequest.result;
        if (!isLocalNode(current) || current.fileBehind === undefined) return;
        if (current.fileBehind.join(',') !== expected.join(',')) return;
        const next = { ...current };
        delete next.fileBehind;
        nodes.put(next);
      };
    }
    for (const id of mutation.deleteNodeIds ?? []) nodes.delete(id);
    for (const opId of mutation.dequeueOpIds ?? []) deleteQueued(queue, opId);
    for (const operation of operations) {
      const { admission, retryCount, originPath, bindingConflict, pendingNameTaken, pendingCollision, ...op } = operation;
      const record: QueueRecord = { op_id: op.op_id, op };
      if (admission) record.admission = admission;
      if (retryCount !== undefined) record.retry_count = retryCount;
      if (originPath !== undefined) record.origin_path = originPath;
      if (bindingConflict !== undefined) record.binding_conflict = bindingConflict;
      if (pendingNameTaken !== undefined) record.pending_name_taken = pendingNameTaken;
      if (pendingCollision !== undefined) record.pending_collision = pendingCollision;
      queue.add(record);
    }
    for (const record of mutation.putDeferred ?? []) deferred.put(record);
    for (const key of mutation.deleteDeferredKeys ?? []) deferred.delete(key);
    for (const record of mutation.putUnsyncable ?? []) {
      unsyncable.put(record.reason === 'preserved-local' ? record : this.stamp(record));
    }
    for (const path of mutation.deleteUnsyncablePaths ?? []) unsyncable.delete(path);
    for (const hook of mutation.deletePendingHooks ?? []) deletePendingHook(pendingHooks, hook);
    for (const entry of mutation.putBindingJournal ?? []) bindingJournal.put(this.stamp(entry));
    for (const id of mutation.deleteBindingJournalIds ?? []) bindingJournal.delete(id);
    if (mutation.cursor !== undefined) {
      transaction.objectStore(META).put({
        key: 'cursor',
        value: mutation.cursor,
      } satisfies MetaRecord);
    }
  }

  private prepareAppend(nodeId: string, update: Uint8Array, uploadId?: string): PreparedAppend {
    let upload: MetaRecord | undefined;
    if (uploadId !== undefined) upload = this.stamp(noteUploadRecord(nodeId, uploadId));
    else if (!isId(nodeId)) throw new LocalStoreError('invalid_argument', 'Invalid note id');
    const record: UpdateRecord = { node_id: nodeId, update: update.slice() };
    if (upload?.admission) record.admission = upload.admission;
    return { record, upload };
  }

  async appendUpdate(nodeId: string, update: Uint8Array, uploadId?: string): Promise<void> {
    const append = this.prepareAppend(nodeId, update, uploadId);
    const stores = append.upload === undefined ? [UPDATES] : [UPDATES, META];
    await this.write(stores, (transaction) => queueAppend(transaction, append));
  }

  private async write(stores: string[], schedule: (transaction: IDBTransaction) => void): Promise<void> {
    const transaction = this.database.transaction(stores, 'readwrite');
    try {
      schedule(transaction);
    } catch (error) {
      // A synchronous exception leaves previously queued requests eligible to commit.
      transaction.abort();
      throw error;
    }
    await transactionDone(transaction);
  }

  async noteUploads(): Promise<NoteUpload[]> {
    const transaction = this.database.transaction(META, 'readonly');
    const stored = await requestResult(transaction.objectStore(META).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored)) throw invalidStoredValue('metadata');
    const uploads: NoteUpload[] = [];
    for (const row of stored) {
      if (!isObject(row) || typeof row.key !== 'string') throw invalidStoredValue('metadata');
      if (!row.key.startsWith(NOTE_UPLOAD_PREFIX)) continue;
      const nodeId = row.key.slice(NOTE_UPLOAD_PREFIX.length);
      if (!isId(nodeId) || !isId(row.value) || row.admission !== undefined && !isAdmission(row.admission)) {
        throw invalidStoredValue('note uploads');
      }
      uploads.push({ nodeId, uploadId: row.value, ...(row.admission && { admission: row.admission }) });
    }
    return uploads;
  }

  async acknowledgeNote(nodeId: string, uploadId: string): Promise<boolean> {
    const { key } = noteUploadRecord(nodeId, uploadId);
    const transaction = this.database.transaction(META, 'readwrite');
    const meta = transaction.objectStore(META);
    const stored = await requestResult(meta.get(key));
    if (stored !== undefined && (!isObject(stored) || stored.key !== key || !isId(stored.value))) {
      throw invalidStoredValue('note uploads');
    }
    const matched = stored?.value === uploadId;
    if (matched) meta.delete(key);
    await transactionDone(transaction);
    return matched;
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
    const transaction = this.database.transaction([UPDATES, META], 'readwrite');
    replaceUpdates(transaction.objectStore(UPDATES), nodeId, null);
    transaction.objectStore(META).delete(NOTE_UPLOAD_PREFIX + nodeId);
    await transactionDone(transaction);
  }

  /** A new downgrade refuses all outstanding work. Retrying an upgrade must also
   * protect writes admitted after its viewer drain, even across another role change. */
  async resetRefusedWork(binding: Binding): Promise<ReadonlySet<string>> {
    if (!binding.accessReset && binding.role !== 'viewer') throw invalidStoredValue('access reset');
    const [nodes, local, uploads, queue, hooks, transfers, journals] = await Promise.all([
      this.nodes(), this.unsyncable(), this.noteUploads(), this.queued(), this.pendingHooks(),
      this.transfers(), this.bindingJournal(),
    ]);
    const writable = ({ admission }: { admission?: Admission }) => binding.accessReset === true && binding.role !== 'viewer'
      && binding.upgradeEpoch !== undefined && admission !== undefined && admission.role !== 'viewer'
      && admission.epoch >= binding.upgradeEpoch && admission.epoch <= (binding.roleEpoch ?? 0);
    const retained = new Set(nodes.filter(writable).map(({ id }) => id));
    const enqueueOps = queue.filter(writable);
    const putPendingHooks = hooks.filter(writable);
    const putBindingJournal = journals.filter(writable);
    const keepTransfers = transfers.filter(writable);
    // A size refusal has no shared identity. Only the matching disk version
    // can survive a retry of the same upgrade.
    const keepLocal = local.filter((row) => row.reason === 'preserved-local' ||
      writable(row) && (row.reason !== 'too-large' || row.disk));
    const pending = new Map([
      ...keepLocal.filter((row) => row.reason !== 'preserved-local' && row.reason !== 'too-large'),
      ...putPendingHooks, ...keepTransfers, ...uploads.filter(writable),
    ].map((row) => [row.nodeId, row.admission]));
    for (const id of pending.keys()) retained.add(id);
    for (const op of enqueueOps) retained.add(op.node_id);
    for (const row of putBindingJournal) {
      // A remote conflict's admission belongs to the copy. The server entry
      // must still be restored before the writable hand-over.
      if (row.nodeId && row.action !== 'remote') retained.add(row.nodeId);
      if (row.conflictNodeId) retained.add(row.conflictNodeId);
    }
    // Retain the shared baseline for each surviving edit. A single note can
    // have multiple local appends, so check each stamped update independently.
    const keepState = (row: UpdateRecord | FileState) => {
      if ('nodeId' in row) return retained.has(row.nodeId);
      return retained.has(row.node_id) && (!row.admission || writable(row));
    };
    const transaction = this.clearWork(retained.size ? keepState : undefined);
    const meta = transaction.objectStore(META);
    this.queueMutation(transaction, { enqueueOps, putPendingHooks, putBindingJournal }, []);
    for (const transfer of keepTransfers) transaction.objectStore(TRANSFERS).put(transfer);
    for (const upload of uploads) if (!writable(upload)) meta.delete(NOTE_UPLOAD_PREFIX + upload.nodeId);
    for (const node of nodes) {
      if (retained.has(node.id)) {
        // The pending work may be the only evidence a collision can carry to the new path.
        const admission = pending.get(node.id);
        if (admission && !writable(node)) transaction.objectStore(NODES).put({ ...node, admission });
        continue;
      }
      delete node.admission;
      delete node.recoverySha256;
      delete node.diskBaseline;
      delete node.handoverBaseline;
      delete node.fileBehind;
      delete node.noteUploadsTracked;
      transaction.objectStore(NODES).put(node);
    }
    for (const row of keepLocal) transaction.objectStore(UNSYNCABLE).put(row);
    meta.put({ key: 'relistRequired', value: true });
    await transactionDone(transaction);
    return retained;
  }

  private clearWork(keepState?: (row: UpdateRecord | FileState) => boolean): IDBTransaction {
    const work = [QUEUE, DEFERRED, UNSYNCABLE, PENDING_HOOKS, BINDING_JOURNAL, UPDATES,
      FILE_STATES, CONTENT_THUMBNAILS, TRANSFERS];
    if (this.database.objectStoreNames.contains(THUMBNAILS)) work.push(THUMBNAILS);
    const transaction = this.database.transaction([META, NODES, ...work], 'readwrite');
    for (const name of work) {
      const store = transaction.objectStore(name);
      if (keepState && (name === UPDATES || name === FILE_STATES)) {
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          if (!keepState(cursor.value as UpdateRecord | FileState)) cursor.delete();
          cursor.continue();
        };
      } else store.clear();
    }
    return transaction;
  }

  async clear(): Promise<void> {
    const transaction = this.clearWork();
    transaction.objectStore(META).clear();
    transaction.objectStore(NODES).clear();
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
    request.onupgradeneeded = (event) => {
      const database = request.result;
      if (!database.objectStoreNames.contains(META)) database.createObjectStore(META, { keyPath: 'key' });
      if (!database.objectStoreNames.contains(NODES)) database.createObjectStore(NODES, { keyPath: 'id' });
      if (!database.objectStoreNames.contains(QUEUE)) {
        const queue = database.createObjectStore(QUEUE, { keyPath: 'sequence', autoIncrement: true });
        queue.createIndex(OP_ID, OP_ID, { unique: true });
      }
      if (!database.objectStoreNames.contains(DEFERRED)) {
        database.createObjectStore(DEFERRED, { keyPath: 'key' });
      }
      if (!database.objectStoreNames.contains(UNSYNCABLE)) {
        database.createObjectStore(UNSYNCABLE, { keyPath: 'path' });
      }
      if (!database.objectStoreNames.contains(PENDING_HOOKS)) {
        const hooks = database.createObjectStore(PENDING_HOOKS, { keyPath: 'sequence', autoIncrement: true });
        hooks.createIndex(HOOK_ID, ['kind', 'nodeId']);
      }
      if (!database.objectStoreNames.contains(BINDING_JOURNAL)) {
        database.createObjectStore(BINDING_JOURNAL, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(UPDATES)) {
        const updates = database.createObjectStore(UPDATES, { keyPath: 'sequence', autoIncrement: true });
        updates.createIndex(NODE_ID, NODE_ID);
      }
      if (!database.objectStoreNames.contains(FILE_STATES)) {
        database.createObjectStore(FILE_STATES, { keyPath: 'nodeId' });
      }
      if (event.oldVersion < 8 && database.objectStoreNames.contains(THUMBNAILS)) {
        database.deleteObjectStore(THUMBNAILS);
      }
      if (!database.objectStoreNames.contains(CONTENT_THUMBNAILS)) {
        database.createObjectStore(CONTENT_THUMBNAILS, { keyPath: 'key' });
      }
      if (!database.objectStoreNames.contains(TRANSFERS)) {
        database.createObjectStore(TRANSFERS, { keyPath: 'nodeId' });
      }
      if (event.oldVersion < 5 && database.objectStoreNames.contains(BINDING_JOURNAL)) {
        discardLegacyBindingJournals(request.transaction!.objectStore(BINDING_JOURNAL));
      }
      if (event.oldVersion < 7 && database.objectStoreNames.contains(FILE_STATES)) {
        migrateLegacyFileStates(request.transaction!.objectStore(FILE_STATES));
      }
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open local sync storage'));
    request.onblocked = () => reject(new Error('Local sync storage upgrade was blocked'));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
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

function deleteQueued(store: IDBObjectStore, opId: string): void {
  const keyRequest = store.index(OP_ID).getKey(opId);
  keyRequest.onsuccess = () => {
    if (keyRequest.result !== undefined) store.delete(keyRequest.result);
  };
}

function deletePendingHook(store: IDBObjectStore, hook: PendingHook): void {
  const keyRequest = store.index(HOOK_ID).getKey([hook.kind, hook.nodeId]);
  keyRequest.onsuccess = () => {
    if (keyRequest.result !== undefined) store.delete(keyRequest.result);
  };
}

function discardLegacyBindingJournals(store: IDBObjectStore): void {
  const request = store.openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) return;
    const value: unknown = cursor.value;
    if (!isObject(value) || typeof value.vaultId !== 'string') cursor.delete();
    cursor.continue();
  };
}

function migrateLegacyFileStates(store: IDBObjectStore): void {
  const request = store.openCursor();
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) return;
    const value: unknown = cursor.value;
    if (isObject(value) && value.status === 'not-downloaded') {
      cursor.update({ ...value, status: 'placeholder-pending' });
    }
    cursor.continue();
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function noteUploadRecord(nodeId: string, uploadId: string, admission?: Admission): MetaRecord {
  if (!isId(nodeId) || !isId(uploadId)) {
    throw new LocalStoreError('invalid_argument', 'Invalid note or upload id');
  }
  return { key: NOTE_UPLOAD_PREFIX + nodeId, value: uploadId, ...(admission && { admission }) };
}

function queueAppend(transaction: IDBTransaction, { record, upload }: PreparedAppend): void {
  transaction.objectStore(UPDATES).add(record);
  if (upload !== undefined) transaction.objectStore(META).put(upload);
}

function treeOwnedNode(node: LocalNode): LocalNode {
  const next = { ...node };
  delete next.diskBaseline;
  delete next.noteUploadsTracked;
  delete next.handoverBaseline;
  delete next.fileBehind;
  return next;
}

function isAdmission(value: unknown): value is Admission {
  return isObject(value) && isCursor(value.epoch) &&
    (value.role === 'owner' || value.role === 'manager' || value.role === 'editor' || value.role === 'viewer');
}

function pendingPaths(record: unknown): string[] {
  if (record === undefined) return [];
  if (!isObject(record) || !Array.isArray(record.value) || !record.value.every((path) => typeof path === 'string')) {
    throw invalidStoredValue('local paths');
  }
  return record.value;
}

/** The old binding kept folder paths relative to its root and file-root paths at vault top. */
export function legacyLocalPaths(value: unknown): string[] {
  if (!isObject(value)) return [];
  const move = value.rescueFolderMove;
  const renamed = value.rescueRenames;
  const paths = [value.rescueFolder, ...(isObject(move) ? [move.from, move.to] : [])];
  if (Array.isArray(renamed)) for (const entry of renamed) if (isObject(entry)) paths.push(entry.path);
  return paths.filter((path): path is string => typeof path === 'string' && path !== '');
}

export function withoutLegacyFields<T extends object>(record: T): T {
  const obsolete = Object.keys(record).filter((key) => key.startsWith('rescue') || key === 'upgradeReset');
  if (!obsolete.length) return record;
  const clean = { ...record };
  for (const key of obsolete) Reflect.deleteProperty(clean, key);
  return clean;
}

function normalizeBinding(value: Binding): Binding {
  const binding = withoutLegacyFields(value);
  if ('upgradeReset' in value && value.upgradeReset === true) {
    // An upgrade alone has no downgrade notice. Keep an earlier downgrade's
    // outstanding count and claim when both transitions were interrupted.
    if (!binding.accessReset) binding.accessNoticeClaimed = true;
    binding.accessReset = true;
    if (binding.upgradeEpoch === undefined) {
      binding.roleEpoch = (binding.roleEpoch ?? 0) + 1;
      binding.upgradeEpoch = binding.roleEpoch;
    }
  }
  return binding;
}

export function isFolderCtimes(value: unknown): value is Record<string, number> {
  return isObject(value) && !Array.isArray(value) && Object.entries(value).every(([id, time]) =>
    isId(id) && typeof time === 'number' && Number.isFinite(time) && time > 0);
}

function isBinding(value: unknown): value is Binding {
  return isObject(value) &&
    typeof value.serviceUrl === 'string' &&
    typeof value.vaultId === 'string' &&
    typeof value.vaultName === 'string' &&
    typeof value.userId === 'string' &&
    typeof value.boundAt === 'number' && Number.isFinite(value.boundAt) &&
    (value.roleEpoch === undefined || isCursor(value.roleEpoch)) &&
    (value.upgradeEpoch === undefined || isCursor(value.upgradeEpoch) && isCursor(value.roleEpoch)
      && value.upgradeEpoch > 0 && value.upgradeEpoch <= value.roleEpoch) &&
    (value.role === undefined || value.role === 'owner' || value.role === 'manager' ||
      value.role === 'editor' || value.role === 'viewer') &&
    (value.ownerName === undefined || typeof value.ownerName === 'string') &&
    (value.accessDiscardCount === undefined || typeof value.accessDiscardCount === 'number'
      && Number.isSafeInteger(value.accessDiscardCount) && value.accessDiscardCount >= 0) &&
    (value.accessReset === undefined || typeof value.accessReset === 'boolean') &&
    (value.upgradeReset === undefined || typeof value.upgradeReset === 'boolean') &&
    (value.accessLost === undefined || value.accessLost === 'removed' || value.accessLost === 'left') &&
    (value.lossFolderCtimes === undefined || isFolderCtimes(value.lossFolderCtimes)) &&
    (value.accessLossNotified === undefined || typeof value.accessLossNotified === 'boolean') &&
    (value.accessNoticeClaimed === undefined || typeof value.accessNoticeClaimed === 'boolean');
}

function isLocalNode(value: unknown): value is LocalNode {
  return isObject(value) &&
    (value.removalAttempted === undefined || value.removalAttempted === true) &&
    (value.removalProtected === undefined || value.removalProtected === true) &&
    (value.recoverySha256 === undefined || typeof value.recoverySha256 === 'string' && /^[a-f0-9]{64}$/.test(value.recoverySha256)) &&
    (value.admission === undefined || isAdmission(value.admission)) &&
    (value.mountSourcePath === undefined || typeof value.mountSourcePath === 'string') &&
    (value.mountRetainedNodeIds === undefined || Array.isArray(value.mountRetainedNodeIds) &&
      value.mountRetainedNodeIds.every((id) => typeof id === 'string' && ID_PATTERN.test(id))) &&
    (value.mount === undefined || value.mount === null || isObject(value.mount) &&
      typeof value.mount.rootId === 'string' && ID_PATTERN.test(value.mount.rootId) &&
      (value.mount.kind === 'folder' || value.mount.kind === 'file')) &&
    typeof value.id === 'string' &&
    (value.parentId === null || typeof value.parentId === 'string') &&
    typeof value.name === 'string' &&
    (value.kind === 'folder' || value.kind === 'note' || value.kind === 'file') &&
    typeof value.revision === 'number' && Number.isInteger(value.revision) && value.revision >= 1 &&
    typeof value.path === 'string' &&
    (value.syncedSha256 === null || typeof value.syncedSha256 === 'string') &&
    (value.contentVersionId === undefined || value.contentVersionId === null ||
      typeof value.contentVersionId === 'string') &&
    (value.contentSize === undefined || isNonNegativeNumber(value.contentSize)) &&
    (value.contentSeq === undefined || isContentSeq(value.contentSeq)) &&
    (value.contentThumbnail === undefined || typeof value.contentThumbnail === 'boolean') &&
    (value.incoming === undefined || value.incoming === null || isLocalIncoming(value.incoming)) &&
    typeof value.mtime === 'number' && Number.isFinite(value.mtime) &&
    typeof value.size === 'number' && Number.isFinite(value.size) && value.size >= 0 &&
    (value.diskBaseline === undefined || value.diskBaseline instanceof Uint8Array) &&
    (value.noteUploadsTracked === undefined || value.noteUploadsTracked === true) &&
    (value.handoverBaseline === undefined || value.handoverBaseline instanceof Uint8Array) &&
    (value.fileBehind === undefined
      || Array.isArray(value.fileBehind) && value.fileBehind.every((hash) => typeof hash === 'string'));
}

function isLocalIncoming(value: unknown): value is LocalIncoming {
  return isObject(value) &&
    typeof value.sha256 === 'string' &&
    isNonNegativeNumber(value.size) &&
    isNonNegativeNumber(value.received) &&
    (value.deviceName === null || typeof value.deviceName === 'string') &&
    typeof value.thumbnail === 'boolean';
}

function isUpdateRecord(value: unknown): value is UpdateRecord {
  return isObject(value) && typeof value.node_id === 'string' && value.update instanceof Uint8Array
    && (value.admission === undefined || isAdmission(value.admission));
}

function isDeferredRecord(value: unknown): value is DeferredRecord {
  if (!isObject(value) || typeof value.key !== 'string') return false;
  const event = parseFeedEvent(isObject(value.event)
    ? { ...value.event, node: storedNodeWire(value.event.node) } : value.event);
  return event.ok;
}

/** Journals contain normalized client nodes; parsers validate the wire shape. */
function storedNodeWire(value: unknown): unknown {
  if (!isObject(value) || !isObject(value.mount)) return value;
  return { ...value, mount: { root_id: value.mount.rootId, kind: value.mount.kind } };
}

function isUnsyncableRecord(value: unknown): value is UnsyncableRecord {
  return isObject(value) &&
    (value.admission === undefined || isAdmission(value.admission)) &&
    (value.disk === undefined || isObject(value.disk) && isNonNegativeNumber(value.disk.size) &&
      typeof value.disk.mtime === 'number' && Number.isFinite(value.disk.mtime) &&
      (value.disk.sha256 === undefined || typeof value.disk.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.disk.sha256))) &&
    typeof value.path === 'string' &&
    typeof value.reason === 'string' &&
    typeof value.nodeId === 'string' &&
    (value.kind === 'folder' || value.kind === 'note' || value.kind === 'file');
}

function isPendingHook(value: unknown): value is PendingHookRecord {
  return isObject(value) &&
    (value.admission === undefined || isAdmission(value.admission)) &&
    (value.kind === 'noteCreatedLocally' ||
      value.kind === 'noteChangedRemotely' ||
      value.kind === 'noteRemoved' ||
      value.kind === 'upload' ||
      value.kind === 'fileCreatedLocally' ||
      value.kind === 'fileContentChanged' ||
      value.kind === 'fileRemoved') &&
    typeof value.nodeId === 'string';
}

function isFileState(value: unknown): value is FileState {
  return isObject(value) &&
    (value.incoming === undefined || value.incoming === true) &&
    (value.seq === undefined || isContentSeq(value.seq)) &&
    typeof value.nodeId === 'string' &&
    (value.versionId === null || typeof value.versionId === 'string') &&
    (value.sha256 === null || typeof value.sha256 === 'string') &&
    isNonNegativeNumber(value.size) &&
    typeof value.mtime === 'number' && Number.isFinite(value.mtime) &&
    (value.status === 'synced' || value.status === 'placeholder-pending' ||
      value.status === 'placeholder' || value.status === 'too-large') &&
    typeof value.pinned === 'boolean';
}

function isContentThumbnailRecord(value: unknown): value is ContentThumbnailRecord {
  return isObject(value) &&
    typeof value.key === 'string' &&
    typeof value.nodeId === 'string' &&
    typeof value.sha256 === 'string' &&
    value.key === contentThumbnailKey(value.nodeId, value.sha256) &&
    (value.data === null || value.data instanceof Uint8Array) &&
    (value.type === null || typeof value.type === 'string') &&
    isTimestamp(value.fetchedAt);
}

function contentThumbnailKey(nodeId: string, sha256: string): string {
  return `${nodeId}:${sha256}`;
}

function isTransfer(value: unknown): value is Transfer {
  return isObject(value) &&
    (value.admission === undefined || isAdmission(value.admission)) &&
    (value.quotaBlocked === undefined || value.quotaBlocked === true) &&
    (value.intentId === undefined || typeof value.intentId === 'string' && /^[0-9a-f]{32}$/.test(value.intentId)) &&
    (value.acknowledgedSeq === undefined || isContentSeq(value.acknowledgedSeq)) &&
    typeof value.nodeId === 'string' &&
    (value.uploadId === null || typeof value.uploadId === 'string') &&
    typeof value.sha256 === 'string' &&
    isNonNegativeNumber(value.size) &&
    (value.baseVersionId === null || typeof value.baseVersionId === 'string') &&
    isTimestamp(value.queuedAt);
}

function isContentSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Tree mutations and HTTP acknowledgements can overlap; content only moves forward. */
export function withNewestFileContent(next: LocalNode, current: LocalNode | undefined): LocalNode {
  if (next.kind !== 'file' || current?.kind !== 'file' || (current.contentSeq ?? 0) <= (next.contentSeq ?? 0)) return next;
  const result = { ...next, syncedSha256: current.syncedSha256, contentVersionId: current.contentVersionId,
    contentSize: current.contentSize, contentSeq: current.contentSeq };
  if (current.contentThumbnail === undefined) delete result.contentThumbnail;
  else result.contentThumbnail = current.contentThumbnail;
  return result;
}

function isBindingConflictRetry(value: unknown): value is BindingConflictRetry {
  return isObject(value) &&
    typeof value.sourcePath === 'string' &&
    typeof value.deviceLabel === 'string' &&
    Array.isArray(value.reservedPaths) && value.reservedPaths.every((path) => typeof path === 'string') &&
    typeof value.ordinal === 'number' && Number.isSafeInteger(value.ordinal) && value.ordinal >= 1;
}

function isPendingNameTakenRecovery(value: unknown): value is PendingNameTakenRecovery {
  if (!isObject(value)) return false;
  const serverNode = parseNodeView(storedNodeWire(value.serverNode));
  return typeof value.fromPath === 'string' && serverNode.ok &&
    (value.stage === 'rename-planned' || value.stage === 'local-renamed');
}

function isPendingOperationCollision(value: unknown): value is PendingOperationCollision {
  return isObject(value) &&
    typeof value.fromPath === 'string' &&
    (value.stage === 'rename-planned' || value.stage === 'local-renamed') &&
    (value.followupParentId === undefined || value.followupParentId === null ||
      typeof value.followupParentId === 'string');
}

function isBindingJournalEntry(value: unknown): value is BindingJournalEntry {
  if (!isObject(value)) return false;
  const node = value.node === undefined ? null : parseNodeView(storedNodeWire(value.node));
  return typeof value.id === 'string' &&
    (value.admission === undefined || isAdmission(value.admission)) &&
    typeof value.vaultId === 'string' &&
    (value.action === 'folder' || value.action === 'server' ||
      value.action === 'local' || value.action === 'differ' || value.action === 'remote') &&
    (value.stage === 'planned' || value.stage === 'local-renamed' || value.stage === 'local-linked' ||
      value.stage === 'conflict-linked' || value.stage === 'server-linked' || value.stage === 'done') &&
    typeof value.path === 'string' &&
    (value.serverPath === undefined || typeof value.serverPath === 'string') &&
    (value.nodeId === undefined || typeof value.nodeId === 'string') &&
    (value.kind === 'folder' || value.kind === 'note' || value.kind === 'file') &&
    (value.sha256 === undefined || typeof value.sha256 === 'string') &&
    (node === null || node.ok) &&
    (value.conflictPath === undefined || typeof value.conflictPath === 'string') &&
    (value.conflictNodeId === undefined || typeof value.conflictNodeId === 'string') &&
    (value.deviceLabel === undefined || typeof value.deviceLabel === 'string') &&
    (value.reservedPaths === undefined ||
      Array.isArray(value.reservedPaths) && value.reservedPaths.every((path) => typeof path === 'string')) &&
    (value.ordinal === undefined ||
      typeof value.ordinal === 'number' && Number.isSafeInteger(value.ordinal) && value.ordinal >= 1) &&
    (value.deferredKey === undefined || typeof value.deferredKey === 'string') &&
    (value.pendingFileRename === undefined || typeof value.pendingFileRename === 'boolean') &&
    (value.localOnly === undefined || typeof value.localOnly === 'boolean') &&
    (value.reserveLocal === undefined || typeof value.reserveLocal === 'boolean');
}

function isRetryCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function invalidStoredValue(name: string): LocalStoreError {
  return new LocalStoreError('corrupt', `Local sync storage contains invalid ${name}`);
}
