import { describe, expect, it, vi } from 'vitest';
import type { SyncApi } from '../src/sync/api';
import type { Invitation } from '../src/sync/contract';
import {
  INVITATION_POLL_MS,
  InvitationPoller,
} from '../src/sync/invitations';
import { FakeClock, deferred, flush } from './helpers';

const invitation = {
  id: '1'.repeat(32),
  vaultId: '2'.repeat(32),
  vaultName: 'Research',
  fromName: 'Alex',
  role: 'editor' as const,
  createdAt: '2026-12-05T00:00:00Z',
  companions: [],
};

describe('invitation poller', () => {
  it('notifies once per new invitation id at startup and on the 15-minute interval', async () => {
    const clock = new FakeClock();
    const notice = vi.fn();
    let invitations: Invitation[] = [invitation];
    const api = {
      myInvitations: vi.fn(async () => ({ invitations })),
    } as Pick<SyncApi, 'myInvitations'>;
    const poller = new InvitationPoller(api, notice, clock);

    poller.start();
    await flush();
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      'Alex wants to share Research with you as editor',
    );

    clock.advance(INVITATION_POLL_MS);
    await flush();
    expect(notice).toHaveBeenCalledTimes(1);

    invitations = [{ ...invitation, id: '3'.repeat(32), role: 'viewer' }];
    clock.advance(INVITATION_POLL_MS);
    await flush();
    expect(notice).toHaveBeenLastCalledWith(
      'Alex wants to share Research with you as viewer',
    );
    expect(poller.getInvitations()).toEqual(invitations);
    poller.stop();
  });

  it('never runs two checks at once and ignores a stopped check', async () => {
    const answer = deferred<{ invitations: typeof invitation[] }>();
    const api = {
      myInvitations: vi.fn(() => answer.promise),
    } as Pick<SyncApi, 'myInvitations'>;
    const notice = vi.fn();
    const poller = new InvitationPoller(api, notice, new FakeClock());

    const first = poller.checkNow();
    const second = poller.checkNow();
    expect(api.myInvitations).toHaveBeenCalledOnce();
    poller.stop();
    answer.resolve({ invitations: [invitation] });
    await Promise.all([first, second]);
    expect(notice).not.toHaveBeenCalled();
    expect(poller.getInvitations()).toEqual([]);
  });
});
