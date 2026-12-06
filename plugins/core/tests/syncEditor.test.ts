// @vitest-environment happy-dom

import { history, historyKeymap } from '@codemirror/commands';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  HocuspocusProviderWebsocket,
} from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { editorInfoField } from 'obsidian';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapabilitiesV2 } from '../src/client/contract';
import type { FeedPage, NodeView, TreeOp } from '../src/sync/contract';
import { syncEditorExtension, type EditorSyncEngine } from '../src/sync/editor';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../src/sync/store';
import { deferred } from './helpers';
import { MemoryVault } from './memoryVault';
import { setEditorInfoEffect } from './stubs/obsidian';

const NOTE_ID = '10101010101010101010101010101010';
const OTHER_NOTE_ID = '11111111111111111111111111111111';
const VAULT_ID = '20202020202020202020202020202020';
const USER_ID = '30303030303030303030303030303030';
const SESSION_ID = '40404040404040404040404040404040';

const runningServers: TestServer[] = [];
const runningEngines: SyncEngine[] = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const engine of runningEngines.splice(0)) await engine.stop();
  for (const server of runningServers.splice(0)) await server.stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('syncEditorExtension', () => {
  it('viewer is read-only before attachment and local transactions never reach Yjs', async () => {
    const f = fakeEditorEngine('shared');
    f.engine.isReadOnly = () => true;
    const pending = deferred<Y.Doc>();
    f.engine.attach.mockImplementation(() => pending.promise);
    const view = editorView('shared', f.engine);
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    view.dispatch({ changes: { from: 0, insert: 'private' } });
    expect(view.state.doc.toString()).toBe('shared');
    pending.resolve(f.document);
    await waitFor(() => f.engine.ingestDisk.mock.calls.length > 0, 'viewer did not bind');
    view.dispatch({ changes: { from: 0, insert: 'private' } });
    expect(f.document.getText('content').toString()).toBe('shared');
    view.destroy();
  });

  it('editor becomes read-only in place when the role drops to viewer', async () => {
    const f = fakeEditorEngine('shared');
    let viewer = false;
    f.engine.isReadOnly = () => viewer;
    const view = editorView('shared', f.engine);
    await waitFor(() => f.engine.ingestDisk.mock.calls.length > 0, 'editor did not bind');
    viewer = true;
    f.notify();
    expect(view.state.readOnly).toBe(true);
    expect(view.state.facet(EditorView.editable)).toBe(false);
    view.dispatch({ changes: { from: 0, insert: 'private' } });
    expect(f.document.getText('content').toString()).toBe('shared');
    f.document.getText('content').insert(6, ' remote');
    expect(view.state.doc.toString()).toBe('shared remote');
    viewer = false;
    f.notify();
    expect(view.state.readOnly).toBe(false);
    view.dispatch({ changes: { from: 0, insert: 'edit ' } });
    expect(f.document.getText('content').toString()).toBe('edit shared remote');
    expect(f.engine.attach).toHaveBeenCalledOnce();
    view.destroy();
  });

  it.each(['stop', 'clearBinding'] as const)('viewer editor becomes editable in place after %s', async (action) => {
    const server = await makeServer('hello');
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault);
    const engine = makeEngine(server, store, vault);
    runningEngines.push(engine);
    await engine.start({ ...binding(server), role: 'viewer' });
    const view = editorView('hello', engine);
    try {
      await waitFor(() => engine.awareness(NOTE_ID)?.getLocalState()?.user !== undefined, 'viewer did not bind');
      expect(view.state.readOnly).toBe(true);
      expect(view.state.facet(EditorView.editable)).toBe(false);
      await engine[action]();
      expect(view.state.readOnly).toBe(false);
      expect(view.state.facet(EditorView.editable)).toBe(true);
      expect(engine.isReadOnly('Note.md')).toBe(false);
      expect(engine.roleGate).toBeNull();
      view.dispatch({ changes: { from: 5, insert: ' local' }, userEvent: 'input.type' });
      expect(view.state.doc.toString()).toBe('hello local');
      expect(server.liveText(NOTE_ID) ?? server.kapi.text(NOTE_ID)).toBe('hello');
    } finally { view.destroy(); }
  });
  it('binding an editor whose text differs from Y applies one minimal change, not a full replace', async () => {
    const fixture = fakeEditorEngine('hello brave world');
    const changes: Array<{ from: number; to: number; insert: string }> = [];
    const view = editorView('hello world', fixture.engine, EditorView.updateListener.of((update) => {
      for (const transaction of update.transactions) {
        transaction.changes.iterChanges((from, to, _fromB, _toB, insert) => {
          changes.push({ from, to, insert: insert.toString() });
        });
      }
    }));

    await waitFor(() => view.state.doc.toString() === 'hello brave world', 'editor was not bound');

    expect(changes).toEqual([{ from: 6, to: 6, insert: 'brave ' }]);
    expect(fixture.engine.ingestDisk).toHaveBeenCalledWith(NOTE_ID, 'hello world');
    expect(fixture.awareness.getLocalState()?.user).toEqual({
      uid: USER_ID,
      name: 'Laptop',
      color: expect.stringMatching(/^#[0-9a-f]{6}$/),
    });
    view.destroy();
  });

  it('attaches first and preserves typing while attach and ingest are deferred', async () => {
    const fixture = fakeEditorEngine('hello');
    const attached = deferred<Y.Doc>();
    const firstIngest = deferred<void>();
    const order: string[] = [];
    let ingestCount = 0;
    fixture.engine.attach.mockImplementation(async () => {
      order.push('attach');
      return attached.promise;
    });
    fixture.engine.ingestDisk.mockImplementation(async (_nodeId: string, text: string) => {
      order.push(`ingest:${text}`);
      ingestCount++;
      if (ingestCount === 1) await firstIngest.promise;
      replaceText(fixture.document, text);
    });
    const view = editorView('hello', fixture.engine);
    await waitFor(() => fixture.engine.attach.mock.calls.length === 1, 'attach did not begin');

    view.dispatch({ changes: { from: 5, insert: '!' }, userEvent: 'input.type' });
    attached.resolve(fixture.document);
    await waitFor(() => fixture.engine.ingestDisk.mock.calls.length === 1, 'ingest did not begin');
    view.dispatch({ changes: { from: 6, insert: '?' }, userEvent: 'input.type' });
    firstIngest.resolve();

    await waitFor(() => fixture.engine.ingestDisk.mock.calls.length === 2, 'changed editor was not re-ingested');
    await waitFor(() => view.state.doc.toString() === 'hello!?', 'typing was removed during binding');
    expect(order).toEqual(['attach', 'ingest:hello!', 'ingest:hello!?']);
    expect(fixture.document.getText('content').toString()).toBe('hello!?');
    view.destroy();
  });

  it('rebinds a same-leaf file switch received during a deferred attach', async () => {
    const first = fakeEditorEngine('first');
    const secondDocument = new Y.Doc();
    secondDocument.getText('content').insert(0, 'second');
    const secondAwareness = new Awareness(secondDocument);
    const firstAttach = deferred<Y.Doc>();
    first.engine.nodeIdForPath.mockImplementation(async (path: string) =>
      path === 'Note.md' ? NOTE_ID : OTHER_NOTE_ID);
    first.engine.attach.mockImplementation(async (nodeId: string) =>
      nodeId === NOTE_ID ? firstAttach.promise : secondDocument);
    first.engine.awareness.mockImplementation((nodeId: string) =>
      nodeId === NOTE_ID ? first.awareness : secondAwareness);
    const view = editorView('first', first.engine);
    await waitFor(() => first.engine.attach.mock.calls.length === 1, 'first attach did not begin');

    view.dispatch({ effects: setEditorInfoEffect.of({ file: { path: 'Other.md' } }) });
    firstAttach.resolve(first.document);

    await waitFor(() => first.engine.attach.mock.calls.length === 2, 'new file was not attached');
    await waitFor(() => view.state.doc.toString() === 'second', 'new file was not bound');
    expect(first.engine.attach.mock.calls.map(([nodeId]) => nodeId)).toEqual([NOTE_ID, OTHER_NOTE_ID]);
    expect(first.engine.detach).toHaveBeenCalledWith(NOTE_ID);
    view.destroy();
    secondAwareness.destroy();
    secondDocument.destroy();
  });

  it('removes the old binding in the transaction that switches files and replaces text', async () => {
    const first = fakeEditorEngine('first');
    const secondDocument = new Y.Doc();
    secondDocument.getText('content').insert(0, 'second');
    const secondAwareness = new Awareness(secondDocument);
    first.engine.nodeIdForPath.mockImplementation(async (path: string) =>
      path === 'Note.md' ? NOTE_ID : OTHER_NOTE_ID);
    first.engine.attach.mockImplementation(async (nodeId: string) =>
      nodeId === NOTE_ID ? first.document : secondDocument);
    first.engine.awareness.mockImplementation((nodeId: string) =>
      nodeId === NOTE_ID ? first.awareness : secondAwareness);
    const view = editorView('first', first.engine);
    await waitFor(() => first.engine.attach.mock.calls.length === 1, 'first note was not bound');

    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: 'second' },
      effects: setEditorInfoEffect.of({ file: { path: 'Other.md' } }),
    });

    expect(first.document.getText('content').toString()).toBe('first');
    await waitFor(() => first.engine.attach.mock.calls.length === 2, 'second note was not bound');
    expect(first.document.getText('content').toString()).toBe('first');
    expect(secondDocument.getText('content').toString()).toBe('second');
    view.destroy();
    secondAwareness.destroy();
    secondDocument.destroy();
  });

  it('retries a transient attach failure with backoff', async () => {
    const fixture = fakeEditorEngine('server');
    fixture.engine.attach
      .mockRejectedValueOnce(new Error('temporary attach failure'))
      .mockResolvedValue(fixture.document);
    const view = editorView('disk', fixture.engine);

    await waitFor(() => fixture.engine.attach.mock.calls.length === 2, 'attach was not retried');
    await waitFor(() => view.state.doc.toString() === 'server', 'retry did not bind the editor');
    expect(fixture.engine.ingestDisk).toHaveBeenCalledOnce();
    view.destroy();
  });

  it('rebinds an engine replacement received during a deferred attach', async () => {
    const fixture = fakeEditorEngine('server');
    const firstAttach = deferred<Y.Doc>();
    fixture.engine.attach
      .mockImplementationOnce(() => firstAttach.promise)
      .mockResolvedValue(fixture.document);
    const view = editorView('disk', fixture.engine);
    await waitFor(() => fixture.engine.attach.mock.calls.length === 1, 'first attach did not begin');

    (fixture.engine as { bindingToken: object }).bindingToken = {};
    fixture.notify();
    firstAttach.resolve(fixture.document);

    await waitFor(() => fixture.engine.attach.mock.calls.length === 2, 'replacement engine was not rebound');
    await waitFor(() => view.state.doc.toString() === 'server', 'replacement did not bind');
    expect(fixture.engine.detach).toHaveBeenCalledWith(NOTE_ID);
    view.destroy();
  });

  it('local undo does not undo a remote edit', async () => {
    const fixture = fakeEditorEngine('hello');
    let historyUndoCalls = 0;
    const observedHistoryKeymap = historyKeymap.map((binding) => binding.key === 'Mod-z' ? {
      ...binding,
      run: (target: EditorView) => {
        historyUndoCalls++;
        return binding.run?.(target) ?? false;
      },
    } : binding);
    const view = editorView('hello', fixture.engine, history(), keymap.of(observedHistoryKeymap));
    await waitFor(() => fixture.engine.attach.mock.calls.length === 1, 'editor was not attached');

    view.dispatch({ changes: { from: 5, insert: ' local' }, userEvent: 'input.type' });
    expect(fixture.document.getText('content').toString()).toBe('hello local');
    fixture.document.transact(() => {
      fixture.document.getText('content').insert(0, 'remote ');
    }, 'remote-test');
    expect(view.state.doc.toString()).toBe('remote hello local');

    const undoEvent = new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    expect(view.contentDOM.dispatchEvent(undoEvent)).toBe(false);
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(fixture.document.getText('content').toString()).toBe('remote hello');
    expect(view.state.doc.toString()).toBe('remote hello');
    expect(historyUndoCalls).toBe(0);
    view.destroy();
  });

  it("a remote edit reaches an open editor and Obsidian's save does not echo it back", async () => {
    const server = await makeServer('hello');
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault);
    const engine = makeEngine(server, store, vault);
    runningEngines.push(engine);
    await engine.start(binding(server));
    const view = editorView('hello', engine);
    await waitFor(() => engine.ydoc(NOTE_ID) !== null, 'live document did not attach');

    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(() => view.state.doc.toString() === 'hello remote', 'remote edit did not reach editor');
    const document = engine.ydoc(NOTE_ID)!;
    let updates = 0;
    document.on('update', () => { updates += 1; });

    await vault.writeText('Note.md', view.state.doc.toString());
    vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
    await engine.onResume();

    expect(updates).toBe(0);
    expect(document.getText('content').toString()).toBe('hello remote');
    expect(server.liveText(NOTE_ID)).toBe('hello remote');
    view.destroy();
  });
});

function editorView(text: string, engine: EditorSyncEngine, ...extensions: Extension[]): EditorView {
  const state = EditorState.create({
    doc: text,
    extensions: [
      editorInfoField.init(() => ({ file: { path: 'Note.md' } } as never)),
      ...extensions,
      syncEditorExtension(engine),
    ],
  });
  return new EditorView({ state, parent: document.body });
}

function fakeEditorEngine(text: string): {
  engine: EditorSyncEngine & {
    nodeIdForPath: ReturnType<typeof vi.fn>;
    attach: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
    awareness: ReturnType<typeof vi.fn>;
    ingestDisk: ReturnType<typeof vi.fn>;
  };
  document: Y.Doc;
  awareness: Awareness;
  notify(): void;
} {
  const ydoc = new Y.Doc();
  ydoc.getText('content').insert(0, text);
  const awareness = new Awareness(ydoc);
  const listeners = new Set<() => void>();
  const engine = {
    userId: USER_ID,
    presence: null,
    isReadOnly: (_path: string) => false,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    bindingToken: {},
    nodeIdForPath: vi.fn(async () => NOTE_ID),
    attach: vi.fn(async () => ydoc),
    detach: vi.fn(),
    awareness: vi.fn(() => awareness),
    ingestDisk: vi.fn(async () => undefined),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
  } satisfies EditorSyncEngine;
  return {
    engine,
    document: ydoc,
    awareness,
    notify: () => { for (const listener of listeners) listener(); },
  };
}

function replaceText(document: Y.Doc, text: string): void {
  document.transact(() => {
    const ytext = document.getText('content');
    ytext.delete(0, ytext.length);
    ytext.insert(0, text);
  }, 'test-ingest');
}

class FeedSocket implements WebSocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {}
  close(): void { this.readyState = 3; }
}

function makeEngine(server: TestServer, store: LocalStore, vault: MemoryVault): SyncEngine {
  return new SyncEngine({
    api: { ...apiFor(server), listVaults: async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault',
      role: (await store.getBinding())?.role ?? 'owner', ownerName: 'Alex' }] }) },
    store,
    adapter: vault,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    createThumbnailRenderer: () => ({ render: async () => null }),
    openFeedSocket: () => new FeedSocket(),
    createDocSocket: (url) => new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: WebSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 20,
      jitter: false,
      maxAttempts: 3,
    }),
  });
}

function apiFor(server: TestServer): SyncEngineApi {
  const treeNode = nodeView();
  return {
    listVaults: async () => ({ vaults: [] }),
    people: async () => ({ people: [], invitations: null }),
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
    storage: async () => ({
      used_bytes: 0,
      quota_bytes: 10_737_418_240,
      max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304,
      mobile_download_bytes: 20_971_520,
    }),
    startUpload: async () => { throw new Error('unexpected upload'); },
    putPiece: async () => ({ missing: [] }),
    commitUpload: async () => { throw new Error('unexpected commit'); },
    cancelUpload: async () => undefined,
    cancelUploadIntent: async () => undefined,
    downloadRange: async () => new Uint8Array(),
    putContentThumbnail: async () => undefined,
    getContentThumbnail: async () => null,
    putVersionThumbnail: async () => undefined,
    getVersionThumbnail: async () => null,
  };
}

async function makeServer(text: string): Promise<TestServer> {
  const server = await startTestServer();
  runningServers.push(server);
  const document = new Y.Doc();
  document.getText('content').insert(0, text);
  server.kapi.documents.set(NOTE_ID, Y.encodeStateAsUpdate(document));
  document.destroy();
  return server;
}

async function makeStore(): Promise<LocalStore> {
  return openLocalStore(`sync-editor-${databaseSequence++}`, new IDBFactory());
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
    content: null,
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

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
