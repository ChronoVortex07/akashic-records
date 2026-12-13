import type { ShareGuard, SyncApi } from './api';
import type { RoleGate } from './roleGate';
import { isSharedBinding, type Binding } from './store';

export type AccessReason = 'feed' | 'refusal' | 'kick' | 'left' | 'reconnect';
export type AccessResult = 'unchanged' | 'changed' | 'lost';
export type CheckAccess = (reason: AccessReason) => Promise<AccessResult>;

// Use the same authenticated inventory for monitor decisions and every host recheck.
export async function listAccessRoots(api: Partial<Pick<SyncApi, 'listRoots' | 'listVaults'>>) {
  if (api.listRoots) return api.listRoots();
  if (!api.listVaults) throw new Error('Root listing is unavailable');
  const listing = await api.listVaults({ includeShared: true });
  return listing.vaults.map((vault) => ({ ...vault, kind: 'folder' as const, parent: null, leadRootId: null }));
}

export function accessLossMessage(reason: 'removed' | 'left', item: string, owner?: string): string {
  return reason === 'left' ? `You left ${item}` : `${owner || 'The owner'} stopped sharing ${item} with you`;
}

interface AccessMonitorDeps {
  binding: Binding;
  api: Pick<SyncApi, 'listRoots'>;
  roleGate: Pick<RoleGate, 'setRole'>;
  active(): boolean;
  /** This monitor's generation was retired only by a role change for its still-live binding. */
  roleChangeActive(): boolean;
  persist(): Promise<void>;
  /** Stop producers synchronously; drain them outside the caller's work queue. */
  changed(): void;
  invalidated?(): void;
  admitted?(): void;
  failed?(error: unknown): void;
  /** Stop producers and resume loss cleanup, including when accessLost was persisted. */
  lost(message: string): void;
}

/** An authenticated root listing distinguishes root access from session authentication. */
export class AccessMonitor {
  private flight?: { epoch: number; reason: AccessReason; started: boolean; result: Promise<AccessResult> };
  private epoch = 0;
  private confirmed = false;
  private lost = false;
  private left = false;

  constructor(private readonly deps: AccessMonitorDeps) {}

  invalidate(): void {
    this.epoch++;
    this.confirmed = false;
    this.deps.invalidated?.();
  }

  get ready(): boolean {
    return this.deps.active() && !this.lost && (this.confirmed || !isSharedBinding(this.deps.binding));
  }

  async confirmWrites(): Promise<void> {
    const guard = this.writeGuard();
    if (!this.ready) await this.check('reconnect');
    guard.check();
  }

  /** Captured before requesting credentials. A later admission cannot revive this request. */
  writeGuard(): ShareGuard {
    const epoch = this.epoch;
    const check = () => {
      if (epoch !== this.epoch || !this.ready) throw new Error('Shared access must be confirmed');
    };
    return { verify: async () => check(), check };
  }

  check(reason: AccessReason): Promise<AccessResult> {
    if (this.lost) return Promise.resolve('lost');
    // settleAccess joins the decision that retired it to observe persistence failures.
    if (reason === 'feed' && this.flight && !this.deps.active()) return this.flight.result;
    const leaving = reason === 'left';
    if (!isSharedBinding(this.deps.binding) || !this.active(leaving)) return Promise.resolve('unchanged');
    const previous = this.flight;
    if (previous?.epoch === this.epoch) {
      if (reason === 'feed' || reason === 'reconnect' ||
        previous.reason === reason && (!previous.started || leaving)) return previous.result;
      // A refusal can share a read which has not yet gone on the wire.
      if (reason === 'refusal' && !previous.started) {
        this.invalidate();
        previous.epoch = this.epoch;
        return previous.result;
      }
    }
    if (leaving) this.left = true;
    const urgent = reason === 'kick' || leaving || reason === 'refusal';
    if (urgent) this.invalidate();
    const run = async (): Promise<AccessResult> => {
      // A queued Leave starts after role-change retirement has closed the
      // previous generation. Its listing still belongs to the same binding.
      if (leaving && this.deps.roleChangeActive()) flight.epoch = this.epoch;
      flight.started = true;
      try {
        return await this.read(leaving, flight.epoch);
      } catch (error) {
        if (flight.epoch === this.epoch && this.deps.active() && !this.lost) {
          this.invalidate();
          this.deps.failed?.(error);
        }
        throw error;
      } finally {
        if (this.flight === flight) this.flight = undefined;
      }
    };
    // Kick and Leave each need their own read after the preceding decision (even on failure).
    const flight = {
      epoch: this.epoch, reason, started: false,
      result: urgent && previous ? previous.result.then(run, run) : Promise.resolve().then(run),
    };
    this.flight = flight;
    return flight.result;
  }

  private async read(honourLeft: boolean, epoch: number): Promise<AccessResult> {
    // SyncApi refreshes a rejected session once. Only a successful response proves loss.
    const binding = this.deps.binding;
    if (this.lost) return 'lost';
    if (!this.active(honourLeft)) return 'unchanged';
    if (binding.accessLost !== undefined) {
      this.left ||= binding.accessLost === 'left';
      return this.lose();
    }
    const roots = await this.deps.api.listRoots();
    // A successful server Leave belongs to this binding even if an earlier role
    // change retired its engine generation while the Leave check was queued.
    if (!this.active(honourLeft)) return 'unchanged';
    const root = roots.find((entry) => entry.id === binding.vaultId);
    // Preserve a role transition preceding Leave. Only Leave's own read may
    // establish loss, and no superseded response can reopen the write gate.
    if (epoch !== this.epoch && !(this.left && root && root.role !== binding.role)) return 'unchanged';
    if (root === undefined) return this.lose();
    // A retained grant ends this Leave decision. A later removal is independent.
    if (epoch === this.epoch) this.left = false;
    if (root.role === binding.role) {
      this.admit(epoch);
      return 'unchanged';
    }
    if (this.confirmed) this.invalidate();
    binding.roleEpoch = (binding.roleEpoch ?? 0) + 1;
    if (root.role === 'viewer') {
      // This is a new downgrade, even if the preceding upgrade was interrupted.
      delete binding.accessNoticeClaimed;
      delete binding.accessDiscardCount;
      binding.accessReset = true;
      delete binding.upgradeEpoch;
    } else if (binding.role === 'viewer') {
      // An unfinished downgrade still owns its discard count and notice claim.
      if (!binding.accessReset) binding.accessNoticeClaimed = true;
      binding.accessReset = true;
      binding.upgradeEpoch = binding.roleEpoch;
    }
    this.deps.roleGate.setRole(root.role);
    // Block old producers before persistence yields, including work on other nodes.
    this.deps.changed();
    await this.deps.persist();
    // At startup no producers exist yet. Live role changes retire the generation instead.
    this.admit(epoch);
    return 'changed';
  }

  private admit(epoch: number): void {
    if (epoch !== this.epoch || this.confirmed || !this.deps.active() || this.lost) return;
    this.confirmed = true;
    this.deps.admitted?.();
  }

  private active(honourLeft: boolean): boolean {
    return this.deps.active() || honourLeft && this.deps.roleChangeActive();
  }

  private async lose(): Promise<AccessResult> {
    this.lost = true;
    const binding = this.deps.binding;
    binding.accessLost = this.left ? 'left' : 'removed';
    // This is only a hand-off. The host rechecks even persisted losses before cleanup.
    // Close producer admission before the first storage wait.
    this.deps.lost(accessLossMessage(binding.accessLost, binding.vaultName, binding.ownerName));
    await this.deps.persist();
    return 'lost';
  }
}
