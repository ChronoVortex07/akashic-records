// Whole-vault sharing against the real knowledge-api and sync-server containers.
// scripts/e2e.sh runs this after live.test.ts has created and approved the member account.
import { readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SignInFlow } from '../../src/account/signin';
import { SessionManager, type SecretStore } from '../../src/account/session';
import type { Clock } from '../../src/client/connection';
import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  type CapabilitiesV2,
} from '../../src/client/contract';
import { NetworkError, type HttpTransport } from '../../src/client/transport';
import { inventoryLocalNotes, planBinding } from '../../src/sync/binding';
import { SyncApi } from '../../src/sync/api';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { openLocalStore, type Binding, type LocalStore } from '../../src/sync/store';
import { MemoryVault } from '../memoryVault';

const URL_ = process.env.KAPI_E2E_URL;
const MAIL = process.env.KAPI_E2E_MAIL_DIR;
const INTERNAL_SOCKET = process.env.KAPI_E2E_INTERNAL_SOCKET;
const INTERNAL_SECRET_FILE = process.env.KAPI_E2E_INTERNAL_SECRET_FILE;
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
const DOWNGRADE_SCENARIO = 'downgrade mid-edit rejects the late edit, rescues it, and reconnects read-only';
const REMOVAL_SCENARIO = "removal closes the friend's shared-vault connections within five seconds and trashes shared files";
const OWN_VAULT_SCENARIO = "the friend's own vault keeps syncing throughout shared-vault kicks";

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

interface SocketRecord<T> {
  socket: T;
  path: string;
  openedAt?: number;
  closedAt?: number;
}

interface Runtime {
  auth: SignedInDevice;
  vault: MemoryVault;
  store: LocalStore;
  engine: SyncEngine;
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
  await ownerShared.engine.attach(sharedNoteId, 'live');

  ownVaultId = newId();
  const own = await friend.api.createVault(ownVaultId, OWN_VAULT_NAME);
  friendOwn = await bindRuntime(
    friend,
    new MemoryVault({ [OWN_PATH]: ownExpectedText }),
    ownedBinding(friend, own.vault.id, own.vault.name),
  );
  ownNoteId = await noteId(friend.api, ownVaultId, OWN_PATH);
  await friendOwn.engine.attach(ownNoteId, 'live');
  await waitFor(() => openRawSockets(friendOwn).length === 1, 'friend own-vault document socket did not open');
  friendOwnSocket = openRawSockets(friendOwn)[0]!;
}, TEST_TIMEOUT);

afterAll(async () => {
  for (const release of releases.splice(0).reverse()) release();
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.engine.stop();
    runtime.store.close();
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
    const friendDoc = await friendShared.engine.attach(sharedNoteId, 'live');
    await waitFor(() => docText(friendDoc) === INITIAL_TEXT, 'accepted shared note did not reach the empty vault');
    expect(await friendShared.vault.readText(SHARED_PATH)).toBe(INITIAL_TEXT);
    await appendOwn(OWN_MARKERS[0]);
  }, TEST_TIMEOUT);

  it(CONVERGENCE_SCENARIO, async () => {
    await ownerShared.engine.presence!.refresh();
    const ownerAwareness = requireAwareness(ownerShared, sharedNoteId);
    const friendAwareness = requireAwareness(friendShared, sharedNoteId);
    releases.push(ownerShared.engine.presence!.normalise(ownerAwareness));
    friendAwareness.setLocalStateField('user', {
      uid: friend.capabilities.auth.user.id,
      name: 'Forged sharing label',
      color: '#ffffff',
    });
    await waitFor(() => [...ownerAwareness.getStates().values()].some((state) =>
      state.user?.uid === friend.capabilities.auth.user.id
        && state.user?.name === FRIEND_DISPLAY_NAME), 'verified friend cursor label did not reach the owner');
    const cursor = [...ownerAwareness.getStates().values()].find((state) =>
      state.user?.uid === friend.capabilities.auth.user.id)?.user;
    expect(cursor?.name).toBe(FRIEND_DISPLAY_NAME);
    expect(cursor?.name).not.toBe('Forged sharing label');

    const ownerDoc = requireDoc(ownerShared, sharedNoteId);
    const friendDoc = requireDoc(friendShared, sharedNoteId);
    ownerDoc.getText(TEXT_KEY).insert(0, `${OWNER_EDIT} `);
    friendDoc.getText(TEXT_KEY).insert(friendDoc.getText(TEXT_KEY).length, ` ${FRIEND_EDIT}`);
    sharedAcceptedText = `${OWNER_EDIT} ${INITIAL_TEXT} ${FRIEND_EDIT}`;
    await waitFor(() => docText(ownerDoc) === sharedAcceptedText && docText(friendDoc) === sharedAcceptedText,
      'owner and friend concurrent edits did not converge exactly');
    await waitFor(async () => await persistedText(sharedNoteId) === sharedAcceptedText,
      'converged shared text did not reach Python persistence');
    await appendOwn(OWN_MARKERS[1]);
  }, TEST_TIMEOUT);

  it(DOWNGRADE_SCENARIO, async () => {
    const beforeKick = openRawSockets(friendShared);
    expect(beforeKick).toHaveLength(1);
    const kickedSocket = beforeKick[0]!;
    const accessStarted = deferred<void>();
    const releaseAccess = deferred<void>();
    const originalListVaults = friend.api.listVaults.bind(friend.api);
    friend.api.listVaults = async (options) => {
      accessStarted.resolve();
      const response = await originalListVaults(options);
      await releaseAccess.promise;
      return response;
    };

    try {
      const changed = await owner.api.setRole(
        sharedVaultId,
        friend.capabilities.auth.user.id,
        'viewer',
      );
      const commitReturnedAt = performance.now();
      expect(changed.role).toBe('viewer');
      await waitFor(() => kickedSocket.closedAt !== undefined,
        'downgrade kick did not close the friend document socket', 5_000);
      expect(Math.max(0, kickedSocket.closedAt! - commitReturnedAt)).toBeLessThanOrEqual(5_000);
      await accessStarted.promise;

      const lateDoc = requireDoc(friendShared, sharedNoteId);
      lateDoc.getText(TEXT_KEY).insert(lateDoc.getText(TEXT_KEY).length, ` ${LATE_EDIT}`);
      expect(docText(lateDoc)).toContain(LATE_EDIT);
      releaseAccess.resolve();
      await waitFor(() => friendShared.engine.isReadOnly(SHARED_PATH),
        'friend engine did not enter viewer mode');
      await friendShared.engine.accessSettled;
    } finally {
      releaseAccess.resolve();
      friend.api.listVaults = originalListVaults;
    }

    await waitFor(() => friendShared.engine.getStatus().state === 'live'
      && openRawSockets(friendShared).some((record) => record !== kickedSocket),
    'viewer did not reconnect its shared document read-only');
    const grants = await friend.api.issuePasses([sharedNoteId]);
    expect(grants.passes).toEqual([
      expect.objectContaining({ node_id: sharedNoteId, mode: 'read' }),
    ]);
    expect(docText(requireDoc(friendShared, sharedNoteId))).toBe(sharedAcceptedText);
    expect(await persistedText(sharedNoteId)).toBe(sharedAcceptedText);

    const rescueFiles = (await friendShared.vault.list()).filter(({ path, kind }) =>
      kind === 'file' && path.startsWith('Unsynced changes/'));
    expect(rescueFiles).toHaveLength(1);
    expect(await friendShared.vault.readText(rescueFiles[0]!.path)).toContain(LATE_EDIT);
    expect(await friendShared.vault.readText(SHARED_PATH)).toBe(sharedAcceptedText);
    expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
    await appendOwn(OWN_MARKERS[2]);
  }, TEST_TIMEOUT);

  it(REMOVAL_SCENARIO, async () => {
    const sharedConnections = [
      ...openRawSockets(friendShared),
      ...friendShared.feedSockets.filter(({ socket }) => socket.readyState === WebSocket.OPEN),
    ];
    expect(openRawSockets(friendShared)).toHaveLength(1);
    const kickedSocket = openRawSockets(friendShared)[0]!;

    await owner.api.removePerson(sharedVaultId, friend.capabilities.auth.user.id);
    const commitReturnedAt = performance.now();
    await waitFor(() => kickedSocket.closedAt !== undefined,
      'removal kick did not close the friend document socket', 5_000);
    expect(Math.max(0, kickedSocket.closedAt! - commitReturnedAt)).toBeLessThanOrEqual(5_000);
    await waitFor(() => friendShared.engine.getStatus().state === 'off',
      'removed shared binding did not finish access-loss cleanup');
    await friendShared.engine.accessSettled;
    await waitFor(() => sharedConnections.every(({ socket }) => socket.readyState === WebSocket.CLOSED),
      'not every friend shared-vault connection closed');

    expect(await friendShared.vault.stat(SHARED_PATH)).toBeNull();
    expect(friendShared.vault.calls).toContainEqual({ method: 'trash', path: SHARED_PATH });
    const rescueFiles = (await friendShared.vault.list()).filter(({ path, kind }) =>
      kind === 'file' && path.startsWith('Unsynced changes/'));
    expect(rescueFiles.length).toBeGreaterThanOrEqual(1);
    const rescuedTexts = await Promise.all(rescueFiles.map(({ path }) => friendShared.vault.readText(path)));
    expect(rescuedTexts.some((text) => text.includes(LATE_EDIT))).toBe(true);
    expect((await friend.api.listVaults({ includeShared: true })).vaults
      .some(({ id }) => id === sharedVaultId)).toBe(false);
    expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
    await appendOwn(OWN_MARKERS[3]);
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

async function signIn(address: string, deviceName: string): Promise<SignedInDevice> {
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
    email: address,
  });
  const form = await browser.get(locationOf(requested));
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(address, before),
  });
  expect(locationOf(verified)).toBe('/auth/done');
  const done = await browser.get(locationOf(verified));
  const code = extract(await done.text(), /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'fallback code');
  await expect(flow.completeFromTypedCode(code)).resolves.toMatchObject({ kind: 'signed_in' });
  flow.dispose();
  const api = new SyncApi(fetchTransport, sessions, URL_, 5_000);
  return { sessions, api, capabilities: await api.capabilities() };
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
  const store = await openLocalStore(`akashic-sharing-e2e-${runtimes.length}`, new IDBFactory());
  const feedSockets: Runtime['feedSockets'] = [];
  const rawDocSockets: Runtime['rawDocSockets'] = [];
  class InstrumentedDocWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const record: SocketRecord<WebSocket> = { path: `document:${new URL(url).pathname}`, socket: this };
      rawDocSockets.push(record);
      this.addEventListener('open', () => { record.openedAt = performance.now(); });
      this.addEventListener('close', () => { record.closedAt = performance.now(); });
    }
  }
  const engine = new SyncEngine({
    api: auth.api,
    store,
    adapter: vault,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: () => ({ render: async () => null }),
    openFeedSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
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
  const runtime = { auth, vault, store, engine, binding, feedSockets, rawDocSockets };
  runtimes.push(runtime);
  const plan = planBinding(
    await inventoryLocalNotes(vault),
    await auth.api.getTree(binding.vaultId),
    vault.configDir,
  );
  const result = await engine.bind(binding, plan, () => undefined);
  if (!result.committed) throw new Error('E2E sharing binding was not committed');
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

function openRawSockets(runtime: Runtime): Array<SocketRecord<WebSocket>> {
  return runtime.rawDocSockets.filter(({ socket }) => socket.readyState === WebSocket.OPEN);
}

async function appendOwn(marker: string): Promise<void> {
  const document = requireDoc(friendOwn, ownNoteId);
  document.getText(TEXT_KEY).insert(document.getText(TEXT_KEY).length, ` ${marker}`);
  ownExpectedText += ` ${marker}`;
  await waitFor(async () => await persistedText(ownNoteId) === ownExpectedText,
    'friend own-vault edit did not reach Python persistence');
  expect(friendOwnSocket.socket.readyState).toBe(WebSocket.OPEN);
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

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mailFiles(): Set<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  return new Set(readdirSync(MAIL));
}

async function emailCode(address: string, before: Set<string>): Promise<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  let code: string | undefined;
  await waitFor(() => {
    for (const name of readdirSync(MAIL)) {
      if (before.has(name)) continue;
      const message = readFileSync(`${MAIL}/${name}`, 'utf8');
      if (!message.startsWith(`To: ${address}\n`)) continue;
      code = /sign-in code is ([0-9]{6})/.exec(message)?.[1];
      if (code !== undefined) return true;
    }
    return false;
  }, `No sign-in email arrived for ${address}`, 2_000);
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
