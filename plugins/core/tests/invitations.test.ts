import { describe, expect, it, vi } from 'vitest';
import type { SyncApi } from '../src/sync/api';
import type { Invitation } from '../src/sync/contract';
import { InvitationActions } from '../src/sync/invitationActions';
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
  it('coalesces simultaneous foreground checks without an extra trailing read or notice', async () => {
    const clock = new FakeClock();
    const pending = deferred<{ invitations: Invitation[] }>();
    const myInvitations = vi.fn(() => pending.promise);
    const notice = vi.fn();
    const poller = new InvitationPoller({ myInvitations }, notice, clock);
    poller.start();
    clock.advance(INVITATION_POLL_MS);
    const requests = [poller.checkNow(), poller.checkNow()];
    expect(myInvitations).toHaveBeenCalledOnce();
    pending.resolve({ invitations: [invitation] });
    await Promise.all(requests);
    expect(myInvitations).toHaveBeenCalledOnce();
    await poller.checkNow();
    expect(notice).toHaveBeenCalledOnce();
    poller.stop();
  });

  it('drops an old account response and gives the new account its own check after reset', async () => {
    const pending = deferred<{ invitations: Invitation[] }>();
    const next = { ...invitation, fromName: 'Bea' };
    const myInvitations = vi.fn<SyncApi['myInvitations']>()
      .mockReturnValueOnce(pending.promise).mockResolvedValue({ invitations: [next] });
    const notice = vi.fn();
    const poller = new InvitationPoller({ myInvitations }, notice, new FakeClock());
    poller.start();
    poller.reset();
    poller.start();
    const current = poller.checkNow();
    expect(myInvitations).toHaveBeenCalledOnce();
    pending.resolve({ invitations: [invitation] });
    expect(await current).toEqual([next]);
    expect(myInvitations).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledExactlyOnceWith('Bea wants to share Research with you as editor');
    poller.stop();
  });

  it('reads again after an answer even when an earlier check is pending', async () => {
    const pending = deferred<{ invitations: Invitation[] }>();
    const myInvitations = vi.fn<SyncApi['myInvitations']>()
      .mockReturnValueOnce(pending.promise).mockResolvedValue({ invitations: [] });
    const poller = new InvitationPoller({ myInvitations }, vi.fn(), new FakeClock());
    poller.start();
    const afterAnswer = poller.checkNow(true);
    expect(myInvitations).toHaveBeenCalledOnce();
    pending.resolve({ invitations: [invitation] });
    expect(await afterAnswer).toEqual([]);
    expect(myInvitations).toHaveBeenCalledTimes(2);
    poller.stop();
  });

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

describe('invitation actions', () => {
  function make(generation = { value: 1 }) {
    const accept = vi.fn(async (_id: string): Promise<unknown> => undefined);
    const decline = vi.fn(async (_id: string): Promise<void> => undefined);
    const refresh = vi.fn(async (): Promise<void> => undefined);
    const notice = vi.fn();
    const actions = new InvitationActions({
      accept, decline, refresh, notice, generation: () => generation.value,
    });
    return { actions, accept, decline, refresh, notice, generation };
  }
  const waiting = (id: string) => ({
    id, vaultId: 'b'.repeat(32), vaultName: 'Biology', fromName: 'Cara', role: 'editor' as const,
    createdAt: '2026-12-08T00:00:00Z', companions: [],
  });

  it('answers one invitation once while it is in flight and hides it afterwards', async () => {
    const { actions, accept, refresh } = make();
    let finish: () => void = () => undefined;
    accept.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const seen = vi.fn();
    actions.subscribe(seen);

    const first = actions.answer('1'.repeat(32), true);
    void actions.answer('1'.repeat(32), true);
    expect(actions.inFlight('1'.repeat(32))).toBe(true);
    finish();
    await first;

    expect(accept).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    expect(actions.inFlight('1'.repeat(32))).toBe(false);
    expect(actions.visible([waiting('1'.repeat(32)), waiting('2'.repeat(32))]).map((i) => i.id))
      .toEqual(['2'.repeat(32)]);
    expect(seen).toHaveBeenCalled();
    // Once the list drops the answered invitation it is forgotten.
    actions.visible([]);
    expect(actions.visible([waiting('1'.repeat(32))])).toHaveLength(1);
  });

  it('a failed answer frees the invitation and tells the person', async () => {
    const { actions, decline, notice } = make();
    decline.mockRejectedValueOnce(new Error('offline'));
    await actions.answer('1'.repeat(32), false);
    expect(actions.inFlight('1'.repeat(32))).toBe(false);
    expect(notice).toHaveBeenCalledExactlyOnceWith('Could not decline the invitation. Try again.');
    expect(actions.visible([waiting('1'.repeat(32))])).toHaveLength(1);
  });

  it('forgets every answer when the account generation changes', async () => {
    const { actions, generation } = make();
    await actions.answer('1'.repeat(32), true);
    generation.value = 2;
    expect(actions.visible([waiting('1'.repeat(32))])).toHaveLength(1);
  });
});
