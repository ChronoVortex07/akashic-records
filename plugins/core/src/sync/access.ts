import type { SyncApi } from './api';
import type { RoleGate } from './roleGate';
import { isSharedBinding, type Binding } from './store';

export type AccessReason = 'feed' | 'refusal' | 'kick' | 'left';
export type AccessResult = 'unchanged' | 'changed' | 'lost';
export type CheckAccess = (reason: AccessReason) => Promise<AccessResult>;

interface AccessMonitorDeps {
  binding: Binding;
  api: Pick<SyncApi, 'listVaults'>;
  roleGate: Pick<RoleGate, 'setRole'>;
  active(): boolean;
  /** This monitor's generation was retired only by a role change for its still-live binding. */
  roleChangeActive(): boolean;
  persist(): Promise<void>;
  /** Stop producers synchronously; drain them outside the caller's work queue. */
  changed(): void;
  /** Stop producers and resume loss cleanup, including when accessLost was persisted. */
  lost(message: string): void;
}

/** An authenticated listing distinguishes vault access from session authentication. */
export class AccessMonitor {
  private flight: Promise<AccessResult> | null = null;
  private leftFlight: Promise<AccessResult> | null = null;
  private lost = false;
  private left = false;

  constructor(private readonly deps: AccessMonitorDeps) {}

  check(reason: AccessReason): Promise<AccessResult> {
    if (reason === 'left') {
      this.left = true;
      if (this.leftFlight !== null) return this.leftFlight;
      const preceding = this.flight;
      const run = preceding === null
        ? this.startCheck(true)
        : preceding.then(
          () => this.startCheck(true),
          () => this.startCheck(true),
        );
      const leftFlight = run.finally(() => {
        if (this.leftFlight === leftFlight) this.leftFlight = null;
      });
      this.leftFlight = leftFlight;
      return leftFlight;
    }
    return this.startCheck();
  }

  private startCheck(honourLeft = false): Promise<AccessResult> {
    if (this.flight !== null) return this.flight;
    if (this.lost) return Promise.resolve('lost');
    if (!isSharedBinding(this.deps.binding) || !this.active(honourLeft)) {
      return Promise.resolve('unchanged');
    }
    this.flight = Promise.resolve().then(() => this.read(honourLeft)).finally(() => { this.flight = null; });
    return this.flight;
  }

  private async read(honourLeft: boolean): Promise<AccessResult> {
    // SyncApi refreshes a rejected session once. Only a successful response proves loss.
    const binding = this.deps.binding;
    if (!this.active(honourLeft)) return 'unchanged';
    if (binding.accessLost !== undefined) {
      this.left ||= binding.accessLost === 'left';
      return this.lose();
    }
    const listing = await this.deps.api.listVaults({ includeShared: true });
    // A successful server Leave belongs to this binding even if an earlier role
    // change retired its engine generation while the Leave check was queued.
    if (!this.active(honourLeft)) return 'unchanged';
    const vault = listing.vaults.find((entry) => entry.id === binding.vaultId);
    if (vault === undefined) return this.lose();
    if (vault.role === binding.role) return 'unchanged';
    // A notice claim belongs only to the transition that created it. Persisting a later
    // transition must leave that transition free to announce after recovery or restart.
    delete binding.accessNoticeClaimed;
    if (vault.role === 'viewer') binding.accessReset = true;
    // Disk changes from the viewer era were never admitted (including events the role change
    // interrupts): they are preserved before the writable role reconciles anything.
    else if (binding.role === 'viewer') binding.upgradeReset = true;
    this.deps.roleGate.setRole(vault.role);
    // Block old producers before persistence yields, including work on other nodes.
    this.deps.changed();
    await this.deps.persist();
    return 'changed';
  }

  private active(honourLeft: boolean): boolean {
    return this.deps.active() || honourLeft && this.deps.roleChangeActive();
  }

  private async lose(): Promise<AccessResult> {
    this.lost = true;
    const binding = this.deps.binding;
    binding.accessLost = this.left ? 'left' : 'removed';
    // Stop producers even if durable storage is temporarily unavailable.
    this.deps.lost(this.left ? `You left ${binding.vaultName}`
      : `${binding.ownerName ?? 'The owner'} stopped sharing ${binding.vaultName} with you`);
    await this.deps.persist();
    return 'lost';
  }
}
