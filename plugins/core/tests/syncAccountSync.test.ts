import { describe, expect, it, vi } from 'vitest';

import { AccountSync, type AccountSyncEngine } from '../src/sync/accountSync';
import type { FeedHub } from '../src/sync/feedHub';
import type { Registry, RootRecord } from '../src/sync/registry';
import type { AccountFeedPage, RootInfo } from '../src/sync/rootsContract';

const FIRST = '11111111111111111111111111111111';
const SECOND = '22222222222222222222222222222222';

describe('AccountSync', () => {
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

  it('root removed with unsynced edits rescues first', async () => {
    const order: string[] = [];
    const fixture = setup([record(root('Shared', FIRST, 'editor'), 'Shared')], [{
      seq: 1,
      kind: 'root.removed',
      rootId: FIRST,
      root: null,
      placement: null,
    }], order);
    fixture.engine.stopRoot.mockImplementation(async (rootId, mode) => {
      expect(rootId).toBe(FIRST);
      expect(mode).toBe('removed');
      order.push('rescue');
      await fixture.registry.deleteRoot(rootId);
    });

    await fixture.sync.catchUp();

    expect(order).toEqual(['rescue', 'cursor']);
    expect(await fixture.registry.roots()).toEqual([]);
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
});

function setup(initial: RootRecord[], events: AccountFeedPage['events'], order: string[] = []) {
  const records = [...initial];
  let cursor = 0;
  let accountListener: ((seq: number) => void) | null = null;
  const registry: Registry = {
    close: vi.fn(),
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
    downloadMode: vi.fn(async () => null),
    setDownloadMode: vi.fn(async () => undefined),
    accountCursor: vi.fn(async () => cursor),
    setAccountCursor: vi.fn(async (next) => { cursor = next; order.push('cursor'); }),
    autoAdd: vi.fn(async () => true),
    setAutoAdd: vi.fn(async () => undefined),
  };
  const engine: AccountSyncEngine & {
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
    stopRoot: vi.fn(async () => undefined),
    moveRootLocally: vi.fn(async () => true),
  };
  const api = {
    getAccountFeed: vi.fn(async (after: number): Promise<AccountFeedPage> => ({
      events: events.filter((event) => event.seq > after),
      cursor: events.at(-1)?.seq ?? after,
      reset: false,
    })),
    listRoots: vi.fn(async () => events.flatMap((event) => event.root === null ? [] : [event.root])),
    listPlacements: vi.fn(async () => []),
  };
  const hub = {
    onAccount: vi.fn((listener: (seq: number) => void) => {
      accountListener = listener;
      return () => { accountListener = null; };
    }),
  } as unknown as FeedHub;
  const sync = new AccountSync(engine, registry, api, hub);
  return { sync, registry, records, engine, api, accountListener: () => accountListener };
}

function root(name: string, id: string, role: RootInfo['role'] = 'owner'): RootInfo {
  return { id, name, kind: 'folder', role, ownerName: role === 'owner' ? 'Me' : 'Alex' };
}

function record(info: RootInfo, path: string, state: RootRecord['state'] = 'active'): RootRecord {
  return {
    rootId: info.id,
    name: info.name,
    kind: info.kind,
    role: info.role,
    ownerName: info.ownerName,
    storeName: `akashic-records-sync:test:${info.id}`,
    path,
    state,
  };
}
