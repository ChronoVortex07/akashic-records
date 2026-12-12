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
import {
  defaultRetryScheduler, INITIAL_RETRY_MS, MAX_RETRY_MS, NoteReplayQueue, NoteWork, type RetryScheduler, type RetryTimer,
} from './noteReplay';
import { PassCache, type PassApi } from './passes';
import type { LocalNode, LocalStore } from './store';
import { ownedTreeNodes, type DocHooks } from './tree';
import type { RoleGate } from './roleGate';

const LOCAL_RELAY = Symbol('akashic-local-relay');
const REMOTE_RELAY = Symbol('akashic-remote-relay');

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
  editorState?: Uint8Array;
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
  work: NoteWork;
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
  retryScheduler?: RetryScheduler;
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
  private readonly retryScheduler: RetryScheduler;
  private readonly onStatusChange: () => void;
  private readonly onAwarenessChange: (nodeId: string) => void;
  private readonly states = new Map<string, ManagedDoc>();
  private readonly loading = new Map<string, Promise<ManagedDoc>>();
  private readonly notes = new Map<string, NoteWork>();
  private readonly replay: NoteReplayQueue;
  private networkPaused = false;
  private startup: Promise<void>;
  private startupRetry?: RetryTimer;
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
    this.retryScheduler = deps.retryScheduler ?? defaultRetryScheduler();
    this.replay = new NoteReplayQueue(this.retryScheduler,
      (work) => this.canRetry(work) && work.needsRetry, (work) => this.replayNote(work));
    this.startup = this.startInventory();
  }

  /** The root-wide reads precede per-note retries. A rejected read must not
   * leave every entry point waiting on the same rejected promise forever. */
  private startInventory(delay = INITIAL_RETRY_MS): Promise<void> {
    // A transient root read failure can precede even the first observation
    // of an editor save. Retry inventory once before deferring to backoff.
    const startup = Promise.resolve().then(() => this.reconcileStartup()).catch((error: unknown) => {
      if (this.disposed || delay !== INITIAL_RETRY_MS) throw error;
      return this.reconcileStartup();
    });
    void startup.then(() => this.retryPendingNotes(), () => {
      if (this.disposed) return;
      this.startupRetry = this.retryScheduler.set(() => {
        this.startupRetry = undefined;
        this.startup = this.startInventory(Math.min(MAX_RETRY_MS, delay * 2));
      }, delay);
    });
    return startup;
  }

  private workFor(id: string): NoteWork {
    let work = this.notes.get(id);
    if (!work) {
      work = new NoteWork(id);
      this.notes.set(id, work);
    }
    return work;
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
    }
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
    const ids = new Set<string>();
    for (const work of this.notes.values()) if (work.upload || work.disk) ids.add(work.id);
    for (const [id, state] of this.states) {
      if (state.pendingUpdates.some((update) => update.uploadId !== undefined)) ids.add(id);
    }
    return ids;
  }

  pendingAccessText(): ReadonlyMap<string, string> {
    const texts = new Map<string, string>();
    for (const id of this.pendingNoteIds()) {
      const state = this.states.get(id);
      const work = this.notes.get(id)!;
      const disk = work.disk;
      const text = disk && !state?.pendingUpdates.some((update) => update.uploadId !== undefined)
        ? disk.text : state?.document.getText(TEXT_KEY).toJSON() ?? work.upload?.closedText;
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
      // A modify event can finish a paused replay by recording a receipt
      // alone. Release that closed document even when it needed no provider.
      const state = this.states.get(nodeId);
      if (state && !state.work.live && !state.work.retry && !state.work.needsRetry) {
        await this.enqueueLifecycle(state, () => this.releaseState(state));
      }
    } catch (error) {
      const work = this.workFor(nodeId);
      if (text !== undefined && !work.disk && !work.reconcileDisk) work.disk = { text, snapshot: true };
      work.reconcileDisk = true;
      throw error;
    } finally {
      this.replay.schedule(this.workFor(nodeId));
    }
  }

  async writeBack(nodeId: string): Promise<void> {
    this.ensureActive();
    await this.ready(nodeId);
    this.ensureActive();
    try {
      const state = await this.state(nodeId);
      this.ensureActive();
      await this.enqueueLifecycle(state, () => this.performWriteBack(state));
    } catch (error) {
      const work = this.workFor(nodeId);
      work.reconcileDisk = true;
      this.replay.schedule(work);
      throw error;
    }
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
      await this.store.mutate({
        putNoteReceipts: [{ nodeId, diskBaseline: Y.encodeStateAsUpdate(state.document), fileBehind: undefined }],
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
      if (node === null) return;
      const stats = await this.adapter.stat(node.path);
      if (stats === null) return;
      const work = this.workFor(nodeId);
      // A new tree hook can arrive after inventory. Remember the placeholder
      // before loading any received updates or waiting for a pass.
      if (!work.disk && !work.upload && initialPlaceholder(node, stats.size)) work.placeholder = true;
      work.retired = false;
      if (this.isRevoked(nodeId)) {
        const grants = await this.passes.refresh([nodeId]);
        if (!grants.has(nodeId)) throw new Error('Document access has not been restored');
        work.revoked = false;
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
  resetNetwork(nodeIds?: Iterable<string>): void {
    this.networkPaused = true;
    this.cancelRetries();
    const error = new Error('Document transport was reset');
    const requested = nodeIds ?? [...this.notes.values()].filter((work) => work.live).map((work) => work.id);
    for (const nodeId of requested) this.passes.invalidate(nodeId);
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
    const creates = new Set((await this.store.queued()).filter((op) => op.type === 'create').map((op) => op.node_id));
    const requested = [...new Set(nodeIds)].filter((id) => !creates.has(id));
    const grants = await this.passes.refresh(requested);
    await Promise.all(requested.map(async (nodeId) => {
      if (!grants.has(nodeId)) {
        const loaded = this.states.get(nodeId);
        if (loaded !== undefined) this.revokeState(loaded);
        else this.workFor(nodeId).revoked = true;
        return;
      }
      this.workFor(nodeId).revoked = false;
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
      return state?.work.live ? [[id, Y.encodeStateAsUpdate(state.document)] as const] : [];
    }));
    await this.startup;
    for (const nodeId of nodeIds) {
      const baseline = baselines.get(nodeId);
      if (baseline !== undefined) {
        await this.store.mutate({ putNoteReceipts: [{ nodeId, handoverBaseline: baseline }] });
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
    if (this.startupRetry !== undefined) this.retryScheduler.clear(this.startupRetry);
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

  private async reconcileStartup(): Promise<void> {
    const nodes = ownedTreeNodes(await this.store.nodes()).filter((node) => node.kind === 'note');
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
    if (node.unreceiptedWrite) {
      // Restore the same completed-write path used on an in-process retry.
      // The previous hash and file-behind markers predate this write.
      const journal = node.unreceiptedWrite;
      const legacy = !(journal instanceof Uint8Array);
      const state = legacy ? journal.legacySave : journal;
      const output = cachedText([state]);
      work.reconcileDisk = true;
      const text = await this.adapter.readText(node.path);
      if (!viewer && (legacy || text !== output || missingUpdate(Y.mergeUpdates(updates), state))) {
        work.disk = { text, snapshot: false };
      }
      return;
    }
    work.placeholder = incoming && !work.upload && initialPlaceholder(node, stats.size);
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
    if (incoming && (node.diskBaseline ? cachedText([node.diskBaseline]) === text
      : text === '' || updates.length > 0 && cachedText(updates) === text)) return;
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
    work.disk = { text, snapshot: false };
    // The file itself confirms this exact save before any exchange. Retain
    // those identities even if the next read sees a later edit.
    if (!node.noteUploadsTracked && work.exchange && !node.handoverBaseline && cachedText(updates) === text) {
      await this.journalWrite(node.id, { legacySave: Y.mergeUpdates(updates) });
    }
  }

  private async ready(nodeId: string): Promise<void> {
    await this.startup;
    const work = this.notes.get(nodeId);
    // A replay may be waiting for a relay acknowledgement. Its future
    // write-back must not block TreeSync or a promotion to a live editor.
    if (work && (work.disk || work.inventoryError || work.reconcileDisk && !this.states.get(nodeId)?.replaying)) {
      await this.replay.enqueue(work);
    }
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

  private async replayNote(work: NoteWork): Promise<void> {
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
    const node = await this.note(id);
    if (!node) return;
    const missing = await this.adapter.stat(node.path) === null;
    if (!this.canRetry(work)) return;
    try {
      if (work.disk?.snapshot || !missing && (work.disk || work.reconcileDisk && !work.placeholder)) {
        // Ingestion can hand off to a generation that settles before its
        // write-back. Keep the disk job until the whole operation succeeds.
        work.reconcileDisk = true;
        await this.ingestDiskAfterStartup(id, work.disk?.snapshot ? work.disk.text : undefined);
      }
      if (!work.needsReplay || work.failedCheckpoint || !this.canRetry(work) || missing && !work.upload) return;
      // Leave can follow deletion of the placement. Replay the durable document
      // without taking the missing file as an empty edit or writing it back.
      const state = missing ? await this.state(id) : await this.stateForAttachment(id);
      if (!this.canRetry(work) || !work.needsReplay) return;
      state.replaying = true;
      if (!missing) work.reconcileDisk = true;
      await this.runOnce(state, false, false);
      // Keep the lifecycle free for live attachments while the relay settles.
      // Include edits received during that wait in the closed note's write-back.
      if (!work.live) await this.waitUntilSettled(state);
      if (!missing) await this.enqueueLifecycle(state, async () => {
        if (!this.canRetry(work) || !state.provider) return;
        await this.alignDiskBaseline(state);
        await this.performWriteBack(state);
      });
    } finally {
      const state = this.states.get(id);
      if (state) {
        state.replaying = false;
        if (!work.live) {
          try {
            await this.enqueueLifecycle(state, () => this.releaseState(state));
          } catch (error) {
            this.setStatus(state, 'persistence_retry', asError(error));
            this.scheduleReleaseRetry(state);
          }
        }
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

  // A modify event identifies a note, not the bytes saved. A transient
  // lookup failure must not defer the first observation to a later save.
  private async saveNode(nodeId: string): Promise<LocalNode | null> {
    return this.note(nodeId).catch(() => this.note(nodeId));
  }

  private async ingestDiskAfterStartup(nodeId: string, snapshot?: string): Promise<void> {
    const snapshotHash = snapshot === undefined ? undefined : await sha256(snapshot);
    const node = await this.saveNode(nodeId);
    if (node === null) return;
    // Avoid loading an unchanged note. This preliminary read is never used to mutate a document. A marked note
    // still needs the lifecycle: a file that caught up must clear its marker.
    const work = this.workFor(nodeId);
    const reconciling = work.reconcileDisk && !work.disk;
    if (!node.unreceiptedWrite && !reconciling && node.fileBehind === undefined
      && node.syncedSha256 === (snapshotHash ?? await sha256(await this.adapter.readText(node.path)))) {
      this.clearDiskChange(nodeId);
      work.reconcileDisk = false;
      return;
    }
    const state = await this.state(nodeId);
    await this.enqueueLifecycle(state, async () => {
      let recoveredRevocation = false;
      // The lifecycle can have completed another save since the preliminary read.
      let currentNode = await this.saveNode(nodeId);
      if (currentNode?.unreceiptedWrite) {
        await this.recordWrite(state, currentNode, currentNode.unreceiptedWrite, null);
        currentNode = await this.saveNode(nodeId);
      }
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
        else work.reconcileDisk = false;
        return;
      }
      if (currentNode.syncedSha256 === hash) {
        this.clearDiskChange(nodeId);
        // The file caught up with the baseline: nothing is behind any more.
        if (currentNode.fileBehind !== undefined && text === previousBaseline) await this.clearFileBehind(state, currentNode);
        // A previous write can fail after the upload was acknowledged. The
        // unchanged file still needs the received edits from the durable log.
        if (reconciling && !state.needsServerDiskBaseline) await this.performWriteBack(state);
        else work.reconcileDisk = false;
        return;
      }
      // An editor snapshot is not the file: record what the file actually holds alongside the baseline.
      const fileText = snapshot === undefined ? text : await this.readFileOrNull(currentNode.path);
      if (await this.preserveViewerText(state, currentNode, text)) return;
      if (!state.needsServerDiskBaseline) {
        if (await this.acknowledgeMatchingDisk(state, currentNode, text, hash, fileText, previousBaseline)) return;
        // Ingestion persists the baseline before write-back can update the hash.
        if (reconciling && text === previousBaseline) return this.performWriteBack(state);
      }
      if (!currentNode.noteUploadsTracked || text !== previousBaseline) {
        state.work.disk = { text, snapshot: snapshot !== undefined };
        this.onStatusChange();
      }
      // The checkpoint can finish while the socket is being torn down. From
      // here on, the disk job has a lifetime independent of the upload.
      work.reconcileDisk = true;
      const ingest = async () => {
        if (state.handoverBaseline !== undefined) await this.ingestHandover(state, text);
        else await this.ingestText(state, currentNode, text, fileText, previousBaseline);
        this.clearDiskChange(nodeId);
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
        await this.performWriteBack(state);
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
    if (state.document.getText(TEXT_KEY).toJSON() !== text) return false;
    const diskState = Y.encodeStateAsUpdate(state.document);
    // Only the actual file confirms these identities. An editor snapshot
    // can still be ahead of the file and follows the file-behind path.
    const work = state.work;
    const legacy = work.disk && work.exchange && !node.noteUploadsTracked && !work.upload;
    if (fileText === text) await this.journalWrite(node.id, legacy ? { legacySave: diskState } : diskState);
    // Received updates are exposed only after their append. Local typing
    // can be visible earlier, so its append must precede the receipt.
    if (state.pendingUpdates.some((update) => update.uploadId !== undefined)) {
      await this.awaitDurable(state);
    }
    // The append can have committed since we read the file. Match the
    // receipt against its durable snapshot, keeping the original path and
    // revision for the file stats.
    const sharedSave = (await this.note(node.id))?.sharedSave;
    const stats = await this.adapter.stat(node.path);
    const behind = await this.nextFileBehind(state, node, text, fileText, previousBaseline);
    await this.persistDiskReceipt(state, { ...node, sharedSave }, hash, diskState, behind.hashes, stats,
      legacy ? { text } : undefined);
    state.fileBehindTexts = behind.texts;
    this.resetDiskDocument(state, diskState);
    state.needsServerDiskBaseline = false;
    work.reconcileDisk = false;
    this.clearDiskChange(node.id);
    return true;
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
    if (editorOwnsDisk()) {
      state.work.reconcileDisk = false;
      return;
    }
    state.work.reconcileDisk = true;
    await this.awaitDurable(state);

    while (true) {
      const startedNode = await this.note(state.nodeId);
      if (startedNode === null || editorOwnsDisk()) return;
      if (startedNode.unreceiptedWrite) {
        await this.recordWrite(state, startedNode, startedNode.unreceiptedWrite, null);
        continue;
      }
      await this.rememberStaleFile(state, startedNode);
      const writes: Array<{ output: string; state: Uint8Array }> = [];
      let skipped = false;
      let preserve: string | undefined;
      let racingEdit: string | undefined;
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
          } else if (!this.isStaleFile(state, current)
            && current !== state.diskDocument.getText(TEXT_KEY).toJSON()
            && current !== state.document.getText(TEXT_KEY).toJSON()) {
            // Keep the racing save intact until its Yjs update and baseline
            // commit together, then recheck the actual file in processText.
            racingEdit = current;
            return current;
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
      if (racingEdit !== undefined) {
        await this.ingestText(state, startedNode, racingEdit, racingEdit, state.diskDocument.getText(TEXT_KEY).toJSON());
        continue;
      }
      if (preserve !== undefined) {
        await this.roleGate!.rescue(startedNode.path, preserve);
        rescued = preserve;
        continue;
      }
      const written = writes[0];
      if (written === undefined) throw new Error('Atomic note write did not process the note text');

      // processText is outside IndexedDB. Its first store operation records
      // exactly what landed, before any stat, row refresh or hash receipt.
      await this.journalWrite(state.nodeId, written.state);
      const stats = await this.adapter.stat(startedNode.path);
      const latest = await this.note(state.nodeId);
      if (latest === null) return;
      if (!sameNode(startedNode, { ...latest, unreceiptedWrite: undefined })) {
        // Preserve what landed, without attributing stats to a new path.
        await this.recordWrite(state, startedNode, written.state, null);
        continue;
      }
      if (stats === null) throw new Error('The synced note disappeared during write-back');
      await this.recordWrite(state, startedNode, written.state, stats);
      if (!state.work.live && state.document.getText(TEXT_KEY).toJSON() !== written.output) continue;
      state.work.reconcileDisk = false;
      this.clearDiskChange(state.nodeId);
      return;
    }
  }

  private async journalWrite(nodeId: string, write: NonNullable<LocalNode['unreceiptedWrite']>): Promise<void> {
    const journalNoteWrites = [{ nodeId, write }];
    try {
      await this.store.mutate({ journalNoteWrites });
    } catch (error) {
      // A vault save cannot be rolled back. Retry the same idempotent
      // observation before handing the failed operation back to the queue.
      await this.store.mutate({ journalNoteWrites });
      throw error;
    }
  }

  /** Replaying a completed write must use the bytes that actually landed,
   * even if the vault now contains a subsequent edit. Only the first attempt
   * has file stats that can be attributed to that write. */
  private async recordWrite(
    state: ManagedDoc, node: LocalNode, write: NonNullable<LocalNode['unreceiptedWrite']>,
    stats: Pick<LocalNode, 'mtime' | 'size'> | null,
  ): Promise<void> {
    await this.awaitDurable(state);
    const legacy = !(write instanceof Uint8Array);
    const diskState = legacy ? write.legacySave : write;
    const output = cachedText([diskState]);
    // A process can stop after journaling a visible editor save but
    // before its local append. Consume the journal only in the transaction
    // that also restores any missing identities and their upload.
    const writable = this.roleGate?.role() !== 'viewer';
    const update = writable && node.unreceiptedWrite && !legacy
      ? missingUpdate(Y.encodeStateAsUpdate(state.document), diskState) : undefined;
    const upload = writable && (legacy || update) ? { text: output, update } : undefined;
    await this.persistDiskReceipt(state, node, await sha256(output), diskState, undefined, stats, upload);
    this.resetDiskDocument(state, diskState);
    state.needsServerDiskBaseline = false;
    state.work.placeholder = false;
    state.fileBehindTexts.clear();
  }

  private async persistDiskReceipt(
    state: ManagedDoc,
    node: LocalNode,
    syncedSha256: string,
    diskBaseline: Uint8Array,
    fileBehind: string[] | undefined,
    stats: Pick<LocalNode, 'mtime' | 'size'> | null,
    upload?: { text: string; update?: Uint8Array },
  ): Promise<void> {
    const uploadId = upload && newId();
    // An older journal can outlive a newer editor append. Only consume
    // the generation covered by these exact file identities. The store
    // also checks the id in case typing races the receipt transaction.
    const shared = node.sharedSave;
    const consumeSharedSave = shared && !missingUpdate(diskBaseline, shared.state) ? shared.uploadId : undefined;
    await this.store.mutate({
      ...(uploadId ? { appendUpdates: [{ nodeId: node.id, update: upload?.update ?? Y.mergeUpdates([]), uploadId }] } : {}),
      putNoteReceipts: [{
        nodeId: node.id, syncedSha256, diskBaseline, fileBehind, consumeSharedSave,
        noteUploadsTracked: uploadId || !state.work.exchange ? true : node.noteUploadsTracked,
        file: stats ? { path: node.path, revision: node.revision, ...stats } : undefined,
      }],
    });
    if (uploadId) {
      if (upload?.update) {
        Y.applyUpdate(state.document, upload.update, REMOTE_RELAY);
        this.publishLocal(state, upload.update, uploadId);
        this.onStatusChange();
      } else state.work.upload = { uploadId, closedText: upload?.text };
      state.work.exchange = false;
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
    const work = this.workFor(nodeId);
    // Upgrade already-tracked logs written before editor snapshots were
    // stored with appends. Freeze their identities before the first provider
    // can append relay content or checkpoint the old generation.
    if (node?.noteUploadsTracked && work.upload && !node.sharedSave && !node.unreceiptedWrite
      && node.diskBaseline && !node.handoverBaseline && !node.fileBehind) {
      const previous = cachedText([node.diskBaseline]);
      if (previous !== document.getText(TEXT_KEY).toJSON() && node.syncedSha256 === await sha256(previous)) {
        const sharedSave = { uploadId: work.upload.uploadId, state: Y.encodeStateAsUpdate(document) };
        await this.store.mutate({ putNoteReceipts: [{ nodeId, sharedSave }] });
      }
    }
    if (work.placeholder && node && !node.diskBaseline) {
      // Commit the empty file's identities before a provider can append
      // received content. A later non-empty file may be local typing.
      await this.store.mutate({ putNoteReceipts: [{ nodeId, diskBaseline: Y.mergeUpdates([]) }] });
    }
    const diskDocument = node?.diskBaseline === undefined && !work.placeholder ? cloneDocument(document) : new Y.Doc();
    if (node?.diskBaseline !== undefined) Y.applyUpdate(diskDocument, node.diskBaseline);
    if (node?.diskBaseline === undefined && initialDiskText !== undefined && !work.placeholder) {
      applyTextDiff(diskDocument.getText(TEXT_KEY), initialDiskText, 'disk');
    }
    const state: ManagedDoc = {
      nodeId,
      work,
      document,
      networkDocument,
      diskDocument,
      handoverBaseline: node?.handoverBaseline,
      fileBehindTexts,
      needsServerDiskBaseline: !work.placeholder && !node?.diskBaseline
        && initialDiskText === undefined && storedUpdates.length === 0,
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
      editorState: direction === 'local' && this.isOpenInEditor(state.nodeId)
        ? Y.encodeStateAsUpdate(state.document) : undefined,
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
        const { update, uploadId, editorState } = pending;
        await this.store.appendUpdate(state.nodeId, update, uploadId, editorState);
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
        this.publishLocal(state, pending.update, pending.uploadId);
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

  /** Only committed updates reach the provider. A concurrent remote deletion
   * can absorb a staged delta during the IDB await. In that case Yjs emits
   * nothing, so ask the relay to confirm the state vector. Never reset an
   * exchange's counter while an earlier submission is still in flight. */
  private publishLocal(state: ManagedDoc, update: Uint8Array, uploadId: string): void {
    state.work.upload = { uploadId };
    const provider = state.provider;
    let emitted = false;
    const observe = () => { emitted = true; };
    state.networkDocument.on('update', observe);
    try {
      Y.applyUpdate(state.networkDocument, update, LOCAL_RELAY);
    } finally {
      state.networkDocument.off('update', observe);
    }
    if (!emitted && provider) {
      const confirm = () => {
        if (state.provider !== provider || state.work.upload?.uploadId !== uploadId) return;
        if (provider.hasUnsyncedChanges) state.settledWaiters.add(confirm);
        else provider.startSync();
      };
      confirm();
    }
    this.replay.schedule(state.work);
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
    if (this.networkPaused || state.work.retired) throw new Error('Document transport was reset');
  }

  private async runConnect(state: ManagedDoc): Promise<void> {
    this.ensureTransport(state);
    let provider = state.provider;
    if (provider?.synced === true) {
      void this.sharedSocket().connect();
      return;
    }
    if (await this.queuedCreate(state.nodeId)) throw new Error('Document creation is still queued');
    this.ensureTransport(state);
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
    this.setStatus(state, state.work.live ? 'live' : 'once');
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
    const waiters = [...state.settledWaiters];
    state.settledWaiters.clear();
    for (const resolve of waiters) resolve();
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
    // Disposal cancels the timer. Give retained bytes one last durable write,
    // including received edits that arrived while a checkpoint was held.
    if (force && state.persistenceRetryTimer !== null) {
      this.retryScheduler.clear(state.persistenceRetryTimer);
      state.persistenceRetryTimer = null;
      this.startPersistence(state);
    }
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
        putNoteReceipts: [{
          nodeId: node.id, diskBaseline: Y.encodeStateAsUpdate(baseline), fileBehind: undefined,
          consumeSharedSave: node.sharedSave?.uploadId,
        }],
        appendUpdates: [{ nodeId: state.nodeId, update, uploadId }],
      });
      Y.applyUpdate(state.document, update, REMOTE_RELAY);
      if (uploadId !== undefined) {
        this.publishLocal(state, update, uploadId);
        this.onStatusChange();
      } else Y.applyUpdate(state.networkDocument, update, LOCAL_RELAY);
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
  ): Promise<{ hashes: string[] | undefined; texts: Set<string> }> {
    if (fileText === null || fileText === ingested) {
      return { hashes: undefined, texts: new Set() };
    }
    const texts = new Set(state.fileBehindTexts);
    const hashes = [...node.fileBehind ?? []];
    for (const text of [fileText, previousBaseline]) {
      if (text === ingested) continue;
      const hash = await sha256(text);
      if (!hashes.includes(hash)) hashes.push(hash);
      texts.add(text);
    }
    const ingestedHash = await sha256(ingested);
    texts.delete(ingested);
    const kept = hashes.filter((hash) => hash !== ingestedHash).slice(-FILE_BEHIND_LIMIT);
    return { hashes: kept.length === 0 ? undefined : kept, texts };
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
    await this.store.mutate({
      putNoteReceipts: [{ nodeId: state.nodeId, diskBaseline: baseline,
        ...(!state.work.exchange && { noteUploadsTracked: true }) }],
    });
    this.resetDiskDocument(state, baseline);
    state.needsServerDiskBaseline = false;
  }

  private async ingestText(
    state: ManagedDoc,
    node: LocalNode,
    ingested: string,
    fileText: string | null,
    previousBaseline: string,
  ): Promise<void> {
    const sharedSave = node.sharedSave?.state;
    const behind = await this.nextFileBehind(state, node, ingested, fileText, previousBaseline);
    await this.awaitDurable(state);
    let disk: Y.Doc | undefined;
    const network = cloneDocument(state.networkDocument);
    try {
      // Apply only the disk diff to a scratch replica. A deletion can already
      // have arrived from the relay, in which case Yjs emits no update.
      const changes: Uint8Array[] = [];
      network.on('update', (update: Uint8Array) => changes.push(update));
      if (sharedSave) {
        const editor = new Y.Doc();
        try {
          Y.applyUpdate(editor, sharedSave);
          const merged = mergeHandoverText(state.diskDocument, editor, ingested);
          applyTextDiff(editor.getText(TEXT_KEY), merged, 'disk');
          disk = diskBaselineFor(editor, ingested);
          Y.applyUpdate(network, Y.encodeStateAsUpdate(editor, Y.encodeStateVector(network)));
        } finally {
          editor.destroy();
        }
      } else {
        disk = cloneDocument(state.diskDocument);
        disk.on('update', (update: Uint8Array) => Y.applyUpdate(network, update));
        applyTextDiff(disk.getText(TEXT_KEY), ingested, 'disk');
      }
      const diskBaseline = Y.encodeStateAsUpdate(disk);
      const append = changes.length ? { nodeId: node.id, update: Y.mergeUpdates(changes), uploadId: newId() } : undefined;
      await this.store.mutate({
        putNoteReceipts: [{
          nodeId: node.id, diskBaseline, fileBehind: behind.hashes, consumeSharedSave: node.sharedSave?.uploadId,
        }],
        ...(append && { appendUpdates: [append] }),
      });
      this.resetDiskDocument(state, diskBaseline);
      state.fileBehindTexts = behind.texts;
      if (append) {
        Y.applyUpdate(state.document, append.update, REMOTE_RELAY);
        this.publishLocal(state, append.update, append.uploadId);
        this.onStatusChange();
      }
    } finally {
      disk?.destroy();
      network.destroy();
    }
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
    this.workFor(nodeId).revoked = false;
    const state = this.states.get(nodeId);
    if (state !== undefined && state.status.kind === 'revoked') this.setStatus(state, 'inactive');
    return true;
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

function cachedText(updates: readonly Uint8Array[]): string {
  const cached = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(cached, update);
    return cached.getText(TEXT_KEY).toJSON();
  } finally {
    cached.destroy();
  }
}

/** Applying a completed save to an up-to-date log emits no change, even
 * when the log has received further relay edits since that save. */
function missingUpdate(base: Uint8Array, saved: Uint8Array): Uint8Array | undefined {
  if (sameBytes(base, saved)) return undefined;
  const copy = new Y.Doc();
  let missing: Uint8Array | undefined;
  try {
    Y.applyUpdate(copy, base);
    copy.on('update', (update: Uint8Array) => { missing = update; });
    Y.applyUpdate(copy, saved);
    return missing;
  } finally {
    copy.destroy();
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

// TreeSync records the size of its newly created file with the pending
// hook. Typing can precede even the first successful inventory or pass.
function initialPlaceholder(node: LocalNode, size: number): boolean {
  return !node.diskBaseline && !node.unreceiptedWrite && (node.size === 0 || size === 0);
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
    && sameWrite(left.unreceiptedWrite, right.unreceiptedWrite)
    && sameBytes(left.handoverBaseline, right.handoverBaseline)
    && (left.fileBehind ?? []).join(',') === (right.fileBehind ?? []).join(',');
}

function sameWrite(left: LocalNode['unreceiptedWrite'], right: LocalNode['unreceiptedWrite']): boolean {
  if (!left || !right) return left === right;
  if (left instanceof Uint8Array) return right instanceof Uint8Array && sameBytes(left, right);
  return !(right instanceof Uint8Array) && sameBytes(left.legacySave, right.legacySave);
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
