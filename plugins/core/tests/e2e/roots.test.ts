// Two headless 0.6 devices exercising Akashic folders through the real API and relay.
// Run only through scripts/e2e.sh; the ordinary unit suite has no KAPI_E2E_URL.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import type * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { SignInFlow } from '../../src/account/signin';
import { SessionManager } from '../../src/account/session';
import {
  CLIENT_REVISION_HEADER,
  type CapabilitiesV2,
} from '../../src/client/contract';
import type { HttpTransport } from '../../src/client/transport';
import { AccountSync } from '../../src/sync/accountSync';
import { SyncApi } from '../../src/sync/api';
import type { NodeView, TreeOp } from '../../src/sync/contract';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { migrateLegacyBinding, openRegistry, type Registry } from '../../src/sync/registry';
import { RootActionCoordinator } from '../../src/sync/rootActionCoordinator';
import { RootActions } from '../../src/sync/rootActions';
import {
  openLocalStore,
  type Binding,
  type FileState,
  type LocalNode,
  type LocalStore,
} from '../../src/sync/store';
import { deferred } from '../helpers';
import { MemoryVault } from '../memoryVault';
import {
  BrowserSession,
  MemorySecrets,
  csrfFrom,
  emailCode,
  extract,
  fetchTransport,
  locationOf,
  mailFiles,
  nodeClock,
} from './support';

const URL_ = process.env.KAPI_E2E_URL;
const OWNER_EMAIL = 'e2e-owner@example.com';
const TEST_TIMEOUT = 60_000;
const TRANSFER_TIMEOUT = 120_000;
const ROOT_NAME = 'ARLiveRoot-12a4';
const ROOT_PATH = `ARLiveParent-23b5/${ROOT_NAME}`;
const NOTE_NAME = 'ARLiveNote-34c6.md';
const NOTE_TEXT = 'AR_LIVE_NOTE_TEXT_45d7';
const SIBLING_NAME = 'ARLocalSibling-56e8.md';
const PRIVATE_FOLDER = 'ARLocalOnly-67f9';
const PRIVATE_NOTE = `${PRIVATE_FOLDER}/ARPrivateNote-780a.md`;
const MOVED_PARENT = 'ARMovedParent-891b';
const LARGE_FILE = 'ARLargeTransfer-9a2c.bin';
const MIGRATED_FILE = 'ARMigratedFile-ab3d.bin';
const REMOTE_NOTE = 'ARAfterMigration-bc4e.md';
const OLD_FOLDER_NAME = 'AROldFolder-cd5f';
const OLD_FILE_NAME = 'AROldFile-de60.md';

interface SignedInDevice {
  sessions: SessionManager;
  api: SyncApi;
  capabilities: CapabilitiesV2;
}

interface FeedSocketRecord {
  path: string;
  protocols: string[];
  socket: WebSocket;
  sent: string[];
}

interface ServerSyncObservations {
  uploadRequests: number;
  pieceRequests: number;
  commitRequests: number;
  downloadRangeRequests: number;
  uploads: number;
  pieces: number;
  fileVersions: number;
  nodes: number;
}

interface Runtime {
  auth: SignedInDevice;
  vault: MemoryVault;
  idb: IDBFactory;
  registry: Registry;
  engine: SyncEngine;
  actions: RootActions | null;
  account: AccountSync | null;
  stores: Map<string, LocalStore>;
  feedSockets: FeedSocketRecord[];
}

interface Fixture {
  a: Runtime;
  b: Runtime;
}

const runtimes: Runtime[] = [];
const createdRootIds = new Set<string>();
let deviceA: SignedInDevice;
let deviceB: SignedInDevice;
let installSequence = 1;

beforeAll(async () => {
  if (URL_ === undefined) return;
  Object.assign(globalThis, { window: globalThis });
  deviceA = await signIn('E2E Roots Device A');
  deviceB = await signIn('E2E Roots Device B');
}, TEST_TIMEOUT);

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await stopRuntime(runtime);
  if (createdRootIds.size > 0) {
    const visible = new Set((await deviceA.api.listRoots()).map(({ id }) => id));
    for (const rootId of createdRootIds) {
      if (visible.has(rootId)) await deviceA.api.trashRoot(rootId);
    }
    createdRootIds.clear();
  }
  vi.restoreAllMocks();
}, TEST_TIMEOUT);

afterAll(() => {
  deviceA?.sessions.dispose();
  deviceB?.sessions.dispose();
});

describe.skipIf(!URL_)('live Akashic folders on two devices', () => {
  it('make Akashic on A appears on B at the same path', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_PATH, NOTE_NAME, NOTE_TEXT);

    await waitForRootFile(fixture.b, root.rootId, `${ROOT_PATH}/${NOTE_NAME}`, NOTE_TEXT);
    await waitFor(
      () => fixture.b.engine.rootRecord(root.rootId)?.path === ROOT_PATH,
      'root placement did not reach the nested path',
    );

    expect(fixture.b.engine.rootRecord(root.rootId)?.path).toBe(ROOT_PATH);
    expect(await fixture.b.vault.readText(`${ROOT_PATH}/${NOTE_NAME}`)).toBe(NOTE_TEXT);
  }, TEST_TIMEOUT);

  it('a local sibling never reaches B', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, NOTE_TEXT);
    await waitForRootFile(fixture.b, root.rootId, `${ROOT_NAME}/${NOTE_NAME}`, NOTE_TEXT);

    await fixture.a.vault.writeText(SIBLING_NAME, 'AR_LOCAL_SIBLING_TEXT_ef71');
    fixture.a.vault.emit({ type: 'create', path: SIBLING_NAME, kind: 'file' });
    await engineChanges(fixture.a);

    const tree = await deviceA.api.getTree(root.rootId);
    expect(tree.nodes.some(({ name }) => name === SIBLING_NAME)).toBe(false);
    expect(await fixture.b.vault.stat(SIBLING_NAME)).toBeNull();
  }, TEST_TIMEOUT);

  it("make local on A removes it from B and keeps A's copy", async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(
      fixture,
      ROOT_NAME,
      `${PRIVATE_FOLDER}/ARPrivateNote-780a.md`,
      'AR_PRIVATE_NOTE_TEXT_f082',
    );
    const path = `${ROOT_NAME}/${PRIVATE_NOTE}`;
    await waitForRootFile(fixture.b, root.rootId, path, 'AR_PRIVATE_NOTE_TEXT_f082');

    await fixture.a.actions!.makeLocal(root.rootId, PRIVATE_FOLDER);
    await waitFor(async () => await fixture.b.vault.stat(path) === null, 'make-local item remained on device B');

    expect(await fixture.a.vault.readText(path)).toBe('AR_PRIVATE_NOTE_TEXT_f082');
    await fixture.a.vault.writeText(path, 'AR_PRIVATE_NOTE_EDIT_0193');
    fixture.a.vault.emit({ type: 'modify', path, kind: 'file' });
    await engineChanges(fixture.a);
    const tree = await deviceA.api.getTree(root.rootId);
    expect(tree.nodes.some(({ name }) => name === 'ARPrivateNote-780a.md')).toBe(false);
    expect(await fixture.b.vault.stat(path)).toBeNull();
  }, TEST_TIMEOUT);

  it('make Akashic again on A brings the item back to B', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, PRIVATE_NOTE, 'AR_PRIVATE_NOTE_TEXT_f082');
    const path = `${ROOT_NAME}/${PRIVATE_NOTE}`;
    await waitForRootFile(fixture.b, root.rootId, path, 'AR_PRIVATE_NOTE_TEXT_f082');
    await fixture.a.actions!.makeLocal(root.rootId, PRIVATE_FOLDER);
    await waitFor(async () => await fixture.b.vault.stat(path) === null, 'make-local item remained on device B');
    await fixture.a.vault.writeText(path, 'AR_PRIVATE_NOTE_EDIT_0193');
    fixture.a.vault.emit({ type: 'modify', path, kind: 'file' });
    await engineChanges(fixture.a);

    await fixture.a.actions!.includeLocalItem(root.rootId, PRIVATE_FOLDER);

    await waitForRootFile(fixture.b, root.rootId, path, 'AR_PRIVATE_NOTE_EDIT_0193');
    expect(await fixture.a.vault.readText(path)).toBe('AR_PRIVATE_NOTE_EDIT_0193');
    expect(await fixture.a.registry.localItems(root.rootId)).toEqual([]);
    expect(await fixture.a.registry.pendingLocalItems()).toEqual([]);
  }, TEST_TIMEOUT);

  it('make Akashic again keeps both when the name was taken', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, PRIVATE_NOTE, 'AR_PRIVATE_NOTE_TEXT_f082');
    const path = `${ROOT_NAME}/${PRIVATE_NOTE}`;
    await waitForRootFile(fixture.b, root.rootId, path, 'AR_PRIVATE_NOTE_TEXT_f082');
    await fixture.a.actions!.makeLocal(root.rootId, PRIVATE_FOLDER);
    await waitFor(async () => await fixture.b.vault.stat(path) === null, 'make-local item remained on device B');
    await fixture.a.vault.writeText(path, 'AR_PRIVATE_NOTE_EDIT_0193');
    fixture.a.vault.emit({ type: 'modify', path, kind: 'file' });
    await engineChanges(fixture.a);
    await fixture.b.vault.createFolder(`${ROOT_NAME}/${PRIVATE_FOLDER}`);
    fixture.b.vault.emit({ type: 'create', path: `${ROOT_NAME}/${PRIVATE_FOLDER}`, kind: 'folder' });
    await fixture.b.vault.writeText(path, 'AR_PRIVATE_NOTE_TEXT_f082');
    fixture.b.vault.emit({ type: 'create', path, kind: 'file' });
    await waitFor(async () => (await deviceB.api.getTree(root.rootId)).nodes
      .some(({ name }) => name === 'ARPrivateNote-780a.md'), 'replacement note was not created');

    await fixture.a.actions!.includeLocalItem(root.rootId, PRIVATE_FOLDER);

    for (const runtime of [fixture.a, fixture.b]) {
      const texts = async () => Promise.all((await runtime.vault.list())
        .filter((entry) => entry.kind === 'file' && entry.path.startsWith(`${ROOT_NAME}/`))
        .map((entry) => runtime.vault.readText(entry.path)));
      await waitFor(async () => {
        const contents = await texts();
        return contents.includes('AR_PRIVATE_NOTE_EDIT_0193') && contents.includes('AR_PRIVATE_NOTE_TEXT_f082');
      }, 'include did not preserve both notes');
      expect((await texts()).sort()).toEqual(['AR_PRIVATE_NOTE_EDIT_0193', 'AR_PRIVATE_NOTE_TEXT_f082']);
    }
  }, TEST_TIMEOUT);

  it('stop syncing on A leaves B syncing', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, NOTE_TEXT);
    await waitForRootFile(fixture.b, root.rootId, `${ROOT_NAME}/${NOTE_NAME}`, NOTE_TEXT);

    await fixture.a.actions!.stopSyncing(root.rootId);
    expect(fixture.a.engine.rootRecord(root.rootId)).toBeNull();
    expect(await fixture.a.vault.readText(`${ROOT_NAME}/${NOTE_NAME}`)).toBe(NOTE_TEXT);

    const newPath = `${ROOT_NAME}/ARStillSyncing-12a5.md`;
    await fixture.b.vault.writeText(newPath, 'AR_STILL_SYNCING_TEXT_23b6');
    fixture.b.vault.emit({ type: 'create', path: newPath, kind: 'file' });
    await waitFor(async () => (await deviceB.api.getTree(root.rootId)).nodes
      .some(({ name }) => name === 'ARStillSyncing-12a5.md'), 'device B stopped syncing with device A');

    expect(fixture.b.engine.rootRecord(root.rootId)).not.toBeNull();
    expect(await fixture.a.vault.stat(newPath)).toBeNull();
  }, TEST_TIMEOUT);

  it('root top moved on A moves on B', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, NOTE_TEXT);
    await waitForRootFile(fixture.b, root.rootId, `${ROOT_NAME}/${NOTE_NAME}`, NOTE_TEXT);
    const moved = `${MOVED_PARENT}/${ROOT_NAME}`;

    await fixture.a.vault.renameFolderFromVault(ROOT_NAME, moved);
    await waitFor(async () => fixture.b.engine.rootRecord(root.rootId)?.path === moved
      && await fixture.b.vault.stat(`${moved}/${NOTE_NAME}`) !== null,
    'placement move did not reach device B');

    expect(await fixture.b.vault.stat(`${ROOT_NAME}/${NOTE_NAME}`)).toBeNull();
    expect(await fixture.b.vault.readText(`${moved}/${NOTE_NAME}`)).toBe(NOTE_TEXT);
  }, TEST_TIMEOUT);

  it('owner trashes a root, B removes it, and restore brings it back', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, NOTE_TEXT);
    const path = `${ROOT_NAME}/${NOTE_NAME}`;
    await waitForRootFile(fixture.b, root.rootId, path, NOTE_TEXT);

    await deviceA.api.trashRoot(root.rootId);
    await waitFor(() => fixture.b.engine.rootRecord(root.rootId) === null,
      'trashed root remained held on device B');
    await waitFor(async () => await fixture.b.vault.stat(path) === null,
      'trashed root files remained on device B');

    await deviceA.api.restoreRoot(root.rootId);
    await waitFor(() => fixture.b.engine.rootRecord(root.rootId) !== null,
      'restored root was not re-added on device B');
    const restoredPath = fixture.b.engine.rootRecord(root.rootId)!.path;
    await waitForRootFile(fixture.b, root.rootId, `${restoredPath}/${NOTE_NAME}`, NOTE_TEXT);
    expect(await fixture.b.vault.readText(`${restoredPath}/${NOTE_NAME}`)).toBe(NOTE_TEXT);
  }, TEST_TIMEOUT);

  it('one feed socket per device with three roots', async () => {
    const fixture = await createFixture();
    const roots: Array<{ rootId: string; path: string }> = [];
    for (const suffix of ['One-34c7', 'Two-45d8', 'Three-56e9']) {
      const path = `ARSocketRoot-${suffix}`;
      const root = await makeAkashic(fixture, path, NOTE_NAME, NOTE_TEXT);
      await waitForRootFile(fixture.b, root.rootId, `${path}/${NOTE_NAME}`, NOTE_TEXT);
      roots.push({ rootId: root.rootId, path });
    }

    await waitFor(() => openFeedSockets(fixture.a).length === 1 && openFeedSockets(fixture.b).length === 1,
      'devices did not settle on one multiplexed feed socket each');
    for (const runtime of [fixture.a, fixture.b]) {
      expect(openFeedSockets(runtime)).toHaveLength(1);
      expect(openFeedSockets(runtime)[0]).toMatchObject({ path: '/v2/feed/ws' });
      expect(openFeedSockets(runtime)[0]!.protocols).toContain('akashic.client-revision.6');
      await waitFor(() => subscribeFrames(runtime).length === 3,
        'device did not send three root subscriptions');
      expect(subscribeFrames(runtime)).toEqual(roots.map(({ rootId }) => rootId));
    }

    for (const { rootId, path } of roots) {
      const fromA = `${path}/${REMOTE_NOTE}`;
      await fixture.a.vault.writeText(fromA, 'AR_AFTER_MIGRATION_TEXT_ef61');
      fixture.a.vault.emit({ type: 'create', path: fromA, kind: 'file' });
      await waitForRootFile(fixture.b, rootId, fromA, 'AR_AFTER_MIGRATION_TEXT_ef61');

      const fromB = `${path}/ARStillSyncing-12a5.md`;
      await fixture.b.vault.writeText(fromB, 'AR_STILL_SYNCING_TEXT_23b6');
      fixture.b.vault.emit({ type: 'create', path: fromB, kind: 'file' });
      await waitForRootFile(fixture.a, rootId, fromB, 'AR_STILL_SYNCING_TEXT_23b6');
    }
  }, TEST_TIMEOUT);

  it('note edits converge while a 50 MB file transfers', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, 'AR_LIVE_MIDDLE_34c8');
    const notePath = `${ROOT_NAME}/${NOTE_NAME}`;
    await waitForRootFile(fixture.b, root.rootId, notePath, 'AR_LIVE_MIDDLE_34c8');
    const noteId = await nodeIdAt(root.rootId, NOTE_NAME);
    const [left, right] = await Promise.all([
      attachLive(fixture.a, root.rootId, noteId),
      attachLive(fixture.b, root.rootId, noteId),
    ]);
    await waitFor(() => docText(left) === 'AR_LIVE_MIDDLE_34c8' && docText(right) === 'AR_LIVE_MIDDLE_34c8',
      'live note baseline did not converge');

    const firstPiece = deferred<void>();
    const releasePiece = deferred<void>();
    const originalPutPiece = deviceA.api.putPiece.bind(deviceA.api);
    let blocked = false;
    const putPiece = vi.spyOn(deviceA.api, 'putPiece').mockImplementation(async (...args) => {
      if (!blocked) {
        blocked = true;
        firstPiece.resolve();
        await releasePiece.promise;
      }
      return originalPutPiece(...args);
    });
    const bytes = patternedBytes(50 * 1024 * 1024, 37);
    try {
      await fixture.a.vault.writeBinary(`${ROOT_NAME}/${LARGE_FILE}`, bytes);
      await firstPiece.promise;
      expect(fixture.a.engine.transfers()).not.toEqual([]);

      left.getText(TEXT_KEY).insert(0, 'AR_LEFT_45d9 ');
      right.getText(TEXT_KEY).insert(right.getText(TEXT_KEY).length, ' AR_RIGHT_56ea');
      await waitFor(() => docText(left) === 'AR_LEFT_45d9 AR_LIVE_MIDDLE_34c8 AR_RIGHT_56ea'
        && docText(right) === 'AR_LEFT_45d9 AR_LIVE_MIDDLE_34c8 AR_RIGHT_56ea',
        'notes did not converge while the file piece was blocked');
      expect(blocked).toBe(true);
      expect((await fixture.b.vault.stat(`${ROOT_NAME}/${LARGE_FILE}`))?.size ?? 0)
        .toBeLessThan(bytes.byteLength);
    } finally {
      releasePiece.resolve();
      putPiece.mockRestore();
    }
    await waitForBinary(fixture.b.vault, `${ROOT_NAME}/${LARGE_FILE}`, bytes, TRANSFER_TIMEOUT);
  }, TRANSFER_TIMEOUT);

  it('0.5-style binding migrates and keeps syncing with zero re-uploads', async () => {
    const fixture = await createFixture();
    const root = await makeAkashic(fixture, ROOT_NAME, NOTE_NAME, NOTE_TEXT);
    const filePath = `${ROOT_NAME}/${MIGRATED_FILE}`;
    const fileBytes = patternedBytes(1024 * 1024, 53);
    await fixture.a.vault.writeBinary(filePath, fileBytes);
    await waitForBinary(fixture.b.vault, filePath, fileBytes, TEST_TIMEOUT);
    const sourceRuntime = fixture.b.engine.runtime(root.rootId)!;
    const sourceStore = runtimeStore(fixture.b, root.rootId);
    await waitFor(async () => (await sourceStore.fileStates())
      .some(({ status }) => status === 'synced'), 'source file state did not settle');
    const [nodes, fileStates, cursor] = await Promise.all([
      sourceStore.nodes(),
      sourceStore.fileStates(),
      sourceStore.cursor(),
    ]);
    expect(sourceRuntime.getStatus().files.transfer).toBeNull();
    await stopRuntime(fixture.b);
    removeRuntime(fixture.b);

    const migratedVault = new MemoryVault({ [NOTE_NAME]: NOTE_TEXT });
    await migratedVault.writeBinary(MIGRATED_FILE, fileBytes);
    const migrated = await createMigratedRuntime(
      deviceB,
      migratedVault,
      bindingFor(root.rootId, ROOT_NAME),
      nodes,
      fileStates,
      cursor,
    );
    const startUpload = vi.spyOn(deviceB.api, 'startUpload');
    const downloadRange = vi.spyOn(deviceB.api, 'downloadRange');
    const applyOps = vi.spyOn(deviceB.api, 'applyOps');
    const serverBefore = await serverSyncObservations();
    await migrated.engine.startAll();
    await waitFor(() => migrated.engine.runtime(root.rootId)?.getStatus().state === 'live',
      'migrated root did not become live');
    await migrated.engine.rootsSettled();
    const serverAfter = await serverSyncObservations();

    expect(serverAfter).toEqual(serverBefore);

    const sourceRemotePath = `${ROOT_NAME}/${REMOTE_NOTE}`;
    await fixture.a.vault.writeText(sourceRemotePath, 'AR_AFTER_MIGRATION_TEXT_ef61');
    fixture.a.vault.emit({ type: 'create', path: sourceRemotePath, kind: 'file' });
    await waitFor(async () => await migrated.vault.stat(REMOTE_NOTE) !== null
      && await migrated.vault.readText(REMOTE_NOTE) === 'AR_AFTER_MIGRATION_TEXT_ef61',
      'migrated binding did not keep syncing');

    expect(startUpload).not.toHaveBeenCalled();
    expect(downloadRange).not.toHaveBeenCalled();
    expect(applyOps.mock.calls.flatMap(([, operations]) => operations)
      .some(({ type }) => type === 'create' || type === 'delete')).toBe(false);
    expect(await migrated.vault.readText(REMOTE_NOTE)).toBe('AR_AFTER_MIGRATION_TEXT_ef61');
  }, TEST_TIMEOUT);

  it('old client gets update_required on a file root and still syncs an untouched folder root', async () => {
    const fileRootId = newId();
    const folderRootId = newId();
    await deviceA.api.createRoot(fileRootId, OLD_FILE_NAME, 'file');
    createdRootIds.add(fileRootId);
    const revision5 = revisionFiveApi(deviceA);
    await revision5.createVault(folderRootId, OLD_FOLDER_NAME);
    createdRootIds.add(folderRootId);

    await expect(revision5.getTree(fileRootId)).rejects.toMatchObject({ code: 'update_required' });
    const oldVisible = await revision5.listVaults();
    expect(oldVisible.vaults.some(({ id }) => id === fileRootId)).toBe(false);
    expect(oldVisible.vaults.some(({ id }) => id === folderRootId)).toBe(true);

    const legacyFeed = await openLegacyFeed(deviceA, folderRootId);
    const before = await legacySequenceAfter(legacyFeed, -1);

    const operation: TreeOp = {
      op_id: newId(),
      type: 'create',
      node_id: newId(),
      parent_id: null,
      name: 'AROldClientNote-f071.md',
      kind: 'note',
    };
    try {
      const applied = await deviceA.api.applyOps(folderRootId, [operation]);
      expect(applied.results).toMatchObject([{ op_id: operation.op_id, status: 'ok' }]);
      const hinted = await legacySequenceAfter(legacyFeed, before);
      expect(hinted).toBeGreaterThan(before);

      const feed = await revision5.getFeed(folderRootId, before);
      expect(feed.events.some(({ node_id }) => node_id === operation.node_id)).toBe(true);
      const tree = await revision5.getTree(folderRootId);
      expect(tree.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: operation.node_id, name: operation.name }),
      ]));
    } finally {
      legacyFeed.socket.close(1000, 'complete');
    }
  }, TEST_TIMEOUT);
});

async function createFixture(): Promise<Fixture> {
  const [a, b] = await Promise.all([
    createRuntime(deviceA, new MemoryVault()),
    createRuntime(deviceB, new MemoryVault()),
  ]);
  return { a, b };
}

async function createRuntime(auth: SignedInDevice, vault: MemoryVault): Promise<Runtime> {
  const installId = `roots-e2e-${installSequence++}`;
  const idb = new IDBFactory();
  const registry = await openRegistry(installId, idb);
  const stores = new Map<string, LocalStore>();
  const feedSockets: FeedSocketRecord[] = [];
  const engine = new SyncEngine({
    api: auth.api,
    registry,
    openStore: async (name) => openCachedStore(stores, name, idb),
    deleteStore: async (name) => deleteDatabase(idb, name),
    onStoreReleased: (name) => stores.delete(name),
    legacyStoreName: `akashic-records-sync:${installId}`,
    adapter: vault,
    serviceUrl: URL_!,
    userId: auth.capabilities.auth.user.id,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: () => ({ render: async () => null }),
    openFeedSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
      const record = { path: new URL(url).pathname, protocols: [...protocols], socket, sent: [] };
      feedSockets.push(record);
      return observedSocket(record);
    },
    createDocSocket: (url) => new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: WebSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 100,
      jitter: false,
    }),
  });
  const coordinator = new RootActionCoordinator();
  const actions = new RootActions({
    engine,
    registry,
    api: auth.api,
    coordinator,
    prompt: async ({ actions: choices }) => {
      for (const id of ['make-local', 'stop', 'move-back']) {
        if (choices.some((choice) => choice.id === id)) return id;
      }
      return null;
    },
  });
  engine.setRootActions(actions);
  const account = new AccountSync(engine, registry, auth.api, engine.accountFeedHub(), coordinator);
  const runtime = { auth, vault, idb, registry, engine, actions, account, stores, feedSockets };
  runtimes.push(runtime);
  await account.prime();
  await engine.startAll();
  actions.start();
  await account.start();
  return runtime;
}

async function createMigratedRuntime(
  auth: SignedInDevice,
  vault: MemoryVault,
  binding: Binding,
  nodes: LocalNode[],
  fileStates: FileState[],
  cursor: number,
): Promise<Runtime> {
  const installId = `roots-migrated-${installSequence++}`;
  const legacyName = `akashic-records-sync:${installId}`;
  const idb = new IDBFactory();
  const store = await openLocalStore(legacyName, idb);
  await store.setBinding(binding);
  const adjustedNodes = await adjustNodesForVault(nodes, vault);
  await store.mutate({ cursor, putNodes: adjustedNodes });
  for (const state of await adjustFileStatesForVault(fileStates, adjustedNodes, vault)) {
    await store.putFileState(state);
  }
  const registry = await openRegistry(installId, idb);
  await migrateLegacyBinding(registry, store, installId, async () => undefined);
  const stores = new Map([[legacyName, store]]);
  const feedSockets: FeedSocketRecord[] = [];
  const engine = new SyncEngine({
    api: auth.api,
    registry,
    openStore: async (name) => openCachedStore(stores, name, idb),
    legacyStoreName: legacyName,
    adapter: vault,
    serviceUrl: URL_!,
    userId: auth.capabilities.auth.user.id,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: () => ({ render: async () => null }),
    openFeedSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
      const record = { path: new URL(url).pathname, protocols: [...protocols], socket, sent: [] };
      feedSockets.push(record);
      return observedSocket(record);
    },
    createDocSocket: (url) => new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: WebSocket }),
  });
  const runtime: Runtime = {
    auth, vault, idb, registry, engine, actions: null, account: null, stores, feedSockets,
  };
  runtimes.push(runtime);
  return runtime;
}

async function makeAkashic(
  fixture: Fixture,
  rootPath: string,
  relativeNote: string,
  text: string,
) {
  await fixture.a.vault.createFolder(rootPath);
  await fixture.a.vault.writeText(`${rootPath}/${relativeNote}`, text);
  const root = await fixture.a.actions!.makeAkashic(rootPath, 'folder');
  if (root === null) throw new Error('Setup was cancelled');
  createdRootIds.add(root.rootId);
  return root;
}

async function waitForRootFile(runtime: Runtime, rootId: string, path: string, text: string): Promise<void> {
  await waitFor(async () => runtime.engine.rootRecord(rootId)?.path !== undefined
    && await runtime.vault.stat(path) !== null
    && await runtime.vault.readText(path) === text,
  `root file did not reach ${path}`);
}

/**
 * A root runtime refuses work while it (re)starts, for example after an access check or an
 * account-feed restart. The plugin's editor binding retries such an attach; the test does the same,
 * and logs the retry so a slow CI run shows which state the root was in.
 */
async function attachLive(runtime: Runtime, rootId: string, nodeId: string): Promise<Y.Doc> {
  const attached: { doc?: Y.Doc } = {};
  let retries = 0;
  await waitFor(async () => {
    try {
      attached.doc = await runtime.engine.attach(nodeId, 'live');
      return true;
    } catch (error: unknown) {
      if (!(error instanceof Error) || error.message !== 'Sync engine is not running') throw error;
      if (retries++ === 0) {
        console.warn(`attach retried: root ${rootId.slice(0, 6)} is ${runtime.engine.status().roots.get(rootId)?.state}`);
      }
      return false;
    }
  }, 'root runtime never accepted the live attach');
  if (attached.doc === undefined) throw new Error('live attach returned no document');
  return attached.doc;
}

async function nodeIdAt(rootId: string, relativePath: string): Promise<string> {
  const tree = await deviceA.api.getTree(rootId);
  const node = tree.nodes.find((candidate) => nodePath(tree.nodes, candidate) === relativePath);
  if (node === undefined) throw new Error(`No node at ${relativePath}`);
  return node.id;
}

function nodePath(nodes: NodeView[], node: NodeView): string {
  const parts = [node.name];
  let parentId = node.parent_id;
  while (parentId !== null) {
    const parent = nodes.find(({ id }) => id === parentId);
    if (parent === undefined) throw new Error(`Missing parent ${parentId}`);
    parts.unshift(parent.name);
    parentId = parent.parent_id;
  }
  return parts.join('/');
}

function runtimeStore(runtime: Runtime, rootId: string): LocalStore {
  const name = runtime.engine.rootRecord(rootId)?.storeName;
  const store = name === undefined ? undefined : runtime.stores.get(name);
  if (store === undefined) throw new Error(`No store for ${rootId}`);
  return store;
}

async function adjustNodesForVault(nodes: LocalNode[], vault: MemoryVault): Promise<LocalNode[]> {
  return Promise.all(nodes.map(async (node) => {
    const stat = await vault.stat(node.path);
    return stat === null ? node : { ...node, mtime: stat.mtime, size: stat.size };
  }));
}

async function adjustFileStatesForVault(
  states: FileState[],
  nodes: LocalNode[],
  vault: MemoryVault,
): Promise<FileState[]> {
  return Promise.all(states.map(async (state) => {
    const node = nodes.find(({ id }) => id === state.nodeId);
    const stat = node === undefined ? null : await vault.stat(node.path);
    return stat === null ? state : { ...state, mtime: stat.mtime };
  }));
}

function bindingFor(rootId: string, name: string): Binding {
  return {
    serviceUrl: URL_!,
    vaultId: rootId,
    vaultName: name,
    userId: deviceB.capabilities.auth.user.id,
    boundAt: 1,
    role: 'owner',
    ownerName: deviceB.capabilities.auth.user.display_name,
  };
}

function revisionFiveApi(auth: SignedInDevice): SyncApi {
  const transport: HttpTransport = (request) => fetchTransport({
    ...request,
    headers: { ...request.headers, [CLIENT_REVISION_HEADER]: '5' },
  });
  return new SyncApi(transport, auth.sessions, URL_!, 5_000);
}

async function openCachedStore(
  stores: Map<string, LocalStore>,
  name: string,
  idb: IDBFactory,
): Promise<LocalStore> {
  const existing = stores.get(name);
  if (existing !== undefined) return existing;
  const store = await openLocalStore(name, idb);
  stores.set(name, store);
  return store;
}

async function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`Could not delete ${name}`));
    request.onblocked = () => reject(new Error(`Delete blocked for ${name}`));
  });
}

async function stopRuntime(runtime: Runtime): Promise<void> {
  await runtime.account?.stop();
  runtime.actions?.stop();
  await runtime.engine.stop();
  for (const store of runtime.stores.values()) store.close();
  runtime.registry.close();
}

function removeRuntime(runtime: Runtime): void {
  const index = runtimes.indexOf(runtime);
  if (index >= 0) runtimes.splice(index, 1);
}

function openFeedSockets(runtime: Runtime): FeedSocketRecord[] {
  return runtime.feedSockets.filter(({ socket }) => socket.readyState === WebSocket.OPEN);
}

function subscribeFrames(runtime: Runtime): string[] {
  return openFeedSockets(runtime).flatMap(({ sent }) => sent.flatMap((frame) => {
    try {
      const value: unknown = JSON.parse(frame);
      if (typeof value === 'object' && value !== null && 'type' in value && 'root_id' in value
        && value.type === 'subscribe' && typeof value.root_id === 'string') return [value.root_id];
    } catch {
      return [];
    }
    return [];
  }));
}

function observedSocket(record: FeedSocketRecord): WebSocketLike {
  const observed: WebSocketLike = {
    get readyState() { return record.socket.readyState; },
    send: (data) => { record.sent.push(data); record.socket.send(data); },
    close: (code, reason) => record.socket.close(code, reason),
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  record.socket.addEventListener('open', (event) => observed.onopen?.(event));
  record.socket.addEventListener('message', (event) => observed.onmessage?.({ data: event.data }));
  record.socket.addEventListener('close', (event) => observed.onclose?.(event));
  record.socket.addEventListener('error', (event) => observed.onerror?.(event));
  return observed;
}

async function openLegacyFeed(
  auth: SignedInDevice,
  rootId: string,
): Promise<{ socket: WebSocket; sequences: number[] }> {
  const token = await auth.sessions.getAccessToken(URL_!);
  if (token === null) throw new Error('Legacy feed requires an access token');
  const endpoint = new URL(`/v2/vaults/${rootId}/feed/ws`, URL_!);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(endpoint, [
    'akashic.feed.v1',
    `akashic.bearer.${token}`,
    'akashic.client-revision.5',
  ]);
  const sequences: number[] = [];
  socket.addEventListener('message', ({ data }) => {
    try {
      const value: unknown = JSON.parse(String(data));
      if (typeof value === 'object' && value !== null && 'type' in value && 'seq' in value
        && value.type === 'seq' && typeof value.seq === 'number') sequences.push(value.seq);
    } catch {
      // Malformed frames are not sequence hints.
    }
  });
  await waitFor(() => socket.readyState === WebSocket.OPEN, 'legacy feed socket did not open');
  return { socket, sequences };
}

async function legacySequenceAfter(
  feed: { socket: WebSocket; sequences: number[] },
  after: number,
): Promise<number> {
  await waitFor(() => feed.sequences.some((seq) => seq > after),
    'legacy feed socket did not receive the sequence hint');
  return feed.sequences.find((seq) => seq > after)!;
}

async function serverSyncObservations(): Promise<ServerSyncObservations> {
  const socketPath = process.env.KAPI_E2E_INTERNAL_SOCKET;
  const secretPath = process.env.KAPI_E2E_INTERNAL_SECRET_FILE;
  if (socketPath === undefined || secretPath === undefined) {
    throw new Error('Internal E2E observation socket is not configured');
  }
  const authorization = `Bearer ${readFileSync(secretPath).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath,
      path: '/internal/e2e/sync-observations',
      method: 'GET',
      headers: { Authorization: authorization },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`Server observations returned ${response.statusCode ?? 0}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ServerSyncObservations);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.end();
  });
}

async function engineChanges(runtime: Runtime): Promise<void> {
  await (runtime.engine as unknown as { changeTail: Promise<void> }).changeTail;
}

function docText(document: Y.Doc): string {
  return document.getText(TEXT_KEY).toString();
}

function patternedBytes(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let index = 0; index < size; index++) data[index] = (index * 31 + seed) & 0xff;
  return data;
}

async function waitForBinary(
  vault: MemoryVault,
  path: string,
  expected: Uint8Array,
  timeout: number,
): Promise<void> {
  await waitFor(async () => {
    const stat = await vault.stat(path);
    if (stat?.size !== expected.byteLength) return false;
    return equalBytes(await vault.readBinary(path), expected);
  }, `file did not arrive at ${path}`, timeout);
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function signIn(deviceName: string): Promise<SignedInDevice> {
  if (URL_ === undefined) throw new Error('KAPI_E2E_URL is required');
  const installId = (installSequence++).toString(16).padStart(16, '0');
  const secrets = new MemorySecrets();
  const sessions = new SessionManager(fetchTransport, secrets, installId, nodeClock);
  const flow = new SignInFlow(sessions, secrets, installId, nodeClock);
  const startUrl = await flow.begin(URL_, deviceName, 'linux');
  if (startUrl === null) throw new Error('SignInFlow did not return the browser URL');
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
    code: await emailCode(OWNER_EMAIL, before),
  });
  const done = await browser.get(locationOf(verified));
  const code = extract(await done.text(), /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'fallback code');
  await expect(flow.completeFromTypedCode(code)).resolves.toMatchObject({ kind: 'signed_in' });
  flow.dispose();
  const api = new SyncApi(fetchTransport, sessions, URL_, 5_000);
  return { sessions, api, capabilities: await api.capabilities() };
}

