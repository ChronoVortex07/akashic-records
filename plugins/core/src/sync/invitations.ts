import { defaultClock, type Clock } from '../client/connection';
import type { SyncApi } from './api';
import type { Invitation } from './contract';

export const INVITATION_POLL_MS = 900_000;
const VISIBLE_POLL_MS = 60_000;

type InvitationApi = Pick<SyncApi, 'myInvitations'>;
type InvitationNotice = (message: string) => void;

/** Polls account invitations without allowing interval and foreground checks to overlap. */
export class InvitationPoller {
  private active = false;
  private visible = false;
  private generation = 0;
  private timer: unknown = null;
  private flight: { generation: number; promise: Promise<Invitation[]> } | null = null;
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
    this.clearTimer();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.clearTimer();
    this.schedule();
  }

  private clearTimer(): void {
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

  checkNow(afterAnswer = false): Promise<Invitation[]> {
    const generation = this.generation;
    const current = this.flight;
    if (current !== null) {
      if (!afterAnswer && current.generation === generation) return current.promise;
      // A pre-answer or previous account read cannot satisfy this request.
      return current.promise.catch(() => undefined).then(() =>
        generation === this.generation ? this.checkNow() : this.invitations);
    }
    const promise = this.read(generation).finally(() => {
      this.flight = null;
    });
    this.flight = { generation, promise };
    return promise;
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
    }, this.visible ? VISIBLE_POLL_MS : INVITATION_POLL_MS);
  }
}
