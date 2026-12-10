import type { Invitation } from './contract';

export interface InvitationActionsHost {
  accept(id: string): Promise<unknown>;
  decline(id: string): Promise<void>;
  /** Re-reads the waiting invitations after one was answered. */
  refresh(): Promise<void>;
  generation(): number;
  notice(message: string): void;
}

/** One in-flight and settled set for every surface that answers invitations (panel and explorer). */
export class InvitationActions {
  private readonly inFlightIds = new Set<string>();
  private readonly settledIds = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private seenGeneration: number;

  constructor(private readonly host: InvitationActionsHost) {
    this.seenGeneration = host.generation();
  }

  inFlight(id: string): boolean {
    this.syncGeneration();
    return this.inFlightIds.has(id);
  }

  /** The invitations still worth showing: answered ones stay hidden until the list drops them. */
  visible(invitations: readonly Invitation[]): Invitation[] {
    this.syncGeneration();
    const ids = new Set(invitations.map(({ id }) => id));
    for (const id of this.settledIds) if (!ids.has(id)) this.settledIds.delete(id);
    return invitations.filter(({ id }) => !this.settledIds.has(id));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async answer(id: string, accept: boolean): Promise<void> {
    this.syncGeneration();
    if (this.inFlightIds.has(id) || this.settledIds.has(id)) return;
    const generation = this.host.generation();
    this.inFlightIds.add(id);
    this.emit();
    try {
      if (accept) await this.host.accept(id);
      else await this.host.decline(id);
    } catch {
      if (!this.current(generation)) return;
      this.inFlightIds.delete(id);
      this.emit();
      this.host.notice(`Could not ${accept ? 'accept' : 'decline'} the invitation. Try again.`);
      return;
    }
    if (!this.current(generation)) return;
    this.inFlightIds.delete(id);
    this.settledIds.add(id);
    this.emit();
    try {
      await this.host.refresh();
    } catch {
      if (this.current(generation)) {
        this.host.notice(
          `The invitation was ${accept ? 'accepted' : 'declined'}, ` +
          'but the invitations list could not be refreshed. Try again.',
        );
      }
    }
  }

  /** Forgets every answer; called when the account changes. */
  reset(): void {
    this.inFlightIds.clear();
    this.settledIds.clear();
    this.seenGeneration = this.host.generation();
    this.emit();
  }

  private current(generation: number): boolean {
    return this.host.generation() === generation;
  }

  private syncGeneration(): void {
    const generation = this.host.generation();
    if (generation === this.seenGeneration) return;
    this.seenGeneration = generation;
    this.inFlightIds.clear();
    this.settledIds.clear();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
