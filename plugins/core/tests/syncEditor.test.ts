// @vitest-environment happy-dom

import { history, historyKeymap } from '@codemirror/commands';
import { EditorState, type Extension } from '@codemirror/state';
import { YSyncConfig } from 'y-codemirror.next';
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
import { SyncEngine, type SyncEngineApi, type SyncEngineDeps } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { openRegistry, type Registry } from '../src/sync/registry';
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
const runningRegistries: Registry[] = [];
let databaseSequence = 0;

afterEach(async () => {
  for (const engine of runningEngines.splice(0)) await engine.stop();
  for (const registry of runningRegistries.splice(0)) registry.close();
  for (const server of runningServers.splice(0)) await server.stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('syncEditorExtension', () => {
  it('observes one local Yjs transaction per paste and a nonlocal transaction for a peer update', async () => {
    const f = fakeEditorEngine('start');
    const text = f.document.getText('content');
    const edits: boolean[] = [];
    text.observe((_event, transaction) => {
      edits.push(transaction.local && transaction.origin instanceof YSyncConfig);
    });
    const views = [editorView('', f.engine), editorView('', f.engine)];
    try {
      await waitFor(() => views.every((view) => view.state.doc.toString() === 'start'), 'editors were not bound');
      expect(edits).toEqual([]);
      views[0]!.dispatch({ changes: { from: 0, insert: '![[photo.png]]' }, userEvent: 'input.paste' });
      views[1]!.dispatch({ changes: { from: 0, insert: 'x' } });
      expect(edits).toEqual([true, true]);
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(f.document));
      peer.getText('content').insert(0, '![[private.png]]');
      Y.applyUpdate(f.document, Y.encodeStateAsUpdate(peer));
      peer.destroy();
      expect(edits).toEqual([true, true, false]);
      for (const view of views) expect(view.state.doc.toString()).toBe('![[private.png]]x![[photo.png]]start');
    } finally {
      for (const view of views) view.destroy();
      f.awareness.destroy();
    }
  });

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
    await waitFor(() => f.engine.awareness.mock.calls.length > 0, 'viewer did not bind');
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
    const engine = await makeEngine(server, store, vault);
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

  it('reports explicit local edits before the first binding and during handover, ignoring alignment', async () => {
    const f = fakeEditorEngine('server');
    const edit = vi.fn();
    const view = editorView('disk', Object.assign(f.engine, { unboundEdit: edit }));
    try {
      view.dispatch({ changes: { from: 0, insert: '![[a.png]]' }, userEvent: 'input.paste' });
      await waitFor(() => view.state.doc.toString() === 'server', 'first binding was not installed');
      (f.engine as { bindingToken: object }).bindingToken = {};
      f.notify();
      view.dispatch({ changes: { from: 0, insert: '![[b.png]]' }, userEvent: 'input.paste' });
      await waitFor(() => f.engine.ingestDisk.mock.calls.length === 2, 'handover did not finish');
      expect(edit.mock.calls).toEqual([['Note.md', '![[a.png]]disk'], ['Note.md', '![[b.png]]server']]);
    } finally { view.destroy(); f.awareness.destroy(); }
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

  it('blocks typing during a delayed upgrade attach until the new document is aligned', async () => {
    const f = fakeEditorEngine('shared');
    f.engine.isReadOnly = () => true;
    const view = editorView('shared', f.engine);
    const attached = deferred<Y.Doc>();
    try {
      await waitFor(() => f.engine.awareness.mock.calls.length > 0, 'viewer did not bind');
      f.engine.attach.mockImplementationOnce(() => attached.promise);
      Object.assign(f.engine, { bindingToken: {}, isReadOnly: () => false });
      f.notify();
      await waitFor(() => f.engine.attach.mock.calls.length === 2, 'upgrade did not attach');
      view.dispatch({ changes: { from: 0, insert: 'early ' }, userEvent: 'input.type' });
      expect(view.state.doc.toString()).toBe('shared');
      expect(view.state.readOnly).toBe(true);
      expect(view.state.facet(EditorView.editable)).toBe(false);
      replaceText(f.document, 'fresh');
      attached.resolve(f.document);
      await waitFor(() => view.state.doc.toString() === 'fresh', 'editor did not align');
      expect(view.state.readOnly).toBe(false);
      expect(view.state.facet(EditorView.editable)).toBe(true);
      view.dispatch({ changes: { from: 5, insert: ' edit' }, userEvent: 'input.type' });
      expect(f.document.getText('content').toString()).toBe('fresh edit');
      expect(f.engine.ingestDisk).not.toHaveBeenCalled();
    } finally {
      attached.resolve(f.document);
      view.destroy();
      f.awareness.destroy();
    }
  });

  it('a viewer-era difference never publishes after an upgrade, including through undo', async () => {
    const server = await makeServer('hello');
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault);
    const shared: Binding = { ...binding(server), role: 'viewer', ownerName: 'Alex' };
    await store.setBinding(shared);
    const engine = await makeEngine(server, store, vault);
    runningEngines.push(engine);
    await engine.start(shared);
    const view = editorView('hello', engine, history(), keymap.of(historyKeymap));
    try {
      await waitFor(() => userOf(engine.awareness(NOTE_ID))?.uid === USER_ID, 'viewer did not bind');
      const before = engine.awareness(NOTE_ID);
      const attach = engine.attach.bind(engine);
      const release = deferred<void>();
      vi.spyOn(engine, 'attach').mockImplementation(async (...args) => {
        await release.promise;
        return attach(...args);
      });
      await store.setBinding({ ...shared, role: 'editor' });
      await engine.accessMonitor!.check('kick');
      // Obsidian can supply a stale snapshot while the old collaboration binding is retired.
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'private' }, filter: false });
      release.resolve();
      await engine.accessSettled;
      await waitFor(() => engine.awareness(NOTE_ID) !== before && userOf(engine.awareness(NOTE_ID))?.uid === USER_ID,
        'upgraded editor did not rebind');
      expect(view.state.doc.toString()).toBe('hello');
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true,
      }));
      expect(view.state.doc.toString()).toBe('hello');
      expect(await vault.readText('Note.md')).toBe('hello');
      expect(server.liveText(NOTE_ID)).toBe('hello');
      expect(await store.noteUploads()).toEqual([]);
    } finally { view.destroy(); }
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

  it('binds the awareness current at installation when the provider is replaced during the ingest', async () => {
    const f = fakeEditorEngine('shared');
    let current = f.awareness;
    const replacement = new Awareness(f.document);
    f.engine.awareness.mockImplementation(() => current);
    f.engine.ingestDisk.mockImplementationOnce(async () => { current = replacement; });
    const view = editorView('shared', f.engine);
    try {
      await waitFor(() => f.engine.ingestDisk.mock.calls.length > 0 && view.state.facet(EditorView.editable),
        'editor did not bind');
      await waitFor(() => userOf(replacement)?.uid === USER_ID, 'the replacement awareness was not bound');
      expect(userOf(f.awareness)?.uid).toBeUndefined();
    } finally {
      view.destroy();
      replacement.destroy();
    }
  });

  // Final review B3: an unchanged-access 4403 replaces the provider (and its Awareness) while
  // the binding token stays the same; the open editor must rebind to the replacement.
  it('an unchanged-access kick rebinds the open editor to the replacement awareness', async () => {
    const server = await makeServer('hello');
    server.kapi.vaults.set(NOTE_ID, VAULT_ID);
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault);
    const shared: Binding = { ...binding(server), role: 'editor', ownerName: 'Alex' };
    await store.setBinding(shared);
    const engine = await makeEngine(server, store, vault);
    runningEngines.push(engine);
    await engine.start(shared);
    const view = editorView('hello', engine);
    try {
      await waitFor(() => userOf(engine.awareness(NOTE_ID))?.uid === USER_ID, 'editor did not bind');
      const before = engine.awareness(NOTE_ID)!;
      const token = engine.bindingToken;

      await server.kick('user_vault', `${USER_ID}:${VAULT_ID}`);
      await waitFor(() => engine.awareness(NOTE_ID) !== null && engine.awareness(NOTE_ID) !== before,
        'the kick did not replace the provider');
      await engine.accessSettled;
      const after = engine.awareness(NOTE_ID)!;

      expect(engine.bindingToken).toBe(token);
      expect(engine.roleGate?.role()).toBe('editor');
      // Verified local identity is reinstalled on the replacement awareness …
      await waitFor(() => userOf(after)?.uid === USER_ID, 'replacement awareness carries no verified identity');
      // … yCollab publishes the selection into it (y-codemirror publishes only while focused) …
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      view.focus();
      view.dispatch({ selection: { anchor: 2 } });
      await waitFor(() => after.getLocalState()?.cursor != null, 'cursor did not reach the replacement awareness');
      // … and Presence normalises remote labels on it (the roster here is empty).
      const forgedId = after.clientID + 1;
      after.states.set(forgedId, { user: { uid: 'f'.repeat(32), name: 'Forged label', color: '#000000' } });
      after.emit('change', [{ added: [forgedId], updated: [], removed: [] }, 'remote']);
      expect(userOf(after, forgedId)?.name).toBe('Someone');
      // Editing still reaches the server through the same document.
      view.dispatch({ changes: { from: 5, insert: ' again' }, userEvent: 'input.type' });
      await waitFor(() => server.liveText(NOTE_ID) === 'hello again', 'edit after the kick did not sync');
    } finally { view.destroy(); }
  });

  it("a remote edit reaches an open editor and Obsidian's save does not echo it back", async () => {
    const server = await makeServer('hello');
    const store = await makeStore();
    const vault = new MemoryVault({ 'Note.md': 'hello' });
    await putNote(store, vault);
    const transactions: boolean[] = [];
    const watch = vi.fn((_path: string, _id: string, doc: Y.Doc) => {
      doc.on('update', (_bytes, _origin, _doc, tr) => transactions.push(tr.local));
    });
    const engine = await makeEngine(server, store, vault, watch);
    runningEngines.push(engine);
    await engine.start(binding(server));
    const view = editorView('hello', engine);
    await waitFor(() => engine.ydoc(NOTE_ID) !== null, 'live document did not attach');

    await server.replaceText(NOTE_ID, 'hello remote');
    await waitFor(() => view.state.doc.toString() === 'hello remote', 'remote edit did not reach editor');
    const document = engine.ydoc(NOTE_ID)!;
    expect(watch).toHaveBeenCalledWith('Note.md', NOTE_ID, document);
    expect(transactions.at(-1)).toBe(false);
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
    subscribeAwareness: vi.fn(() => () => undefined),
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

async function makeEngine(
  server: TestServer, store: LocalStore, vault: MemoryVault, onNoteDocument?: SyncEngineDeps['onNoteDocument'],
): Promise<SyncEngine> {
  const storeName = `sync-editor-runtime-${databaseSequence++}`;
  const registry = await openRegistry(storeName, new IDBFactory());
  runningRegistries.push(registry);
  return new SyncEngine({
    onNoteDocument,
    api: { ...apiFor(server), listVaults: async () => ({ vaults: [{ id: VAULT_ID, name: 'Test vault',
      role: (await store.getBinding())?.role ?? 'owner', ownerName: 'Alex' }] }) },
    registry,
    openStore: async () => store,
    legacyStoreName: storeName,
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
    mount: null,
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

function userOf(
  awareness: Awareness | null,
  clientId = awareness?.clientID,
): { uid?: string; name?: string } | undefined {
  if (awareness === null || clientId === undefined) return undefined;
  return awareness.getStates().get(clientId)?.user as { uid?: string; name?: string } | undefined;
}
