import { describe, expect, it, vi } from 'vitest';

import { AccessMonitor } from '../src/sync/access';
import { SyncApiError } from '../src/sync/api';
import type { RootInfo } from '../src/sync/rootsContract';
import type { Binding } from '../src/sync/store';
import { deferred } from './helpers';

function fixture(role: Binding['role'] = 'editor') {
  let active = true;
  let roleChangeActive = false;
  const binding: Binding = { serviceUrl: 'https://sync.test', vaultId: 'a'.repeat(32),
    userId: 'b'.repeat(32), vaultName: 'Shared notes', ownerName: 'Alex', boundAt: 0, role };
  const listRoots = vi.fn(async (): Promise<RootInfo[]> => [{
    id: binding.vaultId, name: binding.vaultName, kind: 'folder', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
  }]);
  const setRole = vi.fn((next) => { binding.role = next; });
  const changed = vi.fn();
  const lost = vi.fn();
  const persist = vi.fn(async () => undefined);
  const monitor = new AccessMonitor({ binding, api: { listRoots }, roleGate: { setRole },
    persist, changed, lost, active: () => active, roleChangeActive: () => roleChangeActive });
  return { binding, listRoots, setRole, changed, lost, persist, monitor,
    setActive: (next: boolean) => { active = next; },
    setRoleChangeActive: (next: boolean) => { roleChangeActive = next; } };
}

describe('AccessMonitor', () => {
  it('role re-read on every feed reconnect', async () => {
    const f = fixture();
    await expect(f.monitor.check('feed')).resolves.toBe('unchanged');
    await expect(f.monitor.check('feed')).resolves.toBe('unchanged');
    expect(f.listRoots).toHaveBeenCalledTimes(2);
    expect(f.listRoots).toHaveBeenLastCalledWith();
  });

  it('single-flights feed and refusal checks and persists the new role', async () => {
    const f = fixture();
    const listing = deferred<RootInfo[]>();
    f.listRoots.mockReturnValue(listing.promise);
    const first = f.monitor.check('feed');
    expect(f.monitor.check('refusal')).toBe(first);
    listing.resolve([{
      id: f.binding.vaultId, name: 'Shared notes', kind: 'folder', role: 'viewer', ownerName: 'Alex',
      parent: null, leadRootId: null,
    }]);
    await expect(first).resolves.toBe('changed');
    expect(f.setRole).toHaveBeenCalledWith('viewer');
    expect(f.persist).toHaveBeenCalledOnce();
    expect(f.changed).toHaveBeenCalledOnce();
  });

  it('a kick queued behind an older feed check performs a fresh listing', async () => {
    const f = fixture();
    const beforeKick = deferred<RootInfo[]>();
    const afterKick = deferred<RootInfo[]>();
    f.listRoots.mockReturnValueOnce(beforeKick.promise).mockReturnValueOnce(afterKick.promise);
    const checking = f.monitor.check('feed');
    const kicked = f.monitor.check('kick');
    expect(kicked).not.toBe(checking);
    expect(f.monitor.check('kick')).toBe(kicked);
    await Promise.resolve();
    expect(f.listRoots).toHaveBeenCalledOnce();

    beforeKick.resolve([{
      id: f.binding.vaultId, name: 'Shared notes', kind: 'folder', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await expect(checking).resolves.toBe('unchanged');
    await Promise.resolve();
    expect(f.listRoots).toHaveBeenCalledTimes(2);

    afterKick.resolve([{
      id: f.binding.vaultId, name: 'Shared notes', kind: 'folder', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await expect(kicked).resolves.toBe('changed');
    expect(f.setRole).toHaveBeenCalledWith('viewer');
  });

  it.each(['kick', 'left'] as const)('loss is handled once per binding after %s', async (reason) => {
    const f = fixture();
    f.listRoots.mockResolvedValue([]);
    await expect(f.monitor.check(reason)).resolves.toBe('lost');
    await expect(f.monitor.check('refusal')).resolves.toBe('lost');
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(reason === 'left'
      ? 'You left Shared notes' : 'Alex stopped sharing Shared notes with you');
    expect(f.listRoots).toHaveBeenCalledOnce();
  });

  it('a Leave joining a feed check runs a fresh listing and uses the left wording', async () => {
    const f = fixture();
    const beforeLeave = deferred<RootInfo[]>();
    const afterLeave = deferred<RootInfo[]>();
    f.listRoots.mockReturnValueOnce(beforeLeave.promise).mockReturnValueOnce(afterLeave.promise);
    const checking = f.monitor.check('feed');
    const leaving = f.monitor.check('left');
    expect(leaving).not.toBe(checking);
    await Promise.resolve();
    expect(f.listRoots).toHaveBeenCalledOnce();

    beforeLeave.resolve([{
      id: f.binding.vaultId, name: 'Shared notes', kind: 'folder', role: 'editor', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await expect(checking).resolves.toBe('unchanged');
    await Promise.resolve();
    expect(f.listRoots).toHaveBeenCalledTimes(2);

    afterLeave.resolve([]);
    await expect(leaving).resolves.toBe('lost');
    expect(f.lost).toHaveBeenCalledExactlyOnceWith('You left Shared notes');
  });

  it('a role change cannot retire a queued Leave before its access-loss path runs', async () => {
    const f = fixture();
    const beforeLeave = deferred<RootInfo[]>();
    const afterLeave = deferred<RootInfo[]>();
    f.listRoots.mockReturnValueOnce(beforeLeave.promise).mockReturnValueOnce(afterLeave.promise);
    f.changed.mockImplementation(() => {
      f.setActive(false);
      f.setRoleChangeActive(true);
    });
    const checking = f.monitor.check('feed');
    const leaving = f.monitor.check('left');
    await Promise.resolve();

    beforeLeave.resolve([{
      id: f.binding.vaultId, name: 'Shared notes', kind: 'folder', role: 'viewer', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await expect(checking).resolves.toBe('changed');
    expect(f.changed).toHaveBeenCalledOnce();
    expect(f.listRoots).toHaveBeenCalledTimes(2);

    afterLeave.resolve([]);
    await expect(leaving).resolves.toBe('lost');
    expect(f.listRoots).toHaveBeenCalledTimes(2);
    expect(f.lost).toHaveBeenCalledExactlyOnceWith('You left Shared notes');
    expect(f.binding.accessLost).toBe('left');
  });

  it.each(['removed', 'left'] as const)('persisted %s loss resumes cleanup without another listing', async (reason) => {
    const f = fixture();
    f.binding.accessLost = reason;
    f.listRoots.mockRejectedValue(new SyncApiError('network', 'offline'));
    await expect(f.monitor.check('feed')).resolves.toBe('lost');
    await expect(f.monitor.check('refusal')).resolves.toBe('lost');
    expect(f.lost).toHaveBeenCalledExactlyOnceWith(reason === 'left'
      ? 'You left Shared notes' : 'Alex stopped sharing Shared notes with you');
    expect(f.listRoots).not.toHaveBeenCalled();
    expect(f.persist).toHaveBeenCalledOnce();
  });

  it.each(['auth', 'network'] as const)('%s failure is not access loss', async (kind) => {
    const f = fixture();
    f.listRoots.mockRejectedValue(new SyncApiError(kind, kind));
    await expect(f.monitor.check('kick')).rejects.toThrow();
    expect(f.lost).not.toHaveBeenCalled();
  });

  it('kick on an owned binding keeps today\'s behaviour', async () => {
    const f = fixture('owner');
    await expect(f.monitor.check('kick')).resolves.toBe('unchanged');
    expect(f.listRoots).not.toHaveBeenCalled();
  });
});
