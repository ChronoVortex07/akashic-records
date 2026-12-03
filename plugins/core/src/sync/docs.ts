import { applyTextDiff, TEXT_KEY } from '@akashic-records/sync-shared';
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from '@hocuspocus/provider';
import { type Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import type { VaultAdapter } from './adapter';
import { PassCache, type PassApi } from './passes';
import type { LocalNode, LocalStore } from './store';
import type { DocHooks } from './tree';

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

interface ManagedDoc {
  nodeId: string;
  document: Y.Doc;
  networkDocument: Y.Doc;
  provider: HocuspocusProvider | null;
  operationTail: Promise<void>;
  connecting: Promise<void> | null;
  once: Promise<void> | null;
  renewing: Promise<void> | null;
  live: boolean;
  onceActive: boolean;
  revoked: boolean;
  syncWaiters: Set<SyncWaiter>;
  settledWaiters: Set<() => void>;
  onDocumentUpdate: (update: Uint8Array, origin: unknown) => void;
  onNetworkUpdate: (update: Uint8Array, origin: unknown) => void;
}

export interface DocManagerDeps {
  api: PassApi;
  store: LocalStore;
  adapter: VaultAdapter;
  syncUrl: string;
  createSocket: (url: string) => HocuspocusProviderWebsocket;
  now: () => number;
}

/** Owns local Yjs state and multiplexes live documents over one provider socket. */
export class DocManager implements DocHooks {
  private readonly api: PassApi;
  private readonly store: LocalStore;
  private readonly adapter: VaultAdapter;
  private readonly syncUrl: string;
  private readonly createSocket: (url: string) => HocuspocusProviderWebsocket;
  private readonly passes: PassCache;
  private readonly states = new Map<string, ManagedDoc>();
  private readonly loading = new Map<string, Promise<ManagedDoc>>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly liveRequests = new Set<string>();
  private readonly startup: Promise<void>;
  private socket: HocuspocusProviderWebsocket | null = null;

  isOpenInEditor: (nodeId: string) => boolean = () => false;

  constructor(deps: DocManagerDeps) {
    this.api = deps.api;
    this.store = deps.store;
    this.adapter = deps.adapter;
    this.syncUrl = deps.syncUrl;
    this.createSocket = deps.createSocket;
    this.passes = new PassCache(this.api, deps.now);
    this.startup = Promise.resolve().then(() => this.reconcileStartup());
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    if (mode === 'live') this.liveRequests.add(nodeId);
    await this.startup;
    const state = await this.state(nodeId);
    if (mode === 'live') state.live = this.liveRequests.has(nodeId);
    if (mode === 'live' && !state.live) return state.document;
    if (state.revoked) return state.document;
    await this.connect(state);
    await state.operationTail;

    if (mode === 'once' && !state.live) {
      state.once ??= this.finishOnce(state).finally(() => {
        state.once = null;
      });
      await state.once;
    }
    return state.document;
  }

  detach(nodeId: string): void {
    this.liveRequests.delete(nodeId);
    const state = this.states.get(nodeId);
    if (state === undefined) return;
    state.live = false;
    this.resolveSyncWaiters(state);
    void this.detachAndCompact(state).catch(() => undefined);
  }

  ydoc(nodeId: string): Y.Doc | null {
    return this.states.get(nodeId)?.document ?? null;
  }

  awareness(nodeId: string): Awareness | null {
    return this.states.get(nodeId)?.provider?.awareness ?? null;
  }

  async ingestDisk(nodeId: string, text: string): Promise<void> {
    await this.startup;
    await this.ingestDiskAfterStartup(nodeId, text);
  }

  async writeBack(nodeId: string): Promise<void> {
    await this.startup;
    const state = await this.state(nodeId);
    await this.writeBackState(state);
  }

  async noteCreatedLocally(nodeId: string): Promise<void> {
    await this.startup;
    const state = await this.state(nodeId);
    if ((await this.store.updates(nodeId)).length > 0) return;
    const node = await this.note(nodeId);
    if (node === null) return;
    const text = await this.adapter.readText(node.path);
    applyTextDiff(state.document.getText(TEXT_KEY), text, 'disk');
    await state.operationTail;
    await this.enqueue(state, () => this.store.compact(
      nodeId,
      Y.encodeStateAsUpdate(state.document),
    ));
  }

  async noteChangedRemotely(nodeIds: string[]): Promise<void> {
    await this.startup;
    await Promise.all([...new Set(nodeIds)].map((nodeId) => this.attach(nodeId, 'once')));
  }

  async noteRemoved(nodeId: string): Promise<void> {
    await this.startup;
    const state = this.states.get(nodeId);
    if (state !== undefined) {
      state.live = false;
      this.liveRequests.delete(nodeId);
      this.rejectSyncWaiters(state, new Error('Document was removed'));
      await this.detachAndCompact(state);
      state.document.off('update', state.onDocumentUpdate);
      state.networkDocument.off('update', state.onNetworkUpdate);
    }
    await this.store.deleteDoc(nodeId);
    if (state !== undefined) {
      state.document.destroy();
      state.networkDocument.destroy();
      this.states.delete(nodeId);
    }
  }

  private async reconcileStartup(): Promise<void> {
    for (const node of await this.store.nodes()) {
      if (node.kind !== 'note') continue;
      const stats = await this.adapter.stat(node.path);
      if (stats === null || stats.mtime === node.mtime && stats.size === node.size) continue;
      await this.ingestDiskAfterStartup(node.id, await this.adapter.readText(node.path));
    }
  }

  private async ingestDiskAfterStartup(nodeId: string, text: string): Promise<void> {
    const hash = await sha256(text);
    await this.pendingWrites.get(nodeId);
    const node = await this.note(nodeId);
    if (node === null || node.syncedSha256 === hash) return;

    const state = await this.state(nodeId);
    if (state.revoked) {
      applyTextDiff(state.document.getText(TEXT_KEY), text, 'disk');
      await state.operationTail;
      return;
    }
    const keepAttached = state.live;
    state.onceActive = !keepAttached;
    try {
      await this.connect(state);
      await state.operationTail;
      applyTextDiff(state.document.getText(TEXT_KEY), text, 'disk');
      await state.operationTail;
      await this.waitUntilSettled(state);
      await this.writeBackState(state);
    } finally {
      state.onceActive = false;
      if (!keepAttached) await this.detachAndCompact(state);
    }
  }

  private async finishOnce(state: ManagedDoc): Promise<void> {
    state.onceActive = true;
    try {
      await this.waitUntilSettled(state);
      await this.writeBackState(state);
    } finally {
      state.onceActive = false;
      await this.detachAndCompact(state);
    }
  }

  private async writeBackState(state: ManagedDoc): Promise<void> {
    const previous = this.pendingWrites.get(state.nodeId) ?? Promise.resolve();
    const pending = previous.then(() => this.performWriteBack(state));
    this.pendingWrites.set(state.nodeId, pending);
    try {
      await pending;
    } finally {
      if (this.pendingWrites.get(state.nodeId) === pending) this.pendingWrites.delete(state.nodeId);
    }
  }

  private async performWriteBack(state: ManagedDoc): Promise<void> {
    if (this.isOpenInEditor(state.nodeId)) return;
    await state.operationTail;
    const node = await this.note(state.nodeId);
    if (node === null) return;
    const text = state.document.getText(TEXT_KEY).toJSON();
    const hash = await sha256(text);
    const currentStats = await this.adapter.stat(node.path);
    if (
      node.syncedSha256 === hash
      && currentStats !== null
      && currentStats.mtime === node.mtime
      && currentStats.size === node.size
    ) return;

    await this.adapter.writeText(node.path, text);
    const stats = await this.adapter.stat(node.path);
    if (stats === null) throw new Error('The synced note disappeared during write-back');
    await this.store.mutate({
      putNodes: [{
        ...node,
        syncedSha256: hash,
        mtime: stats.mtime,
        size: stats.size,
      }],
    });
  }

  private state(nodeId: string): Promise<ManagedDoc> {
    const existing = this.states.get(nodeId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.loading.get(nodeId);
    if (pending !== undefined) return pending;
    const loading = this.loadState(nodeId).finally(() => this.loading.delete(nodeId));
    this.loading.set(nodeId, loading);
    return loading;
  }

  private async loadState(nodeId: string): Promise<ManagedDoc> {
    const document = new Y.Doc();
    for (const update of await this.store.updates(nodeId)) Y.applyUpdate(document, update);
    const networkDocument = new Y.Doc();
    Y.applyUpdate(networkDocument, Y.encodeStateAsUpdate(document), LOCAL_RELAY);
    const state: ManagedDoc = {
      nodeId,
      document,
      networkDocument,
      provider: null,
      operationTail: Promise.resolve(),
      connecting: null,
      once: null,
      renewing: null,
      live: false,
      onceActive: false,
      revoked: false,
      syncWaiters: new Set(),
      settledWaiters: new Set(),
      onDocumentUpdate: (update, origin) => {
        if (origin === REMOTE_RELAY) return;
        void this.enqueue(state, async () => {
          await this.store.appendUpdate(nodeId, update);
          Y.applyUpdate(networkDocument, update, LOCAL_RELAY);
        }).catch(() => undefined);
      },
      onNetworkUpdate: (update, origin) => {
        if (origin === LOCAL_RELAY) return;
        void this.enqueue(state, async () => {
          await this.store.appendUpdate(nodeId, update);
          Y.applyUpdate(document, update, REMOTE_RELAY);
        }).catch(() => undefined);
      },
    };
    document.on('update', state.onDocumentUpdate);
    networkDocument.on('update', state.onNetworkUpdate);
    this.states.set(nodeId, state);
    return state;
  }

  private connect(state: ManagedDoc): Promise<void> {
    if (state.revoked) return Promise.resolve();
    if (state.connecting !== null) return state.connecting;
    state.connecting = this.runConnect(state).finally(() => {
      state.connecting = null;
    });
    return state.connecting;
  }

  private async runConnect(state: ManagedDoc): Promise<void> {
    let provider = state.provider;
    if (provider?.synced === true) return;

    const grants = await this.passes.get([state.nodeId]);
    if (!grants.has(state.nodeId)) throw new Error('No sync pass was issued for this note');
    const synced = this.waitForSync(state);
    if (provider === null) {
      provider = new HocuspocusProvider({
        name: state.nodeId,
        document: state.networkDocument,
        websocketProvider: this.sharedSocket(),
        token: async () => {
          const current = await this.passes.get([state.nodeId]);
          const grant = current.get(state.nodeId);
          if (grant === undefined) throw new Error('No sync pass was issued for this note');
          return grant.pass;
        },
        onSynced: () => this.resolveSyncWaiters(state),
        onAuthenticationFailed: ({ reason }) => {
          this.rejectSyncWaiters(state, new Error(`Document authentication failed: ${reason}`));
        },
        onStateless: ({ payload }) => this.receiveCloseSignal(state, provider!, payload),
        onUnsyncedChanges: ({ number }) => {
          if (number !== 0) return;
          for (const resolve of state.settledWaiters) resolve();
          state.settledWaiters.clear();
        },
      });
      state.provider = provider;
      provider.attach();
    } else {
      void this.sharedSocket().connect();
    }

    try {
      await synced;
      await state.operationTail;
    } catch (error) {
      if (state.provider === provider) this.destroyProvider(state, provider);
      throw error;
    }
  }

  private sharedSocket(): HocuspocusProviderWebsocket {
    if (this.socket !== null) return this.socket;
    const socket = this.createSocket(this.syncUrl);
    socket.on('close', ({ event }: { event: CloseEvent }) => {
      if (event.code !== 4403) return;
      socket.disconnect();
      for (const state of this.states.values()) {
        if (state.provider !== null) this.revoke(state, state.provider);
      }
    });
    this.socket = socket;
    return socket;
  }

  private receiveCloseSignal(
    state: ManagedDoc,
    provider: HocuspocusProvider,
    payload: string,
  ): void {
    const signal = closeSignal(payload);
    if (signal === null || state.provider !== provider) return;
    if (signal.code === 4403) {
      this.revoke(state, provider);
      return;
    }
    state.renewing ??= this.renew(state, provider)
      .catch(() => undefined)
      .finally(() => {
        state.renewing = null;
      });
  }

  private revoke(state: ManagedDoc, provider: HocuspocusProvider): void {
    if (state.provider !== provider) return;
    state.revoked = true;
    this.rejectSyncWaiters(state, new Error('Document access was revoked'));
    this.destroyProvider(state, provider);
  }

  private async renew(state: ManagedDoc, provider: HocuspocusProvider): Promise<void> {
    if (state.provider !== provider || state.revoked) return;
    this.destroyProvider(state, provider);
    this.passes.invalidate(state.nodeId);
    await this.connect(state);
  }

  private destroyProvider(state: ManagedDoc, provider: HocuspocusProvider): void {
    if (state.provider !== provider) return;
    state.provider = null;
    provider.destroy();
    for (const resolve of state.settledWaiters) resolve();
    state.settledWaiters.clear();
  }

  private async waitUntilSettled(state: ManagedDoc): Promise<void> {
    await state.operationTail;
    const provider = state.provider;
    if (provider === null || !provider.hasUnsyncedChanges) return;
    await new Promise<void>((resolve) => state.settledWaiters.add(resolve));
    if (state.provider !== null && state.provider !== provider) await this.waitUntilSettled(state);
    await state.operationTail;
  }

  private waitForSync(state: ManagedDoc): Promise<void> {
    return new Promise((resolve, reject) => state.syncWaiters.add({ resolve, reject }));
  }

  private resolveSyncWaiters(state: ManagedDoc): void {
    for (const waiter of state.syncWaiters) waiter.resolve();
    state.syncWaiters.clear();
  }

  private rejectSyncWaiters(state: ManagedDoc, error: Error): void {
    for (const waiter of state.syncWaiters) waiter.reject(error);
    state.syncWaiters.clear();
  }

  private detachAndCompact(state: ManagedDoc): Promise<void> {
    const provider = state.provider;
    if (provider !== null) this.destroyProvider(state, provider);
    return this.enqueue(state, () => this.store.compact(
      state.nodeId,
      Y.encodeStateAsUpdate(state.document),
    ));
  }

  private enqueue(state: ManagedDoc, task: () => Promise<void>): Promise<void> {
    const result = state.operationTail.then(task);
    state.operationTail = result.catch(() => undefined);
    return result;
  }

  private async note(nodeId: string): Promise<LocalNode | null> {
    return (await this.store.nodes()).find((node) => node.id === nodeId && node.kind === 'note') ?? null;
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

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
