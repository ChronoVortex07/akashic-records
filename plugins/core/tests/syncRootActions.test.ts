import { IDBFactory } from 'fake-indexeddb';
import { Notice, type App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BindingPlan } from '../src/sync/binding';
import { AccountSync } from '../src/sync/accountSync';
import { SyncEngine, type SyncEngineApi } from '../src/sync/engine';
import type { RootFeed } from '../src/sync/feed';
import { DocManager } from '../src/sync/docs';
import { sha256Bytes } from '../src/sync/hash';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { SyncApiError } from '../src/sync/api';
import { SplitBusyError, RootActions, type RootActionEngine, type RootActionPrompt } from '../src/sync/rootActions';
import { openRegistry, type Registry, type RootRecord } from '../src/sync/registry';
import type { RootInfo } from '../src/sync/rootsContract';
import { openLocalStore, type Binding, type FileState, type LocalNode } from '../src/sync/store';
import { NOOP_FILE_HOOKS, TreeSync } from '../src/sync/tree';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import { MemoryVault } from './memoryVault';
import { deferred, FakeClock, flush } from './helpers';
import { FakeEl } from './stubs/obsidian';

const ROOT = '11111111111111111111111111111111';
const OTHER = '22222222222222222222222222222222';
const INVITE = '33333333333333333333333333333333';
const LABS_NODE = '44444444444444444444444444444444';
const EMPTY_PLAN: BindingPlan = {
  identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0, reservedLocalPaths: [],
};

afterEach(() => vi.unstubAllGlobals());

describe('RootActions share item', () => {
  const target = { rootId: ROOT, rel: 'Labs', name: 'Labs', kind: 'folder' as const };
  const invite = { email: 'sam@example.com', role: 'editor' as const, withRoots: [] as string[] };

  it('first invite on a sub-item splits once then invites', async () => {
    const f = setup();
    const nested = await f.actions.shareItem(target, invite);
    expect(f.api.splitRoot).toHaveBeenCalledExactlyOnceWith(ROOT, LABS_NODE, expect.stringMatching(/^[0-9a-f]{32}$/),
      expect.stringMatching(/^[0-9a-f]{32}$/), expect.any(Object));
    const newRootId = vi.mocked(f.api.splitRoot).mock.calls[0]![2];
    expect(nested).toBe(newRootId);
    expect(f.api.invite).toHaveBeenCalledExactlyOnceWith(newRootId, 'sam@example.com', 'editor', [], expect.any(Object));
    // The dialog now targets the nested root top: no further split.
    const mounted = { ...record(nested, 'Labs'), path: 'Projects/Labs', mount: { parentRootId: ROOT, mountNodeId: LABS_NODE } };
    f.engine.rootRecord.mockImplementation((id) => id === nested ? mounted : record());
    f.engine.rootForPath.mockReturnValue(mounted);
    await f.actions.shareItem({ ...target, rootId: nested, rel: '' }, invite);
    expect(f.api.splitRoot).toHaveBeenCalledTimes(1);
    expect(f.api.invite).toHaveBeenLastCalledWith(newRootId, 'sam@example.com', 'editor', [], expect.any(Object));
  });

  it('a root top is invited directly without a split', async () => {
    const f = setup();
    expect(await f.actions.shareItem({ ...target, rel: '' }, invite)).toBe(ROOT);
    expect(f.api.splitRoot).not.toHaveBeenCalled();
    expect(f.api.invite).toHaveBeenCalledExactlyOnceWith(ROOT, 'sam@example.com', 'editor', [], expect.any(Object));
  });

  it('a retried split replays the same intent', async () => {
    const f = setup();
    vi.mocked(f.api.invite).mockRejectedValueOnce(new SyncApiError('network', 'offline'));
    await expect(f.actions.shareItem(target, invite)).rejects.toThrow('offline');
    await f.actions.shareItem(target, invite);
    const [first, second] = vi.mocked(f.api.splitRoot).mock.calls;
    expect(second!.slice(0, 4)).toEqual(first!.slice(0, 4));
    expect(f.api.invite).toHaveBeenCalledTimes(2);
  });

  it('a split whose answer could not be read keeps its intent for the retry', async () => {
    const f = setup();
    // The server may have applied the split; only the same intent replays it to success.
    vi.mocked(f.api.splitRoot).mockRejectedValueOnce(new SyncApiError('invalid_response', 'unreadable'));
    await expect(f.actions.shareItem(target, invite)).rejects.toThrow('unreadable');
    await f.actions.shareItem(target, invite);
    const [first, second] = vi.mocked(f.api.splitRoot).mock.calls;
    expect(second!.slice(0, 4)).toEqual(first!.slice(0, 4));
    expect(f.api.invite).toHaveBeenCalledOnce();
  });

  it('split busy retries then one notice', async () => {
    const clock = new FakeClock();
    const f = setup(record(), undefined, clock);
    (Notice as unknown as { messages: string[] }).messages.length = 0;
    vi.mocked(f.api.splitRoot).mockRejectedValue(new SyncApiError('split_busy', 'busy'));
    let failure: unknown = null;
    const run = f.actions.shareItem(target, invite).catch((error: unknown) => { failure = error; });
    await flush();
    expect(f.api.splitRoot).toHaveBeenCalledTimes(1);
    for (const delay of [1, 2, 4, 8, 16, 32]) {
      clock.advance(delay * 1_000 - 1);
      await flush();
      const before = vi.mocked(f.api.splitRoot).mock.calls.length;
      clock.advance(1);
      await flush();
      expect(vi.mocked(f.api.splitRoot).mock.calls.length).toBe(before + 1);
    }
    expect(failure).toBeNull();
    clock.advance(57_000);
    await flush();
    await run;
    expect(failure).toBeInstanceOf(SyncApiError);
    expect(f.api.splitRoot).toHaveBeenCalledTimes(8);
    expect(f.api.invite).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages)
      .toEqual(['Could not share ‘Labs’ yet. Try again in a moment.']);
    // Every attempt carried the same intent.
    expect(new Set(vi.mocked(f.api.splitRoot).mock.calls.map((call) => call.join()))).toHaveProperty('size', 1);
  });

  it('rejects a role split whose action lifecycle ended during the response', async () => {
    const f = setup();
    f.api.splitRoot.mockImplementationOnce(async () => {
      f.actions.stop();
      return rootInfo('Labs', OTHER);
    });
    await expect(f.actions.splitItem(target)).rejects.toThrow('lifecycle ended');
  });

  it('splitItem splits with the same intent an invite would use and does not invite', async () => {
    const f = setup();
    vi.mocked(f.api.splitRoot).mockRejectedValueOnce(new SyncApiError('network', 'offline'));
    await expect(f.actions.splitItem(target)).rejects.toThrow('offline');
    const nested = await f.actions.splitItem(target);
    const [first, second] = vi.mocked(f.api.splitRoot).mock.calls;
    expect(second!.slice(0, 4)).toEqual(first!.slice(0, 4));
    expect(nested).toBe(first![2]);
    expect(f.api.invite).not.toHaveBeenCalled();
  });

  it('the busy cap throws the already-reported error', async () => {
    const clock = new FakeClock();
    const f = setup(record(), undefined, clock);
    vi.mocked(f.api.splitRoot).mockRejectedValue(new SyncApiError('split_busy', 'busy'));
    let failure: unknown = null;
    const run = f.actions.splitItem(target).catch((error: unknown) => { failure = error; });
    await flush();
    for (const ms of [1, 2, 4, 8, 16, 32, 57]) { clock.advance(ms * 1_000); await flush(); }
    await run;
    expect(failure).toBeInstanceOf(SplitBusyError);
  });

  it('too_deep is not retried and forgets the intent', async () => {
    const f = setup();
    vi.mocked(f.api.splitRoot).mockRejectedValueOnce(new SyncApiError('too_deep', 'deep'));
    await expect(f.actions.shareItem(target, invite)).rejects.toThrow('deep');
    expect(f.api.splitRoot).toHaveBeenCalledTimes(1);
    await f.actions.shareItem(target, invite);
    const [first, second] = vi.mocked(f.api.splitRoot).mock.calls;
    expect(second![2]).not.toBe(first![2]);
  });

  it('a viewer or editor cannot share an item', async () => {
    const f = setup({ ...record(), role: 'editor' });
    await expect(f.actions.shareItem(target, invite)).rejects.toThrow('Sharing requires');
    expect(f.api.splitRoot).not.toHaveBeenCalled();
    expect(f.api.invite).not.toHaveBeenCalled();
  });
});

describe('RootActions', () => {
  it('make Akashic again imports into the same root', async () => {
    const f = setup();
    await f.registry.addLocalItem(ROOT, 'Private');
    f.order.length = 0;
    await f.actions.includeLocalItem(ROOT, 'Private');
    expect(f.order).toEqual(['begin:Private', 'include:Private', 'complete:Private']);
    expect(f.api.createRoot).not.toHaveBeenCalled();
    expect(f.prompt).not.toHaveBeenCalled();
  });

  it('make Akashic again rechecks write access', async () => {
    const selected = record();
    const f = setup(selected);
    await f.registry.addLocalItem(ROOT, 'Private');
    f.order.length = 0;
    selected.role = 'viewer';
    await f.actions.includeLocalItem(ROOT, 'Private');
    expect(f.order).toEqual([]);
    expect(await f.registry.localItems(ROOT)).toEqual(['Private']);
  });

  it.each(['begin', 'include'] as const)('include rechecks write access after %s', async (phase) => {
    const selected = record();
    const f = setup(selected);
    await f.registry.addLocalItem(ROOT, 'Private');
    if (phase === 'begin') vi.mocked(f.registry.beginInclude).mockImplementation(async () => { selected.role = 'viewer'; });
    else f.engine.includeLocalSubtree.mockImplementation(async () => { selected.role = 'viewer'; });
    await expect(f.actions.includeLocalItem(ROOT, 'Private')).rejects.toThrow('Write access');
    if (phase === 'begin') expect(f.engine.includeLocalSubtree).not.toHaveBeenCalled();
    expect(f.registry.completeInclude).not.toHaveBeenCalled();
  });

  it.each(['item', 'ancestor'] as const)('resumes an interrupted include after %s rename and restart', async (rename) => {
    const f = await realStopFixture();
    await f.engine.rootsSettled();
    await f.registry.addLocalItem(ROOT, 'Private');
    await f.registry.completeLocalItem(ROOT, 'Private');
    await f.engine.refreshPlacements();
    await f.vault.createFolder('Projects/Private');
    await f.vault.writeText('Projects/Private/Note.md', 'local edited bytes');
    await f.vault.writeBinary('Projects/Private/a.bin', new Uint8Array([0, 255, 1, 128]));
    let path = 'Projects/Private';
    const bytes = () => Promise.all(['Note.md', 'a.bin'].map((name) => f.vault.readBinary(`${path}/${name}`)));
    const before = await bytes();
    const callsBefore = f.vault.calls.length;
    vi.mocked(f.runtimeApi.applyOps).mockRejectedValue(new Error('offline'));
    const runtime = f.engine.runtime(ROOT)!;
    const handle = runtime.handleChange.bind(runtime);
    vi.spyOn(runtime, 'handleChange').mockImplementationOnce(async (change) => {
      await handle(change);
      throw new Error('interrupted after parent');
    });
    await expect(f.actions.includeLocalItem(ROOT, 'Private')).rejects.toThrow('interrupted after parent');
    expect(await runtime.store.queued()).toMatchObject([{ type: 'create', name: 'Private' }]);
    expect(await f.registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private', including: true, includeId: expect.any(String) }]);
    expect(await bytes()).toEqual(before);
    const from = rename === 'item' ? 'Projects/Private' : 'Projects';
    const to = rename === 'item' ? 'Projects/Renamed' : 'Moved';
    path = rename === 'item' ? to : `${to}/Private`;
    await f.vault.rename(from, to);
    f.vault.emit({ type: 'rename', oldPath: from, path: to, kind: 'folder' });
    await (f.engine as unknown as { changeTail: Promise<void> }).changeTail;
    const rel = rename === 'item' ? 'Renamed' : 'Private';
    expect(await f.registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel, including: true, includeId: expect.any(String) }]);
    expect(await f.registry.localPaths()).toContain(path);
    expect(await f.registry.includePaths()).toContain(path);
    f.actions.stop();
    await f.engine.stop();
    f.registry.close();

    const reopened = await openRegistry('stop-real-engine', f.idb);
    const engine = new SyncEngine({ ...f.engineDeps, registry: reopened });
    const recovered = new RootActions({ engine, registry: reopened, api: f.api, prompt: f.prompt,
      coordinator: new RootActionCoordinator(), clock: new FakeClock() });
    try {
      await engine.startAll();
      const include = vi.spyOn(engine, 'includeLocalSubtree');
      await recovered.retryPending();
      expect(include).toHaveBeenCalledWith(ROOT, rel, expect.any(String));
      expect(await reopened.pendingLocalItems()).toEqual([]);
      expect(await reopened.localItems(ROOT)).toEqual([]);
      expect(await reopened.includePaths()).toEqual([]);
      expect((await engine.runtime(ROOT)!.store.queued()).filter(({ type }) => type === 'create').map(({ name }) => name).sort())
        .toEqual(['Note.md', 'Private', 'a.bin']);
      if (rename === 'item') expect(await engine.runtime(ROOT)!.store.queued()).toContainEqual(
        expect.objectContaining({ type: 'rename', name: 'Renamed' }));
      expect((await engine.runtime(ROOT)!.store.nodes()).map(({ path }) => path))
        .toEqual(expect.arrayContaining([rel, `${rel}/Note.md`, `${rel}/a.bin`]));
      expect(await bytes()).toEqual(before);
      expect(f.vault.calls.slice(callsBefore).filter((call) => 'path' in call && [path, 'Projects/Private'].some((prefix) => call.path.startsWith(prefix))
        && ['trash', 'writeText', 'writeBinary', 'deleteFile', 'processText'].includes(call.method))).toEqual([]);
    } finally {
      recovered.stop();
      await engine.stop();
      f.otherStore.close();
      reopened.close();
    }
  });

  it.each(['note', 'folder'] as const)('refuses %s include after offline Make local until its real tree delete is acknowledged', async (kind) => {
    const f = await realStopFixture(kind === 'folder');
    const rel = kind === 'folder' ? 'Assets' : 'Note.md';
    const path = kind === 'folder' ? 'Projects/Assets/Note.md' : 'Projects/Note.md';
    try {
      await f.engine.rootsSettled();
      const runtime = f.engine.runtime(ROOT)!;
      const before = await f.vault.readBinary(path);
      const apply = vi.mocked(f.runtimeApi.applyOps).getMockImplementation()!;
      vi.mocked(f.runtimeApi.applyOps).mockRejectedValue(new Error('offline'));
      f.prompt.mockResolvedValue('make-local');
      await f.actions.makeLocal(ROOT, rel);
      const queued = await runtime.store.queued();
      expect(queued).toMatchObject([{ type: 'delete', originPath: rel }]);
      const begin = vi.spyOn(f.registry, 'beginInclude');
      await expect(f.actions.includeLocalItem(ROOT, rel)).rejects.toMatchObject({ name: 'PendingLocalDeleteError' });
      expect(begin).not.toHaveBeenCalled();
      expect(await runtime.store.queued()).toEqual(queued);
      expect(await f.registry.localItems(ROOT)).toEqual([rel]);
      expect(await f.registry.pendingLocalItems()).toEqual([]);
      expect(await f.registry.localPaths()).toContain(`Projects/${rel}`);
      expect(await f.vault.readBinary(path)).toEqual(before);

      vi.mocked(f.runtimeApi.applyOps).mockImplementation(apply);
      await (runtime as unknown as { tree: TreeSync }).tree.flush();
      expect(await runtime.store.queued()).toEqual([]);
      expect(await runtime.nodeIdForPath(rel)).toBeNull();
      vi.mocked(f.runtimeApi.applyOps).mockRejectedValue(new Error('offline again'));
      await f.actions.includeLocalItem(ROOT, rel);
      expect(await runtime.store.queued()).toContainEqual(expect.objectContaining({ type: 'create', name: 'Note.md', kind: 'note' }));
      if (kind === 'folder') expect(await runtime.store.queued()).toContainEqual(
        expect.objectContaining({ type: 'create', name: 'Assets', kind: 'folder' }));
      expect(await f.registry.pendingLocalItems()).toEqual([]);
      expect(await f.registry.localItems(ROOT)).toEqual([]);
      expect(await f.registry.localPaths()).not.toContain(`Projects/${rel}`);
      expect(await f.vault.readBinary(path)).toEqual(before);
    } finally { f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close(); }
  });

  it.each(['viewer', 'gone', 'temporary failure'] as const)('pending recovery isolates an include with %s from another root', async (blocked) => {
    const registry = await openRegistry('include-isolation', new IDBFactory());
    const selected = record();
    await registry.putRoot(selected);
    await registry.putRoot({ ...record(OTHER, 'Other'), pendingPlacement: { intentId: 'f'.repeat(32), path: 'Other' } });
    for (const rootId of [ROOT, OTHER]) {
      await registry.addLocalItem(rootId, 'Private');
      await registry.beginInclude(rootId, 'Private');
    }
    const f = setup(selected, registry);
    const clock = new FakeClock();
    const actions = new RootActions({ ...f, clock });
    if (blocked === 'viewer') selected.role = 'viewer';
    if (blocked === 'gone') f.engine.rootRecord.mockImplementation((id) => id === ROOT ? null : record(OTHER, 'Other'));
    f.engine.includeLocalSubtree.mockImplementation(async (id) => {
      if (id === ROOT) throw new Error('temporary failure');
    });
    try {
      actions.start();
      await actions.retryPending();
      expect(f.engine.includeLocalSubtree).toHaveBeenCalledWith(OTHER, 'Private', expect.any(String));
      expect(f.api.putPlacement).toHaveBeenCalledWith(OTHER, 'Other');
      expect((await registry.roots()).find((r) => r.rootId === OTHER)?.pendingPlacement).toBeUndefined();
      expect(await registry.localPaths()).toContain('Projects/Private');
      expect(await registry.pendingLocalItems()).toEqual(blocked === 'temporary failure'
        ? [{ rootId: ROOT, rel: 'Private', including: true, includeId: expect.any(String) }] : []);
      expect(await registry.localItems(ROOT)).toEqual(blocked === 'temporary failure' ? [] : ['Private']);
      f.engine.includeLocalSubtree.mockResolvedValue(undefined);
      clock.advance(1_000);
      await vi.waitFor(async () => expect(await registry.pendingLocalItems()).toEqual([]));
      expect(f.engine.includeLocalSubtree.mock.calls.filter(([id]) => id === ROOT)).toHaveLength(blocked === 'temporary failure' ? 2 : 0);
    } finally { actions.stop(); registry.close(); }
  });

  it.each(['include', 'make-local'] as const)('serializes make local and include when %s starts first', async (first) => {
    const registry = await openRegistry('include-race', new IDBFactory());
    await registry.putRoot(record());
    if (first === 'include') {
      await registry.addLocalItem(ROOT, 'Private');
      await registry.completeLocalItem(ROOT, 'Private');
    }
    const f = setup(record(), registry);
    f.prompt.mockResolvedValue('make-local');
    const entered = deferred<void>();
    const gate = deferred<void>();
    if (first === 'include') f.engine.includeLocalSubtree.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; });
    else f.engine.prepareLocalSubtree.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; });
    const earlier = first === 'include' ? f.actions.includeLocalItem(ROOT, 'Private') : f.actions.makeLocal(ROOT, 'Private');
    await entered.promise;
    const later = first === 'include' ? f.actions.makeLocal(ROOT, 'Private') : f.actions.includeLocalItem(ROOT, 'Private');
    await Promise.resolve();
    await Promise.resolve();
    if (first === 'include') expect(f.engine.prepareLocalSubtree).not.toHaveBeenCalled();
    else expect(f.engine.includeLocalSubtree).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([earlier, later]);
    expect(await registry.pendingLocalItems()).toEqual([]);
    expect(await registry.localItems(ROOT)).toEqual(first === 'include' ? ['Private'] : []);
    expect(f.engine.includeLocalSubtree).toHaveBeenCalledTimes(1);
    registry.close();
  });

  it.each(['file', 'top'] as const)('include refuses a %s root target', async (target) => {
    const f = setup({ ...record(), kind: target === 'file' ? 'file' : 'folder' });
    await expect(f.actions.includeLocalItem(ROOT, target === 'file' ? 'Private' : '')).rejects.toThrow();
    expect(f.registry.beginInclude).not.toHaveBeenCalled();
    expect(f.engine.includeLocalSubtree).not.toHaveBeenCalled();
  });

  it('retries an include automatically after the root becomes available', async () => {
    const registry = await openRegistry('include-retry', new IDBFactory());
    await registry.putRoot(record());
    await registry.addLocalItem(ROOT, 'Private');
    await registry.completeLocalItem(ROOT, 'Private');
    const f = setup(record(), registry);
    const clock = new FakeClock();
    const actions = new RootActions({ ...f, clock });
    actions.start();
    await actions.retryPending();
    f.engine.includeLocalSubtree.mockRejectedValueOnce(new Error('Root is not running'));
    try {
      await expect(actions.includeLocalItem(ROOT, 'Private')).rejects.toThrow('Root is not running');
      expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private', including: true, includeId: expect.any(String) }]);
      clock.advance(1_000);
      await vi.waitFor(async () => expect(await registry.pendingLocalItems()).toEqual([]));
      expect(f.engine.includeLocalSubtree).toHaveBeenCalledTimes(2);
    } finally { actions.stop(); registry.close(); }
  });

  it('P3c F18rr keeps preparation pending when deferred work cannot drain', async () => {
    const f = await realStopFixture(true);
    try {
      await f.engine.rootsSettled();
      const runtime = f.engine.runtime(ROOT)!;
      const apply = vi.mocked(f.runtimeApi.applyOps).getMockImplementation()!;
      vi.mocked(f.runtimeApi.applyOps).mockRejectedValue(new Error('offline'));
      await f.vault.createFolder('Projects/RetryFolder');
      await runtime.handleChange({ type: 'create', path: 'RetryFolder', kind: 'folder' });
      const late = { ...serverNode('8'.repeat(32), 'late.bin', 'file', null,
        'e'.repeat(32), await hashText('remote cold'), 11), parent_id: '4'.repeat(32) };
      // A previously persisted feed event still awaits the failed tree flush.
      await runtime.store.mutate({ putDeferred: [{ key: 'feed:1',
        event: { seq: 1, kind: 'node.upsert', node_id: late.id, node: late } }] });
      f.prompt.mockResolvedValue('make-local');
      await expect(f.actions.makeLocal(ROOT, 'Assets')).rejects.toThrow();
      expect(await f.registry.pendingLocalItems()).toContainEqual({ rootId: ROOT, rel: 'Assets', preparing: true });
      expect(await f.registry.localPaths()).not.toContain('Projects/Assets');
      expect((await runtime.store.queued()).some((op) => op.type === 'delete')).toBe(false);
      vi.mocked(f.runtimeApi.applyOps).mockImplementation(async (...args) => {
        if (args[1].some((op) => op.type === 'delete')) {
          expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'))).toBe('remote cold');
        }
        return apply(...args);
      });
      await f.actions.retryPending();
      expect(await f.registry.pendingLocalItems()).toEqual([]);
      expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'))).toBe('remote cold');
    } finally {
      f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close();
    }
  });

  it('P3c F18rr durable restore waits for the runtime change queue without relisting', async () => {
    const f = await realStopFixture(true);
    const gate = deferred<void>();
    let restoring: Promise<void> | undefined;
    try {
      await f.engine.rootsSettled();
      const runtime = f.engine.runtime(ROOT)!;
      const inner = runtime as unknown as { tree: TreeSync; queueChange(task: () => Promise<void>): Promise<void> };
      const relist = vi.spyOn(inner.tree, 'relist');
      void inner.queueChange(() => gate.promise);
      const restored = vi.fn();
      restoring = runtime.restoreDeletedRoot((error) => { throw error; }).then(restored);
      await Promise.resolve();
      expect(restored).not.toHaveBeenCalled();
      gate.resolve(); await restoring;
      expect(restored).toHaveBeenCalledOnce();
      expect(relist).not.toHaveBeenCalled();
    } finally {
      gate.resolve(); await restoring;
      f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close();
    }
  });

  it('P3c F18rr deferred retries share the Make-local commit queue and prepare late bytes', async () => {
    const f = await realStopFixture(true);
    const gate = deferred<void>();
    const entered = deferred<void>();
    const runtime = f.engine.runtime(ROOT)!;
    const inner = runtime as unknown as { feed: RootFeed; tree: TreeSync };
    const retries: Array<() => void> = [];
    let making: Promise<void> | undefined;
    const nativeSetTimeout = window.setTimeout;
    const timer = vi.spyOn(window, 'setTimeout').mockImplementation(((callback: () => void, delay: number) => {
      if (delay === 1000) { retries.push(callback); return 123456; }
      return nativeSetTimeout(callback, delay);
    }) as typeof window.setTimeout);
    try {
      await f.engine.rootsSettled();
      let deleteBytes: string | null = null;
      vi.mocked(f.runtimeApi.applyOps).mockRejectedValueOnce(new Error('temporary network failure'));
      vi.mocked(f.runtimeApi.applyOps).mockImplementation(async (_id, ops) => {
        if (ops.some((op) => op.type === 'delete' && op.node_id === '4'.repeat(32))) {
          deleteBytes = new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'));
        }
        return { results: ops.map((op) => ({ op_id: op.op_id, status: 'ok' as const,
          node: op.type === 'create' ? { id: op.node_id, parent_id: op.parent_id ?? null,
            name: op.name!, kind: op.kind!, revision: 1, text_sha256: null, content: null, mount: null } : null,
        })) };
      });
      await f.vault.createFolder('Projects/RetryFolder');
      await runtime.handleChange({ type: 'create', path: 'RetryFolder', kind: 'folder' });
      expect(retries).toHaveLength(1);
      const late = { ...serverNode('8'.repeat(32), 'late.bin', 'file', null,
        'e'.repeat(32), await hashText('remote cold'), 11), parent_id: '4'.repeat(32) };
      const mutate = runtime.store.mutate.bind(runtime.store);
      let fail = true;
      vi.spyOn(runtime.store, 'mutate').mockImplementation(async (change) => {
        if (fail && change.putTreeNodes?.some((node) => node.id === late.id)) {
          fail = false; throw new Error('temporary tree persistence failure');
        }
        return mutate(change);
      });
      vi.spyOn(f.runtimeApi, 'getFeed').mockImplementation(async (id, after) => ({
        events: id === ROOT && after === 0 ? [{ seq: 1, kind: 'node.upsert', node_id: late.id, node: late }] : [],
        last_seq: id === ROOT ? 1 : after, reset: false,
      }));
      await expect(inner.feed.catchUp()).rejects.toThrow('temporary tree persistence failure');
      expect(await runtime.containsNode(late.id)).toBe(false);
      expect(await runtime.store.deferred()).toHaveLength(1);
      const reserve = f.registry.addLocalItem.bind(f.registry);
      vi.spyOn(f.registry, 'addLocalItem').mockImplementationOnce(async (...args) => {
        entered.resolve(); await gate.promise; await reserve(...args);
      });
      f.prompt.mockResolvedValue('make-local');
      making = f.actions.makeLocal(ROOT, 'Assets');
      void making.catch(() => undefined);
      await entered.promise;
      const flush = vi.spyOn(inner.tree, 'flush');
      // Deliver the captured timer while COMMIT is awaiting its durable reservation.
      retries[0]!();
      const flushesDuringCommit = flush.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate.resolve();
      await making;
      await f.engine.rootsSettled();
      expect(deleteBytes, 'all bytes must be prepared before subtree deletion').toBe('remote cold');
      expect(flushesDuringCommit, 'the timer only enqueues behind COMMIT').toBe(0);
      expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'))).toBe('remote cold');
    } finally {
      gate.resolve(); await making?.catch(() => undefined); timer.mockRestore();
      f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close();
    }
  });

  it.each(['feed retry', 'restart'])('P3c F20rr retries failed owner trash after %s without creating a conflict copy', async (retry) => {
    const f = await realStopFixture(true);
    let engine = f.engine;
    const gate = deferred<void>();
    const entered = deferred<void>();
    const changed = vi.spyOn(DocManager.prototype, 'noteChangedRemotely').mockResolvedValue(undefined);
    try {
      await f.engine.rootsSettled();
      changed.mockClear();
      vi.mocked(f.runtimeApi.startUpload).mockImplementation(async () => {
        entered.resolve(); await gate.promise; throw new Error('removed');
      });
      await f.vault.writeText('Projects/Assets/download.bin', 'unsent bytes');
      let runtime = engine.runtime(ROOT)!;
      await runtime.handleChange({ type: 'modify', path: 'Assets/download.bin', kind: 'file' });
      await entered.promise;
      const trash = vi.spyOn(f.vault, 'trash').mockRejectedValueOnce(new Error('trash unavailable'));
      vi.spyOn(f.runtimeApi, 'getFeed').mockImplementation(async (id, after) => ({
        events: id !== ROOT ? [] : after === 0 ? [
          { seq: 1, kind: 'node.removed', node_id: 'b'.repeat(32), node: null },
          { seq: 2, kind: 'note.content', node_id: 'a'.repeat(32), node: null },
        ] : after === 2 ? [{ seq: 3, kind: 'note.content', node_id: 'a'.repeat(32), node: null }] : [],
        last_seq: id !== ROOT ? after : after === 0 ? 2 : 3, reset: false,
      }));
      const feed = (runtime as unknown as { feed: RootFeed }).feed;
      await expect(feed.catchUp()).rejects.toThrow('trash unavailable');
      const path = 'Projects/Assets/download.bin';
      expect(await f.vault.readText(path)).toBe('unsent bytes');
      if (retry === 'restart') {
        gate.resolve(); f.actions.stop(); await engine.stop();
        engine = new SyncEngine(f.engineDeps);
        await engine.startAll();
        await engine.rootsSettled();
        runtime = engine.runtime(ROOT)!;
      } else await feed.catchUp();
      expect(await runtime.containsNode('b'.repeat(32))).toBe(false);
      expect(changed).toHaveBeenCalled();
      expect(trash).toHaveBeenCalledTimes(2);
      expect(await f.vault.pathExists(path)).toBe(false);
      expect(await f.vault.pathExists('Projects/Assets/download (from Laptop).bin')).toBe(false);
      expect((await runtime.store.bindingJournal()).filter((row) => row.localOnly)).toEqual([]);
      expect(f.runtimeApi.commitUpload).not.toHaveBeenCalled();
    } finally {
      gate.resolve(); changed.mockRestore(); f.actions.stop(); await engine.stop();
      f.otherStore.close(); f.registry.close();
    }
  });

  it('P3b F20r remote removal trashes the latest owner bytes while startUpload is held', async () => {
    const f = await realStopFixture(true);
    const gate = deferred<void>();
    const entered = deferred<void>();
    let catching: Promise<void> | undefined;
    const noteChanged = vi.spyOn(DocManager.prototype, 'noteChangedRemotely').mockResolvedValue(undefined);
    try {
      await f.engine.rootsSettled();
      noteChanged.mockClear();
      vi.mocked(f.runtimeApi.startUpload).mockImplementation(async () => {
        entered.resolve(); await gate.promise; throw new Error('removed');
      });
      await f.vault.writeText('Projects/Assets/download.bin', 'unsent bytes');
      const runtime = f.engine.runtime(ROOT)!;
      await runtime.handleChange({ type: 'modify', path: 'Assets/download.bin', kind: 'file' });
      await entered.promise;
      vi.spyOn(f.runtimeApi, 'getFeed').mockImplementation(async (id, after) => ({
        events: id === ROOT && after === 0 ? [
          { seq: 1, kind: 'node.removed', node_id: 'b'.repeat(32), node: null },
          { seq: 2, kind: 'note.content', node_id: 'a'.repeat(32), node: null },
        ] : [], last_seq: id === ROOT ? 2 : after, reset: false,
      }));
      const trash = f.vault.trash.bind(f.vault);
      const contents: string[] = [];
      vi.spyOn(f.vault, 'trash').mockImplementation(async (path) => {
        contents.push(await f.vault.readText(path));
        await trash(path);
      });
      catching = (runtime as unknown as { feed: RootFeed }).feed.catchUp();
      await vi.waitFor(() => expect(noteChanged).toHaveBeenCalled());
      await catching;
      expect(contents).toEqual(['unsent bytes']);
      expect(await f.registry.localPaths()).not.toContain('Projects/Assets/download (from Laptop).bin');
      expect(await f.vault.pathExists('Projects/Assets/download (from Laptop).bin')).toBe(false);
      expect(f.runtimeApi.commitUpload).not.toHaveBeenCalled();
    } finally {
      gate.resolve(); await catching;
      noteChanged.mockRestore(); f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close();
    }
  });

  it('P3b F18r rechecks queued remote placeholders inside the Make-local commit', async () => {
    const f = await realStopFixture(true);
    const gate = deferred<void>();
    const prepared = deferred<void>();
    const runtime = f.engine.runtime(ROOT)! as unknown as {
      feed: RootFeed; queueChange(task: () => Promise<void>): Promise<void>;
    };
    let catching: Promise<void> | undefined;
    try {
      await f.engine.rootsSettled();
      f.prompt.mockResolvedValue('make-local');
      const prepare = f.engine.prepareLocalSubtree.bind(f.engine);
      vi.spyOn(f.engine, 'prepareLocalSubtree').mockImplementationOnce(async (...args) => {
        await prepare(...args);
        void runtime.queueChange(() => gate.promise);
        const queued = deferred<void>();
        const queue = runtime.queueChange.bind(runtime);
        const spy = vi.spyOn(runtime, 'queueChange').mockImplementation((task) => {
          const pending = queue(task); queued.resolve(); return pending;
        });
        const late = { ...serverNode('8'.repeat(32), 'late.bin', 'file', null,
          'e'.repeat(32), await hashText('remote cold'), 11), parent_id: '4'.repeat(32) };
        vi.spyOn(f.runtimeApi, 'getFeed').mockImplementation(async (id, after) => ({
          events: id === ROOT && after === 0 ? [{ seq: 1, kind: 'node.upsert', node_id: late.id, node: late }] : [],
          last_seq: id === ROOT ? 1 : after, reset: false,
        }));
        catching = runtime.feed.catchUp();
        await queued.promise;
        spy.mockRestore();
        prepared.resolve();
      });
      const apply = vi.mocked(f.runtimeApi.applyOps).getMockImplementation()!;
      vi.mocked(f.runtimeApi.applyOps).mockImplementation(async (...args) => {
        expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'))).toBe('remote cold');
        expect(await f.registry.localPaths()).toContain('Projects/Assets');
        return apply(...args);
      });
      const making = f.actions.makeLocal(ROOT, 'Assets');
      // Let COMMIT queue behind the already-arrived feed event while its predecessor is held.
      void making.catch(() => undefined);
      await prepared.promise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      gate.resolve();
      await making;
      expect(f.runtimeApi.applyOps).toHaveBeenCalledOnce();
      expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/late.bin'))).toBe('remote cold');
    } finally {
      gate.resolve(); await catching;
      f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close();
    }
  });

  it.each(['listRoots', 'listPlacements', 'placementAvailable', 'startRoot'] as const)(
    'P3 F21 retirement cancels Add while %s is pending', async (step) => {
      const f = setup();
      f.engine.rootRecord.mockReturnValue(null);
      const roots = [rootInfo('A', ROOT), rootInfo('B', OTHER)];
      f.api.listRoots.mockResolvedValue(roots);
      const gate = deferred<void>();
      const entered = deferred<void>();
      if (step === 'listRoots') f.api.listRoots.mockImplementation(async () => { entered.resolve(); await gate.promise; return roots; });
      if (step === 'listPlacements') f.api.listPlacements.mockImplementation(async () => { entered.resolve(); await gate.promise; return []; });
      if (step === 'placementAvailable') f.engine.placementAvailable.mockImplementation(async () => { entered.resolve(); await gate.promise; return true; });
      if (step === 'startRoot') f.engine.startRoot.mockImplementation(async () => { entered.resolve(); await gate.promise; });
      const adding = f.actions.addRoots([ROOT, OTHER]);
      await entered.promise;
      f.actions.stop(); gate.resolve();
      await expect(adding).rejects.toThrow();
      expect(f.engine.startRoot).toHaveBeenCalledTimes(step === 'startRoot' ? 1 : 0);
    },
  );

  it.each([false, true])('P3 F19 acceptance claims the root before the server publishes its account event (reset=%s)', async (reset) => {
    const f = setup();
    f.engine.rootRecord.mockImplementation((id) => held?.rootId === id ? held : null);
    let held: RootRecord | null = null;
    f.engine.startRoot.mockImplementation(async (record) => { held = record; });
    const root = { ...rootInfo('Research', OTHER), role: 'editor' as const, ownerName: 'Alex' };
    f.api.listRoots.mockResolvedValue([root]);
    const response = deferred<void>();
    const entered = deferred<void>();
    f.api.acceptInvitation.mockImplementation(async () => {
      entered.resolve(); await response.promise;
      return { vault: { id: OTHER, name: root.name, role: root.role, ownerName: root.ownerName } };
    });
    const account = new AccountSync({ ...f.engine, updateRootFromAccount: vi.fn(), rootInfoApplied: async () => false, mountRoot: vi.fn(),
      pendingPlacements: () => new Set(), deferPlacement: vi.fn(),
      moveRootLocally: vi.fn(), setAccountSyncError: vi.fn() }, f.registry, {
      ...f.api, getAccountFeed: async (after) => ({ cursor: 1, reset: reset && after === 0, events: !reset && after === 0 ? [{
        seq: 1, kind: 'root.added', rootId: OTHER, root, placement: null,
      }] : [] }),
    }, { onAccount: () => () => undefined }, f.coordinator, new FakeClock());
    const accepting = f.actions.acceptInvitation(INVITE);
    await entered.promise;
    const catching = account.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.engine.startRoot).not.toHaveBeenCalled();
    } finally { response.resolve(); await accepting; await catching; await account.stop(); }
    expect(f.engine.startRoot).toHaveBeenCalledOnce();
    expect(held).toMatchObject({ path: 'Shared with me/Alex · Research' });
  });

  it.each(['existing', 'new', 'cancel'] as const)('P3 F23 matching unheld owned roots offer reuse or creation (%s)', async (choice) => {
    const f = setup();
    f.engine.rootRecord.mockReturnValue(null);
    f.api.listRoots.mockResolvedValue([rootInfo('Folder', OTHER)]);
    f.prompt.mockResolvedValue(choice === 'existing' ? `add:${OTHER}` : choice);
    const result = await f.actions.makeAkashic('Folder', 'folder');
    expect(f.prompt).toHaveBeenCalledWith(expect.objectContaining({ actions: expect.arrayContaining([
      { id: `add:${OTHER}`, label: 'Add the existing one' }, { id: 'new', label: 'Create new' },
    ]) }));
    expect(f.api.createRoot).toHaveBeenCalledTimes(choice === 'new' ? 1 : 0);
    if (choice === 'existing') {
      expect(result).toMatchObject({ rootId: OTHER, path: 'Folder' });
      expect(f.engine.planRootBinding).toHaveBeenCalledWith(expect.objectContaining({ rootId: OTHER }));
      expect(f.engine.bindRoot).toHaveBeenCalledWith(expect.objectContaining({ rootId: OTHER }), EMPTY_PLAN, expect.any(Function), {});
    }
    if (choice === 'cancel') expect(result).toBeNull();
  });

  it('P3 F18 mobile Make local materializes a mixed folder before reservation and deletion', async () => {
    const f = await realStopFixture(true);
    try {
      await f.engine.rootsSettled();
      f.prompt.mockResolvedValue('make-local');
      const deleting = vi.spyOn(f.engine.runtime(ROOT)!, 'forgetSubtree').mockImplementation(async () => {
        expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/cold.bin'))).toBe('remote cold');
        expect(await f.vault.readText('Projects/Assets/download.bin')).toBe('download stays');
        expect(await f.registry.localPaths()).toContain('Projects/Assets');
        return true;
      });
      await f.actions.makeLocal(ROOT, 'Assets');
      expect(deleting).toHaveBeenCalledOnce();
      expect(f.runtimeApi.downloadRange).toHaveBeenCalled();
      expect(await f.registry.pendingLocalItems()).toEqual([]);
    } finally { f.actions.stop(); await f.engine.stop(); f.otherStore.close(); f.registry.close(); }
  });

  it('P3 F18 failed verification keeps the server subtree and resumes durable preparation after restart', async () => {
    const f = await realStopFixture(true);
    let restarted: SyncEngine | null = null;
    let registry: Registry | null = null;
    try {
      await f.engine.rootsSettled();
      f.prompt.mockResolvedValue('make-local');
      vi.mocked(f.runtimeApi.downloadRange).mockResolvedValueOnce(new TextEncoder().encode('wrong bytes'));
      await expect(f.actions.makeLocal(ROOT, 'Assets')).rejects.toThrow();
      expect(f.runtimeApi.applyOps).not.toHaveBeenCalled();
      expect(await f.registry.localItems(ROOT)).toEqual([]);
      expect(await f.registry.localPaths()).toEqual([]);
      expect(await f.registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Assets', preparing: true }]);
      f.actions.stop(); await f.engine.stop(); f.registry.close();
      registry = await openRegistry('stop-real-engine', f.idb);
      restarted = new SyncEngine({ ...f.engineDeps, registry });
      await restarted.startAll();
      const actions = new RootActions({ engine: restarted, registry, api: f.api, prompt: f.prompt,
        coordinator: new RootActionCoordinator(), clock: new FakeClock() });
      try {
        await actions.retryPending();
        expect(f.runtimeApi.applyOps).toHaveBeenCalledWith(ROOT, expect.arrayContaining([
          expect.objectContaining({ type: 'delete', node_id: '4'.repeat(32) }),
        ]));
        expect(new TextDecoder().decode(await f.vault.readBinary('Projects/Assets/cold.bin'))).toBe('remote cold');
        expect(await f.vault.readText('Projects/Assets/download.bin')).toBe('download stays');
        expect(await registry.pendingLocalItems()).toEqual([]);
      } finally { actions.stop(); }
    } finally {
      f.actions.stop(); await f.engine.stop(); await restarted?.stop();
      f.otherStore.close(); registry?.close(); f.registry.close();
    }
  });

  it('P2c F31 retries an unresolved root after restart and completes the pending server delete', async () => {
    const idb = new IDBFactory();
    const first = await openRegistry('p2c-pending', idb);
    await first.putRoot(record());
    await first.addLocalItem(ROOT, 'Private');
    first.close();
    const registry = await openRegistry('p2c-pending', idb);
    const store = await openLocalStore('p2c-pending-tree', idb);
    const folderId = '4'.repeat(32);
    await store.mutate({ putNodes: [node(folderId, null, 'Private', 'Private', 'folder')] });
    const vault = new MemoryVault({ 'Private/Note.md': 'keep me' });
    const api = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_id: string, ops: Array<{ op_id: string }>) => ({
        results: ops.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recoveredTree = tree(store, vault, api);
    await recoveredTree.start();
    const fixture = setup(record(), registry);
    const clock = new FakeClock();
    const actions = new RootActions({ ...fixture, clock });
    fixture.engine.rootRecord.mockReturnValue(null);
    fixture.engine.forgetSubtree.mockImplementation(async () => { await recoveredTree.forgetSubtree(folderId); });
    try {
      actions.start();
      await actions.retryPending();
      expect(await registry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private' }]);
      expect(api.applyOps).not.toHaveBeenCalled();
      fixture.engine.rootRecord.mockReturnValue(record());
      clock.advance(1_000);
      await vi.waitFor(() => expect(api.applyOps).toHaveBeenCalledWith(ROOT,
        [expect.objectContaining({ type: 'delete', node_id: folderId })]));
      await vi.waitFor(async () => expect(await registry.pendingLocalItems()).toEqual([]));
      expect(await vault.readText('Private/Note.md')).toBe('keep me');
    } finally {
      actions.stop(); recoveredTree.dispose(); store.close(); registry.close();
    }
  });

  it('AddRootsModal shows one selected checkbox per root and the default-on auto-add toggle', async () => {
    const addRoots = vi.fn(async () => undefined);
    const setAutoAdd = vi.fn(async () => undefined);
    const modal = new AddRootsModal({} as App, [rootInfo('One', ROOT), rootInfo('Two', OTHER)], true, {
      addRoots,
      setAutoAdd,
    });

    modal.open();

    const content = modal.contentEl as unknown as FakeEl;
    expect(modal.titleEl.textContent).toBe('Add your Akashic folders');
    expect(content.settings.map(({ nameEl }) => nameEl.text)).toEqual([
      'One', 'Two', 'Add new items automatically', '',
    ]);
    expect(content.settings.slice(0, 3).map(({ controls }) => controls[0])).toEqual([
      expect.objectContaining({ value: true }),
      expect.objectContaining({ value: true }),
      expect.objectContaining({ value: true }),
    ]);
    (content.settings[1]!.controls[0] as unknown as { handler: (value: boolean) => void }).handler(false);
    (content.settings[2]!.controls[0] as unknown as { handler: (value: boolean) => void }).handler(false);
    (content.settings[3]!.controls[1] as unknown as { handler: () => void }).handler();
    await Promise.resolve();
    await Promise.resolve();

    expect(addRoots).toHaveBeenCalledWith([ROOT]);
    expect(setAutoAdd).toHaveBeenCalledWith(false);
  });

  it('make local keeps the files and deletes on the server', async () => {
    const fixture = setup();
    fixture.prompt.mockResolvedValue('make-local');

    await fixture.actions.makeLocal(ROOT, 'Private');

    expect(fixture.order).toEqual(['local:Private', 'refresh', 'forget:Private']);
    expect(fixture.engine.forgetSubtree).toHaveBeenCalledWith(ROOT, 'Private');
    expect(fixture.engine.stopRoot).not.toHaveBeenCalled();
    expect(fixture.api.trashRoot).not.toHaveBeenCalled();
  });

  it('make local rechecks write access after confirmation', async () => {
    const selected = record();
    const fixture = setup(selected);
    fixture.prompt.mockImplementation(async () => {
      selected.role = 'viewer';
      return 'make-local';
    });

    await fixture.actions.makeLocal(ROOT, 'Private');

    expect(fixture.prompt).toHaveBeenCalledOnce();
    expect(fixture.engine.forgetSubtree).not.toHaveBeenCalled();
    expect(fixture.order).toEqual([]);
  });

  it('make local is durable before the server call', async () => {
    const fixture = setup();
    fixture.prompt.mockResolvedValue('make-local');
    fixture.engine.forgetSubtree.mockImplementation(async () => {
      expect(await fixture.registry.localItems(ROOT)).toEqual(['Private']);
      throw new Error('crashed before the server reply');
    });

    await expect(fixture.actions.makeLocal(ROOT, 'Private')).rejects.toThrow('crashed');

    expect(await fixture.registry.localItems(ROOT)).toEqual(['Private']);
    expect(fixture.order.slice(0, 2)).toEqual(['local:Private', 'refresh']);
  });

  it('make local survives a restart before the delete is queued and finishes the server delete', async () => {
    const idb = new IDBFactory();
    const folderId = '44444444444444444444444444444444';
    const noteId = '55555555555555555555555555555555';
    const store = await openLocalStore('make-local-crash-store', idb);
    await store.mutate({ putNodes: [
      node(folderId, null, 'Private', 'Private', 'folder'),
      node(noteId, folderId, 'Note.md', 'Private/Note.md', 'note'),
    ] });
    const vault = new MemoryVault({ 'Private/Note.md': 'kept after restart' });
    const firstRegistry = await openRegistry('make-local-crash', idb);
    await firstRegistry.putRoot(record());
    const first = setup(record(), firstRegistry);
    first.prompt.mockResolvedValue('make-local');
    first.engine.forgetSubtree.mockRejectedValueOnce(new Error('crash before queue'));

    await expect(first.actions.makeLocal(ROOT, 'Private')).rejects.toThrow('crash before queue');
    expect(await firstRegistry.localItems(ROOT)).toEqual(['Private']);
    expect(await firstRegistry.pendingLocalItems()).toEqual([{ rootId: ROOT, rel: 'Private' }]);
    firstRegistry.close();

    const reopened = await openRegistry('make-local-crash', idb);
    const recoveredApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_rootId: string, operations: Array<{ op_id: string }>) => ({
        results: operations.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recoveredTree = tree(store, vault, recoveredApi);
    await recoveredTree.start();
    const recovered = setup(record(), reopened);
    recovered.engine.forgetSubtree.mockImplementation(async () => { await recoveredTree.forgetSubtree(folderId); });
    await recovered.actions.retryPending();

    expect(recoveredApi.applyOps).toHaveBeenCalledWith(ROOT, [expect.objectContaining({
      type: 'delete', node_id: folderId,
    })]);
    expect(await store.nodes()).toEqual([]);
    expect(await vault.readText('Private/Note.md')).toBe('kept after restart');
    expect(vault.calls.some(({ method }) => method === 'trash')).toBe(false);
    expect(await reopened.localItems(ROOT)).toEqual(['Private']);
    expect(await reopened.pendingLocalItems()).toEqual([]);
    recoveredTree.dispose();
    store.close();
    reopened.close();
  });

  it('a durable forget retry deletes the server subtree without touching local disk', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const idb = new IDBFactory();
    const store = await openLocalStore('make-local-retry', idb);
    const folderId = '44444444444444444444444444444444';
    const noteId = '55555555555555555555555555555555';
    await store.mutate({ putNodes: [
      node(folderId, null, 'Private', 'Private', 'folder'),
      node(noteId, folderId, 'Note.md', 'Private/Note.md', 'note'),
    ] });
    const vault = new MemoryVault({ 'Private/Note.md': 'kept here' });
    const failedApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async () => { throw new Error('offline'); }),
    };
    const first = tree(store, vault, failedApi);
    await first.start();

    await first.forgetSubtree(folderId);

    expect(await store.queued()).toMatchObject([{ type: 'delete', node_id: folderId }]);
    expect(await vault.readText('Private/Note.md')).toBe('kept here');
    first.dispose();

    const recoveredApi = {
      getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      applyOps: vi.fn(async (_rootId: string, operations: Array<{ op_id: string }>) => ({
        results: operations.map(({ op_id }) => ({ op_id, status: 'ok' as const, node: null })),
      })),
    };
    const recovered = tree(store, vault, recoveredApi);
    await recovered.start();

    expect(recoveredApi.applyOps).toHaveBeenCalledWith(ROOT, [expect.objectContaining({
      type: 'delete', node_id: folderId,
    })]);
    expect(await store.nodes()).toEqual([]);
    expect(await vault.readText('Private/Note.md')).toBe('kept here');
    expect(vault.calls.some(({ method }) => method === 'trash')).toBe(false);
    recovered.dispose();
    store.close();
  });

  it.each(['stop', 'cancel'])('shared Stop confirms only stopping sync on this device (%s)', async (choice) => {
    const f = setup({ ...record(), role: 'manager' });
    f.prompt.mockResolvedValue(choice);
    await f.actions.stopSyncing(ROOT);
    expect(f.prompt).toHaveBeenCalledWith({
      message: 'Stop syncing ‘Projects’ on this device?',
      actions: [{ id: 'stop', label: 'Stop syncing', warning: true }, { id: 'cancel', label: 'Cancel' }],
    });
    if (choice === 'stop') expect(f.engine.stopRoot).toHaveBeenCalledWith(ROOT, 'stop');
    else expect(f.engine.stopRoot).not.toHaveBeenCalled();
    expect(f.api.leave).not.toHaveBeenCalled();
    expect(f.api.trashRoot).not.toHaveBeenCalled();
  });

  it('owner Stop retains local files and its reservation', async () => {
    const fixture = await realStopFixture();

    await fixture.actions.stopSyncing(ROOT);

    expect(fixture.prompt).toHaveBeenCalledWith({
      message: 'Stop syncing ‘Projects’ on this device?',
      actions: [{ id: 'stop', label: 'Stop syncing', warning: true }, { id: 'cancel', label: 'Cancel' }],
    });
    expect(await fixture.registry.localPaths()).toContain('Projects');
    expect(await fixture.registry.stopped(ROOT)).toBe(true);
    expect(await fixture.vault.readText('Projects/Note.md')).toBe('note stays');
    expect(await fixture.vault.readText('Projects/download.bin')).toBe('download stays');
    expect(await fixture.vault.readBinary('Projects/cold.bin')).toEqual(new Uint8Array());
    expect(await fixture.vault.readText('Other/Note.md')).toBe('other stays');
    expect(fixture.engine.runtime(ROOT)).toBeNull();
    expect(fixture.engine.runtime(OTHER)).not.toBeNull();
    expect((await fixture.registry.roots()).map(({ rootId }) => rootId)).toEqual([OTHER]);
    expect((await fixture.idb.databases()).some(({ name }) => name === 'stop-store-a')).toBe(false);
    expect((await fixture.idb.databases()).some(({ name }) => name === 'stop-store-b')).toBe(true);
    expect((await fixture.otherStore.nodes()).map(({ id }) => id)).toEqual([fixture.otherNoteId]);
    expect(fixture.api.putPlacement).not.toHaveBeenCalled();

    await fixture.engine.stop();
    fixture.otherStore.close();
    fixture.registry.close();
  });

  it("make Akashic uploads the folder's notes and files into a new root", async () => {
    const fixture = setup();
    fixture.api.createRoot.mockResolvedValue(rootInfo('Folder', ROOT));
    const vault = new MemoryVault({
      'Folder/Note.md': 'note',
      'Folder/file.bin': 'attachment',
      'Sibling.md': 'stays local',
    });
    const planning = new SyncEngine({
      api: {
        getTree: vi.fn(async () => ({ seq: 0, nodes: [] })),
      } as unknown as SyncEngineApi,
      registry: fixture.registry,
      openStore: vi.fn(),
      legacyStoreName: 'akashic-records-sync:test',
      adapter: vault,
      serviceUrl: 'https://service.test',
      userId: '66666666666666666666666666666666',
      deviceName: 'Laptop',
      deviceSessionId: '77777777777777777777777777777777',
      createThumbnailRenderer: () => ({ render: async () => null }),
    });
    const planned = await planning.planRootBinding(
      planning.createRootRecord(rootInfo('Folder', ROOT), 'Folder', 'setting-up'),
    );
    fixture.engine.planRootBinding.mockResolvedValue(planned);

    const made = await fixture.actions.makeAkashic('Folder', 'folder');
    if (made === null) throw new Error('Setup was cancelled');

    expect(fixture.api.createRoot).toHaveBeenCalledWith(expect.stringMatching(/^[0-9a-f]{32}$/), 'Folder', 'folder');
    expect(fixture.api.putPlacement).toHaveBeenCalledWith(made.rootId, 'Folder');
    expect(fixture.engine.planRootBinding).toHaveBeenCalledWith(expect.objectContaining({ path: 'Folder' }));
    expect(fixture.engine.bindRoot).toHaveBeenCalledWith(
      expect.objectContaining({ rootId: made.rootId, state: 'setting-up' }),
      expect.objectContaining({
        attachments: 1,
        localOnly: [expect.objectContaining({ path: 'Note.md', kind: 'note' })],
      }),
      expect.any(Function),
    );
    expect(planned.reservedLocalPaths).not.toContain('Sibling.md');
  });

  it('failed Make Akashic rolls back locally and trashes the provisional server root', async () => {
    const fixture = setup();
    const vault = new MemoryVault({ 'Folder/Note.md': 'user bytes stay' });
    fixture.engine.bindRoot.mockImplementation(async (record: RootRecord) => {
      await fixture.registry.putRoot(record);
      throw new Error('binding failed');
    });

    await expect(fixture.actions.makeAkashic('Folder', 'folder')).rejects.toThrow('binding failed');

    const rootId = fixture.api.createRoot.mock.calls[0]![0];
    expect(fixture.engine.rollbackRootSetup).toHaveBeenCalledExactlyOnceWith(rootId);
    expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(rootId);
    expect(fixture.order.slice(-2)).toEqual([`rollback:${rootId}`, `trash:${rootId}`]);
    await expect(fixture.coordinator.wait(rootId)).resolves.toBe('cancelled');
    expect(fixture.engine.rootRecord(rootId)).toBeNull();
    expect((await fixture.registry.roots()).some((root) => root.rootId === rootId)).toBe(false);
    expect(await vault.readText('Folder/Note.md')).toBe('user bytes stay');
  });

  it.each(['createRoot', 'putPlacement'] as const)(
    'disposing while %s is pending rolls back without binding or touching user files',
    async (pendingCall) => {
      const fixture = setup();
      const gate = deferred<void>();
      const vault = new MemoryVault({ 'Folder/Note.md': 'user bytes stay' });
      fixture.api.createRoot.mockImplementation(async (id: string, name: string) => {
        if (pendingCall === 'createRoot') await gate.promise;
        return rootInfo(name, id);
      });
      fixture.api.putPlacement.mockImplementation(async () => {
        if (pendingCall === 'putPlacement') await gate.promise;
      });
      fixture.engine.bindRoot.mockImplementation(async () => {
        await vault.writeText('Folder/Note.md', 'binding touched user bytes');
        return { committed: true, connected: true };
      });

      const making = fixture.actions.makeAkashic('Folder', 'folder');
      await vi.waitFor(() => {
        expect(fixture.api[pendingCall]).toHaveBeenCalledOnce();
      });
      fixture.actions.stop();
      gate.resolve();

      await expect(making).rejects.toThrow();
      const rootId = fixture.api.createRoot.mock.calls[0]![0];
      expect(fixture.engine.bindRoot).not.toHaveBeenCalled();
      expect(fixture.engine.rollbackRootSetup).toHaveBeenCalledExactlyOnceWith(rootId);
      expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(rootId);
      expect(fixture.order.slice(-2)).toEqual([`rollback:${rootId}`, `trash:${rootId}`]);
      expect(fixture.engine.rootRecord(rootId)).toBeNull();
      expect((await fixture.registry.roots()).some((root) => root.rootId === rootId)).toBe(false);
      expect(await vault.readText('Folder/Note.md')).toBe('user bytes stay');
    },
  );

  it('an uncommitted Make Akashic restores the descriptive interruption message', async () => {
    const fixture = setup();
    fixture.engine.bindRoot.mockResolvedValue({ committed: false, connected: false });

    await expect(fixture.actions.makeAkashic('Folder', 'folder'))
      .rejects.toThrow('Akashic folder setup was interrupted');
  });

  it('stopping root actions cancels outstanding setup claims', async () => {
    const fixture = setup();
    const claim = fixture.coordinator.claim(ROOT);
    const waiting = fixture.coordinator.wait(ROOT);

    fixture.actions.stop();

    await expect(waiting).resolves.toBe('cancelled');
    expect(() => claim.complete()).not.toThrow();
  });

  it('owner deleting a top trashes the root', async () => {
    const fixture = setup();

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.api.trashRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(fixture.prompt).not.toHaveBeenCalled();
  });

  function leaveFixture() {
    const f = setup({ ...record(), role: 'editor', ownerName: 'Alex' });
    const messages: string[] = [];
    const close = deferred<string | null>();
    f.prompt.mockImplementation(async (request) => {
      if (request.onProgress) {
        const off = request.onProgress((message) => messages.push(message));
        request.signal!.addEventListener('abort', () => close.resolve(null));
        return close.promise.finally(off);
      }
      return request.actions[0]!.id;
    });
    return { ...f, messages, close };
  }

  it('standalone top Leave has exact copy, waits and proceeds automatically', async () => {
    const f = leaveFixture();
    const ack = deferred<void>(), reply = deferred<undefined>();
    f.engine.prepareLeave.mockImplementation(async (_, progress) => {
      progress(3); progress(1); progress(0);
      await ack.promise;
      return { state: 'ready', count: 0 };
    });
    f.api.leave.mockReturnValueOnce(reply.promise);
    const action = f.actions.onTopDeleted(ROOT);
    await flush();
    const first = f.prompt.mock.calls[0]![0];
    expect(first.message).toBe('Leave ‘Projects’?');
    expect(first.actions.map((a) => a.label)).toEqual(['Leave', 'Move back']);
    expect(f.messages).toEqual(['Uploading 3 changes…', 'Uploading 1 changes…']);
    expect(f.api.leave).not.toHaveBeenCalled();
    ack.resolve();
    await flush();
    expect(f.prompt).toHaveBeenCalledTimes(2);
    expect(f.prompt.mock.calls[1]![0].signal?.aborted).toBe(true);
    expect(f.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(f.engine.finishLeave).not.toHaveBeenCalled();
    expect(f.coordinator.wait(ROOT)).not.toBeNull();
    reply.resolve(undefined);
    await expect(action).resolves.toBe('left');
    expect(f.engine.finishLeave).toHaveBeenCalledExactlyOnceWith(ROOT, true);
    expect(f.coordinator.wait(ROOT)).toBeNull();
  });

  it.each([null, 'move-back'])('closing progress (%s) aborts the wait and moves the top back', async (choice) => {
    const f = leaveFixture();
    f.engine.prepareLeave.mockImplementation(async (_, progress, signal) => {
      progress(1);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      signal.throwIfAborted();
      return { state: 'ready', count: 0 };
    });
    const action = f.actions.onTopDeleted(ROOT);
    await flush();
    f.close.resolve(choice);
    await expect(action).resolves.toBe('kept');
    expect(f.engine.prepareLeave.mock.calls[0]![2].aborted).toBe(true);
    expect(f.api.leave).not.toHaveBeenCalled();
    expect(f.engine.restoreRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(f.engine.rootRecord(ROOT)).toMatchObject({ state: 'active' });
  });

  it.each(['move-back', null, 'leave', 'leave-anyway'])('blocked Leave needs explicit Leave anyway (%s)', async (choice) => {
    const f = leaveFixture();
    f.engine.prepareLeave.mockResolvedValue({ state: 'blocked', count: 2 });
    f.prompt.mockResolvedValueOnce('leave').mockImplementationOnce(async ({ signal }) =>
      new Promise((resolve) => signal!.addEventListener('abort', () => resolve(null))))
      .mockResolvedValueOnce(choice);
    const leaving = choice === 'leave-anyway';
    await expect(f.actions.onTopDeleted(ROOT)).resolves.toBe(leaving ? 'left' : 'kept');
    const blocked = f.prompt.mock.calls.at(-1)![0];
    expect(blocked.actions.map((a) => a.label)).toEqual(['Leave anyway', 'Move back']);
    expect(blocked.actions[0]?.warning).toBe(true);
    expect(f.api.leave).toHaveBeenCalledTimes(leaving ? 1 : 0);
    expect(f.engine.finishLeave).toHaveBeenCalledExactlyOnceWith(ROOT, leaving);
    expect(f.engine.restoreRoot).toHaveBeenCalledTimes(leaving ? 0 : 1);
  });

  it('offline has only Move back', async () => {
    const f = leaveFixture();
    f.engine.leaveOnline.mockReturnValue(false);
    await expect(f.actions.onTopDeleted(ROOT)).resolves.toBe('kept');
    expect(f.prompt.mock.calls.map(([r]) => r.actions.map((a) => a.label))).toEqual([['Move back']]);
    expect(f.api.leave).not.toHaveBeenCalled();
    expect(f.engine.restoreRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
  });

  it('store failure holds membership and offers retry with fresh readiness and consent', async () => {
    const f = leaveFixture();
    f.engine.prepareLeave.mockResolvedValueOnce({ state: 'ready', count: 0 })
      .mockResolvedValueOnce({ state: 'blocked', count: 2 });
    f.api.leave.mockRejectedValueOnce(new SyncApiError('unavailable', '503'));
    f.prompt.mockImplementation(async (request) => {
      if (request.onProgress) return new Promise((resolve) => request.signal!.addEventListener('abort', () => resolve(null)));
      if (request.actions.some((a) => a.id === 'retry')) {
        expect(request.message).toBe('Could not leave Projects. Try again.');
        expect(request.actions.map((a) => a.label)).toEqual(['Move back', 'Retry']);
        expect(f.engine.finishLeave).toHaveBeenCalledExactlyOnceWith(ROOT, false);
        return 'retry';
      }
      return request.actions[0]!.id === 'leave' ? 'leave' : 'move-back';
    });
    await expect(f.actions.onTopDeleted(ROOT)).resolves.toBe('kept');
    expect(f.engine.prepareLeave).toHaveBeenCalledTimes(2);
    expect(f.api.leave).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(f.engine.restoreRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(f.engine.stopRoot).not.toHaveBeenCalled();
  });

  it.each([
    ['leave', 'Leave', async (fixture: ReturnType<typeof setup>) => {
      expect(fixture.api.leave).toHaveBeenCalledWith(ROOT);
      expect(fixture.engine.prepareLeave).toHaveBeenCalledBefore(fixture.api.leave);
      expect(fixture.engine.stopRoot).not.toHaveBeenCalled();
    }],
    ['move-back', 'Move back', async (fixture: ReturnType<typeof setup>) => {
      expect(fixture.engine.restoreRoot).toHaveBeenCalledWith(ROOT);
      expect(fixture.api.leave).not.toHaveBeenCalled();
    }],
  ] as const)('grantee deleting a top asks Leave or Move back (%s)', async (choice, _label, assertion) => {
    const fixture = setup({ ...record(), role: 'editor', ownerName: 'Alex' });
    fixture.prompt.mockResolvedValueOnce(choice).mockImplementation(async ({ signal }) =>
      new Promise((resolve) => signal!.addEventListener('abort', () => resolve(null))));

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.prompt).toHaveBeenCalledWith(expect.objectContaining({
      message: "Leave ‘Projects’?",
      actions: [{ id: 'leave', label: 'Leave', warning: true }, { id: 'move-back', label: 'Move back' }],
    }));
    await assertion(fixture);
  });

  it('dismissing a grantee top-delete confirmation moves the root back', async () => {
    const fixture = setup({ ...record(), role: 'editor', ownerName: 'Alex' });
    fixture.prompt.mockResolvedValue(null);

    await fixture.actions.onTopDeleted(ROOT);

    expect(fixture.engine.restoreRoot).toHaveBeenCalledExactlyOnceWith(ROOT);
    expect(fixture.api.leave).not.toHaveBeenCalled();
  });

  it('a mounted top delete is a no-op even when the root is not in view', async () => {
    const fixture = setup();
    fixture.engine.rootRecord.mockReturnValue(null);

    await expect(fixture.actions.onTopDeleted(ROOT, true)).resolves.toBe('kept');

    expect(fixture.prompt).not.toHaveBeenCalled();
    expect(fixture.api.trashRoot).not.toHaveBeenCalled();
    expect(fixture.api.leave).not.toHaveBeenCalled();
  });

  it('make local stops finalization when the delete ruling refuses it', async () => {
    const fixture = setup();
    fixture.prompt.mockResolvedValue('make-local');
    fixture.engine.commitLocalSubtree.mockResolvedValue('refused');

    await fixture.actions.makeLocal(ROOT, 'Shared');

    expect(fixture.engine.commitLocalSubtree).toHaveBeenCalledExactlyOnceWith(ROOT, 'Shared', true);
    expect(fixture.registry.completeLocalItem).not.toHaveBeenCalled();
  });

  it('accepted share lands under Shared with me', async () => {
    const fixture = setup();
    fixture.engine.startRoot.mockImplementation(async (root: RootRecord): Promise<undefined> => {
      await fixture.registry.putRoot(root);
      return undefined;
    });
    fixture.api.acceptInvitation.mockResolvedValue({
      vault: { id: OTHER, name: 'Research', role: 'editor', ownerName: 'Alex' },
    });
    fixture.api.listRoots.mockResolvedValue([{
      id: OTHER, name: 'Research', kind: 'folder', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.path).toBe('Shared with me/Alex · Research');
    expect(fixture.api.putPlacement).toHaveBeenCalledWith(OTHER, 'Shared with me/Alex · Research');
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({ rootId: OTHER }), {});
    expect(await fixture.registry.roots()).toContainEqual(expect.objectContaining({
      rootId: OTHER,
      path: 'Shared with me/Alex · Research',
    }));
  });

  it('accepted file share starts with its authoritative kind', async () => {
    const fixture = setup();
    fixture.api.acceptInvitation.mockResolvedValue({
      vault: { id: OTHER, name: 'Map.canvas', role: 'editor', ownerName: 'Alex' },
    });
    fixture.api.listRoots.mockResolvedValue([{
      id: OTHER, name: 'Map.canvas', kind: 'file', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.kind).toBe('file');
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({
      rootId: OTHER, kind: 'file', path: 'Shared with me/Alex · Map.canvas',
    }), {});
  });

  it.each(['held', 'waiting for adoption'] as const)(
    'accepting an invitation to a nested root of a held root mounts it (%s)', async (state) => {
      const fixture = setup();
      const nested: RootRecord = { ...record(OTHER, 'Labs'), role: 'viewer', path: 'Projects/Labs',
        mount: { parentRootId: ROOT, mountNodeId: LABS_NODE },
        ...(state === 'held' ? {} : { adoptionNeeded: true as const }) };
      await fixture.registry.putRoot(nested);
      vi.mocked(fixture.registry.putRoot).mockClear();
      const info: RootInfo = { id: OTHER, name: 'Labs', kind: 'folder', role: 'editor', ownerName: 'Me',
        parent: { rootId: ROOT, mountNodeId: LABS_NODE }, leadRootId: null };
      fixture.engine.mountRoot.mockImplementation(async (root: RootInfo) => {
        await fixture.registry.putRoot({ ...nested, role: root.role });
      });
      fixture.api.acceptInvitation.mockResolvedValue({ vault: { id: OTHER, name: 'Labs', role: 'editor', ownerName: 'Me' } });
      fixture.api.listRoots.mockResolvedValue([info]);

      const accepted = await fixture.actions.acceptInvitation(INVITE);

      expect(fixture.engine.mountRoot).toHaveBeenCalledExactlyOnceWith(info, {});
      expect(accepted).toMatchObject({ rootId: OTHER, path: 'Projects/Labs', role: 'editor' });
      expect(fixture.api.putPlacement).not.toHaveBeenCalled();
      expect(fixture.engine.startRoot).not.toHaveBeenCalled();
      expect(fixture.engine.createRootRecord).not.toHaveBeenCalled();
      // Only the engine's mount wrote the record: an adoption-pending record keeps its journal state.
      expect(vi.mocked(fixture.registry.putRoot).mock.calls).toEqual([[{ ...nested, role: 'editor' }]]);
    },
  );

  it('accepting an invitation to a nested root whose parent is not held places it standalone', async () => {
    const fixture = setup();
    const info: RootInfo = { id: OTHER, name: 'Labs', kind: 'folder', role: 'editor', ownerName: 'Alex',
      parent: { rootId: 'f'.repeat(32), mountNodeId: LABS_NODE }, leadRootId: null };
    fixture.api.acceptInvitation.mockResolvedValue({ vault: { id: OTHER, name: 'Labs', role: 'editor', ownerName: 'Alex' } });
    fixture.api.listRoots.mockResolvedValue([info]);

    const accepted = await fixture.actions.acceptInvitation(INVITE);

    expect(accepted.path).toBe('Shared with me/Alex · Labs');
    expect(fixture.engine.mountRoot).not.toHaveBeenCalled();
    expect(fixture.api.putPlacement).toHaveBeenCalledExactlyOnceWith(OTHER, 'Shared with me/Alex · Labs');
  });

  it('renaming an owned root in place updates its placement and root name', async () => {
    const fixture = setup();

    await fixture.actions.placementMoved(ROOT, 'Renamed');

    expect(fixture.api.putPlacement).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.api.renameRoot).toHaveBeenCalledWith(ROOT, 'Renamed');
    expect(fixture.engine.stagePlacement).toHaveBeenCalledWith(ROOT, 'Renamed', 'Renamed');
    expect(fixture.engine.completePlacement).toHaveBeenCalledWith(ROOT, 'f'.repeat(32), false, 'Renamed');
  });
});

function setup(selected: RootRecord = record(), suppliedRegistry?: Registry, clock?: FakeClock) {
  const roots = [selected, record(OTHER, 'Other')];
  const localItems = new Map<string, string[]>();
  const order: string[] = [];
  const memoryRegistry: Registry = {
    placementRevision: 0, foreignPlacementPaths: async () => [],
    vaultPlacements: async () => ({ bindings: new Map(), foreignReservations: [] }),
    onRegistration: () => () => undefined,
    pendingStops: async () => [],
    stopVersions: async () => ({}),
    checkActivation: vi.fn(),
    deferMountedStop: vi.fn(),
    stoppedPlaceholders: async () => [],
    setStoppedPlaceholders: vi.fn(),
    retireCleanupPublication: vi.fn(),
    setLeavePending: vi.fn(), leavePending: vi.fn(async () => false),
    pendingCleanups: vi.fn(async () => []),
    putCleanup: vi.fn(async () => undefined),
    completeCleanup: vi.fn(async () => undefined),
    claimCleanupNotice: vi.fn(async () => false),
    createdFolders: vi.fn(async () => []),
    setCreatedFolder: vi.fn(async () => undefined),
    pendingAdoptions: vi.fn(async () => []),
    beginAdoption: vi.fn(async () => undefined),
    markAdoptionCopied: vi.fn(async () => undefined),
    completeAdoption: vi.fn(async () => undefined),
    adoptSubtreeRows: vi.fn(async () => undefined),
    close: vi.fn(),
    stopped: vi.fn(async () => false),
    setStopped: vi.fn(async () => undefined),
    roots: vi.fn(async () => roots),
    putRoot: vi.fn(async (root) => {
      const index = roots.findIndex(({ rootId }) => rootId === root.rootId);
      if (index < 0) roots.push(root);
      else roots[index] = root;
    }),
    deleteRoot: vi.fn(async (rootId) => {
      const index = roots.findIndex((root) => root.rootId === rootId);
      if (index >= 0) roots.splice(index, 1);
    }),
    localItems: vi.fn(async (rootId) => [...(localItems.get(rootId) ?? [])]),
    prepareLocalItem: vi.fn(async () => undefined),
    addLocalItem: vi.fn(async (rootId, rel) => {
      localItems.set(rootId, [...(localItems.get(rootId) ?? []), rel]);
      order.push(`local:${rel}`);
    }),
    downloadMode: vi.fn(async () => null),
    setDownloadMode: vi.fn(async () => undefined),
    accountCursor: vi.fn(async () => 0),
    setAccountCursor: vi.fn(async () => undefined),
    autoAdd: vi.fn(async () => true),
    setAutoAdd: vi.fn(async () => undefined),
    pendingLocalItems: vi.fn(async () => []),
    completeLocalItem: vi.fn(async () => undefined),
    beginInclude: vi.fn(async (rootId, rel) => {
      localItems.set(rootId, (localItems.get(rootId) ?? []).filter((item) => item !== rel));
      order.push(`begin:${rel}`);
      return undefined;
    }),
    completeInclude: vi.fn(async (_rootId, rel) => { order.push(`complete:${rel}`); }),
    cancelInclude: vi.fn(async () => undefined),
    localPaths: vi.fn(async () => []),
    includePaths: vi.fn(async () => []),
    reserveLocalPath: vi.fn(async () => undefined),
    releaseLocalPath: vi.fn(async () => undefined),
    rebasePaths: vi.fn(async () => undefined),
    deferredVaultChanges: vi.fn(async () => []),
    deferVaultChanges: vi.fn(async () => undefined),
    completeVaultChange: vi.fn(async () => undefined),
  };
  const registry = suppliedRegistry ?? memoryRegistry;
  const engine = {
    rootRecord: vi.fn((rootId: string) => roots.find((candidate) => candidate.rootId === rootId) ?? null),
    createRootRecord: vi.fn((info: RootInfo, path: string, state: RootRecord['state'] = 'active') => ({
      rootId: info.id, name: info.name, kind: info.kind, role: info.role, ownerName: info.ownerName,
      storeName: `akashic-records-sync:test:${info.id}`, path, state,
    })),
    placementAvailable: vi.fn(async () => true),
    userId: 'test', rootForPath: vi.fn(() => roots[0] ?? null),
    shareableNodeId: (path: string) => path === 'Projects/Labs' ? LABS_NODE : null, committedFileId: () => null,
    fileRevision: () => 0, committedFileVersion: () => null, fileContentCommitted: async () => false, pendingMount: () => undefined,
    planRootBinding: vi.fn(async () => EMPTY_PLAN),
    bindRoot: vi.fn<RootActionEngine['bindRoot']>(async () => ({ committed: true, connected: true })),
    startRoot: vi.fn(async (_record: RootRecord) => undefined),
    resumeRegrant: vi.fn(async () => null),
    leaveOnline: vi.fn(() => true),
    postLeave: vi.fn<RootActionEngine['postLeave']>(async (_, send) => {
      try { await send(); return 'left'; }
      catch { return 'kept'; }
    }),
    prepareLeave: vi.fn<RootActionEngine['prepareLeave']>(async () => ({ state: 'ready', count: 0 })),
    finishLeave: vi.fn<RootActionEngine['finishLeave']>(),
    mountRoot: vi.fn(async (_root: RootInfo) => undefined),
    stopRoot: vi.fn(async () => undefined),
    rollbackRootSetup: vi.fn(async (rootId: string) => {
      await registry.deleteRoot(rootId);
      order.push(`rollback:${rootId}`);
    }),
    prepareLocalSubtree: vi.fn(async () => undefined),
    hasPendingLocalDelete: vi.fn(async () => false),
    includeLocalSubtree: vi.fn(async (_rootId: string, rel: string) => { order.push(`include:${rel}`); }),
    commitLocalSubtree: vi.fn<RootActionEngine['commitLocalSubtree']>(async (rootId: string, rel: string, preparing: boolean) => {
      if (preparing) await registry.addLocalItem(rootId, rel);
      await engine.refreshPlacements();
      await engine.forgetSubtree(rootId, rel);
      return true;
    }),
    refreshPlacements: vi.fn(async () => { order.push('refresh'); }),
    forgetSubtree: vi.fn(async (_rootId: string, rel: string) => { order.push(`forget:${rel}`); }),
    restoreRoot: vi.fn(async () => undefined),
    updatePlacement: vi.fn(async () => undefined),
    stagePlacement: vi.fn(async (rootId: string, path: string, name?: string) => {
      const pendingPlacement = { intentId: 'f'.repeat(32), path, ...(name === undefined ? {} : { name }) };
      const root = roots.find((candidate) => candidate.rootId === rootId)!;
      await registry.putRoot({ ...root, path, pendingPlacement });
      return pendingPlacement;
    }),
    finishPlacementRefresh: vi.fn(),
    completePlacement: vi.fn(async (rootId: string, intentId: string) => {
      const root = (await registry.roots()).find((candidate) => candidate.rootId === rootId);
      if (root?.pendingPlacement?.intentId !== intentId) return;
      const updated = { ...root };
      delete updated.pendingPlacement;
      await registry.putRoot(updated);
    }),
  };
  const api = {
    createRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    putPlacement: vi.fn(async () => undefined),
    renameRoot: vi.fn(async (id: string, name: string) => rootInfo(name, id)),
    trashRoot: vi.fn(async (rootId: string) => { order.push(`trash:${rootId}`); }),
    leave: vi.fn(async () => undefined),
    acceptInvitation: vi.fn(),
    myInvitations: vi.fn(async () => ({ invitations: [{ id: INVITE, vaultId: OTHER, vaultName: 'Research',
      fromName: 'Alex', role: 'editor' as const, createdAt: '', companions: [] }] })),
    listRoots: vi.fn(async (): Promise<RootInfo[]> => []),
    listPlacements: vi.fn(async () => []),
    splitRoot: vi.fn(async (_rootId: string, _nodeId: string, newRootId: string): Promise<RootInfo> => rootInfo('Labs', newRootId)),
    invite: vi.fn(async () => ({}) as never),
    grantCompanions: vi.fn(async () => undefined),
  };
  const prompt = vi.fn<RootActionPrompt>(async () => null);
  const coordinator = new RootActionCoordinator();
  const actions = new RootActions({
    engine: engine as RootActionEngine, registry, api, prompt, coordinator,
    ...(clock === undefined ? {} : { clock }),
  });
  return { actions, engine, registry, api, prompt, coordinator, order };
}

function record(rootId = ROOT, name = 'Projects'): RootRecord {
  return {
    rootId, name, kind: 'folder', role: 'owner', ownerName: 'Me',
    storeName: `akashic-records-sync:test:${rootId}`, path: name, state: 'active',
  };
}

function rootInfo(name: string, id: string): RootInfo {
  return {
    id, name, kind: 'folder', role: 'owner', ownerName: 'Me', parent: null, leadRootId: null,
  };
}

function node(
  id: string,
  parentId: string | null,
  name: string,
  path: string,
  kind: LocalNode['kind'],
): LocalNode {
  return { id, parentId, name, path, kind, revision: 1, syncedSha256: null, mtime: 1, size: 1 };
}

function tree(
  store: Awaited<ReturnType<typeof openLocalStore>>,
  vault: MemoryVault,
  api: ConstructorParameters<typeof TreeSync>[0]['api'],
): TreeSync {
  return new TreeSync({
    api,
    store,
    adapter: vault,
    vaultId: ROOT,
    deviceName: 'Laptop',
    docs: {
      noteCreatedLocally: vi.fn(async () => undefined),
      noteChangedRemotely: vi.fn(async () => undefined),
      noteRemoved: vi.fn(async () => undefined),
      upload: vi.fn(async () => undefined),
    },
    files: NOOP_FILE_HOOKS,
    maxFileBytes: () => 1024,
  });
}

async function realStopFixture(forLocal = false) {
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  const idb = new IDBFactory();
  const registry = await openRegistry('stop-real-engine', idb);
  const noteA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const downloaded = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const placeholder = 'cccccccccccccccccccccccccccccccc';
  const noteB = 'dddddddddddddddddddddddddddddddd';
  const version = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const userId = '66666666666666666666666666666666';
  const sessionId = '77777777777777777777777777777777';
  const records: RootRecord[] = [
    { rootId: ROOT, name: 'Projects', kind: 'folder', role: 'owner', ownerName: 'Me',
      storeName: 'stop-store-a', path: 'Projects', state: 'active' },
    { rootId: OTHER, name: 'Other', kind: 'folder', role: 'owner', ownerName: 'Me',
      storeName: 'stop-store-b', path: 'Other', state: 'active' },
  ];
  for (const item of records) await registry.putRoot(item);
  const noteHash = await hashText('note stays');
  const downloadHash = await hashText('download stays');
  const otherHash = await hashText('other stays');
  const storeA = await openLocalStore('stop-store-a', idb);
  await storeA.setBinding(testBinding(ROOT, 'Projects', userId));
  await storeA.mutate({ putNodes: [
    { ...node(noteA, null, 'Note.md', 'Note.md', 'note'), syncedSha256: noteHash, size: 10 },
    { ...node(downloaded, null, 'download.bin', 'download.bin', 'file'),
      syncedSha256: downloadHash, size: 14, contentVersionId: version, contentSize: 14 },
    { ...node(placeholder, null, 'cold.bin', 'cold.bin', 'file'), syncedSha256: null,
      size: 0, contentVersionId: version, contentSize: 25 * 1024 * 1024 },
  ] });
  await storeA.putFileState({ nodeId: placeholder, versionId: version, sha256: await hashText('remote cold'),
    size: 25 * 1024 * 1024, mtime: 0, status: 'placeholder', pinned: false,
    placeholderPath: 'cold.bin' } as FileState & { placeholderPath: string });
  if (forLocal) {
    const items = await storeA.nodes();
    await storeA.mutate({ putNodes: [node('4'.repeat(32), null, 'Assets', 'Assets', 'folder'),
      ...items.map((item) => ({ ...item, path: `Assets/${item.path}`, parentId: '4'.repeat(32) }))] });
    const cold = (await storeA.fileStates())[0]!;
    await storeA.putFileState({ ...cold, size: 11, placeholderPath: 'Assets/cold.bin' } as FileState);
  }
  storeA.close();
  const storeB = await openLocalStore('stop-store-b', idb);
  await storeB.setBinding(testBinding(OTHER, 'Other', userId));
  await storeB.mutate({ putNodes: [
    { ...node(noteB, null, 'Note.md', 'Note.md', 'note'), syncedSha256: otherHash, size: 11 },
  ] });
  storeB.close();
  const vault = new MemoryVault({
    'Projects/Note.md': 'note stays',
    'Projects/download.bin': 'download stays',
    'Projects/cold.bin': '',
    'Other/Note.md': 'other stays',
  });
  const roots = new Map<string, Array<Record<string, unknown>>>([
    [ROOT, [
      serverNode(noteA, 'Note.md', 'note', noteHash),
      serverNode(downloaded, 'download.bin', 'file', null, version, downloadHash, 14),
      serverNode(placeholder, 'cold.bin', 'file', null, version, await hashText('remote cold'), 25 * 1024 * 1024),
    ]],
    [OTHER, [serverNode(noteB, 'Note.md', 'note', otherHash)]],
  ]);
  if (forLocal) {
    await vault.rename('Projects', 'Temp');
    await vault.createFolder('Projects');
    await vault.rename('Temp', 'Projects/Assets');
    roots.set(ROOT, [{ id: '4'.repeat(32), parent_id: null, name: 'Assets', kind: 'folder',
      revision: 1, text_sha256: null, content: null, mount: null }, ...roots.get(ROOT)!.map((item) => ({
      ...item, parent_id: '4'.repeat(32), ...(item.id === placeholder ? {
        content: { version_id: version, sha256: '', size: 11, seq: 1 },
      } : {}),
    }))]);
    roots.get(ROOT)!.find((item) => item.id === placeholder)!.content = {
      version_id: version, sha256: await hashText('remote cold'), size: 11, seq: 1,
    };
  }
  const runtimeApi = {
    listVaults: async () => ({ vaults: [] }),
    listRoots: async () => records.map((item) => ({ id: item.rootId, name: item.name,
      kind: item.kind, role: item.role, ownerName: item.ownerName })),
    people: async () => ({ people: [], invitations: null }),
    capabilities: async () => ({
      service: { name: 'test', instance: 'test', version: 'test' },
      api: { version: 2, revision: 0, supported_versions: [2] },
      capabilities: [],
      auth: { user: { id: userId, email: null, display_name: 'Me', role: 'owner' },
        device_session_id: sessionId, device_name: 'Laptop' },
      sync: { url: 'ws://service.test/v2/sync' },
    }),
    getTree: async (rootId: string) => ({ seq: 0, nodes: roots.get(rootId) ?? [] }),
    applyOps: vi.fn(async (_id: string, ops: Array<{ op_id: string }>) => ({
      results: ops.map(({ op_id }) => ({ op_id, status: 'ok', node: null })),
    })),
    getAccessToken: async () => 'token',
    onUnauthorized: async () => null,
    getFeed: async (_rootId: string, after: number) => ({ events: [], last_seq: after, reset: false }),
    issuePasses: async () => ({ passes: [] }),
    storage: async () => ({ used_bytes: 0, quota_bytes: 1_000_000_000,
      max_file_bytes: 268_435_456, piece_bytes: 4_194_304, mobile_download_bytes: 20_971_520 }),
    startUpload: vi.fn(async () => { throw new Error('unexpected upload'); }),
    putPiece: vi.fn(async () => ({ missing: [] })),
    commitUpload: vi.fn(async () => { throw new Error('unexpected commit'); }),
    cancelUpload: vi.fn(async () => undefined),
    cancelUploadIntent: vi.fn(async () => undefined),
    downloadRange: vi.fn(async () => new TextEncoder().encode('remote cold')),
    putContentThumbnail: vi.fn(async () => undefined),
    getContentThumbnail: vi.fn(async () => null),
    putVersionThumbnail: vi.fn(async () => undefined),
    getVersionThumbnail: vi.fn(async () => null),
  } as unknown as SyncEngineApi;
  const engineDeps: ConstructorParameters<typeof SyncEngine>[0] = {
    api: runtimeApi,
    registry,
    openStore: (name) => openLocalStore(name, idb),
    deleteStore: (name) => deleteTestDatabase(idb, name),
    adapter: vault,
    serviceUrl: 'https://service.test/',
    userId,
    deviceName: 'Laptop',
    deviceSessionId: sessionId,
    openFeedSocket: () => ({ readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
      send: () => undefined, close: () => undefined }),
    clock: new FakeClock(),
    isMobile: true,
    createThumbnailRenderer: () => ({ render: async () => null }),
  };
  const engine = new SyncEngine(engineDeps);
  await engine.startAll();
  const api = {
    createRoot: vi.fn(), putPlacement: vi.fn(async () => undefined), renameRoot: vi.fn(),
    trashRoot: vi.fn(), leave: vi.fn(), acceptInvitation: vi.fn(),
    myInvitations: vi.fn(async () => ({ invitations: [] })),
    listRoots: vi.fn(async () => []), listPlacements: vi.fn(async () => []), splitRoot: vi.fn(), invite: vi.fn(), grantCompanions: vi.fn(),
  };
  const prompt = vi.fn<RootActionPrompt>(async () => 'stop');
  const actions = new RootActions({
    engine, registry, api, prompt, coordinator: new RootActionCoordinator(), clock: new FakeClock(),
  });
  const otherStore = await openLocalStore('stop-store-b', idb);
  return { idb, registry, vault, engine, engineDeps, runtimeApi, api, prompt, actions, otherStore, otherNoteId: noteB };
}

function testBinding(rootId: string, name: string, userId: string): Binding {
  return { serviceUrl: 'https://service.test/', vaultId: rootId, vaultName: name,
    userId, boundAt: 1, role: 'owner', ownerName: 'Me' };
}

function serverNode(
  id: string,
  name: string,
  kind: 'note' | 'file',
  textSha256: string | null,
  versionId?: string,
  sha256?: string,
  size?: number,
) {
  return { id, parent_id: null, name, kind, revision: 1, text_sha256: textSha256,
    content: versionId === undefined ? null : {
      version_id: versionId, sha256: sha256!, size: size!, seq: 1,
    }, mount: null };
}

async function hashText(text: string): Promise<string> {
  return sha256Bytes(new TextEncoder().encode(text));
}

function deleteTestDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('database deletion failed'));
    request.onblocked = () => reject(new Error('database deletion blocked'));
  });
}
