import type { CheckAccess } from './access';
import { applyTextDiff, newId, TEXT_KEY } from '@akashic-records/sync-shared';
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { type Awareness } from 'y-protocols/awareness';
import diff from 'fast-diff';
import * as Y from 'yjs';

import type { VaultAdapter } from './adapter';
import { PassCache, type PassApi } from './passes';
import type { LocalNode, LocalStore } from './store';
import { ownedTreeNodes, type DocHooks } from './tree';
import type { RoleGate } from './roleGate';

const LOCAL_RELAY = Symbol('akashic-local-relay');
const REMOTE_RELAY = Symbol('akashic-remote-relay');
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
type RetryTimer = number | object;

interface CloseSignal {
  type: 'akashic-close';
  code: 4403 | 4408;
  reason: 'access-revoked' | 'pass-expired';
}

interface SyncWaiter {
  resolve(): void;
  reject(error: Error): void;
}

interface DurabilityWaiter extends SyncWaiter {
  target: number;
}

interface PendingUpdate {
  sequence: number;
  update: Uint8Array;
  /** Only locally authored updates need an acknowledgement. */
  uploadId?: string;
}

export type NoteStateKind =
  | 'inactive'
  | 'connecting'
  | 'live'
  | 'once'
  | 'renewing'
  | 'renewal_retry'
  | 'persistence_retry'
  | 'revoked';

export interface NoteState {
  kind: NoteStateKind;
  error: string | null;
}

export interface DocumentFailure {
  nodeId: string;
  kind: 'persistence' | 'renewal' | 'revoked';
  error: string;
}

export interface DocumentStatusSummary {
  failures: DocumentFailure[];
  pendingUpdates: number;
}

interface ManagedDoc {
  nodeId: string;
  document: Y.Doc;
  networkDocument: Y.Doc;
  diskDocument: Y.Doc;
  handoverBaseline: Uint8Array | undefined;
  /** Texts the file may still hold while the disk baseline describes newer editor text (`fileBehind`). */
  fileBehindTexts: Set<string>;
  needsServerDiskBaseline: boolean;
  provider: HocuspocusProvider | null;
  lifecycleTail: Promise<void>;
  lifecycleQueued: number;
  once: Promise<void> | null;
  onceActive: boolean;
  replaying: boolean;
  releaseRequested: boolean;
  releaseRetryTimer: RetryTimer | null;
  pendingUpdates: PendingUpdate[];
  nextUpdateSequence: number;
  durableSequence: number;
  persistenceRunning: boolean;
  persistenceError: Error | null;
  persistenceRetryTimer: RetryTimer | null;
  persistenceRetryMs: number;
  durabilityWaiters: Set<DurabilityWaiter>;
  renewalQueued: boolean;
  renewalRetryTimer: RetryTimer | null;
  renewalRetryMs: number;
  status: NoteState;
  cancelPassWait?: (error: Error) => void;
  syncWaiters: Set<SyncWaiter>;
  settledWaiters: Set<() => void>;
  onDocumentUpdate: (update: Uint8Array, origin: unknown) => void;
  onNetworkUpdate: (update: Uint8Array, origin: unknown) => void;
}

export interface DocManagerDeps {
  onNoteDocument?: (path: string, nodeId: string, doc: Y.Doc) => void;
  checkAccess?: CheckAccess;
  roleGate?: RoleGate;
  api: PassApi;
  store: LocalStore;
  adapter: VaultAdapter;
  syncUrl: string;
  createSocket: (url: string) => HocuspocusProviderWebsocket;
  /** Engine-owned socket shared by every root runtime. This manager never destroys it. */
  socket?: HocuspocusProviderWebsocket | (() => HocuspocusProviderWebsocket);
  now: () => number;
  onStatusChange?: () => void;
  /** A note's provider (and so its Awareness) was replaced; open editors must rebind to it. */
  onAwarenessChange?: (nodeId: string) => void;
  retryScheduler?: {
    set(callback: () => void, delay: number): RetryTimer;
    clear(timer: RetryTimer): void;
  };
}

/** Owns local Yjs state and multiplexes live documents over one provider socket. */
/** Older file states a marker remembers; Obsidian saves an open note every few seconds. */
const FILE_BEHIND_LIMIT = 32;

export class DocManager implements DocHooks {
  private readonly onNoteDocument: DocManagerDeps['onNoteDocument'];
  private readonly checkAccess?: CheckAccess;
  private readonly roleGate: RoleGate | undefined;
  private readonly store: LocalStore;
  private readonly adapter: VaultAdapter;
  private readonly syncUrl: string;
  private readonly createSocket: (url: string) => HocuspocusProviderWebsocket;
  private readonly sharedSocketSource: (() => HocuspocusProviderWebsocket) | null;
  private readonly ownsSocket: boolean;
  private readonly passes: PassCache;
  private readonly retryScheduler: NonNullable<DocManagerDeps['retryScheduler']>;
  private readonly onStatusChange: () => void;
  private readonly onAwarenessChange: (nodeId: string) => void;
  private readonly states = new Map<string, ManagedDoc>();
  private readonly ingestedHandovers = new Map<string, Uint8Array>();
  private readonly loading = new Map<string, Promise<ManagedDoc>>();
  private readonly liveRequests = new Set<string>();
  private readonly revokedNodeIds = new Set<string>();
  private readonly retired = new Set<string>();
  private readonly uploads = new Map<string, { uploadId: string; closedText?: string }>();
  private readonly diskChanges = new Map<string, { text: string; snapshot: boolean }>();
  private readonly legacy = new Set<string>();
  private readonly checkpoints = new Map<string, Promise<void>>();
  private readonly failedCheckpoints = new Map<string, string>();
  private readonly retries = new Map<string, Promise<void>>();
  private readonly retryTimers = new Map<string, RetryTimer>();
  private readonly retryDelays = new Map<string, number>();
  private networkPaused = false;
  private readonly startup: Promise<void>;
  private socket: HocuspocusProviderWebsocket | null;
  private observedSocket: HocuspocusProviderWebsocket | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  isOpenInEditor: (nodeId: string) => boolean = () => false;

  constructor(deps: DocManagerDeps) {
    this.onNoteDocument = deps.onNoteDocument;
    this.checkAccess = deps.checkAccess;
    this.roleGate = deps.roleGate;
    this.store = deps.store;
    this.adapter = deps.adapter;
    this.syncUrl = deps.syncUrl;
    this.createSocket = deps.createSocket;
    this.sharedSocketSource = typeof deps.socket === 'function' ? deps.socket : null;
    this.socket = typeof deps.socket === 'function' ? null : deps.socket ?? null;
    this.ownsSocket = deps.socket === undefined;
    this.passes = new PassCache(deps.api, deps.now);
    this.onStatusChange = deps.onStatusChange ?? (() => undefined);
    this.onAwarenessChange = deps.onAwarenessChange ?? (() => undefined);
    this.retryScheduler = deps.retryScheduler ?? {
      set: (callback, delay) => window.setTimeout(callback, delay),
      clear: (timer) => { if (typeof timer === 'number') window.clearTimeout(timer); },
    };
    this.startup = Promise.resolve().then(() => this.reconcileStartup());
    void this.retryPendingNotes().catch(() => undefined);
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    this.ensureActive();
    if (mode === 'live') {
      this.liveRequests.add(nodeId);
      // Promote a closed-note replay even if its upload is still awaiting acknowledgement.
      const loaded = this.states.get(nodeId);
      if (loaded?.replaying) this.resolveSettledWaiters(loaded);
    }
    await this.ready(nodeId);
    this.ensureActive();
    const state = await this.stateForAttachment(nodeId);
    this.ensureActive();
    if (mode === 'live') {
      await this.enqueueLifecycle(state, async () => {
        if (!this.liveRequests.has(nodeId)) {
          state.releaseRequested = true;
          await this.releaseState(state);
          return;
        }
        if (this.isRevoked(nodeId)) return;
        this.setStatus(state, 'connecting');
        await this.connect(state);
        if (this.isRevoked(nodeId)) return;
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
        this.setStatus(state, 'live');
      });
      return state.document;
    }

    await this.runOnce(state, true);
    if (state.replaying) await this.retries.get(nodeId);
    return state.document;
  }

  detach(nodeId: string): void {
    this.liveRequests.delete(nodeId);
    const loaded = this.states.get(nodeId);
    const pending = loaded === undefined ? this.loading.get(nodeId) : Promise.resolve(loaded);
    if (pending === undefined) return;
    void pending.then((state) => {
      state.releaseRequested = true;
      return this.enqueueLifecycle(state, () => this.releaseState(state));
    }).catch((error: unknown) => {
      const state = this.states.get(nodeId);
      if (state === undefined) return;
      this.setStatus(state, 'persistence_retry', asError(error));
      this.scheduleReleaseRetry(state);
    });
  }

  ydoc(nodeId: string): Y.Doc | null {
    return this.states.get(nodeId)?.document ?? null;
  }

  awareness(nodeId: string): Awareness | null {
    return this.states.get(nodeId)?.provider?.awareness ?? null;
  }

  getNoteState(nodeId: string): NoteState | null {
    const status = this.states.get(nodeId)?.status;
    return status === undefined ? null : { ...status };
  }

  getStatusSummary(): DocumentStatusSummary {
    const failures: DocumentFailure[] = [];
    let pendingUpdates = 0;
    for (const state of this.states.values()) {
      pendingUpdates += state.pendingUpdates.length;
      const failureKind = state.status.kind === 'persistence_retry' ? 'persistence'
        : state.status.kind === 'renewal_retry' ? 'renewal'
          : state.status.kind === 'revoked' ? 'revoked' : null;
      if (failureKind !== null) failures.push({
        nodeId: state.nodeId,
        kind: failureKind,
        error: state.status.error ?? 'Document synchronization failed',
      });
    }
    failures.sort((left, right) => left.nodeId.localeCompare(right.nodeId));
    return { failures, pendingUpdates };
  }

  pendingNoteIds(): ReadonlySet<string> {
    const ids = new Set([...this.uploads.keys(), ...this.diskChanges.keys()]);
    for (const [id, state] of this.states) {
      if (state.pendingUpdates.some((update) => update.uploadId !== undefined)) ids.add(id);
    }
    return ids;
  }

  pendingAccessText(): ReadonlyMap<string, string> {
    const texts = new Map<string, string>();
    for (const id of this.pendingNoteIds()) {
      const state = this.states.get(id);
      const disk = this.diskChanges.get(id);
      const text = disk && !state?.pendingUpdates.some((update) => update.uploadId !== undefined)
        ? disk.text : state?.document.getText(TEXT_KEY).toJSON() ?? this.uploads.get(id)?.closedText;
      if (text !== undefined) texts.set(id, text);
    }
    return texts;
  }

  /** Omit text for a vault event: its file is read only after earlier document work has finished. */
  async ingestDisk(nodeId: string, text?: string, baseline?: Y.Doc): Promise<void> {
    this.ensureActive();
    await this.ready(nodeId);
    this.ensureActive();
    if (baseline !== undefined && text !== undefined) {
      const node = await this.note(nodeId);
      if (node === null) return;
      const state = await this.state(nodeId);
      await this.enqueueLifecycle(state, async () => {
        if (await this.preserveViewerText(state, node, text)) return;
        // Startup may have ingested a save while this editor was detached.
        const ingested = this.ingestedHandovers.get(nodeId);
        if (ingested !== undefined) {
          Y.applyUpdate(baseline, ingested);
          this.ingestedHandovers.delete(nodeId);
        }
        // The editor snapshot already contains its pre-handover edits. Diff
        // against their Yjs identities, not the older on-disk baseline.
        applyTextDiff(baseline.getText(TEXT_KEY), text, 'editor');
        Y.applyUpdate(state.document, Y.encodeStateAsUpdate(baseline), 'editor');
        await this.awaitDurable(state);
      });
      return;
    }
    try {
      await this.ingestDiskAfterStartup(nodeId, text);
    } finally {
      this.scheduleRetry(nodeId);
    }
  }

  async writeBack(nodeId: string): Promise<void> {
    this.ensureActive();
    await this.ready(nodeId);
    this.ensureActive();
    const state = await this.state(nodeId);
    this.ensureActive();
    await this.enqueueLifecycle(state, () => this.performWriteBack(state));
  }

  /** Viewer restores can use the last durable server state while the transport is offline. */
  async restoreSynced(nodeId: string): Promise<void> {
    this.ensureActive();
    await this.ready(nodeId);
    const state = await this.state(nodeId);
    await this.enqueueLifecycle(state, async () => {
      if (state.needsServerDiskBaseline) {
        await this.connect(state);
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
      }
      await this.performWriteBack(state, undefined, true);
    });
  }

  async noteCreatedLocally(nodeId: string): Promise<void> {
    this.ensureActive();
    await this.ready(nodeId);
    this.ensureActive();
    const node = await this.note(nodeId);
    if (node === null || await this.adapter.stat(node.path) === null) return;
    const state = await this.state(nodeId);
    this.ensureActive();
    await this.enqueueLifecycle(state, async () => {
      if ((await this.store.updates(nodeId)).length > 0) return;
      const current = await this.note(nodeId);
      if (current === null || await this.adapter.stat(current.path) === null) return;
      const text = await this.adapter.readText(current.path);
      if (this.isStaleFile(state, text) || current.fileBehind?.includes(await sha256(text))) return;
      if (await this.preserveViewerText(state, current, text)) return;
      this.applyDiskText(state, text);
      await this.awaitDurable(state);
      await this.compactStable(state);
      const latest = await this.note(nodeId);
      if (latest !== null) await this.store.mutate({
        putNodes: [{ ...latest, diskBaseline: Y.encodeStateAsUpdate(state.document), fileBehind: undefined }],
      });
      state.fileBehindTexts.clear();
    });
  }

  async noteChangedRemotely(nodeIds: string[]): Promise<void> {
    this.ensureActive();
    await this.startup;
    this.ensureActive();
    await Promise.all([...new Set(nodeIds)].map(async (nodeId) => {
      await this.ready(nodeId);
      const node = await this.note(nodeId);
      if (node === null || await this.adapter.stat(node.path) === null) return;
      this.retired.delete(nodeId);
      if (this.isRevoked(nodeId)) {
        const grants = await this.passes.refresh([nodeId]);
        if (!grants.has(nodeId)) throw new Error('Document access has not been restored');
        this.revokedNodeIds.delete(nodeId);
        const state = this.states.get(nodeId);
        if (state !== undefined && state.status.kind === 'revoked') this.setStatus(state, 'inactive');
      }
      let state = await this.stateForAttachment(nodeId);
      while (state.once !== null) {
        await state.once;
        state = await this.stateForAttachment(nodeId);
      }
      await this.runOnce(state, false);
      if (this.isRevoked(nodeId)) throw new Error('Document access was revoked during restoration');
    }));
  }

  async upload(nodeId: string): Promise<void> {
    const node = await this.note(nodeId);
    if (node === null || await this.adapter.stat(node.path) === null) return;
    await this.attach(nodeId, 'once');
  }

  /** Synchronously cancels stale network waits. Durable update persistence keeps running. */
  resetNetwork(nodeIds: Iterable<string> = this.liveRequests): void {
    this.networkPaused = true;
    this.cancelRetries();
    const error = new Error('Document transport was reset');
    for (const nodeId of nodeIds) this.passes.invalidate(nodeId);
    for (const state of this.states.values()) {
      this.cancelRenewal(state);
      this.rejectSyncWaiters(state, error);
      if (state.provider !== null) this.destroyProvider(state, state.provider);
    }
    if (this.ownsSocket) {
      const socket = this.socket;
      this.socket = null;
      socket?.destroy();
    } else this.socket = null;
  }

  async resume(nodeIds: Iterable<string>): Promise<void> {
    this.ensureActive();
    await this.startup;
    this.networkPaused = false;
    void this.retryPendingNotes().catch(() => undefined);
    const requested = [...new Set(nodeIds)];
    const grants = await this.passes.refresh(requested);
    await Promise.all(requested.map(async (nodeId) => {
      if (!grants.has(nodeId)) {
        const loaded = this.states.get(nodeId);
        if (loaded !== undefined) this.revokeState(loaded);
        else this.revokedNodeIds.add(nodeId);
        return;
      }
      this.revokedNodeIds.delete(nodeId);
      const state = await this.stateForAttachment(nodeId);
      await this.enqueueLifecycle(state, async () => {
        this.setStatus(state, 'connecting');
        await this.connect(state);
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
        this.setStatus(state, 'live');
      });
    }));
  }

  async noteRemoved(nodeId: string): Promise<void> {
    this.ensureActive();
    this.retire(nodeId);
    await this.startup;
    this.ensureActive();
    this.liveRequests.delete(nodeId);
    this.ingestedHandovers.delete(nodeId);
    await this.loading.get(nodeId);
    await this.checkpoints.get(nodeId);
    const state = this.states.get(nodeId);
    if (state === undefined) {
      await this.store.deleteDoc(nodeId);
      this.forgetPending(nodeId);
      return;
    }
    await this.enqueueLifecycle(state, async () => {
      state.releaseRequested = true;
      this.cancelStateTimers(state);
      this.rejectSyncWaiters(state, new Error('Document was removed'));
      if (state.provider !== null) this.destroyProvider(state, state.provider);
      await this.awaitDurable(state);
      await this.store.deleteDoc(nodeId);
      this.unloadState(state);
      this.forgetPending(nodeId);
    });
  }

  /** Retire providers without the deletion hook: their durable Yjs log belongs
   * to the destination, including edits whose relay acknowledgement is pending. */
  async handOver(nodeIds: readonly string[]): Promise<void> {
    for (const id of nodeIds) this.retire(id);
    // Capture before the engine detaches editors. Their next save includes these
    // identities even when the last acknowledged disk value predates the typing.
    const baselines = new Map(nodeIds.flatMap((id) => {
      const state = this.states.get(id);
      return state && this.liveRequests.has(id) ? [[id, Y.encodeStateAsUpdate(state.document)] as const] : [];
    }));
    await this.startup;
    for (const nodeId of nodeIds) {
      const baseline = baselines.get(nodeId);
      if (baseline !== undefined) {
        const node = (await this.store.nodes()).find((node) => node.id === nodeId);
        if (node !== undefined) await this.store.mutate({ putNodes: [{ ...node, handoverBaseline: baseline }] });
      }
      this.liveRequests.delete(nodeId);
      await this.loading.get(nodeId);
      await this.checkpoints.get(nodeId);
      const state = this.states.get(nodeId);
      if (state !== undefined) {
        state.releaseRequested = true;
        this.cancelStateTimers(state);
        await this.enqueueLifecycle(state, async () => {
          await this.awaitDurable(state);
          this.unloadState(state);
        });
      }
      this.forgetPending(nodeId);
    }
  }

  /** Capture editor memory before teardown; persistence may still be retrying. */
  accessSnapshots(): Map<string, string> {
    return new Map([...this.states].map(([id, state]) => [id, state.document.getText(TEXT_KEY).toJSON()]));
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== null) return this.disposePromise;
    this.disposed = true;
    this.cancelRetries();
    this.disposePromise = this.teardown();
    return this.disposePromise;
  }

  private async teardown(): Promise<void> {
    this.liveRequests.clear();
    try {
      this.prepareStatesForDisposal();
      await this.startup.catch(() => undefined);
      while (this.loading.size > 0) {
        await Promise.allSettled([...this.loading.values()]);
        this.prepareStatesForDisposal();
      }
      const releases = [...this.states.values()].map((state) => {
        state.releaseRequested = true;
        return this.enqueueLifecycle(state, () => this.releaseState(state, true));
      });
      await Promise.allSettled(releases);
      await Promise.all(this.checkpoints.values());
    } finally {
      this.ingestedHandovers.clear();
      try {
        this.prepareStatesForDisposal();
        for (const state of [...this.states.values()]) this.unloadState(state);
      } finally {
        const socket = this.socket;
        this.socket = null;
        if (this.ownsSocket) socket?.destroy();
      }
    }
  }

  private prepareStatesForDisposal(): void {
    for (const state of this.states.values()) {
      state.releaseRequested = true;
      this.cancelRenewal(state);
      this.rejectSyncWaiters(state, new Error('Document manager is disposed'));
      if (state.provider !== null) this.destroyProvider(state, state.provider);
    }
  }

  private async reconcileStartup(): Promise<void> {
    const nodes = ownedTreeNodes(await this.store.nodes()).filter((node) => node.kind === 'note');
    const uploads = new Map((await this.store.noteUploads()).map(({ nodeId, uploadId }) => [nodeId, uploadId]));
    const incoming = new Set((await this.store.pendingHooks())
      .filter((hook) => hook.kind === 'noteChangedRemotely').map((hook) => hook.nodeId));
    const viewer = this.roleGate?.role() === 'viewer';
    const reconcile: string[] = [];
    // Finish the whole inventory before any note waits on the transport. Metadata alone
    // misses same-size edits and a log alone says nothing about who wrote it.
    for (const node of nodes) {
      const id = node.id;
      if (this.disposed) return;
      if (this.retired.has(id)) continue;
      const uploadId = uploads.get(id);
      const updates = viewer ? [] : await this.store.updates(id);
      if (!viewer && uploadId !== undefined) {
        this.uploads.set(id, { uploadId, closedText: cachedText(updates) });
      } else if (updates.length > 0) {
        this.legacy.add(id);
      }
      const stats = await this.adapter.stat(node.path);
      if (stats === null || this.retired.has(id)) continue;
      // A fresh placeholder or create with no known baseline belongs to its tree hook.
      if (node.syncedSha256 === null && node.diskBaseline === undefined
        && stats.mtime === node.mtime && stats.size === node.size) continue;
      let text: string;
      try {
        text = await this.adapter.readText(node.path);
      } catch (error) {
        if (!await this.adapter.pathExists(node.path)) continue;
        throw error;
      }
      const hash = await sha256(text);
      if (node.syncedSha256 === hash || node.fileBehind?.includes(hash)) continue;
      if (incoming.has(id) && (node.diskBaseline ? cachedText([node.diskBaseline]) === text : text === '')) continue;
      if (node.syncedSha256 === null && node.diskBaseline && stats.mtime === node.mtime && stats.size === node.size
        && cachedText([node.diskBaseline]) === text) continue;
      // A write-back may have reached the file before its receipt. Repair that
      // baseline without briefly labelling the received text as a local edit.
      const matchesCache = updates.length > 0 && (this.uploads.get(id)?.closedText ?? cachedText(updates)) === text;
      if (viewer || matchesCache) reconcile.push(id);
      else this.diskChanges.set(id, { text, snapshot: false });
    }
    if (this.uploads.size || this.diskChanges.size) this.onStatusChange();
    for (const id of reconcile) await this.ingestDiskAfterStartup(id);
  }

  private async ready(nodeId: string): Promise<void> {
    await this.startup;
    if (this.diskChanges.has(nodeId)) await this.retryNote(nodeId);
  }

  /** Replays closed notes in bounded batches. A live provider owns its own exchanges. */
  async retryPendingNotes(): Promise<void> {
    await this.startup;
    const ids = new Set([...this.pendingNoteIds(), ...this.legacy]).values();
    const worker = async () => {
      for (const id of ids) {
        if (this.disposed || this.networkPaused) return;
        await this.retryNote(id).catch(() => undefined);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  }

  private canRetry(id: string): boolean {
    return !this.disposed && !this.networkPaused && !this.retired.has(id) && !this.isRevoked(id)
      && this.roleGate?.role() !== 'viewer';
  }

  private retryNote(id: string): Promise<void> {
    const current = this.retries.get(id);
    if (current) return current;
    if (!this.canRetry(id)) return Promise.resolve();
    this.cancelRetry(id);
    const job = this.retryNoteNow(id).finally(() => {
      this.retries.delete(id);
      this.scheduleRetry(id);
    });
    this.retries.set(id, job);
    return job;
  }

  private async retryNoteNow(id: string): Promise<void> {
    const failed = this.failedCheckpoints.get(id);
    if (failed !== undefined) await this.checkpoint(id, failed);
    if (!this.canRetry(id)) return;
    const disk = this.diskChanges.get(id);
    if (disk !== undefined) await this.ingestDiskAfterStartup(id, disk.snapshot ? disk.text : undefined);
    if (this.liveRequests.has(id) || this.failedCheckpoints.has(id)
      || !this.uploads.has(id) && !this.legacy.has(id)) return;
    const node = await this.note(id);
    if (!node || await this.adapter.stat(node.path) === null || !this.canRetry(id)) return;
    const state = await this.stateForAttachment(id);
    if (!this.canRetry(id) || this.liveRequests.has(id)) return;
    // Keep the provider alive for its reply without blocking a tree hook or an
    // editor attaching to the same lifecycle during adoption.
    state.replaying = true;
    try {
      await this.runOnce(state, false);
      if (!this.liveRequests.has(id)) await this.waitUntilSettled(state);
    } finally {
      state.replaying = false;
      if (!this.liveRequests.has(id)) await this.enqueueLifecycle(state, () => this.releaseState(state));
    }
  }

  private scheduleRetry(id: string): void {
    if (!this.canRetry(id) || this.retries.has(id)) return;
    if (!this.failedCheckpoints.has(id) && !this.diskChanges.has(id)
      && (this.liveRequests.has(id) || !this.uploads.has(id) && !this.legacy.has(id))) {
      this.cancelRetry(id);
      this.retryDelays.delete(id);
      return;
    }
    if (this.retryTimers.has(id)) return;
    const delay = this.retryDelays.get(id) ?? INITIAL_RETRY_MS;
    this.retryDelays.set(id, Math.min(MAX_RETRY_MS, delay * 2));
    this.retryTimers.set(id, this.retryScheduler.set(() => {
      this.retryTimers.delete(id);
      void this.retryNote(id).catch(() => undefined);
    }, delay));
  }

  private cancelRetry(id: string): void {
    const timer = this.retryTimers.get(id);
    if (timer !== undefined) this.retryScheduler.clear(timer);
    this.retryTimers.delete(id);
  }

  private cancelRetries(): void {
    for (const id of this.retryTimers.keys()) this.cancelRetry(id);
  }

  private retire(id: string): void {
    this.retired.add(id);
    this.cancelRetry(id);
    const state = this.states.get(id);
    if (state) {
      this.rejectSyncWaiters(state, new Error('Document ownership changed'));
      if (state.provider) this.destroyProvider(state, state.provider);
    }
  }

  private forgetPending(id: string): void {
    this.uploads.delete(id);
    this.diskChanges.delete(id);
    this.failedCheckpoints.delete(id);
    this.legacy.delete(id);
    this.retryDelays.delete(id);
    this.onStatusChange();
  }

  private async ingestDiskAfterStartup(nodeId: string, snapshot?: string): Promise<void> {
    const snapshotHash = snapshot === undefined ? undefined : await sha256(snapshot);
    const node = await this.note(nodeId);
    if (node === null) return;
    // Avoid loading an unchanged note. This preliminary read is never used to mutate a document. A marked note
    // still needs the lifecycle: a file that caught up must clear its marker.
    if (node.fileBehind === undefined
      && node.syncedSha256 === (snapshotHash ?? await sha256(await this.adapter.readText(node.path)))) {
      this.clearDiskChange(nodeId);
      return;
    }
    const state = await this.state(nodeId);
    await this.enqueueLifecycle(state, async () => {
      let recoveredRevocation = false;
      const currentNode = await this.note(nodeId);
      if (currentNode === null) return;
      // Read and consume disk text under the same lifecycle as write-back and its baseline update.
      // A value captured before startup or queued work may describe the file before our own merged write.
      const text = snapshot ?? await this.adapter.readText(currentNode.path);
      const hash = snapshotHash ?? await sha256(text);
      const previousBaseline = state.diskDocument.getText(TEXT_KEY).toJSON();
      // The file has not caught up with text already held here: it carries no edit. Unless the editor still owns
      // the file, write-back brings it level (and clears the marker).
      if (this.isStaleFile(state, text) || currentNode.fileBehind?.includes(hash)) {
        this.clearDiskChange(nodeId);
        state.fileBehindTexts.add(text);
        if (snapshot === undefined) await this.performWriteBack(state);
        return;
      }
      if (currentNode.syncedSha256 === hash) {
        this.clearDiskChange(nodeId);
        // The file caught up with the baseline: nothing is behind any more.
        if (currentNode.fileBehind !== undefined && text === previousBaseline) await this.clearFileBehind(state, currentNode);
        return;
      }
      // An editor snapshot is not the file: record what the file actually holds alongside the baseline.
      const fileText = snapshot === undefined ? text : await this.readFileOrNull(currentNode.path);
      if (await this.preserveViewerText(state, currentNode, text)) return;
      if (!state.needsServerDiskBaseline
        && await this.acknowledgeMatchingDisk(state, currentNode, text, hash, fileText, previousBaseline)) {
        this.clearDiskChange(nodeId);
        return;
      }
      this.diskChanges.set(nodeId, { text, snapshot: snapshot !== undefined });
      this.onStatusChange();
      const ingest = async () => {
        await this.ingestHandover(state, text);
        this.applyDiskText(state, text);
        // A new generation is now visible even if its append is still pending.
        this.clearDiskChange(nodeId);
        await this.awaitDurable(state);
        await this.persistIngestBaseline(state, text, fileText, previousBaseline);
      };
      if (this.isRevoked(nodeId)) {
        if (!await this.refreshRevocation(nodeId)) return ingest();
        recoveredRevocation = true;
      }

      state.onceActive = true;
      let complete = false;
      try {
        this.setStatus(state, 'connecting');
        await this.connect(state);
        if (this.isRevoked(nodeId)) return await ingest();
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
        await ingest();
        if (!recoveredRevocation) await this.waitUntilSettled(state);
        if (this.disposed || this.networkPaused || this.retired.has(nodeId)) return;
        await this.performWriteBack(state);
        complete = true;
      } finally {
        state.onceActive = false;
      }
      if (complete && !this.liveRequests.has(nodeId)) {
        state.releaseRequested = true;
        await this.releaseState(state);
      } else if (this.liveRequests.has(nodeId)) {
        this.setStatus(state, 'live');
      }
    });
  }

  private clearDiskChange(id: string): void {
    if (this.diskChanges.delete(id)) this.onStatusChange();
  }

  /** Records an Obsidian save of the already-live editor value without creating a second Yjs edit. */
  private async acknowledgeMatchingDisk(
    state: ManagedDoc,
    node: LocalNode,
    text: string,
    hash: string,
    fileText: string | null,
    previousBaseline: string,
  ): Promise<boolean> {
    while (state.document.getText(TEXT_KEY).toJSON() === text) {
      const sequence = state.nextUpdateSequence;
      await this.awaitDurable(state, sequence);
      if (sequence !== state.nextUpdateSequence) continue;
      if (state.document.getText(TEXT_KEY).toJSON() !== text) return false;
      const diskState = Y.encodeStateAsUpdate(state.document);
      const stats = await this.adapter.stat(node.path);
      const latest = await this.note(node.id);
      if (stats === null || latest === null || !sameNode(node, latest)) return false;
      const fileBehind = await this.nextFileBehind(state, latest, text, fileText, previousBaseline);
      await this.store.mutate({
        putNodes: [{
          ...latest,
          syncedSha256: hash,
          mtime: stats.mtime,
          size: stats.size,
          diskBaseline: diskState,
          handoverBaseline: undefined,
          fileBehind,
        }],
      });
      this.resetDiskDocument(state, diskState);
      state.needsServerDiskBaseline = false;
      return true;
    }
    return false;
  }

  private async runOnce(state: ManagedDoc, waitForSettlement: boolean): Promise<void> {
    if (state.once === null) {
      const once = this.enqueueLifecycle(state, () => this.finishOnce(state, waitForSettlement));
      state.once = once;
      void once.then(
        () => { if (state.once === once) state.once = null; },
        () => { if (state.once === once) state.once = null; },
      );
    }
    await state.once;
  }

  private async finishOnce(state: ManagedDoc, waitForSettlement: boolean): Promise<void> {
    state.onceActive = true;
    let complete = false;
    try {
      if (this.isRevoked(state.nodeId)) return;
      this.setStatus(state, 'connecting');
      await this.connect(state);
      if (this.isRevoked(state.nodeId)) return;
      await this.awaitDurable(state);
      await this.alignDiskBaseline(state);
      this.setStatus(state, this.liveRequests.has(state.nodeId) ? 'live' : 'once');
      if (waitForSettlement) await this.waitUntilSettled(state);
      if (this.disposed || this.networkPaused || this.retired.has(state.nodeId)) return;
      await this.performWriteBack(state);
      complete = true;
    } finally {
      state.onceActive = false;
      if (!this.liveRequests.has(state.nodeId)) {
        state.releaseRequested = true;
        await this.releaseState(state);
      } else if (complete && !this.isRevoked(state.nodeId)) {
        this.setStatus(state, 'live');
      }
    }
  }

  /** All asynchronous disk ingestion, including durable creation-hook replay, uses this policy. */
  private async preserveViewerText(state: ManagedDoc, node: LocalNode, text: string): Promise<boolean> {
    if (this.roleGate?.role() !== 'viewer') return false;
    let rescued: string | undefined;
    if (state.needsServerDiskBaseline || text !== state.document.getText(TEXT_KEY).toJSON()
      && text !== state.diskDocument.getText(TEXT_KEY).toJSON()) {
      await this.roleGate.rescue(node.path, text);
      rescued = text;
    }
    if (state.needsServerDiskBaseline) {
      await this.connect(state);
      await this.awaitDurable(state);
      await this.alignDiskBaseline(state);
    }
    await this.performWriteBack(state, rescued);
    return true;
  }

  private async performWriteBack(state: ManagedDoc, rescued?: string, restoring = false): Promise<void> {
    const editorOwnsDisk = () => !restoring && this.roleGate?.role() !== 'viewer' && this.isOpenInEditor(state.nodeId);
    if (editorOwnsDisk()) return;
    await this.awaitDurable(state);

    while (true) {
      const startedNode = await this.note(state.nodeId);
      if (startedNode === null || editorOwnsDisk()) return;
      await this.rememberStaleFile(state, startedNode);
      const writes: Array<{ output: string; state: Uint8Array }> = [];
      let skipped = false;
      let preserve: string | undefined;
      try {
        if (!restoring && this.roleGate?.role() !== 'viewer' && state.handoverBaseline !== undefined) {
          await this.ingestHandover(state, await this.adapter.readText(startedNode.path));
        }
        if ((restoring || this.roleGate?.role() === 'viewer') && !await this.adapter.pathExists(startedNode.path)) {
          // A crash before processText must leave durable text, never an empty restore residue.
          // Exclusive creation leaves a racing file for the existing rescue/editor-safe write path.
          const text = state.document.getText(TEXT_KEY).toJSON();
          if (await this.adapter.createTextFile(startedNode.path, text)) rescued = text;
        }
        await this.adapter.processText(startedNode.path, (current) => {
          if (editorOwnsDisk()) {
            skipped = true;
            return current;
          }
          if (restoring || this.roleGate?.role() === 'viewer') {
            if (current !== rescued && current !== state.diskDocument.getText(TEXT_KEY).toJSON()
              && current !== state.document.getText(TEXT_KEY).toJSON()
              && !this.isStaleFile(state, current)
              && !this.roleGate?.isOwnText(startedNode.path, current)) {
              // processText is synchronous: keep the racing text on disk until its rescue is durable.
              preserve = current;
              return current;
            }
          } else if (!this.isStaleFile(state, current)) this.applyDiskText(state, current);
          const output = state.document.getText(TEXT_KEY).toJSON();
          writes.push({ output, state: Y.encodeStateAsUpdate(state.document) });
          return output;
        });
      } catch (error) {
        const latest = await this.note(state.nodeId);
        if (latest !== null && !sameNode(startedNode, latest)) continue;
        throw error;
      }
      if (skipped) return;
      if (preserve !== undefined) {
        await this.roleGate!.rescue(startedNode.path, preserve);
        rescued = preserve;
        continue;
      }
      const written = writes[0];
      if (written === undefined) throw new Error('Atomic note write did not process the note text');

      await this.awaitDurable(state);
      this.resetDiskDocument(state, written.state);
      const hash = await sha256(written.output);
      const stats = await this.adapter.stat(startedNode.path);
      if (stats === null) {
        const latest = await this.note(state.nodeId);
        if (latest !== null && !sameNode(startedNode, latest)) continue;
        throw new Error('The synced note disappeared during write-back');
      }
      const latest = await this.note(state.nodeId);
      if (latest === null) return;
      if (!sameNode(startedNode, latest)) continue;
      await this.store.mutate({
        putNodes: [{
          ...latest,
          syncedSha256: hash,
          mtime: stats.mtime,
          size: stats.size,
          diskBaseline: written.state,
          handoverBaseline: undefined,
          fileBehind: undefined,
        }],
      });
      state.fileBehindTexts.clear();
      this.clearDiskChange(state.nodeId);
      return;
    }
  }

  private stateForAttachment(nodeId: string): Promise<ManagedDoc> {
    const existing = this.states.get(nodeId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.loading.get(nodeId);
    if (pending !== undefined) return pending;
    return this.loadAttachmentState(nodeId);
  }

  private async loadAttachmentState(nodeId: string): Promise<ManagedDoc> {
    const node = await this.note(nodeId);
    let diskText: string | undefined;
    if (node !== null) {
      try {
        diskText = await this.adapter.readText(node.path);
      } catch {
        diskText = undefined;
      }
    }
    return this.state(nodeId, diskText);
  }

  private state(nodeId: string, initialDiskText?: string): Promise<ManagedDoc> {
    if (this.retired.has(nodeId)) return Promise.reject(new Error('Document ownership changed'));
    const existing = this.states.get(nodeId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.loading.get(nodeId);
    if (pending !== undefined) return pending;
    const loading = this.loadState(nodeId, initialDiskText).finally(() => this.loading.delete(nodeId));
    this.loading.set(nodeId, loading);
    return loading;
  }

  private async loadState(nodeId: string, initialDiskText?: string): Promise<ManagedDoc> {
    const document = new Y.Doc();
    const storedUpdates = await this.store.updates(nodeId);
    for (const update of storedUpdates) Y.applyUpdate(document, update);
    const networkDocument = cloneDocument(document);
    const node = await this.note(nodeId);
    const fileBehindTexts = node === null ? new Set<string>() : await this.loadFileBehind(node);
    const diskDocument = node?.diskBaseline === undefined ? cloneDocument(document) : new Y.Doc();
    if (node?.diskBaseline !== undefined) Y.applyUpdate(diskDocument, node.diskBaseline);
    if (node?.diskBaseline === undefined && initialDiskText !== undefined) {
      applyTextDiff(diskDocument.getText(TEXT_KEY), initialDiskText, 'disk');
    }
    const state: ManagedDoc = {
      nodeId,
      document,
      networkDocument,
      diskDocument,
      handoverBaseline: node?.handoverBaseline,
      fileBehindTexts,
      needsServerDiskBaseline: initialDiskText === undefined && storedUpdates.length === 0,
      provider: null,
      lifecycleTail: Promise.resolve(),
      lifecycleQueued: 0,
      once: null,
      onceActive: false,
      replaying: false,
      releaseRequested: false,
      releaseRetryTimer: null,
      pendingUpdates: [],
      nextUpdateSequence: 0,
      durableSequence: 0,
      persistenceRunning: false,
      persistenceError: null,
      persistenceRetryTimer: null,
      persistenceRetryMs: INITIAL_RETRY_MS,
      durabilityWaiters: new Set(),
      renewalQueued: false,
      renewalRetryTimer: null,
      renewalRetryMs: INITIAL_RETRY_MS,
      status: this.isRevoked(nodeId)
        ? { kind: 'revoked', error: 'Document access was revoked' }
        : { kind: 'inactive', error: null },
      syncWaiters: new Set(),
      settledWaiters: new Set(),
      onDocumentUpdate: (update, origin) => {
        if (origin === REMOTE_RELAY) return;
        this.retainUpdate(state, update, 'local');
      },
      onNetworkUpdate: (update, origin) => {
        if (origin === LOCAL_RELAY) return;
        this.retainUpdate(state, update, 'remote');
      },
    };
    document.on('update', state.onDocumentUpdate);
    networkDocument.on('update', state.onNetworkUpdate);
    this.states.set(nodeId, state);
    if (this.disposed) {
      this.unloadState(state);
      throw new Error('Document manager is disposed');
    }
    if (node) this.onNoteDocument?.(node.path, nodeId, document);
    return state;
  }

  private retainUpdate(
    state: ManagedDoc,
    update: Uint8Array,
    direction: 'local' | 'remote',
  ): void {
    state.pendingUpdates.push({
      sequence: ++state.nextUpdateSequence,
      update: update.slice(),
      uploadId: direction === 'local' ? newId() : undefined,
    });
    this.onStatusChange();
    this.startPersistence(state);
  }

  private startPersistence(state: ManagedDoc): void {
    if (state.persistenceRunning || state.persistenceRetryTimer !== null) return;
    state.persistenceRunning = true;
    state.persistenceError = null;
    void this.runPersistence(state);
  }

  private async runPersistence(state: ManagedDoc): Promise<void> {
    while (state.pendingUpdates.length > 0) {
      const pending = state.pendingUpdates[0]!;
      try {
        await this.store.appendUpdate(state.nodeId, pending.update, pending.uploadId);
      } catch (error) {
        state.persistenceRunning = false;
        state.persistenceError = asError(error);
        this.setStatus(state, 'persistence_retry', state.persistenceError);
        this.rejectDurabilityWaiters(state, pending.sequence, state.persistenceError);
        this.schedulePersistenceRetry(state);
        return;
      }
      state.pendingUpdates.shift();
      if (pending.uploadId !== undefined) {
        this.uploads.set(state.nodeId, { uploadId: pending.uploadId });
        Y.applyUpdate(state.networkDocument, pending.update, LOCAL_RELAY);
        this.scheduleRetry(state.nodeId);
      } else {
        Y.applyUpdate(state.document, pending.update, REMOTE_RELAY);
      }
      this.onStatusChange();
      state.durableSequence = pending.sequence;
      this.resolveDurabilityWaiters(state);
    }
    state.persistenceRunning = false;
    state.persistenceError = null;
    state.persistenceRetryMs = INITIAL_RETRY_MS;
    this.restoreStatus(state);
  }

  private schedulePersistenceRetry(state: ManagedDoc): void {
    if (state.persistenceRetryTimer !== null) return;
    const delay = state.persistenceRetryMs;
    state.persistenceRetryMs = Math.min(MAX_RETRY_MS, delay * 2);
    state.persistenceRetryTimer = this.retryScheduler.set(() => {
      state.persistenceRetryTimer = null;
      this.startPersistence(state);
    }, delay);
  }

  private awaitDurable(state: ManagedDoc, target = state.nextUpdateSequence): Promise<void> {
    if (state.durableSequence >= target) return Promise.resolve();
    if (state.persistenceError !== null) return Promise.reject(state.persistenceError);
    return new Promise((resolve, reject) => {
      state.durabilityWaiters.add({ target, resolve, reject });
    });
  }

  private resolveDurabilityWaiters(state: ManagedDoc): void {
    for (const waiter of state.durabilityWaiters) {
      if (waiter.target > state.durableSequence) continue;
      state.durabilityWaiters.delete(waiter);
      waiter.resolve();
    }
  }

  private rejectDurabilityWaiters(state: ManagedDoc, sequence: number, error: Error): void {
    for (const waiter of state.durabilityWaiters) {
      if (waiter.target < sequence) continue;
      state.durabilityWaiters.delete(waiter);
      waiter.reject(error);
    }
  }

  private connect(state: ManagedDoc): Promise<void> {
    if (this.isRevoked(state.nodeId)) return Promise.resolve();
    return this.runConnect(state);
  }

  private ensureTransport(state: ManagedDoc): void {
    this.ensureActive();
    if (this.networkPaused || this.retired.has(state.nodeId)) throw new Error('Document transport was reset');
  }

  private async runConnect(state: ManagedDoc): Promise<void> {
    this.ensureTransport(state);
    let provider = state.provider;
    if (provider?.synced === true) {
      void this.sharedSocket().connect();
      return;
    }
    // The pass request can outlive this manager. Retiring a closed-note replay
    // must free its lifecycle even if the transport never answers.
    const cancelled = new Promise<never>((_, reject) => { state.cancelPassWait = reject; });
    const grants = await Promise.race([this.passes.get([state.nodeId]), cancelled])
      .finally(() => { state.cancelPassWait = undefined; });
    this.ensureTransport(state);
    if (!grants.has(state.nodeId)) {
      if (this.checkAccess !== undefined) await this.checkAccess('refusal');
      if (this.disposed) return;
      this.revokeState(state);
      return;
    }
    const synced = this.waitForSync(state);
    if (provider === null) {
      provider = this.createProvider(state);
      state.provider = provider;
      provider.attach();
      // A replacement after a kick or failure carries a new Awareness (final review B3).
      this.onAwarenessChange(state.nodeId);
      const socket = this.sharedSocket();
      if (!socket.shouldConnect) void socket.connect();
    } else {
      const socket = this.sharedSocket();
      if (socket.status === WebSocketStatus.Connected) {
        await provider.sendToken();
        provider.startSync();
      } else {
        void socket.connect();
      }
    }

    try {
      await synced;
    } catch (error) {
      if (state.provider === provider) this.destroyProvider(state, provider);
      throw error;
    }
  }

  private createProvider(state: ManagedDoc): HocuspocusProvider {
    let provider!: HocuspocusProvider;
    let exchanging = false;
    let submitted: string | undefined;
    provider = new HocuspocusProvider({
      name: state.nodeId,
      // Every provider has its own address on the shared socket: replies to a released provider
      // for this note (an update acknowledgement, the answer to its Close) must never reach its successor.
      sessionAwareness: true,
      document: state.networkDocument,
      websocketProvider: this.sharedSocket(),
      token: async () => {
        const current = await this.passes.get([state.nodeId]);
        const grant = current.get(state.nodeId);
        if (grant === undefined) throw new Error('No sync pass was issued for this note');
        return grant.pass;
      },
      onSynced: () => {
        if (state.provider === provider) this.resolveSyncWaiters(state);
      },
      onAuthenticationFailed: ({ reason }) => {
        if (state.provider !== provider) return;
        this.rejectSyncWaiters(state, new Error(`Document authentication failed: ${reason}`));
      },
      onStateless: ({ payload }) => this.receiveCloseSignal(state, provider, payload),
      onUnsyncedChanges: ({ number }) => {
        if (state.provider !== provider) return;
        // Hocuspocus counts the initial state-vector exchange and subsequent
        // submissions. Only persisted local updates have reached networkDocument.
        if (number > 0) {
          exchanging = true;
          submitted = this.uploads.get(state.nodeId)?.uploadId;
          return;
        }
        if (number !== 0 || !exchanging) return;
        exchanging = false;
        this.legacy.delete(state.nodeId);
        if (submitted !== undefined) void this.checkpoint(state.nodeId, submitted);
        this.resolveSettledWaiters(state);
      },
    });
    return provider;
  }

  /** Serialize the generations captured at relay callbacks, including retries after an IDB failure. */
  private checkpoint(id: string, uploadId: string): Promise<void> {
    const previous = this.checkpoints.get(id) ?? Promise.resolve();
    const write = previous.then(async () => {
      if (this.uploads.get(id)?.uploadId !== uploadId) return;
      try {
        if (await this.store.acknowledgeNote(id, uploadId) && this.uploads.get(id)?.uploadId === uploadId) {
          this.uploads.delete(id);
          this.onStatusChange();
        }
      } catch {
        if (this.uploads.get(id)?.uploadId === uploadId) this.failedCheckpoints.set(id, uploadId);
      }
    }).finally(() => {
      if (this.checkpoints.get(id) === write) this.checkpoints.delete(id);
      if (this.failedCheckpoints.get(id) !== this.uploads.get(id)?.uploadId) this.failedCheckpoints.delete(id);
      this.scheduleRetry(id);
    });
    this.checkpoints.set(id, write);
    return write;
  }

  private sharedSocket(): HocuspocusProviderWebsocket {
    if (this.sharedSocketSource !== null) {
      const shared = this.sharedSocketSource();
      if (this.socket !== shared) this.socket = shared;
    }
    if (this.socket !== null) {
      this.observeSocket(this.socket);
      return this.socket;
    }
    const socket = this.createSocket(this.syncUrl);
    this.observeSocket(socket);
    this.socket = socket;
    return socket;
  }

  private observeSocket(socket: HocuspocusProviderWebsocket): void {
    if (this.observedSocket === socket) return;
    this.observedSocket = socket;
    socket.on('close', ({ event }: { event: CloseEvent }) => {
      if (this.disposed || event.code !== 4403) return;
      socket.disconnect();
      for (const state of this.states.values()) {
        const provider = state.provider;
        if (provider !== null) this.queueRevocation(state, provider);
      }
    });
  }

  private receiveCloseSignal(
    state: ManagedDoc,
    provider: HocuspocusProvider,
    payload: string,
  ): void {
    const signal = closeSignal(payload);
    if (signal === null || state.provider !== provider) return;
    if (signal.code === 4403) {
      this.queueRevocation(state, provider);
      return;
    }
    this.queueRenewal(state, provider);
  }

  private queueRevocation(state: ManagedDoc, provider: HocuspocusProvider): void {
    if (state.provider !== provider) return;
    if (this.checkAccess !== undefined) {
      this.cancelRenewal(state);
      this.rejectSyncWaiters(state, new Error('Document access is being checked'));
      this.destroyProvider(state, provider);
      void this.checkAccess('kick').then((result) => {
        if (result === 'unchanged' && !this.disposed) this.queueRenewal(state, null);
      }).catch((error: unknown) => this.renewalFailed(state, asError(error)));
      return;
    }
    this.revokedNodeIds.add(state.nodeId);
    this.setStatus(state, 'revoked', new Error('Document access was revoked'));
    this.cancelRenewal(state);
    if (state.onceActive) {
      this.revokeState(state);
      return;
    }
    void this.enqueueLifecycle(state, () => {
      this.revokeState(state);
    }).catch((error: unknown) => this.setStatus(state, 'revoked', asError(error)));
  }

  private queueRenewal(state: ManagedDoc, provider: HocuspocusProvider | null): void {
    if (
      state.renewalQueued
      || state.renewalRetryTimer !== null
      || this.disposed
      || this.isRevoked(state.nodeId)
      || this.states.get(state.nodeId) !== state
    ) return;
    state.renewalQueued = true;
    const renewal = this.renew(state, provider);
    void renewal.then(
      () => { state.renewalQueued = false; },
      (error: unknown) => {
        state.renewalQueued = false;
        this.renewalFailed(state, asError(error));
      },
    );
  }

  private async renew(state: ManagedDoc, provider: HocuspocusProvider | null): Promise<void> {
    if (
      this.disposed
      || this.isRevoked(state.nodeId)
      || this.states.get(state.nodeId) !== state
      || provider !== null && state.provider !== provider
    ) return;
    this.setStatus(state, 'renewing');
    this.passes.invalidate(state.nodeId);
    try {
      const grants = await this.passes.get([state.nodeId]);
      if (!grants.has(state.nodeId)) {
        if (this.checkAccess !== undefined) await this.checkAccess('refusal');
        if (this.disposed) return;
        this.revokeState(state);
        return;
      }
    } catch (error) {
      this.renewalFailed(state, asError(error));
      return;
    }
    if (
      this.disposed
      || this.isRevoked(state.nodeId)
      || this.states.get(state.nodeId) !== state
      || provider !== null && state.provider !== provider
    ) return;
    try {
      const current = state.provider;
      if (current === null) {
        await this.runConnect(state);
      } else {
        const synced = this.waitForSync(state);
        await current.sendToken();
        current.startSync();
        await synced;
      }
      await this.awaitDurable(state);
    } catch (error) {
      this.renewalFailed(state, asError(error));
      return;
    }
    state.renewalRetryMs = INITIAL_RETRY_MS;
    this.setStatus(state, this.liveRequests.has(state.nodeId) ? 'live' : 'once');
  }

  private renewalFailed(state: ManagedDoc, error: Error): void {
    if (
      this.disposed
      || this.isRevoked(state.nodeId)
      || this.states.get(state.nodeId) !== state
      || state.renewalRetryTimer !== null
    ) return;
    this.setStatus(state, 'renewal_retry', error);
    const delay = state.renewalRetryMs;
    state.renewalRetryMs = Math.min(MAX_RETRY_MS, delay * 2);
    state.renewalRetryTimer = this.retryScheduler.set(() => {
      state.renewalRetryTimer = null;
      this.queueRenewal(state, state.provider);
    }, delay);
  }

  private cancelRenewal(state: ManagedDoc): void {
    if (state.renewalRetryTimer !== null) this.retryScheduler.clear(state.renewalRetryTimer);
    state.renewalRetryTimer = null;
    state.renewalQueued = false;
  }

  private destroyProvider(state: ManagedDoc, provider: HocuspocusProvider): void {
    if (state.provider !== provider) return;
    state.provider = null;
    provider.destroy();
    const socket = this.socket;
    if (this.ownsSocket && socket !== null && socket.configuration.providerMap.size === 0) {
      this.socket = null;
      socket.destroy();
    }
    this.resolveSettledWaiters(state);
  }

  private resolveSettledWaiters(state: ManagedDoc): void {
    for (const resolve of state.settledWaiters) resolve();
    state.settledWaiters.clear();
  }

  private async waitUntilSettled(state: ManagedDoc): Promise<void> {
    await this.awaitDurable(state);
    const provider = state.provider;
    if (provider?.hasUnsyncedChanges) await new Promise<void>((resolve) => state.settledWaiters.add(resolve));
    await this.checkpoints.get(state.nodeId);
    if (state.provider !== null && state.provider !== provider) await this.waitUntilSettled(state);
    await this.awaitDurable(state);
  }

  private waitForSync(state: ManagedDoc): Promise<void> {
    return new Promise((resolve, reject) => state.syncWaiters.add({ resolve, reject }));
  }

  private resolveSyncWaiters(state: ManagedDoc): void {
    for (const waiter of state.syncWaiters) waiter.resolve();
    state.syncWaiters.clear();
  }

  private rejectSyncWaiters(state: ManagedDoc, error: Error): void {
    state.cancelPassWait?.(error);
    for (const waiter of state.syncWaiters) waiter.reject(error);
    state.syncWaiters.clear();
  }

  private async releaseState(state: ManagedDoc, force = false): Promise<void> {
    if (this.states.get(state.nodeId) !== state) return;
    if (!force && (
      this.liveRequests.has(state.nodeId)
      || this.retired.has(state.nodeId)
      || state.onceActive
      || state.replaying
      || state.lifecycleQueued > 1
    )) return;
    state.releaseRequested = true;
    this.cancelRenewal(state);
    if (state.provider !== null) this.destroyProvider(state, state.provider);
    await this.awaitDurable(state);
    // A read-only startup replay must not replace a log that can already
    // contain a newer hand-over update than the one it loaded.
    if (state.nextUpdateSequence > 0) await this.compactStable(state);
    if (!force && (
      this.liveRequests.has(state.nodeId)
      || state.onceActive
      || state.replaying
      || state.lifecycleQueued > 1
    )) return;
    this.unloadState(state);
  }

  private async compactStable(state: ManagedDoc): Promise<void> {
    while (true) {
      const sequence = state.nextUpdateSequence;
      await this.awaitDurable(state, sequence);
      await this.store.compact(state.nodeId, Y.encodeStateAsUpdate(state.document));
      if (sequence === state.nextUpdateSequence) return;
    }
  }

  private unloadState(state: ManagedDoc): void {
    if (this.states.get(state.nodeId) !== state) return;
    const pending = this.uploads.get(state.nodeId);
    if (pending) pending.closedText = state.document.getText(TEXT_KEY).toJSON();
    this.cancelStateTimers(state);
    state.document.off('update', state.onDocumentUpdate);
    state.networkDocument.off('update', state.onNetworkUpdate);
    state.document.destroy();
    state.networkDocument.destroy();
    state.diskDocument.destroy();
    this.states.delete(state.nodeId);
    this.scheduleRetry(state.nodeId);
  }

  private cancelStateTimers(state: ManagedDoc): void {
    if (state.persistenceRetryTimer !== null) this.retryScheduler.clear(state.persistenceRetryTimer);
    if (state.releaseRetryTimer !== null) this.retryScheduler.clear(state.releaseRetryTimer);
    state.persistenceRetryTimer = null;
    state.releaseRetryTimer = null;
    this.cancelRenewal(state);
  }

  private scheduleReleaseRetry(state: ManagedDoc): void {
    if (state.releaseRetryTimer !== null || !state.releaseRequested) return;
    state.releaseRetryTimer = this.retryScheduler.set(() => {
      state.releaseRetryTimer = null;
      void this.enqueueLifecycle(state, () => this.releaseState(state)).catch((error: unknown) => {
        this.setStatus(state, 'persistence_retry', asError(error));
        this.scheduleReleaseRetry(state);
      });
    }, INITIAL_RETRY_MS);
  }

  private enqueueLifecycle<T>(state: ManagedDoc, task: () => Promise<T> | T): Promise<T> {
    state.lifecycleQueued += 1;
    const result = state.lifecycleTail.then(task);
    state.lifecycleTail = result.then(
      () => undefined,
      () => undefined,
    );
    void result.then(
      () => { state.lifecycleQueued -= 1; },
      () => { state.lifecycleQueued -= 1; },
    );
    return result;
  }

  private async ingestHandover(state: ManagedDoc, text: string): Promise<void> {
    if (state.handoverBaseline === undefined) return;
    // A stale file is not a save of the handed-over editor text; the handover waits for one.
    if (this.isStaleFile(state, text)) return;
    await this.awaitDurable(state);
    const node = await this.note(state.nodeId);
    if (node === null) return;
    if (node.fileBehind?.includes(await sha256(text))) {
      state.fileBehindTexts.add(text);
      return;
    }
    const merged = cloneDocument(state.document);
    let baseline: Y.Doc | undefined;
    try {
      const value = mergeHandoverText(state.diskDocument, merged, text);
      const uploadId = value === merged.getText(TEXT_KEY).toJSON() ? undefined : newId();
      applyTextDiff(merged.getText(TEXT_KEY), value, 'disk');
      baseline = diskBaselineFor(merged, text);
      const update = Y.encodeStateAsUpdate(merged, Y.encodeStateVector(state.document));
      // A crash must observe either the unconsumed handover or both its merged
      // update and the newly acknowledged disk text, never a stale merge base.
      await this.store.mutate({
        putNodes: [{
          ...node, diskBaseline: Y.encodeStateAsUpdate(baseline), handoverBaseline: undefined, fileBehind: undefined,
        }],
        appendUpdates: [{ nodeId: state.nodeId, update, uploadId }],
      });
      if (uploadId !== undefined) this.uploads.set(state.nodeId, { uploadId });
      Y.applyUpdate(state.document, update, REMOTE_RELAY);
      Y.applyUpdate(state.networkDocument, update, LOCAL_RELAY);
      if (uploadId !== undefined) {
        this.onStatusChange();
        this.scheduleRetry(state.nodeId);
      }
      state.diskDocument.destroy();
      state.diskDocument = baseline;
      baseline = undefined;
      state.handoverBaseline = undefined;
      state.fileBehindTexts.clear();
      this.ingestedHandovers.set(state.nodeId, Y.encodeStateAsUpdate(state.document));
    } finally {
      baseline?.destroy();
      merged.destroy();
    }
  }

  /** The one check every consumer of file text makes before treating it as an edit (durable hashes via `fileBehind`). */
  private isStaleFile(state: ManagedDoc, text: string): boolean {
    return state.fileBehindTexts.has(text);
  }

  /** Before an atomic write, make a file the durable marker names recognisable to the synchronous check. */
  private async rememberStaleFile(state: ManagedDoc, node: LocalNode): Promise<void> {
    if (node.fileBehind === undefined) return;
    const current = await this.readFileOrNull(node.path);
    if (current !== null && node.fileBehind.includes(await sha256(current))) state.fileBehindTexts.add(current);
  }

  /** The marker after an ingest moved the baseline to `ingested`; undefined when the file holds it. */
  private async nextFileBehind(
    state: ManagedDoc,
    node: LocalNode,
    ingested: string,
    fileText: string | null,
    previousBaseline: string,
  ): Promise<string[] | undefined> {
    if (fileText === null || fileText === ingested) {
      state.fileBehindTexts.clear();
      return undefined;
    }
    const hashes = [...node.fileBehind ?? []];
    for (const text of [fileText, previousBaseline]) {
      if (text === ingested) continue;
      const hash = await sha256(text);
      if (!hashes.includes(hash)) hashes.push(hash);
      state.fileBehindTexts.add(text);
    }
    const ingestedHash = await sha256(ingested);
    state.fileBehindTexts.delete(ingested);
    const kept = hashes.filter((hash) => hash !== ingestedHash).slice(-FILE_BEHIND_LIMIT);
    return kept.length === 0 ? undefined : kept;
  }

  private async clearFileBehind(state: ManagedDoc, node: LocalNode): Promise<void> {
    await this.store.mutate({ clearFileBehind: [{ nodeId: node.id, expected: node.fileBehind ?? [] }] });
    state.fileBehindTexts.clear();
  }

  private async readFileOrNull(path: string): Promise<string | null> {
    return await this.adapter.pathExists(path) ? this.adapter.readText(path) : null;
  }

  /** A marker survives a restart only while the file still holds a text it names. */
  private async loadFileBehind(node: LocalNode): Promise<Set<string>> {
    if (node.fileBehind === undefined) return new Set();
    const current = await this.readFileOrNull(node.path);
    if (current !== null && node.fileBehind.includes(await sha256(current))) return new Set([current]);
    await this.store.mutate({ clearFileBehind: [{ nodeId: node.id, expected: node.fileBehind }] });
    return new Set();
  }

  private applyDiskText(state: ManagedDoc, text: string): void {
    const updates: Uint8Array[] = [];
    const capture = (update: Uint8Array) => updates.push(update);
    state.diskDocument.on('update', capture);
    try {
      applyTextDiff(state.diskDocument.getText(TEXT_KEY), text, 'disk');
    } finally {
      state.diskDocument.off('update', capture);
    }
    if (updates.length > 0) {
      Y.applyUpdate(state.document, Y.mergeUpdates(updates), 'disk');
    }
  }

  private async alignDiskBaseline(state: ManagedDoc): Promise<void> {
    if (
      !state.needsServerDiskBaseline
      && state.diskDocument.getText(TEXT_KEY).toJSON() !== state.document.getText(TEXT_KEY).toJSON()
    ) return;
    const baseline = Y.encodeStateAsUpdate(state.document);
    this.resetDiskDocument(state, baseline);
    state.needsServerDiskBaseline = false;
    const node = await this.note(state.nodeId);
    if (node !== null) await this.store.mutate({ putNodes: [{ ...node, diskBaseline: baseline, handoverBaseline: undefined }] });
  }

  private async persistIngestBaseline(
    state: ManagedDoc,
    ingested: string,
    fileText: string | null,
    previousBaseline: string,
  ): Promise<void> {
    const node = await this.note(state.nodeId);
    if (node === null) return;
    const fileBehind = await this.nextFileBehind(state, node, ingested, fileText, previousBaseline);
    // Keep the file metadata dirty until write-back succeeds, so a restart
    // retries that write using the updated baseline without re-ingesting it.
    await this.store.mutate({
      putNodes: [{
        ...node,
        diskBaseline: Y.encodeStateAsUpdate(state.diskDocument),
        handoverBaseline: undefined,
        fileBehind,
      }],
    });
  }

  private resetDiskDocument(
    state: ManagedDoc,
    update = Y.encodeStateAsUpdate(state.document),
  ): void {
    state.diskDocument.destroy();
    state.diskDocument = new Y.Doc();
    Y.applyUpdate(state.diskDocument, update);
    state.handoverBaseline = undefined;
  }

  private restoreStatus(state: ManagedDoc): void {
    if (state.status.kind !== 'persistence_retry') return;
    if (this.isRevoked(state.nodeId)) {
      this.setStatus(state, 'revoked', new Error('Document access was revoked'));
    } else if (this.liveRequests.has(state.nodeId) && state.provider !== null) this.setStatus(state, 'live');
    else if (state.onceActive && state.provider !== null) this.setStatus(state, 'once');
    else this.setStatus(state, 'inactive');
  }

  private setStatus(state: ManagedDoc, kind: NoteStateKind, error?: Error): void {
    state.status = { kind, error: error?.message ?? null };
    this.onStatusChange();
  }

  private isRevoked(nodeId: string): boolean {
    return this.revokedNodeIds.has(nodeId);
  }

  private async refreshRevocation(nodeId: string): Promise<boolean> {
    const grants = await this.passes.refresh([nodeId]);
    if (!grants.has(nodeId)) return false;
    this.revokedNodeIds.delete(nodeId);
    const state = this.states.get(nodeId);
    if (state !== undefined && state.status.kind === 'revoked') this.setStatus(state, 'inactive');
    return true;
  }

  private revokeState(state: ManagedDoc): void {
    this.revokedNodeIds.add(state.nodeId);
    state.releaseRequested = false;
    this.cancelRenewal(state);
    this.rejectSyncWaiters(state, new Error('Document access was revoked'));
    if (state.provider !== null) this.destroyProvider(state, state.provider);
    this.setStatus(state, 'revoked', new Error('Document access was revoked'));
  }

  private async note(nodeId: string): Promise<LocalNode | null> {
    return ownedTreeNodes(await this.store.nodes()).find((node) => node.id === nodeId && node.kind === 'note') ?? null;
  }

  private ensureActive(): void {
    if (this.disposed) throw new Error('Document manager is disposed');
  }
}

function closeSignal(payload: string): CloseSignal | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const signal = value as Partial<CloseSignal>;
  if (signal.type !== 'akashic-close') return null;
  if (signal.code === 4403 && signal.reason === 'access-revoked') return signal as CloseSignal;
  if (signal.code === 4408 && signal.reason === 'pass-expired') return signal as CloseSignal;
  return null;
}

/** Walk both diffs in base coordinates. Shared insertions appear once; a
 * deletion on either side removes only base text, never the other's insertion. */
function mergeHandoverText(base: Y.Doc, ours: Y.Doc, theirs: string): string {
  const current = ours.getText(TEXT_KEY).toJSON();
  const original = base.getText(TEXT_KEY).toJSON();
  if (current === theirs || original === theirs) return current;
  // Yjs identities anchor the durable side, even when repeated text makes a
  // fresh string diff choose another occurrence after an earlier merge.
  const comparison = new Y.Doc({ gc: false });
  Y.applyUpdate(comparison, Y.encodeStateAsUpdate(base));
  const before = Y.snapshot(comparison);
  Y.applyUpdate(comparison, Y.encodeStateAsUpdate(ours));
  const changes = comparison.getText(TEXT_KEY).toDelta(Y.snapshot(comparison), before) as
    Array<{ insert: string; attributes?: { ychange?: { type: 'added' | 'removed' } } }>;
  const left: diff.Diff[] = [];
  for (const change of changes) {
    const type = change.attributes?.ychange?.type;
    const operation = type === 'added' ? diff.INSERT : type === 'removed' ? diff.DELETE : diff.EQUAL;
    const previous = left.at(-1);
    if (previous?.[0] === operation) previous[1] += change.insert;
    else left.push([operation, change.insert]);
  }
  comparison.destroy();
  const right = diff(original, theirs);
  const merged: string[] = [];
  let i = 0, j = 0, leftOffset = 0, rightOffset = 0;
  while (i < left.length || j < right.length) {
    const a = left[i], b = right[j];
    if (a?.[0] === diff.INSERT || b?.[0] === diff.INSERT) {
      const own = a?.[0] === diff.INSERT ? a[1] : '';
      const saved = b?.[0] === diff.INSERT ? b[1] : '';
      // Reuse a saved insertion including further typing. Distinct concurrent
      // insertions stay whole; coincident characters must not interleave them.
      merged.push(saved.includes(own) ? saved : own.includes(saved) ? own : own + saved);
      if (a?.[0] === diff.INSERT) i += 1;
      if (b?.[0] === diff.INSERT) j += 1;
      continue;
    }
    if (a === undefined || b === undefined) break;
    const length = Math.min(a[1].length - leftOffset, b[1].length - rightOffset);
    if (a[0] === diff.EQUAL && b[0] === diff.EQUAL) merged.push(a[1].slice(leftOffset, leftOffset + length));
    leftOffset += length; rightOffset += length;
    if (leftOffset === a[1].length) { i += 1; leftOffset = 0; }
    if (rightOffset === b[1].length) { j += 1; rightOffset = 0; }
  }
  return merged.join('');
}

function cachedText(updates: readonly Uint8Array[]): string {
  const cached = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(cached, update);
    return cached.getText(TEXT_KEY).toJSON();
  } finally {
    cached.destroy();
  }
}

function cloneDocument(source: Y.Doc): Y.Doc {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(source));
  return clone;
}

/** Retain shared identities while acknowledging the exact text read from disk.
 * Disk-only base characters removed by the merge remain tombstoned in the live
 * doc, so later disk edits can still refer to their positions. */
function diskBaselineFor(merged: Y.Doc, disk: string): Y.Doc {
  const baseline = cloneDocument(merged);
  const text = baseline.getText(TEXT_KEY);
  let index = 0;
  merged.transact(() => {
    for (const [operation, value] of diff(text.toJSON(), disk)) {
      if (operation === diff.DELETE) text.delete(index, value.length);
      else {
        if (operation === diff.INSERT) {
          const copy = (update: Uint8Array) => Y.applyUpdate(merged, update);
          baseline.on('update', copy);
          text.insert(index, value);
          baseline.off('update', copy);
          const position = Y.createRelativePositionFromTypeIndex(text, index);
          const target = Y.createAbsolutePositionFromRelativePosition(position, merged)!;
          merged.getText(TEXT_KEY).delete(target.index, value.length);
        }
        index += value.length;
      }
    }
  });
  return baseline;
}

function sameNode(left: LocalNode, right: LocalNode): boolean {
  return left.id === right.id
    && left.parentId === right.parentId
    && left.name === right.name
    && left.kind === right.kind
    && left.revision === right.revision
    && left.path === right.path
    && left.syncedSha256 === right.syncedSha256
    && left.mtime === right.mtime
    && left.size === right.size
    && sameBytes(left.diskBaseline, right.diskBaseline)
    && sameBytes(left.handoverBaseline, right.handoverBaseline)
    && (left.fileBehind ?? []).join(',') === (right.fileBehind ?? []).join(',');
}

function sameBytes(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error('Document synchronization failed');
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
