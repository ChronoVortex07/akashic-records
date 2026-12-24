import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { startTestServer } from '@akashic-records/sync-server/testing';
import { IDBFactory } from 'fake-indexeddb';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import type { App, PluginManifest } from 'obsidian';
import { Notice } from './stubs/obsidian';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AkashicRecordsPlugin from '../src/main';
import type { CapabilitiesV2 } from '../src/client/contract';
import { AccountSync } from '../src/sync/accountSync';
import { sweepPlacement } from '../src/sync/accessCleanup';
import * as adoption from '../src/sync/adoption';
import { PluginDeleteReceipts } from '../src/sync/changeRouter';
import { SyncApiError } from '../src/sync/api';
import { INTERLEAVED_READ_LIMIT } from '../src/sync/byteBudget';
import type { FeedPage, NodeView, StorageInfo, TreeOp } from '../src/sync/contract';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import { DocManager } from '../src/sync/docs';
import { FileManager, type FileManagerDeps, type FileManagerStartState } from '../src/sync/files';
import type { WebSocketLike } from '../src/sync/feed';
import { sha256Bytes } from '../src/sync/hash';
import { ActivationBlocked, migrateLegacyBinding, openRegistry, type CleanupIntent, type Registry, type RootRecord } from '../src/sync/registry';
import { RoleGate } from '../src/sync/roleGate';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { RootActions } from '../src/sync/rootActions';
import { RootRuntime } from '../src/sync/rootRuntime';
import type { Placement, RootInfo } from '../src/sync/rootsContract';
import { openLocalStore, type Binding, type FileState, type LocalNode, type LocalStore } from '../src/sync/store';
import { deferred, FakeClock } from './helpers';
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
const NOTE_KEEP = '77777777777777777777777777777777';
const NOTE_CLEAN = '12121212121212121212121212121212';
const CONTAINER_A = '56565656565656565656565656565656';
const NOTE_OWN = '78787878787878787878787878787878';
const MOUNT_OTHER = '89898989898989898989898989898989';
const ROOT_OTHER = '9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a';
const ROOT_W = 'abababababababababababababababab';
const FOLDER_W = 'bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc';
/** One physical delete of `A/Container` (its own `Own.md` and the mount `Shared`), in each event order. */
const CONTAINER_DELETES: Record<string, string[]> = {
  'parent first': ['A/Container', 'A/Container/Own.md', 'A/Container/Shared', 'A/Container/Shared/Note.md'],
  'children first': ['A/Container/Own.md', 'A/Container/Shared/Note.md', 'A/Container/Shared', 'A/Container'],
  'mount before sibling': ['A/Container/Shared/Note.md', 'A/Container/Shared', 'A/Container/Own.md', 'A/Container'],
};
const REMOTE_FOLDER = '66666666666666666666666666666666';
const USER_ID = '33333333333333333333333333333333';
const SESSION_ID = '44444444444444444444444444444444';
const SERVICE_URL = 'https://service.test/';
const SYNC_URL = 'ws://service.test/v2/sync';
// A 0.5 device holds a placeholder only for a file above its on-demand threshold (default 20 MiB on mobile).
const COLD_SIZE = 25 * 1024 * 1024;

const engines: SyncEngine[] = [];
const registries: Registry[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const registry of registries.splice(0)) registry.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SyncEngine multi-root core', () => {
  it.each(['live', 'restart', 'at removal'])('keeps an unrouted placement rename chain safe (%s)', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    const move = async () => {
      // Block the vault router independently of the placement and cleanup queues.
      f.vault.emit({ type: 'delete', kind: 'file', path: 'A/Delayed.md' });
      await f.vault.renameFolderFromVault('B', 'Staging/Keep');
      await f.vault.renameFolderFromVault('Staging', 'A/New');
    };
    if (when === 'at removal') {
      await f.vault.rename('B', 'A/New/Keep');
      const remove = f.vault.removePermanent.bind(f.vault);
      vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
        if (args[0] === 'A/New/Keep/Note.md') {
          f.vault.emit({ type: 'rename', kind: 'folder', oldPath: 'B', path: 'A/New/Keep' });
        }
        await remove(...args);
      });
    } else {
      if (when === 'restart') f.engine['routingChanges'] = true;
      await move();
    }
    if (when === 'restart') {
      const root = f.engine.rootRecord(ROOT_A)!;
      await f.registry.putCleanup({ id: OP_A, leadRootId: ROOT_A, reason: 'removed', roots: [root],
        count: 0, moves: [], cleared: [], noticeClaimed: false });
      await f.engine.stop();
      expect(await f.registry.deferredVaultChanges()).not.toHaveLength(0);
      await engineFixture(f).engine.startAll();
    } else {
      await f.engine.cleanupRoot(ROOT_A, 'removed').catch((error: Error) => {
        expect(error.message).toContain('boundary changed');
      });
    }
    expect(await f.vault.readText('A/New/Keep/Note.md')).toBe('bravo');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it.each(['account', 'service', 'provisional', 'publication', 'deferred', 'journal', 'during removal'])(
    'protects another scope in the same vault (%s)', async (kind) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      const registry = await openRegistry(f.installId, f.idb, { userId: USER_ID, serviceUrl: SERVICE_URL });
      const other = await openRegistry(f.installId, f.idb, kind === 'service'
        ? { userId: USER_ID, serviceUrl: 'https://another.test/' } : { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
      registries.push(registry, other);
      const { engine } = engineFixture({ ...f, registry });
      await engine.startAll(); await engine.rootsSettled();
      f.visibleRoots = f.visibleRoots.slice(1);
      f.vault.addHiddenFile('A/Private/work', 'unsent');
      const privateRoot: RootRecord = { ...engine.rootRecord(ROOT_B)!, storeName: 'other-account', rootId: ROOT_W,
        path: ['publication', 'deferred', 'journal'].includes(kind) ? 'Original' : 'a/private',
        state: kind === 'provisional' ? 'setting-up' : 'active',
        ...(kind === 'publication' && { pendingPlacement: { intentId: OP_A, path: 'A/Private' } }) };
      if (kind === 'during removal') {
        const remove = f.vault.removePermanent.bind(f.vault);
        vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
          if (args[0] === 'A/Private/work') await other.putRoot(privateRoot);
          await remove(...args);
        });
      } else await other.putRoot(privateRoot);
      if (kind === 'deferred') await other.deferVaultChanges([
        { type: 'rename', kind: 'folder', oldPath: 'Original', path: 'A/Private' },
      ]);
      if (kind === 'journal') await other.putCleanup({ id: OP_A, leadRootId: ROOT_W, roots: [privateRoot],
        reason: 'removed', count: 0, moves: [{ rootId: ROOT_OTHER, from: 'Original/Child', to: 'A/Private' }],
        cleared: [], noticeClaimed: false });
      await engine.cleanupRoot(ROOT_A, 'removed').catch((error: Error) => {
        expect(error.message).toContain('boundary changed');
      });
      expect(await f.vault.readBinary('A/Private/work')).toEqual(new TextEncoder().encode('unsent'));
      expect(await registry.pendingCleanups()).toHaveLength(1);
    });

  it('protects a foreign placement after its ancestor rename is published and accounts switch', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const scope = { userId: USER_ID, serviceUrl: SERVICE_URL };
    const foreign = { ...scope, userId: ROOT_OTHER };
    const registry = await openRegistry(f.installId, f.idb, scope);
    const first = engineFixture({ ...f, registry });
    const { actions, api } = actionFixture(first, async () => null);
    first.engine.setRootActions(actions);
    await first.engine.startAll(); await first.engine.rootsSettled();
    const other = await openRegistry(f.installId, f.idb, foreign);
    await other.putRoot({ ...first.engine.rootRecord(ROOT_B)!, rootId: ROOT_W,
      storeName: 'other-account', path: 'A/Private' });
    other.close();
    await f.vault.writeText('A/Private/work.bin', 'unsent');
    await first.engine['changeTail'];
    await vi.waitFor(() => expect(first.engine['arrivals'].size).toBe(0));

    await f.vault.renameFolderFromVault('A', 'Moved');
    await first.engine['changeTail'];
    expect(api.putPlacement).toHaveBeenCalledExactlyOnceWith(ROOT_A, 'Moved');
    expect(first.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
    expect(first.engine['arrivals'].size).toBe(0);
    actions.stop();
    await first.engine.stop();
    expect(await registry.deferredVaultChanges()).toEqual([]);
    registry.close();

    const switched = await openRegistry(f.installId, f.idb, foreign);
    expect.soft(await switched.roots()).toMatchObject([{ rootId: ROOT_W, state: 'active', path: 'A/Private',
      physicalPath: 'Moved/Private' }]);
    expect.soft(await switched.foreignPlacementPaths()).not.toContain('Moved/Private');
    switched.close();
    const reopened = await openRegistry(f.installId, f.idb, scope);
    registries.push(reopened);
    expect.soft(await reopened.foreignPlacementPaths()).toEqual(['Moved/Private']);
    const { engine } = engineFixture({ ...f, registry: reopened });
    await engine.startAll(); await engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    await engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('Moved/Note.md')).toBe(false);
    expect.soft(await f.vault.pathExists('Moved/Private/work.bin')).toBe(true);
    expect.soft(await reopened.pendingCleanups()).toHaveLength(1);
    expect(await f.vault.readText('Moved/Private/work.bin')).toBe('unsent');

    // Only the other account has a placement at or below this next rename.
    await f.vault.renameFolderFromVault('Moved/Private', 'Moved/Elsewhere');
    await engine['changeTail'];
    await vi.waitFor(() => expect(engine['arrivals'].size).toBe(0));
    expect(await reopened.foreignPlacementPaths()).toContain('Moved/Elsewhere');
    await engine.resumeCleanups();
    expect(await f.vault.readText('Moved/Elsewhere/work.bin')).toBe('unsent');

    // A journal retry keeps the folder even after the foreign boundary retires.
    await f.vault.rename('Moved/Elsewhere', 'Saved');
    const retiring = await openRegistry(f.installId, f.idb, foreign);
    await retiring.deleteRoot(ROOT_W);
    retiring.close();
    await engine.resumeCleanups();
    expect(await reopened.pendingCleanups()).toHaveLength(1);
    expect(await f.vault.pathExists('Moved')).toBe(true);
    expect(await f.vault.readText('Saved/work.bin')).toBe('unsent');
  });

  async function withForeignTop(path = 'A/Private') {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.vault.createFolder(path);
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    await other.putRoot({ ...(await f.registry.roots())[1]!, rootId: ROOT_W, storeName: 'foreign', path });
    other.close();
    await f.engine.startAll(); await f.engine.rootsSettled();
    return f;
  }

  async function liveTop(engine: SyncEngine, rootId: string) {
    const { bindings } = await engine['livePlacements'].refresh();
    return [...bindings.values()].find(({ root }) => root.rootId === rootId)?.identity?.currentPath();
  }

  it.each(['Move back', 'startup'])('binds the shared top recreated by %s for remote deletes and cleanup', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const store = await openLocalStore('store-a', f.idb);
    if (when === 'startup') {
      await f.vault.trash('A');
      await store.mutate({ deleteNodeIds: [NOTE_A] });
      f.nodes.set(ROOT_A, []);
    } else await seedSyncedNote(store, NOTE_A, 'alpha');
    store.close();
    await f.engine.startAll(); await f.engine.rootsSettled();
    if (when === 'Move back') {
      const prompt = vi.fn(async () => 'move-back');
      const { actions } = actionFixture(f, prompt);
      f.engine.setRootActions(actions);
      await f.vault.trash('A');
      emitDeletes(f.vault, ['A', 'A/Note.md']);
      f.clock.advance(250);
      await f.engine['changeTail'];
      expect(prompt).toHaveBeenCalledOnce();
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      actions.stop();
    }
    expect(f.vault.loadedKind('A')).toBe('folder');
    expect.soft(await liveTop(f.engine, ROOT_A)).toBe('A');
    for (const [id, path, node] of [[ROOT_A, 'A', REMOTE_FOLDER], [ROOT_B, 'B', FOLDER_W]] as const) {
      const tree = f.engine.runtime(id)!['tree']!;
      await tree.applyRemote([{ seq: 1, kind: 'node.upsert', node_id: node, node: nodeView(node, 'Remote', 'folder') }]);
      expect(await f.vault.pathExists(`${path}/Remote`)).toBe(true);
      await tree.applyRemote([{ seq: 2, kind: 'node.removed', node_id: node, node: null }]);
      expect(await f.vault.pathExists(`${path}/Remote`)).toBe(false);
    }
    f.visibleRoots = f.visibleRoots.slice(0, 1);
    await f.engine.cleanupRoot(ROOT_B, 'removed');
    expect(await f.vault.pathExists('B')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('binds a user-restored top on Move back through restart and cleanup elsewhere', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    // Revocation sweeps untracked content only for a shared placement.
    await f.registry.putRoot({ ...(await f.registry.roots())[1]!, role: 'editor', ownerName: 'Owner' });
    f.visibleRoots = f.visibleRoots.map((root) => ({ ...root, role: 'editor', ownerName: 'Owner' }));
    const store = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(store, NOTE_A, 'alpha');
    store.close();
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions } = actionFixture(f, async () => {
      // The user recreates the folder while the prompt is open. No plugin creation hook.
      await f.vault.createFolder('A');
      f.vault.emit({ type: 'create', kind: 'folder', path: 'A' });
      expect(await liveTop(f.engine, ROOT_A)).toBeNull();
      expect((await f.registry.roots())[0]?.rejectedFolderCtime).toBe(await f.vault.folderCreatedAt('A'));
      return 'move-back';
    });
    f.engine.setRootActions(actions);
    await f.vault.trash('A');
    emitDeletes(f.vault, ['A', 'A/Note.md']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect.soft((await f.registry.roots())[0]?.rejectedFolderCtime).toBeUndefined();
    expect.soft(await liveTop(f.engine, ROOT_A)).toBe('A');
    actions.stop();
    await f.engine.stop();

    const { engine } = engineFixture(f);
    await engine.startAll(); await engine.rootsSettled();
    expect.soft(await liveTop(engine, ROOT_A)).toBe('A');
    await f.vault.writeText('B/Untracked.bin', 'extra');
    f.visibleRoots = f.visibleRoots.slice(0, 1);
    await engine.cleanupRoot(ROOT_B, 'removed');
    expect.soft(await f.vault.pathExists('B')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('routes all four file changes after a moved foreign top disappears', async () => {
    const f = await withForeignTop();
    await f.vault.renameFolderFromVault('A/Private', 'A/Moved');
    await f.engine['changeTail'];
    await f.vault.trash('A/Moved');
    emitDeletes(f.vault, ['A/Moved']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    expect.soft(await f.registry.foreignPlacementPaths()).toEqual(['A/Moved']);
    expect.soft(f.engine.rootForPath('A/Moved/Private.md')).toBeNull();
    expect.soft(f.engine.rootForPath('A/Private/New.md')).toBe(f.engine.runtime(ROOT_A));
    await f.vault.writeText('B/New.md', 'new');
    f.vault.emit({ type: 'create', kind: 'file', path: 'B/New.md' });
    await f.vault.writeText('B/Note.md', 'modified');
    f.vault.emit({ type: 'modify', kind: 'file', path: 'B/Note.md' });
    await f.vault.rename('A/Note.md', 'A/Renamed.md');
    f.vault.emit({ type: 'rename', kind: 'file', oldPath: 'A/Note.md', path: 'A/Renamed.md' });
    await f.engine['changeTail'];
    await vi.waitFor(() => expect(f.engine['arrivals'].size).toBe(0));
    await f.vault.trash('A/Renamed.md');
    emitDeletes(f.vault, ['A/Renamed.md']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    await vi.waitFor(() => expect(f.engine['arrivals'].size).toBe(0));
    const ops = vi.mocked(f.api.applyOps).mock.calls.flatMap(([rootId, changes]) =>
      changes.map((change) => ({ rootId, ...change })));
    expect.soft(ops).toEqual(expect.arrayContaining([
      expect.objectContaining({ rootId: ROOT_B, type: 'create', name: 'New.md' }),
      expect.objectContaining({ rootId: ROOT_A, type: 'rename', node_id: NOTE_A, name: 'Renamed.md' }),
      expect.objectContaining({ rootId: ROOT_A, type: 'delete', node_id: NOTE_A }),
    ]));
    expect(await f.engine.runtime(ROOT_B)!.store.updates(NOTE_B)).not.toHaveLength(0);
  });

  it.each(['deleted', 'retained'])('discards a retired legacy copy on upgrade with its store %s', async (state) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const scope = { serviceUrl: SERVICE_URL, userId: ROOT_OTHER };
    const stale = { ...(await f.registry.roots())[0]!, rootId: ROOT_W, storeName: 'old', path: 'Outside' };
    const store = await openLocalStore(stale.storeName, f.idb);
    await store.setBinding({ ...rootBinding(ROOT_W, 'Outside', 'editor'), userId: scope.userId });
    store.close();
    await f.registry.putRoot(stale);
    const other = await openRegistry(f.installId, f.idb, scope);
    expect(await other.roots()).toEqual([stale]);
    await other.deleteRoot(ROOT_W, { placementGone: true });
    other.close();
    if (state === 'deleted') await deleteDatabase(f.idb, stale.storeName);
    // Before scoped retirement also removed the original, this row survived upgrades.
    await f.registry.putRoot(stale);
    const registry = await openRegistry(f.installId, f.idb, { serviceUrl: SERVICE_URL, userId: USER_ID });
    registries.push(registry);
    expect.soft(await f.registry.roots()).toEqual([]);
    if (state === 'deleted') expect.soft((await f.idb.databases()).map(({ name }) => name)).not.toContain(stale.storeName);
    const { engine } = engineFixture({ ...f, registry });
    await engine.startAll(); await engine.rootsSettled();
    await f.vault.writeText('B/New.md', 'new');
    f.vault.emit({ type: 'create', kind: 'file', path: 'B/New.md' });
    await engine['changeTail'];
    await vi.waitFor(() => expect(engine['arrivals'].size).toBe(0));
    expect.soft(f.api.applyOps).toHaveBeenCalledWith(ROOT_B, [expect.objectContaining({ type: 'create', name: 'New.md' })]);
    f.visibleRoots = f.visibleRoots.slice(1);
    await engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await registry.pendingCleanups()).toEqual([]);
  });

  it('removes tracked entries and retries only the remainder while a foreign top is missing', async () => {
    const f = await withForeignTop('Outside');
    await f.vault.trash('Outside');
    emitDeletes(f.vault, ['Outside']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    await f.vault.writeText('A/Extra/work.bin', 'unsent');
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    await f.engine.resumeCleanups();
    expect(await f.vault.readText('A/Extra/work.bin')).toBe('unsent');
    expect(await f.vault.pathExists('A/Extra')).toBe(true);
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    await f.engine.stop();
    await f.vault.writeText('Outside/Work', 'private');
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    expect(await liveTop(next.engine, ROOT_W)).toBe('Outside');
    expect(await f.vault.readText('Outside/Work')).toBe('private');
    expect(await f.vault.readText('A/Extra/work.bin')).toBe('unsent');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('admits discovery, Leave retry and both kinds of remote removal beside a missing foreign root', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    await other.putRoot({ ...(await f.registry.roots())[1]!, rootId: ROOT_W, storeName: 'foreign', path: 'Outside' });
    other.close();
    await f.vault.writeText('A/Startup.md', 'new');
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.vault.writeText('A/Retry.md', 'retry');
    await parentTree(f.engine).retryDiskCreate('Retry.md');
    expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) =>
      ops.filter((op) => op.type === 'create').map((op) => op.name))).toEqual(['Startup.md', 'Retry.md']);
    for (const [root, node] of [[ROOT_A, NOTE_A], [ROOT_B, NOTE_B]] as const) {
      await f.engine.runtime(root)!['tree']!.applyRemote([{ seq: 1, kind: 'node.removed', node_id: node, node: null }]);
    }
    expect(f.vault.calls).toContainEqual({ method: 'removePermanent', path: 'A/Note.md', kind: 'file' });
    expect(f.vault.calls).toContainEqual({ method: 'trash', path: 'B/Note.md' });
  });

  it.each(['removed', 'absent', 'changed'])('resumes a partial loss at the tracked path even after replacement (%s)', async (when) => {
    const f = await withForeignTop('Outside');
    await f.vault.trash('Outside');
    f.vault.addHiddenFile('A/.extra', 'wait');
    if (when === 'absent') await f.vault.trash('A/Note.md');
    if (when === 'changed') {
      const remove = f.vault.removePermanent.bind(f.vault);
      vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
        if (args[0] === 'A/Note.md') f.vault.replacePreservingMtime('A/Note.md', 'other');
        await remove(...args);
      });
    }
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed').catch((error: Error) => {
      expect(error.message).toContain('replacement');
    });
    if (when !== 'changed') {
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      await f.vault.writeText('A/Note.md', 'other');
    }
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/.extra')).toBe('wait');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('vetoes an untracked removal if a foreign identity disappears during verification', async () => {
    const f = await withForeignTop('Outside');
    f.vault.addHiddenFile('A/.extra', 'untracked');
    const remove = f.vault.removePermanent.bind(f.vault);
    vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
      if (args[0] === 'A/.extra') await f.vault.trash('Outside');
      await remove(...args);
    });
    f.visibleRoots = f.visibleRoots.slice(1);
    await expect(f.engine.cleanupRoot(ROOT_A, 'removed')).rejects.toThrow('Cleanup boundary changed');
    await f.engine.resumeCleanups();
    expect(await f.vault.readText('A/.extra')).toBe('untracked');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('locates a queued child rename carried by an account placement before the quiet window ends', async () => {
    const f = await withForeignTop();
    await f.vault.writeText('A/Private/work.bin', 'unsent');
    f.vault.emit({ type: 'delete', kind: 'file', path: 'A/Delayed.md' });
    await f.vault.renameFolderFromVault('A/Private', 'A/Elsewhere');
    expect(await f.engine.moveRootLocally(ROOT_A, 'Moved')).toBe(true);
    f.clock.advance(250);
    await f.engine['changeTail'];
    await vi.waitFor(() => expect(f.engine['arrivals'].size).toBe(0));
    await f.engine.stop();
    // A fresh occupant of the old name must not become the restart binding.
    await f.vault.createFolder('A/Private');
    const registry = await openRegistry(f.installId, f.idb);
    registries.push(registry);
    const { engine } = engineFixture({ ...f, registry });
    await engine.startAll(); await engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    await engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.readText('Moved/Elsewhere/work.bin')).toBe('unsent');
    expect(await f.vault.pathExists('Moved/Note.md')).toBe(false);
    expect(await registry.pendingCleanups()).toHaveLength(1);
    expect(await registry.foreignPlacementPaths()).toEqual(['Moved/Elsewhere']);
  });

  it('protects an independent child after a failed plugin rename consumes the manual retry receipt', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const path = 'B/Private';
    await f.vault.createFolder(path);
    const child = { ...(await f.registry.roots())[1]!, rootId: ROOT_W, name: 'Private', storeName: 'private', path };
    await f.registry.putRoot(child);
    f.visibleRoots.push({ ...f.visibleRoots[1]!, id: ROOT_W, name: child.name });
    f.nodes.set(ROOT_W, []);
    const store = await openLocalStore(child.storeName, f.idb);
    await store.setBinding(rootBinding(ROOT_W, child.name));
    store.close();
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.vault.writeText('B/Private/work.bin', 'unsent');
    vi.spyOn(f.vault, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(f.engine.moveRootLocally(ROOT_B, 'A/Moved')).rejects.toThrow('rename failed');
    await f.vault.renameFolderFromVault('B', 'A/Moved');
    await f.engine['changeTail'];
    const parent = f.engine.runtime(ROOT_A);
    expect.soft(f.engine.rootForPath('A/Moved/Note.md') === parent).toBe(false);
    expect.soft(f.engine.rootForPath('A/Moved/Private/work.bin') === parent).toBe(false);
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.readText('A/Moved/Private/work.bin')).toBe('unsent');
    expect(await f.vault.readText('A/Moved/Note.md')).toBe('bravo');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('does not veto its own cleanup after a round trip while another account is active', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const scope = { userId: ROOT_OTHER, serviceUrl: SERVICE_URL };
    const registry = await openRegistry(f.installId, f.idb, scope);
    registries.push(registry);
    const other = engineFixture({ ...f, registry, scope });
    await other.engine.startAll();
    for (const [from, to] of [['A', 'Temp'], ['Temp', 'A']] as const) {
      await f.vault.renameFolderFromVault(from, to);
      await other.engine['changeTail'];
    }
    await other.engine.stop();
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    await f.engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it.each(['queued', 'unindexed'])('protects untracked content after an external foreign rename and name reuse (%s)', async (kind) => {
    const f = await withForeignTop('Outside');
    // Also cover a file that remains untracked after routing has drained.
    if (kind === 'queued') await f.vault.writeText('Outside/work.bin', 'unsent');
    else f.vault.addHiddenFile('Outside/work.bin', 'unsent');
    await f.vault.renameExternally('Outside', 'A/Elsewhere');
    await f.vault.createFolder('Outside');
    f.clock.advance(250);
    await f.engine['changeTail'];
    if (kind === 'unindexed') await vi.waitFor(() => expect(f.engine['arrivals'].size).toBe(0));
    else expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    await f.engine.resumeCleanups();
    expect(await liveTop(f.engine, ROOT_W)).toBeNull();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent').map((call) => call.path)).toEqual(['A/Note.md']);
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Elsewhere/work.bin')).toBe('unsent');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    await f.engine.stop();
    const restart = engineFixture(f);
    await restart.engine.startAll();
    expect(await f.vault.readText('A/Elsewhere/work.bin')).toBe('unsent');
    expect(f.vault.calls.filter((call) => call.method === 'removePermanent').map((call) => call.path)).toEqual(['A/Note.md']);
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    await restart.engine.stop();
    await f.vault.trash('Outside');
    await f.vault.rename('A/Elsewhere', 'Outside');
    const returned = engineFixture(f);
    await returned.engine.startAll();
    expect(await liveTop(returned.engine, ROOT_W)).toBe('Outside');
    expect(await f.vault.readText('Outside/work.bin')).toBe('unsent');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    expect(await f.vault.pathExists('A')).toBe(true);
  });

  it('keeps a cold cleanup partial after a missing foreign top binds on restart', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const [lost, otherRoot] = await f.registry.roots();
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    await other.putRoot({ ...otherRoot!, rootId: ROOT_W, storeName: 'foreign', path: 'Outside' });
    other.close();
    await f.registry.putCleanup({ id: OP_A, leadRootId: ROOT_A, reason: 'removed',
      roots: [lost!], folderCtimes: { [ROOT_A]: (await f.vault.folderCreatedAt('A'))! },
      count: 0, moves: [], cleared: [], noticeClaimed: false });
    f.vault.addHiddenFile('A/.extra', 'untracked');
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/.extra')).toBe('untracked');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    await f.engine.stop();
    await f.vault.writeText('Outside/Work', 'private');
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
    expect(await f.vault.readText('A/.extra')).toBe('untracked');
    expect(await f.vault.readText('Outside/Work')).toBe('private');
  });

  it('moves a located survivor while a foreign top is missing and retires an empty placement', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const [, child] = await f.registry.roots();
    await f.vault.rename('B', 'A/Keep');
    await f.registry.putRoot({ ...child!, path: 'A/Keep' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    registries.push(other);
    await other.putRoot({ ...child!, rootId: ROOT_W, storeName: 'foreign', path: 'Outside' });
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    const moved = f.engine.rootRecord(ROOT_B)!.path;
    expect(moved).not.toBe('A/Keep');
    expect(await liveTop(f.engine, ROOT_B)).toBe(moved);
    expect(await f.vault.readText(`${moved}/Note.md`)).toBe('bravo');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    await other.deleteRoot(ROOT_W);
    await f.engine.resumeCleanups();
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.vault.readText(`${f.engine.rootRecord(ROOT_B)!.path}/Note.md`)).toBe('bravo');
  });

  it('binds the plugin-created sibling at startup and sweeps the whole former placement', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.vault.trash('B/Note.md');
    f.nodes.set(ROOT_B, []);
    const store = await openLocalStore('store-b', f.idb);
    await store.mutate({ deleteNodeIds: [NOTE_B] });
    store.close();
    f.vault.addHiddenFile('B/.private', 'bravo');
    await f.vault.renameExternally('B', 'A/Elsewhere');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    expect(await liveTop(f.engine, ROOT_B)).toBe('B');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('never routes a live write inside a moved foreign top into the active account upload queue', async () => {
    const f = await withForeignTop();
    await f.engine.moveRootLocally(ROOT_A, 'Moved');
    const handle = vi.spyOn(f.engine.runtime(ROOT_A)!, 'handleChange');
    await f.vault.writeBinary('Moved/Private/private.bin', new TextEncoder().encode('secret'));
    await f.engine['changeTail'];
    await vi.waitFor(() => expect(f.engine['arrivals'].size).toBe(0));
    await f.engine.rootsSettled();
    expect.soft(f.api.startUpload).not.toHaveBeenCalled();
    expect.soft(f.api.applyOps).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
    expect(f.engine.rootForPath('Moved/Private/private.bin')).toBeNull();
    expect(f.engine.rootForPath('Moved/Note.md')).toBe(f.engine.runtime(ROOT_A));
  });

  it('rechecks the foreign object after the last disk wait without a rename callback', async () => {
    const f = await withForeignTop('Outside');
    await f.vault.writeText('Outside/work.bin', 'unsent');
    await f.vault.writeText('A/Target/work.bin', 'lost');
    const remove = f.vault.removePermanent.bind(f.vault);
    let changed = false;
    vi.spyOn(f.vault, 'removePermanent').mockImplementation(async (...args) => {
      if (args[0] === 'A/Target/work.bin') {
        await f.vault.rename('A/Target', 'Replaced');
        await f.vault.rename('Outside', 'A/Target');
        changed = true;
      }
      await remove(...args);
    });
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed').catch((error: Error) => {
      expect(error.message).toContain('boundary changed');
    });
    expect(changed).toBe(true);
    expect(await f.vault.readText('A/Target/work.bin')).toBe('unsent');
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('replaces the foreign handle on a new installation with the same root and store name', async () => {
    const f = await withForeignTop('Outside');
    await f.vault.createFolder('A/Private');
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    const [old] = await other.roots();
    await other.deleteRoot(ROOT_W);
    await other.putRoot({ ...old!, path: 'A/Private' });
    other.close();
    await f.vault.writeText('A/Private/work.bin', 'private');
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.cleanupRoot(ROOT_A, 'removed');
    expect(await f.vault.readText('A/Private/work.bin')).toBe('private');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.registry.pendingCleanups()).toHaveLength(1);
  });

  it('keeps only the actual foreign top through repeated overlapping moves', async () => {
    const f = await withForeignTop('P/Private');
    for (let i = 0; i < 10; i++) {
      for (const [from, to] of [['P', `X/T${i}`], ['X', 'P'], ['P', 'X'], [`X/T${i}`, 'P']] as const) {
        await f.vault.renameFolderFromVault(from, to);
        await f.engine['changeTail'];
      }
      expect(await f.registry.foreignPlacementPaths()).toEqual(['P/Private']);
      await f.vault.trash('X');
    }
    expect(f.engine.rootForPath('A/Note.md')).toBe(f.engine.runtime(ROOT_A));
  });

  it.each(['foreign', 'provisional', 'pending', 'live', 'deferred', 'journal'])(
    'individual removal respects a vault boundary outside the live index (%s)', async (kind) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      await f.engine.startAll(); await f.engine.rootsSettled();
      const path = 'A/Keep/Private.md';
      f.vault.addHiddenFile(path, 'private');
      const record = { ...f.engine.rootRecord(ROOT_B)!, rootId: ROOT_W, storeName: 'new', path: 'A/Keep' };
      if (kind === 'foreign') {
        const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
        await other.putRoot(record);
        other.close();
      } else if (kind === 'provisional') await f.registry.putRoot({ ...record, state: 'setting-up' });
      else if (kind === 'pending') await f.registry.putRoot({ ...record, path: 'Other',
        pendingPlacement: { intentId: OP_A, path: 'A/Keep' } });
      else if (kind === 'journal') await f.registry.putCleanup({ id: OP_A, leadRootId: ROOT_W, roots: [{ ...record, path: 'Other' }],
        reason: 'removed', count: 0, moves: [{ rootId: ROOT_OTHER, from: 'Other/Child', to: 'A/Keep' }],
        cleared: [], noticeClaimed: false });
      else {
        const rename = { type: 'rename' as const, kind: 'folder' as const, oldPath: 'B', path: 'A/Keep' };
        if (kind === 'deferred') await f.registry.deferVaultChanges([rename]);
        else {
          f.vault.emit({ type: 'delete', path: 'A/Delayed.md', kind: 'file' });
          f.vault.emit(rename);
        }
      }
      await expect(f.engine.runtime(ROOT_A)!.roleGate!.adapter.removePermanent('Keep/Private.md', 'file'))
        .rejects.toThrow(kind === 'foreign' ? 'Path is outside this root' : 'Unverified root placement');
      expect(await f.vault.readText(path)).toBe('private');
    });

  it('checks the complete Leave registry again during marker persistence', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.api.listRoots = async () => [...f.visibleRoots, { ...f.visibleRoots[0]!, id: ROOT_W,
      kind: 'file', name: 'Image', leadRootId: ROOT_A }];
    await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'ready', count: 0 });
    const mark = f.registry.setLeavePending.bind(f.registry);
    vi.spyOn(f.registry, 'setLeavePending').mockImplementationOnce(async (...args) => {
      await mark(...args);
      await f.registry.putRoot({ ...f.engine.rootRecord(ROOT_A)!, rootId: ROOT_W, state: 'active',
        name: 'Image', storeName: 'image', kind: 'file', path: 'Image.png', leadRootId: ROOT_A });
    });
    const send = vi.fn(async () => undefined);
    await expect(f.engine.postLeave(ROOT_A, send)).rejects.toThrow('Leave participant');
    expect(send).not.toHaveBeenCalled();
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('prevents Leave after one companion store fails to open', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, kind: 'file', path: 'B/Note.md', role: 'editor', leadRootId: ROOT_A });
    f.api.listRoots = async () => [f.visibleRoots[0]!, { ...f.visibleRoots[1]!, kind: 'file',
      role: 'editor', ownerName: 'Owner', leadRootId: ROOT_A }];
    const open = f.engine['openStore'];
    let failed = false;
    Object.assign(f.engine, { openStore: async (name: string) => {
      if (name === b.storeName && !failed) { failed = true; throw new Error('transient open failure'); }
      return open(name);
    } });
    await f.vault.writeText('B/Note.md', 'unsent');
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(failed).toBe(true);
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
      .rejects.toThrow('Leave participant');
    expect(await f.vault.readText('B/Note.md')).toBe('unsent');
  });

  it('admits only a startup note clear of other vault placements and pending moves', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    const root = (await f.registry.roots()).find((r) => r.rootId === ROOT_B)!;
    await other.putRoot({ ...root, rootId: ROOT_W, storeName: 'foreign', path: 'A/Private' });
    other.close();
    await f.registry.putRoot({ ...root, pendingPlacement: { intentId: OP_A, path: 'A/Moving' } });
    await f.registry.putRoot({ ...root, storeName: 'provisional', rootId: ROOT_OTHER, path: 'A/Setup', state: 'setting-up' });
    const store = await openLocalStore('store-a', f.idb);
    await store.mutate({ putUnsyncable: [
      { path: 'Kept', nodeId: NOTE_KEEP, kind: 'file', reason: 'preserved-local' },
    ] });
    store.close();
    for (const path of ['Private/Other', 'Moving/Keep', 'Setup/Local', 'Kept/Child', 'New']) {
      await f.vault.writeText('A/' + path + '.md', 'disk only');
      if (path !== 'New') await f.vault.writeText('A/' + path + '.bin', 'private');
    }
    await f.engine.startAll(); await f.engine.rootsSettled();
    const creates = vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) =>
      ops.filter((op) => op.type === 'create').map((op) => op.name));
    expect(creates).toEqual(['New.md']);
    vi.mocked(f.api.applyOps).mockClear();
    const outcome = await f.engine.runtime(ROOT_A)!.retryUploads().catch((error: unknown) => error);
    expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ message: 'Cannot verify file placement' });
  });

  it('budgets concurrent viewer startup hashes beside an active transfer', async () => {
    const text = 'x'.repeat(11 * 1024 * 1024);
    const f = await twoRootFixture({ roleA: 'viewer', textA: text });
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, role: 'viewer', ownerName: 'Owner' });
    f.api.listRoots = async () => f.visibleRoots.map((r) => ({ ...r, role: 'viewer', ownerName: 'Owner' }));
    const budget = f.engine['byteBudget'];
    const transfer = await budget.beginTransfer();
    const otherReader = await budget.read(10 * 1024 * 1024);
    const lease = vi.spyOn(budget, 'read');
    const unleased: string[] = [];
    const original = f.vault.readBinary.bind(f.vault);
    const read = vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      if (path === 'A/Note.md' && budget.canRead(10 * 1024 * 1024)) unleased.push(path);
      return original(path);
    });
    const startup = f.engine.startAll();
    try {
      await vi.waitFor(() => {
        expect(lease).toHaveBeenCalledWith(text.length);
        expect(read).toHaveBeenCalledWith('B/Note.md');
      });
      expect(read).not.toHaveBeenCalledWith('A/Note.md');
    } finally {
      otherReader();
      try { await startup; } finally { transfer(); }
    }
    await f.engine.rootsSettled();
    expect(unleased).toEqual([]);
    expect(read).toHaveBeenCalledWith('A/Note.md');
    expect(budget.canRead(21 * 1024 * 1024)).toBe(true);
  });

  it('Leave protects separately placed companions in an unsupported cycle', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, kind: 'file', path: 'B/Note.md', role: 'editor' });
    await f.registry.putRoot({ ...b, rootId: ROOT_OTHER, storeName: 'store-c', name: 'C',
      kind: 'file', path: 'C/Note.md', role: 'editor' });
    await f.vault.writeText('C/Note.md', 'charlie');
    const store = await openLocalStore('store-c', f.idb);
    await store.setBinding(rootBinding(ROOT_OTHER, 'C', 'editor', 'Owner'));
    await store.mutate({ putNodes: [localNode(NOTE_KEEP, 'Note.md', 'note', await hash('charlie'), 7)] });
    store.close();
    f.nodes.set(ROOT_OTHER, [nodeView(NOTE_KEEP, 'Note.md', 'note', await hash('charlie'))]);
    const companion = { ...f.visibleRoots[1]!, kind: 'file' as const, role: 'editor' as const, ownerName: 'Owner' };
    let lead: string | null = ROOT_OTHER;
    f.api.listRoots = async () => [f.visibleRoots[0]!,
      { ...companion, id: ROOT_OTHER, name: 'C', leadRootId: lead === null ? null : ROOT_B },
      { ...companion, leadRootId: lead }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    for (const id of [ROOT_B, ROOT_OTHER]) {
      await f.engine.runtime(id)!.store.mutate({ putUnsyncable: [
        { nodeId: id === ROOT_B ? NOTE_B : NOTE_KEEP, kind: 'note', path: 'Note.md', reason: 'too-large' },
      ] });
    }
    // A stale cycle, a dangling link, the corrected projection and no visible support.
    for (lead of [ROOT_OTHER, ROOT_W, ROOT_A, null]) {
      await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
        .resolves.toEqual({ state: 'blocked', count: 2 });
      await f.engine.finishLeave(ROOT_A, false);
    }
    // A different visible supplier outside the placement proves the chain survives.
    lead = ROOT_W;
    const list = f.api.listRoots;
    f.api.listRoots = async () => [...await list(), { ...companion, id: ROOT_W, name: 'Other' }];
    await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
      .resolves.toEqual({ state: 'ready', count: 0 });
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('Leave needs consent for a paused upload on a separately placed companion', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    const file = { ...b, kind: 'file' as const, name: 'Data.bin', path: 'B/Data.bin',
      role: 'editor' as const, ownerName: 'Owner', leadRootId: ROOT_A };
    await f.registry.putRoot(file);
    const store = await openLocalStore(b.storeName, f.idb);
    await store.setBinding(rootBinding(ROOT_B, file.name, file.role, file.ownerName));
    await store.mutate({ deleteNodeIds: [NOTE_B] });
    store.close();
    const bytes = new TextEncoder().encode('data');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    f.nodes.set(ROOT_B, [nodeView(FILE_A, file.name, 'file', null, content)]);
    f.api.downloadRange = vi.fn(async () => bytes);
    f.api.listRoots = async () => [f.visibleRoots[0]!, { ...f.visibleRoots[1]!, ...file }];
    f.api.startUpload = vi.fn(async () => ({ status: 'open' as const, upload_id: FILE_A,
      piece_bytes: 4_194_304, missing: [0], result: null }));
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.pauseTransfers();
    await f.vault.writeBinary(file.path, new TextEncoder().encode('edit'));
    await vi.waitFor(() => expect(f.engine.transfers()).toMatchObject([{ state: 'paused', direction: 'up' }]));
    const controller = new AbortController();
    const progress = vi.fn(() => controller.abort(new Error('Paused upload cannot progress')));
    await expect(f.engine.prepareLeave(ROOT_A, progress, controller.signal)).resolves.toEqual({ state: 'blocked', count: 1 });
    expect(progress).not.toHaveBeenCalled();
    expect(f.engine.transfers()).toMatchObject([{ state: 'paused' }]);
    expect(f.api.putPiece).not.toHaveBeenCalled();
    // Resuming makes the former consent stale before POST.
    f.engine.resumeTransfers();
    const send = vi.fn(async () => undefined);
    await expect(f.engine.postLeave(ROOT_A, send)).resolves.toBe('changed');
    expect(send).not.toHaveBeenCalled();
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('Leave needs consent for a paused upload on a companion whose write access the left note supplies', async () => {
    const f = await fileRootFixture('manager');
    const note = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(note, NOTE_A, 'alpha');
    note.close();
    // The file was placed with the viewer note. Manager note A, accepted later, supplies write access.
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    const file = { ...b, kind: 'file' as const, name: 'Data.bin', path: 'B/Data.bin',
      role: 'manager' as const, ownerName: 'Owner', leadRootId: ROOT_OTHER };
    await f.registry.putRoot(file);
    const store = await openLocalStore(b.storeName, f.idb);
    await store.setBinding(rootBinding(ROOT_B, file.name, file.role, file.ownerName));
    await store.mutate({ deleteNodeIds: [NOTE_B] });
    store.close();
    const bytes = new TextEncoder().encode('data'), edit = new TextEncoder().encode('edit');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    f.nodes.set(ROOT_B, [nodeView(FILE_A, file.name, 'file', null, content)]);
    f.api.downloadRange = vi.fn(async () => bytes);
    const viewer: RootInfo = { ...f.visibleRoots[0]!, id: ROOT_OTHER, name: 'Viewer.md', kind: 'file', role: 'viewer' };
    const writer: RootInfo = { ...f.visibleRoots[0]!, name: 'Note.md', kind: 'file' };
    // B2-A projects the supplier that sustains the companion's write access.
    const image: RootInfo = { ...f.visibleRoots[1]!, ...file, leadRootId: writer.id };
    f.api.listRoots = async () => [viewer, writer, image];
    f.api.startUpload = vi.fn(async () => ({ status: 'open' as const, upload_id: FILE_A,
      piece_bytes: 4_194_304, missing: [0], result: null }));
    f.api.commitUpload = vi.fn(async () => {
      const node = nodeView(FILE_A, file.name, 'file', null,
        { ...content, seq: 2, version_id: OP_A, sha256: await sha256Bytes(edit) });
      f.nodes.set(ROOT_B, [node]);
      f.api.downloadRange = vi.fn(async () => edit);
      return { node, version_id: OP_A, replaced: null };
    });
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.pauseTransfers();
    await f.vault.writeBinary(file.path, edit);
    await vi.waitFor(() => expect(f.engine.transfers()).toMatchObject([{ state: 'paused', direction: 'up' }]));
    const controller = new AbortController();
    const progress = vi.fn(() => controller.abort(new Error('Paused upload cannot progress')));
    await expect(f.engine.prepareLeave(ROOT_A, progress, controller.signal)).resolves.toEqual({ state: 'blocked', count: 1 });
    await f.engine.finishLeave(ROOT_A, false);
    // Deleting the note and choosing Move back sends no Leave and restores it.
    await f.vault.trash(writer.name);
    const { actions, api } = actionFixture(f, async ({ actions }) => actions[0]?.id === 'leave' ? 'leave' : 'move-back');
    await expect(actions.onTopDeleted(ROOT_A)).resolves.toBe('kept');
    expect(api.leave).not.toHaveBeenCalled();
    expect(await f.vault.readText(writer.name)).toBe('alpha');
    await expect(f.engine.prepareLeave(ROOT_A, progress, controller.signal)).resolves.toEqual({ state: 'blocked', count: 1 });
    expect(progress).not.toHaveBeenCalled();
    expect(f.api.putPiece).not.toHaveBeenCalled();
    // Resuming makes the former consent stale before POST, and the edit drains.
    f.engine.resumeTransfers();
    const send = vi.fn(async () => undefined);
    await expect(f.engine.postLeave(ROOT_A, send)).resolves.toBe('changed');
    expect(send).not.toHaveBeenCalled();
    await f.engine.finishLeave(ROOT_A, false);
    await vi.waitFor(() => expect(f.api.commitUpload).toHaveBeenCalledOnce());
    expect(vi.mocked(f.api.putPiece).mock.calls[0]![2]).toEqual(edit);
    // A fresh Leave succeeds. The server then projects the viewer note and its role.
    await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal)).resolves.toEqual({ state: 'ready', count: 0 });
    const retained = { ...image, role: 'viewer' as const, leadRootId: viewer.id };
    await expect(f.engine.postLeave(ROOT_A, async () => {
      f.api.listRoots = async () => [viewer, retained];
    })).resolves.toBe('left');
    await f.engine.finishLeave(ROOT_A, true);
    await f.engine.updateRootFromAccount(retained);
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ role: 'viewer', leadRootId: viewer.id, path: file.path });
    expect(f.vault.binary(file.path)).toEqual(edit);
  });

  it('rootInfoApplied is true only for a held record that already matches the account root', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll(); await f.engine.rootsSettled();
    const a: RootInfo = { id: ROOT_A, name: 'A', kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null };
    await expect(f.engine.rootInfoApplied(a)).resolves.toBe(true);
    for (const changed of [
      { ...a, name: 'Renamed' }, { ...a, role: 'editor' as const }, { ...a, ownerName: 'Someone' },
      { ...a, leadRootId: ROOT_B }, { ...a, parent: { rootId: ROOT_B, mountNodeId: REMOTE_FOLDER } },
      { ...a, id: 'f'.repeat(32) },
    ]) await expect(f.engine.rootInfoApplied(changed)).resolves.toBe(false);
  });

  it('rootInfoApplied is false while an adoption is pending', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll(); await f.engine.rootsSettled();
    const b: RootInfo = { id: ROOT_B, name: 'B', kind: 'folder', role: 'owner', ownerName: '', parent: null, leadRootId: null };
    await expect(f.engine.rootInfoApplied(b)).resolves.toBe(true);
    await f.registry.beginAdoption({ rootId: ROOT_B, fromRootId: ROOT_A, mountNodeId: REMOTE_FOLDER, kind: 'folder', step: 'copying' });
    await expect(f.engine.rootInfoApplied(b)).resolves.toBe(false);
    await f.registry.completeAdoption(ROOT_B);
    await expect(f.engine.rootInfoApplied(b)).resolves.toBe(true);
  });

  it('Leave ignores a separately placed file from another owner even when parked or offline', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    const file = { ...b, kind: 'file' as const, name: 'Data.bin', path: 'B/Data.bin',
      role: 'editor' as const, ownerName: 'Other owner' };
    await f.registry.putRoot(file);
    const store = await openLocalStore(b.storeName, f.idb);
    await store.setBinding(rootBinding(ROOT_B, file.name, file.role, file.ownerName));
    await store.mutate({ deleteNodeIds: [NOTE_B] });
    store.close();
    const bytes = new TextEncoder().encode('data');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    f.nodes.set(ROOT_B, [nodeView(FILE_A, file.name, 'file', null, content)]);
    f.api.downloadRange = vi.fn(async () => bytes);
    f.api.listRoots = async () => [f.visibleRoots[0]!, { ...f.visibleRoots[1]!, ...file }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    const other = f.engine.runtime(ROOT_B)!;
    await other.store.putTransfer({ nodeId: FILE_A, uploadId: null, queuedAt: 1, sha256: await hash('edit'),
      size: 4, baseVersionId: VERSION_A, quotaBlocked: true });
    expect((await other.uploadSnapshot()).entries).toMatchObject([{ state: 'quota' }]);
    for (const offline of [false, true]) {
      if (offline) other.pauseNetwork();
      expect(other.uploadOffline).toBe(offline);
      await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
        .resolves.toEqual({ state: 'ready', count: 0 });
      expect(await other.store.transfers()).toHaveLength(1);
      await f.engine.finishLeave(ROOT_A, false);
    }
  });

  it('Leave waits for the parent to acknowledge a mount rename', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const reply = deferred<void>(), settled = vi.fn(), progress = vi.fn();
    const apply = f.api.applyOps;
    f.api.applyOps = vi.fn(async (...args: Parameters<SyncEngineApi['applyOps']>) => {
      await reply.promise;
      return apply(...args);
    });
    const store = f.engine.runtime(ROOT_A)!.store;
    await store.mutate({ enqueueOps: [{ type: 'rename', node_id: REMOTE_FOLDER, name: 'Shared',
      op_id: OP_A, originPath: 'Old', kind: 'folder' }] });
    const prepared = f.engine.prepareLeave(ROOT_A, progress, new AbortController().signal).then(settled);
    try {
      await vi.waitFor(() => expect(f.api.applyOps).toHaveBeenCalled());
      expect(vi.mocked(f.api.applyOps).mock.calls[0]![0]).toBe(ROOT_A);
      expect(progress).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
    } finally { reply.resolve(); }
    await prepared;
    expect(await store.queued()).toEqual([]);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'ready', count: 0 });
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('Leave waits for a queued mount delete after the parent node row disappears', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const sending = deferred<void>(), reply = deferred<void>(), progress = vi.fn(), settled = vi.fn();
    vi.mocked(f.api.applyOps).mockImplementation(async (_root, ops) => {
      sending.resolve();
      await reply.promise;
      return { results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })) };
    });
    const store = f.engine.runtime(ROOT_A)!.store;
    await store.mutate({ deleteNodeIds: [REMOTE_FOLDER], enqueueOps: [
      { type: 'delete', node_id: REMOTE_FOLDER, op_id: OP_A, originPath: 'Shared' },
    ] });
    const prepared = f.engine.prepareLeave(ROOT_A, progress, new AbortController().signal).then(settled);
    try {
      await Promise.race([sending.promise, prepared]);
      expect(settled).not.toHaveBeenCalled();
      expect(deleteOps(f)).toMatchObject([{ rootId: ROOT_A, operation: { node_id: REMOTE_FOLDER } }]);
      expect(progress).not.toHaveBeenCalled();
    } finally { reply.resolve(); }
    await prepared;
    expect(await store.queued()).toEqual([]);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ state: 'ready', count: 0 });
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('Leave protects a sibling upload while the first deleted top waits for a decision', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    f.visibleRoots[1]!.role = 'editor';
    const b = (await f.registry.roots()).find((record) => record.rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, role: 'editor', ownerName: 'Owner' });
    const store = await openLocalStore(b.storeName, f.idb);
    await store.setBinding(rootBinding(ROOT_B, 'B', 'editor', 'Owner'));
    store.close();
    f.nodes.get(ROOT_B)!.push(nodeView(FILE_A, 'Gone.bin', 'file'));
    f.api.startUpload = vi.fn(async () => ({ status: 'open' as const, upload_id: UPLOAD_A,
      piece_bytes: 4_194_304, missing: [0], result: null }));
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_B)!;
    const release = await f.engine['byteBudget'].beginTransfer();
    const first = deferred<void>(), decision = vi.fn(), ready = vi.fn();
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: async (id) => {
      decision(id);
      if (id === ROOT_A) await first.promise;
      else {
        ready(await f.engine.prepareLeave(id, vi.fn(), new AbortController().signal));
        await f.engine.finishLeave(id, false);
      }
      return 'kept';
    } });
    try {
      await f.vault.writeBinary('B/Gone.bin', new TextEncoder().encode('gone'));
      await vi.waitFor(() => expect(runtime.getStatus().files.queued).toBe(1));
      expect(await runtime.store.transfers()).toHaveLength(1);
      await f.vault.trash('A'); await f.vault.trash('B');
      emitDeletes(f.vault, ['A', 'B']);
      f.clock.advance(250);
      await vi.waitFor(() => expect(decision).toHaveBeenCalledExactlyOnceWith(ROOT_A));
      release();
      await runtime['files']!['waitForLaneJobs']();
      expect(await runtime.store.transfers()).toHaveLength(1);
    } finally { release(); first.resolve(); }
    await vi.waitFor(() => expect(ready).toHaveBeenCalledExactlyOnceWith({ state: 'blocked', count: 1 }));
  });

  it('Leave handles exclusively mounted descendants before a delayed parent delete', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const reply = deferred<void>(), decision = vi.fn();
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: async (id, mounted) => {
      decision(id, mounted);
      await reply.promise;
      return 'kept';
    } });
    await f.vault.trash('A');
    emitDeletes(f.vault, ['A/Shared/Note.md']);
    f.clock.advance(250);
    try {
      await vi.waitFor(() => expect(decision).toHaveBeenCalled());
      emitDeletes(f.vault, ['A']);
      f.clock.advance(250);
      expect(deleteOps(f)).toEqual([]);
    } finally { reply.resolve(); }
    await f.engine['changeTail'];
    expect(decision).toHaveBeenCalledExactlyOnceWith(ROOT_A, false);
    expect(deleteOps(f)).toEqual([]);
  });

  it('reclassifies a mounted note delete after a transient ancestor stat failure', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const stat = f.vault.stat.bind(f.vault);
    let unavailable = true;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (path, physical) => {
      if (path === 'A' && unavailable) throw new Error('ancestor unavailable');
      return stat(path, physical);
    });
    await f.vault.trash('A/Shared/Note.md');
    emitDeletes(f.vault, ['A/Shared/Note.md']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(f.engine.status().aggregate.lastError).toBe('ancestor unavailable'));
    expect(deleteOps(f)).toEqual([]);
    const unrelated = vi.spyOn(f.engine.runtime(ROOT_A)!, 'handleChange');
    f.vault.emit({ type: 'modify', kind: 'file', path: 'A/Note.md' });
    await f.engine['changeTail'];
    expect(unrelated).toHaveBeenCalledWith({ type: 'modify', kind: 'file', path: 'Note.md' });
    f.clock.advance(250);
    await f.engine['changeTail'];
    expect(deleteOps(f)).toEqual([]);
    unavailable = false;
    f.clock.advance(1_000);
    await vi.waitFor(() => expect(deleteOps(f)).toMatchObject([{ rootId: ROOT_B, operation: { node_id: NOTE_B } }]));
    expect(await f.vault.pathExists('A/Shared')).toBe(true);
    expect(f.engine.status().aggregate.lastError).not.toBe('ancestor unavailable');

    // If the parent really went away, a later top callback claims the
    // uncertain children instead of synthesizing another remote delete.
    const decision = vi.fn(async () => 'kept' as const);
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: decision });
    unavailable = true;
    await f.vault.trash('A');
    emitDeletes(f.vault, ['A/Shared/Other.md']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    expect(f.engine.status().aggregate.lastError).toBe('ancestor unavailable');
    emitDeletes(f.vault, ['A']);
    f.clock.advance(250);
    await f.engine['changeTail'];
    f.clock.advance(1_000);
    await f.engine['changeTail'];
    expect(decision).toHaveBeenCalledExactlyOnceWith(ROOT_A, false);
    expect(deleteOps(f)).toHaveLength(1);
  });

  it.each(['unrelated rebase', 'interleaved event', 'changed mount', 'recreated mount', 'superseded callback'])(
    'keeps a synthesized mount delete on the mount across a placement reload (%s)', async (mode) => {
      const f = await placedNestedFixture('', 'editor');
      refuseParentDeletes(f);
      await f.registry.putRoot({ ...f.parent, rootId: ROOT_OTHER, storeName: 'store-c', name: 'C', path: 'C' });
      const store = await openLocalStore('store-c', f.idb);
      await store.setBinding(rootBinding(ROOT_OTHER, 'C', 'editor', 'Owner'));
      store.close();
      await f.vault.createFolder('C');
      f.nodes.set(ROOT_OTHER, []);
      f.api.listRoots = async () => [f.outer, f.nested, { ...f.outer, id: ROOT_OTHER, name: 'C' }];
      await f.engine.startAll(); await f.engine.rootsSettled();
      f.engine.setRootActions(actionFixture(f, async () => null).actions);
      const original = f.engine.rootRecord(ROOT_B)!;
      const entered = deferred<void>(), release = deferred<void>(), checked = deferred<void>();
      const rebase = f.registry.rebasePaths.bind(f.registry);
      // A real rebase of the unrelated root C holds the placement queue and rebuilds every record.
      vi.spyOn(f.registry, 'rebasePaths').mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return rebase(...args);
      });
      const moving = f.engine.moveRootLocally(ROOT_OTHER, 'D');
      try {
        await entered.promise;
        await f.vault.trash('A/Shared');
        const stat = f.vault.stat.bind(f.vault);
        vi.spyOn(f.vault, 'stat').mockImplementation(async (...args) => {
          const value = await stat(...args);
          if (args[0] === 'A/Shared' && value === null) checked.resolve();
          return value;
        });
        if (mode === 'interleaved event') f.vault.emit({ type: 'modify', path: 'Outside.md', kind: 'file' });
        emitDeletes(f.vault, ['A/Shared/Note.md']);
        f.clock.advance(250);
        await checked.promise;
        if (mode === 'recreated mount') await f.vault.writeText('A/Shared/Note.md', 'new work');
        if (mode === 'superseded callback') {
          await f.vault.writeText('A/Shared/Note.md', 'new work');
          await f.vault.trash('A/Shared');
        }
        if (mode === 'changed mount') await f.registry.putRoot({ ...original,
          mount: { parentRootId: ROOT_A, mountNodeId: MOUNT_OTHER } });
      } finally { release.resolve(); await moving; }
      await f.engine['changeTail'];
      expect(f.engine.rootRecord(ROOT_B)).not.toBe(original);
      await parentSettled(f);
      if (mode === 'recreated mount' || mode === 'superseded callback') {
        expect(deleteOps(f)).toEqual([]);
        if (mode === 'recreated mount') expect(await f.vault.readText('A/Shared/Note.md')).toBe('new work');
        return;
      }
      if (mode === 'changed mount') {
        // The mount is reclassified on retry, never routed as child-note deletes.
        expect(deleteOps(f)).toEqual([]);
        expect(f.engine['uncertainDeletes'].size).toBe(1);
        return;
      }
      expect(deleteOps(f)).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: REMOTE_FOLDER }) }]);
      expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    });

  // B2-C2 concern 1: with no rebase, an unrelated event in the batch cleared the
  // subtree receipt and an editor's mount deletion deleted the child root's note.
  it.each(['before', 'after', 'between'])(
    'keeps a mount deletion on the mount beside an unrelated event in its batch (%s)', async (mode) => {
      const f = await placedNestedFixture('', 'editor');
      refuseParentDeletes(f);
      if (mode === 'between') {
        f.nodes.get(ROOT_B)!.push(nodeView(NOTE_CLEAN, 'Other.md', 'note', await hash('charlie')));
        const store = await openLocalStore('store-b', f.idb);
        await store.mutate({ putNodes: [localNode(NOTE_CLEAN, 'Other.md', 'note', await hash('charlie'), 7)] });
        await seedSyncedNote(store, NOTE_CLEAN, 'charlie');
        store.close();
        await f.vault.writeText('B/Other.md', 'charlie');
      }
      await f.engine.startAll(); await f.engine.rootsSettled();
      f.engine.setRootActions(actionFixture(f, async () => null).actions);
      await f.vault.trash('A/Shared');
      const unrelated = () => f.vault.emit({ type: 'modify', path: 'Outside.md', kind: 'file' });
      if (mode === 'before') unrelated();
      emitDeletes(f.vault, ['A/Shared/Note.md']);
      if (mode !== 'before') unrelated();
      if (mode === 'between') emitDeletes(f.vault, ['A/Shared/Other.md']);
      f.clock.advance(250);
      await f.engine['changeTail'];
      await parentSettled(f);
      f.clock.advance(60_000);
      await f.engine['changeTail'];
      await parentSettled(f);
      expect(deleteOps(f)).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: REMOTE_FOLDER }) }]);
      expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId, operations]) =>
        rootId === ROOT_B && operations.some(({ type }) => type === 'delete'))).toEqual([]);
      expect((await f.engine.runtime(ROOT_B)!.store.queued()).filter(({ type }) => type === 'delete')).toEqual([]);
      expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
      if (mode === 'between') expect(await f.vault.readText('A/Shared/Other.md')).toBe('charlie');
      expect(f.engine['uncertainDeletes'].size).toBe(0);
    });

  it('claims the callbacks of a synthesized mount delete whose folder returns without an event', async () => {
    const f = await placedNestedFixture('', 'editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    await f.vault.trash('A/Shared');
    const stat = f.vault.stat.bind(f.vault);
    const checked = deferred<void>(), release = deferred<void>();
    vi.spyOn(f.vault, 'stat').mockImplementation(async (...args) => {
      const value = await stat(...args);
      if (args[0] === 'A/Shared' && value === null) checked.resolve();
      return value;
    });
    const placement = f.engine['queuePlacement'](() => release.promise);
    try {
      emitDeletes(f.vault, ['A/Shared/Note.md']);
      f.clock.advance(250);
      await checked.promise;
      // The folder is back with no event; Note.md is still absent.
      f.vault.addHiddenFile('A/Shared/Other.md', 'other');
    } finally { release.resolve(); await placement; }
    await f.engine['changeTail'];
    await parentSettled(f);
    f.clock.advance(60_000);
    await f.engine['changeTail'];
    await parentSettled(f);
    expect(deleteOps(f).filter(({ rootId }) => rootId === ROOT_B)).toEqual([]);
    expect(f.engine['uncertainDeletes'].size).toBe(0);
    expect([...f.engine['arrivals'].keys()].filter(({ path }) =>
      path === 'A/Shared' || path.startsWith('A/Shared/'))).toEqual([]);
  });

  it.each(['event', 'disk only'])('rechecks a synthesized mount delete after the placement wait (%s)', async (source) => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const path = 'A/Shared/Note.md';
    await f.vault.trash('A/Shared');
    const stat = f.vault.stat.bind(f.vault);
    const checked = deferred<void>(), release = deferred<void>();
    let unavailable = true;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (target, physical) => {
      if (target === 'A' && unavailable) throw new Error('ancestor unavailable');
      const result = await stat(target, physical);
      if (target === 'A/Shared' && result === null && !unavailable) checked.resolve();
      return result;
    });
    emitDeletes(f.vault, [path]);
    f.clock.advance(250);
    await f.engine['changeTail'];
    expect(f.engine.status().aggregate.lastError).toBe('ancestor unavailable');
    unavailable = false;
    const placement = f.engine['queuePlacement'](() => release.promise);
    const parent = vi.spyOn(f.engine.runtime(ROOT_A)!, 'handleChange');
    try {
      f.clock.advance(1_000);
      await checked.promise;
      if (source === 'event') await f.vault.writeText(path, 'new work');
      else f.vault.addHiddenFile(path, 'new work');
    } finally { release.resolve(); await placement; }
    await f.engine['changeTail'];
    expect(parent.mock.calls.filter(([change]) => change.type === 'delete')).toEqual([]);
    expect(deleteOps(f)).toEqual([]);
    expect(await f.vault.readText(path)).toBe('new work');
  });

  async function restartWithRejectedFolder(f: Awaited<ReturnType<typeof twoRootFixture>>) {
    await f.engine.stop();
    const ctime = await f.vault.folderCreatedAt('A');
    expect(ctime).toBeTypeOf('number');
    expect((await f.registry.roots())[0]?.rejectedFolderCtime).toBe(ctime);
    const registry = await openRegistry(f.installId, f.idb);
    registries.push(registry);
    const { engine } = engineFixture({ ...f, registry });
    const { bindings } = await engine['livePlacements'].refresh();
    expect([...bindings.values()].find(({ root }) => root.rootId === ROOT_A)?.identity).toBeNull();
    await engine.startAll();
    return { registry, engine };
  }

  it('preserves a rejected replacement folder when shared Stop resumes after restart', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    vi.spyOn(f.engine.runtime(ROOT_A)!, 'freezeForCleanup').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    await f.vault.trash('A');
    await f.vault.createFolder('A');
    await f.vault.writeText('A/Private.md', 'replacement');

    const { registry, engine } = await restartWithRejectedFolder(f);
    expect(await f.vault.readText('A/Private.md')).toBe('replacement');
    expect(engine.rootRecord(ROOT_A)).toBeNull();
    expect(await registry.pendingStops()).toEqual([]);
    expect(await registry.pendingCleanups()).toEqual([]);
    expect(await registry.localPaths()).toContain('A');
  });

  async function interruptLoss(f: Awaited<ReturnType<typeof twoRootFixture>>) {
    expect(await liveTop(f.engine, ROOT_A)).toBe('A');
    f.visibleRoots = f.visibleRoots.slice(1);
    vi.spyOn(f.vault, 'removePermanent').mockRejectedValueOnce(new Error('interrupted'));
    expect(await f.engine.runtime(ROOT_A)!.checkAccess('kick')).toBe('lost');
    await expect(f.engine.accessSettled).rejects.toThrow('interrupted');
    expect(await f.registry.pendingCleanups()).toMatchObject([{ reason: 'removed', cleared: [] }]);
  }

  it.each(['viewer', 'editor'] as const)('keeps private files local on a same-session regrant after a journal retry (%s)', async (role) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const [original, other] = f.visibleRoots;
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await f.engine.startAll(); await f.engine.rootsSettled();
      await interruptLoss(f);
      await f.engine.resumeCleanups();
      expect(f.engine.status().roots.get(ROOT_A)?.state).toBe('error');
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      await f.vault.writeText('A/Private.md', 'personal');
      f.vault.emit({ type: 'create', path: 'A/Private.md', kind: 'file' });
      await f.engine['changeTail'];
      vi.mocked(f.api.applyOps).mockClear();
      f.visibleRoots = [{ ...original!, role }, other!];
      await f.engine.updateRootFromAccount(f.visibleRoots[0]!);
      await f.engine.rootsSettled();
      expect(await f.vault.readText('A/Private.md')).toBe('personal');
      expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops))
        .not.toContainEqual(expect.objectContaining({ name: 'Private.md' }));
      const path = f.engine.rootRecord(ROOT_A)!.path;
      expect(path).not.toBe('A');
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('alpha');
      expect(f.engine.rootForPath('A/Private.md')).toBeNull();
      expect(await f.registry.localPaths()).toContain('A');
      expect(await f.registry.pendingCleanups()).toEqual([]);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it.each(['retry', 'account event'])('downloads a same-session regrant afresh after interruption before the loss journal (%s)', async (via) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await confirmThenDisconnect(f, ROOT_A);
      await f.vault.writeText('A/Private.md', 'personal');
      f.api.listRoots = async () => [{ ...f.visibleRoots[0]!, role: 'viewer' }, f.visibleRoots[1]!];
      if (via === 'retry') await f.engine.resumeCleanups();
      else await f.engine.cleanupRoot(ROOT_A, 'removed');
      await f.engine.rootsSettled();
      expect(await f.vault.readText('A/Private.md')).toBe('personal');
      const path = f.engine.rootRecord(ROOT_A)!.path;
      expect(path).not.toBe('A');
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('alpha');
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it.each(['observed', 'while closed'] as const)('preserves a replacement folder on authenticated loss recovery (%s)', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const store = await openLocalStore('store-a', f.idb);
    const digest = await hash('prior');
    await store.mutate({ putNodes: [localNode(NOTE_KEEP, 'Other.md', 'note', digest, 5)] });
    store.close();
    f.nodes.get(ROOT_A)!.push(nodeView(NOTE_KEEP, 'Other.md', 'note', digest));
    await f.vault.writeText('A/Other.md', 'prior');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    expect(f.engine.runtime(ROOT_A)!.trackedPath(NOTE_KEEP)).toBe('Other.md');
    await interruptLoss(f);
    if (when === 'while closed') await f.engine.stop();
    // Keep the actual tracked note across the folder replacement.
    await f.vault.rename('A/Note.md', 'Note.md');
    await f.vault.trash('A');
    await f.vault.createFolder('A');
    await f.vault.rename('Note.md', 'A/Note.md');
    await f.vault.writeText('A/Private.md', 'replacement');
    await f.vault.writeText('A/Other.md', 'mine!');
    await f.vault.createFolder('A/Empty');

    const { registry, engine } = when === 'observed' ? await restartWithRejectedFolder(f) : await reopenAfterLoss(f);
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Private.md')).toBe('replacement');
    expect(await f.vault.pathExists('A/Empty')).toBe(true);
    await engine.resumeCleanups();
    expect(await f.vault.readText('A/Private.md')).toBe('replacement');
    expect(await f.vault.pathExists('A/Other.md')).toBe(false);
    expect(await registry.pendingCleanups()).toHaveLength(1);
    expect(engine.runtime(ROOT_A)).toBeNull();
    expect(await liveTop(engine, ROOT_A)).toBeUndefined();
  });

  async function reopenAfterLoss(f: Awaited<ReturnType<typeof twoRootFixture>>) {
    const registry = await openRegistry(f.installId, f.idb);
    registries.push(registry);
    expect((await registry.roots())[0]?.rejectedFolderCtime).toBeUndefined();
    const { engine } = engineFixture({ ...f, registry });
    await engine.startAll();
    return { engine, registry };
  }

  it.each([false, true])('keeps a timestamp-preserving copy on restart (original tracked file: %s)', async (original) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    await interruptLoss(f);
    await f.engine.stop();
    const vault = new MemoryVault({ 'A/Private.md': 'personal', 'B/Note.md': 'bravo',
      ...(original && { 'A/Note.md': 'alpha' }) });
    expect(await vault.folderCreatedAt('A')).toBe(await f.vault.folderCreatedAt('A'));
    const { registry, engine } = await reopenAfterLoss({ ...f, vault });
    await engine.resumeCleanups();
    expect(await vault.readText('A/Private.md')).toBe('personal');
    expect(await vault.pathExists('A/Note.md')).toBe(false);
    expect(await vault.readText('B/Note.md')).toBe('bravo');
    expect(await registry.pendingCleanups()).toMatchObject([{ cleared: [] }]);
    expect(engine.status().roots.get(ROOT_A)?.state).toBe('error');
  });

  it.each(['after shutdown', 'journal retry'])('removes edited tracked paths on first check %s', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    if (when === 'after shutdown') {
      await f.engine.stop();
      f.visibleRoots = f.visibleRoots.slice(1);
      await f.vault.trash('A');
      expect(await f.registry.pendingCleanups()).toEqual([]);
    } else await interruptLoss(f);
    await f.vault.writeText('A/Note.md', 'edited after shutdown');
    await f.vault.writeText('A/Private.md', 'personal');
    const { engine, registry } = when === 'after shutdown' ? await reopenAfterLoss(f) : f;
    if (when === 'after shutdown') await engine.accessSettled;
    await engine.rootsSettled();
    await engine.resumeCleanups();
    expect(await f.vault.readText('A/Private.md')).toBe('personal');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await registry.pendingCleanups()).toMatchObject([{ reason: 'removed', cleared: [] }]);
    expect(engine.status().roots.get(ROOT_A)?.state).toBe('error');
  });

  it.each(['journal', 'first discovery'])('deletes an offline-edited tracked note on cold recovery (%s)', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    try {
      const { a, shared } = await attachTwoRoots(f, server);
      await f.engine.rootsSettled();
      f.docSockets[0]!.webSocket!.send = vi.fn();
      shared.getText('content').insert(5, ' private');
      const edit = 'alpha private';
      await f.vault.writeText('A/Note.md', edit);
      await a.ingestDisk(NOTE_A, edit);
      expect(await a.store.noteUploads()).toMatchObject([{ nodeId: NOTE_A }]);
      expect(await a.store.nodes()).toMatchObject([{ syncedSha256: await hash(edit), size: edit.length }]);
      const start = Notice.messages.length;
      await f.vault.writeText('A/Private.md', 'untracked');
      if (when === 'journal') await interruptLoss(f);
      else {
        a.pauseNetwork();
        f.visibleRoots = f.visibleRoots.slice(1);
      }
      await f.engine.stop();
      expect(await f.vault.readText('A/Note.md')).toBe(edit);
      expect(Notice.messages.slice(start)).toEqual([]);
      const { engine } = await reopenAfterLoss(f);
      await engine.accessSettled;
      await engine.rootsSettled();
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 1 unsent changes discarded']);
      await engine.resumeCleanups();
      expect(await f.vault.readText('A/Private.md')).toBe('untracked');
      expect(Notice.messages.slice(start)).toHaveLength(1);
      expect(engine.status().roots.get(ROOT_A)?.state).toBe('error');
      expect(engine.runtime(ROOT_A)?.canHandleChanges()).toBeFalsy();
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it('distinguishes a queued offline attachment from an untracked file on restart', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const a = f.engine.runtime(ROOT_A)!;
    a.pauseNetwork();
    await f.vault.writeBinary('A/Pending.bin', new Uint8Array([1, 2]));
    await vi.waitFor(async () => expect(await a.store.queued()).toMatchObject([{ type: 'create', name: 'Pending.bin' }]));
    expect((await a.store.nodes()).map(({ path }) => path)).toContain('Pending.bin');
    await f.engine.stop();
    await f.vault.writeText('A/Note.md', 'offline edit');
    await f.vault.writeText('A/Private.md', 'personal');
    const start = Notice.messages.length;
    f.visibleRoots = f.visibleRoots.slice(1);
    const { engine } = await reopenAfterLoss(f);
    await engine.accessSettled;
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.pathExists('A/Pending.bin')).toBe(false);
    expect(await f.vault.readText('A/Private.md')).toBe('personal');
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 2 unsent changes discarded']);
    expect(engine.status().roots.get(ROOT_A)?.state).toBe('error');
  });

  it('removes the whole live folder on uninterrupted in-session revocation', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.vault.writeText('A/Note.md', 'local edits');
    f.vault.addHiddenFile('A/Untracked.md', 'untracked');
    f.visibleRoots = f.visibleRoots.slice(1);
    expect(await f.engine.runtime(ROOT_A)!.checkAccess('kick')).toBe('lost');
    await f.engine.accessSettled;
    expect(await f.vault.pathExists('A/Untracked.md')).toBe(false);
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(f.engine.status().roots.has(ROOT_A)).toBe(false);
  });

  it.each(['journal', 'before journal', 'invitation', 'account feed'])('downloads a cold viewer regrant to a fresh folder (%s)', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const viewer = { ...f.visibleRoots[0]!, role: 'viewer' as const };
    const other = f.visibleRoots[1]!;
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      if (when !== 'before journal') {
        await f.engine.startAll(); await f.engine.rootsSettled();
        await interruptLoss(f);
      } else await confirmThenDisconnect(f, ROOT_A);
      await f.engine.stop();
      await f.vault.trash('A');
      await f.vault.writeText('A/Private.md', 'personal');
      await f.vault.writeText('Shared with me/Owner · A/Occupied.md', 'occupied');
      const delayed = when === 'invitation' || when === 'account feed';
      if (!delayed) f.api.listRoots = async () => [viewer, other];
      const { engine, registry } = await reopenAfterLoss(f);
      await engine.accessSettled;
      if (delayed) {
        expect(engine.status().roots.get(ROOT_A)?.state).toBe('error');
        f.api.listRoots = async () => [viewer, other];
        if (when === 'invitation') {
          const { actions, api } = actionFixture({ engine, registry, api: f.api }, async () => null);
          api.myInvitations.mockResolvedValue({ invitations: [{ id: OP_A, vaultId: ROOT_A, vaultName: viewer.name,
            fromName: viewer.ownerName, role: viewer.role, createdAt: '', companions: [] }] } as never);
          api.acceptInvitation.mockResolvedValue({ vault: viewer });
          try {
            const accepted = await actions.acceptInvitation(OP_A);
            expect(accepted.path).toBe(engine.rootRecord(ROOT_A)!.path);
            expect(api.putPlacement).toHaveBeenCalledWith(ROOT_A, accepted.path);
          } finally { actions.stop(); }
        } else await engine.updateRootFromAccount({ ...viewer, name: 'Renamed' });
      }
      await engine.rootsSettled();
      expect(await f.vault.readText('A/Private.md')).toBe('personal');
      expect(await f.vault.readText('Shared with me/Owner · A/Occupied.md')).toBe('occupied');
      const path = engine.rootRecord(ROOT_A)!.path;
      expect(path).not.toBe('A');
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('alpha');
      expect(engine.rootForPath('A/Private.md')).toBeNull();
      expect(engine.runtime(ROOT_A)?.roleGate?.role()).toBe('viewer');
      expect(await registry.pendingCleanups()).toEqual([]);
      expect(await registry.localPaths()).toContain('A');
      expect(await liveTop(engine, ROOT_A)).toBe(path);
      // The new installation owns only its new object.
      f.vault.addHiddenFile(`${path}/Extra`, 'untracked');
      f.api.listRoots = async () => [other];
      expect(await engine.runtime(ROOT_A)!.checkAccess('kick')).toBe('lost');
      await engine.accessSettled;
      expect(await f.vault.pathExists(path)).toBe(false);
      expect(await f.vault.readText('A/Private.md')).toBe('personal');
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it.each(['runtime drain', 'journal release', 'startup listing'])('rechecks continuity after %s for a viewer regrant', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const visible = f.visibleRoots;
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await f.engine.startAll(); await f.engine.rootsSettled();
      await interruptLoss(f);
      const replace = async () => {
        await f.vault.trash('A');
        await f.vault.writeText('A/Private.md', 'personal');
      };
      if (when === 'runtime drain') {
        const old = f.engine.runtime(ROOT_A)!;
        const freeze = old.freezeForCleanup.bind(old);
        vi.spyOn(old, 'freezeForCleanup').mockImplementationOnce(async () => {
          const result = await freeze();
          await replace();
          return result;
        });
      } else if (when === 'journal release') {
        const save = f.registry.putRoot.bind(f.registry);
        vi.spyOn(f.registry, 'putRoot').mockImplementationOnce(async (...args) => {
          await save(...args);
          expect((await f.registry.pendingCleanups())[0]?.cleared).toContain(ROOT_A);
          await replace();
        });
      } else {
        const list = f.api.listRoots!;
        f.api.listRoots = vi.fn(list).mockImplementationOnce(list).mockImplementationOnce(async () => {
          await replace();
          return list();
        });
      }
      f.visibleRoots = [{ ...visible[0]!, role: 'viewer' }, visible[1]!];
      await f.engine.resumeCleanups();
      await f.engine.rootsSettled();
      expect(await f.vault.readText('A/Private.md')).toBe('personal');
      const path = f.engine.rootRecord(ROOT_A)!.path;
      expect(path).not.toBe('A');
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('alpha');
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it.each(['original', 'legacy', 'stat unavailable'])('keeps the folder on every cold recovery (%s)', async (proof) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    if (proof === 'legacy') {
      f.visibleRoots = f.visibleRoots.slice(1);
      await f.registry.putCleanup({ id: OP_A, leadRootId: ROOT_A, reason: 'removed', roots: [(await f.registry.roots())[0]!],
        folderCtimes: { [ROOT_A]: (await f.vault.folderCreatedAt('A'))! },
        count: 0, moves: [], cleared: [], noticeClaimed: false });
    } else {
      await f.engine.startAll(); await f.engine.rootsSettled();
      await interruptLoss(f);
      expect((await f.registry.pendingCleanups())[0]?.folderCtimes).toBeUndefined();
    }
    await f.engine.stop();
    await f.vault.writeText('A/Extra.md', 'untracked');
    if (proof === 'stat unavailable') vi.spyOn(f.vault, 'folderCreatedAt').mockResolvedValue(null);
    const { registry, engine } = await reopenAfterLoss(f);
    await engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Extra.md')).toBe('untracked');
    expect(await registry.pendingCleanups()).toHaveLength(1);
  });

  it.each(['original', 'same size replacement'])('deletes the file at a tracked PDF path (%s)', async (occupant) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const bytes = new TextEncoder().encode('%PDF-1.4\nshared');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    f.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'Shared.pdf', 'file', null, content));
    f.api.downloadRange = vi.fn(async () => bytes);
    await f.engine.startAll();
    await f.engine.rootsSettled();
    expect(f.api.downloadRange).toHaveBeenCalled();
    expect(await f.vault.readBinary('A/Shared.pdf')).toEqual(bytes);
    expect(await f.engine.runtime(ROOT_A)!.store.fileStates()).toMatchObject([
      { nodeId: FILE_A, status: 'synced', size: bytes.length, sha256: content.sha256 },
    ]);
    await interruptLoss(f);
    await f.vault.rename('A/Shared.pdf', 'Shared.pdf');
    await f.vault.trash('A');
    await f.vault.createFolder('A');
    await f.vault.rename('Shared.pdf', 'A/Shared.pdf');
    const privateBytes = new TextEncoder().encode('%PDF-1.4\nmy pdf');
    if (occupant !== 'original') await f.vault.writeBinary('A/Shared.pdf', privateBytes);
    await f.vault.writeText('A/Private.md', 'replacement');
    const { engine } = await restartWithRejectedFolder(f);
    await engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Shared.pdf')).toBe(false);
    expect(await f.vault.readText('A/Private.md')).toBe('replacement');
  });

  it.each(['previous', 'current', 'edited'])('removes a tracked PDF while V2 is pending (%s)', async (which) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const v1 = new TextEncoder().encode('%PDF-1.4\nshared');
    const v2 = new TextEncoder().encode('%PDF-1.4\nsecond version');
    const content = { seq: 1, version_id: VERSION_A, size: v1.length, sha256: await sha256Bytes(v1) };
    const file = nodeView(FILE_A, 'Shared.pdf', 'file', null, content);
    f.nodes.get(ROOT_A)!.push(file);
    f.api.downloadRange = vi.fn(async () => v1);
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(await f.vault.readBinary('A/Shared.pdf')).toEqual(v1);
    f.engine.pauseTransfers();
    const next = { seq: 2, version_id: UPLOAD_A, size: v2.length, sha256: await sha256Bytes(v2) };
    const runtime = f.engine.runtime(ROOT_A)!;
    await runtime['tree']!.applyRemote([{ seq: 2, kind: 'node.upsert', node_id: FILE_A,
      node: { ...file, revision: 2, content: next } }]);
    await vi.waitFor(() => expect(f.engine.transfers()).toMatchObject([{ state: 'paused', direction: 'down' }]));
    expect((await runtime.store.nodes()).find((node) => node.id === FILE_A)).toMatchObject({
      contentVersionId: next.version_id, contentSize: v2.length, syncedSha256: next.sha256,
    });
    expect(await runtime.store.fileStates()).toMatchObject([
      { nodeId: FILE_A, versionId: VERSION_A, status: 'synced', size: v1.length, sha256: content.sha256 },
    ]);
    await interruptLoss(f);
    await f.engine.stop();
    await f.vault.trash('A');
    const edited = new TextEncoder().encode('%PDF-1.4\nmy pdf');
    await f.vault.writeBinary('A/Shared.pdf', which === 'edited' ? edited : which === 'previous' ? v1 : v2);
    const { engine } = await reopenAfterLoss(f);
    await engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Shared.pdf')).toBe(false);
    expect(await f.vault.pathExists('A')).toBe(true);
  });

  it.each(['other node', 'placeholder', 'uncommitted'] as const)('requires no receipt at a tracked PDF path (%s)', async (receipt) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const store = await openLocalStore('store-a', f.idb);
    const node = localNode(FILE_A, 'Other.pdf', 'file', null, 4);
    await store.mutate({ putNodes: [node] });
    await store.putFileState({ nodeId: receipt === 'other node' ? PLACEHOLDER_A : FILE_A,
      versionId: receipt === 'uncommitted' ? null : VERSION_A, sha256: await hash('mine'),
      status: receipt === 'placeholder' ? 'placeholder' : 'synced', size: 4, mtime: 1, pinned: false });
    store.close();
    await f.vault.writeText('A/Other.pdf', 'mine');
    f.visibleRoots = f.visibleRoots.slice(1);
    await f.engine.startAll();
    await f.engine.accessSettled;
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.pathExists('A/Other.pdf')).toBe(false);
  });

  it('rechecks the lost folder identity inside a pending removal', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    const remove = f.vault.removePermanent.bind(f.vault);
    vi.spyOn(f.vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe('A/Note.md');
      await f.vault.trash('A');
      await f.vault.createFolder('A');
      await f.vault.writeText('A/Note.md', 'private');
      await remove(...args);
    });
    await expect(f.engine.stopRoot(ROOT_A, 'removed')).rejects.toThrow('Cleanup boundary changed');
    expect(await f.vault.readText('A/Note.md')).toBe('private');
    await f.vault.writeText('A/Private.md', 'untracked');
    await f.engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Private.md')).toBe('untracked');
  });

  it('finishes Stop with a second mounted child and an unlocated foreign placement', async () => {
    const f = await nestedFixture(false);
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const other: RootInfo = { ...f.nested, id: ROOT_OTHER, role: 'editor', name: 'Other',
      parent: { rootId: ROOT_A, mountNodeId: MOUNT_OTHER } };
    f.api.listRoots = async () => [f.outer, f.nested, other];
    f.nodes.get(ROOT_A)!.push({ ...nodeView(MOUNT_OTHER, other.name, 'folder'),
      mount: { rootId: other.id, kind: 'folder' } });
    const digest = await hash('bravo');
    f.nodes.set(other.id, [nodeView(NOTE_B, 'Note.md', 'note', digest)]);
    const store = await openLocalStore(f.engine.createRootRecord(other, 'A/Other').storeName, f.idb);
    await store.setBinding(rootBinding(other.id, other.name, other.role, other.ownerName));
    await store.mutate({ putNodes: [localNode(NOTE_B, 'Note.md', 'note', digest, 5)] });
    store.close();
    // Seed the mount without racing a parent-level folder creation event.
    await f.vault.createFolder('A/Other');
    await f.vault.writeText('A/Other/Note.md', 'bravo');
    await f.engine.mountRoot(other);
    await f.engine.rootsSettled();
    const roots = await f.registry.roots();
    expect(roots.map((r) => r.rootId)).toEqual([ROOT_A, ROOT_B, ROOT_OTHER]);
    expect(f.engine.runtime(ROOT_OTHER)!.trackedPath(NOTE_B)).toBe('Note.md');
    const foreign = await openRegistry(f.installId, f.idb, { userId: ROOT_W, serviceUrl: SERVICE_URL });
    await foreign.putRoot({ ...roots[0]!, rootId: ROOT_W, storeName: 'foreign', path: 'Unlocated' });
    foreign.close();
    // The old tracked-only deletion raced a vault rename. Stop must never start it.
    const remove = f.vault.removePermanent.bind(f.vault);
    const removal = vi.spyOn(f.vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe('A/Other/Note.md');
      await f.vault.renameFolderFromVault('A/Other', 'Elsewhere/Other');
      await remove(...args);
    });
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).resolves.toBeUndefined();
    expect(removal).not.toHaveBeenCalled();
    expect(await f.vault.readText('A/Other/Note.md')).toBe('bravo');
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.vault.pathExists('A/Shared/Inside')).toBe(true);
    expect(f.deleted.sort()).toEqual(roots.map((r) => r.storeName).sort());
    await expectHierarchyRetired(f, [ROOT_A, ROOT_B, ROOT_OTHER]);
  });

  it('preserves a file replacing a shared folder during Stop without throwing', async () => {
    const f = await nestedFixture(false);
    f.nested.role = 'editor';
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const child = f.engine.runtime(ROOT_B)!;
    const freeze = child.freezeForCleanup.bind(child);
    vi.spyOn(child, 'freezeForCleanup').mockImplementationOnce(async () => {
      const snapshot = await freeze();
      await f.vault.renameExternally('A/Shared', 'Elsewhere/Shared');
      await f.vault.writeText('A/Shared', 'replacement');
      return snapshot;
    });
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).resolves.toBeUndefined();
    expect(await f.vault.readText('A/Shared')).toBe('replacement');
    expect(await f.vault.pathExists('Elsewhere/Shared/Inside')).toBe(true);
    await expectHierarchyRetired(f, [ROOT_A, ROOT_B]);
  });

  async function expectHierarchyRetired(f: Pick<ReturnType<typeof engineFixture>, 'engine' | 'registry'>, ids: string[]) {
    expect(await f.registry.roots()).toEqual([]);
    expect(await f.registry.pendingStops()).toEqual([]);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    for (const id of ids) {
      expect(f.engine.rootRecord(id)).toBeNull();
      expect(f.engine.runtime(id)).toBeNull();
      expect(await f.registry.stopped(id)).toBe(id === ROOT_A);
    }
  }

  it.each(['decision', 'snapshot'])('resumes a shared Stop before activation after interruption at %s', async (point) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    if (point === 'decision') {
      const stopped = f.registry.setStopped.bind(f.registry);
      vi.spyOn(f.registry, 'setStopped').mockImplementationOnce(async (...args) => {
        await stopped(...args);
        throw new Error('interrupted');
      });
    } else vi.spyOn(f.engine.runtime(ROOT_A)!, 'freezeForCleanup').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    await f.engine.stop();
    await f.vault.writeText('A/After.md', 'after Stop');
    const next = engineFixture(f);
    const started = vi.spyOn(RootRuntime.prototype, 'start');
    await next.engine.startAll();
    expect(started.mock.calls.map(([binding]) => binding.vaultId)).not.toContain(ROOT_A);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.vault.readText('A/After.md')).toBe('after Stop');
    expect(await f.registry.pendingStops()).toEqual([]);
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('does not replay a cleared Stop request from memory after explicit re-add', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    vi.spyOn(f.engine.runtime(ROOT_A)!, 'freezeForCleanup').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    await f.registry.setStopped(ROOT_A, false);
    await f.vault.writeText('A/After.md', 'after re-add');
    await f.engine.resumeCleanups();
    expect(await f.vault.readText('A/After.md')).toBe('after re-add');
    expect(await f.registry.pendingStops()).toEqual([]);
  });

  it('requires the recorded Stop when committing the first cleanup journal', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const put = f.registry.putCleanup.bind(f.registry);
    vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (...args) => {
      await f.registry.setStopped(ROOT_A, false);
      await f.vault.writeText('A/After.md', 'after re-add');
      return put(...args);
    });
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('Stop binding changed');
    await f.engine.resumeCleanups();
    expect(await f.vault.readText('A/After.md')).toBe('after re-add');
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('does not transfer an interrupted Stop to a different binding in the same store', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    vi.spyOn(f.engine.runtime(ROOT_A)!, 'freezeForCleanup').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    await f.engine.stop();
    const store = await openLocalStore('store-a', f.idb);
    const binding = (await store.getBinding())!;
    await store.setBinding({ ...binding, boundAt: binding.boundAt + 1 });
    store.close();
    await f.vault.writeText('A/Private.md', 'other binding');
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(next.engine.runtime(ROOT_A)).toBeNull();
    expect(await f.vault.readText('A/Private.md')).toBe('other binding');
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it.each(['removed', 'stop', 'settled'] as const)('retires a completed placement publication on loss or Stop (%s)', async (mode) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.vault.rename('A', 'Moved');
    const intent = await f.engine.stagePlacement(ROOT_A, 'Moved');
    f.visibleRoots = f.visibleRoots.slice(1);
    if (mode === 'settled') {
      const save = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (...args) => {
        await save(...args);
        await f.engine.completePlacement(ROOT_A, intent.intentId);
      });
    }
    await f.engine.stopRoot(ROOT_A, mode === 'stop' ? 'stop' : 'removed');
    expect(await f.vault.pathExists('Moved')).toBe(mode === 'stop');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
  });

  it.each(['loss', 'binding', 'destination', 'physical move', 'replacement', 'regrant', 'restart'])(
    'retires a publication rotated during loss cleanup only at the same destination (%s)', async (mode) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      await f.engine.startAll(); await f.engine.rootsSettled();
      const { actions, api, coordinator } = actionFixture(f, async () => null);
      api.putPlacement.mockRejectedValueOnce(new Error('offline'));
      api.listPlacements.mockRejectedValueOnce(new Error('offline'));
      await f.vault.rename('A', 'Moved');
      await expect(actions.placementMoved(ROOT_A, 'Moved')).rejects.toThrow('offline');
      const original = f.visibleRoots;
      f.visibleRoots = original.slice(1);
      const account = new AccountSync(f.engine, f.registry, {
        getAccountFeed: async () => ({ cursor: 1, reset: true, events: [] }),
        listRoots: async () => { throw new Error('interrupted reset'); },
        listPlacements: api.listPlacements,
      }, { onAccount: () => () => undefined }, coordinator);
      const runtime = f.engine.runtime(ROOT_A)!;
      const save = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (intent) => {
        // The account snapshot defers the failed publication under a fresh ID before the journal commits.
        await expect(account.catchUp()).rejects.toThrow('interrupted reset');
        const current = f.engine.rootRecord(ROOT_A)!;
        expect(current.pendingPlacement!.intentId).not.toBe(intent.roots[0]!.pendingPlacement!.intentId);
        if (mode === 'destination') await f.registry.putRoot({ ...current,
          pendingPlacement: { ...current.pendingPlacement!, path: 'Other' } });
        if (mode === 'physical move') {
          await f.vault.rename('Moved', 'Other');
          await f.engine['livePlacements'].refresh();
        }
        if (mode === 'binding') {
          const binding = (await runtime.store.getBinding())!;
          await runtime.store.setBinding({ ...binding, boundAt: binding.boundAt + 1 });
        }
        if (mode === 'replacement') {
          await f.vault.trash('Moved');
          await f.vault.writeText('Moved/Private.md', 'private');
        }
        if (mode === 'regrant') f.visibleRoots = original;
        return save(intent);
      });
      if (mode === 'restart') vi.spyOn(f.registry, 'retireCleanupPublication').mockRejectedValueOnce(new Error('interrupted'));
      expect(await runtime.checkAccess('kick')).toBe('lost');
      if (mode === 'restart') {
        await expect(f.engine.accessSettled).rejects.toThrow('interrupted');
        actions.stop();
        await f.engine.stop();
        await f.vault.writeText('Moved/Private.md', 'local');
        const next = engineFixture(f);
        await next.engine.startAll();
        await next.engine.resumeCleanups();
        expect(await f.vault.pathExists('Moved/Note.md')).toBe(false);
        expect(await f.vault.readText('Moved/Private.md')).toBe('local');
        expect(next.engine.status().roots.get(ROOT_A)?.state).toBe('error');
        expect((await f.registry.roots()).find((r) => r.rootId === ROOT_A)?.pendingPlacement).toBeUndefined();
        return;
      }
      if (mode === 'physical move') {
        await expect(f.engine.accessSettled).rejects.toThrow('Cleanup placement changed');
        expect(await f.vault.readText('Other/Note.md')).toBe('alpha');
        expect(await f.registry.pendingCleanups()).toHaveLength(1);
        return;
      }
      if (mode === 'binding' || mode === 'destination') {
        await expect(f.engine.accessSettled).rejects.toThrow(/changed/);
        expect(await f.vault.readText('Moved/Note.md')).toBe('alpha');
        expect(await f.registry.pendingCleanups()).toHaveLength(1);
        return;
      }
      await f.engine.accessSettled;
      if (mode === 'regrant') {
        expect(await f.vault.readText('Moved/Note.md')).toBe('alpha');
        expect(f.engine.rootRecord(ROOT_A)).not.toBeNull();
        return;
      }
      if (mode === 'replacement') {
        expect(await f.vault.readText('Moved/Private.md')).toBe('private');
        return;
      }
      expect(await f.vault.pathExists('Moved')).toBe(false);
      expect(await f.registry.pendingCleanups()).toEqual([]);
      await f.engine.resumeCleanups();
      actions.stop();
      await f.engine.stop();
      const next = engineFixture(f);
      await next.engine.startAll();
      expect(await f.vault.pathExists('Moved/Note.md')).toBe(false);
      expect(next.engine.rootRecord(ROOT_A)).toBeNull();
      expect(await f.registry.pendingCleanups()).toEqual([]);
    });

  it.each(['before', 'after claim but before', 'after'])('distinguishes a top failure %s the verified removal attempt', async (when) => {
    const f = await fileRootFixture('editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.slice(1);
    const remove = f.vault.removePermanent.bind(f.vault);
    vi.spyOn(f.vault, 'removePermanent').mockImplementationOnce(async (...args) => {
      if (when === 'after claim but before') {
        await args[2]!.beforeDelete!();
        expect((await f.registry.pendingCleanups())[0]!.sealed).toContain(ROOT_A);
      }
      if (when === 'after') {
        await remove(...args);
        await f.vault.writeText('Note.md', 'private replacement');
      }
      throw new Error('disk failure');
    });
    await expect(f.engine.stopRoot(ROOT_A, 'removed')).rejects.toThrow('disk failure');
    expect((await f.registry.pendingCleanups())[0]!.sealed ?? []).toEqual(when === 'after' ? [ROOT_A] : []);
    await f.engine.resumeCleanups();
    if (when !== 'after') {
      expect(await f.vault.pathExists('Note.md')).toBe(false);
      expect(await f.registry.pendingCleanups()).toEqual([]);
    } else expect(await f.vault.readText('Note.md')).toBe('private replacement');
  });

  it('a deferred delete cannot remove a recreated mounted note on retry', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const path = 'A/Shared/Note.md';
    const nested = f.engine.runtime(ROOT_B)!;
    const delivered = vi.spyOn(nested, 'handleChange');
    const stat = f.vault.stat.bind(f.vault);
    let unavailable = false, recreateDuringRetry = false;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (target, physical) => {
      if (target === 'A' && unavailable) throw new Error('ancestor unavailable');
      if (target === 'A' && recreateDuringRetry) {
        recreateDuringRetry = false;
        await f.vault.writeText(path, 'recreated');
      }
      return stat(target, physical);
    });
    for (const replacement of ['create', 'disk only', 'during retry', 'rename']) {
      delivered.mockClear();
      unavailable = true;
      await f.vault.trash(path);
      emitDeletes(f.vault, [path]);
      f.clock.advance(250);
      await f.engine['changeTail'];
      expect(f.engine.status().aggregate.lastError).toBe('ancestor unavailable');

      if (replacement === 'rename') {
        const oldPath = 'A/Shared/New.md';
        await f.vault.writeText(oldPath, 'recreated');
        await f.vault.rename(oldPath, path);
        f.vault.emit({ type: 'rename', oldPath, path, kind: 'file' });
      } else if (replacement === 'during retry') {
        recreateDuringRetry = true;
      } else {
        await f.vault.writeText(path, 'recreated');
        if (replacement === 'create') f.vault.emit({ type: 'create', path, kind: 'file' });
      }
      await f.engine['changeTail'];
      await nested['changeTail'];
      // A rename-in supersedes the old delete even when its replacement
      // disappears before retry and the new delete callback comes later.
      if (replacement === 'rename') await f.vault.trash(path);
      unavailable = false;
      f.clock.advance(1_000);
      await f.engine['changeTail'];
      await nested['changeTail'];
      expect(deleteOps(f)).toEqual([]);
      const expected = replacement === 'create' || replacement === 'rename' ? [replacement] : [];
      expect(delivered.mock.calls.map(([event]) => event.type)).toEqual(expected);
      expect(await nested.nodeIdForPath('Note.md')).toBe(NOTE_B);
      if (replacement !== 'rename') expect(await f.vault.readText(path)).toBe('recreated');
      expect(f.engine.status().aggregate.lastError).not.toBe('ancestor unavailable');
    }
    emitDeletes(f.vault, [path]);
    f.clock.advance(250);
    await f.engine['changeTail'];
    await nested['changeTail'];
    expect(deleteOps(f)).toMatchObject([{ rootId: ROOT_B, operation: { node_id: NOTE_B } }]);
  });

  it('Leave waits for captured bytes during the initial upload announcement', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const bytes = new TextEncoder().encode('sent');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    const file = nodeView(FILE_A, 'Sent.bin', 'file');
    f.nodes.get(ROOT_A)!.push(file);
    await f.vault.writeBinary('A/Sent.bin', bytes);
    const store = await openLocalStore('store-a', f.idb);
    await store.mutate({ putNodes: [localNode(FILE_A, 'Sent.bin', 'file', null, bytes.length)] });
    // An intent-less queued transfer needs an initial announcement in the sender itself.
    await store.putTransfer({ nodeId: FILE_A, uploadId: null, queuedAt: 1, sha256: content.sha256,
      size: bytes.length, baseVersionId: null });
    store.close();
    const announce = deferred<void>(), cancel = new AbortController();
    f.api.startUpload = vi.fn(async () => {
      await announce.promise;
      return { status: 'open' as const, upload_id: UPLOAD_A, piece_bytes: 4_194_304, missing: [0], result: null };
    });
    f.api.commitUpload = vi.fn(async () => ({ node: { ...file, content }, version_id: VERSION_A, replaced: null }));
    try {
      await f.engine.startAll();
      await vi.waitFor(() => expect(f.api.startUpload).toHaveBeenCalled());
      const { progress, prepared, settled } = await prepareFromDelete(f, cancel.signal);
      expect(settled).not.toHaveBeenCalled();
      expect(progress).toHaveBeenCalledWith(1);
      announce.resolve();
      await expect(prepared).resolves.toEqual({ state: 'ready', count: 0 });
      expect(f.api.commitUpload).toHaveBeenCalledOnce();
      expect(vi.mocked(f.api.putPiece).mock.calls[0]![2]).toEqual(bytes);
      await f.engine.finishLeave(ROOT_A, false);
    } finally { announce.resolve(); cancel.abort(); }
  });

  it('Leave waits for an acknowledged note, the nested file commit and queued tree operations', async () => {
    await drainDeletedTop('complete');
  });

  it('a user-deleted top does not turn missing upload bytes into a successful upload', async () => {
    await drainDeletedTop('missing');
  });

  it('Leave retains a captured upload refused as too large after deleting the top', async () => {
    await drainDeletedTop('refused');
  });

  async function drainDeletedTop(scenario: 'complete' | 'missing' | 'refused') {
    const missing = scenario === 'missing';
    const f = await nestedFixture(true, 'editor');
    const server = await startTestServer();
    const ack = deferred<void>(), apply = deferred<void>(), piece = deferred<void>(), commit = deferred<void>();
    const cancel = new AbortController();
    try {
      configureRelay(f, server);
      const bytes = new TextEncoder().encode('sent');
      const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
      const file = nodeView(FILE_A, 'Sent.bin', 'file');
      f.nodes.get(ROOT_B)!.push(file);
      if (missing) f.nodes.get(ROOT_B)!.push(nodeView(PLACEHOLDER_A, 'Gone.bin', 'file'));
      f.api.startUpload = vi.fn(async () => ({ status: 'open' as const, upload_id: UPLOAD_A,
        piece_bytes: 4_194_304, missing: [0], result: null }));
      f.api.putPiece = vi.fn(async () => { await piece.promise; return { missing: [] }; });
      f.api.commitUpload = vi.fn(async () => {
        await commit.promise;
        if (scenario === 'refused') throw new SyncApiError('file_too_large', 'limit', { maxFileBytes: 2 });
        return { node: { ...file, content }, version_id: VERSION_A, replaced: null };
      });
      await f.engine.startAll();
      await f.engine.rootsSettled();
      const a = f.engine.runtime(ROOT_A)!, b = f.engine.runtime(ROOT_B)!;
      const doc = await a.attach(NOTE_A, 'live');
      const acknowledge = a.store.acknowledgeNote.bind(a.store);
      const checkpoint = vi.spyOn(a.store, 'acknowledgeNote').mockImplementation(async (...args) => {
        await ack.promise;
        return acknowledge(...args);
      });
      doc.getText('content').insert(5, ' edited');
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalled());
      await f.vault.writeBinary('A/Shared/Sent.bin', bytes);
      if (missing) await f.vault.writeBinary('A/Shared/Gone.bin', new TextEncoder().encode('gone'));
      await vi.waitFor(() => expect(f.api.putPiece).toHaveBeenCalled());
      if (missing) {
        await vi.waitFor(async () => expect(await b.store.transfers()).toHaveLength(2));
      } else {
        piece.resolve();
        await vi.waitFor(() => expect(f.api.commitUpload).toHaveBeenCalled());
      }
      vi.mocked(f.api.applyOps).mockImplementation(async (_root, ops) => {
        await apply.promise;
        return { results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })) };
      });
      await a.store.mutate({ enqueueOps: [{ op_id: OP_A, node_id: NOTE_OWN, type: 'delete', originPath: 'Gone.md' }] });
      const { progress, prepared, settled } = await prepareFromDelete(f, cancel.signal, missing);
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(3));
      expect(settled).not.toHaveBeenCalled();
      if (missing) emitDeletes(f.vault, ['A/Shared/Note.md']);
      ack.resolve();
      await vi.waitFor(() => expect(progress).toHaveBeenLastCalledWith(2));
      apply.resolve();
      await vi.waitFor(() => expect(progress).toHaveBeenLastCalledWith(1));
      expect(settled).not.toHaveBeenCalled();
      piece.resolve();
      await vi.waitFor(() => expect(f.api.commitUpload).toHaveBeenCalled());
      commit.resolve();
      await expect(prepared).resolves.toEqual(scenario === 'complete' ? { state: 'ready', count: 0 } : { state: 'blocked', count: 1 });
      expect(server.liveText(NOTE_A)).toBe('alpha edited');
      if (missing) expect(await b.store.transfers()).toContainEqual(expect.objectContaining({ nodeId: PLACEHOLDER_A }));
      expect(deleteOps(f).map(({ operation }) => operation.node_id)).toEqual([NOTE_OWN]);
      expect(f.vault.calls.some((c) => 'path' in c && c.path.startsWith('.trash'))).toBe(false);
      expect(f.engine.isReadOnly('A/Shared/Note.md')).toBe(true);
      await f.engine.finishLeave(ROOT_A, false);
      expect(f.engine.isReadOnly('A/Shared/Note.md')).toBe(false);
    } finally {
      cancel.abort();
      ack.resolve(); apply.resolve(); piece.resolve(); commit.resolve();
      await f.engine.stop();
      await server.stop();
    }
  }

  async function prepareFromDelete(f: ReturnType<typeof engineFixture>, signal: AbortSignal, childrenOnly = false) {
    const progress = vi.fn(), settled = vi.fn();
    const result = deferred<Awaited<ReturnType<SyncEngine['prepareLeave']>>>();
    f.engine.setRootActions({
      placementMoved: vi.fn(),
      onTopDeleted: async (id) => {
        try {
          const readiness = await f.engine.prepareLeave(id, progress, signal);
          settled(readiness);
          result.resolve(readiness);
        } catch (error) { result.reject(error); }
        return 'kept';
      },
    });
    await f.vault.trash('A');
    emitDeletes(f.vault, childrenOnly ? ['A/Shared/Note.md', 'A/Note.md'] : ['A/Note.md', 'A']);
    f.clock.advance(250);
    const prepared = result.promise;
    await Promise.race([prepared, vi.waitFor(() => expect(progress).toHaveBeenCalled())]);
    return { progress, settled, prepared };
  }

  it('a new local edit while draining is included before Leave', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    const first = deferred<void>(), second = deferred<void>(), cancel = new AbortController();
    try {
      const b = (await f.registry.roots()).find((root) => root.rootId === ROOT_B)!;
      await f.registry.putRoot({ ...b, kind: 'file', path: 'B/Note.md', role: 'editor' });
      f.api.listRoots = async () => [f.visibleRoots[0]!,
        { ...f.visibleRoots[1]!, kind: 'file', role: 'editor', leadRootId: ROOT_A }];
      configureRelay(f, server);
      await f.engine.startAll();
      await f.engine.rootsSettled();
      const lead = f.engine.runtime(ROOT_A)!, companion = f.engine.runtime(ROOT_B)!;
      const doc = await lead.attach(NOTE_A, 'live');
      const ackA = lead.store.acknowledgeNote.bind(lead.store);
      const ackB = companion.store.acknowledgeNote.bind(companion.store);
      const one = vi.spyOn(lead.store, 'acknowledgeNote').mockImplementation(async (...args) => {
        await first.promise;
        return ackA(...args);
      });
      const two = vi.spyOn(companion.store, 'acknowledgeNote').mockImplementation(async (...args) => {
        await second.promise;
        return ackB(...args);
      });
      doc.getText('content').insert(5, '!');
      await vi.waitFor(() => expect(one).toHaveBeenCalled());
      const { prepared, progress, settled } = await prepareFromDelete(f, cancel.signal);
      await f.vault.writeText('B/Note.md', 'bravo!');
      f.vault.emit({ path: 'B/Note.md', type: 'modify', kind: 'file' });
      await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(2));
      first.resolve();
      await vi.waitFor(() => expect(two).toHaveBeenCalled());
      await vi.waitFor(() => expect(progress).toHaveBeenLastCalledWith(1));
      expect(settled).not.toHaveBeenCalled();
      second.resolve();
      await expect(prepared).resolves.toEqual({ state: 'ready', count: 0 });
      expect(f.engine.isReadOnly('B/Note.md')).toBe(true);
      await f.engine.finishLeave(ROOT_A, false);
      expect(f.engine.isReadOnly('B/Note.md')).toBe(false);
    } finally {
      cancel.abort(); first.resolve(); second.resolve();
      await f.engine.stop(); await server.stop();
    }
  });

  it.each(['A/Private', 'AB/Private'])('Leave includes separately held roots by path segment (%s)', async (path) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find((root) => root.rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, path });
    await f.vault.rename('B', path);
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.runtime(ROOT_B)!.store.mutate({ putUnsyncable: [
      { nodeId: FILE_A, kind: 'file', path: 'Large.bin', reason: 'too-large' },
    ] });
    const nested = path === 'A/Private';
    const result = await f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal);
    expect(result).toEqual(nested ? { state: 'blocked', count: 1 } : { state: 'ready', count: 0 });
    expect(f.engine.isReadOnly(path + '/Note.md')).toBe(nested);
    await f.engine.finishLeave(ROOT_A, false);
  });

  it('online Move back recovers an uncached note and binary without resume', async () => {
    const f = await placedNestedFixture('', 'editor');
    const server = await startTestServer();
    const access = deferred<void>();
    try {
      configureRelay(f, server);
      const bytes = new TextEncoder().encode('data');
      const content = { seq: 1, version_id: VERSION_A, size: 4, sha256: await sha256Bytes(bytes) };
      f.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'Data.bin', 'file', null, content));
      f.api.downloadRange = vi.fn(async () => bytes);
      await f.engine.startAll(); await f.engine.rootsSettled();
      expect(await f.engine.runtime(ROOT_A)!.store.updates(NOTE_A)).toHaveLength(0);
      await f.vault.trash('A');
      const list = f.api.listRoots!;
      const listing = vi.spyOn(f.api, 'listRoots').mockImplementation(async () => {
        await access.promise;
        return list();
      });
      vi.mocked(f.api.downloadRange).mockClear();
      await f.engine.restoreRoot(ROOT_A);
      expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
      expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBe(true);
      await vi.waitFor(() => expect(listing).toHaveBeenCalled());
      expect(f.api.downloadRange).not.toHaveBeenCalled();
      access.resolve();
      await vi.waitFor(() => expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBeUndefined());
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      expect(f.vault.binary('A/Data.bin')).toEqual(bytes);

      await f.vault.trash('A');
      vi.mocked(f.api.downloadRange).mockRejectedValueOnce(new SyncApiError('network', 'download interrupted'));
      await f.engine.restoreRoot(ROOT_A);
      await vi.waitFor(() => expect(f.engine.status().aggregate.lastError).toBe('download interrupted'));
      expect((await f.registry.roots()).find((root) => root.rootId === ROOT_A)?.restorePending).toBe(true);
    } finally { access.resolve(); await f.engine.stop(); await server.stop(); }
  });

  it('a newer top deletion invalidates Move back during the recovery listing or download', async () => {
    await deleteDuringMoveBack('listing');
    await deleteDuringMoveBack('download');
  });

  async function startWithMoveBackFile(f: Awaited<ReturnType<typeof twoRootFixture>>, rootId: string) {
    const store = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(store, NOTE_A, 'alpha');
    store.close();
    const bytes = new TextEncoder().encode('data');
    const content = { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) };
    f.nodes.get(rootId)!.push(nodeView(FILE_A, 'Data.bin', 'file', null, content));
    f.api.downloadRange = vi.fn(async () => bytes);
    await f.engine.startAll(); await f.engine.rootsSettled();
    return bytes;
  }

  async function deleteDuringMoveBack(waitFor: 'listing' | 'download') {
    const f = await twoRootFixture({ roleA: 'editor' });
    const bytes = await startWithMoveBackFile(f, ROOT_A);
    const release = deferred<void>(), second = deferred<void>();
    const pending = waitFor === 'listing'
      ? vi.spyOn(f.api, 'listRoots').mockImplementation(async () => {
        await release.promise;
        return f.visibleRoots;
      })
      : vi.mocked(f.api.downloadRange).mockClear().mockImplementation(async () => {
        await release.promise;
        return bytes;
      });
    const recovery = vi.fn(f.engine['recoverMovedBackRoot'].bind(f.engine));
    f.engine['recoverMovedBackRoot'] = recovery;
    const restore = vi.spyOn(f.engine.runtime(ROOT_A)!, 'restoreDeletedRoot');
    const decision = vi.fn(async (id: string) => {
      if (decision.mock.calls.length === 1) await f.engine.restoreRoot(id);
      else await second.promise;
      return 'kept' as const;
    });
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: decision });
    try {
      await f.vault.trash('A');
      emitDeletes(f.vault, ['A']);
      f.clock.advance(250);
      await f.engine['changeTail'];
      await vi.waitFor(() => expect(pending).toHaveBeenCalled());
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBe(true);
      await f.vault.trash('A');
      emitDeletes(f.vault, ['A']);
      f.clock.advance(250);
      await vi.waitFor(() => expect(decision).toHaveBeenCalledTimes(2));
      release.resolve();
      await recovery.mock.results[0]!.value;
      expect(await f.vault.pathExists('A')).toBe(false);
      expect(restore).toHaveBeenCalledTimes(waitFor === 'listing' ? 1 : 2);
      f.clock.advance(60_000);
      await f.engine.runtime(ROOT_A)!['files']!.settled();
      expect(await f.vault.pathExists('A')).toBe(false);
      expect((await f.registry.roots()).find((root) => root.rootId === ROOT_A)?.restorePending).toBe(true);
    } finally { release.resolve(); second.resolve(); }
  }

  it('a sibling callback invalidates nested Move back before the delete quiet window closes', async () => {
    await deleteDuringNestedListing(ROOT_A);
    await deleteDuringNestedListing(ROOT_B);
  });

  async function deleteDuringNestedListing(restored: string) {
    const f = await placedNestedFixture('', 'editor');
    await startWithMoveBackFile(f, ROOT_B);
    const release = deferred<void>();
    const list = f.api.listRoots!;
    const listing = vi.spyOn(f.api, 'listRoots').mockImplementation(async () => {
      await release.promise;
      return list();
    });
    const recovery = vi.fn(f.engine['recoverMovedBackRoot'].bind(f.engine));
    f.engine['recoverMovedBackRoot'] = recovery;
    const decision = vi.fn(async (id: string) => {
      if (decision.mock.calls.length === 1 && restored === ROOT_A) await f.engine.restoreRoot(id);
      return 'kept' as const;
    });
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: decision });
    try {
      if (restored === ROOT_A) {
        await f.vault.trash('A');
        emitDeletes(f.vault, ['A']);
        f.clock.advance(250);
        await f.engine['changeTail'];
      } else {
        await f.vault.trash('A/Shared');
        await f.engine.restoreRoot(ROOT_B);
      }
      await vi.waitFor(() => expect(listing).toHaveBeenCalled());
      expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBeUndefined();
      expect(f.engine.rootRecord(ROOT_B)?.restorePending).toBe(true);
      expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');

      await f.vault.trash('A');
      emitDeletes(f.vault, ['A/Note.md']);
      release.resolve();
      await recovery.mock.results[0]!.value;
      expect(await f.vault.pathExists('A')).toBe(false);
      expect((await f.registry.roots()).find((root) => root.rootId === ROOT_B)?.restorePending).toBe(true);
      f.clock.advance(250);
      await f.engine['changeTail'];
      expect(decision).toHaveBeenNthCalledWith(restored === ROOT_A ? 2 : 1, ROOT_A, false);
      expect(deleteOps(f)).toEqual([]);
    } finally { release.resolve(); }
  }

  it('a second Move back restores the file while the first download is held', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const bytes = await startWithMoveBackFile(f, ROOT_A);
    const release = deferred<void>();
    const download = vi.mocked(f.api.downloadRange).mockClear().mockImplementationOnce(async () => {
      await release.promise;
      return bytes;
    });
    const runtime = f.engine.runtime(ROOT_A)!;
    const restoring = vi.spyOn(runtime['adapter'], 'restoring');
    const recovery = vi.fn(f.engine['recoverMovedBackRoot'].bind(f.engine));
    f.engine['recoverMovedBackRoot'] = recovery;
    f.engine.setRootActions({ placementMoved: vi.fn(), onTopDeleted: async (id) => {
      await f.engine.restoreRoot(id);
      return 'kept';
    } });
    try {
      for (const attempt of [1, 2]) {
        await f.vault.trash('A');
        emitDeletes(f.vault, ['A']);
        f.clock.advance(250);
        await f.engine['changeTail'];
        await vi.waitFor(() => {
          expect(restoring.mock.calls.filter(([path]) => path === 'Data.bin')).toHaveLength(attempt);
          expect(download).toHaveBeenCalledTimes(1);
        });
        expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBe(true);
      }
      release.resolve();
      await Promise.all(recovery.mock.results.map((result) => result.value));
      await runtime['files']!.settled();
      expect(f.vault.binary('A/Data.bin')).toEqual(bytes);
      expect((await f.registry.roots()).find((root) => root.rootId === ROOT_A)?.restorePending).toBeUndefined();
      expect(f.engine.status().aggregate.lastError).toBeUndefined();
    } finally { release.resolve(); }
  });

  it('Move back works from durable state without a listing', async () => {
    const f = await placedNestedFixture('Group', 'editor');
    const cached = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(cached, NOTE_A, 'alpha');
    cached.close();
    const sha256 = await hash('data');
    const content = { seq: 1, version_id: VERSION_A, size: 4, sha256 };
    f.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'Data.bin', 'file', null, content),
      nodeView(PLACEHOLDER_A, 'Cold.bin', 'file', null, content));
    f.nodes.get(ROOT_B)!.push(nodeView(NOTE_KEEP, 'Empty', 'folder'));
    f.api.downloadRange = vi.fn(async () => new TextEncoder().encode('data'));
    await f.engine.startAll(); await f.engine.rootsSettled();
    const a = f.engine.runtime(ROOT_A)!;
    await f.registry.setDownloadMode(ROOT_A, '', 'notes-downloaded');
    await a.downloadModeTarget()!.replaceWithPlaceholder(PLACEHOLDER_A);
    expect(f.engine.isPlaceholder('Group/A/Cold.bin')).toBe(true);
    await f.vault.trash('Group');
    a.pauseNetwork();
    const tree = vi.spyOn(f.api, 'getTree').mockRejectedValue(new SyncApiError('network', 'offline'));
    const roots = vi.spyOn(f.api, 'listRoots').mockRejectedValue(new SyncApiError('network', 'offline'));
    vi.mocked(f.api.downloadRange).mockRejectedValue(new SyncApiError('network', 'offline'));
    await f.engine.restoreRoot(ROOT_A);
    expect(tree).not.toHaveBeenCalled();
    expect(roots).not.toHaveBeenCalled();
    expect(await f.vault.readText('Group/A/Note.md')).toBe('alpha');
    expect(await f.vault.readText('Group/A/Shared/Note.md')).toBe('bravo');
    expect(await f.vault.pathExists('Group/A/Shared/Empty')).toBe(true);
    expect((await f.vault.stat('Group/A/Cold.bin'))?.size).toBe(0);
    expect(await f.vault.pathExists('Group/A/Data.bin')).toBe(false);
    expect((await f.registry.roots()).find((r) => r.rootId === ROOT_A)?.restorePending).toBe(true);
    await f.engine.stop();
    tree.mockRestore(); roots.mockRestore();
    vi.mocked(f.api.downloadRange).mockResolvedValue(new TextEncoder().encode('data'));
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    expect(f.vault.binary('Group/A/Data.bin')).toEqual(new TextEncoder().encode('data'));
    expect(next.engine.rootRecord(ROOT_A)?.restorePending).toBeUndefined();
  });

  it.each(['before relocation', 'during parent creation'])(
    'keeps a survivor in place when another placement is pending under it (%s)', async (when) => {
      const f = await cleanupFixture();
      // Keep must be the first survivor to create the destination parent.
      f.visible.delete(ROOT_B);
      const reserve = () => f.registry.putRoot({ ...f.keep, rootId: ROOT_W, storeName: 'separate', path: 'Elsewhere',
        pendingPlacement: { intentId: OP_A, path: 'A/Keep/Sub' } });
      if (when === 'before relocation') await reserve();
      else {
        const create = f.vault.createFolderExclusive.bind(f.vault);
        vi.spyOn(f.vault, 'createFolderExclusive').mockImplementation(async (path) => {
          const result = await create(path);
          if (path === 'Shared with me') await reserve();
          return result;
        });
      }
      await f.engine.relocateSurvivors(f.intent, f.visible);
      expect((await f.registry.roots()).some((r) => r.rootId === ROOT_W)).toBe(true);
      expect(await f.vault.readText('A/Keep/Sub/Extra')).toBe('private');
      expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe('A/Keep');
    });

  it('a failed separately held survivor move protects its whole path and ancestors', async () => {
    const f = await cleanupFixture();
    const rename = f.vault.rename.bind(f.vault);
    const failure = vi.spyOn(f.vault, 'rename').mockImplementation(async (from, to) => {
      expect((await f.registry.pendingCleanups())[0]!.moves).toContainEqual(expect.objectContaining({ from, to }));
      if (from === 'A/Keep') throw new Error('second rename failed');
      await rename(from, to);
    });
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(failure).toHaveBeenCalledTimes(2);
    expect(paths).toContain('A/Keep');
    expect(f.engine.rootRecord(ROOT_B)?.path).toBe('Shared with me/Owner · Shared');
    expect(await f.sweep(f.lost, paths)).toMatchObject({ gone: false });
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
    expect(await f.vault.readText('A/Keep/Sub/Extra')).toBe('private');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([
      { method: 'removePermanent', path: 'A/Note.md', kind: 'file' },
    ]);
    const [retry] = await f.registry.pendingCleanups();
    expect(retry!.moves).toHaveLength(2);
    failure.mockRestore();
    const remaining = await f.engine.relocateSurvivors(retry!, f.visible);
    expect(await f.engine.sweepLostPlacement(retry!, f.lost, [], remaining)).toMatchObject({ gone: false });
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
    expect(await f.vault.readText('A/Keep/Sub/Extra')).toBe('private');
  });

  it('restart after survivor rename but before placement publication protects both endpoints', async () => {
    const f = await cleanupFixture();
    await f.registry.reserveLocalPath('A/Shared/Private');
    const inner = { ...f.keep, rootId: ROOT_W, path: 'A/Shared/Inner', storeName: 'inner' };
    await f.registry.putRoot(inner);
    await f.vault.writeText('A/Shared/Inner/Own.md', 'inner');
    f.visible.set(ROOT_W, { ...f.visible.get(ROOT_OTHER)!, id: ROOT_W, name: 'Inner' });
    vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('crash before publication'));
    const protectedPaths = await f.engine.relocateSurvivors(f.intent, f.visible);
    const path = 'Shared with me/Owner · Shared';
    expect(protectedPaths).toEqual(expect.arrayContaining(['A/Shared', path]));
    await f.engine.stop();
    const next = engineFixture(f);
    await startForSweep(next.engine);
    const [retry] = await f.registry.pendingCleanups();
    const paths = await next.engine.relocateSurvivors(retry!, f.visible);
    expect(paths).toEqual(expect.arrayContaining(['A/Shared', path]));
    expect(await next.engine.sweepLostPlacement(retry!, f.lost, [], [])).toMatchObject({ gone: false });
    expect(next.engine.rootRecord(ROOT_B)?.path).toBe('A/Shared');
    expect(next.engine.rootRecord(ROOT_W)?.path).toBe('A/Shared/Inner');
    expect(await f.registry.localPaths()).toContain('A/Shared/Private');
    expect(await f.vault.readText(`${path}/Inner/Own.md`)).toBe('inner');
    expect(await f.vault.pathExists(`${path} (2)`)).toBe(false);
    expect(f.vault.calls.filter((c) => c.method === 'rename' && c.from === 'A/Shared')).toHaveLength(1);
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent' && c.path.includes('Shared'))).toEqual([]);
  });

  it('protects both ends of an ambiguous move without traversing the survivor', async () => {
    const f = await cleanupFixture();
    const to = 'Shared with me/Me · Keep';
    await f.vault.writeText(`${to}/Other.md`, 'unrelated');
    f.intent.moves.push({ rootId: ROOT_OTHER, from: 'A/Keep', to });
    await f.registry.putCleanup(f.intent);
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(paths).toEqual(expect.arrayContaining(['A/Keep', to]));
    expect(await f.sweep(f.lost, paths)).toMatchObject({ gone: false });
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
    expect(await f.vault.readText(`${to}/Other.md`)).toBe('unrelated');
    expect(await f.vault.pathExists(`${to} (2)`)).toBe(false);
  });

  it('cannot claim the same reservation twice if another recovery wins during placement selection', async () => {
    const f = await cleanupFixture(true);
    f.visible.delete(ROOT_B);
    const from = f.keep.path, to = 'Shared with me/Me · Keep';
    const available = f.engine.placementAvailable.bind(f.engine);
    vi.spyOn(f.engine, 'placementAvailable').mockImplementation(async (path, id) => {
      const free = await available(path, id);
      if (path === to && free) {
        await f.registry.putCleanup({ ...f.intent, moves: [{ rootId: ROOT_OTHER, from, to }] });
        await f.vault.rename(from, 'Elsewhere');
        await f.vault.writeText(`${from}/Lost/Secret`, 'unrelated');
      }
      return free;
    });
    const { protectedPaths } = await f.sweepChildAndRelocate();
    expect(protectedPaths).toEqual(expect.arrayContaining([from, to]));
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(from);
    expect(await f.vault.readText(`${from}/Lost/Secret`)).toBe('unrelated');
    expect(await f.vault.pathExists(to)).toBe(false);
    expect(f.vault.calls.filter((c) => c.method === 'rename' && c.to === to)).toEqual([]);
  });

  it('another cleanup cannot move a replacement out of an interrupted reservation and sweep it', async () => {
    const f = await cleanupFixture(true);
    f.visible.delete(ROOT_B);
    const from = f.keep.path, to = 'Shared with me/Me · Keep';
    vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('publication failed'));
    await f.sweepChildAndRelocate();
    f.vault.calls.length = 0;
    await f.vault.writeText(`${from}/Lost/Secret`, 'unrelated');
    const next = { ...f.intent, id: UPLOAD_A, moves: [] };
    await f.registry.putCleanup(next);
    const { results } = await f.engine.relocateAndSweep(next, f.visible, new Map([[ROOT_W, []]]));
    expect.soft(results.get(ROOT_W)?.gone).toBe(false);
    expect.soft(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
    expect(await f.vault.readText(`${to}/Own.md`)).toBe('own');
    expect(await f.vault.readText(`${from}/Lost/Secret`)).toBe('unrelated');
  });

  it('sweeps a lost child in place before publishing its survivor', async () => {
    const f = await cleanupFixture(true);
    await f.registry.addLocalItem(ROOT_W, 'Secret');
    await f.registry.reserveLocalPath('A/Keep/Sub/Extra');
    const [child, parent] = await f.relocateAndSweep(f.intent.roots[1]!, f.lost);
    expect(child?.gone).toBe(true);
    expect(parent?.gone).toBe(true);
    expect(f.vault.calls.flatMap((c) => c.method === 'removePermanent' ? [c.path] : []))
      .toEqual(['A/Keep/Lost/Secret', 'A/Keep/Lost', 'A/Note.md', 'A']);
    expect(await f.vault.pathExists('Shared with me/Me · Keep/Lost')).toBe(false);
    expect(await f.vault.readText('Shared with me/Me · Keep/Own.md')).toBe('own');
    expect(await f.registry.localItems(ROOT_W)).toEqual(['Secret']);
    expect(await f.registry.localPaths()).toEqual(expect.arrayContaining([
      'A/Keep/Lost/Secret', 'Shared with me/Me · Keep/Sub/Extra',
    ]));
    expect(await f.registry.localPaths()).not.toContain('Shared with me/Me · Keep/Lost/Secret');
  });

  it.each([false, true])('restart cannot sweep a replacement after publication (crash: %s)', async (crash) => {
    const f = await cleanupFixture(true);
    if (crash) {
      const rebase = f.registry.rebasePaths.bind(f.registry);
      vi.spyOn(f.registry, 'rebasePaths').mockImplementation(async (...args) => {
        await rebase(...args);
        if (args[0] === 'A/Keep') throw new Error('crash after publication');
      });
    }
    await f.sweepChildAndRelocate();
    expect((await f.registry.roots()).find((r) => r.rootId === ROOT_W)).toEqual(f.intent.roots[1]);
    await f.vault.writeText('Shared with me/Me · Keep/Lost/Secret', 'unrelated');
    await f.engine.stop();
    const next = engineFixture(f);
    await startForSweep(next.engine);
    const [retry] = await f.registry.pendingCleanups();
    const paths = await next.engine.relocateSurvivors(retry!, f.visible);
    const to = 'Shared with me/Me · Keep';
    expect(paths).toEqual(expect.arrayContaining([f.keep.path, to]));
    expect(await next.engine.sweepLostPlacement(retry!, retry!.roots[1]!, [], [])).toMatchObject({ gone: false });
    expect(await f.vault.readText(`${to}/Lost/Secret`)).toBe('unrelated');
    expect(await f.vault.readText(`${to}/Own.md`)).toBe('own');
  });

  it('keeps a regranted child and its pending placement through relocation and an immediate sweep', async () => {
    const f = await cleanupFixture(true);
    const child = f.intent.roots[1]!, target = 'Shared with me/Me · Keep/Lost';
    f.visible.set(child.rootId, { ...f.visible.get(ROOT_OTHER)!, id: child.rootId, name: 'Lost' });
    const { protectedPaths, results } = await f.engine.relocateAndSweep(f.intent, f.visible, new Map([[child.rootId, []]]));
    expect(results.get(child.rootId)?.gone).toBe(false);
    expect(protectedPaths).toEqual(expect.arrayContaining([child.path, target]));
    expect(f.engine.rootRecord(child.rootId)?.pendingPlacement?.path).toBe(target);
    expect(await f.vault.readText(`${target}/Secret`)).toBe('lost');
    expect(await f.vault.readText('Shared with me/Me · Keep/Own.md')).toBe('own');
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
  });

  it('checks visibility for a regranted child before sweeping inside a survivor', async () => {
    const f = await cleanupFixture(true);
    f.api.listRoots = async () => {
      expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe('A/Keep');
      return [...f.visible.values(), { ...f.visible.get(ROOT_OTHER)!, id: ROOT_W }];
    };
    expect(await f.relocateAndSweep(f.intent.roots[1]!)).toMatchObject([{ gone: false }]);
    const path = f.engine.rootRecord(ROOT_OTHER)!.path;
    expect(await f.vault.readText(`${path}/Lost/Secret`)).toBe('lost');
    expect(await f.vault.readText(`${path}/Own.md`)).toBe('own');
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
  });

  it('never retires a preexisting pending placement from a different ancestor rebase', async () => {
    const f = await cleanupFixture(true, 'removed', { path: 'A/Previous/Lost' });
    await f.engine.stop();
    const child = f.intent.roots[1]!;
    await f.registry.putRoot({ ...f.keep, path: 'A/Previous' });
    await f.registry.rebasePaths('A/Previous', f.keep.path, f.keep);
    const next = engineFixture(f);
    await startForSweep(next.engine);
    const { results } = await next.engine.relocateAndSweep(f.intent, f.visible, new Map([[child.rootId, []]]));
    expect(results.get(child.rootId)?.gone).toBe(false);
    expect(next.engine.rootRecord(child.rootId)?.pendingPlacement?.path).toBe(child.path);
    expect(await f.vault.readText(`${child.path}/Secret`)).toBe('lost');
  });

  it.each(['pending placement', 'second cleanup journal'])('rechecks a %s added during the raw walk', async (boundary) => {
    const f = await cleanupFixture();
    await f.engine.relocateSurvivors(f.intent, f.visible);
    const list = f.vault.listPath.bind(f.vault);
    let added = false;
    vi.spyOn(f.vault, 'listPath').mockImplementation(async (path) => {
      if (path === 'A' && !added) {
        added = true;
        if (boundary === 'pending placement') {
          await f.registry.putRoot({ ...f.keep, path: 'Elsewhere', rootId: ROOT_W, storeName: 'elsewhere',
            pendingPlacement: { intentId: OP_A, path: 'A/Note.md' } });
        } else {
          await f.registry.putCleanup({ ...f.intent, id: UPLOAD_A, roots: [{ ...f.lost, path: 'Other' }],
            moves: [{ rootId: ROOT_W, from: 'Other/Note.md', to: 'A/Note.md' }] });
        }
      }
      return list(path);
    });
    const { results } = await f.engine.relocateAndSweep(f.intent, f.visible, new Map([[ROOT_A, []]]), true);
    expect(results.get(ROOT_A)).toMatchObject({ gone: false });
    expect(added).toBe(true);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
  });

  it('never adopts an unrelated destination racing a missing source, even on restart and child sweep', async () => {
    const f = await cleanupFixture(true);
    const to = 'Shared with me/Me · Keep', file = `${to}/Lost/Secret`;
    await f.vault.trash('A/Keep');
    const available = f.engine.placementAvailable.bind(f.engine);
    vi.spyOn(f.engine, 'placementAvailable').mockImplementation(async (path, id) => {
      const free = await available(path, id);
      if (path === to && free) await f.vault.writeText(file, 'unrelated');
      return free;
    });
    expect((await f.sweepChildAndRelocate()).protectedPaths).toEqual(expect.arrayContaining(['A/Keep', to]));
    await f.engine.stop();
    const next = engineFixture(f);
    await startForSweep(next.engine);
    const [retry] = await f.registry.pendingCleanups();
    const paths = await next.engine.relocateSurvivors(retry!, f.visible);
    const result = await next.engine.sweepLostPlacement(retry!, retry!.roots[1]!, [], paths);
    expect(result.gone).toBe(false);
    expect(await f.vault.readText(file)).toBe('unrelated');
    expect(paths).toEqual(expect.arrayContaining(['A/Keep', to]));
    expect(next.engine.rootRecord(ROOT_OTHER)?.path).toBe('A/Keep');
    expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.path.startsWith(to))).toBe(false);
  });

  it('protects a replacement when the parent sweep sees a returned source after failed publication', async () => {
    const f = await cleanupFixture(true);
    const from = f.keep.path, to = 'Shared with me/Me · Keep', file = `${to}/Lost/Secret`;
    f.visible.delete(ROOT_B);
    const publish = vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('publication failed'));
    const { protectedPaths: paths } = await f.sweepChildAndRelocate();
    expect(await f.vault.readText(`${to}/Own.md`)).toBe('own');
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(from);
    await f.vault.rename(to, from);
    const list = vi.spyOn(f.vault, 'listPath');
    expect(await f.engine.sweepLostPlacement(f.intent, f.lost, [], paths)).toMatchObject({ gone: false });
    expect(list).not.toHaveBeenCalledWith('A');
    expect(await f.vault.readText(`${from}/Own.md`)).toBe('own');

    await f.vault.rename(from, 'Elsewhere');
    await f.vault.writeText(file, 'unrelated');
    publish.mockClear();
    const retry = await f.engine.relocateSurvivors(f.intent, f.visible);
    const result = await f.engine.sweepLostPlacement(f.intent, f.intent.roots[1]!, [], []);
    expect.soft(await f.relocateAndSweep(f.intent.roots[1]!)).toMatchObject([{ gone: false }]);
    expect.soft(publish).not.toHaveBeenCalled();
    expect.soft(result.gone).toBe(false);
    expect.soft(f.vault.calls.filter((c) => c.method === 'removePermanent' && c.path.startsWith(to))).toEqual([]);
    expect.soft(retry).toEqual(expect.arrayContaining([from, to]));
    expect.soft(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(from);
    expect.soft(f.engine.rootRecord(ROOT_W)?.path).toBe(`${from}/Lost`);
    expect(await f.vault.readText(file)).toBe('unrelated');
  });

  it('never revisits a destination that becomes a file during the parent sweep', async () => {
    const f = await cleanupFixture(true);
    const child = f.intent.roots[1]!, to = 'Shared with me/Me · Keep', file = `${to}/Lost/Secret`;
    const refresh = f.api.listRoots!;
    f.api.listRoots = async () => {
      if (f.engine.rootRecord(ROOT_OTHER)?.path === to) {
        f.api.listRoots = refresh;
        await f.vault.rename(to, 'Elsewhere');
        await f.vault.writeText(to, 'file');
      }
      return refresh();
    };
    await f.relocateAndSweep(child, f.lost);
    expect(await f.vault.readText(to)).toBe('file');
    await f.vault.trash(to);
    await f.vault.writeText(file, 'unrelated');
    const publish = vi.spyOn(f.registry, 'rebasePaths');
    await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(await f.engine.sweepLostPlacement(f.intent, child, [], [])).toMatchObject({ gone: false });
    expect(await f.relocateAndSweep(child)).toMatchObject([{ gone: false }]);
    expect(publish).not.toHaveBeenCalled();
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent' && c.path.startsWith(to))).toEqual([]);
    expect(await f.vault.readText(file)).toBe('unrelated');
  });

  it.each(['both endpoints absent', 'unexpected source', 'wrong destination kind', 'case conflict', 'no contradiction'])(
    'never publishes an earlier attempt or sweeps a replacement after restart (%s)', async (conflict) => {
      const f = await cleanupFixture(true);
      const from = f.keep.path, to = 'Shared with me/Me · Keep', file = `${to}/Lost/Secret`;
      f.visible.delete(ROOT_B);
      vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('crash before publication'));
      await f.sweepChildAndRelocate();
      f.vault.calls.length = 0;
      const [attempt] = await f.registry.pendingCleanups();
      expect(attempt!.moves).toEqual([{ rootId: ROOT_OTHER, from, to }]);
      expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(from);
      expect(await f.vault.readText(`${to}/Own.md`)).toBe('own');

      if (conflict === 'unexpected source') await f.vault.createFolder(from);
      else if (conflict !== 'no contradiction') {
        await f.vault.rename(to, 'Elsewhere');
        if (conflict === 'wrong destination kind') await f.vault.writeText(to, 'file');
        if (conflict === 'case conflict') await f.vault.createFolder(to.replace('Keep', 'keep'));
      }
      expect(await f.engine.relocateSurvivors(attempt!, f.visible)).toEqual(expect.arrayContaining([from, to]));
      await f.engine.stop();
      if (conflict === 'unexpected source') await f.vault.trash(from);
      if (conflict === 'unexpected source' || conflict === 'no contradiction') await f.vault.rename(to, 'Elsewhere');
      if (conflict === 'wrong destination kind') await f.vault.trash(to);
      if (conflict === 'case conflict') await f.vault.trash(to.replace('Keep', 'keep'));
      await f.registry.putCleanup(attempt!);
      await f.vault.writeText(file, 'unrelated');
      const next = engineFixture(f);
      await startForSweep(next.engine);
      const paths = await next.engine.relocateSurvivors(f.intent, f.visible);
      const result = await next.engine.sweepLostPlacement(f.intent, f.intent.roots[1]!, [], []);
      expect(result.gone).toBe(false);
      expect(await f.vault.readText(file)).toBe('unrelated');
      expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
      expect(paths).toEqual(expect.arrayContaining([from, to]));
      expect(next.engine.rootRecord(ROOT_OTHER)?.path).toBe(from);
      expect(next.engine.rootRecord(ROOT_W)?.path).toBe('A/Keep/Lost');
    });

  it('protects both endpoints after a failed listing during rename verification', async () => {
    const f = await cleanupFixture(true);
    f.visible.delete(ROOT_B);
    const to = 'Shared with me/Me · Keep';
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (from, path) => {
      await rename(from, path);
      vi.spyOn(f.vault, 'listPath').mockRejectedValueOnce(new Error('temporary read error'));
    });
    await f.sweepChildAndRelocate();
    expect(await f.engine.relocateSurvivors(f.intent, f.visible)).toEqual(expect.arrayContaining([f.keep.path, to]));
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(f.keep.path);
    expect(await f.vault.readText(`${to}/Own.md`)).toBe('own');
  });

  it('interrupted publication needs no follow-up journal write to keep a replacement protected', async () => {
    const f = await cleanupFixture(true);
    const to = 'Shared with me/Me · Keep';
    f.visible.delete(ROOT_B);
    vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('crash before publication'));
    await f.sweepChildAndRelocate();
    await f.vault.rename(to, 'Elsewhere');
    const save = vi.spyOn(f.registry, 'putCleanup').mockRejectedValue(new Error('storage unavailable'));
    await f.engine.relocateSurvivors(f.intent, f.visible);
    await f.vault.writeText(`${to}/Lost/Secret`, 'unrelated');
    await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(await f.engine.sweepLostPlacement(f.intent, f.intent.roots[1]!, [], [])).toMatchObject({ gone: false });
    expect(save).not.toHaveBeenCalled();
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(f.keep.path);
    expect(await f.vault.readText(`${to}/Lost/Secret`)).toBe('unrelated');
  });

  it.each(['relocation', 'sweep', 'no intervening check'])('protects a replacement after publication (%s)', async (step) => {
    const f = await cleanupFixture(true);
    const to = 'Shared with me/Me · Keep', child = f.intent.roots[1]!;
    await f.sweepChildAndRelocate();
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(to);
    await f.vault.rename(to, 'Elsewhere');
    if (step === 'relocation') await f.engine.relocateSurvivors(f.intent, f.visible);
    if (step === 'sweep') expect(await f.engine.sweepLostPlacement(f.intent, child, [], [])).toMatchObject({ gone: false });
    await f.vault.writeText(`${to}/Lost/Secret`, 'unrelated');
    expect(await f.relocateAndSweep(child)).toMatchObject([{ gone: false }]);
    expect(await f.engine.sweepLostPlacement(f.intent, child, [], [])).toMatchObject({ gone: false });
    expect(await f.vault.readText(`${to}/Lost/Secret`)).toBe('unrelated');
  });

  it('defers deleting the original parent while a missing survivor awaits restore', async () => {
    const f = await cleanupFixture();
    await f.vault.trash(f.keep.path);
    expect(await f.relocateAndSweep(f.lost)).toMatchObject([{ gone: false }]);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
    expect(f.engine.rootRecord(ROOT_OTHER)).toMatchObject({ path: 'Shared with me/Me · Keep', restorePending: true });
    expect(await f.vault.pathExists('Shared with me/Me · Keep')).toBe(false);
  });

  it('keeps an unproven restore destination protected if it appears during the checkpoint', async () => {
    const f = await cleanupFixture(true);
    await f.vault.trash('A/Keep');
    const save = f.registry.putCleanup.bind(f.registry);
    const to = 'Shared with me/Me · Keep';
    vi.spyOn(f.registry, 'putCleanup').mockImplementation(async (...args) => {
      const cancel = await save(...args);
      if (args[0].moves.some((m) => m.to === to)) {
        await f.vault.writeText(`${to}/Lost/Secret`, 'unrelated');
      }
      return cancel;
    });
    const { protectedPaths: paths } = await f.sweepChildAndRelocate();
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe('A/Keep');
    expect(paths).toEqual(expect.arrayContaining(['A/Keep', to]));
    expect(await f.engine.sweepLostPlacement(f.intent, f.intent.roots[1]!, [], paths)).toMatchObject({ gone: false });
    expect(await f.vault.readText(`${to}/Lost/Secret`)).toBe('unrelated');
  });

  it.each(['missing', 'file'])(
    'never sweeps a replacement when the outer survivor disappears before refresh (%s)', async (kind) => {
      const f = await alternatingFixture();
      const to = 'Shared with me/Me · Keep';
      let innerReserved = false, displaced = false, replaced = false;
      const displace = async () => {
        await f.vault.rename(to, 'Elsewhere');
        if (kind === 'file') await f.vault.writeText(to, 'file');
        displaced = true;
      };
      const save = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementation(async (...args) => {
        await save(...args);
        // Round 3 reserved Inner after moving Keep. Leave that intermediate folder absent.
        if (args[1] !== f.inner.rootId) return;
        innerReserved = true;
        if (await f.vault.pathExists(to)) await displace();
      });
      const publish = f.registry.rebasePaths.bind(f.registry);
      vi.spyOn(f.registry, 'rebasePaths').mockImplementation(async (...args) => {
        await publish(...args);
        // With Inner first, inject the same disappearance after Keep is published.
        if (args[0] === f.keep.path && innerReserved) await displace();
      });
      f.api.listRoots = async () => {
        if (displaced && !replaced) {
          if (kind === 'file') await f.vault.trash(to);
          await f.vault.writeText(`${to}/Lost/Secret`, 'unrelated');
          replaced = true;
        }
        return [...f.visible.values()];
      };
      await f.relocateAndSweep(f.intent.roots[1]!, f.lost);
      expect(replaced).toBe(true);
      expect.soft(f.vault.calls.filter((c) => c.method === 'removePermanent' && !/^A(\/|$)/.test(c.path))).toEqual([]);
      expect(await f.vault.readText(`${to}/Lost/Secret`)).toBe('unrelated');
      expect(await f.vault.readText('Elsewhere/Own.md')).toBe('own');
      expect(await f.vault.readText('Shared with me/Me · Inner/Mine')).toBe('private');
    });

  it('protects the original nested placement if Keep disappears during the inner reservation', async () => {
    const f = await alternatingFixture();
    const child = f.intent.roots[1]!;
    const save = f.registry.putCleanup.bind(f.registry);
    vi.spyOn(f.registry, 'putCleanup').mockImplementation(async (...args) => {
      await save(...args);
      if (args[1] === f.inner.rootId) await f.vault.rename(f.keep.path, 'Elsewhere');
    });
    const refresh = f.api.listRoots!;
    f.api.listRoots = async () => {
      f.api.listRoots = refresh;
      await f.vault.writeText(`${child.path}/Secret`, 'unrelated');
      return refresh();
    };
    await f.sweepChildAndRelocate();
    expect(await f.engine.sweepLostPlacement(f.intent, child, [], [])).toMatchObject({ gone: false });
    expect.soft(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
    expect(await f.vault.readText(`${child.path}/Secret`)).toBe('unrelated');
    expect(await f.vault.readText('Elsewhere/Lost/Inner/Mine')).toBe('private');
  });

  it.each(['outer publication', 'inner rename', 'no interruption'])(
    'sweeps alternating lost and surviving roots only without interruption (%s)', async (crash) => {
      const f = await alternatingFixture();
      const { inner } = f;
      const to = 'Shared with me/Me · Inner';
      if (crash === 'no interruption') {
        const [child, parent] = await f.relocateAndSweep(f.lost, f.intent.roots[1]!);
        expect(child?.gone).toBe(true);
        expect(parent?.gone).toBe(true);
        expect(f.vault.calls.flatMap((c) => c.method === 'removePermanent' ? [c.path] :
          c.method === 'rename' && c.from !== 'A/Shared' ? [c.from] : [])).toEqual([
          inner.path, 'A/Keep/Lost/Secret', 'A/Keep/Lost', 'A/Keep', 'A/Note.md', 'A',
        ]);
        expect(f.engine.rootRecord(ROOT_W)).toEqual(f.intent.roots[1]);
        expect(await f.vault.readText('Shared with me/Me · Keep/Own.md')).toBe('own');
        expect(await f.vault.readText(`${to}/Mine`)).toBe('private');
        expect(await f.vault.pathExists('Shared with me/Me · Keep/Lost')).toBe(false);
        return;
      }
      const rebase = f.registry.rebasePaths.bind(f.registry), rename = f.vault.rename.bind(f.vault);
      const failure = crash === 'outer publication'
        ? vi.spyOn(f.registry, 'rebasePaths').mockImplementation(async (...args) => {
          await rebase(...args);
          if (args[0] === f.keep.path) throw new Error('interrupted after outer publication');
        })
        : vi.spyOn(f.vault, 'rename').mockImplementation(async (from, dest) => {
          if (from === inner.path) throw new Error('interrupted inner move');
          await rename(from, dest);
        });
      const { results } = await f.engine.relocateAndSweep(f.intent, f.visible, new Map([[ROOT_A, []], [ROOT_W, []]]), true);
      expect(results.get(ROOT_A)?.gone).toBe(false);
      const published = crash === 'outer publication';
      expect(results.get(ROOT_W)?.gone).toBe(published);
      const journal = (await f.registry.pendingCleanups())[0]!;
      expect(journal.moves.find((m) => m.rootId === inner.rootId)?.from).toBe(inner.path);
      expect(journal.moves.some((m) => m.from === f.keep.path)).toBe(published);
      expect((await f.registry.roots()).find((r) => r.rootId === ROOT_W)).toEqual(f.intent.roots[1]);
      failure.mockRestore();
      await f.engine.stop();
      const next = engineFixture(f);
      await startForSweep(next.engine);
      const [retry] = await f.registry.pendingCleanups();
      const remaining = await next.engine.relocateSurvivors(retry!, f.visible);
      expect(remaining).toEqual(expect.arrayContaining([inner.path, to, f.keep.path]));
      for (const root of [retry!.roots[1]!, f.lost]) {
        expect(await next.engine.sweepLostPlacement(retry!, root, [], [])).toMatchObject({ gone: false });
      }
      expect(await f.vault.readText(`${published ? to : inner.path}/Mine`)).toBe('private');
      const keep = published ? 'Shared with me/Me · Keep' : f.keep.path;
      expect(await f.vault.readText(`${keep}/Own.md`)).toBe('own');
      expect(f.vault.calls.filter((c) => c.method === 'removePermanent' && c.path.startsWith('Shared with me'))).toEqual([]);
    });

  it('revalidates an empty created folder replaced while remote-delete fallback hashing is suspended', async () => {
    const f = await cleanupFixture(false, 'remote-delete');
    await f.registry.deleteRoot(ROOT_A);
    const folder = 'A/Made';
    await f.engine.ensurePlacementParents(folder, true);
    const entered = deferred<void>(), resume = deferred<void>();
    const read = f.vault.readBinary.bind(f.vault);
    vi.spyOn(f.vault, 'readBinary').mockImplementationOnce(async (path) => {
      entered.resolve();
      await resume.promise;
      return read(path);
    });
    const work = f.engine.sweepLostPlacement(f.intent, f.lost,
      [localNode(NOTE_A, 'Note.md', 'note', await hash('alpha'), 5)], []);
    await entered.promise;
    await f.vault.removePermanent(folder, 'folder');
    await f.vault.createFolder(folder);
    resume.resolve();
    expect(await work).toMatchObject({ gone: false });
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.pathExists(folder)).toBe(true);
    expect(await f.registry.createdFolders()).not.toContain(folder);
  });

  it('defers large remote-delete fallback hashing during a transfer and releases the shared lease on failure', async () => {
    const f = await cleanupFixture(false, 'remote-delete');
    await f.registry.deleteRoot(ROOT_A);
    const budget = f.engine['byteBudget'];
    const end = await budget.beginTransfer();
    const tracked = localNode(NOTE_A, 'Note.md', 'note', await hash('alpha'), 5);
    const sweep = (size: number) => f.engine.sweepLostPlacement(f.intent, f.lost, [{ ...tracked, size }], []);
    const stat = vi.spyOn(f.vault, 'stat').mockResolvedValue({ size: COLD_SIZE, mtime: 5 });
    const read = vi.spyOn(f.vault, 'readBinary');
    try {
      await sweep(tracked.size);
      await sweep(COLD_SIZE);
      expect(read).not.toHaveBeenCalled();
      stat.mockRestore();
      read.mockImplementationOnce(async () => {
        expect(budget.canRead(INTERLEAVED_READ_LIMIT)).toBe(false);
        throw new Error('read failed');
      });
      await expect(sweep(tracked.size)).rejects.toThrow('read failed');
      expect(budget.canRead(INTERLEAVED_READ_LIMIT)).toBe(true);
      await sweep(tracked.size);
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      expect(budget.canRead(INTERLEAVED_READ_LIMIT)).toBe(true);
    } finally { end(); }
  });

  it('never re-enters a returned survivor source during the parent sweep', async () => {
    const f = await cleanupFixture(true);
    const child = f.intent.roots[1]!;
    const refresh = f.api.listRoots!;
    f.api.listRoots = async () => {
      if (f.engine.rootRecord(ROOT_OTHER)?.path !== f.keep.path) {
        await f.vault.writeText('A/Keep/Lost/Secret', 'replacement');
      }
      return refresh();
    };
    const { results } = await f.engine.relocateAndSweep(f.intent, f.visible, new Map([[ROOT_A, []], [ROOT_W, []]]), true);
    expect(results.get(ROOT_A)?.gone).toBe(false);
    for (const root of [child, f.lost]) {
      expect(await f.engine.sweepLostPlacement(f.intent, root, [], [])).toMatchObject({ gone: false });
    }
    expect(await f.vault.readText('A/Keep/Lost/Secret')).toBe('replacement');
    expect(await f.vault.readText('Shared with me/Me · Keep/Own.md')).toBe('own');
  });

  it('defers the outer move when the nested loss was omitted from the sweep', async () => {
    const f = await cleanupFixture(true);
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(paths).toContain(f.keep.path);
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
    expect(await f.relocateAndSweep(f.lost)).toMatchObject([{ gone: false }]);
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe(f.keep.path);
    expect(await f.vault.readText('A/Keep/Lost/Secret')).toBe('lost');
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
  });

  it('resumes only tracked parent removals after a nested loss was cleared before restart', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id === ROOT_B);
    const parent: RootRecord = { ...(await f.registry.roots())[0]!, state: 'leaving' };
    const child = { ...parent, rootId: ROOT_W, path: 'A/Lost', storeName: 'lost-child' };
    const intent: CleanupIntent = { id: OP_A, leadRootId: ROOT_A, reason: 'removed', roots: [parent, child],
      count: 0, moves: [], cleared: [], noticeClaimed: false };
    await f.registry.putRoot(parent);
    await f.registry.putRoot(child);
    await f.vault.writeText('A/Lost/Secret', 'lost');
    await observeGrantedTops(f.engine, intent.roots);
    await f.registry.putCleanup(intent);
    await startForSweep(f.engine);
    const first = await f.engine.relocateAndSweep(intent, new Map(), new Map([[ROOT_W, []]]), true);
    expect(first.results.get(ROOT_W)?.gone).toBe(true);
    await f.engine['deleteRootStorage'](child, { placementGone: true });
    await f.registry.putCleanup({ ...intent, cleared: [ROOT_W] });
    await f.engine.stop();

    const next = engineFixture(f);
    await startForSweep(next.engine);
    const [retry] = await f.registry.pendingCleanups();
    const visible = new Map(f.visibleRoots.map((root) => [root.id, root]));
    f.vault.calls.length = 0;
    const tracked = [localNode(NOTE_A, 'Note.md', 'note', await hash('alpha'), 5)];
    const { results } = await next.engine.relocateAndSweep(retry!, visible, new Map([[ROOT_A, tracked]]));
    expect(results.get(ROOT_A)?.gone).toBe(false);
    expect(await f.vault.pathExists('A')).toBe(true);
    expect(await next.engine.sweepLostPlacement(retry!, parent, [], [])).toMatchObject({ gone: false });
    expect(f.vault.calls.flatMap((c) => c.method === 'removePermanent' ? [c.path] : [])).toEqual(['A/Note.md']);
    expect(next.engine.rootRecord(ROOT_B)?.path).toBe('B');
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');

    await f.registry.putRoot({ ...child, state: 'active' });
    expect(await next.engine.sweepLostPlacement(retry!, parent, [], []))
      .toMatchObject({ gone: false, protectedPaths: [child.path] });
  });

  it('protects both locations on retry after the original parent was already cleared', async () => {
    const f = await cleanupFixture(true);
    const { results } = await f.engine.relocateAndSweep(f.intent, f.visible, new Map([[ROOT_A, []], [ROOT_W, []]]), true);
    expect(results.get(ROOT_A)?.gone).toBe(true);
    await f.engine['deleteRootStorage'](f.lost, { placementGone: true });
    await f.registry.putCleanup({ ...f.intent, cleared: [ROOT_A] });
    await f.vault.writeText('Shared with me/Me · Keep/Lost/Secret', 'unrelated');
    const [retry] = await f.registry.pendingCleanups();
    const remaining = await f.engine.relocateSurvivors(retry!, f.visible);
    expect(await f.engine.sweepLostPlacement(retry!, retry!.roots[1]!, [], remaining)).toMatchObject({ gone: false });
    expect(await f.vault.readText('Shared with me/Me · Keep/Lost/Secret')).toBe('unrelated');
    expect(await f.vault.readText('Shared with me/Me · Keep/Own.md')).toBe('own');
  });

  it('protects a mismatched nested loss and leaves the survivor in place', async () => {
    const f = await cleanupFixture(true, 'removed', { storeName: 'a replacement' });
    const child = f.intent.roots[1]!;
    const { protectedPaths, results } = await f.sweepChildAndRelocate();
    expect(protectedPaths).toEqual(expect.arrayContaining([child.path, f.keep.path]));
    expect(results.get(ROOT_W)?.gone).toBe(false);
    expect(await f.engine.sweepLostPlacement(f.intent, child, [], [])).toMatchObject({ gone: false });
    expect(await f.vault.readText(`${child.path}/Secret`)).toBe('lost');
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
  });

  it('protects another registered root now occupying the lost placement', async () => {
    const f = await cleanupFixture();
    await f.registry.putRoot({ ...f.keep, rootId: ROOT_W, path: 'a', storeName: 'new' });
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(await f.sweep(f.lost, paths)).toMatchObject({ gone: false });
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
  });

  it('protects overlapping survivor registrations even when relocation and sweep are separate', async () => {
    const f = await cleanupFixture();
    await f.registry.putRoot({ ...f.keep, rootId: ROOT_W, path: 'a/KEEP', storeName: 'duplicate' });
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    expect(paths).toContain(f.keep.path);
    await f.sweep(f.lost, paths);
    expect(await f.vault.readText('A/Keep/Own.md')).toBe('own');
    expect(f.vault.calls.some((c) => c.method === 'rename' && c.from === f.keep.path)).toBe(false);
  });

  it('rechecks newly registered boundaries inside the placement queue before sweeping', async () => {
    const f = await cleanupFixture();
    const paths = await f.engine.relocateSurvivors(f.intent, f.visible);
    await f.registry.putRoot({ ...f.keep, rootId: ROOT_W, path: 'A/Note.md', kind: 'file', storeName: 'new' });
    expect(await f.engine.sweepLostPlacement(f.intent, f.lost, [], paths)).toMatchObject({ gone: false });
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
  });

  it('a saved Stop never authorizes relocation or sweeping on recovery', async () => {
    const f = await cleanupFixture(false, 'stop');
    const before = await f.vault.list();
    await expect(f.engine.relocateSurvivors(f.intent, new Map())).rejects.toThrow('Cleanup is no longer pending');
    await expect(f.engine.sweepLostPlacement(f.intent, f.lost, [], [])).rejects.toThrow('Cleanup is no longer pending');
    await f.engine.resumeCleanups();
    expect(await f.vault.list()).toEqual(before);
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_B)).toBeNull();
    expect(f.engine.rootRecord(ROOT_OTHER)?.path).toBe('A/Keep');
  });

  it.each([false, true])('only verified removal drops a placement reservation through the host (scoped=%s)', async (scoped) => {
    const idb = new IDBFactory();
    const scope = scoped ? { serviceUrl: SERVICE_URL, userId: USER_ID } : undefined;
    const registry = await openRegistry('cleanup-host', idb, scope);
    registries.push(registry);
    const vault = new MemoryVault();
    const f = engineFixture({ idb, registry, vault, api: apiFixture(new Map()),
      deleteStore: (name) => deleteDatabase(idb, name) });
    const record: RootRecord = { rootId: ROOT_A, path: 'Shared', name: 'Shared', ownerName: 'Owner',
      role: 'viewer', kind: 'folder', state: 'leaving', storeName: 'shared-store' };
    await registry.putRoot(record);
    await registry.putRoot({ ...record, rootId: ROOT_B, role: 'owner', path: 'Retained', storeName: 'retained-store' });
    await f.engine.startAll();
    await vault.createFolder(record.path);
    await vault.removePermanent(record.path, 'folder');
    expect(await vault.pathExists(record.path)).toBe(false);
    // The cleanup executor supplies this proof only after verifying physical absence.
    await f.engine['deleteRootStorage'](record, { placementGone: true });
    await f.engine.stopRoot(ROOT_B, 'stop');
    expect(await registry.roots()).toEqual([]);
    expect(await registry.localPaths()).toEqual(['Retained']);
    const other = await openRegistry('cleanup-host', idb, { serviceUrl: SERVICE_URL, userId: ROOT_OTHER });
    expect(await other.localPaths()).toEqual(['Retained']);
    other.close();
  });

  it('refreshes sharing controls when the covering lead changes without a role change', async () => {
    const f = await fileRootFixture('manager');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const changed = vi.fn(() => f.engine.rootRecord(ROOT_A)?.leadRootId);
    const off = f.engine.subscribe(changed);
    await f.engine.updateRootFromAccount({ ...f.visibleRoots[0]!, name: 'Note.md', kind: 'file', leadRootId: ROOT_B });
    off();
    expect(changed).toHaveReturnedWith(ROOT_B);
  });

  it('two auto-placed files share one durable, exclusively created group folder', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.vault.createFolder('Shared with me');
    const folder = 'Shared with me/Owner · Plan';
    const lead: RootInfo = { id: ROOT_OTHER, name: 'Plan.md', kind: 'file', role: 'editor', ownerName: 'Owner',
      parent: null, leadRootId: null };
    const image = { ...lead, id: ROOT_W, name: 'Map.png', leadRootId: lead.id };
    f.api.listRoots = async () => [...f.visibleRoots, lead, image];
    const account = new AccountSync(f.engine, f.registry, {
      getAccountFeed: async (after) => ({ reset: false, cursor: 2, events: after ? [] : [
        { seq: 1, kind: 'root.added', rootId: lead.id, root: lead, placement: `${folder}/Plan.md` },
        { seq: 2, kind: 'root.added', rootId: image.id, root: image, placement: null },
      ] }),
      listRoots: async () => [], listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), f.clock);
    const create = vi.spyOn(f.vault, 'createFolderExclusive');
    await account.catchUp();
    expect(f.engine.rootRecord(image.id)).toMatchObject({ path: `${folder}/Map.png`, leadRootId: lead.id });
    expect(create).toHaveBeenCalledExactlyOnceWith(folder);
    expect(await f.registry.createdFolders()).toEqual([folder]);
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(next.engine.rootRecord(image.id)?.leadRootId).toBe(lead.id);
    expect(await f.registry.createdFolders()).toEqual([folder]);
    await next.engine.updateRootFromAccount({ ...image, leadRootId: null });
    expect((await f.registry.roots()).find((root) => root.rootId === image.id)?.leadRootId).toBeNull();
  });

  it('never claims a pre-existing Shared with me, group folder or create race winner', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    const group = 'Shared with me/Owner · Plan';
    await f.vault.createFolder(group);
    const track = vi.spyOn(f.registry, 'setCreatedFolder');
    await f.engine.ensurePlacementParents(`${group}/Note.md`, false);
    expect(track).not.toHaveBeenCalled();
    expect(await f.registry.createdFolders()).toEqual([]);
    vi.spyOn(f.vault, 'createFolderExclusive').mockImplementationOnce(async (path) => {
      await f.vault.createFolder(path);
      return false;
    });
    await f.engine.ensurePlacementParents('Shared with me/Raced/Image.png', false);
    expect(await f.registry.createdFolders()).toEqual([]);
    expect(track).not.toHaveBeenCalled();
  });

  it('does not claim a replacement arriving between exclusive creation and the ownership write', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    const create = f.vault.createFolderExclusive.bind(f.vault);
    vi.spyOn(f.vault, 'createFolderExclusive').mockImplementationOnce(async (path) => {
      const created = await create(path);
      await f.vault.trash(path);
      f.vault.emit({ type: 'delete', path, kind: 'folder' });
      await f.vault.createFolder(path);
      f.vault.emit({ type: 'create', path, kind: 'folder' });
      return created;
    });
    await f.engine.ensurePlacementParents('Shared with me/Note.md', false);
    expect(await f.registry.createdFolders()).toEqual([]);
    expect(await f.vault.pathExists('Shared with me')).toBe(true);
  });

  it('plugin-made parents follow moves and disappear on user replacement', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.engine.ensurePlacementParents('A/Group/Note.md', false);
    await f.engine.moveRootLocally(ROOT_A, 'New/Place/A');
    expect((await f.registry.createdFolders()).sort()).toEqual(['New', 'New/Place', 'New/Place/A/Group']);
    await f.vault.trash('New/Place/A/Group');
    f.vault.emit({ type: 'delete', path: 'New/Place/A/Group', kind: 'folder' });
    await f.vault.createFolder('New/Place/A/Group');
    f.vault.emit({ type: 'create', path: 'New/Place/A/Group', kind: 'folder' });
    f.clock.advance(250);
    await vi.waitFor(async () => expect(await f.registry.createdFolders()).toEqual(['New', 'New/Place']));
  });

  it('rejects an offline replacement at the same path while retaining an unchanged parent after restart', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry('replace', idb);
    const f = engineFixture({ idb, registry, vault: new MemoryVault(), api: apiFixture(new Map()) });
    await f.engine.startAll();
    await f.engine.ensurePlacementParents('Shared with me/Group/Note.md', false);
    await f.engine.stop();
    removeCleanupEngine(f.engine);
    registry.close();
    await f.vault.trash('Shared with me/Group');
    await f.vault.createFolder('Shared with me/Group');
    const reopened = await openRegistry('replace', idb);
    registries.push(reopened);
    const next = engineFixture({ ...f, registry: reopened });
    await next.engine.startAll();
    expect(await reopened.createdFolders()).toEqual(['Shared with me']);
    expect(await f.vault.pathExists('Shared with me/Group')).toBe(true);
  });

  it('a same-ctime replacement after restart can be pruned only when physically empty', async () => {
    const idb = new IDBFactory();
    const registry = await openRegistry('same-ctime', idb);
    const f = engineFixture({ idb, registry, vault: new MemoryVault(), api: apiFixture(new Map()) });
    const path = 'Shared with me';
    await f.engine.startAll();
    await f.engine.ensurePlacementParents(path, true);
    await f.engine.stop();
    removeCleanupEngine(f.engine);
    registry.close();

    // A replacement at the same path can have the very same physical creation time (T10-R).
    const vault = new MemoryVault();
    await vault.createFolder(path);
    expect(await vault.folderCreatedAt(path)).toBe(await f.vault.folderCreatedAt(path));
    vault.addHiddenFile(`${path}/.hidden`, 'user bytes');
    const reopened = await openRegistry('same-ctime', idb);
    registries.push(reopened);
    const next = engineFixture({ ...f, registry: reopened, vault });
    await next.engine.startAll();
    expect(await reopened.createdFolders()).toEqual([path]);
    await expect(vault.removePermanent(path, 'folder')).rejects.toThrow('Folder is not empty');
    expect(await vault.readText(`${path}/.hidden`)).toBe('user bytes');
    await vault.removePermanent(`${path}/.hidden`, 'file');
    await vault.removePermanent(path, 'folder');
    expect(await vault.pathExists(path)).toBe(false);
  });

  it('fails closed when a recorded parent no longer has a usable creation time', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.engine.ensurePlacementParents('Shared with me/Note.md', false);
    expect(await f.registry.createdFolders()).toEqual(['Shared with me']);
    await f.engine.stop();
    vi.spyOn(f.vault, 'folderCreatedAt').mockResolvedValue(null);
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(await f.registry.createdFolders()).toEqual([]);
  });

  it('an interrupted move never transfers ownership to an ambiguous source or destination', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.engine.ensurePlacementParents('A/Group', true);
    vi.spyOn(f.registry, 'rebasePaths').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.moveRootLocally(ROOT_A, 'Moved')).rejects.toThrow('interrupted');
    await f.vault.createFolder('A/Group');
    expect(await f.registry.createdFolders()).toEqual([]);
  });

  it('mount discovery and account refresh preserve the current lead through restart', async () => {
    const f = await nestedFixture(true);
    f.nested.leadRootId = ROOT_OTHER;
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)?.leadRootId).toBe(ROOT_OTHER);
    f.nested.leadRootId = ROOT_W;
    await f.engine.updateRootFromAccount(f.nested);
    expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)?.leadRootId).toBe(ROOT_W);
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    expect(next.engine.rootRecord(ROOT_B)?.leadRootId).toBe(ROOT_W);
  });

  it('fresh bind queues the selected folder attachment before the placement becomes active', async () => {
    const f = await twoRootFixture();
    const parent = (await f.registry.roots()).find((r) => r.rootId === ROOT_A)!;
    const record = { ...parent, state: 'setting-up' as const };
    await f.vault.writeText('A/Own.bin', 'chosen');
    const other = await openRegistry(f.installId, f.idb, { userId: ROOT_OTHER, serviceUrl: SERVICE_URL });
    await other.putRoot({ ...parent, rootId: ROOT_W, path: 'A/Private', storeName: 'foreign' });
    other.close();
    await f.vault.writeText('A/Private/Other.bin', 'private');
    const plan = await f.engine.planRootBinding(record);
    expect((await f.engine.bindRoot(record, plan, () => undefined)).committed).toBe(true);
    await f.engine.rootsSettled();
    const files = vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) =>
      ops.filter((op) => op.type === 'create' && op.kind === 'file').map((op) => op.name));
    expect(files).toEqual(['Own.bin']);
  });

  it('fresh bind of a split root places the nested root at its mount', async () => {
    const f = await nestedFixture(false);
    f.nodes.set(ROOT_A, [f.mount]);
    await f.vault.trash('A/Note.md');
    const record = { ...f.parent, state: 'setting-up' as const };
    const plan = await f.engine.planRootBinding(record);
    expect((await f.engine.bindRoot(record, plan, () => undefined)).committed).toBe(true);
    await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'A/Shared',
      mount: { parentRootId: ROOT_A, mountNodeId: REMOTE_FOLDER } });
    expect(f.engine.mountedPath(ROOT_B)).toBe('A/Shared');
    expect(f.engine.runtime(ROOT_B)).not.toBeNull();
    expect(await f.vault.pathExists('A/Shared/Inside')).toBe(true);
    expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('fresh bind treats a file mount as a boundary instead of a parent document', async () => {
    const f = await nestedFixture(false);
    f.mount.kind = 'note'; f.mount.name = 'Shared.md'; f.mount.mount!.kind = 'file'; f.nested.kind = 'file';
    f.nodes.set(ROOT_A, [f.mount]);
    f.nodes.set(ROOT_B, [nodeView(NOTE_B, 'Shared.md', 'note')]);
    await f.vault.trash('A/Note.md');
    const documents: Y.Doc[] = [];
    const attach = vi.spyOn(DocManager.prototype, 'attach').mockImplementation(async () => {
      const doc = new Y.Doc(); documents.push(doc); return doc;
    });
    const changed = vi.spyOn(DocManager.prototype, 'noteChangedRemotely').mockResolvedValue(undefined);
    const record = { ...f.parent, state: 'setting-up' as const };
    const plan = await f.engine.planRootBinding(record);
    await f.engine.bindRoot(record, plan, () => undefined); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ kind: 'file', path: 'A/Shared.md' });
    expect(attach.mock.calls.some(([id]) => id === REMOTE_FOLDER)).toBe(false);
    expect(changed.mock.calls.flatMap(([ids]) => ids)).not.toContain(REMOTE_FOLDER);
    expect(f.api.applyOps).not.toHaveBeenCalled();
    for (const doc of documents) doc.destroy();
  });

  it('binding a parent never imports local notes below a snapshot mount', async () => {
    const f = await nestedFixture(false);
    f.nodes.set(ROOT_A, [f.mount]);
    await f.vault.trash('A/Note.md');
    await f.vault.writeText('A/Shared/Local.md', 'keep locally');
    const plan = await f.engine.planRootBinding({ ...f.parent, state: 'setting-up' });
    expect(plan.localOnly).toEqual([]);
    expect(plan.differ).toEqual([]);
    expect(plan.serverOnly).toEqual([expect.objectContaining({ nodeId: REMOTE_FOLDER })]);
  });

  it('standalone root becomes mounted when its parent is held', async () => {
    const f = await nestedFixture(true);
    await f.engine.startRoot(f.standalone!);
    await f.engine.rootsSettled();
    const records = await f.engine.runtime(ROOT_B)!.store.nodes();
    await f.engine.startRoot(f.parent);
    await f.engine.rootsSettled();
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    expect(await f.vault.pathExists('B')).toBe(false);
    expect(await f.engine.runtime(ROOT_B)!.store.nodes()).toEqual(records);
    expect(f.vault.calls.filter((call) => call.method === 'rename')).toEqual([{ method: 'rename', from: 'B', to: 'A/Shared' }]);
    expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(f.api.startUpload).not.toHaveBeenCalled();
    expect(f.api.downloadRange).not.toHaveBeenCalled();
  });

  it('mounted path follows a remote rename of the mount node', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.vault.calls.length = 0;
    await f.engine.updateRootFromAccount({ ...f.nested, name: 'Taken' });
    expect(f.engine.rootRecord(ROOT_B)!.path).toBe('A/Shared');
    const renamed = { ...f.mount, name: 'Taken (2)', revision: 2 };
    await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.upsert', node_id: REMOTE_FOLDER, node: renamed }]);
    expect(f.engine.mountedPath(ROOT_B)).toBe('A/Taken (2)');
    expect(f.engine.rootRecord(ROOT_B)!.path).toBe('A/Taken (2)');
    expect(await f.vault.readText('A/Taken (2)/Note.md')).toBe('bravo');
    expect(f.vault.calls.filter((call) => call.method === 'rename')).toEqual([
      { method: 'rename', from: 'A/Shared', to: 'A/Taken (2)' },
    ]);
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('a remote move of the folder above a mount refreshes its derived placement', async () => {
    const f = await nestedFixture(true);
    const ancestor = nodeView(FILE_A, 'Above', 'folder');
    f.mount.parent_id = FILE_A;
    f.nodes.get(ROOT_A)!.push(ancestor);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.vault.calls.length = 0;
    await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.upsert', node_id: FILE_A,
      node: { ...ancestor, name: 'Moved', revision: 2 } }]);
    expect(f.engine.rootRecord(ROOT_B)!.path).toBe('A/Moved/Shared');
    expect(f.engine.mountedPath(ROOT_B)).toBe('A/Moved/Shared');
    expect(await f.vault.readText('A/Moved/Shared/Note.md')).toBe('bravo');
    expect(f.vault.calls.filter(({ method }) => method === 'rename')).toEqual([
      { method: 'rename', from: 'A/Above', to: 'A/Moved' },
    ]);
  });

  it('local rename of a mounted top sends only the parent mount operation', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    f.engine.setRootActions(actions);
    await f.vault.rename('A/Shared', 'A/Renamed');
    f.vault.emit({ type: 'rename', oldPath: 'A/Shared', path: 'A/Renamed', kind: 'folder' });
    await vi.waitFor(() => expect(f.api.applyOps).toHaveBeenCalledWith(ROOT_A, [
      expect.objectContaining({ type: 'rename', node_id: REMOTE_FOLDER, name: 'Renamed' }),
    ]));
    expect(f.engine.rootRecord(ROOT_B)!.path).toBe('A/Renamed');
    expect(api.putPlacement).not.toHaveBeenCalled();
    expect(api.renameRoot).not.toHaveBeenCalled();
    expect(f.api.applyOps).toHaveBeenCalledTimes(1);
    actions.stop();
  });

  it('mounted roots restart at their derived path', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    expect(next.engine.runtime(ROOT_B)).not.toBeNull();
    expect(next.engine.mountedPath(ROOT_B)).toBe('A/Shared');
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it.each(['top', 'containing folder'] as const)(
    'local rename of a mounted %s refreshes placement before a pending flush', async (target) => {
      vi.stubGlobal('window', { setTimeout, clearTimeout });
      const f = await nestedFixture(true);
      if (target === 'containing folder') {
        f.mount.parent_id = FILE_A;
        f.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'Above', 'folder'));
      }
      await f.engine.startAll(); await f.engine.rootsSettled();
      const { actions, api } = actionFixture(f, async () => null);
      f.engine.setRootActions(actions);
      const oldPath = target === 'top' ? 'A/Shared' : 'A/Above';
      const newPath = 'A/Renamed';
      const mountedPath = target === 'top' ? newPath : `${newPath}/Shared`;
      const entered = deferred<void>();
      const release = deferred<void>();
      let pathAtFlush: string | undefined;
      f.api.applyOps = vi.fn(async () => {
        pathAtFlush = f.engine.rootRecord(ROOT_B)!.path;
        entered.resolve();
        await release.promise;
        throw new Error('offline');
      });
      await f.vault.rename(oldPath, newPath);
      // Exercise the tree commit without the outer router's opportunistic path rebase.
      const changing = f.engine.runtime(ROOT_A)!.handleChange({
        type: 'rename', oldPath: oldPath.slice(2), path: newPath.slice(2), kind: 'folder',
      });
      try {
        await entered.promise;
        expect(pathAtFlush).toBe(mountedPath);
        expect(f.engine.rootRecord(ROOT_B)!.path).toBe(mountedPath);
        expect(f.engine.rootForPath(`${mountedPath}/Note.md`)).toBe(f.engine.runtime(ROOT_B));
        expect(await f.vault.readText(`${mountedPath}/Note.md`)).toBe('bravo');
        expect(api.putPlacement).not.toHaveBeenCalled();
        expect(api.renameRoot).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await changing;
        actions.stop();
      }
    },
  );

  it('a mounted root never reads its own files as absent while its move publishes', async () => {
    const f = await nestedFixture(true);
    const engine = f.engine as unknown as { buildIndex(records: ReadonlyMap<string, RootRecord>): Promise<unknown> };
    const build = engine.buildIndex.bind(engine);
    const entered = deferred<void>();
    const release = deferred<void>();
    let hold = true;
    // Pause the move's index build after the vault rename and registry commit.
    vi.spyOn(engine, 'buildIndex').mockImplementation(async (records) => {
      if (hold && records.get(ROOT_B)?.path === 'A/Shared') {
        hold = false;
        entered.resolve();
        await release.promise;
      }
      return build(records);
    });
    const starting = f.engine.startAll();
    // B's own placed reads start inside the publication window, then the move finishes.
    const listing = entered.promise.then(() => {
      try {
        return (f.engine.runtime(ROOT_B) as unknown as { adapter: { list(): Promise<{ path: string }[]> } }).adapter.list();
      } finally { release.resolve(); }
    });
    expect((await listing).map(({ path }) => path)).toContain('Note.md');
    await starting;
    await f.engine.rootsSettled();
    expect(f.engine.mountedPath(ROOT_B)).toBe('A/Shared');
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
  });

  it('a hand-over that commits before it publishes never reads as a Stop for the moving root', async () => {
    const f = await nestedFixture(true, 'editor');
    const engine = f.engine as unknown as { buildIndex(records: ReadonlyMap<string, RootRecord>): Promise<unknown> };
    const build = engine.buildIndex.bind(engine);
    const entered = deferred<void>(), release = deferred<void>(), fenced = deferred<void>();
    let hold = true;
    // Pause the hand-over after the registry commits B under A, before B's held record follows.
    vi.spyOn(engine, 'buildIndex').mockImplementation(async (records) => {
      if (hold && records.get(ROOT_B)?.path === 'A/Shared') {
        hold = false;
        entered.resolve();
        await release.promise;
      }
      return build(records);
    });
    const check = f.registry.checkActivation.bind(f.registry);
    let staleRead: unknown;
    vi.spyOn(f.registry, 'checkActivation').mockImplementation(async (record, activation) => {
      const stale = !hold && record.rootId === ROOT_B && record.path === 'B';
      try { return await check(record, activation); }
      catch (error) { if (stale) staleRead = error; throw error; }
      finally { if (stale) fenced.resolve(); }
    });
    const starting = f.engine.startAll();
    try {
      await entered.promise;
      const runtime = f.engine.runtime(ROOT_B)!;
      // B's activation fence reads the committed hand-over with its standalone record.
      const activation = (runtime as unknown as { checkActivation(): Promise<void> }).checkActivation();
      void activation.catch(() => undefined);
      await fenced.promise;
      expect(staleRead).toBeInstanceOf(ActivationBlocked);
      release.resolve();
      await expect(activation).resolves.toBeUndefined();
      await starting;
      await f.engine.rootsSettled();
      expect(runtime.cleanupFrozen).toBe(false);
      expect(f.engine.runtime(ROOT_B)).toBe(runtime);
      expect(runtime.canHandleChanges()).toBe(true);
      expect(f.engine.mountedPath(ROOT_B)).toBe('A/Shared');
    } finally { release.resolve(); await starting.catch(() => undefined); }
  });

  it('a mounted account role downgrade immediately closes the write gate', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const viewer = { ...f.nested, role: 'viewer' as const };
    f.api.listRoots = async () => [f.outer, viewer];
    await f.engine.updateRootFromAccount(viewer);
    expect(f.engine.runtime(ROOT_B)!.roleGate!.role()).toBe('viewer');
    expect(f.engine.isReadOnly('A/Shared/Note.md')).toBe(true);
  });

  it('overlapping tree discovery and account downgrade applies the latest role and checks access', async () => {
    const f = await nestedFixture(true, 'editor');
    // Start with the nested root standalone so the next tree event discovers the mount.
    f.nodes.set(ROOT_A, f.nodes.get(ROOT_A)!.filter(({ id }) => id !== REMOTE_FOLDER));
    f.api.listRoots = async () => [f.outer, { ...f.nested, parent: null }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_B)!;
    const checkAccess = vi.spyOn(runtime, 'checkAccess');
    const entered = deferred<void>();
    const release = deferred<void>();
    const nodes = f.engine.runtime(ROOT_A)!.store.nodes.bind(f.engine.runtime(ROOT_A)!.store);
    vi.spyOn(f.engine.runtime(ROOT_A)!.store, 'nodes').mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return nodes();
    });
    f.api.listRoots = async () => [f.outer, f.nested];
    const discovery = parentTree(f.engine).applyRemote([
      { seq: 1, kind: 'root.mounted', node_id: REMOTE_FOLDER, node: f.mount },
    ]);
    await entered.promise;
    const viewer = { ...f.nested, role: 'viewer' as const, name: 'Latest name' };
    f.api.listRoots = async () => [f.outer, viewer];
    const update = f.engine.updateRootFromAccount(viewer);
    release.resolve();
    await Promise.all([discovery, update]);
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ role: 'viewer', name: 'Latest name' });
    expect(checkAccess).toHaveBeenCalledWith('feed');
    expect(runtime.roleGate!.role()).toBe('viewer');
    expect(f.engine.isReadOnly('A/Shared/Note.md')).toBe(true);
  });

  it('losing inherited write access applies the surviving direct viewer grant', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.api.listRoots = async () => [{ ...f.nested, parent: null, role: 'viewer' }];
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ role: 'viewer', path: 'Shared with me/Owner · Shared' });
    expect(await f.registry.createdFolders()).toEqual(['Shared with me']);
    expect(f.engine.runtime(ROOT_B)!.roleGate!.role()).toBe('viewer');
    expect(f.engine.isReadOnly('Shared with me/Owner · Shared/Note.md')).toBe(true);
  });

  it('a mounted root inherits the parent\'s mode at the mount', async () => {
    const f = await nestedFixture(true);
    await f.registry.setDownloadMode(ROOT_A, REMOTE_FOLDER, 'notes-downloaded');
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(await f.engine.resolvedDownloadMode(ROOT_B, [])).toBe('notes-downloaded');
    await f.registry.setDownloadMode(ROOT_B, '', 'available-offline');
    expect(await f.engine.resolvedDownloadMode(ROOT_B, [])).toBe('available-offline');
  });

  it('changing the parent mode updates mounted files without writing a child override', async () => {
    const f = await nestedFixture(true);
    const bytes = new TextEncoder().encode('binary payload');
    const sha256 = await sha256Bytes(bytes);
    await f.vault.writeBinary('B/asset.bin', bytes);
    const stat = (await f.vault.stat('B/asset.bin'))!;
    const store = await openLocalStore('store-b', f.idb);
    await store.mutate({ putNodes: [{ ...localNode(FILE_A, 'asset.bin', 'file', sha256, bytes.length),
      mtime: stat.mtime, contentVersionId: VERSION_A, contentSize: bytes.length, contentSeq: 1 }] });
    await store.putFileState({ nodeId: FILE_A, sha256, versionId: VERSION_A,
      size: bytes.length, mtime: stat.mtime, status: 'synced', pinned: false });
    store.close();
    f.nodes.get(ROOT_B)!.push(nodeView(FILE_A, 'asset.bin', 'file', null,
      { version_id: VERSION_A, sha256, size: bytes.length, seq: 1 }));
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.applyModeChange(ROOT_A, REMOTE_FOLDER, 'notes-downloaded');
    expect(await f.vault.stat('A/Shared/asset.bin')).toMatchObject({ size: 0 });
    expect(await f.registry.downloadMode(ROOT_B, '')).toBeNull();
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('onMounted leaves local subtree records for adoption without starting the nested runtime', async () => {
    vi.spyOn(adoption, 'adoptSubtree').mockResolvedValue(undefined);
    const f = await nestedFixture(false);
    const store = await openLocalStore('store-a', f.idb);
    const child = { ...localNode(NOTE_B, 'Shared/Note.md', 'note', null, 5), parentId: REMOTE_FOLDER, name: 'Note.md' };
    await store.mutate({ putNodes: [child] }); store.close();
    await f.vault.writeText('A/Shared/Note.md', 'draft');
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'A/Shared', adoptionNeeded: true });
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    // The record stays for adoption with every tree-owned field intact. DocManager's own fields (the disk baseline a
    // revoked-exit ingest persists, Y3) may or may not be written yet: rootsSettled does not wait for its reconcile.
    expect((await f.engine.runtime(ROOT_A)!.store.nodes()).find(({ id }) => id === NOTE_B)).toMatchObject(child);
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('draft');
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it.each(['ancestry', 'source path'] as const)(
    'first discovery of a renamed split preserves unsynced descendants by %s for adoption', async (ownership) => {
      vi.spyOn(adoption, 'adoptSubtree').mockResolvedValue(undefined);
      const f = await nestedFixture(false);
      const store = await openLocalStore('store-a', f.idb);
      const folder = localNode(REMOTE_FOLDER, 'Shared', 'folder', null, 0);
      const child = { ...localNode(NOTE_B, 'Shared/Note.md', 'note', null, 5),
        parentId: ownership === 'ancestry' ? REMOTE_FOLDER : null, name: 'Note.md' };
      await store.mutate({ putNodes: [folder, child] });
      await store.setFilesReconciledAt(1);
      store.close();
      await f.vault.writeText('A/Shared/Note.md', 'saved text');
      await f.engine.startAll(); await f.engine.rootsSettled();
      expect(f.engine.rootRecord(ROOT_B)).toBeNull();
      const parentStore = f.engine.runtime(ROOT_A)!.store;
      await f.vault.writeText('A/Shared/Note.md', 'unsynced draft');
      await f.engine.runtime(ROOT_A)!.handleChange({ type: 'modify', path: 'Shared/Note.md', kind: 'file' });
      const retainedChild = (await parentStore.nodes()).find(({ id }) => id === NOTE_B)!;
      const updates = await parentStore.updates(NOTE_B);
      f.mount.name = 'Renamed'; f.mount.revision = 2;
      await parentTree(f.engine).applyRemote([
        { seq: 1, kind: 'node.upsert', node_id: REMOTE_FOLDER, node: f.mount },
      ]);
      expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'A/Renamed', adoptionNeeded: true });
      expect(f.engine.runtime(ROOT_B)).toBeNull();
      expect((await parentStore.nodes()).find(({ id }) => id === NOTE_B)).toEqual(retainedChild);
      expect(await parentStore.updates(NOTE_B)).toEqual(updates);
      expect(await f.vault.readText('A/Renamed/Note.md')).toBe('unsynced draft');
      expect(f.api.applyOps).not.toHaveBeenCalled();
      expect(f.vault.calls.filter(({ method }) => method === 'trash' || method === 'deleteFile')).toEqual([]);
      await f.engine.stop();
      const next = engineFixture(f);
      await next.engine.startAll(); await next.engine.rootsSettled();
      expect(next.engine.rootRecord(ROOT_B)!.adoptionNeeded).toBe(true);
      expect(next.engine.runtime(ROOT_B)).toBeNull();
      expect((await next.engine.runtime(ROOT_A)!.store.nodes()).find(({ id }) => id === NOTE_B)).toEqual(retainedChild);
      const restored = new Y.Doc();
      for (const update of await next.engine.runtime(ROOT_A)!.store.updates(NOTE_B)) Y.applyUpdate(restored, update);
      expect(restored.getText('content').toString()).toBe('unsynced draft');
      restored.destroy();
    },
  );

  it.each(['empty', 'restart', 'account update'] as const)(
    'mount source ownership exists only while adoption is needed (%s)', async (completion) => {
    vi.spyOn(adoption, 'adoptSubtree').mockResolvedValue(undefined);
    const retained = completion !== 'empty';
    const f = await nestedFixture(false);
    const store = await openLocalStore('store-a', f.idb);
    const folder = localNode(REMOTE_FOLDER, 'Shared', 'folder', null, 0);
    const child = { ...localNode(NOTE_B, 'Shared/Note.md', 'note', null, 5), name: 'Note.md' };
    await store.mutate({ putNodes: [folder, ...(retained ? [child] : [])] });
    await store.setFilesReconciledAt(1);
    store.close();
    await f.vault.createFolder('A/Shared');
    if (retained) await f.vault.writeText('A/Shared/Note.md', 'draft');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.mount.name = 'Renamed'; f.mount.revision = 2;
    await parentTree(f.engine).applyRemote([
      { seq: 1, kind: 'node.upsert', node_id: REMOTE_FOLDER, node: f.mount },
    ]);
    const parentStore = f.engine.runtime(ROOT_A)!.store;
    const mounted = (await parentStore.nodes()).find(({ id }) => id === REMOTE_FOLDER)!;
    expect(mounted.mountSourcePath).toBe(retained ? 'Shared' : undefined);
    expect(mounted.mountRetainedNodeIds).toEqual(retained ? [NOTE_B] : undefined);
    expect(f.engine.rootRecord(ROOT_B)!.adoptionNeeded).toBe(retained ? true : undefined);
    if (!retained) return;
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    // Simulate Task 7 removing the handed-over row, then re-evaluate discovery.
    await parentStore.mutate({ deleteNodeIds: [NOTE_B] });
    let engine = f.engine;
    if (completion === 'restart') {
      await engine.stop();
      engine = engineFixture(f).engine;
      await engine.startAll(); await engine.rootsSettled();
    } else {
      await engine.updateRootFromAccount(f.nested);
    }
    expect(engine.rootRecord(ROOT_B)!.adoptionNeeded).toBeUndefined();
    expect(engine.runtime(ROOT_B)).not.toBeNull();
    const cleared = (await engine.runtime(ROOT_A)!.store.nodes()).find(({ id }) => id === REMOTE_FOLDER)!;
    expect(cleared.mountSourcePath).toBeUndefined();
    expect(cleared.mountRetainedNodeIds).toBeUndefined();
    expect(await f.vault.readText('A/Renamed/Note.md')).toBe('draft');
  });

  it('restart never ingests a handed-over file mount as a parent document', async () => {
    vi.spyOn(adoption, 'adoptSubtree').mockResolvedValue(undefined);
    const f = await nestedFixture(false);
    f.mount.kind = 'note'; f.mount.name = 'Shared.md'; f.mount.mount!.kind = 'file'; f.nested.kind = 'file';
    const store = await openLocalStore('store-a', f.idb);
    const original = localNode(NOTE_B, 'Shared.md', 'note', null, 1);
    await store.mutate({ putNodes: [original, { ...localNode(REMOTE_FOLDER, 'Shared.md', 'note', null, 1), mount: f.mount.mount }] });
    store.close();
    await f.vault.writeText('A/Shared.md', 'unsynced file-root edit');
    const ingest = vi.spyOn(DocManager.prototype as unknown as {
      ingestDiskAfterStartup(id: string, text: string): Promise<void>;
    }, 'ingestDiskAfterStartup').mockResolvedValue(undefined);
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.stop();
    expect(ingest.mock.calls.map(([id]) => id)).not.toContain(NOTE_B);
    expect(ingest.mock.calls.map(([id]) => id)).not.toContain(REMOTE_FOLDER);
    const saved = await openLocalStore('store-a', f.idb);
    expect((await saved.nodes()).find(({ id }) => id === NOTE_B)).toEqual(original);
    saved.close();
    expect(await f.vault.readText('A/Shared.md')).toBe('unsynced file-root edit');
  });

  it.each(['accept', 'reload'] as const)('starts a shared folder before its placement exists on %s', async (step) => {
    const idb = new IDBFactory();
    const registry = await openRegistry('shared-folder', idb);
    registries.push(registry);
    const vault = new MemoryVault();
    const list = vault.listPath.bind(vault);
    vi.spyOn(vault, 'listPath').mockImplementation(async (path) => {
      if (path !== '' && !await vault.pathExists(path)) throw new Error(`Missing directory: ${path}`);
      return list(path);
    });
    const root: RootInfo = { id: ROOT_B, name: 'templates', kind: 'folder', role: 'editor',
      ownerName: 'Owner', parent: null, leadRootId: null };
    const path = 'Shared with me/Owner · templates';
    const api = apiFixture(new Map([[ROOT_B, [nodeView(NOTE_B, 'Daily.md', 'note')]]]));
    api.listRoots = async () => [root];
    const getTree = vi.spyOn(api, 'getTree');
    vi.spyOn(DocManager.prototype, 'noteChangedRemotely').mockResolvedValue(undefined);
    const f = engineFixture({ idb, registry, vault, api, isMobile: true });

    if (step === 'accept') {
      const { actions, api: invites } = actionFixture(f, async () => null);
      invites.myInvitations.mockResolvedValue({ invitations: [{ id: OP_A, vaultId: ROOT_B, vaultName: root.name,
        fromName: root.ownerName, role: root.role, createdAt: '', companions: [] }] } as never);
      invites.acceptInvitation.mockResolvedValue({ vault: root });
      try {
        await actions.acceptInvitation(OP_A);
        expect(invites.putPlacement).toHaveBeenCalledWith(ROOT_B, path);
      } finally { actions.stop(); }
    } else {
      // A previous accept persisted the active record before the first binding could be saved.
      await registry.putRoot(f.engine.createRootRecord(root, path));
      await f.engine.startAll();
    }
    await f.engine.rootsSettled();
    expect(api.getFeed).toHaveBeenCalledWith(ROOT_B, 0);
    expect(getTree).toHaveBeenCalledWith(ROOT_B);
    expect(await vault.pathExists(`${path}/Daily.md`)).toBe(true);
    expect(await f.engine.nodeIdForPath(`${path}/Daily.md`)).toBe(NOTE_B);
  });

  it.each(['first', 'every'])('restores a viewer note changed during hashing (%s attempt)', async (when) => {
    const f = await twoRootFixture({ roleA: 'viewer' });
    const store = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(store, NOTE_A, 'alpha');
    store.close();
    const read = f.vault.readBinary.bind(f.vault);
    let attempts = 0;
    let verifying = false;
    const hash = RoleGate.prototype.admissionHash;
    vi.spyOn(RoleGate.prototype, 'admissionHash').mockImplementation(async function (this: RoleGate, ...args) {
      verifying = true;
      try { return await hash.apply(this, args); } finally { verifying = false; }
    });
    vi.spyOn(f.vault, 'readBinary').mockImplementation(async (path) => {
      const bytes = await read(path);
      if (verifying && path === 'A/Note.md') {
        attempts++;
        // Change revision and mtime after the bytes are read, before the second stability check.
        if (attempts === 1 || when === 'every') await f.vault.writeText(path, 'edit' + attempts);
      }
      return bytes;
    });
    const restore = vi.spyOn(DocManager.prototype, 'restoreSynced');
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.status().roots.get(ROOT_A)?.state).toBe('live');
    expect(attempts).toBe(when === 'first' ? 2 : 3);
    expect(restore).toHaveBeenCalledWith(NOTE_A);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.engine.runtime(ROOT_A)!.store.noteUploads()).toEqual([]);
  });

  it('accepting an invitation to a mounted nested root keeps it at its mount', async () => {
    const f = await nestedFixture(true, 'viewer');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    const raised: RootInfo = { ...f.nested, role: 'editor' };
    f.api.listRoots = async () => [f.outer, raised];
    api.myInvitations.mockResolvedValue({ invitations: [{ id: OP_A, vaultId: ROOT_B, vaultName: 'Shared',
      fromName: 'Owner', role: 'editor', createdAt: '', companions: [] }] } as never);
    api.acceptInvitation.mockResolvedValue({ vault: { id: ROOT_B, name: 'Shared', role: 'editor', ownerName: 'Owner' } });
    f.vault.calls.length = 0;

    // This placement fixture has no document server. Keep the mount read-only until its fresh restore completes.
    const release = deferred<void>();
    const restore = vi.spyOn(DocManager.prototype, 'restoreSynced').mockImplementationOnce(() => release.promise);
    const accepted = await actions.acceptInvitation(OP_A);
    const readOnly = f.engine.isReadOnly('A/Shared/Note.md');
    release.resolve();
    await f.engine.runtime(ROOT_B)!.accessSettled;

    expect(accepted).toMatchObject({ rootId: ROOT_B, path: 'A/Shared' });
    expect(readOnly).toBe(true);
    expect(restore).toHaveBeenCalledWith(NOTE_B);
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'A/Shared', role: 'editor',
      mount: { parentRootId: ROOT_A, mountNodeId: REMOTE_FOLDER } });
    expect(f.engine.runtime(ROOT_B)!.roleGate!.role()).toBe('editor');
    expect(api.putPlacement).not.toHaveBeenCalled();
    expect(f.vault.calls.filter(({ method }) => method === 'rename')).toEqual([]);
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    actions.stop();
  });

  it.each(['companion-first', 'child-first', 'simultaneous'])('%s kick/feed loss announces the lead once', async (order) => {
    const f = await nestedFixture(true, 'editor');
    const [parent] = await f.registry.roots();
    const image = { ...parent!, rootId: ROOT_OTHER, path: 'photo.png', name: 'photo.png', kind: 'file' as const,
      storeName: 'image', leadRootId: ROOT_A };
    const other = { ...parent!, rootId: ROOT_W, path: 'Other', name: 'Other', storeName: 'other', role: 'owner' as const };
    await f.registry.putRoot(other);
    await f.engine.startAll();
    await f.engine.rootsSettled();
    await f.registry.putRoot(image);
    const imageStore = await openLocalStore(image.storeName, f.idb);
    await imageStore.setBinding(rootBinding(image.rootId, image.name, image.role, image.ownerName));
    imageStore.close();
    await f.vault.writeText('photo.png', 'unsent');
    await f.vault.writeText('A/Note.md', 'unsent');
    await f.vault.writeText('A/Shared/Note.md', 'unsent');
    await f.vault.writeText('Other/Keep.md', 'unsent');
    const start = Notice.messages.length;
    const listing = deferred<RootInfo[]>();
    const visible: RootInfo[] = [{ ...f.outer, id: ROOT_W, role: 'owner' }];
    const read = vi.fn(async () => visible).mockReturnValueOnce(listing.promise);
    f.api.listRoots = read;
    const first = order === 'companion-first' ? f.engine.stopRoot(ROOT_OTHER, 'removed')
      : f.engine.runtime(order === 'child-first' ? ROOT_B : ROOT_A)!.checkAccess('kick');
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    const second = f.engine.stopRoot(order === 'companion-first' ? ROOT_A : ROOT_OTHER, 'removed');
    expect(Notice.messages.slice(start)).toEqual([]);
    listing.resolve(visible);
    await Promise.all([first, second]);
    await f.engine.accessSettled;
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 3 unsent changes discarded']);
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.vault.pathExists('photo.png')).toBe(false);
    expect(await f.vault.readText('Other/Keep.md')).toBe('unsent');
    expect(f.engine.runtime(ROOT_W)?.canHandleChanges()).toBe(true);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it.each(['vault', 'disk only', 'cached metadata', 'editor', 'during marker'])(
    'Leave uploads a tracked edit after readiness while another cleanup holds the queue (%s)', async (source) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      const server = await startTestServer();
      const release = deferred<void>();
      try {
        configureRelay(f, server);
        await f.engine.startAll(); await f.engine.rootsSettled();
        const listing = vi.spyOn(f.api, 'listRoots').mockImplementationOnce(async () => {
          await release.promise;
          return f.visibleRoots;
        });
        const cleanup = f.engine.cleanupRoot(ROOT_B, 'removed');
        await vi.waitFor(() => expect(listing).toHaveBeenCalled());
        const action = actionFixture(f, async (request) => request.actions[0]!.id);
        const queued = vi.spyOn(f.engine, 'postLeave');
        const text = () => server.liveText(NOTE_A) ?? server.kapi.text(NOTE_A);
        const atMarker: string[] = [], atPost: string[] = [];
        const edited = source === 'cached metadata' ? 'ALPHA' : 'alpha edited';
        let ingest: Promise<void> | undefined;
        const edit = async () => {
          if (source === 'editor') {
            ingest = f.engine.runtime(ROOT_A)!.ingestDisk(NOTE_A, edited);
            return;
          }
          if (source === 'cached metadata') {
            // The loaded-file index and revision still describe the previous
            // version. The same-length external write sent no callback.
            const before = await f.vault.list();
            const revision = f.vault.fileRevision('A/Note.md');
            const read = f.vault.fileRevision.bind(f.vault);
            vi.spyOn(f.vault, 'list').mockResolvedValue(before);
            vi.spyOn(f.vault, 'fileRevision').mockImplementation((path) => path === 'A/Note.md' ? revision : read(path));
          }
          await f.vault.writeText('A/Note.md', edited);
          if (source === 'vault' || source === 'during marker') {
            f.vault.emit({ type: 'modify', kind: 'file', path: 'A/Note.md' });
          }
        };
        const mark = f.registry.setLeavePending.bind(f.registry);
        vi.spyOn(f.registry, 'setLeavePending').mockImplementation(async (id, pending) => {
          if (pending) {
            atMarker.push(text()!);
            if (source === 'during marker' && atMarker.length === 1) await edit();
          }
          await mark(id, pending);
        });
        action.api.leave.mockImplementationOnce(async () => {
          atPost.push(text()!);
          f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
        });
        const start = Notice.messages.length;
        const leaving = action.actions.leave(ROOT_A);
        await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
        expect(f.engine.isReadOnly('A/Note.md')).toBe(true);
        expect(await f.registry.leavePending(ROOT_A)).toBe(false);
        if (source !== 'during marker') await edit();
        release.resolve();
        await cleanup;
        await expect(leaving).resolves.toBe('left');
        expect(atPost).toEqual([edited]);
        await ingest;
        expect(atMarker).toEqual(source === 'during marker' ? ['alpha', edited] : [edited]);
        expect(Notice.messages.slice(start)).toEqual(['You left A']);
        expect(await f.registry.leavePending(ROOT_A)).toBe(false);
      } finally {
        release.resolve();
        await f.engine.stop(); await server.stop();
      }
    },
  );

  it('Leave surfaces unreadable physical bytes during preparation even with a clean cached hash', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_A)!;
    expect((await runtime.uploadSnapshot()).entries).toEqual([]);
    const stat = f.vault.stat.bind(f.vault);
    vi.spyOn(f.vault, 'stat').mockImplementation(async (path, physical) => {
      if (path === 'A/Note.md' && physical) throw new Error('Cannot inspect physical file');
      return stat(path, physical);
    });
    try {
      await expect(f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal))
        .resolves.toEqual({ state: 'blocked', count: 1 });
    } finally { await f.engine.finishLeave(ROOT_A, false); }
  });

  it('clears the unsent Leave marker when the final grant listing fails', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const persist = f.registry.setLeavePending.bind(f.registry);
    vi.spyOn(f.registry, 'setLeavePending').mockImplementation(async (id, pending) => {
      await persist(id, pending);
      if (pending) vi.spyOn(f.api, 'listRoots').mockRejectedValueOnce(new SyncApiError('network', 'offline'));
    });
    const action = actionFixture(f, async (request) => request.actions[0]!.id);
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('kept');
    expect(action.api.leave).not.toHaveBeenCalled();
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    expect(f.engine.rootRecord(ROOT_A)?.state).toBe('active');
    expect(f.engine.isReadOnly('A/Note.md')).toBe(false);
  });

  it.each(['companion', 'companion during marker', 'same file'])('Leave renews discard consent when blocked work changes (%s)', async (change) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const b = (await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)!;
    await f.registry.putRoot({ ...b, kind: 'file', path: 'B/Note.md', role: 'editor', ownerName: 'Owner' });
    let lead = ROOT_W;
    f.api.listRoots = async () => [f.visibleRoots[0]!, { ...f.visibleRoots[0]!, id: ROOT_W, name: 'Independent' },
      { ...f.visibleRoots[1]!, kind: 'file', role: 'editor', ownerName: 'Owner', leadRootId: lead }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    for (const [id, note] of [[ROOT_A, NOTE_A], [ROOT_B, NOTE_B]] as const) {
      await f.engine.runtime(id)!.store.mutate({ putUnsyncable: [
        { nodeId: note, kind: 'note', path: 'Note.md', reason: 'too-large' },
      ] });
    }
    let warnings = 0;
    const action = actionFixture(f, async (request) => {
      if (request.actions[0]!.id !== 'leave-anyway') return request.actions[0]!.id;
      if (++warnings === 2) return 'move-back';
      if (change === 'companion') lead = ROOT_A;
      if (change === 'same file') await f.vault.writeText('A/Note.md', 'changed while consenting');
      return 'leave-anyway';
    });
    const persist = f.registry.setLeavePending.bind(f.registry);
    const mark = vi.spyOn(f.registry, 'setLeavePending').mockImplementation(async (id, pending) => {
      await persist(id, pending);
      if (pending && change === 'companion during marker') lead = ROOT_A;
    });
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('kept');
    expect(warnings).toBe(2);
    expect(mark.mock.calls).toEqual(change === 'companion during marker'
      ? [[ROOT_A, true], [ROOT_A, false]] : []);
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    expect(action.api.leave).not.toHaveBeenCalled();
    expect(f.engine.isReadOnly('A/Note.md')).toBe(false);
    expect(f.engine.isReadOnly('B/Note.md')).toBe(false);
  });

  it('Leave renews discard consent for a second edit to a disk-only quota blocker', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_A)!;
    await runtime.store.mutate({ putNodes: [localNode(FILE_A, 'Parked.bin', 'file', null, 4)] });
    await runtime.store.putTransfer({ nodeId: FILE_A, uploadId: null, queuedAt: 1, sha256: await hash('full'),
      size: 4, baseVersionId: null, quotaBlocked: true });
    await f.vault.writeText('A/New.bin', 'one');
    expect((await runtime.uploadSnapshot()).entries).toContainEqual(expect.objectContaining({
      path: 'New.bin', nodeId: null, state: 'quota',
    }));
    let warnings = 0;
    const action = actionFixture(f, async (request) => {
      if (request.actions[0]!.id !== 'leave-anyway') return request.actions[0]!.id;
      if (++warnings === 2) return 'move-back';
      await f.vault.writeText('A/New.bin', 'two');
      return 'leave-anyway';
    });
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('kept');
    expect(warnings).toBe(2);
    expect(action.api.leave).not.toHaveBeenCalled();
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    expect(await f.vault.readText('A/New.bin')).toBe('two');
  });

  it('routes an unrelated vault rename while the Leave HTTP response is outstanding', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'leave');
    const reply = deferred<void>();
    action.api.leave.mockImplementationOnce(async () => {
      await reply.promise;
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    });
    const leaving = action.actions.leave(ROOT_A);
    try {
      await vi.waitFor(() => expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A));
      await f.vault.rename('B/Note.md', 'B/Renamed.md');
      f.vault.emit({ type: 'rename', kind: 'file', oldPath: 'B/Note.md', path: 'B/Renamed.md' });
      await vi.waitFor(() => expect(f.api.applyOps).toHaveBeenCalledWith(ROOT_B, [
        expect.objectContaining({ type: 'rename', node_id: NOTE_B, name: 'Renamed.md' }),
      ]));
      expect(await f.registry.leavePending(ROOT_A)).toBe(true);
      expect(f.deleted).toEqual([]);
    } finally {
      reply.resolve();
      await expect(leaving).resolves.toBe('left');
    }
    expect(f.deleted).toEqual(['store-a']);
  });

  it.each(['top', 'panel'])('a membership kick before the HTTP reply still announces You left once (%s)', async (entry) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'leave');
    f.engine.setRootActions(action.actions);
    const reply = deferred<undefined>();
    action.api.leave.mockReturnValueOnce(reply.promise);
    const start = Notice.messages.length;
    const leaving = entry === 'panel' ? action.actions.leave(ROOT_A) : null;
    if (entry === 'top') {
      await f.vault.trash('A');
      emitDeletes(f.vault, ['A/Note.md', 'A']);
      f.clock.advance(250);
    }
    try {
      await vi.waitFor(() => expect(action.api.leave).toHaveBeenCalled());
      expect(f.engine.isReadOnly('A/Note.md')).toBe(true);
      expect(await f.registry.leavePending(ROOT_A)).toBe(true);
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      await f.engine.runtime(ROOT_A)!.checkAccess('kick');
      await delay(40);
      expect(Notice.messages.slice(start)).toEqual([]);
      expect(f.deleted).toEqual([]);
    } finally { reply.resolve(undefined); }
    if (leaving) await expect(leaving).resolves.toBe('left');
    await f.engine.accessSettled;
    await vi.waitFor(() => expect(Notice.messages.slice(start)).toEqual(['You left A']));
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(f.deleted).toEqual(['store-a']);
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    expect(Notice.messages.slice(start)).toEqual(['You left A']);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it.each(['clean', 'discard', 'lost response'])('Leave resolves by listing and counts discarded files once (%s)', async (kind) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.registry.putRoot({ ...(await f.registry.roots())[0]!, name: 'Projects' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    if (kind !== 'clean') await f.engine.runtime(ROOT_A)!.store.mutate({ putUnsyncable: [
      { nodeId: FILE_A, kind: 'file', path: 'Large.bin', reason: 'too-large' },
      { nodeId: PLACEHOLDER_A, kind: 'file', path: 'Second.bin', reason: 'too-large' },
    ] });
    const action = actionFixture(f, async (request) => request.actions[0]!.id);
    const start = Notice.messages.length;
    action.api.leave.mockImplementationOnce(async () => {
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      if (kind === 'lost response') throw new SyncApiError('network', 'reply lost');
      return undefined;
    });
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('left');
    expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    expect(f.deleted).toEqual(['store-a']);
    expect(Notice.messages.slice(start)).toEqual(kind === 'clean' ? ['You left Projects']
      : ['You left Projects · 2 unsent changes discarded']);
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
  });

  it('a failed Leave with membership still visible clears the pending marker without cleanup', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const start = Notice.messages.length;
    const action = actionFixture(f, async (request) => request.actions[0]!.id);
    action.api.leave.mockRejectedValueOnce(new SyncApiError('unavailable', '503'));
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('kept');
    expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    expect(await f.registry.leavePending(ROOT_A)).toBe(false);
    expect(f.engine.isReadOnly('A/Note.md')).toBe(false);
    expect(f.deleted).toEqual([]);
    expect(Notice.messages.slice(start)).toEqual([]);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.runtime(ROOT_A)!.checkAccess('kick');
    await f.engine.accessSettled;
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you']);
  });

  it.each([true, false])('a timeout with no listing keeps the Leave durable until retry (applied=%s)', async (applied) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const start = Notice.messages.length;
    const retry = vi.fn();
    const action = actionFixture(f, async (request) => {
      if (request.actions[0]?.id === 'leave') return 'leave';
      retry(request.actions.map((a) => a.label));
      expect(await f.registry.leavePending(ROOT_A)).toBe(true);
      expect(f.deleted).toEqual([]);
      return retry.mock.calls.length === 1 ? 'retry' : 'move-back';
    });
    action.api.leave.mockImplementationOnce(async () => {
      if (applied) f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      vi.spyOn(f.api, 'listRoots').mockRejectedValueOnce(new SyncApiError('network', 'no listing'));
      throw new SyncApiError('network', 'timeout');
    }).mockImplementationOnce(async () => {
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      return undefined;
    });
    await expect(action.actions.leave(ROOT_A)).resolves.toBe('left');
    expect(retry).toHaveBeenCalledExactlyOnceWith(['Move back', 'Retry']);
    expect(action.api.leave).toHaveBeenCalledTimes(applied ? 1 : 2);
    expect(Notice.messages.slice(start)).toEqual(['You left A']);
  });

  it('a visible grant after a Leave check never labels a later independent removal as Leave', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const start = Notice.messages.length;
    const runtime = f.engine.runtime(ROOT_A)!;
    await runtime.checkAccess('left');
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await runtime.checkAccess('kick');
    await f.engine.accessSettled;
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you']);
  });

  it('a surviving grant restores the deleted top and reconciles the effective role', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await f.engine.startAll(); await f.engine.rootsSettled();
      const action = actionFixture(f, async () => 'leave');
      f.engine.setRootActions(action.actions);
      const start = Notice.messages.length;
      action.api.leave.mockImplementationOnce(async () => {
        f.visibleRoots[0]!.role = 'viewer';
        return undefined;
      });
      await f.vault.trash('A');
      emitDeletes(f.vault, ['A/Note.md', 'A']);
      f.clock.advance(250);
      await vi.waitFor(() => expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A));
      await vi.waitFor(async () => expect(await f.vault.readText('A/Note.md')).toBe('alpha'));
      await f.engine.accessSettled;
      expect(f.engine.rootRecord(ROOT_A)).toMatchObject({ path: 'A', state: 'active', role: 'viewer' });
      expect(f.engine.runtime(ROOT_A)?.roleGate?.role()).toBe('viewer');
      expect(await f.registry.leavePending(ROOT_A)).toBe(false);
      expect(f.deleted).toEqual([]);
      expect(Notice.messages.slice(start)).toEqual(['A is now view-only for you']);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it('restart keeps an uncertain Leave pending offline and downloads the retained grant afresh on resume', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await f.registry.setLeavePending(ROOT_A, true);
      await f.vault.trash('A');
      const list = vi.spyOn(f.api, 'listRoots').mockRejectedValue(new SyncApiError('network', 'offline'));
      const next = engineFixture(f);
      const start = Notice.messages.length;
      await next.engine.startAll();
      expect(await f.registry.leavePending(ROOT_A)).toBe(true);
      expect(next.deleted).toEqual([]);
      expect(next.engine.runtime(ROOT_A)).toBeNull();
      list.mockRestore();
      await next.engine.onResume();
      const path = next.engine.rootRecord(ROOT_A)!.path;
      expect(path).not.toBe('A');
      await vi.waitFor(async () => expect(await f.vault.readText(`${path}/Note.md`)).toBe('alpha'));
      expect(await f.registry.leavePending(ROOT_A)).toBe(false);
      expect(Notice.messages.slice(start)).toEqual([]);
    } finally { await server.stop(); }
  });

  it('recovers the real Leave after a persisted kick and a crash before the first intent', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'leave');
    f.engine.setRootActions(action.actions);
    const start = Notice.messages.length;
    const save = vi.spyOn(f.registry, 'putCleanup').mockRejectedValue(new Error('interrupted'));
    action.api.leave.mockImplementationOnce(async () => {
      expect((await f.registry.roots()).find((r) => r.rootId === ROOT_A)?.state).toBe('leaving');
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      await f.engine.runtime(ROOT_A)!.checkAccess('kick');
      return undefined;
    });
    await f.vault.trash('A');
    emitDeletes(f.vault, ['A']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    await f.engine.stop();
    expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    const store = await openLocalStore('store-a', f.idb);
    expect((await store.getBinding())?.accessLost).toBe('removed');
    store.close();
    save.mockRestore();
    const next = engineFixture(f);
    await next.engine.startAll();
    await next.engine.accessSettled;
    expect(Notice.messages.slice(start)).toEqual(['You left A']);
    expect(next.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('a pending Leave covers a cold note and both images even when an image removal arrives first', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const base = (await f.registry.roots())[0]!;
    const folder = 'Shared with me/Owner · Note';
    await f.engine.ensurePlacementParents(folder, true);
    const lead = { ...base, path: `${folder}/Note.md`, kind: 'file' as const, name: 'Note.md', state: 'leaving' as const };
    await f.registry.putRoot(lead);
    await f.vault.rename('A/Note.md', lead.path);
    await f.vault.writeText(lead.path, 'pending');
    for (const [id, name] of [[ROOT_W, 'one.png'], [ROOT_OTHER, 'two.jpg']] as const) {
      await f.registry.putRoot({ ...lead, rootId: id, path: `${folder}/${name}`, name, storeName: id,
        leadRootId: ROOT_A, state: 'active' });
      const imageStore = await openLocalStore(id, f.idb);
      await imageStore.setBinding(rootBinding(id, name, lead.role, lead.ownerName));
      imageStore.close();
      await f.vault.writeText(`${folder}/${name}`, 'unsent image');
    }
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id === ROOT_B);
    const start = Notice.messages.length;
    await f.engine.stopRoot(ROOT_W, 'removed');
    await f.engine.stopRoot(ROOT_A, 'left');
    await f.engine.stopRoot(ROOT_OTHER, 'removed');
    expect(Notice.messages.slice(start)).toEqual(['You left Note.md · 3 unsent changes discarded']);
    expect(await f.vault.pathExists('Shared with me')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(await f.registry.localPaths()).toEqual([]);
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
  });

  it('protects provisional shared files on restart from both direct and grouped snapshot loss', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const setup: RootRecord = { ...(await f.registry.roots())[1]!, role: 'editor', state: 'setting-up', path: 'A/Local' };
    await f.registry.putRoot(setup);
    await f.registry.putRoot({ ...setup, rootId: ROOT_W, state: 'active', storeName: 'no-binding',
      path: 'A/Unbound', mount: { parentRootId: ROOT_A, mountNodeId: REMOTE_FOLDER } });
    await f.vault.writeText('A/Unbound/Keep.md', 'no binding');
    const store = await openLocalStore(setup.storeName, f.idb);
    await store.clear();
    await store.setPendingBinding(rootBinding(ROOT_B, 'Local', 'editor', 'Owner'));
    store.close();
    await f.vault.rename('B', setup.path);
    await f.vault.writeText('A/Local/Mine.md', 'pre-existing');
    await f.engine.stop();
    f.visibleRoots = [];
    const next = engineFixture(f);
    await next.engine.startAll();
    await next.engine.stopRoot(ROOT_B, 'removed');
    await next.engine.stopRoot(ROOT_A, 'removed');
    await next.engine.accessSettled;
    expect(await f.vault.readText('A/Local/Mine.md')).toBe('pre-existing');
    expect(await f.vault.readText('A/Local/Note.md')).toBe('bravo');
    expect(await f.vault.readText('A/Unbound/Keep.md')).toBe('no binding');
    expect((await f.registry.pendingCleanups()).flatMap((row) => row.roots.map((r) => r.rootId))).toEqual([ROOT_A]);
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
  });

  it('refusal before setup commits leaves local files for ordinary rollback', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const record = { ...(await f.registry.roots())[0]!, state: 'setting-up' as const };
    const plan = await f.engine.planRootBinding(record);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    const start = Notice.messages.length;
    expect((await f.engine.bindRoot(record, plan, () => undefined)).committed).toBe(false);
    await f.engine.accessSettled;
    await f.engine.rollbackRootSetup(ROOT_A);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(Notice.messages.slice(start)).toEqual([]);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('a missing registry record restricts cleanup to tracked paths and retains the reservation', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    await f.registry.deleteRoot(ROOT_A, { placementGone: true });
    await f.vault.writeText('A/Note.md', 'offline edit');
    await f.vault.writeText('A/Other.md', 'private');
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Other.md')).toBe('private');
    expect(f.engine.getStatus().lastError).toContain('Unverified cleanup placement');
    expect(await f.registry.localPaths()).toContain('A');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(f.engine.runtime(ROOT_A)).toBeNull();
  });

  it('a missing uncached file identity confirms startup refusal through the host', async () => {
    const f = await fileRootFixture('editor');
    const store = await openLocalStore('store-a', f.idb);
    await store.mutate({ deleteNodeIds: [NOTE_A] });
    store.close();
    const getTree = f.api.getTree;
    f.api.getTree = async (id) => {
      if (id === ROOT_A) throw new SyncApiError('not_found', 'missing');
      return getTree(id);
    };
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.startAll();
    await f.engine.accessSettled;
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
  });

  it('honours shared Stop queued during a stale removal listing', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const listing = deferred<RootInfo[]>();
    f.api.listRoots = vi.fn().mockReturnValueOnce(listing.promise).mockResolvedValue(f.visibleRoots);
    const requests = vi.spyOn(f.engine, 'cleanupRoot');
    const stale = f.engine.stopRoot(ROOT_A, 'removed');
    await vi.waitFor(() => expect(f.api.listRoots).toHaveBeenCalled());
    const stop = f.engine.stopRoot(ROOT_A, 'stop');
    try { await vi.waitFor(() => expect(requests).toHaveBeenCalledWith(ROOT_A, 'stop')); }
    finally { listing.resolve(f.visibleRoots); }
    await Promise.all([stale, stop]);
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
  });

  it('leaves old local folders in place until verified loss of their placement', async () => {
    const f = await twoRootFixture({ roleA: 'viewer' });
    const nonce = 'a'.repeat(32);
    const store = await openLocalStore('store-a', f.idb);
    const old = { ...(await store.getBinding())!, rescueFolder: 'Unsynced changes', rescueFolderNonce: nonce,
      rescueRenames: [{ path: 'Renamed', original: 'Unsynced changes/Folder' }] };
    await store.setBinding(old);
    store.close();
    await f.vault.writeText('A/Unsynced changes/Private.md', 'old promise');
    f.vault.addHiddenFile('A/Unsynced changes/.akashic-rescue', nonce);
    await f.vault.writeText('A/Renamed/Private.md', 'moved');
    await f.vault.writeText('Unsynced changes/Private.md', 'outside');

    const registry = await openRegistry(f.installId, f.idb, undefined, f.vault);
    registries.push(registry);
    const { engine } = engineFixture({ ...f, registry });
    await engine.startAll();
    expect(engine.rootForPath('A/Unsynced changes/Private.md')).toBeNull();
    expect(engine.rootForPath('A/Renamed/Private.md')).toBeNull();
    expect(await f.vault.readText('A/Unsynced changes/Private.md')).toBe('old promise');
    expect(await f.vault.readText('A/Unsynced changes/.akashic-rescue')).toBe(nonce);
    expect(await f.vault.readText('A/Renamed/Private.md')).toBe('moved');
    expect(f.vault.calls.filter((c) => c.method === 'removePermanent')).toEqual([]);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await engine.stopRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.vault.readText('Unsynced changes/Private.md')).toBe('outside');
    expect(f.vault.calls.filter((c) => c.method === 'trash')).toEqual([]);
  });

  it('a stale account removal cannot delete a regranted placement', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    const fresh = { ...f.visibleRoots[0]!, role: 'manager' as const };
    f.api.listRoots = vi.fn(async () => [fresh, f.visibleRoots[1]!]);
    await f.engine.stopRoot(ROOT_A, 'removed');
    await f.engine.accessSettled;
    expect(f.api.listRoots).toHaveBeenCalled();
    expect(f.engine.rootRecord(ROOT_A)?.role).toBe('manager');
    expect(f.engine.runtime(ROOT_A)?.canHandleChanges()).toBe(true);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(f.deleted).toEqual([]);
  });

  it('a regrant between intent and sweep keeps the binding live without a notice', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    const list = f.api.listRoots!;
    f.api.listRoots = vi.fn(list).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const start = Notice.messages.length;
    await f.engine.runtime(ROOT_A)!.checkAccess('kick');
    await f.engine.accessSettled;
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(f.engine.runtime(ROOT_A)?.canHandleChanges()).toBe(true);
    expect(await f.engine.runtime(ROOT_A)!.store.getBinding()).not.toHaveProperty('accessLost');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(Notice.messages.slice(start)).toEqual([]);
  });

  it.each(['live', 'replaced'])('checks a relocated child independently of its journaled parent retry (%s)', async (which) => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    expect(await liveTop(f.engine, ROOT_B)).toBe('A/Shared');
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    vi.spyOn(f.engine, 'placementAvailable').mockRejectedValueOnce(new Error('Survivor destination unavailable'));
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    await f.engine.resumeCleanups();
    const standalone = 'Shared with me/Owner · Shared';
    expect(await liveTop(f.engine, ROOT_B)).toBe(standalone);
    expect(await f.vault.readText(`${standalone}/Note.md`)).toBe('bravo');
    expect(f.engine.status().roots.get(ROOT_A)?.state).toBe('error');
    expect(await f.vault.pathExists('A')).toBe(true);
    if (which === 'replaced') {
      await f.vault.trash(standalone);
      await f.vault.writeText(`${standalone}/Note.md`, 'bravo');
    }
    f.vault.addHiddenFile(`${standalone}/Untracked`, 'untracked');
    f.api.listRoots = async () => [];
    expect(await f.engine.runtime(ROOT_B)!.checkAccess('kick')).toBe('lost');
    await f.engine.accessSettled;
    expect(await f.vault.pathExists(`${standalone}/Note.md`)).toBe(false);
    if (which === 'replaced') {
      expect(await f.vault.readText(`${standalone}/Untracked`)).toBe('untracked');
      expect(f.engine.status().roots.get(ROOT_B)?.state).toBe('error');
      return;
    }
    expect(await f.vault.pathExists(standalone)).toBe(false);
    expect(f.engine.rootRecord(ROOT_B)).toBeNull();
    expect(await f.registry.pendingCleanups()).toMatchObject([{ leadRootId: ROOT_A }]);
  });

  it('relocates a child regranted after the group intent and finishes the lost ancestor', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const start = Notice.messages.length;
    f.api.listRoots = async () => [];
    const put = f.registry.putCleanup.bind(f.registry);
    vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (intent) => {
      await put(intent);
      expect(intent.roots.map((root) => root.rootId)).toEqual([ROOT_A, ROOT_B]);
      f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    });
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.vault.readText('Shared with me/Owner · Shared/Note.md')).toBe('bravo');
    expect(f.engine.runtime(ROOT_B)?.canHandleChanges()).toBe(true);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you']);
  });

  it('keeps a child Stop queued during the group regrant listing through relocation', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const listing = deferred<RootInfo[]>();
    const regrant = [{ ...f.nested, parent: null }];
    f.api.listRoots = vi.fn().mockResolvedValueOnce([]).mockReturnValueOnce(listing.promise).mockResolvedValue(regrant);
    const requests = vi.spyOn(f.engine, 'cleanupRoot');
    const start = vi.spyOn(f.engine, 'startRoot');
    const removal = f.engine.stopRoot(ROOT_A, 'removed');
    await vi.waitFor(() => expect(f.api.listRoots).toHaveBeenCalledTimes(2));
    expect(f.engine.runtime(ROOT_B)?.cleanupFrozen).toBe(true);
    const stop = f.engine.stopRoot(ROOT_B, 'stop');
    try { await vi.waitFor(() => expect(requests).toHaveBeenCalledWith(ROOT_B, 'stop')); }
    finally { listing.resolve(regrant); }
    await Promise.all([removal, stop]);
    expect(await f.registry.stopped(ROOT_B)).toBe(true);
    expect(start).not.toHaveBeenCalledWith(expect.objectContaining({ rootId: ROOT_B }));
    expect(f.vault.calls).toContainEqual({ method: 'rename', from: 'A/Shared', to: 'Shared with me/Owner · Shared' });
    expect(await f.vault.readText('Shared with me/Owner · Shared/Note.md')).toBe('bravo');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    expect(await f.registry.roots()).toEqual([]);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('retries every frozen participant after a failed group intent and trigger regrant', async () => {
    const f = await nestedFixture(true, 'editor');
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      await f.engine.startAll();
      await f.engine.rootsSettled();
      f.api.listRoots = async () => [];
      vi.spyOn(f.registry, 'putCleanup').mockRejectedValueOnce(new Error('storage full'));
      await expect(f.engine.stopRoot(ROOT_B, 'removed')).rejects.toThrow('storage full');
      expect(f.engine.runtime(ROOT_A)?.cleanupFrozen).toBe(true);
      expect(f.engine.runtime(ROOT_B)?.cleanupFrozen).toBe(true);
      expect(await f.registry.pendingCleanups()).toEqual([]);
      await f.vault.writeText('A/Shared/Private.md', 'personal');
      f.api.listRoots = async () => [{ ...f.nested, parent: null }];
      f.clock.advance(1_000);
      await f.engine.accessSettled;
      await f.engine.rootsSettled();
      expect(f.engine.status().roots.get(ROOT_A)?.state).toBe('error');
      expect(f.engine.runtime(ROOT_B)?.canHandleChanges()).toBe(true);
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      expect(await f.vault.readText('A/Shared/Private.md')).toBe('personal');
      expect(await f.vault.readText('Shared with me/Owner · Shared/Note.md')).toBe('bravo');
      expect(await f.registry.pendingCleanups()).toMatchObject([{ leadRootId: ROOT_A, cleared: [] }]);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it('a lost adoption counts its copied row once and retires both stores', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    await f.registry.beginAdoption({ fromRootId: ROOT_A, rootId: ROOT_B, mountNodeId: REMOTE_FOLDER,
      step: 'copied', kind: 'folder' });
    const parent = f.engine.runtime(ROOT_A)!.store;
    const child = f.engine.runtime(ROOT_B)!.store;
    await parent.mutate({ putNodes: [{ ...(await child.nodes())[0]!, path: 'Shared/Note.md', parentId: REMOTE_FOLDER }] });
    const pending = new Y.Doc();
    pending.getText('content').insert(0, 'pending');
    for (const store of [parent, child]) await store.appendUpdate(NOTE_B, Y.encodeStateAsUpdate(pending), OP_A);
    pending.destroy();
    const start = Notice.messages.length;
    f.api.listRoots = async () => [];
    await f.engine.stopRoot(ROOT_B, 'removed');
    expect(await f.registry.pendingAdoptions()).toEqual([]);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 1 unsent changes discarded']);
  });

  it('a committed survivor move interrupted before the parent sweep stays protected on host restart', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const start = Notice.messages.length;
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    await f.vault.writeText('A/Note.md', 'discard me');
    vi.spyOn(f.vault, 'removePermanent').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_A, 'removed')).rejects.toThrow('interrupted');
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(await f.vault.readText('Shared with me/Owner · Shared/Note.md')).toBe('bravo');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect((await f.registry.pendingCleanups())[0]).toMatchObject({ count: 1, cleared: [], noticeClaimed: true });
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 1 unsent changes discarded']);
    expect(f.deleted).toEqual([]);
  });

  it.each(['echo', 'independent rename'])('retires the parent after its verified survivor rename callback (%s)', async (event) => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const target = 'Shared with me/Owner · Shared';
    const rename = f.vault.rename.bind(f.vault);
    vi.spyOn(f.vault, 'rename').mockImplementationOnce(async (oldPath, path) => {
      await rename(oldPath, path);
      // Obsidian delivers the callback before vault.rename resolves, while routing waits on cleanup.
      f.vault.emit({ type: 'rename', kind: 'folder', oldPath, path });
      if (event === 'independent rename') f.vault.emit({ type: 'rename', kind: 'folder', oldPath, path: 'Elsewhere' });
    });
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    await f.engine.stopRoot(ROOT_A, 'removed');
    await f.engine['changeTail'];
    expect(f.vault.rename).toHaveBeenCalledWith('A/Shared', target);
    expect(await f.vault.readText(`${target}/Note.md`)).toBe('bravo');
    if (event === 'independent rename') {
      expect(await f.vault.pathExists('A')).toBe(true);
      expect(await f.registry.pendingCleanups()).toHaveLength(1);
      return;
    }
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await f.registry.pendingCleanups()).toEqual([]);
    // A later loss of the survivor removes its placement.
    f.api.listRoots = async () => [];
    await f.engine.stopRoot(ROOT_B, 'removed');
    expect(await f.vault.pathExists(target)).toBe(false);
    expect(await f.registry.roots()).toEqual([]);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('the cleanup timer discards tracked edits and reports the frozen count after an interrupted walk', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    const start = Notice.messages.length;
    await f.vault.writeText('A/Note.md', 'discard me');
    vi.spyOn(f.vault, 'removePermanent').mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(f.engine.stopRoot(ROOT_A, 'removed')).rejects.toThrow('disk unavailable');
    expect(Notice.messages.slice(start)).toEqual([]);
    await f.vault.writeText('A/New.md', 'after freeze');
    f.clock.advance(1_000);
    await f.engine.accessSettled;
    expect(await f.registry.pendingCleanups()).toMatchObject([{ count: 1, cleared: [] }]);
    expect(await f.vault.readText('A/New.md')).toBe('after freeze');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(Notice.messages.slice(start)).toEqual(['Owner stopped sharing A with you · 1 unsent changes discarded']);
  });

  it.each(['live', 'failed append', 'disk ahead', 'clean'] as const)(
    'owner root trashed on another device puts the newest unsaved text and files in local trash (%s)', async (state) => {
      const f = await twoRootFixture({ textA: 'base' });
      const server = await startTestServer();
      try {
        const data = new Uint8Array([0, 127, 255]);
        const content = { version_id: VERSION_A, sha256: await sha256Bytes(data), size: data.length, seq: 1 };
        f.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'asset.bin', 'file', null, content));
        const store = await openLocalStore('store-a', f.idb);
        await store.mutate({ putNodes: [{ ...localNode(FILE_A, 'asset.bin', 'file', content.sha256, data.length),
          contentVersionId: VERSION_A, contentSize: data.length, contentSeq: 1 }] });
        store.close();
        f.api.downloadRange = vi.fn(async () => data);
        const { a, shared } = await attachTwoRoots(f, server);
        await f.engine.rootsSettled();
        f.docSockets[0]!.webSocket!.send = vi.fn();
        if (state === 'failed append') vi.spyOn(a.store, 'appendUpdate').mockRejectedValue(new Error('storage full'));
        if (state !== 'clean') {
          shared.getText('content').insert(4, ' typed');
          if (state === 'failed append') await vi.waitFor(() => expect(a.store.appendUpdate).toHaveBeenCalled());
          else await vi.waitFor(async () => expect(await a.store.noteUploads()).toHaveLength(1));
        }
        if (state === 'disk ahead') await f.vault.writeText('A/Note.md', 'newer save');
        const latest = state === 'clean' ? data : new Uint8Array([254, 1, 0]);
        await f.vault.writeBinary('A/asset.bin', latest);
        await f.vault.writeText('A/Private.md', 'untracked');
        const trash = f.vault.trash.bind(f.vault);
        const trashed = new Map<string, Uint8Array>();
        vi.spyOn(f.vault, 'trash').mockImplementation(async (path) => {
          trashed.set(path, await f.vault.readBinary(path));
          await trash(path);
        });
        const start = Notice.messages.length;
        f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
        await f.engine.stopRoot(ROOT_A, 'removed');
        expect(new TextDecoder().decode(trashed.get('A/Note.md'))).toBe(
          state === 'disk ahead' ? 'newer save' : state === 'clean' ? 'base' : 'base typed');
        expect(trashed.get('A/asset.bin')).toEqual(latest);
        expect(await f.vault.readText('A/Private.md')).toBe('untracked');
        expect(await f.registry.localPaths()).toContain('A');
        expect(await f.registry.pendingCleanups()).toEqual([]);
        expect(f.engine.rootRecord(ROOT_A)).toBeNull();
        expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.kind === 'file')).toBe(false);
        expect(Notice.messages.slice(start)).toEqual([]);
      } finally { await f.engine.stop(); await server.stop(); }
    });

  it.each(['owner', 'manager', 'editor', 'viewer'] as const)(
    'individual remote note delete retires a queued update and follows ownership (%s)', async (role) => {
      const f = await twoRootFixture({ roleA: role });
      await f.engine.startAll();
      const store = f.engine.runtime(ROOT_A)!.store;
      const doc = new Y.Doc();
      doc.getText('content').insert(0, 'base');
      const diskBaseline = Y.encodeStateAsUpdate(doc);
      doc.getText('content').insert(4, ' typed');
      await f.vault.writeText('A/Note.md', 'base');
      await store.mutate({ putNodes: [{ ...(await store.nodes())[0]!, diskBaseline, syncedSha256: await hash('older') }] });
      await store.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(doc), OP_A);
      doc.destroy();
      const trashed = captureTrash(f.vault);
      await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: NOTE_A, node: null }]);
      expect(trashed).toEqual(role === 'owner' ? ['base typed'] : []);
      expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.path === 'A/Note.md')).toBe(role !== 'owner');
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
      expect(await f.vault.pathExists('A/Unsynced changes')).toBe(false);
      expect(await store.noteUploads()).toEqual([]);
      expect(await store.updates(NOTE_A)).toEqual([]);
    });

  it.each(['live', 'failed append', 'disk ahead'] as const)(
    'individual owner note delete keeps the newest text (%s)', async (state) => {
      vi.stubGlobal('window', { setTimeout, clearTimeout });
      const f = await twoRootFixture();
      const server = await startTestServer();
      try {
        const { a, shared } = await attachTwoRoots(f, server);
        f.docSockets[0]!.webSocket!.send = vi.fn();
        if (state === 'failed append') vi.spyOn(a.store, 'appendUpdate').mockRejectedValue(new Error('storage full'));
        shared.getText('content').insert(5, ' typed');
        if (state === 'failed append') await vi.waitFor(() => expect(a.store.appendUpdate).toHaveBeenCalled());
        else await vi.waitFor(async () => expect(await a.store.noteUploads()).toHaveLength(1));
        if (state === 'disk ahead') await f.vault.writeText('A/Note.md', 'newer save');
        const trashed = captureTrash(f.vault);
        await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: NOTE_A, node: null }]);
        expect(trashed).toEqual([state === 'disk ahead' ? 'newer save' : 'alpha typed']);
        expect(await a.store.noteUploads()).toEqual([]);
        expect(await a.store.updates(NOTE_A)).toEqual([]);
        expect(await a.store.pendingHooks()).toEqual([]);
      } finally { await f.engine.stop(); await server.stop(); }
    });

  it.each(['individual', 'whole root'])('owner trash keeps an uncached note when the live grant is omitted (%s)', async (scope) => {
    const f = await twoRootFixture();
    f.api.issuePasses = vi.fn(async () => ({ passes: [] }));
    await f.engine.startAll();
    const a = f.engine.runtime(ROOT_A)!;
    const live = await a.attach(NOTE_A, 'live');
    expect(f.api.issuePasses).toHaveBeenCalledWith([NOTE_A]);
    expect(live.getText('content').toString()).toBe('');
    expect(await a.store.updates(NOTE_A)).toEqual([]);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    const trashed = captureTrash(f.vault);
    if (scope === 'individual') {
      await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: NOTE_A, node: null }]);
    } else {
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
      await f.engine.stopRoot(ROOT_A, 'removed');
    }
    expect(trashed).toEqual(['alpha']);
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
  });

  it.each(['individual', 'whole root'])('owner trash keeps an acknowledged live edit before disk save (%s)', async (scope) => {
    const f = await twoRootFixture();
    const server = await startTestServer();
    try {
      const { a, shared } = await attachTwoRoots(f, server);
      const ack = vi.spyOn(a.store, 'acknowledgeNote');
      shared.getText('content').insert(5, ' typed');
      await vi.waitFor(async () => {
        expect(server.liveText(NOTE_A)).toBe('alpha typed');
        expect(ack).toHaveBeenCalledWith(NOTE_A, expect.any(String));
        expect(await a.store.noteUploads()).toEqual([]);
      });
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      const trashed = captureTrash(f.vault);
      if (scope === 'individual') {
        await parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: NOTE_A, node: null }]);
      } else {
        f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
        await f.engine.stopRoot(ROOT_A, 'removed');
      }
      expect(trashed).toEqual(['alpha typed']);
      expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it('owner trash recovers a restarted Y3 note with a stale disk hash and no upload', async () => {
    const f = await twoRootFixture();
    const store = await openLocalStore('store-a', f.idb);
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'alpha typed');
    const diskBaseline = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    await store.appendUpdate(NOTE_A, diskBaseline);
    await store.mutate({ putNodes: [{ ...(await store.nodes())[0]!, diskBaseline, noteUploadsTracked: true,
      syncedSha256: await hash('alpha typed'), fileBehind: [await hash('alpha')] }] });
    expect(await store.noteUploads()).toEqual([]);
    store.close();
    const trashed = captureTrash(f.vault);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(trashed).toEqual(['alpha typed']);
    expect(await f.registry.pendingCleanups()).toEqual([]);
  });

  it('owner trash keeps a live edit when the synced hash lags the exact disk baseline', async () => {
    const f = await twoRootFixture();
    const server = await startTestServer();
    try {
      const { b, owner } = await attachTwoRoots(f, server);
      f.docSockets[0]!.webSocket!.send = vi.fn();
      const diskBaseline = Y.encodeStateAsUpdate(owner);
      owner.getText('content').insert(5, ' latest edit');
      await vi.waitFor(async () => expect(await b.store.noteUploads()).toHaveLength(1));
      const node = (await b.store.nodes())[0]!;
      const syncedSha256 = await hash('before bravo');
      await b.store.mutate({ putNodes: [{ ...node, diskBaseline, syncedSha256, fileBehind: undefined }] });
      const put = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (intent) => {
        expect(b.ownerEdit(NOTE_B)).toEqual({ text: 'bravo latest edit', revision: f.vault.fileRevision('B/Note.md') });
        expect(await f.vault.readText('B/Note.md')).toBe('bravo');
        expect((await b.store.nodes())[0]).toMatchObject({ diskBaseline, syncedSha256, fileBehind: undefined });
        await put(intent);
      });
      const trashed = captureTrash(f.vault);
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_B);
      await f.engine.stopRoot(ROOT_B, 'removed');
      expect(trashed).toEqual(['bravo latest edit']);
      expect(await f.registry.pendingCleanups()).toEqual([]);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it('owner trash preserves a disk save after a live editor freezes', async () => {
    const f = await twoRootFixture();
    // A newly auto-added owner root has no prior binding or shared access monitor.
    const store = await openLocalStore('store-b', f.idb);
    await store.setBinding(null);
    store.close();
    const server = await startTestServer();
    try {
      const { b, owner } = await attachTwoRoots(f, server);
      f.docSockets[0]!.webSocket!.send = vi.fn();
      owner.getText('content').insert(5, ' older edit');
      await vi.waitFor(async () => expect(await b.store.noteUploads()).toHaveLength(1));
      const put = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (intent) => {
        expect(b.cleanupFrozen).toBe(true);
        expect(b.ownerEdit(NOTE_B)?.text).toBe('bravo older edit');
        await put(intent);
        await f.vault.writeText('B/Note.md', 'newer disk save');
      });
      const trashed = captureTrash(f.vault);
      f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_B);
      await f.engine.stopRoot(ROOT_B, 'removed');
      expect(trashed).toEqual(['newer disk save']);
    } finally { await f.engine.stop(); await server.stop(); }
  });

  it.each(['none', 'before', 'after'])('restricted owner file rechecks written text before sealing (replacement %s)', async (replacement) => {
    const f = await fileRootFixture();
    await f.engine.startAll();
    await f.engine.rootsSettled();
    const store = f.engine.runtime(ROOT_A)!.store;
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'alpha pending');
    await store.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(doc), OP_A);
    doc.destroy();
    await f.registry.deleteRoot(ROOT_A, { placementGone: true });
    const process = f.vault.processText.bind(f.vault);
    vi.spyOn(f.vault, 'processText').mockImplementationOnce(async (path, change) => {
      // An identical replacement before the callback is not our verified write.
      if (replacement === 'before') await f.vault.writeText(path, 'alpha pending');
      await process(path, change);
      expect(await f.vault.readText(path)).toBe('alpha pending');
      if (replacement === 'after') await f.vault.writeText(path, 'private bytes');
    });
    const trashed = captureTrash(f.vault);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(f.vault.processText).toHaveBeenCalledOnce();
    if (replacement !== 'none') {
      const expected = replacement === 'before' ? 'alpha pending' : 'private bytes';
      expect(trashed).toEqual([]);
      expect(await f.vault.readText('Note.md')).toBe(expected);
      const intents = await f.registry.pendingCleanups();
      expect(intents).toHaveLength(1);
      expect(intents[0]!.sealed ?? []).toEqual([]);
      expect(await store.noteUploads()).toHaveLength(1);
      await f.engine.resumeCleanups();
      expect(await f.registry.pendingCleanups()).toHaveLength(1);
      expect(await store.noteUploads()).toHaveLength(1);
      expect(await f.vault.readText('Note.md')).toBe(expected);
      expect(trashed).toEqual([]);
      return;
    }
    expect(trashed).toEqual(['alpha pending']);
    expect(await f.vault.pathExists('Note.md')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(await f.registry.localPaths()).toContain('Note.md');
    expect(f.engine.runtime(ROOT_A)).toBeNull();
  });

  it.each(['reverted', 'behind', 'unknown'] as const)('owner trash checks the exact disk baseline (%s)', async (state) => {
    const f = await twoRootFixture();
    const store = await openLocalStore('store-a', f.idb);
    const node = (await store.nodes())[0]!;
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'changed');
    const diskBaseline = Y.encodeStateAsUpdate(doc);
    doc.getText('content').insert(7, ' pending');
    await store.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(doc), OP_A);
    doc.destroy();
    // A revert can match the old synced hash. Only a recorded older save is behind.
    await store.mutate({ putNodes: [{
      ...node, diskBaseline: state === 'unknown' ? undefined : diskBaseline,
      syncedSha256: state === 'reverted' ? await hash('alpha') : null,
      fileBehind: state === 'behind' ? [await hash('older'), await hash('alpha')] : undefined,
    }] });
    store.close();
    const trashed = captureTrash(f.vault);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.stopRoot(ROOT_A, 'removed');
    if (state === 'unknown') {
      expect(trashed).toEqual([]);
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      expect(await f.registry.pendingCleanups()).toHaveLength(1);
      expect(f.deleted).toEqual([]);
    } else {
      expect(trashed).toEqual([state === 'behind' ? 'changed pending' : 'alpha']);
      expect(await f.registry.pendingCleanups()).toEqual([]);
    }
  });

  it.each(['A', ''])('owner comparison defers without reading until the shared byte budget is available (top "%s")', async (top) => {
    const f = await twoRootFixture();
    const path = top ? 'A/Note.md' : 'Note.md';
    if (!top) {
      await f.registry.putRoot({ ...(await f.registry.roots())[0]!, path: '' });
      await f.vault.rename('A/Note.md', path);
    }
    const store = await openLocalStore('store-a', f.idb);
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'pending');
    await store.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(doc), OP_A);
    doc.destroy();
    store.close();
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    const budget = f.engine['byteBudget'];
    const put = f.registry.putCleanup.bind(f.registry);
    const original = f.vault.readBinary.bind(f.vault);
    const read = vi.spyOn(f.vault, 'readBinary');
    let release: (() => void) | undefined;
    vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (intent) => {
      await put(intent);
      read.mockClear();
      release = budget.tryRead(INTERLEAVED_READ_LIMIT)!;
    });
    try {
      await f.engine.stopRoot(ROOT_A, 'removed');
      expect(read).not.toHaveBeenCalled();
      expect(await f.registry.pendingCleanups()).toHaveLength(1);
      expect(await f.vault.readText(path)).toBe('alpha');
    } finally { release?.(); }
    read.mockImplementationOnce(async (path) => {
      expect(budget.canRead(INTERLEAVED_READ_LIMIT)).toBe(false);
      return original(path);
    });
    await f.engine.resumeCleanups();
    expect(await f.registry.pendingCleanups()).toEqual([]);
    expect(budget.canRead(INTERLEAVED_READ_LIMIT)).toBe(true);
    expect(await f.vault.pathExists(path)).toBe(false);
  });

  it.each([true, false])('owner trash uses the newest unsent text and never announces (disk ahead %s)', async (ahead) => {
    const f = await twoRootFixture();
    const store = await openLocalStore('store-a', f.idb);
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'pending update');
    await store.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(doc), OP_A);
    doc.destroy();
    store.close();
    if (ahead) await f.vault.writeText('A/Note.md', 'newer disk edit');
    const trashed = captureTrash(f.vault);
    const start = Notice.messages.length;
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(trashed).toEqual([ahead ? 'newer disk edit' : 'pending update']);
    expect(Notice.messages.slice(start)).toEqual([]);
  });

  async function privateNoteAfterStop(f: ReturnType<typeof engineFixture>, folder: string) {
    vi.mocked(f.api.applyOps).mockClear();
    const path = `${folder}/After.md`;
    await f.vault.writeText(path, 'private');
    f.vault.emit({ type: 'create', path, kind: 'file' });
    await f.engine['changeTail'];
    await f.engine.rootForPath(path)?.['changeTail'];
    expect(vi.mocked(f.api.applyOps).mock.calls.flatMap(([, ops]) => ops))
      .not.toContainEqual(expect.objectContaining({ name: 'After.md' }));
    expect(f.engine.rootForPath(path)).toBeNull();
    expect(await f.vault.readText(path)).toBe('private');
  }

  async function delayedDiscovery(standalone: boolean) {
    const f = await nestedFixture(standalone, 'editor');
    f.nodes.set(ROOT_A, f.nodes.get(ROOT_A)!.filter(({ id }) => id !== REMOTE_FOLDER));
    f.api.listRoots = async () => [f.outer, { ...f.nested, parent: null }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    const entered = deferred<void>(), release = deferred<void>();
    const store = f.engine.runtime(ROOT_A)!.store;
    const nodes = store.nodes.bind(store);
    vi.spyOn(store, 'nodes').mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return nodes();
    });
    f.api.listRoots = async () => [f.outer, f.nested];
    f.nodes.get(ROOT_A)!.push(f.mount);
    return { ...f, entered, release };
  }

  it('mount discovery cannot undo a standalone Stop while the cleanup queue is occupied', async () => {
    const f = await delayedDiscovery(true);
    const confirm = deferred<string>(), drain = deferred<void>();
    const { actions } = actionFixture(f, () => confirm.promise);
    const stopping = actions.stopSyncing(ROOT_B);
    const busy = f.engine['queueCleanup'](() => drain.promise);
    const discovery = f.engine.mountRoot(f.nested);
    await f.entered.promise;
    confirm.resolve('stop');
    try {
      await waitForAsync(() => f.registry.stopped(ROOT_B), 'Stop decision');
      f.release.resolve();
      await discovery;
    } finally { f.release.resolve(); drain.resolve(); actions.stop(); }
    await Promise.all([busy, stopping]);
    expect(await f.registry.stopped(ROOT_B)).toBe(true);
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    const account = new AccountSync(next.engine, f.registry, {
      getAccountFeed: async () => ({ events: [], cursor: 10, reset: true }),
      listRoots: f.api.listRoots!, listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), next.clock);
    await account.catchUp();
    await account.stop();
    expect(next.engine.runtime(ROOT_B)).toBeNull();
    expect((await f.registry.roots()).map((r) => r.rootId)).toEqual([ROOT_A]);
    await privateNoteAfterStop(next, 'B');
    const added = actionFixture(next, async () => null);
    try {
      await added.actions.addRoots([ROOT_B]);
      expect(await f.registry.stopped(ROOT_B)).toBe(false);
      expect(next.engine.runtime(ROOT_B)).not.toBeNull();
    } finally { added.actions.stop(); }
  });

  it('a split child discovered during parent Stop cannot publish a new private note', async () => {
    const f = await delayedDiscovery(false);
    f.nodes.set(ROOT_B, []);
    await f.vault.createFolder('A/Shared');
    const discovery = f.engine.mountRoot(f.nested);
    await f.entered.promise;
    const snapshot = deferred<void>(), drain = deferred<void>();
    const runtime = f.engine.runtime(ROOT_A)!;
    const freeze = runtime.freezeForCleanup.bind(runtime);
    vi.spyOn(runtime, 'freezeForCleanup').mockImplementationOnce(async () => {
      snapshot.resolve();
      await drain.promise;
      return freeze();
    });
    const stopping = f.engine.stopRoot(ROOT_A, 'stop');
    await snapshot.promise;
    f.release.resolve();
    try { await discovery; } finally { drain.resolve(); }
    await stopping;
    await privateNoteAfterStop(f, 'A/Shared');
    await expectHierarchyRetired(f, [ROOT_A, ROOT_B]);
  });

  it('parent Stop retires a child committed before mount routing catches up', async () => {
    const f = await delayedDiscovery(true);
    const committed = deferred<void>(), publish = deferred<void>();
    const rebase = f.registry.rebasePaths.bind(f.registry);
    vi.spyOn(f.registry, 'rebasePaths').mockImplementationOnce(async (...args) => {
      await rebase(...args);
      committed.resolve();
      await publish.promise;
    });
    const discovery = f.engine.mountRoot(f.nested);
    f.release.resolve();
    await committed.promise;
    expect((await f.registry.roots()).find((r) => r.rootId === ROOT_B)?.mount?.parentRootId).toBe(ROOT_A);
    expect(f.engine.rootRecord(ROOT_B)?.mount).toBeUndefined();
    const stopping = f.engine.stopRoot(ROOT_A, 'stop');
    try { await waitForAsync(() => f.registry.stopped(ROOT_A), 'parent Stop'); }
    finally { publish.resolve(); }
    await Promise.all([discovery, stopping]);
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    await privateNoteAfterStop(f, 'A/Shared');
    await expectHierarchyRetired(f, [ROOT_A, ROOT_B]);
  });

  it('Stop during owned setup keeps the vault intact and later edits private', async () => {
    const f = await twoRootFixture();
    const record = { ...(await f.registry.roots())[0]!, state: 'setting-up' as const };
    const before = await f.vault.list();
    const plan = await f.engine.planRootBinding(record);
    const catchingUp = deferred<void>(), release = deferred<void>();
    vi.mocked(f.api.getFeed).mockImplementationOnce(async (_, after) => {
      catchingUp.resolve();
      await release.promise;
      return { events: [], last_seq: after, reset: false };
    });
    const setup = f.engine.bindRoot(record, plan, () => undefined);
    await catchingUp.promise;
    const { actions, api } = actionFixture(f, async () => 'stop');
    const stopping = actions.stopSyncing(ROOT_A);
    try { await waitForAsync(() => f.registry.stopped(ROOT_A), 'Stop during setup'); }
    finally { release.resolve(); }
    await Promise.all([setup, stopping]);
    expect(await f.vault.list()).toEqual(before);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(api.trashRoot).not.toHaveBeenCalled();
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    const ingest = vi.spyOn(DocManager.prototype, 'ingestDisk');
    await f.vault.writeText('A/Note.md', 'local edits');
    f.vault.emit({ type: 'modify', path: 'A/Note.md', kind: 'file' });
    await privateNoteAfterStop(f, 'A');
    expect(ingest).not.toHaveBeenCalled();
    expect(await f.vault.readText('A/Note.md')).toBe('local edits');
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect((await f.registry.roots()).map((r) => r.rootId)).toEqual([ROOT_B]);
    actions.stop();
  });

  it('a setup registration whose Stop already finished cannot reopen a runtime', async () => {
    const f = await twoRootFixture();
    const record = { ...(await f.registry.roots())[0]!, state: 'setting-up' as const };
    const plan = await f.engine.planRootBinding(record);
    const put = f.registry.putRoot.bind(f.registry);
    vi.spyOn(f.registry, 'putRoot').mockImplementationOnce(async (...args) => {
      await put(...args);
      await f.engine.stopRoot(ROOT_A, 'stop');
    });
    expect((await f.engine.bindRoot(record, plan, () => undefined)).committed).toBe(false);
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    await privateNoteAfterStop(f, 'A');
  });

  it('Stop before the first setup binding is saved does not trash the new owned root', async () => {
    const f = await twoRootFixture();
    await f.vault.writeText('New/Local.md', 'personal');
    const before = await f.vault.list();
    const entered = deferred<string>(), release = deferred<void>();
    f.api.people = async (id) => {
      entered.resolve(id);
      await release.promise;
      return { people: [], invitations: null };
    };
    const { actions, api } = actionFixture(f, async () => 'stop');
    const setup = actions.makeAkashic('New', 'folder');
    const id = await entered.promise;
    expect(await f.engine.runtime(id)!.store.getBinding()).toBeNull();
    const stopping = actions.stopSyncing(id);
    try { await waitForAsync(() => f.registry.stopped(id), 'Stop before initial upload'); }
    finally { release.resolve(); }
    await stopping;
    expect(await setup).toBeNull();
    expect(api.trashRoot).not.toHaveBeenCalled();
    expect(f.api.applyOps).not.toHaveBeenCalled();
    expect(await f.vault.list()).toEqual(before);
    expect(await f.vault.readText('New/Local.md')).toBe('personal');
    expect(await f.registry.pendingStops()).toEqual([]);
    expect(f.engine.runtime(id)).toBeNull();
    await privateNoteAfterStop(f, 'New');
    actions.stop();
  });

  it('startup and automatic start both honor a durable Stop without a remaining request', async () => {
    const f = await twoRootFixture();
    const [record] = await f.registry.roots();
    await f.registry.setStopped(ROOT_A, true);
    await f.engine.startAll();
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    await f.engine.startRoot(record!);
    await f.engine.onResume();
    await privateNoteAfterStop(f, 'A');
    expect(f.engine.runtime(ROOT_B)?.canHandleChanges()).toBe(true);
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
  });

  it.each(['Stop', 'loss', 'Stop then Add'])('does not start the feed when another registry commits %s during startup', async (when) => {
    const f = await twoRootFixture();
    const [record] = await f.registry.roots();
    const other = await openRegistry(f.installId, f.idb);
    registries.push(other);
    const people = f.api.people;
    f.api.people = async (id) => {
      if (id === ROOT_A) {
        if (when === 'loss') {
          await other.putCleanup({ id: OP_A, reason: 'removed', leadRootId: ROOT_A, roots: [record!],
            count: 0, moves: [], cleared: [], noticeClaimed: false });
        } else {
          await other.setStopped(ROOT_A, true);
          if (when === 'Stop then Add') await other.putRoot(record!, undefined, { since: await other.stopVersions(), explicit: true });
        }
      }
      return people(id);
    };
    await f.engine.startAll();
    expect(vi.mocked(f.api.getFeed).mock.calls.map(([id]) => id)).not.toContain(ROOT_A);
    expect(f.engine.runtime(ROOT_A)?.canHandleChanges()).not.toBe(true);
    expect(f.engine.runtime(ROOT_B)?.canHandleChanges()).toBe(true);
    expect(await f.registry.stopped(ROOT_A)).toBe(when === 'Stop');
    expect(await f.registry.pendingCleanups()).toHaveLength(when === 'loss' ? 1 : 0);
  });

  it('Move back cannot clear restorePending across a new loss journal', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const other = await openRegistry(f.installId, f.idb);
    registries.push(other);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.runtime(ROOT_A)!.pauseNetwork();
    const put = f.registry.putRoot.bind(f.registry);
    vi.spyOn(f.registry, 'putRoot').mockImplementation(async (record, ...args) => {
      if (record.rootId === ROOT_A && !record.restorePending) {
        await other.putCleanup({ id: OP_A, reason: 'removed', leadRootId: ROOT_A, roots: [record],
          count: 0, moves: [], cleared: [], noticeClaimed: false });
      }
      return put(record, ...args);
    });
    await f.engine.restoreRoot(ROOT_A);
    expect(await other.pendingCleanups()).toMatchObject([{ id: OP_A, cleared: [] }]);
    expect((await other.roots()).find((r) => r.rootId === ROOT_A)?.restorePending).toBe(true);
    expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBe(true);
  });

  it('Stop then Leave on another root completes without blocking either cleanup', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async (request) => request.actions[0]!.id);
    api.leave.mockImplementationOnce(async () => { f.visibleRoots = f.visibleRoots.slice(1); });
    await actions.stopSyncing(ROOT_B);
    await expect(actions.leave(ROOT_A)).resolves.toBe('left');
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
    expect(await f.vault.pathExists('A')).toBe(false);
    expect(await f.registry.pendingCleanups()).toEqual([]);
    actions.stop();
  });

  it('Stop keeps a non-owner placement local, leaves no notice and permits Add to this vault', async () => {
    const f = await twoRootFixture({ roleA: 'manager' });
    await f.registry.setAutoAdd(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => 'stop');
    const start = Notice.messages.length;
    await actions.stopSyncing(ROOT_A);
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
    expect(api.leave).not.toHaveBeenCalled();
    expect(api.trashRoot).not.toHaveBeenCalled();
    expect(Notice.messages.slice(start)).toEqual([]);
    const account = new AccountSync(f.engine, f.registry, {
      getAccountFeed: async () => ({ events: [], cursor: 10, reset: true }),
      listRoots: async () => f.visibleRoots, listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), f.clock);
    await account.catchUp();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    await actions.addRoots([ROOT_A]);
    expect(await f.registry.stopped(ROOT_A)).toBe(false);
    const restored = f.engine.rootRecord(ROOT_A)!;
    expect(await f.vault.pathExists(`${restored.path}/Note.md`)).toBe(true);
    await account.stop();
  });

  it.each(['owner', 'editor'] as const)('offline Stop recovers the entire mounted hierarchy in place (%s)', async (role) => {
    const f = await nestedFixture(true, role);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const before = await f.vault.list();
    f.api.listRoots = vi.fn(async () => { throw new Error('offline'); });
    const save = f.registry.putCleanup.bind(f.registry);
    vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('interrupted');
    });
    await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    expect(await f.registry.pendingCleanups()).toMatchObject([{ reason: 'stop', moves: [] }]);
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll();
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(await f.vault.list()).toEqual(before);
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    expect(next.engine.rootForPath('A/Shared/Note.md')).toBeNull();
    await expectHierarchyRetired(next, [ROOT_A, ROOT_B]);
  });

  it.each(['owner', 'viewer'] as const)('offline Stop leaves a cold file root unchanged (%s)', async (role) => {
    const f = await fileRootFixture(role);
    f.api.listRoots = vi.fn(async () => { throw new Error('offline'); });
    f.api.getTree = vi.fn(async () => { throw new Error('offline'); });
    await f.engine.stopRoot(ROOT_A, 'stop');
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(f.api.getTree).not.toHaveBeenCalled();
    expect(await f.vault.readText('Note.md')).toBe('alpha');
    expect(await f.registry.localPaths()).toContain('Note.md');
    expect((await f.registry.roots()).map((root) => root.rootId)).toEqual([ROOT_B]);
    expect(f.deleted).toEqual(['store-a']);
  });

  it('direct offline Stop of a mount leaves the parent syncing and keeps the mount local on rediscovery', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const before = await f.vault.list();
    const list = f.api.listRoots;
    f.api.listRoots = vi.fn(async () => { throw new Error('offline'); });
    await f.engine.stopRoot(ROOT_B, 'stop');
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(await f.vault.list()).toEqual(before);
    expect(await f.registry.stopped(ROOT_B)).toBe(true);
    expect(f.engine.runtime(ROOT_A)?.canHandleChanges()).toBe(true);
    expect(f.engine.rootForPath('A/Shared/Note.md')).toBeNull();
    f.api.listRoots = list;
    await f.engine.mountRoot(f.nested);
    await f.engine.stop();
    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();
    expect(next.engine.runtime(ROOT_A)?.canHandleChanges()).toBe(true);
    expect(next.engine.runtime(ROOT_B)).toBeNull();
    expect(next.engine.rootRecord(ROOT_B)).toBeNull();
    expect(next.engine.rootForPath('A/Shared/Note.md')).toBeNull();
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
  });

  async function confirmThenDisconnect(f: ReturnType<typeof engineFixture>, lost: string) {
    if (!f.engine.runtime(lost)) await f.engine.startAll();
    await f.engine.rootsSettled();
    const visible = (await f.api.listRoots!()).filter(({ id }) => id !== lost);
    const list = vi.fn<NonNullable<typeof f.api.listRoots>>().mockResolvedValueOnce(visible)
      .mockRejectedValue(new SyncApiError('network', 'offline'));
    f.api.listRoots = list;
    const runtime = f.engine.runtime(lost)!;
    expect(await runtime.checkAccess('kick')).toBe('lost');
    await expect(f.engine.accessSettled).rejects.toThrow('offline');
    expect((await runtime.store.getBinding())?.accessLost).toBe('removed');
    expect(await f.registry.pendingCleanups()).toEqual([]);
    list.mockClear();
    return { list, visible };
  }

  it.each([
    ['target', 'online'], ['mount', 'online'], ['target', 'offline'], ['mount', 'offline'], ['fresh bind', 'online'],
    ['created folder', 'online'],
    ['target', 'interrupted Stop'], ['mount', 'interrupted Stop'],
  ])('offline Stop preserves a confirmed loss before the journal (%s, %s)', async (which, recovery) => {
    const mounted = which === 'mount';
    const f = mounted ? await nestedFixture(true, 'editor') : await twoRootFixture({ roleA: 'editor' });
    const lost = mounted ? ROOT_B : ROOT_A;
    const top = mounted ? 'A/Shared' : 'A';
    if (which === 'created folder') {
      await f.vault.trash('A');
      const store = await openLocalStore('store-a', f.idb);
      await store.mutate({ deleteNodeIds: [NOTE_A] });
      store.close();
      const bytes = new TextEncoder().encode('download');
      f.api.downloadRange = vi.fn(async () => bytes);
      f.nodes.set(ROOT_A, [nodeView(FILE_A, 'Data.bin', 'file', null,
        { seq: 1, version_id: VERSION_A, size: bytes.length, sha256: await sha256Bytes(bytes) })]);
    }
    if (which === 'fresh bind') {
      const record = { ...(await f.registry.roots())[0]!, state: 'setting-up' as const, storeName: 'fresh' };
      const plan = await f.engine.planRootBinding(record);
      expect((await f.engine.bindRoot(record, plan, () => undefined)).committed).toBe(true);
      expect(f.engine.rootRecord(ROOT_A)?.state).toBe('active');
    }
    const { list, visible } = await confirmThenDisconnect(f, lost);
    if (recovery === 'interrupted Stop') {
      const save = f.registry.putCleanup.bind(f.registry);
      vi.spyOn(f.registry, 'putCleanup').mockImplementationOnce(async (...args) => {
        await save(...args);
        throw new Error('interrupted');
      });
      await expect(f.engine.stopRoot(ROOT_A, 'stop')).rejects.toThrow('interrupted');
    } else {
      await f.engine.stopRoot(ROOT_A, 'stop');
      expect(f.engine.runtime(ROOT_A)).toBeNull();
      expect(f.engine.runtime(lost)).toBeNull();
      if (mounted) expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    }
    expect(list).not.toHaveBeenCalled();
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(await f.vault.pathExists(which === 'created folder' ? 'A/Data.bin' : `${top}/Note.md`)).toBe(true);
    await f.engine.stop();

    if (recovery !== 'offline') f.api.listRoots = async () => visible;
    const registry = await openRegistry(f.installId, f.idb);
    registries.push(registry);
    const { engine } = engineFixture({ ...f, registry });
    const journal = vi.spyOn(registry, 'putCleanup');
    await engine.startAll();
    if (recovery === 'offline') {
      expect(journal).not.toHaveBeenCalled();
      expect(engine.runtime(lost)).toBeNull();
      expect(await f.vault.pathExists(`${top}/Note.md`)).toBe(true);
      f.api.listRoots = async () => visible;
      await engine.onResume();
    }
    await engine.accessSettled;
    expect(await f.vault.pathExists(which === 'created folder' ? 'A/Data.bin' : `${top}/Note.md`)).toBe(false);
    expect(await f.vault.pathExists(top)).toBe(true);
    expect(await f.vault.readText(mounted ? 'A/Note.md' : 'B/Note.md')).toBe(mounted ? 'alpha' : 'bravo');
    if (mounted) expect(engine.rootRecord(ROOT_A)).toBeNull();
    expect(engine.runtime(lost)).toBeNull();
    expect(engine.status().roots.get(lost)?.state).toBe('error');
    expect(await registry.pendingCleanups()).toMatchObject([{ leadRootId: lost, cleared: [] }]);
    expect(await registry.stopped(ROOT_A)).toBe(true);
    f.api.listRoots = async () => [...visible, { ...f.visibleRoots[0]!, id: lost, role: 'viewer' }];
    await engine.resumeCleanups();
    expect(engine.rootRecord(lost)).toBeNull();
    expect(await registry.pendingStops()).toEqual([]);
    expect(await registry.pendingCleanups()).toEqual([]);
    expect(await f.vault.pathExists(top)).toBe(true);
  });

  it.each(['offline Stop', 'account removal', 'Leave'])('keeps pre-journal folder evidence across a closed replacement (%s)', async (when) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const visible = f.visibleRoots.slice(1);
    if (when === 'offline Stop') {
      await confirmThenDisconnect(f, ROOT_A);
      await f.engine.stopRoot(ROOT_A, 'stop');
    } else {
      await f.engine.startAll(); await f.engine.rootsSettled();
      vi.spyOn(f.engine.runtime(ROOT_A)!, 'freezeForCleanup').mockRejectedValueOnce(new Error('interrupted'));
      if (when === 'account removal') {
        f.visibleRoots = visible;
        await expect(f.engine.stopRoot(ROOT_A, 'removed')).rejects.toThrow('interrupted');
      } else {
        await f.engine.prepareLeave(ROOT_A, vi.fn(), new AbortController().signal);
        await expect(f.engine.postLeave(ROOT_A, async () => { f.visibleRoots = visible; })).rejects.toThrow('interrupted');
      }
      expect(await f.registry.pendingCleanups()).toEqual([]);
    }
    await f.engine.stop();
    await f.vault.rename('A/Note.md', 'Note.md');
    await f.vault.trash('A');
    await f.vault.writeText('A/Private.md', 'personal');
    await f.vault.rename('Note.md', 'A/Note.md');
    await f.vault.writeText('A/Note.md', 'offline edit');
    f.api.listRoots = async () => visible;
    const start = Notice.messages.length;
    const { engine, registry } = await reopenAfterLoss(f);
    await engine.accessSettled;
    await engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Private.md')).toBe('personal');
    expect(await registry.pendingCleanups()).toMatchObject([{ reason: when === 'Leave' ? 'left' : 'removed', cleared: [] }]);
    const notice = when === 'Leave' ? 'You left A' : 'Owner stopped sharing A with you';
    expect(Notice.messages.slice(start)).toEqual([`${notice} · 1 unsent changes discarded`]);
  });

  it('protects an unseen replacement of a mount in the same pre-journal loss', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.api.listRoots = vi.fn<NonNullable<typeof f.api.listRoots>>().mockResolvedValueOnce([])
      .mockRejectedValue(new SyncApiError('network', 'offline'));
    expect(await f.engine.runtime(ROOT_A)!.checkAccess('kick')).toBe('lost');
    await expect(f.engine.accessSettled).rejects.toThrow('offline');
    await f.engine.stopRoot(ROOT_A, 'stop');
    await f.engine.stop();
    await f.vault.rename('A/Shared/Note.md', 'Note.md');
    await f.vault.trash('A/Shared');
    await f.vault.writeText('A/Shared/Private.md', 'personal');
    await f.vault.rename('Note.md', 'A/Shared/Note.md');
    f.api.listRoots = async () => [];
    const { engine } = await reopenAfterLoss(f);
    await engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    expect(await f.vault.readText('A/Shared/Private.md')).toBe('personal');
  });

  it.each(['target', 'mount'])('finishes offline Stop after a confirmed loss is regranted (%s)', async (which) => {
    const mounted = which === 'mount';
    const f = mounted ? await nestedFixture(true, 'editor') : await twoRootFixture({ roleA: 'editor' });
    const list = f.api.listRoots;
    await confirmThenDisconnect(f, mounted ? ROOT_B : ROOT_A);
    const before = await f.vault.list();
    await f.engine.stopRoot(ROOT_A, 'stop');
    f.api.listRoots = list;
    await f.engine.onResume();
    expect(await f.vault.list()).toEqual(before);
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    if (mounted) await expectHierarchyRetired(f, [ROOT_A, ROOT_B]);
    else expect(f.engine.runtime(ROOT_B)?.canHandleChanges()).toBe(true);
  });

  it('Stop during a parent loss retires a still-mounted survivor without driving the loss', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    vi.spyOn(f.engine, 'placementAvailable').mockRejectedValueOnce(new Error('Survivor destination unavailable'));
    await f.engine.stopRoot(ROOT_A, 'removed');
    expect(await f.registry.pendingCleanups()).toMatchObject([{ leadRootId: ROOT_A, cleared: [] }]);
    const before = await f.vault.list();
    const list = vi.spyOn(f.api, 'listRoots');
    await f.engine.stopRoot(ROOT_A, 'stop');
    expect(list).not.toHaveBeenCalled();
    expect(await f.vault.list()).toEqual(before);
    expect(await f.registry.pendingCleanups()).toMatchObject([{ leadRootId: ROOT_A, cleared: [] }]);
    await privateNoteAfterStop(f, 'A/Shared');
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    await f.engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    expect(await f.vault.readText('Shared with me/Owner · Shared/After.md')).toBe('private');
  });

  it('offline parent Stop leaves an interrupted authenticated child loss pending for its own retry', async () => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.api.listRoots = async () => [f.outer];
    vi.spyOn(f.vault, 'removePermanent').mockRejectedValueOnce(new Error('interrupted'));
    await expect(f.engine.stopRoot(ROOT_B, 'removed')).rejects.toThrow('interrupted');
    const before = await f.vault.list();
    f.api.listRoots = vi.fn(async () => { throw new Error('offline'); });
    await f.engine.stopRoot(ROOT_A, 'stop');
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await f.vault.list()).toEqual(before);
    expect(await f.registry.pendingCleanups()).toMatchObject([{ reason: 'remote-delete', leadRootId: ROOT_B }]);
    f.api.listRoots = async () => [f.outer];
    await f.engine.resumeCleanups();
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    expect(await f.vault.pathExists('A/Shared')).toBe(true);
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.registry.pendingCleanups()).toMatchObject([{ reason: 'remote-delete', cleared: [] }]);
    expect(f.engine.status().roots.get(ROOT_B)?.state).toBe('error');
  });

  it.each(['unindexed', 'second stat unavailable', 'stat unavailable during seal'])(
    'remote deletion retries a file-root placeholder without sealing its placement (%s)', async (failure) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      const record = (await f.registry.roots()).find(({ rootId }) => rootId === ROOT_A)!;
      const path = 'cold.bin';
      await f.registry.putRoot({ ...record, kind: 'file', name: path, path });
      const store = await openLocalStore('store-a', f.idb);
      const digest = await hash('remote');
      await store.mutate({ deleteNodeIds: [NOTE_A], putNodes: [{
        ...localNode(FILE_A, path, 'file', digest, 6), contentVersionId: VERSION_A, contentSize: 6, contentSeq: 1,
      }] });
      await store.putFileState({ nodeId: FILE_A, status: 'placeholder', placeholderPath: path, versionId: VERSION_A,
        size: 6, sha256: digest, mtime: 0, pinned: false });
      store.close();
      f.vault.addHiddenFile(path, '');
      if (failure !== 'unindexed') {
        f.vault.indexHiddenFile(path);
        const stat = f.vault.stat.bind(f.vault);
        let reads = 0;
        let failed = false;
        vi.spyOn(f.vault, 'stat').mockImplementation(async (at, physical) => {
          if (at === path && physical && !failed && (failure === 'second stat unavailable'
            ? ++reads === 2 : (await f.registry.pendingCleanups())[0]?.sealed?.includes(ROOT_A))) {
            failed = true;
            return null;
          }
          return stat(at, physical);
        });
      }
      f.visibleRoots = f.visibleRoots.slice(1);
      await f.engine.cleanupRoot(ROOT_A, 'remote-delete');
      const intents = await f.registry.pendingCleanups();
      expect(intents).toHaveLength(1);
      expect(intents[0]!.sealed ?? []).toEqual([]);
      expect(await f.vault.pathExists(path)).toBe(true);
      expect(f.vault.calls.some((c) => c.method === 'deleteFile' || c.method === 'removePermanent')).toBe(false);
      if (failure === 'unindexed') f.vault.indexHiddenFile(path);
      await f.engine.resumeCleanups();
      expect(f.vault.calls.filter((c) => c.method === 'deleteFile')).toEqual([{ method: 'deleteFile', path }]);
      expect(await f.vault.pathExists(path)).toBe(false);
      expect(await f.registry.stopped(ROOT_A)).toBe(false);
      expect(await f.registry.pendingCleanups()).toEqual([]);
    });

  it.each(['owner', 'editor'] as const)('whole-root removal retires only proven empty placeholders with deleteFile (%s)', async (role) => {
    const f = await twoRootFixture({ roleA: role });
    const store = await openLocalStore('store-a', f.idb);
    for (const [id, name, text] of [[PLACEHOLDER_A, 'cold.bin', ''], [FILE_A, 'filled.bin', 'bytes']] as const) {
      const digest = await hash('remote');
      await store.mutate({ putNodes: [{ ...localNode(id, name, 'file', digest, 6), contentVersionId: VERSION_A,
        contentSize: 6, contentSeq: 1 }] });
      await store.putFileState({ nodeId: id, status: 'placeholder', placeholderPath: name, versionId: VERSION_A,
        size: 6, sha256: digest, mtime: 0, pinned: false });
      await f.vault.writeText(`A/${name}`, text);
    }
    store.close();
    await observeGrantedTops(f.engine, [(await f.registry.roots())[0]!]);
    f.visibleRoots = f.visibleRoots.filter(({ id }) => id !== ROOT_A);
    await f.engine.cleanupRoot(ROOT_A, role === 'owner' ? 'removed' : 'remote-delete');
    expect(f.vault.calls.filter((call) => call.method === 'deleteFile')).toEqual([{ method: 'deleteFile', path: 'A/cold.bin' }]);
    expect(f.vault.calls).toContainEqual(role === 'owner' ? { method: 'trash', path: 'A/filled.bin' }
      : { method: 'removePermanent', path: 'A/filled.bin', kind: 'file' });
    expect(await f.vault.pathExists('A')).toBe(false);
  });

  it('shared Stop is silent and retires only its own store without a listing', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll();
    await f.engine.rootsSettled();
    f.api.listRoots = vi.fn(async () => { throw new Error('offline'); });
    const start = Notice.messages.length;
    await f.engine.stopRoot(ROOT_A, 'stop');
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(f.deleted).toEqual(['store-a']);
    expect(await f.vault.readText('B/Note.md')).toBe('bravo');
    expect(await f.registry.stopped(ROOT_A)).toBe(true);
    expect(Notice.messages.slice(start)).toEqual([]);
  });

  it.each(['account', 'kick'] as const)('losing the parent keeps a directly granted nested root (%s)', async (trigger) => {
    const f = await nestedFixture(true, 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_B)!;
    const pending = new Y.Doc(); pending.getText('content').insert(0, 'unsynced nested edit');
    await runtime.store.appendUpdate(NOTE_B, Y.encodeStateAsUpdate(pending)); pending.destroy();
    await f.vault.writeText('A/Shared/Note.md', 'unsynced nested edit');
    const subtree = await runtime.store.nodes();
    const updates = await runtime.store.updates(NOTE_B);
    await f.vault.createFolder('Shared with me/Owner · Shared');
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    f.vault.calls.length = 0;
    if (trigger === 'account') await f.engine.stopRoot(ROOT_A, 'removed');
    else {
      const parent = f.engine.runtime(ROOT_A)!;
      expect(await parent.checkAccess('kick')).toBe('lost');
      await f.engine.accessSettled;
    }
    const path = 'Shared with me/Owner · Shared (2)';
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path });
    expect(f.engine.rootRecord(ROOT_B)!.mount).toBeUndefined();
    expect(f.engine.runtime(ROOT_B)).toBe(runtime);
    expect(await runtime.store.nodes()).toEqual(subtree);
    expect(await runtime.store.updates(NOTE_B)).toEqual(updates);
    expect(await runtime.store.queued()).toEqual([]);
    expect(await f.vault.readText(`${path}/Note.md`)).toBe('unsynced nested edit');
    expect(await f.vault.pathExists('A/Note.md')).toBe(false);
    const move = f.vault.calls.findIndex((call) => call.method === 'rename' && call.to === path);
    const removal = f.vault.calls.findIndex((call) => call.method === 'removePermanent' && call.path === 'A/Note.md');
    expect(move).toBeGreaterThanOrEqual(0); expect(removal).toBeGreaterThan(move);
    expect(f.vault.calls.filter((call) => (call.method === 'trash' || call.method === 'deleteFile') &&
      (call.path.includes('Shared') || call.path.includes('Note.md') && call.path !== 'A/Note.md'))).toEqual([]);
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('Leave after deleting a parent top whose mount folder is gone re-places the survivor and finishes leaving', async () => {
    const f = await placedNestedFixture('', 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'leave');
    f.engine.setRootActions(action.actions);
    // After the Leave the nested root is reached only through its direct grant.
    action.api.leave.mockImplementationOnce(async () => {
      f.api.listRoots = async () => [{ ...f.nested, parent: null }];
      return undefined;
    });

    await f.vault.trash('A');
    emitDeletes(f.vault, ['A', 'A/Note.md', 'A/Shared', 'A/Shared/Note.md']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(f.engine.rootRecord(ROOT_A)).toBeNull());
    const path = 'Shared with me/Owner · Shared';
    await vi.waitFor(async () => expect(await f.vault.pathExists(`${path}/Note.md`)).toBe(true));

    expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path });
    expect(f.engine.rootRecord(ROOT_B)!.mount).toBeUndefined();
    expect(f.engine.runtime(ROOT_B)).not.toBeNull();
    expect(await f.vault.readText(`${path}/Note.md`)).toBe('bravo');
    expect(f.engine.status().aggregate.lastError ?? null).toBeNull();
    expect(deleteOps(f)).toEqual([]);
  });

  it.each(['existing file', 'file wins mkdir'] as const)('keeps an empty deferred restore pending on collision (%s)', async (collision) => {
    const idb = new IDBFactory();
    const registry = await openRegistry('deferred-restore', idb);
    registries.push(registry);
    const vault = new MemoryVault();
    const path = 'Shared with me/Empty';
    const record: RootRecord = { rootId: ROOT_B, path, name: 'Empty', kind: 'folder', storeName: 'empty',
      role: 'owner', ownerName: 'Owner', state: 'active', restorePending: true };
    await registry.putRoot(record);
    await vault.createFolder('Shared with me');
    if (collision === 'existing file') await vault.writeText(path, 'user bytes');
    else vi.spyOn(vault, 'createFolderExclusive').mockImplementationOnce(async (target) => {
      await vault.writeText(target, 'user bytes');
      return false;
    });
    const { engine } = engineFixture({ idb, registry, vault, api: apiFixture(new Map([[ROOT_B, []]])) });
    await expect(engine.startAll()).rejects.toThrow(`Expected a folder at vault path: ${path}`);
    expect(engine.status().aggregate.state).toBe('error');
    expect(engine.rootRecord(ROOT_B)?.restorePending).toBe(true);
    expect(await registry.roots()).toEqual([record]);
    expect(await registry.createdFolders()).toEqual([]);
    expect(await vault.readText(path)).toBe('user bytes');

    await vault.trash(path);
    await engine.startRoot(record);
    expect((await vault.listPath('Shared with me')).folders).toEqual([path]);
    expect(engine.rootRecord(ROOT_B)).not.toHaveProperty('restorePending');
    expect((await registry.roots())[0]).not.toHaveProperty('restorePending');
    expect(engine.status().aggregate.state).not.toBe('error');
  });

  it('reports a blocked restore prefix alongside a healthy root without writing below the file', async () => {
    const f = await twoRootFixture();
    const record = (await f.registry.roots()).find(({ rootId }) => rootId === ROOT_A)!;
    await f.registry.putRoot({ ...record, path: 'Blocked/Group/A', restorePending: true });
    f.vault.addHiddenFile('Blocked', 'user bytes');
    const create = vi.spyOn(f.vault, 'createFolderExclusive');
    await f.engine.startAll();

    expect(f.engine.status().roots.get(ROOT_A)).toMatchObject({
      state: 'error', lastError: 'Expected a folder at vault path: Blocked',
    });
    expect(f.engine.status().roots.get(ROOT_B)?.state).toBe('live');
    expect(f.engine.rootRecord(ROOT_A)?.restorePending).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(await f.vault.readText('Blocked')).toBe('user bytes');
  });

  it.each(['restart', 'startRoot', 'entry failure', 'startup retry', 'resume'] as const)('a failed survivor restore stays pending and retries on %s', async (retry) => {
    const f = await placedNestedFixture('', 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const runtime = f.engine.runtime(ROOT_B)!;
    await runtime.store.setFilesReconciledAt(f.clock.now());
    if (retry === 'entry failure') {
      vi.spyOn(runtime, 'restoreDeletedRoot').mockImplementationOnce(async (failed) => { failed(new Error('restore failed')); });
    } else vi.spyOn(runtime, 'restoreDeletedRoot').mockRejectedValueOnce(new Error('restore failed'));
    await f.vault.trash('A');
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];

    await f.engine.stopRoot(ROOT_A, 'left');

    expect(f.engine.runtime(ROOT_A)).toBeNull();
    expect(f.engine.rootRecord(ROOT_A)).toBeNull();
    const path = 'Shared with me/Owner · Shared';
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path, restorePending: true });
    expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)).toMatchObject({ path, restorePending: true });
    expect(f.engine.status().aggregate.lastError).toBe('restore failed');
    expect(await f.vault.pathExists(`${path}/Note.md`)).toBe(false);

    const next = retry === 'restart' || retry === 'startup retry' ? engineFixture(f) : f;
    if (retry === 'startup retry') {
      await f.engine.stop();
      vi.spyOn(f.vault, 'createTextFile').mockRejectedValueOnce(new Error('write failed'));
      await expect(next.engine.startAll()).rejects.toThrow('write failed');
      expect(next.engine.rootRecord(ROOT_B)).toMatchObject({ restorePending: true });
      await next.engine.startRoot(next.engine.rootRecord(ROOT_B)!);
    } else if (retry === 'restart') { await f.engine.stop(); await next.engine.startAll(); }
    else if (retry === 'resume') await next.engine.onResume();
    else await next.engine.startRoot(next.engine.rootRecord(ROOT_B)!);
    await next.engine.rootsSettled();

    expect(await f.vault.readText(`${path}/Note.md`)).toBe('bravo');
    expect(await liveTop(next.engine, ROOT_B)).toBe(path);
    expect(next.engine.rootRecord(ROOT_B)).not.toHaveProperty('restorePending');
    expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)).not.toHaveProperty('restorePending');
    expect(deleteOps(next)).toEqual([]);
  });

  it('a crash after the survivor record write restores missing notes on restart without feed events', async () => {
    const f = await placedNestedFixture('', 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.runtime(ROOT_B)!.store.setFilesReconciledAt(f.clock.now());
    const restore = vi.spyOn(f.engine.runtime(ROOT_B)!, 'restoreDeletedRoot');
    const rebase = f.registry.rebasePaths.bind(f.registry);
    const interrupted = vi.spyOn(f.registry, 'rebasePaths').mockImplementation(async (from, to, updated, cleanup) => {
      await rebase(from, to, updated, cleanup);
      if (updated?.rootId === ROOT_B && updated.mount === undefined) throw new Error('crash after record write');
    });
    await f.vault.trash('A');
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];

    await f.engine.stopRoot(ROOT_A, 'left');
    await f.engine.stop();
    interrupted.mockRestore();
    expect(restore).not.toHaveBeenCalled();
    const path = 'Shared with me/Owner · Shared';
    expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)).toMatchObject({ path, restorePending: true });
    expect(await f.vault.pathExists(`${path}/Note.md`)).toBe(false);
    const getTree = vi.spyOn(f.api, 'getTree');

    const next = engineFixture(f);
    await next.engine.startAll(); await next.engine.rootsSettled();

    expect(await f.vault.readText(`${path}/Note.md`)).toBe('bravo');
    expect(next.engine.rootRecord(ROOT_B)).not.toHaveProperty('restorePending');
    expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_B)).not.toHaveProperty('restorePending');
    expect(getTree).not.toHaveBeenCalled();
    expect(await f.registry.createdFolders()).toEqual(['Shared with me', path]);
    expect(deleteOps(next)).toEqual([]);
  });

  it('a restart after leaving a deleted parent top finishes the leave and re-places the survivor', async () => {
    const f = await placedNestedFixture('', 'editor');
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.engine.stop();
    // Obsidian was closed with the Leave sent: the folder is gone and only the direct grant remains.
    await f.vault.trash('A');
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    const next = engineFixture(f);
    await next.engine.startAll();
    const path = 'Shared with me/Owner · Shared';
    await vi.waitFor(() => expect(next.engine.rootRecord(ROOT_A)).toBeNull());
    await vi.waitFor(async () => expect(await f.vault.pathExists(`${path}/Note.md`)).toBe(true));

    expect(next.engine.runtime(ROOT_A)).toBeNull();
    expect(next.engine.rootRecord(ROOT_B)).toMatchObject({ path });
    expect(next.engine.rootRecord(ROOT_B)!.mount).toBeUndefined();
    expect(await f.vault.readText(`${path}/Note.md`)).toBe('bravo');
    expect(deleteOps(next)).toEqual([]);
  });

  it.each([false, true])('trashing the parent root removes the mounted root once (overlapping=%s)', async (overlapping) => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const freeze = vi.spyOn(f.engine.runtime(ROOT_B)!, 'freezeForCleanup');
    const notices = Notice.messages.length;
    f.api.listRoots = async () => [];
    if (overlapping) await Promise.all([f.engine.stopRoot(ROOT_A, 'removed'), f.engine.stopRoot(ROOT_B, 'removed')]);
    else await f.engine.stopRoot(ROOT_A, 'removed');
    await f.engine.stopRoot(ROOT_B, 'removed');
    expect(freeze).toHaveBeenCalledTimes(1);
    expect(Notice.messages.length - notices).toBe(0);
    expect(f.vault.calls.filter((call) => call.method === 'trash' && call.path === 'A/Shared/Note.md')).toHaveLength(1);
    expect(f.engine.runtime(ROOT_A)).toBeNull(); expect(f.engine.runtime(ROOT_B)).toBeNull();
    f.api.listRoots = async () => [f.outer, f.nested];
    f.nodes.set(ROOT_A, [f.mount]);
    f.nodes.set(ROOT_B, [nodeView(NOTE_KEEP, 'Restored', 'folder')]);
    await f.engine.startRoot(f.parent); await f.engine.rootsSettled();
    expect(f.engine.runtime(ROOT_A)).not.toBeNull(); expect(f.engine.runtime(ROOT_B)).not.toBeNull();
    expect(await f.vault.pathExists('A/Shared/Restored')).toBe(true);
  });

  it('deleting a mounted top without manager is undone', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await nestedFixture(true, 'editor');
    const cached = await openLocalStore('store-b', f.idb);
    await seedSyncedNote(cached, NOTE_B, 'bravo');
    cached.close();
    vi.mocked(f.api.applyOps).mockImplementation(async (rootId, operations) => ({
      results: operations.map((operation) => ({
        op_id: operation.op_id,
        status: rootId === ROOT_A && operation.type === 'delete' ? 'nested_root' as const : 'ok' as const,
        node: f.nodes.get(rootId)?.find(({ id }) => id === operation.node_id) ?? null,
      })),
    }));
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Shared');
    f.vault.emit({ type: 'delete', path: 'A/Shared', kind: 'folder' });
    f.vault.emit({ type: 'delete', path: 'A/Shared/Note.md', kind: 'file' });
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await delay(40);

    expect(await f.vault.pathExists('A/Shared')).toBe(true);
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    expect(await f.engine.runtime(ROOT_A)!.uploadSnapshot()).toMatchObject({
      blocked: 1, folderPending: false, discardCount: 0,
    });
    expect(f.engine.status().aggregate.state).not.toBe('error');
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    const deletes = vi.mocked(f.api.applyOps).mock.calls.flatMap(([rootId, operations]) =>
      operations.filter(({ type }) => type === 'delete').map((operation) => ({ rootId, operation })));
    expect(deletes).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: REMOTE_FOLDER }) }]);

    vi.mocked(f.api.applyOps).mockClear();
    await f.vault.trash('A/Shared/Note.md');
    f.vault.emit({ type: 'delete', path: 'A/Shared/Note.md', kind: 'file' });
    f.clock.advance(250);
    await waitFor(() => vi.mocked(f.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_B && operations.some(({ type }) => type === 'delete')), 'later nested delete was suppressed');
    expect(vi.mocked(f.api.applyOps).mock.calls.map(([rootId]) => rootId)).toEqual([ROOT_B]);
  });

  it.each(Object.keys(CONTAINER_DELETES))('deleting a folder holding a mounted root without manager is undone (%s)', async (order) => {
    const f = await containerFixture('editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, CONTAINER_DELETES[order]!);
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await parentSettled(f);

    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    expect(deleteOps(f)).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: CONTAINER_A }) }]);
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId === ROOT_B)).toEqual([]);
    expect(action.api.trashRoot).not.toHaveBeenCalled();
    expect(f.engine.status().aggregate.state).not.toBe('error');
  });

  it.each(Object.keys(CONTAINER_DELETES))('owner deleting a mounted folder trashes it as one batch (%s)', async (order) => {
    const f = await containerFixture();
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, CONTAINER_DELETES[order]!);
    f.clock.advance(250);
    await waitFor(() => deleteOps(f).length > 0, 'folder delete did not reach parent root');
    await parentSettled(f);

    expect(deleteOps(f)).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: CONTAINER_A }) }]);
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId === ROOT_B)).toEqual([]);
    expect(action.api.trashRoot).not.toHaveBeenCalled();
    expect(action.api.leave).not.toHaveBeenCalled();
  });

  it('a refused delete reaching several mounts names the first in path order', async () => {
    const f = await containerFixture('editor');
    f.nodes.get(ROOT_A)!.push({ ...nodeView(MOUNT_OTHER, 'Alpha', 'folder'), parent_id: CONTAINER_A,
      mount: { rootId: ROOT_OTHER, kind: 'folder' } });
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, CONTAINER_DELETES['parent first']!);
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await parentSettled(f);

    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Alpha’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    expect(await f.vault.pathExists('A/Container/Alpha')).toBe(true);
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(deleteOps(f)).toHaveLength(1);
  });

  it('a restored nested delete requires Leave consent and only independent bytes count as discarded', async () => {
    const f = await containerFixture('editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    const parent = f.engine.runtime(ROOT_A)!;
    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container']);
    f.clock.advance(250);
    await waitFor(() => deleteOps(f).length === 1, 'folder delete did not reach parent root');
    await parentSettled(f);
    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(await parent.store.unsyncable()).toEqual([]);
    expect(await parent.uploadSnapshot()).toMatchObject({
      folderPending: false, blocked: 1, progressing: 0, discardCount: 0,
    });
    await f.vault.writeText('A/Container/Own.md', 'independent edit');
    expect(await parent.uploadSnapshot()).toMatchObject({
      blocked: 1, progressing: 1, discardCount: 1, notUploaded: 1,
    });
  });

  it('keeps a writable recreation racing a refused mounted delete restore', async () => {
    const f = await containerFixture('editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    const noticeCount = Notice.messages.length;
    const path = 'A/Container/Own.md';
    const process = f.vault.processText.bind(f.vault);
    let raced = false;
    vi.spyOn(f.vault, 'processText').mockImplementation(async (name, transform) => {
      if (name === path && !raced) {
        raced = true;
        await f.vault.writeText(path, 'own text edited');
      }
      await process(name, transform);
    });
    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container']);
    f.clock.advance(250);
    await waitFor(() => Notice.messages.length > noticeCount, 'delete was not refused');
    await parentSettled(f);
    expect(raced).toBe(true);
    expect(await f.vault.readText(path)).toBe('own text edited');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
  });

  it('a refused delete is announced once when its own restore has to be retried', async () => {
    const f = await containerFixture('editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    vi.spyOn(DocManager.prototype, 'restoreSynced').mockRejectedValueOnce(new Error('disk busy'));
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container']);
    f.clock.advance(250);
    await waitFor(() => deleteOps(f).length === 1, 'folder delete did not reach parent root');
    await delay(40);
    expect(Notice.messages.length).toBe(noticeCount);
    await parentTree(f.engine).flush();
    await parentSettled(f);

    expect(deleteOps(f)).toHaveLength(2);
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
  });

  it('a refused delete whose nested restore fails is announced once and never resent', async () => {
    const f = await containerFixture('editor');
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    vi.spyOn(f.engine.runtime(ROOT_B)!, 'restoreDeletedRoot').mockRejectedValue(new Error('Sync engine is not running'));
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await parentSettled(f);
    await parentTree(f.engine).flush().catch(() => undefined);

    expect(deleteOps(f)).toHaveLength(1);
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(f.engine.status().aggregate).toMatchObject({ state: 'error', lastError: 'Sync engine is not running' });
  });

  it.each(['startup first', 'move first'] as const)('a nested restore continues past an entry that fails (%s)', async (order) => {
    const f = await containerFixture('editor');
    const renamed = deferred<void>(), readOldPlacement = deferred<void>();
    const statHeld = deferred<void>(), mounted = deferred<void>();
    const mount = f.engine.mountRoot.bind(f.engine);
    vi.spyOn(f.engine, 'mountRoot').mockImplementation(async (root) => {
      // Establish the first half of the ordering before the engine begins a placement transaction.
      if (root.id === ROOT_B && order === 'startup first') await statHeld.promise;
      await mount(root);
      if (root.id === ROOT_B) mounted.resolve();
    });
    const stat = f.vault.stat.bind(f.vault), rename = f.vault.rename.bind(f.vault), read = f.vault.readText.bind(f.vault);
    let held = false, oldReadFailed = false;
    vi.spyOn(f.vault, 'stat').mockImplementation(async (path) => {
      const result = await stat(path);
      // Hold DocManager's stat/readText pair, after the earlier binary inventory has finished.
      const runtime = f.engine.runtime(ROOT_B) as unknown as { docs: DocManager | null } | null;
      if (order === 'startup first' && runtime?.docs && path === 'B/Note.md' && !held && result !== null) {
        held = true; statHeld.resolve(); await renamed.promise;
      }
      return result;
    });
    vi.spyOn(f.vault, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (order === 'startup first' && from === 'B') { renamed.resolve(); await readOldPlacement.promise; }
    });
    vi.spyOn(f.vault, 'readText').mockImplementation(async (path) => {
      try { return await read(path); }
      catch (error) {
        if (path === 'B/Note.md') oldReadFailed = true;
        throw error;
      }
      finally { if (path === 'B/Note.md' && held) readOldPlacement.resolve(); }
    });
    if (order === 'move first') {
      const start = RootRuntime.prototype.start;
      vi.spyOn(RootRuntime.prototype, 'start').mockImplementation(async function (this: RootRuntime, ...args) {
        if (args[0].vaultId === ROOT_B) await mounted.promise;
        return start.apply(this, args);
      });
    }
    const clean = 'clean nested note';
    f.nodes.get(ROOT_B)!.push(nodeView(NOTE_CLEAN, 'Clean.md', 'note', await hash(clean)));
    const seeded = await openLocalStore('store-b', f.idb);
    await seeded.mutate({ putNodes: [localNode(NOTE_CLEAN, 'Clean.md', 'note', await hash(clean), clean.length)] });
    await seedSyncedNote(seeded, NOTE_CLEAN, clean);
    const updatesBefore = await seeded.updates(NOTE_B);
    seeded.close();
    await f.vault.writeText('B/Clean.md', clean);
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    // Startup must leave the durable copy intact and send no tree operation for the moved root.
    // Attachment readiness does not join DocManager startup. Finish that phase before the separate user delete.
    await Promise.all([ROOT_A, ROOT_B].map((rootId) =>
      (f.engine.runtime(rootId) as unknown as { docs: { startup: Promise<void> } }).docs.startup));
    expect(held).toBe(order === 'startup first');
    expect(oldReadFailed).toBe(order === 'startup first');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId === ROOT_B)).toEqual([]);
    expect(await f.engine.runtime(ROOT_B)!.store.updates(NOTE_B)).toEqual(updatesBefore);
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    const restoreSynced = DocManager.prototype.restoreSynced;
    let failed: string | null = null;
    vi.spyOn(DocManager.prototype, 'restoreSynced').mockImplementation(async function (this: DocManager, nodeId: string) {
      if (failed === null && (nodeId === NOTE_B || nodeId === NOTE_CLEAN)) {
        failed = nodeId;
        throw new Error('disk busy');
      }
      return restoreSynced.call(this, nodeId);
    });
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await parentTree(f.engine).flush();

    expect(failed).not.toBeNull();
    if (failed === NOTE_B) expect(await f.vault.readText('A/Container/Shared/Clean.md')).toBe(clean);
    else expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(deleteOps(f)).toHaveLength(1);
    expect(f.engine.status().aggregate).toMatchObject({ state: 'error', lastError: 'disk busy' });
  });

  it('surfaces a file occupying an empty mounted folder during restoration', async () => {
    const f = await nestedFixture(false, 'editor');
    f.nodes.set(ROOT_B, []);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const path = 'A/Shared';
    expect(f.engine.mountedPath(ROOT_B)).toBe(path);
    expect(await f.engine.runtime(ROOT_B)!.store.nodes()).toEqual([]);
    await f.vault.trash(path);
    await f.vault.writeText(path, 'user bytes');

    await f.engine.restoreRoot(ROOT_A);
    expect(f.engine.status().aggregate).toMatchObject({
      state: 'error', lastError: `Expected a folder at vault path: ${path}`,
    });
    expect(await f.vault.readText(path)).toBe('user bytes');
  });

  it('a refused delete brings back an empty mount nested inside the mounted root', async () => {
    const f = await containerFixture('editor');
    f.nodes.get(ROOT_B)!.push({ ...nodeView(MOUNT_OTHER, 'Inner', 'folder'), mount: { rootId: ROOT_OTHER, kind: 'folder' } });
    f.nodes.set(ROOT_OTHER, []);
    const inner: RootInfo = { id: ROOT_OTHER, name: 'Inner', kind: 'folder', role: 'editor', ownerName: 'Owner',
      parent: { rootId: ROOT_B, mountNodeId: MOUNT_OTHER }, leadRootId: null };
    f.api.listRoots = async () => [f.outer, f.nested, inner];
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    await vi.waitFor(() => expect(f.engine.runtime(ROOT_OTHER)).not.toBeNull());
    expect(f.engine.rootRecord(ROOT_OTHER)).toMatchObject({ path: 'A/Container/Shared/Inner' });
    expect(await f.vault.pathExists('A/Container/Shared/Inner')).toBe(true);
    f.engine.setRootActions(actionFixture(f, async () => null).actions);
    const noticeCount = Notice.messages.length;

    await f.vault.trash('A/Container');
    emitDeletes(f.vault, ['A/Container', 'A/Container/Shared/Inner']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(Notice.messages.length).toBe(noticeCount + 1));
    await parentSettled(f);

    expect(await f.vault.pathExists('A/Container/Shared/Inner')).toBe(true);
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId !== ROOT_A)).toEqual([]);
  });

  it.each(['owner', 'editor'] as const)(
    'deleting a folder holding a placed root with a mount runs that root\'s top delete (%s)', async (role) => {
    const f = await placedNestedFixture('X', role);
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'X/A/Shared' });
    const prompt = vi.fn(async () => null);
    const action = actionFixture(f, prompt);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('X');
    emitDeletes(f.vault, ['X', 'X/A', 'X/A/Note.md', 'X/A/Shared', 'X/A/Shared/Note.md']);
    f.clock.advance(250);
    if (role === 'owner') {
      await vi.waitFor(() => expect(action.api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT_A));
      expect(prompt).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect(await f.vault.pathExists('X/A/Shared/Note.md')).toBe(true));
      expect(await f.vault.readText('X/A/Shared/Note.md')).toBe('bravo');
      expect(action.api.trashRoot).not.toHaveBeenCalled();
    }
    await delay(40);

    expect(deleteOps(f)).toEqual([]);
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId === ROOT_B)).toEqual([]);
    expect(action.api.leave).not.toHaveBeenCalled();
  });

  it('deleting a whole-vault folder holding a standalone root with a mount runs that root\'s top delete', async () => {
    const f = await placedNestedFixture('Projects', 'owner', true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.runtime(ROOT_W)).not.toBeNull();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'Projects/A/Shared' });
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('Projects');
    emitDeletes(f.vault, ['Projects', 'Projects/A', 'Projects/A/Note.md', 'Projects/A/Shared', 'Projects/A/Shared/Note.md']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(action.api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT_A));
    await delay(40);

    expect(deleteOps(f).filter(({ rootId }) => rootId !== ROOT_W)).toEqual([]);
    expect(vi.mocked(f.api.applyOps).mock.calls.filter(([rootId]) => rootId === ROOT_B)).toEqual([]);
  });

  it('moving back a deleted parent top brings back its mounted root\'s files', async () => {
    const f = await placedNestedFixture('', 'editor');
    const cached = await openLocalStore('store-a', f.idb);
    await seedSyncedNote(cached, NOTE_A, 'alpha');
    cached.close();
    await f.engine.startAll(); await f.engine.rootsSettled();
    const prompt = vi.fn(async () => 'move-back');
    const action = actionFixture(f, prompt);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('A');
    emitDeletes(f.vault, ['A', 'A/Note.md', 'A/Shared', 'A/Shared/Note.md']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(true));
    await delay(40);

    expect(await f.vault.readText('A/Note.md')).toBe('alpha');
    expect(await f.vault.readText('A/Shared/Note.md')).toBe('bravo');
    expect(deleteOps(f)).toEqual([]);
    expect(action.api.leave).not.toHaveBeenCalled();
  });

  it('a mounted top deletion with a ready child and offline parent cannot start a resume replay loop', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const parent = f.engine.runtime(ROOT_A)!;
    const child = f.engine.runtime(ROOT_B)!;
    vi.spyOn(f.api, 'capabilities').mockRejectedValue(new SyncApiError('network', 'offline'));
    await expect(parent.start(rootBinding(ROOT_A, 'A'), new AbortController().signal)).rejects.toThrow('offline');
    expect(parent.canHandleChanges()).toBe(false);
    expect(child.canHandleChanges()).toBe(true);
    const delivered = vi.spyOn(parent, 'handleChange');
    await f.vault.trash('A/Shared');
    f.vault.emit({ type: 'delete', path: 'A/Shared', kind: 'folder' });
    f.clock.advance(250);
    const routing = f.engine as unknown as { changeTail: Promise<void>; arrivals: Map<unknown, number> };
    await routing.changeTail;
    await waitFor(() => routing.arrivals.size === 0, 'mounted delete did not settle');
    expect(delivered).toHaveBeenCalledOnce();
    expect(delivered.mock.calls[0]![0]).toEqual({ type: 'delete', path: 'Shared', kind: 'folder' });
    expect(await f.registry.deferredVaultChanges()).toEqual([]);
    await f.engine.onResume();
    expect(delivered).toHaveBeenCalledOnce();
    expect(deleteOps(f)).toEqual([]);
  });

  it('a pending adoption attributes a deferred rename then delete to the child alone', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const adoption = { rootId: ROOT_B, fromRootId: ROOT_A, mountNodeId: REMOTE_FOLDER,
      kind: 'folder', step: 'copied' } as const;
    await f.registry.beginAdoption(adoption);
    await f.vault.trash('A/Shared/Note.md');
    await f.registry.deferVaultChanges([
      { type: 'rename', oldPath: 'A/Shared/Note.md', path: 'A/Shared/B.md', kind: 'file' },
      { type: 'delete', path: 'A/Shared/B.md', kind: 'file' },
    ], true);
    const deferred = await f.registry.deferredVaultChanges();
    expect(await f.engine.runtime(ROOT_B)!.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_B, path: 'B.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
    expect((await f.engine.runtime(ROOT_A)!.uploadSnapshot()).entries).toEqual([]);
    expect(await f.registry.deferredVaultChanges()).toEqual(deferred);
    expect(await f.registry.pendingAdoptions()).toEqual([adoption]);
    expect(deleteOps(f)).toEqual([]);

    // Replay can retire an absent rename destination before handling the delete.
    await f.registry.completeVaultChange(deferred[0]!.id);
    const child = f.engine.runtime(ROOT_B)!;
    expect(await child.uploadSnapshot()).toMatchObject({
      entries: [{ nodeId: NOTE_B, path: 'B.md', state: 'pending' }], notUploaded: 1, discardCount: 1,
    });
    await child.store.mutate({ deleteNodeIds: [NOTE_B] });
    await f.registry.completeVaultChange(deferred[1]!.id);
    expect((await child.uploadSnapshot()).entries).toEqual([]);
  });

  it('owner deleting a mounted top sends one parent delete', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('A/Shared');
    f.vault.emit({ type: 'delete', path: 'A/Shared', kind: 'folder' });
    f.vault.emit({ type: 'delete', path: 'A/Shared/Note.md', kind: 'file' });
    f.clock.advance(250);
    await waitFor(() => vi.mocked(f.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete')), 'mounted delete did not reach parent root');

    const deletes = vi.mocked(f.api.applyOps).mock.calls.flatMap(([rootId, operations]) =>
      operations.filter(({ type }) => type === 'delete').map((operation) => ({ rootId, operation })));
    expect(deletes).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: REMOTE_FOLDER }) }]);
    expect(action.api.trashRoot).not.toHaveBeenCalled();
  });

  it('deleting one item inside a mounted root stays inside that root', async () => {
    const f = await nestedFixture(true);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => null);
    f.engine.setRootActions(action.actions);

    await f.vault.trash('A/Shared/Note.md');
    f.vault.emit({ type: 'delete', path: 'A/Shared/Note.md', kind: 'file' });
    f.clock.advance(250);
    await waitFor(() => vi.mocked(f.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_B && operations.some(({ type }) => type === 'delete')), 'nested delete did not reach its root');

    const deletes = vi.mocked(f.api.applyOps).mock.calls.flatMap(([rootId, operations]) =>
      operations.filter(({ type }) => type === 'delete').map((operation) => ({ rootId, operation })));
    expect(deletes).toEqual([{ rootId: ROOT_B, operation: expect.objectContaining({ node_id: NOTE_B }) }]);
    expect(action.api.trashRoot).not.toHaveBeenCalled();
  });

  it('make local over a mount follows the delete ruling', async () => {
    const f = await containerFixture();
    const bytes = new TextEncoder().encode('asset bytes');
    const content = { version_id: VERSION_A, sha256: await sha256Bytes(bytes), size: bytes.length, seq: 1 };
    f.nodes.get(ROOT_A)!.push({ ...nodeView(FILE_A, 'asset.bin', 'file', null, content), parent_id: CONTAINER_A });
    const store = await openLocalStore('store-a', f.idb);
    await store.mutate({ putNodes: [{ ...localNode(FILE_A, 'Container/asset.bin', 'file', content.sha256, bytes.length),
      name: 'asset.bin', parentId: CONTAINER_A, contentVersionId: VERSION_A, contentSize: bytes.length, contentSeq: 1 }] });
    store.close();
    await f.vault.writeBinary('A/Container/asset.bin', bytes);
    f.api.downloadRange = vi.fn(async () => bytes);
    refuseParentDeletes(f);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'make-local');
    f.engine.setRootActions(action.actions);
    const noticeCount = Notice.messages.length;
    const downloads = vi.spyOn(FileManager.prototype, 'download');
    const writeBacks = vi.spyOn(DocManager.prototype, 'restoreSynced');
    f.vault.calls.length = 0;

    await action.actions.makeLocal(ROOT_A, 'Container');

    expect(await f.registry.localItems(ROOT_A)).not.toContain('Container');
    expect(await f.registry.pendingLocalItems()).toEqual([]);
    expect(await f.registry.localPaths()).not.toContain('A/Container');
    expect(await f.vault.readText('A/Container/Own.md')).toBe('own text');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(f.vault.binary('A/Container/asset.bin')).toEqual(bytes);
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
    expect(deleteOps(f)).toEqual([{ rootId: ROOT_A, operation: expect.objectContaining({ node_id: CONTAINER_A }) }]);
    expect(downloads).not.toHaveBeenCalled();
    expect(writeBacks).not.toHaveBeenCalled();
    expect(f.vault.calls.filter(({ method }) => ['writeText', 'writeBinary', 'processText', 'createEmptyFile']
      .includes(method))).toEqual([]);
  });

  it('late make local refusal rolls back its completed boundary', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await nestedFixture(true);
    f.mount.parent_id = CONTAINER_A;
    f.nodes.get(ROOT_A)!.unshift(nodeView(CONTAINER_A, 'Container', 'folder'));
    const cached = await openLocalStore('store-b', f.idb);
    const downloaded = new Y.Doc();
    downloaded.getText('content').insert(0, 'bravo');
    await cached.appendUpdate(NOTE_B, Y.encodeStateAsUpdate(downloaded));
    downloaded.destroy(); cached.close();
    let offline = true;
    vi.mocked(f.api.applyOps).mockImplementation(async (rootId, operations) => {
      if (offline && rootId === ROOT_A && operations.some(({ type }) => type === 'delete')) {
        offline = false;
        throw new Error('offline');
      }
      return { results: operations.map((operation) => ({
        op_id: operation.op_id,
        status: rootId === ROOT_A && operation.type === 'delete' ? 'nested_root' as const : 'ok' as const,
        node: f.nodes.get(rootId)?.find(({ id }) => id === operation.node_id) ?? null,
      })) };
    });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const action = actionFixture(f, async () => 'make-local');
    f.engine.setRootActions(action.actions);
    const noticeCount = Notice.messages.length;

    await action.actions.makeLocal(ROOT_A, 'Container');
    expect(await f.registry.localItems(ROOT_A)).toContain('Container');
    expect(await f.registry.pendingLocalItems()).toEqual([]);

    await f.engine.forgetSubtree(ROOT_A, 'Container');

    expect(await f.registry.localItems(ROOT_A)).not.toContain('Container');
    expect(await f.registry.pendingLocalItems()).toEqual([]);
    expect(await f.registry.localPaths()).not.toContain('A/Container');
    expect(await f.vault.readText('A/Container/Shared/Note.md')).toBe('bravo');
    expect(Notice.messages.slice(noticeCount)).toEqual([
      '‘Shared’ has its own sharing. Only its owner or a manager can delete it.',
    ]);
  });

  it('other device permanently removes the shared mount including unsynced nested edits', async () => {
    const f = await containerFixture('editor');
    const clean = 'clean nested note';
    f.nodes.get(ROOT_B)!.push(nodeView(NOTE_CLEAN, 'Clean.md', 'note', await hash(clean)));
    const seeded = await openLocalStore('store-b', f.idb);
    await seeded.mutate({ putNodes: [localNode(NOTE_CLEAN, 'Clean.md', 'note', await hash(clean), clean.length)] });
    seeded.close();
    await f.vault.writeText('B/Clean.md', clean);
    await f.engine.startAll(); await f.engine.rootsSettled();
    const nested = f.engine.runtime(ROOT_B)!;
    const pending = new Y.Doc(); pending.getText('content').insert(0, 'unsynced nested edit');
    await nested.store.appendUpdate(NOTE_B, Y.encodeStateAsUpdate(pending)); pending.destroy();
    await f.vault.writeText('A/Container/Shared/Note.md', 'unsynced nested edit');
    // Someone else's allowed delete of Container: R stays and loses the folder, N's grant ends with it.
    f.api.listRoots = async () => [f.outer];
    f.nodes.set(ROOT_A, f.nodes.get(ROOT_A)!.filter(({ id }) => id === NOTE_A));
    f.vault.calls.length = 0;

    await Promise.all([
      parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: CONTAINER_A, node: null }]),
      f.engine.stopRoot(ROOT_B, 'removed'),
    ]);

    expect(await f.vault.pathExists('A/Container/Shared')).toBe(false);
    const trashed = f.vault.calls.flatMap((call) => call.method === 'trash' ? [call.path] : []);
    expect(trashed.filter((path) => path.includes('Shared'))).toEqual([]);
    expect(trashed).toEqual([]);
    expect(f.vault.calls).toContainEqual({ method: 'removePermanent', path: 'A/Container/Own.md', kind: 'file' });
    expect(await f.vault.pathExists('A/Container/Shared/Clean.md')).toBe(false);
    expect(f.engine.runtime(ROOT_A)).not.toBeNull();
    expect(f.engine.runtime(ROOT_B)).toBeNull();
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it.each(['owner', 'editor'] as const)('a mounted shared subtree deleted under a visible parent is permanent and silent unless owned (%s)', async (role) => {
    const f = await nestedFixture(true, role);
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)!.mount).toEqual({ parentRootId: ROOT_A, mountNodeId: REMOTE_FOLDER });
    const notices = Notice.messages.length;
    // The owner's delete trashes the mount with its nested root; the outer folder stays visible.
    f.api.listRoots = async () => [f.outer];
    f.nodes.set(ROOT_A, f.nodes.get(ROOT_A)!.filter(({ id }) => id !== REMOTE_FOLDER));

    await Promise.all([
      parentTree(f.engine).applyRemote([{ seq: 1, kind: 'node.removed', node_id: REMOTE_FOLDER, node: null }]),
      f.engine.stopRoot(ROOT_B, 'removed'),
    ]);

    expect(f.engine.runtime(ROOT_B)).toBeNull();
    expect(f.engine.runtime(ROOT_A)).not.toBeNull();
    expect(await f.vault.pathExists('A/Shared/Note.md')).toBe(false);
    expect(f.vault.calls.some((c) => c.method === 'trash' && c.path === 'A/Shared/Note.md')).toBe(role === 'owner');
    expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.path === 'A/Shared/Note.md')).toBe(role !== 'owner');
    expect(Notice.messages.slice(notices)).toEqual([]);
  });

  it.each(['owner', 'editor'] as const)('a mounted delete uses the visible parent policy over stale child metadata (%s)', async (role) => {
    const f = await nestedFixture(true, role === 'owner' ? 'editor' : 'owner');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const start = Notice.messages.length;
    f.api.listRoots = async () => [{ ...f.outer, role }];
    await f.engine.stopRoot(ROOT_B, 'removed');
    expect(f.vault.calls.some((c) => c.method === 'trash' && c.path === 'A/Shared/Note.md')).toBe(role === 'owner');
    expect(f.vault.calls.some((c) => c.method === 'removePermanent' && c.path === 'A/Shared/Note.md')).toBe(role !== 'owner');
    expect(Notice.messages.slice(start)).toEqual([]);
  });

  it('a direct-only grantee is told once when the owner deletes the shared sub-folder', async () => {
    const f = await nestedFixture(true, 'editor');
    // Only the sub-folder was shared with this person, so the server reports it without a parent.
    await f.registry.deleteRoot(ROOT_A);
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)!.mount).toBeUndefined();
    const name = f.engine.rootRecord(ROOT_B)!.name;
    const notices = Notice.messages.length;
    f.api.listRoots = async () => [];

    await Promise.all([f.engine.runtime(ROOT_B)!.checkAccess('kick'), f.engine.stopRoot(ROOT_B, 'removed')]);
    await vi.waitFor(() => expect(f.engine.runtime(ROOT_B)).toBeNull());

    expect(await f.vault.pathExists('B/Note.md')).toBe(false);
    expect(Notice.messages.slice(notices)).toEqual([`Owner stopped sharing ${name} with you`]);
  });

  it('standalone nested top delete is still Leave', async () => {
    const f = await nestedFixture(true, 'editor');
    // Only the nested root is held here, so the server reports it without a parent.
    await f.registry.deleteRoot(ROOT_A);
    f.api.listRoots = async () => [{ ...f.nested, parent: null }];
    await f.engine.startAll(); await f.engine.rootsSettled();
    expect(f.engine.rootRecord(ROOT_B)).toMatchObject({ path: 'B' });
    expect(f.engine.rootRecord(ROOT_B)!.mount).toBeUndefined();
    const prompt = vi.fn(async () => 'leave');
    const action = actionFixture(f, prompt);
    action.api.leave.mockImplementationOnce(async () => {
      f.api.listRoots = async () => [];
      return undefined;
    });
    f.engine.setRootActions(action.actions);

    await f.vault.trash('B');
    emitDeletes(f.vault, ['B', 'B/Note.md']);
    f.clock.advance(250);
    await vi.waitFor(() => expect(f.engine.runtime(ROOT_B)).toBeNull());

    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({
      actions: [{ id: 'leave', label: 'Leave', warning: true }, { id: 'move-back', label: 'Move back' }],
    }));
    expect(action.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT_B);
    expect(action.api.trashRoot).not.toHaveBeenCalled();
    expect(f.api.applyOps).not.toHaveBeenCalled();
  });

  it('rolls back a runtime-viewer include while another root recovers, preserving local bytes', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await twoRootFixture();
    for (const [id, path] of [[ROOT_A, 'A'], [ROOT_B, 'B']] as const) {
      await f.registry.addLocalItem(id, 'Private');
      await f.registry.completeLocalItem(id, 'Private');
      await f.vault.writeText(`${path}/Private/Note.md`, `${path} private bytes`);
    }
    await f.engine.startAll();
    await f.engine.rootsSettled();
    for (const id of [ROOT_A, ROOT_B]) await f.registry.beginInclude(id, 'Private');
    await f.engine.refreshPlacements();
    f.engine.runtime(ROOT_A)!.roleGate!.setRole('viewer');
    vi.mocked(f.api.applyOps).mockRejectedValue(new Error('offline'));
    const { actions } = actionFixture(f, async () => null);
    const before = await f.vault.readBinary('A/Private/Note.md');
    try {
      await actions.retryPending();
      expect(await f.registry.pendingLocalItems()).toEqual([]);
      expect(await f.registry.localItems(ROOT_A)).toEqual(['Private']);
      expect(await f.registry.localPaths()).toContain('A/Private');
      expect(f.engine.rootForPath('A/Private/Note.md')).toBeNull();
      expect(await f.vault.readBinary('A/Private/Note.md')).toEqual(before);
      expect(await f.engine.runtime(ROOT_A)!.store.queued()).toEqual([]);
      expect(await f.engine.runtime(ROOT_B)!.store.queued()).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'create', name: 'Private' }),
        expect.objectContaining({ type: 'create', name: 'Note.md' }),
      ]));
    } finally { actions.stop(); }
  });

  it.each([['account', 'A'], ['service', 'A'], ['account', 'A/Private'], ['service', 'A/Private']] as const)(
    'an interrupted include stays reserved after a %s switch to a root at %s', async (switching, placement) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const idb = new IDBFactory();
    const scope = { serviceUrl: SERVICE_URL, userId: USER_ID };
    const nextScope = switching === 'account' ? { ...scope, userId: '6'.repeat(32) }
      : { ...scope, serviceUrl: 'https://other-service.test/' };
    const registry = await openRegistry('include-switch', idb, scope);
    const otherRegistry = await openRegistry('include-switch', idb, nextScope);
    registries.push(registry, otherRegistry);
    const vault = new MemoryVault({ 'A/Private/secret.bin': 'private bytes', 'A/Private/Note.md': 'private note' });
    const api = apiFixture(new Map([[ROOT_A, []], [ROOT_B, []]]));
    vi.mocked(api.applyOps).mockRejectedValue(new Error('offline'));
    const first = engineFixture({ idb, registry, vault, api, scope });
    await registry.putRoot(first.engine.createRootRecord({
      id: ROOT_A, name: 'A', kind: 'folder', role: 'owner', ownerName: '', parent: null, leadRootId: null,
    }, 'A'));
    await registry.addLocalItem(ROOT_A, 'Private');
    await registry.completeLocalItem(ROOT_A, 'Private');
    await first.engine.startAll();
    await first.engine.rootsSettled();
    const runtime = first.engine.runtime(ROOT_A)!;
    const handle = runtime.handleChange.bind(runtime);
    vi.spyOn(runtime, 'handleChange').mockImplementationOnce(async (change) => {
      await handle(change);
      throw new Error('interrupted');
    });
    const { actions } = actionFixture(first, async () => null);
    await expect(actions.includeLocalItem(ROOT_A, 'Private')).rejects.toThrow('interrupted');
    actions.stop();
    await first.engine.stop();

    const otherApi = apiFixture(new Map([[ROOT_B, []]]));
    const second = engineFixture({ idb, registry: otherRegistry, vault, api: otherApi, scope: nextScope });
    await otherRegistry.putRoot(second.engine.createRootRecord({
      id: ROOT_B, name: 'A', kind: 'folder', role: 'owner', ownerName: '', parent: null, leadRootId: null,
    }, placement));
    await second.engine.startAll();
    await second.engine.rootsSettled();
    expect(second.engine.rootForPath('A/Private/secret.bin') === null).toBe(true);
    expect(second.engine.rootForPath('A/Private/Note.md') === null).toBe(true);
    expect(await otherRegistry.localPaths()).toContain('A/Private');
    expect(await otherRegistry.pendingLocalItems()).toEqual([]);
    expect(await second.engine.runtime(ROOT_B)!.store.nodes()).toEqual([]);
    expect(otherApi.applyOps).not.toHaveBeenCalled();
    expect(otherApi.startUpload).not.toHaveBeenCalled();
    expect(await vault.readText('A/Private/secret.bin')).toBe('private bytes');
  });

  it.each(['item', 'ancestor'] as const)('an in-flight include follows its %s rename', async (rename) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await twoRootFixture();
    await f.registry.addLocalItem(ROOT_A, 'Private');
    await f.registry.completeLocalItem(ROOT_A, 'Private');
    await f.vault.createFolder('A/Private');
    await f.vault.writeText('A/Private/Note.md', 'private bytes');
    await f.engine.startAll();
    await f.engine.rootsSettled();
    vi.mocked(f.api.applyOps).mockRejectedValue(new Error('offline'));
    const runtime = f.engine.runtime(ROOT_A)!;
    const handle = runtime.handleChange.bind(runtime);
    const entered = deferred<void>();
    const gate = deferred<void>();
    vi.spyOn(runtime, 'handleChange').mockImplementationOnce(async (change) => {
      await handle(change);
      entered.resolve();
      await gate.promise;
    });
    const { actions } = actionFixture(f, async () => null);
    const including = actions.includeLocalItem(ROOT_A, 'Private');
    void including.catch(() => undefined);
    await entered.promise;
    const from = rename === 'item' ? 'A/Private' : 'A';
    const to = rename === 'item' ? 'A/Renamed' : 'Moved';
    const rel = rename === 'item' ? 'Renamed' : 'Private';
    const path = rename === 'item' ? to : `${to}/Private`;
    await f.vault.rename(from, to);
    f.vault.emit({ type: 'rename', oldPath: from, path: to, kind: 'folder' });
    await (f.engine as unknown as { changeTail: Promise<void> }).changeTail;
    gate.resolve();
    try {
      await including;
      expect(await f.registry.pendingLocalItems()).toEqual([]);
      expect(await f.registry.localPaths()).not.toContain(path);
      expect((await runtime.store.nodes()).map(({ path }) => path)).toContain(`${rel}/Note.md`);
      expect(await f.vault.readText(`${path}/Note.md`)).toBe('private bytes');
    } finally { actions.stop(); }
  });

  it('includeLocalSubtree queues creates parent-first and skips tracked paths', async () => {
    const f = await twoRootFixture();
    await f.registry.addLocalItem(ROOT_A, 'Private');
    await f.registry.completeLocalItem(ROOT_A, 'Private');
    await f.vault.createFolder('A/Private');
    await f.vault.createFolder('A/Private/Deep');
    await f.vault.createFolder('A/Private/Z');
    await f.vault.writeText('A/Private/Deep/Note.md', 'private bytes');
    await f.vault.writeText('A/Private/Tracked.md', 'tracked');
    await f.engine.startAll();
    await f.vault.writeText('A/PrivateElsewhere.md', 'outside');
    expect(f.engine.localItemForPath('A/private')).toEqual({ rootId: ROOT_A, rel: 'Private' });
    expect(f.engine.localItemForPath('A/Private/Deep')).toBeNull();
    const runtime = f.engine.runtime(ROOT_A)!;
    vi.spyOn(runtime, 'nodeIdForPath').mockImplementation(async (path) => path === 'Private/Tracked.md' ? NOTE_KEEP : null);
    const entered = deferred<void>();
    const gate = deferred<void>();
    const changes = vi.spyOn(runtime, 'handleChange').mockImplementation(async (change) => {
      expect(f.engine.rootForPath(`A/${change.path}`)).toBe(runtime);
      if (change.path === 'Private/Deep/Note.md') { entered.resolve(); await gate.promise; }
    });
    await f.registry.beginInclude(ROOT_A, 'Private');
    let finished = false;
    const including = f.engine.includeLocalSubtree(ROOT_A, 'Private').then(() => { finished = true; });
    await entered.promise;
    await delay(10);
    expect(finished).toBe(false);
    expect(changes.mock.calls.map(([change]) => change)).toEqual([
      { type: 'create', path: 'Private', kind: 'folder' },
      { type: 'create', path: 'Private/Deep', kind: 'folder' },
      { type: 'create', path: 'Private/Z', kind: 'folder' },
      { type: 'create', path: 'Private/Deep/Note.md', kind: 'file' },
    ]);
    gate.resolve();
    await including;
    expect(f.engine.localItemForPath('A/Private')).toBeNull();
    expect(await f.vault.readText('A/Private/Deep/Note.md')).toBe('private bytes');
  });

  it('includeLocalSubtree keeps its record when the root is not running', async () => {
    const f = await twoRootFixture();
    await f.registry.addLocalItem(ROOT_A, 'Private');
    await f.registry.beginInclude(ROOT_A, 'Private');
    await expect(f.engine.includeLocalSubtree(ROOT_A, 'Private')).rejects.toThrow();
    expect(await f.registry.pendingLocalItems()).toContainEqual({ rootId: ROOT_A, rel: 'Private', including: true, includeId: expect.any(String) });
  });

  it('includeLocalSubtree is a no-op for a missing item', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.registry.addLocalItem(ROOT_A, 'Missing');
    await f.registry.completeLocalItem(ROOT_A, 'Missing');
    const changes = vi.spyOn(f.engine.runtime(ROOT_A)!, 'handleChange');
    const { actions } = actionFixture(f, async () => null);
    await actions.includeLocalItem(ROOT_A, 'Missing');
    expect(changes).not.toHaveBeenCalled();
    expect(await f.registry.localItems(ROOT_A)).toEqual([]);
    expect(await f.registry.pendingLocalItems()).toEqual([]);
    actions.stop();
  });

  it.each(['role', 'placement', 'retired'] as const)('include stops before creates when %s changes during the walk', async (change) => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.vault.createFolder('A/Private');
    const runtime = f.engine.runtime(ROOT_A)!;
    const changes = vi.spyOn(runtime, 'handleChange');
    const list = f.vault.list.bind(f.vault);
    vi.spyOn(f.vault, 'list').mockImplementationOnce(async () => {
      const entries = await list();
      if (change === 'role') runtime.roleGate!.setRole('viewer');
      else if (change === 'placement') await f.engine.updatePlacement(ROOT_A, 'Moved');
      else await f.engine.retire();
      return entries;
    });
    await expect(f.engine.includeLocalSubtree(ROOT_A, 'Private')).rejects.toThrow();
    expect(changes).not.toHaveBeenCalled();
  });

  it.each(['people', 'capabilities'] as const)('P3b F21r retiring Add during runtime %s opens no sockets', async (step) => {
    const f = await twoRootFixture();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const token = deferred<void>();
    const bearer = vi.spyOn(f.api, 'getAccessToken').mockImplementation(async () => {
      await token.promise; return 'token';
    });
    const storage = vi.spyOn(f.api, 'storage');
    if (step === 'people') {
      const people = f.api.people;
      f.api.people = async (id) => { entered.resolve(); await gate.promise; return people(id); };
    } else {
      const capabilities = f.api.capabilities;
      f.api.capabilities = async () => { entered.resolve(); await gate.promise; return capabilities(); };
    }
    const { actions } = actionFixture(f, async () => null);
    const adding = actions.addRoots([ROOT_A]);
    void adding.catch(() => undefined);
    await entered.promise;
    let retired = false;
    const retiring = Promise.resolve(f.engine.retire()).then(() => { retired = true; });
    const storageCalls = storage.mock.calls.length;
    await delay(10);
    const retiredBeforeRelease = retired;
    gate.resolve();
    token.resolve();
    try {
      await expect(adding).rejects.toThrow();
      await retiring;
      expect(f.feedSockets).toHaveLength(0);
      expect(f.docSockets).toHaveLength(0);
      expect(bearer).not.toHaveBeenCalled();
      expect(storage).toHaveBeenCalledTimes(storageCalls);
      expect(retiredBeforeRelease).toBe(false);
    } finally { actions.stop(); await adding.catch(() => undefined); }
  });

  it('P3 F23 reusing a stopped folder keeps both conflicting notes and its server identity', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.engine.stopRoot(ROOT_A, 'stop');
    await f.vault.writeText('A/Note.md', 'local changed');
    const { actions, api } = actionFixture(f, async () => `add:${ROOT_A}`);
    f.api.applyOps = vi.fn(async (rootId: string, operations: TreeOp[]) => ({ results: operations.map((op) => {
      const node = nodeView(op.node_id, op.name!, op.kind!);
      f.nodes.set(rootId, [...f.nodes.get(rootId)!, node]);
      return { op_id: op.op_id, status: 'ok' as const, node };
    }) }));
    vi.spyOn(DocManager.prototype, 'upload').mockResolvedValue(undefined);
    vi.spyOn(DocManager.prototype, 'attach').mockImplementation(async (id) => {
      if (id === NOTE_A) await f.vault.writeText('A/Note.md', 'alpha');
      return new Y.Doc();
    });
    vi.spyOn(DocManager.prototype, 'noteChangedRemotely').mockImplementation(async (ids) => {
      if (ids.includes(NOTE_A)) await f.vault.writeText('A/Note.md', 'alpha');
    });
    try {
      const added = await actions.makeAkashic('A', 'folder');
      expect(added?.rootId).toBe(ROOT_A);
      expect(api.createRoot).not.toHaveBeenCalled();
      expect(await f.registry.stopped(ROOT_A)).toBe(false);
      expect(await f.vault.readText('A/Note.md')).toBe('alpha');
      const copies = (await f.vault.list()).filter(({ path }) => path.startsWith('A/') && path !== 'A/Note.md');
      expect(await Promise.all(copies.filter(({ kind }) => kind === 'file').map(({ path }) => f.vault.readText(path))))
        .toContain('local changed');
      expect(await f.engine.nodeIdForPath('A/Note.md')).toBe(NOTE_A);
    } finally { actions.stop(); }
  });

  it.each(['storage', 'index', 'open'] as const)('P3 F21 retirement during root %s preparation prevents runtime resurrection', async (step) => {
    const f = await twoRootFixture();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const root = f.engine.createRootRecord({ id: '9'.repeat(32), name: 'Late',
      role: 'owner', ownerName: '', kind: 'folder', parent: null, leadRootId: null }, 'Late');
    if (step === 'storage') {
      const put = f.registry.putRoot.bind(f.registry);
      vi.spyOn(f.registry, 'putRoot').mockImplementation(async (record) => {
        await put(record); entered.resolve(); await gate.promise;
      });
    } else if (step === 'index') {
      const paths = f.registry.localPaths.bind(f.registry);
      vi.spyOn(f.registry, 'localPaths').mockImplementation(async () => { entered.resolve(); await gate.promise; return paths(); });
    } else {
      const open = (f.engine as unknown as { openStore(name: string): Promise<LocalStore> }).openStore;
      Object.assign(f.engine, { openStore: async (name: string) => { entered.resolve(); await gate.promise; return open(name); } });
    }
    const starting = f.engine.startRoot(root);
    await entered.promise;
    const stopping = f.engine.stop();
    gate.resolve();
    await expect(starting).rejects.toThrow('retired');
    await stopping;
    expect(f.engine.runtime(root.rootId)).toBeNull();
    expect(f.feedSockets).toHaveLength(0);
  });
  it('P3 F21 a retired engine rejects new root starts before storage or listener mutation', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    await f.engine.stop();
    const put = vi.spyOn(f.registry, 'putRoot');
    const listen = vi.spyOn(f.vault, 'onChange');
    await expect(f.engine.startRoot(f.engine.createRootRecord({ id: '9'.repeat(32), name: 'Late',
      role: 'owner', ownerName: '', kind: 'folder', parent: null, leadRootId: null }, 'Late'))).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('P3 F19 concurrent starts reconcile a held placement without replacing its runtime or duplicating bytes', async () => {
    const f = await twoRootFixture();
    await f.engine.startAll();
    const runtime = f.engine.runtime(ROOT_B);
    const record = { ...f.engine.rootRecord(ROOT_B)!, path: 'Shared with me/Alex · B' };
    await Promise.all([f.engine.startRoot(record), f.engine.startRoot(record)]);
    expect(f.engine.runtime(ROOT_B)).toBe(runtime);
    expect(await f.vault.pathExists('B/Note.md')).toBe(false);
    expect(await f.vault.readText('Shared with me/Alex · B/Note.md')).toBe('bravo');
  });

  it('P2c F14r applies other account removals and additions while uncached file identity is pending', async () => {
    const fixture = await fileRootFixture();
    const store = await openLocalStore('store-a', fixture.idb);
    await store.mutate({ deleteNodeIds: [NOTE_A] });
    store.close();
    const identity = deferred<{ seq: number; nodes: NodeView[] }>();
    const entered = deferred<void>();
    const getTree = fixture.api.getTree;
    fixture.api.getTree = vi.fn((id) => {
      if (id === ROOT_A) { entered.resolve(); return identity.promise; }
      return getTree(id);
    });
    fixture.api.listRoots = async () => fixture.visibleRoots.filter(({ id }) => id !== ROOT_B);
    const addedId = '5'.repeat(32);
    const account = new AccountSync(fixture.engine, fixture.registry, {
      getAccountFeed: async (after) => ({ events: after === 0 ? [
        { seq: 1, kind: 'root.removed', rootId: ROOT_B, root: null, placement: null },
        { seq: 2, kind: 'root.added', rootId: addedId, placement: 'New',
          root: {
            id: addedId, name: 'New', kind: 'folder', role: 'owner', ownerName: '',
            parent: null, leadRootId: null,
          } },
      ] : [], cursor: 2, reset: false }),
      listRoots: async () => [], listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), fixture.clock);
    let reconciliation = Promise.resolve();
    const starting = fixture.engine.startAll(() => { reconciliation = account.start(); });
    try {
      await entered.promise;
      // The held request is deliberately not released until all account assertions finish.
      await vi.waitFor(async () => expect(await fixture.registry.accountCursor()).toBe(2));
      expect(fixture.engine.rootRecord(ROOT_B)).toBeNull();
      expect(fixture.engine.runtime(addedId)).not.toBeNull();
      expect(fixture.engine.rootRecord(addedId)?.path).toBe('New');
    } finally {
      identity.resolve({ seq: 0, nodes: fixture.nodes.get(ROOT_A)! });
      await starting;
      await reconciliation;
      await account.stop();
    }
  });

  it.each(['stop', 'vault-top', 'make-local'] as const)('P2c F17r %s reservations protect bytes from another account and service', async (kind) => {
    const idb = new IDBFactory();
    const scope = { serviceUrl: SERVICE_URL, userId: USER_ID };
    const first = await openRegistry('p2c-vault', idb, scope);
    registries.push(first);
    const vault = new MemoryVault({ 'Team/Private/secret.md': 'private' });
    const api = apiFixture(new Map());
    const record: RootRecord = { rootId: ROOT_A, name: 'Private', kind: 'folder', role: 'owner',
      ownerName: '', path: 'Team/Private', storeName: 'private-store', state: 'active' };
    const own = engineFixture({ idb, registry: first, vault, api });
    let privatePath = 'Team/Private/secret.md';
    let containingPath = 'Team';
    if (kind === 'stop') {
      await first.putRoot(record);
      await own.engine.startAll();
      await own.engine.stopRoot(ROOT_A, 'stop');
    } else if (kind === 'vault-top') {
      await first.reserveLocalPath('Unsynced changes');
      privatePath = 'Unsynced changes/secret.md';
      await vault.rename('Team/Private/secret.md', privatePath);
      containingPath = '';
    } else {
      await first.putRoot({ ...record, path: 'Team' });
      await first.addLocalItem(ROOT_A, 'Private');
      await first.completeLocalItem(ROOT_A, 'Private');
    }
    await own.engine.stop();
    for (const other of [{ ...scope, userId: '6'.repeat(32) }, { ...scope, serviceUrl: 'https://other.test' }]) {
      const registry = await openRegistry('p2c-vault', idb, other);
      registries.push(registry);
      await registry.putRoot({ ...record, rootId: ROOT_B, path: containingPath, storeName: `other-${other.userId}-${other.serviceUrl}` });
      const next = engineFixture({ idb, registry, vault, api, scope: other });
      await next.engine.startAll();
      expect(next.engine.rootForPath(privatePath)).toBeNull();
      const newPath = `${privatePath.slice(0, privatePath.lastIndexOf('/'))}/new.md`;
      await vault.writeText(newPath, 'still private');
      vault.emit({ type: 'create', path: newPath, kind: 'file' });
      await next.engine.stop();
      expect(vi.mocked(api.applyOps).mock.calls.flatMap(([, ops]) => ops)
        .some((op) => op.type === 'create' && ['secret.md', 'new.md'].includes(op.name ?? ''))).toBe(false);
      expect(await vault.readText(privatePath)).toBe('private');
    }
  });

  it.each(['service', 'account'] as const)('P2b F12 rejects a different %s before constructing a runtime or obtaining a feed bearer', async (changed) => {
    const fixture = await twoRootFixture();
    const store = await openLocalStore('store-a', fixture.idb);
    await store.setBinding({ ...rootBinding(ROOT_A, 'A'), ...(changed === 'service'
      ? { serviceUrl: 'https://old-service.test/' } : { userId: '5'.repeat(32) }) });
    store.close();
    const token = vi.spyOn(fixture.api, 'getAccessToken');
    const record = (await fixture.registry.roots())[0]!;
    await expect(fixture.engine.startRoot(record)).rejects.toThrow(changed);
    expect(fixture.engine.runtime(ROOT_A)).toBeNull();
    expect(fixture.feedSockets).toHaveLength(0);
    expect(token).not.toHaveBeenCalled();
  });

  it('P2b F14 failed owned-root startup still reconciles removal and trashes disk edits', async () => {
    const fixture = await twoRootFixture();
    await fixture.registry.deleteRoot(ROOT_B);
    await fixture.vault.writeText('A/Note.md', 'offline owner edit');
    fixture.api.getTree = vi.fn(async () => { throw new SyncApiError('not_found', 'removed'); });
    fixture.api.getFeed = vi.fn(async () => { throw new SyncApiError('not_found', 'removed'); });
    fixture.api.listRoots = async () => [];
    const removal = deferred<void>();
    const account = new AccountSync(fixture.engine, fixture.registry, {
      getAccountFeed: async (after) => {
        await removal.promise;
        return { events: after === 0 ? [{ seq: 1, kind: 'root.removed',
          rootId: ROOT_A, root: null, placement: null }] : [], cursor: 1, reset: false };
      },
      listRoots: async () => [], listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), fixture.clock);
    let reconciliation: Promise<void> = Promise.resolve();
    await expect(fixture.engine.startAll(() => { reconciliation = account.start(); })).rejects.toThrow('removed');
    expect(fixture.engine.status().roots.get(ROOT_A)?.state).toBe('error');
    removal.resolve();
    await reconciliation;
    expect(await fixture.registry.accountCursor()).toBe(1);
    expect(fixture.engine.rootRecord(ROOT_A)).toBeNull();
    expect(fixture.vault.calls).toContainEqual({ method: 'trash', path: 'A/Note.md' });
    expect(await fixture.vault.pathExists('A/Note.md')).toBe(false);
    await account.stop();
  });

  it('P2b F14 freezes removal received before the local role gate initializes', async () => {
    const fixture = await twoRootFixture();
    await fixture.registry.deleteRoot(ROOT_B);
    await fixture.vault.writeText('A/Note.md', 'early removal edit');
    const people = deferred<{ people: []; invitations: null }>();
    const entered = deferred<void>();
    fixture.api.people = vi.fn(() => { entered.resolve(); return people.promise; });
    const starting = fixture.engine.startAll();
    await entered.promise;
    const runtime = fixture.engine.runtime(ROOT_A)!;
    expect(runtime.roleGate).toBeNull();
    fixture.api.listRoots = async () => [];
    const freeze = vi.spyOn(runtime, 'freezeForCleanup');
    const removing = fixture.engine.stopRoot(ROOT_A, 'removed');
    try {
      await vi.waitFor(() => expect(freeze).toHaveBeenCalled());
    } finally {
      people.resolve({ people: [], invitations: null });
      await starting;
      await removing;
    }
    expect(fixture.vault.calls).toContainEqual({ method: 'trash', path: 'A/Note.md' });
    expect(fixture.engine.rootRecord(ROOT_A)).toBeNull();
  });

  it('P2b F15 stopped selections survive restart and account reset until explicitly added', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await fixture.engine.stopRoot(ROOT_A, 'stop');
    await fixture.engine.stop();
    const restart = engineFixture(fixture);
    await restart.engine.startAll();
    let reset = true;
    const account = new AccountSync(restart.engine, fixture.registry, {
      getAccountFeed: async (after) => ({ events: [], cursor: Math.max(after, 10), reset }),
      listRoots: async () => fixture.visibleRoots, listPlacements: async () => [],
    }, { onAccount: () => () => undefined }, new RootActionCoordinator(), fixture.clock);
    await account.catchUp();
    expect(restart.engine.rootRecord(ROOT_A)).toBeNull();
    expect(await fixture.vault.readText('A/Note.md')).toBe('alpha');
    const { actions } = actionFixture(restart, async () => null);
    await actions.addRoots([ROOT_A]);
    expect(restart.engine.rootRecord(ROOT_A)).not.toBeNull();
    reset = false;
    await account.catchUp();
  });

  it.each(['account first', 'node first'] as const)('P2b F16 file-root rename preserves node identity through edit and restart (%s)', async (order) => {
    const seededFileRoot = async () => {
      const current = await fileRootFixture();
      const store = await openLocalStore('store-a', current.idb);
      const document = new Y.Doc();
      document.getText('content').insert(0, 'alpha');
      const update = Y.encodeStateAsUpdate(document);
      await store.appendUpdate(NOTE_A, update);
      await store.mutate({ putNodes: (await store.nodes()).map((node) => ({ ...node, diskBaseline: update })) });
      document.destroy(); store.close();
      return current;
    };
    const fixture = await seededFileRoot();
    await fixture.engine.startAll();
    const { actions, api } = actionFixture(fixture, async () => null);
    fixture.engine.setRootActions(actions);
    await fixture.vault.rename('Note.md', 'Fresh.md');
    await actions.placementMoved(ROOT_A, 'Fresh.md');
    expect(api.renameRoot).toHaveBeenCalledWith(ROOT_A, 'Fresh.md');
    // The owner can edit before the node feed catches up with root metadata.
    expect(await fixture.engine.nodeIdForPath('Fresh.md')).toBe(NOTE_A);
    await fixture.engine.ingestDisk(NOTE_A, 'edit during rename');
    await fixture.engine.stop();
    // A second device receives the two independent feeds in either order.
    const second = await seededFileRoot();
    await second.engine.startAll();
    const renamed = { ...second.nodes.get(ROOT_A)![0]!, name: 'Fresh.md', revision: 2 };
    const accountRename = () => second.engine.updateRootFromAccount({ id: ROOT_A, name: 'Fresh.md',
      kind: 'file', role: 'owner', ownerName: '', parent: null, leadRootId: null });
    const nodeRename = async () => {
      second.nodes.set(ROOT_A, [renamed]);
      second.api.getFeed = vi.fn(async (id, after): Promise<FeedPage> => ({ events: id === ROOT_A && after < 1 ? [{ seq: 1,
        kind: 'node.upsert', node_id: NOTE_A, node: renamed }] : [], last_seq: id === ROOT_A ? 1 : after, reset: false }));
      await second.engine.onResume();
    };
    if (order === 'account first') { await accountRename(); await nodeRename(); }
    else { await nodeRename(); await accountRename(); }
    expect(await second.engine.nodeIdForPath('Fresh.md')).toBe(NOTE_A);
    expect(await second.stores.get('store-a')!.nodes()).toContainEqual(expect.objectContaining({
      id: NOTE_A, path: 'Fresh.md', name: 'Fresh.md', revision: 2,
    }));
    await second.vault.writeText('Fresh.md', 'second device edit');
    await second.engine.ingestDisk(NOTE_A, 'second device edit');
    const document = new Y.Doc();
    for (const update of await second.stores.get('store-a')!.updates(NOTE_A)) Y.applyUpdate(document, update);
    expect(document.getText('content').toString()).toBe('second device edit');
    document.destroy();
    await second.engine.stop();
    const restart = engineFixture(second);
    await restart.engine.startAll();
    expect(await restart.engine.nodeIdForPath('Fresh.md')).toBe(NOTE_A);
    expect(await second.vault.pathExists('Note.md')).toBe(false);
    expect(await second.vault.readText('Fresh.md')).toBe('second device edit');
  });

  it.each(['note', 'file', 'viewer'] as const)('P2b F17 file-root %s handles access refusals within its placement', async (kind) => {
    const fixture = await fileRootFixture(kind === 'viewer' ? 'viewer' : 'owner');
    if (kind === 'file') {
      fixture.nodes.set(ROOT_A, [nodeView(NOTE_A, 'Note.md', 'file')]);
      const store = await openLocalStore('store-a', fixture.idb);
      await store.mutate({ putNodes: [localNode(NOTE_A, 'Note.md', 'file', null, 5)] });
      store.close();
      fixture.engine.pauseTransfers();
    }
    if (kind === 'viewer') {
      const store = await openLocalStore('store-a', fixture.idb);
      await seedSyncedNote(store, NOTE_A, 'alpha');
      store.close();
    }
    await fixture.engine.startAll();
    const rename = fixture.vault.rename.bind(fixture.vault);
    vi.spyOn(fixture.vault, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      fixture.vault.emit({ type: 'rename', oldPath: from, path: to, kind: 'file' });
    });
    await fixture.vault.writeText('Note.md', 'private unsynced bytes');
    if (kind === 'viewer') {
      fixture.vault.emit({ type: 'modify', path: 'Note.md', kind: 'file' });
      await vi.waitFor(async () => expect(await fixture.vault.readText('Note.md')).toBe('alpha'));
      expect(fixture.engine.rootRecord(ROOT_A)?.path).toBe('Note.md');
      expect(await fixture.vault.pathExists('Unsynced changes')).toBe(false);
      expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
      await fixture.engine.stop();
      return;
    }
    const previous = fixture.api.listRoots!;
    fixture.api.listRoots = async () => (await previous()).filter(({ id }) => id !== ROOT_A);
    await fixture.engine.stopRoot(ROOT_A, 'removed');
    expect(await fixture.vault.pathExists('Unsynced changes')).toBe(false);
    expect(fixture.vault.calls).toContainEqual({ method: 'trash', path: 'Note.md' });
    expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
    fixture.api.listRoots = previous;
    const restored = fixture.engine.createRootRecord({ id: ROOT_A, name: 'Note.md', kind: 'file',
      role: 'owner', ownerName: '', parent: null, leadRootId: null }, 'Note.md');
    await fixture.engine.startRoot(restored);
    expect(fixture.engine.rootRecord(ROOT_A)?.path).toBe('Note.md');
    expect(await fixture.engine.nodeIdForPath('Note.md')).toBe(NOTE_A);
    expect(await fixture.vault.pathExists('Unsynced changes')).toBe(false);
  });

  it('P2b F11r journals routed unfinished work before later pending renames and follows the surviving path', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    const blocked = deferred<void>();
    const handler = vi.spyOn(fixture.engine.runtime(ROOT_A)!, 'handleChange').mockReturnValue(blocked.promise);
    await fixture.vault.writeText('A/New.md', 'new text');
    fixture.vault.emit({ type: 'create', path: 'A/New.md', kind: 'file' });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    await fixture.vault.rename('A/New.md', 'A/Fresh.md');
    fixture.vault.emit({ type: 'rename', oldPath: 'A/New.md', path: 'A/Fresh.md', kind: 'file' });
    await fixture.engine.stop();
    handler.mockRestore();
    blocked.resolve();
    const restart = engineFixture(fixture);
    await restart.engine.startAll();
    await vi.waitFor(async () => expect(await fixture.registry.deferredVaultChanges()).toEqual([]));
    expect(vi.mocked(fixture.api.applyOps).mock.calls.flatMap(([, ops]) => ops)
      .some((op) => op.type === 'create' && op.name === 'Fresh.md')).toBe(true);
    expect(await restart.engine.nodeIdForPath('A/Fresh.md')).not.toBeNull();
  });

  it.each(['vault top', 'ordinary ancestor', 'account placement', 'account rename'] as const)(
    'P2a F7 rebases descendant placements and exclusions durably after %s moves', async (source) => {
      const fixture = await twoRootFixture();
      const ordinary = source === 'ordinary ancestor';
      const from = ordinary ? 'A/Group' : 'A';
      const to = ordinary ? 'A/Archive' : 'Archive';
      await fixture.vault.rename('B', `${from}/Private`);
      const records = await fixture.registry.roots();
      await fixture.registry.putRoot({ ...records.find(({ rootId }) => rootId === ROOT_B)!, path: `${from}/Private` });
      await fixture.vault.writeText(`${from}/Local/secret.pdf`, 'secret');
      await fixture.registry.addLocalItem(ROOT_A, ordinary ? 'Group/Local' : 'Local');
      await fixture.registry.completeLocalItem(ROOT_A, ordinary ? 'Group/Local' : 'Local');
      await fixture.engine.startAll();
      if (source === 'account placement') await fixture.engine.moveRootLocally(ROOT_A, to);
      else if (source === 'account rename') await fixture.engine.updateRootFromAccount({
        id: ROOT_A, name: to, kind: 'folder', role: 'owner', ownerName: 'Owner', parent: null, leadRootId: null,
      });
      else await fixture.vault.renameFolderFromVault(from, to);
      // A subsequent event is the routing barrier: it must see all boundaries together.
      fixture.vault.emit({ type: 'modify', path: `${to}/Local/secret.pdf`, kind: 'file' });
      await fixture.engine.stop();
      expect((await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_B)?.path)
        .toBe(`${to}/Private`);
      const restart = engineFixture(fixture);
      await restart.engine.startAll();
      expect(restart.engine.rootForPath(`${to}/Private/Note.md`)).toBe(restart.engine.runtime(ROOT_B));
      expect(restart.engine.rootForPath(`${to}/Local/secret.pdf`)).toBeNull();
      expect(vi.mocked(fixture.api.applyOps).mock.calls.flatMap(([, ops]) => ops)
        .some((op) => op.name === 'secret.pdf')).toBe(false);
    });

  it('P2a F8 retains local privacy after nested owner root Stop and restart', async () => {
    const base = await twoRootFixture();
    const fixture = { ...base, ...engineFixture({ ...base, deleteStore: async (name) => {
      expect(await base.registry.localPaths()).toContain('A/Private');
      await deleteDatabase(base.idb, name);
    } }) };
    await fixture.vault.rename('B', 'A/Private');
    const child = (await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_B)!;
    await fixture.registry.putRoot({ ...child, path: 'A/Private' });
    await fixture.vault.writeText('A/Private/Unsynced changes/rescued.pdf', 'rescued bytes');
    await fixture.registry.addLocalItem(ROOT_B, 'Unsynced changes');
    await fixture.registry.completeLocalItem(ROOT_B, 'Unsynced changes');
    await fixture.engine.startAll();
    await fixture.engine.stopRoot(ROOT_B, 'stop');
    expect(await fixture.vault.readText('A/Private/Unsynced changes/rescued.pdf')).toBe('rescued bytes');
    expect(fixture.engine.rootForPath('A/Private/Unsynced changes/rescued.pdf')).toBeNull();
    await fixture.engine.stop();
    const restart = engineFixture(fixture);
    await restart.engine.startAll();
    await fixture.vault.writeText('A/Private/new.pdf', 'new private bytes');
    fixture.vault.emit({ type: 'modify', path: 'A/Private/new.pdf', kind: 'file' });
    expect(restart.engine.rootForPath('A/Private/new.pdf')).toBeNull();
    await restart.engine.stop();
    expect(vi.mocked(fixture.api.applyOps).mock.calls.flatMap(([, ops]) => ops)
      .some((op) => op.name === 'new.pdf')).toBe(false);
  });

  it('P2a F9 file-root eviction consumes plugin deletes before root-top classification', async () => {
    const fixture = await twoRootFixture();
    const record = (await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_A)!;
    await fixture.registry.putRoot({ ...record, kind: 'file', name: 'Map.canvas', path: 'Map.canvas' });
    const bytes = new TextEncoder().encode('canvas bytes');
    const sha256 = await sha256Bytes(bytes);
    await fixture.vault.writeBinary('Map.canvas', bytes);
    const seed = await openLocalStore('store-a', fixture.idb);
    await seed.mutate({ deleteNodeIds: [NOTE_A], putNodes: [{
      ...localNode(FILE_A, 'Map.canvas', 'file', sha256, bytes.length),
      contentVersionId: VERSION_A, contentSize: bytes.length, contentSeq: 1,
    }] });
    await seed.putFileState({ nodeId: FILE_A, versionId: VERSION_A, sha256,
      size: bytes.length, mtime: 1, status: 'synced', pinned: false });
    seed.close();
    fixture.nodes.set(ROOT_A, [nodeView(FILE_A, 'Map.canvas', 'file', null,
      { version_id: VERSION_A, sha256, size: bytes.length, seq: 1 })]);
    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();
    const { actions, api } = actionFixture(fixture, async () => null);
    fixture.engine.setRootActions(actions);
    await fixture.engine.applyModeChange(ROOT_A, '', 'notes-downloaded');
    fixture.clock.advance(250);
    expect(await liveTop(fixture.engine, ROOT_A)).toBe('Map.canvas');
    await fixture.engine.stop();
    expect(fixture.vault.calls).toContainEqual({ method: 'deleteFile', path: 'Map.canvas' });
    expect(await fixture.vault.stat('Map.canvas')).toMatchObject({ size: 0 });
    expect(api.trashRoot).not.toHaveBeenCalled();
  });

  it('P2a F10 imports a moved folder subtree while preserving its nested boundaries', async () => {
    const fixture = await twoRootFixture();
    await fixture.vault.rename('B', 'Local/Folder/Private');
    const child = (await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_B)!;
    await fixture.registry.putRoot({ ...child, path: 'Local/Folder/Private' });
    await fixture.registry.addLocalItem(ROOT_A, 'Folder/LocalOnly');
    await fixture.registry.completeLocalItem(ROOT_A, 'Folder/LocalOnly');
    await fixture.vault.writeText('Local/Folder/Sub/Visible.md', 'visible');
    await fixture.vault.writeText('Local/Folder/LocalOnly/secret.pdf', 'secret');
    await fixture.engine.startAll();
    await fixture.vault.renameFolderFromVault('Local/Folder', 'A/Folder');
    await vi.waitFor(() => expect(vi.mocked(fixture.api.applyOps).mock.calls
      .flatMap(([, ops]) => ops).some((op) => op.type === 'create' && op.name === 'Visible.md')).toBe(true));
    await fixture.engine.stop();
    const operations = vi.mocked(fixture.api.applyOps).mock.calls
      .filter(([rootId]) => rootId === ROOT_A).flatMap(([, ops]) => ops);
    expect(operations.some((op) => op.type === 'create' && op.name === 'Visible.md')).toBe(true);
    expect(operations.some((op) => ['Note.md', 'Private', 'secret.pdf', 'LocalOnly'].includes(op.name ?? ''))).toBe(false);
  });

  it.each([false, true])('P2a F11 unload retains creates modifies and renames queued beside deferred deletes (new note moved: %s)', async (moveNew) => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    await fixture.vault.writeText('A/New.md', 'new text');
    fixture.vault.emit({ type: 'create', path: 'A/New.md', kind: 'file' });
    if (moveNew) {
      await fixture.vault.rename('A/New.md', 'A/Fresh.md');
      fixture.vault.emit({ type: 'rename', oldPath: 'A/New.md', path: 'A/Fresh.md', kind: 'file' });
    }
    await fixture.vault.writeText('B/Note.md', 'modified text');
    fixture.vault.emit({ type: 'modify', path: 'B/Note.md', kind: 'file' });
    await fixture.vault.rename('A/Note.md', 'A/Renamed.md');
    fixture.vault.emit({ type: 'rename', oldPath: 'A/Note.md', path: 'A/Renamed.md', kind: 'file' });
    await fixture.engine.stop();
    const restart = engineFixture(fixture);
    await restart.engine.startAll();
    await vi.waitFor(async () => expect(await fixture.registry.deferredVaultChanges()).toEqual([]));
    const operations = vi.mocked(fixture.api.applyOps).mock.calls.flatMap(([, ops]) => ops);
    expect(operations.some((op) => op.type === 'create' && op.name === (moveNew ? 'Fresh.md' : 'New.md'))).toBe(true);
    expect(operations.some((op) => op.type === 'rename' && op.name === 'Renamed.md')).toBe(true);
    expect(operations.some((op) => op.type === 'delete')).toBe(false);
    const store = await openLocalStore('store-b', fixture.idb);
    expect(await store.updates(NOTE_B)).not.toHaveLength(0);
    store.close();
  });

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
          contentVersionId: VERSION_A, contentSize: COLD_SIZE },
      ],
      enqueueOps: [{ op_id: OP_A, type: 'restore', node_id: NOTE_A, expected_revision: 1 }],
    });
    await legacy.putTransfer({ nodeId: FILE_A, uploadId: UPLOAD_A, intentId: '88888888888888888888888888888888', sha256: fileHash,
      size: fileBytes.byteLength, baseVersionId: null, queuedAt: 1 });
    await legacy.putFileState({ nodeId: PLACEHOLDER_A, versionId: VERSION_A,
      sha256: await hash('remote cold'), size: COLD_SIZE, mtime: 0, status: 'placeholder', pinned: false,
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
        version_id: VERSION_A, sha256: await hash('remote cold'), size: COLD_SIZE, seq: 3,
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
    const fixture = engineFixture({ idb, registry, vault, api, isMobile: true });

    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
    const store = fixture.stores.get(legacyName)!;

    expect(applied).toEqual([[{ op_id: OP_A, type: 'restore', node_id: NOTE_A, expected_revision: 1 }]]);
    expect(api.startUpload).toHaveBeenCalledTimes(1);
    expect(api.startUpload).toHaveBeenCalledWith(ROOT_A, expect.objectContaining({ node_id: FILE_A }));
    expect(api.downloadRange).not.toHaveBeenCalled();
    expect((await store.fileStates()).find(({ nodeId }) => nodeId === PLACEHOLDER_A)?.status).toBe('placeholder');
    expect(applied.flat().some(({ type }) => type === 'create' || type === 'delete')).toBe(false);
    expect(await store.updates(NOTE_A)).toHaveLength(1);
  });

  it('rootsSettled waits for every initial attachment reconcile to drain', async () => {
    const gate = deferred<void>();
    const start = FileManager.prototype.start;
    const starts = vi.spyOn(FileManager.prototype, 'start').mockImplementation(async function (this: FileManager) {
      await gate.promise;
      await start.call(this);
    });
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    const ready = vi.fn();
    const settling = fixture.engine.rootsSettled().then(ready);

    await tick();
    expect(starts).toHaveBeenCalledTimes(2);
    expect(ready).not.toHaveBeenCalled();

    gate.resolve();
    await settling;
    expect(ready).toHaveBeenCalledOnce();
  });

  it('reads account storage even when the only uncached file root fails to start', async () => {
    const f = await fileRootFixture();
    await f.registry.deleteRoot(ROOT_B);
    await f.registry.putRoot({ ...(await f.registry.roots())[0]!, storeName: 'uncached' });
    vi.spyOn(f.api, 'getTree').mockRejectedValue(new Error('offline'));
    const storage = vi.spyOn(f.api, 'storage');
    await expect(f.engine.startAll()).rejects.toThrow('offline');
    expect(f.engine.runtime(ROOT_A)).not.toBeNull();
    f.engine.readAccountStorage();
    await tick();
    expect(f.engine.status().accountStorage).toEqual({ usedBytes: 0, quotaBytes: 1_000_000_000 });
    await f.engine.onResume();
    expect(storage).toHaveBeenCalledTimes(2);
  });

  it('cancels an account storage refresh queued before disposal', async () => {
    const f = await twoRootFixture();
    const initial = deferred<StorageInfo>();
    const storage = vi.spyOn(f.api, 'storage').mockReturnValueOnce(initial.promise);
    f.engine.readAccountStorage();
    await f.engine.onResume();
    expect(storage).toHaveBeenCalledOnce();
    await f.engine.stop();
    initial.resolve({ used_bytes: 11, quota_bytes: 100,
      max_file_bytes: 50, piece_bytes: 10, mobile_download_bytes: 20 });
    await tick();
    expect(storage).toHaveBeenCalledOnce();
    expect(f.engine.status().accountStorage).toBeNull();
  });

  it('starts every root with one account storage request', async () => {
    const fixture = await twoRootFixture();
    const storage = vi.spyOn(fixture.api, 'storage');

    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();

    expect(storage).toHaveBeenCalledOnce();
  });

  it('reports the latest account storage when the second root refreshes files', async () => {
    const fixture = await twoRootFixture();
    const storage = vi.spyOn(fixture.api, 'storage');
    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();
    storage.mockResolvedValue({
      used_bytes: 42, quota_bytes: 1000, max_file_bytes: 500, piece_bytes: 10, mobile_download_bytes: 20,
    });
    const manager = (fixture.engine.runtime(ROOT_B) as unknown as { files: FileManager }).files;
    await manager.refreshStorage();
    expect(storage).toHaveBeenCalledTimes(2);
    expect(fixture.engine.status().accountStorage).toEqual({ usedBytes: 42, quotaBytes: 1000 });
  });

  it('owns storage caches per engine when one API object serves different scopes', async () => {
    const idb = new IDBFactory();
    const firstScope = { serviceUrl: SERVICE_URL, userId: USER_ID };
    const secondScope = { serviceUrl: SERVICE_URL, userId: '6'.repeat(32) };
    const firstRegistry = await openRegistry('storage-scope', idb, firstScope);
    const secondRegistry = await openRegistry('storage-scope', idb, secondScope);
    registries.push(firstRegistry, secondRegistry);
    const api = apiFixture(new Map());
    const storage = vi.fn()
      .mockResolvedValueOnce({ used_bytes: 11, quota_bytes: 100,
        max_file_bytes: 50, piece_bytes: 10, mobile_download_bytes: 20 })
      .mockResolvedValueOnce({ used_bytes: 22, quota_bytes: 200,
        max_file_bytes: 60, piece_bytes: 12, mobile_download_bytes: 24 });
    api.storage = storage;
    const vault = new MemoryVault();
    const first = engineFixture({ idb, registry: firstRegistry, vault, api,
      scope: firstScope, defaultClock: true });
    const second = engineFixture({ idb, registry: secondRegistry, vault, api,
      scope: secondScope, defaultClock: true });
    const firstReader = (first.engine as unknown as {
      storageReader: { read(): ReturnType<SyncEngineApi['storage']> };
    }).storageReader;
    const secondReader = (second.engine as unknown as {
      storageReader: { read(): ReturnType<SyncEngineApi['storage']> };
    }).storageReader;

    expect(firstReader).not.toBe(secondReader);
    await expect(firstReader.read()).resolves.toMatchObject({ used_bytes: 11 });
    await expect(secondReader.read()).resolves.toMatchObject({ used_bytes: 22 });
    expect(storage).toHaveBeenCalledTimes(2);
  });

  it.each(['startUpload', 'commitUpload'] as const)('refreshes account storage after a quota refusal from %s', async (method) => {
    const fixture = await twoRootFixture();
    const storage = vi.spyOn(fixture.api, 'storage');
    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();
    expect(storage).toHaveBeenCalledOnce();
    expect(fixture.engine.status().accountStorage?.usedBytes).toBe(0);

    const refresh = deferred<StorageInfo>();
    storage.mockReturnValueOnce(refresh.promise);
    const full = { usedBytes: 1_000_000_000, quotaBytes: 1_000_000_000 };
    const refusal = new SyncApiError('quota_exceeded', 'full', { ...full, owner: 'you' });
    vi.mocked(fixture.api[method]).mockRejectedValue(refusal);
    const manager = (fixture.engine.runtime(ROOT_A) as unknown as { files: FileManager }).files;
    const filesApi = (manager as unknown as { deps: FileManagerDeps }).deps.api;
    const upload = method === 'commitUpload' ? filesApi.commitUpload(UPLOAD_A) : filesApi.startUpload(ROOT_A, {
      intent_id: '8'.repeat(32),
      node_id: FILE_A,
      sha256: '7'.repeat(64),
      size: 1,
      base_version_id: null,
    });
    await expect(upload).rejects.toBe(refusal);

    const reported = vi.fn();
    fixture.engine.subscribe(() => reported(fixture.engine.status().accountStorage));
    refresh.resolve({ used_bytes: full.usedBytes, quota_bytes: full.quotaBytes,
      max_file_bytes: 268_435_456, piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 });
    await tick();
    expect(fixture.engine.status().accountStorage).toEqual(full);
    expect(reported).toHaveBeenCalledWith(full);
    expect(storage).toHaveBeenCalledTimes(2);
  });

  it('a quota refresh that completes after root disposal cannot notify its listeners', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await fixture.engine.rootsSettled();
    const runtime = fixture.engine.runtime(ROOT_A)!;
    const { files, storageReader } = runtime as unknown as {
      files: { deps: FileManagerDeps };
      storageReader: { read(): Promise<StorageInfo> };
    };
    const refresh = deferred<StorageInfo>();
    const storage = vi.spyOn(fixture.api, 'storage').mockReturnValueOnce(refresh.promise);
    const refusal = new SyncApiError('quota_exceeded', 'full');
    vi.mocked(fixture.api.commitUpload).mockRejectedValueOnce(refusal);
    await expect(files.deps.api.commitUpload(UPLOAD_A)).rejects.toBe(refusal);
    expect(storage).toHaveBeenCalledOnce();
    const read = storageReader.read(); // Join the in-flight refresh before stopping.
    const listener = vi.fn();
    runtime.subscribe(listener);
    await runtime.stop();
    listener.mockClear();
    refresh.resolve({ used_bytes: 100, quota_bytes: 100,
      max_file_bytes: 50, piece_bytes: 4, mobile_download_bytes: 20 });
    await read;
    expect(listener).not.toHaveBeenCalled();
  });

  it('surfaces an initial attachment reconcile failure in root status', async () => {
    vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager) {
      const error = new Error('attachment reconcile failed');
      const onStartState = (this as unknown as { deps: {
        onStartState?: (state: { state: 'starting' } | {
          state: 'failed'; error: unknown; retryPending: boolean;
        }) => void;
      } }).deps.onStartState;
      onStartState?.({ state: 'starting' });
      onStartState?.({ state: 'failed', error, retryPending: false });
      return Promise.reject(error);
    });
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();

    await expect(fixture.engine.rootsSettled()).rejects.toThrow('attachment reconcile failed');
    for (const status of fixture.engine.status().roots.values()) {
      expect(status).toMatchObject({
        state: 'error',
        lastError: 'Could not initialize attachments: attachment reconcile failed',
      });
    }
  });

  it('clears attachment startup failure after FileManager retry succeeds', async () => {
    const fixture = await twoRootFixture();
    const content = new TextEncoder().encode('unsent attachment');
    fixture.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'asset.bin', 'file'));
    await fixture.vault.writeBinary('A/asset.bin', content);
    const store = await openLocalStore('store-a', fixture.idb);
    await store.mutate({ putNodes: [localNode(FILE_A, 'asset.bin', 'file', null, content.byteLength)] });
    store.close();
    const start = FileManager.prototype.start;
    let rootAStarts = 0;
    vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager, waitForTransfers) {
      const deps = (this as unknown as { deps: { vaultId: string; adapter: {
        stat(path: string): Promise<{ mtime: number; size: number } | null>;
      } } }).deps;
      if (deps.vaultId === ROOT_A && rootAStarts++ === 0) {
        const stat = deps.adapter.stat.bind(deps.adapter);
        deps.adapter.stat = async (path) => {
          deps.adapter.stat = stat;
          throw new Error('disk temporarily unavailable');
        };
      }
      return start.call(this, waitForTransfers);
    });

    await fixture.engine.startAll();
    await vi.waitFor(() => expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
      state: 'error',
      lastError: 'Could not initialize attachments: disk temporarily unavailable',
    }));
    const settling = fixture.engine.rootsSettled();

    fixture.clock.advance(1_000);
    await settling;
    expect(rootAStarts).toBe(2);
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({ state: 'live' });
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
  });

  it.each(['download', 'downloadAll'] as const)('clears attachment startup failure after %s demand cancels its retry and succeeds', async (method) => {
    const fixture = await failedAttachmentsFixture();
    const runtime = fixture.engine.runtime(ROOT_A)!;
    await (method === 'download' ? runtime.downloadFile(FILE_A) : runtime.downloadAllFiles());

    const ready = vi.fn();
    const failed = vi.fn();
    void fixture.engine.rootsSettled().then(ready, failed);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    expect(failed).not.toHaveBeenCalled();
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({ state: 'live' });
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
    expect(fixture.vault.binary('A/asset.bin')).toEqual(new TextEncoder().encode('remote bytes'));
  });

  it.each([false, true])('readiness follows the demand-requested pass after initial start fails (follow-up fails: %s)', async (fails) => {
    const fixture = await twoRootFixture();
    const first = deferred<void>();
    const second = deferred<void>();
    const prototype = FileManager.prototype as unknown as StartupProbe;
    const wait = prototype.waitForLaneJobs;
    let passes = 0;
    let active = 0;
    let maximum = 0;
    vi.spyOn(prototype, 'waitForLaneJobs').mockImplementation(async function (this: StartupProbe, keys, throwErrors) {
      if (this.deps.vaultId === ROOT_A && this.startState.state === 'starting' && keys === undefined && throwErrors === false) {
        const pass = ++passes;
        maximum = Math.max(maximum, ++active);
        try { await (pass === 1 ? first : second).promise; }
        finally { active--; }
      }
      await wait.call(this, keys, throwErrors);
    });
    const starts = vi.spyOn(FileManager.prototype, 'start');
    await fixture.engine.startAll();
    await vi.waitFor(() => expect(passes).toBe(1));
    const ready = vi.fn();
    const failed = vi.fn();
    const settling = fixture.engine.rootsSettled().then(ready, failed);
    const calls = starts.mock.calls.length;
    const demand = fixture.engine.runtime(ROOT_A)!.downloadAllFiles();
    const outcome = demand.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(starts.mock.calls.length).toBe(calls + 1));
      expect(passes).toBe(1);
      first.reject(new Error('initial drain failed'));
      await vi.waitFor(() => expect(passes).toBe(2));
      expect(maximum).toBe(1);
      expect(ready).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      if (fails) {
        second.reject(new Error('follow-up drain failed'));
        expect(await outcome).toMatchObject({ message: 'follow-up drain failed' });
        await vi.waitFor(() => expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
          state: 'error', lastError: 'Could not initialize attachments: follow-up drain failed',
        }));
        expect(ready).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        // Cancelling the actual retry makes the latest failure terminal.
        const manager = (fixture.engine.runtime(ROOT_A) as unknown as { files: FileManager }).files;
        (manager as unknown as StartupProbe).updateStart('clear');
        await settling;
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: 'follow-up drain failed' }));
      } else {
        second.resolve();
        await demand;
        await settling;
        expect(ready).toHaveBeenCalledOnce();
        expect(failed).not.toHaveBeenCalled();
        expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({ state: 'live' });
        expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
      }
      expect(passes).toBe(2);
    } finally {
      first.resolve();
      second.resolve();
      await outcome;
    }
  });

  it('drops an older attempt success delivered after a newer failure', async () => {
    const fixture = await twoRootFixture();
    const prototype = FileManager.prototype as unknown as StartupProbe;
    const update = prototype.updateStart;
    const delayed = deferred<void>();
    let delivery: Promise<void> | undefined;
    let manager: FileManager | undefined;
    const attempts: number[] = [];
    vi.spyOn(prototype, 'updateStart').mockImplementation(function (this: StartupProbe, retry, state, attempt) {
      if (this.deps.vaultId === ROOT_A) {
        if (state?.state === 'starting') attempts.push(attempt!);
        if (state?.state === 'started' && delivery === undefined) {
          manager = this as unknown as FileManager;
          // Delay the result at the publication boundary so the attempt-id guard
          // is exercised independently of the single-flight exclusion above.
          delivery = delayed.promise.then(() => update.call(this, retry, state, attempt));
          return;
        }
      }
      update.call(this, retry, state, attempt);
    });
    await fixture.engine.startAll();
    await vi.waitFor(() => expect(delivery).toBeDefined());
    const ready = vi.fn();
    const failed = vi.fn();
    const settling = fixture.engine.rootsSettled().then(ready, failed);
    const probe = manager! as unknown as StartupProbe;
    vi.spyOn(probe, 'waitForLaneJobs').mockRejectedValueOnce(new Error('newer reconciliation failed'));
    await expect(manager!.start()).rejects.toThrow('newer reconciliation failed');
    await vi.waitFor(() => expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
      state: 'error', lastError: 'Could not initialize attachments: newer reconciliation failed',
    }));
    const timers = [...fixture.clock.timers.keys()];
    delayed.resolve();
    await delivery;
    await tick();
    expect(probe.startState).toMatchObject({
      state: 'failed', error: expect.objectContaining({ message: 'newer reconciliation failed' }), retryPending: true,
    });
    expect(ready).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
      state: 'error', lastError: 'Could not initialize attachments: newer reconciliation failed',
    });
    expect([...fixture.clock.timers.keys()]).toEqual(timers);
    expect(attempts).toEqual([1, 2]);
    fixture.clock.advance(1_000);
    await settling;
    expect(attempts).toEqual([1, 2, 3]);
    expect(ready).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({ state: 'live' });
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
  });

  it.each(['download', 'downloadAll'] as const)('rejects attachment readiness after %s demand cancels its retry and fails, then recovers', async (method) => {
    const fixture = await failedAttachmentsFixture();
    const runtime = fixture.engine.runtime(ROOT_A)!;
    const ready = vi.fn();
    const failed = vi.fn();
    void fixture.engine.rootsSettled().then(ready, failed);
    vi.spyOn(fixture.stores.get('store-a')!, 'putFileState').mockRejectedValueOnce(new Error('pin failed'));
    await expect(method === 'download' ? runtime.downloadFile(FILE_A) : runtime.downloadAllFiles())
      .rejects.toThrow('pin failed');

    await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(expect.objectContaining({
      message: 'disk temporarily unavailable',
    })));
    expect(ready).not.toHaveBeenCalled();
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
      state: 'error', lastError: 'Could not initialize attachments: disk temporarily unavailable',
    });
    // Recovery must use a fresh readiness promise, including through the outer resume path.
    await fixture.engine.onResume();
    await fixture.engine.rootsSettled();
    expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({ state: 'live' });
    expect(fixture.engine.status().roots.get(ROOT_A)?.lastError).toBeUndefined();
  });

  it('two roots run independently', async () => {
    const fixture = await twoRootFixture();
    const start = RootRuntime.prototype.start;
    vi.spyOn(RootRuntime.prototype, 'start').mockImplementation(function (this: RootRuntime, selected, signal) {
      if (selected.vaultId === ROOT_A) return Promise.reject(new Error('root startup failed'));
      return start.call(this, selected, signal);
    });
    await fixture.engine.startAll();

    const failed = fixture.engine.status().roots.get(ROOT_A);
    expect(failed).toBeDefined();
    expect(failed?.state).not.toBe('live');
    expect(await fixture.engine.nodeIdForPath('B/Note.md')).toBe(NOTE_B);
    expect(await fixture.engine.runtime(ROOT_B)?.containsNode(NOTE_B)).toBe(true);
    const attached = await fixture.engine.attach(NOTE_B, 'live');
    expect(attached).toBe(fixture.engine.runtime(ROOT_B)?.ydoc(NOTE_B));
  });

  it('rebases a running root before routing changes after its placement moves', async () => {
    const fixture = await twoRootFixture();
    const keepText = 'keep';
    fixture.nodes.get(ROOT_A)!.push(nodeView(NOTE_KEEP, 'Keep.md', 'note', await hash(keepText)));
    const seed = await openLocalStore('store-a', fixture.idb);
    await seed.mutate({ putNodes: [localNode(NOTE_KEEP, 'Keep.md', 'note', await hash(keepText), keepText.length)] });
    seed.close();
    await fixture.vault.writeText('A/Keep.md', keepText);
    const events: FeedPage['events'] = [];
    fixture.api.getFeed = vi.fn(async (_rootId, after) => ({
      events: events.filter((event) => event.seq > after),
      last_seq: events.at(-1)?.seq ?? after,
      reset: false,
    }));
    await fixture.engine.startAll();

    const allowPlacement = deferred<void>();
    const rebasePaths = fixture.registry.rebasePaths.bind(fixture.registry);
    vi.spyOn(fixture.registry, 'rebasePaths').mockImplementation(async (from, to, record) => {
      if (record?.rootId === ROOT_A && to === 'C') await allowPlacement.promise;
      await rebasePaths(from, to, record);
    });
    await fixture.vault.rename('A', 'C');
    fixture.vault.emit({ type: 'rename', oldPath: 'A', path: 'C', kind: 'folder' });
    await fixture.vault.writeText('C/Queued.md', 'queued at the new placement');
    fixture.vault.emit({ type: 'create', path: 'C/Queued.md', kind: 'file' });
    allowPlacement.resolve();

    await waitForAsync(async () => (await fixture.registry.roots())
      .some(({ rootId, path }) => rootId === ROOT_A && path === 'C'), 'placement did not persist');
    await waitFor(() => vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type, name }) => type === 'create' && name === 'Queued.md')),
    'create arriving during the placement move was not routed');

    events.push({ seq: 1, kind: 'node.upsert', node_id: REMOTE_FOLDER,
      node: nodeView(REMOTE_FOLDER, 'Remote', 'folder') });
    fixture.feedSockets[0]!.message({ type: 'seq', root_id: ROOT_A, seq: 1 });
    await waitForAsync(async () => await fixture.vault.pathExists('C/Remote'), 'remote create used the old placement');
    expect(await fixture.vault.pathExists('A/Remote')).toBe(false);

    await fixture.vault.writeText('A/Note.md', 'unrelated local file');
    events.push({ seq: 2, kind: 'node.removed', node_id: NOTE_A, node: null });
    fixture.feedSockets[0]!.message({ type: 'seq', root_id: ROOT_A, seq: 2 });
    await waitForAsync(async () => !(await fixture.stores.get('store-a')!.nodes()).some(({ id }) => id === NOTE_A),
      'remote delete did not settle');
    expect(await fixture.vault.readText('A/Note.md')).toBe('unrelated local file');
    expect(await fixture.vault.pathExists('C/Note.md')).toBe(false);

    const callStart = fixture.vault.calls.length;
    await fixture.vault.writeText('C/Keep.md', 'modified at C');
    fixture.vault.emit({ type: 'modify', path: 'C/Keep.md', kind: 'file' });
    await waitFor(() => fixture.vault.calls.slice(callStart)
      .some((call) => call.method === 'readText' && call.path === 'C/Keep.md'),
    'local modify was not read through the new placement');
    expect(fixture.vault.calls.slice(callStart)
      .some((call) => call.method === 'readText' && call.path === 'A/Keep.md')).toBe(false);
  });

  it('surfaces a placement persistence failure in host status', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    vi.spyOn(fixture.registry, 'rebasePaths').mockRejectedValueOnce(new Error('placement persistence failed'));
    await fixture.vault.rename('A', 'C');
    fixture.vault.emit({ type: 'rename', oldPath: 'A', path: 'C', kind: 'folder' });

    await waitFor(() => fixture.engine.status().aggregate.lastError === 'placement persistence failed',
      'host failure was not surfaced');
    expect(fixture.engine.status().aggregate.state).toBe('error');
  });

  it('a root starting with an open note during another root’s handshake backoff joins the timed retry', async () => {
    const f = await twoRootFixture({ openPaths: ['B/Note.md'] });
    const server = await startTestServer();
    try {
      configureRelay(f, server);
      const records = await f.registry.roots();
      await f.engine.startRoot(records.find(({ rootId }) => rootId === ROOT_A)!);
      await f.engine.attach(NOTE_A, 'live');
      // Drop the replacement handshake before the relay can reply.
      vi.stubGlobal('WebSocket', class extends WebSocket {
        override send(): void { this.close(); }
      });
      f.docSockets[0]!.webSocket!.close();
      await waitFor(() => f.docSockets[1]?.shouldConnect === false, 'replacement handshake did not fail');
      vi.unstubAllGlobals();

      const passes = vi.spyOn(f.api, 'issuePasses');
      await f.engine.startRoot(records.find(({ rootId }) => rootId === ROOT_B)!);
      const owner = f.engine.runtime(ROOT_B)!;
      expect(owner.canHandleChanges()).toBe(true);
      f.clock.advance(999);
      expect(owner.awareness(NOTE_B)).toBeNull();
      expect(passes).not.toHaveBeenCalled();
      expect(f.docSockets).toHaveLength(2);

      f.clock.advance(1);
      await waitFor(() => [...(f.docSockets[2]?.configuration.providerMap.values() ?? [])]
        .filter((provider) => provider.synced).length === 2, 'both roots should sync on the same retry');
      expect(passes).toHaveBeenCalledWith([NOTE_B]);
      expect(f.docSockets).toHaveLength(3);
      const doc = owner.ydoc(NOTE_B)!;
      expect(doc.getText('content').toString()).toBe('bravo');
      // A subsequent one-shot exchange must leave the workspace's live claim intact.
      await owner.attach(NOTE_B, 'once');
      expect(owner.ydoc(NOTE_B)).toBe(doc);
      doc.getText('content').insert(5, ' resumed');
      await waitFor(() => server.liveText(NOTE_B) === 'bravo resumed', 'open note did not sync after backoff');
    } finally {
      await f.engine.stop();
      await server.stop();
    }
  });

  it('a root kick on a connecting socket cannot release retired frames through the owner handshake', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    const listing = deferred<RootInfo[]>();
    const opened = deferred<HeldSocket>();
    const frames: { address: string; type: number }[] = [];
    class HeldSocket extends WebSocket {
      private held = true;
      constructor(url: string) {
        super(url);
        this.addEventListener('open', (event) => {
          event.stopImmediatePropagation();
          opened.resolve(this);
        }, { once: true });
      }
      override get readyState() { return this.held ? WebSocket.CONNECTING : super.readyState; }
      release() {
        this.held = false;
        this.dispatchEvent(new Event('open'));
      }
      override send(data: Parameters<WebSocket['send']>[0]): void {
        if (data instanceof Uint8Array && data.length > 1) {
          const decoder = createDecoder(data);
          frames.push({ address: readVarString(decoder), type: readVarUint(decoder) });
        }
        super.send(data);
      }
    }
    try {
      const { a, shared, owner } = await attachTwoRoots(f, server);
      vi.stubGlobal('WebSocket', HeldSocket);
      const resuming = f.engine.onResume();
      const physical = await opened.promise;
      const socket = f.docSockets[1]!;
      const sessions = socket.configuration.providerMap;
      await waitFor(() => sessions.size === 2, 'both providers should share the opening socket');
      const retired = [...sessions.values()].find((p) => p.configuration.name === NOTE_A)!;
      const kept = [...sessions.values()].find((p) => p.configuration.name === NOTE_B)!;
      shared.getText('content').insert(5, ' private');
      owner.getText('content').insert(5, ' queued');
      await waitFor(() => retired.document.getText('content').toString() === 'alpha private',
        'durable edit did not reach the connecting provider');
      await waitFor(() => kept.document.getText('content').toString() === 'bravo queued',
        'owner edit did not reach the connecting provider');
      expect(await a.store.noteUploads()).toHaveLength(1);
      expect(physical.readyState).toBe(WebSocket.CONNECTING);
      const list = vi.fn(() => listing.promise);
      f.api.listRoots = list;
      f.feedSockets.at(-1)!.message({ type: 'revoked', root_id: ROOT_A });
      await waitFor(() => list.mock.calls.length > 0, 'no listing after kick');
      expect(sessions.has(retired.effectiveName)).toBe(false);
      physical.release();
      await waitFor(() => kept.synced, 'owner handshake did not complete');
      await resuming;
      await waitFor(() => server.liveText(NOTE_B) === 'bravo queued', 'owner session lost its pending edit');
      expect(frames.some(({ address }) => address === kept.effectiveName)).toBe(true);
      expect(frames.filter(({ address }) => address === retired.effectiveName)).toEqual([]);
      expect(a.accessMonitor!.ready).toBe(false);
      expect(f.docSockets).toHaveLength(2);
    } finally {
      listing.resolve(f.visibleRoots.filter((root) => root.id !== ROOT_A));
      await f.engine.stop();
      await server.stop();
    }
  });

  it("a single root kick keeps the unrelated connected owner's session usable", async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    const server = await startTestServer();
    const listing = deferred<RootInfo[]>();
    try {
      const { b, shared, owner } = await attachTwoRoots(f, server);
      const awareness = b.awareness(NOTE_B);
      f.api.listRoots = () => listing.promise;
      f.feedSockets[0]!.message({ type: 'revoked', root_id: ROOT_A });
      shared.getText('content').insert(5, ' private');
      owner.getText('content').insert(5, ' owner');
      await waitFor(() => server.liveText(NOTE_B) === 'bravo owner', 'owner session stalled');
      expect(f.docSockets).toHaveLength(1);
      expect(b.awareness(NOTE_B)).toBe(awareness);
      expect(f.docSockets[0]!.configuration.providerMap.size).toBe(1);
      expect(server.liveText(NOTE_A) ?? server.kapi.text(NOTE_A)).toBe('alpha');
    } finally {
      listing.resolve(f.visibleRoots.filter((root) => root.id !== ROOT_A));
      await f.engine.stop();
      await server.stop();
    }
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

  it('note text syncs while a 200 MB transfer runs', async () => {
    const fixture = await twoRootFixture();
    const attachment = 'attachment payload';
    const attachmentHash = await hash(attachment);
    fixture.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'large.bin', 'file'));
    await fixture.vault.writeText('A/large.bin', attachment);
    const seeded = await openLocalStore('store-a', fixture.idb);
    await seeded.mutate({ putNodes: [localNode(FILE_A, 'large.bin', 'file', null, attachment.length)] });
    await seeded.putTransfer({
      nodeId: FILE_A,
      uploadId: null,
      intentId: '89898989898989898989898989898989',
      sha256: attachmentHash,
      size: 200 * 1024 * 1024,
      baseVersionId: null,
      queuedAt: 1,
    });
    seeded.close();
    fixture.api.startUpload = vi.fn(async () => ({
      status: 'open' as const,
      upload_id: UPLOAD_A,
      piece_bytes: 4_194_304,
      missing: [0],
      result: null,
    }));
    const releasePiece = deferred<void>();
    fixture.api.putPiece = vi.fn(async () => {
      await releasePiece.promise;
      throw new SyncApiError('network', 'released test transfer');
    });

    try {
      await fixture.engine.startAll();
      await waitFor(() => vi.mocked(fixture.api.putPiece).mock.calls.length === 1,
        'attachment piece did not enter the shared lane');
      expect(fixture.engine.transfers()).toMatchObject([{ nodeId: FILE_A, state: 'active' }]);

      await fixture.vault.writeText('A/Note.md', 'edited while the attachment is held');
      fixture.vault.emit({ type: 'modify', path: 'A/Note.md', kind: 'file' });
      await waitForAsync(async () => (await fixture.stores.get('store-a')!.updates(NOTE_A)).length > 0,
        'real note change waited for the attachment lane');

      expect(fixture.engine.runtime(ROOT_A)?.ydoc(NOTE_A)?.getText('content').toString())
        .toBe('edited while the attachment is held');
      expect(fixture.engine.transfers()).toMatchObject([{ nodeId: FILE_A, state: 'active' }]);
    } finally {
      releasePiece.resolve();
    }
  });

  it("access loss in one root leaves the other root's files and store untouched", async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const rootA = fixture.engine.runtime(ROOT_A)!;
    fixture.visibleRoots = fixture.visibleRoots.filter(({ id }) => id !== ROOT_A);

    expect(await rootA.checkAccess('kick')).toBe('lost');
    await fixture.engine.accessSettled;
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

  it('deletes a migrated root database while its legacy handle is still open', async () => {
    const idb = new IDBFactory();
    const installId = 'retained-legacy-handle';
    const storeName = `akashic-records-sync:${installId}`;
    const legacy = await openLocalStore(storeName, idb);
    await legacy.setBinding(rootBinding(ROOT_A, 'Legacy'));
    const registry = await openRegistry(installId, idb);
    registries.push(registry);
    await migrateLegacyBinding(registry, legacy, installId, async () => undefined);
    const vault = new MemoryVault();
    const api = apiFixture(new Map([[ROOT_A, []]]));
    const fixture = engineFixture({ idb, registry, vault, api, deleteStore: async (name) => {
      expect((await registry.roots()).some(({ rootId }) => rootId === ROOT_A)).toBe(true);
      await deleteDatabase(idb, name);
    } });

    await fixture.engine.startAll();
    await expect(fixture.engine.stopRoot(ROOT_A, 'stop')).resolves.toBeUndefined();

    expect(await registry.roots()).toEqual([]);
    expect((await idb.databases()).some(({ name }) => name === storeName)).toBe(false);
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

  it('grantee top deletion Leave stops the root without blocking later vault routing', async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const { actions, api } = actionFixture(fixture, async () => 'leave');
    api.leave.mockImplementationOnce(async () => {
      fixture.visibleRoots = fixture.visibleRoots.filter(({ id }) => id !== ROOT_A);
      return undefined;
    });
    fixture.engine.setRootActions(actions);

    fixture.vault.emit({ type: 'delete', path: 'A', kind: 'folder' });
    fixture.clock.advance(250);
    // Leave and its cleanup take about 130 IndexedDB transactions. Under a CPU quota, a fixed
    // wall-clock slice can expire during a throttle before they finish. Wait for each end state
    // instead. A bounded wait still fails on a stuck decision or a blocked router (2 s + 2 s < 5 s).
    const settled = (check: () => boolean) => waitFor(check, 'not settled', 2_000).then(() => true, () => false);
    const stopped = await settled(() => fixture.engine.runtime(ROOT_A) === null);
    if (!stopped) removeCleanupEngine(fixture.engine);

    await fixture.vault.writeText('B/Later.md', 'later');
    fixture.vault.emit({ type: 'create', path: 'B/Later.md', kind: 'file' });
    const laterRouted = await settled(() => vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_B && operations.some(({ type, name }) => type === 'create' && name === 'Later.md')));

    expect(api.leave).toHaveBeenCalledWith(ROOT_A);
    expect(stopped).toBe(true);
    expect(laterRouted).toBe(true);
  });

  it.each(['leave', 'move-back'] as const)(
    'child deletes in separate macrotasks send no server delete before %s is decided', async (choice) => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const decision = deferred<string | null>();
    const prompted = deferred<void>();
    const prompt = vi.fn(async () => {
      prompted.resolve();
      return decision.promise;
    });
    const action = actionFixture(fixture, prompt);
    fixture.engine.setRootActions(action.actions);

    await fixture.vault.trash('A');
    const child = { type: 'delete', path: 'A/Note.md', kind: 'file' } as const;
    const secondChild = { type: 'delete', path: 'A/Other.md', kind: 'file' } as const;
    const top = { type: 'delete', path: 'A', kind: 'folder' } as const;
    fixture.vault.emit(child);
    await tick();
    fixture.clock.advance(75);
    fixture.vault.emit(secondChild);
    await tick();
    fixture.clock.advance(150);
    await tick();
    expect(prompt).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'))).toBe(false);

    fixture.vault.emit(top);
    fixture.clock.advance(249);
    await tick();
    expect(action.api.leave).not.toHaveBeenCalled();
    fixture.clock.advance(1);
    await prompted.promise;
    await delay(40);
    const leaked = vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'));

    action.api.leave.mockImplementationOnce(async () => {
      fixture.visibleRoots = fixture.visibleRoots.filter(({ id }) => id !== ROOT_A);
      return undefined;
    });
    decision.resolve(choice);
    await delay(40);
    if (choice === 'leave' && fixture.engine.runtime(ROOT_A) !== null) removeCleanupEngine(fixture.engine);
    expect(leaked).toBe(false);
  });

  it('child callbacks alone run top deletion when the root top is gone on disk', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    const { actions, api } = actionFixture(fixture, async () => null);
    fixture.engine.setRootActions(actions);

    await fixture.vault.trash('A');
    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    fixture.clock.advance(250);
    await vi.waitFor(() => expect(api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT_A));

    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'))).toBe(false);
  });

  it('deleting a child alone sends its server delete only after the quiet window', async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();

    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    fixture.clock.advance(249);
    await tick();
    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'))).toBe(false);
    fixture.clock.advance(1);

    await waitFor(() => vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete')),
    'child delete did not reach the root API');
  });

  it('engine stop discards a pending child-delete batch while its top still exists', async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const handleChange = vi.spyOn(fixture.engine.runtime(ROOT_A)!, 'handleChange');

    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    await tick();
    await fixture.engine.stop();
    fixture.clock.advance(250);
    await tick();

    expect(await fixture.vault.pathExists('A')).toBe(true);
    expect(handleChange).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'))).toBe(false);
  });

  it('sign-out discards a pending child-delete batch while its top still exists', async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const handleChange = vi.spyOn(fixture.engine.runtime(ROOT_A)!, 'handleChange');
    const plugin = new AkashicRecordsPlugin({} as App, { id: 'akashic-records' } as PluginManifest);
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncEngine: fixture.engine,
      sessions: { signOut: async () => true },
      signInFlow: { cancel: () => undefined },
    });

    fixture.vault.emit({ type: 'delete', path: 'A/Note.md', kind: 'file' });
    await tick();
    await plugin.signOut();
    fixture.clock.advance(250);
    await tick();

    expect(await fixture.vault.pathExists('A')).toBe(true);
    expect(handleChange).not.toHaveBeenCalled();
    expect(vi.mocked(fixture.api.applyOps).mock.calls.some(([rootId, operations]) =>
      rootId === ROOT_A && operations.some(({ type }) => type === 'delete'))).toBe(false);
  });

  it.each(['placement', 'rename'])('an account %s queued behind a local move preserves its unpublished path', async (kind) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    await f.vault.rename('A', 'C/A');
    const staged = f.engine.stagePlacement(ROOT_A, 'C/A');
    const update = kind === 'placement' ? f.engine.moveRootLocally(ROOT_A, 'A')
      : f.engine.updateRootFromAccount({ ...f.visibleRoots[0]!, name: 'Renamed' });
    const pendingPlacement = await staged;
    await update;
    expect(f.engine.rootRecord(ROOT_A)).toMatchObject({ path: 'C/A', pendingPlacement });
    expect(await f.vault.readText('C/A/Note.md')).toBe('alpha');
  });

  it.each(['acknowledged', 'lost reply', 'targeted refresh'] as const)(
    'a remote move arriving before local placement settles wins after publication (%s)', async (outcome) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      await f.engine.startAll(); await f.engine.rootsSettled();
      const { actions, api, coordinator } = actionFixture(f, async () => null);
      f.engine.setRootActions(actions);
      const accepted = deferred<void>(), reply = deferred<void>();
      api.putPlacement.mockImplementationOnce(async () => {
        accepted.resolve();
        await reply.promise;
        if (outcome === 'lost reply') throw new Error('lost reply');
      });
      let remote = 'D';
      const listPlacements = api.listPlacements.mockImplementation(async () => [{ rootId: ROOT_A, path: remote }]);
      const account = new AccountSync(f.engine, f.registry, {
        listRoots: api.listRoots, listPlacements,
        getAccountFeed: async (after) => ({ cursor: 1, reset: false, events: after ? [] : [
          { seq: 1, kind: 'placement.changed', rootId: ROOT_A, root: null, placement: 'D' },
        ] }),
      }, { onAccount: () => () => undefined }, coordinator);
      await f.vault.rename('A', 'C');
      const publishing = actions.placementMoved(ROOT_A, 'C');
      await accepted.promise;
      if (outcome === 'targeted refresh') coordinator.claim(ROOT_A).complete();
      try {
        await account.catchUp();
        expect(await f.registry.accountCursor()).toBe(1);
        expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement?.path).toBe('C');
        expect(await f.vault.readText('C/Note.md')).toBe('alpha');
        // A deferred event must trigger a fresh read, even if its payload has since gone stale.
        if (outcome === 'targeted refresh') remote = 'E';
        expect(listPlacements).not.toHaveBeenCalled();
      } finally { reply.resolve(); }
      if (outcome === 'lost reply') await expect(publishing).rejects.toThrow('lost reply');
      else await publishing;
      expect(f.engine.rootRecord(ROOT_A)?.path).toBe(remote);
      expect(listPlacements).toHaveBeenCalledOnce();
      expect(await f.vault.readText(`${remote}/Note.md`)).toBe('alpha');
      expect(await f.vault.pathExists('C')).toBe(false);
      expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
      await actions.retryPending();
      expect(api.putPlacement).toHaveBeenCalledExactlyOnceWith(ROOT_A, 'C');
    },
  );

  it.each(['restart', 'new local move', 'new remote move'])(
    'a deferred placement read never replays a settled PUT after %s', async (duringRead) => {
      const f = await twoRootFixture({ roleA: 'editor' });
      await f.engine.startAll(); await f.engine.rootsSettled();
      const { actions, api } = actionFixture(f, async () => null);
      const reading = deferred<void>(), listing = deferred<Placement[]>();
      api.putPlacement.mockImplementationOnce(async () => { await f.engine.deferPlacement(ROOT_A); });
      api.listPlacements.mockImplementationOnce(() => { reading.resolve(); return listing.promise; })
        .mockResolvedValue([{ rootId: ROOT_A, path: 'E' }]);
      await f.vault.rename('A', 'C');
      const publishing = actions.placementMoved(ROOT_A, 'C');
      await reading.promise;
      if (duringRead === 'new local move') {
        await f.vault.rename('C', 'E');
        const newer = actions.placementMoved(ROOT_A, 'E');
        await vi.waitFor(() => expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement?.path).toBe('E'));
        listing.reject(new Error('stale failure'));
        await Promise.all([publishing, newer]);
        expect(api.putPlacement.mock.calls).toEqual([[ROOT_A, 'C'], [ROOT_A, 'E']]);
      } else if (duringRead === 'new remote move') {
        await f.engine.deferPlacement(ROOT_A);
        const rename = vi.spyOn(f.vault, 'rename');
        listing.resolve([{ rootId: ROOT_A, path: 'D' }]);
        await publishing;
        expect(rename).toHaveBeenCalledExactlyOnceWith('C', 'E');
      } else {
        listing.reject(new Error('offline'));
        await expect(publishing).rejects.toThrow('offline');
        actions.stop();
        await f.engine.stop();
        const next = engineFixture({ idb: f.idb, registry: f.registry, vault: f.vault, api: f.api });
        await next.engine.startAll(); await next.engine.rootsSettled();
        await actionFixture(next, async () => null, api).actions.retryPending();
      }
      if (duringRead !== 'new local move') expect(api.putPlacement).toHaveBeenCalledExactlyOnceWith(ROOT_A, 'C');
      expect(await f.vault.readText('E/Note.md')).toBe('alpha');
      expect((await f.registry.roots()).find(({ rootId }) => rootId === ROOT_A)?.pendingPlacement).toBeUndefined();
    },
  );

  it.each(['listRoots', 'getAccountFeed'])('a failed publication settles during %s without losing a remote move', async (read) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api, coordinator } = actionFixture(f, async () => null);
    const started = deferred<void>(), reply = deferred<void>();
    api.putPlacement.mockImplementationOnce(async () => { started.resolve(); await reply.promise; });
    const listing = deferred<void>(), release = deferred<void>();
    const pause = async () => {
      listing.resolve();
      await release.promise;
    };
    if (read === 'listRoots') api.listRoots.mockImplementationOnce(async () => { await pause(); return f.visibleRoots; });
    api.listPlacements.mockResolvedValue([{ rootId: ROOT_A, path: 'D' }]);
    const account = new AccountSync(f.engine, f.registry, {
      listRoots: api.listRoots, listPlacements: api.listPlacements,
      getAccountFeed: async (after) => {
        if (read === 'getAccountFeed' && !after) await pause();
        return { cursor: 1, reset: false, events: after ? [] : [
          { seq: 1, kind: 'placement.changed', rootId: ROOT_A, root: null, placement: 'D' },
        ] };
      },
    }, { onAccount: () => () => undefined }, coordinator);
    await f.vault.rename('A', 'C');
    const moving = actions.placementMoved(ROOT_A, 'C');
    await started.promise;
    if (read === 'listRoots') coordinator.claim(ROOT_A).complete();
    const catchingUp = account.catchUp();
    await listing.promise;
    reply.reject(new Error('offline'));
    await expect(moving).rejects.toThrow('offline');
    release.resolve();
    await catchingUp;
    expect(f.engine.rootRecord(ROOT_A)?.path).toBe('D');
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
    expect(await f.vault.readText('D/Note.md')).toBe('alpha');
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('a deferred read with no server placement keeps a failed local publication retryable', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    api.putPlacement.mockImplementationOnce(async () => {
      await f.engine.deferPlacement(ROOT_A);
      throw new Error('offline');
    });
    await f.vault.rename('A', 'C');
    await expect(actions.placementMoved(ROOT_A, 'C')).rejects.toThrow('offline');
    expect(api.listPlacements).toHaveBeenCalledOnce();
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement?.path).toBe('C');
    await actions.retryPending();
    expect(api.putPlacement.mock.calls).toEqual([[ROOT_A, 'C'], [ROOT_A, 'C']]);
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
  });

  it.each([false, true])('retries an offline placement against its unchanged server path (second move %s)', async (again) => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    api.putPlacement.mockRejectedValue(new Error('offline'));
    api.listPlacements.mockRejectedValue(new Error('offline'));
    await f.vault.rename('A', 'C');
    await expect(actions.placementMoved(ROOT_A, 'C')).rejects.toThrow('offline');
    if (again) {
      await f.vault.rename('C', 'E');
      await expect(actions.placementMoved(ROOT_A, 'E')).rejects.toThrow('offline');
    }
    actions.stop();
    await f.engine.stop();
    const next = engineFixture({ idb: f.idb, registry: f.registry, vault: f.vault, api: f.api });
    await next.engine.startAll(); await next.engine.rootsSettled();
    api.listPlacements.mockResolvedValue([{ rootId: ROOT_A, path: 'A' }]);
    api.putPlacement.mockClear().mockResolvedValue(undefined);
    const retry = actionFixture(next, async () => null, api).actions;
    await retry.retryPending();
    const path = again ? 'E' : 'C';
    expect(next.engine.rootRecord(ROOT_A)?.path).toBe(path);
    expect(await f.vault.readText(path + '/Note.md')).toBe('alpha');
    expect(api.putPlacement).toHaveBeenCalledExactlyOnceWith(ROOT_A, path);
    expect(next.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
  });

  it('advances the retry baseline when the earlier move succeeds after a second move', async () => {
    const f = await twoRootFixture({ roleA: 'editor' });
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    const acknowledged = deferred<void>();
    api.putPlacement.mockImplementationOnce(() => acknowledged.promise).mockRejectedValueOnce(new Error('offline'));
    api.listPlacements.mockResolvedValue([{ rootId: ROOT_A, path: 'C' }]);
    await f.vault.rename('A', 'C');
    const first = actions.placementMoved(ROOT_A, 'C');
    await vi.waitFor(() => expect(api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'C'));
    await f.vault.rename('C', 'E');
    const second = actions.placementMoved(ROOT_A, 'E');
    await vi.waitFor(() => expect(f.engine.rootRecord(ROOT_A)?.path).toBe('E'));
    acknowledged.resolve();
    await Promise.allSettled([first, second]);
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement?.path).toBe('E');
    await actions.retryPending();
    expect(api.putPlacement.mock.calls).toEqual([[ROOT_A, 'C'], [ROOT_A, 'E'], [ROOT_A, 'E']]);
    expect(await f.vault.readText('E/Note.md')).toBe('alpha');
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
  });

  it.each(['C.md', 'D.md'])('keeps the next offline owner rename after a GET confirms the lost write (server %s)', async (server) => {
    const f = await fileRootFixture('owner');
    await f.engine.startAll(); await f.engine.rootsSettled();
    const { actions, api } = actionFixture(f, async () => null);
    // The first PUT commits but its reply is lost; the GET then confirms C.md.
    api.putPlacement.mockRejectedValueOnce(new Error('lost reply')).mockRejectedValueOnce(new Error('offline'));
    api.listPlacements.mockResolvedValueOnce([{ rootId: ROOT_A, path: 'C.md' }])
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ rootId: ROOT_A, path: server }]);
    await f.vault.rename('Note.md', 'C.md');
    await expect(actions.placementMoved(ROOT_A, 'C.md')).rejects.toThrow('lost reply');
    expect(api.renameRoot).not.toHaveBeenCalled();
    await f.vault.rename('C.md', 'E.md');
    await expect(actions.placementMoved(ROOT_A, 'E.md')).rejects.toThrow('offline');
    await actions.retryPending();
    const local = server === 'C.md';
    const path = local ? 'E.md' : server;
    expect(f.engine.rootRecord(ROOT_A)?.path).toBe(path);
    expect(await f.vault.readText(path)).toBe('alpha');
    expect(api.putPlacement).toHaveBeenCalledTimes(local ? 3 : 2);
    if (local) expect(api.putPlacement).toHaveBeenLastCalledWith(ROOT_A, 'E.md');
    expect(api.renameRoot.mock.calls).toEqual(local ? [[ROOT_A, 'E.md']] : []);
    expect(f.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
  });

  it('failed remote placement keeps routing at the moved path and retries across restart', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    const first = actionFixture(fixture, async () => null);
    first.api.putPlacement.mockRejectedValueOnce(new Error('offline'));
    fixture.engine.setRootActions(first.actions);

    await fixture.vault.rename('A', 'C');
    fixture.vault.emit({ type: 'rename', oldPath: 'A', path: 'C', kind: 'folder' });
    await waitFor(() => first.api.putPlacement.mock.calls.length === 1, 'placement request was not attempted');
    await waitFor(() => fixture.engine.rootRecord(ROOT_A)?.path === 'C', 'local placement did not follow disk');
    expect(fixture.engine.rootForPath('C/Note.md')).toBe(fixture.engine.runtime(ROOT_A));
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toMatchObject({ path: 'C', name: 'C' });
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement?.intentId).toMatch(/^[0-9a-f]{32}$/);

    first.actions.stop();
    await fixture.engine.stop();
    const restarted = engineFixture({ idb: fixture.idb, registry: fixture.registry,
      vault: fixture.vault, api: fixture.api });
    const second = actionFixture(restarted, async () => null, first.api);
    restarted.engine.setRootActions(second.actions);
    await restarted.engine.startAll();
    await second.actions.retryPending();

    expect(restarted.engine.rootRecord(ROOT_A)?.path).toBe('C');
    expect(restarted.engine.rootForPath('C/Note.md')).toBe(restarted.engine.runtime(ROOT_A));
    expect(restarted.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
    expect(first.api.putPlacement).toHaveBeenLastCalledWith(ROOT_A, 'C');
    expect(first.api.renameRoot).toHaveBeenCalledWith(ROOT_A, 'C');
  });

  it.each([false, true])('retry sweep sends only the current placement after a newer move (already completed: %s)', async (completed) => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    await fixture.engine.stagePlacement(ROOT_A, 'Blocking', 'Blocking');
    await fixture.engine.stagePlacement(ROOT_B, 'Old', 'Old');
    const blocker = deferred<void>();
    const newer = deferred<void>();
    let remotePath = 'B';
    let remoteName = 'B';
    const action = actionFixture(fixture, async () => null);
    action.api.putPlacement.mockImplementation(async (rootId, path) => {
      if (rootId === ROOT_A) await blocker.promise;
      else {
        if (path === 'New') await newer.promise;
        remotePath = path;
      }
    });
    action.api.renameRoot.mockImplementation(async (id, name) => {
      if (id === ROOT_B) remoteName = name;
      return {
        id, name, kind: 'folder', role: 'owner', ownerName: 'Me', parent: null, leadRootId: null,
      };
    });

    // The sweep discovers Old, then waits on the earlier root before visiting it.
    const retrying = action.actions.retryPending();
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'Blocking'));
    const moving = action.actions.placementMoved(ROOT_B, 'New');
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_B, 'New'));
    if (completed) {
      newer.resolve();
      await moving;
    }
    blocker.resolve();
    if (!completed) {
      await vi.waitFor(() => expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined());
      expect(action.api.putPlacement.mock.calls.filter(([rootId]) => rootId === ROOT_B))
        .toEqual([[ROOT_B, 'New']]);
      newer.resolve();
    }
    await Promise.all([retrying, moving]);

    expect(action.api.putPlacement.mock.calls.filter(([rootId]) => rootId === ROOT_B))
      .toEqual([[ROOT_B, 'New']]);
    expect(action.api.renameRoot.mock.calls.filter(([rootId]) => rootId === ROOT_B))
      .toEqual([[ROOT_B, 'New']]);
    expect(remotePath).toBe('New');
    expect(remoteName).toBe('New');
    expect((await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_B)?.pendingPlacement)
      .toBeUndefined();
  });

  it('serializes placement calls so the newest intent commits remotely last and clears pending last', async () => {
    const fixture = await twoRootFixture();
    await fixture.engine.startAll();
    const remoteA = deferred<void>();
    const remoteB = deferred<void>();
    const renameA = deferred<void>();
    let remotePath = 'A';
    let remoteName = 'A';
    const action = actionFixture(fixture, async () => null);
    action.api.putPlacement.mockImplementation(async (_rootId, path) => {
      if (path === 'C') {
        await remoteA.promise;
        remotePath = path;
      } else if (path === 'D') {
        await remoteB.promise;
        remotePath = path;
      }
    });
    action.api.renameRoot.mockImplementation(async (id, name) => {
      if (name === 'C') await renameA.promise;
      remoteName = name;
      return {
        id, name, kind: 'folder', role: 'owner', ownerName: 'Me', parent: null, leadRootId: null,
      };
    });
    fixture.engine.setRootActions(action.actions);

    const movingToA = action.actions.placementMoved(ROOT_A, 'C');
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'C'));
    const movingToB = action.actions.placementMoved(ROOT_A, 'D');
    await vi.waitFor(() => expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement)
      .toMatchObject({ path: 'D' }));
    expect(action.api.putPlacement).not.toHaveBeenCalledWith(ROOT_A, 'D');

    remoteA.resolve();
    await vi.waitFor(() => expect(action.api.renameRoot).toHaveBeenCalledWith(ROOT_A, 'C'));
    expect(action.api.putPlacement).not.toHaveBeenCalledWith(ROOT_A, 'D');
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toMatchObject({ path: 'D', name: 'D' });
    renameA.resolve();
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'D'));
    expect(remotePath).toBe('C');
    expect(remoteName).toBe('C');
    expect((await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_A)?.pendingPlacement)
      .toMatchObject({ path: 'D', name: 'D' });

    remoteB.resolve();
    await Promise.all([movingToA, movingToB]);
    expect(action.api.putPlacement.mock.calls).toEqual([
      [ROOT_A, 'C'],
      [ROOT_A, 'D'],
    ]);
    expect(remotePath).toBe('D');
    expect(remoteName).toBe('D');
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
    expect((await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_A)?.pendingPlacement)
      .toBeUndefined();
  });

  it('sends a newer placement after the in-flight intent fails and never retries the superseded intent', async () => {
    const fixture = await twoRootFixture({ roleA: 'editor' });
    await fixture.engine.startAll();
    const remoteA = deferred<void>();
    const remoteB = deferred<void>();
    let remotePath = 'A';
    const action = actionFixture(fixture, async () => null);
    action.api.putPlacement.mockImplementation(async (_rootId, path) => {
      if (path === 'C') await remoteA.promise;
      else if (path === 'D') {
        await remoteB.promise;
        remotePath = path;
      }
    });
    fixture.engine.setRootActions(action.actions);

    const movingToA = action.actions.placementMoved(ROOT_A, 'C');
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'C'));
    const movingToB = action.actions.placementMoved(ROOT_A, 'D');
    await vi.waitFor(() => expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement)
      .toMatchObject({ path: 'D' }));
    expect(action.api.putPlacement).not.toHaveBeenCalledWith(ROOT_A, 'D');

    remoteA.reject(new Error('A failed'));
    await vi.waitFor(() => expect(action.api.putPlacement).toHaveBeenCalledWith(ROOT_A, 'D'));
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toMatchObject({ path: 'D' });
    expect((await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_A)?.pendingPlacement)
      .toMatchObject({ path: 'D' });

    remoteB.resolve();
    await Promise.all([movingToA, movingToB]);
    await action.actions.retryPending();
    expect(action.api.putPlacement.mock.calls).toEqual([
      [ROOT_A, 'C'],
      [ROOT_A, 'D'],
    ]);
    expect(remotePath).toBe('D');
    expect(fixture.engine.rootRecord(ROOT_A)?.pendingPlacement).toBeUndefined();
  });

  it('pins vault-top placement changes to the current path in both directions', async () => {
    const fixture = await twoRootFixture();
    const held = await fixture.registry.roots();
    for (const item of held) await fixture.registry.putRoot({ ...item,
      ...(item.rootId === ROOT_A ? { path: '' } : {}), state: 'setting-up' });
    await fixture.engine.startAll();

    expect(await fixture.engine.moveRootLocally(ROOT_A, 'Moved')).toBe(false);
    expect(await fixture.engine.moveRootLocally(ROOT_B, '')).toBe(false);
    expect(fixture.engine.rootRecord(ROOT_A)?.path).toBe('');
    expect(fixture.engine.rootRecord(ROOT_B)?.path).toBe('B');
  });

  it('root removed with unsynced edits clears the placement and a later root add restores it', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const fixture = await twoRootFixture({ roleA: 'editor' });
    const cleanText = 'clean server note';
    fixture.nodes.get(ROOT_A)!.push(nodeView(NOTE_CLEAN, 'Clean.md', 'note', await hash(cleanText)));
    const pending = new Y.Doc();
    pending.getText('content').insert(0, 'unsynced edit');
    const seeded = await openLocalStore('store-a', fixture.idb);
    await seeded.appendUpdate(NOTE_A, Y.encodeStateAsUpdate(pending));
    await seeded.mutate({ putNodes: [localNode(NOTE_CLEAN, 'Clean.md', 'note',
      await hash(cleanText), cleanText.length)] });
    seeded.close();
    pending.destroy();
    await fixture.vault.writeText('A/Note.md', 'unsynced edit');
    await fixture.vault.writeText('A/Clean.md', cleanText);
    fixture.api.getFeed = vi.fn(async (rootId, after) => ({
      events: [], last_seq: after, reset: rootId === ROOT_A,
    }));
    await fixture.engine.startAll();
    const pages = [{
      events: [{ seq: 1, kind: 'root.removed' as const, rootId: ROOT_A, root: null, placement: null }],
      cursor: 1, reset: false,
    }, {
      events: [{ seq: 2, kind: 'root.added' as const, rootId: ROOT_A,
        root: {
          id: ROOT_A, name: 'A', kind: 'folder' as const, role: 'editor' as const, ownerName: 'Owner',
          parent: null, leadRootId: null,
        },
        placement: 'A' }],
      cursor: 2, reset: false,
    }];
    let availableCursor = 1;
    const accountApi = {
      getAccountFeed: vi.fn(async (after: number) => pages.find((page) =>
        page.cursor > after && page.cursor <= availableCursor) ?? { events: [], cursor: after, reset: false }),
      listRoots: vi.fn(async () => []),
      listPlacements: vi.fn(async () => []),
    };
    const account = new AccountSync(fixture.engine, fixture.registry, accountApi,
      { onAccount: () => () => undefined } as never, new RootActionCoordinator(), new FakeClock());

    const roots = fixture.visibleRoots;
    fixture.visibleRoots = roots.filter(({ id }) => id !== ROOT_A);
    await account.catchUp();
    expect(await fixture.vault.pathExists('A')).toBe(false);
    expect(fixture.vault.calls.filter((call) => call.method === 'trash')).toEqual([]);
    fixture.visibleRoots = roots;
    expect(await fixture.vault.pathExists('A/Note.md')).toBe(false);
    expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
    expect(fixture.engine.runtime(ROOT_A)).toBeNull();
    expect(fixture.engine.runtime(ROOT_B)).not.toBeNull();

    fixture.nodes.set(ROOT_A, [nodeView(REMOTE_FOLDER, 'Restored', 'folder')]);
    availableCursor = 2;
    await account.catchUp();
    const restored = fixture.engine.rootRecord(ROOT_A);
    expect(restored).not.toBeNull();
    expect(fixture.engine.runtime(ROOT_A)).not.toBeNull();
    expect(await fixture.vault.pathExists(`${restored!.path}/Restored`)).toBe(true);
    expect(await fixture.vault.readText('B/Note.md')).toBe('bravo');
  });
});

interface StartupProbe {
  deps: FileManagerDeps;
  startState: FileManagerStartState;
  waitForLaneJobs(keys?: ReadonlySet<string>, throwErrors?: boolean): Promise<void>;
  updateStart(retry: 'arm' | 'clear' | 'keep', state?: FileManagerStartState, attempt?: number): void;
}

function parentTree(engine: SyncEngine) {
  return (engine.runtime(ROOT_A)! as unknown as { tree: import('../src/sync/tree').TreeSync }).tree;
}

async function nestedFixture(standalone: boolean, role: RootRecord['role'] = 'owner') {
  const f = await twoRootFixture({ roleA: role });
  const records = await f.registry.roots();
  const nestedRecord = records.find(({ rootId }) => rootId === ROOT_B)!;
  nestedRecord.role = role; nestedRecord.ownerName = 'Owner';
  await f.registry.putRoot(nestedRecord);
  const parent = records.find(({ rootId }) => rootId === ROOT_A)!;
  const nested: RootInfo = { id: ROOT_B, name: 'Shared', kind: 'folder', role, ownerName: 'Owner',
    parent: { rootId: ROOT_A, mountNodeId: REMOTE_FOLDER }, leadRootId: null };
  const outer: RootInfo = { id: ROOT_A, name: 'A', kind: 'folder', role, ownerName: 'Owner', parent: null, leadRootId: null };
  const mount: NodeView = { ...nodeView(REMOTE_FOLDER, 'Shared', 'folder'), mount: { rootId: ROOT_B, kind: 'folder' } };
  f.nodes.get(ROOT_A)!.push(mount);
  f.api.listRoots = async () => [outer, nested];
  if (!standalone) {
    await f.registry.deleteRoot(ROOT_B);
    await f.vault.trash('B');
    f.nodes.set(ROOT_B, [nodeView(NOTE_KEEP, 'Inside', 'folder')]);
  }
  f.vault.calls.length = 0;
  return { ...f, parent, nested, outer, mount, standalone: standalone ? records.find(({ rootId }) => rootId === ROOT_B)! : null };
}

/** The restore fixtures have a confirmed server copy and no document pass issuer. */
async function seedSyncedNote(store: LocalStore, nodeId: string, text: string): Promise<void> {
  const node = (await store.nodes()).find((entry) => entry.id === nodeId)!;
  const synced = new Y.Doc();
  synced.getText('content').insert(0, text);
  const update = Y.encodeStateAsUpdate(synced);
  synced.destroy();
  await store.mutate({
    putNodes: [{ ...node, diskBaseline: update, noteUploadsTracked: true }],
    appendUpdates: [{ nodeId, update }],
  });
}

/** R (holding the mount `Shared` of N) placed at `{folder}/A`, optionally inside a whole-vault root W. */
async function placedNestedFixture(folder: string, role: RootRecord['role'], wholeVault = false) {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const f = await nestedFixture(true, role);
  const top = folder === '' ? 'A' : `${folder}/A`;
  if (top !== 'A') {
    await f.registry.putRoot({ ...f.parent, path: top });
    await f.vault.rename('A', top);
  }
  const cached = await openLocalStore('store-b', f.idb);
  await seedSyncedNote(cached, NOTE_B, 'bravo');
  cached.close();
  if (wholeVault) {
    await f.registry.putRoot({ rootId: ROOT_W, name: 'Vault', kind: 'folder', role: 'owner', ownerName: 'Owner',
      storeName: 'store-w', path: '', state: 'active' });
    const store = await openLocalStore('store-w', f.idb);
    await store.setBinding(rootBinding(ROOT_W, 'Vault', 'owner', 'Owner'));
    await store.mutate({ putNodes: [localNode(FOLDER_W, folder, 'folder', null, 0)] });
    store.close();
    f.nodes.set(ROOT_W, [nodeView(FOLDER_W, folder, 'folder')]);
    const whole: RootInfo = { id: ROOT_W, name: 'Vault', kind: 'folder', role: 'owner', ownerName: 'Owner',
      parent: null, leadRootId: null };
    f.api.listRoots = async () => [f.outer, f.nested, whole];
  }
  f.vault.calls.length = 0;
  return f;
}

/** R holds `Container/Own.md` and the mount `Container/Shared` of N (`Note.md`). */
async function containerFixture(role: RootRecord['role'] = 'owner') {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const f = await nestedFixture(true, role);
  const own = 'own text';
  f.mount.parent_id = CONTAINER_A;
  f.nodes.get(ROOT_A)!.unshift(nodeView(CONTAINER_A, 'Container', 'folder'),
    { ...nodeView(NOTE_OWN, 'Own.md', 'note', await hash(own)), parent_id: CONTAINER_A });
  const store = await openLocalStore('store-a', f.idb);
  await store.mutate({ putNodes: [localNode(CONTAINER_A, 'Container', 'folder', null, 0),
    { ...localNode(NOTE_OWN, 'Container/Own.md', 'note', await hash(own), own.length), name: 'Own.md', parentId: CONTAINER_A }] });
  store.close();
  for (const [name, id, text] of [['store-a', NOTE_OWN, own], ['store-b', NOTE_B, 'bravo']] as const) {
    // The server copy a refused delete restores from.
    const cached = await openLocalStore(name, f.idb);
    await seedSyncedNote(cached, id, text);
    cached.close();
  }
  await f.vault.writeText('A/Container/Own.md', own);
  f.vault.calls.length = 0;
  return f;
}

function refuseParentDeletes(f: Awaited<ReturnType<typeof nestedFixture>>): void {
  vi.mocked(f.api.applyOps).mockImplementation(async (rootId, operations) => ({
    results: operations.map((operation) => ({
      op_id: operation.op_id,
      status: rootId === ROOT_A && operation.type === 'delete' ? 'nested_root' as const : 'ok' as const,
      node: f.nodes.get(rootId)?.find(({ id }) => id === operation.node_id) ?? null,
    })),
  }));
}

function emitDeletes(vault: MemoryVault, paths: readonly string[]): void {
  for (const path of paths) vault.emit({ type: 'delete', path, kind: path.endsWith('.md') ? 'file' : 'folder' });
}

function deleteOps(f: Pick<ReturnType<typeof engineFixture>, 'api'>) {
  return vi.mocked(f.api.applyOps).mock.calls.flatMap(([rootId, operations]) =>
    operations.filter(({ type }) => type === 'delete').map((operation) => ({ rootId, operation })));
}

/** Waits until R has no queued operation, then lets any later routed work run. */
async function parentSettled(f: Pick<ReturnType<typeof engineFixture>, 'engine'>): Promise<void> {
  await waitForAsync(async () => (await f.engine.runtime(ROOT_A)!.store.queued()).length === 0, 'parent queue did not drain');
  await delay(40);
}

async function failedAttachmentsFixture() {
  const fixture = await twoRootFixture();
  const bytes = new TextEncoder().encode('remote bytes');
  const content = { version_id: VERSION_A, sha256: await sha256Bytes(bytes), size: bytes.length, seq: 1 };
  fixture.nodes.get(ROOT_A)!.push(nodeView(FILE_A, 'asset.bin', 'file', null, content));
  const store = await openLocalStore('store-a', fixture.idb);
  await store.mutate({ putNodes: [{ ...localNode(FILE_A, 'asset.bin', 'file', content.sha256, bytes.length),
    contentVersionId: VERSION_A, contentSize: bytes.length, contentSeq: 1 }] });
  store.close();
  fixture.api.downloadRange = vi.fn(async () => bytes);
  const start = FileManager.prototype.start;
  let injected = false;
  vi.spyOn(FileManager.prototype, 'start').mockImplementation(function (this: FileManager, waitForTransfers) {
    const deps = (this as unknown as { deps: FileManagerDeps }).deps;
    if (deps.vaultId === ROOT_A && !injected) {
      injected = true;
      vi.spyOn(deps.adapter, 'stat').mockRejectedValueOnce(new Error('disk temporarily unavailable'));
    }
    return start.call(this, waitForTransfers);
  });
  await fixture.engine.startAll();
  await vi.waitFor(() => expect(fixture.engine.status().roots.get(ROOT_A)).toMatchObject({
    state: 'error', lastError: 'Could not initialize attachments: disk temporarily unavailable',
  }));
  return fixture;
}

interface FixtureOptions {
  idb: IDBFactory;
  registry: Registry;
  vault: MemoryVault;
  api: SyncEngineApi;
  deleteStore?: (name: string) => Promise<void>;
  isMobile?: boolean;
  scope?: { serviceUrl: string; userId: string };
  defaultClock?: boolean;
  openPaths?: string[];
}

function engineFixture(options: FixtureOptions) {
  const stores = new Map<string, LocalStore>();
  const deleted: string[] = [];
  const feedSockets: Socket[] = [];
  const docSockets: HocuspocusProviderWebsocket[] = [];
  const clock = new FakeClock();
  const engine = new SyncEngine({
    api: options.api,
    registry: options.registry,
    openStore: async (name) => {
      const store = await openLocalStore(name, options.idb);
      stores.set(name, store);
      return store;
    },
    deleteStore: options.deleteStore ?? (async (name) => { deleted.push(name); }),
    adapter: options.vault,
    serviceUrl: options.scope?.serviceUrl ?? SERVICE_URL,
    userId: options.scope?.userId ?? USER_ID,
    deviceName: 'Laptop',
    deviceSessionId: SESSION_ID,
    ...(options.openPaths && { openNotes: { current: () => options.openPaths!, onChange: () => () => undefined } }),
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
    ...(options.defaultClock === true ? {} : { clock }),
    createThumbnailRenderer: () => ({ render: async () => null }),
    ...(options.isMobile === undefined ? {} : { isMobile: options.isMobile }),
  });
  engines.push(engine);
  return { engine, stores, deleted, feedSockets, docSockets, clock,
    idb: options.idb, registry: options.registry, vault: options.vault, api: options.api };
}

async function alternatingFixture() {
  const f = await cleanupFixture(true);
  const inner = { ...f.keep, rootId: NOTE_OWN, name: 'Inner', path: 'A/Keep/Lost/Inner', storeName: 'inner' };
  await f.registry.putRoot(inner);
  f.visible.set(inner.rootId, { ...f.visible.get(ROOT_OTHER)!, id: inner.rootId, name: inner.name });
  await f.vault.writeText(`${inner.path}/Mine`, 'private');
  return { ...f, inner };
}

// These low-level tests drive the individual locked phases themselves, including on restart.
async function startForSweep(engine: SyncEngine) {
  const recovery = vi.spyOn(engine, 'resumeCleanups').mockResolvedValueOnce();
  try { await engine.startAll(); } finally { recovery.mockRestore(); }
}

// Manual phase fixtures skip runtime startup. Observe the real vault objects
// before the loss, exactly once on the initiating engine.
async function observeGrantedTops(engine: SyncEngine, roots: RootRecord[]) {
  await engine['livePlacements'].refresh();
  for (const root of roots) engine['livePlacements'].observeGrant(root);
}

async function cleanupFixture(withLostChild = false, reason: CleanupIntent['reason'] = 'removed', mismatch?: Partial<RootRecord>) {
  const f = await twoRootFixture({ roleA: 'editor' });
  const [parent, nested] = await f.registry.roots();
  const lost: RootRecord = { ...parent!, state: 'leaving' };
  // Pause these committed survivors for the manual phase tests without making them provisional.
  const mount: RootRecord = { ...nested!, state: 'leaving', name: 'Shared', path: 'A/Shared',
    mount: { parentRootId: ROOT_A, mountNodeId: REMOTE_FOLDER } };
  const keep: RootRecord = { ...nested!, state: 'leaving', rootId: ROOT_OTHER, path: 'A/Keep',
    name: 'Keep', ownerName: 'Me', storeName: 'independent' };
  const roots = [lost];
  if (withLostChild) {
    roots.push({ ...lost, rootId: ROOT_W, path: 'A/Keep/Lost', storeName: 'lost-child' });
    await f.vault.writeText('A/Keep/Lost/Secret', 'lost');
  }
  for (const root of [...roots, mount, keep]) await f.registry.putRoot(root);
  await f.vault.rename('B', 'A/Shared');
  await f.vault.writeText('A/Keep/Own.md', 'own');
  await f.vault.writeText('A/Keep/Sub/Extra', 'private');
  const visible = new Map<string, RootInfo>([mount, keep].map((record) => [record.rootId,
    { ...record, id: record.rootId, parent: null, leadRootId: null, ownerName: record.ownerName || 'Owner' }]));
  f.api.listRoots = async () => [...visible.values()];
  const intent: CleanupIntent = { id: OP_A, leadRootId: ROOT_A, reason, roots, count: 0, moves: [], cleared: [], noticeClaimed: false };
  await observeGrantedTops(f.engine, roots);
  // Seed an older journal's conflicting registration before publication is fenced.
  if (mismatch) await f.registry.putRoot({ ...roots[1]!, ...mismatch });
  await f.registry.putCleanup(intent);
  await startForSweep(f.engine);
  f.vault.calls.length = 0;
  const sweep = async (record: RootRecord, protectedPaths: string[]) => {
    return sweepPlacement({ record, adapter: f.vault, protectedPaths,
      partial: { located: () => f.engine['livePlacements'].continuous(record), unlocated: () => false, removeFiles: vi.fn() },
      current: async () => (await f.registry.roots()).find((r) => r.rootId === record.rootId) ?? null,
      receipts: new PluginDeleteReceipts(), tracked: [], createdFolders: () => f.registry.createdFolders(),
      byteBudget: f.engine['byteBudget'], hostError: vi.fn() });
  };
  const relocateAndSweep = async (...targets: RootRecord[]) => {
    const { results } = await f.engine.relocateAndSweep(intent, visible, new Map(targets.map((root) => [root.rootId, []])), true);
    return [...results.values()];
  };
  const sweepChildAndRelocate = () => f.engine.relocateAndSweep(intent, visible, new Map([[ROOT_W, []]]), true);
  return { ...f, visible, intent, lost, keep, sweep, relocateAndSweep, sweepChildAndRelocate };
}

async function twoRootFixture(options: { roleA?: RootRecord['role']; openPaths?: string[]; textA?: string } = {}) {
  const idb = new IDBFactory();
  const installId = `roots-${Math.random()}`;
  const registry = await openRegistry(installId, idb);
  registries.push(registry);
  const roleA = options.roleA ?? 'owner';
  const textA = options.textA ?? 'alpha';
  const records: RootRecord[] = [
    { rootId: ROOT_A, name: 'A', kind: 'folder', role: roleA, ownerName: 'Owner',
      storeName: 'store-a', path: 'A', state: 'active' },
    { rootId: ROOT_B, name: 'B', kind: 'folder', role: 'owner', ownerName: '',
      storeName: 'store-b', path: 'B', state: 'active' },
  ];
  for (const record of records) await registry.putRoot(record);
  const vault = new MemoryVault({ 'A/Note.md': textA, 'B/Note.md': 'bravo' });
  const nodes = new Map<string, NodeView[]>([
    [ROOT_A, [nodeView(NOTE_A, 'Note.md', 'note', await hash(textA))]],
    [ROOT_B, [nodeView(NOTE_B, 'Note.md', 'note', await hash('bravo'))]],
  ]);
  for (const [record, noteId, text] of [[records[0]!, NOTE_A, textA], [records[1]!, NOTE_B, 'bravo']] as const) {
    const store = await openLocalStore(record.storeName, idb);
    await store.setBinding(rootBinding(record.rootId, record.name, record.role, record.ownerName));
    await store.mutate({ putNodes: [localNode(noteId, 'Note.md', 'note', await hash(text), text.length)] });
    store.close();
  }
  const api = apiFixture(nodes);
  let visibleRoots = records.map((record) => ({ id: record.rootId, name: record.name,
    role: record.role, ownerName: record.ownerName, kind: record.kind, parent: null, leadRootId: null }));
  api.listRoots = async () => visibleRoots;
  const base = engineFixture({ idb, registry, vault, api, ...(options.openPaths && { openPaths: options.openPaths }) });
  return { ...base, installId, idb, registry, vault, api, nodes, textA,
    get visibleRoots() { return visibleRoots; },
    set visibleRoots(value) { visibleRoots = value; } };
}

function configureRelay(f: Awaited<ReturnType<typeof twoRootFixture>>, server: Awaited<ReturnType<typeof startTestServer>>) {
  for (const [id, value] of [[NOTE_A, f.textA], [NOTE_B, 'bravo']] as const) {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, value);
    server.kapi.documents.set(id, Y.encodeStateAsUpdate(doc));
    doc.destroy();
  }
  f.api.capabilities = async () => ({ ...capabilities(), sync: { url: server.url } });
  f.api.issuePasses = async (ids) => ({ passes: ids.map((id) => {
    const now = Math.floor(Date.now() / 1000);
    return { node_id: id, mode: 'edit' as const, expires_in: 300, pass: server.keys.mintPass({
      sub: USER_ID, sid: SESSION_ID, doc: id, mode: 'edit', iat: now, exp: now + 300 }) };
  }) });
}

async function attachTwoRoots(f: Awaited<ReturnType<typeof twoRootFixture>>, server: Awaited<ReturnType<typeof startTestServer>>) {
  configureRelay(f, server);
  await f.engine.startAll();
  const a = f.engine.runtime(ROOT_A)!;
  const b = f.engine.runtime(ROOT_B)!;
  const shared = await a.attach(NOTE_A, 'live');
  const owner = await b.attach(NOTE_B, 'live');
  return { a, b, shared, owner };
}

function apiFixture(nodes: Map<string, NodeView[]>): SyncEngineApi {
  return {
    listVaults: async () => ({ vaults: [] }),
    listRoots: async () => [...nodes.keys()].map((id) => ({
      id, name: id, role: 'owner', ownerName: '', kind: 'folder', parent: null, leadRootId: null,
    })),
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
  message(value: unknown): void {
    this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) });
  }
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
  return { id, parent_id: null, name, kind, revision: 1, text_sha256: textSha256, content, mount: null };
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

function captureTrash(vault: MemoryVault): string[] {
  const trash = vault.trash.bind(vault);
  const trashed: string[] = [];
  vi.spyOn(vault, 'trash').mockImplementation(async (path) => {
    trashed.push(await vault.readText(path));
    await trash(path);
  });
  return trashed;
}

async function tick(): Promise<void> { await Promise.resolve(); await Promise.resolve(); }

function actionFixture(
  fixture: Pick<ReturnType<typeof engineFixture>, 'engine' | 'registry' | 'api'>,
  prompt: ConstructorParameters<typeof RootActions>[0]['prompt'],
  existingApi?: ReturnType<typeof actionApiFixture>,
) {
  const api = existingApi ?? actionApiFixture(fixture.api);
  const coordinator = new RootActionCoordinator();
  const actions = new RootActions({
    engine: fixture.engine, registry: fixture.registry, api,
    prompt: async (request) => request.onProgress
      ? new Promise((resolve) => request.signal!.addEventListener('abort', () => resolve(null)))
      : prompt(request),
    coordinator,
  });
  return { actions, api, coordinator };
}

function actionApiFixture(engineApi: SyncEngineApi) {
  return {
    createRoot: vi.fn(async (id: string, name: string, kind: 'folder' | 'file') => ({
      id, name, kind, role: 'owner' as const, ownerName: 'Me', parent: null, leadRootId: null,
    })),
    putPlacement: vi.fn(async (_rootId: string, _path: string): Promise<void> => undefined),
    renameRoot: vi.fn(async (id: string, name: string) => ({
      id, name, kind: 'folder' as const, role: 'owner' as const, ownerName: 'Me',
      parent: null, leadRootId: null,
    })),
    trashRoot: vi.fn(async () => undefined),
    leave: vi.fn(async () => undefined),
    acceptInvitation: vi.fn(),
    myInvitations: vi.fn(async () => ({ invitations: [] })),
    listRoots: vi.fn(() => engineApi.listRoots?.() ?? Promise.resolve([])),
    listPlacements: vi.fn(async (): Promise<Placement[]> => []), splitRoot: vi.fn(), invite: vi.fn(), grantCompanions: vi.fn(),
  };
}

function removeCleanupEngine(engine: SyncEngine): void {
  const index = engines.indexOf(engine);
  if (index >= 0) engines.splice(index, 1);
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('database deletion failed'));
    request.onblocked = () => reject(new Error('database deletion blocked'));
  });
}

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

async function fileRootFixture(role: RootRecord['role'] = 'owner') {
  const fixture = await twoRootFixture({ roleA: role });
  const record = (await fixture.registry.roots()).find(({ rootId }) => rootId === ROOT_A)!;
  await fixture.registry.putRoot({ ...record, kind: 'file', name: 'Note.md', path: 'Note.md' });
  await fixture.vault.rename('A/Note.md', 'Note.md');
  return fixture;
}
