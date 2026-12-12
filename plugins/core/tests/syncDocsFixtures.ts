import { HocuspocusProviderWebsocket, type HocuspocusProvider } from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterEach, vi } from 'vitest';

import type { CheckAccess } from '../src/sync/access';
import { DocManager, type DocManagerDeps } from '../src/sync/docs';
import { sha256Bytes } from '../src/sync/hash';
import type { PassApi } from '../src/sync/passes';
import type { RoleGate } from '../src/sync/roleGate';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import { MemoryVault } from './memoryVault';

export const NOTE_ID = '10101010101010101010101010101010';
export const OTHER_ID = '20202020202020202020202020202020';

interface ManagerFixture {
  manager: DocManager;
  sockets: HocuspocusProviderWebsocket[];
  api: PassApi;
}

const runningServers: TestServer[] = [];
export const runningSockets: HocuspocusProviderWebsocket[] = [];
const attached: Array<{ manager: DocManager; nodeIds: string[] }> = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const entry of attached.splice(0)) {
    for (const nodeId of entry.nodeIds) entry.manager.detach(nodeId);
    await entry.manager.dispose();
  }
  for (const socket of runningSockets.splice(0)) socket.destroy();
  for (const server of runningServers.splice(0)) await server.stop();
  vi.restoreAllMocks();
});

export async function serverWith(entries: ReadonlyArray<readonly [string, string]>): Promise<TestServer> {
  const server = await startTestServer();
  runningServers.push(server);
  for (const [nodeId, text] of entries) server.kapi.documents.set(nodeId, encodedText(text));
  return server;
}

export async function makeStore(): Promise<LocalStore> {
  return openLocalStore(`sync-docs-${databaseSequence++}`, new IDBFactory());
}

export async function putNote(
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

export function makeManager(
  server: TestServer,
  store: LocalStore,
  adapter: MemoryVault,
  nodeIds: string[],
  lifetimeSeconds = 300,
  onProviderAttached?: (provider: HocuspocusProvider) => void,
  roleGate?: RoleGate,
  checkAccess?: CheckAccess,
  sharedSocket?: HocuspocusProviderWebsocket,
  onStatusChange?: () => void,
  retryScheduler?: DocManagerDeps['retryScheduler'],
): ManagerFixture {
  const sockets: HocuspocusProviderWebsocket[] = [];
  const api: PassApi = {
    issuePasses: vi.fn(async (requested: string[]) => {
      const now = Math.floor(Date.now() / 1_000);
      return {
        passes: requested.map((nodeId) => ({
          node_id: nodeId,
          pass: server.keys.mintPass({
            sub: 'b'.repeat(32),
            sid: 'c'.repeat(32),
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
    onStatusChange,
    ...(checkAccess === undefined ? {} : { checkAccess }),
    ...(roleGate === undefined ? {} : { roleGate }),
    api,
    store,
    adapter: roleGate?.adapter ?? adapter,
    syncUrl: server.url,
    ...(sharedSocket === undefined ? {} : { socket: () => sharedSocket }),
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
      if (onProviderAttached !== undefined) {
        const attachProvider = socket.attach.bind(socket);
        socket.attach = (provider) => {
          onProviderAttached(provider);
          attachProvider(provider);
        };
      }
      sockets.push(socket);
      runningSockets.push(socket);
      return socket;
    },
    now: () => Date.now() / 1_000,
    retryScheduler: retryScheduler ?? {
      set: (callback, delayMs) => setTimeout(callback, delayMs),
      clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
  attached.push({ manager, nodeIds });
  return { manager, sockets, api };
}

export function encodedText(text: string): Uint8Array {
  const document = new Y.Doc();
  if (text !== '') document.getText('content').insert(0, text);
  const state = Y.encodeStateAsUpdate(document);
  document.destroy();
  return state;
}

export async function persistedText(store: LocalStore, nodeId: string): Promise<string> {
  const document = new Y.Doc();
  for (const update of await store.updates(nodeId)) Y.applyUpdate(document, update);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

export async function waitFor(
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

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export const hash = (text: string) => sha256Bytes(new TextEncoder().encode(text));

export async function mixedLegacyNote(suffix = ' local') {
  const server = await serverWith([[NOTE_ID, 'hello']]);
  const store = await makeStore();
  const vault = new MemoryVault({ 'Note.md': 'hello' + suffix });
  await putNote(store, vault, NOTE_ID, 'Note.md');
  const base = server.kapi.documents.get(NOTE_ID)!;
  const syncedSha256 = await hash('hello');
  await store.mutate({ putNodes: [{ ...(await store.nodes())[0]!, syncedSha256, diskBaseline: base }] });
  const mixed = new Y.Doc();
  Y.applyUpdate(mixed, base);
  const before = Y.encodeStateVector(mixed);
  mixed.getText('content').insert(5, suffix);
  await store.appendUpdate(NOTE_ID, base);
  await store.appendUpdate(NOTE_ID, Y.encodeStateAsUpdate(mixed, before));
  const diskState = Y.encodeStateAsUpdate(mixed);
  mixed.destroy();
  return { server, store, vault, syncedSha256, diskState };
}
