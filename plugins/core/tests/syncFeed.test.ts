import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeedEvent, FeedPage } from '../src/sync/contract';
import {
  FeedClient,
  type FeedApi,
  type FeedClientStatus,
  type WebSocketLike,
} from '../src/sync/feed';
import { openLocalStore, type LocalStore } from '../src/sync/store';
import { deferred } from './helpers';

const VAULT_ID = '10101010101010101010101010101010';
const NOTE_ID = '20202020202020202020202020202020';
const browserSocketIsCompatible: WebSocket extends WebSocketLike ? true : false = true;

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  message(value: unknown): void {
    this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) });
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const event = (seq: number): FeedEvent => ({
  seq,
  kind: 'note.content',
  node_id: NOTE_ID,
  node: null,
});

const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const makeStore = (() => {
  let sequence = 0;
  return () => openLocalStore(`feed-sync-${sequence++}`, new IDBFactory());
})();

const apiWith = (pages: FeedPage[] = []): FeedApi & {
  getAccessToken: ReturnType<typeof vi.fn>;
  onUnauthorized: ReturnType<typeof vi.fn>;
  getFeed: ReturnType<typeof vi.fn>;
} => ({
  getAccessToken: vi.fn(async () => 'access-token-1'),
  onUnauthorized: vi.fn(async () => 'access-token-2'),
  getFeed: vi.fn(async () => pages.shift() ?? { events: [], last_seq: 0, reset: false }),
});

const commitPage = (store: LocalStore) =>
  async (_events: FeedEvent[], _reset: boolean, cursor: number): Promise<void> => {
    await store.mutate({ cursor });
  };

describe('FeedClient HTTP catch-up', () => {
  it('pages until caught up and stores the cursor', async () => {
    const store = await makeStore();
    await store.mutate({ cursor: 2 });
    const api = apiWith([
      { events: [event(3), event(4)], last_seq: 4, reset: false },
      { events: [event(5)], last_seq: 5, reset: false },
      { events: [], last_seq: 5, reset: false },
    ]);
    const received: Array<{ events: FeedEvent[]; reset: boolean }> = [];
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => new FakeSocket(),
      onEvents: async (events, reset, cursor) => {
        received.push({ events, reset });
        await store.mutate({ cursor });
      },
      now: () => 1_000,
    });

    await client.catchUp();

    expect(api.getFeed.mock.calls.map(([, after]) => after)).toEqual([2, 4, 5]);
    expect(received).toEqual([
      { events: [event(3), event(4)], reset: false },
      { events: [event(5)], reset: false },
    ]);
    expect(await store.cursor()).toBe(5);
  });

  it('passes reset through before advancing the cursor', async () => {
    const store = await makeStore();
    const api = apiWith([{ events: [event(9)], last_seq: 9, reset: true }, {
      events: [], last_seq: 9, reset: false,
    }]);
    const cursorsSeen: number[] = [];
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => new FakeSocket(),
      onEvents: async (_events, reset, cursor) => {
        expect(reset).toBe(true);
        cursorsSeen.push(await store.cursor());
        await store.mutate({ cursor });
      },
      now: () => 1_000,
    });

    await client.catchUp();

    expect(cursorsSeen).toEqual([0]);
    expect(await store.cursor()).toBe(9);
  });
});

describe('FeedClient WebSocket lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends the token only as a subprotocol', async () => {
    expect(browserSocketIsCompatible).toBe(true);
    const store = await makeStore();
    const api = apiWith();
    const opened: Array<{ url: string; protocols: string[] }> = [];
    const socket = new FakeSocket();
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: (url, protocols) => {
        opened.push({ url, protocols: [...protocols] });
        return socket;
      },
      onEvents: commitPage(store),
      now: () => 1_000,
    });

    client.start();
    await tick();

    expect(opened).toEqual([{
      url: 'wss://service.test/feed/ws',
      protocols: ['akashic.feed.v1', 'akashic.bearer.access-token-1'],
    }]);
    expect(opened[0]!.url).not.toContain('access-token-1');
    expect(socket.sent).toEqual([]);
    client.stop();
  });

  it('catches up when a newer sequence arrives', async () => {
    const store = await makeStore();
    const api = apiWith([
      { events: [event(1)], last_seq: 1, reset: false },
      { events: [], last_seq: 1, reset: false },
    ]);
    const socket = new FakeSocket();
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => socket,
      onEvents: commitPage(store),
      now: () => 1_000,
    });
    client.start();
    await tick();
    socket.open();

    socket.message({ type: 'ping' });
    socket.message({ type: 'seq', seq: 1 });
    await client.catchUp();

    expect(await store.cursor()).toBe(1);
    expect(api.getFeed).toHaveBeenCalled();
    client.stop();
  });

  it('falls back to polling every 30 s while the socket fails', async () => {
    const store = await makeStore();
    const api = apiWith();
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => { throw new Error('socket unavailable'); },
      onEvents: commitPage(store),
      now: () => 1_000,
    });

    client.start();
    await tick();
    expect(api.getFeed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);
    for (let attempt = 0; attempt < 10 && api.getFeed.mock.calls.length === 0; attempt++) await tick();

    expect(api.getFeed).toHaveBeenCalled();
    client.stop();
  });

  it('a 4401 follows session refresh and sign-out without treating it as a membership kick', async () => {
    const store = await makeStore();
    const api = apiWith();
    api.onUnauthorized.mockResolvedValue(null);
    const socket = new FakeSocket();
    const checkAccess = vi.fn(async () => 'unchanged' as const);
    const client = new FeedClient({ api, store, checkAccess, vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws', openSocket: () => socket,
      onEvents: commitPage(store), now: () => 1_000 });
    client.start();
    await tick();
    socket.serverClose(4401);
    await tick();
    expect(checkAccess).not.toHaveBeenCalledWith('kick');
    expect(client.status).toBe('signed-out');
    client.stop();
  });

  it('refreshes on one 4401 then reports signed-out on a second consecutive 4401', async () => {
    const store = await makeStore();
    const api = apiWith();
    const sockets: FakeSocket[] = [];
    const statuses: FeedClientStatus[] = [];
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvents: commitPage(store),
      now: () => 1_000,
      onStatus: (status) => statuses.push(status),
    });
    client.start();
    await tick();

    sockets[0]!.serverClose(4401);
    await tick();

    expect(api.onUnauthorized).toHaveBeenCalledOnce();
    expect(api.onUnauthorized).toHaveBeenCalledWith('access-token-1');
    expect(sockets).toHaveLength(2);
    expect(sockets[1]).toBeDefined();
    sockets[1]!.serverClose(4401);
    await tick();

    expect(api.onUnauthorized).toHaveBeenCalledOnce();
    expect(client.status).toBe('signed-out');
    expect(statuses.at(-1)).toBe('signed-out');
    expect(sockets).toHaveLength(2);
  });

  it('does not report recovery when catch-up finishes after a second 4401 signs out', async () => {
    const store = await makeStore();
    const response = deferred<FeedPage>();
    const api = apiWith();
    api.getFeed.mockReturnValueOnce(response.promise);
    const sockets: FakeSocket[] = [];
    const onCaughtUp = vi.fn();
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvents: commitPage(store),
      now: () => 1_000,
      onCaughtUp,
    });
    client.start();
    await tick();
    sockets[0]!.open();
    const catchingUp = client.catchUp();
    await tick();

    sockets[0]!.serverClose(4401);
    await tick();
    sockets[1]!.serverClose(4401);
    await tick();
    response.resolve({ events: [], last_seq: 0, reset: false });
    await catchingUp;

    expect(client.status).toBe('signed-out');
    expect(onCaughtUp).not.toHaveBeenCalled();
  });

  it('allows another one-time refresh after a successful sequence-bearing open', async () => {
    const store = await makeStore();
    const api = apiWith();
    api.onUnauthorized
      .mockResolvedValueOnce('access-token-2')
      .mockResolvedValueOnce('access-token-3');
    const sockets: FakeSocket[] = [];
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvents: commitPage(store),
      now: () => 1_000,
    });
    client.start();
    await tick();

    sockets[0]!.serverClose(4401);
    await tick();
    sockets[1]!.open();
    sockets[1]!.message({ type: 'seq', seq: 0 });
    await client.catchUp();
    sockets[1]!.serverClose(4401);
    await tick();

    expect(api.onUnauthorized).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(3);
    expect(client.status).not.toBe('signed-out');
    client.stop();
  });

  it('ignores stale socket closes and retries current 4409, 1013 and 1011 closes', async () => {
    const store = await makeStore();
    const api = apiWith();
    const sockets: FakeSocket[] = [];
    let time = 1_000;
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvents: commitPage(store),
      now: () => time,
    });
    client.start();
    await tick();

    for (const code of [4409, 1013, 1011]) {
      const current = sockets.at(-1)!;
      current.open();
      await tick();
      current.serverClose(code);
      time += 1_000;
      await vi.runOnlyPendingTimersAsync();
      await tick();
      expect(sockets.at(-1)).not.toBe(current);
      const count = sockets.length;
      current.serverClose(code);
      await vi.runOnlyPendingTimersAsync();
      expect(sockets).toHaveLength(count);
    }
    client.stop();
  });

  it('backs off instead of immediately looping when the target stays ahead', async () => {
    const store = await makeStore();
    const api = apiWith();
    const socket = new FakeSocket();
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => socket,
      onEvents: commitPage(store),
      now: () => 1_000,
      random: () => 0.5,
    });
    client.start();
    await tick();
    socket.open();
    await client.catchUp();
    await tick();
    const baseline = api.getFeed.mock.calls.length;

    socket.message({ type: 'seq', seq: 10 });
    await client.catchUp();
    expect(api.getFeed).toHaveBeenCalledTimes(baseline + 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(api.getFeed).toHaveBeenCalledTimes(baseline + 1);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(api.getFeed).toHaveBeenCalledTimes(baseline + 2);
    await tick();
    await vi.runOnlyPendingTimersAsync();
    await tick();
    expect(api.getFeed).toHaveBeenCalledTimes(baseline + 3);
    client.stop();
  });

  it('keeps increasing reconnect backoff when opened sockets close before catch-up', async () => {
    const store = await makeStore();
    const api = apiWith();
    api.getFeed.mockRejectedValue(new Error('catch-up failed'));
    const sockets: FakeSocket[] = [];
    const client = new FeedClient({
      api,
      store,
      vaultId: VAULT_ID,
      wsUrl: 'wss://service.test/feed/ws',
      openSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      onEvents: commitPage(store),
      now: () => 1_000,
      random: () => 0.5,
    });
    client.start();
    await tick();

    sockets[0]!.open();
    await tick();
    sockets[0]!.serverClose(1013);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    await tick();
    sockets[1]!.serverClose(1011);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(sockets).toHaveLength(3);
    client.stop();
  });
});
