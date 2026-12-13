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

import type { RawVaultAdapter, VaultAdapter } from './adapter';
import { ByteBudget } from './byteBudget';
import { sha256Bytes } from './hash';
import {
  defaultRetryScheduler, INITIAL_RETRY_MS, MAX_RETRY_MS, NoteReplayQueue, NoteWork, type RetryScheduler, type RetryTimer,
} from './noteReplay';
import { PassCache, type PassApi } from './passes';
import type { LocalNode, LocalStore } from './store';
import { ownedTreeNodes, type DocHooks } from './tree';
import type { RoleGate } from './roleGate';

const LOCAL_RELAY = Symbol('akashic-local-relay');
const REMOTE_RELAY = Symbol('akashic-remote-relay');

/** Hocuspocus drains its socket-wide queue even for detached sessions. Never
 * put a provider frame there. On open, the state-vector exchange includes
 * edits already persisted to networkDocument and rebroadcasts awareness. */
class DocumentProvider extends HocuspocusProvider {
  refusal?: Promise<void>;

  override send(...args: Parameters<HocuspocusProvider['send']>): void {
    const socket = this.configuration.websocketProvider;
    if (socket.webSocket?.readyState !== WebSocket.OPEN
      || socket.configuration.providerMap.get(this.effectiveName) !== this) return;
    super.send(...args);
  }
}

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

/** Passed through Yjs so only an effective local edit gets an upload generation. */
class DiskIngestion {
  constructor(readonly nodeId: string, readonly diskBaseline: Uint8Array, readonly fileBehind: string[] | undefined) {}
}

interface PendingUpdate {
  sequence: number;
  update: Uint8Array;
  /** Only locally authored updates need an acknowledgement. */
  uploadId?: string;
  ingestion?: DiskIngestion;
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
  remoteRemoval?: true;
  work: NoteWork;
  document: Y.Doc;
  /** A live claim can outlast a refused pass without ever receiving note content. */
  initialized: boolean;
  networkDocument: Y.Doc;
  diskDocument: Y.Doc;
  handoverBaseline: Uint8Array | undefined;
  /** Texts the file may still hold while the disk baseline describes newer editor text (`fileBehind`). */
  fileBehindTexts: Set<string>;
  needsServerDiskBaseline: boolean;
  provider: DocumentProvider | null;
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
  topDeleted?: () => boolean;
  byteBudget?: ByteBudget;
  onNoteDocument?: (path: string, nodeId: string, doc: Y.Doc) => void;
  checkAccess?: CheckAccess;
  accessReady?: () => boolean;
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
  retryScheduler?: RetryScheduler;
}

/** Owns local Yjs state and multiplexes live documents over one provider socket. */
/** Older file states a marker remembers; Obsidian saves an open note every few seconds. */
const FILE_BEHIND_LIMIT = 32;

export class DocumentTransportReset extends Error {
  constructor() { super('Document transport was reset'); }
}

export class DocManager implements DocHooks {
  private readonly topDeleted?: () => boolean;
  private readonly onNoteDocument: DocManagerDeps['onNoteDocument'];
  private readonly checkAccess?: CheckAccess;
  private readonly accessReady?: () => boolean;
  private networkEpoch = 0;
  private readonly roleGate: RoleGate | undefined;
  private readonly store: LocalStore;
  private readonly adapter: VaultAdapter;
  private readonly byteBudget: ByteBudget;
  private readonly syncUrl: string;
  private readonly createSocket: (url: string) => HocuspocusProviderWebsocket;
  private readonly sharedSocketSource: (() => HocuspocusProviderWebsocket) | null;
  private readonly ownsSocket: boolean;
  private readonly passes: PassCache;
  private readonly retryScheduler: RetryScheduler;
  private readonly onStatusChange: () => void;
  private readonly onAwarenessChange: (nodeId: string) => void;
  private readonly states = new Map<string, ManagedDoc>();
  private readonly loading = new Map<string, Promise<ManagedDoc>>();
  private readonly notes = new Map<string, NoteWork>();
  private readonly replay: NoteReplayQueue;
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
    this.accessReady = deps.accessReady;
    this.roleGate = deps.roleGate;
    this.store = deps.store;
    this.adapter = deps.adapter;
    this.byteBudget = deps.byteBudget ?? new ByteBudget();
    this.syncUrl = deps.syncUrl;
    this.createSocket = deps.createSocket;
    this.sharedSocketSource = typeof deps.socket === 'function' ? deps.socket : null;
    this.socket = typeof deps.socket === 'function' ? null : deps.socket ?? null;
    this.ownsSocket = deps.socket === undefined;
    this.topDeleted = deps.topDeleted;
    // A read grant cannot settle writable work. Treat it like a missing
    // grant on initial connection, reconnect, token refresh and renewal.
    this.passes = new PassCache(deps.api, deps.now,
      (grant) => grant.mode === 'edit' || this.roleGate?.role() === 'viewer');
    this.onStatusChange = deps.onStatusChange ?? (() => undefined);
    this.onAwarenessChange = deps.onAwarenessChange ?? (() => undefined);
    this.retryScheduler = deps.retryScheduler ?? defaultRetryScheduler();
    this.replay = new NoteReplayQueue(this.retryScheduler,
      (work) => this.canRetry(work) && work.needsRetry, (work) => this.retryNote(work));
    this.startup = Promise.resolve().then(() => this.reconcileStartup());
    void this.retryPendingNotes().catch(() => undefined);
  }

  private workFor(id: string): NoteWork {
    let work = this.notes.get(id);
    if (!work) {
      work = new NoteWork(id);
      this.notes.set(id, work);
    }
    return work;
  }

  /** Keep workspace ownership until the engine resumes the current set of open notes. */
  deferLive(nodeId: string): void {
    this.ensureActive();
    this.workFor(nodeId).live ??= { attaching: 0, attached: true };
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    this.ensureActive();
    const work = this.workFor(nodeId);
    if (mode === 'once') {
      await this.ready(nodeId);
      this.ensureActive();
      const state = await this.stateForAttachment(nodeId);
      this.ensureActive();
      await this.runOnce(state, true);
      if (state.replaying) await work.retry;
      return state.document;
    }
    // A failed attempt may release only its own claim, even across detach/reattach.
    const claim = work.live ??= { attaching: 0, attached: false };
    claim.attaching++;
    const loaded = this.states.get(nodeId);
    if (loaded?.replaying) this.resolveSettledWaiters(loaded);
    try {
      await this.ready(nodeId);
      this.ensureActive();
      const state = await this.stateForAttachment(nodeId);
      this.ensureActive();
      await this.enqueueLifecycle(state, async () => {
        if (work.live !== claim) {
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
      claim.attached = true;
      return state.document;
    } finally {
      claim.attaching--;
      if (work.live === claim && !claim.attached && !claim.attaching) {
        work.live = undefined;
        this.replay.schedule(work);
      }
    }
  }

  detach(nodeId: string): void {
    const work = this.notes.get(nodeId);
    if (work) {
      work.live = undefined;
      this.replay.schedule(work);
    }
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
    for (const work of this.notes.values()) {
      if (work.inventoryError) failures.push({ nodeId: work.id, kind: 'persistence', error: work.inventoryError.message });
      if (work.revoked && (work.disk || work.upload || this.states.has(work.id))) {
        failures.push({ nodeId: work.id, kind: 'revoked', error: 'Document access was revoked' });
      }
    }
    let pendingUpdates = 0;
    for (const state of this.states.values()) {
      pendingUpdates += state.pendingUpdates.length;
      const failureKind = state.status.kind === 'persistence_retry' ? 'persistence'
        : state.status.kind === 'renewal_retry' ? 'renewal' : null;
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
    const ids = new Set<string>();
    for (const work of this.notes.values()) if (work.upload || work.disk) ids.add(work.id);
    for (const [id, state] of this.states) {
      if (state.pendingUpdates.some((update) => update.uploadId !== undefined)) ids.add(id);
    }
    return ids;
  }

  blockedNoteIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const work of this.notes.values()) {
      if (work.revoked || work.disk?.blocked && !work.upload) ids.add(work.id);
    }
    return ids;
  }

  pendingAccessText(): ReadonlyMap<string, string> {
    const texts = new Map<string, string>();
    for (const id of this.pendingNoteIds()) {
      const text = this.pendingText(id);
      if (text !== undefined) texts.set(id, text);
    }
    return texts;
  }

  private pendingText(id: string): string | undefined {
    const state = this.states.get(id);
    const work = this.notes.get(id);
    const appending = state?.pendingUpdates.some((update) => update.uploadId !== undefined);
    if (work?.disk && !appending) return work.disk.text;
    if (!work?.upload && !appending) return undefined;
    return state?.document.getText(TEXT_KEY).toJSON() ?? work?.upload?.closedText;
  }

  /** Relay acknowledgement says nothing about whether Obsidian has saved the editor. */
  ownerTrashText(): ReadonlyMap<string, string> {
    const texts = new Map<string, string>();
    for (const id of this.notes.keys()) {
      const text = this.ownerText(id);
      if (text !== undefined) texts.set(id, text);
    }
    return texts;
  }

  private ownerText(id: string): string | undefined {
    const state = this.states.get(id);
    if (state?.initialized && (state.work.live?.attached || state.pendingUpdates.some((update) => update.uploadId !== undefined))) {
      return state.document.getText(TEXT_KEY).toJSON();
    }
    return this.notes.get(id)?.disk?.text;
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
        if (this.roleGate?.role() === 'viewer') return this.restoreState(state);
        // Startup may have ingested a save while this editor was detached.
        const ingested = state.work.ingestedHandover;
        if (ingested !== undefined) {
          Y.applyUpdate(baseline, ingested);
          state.work.ingestedHandover = undefined;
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
      this.replay.schedule(this.workFor(nodeId));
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
    await this.startup;
    const state = await this.state(nodeId);
    await this.enqueueLifecycle(state, () => this.restoreState(state));
  }

  private async restoreState(state: ManagedDoc): Promise<void> {
    if (state.needsServerDiskBaseline) {
      try {
        await this.connect(state);
        if (this.isRevoked(state.nodeId)) throw new Error('Document access was revoked during restoration');
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
      } catch (error) {
        if (!this.disposed && this.roleGate?.role() === 'viewer') {
          state.work.reconcileDisk = true;
          this.replay.schedule(state.work);
          const node = await this.note(state.nodeId);
          if (node && await this.adapter.stat(node.path) &&
            await sha256(await this.adapter.readText(node.path)) !== node.syncedSha256) {
            await this.roleGate.discard(node.path);
          }
        }
        throw error;
      }
    }
    await this.performWriteBack(state, true);
    state.work.reconcileDisk = false;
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
      if (this.roleGate?.role() === 'viewer') return this.restoreState(state);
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
      const work = this.workFor(nodeId);
      work.retired = false;
      if (this.isRevoked(nodeId) && !await this.refreshRevocation(nodeId)) {
        throw new Error('Document access has not been restored');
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
    await this.startup;
    const node = await this.note(nodeId);
    const work = this.workFor(nodeId);
    if (node === null) return;
    if (await this.adapter.stat(node.path) === null) {
      if (!work.upload) return;
      await this.replay.enqueue(work);
    } else await this.attach(nodeId, 'once');
    // TreeSync deletes the hook on success. A refused or interrupted one-shot
    // must leave the hook in place even when attach returned the local document.
    this.ensureActive();
    if (work.revoked || work.retired || this.networkPaused || work.upload || work.disk) {
      throw new Error('Document upload did not complete');
    }
  }

  /** Synchronously cancels stale network waits. Durable update persistence keeps running. */
  resetNetwork(): void {
    this.networkEpoch++;
    this.networkPaused = true;
    this.cancelRetries();
    this.passes.clear();
    const error = new DocumentTransportReset();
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

  async resume(nodeIds: Iterable<string>, retryRevoked = true): Promise<void> {
    this.ensureActive();
    const epoch = this.networkEpoch;
    await this.startup;
    if (this.disposed || epoch !== this.networkEpoch || this.accessReady?.() === false) return;
    this.networkPaused = false;
    void this.retryPendingNotes().catch(() => undefined);
    const creates = new Set((await this.store.queued()).filter((op) => op.type === 'create').map((op) => op.node_id));
    const requested = [...new Set(nodeIds)].filter((id) => !creates.has(id) && (retryRevoked || !this.isRevoked(id)));
    if (epoch !== this.networkEpoch || this.disposed) return;
    const grants = await this.passes.refresh(requested);
    if (epoch !== this.networkEpoch || this.disposed) return;
    // A refusal resets the whole pass cache. Preserve each grant's eligibility
    // for the delayed retry without attaching anyone before the root recheck.
    for (const id of grants.keys()) this.clearRevocation(id);
    const missing = requested.filter((id) => !grants.has(id));
    if (missing.length) {
      await this.revokeMissingGrants(missing);
      if (epoch !== this.networkEpoch || this.disposed) return;
    }
    await Promise.all([...grants.keys()].map(async (nodeId) => {
      const state = await this.stateForAttachment(nodeId);
      await this.enqueueLifecycle(state, async () => {
        if (epoch !== this.networkEpoch || this.disposed) return;
        this.setStatus(state, 'connecting');
        await this.connect(state);
        if (this.isRevoked(nodeId)) return;
        await this.awaitDurable(state);
        await this.alignDiskBaseline(state);
        this.setStatus(state, 'live');
      });
    }));
  }

  /** Freeze this provider before the tree touches disk. A failed append may
   * leave the only copy of the latest edit in the live document. */
  async beforeRemoteRemoval(nodeId: string, mode: 'permanent' | 'trash'): Promise<void> {
    this.ensureActive();
    const text = mode === 'trash' ? this.ownerText(nodeId) : undefined;
    const state = this.states.get(nodeId);
    if (state) {
      state.remoteRemoval = true;
      state.document.off('update', state.onDocumentUpdate);
      state.networkDocument.off('update', state.onNetworkUpdate);
    }
    this.retire(nodeId);
    if (mode === 'permanent') return;
    const node = await this.note(nodeId);
    if (!node || text === undefined && !await ownerCacheAhead(this.store, node) ||
        !await this.adapter.pathExists(node.path)) return;
    const revision = this.adapter.fileRevision(node.path);
    const prepared = revision === null ? null : await prepareOwnerNote(this.adapter, this.byteBudget, this.store,
      node, node.path, revision, text === undefined ? undefined : { text, revision }, async () => !this.disposed);
    this.ensureActive();
    if (prepared === null || this.adapter.fileRevision(node.path) !== prepared) {
      throw new Error('Could not verify the owner note before trash');
    }
  }

  async noteRemoved(nodeId: string): Promise<void> {
    this.ensureActive();
    this.retire(nodeId);
    await this.startup;
    this.ensureActive();
    const work = this.workFor(nodeId);
    work.live = undefined;
    await this.loading.get(nodeId);
    await work.checkpoint;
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
      // Finish an in-flight append before deleting its log. Failed appends
      // have already been captured for owner trash or discarded by removal.
      try { await this.awaitDurable(state); }
      catch (error) { if (!state.remoteRemoval) throw error; }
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
      return state?.work.live ? [[id, Y.encodeStateAsUpdate(state.document)] as const] : [];
    }));
    await this.startup;
    for (const nodeId of nodeIds) {
      const baseline = baselines.get(nodeId);
      if (baseline !== undefined) {
        const node = (await this.store.nodes()).find((node) => node.id === nodeId);
        if (node !== undefined) await this.store.mutate({ putNodes: [{ ...node, handoverBaseline: baseline }] });
      }
      const work = this.workFor(nodeId);
      work.live = undefined;
      await this.loading.get(nodeId);
      await work.checkpoint;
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
    for (const work of this.notes.values()) work.live = undefined;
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
      await Promise.all([...this.notes.values()].flatMap((work) => work.checkpoint ? [work.checkpoint] : []));
    } finally {
      for (const work of this.notes.values()) work.ingestedHandover = undefined;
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

  /** The read-only pass skipped the normal inventory for these writable admissions. */
  async resumeAdmitted(ids: ReadonlySet<string>): Promise<void> {
    await this.reconcileStartup(ids);
    void this.retryPendingNotes().catch(() => undefined);
  }

  private async reconcileStartup(ids?: ReadonlySet<string>): Promise<void> {
    if (this.roleGate?.restoring) return;
    const nodes = ownedTreeNodes(await this.store.nodes()).filter((node) => node.kind === 'note' && (!ids || ids.has(node.id)));
    const uploads = new Map((await this.store.noteUploads()).map(({ nodeId, uploadId }) => [nodeId, uploadId]));
    const incoming = new Set((await this.store.pendingHooks())
      .filter((hook) => hook.kind === 'noteChangedRemotely').map((hook) => hook.nodeId));
    // Complete the inventory before any pass wait. An unreadable note retains
    // its own diagnostic and retry without rejecting every other note's startup.
    for (const node of nodes) {
      if (this.disposed) return;
      const work = this.workFor(node.id);
      if (work.retired) continue;
      const uploadId = uploads.get(node.id);
      if (uploadId && this.roleGate?.role() !== 'viewer') work.upload = { uploadId };
      try {
        await this.inventory(work, node, incoming.has(node.id));
      } catch (error) {
        work.inventoryError = asError(error);
      }
    }
    if ([...this.notes.values()].some((work) => work.upload || work.disk || work.inventoryError)) this.onStatusChange();
  }

  private async inventory(work: NoteWork, node: LocalNode, incoming: boolean): Promise<void> {
    const viewer = this.roleGate?.role() === 'viewer';
    const updates = viewer ? [] : await this.store.updates(node.id);
    if (work.upload) work.upload.closedText = cachedText(updates);
    // Only an exact, tracked baseline proves the cached log has already had
    // its first online exchange. A changed log still needs reconciliation.
    work.exchange = !work.upload && updates.length > 0 && (!node.noteUploadsTracked
      || !!node.fileBehind || !sameBytes(node.diskBaseline, updates.length === 1 ? updates[0] : Y.mergeUpdates(updates)));
    const stats = await this.adapter.stat(node.path);
    if (!stats || work.retired) return;
    if (node.syncedSha256 === null && node.diskBaseline === undefined
      && stats.mtime === node.mtime && stats.size === node.size) return;
    let text: string;
    try {
      text = await this.adapter.readText(node.path);
    } catch (error) {
      if (!await this.adapter.pathExists(node.path)) return;
      throw error;
    }
    const hash = await sha256(text);
    if (node.syncedSha256 === hash || node.fileBehind?.includes(hash)) return;
    if (incoming && (node.diskBaseline ? cachedText([node.diskBaseline]) === text : text === '')) return;
    if (node.syncedSha256 === null && node.diskBaseline && stats.mtime === node.mtime && stats.size === node.size
      && cachedText([node.diskBaseline]) === text) return;
    // Once local uploads are tracked, a matching cache with no generation
    // can only be received or acknowledged text. A tree rename may carry an
    // older hash, but preserves the exact baseline. Both still need write-back.
    if (viewer || work.upload?.closedText === text
      || node.noteUploadsTracked && (node.diskBaseline && cachedText([node.diskBaseline]) === text
        || updates.length > 0 && cachedText(updates) === text)) {
      work.reconcileDisk = true;
      return;
    }
    work.disk = { text, snapshot: false, baseline: node.diskBaseline };
    if (node.noteUploadsTracked || work.upload || !updates.length || cachedText(updates) !== text) return;
    // A legacy log already contains this edit. Append an empty Yjs update to
    // tag its existing identities before a matching save advances the baseline.
    // Keep the pre-ingest difference visible until the transaction succeeds.
    const uploadId = newId();
    await this.store.appendUpdate(node.id, Y.mergeUpdates([]), uploadId);
    work.upload = { uploadId, closedText: text };
    work.disk = undefined;
    work.exchange = false;
    work.reconcileDisk = true;
  }

  private async ready(nodeId: string): Promise<void> {
    await this.startup;
    const work = this.notes.get(nodeId);
    if (work && (work.disk || work.reconcileDisk || work.inventoryError)) await this.replay.enqueue(work);
  }

  async retryPendingNotes(): Promise<void> {
    await this.startup;
    const jobs: Promise<void>[] = [];
    for (const work of this.notes.values()) {
      if (work.retry || work.needsRetry) jobs.push(this.replay.enqueue(work));
    }
    await Promise.allSettled(jobs);
  }

  private canRetry(work: NoteWork): boolean {
    return !this.disposed && !this.networkPaused && !work.retired && !work.revoked
      && (this.roleGate?.role() !== 'viewer' || !!work.inventoryError || work.reconcileDisk);
  }

  private async retryNote(work: NoteWork): Promise<void> {
    const id = work.id;
    if (work.inventoryError) {
      try {
        const node = await this.note(id);
        if (node) {
          const incoming = (await this.store.pendingHooks()).some((hook) =>
            hook.kind === 'noteChangedRemotely' && hook.nodeId === id);
          await this.inventory(work, node, incoming);
        }
        work.inventoryError = undefined;
      } catch (error) {
        work.inventoryError = asError(error);
        throw error;
      } finally {
        this.onStatusChange();
      }
    }
    if (work.failedCheckpoint) await this.checkpoint(work, work.failedCheckpoint);
    if (!this.canRetry(work) || !work.needsRetry || await this.queuedCreate(id)) return;
    // An explicit retry can beat the persistence timer. Finish the same
    // transaction before interpreting the disk against its new baseline.
    const loaded = this.states.get(id);
    if (loaded?.pendingUpdates[0]?.ingestion && loaded.persistenceRetryTimer !== null) {
      this.retryScheduler.clear(loaded.persistenceRetryTimer);
      loaded.persistenceRetryTimer = null;
      this.startPersistence(loaded);
      await this.awaitDurable(loaded);
    }
    const node = await this.note(id);
    if (!node) return;
    const missing = await this.adapter.stat(node.path) === null;
    if (!this.canRetry(work)) return;
    try {
      if (missing && work.reconcileDisk && this.roleGate?.role() === 'viewer') {
        await this.restoreSynced(id);
        return;
      }
      const captured = work.disk && (work.disk.snapshot || missing && this.topDeleted?.()) ? work.disk : undefined;
      if (captured || !missing && (work.disk || work.reconcileDisk)) {
        // Ingestion can hand off to a generation that settles before its
        // write-back. Keep the disk job until the whole operation succeeds.
        work.reconcileDisk = true;
        await this.ingestDiskAfterStartup(id, captured?.text, missing);
        work.reconcileDisk = false;
      }
      if (!work.needsReplay || work.failedCheckpoint || !this.canRetry(work) || missing && !work.upload) return;
      // Leave can follow deletion of the placement. Replay the durable document
      // without taking the missing file as an empty edit or writing it back.
      const state = missing ? await this.state(id) : await this.stateForAttachment(id);
      if (!this.canRetry(work) || !work.needsReplay) return;
      state.replaying = true;
      await this.runOnce(state, false, false);
      // Keep the lifecycle free for live attachments while the relay settles.
      // Include edits received during that wait in the closed note's write-back.
      if (!work.live) await this.waitUntilSettled(state);
      if (!missing) await this.enqueueLifecycle(state, async () => {
        if (!this.canRetry(work) || !state.provider) return;
        work.reconcileDisk = true;
        await this.alignDiskBaseline(state);
        await this.performWriteBack(state);
        work.reconcileDisk = false;
      });
    } finally {
      const state = this.states.get(id);
      if (state) {
        state.replaying = false;
        if (!work.live) await this.enqueueLifecycle(state, () => this.releaseState(state));
      }
    }
  }

  private async queuedCreate(id: string): Promise<boolean> {
    return (await this.store.queued()).some((op) => op.type === 'create' && op.node_id === id);
  }

  private cancelRetries(): void {
    for (const work of this.notes.values()) this.replay.cancelTimer(work);
  }

  private retire(id: string): void {
    const work = this.workFor(id);
    work.retired = true;
    this.replay.cancelTimer(work);
    const state = this.states.get(id);
    if (state) {
      this.rejectSyncWaiters(state, new Error('Document ownership changed'));
      if (state.provider) this.destroyProvider(state, state.provider);
    }
  }

  private forgetPending(id: string): void {
    // Keep the retirement fence for late callbacks and queued jobs.
    const work = new NoteWork(id);
    work.retired = true;
    this.notes.set(id, work);
    this.onStatusChange();
  }

  private async ingestDiskAfterStartup(nodeId: string, snapshot?: string, missing = false): Promise<void> {
    const snapshotHash = snapshot === undefined ? undefined : await sha256(snapshot);
    const node = await this.note(nodeId);
    if (node === null) return;
    // Avoid loading an unchanged note. This preliminary read is never used to mutate a document. A marked note
    // still needs the lifecycle: a file that caught up must clear its marker.
    const work = this.workFor(nodeId);
    const reconciling = work.reconcileDisk && !work.disk;
    if (!missing && !reconciling && node.fileBehind === undefined
      && node.syncedSha256 === (snapshotHash ?? await sha256(await this.adapter.readText(node.path)))) {
      this.clearDiskChange(nodeId);
      return;
    }
    const state = await this.state(nodeId);
    await this.enqueueLifecycle(state, async () => {
      let recoveredRevocation = false;
      const currentNode = await this.note(nodeId);
      if (currentNode === null) return;
      // Deleted placements cannot supply a fresh read. Validate the captured
      // text and its merge base under the same lifecycle as the ingestion.
      if (missing && !work.disk?.snapshot) {
        const disk = work.disk;
        if (!disk || disk.text !== snapshot) return;
        const blocked = !this.topDeleted?.() || !currentNode.diskBaseline || !sameBytes(disk.baseline, currentNode.diskBaseline);
        if (!!disk.blocked !== blocked) {
          disk.blocked = blocked;
          this.onStatusChange();
        }
        if (blocked) return;
      }
      // Read and consume disk text under the same lifecycle as write-back and its baseline update.
      // A value captured before startup or queued work may describe the file before our own merged write.
      const text = snapshot ?? await this.adapter.readText(currentNode.path);
      const hash = snapshotHash ?? await sha256(text);
      const previousBaseline = state.diskDocument.getText(TEXT_KEY).toJSON();
      // A stale read carries no edit. Viewers wait for the authoritative restore or remote write-back
      // instead of writing a previous editor's snapshot during the role change.
      if (this.isStaleFile(state, text) || currentNode.fileBehind?.includes(hash)) {
        this.clearDiskChange(nodeId);
        state.fileBehindTexts.add(text);
        if (snapshot === undefined && this.roleGate?.role() !== 'viewer') await this.performWriteBack(state);
        return;
      }
      if (currentNode.syncedSha256 === hash) {
        this.clearDiskChange(nodeId);
        // The file caught up with the baseline: nothing is behind any more.
        if (currentNode.fileBehind !== undefined && text === previousBaseline) await this.clearFileBehind(state, currentNode);
        // A previous write can fail after the upload was acknowledged. The
        // unchanged file still needs the received edits from the durable log.
        if (reconciling && !state.needsServerDiskBaseline) await this.performWriteBack(state);
        return;
      }
      // An editor snapshot is not the file: record what the file actually holds alongside the baseline.
      const fileText = snapshot === undefined ? text : await this.readFileOrNull(currentNode.path);
      if (this.roleGate?.role() === 'viewer') return this.restoreState(state);
      if (!state.needsServerDiskBaseline) {
        if (await this.acknowledgeMatchingDisk(state, currentNode, text, hash, fileText, previousBaseline)) return;
        // Ingestion persists the baseline before write-back can update the hash.
        if (reconciling && text === previousBaseline) return this.performWriteBack(state);
      }
      if (!currentNode.noteUploadsTracked || text !== previousBaseline) {
        if (!missing) state.work.disk = { text, snapshot: snapshot !== undefined, baseline: currentNode.diskBaseline };
        this.onStatusChange();
      }
      const ingest = async () => {
        await this.ingestHandover(state, text);
        const node = await this.note(nodeId);
        if (!node) return;
        const fileBehind = await this.nextFileBehind(state, node, text, fileText, previousBaseline);
        const update = this.diffDisk(state, text);
        const ingestion = new DiskIngestion(nodeId, Y.encodeStateAsUpdate(state.diskDocument), fileBehind);
        const sequence = state.nextUpdateSequence;
        if (update) Y.applyUpdate(state.document, update, ingestion);
        // A concurrent deletion may already have removed these identities.
        // Advance just the baseline when Yjs emitted no local update.
        if (sequence === state.nextUpdateSequence) await this.store.mutate({ putNoteReceipts: [ingestion] });
        // A new generation is now visible even if its append is still pending.
        this.clearDiskChange(nodeId);
        await this.awaitDurable(state);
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
        if (this.disposed || this.networkPaused || state.work.retired) return;
        if (!missing) await this.performWriteBack(state);
        complete = true;
      } finally {
        state.onceActive = false;
      }
      if (complete && !state.work.live) {
        state.releaseRequested = true;
        await this.releaseState(state);
      } else if (state.work.live) {
        this.setStatus(state, 'live');
      }
    });
  }

  private clearDiskChange(id: string): void {
    const work = this.notes.get(id);
    if (!work?.disk) return;
    work.disk = undefined;
    this.onStatusChange();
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
      const fileBehind = await this.nextFileBehind(state, node, text, fileText, previousBaseline);
      // This receipt is local bookkeeping. The store validates the path and
      // revision before applying stats, even if the file moved during the save.
      await this.persistDiskReceipt(state, node, hash, diskState, fileBehind, stats);
      this.resetDiskDocument(state, diskState);
      state.needsServerDiskBaseline = false;
      this.clearDiskChange(node.id);
      return true;
    }
    return false;
  }

  private async runOnce(state: ManagedDoc, waitForSettlement: boolean, writeBack = true): Promise<void> {
    if (state.once === null) {
      const once = this.enqueueLifecycle(state, () => this.finishOnce(state, waitForSettlement, writeBack));
      state.once = once;
      void once.then(
        () => { if (state.once === once) state.once = null; },
        () => { if (state.once === once) state.once = null; },
      );
    }
    await state.once;
  }

  private async finishOnce(state: ManagedDoc, waitForSettlement: boolean, writeBack: boolean): Promise<void> {
    state.onceActive = true;
    let complete = false;
    try {
      if (this.isRevoked(state.nodeId)) return;
      this.setStatus(state, 'connecting');
      await this.connect(state);
      if (this.isRevoked(state.nodeId)) return;
      await this.awaitDurable(state);
      if (writeBack) await this.alignDiskBaseline(state);
      this.setStatus(state, state.work.live ? 'live' : 'once');
      if (waitForSettlement) await this.waitUntilSettled(state);
      if (this.disposed || this.networkPaused || state.work.retired) return;
      if (writeBack) await this.performWriteBack(state);
      complete = true;
    } finally {
      state.onceActive = false;
      if (!state.work.live) {
        state.releaseRequested = true;
        await this.releaseState(state);
      } else if (complete && !this.isRevoked(state.nodeId)) {
        this.setStatus(state, 'live');
      }
    }
  }

  private async performWriteBack(state: ManagedDoc, restoring = false): Promise<void> {
    const editorOwnsDisk = () => !restoring && this.roleGate?.role() !== 'viewer' && this.isOpenInEditor(state.nodeId);
    if (editorOwnsDisk()) return;
    await this.awaitDurable(state);

    while (true) {
      const startedNode = await this.note(state.nodeId);
      if (startedNode === null || editorOwnsDisk()) return;
      await this.rememberStaleFile(state, startedNode);
      const writes: Array<{ output: string; state: Uint8Array }> = [];
      let skipped = false;
      try {
        if (!restoring && this.roleGate?.role() !== 'viewer' && state.handoverBaseline !== undefined) {
          await this.ingestHandover(state, await this.adapter.readText(startedNode.path));
        }
        if ((restoring || this.roleGate?.role() === 'viewer') && !await this.adapter.pathExists(startedNode.path)) {
          // A crash before processText must leave durable text, never an empty restore residue.
          await this.adapter.createTextFile(startedNode.path, state.document.getText(TEXT_KEY).toJSON());
        }
        await this.adapter.processText(startedNode.path, (current) => {
          if (editorOwnsDisk()) {
            skipped = true;
            return current;
          }
          if (this.roleGate?.role() === 'viewer') {
            if (current !== state.diskDocument.getText(TEXT_KEY).toJSON()
              && current !== state.document.getText(TEXT_KEY).toJSON() && !this.isStaleFile(state, current)
              && !this.roleGate.isOwnText(startedNode.path, current)) this.roleGate.refusedWrite(startedNode.path);
          } else if (!this.isStaleFile(state, current) && (!restoring || current !== state.document.getText(TEXT_KEY).toJSON())) {
            // A writable save can win exclusive creation or race the subsequent write-back.
            this.applyDiskText(state, current);
          }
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
      await this.persistDiskReceipt(state, latest, hash, written.state, undefined, stats);
      state.fileBehindTexts.clear();
      this.clearDiskChange(state.nodeId);
      return;
    }
  }

  private persistDiskReceipt(
    state: ManagedDoc,
    node: LocalNode,
    syncedSha256: string,
    diskBaseline: Uint8Array,
    fileBehind: string[] | undefined,
    stats: Pick<LocalNode, 'mtime' | 'size'> | null,
  ): Promise<void> {
    return this.store.mutate({
      putNoteReceipts: [{
        nodeId: node.id, syncedSha256, diskBaseline, fileBehind,
        noteUploadsTracked: state.work.exchange ? node.noteUploadsTracked : true,
        file: stats ? { path: node.path, revision: node.revision, ...stats } : undefined,
      }],
    });
  }

  private stateForAttachment(nodeId: string): Promise<ManagedDoc> {
    const existing = this.states.get(nodeId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.loading.get(nodeId);
    if (pending !== undefined) return pending;
    return this.loadAttachmentState(nodeId);
  }

  private async loadAttachmentState(nodeId: string): Promise<ManagedDoc> {
    if (this.roleGate?.role() === 'viewer') return this.state(nodeId);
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
    if (this.notes.get(nodeId)?.retired) return Promise.reject(new Error('Document ownership changed'));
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
      work: this.workFor(nodeId),
      document,
      initialized: storedUpdates.length > 0,
      networkDocument,
      diskDocument,
      handoverBaseline: node?.handoverBaseline,
      fileBehindTexts,
      // A successful empty download has a disk receipt but emits no Yjs update.
      needsServerDiskBaseline: node?.diskBaseline === undefined && initialDiskText === undefined && storedUpdates.length === 0,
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
        state.initialized = true;
        if (origin === REMOTE_RELAY) return;
        this.retainUpdate(state, update, 'local', origin instanceof DiskIngestion ? origin : undefined);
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
    ingestion?: DiskIngestion,
  ): void {
    state.pendingUpdates.push({
      sequence: ++state.nextUpdateSequence,
      update: update.slice(),
      uploadId: direction === 'local' ? newId() : undefined,
      ingestion,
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
        if (pending.ingestion) {
          // Replay retries this pair together. A tree rename can change the
          // row in the meantime, so patch only the document-owned fields.
          await this.store.mutate({
            appendUpdates: [{ nodeId: state.nodeId, update: pending.update, uploadId: pending.uploadId }],
            putNoteReceipts: [pending.ingestion],
          });
        } else await this.store.appendUpdate(state.nodeId, pending.update, pending.uploadId);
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
        state.work.upload = { uploadId: pending.uploadId };
        Y.applyUpdate(state.networkDocument, pending.update, LOCAL_RELAY);
        this.replay.schedule(state.work);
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

  private async revokeMissingGrants(ids: string[]): Promise<void> {
    if (this.checkAccess) {
      const decision = this.checkAccess('refusal');
      // The refusal pauses the network synchronously. A further reset
      // while the listing is pending supersedes this per-note decision.
      const epoch = this.networkEpoch;
      if (await decision !== 'unchanged' || epoch !== this.networkEpoch || this.accessReady?.() === false) {
        throw new DocumentTransportReset();
      }
    }
    this.ensureActive();
    for (const id of ids) {
      const state = this.states.get(id);
      if (state) this.revokeState(state);
      else this.workFor(id).revoked = true;
    }
  }

  private ensureTransport(state: ManagedDoc): void {
    this.ensureActive();
    if (this.networkPaused || state.work.retired || this.accessReady?.() === false) {
      throw new DocumentTransportReset();
    }
  }

  private async runConnect(state: ManagedDoc): Promise<void> {
    this.ensureTransport(state);
    const epoch = this.networkEpoch;
    let provider = state.provider;
    if (provider?.synced === true) {
      void this.sharedSocket().connect();
      return;
    }
    if (await this.queuedCreate(state.nodeId)) throw new Error('Document creation is still queued');
    if (epoch !== this.networkEpoch) throw new DocumentTransportReset();
    this.ensureTransport(state);
    // The pass request can outlive this manager. Retiring a closed-note replay
    // must free its lifecycle even if the transport never answers.
    const cancelled = new Promise<never>((_, reject) => { state.cancelPassWait = reject; });
    const grants = await Promise.race([this.passes.get([state.nodeId]), cancelled])
      .finally(() => { state.cancelPassWait = undefined; });
    this.ensureTransport(state);
    if (epoch !== this.networkEpoch) throw new DocumentTransportReset();
    if (!grants.has(state.nodeId)) {
      return this.revokeMissingGrants([state.nodeId]);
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
      // A refusal resets transport immediately. Let its authenticated listing
      // retire the root before the interrupted startup hook can tear it down.
      if (provider.refusal) await provider.refusal;
      if (state.provider === provider) this.destroyProvider(state, provider);
      throw error;
    }
  }

  private createProvider(state: ManagedDoc): DocumentProvider {
    let provider!: DocumentProvider;
    const refuse = () => provider.refusal ??= this.revokeMissingGrants([state.nodeId]).catch(() => undefined);
    let exchanging = false;
    let submitted: string | undefined;
    provider = new DocumentProvider({
      name: state.nodeId,
      // Every provider has its own address on the shared socket: replies to a released provider
      // for this note (an update acknowledgement, the answer to its Close) must never reach its successor.
      sessionAwareness: true,
      document: state.networkDocument,
      websocketProvider: this.sharedSocket(),
      token: async () => {
        this.ensureTransport(state);
        const current = await this.passes.get([state.nodeId]);
        this.ensureTransport(state);
        if (state.provider !== provider) throw new Error('Document provider was retired');
        const grant = current.get(state.nodeId);
        if (grant === undefined) {
          await refuse();
          throw new Error('No sync pass was issued for this note');
        }
        return grant.pass;
      },
      onAuthenticated: ({ scope }) => {
        if (state.provider === provider && scope === 'readonly' && this.roleGate?.role() !== 'viewer') {
          void refuse();
        }
      },
      onSynced: () => {
        if (state.provider !== provider) return;
        // An empty server document can sync without an update. Otherwise wait
        // for persistence to expose the network update to the editor.
        if (!state.pendingUpdates.length) state.initialized = true;
        this.resolveSyncWaiters(state);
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
          submitted = state.work.upload?.uploadId;
          return;
        }
        if (number !== 0 || !exchanging) return;
        exchanging = false;
        state.work.exchange = false;
        if (submitted !== undefined) void this.checkpoint(state.work, submitted);
        this.resolveSettledWaiters(state);
      },
    });
    return provider;
  }

  /** Serialize the generations captured at relay callbacks, including retries after an IDB failure. */
  private checkpoint(work: NoteWork, uploadId: string): Promise<void> {
    const previous = work.checkpoint ?? Promise.resolve();
    const write = previous.then(async () => {
      if (work.upload?.uploadId !== uploadId) return;
      try {
        if (await this.store.acknowledgeNote(work.id, uploadId) && work.upload?.uploadId === uploadId) {
          work.upload = undefined;
          this.onStatusChange();
        }
      } catch {
        if (work.upload?.uploadId === uploadId) work.failedCheckpoint = uploadId;
      }
    }).finally(() => {
      if (work.checkpoint === write) work.checkpoint = undefined;
      if (work.failedCheckpoint !== work.upload?.uploadId) work.failedCheckpoint = undefined;
      this.replay.schedule(work);
    });
    work.checkpoint = write;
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
    if (this.sharedSocketSource || this.observedSocket === socket) return;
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
    if (this.accessReady && this.checkAccess) {
      // The runtime pauses every provider for this root and owns the single restart.
      void this.checkAccess('kick').catch(() => undefined);
      return;
    }
    if (this.checkAccess !== undefined) {
      this.cancelRenewal(state);
      this.rejectSyncWaiters(state, new Error('Document access is being checked'));
      this.destroyProvider(state, provider);
      void this.checkAccess('kick').then((result) => {
        if (result === 'unchanged' && !this.disposed) this.queueRenewal(state, null);
      }).catch((error: unknown) => this.renewalFailed(state, asError(error)));
      return;
    }
    state.work.revoked = true;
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
      this.networkPaused || this.accessReady?.() === false
      || state.renewalQueued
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
        await this.revokeMissingGrants([state.nodeId]);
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
    this.setStatus(state, state.work.live ? 'live' : 'once');
  }

  private renewalFailed(state: ManagedDoc, error: Error): void {
    if (
      this.disposed || this.networkPaused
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
    // destroy() flushes buffered document updates. Detach first on invalidation.
    if (this.networkPaused || this.disposed) provider.detach();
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
    await state.work.checkpoint;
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
      state.work.live
      || state.work.retired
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
      state.work.live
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
    const pending = state.work.upload;
    if (pending) pending.closedText = state.document.getText(TEXT_KEY).toJSON();
    this.cancelStateTimers(state);
    state.document.off('update', state.onDocumentUpdate);
    state.networkDocument.off('update', state.onNetworkUpdate);
    state.document.destroy();
    state.networkDocument.destroy();
    state.diskDocument.destroy();
    this.states.delete(state.nodeId);
    this.replay.schedule(state.work);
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
      if (uploadId !== undefined) state.work.upload = { uploadId };
      Y.applyUpdate(state.document, update, REMOTE_RELAY);
      Y.applyUpdate(state.networkDocument, update, LOCAL_RELAY);
      if (uploadId !== undefined) {
        this.onStatusChange();
        this.replay.schedule(state.work);
      }
      state.diskDocument.destroy();
      state.diskDocument = baseline;
      baseline = undefined;
      state.handoverBaseline = undefined;
      state.fileBehindTexts.clear();
      state.work.ingestedHandover = Y.encodeStateAsUpdate(state.document);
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
    const update = this.diffDisk(state, text);
    if (update) Y.applyUpdate(state.document, update, 'disk');
  }

  private diffDisk(state: ManagedDoc, text: string): Uint8Array | undefined {
    const updates: Uint8Array[] = [];
    const capture = (update: Uint8Array) => updates.push(update);
    state.diskDocument.on('update', capture);
    try {
      applyTextDiff(state.diskDocument.getText(TEXT_KEY), text, 'disk');
    } finally {
      state.diskDocument.off('update', capture);
    }
    return updates.length ? Y.mergeUpdates(updates) : undefined;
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
    if (node !== null) await this.store.mutate({
      putNodes: [{ ...node, diskBaseline: baseline, handoverBaseline: undefined,
        noteUploadsTracked: state.work.exchange ? node.noteUploadsTracked : true }],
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
    } else if (state.work.live && state.provider !== null) this.setStatus(state, 'live');
    else if (state.onceActive && state.provider !== null) this.setStatus(state, 'once');
    else this.setStatus(state, 'inactive');
  }

  private setStatus(state: ManagedDoc, kind: NoteStateKind, error?: Error): void {
    state.status = { kind, error: error?.message ?? null };
    this.onStatusChange();
  }

  private isRevoked(nodeId: string): boolean {
    return this.notes.get(nodeId)?.revoked === true;
  }

  private async refreshRevocation(nodeId: string): Promise<boolean> {
    const grants = await this.passes.refresh([nodeId]);
    if (!grants.has(nodeId)) return false;
    this.clearRevocation(nodeId);
    return true;
  }

  private clearRevocation(nodeId: string): void {
    this.workFor(nodeId).revoked = false;
    const state = this.states.get(nodeId);
    if (state !== undefined && state.status.kind === 'revoked') this.setStatus(state, 'inactive');
  }

  private revokeState(state: ManagedDoc): void {
    state.work.revoked = true;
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

type OwnerNoteAdapter = Pick<RawVaultAdapter, 'stat' | 'readBinary' | 'fileRevision' | 'processText'>;

/** A closed editor can have a newer log, or a baseline ahead of an older Y3 save. */
export async function ownerCacheAhead(store: LocalStore, node: LocalNode): Promise<boolean> {
  if (node.fileBehind?.length) return true;
  const updates = await store.updates(node.id);
  if (!updates.length) return false;
  if (!node.diskBaseline) return true;
  if (updates.length === 1 && sameBytes(node.diskBaseline, updates[0])) return false;
  return cachedText(updates) !== cachedText([node.diskBaseline]);
}

/** Never wait for a transfer while holding the placement queue. Each read owns its own lease. */
async function readOwnerNote(adapter: OwnerNoteAdapter, byteBudget: ByteBudget, path: string, revision: number, hash: boolean) {
  const stat = await adapter.stat(path, true);
  if (!stat || !Number.isSafeInteger(stat.size) || stat.size < 0 || adapter.fileRevision(path) !== revision) return null;
  const release = byteBudget.tryRead(stat.size);
  if (!release) return null;
  try {
    const bytes = await adapter.readBinary(path);
    if (bytes.length !== stat.size) return null;
    const digest = hash ? await sha256Bytes(bytes) : undefined;
    if (adapter.fileRevision(path) !== revision) return null;
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), digest, ...stat };
  } finally { release(); }
}

/** Only a stable read of the exact replacement authorizes trash at a new revision. */
export async function prepareOwnerNote(adapter: OwnerNoteAdapter, byteBudget: ByteBudget, store: LocalStore,
  node: LocalNode, path: string, revision: number, live: { text: string; revision: number | null } | undefined,
  verify: () => Promise<boolean>): Promise<number | null> {
  const disk = await readOwnerNote(adapter, byteBudget, path, revision, !node.diskBaseline || !!node.fileBehind);
  if (!disk) return null;
  // The synced hash can lag an ingest, or match a later revert. Y3 also
  // recognizes older saves while the file is catching up with the editor.
  const behind = disk.digest && node.fileBehind?.includes(disk.digest);
  if (!behind && node.diskBaseline) {
    if (disk.text !== cachedText([node.diskBaseline])) return revision;
  } else if (!behind) {
    // Legacy rows have no exact baseline. Require corroborating disk evidence.
    if (live && live.revision !== revision) return live.revision === null ? null : revision;
    if (disk.digest !== node.syncedSha256) {
      const changed = disk.size !== node.size || disk.mtime !== node.mtime;
      return !live && node.syncedSha256 && changed ? revision : null;
    }
    if (disk.size !== node.size) return null;
  }
  let text = live?.text;
  if (text === undefined) {
    const updates = await store.updates(node.id);
    if (updates.length) text = cachedText(updates);
    else if (behind && node.diskBaseline) text = cachedText([node.diskBaseline]);
    else return null;
  }
  if (disk.text === text) return revision;
  if (!await verify() || adapter.fileRevision(path) !== revision) return null;
  const replacement = text;
  let applied = false;
  await adapter.processText(path, (current) => {
    applied = current === disk.text;
    return applied ? replacement : current;
  });
  if (!applied) return null;
  const written = adapter.fileRevision(path);
  if (written === null) return null;
  const actual = await readOwnerNote(adapter, byteBudget, path, written, false);
  return actual?.text === replacement ? written : null;
}

export function cachedText(updates: readonly Uint8Array[]): string {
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
