import { describe, expect, it, vi } from 'vitest';

import { AccountSync, type AccountSyncEngine } from '../src/sync/accountSync';
import type { FeedHub } from '../src/sync/feedHub';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import type { Registry, RootRecord } from '../src/sync/registry';
import type { AccountFeedPage, Placement, RootInfo } from '../src/sync/rootsContract';
import { deferred, FakeClock } from './helpers';

const FIRST = '11111111111111111111111111111111';
const SECOND = '22222222222222222222222222222222';

describe('AccountSync', () => {
  it('reports the root of every applied event, and null after a reset reconcile', async () => {
    const first = root('First', FIRST);
    const second = root('Second', SECOND);
    const onRootEvent = vi.fn();
    const f = setup([record(first, 'First'), record(second, 'Second')], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: { ...first, name: 'Renamed' }, placement: null },
      { seq: 2, kind: 'root.updated', rootId: SECOND, root: second, placement: null },
    ], [], undefined, undefined, onRootEvent);
    await f.sync.catchUp();
    expect(onRootEvent.mock.calls).toEqual([[FIRST], [SECOND]]);
    f.api.getAccountFeed.mockResolvedValueOnce({ cursor: 2, reset: true, events: [] });
    await f.sync.catchUp();
    expect(onRootEvent.mock.calls.slice(2)).toEqual([[null]]);
  });

  it('an unchanged root.updated skips the engine update', async () => {
    const first = root('First', FIRST);
    const onRootEvent = vi.fn();
    const f = setup([record(first, 'First')], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: first, placement: null },
    ], [], undefined, undefined, onRootEvent);
    f.engine.rootInfoApplied.mockResolvedValue(true);
    await f.sync.catchUp();
    expect(f.engine.rootInfoApplied).toHaveBeenCalledWith(first);
    expect(f.engine.updateRootFromAccount).not.toHaveBeenCalled();
    expect(onRootEvent.mock.calls).toEqual([[FIRST]]);
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('a root.updated the engine has not applied (for example a pending loss) still reaches the engine', async () => {
    const first = root('First', FIRST);
    const f = setup([record(first, 'First')], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: first, placement: null },
    ]);
    await f.sync.catchUp();
    expect(f.engine.updateRootFromAccount).toHaveBeenCalledExactlyOnceWith(first);
  });

  it('an unchanged roster event during an in-flight split neither waits nor reconciles', async () => {
    const coordinator = new RootActionCoordinator();
    const claim = coordinator.claim(FIRST);
    const first = root('First', FIRST);
    const onRootEvent = vi.fn();
    const f = setup([record(first, 'First')], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: first, placement: null },
    ], [], undefined, coordinator, onRootEvent);
    f.engine.rootInfoApplied.mockResolvedValue(true);
    const waiting = vi.spyOn(coordinator, 'wait');
    try {
      await f.sync.catchUp();
    } finally { claim.complete(); }
    expect(waiting).not.toHaveBeenCalled();
    expect(f.api.listRoots).not.toHaveBeenCalled();
    expect(f.engine.mountRoot).not.toHaveBeenCalled();
    expect(onRootEvent.mock.calls).toEqual([[FIRST]]);
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('a changed root.updated during an in-flight action keeps the wait-then-reconcile path', async () => {
    const coordinator = new RootActionCoordinator();
    const claim = coordinator.claim(FIRST);
    const first = root('First', FIRST);
    const onRootEvent = vi.fn();
    const f = setup([record(first, 'First')], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: { ...first, name: 'Renamed' }, placement: null },
    ], [], undefined, coordinator, onRootEvent);
    const waiting = vi.spyOn(coordinator, 'wait');
    const catchingUp = f.sync.catchUp();
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(FIRST));
    } finally { claim.complete(); await catchingUp; }
    expect(f.api.listRoots).toHaveBeenCalledTimes(1);
    expect(onRootEvent.mock.calls).toEqual([[FIRST]]);
  });

  it.each(['root.updated', 'root.added', 'snapshot'] as const)(
    'a stale %s cannot overwrite or re-add a root during Leave', async (kind) => {
      const coordinator = new RootActionCoordinator();
      const claim = coordinator.claim(FIRST);
      const shared = root('Shared', FIRST, 'editor');
      const f = setup([record(shared, 'Shared', 'leaving')], [], [], undefined, coordinator);
      f.api.listRoots.mockResolvedValue([shared]);
      f.api.getAccountFeed.mockResolvedValueOnce({ cursor: 1, reset: kind === 'snapshot',
        events: kind === 'snapshot' ? [] : [{ seq: 1, kind, rootId: FIRST, root: shared, placement: null }] })
        .mockResolvedValue({ cursor: 1, reset: false, events: [] });
      const waiting = vi.spyOn(coordinator, 'wait');
      const catchingUp = f.sync.catchUp();
      try {
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(FIRST));
        expect(f.engine.updateRootFromAccount).not.toHaveBeenCalled();
        await f.registry.deleteRoot(FIRST);
        f.api.listRoots.mockResolvedValue([]);
      } finally { claim.complete(); await catchingUp; }
      expect(f.engine.startRoot).not.toHaveBeenCalled();
      expect(await f.registry.accountCursor()).toBe(1);
    },
  );

  it.each(['parentless', 'nested without a held parent'])(
    'applies the current placement from another device after a failed Leave (%s)', async (kind) => {
      const coordinator = new RootActionCoordinator();
      const claim = coordinator.claim(FIRST);
      const shared = root('Shared', FIRST, 'editor');
      if (kind === 'nested without a held parent') shared.parent = { rootId: SECOND, mountNodeId: '3'.repeat(32) };
      const f = setup([record(shared, 'Old', 'leaving')], [
        { seq: 1, kind: 'placement.changed', rootId: FIRST, root: null, placement: 'Intermediate' },
      ], [], undefined, coordinator);
      f.api.listRoots.mockResolvedValue([shared]);
      f.api.listPlacements.mockResolvedValue([{ rootId: FIRST, path: 'Moved' }]);
      const waiting = vi.spyOn(coordinator, 'wait');
      const catchingUp = f.sync.catchUp();
      try {
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(FIRST));
        expect(await f.registry.accountCursor()).toBe(0);
        await f.registry.putRoot(record(shared, 'Old'));
      } finally { claim.complete(); await catchingUp; }
      expect(f.engine.moveRootLocally).toHaveBeenCalledExactlyOnceWith(FIRST, 'Moved');
      expect(f.engine.mountRoot).not.toHaveBeenCalled();
      expect(await f.registry.accountCursor()).toBe(1);
    },
  );

  it('a role event during failed Leave keeps a local move pending publication', async () => {
    const coordinator = new RootActionCoordinator();
    const claim = coordinator.claim(FIRST);
    const shared = root('Shared', FIRST, 'editor');
    const updated = { ...shared, role: 'viewer' as const };
    const moved = { ...record(shared, 'C'), pendingPlacement: { intentId: '4'.repeat(32), path: 'C' } };
    const f = setup([{ ...moved, state: 'leaving' }], [
      { seq: 1, kind: 'root.updated', rootId: FIRST, root: updated, placement: null },
    ], [], undefined, coordinator);
    f.api.listPlacements.mockResolvedValue([{ rootId: FIRST, path: 'A' }]);
    const waiting = vi.spyOn(coordinator, 'wait');
    const catchingUp = f.sync.catchUp();
    try {
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(FIRST));
      await f.registry.putRoot(moved);
    } finally { claim.complete(); await catchingUp; }
    expect(f.engine.updateRootFromAccount).toHaveBeenCalledExactlyOnceWith(updated);
    expect(f.engine.moveRootLocally).not.toHaveBeenCalled();
    expect(f.engine.rootRecord(FIRST)).toMatchObject({ path: 'C', pendingPlacement: moved.pendingPlacement });
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('publication completes while an ordinary placement page is outstanding', async () => {
    const local = record(root('Shared', FIRST, 'editor'), 'C');
    const f = setup([{ ...local, pendingPlacement: { intentId: '4'.repeat(32), path: 'C' } }], []);
    f.api.getAccountFeed.mockImplementationOnce(async () => {
      const event = { seq: 1, kind: 'placement.changed' as const, rootId: FIRST, root: null, placement: 'A' };
      await f.registry.putRoot(local);
      return { cursor: 1, reset: false, events: [event] };
    });
    f.api.listPlacements.mockResolvedValue([{ rootId: FIRST, path: 'D' }]);
    await f.sync.catchUp();
    expect(f.engine.moveRootLocally).toHaveBeenCalledExactlyOnceWith(FIRST, 'D');
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it.each(['targeted', 'reset'])('publication completes while listRoots is outstanding (%s)', async (kind) => {
    const coordinator = new RootActionCoordinator();
    const shared = root('Shared', FIRST, 'editor');
    const local = record(shared, 'C');
    const f = setup([{ ...local, pendingPlacement: { intentId: '4'.repeat(32), path: 'C' } }],
      kind === 'targeted' ? [{ seq: 1, kind: 'root.updated', rootId: FIRST, root: shared, placement: null }] : [],
      [], undefined, coordinator);
    if (kind === 'targeted') coordinator.claim(FIRST).complete();
    else f.api.getAccountFeed.mockResolvedValueOnce({ cursor: 1, reset: true, events: [] });
    const listing = deferred<void>(), release = deferred<void>();
    let serverPath = 'A';
    f.api.listPlacements.mockImplementation(async () => [{ rootId: FIRST, path: serverPath }]);
    f.api.listRoots.mockImplementation(async () => {
      listing.resolve();
      await release.promise;
      return [shared];
    });
    const catchingUp = f.sync.catchUp();
    await listing.promise;
    serverPath = 'C';
    await f.registry.putRoot(local);
    release.resolve();
    await catchingUp;
    expect(f.engine.moveRootLocally).not.toHaveBeenCalled();
    expect(f.api.listPlacements).toHaveLastResolvedWith([{ rootId: FIRST, path: 'C' }]);
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('keeps the cursor until a placement refresh succeeds after the claim is gone', async () => {
    const coordinator = new RootActionCoordinator();
    const shared = root('Shared', FIRST, 'editor');
    const f = setup([record(shared, 'Old')], [
      { seq: 1, kind: 'placement.changed', rootId: FIRST, root: null, placement: 'Stale' },
    ], [], undefined, coordinator);
    f.api.listRoots.mockResolvedValue([shared]);
    f.api.listPlacements.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ rootId: FIRST, path: 'New' }]);
    const claim = coordinator.claim(FIRST);
    const catchingUp = f.sync.catchUp();
    claim.complete();
    await expect(catchingUp).rejects.toThrow('offline');
    expect(await f.registry.accountCursor()).toBe(0);
    await f.sync.catchUp();
    expect(f.engine.moveRootLocally).toHaveBeenCalledExactlyOnceWith(FIRST, 'New');
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it.each(['root.added', 'root.updated', 'root.removed'] as const)(
    'applies a fresh grant or role after successful Leave (%s)', async (kind) => {
      const coordinator = new RootActionCoordinator();
      const claim = coordinator.claim(FIRST);
      const shared = root('Shared', FIRST, 'editor');
      const fresh = root('Regranted', FIRST, 'viewer');
      const f = setup([record(shared, 'Old', 'leaving')], [
        { seq: 1, kind, rootId: FIRST, root: kind === 'root.removed' ? null : shared, placement: 'Old' },
      ], [], undefined, coordinator);
      const waiting = vi.spyOn(coordinator, 'wait');
      const catchingUp = f.sync.catchUp();
      try {
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledWith(FIRST));
        if (kind !== 'root.updated') await f.registry.deleteRoot(FIRST);
        else await f.registry.putRoot(record(shared, 'Old'));
        f.api.listRoots.mockResolvedValue([fresh]);
        f.api.listPlacements.mockResolvedValue([{ rootId: FIRST, path: 'New' }]);
      } finally { claim.complete(); await catchingUp; }
      if (kind !== 'root.updated') {
        expect(f.engine.startRoot).toHaveBeenCalledExactlyOnceWith(record(fresh, 'New'));
      } else {
        expect(f.engine.updateRootFromAccount).toHaveBeenCalledExactlyOnceWith(fresh);
        expect(f.engine.moveRootLocally).toHaveBeenCalledExactlyOnceWith(FIRST, 'New');
      }
      expect(await f.registry.accountCursor()).toBe(1);
    },
  );

  it.each(['during acquisition', 'between passes'] as const)(
    'never re-adds a departed root when Leave starts %s of a snapshot', async (when) => {
      const coordinator = new RootActionCoordinator();
      const shared = root('Shared', FIRST, 'editor');
      const f = setup([record(shared, 'Old')], [], [], undefined, coordinator);
      f.api.getAccountFeed.mockResolvedValueOnce({ cursor: 1, reset: true, events: [] });
      f.api.listRoots.mockResolvedValueOnce([shared]).mockResolvedValue([]);
      const paused = deferred<void>(), release = deferred<void>();
      const pause = async () => { paused.resolve(); await release.promise; };
      if (when === 'during acquisition') {
        f.api.listPlacements.mockImplementationOnce(async () => { await pause(); return []; });
      } else {
        vi.mocked(f.registry.autoAdd).mockImplementationOnce(async () => { await pause(); return true; });
      }
      const catchingUp = f.sync.catchUp();
      await paused.promise;
      const claim = coordinator.claim(FIRST);
      await f.registry.deleteRoot(FIRST);
      claim.complete();
      release.resolve();
      await catchingUp;
      expect(f.engine.startRoot).not.toHaveBeenCalled();
      expect(f.engine.rootRecord(FIRST)).toBeNull();
      expect(await f.registry.accountCursor()).toBe(1);
    },
  );

  it.each(['event', 'snapshot'])('hands a registry-only removal to the host before advancing the %s cursor', async (kind) => {
    const f = setup([record(root('Cold', FIRST, 'editor'), 'Cold')], []);
    f.engine.rootRecord = () => null;
    f.api.getAccountFeed.mockResolvedValueOnce({ cursor: 1, reset: kind === 'snapshot',
      events: kind === 'event' ? [{ seq: 1, kind: 'root.removed', rootId: FIRST, root: null, placement: null }] : [] })
      .mockResolvedValue({ cursor: 1, reset: false, events: [] });
    f.engine.stopRoot.mockImplementation(async () => { expect(await f.registry.accountCursor()).toBe(0); });
    await f.sync.catchUp();
    expect(f.engine.stopRoot).toHaveBeenCalledExactlyOnceWith(FIRST, 'removed');
    expect(await f.registry.accountCursor()).toBe(1);
  });

  it('nested root of a held root is always held at its mount', async () => {
    const nested = { ...root('Nested', SECOND), parent: { rootId: FIRST, mountNodeId: '3'.repeat(32) } };
    const fixture = setup([record(root('Parent', FIRST), 'Parent')], [
      { seq: 1, kind: 'root.added', rootId: SECOND, root: nested, placement: 'Wrong' },
    ]);
    vi.mocked(fixture.registry.autoAdd).mockResolvedValue(false);
    await fixture.sync.catchUp();
    expect(fixture.engine.mountRoot).toHaveBeenCalledExactlyOnceWith(nested);
    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    expect(fixture.engine.placementAvailable).not.toHaveBeenCalled();
  });

  it('a companion whose lead is held lands in the lead group folder', async () => {
    const LEAD = '5'.repeat(32);
    const lead = { ...root('Plan.md', LEAD, 'editor'), kind: 'file' as const };
    const image = { ...root('img.png', FIRST, 'editor'), kind: 'file' as const, leadRootId: LEAD };
    const fixture = setup([record(lead, 'Shared with me/Alex · Plan/Plan.md')], [
      { seq: 1, kind: 'root.added', rootId: FIRST, root: image, placement: null },
    ]);
    fixture.engine.placementAvailable.mockResolvedValue(true);
    await fixture.sync.catchUp();
    expect(fixture.engine.startRoot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      rootId: FIRST, path: 'Shared with me/Alex · Plan/img.png', leadRootId: LEAD,
    }));
  });

  it('refreshes the lead on a held standalone companion even when its parent is not held', async () => {
    const image = { ...root('Image.png', FIRST, 'viewer'), kind: 'file' as const, leadRootId: SECOND,
      parent: { rootId: '4'.repeat(32), mountNodeId: '5'.repeat(32) } };
    const f = setup([record({ ...image, leadRootId: null }, 'Image.png')], [
      { seq: 1, kind: 'root.added', rootId: FIRST, root: image, placement: null },
    ]);
    await f.sync.catchUp();
    expect(f.engine.updateRootFromAccount).toHaveBeenCalledExactlyOnceWith(image);
    expect(f.engine.mountRoot).not.toHaveBeenCalled();
  });

  it('keeps the basename when an inherited recipient holds the lead as a mounted note', async () => {
    const lead = { ...root('Plan.md', SECOND, 'editor'), kind: 'file' as const };
    const image = { ...root('photo.png', FIRST, 'editor'), kind: 'file' as const, leadRootId: SECOND };
    const parent = record(root('Folder', '5'.repeat(32), 'editor'), 'Shared with me/Alex · Folder');
    const mounted = { ...record(lead, `${parent.path}/Plan.md`),
      mount: { parentRootId: parent.rootId, mountNodeId: '3'.repeat(32) } };
    const fixture = setup([parent, mounted], [
      { seq: 1, kind: 'root.added', rootId: FIRST, root: image, placement: null },
    ]);
    await fixture.sync.catchUp();
    expect(fixture.engine.startRoot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      rootId: FIRST, path: 'Shared with me/Alex · Plan/photo.png',
    }));
  });

  it('a companion of a lone shared note gets the note group folder name', async () => {
    const LEAD = '5'.repeat(32);
    const lead = { ...root('Plan.md', LEAD, 'editor'), kind: 'file' as const };
    const image = { ...root('img.png', FIRST, 'editor'), kind: 'file' as const, leadRootId: LEAD };
    const fixture = setup([record(lead, 'Shared with me/Alex · Plan.md')], [
      { seq: 1, kind: 'root.added', rootId: FIRST, root: image, placement: null },
    ]);
    fixture.engine.placementAvailable.mockResolvedValue(true);
    await fixture.sync.catchUp();
    expect(fixture.engine.startRoot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: 'Shared with me/Alex · Plan/img.png',
    }));
  });

  it('a companion of a lead this account owns is not moved into a group folder', async () => {
    const LEAD = '5'.repeat(32);
    const lead = { ...root('Plan.md', LEAD), kind: 'file' as const };
    const image = { ...root('img.png', FIRST), kind: 'file' as const, leadRootId: LEAD };
    const fixture = setup([record(lead, 'Notes/Plan.md')], [
      { seq: 1, kind: 'root.added', rootId: FIRST, root: image, placement: null },
    ]);
    fixture.engine.placementAvailable.mockResolvedValue(true);
    await fixture.sync.catchUp();
    expect(fixture.engine.startRoot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'img.png' }));
  });

  it('second root at the top lands at its name', async () => {
    const first = record(root('First', FIRST), '');
    const fixture = setup([first], [{
      seq: 1,
      kind: 'root.added',
      rootId: SECOND,
      root: root('Second', SECOND),
      placement: '',
    }]);
    fixture.engine.placementAvailable.mockImplementation(async (path, rootId) =>
      path !== '' && !fixture.records.some((candidate) => candidate.rootId !== rootId && candidate.path === path));

    await fixture.sync.catchUp();

    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({
      rootId: SECOND,
      path: 'Second',
      storeName: `akashic-records-sync:test:${SECOND}`,
    }));
    expect(await fixture.registry.accountCursor()).toBe(1);
  });

  it('placement change from another device moves the top locally when free and keeps it when taken', async () => {
    const held = record(root('Held', FIRST), 'Old');
    const fixture = setup([held], [{
      seq: 1,
      kind: 'placement.changed',
      rootId: FIRST,
      root: null,
      placement: 'Free',
    }, {
      seq: 2,
      kind: 'placement.changed',
      rootId: FIRST,
      root: null,
      placement: 'Taken',
    }]);
    fixture.engine.moveRootLocally
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await fixture.sync.catchUp();

    expect(fixture.engine.moveRootLocally.mock.calls).toEqual([
      [FIRST, 'Free'],
      [FIRST, 'Taken'],
    ]);
    expect(await fixture.registry.accountCursor()).toBe(2);
  });

  it('drains every initial account page without waiting for a socket target', async () => {
    const held = record(root('Held', FIRST), 'Held');
    const added = {
      seq: 1,
      kind: 'root.added' as const,
      rootId: SECOND,
      root: root('Second', SECOND),
      placement: 'Second',
    };
    const moved = {
      seq: 2,
      kind: 'placement.changed' as const,
      rootId: FIRST,
      root: null,
      placement: 'Moved',
    };
    const fixture = setup([held], []);
    fixture.api.getAccountFeed.mockImplementation(async (after: number) => {
      if (after === 0) return { events: [added], cursor: 1, reset: false };
      if (after === 1) return { events: [moved], cursor: 2, reset: false };
      return { events: [], cursor: after, reset: false };
    });

    await fixture.sync.catchUp();

    expect(fixture.api.getAccountFeed.mock.calls).toEqual([[0], [1], [2]]);
    expect(fixture.engine.startRoot).toHaveBeenCalledWith(expect.objectContaining({ rootId: SECOND }));
    expect(fixture.engine.moveRootLocally).toHaveBeenCalledWith(FIRST, 'Moved');
    expect(await fixture.registry.accountCursor()).toBe(2);
  });

  it('stop during a pending account feed applies no event and writes no cursor', async () => {
    const page = deferred<AccountFeedPage>();
    const fixture = setup([], []);
    fixture.api.getAccountFeed.mockReturnValueOnce(page.promise);

    const started = fixture.sync.start();
    await Promise.resolve();
    let stopped = false;
    const stopping = fixture.sync.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);

    page.resolve({
      events: [{ seq: 1, kind: 'root.added', rootId: FIRST, root: root('Late', FIRST), placement: 'Late' }],
      cursor: 1,
      reset: false,
    });
    await Promise.all([started, stopping]);

    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    expect(fixture.registry.setAccountCursor).not.toHaveBeenCalled();
    expect(await fixture.registry.accountCursor()).toBe(0);
  });

  it('stop during a pending prime drains it without applying an event or writing a cursor', async () => {
    const page = deferred<AccountFeedPage>();
    const fixture = setup([], []);
    fixture.api.getAccountFeed.mockReturnValueOnce(page.promise);

    const priming = fixture.sync.prime();
    const primed = priming.then(() => 'completed' as const, () => 'stopped' as const);
    await Promise.resolve();
    let stopped = false;
    const stopping = fixture.sync.stop().then(() => { stopped = true; });
    await flushPromises();
    expect(stopped).toBe(false);

    page.resolve({
      events: [{ seq: 1, kind: 'root.added', rootId: FIRST, root: root('Late', FIRST), placement: 'Late' }],
      cursor: 1,
      reset: false,
    });
    await stopping;
    expect(await primed).toBe('stopped');

    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    expect(fixture.registry.setAccountCursor).not.toHaveBeenCalled();
    expect(await fixture.registry.accountCursor()).toBe(0);
  });

  it('a rejecting account feed retries with bounded backoff and exposes persistent failure', async () => {
    const clock = new FakeClock();
    const fixture = setup([], [], [], clock);
    const first = deferred<AccountFeedPage>();
    fixture.api.getAccountFeed
      .mockReturnValueOnce(first.promise)
      .mockRejectedValue(new Error('offline'));

    const starting = fixture.sync.start();
    await Promise.resolve();
    fixture.accountListener()?.(1);
    first.reject(new Error('offline'));
    await expect(starting).rejects.toThrow('offline');
    expect(fixture.api.getAccountFeed).toHaveBeenCalledTimes(1);
    expect(clock.timers.size).toBe(1);

    clock.advance(1_000);
    await flushPromises();
    expect(fixture.api.getAccountFeed).toHaveBeenCalledTimes(2);
    expect(clock.timers.size).toBe(1);

    clock.advance(2_000);
    await flushPromises();
    expect(fixture.api.getAccountFeed).toHaveBeenCalledTimes(3);
    expect(clock.timers.size).toBe(0);
    expect(fixture.accountError()).toBe('offline');
    expect(fixture.engine.setAccountSyncError).toHaveBeenCalledWith('offline');

    clock.advance(60_000);
    await flushPromises();
    expect(fixture.api.getAccountFeed).toHaveBeenCalledTimes(3);
    await fixture.sync.stop();
  });

  it('waits for a successful local setup before applying its root-added echo', async () => {
    const coordinator = new RootActionCoordinator();
    const claim = coordinator.claim(FIRST);
    const fixture = setup([], [{
      seq: 1,
      kind: 'root.added',
      rootId: FIRST,
      root: root('First', FIRST),
      placement: 'First',
    }], [], undefined, coordinator);

    const catchingUp = fixture.sync.catchUp();
    await flushPromises();
    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    fixture.records.push(record(root('First', FIRST), 'First'));
    claim.complete();
    await catchingUp;

    expect(fixture.engine.updateRootFromAccount).toHaveBeenCalledWith(root('First', FIRST));
    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    expect(await fixture.registry.accountCursor()).toBe(1);
  });

  it('skips adoption when the local setup claim is cancelled after failure', async () => {
    const coordinator = new RootActionCoordinator();
    const claim = coordinator.claim(FIRST);
    const fixture = setup([], [{
      seq: 1,
      kind: 'root.added',
      rootId: FIRST,
      root: root('First', FIRST),
      placement: 'First',
    }], [], undefined, coordinator);

    const catchingUp = fixture.sync.catchUp();
    await flushPromises();
    claim.cancel();
    await catchingUp;

    expect(fixture.engine.startRoot).not.toHaveBeenCalled();
    expect(fixture.engine.updateRootFromAccount).not.toHaveBeenCalled();
    expect(await fixture.registry.accountCursor()).toBe(1);
  });

  it.each(['owner', 'editor'] as const)('a disposed lifecycle unblocks its waiter without blocking a separate device coordinator (%s)', async (role) => {
    const firstCoordinator = new RootActionCoordinator();
    firstCoordinator.claim(FIRST);
    const event = {
      seq: 1,
      kind: 'root.added' as const,
      rootId: FIRST,
      root: root('First', FIRST, role),
      placement: 'First',
    };
    const stale = setup([], [event], [], undefined, firstCoordinator);
    const fresh = setup([], [event], [], undefined, new RootActionCoordinator());

    const staleCatchUp = stale.sync.catchUp();
    const freshCatchUp = fresh.sync.catchUp();
    await vi.waitFor(() => expect(fresh.engine.startRoot)
      .toHaveBeenCalledWith(expect.objectContaining({ rootId: FIRST })));

    expect(stale.engine.startRoot).not.toHaveBeenCalled();
    firstCoordinator.dispose();
    await Promise.all([staleCatchUp, freshCatchUp]);

    expect(stale.engine.startRoot).not.toHaveBeenCalled();
    expect(await stale.registry.accountCursor()).toBe(1);
  });
});

function setup(
  initial: RootRecord[],
  events: AccountFeedPage['events'],
  order: string[] = [],
  clock?: FakeClock,
  coordinator = new RootActionCoordinator(),
  onRootEvent?: (rootId: string | null) => void,
) {
  const records = [...initial];
  let cursor = 0;
  let accountListener: ((seq: number) => void) | null = null;
  let accountError: string | null = null;
  const registry: Registry = {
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
    prepareLocalItem: vi.fn(async () => undefined),
    close: vi.fn(),
    stopped: vi.fn(async () => false),
    setStopped: vi.fn(async () => undefined),
    roots: vi.fn(async () => [...records]),
    putRoot: vi.fn(async (next) => {
      const index = records.findIndex(({ rootId }) => rootId === next.rootId);
      if (index < 0) records.push(next);
      else records[index] = next;
    }),
    deleteRoot: vi.fn(async (rootId) => {
      const index = records.findIndex((candidate) => candidate.rootId === rootId);
      if (index >= 0) records.splice(index, 1);
    }),
    localItems: vi.fn(async () => []),
    addLocalItem: vi.fn(async () => undefined),
    pendingLocalItems: vi.fn(async () => []),
    completeLocalItem: vi.fn(async () => undefined),
    beginInclude: vi.fn(async () => undefined),
    completeInclude: vi.fn(async () => undefined),
    cancelInclude: vi.fn(async () => undefined),
    localPaths: vi.fn(async () => []),
    includePaths: vi.fn(async () => []),
    reserveLocalPath: vi.fn(async () => undefined),
    releaseLocalPath: vi.fn(async () => undefined),
    rebasePaths: vi.fn(async () => undefined),
    deferredVaultChanges: vi.fn(async () => []),
    deferVaultChanges: vi.fn(async () => undefined),
    completeVaultChange: vi.fn(async () => undefined),
    downloadMode: vi.fn(async () => null),
    setDownloadMode: vi.fn(async () => undefined),
    accountCursor: vi.fn(async () => cursor),
    setAccountCursor: vi.fn(async (next) => { cursor = next; order.push('cursor'); }),
    autoAdd: vi.fn(async () => true),
    setAutoAdd: vi.fn(async () => undefined),
  };
  const engine: AccountSyncEngine & {
    rootInfoApplied: ReturnType<typeof vi.fn>;
    placementAvailable: ReturnType<typeof vi.fn>;
    startRoot: ReturnType<typeof vi.fn>;
    stopRoot: ReturnType<typeof vi.fn>;
    moveRootLocally: ReturnType<typeof vi.fn>;
  } = {
    rootRecord: (rootId) => records.find((candidate) => candidate.rootId === rootId) ?? null,
    createRootRecord: (info, path, state = 'active') => record(info, path, state),
    placementAvailable: vi.fn(async () => true),
    startRoot: vi.fn(async (next: RootRecord) => {
      await registry.putRoot(next);
    }),
    updateRootFromAccount: vi.fn(async () => undefined),
    rootInfoApplied: vi.fn(async () => false),
    mountRoot: vi.fn(async () => undefined),
    stopRoot: vi.fn(async () => undefined),
    pendingPlacements: () => new Set(records.filter((r) => r.pendingPlacement).map((r) => r.rootId)),
    deferPlacement: vi.fn(async () => true),
    moveRootLocally: vi.fn(async () => true),
    setAccountSyncError: vi.fn((error: string | null) => { accountError = error; }),
  };
  const api = {
    getAccountFeed: vi.fn(async (after: number): Promise<AccountFeedPage> => ({
      events: events.filter((event) => event.seq > after),
      cursor: events.at(-1)?.seq ?? after,
      reset: false,
    })),
    listRoots: vi.fn(async () => events.flatMap((event) => event.root === null ? [] : [event.root])),
    listPlacements: vi.fn(async (): Promise<Placement[]> => []),
  };
  const hub = {
    onAccount: vi.fn((listener: (seq: number) => void) => {
      accountListener = listener;
      return () => { accountListener = null; };
    }),
  } as unknown as FeedHub;
  const sync = new AccountSync(engine, registry, api, hub, coordinator, clock, onRootEvent);
  return { sync, registry, records, engine, api,
    accountListener: () => accountListener, accountError: () => accountError };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function root(name: string, id: string, role: RootInfo['role'] = 'owner'): RootInfo {
  return {
    id,
    name,
    kind: 'folder',
    role,
    ownerName: role === 'owner' ? 'Me' : 'Alex',
    parent: null,
    leadRootId: null,
  };
}

function record(info: RootInfo, path: string, state: RootRecord['state'] = 'active'): RootRecord {
  return {
    rootId: info.id,
    name: info.name,
    kind: info.kind,
    role: info.role,
    ownerName: info.ownerName,
    leadRootId: info.leadRootId,
    storeName: `akashic-records-sync:test:${info.id}`,
    path,
    state,
  };
}
