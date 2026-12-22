import type { CheckAccess } from './access';
import { nameKey, newId } from '@akashic-records/sync-shared';

import type { Clock } from '../client/connection';
import { RemovalIdentityChanged, type LocalChange, type RemovalGuard, type VaultAdapter } from './adapter';
import { SyncApiError, type SyncApi } from './api';
import { ByteBudget, INTERLEAVED_READ_LIMIT } from './byteBudget';
import type { CommitResponse, FileContent, StartUploadResponse, StorageInfo } from './contract';
import { folderChain, type DownloadModeTarget } from './downloadModes';
import { sha256Bytes } from './hash';
import type { DownloadMode, Registry, RootRecord } from './registry';
import type { RoleGate } from './roleGate';
import type { FileState, LocalNode, LocalStore, Transfer } from './store';
import { TransferLane, type TransferPriority, type TransferSignal } from './transferLane';

const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const QUOTA_RETRY_MS = 15 * 60_000;
const MAX_DOWNLOAD_RESOLUTIONS = 3;

export { INTERLEAVED_READ_LIMIT } from './byteBudget';

export interface FilesApi {
  storage: SyncApi['storage'];
  startUpload: SyncApi['startUpload'];
  putPiece: SyncApi['putPiece'];
  commitUpload: SyncApi['commitUpload'];
  cancelUpload: SyncApi['cancelUpload'];
  cancelUploadIntent: SyncApi['cancelUploadIntent'];
  downloadRange: SyncApi['downloadRange'];
}

export interface RemovalIdentity {
  revision: number | null;
  stat: { size: number; mtime: number } | null;
}

interface WriteReceipt {
  path: string;
  revision: number;
  size: number;
  mtime?: number;
}

/** Only the local write already in flight at cancellation can supersede the initial identity. */
export interface PreparedFileRemoval {
  /** Absent means there was no local write. Null means its readback failed to prove ownership. */
  write?: WriteReceipt | null;
  current: () => boolean;
  placeholder?: { owned: () => boolean; remove: (verify: RemovalGuard) => Promise<void> };
}

/**
 * Hooks acknowledge queued work, not transfers; TreeSync may await them inside splitOccupied.
 * beforeRemoteRemoval waits only for local I/O. TreeSync persists node changes before hooks;
 * nodes, FileState, Transfer and disk reconstruct the queue after a crash in start().
 */
export interface FileHooks {
  fileCreatedLocally(nodeId: string): Promise<void>;
  fileContentChanged(nodeId: string): Promise<void>;
  fileRemoved(nodeId: string): Promise<void>;
  beforeRemoteRemoval(nodeId: string, mode: 'permanent' | 'trash',
    initial?: RemovalIdentity): Promise<void | 'placeholder-removed' | PreparedFileRemoval>;
}

export type FileNotice =
  | { kind: 'replaced'; path: string; deviceName: string | null }
  | { kind: 'quota'; path: string; owner: string; usedBytes: number; quotaBytes: number }
  | { kind: 'too-large'; path: string };

export interface FilesStatus {
  transfer: { path: string; doneBytes: number; totalBytes: number; direction: 'up' | 'down' } | null;
  queued: number;
  placeholders: Array<{ nodeId: string; path: string; size: number; versionId: string; sha256: string }>;
  incoming: Array<{ nodeId: string; path: string; sha256: string; size: number; received: number;
    deviceName: string | null; thumbnail: boolean }>;
  tooLarge: string[];
  storage: { usedBytes: number; quotaBytes: number } | null;
  quotaBlocked: { nodeId?: string; path: string; owner: string } | null;
}

export type FileManagerStartState =
  | { state: 'idle' | 'starting' }
  | { state: 'failed'; error: unknown; retryPending: boolean }
  | { state: 'started' };

export interface FileManagerDeps {
  topDeleted?: () => boolean;
  onMoved?: (rootId: string) => void;
  checkAccess?: CheckAccess;
  accessReady?: () => boolean;
  roleGate?: RoleGate;
  byteBudget: ByteBudget;
  /** The root inventory may already have disproved a matching mtime and size at startup. */
  knownDiskHash?: (path: string, stat: { mtime: number; size: number }) => string | undefined;
  transferLane?: TransferLane;
  /** Live create admission only; bounded here because remote removal can await us. */
  localCreatesPending?: () => Promise<void> | null;
  api: FilesApi;
  store: LocalStore;
  adapter: VaultAdapter;
  nodes: () => ReadonlyMap<string, LocalNode>;
  pendingLocalChanges?: () => Promise<LocalChange[]>;
  /** May await FileHooks, but must never call beforeRemoteRemoval from inside a split. */
  splitOccupied: (nodeId: string, localOnly?: boolean) => Promise<string | null>;
  /** Durably updates TreeSync's content fields before FileState/Transfer acknowledge a commit. */
  recordCommitted: (nodeId: string, content: FileContent) => Promise<void>;
  /** Requests optional preview work without waiting for it to finish. */
  afterAnnounce(nodeId: string, sha256: string, path: string, stat: { size: number; mtime: number }): void;
  afterCommit(nodeId: string, sha256: string, path: string): void;
  prefetchThumbnail(nodeId: string, sha256: string): void;
  thumbnailSignal(node: LocalNode): void;
  vaultId: string;
  isMobile: boolean;
  downloadMode?: (folderChain: string[]) => Promise<DownloadMode>;
  isOpen?: (path: string) => boolean;
  downloadThreshold: () => number;
  maxFileBytes: () => number;
  pieceBytes: () => number;
  onNotice: (notice: FileNotice) => void;
  onStatus: () => void;
  onStartState?: (state: FileManagerStartState) => void;
  clock: Clock;
}

interface HookJob { nodeId: string; kind: 'local' | 'remote' | 'removed' }
interface Job {
  nodeId: string;
  direction: 'up' | 'down';
  /** A Move back download can outlive its caller on the retry queue. */
  restoreCurrent?: () => boolean;
}
interface StartJob { dirty: boolean; waitForTransfers: boolean; promise: Promise<void> }
interface DiskSnapshot { data: Uint8Array | null; sha256: string; size: number; mtime: number; path: string }
// Stored with FileState (the store preserves extra fields). Older completed rows
// without an exact creation path must use occupied-path recovery, just like pending rows.
interface OwnedFileState extends FileState {
  placeholderPath?: string;
  placeholderHistory?: string[];
  placeholderRevoked?: boolean;
  userContent?: boolean;
}

/** A pending creation or a revoked path cannot prove that we own the occupant. */
export function ownedPlaceholderPath(state: OwnedFileState): string | undefined {
  return state.status === 'placeholder' && !state.userContent && !state.placeholderRevoked
    ? state.placeholderPath : undefined;
}

interface PlaceholderOwner { path: string }
// Only observed renames may change this path/stat pair while a write is verified.
interface WrittenFile { path: string; stat: { size: number; mtime: number } | null; valid: boolean }
type DownloadStep = <T>(operation: () => Promise<T>) => Promise<T>;
type WriteDecision =
  | { kind: 'write' }
  | { kind: 'synced' | 'upload'; disk: DiskSnapshot }
  | { kind: 'split'; stat: { size: number; mtime: number } };

class DownloadChanged extends Error {
  readonly retryable = true;
  constructor() { super('Attachment destination changed; download remains queued for retry'); }
}

class InterleavedReadDeferred extends Error {
  constructor() { super('Attachment read must wait for the active transfer'); }
}

const perform: DownloadStep = (operation) => operation();

/** Owns attachment bytes. TreeSync owns paths and forwards vault events to localChanged. */
export class FileManager implements FileHooks, DownloadModeTarget {
  private readonly states = new Map<string, OwnedFileState>();
  private readonly placeholderLocations = new Set<string>();
  private readonly revokedOwners = new Set<string>();
  private readonly placeholderOwners = new Map<string, PlaceholderOwner>();
  private readonly initialDeletes: Array<Pick<LocalChange, 'path' | 'kind'>> = [];
  private readonly stopOwnershipTracking: () => void;
  private readonly uploads = new Map<string, Transfer>();
  private readonly removing = new Set<string>();
  private readonly localWrites = new Map<string, Promise<{ receipt: WriteReceipt | null }>>();
  private readonly uploadEpochs = new Map<string, number>();
  private readonly announced = new Set<string>();
  private readonly jobs: Job[] = [];
  private readonly jobPriorities = new Map<Job, TransferPriority>();
  private readonly transferLane: TransferLane;
  private readonly laneScope = {};
  private readonly laneJobs = new Map<string, Promise<void>>();
  private readonly jobErrors = new Map<string, unknown>();
  private readonly uploadFailures = new Map<string, number>();
  private readonly hooks: HookJob[] = [];
  private readonly placeholderDeletes = new Set<string>();
  private activeJob: Job | null = null;
  private activeSignal: TransferSignal | null = null;
  private transferActive = false;
  private downloadBufferHeld = false;
  // Scoped to hook servicing in the serial section, including recursive reconciliation.
  private interleavedReadLimit = Infinity;
  private tail: Promise<void> = Promise.resolve();
  private ownershipTail: Promise<void> = Promise.resolve();
  private writtenFile: WrittenFile | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private started = false;
  private needsReconciliation = false;
  private startJob: StartJob | null = null;
  private startAttempt = 0;
  private disposed = false;
  private readonly handedOver = new Set<string>();
  private retryTimer: unknown = null;
  private startState: FileManagerStartState = { state: 'idle' };
  private quotaTimer: unknown = null;
  private retryMs = INITIAL_RETRY_MS;
  private queuedAt = 0;
  private progress: FilesStatus['transfer'] = null;
  private storageInfo: FilesStatus['storage'] = null;
  private quotaBlocked: FilesStatus['quotaBlocked'] = null;
  private quotaNotified = false;
  private serverMaxBytes = Infinity;
  private settleCreates: (() => void) | null = null;

  constructor(private readonly deps: FileManagerDeps) {
    this.transferLane = deps.transferLane ?? new TransferLane();
    // TreeSync can advance a path without moving a file. Observe actual adapter
    // renames instead; this also works before start() and without a vault echo.
    const adapter = deps.adapter;
    const rename = adapter.rename.bind(adapter);
    const echoes: Array<{ from: string; to: string }> = [];
    const renameTracked = async (from: string, to: string): Promise<void> => {
      if (this.disposed) { await rename(from, to); return; }
      await this.load();
      const moved = new Map<PlaceholderOwner, string>();
      for (const [nodeId, owner] of this.placeholderOwners) {
        if (owner.path !== from && !owner.path.startsWith(`${from}/`)) continue;
        if (await adapter.stat(owner.path) !== null) moved.set(owner, owner.path);
        else this.placeholderOwners.delete(nodeId);
      }
      const written = this.writtenFile;
      const writtenPath = written?.path;
      const movesWrite = written?.valid && writtenPath !== undefined &&
        (writtenPath === from || writtenPath.startsWith(`${from}/`));
      if (movesWrite) {
        const stat = await adapter.stat(writtenPath);
        if (stat === null || written.stat !== null && !sameStat(stat, written.stat)) written.valid = false;
        else written.stat = stat;
      }
      const echo = { from, to };
      echoes.push(echo);
      try {
        await this.mutate(async () => {
          await rename(from, to);
          // Capture the result of this already-initiated operation even if disposal
          // happened in flight. This only updates memory; mutate still forbids writes.
          for (const [owner, path] of moved) {
            if (owner.path === path) owner.path = `${to}${path.slice(from.length)}`;
          }
        });
      }
      catch (error: unknown) {
        const index = echoes.indexOf(echo);
        if (index >= 0) echoes.splice(index, 1);
        throw error;
      }
      if (this.disposed) return;
      if (movesWrite && written.valid && this.writtenFile === written) {
        written.path = `${to}${writtenPath.slice(from.length)}`;
        written.stat = await adapter.stat(written.path);
        if (written.stat === null) written.valid = false;
      }
      this.persistOwnership();
    };
    const trackedRename = (from: string, to: string): Promise<void> => {
      const pending = this.ownershipTail.then(() => renameTracked(from, to));
      this.ownershipTail = pending.catch(() => undefined);
      return pending;
    };
    adapter.rename = trackedRename;
    const off = adapter.onChange((change) => {
      if (this.disposed) return;
      if (change.type === 'rename') {
        const index = echoes.findIndex((echo) => echo.from === change.oldPath && echo.to === change.path);
        if (index >= 0) { echoes.splice(index, 1); return; }
      }
      // Actual local renames carry ownership too. Never infer one from nodes().
      this.observePlaceholderChange(change);
    });
    this.stopOwnershipTracking = () => {
      off();
      if (adapter.rename === trackedRename) adapter.rename = rename;
    };
  }

  nodes(): ReadonlyMap<string, LocalNode> { return this.deps.nodes(); }

  fileStates(): Promise<FileState[]> { return this.deps.store.fileStates(); }

  effectiveDownloadMode(nodeId: string): Promise<DownloadMode | null> {
    const node = this.node(nodeId);
    return node === null ? Promise.resolve(null) : this.downloadMode(node);
  }

  serializeDownloadModeWrite(write: () => Promise<void>): Promise<void> {
    return this.serialize(write);
  }

  queueDownload(nodeId: string): Promise<void> {
    return this.run(async () => {
      const node = this.node(nodeId);
      if (node === null) return;
      await this.queueDownloadInternal(node, true);
      await this.drain();
    });
  }

  replaceWithPlaceholder(nodeId: string): Promise<void> {
    // Mode writes and the whole eviction decision share this root's queue.
    // Earlier writes are visible here; later offline writes see the placeholder.
    return this.run(async () => {
      const node = this.node(nodeId);
      const state = node === null ? undefined : this.states.get(nodeId);
      const content = node === null ? null : contentOf(node);
      if (node === null || content === null || state?.status !== 'synced' || state.pinned ||
          state.sha256 === null || state.versionId === null || state.sha256 !== content.sha256 ||
          state.versionId !== content.version_id || state.size !== content.size ||
          (this.deps.isOpen?.(node.path) ?? false)) return;
      const before = await this.deps.adapter.stat(node.path);
      if (before === null || before.size !== state.size) return;
      const release = await this.deps.byteBudget.read(before.size);
      let sha256: string;
      try {
        if (this.disposed) return;
        const data = await this.deps.adapter.readBinary(node.path);
        if (data.length !== before.size) return;
        sha256 = await sha256Bytes(data);
      } finally {
        release();
      }
      const current = this.node(nodeId);
      const mode = current === null ? null : await this.downloadMode(current);
      const after = await this.deps.adapter.stat(node.path);
      const finalNode = this.node(nodeId);
      const finalState = finalNode === null ? undefined : this.states.get(nodeId);
      if (this.disposed) return;
      if (current !== node || finalNode !== current || finalNode.path !== node.path ||
          !sameContent(contentOf(finalNode), content) || finalState?.status !== 'synced' || finalState.pinned ||
          finalState.sha256 !== state.sha256 || finalState.versionId !== state.versionId ||
          mode !== 'notes-downloaded' || (this.deps.isOpen?.(node.path) ?? false) ||
          after === null || !sameStat(before, after) || sha256 !== state.sha256) return;
      this.placeholderDeletes.add(node.path);
      try {
        await this.mutate(() => this.deps.adapter.deleteFile(node.path));
      } catch (error: unknown) {
        if (await this.deps.adapter.stat(node.path) !== null) this.placeholderDeletes.delete(node.path);
        throw error;
      }
      const replacement = this.node(nodeId);
      if (replacement !== null) await this.materializePlaceholder(replacement);
    });
  }

  private observePlaceholderChange(change: LocalChange): void {
    if (change.type !== 'rename' && change.type !== 'delete') {
      this.deps.onStatus();
      return;
    }
    if (change.type === 'rename') {
      const written = this.writtenFile;
      // Verify vault-originated moves independently of transfers: TreeSync can
      // advance the path while a download still holds the serial write queue.
      this.ownershipTail = this.ownershipTail.then(async () => {
        await this.load();
        for (const [nodeId, owner] of this.placeholderOwners) {
          const from = owner.path;
          if (from !== change.oldPath && !(change.kind === 'folder' && from.startsWith(`${change.oldPath}/`))) continue;
          const to = `${change.path}${from.slice(change.oldPath.length)}`;
          // A delayed echo may refer to an earlier occupant of this path, even
          // across restart. It cannot move a placeholder that is still at source.
          if (await this.deps.adapter.stat(from) !== null || await this.deps.adapter.stat(to) === null) continue;
          if (this.placeholderOwners.get(nodeId) === owner && owner.path === from) owner.path = to;
        }
        if (written?.valid && this.writtenFile === written) {
          const from = written.path;
          if (from !== change.oldPath && !(change.kind === 'folder' && from.startsWith(`${change.oldPath}/`))) return;
          const to = `${change.path}${from.slice(change.oldPath.length)}`;
          const source = await this.deps.adapter.stat(from);
          const destination = await this.deps.adapter.stat(to);
          if (!written.valid) return;
          if (source === null && destination !== null) {
            written.path = to;
            written.stat = destination;
          }
        }
      }).catch(() => this.scheduleRetry());
      this.persistOwnership();
      return;
    }
    const from = change.path;
    const written = this.writtenFile;
    if (written && (written.path === from || change.kind === 'folder' && written.path.startsWith(`${from}/`))) {
      written.valid = false;
    }
    if (!this.loaded) this.initialDeletes.push(change);
    for (const [nodeId, owner] of this.placeholderOwners) {
      if (owner.path !== from && !(change.kind === 'folder' && owner.path.startsWith(`${from}/`))) continue;
      this.placeholderOwners.delete(nodeId);
      this.revokedOwners.add(nodeId);
    }
    this.persistOwnership();
  }

  private async flushOwnership(): Promise<void> {
    // A second vault rename may arrive while the first one's stats are pending.
    let pending: Promise<void>;
    do { pending = this.ownershipTail; await pending; } while (pending !== this.ownershipTail);
  }

  private persistOwnership(): void {
    // Do not await our serial queue from a rename: splitOccupied already runs in it.
    if (this.transferActive) return;
    void this.run(() => this.saveOwnership()).catch(() => this.scheduleRetry());
  }

  private async saveOwnership(): Promise<void> {
    for (const state of this.states.values()) {
      if (state.status !== 'placeholder') continue;
      const path = this.placeholderOwners.get(state.nodeId)?.path;
      if (path !== state.placeholderPath) await this.saveState(state);
    }
  }

  private ownsPlaceholder(node: LocalNode): boolean {
    return this.states.get(node.id)?.status === 'placeholder' &&
      this.placeholderOwners.get(node.id)?.path === node.path;
  }

  private stateFor(node: LocalNode): FileState | undefined {
    const state = this.states.get(node.id);
    return state?.status === 'placeholder' && !this.ownsPlaceholder(node)
      ? { ...state, status: 'placeholder-pending' } : state;
  }

  start(waitForTransfers = true): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.startJob !== null) {
      this.startJob.dirty = true;
      this.startJob.waitForTransfers ||= waitForTransfers;
      return this.startJob.promise;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
    const job: StartJob = { dirty: false, waitForTransfers, promise };
    this.startJob = job;
    // Install the shared promise before publishing anything that can request work.
    void this.runStart(job).then(resolve, reject);
    return job.promise;
  }

  private async runStart(job: StartJob): Promise<void> {
    try {
      do {
        if (this.disposed) return;
        job.dirty = false;
        const attempt = ++this.startAttempt;
        this.updateStart('clear', { state: 'starting' }, attempt);
        this.started = true;
        try {
          await this.run(async () => {
            // A removed node is durable removal intent even if its hook was interrupted.
            for (const nodeId of new Set([...this.states.keys(), ...this.uploads.keys()])) {
              if (!this.node(nodeId)) await this.forget(nodeId);
            }
            let failure: Error | undefined;
            for (const node of this.deps.nodes().values()) {
              if (this.disposed) return;
              if (node.kind !== 'file') continue;
              try { await this.reconcile(node.id, true); }
              catch (error) {
                // Keep the startup retry, but let independent attachments reach the lane first.
                if (!(error instanceof Error) || error instanceof SyncApiError) throw error;
                failure ??= error;
              }
            }
            if (!failure) await this.flushHooks();
            // Resume durable transfers before the feed's first connected callback.
            await this.drain();
            if (failure) throw failure;
          });
          if (job.waitForTransfers) await this.waitForLaneJobs(undefined, false);
          if (this.disposed) return;
          // Readiness covers the coalesced work, not an intermediate success.
          if (!job.dirty) this.updateStart('keep', { state: 'started' }, attempt);
        } catch (error: unknown) {
          if (this.disposed) return;
          this.updateStart('arm', { state: 'failed', error, retryPending: false }, attempt);
          if (!job.dirty) throw error;
        }
      } while (job.dirty);
    } finally {
      // A new request must never join an already completed drain.
      this.startJob = null;
    }
  }

  /** Read-only startup snapshot. Ownership still comes from the durable receipt;
   * disk validation only excludes missing or filled files from placeholder UI.
   * No reconciliation, pinning, transfers, or durable writes run here. */
  async hydrateStatus(): Promise<FilesStatus> {
    let status = this.status();
    await this.run(async () => {
      const loaded = this.status();
      const placeholders: FilesStatus['placeholders'] = [];
      const incoming: FilesStatus['incoming'] = [];
      for (const entry of loaded.placeholders) {
        const stat = await this.deps.adapter.stat(entry.path);
        if (this.disposed) return;
        if (stat?.size === 0 && this.isPlaceholder(entry.path)) placeholders.push(entry);
      }
      for (const entry of loaded.incoming) {
        const stat = await this.deps.adapter.stat(entry.path);
        if (this.disposed) return;
        if (stat?.size === 0 && this.isPlaceholder(entry.path)) incoming.push(entry);
      }
      status = { ...loaded, placeholders, incoming };
    });
    return status;
  }

  dispose(): void {
    this.disposed = true;
    ++this.startAttempt;
    this.transferLane.cancel(this.laneScope);
    this.settleCreates?.();
    this.updateStart('clear', { state: 'failed', error: new Error('Attachment initialization was interrupted'),
      retryPending: false });
    this.clearQuotaTimer();
    this.progress = null;
    this.placeholderDeletes.clear();
    this.stopOwnershipTracking();
  }

  async handOver(nodeIds: readonly string[]): Promise<void> {
    for (const id of nodeIds) {
      this.handedOver.add(id);
      this.removeJobs(id);
      this.uploadEpochs.set(id, (this.uploadEpochs.get(id) ?? 0) + 1);
    }
    this.transferLane.cancel(this.laneScope, new Set(nodeIds));
    await this.settled();
    for (const id of nodeIds) {
      this.states.delete(id);
      this.uploads.delete(id);
      if (this.quotaBlocked?.nodeId === id) this.clearQuotaPark();
    }
  }

  /** Unbinding waits for already-started work before resolving receipts and clearing them. */
  async settled(): Promise<void> {
    await this.tail;
    await this.waitForLaneJobs(undefined, false);
    await this.ownershipTail;
    await this.tail;
  }

  /** Captured observations may settle after disposal; only the lifecycle owner persists
   * this handoff, after all initiated writes finish and before another manager starts. */
  async stoppedOwnership(): Promise<Map<string, { path?: string; revoked: boolean }>> {
    await this.settled();
    const result = new Map<string, { path?: string; revoked: boolean }>();
    for (const state of this.states.values()) {
      if (state.status !== 'placeholder' && state.status !== 'placeholder-pending') continue;
      const path = this.placeholderOwners.get(state.nodeId)?.path;
      result.set(state.nodeId, {
        ...(path === undefined ? {} : { path }),
        revoked: this.revokedOwners.has(state.nodeId) || state.placeholderRevoked === true ||
          state.status === 'placeholder' && path === undefined,
      });
    }
    return result;
  }

  /** Replay only an observed, durable placeholder move. TreeSync still owns placement
   * and queues its ordinary rename before startup can adopt the moved empty file. */
  recoverPlaceholderRenames(rename: (change: Extract<LocalChange, { type: 'rename' }>) => Promise<void>): Promise<void> {
    return this.run(async () => {
      for (const [nodeId, owner] of this.placeholderOwners) {
        const node = this.node(nodeId);
        if (!node || node.path === owner.path) continue;
        if (await this.deps.adapter.stat(node.path) !== null || await this.deps.adapter.stat(owner.path) === null) continue;
        await this.mutate(() => rename({ type: 'rename', oldPath: node.path, path: owner.path, kind: 'file' }));
      }
    });
  }

  fileCreatedLocally(nodeId: string): Promise<void> { return this.enqueueHook(nodeId, 'local'); }

  localChanged(nodeId: string): Promise<void> { return this.enqueueHook(nodeId, 'local'); }

  fileContentChanged(nodeId: string): Promise<void> { return this.enqueueHook(nodeId, 'remote'); }

  fileRemoved(nodeId: string): Promise<void> {
    this.removing.delete(nodeId);
    return this.enqueueHook(nodeId, 'removed');
  }

  private enqueueHook(nodeId: string, kind: HookJob['kind']): Promise<void> {
    if (this.disposed) return Promise.resolve();
    // Durable intent already lives in TreeSync's nodes and the on-disk file, with FileState
    // retaining the old baseline. Do not wait on the serial section: splitOccupied awaits hooks.
    this.hooks.push({ nodeId, kind });
    if (this.started) void this.run(() => this.flushHooks()).catch(() => this.scheduleRetry());
    return Promise.resolve();
  }

  /** Wake queued work immediately after re-admission. Quota has its own park and timer. */
  resumeUploads(): void {
    if (this.disposed || !this.started || this.deps.accessReady?.() === false) return;
    if (this.needsReconciliation && !this.startJob) {
      void this.start().catch(() => undefined);
      return;
    }
    if (this.retryTimer !== null) this.updateStart('clear');
    void this.run(() => this.flushHooks()).catch(() => this.scheduleRetry());
  }

  async retryUpload(nodeId: string): Promise<void> {
    if (this.quotaBlocked || this.uploads.has(nodeId) || this.hooks.some((hook) => hook.nodeId === nodeId)) return;
    await this.localChanged(nodeId);
  }

  private async flushHooks(): Promise<void> {
    if (this.transferActive) return;
    await this.serviceHooks();
    await this.drain();
  }

  private async serviceHooks(): Promise<void> {
    await this.saveOwnership();
    while (this.hooks.length > 0 && !this.disposed) {
      const hook = this.hooks[0]!;
      await this.handleHook(hook);
      this.hooks.shift();
    }
  }

  private async handleHook(hook: HookJob): Promise<void> {
    if (hook.kind === 'removed') await this.forget(hook.nodeId);
    else {
      if (hook.kind === 'remote') {
        const node = this.node(hook.nodeId);
        if (node !== null) {
          try { this.deps.thumbnailSignal(node); } catch {
            // Thumbnail signals are optional and cannot prevent file reconciliation.
          }
        }
      }
      await this.reconcile(hook.nodeId, hook.kind === 'remote');
      // A deferred reconciliation must not partially apply the local hook.
      if (hook.kind === 'local') await this.unparkQuota();
    }
  }

  private async serviceBetweenSteps(active: Job): Promise<void> {
    this.activeSignal?.throwIfAborted();
    this.interleavedReadLimit = INTERLEAVED_READ_LIMIT;
    try {
      for (let index = 0; index < this.hooks.length && !this.disposed;) {
        const hook = this.hooks[index]!;
        if (hook.nodeId === active.nodeId) { index++; continue; }
        if (hook.kind === 'local') {
          const node = this.node(hook.nodeId);
          const stat = node ? await this.deps.adapter.stat(node.path) : null;
          if (this.disposed) return;
          if (this.node(hook.nodeId)?.path !== node?.path) continue;
          if (stat !== null && stat.size > INTERLEAVED_READ_LIMIT) { index++; continue; }
        }
        try { await this.handleHook(hook); }
        catch (error: unknown) {
          if (!(error instanceof InterleavedReadDeferred)) throw error;
          index++;
          continue;
        }
        // Leave skipped (and failed) hooks in place for the already-scheduled flush.
        // Reconciliation may append jobs, but only the outer drain may run them.
        this.hooks.splice(index, 1);
      }
    } finally {
      this.interleavedReadLimit = Infinity;
    }
    this.activeSignal?.throwIfAborted();
  }

  private async forget(nodeId: string): Promise<void> {
    const cleanup = [
      () => this.preserveDetachedPlaceholder(nodeId),
      () => this.deleteUpload(nodeId),
      () => this.mutate(() => this.deps.store.deleteFileState(nodeId)),
    ];
    for (const step of cleanup) {
      await step();
      // Disk deletion or any cleanup await can be superseded by a commit or
      // announcement. Keep the pin and restore a possibly deleted durable row
      // before reconciliation, which may itself fail and need a restart.
      const node = this.node(nodeId);
      if (node && (contentOf(node) !== null || node.incoming)) {
        const state = this.states.get(nodeId);
        if (state) await this.saveState(state);
        await this.reconcile(nodeId, true);
        return;
      }
    }
    this.states.delete(nodeId);
    this.placeholderOwners.delete(nodeId);
    this.removeJobs(nodeId);
    this.deps.onStatus();
  }

  async beforeRemoteRemoval(nodeId: string, _mode: 'permanent' | 'trash',
    initial?: RemovalIdentity): Promise<void | 'placeholder-removed' | PreparedFileRemoval> {
    if (this.disposed) throw new Error('File synchronization was disposed');
    // This is owned by the tree queue, never FileManager's transfer/announcement queue.
    const node = this.deps.nodes().get(nodeId);
    if (!node) return;
    const { adapter } = this.deps;
    const hash = initial?.stat && this.deps.knownDiskHash?.(node.path, initial.stat);
    this.removing.add(nodeId);
    this.uploadEpochs.set(nodeId, (this.uploadEpochs.get(nodeId) ?? 0) + 1);
    this.transferLane.cancel(this.laneScope, new Set([nodeId]));
    this.removeJobs(nodeId);
    // Cancellation prevents the next write, but the adapter may already be
    // creating the file. Join only its local write and readback, never the transfer.
    const written = await this.localWrites.get(nodeId);
    await this.load();
    this.removeJobs(nodeId); // Cold metadata can reintroduce a durable upload.
    if (this.disposed) throw new Error('File synchronization was disposed');
    if (initial) {
      // TreeSync checks the same identity for both kinds of permanent deletion.
      // Even an empty placeholder must survive if preparation lost ownership.
      const prepared: PreparedFileRemoval = {
        write: written?.receipt,
        current: () => !this.disposed && this.deps.nodes().get(nodeId)?.path === node.path,
      };
      if (this.ownsPlaceholder(node)) prepared.placeholder = {
        owned: () => this.ownsPlaceholder(node),
        remove: (verify) => this.removePlaceholder(node, verify),
      };
      if (!written && hash && initial.stat) {
        // Reuse inventory evidence only for the revision it describes. Do not
        // wait behind a network transfer for a byte lease on the tree queue.
        const stat = await adapter.stat(node.path, true);
        if (!stat || !sameStat(stat, initial.stat) || adapter.fileRevision(node.path) !== initial.revision) {
          throw new RemovalIdentityChanged();
        }
        const release = this.deps.byteBudget.tryRead(stat.size);
        if (!release) throw new Error('Unverified file removal');
        try {
          const data = await adapter.readBinary(node.path);
          if (data.length !== stat.size || await sha256Bytes(data) !== hash) throw new RemovalIdentityChanged();
        } finally { release(); }
      }
      if (this.disposed) throw new Error('File synchronization was disposed');
      return prepared;
    }
    // Both modes leave real bytes at the tracked path for TreeSync. Only the
    // plugin's own still-empty placeholder is disposable in either mode.
    const removed = await this.deleteEmptyPlaceholder(node);
    // fileRemoved queues retryable cancellation after tree commit, off the tree queue.
    if (this.disposed) throw new Error('File synchronization was disposed');
    if (removed) return 'placeholder-removed';
  }

  /** Available synchronously so another file's hash or a token wait cannot hide a changed version. */
  committedVersion(nodeId: string): string | null {
    const node = this.node(nodeId);
    const state = this.states.get(nodeId);
    return node && !this.disposed && !this.uploads.has(nodeId) && !this.uploadFailures.has(nodeId) &&
      this.quotaBlocked?.nodeId !== nodeId && state?.status === 'synced' &&
      state.versionId === node.contentVersionId && state.sha256 === node.syncedSha256 ? state.versionId : null;
  }

  /** A previous version can remain current on the server throughout a failed replacement. */
  async contentCommitted(nodeId: string): Promise<boolean> {
    await this.load();
    const node = this.node(nodeId);
    const version = this.committedVersion(nodeId);
    return !!node && version !== null && await this.localBytesCommitted(node) &&
      this.node(nodeId) === node && this.committedVersion(nodeId) === version;
  }

  private async localBytesCommitted(node: LocalNode): Promise<boolean> {
    const { adapter } = this.deps;
    const { path } = node;
    const revision = adapter.fileRevision(path);
    const current = () => !this.disposed && node.path === path && adapter.fileRevision(path) === revision;
    if (revision === null) return false;
    const stat = await adapter.stat(path);
    if (!current()) return false;
    if (stat === null) return false;
    const state = this.states.get(node.id);
    if (stat.size > this.maxBytes() || state?.status !== 'synced' || state.versionId === null) return false;
    const release = await this.deps.byteBudget.read(stat.size);
    try {
      if (!current()) return false;
      const data = await adapter.readBinary(path);
      if (!current()) return false;
      const hash = await sha256Bytes(data);
      if (!current()) return false;
      const after = await adapter.stat(path);
      return current() && after !== null && sameStat(stat, after) && data.length === stat.size && hash === state.sha256;
    } finally { release(); }
  }

  private async deleteEmptyPlaceholder(node: LocalNode, abandonedIncoming = false): Promise<boolean> {
    if (!this.ownsPlaceholder(node)) return false;
    const { adapter } = this.deps;
    const revision = adapter.fileRevision(node.path);
    const stat = await adapter.stat(node.path);
    if (revision === null || revision !== adapter.fileRevision(node.path)) throw new Error('Unverified placeholder');
    const current = this.deps.nodes().get(node.id);
    if (stat?.size !== 0 || current?.path !== node.path || !this.ownsPlaceholder(node)) return false;
    // A commit or a new announcement can supersede incoming cleanup during stat.
    if (abandonedIncoming && (contentOf(current) !== null || current.incoming)) return false;
    await this.removePlaceholder(node);
    return true;
  }

  private async removePlaceholder(node: LocalNode, verify?: RemovalGuard): Promise<void> {
    const { adapter } = this.deps;
    // Any abandoned transfer is cancelled by the durable removal hook afterward.
    this.placeholderDeletes.add(node.path);
    try {
      await this.mutate(() => verify ? adapter.deleteFile(node.path, verify) : adapter.deleteFile(node.path));
    } catch (error: unknown) {
      // A failed deletion must not swallow a later user delete. If the call
      // did reach disk, retain its receipt for a delayed vault event.
      if (await adapter.stat(node.path) !== null) this.placeholderDeletes.delete(node.path);
      throw error;
    }
    this.removeJobs(node.id);
  }

  download(nodeId: string): Promise<void> {
    return this.downloadOrWait(nodeId, false).then(() => undefined);
  }

  async restoreDeletedFile(node: LocalNode, deferDownload?: () => void, current?: () => boolean): Promise<void> {
    await this.load();
    const state = this.states.get(node.id);
    if (state && ownedPlaceholderPath(state) === node.path && !await this.deps.adapter.pathExists(node.path)) {
      await this.run(() => this.materializePlaceholder(node));
    } else if (deferDownload) deferDownload();
    else await this.downloadOrWait(node.id, false, current);
  }

  /** COMMIT reads local readiness without joining the transfer queue. */
  async localCopyReady(nodeId: string): Promise<boolean> {
    const node = this.node(nodeId);
    const state = this.states.get(nodeId);
    return node !== null && state !== undefined && state.status !== 'placeholder' &&
      state.status !== 'placeholder-pending' && !this.ownsPlaceholder(node) &&
      await this.deps.adapter.stat(node.path) !== null;
  }

  /** Make local uses the ordinary demand lane and its shared byte/hash budget. */
  async prepareLocalCopy(nodeId: string): Promise<void> {
    let needsDownload = false;
    await this.run(async () => {
      const node = this.node(nodeId);
      if (node === null) throw new Error('File is no longer tracked');
      const state = this.states.get(nodeId);
      needsDownload = state?.status === 'placeholder' || state?.status === 'placeholder-pending' ||
        await this.deps.adapter.stat(node.path) === null;
      if (!needsDownload) await this.pin(nodeId);
    });
    if (needsDownload) await this.download(nodeId);
    if (this.disposed) throw new Error('File synchronization was disposed');
    await this.run(async () => {
      const node = this.node(nodeId);
      if (node === null || this.ownsPlaceholder(node) || await this.deps.adapter.stat(node.path) === null) {
        throw new Error('Local file preparation is incomplete');
      }
    });
  }

  private async downloadOrWait(nodeId: string, allowIncoming: boolean,
    restoreCurrent?: () => boolean): Promise<'downloaded' | 'incoming'> {
    if (this.disposed) return 'downloaded';
    await this.runDemand(async () => {
      await this.pin(nodeId);
      await this.reconcile(nodeId, true);
      if (restoreCurrent) {
        const download = this.jobs.find((job) => job.direction === 'down' && job.nodeId === nodeId);
        if (download) download.restoreCurrent = restoreCurrent;
      }
      const node = this.node(nodeId);
      if (allowIncoming && node && contentOf(node) === null && node.incoming &&
          this.ownsPlaceholder(node) && !this.uploads.has(nodeId)) {
        return;
      }
      await this.drain(new Set([nodeId]));
    });
    if (this.disposed) return 'downloaded';
    const current = this.node(nodeId);
    if (allowIncoming && current && contentOf(current) === null && current.incoming &&
        this.ownsPlaceholder(current) && !this.uploads.has(nodeId)) return 'incoming';
    await this.waitForLaneJobs(new Set([`down:${nodeId}`, `up:${nodeId}`]));
    await this.run(async () => { this.requireDownloaded(nodeId); });
    return 'downloaded';
  }

  async openPlaceholder(nodeId: string): Promise<'downloaded' | 'incoming' | 'offline' | 'failed'> {
    try {
      const result = await this.downloadOrWait(nodeId, true);
      return this.disposed ? 'failed' : result;
    } catch (error: unknown) {
      return error instanceof SyncApiError && (error.kind === 'network' || error.kind === 'unavailable')
        ? 'offline' : 'failed';
    }
  }

  isDownloaded(path: string, nodeId: string): boolean {
    const node = this.node(nodeId);
    const state = this.states.get(nodeId);
    return node?.path === path && state?.status === 'synced' && state.versionId !== null &&
      state.versionId === node.contentVersionId;
  }

  isPlaceholder(path: string): boolean {
    if (this.disposed) return false;
    return [...this.states.values()].some((state) =>
      state.status === 'placeholder' && this.placeholderOwners.get(state.nodeId)?.path === path &&
      this.node(state.nodeId)?.path === path);
  }

  /** Consume at vault-event arrival, before TreeSync's removal bookkeeping can fail. */
  consumePlaceholderDelete(path: string): boolean {
    return this.placeholderDeletes.delete(path);
  }

  async downloadAll(): Promise<void> {
    if (this.disposed) return;
    const requested = new Set<string>();
    await this.runDemand(async () => {
      for (const node of this.deps.nodes().values()) {
        if (this.disposed) return;
        if (node.kind !== 'file' || contentOf(node) === null) continue;
        requested.add(node.id);
        await this.pin(node.id);
        await this.reconcile(node.id, true);
      }
      await this.drain(requested);
    });
    if (this.disposed) return;
    await this.waitForLaneJobs(new Set([...requested].map((nodeId) => `down:${nodeId}`)));
    await this.run(async () => {
      for (const nodeId of requested) this.requireDownloaded(nodeId);
    });
  }

  private requireDownloaded(nodeId: string): void {
    const node = this.node(nodeId);
    const state = this.states.get(nodeId);
    if (!node || state?.status !== 'synced' || state.versionId !== node.contentVersionId) throw invalidResponse();
  }

  status(): FilesStatus {
    const placeholders: FilesStatus['placeholders'] = [];
    const incoming: FilesStatus['incoming'] = [];
    // Local-only conflict copies are reported by TreeSync's durable UnsyncableRecord.
    const tooLarge = new Set<string>();
    for (const state of this.states.values()) {
      const node = this.node(state.nodeId);
      if (!node) continue;
      if (this.ownsPlaceholder(node) && state.incoming && contentOf(node) === null && node.incoming) {
        incoming.push({ nodeId: node.id, path: node.path, ...node.incoming });
      }
      if (this.ownsPlaceholder(node) && state.versionId !== null && node.syncedSha256 !== null) {
        placeholders.push({
          nodeId: node.id,
          path: node.path,
          size: state.size,
          versionId: state.versionId,
          sha256: node.syncedSha256,
        });
      }
      if (state.status === 'too-large') tooLarge.add(node.path);
    }
    const active = this.activeJob;
    const acknowledged = active?.direction === 'up' && this.uploads.get(active.nodeId)?.acknowledgedSeq !== undefined;
    const transfer = acknowledged || this.progress === null ? null : { ...this.progress };
    if (transfer && active) transfer.path = this.node(active.nodeId)?.path ?? transfer.path;
    const quotaBlocked = this.quotaBlocked === null ? null : { ...this.quotaBlocked };
    if (quotaBlocked?.nodeId) quotaBlocked.path = this.node(quotaBlocked.nodeId)?.path ?? quotaBlocked.path;
    return {
      transfer,
      queued: this.jobs.filter((job) => job !== this.activeJob).length,
      placeholders, incoming, tooLarge: [...tooLarge],
      storage: this.storageInfo === null ? null : { ...this.storageInfo },
      quotaBlocked,
    };
  }

  async refreshStorage(current?: StorageInfo): Promise<void> {
    await this.run(async () => {
      const info = current ?? await this.deps.api.storage();
      if (this.disposed) return;
      this.storageInfo = { usedBytes: info.used_bytes, quotaBytes: info.quota_bytes };
      this.serverMaxBytes = info.max_file_bytes;
      if (info.used_bytes < info.quota_bytes) await this.unparkQuota();
      this.deps.onStatus();
      if (this.started) await this.drain();
    });
    await this.waitForLaneJobs(undefined, false);
  }

  /** Serializes state changes with disk writes, including synchronous and delayed write echoes. */
  private run(task: () => Promise<void>): Promise<void> {
    return this.serialize(async () => {
      if (this.disposed) return;
      await this.load();
      await this.flushOwnership();
      if (!this.disposed) await task();
    });
  }

  private async runDemand(task: () => Promise<void>): Promise<void> {
    const work = this.run(async () => {
      // Cancellation is observable even if pinning/reconciliation fails before a new start.
      this.updateStart('clear');
      await task();
    });
    // Record demand at arrival, even if its serial work outlives the current pass.
    const starting = this.startJob === null ? null : this.start();
    void starting?.catch(() => undefined);
    await work;
    // A successful demand cannot stand in for the root's unfinished initial reconciliation.
    if (starting !== null) await starting;
    else if (this.needsReconciliation) await this.start();
  }

  private serialize(task: () => Promise<void>): Promise<void> {
    const operation = this.tail.then(task);
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  /**
   * All durable writes and server mutations pass here, including delegated tree writes.
   * Each callback initiates just one operation, without awaiting first: every write after
   * an await must re-enter this boundary. An in-flight operation may settle after disposal,
   * but its continuation must not acknowledge it or initiate another mutation.
   */
  private async mutate<T>(write: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error('File synchronization was disposed');
    let result: T;
    try { result = await write(); }
    catch (error) {
      if (error instanceof SyncApiError && error.kind === 'not_found') await this.deps.checkAccess?.('refusal');
      throw error;
    }
    if (this.disposed) throw new Error('File synchronization was disposed');
    return result;
  }

  private async writeLocalFile<T extends { receipt: WriteReceipt | null }>(
    nodeId: string, write: () => Promise<T>,
  ): Promise<T> {
    const pending = write();
    this.localWrites.set(nodeId, pending);
    try { return await pending; }
    finally { this.localWrites.delete(nodeId); }
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loading ??= this.loadState().catch((error: unknown) => { this.loading = null; throw error; });
    await this.loading;
  }

  private async loadState(): Promise<void> {
    for (const state of await this.deps.store.fileStates() as OwnedFileState[]) {
      this.states.set(state.nodeId, state);
      for (const path of state.placeholderHistory ?? []) this.placeholderLocations.add(path);
      if (state.placeholderPath !== undefined) this.placeholderLocations.add(state.placeholderPath);
      if (state.status === 'placeholder-pending') {
        const node = this.node(state.nodeId);
        if (node) this.placeholderLocations.add(node.path);
      }
      if (state.placeholderRevoked) this.revokedOwners.add(state.nodeId);
      const path = ownedPlaceholderPath(state);
      if (typeof path === 'string' &&
          !this.initialDeletes.some((change) => path === change.path ||
            change.kind === 'folder' && path.startsWith(`${change.path}/`))) {
        const owner = { path };
        this.placeholderOwners.set(state.nodeId, owner);
        // Do this before any later rename can carry the recovered ownership. A
        // persisted row alone cannot prove that a missing source moved to a user file.
        if (await this.deps.adapter.stat(owner.path) === null) this.placeholderOwners.delete(state.nodeId);
      }
    }
    const transfers = await this.deps.store.transfers();
    transfers.sort((a, b) => a.queuedAt - b.queuedAt || a.nodeId.localeCompare(b.nodeId));
    for (const transfer of transfers) {
      this.uploads.set(transfer.nodeId, transfer);
      this.queuedAt = Math.max(this.queuedAt, transfer.queuedAt);
      if (transfer.quotaBlocked && transfer.acknowledgedSeq === undefined) {
        const node = this.node(transfer.nodeId);
        if (node) {
          const binding = await this.deps.store.getBinding();
          const owner = binding?.role && binding.role !== 'owner' ? binding.ownerName ?? 'the owner' : 'you';
          this.quotaBlocked = { nodeId: node.id, path: node.path, owner };
          this.scheduleQuotaRetry();
        }
      }
      // A read-only restore drains downloads. Let the writable start enqueue
      // retained uploads, or the viewer check would revoke their intent IDs.
      if (!this.deps.roleGate?.restoring) this.addJob(transfer.nodeId, 'up');
    }
    this.loaded = true;
    this.initialDeletes.length = 0;
  }

  private node(nodeId: string): LocalNode | null {
    if (this.removing.has(nodeId)) return null;
    const node = this.deps.nodes().get(nodeId);
    return node?.kind === 'file' && !node.removalAttempted && !node.removalProtected ? node : null;
  }

  private async preserveDetachedPlaceholder(nodeId: string): Promise<void> {
    const owner = this.placeholderOwners.get(nodeId);
    if (!owner || this.node(nodeId)?.path === owner.path) return;
    const path = owner.path;
    const stat = await this.deps.adapter.stat(path);
    if (stat?.size !== 0 || this.placeholderOwners.get(nodeId) !== owner || owner.path !== path) return;
    // A new node can occupy this path before reconciliation reaches the original
    // receipt. Retain cleanup authority as well as the upload exclusion.
    await this.mutate(() => this.deps.store.mutate({ putUnsyncable: [{
      nodeId, path, kind: 'file', reason: 'preserved-local', placeholderArtifact: true,
    }] }));
  }

  private async saveState(state: FileState): Promise<void> {
    const stored: OwnedFileState = { ...state };
    const previous = this.states.get(state.nodeId);
    const history = new Set([...(previous?.placeholderHistory ?? []), ...(stored.placeholderHistory ?? [])]);
    if (previous?.placeholderPath !== undefined) history.add(previous.placeholderPath);
    delete stored.placeholderPath;
    if (state.status === 'placeholder') {
      const owner = this.placeholderOwners.get(state.nodeId);
      if (owner) {
        stored.placeholderPath = owner.path;
        history.add(owner.path);
      } else {
        stored.status = 'placeholder-pending';
        stored.placeholderRevoked = true;
      }
    } else this.placeholderOwners.delete(state.nodeId);
    if (history.size > 0) stored.placeholderHistory = [...history];
    for (const path of history) this.placeholderLocations.add(path);
    await this.mutate(() => this.deps.store.putFileState(stored));
    this.states.set(state.nodeId, stored);
    this.deps.onStatus();
  }

  private async pin(nodeId: string): Promise<void> {
    const node = this.node(nodeId);
    if (!node) return;
    const state = this.states.get(nodeId) ?? remoteState(node, false);
    await this.saveState({ ...state, pinned: true });
  }

  /** Use normal download policy without pinning every attachment. Propagate failures to the reset journal. */
  async restoreSharedFiles(): Promise<void> {
    await this.run(async () => {
      for (const node of this.deps.nodes().values()) if (node.kind === 'file') await this.reconcile(node.id, true);
      await this.drain();
    });
    await this.waitForLaneJobs();
  }

  private async reconcile(nodeId: string, remote: boolean): Promise<void> {
    if (this.deps.roleGate?.restoring && this.deps.roleGate.retainedNodeIds.has(nodeId)) return;
    await this.flushOwnership();
    const node = this.node(nodeId);
    if (!node || this.disposed) return;
    const pending = this.deps.roleGate?.restoring ? [] : await this.deps.pendingLocalChanges?.() ?? [];
    if (pending.some((change) => {
      if (change.type !== 'rename' && change.type !== 'delete') return false;
      const path = change.type === 'rename' ? change.oldPath : change.path;
      return nameKey(node.path) === nameKey(path) || nameKey(node.path).startsWith(`${nameKey(path)}/`);
    })) return;
    if (this.deps.roleGate?.role() === 'viewer' && this.uploads.has(nodeId)) {
      await this.deps.roleGate.discard(node.path);
      await this.deleteUpload(nodeId);
      await this.queueDownloadInternal(node, true);
      return;
    }
    // The durable queue proves ownership of an unsent local file even before its first FileState.
    if (this.uploads.has(nodeId)) { this.addJob(nodeId, 'up'); return; }
    const state = this.stateFor(node);
    const content = contentOf(node);
    const ownership = this.ownershipTail;
    const stat = await this.deps.adapter.stat(node.path);
    if (this.disposed) return;
    if (ownership !== this.ownershipTail || this.node(nodeId)?.path !== node.path) {
      await this.reconcile(nodeId, remote);
      return;
    }
    if (stat === null) {
      await this.preserveDetachedPlaceholder(nodeId);
      this.placeholderOwners.delete(nodeId);
      if (state?.incoming && content === null && !node.incoming) { await this.forget(nodeId); return; }
      if (remote) await this.queueDownloadInternal(node, true);
      return;
    }
    if (!state || state.status === 'placeholder-pending') {
      if (content !== null || state?.status === 'placeholder-pending' && node.incoming) {
        // Do not allocate an oversized, untracked local file just to resolve an occupied path.
        if (content !== null && stat.size <= this.maxBytes()) {
          const disk = await this.readDisk(nodeId);
          if (!disk) return;
          if (disk.sha256 === content.sha256) {
            await this.recordSynced(nodeId, content, disk);
            return;
          }
        }
        await this.split(node);
        await this.queueDownloadInternal(node);
        return;
      }
    } else if (state.status === 'placeholder') {
      // The server descriptor in this state is not a baseline for the local empty file.
      if (stat.size === 0) {
        if (state.incoming && content === null && !node.incoming) {
          if (await this.deleteEmptyPlaceholder(node, true)) await this.forget(nodeId);
          else await this.reconcile(nodeId, remote);
          return;
        }
        if (remote) await this.queueDownloadInternal(node);
        return;
      }
    } else if (remote && (state.versionId !== null || state.status === 'too-large') && sameStat(stat, state)
        && (!this.deps.knownDiskHash || this.deps.knownDiskHash(node.path, stat) === state.sha256)) {
      await this.queueDownloadInternal(node);
      return;
    }
    if (stat.size > this.maxBytes()) {
      if (this.deps.roleGate?.role() === 'viewer') {
        await this.deps.roleGate.discard(node.path);
        await this.queueDownloadInternal(node, true);
        return;
      }
      await this.markTooLarge(node, stat);
      if (remote) await this.queueDownloadInternal(node);
      return;
    }
    const disk = await this.readDisk(nodeId);
    if (!disk || this.disposed) return;
    if (state?.status === 'placeholder' && disk.size === 0) return;
    if (content !== null && disk.sha256 === content.sha256) {
      await this.recordSynced(nodeId, content, disk);
    } else if (state?.versionId != null && state.status !== 'placeholder' && state.sha256 === disk.sha256) {
      await this.saveState({ ...state, mtime: disk.mtime, size: disk.size, status: 'synced' });
      if (remote) await this.queueDownloadInternal(node);
    } else {
      await this.queueUpload(nodeId, disk);
    }
  }

  private maxBytes(): number { return Math.min(this.deps.maxFileBytes(), this.serverMaxBytes); }

  private async readDisk(
    nodeId: string, limit = this.maxBytes(), retainData = false, step: DownloadStep = perform,
  ): Promise<DiskSnapshot | null> {
    while (!this.disposed) {
      const node = this.node(nodeId);
      if (!node) return null;
      try {
        const before = await step(() => this.deps.adapter.stat(node.path));
        if (this.node(nodeId)?.path !== node.path) continue;
        if (before === null || this.disposed) return null;
        // Every reconciliation read (local, remote, or recursive) shares this
        // budget. Check the read's own stat, not the earlier eligibility stat.
        // Deferral must not mark too-large or look like a missing disk snapshot.
        if (before.size > this.interleavedReadLimit) throw new InterleavedReadDeferred();
        if (before.size > limit) { await step(() => this.markTooLarge(node, before)); return null; }
        const release = this.activeJob?.nodeId === nodeId && !this.downloadBufferHeld ? () => undefined
          : this.downloadBufferHeld || this.interleavedReadLimit !== Infinity ? this.deps.byteBudget.tryRead(before.size)
          : await this.deps.byteBudget.read(before.size);
        if (release === null) throw new InterleavedReadDeferred();
        try {
          if (this.disposed) return null;
          const data = await step(() => this.deps.adapter.readBinary(node.path));
          const sha256 = await step(() => sha256Bytes(data));
          const after = await step(() => this.deps.adapter.stat(node.path));
          if (this.disposed) return null;
          if (this.node(nodeId)?.path === node.path && after !== null &&
              sameStat(before, after) && data.length === after.size) {
            // Retained sender data belongs to the primary transfer lease.
            return { data: retainData ? data : null, sha256, ...after, path: node.path };
          }
        } finally { release(); }
      } catch (error: unknown) {
        // Reconciliation may follow a changed placement; guarded download reads abort.
        if (error instanceof DownloadChanged || error instanceof InterleavedReadDeferred ||
            this.node(nodeId)?.path === node.path) throw error;
      }
    }
    return null;
  }

  private async readWrittenFile(written: WrittenFile, limit: number): Promise<DiskSnapshot | null> {
    while (!this.disposed && written.valid) {
      await this.flushOwnership();
      const path = written.path;
      let identity = written.stat;
      try {
        const before = await this.deps.adapter.stat(path);
        await this.flushOwnership();
        if (path !== written.path || identity !== written.stat) continue;
        if (!written.valid || before === null || before.size > limit ||
            identity !== null && !sameStat(before, identity)) return null;
        // This is the post-write stat, not the placeholder's pre-write baseline.
        written.stat ??= before;
        identity = written.stat;
        const data = await this.deps.adapter.readBinary(path);
        const sha256 = await sha256Bytes(data);
        const after = await this.deps.adapter.stat(path);
        await this.flushOwnership();
        if (path !== written.path || identity !== written.stat) continue;
        if (!written.valid || after === null || !sameStat(identity, after) || data.length !== after.size) return null;
        return { data: null, sha256, ...after, path };
      } catch (error: unknown) {
        await this.flushOwnership();
        if (path === written.path && identity === written.stat) {
          if (!written.valid || await this.deps.adapter.stat(path) === null) return null;
          throw error;
        }
        // Retry only a rename of this write that FileManager actually observed.
      }
    }
    return null;
  }

  private async recordSynced(nodeId: string, content: FileContent, stat: { mtime: number; size: number }): Promise<void> {
    await this.saveState({
      nodeId, versionId: content.version_id, sha256: content.sha256, size: stat.size, mtime: stat.mtime,
      seq: content.seq,
      status: 'synced', pinned: this.states.get(nodeId)?.pinned ?? false,
    });
  }

  private async markTooLarge(node: LocalNode, stat: { mtime: number; size: number }): Promise<void> {
    const state = this.stateFor(node);
    await this.saveState({
      nodeId: node.id, versionId: state?.versionId ?? null, sha256: state?.sha256 ?? null,
      mtime: stat.mtime, size: stat.size, status: 'too-large', pinned: state?.pinned ?? false,
      ...(state?.seq === undefined ? {} : { seq: state.seq }),
    });
    await this.deleteUpload(node.id, true);
    if (state?.status !== 'too-large') this.deps.onNotice({ kind: 'too-large', path: node.path });
  }

  private async split(node: LocalNode, localOnly?: boolean): Promise<void> {
    if (this.removing.has(node.id)) return;
    if (this.deps.roleGate?.role() === 'viewer') {
      await this.deps.roleGate.discard(node.path);
      return;
    }
    // Pending creation proves intent, not ownership. An empty occupant may be our
    // interrupted create; preserve it locally through every occupied-path caller.
    const crashArtifact = localOnly === undefined && this.stateFor(node)?.status === 'placeholder-pending' &&
      !this.states.get(node.id)?.placeholderRevoked && (await this.deps.adapter.stat(node.path))?.size === 0;
    if (crashArtifact) localOnly = true;
    const path = localOnly
      ? await this.mutate(() => this.deps.splitOccupied(node.id, true))
      : await this.mutate(() => this.deps.splitOccupied(node.id));
    if (crashArtifact && path !== null) {
      const record = (await this.deps.store.unsyncable()).find((entry) => entry.path === path);
      if (record) await this.mutate(() => this.deps.store.mutate({
        putUnsyncable: [{ ...record, placeholderArtifact: true }],
      }));
    }
    if (this.disposed) return;
    if (await this.deps.adapter.stat(node.path) !== null) {
      throw new Error('Occupied attachment path was not preserved');
    }
  }

  private async queueUpload(nodeId: string, disk: DiskSnapshot): Promise<void> {
    if (this.deps.roleGate?.role() === 'viewer') {
      const node = this.node(nodeId);
      if (node) {
        await this.deps.roleGate.discard(node.path);
        await this.deleteUpload(nodeId);
        await this.queueDownloadInternal(node, true);
      }
      return;
    }
    this.checkRecoveredUpload(nodeId, disk.sha256);
    const existing = this.uploads.get(nodeId);
    const same = existing?.sha256 === disk.sha256;
    if (existing && !same) await this.cancelTransfer(existing);
    if (!same) this.uploadFailures.delete(nodeId);
    const transfer: Transfer & { intentId: string } = {
      nodeId, uploadId: existing?.sha256 === disk.sha256 ? existing.uploadId : null,
      intentId: same && existing.intentId ? existing.intentId : newId(),
      ...(same && existing.acknowledgedSeq !== undefined ? { acknowledgedSeq: existing.acknowledgedSeq } : {}),
      sha256: disk.sha256, size: disk.size,
      baseVersionId: same && existing.intentId ? existing.baseVersionId
        : this.uploadBase(nodeId),
      queuedAt: existing?.queuedAt ?? Math.max(this.deps.clock.now(), this.queuedAt + 1),
    };
    await this.mutate(() => this.deps.store.putTransfer(transfer));
    this.uploads.set(nodeId, transfer);
    this.queuedAt = Math.max(this.queuedAt, transfer.queuedAt);
    this.addJob(nodeId, 'up');
    try { await this.announce(nodeId, disk); } catch {
      // The durable intent remains queued. The sender repeats the idempotent start
      // and owns quota, capacity, network and mismatch recovery in its turn.
    }
  }

  private checkRecoveredUpload(nodeId: string, sha256: string): void {
    const expected = this.node(nodeId)?.recoverySha256;
    if (expected && expected !== sha256) throw new Error('Attachment changed during recovery');
  }

  /** Every start, including a lookup of a committed intent, can discover a root split. */
  private async startIntent(transfer: Transfer): Promise<StartUploadResponse> {
    const { nodeId, intentId, sha256, size, baseVersionId } = transfer;
    if (!intentId) throw invalidResponse();
    this.checkRecoveredUpload(nodeId, sha256);
    return this.uploadMutation(nodeId, () => this.deps.api.startUpload(this.deps.vaultId, {
      intent_id: intentId, node_id: nodeId, sha256, size, base_version_id: baseVersionId,
    })).catch((error: unknown) => {
      if (error instanceof SyncApiError && error.kind === 'moved' && error.details && 'rootId' in error.details) {
        this.handedOver.add(nodeId);
        this.removeJobs(nodeId);
        this.deps.onMoved?.(error.details.rootId);
      }
      throw error;
    });
  }

  private async announce(nodeId: string, disk: DiskSnapshot): Promise<StartUploadResponse | null> {
    const node = this.node(nodeId);
    if (!node || this.disposed || !await this.mayUploadEmpty(node, disk)) return null;
    if (this.deps.accessReady?.() === false) throw new Error('Attachment upload is waiting for access');
    const transfer = this.uploads.get(nodeId);
    if (!transfer?.intentId || transfer.sha256 !== disk.sha256) throw invalidResponse();
    // Keep an admission slot for every earlier unannounced job. Otherwise a
    // transient failure at the head lets later reservations consume all eight.
    const ahead = [...this.uploads.values()].filter((item) => item.queuedAt < transfer.queuedAt && item.uploadId === null);
    const reserved = [...this.uploads.values()].filter((item) => item.uploadId !== null).length;
    if (transfer.uploadId === null && ahead.length + reserved >= 8 && this.activeJob?.nodeId !== nodeId) return null;
    if (transfer.uploadId === null && reserved >= 8 && this.activeJob?.nodeId === nodeId) {
      const later = [...this.uploads.values()].reverse().find((item) => item.nodeId !== nodeId && item.uploadId !== null);
      if (later) {
        // Preserve the old intent durably until cancellation succeeds. Retrying
        // after either a network failure or crash repeats the idempotent cancel.
        await this.cancelTransfer(later);
        const fresh = { ...later, uploadId: null, intentId: newId() };
        await this.mutate(() => this.deps.store.putTransfer(fresh));
        this.uploads.set(later.nodeId, fresh);
      }
    }
    const started = await this.startIntent(transfer);
    if (started.status === 'committed') {
      if (started.result === null) throw invalidResponse();
    } else {
      if (started.upload_id === null || !Number.isSafeInteger(started.piece_bytes) || started.piece_bytes <= 0) {
        throw invalidResponse();
      }
      const checkpoint = { ...transfer, uploadId: started.upload_id };
      await this.mutate(() => this.deps.store.putTransfer(checkpoint));
      this.uploads.set(nodeId, checkpoint);
    }
    const key = `${nodeId}:${disk.sha256}`;
    if (!this.announced.has(key)) {
      this.announced.add(key);
      try { this.deps.afterAnnounce(nodeId, disk.sha256, disk.path, { size: disk.size, mtime: disk.mtime }); } catch {
        // Optional preview work cannot delay or fail piece sending.
      }
    }
    return started;
  }

  private uploadBase(nodeId: string): string | null {
    const state = this.states.get(nodeId);
    return state?.status === 'placeholder' ? this.node(nodeId)?.contentVersionId ?? null : state?.versionId ?? null;
  }

  /** Removal revokes both early announcements and lane uploads across their awaits. */
  private async uploadMutation<T>(nodeId: string, write: () => Promise<T>): Promise<T> {
    const epoch = this.uploadEpochs.get(nodeId) ?? 0;
    const check = () => {
      if (this.node(nodeId) === null || (this.uploadEpochs.get(nodeId) ?? 0) !== epoch) {
        throw new Error('Attachment upload was removed');
      }
    };
    check();
    const result = await this.mutate(write);
    check();
    return result;
  }

  private async deleteUpload(nodeId: string, reconcileRemote = false, acknowledged = false): Promise<void> {
    const hadUpload = this.uploads.has(nodeId);
    const transfer = this.uploads.get(nodeId);
    if (transfer && !acknowledged) await this.cancelTransfer(transfer);
    await this.mutate(() => this.deps.store.deleteTransfer(nodeId));
    this.uploads.delete(nodeId);
    if (this.quotaBlocked?.nodeId === nodeId) this.clearQuotaPark();
    this.uploadFailures.delete(nodeId);
    this.removeJobs(nodeId, 'up');
    // Remote hooks may have run while this transfer owned the path. An abandoned upload
    // must reconsider the current nodes() content, even with no further hook or restart.
    if (hadUpload && reconcileRemote) void this.enqueueHook(nodeId, 'remote');
  }

  private async cancelTransfer(transfer: Transfer): Promise<void> {
    if (this.deps.roleGate?.role() === 'viewer') return;
    const { intentId, uploadId } = transfer;
    if (intentId) await this.mutate(() => this.deps.api.cancelUploadIntent(intentId));
    // Pre-intent v6 rows can only cancel a known upload; never start work for cleanup.
    else if (uploadId !== null) await this.mutate(() => this.deps.api.cancelUpload(uploadId));
  }

  private async queueDownloadInternal(node: LocalNode, missing = false): Promise<void> {
    const content = contentOf(node);
    if (this.uploads.has(node.id) || this.disposed) return;
    if (content === null) {
      if (node.incoming) await this.materializePlaceholder(node);
      return;
    }
    const state = this.stateFor(node);
    if (!missing && state?.versionId === content.version_id && state.sha256 === content.sha256 &&
        (state.status === 'synced' || state.status === 'too-large')) return;
    if (!await this.shouldDownload(node, content, state)) {
      await this.materializePlaceholder(node);
      return;
    }
    this.addJob(node.id, 'down');
  }

  private async shouldDownload(
    node: LocalNode,
    content: FileContent,
    state: FileState | undefined,
  ): Promise<boolean> {
    if (state?.pinned === true || state?.status === 'synced' || state?.status === 'too-large' || content.size === 0) {
      return true;
    }
    return await this.downloadMode(node) === 'available-offline';
  }

  private async downloadMode(node: LocalNode): Promise<DownloadMode> {
    return this.deps.downloadMode === undefined
      ? this.deps.isMobile ? 'notes-downloaded' : 'available-offline'
      : this.deps.downloadMode(folderChain(node, this.deps.nodes()));
  }

  private async materializePlaceholder(node: LocalNode): Promise<void> {
    const state = this.stateFor(node);
    const previousVersionId = state?.status === 'placeholder' ? state.versionId : null;
    const descriptor = remoteState(node, state?.pinned ?? false);
    const stat = await this.deps.adapter.stat(node.path);
    if (this.disposed) return;
    if (this.node(node.id)?.path !== node.path) { await this.reconcile(node.id, true); return; }
    if (stat !== null) {
      if (this.ownsPlaceholder(node) && stat.size === 0) {
        // Progress and thumbnail signals live on LocalNode, not on the durable receipt.
        if (state?.versionId !== descriptor.versionId || state.sha256 !== descriptor.sha256 ||
            state.size !== descriptor.size || state.incoming !== descriptor.incoming) {
          await this.saveState({ ...descriptor, status: 'placeholder', mtime: stat.mtime });
        }
        if (descriptor.sha256 !== null && (descriptor.sha256 !== state?.sha256 ||
            descriptor.versionId !== previousVersionId)) {
          this.prefetchThumbnail(node.id, descriptor.sha256);
        }
      } else {
        // A pending row (including a migrated v6 row) proves intent, not ownership.
        // Even an empty occupied path must be linked or preserved beside.
        await this.reconcile(node.id, false);
      }
      return;
    }
    this.placeholderLocations.add(node.path);
    this.revokedOwners.delete(node.id);
    await this.saveState({ ...descriptor, placeholderHistory: [node.path] });
    if (this.node(node.id)?.path !== node.path) { await this.reconcile(node.id, true); return; }
    const owner = { path: node.path };
    this.placeholderOwners.set(node.id, owner);
    let created: boolean;
    try {
      ({ created } = await this.writeLocalFile(node.id, async () => {
        const created = await this.mutate(() => this.deps.adapter.createEmptyFile(node.path));
        const revision = this.deps.adapter.fileRevision(node.path);
        const receipt = created && revision !== null && this.placeholderOwners.get(node.id) === owner &&
          owner.path === node.path ? { path: node.path, revision, size: 0 } : null;
        return { created, receipt };
      }));
    } catch (error: unknown) { this.placeholderOwners.delete(node.id); throw error; }
    if (created) {
      await this.saveState({ ...descriptor, status: 'placeholder' });
      if (descriptor.sha256 !== null) {
        this.prefetchThumbnail(node.id, descriptor.sha256);
      }
      // A writer may have filled it during creation; handle those bytes as a same-node edit.
      await this.reconcile(node.id, false);
    } else {
      this.placeholderOwners.delete(node.id);
      if (await this.deps.adapter.stat(node.path) === null) throw new Error('Occupied attachment path is unavailable');
      await this.reconcile(node.id, true);
    }
  }

  private addJob(
    nodeId: string,
    direction: Job['direction'],
    priority: TransferPriority = direction === 'up' ? 'upload' : 'download',
  ): void {
    const existing = this.jobs.find((job) => job.nodeId === nodeId && job.direction === direction);
    if (existing !== undefined) {
      if (priority === 'demand') {
        this.jobPriorities.set(existing, priority);
        this.transferLane.reprioritize(this.laneScope, existing.nodeId, existing.direction, priority);
      }
      return;
    }
    const job = { nodeId, direction };
    this.jobs.push(job);
    this.jobPriorities.set(job, priority);
    this.deps.onStatus();
  }

  private removeJobs(nodeId: string, direction?: Job['direction']): void {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      const job = this.jobs[i]!;
      if (job.nodeId === nodeId && (direction === undefined || job.direction === direction)) {
        this.jobs.splice(i, 1);
        this.jobPriorities.delete(job);
      }
    }
  }

  private async drain(requested?: ReadonlySet<string>): Promise<void> {
    if (requested !== undefined) {
      for (const job of this.jobs) {
        if (requested.has(job.nodeId)) {
          this.jobPriorities.set(job, 'demand');
          this.transferLane.reprioritize(this.laneScope, job.nodeId, job.direction, 'demand');
        }
      }
    }
    this.scheduleJobs();
  }

  private scheduleJobs(): void {
    if (this.disposed || this.retryTimer !== null) return;
    for (const job of [...this.jobs]) {
      if (this.handedOver.has(job.nodeId)) continue;
      if (job.direction === 'up' && (this.quotaBlocked !== null || this.deps.accessReady?.() === false)) continue;
      const key = this.jobKey(job);
      if (this.laneJobs.has(key)) continue;
      const node = this.node(job.nodeId);
      const path = node?.path ?? '';
      const size = job.direction === 'up'
        ? this.uploads.get(job.nodeId)?.size ?? 0
        : node === null ? 0 : contentOf(node)?.size ?? 0;
      const pending = this.transferLane.submit({
        rootId: this.deps.vaultId,
        nodeId: job.nodeId,
        path,
        direction: job.direction,
        size,
        priority: this.jobPriorities.get(job) ?? (job.direction === 'up' ? 'upload' : 'download'),
        scope: this.laneScope,
        run: (signal) => this.executeJob(job, signal),
      });
      this.laneJobs.set(key, pending);
      void pending.then(() => this.finishLaneJob(key, pending), (error: unknown) => {
        this.jobErrors.set(key, error);
        this.finishLaneJob(key, pending);
      });
    }
  }

  private finishLaneJob(key: string, pending: Promise<void>): void {
    if (this.laneJobs.get(key) !== pending) return;
    this.laneJobs.delete(key);
    if (!this.disposed) this.scheduleJobs();
  }

  private async executeJob(job: Job, signal: TransferSignal): Promise<void> {
    if (this.disposed || this.retryTimer !== null || this.handedOver.has(job.nodeId)) return;
    if (job.direction === 'up' && (this.quotaBlocked !== null || this.deps.accessReady?.() === false)) return;
    await this.waitForLocalCreates();
    signal.throwIfAborted();
    const node = this.node(job.nodeId);
    if (node === null) {
      this.removeJobs(job.nodeId);
      if ((await this.deps.store.nodes()).some((row) => row.id === job.nodeId)) return;
      await this.deleteUpload(job.nodeId);
      return;
    }
    const release = await this.deps.byteBudget.beginTransfer(signal);
    this.activeJob = job;
    this.activeSignal = signal;
    this.transferActive = true;
    const key = this.jobKey(job);
    this.jobErrors.delete(key);
    try {
      signal.throwIfAborted();
      if (job.direction === 'up') await this.upload(job.nodeId);
      else if (job.restoreCurrent?.() !== false) await this.fetchFile(job.nodeId);
      signal.throwIfAborted();
      if (this.disposed) return;
      this.removeJobs(job.nodeId, job.direction);
      this.retryMs = INITIAL_RETRY_MS;
      this.uploadFailures.delete(job.nodeId);
    } catch (error: unknown) {
      if (signal.aborted) throw error;
      if (this.handedOver.has(job.nodeId)) return;
      if (this.disposed) return;
      if (job.restoreCurrent?.() === false) {
        this.removeJobs(job.nodeId, 'down');
        return;
      }
      // Upload mutations already rechecked this refusal in mutate().
      if (job.direction === 'down' && error instanceof SyncApiError && error.kind === 'not_found') {
        const access = await this.deps.checkAccess?.('refusal');
        if (access === 'changed' || access === 'lost') return;
      }
      if (this.disposed) return;
      this.jobErrors.set(key, error);
      if (job.direction === 'up') this.uploadFailures.set(job.nodeId, (this.uploadFailures.get(job.nodeId) ?? 0) + 1);
      let failLane = false;
      try {
        if (job.direction === 'up' && error instanceof SyncApiError && error.kind === 'quota_exceeded') {
          await this.parkQuota(node, error);
        } else if (job.direction === 'up' && error instanceof SyncApiError && error.kind === 'file_too_large') {
          if (error.details && 'maxFileBytes' in error.details) this.serverMaxBytes = error.details.maxFileBytes;
          const stat = await this.deps.adapter.stat(node.path);
          if (this.disposed) return;
          const refused = this.uploads.get(node.id);
          if (stat === null) {
            if (!this.deps.topDeleted?.()) await this.deleteUpload(node.id, true);
          } else if (stat.size <= this.maxBytes()) {
            const disk = await this.readDisk(node.id);
            if (this.disposed) return;
            if (disk && disk.sha256 !== refused?.sha256) await this.queueUpload(node.id, disk);
            else if (disk) await this.markTooLarge(node, disk);
          } else await this.markTooLarge(node, stat);
          this.uploadFailures.delete(job.nodeId);
        } else {
          if (job.direction === 'up' && error instanceof SyncApiError && error.kind === 'not_found') {
            const transfer = this.uploads.get(job.nodeId);
            if (transfer) {
              const fresh = { ...transfer, uploadId: null };
              if (this.disposed) return;
              await this.mutate(() => this.deps.store.putTransfer(fresh));
              this.uploads.set(job.nodeId, fresh);
            }
          }
          this.scheduleRetry();
          failLane = true;
        }
      } catch (handlingError: unknown) {
        if (!this.disposed) throw handlingError;
      }
      if (failLane) throw error;
    } finally {
      release();
      this.activeJob = null;
      this.activeSignal = null;
      this.transferActive = false;
      this.progress = null;
      this.deps.onStatus();
      if (!this.disposed) {
        await this.run(async () => {
          await this.serviceHooks();
          await this.announcePending(job.nodeId);
        });
      }
    }
  }

  private async waitForLocalCreates(): Promise<void> {
    const creates = this.deps.localCreatesPending?.();
    if (!creates) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.deps.clock.clearTimeout(timer);
        this.settleCreates = null;
        resolve();
      };
      const timer = this.deps.clock.setTimeout(finish, 1_000);
      this.settleCreates = finish;
      void creates.then(finish, finish);
    });
  }

  private jobKey(job: Job): string { return `${job.direction}:${job.nodeId}`; }

  private async waitForLaneJobs(keys?: ReadonlySet<string>, throwErrors = true): Promise<void> {
    while (true) {
      const pending = [...this.laneJobs]
        .filter(([key]) => keys === undefined || keys.has(key))
        .map(([, job]) => job);
      if (pending.length === 0) break;
      if (throwErrors) await Promise.all(pending);
      else await Promise.allSettled(pending);
    }
    const failed = [...this.jobErrors].find(([key]) => keys === undefined || keys.has(key));
    if (throwErrors && failed !== undefined) {
      this.jobErrors.delete(failed[0]);
      throw failed[1];
    }
  }

  private async announcePending(failedOrCompleted: string): Promise<void> {
    if (this.quotaBlocked !== null) return;
    for (const job of [...this.jobs]) {
      const transfer = this.uploads.get(job.nodeId);
      if (this.disposed || job.nodeId === failedOrCompleted || job.direction !== 'up' || !transfer ||
          transfer.uploadId !== null || transfer.acknowledgedSeq !== undefined) continue;
      if ([...this.uploads.values()].filter((item) => item.uploadId !== null).length >= 8) break;
      try {
        const disk = await this.readDisk(job.nodeId);
        if (disk) await this.queueUpload(job.nodeId, disk);
      } catch { this.scheduleRetry(); }
    }
  }

  private async upload(nodeId: string): Promise<void> {
    // Preservation before remote removal also uses the primary slot, even
    // though it runs outside drain and may begin before normal synchronization.
    const release = this.activeJob === null ? await this.deps.byteBudget.beginTransfer() : null;
    if (release) this.activeJob = { nodeId, direction: 'up' };
    try {
      await this.uploadAttempt(nodeId);
    } catch (error: unknown) {
      if (error instanceof SyncApiError && error.kind === 'upload_mismatch') {
        const transfer = this.uploads.get(nodeId);
        if (transfer) {
          // Keep the old cleanup record until cancellation succeeds. A crash after
          // cancellation simply repeats this idempotent operation on the next retry.
          await this.cancelTransfer(transfer);
          const fresh: Transfer = {
            nodeId, uploadId: null, intentId: newId(), sha256: transfer.sha256, size: transfer.size,
            baseVersionId: this.uploadBase(nodeId) ?? this.node(nodeId)?.contentVersionId ?? null,
            queuedAt: transfer.queuedAt,
          };
          await this.mutate(() => this.deps.store.putTransfer(fresh));
          this.uploads.set(nodeId, fresh);
        }
      }
      throw error;
    } finally {
      if (release) {
        this.activeJob = null;
        this.progress = null;
        release();
        this.deps.onStatus();
      }
    }
  }

  private async uploadAttempt(nodeId: string): Promise<void> {
    while (!this.disposed) {
      if (this.progress) {
        this.progress = null;
        this.deps.onStatus();
      }
      const node = this.node(nodeId);
      if (!node) return;
      const stat = await this.deps.adapter.stat(node.path);
      if (stat === null) {
        if (!this.deps.topDeleted?.()) await this.deleteUpload(nodeId, true);
        return;
      }
      if (stat.size > this.maxBytes()) { await this.markTooLarge(node, stat); return; }
      const disk = await this.readDisk(nodeId, this.maxBytes(), true);
      if (this.disposed) return;
      if (!disk) {
        if (!this.deps.topDeleted?.()) await this.deleteUpload(nodeId, true);
        return;
      }
      // The sender owns the bytes now, including while persisting or announcing
      // a new intent. Keep that evidence until commit or abandonment.
      this.setProgress(disk.path, 'up', 0, disk.size);
      const previous = this.stateFor(node);
      if (!await this.mayUploadEmpty(node, disk)) {
        await this.deleteUpload(nodeId);
        return;
      }
      const checkpoint = this.uploads.get(nodeId);
      if (checkpoint?.acknowledgedSeq !== undefined && checkpoint.sha256 !== disk.sha256 &&
          checkpoint.acknowledgedSeq > (previous?.seq ?? -1)) {
        disk.data = null;
        // Finish the committed intent before comparing a newer edit with the old receipt.
        // This also gives the replacement its correct base version across another retry.
        const recovered = await this.startIntent(checkpoint);
        if (recovered.status !== 'committed' || recovered.result?.node.content?.seq !== checkpoint.acknowledgedSeq) {
          throw invalidResponse();
        }
        // The original mtime is unknown. Never give the acknowledged bytes the new edit's stat.
        await this.finishUpload(nodeId, { ...checkpoint, path: node.path, mtime: 0, data: null }, recovered.result);
        await this.reconcile(nodeId, false);
        if (!this.uploads.has(nodeId)) return;
        continue;
      }
      if (previous?.status === 'synced' && previous.versionId !== null && previous.sha256 === disk.sha256) {
        disk.data = null;
        await this.saveState({ ...previous, mtime: disk.mtime, size: disk.size });
        await this.deleteUpload(nodeId, true);
        return;
      }
      const sent = await this.sendUpload(nodeId, disk);
      if (this.disposed) return;
      if (sent === null) continue;
      if (typeof sent === 'string') {
        // sendUpload released the original payload and its piece views before this reread.
        // Deleting the placement is a Leave decision, not a content delete.
        // All pieces of this exact snapshot are already on the server.
        const current = await this.readDisk(nodeId);
        const latest = current ?? (this.deps.topDeleted?.() && this.node(nodeId)?.path === disk.path &&
          !await this.deps.adapter.pathExists(disk.path) ? disk : null);
        if (this.disposed) return;
        if (!latest) { await this.deleteUpload(nodeId, true); return; }
        if (latest.sha256 !== disk.sha256) continue;
        const committed = await this.uploadMutation(nodeId, () => this.deps.api.commitUpload(sent));
        if (this.disposed) return;
        await this.finishUpload(nodeId, latest, committed);
      } else await this.finishUpload(nodeId, disk, sent);
      if (this.disposed || this.deps.topDeleted?.()) return;
      await this.reconcile(nodeId, true);
      if (!this.uploads.has(nodeId)) return;
    }
  }

  /** S11: the single upload entry checks provenance across node identities, including
   * resumed transfers. A queued intent alone is never evidence of user content. */
  private async mayUploadEmpty(node: LocalNode, disk: DiskSnapshot): Promise<boolean> {
    if (this.deps.roleGate?.role() === 'viewer') return false;
    if (disk.size !== 0 || contentOf(node)?.size === 0) return true;
    const state = this.states.get(node.id);
    if (state?.status === 'synced' || state?.status === 'too-large' || state?.userContent) return true;
    if (this.placeholderLocations.has(disk.path) || state?.status === 'placeholder' ||
        state?.status === 'placeholder-pending' && !state.placeholderRevoked) return false;
    // An ordinary empty local file with no placeholder history is user content.
    // Persist the confirmation so its immutable upload intent can resume safely.
    await this.saveState({ ...remoteState(node, state?.pinned ?? false), userContent: true } as OwnedFileState);
    return true;
  }

  /** Owns the upload payload only until piece sending ends (including failure/restart). */
  private async sendUpload(nodeId: string, disk: DiskSnapshot): Promise<string | CommitResponse | null> {
    try {
      if (disk.data === null) throw invalidResponse();
      const transfer = this.uploads.get(nodeId);
      if (transfer?.sha256 !== disk.sha256 || !transfer.intentId) await this.queueUpload(nodeId, disk);
      if (this.disposed) return null;
      const started = await this.announce(nodeId, disk);
      if (started === null || this.disposed) return null;
      if (started.status === 'committed') {
        if (started.result === null) throw invalidResponse();
        return started.result;
      }
      const uploadId = started.upload_id;
      const pieceBytes = started.piece_bytes;
      if (uploadId === null || !Number.isSafeInteger(pieceBytes) || pieceBytes <= 0) throw invalidResponse();
      const checkpoint = this.uploads.get(nodeId);
      const missing = [...new Set(started.missing)].sort((a, b) => a - b);
      if (missing.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= Math.ceil(disk.size / pieceBytes))) {
        throw invalidResponse();
      }
      let done = disk.size - missing.reduce((total, index) => total + Math.min(pieceBytes, disk.size - index * pieceBytes), 0);
      this.setProgress(disk.path, 'up', done, disk.size);
      for (const index of missing) {
        if (this.disposed) return null;
        const current = this.node(nodeId);
        const currentStat = current ? await this.deps.adapter.stat(current.path) : null;
        if (current?.path !== disk.path || (currentStat === null ? !this.deps.topDeleted?.() : !sameStat(currentStat, disk))) return null;
        const piece = disk.data.subarray(index * pieceBytes, Math.min((index + 1) * pieceBytes, disk.size));
        const hash = await sha256Bytes(piece);
        if (this.disposed) return null;
        await this.uploadMutation(nodeId, () => this.deps.api.putPiece(uploadId, index, piece, hash));
        if (this.disposed) return null;
        done += piece.length;
        this.setProgress(disk.path, 'up', done, disk.size);
        await this.serviceBetweenSteps({ nodeId, direction: 'up' });
        if (this.disposed || this.uploads.get(nodeId) !== checkpoint) return null;
      }
      return uploadId;
    } finally {
      disk.data = null;
    }
  }

  private async finishUpload(nodeId: string, disk: DiskSnapshot, result: CommitResponse): Promise<void> {
    const content = result.node.content;
    if (content === null || result.node.id !== nodeId || content.version_id !== result.version_id ||
        content.sha256 !== disk.sha256 || content.size !== disk.size) throw invalidResponse();
    const transfer = this.uploads.get(nodeId);
    if (transfer) {
      const checkpoint = { ...transfer, acknowledgedSeq: content.seq };
      delete checkpoint.quotaBlocked;
      await this.mutate(() => this.deps.store.putTransfer(checkpoint));
      this.uploads.set(nodeId, checkpoint);
      this.progress = null;
      this.deps.onStatus();
    }
    await this.mutate(() => this.deps.recordCommitted(nodeId, content));
    await this.recordSynced(nodeId, content, disk);
    await this.deleteUpload(nodeId, false, true);
    this.afterCommit(nodeId, content.sha256, disk.path);
    this.quotaNotified = false;
    if (result.replaced !== null) this.deps.onNotice({
      kind: 'replaced', path: this.node(nodeId)?.path ?? disk.path, deviceName: result.replaced.device_name,
    });
  }

  private afterCommit(nodeId: string, sha256: string, path: string): void {
    if (this.disposed) return;
    try { this.deps.afterCommit(nodeId, sha256, path); } catch {
      // Thumbnail work is optional and must never roll back an acknowledged commit.
    }
  }

  private prefetchThumbnail(nodeId: string, sha256: string): void {
    if (this.disposed) return;
    try { this.deps.prefetchThumbnail(nodeId, sha256); } catch {
      // Placeholder state is authoritative even when its optional preview cannot be queued.
    }
  }

  private async fetchFile(nodeId: string): Promise<void> {
    for (let attempt = 0; attempt < MAX_DOWNLOAD_RESOLUTIONS && !this.disposed; attempt++) {
      await this.flushOwnership();
      const node = this.node(nodeId);
      const content = node && contentOf(node);
      if (!node || !content || this.uploads.has(nodeId)) return;
      // The descriptor may have changed while an earlier version's ranges were in flight.
      if (!await this.shouldDownload(node, content, this.stateFor(node))) {
        await this.materializePlaceholder(node);
        return;
      }
      try {
        await this.fetchToDestination(node, content);
        return;
      } catch (error: unknown) {
        if (error instanceof InterleavedReadDeferred) {
          // Release the download before inspecting a changed destination that
          // cannot fit beside it. Reconciliation preserves/uploads its bytes;
          // the next attempt re-resolves both destination and remote version.
          await this.reconcile(nodeId, true);
          continue;
        }
        if (!(error instanceof DownloadChanged)) throw error;
        // Removal is cancellation; a moving destination must retain its job.
        if (!this.node(nodeId)) return;
      }
    }
    if (!this.disposed) throw new DownloadChanged();
  }

  private async fetchToDestination(node: LocalNode, content: FileContent): Promise<void> {
    const nodeId = node.id;
    const ownership = this.ownershipTail;
    const owner = this.placeholderOwners.get(nodeId);
    const ownerPath = owner?.path;
    const check = (checkOwner = true): void => {
      if (this.disposed) throw new Error('File synchronization was disposed');
      if (this.activeJob?.restoreCurrent?.() === false) throw new Error('Root changed during restoration');
      const current = this.node(nodeId);
      if (!current || current.path !== node.path || !sameContent(contentOf(current), content) ||
          ownership !== this.ownershipTail || checkOwner &&
          (owner !== this.placeholderOwners.get(nodeId) || owner?.path !== ownerPath)) throw new DownloadChanged();
    };
    // Every asynchronous pre-write transfer/guard uses the same destination boundary.
    // Check even a rejected read: a rename can make its old path disappear mid-read.
    const step: DownloadStep = async (operation) => {
      check();
      try { return await operation(); }
      finally { check(); }
    };
    // Non-write decisions still require the original destination. Saving a state
    // deliberately releases placeholder ownership, so ignore it on completion.
    const finish: DownloadStep = async (operation) => {
      check();
      try { return await operation(); }
      finally { check(false); }
    };
    await step(() => this.flushOwnership());
    const pieceBytes = this.deps.pieceBytes();
    if (!Number.isSafeInteger(pieceBytes) || pieceBytes <= 0) throw invalidResponse();
    // A large destination may never fit alongside the download. Use the
    // primary lease first and carry only a revision-bound digest across ranges.
    const state = this.stateFor(node);
    const initialRevision = this.deps.adapter.fileRevision(node.path);
    const prior = state?.status === 'synced' && !this.deps.byteBudget.canRead(state.size)
      ? await step(() => this.readDisk(nodeId, this.maxBytes(), false, step)) : null;
    // Exactly one destination buffer: ranges are copied at their offsets, never concatenated.
    this.downloadBufferHeld = true;
    try {
      let data: Uint8Array | null = new Uint8Array(content.size);
      this.setProgress(node.path, 'down', 0, content.size);
      for (let offset = 0; offset < content.size; offset += pieceBytes) {
        const end = Math.min(offset + pieceBytes, content.size);
        const piece = await step(() => this.deps.api.downloadRange(nodeId, content.version_id, offset, end - 1));
        if (this.disposed) return;
        if (piece.length !== end - offset) throw invalidResponse();
        data.set(piece, offset);
        this.setProgress(node.path, 'down', end, content.size);
        await step(() => this.serviceBetweenSteps({ nodeId, direction: 'down' }));
      }
      if (await step(() => sha256Bytes(data!)) !== content.sha256) throw invalidResponse();
      const revision = this.deps.adapter.fileRevision(node.path);
      const decision = await step(() => this.mayWrite(node, content, step, initialRevision === revision ? prior : null));
      if (revision === null || revision !== this.deps.adapter.fileRevision(node.path)) throw new DownloadChanged();
      if (decision.kind === 'synced') {
        await finish(() => this.recordSynced(nodeId, content, decision.disk));
        return;
      }
      if (decision.kind === 'upload') {
        await step(() => this.queueUpload(nodeId, decision.disk));
        return;
      }
      if (decision.kind === 'split') {
        if (decision.stat.size > this.maxBytes()) await finish(() => this.markTooLarge(node, decision.stat));
        // A split deliberately changes ownership. Resolve again afterward, using
        // the same bounded retry path as external moves.
        check(false);
        await this.split(node);
        throw new DownloadChanged();
      }
      // R10: no awaited operation between the final disk guard and writeBinary.
      // A writer racing the write call itself is outside the adapter's guarantee.
      check();
      const written: WrittenFile = { path: node.path, stat: null, valid: true };
      this.writtenFile = written;
      const retryOccupied = async (): Promise<never> => {
        written.valid = false;
        const current = this.node(nodeId);
        if (current) {
          await this.saveState(remoteState(current, this.states.get(nodeId)?.pinned ?? false));
          const stat = await this.deps.adapter.stat(current.path);
          if (stat !== null && this.node(nodeId)?.path === current.path) {
            // This occupant is not our write. Preserve it locally; do not adopt
            // its matching hash as a baseline or create an upload for a user file.
            await this.split(current, true);
          }
        }
        throw new DownloadChanged();
      };
      try {
        const { disk } = await this.writeLocalFile(nodeId, async () => {
          await this.mutate(() => this.deps.adapter.writeBinary(node.path, data!));
          data = null; // Release the destination before allocating the verification read.
          this.downloadBufferHeld = false;
          const revision = this.deps.adapter.fileRevision(node.path);
          const disk = await this.readWrittenFile(written, Math.max(content.size, this.maxBytes()));
          // A matching remote descriptor alone cannot identify a replacement.
          const receipt = disk?.path === node.path && written.valid && disk.sha256 === content.sha256 &&
            disk.size === content.size && revision !== null && revision === this.deps.adapter.fileRevision(node.path)
            ? { path: disk.path, revision, size: disk.size, mtime: disk.mtime } : null;
          return { disk, receipt };
        });
        if (this.disposed) return;
        if (!disk || this.node(nodeId)?.path !== disk.path) return await retryOccupied();
        if (disk.sha256 === content.sha256) {
          await this.recordSynced(nodeId, content, disk);
          await this.flushOwnership();
          if (!written.valid || this.node(nodeId)?.path !== written.path) return await retryOccupied();
          check(false);
        } else {
          // Another writer finished after us: never persist a synced state for its bytes.
          if (this.deps.roleGate?.role() === 'viewer') {
            await this.split(node);
            throw new DownloadChanged();
          }
          if (disk.size > this.maxBytes()) await finish(() => this.markTooLarge(node, disk));
          else await step(() => this.queueUpload(nodeId, disk));
        }
      } finally {
        this.writtenFile = null;
      }
    } finally { this.downloadBufferHeld = false; }
  }

  private async mayWrite(
    node: LocalNode, content: FileContent, step: DownloadStep, prior: DiskSnapshot | null,
  ): Promise<WriteDecision> {
    const stat = await step(() => this.deps.adapter.stat(node.path));
    if (stat === null) return { kind: 'write' };
    const state = this.stateFor(node);
    if (state?.status === 'placeholder' && stat.size === 0) return { kind: 'write' };
    if (state?.status === 'synced' && state.versionId !== null && sameStat(stat, state)
      && this.deps.knownDiskHash?.(node.path, stat) === state.sha256) return { kind: 'write' };
    if (stat.size > this.maxBytes()) return { kind: 'split', stat };
    const disk = prior && sameStat(stat, prior) ? prior
      : await step(() => this.readDisk(node.id, this.maxBytes(), false, step));
    if (!disk) throw new DownloadChanged();
    if (state?.status === 'placeholder' && disk.size === 0) return { kind: 'write' };
    if (disk.sha256 === content.sha256) return { kind: 'synced', disk };
    if (!state || state.status === 'placeholder-pending' || state.status === 'too-large') return { kind: 'split', stat };
    if (state.versionId !== null && state.status !== 'placeholder' && disk.sha256 === state.sha256) return { kind: 'write' };
    if (this.deps.roleGate?.role() === 'viewer') return { kind: 'split', stat };
    return { kind: 'upload', disk };
  }

  private setProgress(path: string, direction: 'up' | 'down', doneBytes: number, totalBytes: number): void {
    this.progress = { path, direction, doneBytes, totalBytes };
    this.activeSignal?.progress(doneBytes);
    this.deps.onStatus();
  }

  private scheduleRetry(): void {
    this.updateStart('arm');
  }

  /** The sole writer of the retry timer and publisher of startup state. */
  private updateStart(retry: 'arm' | 'clear' | 'keep', state = this.startState, attempt = this.startAttempt): void {
    if (attempt !== this.startAttempt) return;
    if (retry === 'clear') {
      if (this.retryTimer !== null) this.deps.clock.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    } else if (retry === 'arm' && !this.disposed && this.retryTimer === null) {
      this.retryTimer = this.deps.clock.setTimeout(() => {
        if (this.deps.accessReady?.() === false) {
          this.updateStart('clear');
          return;
        }
        // A new attempt clears the fired timer while publishing starting. A
        // joined attempt already reports starting but still must release the handle.
        if (this.started && this.needsReconciliation) {
          if (this.startJob !== null) this.updateStart('clear');
          void this.start().catch(() => undefined);
        } else {
          this.updateStart('clear');
          if (this.started) void this.run(() => this.flushHooks()).catch(() => this.scheduleRetry());
        }
      }, this.retryMs);
      this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    }
    if (state.state === 'starting') this.needsReconciliation = true;
    else if (state.state === 'started') this.needsReconciliation = false;
    this.startState = state.state === 'failed' ? { ...state, retryPending: this.retryTimer !== null } : state;
    this.deps.onStartState?.(this.startState);
  }

  private async parkQuota(node: LocalNode, error: SyncApiError): Promise<void> {
    const details = error.details;
    if (!details || !('owner' in details)) throw invalidResponse();
    const transfer = this.uploads.get(node.id);
    if (!transfer || transfer.acknowledgedSeq !== undefined) return;
    const parked = { ...transfer, quotaBlocked: true as const };
    await this.mutate(() => this.deps.store.putTransfer(parked));
    this.uploads.set(node.id, parked);
    this.quotaBlocked = { nodeId: node.id, path: node.path, owner: details.owner };
    this.storageInfo = { usedBytes: details.usedBytes, quotaBytes: details.quotaBytes };
    if (!this.quotaNotified) {
      this.quotaNotified = true;
      this.deps.onNotice({ kind: 'quota', path: node.path, ...details });
    }
    this.scheduleQuotaRetry();
  }

  private scheduleQuotaRetry(): void {
    if (this.quotaTimer === null && !this.disposed) this.quotaTimer = this.deps.clock.setTimeout(() => {
      this.quotaTimer = null;
      void this.run(async () => { await this.unparkQuota(); if (this.started) await this.drain(); })
        .catch(() => this.scheduleQuotaRetry());
    }, QUOTA_RETRY_MS);
  }

  private async unparkQuota(): Promise<void> {
    const nodeId = this.quotaBlocked?.nodeId;
    if (nodeId === undefined) return;
    const transfer = this.uploads.get(nodeId);
    if (transfer?.quotaBlocked) {
      const ready = { ...transfer };
      delete ready.quotaBlocked;
      await this.mutate(() => this.deps.store.putTransfer(ready));
      this.uploads.set(nodeId, ready);
    }
    this.clearQuotaPark();
    this.deps.onStatus();
  }

  private clearQuotaPark(): void {
    this.quotaBlocked = null;
    this.clearQuotaTimer();
  }

  private clearQuotaTimer(): void {
    if (this.quotaTimer !== null) this.deps.clock.clearTimeout(this.quotaTimer);
    this.quotaTimer = null;
  }
}

/** Keep local-only copies and orphaned placeholders out of discovery if the
 * same folder is later synced again without the original store. */
export async function reserveStoppedFiles(
  store: LocalStore, registry: Pick<Registry, 'reserveLocalPath' | 'setStoppedPlaceholders'>,
  root: Pick<RootRecord, 'rootId' | 'path' | 'kind'>,
): Promise<void> {
  const [states, nodes, preserved] = await Promise.all([store.fileStates(), store.nodes(), store.unsyncable()]);
  const paths = new Map(nodes.filter((node) => node.kind === 'file').map((node) => [node.id, node.path]));
  const absolute = (path: string) => root.kind === 'file' ? root.path : root.path ? `${root.path}/${path}` : path;
  const placeholders = new Set<string>();
  for (const row of preserved) {
    if (row.reason !== 'preserved-local') continue;
    if (row.placeholderArtifact) placeholders.add(absolute(row.path));
    else await registry.reserveLocalPath(absolute(row.path));
  }
  for (const state of states as OwnedFileState[]) {
    if (state.userContent || state.placeholderRevoked || state.status !== 'placeholder' && state.status !== 'placeholder-pending') continue;
    const path = state.placeholderPath ?? paths.get(state.nodeId);
    if (path !== undefined) placeholders.add(absolute(path));
  }
  if (placeholders.size) await registry.setStoppedPlaceholders(root.rootId, [...placeholders]);
}

/** An old placeholder path can only veto an upload. It never grants
 * ownership of the occupant, even if it is still empty. */
export async function recoverStoppedPlaceholders(store: LocalStore, registry: Registry, adapter: VaultAdapter, rootId: string) {
  const paths = await registry.stoppedPlaceholders(rootId);
  if (!paths.length) return;
  const root = (await registry.roots()).find((r) => r.rootId === rootId);
  if (!root) return;
  const prefix = root.path ? `${root.path}/` : '';
  const local = [];
  for (const absolute of paths) {
    const path = root.kind === 'file' ? absolute === root.path && root.name :
      absolute.startsWith(prefix) && absolute.slice(prefix.length);
    if (path && (await adapter.stat(path, true))?.size === 0) {
      local.push({ nodeId: newId(), path, kind: 'file' as const, reason: 'preserved-local', placeholderArtifact: true });
    }
  }
  if (local.length) await store.mutate({ putUnsyncable: local });
  await registry.setStoppedPlaceholders(rootId, []);
}

/** Persist only ownership observations, never a disposed manager's content baseline. */
export async function persistStoppedOwnership(
  store: LocalStore, files: FileManager, check: () => void,
): Promise<void> {
  const ownership = await files.stoppedOwnership();
  for (const state of await store.fileStates() as OwnedFileState[]) {
    const observed = ownership.get(state.nodeId);
    if (!observed || state.status !== 'placeholder' && state.status !== 'placeholder-pending') continue;
    if (observed.path === state.placeholderPath && observed.revoked === (state.placeholderRevoked === true)) continue;
    const updated = { ...state };
    delete updated.placeholderPath;
    if (observed.path !== undefined) {
      updated.placeholderPath = observed.path;
      updated.placeholderHistory = [...new Set([...(state.placeholderHistory ?? []), observed.path])];
    }
    if (observed.revoked) {
      updated.status = 'placeholder-pending';
      updated.placeholderRevoked = true;
    }
    check();
    await store.putFileState(updated);
  }
}

function contentOf(node: LocalNode): FileContent | null {
  return node.contentVersionId && node.syncedSha256 !== null && node.contentSize !== undefined
    ? { version_id: node.contentVersionId, sha256: node.syncedSha256, size: node.contentSize, seq: node.contentSeq ?? 0 }
    : null;
}

function remoteState(node: LocalNode, pinned: boolean): FileState {
  const content = contentOf(node);
  const incoming = content === null ? node.incoming : null;
  return {
    nodeId: node.id, versionId: content?.version_id ?? null, sha256: content?.sha256 ?? incoming?.sha256 ?? null,
    size: content?.size ?? incoming?.size ?? 0, mtime: 0, status: 'placeholder-pending', pinned,
    ...(incoming ? { incoming: true } : {}),
    ...(content === null ? {} : { seq: content.seq }),
  };
}

function sameStat(left: { mtime: number; size: number }, right: { mtime: number; size: number }): boolean {
  return left.mtime === right.mtime && left.size === right.size;
}

function sameContent(left: FileContent | null, right: FileContent): boolean {
  return left?.version_id === right.version_id && left.sha256 === right.sha256 && left.size === right.size;
}

function invalidResponse(): SyncApiError {
  return new SyncApiError('invalid_response', 'Attachment transfer verification failed');
}
