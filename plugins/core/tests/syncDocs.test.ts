import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  type HocuspocusProviderConfiguration,
} from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DocManager } from '../src/sync/docs';
import { PassCache, type PassApi } from '../src/sync/passes';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { MemoryVault } from './memoryVault';

const NOTE_ID = '10101010101010101010101010101010';
const OTHER_ID = '20202020202020202020202020202020';

interface ManagerFixture {
  manager: DocManager;
  sockets: HocuspocusProviderWebsocket[];
  api: PassApi;
}

const runningServers: TestServer[] = [];
const runningSockets: HocuspocusProviderWebsocket[] = [];
const attached: Array<{ manager: DocManager; nodeIds: string[] }> = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const entry of attached.splice(0)) {
    for (const nodeId of entry.nodeIds) entry.manager.detach(nodeId);
  }
  for (const socket of runningSockets.splice(0)) socket.destroy();
  for (const server of runningServers.splice(0)) await server.stop();
  vi.restoreAllMocks();
});

describe('DocManager', () => {
  it('adopting server state for an identical file leaves the text unchanged', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.noteChangedRemotely([NOTE_ID]);

    expect(server.kapi.text(NOTE_ID)).toBe('hello');
    expect(await vault.readText('Note.md')).toBe('hello');
    const persisted = await persistedText(store, NOTE_ID);
    expect(persisted).toBe('hello');
  });

  it('a locally created note initializes its Yjs history exactly once', async () => {
    const server = await serverWith([[NOTE_ID, '']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.noteCreatedLocally(NOTE_ID);
    await manager.noteCreatedLocally(NOTE_ID);
    await manager.attach(NOTE_ID, 'once');

    expect(await persistedText(store, NOTE_ID)).toBe('hello');
    expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello');
  });

  it('ingests a disk file whose metadata changed while the plugin was stopped', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    await vault.writeText('Note.md', 'local abc');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    const document = await manager.attach(NOTE_ID, 'live');

    expect(document.getText('content').toString()).toBe('local abc');
    expect(server.liveText(NOTE_ID)).toBe('local abc');
  });

  it('write-back followed by its modify event produces no Yjs update', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    await manager.writeBack(NOTE_ID);
    const echoedText = await vault.readText('Note.md');
    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(
      () => document.getText('content').toString() === 'hello remote',
      'remote edit did not reach the manager',
    );
    let updates = 0;
    document.on('update', () => { updates += 1; });

    await manager.ingestDisk(NOTE_ID, echoedText);

    expect(document.getText('content').toString()).toBe('hello remote');
    expect(updates).toBe(0);
  });

  it('an external edit while closed becomes a minimal diff and keeps a concurrent remote edit', async () => {
    const server = await serverWith([[NOTE_ID, 'abc']]);
    const offline = await openRaw(server, NOTE_ID);
    offline.provider.destroy();
    offline.document.getText('content').insert(3, ' remote');

    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'local abc' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);

    await manager.ingestDisk(NOTE_ID, 'local abc');
    const reconnected = await openRaw(server, NOTE_ID, offline.document);
    await waitFor(
      () => server.liveText(NOTE_ID) === 'local abc remote',
      'the concurrent remote insertion was not merged',
    );

    expect(reconnected.document.getText('content').toString()).toBe('local abc remote');
    reconnected.provider.destroy();
  });

  it('updates are in IndexedDB before they are sent', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const durable = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(durable, vault, NOTE_ID, 'Note.md');
    let releaseAppend!: () => void;
    let appendStarted!: () => void;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const started = new Promise<void>((resolve) => { appendStarted = resolve; });
    let appendCount = 0;
    const store = storeWithAppend(durable, async (nodeId, update) => {
      appendCount += 1;
      if (appendCount === 1) {
        await durable.appendUpdate(nodeId, update);
        return;
      }
      appendStarted();
      await appendGate;
      await durable.appendUpdate(nodeId, update);
    });
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    document.getText('content').insert(5, ' local');
    await started;
    await delay(75);
    expect(server.liveText(NOTE_ID)).toBe('hello');
    expect(await durable.updates(NOTE_ID)).toHaveLength(1);

    releaseAppend();
    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello local',
      'persisted edit was not sent',
    );
    expect((await durable.updates(NOTE_ID)).length).toBeGreaterThan(1);
  });

  it('resume with expired pass renews and sends edits made while disconnected', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, sockets, api } = makeManager(server, store, vault, [NOTE_ID], 2);
    const document = await manager.attach(NOTE_ID, 'live');
    const socket = sockets[0]!;

    socket.disconnect();
    await delay(50);
    document.getText('content').insert(5, ' offline');
    await delay(2_100);

    await manager.attach(NOTE_ID, 'live');

    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello offline',
      'offline edit was not sent after resume',
    );
    expect(vi.mocked(api.issuePasses).mock.calls.length).toBeGreaterThan(1);
  }, 10_000);

  it('a server-expired document fetches a fresh pass and re-attaches', async () => {
    const server = await serverWith([[NOTE_ID, 'hello']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager, api } = makeManager(server, store, vault, [NOTE_ID], 2);
    const document = await manager.attach(NOTE_ID, 'live');
    const callsBeforeExpiry = vi.mocked(api.issuePasses).mock.calls.length;

    await waitFor(
      () => vi.mocked(api.issuePasses).mock.calls.length > callsBeforeExpiry,
      'the expired logical document did not request another pass',
      5_000,
    );
    await waitFor(() => manager.awareness(NOTE_ID) !== null, 'expired document did not re-attach');
    document.getText('content').insert(5, ' renewed');

    await waitFor(
      () => server.liveText(NOTE_ID) === 'hello renewed',
      'edit was not relayed after logical pass renewal',
    );
  }, 10_000);

  it('fifty open notes share one socket', async () => {
    const ids = Array.from({ length: 50 }, (_, index) => (index + 1).toString(16).padStart(32, '0'));
    const server = await serverWith(ids.map((id) => [id, ''] as const));
    const store = await makeStore();
    const files = Object.fromEntries(ids.map((id, index) => [`Note ${index}.md`, '']));
    const vault = new MemoryVault(files);
    for (const [index, id] of ids.entries()) await putNote(store, vault, id, `Note ${index}.md`);
    const fixture = makeManager(server, store, vault, ids);

    await Promise.all(ids.map((id) => fixture.manager.attach(id, 'live')));

    expect(fixture.sockets).toHaveLength(1);
    expect(fixture.sockets[0]!.configuration.providerMap.size).toBe(50);
  }, 15_000);

  it('a kicked document (4403) stops syncing and keeps local text', async () => {
    const server = await serverWith([[NOTE_ID, 'hello'], [OTHER_ID, 'other']]);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault, NOTE_ID, 'Note.md');
    const { manager } = makeManager(server, store, vault, [NOTE_ID]);
    const document = await manager.attach(NOTE_ID, 'live');

    await server.kick('node', NOTE_ID);
    await waitFor(() => manager.awareness(NOTE_ID) === null, 'kicked document stayed attached');
    document.getText('content').insert(5, ' local');
    await waitFor(
      async () => (await persistedText(store, NOTE_ID)) === 'hello local',
      'post-kick edit was not persisted locally',
    );
    await delay(75);

    expect(document.getText('content').toString()).toBe('hello local');
    expect(server.kapi.text(NOTE_ID)).toBe('hello');
  });
});

describe('PassCache', () => {
  it('batches at 200 and renews passes with less than 60 seconds remaining', async () => {
    let now = 1_000;
    const api: PassApi = {
      issuePasses: vi.fn(async (nodeIds: string[]) => ({
        passes: nodeIds.map((nodeId) => ({
          node_id: nodeId,
          pass: `pass-${nodeId}`,
          mode: 'edit' as const,
          expires_in: 300,
        })),
      })),
    };
    const cache = new PassCache(api, () => now);
    const ids = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(32, '0'));

    expect(await cache.get(ids)).toHaveLength(201);
    expect(vi.mocked(api.issuePasses).mock.calls.map(([batch]) => batch.length)).toEqual([200, 1]);
    await cache.get(ids);
    expect(api.issuePasses).toHaveBeenCalledTimes(2);

    now += 241;
    await cache.get(ids);
    expect(vi.mocked(api.issuePasses).mock.calls.map(([batch]) => batch.length)).toEqual([200, 1, 200, 1]);
  });
});

async function serverWith(entries: ReadonlyArray<readonly [string, string]>): Promise<TestServer> {
  const server = await startTestServer();
  runningServers.push(server);
  for (const [nodeId, text] of entries) server.kapi.documents.set(nodeId, encodedText(text));
  return server;
}

async function makeStore(): Promise<LocalStore> {
  return openLocalStore(`sync-docs-${databaseSequence++}`, new IDBFactory());
}

async function putNote(
  store: LocalStore,
  vault: MemoryVault,
  id: string,
  path: string,
): Promise<void> {
  const stats = await vault.stat(path);
  if (stats === null) throw new Error(`missing fixture note ${path}`);
  const node: LocalNode = {
    id,
    parentId: null,
    name: path,
    kind: 'note',
    revision: 1,
    path,
    syncedSha256: null,
    mtime: stats.mtime,
    size: stats.size,
  };
  await store.mutate({ putNodes: [node] });
}

function makeManager(
  server: TestServer,
  store: LocalStore,
  adapter: MemoryVault,
  nodeIds: string[],
  lifetimeSeconds = 300,
): ManagerFixture {
  const sockets: HocuspocusProviderWebsocket[] = [];
  const api: PassApi = {
    issuePasses: vi.fn(async (requested: string[]) => {
      const now = Math.floor(Date.now() / 1_000);
      return {
        passes: requested.map((nodeId) => ({
          node_id: nodeId,
          pass: server.keys.mintPass({
            sub: 'user-1',
            sid: 'device-1',
            doc: nodeId,
            mode: 'edit',
            iat: now,
            exp: now + lifetimeSeconds,
          }),
          mode: 'edit' as const,
          expires_in: lifetimeSeconds,
        })),
      };
    }),
  };
  const manager = new DocManager({
    api,
    store,
    adapter,
    syncUrl: server.url,
    createSocket: (url) => {
      const socket = new HocuspocusProviderWebsocket({
        url,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        minDelay: 10,
        maxDelay: 20,
        jitter: false,
        maxAttempts: 3,
      });
      sockets.push(socket);
      runningSockets.push(socket);
      return socket;
    },
    now: () => Date.now() / 1_000,
  });
  attached.push({ manager, nodeIds });
  return { manager, sockets, api };
}

async function openRaw(
  server: TestServer,
  nodeId: string,
  document = new Y.Doc(),
): Promise<{ document: Y.Doc; provider: HocuspocusProvider }> {
  const now = Math.floor(Date.now() / 1_000);
  const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('raw provider sync timed out')), 4_000);
    let candidate!: HocuspocusProvider;
    candidate = new HocuspocusProvider({
      url: server.url,
      name: nodeId,
      document,
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      token: server.keys.mintPass({
        sub: 'remote-user',
        sid: `remote-${Math.random()}`,
        doc: nodeId,
        mode: 'edit',
        iat: now,
        exp: now + 300,
      }),
      onSynced: () => {
        clearTimeout(timer);
        resolve(candidate);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(reason));
      },
    } as HocuspocusProviderConfiguration);
  });
  return { document, provider };
}

function storeWithAppend(
  store: LocalStore,
  appendUpdate: LocalStore['appendUpdate'],
): LocalStore {
  return {
    getBinding: () => store.getBinding(),
    setBinding: (binding) => store.setBinding(binding),
    nodes: () => store.nodes(),
    queued: () => store.queued(),
    deferred: () => store.deferred(),
    unsyncable: () => store.unsyncable(),
    pendingHooks: () => store.pendingHooks(),
    cursor: () => store.cursor(),
    mutate: (mutation) => store.mutate(mutation),
    appendUpdate,
    updates: (nodeId) => store.updates(nodeId),
    compact: (nodeId, state) => store.compact(nodeId, state),
    deleteDoc: (nodeId) => store.deleteDoc(nodeId),
    clear: () => store.clear(),
  };
}

function encodedText(text: string): Uint8Array {
  const document = new Y.Doc();
  if (text !== '') document.getText('content').insert(0, text);
  const state = Y.encodeStateAsUpdate(document);
  document.destroy();
  return state;
}

async function persistedText(store: LocalStore, nodeId: string): Promise<string> {
  const document = new Y.Doc();
  for (const update of await store.updates(nodeId)) Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(10);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
