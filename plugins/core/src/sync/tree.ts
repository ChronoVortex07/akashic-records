import type { CheckAccess } from './access';
import { exactKind } from './accessCleanup';
import { ByteBudget, INTERLEAVED_READ_LIMIT } from './byteBudget';
import type { RootKind } from './rootsContract';
import { SyncApiError, type ShareGuard } from './api';
import { nameKey, newId } from '@akashic-records/sync-shared';

import { RemovalIdentityChanged, type LocalChange, type RemovalGuard, type VaultAdapter } from './adapter';
import type {
  ApplyOpsResponse,
  FeedEvent,
  FileContent,
  IncomingContent,
  NodeKind,
  NodeView,
  OpResult,
  TreeOp,
  TreeSnapshot,
} from './contract';
import type { FileHooks, PreparedFileRemoval, RemovalIdentity } from './files';
import { withNewestFileContent } from './store';
import { sha256Bytes } from './hash';
import { childPath, classify, conflictCopyPath, pathKey, PathIndex } from './paths';
import type { RoleGate } from './roleGate';
import type {
  Admission,
  BindingConflictRetry,
  BindingJournalEntry,
  DeferredRemote,
  LocalIncoming,
  LocalNode,
  LocalStore,
  PendingNameTakenRecovery,
  PendingOperationCollision,
  PendingHook,
  QueuedOp,
  TreeMutation,
  UnsyncableRecord,
} from './store';

const MAX_BATCH = 100;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/** Implementations must be idempotent because durable hook replay provides at-least-once delivery. */
export interface DocHooks {
  noteCreatedLocally(nodeId: string): Promise<void>;
  noteChangedRemotely(nodeIds: string[]): Promise<void>;
  beforeRemoteRemoval?(nodeId: string, mode: 'permanent' | 'trash'): Promise<void>;
  noteRemoved(nodeId: string): Promise<void>;
  upload(nodeId: string): Promise<void>;
}

/** Interim callers can opt out explicitly until they construct FileManager. */
export const NOOP_FILE_HOOKS: FileHooks = {
  fileCreatedLocally: () => Promise.resolve(),
  fileContentChanged: () => Promise.resolve(),
  fileRemoved: () => Promise.resolve(),
  beforeRemoteRemoval: () => Promise.resolve(),
};

export interface TreeApi {
  getTree(vaultId: string): Promise<TreeSnapshot>;
  applyOps(vaultId: string, ops: TreeOp[], guard?: ShareGuard): Promise<ApplyOpsResponse>;
}

export interface TreeSyncHost {
  diskAdoption?(): Promise<(path: string, kind: 'note' | 'file') => boolean>;
  pendingLocalChanges?(): Promise<LocalChange[]>;
  discardLocalChanges?(): Promise<void>;
  onMounted(mountNodeId: string, rootId: string, kind: RootKind): Promise<void>;
  mountPathChanged?(rootId: string): Promise<void>;
  prepareNestedDeleteUndo?(path: string): Promise<void>;
  restoreMountedDelete?(rootIds: readonly string[]): Promise<void>;
}

/** A server decision in this sync session, independent of durable path warnings. */
export interface TreeRefusal {
  nodeId: string;
  path: string;
  kind: NodeKind;
  error?: string;
}

interface TreeSyncDeps {
  byteBudget?: ByteBudget;
  host?: TreeSyncHost;
  onQueueChange?: (refusedId?: string) => void;
  topDeleted?: () => boolean;
  checkAccess?: CheckAccess;
  accessReady?: () => boolean;
  roleGate?: RoleGate;
  api: TreeApi;
  store: LocalStore;
  adapter: VaultAdapter;
  vaultId: string;
  deviceName: string;
  docs: DocHooks;
  files: FileHooks;
  maxFileBytes: () => number;
  runChange?: (task: () => Promise<void>) => Promise<void>;
}

interface LocalCreateOptions {
  writableEvent?: boolean;
  current?: () => boolean;
  nodeId?: string;
  admission?: Admission;
  bindingConflict?: BindingConflictRetry;
  replacing?: LocalNode;
  previousUnsyncablePath?: string;
}

interface RemoteConflictOptions {
  localOnly?: boolean;
  admission?: Admission;
  sha256?: string;
  tracked?: LocalNode;
  snapshot?: TreeSnapshot;
}

type AwaitCheckpoint = (completed: string) => void;

/** Reconciles vault paths with one durable tree-state mutation boundary. */
export class TreeSync {
  private readonly host?: TreeSyncHost;
  private readonly onQueueChange?: TreeSyncDeps['onQueueChange'];
  private readonly topDeleted?: () => boolean;
  private readonly announcedMounts = new Set<string>();
  private readonly checkAccess?: CheckAccess;
  private readonly accessReady: () => boolean;
  private readonly roleGate: RoleGate | undefined;
  private readonly api: TreeApi;
  private readonly store: LocalStore;
  private readonly adapter: VaultAdapter;
  private readonly vaultId: string;
  private readonly deviceName: string;
  private readonly docs: DocHooks;
  private readonly byteBudget: ByteBudget;
  private readonly files: FileHooks;
  private readonly maxFileBytes: () => number;
  private readonly runChange: (task: () => Promise<void>) => Promise<void>;
  private readonly index = new PathIndex();
  private readonly localNodes = new Map<string, LocalNode>();
  private readonly mounts = new Map<string, LocalNode>();
  private readonly unsyncableByPath = new Map<string, UnsyncableRecord>();
  private readonly removedHooks = new Set<string>();
  private readonly expectedFileRenames = new Map<string, BindingJournalEntry>();
  private readonly awaitingDeleteResults = new Set<string>();
  private readonly refusedDeletes = new Set<string>();
  private readonly refusals = new Map<string, TreeRefusal>();
  private linkedFiles = 0;
  private copiedFiles = 0;
  private loading: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private replayingHooks: Promise<void> | null = null;
  private retryTimer: number | null = null;
  private retryMs = INITIAL_RETRY_MS;
  private disposed = false;

  constructor(deps: TreeSyncDeps) {
    this.host = deps.host;
    this.onQueueChange = deps.onQueueChange;
    this.topDeleted = deps.topDeleted;
    this.checkAccess = deps.checkAccess;
    this.accessReady = deps.accessReady ?? (() => true);
    this.roleGate = deps.roleGate;
    this.api = deps.api;
    this.store = deps.store;
    this.adapter = deps.adapter;
    this.vaultId = deps.vaultId;
    this.deviceName = deps.deviceName;
    this.docs = deps.docs;
    this.byteBudget = deps.byteBudget ?? new ByteBudget();
    this.files = deps.files;
    this.maxFileBytes = deps.maxFileBytes;
    this.runChange = deps.runChange ?? ((task) => task());
  }

  bindingVaultId(): string {
    return this.vaultId;
  }

  trackedNodes(): ReadonlyMap<string, LocalNode> {
    if (this.mounts.size === 0) return this.localNodes;
    return new Map([...this.localNodes].filter(([, node]) => node.mount == null && !this.belowMount(node.path, node.id)));
  }

  trackedPath(nodeId: string): string | null { return this.localNodes.get(nodeId)?.path ?? null; }

  /** A placement alone says nothing about untracked paths or retained mount rows. */
  shareableNodeId(path: string, kind: NodeKind): string | null {
    const id = this.index.byPath(path);
    const node = id === null ? undefined : this.localNodes.get(id);
    if (node?.kind !== kind || node.path !== path || node.mount != null
      || this.classifyLocal(path, kind === 'folder' ? 'folder' : 'file') !== kind || this.unsyncableByPath.has(path)) return null;
    return node.id;
  }

  /** A locally created file has an id before its first upload has committed. */
  committedFileId(path: string): string | null {
    const id = this.shareableNodeId(path, 'file');
    return id !== null && this.localNodes.get(id)?.contentVersionId != null ? id : null;
  }

  /** Called after the handed-over rows and their ownership markers are gone from storage. */
  adoptionCleared(mount: LocalNode): void {
    for (const id of this.localNodes.get(mount.id)?.mountRetainedNodeIds ?? []) this.deleteNode(id);
    this.applyNode(mount);
  }

  /** Records stay durable for adoption; parent producers must not consume them. */
  private belowMount(path: string, nodeId?: string): boolean {
    return belowMount(path, nodeId, this.localNodes, this.mounts);
  }

  private async announceMount(node: LocalNode): Promise<void> {
    if (node.mount == null || this.announcedMounts.has(node.id)) return;
    await this.host?.onMounted(node.id, node.mount.rootId, node.mount.kind);
    this.announcedMounts.add(node.id);
  }

  /** FileManager acknowledges the server commit before clearing its durable transfer. */
  async recordFileCommitted(nodeId: string, content: FileContent): Promise<void> {
    await this.ensureLoaded();
    const node = this.localNodes.get(nodeId);
    if (node?.kind !== 'file' || content.seq <= (node.contentSeq ?? 0)) return;
    const updated: LocalNode = {
      ...node,
      syncedSha256: content.sha256,
      contentVersionId: content.version_id,
      contentSize: content.size,
      contentSeq: content.seq,
      contentThumbnail: content.thumbnail,
      incoming: null,
    };
    if (updated.recoverySha256 === content.sha256) delete updated.recoverySha256;
    await this.store.mutate({ putTreeNodes: [updated] });
    const current = this.localNodes.get(nodeId);
    if (current?.recoverySha256 === content.sha256) delete current.recoverySha256;
    if (current) this.applyNode(withNewestFileContent({ ...current,
      syncedSha256: content.sha256, contentVersionId: content.version_id,
      contentSize: content.size, contentSeq: content.seq, contentThumbnail: content.thumbnail,
      incoming: null,
    }, current));
  }

  async adoptUntrackedFiles(includeNotes = false): Promise<{ created: number; linked: number; copies: number }> {
    await this.ensureReady();
    const pending = await this.host?.pendingLocalChanges?.() ?? [];
    let created = 0;
    // A viewer sweep or a remote upsert can retire an untracked file without
    // going through onLocalChange. Retire its badge and lookup together.
    const entries = (await this.adapter.list()).filter((entry) => {
      const kind = this.classifyLocal(entry.path, entry.kind);
      return (kind === 'file' || includeNotes && kind === 'note') && this.index.byPath(entry.path) === null;
    });
    const stale = new Set([...this.unsyncableByPath.values()]
      .filter((row) => row.reason === 'too-large' && !this.belowMount(row.path, row.nodeId)).map((row) => row.path));
    if (stale.size) for (const entry of entries) stale.delete(entry.path);
    if (stale.size) {
      await this.store.mutate({ deleteUnsyncablePaths: [...stale] });
      for (const path of stale) this.unsyncableByPath.delete(path);
    }
    let allows: ((path: string, kind: 'note' | 'file') => boolean) | undefined;
    for (const entry of entries) {
      // Deferred renames still own their destination, including folder descendants.
      if (pending.some((change) => nameKey(entry.path) === nameKey(change.path) ||
        nameKey(entry.path).startsWith(`${nameKey(change.path)}/`))) continue;
      const kind = this.classifyLocal(entry.path, entry.kind);
      if (kind !== 'file' && !(includeNotes && kind === 'note')) continue;
      allows ??= await this.host?.diskAdoption?.();
      const current = () => this.canAdopt(entry.path, kind, allows);
      if (current() && await this.createLocal(entry.path, kind, { current }) !== null && kind === 'file') created++;
    }
    await this.flush();
    return { created, linked: this.linkedFiles, copies: this.copiedFiles };
  }

  /** Leave must not turn a discovery skipped at startup into a synthetic vault event. */
  async retryDiskCreate(path: string): Promise<void> {
    await this.ensureReady();
    const kind = this.classifyLocal(path, 'file');
    if (kind !== 'note' && kind !== 'file') throw new Error('Cannot verify file placement');
    const allows = await this.host?.diskAdoption?.();
    const current = () => this.canAdopt(path, kind, allows);
    if (!current()) throw new Error('Cannot verify file placement');
    await this.createLocal(path, kind, { current });
    if (!current()) throw new Error('Cannot verify file placement');
    await this.flush();
  }

  private canAdopt(path: string, kind: 'note' | 'file',
    allows?: (path: string, kind: 'note' | 'file') => boolean): boolean {
    return !this.disposed && this.roleGate?.role() !== 'viewer' && (allows?.(path, kind) ?? kind === 'file') &&
      this.unsyncableAt(path) === null && ![...this.unsyncableByPath.values()].some((row) =>
        row.reason === 'preserved-local' && nameKey(path).startsWith(`${nameKey(row.path)}/`));
  }

  /** Preserves disk bytes without changing the tracked server node's placement. */
  async splitOccupiedFile(nodeId: string, localOnly = false): Promise<string | null> {
    await this.ensureReady();
    const local = this.localNodes.get(nodeId);
    if (local?.kind !== 'file' || await this.adapter.stat(local.path) === null) return null;
    const copyPath = await this.preserveRemoteCreateConflict({
      id: local.id,
      parent_id: local.parentId,
      name: local.name,
      kind: 'file',
      revision: local.revision,
      text_sha256: null,
      content: local.contentVersionId == null || local.syncedSha256 === null ? null : {
        version_id: local.contentVersionId,
        sha256: local.syncedSha256,
        size: local.contentSize ?? 0,
        seq: local.contentSeq ?? 0,
      },
      mount: null,
    }, local.path, undefined, { localOnly });
    // FileManager may call this from a removal inside runFlush; never await that flush recursively.
    if (!localOnly) this.scheduleRetry();
    return copyPath;
  }

  /** Replays durable document work before starting queue and feed recovery. */
  async start(): Promise<void> {
    if (this.disposed) return;
    await this.ensureReady();
    await this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetry();
  }

  async onLocalChange(change: LocalChange, writableEvent = false): Promise<void> {
    // Consume before ensureReady: vault.rename may deliver its event while journal recovery is loading.
    if (change.type === 'rename' && await this.consumeExpectedFileRename(change.oldPath, change.path)) return;
    const classification = this.classifyLocal(change.path, change.kind);
    if (classification === null || change.type === 'modify' && classification !== 'file') return;
    await this.ensureReady();
    // A delayed event can be the first call after restart, before receipts have loaded.
    if (change.type === 'rename' && await this.consumeExpectedFileRename(change.oldPath, change.path)) return;

    const previousPath = change.type === 'rename' ? change.oldPath : change.path;
    if (this.belowMount(previousPath, this.index.byPath(previousPath) ?? undefined) ||
      this.belowMount(change.path, this.index.byPath(previousPath) ?? undefined)) return;
    const tooLarge = this.unsyncableByPath.get(previousPath);
    if (change.type === 'delete' || change.type === 'rename') {
      await this.updatePreservedPaths(previousPath, change.type === 'rename' ? change.path : null);
    }
    if (tooLarge?.reason === 'preserved-local') return;
    if (tooLarge?.reason === 'too-large' && this.index.byPath(previousPath) === null) {
      if (change.type === 'delete') {
        await this.store.mutate({ deleteUnsyncablePaths: [previousPath] });
        this.unsyncableByPath.delete(previousPath);
        return;
      }
      if (change.type === 'rename') {
        await this.createLocal(change.path, classification, {
          nodeId: tooLarge.nodeId, previousUnsyncablePath: previousPath,
        });
        await this.flush();
        return;
      }
    }

    if (change.type === 'modify') {
      if (this.index.byPath(change.path) === null) {
        await this.createLocal(change.path, 'file', { writableEvent });
        await this.flush();
      }
      return;
    }

    const blocked = this.unsyncableAt(change.type === 'rename' ? change.oldPath : change.path);
    if (blocked !== null) {
      if (change.type === 'rename') await this.renameUnsyncable(change, blocked);
      return;
    }

    if (change.type === 'create') {
      const kind = this.classifyLocal(change.path, change.kind);
      if (kind !== null) await this.createLocal(change.path, kind, { writableEvent });
      await this.flush();
      return;
    }

    if (change.type === 'delete') {
      const nodeId = this.index.byPath(change.path);
      const node = nodeId === null ? undefined : this.localNodes.get(nodeId);
      if (node === undefined) return;
      await this.store.mutate({
        enqueueOps: [{
          op_id: newId(),
          type: 'delete',
          node_id: node.id,
          expected_revision: node.revision,
          retryCount: 0,
          originPath: node.path,
        }],
      });
      await this.flush();
      return;
    }

    if (change.type !== 'rename' || this.classifyLocal(change.oldPath, change.kind) === null) return;
    await this.renameLocal(change);
    await this.flush();
  }

  /** Queues a server subtree delete while deliberately leaving the local disk untouched. */
  async forgetSubtree(nodeId: string): Promise<boolean> {
    await this.ensureReady();
    const node = this.localNodes.get(nodeId);
    if (node === undefined) return true;
    const queued = await this.store.queued();
    let operation = queued.find((candidate) => candidate.type === 'delete' && candidate.node_id === nodeId);
    if (operation === undefined) {
      operation = {
          op_id: newId(),
          type: 'delete',
          node_id: node.id,
          expected_revision: node.revision,
          retryCount: 0,
          originPath: node.path,
      };
      await this.store.mutate({ enqueueOps: [operation] });
    }
    this.awaitingDeleteResults.add(operation.op_id);
    try {
      await this.flush();
      return !this.refusedDeletes.delete(operation.op_id);
    } finally { this.awaitingDeleteResults.delete(operation.op_id); }
  }

  private preservedMove(from: string, to: string | null) {
    const preserved = [...this.unsyncableByPath.values()].filter((record) => record.reason === 'preserved-local' &&
      (record.path === from || record.path.startsWith(`${from}/`)));
    const moved = to === null ? [] : preserved.map((record) => ({ ...record, path: to + record.path.slice(from.length) }));
    return { previous: preserved.map((record) => record.path), moved };
  }

  /** A rename can reach disk even if it rejects. Protect both locations before touching the vault. */
  private async renameProtected(from: string, to: string, fileReceipt?: string, verify = false): Promise<void> {
    const { moved } = this.preservedMove(from, to);
    if (moved.length) {
      await this.store.mutate({ putUnsyncable: moved });
      for (const record of moved) this.unsyncableByPath.set(record.path, record);
    }
    if (fileReceipt !== undefined) await this.renameFileWithReceipt(fileReceipt, from, to);
    else await this.adapter.rename(from, to);
    if ((verify || moved.length) && (!await this.adapter.pathExists(to) ||
      nameKey(from) !== nameKey(to) && await this.adapter.pathExists(from))) {
      throw new Error(`Could not verify rename from ${from} to ${to}`);
    }
  }

  /** Never retire source protection before recording the observed placement. */
  private async updatePreservedPaths(from: string | undefined, to: string | null, placement?: TreeMutation): Promise<void> {
    const { previous, moved } = from === undefined ? { previous: [], moved: [] } : this.preservedMove(from, to);
    if (!previous.length) {
      if (placement) await this.store.mutate(placement);
      return;
    }
    if (this.roleGate?.restoring && placement?.putTreeNodes && moved.length) {
      // renameProtected already covered both paths. A failed exclusion cleanup
      // must leave the verified placement durable for the next read-only pass.
      await this.store.mutate(placement);
      await this.store.mutate({ deleteUnsyncablePaths: previous });
    } else {
      await this.store.mutate({ ...placement, deleteUnsyncablePaths: [...(placement?.deleteUnsyncablePaths ?? []), ...previous],
        putUnsyncable: [...(placement?.putUnsyncable ?? []), ...moved] });
    }
    for (const path of previous) this.unsyncableByPath.delete(path);
    for (const record of moved) this.unsyncableByPath.set(record.path, record);
  }

  /** Creates one binding conflict copy with a stable id and ordinal server-name retries. */
  async linkBindingConflict(
    path: string,
    nodeId: string,
    bindingConflict: BindingConflictRetry,
    afterAwait?: AwaitCheckpoint,
  ): Promise<LocalNode | null> {
    await treeCheckpoint(this.ensureReady(), afterAwait, 'conflict-tree-ready');
    if (!this.localNodes.has(nodeId)) {
      if (this.index.byPath(path) !== null) return null;
      await treeCheckpoint(
        this.createLocal(path, 'note', { nodeId, bindingConflict }),
        afterAwait,
        'conflict-tree-created',
      );
    }
    await treeCheckpoint(this.flush(afterAwait), afterAwait, 'conflict-tree-flushed');
    const queued = await treeCheckpoint(
      this.store.queued(),
      afterAwait,
      'conflict-tree-queue-read',
    );
    const stillQueued = queued.some((operation) => operation.node_id === nodeId);
    return stillQueued ? null : this.localNodes.get(nodeId) ?? null;
  }

  /** Durably represents a feed page and its cursor before returning to FeedClient. */
  async applyRemotePage(events: FeedEvent[], reset: boolean, cursor: number): Promise<void> {
    await this.ensureReady();
    if (reset) await this.relist();
    await this.store.mutate({
      putDeferred: events.map((event) => deferredEvent(`feed:${event.seq}`, event)),
      cursor,
    });
    await this.drainDeferred();
    if ((await this.store.deferred()).length > 0 || (await this.store.queued()).length > 0) await this.flush();
  }

  async applyRemote(events: FeedEvent[]): Promise<void> {
    await this.ensureReady();
    await this.store.mutate({
      putDeferred: events.map((event) => deferredEvent(`direct:${event.seq}:${event.kind}:${event.node_id}`, event)),
    });
    await this.drainDeferred();
    if ((await this.store.deferred()).length > 0 || (await this.store.queued()).length > 0) await this.flush();
  }

  /** Binding has already classified an occupied local path, so it may be adopted deliberately. */
  async linkBindingServer(node: NodeView, localSha256?: string): Promise<void> {
    await this.ensureReady();
    await this.applyUpsert(node, undefined, true, undefined, localSha256);
  }

  /** A refusal check inside flush leaves retry timing to that same flush. */
  resumeAfterAccess(): void {
    if (!this.flushing && !this.disposed) void this.runChange(() => this.flush()).catch(() => undefined);
  }

  flush(afterAwait?: AwaitCheckpoint): Promise<void> {
    if (this.flushing !== null) return this.flushing;
    this.flushing = this.runFlush(afterAwait).finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async relist(): Promise<void> {
    await this.ensureReady();
    await this.flush();
    let snapshot: TreeSnapshot;
    try { snapshot = await this.api.getTree(this.vaultId); }
    catch (error) {
      if (error instanceof SyncApiError && error.kind === 'not_found' && this.checkAccess !== undefined) {
        await this.checkAccess('refusal');
      }
      throw error;
    }
    if (this.disposed) return;
    const entries = await this.adapter.list();
    const entryPaths = new Map(entries.map((entry) => [entry.path, entry.kind]));
    const queued = await this.store.queued();
    const queuedIds = new Set(queued.map((operation) => operation.node_id));
    const pendingChanges = this.roleGate?.restoring ? [] : await this.host?.pendingLocalChanges?.() ?? [];
    const pendingIds = new Set([...this.localNodes.values()].filter((node) => pendingChanges.some((change) => {
      const path = change.type === 'rename' ? change.oldPath : change.path;
      return nameKey(node.path) === nameKey(path) || nameKey(node.path).startsWith(`${nameKey(path)}/`);
    })).map((node) => node.id));
    if (this.roleGate?.restoring) {
      // This snapshot predates the writable delete. Deferring the old upsert
      // until the delete succeeds would recreate the entry during replay.
      for (const op of queued) if (op.type === 'delete') {
        for (const id of this.subtreeIds(op.node_id)) pendingIds.add(id);
      }
      const retained = this.roleGate.retainedNodeIds;
      for (const id of retained) queuedIds.add(id);
      if (pendingIds.size) this.roleGate.retainedNodeIds = new Set([...retained, ...pendingIds]);
    }
    const blockedPaths = this.queuedPaths(queued);
    const snapshotById = new Map(snapshot.nodes.map((node) => [node.id, node]));
    const claimed = new Set<string>();
    const deferred: DeferredRemote[] = [];

    for (const node of orderParentsFirst(snapshot.nodes)) {
      const destination = this.pathForNode(node);
      if (destination !== null) claimed.add(pathKey(destination));
      if (node.mount !== null) {
        await this.applyMount(node);
        continue;
      }
      // A vault event already records the user's rename/delete. Recreating its
      // old path here would manufacture a second item before journal replay.
      if (this.snapshotNodeBlocked(node, snapshotById, pendingIds)) continue;
      const desiredPath = this.pathForNode(node);
      const blocked = this.snapshotNodeBlocked(node, snapshotById, queuedIds) ||
        desiredPath !== null && blockedPaths.has(pathIdentity(desiredPath));
      if (blocked) {
        deferred.push(deferredEvent(`relist:${snapshot.seq}:${node.id}`, {
          seq: snapshot.seq,
          kind: 'node.upsert',
          node_id: node.id,
          node,
        }));
        continue;
      }
      await this.applyUpsert(node, undefined, true, { entryPaths, snapshot });
    }
    if (deferred.length > 0) await this.store.mutate({ putDeferred: deferred });

    // Upserts can preserve an occupied path by creating and queueing a conflict copy.
    // Refresh protection before classifying local nodes as absent from the snapshot.
    const queuedAfterUpserts = await this.store.queued();
    const protectedIds = new Set(queuedAfterUpserts.map((operation) => operation.node_id));
    if (this.roleGate?.restoring) for (const id of this.roleGate.retainedNodeIds) protectedIds.add(id);
    for (const id of pendingIds) protectedIds.add(id);
    const remoteIds = new Set(snapshot.nodes.map((node) => node.id));
    const missingIds = new Set([...this.localNodes.values()]
      .filter((local) => !remoteIds.has(local.id) && !protectedIds.has(local.id) && !this.belowMount(local.path, local.id))
      .map((local) => local.id));
    if (this.roleGate?.restoring) {
      // The subsequent owned-path sweep handles rejected creates and old placements.
      if (missingIds.size) await this.store.forgetNodes([...missingIds]);
      for (const id of missingIds) this.deleteNode(id);
      return;
    }
    for (const local of [...this.localNodes.values()]) {
      if (!missingIds.has(local.id) || local.parentId !== null && missingIds.has(local.parentId)) continue;
      const removalIds = await this.removeTrackedEntries(local.id, claimed);
      await this.commitRemoval(local.id, undefined, true, undefined, removalIds);
    }
  }

  private ensureLoaded(): Promise<void> {
    this.loading ??= this.loadState();
    return this.loading;
  }

  private async ensureReady(): Promise<void> {
    await this.ensureLoaded();
    await this.replayPendingHooks();
  }

  private async loadState(): Promise<void> {
    const nodes = await this.store.nodes();
    const unsyncable = await this.store.unsyncable();
    for (const node of nodes) this.localNodes.set(node.id, node);
    // Upgrade the old source-path marker once to fixed identities. Retire both
    // markers when adoption has removed the handed-over rows.
    const mounts = nodes.filter((node) => node.mount != null)
      .map((node) => retainMountNodes(node, node, this.localNodes, unsyncable));
    if (mounts.length > 0) await this.store.mutate({ putTreeNodes: mounts });
    // Load every ownership boundary before indexing: a retained source row must
    // never displace the parent-owned replacement at the same path on restart.
    for (const node of mounts) {
      this.localNodes.set(node.id, node);
      this.mounts.set(node.id, node);
    }
    for (const node of this.localNodes.values()) this.applyNode(node);
    for (const node of this.localNodes.values()) await this.announceMount(node);
    for (const status of await this.store.unsyncable()) this.unsyncableByPath.set(status.path, status);
    await this.resumeRemoteConflicts();
  }

  private classifyLocal(path: string, kind: 'file' | 'folder'): NodeKind | null {
    if (this.belowMount(path, this.index.byPath(path) ?? undefined)) return null;
    const classification = classify(path, kind, this.adapter.configDir);
    if (classification === 'note') return 'note';
    if (classification === 'folder') return 'folder';
    if (classification === 'file') return 'file';
    return null;
  }

  private async createLocal(
    path: string,
    kind: NodeKind,
    options?: LocalCreateOptions,
  ): Promise<string | null> {
    if (this.belowMount(path)) return null;
    // A conflict journal can be replaying an already admitted writable change
    // while the gate is still rejecting new viewer events.
    const admission = options?.admission;
    if (this.roleGate?.role() === 'viewer' && (!this.roleGate.restoring || !admission || admission.role === 'viewer')) {
      await this.roleGate.admit({ type: 'create', path, kind: kind === 'folder' ? 'folder' : 'file' });
      return null;
    }
    const existing = this.index.byPath(path);
    if (existing !== null) return existing;
    const replacing = options?.replacing;
    const deleteOld: QueuedOp[] = replacing === undefined ? [] : [{
      op_id: newId(), type: 'delete', node_id: replacing.id,
      expected_revision: replacing.revision, retryCount: 0, originPath: replacing.path,
    }];
    const receipt = this.unsyncableByPath.get(path);
    const recoverySha256 = kind === 'file' && !options?.writableEvent && receipt?.reason === 'too-large'
      ? receipt.disk?.sha256 : undefined;
    if (kind === 'file') {
      const stats = await this.adapter.stat(path, true);
      if (stats === null) return null;
      if (recoverySha256) {
        if (stats.size !== receipt?.disk?.size || !this.roleGate) {
          throw new Error('Oversized attachment changed during recovery');
        }
        const hash = await this.roleGate.tryAdmissionHash(path, stats);
        if (hash === undefined) return null;
        if (hash !== recoverySha256) throw new Error('Oversized attachment changed during recovery');
        if (stats.size > this.maxFileBytes()) {
          if (receipt.disk.mtime !== stats.mtime) {
            const updated = { ...receipt, disk: { ...stats, sha256: recoverySha256 } };
            if (options?.current?.() === false) return null;
            await this.store.mutate({ putUnsyncable: [updated] });
            this.unsyncableByPath.set(path, updated);
          }
          return null;
        }
      }
      if (stats.size > this.maxFileBytes()) {
        const status: UnsyncableRecord = {
          path, kind, reason: 'too-large', disk: this.roleGate ? await this.roleGate.oversizedReceipt(path, stats) : stats,
          ...(admission && { admission }),
          nodeId: options?.nodeId ?? this.unsyncableByPath.get(path)?.nodeId ?? newId(),
        };
        if (options?.current?.() === false) return null;
        await this.store.mutate({
          putUnsyncable: [status], enqueueOps: deleteOld,
          deleteUnsyncablePaths: options?.previousUnsyncablePath === undefined ? [] : [options.previousUnsyncablePath],
        });
        if (options?.previousUnsyncablePath !== undefined) this.unsyncableByPath.delete(options.previousUnsyncablePath);
        this.unsyncableByPath.set(path, status);
        return null;
      }
    }
    const stagedByPath = new Map<string, LocalNode>();
    const nodes: LocalNode[] = [];
    const operations: QueuedOp[] = [...deleteOld];
    const parts = path.split('/');

    for (let index = 0; index < parts.length; index++) {
      const current = parts.slice(0, index + 1).join('/');
      if (this.index.byPath(current) !== null || stagedByPath.has(current)) continue;
      const currentKind = index === parts.length - 1 ? kind : 'folder';
      const stats = await this.adapter.stat(current);
      if (stats === null) return null;
      const parent = parentPath(current);
      const parentId = parent === ''
        ? null
        : this.index.byPath(parent) ?? stagedByPath.get(parent)?.id ?? null;
      if (parent !== '' && parentId === null) return null;
      const isLeaf = index === parts.length - 1;
      const node: LocalNode = {
        id: isLeaf ? options?.nodeId ?? newId() : newId(),
        parentId,
        name: baseName(current),
        kind: currentKind,
        revision: 1,
        path: current,
        syncedSha256: null,
        ...(currentKind === 'file' ? { contentVersionId: null } : {}),
        ...(isLeaf && recoverySha256 && { recoverySha256 }),
        mtime: stats.mtime,
        size: stats.size,
      };
      stagedByPath.set(current, node);
      nodes.push(node);
      const operation: QueuedOp = {
        op_id: newId(),
        type: 'create',
        ...(admission && { admission }),
        node_id: node.id,
        parent_id: node.parentId,
        name: node.name,
        kind: node.kind,
        retryCount: 0,
        originPath: node.path,
      };
      if (isLeaf && options?.bindingConflict !== undefined) operation.bindingConflict = options.bindingConflict;
      operations.push(operation);
    }
    if (nodes.length === 0 || options?.current?.() === false) return null;
    const created = nodes.at(-1)!;
    if (admission && this.roleGate?.restoring) {
      this.roleGate.retainedNodeIds = new Set([...this.roleGate.retainedNodeIds, created.id]);
    }
    await this.store.mutate({
      putTreeNodes: nodes,
      enqueueOps: operations,
      deleteUnsyncablePaths: [path, ...(options?.previousUnsyncablePath === undefined ? [] : [options.previousUnsyncablePath])],
      putPendingHooks: createdHooks(created),
    });
    this.unsyncableByPath.delete(path);
    if (options?.previousUnsyncablePath !== undefined) this.unsyncableByPath.delete(options.previousUnsyncablePath);
    for (const node of nodes) this.applyNode(node);
    await this.replayPendingHooks();
    return created.id;
  }

  private async renameLocal(change: Extract<LocalChange, { type: 'rename' }>, admission?: Admission,
    recoverySha256?: string): Promise<void> {
    const nodeId = this.index.byPath(change.oldPath);
    const node = nodeId === null ? undefined : this.localNodes.get(nodeId);
    if (node === undefined) return;
    const targetKind = this.classifyLocal(change.path, change.kind);
    if (targetKind === null) return;
    if (targetKind !== node.kind) {
      if (node.kind !== 'folder' && targetKind !== 'folder') {
        await this.createLocal(change.path, targetKind, { replacing: node });
      }
      return;
    }
    const nextName = baseName(change.path);
    const nextParentId = this.parentId(change.path);
    const nextParentPath = parentPath(change.path);
    if (nextParentPath !== '' && nextParentId === null) return;

    const operations: QueuedOp[] = [];
    if (node.name !== nextName) {
      operations.push({
        op_id: newId(),
        type: 'rename',
        node_id: node.id,
        name: nextName,
        expected_revision: node.revision,
        retryCount: 0,
        originPath: change.path,
      });
    }
    if (node.parentId !== nextParentId) {
      operations.push({
        op_id: newId(),
        type: 'move',
        node_id: node.id,
        parent_id: nextParentId,
        expected_revision: node.revision,
        retryCount: 0,
        originPath: change.path,
      });
    }
    if (operations.length === 0) return;
    if (admission) for (const operation of operations) operation.admission = admission;

    const moved = this.repathedNodes(node.path, change.path).map((candidate) => candidate.id === node.id
      ? { ...candidate, name: nextName, parentId: nextParentId, ...(recoverySha256 && { recoverySha256 }) }
      : candidate);
    await this.store.mutate({ putTreeNodes: moved, enqueueOps: operations });
    for (const candidate of moved) this.applyNode(candidate);
    for (const candidate of moved) {
      if (candidate.mount != null) await this.host?.mountPathChanged?.(candidate.mount.rootId);
    }
  }

  private async renameUnsyncable(
    change: Extract<LocalChange, { type: 'rename' }>,
    status: UnsyncableRecord,
  ): Promise<void> {
    const node = this.localNodes.get(status.nodeId);
    const kind = this.classifyLocal(change.path, change.kind);
    if (node === undefined || kind === null || kind !== node.kind) return;
    const parentId = this.parentId(change.path);
    if (parentPath(change.path) !== '' && parentId === null) return;
    const moved = this.repathedNodes(node.path, change.path).map((candidate) => candidate.id === node.id
      ? { ...candidate, path: change.path, name: baseName(change.path), parentId }
      : candidate);
    const operation: QueuedOp = {
      op_id: newId(),
      type: 'create',
      node_id: node.id,
      parent_id: parentId,
      name: baseName(change.path),
      kind: node.kind,
      retryCount: 0,
      originPath: change.path,
    };
    await this.store.mutate({
      putTreeNodes: moved,
      enqueueOps: [operation],
      deleteUnsyncablePaths: [status.path],
    });
    this.unsyncableByPath.delete(status.path);
    for (const candidate of moved) this.applyNode(candidate);
    await this.flush();
  }

  private async runnableQueued(): Promise<QueuedOp[]> {
    return (await this.store.queued()).filter((op) => ownsTreeOperation(op, this.localNodes, this.mounts));
  }

  private async runFlush(afterAwait?: AwaitCheckpoint): Promise<void> {
    await this.ensureReady();
    while (true) {
      const queued = await this.runnableQueued();
      if (this.disposed || !this.accessReady() || this.roleGate?.role() === 'viewer' && queued.length > 0) return;
      if (queued.length === 0) {
        this.clearRetry();
        await this.drainDeferred();
        if ((await this.runnableQueued()).length === 0) return;
        continue;
      }
      const pendingRecovery = queued.find((operation) => operation.pendingNameTaken !== undefined);
      if (pendingRecovery !== undefined) {
        await this.resumeNameTakenRecovery(pendingRecovery, afterAwait);
        continue;
      }
      const pendingCollision = queued.find((operation) => operation.pendingCollision !== undefined);
      if (pendingCollision !== undefined) {
        await this.resumeOperationCollision(pendingCollision, afterAwait);
        continue;
      }
      const batch = queued.slice(0, MAX_BATCH);
      // Publish the optimistic placement while the server answer is still outstanding.
      this.onQueueChange?.();
      let response: ApplyOpsResponse;
      try {
        response = await this.api.applyOps(this.vaultId, batch.map(wireOperation));
      } catch (error) {
        if (error instanceof SyncApiError && error.kind === 'not_found') {
          const access = await this.checkAccess?.('refusal');
          if (this.disposed || !this.accessReady()) return;
          // applyOps rejects the whole batch. An authenticated editor can write but cannot restore trash.
          if (access === 'unchanged' && this.roleGate?.role() === 'editor') {
            const denied = batch.filter((op) => op.type === 'restore');
            if (denied.length) {
              for (const op of denied) this.onQueueChange?.(op.node_id);
              await this.store.mutate({ dequeueOpIds: denied.map((op) => op.op_id) });
              this.onQueueChange?.();
              continue;
            }
          }
        }
        this.scheduleRetry();
        return;
      }
      if (response.results.length !== batch.length) {
        this.scheduleRetry();
        return;
      }
      // Check a refusal before even a successful sibling can start a document
      // or file hook. Moves and mounted deletes have their own recovery paths.
      if (this.checkAccess && response.results.some(({ status }, i) => status !== 'ok' && status !== 'moved'
        && !(status === 'nested_root' && batch[i]!.type === 'delete'))) {
        const access = await this.checkAccess('refusal');
        if (access !== 'unchanged' || this.disposed || !this.accessReady()) return;
      }
      let madeProgress = false;
      for (let index = 0; index < batch.length; index++) {
        const operation = batch[index]!;
        const result = response.results[index]!;
        if (result.op_id !== operation.op_id) continue;
        const stillQueued = (await this.store.queued()).some((candidate) => candidate.op_id === operation.op_id);
        if (!stillQueued) continue;
        madeProgress = await this.handleResult(operation, result, afterAwait) || madeProgress;
      }
      if (!madeProgress) return;
      this.onQueueChange?.();
    }
  }

  recentRefusals(): TreeRefusal[] { return [...this.refusals.values()]; }

  private recordRefusal(operation: QueuedOp, error?: string): void {
    const nodeId = operation.node_id;
    const local = this.localNodes.get(nodeId);
    this.refusals.set(nodeId, {
      nodeId, path: local?.path ?? operation.originPath ?? operation.name ?? nodeId,
      kind: local?.kind ?? operation.kind ?? 'file',
      error: error ?? (local ? undefined : 'Could not verify the local copy after the server rejected the change.'),
    });
    this.onQueueChange?.(nodeId);
  }

  private async handleResult(
    operation: QueuedOp,
    result: OpResult,
    afterAwait?: AwaitCheckpoint,
  ): Promise<boolean> {
    if (result.status === 'moved') {
      if (result.rootId !== undefined) await this.discoverMovedRoot(result.rootId);
      return !(await this.store.queued()).some((op) => op.op_id === operation.op_id);
    }
    if (result.status === 'nested_root' && operation.type === 'delete') {
      const local = this.localNodes.get(operation.node_id);
      if (local === undefined) {
        this.recordRefusal(operation);
        await this.store.mutate({ dequeueOpIds: [operation.op_id] });
        return true;
      }
      const order = (node: LocalNode): string => node.path.split('/').map(nameKey).join('\0');
      const mounts = [...this.subtreeIds(local.id)].flatMap((id) => {
        const node = this.localNodes.get(id);
        return node?.mount == null ? [] : [node];
      }).sort((left, right) => order(left) < order(right) ? -1 : 1);
      try {
        await this.host?.prepareNestedDeleteUndo?.(operation.originPath ?? local.path);
        await this.roleGate?.restoreDeletedSubtree(local, mounts);
        await this.host?.restoreMountedDelete?.(mounts.map((node) => node.mount!.rootId));
      } catch (error) {
        // The refused op stays queued; the retry replays the refusal and its restore.
        this.recordRefusal(operation, 'Could not restore the rejected deletion. Sync will retry.');
        this.onQueueChange?.();
        this.scheduleRetry();
        throw error;
      }
      this.recordRefusal(operation);
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      // Dequeued first: a refused op is never handled twice, so it is announced at most once.
      this.roleGate?.refusedDelete(mounts[0]?.name ?? local.name);
      if (this.awaitingDeleteResults.has(operation.op_id)) this.refusedDeletes.add(operation.op_id);
      return true;
    }
    if (result.status === 'ok') {
      await this.acceptSuccess(operation, result.node);
      return true;
    }

    if (result.status === 'conflict') {
      if (result.node !== null && this.intentMatches(operation, result.node)) {
        await this.acceptSuccess(operation, result.node);
        return true;
      }
      if (operation.type === 'delete') {
        await this.resolveTerminalConflict(operation, result.node);
        return true;
      }
      if (result.node !== null && (operation.retryCount ?? 0) < 1) {
        const local = this.localNodes.get(operation.node_id);
        const retry: QueuedOp = {
          ...operation,
          op_id: newId(),
          expected_revision: result.node.revision,
          retryCount: (operation.retryCount ?? 0) + 1,
          originPath: operation.originPath ?? local?.path,
        };
        const updated = local === undefined ? undefined : { ...local, revision: result.node.revision };
        await this.store.mutate({
          putTreeNodes: updated === undefined ? [] : [updated],
          dequeueOpIds: [operation.op_id],
          enqueueOps: [retry],
        });
        if (updated !== undefined) this.applyNode(updated);
        return true;
      }
      await this.resolveTerminalConflict(operation, result.node);
      return true;
    }

    if (result.status === 'name_taken' && result.node !== null && operation.type === 'create') {
      if (operation.kind === 'folder' && result.node.kind === 'folder') {
        await this.adoptFolder(operation, result.node);
        return true;
      }
      if (operation.kind === 'note' && result.node.kind === 'note') {
        await this.keepBothEntries(operation, result.node, afterAwait);
        return true;
      }
      if (operation.kind === 'file' && result.node.kind === 'file') {
        const local = this.localNodes.get(operation.node_id);
        if (local !== undefined && await this.canLinkFile(result.node, local.path)) {
          const adopted = await this.localFromView(result.node, local.path);
          if (local.recoverySha256) adopted.recoverySha256 = local.recoverySha256;
          const dependent = (await this.store.queued()).filter((candidate) =>
            candidate.op_id !== operation.op_id && candidate.node_id === local.id);
          let revision = result.node.revision;
          const replacements = dependent.map((candidate) => ({
            ...candidate,
            op_id: newId(),
            node_id: adopted.id,
            expected_revision: revision++,
            retryCount: 0,
          }));
          await this.store.mutate({
            admitNode: { nodeId: adopted.id, admission: operation.admission },
            putTreeNodes: [adopted], deleteNodeIds: [local.id],
            dequeueOpIds: [operation.op_id, ...dependent.map((candidate) => candidate.op_id)],
            enqueueOps: replacements,
            putPendingHooks: [
              ...removedHooks(local),
              ...(result.node.content === null ? createdHooks(adopted) : changedHooks(adopted)),
            ],
          });
          this.deleteNode(local.id);
          this.applyNode(adopted);
          this.linkedFiles++;
          await this.replayPendingHooks();
        } else {
          await this.keepBothEntries(operation, result.node, afterAwait);
        }
        return true;
      }
    }

    if (result.status === 'name_taken' && (operation.type === 'rename' || operation.type === 'move')) {
      if ((operation.retryCount ?? 0) < 1) {
        await this.keepOperationConflictCopy(operation, afterAwait);
      } else {
        await this.resolveRejectedPlacement(operation, 'The server already has an item at that name');
      }
      return true;
    }

    if (result.status === 'invalid_name') {
      this.recordRefusal(operation);
      const local = this.localNodes.get(operation.node_id);
      const path = operation.originPath ?? local?.path;
      if (local !== undefined && path !== undefined) {
        const status: UnsyncableRecord = {
          path,
          reason: 'invalid_name',
          nodeId: local.id,
          kind: local.kind,
        };
        await this.store.mutate({ dequeueOpIds: [operation.op_id], putUnsyncable: [status] });
        this.unsyncableByPath.set(status.path, status);
      } else {
        await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      }
      return true;
    }

    if (result.status === 'not_found' && operation.type === 'delete') {
      await this.commitRemoval(operation.node_id, operation.op_id, true);
      return true;
    }
    if (result.status === 'not_found' && (operation.type === 'rename' || operation.type === 'move')) {
      await this.recreateMissingNode(operation);
      return true;
    }
    if (result.status === 'invalid_parent') {
      await this.resolveRejectedPlacement(operation, 'The destination folder is no longer available');
      return true;
    }
    this.recordRefusal(operation, 'Could not reconcile the rejected change with the server.');
    this.onQueueChange?.();
    return false;
  }

  private async acceptSuccess(operation: QueuedOp, node: NodeView | null): Promise<void> {
    this.refusals.delete(operation.node_id);
    if (operation.type === 'delete') {
      await this.commitRemoval(operation.node_id, operation.op_id, true);
      return;
    }
    if (node === null) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const current = this.localNodes.get(node.id);
    const path = current?.path ?? this.pathForNode(node);
    if (path === null) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const local = await this.localFromView(node, path);
    const hooks: PendingHook[] = operation.type !== 'create' ? [] : node.kind === 'note'
      ? [{ kind: 'upload', nodeId: node.id }]
      : createdHooks(local);
    await this.store.mutate({
      admitNode: { nodeId: local.id, admission: operation.admission },
      putTreeNodes: [local],
      dequeueOpIds: [operation.op_id],
      deleteUnsyncablePaths: operation.originPath === undefined ? [] : [operation.originPath],
      putPendingHooks: hooks,
    });
    if (operation.originPath !== undefined) this.unsyncableByPath.delete(operation.originPath);
    this.applyNode(local);
    if (hooks.length > 0) await this.replayPendingHooks();
  }

  private async resolveTerminalConflict(operation: QueuedOp, server: NodeView | null): Promise<void> {
    const local = this.localNodes.get(operation.node_id);
    this.recordRefusal(operation, server ? undefined : 'Could not verify the server copy after the conflict.');
    if (server === null) {
      const path = operation.originPath ?? local?.path ?? operation.node_id;
      const status: UnsyncableRecord = {
        path,
        reason: `conflict could not be reconciled for ${path}`,
        nodeId: operation.node_id,
        kind: local?.kind ?? operation.kind ?? 'file',
      };
      await this.store.mutate({ dequeueOpIds: [operation.op_id], putUnsyncable: [status] });
      this.unsyncableByPath.set(status.path, status);
      return;
    }

    const serverPath = this.pathForNode(server) ?? local?.path ?? operation.originPath;
    if (serverPath === undefined) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const movedFrom = await this.ensureServerPlacement(local, server, serverPath);
    if (operation.type === 'delete') {
      const restored = await this.localFromView(server, serverPath);
      await this.updatePreservedPaths(movedFrom, serverPath, {
        putTreeNodes: [restored],
        dequeueOpIds: [operation.op_id],
        putPendingHooks: changedHooks(restored),
      });
      this.applyNode(restored);
      this.removedHooks.delete(server.id);
      await this.replayPendingHooks();
      return;
    }

    const adopted = await this.localFromView(server, serverPath);
    const localPath = operation.originPath ?? local?.path ?? serverPath;
    const status: UnsyncableRecord = {
      path: serverPath,
      reason: `kept ${serverPath}; your change was ${localPath}`,
      nodeId: server.id,
      kind: server.kind,
    };
    await this.updatePreservedPaths(movedFrom, serverPath, {
      putTreeNodes: [adopted],
      dequeueOpIds: [operation.op_id],
      putUnsyncable: [status],
    });
    this.applyNode(adopted);
    this.unsyncableByPath.set(status.path, status);
  }

  private intentMatches(operation: QueuedOp, node: NodeView): boolean {
    if (operation.type === 'create') {
      return node.id === operation.node_id && node.parent_id === (operation.parent_id ?? null) &&
        node.name === operation.name && node.kind === operation.kind;
    }
    if (operation.type === 'rename') return node.name === operation.name;
    if (operation.type === 'move') return node.parent_id === (operation.parent_id ?? null);
    return false;
  }

  private async adoptFolder(operation: QueuedOp, serverFolder: NodeView): Promise<void> {
    const provisional = this.localNodes.get(operation.node_id);
    if (provisional === undefined) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const serverLocal = await this.localFromView(serverFolder, provisional.path);
    const children = [...this.localNodes.values()]
      .filter((node) => node.parentId === provisional.id)
      .map((node) => ({ ...node, parentId: serverFolder.id }));
    const queued = await this.store.queued();
    const replaced = queued.filter((candidate) => candidate.parent_id === provisional.id);
    const replacements = replaced.map((candidate) => ({
      ...candidate,
      op_id: newId(),
      parent_id: serverFolder.id,
    }));
    await this.store.mutate({
      admitNode: { nodeId: serverLocal.id, admission: operation.admission },
      putTreeNodes: [serverLocal, ...children],
      deleteNodeIds: [provisional.id],
      dequeueOpIds: [operation.op_id, ...replaced.map((candidate) => candidate.op_id)],
      enqueueOps: replacements,
    });
    this.deleteNode(provisional.id);
    this.applyNode(serverLocal);
    for (const child of children) this.applyNode(child);
  }

  private async keepBothEntries(
    operation: QueuedOp,
    serverNode: NodeView,
    afterAwait?: AwaitCheckpoint,
  ): Promise<void> {
    const local = this.localNodes.get(operation.node_id);
    if (local === undefined) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const allocation = operation.bindingConflict === undefined
      ? {
          path: await this.availableConflictPath(local.path, afterAwait),
          ordinal: undefined,
        }
      : await this.availableBindingConflictPath(operation.bindingConflict, afterAwait);
    afterAwait?.('conflict-tree-name-allocated');
    const renamed = allocation.path;
    const conflictCopy = { ...local, path: renamed, name: baseName(renamed) };
    const retry: QueuedOp = {
      ...operation,
      op_id: newId(),
      name: baseName(renamed),
      retryCount: 0,
      originPath: renamed,
      pendingNameTaken: {
        fromPath: local.path,
        serverNode: { ...serverNode },
        stage: 'rename-planned',
      },
    };
    if (operation.bindingConflict !== undefined && allocation.ordinal !== undefined) {
      retry.bindingConflict = { ...operation.bindingConflict, ordinal: allocation.ordinal };
    }
    await this.store.mutate({
      putTreeNodes: [conflictCopy],
      dequeueOpIds: [operation.op_id],
      enqueueOps: [retry],
    });
    this.applyNode(conflictCopy);
    afterAwait?.('conflict-tree-name-intent-recorded');
    await this.resumeNameTakenRecovery(retry, afterAwait);
    afterAwait?.('conflict-tree-name-recovery-complete');
  }

  private async resumeNameTakenRecovery(
    operation: QueuedOp,
    afterAwait?: AwaitCheckpoint,
  ): Promise<void> {
    let active = operation;
    let pending = requirePendingNameTaken(active);
    const local = this.localNodes.get(active.node_id);
    if (local === undefined) throw new Error(`Missing local note for name collision: ${active.node_id}`);

    if (pending.stage === 'rename-planned') {
      const source = await this.adapter.stat(pending.fromPath);
      afterAwait?.('conflict-tree-name-source-checked');
      const target = await this.adapter.stat(local.path);
      afterAwait?.('conflict-tree-name-target-checked');
      if (target === null) {
        if (source === null) throw new Error(`Could not recover conflict note: ${pending.fromPath}`);
        await this.renameProtected(pending.fromPath, local.path,
          local.kind === 'file' ? `name-taken:${active.op_id}` : undefined);
        afterAwait?.('conflict-tree-name-local-renamed');
      } else if (source !== null) {
        throw new Error(`Conflict-copy path became occupied: ${local.path}`);
      }

      const recorded: QueuedOp = {
        ...active,
        op_id: newId(),
        pendingNameTaken: { ...pending, stage: 'local-renamed' },
      };
      await this.updatePreservedPaths(pending.fromPath, local.path, {
        dequeueOpIds: [active.op_id],
        enqueueOps: [recorded],
      });
      afterAwait?.('conflict-tree-name-rename-recorded');
      active = recorded;
      pending = requirePendingNameTaken(active);
    }

    const placeholder = await this.adapter.stat(pending.fromPath);
    afterAwait?.('conflict-tree-name-placeholder-checked');
    if (placeholder === null) {
      await this.createRemoteEntry(pending.serverNode.kind, pending.fromPath);
      afterAwait?.('conflict-tree-name-placeholder-created');
    }
    const stats = await this.adapter.stat(pending.fromPath);
    afterAwait?.('conflict-tree-name-server-stat');
    if (stats === null && pending.serverNode.kind === 'note') {
      throw new Error(`Could not restore server note: ${pending.fromPath}`);
    }

    const serverLocal = await this.localFromView(pending.serverNode, pending.fromPath);
    const { pendingNameTaken: _pendingNameTaken, ...withoutPending } = active;
    const finalized: QueuedOp = { ...withoutPending, op_id: newId() };
    await this.store.mutate({
      putTreeNodes: [serverLocal],
      dequeueOpIds: [active.op_id],
      enqueueOps: [finalized],
      putPendingHooks: changedHooks(serverLocal),
    });
    if (serverLocal.kind === 'file') this.copiedFiles++;
    this.applyNode(serverLocal);
    afterAwait?.('conflict-tree-name-commit-recorded');
    await this.replayPendingHooks();
    afterAwait?.('conflict-tree-name-hook-replayed');
  }

  private async keepOperationConflictCopy(
    operation: QueuedOp,
    afterAwait?: AwaitCheckpoint,
  ): Promise<void> {
    const local = this.localNodes.get(operation.node_id);
    if (local === undefined) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const targetPath = await this.availableConflictPath(local.path, afterAwait);
    const moved = this.repathedNodes(local.path, targetPath).map((candidate) => candidate.id === local.id
      ? { ...candidate, name: baseName(targetPath) }
      : candidate);
    const recovery: QueuedOp = {
      op_id: newId(),
      type: 'rename',
      node_id: operation.node_id,
      name: baseName(targetPath),
      expected_revision: operation.expected_revision,
      retryCount: (operation.retryCount ?? 0) + 1,
      originPath: targetPath,
      pendingCollision: {
        fromPath: local.path,
        stage: 'rename-planned',
        ...(operation.type === 'move'
          ? { followupParentId: operation.parent_id ?? null }
          : {}),
      },
    };
    await this.store.mutate({
      putTreeNodes: moved,
      dequeueOpIds: [operation.op_id],
      enqueueOps: [recovery],
    });
    for (const candidate of moved) this.applyNode(candidate);
    await this.resumeOperationCollision(recovery, afterAwait);
  }

  private async resumeOperationCollision(
    operation: QueuedOp,
    afterAwait?: AwaitCheckpoint,
  ): Promise<void> {
    let active = operation;
    let pending = requirePendingCollision(active);
    const local = this.localNodes.get(active.node_id);
    if (local === undefined) throw new Error(`Missing local item for operation collision: ${active.node_id}`);

    if (pending.stage === 'rename-planned') {
      const source = await this.adapter.stat(pending.fromPath);
      afterAwait?.('operation-collision-source-checked');
      const target = await this.adapter.stat(local.path);
      afterAwait?.('operation-collision-target-checked');
      if (target === null) {
        if (source === null) throw new Error(`Could not recover local item: ${pending.fromPath}`);
        await this.renameProtected(pending.fromPath, local.path,
          local.kind === 'file' ? `name-taken:${active.op_id}` : undefined);
        afterAwait?.('operation-collision-local-renamed');
      } else if (source !== null) {
        throw new Error(`Conflict-copy path became occupied: ${local.path}`);
      }
      const recorded: QueuedOp = {
        ...active,
        op_id: newId(),
        pendingCollision: { ...pending, stage: 'local-renamed' },
      };
      await this.updatePreservedPaths(pending.fromPath, local.path, {
        dequeueOpIds: [active.op_id],
        enqueueOps: [recorded],
      });
      active = recorded;
      pending = requirePendingCollision(active);
    }

    const retry: QueuedOp = {
      op_id: newId(),
      type: 'rename',
      node_id: active.node_id,
      name: active.name,
      expected_revision: active.expected_revision,
      retryCount: active.retryCount,
      originPath: active.originPath,
    };
    const operations = [retry];
    if (pending.followupParentId !== undefined) {
      operations.push({
        op_id: newId(),
        type: 'move',
        node_id: active.node_id,
        parent_id: pending.followupParentId,
        retryCount: active.retryCount,
        originPath: active.originPath,
      });
    }
    await this.store.mutate({
      dequeueOpIds: [active.op_id],
      enqueueOps: operations,
    });
  }

  private async resolveRejectedPlacement(operation: QueuedOp, reason: string): Promise<void> {
    let server: NodeView | null = null;
    try {
      server = (await this.api.getTree(this.vaultId)).nodes
        .find((candidate) => candidate.id === operation.node_id) ?? null;
    } catch {
      this.scheduleRetry();
      throw new Error('Could not reconcile the rejected tree operation');
    }
    if (server !== null) {
      await this.resolveTerminalConflict(operation, server);
      return;
    }
    this.recordRefusal(operation, reason);
    const local = this.localNodes.get(operation.node_id);
    const path = operation.originPath ?? local?.path ?? operation.node_id;
    const status: UnsyncableRecord = {
      path,
      reason,
      nodeId: operation.node_id,
      kind: local?.kind ?? operation.kind ?? 'file',
    };
    await this.store.mutate({ dequeueOpIds: [operation.op_id], putUnsyncable: [status] });
    this.unsyncableByPath.set(status.path, status);
  }

  private async recreateMissingNode(operation: QueuedOp): Promise<void> {
    const missing = this.localNodes.get(operation.node_id);
    if (missing === undefined) {
      await this.store.mutate({ dequeueOpIds: [operation.op_id] });
      return;
    }
    const queued = await this.store.queued();
    const operationIndex = queued.findIndex((candidate) => candidate.op_id === operation.op_id);
    const laterDelete = operationIndex < 0 ? undefined : queued.slice(operationIndex + 1)
      .find((candidate) => candidate.node_id === missing.id && candidate.type === 'delete');
    if (laterDelete !== undefined || await this.adapter.stat(missing.path) === null) {
      const ids = this.subtreeIds(missing.id);
      const obsoleteIds = queued
        .filter((candidate) => ids.has(candidate.node_id) || candidate.parent_id !== undefined &&
          candidate.parent_id !== null && ids.has(candidate.parent_id))
        .map((candidate) => candidate.op_id);
      const hooks = [...ids].flatMap((id) => removedHooks(this.localNodes.get(id)));
      await this.store.mutate({
        deleteNodeIds: [...ids],
        dequeueOpIds: obsoleteIds,
        putPendingHooks: hooks,
      });
      for (const id of ids) this.deleteNode(id);
      await this.replayPendingHooks();
      return;
    }
    const replacement: LocalNode = {
      ...missing,
      id: newId(),
      revision: 1,
      syncedSha256: null,
      ...(missing.kind === 'file' ? { contentVersionId: null, contentSize: undefined } : {}),
    };
    const children = [...this.localNodes.values()]
      .filter((node) => node.parentId === missing.id)
      .map((node) => ({ ...node, parentId: replacement.id }));
    const obsolete = queued.filter((candidate) => candidate.node_id === missing.id ||
      candidate.parent_id === missing.id);
    const reparented = obsolete
      .filter((candidate) => candidate.node_id !== missing.id && candidate.parent_id === missing.id)
      .map((candidate) => ({ ...candidate, op_id: newId(), parent_id: replacement.id }));
    const create: QueuedOp = {
      op_id: newId(),
      type: 'create',
      node_id: replacement.id,
      parent_id: replacement.parentId,
      name: replacement.name,
      kind: replacement.kind,
      retryCount: 0,
      originPath: replacement.path,
    };
    const status: UnsyncableRecord = {
      path: replacement.path,
      reason: 'The server item was missing; the local item is being re-created',
      nodeId: replacement.id,
      kind: replacement.kind,
    };
    const hooks: PendingHook[] = [...createdHooks(replacement), ...removedHooks(missing)];
    await this.store.mutate({
      putTreeNodes: [replacement, ...children],
      deleteNodeIds: [missing.id],
      dequeueOpIds: obsolete.map((candidate) => candidate.op_id),
      enqueueOps: [create, ...reparented],
      putUnsyncable: [status],
      putPendingHooks: hooks,
    });
    this.deleteNode(missing.id);
    this.applyNode(replacement);
    for (const child of children) this.applyNode(child);
    this.unsyncableByPath.set(status.path, status);
    await this.replayPendingHooks();
  }

  private async availableConflictPath(
    path: string,
    afterAwait?: AwaitCheckpoint,
  ): Promise<string> {
    let counter = 1;
    while (true) {
      const candidate = conflictCopyPath(path, this.deviceName, counter);
      const available = await this.adapter.stat(candidate) === null;
      afterAwait?.('conflict-tree-name-candidate-checked');
      if (available) return candidate;
      counter++;
    }
  }

  private async availableBindingConflictPath(
    conflict: BindingConflictRetry,
    afterAwait?: AwaitCheckpoint,
  ): Promise<{ path: string; ordinal: number }> {
    const reserved = new Set(conflict.reservedPaths.map(pathKey));
    let ordinal = conflict.ordinal + 1;
    while (true) {
      const candidate = conflictCopyPath(conflict.sourcePath, conflict.deviceLabel, ordinal);
      const available = !reserved.has(pathKey(candidate)) && await this.adapter.stat(candidate) === null;
      afterAwait?.('conflict-tree-name-candidate-checked');
      if (available) {
        return { path: candidate, ordinal };
      }
      ordinal++;
    }
  }

  private async drainDeferred(): Promise<void> {
    while (true) {
      const queued = await this.store.queued();
      const blockedIds = new Set(queued.map((operation) => operation.node_id));
      const blockedPaths = this.queuedPaths(queued);
      const heldNodes = new Set<string>();
      const records = await this.store.deferred();
      for (const record of records) {
        if (this.disposed || !this.accessReady()) return;
        const event = record.event;
        if (event.node?.mount != null) {
          await this.applyMount(event.node, record.key);
          continue;
        }
        const local = this.localNodes.get(event.node_id);
        if (local !== undefined && this.belowMount(local.path, local.id)) continue;
        const eventPath = event.node === null ? null : this.pathForNode(event.node);
        const blocked = blockedIds.has(event.node_id) || heldNodes.has(event.node_id) ||
          eventPath !== null && blockedPaths.has(pathIdentity(eventPath));
        if (blocked) {
          heldNodes.add(event.node_id);
          continue;
        }
        await this.applyDeferred(record);
      }
      if ((await this.store.deferred()).length >= records.length) return;
    }
  }

  private async applyDeferred(record: DeferredRemote): Promise<void> {
    const { event } = record;
    if (event.kind === 'node.upsert' || event.kind === 'root.mounted') {
      if (event.node === null) {
        await this.store.mutate({ deleteDeferredKeys: [record.key] });
      } else {
        await this.applyUpsert(event.node, record.key);
      }
      return;
    }
    if (event.kind === 'node.removed') {
      const removalIds = await this.removeTrackedEntries(event.node_id);
      await this.commitRemoval(event.node_id, undefined, true, record.key, removalIds);
      return;
    }
    await this.store.mutate({
      deleteDeferredKeys: [record.key],
      putPendingHooks: [{ kind: 'noteChangedRemotely', nodeId: event.node_id }],
    });
    await this.replayPendingHooks();
  }

  private async hasMoveSource(path: string): Promise<boolean> {
    const present = await this.adapter.pathExists(path);
    if (present !== (this.adapter.loadedKind(path) !== null)) throw new Error(`Waiting for vault index: ${path}`);
    return present;
  }

  private async applyUpsert(
    node: NodeView,
    deferredKey?: string,
    force = false,
    relist?: { entryPaths: Map<string, 'file' | 'folder'>; snapshot: TreeSnapshot },
    adoptedSha256?: string,
  ): Promise<void> {
    if (node.mount !== null) { await this.applyMount(node, deferredKey); return; }
    const existing = this.localNodes.get(node.id);
    const fileContentChanged = node.kind === 'file' &&
      ((node.content?.version_id ?? null) !== (existing?.contentVersionId ?? null) ||
        node.content?.thumbnail !== existing?.contentThumbnail ||
        !incomingMatches(node.incoming, existing?.incoming));
    if (!force && existing !== undefined &&
        (node.revision < existing.revision || node.revision === existing.revision && !fileContentChanged)) {
      if (deferredKey !== undefined) await this.store.mutate({ deleteDeferredKeys: [deferredKey] });
      return;
    }
    const desiredPath = this.pathForNode(node);
    if (desiredPath === null) return;
    if (this.belowMount(desiredPath, node.id)) return;
    const knownPaths = relist?.entryPaths;
    let repathed: LocalNode[] = [];
    let movedFrom: string | undefined;
    let contentMissing = false;
    let linkedFile = false;
    let uploadAdoptedFile = false;
    const moving = existing !== undefined && existing.path !== desiredPath;
    let occupied = knownPaths?.has(desiredPath) ?? await this.adapter.stat(desiredPath) !== null;
    if (moving) {
      const sourceExists = await this.hasMoveSource(existing.path);
      // A relist and the loaded index can both miss a physical occupant.
      occupied ||= await this.adapter.pathExists(desiredPath);
      if (sourceExists && (!occupied || nameKey(existing.path) === nameKey(desiredPath))) {
        await this.renameProtected(existing.path, desiredPath);
        movedFrom = existing.path;
        occupied = true;
        for (const [path, kind] of [...(knownPaths ?? [])]) {
          if (path === existing.path || path.startsWith(`${existing.path}/`)) {
            knownPaths?.delete(path);
            knownPaths?.set(`${desiredPath}${path.slice(existing.path.length)}`, kind);
          }
        }
      } else if (sourceExists && !this.roleGate?.restoring) {
        return;
      } else if (!sourceExists && occupied) {
        // Only an observed rename carries ownership. A removal can arrive
        // before even an in-flight download gets to verify its write.
        if (node.kind !== 'file' || this.index.byPath(desiredPath) !== null ||
            await (this.adapter.exactKind?.(desiredPath) ?? exactKind(this.adapter, desiredPath)) !== 'file' ||
            this.adapter.loadedKind(desiredPath) !== 'file' || this.roleGate?.role() === 'viewer') {
          throw new Error(`Unverified remote move destination: ${desiredPath}`);
        }
        await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey, { localOnly: true, snapshot: relist?.snapshot });
        return;
      }
      repathed = this.repathedNodes(existing.path, desiredPath)
        .filter((candidate) => candidate.id !== existing.id);
    }
    const kind = node.kind === 'folder' ? 'folder' : 'file';
    if (occupied && this.roleGate?.role() === 'viewer') {
      const folder = knownPaths ? knownPaths.get(desiredPath) === 'folder'
        : (await this.adapter.listPath(parentPath(desiredPath))).folders.includes(desiredPath);
      if (!folder && existing === undefined && this.roleGate.restoring) {
        const id = this.index.byPath(desiredPath);
        const tracked = id === null ? undefined : this.localNodes.get(id);
        const row = tracked ?? this.unsyncableByPath.get(desiredPath);
        const retained = row && await this.roleGate.retainedFileAdmission(row,
          await this.adapter.stat(desiredPath), this.maxFileBytes());
        if (retained) {
          await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey,
            { ...retained, tracked, snapshot: relist?.snapshot });
          return;
        }
      }
      if (folder !== (kind === 'folder')) {
        await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey);
        return;
      }
    }
    if (!occupied) {
      const created = moving && node.kind === 'folder' ? await this.adapter.createFolderExclusive(desiredPath)
        : await this.createRemoteEntry(node.kind, desiredPath);
      if (!created && moving) throw new Error(`Remote move destination became occupied: ${desiredPath}`);
      if (!created && existing === undefined) {
        // An entry appeared after the inventory.
        await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey);
        return;
      }
      contentMissing = node.kind === 'note';
      knownPaths?.set(desiredPath, kind);
    } else if (existing === undefined) {
      // Stop kept this empty occupant. Rebinding may place the server file
      // beside it but must never publish the orphan as a conflict copy.
      if (node.kind === 'file' && this.unsyncableByPath.get(desiredPath)?.placeholderArtifact) {
        await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey, { localOnly: true, snapshot: relist?.snapshot });
        return;
      }
      linkedFile = node.kind === 'file' && this.index.byPath(desiredPath) === null;
      if (node.kind === 'note' && adoptedSha256 === undefined || linkedFile && !await this.canLinkFile(node, desiredPath)) {
        await this.preserveRemoteCreateConflict(node, desiredPath, deferredKey);
        return;
      }
      uploadAdoptedFile = linkedFile && node.content === null;
    }
    const local = await this.localFromView(node, desiredPath);
    if (moving && !occupied && node.kind === 'file' && await this.adapter.pathExists(desiredPath)) {
      throw new Error(`Remote move destination became occupied: ${desiredPath}`);
    }
    const previousHash = existing?.syncedSha256 ?? adoptedSha256 ?? null;
    const hooks: PendingHook[] = node.kind === 'file'
      ? uploadAdoptedFile ? createdHooks(local)
        : existing === undefined || fileContentChanged ? changedHooks(local) : []
      : node.kind === 'note' && (contentMissing || node.text_sha256 !== previousHash)
        ? changedHooks(local) : [];
    const mutation: TreeMutation = { putTreeNodes: [local, ...repathed], putPendingHooks: hooks };
    if (deferredKey !== undefined) mutation.deleteDeferredKeys = [deferredKey];
    await this.updatePreservedPaths(movedFrom, desiredPath, mutation);
    if (linkedFile) this.linkedFiles++;
    this.applyNode(local);
    for (const descendant of repathed) this.applyNode(descendant);
    for (const descendant of repathed) {
      if (descendant.mount != null) await this.host?.mountPathChanged?.(descendant.mount.rootId);
    }
    this.removedHooks.delete(node.id);
    if (hooks.length > 0) await this.replayPendingHooks();
  }

  private async applyMount(node: NodeView, deferredKey?: string): Promise<void> {
    if (node.mount === null) return;
    const unsyncable = await this.store.unsyncable();
    const existing = this.localNodes.get(node.id);
    const queued = (await this.store.queued()).some((operation) => operation.node_id === node.id);
    const path = existing !== undefined && (node.revision < existing.revision || queued)
      ? existing.path : this.pathForNode(node);
    if (path === null) return;
    let movedFrom: string | undefined;
    if (existing !== undefined && existing.path !== path) {
      if (await this.hasMoveSource(existing.path)) {
        if (await this.adapter.pathExists(path) && pathKey(path) !== pathKey(existing.path)) return;
        await this.renameProtected(existing.path, path);
        movedFrom = existing.path;
      } else if (await this.adapter.pathExists(path) || this.adapter.loadedKind(path) !== null) {
        throw new Error(`Unverified remote move destination: ${path}`);
      }
    }
    const updated = existing !== undefined && (node.revision < existing.revision || queued)
      ? { ...existing, mount: node.mount } : { ...await this.localFromView(node, path), mount: node.mount };
    // Capture ownership before publishing the mount, without reserving its old
    // path for future local creates or remote upserts.
    const local = retainMountNodes(updated, existing, this.localNodes, unsyncable);
    // Commit the boundary before publishing it or starting any nested producer.
    await this.updatePreservedPaths(movedFrom, path, { putTreeNodes: [local] });
    this.applyNode(local);
    await this.announceMount(local);
    await this.host?.mountPathChanged?.(node.mount.rootId);
    if (node.mount.kind === 'folder' && await this.adapter.stat(path) === null) await this.adapter.createFolder(path);
    if (deferredKey !== undefined) await this.store.mutate({ deleteDeferredKeys: [deferredKey] });
  }

  /** A moved receipt may arrive before the mounted feed event. Do not relist
   * recursively from flush; install just the authoritative mount boundary. */
  async discoverMovedRoot(rootId: string): Promise<void> {
    const snapshot = await this.api.getTree(this.vaultId);
    const mount = snapshot.nodes.find((node) => node.mount?.rootId === rootId);
    if (mount !== undefined) await this.applyMount(mount);
  }

  private async canLinkFile(node: NodeView, path: string): Promise<boolean> {
    if (node.content === null) return true;
    const stats = await this.adapter.stat(path);
    if (stats === null || stats.size > this.maxFileBytes() || stats.size !== node.content.size) return false;
    return await sha256Bytes(await this.adapter.readBinary(path)) === node.content.sha256;
  }

  private async preserveRemoteCreateConflict(
    node: NodeView,
    path: string,
    deferredKey?: string,
    { localOnly, admission, sha256, tracked, snapshot }: RemoteConflictOptions = {},
  ): Promise<string> {
    if (this.roleGate?.role() === 'viewer' && !admission) {
      await this.roleGate.discard(path);
      if (await this.adapter.pathExists(path)) throw new Error('Shared path is occupied');
      await this.applyUpsert(node, deferredKey, true);
      return path;
    }
    const reservedPaths = [...this.localNodes.values()].map((local) => local.path);
    const reserved = new Set(reservedPaths.map(pathKey));
    // A later sibling in this relist may already own the first conflict name.
    for (const sibling of snapshot?.nodes ?? []) {
      if (sibling.parent_id !== node.parent_id) continue;
      const siblingPath = this.pathForNode(sibling);
      if (siblingPath !== null) reserved.add(pathKey(siblingPath));
    }
    let ordinal = 1;
    let conflictPath = conflictCopyPath(path, this.deviceName, ordinal);
    while (reserved.has(pathKey(conflictPath)) || await this.adapter.stat(conflictPath) !== null) {
      ordinal++;
      conflictPath = conflictCopyPath(path, this.deviceName, ordinal);
    }
    const journal: BindingJournalEntry = {
      id: `${this.vaultId}:remote:${node.id}`,
      vaultId: this.vaultId,
      action: 'remote',
      stage: 'planned',
      path,
      nodeId: node.id,
      kind: tracked?.kind ?? (admission ? 'file' : node.kind),
      node: { ...node },
      conflictPath,
      conflictNodeId: tracked?.id ?? newId(),
      ...(admission && { admission, sha256 }),
      ...(localOnly ? { localOnly: true } : {}),
      deviceLabel: this.deviceName,
      reservedPaths,
      ordinal,
      ...(deferredKey === undefined ? {} : { deferredKey }),
    };
    await this.store.mutate({ putBindingJournal: [journal] });
    await this.resumeRemoteConflict(journal);
    return conflictPath;
  }

  private async resumeRemoteConflicts(): Promise<void> {
    const journals = (await this.store.bindingJournal())
      .filter((journal) => journal.vaultId === this.vaultId && journal.action === 'remote');
    for (const journal of journals) {
      if (journal.pendingFileRename) this.expectedFileRenames.set(journal.id, journal);
    }
    for (const journal of journals) {
      if (!journal.pendingFileRename) await this.resumeRemoteConflict(journal);
    }
  }

  private async resumeRemoteConflict(initial: BindingJournalEntry): Promise<void> {
    let journal = requireRemoteConflict(initial);
    if (journal.stage === 'planned') {
      const source = await this.adapter.stat(journal.path);
      const target = await this.adapter.stat(journal.conflictPath);
      if (target === null) {
        // A failed rename may have left the original path open to a viewer replacement.
        const row = this.unsyncableByPath.get(journal.path);
        if (this.roleGate?.restoring && row?.disk && !await this.roleGate.retainedFileAdmission(row, source)) {
          await this.store.mutate({ deleteBindingJournalIds: [journal.id] });
          await this.applyUpsert(journal.node, journal.deferredKey, true);
          return;
        }
        if (source === null) throw new Error(`Could not recover occupied local item: ${journal.node.id}`);
        const receipt = journal.kind === 'file' ? `${journal.id}:rename:${journal.conflictNodeId}` : undefined;
        await this.renameProtected(journal.path, journal.conflictPath, receipt, this.roleGate?.restoring);
      } else if (source !== null) {
        throw new Error(`Conflict-copy path became occupied: ${journal.conflictPath}`);
      }
      journal = requireRemoteConflict({ ...journal, stage: 'local-renamed' });
      await this.updatePreservedPaths(journal.path, journal.conflictPath, { putBindingJournal: [journal] });
    }

    const tracked = this.localNodes.get(journal.conflictNodeId);
    const recovery = journal.admission && !journal.localOnly && this.roleGate?.restoring ? this.roleGate : undefined;
    if (recovery && tracked) {
      const target = await this.adapter.stat(journal.conflictPath);
      if (!journal.sha256 || !target || target.size > this.maxFileBytes() ||
          await recovery.admissionHash(journal.conflictPath, target) !== journal.sha256) {
        throw new Error('Conflict-copy attachment changed during recovery');
      }
    }
    if (journal.stage === 'local-renamed') {
      let moved: UnsyncableRecord | undefined;
      if (journal.localOnly) {
        const record: UnsyncableRecord = {
          path: journal.conflictPath, nodeId: journal.conflictNodeId, kind: 'file', reason: 'preserved-local',
          ...(this.unsyncableByPath.get(journal.conflictPath)?.placeholderArtifact && { placeholderArtifact: true }),
        };
        await this.store.mutate({ putUnsyncable: [record] });
        this.unsyncableByPath.set(record.path, record);
      } else if (tracked?.path === journal.path) {
        await this.renameLocal({ type: 'rename', kind: 'file', oldPath: journal.path, path: journal.conflictPath },
          journal.admission, journal.sha256);
      } else if (recovery && !tracked) {
        // Move only the original receipt. Even if the limit rose, the viewer
        // sweep must verify the destination before writable adoption can run.
        const source = this.unsyncableByPath.get(journal.path);
        if (source?.reason !== 'too-large' || !journal.sha256 || source.disk?.sha256 !== journal.sha256) {
          throw new Error('Missing conflict-copy admission');
        }
        // The rename can restamp the file, and adoption skips the copy while its
        // echo is in flight. Restamp here only for the same proven bytes.
        const target = await this.adapter.stat(journal.conflictPath, true);
        const disk = target && target.size === source.disk?.size && target.mtime !== source.disk.mtime &&
          await recovery.tryAdmissionHash(journal.conflictPath, target) === journal.sha256
          ? { ...target, sha256: journal.sha256 } : source.disk;
        moved = { ...source, nodeId: journal.conflictNodeId, path: journal.conflictPath, disk };
      } else if (!tracked) {
        const linked = await this.createLocal(journal.conflictPath, journal.kind, {
          nodeId: journal.conflictNodeId, admission: journal.admission,
          previousUnsyncablePath: this.unsyncableByPath.get(journal.path)?.reason === 'too-large' ? journal.path : undefined,
        });
        if (linked === null && this.unsyncableByPath.get(journal.conflictPath)?.reason !== 'too-large') {
          throw new Error(`Could not preserve occupied local item: ${journal.node.id}`);
        }
      }
      journal = requireRemoteConflict({ ...journal, stage: 'conflict-linked' });
      await this.store.mutate({ putBindingJournal: [journal],
        ...(moved && { putUnsyncable: [moved], deleteUnsyncablePaths: [journal.path] }),
      });
      if (moved) {
        this.unsyncableByPath.delete(journal.path);
        this.unsyncableByPath.set(moved.path, moved);
      }
    }

    if (journal.stage === 'conflict-linked') {
      if (await this.adapter.stat(journal.path) === null) {
        await this.createRemoteEntry(journal.node.kind, journal.path);
      }
      const local = await this.localFromView(journal.node, journal.path);
      if (journal.localOnly && journal.node.kind === 'file' && await this.adapter.pathExists(journal.path)) {
        throw new Error(`Conflict source became occupied: ${journal.path}`);
      }
      await this.store.mutate({
        putTreeNodes: [local],
        deleteBindingJournalIds: [journal.id],
        deleteDeferredKeys: journal.deferredKey === undefined ? [] : [journal.deferredKey],
        putPendingHooks: changedHooks(local),
      });
      if (local.kind === 'file') this.copiedFiles++;
      this.applyNode(local);
      this.removedHooks.delete(local.id);
      await this.replayPendingHooks();
    }
  }

  private async consumeExpectedFileRename(from: string, to: string): Promise<boolean> {
    const receipt = [...this.expectedFileRenames.values()]
      .find((entry) => entry.path === from && entry.conflictPath === to);
    if (receipt === undefined) return false;
    this.expectedFileRenames.delete(receipt.id);
    try {
      await this.store.mutate({ deleteBindingJournalIds: [receipt.id] });
    } catch (error) {
      this.expectedFileRenames.set(receipt.id, receipt);
      throw error;
    }
    return true;
  }

  private async renameFileWithReceipt(id: string, from: string, to: string): Promise<void> {
    // A separate row lets recovery advance/delete the work journal without restoring a
    // consumed event or forgetting an event that arrives after the work has completed.
    const receipt: BindingJournalEntry = {
      id,
      vaultId: this.vaultId,
      action: 'remote', stage: 'done', kind: 'file',
      path: from, conflictPath: to,
      pendingFileRename: true,
    };
    await this.store.mutate({ putBindingJournal: [receipt] });
    this.expectedFileRenames.set(receipt.id, receipt);
    // Keep the receipt on failure: rename may have reached disk before rejecting.
    await this.adapter.rename(from, to);
  }

  private async removeTrackedEntries(nodeId: string, claimed?: ReadonlySet<string>): Promise<Set<string>> {
    const ids = this.subtreeIds(nodeId);
    // Unsent creates belong to local edits, not to the remotely removed tree.
    for (const operation of await this.store.queued()) {
      if (operation.type === 'create') {
        for (const id of this.subtreeIds(operation.node_id)) ids.delete(id);
      }
    }
    const nodes = [...ids]
      .map((id) => this.localNodes.get(id))
      .filter((node): node is LocalNode => node !== undefined);
    const mode = (this.roleGate?.role() ?? 'owner') === 'owner' ? 'trash' : 'permanent';
    // A displaced ID still needs metadata and hook retirement. Neither an
    // old path string nor a fresh sample of its new occupant conveys ownership.
    const owns = (node: LocalNode) => this.index.byPath(node.path) === node.id && !claimed?.has(pathKey(node.path));
    const checkpoint: RemovalCheckpoint = async (id, state) => {
      const marked = { ...this.localNodes.get(id)! };
      if (!owns(marked) || marked.removalProtected || (state === 'attempt' && (this.disposed || marked.removalAttempted))) {
        throw new Error('Unverified child removal');
      }
      delete marked.removalAttempted;
      if (state === 'attempt') marked.removalAttempted = true;
      if (state === 'protect') marked.removalProtected = true;
      const save = () => this.store.mutate({ putTreeNodes: [marked] });
      try { await save(); }
      catch (error) {
        if (state !== 'protect') throw error;
        // A transient abort must not turn the replacement into the next baseline.
        // Keep the veto in memory even if the idempotent protection write fails again.
        this.localNodes.set(id, marked);
        await save();
        return;
      }
      this.localNodes.set(id, marked);
      if (state === 'attempt' && this.disposed) throw new Error('Tree synchronization was disposed');
    };
    await removeSyncedEntries(this.adapter, ownedTreeNodes(nodes).filter(owns), mode, (id, initial) => {
      const node = this.localNodes.get(id)!;
      if (node.kind !== 'file') return this.docs.beforeRemoteRemoval?.(id, mode) ?? Promise.resolve();
      return initial
        ? this.files.beforeRemoteRemoval(id, mode, initial)
        : this.files.beforeRemoteRemoval(id, mode);
    }, async (id) => {
      // Only the final commit consumes the parent's deferred event. A later
      // failure must never let its replay target a cleared child path again.
      if (id === nodeId) return;
      await this.commitRemoval(id, undefined, this.localNodes.get(id)?.kind !== 'folder', undefined, new Set([id]));
      ids.delete(id);
    }, checkpoint, this.byteBudget, owns);
    return ids;
  }

  private async commitRemoval(
    nodeId: string,
    opId?: string,
    notify = false,
    deferredKey?: string,
    removalIds?: ReadonlySet<string>,
  ): Promise<void> {
    const ids = removalIds ?? this.subtreeIds(nodeId);
    const recreated = new Map<string, LocalNode>();
    const survivingParent = (parentId: string | null): string | null => {
      if (parentId === null || !ids.has(parentId)) return parentId;
      const existing = recreated.get(parentId);
      if (existing !== undefined) return existing.id;
      const removed = this.localNodes.get(parentId);
      if (removed?.kind !== 'folder') throw new Error(`Cannot recreate removed parent: ${parentId}`);
      const parent = survivingParent(removed.parentId);
      const replacement: LocalNode = { ...removed, id: newId(), parentId: parent, revision: 1, syncedSha256: null };
      recreated.set(parentId, replacement);
      return replacement.id;
    };
    const retained = [...this.localNodes.values()]
      .filter((node) => !ids.has(node.id) && node.parentId !== null && ids.has(node.parentId))
      .map((node) => ({ ...node, parentId: survivingParent(node.parentId) }));
    const queued = await this.store.queued();
    const obsolete = queued.filter((operation) => operation.op_id === opId || ids.has(operation.node_id));
    const dependentIds = new Set(retained.map((node) => node.id));
    for (const operation of queued) {
      if (operation.parent_id != null && ids.has(operation.parent_id)) dependentIds.add(operation.node_id);
    }
    const remaining = queued.filter((operation) => !obsolete.includes(operation));
    // Re-enqueue the whole dependency chain: a later ancestor removal can replace a
    // queued parent's create even when its child's parent ID has not changed.
    // Include every operation on each dependent node, preserving their queue order.
    let previousSize = 0;
    while (previousSize !== dependentIds.size) {
      previousSize = dependentIds.size;
      for (const operation of remaining) {
        if (operation.parent_id != null && dependentIds.has(operation.parent_id)) {
          dependentIds.add(operation.node_id);
        }
      }
    }
    const dependent = remaining.filter((operation) => dependentIds.has(operation.node_id));
    const replacements = dependent.map((operation) => ({
      ...operation, op_id: newId(),
      ...(operation.parent_id == null ? {} : { parent_id: survivingParent(operation.parent_id) }),
    }));
    const creates: QueuedOp[] = [...recreated.values()].map((node) => ({
      op_id: newId(), type: 'create', node_id: node.id, parent_id: node.parentId,
      name: node.name, kind: node.kind, retryCount: 0, originPath: node.path,
    }));
    const hooks: PendingHook[] = [];
    for (const id of ids) {
      const local = this.localNodes.get(id);
      if (notify && !this.removedHooks.has(id)) {
        hooks.push(...removedHooks(local));
      }
    }
    if (notify && !this.removedHooks.has(nodeId) && !hooks.some((hook) => hook.nodeId === nodeId)) {
      hooks.push({ kind: 'noteRemoved', nodeId });
    }
    await this.store.mutate({
      putTreeNodes: [...recreated.values(), ...retained],
      deleteNodeIds: [...ids],
      dequeueOpIds: [...obsolete, ...dependent].map((operation) => operation.op_id),
      enqueueOps: [...creates, ...replacements],
      deleteDeferredKeys: deferredKey === undefined ? [] : [deferredKey],
      putPendingHooks: hooks,
    });
    for (const id of ids) {
      this.deleteNode(id);
    }
    for (const node of [...recreated.values(), ...retained]) this.applyNode(node);
    for (const hook of hooks) this.removedHooks.add(hook.nodeId);
    await this.replayPendingHooks();
  }

  private replayPendingHooks(): Promise<void> {
    if (this.replayingHooks !== null) return this.replayingHooks;
    this.replayingHooks = this.runPendingHooks().finally(() => {
      this.replayingHooks = null;
    });
    return this.replayingHooks;
  }

  private async runPendingHooks(): Promise<void> {
    try {
      while (true) {
        const hooks = (await this.store.pendingHooks()).filter((hook) => {
          if (this.roleGate?.restoring && this.roleGate.retainedNodeIds.has(hook.nodeId)) return false;
          const node = this.localNodes.get(hook.nodeId);
          return node === undefined || node.mount == null && !this.belowMount(node.path, node.id);
        });
        if (hooks.length === 0) return;
        let progressed = false;
        for (const hook of hooks) {
          // A retiring runtime can still commit an admitted change. Leave
          // its hooks for the next manager instead of acknowledging a no-op.
          if (this.disposed || !this.accessReady()) return;
          // A create hook is the last durable evidence of bytes that were
          // never captured. Keep it through a top deletion and service siblings.
          if (this.topDeleted?.() && (hook.kind === 'fileCreatedLocally' || hook.kind === 'noteCreatedLocally')) {
            const node = this.localNodes.get(hook.nodeId);
            if (node && !await this.adapter.pathExists(node.path) &&
              (node.kind === 'file' || !(await this.store.updates(node.id)).length)) continue;
          }
          if (hook.kind === 'noteCreatedLocally') {
            await this.docs.noteCreatedLocally(hook.nodeId);
          } else if (hook.kind === 'noteChangedRemotely') {
            await this.docs.noteChangedRemotely([hook.nodeId]);
          } else if (hook.kind === 'upload') {
            await this.docs.upload(hook.nodeId);
          } else if (hook.kind === 'fileCreatedLocally') {
            await this.files.fileCreatedLocally(hook.nodeId);
          } else if (hook.kind === 'fileContentChanged') {
            await this.files.fileContentChanged(hook.nodeId);
          } else if (hook.kind === 'fileRemoved') {
            this.removedHooks.add(hook.nodeId);
            await this.files.fileRemoved(hook.nodeId);
          } else {
            this.removedHooks.add(hook.nodeId);
            await this.docs.noteRemoved(hook.nodeId);
          }
          if (this.disposed) return;
          await this.store.mutate({ deletePendingHooks: [hook] });
          progressed = true;
        }
        if (!progressed) return;
      }
    } catch (error) {
      this.scheduleRetry();
      throw error;
    }
  }

  private subtreeIds(nodeId: string): Set<string> {
    const ids = new Set([nodeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of this.localNodes.values()) {
        if (node.parentId !== null && ids.has(node.parentId) && !ids.has(node.id)) {
          ids.add(node.id);
          changed = true;
        }
      }
    }
    return ids;
  }

  private async ensureServerPlacement(
    local: LocalNode | undefined,
    server: NodeView,
    serverPath: string,
  ): Promise<string | undefined> {
    if (local !== undefined && local.path !== serverPath && await this.adapter.stat(local.path) !== null) {
      if (await this.adapter.stat(serverPath) === null || nameKey(local.path) === nameKey(serverPath)) {
        await this.renameProtected(local.path, serverPath);
        return local.path;
      }
    }
    if (await this.adapter.stat(serverPath) === null) await this.createRemoteEntry(server.kind, serverPath);
    else if (local !== undefined && local.path !== serverPath && await this.adapter.stat(local.path) === null) {
      return local.path;
    }
    return undefined;
  }

  /**
   * Every remote note reaches disk through exclusive creation, so an entry that appeared after
   * the caller's inventory is never replaced; false reports it. A new node then takes the
   * occupied-path policy; a tracked note's changed hook merges it, or reverts it for a viewer.
   */
  private async createRemoteEntry(kind: NodeKind, path: string): Promise<boolean> {
    if (kind === 'folder') {
      await this.adapter.createFolder(path);
      return true;
    }
    return kind !== 'note' || await this.adapter.createEmptyFile(path);
  }

  private async localFromView(node: NodeView, path: string): Promise<LocalNode> {
    const stats = await this.adapter.stat(path);
    const current = this.localNodes.get(node.id);
    return {
      id: node.id,
      parentId: node.parent_id,
      name: node.name,
      kind: node.kind,
      revision: node.revision,
      path,
      ...(node.mount == null ? {} : { mount: node.mount }),
      syncedSha256: node.kind === 'file' ? node.content?.sha256 ?? null : node.text_sha256,
      ...(node.kind === 'file' ? {
        contentVersionId: node.content?.version_id ?? null,
        ...(node.content === null ? {} : {
          contentSize: node.content.size,
          contentSeq: node.content.seq,
          ...(node.content.thumbnail === undefined ? {} : { contentThumbnail: node.content.thumbnail }),
        }),
        ...(node.incoming === undefined ? {} : { incoming: localIncoming(node.incoming) }),
      } : {}),
      mtime: stats?.mtime ?? current?.mtime ?? 0,
      size: stats?.size ?? current?.size ?? 0,
      ...(current?.diskBaseline === undefined ? {} : { diskBaseline: current.diskBaseline }),
      ...(current?.recoverySha256 && { recoverySha256: current.recoverySha256 }),
    };
  }

  private applyNode(node: LocalNode): void {
    node = withNewestFileContent(node, this.localNodes.get(node.id));
    this.localNodes.set(node.id, node);
    if (node.mount != null) this.mounts.set(node.id, node);
    else this.mounts.delete(node.id);
    if (this.belowMount(node.path, node.id)) this.index.delete(node.id);
    else this.index.set(node.id, node.path);
    // Handed-over source paths may now be reused by different parent node ids.
    for (const id of node.mountRetainedNodeIds ?? []) this.index.delete(id);
  }

  private deleteNode(id: string): void {
    this.refusals.delete(id);
    this.mounts.delete(id);
    this.localNodes.delete(id);
    this.index.delete(id);
  }

  private repathedNodes(from: string, to: string): LocalNode[] {
    return [...this.localNodes.values()]
      .filter((node) => node.path === from || node.path.startsWith(`${from}/`))
      .filter((node) => !this.belowMount(node.path, node.id))
      .sort((left, right) => left.path.length - right.path.length)
      .map((node) => ({ ...node, path: `${to}${node.path.slice(from.length)}` }));
  }

  private pathForNode(node: NodeView): string | null {
    const parent = node.parent_id === null ? '' : this.index.byId(node.parent_id);
    if (parent === null) return null;
    return childPath(parent, node.name);
  }

  private parentId(path: string): string | null {
    const parent = parentPath(path);
    return parent === '' ? null : this.index.byPath(parent);
  }

  private intentPath(operation: QueuedOp): string | null {
    const local = this.localNodes.get(operation.node_id);
    if (local === undefined) return operation.originPath ?? null;
    if (operation.type === 'create') return local.path;
    if (operation.type === 'rename' && operation.name !== undefined && operation.name !== null) {
      return childPath(parentPath(local.path), operation.name);
    }
    if (operation.type === 'move') {
      const parent = operation.parent_id === null || operation.parent_id === undefined
        ? ''
        : this.index.byId(operation.parent_id);
      return parent === null ? null : childPath(parent, local.name);
    }
    return local.path;
  }

  private queuedPaths(queued: readonly QueuedOp[]): Set<string> {
    return new Set(queued.flatMap((operation) => {
      const path = this.intentPath(operation);
      return path === null ? [] : [pathIdentity(path)];
    }));
  }

  private snapshotNodeBlocked(
    node: NodeView,
    snapshot: ReadonlyMap<string, NodeView>,
    queuedIds: ReadonlySet<string>,
  ): boolean {
    let current: NodeView | undefined = node;
    const seen = new Set<string>();
    while (current !== undefined && !seen.has(current.id)) {
      if (queuedIds.has(current.id)) return true;
      seen.add(current.id);
      current = current.parent_id === null ? undefined : snapshot.get(current.parent_id);
    }
    return false;
  }

  private unsyncableAt(path: string): UnsyncableRecord | null {
    const identity = pathIdentity(path);
    return [...this.unsyncableByPath.values()].find((record) =>
      (record.reason === 'invalid_name' || record.reason === 'preserved-local') && pathIdentity(record.path) === identity) ?? null;
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== null) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.runChange(() => this.flush()).catch(() => undefined);
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryMs = INITIAL_RETRY_MS;
  }
}

/** Persisted handed-over rows remain available to adoption, not parent producers. */
export function ownedTreeNodes(nodes: LocalNode[]): LocalNode[] {
  const mounts = new Map(nodes.filter((node) => node.mount != null).map((node) => [node.id, node]));
  if (mounts.size === 0) return nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return nodes.filter((node) => node.mount == null && !belowMount(node.path, node.id, byId, mounts));
}

/** The parent submits mutations of the mount itself, never its contents. */
export function ownsTreeOperation(op: QueuedOp, nodes: ReadonlyMap<string, LocalNode>,
  mounts: ReadonlyMap<string, LocalNode>): boolean {
  const node = nodes.get(op.node_id);
  const parent = op.parent_id == null ? undefined : nodes.get(op.parent_id);
  return !(node && belowMount(node.path, node.id, nodes, mounts)) &&
    !(parent && (mounts.has(parent.id) || belowMount(parent.path, parent.id, nodes, mounts)));
}

export function belowMount(path: string, nodeId: string | undefined, nodes: ReadonlyMap<string, LocalNode>,
  mounts: ReadonlyMap<string, Pick<LocalNode, 'id' | 'path' | 'mountRetainedNodeIds'>>): boolean {
  if (mounts.size === 0) return false;
  let ancestor = nodeId === undefined ? undefined : nodes.get(nodeId)?.parentId;
  const seen = new Set<string>();
  while (ancestor != null && !seen.has(ancestor)) {
    seen.add(ancestor);
    if (mounts.has(ancestor)) return true;
    ancestor = nodes.get(ancestor)?.parentId;
  }
  const key = nameKey(path);
  return [...mounts.values()].some((node) => node.id !== nodeId &&
    (nodeId !== undefined && node.mountRetainedNodeIds?.includes(nodeId) ||
      key === nameKey(node.path) || key.startsWith(`${nameKey(node.path)}/`)));
}

/** Only discovery may use a historical path, against the records already present. */
function retainMountNodes(node: LocalNode, previous: LocalNode | undefined,
  nodes: ReadonlyMap<string, LocalNode>, unsyncable: readonly UnsyncableRecord[]): LocalNode {
  const sourcePath = previous?.mountSourcePath ?? previous?.path ?? node.path;
  const boundary = new Map([[node.id, { id: node.id, path: sourcePath }]]);
  const retained = previous?.mountRetainedNodeIds?.filter((id) => nodes.has(id) || unsyncable.some((row) => row.nodeId === id)) ??
    [...new Set([...nodes.values()].filter((candidate) => belowMount(candidate.path, candidate.id, nodes, boundary))
      .map((candidate) => candidate.id).concat(unsyncable.filter((row) => belowMount(row.path, row.nodeId, nodes, boundary)).map((row) => row.nodeId)))];
  const updated = { ...node };
  delete updated.mountSourcePath;
  delete updated.mountRetainedNodeIds;
  if (retained.length > 0) {
    updated.mountSourcePath = sourcePath;
    updated.mountRetainedNodeIds = retained;
  }
  return updated;
}

function localIncoming(incoming: IncomingContent | null): LocalIncoming | null {
  return incoming === null ? null : {
    sha256: incoming.sha256,
    size: incoming.size,
    received: incoming.received,
    deviceName: incoming.device_name,
    thumbnail: incoming.thumbnail,
  };
}

function incomingMatches(
  incoming: IncomingContent | null | undefined,
  local: LocalIncoming | null | undefined,
): boolean {
  if (incoming === null || incoming === undefined) return incoming === local;
  return local !== null && local !== undefined &&
    incoming.sha256 === local.sha256 &&
    incoming.size === local.size &&
    incoming.received === local.received &&
    incoming.device_name === local.deviceName &&
    incoming.thumbnail === local.thumbnail;
}

function wireOperation(operation: QueuedOp): TreeOp {
  const {
    admission: _admission,
    retryCount: _retryCount,
    originPath: _originPath,
    bindingConflict: _bindingConflict,
    pendingNameTaken: _pendingNameTaken,
    pendingCollision: _pendingCollision,
    ...wire
  } = operation;
  return wire;
}

function requirePendingNameTaken(operation: QueuedOp): PendingNameTakenRecovery {
  if (operation.pendingNameTaken === undefined) {
    throw new Error(`Queued operation has no name-collision recovery: ${operation.op_id}`);
  }
  return operation.pendingNameTaken;
}

function requirePendingCollision(operation: QueuedOp): PendingOperationCollision {
  if (operation.pendingCollision === undefined) {
    throw new Error(`Queued operation has no collision recovery: ${operation.op_id}`);
  }
  return operation.pendingCollision;
}

type RemoteConflictJournal = BindingJournalEntry & {
  action: 'remote';
  node: NodeView;
  conflictPath: string;
  conflictNodeId: string;
};

function requireRemoteConflict(journal: BindingJournalEntry): RemoteConflictJournal {
  if (journal.action !== 'remote' || journal.node === undefined || journal.kind === 'folder' ||
      journal.conflictPath === undefined || journal.conflictNodeId === undefined) {
    throw new Error(`Remote conflict journal is incomplete for ${journal.path}`);
  }
  return journal as RemoteConflictJournal;
}

function createdHooks(node: LocalNode): PendingHook[] {
  return node.kind === 'folder' ? [] : [{
    kind: node.kind === 'file' ? 'fileCreatedLocally' : 'noteCreatedLocally', nodeId: node.id,
  }];
}

function changedHooks(node: LocalNode): PendingHook[] {
  return node.kind === 'folder' ? [] : [{
    kind: node.kind === 'file' ? 'fileContentChanged' : 'noteChangedRemotely', nodeId: node.id,
  }];
}

function removedHooks(node: LocalNode | undefined): PendingHook[] {
  return node === undefined || node.kind === 'folder' ? [] : [{
    kind: node.kind === 'file' ? 'fileRemoved' : 'noteRemoved', nodeId: node.id,
  }];
}

async function treeCheckpoint<T>(
  pending: Promise<T>,
  afterAwait: AwaitCheckpoint | undefined,
  completed: string,
): Promise<T> {
  const value = await pending;
  afterAwait?.(completed);
  return value;
}

function deferredEvent(key: string, event: FeedEvent): DeferredRemote {
  return { key, event };
}

function baseName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function pathIdentity(path: string): string {
  return JSON.stringify(path.split('/').map((part) => nameKey(part)));
}

function orderParentsFirst(nodes: NodeView[]): NodeView[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const depth = (node: NodeView): number => {
    let result = 0;
    let parent = node.parent_id;
    const seen = new Set<string>();
    while (parent !== null && !seen.has(parent)) {
      seen.add(parent);
      result++;
      parent = byId.get(parent)?.parent_id ?? null;
    }
    return result;
  };
  return [...nodes].sort((left, right) => depth(left) - depth(right));
}

type RemovalCheckpoint = (id: string, state: 'attempt' | 'protect' | 'retry') => Promise<void>;
type PrepareRemoval = (id: string, initial?: RemovalIdentity) => Promise<void | 'placeholder-removed' | PreparedFileRemoval>;

type ExpectedRemoval = { revision: number | null; stat: { size: number; mtime?: number } | null };

function sameRemoval(expected: ExpectedRemoval, revision: number | null, stat: RemovalIdentity['stat']): boolean {
  return expected.revision === revision && expected.stat?.size === stat?.size &&
    (expected.stat?.mtime === undefined || expected.stat.mtime === stat?.mtime);
}

async function removalIdentity(adapter: VaultAdapter, path: string, expected?: ExpectedRemoval): Promise<RemovalIdentity> {
  const revision = adapter.fileRevision(path);
  if (expected && expected.revision !== revision) throw new RemovalIdentityChanged();
  let stat: RemovalIdentity['stat'] | undefined;
  let present: boolean;
  try {
    stat = await adapter.stat(path, true);
    if (expected && !sameRemoval(expected, revision, stat)) throw new RemovalIdentityChanged();
    // A missing stat alone cannot distinguish an absent path from an unreadable file or folder.
    present = await adapter.pathExists(path);
  } catch (error) {
    // The first sample can fail partway through. Preserve even partial evidence.
    if (!expected && (revision !== adapter.fileRevision(path) ||
        stat !== undefined && await changedDuringRemoval(adapter, path, { revision, stat }))) {
      throw new RemovalIdentityChanged();
    }
    throw error;
  }
  if (revision !== adapter.fileRevision(path) || present !== (stat !== null)) throw new RemovalIdentityChanged();
  if (stat && (!Number.isSafeInteger(stat.size) || stat.size < 0 || !Number.isFinite(stat.mtime))) {
    throw new Error('Unverified file removal');
  }
  return { revision, stat };
}

/** Recovery needs positive proof of the previous identity. An unavailable
 * physical stat cannot release the durable veto on a later occupant. */
async function changedDuringRemoval(adapter: VaultAdapter, path: string, expected: ExpectedRemoval): Promise<boolean> {
  if (adapter.fileRevision(path) !== expected.revision) return true;
  try {
    const stat = await adapter.stat(path, true);
    return !sameRemoval(expected, adapter.fileRevision(path), stat);
  } catch {
    return true;
  }
}

async function removalDigest(adapter: VaultAdapter, path: string, size: number, budget: ByteBudget): Promise<string> {
  // The tree queue must never wait behind the transfer it is retiring.
  const release = size <= INTERLEAVED_READ_LIMIT && budget.tryRead(size);
  if (!release) throw new Error('Unverified file removal');
  try {
    const bytes = await adapter.readBinary(path);
    if (bytes.length !== size) throw new RemovalIdentityChanged();
    return await sha256Bytes(bytes);
  } finally { release(); }
}

export async function removeTrackedFile(
  adapter: VaultAdapter, file: LocalNode, budget: ByteBudget, owns: (node: LocalNode) => boolean,
  prepare?: PrepareRemoval, checkpoint?: RemovalCheckpoint,
): Promise<void> {
  const { path, id } = file;
  if (file.removalAttempted || file.removalProtected) {
    const initial = await removalIdentity(adapter, path);
    if (initial.stat || initial.revision === null) throw new Error('Unverified child removal');
    return;
  }
  let expected: ExpectedRemoval | undefined;
  let changed = false;
  let armed = false;
  let started = false;
  let digest: string | undefined;
  let contentChecked = false;
  const verifyContent = async () => {
    if (digest === undefined) return;
    if (!expected?.stat || await removalDigest(adapter, path, expected.stat.size, budget) !== digest) {
      throw new RemovalIdentityChanged();
    }
    contentChecked = true;
  };
  try {
    const initial = await removalIdentity(adapter, path);
    expected = initial;
    const indexed = initial.stat && adapter.loadedKind(path);
    if (initial.stat && indexed === null) {
      digest = await removalDigest(adapter, path, initial.stat.size, budget);
    }
    const prepared = await prepare?.(id, initial);
    if (prepared === 'placeholder-removed') throw new RemovalIdentityChanged();
    // Only a verified write already in flight can supersede the initial sample.
    const write = prepared?.write;
    if (write === null || write && write.path !== path) throw new RemovalIdentityChanged();
    if (write) {
      expected = { revision: write.revision, stat: write };
      digest = undefined;
    }
    const final = await removalIdentity(adapter, path, expected);
    expected = final;
    if (final.revision === null) throw new Error('Unverified file removal');
    if (!final.stat) {
      // The child transaction may fail. A later occupant is never the absent child.
      await checkpoint?.(id, 'protect');
      return;
    }
    const placeholder = final.stat.size === 0 ? prepared?.placeholder : undefined;
    const loaded = adapter.loadedKind(path);
    if (loaded === 'folder' || (loaded === null) !== (digest !== undefined) || !write && indexed !== loaded) {
      throw new Error(`Vault index disagrees at: ${path}`);
    }
    const guard: RemovalGuard = {
      ...(digest !== undefined && { verifyContent }),
      verify(latest) {
        if (!owns(file)) throw new Error('Unverified child removal');
        if (!sameRemoval(final, adapter.fileRevision(path), latest)) {
          changed = true;
          throw new RemovalIdentityChanged();
        }
        if (adapter.loadedKind(path) !== loaded) throw new Error(`Vault index disagrees at: ${path}`);
        if (prepared && !prepared.current() || placeholder && (!placeholder.owned() || adapter.loadedKind(path) !== 'file')) {
          throw new Error('Unverified child removal');
        }
      },
      async beforeDelete() {
        armed = true;
        await checkpoint?.(id, 'attempt');
        return () => {
          if (digest !== undefined && !contentChecked) throw new RemovalIdentityChanged();
          started = true;
        };
      },
    };
    guard.verify(final.stat);
    if (placeholder) {
      await placeholder.remove(guard);
      const after = await removalIdentity(adapter, path);
      if (after.stat || after.revision === null) throw new Error('Unverified child removal');
    } else await adapter.removePermanent(path, 'file', guard);
    if (!started) throw new Error('Unverified child removal');
  } catch (error) {
    // The adapter signals the exact point of no return. Never infer it from
    // an exception type, or use matching metadata to clear earlier doubt.
    if (!started) {
      const doubtful = async () => {
        if (expected && await changedDuringRemoval(adapter, path, expected)) return true;
        try { await verifyContent(); } catch { return true; }
        return false;
      };
      if (changed || error instanceof RemovalIdentityChanged || await doubtful()) {
        await checkpoint?.(id, 'protect');
      } else if (armed) {
        await checkpoint?.(id, 'retry');
        if (await doubtful()) await checkpoint?.(id, 'protect');
      }
    }
    throw error;
  }
}

/** Retire content before its tree row. An owner placeholder may disappear in the hook. */
export async function removeSyncedEntries(
  adapter: VaultAdapter, nodes: LocalNode[], mode: 'permanent' | 'trash',
  beforeRemoval?: PrepareRemoval,
  afterRemoval?: (id: string) => Promise<void>,
  checkpoint?: RemovalCheckpoint,
  budget = new ByteBudget(),
  owns: (node: LocalNode) => boolean = () => true,
): Promise<void> {
  const matches = async (path: string, kind: 'file' | 'folder') => {
    // Permanent removal rechecks the physical kind itself, even for entries
    // missing from the loaded vault index. Trash requires a loaded object.
    if (mode === 'permanent') return adapter.pathExists(path);
    if (await (adapter.exactKind?.(path) ?? exactKind(adapter, path)) !== kind) return false;
    if (adapter.loadedKind(path) !== kind) throw new Error(`Waiting for vault index: ${path}`);
    return true;
  };
  const files = nodes.filter((node) => node.kind !== 'folder')
    .sort((left, right) => right.path.length - left.path.length);
  for (const file of files) {
    if (mode === 'permanent' || file.removalAttempted || file.removalProtected) {
      await removeTrackedFile(adapter, file, budget, owns, beforeRemoval, checkpoint);
    } else if (await beforeRemoval?.(file.id) === 'placeholder-removed') {
      const after = await removalIdentity(adapter, file.path);
      if (after.stat || after.revision === null) throw new Error('Unverified child removal');
    } else if (await matches(file.path, 'file') && owns(file)) await adapter.trash(file.path);
    await afterRemoval?.(file.id);
  }
  const folders = nodes.filter((node) => node.kind === 'folder')
    .sort((left, right) => right.path.length - left.path.length);
  for (const folder of folders) {
    // A placed listing can hide a local item or live descendant root.
    if (adapter.canRemoveFolder?.(folder.path) === false) continue;
    if (await matches(folder.path, 'folder')) {
      const { files, folders } = await adapter.listPath(folder.path);
      if (files.length || folders.length || adapter.canRemoveFolder?.(folder.path) === false) continue;
      if (!owns(folder)) continue;
      if (mode === 'permanent') await adapter.removePermanent(folder.path, 'folder', {
        verify() { if (!owns(folder)) throw new Error('Unverified folder removal'); },
      });
      else await adapter.trash(folder.path);
    }
    await afterRemoval?.(folder.id);
  }
}
