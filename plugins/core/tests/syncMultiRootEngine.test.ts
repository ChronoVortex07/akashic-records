import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapabilitiesV2 } from '../src/client/contract';
import { SyncApiError } from '../src/sync/api';
import type { FeedPage, NodeView, TreeOp } from '../src/sync/contract';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { sha256Bytes } from '../src/sync/hash';
import { migrateLegacyBinding, openRegistry, type Registry, type RootRecord } from '../src/sync/registry';
import { openLocalStore, type Binding, type FileState, type LocalNode, type LocalStore } from '../src/sync/store';
import { FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const ROOT_A = '11111111111111111111111111111111';
const ROOT_B = '22222222222222222222222222222222';
const NOTE_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NOTE_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const FILE_A = 'cccccccccccccccccccccccccccccccc';
const PLACEHOLDER_A = 'dddddddddddddddddddddddddddddddd';
const OP_A = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const VERSION_A = 'ffffffffffffffffffffffffffffffff';
const UPLOAD_A = '99999999999999999999999999999999';
const USER_ID = '33333333333333333333333333333333';
const SESSION_ID = '44444444444444444444444444444444';
const SERVICE_URL = 'https://service.test/';
const SYNC_URL = 'ws://service.test/v2/sync';

const engines: SyncEngine[] = [];
const registries: Registry[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const registry of registries.splice(0)) registry.close();
  vi.restoreAllMocks();
});

describe('SyncEngine multi-root core', () => {
  it('migrated binding resumes with no transfers', async () => {
    const idb = new IDBFactory();
    const installId = 'migration';
    const legacyName = `akashic-records-sync:${installId}`;
    const legacy = await openLocalStore(legacyName, idb);
    await legacy.setBinding(rootBinding(ROOT_A, 'Legacy'));
    const noteHash = await hash('note');
    const fileBytes = new TextEncoder().encode('already queued upload');
    const fileHash = await sha256Bytes(fileBytes);
    await legacy.mutate({
      cursor: 4,
      putNodes: [
        localNode(NOTE_A, 'Note.md', 'note', noteHash, 4),
        localNode(FILE_A, 'upload.bin', 'file', null, fileBytes.byteLength),
        { ...localNode(PLACEHOLDER_A, 'cold.pdf', 'file', null, 0),
          contentVersionId: VERSION_A, contentSize: 12 },
      ],
      enqueueOps: [{ op_id: OP_A, type: 'restore', node_id: NOTE_A, expected_revision: 1 }],
    });
    await legacy.putTransfer({ nodeId: FILE_A, uploadId: UPLOAD_A, intentId: '88888888888888888888888888888888', sha256: fileHash,
      size: fileBytes.byteLength, baseVersionId: null, queuedAt: 1 });
    await legacy.putFileState({ nodeId: PLACEHOLDER_A, versionId: VERSION_A,
      sha256: await hash('remote cold'), size: 12, mtime: 0, status: 'placeholder', pinned: false,
      placeholderPath: 'cold.pdf' } as FileState & { placeholderPath: string });
    const unacked = new Y.Doc();
    unacked.getText('content').insert(0, 'unacked');
    await legacy.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(unacked));
    unacked.destroy();

    const registry = await openRegistry(installId, idb);
    registries.push(registry);
    expect(await migrateLegacyBinding(registry, legacy, installId, async () => undefined))
      .toMatchObject({ rootId: ROOT_A, storeName: legacyName, path: '' });
    legacy.close();

    const api = apiFixture(new Map([[ROOT_A, [
      nodeView(NOTE_A, 'Note.md', 'note', noteHash),
      nodeView(FILE_A, 'upload.bin', 'file'),
      nodeView(PLACEHOLDER_A, 'cold.pdf', 'file', null, {
        version_id: VERSION_A, sha256: await hash('remote cold'), size: 12, seq: 3,
      }),
    ]]]));
    const applied: TreeOp[][] = [];
    api.applyOps = vi.fn(async (_rootId: string, operations: TreeOp[]) => {
      applied.push(operations);
      return { results: operations.map((operation) => ({ op_id: operation.op_id,
        status: 'ok' as const, node: nodeView(NOTE_A, 'Note.md', 'note', noteHash) })) };
    });
    api.startUpload = vi.fn(async (_rootId, request) => ({
      status: 'committed' as const, upload_id: null, piece_bytes: 4_194_304, missing: [],
      result: { node: nodeView(FILE_A, 'upload.bin', 'file', null, {
        version_id: VERSION_A, sha256: request.sha256, size: request.size, seq: 5,
      }), version_id: VERSION_A, replaced: null },
    }));
    const vault = new MemoryVault({ 'Note.md': 'note', 'upload.bin': 'already queued upload', 'cold.pdf': '' });
    const fixture = engineFixture({ idb, registry, vault, api });

    await fixture.engine.startAll();
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
    await waitFor(() => vi.mocked(api.startUpload).mock.calls.length === 1, 'queued upload did not resume');

    expect(applied).toEqual([[{ op_id: OP_A, type: 'restore', node_id: NOTE_A, expected_revision: 1 }]]);
    expect(api.startUpload).toHaveBeenCalledWith(ROOT_A, expect.objectContaining({ node_id: FILE_A }));
    expect(api.downloadRange).not.toHaveBeenCalled();
    expect(applied.flat().some(({ type }) => type === 'create' || type === 'delete')).toBe(false);
    expect(await fixture.stores.get(legacyName)!.updates(NOTE_A)).toHaveLength(1);
  });

  it('two roots run independently', async () => {
    const fixture = await twoRootFixture();
    fixture.api.getTree = vi.fn(async (rootId) => {
      if (rootId === ROOT_A) throw new SyncApiError('network', 'root offline');
      return { seq: 0, nodes: fixture.nodes.get(rootId) ?? [] };
    });
    await fixture.engine.startAll();

    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toContain('root offline');
    expect(await fixture.engine.nodeIdForPath('B/Note.md')).toBe(NOTE_B);
    expect(await fixture.engine.runtime(ROOT_B)?.containsNode(NOTE_B)).toBe(true);
  });

  it('one socket for all roots', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await tick();

    expect(fixture.feedSockets).toHaveLength(1);
    const docsA = fixture.engine.runtime(ROOT_A) as unknown as {
      docs: { sharedSocket(): HocuspocusProviderWebsocket };
    };
    const docsB = fixture.engine.runtime(ROOT_B) as unknown as {
      docs: { sharedSocket(): HocuspocusProviderWebsocket };
    };
    expect(docsA.docs.sharedSocket()).toBe(docsB.docs.sharedSocket());
    expect(fixture.docSockets).toHaveLength(1);
    expect(fixture.vault.calls.filter(({ method }) => method === 'onChange')).toHaveLength(1);
  });

  it("access loss in one root leaves the other root's files and store untouched", async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const rootA = fixture.engine.runtime(ROOT_A)!;
    fixture.visibleRoots = fixture.visibleRoots.filter(({ id }) => id !== ROOT_A);

    expect(await rootA.checkAccess('kick')).toBe('lost');
    await rootA.accessSettled;
    await waitForAsync(async () => !(await fixture.registry.roots()).some(({ rootId }) => rootId === ROOT_A),
      'lost root was not removed');

    expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
    expect(await fixture.engine.runtime(ROOT_B)?.containsNode(NOTE_B)).toBe(true);
    expect((await fixture.stores.get('store-b')!.nodes()).map(({ id }) => id)).toContain(NOTE_B);
    expect(fixture.deleted).toEqual(['store-a']);
  });

  it("stopRoot removes only that root's database", async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await fixture.engine.stopRoot(ROOT_A, 'stop');

    expect((await fixture.registry.roots()).map(({ rootId }) => rootId)).toEqual([ROOT_B]);
    expect(fixture.deleted).toEqual(['store-a']);
    expect(fixture.engine.runtime(ROOT_A)).toBeNull();
    expect(await fixture.engine.runtime(ROOT_B)?.containsNode(NOTE_B)).toBe(true);
    expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
  });

  it('notes in a root placed under a folder sync with translated paths', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await fixture.vault.rename('A/Note.md', 'A/Renamed.md');
    fixture.vault.emit({ type: 'rename', oldPath: 'A/Note.md', path: 'A/Renamed.md', kind: 'file' });

    await waitFor(() => vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type, name }) => type === 'rename' && name === 'Renamed.md')),
    'translated rename did not sync');
    expect(fixture.engine.rootForPath('A/Renamed.md')).toBe(fixture.engine.runtime(ROOT_A));
    expect(await fixture.engine.nodeIdForPath('A/Renamed.md')).toBe(NOTE_A);
    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId]) => rootId === ROOT_B)).toBe(false);
  });
});

interface FixtureOptions { idb: IDBFactory; registry: Registry; vault: MemoryVault; api: SyncEngineApi }

function engineFixture(options: FixtureOptions) {
  const stores = new Map<string, LocalStore>();
  const deleted: string[] = [];
  const feedSockets: Socket[] = [];
  const docSockets: HocuspocusProviderWebsocket[] = [];
  const engine = new SyncEngine({
    api: options.api,
    registry: options.registry,
    openStore: async (name) => {
      const store = await openLocalStore(name, options.idb);
      stores.set(name, store);
      return store;
    },
    deleteStore: async (name) => { deleted.push(name); },
    adapter: options.vault,
    serviceUrl: SERVICE_URL,
    userId: USER_ID,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    openFeedSocket: () => {
      const socket = new Socket();
      feedSockets.push(socket);
      return socket;
    },
    createDocSocket: (url) => {
      const socket = new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: WebSocket, autoConnect: false });
      socket.shouldConnect = true;
      docSockets.push(socket);
      return socket;
    },
    clock: new FakeClock(),
    createThumbnailRenderer: () => ({ render: async () => null }),
  });
  engines.push(engine);
  return { engine, stores, deleted, feedSockets, docSockets };
}

async function twoRootFixture(options: { roleA?: RootRecord['role'] } = {}) {
  const idb = new IDBFactory();
  const registry = await openRegistry(`roots-${Math.random()}`, idb);
  registries.push(registry);
  const roleA = options.roleA ?? 'owner';
  const records: RootRecord[] = [
    { rootId: ROOT_A, name: 'A', kind: 'folder', role: roleA, ownerName: 'Owner',
      storeName: 'store-a', path: 'A', state: 'active' },
    { rootId: ROOT_B, name: 'B', kind: 'folder', role: 'owner', ownerName: '',
      storeName: 'store-b', path: 'B', state: 'active' },
  ];
  for (const record of records) await registry.putRoot(record);
  const vault = new MemoryVault({ 'A/Note.md': 'alpha', 'B/Note.md': 'bravo' });
  const nodes = new Map<string, NodeView[]>([
    [ROOT_A, [nodeView(NOTE_A, 'Note.md', 'note', await hash('alpha'))]],
    [ROOT_B, [nodeView(NOTE_B, 'Note.md', 'note', await hash('bravo'))]],
  ]);
  for (const [record, noteId, text] of [[records[0]!, NOTE_A, 'alpha'], [records[1]!, NOTE_B, 'bravo']] as const) {
    const store = await openLocalStore(record.storeName, idb);
    await store.setBinding(rootBinding(record.rootId, record.name, record.role, record.ownerName));
    await store.mutate({ putNodes: [localNode(noteId, 'Note.md', 'note', await hash(text), text.length)] });
    store.close();
  }
  const api = apiFixture(nodes);
  let visibleRoots = records.map((record) => ({ id: record.rootId, name: record.name,
    role: record.role, ownerName: record.ownerName, kind: record.kind }));
  api.listRoots = async () => visibleRoots;
  const base = engineFixture({ idb, registry, vault, api });
  return { ...base, idb, registry, vault, api, nodes,
    get visibleRoots() { return visibleRoots; },
    set visibleRoots(value) { visibleRoots = value; } };
}

function apiFixture(nodes: Map<string, NodeView[]>): SyncEngineApi {
  return {
    listVaults: async () => ({ vaults: [] }),
    listRoots: async () => [...nodes.keys()].map((id) => ({ id, name: id, role: 'owner', ownerName: '', kind: 'folder' })),
    people: async () => ({ people: [], invitations: null }),
    capabilities: async () => capabilities(),
    getTree: async (rootId) => ({ seq: 0, nodes: nodes.get(rootId) ?? [] }),
    applyOps: vi.fn(async (rootId: string, operations: TreeOp[]) => ({
      results: operations.map((operation) => {
        const current = nodes.get(rootId)?.find(({ id }) => id === operation.node_id) ?? null;
        const node = current === null ? null : { ...current,
          name: operation.type === 'rename' && operation.name !== undefined && operation.name !== null
            ? operation.name : current.name, revision: current.revision + 1 };
        if (node !== null) nodes.set(rootId, (nodes.get(rootId) ?? []).map((item) => item.id === node.id ? node : item));
        return { op_id: operation.op_id, status: 'ok' as const, node };
      }),
    })),
    getAccessToken: async () => 'token',
    onUnauthorized: async () => null,
    getFeed: vi.fn(async (_rootId, after): Promise<FeedPage> => ({ events: [], last_seq: after, reset: false })),
    issuePasses: async () => ({ passes: [] }),
    storage: async () => ({ used_bytes: 0, quota_bytes: 1_000_000_000,
      max_file_bytes: 268_435_456, piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }),
    putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }),
    cancelUpload: vi.fn(async () => undefined),
    cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async () => new Uint8Array()),
    putContentThumbnail: vi.fn(async () => undefined),
    getContentThumbnail: vi.fn(async () => null),
    putVersionThumbnail: vi.fn(async () => undefined),
    getVersionThumbnail: vi.fn(async () => null),
  };
}

class Socket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {}
  close(): void { this.readyState = 3; }
}

function rootBinding(rootId: string, name: string, role: RootRecord['role'] = 'owner', ownerName = ''): Binding {
  return { serviceUrl: SERVICE_URL, vaultId: rootId, vaultName: name, userId: USER_ID,
    boundAt: 1, role, ownerName };
}

function localNode(id: string, path: string, kind: LocalNode['kind'], syncedSha256: string | null, size: number): LocalNode {
  return { id, parentId: null, name: path, kind, revision: 1, path, syncedSha256, mtime: 1, size };
}

function nodeView(id: string, name: string, kind: NodeView['kind'], textSha256: string | null = null,
  content: NodeView['content'] = null): NodeView {
  return { id, parent_id: null, name, kind, revision: 1, text_sha256: textSha256, content };
}

function capabilities(): CapabilitiesV2 {
  return {
    service: { name: 'knowledge-api', instance: 'test', version: 'test' },
    api: { version: 2, revision: 0, supported_versions: [2] },
    capabilities: [],
    auth: { user: { id: USER_ID, email: null, display_name: 'User', role: 'owner' },
      device_session_id: SESSION_ID, device_name: 'Laptop' },
    sync: { url: SYNC_URL },
  };
}

async function hash(text: string): Promise<string> { return sha256Bytes(new TextEncoder().encode(text)); }
async function tick(): Promise<void> { await Promise.resolve(); await Promise.resolve(); }

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForAsync(check: () => Promise<boolean>, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
