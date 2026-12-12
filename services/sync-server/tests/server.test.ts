import { request } from 'node:http';

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  type HocuspocusProviderConfiguration,
} from '@hocuspocus/provider';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutgoingMessage } from '@hocuspocus/server';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import {
  MemoryKapi,
  startTestServer,
  testKeys,
  type TestServer,
} from '../src/testing.js';
import type { ConnectionTimerScheduler } from '../src/server.js';
import { KapiError } from '../src/kapi.js';

const DOC_A = 'a'.repeat(32);
const DOC_B = 'b'.repeat(32);
const DOC_C = 'c'.repeat(32);
const VAULT_A = '1'.repeat(32);
const VAULT_B = '2'.repeat(32);
const USER_A = '3'.repeat(32);
const USER_B = '4'.repeat(32);

interface Client {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  closeEvents: number[];
  stateless: unknown[];
}

const running = new Set<TestServer>();

class ManualClock {
  private current: number;
  private nextTimerId = 0;
  private readonly timers = new Map<number, { deadline: number; callback: () => void }>();

  readonly now = () => this.current;
  readonly connectionTimerScheduler: ConnectionTimerScheduler = {
    set: (callback, delayMs) => {
      const id = ++this.nextTimerId;
      this.timers.set(id, { deadline: this.current + delayMs / 1_000, callback });
      return id;
    },
    clear: (timer) => {
      if (typeof timer === 'number') this.timers.delete(timer);
    },
  };

  constructor(initial: number) {
    this.current = initial;
  }

  advanceTo(next: number): void {
    if (next < this.current) throw new Error('manual clock cannot move backwards');
    this.current = next;
    while (true) {
      const due = Array.from(this.timers.entries())
        .filter(([, timer]) => timer.deadline <= this.current)
        .sort((left, right) => left[1].deadline - right[1].deadline || left[0] - right[0])[0];
      if (due === undefined) return;
      this.timers.delete(due[0]);
      due[1].callback();
    }
  }

  hasTimerAt(deadline: number): boolean {
    return Array.from(this.timers.values()).some((timer) => timer.deadline === deadline);
  }

  get pendingTimers(): number {
    return this.timers.size;
  }
}

afterEach(async () => {
  await Promise.all(Array.from(running, async (server) => server.stop()));
  running.clear();
});

function pass(
  keys: ReturnType<typeof testKeys>,
  doc: string,
  overrides: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  return keys.mintPass({
    sub: 'user-1',
    sid: 'session-1',
    doc,
    mode: 'edit',
    iat: now,
    exp: now + 60,
    ...overrides,
  });
}

async function openClient(
  url: string,
  name: string,
  token: string | (() => string) | (() => Promise<string>),
  options: {
    doc?: Y.Doc;
    websocketProvider?: HocuspocusProviderWebsocket;
    awareness?: boolean;
  } = {},
): Promise<Client> {
  const doc = options.doc ?? new Y.Doc();
  const closeEvents: number[] = [];
  const stateless: unknown[] = [];
  let provider!: HocuspocusProvider;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sync timeout for ${name}`)), 5_000);
    provider = new HocuspocusProvider({
      name,
      document: doc,
      token,
      ...(options.websocketProvider === undefined
        ? { url, WebSocketPolyfill: WebSocket, maxAttempts: 1 }
        : { websocketProvider: options.websocketProvider }),
      awareness: options.awareness === false ? null : undefined,
      onSynced: () => {
        clearTimeout(timer);
        resolve();
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`authentication failed: ${reason}`));
      },
      onClose: ({ event }) => closeEvents.push(event.code),
      onStateless: ({ payload }) => stateless.push(JSON.parse(payload) as unknown),
    } as HocuspocusProviderConfiguration);
    if (options.websocketProvider !== undefined) provider.attach();
  });

  return { doc, provider, closeEvents, stateless };
}

async function expectRejected(url: string, name: string, token: string): Promise<void> {
  const provider = await new Promise<HocuspocusProvider>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('authentication result timeout')), 3_000);
    let candidate!: HocuspocusProvider;
    candidate = new HocuspocusProvider({
      url,
      name,
      token,
      document: new Y.Doc(),
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => reject(new Error('invalid pass was accepted')),
      onAuthenticationFailed: () => {
        clearTimeout(timer);
        resolve(candidate);
      },
    } as HocuspocusProviderConfiguration);
  });
  provider.destroy();
}

async function waitFor(check: () => boolean, message: string, timeout = 4_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function textFromState(state: Uint8Array): string {
  const document = new Y.Doc();
  if (state.length > 0) Y.applyUpdate(document, state);
  const text = document.getText('content').toString();
  document.destroy();
  return text;
}

function holdNextStore(kapi: MemoryKapi) {
  let release!: () => void;
  let fail!: (error: Error) => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const observed = new Promise<void>((resolve) => { started = resolve; });
  const store = kapi.store.bind(kapi);
  const attempts = vi.spyOn(kapi, 'store').mockImplementationOnce(async (...args) => {
    started();
    await gate;
    await store(...args);
  });
  return { observed, release, fail, attempts };
}

async function setup(documents: string[], clock?: ManualClock) {
  const keys = testKeys();
  const kapi = new MemoryKapi([keys.jwk]);
  for (const document of documents) kapi.documents.set(document, new Uint8Array());
  const server = await startTestServer({
    kapi,
    keys,
    ...(clock === undefined ? {} : {
      now: clock.now,
      connectionTimerScheduler: clock.connectionTimerScheduler,
    }),
  });
  running.add(server);
  return { keys, kapi, server };
}

describe('sync server', () => {
  it.each([
    ["another user's uid", { user: { uid: USER_B, name: 'Forged' } }],
    ['a non-string uid', { user: { uid: 123 } }],
  ])('awareness with %s is dropped without interrupting document sync', async (_label, state) => {
    const { keys, server } = await setup([DOC_A]);
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    const seen: unknown[] = [];
    observer.provider.awareness!.on('change', () => {
      const remote = observer.provider.awareness!.getStates().get(sender.doc.clientID);
      if (remote !== undefined) seen.push(remote);
    });
    try {
      sender.provider.awareness!.setLocalState(state);
      sender.doc.getText('content').insert(0, 'after rejected awareness');
      await waitFor(() => observer.doc.getText('content').toString() === 'after rejected awareness',
        'document sync stalled after rejected awareness');
      expect(seen).toEqual([]);
      expect(sender.closeEvents).toEqual([]);
      sender.provider.awareness!.setLocalState({ user: { uid: USER_A }, cursor: { anchor: 2 } });
      await waitFor(() => observer.provider.awareness!.getStates().get(sender.doc.clientID)?.user?.uid === USER_A,
        'valid awareness after rejection was not relayed');
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it.each(['edit', 'read'] as const)('legacy awareness is stamped and labels come from people (%s)', async (mode) => {
    const { keys, kapi, server } = await setup([DOC_A]);
    // The observer consumes raw wire awareness, just like a legacy client.
    kapi.people.set(USER_A, 'Verified collaborator');
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, mode }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    try {
      let anchor = 0;
      for (const user of [{ name: 'Forged owner', color: '#123456' }, { uid: USER_A, name: 'Forged owner' }]) {
        anchor++;
        sender.provider.awareness!.setLocalState({ user, cursor: { anchor } });
        sender.doc.getText('content').insert(0, 'barrier');
        await waitFor(() => observer.provider.awareness!.getStates().get(sender.doc.clientID)?.cursor?.anchor === anchor,
          'legacy cursor was missing or its label was spoofed');
        expect(observer.provider.awareness!.getStates().get(sender.doc.clientID)?.user?.uid).toBe(USER_A);
        expect(observer.provider.awareness!.getStates().get(sender.doc.clientID)?.user?.name).toBe('Verified collaborator');
      }
      sender.provider.awareness!.setLocalState(null);
      await waitFor(() => !observer.provider.awareness!.getStates().has(sender.doc.clientID), 'removal was not relayed');
      expect(sender.closeEvents).toEqual([]);
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it('awareness in an owner-only vault keeps the device label and is still stamped', async () => {
    // R23: no people-list label (null) means the roster is the owner alone.
    const { keys, server } = await setup([DOC_A]);
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, sid: 'tablet' }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, sid: 'laptop' }));
    try {
      let anchor = 0;
      for (const [user, label] of [
        [{ name: 'My tablet', color: '#123456' }, 'My tablet'],
        [{ uid: USER_A, name: 'My renamed tablet', color: '#123456' }, 'My renamed tablet'],
      ] as const) {
        anchor++;
        sender.provider.awareness!.setLocalState({ user, cursor: { anchor } });
        await waitFor(() => observer.provider.awareness!.getStates().get(sender.doc.clientID)?.cursor?.anchor === anchor,
          'owner device cursor was not relayed');
        expect(observer.provider.awareness!.getStates().get(sender.doc.clientID)?.user).toEqual({
          uid: USER_A, name: label, color: '#123456',
        });
      }
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it("awareness from the owner of a shared vault uses the owner's people-list name", async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    kapi.people.set(USER_A, 'Verified owner');
    kapi.people.set(USER_B, 'Verified collaborator');
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    try {
      let anchor = 0;
      for (const user of [{ name: 'My tablet', color: '#123456' }, { uid: USER_A, name: 'My tablet', color: '#123456' }]) {
        anchor++;
        sender.provider.awareness!.setLocalState({ user, cursor: { anchor } });
        await waitFor(() => observer.provider.awareness!.getStates().get(sender.doc.clientID)?.cursor?.anchor === anchor,
          'shared-vault owner cursor was not relayed');
        expect(observer.provider.awareness!.getStates().get(sender.doc.clientID)?.user).toEqual({
          uid: USER_A, name: 'Verified owner', color: '#123456',
        });
      }
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it('awareness frames cost no Python call beyond admission and renewal, which refreshes the label', async () => {
    // R24: the verified identity and label are cached per connection.
    const { keys, kapi, server } = await setup([DOC_A]);
    kapi.people.set(USER_A, 'Name at admission');
    kapi.people.set(USER_B, 'Observer');
    let token = pass(keys, DOC_A, { sub: USER_A });
    const sender = await openClient(server.url, DOC_A, () => token);
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    const remote = () => observer.provider.awareness!.getStates().get(sender.doc.clientID);
    const frames = 25;
    const sendFrames = async (first: number) => {
      for (let anchor = first; anchor < first + frames; anchor++) {
        sender.provider.awareness!.setLocalState({ user: { uid: USER_A, name: 'Device' }, cursor: { anchor } });
      }
      await waitFor(() => remote()?.cursor?.anchor === first + frames - 1, 'awareness frames were not relayed');
    };
    try {
      const admitted = kapi.validations.length;
      expect(admitted).toBe(2);
      await sendFrames(1);
      expect(remote()?.user?.name).toBe('Name at admission');
      expect(kapi.validations).toHaveLength(admitted);

      kapi.people.set(USER_A, 'Name at renewal');
      token = pass(keys, DOC_A, { sub: USER_A });
      await sender.provider.sendToken();
      await waitFor(() => kapi.validations.length === admitted + 1, 'renewal was not validated');
      await sendFrames(1 + frames);
      await waitFor(() => remote()?.user?.name === 'Name at renewal', 'renewal did not refresh the label');
      expect(kapi.validations).toHaveLength(admitted + 1);
      expect(sender.closeEvents).toEqual([]);
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it.each(['edit', 'read'] as const)('awareness with own uid is relayed (%s connection)', async (mode) => {
    const { keys, kapi, server } = await setup([DOC_A]);
    kapi.people.set(USER_A, 'Verified sender');
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, mode }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    try {
      const state = { user: { uid: USER_A, name: 'Device', color: '#123456' }, cursor: { anchor: 3 } };
      sender.provider.awareness!.setLocalState(state);
      await waitFor(() => observer.provider.awareness!.getStates().get(sender.doc.clientID)?.cursor?.anchor === 3,
        'own awareness was not relayed');
      expect(observer.provider.awareness!.getStates().get(sender.doc.clientID)).toEqual({
        ...state, user: { ...state.user, name: 'Verified sender' },
      });
      sender.provider.awareness!.setLocalState(null);
      await waitFor(() => !observer.provider.awareness!.getStates().has(sender.doc.clientID),
        'null awareness removal was not relayed');
      expect(sender.closeEvents).toEqual([]);
    } finally {
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it('drops the entire awareness message when a later state has a forged uid', async () => {
    const { keys, server } = await setup([DOC_A]);
    const sender = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    const batchDoc = new Y.Doc();
    const batch = new Awareness(batchDoc);
    batch.states.clear();
    for (const [id, uid] of [[101, USER_A], [102, USER_B]] as const) {
      batch.states.set(id, { user: { uid }, batch: true });
      batch.meta.set(id, { clock: 1, lastUpdated: Date.now() });
    }
    const seen: unknown[] = [];
    observer.provider.awareness!.on('change', () => {
      seen.push(...Array.from(observer.provider.awareness!.getStates().values()).filter((state) => state.batch));
    });
    try {
      sender.provider.configuration.websocketProvider.send(new OutgoingMessage(sender.provider.effectiveName)
        .createAwarenessUpdateMessage(batch).toUint8Array());
      sender.doc.getText('content').insert(0, 'barrier');
      await waitFor(() => observer.doc.getText('content').toString() === 'barrier', 'batch blocked document sync');
      expect(seen).toEqual([]);
      expect(sender.closeEvents).toEqual([]);
    } finally {
      batch.destroy();
      batchDoc.destroy();
      sender.provider.destroy();
      observer.provider.destroy();
    }
  });

  it('rejects a forged, expired, wrong-document or wrong-audience pass', async () => {
    const { keys, server } = await setup([DOC_A]);
    const valid = pass(keys, DOC_A);
    const [header, payload, signature] = valid.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')),
      sub: 'attacker',
    })).toString('base64url');

    await expectRejected(server.url, DOC_A, `${header}.${forgedPayload}.${signature}`);
    await expectRejected(server.url, DOC_A, pass(keys, DOC_A, { exp: Math.floor(Date.now() / 1000) }));
    await expectRejected(server.url, DOC_A, pass(keys, DOC_B));
    await expectRejected(server.url, DOC_A, pass(keys, DOC_A, { aud: 'somewhere-else' }));
  });

  it('applies edits from an edit pass and stores them through Python', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));

    client.doc.getText('content').insert(0, 'saved through Python');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'server did not acknowledge edit');
    client.provider.destroy();
    await kapi.waitForStores(1);

    expect(kapi.text(DOC_A)).toBe('saved through Python');
    expect(kapi.stores.at(-1)?.editors).toEqual([
      { user_id: 'user-1', session_id: 'session-1' },
    ]);
  });

  it('retains and retries a document whose store fails', async () => {
    const keys = testKeys();
    let attempts = 0;
    let releaseRetry!: () => void;
    let retryStarted!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const retryObserved = new Promise<void>((resolve) => { retryStarted = resolve; });
    class FlakyKapi extends MemoryKapi {
      override async store(nodeId: string, state: Uint8Array, editors: Parameters<MemoryKapi['store']>[2]) {
        attempts += 1;
        if (attempts === 1) throw new Error('injected store failure');
        retryStarted();
        await retryGate;
        await super.store(nodeId, state, editors);
      }
    }
    const kapi = new FlakyKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));

    client.doc.getText('content').insert(0, 'survives a failed store');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not acknowledged');
    client.provider.destroy();
    await waitFor(() => attempts === 1, 'first store was not attempted');
    expect(server.isDocumentLoaded(DOC_A)).toBe(true);

    await Promise.race([
      retryObserved,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('store was not retried')), 2_500)),
    ]);
    expect(server.isDocumentLoaded(DOC_A)).toBe(true);
    releaseRetry();
    await kapi.waitForStores(1);
    expect(kapi.text(DOC_A)).toBe('survives a failed store');
  });

  it.each(['downgrade', 'remove', 'session'])('restore is denied at replacement commit after %s', async (_loss) => {
    const keys = testKeys();
    let revoked = false;
    class RevokingKapi extends MemoryKapi {
      override async store(
        nodeId: string, state: Uint8Array, editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
        restore?: { user_id: string; session_id: string },
      ) {
        if (restore !== undefined && revoked) throw new KapiError('restore denied', 403);
        await super.store(nodeId, state, editors, snapshot);
        if (snapshot === 'before-restore') revoked = true;
      }
    }
    const kapi = new RevokingKapi([keys.jwk]);
    const live = new Y.Doc();
    live.getText('content').insert(0, 'newer content');
    kapi.documents.set(DOC_A, Y.encodeStateAsUpdate(live));
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    try {
      await expect(server.replaceText(DOC_A, 'old version')).rejects.toThrow('403');
      expect(server.liveText(DOC_A)).toBe('newer content');
      expect(kapi.text(DOC_A)).toBe('newer content');
      expect(observer.doc.getText('content').toString()).toBe('newer content');
    } finally {
      observer.provider.destroy();
      live.destroy();
    }
  });

  it('snapshots the live text before a failed replacement store', async () => {
    const keys = testKeys();
    class RejectingKapi extends MemoryKapi {
      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        if (snapshot === undefined) {
          throw new Error('injected store failure');
        }
        await super.store(nodeId, state, editors, snapshot);
      }
    }
    const kapi = new RejectingKapi([keys.jwk]);
    const live = new Y.Doc();
    live.getText('content').insert(0, 'accepted edit B');
    kapi.documents.set(DOC_A, Y.encodeStateAsUpdate(live));
    const server = await startTestServer({ kapi, keys, shutdownStoreWaitMs: 25 });
    running.add(server);

    await expect(server.replaceText(DOC_A, 'replacement C')).rejects.toThrow('503');
    expect(kapi.stores).toHaveLength(1);
    expect(kapi.stores[0]?.snapshot).toBe('before-restore');
    expect(textFromState(kapi.stores[0]!.state)).toBe('accepted edit B');
    expect(kapi.text(DOC_A)).toBe('accepted edit B');
    expect(server.isDocumentLoaded(DOC_A)).toBe(true);
  });

  it('does not apply the diff when the flagged before-restore store fails', async () => {
    const keys = testKeys();
    class RejectingSnapshotKapi extends MemoryKapi {
      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        if (snapshot === 'before-restore') throw new Error('injected snapshot failure');
        await super.store(nodeId, state, editors, snapshot);
      }
    }
    const kapi = new RejectingSnapshotKapi([keys.jwk]);
    const live = new Y.Doc();
    live.getText('content').insert(0, 'accepted edit B');
    kapi.documents.set(DOC_A, Y.encodeStateAsUpdate(live));
    const server = await startTestServer({ kapi, keys });
    running.add(server);

    await expect(server.replaceText(DOC_A, 'replacement C')).rejects.toThrow('503');
    expect(server.liveText(DOC_A)).toBe('accepted edit B');
    expect(kapi.text(DOC_A)).toBe('accepted edit B');
    expect(kapi.stores).toHaveLength(0);
  });

  it('keeps the flagged before-image when its successful response is lost', async () => {
    const keys = testKeys();
    class LostResponseKapi extends MemoryKapi {
      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        await super.store(nodeId, state, editors, snapshot);
        if (snapshot === 'before-restore') throw new Error('injected lost response');
      }
    }
    const kapi = new LostResponseKapi([keys.jwk]);
    const live = new Y.Doc();
    live.getText('content').insert(0, 'accepted edit B');
    kapi.documents.set(DOC_A, Y.encodeStateAsUpdate(live));
    const server = await startTestServer({ kapi, keys });
    running.add(server);

    await expect(server.replaceText(DOC_A, 'replacement C')).rejects.toThrow('503');
    expect(kapi.stores).toHaveLength(1);
    expect(kapi.stores[0]?.snapshot).toBe('before-restore');
    expect(textFromState(kapi.stores[0]!.state)).toBe('accepted edit B');
    expect(kapi.text(DOC_A)).toBe('accepted edit B');
    expect(server.liveText(DOC_A)).toBe('accepted edit B');
  });

  it('repeats a stalled before-image store when a live edit arrives', async () => {
    const keys = testKeys();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstObserved = new Promise<void>((resolve) => { firstStarted = resolve; });
    class InterleavedEditKapi extends MemoryKapi {
      private stallBeforeRestore = true;

      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        if (snapshot === undefined && textFromState(state) === 'replacement C') {
          throw new Error('injected replacement store failure');
        }
        await super.store(nodeId, state, editors, snapshot);
        if (snapshot === 'before-restore' && this.stallBeforeRestore) {
          this.stallBeforeRestore = false;
          firstStarted();
          await firstGate;
        }
      }
    }
    const kapi = new InterleavedEditKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys, shutdownStoreWaitMs: 25 });
    running.add(server);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'accepted edit A');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit A was not relayed');
    await expect(server.flush(DOC_A)).resolves.toEqual({ text: 'accepted edit A' });

    const replacement = server.replaceText(DOC_A, 'replacement C');
    await firstObserved;
    client.doc.getText('content').insert('accepted edit A'.length, ' and B');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit B was not relayed');
    expect(server.liveText(DOC_A)).toBe('accepted edit A and B');
    releaseFirst();

    await expect(replacement).rejects.toThrow('503');
    const beforeRestoreStores = kapi.stores.filter(
      (store) => store.snapshot === 'before-restore',
    );
    expect(beforeRestoreStores).toHaveLength(2);
    expect(textFromState(beforeRestoreStores[0]!.state)).toBe('accepted edit A');
    expect(textFromState(beforeRestoreStores[1]!.state)).toBe('accepted edit A and B');
    expect(kapi.text(DOC_A)).toBe('accepted edit A and B');
    client.provider.destroy();
  });

  it('repeats a stalled before-image store when a live deletion arrives', async () => {
    const keys = testKeys();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstObserved = new Promise<void>((resolve) => { firstStarted = resolve; });
    class InterleavedDeletionKapi extends MemoryKapi {
      private stallBeforeRestore = true;

      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        if (snapshot === undefined && textFromState(state) === 'replacement C') {
          throw new Error('injected replacement store failure');
        }
        await super.store(nodeId, state, editors, snapshot);
        if (snapshot === 'before-restore' && this.stallBeforeRestore) {
          this.stallBeforeRestore = false;
          firstStarted();
          await firstGate;
        }
      }
    }
    const kapi = new InterleavedDeletionKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys, shutdownStoreWaitMs: 25 });
    running.add(server);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'accepted edit A');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit A was not relayed');
    await expect(server.flush(DOC_A)).resolves.toEqual({ text: 'accepted edit A' });

    const replacement = server.replaceText(DOC_A, 'replacement C');
    await firstObserved;
    client.doc.getText('content').delete(0, 'accepted '.length);
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'deletion was not relayed');
    expect(server.liveText(DOC_A)).toBe('edit A');
    releaseFirst();

    await expect(replacement).rejects.toThrow('503');
    const beforeRestoreStores = kapi.stores.filter(
      (store) => store.snapshot === 'before-restore',
    );
    expect(beforeRestoreStores).toHaveLength(2);
    expect(textFromState(beforeRestoreStores[0]!.state)).toBe('accepted edit A');
    expect(textFromState(beforeRestoreStores[1]!.state)).toBe('edit A');
    expect(kapi.text(DOC_A)).toBe('edit A');
    expect(server.liveText(DOC_A)).toBe('edit A');

    const beforeDeletion = new Y.Doc();
    const afterDeletion = new Y.Doc();
    Y.applyUpdate(beforeDeletion, beforeRestoreStores[0]!.state);
    Y.applyUpdate(afterDeletion, beforeRestoreStores[1]!.state);
    expect(Y.encodeStateVector(afterDeletion)).toEqual(Y.encodeStateVector(beforeDeletion));
    expect(Y.equalSnapshots(Y.snapshot(afterDeletion), Y.snapshot(beforeDeletion))).toBe(false);
    beforeDeletion.destroy();
    afterDeletion.destroy();
    client.provider.destroy();
  });

  it('flush stores the serialized live document and returns its text', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'durable before restore');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not relayed');

    await expect(server.flush(DOC_A)).resolves.toEqual({
      text: 'durable before restore',
    });
    expect(kapi.text(DOC_A)).toBe('durable before restore');
    client.provider.destroy();
  });

  it('Leave flush stores acknowledged edits without loading cold notes or storing clean ones', async () => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B, DOC_C]);
    const a = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const b = await openClient(server.url, DOC_B, pass(keys, DOC_B));
    try {
      a.doc.getText('content').insert(0, 'accepted edit A');
      await waitFor(() => !a.provider.hasUnsyncedChanges, 'edit A was not acknowledged');
      expect(server.isDocumentLoaded(DOC_B)).toBe(true);
      expect(kapi.text(DOC_A)).toBe('');
      const loadsBefore = [...kapi.loads];
      const storesBefore = kapi.stores.length;
      await server.flushDirty([DOC_A, DOC_B, DOC_C, DOC_A]);
      expect(kapi.text(DOC_A)).toBe('accepted edit A');
      expect(kapi.loads).toEqual(loadsBefore);
      expect(kapi.stores.slice(storesBefore).map((s) => s.nodeId)).toEqual([DOC_A]);
      expect(server.isDocumentLoaded(DOC_C)).toBe(false);
      expect(server.directConnectionCount(DOC_A)).toBe(0);
    } finally {
      a.provider.destroy();
      b.provider.destroy();
    }
  });

  it('Leave flush waits for an in-flight store and includes a deletion during that store', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const first = holdNextStore(kapi);
    try {
      client.doc.getText('content').insert(0, 'abc');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'insert was not acknowledged');
      await first.observed; // The ordinary debounced store owns the save mutex.
      const queued = vi.spyOn(server.loadedDocument(DOC_A)!.saveMutex, 'runExclusive');
      let settled = false;
      const flush = server.flushDirty([DOC_A]).finally(() => { settled = true; });
      await waitFor(() => queued.mock.calls.length > 0 || settled, 'flush never entered the save queue');
      expect(settled).toBe(false);
      client.doc.getText('content').delete(1, 1);
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'deletion was not acknowledged');
      expect(server.liveText(DOC_A)).toBe('ac');
      expect(settled).toBe(false);
      expect(first.attempts).toHaveBeenCalledTimes(1);
      first.release();
      await flush;
      expect(kapi.stores.map((s) => textFromState(s.state))).toEqual(['abc', 'ac']);
      expect(kapi.text(DOC_A)).toBe('ac');
    } finally {
      first.release();
      client.provider.destroy();
    }
  });

  it('Leave flush persists an editorless deletion during a preceding ordinary store', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const first = holdNextStore(kapi);
    try {
      client.doc.getText('content').insert(0, 'abc');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'insert was not acknowledged');
      await first.observed;
      const document = server.loadedDocument(DOC_A)!;
      const queued = vi.spyOn(document.saveMutex, 'runExclusive');
      let settled = false;
      const flush = server.flushDirty([DOC_A]).finally(() => { settled = true; });
      await waitFor(() => queued.mock.calls.length > 0 || settled, 'flush never entered the save queue');
      expect(settled).toBe(false);

      const before = Y.snapshot(document);
      document.getText('content').delete(1, 1);
      const after = Y.snapshot(document);
      expect(after.sv).toEqual(before.sv);
      expect(Y.equalSnapshots(after, before)).toBe(false);
      expect(first.attempts).toHaveBeenCalledTimes(1);
      first.release();
      await flush;
      expect(kapi.text(DOC_A)).toBe('ac');
      expect(kapi.stores.map((s) => textFromState(s.state))).toEqual(['abc', 'ac']);
      expect(kapi.stores[1]!.editors).toEqual([]);
    } finally {
      first.release();
      client.provider.destroy();
    }
  });

  it.each(['succeeds', 'fails'])(
    'Leave flush waits for a preceding single-note store that %s without newer edits',
    async (outcome) => {
      const { kapi, server } = await setup([DOC_A]);
      const first = holdNextStore(kapi);
      const single = server.flush(DOC_A);
      try {
        await first.observed;
        const queued = vi.spyOn(server.loadedDocument(DOC_A)!.saveMutex, 'runExclusive');
        const flush = server.flushDirty([DOC_A]);
        await waitFor(() => queued.mock.calls.length > 0, 'flush never entered the save queue');
        if (outcome === 'succeeds') {
          first.release();
          await Promise.all([single, flush]);
          expect(kapi.stores).toHaveLength(1);
        } else {
          first.fail(new Error('injected store failure'));
          await Promise.all([expect(single).rejects.toThrow('503'), expect(flush).rejects.toThrow('503')]);
          expect(server.shutdownState().pendingStores).toBe(1);
          expect(kapi.stores).toHaveLength(0);
          await server.flushDirty([DOC_A]);
          expect(kapi.stores).toHaveLength(1);
        }
      } finally {
        first.release();
      }
    },
  );

  it('Leave flush repeats its store for a deletion without a newer editor version', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const first = holdNextStore(kapi);
    try {
      client.doc.getText('content').insert(0, 'abc');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'insert was not acknowledged');
      const flush = server.flushDirty([DOC_A]);
      await first.observed;
      const document = server.loadedDocument(DOC_A)!;
      const before = Y.snapshot(document);
      // A local transaction has no editor context. Only the delete set changes.
      document.getText('content').delete(1, 1);
      expect(Y.snapshot(document).sv).toEqual(before.sv);
      expect(Y.equalSnapshots(Y.snapshot(document), before)).toBe(false);
      first.release();
      await flush;
      expect(kapi.text(DOC_A)).toBe('ac');
      expect(kapi.stores.map((s) => s.editors)).toEqual([
        [{ user_id: 'user-1', session_id: 'session-1' }], [],
      ]);
    } finally {
      first.release();
      client.provider.destroy();
    }
  });

  it('Leave flush rechecks initially clean notes after waiting for other stores', async () => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B]);
    const a = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const b = await openClient(server.url, DOC_B, pass(keys, DOC_B));
    const first = holdNextStore(kapi);
    try {
      a.doc.getText('content').insert(0, 'accepted edit A');
      await waitFor(() => !a.provider.hasUnsyncedChanges, 'edit A was not acknowledged');
      const flush = server.flushDirty([DOC_B, DOC_A]);
      await first.observed;
      b.doc.getText('content').insert(0, 'accepted edit B');
      await waitFor(() => !b.provider.hasUnsyncedChanges, 'edit B was not acknowledged');
      first.release();
      await flush;
      expect(kapi.text(DOC_A)).toBe('accepted edit A');
      expect(kapi.text(DOC_B)).toBe('accepted edit B');
    } finally {
      first.release();
      a.provider.destroy();
      b.provider.destroy();
    }
  });

  it('Leave flush retries a failed store after the last provider disconnects', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const attempts = vi.spyOn(kapi, 'store').mockRejectedValue(new Error('injected store failure'));
    try {
      client.doc.getText('content').insert(0, 'accepted edit A');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit A was not acknowledged');
      client.provider.destroy();
      await waitFor(() => attempts.mock.calls.length === 1, 'disconnect did not attempt a store');
      await expect(server.flushDirty([DOC_A])).rejects.toThrow('503');
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(server.shutdownState()).toEqual({ pendingStores: 1, trackedTimers: 1, loadedDocuments: 1 });
      expect(kapi.text(DOC_A)).toBe('');
    } finally {
      attempts.mockRestore();
    }
    await kapi.waitForStores(1);
    expect(kapi.text(DOC_A)).toBe('accepted edit A');
    await waitFor(() => !server.isDocumentLoaded(DOC_A), 'recovered document did not unload');
    expect(server.shutdownState()).toEqual({ pendingStores: 0, trackedTimers: 0, loadedDocuments: 0 });
  });

  it("Leave flush cannot consume an unrelated document's dirty state", async () => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B]);
    const a = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const b = await openClient(server.url, DOC_B, pass(keys, DOC_B));
    try {
      a.doc.getText('content').insert(0, 'accepted edit A');
      b.doc.getText('content').insert(0, 'accepted edit B');
      await waitFor(() => !a.provider.hasUnsyncedChanges && !b.provider.hasUnsyncedChanges,
        'edits were not acknowledged');
      const storesBefore = kapi.stores.length;
      await server.flushDirty([DOC_A]);
      expect(kapi.stores.slice(storesBefore).map((s) => s.nodeId)).toEqual([DOC_A]);
      expect(kapi.text(DOC_B)).toBe('');
      await waitFor(() => kapi.text(DOC_B) === 'accepted edit B', 'ordinary store missed B');
      expect(kapi.stores.find((s) => s.nodeId === DOC_B)?.editors).toEqual([
        { user_id: 'user-1', session_id: 'session-1' },
      ]);
    } finally {
      a.provider.destroy();
      b.provider.destroy();
    }
  });

  it('Leave flush returns 503 at the request deadline while retaining a stalled store', async () => {
    const server = await startTestServer({ kapiTimeoutMs: 100 });
    running.add(server);
    const { keys, kapi } = server;
    kapi.documents.set(DOC_A, new Uint8Array());
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const first = holdNextStore(kapi);
    try {
      client.doc.getText('content').insert(0, 'abc');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'insert was not acknowledged');
      const failure = expect(server.flushDirty([DOC_A])).rejects.toThrow('503');
      await first.observed;
      await failure;
      expect(server.shutdownState().pendingStores).toBe(1);
      expect(kapi.text(DOC_A)).toBe('');
      first.release();
      await kapi.waitForStores(1);
      expect(kapi.text(DOC_A)).toBe('abc');
    } finally {
      first.release();
      client.provider.destroy();
    }
  });

  it('Leave flush fails if shutdown begins during a store', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    const first = holdNextStore(kapi);
    try {
      client.doc.getText('content').insert(0, 'abc');
      await waitFor(() => !client.provider.hasUnsyncedChanges, 'insert was not acknowledged');
      const flush = expect(server.flushDirty([DOC_A])).rejects.toThrow('503');
      await first.observed;
      const stopping = server.stop();
      first.release();
      await Promise.all([flush, stopping]);
      expect(kapi.text(DOC_A)).toBe('abc');
    } finally {
      first.release();
      client.provider.destroy();
    }
  });

  it('serializes each before-image store, diff, and replacement store', async () => {
    const keys = testKeys();
    let attempts = 0;
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstObserved = new Promise<void>((resolve) => { firstStarted = resolve; });
    class OverlapKapi extends MemoryKapi {
      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
        snapshot?: Parameters<MemoryKapi['store']>[3],
      ) {
        attempts += 1;
        if (attempts === 1) {
          firstStarted();
          await firstGate;
        }
        await super.store(nodeId, state, editors, snapshot);
      }
    }
    const kapi = new OverlapKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'initial editor update');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'initial edit was not acknowledged');

    const firstReplacement = server.replaceText(DOC_A, 'first replacement');
    await firstObserved;
    const secondReplacement = server.replaceText(DOC_A, 'second replacement');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(attempts).toBe(1);
    expect(client.doc.getText('content').toString()).toBe('initial editor update');

    releaseFirst();
    await expect(Promise.all([firstReplacement, secondReplacement])).resolves.toEqual([
      { previous_text: 'initial editor update' },
      { previous_text: 'first replacement' },
    ]);

    expect(attempts).toBe(6);
    expect(kapi.stores.map((store) => store.snapshot)).toEqual([
      'before-restore', undefined, undefined, 'before-restore', undefined, undefined,
    ]);
    expect(kapi.stores[0]?.editors).toEqual([
      { user_id: 'user-1', session_id: 'session-1' },
    ]);
    expect(client.doc.getText('content').toString()).toBe('second replacement');
    client.provider.destroy();
  });

  it('never applies or stores an update from a read-only pass, and still relays its awareness', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    kapi.validatePassImpl = async (validation) => (
      validation.sub === 'reader' ? 'read' : validation.mode
    );
    const editor = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'editor', sid: 'editor-session',
    }));
    const reader = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'reader', sid: 'reader-session', mode: 'edit',
    }));

    reader.provider.awareness?.setLocalStateField('user', { uid: 'reader' });
    reader.provider.awareness?.setLocalStateField('cursor', { anchor: 3 });
    await waitFor(
      () => Array.from(editor.provider.awareness?.getStates().values() ?? [])
        .some((state) => state.cursor?.anchor === 3),
      'read-only awareness was not relayed',
    );
    reader.doc.getText('content').insert(0, 'forbidden');
    reader.provider.awareness?.setLocalStateField('syncBarrier', 'read-only-update-processed');
    await waitFor(
      () => Array.from(editor.provider.awareness?.getStates().values() ?? [])
        .some((state) => state.syncBarrier === 'read-only-update-processed'),
      'read-only update barrier was not relayed',
    );

    expect(editor.doc.getText('content').toString()).toBe('');
    expect(kapi.stores).toHaveLength(0);
    reader.provider.destroy();
    editor.provider.destroy();
  });

  it('closes the connection with 4408 when the pass expires without renewal', async () => {
    const clock = new ManualClock(10_000);
    const { keys, server } = await setup([DOC_A], clock);
    const now = clock.now();
    const client = await openClient(
      server.url,
      DOC_A,
      pass(keys, DOC_A, { iat: now, exp: now + 30 }),
    );

    clock.advanceTo(now + 30);
    await waitFor(() => client.closeEvents.includes(4408), 'connection did not expire', 3_000);
    client.provider.destroy();
  });

  it('does not drain queued edits when a pass expires during document load', async () => {
    const keys = testKeys();
    const clock = new ManualClock(20_000);
    let releaseLoad!: () => void;
    let loadStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const loadObserved = new Promise<void>((resolve) => { loadStarted = resolve; });
    class WaitingKapi extends MemoryKapi {
      override async load(nodeId: string): Promise<Uint8Array | null> {
        loadStarted();
        await loadGate;
        return super.load(nodeId);
      }
    }
    const kapi = new WaitingKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({
      kapi,
      keys,
      now: clock.now,
      connectionTimerScheduler: clock.connectionTimerScheduler,
    });
    running.add(server);
    const now = clock.now();
    const document = new Y.Doc();
    document.getText('content').insert(0, 'queued after authentication');

    const providerOutcome = new Promise<HocuspocusProvider>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('expired load was not rejected')), 3_000);
      let candidate!: HocuspocusProvider;
      candidate = new HocuspocusProvider({
        url: server.url,
        name: DOC_A,
        token: pass(keys, DOC_A, { iat: now, exp: now + 30 }),
        document,
        awareness: null,
        WebSocketPolyfill: WebSocket,
        maxAttempts: 1,
        onSynced: () => reject(new Error('expired queued edit was accepted')),
        onAuthenticationFailed: () => {
          clearTimeout(timer);
          resolve(candidate);
        },
      } as HocuspocusProviderConfiguration);
    });
    await loadObserved;
    clock.advanceTo(now + 30);
    releaseLoad();
    const provider = await providerOutcome;
    provider.destroy();

    expect(kapi.text(DOC_A)).toBe('');
    expect(kapi.stores).toHaveLength(0);
  });

  it.each([
    ['session', 'pending-session', 'kicks an authenticated connection while its document is still loading'],
    ['user_root', `${USER_A}:${VAULT_A}`, 'canonical root kick revokes a pending admission'],
    ['user_vault', `${USER_A}:${VAULT_A}`, 'legacy vault alias revokes a pending admission'],
  ] as const)('%s: %s — %s', async (kind, target, _description) => {
    const keys = testKeys();
    let releaseLoad!: () => void;
    let loadStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const loadObserved = new Promise<void>((resolve) => { loadStarted = resolve; });
    class WaitingKapi extends MemoryKapi {
      override async load(nodeId: string): Promise<Uint8Array | null> {
        loadStarted();
        await loadGate;
        return super.load(nodeId);
      }
    }
    const kapi = new WaitingKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const queued = new Y.Doc();
    queued.getText('content').insert(0, 'must never be applied');
    const closeEvents: number[] = [];
    const stateless: unknown[] = [];
    let synced = false;
    const provider = new HocuspocusProvider({
      url: server.url,
      name: DOC_A,
      token: pass(keys, DOC_A, { sub: USER_A, sid: 'pending-session' }),
      document: queued,
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => { synced = true; },
      onClose: ({ event }) => closeEvents.push(event.code),
      onStateless: ({ payload }) => stateless.push(JSON.parse(payload) as unknown),
    } as HocuspocusProviderConfiguration);

    await loadObserved;
    try {
      await expect(server.kick(kind, target)).resolves.toEqual({ closed: 1 });
      await waitFor(() => closeEvents.includes(4403), 'pending connection was not closed while load was blocked', 4_500);
    } finally {
      releaseLoad();
      provider.destroy();
    }
    await waitFor(() => closeEvents.includes(4403), 'pending connection was not closed');

    expect(stateless).toContainEqual({
      type: 'akashic-close', code: 4403, reason: 'access-revoked',
    });
    expect(synced).toBe(false);
    expect(kapi.text(DOC_A)).toBe('');
    expect(kapi.stores).toHaveLength(0);
    provider.destroy();
  });

  it('cancels a pending multiplexed admission without closing other vaults or load waiters', async () => {
    const keys = testKeys();
    let releaseLoad!: () => void;
    let loadStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const started = new Promise<void>((resolve) => { loadStarted = resolve; });
    class WaitingKapi extends MemoryKapi {
      override async load(nodeId: string) {
        if (nodeId === DOC_A) { loadStarted(); await gate; }
        return super.load(nodeId);
      }
    }
    const kapi = new WaitingKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    kapi.documents.set(DOC_B, new Uint8Array());
    kapi.vaults.set(DOC_B, VAULT_B);
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const socket = new HocuspocusProviderWebsocket({ url: server.url, WebSocketPolyfill: WebSocket, maxAttempts: 1 });
    const other = await openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: USER_A }), { websocketProvider: socket });
    const closes: unknown[] = [];
    const pending = new HocuspocusProvider({
      websocketProvider: socket, name: DOC_A, document: new Y.Doc(), awareness: null,
      token: pass(keys, DOC_A, { sub: USER_A }),
      onStateless: ({ payload }) => closes.push(JSON.parse(payload) as unknown),
    });
    pending.attach();
    await started;
    const waiter = openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    try {
      const kickedAt = Date.now();
      await expect(server.kick('user_root', `${USER_A}:${VAULT_A}`)).resolves.toEqual({ closed: 1 });
      await waitFor(() => closes.some((value) => (value as { code: number }).code === 4403), 'pending route did not close');
      expect(Date.now() - kickedAt).toBeLessThan(5_000);
      await expect(server.kick('user_root', `${USER_A}:${VAULT_A}`)).resolves.toEqual({ closed: 0 });
      other.doc.getText('content').insert(0, 'other vault still works');
      await waitFor(() => !other.provider.hasUnsyncedChanges, 'other vault was disconnected');
      expect(other.closeEvents).toEqual([]);
      expect(server.liveText(DOC_B)).toBe('other vault still works');
      pending.document.getText('content').insert(0, 'revoked update');
      releaseLoad();
      const observer = await waiter;
      expect(observer.doc.getText('content').toString()).toBe('');
      observer.provider.destroy();
      expect(server.liveText(DOC_A)).not.toBe('revoked update');
    } finally {
      releaseLoad();
      (await waiter).provider.destroy();
      pending.destroy();
      other.provider.destroy();
      socket.destroy();
    }
  });

  it('keeps the connection when a renewed pass arrives before expiry', async () => {
    const clock = new ManualClock(30_000);
    const { keys, server } = await setup([DOC_A], clock);
    const now = clock.now();
    let token = pass(keys, DOC_A, { iat: now, exp: now + 30 });
    const client = await openClient(server.url, DOC_A, () => token);
    token = pass(keys, DOC_A, { iat: now, exp: now + 60 });
    await client.provider.sendToken();
    await waitFor(() => clock.hasTimerAt(now + 60), 'renewed expiry was not scheduled');

    clock.advanceTo(now + 30);
    expect(client.closeEvents).not.toContain(4408);
    expect(client.provider.isAuthenticated).toBe(true);

    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'observer', sid: 'observer-session', iat: now + 30, exp: now + 60,
    }));
    client.doc.getText('content').insert(0, 'allowed');
    await waitFor(
      () => observer.doc.getText('content').toString() === 'allowed',
      'allowed edit was not relayed',
    );

    token = pass(keys, DOC_A, { iat: now + 30, exp: now + 60, mode: 'read' });
    await client.provider.sendToken();
    client.doc.getText('content').insert(client.doc.getText('content').length, ' forbidden');
    client.provider.awareness?.setLocalStateField('user', { uid: 'user-1' });
    client.provider.awareness?.setLocalStateField('syncBarrier', 'downgrade-processed');
    await waitFor(
      () => Array.from(observer.provider.awareness?.getStates().values() ?? [])
        .some((state) => state.syncBarrier === 'downgrade-processed'),
      'downgrade barrier was not relayed',
    );
    expect(observer.doc.getText('content').toString()).toBe('allowed');
    client.provider.destroy();
    observer.provider.destroy();
    await server.kapi.waitForStores(1);
    expect(server.kapi.text(DOC_A)).toBe('allowed');
  });

  it('a connection tagged with the parent closes at renewal once validation names the nested root', async () => {
    const clock = new ManualClock(34_000);
    const { keys, server, kapi } = await setup([DOC_A], clock);
    kapi.vaults.set(DOC_A, VAULT_A);
    const token = pass(keys, DOC_A, { sub: USER_A, iat: clock.now(), exp: clock.now() + 300 });
    const parent = await openClient(server.url, DOC_A, token);
    parent.doc.getText('content').insert(0, 'before split');
    kapi.vaults.set(DOC_A, VAULT_B);
    await parent.provider.sendToken();
    await waitFor(() => parent.closeEvents.includes(4408), 'root mismatch did not close at renewal');
    parent.provider.destroy();
    const nested = await openClient(server.url, DOC_A, token);
    try {
      expect(await server.kick('user_root', `${USER_A}:${VAULT_A}`)).toEqual({ closed: 0 });
      expect(nested.doc.getText('content').toString()).toBe('before split');
      expect(await server.kick('user_root', `${USER_A}:${VAULT_B}`)).toEqual({ closed: 1 });
      await waitFor(() => nested.closeEvents.includes(4403), 'reconnected socket did not carry nested tag');
    } finally {
      nested.provider.destroy();
    }
  });

  it.each([
    ['sub', { sub: 'other-user' }],
    ['sid', { sid: 'other-session' }],
    ['doc', { doc: DOC_B }],
  ])('rejects renewal that changes %s', async (_field, changed) => {
    const clock = new ManualClock(35_000);
    const { keys, server } = await setup([DOC_A, DOC_B], clock);
    const now = clock.now();
    let renewed = pass(keys, DOC_A, { iat: now, exp: now + 60 });
    const client = await openClient(server.url, DOC_A, () => renewed);
    renewed = pass(keys, DOC_A, {
      iat: now,
      exp: now + 90,
      ...changed,
    });

    await client.provider.sendToken();
    await waitFor(
      () => client.closeEvents.includes(4408),
      `identity-changing ${_field} renewal was not closed`,
    );
    client.provider.destroy();
  });

  it('never upgrades a read-only connection through renewal', async () => {
    const clock = new ManualClock(36_000);
    const { keys, kapi, server } = await setup([DOC_A], clock);
    const now = clock.now();
    let renewed = pass(keys, DOC_A, {
      sub: 'reader', sid: 'reader-session', mode: 'read', iat: now, exp: now + 60,
    });
    const reader = await openClient(server.url, DOC_A, () => renewed);
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, {
      sub: 'observer', sid: 'observer-session', iat: now, exp: now + 90,
    }));
    renewed = pass(keys, DOC_A, {
      sub: 'reader', sid: 'reader-session', mode: 'edit', iat: now, exp: now + 90,
    });

    await reader.provider.sendToken();
    reader.doc.getText('content').insert(0, 'forbidden upgrade');
    reader.provider.awareness?.setLocalStateField('user', { uid: 'reader' });
    reader.provider.awareness?.setLocalStateField('syncBarrier', 'upgrade-processed');
    await waitFor(
      () => Array.from(observer.provider.awareness?.getStates().values() ?? [])
        .some((state) => state.syncBarrier === 'upgrade-processed'),
      'read-only renewal barrier was not relayed',
    );

    expect(observer.doc.getText('content').toString()).toBe('');
    expect(kapi.stores).toHaveLength(0);
    reader.provider.destroy();
    observer.provider.destroy();
  });

  it('closes renewal after Python reports the pass session revoked', async () => {
    const clock = new ManualClock(37_000);
    const { keys, kapi, server } = await setup([DOC_A], clock);
    const now = clock.now();
    let revoked = false;
    kapi.validatePassImpl = async (validation) => {
      if (revoked) throw new KapiError('revoked', 403);
      return validation.mode;
    };
    let renewed = pass(keys, DOC_A, { iat: now, exp: now + 60 });
    const client = await openClient(server.url, DOC_A, () => renewed);
    revoked = true;
    renewed = pass(keys, DOC_A, { iat: now, exp: now + 90 });

    await client.provider.sendToken();
    await waitFor(
      () => client.closeEvents.includes(4403),
      'revoked renewal was not closed',
    );
    client.provider.destroy();
  });

  it("user_root kick closes the user's connections in that root only", async () => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B, DOC_C]);
    kapi.vaults.set(DOC_C, VAULT_B);
    const clients = await Promise.all([
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, sid: 's1' })),
      openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: USER_A, sid: 's2' })),
      openClient(server.url, DOC_C, pass(keys, DOC_C, { sub: USER_A, sid: 's3' })),
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B, sid: 's4' })),
    ]);
    await expect(server.kick('user_root', `${USER_A}:${VAULT_A}`)).resolves.toEqual({ closed: 2 });
    await waitFor(() => clients.slice(0, 2).every((client) => client.closeEvents.includes(4403)), 'vault kick did not close');
    for (const client of clients.slice(0, 2)) {
      expect(client.stateless).toContainEqual({ type: 'akashic-close', code: 4403, reason: 'access-revoked' });
    }
    for (const client of clients.slice(2)) {
      expect(client.closeEvents).toEqual([]);
      expect(client.stateless).toEqual([]);
    }
    for (const client of clients) client.provider.destroy();
  });

  it("user_root kick leaves the user's other root connected and admissible", async () => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B]);
    kapi.vaults.set(DOC_B, VAULT_B);
    const websocketProvider = new HocuspocusProviderWebsocket({ url: server.url, WebSocketPolyfill: WebSocket, maxAttempts: 1 });
    const kicked = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A }), { websocketProvider });
    const survivor = await openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: USER_A }), { websocketProvider });
    kapi.validatePassImpl = async (validation) => validation.doc === DOC_A ? 'read' : validation.mode;
    await expect(server.kick('user_root', `${USER_A}:${VAULT_A}`)).resolves.toEqual({ closed: 1 });
    await waitFor(() => kicked.stateless.length === 1, 'multiplexed vault kick did not close');
    const freshOther = await openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: USER_A }));
    const freshRead = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, mode: 'read' }));
    survivor.doc.getText('content').insert(0, 'other vault still editable');
    await waitFor(() => freshOther.doc.getText('content').toString() === 'other vault still editable', 'other vault stopped syncing');
    expect(survivor.closeEvents).toEqual([]);
    expect(survivor.stateless).toEqual([]);
    expect(freshRead.provider.isAuthenticated).toBe(true);
    for (const client of [kicked, survivor, freshOther, freshRead]) client.provider.destroy();
    websocketProvider.destroy();
  });

  it('downgraded edit pass reconnects read-only', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const oldEditPass = pass(keys, DOC_A, { sub: USER_A });
    const editor = await openClient(server.url, DOC_A, oldEditPass);
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    kapi.validatePassImpl = async (validation) => validation.sub === USER_A ? 'read' : validation.mode;
    await server.kick('user_root', `${USER_A}:${VAULT_A}`);
    await waitFor(() => editor.closeEvents.includes(4403), 'downgrade did not close');
    editor.provider.destroy();
    const reader = await openClient(server.url, DOC_A, oldEditPass);
    reader.doc.getText('content').insert(0, 'forbidden after downgrade');
    reader.provider.awareness?.setLocalStateField('user', { uid: USER_A });
    reader.provider.awareness?.setLocalStateField('syncBarrier', 'downgraded');
    await waitFor(() => Array.from(observer.provider.awareness?.getStates().values() ?? [])
      .some((state) => state.syncBarrier === 'downgraded'), 'read-only barrier was not relayed');
    expect(observer.doc.getText('content').toString()).toBe('');
    expect(kapi.stores).toHaveLength(0);
    reader.provider.destroy();
    observer.provider.destroy();
  });

  it('upgraded read-only connection reconnects with an editable pass', async () => {
    const { keys, server } = await setup([DOC_A]);
    const reader = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, mode: 'read' }));
    const observer = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_B }));
    await server.kick('user_root', `${USER_A}:${VAULT_A}`);
    await waitFor(() => reader.closeEvents.includes(4403), 'upgrade did not close');
    reader.provider.destroy();
    const editor = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A }));
    editor.doc.getText('content').insert(0, 'allowed after upgrade');
    await waitFor(() => observer.doc.getText('content').toString() === 'allowed after upgrade', 'upgraded edit was not relayed');
    editor.provider.destroy();
    observer.provider.destroy();
  });

  it.each([DOC_A, DOC_B])('user_root kick handles in-flight validation for %s without denying fresh passes', async (doc) => {
    const { keys, kapi, server } = await setup([DOC_A, DOC_B]);
    kapi.vaults.set(DOC_B, VAULT_B);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const validate = kapi.validatePass.bind(kapi);
    let waiting = false;
    kapi.validatePass = async (validation) => {
      const result = await validate(validation);
      waiting = true;
      await gate;
      return result;
    };
    const pending = doc === DOC_A
      ? expectRejected(server.url, doc, pass(keys, doc, { sub: USER_A }))
      : openClient(server.url, doc, pass(keys, doc, { sub: USER_A }));
    try {
      await waitFor(() => waiting, 'validation did not start');
      await server.kick('user_root', `${USER_A}:${VAULT_A}`);
    } finally {
      release();
    }
    const client = await pending;
    client?.provider.destroy();
    const fresh = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: USER_A, mode: 'read' }));
    fresh.provider.destroy();
  });

  it('kick by session, user and node closes exactly the matching connections with 4403', async () => {
    const { keys, server } = await setup([DOC_A, DOC_B, DOC_C]);
    const clients = await Promise.all([
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: 'u1', sid: 's1' })),
      openClient(server.url, DOC_B, pass(keys, DOC_B, { sub: 'u1', sid: 's2' })),
      openClient(server.url, DOC_A, pass(keys, DOC_A, { sub: 'u2', sid: 's3' })),
      openClient(server.url, DOC_C, pass(keys, DOC_C, { sub: 'u3', sid: 's4' })),
    ]);

    await expect(server.kick('session', 's1')).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[0]!.closeEvents.includes(4403), 'session kick did not close');
    expect(clients.slice(1).every((client) => client.closeEvents.length === 0)).toBe(true);

    await expect(server.kick('user', 'u1')).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[1]!.closeEvents.includes(4403), 'user kick did not close');
    expect(clients[2]!.closeEvents).toHaveLength(0);
    expect(clients[3]!.closeEvents).toHaveLength(0);

    await expect(server.kick('node', DOC_A)).resolves.toEqual({ closed: 1 });
    await waitFor(() => clients[2]!.closeEvents.includes(4403), 'node kick did not close');
    expect(clients[3]!.closeEvents).toHaveLength(0);
    for (const client of clients) client.provider.destroy();
  });

  it('refuses the exact same unexpired pass after a successful kick', async () => {
    const { keys, server } = await setup([DOC_A]);
    const signed = pass(keys, DOC_A, { sid: 'replayed-session' });
    const client = await openClient(server.url, DOC_A, signed);
    await expect(server.kick('session', 'replayed-session')).resolves.toEqual({ closed: 1 });
    await waitFor(() => client.closeEvents.includes(4403), 'kick did not close original client');

    await expectRejected(server.url, DOC_A, signed);
    client.provider.destroy();
  });

  it('admits a restored node after fresh Python validation retires its older kick', async () => {
    const keys = testKeys();
    const kapi = new MemoryKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    let live = true;
    kapi.validatePassImpl = async (validation) => {
      if (!live) throw new KapiError('trashed', 403);
      return validation.mode;
    };
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const first = await openClient(server.url, DOC_A, pass(keys, DOC_A));

    live = false;
    await expect(server.kick('node', DOC_A)).resolves.toEqual({ closed: 1 });
    await waitFor(() => first.closeEvents.includes(4403), 'node kick did not close');
    await expectRejected(server.url, DOC_A, pass(keys, DOC_A));

    live = true;
    const restored = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    expect(restored.provider.isAuthenticated).toBe(true);
    first.provider.destroy();
    restored.provider.destroy();
  });

  it('keeps a newer node kick that lands during restored-node validation', async () => {
    const keys = testKeys();
    let releaseValidation!: () => void;
    let validationStarted!: () => void;
    const validationGate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const validationObserved = new Promise<void>((resolve) => { validationStarted = resolve; });
    class WaitingValidationKapi extends MemoryKapi {
      override async validatePass(validation: Parameters<MemoryKapi['validatePass']>[0]) {
        validationStarted();
        await validationGate;
        return super.validatePass(validation);
      }
    }
    const kapi = new WaitingValidationKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    await expect(server.kick('node', DOC_A)).resolves.toEqual({ closed: 0 });

    const rejected = expectRejected(server.url, DOC_A, pass(keys, DOC_A));
    await validationObserved;
    await expect(server.kick('node', DOC_A)).resolves.toEqual({ closed: 0 });
    releaseValidation();

    await rejected;
  });

  it('refuses authentication when a kick lands during Python validation', async () => {
    const keys = testKeys();
    let releaseValidation!: () => void;
    let validationStarted!: () => void;
    const validationGate = new Promise<void>((resolve) => { releaseValidation = resolve; });
    const validationObserved = new Promise<void>((resolve) => { validationStarted = resolve; });
    class WaitingValidationKapi extends MemoryKapi {
      override async validatePass(validation: Parameters<MemoryKapi['validatePass']>[0]) {
        validationStarted();
        await validationGate;
        return super.validatePass(validation);
      }
    }
    const kapi = new WaitingValidationKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    const signed = pass(keys, DOC_A, { sid: 'validation-race' });
    let synced = false;
    let rejected!: () => void;
    const rejectedOutcome = new Promise<void>((resolve) => { rejected = resolve; });
    const provider = new HocuspocusProvider({
      url: server.url,
      name: DOC_A,
      token: signed,
      document: new Y.Doc(),
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => { synced = true; },
      onAuthenticationFailed: () => rejected(),
    } as HocuspocusProviderConfiguration);
    await validationObserved;
    await expect(server.kick('session', 'validation-race')).resolves.toEqual({ closed: 0 });
    releaseValidation();

    await Promise.race([
      rejectedOutcome,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error('validation-race authentication was not rejected')),
        3_000,
      )),
    ]);
    expect(synced).toBe(false);
    provider.destroy();
  });

  it('still refuses the pre-revocation pass after a relay restart', async () => {
    const keys = testKeys();
    const kapi = new MemoryKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    let revoked = false;
    kapi.validatePassImpl = async (validation) => {
      if (revoked) throw new KapiError('revoked', 403);
      return validation.mode;
    };
    const signed = pass(keys, DOC_A, { sid: 'restart-revoked' });
    const first = await startTestServer({ kapi, keys });
    running.add(first);
    const client = await openClient(first.url, DOC_A, signed);
    revoked = true;
    await first.kick('session', 'restart-revoked');
    client.provider.destroy();
    running.delete(first);
    await first.stop();

    const restarted = await startTestServer({ kapi, keys });
    running.add(restarted);
    await expectRejected(restarted.url, DOC_A, signed);
  });

  it('serves many documents over one socket', async () => {
    const ids = Array.from({ length: 50 }, (_, index) => index.toString(16).padStart(32, '0'));
    const { keys, kapi, server } = await setup(ids);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: server.url,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
    });
    const clients = await Promise.all(ids.map((id, index) => openClient(
      server.url,
      id,
      pass(keys, id, { sid: `many-${index}` }),
      { websocketProvider, awareness: false },
    )));

    expect(kapi.loads).toHaveLength(50);
    expect(websocketProvider.configuration.providerMap.size).toBe(50);
    for (const client of clients) client.provider.destroy();
    websocketProvider.destroy();
  });

  it('sends coded stateless closes for one multiplexed document and keeps the other syncing', async () => {
    const { keys, server } = await setup([DOC_A, DOC_B]);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: server.url,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
    });
    const kicked = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sid: 'kick-me' }), {
      websocketProvider,
    });
    const survivor = await openClient(server.url, DOC_B, pass(keys, DOC_B, { sid: 'survivor' }), {
      websocketProvider,
    });
    const observer = await openClient(server.url, DOC_B, pass(keys, DOC_B, { sid: 'observer' }));

    await expect(server.kick('session', 'kick-me')).resolves.toEqual({ closed: 1 });
    await waitFor(() => kicked.stateless.length === 1, 'coded kick message was not delivered');
    expect(kicked.stateless).toEqual([{
      type: 'akashic-close', code: 4403, reason: 'access-revoked',
    }]);
    expect(survivor.closeEvents).toHaveLength(0);
    expect(survivor.stateless).toHaveLength(0);
    survivor.doc.getText('content').insert(0, 'still connected');
    await waitFor(
      () => observer.doc.getText('content').toString() === 'still connected',
      'surviving document stopped syncing',
    );

    observer.provider.destroy();
    survivor.provider.destroy();
    await server.kapi.waitForStores(1);
    expect(server.kapi.text(DOC_B)).toBe('still connected');

    kicked.provider.destroy();
    websocketProvider.destroy();
  });

  it.each([
    ['session', 'renewing'],
    ['user_root', `${USER_A}:${VAULT_A}`],
  ] as const)('does not re-arm expiry after a %s kick during renewal', async (kind, target) => {
    const firstKeys = testKeys();
    const renewedKeys = testKeys();
    const clock = new ManualClock(40_000);
    const now = clock.now();
    let calls = 0;
    let releaseRefresh!: () => void;
    let refreshStarted!: () => void;
    let refreshFinished!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const refreshObserved = new Promise<void>((resolve) => { refreshStarted = resolve; });
    const refreshCompleted = new Promise<void>((resolve) => { refreshFinished = resolve; });
    class WaitingKeysKapi extends MemoryKapi {
      override async passKeys() {
        calls += 1;
        if (calls > 1) {
          refreshStarted();
          await refreshGate;
        }
        const keys = await super.passKeys();
        if (calls > 1) refreshFinished();
        return keys;
      }
    }
    const kapi = new WaitingKeysKapi([firstKeys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    kapi.documents.set(DOC_B, new Uint8Array());
    kapi.vaults.set(DOC_B, VAULT_B);
    const server = await startTestServer({
      kapi,
      keys: firstKeys,
      now: clock.now,
      connectionTimerScheduler: clock.connectionTimerScheduler,
    });
    running.add(server);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: server.url,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
    });
    let renewed = pass(firstKeys, DOC_A, { sub: USER_A, sid: 'renewing', iat: now, exp: now + 60 });
    const renewing = await openClient(server.url, DOC_A, () => renewed, { websocketProvider });
    const survivor = await openClient(
      server.url,
      DOC_B,
      pass(firstKeys, DOC_B, { sub: USER_A, sid: 'survivor', iat: now, exp: now + 60 }),
      { websocketProvider },
    );
    kapi.keys = [renewedKeys.jwk];
    renewed = pass(renewedKeys, DOC_A, { sub: USER_A, sid: 'renewing', iat: now, exp: now + 30 });
    void renewing.provider.sendToken();
    await refreshObserved;

    await expect(server.kick(kind, target)).resolves.toEqual({ closed: 1 });
    await waitFor(() => renewing.stateless.length === 1, 'kick close was not delivered');
    expect(clock.pendingTimers).toBe(1);
    releaseRefresh();
    await refreshCompleted;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(renewing.stateless).toEqual([{
      type: 'akashic-close', code: 4403, reason: 'access-revoked',
    }]);
    expect(clock.pendingTimers).toBe(1);
    clock.advanceTo(now + 30);
    survivor.doc.getText('content').insert(0, 'survived renewal race');
    await waitFor(() => !survivor.provider.hasUnsyncedChanges, 'survivor edit was not acknowledged');
    survivor.provider.destroy();
    renewing.provider.destroy();
    await kapi.waitForStores(1);
    expect(kapi.text(DOC_B)).toBe('survived renewal race');
    websocketProvider.destroy();
  });

  it('expires one multiplexed document with a coded stateless close', async () => {
    const clock = new ManualClock(50_000);
    const { keys, server } = await setup([DOC_A, DOC_B], clock);
    const websocketProvider = new HocuspocusProviderWebsocket({
      url: server.url,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
    });
    const now = clock.now();
    const expiring = await openClient(
      server.url,
      DOC_A,
      pass(keys, DOC_A, { sid: 'expiring', iat: now, exp: now + 30 }),
      { websocketProvider },
    );
    const survivor = await openClient(
      server.url,
      DOC_B,
      pass(keys, DOC_B, { sid: 'survivor', iat: now, exp: now + 300 }),
      { websocketProvider },
    );
    const observer = await openClient(server.url, DOC_B, pass(keys, DOC_B, {
      sid: 'observer', iat: now, exp: now + 300,
    }));

    clock.advanceTo(now + 30);
    await waitFor(() => expiring.stateless.length === 1, 'coded expiry message was not delivered', 3_000);
    expect(expiring.stateless).toEqual([{
      type: 'akashic-close', code: 4408, reason: 'pass-expired',
    }]);
    expect(survivor.closeEvents).toHaveLength(0);
    expect(survivor.stateless).toHaveLength(0);
    survivor.doc.getText('content').insert(0, 'still alive');
    await waitFor(
      () => observer.doc.getText('content').toString() === 'still alive',
      'surviving document stopped syncing',
    );

    observer.provider.destroy();
    survivor.provider.destroy();
    await server.kapi.waitForStores(1);
    expect(server.kapi.text(DOC_B)).toBe('still alive');
    expiring.provider.destroy();
    websocketProvider.destroy();
  });

  it('catches up a reconnecting client by state vector', async () => {
    const { keys, server } = await setup([DOC_A]);
    const first = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sid: 'first' }));
    const reconnecting = await openClient(server.url, DOC_A, pass(keys, DOC_A, { sid: 'second' }));
    first.doc.getText('content').insert(0, 'one');
    await waitFor(() => reconnecting.doc.getText('content').toString() === 'one', 'initial relay failed');
    reconnecting.provider.destroy();

    first.doc.getText('content').insert(3, ' two');
    const caughtUp = await openClient(
      server.url,
      DOC_A,
      pass(keys, DOC_A, { sid: 'second' }),
      { doc: reconnecting.doc },
    );
    expect(caughtUp.doc.getText('content').toString()).toBe('one two');
    caughtUp.provider.destroy();
    first.provider.destroy();
  });

  it('replace-text applies a minimal diff that keeps a concurrent edit', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const seed = new Y.Doc();
    seed.getText('content').insert(0, 'hello world');
    const state = Y.encodeStateAsUpdate(seed);
    kapi.documents.set(DOC_A, state);
    const concurrent = new Y.Doc();
    Y.applyUpdate(concurrent, state);
    concurrent.getText('content').insert(concurrent.getText('content').length, '!');
    await expect(server.replaceText(DOC_A, 'hello brave world')).resolves.toEqual({
      previous_text: 'hello world',
    });
    const merged = await openClient(server.url, DOC_A, pass(keys, DOC_A), { doc: concurrent });
    await waitFor(
      () => merged.doc.getText('content').toString() === 'hello brave world!',
      'concurrent edit did not survive replace-text',
    );
    merged.provider.destroy();
  });

  it('flushes pending stores on destroy', async () => {
    const { keys, kapi, server } = await setup([DOC_A]);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'flush me');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not accepted before destroy');

    running.delete(server);
    await server.stop();

    expect(kapi.text(DOC_A)).toBe('flush me');
    expect(kapi.stores).toHaveLength(1);
    client.provider.destroy();
  });

  it('persists an accepted edit while trashed across a relay restart', async () => {
    const keys = testKeys();
    const kapi = new MemoryKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const first = await startTestServer({ kapi, keys });
    running.add(first);
    const client = await openClient(first.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'accepted before trash');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not accepted');
    expect(kapi.stores).toHaveLength(0);

    kapi.trash(DOC_A);
    await expect(kapi.load(DOC_A)).resolves.toBeNull();
    await expect(first.kick('node', DOC_A)).resolves.toEqual({ closed: 1 });
    await waitFor(() => client.closeEvents.includes(4403), 'trash kick did not close');
    running.delete(first);
    await first.stop();
    expect(kapi.text(DOC_A)).toBe('accepted before trash');

    kapi.restore(DOC_A);
    const restarted = await startTestServer({ kapi, keys });
    running.add(restarted);
    const restored = await openClient(restarted.url, DOC_A, pass(keys, DOC_A));
    expect(restored.doc.getText('content').toString()).toBe('accepted before trash');
    restored.provider.destroy();
    client.provider.destroy();
  });

  it('a reconnecting device re-sends relay-only state after restart', async () => {
    const keys = testKeys();
    let persistenceAvailable = false;
    class OutageKapi extends MemoryKapi {
      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
      ): Promise<void> {
        if (!persistenceAvailable) throw new Error('injected persistence outage');
        await super.store(nodeId, state, editors);
      }
    }
    const kapi = new OutageKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const first = await startTestServer({
      kapi,
      keys,
      shutdownStoreWaitMs: 25,
    });
    running.add(first);
    const device = await openClient(first.url, DOC_A, pass(keys, DOC_A));
    device.doc.getText('content').insert(0, 'kept by the device');
    await waitFor(() => !device.provider.hasUnsyncedChanges, 'relay did not acknowledge edit');
    device.provider.destroy();
    running.delete(first);
    await first.stop();
    expect(kapi.text(DOC_A)).toBe('');

    persistenceAvailable = true;
    const restarted = await startTestServer({ kapi, keys });
    running.add(restarted);
    const reconnected = await openClient(
      restarted.url,
      DOC_A,
      pass(keys, DOC_A),
      { doc: device.doc },
    );
    await kapi.waitForStores(1);

    expect(kapi.text(DOC_A)).toBe('kept by the device');
    reconnected.provider.destroy();
  });

  it('shutdown drains an in-flight load and never admits it afterwards', async () => {
    const keys = testKeys();
    let releaseLoad!: () => void;
    let loadStarted!: () => void;
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const loadObserved = new Promise<void>((resolve) => { loadStarted = resolve; });
    class WaitingLoadKapi extends MemoryKapi {
      override async load(nodeId: string): Promise<Uint8Array | null> {
        loadStarted();
        await loadGate;
        return super.load(nodeId);
      }
    }
    const kapi = new WaitingLoadKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({ kapi, keys });
    running.add(server);
    let synced = false;
    const provider = new HocuspocusProvider({
      url: server.url,
      name: DOC_A,
      token: pass(keys, DOC_A),
      document: new Y.Doc(),
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => { synced = true; },
    } as HocuspocusProviderConfiguration);
    await loadObserved;
    running.delete(server);
    let stopped = false;
    const stopping = server.stop().then(() => { stopped = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);

    releaseLoad();
    await stopping;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(synced).toBe(false);
    expect(kapi.stores).toHaveLength(0);
    provider.destroy();
  });

  it('bounds a stalled load by the shutdown deadline and cancels it', async () => {
    const keys = testKeys();
    let rejectLoad!: (error: Error) => void;
    let loadStarted!: () => void;
    const loadObserved = new Promise<void>((resolve) => { loadStarted = resolve; });
    class StalledLoadKapi extends MemoryKapi {
      cancelled = false;
      drained = false;

      override async load(): Promise<Uint8Array | null> {
        loadStarted();
        try {
          await new Promise<void>((_, reject) => { rejectLoad = reject; });
          return null;
        } finally {
          this.drained = true;
        }
      }

      override cancelPendingRequests(): void {
        this.cancelled = true;
        rejectLoad(new Error('load cancelled at shutdown deadline'));
      }
    }
    const kapi = new StalledLoadKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({
      kapi,
      keys,
      shutdownStoreWaitMs: 25,
    });
    running.add(server);
    let synced = false;
    const provider = new HocuspocusProvider({
      url: server.url,
      name: DOC_A,
      token: pass(keys, DOC_A),
      document: new Y.Doc(),
      awareness: null,
      WebSocketPolyfill: WebSocket,
      maxAttempts: 1,
      onSynced: () => { synced = true; },
    } as HocuspocusProviderConfiguration);
    await loadObserved;

    running.delete(server);
    const safetyRelease = setTimeout(
      () => rejectLoad(new Error('test safety release after missed deadline')),
      100,
    );
    const startedAt = Date.now();
    await server.stop();
    const elapsed = Date.now() - startedAt;
    clearTimeout(safetyRelease);

    expect(elapsed).toBeLessThan(250);
    expect(kapi.cancelled).toBe(true);
    expect(kapi.drained).toBe(true);
    expect(synced).toBe(false);
    expect(server.shutdownState()).toEqual({
      pendingStores: 0,
      trackedTimers: 0,
      loadedDocuments: 0,
    });
    provider.destroy();
  });

  it('logs and cleans up a first store that outlives the shutdown deadline', async () => {
    const keys = testKeys();
    let rejectStore!: (error: Error) => void;
    let storeStarted!: () => void;
    const storeObserved = new Promise<void>((resolve) => { storeStarted = resolve; });
    class BlockingKapi extends MemoryKapi {
      override async store(): Promise<void> {
        storeStarted();
        await new Promise<void>((_, reject) => { rejectStore = reject; });
      }

      override cancelPendingRequests(): void {
        rejectStore(new Error('cancelled after shutdown deadline'));
      }
    }
    const kapi = new BlockingKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({
      kapi,
      keys,
      shutdownStoreWaitMs: 25,
    });
    running.add(server);
    const client = await openClient(server.url, DOC_A, pass(keys, DOC_A));
    client.doc.getText('content').insert(0, 'blocked first store');
    await waitFor(() => !client.provider.hasUnsyncedChanges, 'edit was not acknowledged');
    client.provider.destroy();
    await storeObserved;

    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    running.delete(server);
    try {
      await server.stop();
    } finally {
      stdout.mockRestore();
    }

    expect(output.join('')).toContain(JSON.stringify({
      level: 'error',
      event: 'shutdown_pending_stores',
      node_ids: [DOC_A],
    }));
    expect(server.shutdownState()).toEqual({
      pendingStores: 0,
      trackedTimers: 0,
      loadedDocuments: 0,
    });
  });

  it('rejects a replacement queued behind a store cancelled at the shutdown deadline', async () => {
    const keys = testKeys();
    let rejectStore!: (error: Error) => void;
    let storeStarted!: () => void;
    const storeObserved = new Promise<void>((resolve) => { storeStarted = resolve; });
    class BlockingKapi extends MemoryKapi {
      private cancelled = false;

      override async store(
        nodeId: string,
        state: Uint8Array,
        editors: Parameters<MemoryKapi['store']>[2],
      ): Promise<void> {
        if (!this.cancelled) {
          storeStarted();
          await new Promise<void>((_, reject) => { rejectStore = reject; });
          return;
        }
        await super.store(nodeId, state, editors);
      }

      override cancelPendingRequests(): void {
        this.cancelled = true;
        rejectStore(new Error('cancelled after shutdown deadline'));
      }
    }
    const kapi = new BlockingKapi([keys.jwk]);
    kapi.documents.set(DOC_A, new Uint8Array());
    const server = await startTestServer({
      kapi,
      keys,
      shutdownStoreWaitMs: 25,
    });
    running.add(server);
    const blockedOutcome = server.replaceText(DOC_A, 'blocked replacement').then(
      () => 'resolved',
      (error: unknown) => String(error),
    );
    await storeObserved;
    let queuedSettled = false;
    const queuedOutcome = server.replaceText(DOC_A, 'queued replacement').then(
      () => 'resolved',
      (error: unknown) => String(error),
    ).finally(() => { queuedSettled = true; });
    await waitFor(
      () => server.directConnectionCount(DOC_A) === 2,
      'second replacement did not enter the per-document queue',
    );
    expect(queuedSettled).toBe(false);
    expect(server.liveText(DOC_A)).toBe('');

    running.delete(server);
    await server.stop();

    expect(await blockedOutcome).toContain('503');
    expect(await queuedOutcome).toContain('503');
    expect(kapi.stores).toHaveLength(0);
    expect(server.shutdownState()).toEqual({
      pendingStores: 0,
      trackedTimers: 0,
      loadedDocuments: 0,
    });
  });

  it('internal API answers 404 without the secret', async () => {
    const { server } = await setup([DOC_A]);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({
        socketPath: server.internalSocketPath,
        method: 'POST',
        path: '/kick',
        headers: { 'content-type': 'application/json' },
      }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ kind: 'node', id: DOC_A }));
    });

    expect(status).toBe(404);
  });
});
