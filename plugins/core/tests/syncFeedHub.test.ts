import { afterEach, describe, expect, it, vi } from 'vitest';

import { FeedHub } from '../src/sync/feedHub';
import { RootFeed, type WebSocketLike } from '../src/sync/feed';
import {
  CLIENT_REVISION_SUBPROTOCOL,
  MUX_FEED_SUBPROTOCOL,
} from '../src/sync/rootsContract';

const ROOT_A = '11111111111111111111111111111111';
const ROOT_B = '22222222222222222222222222222222';

class Socket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.(); }
  message(value: unknown): void {
    this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) });
  }
}

const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

afterEach(() => vi.useRealTimers());

describe('FeedHub', () => {
  it('one socket for all roots', async () => {
    const sockets: Socket[] = [];
    const opened: Array<{ url: string; protocols: string[] }> = [];
    const rootA: number[] = [];
    const rootB: number[] = [];
    const hub = new FeedHub({
      api: {
        getAccessToken: vi.fn(async () => 'token'),
        onUnauthorized: vi.fn(async () => null),
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: (url, protocols) => {
        opened.push({ url, protocols });
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      random: () => 0.5,
    });

    hub.subscribe(ROOT_A, (seq) => rootA.push(seq));
    hub.subscribe(ROOT_B, (seq) => rootB.push(seq));
    await tick();

    expect(sockets).toHaveLength(1);
    expect(opened[0]).toEqual({
      url: 'wss://service.test/v2/feed/ws',
      protocols: [
        MUX_FEED_SUBPROTOCOL,
        'akashic.bearer.token',
        CLIENT_REVISION_SUBPROTOCOL,
      ],
    });
    sockets[0]!.open();
    expect(sockets[0]!.sent.map((frame) => JSON.parse(frame) as unknown)).toEqual([
      { type: 'subscribe', root_id: ROOT_A },
      { type: 'subscribe', root_id: ROOT_B },
    ]);

    sockets[0]!.message({ type: 'seq', root_id: ROOT_B, seq: 9 });
    sockets[0]!.message({ type: 'seq', root_id: ROOT_A, seq: 4 });
    expect(rootA).toEqual([4]);
    expect(rootB).toEqual([9]);

    hub.stop();
  });

  it('routes account and revoked frames without crossing roots', async () => {
    let socket!: Socket;
    const account: number[] = [];
    const revoked: string[] = [];
    const rootA: number[] = [];
    const hub = new FeedHub({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: () => (socket = new Socket()),
    });
    hub.onAccount((seq) => account.push(seq));
    hub.onRevoked((rootId) => revoked.push(rootId));
    hub.subscribe(ROOT_A, (seq) => rootA.push(seq));
    await tick();
    socket.open();

    socket.message({ type: 'account', seq: 7 });
    socket.message({ type: 'revoked', root_id: ROOT_B });
    socket.message({ type: 'seq', root_id: ROOT_B, seq: 8 });

    expect(account).toEqual([7]);
    expect(revoked).toEqual([ROOT_B]);
    expect(rootA).toEqual([]);
    hub.stop();
  });

  it('retires a lone-root socket on revocation but leaves a multi-root socket connected', async () => {
    const sockets: Socket[] = [];
    const revoked: string[] = [];
    const hub = new FeedHub({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
    });
    hub.onRevoked((rootId) => revoked.push(rootId));
    const offA = hub.subscribe(ROOT_A, () => undefined);
    await tick();
    sockets[0]!.open();

    sockets[0]!.message({ type: 'revoked', root_id: ROOT_A });
    await tick();
    expect(revoked).toEqual([ROOT_A]);
    expect(sockets[0]!.readyState).toBe(3);
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    const offB = hub.subscribe(ROOT_B, () => undefined);
    sockets[1]!.message({ type: 'revoked', root_id: ROOT_A });
    await tick();
    expect(revoked).toEqual([ROOT_A, ROOT_A]);
    expect(sockets[1]!.readyState).toBe(1);
    expect(sockets).toHaveLength(2);

    offA();
    offB();
    hub.stop();
  });

  it('retires a lone-root socket when its unsubscribe crosses the revoked frame', async () => {
    const sockets: Socket[] = [];
    const hub = new FeedHub({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
    });
    const offA = hub.subscribe(ROOT_A, () => undefined);
    await tick();
    sockets[0]!.open();

    offA();
    sockets[0]!.message({ type: 'revoked', root_id: ROOT_A });
    await tick();
    expect(sockets[0]!.readyState).toBe(3);
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    const offB = hub.subscribe(ROOT_B, () => undefined);
    sockets[1]!.message({ type: 'revoked', root_id: ROOT_A });
    await tick();
    expect(sockets[1]!.readyState).toBe(1);
    expect(sockets).toHaveLength(2);

    offB();
    hub.stop();
  });

  it('does not strand a sequence hint delivered while catch-up completion is notifying listeners', async () => {
    let socket!: Socket;
    let cursor = 0;
    let calls = 0;
    const hub = new FeedHub({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: () => (socket = new Socket()),
    });
    const feed = new RootFeed({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
        getFeed: async (_rootId, after) => {
          calls++;
          return after === 0 && calls > 1
            ? { events: [], last_seq: 1, reset: false }
            : { events: [], last_seq: after, reset: false };
        },
      },
      store: {
        cursor: async () => cursor,
      } as never,
      rootId: ROOT_A,
      hub,
      onEvents: (_events, _reset, next) => { cursor = next; },
      onCaughtUp: () => {
        if (calls === 1) socket.message({ type: 'seq', root_id: ROOT_A, seq: 1 });
      },
    });
    feed.start();
    await tick();
    socket.open();

    for (let index = 0; index < 20 && calls < 2; index++) await tick();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(cursor).toBe(1);

    feed.stop();
    hub.stop();
  });

  it('reconnects and resubscribes with the existing backoff', async () => {
    vi.useFakeTimers();
    const sockets: Socket[] = [];
    const hub = new FeedHub({
      api: {
        getAccessToken: async () => 'token',
        onUnauthorized: async () => null,
      },
      wsUrl: 'wss://service.test/v2/feed/ws',
      openSocket: () => {
        const socket = new Socket();
        sockets.push(socket);
        return socket;
      },
      random: () => 0.5,
    });
    hub.subscribe(ROOT_A, () => undefined);
    await tick();
    sockets[0]!.open();
    sockets[0]!.onclose?.({ code: 1006 });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    expect(JSON.parse(sockets[1]!.sent[0]!) as unknown).toEqual({
      type: 'subscribe', root_id: ROOT_A,
    });
    hub.stop();
  });
});
