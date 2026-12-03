// @vitest-environment happy-dom

import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  HocuspocusProviderWebsocket,
} from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { editorInfoField } from 'obsidian';
import { Awareness } from 'y-protocols/awareness';
import { yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CapabilitiesV2 } from '../src/client/contract';
import type { FeedPage, NodeView, TreeOp } from '../src/sync/contract';
import { syncEditorExtension, type EditorSyncEngine } from '../src/sync/editor';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../src/sync/store';
import { MemoryVault } from './memoryVault';

const NOTE_ID = '10101010101010101010101010101010';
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
      name: 'Laptop',
      color: expect.stringMatching(/^#[0-9a-f]{6}$/),
    });
    view.destroy();
  });

  it('local undo does not undo a remote edit', async () => {
    const fixture = fakeEditorEngine('hello');
    const view = editorView('hello', fixture.engine);
    await waitFor(() => fixture.engine.attach.mock.calls.length === 1, 'editor was not attached');

    view.dispatch({ changes: { from: 5, insert: ' local' }, userEvent: 'input.type' });
    expect(fixture.document.getText('content').toString()).toBe('hello local');
    fixture.document.transact(() => {
      fixture.document.getText('content').insert(0, 'remote ');
    }, 'remote-test');
    expect(view.state.doc.toString()).toBe('remote hello local');

    expect(yUndoManagerKeymap[0]?.run?.(view)).toBe(true);
    expect(fixture.document.getText('content').toString()).toBe('remote hello');
    expect(view.state.doc.toString()).toBe('remote hello');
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
      syncEditorExtension(engine),
      ...extensions,
    ],
  });
  return new EditorView({ state, parent: document.body });
}

function fakeEditorEngine(text: string): {
  engine: EditorSyncEngine & {
    attach: ReturnType<typeof vi.fn>;
    ingestDisk: ReturnType<typeof vi.fn>;
  };
  document: Y.Doc;
  awareness: Awareness;
} {
  const ydoc = new Y.Doc();
  ydoc.getText('content').insert(0, text);
  const awareness = new Awareness(ydoc);
  const engine = {
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    nodeIdForPath: vi.fn(async () => NOTE_ID),
    attach: vi.fn(async () => ydoc),
    detach: vi.fn(),
    awareness: vi.fn(() => awareness),
    ingestDisk: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
  } satisfies EditorSyncEngine;
  return { engine, document: ydoc, awareness };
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
    api: apiFor(server),
    store,
    adapter: vault,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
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
