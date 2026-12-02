import { request } from 'node:http';

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  type HocuspocusProviderConfiguration,
} from '@hocuspocus/provider';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import {
  MemoryKapi,
  startTestServer,
  testKeys,
  type TestServer,
} from '../src/testing.js';

const DOC_A = 'a'.repeat(32);
const DOC_B = 'b'.repeat(32);
const DOC_C = 'c'.repeat(32);

interface Client {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  closeEvents: number[];
}

const running = new Set<TestServer>();

afterEach(async () => {
  await Promise.all(Array.from(running, async (server) => server.stop()));
  running.clear();
});

function pass(
  keys: ReturnType<typeof testKeys>,
  doc: string,
  overrides: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  return keys.mintPass({
    sub: 'user-1',
    sid: 'session-1',
    doc,
    mode: 'edit',
    iat: now,
    exp: now + 60,
    ...overrides,
  });
}

async function openClient(
  url: string,
  name: string,
  token: string | (() => string) | (() => Promise<string>),
  options: {
    doc?: Y.Doc;
    websocketProvider?: HocuspocusProviderWebsocket;
    awareness?: boolean;
  } = {},
): Promise<Client> {
  const doc = options.doc ?? new Y.Doc();
  const closeEvents: number[] = [];
  let provider!: HocuspocusProvider;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sync timeout for ${name}`)), 5_000);
    provider = new HocuspocusProvider({
      name,
      document: doc,
      token,
      ...(options.websocketProvider === undefined
        ? { url, WebSocketPolyfill: WebSocket, maxAttempts: 1 }
        : { websocketProvider: options.websocketProvider }),
      awareness: options.awareness === false ? null : undefined,
      onSynced: () => {
        clearTimeout(timer);
        resolve();
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`authentication failed: ${reason}`));
      },
      onClose: ({ event }) => closeEvents.push(event.code),
    } as HocuspocusProviderConfiguration);
    if (options.websocketProvider !== undefined) provider.attach();
  });

  return { doc, provider, closeEvents };
}

async function expectRejected(url: string, name: string, token: string): Promise<void> {
  const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('authentication result timeout')), 3_000);
    let candidate!: HocuspocusProvider;
    candidate = new HocuspocusProvider({
      url,
      name,
      token,
      document: new Y.Doc(),
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => reject(new Error('invalid pass was accepted')),
      onAuthenticationFailed: () => {
        clearTimeout(timer);
        resolve(candidate);
      },
    } as HocuspocusProviderConfiguration);
  });
  provider.destroy();
}

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function setup(documents: string[]) {
  const keys = testKeys();
  const kapi = new MemoryKapi([keys.jwk]);
  for (const document of documents) kapi.documents.set(document, new Uint8Array());
  const server = await startTestServer({ kapi });
  running.add(server);
  return { keys, kapi, server };
}

describe('sync server', () => {
  it('rejects a forged, expired, wrong-document or wrong-audience pass', async () => {
    const { keys, server } = await setup([DOC_A]);
    const valid = pass(keys, DOC_A);
    const [header, payload, signature] = valid.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')),
      sub: 'attacker',
    })).toString('base64url');

    await expectRejected(server.url, DOC_A, `${header}.${forgedPayload}.${signature}`);
    await expectRejected(server.url, DOC_A, pass(keys, DOC_A, { exp: Math.floor(Date.now() / 1000) }));
    await expectRejected(server.url, DOC_A, pass(keys, DOC_B));
    await expectRejected(server.url, DOC_A, pass(keys, DOC_A, { aud: 'somewhere-else' }));
  });

  it('applies edits from an edit pass and stores them through Python', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));

    client.doc.getText('content').insert(0, 'saved through Python');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'server did not acknowledge edit');
    client.provider.destroy();
    await kapi.waitForStores(1);

    expect(kapi.text(DOC_A)).toBe('saved through Python');
    expect(kapi.stores.at(-1)?.editors).toEqual([
      { user_id: 'user-1', session_id: 'session-1' },
    ]);
  });

  it('never applies or stores an update from a read-only pass, and still relays its awareness', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const editor = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'editor', sid: 'editor-session',
    }));
    const reader = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'reader', sid: 'reader-session', mode: 'read',
    }));

    reader.provider.awareness?.setLocalStateField('cursor', { anchor: 3 });
    await waitFor(
      () => Array.from(editor.provider.awareness?.getStates().values() ?? [])
        .some((state) => state.cursor?.anchor === 3),
      'read-only awareness was not relayed',
    );
    reader.doc.getText('content').insert(0, 'forbidden');
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(editor.doc.getText('content').toString()).toBe('');
    expect(kapi.stores).toHaveLength(0);
    reader.provider.destroy();
    editor.provider.destroy();
  });

  it('closes the connection with 4408 when the pass expires without renewal', async () => {
    const { keys, server } = await setup([DOC_A]);
    const now = Math.floor(Date.now() / 1000);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A, { iat: now, exp: now + 1 }));

    await waitFor(() => client.closeEvents.includes(4408), 'connection did not expire', 3_000);
    client.provider.destroy();
  });

  it('does not drain queued edits when a pass expires during document load', async () => {
    const keys = testKeys();
    class SlowKapi extends MemoryKapi {
      override async load(nodeId: string): Promise<Uint8Array | null> {
        await new Promise((resolve) => setTimeout(resolve, 1_100));
        return super.load(nodeId);
      }
    }
    const kapi = new SlowKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi });
    running.add(server);
    const now = Math.floor(Date.now() / 1000);
    const document = new Y.Doc();
    document.getText('content').insert(0, 'queued after authentication');

    const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('expired load was not rejected')), 3_000);
      let candidate!: HocuspocusProvider;
      candidate = new HocuspocusProvider({
        url: server.url,
        name: DOC_A,
        token: pass(keys, DOC_A, { iat: now, exp: now + 1 }),
        document,
        awareness: null,
        WebSocketPolyfill: WebSocket,
        maxAttempts: 1,
        onSynced: () => reject(new Error('expired queued edit was accepted')),
        onAuthenticationFailed: () => {
          clearTimeout(timer);
          resolve(candidate);
        },
      } as HocuspocusProviderConfiguration);
    });
    provider.destroy();

    expect(kapi.text(DOC_A)).toBe('');
    expect(kapi.stores).toHaveLength(0);
  });

  it('keeps the connection when a renewed pass arrives before expiry', async () => {
    const { keys, server } = await setup([DOC_A]);
    const now = Math.floor(Date.now() / 1000);
    let token = pass(keys, DOC_A, { iat: now, exp: now + 1 });
    const client = await openClient(server.url, DOC_A, () => token);
    token = pass(keys, DOC_A, { iat: now, exp: now + 4 });
    await client.provider.sendToken();

    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(client.closeEvents).not.toContain(4408);
    expect(client.provider.isAuthenticated).toBe(true);

    token = pass(keys, DOC_A, { iat: now + 1, exp: now + 4, mode: 'read' });
    await client.provider.sendToken();
    client.doc.getText('content').insert(0, 'blocked after downgrade');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.kapi.text(DOC_A)).toBe('');
    client.provider.destroy();
  });

  it('kick by session, user and node closes exactly the matching connections with 4403', async () => {
    const { keys, server } = await setup([DOC_A, DOC_B, DOC_C]);
    const clients = await Promise.all([
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: 'u1', sid: 's1' })),
      openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: 'u1', sid: 's2' })),
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: 'u2', sid: 's3' })),
      openClient(server.url, DOC_C, pass(keys, DOC_C, { sub: 'u3', sid: 's4' })),
    ]);

    await expect(server.kick('session', 's1')).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[0]!.closeEvents.includes(4403), 'session kick did not close');
    expect(clients.slice(1).every((client) => client.closeEvents.length === 0)).toBe(true);

    await expect(server.kick('user', 'u1')).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[1]!.closeEvents.includes(4403), 'user kick did not close');
    expect(clients[2]!.closeEvents).toHaveLength(0);
    expect(clients[3]!.closeEvents).toHaveLength(0);

    await expect(server.kick('node', DOC_A)).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[2]!.closeEvents.includes(4403), 'node kick did not close');
    expect(clients[3]!.closeEvents).toHaveLength(0);
    for (const client of clients) client.provider.destroy();
  });

  it('serves many documents over one socket', async () => {
    const ids = Array.from({ length: 50 }, (_, index) => index.toString(16).padStart(32, '0'));
    const { keys, kapi, server } = await setup(ids);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: server.url,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
    });
    const clients = await Promise.all(ids.map((id, index) => openClient(
      server.url,
      id,
      pass(keys, id, { sid: `many-${index}` }),
      { websocketProvider, awareness: false },
    )));

    expect(kapi.loads).toHaveLength(50);
    expect(websocketProvider.configuration.providerMap.size).toBe(50);
    for (const client of clients) client.provider.destroy();
    websocketProvider.destroy();
  });

  it('catches up a reconnecting client by state vector', async () => {
    const { keys, server } = await setup([DOC_A]);
    const first = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sid: 'first' }));
    const reconnecting = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sid: 'second' }));
    first.doc.getText('content').insert(0, 'one');
    await waitFor(() => reconnecting.doc.getText('content').toString() === 'one', 'initial relay failed');
    reconnecting.provider.destroy();

    first.doc.getText('content').insert(3, ' two');
    const caughtUp = await openClient(
      server.url,
      DOC_A,
      pass(keys, DOC_A, { sid: 'second' }),
      { doc: reconnecting.doc },
    );
    expect(caughtUp.doc.getText('content').toString()).toBe('one two');
    caughtUp.provider.destroy();
    first.provider.destroy();
  });

  it('replace-text applies a minimal diff that keeps a concurrent edit', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const seed = new Y.Doc();
    seed.getText('content').insert(0, 'hello world');
    const state = Y.encodeStateAsUpdate(seed);
    kapi.documents.set(DOC_A, state);
    const concurrent = new Y.Doc();
    Y.applyUpdate(concurrent, state);
    concurrent.getText('content').insert(concurrent.getText('content').length, '!');
    await expect(server.replaceText(DOC_A, 'hello brave world')).resolves.toEqual({
      previous_text: 'hello world',
    });
    const merged = await openClient(server.url, DOC_A, pass(keys, DOC_A), { doc: concurrent });
    await waitFor(
      () => merged.doc.getText('content').toString() === 'hello brave world!',
      'concurrent edit did not survive replace-text',
    );
    merged.provider.destroy();
  });

  it('flushes pending stores on destroy', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'flush me');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not accepted before destroy');

    running.delete(server);
    await server.stop();

    expect(kapi.text(DOC_A)).toBe('flush me');
    expect(kapi.stores).toHaveLength(1);
    client.provider.destroy();
  });

  it('internal API answers 404 without the secret', async () => {
    const { server } = await setup([DOC_A]);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        socketPath: server.internalSocketPath,
        method: 'POST',
        path: '/kick',
        headers: { 'content-type': 'application/json' },
      }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ kind: 'node', id: DOC_A }));
    });

    expect(status).toBe(404);
  });
});
