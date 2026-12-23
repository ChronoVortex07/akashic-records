import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { Notice, Platform } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';

import type { CapabilitiesV2 } from '../client/contract';
import { defaultClock, type Clock } from '../client/connection';
import { effectiveMobileDownloadBytes } from '../settings';
import { formatBytes } from '../ui/format';
import type { RemovalGuard, VaultAdapter } from './adapter';
import type { LocalChange, LocalDirectoryListing, LocalEntry } from './adapter';
import { AccessMonitor, listAccessRoots } from './access';
import { exactKind } from './accessCleanup';
import { SyncApiError, type ShareGuard, type SyncApi } from './api';
import { applyBinding, type BindingPlan, type BindingProgress } from './binding';
import { ByteBudget } from './byteBudget';
import { resolveDownloadMode, type DownloadModeTarget } from './downloadModes';
import { cachedText, DocManager, DocumentTransportReset, type DocManagerDeps } from './docs';
import { RootFeed, type FeedApi, type FeedClientStatus } from './feed';
import type { FeedHub } from './feedHub';
import { FileManager, ownedPlaceholderPath, persistStoppedOwnership, recoverStoppedPlaceholders, type FileManagerStartState, type FileNotice, type FilesApi, type FilesStatus } from './files';
import type { PassApi } from './passes';
import { Presence } from './presence';
import { PathIndex } from './paths';
import type { DownloadMode, Registry } from './registry';
import type { StorageReader } from './storageReader';
import { isSharedBinding, type Binding, type LocalNode, type LocalStore } from './store';
import type { ThumbnailRenderer } from './thumbnailRenderer';
import { ThumbnailService } from './thumbnails';
import { TransferLane } from './transferLane';
import { AdmissionChanged, RoleGate } from './roleGate';
import { TreeSync, ownedTreeNodes, type TreeApi, type TreeRefusal, type TreeSyncHost } from './tree';
import { collectUploads, discardSuffix, uploadRows, type ObservedPaths, type UploadEntry, type UploadHashes, type UploadSnapshot } from './uploadStatus';

const DEFAULT_MAX_FILE_BYTES = 268_435_456;
const DEFAULT_PIECE_BYTES = 4_194_304;
const DEFAULT_MOBILE_DOWNLOAD_BYTES = 20_971_520;
const INITIAL_STORAGE_RETRY_MS = 1_000;
const MAX_STORAGE_RETRY_MS = 60_000;
export const STALLED_MS = 120_000;

export interface EngineFilesStatus extends FilesStatus {
  maxFileBytes: number;
}

export type FileSyncBadge = 'not-downloaded' | 'transferring' | 'waiting-for-storage' | 'too-large'
  | 'not-synced' | 'needs-attention' | 'arriving' | 'not-uploaded';

export interface FileSyncBadgeState {
  badge: FileSyncBadge;
  detail: string;
  progress?: number;
}

export interface SyncStatus {
  state: 'off' | 'starting' | 'live' | 'offline' | 'signed-out' | 'error';
  queued: number;
  notUploaded: number;
  notSynced: string[];
  pendingDocumentUpdates: number;
  documentFailures: Array<{
    nodeId: string;
    path: string;
    kind: 'persistence' | 'renewal' | 'revoked';
    error: string;
  }>;
  files: EngineFilesStatus;
  filesSummary: string | null;
  lastError?: string;
}

export interface InitialBindResult {
  committed: boolean;
  connected: boolean;
  blocked?: true;
}

export interface RootRuntimeApi extends TreeApi, FeedApi, PassApi, FilesApi,
  Pick<SyncApi, 'listVaults' | 'people' | 'putContentThumbnail' | 'getContentThumbnail' | 'putVersionThumbnail' | 'getVersionThumbnail'> {
  listRoots?: SyncApi['listRoots'];
  /** Compatibility only for the untouched 0.5 fixture path. Production uses listRoots. */
  capabilities(): Promise<CapabilitiesV2>;
}

export interface OpenNotesSource {
  /** Vault-relative paths currently shown by any workspace view with a file. */
  current(): string[];
  onChange(cb: () => void): () => void;
}

export interface RootRuntimeDeps {
  topDeleted: () => boolean;
  owns: (path: string) => boolean;
  arrivingChanges: (takePending?: boolean) => LocalChange[];
  adoptingMounts: () => Promise<ReadonlySet<string>>;
  isMount: (path: string) => boolean;
  onNoteDocument?: DocManagerDeps['onNoteDocument'];
  treeHost?: TreeSyncHost;
  downloadMode?: (chain: string[]) => Promise<DownloadMode>;
  onConfirmedLoss?: (reason: 'removed' | 'left') => void;
  checkActivation: () => Promise<void>;
  ensurePlacement?: () => Promise<void>;
  api: RootRuntimeApi;
  store: LocalStore;
  adapter: VaultAdapter;
  feedHub: FeedHub;
  activateFeed: () => void;
  byteBudget: ByteBudget;
  transferLane: TransferLane;
  storageReader: StorageReader;
  registry: Registry;
  docSocket: (url: string) => HocuspocusProviderWebsocket;
  docRetryPending: () => boolean;
  deviceName: string;
  deviceSessionId: string;
  openNotes?: OpenNotesSource;
  createDocSocket?: (url: string) => HocuspocusProviderWebsocket;
  now?: () => number;
  random?: () => number;
  isMobile?: boolean;
  mobileDownloadMb?: () => number | null;
  clock?: Clock;
  createThumbnailRenderer: () => ThumbnailRenderer;
}

interface AttachmentsReadyState {
  generation: number;
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
  phase: 'pending' | 'started' | 'failed';
}

/** Composes one root's tree, feed, document, role and transfer lifecycles. */
export class RootRuntime {
  private readonly topDeleted: () => boolean;
  private leaveBarrier?: { released: Promise<void>; release(): void };
  private leaveChanged?: (refusedId?: string) => void;
  private refusalChecks = 0;
  private ingesting = 0;
  private readonly owns: RootRuntimeDeps['owns'];
  private readonly arrivingChanges: RootRuntimeDeps['arrivingChanges'];
  private readonly adoptingMounts: RootRuntimeDeps['adoptingMounts'];
  private readonly isMount: RootRuntimeDeps['isMount'];
  private readonly observedPaths: ObservedPaths = new Map();
  private readonly hashes: UploadHashes = new Map();
  private uploadsByPath = new Map<string, UploadEntry>();
  private stoppedRefusals: TreeRefusal[] = [];
  private stoppedPendingNotes: ReadonlySet<string> = new Set();
  private refreshing: Promise<void> | null = null;
  private stateBeforeInventoryError?: SyncStatus['state'];
  private requestedRefresh?: { state?: SyncStatus['state']; lastError?: string; failedArrivals?: LocalChange[] };
  private readonly onNoteDocument: RootRuntimeDeps['onNoteDocument'];
  private readonly treeHost?: TreeSyncHost;
  private readonly downloadMode?: (chain: string[]) => Promise<DownloadMode>;
  presence: Presence | null = null;
  roleGate: RoleGate | null = null;
  accessMonitor: AccessMonitor | null = null;
  /** Completion of a role transition. Loss completion belongs to the host. */
  accessSettled: Promise<void> = Promise.resolve();
  private readonly onConfirmedLoss: RootRuntimeDeps['onConfirmedLoss'];
  private readonly checkActivation: RootRuntimeDeps['checkActivation'];
  private readonly ensurePlacement: RootRuntimeDeps['ensurePlacement'];
  private frozen = false;
  private frozenSnapshot?: UploadSnapshot;
  private frozenFiles?: FilesStatus;
  private frozenChanges: LocalChange[] = [];
  private readonly ownerEdits = new Map<string, { text: string; revision: number | null }>();
  private readonly thumbnailWrites = new Set<Promise<void>>();
  readonly deviceName: string;
  readonly deviceSessionId: string;
  private readonly api: RootRuntimeApi;
  readonly store: LocalStore;
  private readonly adapter: RoutedRootAdapter;
  private readonly feedHub: FeedHub;
  private readonly activateFeed: () => void;
  private readonly byteBudget: ByteBudget;
  private readonly transferLane: TransferLane;
  private readonly storageReader: StorageReader;
  private readonly registry: Registry;
  private readonly docSocket: (url: string) => HocuspocusProviderWebsocket;
  private readonly docRetryPending: () => boolean;
  private readonly openNotes?: OpenNotesSource;
  private readonly createDocSocket: NonNullable<RootRuntimeDeps['createDocSocket']>;
  private readonly now: () => number;
  private readonly clock: Clock;
  private readonly random?: () => number;
  private readonly createThumbnailRenderer: () => ThumbnailRenderer;
  private readonly listeners = new Set<() => void>();
  private readonly nodeListeners = new Set<() => void>();
  private readonly awarenessListeners = new Set<(nodeId: string) => void>();
  private readonly explicitLive = new Map<string, number>();
  private workspaceLive = new Set<string>();
  private status: SyncStatus = {
    state: 'off',
    queued: 0,
    notUploaded: 0,
    notSynced: [],
    pendingDocumentUpdates: 0,
    documentFailures: [],
    files: emptyFilesStatus(),
    filesSummary: null,
  };
  private docs: DocManager | null = null;
  private tree: TreeSync | null = null;
  private files: FileManager | null = null;
  private readonly retiredFiles = new Set<FileManager>();
  private localFilesStatus: FilesStatus | null = null;
  private readonly pendingDownloads = new Set<string>();
  private readonly pendingDownloadRuns = new Map<string, FileManager>();
  private readonly incomingProgress = new Map<string, {
    sha256: string;
    received: number;
    changedAt: number;
    timer: unknown;
  }>();
  private thumbnails: ThumbnailService | null = null;
  private feed: RootFeed | null = null;
  private routedChange: ((change: LocalChange) => Promise<void>) | null = null;
  private offOpenNotes: (() => void) | null = null;
  private changeTail: Promise<void> = Promise.resolve();
  private lifecycleTail: Promise<void> = Promise.resolve();
  private generation = 0;
  private lifecycleSignal: AbortSignal | null = null;
  private readonly abortLifecycle = (): void => {
    this.generation++;
    this.acceptingWork = false;
    this.interruptAttachmentsReady();
    this.quiesceComponents();
  };
  private binding: Binding | null = null;
  private acceptingWork = false;
  private resuming = false;
  private accessRetry: unknown = null;
  private accessRetryMs = INITIAL_STORAGE_RETRY_MS;
  private reconnectingDocs: Promise<void> = Promise.resolve();
  private editorBindingToken: object = {};
  private filesSummary: string | null = null;
  private maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  private storageError: string | null = null;
  private filesStartState: FileManagerStartState | null = null;
  private filesPreparationError: string | null = null;
  private attachmentsReadyState: AttachmentsReadyState | null = null;
  private retryFilesStart: (() => Promise<void>) | null = null;
  private stopFilesStart: (() => void) | null = null;
  private refreshCurrentStorage: ((force?: boolean) => Promise<void>) | null = null;
  private stopStorageRefresh: (() => void) | null = null;
  private readonly isMobile: boolean;
  private readonly mobileDownloadMb: () => number | null;

  constructor(deps: RootRuntimeDeps) {
    this.topDeleted = deps.topDeleted;
    this.owns = deps.owns;
    this.arrivingChanges = deps.arrivingChanges;
    this.adoptingMounts = deps.adoptingMounts;
    this.isMount = deps.isMount;
    this.onNoteDocument = deps.onNoteDocument;
    this.treeHost = deps.treeHost;
    this.downloadMode = deps.downloadMode;
    this.onConfirmedLoss = deps.onConfirmedLoss;
    this.checkActivation = deps.checkActivation;
    this.ensurePlacement = deps.ensurePlacement;
    this.api = deps.api;
    this.activateFeed = deps.activateFeed;
    this.store = deps.store;
    this.adapter = new RoutedRootAdapter(deps.adapter);
    this.feedHub = deps.feedHub;
    this.byteBudget = deps.byteBudget;
    this.transferLane = deps.transferLane;
    this.storageReader = deps.storageReader;
    this.registry = deps.registry;
    this.docSocket = deps.docSocket;
    this.docRetryPending = deps.docRetryPending;
    this.deviceName = deps.deviceName;
    this.deviceSessionId = deps.deviceSessionId;
    this.openNotes = deps.openNotes;
    this.createDocSocket = deps.createDocSocket ?? ((url) => new HocuspocusProviderWebsocket({ url }));
    this.clock = deps.clock ?? defaultClock();
    this.now = deps.now ?? (() => this.clock.now() / 1_000);
    this.random = deps.random;
    this.createThumbnailRenderer = deps.createThumbnailRenderer;
    this.isMobile = deps.isMobile ?? Platform.isMobile;
    this.mobileDownloadMb = deps.mobileDownloadMb ?? (() => null);
  }

  isReadOnly(): boolean {
    return this.frozen || !!this.leaveBarrier || this.binding !== null && (this.roleGate?.role() ?? this.binding.role) === 'viewer';
  }

  get bindingToken(): object {
    return this.editorBindingToken;
  }

  get userId(): string {
    return this.binding?.userId ?? '';
  }

  downloadModeTarget(): DownloadModeTarget | null { return this.files; }

  drivesStorage(): boolean { return this.acceptingWork && this.refreshCurrentStorage !== null; }

  updateMetadata(name: string, ownerName: string): void {
    if (this.binding === null) return;
    this.binding = { ...this.binding, vaultName: name, ownerName };
  }

  start(binding: Binding, signal: AbortSignal, restorePending = false): Promise<void> {
    this.followLifecycle(signal);
    if (this.binding?.vaultId !== binding.vaultId || this.binding.userId !== binding.userId
      || this.binding.serviceUrl !== binding.serviceUrl) this.pendingDownloads.clear();
    this.editorBindingToken = {};
    this.binding = { ...binding };
    const generation = ++this.generation;
    this.beginAttachmentsReady(generation);
    this.acceptingWork = false;
    this.quiesceComponents();
    return this.enqueueLifecycle(() => this.startNow(binding, generation, undefined, restorePending)).then(() => undefined);
  }

  /** Applies an initial non-destructive plan before making the binding durable and starting live sync. */
  bind(
    binding: Binding,
    signal: AbortSignal,
    plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void,
    beforeApply?: () => Promise<void>,
  ): Promise<InitialBindResult> {
    this.followLifecycle(signal);
    this.pendingDownloads.clear();
    this.editorBindingToken = {};
    this.binding = { ...binding };
    const generation = ++this.generation;
    this.beginAttachmentsReady(generation);
    this.acceptingWork = false;
    this.quiesceComponents();
    return this.enqueueLifecycle(() => this.startNow(binding, generation, {
      plan, onProgress, beforeApply,
    }));
  }

  stop(): Promise<void> {
    this.lifecycleSignal?.removeEventListener('abort', this.abortLifecycle);
    this.pendingDownloads.clear();
    this.editorBindingToken = {};
    this.binding = null;
    this.generation++;
    this.interruptAttachmentsReady();
    this.acceptingWork = false;
    this.quiesceComponents();
    return this.enqueueLifecycle(async () => {
      await this.stopComponents();
      this.roleGate = null;
      this.storageError = null;
      this.filesStartState = null;
      this.filesPreparationError = null;
      await this.refreshStatus('signed-out');
    });
  }

  async clearBinding(beforeClear: () => Promise<void>): Promise<void> {
    const stopping = this.stop();
    const generation = this.generation;
    await stopping;
    await this.enqueueLifecycle(async () => {
      const check = () => {
        if (generation !== this.generation) throw new Error('Sync binding changed during turn-off');
      };
      check();
      await this.drainRetiredFiles(check);
      check();
      await beforeClear();
      check();
      await this.store.clear();
    });
  }

  /** Called before the engine yields to an in-flight vault event or socket reconnect. */
  pauseNetwork(): void {
    if (this.accessMonitor) this.accessMonitor.invalidate();
    else this.docs?.resetNetwork();
    this.leaveChanged?.();
  }

  documentDisconnected(code: number): void {
    this.pauseNetwork();
    if (code === 4401) {
      this.feed?.stop();
      this.feedStatus('signed-out');
    }
  }

  reconnectDocuments(): void {
    if (this.status.state === 'signed-out' || this.lifecycleSignal?.aborted) return;
    if (this.accessMonitor && !this.accessMonitor.ready) {
      void this.accessMonitor.confirmWrites().catch(() => undefined);
    } else this.restartDocuments();
  }

  private restartDocuments(retryRevoked = true): void {
    const docs = this.docs;
    if (!docs) return;
    const live = new Set([...this.workspaceLive, ...this.explicitLive.keys()]);
    const restarting = docs.resume(live, retryRevoked);
    this.reconnectingDocs = restarting;
    void restarting.catch(() => {
      // A physical disconnect already owns the retry, including for owners
      // without an access monitor. Never schedule a second pass batch for it.
      if (this.reconnectingDocs !== restarting || this.docRetryPending()
        || this.docs !== docs || !this.acceptingWork || this.accessMonitor?.ready === false) return;
      this.scheduleAccessRetry();
    });
  }

  private clearAccessRetry(): void {
    if (this.accessRetry !== null) this.clock.clearTimeout(this.accessRetry);
    this.accessRetry = null;
  }

  private scheduleAccessRetry(): void {
    if (this.frozen || this.accessRetry !== null || this.lifecycleSignal?.aborted || this.status.state === 'signed-out') return;
    const generation = this.generation;
    this.accessRetry = this.clock.setTimeout(() => {
      this.accessRetry = null;
      if (generation !== this.generation || this.status.state === 'signed-out') return;
      if (!this.feed) void this.onResume().catch(() => undefined);
      else if (this.accessMonitor && !this.accessMonitor.ready) {
        void this.accessMonitor.confirmWrites().catch(() => undefined);
      } else this.restartDocuments(false);
    }, this.accessRetryMs);
    this.accessRetryMs = Math.min(MAX_STORAGE_RETRY_MS, this.accessRetryMs * 2);
  }

  onResume(): Promise<void> {
    if (this.frozen) return Promise.resolve();
    this.lifecycleSignal?.throwIfAborted();
    this.pauseNetwork();
    const requestedGeneration = this.generation;
    return this.enqueueLifecycle(async () => {
      if (requestedGeneration !== this.generation) return;
      const feed = this.feed;
      const docs = this.docs;
      if (feed === null || docs === null) {
        const binding = this.binding;
        if (binding === null) return;
        const generation = ++this.generation;
        // A deferred handover still owns the original startup waiters.
        if (this.attachmentsReadyState?.phase === 'pending') this.attachmentsReadyState.generation = generation;
        else this.beginAttachmentsReady(generation);
        await this.startNow(binding, generation);
        return;
      }
      const generation = this.generation;
      this.resuming = true;
      try {
        await this.accessMonitor?.confirmWrites();
        if (generation !== this.generation) return;
        await this.refreshStatus('starting');
        feed.stop();
        await this.changeTail;
        await this.checkActivation();
        if (generation !== this.generation) return;
        feed.start();
        if (!this.accessMonitor) this.restartDocuments();
        await Promise.all([feed.catchUp(), this.reconnectingDocs]);
        if (generation !== this.generation || this.feed !== feed) return;
        await this.refreshCurrentStorage?.(true);
        await this.retryFilesStart?.();
        if (generation !== this.generation || this.feed !== feed) return;
        this.retryPendingDownloads();
        await this.refreshFeedStatus(generation, feed);
      } finally {
        this.resuming = false;
      }
    });
  }

  /** Replay must retain its journal when startup did not install an event handler. */
  canHandleChanges(): boolean {
    return this.routedChange !== null && this.acceptingWork;
  }

  /** Receives one already-classified root-relative event from the engine's sole vault listener. */
  handleChange(change: LocalChange): Promise<void> {
    if (this.leaveBarrier) {
      this.leaveChanged?.();
      return this.leaveBarrier.released.then(() => this.handleChange(change));
    }
    this.adapter.emit(change);
    return this.routedChange?.(change) ?? this.refreshStatus();
  }

  /** The engine already consumed the vault-path receipt; retire inner receipts too. */
  consumePluginDelete(change: LocalChange): void {
    this.adapter.emit(change);
    this.files?.consumePlaceholderDelete(change.path);
  }

  checkAccess(reason: Parameters<AccessMonitor['check']>[0] = 'kick'): Promise<'unchanged' | 'changed' | 'lost'> {
    return this.accessMonitor?.check(reason) ?? Promise.resolve('unchanged');
  }

  /** Close all gates in the caller's turn. Never join the queue reporting the refusal here. */
  closeForCleanup(ownerTrash = false): void {
    if (this.frozen) return;
    this.frozen = true;
    this.leaveChanged?.();
    this.roleGate?.freeze();
    this.frozenFiles = this.files?.status() ?? this.localFilesStatus ?? undefined;
    this.frozenChanges = this.arrivingChanges();
    if (ownerTrash && this.docs) {
      for (const [id, text] of this.docs.ownerTrashText()) {
        const path = this.trackedPath(id);
        this.ownerEdits.set(id, { text, revision: path === null ? null : this.adapter.fileRevision(path) });
      }
    }
    this.editorBindingToken = {};
    this.abortLifecycle();
    this.pendingDownloads.clear();
    this.setState('starting');
  }

  get cleanupFrozen(): boolean { return this.frozen; }

  ownerEdit(nodeId: string) { return this.ownerEdits.get(nodeId); }

  freezeForCleanup(mode: 'stop'): Promise<void>;
  freezeForCleanup(): Promise<UploadSnapshot>;
  freezeForCleanup(mode?: 'stop'): Promise<UploadSnapshot | void> {
    this.closeForCleanup();
    const generation = this.generation;
    const check = () => {
      this.lifecycleSignal?.throwIfAborted();
      if (generation !== this.generation) throw new Error('Cleanup interrupted');
    };
    return this.enqueueLifecycle(async () => {
      check();
      // Storage can fail before the host commits the intent. The same freeze
      // still owns the original count when that write is retried.
      if (this.frozenSnapshot) return this.frozenSnapshot;
      await this.stopComponents();
      await this.drainRetiredFiles(check);
      check();
      if (mode === 'stop') return;
      const snapshot = await this.collectCurrentUploads(this.frozenFiles ?? emptyFilesStatus(), undefined, this.frozenChanges);
      check();
      this.frozenSnapshot = snapshot;
      this.frozenFiles = undefined;
      this.frozenChanges = [];
      return snapshot;
    });
  }

  async containsNode(nodeId: string): Promise<boolean> {
    return this.tree?.trackedNodes().has(nodeId) ?? (await this.store.nodes()).some((node) => node.id === nodeId);
  }

  singleFileNode(): { id: string; path: string } | null {
    const nodes = [...(this.tree?.trackedNodes().values() ?? [])];
    return nodes.length === 1 && nodes[0]!.kind !== 'folder' ? { id: nodes[0]!.id, path: nodes[0]!.path } : null;
  }

  trackedPath(nodeId: string): string | null { return this.tree?.trackedPath(nodeId) ?? null; }

  shareableNodeId(path: string, kind: 'note' | 'file' | 'folder'): string | null {
    return this.acceptingWork ? this.tree?.shareableNodeId(path, kind) ?? null : null;
  }

  committedFileId(path: string): string | null {
    return this.acceptingWork ? this.tree?.committedFileId(path) ?? null : null;
  }

  committedFileVersion(nodeId: string): string | null {
    return this.acceptingWork ? this.files?.committedVersion(nodeId) ?? null : null;
  }

  async fileContentCommitted(nodeId: string): Promise<boolean> {
    return this.acceptingWork && await this.files?.contentCommitted(nodeId) === true;
  }

  containsNodeNow(nodeId: string): boolean {
    return this.tree?.trackedNodes().has(nodeId) === true || this.docs !== null && this.docs.ydoc(nodeId) !== null;
  }

  get rootId(): string { return this.binding?.vaultId ?? ''; }

  /** A completion can precede the coalesced status read or replace an item
   * without changing the count. Wake Leave directly at those boundaries too. */
  watchUploads(changed: (refusedId?: string) => void): () => void {
    this.leaveChanged = changed;
    const off = this.subscribe(changed);
    let paused = this.transferLane.isPaused;
    const offLane = this.transferLane.subscribe(() => {
      if (paused === this.transferLane.isPaused) return;
      paused = this.transferLane.isPaused;
      changed();
    });
    return () => { offLane(); off(); this.leaveChanged = undefined; };
  }

  setLeaveBarrier(closed: boolean): void {
    if (closed === !!this.leaveBarrier) return;
    if (closed) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      this.leaveBarrier = { released, release };
    } else {
      this.leaveBarrier?.release();
      this.leaveBarrier = undefined;
    }
    for (const listener of this.listeners) listener();
  }

  get uploadOffline(): boolean {
    return !this.canHandleChanges() || this.status.state === 'offline' || this.status.state === 'signed-out'
      || this.accessMonitor?.ready === false && !this.refusalChecks;
  }

  get uploadAdmissionPending(): boolean {
    return this.refusalChecks > 0 || this.ingesting > 0;
  }

  private producerAccess(monitor: AccessMonitor, reason: Parameters<AccessMonitor['check']>[0]) {
    if (reason !== 'refusal') return monitor.check(reason);
    // The monitor closes its write gate while authenticating a refusal. This
    // temporary closure alone is not evidence that the device went offline.
    this.refusalChecks++;
    this.leaveChanged?.();
    return monitor.check(reason).finally(() => {
      this.refusalChecks--;
      this.leaveChanged?.();
    });
  }

  /** Wake producers once per Leave. Later disk discoveries must not reset their timers. */
  async retryUploads(attempted = new Map<string, string>(), wakeProducers = true): Promise<void> {
    const docs = this.docs, files = this.files, tree = this.tree;
    if (!tree || !docs || !files || !this.acceptingWork || this.roleGate?.role() === 'viewer') return;
    if (wakeProducers) files.resumeUploads();
    await Promise.all([wakeProducers && docs.retryPendingNotes(), this.queueChange(async () => {
      if (tree !== this.tree) return;
      if (wakeProducers) await tree.flush();
      // A disk difference need not have a vault event (for example an edit
      // made while offline). Reuse the ordinary admission and ingestion paths.
      const { entries } = await this.uploadSnapshot();
      for (const { key, nodeId, diskGeneration, path, kind } of entries) {
        if (tree !== this.tree) return;
        if (!diskGeneration || attempted.get(key) === diskGeneration || !await this.adapter.stat(path)) continue;
        if (nodeId && kind === 'note' && docs.pendingNoteIds().has(nodeId)) continue;
        attempted.set(key, diskGeneration);
        // An oversized local creation has a status identity but no tracked node yet.
        if (!nodeId || !tree.trackedNodes().has(nodeId)) await tree.retryDiskCreate(path);
        else if (kind === 'note') await docs.ingestDisk(nodeId);
        else if (kind === 'file') await files.retryUpload(nodeId);
      }
      await this.refreshStatus();
    })]);
  }

  /** Leave and access loss need a fresh inventory even after the producers have stopped. */
  uploadSnapshot(verifyDisk = false): Promise<UploadSnapshot> {
    return this.collectCurrentUploads(this.localFilesStatus ?? this.files?.status() ?? emptyFilesStatus(),
      undefined, this.arrivingChanges(), verifyDisk, this.transferLane.isPaused);
  }

  private async collectCurrentUploads(files: FilesStatus, rows?: Awaited<ReturnType<typeof uploadRows>>,
    arrivals = this.arrivingChanges(), verifyDisk = false, transfersPaused = false): Promise<UploadSnapshot> {
    const [deferred, adoptingMounts] = await Promise.all([
      this.treeHost?.pendingLocalChanges?.() ?? [], this.adoptingMounts(),
    ]);
    return collectUploads({
      store: this.store, adapter: this.adapter, files, changes: [...deferred, ...arrivals],
      topDeleted: this.topDeleted(), transfersPaused,
      blockedNotes: this.docs?.blockedNoteIds(),
      adoptingMounts, isMount: this.isMount, observedPaths: this.observedPaths,
      owns: this.owns,
      pendingNotes: this.docs?.pendingNoteIds() ?? this.stoppedPendingNotes,
      refusals: this.tree?.recentRefusals() ?? this.stoppedRefusals,
      byteBudget: this.byteBudget, maxFileBytes: this.maxFileBytes, hashes: this.hashes, verifyDisk,
    }, rows);
  }

  getStatus(): SyncStatus {
    return {
      ...this.status,
      notSynced: [...this.status.notSynced],
      documentFailures: this.status.documentFailures.map((failure) => ({ ...failure })),
      files: cloneFilesStatus(this.status.files),
    };
  }

  /** Resolves after this lifecycle's first attachment reconciliation has queued and drained its work. */
  attachmentsReady(): Promise<void> {
    return this.attachmentsReadyState?.promise ?? Promise.resolve();
  }

  badgeFor(path: string): FileSyncBadgeState | null {
    const upload = this.uploadsByPath.get(path);
    if (upload?.error) return { badge: 'needs-attention', detail: `Needs attention — ${upload.error}` };
    const failure = this.status.documentFailures.find((candidate) => candidate.path === path);
    if (failure !== undefined) {
      return { badge: 'needs-attention', detail: `Needs attention — ${failure.error}` };
    }
    const transfer = this.status.files.transfer;
    if (transfer?.path === path) {
      const direction = transfer.direction === 'up' ? 'Uploading' : 'Downloading';
      if (transfer.totalBytes <= 0) return { badge: 'transferring', detail: direction };
      const progress = Math.max(0, Math.min(1, transfer.doneBytes / transfer.totalBytes));
      return {
        badge: 'transferring',
        detail: `${direction} — ${Math.round(progress * 100)}%`,
        progress,
      };
    }
    const incoming = this.status.files.incoming.find((file) => file.path === path);
    if (incoming !== undefined) {
      const progress = incoming.size <= 0 ? 0 : Math.max(0, Math.min(1, incoming.received / incoming.size));
      const observed = this.incomingProgress.get(incoming.nodeId);
      const waiting = observed !== undefined && observed.sha256 === incoming.sha256
        && observed.received === incoming.received && this.clock.now() - observed.changedAt >= STALLED_MS;
      const action = waiting ? 'Waiting' : 'Uploading';
      const preposition = waiting ? 'for' : 'from';
      return {
        badge: 'arriving',
        detail: `${action} ${preposition} ${incoming.deviceName ?? 'another device'} — ${Math.round(progress * 100)}%`,
        progress,
      };
    }
    const quotaBlocked = this.status.files.quotaBlocked;
    const activeTree = this.tree;
    const quotaBlockedPath = quotaBlocked?.nodeId !== undefined && activeTree !== null && activeTree !== undefined
      ? activeTree.trackedNodes().get(quotaBlocked.nodeId)?.path
      : quotaBlocked?.path;
    if (quotaBlockedPath === path || upload?.state === 'quota') {
      return { badge: 'waiting-for-storage', detail: 'Waiting for storage' };
    }
    if (this.status.files.tooLarge.includes(path)) {
      return { badge: 'too-large', detail: 'Too large to sync' };
    }
    if (this.status.notSynced.includes(path)) {
      return { badge: 'not-synced', detail: 'Not synced' };
    }
    if (this.status.files.placeholders.some((file) => file.path === path)) {
      return { badge: 'not-downloaded', detail: 'Not downloaded' };
    }
    if (upload?.state === 'pending') return { badge: 'not-uploaded', detail: 'Not uploaded' };
    return null;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Emits the node id whenever its live provider, and so its Awareness, is replaced. */
  subscribeAwareness(fn: (nodeId: string) => void): () => void {
    this.awarenessListeners.add(fn);
    return () => this.awarenessListeners.delete(fn);
  }

  /** Emits after a successful mutation that may change the tracked node/path index. */
  subscribeNodes(fn: () => void): () => void {
    this.nodeListeners.add(fn);
    return () => this.nodeListeners.delete(fn);
  }

  isDownloaded(path: string, nodeId: string): boolean {
    return this.files?.isDownloaded(path, nodeId) === true;
  }

  isPlaceholder(path: string): boolean {
    return this.files?.isPlaceholder(path) === true && (this.localFilesStatus === null ||
      [...this.localFilesStatus.placeholders, ...this.localFilesStatus.incoming].some((entry) => entry.path === path));
  }

  private async refreshLocalFiles(): Promise<void> {
    const files = this.files;
    if (this.localFilesStatus === null || files === null) return;
    const snapshot = await files.hydrateStatus();
    if (this.files !== files || this.localFilesStatus === null) return;
    this.localFilesStatus = snapshot;
    for (const id of this.pendingDownloads) {
      if (![...snapshot.placeholders, ...snapshot.incoming].some((entry) => entry.nodeId === id)) this.pendingDownloads.delete(id);
    }
  }

  async nodeIdForPath(path: string): Promise<string | null> {
    if (!this.acceptingWork || this.docs === null) {
      await this.refreshLocalFiles();
      const status = this.localFilesStatus;
      return status === null ? null : [...status.placeholders, ...status.incoming].find((entry) => entry.path === path)?.nodeId ?? null;
    }
    const nodes = await this.store.nodes();
    return new PathIndex(nodes.map((node) => [node.id, node.path] as const)).byPath(path);
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    const docs = this.docs;
    if (!this.acceptingWork || docs === null) throw new Error('Sync engine is not running');
    if (mode === 'live') this.explicitLive.set(nodeId, (this.explicitLive.get(nodeId) ?? 0) + 1);
    try {
      return await docs.attach(nodeId, mode);
    } catch (error) {
      if (mode === 'live') this.releaseExplicit(nodeId, false);
      throw error;
    }
  }

  detach(nodeId: string): void {
    this.releaseExplicit(nodeId, true);
  }

  awareness(nodeId: string): Awareness | null {
    return this.acceptingWork ? this.docs?.awareness(nodeId) ?? null : null;
  }

  ydoc(nodeId: string): Y.Doc | null {
    return this.acceptingWork ? this.docs?.ydoc(nodeId) ?? null : null;
  }

  async ingestDisk(nodeId: string, text: string, baseline?: Y.Doc): Promise<void> {
    this.ingesting++;
    this.leaveChanged?.();
    try {
      while (this.leaveBarrier) await this.leaveBarrier.released;
      const docs = this.docs;
      if (!this.acceptingWork || docs === null) throw new Error('Sync engine is not running');
      await docs.ingestDisk(nodeId, text, baseline);
    } finally {
      this.ingesting--;
      this.leaveChanged?.();
    }
  }

  async downloadFile(nodeId: string): Promise<void> {
    await this.refreshLocalFiles();
    const files = this.files;
    const local = this.localFilesStatus;
    if (!this.acceptingWork && local && [...local.placeholders, ...local.incoming].some((entry) => entry.nodeId === nodeId)) {
      this.pendingDownloads.add(nodeId);
      throw new SyncApiError('network', 'Attachment download is waiting for a connection');
    }
    if (!this.acceptingWork || files === null) throw new Error('Sync engine is not running');
    await files.download(nodeId);
    if (this.files === files) this.pendingDownloads.delete(nodeId);
  }

  subscribeThumbnail(nodeId: string, sha256: string, listener: () => void): () => void {
    return this.thumbnails?.subscribe(nodeId, sha256, listener) ?? (() => undefined);
  }

  async thumbnailFor(
    nodeId: string,
    sha256: string,
  ): Promise<{ url: string; revoke(): void } | null> {
    const thumbnails = this.thumbnails;
    return thumbnails === null || !this.acceptingWork && this.localFilesStatus === null
      ? null
      : thumbnails.thumbnailFor(nodeId, sha256);
  }

  async openPlaceholder(path: string): Promise<'downloaded' | 'incoming' | 'offline' | 'failed' | null> {
    await this.refreshLocalFiles();
    const files = this.files;
    const status = this.localFilesStatus;
    const local = status === null ? undefined : [...status.placeholders, ...status.incoming].find((entry) => entry.path === path);
    if (!this.acceptingWork && local !== undefined) {
      this.pendingDownloads.add(local.nodeId);
      return 'offline';
    }
    if (!this.acceptingWork || files === null || !files.isPlaceholder(path)) return null;
    const node = [...this.tree!.trackedNodes().values()].find((candidate) => candidate.path === path);
    return node === undefined ? null : files.openPlaceholder(node.id);
  }

  async downloadAllFiles(): Promise<void> {
    const files = this.files;
    if (!this.acceptingWork || files === null) throw new Error('Sync engine is not running');
    await files.downloadAll();
  }

  async clearMountAdoption(mount: LocalNode): Promise<void> {
    const updated = { ...mount };
    delete updated.mountSourcePath;
    delete updated.mountRetainedNodeIds;
    await this.store.mutate({ putTreeNodes: [updated] });
    this.tree?.adoptionCleared(updated);
  }

  async handOver(nodeIds: readonly string[]): Promise<void> {
    for (const id of nodeIds) { this.workspaceLive.delete(id); this.explicitLive.delete(id); }
    await Promise.all([this.docs?.handOver(nodeIds), this.files?.handOver(nodeIds), this.thumbnails?.handOver(nodeIds)]);
  }

  discoverMount(rootId: string): Promise<void> {
    return this.queueChange(async () => { await this.tree?.discoverMovedRoot(rootId); });
  }

  async prepareLocalSubtree(path: string): Promise<void> {
    const tree = this.tree;
    const files = this.files;
    if (!this.acceptingWork || tree === null || files === null) throw new Error('Sync engine is not running');
    const subtree = () => [...tree.trackedNodes().values()].filter((node) =>
      node.path === path || node.path.startsWith(`${path}/`));
    const nodes = subtree();
    if (nodes.length === 0) throw new Error('Item is no longer tracked');
    for (const node of nodes) {
      if (node.kind === 'file') await files.prepareLocalCopy(node.id);
      if (!this.acceptingWork) throw new Error('Sync engine is not running');
    }
  }

  /** The same queue owns remote events and the complete reservation/delete commit. */
  async commitLocalSubtree(path: string, preparing: boolean, reserve: () => Promise<void>): Promise<boolean | 'refused'> {
    let committed: boolean | 'refused' = false;
    await this.queueChange(async () => {
      const tree = this.tree;
      const files = this.files;
      if (!this.acceptingWork || tree === null || files === null) throw new Error('Sync engine is not running');
      if (this.roleGate?.role() === 'viewer') throw new Error('Write access is required');
      if (preparing) {
        // A deferred upsert may not yet appear in trackedNodes. Apply it before
        // checking readiness, while this same queue still owns the commit.
        await tree.flush();
        if ((await this.store.deferred()).length > 0) throw new Error('Item preparation is incomplete');
        for (const node of tree.trackedNodes().values()) {
          if ((node.path === path || node.path.startsWith(`${path}/`)) && node.kind === 'file' &&
              !await files.localCopyReady(node.id)) return;
        }
      }
      await reserve();
      committed = await this.forgetSubtree(path) ? true : 'refused';
    });
    return committed;
  }

  async forgetSubtree(path: string): Promise<boolean> {
    const tree = this.tree;
    if (!this.acceptingWork || tree === null) throw new Error('Sync engine is not running');
    const node = [...tree.trackedNodes().values()].find((candidate) => candidate.path === path);
    if (node === undefined) return true;
    const accepted = await tree.forgetSubtree(node.id);
    this.notifyNodes();
    await this.refreshStatus();
    return accepted;
  }

  /** Restores what a refused or moved-back parent delete removed, from the tracked durable copy; no listing. */
  async restoreDeletedRoot(failed: (error: unknown) => void, deferDownload?: (node: LocalNode) => void,
    current = () => true): Promise<void> {
    await this.queueChange(async () => {
      if (!current()) return;
      const tree = this.tree;
      if (deferDownload) await this.restoreCachedRoot(failed, deferDownload, current);
      else {
        if (!this.acceptingWork || tree === null) throw new Error('Sync engine is not running');
        const tracked = tree.trackedNodes();
        for (const node of tracked.values()) {
          if (node.parentId !== null && tracked.has(node.parentId)) continue;
          await this.roleGate?.restoreDeletedSubtree(node, [], failed);
        }
      }
      this.notifyNodes();
      await this.refreshStatus();
    });
  }

  /** Offline startup may not have installed any producers yet. Never make
   * absence an empty edit, or claim an occupied path as a placeholder. */
  private async restoreCachedRoot(failed: (error: unknown) => void, deferDownload: (node: LocalNode) => void,
    current: () => boolean): Promise<void> {
    const adapter = this.roleGate?.adapter ?? this.adapter;
    const states = new Map((await this.store.fileStates()).map((state) => [state.nodeId, state]));
    const deleting = new Set((await this.store.queued()).filter((op) => op.type === 'delete').map((op) => op.node_id));
    const nodes = ownedTreeNodes(await this.store.nodes()).sort((a, b) => a.path.length - b.path.length);
    for (const node of nodes) {
      if (!current()) return;
      if (node.parentId && deleting.has(node.parentId)) deleting.add(node.id);
      if (this.frozen || deleting.has(node.id) || !this.owns(node.path)) continue;
      try {
        if (await adapter.pathExists(node.path)) continue;
        if (!current()) return;
        if (node.kind === 'folder') await this.adapter.restoring(node.path, current, () => adapter.createFolder(node.path));
        else if (node.kind === 'note') {
          const updates = await this.store.updates(node.id);
          const text = this.docs?.pendingAccessText().get(node.id) ??
            (updates.length ? cachedText(updates) : node.diskBaseline ? cachedText([node.diskBaseline]) : undefined);
          if (text === undefined) deferDownload(node);
          else if (current()) await adapter.createTextFile(node.path, text);
        } else {
          const state = states.get(node.id);
          if (!state || ownedPlaceholderPath(state) !== node.path) deferDownload(node);
          else if (this.files) await this.adapter.restoring(node.path, current,
            () => this.files!.restoreDeletedFile(node, () => deferDownload(node)));
          else await adapter.createEmptyFile(node.path);
        }
      } catch (error) { failed(error); }
    }
  }

  /** Transfer jobs can wait on the create callbacks of earlier restores.
   * Run them outside the change queue, with a fresh ownership check per file. */
  async recoverDownloads(nodes: LocalNode[], failed: (error: unknown) => void, current: () => boolean): Promise<void> {
    const generation = this.generation;
    for (const node of nodes) {
      if (!current()) return;
      try {
        await this.adapter.restoring(node.path, current, async () => {
          // A previous generation can finish while we wait for this path.
          if (await this.adapter.pathExists(node.path) || !current()) return;
          if (generation !== this.generation || this.uploadOffline || !this.docs || !this.files ||
              this.tree?.trackedPath(node.id) !== node.path || !this.owns(node.path)) {
            throw new Error('Root changed during restoration');
          }
          if (node.kind === 'note') await this.docs.restoreSynced(node.id);
          else await this.files.restoreDeletedFile(node, undefined, current);
        });
        if (!current()) return;
        if (!await this.adapter.pathExists(node.path)) throw new Error('Root restore is incomplete');
      } catch (error) { failed(error); }
    }
  }

  private retryPendingDownloads(): void {
    const files = this.files;
    if (!this.acceptingWork || this.localFilesStatus !== null || files === null) return;
    for (const nodeId of this.pendingDownloads) {
      if (this.pendingDownloadRuns.get(nodeId) === files) continue;
      this.pendingDownloadRuns.set(nodeId, files);
      void this.downloadFile(nodeId).catch(() => undefined).finally(() => {
        if (this.pendingDownloadRuns.get(nodeId) === files) this.pendingDownloadRuns.delete(nodeId);
      });
    }
  }

  private async drainRetiredFiles(check: () => void = () => undefined): Promise<void> {
    for (const files of this.retiredFiles) {
      await persistStoppedOwnership(this.store, files, check);
      this.retiredFiles.delete(files);
    }
  }

  private changeAccess(binding: Binding, gate: RoleGate): void {
    gate.freeze();
    this.binding = { ...binding };
    const monitor = this.accessMonitor;
    const live = new Set([...this.workspaceLive, ...this.explicitLive.keys()]);
    const generation = ++this.generation;
    this.acceptingWork = false;
    this.editorBindingToken = {};
    this.quiesceComponents();
    this.setState('starting');
    this.accessSettled = this.enqueueLifecycle(() => this.settleAccess(binding, live, generation, monitor));
    void this.accessSettled.catch((error: unknown) => {
      if (generation === this.generation) {
        this.setState('error');
        void this.refreshStatus('error', error instanceof Error ? error.message : 'Could not restore shared vault changes');
      }
    });
  }

  private async settleAccess(
    binding: Binding,
    live: Set<string>,
    generation: number,
    monitor: AccessMonitor | null,
  ): Promise<void> {
    let failure: { error: unknown } | null = null;
    try {
      await monitor?.check('feed');
    } catch (error) {
      failure = { error };
    } finally {
      try {
        await this.stopComponents();
      } catch (error) {
        failure ??= { error };
      }
      try {
        await this.drainRetiredFiles();
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure !== null) throw failure.error;
    if (generation !== this.generation) return;
    this.binding = { ...binding };
    await this.startNow(binding, generation);
    if (generation !== this.generation || this.docs === null) return;
    await Promise.all([...live].map(async (id) => {
      if ((await this.store.nodes()).some((node) => node.id === id && node.kind === 'note')) {
        await this.docs?.attach(id, 'live');
      }
    }));
  }

  private async saveAccess(binding: Binding): Promise<void> {
    if (await this.store.getBinding()) await this.store.setBinding(binding);
    else await this.store.setPendingBinding(binding);
  }

  private async announceAccessChange(binding: Binding): Promise<void> {
    if (!binding.accessReset || binding.accessNoticeClaimed) return;
    await this.saveAccess({ ...binding, accessNoticeClaimed: true });
    binding.accessNoticeClaimed = true;
    new Notice(`${binding.vaultName} is now view-only for you${discardSuffix(binding.accessDiscardCount ?? 0)}`);
  }

  /** Startup and role changes share the same read-only pass. Never feed rejected bytes to Yjs or the transfer queue. */
  private async restoreSharedState(binding: Binding, generation: number): Promise<void> {
    const tree = this.tree!;
    const gate = this.roleGate!;
    const reset = binding.accessReset;
    await this.treeHost?.discardLocalChanges?.();
    await this.startupStep(tree.relist());
    if (generation !== this.generation) return;
    for (const node of tree.trackedNodes().values()) {
      if (generation !== this.generation) return;
      if (node.kind === 'note' && !gate.retainedNodeIds.has(node.id) && (reset || !await this.adapter.pathExists(node.path)
        || !await this.noteFileUnchanged(gate, node))) {
        await this.startupStep(this.docs!.restoreSynced(node.id));
      }
    }
    if (generation !== this.generation) return;
    if (reset) await this.startupStep(this.files!.restoreSharedFiles());
    await this.store.setRelistRequired(false);
    await this.store.setFilesReconciledAt(this.now());
  }

  /** A note file matching its last synced text, or a text the plugin knows the file is behind on, holds no own edit. */
  private async noteFileUnchanged(gate: RoleGate, node: LocalNode): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const stat = await this.adapter.stat(node.path, true);
      if (!stat) return false;
      const hash = await gate.tryAdmissionHash(node.path, stat);
      if (hash !== undefined) return hash === node.syncedSha256 || node.fileBehind?.includes(hash) === true;
    }
    return false;
  }

  private followLifecycle(signal: AbortSignal): void {
    signal.throwIfAborted();
    this.lifecycleSignal?.removeEventListener('abort', this.abortLifecycle);
    this.lifecycleSignal = signal;
    signal.addEventListener('abort', this.abortLifecycle, { once: true });
  }

  private async startupStep<T>(pending: Promise<T>): Promise<T> {
    const result = await pending;
    this.lifecycleSignal?.throwIfAborted();
    return result;
  }

  private async startNow(
    binding: Binding,
    generation: number,
    initial?: {
      plan: BindingPlan;
      onProgress: (progress: BindingProgress) => void;
      beforeApply?: () => Promise<void>;
    },
    restorePending = false,
  ): Promise<InitialBindResult> {
    this.lifecycleSignal?.throwIfAborted();
    let committed = initial === undefined;
    let retryReset: Partial<Binding> | undefined;
    let listingFailed = false;
    await this.startupStep(this.stopComponents());
    await this.startupStep(this.drainRetiredFiles());
    await this.startupStep(recoverStoppedPlaceholders(this.store, this.registry, this.adapter, binding.vaultId));
    if (generation !== this.generation) return { committed, connected: false };
    this.filesSummary = null;
    this.maxFileBytes = DEFAULT_MAX_FILE_BYTES;
    this.storageError = null;
    this.filesStartState = null;
    this.filesPreparationError = null;
    this.stateBeforeInventoryError = undefined;
    this.hashes.clear();
    this.setStatus({
      state: 'starting',
      queued: 0,
      notUploaded: 0,
      notSynced: [],
      pendingDocumentUpdates: 0,
      documentFailures: [],
      files: emptyFilesStatus(),
      filesSummary: null,
    });
    try {
      this.lifecycleSignal?.throwIfAborted();
      const presence = new Presence(async () => (await this.api.people(binding.vaultId)).people,
        isSharedBinding(binding) ? undefined : binding.userId);
      this.presence = presence;
      await this.startupStep(presence.refresh());
      if (generation !== this.generation) return { committed, connected: false };
      const cachedNodes = new Map(ownedTreeNodes(await this.startupStep(this.store.nodes())).map((node) => [node.id, node]));
      if (generation !== this.generation) return { committed, connected: false };
      const limits = {
        maxFileBytes: DEFAULT_MAX_FILE_BYTES,
        pieceBytes: DEFAULT_PIECE_BYTES,
        mobileDownloadBytes: DEFAULT_MOBILE_DOWNLOAD_BYTES,
      };
      let tree!: TreeSync;
      let treeReady = false;
      let files!: FileManager;
      let pendingCreates = 0;
      let createsSettled: Promise<void> | null = null;
      let finishCreates: () => void = () => undefined;
      const nodes = () => treeReady ? tree.trackedNodes() : cachedNodes;
      const roleGate = new RoleGate({
        adapter: this.adapter, store: this.store, clock: this.clock, byteBudget: this.byteBudget,
        notice: (message) => { new Notice(message); },
        owns: this.owns,
        tree: { trackedNodes: nodes, restore: async (node) => {
          if (node.kind === 'note') await this.docs!.restoreSynced(node.id);
          else await files.restoreDeletedFile(node);
        } },
      });
      await this.startupStep(roleGate.initialize(binding));
      this.roleGate = roleGate;
      this.binding = binding;
      this.lifecycleSignal?.throwIfAborted();
      // A newly held share needs a durable role before its first access check.
      // The monitor only persists changes. A provisional setup retains its own commit boundary.
      const existingBinding = initial === undefined && await this.startupStep(this.store.getBinding()) !== null;
      await this.checkActivation();
      if (generation !== this.generation) return { committed, connected: false };
      if (initial === undefined && !existingBinding && isSharedBinding(binding) &&
          !await this.startupStep(this.store.getPendingBinding())) {
        if (generation !== this.generation) return { committed, connected: false };
        await this.startupStep(this.store.setBinding(binding));
      }
      if (generation !== this.generation) return { committed, connected: false };
      roleGate.subscribe(() => { for (const listener of this.listeners) listener(); });
      let accessReady = false;
      let retryPass = false;
      let roleChangeGeneration: number | null = null;
      const monitor: AccessMonitor | null = isSharedBinding(binding) ? new AccessMonitor({ binding, roleGate,
        invalidated: () => {
          if (this.accessMonitor === monitor) this.docs?.resetNetwork();
        },
        failed: () => {
          listingFailed = true;
          if (this.docs) this.scheduleAccessRetry();
        },
        admitted: () => {
          listingFailed = false;
          // A successful listing cannot repair a failed startup. Keep its
          // timer and backoff until the replacement managers are running.
          if (!accessReady || !this.docs) return;
          this.clearAccessRetry();
          this.accessRetryMs = INITIAL_STORAGE_RETRY_MS;
          // A refused pass can belong to one moved note. Back off instead
          // of immediately requesting the same missing pass in a loop.
          if (retryPass) {
            retryPass = false;
            this.scheduleAccessRetry();
          } else this.restartDocuments();
          this.files?.resumeUploads();
          this.tree?.resumeAfterAccess();
        },
        api: { listRoots: () => listAccessRoots(this.api) },
        active: () => generation === this.generation,
        roleChangeActive: () => roleChangeGeneration === this.generation && this.binding !== null
          && this.binding.serviceUrl === binding.serviceUrl && this.binding.userId === binding.userId
          && this.binding.vaultId === binding.vaultId,
        // The setup monitor stays live after commit. A subsequent loss
        // belongs to the binding that Stop and recovery will inspect.
        persist: () => initial === undefined || committed && binding.accessLost
          ? this.store.setBinding(binding) : this.store.setPendingBinding(binding),
        changed: () => {
          if (!accessReady) return;
          this.changeAccess(binding, roleGate);
          roleChangeGeneration = this.generation;
        },
        lost: () => {
          this.closeForCleanup();
          // Provisional setup has no authority over the user's existing files.
          if (committed) this.onConfirmedLoss?.(binding.accessLost!);
        },
      }) : null;
      this.accessMonitor = monitor;
      const checkAccess = monitor === null ? {} : {
        checkAccess: (reason: Parameters<AccessMonitor['check']>[0]) => this.producerAccess(monitor, reason),
        accessReady: () => monitor.ready,
      };
      // A kick can supersede the initial read. Join its queued listing before
      // creating any producers, without reviving requests from the old epoch.
      while (monitor && !monitor.ready && generation === this.generation) {
        await this.startupStep(monitor.check('reconnect').catch((error: unknown) => {
          // Only a current failure sets listingFailed. A superseded read
          // leaves the gate closed so the loop joins the queued decision.
          if (listingFailed || generation !== this.generation) throw error;
        }));
      }
      if (generation !== this.generation) return { committed, connected: false };
      // Do not recreate a missing shared top before discovering it was lost.
      if (!initial && this.ensurePlacement) {
        await this.checkActivation();
        if (generation !== this.generation) return { committed, connected: false };
        await this.startupStep(this.ensurePlacement());
        if (generation !== this.generation) return { committed, connected: false };
      }
      roleGate.restoring = roleGate.role() === 'viewer';
      roleGate.upgradePending = binding.upgradeEpoch !== undefined;
      this.store.setAdmission({ role: roleGate.role(), epoch: binding.upgradeEpoch === undefined
        ? binding.roleEpoch ?? 0 : binding.upgradeEpoch - 1 });
      if (roleGate.restoring) {
        if (initial !== undefined) await initial.beforeApply?.();
        if (binding.accessReset && !binding.accessNoticeClaimed && binding.accessDiscardCount === undefined) {
          const count = (await this.startupStep(this.uploadSnapshot())).discardCount;
          await this.saveAccess({ ...binding, accessDiscardCount: count });
          binding.accessDiscardCount = count;
        }
        if (binding.accessReset || (await this.store.queued()).length ||
          (await this.store.noteUploads()).length || (await this.store.transfers()).length ||
          (await this.store.pendingHooks()).some((hook) => hook.kind === 'upload' || hook.kind.endsWith('Locally')) ||
          (await this.store.bindingJournal()).some(({ action }) => action !== 'server' && action !== 'folder')) {
          roleGate.retainedNodeIds = await this.startupStep(this.store.resetRefusedWork(binding));
          this.observedPaths.clear();
          await this.announceAccessChange(binding);
        }
      }
      this.stoppedPendingNotes = new Set();
      this.stoppedRefusals = [];
      accessReady = true;
      const adapter = isSharedBinding(binding) ? roleGate.adapter : this.adapter;
      const byteBudget = this.byteBudget;
      const produce = async <T>(send: (...guards: [] | [ShareGuard]) => Promise<T>,
        kind: 'write' | 'pass' | 'thumbnail' = 'write'): Promise<T> => {
        if (!monitor) return send();
        const guard = monitor.writeGuard();
        guard.check();
        if (kind !== 'pass' && roleGate.role() === 'viewer') throw new Error('Write access is required');
        try {
          return await send(guard);
        } catch (error) {
          if (generation === this.generation && error instanceof SyncApiError) {
            if (error.kind === 'network' || error.kind === 'auth') {
              monitor.invalidate();
              this.leaveChanged?.();
              this.scheduleAccessRetry();
            } else if (error.kind === 'not_found' && kind !== 'write') {
              // TreeSync and FileManager own their operation-specific refusals.
              if (kind === 'pass') retryPass = true;
              await this.producerAccess(monitor, 'refusal');
            }
          }
          throw error;
        }
      };
      const postThumbnail = async (post: (...guards: [] | [ShareGuard]) => Promise<void>) => {
        if (generation !== this.generation || roleGate.role() === 'viewer') return;
        if (monitor && !monitor.ready) {
          if (this.status.state === 'signed-out') return;
          await monitor.confirmWrites();
        }
        const write = produce(post, 'thumbnail');
        this.thumbnailWrites.add(write);
        try { await write; } finally { this.thumbnailWrites.delete(write); }
      };
      const thumbnails = new ThumbnailService({
        byteBudget,
        transferLane: this.transferLane,
        rootId: binding.vaultId,
        api: {
          getContentThumbnail: (...args) => this.api.getContentThumbnail(...args),
          getVersionThumbnail: (...args) => this.api.getVersionThumbnail(...args),
          putContentThumbnail: (id, hash, data, type) =>
            postThumbnail((...guard) => this.api.putContentThumbnail(id, hash, data, type, ...guard)),
          putVersionThumbnail: (id, version, data, type) =>
            postThumbnail((...guard) => this.api.putVersionThumbnail(id, version, data, type, ...guard)),
        },
        store: this.store,
        renderer: this.createThumbnailRenderer(),
        clock: this.clock,
        nodes,
        fileStates: () => this.store.fileStates(),
        readBinary: (path) => adapter.readBinary(path),
        stat: (path) => adapter.stat(path),
      });
      this.thumbnails = thumbnails;
      type StorageInfo = Awaited<ReturnType<RootRuntimeApi['storage']>>;
      let latestStorage: StorageInfo | null = null;
      let storageInFlight: Promise<void> | null = null;
      let storageDirty = false;
      let storageInvalidatedPending = false;
      let storageRetryTimer: unknown = null;
      let storageRetryMs = INITIAL_STORAGE_RETRY_MS;
      let storageStopped = false;
      const clearStorageRetry = (): void => {
        if (storageRetryTimer !== null) this.clock.clearTimeout(storageRetryTimer);
        storageRetryTimer = null;
      };
      const scheduleStorageRetry = (): void => {
        if (storageStopped || generation !== this.generation || storageRetryTimer !== null) return;
        const delay = storageRetryMs;
        storageRetryMs = Math.min(MAX_STORAGE_RETRY_MS, storageRetryMs * 2);
        storageRetryTimer = this.clock.setTimeout(() => {
          storageRetryTimer = null;
          void refreshStorage();
        }, delay);
      };
      const applyLimits = (info: StorageInfo): void => {
        limits.maxFileBytes = info.max_file_bytes;
        limits.pieceBytes = info.piece_bytes;
        limits.mobileDownloadBytes = info.mobile_download_bytes;
        this.maxFileBytes = info.max_file_bytes;
      };
      const refreshStorage = (force = false): Promise<void> => {
        if (storageStopped || generation !== this.generation) return Promise.resolve();
        if (force) clearStorageRetry();
        if (storageInFlight !== null) {
          if (force) {
            storageDirty = true;
            // Extends the reader's active promise with one fresh request. The
            // runtime flight below therefore cannot settle with the old value.
            void this.storageReader.refresh();
          }
          return storageInFlight;
        }
        let runInvalidatedRefresh = false;
        let tracked!: Promise<void>;
        tracked = (async () => {
          let read = force ? this.storageReader.refresh() : this.storageReader.read();
          try {
            for (;;) {
              storageDirty = false;
              try {
                const info = await read;
                if (storageStopped || generation !== this.generation || this.files !== files) return;
                applyLimits(info);
                latestStorage = info;
                if (this.filesStartState !== null && this.filesStartState.state !== 'idle') await files.refreshStorage(info);
                if (storageStopped || generation !== this.generation || this.files !== files) return;
                this.storageError = null;
                storageRetryMs = INITIAL_STORAGE_RETRY_MS;
                clearStorageRetry();
              } catch (error: unknown) {
                if (storageStopped || generation !== this.generation || this.files !== files) return;
                const detail = error instanceof Error ? error.message : 'unknown error';
                this.storageError = `Could not refresh attachment storage: ${detail}`;
                scheduleStorageRetry();
              }
              if (!storageStopped && generation === this.generation && this.files === files) {
                await this.refreshStatus();
              }
              if (!storageDirty) break;
              // refresh() already dirtied or started the shared reader. Join it
              // without dirtying the trailing request a second time. This read
              // also satisfies any commit invalidation raised during the apply.
              storageInvalidatedPending = false;
              read = this.storageReader.read();
            }
          } finally {
            if (storageInFlight === tracked) {
              storageInFlight = null;
              runInvalidatedRefresh = storageInvalidatedPending;
              storageInvalidatedPending = false;
            }
          }
          if (runInvalidatedRefresh) await refreshStorage();
        })();
        storageInFlight = tracked;
        return tracked;
      };
      this.refreshCurrentStorage = refreshStorage;
      this.stopStorageRefresh = () => {
        storageStopped = true;
        clearStorageRetry();
      };
      const refreshStorageAfterCommit = (): void => {
        this.storageReader.invalidate();
        clearStorageRetry();
        if (storageInFlight !== null) storageInvalidatedPending = true;
        else void refreshStorage();
      };
      const refreshAccountAfterQuotaRefusal = (error: unknown): void => {
        if (!(error instanceof SyncApiError) || error.kind !== 'quota_exceeded') return;
        if (storageStopped || generation !== this.generation) return;
        // Refresh only the panel. Applying partial free space to FileManager could
        // immediately retry an upload that still does not fit.
        void this.storageReader.refresh().then(() => {
          if (storageStopped || generation !== this.generation) return;
          for (const listener of this.listeners) listener();
        }).catch(() => undefined);
      };
      const filesApi: FilesApi = {
        storage: async () => {
          const info = await this.storageReader.refresh();
          applyLimits(info);
          return info;
        },
        startUpload: async (vaultId, request) => {
          try {
            const result = await produce((...guard) => this.api.startUpload(vaultId, request, ...guard));
            if (result.status === 'committed') refreshStorageAfterCommit();
            return result;
          } catch (error: unknown) {
            refreshAccountAfterQuotaRefusal(error);
            throw error;
          }
        },
        cancelUpload: (uploadId) => produce((...guard) => this.api.cancelUpload(uploadId, ...guard)),
        cancelUploadIntent: (intentId) => produce((...guard) => this.api.cancelUploadIntent(intentId, ...guard)),
        putPiece: (uploadId, index, data, sha256) => produce((...guard) => this.api.putPiece(uploadId, index, data, sha256, ...guard)),
        commitUpload: async (uploadId) => {
          try {
            const result = await produce((...guard) => this.api.commitUpload(uploadId, ...guard));
            refreshStorageAfterCommit();
            return result;
          } catch (error: unknown) {
            refreshAccountAfterQuotaRefusal(error);
            throw error;
          }
        },
        downloadRange: (nodeId, versionId, start, end) =>
          this.api.downloadRange(nodeId, versionId, start, end),
      };
      files = new FileManager({
        topDeleted: this.topDeleted,
        knownDiskHash: (path, stat) => {
          const cached = this.hashes.get(path);
          return cached && cached.revision === this.adapter.fileRevision(path) &&
            cached.size === stat.size && cached.mtime === stat.mtime ? cached.hash : undefined;
        },
        pendingLocalChanges: () => this.treeHost?.pendingLocalChanges?.() ?? Promise.resolve([]),
        onMoved: (rootId) => {
          void this.queueChange(async () => { await tree.discoverMovedRoot(rootId); }).catch(() => undefined);
        },
        ...checkAccess,
        roleGate,
        byteBudget,
        transferLane: this.transferLane,
        localCreatesPending: () => roleGate.role() === 'viewer' ? null : createsSettled,
        api: filesApi,
        store: this.store,
        adapter,
        nodes,
        splitOccupied: (nodeId, localOnly) => tree.splitOccupiedFile(nodeId, localOnly),
        recordCommitted: (nodeId, content) => tree.recordFileCommitted(nodeId, content),
        afterAnnounce: (nodeId, sha256, path, stat) => {
          void thumbnails.afterAnnounce(nodeId, sha256, path, stat);
        },
        afterCommit: (nodeId, sha256, path) => {
          this.notifyNodes();
          void thumbnails.afterCommit(nodeId, sha256, path);
        },
        prefetchThumbnail: (nodeId, sha256) => thumbnails.prefetch(nodeId, sha256),
        thumbnailSignal: (node) => thumbnails.notifyNode(node),
        vaultId: binding.vaultId,
        isMobile: this.isMobile,
        downloadMode: this.downloadMode ?? ((chain) => resolveDownloadMode(this.registry, binding.vaultId, chain, this.isMobile)),
        isOpen: (path) => this.openNotes?.current().includes(path) ?? false,
        downloadThreshold: () => effectiveMobileDownloadBytes(
          this.mobileDownloadMb(),
          limits.mobileDownloadBytes,
          limits.maxFileBytes,
        ),
        maxFileBytes: () => limits.maxFileBytes,
        pieceBytes: () => limits.pieceBytes,
        onNotice: (notice) => new Notice(fileNoticeText(notice, limits.maxFileBytes)),
        onStatus: () => {
          if (generation === this.generation && this.files === files) {
            this.leaveChanged?.();
            void this.refreshStatus().catch(() => undefined);
          }
        },
        onStartState: (state) => {
          if (generation !== this.generation || this.files !== files) return;
          this.filesStartState = state;
          this.followAttachmentsStart(generation, state);
          if (state.state === 'starting' || state.state === 'idle') {
            void this.refreshStatus(this.transportState()).catch(() => undefined);
            return;
          }
          if (state.state === 'failed') {
            void this.refreshStatus().catch(() => undefined);
            return;
          }
          void (async () => {
            try {
              if (this.thumbnails === thumbnails) {
                if (roleGate.role() !== 'viewer') thumbnails.startBackfill();
                this.retryPendingDownloads();
              }
              await this.refreshStatus(this.transportState());
            } finally {
              if (generation === this.generation && this.files === files && this.filesStartState === state) {
                this.resolveAttachmentsReady(generation);
              }
            }
          })().catch(() => undefined);
        },
        clock: this.clock,
      });
      this.files = files;
      this.localFilesStatus = emptyFilesStatus();
      if (initial === undefined) this.localFilesStatus = await this.startupStep(files.hydrateStatus());
      if (generation !== this.generation) return { committed, connected: false };
      await this.startupStep(this.refreshStatus());
      const capabilities = await this.startupStep(this.api.capabilities());
      if (capabilities.sync === undefined) throw new Error('The service does not advertise note sync');
      const syncUrl = capabilities.sync.url;
      if (generation !== this.generation) return { committed, connected: false };
      // Seed ownership before DocManager's startup microtask can ingest changed disk files.
      if (this.openNotes !== undefined) this.workspaceLive = await this.startupStep(this.resolveOpenNotes());
      if (generation !== this.generation) return { committed, connected: false };
      this.lifecycleSignal?.throwIfAborted();
      const docs = new DocManager({
        topDeleted: this.topDeleted,
        byteBudget,
        onNoteDocument: this.onNoteDocument,
        ...(monitor && { checkAccess: (reason: Parameters<AccessMonitor['check']>[0]) => {
          if (reason === 'refusal') retryPass = true;
          return this.producerAccess(monitor, reason);
        } }),
        accessReady: () => !this.docRetryPending() && (!monitor || monitor.ready),
        roleGate,
        api: { issuePasses: (ids) => produce((...guard) => this.api.issuePasses(ids, ...guard), 'pass') },
        store: this.store,
        adapter,
        syncUrl,
        createSocket: (url) => { this.lifecycleSignal?.throwIfAborted(); return this.createDocSocket(url); },
        socket: () => { this.lifecycleSignal?.throwIfAborted(); return this.docSocket(syncUrl); },
        now: this.now,
        onStatusChange: () => {
          if (generation === this.generation) {
            this.leaveChanged?.();
            void this.refreshStatus(this.transportState()).catch(() => undefined);
          }
        },
        onAwarenessChange: (nodeId) => {
          if (generation !== this.generation) return;
          for (const listener of this.awarenessListeners) listener(nodeId);
        },
      });
      // Every MarkdownView is owned by Obsidian, including preview and a source view still awaiting CM binding.
      docs.isOpenInEditor = (nodeId) => this.workspaceLive.has(nodeId) || this.explicitLive.has(nodeId);
      tree = new TreeSync({
        byteBudget,
        host: this.treeHost,
        topDeleted: this.topDeleted,
        onQueueChange: (refusedId) => {
          if (generation !== this.generation) return;
          this.leaveChanged?.(refusedId);
          void this.refreshStatus().catch(() => undefined);
        },
        ...checkAccess,
        roleGate,
        api: {
          getTree: (id) => this.api.getTree(id),
          applyOps: (id, ops) => produce((...guard) => this.api.applyOps(id, ops, ...guard)),
        },
        store: this.store,
        adapter,
        vaultId: binding.vaultId,
        deviceName: this.deviceName,
        docs,
        files,
        maxFileBytes: () => limits.maxFileBytes,
        runChange: (task) => this.queueChange(async () => {
          if (generation === this.generation && this.tree === tree) await task();
        }),
      });
      this.docs = docs;
      this.tree = tree;
      this.files = files;
      await this.startupStep(refreshStorage());
      if (initial) await this.checkActivation();
      if (generation !== this.generation) return { committed, connected: false };
      if (restorePending && !roleGate.restoring) {
        // Restore the durable copy before a relist can create empty notes and consume hand-over baselines.
        for (const node of cachedNodes.values()) {
          if (node.parentId !== null && cachedNodes.has(node.parentId)) continue;
          await this.startupStep(roleGate.restoreDeletedSubtree(node));
        }
      }
      await this.startupStep(tree.start());
      if (generation !== this.generation) return { committed, connected: false };
      treeReady = true;
      const restoring = roleGate.restoring;
      if (!restoring && await this.store.relistRequired()) {
        await this.startupStep(tree.relist());
        await this.store.setRelistRequired(false);
      }
      await this.startupStep(files.recoverPlaceholderRenames(async (change) => {
        if (await roleGate.admit(change) === 'pass') await tree.onLocalChange(change);
      }));
      if (generation !== this.generation) return { committed, connected: false };
      if (initial !== undefined) {
        // Keep the placement journal for interrupted setup. Only server entries may run in a read-first pass.
        const plan = restoring ? { ...initial.plan, localOnly: [], differ: [] } : initial.plan;
        for await (const progress of applyBinding(plan, {
          tree,
          docs,
          adapter,
          store: this.store,
          deviceName: this.deviceName,
          ...(restoring || initial.beforeApply === undefined ? {} : { beforeApply: initial.beforeApply }),
        })) {
          this.lifecycleSignal?.throwIfAborted();
          if (generation !== this.generation) return { committed, connected: false };
          initial.onProgress(progress);
        }
      }

      if (restoring) {
        await this.restoreSharedState(binding, generation);
        if (generation !== this.generation) return { committed, connected: false };
        // Checkpoint the restored binding with the retry obligation intact. Events
        // arriving during this write still belong to the viewer.
        if (binding.upgradeEpoch !== undefined) await this.saveAccess({ ...binding });
        // Check the bytes that will inherit writable admission after the
        // checkpoint, including replacements without a vault callback.
        if (generation !== this.generation) return { committed, connected: false };
        await this.startupStep(roleGate.discardUntracked());
        for (;;) {
          if (generation !== this.generation) return { committed, connected: false };
          for (const change of this.arrivingChanges(true)) this.adapter.emit(change);
          if (roleGate.pendingRestore) {
            await roleGate.drainRestore();
            continue;
          }
          if (binding.upgradeEpoch === undefined) break;
          const verify = await this.startupStep(roleGate.verifyHandover(limits.maxFileBytes));
          if (generation !== this.generation) return { committed, connected: false };
          for (const change of this.arrivingChanges(true)) this.adapter.emit(change);
          if (roleGate.pendingRestore) continue;
          verify();
          break;
        }
      }
      // No await between the last empty check and installing normal admission.
      this.routedChange = (change) => {
        if (change.type === 'delete' && files.consumePlaceholderDelete(change.path)) return Promise.resolve();
        const creating = change.type === 'create';
        if (creating && pendingCreates++ === 0) {
          createsSettled = new Promise<void>((resolve) => { finishCreates = resolve; });
        }
        const changing = this.queueChange(async () => {
          // A failed binding save detaches the managers before changeTail drains.
          // Finish admission against the generation that received this event.
          if (generation !== this.generation || await roleGate.admit(change) === 'handled') return;
          const trackedFile = [...tree.trackedNodes().values()]
            .find((node) => node.kind === 'file' && node.path === change.path);
          let treeChanged = false;
          if (change.type === 'modify') {
            const nodeId = await this.noteIdAtPath(change.path);
            if (nodeId !== null) await docs.ingestDisk(nodeId);
            else if (trackedFile !== undefined) await files.localChanged(trackedFile.id);
            else {
              await tree.onLocalChange(change, true);
              treeChanged = true;
            }
          } else if (change.type === 'create' && trackedFile !== undefined) {
            await files.localChanged(trackedFile.id);
          } else {
            await tree.onLocalChange(change, true);
            treeChanged = true;
          }
          if (treeChanged) this.notifyNodes();
          await this.reconcileOpenNotes();
          await this.refreshStatus();
        });
        if (creating) {
          const finished = () => {
            if (--pendingCreates === 0) { createsSettled = null; finishCreates(); }
          };
          void changing.then(finished, finished);
        }
        return changing;
      };
      if (restoring) {
        roleGate.restoring = false;
        if (binding.accessReset) {
          const { accessReset, upgradeEpoch, accessNoticeClaimed, accessDiscardCount } = binding;
          delete binding.accessReset;
          delete binding.upgradeEpoch;
          delete binding.accessNoticeClaimed;
          delete binding.accessDiscardCount;
          this.store.setAdmission({ role: roleGate.role(), epoch: binding.roleEpoch ?? 0 });
          // Only retire the durable reset after the writable handler has taken over.
          retryReset = { accessReset, upgradeEpoch, accessNoticeClaimed, accessDiscardCount };
          await this.saveAccess(binding);
          roleGate.upgradePending = false;
          retryReset = undefined;
          if (generation !== this.generation) return { committed, connected: false };
          if (roleGate.retainedNodeIds.size) {
            // Serialize replay with new vault events that arrived during the binding save.
            await this.queueChange(async () => {
              if (generation !== this.generation) return;
              await docs.resumeAdmitted(roleGate.retainedNodeIds);
              await tree.flush();
              roleGate.retainedNodeIds = new Set();
            });
            if (generation !== this.generation) return { committed, connected: false };
          }
        }
      }
      if (this.openNotes !== undefined) {
        this.lifecycleSignal?.throwIfAborted();
        this.offOpenNotes = this.openNotes.onChange(() => {
          void this.queueChange(async () => {
            await this.reconcileOpenNotes();
            await this.refreshStatus();
          });
        });
        await this.startupStep(this.reconcileOpenNotes(true));
      }

      let filesStart: Promise<void> | null = null;
      let filesStartStopped = false;
      let filesStartReady = false;
      let filesStartRetry: unknown = null;
      let filesStartRetryMs = INITIAL_STORAGE_RETRY_MS;
      const filesStartActive = (): boolean => !filesStartStopped && generation === this.generation &&
        this.files === files && this.feed?.status !== 'signed-out';
      const clearFilesStartRetry = (): void => {
        if (filesStartRetry !== null) this.clock.clearTimeout(filesStartRetry);
        filesStartRetry = null;
      };
      const initializeFiles = (force = false): Promise<void> => {
        if (!filesStartActive()) return Promise.resolve();
        // The published manager state decides whether it needs another start. The
        // preparation promise below only deduplicates work while it is in flight.
        if (this.filesStartState !== null && this.filesStartState.state !== 'idle') {
          const state = this.filesStartState;
          if (state.state === 'failed' && !state.retryPending) void files.start().catch(() => undefined);
          return Promise.resolve();
        }
        if (filesStart !== null) return filesStart;
        if (force) clearFilesStartRetry();
        if (filesStartRetry !== null) return Promise.resolve();
        filesStart = (async () => {
          try {
            const firstReconciliation = await this.store.filesReconciledAt() === null;
            if (!filesStartActive()) return;
            if (firstReconciliation) {
              await tree.relist();
              if (!filesStartActive()) return;
              this.notifyNodes();
            }
            const adopted = await tree.adoptUntrackedFiles(existingBinding && !restoring);
            if (!filesStartActive()) return;
            if (latestStorage !== null) await files.refreshStorage(latestStorage);
            if (!filesStartActive()) return;
            if (firstReconciliation) {
              await this.store.setFilesReconciledAt(this.now());
              if (!filesStartActive()) return;
              this.filesSummary = `${adopted.linked} attachments matched, ${adopted.created} queued, ${adopted.copies} kept beside`;
            }
            // Tree reconciliation completes before activation. Keep the initial attachment
            // reconcile/drain independently awaitable without blocking note/feed startup.
            this.localFilesStatus = null;
            this.filesPreparationError = null;
            void files.start().catch(() => undefined);
            filesStartRetryMs = INITIAL_STORAGE_RETRY_MS;
          } catch (error: unknown) {
            if (!filesStartActive()) return;
            const detail = error instanceof Error ? error.message : 'unknown error';
            this.filesPreparationError = `Could not initialize attachments: ${detail}`;
            const delay = filesStartRetryMs;
            filesStartRetryMs = Math.min(MAX_STORAGE_RETRY_MS, filesStartRetryMs * 2);
            filesStartRetry = this.clock.setTimeout(() => {
              filesStartRetry = null;
              void this.queueChange(() => initializeFiles()).catch(() => undefined);
            }, delay);
            await this.refreshStatus();
          } finally {
            filesStart = null;
          }
        })();
        return filesStart;
      };
      this.retryFilesStart = () => this.queueChange(async () => {
        if (filesStartReady) await initializeFiles(true);
      });
      this.stopFilesStart = () => {
        filesStartStopped = true;
        clearFilesStartRetry();
      };
      let startingFeed = false;
      const feed = new RootFeed({
        ...checkAccess,
        invalidateAccess: () => {
          if (!monitor) return;
          monitor.invalidate();
          this.scheduleAccessRetry();
        },
        api: this.api,
        store: this.store,
        rootId: binding.vaultId,
        hub: this.feedHub,
        onEvents: async (events, reset, cursor) => {
          await this.queueChange(async () => {
            if (generation !== this.generation || this.tree !== tree) return;
            await tree.applyRemotePage(events, reset, cursor);
            if (reset || events.some((event) => event.kind === 'node.upsert' || event.kind === 'node.removed' || event.kind === 'root.mounted')) {
              this.notifyNodes();
            }
            await this.reconcileOpenNotes();
            await this.refreshStatus();
          });
        },
        ...(this.random === undefined ? {} : { random: this.random }),
        onStatus: (status) => {
          if (startingFeed && status === 'connected') this.setState('live');
          else this.feedStatus(status);
        },
        onCaughtUp: () => {
          if (this.feedRecoveryState(generation, feed) === null) return;
          void this.queueChange(async () => {
            if (this.feedRecoveryState(generation, feed) === null) return;
            filesStartReady = true;
            await initializeFiles();
            if (this.feedRecoveryState(generation, feed) === null) return;
            this.acceptingWork = true;
            this.retryPendingDownloads();
            await this.refreshFeedStatus(generation, feed);
          });
        },
      });
      this.feed = feed;
      if (generation !== this.generation) return { committed, connected: false };
      this.accessRetryMs = INITIAL_STORAGE_RETRY_MS;
      // Commit auto-added owners only after successful initial reconciliation.
      const newOwner = initial === undefined && binding.role === 'owner' &&
        !await this.startupStep(this.store.getBinding()) && !await this.startupStep(this.store.getPendingBinding());
      await this.checkActivation();
      if (generation !== this.generation) return { committed, connected: false };
      if (initial !== undefined || newOwner) {
        // Persistence is the binding commit boundary. Everything that can still fail after
        // this point is owned by RootFeed, which keeps its catch-up backoff alive.
        await this.startupStep(this.store.setBinding(binding));
        committed = true;
        await this.checkActivation();
        if (generation !== this.generation) return { committed, connected: false };
      }
      startingFeed = true;
      this.lifecycleSignal?.throwIfAborted();
      this.activateFeed();
      feed.start();
      startingFeed = false;
      await this.startupStep(feed.catchUp());
      if (this.feedRecoveryState(generation, feed) === null) return { committed, connected: false };
      filesStartReady = true;
      await this.startupStep(initializeFiles());
      if (this.feedRecoveryState(generation, feed) === null) return { committed, connected: false };
      this.acceptingWork = true;
      this.retryPendingDownloads();
      // Status may already be live from the socket; editor hosts still need the readiness transition.
      for (const listener of this.listeners) listener();
      const connected = await this.startupStep(this.refreshFeedStatus(generation, feed));
      return { committed, connected };
    } catch (error) {
      if (generation !== this.generation) return { committed, connected: false };
      if (error instanceof AdmissionChanged && initial === undefined) {
        // A tracked editor copy needs proof before handover. Retire the managers
        // before disposal so their interruption cannot fail status or readiness.
        const retired = ++this.generation;
        await this.startupStep(this.stopComponents());
        if (retired === this.generation) this.scheduleAccessRetry();
        return { committed, connected: false };
      }
      this.rejectAttachmentsReady(generation, error);
      const message = error instanceof Error ? error.message : 'Note synchronization failed';
      const state = error instanceof SyncApiError && (error.kind === 'network' || error.kind === 'unavailable')
        ? 'offline'
        : error instanceof SyncApiError && error.kind === 'auth' ? 'signed-out' : 'error';
      if (initial !== undefined && committed) {
        // RootFeed has already scheduled its catch-up retry. Keep the durable binding and
        // initialized tree/doc components available while startup recovers in the background.
        this.acceptingWork = this.docs !== null && this.tree !== null;
        await this.startupStep(this.refreshStatus(state, message));
        return { committed: true, connected: false };
      }
      if (initial !== undefined) this.binding = null;
      this.acceptingWork = false;
      try {
        await this.startupStep(this.stopComponents(state === 'offline' && initial === undefined && this.localFilesStatus !== null));
      } finally {
        // Retiring handlers must finish in their admission epoch. Restore the retry
        // obligation for an in-place resume only once those handlers have drained.
        if (retryReset && generation === this.generation) Object.assign(binding, retryReset);
      }
      await this.startupStep(this.refreshStatus(state, message));
      const interrupted = error instanceof DocumentTransportReset || isSharedBinding(binding) &&
        error instanceof SyncApiError && ['network', 'unavailable', 'rate_limited'].includes(error.kind);
      if ((listingFailed || interrupted) && initial === undefined && generation === this.generation) this.scheduleAccessRetry();
      throw error;
    }
  }

  private async stopComponents(keepLocalAttachments = false): Promise<void> {
    this.acceptingWork = false;
    this.quiesceComponents(keepLocalAttachments);
    const docs = this.docs;
    const disposing = docs?.dispose() ?? Promise.resolve();
    this.feed = null;
    this.tree = null;
    if (!keepLocalAttachments) {
      this.files = null;
      this.thumbnails = null;
      this.localFilesStatus = null;
    }
    await this.changeTail;
    this.docs = null;
    await disposing;
    await Promise.allSettled(this.thumbnailWrites);
    this.roleGate?.dispose();
    this.workspaceLive.clear();
    this.explicitLive.clear();
  }

  /** Stops producers synchronously; their already-running work is drained by stopComponents. */
  private quiesceComponents(keepLocalAttachments = false): void {
    this.clearAccessRetry();
    this.accessMonitor?.invalidate();
    this.presence?.dispose();
    this.presence = null;
    this.clearIncomingProgress();
    this.stopFilesStart?.();
    this.stopFilesStart = null;
    this.retryFilesStart = null;
    this.stopStorageRefresh?.();
    this.stopStorageRefresh = null;
    this.refreshCurrentStorage = null;
    this.routedChange = null;
    this.offOpenNotes?.();
    this.offOpenNotes = null;
    this.feed?.stop();
    if (this.tree) this.stoppedRefusals = this.tree.recentRefusals();
    this.tree?.dispose();
    if (!keepLocalAttachments) {
      if (this.files !== null) {
        this.retiredFiles.add(this.files);
        this.files.dispose();
      }
      if (this.thumbnails && this.tree) {
        const drain = this.thumbnails.handOver([...this.tree.trackedNodes().keys()]);
        this.thumbnailWrites.add(drain);
        void drain.then(() => this.thumbnailWrites.delete(drain), () => this.thumbnailWrites.delete(drain));
      }
      this.thumbnails?.dispose();
      this.thumbnails = null;
      this.localFilesStatus = null;
    }
    // dispose() marks the manager first and synchronously rejects network waits.
    if (this.docs) this.stoppedPendingNotes = new Set([...this.stoppedPendingNotes, ...this.docs.pendingNoteIds()]);
    void this.docs?.dispose();
  }

  private queueChange(task: () => Promise<void>): Promise<void> {
    const run = this.changeTail.then(task);
    this.changeTail = run.catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : 'Note synchronization failed';
      await this.refreshStatus('error', message);
    });
    return run;
  }

  private async reconcileOpenNotes(attachExisting = false): Promise<void> {
    const source = this.openNotes;
    const docs = this.docs;
    if (source === undefined || docs === null) return;
    const next = await this.resolveOpenNotes();
    const previous = this.workspaceLive;
    this.workspaceLive = next;
    for (const nodeId of previous) {
      if (!next.has(nodeId) && !this.explicitLive.has(nodeId)) docs.detach(nodeId);
    }
    const opened = [...next].filter((nodeId) => attachExisting || !previous.has(nodeId));
    if (this.docRetryPending()) {
      // The engine timer restarts all held roots from their current workspaceLive sets.
      for (const nodeId of opened) docs.deferLive(nodeId);
      return;
    }
    await Promise.all(opened.map((nodeId) => docs.attach(nodeId, 'live')));
  }

  private async resolveOpenNotes(): Promise<Set<string>> {
    const source = this.openNotes;
    if (source === undefined) return new Set();
    const nodes = await this.store.nodes();
    const index = new PathIndex(nodes.map((node) => [node.id, node.path] as const));
    const noteIds = new Set(nodes.filter((node) => node.kind === 'note').map((node) => node.id));
    return new Set(source.current().flatMap((path) => {
      const nodeId = index.byPath(path);
      return nodeId !== null && noteIds.has(nodeId) ? [nodeId] : [];
    }));
  }

  private async noteIdAtPath(path: string): Promise<string | null> {
    const nodes = await this.store.nodes();
    const index = new PathIndex(nodes.map((node) => [node.id, node.path] as const));
    const nodeId = index.byPath(path);
    return nodeId !== null && nodes.some((node) => node.id === nodeId && node.kind === 'note') ? nodeId : null;
  }

  private releaseExplicit(nodeId: string, detach: boolean): void {
    const count = this.explicitLive.get(nodeId) ?? 0;
    if (count <= 1) this.explicitLive.delete(nodeId);
    else this.explicitLive.set(nodeId, count - 1);
    if (detach && !this.explicitLive.has(nodeId) && !this.workspaceLive.has(nodeId)) this.docs?.detach(nodeId);
  }

  private beginAttachmentsReady(generation: number): void {
    this.interruptAttachmentsReady();
    this.attachmentsReadyState = this.createAttachmentsReady(generation);
  }

  private get filesStartError(): string | null {
    const state = this.filesStartState;
    if (state?.state !== 'failed') return null;
    const detail = state.error instanceof Error ? state.error.message : 'unknown error';
    return `Could not initialize attachments: ${detail}`;
  }

  private followAttachmentsStart(generation: number, start: FileManagerStartState): void {
    const state = this.attachmentsReadyState;
    if (state === null || state.generation !== generation) return;
    const phase = start.state === 'started' ? 'started'
      : start.state === 'failed' && !start.retryPending ? 'failed' : 'pending';
    if (state.phase !== 'pending' && (state.phase !== phase || phase === 'failed')) {
      this.attachmentsReadyState = this.createAttachmentsReady(generation);
    }
    if (start.state === 'failed') this.failAttachmentsReady(generation, start.error, start.retryPending);
  }

  private createAttachmentsReady(generation: number): AttachmentsReadyState {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    // Most callers need live note sync, not attachment quiescence. Keep the tracked
    // rejection observable through attachmentsReady() without creating an unhandled one.
    void promise.catch(() => undefined);
    return { generation, promise, resolve, reject, phase: 'pending' };
  }

  private resolveAttachmentsReady(generation: number): void {
    const state = this.attachmentsReadyState;
    if (state === null || state.generation !== generation || state.phase !== 'pending') return;
    state.phase = 'started';
    state.resolve();
  }

  private failAttachmentsReady(generation: number, error: unknown, retryPending: boolean): void {
    if (retryPending) return;
    const state = this.attachmentsReadyState;
    if (state === null || state.generation !== generation || state.phase !== 'pending') return;
    state.phase = 'failed';
    state.reject(error);
  }

  private rejectAttachmentsReady(generation: number, error: unknown): void {
    this.failAttachmentsReady(generation, error, false);
  }

  private interruptAttachmentsReady(): void {
    const state = this.attachmentsReadyState;
    if (state === null || state.phase !== 'pending') return;
    state.phase = 'failed';
    state.reject(new Error('Attachment initialization was interrupted'));
  }

  private feedStatus(status: FeedClientStatus): void {
    if (status === 'connected') {
      void this.presence?.refresh();
      this.setState('live');
      if (this.acceptingWork && !this.resuming) void this.refreshCurrentStorage?.(true);
      void this.retryFilesStart?.().catch(() => undefined);
    }
    else if (status === 'offline') this.setState('offline');
    else if (status === 'signed-out') {
      this.clearAccessRetry();
      this.acceptingWork = false;
      this.setState('signed-out');
    }
  }

  private feedRecoveryState(
    generation: number,
    feed: RootFeed,
  ): Extract<SyncStatus['state'], 'live' | 'offline'> | null {
    if (generation !== this.generation || this.feed !== feed
      || this.status.state === 'off' || this.status.state === 'signed-out') return null;
    if (feed.status === 'offline') return 'offline';
    return feed.status === 'connecting' || feed.status === 'connected' ? 'live' : null;
  }

  private async refreshFeedStatus(generation: number, feed: RootFeed): Promise<boolean> {
    const state = this.feedRecoveryState(generation, feed);
    if (state === null) return false;
    await this.refreshStatus(state);
    return true;
  }

  private setState(state: SyncStatus['state']): void {
    void this.refreshStatus(state).catch(() => undefined);
  }

  /** A burst of progress/receipt events needs one trailing read, never overlapping inventories. */
  private refreshStatus(state?: SyncStatus['state'], lastError?: string): Promise<void> {
    // A failed enqueue can leave the arrival window before a trailing refresh starts.
    // Keep that snapshot with the error when progress notifications coalesce.
    this.requestedRefresh = { state: state ?? this.requestedRefresh?.state,
      lastError: lastError ?? this.requestedRefresh?.lastError,
      failedArrivals: lastError ? this.arrivingChanges() : this.requestedRefresh?.failedArrivals };
    this.refreshing ??= this.runRefresh();
    return this.refreshing;
  }

  private async runRefresh(): Promise<void> {
    try {
      while (this.requestedRefresh) {
        const { state, lastError, failedArrivals } = this.requestedRefresh;
        this.requestedRefresh = undefined;
        const generation = this.generation;
        try {
          await this.readStatus(state, lastError, failedArrivals);
        } catch (error) {
          // A store/list failure has no per-file scope. Keep the previous inventory and
          // drain any request that arrived during this read. Explicit snapshots still reject.
          if (generation !== this.generation) continue;
          const detail = error instanceof Error ? error.message : 'unknown error';
          this.setStatus({ ...this.status, state: this.inventoryState(state, true),
            lastError: `Could not check local changes — ${detail}` },
            this.uploadsByPath);
        }
      }
    } finally { this.refreshing = null; }
  }

  private inventoryState(state: SyncStatus['state'] | undefined, failed: boolean): SyncStatus['state'] {
    const requested = state ?? this.stateBeforeInventoryError ?? this.status.state;
    this.stateBeforeInventoryError = failed ? requested : undefined;
    return failed && requested !== 'off' && requested !== 'signed-out' ? 'error' : requested;
  }

  private async readStatus(state?: SyncStatus['state'], lastError?: string, failedArrivals?: LocalChange[]): Promise<void> {
    const generation = this.generation;
    const rows = await uploadRows(this.store);
    const { queued, unsyncable, nodes } = rows;
    const paths = new Map(nodes.map((node) => [node.id, node.path]));
    const documents = this.docs?.getStatusSummary() ?? { failures: [], pendingUpdates: 0 };
    const documentFailures = documents.failures.map((failure) => ({
      ...failure,
      path: paths.get(failure.nodeId) ?? failure.nodeId,
    }));
    const documentError = documentFailures.length === 0
      ? undefined
      : `${documentFailures.length} note${documentFailures.length === 1 ? '' : 's'} need attention`;
    await this.refreshLocalFiles();
    const startError = this.filesStartError ?? this.filesPreparationError;
    const managerFiles = this.localFilesStatus ?? this.files?.status() ?? emptyFilesStatus();
    const uploads = this.binding === null ? null : await this.collectCurrentUploads(managerFiles, rows, failedArrivals);
    if (generation !== this.generation) return;
    const failed = uploads?.entries.find((entry) => entry.error);
    const inventoryError = failed && `Could not check ${failed.path} — ${failed.error}`;
    const statusError = lastError ?? inventoryError ?? documentError ?? startError ?? this.storageError ?? undefined;
    const requestedState = this.inventoryState(state, !!inventoryError);
    const initializationFailed = startError !== null && requestedState !== 'signed-out' && requestedState !== 'off';
    const uploadsByPath = new Map<string, UploadEntry>();
    const tooLarge = new Set<string>();
    for (const entry of uploads?.entries ?? []) {
      if (entry.state === 'too-large') tooLarge.add(entry.path);
      if (entry.kind !== 'folder') uploadsByPath.set(entry.path, entry);
    }
    this.setStatus({
      state: documentFailures.length > 0 || initializationFailed ? 'error' : requestedState,
      queued: queued.length,
      notUploaded: uploads?.notUploaded ?? 0,
      notSynced: unsyncable.map((record) => record.path).sort(),
      pendingDocumentUpdates: documents.pendingUpdates,
      documentFailures,
      files: { ...managerFiles, tooLarge: [...tooLarge].sort(), maxFileBytes: this.maxFileBytes },
      filesSummary: this.filesSummary,
      ...(statusError === undefined ? {} : { lastError: statusError }),
    }, uploadsByPath);
  }

  private transportState(): SyncStatus['state'] {
    if (this.feed?.status === 'connected' || this.feed?.status === 'connecting') return 'live';
    if (this.feed?.status === 'offline') return 'offline';
    if (this.feed?.status === 'signed-out') return 'signed-out';
    return this.status.state === 'error' && this.status.documentFailures.length > 0
      ? 'live'
      : this.status.state;
  }

  private setStatus(status: SyncStatus, uploadsByPath = new Map<string, UploadEntry>()): void {
    this.trackIncomingProgress(status.files.incoming);
    const same = this.status.state === status.state
      && this.status.queued === status.queued
      && this.status.notUploaded === status.notUploaded
      && this.uploadsByPath.size === uploadsByPath.size
      && [...uploadsByPath].every(([path, entry]) => {
        const previous = this.uploadsByPath.get(path);
        return previous?.state === entry.state && previous.error === entry.error;
      })
      && this.status.lastError === status.lastError
      && this.status.pendingDocumentUpdates === status.pendingDocumentUpdates
      && this.status.filesSummary === status.filesSummary
      && sameFilesStatus(this.status.files, status.files)
      && this.status.notSynced.length === status.notSynced.length
      && this.status.notSynced.every((path, index) => path === status.notSynced[index])
      && this.status.documentFailures.length === status.documentFailures.length
      && this.status.documentFailures.every((failure, index) => {
        const next = status.documentFailures[index];
        return next !== undefined && failure.nodeId === next.nodeId && failure.path === next.path
          && failure.kind === next.kind && failure.error === next.error;
      });
    if (same) return;
    this.uploadsByPath = uploadsByPath;
    this.status = status;
    for (const listener of this.listeners) listener();
  }

  private trackIncomingProgress(incoming: FilesStatus['incoming']): void {
    const active = new Set<string>();
    for (const file of incoming) {
      active.add(file.nodeId);
      const previous = this.incomingProgress.get(file.nodeId);
      if (previous?.sha256 === file.sha256 && previous.received === file.received) continue;
      if (previous !== undefined) this.clock.clearTimeout(previous.timer);
      const observed = {
        sha256: file.sha256,
        received: file.received,
        changedAt: this.clock.now(),
        timer: undefined as unknown,
      };
      observed.timer = this.clock.setTimeout(() => {
        if (this.incomingProgress.get(file.nodeId) !== observed) return;
        const current = this.status.files.incoming.find((candidate) => candidate.nodeId === file.nodeId);
        if (current?.sha256 !== observed.sha256 || current.received !== observed.received) return;
        for (const listener of this.listeners) listener();
      }, STALLED_MS);
      this.incomingProgress.set(file.nodeId, observed);
    }
    for (const [nodeId, observed] of this.incomingProgress) {
      if (active.has(nodeId)) continue;
      this.clock.clearTimeout(observed.timer);
      this.incomingProgress.delete(nodeId);
    }
  }

  private clearIncomingProgress(): void {
    for (const observed of this.incomingProgress.values()) this.clock.clearTimeout(observed.timer);
    this.incomingProgress.clear();
  }

  private notifyNodes(): void {
    for (const listener of this.nodeListeners) listener();
  }

  private enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(task);
    this.lifecycleTail = run.then(() => undefined, () => undefined);
    return run;
  }
}

/** Local event bus over a placed adapter; it never registers another raw vault listener. */
class RoutedRootAdapter implements VaultAdapter {
  private readonly listeners = new Set<(change: LocalChange) => void>();
  private readonly restores = new Map<string, { current: () => boolean; settled: Promise<void> }>();

  constructor(private readonly delegate: VaultAdapter) {}

  /** A download or placeholder can wait inside its producer after the top
   * was deleted again. Recheck at the actual write, scoped to that path. */
  async restoring(path: string, current: () => boolean, restore: () => Promise<void>): Promise<void> {
    const previous = this.restores.get(path);
    if (previous) {
      if (previous.current()) throw new Error('File restoration already in progress');
      // Keep the stale write veto in place until its producer has retired the
      // old job. Otherwise it could write through the new generation's guard.
      await previous.settled;
      if (!current()) return;
    }
    let release!: () => void;
    const settled = new Promise<void>((resolve) => { release = resolve; });
    this.restores.set(path, { current, settled });
    try { await restore(); }
    finally { this.restores.delete(path); release(); }
  }

  private destination(path: string): VaultAdapter {
    const restore = this.restores.get(path);
    if (restore && !restore.current()) throw new Error('Root changed during restoration');
    return this.delegate;
  }

  get configDir(): string { return this.delegate.configDir; }
  fileRevision(path: string): number | null { return this.delegate.fileRevision(path); }
  list(): Promise<LocalEntry[]> { return this.delegate.list(); }
  pathExists(path: string): Promise<boolean> { return this.delegate.pathExists(path); }
  listPath(path: string): Promise<LocalDirectoryListing> { return this.delegate.listPath(path); }
  loadedKind(path: string): LocalEntry['kind'] | null { return this.delegate.loadedKind(path); }
  exactKind(path: string): Promise<LocalEntry['kind'] | null> {
    return this.delegate.exactKind?.(path) ?? exactKind(this.delegate, path);
  }
  readText(path: string): Promise<string> { return this.delegate.readText(path); }
  readBinary(path: string): Promise<Uint8Array> { return this.delegate.readBinary(path); }
  writeText(path: string, text: string): Promise<void> { return this.delegate.writeText(path, text); }
  writeBinary(path: string, data: Uint8Array): Promise<void> { return this.destination(path).writeBinary(path, data); }
  createEmptyFile(path: string): Promise<boolean> { return this.destination(path).createEmptyFile(path); }
  createTextFile(path: string, text: string): Promise<boolean> { return this.destination(path).createTextFile(path, text); }
  deleteFile(path: string, verify?: RemovalGuard): Promise<void> { return this.delegate.deleteFile(path, verify); }
  canRemoveFolder(path: string): boolean { return this.delegate.canRemoveFolder?.(path) ?? true; }
  removePermanent(path: string, kind: LocalEntry['kind'], verify?: RemovalGuard): Promise<void> {
    return this.delegate.removePermanent(path, kind, verify);
  }
  processText(path: string, fn: (current: string) => string): Promise<void> {
    return this.destination(path).processText(path, fn);
  }
  createFolder(path: string): Promise<void> { return this.destination(path).createFolder(path); }
  createFolderExclusive(path: string): Promise<boolean> { return this.delegate.createFolderExclusive(path); }
  rename(from: string, to: string): Promise<void> { return this.delegate.rename(from, to); }
  trash(path: string): Promise<void> { return this.delegate.trash(path); }
  stat(path: string, physical = false): Promise<{ mtime: number; size: number } | null> {
    return this.delegate.stat(path, physical);
  }
  onChange(listener: (change: LocalChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(change: LocalChange): void {
    for (const listener of [...this.listeners]) listener(change);
  }
}

function emptyFilesStatus(): EngineFilesStatus {
  return {
    transfer: null,
    queued: 0,
    placeholders: [],
    incoming: [],
    tooLarge: [],
    storage: null,
    quotaBlocked: null,
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  };
}

function cloneFilesStatus(status: EngineFilesStatus): EngineFilesStatus {
  return {
    ...status,
    transfer: status.transfer === null ? null : { ...status.transfer },
    placeholders: status.placeholders.map((file) => ({ ...file })),
    incoming: status.incoming.map((file) => ({ ...file })),
    tooLarge: [...status.tooLarge],
    storage: status.storage === null ? null : { ...status.storage },
    quotaBlocked: status.quotaBlocked === null ? null : { ...status.quotaBlocked },
  };
}

function sameFilesStatus(left: EngineFilesStatus, right: EngineFilesStatus): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function fileNoticeText(notice: FileNotice, maxFileBytes: number): string {
  const name = fileName(notice.path);
  if (notice.kind === 'replaced') {
    return `${name}: your version replaced a newer one from ${notice.deviceName ?? 'another device'}. Theirs is in the file's history.`;
  }
  if (notice.kind === 'quota') {
    const owner = notice.owner === 'you' ? 'your' : `${notice.owner}'s`;
    return `${name} was not uploaded: ${owner} storage is full (${formatBytes(notice.usedBytes)} of ${formatBytes(notice.quotaBytes)}).`;
  }
  return `${name} is over ${formatBytes(maxFileBytes)} and will not sync.`;
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}
