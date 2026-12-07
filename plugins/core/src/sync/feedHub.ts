import 'obsidian';

import type { FeedApi, FeedClientStatus, WebSocketLike } from './feed';
import {
  CLIENT_REVISION_SUBPROTOCOL,
  MUX_FEED_SUBPROTOCOL,
  muxSubscribe,
  muxUnsubscribe,
  parseMuxServerFrame,
} from './rootsContract';

const BEARER_PROTOCOL_PREFIX = 'akashic.bearer.';
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const MAX_SUBSCRIPTIONS = 512;

export interface FeedHubDeps {
  api: Pick<FeedApi, 'getAccessToken' | 'onUnauthorized'>;
  wsUrl: string;
  openSocket: (url: string, protocols: string[]) => WebSocketLike;
  random?: () => number;
}

type RootListener = (seq: number) => void;
type AccountListener = (seq: number) => void;
type RevokedListener = (rootId: string) => void;
type StatusListener = (status: FeedClientStatus) => void;

/** One authenticated multiplexed feed socket shared by every held root. */
export class FeedHub {
  status: FeedClientStatus = 'stopped';
  private readonly roots = new Map<string, Set<RootListener>>();
  private readonly accountListeners = new Set<AccountListener>();
  private readonly revokedListeners = new Set<RevokedListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly random: () => number;
  private socket: WebSocketLike | null = null;
  private token: string | null = null;
  private running = false;
  private unauthorizedCloses = 0;
  private retryMs = INITIAL_RETRY_MS;
  private reconnectTimer: number | null = null;

  constructor(private readonly deps: FeedHubDeps) {
    this.random = deps.random ?? Math.random;
  }

  subscribe(rootId: string, onSeq: RootListener): () => void {
    let listeners = this.roots.get(rootId);
    if (listeners === undefined) {
      if (this.roots.size >= MAX_SUBSCRIPTIONS) throw new Error('Feed socket subscription limit reached');
      listeners = new Set();
      this.roots.set(rootId, listeners);
      if (this.socket?.readyState === 1) this.socket.send(muxSubscribe(rootId));
    }
    listeners.add(onSeq);
    this.ensureRunning();
    return () => {
      const current = this.roots.get(rootId);
      current?.delete(onSeq);
      if (current?.size === 0) this.unsubscribe(rootId);
    };
  }

  unsubscribe(rootId: string): void {
    if (!this.roots.delete(rootId)) return;
    if (this.socket?.readyState === 1) this.socket.send(muxUnsubscribe(rootId));
  }

  onAccount(listener: AccountListener): () => void {
    this.accountListeners.add(listener);
    this.ensureRunning();
    return () => this.accountListeners.delete(listener);
  }

  onRevoked(listener: RevokedListener): () => void {
    this.revokedListeners.add(listener);
    this.ensureRunning();
    return () => this.revokedListeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  stop(): void {
    this.running = false;
    this.clearReconnect();
    const socket = this.socket;
    this.socket = null;
    if (socket !== null && socket.readyState < 2) socket.close(1000, 'stopped');
    this.setStatus('stopped');
  }

  /** Replaces one possibly stale transport while preserving every root subscription. */
  reconnect(): void {
    this.replaceSocket('resumed');
  }

  private replaceSocket(reason: 'resumed' | 'revoked'): void {
    if (!this.running) {
      this.ensureRunning();
      return;
    }
    this.clearReconnect();
    const socket = this.socket;
    this.socket = null;
    if (socket !== null && socket.readyState < 2) socket.close(1000, reason);
    this.setStatus('connecting');
    void this.connect();
  }

  private ensureRunning(): void {
    if (this.running) return;
    this.running = true;
    this.setStatus('connecting');
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    this.setStatus('connecting');
    try {
      this.token ??= await this.deps.api.getAccessToken();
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
      socket = this.deps.openSocket(this.deps.wsUrl, [
        MUX_FEED_SUBPROTOCOL,
        `${BEARER_PROTOCOL_PREFIX}${this.token}`,
        CLIENT_REVISION_SUBPROTOCOL,
      ]);
    } catch {
      this.connectionFailed();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (!this.running || this.socket !== socket) return;
      this.clearReconnect();
      this.retryMs = INITIAL_RETRY_MS;
      this.unauthorizedCloses = 0;
      this.setStatus('connected');
      for (const rootId of this.roots.keys()) socket.send(muxSubscribe(rootId));
    };
    socket.onmessage = ({ data }) => {
      if (!this.running || this.socket !== socket) return;
      const frame = parseMuxServerFrame(data);
      if (frame === null || frame.type === 'ping' || frame.type === 'denied') return;
      if (frame.type === 'seq') {
        for (const listener of this.roots.get(frame.rootId) ?? []) listener(frame.seq);
      } else if (frame.type === 'account') {
        for (const listener of this.accountListeners) listener(frame.seq);
      } else {
        for (const listener of this.revokedListeners) listener(frame.rootId);
        // A mux kick revokes only the server-side subscription. When this hub holds
        // one root, retire that root's physical connection just as the former
        // per-root feed did; this also gives its access transition a clean socket
        // generation. With several roots, keep their shared transport alive. The
        // revoked runtime will unsubscribe/resubscribe after its access check.
        if (this.roots.size === 1 && this.roots.has(frame.rootId)) this.replaceSocket('revoked');
      }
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
    if (!this.running || this.token === null || this.unauthorizedCloses >= 1) {
      this.signedOut();
      return;
    }
    this.unauthorizedCloses++;
    let refreshed: string | null;
    try {
      refreshed = await this.deps.api.onUnauthorized(this.token);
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
    if (this.reconnectTimer !== null) return;
    const delay = jitter(this.retryMs, this.random());
    this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    this.reconnectTimer = timerHost().setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private signedOut(): void {
    this.running = false;
    this.socket = null;
    this.clearReconnect();
    this.setStatus('signed-out');
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) timerHost().clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private setStatus(status: FeedClientStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}

function jitter(base: number, entropy: number): number {
  const fraction = Number.isFinite(entropy) ? Math.min(1, Math.max(0, entropy)) : 0.5;
  return Math.max(1, Math.round(base * (0.75 + fraction / 2)));
}

function timerHost(): Pick<Window, 'setTimeout' | 'clearTimeout'> {
  return activeWindow;
}
