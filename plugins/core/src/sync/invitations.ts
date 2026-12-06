import { defaultClock, type Clock } from '../client/connection';
import type { SyncApi } from './api';
import type { Invitation } from './contract';

export const INVITATION_POLL_MS = 900_000;

type InvitationApi = Pick<SyncApi, 'myInvitations'>;
type InvitationNotice = (message: string) => void;

/** Polls account invitations without allowing interval and foreground checks to overlap. */
export class InvitationPoller {
  private active = false;
  private generation = 0;
  private timer: unknown = null;
  private flight: Promise<Invitation[]> | null = null;
  private rerun = false;
  private invitations: Invitation[] = [];
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly api: InvitationApi,
    private readonly notice: InvitationNotice,
    private readonly clock: Clock = defaultClock(),
  ) {}

  start(): void {
    if (this.active) return;
    this.active = true;
    this.generation++;
    void this.checkNow().catch(() => undefined);
    this.schedule();
  }

  stop(): void {
    this.active = false;
    this.generation++;
    this.rerun = false;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  reset(): void {
    this.stop();
    const changed = this.invitations.length > 0;
    this.invitations = [];
    this.seen.clear();
    if (changed) {
      for (const listener of this.listeners) listener();
    }
  }

  checkNow(): Promise<Invitation[]> {
    if (this.flight !== null) {
      if (this.active) this.rerun = true;
      return this.flight;
    }
    const generation = this.generation;
    const flight = this.read(generation).finally(() => {
      if (this.flight === flight) this.flight = null;
      if (this.rerun && this.active) {
        this.rerun = false;
        void this.checkNow().catch(() => undefined);
      }
    });
    this.flight = flight;
    return flight;
  }

  getInvitations(): readonly Invitation[] {
    return this.invitations;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async read(generation: number): Promise<Invitation[]> {
    const response = await this.api.myInvitations();
    if (generation !== this.generation) return this.invitations;
    this.invitations = response.invitations;
    for (const invitation of response.invitations) {
      if (this.seen.has(invitation.id)) continue;
      this.seen.add(invitation.id);
      this.notice(
        `${invitation.fromName} wants to share ${invitation.vaultName} with you as ${invitation.role}`,
      );
    }
    for (const listener of this.listeners) listener();
    return this.invitations;
  }

  private schedule(): void {
    if (!this.active || this.timer !== null) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      if (!this.active) return;
      void this.checkNow().catch(() => undefined);
      this.schedule();
    }, INVITATION_POLL_MS);
  }
}
