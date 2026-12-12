// Sharing part of an Akashic folder on three devices — owner devices A and B and a second
// account C — through the real API and relay, including the 0.6-client refusal. Run only
// through scripts/e2e.sh; the ordinary unit suite has no KAPI_E2E_URL.
//
// Budgets (a suite-position flake is a budget): each account signs in once and every scenario
// reuses the same three device sessions and engines (the owner email allows 3 codes per 15 min);
// each engine keeps one storage reader (60 reads/min per session), and every poll below waits at
// least 20 ms between local checks and 250 ms between server reads.
import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { editorInfoField } from 'obsidian';
import type * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { CLIENT_REVISION_HEADER } from '../../src/client/contract';
import type { HttpTransport } from '../../src/client/transport';
import { AccountSync } from '../../src/sync/accountSync';
import { SyncApi } from '../../src/sync/api';
import { embeddedCompanions, groupFolderName, noteBasename } from '../../src/sync/companions';
import type { NodeView, OpResult, TreeOp } from '../../src/sync/contract';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { openRegistry, type Registry } from '../../src/sync/registry';
import { RootActionCoordinator } from '../../src/sync/rootActionCoordinator';
import { RootActions, type ShareTarget } from '../../src/sync/rootActions';
import { openLocalStore, type LocalStore } from '../../src/sync/store';
import { deferred } from '../helpers';
import { MemoryVault } from '../memoryVault';
import { Notice } from '../stubs/obsidian';
import {
  ensureActiveMember,
  fetchTransport,
  persistedText,
  serverSyncObservations,
  signInDevice,
  waitFor,
  type SignedInDevice,
} from './support';

const URL_ = process.env.KAPI_E2E_URL;
const OWNER_EMAIL = 'e2e-owner@example.com';
const FRIEND_EMAIL = 'e2e-member@example.com';
const UNKNOWN_EMAIL = 'nesting-unknown@example.com';
const OWNER_NAME = 'E2E Owner';
const TEST_TIMEOUT = 90_000;
const KICK_BOUND_MS = 5_000;
const SERVER_POLL_MS = 250;

const OUTER = 'ARNestOuter-1a2b';
const SHARED = 'ARNestShared-2c3d';
const SHARED_NOTE = 'ARNestNote-3e4f.md';
const SHARED_NOTE_TEXT = 'AR_NEST_NOTE_TEXT_4a5b';
const SHARED_FILE = 'ARNestFile-5c6d.bin';
const OWNER_EDIT = 'AR_NEST_OWNER_EDIT_6e7f';
const FRIEND_EDIT = 'AR_NEST_FRIEND_EDIT_7a8b';
const TYPING = 'ARNestTyping-8c9d';
const TYPED_NOTE = 'ARNestTyped-9eaf.md';
const TYPED_BASE = 'AR_NEST_TYPED_BASE_a1b2';
const TYPED_BEFORE = 'AR_NEST_BEFORE_b3c4';
const TYPED_DURING = 'AR_NEST_DURING_c5d6';
const TYPED_AFTER = 'AR_NEST_AFTER_d7e8';
const RENAMING = 'ARNestRename-e9fa';
const OLD_NOTE = 'ARNestOld-f1a2.md';
const RENAMED_NOTE = 'ARNestRenamed-a3b4.md';
const RENAME_TEXT = 'AR_NEST_RENAME_TEXT_b5c6';
const EMBED_NOTE = 'ARNestEmbed-c7d8.md';
const EMBED_IMAGE = 'ARNestImage-d9ea.png';
const EMBED_TEXT = `AR_NEST_EMBED_TEXT_ebfc ![[${EMBED_IMAGE}]]`;
const DELETED = 'ARNestDeleted-fd0e';
const DELETED_NOTE = 'ARNestDeletedNote-0f1a.md';
const DELETED_TEXT = 'AR_NEST_DELETED_TEXT_1b2c';
const SHARED_BYTES = patternedBytes(96 * 1024, 41);
const IMAGE_BYTES = patternedBytes(12 * 1024, 59);

interface DocSocketRecord {
  socket: WebSocket;
  openedAt: number;
  closedAt?: number;
  /** Per-document close signals (Hocuspocus CLOSE or the relay's akashic-close) by node id. */
  documentClosedAt: Map<string, number[]>;
}

interface FeedSocketRecord {
  path: string;
  protocols: string[];
  socket: WebSocket;
  sent: string[];
  received: Array<{ at: number; data: string }>;
}

interface Runtime {
  label: string;
  auth: SignedInDevice;
  vault: MemoryVault;
  registry: Registry;
  engine: SyncEngine;
  actions: RootActions;
  account: AccountSync;
  /** Every store the engine opened; like main.ts, each openStore call opens a fresh one. */
  stores: LocalStore[];
  feedSockets: FeedSocketRecord[];
  docSockets: DocSocketRecord[];
  hooks: { adoption?: (step: string) => Promise<void> };
  /** Every adoption step this engine reached, in order (diagnostics only). */
  steps: string[];
}

let deviceA: SignedInDevice;
let deviceB: SignedInDevice;
let deviceC: SignedInDevice;
let a: Runtime;
let b: Runtime;
let c: Runtime;
let installSequence = 0x300;
let outerId = '';
let sharedId = '';
let typingId = '';
let renamingId = '';
let embedNoteId = '';
let embedImageId = '';
let deletedId = '';
let friendCursor = 0;
let friendCursorAfterOuter = 0;
let sharedText = SHARED_NOTE_TEXT;
let typedText = TYPED_BASE;

beforeAll(async () => {
  if (URL_ === undefined) return;
  Object.assign(globalThis, { window: globalThis });
  await ensureActiveMember(OWNER_EMAIL, FRIEND_EMAIL);
  deviceA = await signInDevice(OWNER_EMAIL, 'E2E Nesting Device A', installId());
  deviceB = await signInDevice(OWNER_EMAIL, 'E2E Nesting Device B', installId());
  deviceC = await signInDevice(FRIEND_EMAIL, 'E2E Nesting Friend C', installId());
  a = await createRuntime('A', deviceA);
  b = await createRuntime('B', deviceB);
  c = await createRuntime('C', deviceC);
  friendCursor = await c.registry.accountCursor();

  // One outer Akashic folder holds every item a scenario later shares.
  await a.vault.createFolder(OUTER);
  await a.vault.writeText(`${OUTER}/${SHARED}/${SHARED_NOTE}`, SHARED_NOTE_TEXT);
  await a.vault.writeBinary(`${OUTER}/${SHARED}/${SHARED_FILE}`, SHARED_BYTES);
  await a.vault.writeText(`${OUTER}/${TYPING}/${TYPED_NOTE}`, TYPED_BASE);
  await a.vault.writeText(`${OUTER}/${RENAMING}/${OLD_NOTE}`, RENAME_TEXT);
  await a.vault.writeText(`${OUTER}/${EMBED_NOTE}`, EMBED_TEXT);
  await a.vault.writeBinary(`${OUTER}/${EMBED_IMAGE}`, IMAGE_BYTES);
  await a.vault.writeText(`${OUTER}/${DELETED}/${DELETED_NOTE}`, DELETED_TEXT);
  const outer = await a.actions.makeAkashic(OUTER, 'folder');
  if (outer === null) throw new Error('Setup was cancelled');
  outerId = outer.rootId;
  for (const [path, text] of [
    [`${OUTER}/${SHARED}/${SHARED_NOTE}`, SHARED_NOTE_TEXT],
    [`${OUTER}/${TYPING}/${TYPED_NOTE}`, TYPED_BASE],
    [`${OUTER}/${RENAMING}/${OLD_NOTE}`, RENAME_TEXT],
    [`${OUTER}/${EMBED_NOTE}`, EMBED_TEXT],
    [`${OUTER}/${DELETED}/${DELETED_NOTE}`, DELETED_TEXT],
  ] as const) await waitForRootFile(b, outerId, path, text, 60_000);
  await waitForBinary(b.vault, `${OUTER}/${SHARED}/${SHARED_FILE}`, SHARED_BYTES, 60_000);
  await waitForBinary(b.vault, `${OUTER}/${EMBED_IMAGE}`, IMAGE_BYTES, 60_000);
  await Promise.all([a.engine.rootsSettled(), b.engine.rootsSettled()]);
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const runtime of [c, b, a]) if (runtime !== undefined) await stopRuntime(runtime);
  if (outerId !== '' && deviceA !== undefined) {
    if ((await deviceA.api.listRoots()).some(({ id }) => id === outerId)) await deviceA.api.trashRoot(outerId);
  }
  deviceA?.sessions.dispose();
  deviceB?.sessions.dispose();
  deviceC?.sessions.dispose();
}, TEST_TIMEOUT);

describe.skipIf(!URL_)('live sharing of part of an Akashic folder on three devices', () => {
  it('share a sub-folder: B hands it over with zero transfers', async () => {
    const before = await deviceA.api.getTree(outerId);
    const folder = nodeAt(before.nodes, SHARED);
    const movedIds = [nodeAt(before.nodes, `${SHARED}/${SHARED_NOTE}`).id, nodeAt(before.nodes, `${SHARED}/${SHARED_FILE}`).id];
    const disk = await diskUnder(b.vault, `${OUTER}/${SHARED}`);
    const server = await serverSyncObservations();
    const spies = transferSpies(deviceB);

    sharedId = await a.actions.shareItem(target(SHARED, 'folder'), { email: FRIEND_EMAIL, role: 'editor', withRoots: [] });
    expect(sharedId).not.toBe(outerId);
    for (const runtime of [a, b]) await waitForMounted(runtime, sharedId, outerId, `${OUTER}/${SHARED}`);
    await Promise.all([a.engine.rootsSettled(), b.engine.rootsSettled()]);

    // The real engines resolve the mounted top and everything below it to the nested root.
    for (const runtime of [a, b]) {
      expect(runtime.engine.rootForPath(`${OUTER}/${SHARED}`)?.rootId).toBe(sharedId);
      expect(runtime.engine.rootForPath(`${OUTER}/${SHARED}/${SHARED_NOTE}`)?.rootId).toBe(sharedId);
      expect(runtime.engine.rootForPath(`${OUTER}/${TYPING}`)?.rootId).toBe(outerId);
      expect(runtime.engine.rootRecord(sharedId)?.mount).toEqual({ parentRootId: outerId, mountNodeId: folder.id });
      expect(runtime.engine.mountedPath(sharedId)).toBe(`${OUTER}/${SHARED}`);
    }
    expect(spies.startUpload).not.toHaveBeenCalled();
    expect(spies.putPiece).not.toHaveBeenCalled();
    expect(spies.commitUpload).not.toHaveBeenCalled();
    expect(spies.downloadRange).not.toHaveBeenCalled();
    expect(spies.applyOps.mock.calls.flatMap(([, operations]) => operations)
      .filter(({ type }) => type === 'create' || type === 'delete')).toEqual([]);
    expect(await serverSyncObservations()).toEqual(server);
    expect(await diskUnder(b.vault, `${OUTER}/${SHARED}`)).toEqual(disk);

    const parent = await deviceA.api.getTree(outerId);
    expect(parent.nodes.find(({ id }) => id === folder.id)?.mount).toEqual({ rootId: sharedId, kind: 'folder' });
    expect(parent.nodes.some(({ parent_id }) => parent_id === folder.id)).toBe(false);
    expect((await deviceA.api.getTree(sharedId)).nodes.map(({ id }) => id).sort()).toEqual([...movedIds].sort());
  }, TEST_TIMEOUT);

  it('C sees only the sub-folder under Shared with me and edits converge', async () => {
    const invitation = (await deviceC.api.myInvitations()).invitations.find(({ vaultId }) => vaultId === sharedId);
    expect(invitation).toMatchObject({ vaultName: SHARED, fromName: OWNER_NAME, role: 'editor', companions: [] });
    await c.actions.acceptInvitation(invitation!.id);
    const placed = `Shared with me/${OWNER_NAME} · ${SHARED}`;
    await waitForRootFile(c, sharedId, `${placed}/${SHARED_NOTE}`, SHARED_NOTE_TEXT);
    await waitForBinary(c.vault, `${placed}/${SHARED_FILE}`, SHARED_BYTES, TEST_TIMEOUT);

    expect(c.engine.rootRecord(sharedId)).toMatchObject({ path: placed, role: 'editor' });
    expect(c.engine.rootRecord(sharedId)?.mount).toBeUndefined();
    expect(c.engine.rootRecord(outerId)).toBeNull();
    expect(await filesIn(c.vault)).toEqual([`${placed}/${SHARED_FILE}`, `${placed}/${SHARED_NOTE}`]);
    const visible = await deviceC.api.listRoots();
    expect(visible.find(({ id }) => id === sharedId)).toMatchObject({ parent: null, role: 'editor', ownerName: OWNER_NAME });
    expect(visible.some(({ id }) => id === outerId)).toBe(false);
    await expect(deviceC.api.getTree(outerId)).rejects.toMatchObject({ code: 'not_found' });

    const noteId = await nodeIdIn(sharedId, SHARED_NOTE);
    const [ownerDoc, friendDoc] = await Promise.all([attachLive(a, noteId), attachLive(c, noteId)]);
    await waitFor(() => docText(ownerDoc) === SHARED_NOTE_TEXT && docText(friendDoc) === SHARED_NOTE_TEXT,
      'shared note baseline did not converge');
    ownerDoc.getText(TEXT_KEY).insert(0, `${OWNER_EDIT} `);
    friendDoc.getText(TEXT_KEY).insert(friendDoc.getText(TEXT_KEY).length, ` ${FRIEND_EDIT}`);
    sharedText = `${OWNER_EDIT} ${SHARED_NOTE_TEXT} ${FRIEND_EDIT}`;
    await waitFor(() => docText(ownerDoc) === sharedText && docText(friendDoc) === sharedText,
      'owner and friend edits did not converge');
    await waitFor(async () => await persistedText(noteId) === sharedText, 'converged text was not persisted',
      15_000, SERVER_POLL_MS);
    a.engine.detach(noteId);
    c.engine.detach(noteId);
  }, TEST_TIMEOUT);

  it('typing on B across the split lands in the nested root', async () => {
    const path = `${OUTER}/${TYPING}/${TYPED_NOTE}`;
    const noteId = await nodeIdIn(outerId, `${TYPING}/${TYPED_NOTE}`);
    const { dom, restore: restoreDom } = installDom();
    const { EditorState } = await import('@codemirror/state');
    const { EditorView } = await import('@codemirror/view');
    const { syncEditorExtension } = await import('../../src/sync/editor');
    const view = new EditorView({
      parent: dom.document.body as unknown as HTMLElement,
      state: EditorState.create({ doc: await b.vault.readText(path), extensions: [
        editorInfoField.init(() => ({ file: { path } }) as never),
        syncEditorExtension(b.engine),
      ] }),
    });
    const type = (marker: string) => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: ` ${marker}` } });
      typedText = `${typedText} ${marker}`;
    };
    try {
      await waitFor(() => b.engine.awareness(noteId) !== null, 'editor did not bind to the note');
      type(TYPED_BEFORE);
      await waitFor(async () => await persistedText(noteId) === typedText, 'typing before the split was not persisted',
        15_000, SERVER_POLL_MS);

      // B pauses its handover after the subtree is copied into the nested store; typing continues.
      const paused = deferred<void>();
      const resume = deferred<void>();
      let armed = true;
      b.hooks.adoption = async (step) => {
        if (!armed || step !== 'imported') return;
        armed = false;
        paused.resolve();
        await resume.promise;
      };
      try {
        typingId = await a.actions.shareItem(target(TYPING, 'folder'), { email: UNKNOWN_EMAIL, role: 'viewer', withRoots: [] });
        await within(paused.promise, 30_000, 'B never reached the copied step of its handover');
        type(TYPED_DURING);
      } finally {
        resume.resolve();
        b.hooks.adoption = undefined;
      }
      await waitForMounted(b, typingId, outerId, `${OUTER}/${TYPING}`);
      await waitFor(() => b.engine.runtime(typingId)?.ydoc(noteId)?.getText(TEXT_KEY).toString() === typedText,
        'typing during the handover did not reach the nested root');
      type(TYPED_AFTER);

      await waitFor(async () => await persistedText(noteId) === typedText, 'typing across the split was not persisted once',
        30_000, SERVER_POLL_MS);
      await waitForMounted(a, typingId, outerId, `${OUTER}/${TYPING}`);
      await waitFor(async () => await a.vault.readText(path) === typedText, 'the typing did not reach device A');
      expect(view.state.doc.toString()).toBe(typedText);
      expect(b.engine.rootForPath(path)?.rootId).toBe(typingId);
      expect(b.engine.runtime(outerId)?.ydoc(noteId) ?? null).toBeNull();
      expect((await deviceA.api.getTree(typingId)).nodes.map(({ id }) => id)).toEqual([noteId]);
      expect(await filesUnder(b.vault, `${OUTER}/${TYPING}`)).toEqual([path]);
    } finally {
      view.destroy();
      await dom.happyDOM.close();
      restoreDom();
    }
  }, TEST_TIMEOUT);

  it('a rename queued on B at the split lands once', async () => {
    expect(Reflect.get(globalThis, 'document')).toBe(NODE_DOCUMENT);
    const oldPath = `${OUTER}/${RENAMING}/${OLD_NOTE}`;
    const newPath = `${OUTER}/${RENAMING}/${RENAMED_NOTE}`;
    const noteId = await nodeIdIn(outerId, `${RENAMING}/${OLD_NOTE}`);
    const queued = deferred<void>();
    const release = deferred<void>();
    const original = deviceB.api.applyOps.bind(deviceB.api);
    const sent: Array<{ rootId: string; operations: TreeOp[]; results: OpResult[] }> = [];
    vi.spyOn(deviceB.api, 'applyOps').mockImplementation(async (rootId, operations) => {
      if (operations.some((operation) => operation.node_id === noteId && operation.type === 'rename')) {
        queued.resolve();
        await release.promise;
      }
      const response = await original(rootId, operations);
      sent.push({ rootId, operations, results: response.results });
      return response;
    });
    try {
      await b.vault.rename(oldPath, newPath);
      b.vault.emit({ type: 'rename', oldPath, path: newPath, kind: 'file' });
      await within(queued.promise, 15_000, 'the rename never reached B\'s outgoing queue');
      renamingId = await a.actions.shareItem(target(RENAMING, 'folder'), { email: UNKNOWN_EMAIL, role: 'viewer', withRoots: [] });
    } finally {
      release.resolve();
    }
    for (const runtime of [a, b]) await waitForMounted(runtime, renamingId, outerId, `${OUTER}/${RENAMING}`);
    await waitFor(async () => (await deviceA.api.getTree(renamingId)).nodes
      .some(({ id, name }) => id === noteId && name === RENAMED_NOTE), 'the rename did not land in the nested root',
    15_000, SERVER_POLL_MS);
    await waitFor(async () => await a.vault.stat(newPath) !== null && await a.vault.stat(oldPath) === null,
      'the rename did not reach device A');
    await b.engine.rootsSettled();

    const renames = sent.filter(({ operations }) => operations.some((operation) =>
      operation.node_id === noteId && operation.type === 'rename'));
    const statuses = (rootId: string) => renames.filter((call) => call.rootId === rootId)
      .flatMap(({ operations, results }) => operations.filter((operation) => operation.node_id === noteId)
        .map((operation) => results.find(({ op_id }) => op_id === operation.op_id)?.status));
    expect(statuses(renamingId)).toEqual(['ok']);
    expect(statuses(outerId).every((status) => status === 'moved')).toBe(true);
    expect(sent.flatMap(({ operations }) => operations)
      .filter(({ type, node_id }) => node_id === noteId || type === 'create' || type === 'delete')
      .every(({ type }) => type === 'rename')).toBe(true);
    const nested = await deviceA.api.getTree(renamingId);
    expect(nested.nodes.map(({ id, name }) => ({ id, name }))).toEqual([{ id: noteId, name: RENAMED_NOTE }]);
    expect((await deviceA.api.getTree(outerId)).nodes.some(({ id }) => id === noteId)).toBe(false);
    for (const runtime of [a, b]) {
      expect(await filesUnder(runtime.vault, `${OUTER}/${RENAMING}`)).toEqual([newPath]);
      expect(await runtime.vault.readText(newPath)).toBe(RENAME_TEXT);
    }
  }, TEST_TIMEOUT);

  it("role change on the outer folder kicks C's nested connections", async () => {
    await deviceA.api.invite(outerId, FRIEND_EMAIL, 'editor');
    const invitation = (await deviceC.api.myInvitations()).invitations.find(({ vaultId }) => vaultId === outerId);
    expect(invitation).toMatchObject({ vaultName: OUTER, role: 'editor' });
    await c.actions.acceptInvitation(invitation!.id);
    const outerPath = `Shared with me/${OWNER_NAME} · ${OUTER}`;
    await waitFor(() => c.engine.rootRecord(outerId)?.path === outerPath, 'C did not hold the outer folder');
    // The sub-folder C already held moves to its mount; the other nested roots arrive mounted.
    for (const [rootId, sub] of [[sharedId, SHARED], [typingId, TYPING], [renamingId, RENAMING]] as const) {
      await waitForMounted(c, rootId, outerId, `${outerPath}/${sub}`, TEST_TIMEOUT);
    }
    const inheritedNote = await nodeIdIn(typingId, TYPED_NOTE);
    const inheritedText = await persistedText(inheritedNote);
    await waitForRootFile(c, typingId, `${outerPath}/${TYPING}/${TYPED_NOTE}`, inheritedText);
    // A live attach stands in for an open editor, so that note's disk copy is Obsidian's to save.
    await waitFor(async () => await c.vault.stat(`${outerPath}/${SHARED}/${SHARED_NOTE}`) !== null,
      'the sub-folder did not move to its mount on C');
    expect(await c.vault.stat(`Shared with me/${OWNER_NAME} · ${SHARED}`)).toBeNull();

    const directNote = await nodeIdIn(sharedId, SHARED_NOTE);
    const [inheritedDoc, directDoc] = await Promise.all([attachLive(c, inheritedNote), attachLive(c, directNote)]);
    await waitFor(() => docText(inheritedDoc) === inheritedText && docText(directDoc) === sharedText,
      'C did not attach both nested notes');
    await waitFor(() => openDocument(c, inheritedNote) && openDocument(c, directNote),
      'C has no open relay connection for its nested notes');
    await waitFor(() => subscribed(c, typingId) && subscribed(c, sharedId), 'C is not subscribed to its nested roots');
    const feedReceived = c.feedSockets.map(({ received }) => received.length);

    const requestSentAt = performance.now();
    const changed = await deviceA.api.setRole(outerId, deviceC.capabilities.auth.user.id, 'viewer');
    expect(changed.role).toBe('viewer');
    await assertDocumentClosedWithin(c, inheritedNote, requestSentAt);
    await assertRevokedWithin(c, typingId, requestSentAt, feedReceived);
    await waitFor(() => c.engine.isReadOnly(`${outerPath}/${TYPING}/${TYPED_NOTE}`),
      'C was not view-only on the nested root it reaches through the outer folder');

    // C's own editor grant on the first sub-folder is untouched by the outer folder's change.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(revokedSince(c, feedReceived)).not.toContain(sharedId);
    expect(documentClosedSince(c, directNote, requestSentAt)).toBe(false);
    expect(c.engine.isReadOnly(`${outerPath}/${SHARED}/${SHARED_NOTE}`)).toBe(false);
    c.engine.detach(inheritedNote);
    c.engine.detach(directNote);

    // Leaving the outer folder keeps the directly granted sub-folder, re-placed under Shared with me.
    const standalone = `Shared with me/${OWNER_NAME} · ${SHARED}`;
    await deviceA.api.removePerson(outerId, deviceC.capabilities.auth.user.id);
    await waitFor(() => c.engine.rootRecord(outerId) === null && c.engine.rootRecord(typingId) === null
      && c.engine.rootRecord(renamingId) === null, 'C kept roots it lost with the outer folder', 30_000);
    await waitFor(() => c.engine.rootRecord(sharedId)?.path === standalone
      && c.engine.rootRecord(sharedId)?.mount === undefined, 'the sub-folder was not re-placed under Shared with me');
    await waitFor(async () => await c.vault.stat(`${standalone}/${SHARED_NOTE}`) !== null
      && await c.vault.stat(`${standalone}/${SHARED_FILE}`) !== null, "the sub-folder's files did not survive on C");
    await waitFor(async () => (await filesUnder(c.vault, outerPath)).length === 0,
      "the outer folder's files stayed on C's disk");
  }, TEST_TIMEOUT);

  it("removing C from the sub-folder closes C's connections within 5 s", async () => {
    const standalone = `Shared with me/${OWNER_NAME} · ${SHARED}`;
    const path = `${standalone}/${SHARED_NOTE}`;
    const noteId = await nodeIdIn(sharedId, SHARED_NOTE);
    const document = await attachLive(c, noteId);
    await waitFor(() => docText(document) === sharedText, 'C did not attach the shared note');
    await waitFor(() => openDocument(c, noteId), 'C has no open relay connection for the shared note');
    await waitFor(() => subscribed(c, sharedId), 'C is not subscribed to the sub-folder');
    const feedReceived = c.feedSockets.map(({ received }) => received.length);
    const notice = `${OWNER_NAME} stopped sharing ${SHARED} with you`;
    const notices = noticeCount(notice);

    const requestSentAt = performance.now();
    await deviceA.api.removePerson(sharedId, deviceC.capabilities.auth.user.id);
    await assertDocumentClosedWithin(c, noteId, requestSentAt);
    await assertRevokedWithin(c, sharedId, requestSentAt, feedReceived);

    await waitFor(() => c.engine.rootRecord(sharedId) === null, 'C still holds the sub-folder');
    await waitFor(async () => await c.vault.stat(path) === null, "the sub-folder's files stayed on C's disk");
    expect(c.vault.calls.some((call) => call.method === 'trash'
      && (call.path === path || path.startsWith(`${call.path}/`)))).toBe(true);
    expect((await deviceC.api.listRoots()).some(({ id }) => id === sharedId)).toBe(false);
    expect(noticeCount(notice) - notices).toBe(1);
    // The owner's devices keep the sub-folder.
    expect(a.engine.rootForPath(`${OUTER}/${SHARED}/${SHARED_NOTE}`)?.rootId).toBe(sharedId);
  }, TEST_TIMEOUT);

  it('share a note with its image: C sees both and the embed resolves', async () => {
    friendCursorAfterOuter = await c.registry.accountCursor();
    const notePath = `${OUTER}/${EMBED_NOTE}`;
    const imagePath = `${OUTER}/${EMBED_IMAGE}`;
    const cache = await metadataCacheFor(a.vault);
    const candidates = await embeddedCompanions(cache as never, cache.file(notePath) as never, a.engine,
      async (id) => (await deviceA.api.people(id)).people);
    expect(candidates).toEqual([expect.objectContaining({
      path: imagePath, rootId: outerId, rel: EMBED_IMAGE, name: EMBED_IMAGE, isImage: true })]);

    embedNoteId = await a.actions.shareItem(target(EMBED_NOTE, 'file'), {
      email: FRIEND_EMAIL,
      role: 'viewer',
      withRoots: [],
      companions: candidates,
    });
    const invitations = (await deviceC.api.myInvitations()).invitations;
    const invitation = invitations.find(({ vaultId }) => vaultId === embedNoteId);
    expect(invitation).toMatchObject({ vaultName: EMBED_NOTE, fromName: OWNER_NAME, role: 'viewer' });
    expect(invitation!.companions).toEqual([expect.objectContaining({ name: EMBED_IMAGE, kind: 'file' })]);
    embedImageId = invitation!.companions[0]!.rootId;
    expect(invitations.some(({ vaultId }) => vaultId === embedImageId)).toBe(false);

    await c.actions.acceptInvitation(invitation!.id);
    const folder = `Shared with me/${groupFolderName(OWNER_NAME, noteBasename(EMBED_NOTE))}`;
    await waitForRootFile(c, embedNoteId, `${folder}/${EMBED_NOTE}`, EMBED_TEXT);
    await waitFor(() => c.engine.rootRecord(embedImageId) !== null, 'the embedded image root did not reach C');
    await waitForBinary(c.vault, `${folder}/${EMBED_IMAGE}`, IMAGE_BYTES, TEST_TIMEOUT);
    expect(c.engine.rootRecord(embedNoteId)?.path).toBe(`${folder}/${EMBED_NOTE}`);
    expect(c.engine.rootRecord(embedImageId)?.path).toBe(`${folder}/${EMBED_IMAGE}`);
    expect(await filesIn(c.vault)).toEqual([`${folder}/${EMBED_NOTE}`, `${folder}/${EMBED_IMAGE}`].sort());

    // Obsidian's shortest-path rule resolves the bare-name embed to the image beside the note.
    const received = await metadataCacheFor(c.vault);
    const embeds = received.getFileCache(received.file(`${folder}/${EMBED_NOTE}`))?.embeds ?? [];
    expect(embeds.map(({ link }) => received.getFirstLinkpathDest(link, `${folder}/${EMBED_NOTE}`)?.path))
      .toEqual([`${folder}/${EMBED_IMAGE}`]);

    for (const runtime of [a, b]) {
      await waitForMounted(runtime, embedNoteId, outerId, notePath);
      await waitForMounted(runtime, embedImageId, outerId, imagePath);
      expect(await runtime.vault.readText(notePath)).toBe(EMBED_TEXT);
      expect(equalBytes(await runtime.vault.readBinary(imagePath), IMAGE_BYTES)).toBe(true);
    }
  }, TEST_TIMEOUT);

  it('owner deletes the shared sub-folder → C gets one notice; restoring brings it back', async () => {
    deletedId = await a.actions.shareItem(target(DELETED, 'folder'), { email: FRIEND_EMAIL, role: 'editor', withRoots: [] });
    const invitation = (await deviceC.api.myInvitations()).invitations.find(({ vaultId }) => vaultId === deletedId);
    await c.actions.acceptInvitation(invitation!.id);
    const placed = `Shared with me/${OWNER_NAME} · ${DELETED}`;
    await waitForRootFile(c, deletedId, `${placed}/${DELETED_NOTE}`, DELETED_TEXT);
    await waitForMounted(a, deletedId, outerId, `${OUTER}/${DELETED}`);
    const notice = `${OWNER_NAME} stopped sharing ${DELETED} with you`;
    const notices = noticeCount(notice);

    const folder = `${OUTER}/${DELETED}`;
    const entries = (await a.vault.list()).filter(({ path }) => path === folder || path.startsWith(`${folder}/`))
      .sort((left, right) => right.path.length - left.path.length);
    await a.vault.trash(folder);
    for (const entry of entries) a.vault.emit({ type: 'delete', path: entry.path, kind: entry.kind });

    await waitFor(() => c.engine.rootRecord(deletedId) === null, 'C still holds the deleted sub-folder', 30_000);
    await waitFor(async () => await c.vault.stat(`${placed}/${DELETED_NOTE}`) === null,
      "the deleted sub-folder's files stayed on C's disk");
    const afterDelete = noticeCount(notice) - notices;
    const trash = await deviceA.api.listTrash(outerId);
    const entry = trash.entries.find(({ name }) => name === DELETED);
    expect(entry).toBeDefined();
    expect((await deviceA.api.listRootTrash()).some(({ id }) => id === deletedId)).toBe(false);

    const operation: TreeOp = { op_id: newId(), type: 'restore', node_id: entry!.node_id, parent_id: entry!.original_parent_id };
    const restored = await deviceA.api.applyOps(outerId, [operation]);
    expect(restored.results).toMatchObject([{ op_id: operation.op_id, status: 'ok' }]);

    await waitFor(() => c.engine.rootRecord(deletedId) !== null, 'the restored sub-folder did not return to C', 30_000);
    // 3A keeps C's cached note in the old folder's rescue folder, so the return may keep both names.
    const restoredPath = c.engine.rootRecord(deletedId)!.path;
    expect([placed, `${placed} (2)`]).toContain(restoredPath);
    await waitForRootFile(c, deletedId, `${restoredPath}/${DELETED_NOTE}`, DELETED_TEXT);
    await waitForMounted(a, deletedId, outerId, folder, TEST_TIMEOUT);
    await waitForRootFile(a, deletedId, `${folder}/${DELETED_NOTE}`, DELETED_TEXT);
    // Notices are process-wide; each device's removal records how many notices it raised.
    const removals = [a, b, c].flatMap((runtime) => runtime.steps
      .filter((step) => step.startsWith(`stopRoot removed ${deletedId.slice(0, 6)}`)).map((step) => `${runtime.label}: ${step}`));
    expect({ afterDelete, afterRestore: noticeCount(notice) - notices }, `notices by device: ${JSON.stringify(removals)}`)
      .toEqual({ afterDelete: 1, afterRestore: 1 });
    // The owner's other device holds the restored sub-folder at its mount again.
    await waitForMounted(b, deletedId, outerId, folder, TEST_TIMEOUT);
    await waitForRootFile(b, deletedId, `${folder}/${DELETED_NOTE}`, DELETED_TEXT);
  }, 180_000);

  it('0.6 client is refused and deletes nothing', async () => {
    const ownerOld = revisionApi(deviceA, 6);
    const friendOld = revisionApi(deviceC, 6);
    const nested = [sharedId, typingId, renamingId, embedNoteId, embedImageId, deletedId];
    const [outerBefore, sharedBefore] = await Promise.all([deviceA.api.getTree(outerId), deviceA.api.getTree(sharedId)]);
    const mount = outerBefore.nodes.find(({ mount: view }) => view?.rootId === sharedId)!;
    const insideMount = sharedBefore.nodes.find(({ name }) => name === SHARED_NOTE)!;

    await expect(ownerOld.getTree(outerId)).rejects.toMatchObject({ code: 'update_required' });
    await expect(ownerOld.getFeed(outerId, 0)).rejects.toMatchObject({ code: 'update_required' });
    // What a 0.6 client that misread the split would send: deletes of the mount and of a node it still
    // believes is in the outer folder.
    for (const node of [mount, insideMount]) {
      await expect(ownerOld.applyOps(outerId, [{ op_id: newId(), type: 'delete', node_id: node.id,
        expected_revision: node.revision }])).rejects.toMatchObject({ code: 'update_required' });
    }
    expect(await deviceA.api.getTree(outerId)).toEqual(outerBefore);
    expect(await deviceA.api.getTree(sharedId)).toEqual(sharedBefore);

    const oldRoots = (await ownerOld.listRoots()).map(({ id }) => id);
    expect(oldRoots).toContain(outerId);
    expect(oldRoots.filter((id) => nested.includes(id))).toEqual([]);
    expect((await deviceA.api.listRoots()).map(({ id }) => id)).toEqual(expect.arrayContaining(nested));

    expect((await friendOld.listRoots()).map(({ id }) => id).filter((id) => nested.includes(id))).toEqual([]);
    expect((await deviceC.api.listRoots()).map(({ id }) => id)).toEqual(expect.arrayContaining([deletedId, embedNoteId]));
    expect((await friendOld.listPlacements()).map(({ rootId }) => rootId).filter((id) => nested.includes(id))).toEqual([]);
    expect((await deviceC.api.listPlacements()).map(({ rootId }) => rootId))
      .toEqual(expect.arrayContaining([deletedId, embedNoteId]));
    // A page that carries the split outer folder answers 426 (the update notice); one that carries only
    // nested roots is empty at revision 6 and full at revision 7.
    await expect(friendOld.getAccountFeed(friendCursor)).rejects.toMatchObject({ code: 'update_required' });
    expect((await deviceC.api.getAccountFeed(friendCursor)).events.map(({ rootId }) => rootId))
      .toEqual(expect.arrayContaining([outerId, sharedId, deletedId, embedNoteId]));
    expect((await friendOld.getAccountFeed(friendCursorAfterOuter)).events).toEqual([]);
    expect((await deviceC.api.getAccountFeed(friendCursorAfterOuter)).events.map(({ rootId }) => rootId))
      .toEqual(expect.arrayContaining([embedNoteId, embedImageId, deletedId]));
  }, TEST_TIMEOUT);
});

function installId(): string {
  return (installSequence++).toString(16).padStart(16, '0');
}

function target(rel: string, kind: 'folder' | 'file'): ShareTarget {
  return { rootId: outerId, rel, name: rel, kind };
}

async function createRuntime(label: string, auth: SignedInDevice): Promise<Runtime> {
  const id = `nesting-e2e-${installSequence++}`;
  const idb = new IDBFactory();
  const vault = new MemoryVault();
  const registry = await openRegistry(id, idb);
  const stores: LocalStore[] = [];
  const feedSockets: FeedSocketRecord[] = [];
  const docSockets: DocSocketRecord[] = [];
  const hooks: Runtime['hooks'] = {};
  const steps: string[] = [];
  class InstrumentedDocWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const record: DocSocketRecord = { socket: this, openedAt: performance.now(), documentClosedAt: new Map() };
      docSockets.push(record);
      this.addEventListener('close', () => { record.closedAt = performance.now(); });
      this.addEventListener('message', (event) => {
        const at = performance.now();
        const data: unknown = event.data;
        if (data instanceof ArrayBuffer) recordDocumentClose(record, new Uint8Array(data), at);
        else if (data instanceof Blob) void data.arrayBuffer().then((buffer) => recordDocumentClose(record, new Uint8Array(buffer), at));
      });
    }
  }
  const engine = new SyncEngine({
    api: auth.api,
    registry,
    openStore: async (name) => {
      const store = await openLocalStore(name, idb);
      stores.push(store);
      return store;
    },
    deleteStore: async (name) => deleteDatabase(idb, name),
    legacyStoreName: `akashic-records-sync:${id}`,
    adapter: vault,
    serviceUrl: URL_!,
    userId: auth.capabilities.auth.user.id,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: () => ({ render: async () => null }),
    onAdoptionStep: async (step) => { steps.push(step); await hooks.adoption?.(step); },
    openFeedSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
      const record: FeedSocketRecord = { path: new URL(url).pathname, protocols: [...protocols], socket, sent: [], received: [] };
      feedSockets.push(record);
      return observedSocket(record);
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
  // Removals record the notices they raised (notices are process-wide) for the failure messages.
  const stopRoot = engine.stopRoot.bind(engine);
  engine.stopRoot = async (rootId, mode) => {
    const before = Notice.messages.length;
    try {
      await stopRoot(rootId, mode);
    } finally {
      steps.push(`stopRoot ${mode} ${rootId.slice(0, 6)} notices+${Notice.messages.length - before}`);
    }
  };
  // Mount failures are retried and never surface in a status; keep them for the failure message.
  const mountRoot = engine.mountRoot.bind(engine);
  engine.mountRoot = async (root) => {
    try {
      await mountRoot(root);
    } catch (error) {
      steps.push(`mount failed: ${error instanceof Error ? (error.stack ?? error.message).split('\n').slice(0, 3).join(' ') : String(error)}`);
      throw error;
    }
  };
  const coordinator = new RootActionCoordinator();
  const actions = new RootActions({
    engine,
    registry,
    api: auth.api,
    coordinator,
    prompt: async ({ actions: choices }) => {
      for (const choice of ['make-local', 'stop', 'move-back']) {
        if (choices.some(({ id: candidate }) => candidate === choice)) return choice;
      }
      return null;
    },
  });
  engine.setRootActions(actions);
  const account = new AccountSync(engine, registry, auth.api, engine.accountFeedHub(), coordinator);
  const runtime: Runtime = { label, auth, vault, registry, engine, actions, account, stores, feedSockets, docSockets, hooks, steps };
  await account.prime();
  await engine.startAll();
  actions.start();
  await account.start();
  return runtime;
}

async function stopRuntime(runtime: Runtime): Promise<void> {
  await runtime.account.stop();
  runtime.actions.stop();
  await runtime.engine.stop();
  for (const store of runtime.stores) store.close();
  runtime.registry.close();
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
  record.socket.addEventListener('message', (event) => {
    record.received.push({ at: performance.now(), data: String(event.data) });
    observed.onmessage?.({ data: event.data });
  });
  record.socket.addEventListener('close', (event) => observed.onclose?.(event));
  record.socket.addEventListener('error', (event) => observed.onerror?.(event));
  return observed;
}

/** Hocuspocus frames start with nodeId or nodeId\0sessionId, then the message type (7 CLOSE, 5 stateless). */
function recordDocumentClose(record: DocSocketRecord, bytes: Uint8Array, at: number): void {
  try {
    const reader = { bytes, offset: 0 };
    const nodeId = readVarString(reader).split('\0', 1)[0]!;
    const type = readVarUint(reader);
    const closing = type === 7 || (type === 5 && readVarString(reader).includes('"akashic-close"'));
    if (closing) record.documentClosedAt.set(nodeId, [...record.documentClosedAt.get(nodeId) ?? [], at]);
  } catch {
    // Frames this decoder does not understand are not close signals.
  }
}

function readVarUint(reader: { bytes: Uint8Array; offset: number }): number {
  let value = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = reader.bytes[reader.offset++];
    if (byte === undefined) throw new Error('truncated frame');
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error('varuint too long');
}

function readVarString(reader: { bytes: Uint8Array; offset: number }): string {
  const length = readVarUint(reader);
  if (reader.offset + length > reader.bytes.length) throw new Error('truncated frame');
  const text = new TextDecoder().decode(reader.bytes.subarray(reader.offset, reader.offset + length));
  reader.offset += length;
  return text;
}

/** True while `runtime` has an open relay socket and the note is attached live through it. */
function openDocument(runtime: Runtime, nodeId: string): boolean {
  return runtime.engine.ydoc(nodeId) !== null
    && runtime.docSockets.some(({ socket }) => socket.readyState === WebSocket.OPEN);
}

function documentClosedSince(runtime: Runtime, nodeId: string, since: number): boolean {
  return runtime.docSockets.filter(({ openedAt }) => openedAt < since).some(({ closedAt, documentClosedAt }) =>
    (closedAt !== undefined && closedAt >= since) || (documentClosedAt.get(nodeId) ?? []).some((time) => time >= since));
}

/**
 * The relay closed `nodeId`'s connection (the whole socket, or that document on a shared socket) no
 * later than five seconds after the mutation request was sent.
 */
async function assertDocumentClosedWithin(runtime: Runtime, nodeId: string, requestSentAt: number): Promise<void> {
  const closedAt = (): number | undefined => {
    const times = runtime.docSockets.filter(({ openedAt }) => openedAt < requestSentAt)
      .flatMap(({ closedAt: socketClosed, documentClosedAt }) =>
      [socketClosed, ...documentClosedAt.get(nodeId) ?? []]
        .filter((time): time is number => time !== undefined && time >= requestSentAt));
    return times.length === 0 ? undefined : Math.min(...times);
  };
  await waitFor(() => closedAt() !== undefined, `the relay connection for ${nodeId.slice(0, 6)} was not closed`,
    Math.max(0, requestSentAt + KICK_BOUND_MS - performance.now()) + 1_000);
  const elapsed = Math.round(closedAt()! - requestSentAt);
  expect(elapsed, `relay connection closed ${elapsed} ms after the request was sent`).toBeLessThanOrEqual(KICK_BOUND_MS);
}

function subscribed(runtime: Runtime, rootId: string): boolean {
  return runtime.feedSockets.some(({ socket, sent }) => socket.readyState === WebSocket.OPEN && sent.some((frame) => {
    try {
      const value = JSON.parse(frame) as { type?: unknown; root_id?: unknown };
      return value.type === 'subscribe' && value.root_id === rootId;
    } catch {
      return false;
    }
  }));
}

function revokedSince(runtime: Runtime, counts: number[]): string[] {
  return runtime.feedSockets.flatMap(({ received }, index) => received.slice(counts[index] ?? 0).flatMap(({ data }) => {
    try {
      const value = JSON.parse(data) as { type?: unknown; root_id?: unknown };
      return value.type === 'revoked' && typeof value.root_id === 'string' ? [value.root_id] : [];
    } catch {
      return [];
    }
  }));
}

/** The feed revoked `rootId`'s subscription (or closed the socket) within five seconds of the request. */
async function assertRevokedWithin(runtime: Runtime, rootId: string, requestSentAt: number, counts: number[]): Promise<void> {
  const revokedAt = (): number | undefined => {
    const times = runtime.feedSockets.flatMap(({ received }, index) => received.slice(counts[index] ?? 0)
      .filter(({ data }) => {
        try {
          const value = JSON.parse(data) as { type?: unknown; root_id?: unknown };
          return value.type === 'revoked' && value.root_id === rootId;
        } catch {
          return false;
        }
      }).map(({ at }) => at));
    return times.length === 0 ? undefined : Math.min(...times);
  };
  await waitFor(() => revokedAt() !== undefined, `the feed did not revoke ${rootId.slice(0, 6)}`,
    Math.max(0, requestSentAt + KICK_BOUND_MS - performance.now()) + 1_000);
  const elapsed = Math.round(revokedAt()! - requestSentAt);
  expect(elapsed, `feed subscription revoked ${elapsed} ms after the request was sent`).toBeLessThanOrEqual(KICK_BOUND_MS);
}

function noticeCount(message: string): number {
  return Notice.messages.filter((text) => text === message).length;
}

function transferSpies(auth: SignedInDevice) {
  return {
    startUpload: vi.spyOn(auth.api, 'startUpload'),
    putPiece: vi.spyOn(auth.api, 'putPiece'),
    commitUpload: vi.spyOn(auth.api, 'commitUpload'),
    downloadRange: vi.spyOn(auth.api, 'downloadRange'),
    applyOps: vi.spyOn(auth.api, 'applyOps'),
  };
}

async function waitForMounted(
  runtime: Runtime,
  rootId: string,
  parentRootId: string,
  path: string,
  timeout = 30_000,
): Promise<void> {
  const state = async () => {
    const record = runtime.engine.rootRecord(rootId);
    return {
      mount: record?.mount?.parentRootId === parentRootId,
      adoptionNeeded: record?.adoptionNeeded === true,
      path: record?.path === path,
      resolved: runtime.engine.rootForPath(path)?.rootId === rootId,
      status: runtime.engine.runtime(rootId)?.getStatus().state ?? 'not held',
      adoption: (await runtime.registry.pendingAdoptions()).find((adoption) => adoption.rootId === rootId)?.step ?? null,
      steps: runtime.steps.slice(-12),
      parent: runtime.engine.runtime(parentRootId)?.getStatus().state ?? 'not held',
      error: runtime.engine.status().aggregate.lastError ?? null,
    };
  };
  try {
    await waitFor(async () => {
      const current = await state();
      return current.mount && !current.adoptionNeeded && current.path && current.resolved
        && current.status === 'live' && current.adoption === null;
    }, 'not mounted', timeout);
  } catch {
    throw new Error(`device ${runtime.label} did not mount ${rootId.slice(0, 6)}: ${JSON.stringify(await state())}`);
  }
}

async function waitForRootFile(runtime: Runtime, rootId: string, path: string, text: string, timeout = 30_000): Promise<void> {
  await waitFor(async () => runtime.engine.rootRecord(rootId) !== null
    && await runtime.vault.stat(path) !== null
    && await runtime.vault.readText(path) === text,
  `device ${runtime.label}: root file did not reach ${path}`, timeout);
}

async function waitForBinary(vault: MemoryVault, path: string, expected: Uint8Array, timeout: number): Promise<void> {
  await waitFor(async () => (await vault.stat(path))?.size === expected.byteLength
    && equalBytes(await vault.readBinary(path), expected), `file did not arrive at ${path}`, timeout);
}

/**
 * A live attach waits while a root runtime (re)starts after an access check or a handover, as the
 * plugin's editor binding does.
 */
async function attachLive(runtime: Runtime, nodeId: string): Promise<Y.Doc> {
  const attached: { doc?: Y.Doc } = {};
  await waitFor(async () => {
    try {
      attached.doc = await runtime.engine.attach(nodeId, 'live');
      return true;
    } catch (error: unknown) {
      if (!(error instanceof Error) || error.message !== 'Sync engine is not running') throw error;
      return false;
    }
  }, `device ${runtime.label}: the live attach was never accepted`, 15_000, 100);
  return attached.doc!;
}

async function nodeIdIn(rootId: string, relativePath: string): Promise<string> {
  return nodeAt((await deviceA.api.getTree(rootId)).nodes, relativePath).id;
}

function nodeAt(nodes: NodeView[], relativePath: string): NodeView {
  const node = nodes.find((candidate) => nodePath(nodes, candidate) === relativePath);
  if (node === undefined) throw new Error(`No node at ${relativePath}`);
  return node;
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

/** Files outside rescue folders (3A keeps every cached note there on access loss, by design). */
async function filesIn(vault: MemoryVault): Promise<string[]> {
  return (await vault.list()).filter(({ kind, path }) => kind === 'file'
    && !path.startsWith('Unsynced changes/') && !path.includes('/Unsynced changes/')).map(({ path }) => path).sort();
}

async function filesUnder(vault: MemoryVault, folder: string): Promise<string[]> {
  return (await filesIn(vault)).filter((path) => path.startsWith(`${folder}/`));
}

async function diskUnder(vault: MemoryVault, folder: string): Promise<Array<[string, number[]]>> {
  return Promise.all((await filesUnder(vault, folder)).map(async (path) =>
    [path, [...await vault.readBinary(path)]] as [string, number[]]));
}

interface FakeFile { path: string; name: string; basename: string; extension: string; stat: { mtime: number; size: number } }

/**
 * A metadata-cache stand-in over a vault snapshot: embeds parsed from note text, and Obsidian's
 * shortest-path link resolution (a file beside the source wins, else the first by path).
 */
async function metadataCacheFor(vault: MemoryVault) {
  const files = new Map<string, FakeFile>();
  const embeds = new Map<string, Array<{ link: string }>>();
  for (const path of await filesIn(vault)) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    files.set(path, { path, name, stat: (await vault.stat(path))!,
      basename: dot <= 0 ? name : name.slice(0, dot), extension: dot <= 0 ? '' : name.slice(dot + 1) });
    if (name.endsWith('.md')) {
      embeds.set(path, [...(await vault.readText(path)).matchAll(/!\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)]
        .map((match) => ({ link: match[1]! })));
    }
  }
  return {
    file: (path: string): FakeFile => {
      const file = files.get(path);
      if (file === undefined) throw new Error(`No file at ${path}`);
      return file;
    },
    getFileCache: (file: FakeFile) => ({ embeds: embeds.get(file.path) ?? [] }),
    getFirstLinkpathDest: (link: string, source: string): FakeFile | null => {
      const matches = [...files.values()].filter(({ path }) => path === link || path.endsWith(`/${link}`))
        .sort((left, right) => left.path.localeCompare(right.path));
      const folder = source.slice(0, source.lastIndexOf('/') + 1);
      return matches.find(({ path }) => path === `${folder}${link}`) ?? matches[0] ?? null;
    },
  };
}

function revisionApi(auth: SignedInDevice, revision: number): SyncApi {
  const transport: HttpTransport = (request) => fetchTransport({
    ...request,
    headers: { ...request.headers, [CLIENT_REVISION_HEADER]: String(revision) },
  });
  return new SyncApi(transport, auth.sessions, URL_!, 5_000);
}

const DOM_GLOBALS = ['document', 'MutationObserver', 'innerHeight', 'innerWidth', 'requestAnimationFrame',
  'cancelAnimationFrame', 'getComputedStyle', 'getSelection'] as const;
/** What the suite's other scenarios run against: Node's globals, never a closed happy-dom window. */
const NODE_DOCUMENT: unknown = Reflect.get(globalThis, 'document');

/**
 * A happy-dom document for the one real CodeMirror editor; network globals stay Node's. `restore` puts back the
 * globals it replaced once the window is closed.
 */
function installDom(): { dom: Window; restore: () => void } {
  const dom = new Window();
  const saved = DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const restore = (): void => {
    for (const [key, descriptor] of saved) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
  Object.assign(globalThis, {
    document: dom.document,
    MutationObserver: dom.MutationObserver,
    innerHeight: 800,
    innerWidth: 1200,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    getComputedStyle: dom.getComputedStyle.bind(dom),
    getSelection: dom.getSelection.bind(dom),
  });
  return { dom, restore };
}

async function within<T>(promise: Promise<T>, timeout: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`Could not delete ${name}`));
    request.onblocked = () => reject(new Error(`Delete blocked for ${name}`));
  });
}

function docText(document: Y.Doc): string {
  return document.getText(TEXT_KEY).toString();
}

function patternedBytes(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let index = 0; index < size; index++) data[index] = (index * 31 + seed) & 0xff;
  return data;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) if (left[index] !== right[index]) return false;
  return true;
}
