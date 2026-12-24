import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { nameKey, newId, validateName } from '@akashic-records/sync-shared';
import { Notice, Platform } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';

import { defaultClock, type Clock } from '../client/connection';
import { removalSegments, type LocalChange, type RawVaultAdapter } from './adapter';
import { accessLossMessage, listAccessRoots } from './access';
import { SyncApiError } from './api';
import { discardSuffix, type UploadSnapshot } from './uploadStatus';
import {
  containedRoots, containsPath, exactKind, lossGroup, overlaps, placementRenames, prunePlacementParents,
  sameCleanupDestination, samePlacement, sweepPlacement,
} from './accessCleanup';
import { adoptSubtree, transferAdoption, type AdoptionStep } from './adoption';
import { inventoryLocalNotes, planBinding, type BindingPlan, type BindingProgress } from './binding';
import { ByteBudget } from './byteBudget';
import { MoveBackReceipts, PluginDeleteReceipts, routeChange } from './changeRouter';
import { ownerCacheAhead, prepareOwnerNote } from './docs';
import { DownloadModeController } from './downloadModes';
import { folderChain } from './downloadModes';
import { selectPlacement } from './accountSync';
import { FeedHub } from './feedHub';
import { ownedPlaceholderPath, reserveStoppedFiles } from './files';
import type { WebSocketLike } from './feed';
import { LivePlacements } from './livePlacements';
import { PlacedRootAdapter } from './placedAdapter';
import { PlacementIndex } from './placements';
import { isAlwaysLocal, pathKey } from './paths';
import {
  accountScopeKey, ActivationBlocked, placementBaseline, serviceIdentity,
  type CleanupIntent, type CleanupReason, type CleanupRebase, type DownloadMode, type PendingPlacement, type Registry, type RootRecord,
  type Activation, type RootState, type StopRequest, type StopVersions,
} from './registry';
import type { LeaveOutcome, LeaveReadiness } from './rootActions';
import type { RootInfo, RootKind } from './rootsContract';
import {
  RootRuntime,
  fileNoticeText,
  type FileSyncBadgeState,
  type InitialBindResult,
  type OpenNotesSource,
  type RootRuntimeApi,
  type SyncStatus,
} from './rootRuntime';
import type { Binding, FileState, LocalNode, LocalStore } from './store';
import { StorageReader } from './storageReader';
import type { ThumbnailRenderer } from './thumbnailRenderer';
import { TransferLane, type TransferView } from './transferLane';
import { belowMount, ownedTreeNodes, removeTrackedFile } from './tree';

export { fileNoticeText };
export type {
  EngineFilesStatus,
  FileSyncBadge,
  FileSyncBadgeState,
  InitialBindResult,
  OpenNotesSource,
  SyncStatus,
} from './rootRuntime';

export type SyncEngineApi = RootRuntimeApi;

export interface EngineStatus {
  aggregate: SyncStatus;
  roots: ReadonlyMap<string, SyncStatus>;
  accountStorage: SyncStatus['files']['storage'];
}

export interface SyncEngineDeps {
  onNoteDocument?: (path: string, nodeId: string, doc: Y.Doc) => void;
  onAdoptionStep?: (step: AdoptionStep) => Promise<void>;
  api: SyncEngineApi;
  registry: Registry;
  openStore: (storeName: string) => Promise<LocalStore>;
  deleteStore?: (storeName: string) => Promise<void>;
  onStoreReleased?: (storeName: string) => void;
  /** The migrated 0.5 database retained by setup UI until Task 8 removes that UI. */
  legacyStoreName?: string;
  adapter: RawVaultAdapter;
  serviceUrl?: string;
  userId?: string;
  deviceName: string;
  deviceSessionId: string;
  openNotes?: OpenNotesSource;
  openFeedSocket?: (url: string, protocols: string[]) => WebSocketLike;
  createDocSocket?: (url: string) => HocuspocusProviderWebsocket;
  now?: () => number;
  random?: () => number;
  isMobile?: boolean;
  mobileDownloadMb?: () => number | null;
  clock?: Clock;
  createThumbnailRenderer: () => ThumbnailRenderer;
  onAccessLost?: () => void;
}

interface CleanupRequest {
  rootId: string;
  reason: CleanupReason;
}

interface HeldRoot {
  record: RootRecord;
  since?: StopVersions;
  boundAt: number;
  restoration?: { path: string };
  placementError?: string;
  runtime: RootRuntime;
  store: LocalStore;
  ownedStore: boolean;
  offStatus: () => void;
  offNodes: () => void;
  offAwareness: () => void;
}

interface LeaveSession {
  participants: HeldRoot[];
  notify(change?: LocalChange): void;
  finish(committed: boolean): void;
  prepared?: (roots: RootInfo[], snapshots: UploadSnapshot[], records: RootRecord[]) => boolean;
}

export interface EngineRootActions {
  onTopDeleted(rootId: string, mounted?: boolean): Promise<'left' | 'kept'>;
  placementMoved(rootId: string, to: string): Promise<void>;
}

const DELETE_QUIET_WINDOW_MS = 250;
const INITIAL_DOC_RETRY_MS = 1_000;
const MAX_DOC_RETRY_MS = 60_000;

/** Multi-root host. RootRuntime retains the mature one-root synchronization behavior. */
export class SyncEngine {
  private readonly onNoteDocument: SyncEngineDeps['onNoteDocument'];
  private readonly onAdoptionStep?: SyncEngineDeps['onAdoptionStep'];
  private readonly api: SyncEngineApi;
  private readonly registry: Registry;
  private readonly openStore: (storeName: string) => Promise<LocalStore>;
  private readonly deleteStore?: (storeName: string) => Promise<void>;
  private readonly onStoreReleased: (storeName: string) => void;
  private readonly legacyStoreName?: string;
  private readonly adapter: RawVaultAdapter;
  private readonly livePlacements: LivePlacements;
  private readonly serviceUrl?: string;
  private readonly accountUserId?: string;
  readonly deviceName: string;
  readonly deviceSessionId: string;
  private readonly openNotes?: OpenNotesSource;
  private readonly openFeedSocket: NonNullable<SyncEngineDeps['openFeedSocket']>;
  private readonly createDocSocket: NonNullable<SyncEngineDeps['createDocSocket']>;
  private readonly now?: () => number;
  private readonly random?: () => number;
  private readonly isMobile: boolean;
  private readonly mobileDownloadMb: () => number | null;
  private readonly clock: Clock;
  private readonly storageReader: StorageReader;
  private readonly createThumbnailRenderer: () => ThumbnailRenderer;
  private readonly onAccessLost: () => void;
  private readonly byteBudget = new ByteBudget();
  private readonly transferLane = new TransferLane();
  private readonly downloadModes: DownloadModeController;
  private readonly receipts = new MoveBackReceipts();
  private readonly pluginDeletes = new PluginDeleteReceipts();
  private readonly routedWork = new Map<Parameters<typeof routeChange>[0], number>();
  private readonly arrivals = new Map<Parameters<typeof routeChange>[0], number>();
  private arrivalSequence = 0;
  private readonly routingArrivals = new Set<Parameters<typeof routeChange>[0]>();
  private replayGeneration = 0;
  private replayFlight: Promise<void> | null = null;
  private replayAgain = false;
  private readonly held = new Map<string, HeldRoot>();
  private readonly records = new Map<string, RootRecord>();
  private readonly fileNodes = new Map<string, { id: string; path: string }>();
  private readonly listeners = new Set<() => void>();
  private readonly nodeListeners = new Set<() => void>();
  private readonly awarenessListeners = new Set<(nodeId: string) => void>();
  private index: PlacementIndex;
  private rootActions: EngineRootActions | null = null;
  private hub: FeedHub | null = null;
  private hubServiceUrl: string | null = null;
  private offRevoked: (() => void) | null = null;
  private docSocket: HocuspocusProviderWebsocket | null = null;
  private docSocketUrl: string | null = null;
  private docRetry: unknown = null;
  private docRetryMs = INITIAL_DOC_RETRY_MS;
  private offVault: (() => void) | null = null;
  private changeTail: Promise<void> = Promise.resolve();
  private placementTail: Promise<void> = Promise.resolve();
  private placementPending = 0;
  private readonly placementChanges = new Map<string, Promise<void>>();
  private readonly placementVersions = new Map<string, number>();
  private readonly pendingChanges: Parameters<typeof routeChange>[0][] = [];
  private routingChanges = false;
  private deleteQuietPromise: Promise<void> | null = null;
  private deleteQuietResolve: (() => void) | null = null;
  private deleteQuietTimer: unknown = null;
  private readonly uncertainDeletes = new Set<LocalChange>();
  private deleteRetry: unknown = null;
  private deleteRetryMs = DELETE_QUIET_WINDOW_MS;
  private deleteError: string | null = null;
  private editorBindingToken: object = {};
  private accessSettledOverride: Promise<void> | null = null;
  private idleState: SyncStatus['state'] = 'off';
  private hostError: string | null = null;
  private accountError: string | null = null;
  private readonly lifecycle = new AbortController();
  private readonly starts = new Set<Promise<unknown>>();
  private readonly rootStarts = new Map<string, Promise<void>>();
  private readonly mountPaths = new Map<string, string>();
  private readonly mountFlights = new Map<string, Promise<void>>();
  private readonly mountDiscoveries = new Map<string, Promise<void>>();
  private readonly adoptingRoots = new Set<string>();
  private readonly pendingTopDeletes = new Set<string>();
  private readonly topDecisions = new Set<string>();
  private readonly leaves = new Map<string, LeaveSession>();
  private readonly cleanupRequests = new Set<CleanupRequest>();
  private unresolved = new Set<string>();
  // Cleanup is serialized. Keep the old identity pinned through startup's
  // authenticated listing and any viewer reconciliation it triggers.
  private reactivating?: RootRecord;
  private cleanupTail: Promise<void> = Promise.resolve();
  private cleanupRetry: unknown = null;
  private cleanupRetryMs = INITIAL_DOC_RETRY_MS;
  private recovering = false;

  constructor(deps: SyncEngineDeps) {
    this.onNoteDocument = deps.onNoteDocument;
    this.onAdoptionStep = deps.onAdoptionStep;
    if (deps.registry.scope !== undefined && (deps.serviceUrl === undefined || deps.userId === undefined ||
      accountScopeKey(deps.registry.scope) !== accountScopeKey({ serviceUrl: deps.serviceUrl, userId: deps.userId }))) {
      throw new Error('Registry belongs to another service or account');
    }
    this.api = deps.api;
    this.registry = deps.registry;
    this.downloadModes = new DownloadModeController(this.registry,
      (rootId) => this.held.get(rootId)?.runtime.downloadModeTarget() ?? null);
    this.openStore = deps.openStore;
    this.deleteStore = deps.deleteStore;
    this.onStoreReleased = deps.onStoreReleased ?? (() => undefined);
    this.legacyStoreName = deps.legacyStoreName;
    this.adapter = deps.adapter;
    this.livePlacements = new LivePlacements(this.registry, this.adapter, this.lifecycle.signal);
    this.registry.folderCreatedAt = deps.adapter.folderCreatedAt?.bind(deps.adapter) ?? (async () => null);
    this.serviceUrl = deps.serviceUrl;
    this.accountUserId = deps.userId;
    this.deviceName = deps.deviceName;
    this.deviceSessionId = deps.deviceSessionId;
    this.openNotes = deps.openNotes;
    this.openFeedSocket = deps.openFeedSocket ?? ((url, protocols) => new WebSocket(url, protocols));
    this.createDocSocket = deps.createDocSocket ?? ((url) => new HocuspocusProviderWebsocket({ url }));
    this.now = deps.now;
    this.random = deps.random;
    this.isMobile = deps.isMobile ?? Platform.isMobile;
    this.mobileDownloadMb = deps.mobileDownloadMb ?? (() => null);
    this.clock = deps.clock ?? defaultClock();
    this.storageReader = new StorageReader(() => {
      this.checkActive(); // Also covers a trailing refresh queued before retirement.
      return this.api.storage();
    }, this.clock);
    this.createThumbnailRenderer = deps.createThumbnailRenderer;
    this.onAccessLost = deps.onAccessLost ?? (() => undefined);
    this.index = new PlacementIndex([], new Map(), this.adapter.configDir);
  }

  startAll(onReady?: () => void): Promise<void> {
    return this.trackStart(this.startAllNow(onReady));
  }

  private async startAllNow(onReady?: () => void): Promise<void> {
    this.checkActive();
    this.idleState = 'off';
    this.hostError = null;
    const [since, records] = await Promise.all([this.registry.stopVersions(), this.registry.roots()]);
    this.checkActive();
    this.records.clear();
    for (const record of records) this.records.set(record.rootId, record);
    for (const adoption of await this.registry.pendingAdoptions()) {
      const record = this.records.get(adoption.rootId);
      // Re-placement committed after the data steps, but shutdown may have interrupted journal removal.
      if (record !== undefined && record.mount === undefined && !record.adoptionNeeded) {
        await this.registry.completeAdoption(adoption.rootId);
      } else this.adoptingRoots.add(adoption.rootId);
    }
    await this.refreshIndex();
    this.checkActive();
    this.ensureVaultListener();
    this.recovering = true;
    try { await this.resumeCleanups(); }
    catch { this.checkActive(); } // Failed intents remain closed and scheduled for retry.
    finally { this.recovering = false; }
    const pending = new Set((await this.registry.pendingCleanups()).flatMap((intent) =>
      intent.roots.filter((root) => !intent.cleared.includes(root.rootId)).map((root) => root.rootId)));
    for (const { rootId } of await this.registry.pendingStops()) pending.add(rootId);
    this.checkActive();
    const active = [...this.records.values()].filter((record) => record.state === 'active' &&
      record.mount === undefined && !record.adoptionNeeded && !pending.has(record.rootId));
    const prepared = await Promise.allSettled(active.map((record) => this.prepareRootRecord(record, undefined, since)));
    this.checkActive();
    // Only local preparation belongs on the account barrier. In particular, an
    // uncached file identity can need the network and must run independently.
    const starting = prepared.map((result) => result.status === 'fulfilled'
      ? this.startPreparedRoot(result.value) : Promise.reject(result.reason instanceof Error ? result.reason : new Error('Root preparation failed')));
    const settled = Promise.allSettled(starting);
    onReady?.();
    const starts = await settled;
    this.checkActive();
    void this.replayDeferredChanges().catch((error: unknown) => this.recordHostError(error));
    this.emitStatus();
    if (active.length === 1 && starts[0]?.status === 'rejected') throw starts[0].reason;
  }

  /** Waits for every held root's initial attachment reconcile and transfer drain. */
  async rootsSettled(): Promise<void> {
    let size: number;
    do {
      size = this.held.size;
      // A cold loss can keep the frozen inventory open for retries. Its
      // interrupted startup has no attachment work left to join.
      const results = await Promise.allSettled([...this.held.values()]
        .filter(({ runtime }) => !runtime.cleanupFrozen).map(({ runtime }) => runtime.attachmentsReady()));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
    } while (size !== this.held.size);
  }

  mountedPath(rootId: string): string | null {
    const mount = this.records.get(rootId)?.mount;
    if (mount === undefined) return null;
    const parent = this.records.get(mount.parentRootId);
    const rel = this.runtime(mount.parentRootId)?.trackedPath(mount.mountNodeId) ?? this.mountPaths.get(rootId);
    return parent === undefined || rel === undefined || rel === null ? null
      : parent.path === '' ? rel : `${parent.path}/${rel}`;
  }

  async resolvedDownloadMode(rootId: string, chain: string[]): Promise<DownloadMode> {
    for (const id of [...chain].reverse().concat('')) {
      const mode = await this.registry.downloadMode(rootId, id);
      if (mode !== null) return mode;
    }
    const mount = this.records.get(rootId)?.mount;
    if (mount !== undefined) {
      const store = this.held.get(mount.parentRootId)?.store;
      const nodes = new Map((await store?.nodes() ?? []).map((node) => [node.id, node]));
      const node = nodes.get(mount.mountNodeId);
      return this.resolvedDownloadMode(mount.parentRootId, node === undefined ? [mount.mountNodeId] : folderChain(node, nodes));
    }
    return this.isMobile ? 'notes-downloaded' : 'available-offline';
  }

  /** Both the parent boundary and the account placement can hide a node before its child runtime starts. */
  pendingMount(rootId: string): Promise<void> | undefined {
    return this.mountDiscoveries.get(rootId) ?? this.mountFlights.get(rootId);
  }

  private trackMountDiscovery(rootId: string, discovery: Promise<void>): Promise<void> {
    const work = discovery.finally(() => {
      if (this.mountDiscoveries.get(rootId) === work) this.mountDiscoveries.delete(rootId);
    });
    this.mountDiscoveries.set(rootId, work);
    return work;
  }

  /** Idempotent discovery shared by account events and parent tree snapshots. */
  mountRoot(root: RootInfo, add?: StopVersions): Promise<void> {
    const current = this.mountFlights.get(root.id);
    // Discovery may overlap newer account metadata. Apply each update in arrival
    // order so a shared discovery flight cannot discard a role change.
    const run = Promise.all([current?.catch(() => undefined), add ?? this.registry.stopVersions()])
      .then(([, since]) => this.mountRootNow(root, { since, explicit: !!add }))
      .catch((error: unknown) => { if (add || !(error instanceof ActivationBlocked)) throw error; });
    const work = run.finally(() => {
      if (this.mountFlights.get(root.id) === work) this.mountFlights.delete(root.id);
    });
    this.mountFlights.set(root.id, work);
    return work;
  }

  private async mountRootNow(root: RootInfo, activation: Activation): Promise<void> {
    this.checkActive();
    if (root.parent === null || !this.records.has(root.parent.rootId) || this.lossPending(root.id)) return;
    const parentId = root.parent.rootId;
    if (!activation.explicit && await this.registry.stopped(root.id)) return;
    const previousRole = this.records.get(root.id)?.role;
    const parent = this.records.get(parentId);
    if (!parent) return;
    const parentStore = this.held.get(parent.rootId)?.store;
    const local = await parentStore?.nodes() ?? [];
    const unsyncable = await parentStore?.unsyncable() ?? [];
    const localById = new Map(local.map((node) => [node.id, node]));
    const mountNode = localById.get(root.parent.mountNodeId);
    const pending = (await this.registry.pendingAdoptions()).find((row) => row.rootId === root.id);
    let rel = mountNode?.path;
    if (rel === undefined) {
      const snapshot = await this.api.getTree(parent.rootId);
      const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
      const parts: string[] = [];
      let id: string | null = root.parent.mountNodeId;
      const seen = new Set<string>();
      while (id !== null) {
        if (seen.has(id)) return;
        seen.add(id);
        const node = nodes.get(id);
        if (node === undefined) return;
        parts.unshift(node.name); id = node.parent_id;
      }
      rel = parts.join('/');
    }
    const mountPath = rel;
    this.checkActive();
    const record = await this.queuePlacement(async () => {
      this.checkActive();
      const currentParent = this.records.get(parent.rootId);
      if (currentParent === undefined) throw new ActivationBlocked();
      const path = currentParent.path === '' ? mountPath : `${currentParent.path}/${mountPath}`;
      const previous = this.records.get(root.id);
      const boundaries = new Map([[root.parent!.mountNodeId,
        { ...mountNode, id: root.parent!.mountNodeId, path: mountPath }]]);
      const sourcePath = mountNode?.mountSourcePath ?? mountPath;
      const localItems = await this.registry.localItems(parent.rootId);
      const adoptionNeeded = local.some((node) => belowMount(node.path, node.id, localById, boundaries)) ||
        unsyncable.some((row) => mountNode?.mountRetainedNodeIds?.includes(row.nodeId)) ||
        !this.held.has(root.id) && (await this.registry.downloadMode(parent.rootId, root.parent!.mountNodeId) !== null ||
          localItems.some((path) => nameKey(path) === nameKey(sourcePath) || nameKey(path).startsWith(`${nameKey(sourcePath)}/`)));
      const mount = { parentRootId: parentId, mountNodeId: root.parent!.mountNodeId };
      // No move or hand-over on a stale discovery. Publication repeats this
      // check in the write transaction, including after an awaited rename.
      await this.registry.checkActivation({ ...(previous ?? this.createRootRecord(root, path)), path, mount },
        { ...activation, prospective: true });
      if (!adoptionNeeded && mountNode !== undefined &&
          (mountNode.mountSourcePath !== undefined || mountNode.mountRetainedNodeIds !== undefined)) {
        await this.held.get(parent.rootId)?.runtime.clearMountAdoption(mountNode);
      }
      this.mountPaths.set(root.id, mountPath);
      const record: RootRecord = { ...(previous ?? this.createRootRecord(root, path)),
        path, name: root.name, role: root.role, ownerName: root.ownerName, leadRootId: root.leadRootId,
        mount };
      if (adoptionNeeded || pending !== undefined) record.adoptionNeeded = true;
      else delete record.adoptionNeeded;
      delete record.pendingPlacement;
      // Never expose the new path as a standalone registration. A parent
      // Stop must either veto this commit or see the child in its subtree.
      const publish = () => this.updateRootRecord(record, undefined, activation);
      if (previous && previous.path !== path) {
        if (!await this.moveRootLocallyNow(root.id, path, publish)) throw new Error('Mount placement is occupied');
      } else await publish();
      return record;
    });
    if (record.adoptionNeeded && parentStore !== undefined && mountNode?.mount?.rootId === root.id) {
      this.adoptingRoots.add(root.id);
      const nested = await this.openStore(record.storeName);
      try {
        await adoptSubtree(pending ?? { rootId: root.id, fromRootId: parent.rootId,
          mountNodeId: root.parent.mountNodeId, kind: root.kind, step: 'copying' }, {
          registry: this.registry, parent: parentStore, nested, record,
          sourceBinding: () => this.bindingFor(parent, parentStore),
          checkpoint: async (step) => { this.checkActive(); await this.onAdoptionStep?.(step); },
          stopParent: async (ids) => {
            await this.downloadModes.settled(parent.rootId);
            const stopping = this.held.get(parent.rootId)?.runtime.handOver(ids);
            this.editorBindingToken = {};
            this.emitStatus();
            await stopping;
          },
          clearMount: async () => {
            const current = (await parentStore.nodes()).find((node) => node.id === mountNode.id);
            if (current !== undefined) await this.held.get(parent.rootId)?.runtime.clearMountAdoption(current);
          },
          activate: (active) => this.updateRootRecord(active, undefined, { since: activation.since }),
          start: async (active) => {
            await this.registry.checkActivation(active, { since: activation.since });
            const running = this.runtime(active.rootId);
            if (running !== null && !running.canHandleChanges()) await running.onResume();
            else await this.startRoot(active);
          },
        });
      } finally { nested.close(); }
      this.adoptingRoots.delete(root.id);
      this.editorBindingToken = {};
      this.emitStatus();
      void this.replayDeferredChanges().catch((error: unknown) => this.recordHostError(error));
    } else if (record.adoptionNeeded) {
      // Discovery queues a parent tree update which will itself call mountRoot.
      const discovery = this.runtime(parent.rootId)?.discoverMount(root.id);
      if (discovery) void this.trackMountDiscovery(root.id, discovery).catch(() => undefined);
    } else if (!this.held.has(root.id)) await this.startRoot(record);
    if (previousRole !== undefined && previousRole !== root.role) await this.runtime(root.id)?.checkAccess('feed');
  }

  private async onMounted(parentRootId: string, mountNodeId: string, rootId: string, kind: RootKind): Promise<void> {
    if (this.api.listRoots === undefined) throw new Error('Root listing is unavailable');
    const root = (await this.api.listRoots()).find((root) => root.id === rootId);
    if (root === undefined) return;
    await this.mountRoot({ ...root, kind, parent: { rootId: parentRootId, mountNodeId } });
  }

  private async refreshMountedPath(rootId: string): Promise<void> {
    const record = this.records.get(rootId);
    const path = this.mountedPath(rootId);
    if (record !== undefined && path !== null && record.path !== path) {
      await this.updatePlacement(rootId, path);
    }
  }

  /** Only the host may wait for producer queues. A refusal can originate inside any of them. */
  cleanupRoot(rootId: string, reason: CleanupReason): Promise<void> {
    return this.requestCleanup({ rootId, reason });
  }

  private requestCleanup(request: CleanupRequest): Promise<void> {
    this.cleanupRequests.add(request);
    return this.queueCleanup(() => this.processCleanupRequest(request));
  }

  private rememberLoss(rootId: string, reason: 'removed' | 'left'): CleanupRequest | undefined {
    if ([...this.cleanupRequests].some((r) => r.rootId === rootId && r.reason !== 'stop')) return;
    const request = { rootId, reason };
    this.cleanupRequests.add(request);
    return request;
  }

  private async processCleanupRequest(request: CleanupRequest): Promise<void> {
    if (!this.cleanupRequests.has(request)) return;
    const { rootId, reason } = request;
    const pending = (await this.registry.pendingCleanups()).find((row) =>
      !row.cleared.includes(rootId) && row.roots.some((r) => r.rootId === rootId));
    // A durable loss keeps its own authority and retry. Stop never drives a
    // destructive retry or waits for a listing. A regrant can still release it.
    if (pending && reason === 'stop' && pending.reason !== 'stop') {
      // Surviving mounts can still be live while relocation is pending.
      // Drain the entire subtree without driving the loss journal.
      return this.beginCleanup(request);
    }
    if (pending) await this.finishCleanup(pending);
    if (!pending || pending.reason === 'stop' && reason !== 'stop') await this.beginCleanup(request);
    this.cleanupRequests.delete(request);
  }

  resumeCleanups(): Promise<void> {
    return this.queueCleanup(async () => {
      let failure: unknown;
      for (const { rootId } of await this.registry.pendingStops()) {
        if (!this.stopQueued(rootId)) this.cleanupRequests.add({ rootId, reason: 'stop' });
      }
      const pending = await this.registry.pendingCleanups();
      for (const intent of pending) {
        try { await this.finishCleanup(intent); }
        catch (error) { this.checkActive(); failure ??= error; }
      }
      // A stopped root or a mount whose parent retired may never start a
      // runtime. Recover its confirmed loss independently of activation.
      for (const root of this.records.values()) {
        const { rootId, state } = root;
        if (state === 'setting-up' || pending.some((row) => !row.cleared.includes(rootId) &&
          row.roots.some((r) => r.rootId === rootId))) continue;
        if (state === 'leaving') this.rememberLoss(rootId, 'removed');
        else if (!this.held.has(rootId) && (root.mount || this.stopQueued(rootId))) {
          try {
            const loss = await this.withCleanupStore(null, root, async (_, binding) => binding?.accessLost);
            if (loss) this.rememberLoss(rootId, loss);
          } catch (error) { this.checkActive(); failure ??= error; }
        }
      }
      // A regrant releases the loss before a queued Stop retires the binding.
      const requests = [...this.cleanupRequests].sort((a, b) => Number(a.reason === 'stop') - Number(b.reason === 'stop'));
      for (const request of requests) {
        try { await this.processCleanupRequest(request); }
        catch (error) { this.checkActive(); failure ??= error; }
      }
      if (failure !== undefined) throw failure instanceof Error ? failure : new Error('Cleanup could not resume');
    });
  }

  private queueCleanup(task: () => Promise<void>): Promise<void> {
    const run = this.cleanupTail.catch(() => undefined).then(async () => {
      this.checkActive();
      let pending: CleanupIntent[];
      try { await task(); }
      catch (error) {
        // An interrupted loss can predate the journal (listing, freeze or
        // persistence failed). A still-running Leave keeps its live grant.
        for (const { rootId, reason } of this.cleanupRequests) {
          if (reason !== 'stop' && !this.runtime(rootId)?.canHandleChanges()) this.livePlacements.interrupt(rootId);
        }
        throw error;
      } finally {
        pending = await this.registry.pendingCleanups();
        this.unresolved = new Set(pending.flatMap((intent) =>
          intent.reason === 'stop' || intent.reason === 'owner-trash' ? [] : intent.roots
            .filter((root) => root.kind === 'folder' && !intent.cleared.includes(root.rootId))
            .map((root) => root.rootId)));
        this.emitStatus();
      }
      if (!pending.length && !this.cleanupRequests.size) {
        if (this.cleanupRetry !== null) this.clock.clearTimeout(this.cleanupRetry);
        this.cleanupRetry = null;
        this.cleanupRetryMs = INITIAL_DOC_RETRY_MS;
      } else this.retryCleanup();
    });
    this.cleanupTail = run;
    void run.catch((error: unknown) => {
      if (this.lifecycle.signal.aborted) return;
      this.recordHostError(error);
      this.retryCleanup();
    });
    return run;
  }

  private retryCleanup(): void {
    if (this.cleanupRetry !== null || this.lifecycle.signal.aborted) return;
    this.cleanupRetry = this.clock.setTimeout(() => {
      this.cleanupRetry = null;
      void this.resumeCleanups();
    }, this.cleanupRetryMs);
    this.cleanupRetryMs = Math.min(MAX_DOC_RETRY_MS, this.cleanupRetryMs * 2);
  }

  private async visibleRoots(): Promise<Map<string, RootInfo>> {
    this.checkActive();
    const roots = await listAccessRoots(this.api);
    this.checkActive();
    return new Map(roots.map((root) => [root.id, root]));
  }

  private async beginCleanup(request: CleanupRequest): Promise<void> {
    const { rootId, reason } = request;
    const records = await this.registry.roots();
    const registered = records.find((root) => root.rootId === rootId);
    const target = registered ?? this.held.get(rootId)?.record;
    if (!target || target.state === 'setting-up' && reason !== 'stop') return;
    if (reason === 'stop') return this.beginStop(target, records);
    const visible = await this.visibleRoots();
    const retained = visible.get(rootId);
    if (retained) {
      if (registered) await this.retainRoot(target, retained);
      return;
    }
    const missing = lossGroup(target, reason, registered ? records : [target], visible);
    // Registry publication precedes setup commit. Never synthesize a binding
    // for deletion or let an unbound member connect two groups of losses.
    const committed = new Map<string, Binding>();
    for (const record of missing.roots) {
      const binding = await this.withCleanupStore(null, record, async (_, saved) => saved);
      if (binding) committed.set(record.rootId, binding);
    }
    if (!committed.has(rootId)) return;
    const group = lossGroup(target, reason, missing.roots.filter((r) => committed.has(r.rootId)), visible);
    const { lead, roots } = group;
    this.checkActive();
    for (const record of records) if (!this.records.has(record.rootId)) this.records.set(record.rootId, record);
    for (const root of roots) {
      if (!samePlacement(root, this.records.get(root.rootId), root.pendingPlacement?.intentId)) {
        throw new Error('Cleanup placement changed');
      }
    }
    const pending = await this.registry.pendingCleanups();
    if (pending.some((row) => row.roots.some((root) => !row.cleared.includes(root.rootId) &&
      roots.some((r) => r.rootId === root.rootId)))) {
      throw new Error('Overlapping cleanup still pending');
    }
    // Remember every participant before closing any gate. If persistence
    // fails, each must independently recheck visibility even if the lead returns.
    const requests = [request];
    for (const root of roots) {
      const retry = this.rememberLoss(root.rootId, 'removed');
      if (retry) requests.push(retry);
      this.held.get(root.rootId)?.runtime.closeForCleanup(group.reason === 'owner-trash');
    }
    await this.refreshIndex();
    // A cold runtime only supplies the placed inventory. No network, editor or file producer starts.
    const participants = await Promise.all(roots.map(async (record) => {
      const binding = committed.get(record.rootId)!;
      const held = this.held.get(record.rootId) ?? (await this.prepareRootRecord(record, binding)).held;
      // Account removals can reach the authenticated listing without a
      // monitor kick. Preserve the same hand-off before freeze can fail.
      if (record.kind === 'folder' && record.path && group.reason !== 'owner-trash' && !binding.accessLost) {
        await this.withCleanupStore(null, record, async (store, current) => {
          if (!current || current.boundAt !== binding.boundAt) throw new Error('Root binding changed during cleanup');
          if (!current.accessLost) await store.setBinding({ ...current,
            accessLost: group.reason === 'left' && record.rootId === lead.rootId ? 'left' : 'removed' });
        });
      }
      if (record.kind === 'file') {
        const [node] = await held.store.nodes();
        if (node) this.fileNodes.set(record.rootId, { id: node.id, path: node.path });
      }
      const snapshot = await held.runtime.freezeForCleanup();
      const tracked = record.kind === 'folder' && snapshot.entries.length &&
        (group.reason === 'removed' || group.reason === 'left')
        ? new Set(ownedTreeNodes(await held.store.nodes()).filter((node) => node.kind !== 'folder').map((node) => node.path))
        : undefined;
      return { record, binding, snapshot, tracked };
    }));
    this.checkActive();
    const files = new Set<string>();
    const trackedFiles = new Set<string>();
    const boundAt: Record<string, number> = {};
    for (const { record, binding, snapshot, tracked } of participants) {
      boundAt[record.rootId] = binding.boundAt;
      for (const entry of snapshot.entries) {
        if (entry.kind === 'folder' || entry.state === 'refused') continue;
        const path = record.kind === 'file' ? record.path : record.path ? `${record.path}/${entry.path}` : entry.path;
        const key = pathKey(path);
        files.add(key);
        if (!tracked || tracked.has(entry.path)) trackedFiles.add(key);
      }
    }
    const leadBinding = participants.find(({ record }) => record.rootId === lead.rootId)!.binding;
    // A companion may be the first loss reported. Only the missing lead's
    // durable decision changes the wording, never the order of the callbacks.
    if (group.reason === 'removed' && (await this.registry.leavePending(lead.rootId) ||
      leadBinding.accessLost === 'left' ||
      [...this.cleanupRequests].some((r) => r.rootId === lead.rootId && r.reason === 'left'))) {
      group.reason = 'left';
    }
    const intent: CleanupIntent = {
      id: newId(), leadRootId: lead.rootId, roots, boundAt, reason: group.reason, count: files.size,
      ...(trackedFiles.size !== files.size && { trackedCount: trackedFiles.size }),
      moves: [], cleared: [], noticeClaimed: !!leadBinding.accessLossNotified,
      ...(!registered && { restricted: true }),
    };
    this.checkActive();
    await this.registry.putCleanup(intent);
    for (const root of roots) {
      if (root.kind === 'folder' && group.reason !== 'owner-trash') this.unresolved.add(root.rootId);
    }
    for (const participant of requests) this.cleanupRequests.delete(participant);
    await this.finishCleanup(intent, true);
  }

  private lossPending(rootId: string): boolean {
    return this.unresolved.has(rootId) || [...this.cleanupRequests].some((r) =>
      r.rootId === rootId && (r.reason === 'removed' || r.reason === 'left'));
  }

  private regrantCurrent(rootId: string): boolean {
    return this.reactivating?.rootId !== rootId || this.livePlacements.continuous(this.reactivating);
  }

  private continuousGrant(record: RootRecord, uninterrupted: boolean): boolean {
    return uninterrupted && this.livePlacements.continuous(record);
  }

  /** An invitation or account event can beat the retry timer. Let the loss
   * handler choose the installation before publishing or renaming anything. */
  async resumeRegrant(rootId: string): Promise<RootRecord | null> {
    if (!this.lossPending(rootId)) return null;
    await this.resumeCleanups();
    if (this.lossPending(rootId)) throw new Error('Root cleanup is still pending');
    return this.rootRecord(rootId);
  }

  private async retainRoot(record: RootRecord, root: RootInfo, intent?: CleanupIntent, uninterrupted = true): Promise<void> {
    this.checkActive();
    const activation = { regrant: intent?.id, since: await this.registry.stopVersions() };
    const held = this.held.get(record.rootId);
    // A live Leave can retain another grant after the user deleted the
    // top. Only the running runtime can restore that now vacant address.
    const restoring = held && !held.runtime.cleanupFrozen && record.state === 'leaving' &&
      !await this.adapter.pathExists(record.path);
    const needsDownload = () => !this.stopQueued(root.id) && record.role !== 'owner' &&
      !restoring && !this.continuousGrant(record, uninterrupted);
    if (held && (held.runtime.cleanupFrozen || needsDownload())) {
      await held.runtime.freezeForCleanup();
      await this.removeHeldRoot(held, false);
    }
    if (!this.records.has(record.rootId)) this.records.set(record.rootId, record);
    const retained = await this.queuePlacement(async () => {
      this.checkActive();
      const current = (await this.registry.roots()).find((r) => r.rootId === root.id);
      if (!samePlacement(record, current, record.pendingPlacement?.intentId) || current?.state !== record.state) {
        throw new Error('Retained placement changed');
      }
      return this.withCleanupStore(null, record, async (store, binding) => {
        const pinned = intent?.boundAt?.[root.id];
        if (binding && pinned !== undefined && binding.boundAt !== pinned) throw new Error('Root binding changed during cleanup');
        // A replacement can arrive during the producer drain or registry read.
        const retained = { ...record, role: root.role, name: root.name, ownerName: root.ownerName, leadRootId: root.leadRootId };
        delete retained.lossFolderCtimes;
        if (record.state === 'leaving') retained.state = 'active';
        if (record.path && !await this.adapter.pathExists(record.path)) retained.restorePending = true;
        if (restoring && !retained.restorePending) throw new Error('Retained placement changed');
        let activate = true;
        try {
          if (needsDownload()) return await this.installRegrant(record, root, store, activation);
          await this.updateRootRecord(retained, undefined, activation);
        } catch (error) {
          // A confirmed grant still releases the old loss for a queued
          // retirement or survivor relocation. Neither can start it here.
          if (!(error instanceof ActivationBlocked) || !this.stopQueued(root.id) &&
              !intent?.roots.some((r) => r.rootId === record.mount?.parentRootId && !intent.cleared.includes(r.rootId))) throw error;
          activate = false;
        }
        if (binding?.accessLost) {
          delete binding.accessLost;
          delete binding.lossFolderCtimes;
          delete binding.accessLossNotified;
          await store.setBinding(binding);
        }
        return activate ? retained : null;
      });
    });
    if (intent) {
      intent.cleared.push(root.id);
      (intent.retained ??= []).push(root.id);
      if (!retained) await this.registry.putCleanup(intent);
    }
    if (!retained || this.recovering || this.stopQueued(root.id) || retained.state !== 'active' || retained.adoptionNeeded) return;
    const reuse = record.kind === 'folder' && record.role !== 'owner' && !restoring && retained.path === record.path;
    if (reuse) this.reactivating = retained;
    try {
      if (this.regrantCurrent(root.id)) {
        const runtime = this.runtime(root.id);
        if (runtime && (record.role !== root.role || record.state === 'leaving' &&
          (runtime.accessMonitor?.ready === false || runtime.roleGate?.role() !== root.role))) {
          if (await runtime.checkAccess('kick') === 'lost') return;
          await runtime.accessSettled;
        }
        if (record.state === 'leaving' && retained.restorePending && runtime?.canHandleChanges()) {
          await this.restoreRoot(root.id);
        } else await this.startRoot(retained);
      }
    } catch (error) {
      if (this.regrantCurrent(root.id)) throw error;
    } finally { this.reactivating = undefined; }
    // A swap during journal release or activation invalidates the decision
    // to reuse. The next pass can only install at a different address.
    if (reuse && needsDownload()) {
      await this.retainRoot(retained, root);
    }
  }

  /** A cold regrant is a download. Never rename the old occupant, rebase its
   * descendants, or replay the old tree and upload queue at the new address. */
  private async installRegrant(record: RootRecord, root: RootInfo, store: LocalStore, activation: Activation): Promise<RootRecord> {
    if (this.held.has(root.id)) throw new Error('Retained placement changed');
    const proof = await this.placementProtection();
    const reserved = [...proof.paths, ...proof.moves, ...await this.registry.localPaths(),
      ...proof.records.flatMap((r) => [r.path, r.physicalPath ?? r.path])].filter(Boolean);
    const group = 'Shared with me';
    const name = `${root.ownerName} · ${root.name}`;
    if (validateName(name) !== null) throw new Error('Unsafe regrant destination');
    const preferred = reserved.some((path) => containsPath(path, group)) || await this.adapter.placementKind(group) === 'file'
      ? name : `${group}/${name}`;
    const path = await selectPlacement({
      placementAvailable: async (path) => !overlaps(reserved, path) && await this.placementAvailable(path),
    }, preferred, preferred, undefined, () => this.checkActive());
    const next = { ...this.createRootRecord(root, path), storeName: record.storeName };
    await this.registry.checkActivation(next, { ...activation, prospective: true });
    if (record.path) await this.registry.reserveLocalPath(record.path);
    if (record.physicalPath && record.physicalPath !== record.path) await this.registry.reserveLocalPath(record.physicalPath);
    await this.ensurePlacementParents(path, false);
    if (root.kind === 'folder' && !await this.adapter.createFolderExclusive(path)) throw new Error('Root placement is occupied');
    // Change the address before clearing the loss marker. A crash at either
    // write cannot reopen the old path with a fresh binding.
    this.checkActive();
    await this.registry.putRoot(next, record, activation);
    this.records.set(root.id, next);
    await store.clear();
    this.fileNodes.delete(root.id);
    this.mountPaths.delete(root.id);
    await this.refreshIndex();
    return next;
  }

  private stopQueued(rootId: string): boolean {
    return [...this.cleanupRequests].some((r) => r.rootId === rootId && r.reason === 'stop');
  }

  /** Read and validate the store even when there is no runtime (including a cold mount). */
  private async withCleanupStore<T>(intent: CleanupIntent | null, root: RootRecord,
    task: (store: LocalStore, binding: Binding | null) => Promise<T>) {
    const opened = this.held.get(root.rootId) ?? await this.storeFor(root);
    try {
      const binding = await opened.store.getBinding();
      // Stop can retire a cold registration. A destructive cleanup needs a
      // committed binding until it has checkpointed the sweep.
      const retiring = intent?.reason === 'stop' || intent?.swept?.includes(root.rootId);
      if (intent && intent.reason !== 'stop' && (root.state === 'setting-up' ||
          !binding && (!retiring || await opened.store.getPendingBinding()))) {
        throw new Error('Cleanup requires a committed binding');
      }
      if (binding) {
        this.validateBinding(binding);
        const boundAt = intent?.boundAt?.[root.rootId];
        const pinned = boundAt !== undefined || intent?.reason === 'stop' && intent.boundAt !== undefined;
        if (binding.vaultId !== root.rootId || pinned && binding.boundAt !== boundAt) {
          throw new Error('Root binding changed during cleanup');
        }
      }
      this.checkActive();
      return await task(opened.store, binding);
    } finally { if ('owned' in opened && opened.owned) opened.store.close(); }
  }

  private async finishCleanup(intent: CleanupIntent, uninterrupted = false): Promise<void> {
    if (intent.reason === 'stop') return this.finishStop(intent);
    const visible = await this.visibleRoots();
    const records = await this.registry.roots();
    const lead = intent.roots.find((root) => root.rootId === intent.leadRootId);
    if (!lead) throw new Error('Invalid cleanup lead');
    for (const record of records) if (!this.records.has(record.rootId)) this.records.set(record.rootId, record);
    const tracked = new Map<string, LocalNode[]>();
    for (const root of intent.roots) {
      const id = root.rootId;
      if (intent.cleared.includes(id)) continue;
      if (records.some((r) => r.rootId !== id && r.storeName === root.storeName)) {
        throw new Error('Cleanup store belongs to another root');
      }
      let current = records.find((r) => r.rootId === id);
      if (current?.state === 'setting-up') throw new Error('Cleanup placement is being set up');
      const retained = visible.get(id);
      if (intent.restricted && !current && !retained) {
        await this.restrictedCleanup(intent, root);
        continue;
      }
      if (current && !retained && !intent.restricted && root.pendingPlacement && intent.boundAt?.[id] !== undefined) {
        current = await this.queuePlacement(async () => {
          await this.withCleanupStore(intent, root, async () => undefined);
          if (!sameCleanupDestination(root, this.records.get(id), intent.reason)) {
            throw new Error('Cleanup placement changed');
          }
          const settled = await this.registry.retireCleanupPublication(intent.id, root);
          this.records.set(id, settled);
          const held = this.held.get(id);
          if (held) held.record = settled;
          delete root.pendingPlacement;
          await this.refreshIndex();
          return settled;
        });
      }
      if (!current || retained || intent.restricted || !samePlacement(root, current, root.pendingPlacement?.intentId)) {
        // A crash after registry deletion must never re-open the old path or store.
        // A replacement or regrant wins, even with the same path.
        if (!retained && !intent.swept?.includes(id)) {
          this.recordHostError(new Error(`Unverified cleanup placement: ${id}`));
          await this.registry.reserveLocalPath(root.path);
        }
        if (retained || current) {
          if (id === lead.rootId) await this.registry.claimCleanupNotice(intent.id);
          if (current && retained) {
            await this.retainRoot(current, retained, intent, uninterrupted);
            continue;
          }
        } else if (samePlacement(root, this.records.get(id))) {
          this.records.delete(id);
          await this.refreshIndex();
        }
        intent.cleared.push(id);
        await this.registry.putCleanup(intent);
        continue;
      }
      const held = this.held.get(id);
      if (held && !held.runtime.cleanupFrozen) throw new Error('Cleanup root is running');
      if (intent.swept?.includes(id)) await this.retireCleanupRoot(intent, root);
      else tracked.set(id, await this.withCleanupStore(intent, root, (store) => store.nodes()));
    }
    let trackedOnly = 0;
    if (tracked.size) {
      const { results } = await this.relocateAndSweep(intent, visible, tracked, uninterrupted);
      const swept: RootRecord[] = [];
      for (const [id, result] of results) {
        const root = intent.roots.find((record) => record.rootId === id)!;
        // A migrated vault-top binding has only tracked authority. It can finish
        // without claiming absence. A blocked placement or move must stay pending.
        if (result.gone || result.keptLocal || !root.path && !root.pendingPlacement && !result.protectedPaths.includes('')) swept.push(root);
        else if (result.trackedOnly) trackedOnly++;
      }
      if (swept.length) {
        // Persist a veto, never a reusable proof of absence. A replacement
        // appearing between store clear and registry deletion stays protected.
        intent.swept = [...(intent.swept ?? []), ...swept.map((r) => r.rootId)];
        await this.registry.putCleanup(intent);
        for (const root of swept) await this.retireCleanupRoot(intent, root);
      }
    }
    if (intent.cleared.length + trackedOnly !== intent.roots.length) return;
    this.checkActive();
    if (!intent.noticeClaimed && (intent.reason === 'removed' || intent.reason === 'left')) {
      const announce = await this.registry.claimCleanupNotice(intent.id) && !visible.has(lead.rootId);
      this.checkActive();
      if (announce) {
        const message = accessLossMessage(intent.reason, lead.name, lead.ownerName);
        const count = trackedOnly || intent.restricted || !lead.path ? intent.trackedCount ?? intent.count : intent.count;
        new Notice(message + discardSuffix(count));
      }
    }
    if (trackedOnly) return;
    await this.registry.completeCleanup(intent.id);
    this.checkActive();
    if (!visible.has(lead.rootId)) this.onAccessLost();
    this.emitStatus();
  }

  private restrictedCleanup(intent: CleanupIntent, root: RootRecord): Promise<void> {
    return this.queuePlacement(async () => {
      const id = root.rootId;
      const check = async () => {
        if ((await this.registry.roots()).some((r) => r.rootId === id || r.storeName === root.storeName)) {
          throw new Error('Cleanup binding replaced');
        }
        this.checkActive();
      };
      await check();
      await this.registry.reserveLocalPath(root.path);
      if (!intent.swept?.includes(id)) {
        const tracked = await this.withCleanupStore(intent, root, (store) => store.nodes());
        const result = await this.sweepLostPlacementNow(intent.id, id, tracked, []);
        if (result.protectedPaths.includes(root.path)) return;
        intent.swept = [id];
        await this.registry.putCleanup(intent);
      }
      if ((await this.visibleRoots()).has(id)) return;
      await check();
      await this.clearCleanupRoot(intent, root, false);
      intent.cleared.push(id);
      await this.registry.putCleanup(intent);
    });
  }

  private retireCleanupRoot(intent: CleanupIntent, root: RootRecord): Promise<void> {
    return this.queuePlacement(async () => {
      const id = root.rootId;
      if ((await this.visibleRoots()).has(id)) throw new Error('Root access changed during cleanup');
      const current = (await this.registry.roots()).find((r) => r.rootId === id);
      if (current?.state === 'setting-up' || !samePlacement(root, current) || !samePlacement(root, this.records.get(id))) {
        throw new Error('Cleanup placement changed');
      }
      const present = root.path && await exactKind(this.adapter, root.path);
      if (present) {
        // Only an owner sweep that left local occupants deliberately skips
        // sealing the top. A sealed top that returned still blocks retirement.
        const saved = (await this.registry.pendingCleanups()).find((row) => row.id === intent.id);
        if (saved?.reason !== 'owner-trash' || saved.sealed?.includes(id)) {
          throw new Error('Placement returned during cleanup');
        }
      }
      await this.clearCleanupRoot(intent, root, !!root.path && !present);
      intent.cleared.push(id);
      await this.registry.putCleanup(intent);
    });
  }

  private async clearCleanupRoot(intent: CleanupIntent, root: RootRecord, placementGone: boolean): Promise<void> {
    const id = root.rootId;
    const belongs = (change: LocalChange) => this.index.resolve(change.path)?.rootId === id &&
      (change.type !== 'rename' || this.index.resolve(change.oldPath)?.rootId === id);
    this.replayGeneration++;
    for (const change of this.arrivals.keys()) if (belongs(change)) this.arrivals.delete(change);
    for (const pending of await this.registry.deferredVaultChanges()) {
      if (belongs(pending.change)) await this.registry.completeVaultChange(pending.id);
    }
    await this.downloadModes.settled(id);
    this.checkActive();
    const held = this.held.get(id);
    if (held) await this.removeHeldRoot(held, false);
    await this.withCleanupStore(intent, root, async (store) => {
      if (intent.reason === 'stop') await reserveStoppedFiles(store, this.registry, root);
      await store.clear();
    });
    this.checkActive();
    await this.registry.completeAdoption(id);
    this.checkActive();
    this.adoptingRoots.delete(id);
    this.mountPaths.delete(id);
    this.fileNodes.delete(id);
    await this.deleteRootStorage(root, { placementGone });
  }

  async relocateSurvivors(intent: CleanupIntent, visible: ReadonlyMap<string, RootInfo>): Promise<string[]> {
    return (await this.relocateAndSweep(intent, visible, new Map())).protectedPaths;
  }

  /** The placement queue cannot serialize an incoming vault callback or
   * a different account. Recheck both at the synchronous mutation boundary. */
  private async placementProtection(loss?: { id: string; visible: ReadonlyMap<string, RootInfo> },
    echoes?: ReadonlySet<LocalChange>) {
    const revision = this.registry.placementRevision;
    const [live, deferred, records, journals] = await Promise.all([
      this.livePlacements.refresh(), this.registry.deferredVaultChanges(),
      this.registry.roots(), this.registry.pendingCleanups(),
    ]);
    const intent = journals.find((row) => row.id === loss?.id);
    // A lost sibling may already be gone. Check the target's own identity
    // separately so an absent sibling cannot block the rest of the group.
    const lost = (root: RootRecord) => !!intent && root.state !== 'setting-up' && !loss?.visible.has(root.rootId) &&
      !intent.retained?.includes(root.rootId) && !intent.cleared.includes(root.rootId) &&
      intent.roots.some((r) => samePlacement(r, root, root.pendingPlacement?.intentId));
    const bindings = [...live.bindings.values()];
    const unlocated = () => bindings.some(({ own, root, identity }) =>
      (!own || !lost(root)) && identity?.currentPath() == null);
    const moves = journals.flatMap((row) => row.moves.flatMap(({ from, to }) => [from, to]));
    const all = [...records, ...this.records.values()];
    const placements = all.flatMap((r) =>
      r.pendingPlacement ? [r.path, r.pendingPlacement.path] : [r.path]);
    const pending = all.flatMap((r) => r.pendingPlacement && r.pendingPlacement.path !== r.path
      ? [r.path, r.pendingPlacement.path] : []);
    const changes = deferred.map(({ change }) => change);
    const paths = () => {
      const boundaries = [...live.foreignReservations, ...pending];
      for (const { own, root, identity } of bindings) {
        const path = identity?.currentPath();
        // Aligned own roots already participate in the bottom-up placement
        // walk. A different actual location only grants protection.
        if (!own) boundaries.push(path ?? identity?.lastPath ?? root.physicalPath ?? root.path);
        if (own && path != null && path !== root.path) boundaries.push(root.path, path);
      }
      const arrived = [...this.arrivals.keys()].filter((change) => !echoes?.has(change));
      return [...boundaries, ...placementRenames([...placements, ...moves], [...changes, ...arrived])];
    };
    const current = (path: string) => revision === this.registry.placementRevision && !overlaps(paths(), path);
    return { paths: paths(), current, unlocated, records, journals, moves, changes };
  }

  /** The runtime index can lag provisional registrations, cleanup journals
   * and foreign placements. Use the same physical boundaries for a single
   * remote delete or viewer discard as for a whole-placement sweep. */
  private async removalProof(rootId: string, path: string) {
    const { allows, own } = await this.placementGuard(rootId);
    return () => !this.lifecycle.signal.aborted && own?.state !== 'setting-up' && allows(path);
  }

  private async placementGuard(rootId: string) {
    const proof = await this.placementProtection();
    const own = proof.records.find((r) => r.rootId === rootId);
    const boundaries = [...proof.moves];
    for (const root of proof.records) {
      if (root.rootId !== rootId && (root.state === 'setting-up' || !own || containsPath(own.path, root.path))) {
        boundaries.push(root.path);
      }
    }
    const allows = (path: string) => !!own && this.regrantCurrent(rootId) &&
      samePlacement(own, this.records.get(rootId), own.pendingPlacement?.intentId) &&
      proof.current(path) && !overlaps(boundaries, path);
    return { allows, own, changes: proof.changes };
  }

  /** Process the original placement tree bottom-up under one lock. A move can
   * vacate a source for its parent, but can never supply a new sweep target. */
  async relocateAndSweep(intent: CleanupIntent, visible: ReadonlyMap<string, RootInfo>,
    tracked: ReadonlyMap<string, readonly LocalNode[]>, uninterrupted = false) {
    const protectedPaths = new Set<string>();
    const moved: RootRecord[] = [];
    const results = await this.queuePlacement(async () => {
      this.checkActive();
      const { paths, records, journals, moves } = await this.placementProtection();
      const saved = journals.find((row) => row.id === intent.id);
      const remaining = saved?.roots.filter((root) => !saved.cleared.includes(root.rootId) && !saved.swept?.includes(root.rootId));
      if (!saved || saved.reason === 'stop' || saved.restricted || !remaining || [...tracked.keys()].some((id) => !remaining.some((r) => r.rootId === id))) {
        throw new Error('Cleanup is no longer pending');
      }
      const reservations = [...paths, ...moves];
      const vacated: string[] = [];
      // The callbacks of this walk's own verified survivor renames.
      const echoes = new Set<LocalChange>();
      const registered = new Map(records.map((root) => [root.rootId, root]));
      const lost = new Set(remaining.map((root) => root.rootId));
      const protect = (...paths: string[]) => { for (const path of paths) protectedPaths.add(path); };
      protect(...paths);
      const protectedAt = (path: string) => [...protectedPaths].some((p) => containsPath(p, path));
      for (const root of records) if (root.state === 'setting-up') protect(root.path);
      const regranted = (root: RootRecord) => visible.has(root.rootId);
      for (const move of saved.moves) protect(move.from, move.to);
      const relevant = (path: string) => remaining.some((r) => containsPath(r.path, path));
      for (const root of this.records.values()) {
        const current = registered.get(root.rootId);
        if (!relevant(root.path) && !(current && relevant(current.path))) continue;
        if (!samePlacement(root, current, root.pendingPlacement?.intentId)) {
          protect(root.path, current?.path ?? root.path);
        }
      }
      for (const root of records) if (!this.records.has(root.rootId)) this.records.set(root.rootId, root);
      const owners = new Map<string, RootRecord>();
      for (const root of [...this.records.values(), ...remaining]) {
        if (!relevant(root.path)) continue;
        const key = pathKey(root.path), other = owners.get(key);
        if (other && other.rootId !== root.rootId) protect(other.path, root.path);
        owners.set(key, root);
      }
      for (const root of remaining) {
        const current = this.records.get(root.rootId);
        if (regranted(root) || current && !samePlacement(root, current)) {
          protect(root.path, current?.path ?? root.path);
        }
      }

      const sweeps = new Map<string, Awaited<ReturnType<typeof sweepPlacement>>>();
      const depth = (root: RootRecord) => root.path.split('/').length;
      for (const parent of remaining.sort((a, b) => depth(b) - depth(a))) {
        // Only direct survivors move here. A deeper survivor either moved while
        // processing its own lost parent or stays inside a surviving ancestor.
        const children = saved.sealed?.includes(parent.rootId) ? [] : containedRoots(parent, records);
        for (const child of children) {
          if (lost.has(child.rootId) ||
            children.some((other) => other !== child && containsPath(other.path, child.path))) continue;
          const survivor = visible.get(child.rootId);
          if (saved.moves.some((move) => move.rootId === child.rootId) ||
            containedRoots(child, remaining).some((root) => !regranted(root) && !vacated.includes(root.path))) {
            protect(child.path);
            continue;
          }
          try {
            if (!parent.path || !samePlacement(parent, this.records.get(parent.rootId)) ||
              !survivor || protectedAt(child.path) || overlaps(reservations, child.path) ||
              containedRoots(child, records).some((r) => r.state === 'setting-up') ||
              child.pendingPlacement) throw new Error('Unverified survivor placement');
            const echo = await this.moveSurvivor(child, survivor, { intent: saved, parentPath: parent.path, vacated, reservations });
            vacated.push(child.path);
            if (echo) echoes.add(echo);
            if (child.state === 'active') moved.push(child);
          } catch (error) {
            const pending = saved.moves.find((m) => m.rootId === child.rootId);
            protect(child.path);
            if (pending) protect(pending.from, pending.to);
            this.recordHostError(error);
          }
        }
        const nodes = tracked.get(parent.rootId);
        if (nodes) {
          const result = await this.sweepLostPlacementNow(saved.id, parent.rootId, nodes, protectedPaths, vacated, uninterrupted, echoes);
          sweeps.set(parent.rootId, result);
          if (result.gone) vacated.push(parent.path);
        }
      }
      for (const root of remaining) {
        if (regranted(root)) protect(this.records.get(root.rootId)?.path ?? root.path);
      }
      intent.moves = saved.moves;
      return sweeps;
    });
    for (const child of this.recovering ? [] : moved) {
      try { await this.startSurvivor(child); }
      catch (error) { this.recordHostError(error); }
    }
    return { protectedPaths: [...protectedPaths], results };
  }

  private moveSurvivor(child: RootRecord, surviving: RootInfo, cleanup: CleanupRebase) {
    const { rootId, path: from } = child;
    const { intent } = cleanup;
    return this.withPlacementChange(from, async () => {
      const name = `${surviving.ownerName} · ${surviving.name}`;
      const preferred = `Shared with me/${name}`;
      const reserved = [...this.records.values()].filter((r) => r.rootId !== rootId && r.path).map((r) => r.path);
      reserved.push(...cleanup.reservations);
      for (const move of intent.moves) reserved.push(move.to);
      for (const root of intent.roots) reserved.push(root.path);
      if (child.kind !== surviving.kind || validateName(name) !== null ||
        reserved.some((path) => containsPath(path, 'Shared with me'))) {
        throw new Error('Unsafe survivor destination');
      }
      const to = await selectPlacement({
        placementAvailable: (path) => overlaps(reserved, path) ? Promise.resolve(false) : this.placementAvailable(path, rootId),
      }, preferred, preferred, rootId);
      const move = { rootId, from, to };
      intent.moves.push(move);
      await this.registry.putCleanup(intent, rootId);
      const source = await exactKind(this.adapter, from);
      if (source && source !== child.kind || await exactKind(this.adapter, to) ||
        !source && nestedLoss(intent, cleanup.parentPath) &&
          await exactKind(this.adapter, cleanup.parentPath) !== 'folder') {
        throw new Error('Ambiguous survivor move');
      }
      if (!samePlacement(child, (await this.registry.roots()).find((r) => r.rootId === rootId))) {
        throw new Error('Survivor placement changed');
      }
      const pending = (await this.registry.pendingAdoptions()).find((row) => row.rootId === rootId);
      if (child.adoptionNeeded || pending) {
        const adoption = pending ?? { rootId, fromRootId: child.mount!.parentRootId,
          mountNodeId: child.mount!.mountNodeId, kind: child.kind, step: 'copying' as const };
        const parent = this.records.get(adoption.fromRootId);
        if (!parent || parent.storeName === child.storeName || adoption.kind !== child.kind) {
          throw new Error('Invalid adoption source');
        }
        const store = await this.openStore(parent.storeName);
        try {
          const nested = await this.openStore(child.storeName);
          try {
            await transferAdoption(adoption, { registry: this.registry, parent: store, nested, record: child,
              sourceBinding: () => this.bindingFor(parent, store),
              stopParent: async (ids) => {
                await this.downloadModes.settled(parent.rootId);
                await this.held.get(parent.rootId)?.runtime.handOver(ids);
              } });
          } finally { nested.close(); }
        } finally { store.close(); }
      }
      if (await exactKind(this.adapter, from) !== source || await exactKind(this.adapter, to)) {
        throw new Error('Survivor placement changed');
      }
      const proof = await this.placementProtection();
      const competing = proof.journals.flatMap((row) => row.moves.flatMap((entry) => {
        if (row.id !== intent.id) return [entry.from, entry.to];
        if (entry.rootId === rootId && entry.from === from && entry.to === to) return [];
        // A nested survivor may already have moved in this same locked walk.
        return cleanup.vacated.includes(entry.from) ? [entry.to] : [entry.from, entry.to];
      }));
      const verified = () => proof.current(from) && proof.current(to) &&
        !overlaps(competing, from) && !overlaps(competing, to) &&
        samePlacement(child, proof.records.find((root) => root.rootId === rootId)) &&
        !proof.records.some((root) => overlaps([root.path], to) || root.state === 'setting-up' && overlaps([root.path], from));
      if (!verified()) throw new Error('Cleanup boundary changed');
      this.checkActive();
      let echo: LocalChange | undefined;
      if (source) {
        echo = await this.renamePlacement(from, to, verified);
        if (await exactKind(this.adapter, from) || await exactKind(this.adapter, to) !== child.kind) {
          throw new Error('Unverified survivor rename');
        }
      }
      const updated = { ...child, path: to, name: surviving.name, role: surviving.role,
        ownerName: surviving.ownerName, leadRootId: surviving.leadRootId };
      delete updated.mount;
      delete updated.adoptionNeeded;
      delete updated.pendingPlacement;
      if (!source) updated.restorePending = true;
      this.checkActive();
      await this.rebaseBoundariesNow(from, to, updated, cleanup);
      this.adoptingRoots.delete(rootId);
      this.editorBindingToken = {};
      if (child.adoptionNeeded || pending) await this.registry.completeAdoption(rootId);
      return echo?.kind === child.kind ? echo : undefined;
    });
  }

  private async startSurvivor(child: RootRecord): Promise<void> {
    if (this.stopQueued(child.rootId)) return;
    const updated = this.records.get(child.rootId)!;
    await this.startRoot(updated);
    void this.replayDeferredChanges().catch((error: unknown) => this.recordHostError(error));
    if (child.role !== updated.role) await this.runtime(child.rootId)?.checkAccess('feed');
  }

  /** A separate sweep has no authority to follow a journaled move. */
  sweepLostPlacement(intent: CleanupIntent, lost: RootRecord, tracked: readonly LocalNode[], paths: readonly string[]) {
    return this.queuePlacement(() => this.sweepLostPlacementNow(intent.id, lost.rootId, tracked, paths));
  }

  private async sweepLostPlacementNow(id: string, rootId: string, tracked: readonly LocalNode[],
    paths: Iterable<string>, vacated: readonly string[] = [], uninterrupted = false, echoes?: ReadonlySet<LocalChange>) {
    const saved = (await this.registry.pendingCleanups()).find((row) => row.id === id);
    const record = saved?.roots.find((root) => root.rootId === rootId);
    if (!saved || saved.reason === 'stop' || !record || saved.cleared.includes(rootId) || saved.swept?.includes(rootId)) {
      throw new Error('Cleanup is no longer pending');
    }
    const visible = await this.visibleRoots();
    const revoked = saved.reason === 'removed' || saved.reason === 'left';
    let ownerNotes: Map<string, LocalNode> | undefined;
    let fileStates: Map<string, FileState> | undefined;
    let pendingNoteUploads: Set<string> | undefined;
    const placeholders = new Set<string>();
    const files = tracked.some((node) => node.kind === 'file');
    const notes = record.kind === 'folder' && tracked.some((node) => node.kind === 'note');
    if (!revoked) {
      if (saved.reason === 'owner-trash') ownerNotes = new Map();
      await this.withCleanupStore(saved, record, async (store) => {
        if (files) {
          fileStates = new Map((await store.fileStates()).map((row) => [row.nodeId, row]));
        }
        if (!ownerNotes && notes) {
          pendingNoteUploads = new Set((await store.noteUploads()).map((row) => row.nodeId));
        }
        for (const node of tracked) {
          const path = record.kind === 'file' ? record.path : record.path ? `${record.path}/${node.path}` : node.path;
          const receipt = fileStates?.get(node.id);
          if (node.kind === 'file' && receipt && ownedPlaceholderPath(receipt) === node.path) placeholders.add(path);
          if (ownerNotes && node.kind === 'note' && (this.runtime(rootId)?.ownerEdit(node.id) || await ownerCacheAhead(store, node))) {
            ownerNotes.set(path, node);
          }
        }
      });
    } else if (saved.boundAt) await this.withCleanupStore(saved, record, async () => undefined);
    const protectedPaths: string[] = [];
    const blocked = new Set(paths);
    const nested = nestedLoss(saved, record.path);
    let sealed = saved.sealed?.includes(rootId) === true;
    const sealTop = async () => {
      if (sealed) return;
      this.checkActive();
      const cancel = await this.registry.putCleanup({ ...saved, sealed: [...saved.sealed ?? [], rootId] }, undefined, rootId);
      sealed = true;
      if (cancel) return async () => {
        await cancel();
        sealed = false;
      };
    };
    // Skip cleared children if they return, without relaxing live root or move protections.
    const skipped = [...vacated];
    for (const child of containedRoots(record, saved.roots)) {
      if (saved.cleared.includes(child.rootId) || saved.swept?.includes(child.rootId)) skipped.push(child.path);
    }
    let stillCurrent: (path: string) => boolean = () => false;
    // A journal can resume a tracked removal, never the original walk.
    const located = () => this.continuousGrant(record, uninterrupted);
    let unlocated: () => boolean = () => true;
    const current = async (pruning = false) => {
      this.checkActive();
      const [proof, adoptions] = await Promise.all([this.placementProtection({ id, visible }, echoes), this.registry.pendingAdoptions()]);
      const { journals, records: roots } = proof;
      stillCurrent = proof.current;
      unlocated = proof.unlocated;
      for (const path of proof.paths) blocked.add(path);
      const active = journals.find((row) => row.id === id);
      if (!active || active.cleared.includes(rootId) || active.swept?.includes(rootId) ||
        !!active.sealed?.includes(rootId) !== sealed ||
        active.restricted && roots.some((r) => r.rootId === rootId)) throw new Error('Cleanup boundary changed');
      for (const adoption of adoptions) {
        if (adoption.fromRootId !== rootId) continue;
        const child = active.roots.find((root) => root.rootId === adoption.rootId);
        if (!child || !vacated.includes(child.path)) blocked.add(record.path);
      }
      for (const root of active.roots) {
        const moved = active.retained?.includes(root.rootId) && active.moves.some(({ from }) =>
          vacated.includes(from) && containsPath(from, root.path));
        if (visible.has(root.rootId) && !moved ||
          root.rootId !== rootId && containsPath(record.path, root.path) && !skipped.includes(root.path)) {
          blocked.add(root.path);
        }
      }
      for (const journal of journals) {
        for (const { rootId: moved, from, to } of journal.moves) {
          // An unresolved ancestor can outlive a successful survivor move.
          // Its journal cannot shield the survivor from its own later loss
          // at the committed destination. Keep both ends of every other move.
          const arrived = journal !== active && moved === rootId && to === record.path &&
            samePlacement(record, roots.find((r) => r.rootId === rootId));
          if (!arrived) blocked.add(to);
          if (journal !== active || !vacated.includes(from)) {
            blocked.add(from);
            // An interrupted inner move can mean the containing survivor vanished.
            // A replacement at the original nested path is no safer on retry.
            if (nested && containsPath(record.path, from)) blocked.add(record.path);
          }
        }
      }
      for (const root of [...roots, ...this.records.values()]) {
        if (root.state === 'setting-up') blocked.add(root.path);
        if (root.pendingPlacement) blocked.add(root.path).add(root.pendingPlacement.path);
        if (root.rootId !== rootId && (pruning || containsPath(record.path, root.path)) &&
          !(vacated.includes(root.path) && active.roots.some((r) => samePlacement(r, root)))) blocked.add(root.path);
      }
      protectedPaths.splice(0, protectedPaths.length, ...blocked);
      this.checkActive();
      const held = this.records.get(rootId);
      if (held && !samePlacement(record, held)) return held;
      return roots.find((root) => root.rootId === rootId) ?? null;
    };
    const prune = record.kind === 'file' || saved.reason === 'owner-trash' || located();
    const result = await sweepPlacement({ record, current, revoked, tracked: revoked ? ownedTreeNodes([...tracked]) : tracked,
      protectedPaths, vacated: skipped, adapter: this.adapter,
      sealed, sealTop, placeholders, fileStates, pendingNoteUploads, stillCurrent: (path) => stillCurrent(path),
      partial: {
        located,
        unlocated: () => unlocated(),
        removeFiles: async (authorize) => {
          for (const node of ownedTreeNodes([...tracked])) {
            if (node.kind === 'folder' || node.removalAttempted || node.removalProtected) continue;
            const path = `${record.path}/${node.path}`;
            const owns = await authorize(path, node);
            if (!owns) continue;
            // Producers are frozen. Use the same identity, digest and durable
            // attempt/absence checkpoints as a permanent remote deletion. A
            // retry cannot claim a replacement by its predecessor's path.
            await removeTrackedFile(this.adapter, { ...node, path }, this.byteBudget, owns,
              placeholders.has(path) ? async () => ({
                current: owns, placeholder: { owned: owns,
                  remove: (guard) => this.pluginDeletes.perform(path, () => this.adapter.deleteFile(path, guard), true) },
              }) : undefined,
              async (_, state) => this.withCleanupStore(saved, record, (store) =>
                store.mutate({ putTreeNodes: [{ ...node, removalAttempted: state === 'attempt' || undefined,
                  removalProtected: state === 'protect' || undefined }] })));
          }
        },
      },
      ...(ownerNotes && { ownerTrash: { pending: ownerNotes, prepare: (node, path, revision, verify) =>
        this.withCleanupStore(saved, record, (store) => prepareOwnerNote(this.adapter, this.byteBudget, store,
          node, path, revision, this.runtime(rootId)?.ownerEdit(node.id), verify)) } }),
      signal: this.lifecycle.signal, receipts: this.pluginDeletes, createdFolders: () => this.registry.createdFolders(), byteBudget: this.byteBudget,
      hostError: (error) => this.recordHostError(error) });
    if (result.gone) {
      await sealTop();
      if (prune) await prunePlacementParents(this.adapter, this.registry, record.path, protectedPaths, this.pluginDeletes,
        async () => samePlacement(record, await current(true)), this.lifecycle.signal, (path) => stillCurrent(path));
    }
    return result;
  }

  async applyModeChange(rootId: string, folderNodeId: string, mode: DownloadMode): Promise<void> {
    await this.downloadModes.applyModeChange(rootId, folderNodeId, mode);
    await this.refreshMountedModes(rootId);
  }

  private async refreshMountedModes(parentRootId: string): Promise<void> {
    for (const record of this.records.values()) {
      if (record.mount?.parentRootId !== parentRootId) continue;
      await this.downloadModes.refresh(record.rootId);
      await this.refreshMountedModes(record.rootId);
    }
  }

  pauseTransfers(): void { this.transferLane.pause(); }

  resumeTransfers(): void { this.transferLane.resume(); }

  transfers(): TransferView[] { return this.transferLane.transfers(); }

  subscribeTransfers(listener: () => void): () => void { return this.transferLane.subscribe(listener); }

  async startRoot(record: RootRecord, add?: StopVersions): Promise<void> {
    this.checkActive();
    const previous = this.rootStarts.get(record.rootId) ?? Promise.resolve();
    const starting = Promise.all([previous.catch(() => undefined), add ?? this.registry.stopVersions()])
      .then(([, since]) => this.startRootNow(record, { since, explicit: !!add }))
      .catch((error: unknown) => { if (add || !(error instanceof ActivationBlocked)) throw error; });
    this.rootStarts.set(record.rootId, starting);
    try {
      await starting;
      void this.replayDeferredChanges().catch((error: unknown) => this.recordHostError(error));
    } finally { if (this.rootStarts.get(record.rootId) === starting) this.rootStarts.delete(record.rootId); }
  }

  private async startRootNow(record: RootRecord, activation: Activation): Promise<void> {
    this.checkActive();
    if (record.adoptionNeeded || this.held.get(record.rootId)?.runtime.cleanupFrozen) return;
    const held = this.held.get(record.rootId);
    if (held !== undefined) {
      await this.registry.checkActivation(held.record, { since: activation.since });
      if (held.record.path !== record.path && !await this.moveRootLocally(record.rootId, record.path)) {
        throw new Error('Root placement is occupied');
      }
      this.checkActive();
      if (!held.runtime.canHandleChanges()) {
        await this.startPreparedRoot({ held, binding: await this.bindingFor(held.record, held.store) });
      } else await this.restorePendingRoot(held);
      return;
    }
    this.idleState = 'off';
    await this.registry.putRoot(record, undefined, activation);
    this.checkActive();
    this.records.set(record.rootId, record);
    await this.refreshIndex();
    this.checkActive();
    this.ensureVaultListener();
    await this.startPreparedRoot(await this.prepareRootRecord(record, undefined, activation.since));
    this.checkActive();
  }

  async stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void> {
    await this.changeTail;
    if (mode !== 'stop') return this.cleanupRoot(rootId, mode);
    await this.stopRootNow(rootId);
  }

  private leaveScope(rootId: string, roots: readonly RootInfo[], records: RootRecord[]): HeldRoot[] {
    const lead = this.held.get(rootId);
    if (!lead) throw new Error('Root is not running');
    const local = new Map(this.records);
    for (const record of records) local.set(record.rootId, record);
    const ids = new Set([rootId, ...containedRoots(lead.record, [...local.values()]).map((r) => r.rootId)]);
    // Resolve even unheld intermediate grants. A cycle, a missing supplier or
    // a lost link for a known companion cannot prove it survives this Leave.
    const byId = new Map(roots.map((root) => [root.id, root]));
    const owner = byId.get(rootId)?.ownerName ?? lead.record.ownerName;
    const suppliers = new Set(roots.map((root) => root.leadRootId));
    const resolved = new Set(roots.filter((root) => !root.leadRootId && !local.get(root.id)?.leadRootId)
      .map((root) => root.id));
    let size: number;
    do {
      size = ids.size + resolved.size;
      for (const root of roots) {
        if (root.leadRootId && resolved.has(root.leadRootId)) resolved.add(root.id);
        if (root.leadRootId && ids.has(root.leadRootId) || root.parent && ids.has(root.parent.rootId)) ids.add(root.id);
      }
    } while (ids.size + resolved.size !== size);
    const required = [...local.values()].filter((record) => {
      if (ids.has(record.rootId)) return true;
      const root = byId.get(record.rootId);
      // Only shared files of the same owner can be companions. Revision 7
      // exposes display names, so matching names remain ambiguous.
      const candidate = root ?? record;
      if (candidate.kind !== 'file' || candidate.role === 'owner' || candidate.ownerName !== owner) return false;
      if (!root) return !!record.leadRootId;
      return !resolved.has(root.id) || (!root.leadRootId && !suppliers.has(root.id));
    });
    // Presence in the authenticated graph and local registry determines the
    // inventory. A failed start must never shrink it to the running subset.
    return required.map((record) => {
      const held = this.held.get(record.rootId);
      if (!held || !records.some((r) => r.rootId === record.rootId) ||
        !samePlacement(record, held.record, record.pendingPlacement?.intentId)) {
        throw new Error('Leave participant is unavailable. Try again.');
      }
      return held;
    });
  }

  private sameLeaveScope(rootId: string, scope: HeldRoot[], roots: RootInfo[], records: RootRecord[]): boolean {
    const current = this.leaveScope(rootId, roots, records);
    return current.length === scope.length && scope.every((held) => current.includes(held) &&
      roots.some((r) => r.id === held.record.rootId && r.role === held.runtime.roleGate?.role()));
  }

  /** The caller may itself be the top-delete route. Deliver later local work
   * directly, leaving unrelated events and boundary decisions to that route. */
  private async admitLeaveChanges(rootId: string, ids: ReadonlySet<string>): Promise<boolean> {
    let pending = false;
    const receipts = new MoveBackReceipts();
    for (const change of [...this.arrivals.keys()]) {
      const routes = routeChange(change, this.index, receipts);
      if (!routes.some((r) => (r.type === 'root' || r.type === 'into') && ids.has(r.rootId))) continue;
      pending = true;
      if (!this.topDecisions.has(rootId) || this.routingArrivals.has(change) || this.routedWork.has(change)) continue;
      // The quiet-window router must classify this delete first. A prompt
      // on that same queue cannot wait for the retry behind it.
      if (this.uncertainDeletes.has(change)) throw new Error('Could not verify a deleted folder. Try again.');
      if (routes.some((r) => r.type !== 'root' && r.type !== 'into') || this.adoptingChange(change)) {
        throw new Error('Root placement changed during Leave');
      }
      this.routingArrivals.add(change);
      try {
        await this.routeVaultChange(change);
      } finally {
        this.routingArrivals.delete(change);
        if (!this.routedWork.has(change)) this.arrivals.delete(change);
      }
    }
    return pending;
  }

  async prepareLeave(rootId: string, progress: (count: number) => void, signal: AbortSignal): Promise<LeaveReadiness> {
    this.checkActive();
    signal.throwIfAborted();
    if (this.leaves.has(rootId)) throw new Error('Leave is already in progress');
    const lifecycle = this.lifecycle.signal;
    const offline = { state: 'offline', count: 0 } as const;
    const participants: HeldRoot[] = [];
    const subscriptions: Array<() => void> = [];
    let closed = false, changed = false, finished = false;
    let wake: (() => void) | undefined;
    const notify = (change?: LocalChange) => {
      if (closed && change && !participants.some(({ record }) => containsPath(record.path, change.path) ||
        change.type === 'rename' && containsPath(record.path, change.oldPath))) return;
      changed = true;
      wake?.();
    };
    const barrier = (value: boolean) => {
      closed = value;
      for (const { runtime } of participants) runtime.setLeaveBarrier(value);
    };
    let interrupt!: (reason: unknown) => void;
    const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
    const abort = () => {
      interrupt(signal.reason ?? lifecycle.reason);
      void this.finishLeave(rootId, false);
    };
    const finish = (committed: boolean) => {
      if (finished) return;
      finished = true;
      this.leaves.delete(rootId);
      signal.removeEventListener('abort', abort);
      lifecycle.removeEventListener('abort', abort);
      for (const off of subscriptions) off();
      if (committed) participants.find(({ record }) => record.rootId === rootId)?.runtime.pauseNetwork();
      if (closed) barrier(false);
      notify();
    };
    const session: LeaveSession = { participants, notify, finish };
    this.leaves.set(rootId, session);
    signal.addEventListener('abort', abort);
    lifecycle.addEventListener('abort', abort);

    const drain = async (): Promise<LeaveReadiness> => {
      // A timed-out request may have committed while confirmation was offline.
      // Resolve it before collecting new work or authorizing a second POST.
      if (this.records.get(rootId)?.state === 'leaving') {
        await this.resumeCleanups();
        if (finished || this.records.get(rootId)?.state !== 'active') return offline;
      }
      const roots = await listAccessRoots(this.api);
      if (finished) return offline;
      const scope = this.leaveScope(rootId, roots, await this.registry.roots());
      if (finished) return offline;
      if ([...this.leaves.values()].some((other) => scope.some((root) => other.participants.includes(root)))) {
        throw new Error('Leave is already in progress');
      }
      participants.push(...scope);
      const ids = new Set(scope.map(({ record }) => record.rootId));
      const refusals = new Set<string>();
      for (const { record, runtime } of scope) {
        const current = roots.find((r) => r.id === record.rootId);
        if (!current || runtime.cleanupFrozen) return offline;
        subscriptions.push(runtime.watchUploads((refusedId) => {
          if (refusedId) refusals.add(record.rootId + '/' + refusedId);
          notify();
        }));
        if (runtime.accessMonitor && (!runtime.accessMonitor.ready || current.role !== runtime.roleGate?.role())) {
          if (current.role === 'viewer' && runtime.roleGate?.role() !== 'viewer') {
            for (const entry of (await runtime.uploadSnapshot()).entries) refusals.add(record.rootId + '/' + entry.key);
          }
          if (await runtime.checkAccess('feed') === 'lost') return offline;
          await runtime.accessSettled;
        }
        if (finished || !runtime.canHandleChanges()) return offline;
      }
      const attempts = new Map<RootRuntime, Map<string, string>>();
      const retrying = new Set<RootRuntime>();
      let lastCount = 0;
      while (!finished) {
        changed = false;
        let admitting = !closed && await this.admitLeaveChanges(rootId, ids);
        const snapshots = await Promise.all(scope.map(({ runtime }) => runtime.uploadSnapshot(closed)));
        if (finished) return offline;
        let count = 0, folders = false;
        const blocked = new Set<string>();
        for (const [index, snapshot] of snapshots.entries()) {
          const { record, runtime } = scope[index]!;
          if (this.runtime(record.rootId) !== runtime || runtime.cleanupFrozen || runtime.uploadOffline) return offline;
          admitting ||= runtime.uploadAdmissionPending || retrying.has(runtime);
          const viewer = runtime.roleGate?.role() === 'viewer';
          for (const entry of snapshot.entries) {
            const key = record.rootId + '/' + entry.key;
            if (entry.state === 'refused') refusals.add(key);
            if (viewer || entry.state !== 'pending' && entry.state !== 'uploading') blocked.add(key);
          }
          if (viewer) continue;
          count += snapshot.progressing;
          folders ||= snapshot.folderPending;
          if (!closed && !retrying.has(runtime) && (snapshot.progressing || snapshot.folderPending)) {
            const previous = attempts.get(runtime);
            if (previous && !snapshot.entries.some(({ key, diskGeneration }) =>
              diskGeneration && previous.get(key) !== diskGeneration)) continue;
            const attempted = previous ?? new Map<string, string>();
            attempts.set(runtime, attempted);
            retrying.add(runtime);
            void runtime.retryUploads(attempted, !previous).then(() => {
              retrying.delete(runtime);
              notify();
            }, interrupt);
          }
        }
        if (count > 0 && count !== lastCount) progress(count);
        lastCount = count;
        if (count || folders || admitting || changed) {
          if (closed) { barrier(false); continue; }
          if (!changed) await new Promise<void>((resolve) => { wake = resolve; });
          continue;
        }
        if (!closed) {
          // Revalidate membership before the short, local-only final check.
          const current = await listAccessRoots(this.api);
          if (finished) return offline;
          if (!this.sameLeaveScope(rootId, scope, current, await this.registry.roots())) {
            throw new Error('Shared access changed during Leave. Try again.');
          }
          if (!changed) barrier(true);
          continue;
        }
        for (const key of refusals) blocked.add(key);
        // Keep watching through consent and both queue waits. A disk-only edit
        // can change the inventory without waking any of the subscriptions.
        const placements = scope.map(({ record }) => record);
        const inventory = JSON.stringify(snapshots);
        session.prepared = (current, latest, records) => !finished && !changed && this.sameLeaveScope(rootId, scope, current, records) &&
          scope.every(({ record, runtime }, i) => samePlacement(placements[i]!, record, record.pendingPlacement?.intentId) &&
            !runtime.uploadOffline && !runtime.uploadAdmissionPending && !runtime.cleanupFrozen) &&
          JSON.stringify(latest) === inventory;
        return { state: blocked.size ? 'blocked' : 'ready', count: blocked.size };
      }
      return offline;
    };
    try {
      const readiness = await Promise.race([drain(), interrupted]);
      if (readiness.state === 'offline') finish(false);
      return readiness;
    } catch (error) {
      if (!finished) finish(false);
      if (!signal.aborted && error instanceof SyncApiError && (error.kind === 'network' || error.kind === 'auth')) return offline;
      throw error;
    }
  }

  async finishLeave(rootId: string, committed: boolean): Promise<void> {
    this.leaves.get(rootId)?.finish(committed);
  }

  leaveOnline(rootId: string): boolean {
    return (typeof navigator === 'undefined' || navigator.onLine !== false) &&
      this.runtime(rootId)?.uploadOffline === false;
  }

  async postLeave(rootId: string, send: () => Promise<void>): Promise<LeaveOutcome | 'changed'> {
    const session = this.leaves.get(rootId);
    if (!session?.prepared) throw new Error('Leave is not prepared');
    const prepared = session.prepared;
    const dispatch = async () => {
      try { await send(); }
      catch { /* A lost reply and a failed flush require the same authenticated check. */ }
    };
    let outcome: LeaveOutcome | 'changed' = 'changed';
    // Kicks close admission synchronously. Their host cleanup and any companion
    // losses queue behind the POST, without joining the top-delete changeTail.
    await this.queueCleanup(async () => {
      const request: CleanupRequest = { rootId, reason: 'removed' };
      const sent = await this.queuePlacement(async () => {
        const record = this.records.get(rootId);
        const current = (await this.registry.roots()).find((r) => r.rootId === rootId);
        this.checkActive();
        if (!record || !samePlacement(record, current, record.pendingPlacement?.intentId) ||
          current?.state !== 'active' || this.leaves.get(rootId) !== session || !this.leaveOnline(rootId)) {
          throw new Error('Leave placement changed');
        }
        const validate = async () => {
          const roots = await listAccessRoots(this.api);
          const revision = this.registry.placementRevision;
          const records = await this.registry.roots();
          const snapshots = await Promise.all(session.participants.map(({ runtime }) => runtime.uploadSnapshot(true)));
          return revision === this.registry.placementRevision && prepared(roots, snapshots, records);
        };
        if (!await validate()) return;
        await this.registry.setLeavePending(rootId, true);
        const pending = { ...current, state: 'leaving' as const };
        this.records.set(rootId, pending);
        this.held.get(rootId)!.record = pending;
        // A companion's supplier or local work can change during the marker
        // write. A failed listing must also undo this unsent decision.
        let valid = false;
        try {
          valid = await validate() && this.leaveOnline(rootId);
        } finally {
          if (!valid) {
            await this.registry.setLeavePending(rootId, false);
            this.records.set(rootId, current);
            this.held.get(rootId)!.record = current;
          }
        }
        if (!valid) return;
        // T17-B ends consent validation at handoff to HTTP. Edits during the
        // authentication wait or a 401 retry are post-Leave work and may be discarded.
        this.cleanupRequests.add(request);
        return { response: dispatch() };
      });
      if (!sent) return;
      // Only cleanup stays serialized while the HTTP response is outstanding.
      await sent.response;
      this.checkActive();
      await this.processCleanupRequest(request);
      outcome = this.records.get(rootId)?.state === 'active' ? 'kept' : 'left';
    });
    return outcome;
  }

  /** Removes provisional metadata/runtime without changing any vault files. */
  async rollbackRootSetup(rootId: string): Promise<void> {
    await this.changeTail;
    const held = this.held.get(rootId);
    const record = held?.record ?? this.records.get(rootId);
    if (record === undefined) return;
    let cleanupError: Error | undefined;
    if (held !== undefined) {
      this.held.delete(rootId);
      held.offStatus(); held.offNodes(); held.offAwareness();
      try {
        await held.runtime.stop();
      } catch (error) {
        cleanupError = error instanceof Error ? error : new Error('Root setup rollback failed');
      } finally {
        if (held.ownedStore) held.store.close();
      }
    }
    try {
      await this.deleteRootStorage(record);
    } catch (error) {
      await this.registry.deleteRoot(record.rootId);
      this.records.delete(record.rootId);
      await this.refreshIndex();
      cleanupError ??= error instanceof Error ? error : new Error('Root setup rollback failed');
    }
    this.editorBindingToken = {};
    this.emitStatus();
    if (cleanupError !== undefined) throw cleanupError;
  }

  private async stopRootNow(rootId: string): Promise<void> {
    const held = this.held.get(rootId);
    const record = held?.record ?? (await this.registry.roots()).find((r) => r.rootId === rootId);
    if (!record) return this.registry.setStopped(rootId, true);
    // Registration can precede the first local binding, including on an offline start.
    const boundAt = await this.withCleanupStore(null, record, async (_, binding) => binding?.boundAt);
    if (held && boundAt !== undefined && boundAt !== held.boundAt) throw new Error('Stop binding changed');
    await this.registry.setStopped(rootId, true, { rootId, storeName: record.storeName, boundAt: boundAt ?? held?.boundAt });
    // A setup or initial download may still be running while cleanup waits.
    this.runtime(rootId)?.closeForCleanup();
    await this.cleanupRoot(rootId, 'stop');
  }

  /** Only the selected root gets a Stop preference. Its mounts retire in place,
   * children first. Independent placements and pending losses keep their stores. */
  private async beginStop(target: RootRecord, records: RootRecord[]): Promise<void> {
    const stop = (await this.registry.pendingStops()).find((row) => row.rootId === target.rootId);
    if (!stop) return; // Explicitly re-added before the request reached the queue.
    const binding = await this.withCleanupStore(null, target, async (_, saved) => saved);
    if (stop.storeName !== target.storeName || binding && stop.boundAt !== binding.boundAt) {
      throw new Error('Stop binding changed');
    }
    if (binding?.accessLost) this.rememberLoss(target.rootId, binding.accessLost);
    await this.finishStop({ id: newId(), leadRootId: target.rootId, reason: 'stop',
      roots: [target], boundAt: {}, count: 0, moves: [], cleared: [], noticeClaimed: false,
      ...(!records.some((r) => r.rootId === target.rootId) && { restricted: true }) }, stop, !!binding?.accessLost);
  }

  /** The durable preference fences new mount commits. Rebuild its entire
   * committed subtree even for a legacy journal with an incomplete snapshot.
   * Never hold the placement queue while draining a producer. */
  private async finishStop(intent: CleanupIntent, stop?: StopRequest, confirmedLoss = false): Promise<void> {
    const records = await this.registry.roots();
    const pending = new Set((await this.registry.pendingCleanups()).filter((row) => row.id !== intent.id)
      .flatMap((row) => row.roots.filter((root) => !row.cleared.includes(root.rootId)).map((root) => root.rootId)));
    const roots = [...intent.roots].reverse();
    const ids = new Set(roots.map((r) => r.rootId));
    for (const parent of roots) {
      for (const child of records) {
        if (child.mount?.parentRootId !== parent.rootId || ids.has(child.rootId)) continue;
        ids.add(child.rootId);
        roots.push(child);
      }
    }
    const runtimes = roots.filter((root) => !intent.cleared.includes(root.rootId))
      .map((root) => this.runtime(root.rootId)).filter((runtime) => runtime !== null);
    // After retirement an offline retry only needs the existing loss request.
    if (stop && !runtimes.length && (confirmedLoss || pending.has(stop.rootId))) return;
    for (const runtime of runtimes) runtime.closeForCleanup();
    await Promise.all(runtimes.map((runtime) => runtime.freezeForCleanup('stop')));
    this.checkActive();
    if (stop || roots.length !== intent.roots.length) {
      for (const root of roots) {
        if (!stop && intent.boundAt && intent.roots.includes(root) || intent.cleared.includes(root.rootId)) continue;
        const binding = await this.withCleanupStore(null, root, async (_, saved) => saved);
        if (binding && stop?.rootId === root.rootId && binding.boundAt !== stop.boundAt) throw new Error('Stop binding changed');
        if (binding && intent.boundAt) intent.boundAt[root.rootId] = binding.boundAt;
      }
      intent.roots = roots.reverse();
      await this.registry.putCleanup(intent, undefined, undefined, stop);
    }
    await this.queuePlacement(async () => {
      // Producers have drained. Check the committed hand-off even for a
      // recovered Stop journal. The loss owns its store and any nested
      // boundaries until a fresh listing can distinguish survivors.
      const deferred = new Set<string>();
      for (const root of [...intent.roots].reverse()) {
        if (intent.cleared.includes(root.rootId)) continue;
        const binding = await this.withCleanupStore(intent, root, async (_, saved) => saved);
        const parentDeferred = root.mount && deferred.has(root.mount.parentRootId);
        if (binding?.accessLost) this.rememberLoss(root.rootId, binding.accessLost);
        if (binding?.accessLost || pending.has(root.rootId) || parentDeferred) {
          deferred.add(root.rootId);
          if (root.rootId !== intent.leadRootId) {
            // If the loss relocates a survivor, the old parent's preference
            // will no longer cover it. Carry retirement with the binding.
            await this.registry.deferMountedStop({ rootId: root.rootId, storeName: root.storeName, boundAt: binding?.boundAt });
            if (!this.stopQueued(root.rootId)) this.cleanupRequests.add({ rootId: root.rootId, reason: 'stop' });
          }
        }
      }
      for (const root of intent.roots) {
        const id = root.rootId;
        if (intent.cleared.includes(id)) continue;
        const records = await this.registry.roots();
        const current = records.find((r) => r.rootId === id);
        if (records.some((r) => r.rootId !== id && r.storeName === root.storeName) ||
          current && (intent.restricted || current.storeName !== root.storeName)) {
          throw new Error('Stop binding changed');
        }
        if (deferred.has(id)) {
          const held = this.held.get(id);
          if (held) await this.removeHeldRoot(held, false);
        } else if (current || intent.restricted) {
          await this.clearCleanupRoot(intent, current ?? root, false);
        }
        intent.cleared.push(id);
        await this.registry.putCleanup(intent);
      }
      await this.registry.completeCleanup(intent.id);
    });
    this.onAccessLost();
    this.emitStatus();
  }

  bindRoot(
    record: RootRecord,
    plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void,
    add?: StopVersions,
  ): Promise<InitialBindResult> {
    return this.trackStart(this.bindRootNow(record, plan, onProgress, add));
  }

  private async bindRootNow(record: RootRecord, plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void, add?: StopVersions,
    legacy?: { binding: Binding; beforeApply?: () => Promise<void> }): Promise<InitialBindResult> {
    this.checkActive();
    const since = add ?? await this.registry.stopVersions();
    const { rootId } = record;
    let held: HeldRoot | undefined;
    try {
      await this.registry.putRoot(record, undefined, { since, explicit: !!add });
      await this.registry.checkActivation(record, { since });
      this.checkActive();
      this.records.set(rootId, record);
      await this.refreshIndex();
      this.checkActive();
      this.ensureVaultListener();
      const prepared = await this.prepareRootRecord(record, legacy?.binding, since);
      held = prepared.held;
      await this.seedFileNode(record, held.store);
      if (!legacy) await this.ensurePlacementParents(record.path, record.kind === 'folder');
      await this.registry.checkActivation(held.record, { since });
      this.checkActive();
      const result = await held.runtime.bind(prepared.binding, this.lifecycle.signal, plan, onProgress, legacy?.beforeApply);
      this.checkActive();
      if (result.committed) {
        const active = { ...held.record, state: 'active' as const };
        await this.registry.putRoot(active, undefined, { since });
        this.checkActive();
        held.record = active;
        if (held.runtime.accessMonitor?.ready) this.livePlacements.observeGrant(active);
        this.records.set(rootId, active);
      } else await this.registry.checkActivation(held.record, { since });
      return result;
    } catch (error) {
      if (!(error instanceof ActivationBlocked)) throw error;
      if (held) {
        held.runtime.closeForCleanup();
        if (!this.stopQueued(rootId)) await this.removeHeldRoot(held, false);
      }
      // A veto leaves the Stop or loss in charge. Ordinary setup rollback
      // would delete its store and could even trash the new server root.
      return { committed: false, connected: false, blocked: true };
    }
  }

  runtime(rootId: string): RootRuntime | null {
    return this.held.get(rootId)?.runtime ?? null;
  }

  setRootActions(actions: EngineRootActions | null): void {
    this.rootActions = actions;
  }

  rootRecord(rootId: string): RootRecord | null {
    const record = this.records.get(rootId);
    return record === undefined ? null : { ...record,
      // Runtime access checks may observe a downgrade before the account feed.
      role: this.held.get(rootId)?.runtime.roleGate?.role() === 'viewer' ? 'viewer' : record.role,
      ...(record.pendingPlacement === undefined ? {} : { pendingPlacement: { ...record.pendingPlacement } }) };
  }

  createRootRecord(root: RootInfo, path: string, state: RootState = 'active'): RootRecord {
    const storePrefix = this.legacyStoreName ?? 'akashic-records-sync';
    return {
      rootId: root.id,
      name: root.name,
      kind: root.kind,
      role: root.role,
      ownerName: root.ownerName,
      leadRootId: root.leadRootId,
      storeName: `${storePrefix}:${this.serviceUrl === undefined || this.accountUserId === undefined ? ''
        : `${accountScopeKey({ serviceUrl: this.serviceUrl, userId: this.accountUserId })}:`}${root.id}`,
      path,
      state,
    };
  }

  /** Claim only a successful exclusive mkdir, before writes can implicitly create parents. */
  async ensurePlacementParents(path: string, includeTop: boolean, current?: () => boolean): Promise<void> {
    this.checkActive();
    if (!path) return;
    const parts = removalSegments(path, this.adapter.configDir);
    if (parts.some((part) => validateName(part) !== null)) throw new Error('Invalid placement path');
    if (!includeTop) parts.pop();
    let folder = '';
    for (const part of parts) {
      folder = folder ? `${folder}/${part}` : part;
      let kind = await this.adapter.placementKind(folder);
      if (kind === null) {
        this.checkActive();
        if (current && !current()) return;
        if (await this.adapter.createFolderExclusive(folder)) {
          await this.registry.setCreatedFolder(folder, true);
          continue;
        }
        // The winner of a concurrent creation may be a file.
        kind = await this.adapter.placementKind(folder);
      }
      if (kind !== 'folder') throw new Error(`Expected a folder at vault path: ${folder}`);
    }
    this.checkActive();
  }

  private async renamePlacement(from: string, to: string, current?: () => boolean) {
    await this.livePlacements.refresh();
    await this.ensurePlacementParents(to, false);
    if (current && !current()) throw new Error('Cleanup boundary changed');
    const before = this.arrivalSequence;
    this.receipts.record(from, to);
    await this.adapter.rename(from, to);
    // Routing waits for the placement lock and still consumes the receipt.
    // Identify only the callback delivered during this rename.
    const echo = [...this.arrivals].find(([change, seq]) => seq > before &&
      change.type === 'rename' && change.oldPath === from && change.path === to)?.[0];
    await this.livePlacements.refresh();
    return echo;
  }

  async placementAvailable(path: string, rootId?: string): Promise<boolean> {
    if ([...this.records.values()].some((record) => record.rootId !== rootId && pathKey(record.path) === pathKey(path))) {
      return false;
    }
    const current = rootId === undefined ? undefined : this.records.get(rootId);
    if (current !== undefined && pathKey(current.path) === pathKey(path)) return true;
    if (path !== '') return !await this.adapter.pathExists(path);
    const entries = await this.adapter.list();
    return entries.every((entry) => isAlwaysLocal(entry.path, this.adapter.configDir) || this.index.resolve(entry.path) !== null);
  }

  async planRootBinding(record: RootRecord): Promise<BindingPlan> {
    const candidate = new Map(this.records).set(record.rootId, record);
    const server = await this.api.getTree(record.rootId);
    if (record.kind === 'file' && server.nodes.length === 1) {
      const node = server.nodes[0]!;
      this.fileNodes.set(record.rootId, { id: node.id, path: node.name });
    }
    const index = await this.buildIndex(candidate);
    const adapter = new PlacedRootAdapter(this.adapter, record, index);
    const local = await inventoryLocalNotes(adapter);
    return planBinding(local, server, adapter.configDir);
  }

  async refreshPlacements(): Promise<void> {
    await this.refreshIndex();
  }

  async forgetSubtree(rootId: string, rel: string): Promise<void> {
    const runtime = this.held.get(rootId)?.runtime;
    if (runtime === undefined) throw new Error('Root is not running');
    await runtime.forgetSubtree(rel);
  }

  async prepareLocalSubtree(rootId: string, rel: string): Promise<void> {
    const runtime = this.held.get(rootId)?.runtime;
    if (runtime === undefined) throw new Error('Root is not running');
    await runtime.prepareLocalSubtree(rel);
  }

  async commitLocalSubtree(rootId: string, rel: string, preparing: boolean): Promise<boolean | 'refused'> {
    this.checkActive();
    const runtime = this.held.get(rootId)?.runtime;
    if (runtime === undefined) throw new Error('Root is not running');
    return runtime.commitLocalSubtree(rel, preparing, async () => {
      this.checkActive();
      if (preparing) await this.registry.addLocalItem(rootId, rel);
      this.checkActive();
      await this.refreshPlacements();
      this.checkActive();
    });
  }

  /** Read-only: a Make-local delete may remain durable after its offline flush returns. */
  async hasPendingLocalDelete(rootId: string, rel: string): Promise<boolean> {
    const runtime = this.held.get(rootId)?.runtime;
    if (runtime === undefined) throw new Error('Root is not running');
    const [queued, nodes] = await Promise.all([runtime.store.queued(), runtime.store.nodes()]);
    const depth = rel.split('/').length;
    const under = (path: string): boolean => pathKey(path.split('/').slice(0, depth).join('/')) === pathKey(rel);
    return queued.some((op) => op.type === 'delete' &&
      (op.originPath !== undefined && under(op.originPath) || nodes.some((node) => node.id === op.node_id && under(node.path))));
  }

  async includeLocalSubtree(rootId: string, rel: string, includeId?: string): Promise<void> {
    this.checkActive();
    const held = this.held.get(rootId);
    if (held === undefined || !held.runtime.canHandleChanges()) throw new Error('Root is not running');
    const { record, runtime } = held;
    if (record.kind !== 'folder' || rel === '') throw new Error('Include requires an item below a folder root');
    includeId ??= (await this.registry.pendingLocalItems()).find((item) =>
      item.rootId === rootId && item.including && pathKey(item.rel) === pathKey(rel))?.includeId;
    const checkCurrent = (): void => {
      this.checkActive();
      const current = this.held.get(rootId);
      if (current !== held || includeId === undefined && current.record.path !== record.path || !runtime.canHandleChanges()) {
        throw new Error('Root context changed');
      }
      if (current.record.role === 'viewer' || runtime.roleGate?.role() === 'viewer') throw new Error('Write access is required');
    };
    const location = async (): Promise<{ rel: string; path: string }> => {
      if (this.placementPending > 0) await this.placementTail;
      const pending = includeId === undefined ? undefined : (await this.registry.pendingLocalItems())
        .find((item) => item.rootId === rootId && item.including && item.includeId === includeId);
      checkCurrent();
      if (includeId !== undefined && pending === undefined) throw new Error('Include intent changed');
      return { rel: pending?.rel ?? rel, path: held.record.path };
    };
    for (;;) {
      const current = await location();
      await this.refreshPlacements();
      checkCurrent();
      const path = this.index.toVault(rootId, current.rel);
      if (this.index.resolve(path)?.rootId !== rootId) throw new Error('Item is still local');
      const adapter = new PlacedRootAdapter(this.adapter, held.record, this.index);
      const key = pathKey(current.rel);
      const depth = current.rel.split('/').length;
      const moved = async (): Promise<boolean> => {
        const next = await location();
        return next.rel !== current.rel || next.path !== current.path;
      };
      const entries = (await adapter.list()).filter((entry) =>
        pathKey(entry.path.split('/').slice(0, depth).join('/')) === key)
        .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
      if (await moved()) continue;
      if (!entries.some((entry) => pathKey(entry.path) === key)) return;
      for (const entry of entries) {
        const tracked = await runtime.nodeIdForPath(entry.path);
        if (await moved()) break;
        if (tracked !== null) continue;
        await runtime.handleChange({ type: 'create', path: entry.path, kind: entry.kind });
        checkCurrent();
      }
      if (!await moved()) return;
    }
  }

  async restoreRoot(rootId: string): Promise<void> {
    const held = this.held.get(rootId);
    if (held === undefined) throw new Error('Root is not running');
    // All targets belong to the original placement, even after its own
    // cached pass finishes and only a nested download is still outstanding.
    const restoration = { path: held.record.path };
    const roots = [held.record, ...containedRoots(held.record, [...this.records.values()])];
    const targets = roots.flatMap(({ rootId, path }) => {
      const root = this.held.get(rootId);
      if (!root) return [];
      root.restoration = restoration;
      const current = () => root.restoration === restoration && this.held.get(rootId) === root &&
        root.record.path === path && !root.runtime.cleanupFrozen && !this.lifecycle.signal.aborted;
      return [{ root, current }];
    });
    // Journal every missing placement before creating any of its parents. A
    // partial restore keeps its obligation across resume and restart.
    await this.queuePlacement(async () => {
      for (const record of roots) {
        const current = this.records.get(record.rootId);
        if (!current || current.path !== record.path) throw new Error('Root placement changed');
        await this.updateRootRecord({ ...current, restorePending: true }, undefined, { since: this.held.get(record.rootId)?.since });
      }
    });
    for (const { root, current } of targets) {
      await this.restorePendingRoot(root, 'local', current).catch((error: unknown) => this.recordHostError(error));
    }
    // Never hold the Move back decision on a listing or a transfer. Once all
    // cached content is in place, authenticate each outstanding recovery.
    for (const { root, current } of targets) {
      if (current() && root.record.restorePending && !root.runtime.uploadOffline) {
        void this.recoverMovedBackRoot(root, current).catch((error: unknown) => {
          if (current()) this.recordHostError(error);
        });
      }
    }
  }

  private async recoverMovedBackRoot(held: HeldRoot, current: () => boolean): Promise<void> {
    const { runtime } = held;
    if (await runtime.checkAccess('feed') === 'lost') return;
    await runtime.accessSettled;
    if (runtime.uploadOffline || !current()) return;
    await this.restorePendingRoot(held, 'online', current);
  }

  private async prepareNestedDeleteUndo(rootId: string, rel: string): Promise<void> {
    const pending = (await this.registry.pendingLocalItems()).find((item) =>
      item.rootId === rootId && !item.including && pathKey(item.rel) === pathKey(rel));
    const committed = pending === undefined
      ? (await this.registry.localItems(rootId)).find((item) => pathKey(item) === pathKey(rel))
      : undefined;
    const rollback = pending?.rel ?? committed;
    if (rollback === undefined) return;
    const includeId = await this.registry.beginInclude(rootId, rollback);
    await this.registry.completeInclude(rootId, rollback, includeId);
    await this.refreshIndex();
  }

  private async restoreMountedDelete(rootIds: readonly string[]): Promise<void> {
    const restore = new Set(rootIds);
    let changed = true;
    while (changed) {
      changed = false;
      for (const record of this.records.values()) {
        if (record.mount !== undefined && restore.has(record.mount.parentRootId) && !restore.has(record.rootId)) {
          restore.add(record.rootId);
          changed = true;
        }
      }
    }
    for (const rootId of restore) {
      const record = this.records.get(rootId);
      if (!record) continue;
      try {
        await this.registry.checkActivation(record, { since: this.held.get(rootId)?.since });
        // An empty mounted root has no entry whose restore would bring its folder back.
        await this.ensurePlacementParents(record.path, record.kind === 'folder');
        await this.held.get(rootId)?.runtime.restoreDeletedRoot((error) => this.recordHostError(error));
      } catch (error: unknown) { this.recordHostError(error); }
    }
  }

  updatePlacement(rootId: string, to: string, name?: string): Promise<void> {
    return this.queuePlacement(() => this.updatePlacementNow(rootId, to, name));
  }

  private async updatePlacementNow(rootId: string, to: string, name?: string): Promise<void> {
    const record = this.records.get(rootId);
    if (record === undefined) throw new Error('Root is not held on this device');
    const updated = { ...record, path: to, ...(name === undefined ? {} : { name }) };
    await this.updateRootRecord(updated);
  }

  stagePlacement(rootId: string, to: string, name?: string): Promise<PendingPlacement> {
    return this.queuePlacement(async () => {
      const record = this.records.get(rootId);
      if (record === undefined) throw new Error('Root is not held on this device');
      const pendingPlacement: PendingPlacement = { intentId: newId(), path: to, baseline: placementBaseline(record),
        ...(record.pendingPlacement?.reconcile && { reconcile: 'deferred' }),
        ...(name === undefined ? {} : { name }) };
      await this.updateRootRecord({ ...record, path: to,
        ...(name === undefined ? {} : { name }), pendingPlacement });
      return pendingPlacement;
    });
  }

  pendingPlacements(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const record of this.records.values()) if (record.pendingPlacement) ids.add(record.rootId);
    return ids;
  }

  /** Save the refresh obligation before the account cursor can pass the event. */
  deferPlacement(rootId: string): Promise<boolean> {
    return this.queuePlacement(async () => {
      const record = this.records.get(rootId);
      const pending = record?.pendingPlacement;
      if (!record || !pending) return false;
      if (pending.reconcile !== 'deferred') {
        // A second event during the GET invalidates that response, never restarts the PUT.
        const pendingPlacement: PendingPlacement = pending.reconcile
          ? { ...pending, intentId: newId() } : { ...pending, reconcile: 'deferred' };
        await this.updateRootRecord({ ...record, pendingPlacement });
      }
      return true;
    });
  }

  completePlacement(rootId: string, intentId: string, failed = false, confirmedPath?: string): Promise<void> {
    return this.queuePlacement(async () => {
      const record = this.records.get(rootId);
      const pending = record?.pendingPlacement;
      if (!record || !pending) return;
      // PUTs are serialized per root. An earlier acknowledgement advances the
      // baseline even if another local move was staged while it was in flight.
      if (pending.intentId !== intentId) {
        if (confirmedPath !== undefined) await this.updateRootRecord({ ...record,
          pendingPlacement: { ...pending, baseline: confirmedPath } });
        return;
      }
      // A lost reply may precede the account page that reports a competing move.
      // Resolve it by reading before any retry can overwrite that move.
      if (failed || pending.reconcile === 'deferred') {
        await this.updateRootRecord({ ...record,
          pendingPlacement: { ...pending, baseline: confirmedPath ?? pending.baseline,
            reconcile: failed ? 'failed' : 'published' } });
      } else {
        const updated = { ...record };
        delete updated.pendingPlacement;
        // A committed cleanup owns retirement of its captured publication.
        await this.updateRootRecord(updated).catch((error: unknown) => {
          if (!(error instanceof ActivationBlocked)) throw error;
        });
      }
    });
  }

  finishPlacementRefresh(rootId: string, intentId: string, path: string | undefined): Promise<void> {
    return this.queuePlacement(async () => {
      const record = this.records.get(rootId);
      const pending = record?.pendingPlacement;
      if (!record || pending?.intentId !== intentId || !pending.reconcile || pending.reconcile === 'deferred') return;
      if (pending.reconcile === 'failed' && (path === undefined || path === pending.baseline && path !== record.path ||
        path === record.path && pending.name !== undefined)) {
        // No competing placement resolved the failed write or its accompanying owner rename.
        // A confirmed path is the server's placement: a later local move retries against it.
        const retry = { ...pending, baseline: path ?? pending.baseline };
        delete retry.reconcile;
        await this.updateRootRecord({ ...record, pendingPlacement: retry });
        return;
      }
      if (!record.mount && path !== undefined && path !== record.path) {
        await this.moveRootLocallyNow(rootId, path);
      }
      const current = this.records.get(rootId);
      if (current?.pendingPlacement?.intentId !== intentId) return;
      const updated = { ...current };
      delete updated.pendingPlacement;
      await this.updateRootRecord(updated);
    });
  }

  setAccountSyncError(error: string | null): void {
    if (this.accountError === error) return;
    this.accountError = error;
    this.emitStatus();
  }

  private async updateRootRecord(updated: RootRecord, current?: () => boolean, activation?: Activation): Promise<void> {
    const rootId = updated.rootId;
    const previous = this.records.get(rootId);
    if (previous !== undefined && previous.path !== updated.path) {
      await this.rebaseBoundaries(previous.path, updated.path, updated, activation);
      return;
    }
    const candidate = new Map(this.records).set(rootId, updated);
    const nextIndex = await this.buildIndex(candidate);
    if (current && !current()) return;
    await this.registry.putRoot(updated, undefined, activation);
    this.records.set(rootId, updated);
    const held = this.held.get(rootId);
    if (held !== undefined) {
      held.record = updated;
      held.runtime.updateMetadata(updated.name, updated.ownerName);
    }
    this.index = nextIndex;
  }

  /** F7: publish a new routing index only after the entire boundary move commits. */
  private async rebaseBoundaries(from: string, to: string, updated?: RootRecord, activation?: Activation): Promise<void> {
    await this.withPlacementChange(from, () => this.rebaseBoundariesNow(from, to, updated, undefined, activation));
  }

  private async rebaseBoundariesNow(from: string, to: string, updated?: RootRecord, cleanup?: CleanupRebase,
    activation?: Activation): Promise<void> {
    for (const root of this.records.values()) {
      if (pathContains(from, root.path)) this.placementVersions.set(root.rootId, (this.placementVersions.get(root.rootId) ?? 0) + 1);
    }
    // A replay snapshot taken before this transaction no longer has current addresses.
    this.replayGeneration++;
    try { await this.registry.rebasePaths(from, to, updated, cleanup, activation); }
    catch (error) {
      // Publication may have failed on either side of a cross-database commit.
      if (from) await this.registry.setCreatedFolder(from, false);
      if (to) await this.registry.setCreatedFolder(to, false);
      throw error;
    }
    const saved = await this.registry.roots();
    // Publish the moved records with their index. A placed read between the two
    // would resolve the new path through the old index and miss its own files.
    const next = new Map(this.records);
    for (const record of saved) next.set(record.rootId, record);
    const index = await this.buildIndex(next);
    for (const record of saved) {
      this.records.set(record.rootId, record);
      const held = this.held.get(record.rootId);
      if (held !== undefined) {
        held.record = record;
        held.runtime.updateMetadata(record.name, record.ownerName);
      }
    }
    this.index = index;
    // Every boundary move can invalidate a running replay's snapshot, including local/account moves.
    void this.replayDeferredChanges().catch((error: unknown) => this.recordHostError(error));
  }

  private queuePlacement<T>(task: () => Promise<T>): Promise<T> {
    this.placementPending++;
    const result = this.placementTail.then(task).finally(() => { this.placementPending--; });
    this.placementTail = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Covers the disk rename through index publication, including every root carried by an ancestor move. */
  private withPlacementChange<T>(from: string, task: () => Promise<T>): Promise<T> {
    const roots = [...this.records.values()].filter((root) => pathContains(from, root.path))
      .map((root) => [root.rootId, this.placementChanges.get(root.rootId)] as const);
    const changing = Promise.resolve().then(task);
    const settled = changing.then(() => undefined);
    // The caller owns the failure; readers joining this publication still receive the rejection.
    void settled.catch(() => undefined);
    for (const [rootId] of roots) this.placementChanges.set(rootId, settled);
    return changing.finally(() => {
      for (const [rootId, previous] of roots) {
        if (this.placementChanges.get(rootId) !== settled) continue;
        if (previous === undefined) this.placementChanges.delete(rootId);
        else this.placementChanges.set(rootId, previous);
      }
    });
  }

  async moveRootLocally(rootId: string, to: string): Promise<boolean> {
    return this.queuePlacement(async () => {
      // A local move may have been staged after account sync read the record.
      const record = this.records.get(rootId);
      if (record?.pendingPlacement) return record.path === to;
      return this.moveRootLocallyNow(rootId, to);
    });
  }

  private async moveRootLocallyNow(rootId: string, to: string, publish = () => this.updatePlacementNow(rootId, to)): Promise<boolean> {
    const record = this.records.get(rootId);
    if (record === undefined || this.lossPending(rootId)) return false;
    if (record.mount !== undefined && this.mountedPath(rootId) !== to) return false;
    if (pathKey(record.path) === pathKey(to)) {
      if (record.path !== to) await publish();
      return true;
    }
    if (!await this.placementAvailable(to, rootId)) return false;
    // A folder placed at vault top has no disk entry that can be renamed. Keep its
    // current local placement instead of flattening or collecting unrelated files.
    if (record.kind === 'folder' && (record.path === '' || to === '')) return false;
    await this.withPlacementChange(record.path, async () => {
      await this.renamePlacement(record.path, to);
      await publish();
    });
    return true;
  }

  async updateRootFromAccount(root: RootInfo): Promise<void> {
    if (this.lossPending(root.id)) {
      await this.resumeRegrant(root.id);
      return;
    }
    if (root.parent !== null && this.records.has(root.parent.rootId)) {
      await this.mountRoot(root);
      return;
    }
    return this.queuePlacement(() => this.updateRootFromAccountNow(root));
  }

  /** True when a held, settled record already matches the account root, so an update would change nothing. */
  async rootInfoApplied(root: RootInfo): Promise<boolean> {
    const record = this.records.get(root.id);
    if (
      record === undefined || record.state !== 'active' || record.adoptionNeeded || record.pendingPlacement
      || this.lossPending(root.id) || this.mountFlights.has(root.id) || this.adoptingRoots.has(root.id)
    ) return false;
    // A nested root is mounted only where its parent is held; elsewhere it stands alone.
    const mountable = root.parent !== null && this.records.has(root.parent.rootId);
    const placed = mountable
      ? record.mount?.parentRootId === root.parent!.rootId && record.mount?.mountNodeId === root.parent!.mountNodeId
      : record.mount === undefined;
    if (
      !placed || record.name !== root.name || record.kind !== root.kind || record.role !== root.role
      || record.ownerName !== root.ownerName || (record.leadRootId ?? null) !== (root.leadRootId ?? null)
    ) return false;
    return !(await this.registry.pendingAdoptions()).some((row) => row.rootId === root.id);
  }

  private async updateRootFromAccountNow(root: RootInfo): Promise<void> {
    const record = this.records.get(root.id);
    if (record === undefined || this.lossPending(root.id)) return;
    await this.withPlacementChange(record.path, () => this.updateAccountPlacement(record, root));
    if (record.role !== root.role) await this.held.get(root.id)?.runtime.checkAccess('feed');
    // Sharing controls follow the covering lead even when the role is unchanged.
    else if (!record.leadRootId !== !root.leadRootId) this.emitStatus();
  }

  private async updateAccountPlacement(record: RootRecord, root: RootInfo): Promise<void> {
    let path = record.path;
    if (!record.mount && !record.pendingPlacement && record.path !== '' &&
      nameKey(fileName(record.path)) === nameKey(record.name) && nameKey(record.name) !== nameKey(root.name)) {
      const parent = parentPath(record.path);
      const target = parent === '' ? root.name : `${parent}/${root.name}`;
      if (await this.placementAvailable(target, root.id)) {
        await this.renamePlacement(record.path, target);
        path = target;
      }
    }
    await this.updateRootRecord({
      ...record,
      path,
      name: root.name,
      kind: root.kind,
      role: root.role,
      ownerName: root.ownerName,
      leadRootId: root.leadRootId,
    });
  }

  rootForPath(vaultPath: string): RootRuntime | null {
    const resolved = this.index.resolve(vaultPath);
    return resolved === null ? null : this.runtime(resolved.rootId);
  }

  localItemForPath(vaultPath: string): { rootId: string; rel: string } | null {
    return this.index.localItemAt(vaultPath);
  }

  status(): EngineStatus {
    const roots = new Map<string, SyncStatus>();
    for (const [rootId, held] of this.held) {
      const status = this.translateStatus(rootId, held.runtime.getStatus());
      roots.set(rootId, held.placementError === undefined ? status
        : { ...status, state: 'error', lastError: held.placementError });
    }
    for (const id of this.unresolved) {
      if (this.records.has(id)) roots.set(id, { ...emptySyncStatus(), state: 'error' });
    }
    const aggregate = roots.size === 0 ? { ...emptySyncStatus(), state: this.idleState }
      : aggregateStatus([...roots.values()]);
    const storage = this.lifecycle.signal.aborted ? null : this.storageReader.latest;
    const hostError = this.hostError ?? this.deleteError ?? this.accountError;
    return {
      aggregate: hostError === null ? aggregate : { ...aggregate, state: 'error', lastError: hostError },
      roots,
      accountStorage: storage === null ? null : { usedBytes: storage.used_bytes, quotaBytes: storage.quota_bytes },
    };
  }

  /** One-root setup entry point retained until Task 8 replaces the 3A setup UI. */
  start(binding: Binding): Promise<void> { return this.trackStart(this.startNow(binding)); }

  private async startNow(binding: Binding): Promise<void> {
    this.checkActive();
    const since = await this.registry.stopVersions();
    this.idleState = 'off';
    for (const held of [...this.held.values()]) {
      if (held.record.rootId !== binding.vaultId) await this.removeHeldRoot(held, false);
    }
    for (const record of [...this.records.values()]) {
      if (record.rootId === binding.vaultId) continue;
      await this.registry.deleteRoot(record.rootId);
      this.records.delete(record.rootId);
    }
    const existing = this.records.get(binding.vaultId) ?? (await this.registry.roots())
      .find((record) => record.rootId === binding.vaultId);
    const record = existing ?? rootRecord(binding,
      this.legacyStoreName ?? `akashic-records-sync:${binding.vaultId}`);
    await this.registry.putRoot(record, undefined, { since });
    this.records.set(record.rootId, record);
    await this.refreshIndex();
    this.ensureVaultListener();
    await this.startPreparedRoot(await this.prepareRootRecord(record, binding, since));
  }

  /** Compatibility entry point retained until Task 8 replaces the 3A setup UI. */
  bind(
    binding: Binding,
    plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void,
    beforeApply?: () => Promise<void>,
  ): Promise<InitialBindResult> {
    this.idleState = 'off';
    const record = rootRecord(binding,
      this.legacyStoreName ?? `akashic-records-sync:${binding.vaultId}`, 'setting-up');
    return this.trackStart(this.bindRootNow(record, plan, onProgress, undefined, { binding, beforeApply }));
  }

  retire(): Promise<void> {
    this.lifecycle.abort(new Error('Sync engine is retired'));
    if (this.deleteRetry !== null) this.clock.clearTimeout(this.deleteRetry);
    this.deleteRetry = null;
    if (this.cleanupRetry !== null) this.clock.clearTimeout(this.cleanupRetry);
    this.cleanupRetry = null;
    if (this.docRetry !== null) this.clock.clearTimeout(this.docRetry);
    this.docRetry = null;
    this.offVault?.();
    this.offVault = null;
    this.hub?.stop();
    this.docSocket?.disconnect();
    return Promise.allSettled([this.cleanupTail, ...this.starts, ...this.rootStarts.values()]).then(() => undefined);
  }

  async stop(): Promise<void> {
    const listening = this.offVault !== null;
    const retiring = this.retire();
    this.replayGeneration++;
    this.idleState = 'signed-out';
    const deferred = [...this.arrivals.entries()].sort((a, b) => a[1] - b[1])
      .map(([change]) => change).filter((change) => change.type !== 'delete');
    this.discardDeleteQuietWindow();
    await this.registry.deferVaultChanges(deferred);
    await this.changeTail;
    await retiring;
    if (listening) await this.livePlacements.refresh();
    // Persist before Runtime.stop invalidates queued handlers. Do not await
    // document/transfer network waits: stop must still cancel those promptly.
    this.arrivals.clear();
    const held = [...this.held.values()];
    await Promise.allSettled(held.map(async (entry) => {
      const retain = entry.record.storeName === this.legacyStoreName;
      if (!retain) {
        this.held.delete(entry.record.rootId);
        entry.offStatus(); entry.offNodes(); entry.offAwareness();
      }
      await entry.runtime.stop();
      if (!retain && entry.ownedStore) entry.store.close();
    }));
    this.hub?.stop();
    this.hub = null;
    this.hubServiceUrl = null;
    this.offRevoked?.();
    this.offRevoked = null;
    this.retireDocSocket();
    this.editorBindingToken = {};
    this.emitStatus();
  }

  /** Cold legacy turn-off can retire an unregistered store after verifying its binding. */
  async stopLegacyBinding(binding: Binding): Promise<void> {
    const id = binding.vaultId;
    const records = await this.registry.roots();
    const registered = records.find((root) => root.rootId === id);
    if (!this.legacyStoreName || records.some((root) => root.rootId !== id && root.storeName === this.legacyStoreName)) {
      throw new Error('Legacy store belongs to another root');
    }
    const record = registered ?? rootRecord(binding, this.legacyStoreName);
    if (record.storeName !== this.legacyStoreName || record.state === 'setting-up') {
      throw new Error('Legacy binding changed');
    }
    const saved = await this.withCleanupStore(null, record, async (_, current) => current);
    if (!saved || saved.boundAt !== binding.boundAt) {
      throw new Error('Stop requires a committed binding');
    }
    if (!registered) {
      this.records.set(id, record);
      await this.prepareRootRecord(record, saved);
    }
    await this.stopRoot(id, 'stop');
  }

  async clearBinding(): Promise<void> {
    this.idleState = 'off';
    const held = this.held.values().next().value;
    if (!held) return;
    if (!this.lifecycle.signal.aborted) return this.stopRoot(held.record.rootId, 'stop');
    // A retired legacy host can still own a file operation that must settle
    // before its last store handle is cleared.
    await this.registry.setStopped(held.record.rootId, true);
    await held.runtime.clearBinding(() => reserveStoppedFiles(held.store, this.registry, held.record));
    await this.removeHeldRoot(held, true);
  }

  private pauseNetwork(): void {
    for (const { runtime } of this.held.values()) runtime.pauseNetwork();
    this.retireDocSocket();
  }

  private retireDocSocket(): void {
    const socket = this.docSocket;
    this.docSocket = null;
    this.docSocketUrl = null;
    socket?.destroy();
  }

  async onResume(): Promise<void> {
    this.pauseNetwork();
    await this.changeTail;
    // Unrelated roots must still be able to reconnect after a failed cleanup.
    await this.resumeCleanups().catch(() => this.checkActive());
    this.hub?.reconnect();
    this.readAccountStorage(true);
    await Promise.allSettled([...this.held.values()].map(async (held) => {
      if (held.record.restorePending) await this.startRoot(held.record);
      await this.registry.checkActivation(held.record, { since: held.since });
      await held.runtime.onResume();
    }));
  }

  /** A held file root can still be waiting for its identity, without a running storage reader. */
  readAccountStorage(force = false): void {
    if (this.lifecycle.signal.aborted || [...this.held.values()].some(({ runtime }) => runtime.drivesStorage())) return;
    const read = force ? this.storageReader.refresh() : this.storageReader.read();
    void read.then(() => {
      if (!this.lifecycle.signal.aborted) this.emitStatus();
    }).catch(() => undefined);
  }

  accountFeedHub(): FeedHub {
    if (this.serviceUrl === undefined) throw new Error('Sync service URL is not configured');
    const hub = this.ensureHub(this.serviceUrl);
    this.activateHub(hub);
    return hub;
  }

  getStatus(): SyncStatus { return this.status().aggregate; }
  get bindingToken(): object { return this.editorBindingToken; }
  get userId(): string { return this.accountUserId ?? this.firstRuntime()?.userId ?? ''; }
  get presence(): RootRuntime['presence'] { return this.firstRuntime()?.presence ?? null; }
  get roleGate(): RootRuntime['roleGate'] { return this.firstRuntime()?.roleGate ?? null; }
  get accessMonitor(): RootRuntime['accessMonitor'] { return this.firstRuntime()?.accessMonitor ?? null; }
  get accessSettled(): Promise<void> {
    return this.accessSettledOverride ?? Promise.all([this.cleanupTail,
      ...[...this.held.values()].map(({ runtime }) => runtime.accessSettled)]).then(() => undefined);
  }
  set accessSettled(value: Promise<void>) { this.accessSettledOverride = value; }

  isReadOnly(path: string): boolean {
    const resolved = this.index.resolve(path);
    return resolved !== null && this.runtime(resolved.rootId)?.isReadOnly() === true;
  }

  isSyncing(path: string): boolean { return this.rootForPath(path)?.roleGate != null; }

  badgeFor(path: string): FileSyncBadgeState | null {
    const resolved = this.index.resolve(path);
    if (resolved !== null) return this.runtime(resolved.rootId)?.badgeFor(resolved.rel) ?? null;
    // Invalid names are intentionally unroutable but may still be reported as
    // not-synced by the one migrated root placed at the vault top.
    const top = [...this.held.values()].find(({ record }) => record.path === '');
    return top?.runtime.badgeFor(path) ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeAwareness(listener: (nodeId: string) => void): () => void {
    this.awarenessListeners.add(listener);
    return () => this.awarenessListeners.delete(listener);
  }

  subscribeNodes(listener: () => void): () => void {
    this.nodeListeners.add(listener);
    return () => this.nodeListeners.delete(listener);
  }

  isDownloaded(path: string, nodeId: string): boolean {
    const resolved = this.index.resolve(path);
    return resolved !== null && this.runtime(resolved.rootId)?.isDownloaded(resolved.rel, nodeId) === true;
  }

  isPlaceholder(path: string): boolean {
    const resolved = this.index.resolve(path);
    return resolved !== null && this.runtime(resolved.rootId)?.isPlaceholder(resolved.rel) === true;
  }

  async nodeIdForPath(path: string): Promise<string | null> {
    if (this.idleState === 'signed-out') return null;
    const resolved = this.index.resolve(path);
    return resolved === null ? null : this.runtime(resolved.rootId)?.nodeIdForPath(resolved.rel) ?? null;
  }

  shareableNodeId(path: string, kind: 'note' | 'file' | 'folder'): string | null {
    const resolved = this.index.resolve(path);
    return resolved === null ? null : this.runtime(resolved.rootId)?.shareableNodeId(resolved.rel, kind) ?? null;
  }

  fileRevision(path: string): number | null {
    return this.adapter.fileRevision(path);
  }

  committedFileId(path: string): string | null {
    const resolved = this.index.resolve(path);
    return resolved === null ? null : this.runtime(resolved.rootId)?.committedFileId(resolved.rel) ?? null;
  }

  committedFileVersion(path: string, nodeId: string): string | null {
    return this.rootForPath(path)?.committedFileVersion(nodeId) ?? null;
  }

  async fileContentCommitted(path: string, nodeId: string): Promise<boolean> {
    const runtime = this.rootForPath(path);
    return runtime !== null && this.committedFileId(path) === nodeId &&
      await runtime.fileContentCommitted(nodeId) && this.rootForPath(path) === runtime &&
      this.committedFileId(path) === nodeId;
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    return (await this.requiredRuntimeForNode(nodeId)).attach(nodeId, mode);
  }

  detach(nodeId: string): void {
    const current = this.runtimeForNodeNow(nodeId);
    if (current !== null) {
      current.detach(nodeId);
      return;
    }
    // A remote deletion removes the node and unloads its document before Obsidian
    // releases the editor. The runtime's explicit-live count still owns that late
    // detach even though no node index can route it anymore.
    for (const { runtime } of this.held.values()) runtime.detach(nodeId);
  }

  awareness(nodeId: string): Awareness | null {
    return this.runtimeForNodeNow(nodeId)?.awareness(nodeId) ?? null;
  }

  ydoc(nodeId: string): Y.Doc | null {
    return this.runtimeForNodeNow(nodeId)?.ydoc(nodeId) ?? null;
  }

  async ingestDisk(nodeId: string, text: string, baseline?: Y.Doc): Promise<void> {
    await (await this.requiredRuntimeForNode(nodeId)).ingestDisk(nodeId, text, baseline);
  }

  async downloadFile(nodeId: string): Promise<void> {
    await (await this.requiredRuntimeForNode(nodeId)).downloadFile(nodeId);
  }

  subscribeThumbnail(nodeId: string, sha256: string, listener: () => void): () => void {
    const runtime = this.runtimeForNodeNow(nodeId);
    return runtime?.subscribeThumbnail(nodeId, sha256, listener) ?? (() => undefined);
  }

  async thumbnailFor(nodeId: string, sha256: string): Promise<{ url: string; revoke(): void } | null> {
    const runtime = await this.runtimeForNode(nodeId);
    return runtime?.thumbnailFor(nodeId, sha256) ?? null;
  }

  async openPlaceholder(path: string): Promise<'downloaded' | 'incoming' | 'offline' | 'failed' | null> {
    const resolved = this.index.resolve(path);
    return resolved === null ? null : this.runtime(resolved.rootId)?.openPlaceholder(resolved.rel) ?? null;
  }

  async downloadAllFiles(): Promise<void> {
    await Promise.all([...this.held.values()].map(({ runtime }) => runtime.downloadAllFiles()));
  }

  private checkActive(): void {
    this.lifecycle.signal.throwIfAborted();
  }

  private trackStart<T>(starting: Promise<T>): Promise<T> {
    this.starts.add(starting);
    void starting.then(() => this.starts.delete(starting), () => this.starts.delete(starting));
    return starting;
  }

  private async ensureRootPlacement(held: HeldRoot, current?: () => boolean): Promise<void> {
    try {
      if (!this.regrantCurrent(held.record.rootId)) throw new Error('Retained placement changed');
      await this.ensurePlacementParents(held.record.path, held.record.kind === 'folder', current);
      if (!this.regrantCurrent(held.record.rootId)) throw new Error('Retained placement changed');
      if (held.runtime.accessMonitor?.ready) this.livePlacements.observeGrant(held.record);
      delete held.placementError;
    } catch (error) {
      // Multi-root startup and resume settle each root independently.
      held.placementError = error instanceof Error ? error.message : String(error);
      this.emitStatus();
      throw error;
    }
  }

  private async startPreparedRoot({ held, binding }: { held: HeldRoot; binding: Binding }): Promise<void> {
    if (held.runtime.cleanupFrozen) return;
    if (binding.accessLost) {
      held.runtime.closeForCleanup();
      void this.cleanupRoot(held.record.rootId, binding.accessLost);
      return;
    }
    try {
      await this.seedFileNode(held.record, held.store);
    } catch (error) {
      // An uncached file can be refused before the runtime has an AccessMonitor.
      if (!(error instanceof SyncApiError) || error.kind !== 'not_found' || held.record.role === 'owner' ||
          (await this.visibleRoots()).has(held.record.rootId)) throw error;
      if (this.held.get(held.record.rootId) === held) {
        held.runtime.closeForCleanup();
        void this.cleanupRoot(held.record.rootId, 'removed');
      }
      return;
    }
    try { await this.registry.checkActivation(held.record, { since: held.since }); }
    catch (error) {
      if (!(error instanceof ActivationBlocked)) throw error;
      if (!held.runtime.cleanupFrozen) await this.removeHeldRoot(held, false);
      return;
    }
    this.checkActive();
    // Removal/sign-out can retire a root while its identity request is pending.
    if (this.held.get(held.record.rootId) !== held || held.runtime.cleanupFrozen) return;
    await held.runtime.start(binding, this.lifecycle.signal, held.record.restorePending);
    this.checkActive();
    await this.restorePendingRoot(held);
  }

  private async restorePendingRoot(held: HeldRoot, moveBack?: 'local' | 'online', isCurrent = () => true): Promise<void> {
    if (!held.record.restorePending || held.runtime.cleanupFrozen || !isCurrent()) return;
    const record = held.record;
    await this.registry.checkActivation(record, { since: held.since });
    await this.ensureRootPlacement(held, isCurrent);
    if (!isCurrent()) return;
    let failure: Error | undefined;
    const downloads: LocalNode[] = [];
    const failed = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error('Root restore failed');
    };
    await held.runtime.restoreDeletedRoot(failed, moveBack ? (node) => downloads.push(node) : undefined, isCurrent);
    if (moveBack === 'online') await held.runtime.recoverDownloads(downloads, failed, isCurrent);
    if (!isCurrent()) return;
    if (failure !== undefined) throw failure;
    if (moveBack === 'local' && downloads.length) return;
    this.checkActive();
    await this.queuePlacement(async () => {
      const current = this.records.get(record.rootId);
      if (!current?.restorePending || this.held.get(record.rootId) !== held || current.path !== record.path ||
          held.runtime.cleanupFrozen || !isCurrent()) return;
      const restored = { ...current };
      delete restored.restorePending;
      await this.updateRootRecord(restored, isCurrent, { since: held.since });
      if (!isCurrent()) return;
      this.livePlacements.restored(current);
      if (held.runtime.accessMonitor?.ready) this.livePlacements.observeGrant(current);
    });
  }

  private async prepareRootRecord(
    record: RootRecord,
    bindingOverride?: Binding,
    since?: StopVersions,
  ): Promise<{ held: HeldRoot; binding: Binding }> {
    this.checkActive();
    const existing = this.held.get(record.rootId);
    if (existing !== undefined) await this.removeHeldRoot(existing, false);
    const opened = await this.storeFor(record);
    try {
      this.checkActive();
      const binding = bindingOverride ?? await this.bindingFor(record, opened.store);
      this.checkActive();
      this.validateBinding(binding);
      const held = this.createHeld(record, opened.store, opened.owned, binding, since);
      return { held, binding };
    } catch (error) { if (opened.owned) opened.store.close(); throw error; }
  }

  private createHeld(
    record: RootRecord,
    store: LocalStore,
    ownedStore: boolean,
    binding: Binding,
    since?: StopVersions,
  ): HeldRoot {
    this.checkActive();
    this.validateBinding(binding);
    const existing = this.held.get(record.rootId);
    if (existing !== undefined) throw new Error(`Root is already running: ${record.rootId}`);
    const hub = this.ensureHub(this.serviceUrl ?? binding.serviceUrl);
    let held!: HeldRoot;
    const runtime = new RootRuntime({
      // Access rechecks and reconnects can restart the producers internally.
      // Refuse this generation without waiting for its own lifecycle queue.
      checkActivation: async () => {
        for (;;) {
          if (held.runtime.cleanupFrozen || this.held.get(record.rootId) !== held) throw new ActivationBlocked();
          const checked = held.record;
          try { return await this.registry.checkActivation(checked, { since: held.since }); }
          catch (error) {
            // A placement change commits the registry before it publishes held.record. Judge
            // only a published record: this root's own hand-over in flight is not a Stop.
            const publishing = this.placementChanges.get(record.rootId);
            if (error instanceof ActivationBlocked && (publishing !== undefined || held.record !== checked)) {
              await publishing?.catch(() => undefined);
              continue;
            }
            if (error instanceof ActivationBlocked) held.runtime.closeForCleanup();
            throw error;
          }
        }
      },
      ensurePlacement: () => this.ensureRootPlacement(held),
      topDeleted: () => {
        const path = held.record.path;
        return !!path && (this.coveredByTopDecision(path) || [...this.arrivals.keys()].some((event) =>
          event.type === 'delete' && (containsPath(event.path, path) ||
            containsPath(path, event.path) && !this.adapter.loadedKind(path))));
      },
      adoptingMounts: async () => new Set((await this.registry.pendingAdoptions())
        .filter(({ fromRootId }) => fromRootId === record.rootId).map(({ mountNodeId }) => mountNodeId)),
      isMount: (path) => this.index.mountAt(record.rootId, this.toVault(record.rootId, path)) !== null,
      arrivingChanges: (takePending) => {
        // Include events in the delete quiet window and pending admissions. A status
        // read must never consume the live router's move-back receipts.
        const receipts = new MoveBackReceipts();
        return [...this.arrivals.keys()].flatMap((change) => routeChange(change, this.index, receipts).flatMap((route) => {
          if ((route.type !== 'root' && route.type !== 'into') || route.rootId !== record.rootId) return [];
          if (takePending) {
            if (this.routedWork.has(change) || this.uncertainDeletes.has(change)) return [];
            this.arrivals.delete(change);
          }
          return [route.change];
        }));
      },
      owns: (path) => {
        try {
          const vaultPath = this.index.toVault(record.rootId, path);
          return this.index.resolve(vaultPath)?.rootId === record.rootId;
        } catch { return false; }
      },
      treeHost: {
        diskAdoption: async () => {
          const { allows, own, changes } = await this.placementGuard(record.rootId);
          return (rel, kind) => {
            if (!own || this.lifecycle.signal.aborted || held.runtime.cleanupFrozen || this.held.get(own.rootId) !== held ||
              own.state === 'leaving' || own.state !== held.record.state) return false;
            // Initial binding commits before attachment discovery. Its explicit
            // plan alone admits notes until this placement becomes active.
            if (kind === 'note' && (own.kind !== 'folder' || own.state !== 'active')) return false;
            const path = this.index.toVault(own.rootId, rel);
            return allows(path) && this.index.resolve(path)?.rootId === own.rootId &&
              ![...changes, ...this.arrivals.keys()].some((change) => containsPath(change.path, path) ||
                change.type === 'rename' && containsPath(change.oldPath, path));
          };
        },
        discardLocalChanges: async () => {
          // A delayed vault event (including a delete in its quiet window) predates the restored tree.
          const owned = (path: string) => this.index.resolve(path)?.rootId === record.rootId;
          const refused = (change: LocalChange) => owned(change.path) && (change.type !== 'rename' || owned(change.oldPath));
          for (const change of this.arrivals.keys()) if (refused(change)) this.arrivals.delete(change);
          for (const { id, change } of await this.registry.deferredVaultChanges()) {
            if (refused(change)) {
              this.replayGeneration++;
              await this.registry.completeVaultChange(id);
            }
          }
        },
        pendingLocalChanges: async () => (await this.registry.deferredVaultChanges()).flatMap(({ change }) => {
          const source = this.index.resolve(change.type === 'rename' ? change.oldPath : change.path);
          if (source?.rootId !== record.rootId) return [];
          return [change.type === 'rename' ? { ...change, oldPath: source.rel,
            path: this.index.resolve(change.path)?.rel ?? change.path } : { ...change, path: source.rel }];
        }),
        onMounted: (nodeId, rootId, kind) =>
          this.trackMountDiscovery(rootId, this.onMounted(record.rootId, nodeId, rootId, kind)),
        mountPathChanged: (rootId) => this.refreshMountedPath(rootId),
        prepareNestedDeleteUndo: (path) => this.prepareNestedDeleteUndo(record.rootId, path),
        restoreMountedDelete: (rootIds) => this.restoreMountedDelete(rootIds),
      },
      downloadMode: (chain) => this.resolvedDownloadMode(record.rootId, chain),
      api: this.api,
      store,
      adapter: new PlacedRootAdapter(
        this.adapter,
        () => this.records.get(record.rootId) ?? record,
        () => this.index,
        this.pluginDeletes,
        () => this.placementChanges.get(record.rootId) ?? Promise.resolve(),
        () => this.placementVersions.get(record.rootId),
        (path) => this.removalProof(record.rootId, path),
      ),
      feedHub: hub,
      activateFeed: () => this.activateHub(hub),
      byteBudget: this.byteBudget,
      transferLane: this.transferLane,
      storageReader: this.storageReader,
      onNoteDocument: (path, id, doc) => this.onNoteDocument?.(this.toVault(record.rootId, path), id, doc),
      registry: this.registry,
      docSocket: (url) => this.sharedDocSocket(url),
      docRetryPending: () => this.docRetry !== null,
      deviceName: this.deviceName,
      deviceSessionId: this.deviceSessionId,
      createThumbnailRenderer: this.createThumbnailRenderer,
      ...(this.openNotes === undefined ? {} : { openNotes: this.rootOpenNotes(record.rootId) }),
      createDocSocket: this.createDocSocket,
      clock: this.clock,
      ...(this.now === undefined ? {} : { now: this.now }),
      ...(this.random === undefined ? {} : { random: this.random }),
      isMobile: this.isMobile,
      mobileDownloadMb: this.mobileDownloadMb,
      onConfirmedLoss: (reason) => {
        if (this.held.get(record.rootId) === held && !this.lifecycle.signal.aborted) {
          void this.cleanupRoot(record.rootId, reason);
        }
      },
    });
    let token = runtime.bindingToken;
    held = {
      record,
      since,
      boundAt: binding.boundAt,
      runtime,
      store,
      ownedStore,
      offStatus: runtime.subscribe(() => {
        if (token !== runtime.bindingToken) {
          token = runtime.bindingToken;
          this.editorBindingToken = {};
        }
        this.emitStatus();
      }),
      offNodes: runtime.subscribeNodes(() => {
        if (record.kind === 'file') {
          const node = runtime.singleFileNode();
          const previous = this.fileNodes.get(record.rootId);
          if (node !== null && (previous === undefined || previous.id === node.id)) this.fileNodes.set(record.rootId, node);
        }
        for (const listener of this.nodeListeners) listener();
      }),
      offAwareness: runtime.subscribeAwareness((nodeId) => {
        for (const listener of this.awarenessListeners) listener(nodeId);
      }),
    };
    this.held.set(record.rootId, held);
    this.editorBindingToken = {};
    return held;
  }

  private async removeHeldRoot(held: HeldRoot, removeRecord: boolean): Promise<void> {
    if (this.held.get(held.record.rootId) !== held) return;
    this.held.delete(held.record.rootId);
    held.offStatus(); held.offNodes(); held.offAwareness();
    await held.runtime.stop();
    if (held.ownedStore) held.store.close();
    if (removeRecord) await this.deleteRootStorage(held.record);
    this.editorBindingToken = {};
    this.emitStatus();
  }

  private async deleteRootStorage(record: RootRecord, options?: { placementGone?: boolean }): Promise<void> {
    // Preserve both retry metadata and retained bytes if DB removal fails.
    if (options?.placementGone !== true) await this.registry.reserveLocalPath(record.path);
    this.onStoreReleased(record.storeName);
    await this.deleteStore?.(record.storeName);
    await this.registry.deleteRoot(record.rootId, options);
    this.records.delete(record.rootId);
    await this.refreshIndex();
  }

  private async seedFileNode(record: RootRecord, store: LocalStore): Promise<void> {
    if (record.kind !== 'file') return;
    const cached = (await store.nodes()).filter((node) => node.parentId === null && node.kind !== 'folder');
    if (cached.length === 1) {
      this.fileNodes.set(record.rootId, { id: cached[0]!.id, path: cached[0]!.path });
      return;
    }
    const server = await this.api.getTree(record.rootId);
    if (server.nodes.length === 1) {
      const node = server.nodes[0]!;
      this.fileNodes.set(record.rootId, { id: node.id, path: node.name });
    } else if (server.nodes.length > 1 || cached.length > 1) throw new Error('Invalid file-root node identity');
  }

  private async storeFor(record: RootRecord): Promise<{ store: LocalStore; owned: boolean }> {
    return {
      store: await this.openStore(record.storeName),
      owned: record.storeName !== this.legacyStoreName,
    };
  }

  private async bindingFor(record: RootRecord, store: LocalStore): Promise<Binding> {
    const saved = await store.getBinding() ?? await store.getPendingBinding();
    if (saved !== null) {
      if (saved.vaultId !== record.rootId) throw new Error('Root registry and local store disagree');
      this.validateBinding(saved);
      return { ...saved, serviceUrl: this.serviceUrl ?? saved.serviceUrl,
        vaultName: record.name, ownerName: record.ownerName,
        role: saved.role && saved.role !== 'owner' ? saved.role : record.role };
    }
    if (this.serviceUrl === undefined || this.accountUserId === undefined) {
      throw new Error('Root local store has no binding');
    }
    this.livePlacements.installing(record);
    return {
      serviceUrl: this.serviceUrl,
      vaultId: record.rootId,
      vaultName: record.name,
      userId: this.accountUserId,
      boundAt: Date.now(),
      role: record.role,
      ownerName: record.ownerName,
    };
  }

  private validateBinding(binding: Binding): void {
    if (this.accountUserId !== undefined && binding.userId !== this.accountUserId) {
      throw new Error('Root belongs to another account');
    }
    if (this.serviceUrl !== undefined && serviceIdentity(binding.serviceUrl) !== serviceIdentity(this.serviceUrl)) {
      throw new Error('Root belongs to another service');
    }
  }

  private ensureHub(serviceUrl: string): FeedHub {
    if (this.serviceUrl !== undefined && serviceIdentity(serviceUrl) !== serviceIdentity(this.serviceUrl)) {
      throw new Error('Feed belongs to another service');
    }
    if (this.hub !== null) {
      if (this.hubServiceUrl !== serviceIdentity(serviceUrl)) {
        throw new Error('All running roots must use the same sync service');
      }
      return this.hub;
    }
    const hub = new FeedHub({
      api: {
        getAccessToken: () => this.api.getAccessToken(),
        onUnauthorized: (token) => {
          // The hub waits for credentials before publishing a new status.
          for (const { runtime } of this.held.values()) runtime.accessMonitor?.invalidate();
          return this.api.onUnauthorized(token);
        },
      },
      wsUrl: feedHubUrl(serviceUrl),
      openSocket: (url, protocols) => { this.checkActive(); return this.openFeedSocket(url, protocols); },
      ...(this.random === undefined ? {} : { random: this.random }),
    });
    hub.onStatus((status) => {
      if (status === 'connected' && this.cleanupRetry !== null) void this.resumeCleanups();
    });
    this.hub = hub;
    this.hubServiceUrl = serviceIdentity(serviceUrl);
    return hub;
  }

  private activateHub(hub: FeedHub): void {
    this.checkActive();
    this.offRevoked ??= hub.onRevoked((rootId) => {
      void this.held.get(rootId)?.runtime.checkAccess('kick').catch(() => undefined);
      // The kick synchronously detaches this root's providers. Their Close
      // frames can beat the relay kick, leaving it no route to close. Retire
      // the empty socket now, keeping other roots' providers connected.
      if (this.docSocket?.configuration.providerMap.size === 0) this.retireDocSocket();
    });
  }

  private sharedDocSocket(url: string): HocuspocusProviderWebsocket {
    if (this.docSocket !== null && this.docSocket.configuration.providerMap.size === 0
      && !this.docSocket.shouldConnect) {
      this.docSocket.destroy();
      this.docSocket = null;
      this.docSocketUrl = null;
    }
    if (this.docSocket !== null) {
      if (this.docSocketUrl !== url) throw new Error('All roots must use the same document service');
      return this.docSocket;
    }
    const socket = this.createDocSocket(url);
    this.docSocket = socket;
    this.docSocketUrl = url;
    // Hocuspocus emits connect on the first relay reply. A socket open or
    // a successful HTTP listing alone says nothing about the handshake.
    let connected = false;
    socket.on('connect', () => {
      if (this.docSocket !== socket) return;
      connected = true;
      this.docRetryMs = INITIAL_DOC_RETRY_MS;
    });
    // Hocuspocus emits disconnect before scheduling its own reconnect. Never
    // let the old transport reattach providers or drain its outbound queue.
    socket.on('disconnect', ({ event }: { event: CloseEvent }) => {
      if (this.docSocket !== socket || this.lifecycle.signal.aborted) return;
      this.retireDocSocket();
      for (const { runtime } of this.held.values()) runtime.documentDisconnected(event.code);
      if (event.code === 4401) return;
      const reconnect = () => {
        this.docRetry = null;
        for (const { runtime } of this.held.values()) runtime.reconnectDocuments();
      };
      if (connected) reconnect();
      else {
        this.docRetry = this.clock.setTimeout(reconnect, this.docRetryMs);
        this.docRetryMs = Math.min(MAX_DOC_RETRY_MS, this.docRetryMs * 2);
      }
    });
    return socket;
  }

  private rootOpenNotes(rootId: string): OpenNotesSource {
    const source = this.openNotes!;
    return {
      current: () => source.current().flatMap((path) => {
        const resolved = this.index.resolve(path);
        return resolved?.rootId === rootId ? [resolved.rel] : [];
      }),
      onChange: (listener) => source.onChange(listener),
    };
  }

  private coveredByTopDecision(path: string): boolean {
    for (const top of this.pendingTopDeletes) if (containsPath(top, path)) return true;
    for (const id of this.topDecisions.keys()) {
      const top = this.records.get(id);
      if (top?.path && containsPath(top.path, path)) return true;
    }
    return false;
  }

  private invalidateRestorations(path: string): void {
    // A child-only callback also covers its missing parents. A nested
    // placement may be recovering independently of the deleted ancestor.
    for (let parent = parentPath(path); parent && !this.adapter.loadedKind(parent); parent = parentPath(parent)) {
      path = parent;
    }
    for (const held of this.held.values()) {
      const placement = held.restoration?.path;
      if (placement !== undefined && (containsPath(placement, path) || containsPath(path, placement))) {
        delete held.restoration;
      }
    }
  }

  private ensureVaultListener(): void {
    this.checkActive();
    if (this.offVault !== null) return;
    if (typeof window !== 'undefined') {
      window.addEventListener?.('offline', () => this.pauseNetwork(), { signal: this.lifecycle.signal });
    }
    this.offVault = this.adapter.onChange((change) => {
      if (change.type === 'create') this.livePlacements.created(change);
      if (change.type === 'rename' || change.type === 'delete') {
        void this.livePlacements.refresh().catch((error: unknown) => this.recordHostError(error));
      }
      if (change.kind === 'folder' && change.type === 'delete' &&
        nameKey(change.path.split('/')[0]!) !== '.trash' && change.path.split('/').every((part) => validateName(part) === null)) {
        void this.registry.setCreatedFolder(change.path, false).catch((error: unknown) => this.recordHostError(error));
      }
      if (this.consumePluginDelete(change)) return;
      if (change.type === 'delete') {
        // A sibling of the pending download may be the only callback.
        // Invalidate synchronously, before the quiet window or a prompt.
        this.invalidateRestorations(change.path);
        if (this.coveredByTopDecision(change.path)) return;
      }
      this.arrivals.set(change, ++this.arrivalSequence);
      this.supersedeDeletes(change);
      for (const leave of this.leaves.values()) leave.notify(change);
      this.pendingChanges.push(change);
      if (change.type === 'delete' && this.index.resolve(change.path) !== null) {
        this.resetDeleteQuietWindow();
      }
      this.scheduleVaultDrain();
    });
  }

  private scheduleVaultDrain(): void {
    if (this.routingChanges) return;
    this.routingChanges = true;
    this.changeTail = Promise.resolve().then(() => this.drainVaultChanges());
  }

  private retryUncertainDeletes(): void {
    if (this.deleteRetry === null) return;
    this.clock.clearTimeout(this.deleteRetry);
    this.deleteRetry = null;
    // A delayed parent event and its retained children belong to one batch.
    this.pendingChanges.unshift(...this.uncertainDeletes);
    this.scheduleVaultDrain();
  }

  /** Retire the old identity before a create or rename can leave arrivals.
   * The replacement may itself be gone by the time the retry runs. */
  private supersedeDeletes(later: LocalChange): void {
    if (!this.uncertainDeletes.size || later.type !== 'create' && later.type !== 'rename') return;
    const sequence = this.arrivals.get(later)!;
    for (const change of this.uncertainDeletes) {
      const observed = this.arrivals.get(change);
      if (observed === undefined || observed >= sequence) continue;
      if (containsPath(change.path, later.path) || later.kind === 'folder' && containsPath(later.path, change.path)) {
        this.arrivals.delete(change);
      }
    }
  }

  private updateDeleteRetry(): void {
    // Cleanup, replacement and role changes can retire an arrival while a retry waits.
    for (const change of this.uncertainDeletes) {
      if (!this.arrivals.has(change)) this.uncertainDeletes.delete(change);
    }
    if (!this.uncertainDeletes.size) {
      if (this.deleteRetry !== null) this.clock.clearTimeout(this.deleteRetry);
      this.deleteRetry = null;
      if (this.deleteError === null) return;
      this.deleteRetryMs = DELETE_QUIET_WINDOW_MS;
      this.deleteError = null;
      for (const leave of this.leaves.values()) leave.notify();
    } else {
      if (this.deleteRetry !== null || this.lifecycle.signal.aborted) return;
      this.deleteRetry = this.clock.setTimeout(() => this.retryUncertainDeletes(), this.deleteRetryMs);
      this.deleteRetryMs = Math.min(this.deleteRetryMs * 2, 60_000);
    }
    this.emitStatus();
  }

  /** PD entry point: runs synchronously before quiet-window and top-delete logic. */
  private consumePluginDelete(change: Parameters<typeof routeChange>[0]): boolean {
    if (!this.pluginDeletes.consume(change)) return false;
    const resolved = this.index.resolve(change.path);
    if (resolved !== null) this.held.get(resolved.rootId)?.runtime.consumePluginDelete({ ...change, path: resolved.rel });
    return true;
  }

  private async drainVaultChanges(): Promise<void> {
    try {
      while (this.pendingChanges.length > 0) {
        if (this.deleteQuietPromise !== null) {
          await this.deleteQuietPromise;
          continue;
        }
        if (this.pendingChanges.some((change) => change.type === 'delete')) this.retryUncertainDeletes();
        const batch = this.pendingChanges.splice(0).filter((change) => this.arrivals.has(change));
        const classified = await this.classifyDeletes(batch);
        for (const change of this.withoutCoveredDeletes(classified)) {
          if (!this.arrivals.has(change) || this.routingArrivals.has(change) || this.routedWork.has(change)) continue;
          try {
            this.routingArrivals.add(change);
            if (!await this.routeVaultChange(change)) continue;
            if (!this.routedWork.has(change)) this.arrivals.delete(change);
          } catch (error: unknown) {
            this.recordHostError(error);
          } finally {
            this.routingArrivals.delete(change);
          }
        }
        this.updateDeleteRetry();
      }
    } finally {
      this.routingChanges = false;
    }
  }

  /**
   * A delete covering a mount is the only delete for its own root's part of the subtree and for every mounted
   * root below it, in any event order. Another placed root's deletes stay for its own top-delete handling.
   */
  private withoutCoveredDeletes(batch: Parameters<typeof routeChange>[0][]): Parameters<typeof routeChange>[0][] {
    const mounts = [...this.records.values()].flatMap((record) => record.mount === undefined ? [] : [record.path]);
    const covering = batch.flatMap(({ type, path }) => type === 'delete' && mounts.some((mount) => pathContains(path, mount))
      ? [{ path, rootId: this.index.resolve(path)?.rootId }] : []);
    return batch.filter((change) => {
      const rootId = change.type === 'delete' ? this.index.resolve(change.path)?.rootId : undefined;
      const covered = rootId !== undefined && covering.some((top) => pathKey(top.path) !== pathKey(change.path) &&
        pathContains(top.path, change.path) && (rootId === top.rootId || this.records.get(rootId)?.mount !== undefined));
      if (covered) this.arrivals.delete(change);
      return !covered;
    });
  }

  private async handleTopDeleted(rootId: string, mounted: boolean): Promise<void> {
    const decision = this.rootActions?.onTopDeleted(rootId, mounted);
    if (!decision) return;
    this.topDecisions.add(rootId);
    try { await decision; }
    finally { this.topDecisions.delete(rootId); }
  }

  /** Keep a deferred delete in uncertainDeletes through classification and
   * any intervening prompts so a new occupant can still supersede it. */
  private async classifyDeletes(batch: readonly LocalChange[]): Promise<LocalChange[]> {
    const candidates = new Map<string, boolean>();
    const uncertain: string[] = [];
    const failed = (path: string, error: unknown) => {
      uncertain.push(path);
      this.deleteError = error instanceof Error ? error.message : String(error);
    };
    for (const change of batch) {
      if (change.type !== 'delete') continue;
      if (this.uncertainDeletes.has(change)) {
        // A stale callback must not synthesize a mount or top deletion.
        try {
          if (await this.adapter.pathExists(change.path) || !this.arrivals.has(change)) {
            this.arrivals.delete(change);
            continue;
          }
        } catch (error) { failed(change.path, error); continue; }
      }
      if (this.adoptingChange(change)) continue;
      const resolved = this.index.resolve(change.path);
      if (resolved === null) continue;
      candidates.set(resolved.rootId, (candidates.get(resolved.rootId) ?? false) || resolved.rel === '');
    }
    // A mounted descendant may be the only callback for a missing standalone
    // ancestor. Check each placement once, regardless of the number of files.
    const mounts: RootRecord[] = [];
    for (const id of candidates.keys()) {
      const mount = this.records.get(id);
      if (mount?.mount) {
        mounts.push(mount);
        for (const record of this.records.values()) {
          if (!record.mount && record.path && containsPath(record.path, mount.path) &&
              !candidates.has(record.rootId)) candidates.set(record.rootId, false);
        }
      }
    }
    const missing: RootRecord[] = [];
    for (const [rootId, topEvent] of candidates) {
      const record = this.records.get(rootId);
      if (!record || record.mount || !record.path) continue;
      try {
        if (topEvent || await this.adapter.stat(record.path) === null) missing.push(record);
      } catch (error: unknown) { failed(record.path, error); }
    }
    // The user's top deletion is the decision itself. Neither the collector
    // nor the per-root tree may mistake its descendants for queued deletions.
    const uncertainAncestor = (path: string) => uncertain.some((ancestor) => containsPath(ancestor, path));
    const hasDelete = (path: string) => batch.some((change) => change.type === 'delete' &&
      this.arrivals.has(change) && containsPath(path, change.path));
    const tops = missing.filter((record) => hasDelete(record.path) && !uncertainAncestor(record.path) &&
      !missing.some((other) => other !== record && containsPath(other.path, record.path)));
    // Keep every placement protected from the moment we consume its events
    // through its own decision, including while an earlier prompt is open.
    for (const top of tops) this.pendingTopDeletes.add(top.path);
    const covered = (path: string) => tops.some((top) => containsPath(top.path, path));
    // A missing mount stands for its children only after all ancestors have
    // been checked. A failed mount stat leaves its children uncertain too.
    const missingMounts: RootRecord[] = [];
    for (const record of mounts) {
      if (covered(record.path) || uncertainAncestor(record.path) ||
          batch.some((change) => change.type === 'delete' && this.arrivals.has(change) &&
            pathContains(change.path, record.path))) continue;
      try {
        if (await this.adapter.stat(record.path) === null) missingMounts.push(record);
      } catch (error: unknown) { failed(record.path, error); }
    }
    const classified = batch.filter((change) => {
      if (change.type !== 'delete') return true;
      if (covered(change.path)) this.arrivals.delete(change);
      if (!this.arrivals.has(change)) return false;
      if (!uncertainAncestor(change.path)) return true;
      this.uncertainDeletes.add(change);
      return false;
    });
    // The callbacks a missing mount stands for stay supersedable through the
    // placement wait, and route only with it: an unrelated event can clear the
    // router's subtree receipt before they arrive.
    const sources = (path: string) => batch.filter((change) => change.type === 'delete' &&
      this.arrivals.has(change) && containsPath(path, change.path));
    for (const record of missingMounts) for (const change of sources(record.path)) this.uncertainDeletes.add(change);
    // A replacement may already have arrived during a stat.
    if (uncertain.length || missingMounts.length) {
      for (const later of this.arrivals.keys()) this.supersedeDeletes(later);
    }
    for (const record of missingMounts) {
      if (uncertainAncestor(record.path) || !hasDelete(record.path)) continue;
      const claimed = sources(record.path);
      try {
        // A synthesized event has no arrival of its own. Keep the callbacks
        // that justify it alive until the final absence check after placement.
        // A rebase rebuilds every record: compare the mount's identity, not the object.
        const current = () => {
          const live = this.records.get(record.rootId);
          return live?.state === record.state && samePlacement(record, live, record.pendingPlacement?.intentId) &&
            live.mount?.parentRootId === record.mount!.parentRootId && live.mount.mountNodeId === record.mount!.mountNodeId &&
            hasDelete(record.path);
        };
        if (await this.routeVaultChange({ type: 'delete', path: record.path, kind: record.kind }, true, undefined, current)) {
          for (const change of claimed) this.arrivals.delete(change);
        } else failed(record.path, new Error(this.deleteError ?? 'Unverified mount deletion'));
      } catch (error: unknown) { failed(record.path, error); }
    }
    for (const { rootId, path } of tops) {
      try {
        if (this.records.get(rootId)?.path === path) await this.handleTopDeleted(rootId, false);
      } catch (error: unknown) {
        this.recordHostError(error);
      } finally { this.pendingTopDeletes.delete(path); }
    }
    return classified.filter((change) => this.arrivals.has(change) &&
      (change.type !== 'delete' || !uncertainAncestor(change.path)));
  }

  private resetDeleteQuietWindow(): void {
    if (this.deleteQuietPromise === null) {
      this.deleteQuietPromise = new Promise((resolve) => { this.deleteQuietResolve = resolve; });
    }
    if (this.deleteQuietTimer !== null) this.clock.clearTimeout(this.deleteQuietTimer);
    this.deleteQuietTimer = this.clock.setTimeout(() => {
      this.deleteQuietTimer = null;
      const resolve = this.deleteQuietResolve;
      this.deleteQuietPromise = null;
      this.deleteQuietResolve = null;
      resolve?.();
    }, DELETE_QUIET_WINDOW_MS);
  }

  private discardDeleteQuietWindow(): void {
    const hasPendingDeleteBatch = this.deleteQuietPromise !== null;
    if (this.deleteQuietTimer !== null) this.clock.clearTimeout(this.deleteQuietTimer);
    this.deleteQuietTimer = null;
    const resolve = this.deleteQuietResolve;
    this.deleteQuietPromise = null;
    this.deleteQuietResolve = null;
    if (hasPendingDeleteBatch) {
      const retained = this.pendingChanges.filter((change) => change.type !== 'delete');
      this.pendingChanges.splice(0, this.pendingChanges.length, ...retained);
    }
    resolve?.();
  }

  private recordHostError(error: unknown): void {
    this.hostError = error instanceof Error ? error.message : String(error);
    this.emitStatus();
  }

  /** False retains the change for retry. A placement commit invalidates the
   * replay's addresses and a failed absence check leaves a delete uncertain. */
  private async routeVaultChange(change: Parameters<typeof routeChange>[0], waitForWork = false,
    replayGeneration?: number, syntheticSource?: () => boolean): Promise<boolean> {
    if (this.placementPending > 0) await this.placementTail;
    await this.livePlacements.refresh();
    if (replayGeneration !== undefined && replayGeneration !== this.replayGeneration) return false;
    // Classification can wait on another top's prompt or a placement move.
    // Recheck physical absence and the arrival order at actual admission.
    if (change.type === 'delete' && (syntheticSource || this.uncertainDeletes.has(change))) {
      try {
        if (await this.adapter.pathExists(change.path)) return true;
        // A changed mount is reclassified. Its descendants never route on their own.
        if (!(syntheticSource?.() ?? this.arrivals.has(change))) return !syntheticSource;
      } catch (error) {
        this.deleteError = error instanceof Error ? error.message : String(error);
        return false;
      }
      this.uncertainDeletes.delete(change);
    }
    if (this.adoptingChange(change)) {
      await this.registry.deferVaultChanges([change], true);
      return true;
    }
    if (change.type === 'rename' && this.receipts.consume(change.oldPath, change.path)) {
      if (change.kind === 'folder') this.receipts.suppressDescendants(change.oldPath, change.path);
      return true;
    }
    const routes = routeChange(change, this.index, this.receipts);
    if (change.type === 'rename' &&
      !this.index.foreign(change.path) && !this.index.foreign(change.oldPath) &&
      !routes.some((route) => route.type === 'moveBack') &&
      !routes.some((route) => route.type === 'placement' && pathKey(route.from) === pathKey(change.oldPath))) {
      if (this.index.hasBoundariesWithin(change.oldPath)) {
        await this.queuePlacement(() => this.rebaseBoundaries(change.oldPath, change.path));
      }
    }
    for (const routed of routes) {
      if (routed.type === 'root' || routed.type === 'into') {
        const runtime = this.held.get(routed.rootId)?.runtime;
        if (runtime === undefined) continue;
        if (this.routingArrivals.has(change) && !this.arrivals.has(change)) return true;
        const work = runtime.handleChange(routed.change);
        this.trackRoutedWork(work, change);
        if (waitForWork) await work;
        if (routed.type === 'into' && routed.change.kind === 'folder') {
          const record = this.records.get(routed.rootId)!;
          const adapter = new PlacedRootAdapter(this.adapter, record, this.index);
          const prefix = `${routed.change.path}/`;
          const entries = (await adapter.list()).filter(({ path }) => path.startsWith(prefix))
            .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
          for (const entry of entries) {
            const importing = runtime.handleChange({ type: 'create', path: entry.path, kind: entry.kind });
            this.trackRoutedWork(importing, change);
            if (waitForWork) await importing;
          }
        }
      } else if (routed.type === 'moveBack') {
        this.receipts.record(routed.from, routed.to);
        await this.adapter.rename(routed.from, routed.to);
        new Notice(`Moved ‘${fileName(routed.to)}’ back to ‘${routed.rootName}’.`);
      } else if (routed.type === 'placement') {
        if (this.records.has(routed.rootId)) {
          if (this.rootActions === null) await this.updatePlacement(routed.rootId, routed.to);
          else await this.rootActions.placementMoved(routed.rootId, routed.to);
        }
      } else if (routed.type === 'topDeleted') {
        await this.handleTopDeleted(routed.rootId, routed.mounted);
      }
    }
    return true;
  }

  private trackRoutedWork(work: Promise<void>, change: Parameters<typeof routeChange>[0]): void {
    // A rename and its replacement download can share one status promise.
    // Count deliveries per event so the restore drain cannot replay either echo.
    this.routedWork.set(change, (this.routedWork.get(change) ?? 0) + 1);
    void work.catch(() => undefined).finally(() => {
      const remaining = this.routedWork.get(change)! - 1;
      if (remaining) this.routedWork.set(change, remaining);
      else {
        this.routedWork.delete(change);
        if (!this.routingArrivals.has(change)) this.arrivals.delete(change);
        for (const leave of this.leaves.values()) leave.notify(change);
      }
    });
  }

  /** Single flight: a trigger during a pass asks for one more pass over a fresh snapshot, never a parallel one. */
  private replayDeferredChanges(): Promise<void> {
    if (this.replayFlight !== null) {
      this.replayAgain = true;
      return this.replayFlight.then(() => undefined, () => undefined);
    }
    const flight = (async () => {
      try {
        do {
          this.replayAgain = false;
          await this.replayDeferredPass();
        } while (this.replayAgain && !this.lifecycle.signal.aborted);
      } finally { this.replayFlight = null; }
    })();
    this.replayFlight = flight;
    return flight;
  }

  private async replayDeferredPass(): Promise<void> {
    if (this.placementPending > 0) await this.placementTail;
    // A placement may finish while stop is preserving arrivals for the next engine.
    if (this.lifecycle.signal.aborted || this.recovering) return;
    const generation = this.replayGeneration;
    const pendingChanges = await this.registry.deferredVaultChanges();
    const waitsForRecipient = (change: Parameters<typeof routeChange>[0]): boolean => {
      const resolved = this.index.resolve(change.path);
      const source = change.type === 'rename' ? this.index.resolve(change.oldPath) : null;
      return [resolved, source].some((entry) => entry !== null &&
        (this.records.get(entry.rootId)?.restorePending || !this.held.get(entry.rootId)?.runtime.canHandleChanges()));
    };
    // A changed generation makes the rest of this snapshot stale: end the pass and take a fresh one.
    const stale = (): boolean => {
      if (generation === this.replayGeneration) return false;
      this.replayAgain = true;
      return true;
    };
    for (const [offset, pending] of pendingChanges.entries()) {
      if (stale()) return;
      let change = pending.change;
      if (this.adoptingChange(change)) continue;
      // A journal rebase can turn an already-applied rename into one whose ends match: nothing to deliver.
      if (change.type === 'rename' && change.oldPath === change.path) {
        await this.registry.completeVaultChange(pending.id);
        continue;
      }
      for (const later of pendingChanges.slice(offset + 1)) {
        if (later.change.type !== 'rename') continue;
        const from = later.change.oldPath.split('/');
        const parts = change.path.split('/');
        if (from.length <= parts.length && from.every((part, index) => nameKey(part) === nameKey(parts[index]!))) {
          change = { ...change, path: [later.change.path, ...parts.slice(from.length)].join('/') };
        }
      }
      // A failed restore can leave the destination absent even when its runtime is already accepting changes.
      if (waitsForRecipient(change)) continue;
      // Placement owns both disk moves and journal rebasing. An absence observed outside that queue can be
      // the old address of a move whose registry transaction has not committed yet.
      if (change.type !== 'delete' && !await this.adapter.pathExists(change.path)) {
        const dropped = await this.queuePlacement(async () => {
          const current = (await this.registry.deferredVaultChanges()).find((entry) => entry.id === pending.id);
          if (generation !== this.replayGeneration || current === undefined || current.change.type === 'delete'
            || this.adoptingChange(current.change) || waitsForRecipient(current.change)) return false;
          if (await this.adapter.pathExists(current.change.path) || generation !== this.replayGeneration) return false;
          await this.registry.completeVaultChange(current.id);
          return true;
        });
        if (!dropped) return;
        continue;
      }
      // Failed root startup must not acknowledge its journal entries as local.
      if (stale()) return;
      if (waitsForRecipient(change)) continue;
      // A placement that committed while routing waited leaves the entry for a fresh snapshot (it was not routed).
      if (!await this.routeVaultChange(change, true, generation)) {
        this.replayAgain = true;
        return;
      }
      // Routed means delivered, even when the route's own boundary move rebased this entry or bumped the generation.
      // Only a stopping engine leaves it: its delivery may not have become durable.
      if (this.lifecycle.signal.aborted) return;
      await this.registry.completeVaultChange(pending.id);
      if (stale()) return;
    }
  }

  private adoptingChange(change: Parameters<typeof routeChange>[0]): boolean {
    return [...this.records.values()].some((record) => (record.adoptionNeeded || this.adoptingRoots.has(record.rootId)) &&
      [change.path, ...(change.type === 'rename' ? [change.oldPath] : [])].some((path) =>
        nameKey(path) === nameKey(record.path) || nameKey(path).startsWith(`${nameKey(record.path)}/`)));
  }

  private async refreshIndex(): Promise<void> {
    this.index = await this.buildIndex(this.records);
  }

  private async buildIndex(records: ReadonlyMap<string, RootRecord>): Promise<PlacementIndex> {
    await this.livePlacements.refresh();
    const localItems = new Map<string, readonly string[]>();
    await Promise.all([...records.keys()].map(async (rootId) => {
      localItems.set(rootId, await this.registry.localItems(rootId));
    }));
    return new PlacementIndex([...records.values()], localItems, this.adapter.configDir, await this.registry.localPaths(),
      (rootId) => {
        const node = this.fileNodes.get(rootId);
        if (node === undefined) return null;
        return { id: node.id, path: this.runtime(rootId)?.trackedPath(node.id) ?? node.path };
      }, await this.registry.pendingLocalItems(), await this.registry.includePaths(),
      (path, candidate) => this.livePlacements.excludes(path, candidate));
  }

  private translateStatus(rootId: string, status: SyncStatus): SyncStatus {
    const path = (relative: string): string => this.toVault(rootId, relative);
    return {
      ...status,
      notSynced: status.notSynced.map(path),
      documentFailures: status.documentFailures.map((failure) => ({ ...failure, path: path(failure.path) })),
      files: {
        ...status.files,
        transfer: status.files.transfer === null ? null : { ...status.files.transfer, path: path(status.files.transfer.path) },
        placeholders: status.files.placeholders.map((file) => ({ ...file, path: path(file.path) })),
        incoming: status.files.incoming.map((file) => ({ ...file, path: path(file.path) })),
        tooLarge: status.files.tooLarge.map(path),
        quotaBlocked: status.files.quotaBlocked === null ? null : {
          ...status.files.quotaBlocked,
          ...(status.files.quotaBlocked.path === undefined ? {} : { path: path(status.files.quotaBlocked.path) }),
        },
      },
    };
  }

  private toVault(rootId: string, relative: string): string {
    try { return this.index.toVault(rootId, relative); }
    catch { return relative; }
  }

  private firstRuntime(): RootRuntime | null {
    return this.held.values().next().value?.runtime ?? null;
  }

  private runtimeForNodeNow(nodeId: string): RootRuntime | null {
    for (const { runtime } of this.held.values()) if (runtime.containsNodeNow(nodeId)) return runtime;
    return null;
  }

  private async runtimeForNode(nodeId: string): Promise<RootRuntime | null> {
    const current = this.runtimeForNodeNow(nodeId);
    if (current !== null) return current;
    for (const { runtime } of this.held.values()) if (await runtime.containsNode(nodeId)) return runtime;
    return null;
  }

  private async requiredRuntimeForNode(nodeId: string): Promise<RootRuntime> {
    const runtime = await this.runtimeForNode(nodeId);
    if (runtime === null) throw new Error(this.idleState === 'signed-out'
      ? 'Sync engine is not running' : 'Node is not held by this sync engine');
    return runtime;
  }

  private emitStatus(): void {
    for (const listener of this.listeners) listener();
  }
}

function rootRecord(binding: Binding, storeName: string, state: RootRecord['state'] = 'active'): RootRecord {
  return {
    rootId: binding.vaultId,
    name: binding.vaultName,
    kind: 'folder',
    role: binding.role ?? 'owner',
    ownerName: binding.ownerName ?? '',
    storeName,
    path: '',
    state,
  };
}

function aggregateStatus(statuses: SyncStatus[]): SyncStatus {
  if (statuses.length === 0) return emptySyncStatus();
  const stateOrder: SyncStatus['state'][] = ['error', 'signed-out', 'starting', 'live', 'offline', 'off'];
  const state = stateOrder.find((candidate) => statuses.some((status) => status.state === candidate)) ?? 'off';
  const transfers = statuses.flatMap((status) => status.files.transfer === null ? [] : [status.files.transfer]);
  return {
    state,
    queued: statuses.reduce((total, status) => total + status.queued, 0),
    notUploaded: statuses.reduce((total, status) => total + status.notUploaded, 0),
    notSynced: statuses.flatMap((status) => status.notSynced).sort(),
    pendingDocumentUpdates: statuses.reduce((total, status) => total + status.pendingDocumentUpdates, 0),
    documentFailures: statuses.flatMap((status) => status.documentFailures),
    files: {
      transfer: transfers[0] ?? null,
      queued: statuses.reduce((total, status) => total + status.files.queued, 0),
      placeholders: statuses.flatMap((status) => status.files.placeholders),
      incoming: statuses.flatMap((status) => status.files.incoming),
      tooLarge: statuses.flatMap((status) => status.files.tooLarge).sort(),
      storage: statuses.map((status) => status.files.storage).find((storage) => storage !== null) ?? null,
      quotaBlocked: statuses.map((status) => status.files.quotaBlocked).find((blocked) => blocked !== null) ?? null,
      maxFileBytes: Math.max(...statuses.map((status) => status.files.maxFileBytes)),
    },
    filesSummary: statuses.map((status) => status.filesSummary).find((summary) => summary !== null) ?? null,
    ...(statuses.find((status) => status.lastError !== undefined)?.lastError === undefined ? {} : {
      lastError: statuses.find((status) => status.lastError !== undefined)!.lastError!,
    }),
  };
}

function emptySyncStatus(): SyncStatus {
  return {
    state: 'off',
    queued: 0,
    notUploaded: 0,
    notSynced: [],
    pendingDocumentUpdates: 0,
    documentFailures: [],
    files: {
      transfer: null,
      queued: 0,
      placeholders: [],
      incoming: [],
      tooLarge: [],
      storage: null,
      quotaBlocked: null,
      maxFileBytes: 268_435_456,
    },
    filesSummary: null,
  };
}

function feedHubUrl(serviceUrl: string): string {
  const url = new URL(serviceUrl);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  else throw new Error('The sync service URL must use HTTP or HTTPS');
  const root = url.pathname.replace(/\/+$/, '');
  url.pathname = `${root}/v2/feed/ws`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function nestedLoss(intent: CleanupIntent, path: string): boolean {
  return intent.roots.some((root) => root.path !== path && containsPath(root.path, path));
}

function pathContains(parent: string, child: string): boolean {
  const path = child.split('/');
  return parent.split('/').every((part, index) => nameKey(part) === nameKey(path[index] ?? ''));
}
