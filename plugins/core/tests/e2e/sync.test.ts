// Two headless plugin devices against the real knowledge-api and sync-server containers.
// Run only through scripts/e2e.sh; the ordinary unit suite has no KAPI_E2E_URL.
import { readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { SignInFlow } from '../../src/account/signin';
import { SessionManager, type SecretStore } from '../../src/account/session';
import type { Clock } from '../../src/client/connection';
import type { CapabilitiesV2 } from '../../src/client/contract';
import { NetworkError, type HttpTransport } from '../../src/client/transport';
import { inventoryLocalNotes, planBinding } from '../../src/sync/binding';
import { SyncApi } from '../../src/sync/api';
import type { TreeOp } from '../../src/sync/contract';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { migrateLegacyBinding, openRegistry, type Registry } from '../../src/sync/registry';
import { openLocalStore, type Binding, type LocalStore } from '../../src/sync/store';
import { MemoryVault } from '../memoryVault';

const URL_ = process.env.KAPI_E2E_URL;
const MAIL = process.env.KAPI_E2E_MAIL_DIR;
const INTERNAL_SOCKET = process.env.KAPI_E2E_INTERNAL_SOCKET;
const INTERNAL_SECRET_FILE = process.env.KAPI_E2E_INTERNAL_SECRET_FILE;
const OWNER_EMAIL = 'e2e-owner@example.com';
const TEST_TIMEOUT = 30_000;
const LOG_CANARY_NOTE_NAME = 'ARLogCanaryNote-7f3a.md';
const LOG_CANARY_FOLDER_NAME = 'ARLogCanaryFolder-8b4c';
const LOG_CANARY_PATH = `${LOG_CANARY_FOLDER_NAME}/${LOG_CANARY_NOTE_NAME}`;
const LOG_CANARY_TEXT = 'AR_LOG_CANARY_TEXT_91d5_live_note';

const fetchTransport: HttpTransport = async (request) => {
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => (headers[key] = value));
    if (request.responseType === 'bytes') {
      return { status: response.status, headers, text: '', bytes: await response.arrayBuffer() };
    }
    return { status: response.status, headers, text: await response.text() };
  } catch (error) {
    throw new NetworkError(error instanceof Error ? error.message : 'fetch failed');
  }
};

const nodeClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }
}

class BrowserSession {
  private readonly cookies = new Map<string, string>();

  get(path: string): Promise<Response> {
    return this.request(path, { method: 'GET' });
  }

  postForm(path: string, fields: Record<string, string>): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await fetch(new URL(path, URL_).toString(), { ...init, headers, redirect: 'manual' });
    const extended = response.headers as Headers & { getSetCookie?: () => string[] };
    const combined = response.headers.get('set-cookie');
    for (const header of extended.getSetCookie?.() ?? (combined === null ? [] : [combined])) {
      for (const match of header.matchAll(/(?:^|,\s*)(__Host-[A-Za-z0-9_-]+)=([^;,\s]*)/g)) {
        const name = match[1];
        const value = match[2]?.replace(/^"|"$/g, '');
        if (name === undefined || value === undefined) continue;
        if (value === '') this.cookies.delete(name);
        else this.cookies.set(name, value);
      }
    }
    return response;
  }
}

interface SignedInDevice {
  sessions: SessionManager;
  api: SyncApi;
  capabilities: CapabilitiesV2;
}

interface Runtime {
  auth: SignedInDevice;
  vault: MemoryVault;
  store: LocalStore;
  engine: SyncEngine;
  restart(): Promise<void>;
  registry: Registry;
  binding: Binding;
  feedSockets: Array<{ path: string; socket: WebSocket }>;
  rawDocSockets: Array<{ path: string; socket: WebSocket }>;
  docSockets: Array<{ path: string; socket: HocuspocusProviderWebsocket }>;
}

interface Fixture {
  a: Runtime;
  b: Runtime;
  noteId: string;
  path: string;
  initialText: string;
}

const runtimes: Runtime[] = [];
const disposableSessions: SessionManager[] = [];
let deviceA: SignedInDevice;
let deviceB: SignedInDevice;
let installSequence = 1;

beforeAll(async () => {
  if (URL_ === undefined) return;
  // SyncApi and FeedClient use the browser timer surface; Node supplies the same timers globally.
  Object.assign(globalThis, { window: globalThis });
  deviceA = await signIn('E2E Sync Device A');
  deviceB = await signIn('E2E Sync Device B');
}, TEST_TIMEOUT);

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.engine.stop();
    runtime.store.close();
    runtime.registry.close();
  }
});

afterAll(() => {
  deviceA?.sessions.dispose();
  deviceB?.sessions.dispose();
  for (const sessions of disposableSessions) sessions.dispose();
});

describe.skipIf(!URL_)('live two-device note sync', () => {
  it('concurrent edits to one note on two devices converge', async () => {
    const fixture = await createFixture();
    const left = requireDoc(fixture.a, fixture.noteId);
    const right = requireDoc(fixture.b, fixture.noteId);

    left.getText(TEXT_KEY).insert(0, 'left ');
    right.getText(TEXT_KEY).insert(right.getText(TEXT_KEY).length, ' right');

    await waitFor(
      () => docText(left) === 'left middle right' && docText(right) === 'left middle right',
      'concurrent documents did not converge exactly',
    );
    await waitFor(
      async () => await persistedText(fixture.noteId) === 'left middle right',
      'concurrent text did not reach Python persistence exactly',
    );
    expect(docText(left)).toBe('left middle right');
    expect(docText(right)).toBe('left middle right');
    expect(await persistedText(fixture.noteId)).toBe('left middle right');
  }, TEST_TIMEOUT);

  it('syncs fixed log-privacy canaries without exposing names, paths or note text', async () => {
    const fixture = await createFixture();
    await fixture.a.vault.createFolder(LOG_CANARY_FOLDER_NAME);
    fixture.a.vault.emit({ type: 'create', path: LOG_CANARY_FOLDER_NAME, kind: 'folder' });
    await waitFor(async () => await fixture.b.vault.stat(LOG_CANARY_FOLDER_NAME) !== null,
      'log-canary folder did not sync');
    await fixture.a.vault.writeText(LOG_CANARY_PATH, LOG_CANARY_TEXT);
    fixture.a.vault.emit({ type: 'create', path: LOG_CANARY_PATH, kind: 'file' });

    await waitFor(async () => await fixture.b.vault.stat(LOG_CANARY_PATH) !== null
      && await fixture.b.vault.readText(LOG_CANARY_PATH) === LOG_CANARY_TEXT,
      'log-canary note did not sync');
    expect(await fixture.b.vault.readText(LOG_CANARY_PATH)).toBe(LOG_CANARY_TEXT);
  }, TEST_TIMEOUT);

  it('offline edits on both devices merge on reconnect without conflict copies', async () => {
    const fixture = await createFixture({ initialText: 'middle' });
    await Promise.all([fixture.a.engine.stop(), fixture.b.engine.stop()]);
    await waitFor(
      () => openSocketPaths(fixture.a).length === 0 && openSocketPaths(fixture.b).length === 0,
      'offline devices still had an open feed or document socket',
    );
    expect(openSocketPaths(fixture.a)).toEqual([]);
    expect(openSocketPaths(fixture.b)).toEqual([]);
    await fixture.a.vault.writeText(fixture.path, 'left middle');
    await fixture.b.vault.writeText(fixture.path, 'middle right');

    await Promise.all([
      fixture.a.restart(),
      fixture.b.restart(),
    ]);
    const [left, right] = await Promise.all([
      fixture.a.engine.attach(fixture.noteId, 'live'),
      fixture.b.engine.attach(fixture.noteId, 'live'),
    ]);

    await waitFor(
      () => docText(left) === docText(right)
        && docText(left).includes('left')
        && docText(left).includes('right'),
      'offline edits did not merge',
    );
    expect(docText(left)).toBe('left middle right');
    expect(docText(right)).toBe('left middle right');
    fixture.a.engine.detach(fixture.noteId);
    fixture.b.engine.detach(fixture.noteId);
    await waitFor(
      () => fixture.a.engine.ydoc(fixture.noteId) === null && fixture.b.engine.ydoc(fixture.noteId) === null,
      'live offline documents did not detach before vault write-back',
    );
    await Promise.all([
      fixture.a.engine.attach(fixture.noteId, 'once'),
      fixture.b.engine.attach(fixture.noteId, 'once'),
    ]);
    await waitFor(
      async () => await fixture.a.vault.readText(fixture.path) === 'left middle right'
        && await fixture.b.vault.readText(fixture.path) === 'left middle right',
      'merged offline text was not written to both vault files',
    );
    expect(await fixture.a.vault.readText(fixture.path)).toBe('left middle right');
    expect(await fixture.b.vault.readText(fixture.path)).toBe('left middle right');
    const allPaths = [
      ...(await fixture.a.vault.list()).map(({ path }) => path),
      ...(await fixture.b.vault.list()).map(({ path }) => path),
    ];
    expect(allPaths.filter((path) => /conflict/i.test(path))).toEqual([]);
  }, TEST_TIMEOUT);

  it('a retried create does not duplicate the note', async () => {
    const fixture = await createFixture();
    const originalApply = fixture.a.auth.api.applyOps.bind(fixture.a.auth.api);
    const createCalls: TreeOp[] = [];
    let loseFirstResponse = true;
    fixture.a.auth.api.applyOps = async (vaultId: string, operations: TreeOp[]) => {
      createCalls.push(...operations
        .filter((operation) => operation.type === 'create' && operation.name === 'Retried.md')
        .map((operation) => ({ ...operation })));
      const response = await originalApply(vaultId, operations);
      if (loseFirstResponse && operations.some(({ type }) => type === 'create')) {
        loseFirstResponse = false;
        throw new NetworkError('injected lost create response');
      }
      return response;
    };

    try {
      await fixture.a.vault.writeText('Retried.md', 'created once');
      fixture.a.vault.emit({ type: 'create', path: 'Retried.md', kind: 'file' });
      await waitFor(async () => {
        const tree = await fixture.a.auth.api.getTree(fixture.a.binding.vaultId);
        return createCalls.length >= 2
          && tree.nodes.filter(({ name }) => name === 'Retried.md').length === 1
          && (await fixture.a.store.queued()).length === 0;
      }, 'retried create did not settle exactly once');
    } finally {
      fixture.a.auth.api.applyOps = originalApply;
    }

    const tree = await fixture.a.auth.api.getTree(fixture.a.binding.vaultId);
    expect(createCalls.length).toBeGreaterThanOrEqual(2);
    expect(createCalls.map(({ op_id }) => op_id)).toEqual(
      createCalls.map(() => createCalls[0]!.op_id),
    );
    expect(tree.nodes.filter(({ name }) => name === 'Retried.md')).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('lost local state does not duplicate', async () => {
    const fixture = await createFixture({ initialText: 'before state loss' });
    fixture.b.engine.detach(fixture.noteId);
    await editDisk(fixture.a, fixture.noteId, fixture.path, 'text survives a wiped database');
    await waitFor(
      async () => await fixture.b.vault.readText(fixture.path) === 'text survives a wiped database',
      'device B did not write the latest server text to disk',
    );

    await fixture.b.engine.stop();
    retireRuntime(fixture.b);
    fixture.b.store.close();
    const restarted = await bindRuntime(
      deviceB,
      fixture.b.vault,
      fixture.b.binding,
      new IDBFactory(),
    );
    const restartedDoc = await restarted.engine.attach(fixture.noteId, 'live');

    await waitFor(
      () => docText(restartedDoc) === 'text survives a wiped database',
      'fresh local state did not adopt the server document',
    );
    const tree = await deviceB.api.getTree(fixture.b.binding.vaultId);
    expect(tree.nodes.filter(({ kind }) => kind === 'note')).toHaveLength(1);
    expect(await fixture.b.vault.readText(fixture.path)).toBe('text survives a wiped database');
  }, TEST_TIMEOUT);

  it('rename, move and delete propagate; delete lands in the trash and restores', async () => {
    const fixture = await createFixture({ initialText: 'keep me' });
    await fixture.a.vault.createFolder('Moved');
    fixture.a.vault.emit({ type: 'create', path: 'Moved', kind: 'folder' });
    await waitFor(async () => await fixture.b.vault.stat('Moved') !== null, 'folder did not propagate');

    const movedPath = 'Moved/Renamed.md';
    await fixture.a.vault.rename(fixture.path, movedPath);
    fixture.a.vault.emit({
      type: 'rename',
      oldPath: fixture.path,
      path: movedPath,
      kind: 'file',
    });
    await waitFor(async () => await fixture.b.vault.stat(movedPath) !== null
      && await fixture.b.vault.stat(fixture.path) === null,
      'rename and move did not propagate exactly once');
    expect(await fixture.a.vault.stat(fixture.path)).toBeNull();
    expect(await fixture.b.vault.stat(fixture.path)).toBeNull();
    for (const runtime of [fixture.a, fixture.b]) {
      expect((await runtime.vault.list()).filter(({ kind }) => kind === 'file').map(({ path }) => path))
        .toEqual([movedPath]);
    }
    const movedTree = await deviceA.api.getTree(fixture.a.binding.vaultId);
    expect(movedTree.nodes.filter(({ kind }) => kind === 'note')).toEqual([
      expect.objectContaining({ id: fixture.noteId, name: 'Renamed.md' }),
    ]);
    expect(movedTree.nodes.filter(({ id }) => id === fixture.noteId)).toHaveLength(1);

    await fixture.a.vault.trash(movedPath);
    fixture.a.vault.emit({ type: 'delete', path: movedPath, kind: 'file' });
    await waitFor(async () => await fixture.b.vault.stat(movedPath) === null, 'delete did not propagate');
    fixture.a.engine.detach(fixture.noteId);
    fixture.b.engine.detach(fixture.noteId);
    await waitFor(
      () => fixture.a.engine.ydoc(fixture.noteId) === null && fixture.b.engine.ydoc(fixture.noteId) === null,
      'deleted documents did not detach',
    );
    const trash = await deviceA.api.listTrash(fixture.a.binding.vaultId);
    expect(trash.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ node_id: fixture.noteId, name: 'Renamed.md' }),
    ]));

    const restored = await deviceA.api.applyOps(fixture.a.binding.vaultId, [{
      op_id: newId(),
      type: 'restore',
      node_id: fixture.noteId,
    }]);
    expect(restored.results[0]?.status).toBe('ok');
    await waitFor(
      async () => await fixture.a.vault.stat(movedPath) !== null
        && await fixture.b.vault.stat(movedPath) !== null
        && await fixture.a.vault.readText(movedPath) === 'keep me'
        && await fixture.b.vault.readText(movedPath) === 'keep me',
      'restored note content did not propagate exactly to both live engines',
    );
    await waitFor(
      async () => fixture.a.engine.ydoc(fixture.noteId) === null
        && fixture.b.engine.ydoc(fixture.noteId) === null
        && (await fixture.a.store.pendingHooks()).length === 0
        && (await fixture.b.store.pendingHooks()).length === 0,
      'restored-note hooks did not settle',
    );
    await settleWithin(
      editDisk(fixture.a, fixture.noteId, movedPath, 'keep me after restore'),
      'post-restore edit did not settle',
    );
    await waitFor(
      async () => await fixture.b.vault.readText(movedPath) === 'keep me after restore',
      'an edit after restore did not sync',
    );
    expect(await fixture.a.vault.readText(movedPath)).toBe('keep me after restore');
    expect(await fixture.b.vault.readText(movedPath)).toBe('keep me after restore');
  }, TEST_TIMEOUT);

  it('restoring a version reaches the other device live', async () => {
    const fixture = await createFixture({ initialText: 'version one' });
    await waitFor(async () => (await deviceA.api.listVersions(fixture.noteId)).versions.length > 0,
      'initial version was not stored');
    const versions = await deviceA.api.listVersions(fixture.noteId);
    const original = await findVersion(deviceA.api, fixture.noteId, versions.versions.map(({ id }) => id), 'version one');

    await editDisk(fixture.a, fixture.noteId, fixture.path, 'version two');
    await waitFor(() => docText(requireDoc(fixture.b, fixture.noteId)) === 'version two',
      'live edit did not reach device B');
    await deviceA.api.restoreVersion(fixture.noteId, original);

    await waitFor(() => docText(requireDoc(fixture.b, fixture.noteId)) === 'version one',
      'restored version did not reach device B live');
  }, TEST_TIMEOUT);

  it('signing device B out mid-edit closes its socket and its late edit is not stored', async () => {
    const signingOutB = await signIn('E2E Sync Signing-Out Device');
    disposableSessions.push(signingOutB.sessions);
    const fixture = await createFixture({ authB: signingOutB, initialText: 'accepted' });
    const aDoc = requireDoc(fixture.a, fixture.noteId);
    const bDoc = requireDoc(fixture.b, fixture.noteId);
    bDoc.getText(TEXT_KEY).insert(bDoc.getText(TEXT_KEY).length, ' before sign-out');
    await waitFor(() => docText(aDoc) === 'accepted before sign-out', 'pre-sign-out edit was not stored');
    await waitFor(
      async () => await persistedText(fixture.noteId) === 'accepted before sign-out',
      'pre-sign-out edit did not reach Python persistence',
    );

    await signingOutB.sessions.signOut();
    await waitFor(
      () => fixture.b.docSockets.length > 0
        && fixture.b.docSockets.every(({ socket }) => !socket.shouldConnect && socket.webSocket === null)
        && fixture.b.rawDocSockets.every(({ socket }) => socket.readyState === WebSocket.CLOSED),
      'device B document socket did not close after sign-out',
    );
    bDoc.getText(TEXT_KEY).insert(bDoc.getText(TEXT_KEY).length, ' LATE');
    await delay(2_500);

    expect(docText(aDoc)).toBe('accepted before sign-out');
    expect(await persistedText(fixture.noteId)).toBe('accepted before sign-out');
  }, TEST_TIMEOUT);

  it('p95 propagation for 50 single-character edits is under 1 s on loopback', async () => {
    const fixture = await createFixture({ initialText: '' });
    const source = requireDoc(fixture.a, fixture.noteId);
    const target = requireDoc(fixture.b, fixture.noteId);
    const samples: number[] = [];

    for (let index = 0; index < 50; index++) {
      const expected = `${docText(source)}x`;
      const started = performance.now();
      source.getText(TEXT_KEY).insert(source.getText(TEXT_KEY).length, 'x');
      await waitFor(() => docText(target) === expected, `edit ${index + 1} did not propagate`, 2_000);
      samples.push(performance.now() - started);
    }
    samples.sort((left, right) => left - right);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    console.info(`SYNC_E2E_P95_MS=${p95.toFixed(1)}`);
    expect(p95).toBeLessThan(1_000);
  }, TEST_TIMEOUT);
});

async function signIn(deviceName: string): Promise<SignedInDevice> {
  if (URL_ === undefined) throw new Error('KAPI_E2E_URL is required');
  const installId = (installSequence++).toString(16).padStart(16, '0');
  const secrets = new MemorySecrets();
  const sessions = new SessionManager(fetchTransport, secrets, installId, nodeClock);
  const flow = new SignInFlow(sessions, secrets, installId, nodeClock);
  const startUrl = await flow.begin(URL_, deviceName, 'linux');
  if (startUrl === null) throw new Error('SignInFlow did not return a browser URL');
  const browser = new BrowserSession();
  const start = await browser.get(startUrl);
  const before = mailFiles();
  const requested = await browser.postForm('/auth/email', {
    csrf: csrfFrom(await start.text()),
    email: OWNER_EMAIL,
  });
  const form = await browser.get(locationOf(requested));
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(before),
  });
  const done = await browser.get(locationOf(verified));
  const code = extract(await done.text(), /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'fallback code');
  await flow.completeFromTypedCode(code);
  flow.dispose();
  const api = new SyncApi(fetchTransport, sessions, URL_, 5_000);
  return { sessions, api, capabilities: await api.capabilities() };
}

async function createFixture(options: {
  authB?: SignedInDevice;
  path?: string;
  initialText?: string;
} = {}): Promise<Fixture> {
  const path = options.path ?? 'Shared.md';
  const initialText = options.initialText ?? 'middle';
  const vaultId = newId();
  const created = await deviceA.api.createVault(vaultId, `E2E ${vaultId.slice(0, 8)}`);
  const binding: Binding = {
    serviceUrl: URL_!,
    vaultId,
    vaultName: created.vault.name,
    userId: deviceA.capabilities.auth.user.id,
    boundAt: Date.now(),
  };
  const a = await bindRuntime(deviceA, new MemoryVault({ [path]: initialText }), binding, new IDBFactory());
  const tree = await deviceA.api.getTree(vaultId);
  const note = tree.nodes.find((node) => node.kind === 'note' && node.name === path);
  if (note === undefined) throw new Error('Device A did not create the shared note');
  const b = await bindRuntime(options.authB ?? deviceB, new MemoryVault(), binding, new IDBFactory());
  const [aDoc, bDoc] = await Promise.all([
    a.engine.attach(note.id, 'live'),
    b.engine.attach(note.id, 'live'),
  ]);
  await waitFor(() => docText(aDoc) === initialText && docText(bDoc) === initialText,
    'initial note did not reach both devices');
  return { a, b, noteId: note.id, path, initialText };
}

async function bindRuntime(
  auth: SignedInDevice,
  vault: MemoryVault,
  binding: Binding,
  idb: IDBFactory,
): Promise<Runtime> {
  const installId = `sync-e2e-${installSequence++}`;
  const storeName = `akashic-records-sync:${installId}`;
  const store = await openLocalStore(storeName, idb);
  const registry = await openRegistry(installId, idb);
  const feedSockets: Runtime['feedSockets'] = [];
  const rawDocSockets: Runtime['rawDocSockets'] = [];
  const docSockets: Runtime['docSockets'] = [];
  class InstrumentedDocWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      rawDocSockets.push({ path: `document:${new URL(url).pathname}`, socket: this });
    }
  }
  const createEngine = () => new SyncEngine({
    api: auth.api,
    registry,
    openStore: async () => store,
    legacyStoreName: storeName,
    adapter: vault,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: () => ({ render: async () => null }),
    openFeedSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
      feedSockets.push({ path: `feed:${new URL(url).pathname}`, socket });
      return socket as unknown as WebSocketLike;
    },
    createDocSocket: (url) => {
      const socket = new HocuspocusProviderWebsocket({
        url,
        WebSocketPolyfill: InstrumentedDocWebSocket,
        delay: 10,
        minDelay: 10,
        maxDelay: 100,
        jitter: false,
      });
      docSockets.push({ path: `document:${new URL(url).pathname}`, socket });
      return socket;
    },
  });
  const engine = createEngine();
  const restart = async () => {
    await runtime.engine.stop();
    runtime.engine = createEngine();
    await runtime.engine.startAll();
  };
  const runtime = { auth, vault, store, engine, registry, binding, restart, feedSockets, rawDocSockets, docSockets };
  runtimes.push(runtime);
  const plan = planBinding(
    await inventoryLocalNotes(vault),
    await auth.api.getTree(binding.vaultId),
    vault.configDir,
  );
  const result = await engine.bind(binding, plan, () => undefined);
  if (!result.committed) throw new Error('E2E legacy binding was not committed');
  await engine.stop();
  await registry.deleteRoot(binding.vaultId);
  await migrateLegacyBinding(registry, store, installId, async () => undefined);
  runtime.engine = createEngine();
  await runtime.engine.startAll();
  await waitFor(async () => await store.filesReconciledAt() !== null,
    'migrated sync root did not finish first reconciliation');
  return runtime;
}

async function editDisk(runtime: Runtime, nodeId: string, path: string, text: string): Promise<void> {
  await runtime.vault.writeText(path, text);
  await runtime.engine.ingestDisk(nodeId, text);
}

function requireDoc(runtime: Runtime, nodeId: string): Y.Doc {
  const doc = runtime.engine.ydoc(nodeId);
  if (doc === null) throw new Error(`Note ${nodeId} is not attached`);
  return doc;
}

function docText(doc: Y.Doc): string {
  return doc.getText(TEXT_KEY).toString();
}

function openSocketPaths(runtime: Runtime): string[] {
  return [
    ...runtime.feedSockets
      .filter(({ socket }) => socket.readyState !== WebSocket.CLOSED)
      .map(({ path }) => path),
    ...runtime.rawDocSockets
      .filter(({ socket }) => socket.readyState !== WebSocket.CLOSED)
      .map(({ path }) => path),
  ];
}

async function persistedText(nodeId: string): Promise<string> {
  if (INTERNAL_SOCKET === undefined || INTERNAL_SECRET_FILE === undefined) {
    throw new Error('Python persistence socket credentials are required');
  }
  const authorization = `Bearer ${readFileSync(INTERNAL_SECRET_FILE).toString('hex')}`;
  const state = await new Promise<Buffer>((resolve, reject) => {
    const request = httpRequest({
      socketPath: INTERNAL_SOCKET,
      method: 'POST',
      path: `/internal/documents/${encodeURIComponent(nodeId)}/load`,
      headers: { Authorization: authorization, Connection: 'close' },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`Python document load returned ${response.statusCode ?? 'no status'}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });
    request.on('error', reject);
    request.end();
  });
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, state);
    return docText(document);
  } finally {
    document.destroy();
  }
}

async function findVersion(api: SyncApi, nodeId: string, versionIds: string[], text: string): Promise<string> {
  for (const versionId of versionIds) {
    if ((await api.getVersion(nodeId, versionId)).text === text) return versionId;
  }
  throw new Error(`No stored version contained ${JSON.stringify(text)}`);
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(20);
  }
}

async function settleWithin<T>(
  promise: Promise<T>,
  message: string,
  timeout = 10_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeout);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retireRuntime(runtime: Runtime): void {
  const index = runtimes.indexOf(runtime);
  if (index >= 0) runtimes.splice(index, 1);
}

function mailFiles(): Set<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  return new Set(readdirSync(MAIL));
}

async function emailCode(before: Set<string>): Promise<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  let code: string | undefined;
  await waitFor(() => {
    for (const name of readdirSync(MAIL)) {
      if (before.has(name)) continue;
      const message = readFileSync(`${MAIL}/${name}`, 'utf8');
      if (!message.startsWith(`To: ${OWNER_EMAIL}\n`)) continue;
      code = /sign-in code is ([0-9]{6})/.exec(message)?.[1];
      if (code !== undefined) return true;
    }
    return false;
  }, 'No owner sign-in email arrived', 2_000);
  return code!;
}

function extract(input: string, pattern: RegExp, description: string): string {
  const value = pattern.exec(input)?.[1];
  if (value === undefined) throw new Error(`Could not find ${description}`);
  return value;
}

function csrfFrom(html: string): string {
  return extract(html, /<input type="hidden" name="csrf" value="([^"]+)">/, 'CSRF token');
}

function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (location === null) throw new Error('Expected a redirect Location header');
  return location;
}
