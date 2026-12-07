import { afterEach, describe, expect, it, vi } from 'vitest';

import { FeedHub } from '../src/sync/feedHub';
import type { WebSocketLike } from '../src/sync/feed';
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
