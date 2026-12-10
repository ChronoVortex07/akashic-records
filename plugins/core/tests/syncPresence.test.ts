// @vitest-environment happy-dom

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { IDBFactory } from 'fake-indexeddb';
import { editorInfoField } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';

import type { Person } from '../src/sync/contract';
import { syncEditorExtension, type EditorSyncEngine } from '../src/sync/editor';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { WebSocketLike } from '../src/sync/feed';
import { Presence } from '../src/sync/presence';
import { openRegistry } from '../src/sync/registry';
import { openLocalStore, type Binding } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
import { MemoryVault } from './memoryVault';

const LOCAL = '1'.repeat(32);
const REMOTE = '2'.repeat(32);
const OTHER = '3'.repeat(32);
const person = (userId = REMOTE, displayName = 'Alex'): Person => ({
  userId,
  displayName,
  role: 'editor',
  email: null,
  inherited: false,
});
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  document.body.replaceChildren();
});

async function fixture(people: () => Promise<Person[]>, ownerId?: string, now?: () => number) {
  const presence = new Presence(people, ownerId, now);
  cleanups.push(() => presence.dispose());
  const doc = new Y.Doc();
  doc.getText('content').insert(0, 'hello');
  const awareness = new Awareness(doc);
  cleanups.push(() => { awareness.destroy(); doc.destroy(); });
  const engine: EditorSyncEngine = {
    userId: LOCAL, presence, deviceName: 'Laptop', deviceSessionId: 'session', bindingToken: {},
    isReadOnly: () => false,
    nodeIdForPath: async () => 'note', attach: async () => doc, detach: () => undefined,
    awareness: () => awareness, ingestDisk: async () => undefined, subscribe: () => () => undefined,
    subscribeAwareness: () => () => undefined,
  };
  const views: EditorView[] = [];
  const view = () => {
    const editor = new EditorView({ parent: document.body, state: EditorState.create({
      doc: 'hello', extensions: [editorInfoField.init(() => ({ file: { path: 'Note.md' } } as never)),
        syncEditorExtension(engine)],
    }) });
    views.push(editor);
    cleanups.push(() => editor.destroy());
    return editor;
  };
  const remote = (uid = REMOTE) => {
    const otherDoc = new Y.Doc();
    Y.applyUpdate(otherDoc, Y.encodeStateAsUpdate(doc));
    const otherAwareness = new Awareness(otherDoc);
    cleanups.push(() => { otherAwareness.destroy(); otherDoc.destroy(); });
    const send = (name = 'Forged', color = '#ffffff', userId = uid) => {
      const text = otherDoc.getText('content');
      otherAwareness.setLocalState({ user: { uid: userId, name, color, colorLight: '#ffffff' }, cursor: {
        anchor: Y.createRelativePositionFromTypeIndex(text, 1), head: Y.createRelativePositionFromTypeIndex(text, 2),
      } });
      applyAwarenessUpdate(awareness, encodeAwarenessUpdate(otherAwareness, [otherDoc.clientID]), 'remote');
    };
    return { send, id: otherDoc.clientID };
  };
  await presence.refresh();
  return { presence, awareness, view, remote, views };
}

const labels = (view: EditorView) => Array.from(view.dom.querySelectorAll('.cm-ySelectionInfo'), (el) => el.textContent);
const bound = async (awareness: Awareness) => vi.waitFor(() => expect(awareness.getLocalState()?.user?.uid).toBe(LOCAL));

describe('verified cursor presence', () => {
  it('remote label comes from the people list, not the state name, before each render', async () => {
    const f = await fixture(async () => [person()]);
    const remote = f.remote();
    remote.send(); // Also cover awareness received before the view binds.
    const view = f.view();
    await bound(f.awareness);
    expect(labels(view)).toEqual(['Alex']);
    remote.send('Another forgery');
    expect(labels(view)).toEqual(['Alex']);
    expect(f.awareness.getLocalState()?.user).toMatchObject({ uid: LOCAL, name: 'Laptop' });
  });

  it('unknown uid shows Someone', async () => {
    const f = await fixture(async () => [person()]);
    const view = f.view();
    await bound(f.awareness);
    f.remote(OTHER).send('Alex');
    expect(labels(view)).toEqual(['Someone']);
  });

  // Final review B4/D1: a collaborator who accepts after the roster loaded is named through a
  // production signal (a bounded lookup when an unknown verified uid appears), not a manual refresh.
  it('names a newly accepted collaborator through one bounded lookup', async () => {
    let now = 0;
    let people = [person(LOCAL, 'Owner')];
    const lookup = vi.fn(async () => people);
    const f = await fixture(lookup, undefined, () => now);
    const view = f.view();
    await bound(f.awareness);
    expect(lookup).toHaveBeenCalledOnce();
    people = [person(LOCAL, 'Owner'), person(OTHER, 'Friend')];

    f.remote(OTHER).send('Forged');
    expect(labels(view)).toEqual(['Someone']);
    await vi.waitFor(() => expect(labels(view)).toEqual(['Friend']));
    expect(lookup).toHaveBeenCalledTimes(2);

    // A uid that stays unknown costs at most one lookup per interval, however often it moves.
    const stranger = f.remote('4'.repeat(32));
    stranger.send();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
    for (let move = 0; move < 5; move++) stranger.send(`move ${move}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(labels(view).sort()).toEqual(['Friend', 'Someone']);
    now += 30_000;
    stranger.send('later');
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(4));
  });

  it('serialises unknown-uid lookups: one in flight, one queued', async () => {
    const first = deferred<Person[]>();
    const lookup = vi.fn<() => Promise<Person[]>>().mockResolvedValueOnce([person(LOCAL, 'Owner')]);
    const f = await fixture(lookup);
    const view = f.view();
    await bound(f.awareness);
    lookup.mockReturnValueOnce(first.promise)
      .mockResolvedValue([person(LOCAL, 'Owner'), person(OTHER, 'Friend'), person('4'.repeat(32), 'Sam')]);

    f.remote(OTHER).send();
    f.remote('4'.repeat(32)).send();
    f.remote('5'.repeat(32)).send();
    expect(lookup).toHaveBeenCalledTimes(2);
    first.resolve([person(LOCAL, 'Owner'), person(OTHER, 'Friend')]);
    await vi.waitFor(() => expect(labels(view).sort()).toEqual(['Friend', 'Sam', 'Someone']));
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('replaces rendered identity when an incoming uid reuses a client id with the same colour', async () => {
    const f = await fixture(async () => [person(), person(OTHER, 'Morgan')]);
    const first = f.view();
    const second = f.view();
    await bound(f.awareness);
    const remote = f.remote();
    remote.send();
    expect(labels(first)).toEqual(['Alex']);
    expect(labels(second)).toEqual(['Alex']);
    const color = f.awareness.getStates().get(remote.id)!.user.color;
    const clock = f.awareness.meta.get(remote.id)!.clock;
    const broadcast = vi.fn();
    f.awareness.on('update', broadcast);

    remote.send('Alex', '#000000', OTHER);

    expect(f.awareness.meta.get(remote.id)!.clock).toBeGreaterThan(clock);
    expect(f.awareness.getStates().get(remote.id)?.user).toEqual({ uid: OTHER, name: 'Morgan', color });
    expect(labels(first)).toEqual(['Morgan']);
    expect(labels(second)).toEqual(['Morgan']);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ added: [], updated: [remote.id], removed: [] }, 'remote');
  });

  it('colour is stable per person across devices and client-supplied colours', async () => {
    const f = await fixture(async () => [person()]);
    const view = f.view();
    await bound(f.awareness);
    const first = f.remote();
    const second = f.remote();
    first.send(); second.send('Bogus', '#000000');
    const colors = () => Array.from(view.dom.querySelectorAll<HTMLElement>('.cm-ySelectionCaret'), (el) => el.style.borderColor);
    const initial = colors();
    expect(initial).toHaveLength(2);
    expect(initial[0]).toBe(initial[1]);
    expect(initial[0]).not.toBe('rgb(255, 255, 255)');
    first.send('Bogus', '#ff00ff');
    expect(colors()).toEqual(initial);
    expect(f.awareness.getStates().get(first.id)?.user?.colorLight).toBeUndefined();
  });

  it('refresh updates existing rendered labels and removes stale people', async () => {
    let people = [person()];
    const f = await fixture(async () => people);
    const view = f.view();
    await bound(f.awareness);
    f.remote().send();
    const broadcast = vi.fn();
    f.awareness.on('update', broadcast);
    people = [person(REMOTE, 'Renamed')];
    await f.presence.refresh();
    expect(labels(view)).toEqual(['Renamed']);
    people = [];
    await f.presence.refresh();
    expect(labels(view)).toEqual(['Someone']);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('failed people lookup uses Someone and recovers on refresh', async () => {
    const people = vi.fn<() => Promise<Person[]>>().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([person()]);
    const f = await fixture(people);
    const view = f.view();
    await bound(f.awareness);
    f.remote().send();
    expect(labels(view)).toEqual(['Someone']);
    await f.presence.refresh();
    expect(labels(view)).toEqual(['Alex']);
  });

  it('keeps device labels only for a verified owned unshared vault', async () => {
    let people: Person[] = [{ ...person(REMOTE, 'Owner'), role: 'owner' }];
    const f = await fixture(async () => people, REMOTE);
    const view = f.view();
    await bound(f.awareness);
    const remote = f.remote();
    remote.send('Desktop');
    expect(labels(view)).toEqual(['Desktop']);
    people = [...people, person(OTHER, 'Member')];
    await f.presence.refresh();
    expect(labels(view)).toEqual(['Owner']);
    people = people.slice(0, 1);
    await f.presence.refresh();
    expect(labels(view)).toEqual(['Desktop']);
  });

  it('keeps normalisation ahead of every split view until the last view detaches', async () => {
    const f = await fixture(async () => [person()]);
    const first = f.view();
    const second = f.view();
    await bound(f.awareness);
    const remote = f.remote();
    remote.send();
    expect(labels(first)).toEqual(['Alex']);
    expect(labels(second)).toEqual(['Alex']);
    first.destroy();
    remote.send('Later forgery');
    expect(labels(second)).toEqual(['Alex']);
    second.destroy();
    remote.send('Detached');
    expect(f.awareness.getStates().get(remote.id)?.user?.name).toBe('Detached');
  });

  it('ignores stale and disposed people refreshes', async () => {
    const people = vi.fn<() => Promise<Person[]>>().mockResolvedValue([person()]);
    const f = await fixture(people);
    const view = f.view();
    await bound(f.awareness);
    f.remote().send();
    const old = deferred<Person[]>();
    people.mockReturnValueOnce(old.promise).mockResolvedValueOnce([person(REMOTE, 'Current')]);
    const refreshing = f.presence.refresh();
    await f.presence.refresh();
    old.resolve([person(REMOTE, 'Stale')]);
    await refreshing;
    expect(labels(view)).toEqual(['Current']);
    const stopped = deferred<Person[]>();
    people.mockReturnValueOnce(stopped.promise);
    const pending = f.presence.refresh();
    f.presence.dispose();
    stopped.resolve([person(REMOTE, 'Disposed')]);
    await pending;
    expect(labels(view)).toEqual(['Current']);
  });

  it('refreshes the binding roster at start and on each feed reconnect', async () => {
    const f = await engineFixture();
    await f.engine.start(f.binding);
    expect(f.api.people).toHaveBeenCalledExactlyOnceWith(f.binding.vaultId);
    f.sockets[0]!.onopen?.();
    await vi.waitFor(() => expect(f.api.people).toHaveBeenCalledTimes(2));
    f.sockets[0]!.onclose?.({ code: 1006 });
    await vi.waitFor(() => expect(f.sockets).toHaveLength(2), { timeout: 3_000 });
    f.sockets[1]!.onopen?.();
    await vi.waitFor(() => expect(f.api.people).toHaveBeenCalledTimes(3));
    expect(f.engine.userId).toBe(LOCAL);
  });

  it('replaces the roster on binding change and ignores an old reconnect lookup after stop', async () => {
    const f = await engineFixture();
    await f.engine.start(f.binding);
    const previous = f.engine.presence!;
    const pending = deferred<Awaited<ReturnType<SyncEngineApi['people']>>>();
    f.api.people.mockReturnValueOnce(pending.promise);
    f.sockets[0]!.onopen?.();
    const next = { ...f.binding, vaultId: 'b'.repeat(32) };
    await f.engine.start(next);
    expect(f.engine.presence).not.toBe(previous);
    expect(f.api.people).toHaveBeenLastCalledWith(next.vaultId);
    await f.engine.stop();
    pending.resolve({ people: [person(REMOTE, 'Stale')], invitations: null });
    await Promise.resolve();
    expect(f.engine.presence).toBeNull();
    expect(f.engine.userId).toBe('');
    f.sockets[0]!.onopen?.();
    expect(f.api.people).toHaveBeenCalledTimes(3);
  });
});

async function engineFixture() {
  const idb = new IDBFactory();
  const storeName = 'presence-lifecycle';
  const store = await openLocalStore(storeName, idb);
  cleanups.push(() => store.close());
  const registry = await openRegistry('presence-lifecycle', idb);
  cleanups.push(() => registry.close());
  const binding: Binding = { serviceUrl: 'https://example.test', vaultId: 'a'.repeat(32),
    vaultName: 'Vault', userId: LOCAL, boundAt: 0 };
  const api = {
    people: vi.fn<SyncEngineApi['people']>().mockResolvedValue({ people: [person()], invitations: null }),
    listVaults: async () => ({ vaults: [] }),
    capabilities: async () => ({ service: { name: 'knowledge-api', instance: 'test', version: 'test' },
      api: { version: 2, revision: 0, supported_versions: [2] }, capabilities: [],
      auth: { user: { id: LOCAL, email: null, display_name: 'Local', role: 'owner' as const },
        device_session_id: 'session', device_name: 'Laptop' }, sync: { url: 'wss://example.test' } }),
    getTree: async () => ({ seq: 0, nodes: [] }), applyOps: async () => ({ results: [] }),
    getAccessToken: async () => 'token', onUnauthorized: async () => null,
    getFeed: async () => ({ events: [], last_seq: 0, reset: false }), issuePasses: async () => ({ passes: [] }),
    storage: async () => ({ used_bytes: 0, quota_bytes: 10_737_418_240, max_file_bytes: 268_435_456,
      piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
    startUpload: async () => { throw new Error('unexpected upload'); }, putPiece: async () => ({ missing: [] }),
    commitUpload: async () => { throw new Error('unexpected commit'); }, cancelUpload: async () => undefined,
    cancelUploadIntent: async () => undefined, downloadRange: async () => new Uint8Array(),
    putContentThumbnail: async () => undefined, getContentThumbnail: async () => null,
    putVersionThumbnail: async () => undefined, getVersionThumbnail: async () => null,
  } satisfies SyncEngineApi;
  const sockets: WebSocketLike[] = [];
  const engine = new SyncEngine({ api, registry, openStore: async () => store, legacyStoreName: storeName,
    adapter: new MemoryVault(), deviceName: 'Laptop',
    deviceSessionId: 'session', createThumbnailRenderer: () => ({ render: async () => null }),
    clock: new FakeClock(), random: () => 0,
    openFeedSocket: () => {
      const socket: WebSocketLike = { readyState: 0, onopen: null, onclose: null, onmessage: null, onerror: null,
        send: () => undefined, close: () => undefined };
      sockets.push(socket);
      return socket;
    },
  });
  cleanups.push(() => engine.stop());
  return { engine, api, sockets, binding };
}
