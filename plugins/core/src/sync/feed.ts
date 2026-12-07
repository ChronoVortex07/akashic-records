import 'obsidian';

import type { CheckAccess } from './access';
import { SyncApiError } from './api';
import type { FeedEvent, FeedPage } from './contract';
import type { FeedHub } from './feedHub';
import type { LocalStore } from './store';

const PUBLIC_PROTOCOL = 'akashic.feed.v1';
const BEARER_PROTOCOL_PREFIX = 'akashic.bearer.';
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const POLL_MS = 30_000;

export interface FeedApi {
  getAccessToken(): Promise<string | null>;
  onUnauthorized(rejectedAccessToken: string): Promise<string | null>;
  getFeed(vaultId: string, after: number): Promise<FeedPage>;
}

type SocketCloseHandler = {
  bivarianceHack(event: { code: number } | number): unknown;
}['bivarianceHack'];
type SocketOpenHandler = {
  bivarianceHack(event?: unknown): unknown;
}['bivarianceHack'];
type SocketMessageHandler = {
  bivarianceHack(event: { data: unknown }): unknown;
}['bivarianceHack'];
type SocketErrorHandler = {
  bivarianceHack(event?: unknown): unknown;
}['bivarianceHack'];

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: SocketOpenHandler | null;
  onmessage: SocketMessageHandler | null;
  onclose: SocketCloseHandler | null;
  onerror: SocketErrorHandler | null;
}

export type FeedClientStatus = 'stopped' | 'connecting' | 'connected' | 'offline' | 'signed-out';

interface FeedClientDeps {
  checkAccess?: CheckAccess;
  api: FeedApi;
  store: LocalStore;
  vaultId: string;
  wsUrl: string;
  openSocket: (url: string, protocols: string[]) => WebSocketLike;
  onEvents: (events: FeedEvent[], reset: boolean, cursor: number) => Promise<void> | void;
  now: () => number;
  random?: () => number;
  onStatus?: (status: FeedClientStatus) => void;
  onCaughtUp?: () => void;
}

interface RootFeedDeps {
  checkAccess?: CheckAccess;
  api: FeedApi;
  store: LocalStore;
  rootId: string;
  hub: FeedHub;
  onEvents: (events: FeedEvent[], reset: boolean, cursor: number) => Promise<void> | void;
  random?: () => number;
  onStatus?: (status: FeedClientStatus) => void;
  onCaughtUp?: () => void;
}

/** Uses WebSocket notifications while HTTP pages remain the durable event source. */
export class FeedClient {
  status: FeedClientStatus = 'stopped';
  private readonly api: FeedApi;
  private readonly store: LocalStore;
  private readonly vaultId: string;
  private readonly wsUrl: string;
  private readonly openSocket: FeedClientDeps['openSocket'];
  private readonly onEvents: FeedClientDeps['onEvents'];
  private readonly random: () => number;
  private readonly onStatus?: (status: FeedClientStatus) => void;
  private readonly onCaughtUp?: () => void;
  private readonly checkAccess?: CheckAccess;
  private running = false;
  private socket: WebSocketLike | null = null;
  private token: string | null = null;
  private unauthorizedCloses = 0;
  private retryMs = INITIAL_RETRY_MS;
  private catchUpRetryMs = INITIAL_RETRY_MS;
  private reconnectTimer: number | null = null;
  private catchUpTimer: number | null = null;
  private pollTimer: number | null = null;
  private catchingUp: Promise<void> | null = null;
  private targetSequence: number | null = null;

  constructor(deps: FeedClientDeps) {
    this.checkAccess = deps.checkAccess;
    this.api = deps.api;
    this.store = deps.store;
    this.vaultId = deps.vaultId;
    this.wsUrl = deps.wsUrl;
    this.openSocket = deps.openSocket;
    this.onEvents = deps.onEvents;
    this.random = deps.random ?? Math.random;
    this.onStatus = deps.onStatus;
    this.onCaughtUp = deps.onCaughtUp;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.setStatus('connecting');
    void this.connect();
  }

  stop(): void {
    this.running = false;
    this.clearReconnect();
    this.clearCatchUpRetry();
    this.stopPolling();
    const socket = this.socket;
    this.socket = null;
    if (socket !== null && socket.readyState < 2) socket.close(1000, 'stopped');
    this.setStatus('stopped');
  }

  catchUp(): Promise<void> {
    if (this.catchingUp !== null) return this.catchingUp;
    let tracked: Promise<void>;
    tracked = this.runCatchUp()
      .then((caughtUp) => {
        if (caughtUp) this.catchUpCompleted();
        else this.scheduleCatchUpRetry();
      })
      .catch((error: unknown) => {
        this.scheduleCatchUpRetry();
        throw error;
      })
      .finally(() => {
        if (this.catchingUp === tracked) this.catchingUp = null;
      });
    this.catchingUp = tracked;
    return tracked;
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    this.setStatus('connecting');
    if (this.checkAccess !== undefined) {
      try {
        if (await this.checkAccess('feed') === 'lost' || !this.running) return;
      } catch (error) {
        if (error instanceof SyncApiError && error.kind === 'auth') this.signedOut();
        else this.connectionFailed();
        return;
      }
    }
    try {
      this.token ??= await this.api.getAccessToken();
    } catch {
      this.token = null;
    }
    if (!this.running) return;
    if (this.token === null) {
      this.signedOut();
      return;
    }

    let socket: WebSocketLike;
    try {
      socket = this.openSocket(this.wsUrl, [PUBLIC_PROTOCOL, `${BEARER_PROTOCOL_PREFIX}${this.token}`]);
    } catch {
      this.connectionFailed();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (!this.running || this.socket !== socket) return;
      this.clearReconnect();
      this.stopPolling();
      this.setStatus('connected');
      void this.catchUp().catch(() => undefined);
    };
    socket.onmessage = (message) => {
      if (!this.running || this.socket !== socket) return;
      const sequence = sequenceMessage(message.data);
      if (sequence === null) return;
      this.targetSequence = Math.max(this.targetSequence ?? 0, sequence);
      void this.catchUp().catch(() => undefined);
    };
    socket.onclose = (event) => {
      if (!this.running || this.socket !== socket) return;
      this.socket = null;
      const code = typeof event === 'number' ? event : event.code;
      if (code === 4401) void this.handleUnauthorized();
      else this.connectionFailed();
    };
    socket.onerror = () => {
      if (!this.running || this.socket !== socket) return;
      this.socket = null;
      if (socket.readyState < 2) socket.close();
      this.connectionFailed();
    };
  }

  private async handleUnauthorized(): Promise<void> {
    if (!this.running) return;
    if (this.checkAccess !== undefined) {
      try {
        const result = await this.checkAccess('kick');
        if (result === 'lost' || !this.running) return;
        this.token = await this.api.getAccessToken();
        this.unauthorizedCloses = 0;
        await this.connect();
        return;
      } catch (error) {
        if (!(error instanceof SyncApiError) || error.kind !== 'auth') {
          this.connectionFailed();
          return;
        }
        // Invalid sessions retain the existing one-refresh/sign-out path.
      }
    }
    if (this.unauthorizedCloses >= 1 || this.token === null) {
      this.signedOut();
      return;
    }
    this.unauthorizedCloses++;
    let refreshed: string | null;
    try {
      refreshed = await this.api.onUnauthorized(this.token);
    } catch {
      refreshed = null;
    }
    if (!this.running) return;
    if (refreshed === null) {
      this.signedOut();
      return;
    }
    this.token = refreshed;
    await this.connect();
  }

  private connectionFailed(): void {
    if (!this.running) return;
    this.setStatus('offline');
    this.startPolling();
    if (this.reconnectTimer !== null) return;
    const delay = jitter(this.retryMs, this.random());
    this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    this.reconnectTimer = timerHost().setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async runCatchUp(): Promise<boolean> {
    if (this.checkAccess !== undefined && (await this.checkAccess('feed') === 'lost' || !this.running)) return false;
    let cursor = await this.store.cursor();
    while (true) {
      const previousCursor = cursor;
      let page: FeedPage;
      try { page = await this.api.getFeed(this.vaultId, cursor); }
      catch (error) {
        if (error instanceof SyncApiError && error.kind === 'not_found'
          && await this.checkAccess?.('refusal') === 'lost') return false;
        throw error;
      }
      if (this.checkAccess !== undefined && !this.running) return false;
      if (page.reset || page.events.length > 0 || page.last_seq > cursor) {
        await this.onEvents(page.events, page.reset, page.last_seq);
      }
      cursor = await this.store.cursor();
      const target = this.targetSequence;
      if (target !== null && cursor >= target) {
        this.targetSequence = null;
        return true;
      }
      if (page.events.length === 0 || cursor <= previousCursor) return target === null;
    }
  }

  private catchUpCompleted(): void {
    if (!this.running) return;
    this.clearCatchUpRetry();
    this.catchUpRetryMs = INITIAL_RETRY_MS;
    this.onCaughtUp?.();
    if (this.status !== 'connected' || this.socket?.readyState !== 1) return;
    this.retryMs = INITIAL_RETRY_MS;
    this.unauthorizedCloses = 0;
  }

  private scheduleCatchUpRetry(): void {
    if (!this.running || this.catchUpTimer !== null) return;
    const delay = jitter(this.catchUpRetryMs, this.random());
    this.catchUpRetryMs = Math.min(MAX_RETRY_MS, this.catchUpRetryMs * 2);
    this.catchUpTimer = timerHost().setTimeout(() => {
      this.catchUpTimer = null;
      void this.catchUp().catch(() => undefined);
    }, delay);
  }

  private clearCatchUpRetry(): void {
    if (this.catchUpTimer !== null) timerHost().clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = timerHost().setInterval(() => {
      if (this.running && this.status !== 'connected') void this.catchUp().catch(() => undefined);
    }, POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) timerHost().clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) timerHost().clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private signedOut(): void {
    this.running = false;
    this.socket = null;
    this.clearReconnect();
    this.clearCatchUpRetry();
    this.stopPolling();
    this.setStatus('signed-out');
  }

  private setStatus(status: FeedClientStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onStatus?.(status);
  }
}

/** Per-root authoritative HTTP catch-up driven by sequence hints from one shared FeedHub. */
export class RootFeed {
  status: FeedClientStatus = 'stopped';
  private readonly random: () => number;
  private running = false;
  private offSequence: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private catchUpRetryMs = INITIAL_RETRY_MS;
  private catchUpTimer: number | null = null;
  private pollTimer: number | null = null;
  private catchingUp: Promise<void> | null = null;
  private catchUpRequested = false;
  private targetSequence: number | null = null;

  constructor(private readonly deps: RootFeedDeps) {
    this.random = deps.random ?? Math.random;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.offStatus = this.deps.hub.onStatus((status) => this.hubStatus(status));
    this.offSequence = this.deps.hub.subscribe(this.deps.rootId, (sequence) => {
      this.targetSequence = Math.max(this.targetSequence ?? 0, sequence);
      void this.catchUp().catch(() => undefined);
    });
    this.hubStatus(this.deps.hub.status === 'stopped' ? 'connecting' : this.deps.hub.status);
  }

  stop(): void {
    this.running = false;
    this.catchUpRequested = false;
    this.offSequence?.();
    this.offSequence = null;
    this.offStatus?.();
    this.offStatus = null;
    this.clearCatchUpRetry();
    this.stopPolling();
    this.setStatus('stopped');
  }

  catchUp(): Promise<void> {
    if (this.catchingUp !== null) {
      this.catchUpRequested = true;
      return this.catchingUp;
    }
    this.catchUpRequested = false;
    let tracked: Promise<void>;
    tracked = this.runCatchUp()
      .then((caughtUp) => {
        if (caughtUp) this.catchUpCompleted();
        else this.scheduleCatchUpRetry();
      })
      .catch((error: unknown) => {
        this.scheduleCatchUpRetry();
        throw error;
      })
      .finally(() => {
        if (this.catchingUp !== tracked) return;
        this.catchingUp = null;
        if (this.running && this.catchUpRequested) {
          this.catchUpRequested = false;
          void this.catchUp().catch(() => undefined);
        }
      });
    this.catchingUp = tracked;
    return tracked;
  }

  private async runCatchUp(): Promise<boolean> {
    if (this.deps.checkAccess !== undefined
      && (await this.deps.checkAccess('feed') === 'lost' || !this.running)) return false;
    let cursor = await this.deps.store.cursor();
    while (true) {
      const previousCursor = cursor;
      let page: FeedPage;
      try {
        page = await this.deps.api.getFeed(this.deps.rootId, cursor);
      } catch (error) {
        if (error instanceof SyncApiError && error.kind === 'not_found'
          && await this.deps.checkAccess?.('refusal') === 'lost') return false;
        throw error;
      }
      if (this.deps.checkAccess !== undefined && !this.running) return false;
      if (page.reset || page.events.length > 0 || page.last_seq > cursor) {
        await this.deps.onEvents(page.events, page.reset, page.last_seq);
      }
      cursor = await this.deps.store.cursor();
      const target = this.targetSequence;
      if (target !== null && cursor >= target) {
        this.targetSequence = null;
        return true;
      }
      if (page.events.length === 0 || cursor <= previousCursor) return target === null;
    }
  }

  private hubStatus(status: FeedClientStatus): void {
    if (!this.running) return;
    if (status === 'connected') {
      this.stopPolling();
      this.setStatus('connected');
      void this.catchUp().catch(() => undefined);
    } else if (status === 'offline') {
      this.setStatus('offline');
      this.startPolling();
    } else if (status === 'signed-out') {
      this.running = false;
      this.clearCatchUpRetry();
      this.stopPolling();
      this.setStatus('signed-out');
    } else {
      this.setStatus(status);
    }
  }

  private catchUpCompleted(): void {
    if (!this.running) return;
    this.clearCatchUpRetry();
    this.catchUpRetryMs = INITIAL_RETRY_MS;
    this.deps.onCaughtUp?.();
  }

  private scheduleCatchUpRetry(): void {
    if (!this.running || this.catchUpTimer !== null) return;
    const delay = jitter(this.catchUpRetryMs, this.random());
    this.catchUpRetryMs = Math.min(MAX_RETRY_MS, this.catchUpRetryMs * 2);
    this.catchUpTimer = timerHost().setTimeout(() => {
      this.catchUpTimer = null;
      void this.catchUp().catch(() => undefined);
    }, delay);
  }

  private clearCatchUpRetry(): void {
    if (this.catchUpTimer !== null) timerHost().clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = timerHost().setInterval(() => {
      if (this.running && this.status !== 'connected') void this.catchUp().catch(() => undefined);
    }, POLL_MS);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) timerHost().clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  private setStatus(status: FeedClientStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.deps.onStatus?.(status);
  }
}

function sequenceMessage(data: unknown): number | null {
  let value: unknown = data;
  if (typeof data === 'string') {
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  return message.type === 'seq' && typeof message.seq === 'number' &&
    Number.isSafeInteger(message.seq) && message.seq >= 0
    ? message.seq
    : null;
}

function jitter(base: number, entropy: number): number {
  const fraction = Number.isFinite(entropy) ? Math.min(1, Math.max(0, entropy)) : 0.5;
  return Math.max(1, Math.round(base * (0.75 + fraction / 2)));
}

function timerHost(): Pick<Window, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'> {
  return activeWindow;
}
