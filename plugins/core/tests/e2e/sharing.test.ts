// Whole-vault sharing against the real knowledge-api and sync-server containers.
// The setup provisions and approves its member account when needed, so this file is standalone.
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { API_VERSION_HEADER, CLIENT_API_VERSION } from '../../src/client/contract';
import { inventoryLocalNotes, planBinding } from '../../src/sync/binding';
import type { SyncApi } from '../../src/sync/api';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { migrateLegacyBinding, openRegistry, type Registry } from '../../src/sync/registry';
import { openLocalStore, type Binding, type LocalStore } from '../../src/sync/store';
import { MemoryVault } from '../memoryVault';
import { deferred } from '../helpers';
import {
  captureNotices, deviceWebSocket, ensureActiveMember, onDevice, persistedText, signInDevice,
  waitFor as poll, type SignedInDevice,
} from './support';

const URL_ = process.env.KAPI_E2E_URL;
const OWNER_EMAIL = 'e2e-owner@example.com';
const FRIEND_EMAIL = 'e2e-member@example.com';
const UNKNOWN_EMAIL = 'sharing-unknown@example.com';
const FRIEND_DISPLAY_NAME = 'e2e-member';
const SHARED_VAULT_NAME = 'AR Sharing Vault 6d91';
const OWN_VAULT_NAME = 'AR Friend Vault 2c47';
const SHARED_PATH = 'ARSharingNote-6d91.md';
const OWN_PATH = 'ARFriendNote-2c47.md';
const INITIAL_TEXT = 'AR_SHARING_INITIAL_6d91';
const OWNER_EDIT = 'AR_SHARING_OWNER_EDIT_31af';
const FRIEND_EDIT = 'AR_SHARING_FRIEND_EDIT_b802';
const LATE_EDIT = 'AR_SHARING_LATE_EDIT_9e44';
const READ_ONLY_PROBE_EDIT = 'AR_SHARING_READ_ONLY_PROBE_c3d8';
const OWNER_AFTER_DOWNGRADE = 'AR_SHARING_OWNER_AFTER_DOWNGRADE_e15a';
const OWN_MARKERS = [
  'AR_FRIEND_OWN_AFTER_INVITE_a137',
  'AR_FRIEND_OWN_AFTER_CONVERGENCE_01cc',
  'AR_FRIEND_OWN_AFTER_DOWNGRADE_7d20',
  'AR_FRIEND_OWN_AFTER_REMOVAL_5f31',
  'AR_FRIEND_OWN_FINAL_842a',
] as const;
const TEST_TIMEOUT = 45_000;
const INVITE_SCENARIO = 'invite responses match and the friend accepts into an empty vault';
const CONVERGENCE_SCENARIO = "concurrent edits converge and the owner's cursor label uses the friend's display name";
const DOWNGRADE_SCENARIO = 'downgrade mid-edit discards the late edit, announces once and reconnects read-only';
const REMOVAL_SCENARIO = 'removal closes shared connections within five seconds and permanently deletes tracked files';
const OWN_VAULT_SCENARIO = "the friend's own vault keeps syncing throughout shared-vault kicks";
const KICK_BOUND_MS = 5_000;

// Keep the original sharing suite's 10-second default.
const waitFor = (check: () => boolean | Promise<boolean>, message: string, timeout = 10_000) =>
  poll(check, message, timeout);

interface SocketRecord<T> {
  socket: T;
  path: string;
  openedAt?: number;
  closedAt?: number;
}

interface Runtime {
  id: string;
  auth: SignedInDevice;
  vault: MemoryVault;
  store: LocalStore;
  engine: SyncEngine;
  registry: Registry;
  binding: Binding;
  feedSockets: Array<SocketRecord<WebSocket>>;
  rawDocSockets: Array<SocketRecord<WebSocket>>;
}

const runtimes: Runtime[] = [];
const releases: Array<() => void> = [];
let owner!: SignedInDevice;
let friend!: SignedInDevice;
let ownerShared!: Runtime;
let friendShared!: Runtime;
let friendOwn!: Runtime;
let sharedVaultId = '';
let ownVaultId = '';
let sharedNoteId = '';
let ownNoteId = '';
let sharedAcceptedText = '';
let friendOwnSocket!: SocketRecord<WebSocket>;
let ownExpectedText = 'AR_FRIEND_OWN_BASE_24e0';
let installSequence = 0x100;

beforeAll(async () => {
  if (URL_ === undefined) return;
  Object.assign(globalThis, { window: globalThis });
  await ensureActiveMember(OWNER_EMAIL, FRIEND_EMAIL);
  owner = await signIn(OWNER_EMAIL, 'E2E Sharing Owner');
  friend = await signIn(FRIEND_EMAIL, 'E2E Sharing Friend');

  sharedVaultId = newId();
  const shared = await owner.api.createVault(sharedVaultId, SHARED_VAULT_NAME);
  ownerShared = await bindRuntime(
    owner,
    new MemoryVault({ [SHARED_PATH]: INITIAL_TEXT }),
    ownedBinding(owner, shared.vault.id, shared.vault.name),
  );
  sharedNoteId = await noteId(owner.api, sharedVaultId, SHARED_PATH);
  await onDevice(ownerShared.id, () => ownerShared.engine.attach(sharedNoteId, 'live'));

  ownVaultId = newId();
  const own = await friend.api.createVault(ownVaultId, OWN_VAULT_NAME);
  friendOwn = await bindRuntime(
    friend,
    new MemoryVault({ [OWN_PATH]: ownExpectedText }),
    ownedBinding(friend, own.vault.id, own.vault.name),
  );
  ownNoteId = await noteId(friend.api, ownVaultId, OWN_PATH);
  await onDevice(friendOwn.id, () => friendOwn.engine.attach(ownNoteId, 'live'));
  await waitFor(() => openRawSockets(friendOwn).length === 1, 'friend own-vault document socket did not open');
  friendOwnSocket = openRawSockets(friendOwn)[0]!;
}, TEST_TIMEOUT);

afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  for (const release of releases.splice(0).reverse()) release();
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.engine.stop();
    runtime.store.close();
    runtime.registry.close();
  }
  owner?.sessions.dispose();
  friend?.sessions.dispose();
});

describe.skipIf(!URL_)('live whole-vault sharing', () => {
  it(INVITE_SCENARIO, async () => {
    expect(friend.capabilities.auth.user).toMatchObject({
      email: FRIEND_EMAIL,
      role: 'member',
    });
    const existing = await rawInvite(owner, sharedVaultId, FRIEND_EMAIL);
    const unknown = await rawInvite(owner, sharedVaultId, UNKNOWN_EMAIL);
    expect(existing.status).toBe(202);
    expect(unknown.status).toBe(existing.status);
    expect([...unknown.body]).toEqual([...existing.body]);
    expect(new TextDecoder().decode(existing.body)).toBe('{}');

    const invitations = await friend.api.myInvitations();
    const invitation = invitations.invitations.find(({ vaultId }) => vaultId === sharedVaultId);
    expect(invitation).toMatchObject({
      vaultName: SHARED_VAULT_NAME,
      fromName: 'E2E Owner',
      role: 'editor',
    });
    const accepted = await friend.api.acceptInvitation(invitation!.id);
    expect(accepted.vault).toMatchObject({
      id: sharedVaultId,
      name: SHARED_VAULT_NAME,
      role: 'editor',
      ownerName: 'E2E Owner',
    });

    const emptyVault = new MemoryVault();
    expect(await emptyVault.list()).toEqual([]);
    friendShared = await bindRuntime(friend, emptyVault, {
      serviceUrl: URL_!,
      vaultId: sharedVaultId,
      vaultName: accepted.vault.name,
      userId: friend.capabilities.auth.user.id,
      boundAt: Date.now(),
      role: accepted.vault.role,
      ownerName: accepted.vault.ownerName,
    });
    const friendDoc = await onDevice(friendShared.id, () => friendShared.engine.attach(sharedNoteId, 'live'));
    await waitFor(() => docText(friendDoc) === INITIAL_TEXT, 'accepted shared note did not reach the empty vault');
    expect(await friendShared.vault.readText(SHARED_PATH)).toBe(INITIAL_TEXT);
    await appendOwn(OWN_MARKERS[0]);
  }, TEST_TIMEOUT);

  it(CONVERGENCE_SCENARIO, async () => {
    // The owner's roster loaded before the friend accepted, and nothing reconnects the owner. The
    // friend's name must arrive through the production path: the owner's Presence looks the
    // roster up when an unknown verified uid appears (final review B4/D1), with no manual refresh.
    const ownerAwareness = requireAwareness(ownerShared, sharedNoteId);
    const friendAwareness = requireAwareness(friendShared, sharedNoteId);
    // Stands in for the owner's open editor, which installs Presence on bind (sync/editor.ts).
    releases.push(ownerShared.engine.presence!.normalise(ownerAwareness));
    const ownerFeeds = ownerShared.feedSockets.length;
    const people = owner.api.people.bind(owner.api);
    let lookups = 0;
    owner.api.people = async (vaultId) => {
      lookups++;
      return await people(vaultId);
    };
    try {
      friendAwareness.setLocalStateField('user', {
        uid: friend.capabilities.auth.user.id,
        name: 'Forged sharing label',
        color: '#ffffff',
      });
      await waitFor(() => [...ownerAwareness.getStates().values()].some((state) =>
        state.user?.uid === friend.capabilities.auth.user.id
          && state.user?.name === FRIEND_DISPLAY_NAME), 'verified friend cursor label did not reach the owner');
    } finally {
      owner.api.people = people;
    }
    expect(lookups).toBeGreaterThan(0);
    expect(ownerShared.feedSockets.length).toBe(ownerFeeds);
    const cursor = [...ownerAwareness.getStates().values()].find((state) =>
      state.user?.uid === friend.capabilities.auth.user.id)?.user;
    expect(cursor?.name).toBe(FRIEND_DISPLAY_NAME);
    expect(cursor?.name).not.toBe('Forged sharing label');

    const ownerDoc = requireDoc(ownerShared, sharedNoteId);
    const friendDoc = requireDoc(friendShared, sharedNoteId);
    onDevice(ownerShared.id, () => ownerDoc.getText(TEXT_KEY).insert(0, `${OWNER_EDIT} `));
    appendText(friendShared, friendDoc, ` ${FRIEND_EDIT}`);
    sharedAcceptedText = `${OWNER_EDIT} ${INITIAL_TEXT} ${FRIEND_EDIT}`;
    await waitFor(() => docText(ownerDoc) === sharedAcceptedText && docText(friendDoc) === sharedAcceptedText,
      'owner and friend concurrent edits did not converge exactly');
    await waitFor(async () => await persistedText(sharedNoteId) === sharedAcceptedText,
      'converged shared text did not reach Python persistence');
    await appendOwn(OWN_MARKERS[1]);
  }, TEST_TIMEOUT);

  it(DOWNGRADE_SCENARIO, async () => {
    const messages = captureNotices();
    const notice = `${SHARED_VAULT_NAME} is now view-only for you · 1 unsent changes discarded`;
    const kickedConnections = openConnections(friendShared);
    expect(kickedConnections.some(({ path }) => path.startsWith('document:'))).toBe(true);
    expect(kickedConnections.some(({ path }) => path.startsWith('feed:'))).toBe(true);
    const accessStarted = deferred<void>();
    const releaseAccess = deferred<void>();
    const originalListRoots = friend.api.listRoots.bind(friend.api);
    friend.api.listRoots = async () => {
      accessStarted.resolve();
      const response = await originalListRoots();
      await releaseAccess.promise;
      return response;
    };
    // Every pass the friend's plugin obtains after the role change (its reconnect uses one).
    const originalIssuePasses = friend.api.issuePasses.bind(friend.api);
    const issuedAfterChange: Array<{ node_id: string; pass: string; mode: string }> = [];
    friend.api.issuePasses = async (...args) => {
      const response = await originalIssuePasses(...args);
      issuedAfterChange.push(...response.passes);
      return response;
    };

    try {
      // The commit happens after the request is sent, so timing from here is conservative: the
      // middleware holds the response while it attempts delivery (final review D7).
      const requestSentAt = performance.now();
      const changed = await owner.api.setRole(
        sharedVaultId,
        friend.capabilities.auth.user.id,
        'viewer',
      );
      const responseAt = performance.now();
      expect(changed.role).toBe('viewer');
      await assertConnectionsClosedWithin(kickedConnections, requestSentAt, responseAt, 'downgrade');
      await accessStarted.promise;

      const lateDoc = requireDoc(friendShared, sharedNoteId);
      appendText(friendShared, lateDoc, ` ${LATE_EDIT}`);
      expect(docText(lateDoc)).toContain(LATE_EDIT);
      releaseAccess.resolve();
      await waitFor(() => friendShared.engine.isReadOnly(SHARED_PATH),
        'friend engine did not enter viewer mode');
      await friendShared.engine.accessSettled;
      await waitFor(() => friendShared.engine.getStatus().state === 'live'
        && openRawSockets(friendShared).some((record) => !kickedConnections.includes(record)),
      'viewer did not reconnect its shared document read-only');
    } finally {
      releaseAccess.resolve();
      friend.api.listRoots = originalListRoots;
      friend.api.issuePasses = originalIssuePasses;
    }

    // The late edit never left the device: neither Python nor the owner has it.
    expect(docText(requireDoc(friendShared, sharedNoteId))).toBe(sharedAcceptedText);
    expect(await persistedText(sharedNoteId)).toBe(sharedAcceptedText);
    expect(docText(requireDoc(ownerShared, sharedNoteId))).not.toContain(LATE_EDIT);

    expect((await friendShared.vault.list()).filter(({ kind }) => kind === 'file').map(({ path }) => path))
      .toEqual([SHARED_PATH]);
    expect(await friendShared.vault.pathExists('Unsynced changes')).toBe(false);
    expect(await friendShared.vault.readText(SHARED_PATH)).toBe(sharedAcceptedText);

    expect(messages(friendShared.id)).toEqual([notice]);

    // Reconnected read-only: the pass the plugin's reconnect used is a read pass, and a write
    // transmitted on a connection admitted with that exact pass is refused by the sync server,
    // while an owner edit made afterwards is applied, persisted and relayed to that connection.
    const reconnectPass = issuedAfterChange.filter(({ node_id }) => node_id === sharedNoteId).at(-1);
    expect(reconnectPass).toMatchObject({ node_id: sharedNoteId, mode: 'read' });
    await assertWriteRefused(reconnectPass!.pass);
    await waitFor(async () => docText(requireDoc(friendShared, sharedNoteId)) === sharedAcceptedText
      && await friendShared.vault.readText(SHARED_PATH) === sharedAcceptedText,
    'the viewer did not receive the owner edit made after the downgrade');
    expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
    await appendOwn(OWN_MARKERS[2]);
    expect(messages(friendShared.id)).toEqual([notice]);
  }, TEST_TIMEOUT);

  it(REMOVAL_SCENARIO, async () => {
    const messages = captureNotices();
    const kickedConnections = openConnections(friendShared);
    expect(kickedConnections.some(({ path }) => path.startsWith('document:'))).toBe(true);
    expect(kickedConnections.some(({ path }) => path.startsWith('feed:'))).toBe(true);

    const ownerCursor = await latestFeedCursor(owner.api);
    const requestSentAt = performance.now();
    await owner.api.removePerson(sharedVaultId, friend.capabilities.auth.user.id);
    const responseAt = performance.now();
    // The owner's device hears that the people changed, so its badge can drop (beta.5 D1).
    expect((await owner.api.getAccountFeed(ownerCursor)).events.map(({ kind, rootId }) => [kind, rootId]))
      .toContainEqual(['root.updated', sharedVaultId]);
    expect((await owner.api.people(sharedVaultId)).people).toHaveLength(1);
    await assertConnectionsClosedWithin(kickedConnections, requestSentAt, responseAt, 'removal');
    await waitFor(() => friendShared.engine.rootRecord(sharedVaultId) === null,
      'removed shared binding did not finish access-loss cleanup');
    await friendShared.engine.accessSettled;

    expect(await friendShared.vault.stat(SHARED_PATH)).toBeNull();
    expect(await friendShared.vault.pathExists('Unsynced changes')).toBe(false);
    expect(friendShared.vault.calls.filter((call) => call.method === 'trash')).toEqual([]);
    expect(friendShared.vault.calls).toContainEqual({ method: 'removePermanent', path: SHARED_PATH, kind: 'file' });
    expect(await friendShared.vault.list()).toEqual([]);
    expect((await friendShared.registry.roots()).some(({ rootId }) => rootId === sharedVaultId)).toBe(false);
    expect(await friendShared.store.getBinding()).toBeNull();
    expect(await friendShared.store.getPendingBinding()).toBeNull();
    expect(await friendShared.store.nodes()).toEqual([]);
    expect(await friendShared.store.updates(sharedNoteId)).toEqual([]);
    expect(await friendShared.store.noteUploads()).toEqual([]);
    expect(friendShared.engine.getStatus().lastError).toContain('Unverified cleanup placement');
    expect(await persistedText(sharedNoteId)).toBe(sharedAcceptedText);
    expect(docText(requireDoc(ownerShared, sharedNoteId))).toBe(sharedAcceptedText);
    expect(sharedAcceptedText).not.toContain(LATE_EDIT);
    expect((await friend.api.listVaults({ includeShared: true })).vaults
      .some(({ id }) => id === sharedVaultId)).toBe(false);
    expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
    await appendOwn(OWN_MARKERS[3]);
    expect(messages(friendShared.id)).toEqual([`E2E Owner stopped sharing ${SHARED_VAULT_NAME} with you`]);
  }, TEST_TIMEOUT);

  it(OWN_VAULT_SCENARIO, async () => {
    expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
    await appendOwn(OWN_MARKERS[4]);
    expect(docText(requireDoc(friendOwn, ownNoteId))).toBe(ownExpectedText);
    expect(await persistedText(ownNoteId)).toBe(ownExpectedText);
    expect((await friend.api.getTree(ownVaultId)).nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownNoteId, name: OWN_PATH }),
    ]));
  }, TEST_TIMEOUT);
});

function signIn(address: string, deviceName: string) {
  return signInDevice(address, deviceName, (installSequence++).toString(16).padStart(16, '0'));
}

function ownedBinding(auth: SignedInDevice, vaultId: string, vaultName: string): Binding {
  return {
    serviceUrl: URL_!,
    vaultId,
    vaultName,
    userId: auth.capabilities.auth.user.id,
    boundAt: Date.now(),
  };
}

async function bindRuntime(
  auth: SignedInDevice,
  vault: MemoryVault,
  binding: Binding,
): Promise<Runtime> {
  const idb = new IDBFactory();
  const installId = `sharing-e2e-${installSequence++}`;
  const storeName = `akashic-records-sync:${installId}`;
  const store = await openLocalStore(storeName, idb);
  const registry = await openRegistry(installId, idb);
  const feedSockets: Runtime['feedSockets'] = [];
  const rawDocSockets: Runtime['rawDocSockets'] = [];
  const DeviceSocket = deviceWebSocket(installId);
  class InstrumentedDocWebSocket extends DeviceSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const record: SocketRecord<WebSocket> = { path: `document:${new URL(url).pathname}`, socket: this };
      rawDocSockets.push(record);
      this.addEventListener('open', () => { record.openedAt = performance.now(); });
      this.addEventListener('close', () => { record.closedAt = performance.now(); });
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
      const socket = new DeviceSocket(url, protocols);
      const record: SocketRecord<WebSocket> = { path: `feed:${new URL(url).pathname}`, socket };
      feedSockets.push(record);
      socket.addEventListener('open', () => { record.openedAt = performance.now(); });
      socket.addEventListener('close', () => { record.closedAt = performance.now(); });
      return socket as unknown as WebSocketLike;
    },
    createDocSocket: (url) => new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: InstrumentedDocWebSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 100,
      jitter: false,
    }),
  });
  const engine = createEngine();
  const runtime = { id: installId, auth, vault, store, engine, registry, binding, feedSockets, rawDocSockets };
  runtimes.push(runtime);
  const plan = planBinding(
    await inventoryLocalNotes(vault),
    await auth.api.getTree(binding.vaultId),
    vault.configDir,
  );
  const result = await engine.bind(binding, plan, () => undefined);
  if (!result.committed) throw new Error('E2E legacy sharing binding was not committed');
  await engine.stop();
  await registry.deleteRoot(binding.vaultId);
  await migrateLegacyBinding(registry, store, installId, async () => undefined);
  runtime.engine = createEngine();
  await onDevice(installId, () => runtime.engine.startAll());
  await waitFor(async () => await store.filesReconciledAt() !== null,
    'migrated sharing root did not finish first reconciliation');
  return runtime;
}

async function rawInvite(
  auth: SignedInDevice,
  vaultId: string,
  email: string,
): Promise<{ status: number; body: Uint8Array }> {
  const token = await auth.sessions.getAccessToken(URL_!);
  if (token === null) throw new Error('sharing invite has no account access token');
  const response = await fetch(`${URL_}/v2/vaults/${encodeURIComponent(vaultId)}/invitations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
    },
    body: JSON.stringify({ email, role: 'editor' }),
  });
  return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
}

async function noteId(api: SyncApi, vaultId: string, path: string): Promise<string> {
  const tree = await api.getTree(vaultId);
  const note = tree.nodes.find((node) => node.kind === 'note' && node.name === path);
  if (note === undefined) throw new Error(`E2E note was not created at ${path}`);
  return note.id;
}

function requireDoc(runtime: Runtime, nodeId: string): Y.Doc {
  const document = runtime.engine.ydoc(nodeId);
  if (document === null) throw new Error(`Note ${nodeId} is not attached`);
  return document;
}

function requireAwareness(runtime: Runtime, nodeId: string) {
  const awareness = runtime.engine.awareness(nodeId);
  if (awareness === null) throw new Error(`Note ${nodeId} has no awareness`);
  return awareness;
}

function docText(document: Y.Doc): string {
  return document.getText(TEXT_KEY).toString();
}

function appendText(runtime: Runtime, document: Y.Doc, text: string): void {
  const body = document.getText(TEXT_KEY);
  onDevice(runtime.id, () => body.insert(body.length, text));
}

function openRawSockets(runtime: Runtime): Array<SocketRecord<WebSocket>> {
  return runtime.rawDocSockets.filter(({ socket }) => socket.readyState === WebSocket.OPEN);
}

function openConnections(runtime: Runtime): Array<SocketRecord<WebSocket>> {
  return [...runtime.rawDocSockets, ...runtime.feedSockets]
    .filter(({ socket }) => socket.readyState === WebSocket.OPEN);
}

/**
 * Every captured connection closed no later than five seconds after the mutation request was
 * sent. The commit happens after the send, so this bound is at least as strict as "five seconds
 * after the commit"; the response time is reported only to show how much delivery it hid.
 */
async function assertConnectionsClosedWithin(
  connections: Array<SocketRecord<WebSocket>>,
  requestSentAt: number,
  responseAt: number,
  action: string,
): Promise<void> {
  await waitFor(
    () => connections.every(({ closedAt }) => closedAt !== undefined),
    `${action} kick did not close every captured shared-vault connection`,
    Math.max(0, requestSentAt + KICK_BOUND_MS - performance.now()) + 1_000,
  );
  for (const connection of connections) {
    if (connection.closedAt === undefined) {
      throw new Error(`${action} connection ${connection.path} has no closure timestamp`);
    }
    const sinceSend = Math.round(connection.closedAt - requestSentAt);
    const sinceResponse = Math.round(connection.closedAt - responseAt);
    expect(
      sinceSend,
      `${action} connection ${connection.path} closed ${sinceSend} ms after the request was sent `
        + `(${sinceResponse} ms after the response)`,
    ).toBeLessThanOrEqual(KICK_BOUND_MS);
    expect(connection.socket.readyState).toBe(WebSocket.CLOSED);
  }
}

/** A write sent on a document connection admitted with `pass` is refused, not applied. */
async function assertWriteRefused(pass: string): Promise<void> {
  const syncUrl = friend.capabilities.sync?.url;
  if (syncUrl === undefined) throw new Error('the service advertises no sync URL');
  const socket = new HocuspocusProviderWebsocket({
    url: syncUrl,
    WebSocketPolyfill: WebSocket,
    delay: 10,
    minDelay: 10,
    maxDelay: 100,
    jitter: false,
  });
  const document = new Y.Doc();
  let synced = false;
  const probe = new HocuspocusProvider({
    name: sharedNoteId,
    document,
    websocketProvider: socket,
    token: pass,
    onSynced: () => { synced = true; },
  });
  probe.attach();
  void socket.connect();
  try {
    await waitFor(() => synced, 'the read-only probe did not sync');
    expect(docText(document)).toBe(sharedAcceptedText);
    await waitFor(() => !probe.hasUnsyncedChanges, 'the read-only probe did not settle its handshake');

    document.getText(TEXT_KEY).insert(0, `${READ_ONLY_PROBE_EDIT} `);
    expect(probe.hasUnsyncedChanges).toBe(true);
    // Positive control on the same document, sent after the refused write.
    const ownerDoc = requireDoc(ownerShared, sharedNoteId);
    appendText(ownerShared, ownerDoc, ` ${OWNER_AFTER_DOWNGRADE}`);
    sharedAcceptedText = `${sharedAcceptedText} ${OWNER_AFTER_DOWNGRADE}`;
    await waitFor(async () => await persistedText(sharedNoteId) === sharedAcceptedText,
      'the owner edit after the downgrade did not reach Python persistence');
    await waitFor(() => docText(document).includes(OWNER_AFTER_DOWNGRADE),
      'the owner edit was not relayed to the read-only connection');

    expect(docText(ownerDoc)).toBe(sharedAcceptedText);
    expect(await persistedText(sharedNoteId)).toBe(sharedAcceptedText);
    // The server answered the write with "not applied": it was never acknowledged.
    expect(probe.hasUnsyncedChanges).toBe(true);
  } finally {
    probe.destroy();
    socket.destroy();
    document.destroy();
  }
}

async function appendOwn(marker: string): Promise<void> {
  const document = requireDoc(friendOwn, ownNoteId);
  appendText(friendOwn, document, ` ${marker}`);
  ownExpectedText += ` ${marker}`;
  await waitFor(async () => await persistedText(ownNoteId) === ownExpectedText,
    'friend own-vault edit did not reach Python persistence');
  expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
}

async function latestFeedCursor(api: Pick<SyncApi, 'getAccountFeed'>): Promise<number> {
  for (let cursor = 0; ;) {
    const page = await api.getAccountFeed(cursor);
    if (page.events.length === 0 || page.cursor === cursor) return page.cursor;
    cursor = page.cursor;
  }
}
