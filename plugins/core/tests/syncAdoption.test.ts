// @vitest-environment happy-dom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { startTestServer, type TestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { editorInfoField } from 'obsidian';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import { SyncApiError } from '../src/sync/api';
import { embeddedCompanions } from '../src/sync/companions';
import { DocManager } from '../src/sync/docs';
import { syncEditorExtension } from '../src/sync/editor';
import { sha256Bytes } from '../src/sync/hash';
import { openRegistry, type Registry, type RootRecord } from '../src/sync/registry';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { RootActions, type RootActionsApi } from '../src/sync/rootActions';
import { openLocalStore, type LocalNode, type LocalStore } from '../src/sync/store';
import type { NodeView, TreeOp } from '../src/sync/contract';
import type { RootInfo } from '../src/sync/rootsContract';
import type { TreeSync } from '../src/sync/tree';
import { deferred, flush } from './helpers';
import { MemoryVault } from './memoryVault';

const writeGuard = expect.objectContaining({ check: expect.any(Function), verify: expect.any(Function) });
const R = '1'.repeat(32), N = '2'.repeat(32), M = '3'.repeat(32), NOTE = '4'.repeat(32);
const FILE = '5'.repeat(32), USER = '6'.repeat(32), SESSION = '7'.repeat(32), VERSION = '8'.repeat(32);
const CREATE = '9'.repeat(32), RENAME_OP = 'a'.repeat(32), CREATE_OP = 'b'.repeat(32), LOCAL = 'c'.repeat(32);
const steps = ['begun', 'stopped', 'exported', 'imported', 'copied', 'forgotten', 'registry', 'active', 'started', 'completed'] as const;
const engines: SyncEngine[] = [], stores: LocalStore[] = [], registries: Registry[] = [], servers: TestServer[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const store of stores.splice(0)) store.close();
  for (const registry of registries.splice(0)) registry.close();
  for (const server of servers.splice(0)) await server.stop();
  document.body.replaceChildren(); vi.restoreAllMocks();
});

describe('split adoption', () => {
  it('a deferred drop rechecks absence and leaves a returned destination for the next replay', async () => {
    const f = await fixture();
    await replayDeferred(f.engine);
    const path = 'A/Shared/Note.md';
    await f.vault.trash(path);
    await f.registry.deferVaultChanges([{ type: 'modify', kind: 'file', path }]);
    const pending = await f.registry.deferredVaultChanges();
    const exists = f.vault.pathExists.bind(f.vault);
    let returning = true;
    vi.spyOn(f.vault, 'pathExists').mockImplementation(async (file) => {
      const present = await exists(file);
      if (file === path && returning) {
        returning = false;
        await f.vault.writeText(path, 'base');
      }
      return present;
    });
    await replayDeferred(f.engine);
    expect(await f.registry.deferredVaultChanges()).toEqual(pending);
    await replayDeferred(f.engine);
    expect(await f.registry.deferredVaultChanges()).toEqual([]);
    expect(await f.vault.readText(path)).toBe('base');
  });

  it('a local placement move triggers deferred replay at the committed boundary', async () => {
    const f = await fixture();
    await replayDeferred(f.engine);
    const change = { type: 'rename' as const, kind: 'file' as const,
      oldPath: 'A/Shared/Note.md', path: 'A/Shared/Deferred.md' };
    await f.vault.rename(change.oldPath, change.path);
    await f.registry.deferVaultChanges([change]);
    expect(await f.engine.moveRootLocally(R, 'Moved')).toBe(true);
    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      R, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'Deferred.md' })],
    ]));
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(await f.vault.readText('Moved/Shared/Deferred.md')).toBe('base');
  });

  it.each(['startup', 'ready runtime', 'rename source'] as const)('deferred changes wait for a failed survivor restore (%s)', async (failure) => {
    const f = await fixture();
    await f.split(); await f.engine.rootsSettled();
    vi.spyOn(f.engine.runtime(N)!, 'restoreDeletedRoot').mockRejectedValueOnce(new Error('restore failed'));
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];
    vi.mocked(f.api.downloadRange).mockResolvedValue(new TextEncoder().encode('asset'));
    await f.vault.trash('A');
    await f.engine.stopRoot(R, 'left');
    const path = 'Shared with me/Owner · Shared/Note.md';
    expect(f.engine.rootRecord(N)).toMatchObject({ restorePending: true });
    expect(f.engine.runtime(N)!.canHandleChanges()).toBe(true);
    expect(await f.vault.pathExists(path)).toBe(false);
    await f.registry.deferVaultChanges([failure === 'rename source'
      ? { type: 'rename', kind: 'file', oldPath: path, path: 'Unknown/Gone.md' }
      : { type: 'modify', kind: 'file', path }]);
    const pending = await f.registry.deferredVaultChanges();
    if (failure === 'startup') {
      await f.engine.stop(); f.engine = f.makeEngine();
      const create = vi.spyOn(f.vault, 'createTextFile').mockRejectedValue(new Error('startup restore failed'));
      await expect(f.engine.startAll()).rejects.toThrow('startup restore failed');
      await replayDeferred(f.engine);
      create.mockRestore();
      expect(f.engine.runtime(N)!.canHandleChanges()).toBe(false);
    } else await replayDeferred(f.engine);
    expect.soft(await f.registry.deferredVaultChanges()).toEqual(pending);
    expect(f.engine.rootRecord(N)).toMatchObject({ restorePending: true });
    await f.engine.startRoot(f.engine.rootRecord(N)!); await f.engine.rootsSettled();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(await f.vault.readText(path)).toBe('base');
    expect(f.engine.rootRecord(N)).not.toHaveProperty('restorePending');
    expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops))
      .not.toContainEqual(expect.objectContaining({ type: 'rename', node_id: NOTE }));
  });

  it('a deferred drop waits for a queued survivor placement to rebase its destination', async () => {
    const f = await fixture();
    await f.split(); await f.engine.rootsSettled(); await replayDeferred(f.engine);
    const change = { type: 'rename' as const, kind: 'file' as const,
      oldPath: 'A/Shared/Note.md', path: 'A/Shared/Deferred.md' };
    await f.vault.rename(change.oldPath, change.path);
    await f.registry.deferVaultChanges([change]);
    const pending = await f.registry.deferredVaultChanges();
    const reading = deferred<void>(), checkMissing = deferred<void>(), moved = deferred<void>();
    const finishPlacement = deferred<void>(), dropAttempted = deferred<void>();
    const exists = f.vault.pathExists.bind(f.vault);
    let holdRead = true, dropping = false;
    vi.spyOn(f.vault, 'pathExists').mockImplementation(async (path) => {
      if (path === change.path && holdRead) {
        holdRead = false; reading.resolve(); await checkMissing.promise;
        dropping = true;
      }
      return exists(path);
    });
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (from === 'A/Shared') { moved.resolve(); await finishPlacement.promise; }
    });
    // Observe either the old premature acknowledgement or the fixed queue admission, without a timer.
    const placements = f.engine as unknown as { queuePlacement(task: () => Promise<unknown>): Promise<unknown> };
    const queue = placements.queuePlacement.bind(placements);
    vi.spyOn(placements, 'queuePlacement').mockImplementation((task) => {
      const work = queue(task);
      if (dropping) dropAttempted.resolve();
      return work;
    });
    const complete = f.registry.completeVaultChange.bind(f.registry);
    vi.spyOn(f.registry, 'completeVaultChange').mockImplementation(async (id) => {
      await complete(id);
      if (id === pending[0]!.id && dropping) dropAttempted.resolve();
    });
    const replaying = replayDeferred(f.engine);
    await reading.promise;
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];
    const leaving = f.engine.stopRoot(R, 'left');
    try {
      await moved.promise; checkMissing.resolve(); await dropAttempted.promise;
      expect.soft(await f.registry.deferredVaultChanges()).toEqual(pending);
    } finally { dropping = false; finishPlacement.resolve(); }
    await leaving; await replaying; await f.engine.rootsSettled();
    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops))
      .toContainEqual(expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'Deferred.md' })));
    expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops)
      .filter((op) => op.type === 'rename' && op.node_id === NOTE)).toHaveLength(1);
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(await f.vault.readText('Shared with me/Owner · Shared/Deferred.md')).toBe('base');
  });

  it.each([false, true])('deferred survivor rename follows parent Leave placement (missing: %s)', async (missing) => {
    const f = await fixture();
    f.checkpoint = async (step) => {
      if (step !== 'copied') return;
      await f.vault.rename('A/Shared/Note.md', 'A/Shared/Deferred.md');
      f.vault.emit({ type: 'rename', kind: 'file', oldPath: 'A/Shared/Note.md', path: 'A/Shared/Deferred.md' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(1));
      throw new Error('interrupted copied');
    };
    await expect(f.split()).rejects.toThrow('interrupted copied');
    const [pending] = await f.registry.deferredVaultChanges();
    const path = 'Shared with me/Owner · Shared';
    const start = f.engine.startRoot.bind(f.engine);
    vi.spyOn(f.engine, 'startRoot').mockImplementation(async (record) => {
      if (record.rootId === N) {
        // The placement transaction must address both ends before startup or replay.
        expect.soft(await f.registry.deferredVaultChanges()).toEqual([{ ...pending,
          change: { type: 'rename', kind: 'file', oldPath: `${path}/Note.md`, path: `${path}/Deferred.md` } }]);
      }
      await start(record);
    });
    if (missing) {
      vi.mocked(f.api.downloadRange).mockResolvedValue(new TextEncoder().encode('asset'));
      await f.vault.trash('A');
    }
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];
    await f.engine.stopRoot(R, 'left'); await f.engine.rootsSettled();
    expect(f.engine.runtime(N)!.canHandleChanges()).toBe(true);
    if (missing) {
      // Restore brings back the tracked source; the re-addressed rename's destination never existed there, so the
      // rename is dropped (the note keeps its old name) instead of waiting for unrelated content at that path.
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('base');
      // N1: a later, unrelated file at the old destination is never taken for the note.
      await f.vault.writeText(`${path}/Deferred.md`, 'unrelated');
      await f.engine.stop();
      f.checkpoint = undefined; f.engine = f.makeEngine();
      await f.engine.startAll(); await f.engine.rootsSettled();
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('base');
      expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops))
        .not.toContainEqual(expect.objectContaining({ type: 'rename', node_id: NOTE }));
      const discovered = f.nodes.get(N)!.find((node) => node.name === 'Deferred.md');
      expect(discovered?.kind).toBe('note');
      expect(discovered!.id).not.toBe(NOTE);
      await vi.waitFor(() => expect(f.server.liveText(discovered!.id) ?? f.server.kapi.text(discovered!.id)).toBe('unrelated'));
      return;
    }
    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      N, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'Deferred.md' })],
    ]));
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(await f.vault.readText(`${path}/Deferred.md`)).toBe('base');
    expect(await f.vault.pathExists(`${path}/Note.md`)).toBe(false);
  });

  it.each([false, true])('acknowledges an unaddressable deferred survivor change without sending it (destination exists: %s)', async (existsOnDisk) => {
    const f = await fixture();
    f.checkpoint = async (step) => { if (step === 'copied') throw new Error('interrupted copied'); };
    await expect(f.split()).rejects.toThrow('interrupted copied');
    // Neither path belongs to a known placement: replay has no safe recipient.
    const change = { type: 'rename' as const, kind: 'file' as const, oldPath: 'Unknown/Note.md', path: 'Unknown/Deferred.md' };
    if (existsOnDisk) await f.vault.writeText(change.path, 'local');
    await f.registry.deferVaultChanges([change]);
    const pending = await f.registry.deferredVaultChanges();
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];
    const replayed = deferred<void>();
    const exists = f.vault.pathExists.bind(f.vault);
    vi.spyOn(f.vault, 'pathExists').mockImplementation(async (path) => {
      if (path === change.path) replayed.resolve();
      return exists(path);
    });
    await f.engine.stopRoot(R, 'left'); await f.engine.rootsSettled();
    await replayed.promise;
    expect(pending).toHaveLength(1);
    // Outside every root the change is local-only (or its destination is gone): acknowledged, never replayed later.
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    await f.engine.stop();
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('stopped copied survivor resumes after parent Leave and sends its preserved edit once', async () => {
    const f = await fixture();
    const edit = new Y.Doc(); Y.applyUpdate(edit, f.base);
    edit.getText('content').insert(4, ' preserved');
    f.checkpoint = async (step) => {
      if (step !== 'active') return;
      const nested = await f.nested();
      await nested.appendUpdate(NOTE, Y.encodeStateAsUpdate(edit));
      await f.vault.createFolder('A/Shared/New');
      await nested.mutate({ putNodes: [local(CREATE, 'New', 'folder', null)], enqueueOps: [
        { op_id: CREATE_OP, node_id: CREATE, type: 'create', kind: 'folder', parent_id: null, name: 'New' },
      ] });
      vi.mocked(f.api.getTree).mockRejectedValueOnce(new SyncApiError('network', 'Offline'));
    };
    await expect(f.split()).rejects.toThrow('Offline');
    expect((await f.registry.pendingAdoptions())[0]?.step).toBe('copied');
    const runtime = f.engine.runtime(N)!;
    expect(runtime.canHandleChanges()).toBe(false);
    expect(await f.vault.pathExists('A/Shared')).toBe(true);
    const entered = deferred<void>(), resume = deferred<void>();
    const originalStart = runtime.start.bind(runtime);
    const start = vi.spyOn(runtime, 'start').mockImplementation(async (...args) => {
      entered.resolve(); await resume.promise;
      await originalStart(...args);
    });
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];

    const leaving = f.engine.stopRoot(R, 'left');
    await entered.promise;
    const alsoStarting = [f.engine.startRoot(f.engine.rootRecord(N)!), f.engine.startRoot(f.engine.rootRecord(N)!)];
    resume.resolve();
    await leaving;
    await Promise.all(alsoStarting);
    expect(f.engine.rootRecord(N)).toMatchObject({ path: 'Shared with me/Owner · Shared' });
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    expect(f.engine.rootRecord(N)!.restorePending).toBeUndefined();
    expect(runtime.canHandleChanges()).toBe(true);
    // Calls arriving while startup is blocked must not double-start the survivor.
    expect(start).toHaveBeenCalledOnce();
    expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([N, [expect.objectContaining({ op_id: CREATE_OP })]]);
    await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base preserved'));
    edit.destroy();
  });

  it('partial survivor restore retries its unfinished note write without emptying the relay', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => { if (step === 'forgotten') throw new Error('interrupted forgotten'); };
    await expect(f.split()).rejects.toThrow('interrupted forgotten');
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null }];
    vi.mocked(f.api.downloadRange).mockResolvedValue(new TextEncoder().encode('asset'));
    await f.vault.trash('A');
    vi.spyOn(f.vault, 'processText').mockRejectedValueOnce(new Error('write failed after create'));
    await f.engine.stopRoot(R, 'left');
    const path = 'Shared with me/Owner · Shared/Note.md';
    expect(f.engine.rootRecord(N)).toMatchObject({ restorePending: true });
    // Even at the interrupted boundary, creation must have written the durable text.
    expect.soft(await f.vault.readText(path)).toBe('base');
    await f.engine.stop();
    f.checkpoint = undefined;
    f.engine = f.makeEngine();
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect.soft(await f.vault.readText(path)).toBe('base');
    expect(f.engine.rootRecord(N)).not.toHaveProperty('restorePending');
    const attached = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe(attached.getText('content').toString()));
    expect.soft(f.server.liveText(NOTE)).toBe('base');
    await f.server.flush(NOTE);
    expect.soft(f.server.kapi.text(NOTE)).toBe('base');
    expect(f.server.kapi.stores.length).toBeGreaterThan(0);
    for (const stored of f.server.kapi.stores) {
      const received = new Y.Doc(); Y.applyUpdate(received, stored.state);
      expect.soft(received.getText('content').toString()).not.toBe('');
      received.destroy();
    }
  });

  it('an unacknowledged editor update follows the split without counting the stale file twice', async () => {
    const f = await fixture();
    const source = f.parent;
    const doc = await f.engine.attach(NOTE, 'live');
    const release = HocuspocusProvider.prototype.decrementUnsyncedChanges;
    const held: HocuspocusProvider[] = [];
    vi.spyOn(HocuspocusProvider.prototype, 'decrementUnsyncedChanges').mockImplementation(function (this: HocuspocusProvider) {
      held.push(this);
    });
    doc.getText('content').insert(4, ' typed');
    await f.engine.ingestDisk(NOTE, 'base typed');
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('base');
    const before = await source.noteUploads();
    expect(before).toHaveLength(1);
    await f.split(); await f.engine.rootsSettled();
    await f.engine.attach(NOTE, 'live');
    const nested = await f.nested();
    const runtime = f.engine.runtime(N)!;
    const { docs } = runtime as unknown as { docs: DocManager };
    await vi.waitFor(() => expect(held.some((p) => p.awareness === docs.awareness(NOTE))).toBe(true));
    expect(await source.noteUploads()).toEqual([]);
    expect(await nested.noteUploads()).toHaveLength(1);
    expect(await nested.noteUploads()).toEqual(before);
    expect(docs.pendingNoteIds()).toEqual(new Set([NOTE]));
    expect(f.engine.runtime(N)!.ydoc(NOTE)!.getText('content').toString()).toBe('base typed');
    for (const provider of held) {
      if (provider.awareness === docs.awareness(NOTE)) release.call(provider);
    }
    await vi.waitFor(() => expect(docs.pendingNoteIds().size).toBe(0));
    expect(await nested.noteUploads()).toEqual([]);
    expect(f.server.liveText(NOTE)).toBe('base typed');
  });

  it('typing ahead of the unsaved file survives the split hand-over', async () => {
    const f = await fixture();
    const path = 'A/Shared/Note.md';
    // An editor holds the note and its snapshot carries typing Obsidian has not saved yet.
    await f.engine.attach(NOTE, 'live');
    await f.engine.ingestDisk(NOTE, 'base typed');
    expect(await f.vault.readText(path)).toBe('base');

    await f.split(); await f.engine.rootsSettled();
    // The nested root reconciles the note with no editor attached (a one-shot attach aligns and writes back).
    await f.engine.attach(NOTE, 'once');
    await vi.waitFor(async () => expect(await f.vault.readText(path)).toBe('base typed'));

    const nested = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(nested.getText('content').toString()).toBe('base typed'));
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base typed'));
    // Obsidian's later save of the same text plus more is applied once.
    await f.vault.writeText(path, 'base typed more');
    f.vault.emit({ type: 'modify', path, kind: 'file' });
    await vi.waitFor(() => expect(nested.getText('content').toString()).toBe('base typed more'));
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base typed more'));
  });

  it.each(['folder', 'file'] as const)('adoption hands over with zero transfers (%s)', async (kind) => {
    const f = await fixture(kind);
    const before = await disk(f.vault);
    await f.split(); await f.engine.rootsSettled();
    await assertAdopted(f);
    expect(await disk(f.vault)).toEqual(before);
    zeroTransfers(f);
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it.each([
    ['note', 'unchanged'], ['image', 'unchanged'], ['image', 'during hash'],
    ['note', 'replacement note'], ['note', 'changed bytes'],
  ])('sharing a note with its image waits for the in-flight %s mount (%s)', async (which, change) => {
    const f = await fixture('folder', '![[image.png]]', 'bound', 'image.png');
    const note = { path: 'A/Shared/Note.md' };
    const image = { path: 'A/Shared/image.png', name: 'image.png', extension: 'png', stat: await f.vault.stat('A/Shared/image.png') };
    const companions = await embeddedCompanions({
      getFileCache: () => ({ embeds: [{ link: image.name }] }), getFirstLinkpathDest: () => image,
    } as never, note as never, f.engine, async () => [
      { userId: USER, displayName: 'Owner', email: null, inherited: false, role: 'owner' },
    ]);
    expect(companions.map((file) => file.nodeId)).toEqual([FILE]);

    const roots = new Map<string, RootInfo>();
    const mounting = deferred<void>(), resume = deferred<void>();
    let adoption: Promise<void> | undefined;
    const invite = vi.fn(async () => ({}));
    const splitRoot = vi.fn(async (parent: string, nodeId: string, id: string) => {
      const node = f.nodes.get(parent)!.find((n) => n.id === nodeId)!;
      const root: RootInfo = { id, name: node.name, kind: 'file', role: 'owner', ownerName: '',
        parent: { rootId: parent, mountNodeId: nodeId === NOTE ? 'd'.repeat(32) : 'e'.repeat(32) }, leadRootId: null };
      roots.set(nodeId, root);
      f.nodes.set(id, [{ ...node, parent_id: null }]);
      if (nodeId === FILE) {
        // Pause the parent feed after it hides the original id but before the child has a record.
        const moved = roots.get(which === 'note' ? NOTE : FILE)!;
        const mount = { ...f.nodes.get(moved.id)![0]!, id: moved.parent!.mountNodeId, parent_id: M,
          content: null, mount: { rootId: moved.id, kind: moved.kind } };
        f.api.listRoots = async () => [...roots.values()];
        const pending = f.registry.pendingAdoptions.bind(f.registry);
        // Hold every read while this mount is in flight. A status refresh can read
        // pending adoptions first, and a one-shot hold would then miss the mount.
        vi.spyOn(f.registry, 'pendingAdoptions').mockImplementation(async () => {
          if (f.engine.pendingMount(moved.id)) {
            mounting.resolve();
            await resume.promise;
          }
          return pending();
        });
        const publish = () => tree(f.engine).applyRemote([{ seq: 1, kind: 'root.mounted', node_id: mount.id, node: mount }]);
        if (change === 'during hash') {
          const read = f.vault.readBinary.bind(f.vault);
          vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
            const bytes = await read(path);
            adoption = publish();
            await adoption;
            return bytes;
          });
        } else {
          adoption = publish();
          await mounting.promise;
        }
      }
      return root;
    });
    const actions = new RootActions({ engine: f.engine, registry: f.registry, coordinator: new RootActionCoordinator(),
      prompt: async () => null, api: { splitRoot, invite } as unknown as RootActionsApi });
    const sharing = actions.shareItem({ rootId: R, rel: 'Shared/Note.md', name: 'Note', kind: 'file' },
      { email: 'sam@example.test', role: 'viewer', withRoots: [], companions });
    try {
      await Promise.race([mounting.promise, sharing]);
      await flush();
      expect(invite).not.toHaveBeenCalled();
      if (change === 'replacement note') vi.spyOn(f.engine, 'shareableNodeId').mockReturnValue('replacement');
      // Same length, without a vault event or a change to the metadata cache.
      if (change === 'changed bytes') await f.vault.writeText(image.path, 'other');
    } finally {
      resume.resolve();
      await adoption;
    }
    expect(splitRoot.mock.calls.map(([, id]) => id)).toEqual([NOTE, FILE]);
    if (change === 'replacement note' || change === 'changed bytes') {
      await expect(sharing).rejects.toThrow(change === 'replacement note'
        ? 'The shared item changed' : 'The linked file has not finished syncing');
      expect(invite).not.toHaveBeenCalled();
      return;
    }
    expect(await sharing).toBe(roots.get(NOTE)!.id);
    expect(invite).toHaveBeenCalledExactlyOnceWith(roots.get(NOTE)!.id, 'sam@example.test', 'viewer',
      [roots.get(FILE)!.id], expect.any(Object));
  });

  it.each(['folder', 'file'] as const)('a parent started from its registry record hands over with zero transfers (%s)', async (kind) => {
    const f = await fixture(kind, 'base', 'record');
    expect(await f.parent.getBinding()).toMatchObject({ vaultId: R, role: 'owner', userId: USER });
    // Still exercise adoption from a legacy registry-only parent.
    await f.parent.setBinding(null);
    expect(await f.parent.getBinding()).toBeNull();
    expect(f.engine.runtime(R)!.canHandleChanges()).toBe(true);
    const before = await disk(f.vault);
    await f.split(); await f.engine.rootsSettled();
    await assertAdopted(f);
    expect(await (await f.nested()).getBinding()).toMatchObject({ vaultId: N, serviceUrl: 'https://service.test', userId: USER });
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    expect(await disk(f.vault)).toEqual(before);
    zeroTransfers(f);
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('queued ops on handed-over nodes land in the nested root', async () => {
    const f = await fixture();
    await f.vault.rename('A/Shared/Note.md', 'A/Shared/Renamed.md');
    await f.vault.createFolder('A/Shared/New');
    const note = (await f.parent.nodes()).find(({ id }) => id === NOTE)!;
    await f.parent.mutate({ putNodes: [{ ...note, name: 'Renamed.md', path: 'Shared/Renamed.md' },
      local(CREATE, 'Shared/New', 'folder', M)], enqueueOps: [
      { op_id: RENAME_OP, node_id: NOTE, type: 'rename', name: 'Renamed.md', expected_revision: 1, originPath: 'Shared/Note.md' },
      { op_id: CREATE_OP, node_id: CREATE, type: 'create', kind: 'folder', parent_id: M, name: 'New', originPath: 'Shared/New' },
    ] });
    await f.split(); await f.engine.rootsSettled();
    expect(vi.mocked(f.api.applyOps).mock.calls).toEqual([[N, [
      expect.objectContaining({ op_id: RENAME_OP, node_id: NOTE, type: 'rename' }),
      expect.objectContaining({ op_id: CREATE_OP, node_id: CREATE, type: 'create', parent_id: null }),
    ]]]);
    expect(await f.parent.queued()).toEqual([]);
    expect(await f.nested().then((s) => s.queued())).toEqual([]);
    expect(await f.vault.readText('A/Shared/Renamed.md')).toBe('base');
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    zeroTransfers(f);
  });

  it('moved results are re-queued, not recreated', async () => {
    const f = await fixture();
    f.publishSplit();
    await f.parent.mutate({ enqueueOps: [{ op_id: RENAME_OP, node_id: NOTE, type: 'rename', name: 'New.md', expected_revision: 1 }] });
    await tree(f.engine).flush();
    await f.engine.rootsSettled();
    const calls = vi.mocked(f.api.applyOps).mock.calls;
    expect(calls.map(([id]) => id)).toEqual([R, N]);
    expect(calls[1]![1]).toEqual(calls[0]![1]);
    expect(calls.flatMap(([, ops]) => ops).some(({ type }) => type === 'create')).toBe(false);
    expect(await f.parent.queued()).toEqual([]);
    expect(await f.vault.readText('A/Shared/New.md')).toBe('base');
    zeroTransfers(f);
  });

  it('unacked note updates survive the handover', async () => {
    const f = await fixture();
    const doc = new Y.Doc(); Y.applyUpdate(doc, f.base);
    const delta: Uint8Array[] = []; doc.on('update', (u: Uint8Array) => delta.push(u));
    doc.getText('content').insert(4, ' offline');
    await f.parent.appendUpdate(NOTE, delta[0]!);
    await f.split();
    const attached = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base offline'));
    expect(attached.getText('content').toString()).toBe('base offline');
    expect(await f.parent.updates(NOTE)).toEqual([]);
    zeroTransfers(f); doc.destroy();
  });

  it.each([
    { step: 'copied', missing: false }, { step: 'forgotten', missing: false },
    { step: 'active', missing: false }, { step: 'forgotten', missing: true },
  ])('parent Leave preserves the authoritative survivor at $step (missing: $missing) and sends its unsynced data', async ({ step, missing }) => {
    const f = await fixture();
    f.checkpoint = async (current) => { if (current === step) throw new Error(`interrupted:${step}`); };
    await expect(f.split()).rejects.toThrow(`interrupted:${step}`);
    expect(await f.registry.pendingAdoptions()).toEqual([expect.objectContaining({ rootId: N, step: 'copied' })]);
    const nested = await f.nested();
    const edit = new Y.Doc(); Y.applyUpdate(edit, f.base);
    edit.getText('content').insert(4, ' only in the survivor');
    await nested.appendUpdate(NOTE, Y.encodeStateAsUpdate(edit));
    await f.vault.createFolder('A/Shared/New');
    await nested.mutate({ putNodes: [local(CREATE, 'New', 'folder', null)], enqueueOps: [
      { op_id: CREATE_OP, node_id: CREATE, type: 'create', kind: 'folder', parent_id: null, name: 'New' },
    ] });
    await f.registry.setDownloadMode(R, FILE, 'available-offline');
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner', parent: null, leadRootId: null }];
    const sourceBefore = (await f.parent.nodes()).map(({ id }) => id);
    expect(sourceBefore.includes(NOTE)).toBe(step === 'copied');
    if (missing) {
      vi.mocked(f.api.downloadRange).mockResolvedValue(new TextEncoder().encode('asset'));
      await f.vault.trash('A');
    }

    await f.engine.stopRoot(R, 'left');
    expect(f.engine.status().aggregate.lastError ?? null).toBeNull();
    await f.engine.rootsSettled();

    expect(f.engine.rootRecord(N)).toMatchObject({ path: 'Shared with me/Owner · Shared' });
    expect(f.engine.rootRecord(N)!.adoptionNeeded).toBeUndefined();
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    const saved = new Y.Doc(); for (const update of await nested.updates(NOTE)) Y.applyUpdate(saved, update);
    expect(saved.getText('content').toString()).toBe('base only in the survivor');
    expect(Y.encodeStateVector(saved)).toEqual(Y.encodeStateVector(edit));
    expect(await f.registry.downloadMode(N, FILE)).toBe('available-offline');
    expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      N, [expect.objectContaining({ op_id: CREATE_OP, node_id: CREATE })], writeGuard,
    ]);
    const attached = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base only in the survivor'));
    expect(attached.getText('content').toString()).toBe('base only in the survivor');
    expect(await f.vault.pathExists('Shared with me/Owner · Shared/Note.md')).toBe(true);
    edit.destroy(); saved.destroy();
  });

  it.each(['imported', 'copied', 'published'] as const)(
    "loss during copying and copied adoption preserves the survivor's pending editor generation (%s)", async (step) => {
      const f = await fixture();
      f.checkpoint = async (current) => { if (current === (step === 'published' ? 'copied' : step)) throw new Error('interrupted'); };
      await expect(f.split()).rejects.toThrow('interrupted');
      f.checkpoint = undefined;
      const nested = await f.nested();
      const source = step === 'imported' ? f.parent : nested;
      const edit = new Y.Doc(); Y.applyUpdate(edit, f.base);
      edit.getText('content').insert(4, ' pending');
      await source.appendUpdate(NOTE, Y.encodeStateAsUpdate(edit), CREATE);
      await f.registry.addLocalItem(R, 'Shared/Private');
      await f.registry.setDownloadMode(R, M, 'available-offline');
      const survivor: RootInfo = { id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner',
        parent: null, leadRootId: null };
      f.api.listRoots = async () => [survivor];
      if (step === 'imported') await f.vault.trash('A');
      const intent = { id: CREATE_OP, reason: 'left' as const, leadRootId: R, roots: [f.engine.rootRecord(R)!],
        count: 0, moves: [], cleared: [], noticeClaimed: false };
      await f.registry.putCleanup(intent);
      // Inspect the checkpoint before a live relay can acknowledge the generation.
      const start = vi.spyOn(f.engine, 'startRoot').mockResolvedValue(undefined);
      if (step === 'published') {
        vi.spyOn(f.registry, 'completeAdoption').mockRejectedValueOnce(new Error('after publication'));
        const paths = await f.engine.relocateSurvivors(intent, new Map([[N, survivor]]));
        expect(f.engine.rootRecord(N)?.path).toBe('Shared with me/Owner · Shared');
        expect(paths).toContain('A/Shared');
        expect(await f.registry.pendingAdoptions()).toEqual([expect.objectContaining({ rootId: N, step: 'copied' })]);
        // An interrupted caller may have lost the in-memory failure paths.
        expect(await f.engine.sweepLostPlacement(intent, intent.roots[0]!, [], [])).toMatchObject({ gone: false });
        expect(start).not.toHaveBeenCalled();
      }
      const paths = await f.engine.relocateSurvivors(intent, new Map([[N, survivor]]));
      if (step === 'published') {
        expect(paths).toEqual(expect.arrayContaining(['A/Shared', 'Shared with me/Owner · Shared']));
        expect(start).not.toHaveBeenCalled();
        expect(await f.registry.pendingAdoptions()).toEqual([expect.objectContaining({ rootId: N, step: 'copied' })]);
      } else {
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ path: 'Shared with me/Owner · Shared' }));
        expect(await f.registry.pendingAdoptions()).toEqual([]);
      }
      expect(f.engine.rootRecord(N)?.restorePending).toBe(step === 'imported' ? true : undefined);
      expect(await nested.noteUploads()).toEqual([{ nodeId: NOTE, uploadId: CREATE }]);
      expect(await f.parent.noteUploads()).toEqual([]);
      expect(await f.registry.localItems(N)).toEqual(['Private']);
      expect(await f.registry.downloadMode(N, '')).toBe('available-offline');
      const saved = new Y.Doc();
      for (const update of await nested.updates(NOTE)) Y.applyUpdate(saved, update);
      expect(Y.encodeStateVector(saved)).toEqual(Y.encodeStateVector(edit));
      expect(saved.getText('content').toString()).toBe('base pending');
      edit.destroy(); saved.destroy();
    });

  it('parent Leave finishes a copying adoption from the authoritative parent', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => { if (step === 'imported') throw new Error('interrupted:imported'); };
    await expect(f.split()).rejects.toThrow('interrupted:imported');
    expect(await f.registry.pendingAdoptions()).toEqual([expect.objectContaining({ rootId: N, step: 'copying' })]);
    const nested = await f.nested();
    await nested.mutate({ putNodes: [local(LOCAL, 'Partial', 'folder', null)] });
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner', parent: null, leadRootId: null }];

    await f.engine.stopRoot(R, 'left');
    await f.engine.rootsSettled();

    expect(f.engine.rootRecord(N)).toMatchObject({ path: 'Shared with me/Owner · Shared' });
    expect(f.engine.rootRecord(N)!.adoptionNeeded).toBeUndefined();
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    expect((await nested.nodes()).map(({ id }) => id)).not.toContain(LOCAL);
    expect(await f.vault.readText('Shared with me/Owner · Shared/Note.md')).toBe('base');
    expect(f.vault.calls.filter((call) => call.method === 'rename' && call.from === 'A/Shared')).toHaveLength(1);
  });

  it.each(['imported', 'copied', 'forgotten'] as const)('parent Leave resolves a real adoption at %s and routes survivor edits without restart', async (step) => {
    const f = await fixture();
    f.checkpoint = async (current) => { if (current === step) throw new Error(`interrupted:${step}`); };
    await expect(f.split()).rejects.toThrow(`interrupted:${step}`);
    expect(await f.registry.pendingAdoptions()).toHaveLength(1);
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner', parent: null, leadRootId: null }];

    await f.engine.stopRoot(R, 'left');
    await f.engine.rootsSettled();
    const path = 'Shared with me/Owner · Shared';
    await f.vault.rename(`${path}/Note.md`, `${path}/After.md`);
    f.vault.emit({ type: 'rename', kind: 'file', oldPath: `${path}/Note.md`, path: `${path}/After.md` });

    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      N, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'After.md' })], writeGuard,
    ]));
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
  });

  it.each(['imported', 'copied'] as const)('parent Leave replays changes deferred during survivor startup after %s', async (step) => {
    const f = await fixture();
    f.checkpoint = async (current) => { if (current === step) throw new Error(`interrupted:${step}`); };
    await expect(f.split()).rejects.toThrow(`interrupted:${step}`);
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner', parent: null, leadRootId: null }];
    const original = f.engine.startRoot.bind(f.engine);
    vi.spyOn(f.engine, 'startRoot').mockImplementation(async (record) => {
      await original(record);
      if (record.rootId !== N) return;
      const path = `${record.path}/Deferred.md`;
      await f.vault.rename(`${record.path}/Note.md`, path);
      await f.registry.deferVaultChanges([{ type: 'rename', kind: 'file', oldPath: `${record.path}/Note.md`, path }]);
    });

    await f.engine.stopRoot(R, 'left');

    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      N, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'Deferred.md' })], writeGuard,
    ]));
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
  });

  it('restart retires the adoption journal left after the survivor record committed', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => { if (step === 'forgotten') throw new Error('interrupted'); };
    await expect(f.split()).rejects.toThrow('interrupted');
    f.api.listRoots = async () => [{ id: N, name: 'Shared', kind: 'folder', role: 'editor', ownerName: 'Owner', parent: null, leadRootId: null }];
    vi.spyOn(f.registry, 'completeAdoption').mockRejectedValueOnce(new Error('interrupted journal removal'));
    await f.engine.stopRoot(R, 'left');
    await f.engine.stop();
    expect(await f.registry.pendingAdoptions()).toEqual([expect.objectContaining({ rootId: N, step: 'copied' })]);
    expect((await f.registry.roots()).find(({ rootId }) => rootId === N)).toMatchObject({ path: 'Shared with me/Owner · Shared' });

    f.engine = f.makeEngine(); await f.engine.startAll(); await f.engine.rootsSettled();
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    const path = 'Shared with me/Owner · Shared';
    await f.vault.rename(`${path}/Note.md`, `${path}/After.md`);
    f.vault.emit({ type: 'rename', kind: 'file', oldPath: `${path}/Note.md`, path: `${path}/After.md` });
    await vi.waitFor(() => expect(vi.mocked(f.api.applyOps).mock.calls).toContainEqual([
      N, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'After.md' })], writeGuard,
    ]));
  });

  // A background replay can own a provider before the editor binds. The
  // editor installs its local identity together with the CodeMirror binding.
  async function waitForEditorBinding(engine: SyncEngine) {
    await vi.waitFor(() => expect(engine.awareness(NOTE)?.getLocalState()?.user).toBeDefined());
  }

  it.each([false, true])('open editor reattaches to the nested root (disk save: %s)', async (save) => {
    const f = await fixture();
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: 'base', extensions: [
      editorInfoField.init(() => ({ file: { path: 'A/Shared/Note.md' } } as never)), syncEditorExtension(f.engine),
    ] }) });
    await waitForEditorBinding(f.engine);
    view.dispatch({ changes: { from: 4, insert: ' before' } });
    expect(f.engine.runtime(R)!.ydoc(NOTE)!.getText('content').toString()).toBe('base before');
    const paused = deferred<void>(), resume = deferred<void>();
    f.checkpoint = async (step) => { if (step === 'imported') { paused.resolve(); await resume.promise; } };
    const splitting = f.split(); await paused.promise;
    view.dispatch({ changes: { from: view.state.doc.length, insert: ' during' } });
    if (save) {
      await f.vault.writeText('A/Shared/Note.md', view.state.doc.toString());
      f.vault.emit({ type: 'modify', path: 'A/Shared/Note.md', kind: 'file' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(1));
    }
    resume.resolve(); await splitting;
    await vi.waitFor(() => expect(f.engine.runtime(N)!.ydoc(NOTE)?.getText('content').toString()).toBe('base before during'));
    await waitForEditorBinding(f.engine);
    view.dispatch({ changes: { from: view.state.doc.length, insert: ' after' } });
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base before during after'));
    expect(f.engine.runtime(R)!.ydoc(NOTE)).toBeNull();
    expect(view.state.doc.toString()).toBe('base before during after');
    view.destroy(); zeroTransfers(f);
  });

  it('a pre-split rename seen late is applied by the relist', async () => {
    const f = await fixture(); f.publishSplit();
    f.nodes.set(N, f.nodes.get(N)!.map((node) => node.id === NOTE ? { ...node, name: 'Late.md', revision: 2 } : node));
    await f.discover();
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Shared/Late.md')).toBe('base');
    expect(await (await f.nested()).relistRequired()).toBe(false);
    zeroTransfers(f); expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it.each(['imported', 'copied'] as const)('saved editor changes survive adoption restart at %s with their Yjs identity', async (step) => {
    const f = await fixture();
    const path = 'A/Shared/Note.md';
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: 'base', extensions: [
      editorInfoField.init(() => ({ file: { path } } as never)), syncEditorExtension(f.engine),
    ] }) });
    await waitForEditorBinding(f.engine);
    view.dispatch({ changes: { from: 4, insert: ' before' } });
    expect(f.engine.runtime(R)!.ydoc(NOTE)!.getText('content').toString()).toBe('base before');
    const before = Y.encodeStateAsUpdate(f.engine.runtime(R)!.ydoc(NOTE)!);
    const beforeVector = Y.decodeStateVector(Y.encodeStateVector(f.engine.runtime(R)!.ydoc(NOTE)!));
    f.checkpoint = async (current) => {
      if (current !== step) return;
      // Obsidian saves the pre-handover typing, then more typing while detached.
      await f.vault.writeText(path, view.state.doc.toString());
      f.vault.emit({ type: 'modify', path, kind: 'file' });
      view.dispatch({ changes: { from: view.state.doc.length, insert: ' during' } });
      await f.vault.writeText(path, view.state.doc.toString());
      f.vault.emit({ type: 'modify', path, kind: 'file' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(2));
      throw new Error(`crash:${step}`);
    };
    await expect(f.split()).rejects.toThrow(`crash:${step}`);
    expect(await f.vault.readText(path)).toBe('base before during');
    view.destroy(); await f.engine.stop(); f.checkpoint = undefined;
    f.engine = f.makeEngine(); await f.engine.startAll(); await f.engine.rootsSettled();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    const attached = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe('base before during'));
    expect(attached.getText('content').toString()).toBe('base before during');
    expect(await f.vault.readText(path)).toBe('base before during');
    await f.server.flush(NOTE);
    const relay = new Y.Doc(); Y.applyUpdate(relay, f.server.kapi.documents.get(NOTE)!);
    const vector = Y.decodeStateVector(Y.encodeStateVector(relay));
    for (const [client, clock] of beforeVector) expect(vector.get(client)).toBe(clock);
    expect([...vector.values()].reduce((sum, clock) => sum + clock, 0)).toBe('base before during'.length);
    // Reapplying the original identities must be a no-op, not append the earlier typing again.
    const relayState = Y.encodeStateAsUpdate(relay);
    Y.applyUpdate(relay, before);
    expect(Y.encodeStateAsUpdate(relay)).toEqual(relayState);
    expect(Y.encodeStateVector(attached)).toEqual(Y.encodeStateVector(relay));
    expect((await (await f.nested()).nodes()).find((node) => node.id === NOTE)!.handoverBaseline).toBeUndefined();
    relay.destroy(); zeroTransfers(f);
  });

  it.each([
    { step: 'imported', savedEditor: false, replayBeforeWriteBack: false },
    { step: 'copied', savedEditor: false, replayBeforeWriteBack: false },
    { step: 'imported', savedEditor: true, replayBeforeWriteBack: false },
    { step: 'copied', savedEditor: true, replayBeforeWriteBack: false },
    { step: 'imported', savedEditor: false, replayBeforeWriteBack: true },
    { step: 'copied', savedEditor: false, replayBeforeWriteBack: true },
  ])('merges disk and durable edits on adoption restart at $step (saved editor: $savedEditor, replay before write-back: $replayBeforeWriteBack)', async ({ step, savedEditor, replayBeforeWriteBack }) => {
    const f = await fixture('folder', 'abc');
    const path = 'A/Shared/Note.md';
    const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: 'abc', extensions: [
      editorInfoField.init(() => ({ file: { path } } as never)), syncEditorExtension(f.engine),
    ] }) });
    await waitForEditorBinding(f.engine);
    await f.server.replaceText(NOTE, 'abc remote');
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe('abc remote'));
    expect(await f.vault.readText(path)).toBe('abc');
    const before = Y.encodeStateAsUpdate(f.engine.runtime(R)!.ydoc(NOTE)!);
    const beforeVector = Y.decodeStateVector(Y.encodeStateVector(f.engine.runtime(R)!.ydoc(NOTE)!));
    const expected = savedEditor ? 'local abc remote typed' : 'local abc remote';
    f.checkpoint = async (current) => {
      if (current !== step) return;
      if (savedEditor) view.dispatch({ changes: [
        { from: 0, insert: 'local ' }, { from: view.state.doc.length, insert: ' typed' },
      ] });
      await f.vault.writeText(path, savedEditor ? view.state.doc.toString() : 'local abc');
      f.vault.emit({ type: 'modify', path, kind: 'file' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(1));
      throw new Error(`crash:${step}`);
    };
    await expect(f.split()).rejects.toThrow(`crash:${step}`);
    view.destroy(); await f.engine.stop(); f.checkpoint = undefined;
    if (replayBeforeWriteBack) {
      // Hold startup's merged write until the deferred modify has entered ingestion.
      // Reading disk before joining the document lifecycle captures the stale file here.
      const replayEntered = deferred<void>();
      const process = f.vault.processText.bind(f.vault);
      vi.spyOn(f.vault, 'processText').mockImplementation(async (file, update) => {
        if (file === path) await replayEntered.promise;
        await process(file, update);
      });
      const ingest = DocManager.prototype.ingestDisk;
      vi.spyOn(DocManager.prototype, 'ingestDisk').mockImplementation(function (this: DocManager, ...args) {
        if (args[0] === NOTE) replayEntered.resolve();
        return ingest.apply(this, args);
      });
    }
    f.engine = f.makeEngine(); await f.engine.startAll(); await f.engine.rootsSettled();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    const attached = await f.engine.attach(NOTE, 'live');
    await vi.waitFor(() => expect(f.server.liveText(NOTE)).toBe(expected));
    expect(attached.getText('content').toString()).toBe(expected);
    expect(await f.vault.readText(path)).toBe(expected);
    await f.server.flush(NOTE);
    const relay = new Y.Doc(); Y.applyUpdate(relay, f.server.kapi.documents.get(NOTE)!);
    const vector = Y.decodeStateVector(Y.encodeStateVector(relay));
    for (const [client, clock] of beforeVector) expect(vector.get(client)).toBe(clock);
    expect([...vector.values()].reduce((sum, clock) => sum + clock, 0)).toBe(expected.length);
    const relayState = Y.encodeStateAsUpdate(relay);
    Y.applyUpdate(relay, before);
    expect(Y.encodeStateAsUpdate(relay)).toEqual(relayState);
    expect(Y.encodeStateVector(attached)).toEqual(Y.encodeStateVector(relay));
    expect((await (await f.nested()).nodes()).find((node) => node.id === NOTE)!.handoverBaseline).toBeUndefined();
    relay.destroy(); zeroTransfers(f);
  });

  it('download modes and local items follow the subtree', async () => {
    const f = await fixture();
    await f.registry.setDownloadMode(R, M, 'available-offline');
    await f.registry.setDownloadMode(R, LOCAL, 'notes-downloaded');
    await f.registry.addLocalItem(R, 'Shared/private');
    await f.split();
    expect(await f.registry.downloadMode(N, '')).toBe('available-offline');
    expect(await f.registry.downloadMode(R, M)).toBeNull();
    expect(await f.registry.localItems(N)).toEqual(['private']);
    expect(await f.registry.localItems(R)).toEqual([]);
    expect(await f.registry.downloadMode(R, LOCAL)).toBe('notes-downloaded');
  });

  it('an empty split still adopts the mount download mode and local items', async () => {
    const f = await fixture();
    await f.parent.forgetNodes([NOTE, FILE]);
    await f.registry.setDownloadMode(R, M, 'notes-downloaded');
    await f.registry.addLocalItem(R, 'Shared/private');
    f.publishSplit(); f.nodes.set(N, []);
    await f.discover();
    expect(await f.registry.downloadMode(N, '')).toBe('notes-downloaded');
    expect(await f.registry.downloadMode(R, M)).toBeNull();
    expect(await f.registry.localItems(N)).toEqual(['private']);
  });

  it('adopts retained identities after the mount was renamed', async () => {
    const f = await fixture(); f.publishSplit();
    const mount = { ...f.nodes.get(R)![0]!, name: 'Renamed', revision: 2 };
    f.nodes.set(R, [mount]);
    await tree(f.engine).applyRemote([{ seq: 1, kind: 'root.mounted', node_id: M, node: mount }]);
    expect(f.engine.mountedPath(N)).toBe('A/Renamed');
    expect(await f.vault.readText('A/Renamed/Note.md')).toBe('base');
    expect(await f.vault.pathExists('A/Shared')).toBe(false);
    await assertAdopted(f); zeroTransfers(f);
  });

  it('renamed adoption keeps new unsyncable records at the vacated path in the parent', async () => {
    const f = await fixture();
    await f.parent.mutate({ putUnsyncable: [{ nodeId: LOCAL, path: 'Shared/private', kind: 'file', reason: 'preserved-local' }] });
    f.checkpoint = async (step) => { if (step === 'begun') throw new Error('crash'); };
    f.publishSplit();
    const mount = { ...f.nodes.get(R)![0]!, name: 'Renamed', revision: 2 };
    f.nodes.set(R, [mount]);
    await expect(tree(f.engine).applyRemote([{ seq: 1, kind: 'root.mounted', node_id: M, node: mount }])).rejects.toThrow('crash');
    const replacement = { nodeId: CREATE, path: 'Shared/replacement', kind: 'file' as const, reason: 'preserved-local' };
    await f.parent.mutate({ putUnsyncable: [replacement] });
    await f.engine.stop(); f.checkpoint = undefined; f.engine = f.makeEngine();
    await f.engine.startAll();
    expect(await f.parent.unsyncable()).toEqual([replacement]);
    expect(await (await f.nested()).unsyncable()).toEqual([{ nodeId: LOCAL, path: 'private', kind: 'file', reason: 'preserved-local' }]);
    zeroTransfers(f);
  });

  it('a vault rename during adoption reaches the nested root once', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => {
      if (step !== 'imported') return;
      await f.vault.rename('A/Shared/Note.md', 'A/Shared/During.md');
      f.vault.emit({ type: 'rename', kind: 'file', oldPath: 'A/Shared/Note.md', path: 'A/Shared/During.md' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(1));
    };
    await f.split();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(vi.mocked(f.api.applyOps).mock.calls).toEqual([[N, [expect.objectContaining({ type: 'rename', node_id: NOTE, name: 'During.md' })]]]);
    expect(await f.vault.readText('A/Shared/During.md')).toBe('base');
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    zeroTransfers(f);
  });

  it('an attachment renamed during imported keeps one original node without create or upload', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => {
      if (step !== 'imported') return;
      await f.vault.rename('A/Shared/asset.bin', 'A/Shared/During.bin');
      f.vault.emit({ type: 'rename', kind: 'file', oldPath: 'A/Shared/asset.bin', path: 'A/Shared/During.bin' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(1));
    };
    await f.split(); await f.engine.rootsSettled();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    expect(vi.mocked(f.api.applyOps).mock.calls).toEqual([[N, [expect.objectContaining({ type: 'rename', node_id: FILE, name: 'During.bin' })]]]);
    expect(f.nodes.get(N)!.filter((node) => node.kind === 'file')).toEqual([
      expect.objectContaining({ id: FILE, name: 'During.bin' }),
    ]);
    expect((await (await f.nested()).nodes()).filter((node) => node.kind === 'file')).toEqual([
      expect.objectContaining({ id: FILE, path: 'During.bin' }),
    ]);
    expect(await f.vault.readText('A/Shared/During.bin')).toBe('asset');
    expect(await f.vault.pathExists('A/Shared/asset.bin')).toBe(false);
    zeroTransfers(f);
  });

  it('copy failure never forgets the parent before markAdoptionCopied', async () => {
    const f = await fixture();
    vi.spyOn(f.registry, 'markAdoptionCopied').mockImplementationOnce(async () => {
      expect((await f.parent.nodes()).map((n) => n.id)).toContain(NOTE);
      throw new Error('journal unavailable');
    });
    await expect(f.split()).rejects.toThrow('journal unavailable');
    expect((await f.registry.pendingAdoptions())[0]?.step).toBe('copying');
    await f.engine.stop(); f.engine = f.makeEngine(); await f.engine.startAll();
    await assertAdopted(f); zeroTransfers(f);
  });

  it('account discovery waits for a durable parent mount before adoption', async () => {
    const f = await fixture(); f.publishSplit();
    const root = (await f.api.listRoots!()).find((r) => r.id === N)!;
    await f.engine.mountRoot(root);
    await vi.waitFor(() => expect(f.engine.runtime(N)).not.toBeNull());
    await f.engine.rootsSettled(); await assertAdopted(f); zeroTransfers(f);
    expect(tree(f.engine).trackedNodes().has(NOTE)).toBe(false);
  });

  it('a failed nested startup resumes the copied adoption in the same session', async () => {
    const f = await fixture();
    const getTree = f.api.getTree;
    let fail = true;
    f.api.getTree = vi.fn(async (id) => {
      if (id === N && fail) { fail = false; throw new SyncApiError('network', 'Offline'); }
      return getTree(id);
    });
    await expect(f.split()).rejects.toThrow('Offline');
    expect((await f.registry.pendingAdoptions())[0]?.step).toBe('copied');
    expect(f.engine.runtime(N)!.canHandleChanges()).toBe(false);
    await f.discover();
    expect(f.engine.runtime(N)!.canHandleChanges()).toBe(true);
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    await assertAdopted(f); zeroTransfers(f);
  });

  it('vault creates and deletes during adoption replay once in the nested root', async () => {
    const f = await fixture();
    f.checkpoint = async (step) => {
      if (step !== 'imported') return;
      await f.vault.createFolder('A/Shared/New');
      f.vault.emit({ type: 'create', path: 'A/Shared/New', kind: 'folder' });
      await f.vault.trash('A/Shared/asset.bin');
      f.vault.emit({ type: 'delete', path: 'A/Shared/asset.bin', kind: 'file' });
      await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toHaveLength(2));
    };
    await f.split();
    await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
    const ops = vi.mocked(f.api.applyOps).mock.calls;
    expect(ops.every(([id]) => id === N)).toBe(true);
    expect(ops.flatMap(([, batch]) => batch).map((op) => op.type)).toEqual(['create', 'delete']);
    expect(await f.vault.pathExists('A/Shared/New')).toBe(true);
    expect(await f.vault.pathExists('A/Shared/asset.bin')).toBe(false);
  });

  it('moved upload starts follow their durable transfer into the nested root', async () => {
    const f = await fixture(); f.publishSplit();
    const sha = await sha256Bytes(new TextEncoder().encode('edited'));
    vi.mocked(f.api.startUpload).mockImplementation(async (rootId, request) => {
      if (rootId === R) throw new SyncApiError('moved', 'Moved', { rootId: N });
      const node = { ...f.nodes.get(N)!.find((n) => n.id === FILE)!, content: {
        version_id: VERSION, sha256: sha, size: 6, seq: 2, thumbnail: false,
      } };
      expect(request.node_id).toBe(FILE);
      f.nodes.set(N, f.nodes.get(N)!.map((n) => n.id === FILE ? node : n));
      return { status: 'committed', upload_id: null, missing: [], piece_bytes: 4194304,
        result: { node, version_id: VERSION, replaced: null } };
    });
    await f.vault.writeText('A/Shared/asset.bin', 'edited');
    await f.engine.runtime(R)!.handleChange({ type: 'modify', path: 'Shared/asset.bin', kind: 'file' });
    await vi.waitFor(() => expect(f.engine.runtime(N)).not.toBeNull());
    await f.engine.rootsSettled();
    expect(vi.mocked(f.api.startUpload).mock.calls.map(([rootId]) => rootId)).toEqual([R, N]);
    const calls = vi.mocked(f.api.startUpload).mock.calls;
    expect(calls[1]![1].intent_id).toBe(calls[0]![1].intent_id);
    expect(await f.parent.transfers()).toEqual([]);
    expect(await (await f.nested()).transfers()).toEqual([]);
    expect(f.api.putPiece).not.toHaveBeenCalled(); expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(await f.vault.readText('A/Shared/asset.bin')).toBe('edited');
  });

  it('subtree export imports every durable local record idempotently', async () => {
    const f = await fixture();
    const state = (await f.parent.fileStates())[0]!;
    await f.parent.putFileState({ ...state, status: 'placeholder', placeholderPath: 'Shared/asset.bin', placeholderHistory: ['Shared/asset.bin'] });
    await f.parent.putContentThumbnail({ key: `${FILE}:${state.sha256}`, nodeId: FILE, sha256: state.sha256!, data: new Uint8Array([1, 2]), type: 'image/jpeg', fetchedAt: 5 });
    await f.parent.putTransfer({ nodeId: FILE, uploadId: null, intentId: LOCAL, sha256: state.sha256!, size: 5, baseVersionId: VERSION, queuedAt: 8 });
    await f.parent.mutate({ putUnsyncable: [{ nodeId: LOCAL, kind: 'file', path: 'Shared/private', reason: 'preserved-local' }],
      putPendingHooks: [{ nodeId: FILE, kind: 'fileContentChanged' }],
      putBindingJournal: [{ id: `${R}:remote:${FILE}`, vaultId: R, nodeId: FILE, kind: 'file', action: 'remote', stage: 'done', path: 'Shared/asset.bin', conflictPath: 'Shared/copy.bin' }],
      putDeferred: [{ key: 'feed:2', event: { seq: 2, kind: 'node.upsert', node_id: NOTE, node: f.nodes.get(R)!.find((n) => n.id === NOTE)! } }],
    });
    const data = await f.parent.exportSubtree(M, 'folder');
    const destination = await openLocalStore('roundtrip', new IDBFactory()); stores.push(destination);
    await destination.importSubtree(data); await destination.importSubtree(data);
    expect(await destination.updates(NOTE)).toEqual([f.base]);
    expect(await destination.fileStates()).toEqual([{ ...state, status: 'placeholder', placeholderPath: 'asset.bin', placeholderHistory: ['asset.bin'] }]);
    expect(await destination.contentThumbnail(FILE, state.sha256!)).toEqual(await f.parent.contentThumbnail(FILE, state.sha256!));
    expect(await destination.transfers()).toEqual(await f.parent.transfers());
    expect(await destination.unsyncable()).toEqual([{ nodeId: LOCAL, kind: 'file', path: 'private', reason: 'preserved-local' }]);
    expect(await destination.pendingHooks()).toEqual([{ nodeId: FILE, kind: 'fileContentChanged' }]);
    expect(await destination.bindingJournal()).toEqual([expect.objectContaining({ path: 'asset.bin', conflictPath: 'copy.bin' })]);
    expect(await destination.deferred()).toEqual([]);
    expect(await destination.relistRequired()).toBe(true); expect(await destination.cursor()).toBe(0);
    await f.parent.forgetNodes(data.nodeIds);
    expect(await f.parent.fileStates()).toEqual([]); expect(await f.parent.transfers()).toEqual([]);
    expect(await f.parent.contentThumbnail(FILE, state.sha256!)).toBeNull(); expect(await f.parent.updates(NOTE)).toEqual([]);
    expect(await f.parent.unsyncable()).toEqual([]); expect(await f.parent.pendingHooks()).toEqual([]);
    expect(await f.parent.bindingJournal()).toEqual([]); expect(await f.parent.deferred()).toEqual([]);
  });

  it.each((['folder', 'file'] as const).flatMap((kind) => steps.map((step) => [kind, step] as const)))(
    'adoption resumes after a crash at every step (%s, %s)', (kind, step) => crashAndResume(kind, step, 'bound'));

  it.each((['folder', 'file'] as const).flatMap((kind) => steps.map((step) => [kind, step] as const)))(
    'adoption under a record-started parent resumes after a crash at every step (%s, %s)',
    (kind, step) => crashAndResume(kind, step, 'record'));
});

async function crashAndResume(kind: 'folder' | 'file', step: typeof steps[number], start: ParentStart): Promise<void> {
  const f = await fixture(kind, 'base', start);
  const doc = new Y.Doc(); Y.applyUpdate(doc, f.base);
  doc.getText('content').insert(4, ' offline');
  const update = Y.encodeStateAsUpdate(doc);
  await f.parent.appendUpdate(NOTE, update);
  f.checkpoint = async (current) => { if (current === step) throw new Error(`crash:${step}`); };
  await expect(f.split()).rejects.toThrow(`crash:${step}`);
  await f.engine.stop(); f.checkpoint = undefined;
  f.engine = f.makeEngine(); await f.engine.startAll(); await f.engine.rootsSettled();
  await assertAdopted(f);
  const nested = await f.nested();
  const restored = new Y.Doc(); for (const u of await nested.updates(NOTE)) Y.applyUpdate(restored, u);
  expect(restored.getText('content').toString()).toBe('base offline');
  expect(Y.encodeStateVector(restored)).toEqual(Y.encodeStateVector(doc));
  const updates = await nested.updates(NOTE);
  expect(new Set(updates.map((u) => [...u].join(','))).size).toBe(updates.length);
  expect(await f.registry.pendingAdoptions()).toEqual([]);
  // First online reconciliation now replays the cache without waiting for an editor.
  await vi.waitFor(async () => {
    expect(await f.vault.readText(kind === 'folder' ? 'A/Shared/Note.md' : 'A/Note.md')).toBe('base offline');
    expect(f.server.liveText(NOTE) ?? f.server.kapi.text(NOTE)).toBe('base offline');
  });
  zeroTransfers(f); doc.destroy(); restored.destroy();
}

/** 'record': started the way AccountSync starts a root it receives, from its registry record with nothing bound locally. */
type ParentStart = 'bound' | 'record';

async function fixture(kind: 'folder' | 'file' = 'folder', baseText = 'base', start: ParentStart = 'bound', assetName = 'asset.bin') {
  const idb = new IDBFactory(), registry = await openRegistry('adoption', idb); registries.push(registry);
  const parent = await openLocalStore('parent', idb); stores.push(parent);
  const server = await startTestServer(); servers.push(server);
  const doc = new Y.Doc(); doc.getText('content').insert(0, baseText);
  const base = Y.encodeStateAsUpdate(doc); doc.destroy(); server.kapi.documents.set(NOTE, base);
  const path = kind === 'folder' ? 'Shared/Note.md' : 'Note.md';
  const asset = `Shared/${assetName}`;
  const vault = new MemoryVault({ [`A/${path}`]: baseText, ...(kind === 'folder' ? { [`A/${asset}`]: 'asset' } : {}) });
  const hash = await sha256Bytes(new TextEncoder().encode(baseText));
  const assetHash = await sha256Bytes(new TextEncoder().encode('asset'));
  const note = { ...local(NOTE, path, 'note', kind === 'folder' ? M : null), syncedSha256: hash, diskBaseline: base };
  const file = { ...local(FILE, asset, 'file', M), syncedSha256: assetHash,
    contentVersionId: VERSION, contentSeq: 1, contentSize: 5, contentThumbnail: false, ...(await vault.stat(`A/${asset}`)) };
  const initial = kind === 'folder' ? [local(M, 'Shared', 'folder', null), note, file] : [note];
  await parent.mutate({ putNodes: initial }); await parent.appendUpdate(NOTE, base);
  if (kind === 'folder') await parent.putFileState({ nodeId: FILE, versionId: VERSION, sha256: assetHash,
    size: file.size, mtime: file.mtime, status: 'synced', pinned: false, seq: 1 });
  const parentRecord: RootRecord = { rootId: R, name: 'A', kind: 'folder', role: 'owner', ownerName: '', storeName: 'parent', path: 'A', state: 'active' };
  if (start === 'bound') {
    await registry.putRoot(parentRecord);
    await parent.setBinding({ vaultId: R, vaultName: 'A', serviceUrl: 'https://service.test', userId: USER, boundAt: 1, role: 'owner' });
  }
  const nestedInfo: RootInfo = { id: N, name: kind === 'folder' ? 'Shared' : 'Note.md', kind, role: 'owner', ownerName: '',
    parent: { rootId: R, mountNodeId: M }, leadRootId: null };
  const mount: NodeView = { ...view(kind === 'folder' ? initial[0]! : note), id: M, mount: { rootId: N, kind } };
  const nodes = new Map<string, NodeView[]>([[R, initial.map(view)], [N, []]]);
  let split = false;
  const api: SyncEngineApi = {
    listVaults: async () => ({ vaults: [] }), listRoots: async () => [{ ...nestedInfo, id: R, name: 'A', kind: 'folder', parent: null }, ...(split ? [nestedInfo] : [])],
    people: async () => ({ people: [], invitations: null }),
    capabilities: async () => ({ service: { name: 'knowledge-api', instance: 'test', version: 'test' }, api: { version: 2, revision: 7, supported_versions: [2] }, capabilities: [],
      auth: { user: { id: USER, email: null, display_name: 'User', role: 'owner' }, device_session_id: SESSION, device_name: 'Laptop' }, sync: { url: server.url } }),
    getTree: vi.fn(async (id) => ({ seq: 0, nodes: nodes.get(id) ?? [] })),
    applyOps: vi.fn(async (id: string, ops: TreeOp[]) => ({ results: ops.map((op) => {
      if (id === R && split) return { op_id: op.op_id, status: 'moved' as const, rootId: N, node: null };
      let node = nodes.get(id)!.find((n) => n.id === op.node_id);
      if (op.type === 'create') {
        node = { id: op.node_id, name: op.name!, parent_id: op.parent_id ?? null, kind: op.kind!,
          revision: 1, text_sha256: null, content: null, mount: null };
        nodes.get(id)!.push(node);
        // As in the live service, successful note creation makes a fresh document available to the relay.
        if (node.kind === 'note' && !server.kapi.documents.has(node.id)) {
          const empty = new Y.Doc();
          server.kapi.documents.set(node.id, Y.encodeStateAsUpdate(empty));
          empty.destroy();
        }
      } else if (node && op.type === 'rename') { node = { ...node, name: op.name!, revision: node.revision + 1 }; nodes.set(id, nodes.get(id)!.map((n) => n.id === node!.id ? node! : n)); }
      return { op_id: op.op_id, status: 'ok' as const, node: node ?? null };
    }) })),
    getAccessToken: async () => 'token', onUnauthorized: async () => null,
    getFeed: async (_id, after) => ({ events: [], last_seq: after, reset: false }),
    issuePasses: async (ids) => ({ passes: ids.map((node_id) => ({ node_id, mode: 'edit' as const, expires_in: 300,
      pass: server.keys.mintPass({ sub: USER, sid: SESSION, doc: node_id, mode: 'edit', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 }) })) }),
    storage: async () => ({ used_bytes: 0, quota_bytes: 1e9, max_file_bytes: 268435456, piece_bytes: 4194304, mobile_download_bytes: 20971520 }),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }), putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }), cancelUpload: vi.fn(async () => undefined), cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async () => new Uint8Array()), putContentThumbnail: vi.fn(async () => undefined), getContentThumbnail: vi.fn(async () => null),
    putVersionThumbnail: vi.fn(async () => undefined), getVersionThumbnail: vi.fn(async () => null),
  };
  const f = { registry, parent, server, base, vault, api, nodes, engine: null as unknown as SyncEngine,
    checkpoint: undefined as ((step: string) => Promise<void>) | undefined,
    makeEngine: (): SyncEngine => {
      const engine = new SyncEngine({ api, registry, adapter: vault, serviceUrl: 'https://service.test', userId: USER,
        openStore: async (name) => { const s = await openLocalStore(name, idb); stores.push(s); return s; }, deviceName: 'Laptop', deviceSessionId: SESSION,
        createThumbnailRenderer: () => ({ render: async () => null }),
        onAdoptionStep: (step) => f.checkpoint?.(step) ?? Promise.resolve(),
        openFeedSocket: () => ({ readyState: 0, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() {} }),
        createDocSocket: (url) => new HocuspocusProviderWebsocket({ url, WebSocketPolyfill: WebSocket, delay: 10, minDelay: 10, maxDelay: 20, jitter: false }),
      }); engines.push(engine); return engine;
    },
    nested: async () => { const record = (await registry.roots()).find(({ rootId }) => rootId === N)!; const s = await openLocalStore(record.storeName, idb); stores.push(s); return s; },
    publishSplit: () => { split = true; nodes.set(R, [mount]); nodes.set(N, initial.filter((n) => n.id !== M).map((n) => ({ ...view(n), parent_id: n.parentId === M ? null : n.parentId }))); },
    discover: () => tree(f.engine).applyRemote([{ seq: 1, kind: 'root.mounted', node_id: M, node: mount }]),
    split: async () => { f.publishSplit(); await f.discover(); },
  };
  f.engine = f.makeEngine(); await f.engine.startAll();
  if (start === 'record') await f.engine.startRoot(parentRecord);
  await f.engine.rootsSettled();
  return f;
}
function tree(engine: SyncEngine): TreeSync { return (engine.runtime(R) as unknown as { tree: TreeSync }).tree; }
function replayDeferred(engine: SyncEngine): Promise<void> {
  return (engine as unknown as { replayDeferredChanges(): Promise<void> }).replayDeferredChanges();
}
function local(id: string, path: string, kind: LocalNode['kind'], parentId: string | null): LocalNode {
  return { id, path, name: path.split('/').at(-1)!, kind, parentId, revision: 1, mtime: 1, size: 4, syncedSha256: null };
}
function view(n: LocalNode): NodeView {
  return { id: n.id, parent_id: n.parentId, name: n.name, kind: n.kind, revision: n.revision, text_sha256: n.kind === 'note' ? n.syncedSha256 : null,
    content: n.contentVersionId ? { version_id: n.contentVersionId, sha256: n.syncedSha256!, size: n.contentSize!, seq: n.contentSeq!, thumbnail: false } : null, mount: null };
}
async function disk(vault: MemoryVault) { return Promise.all((await vault.list()).filter((e) => e.kind === 'file').map(async (e) => [e.path, [...await vault.readBinary(e.path)]])); }
function zeroTransfers(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.api.startUpload).not.toHaveBeenCalled(); expect(f.api.putPiece).not.toHaveBeenCalled(); expect(f.api.downloadRange).not.toHaveBeenCalled();
}
async function assertAdopted(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.engine.runtime(N)).not.toBeNull();
  expect((await f.parent.nodes()).map(({ id }) => id)).toEqual([M]);
  const mount = (await f.parent.nodes())[0]!;
  expect(mount.mountSourcePath).toBeUndefined(); expect(mount.mountRetainedNodeIds).toBeUndefined();
  const nested = await f.nested();
  expect((await nested.nodes()).find(({ id }) => id === NOTE)).toMatchObject({ path: 'Note.md', parentId: null });
  expect(await f.parent.updates(NOTE)).toEqual([]);
  expect((await nested.getBinding())?.vaultId).toBe(N);
}

it('a deferred ancestor rename drains without replaying unchanged boundaries', async () => {
  const f = await fixture();
  await replayDeferred(f.engine);
  expect(await f.engine.moveRootLocally(R, 'Parent/A')).toBe(true);
  await replayDeferred(f.engine);
  await f.vault.rename('Parent', 'Moved');
  await f.registry.deferVaultChanges([{ type: 'rename', kind: 'folder', oldPath: 'Parent', path: 'Moved' }]);
  const samePathRebases: Array<[string, string]> = [];
  const rebase = f.registry.rebasePaths.bind(f.registry);
  vi.spyOn(f.registry, 'rebasePaths').mockImplementation(async (from, to, updated) => {
    if (from === to) {
      samePathRebases.push([from, to]);
      // Bound a faulty replay loop so a regression fails instead of hanging.
      if (samePathRebases.length === 3) await f.engine.retire();
    }
    await rebase(from, to, updated);
  });
  await replayDeferred(f.engine);
  await vi.waitFor(async () => expect(samePathRebases.length === 3 ||
    (await f.registry.deferredVaultChanges()).length === 0).toBe(true));
  expect(samePathRebases).toEqual([]);
  expect(await f.registry.deferredVaultChanges()).toEqual([]);
  expect(f.engine.rootRecord(R)!.path).toBe('Moved/A');
});

it('overlapping replay triggers deliver a deferred change once', async () => {
  const f = await fixture();
  await replayDeferred(f.engine);
  await f.vault.rename('A/Shared/Note.md', 'A/Shared/Renamed.md');
  await f.registry.deferVaultChanges([{ type: 'rename', kind: 'file', oldPath: 'A/Shared/Note.md', path: 'A/Shared/Renamed.md' }]);
  const routed: string[] = [];
  const route = (f.engine as unknown as { routeVaultChange(change: { path: string }, replay: boolean, generation?: number): Promise<boolean> });
  const original = route.routeVaultChange.bind(f.engine);
  vi.spyOn(route, 'routeVaultChange').mockImplementation(async (change, replay, generation) => {
    if (replay) routed.push(change.path);
    return original(change, replay, generation);
  });
  await Promise.all([replayDeferred(f.engine), replayDeferred(f.engine), replayDeferred(f.engine)]);
  expect(routed).toEqual(['A/Shared/Renamed.md']);
  expect(await f.registry.deferredVaultChanges()).toEqual([]);
});

it('a placement committed while replay routing waits leaves the entry for a fresh pass', async () => {
  const f = await fixture();
  await replayDeferred(f.engine);
  await f.vault.writeText('A/Shared/Note.md', 'edited');
  await f.registry.deferVaultChanges([{ type: 'modify', kind: 'file', path: 'A/Shared/Note.md' }]);
  // The move is queued after the pass's own placement wait and existence check, before routing classifies the change.
  const exists = f.vault.pathExists.bind(f.vault);
  let moving: Promise<boolean> | undefined;
  vi.spyOn(f.vault, 'pathExists').mockImplementation(async (path) => {
    const result = await exists(path);
    if (path === 'A/Shared/Note.md' && moving === undefined) moving = f.engine.moveRootLocally(R, 'Moved');
    return result;
  });
  const routed: Array<[string, boolean]> = [];
  const route = (f.engine as unknown as { routeVaultChange(change: { path: string }, replay: boolean, generation?: number): Promise<boolean> });
  const original = route.routeVaultChange.bind(f.engine);
  vi.spyOn(route, 'routeVaultChange').mockImplementation(async (change, replay, generation) => {
    const result = await original(change, replay, generation);
    if (replay) routed.push([change.path, result]);
    return result;
  });
  await replayDeferred(f.engine);
  expect(await moving).toBe(true);
  await vi.waitFor(async () => expect(await f.registry.deferredVaultChanges()).toEqual([]));
  expect(routed).toEqual([['A/Shared/Note.md', false], ['Moved/Shared/Note.md', true]]);
});
