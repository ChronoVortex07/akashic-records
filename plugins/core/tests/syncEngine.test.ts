import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapabilitiesV2 } from '../src/client/contract';
import type { FeedPage, NodeView, TreeOp } from '../src/sync/contract';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../src/sync/store';
import { MemoryVault } from './memoryVault';

const NOTE_ID = '11111111111111111111111111111111';
const VAULT_ID = '22222222222222222222222222222222';
const USER_ID = '33333333333333333333333333333333';
const SESSION_ID = '44444444444444444444444444444444';

const runningServers: TestServer[] = [];
const runningEngines: SyncEngine[] = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const engine of runningEngines.splice(0)) await engine.stop();
  for (const server of runningServers.splice(0)) await server.stop();
  vi.restoreAllMocks();
});

describe('SyncEngine lifecycle', () => {
  it('engine stops cleanly on sign-out and leaves files untouched', async () => {
    const fixture = await makeFixture();
    const before = await vaultTexts(fixture.vault);
    await fixture.engine.start(binding(fixture.server));
    await fixture.engine.attach(NOTE_ID, 'live');

    await fixture.engine.stop();
    fixture.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });

    expect(await vaultTexts(fixture.vault)).toEqual(before);
    expect(fixture.feedSockets[0]?.closes).toEqual([{ code: 1000, reason: 'stopped' }]);
    expect(fixture.engine.getStatus().state).toBe('signed-out');
    await expect(fixture.engine.attach(NOTE_ID, 'live')).rejects.toThrow('not running');
  });

  it('onResume reconnects the feed and the shared socket', async () => {
    const fixture = await makeFixture();
    await fixture.engine.start(binding(fixture.server));
    await fixture.engine.attach(NOTE_ID, 'live');
    await waitFor(() => fixture.docSockets.length === 1, 'shared socket was not created');
    await waitFor(() => fixture.feedSockets.length === 1, 'feed socket was not created');
    const shared = fixture.docSockets[0]!;
    shared.disconnect();
    const reconnect = vi.spyOn(shared, 'connect');

    await fixture.engine.onResume();

    expect(fixture.feedSockets).toHaveLength(2);
    expect(fixture.feedSockets[0]?.closes).toEqual([{ code: 1000, reason: 'stopped' }]);
    expect(reconnect).toHaveBeenCalled();
    expect(fixture.engine.getStatus().state).toBe('live');
  });
});

class FeedSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  send(): void {}
  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 3;
  }
}

interface Fixture {
  server: TestServer;
  store: LocalStore;
  vault: MemoryVault;
  engine: SyncEngine;
  feedSockets: FeedSocket[];
  docSockets: HocuspocusProviderWebsocket[];
}

async function makeFixture(): Promise<Fixture> {
  const server = await startTestServer();
  runningServers.push(server);
  const initial = new Y.Doc();
  initial.getText('content').insert(0, 'hello');
  server.kapi.documents.set(NOTE_ID, Y.encodeStateAsUpdate(initial));
  initial.destroy();
  const store = await openLocalStore(`sync-engine-${databaseSequence++}`, new IDBFactory());
  const vault = new MemoryVault({ 'Note.md': 'hello' });
  await putNote(store, vault);
  const feedSockets: FeedSocket[] = [];
  const docSockets: HocuspocusProviderWebsocket[] = [];
  const engine = new SyncEngine({
    api: apiFor(server),
    store,
    adapter: vault,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    openFeedSocket: () => {
      const socket = new FeedSocket();
      feedSockets.push(socket);
      return socket;
    },
    createDocSocket: (url) => {
      const socket = new HocuspocusProviderWebsocket({
        url,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        minDelay: 10,
        maxDelay: 20,
        jitter: false,
        maxAttempts: 3,
      });
      docSockets.push(socket);
      return socket;
    },
  });
  runningEngines.push(engine);
  return { server, store, vault, engine, feedSockets, docSockets };
}

function apiFor(server: TestServer): SyncEngineApi {
  const treeNode = nodeView();
  return {
    capabilities: async () => capabilities(server.url),
    getTree: async () => ({ seq: 0, nodes: [treeNode] }),
    applyOps: async (_vaultId: string, operations: TreeOp[]) => ({
      results: operations.map((operation) => ({ op_id: operation.op_id, status: 'ok' as const, node: treeNode })),
    }),
    getAccessToken: async () => 'feed-access-token',
    onUnauthorized: async () => null,
    getFeed: async (_vaultId: string, after: number): Promise<FeedPage> => ({
      events: [], last_seq: after, reset: false,
    }),
    issuePasses: async (nodeIds) => {
      const now = Math.floor(Date.now() / 1_000);
      return {
        passes: nodeIds.map((nodeId) => ({
          node_id: nodeId,
          pass: server.keys.mintPass({
            sub: USER_ID,
            sid: SESSION_ID,
            doc: nodeId,
            mode: 'edit',
            iat: now,
            exp: now + 300,
          }),
          mode: 'edit' as const,
          expires_in: 300,
        })),
      };
    },
  };
}

async function putNote(store: LocalStore, vault: MemoryVault): Promise<void> {
  const stats = await vault.stat('Note.md');
  if (stats === null) throw new Error('missing test note');
  const note: LocalNode = {
    id: NOTE_ID,
    parentId: null,
    name: 'Note.md',
    kind: 'note',
    revision: 1,
    path: 'Note.md',
    syncedSha256: await sha256('hello'),
    mtime: stats.mtime,
    size: stats.size,
  };
  await store.mutate({ putNodes: [note] });
}

function nodeView(): NodeView {
  return {
    id: NOTE_ID,
    parent_id: null,
    name: 'Note.md',
    kind: 'note',
    revision: 1,
    text_sha256: null,
  };
}

function binding(server: TestServer): Binding {
  const service = new URL(server.url);
  service.protocol = service.protocol === 'wss:' ? 'https:' : 'http:';
  return {
    serviceUrl: service.toString(),
    vaultId: VAULT_ID,
    vaultName: 'Test vault',
    userId: USER_ID,
    boundAt: Date.now(),
  };
}

function capabilities(syncUrl: string): CapabilitiesV2 {
  return {
    service: { name: 'knowledge-api', instance: 'test', version: 'test' },
    api: { version: 2, revision: 0, supported_versions: [2] },
    capabilities: [],
    auth: {
      user: { id: USER_ID, email: null, display_name: 'User', role: 'owner' },
      device_session_id: SESSION_ID,
      device_name: 'Laptop',
    },
    sync: { url: syncUrl },
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function vaultTexts(vault: MemoryVault): Promise<Record<string, string>> {
  const texts: Record<string, string> = {};
  for (const entry of await vault.list()) {
    if (entry.kind === 'file') texts[entry.path] = await vault.readText(entry.path);
  }
  return texts;
}

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
