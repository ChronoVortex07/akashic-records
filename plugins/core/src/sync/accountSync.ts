import type { FeedHub } from './feedHub';
import { defaultClock, type Clock } from '../client/connection';
import { groupFolderName, noteBasename } from './companions';
import type { Registry, RootRecord, RootState } from './registry';
import type { RootActionCoordinator } from './rootActionCoordinator';
import type {
  AccountFeedEvent,
  AccountFeedPage,
  Placement,
  RootInfo,
} from './rootsContract';

export interface AccountSyncEngine {
  rootRecord(rootId: string): RootRecord | null;
  createRootRecord(root: RootInfo, path: string, state?: RootState): RootRecord;
  placementAvailable(path: string, rootId?: string): Promise<boolean>;
  startRoot(record: RootRecord): Promise<void>;
  updateRootFromAccount(root: RootInfo): Promise<void>;
  /** True when a held, settled record already matches the account root, so an update would change nothing. */
  rootInfoApplied(root: RootInfo): Promise<boolean>;
  mountRoot(root: RootInfo): Promise<void>;
  stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void>;
  pendingPlacements(): ReadonlySet<string>;
  deferPlacement(rootId: string): Promise<boolean>;
  moveRootLocally(rootId: string, to: string): Promise<boolean>;
  setAccountSyncError(error: string | null): void;
}

export interface AccountSyncApi {
  getAccountFeed(after: number): Promise<AccountFeedPage>;
  listRoots(): Promise<RootInfo[]>;
  listPlacements(): Promise<Placement[]>;
}

/** Applies the account-scoped feed without allowing one root's work to cross another root. */
export class AccountSync {
  private offAccount: (() => void) | null = null;
  private catchUpPromise: Promise<void> | null = null;
  private primePromise: Promise<void> | null = null;
  private target = 0;
  private running = false;
  private generation = 0;
  private feedVersion = 0;
  private failures = 0;
  private retryTimer: unknown = null;

  private static readonly MAX_ATTEMPTS = 3;
  private static readonly INITIAL_RETRY_MS = 1_000;

  constructor(
    private readonly engine: AccountSyncEngine,
    private readonly registry: Registry,
    private readonly api: AccountSyncApi,
    private readonly feedHub: Pick<FeedHub, 'onAccount'>,
    private readonly coordinator: RootActionCoordinator,
    private readonly clock: Clock = defaultClock(),
    /** A root whose people may have changed; null after a full reconcile, when any root's may have. */
    private readonly onRootEvent: (rootId: string | null) => void = () => undefined,
  ) {}

  async start(): Promise<void> {
    if (this.running) return this.catchUp();
    this.running = true;
    this.offAccount = this.feedHub.onAccount((seq) => {
      if (seq > this.target && this.failures >= AccountSync.MAX_ATTEMPTS) this.failures = 0;
      this.target = Math.max(this.target, seq);
      void this.catchUp().catch(() => undefined);
    });
    await this.catchUp();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation++;
    this.offAccount?.();
    this.offAccount = null;
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await Promise.all([
      this.catchUpPromise?.catch(() => undefined),
      this.primePromise?.catch(() => undefined),
    ]);
  }

  catchUp(): Promise<void> {
    if (this.catchUpPromise !== null) return this.catchUpPromise;
    const generation = this.generation;
    this.catchUpPromise = this.runCatchUp(generation).then(async () => {
      if (!this.current(generation)) return;
      this.failures = 0;
      this.engine.setAccountSyncError(null);
      if (!this.running) return;
      const cursor = await this.registry.accountCursor();
      if (!this.current(generation)) return;
      if (cursor < this.target) this.scheduleRetry(generation);
    }, (error: unknown) => {
      if (error instanceof AccountSyncStopped) return;
      if (this.current(generation)) this.recordFailure(error, generation);
      throw error;
    }).finally(() => {
      this.catchUpPromise = null;
    });
    return this.catchUpPromise;
  }

  /** Establishes a first-vault baseline before AddRootsModal chooses existing roots. */
  prime(): Promise<void> {
    if (this.primePromise !== null) return this.primePromise;
    const generation = this.generation;
    const tracked = this.runPrime(generation).finally(() => {
      if (this.primePromise === tracked) this.primePromise = null;
    });
    this.primePromise = tracked;
    return tracked;
  }

  private async runPrime(generation: number): Promise<void> {
    let cursor = await this.registry.accountCursor();
    this.checkpoint(generation);
    while (true) {
      const page = await this.api.getAccountFeed(cursor);
      this.checkpoint(generation);
      if (page.cursor < cursor) throw new Error('Account feed cursor moved backwards');
      await this.registry.setAccountCursor(page.cursor);
      this.checkpoint(generation);
      if (page.cursor === cursor || page.events.length === 0) return;
      cursor = page.cursor;
    }
  }

  private async runCatchUp(generation: number): Promise<void> {
    const version = this.coordinator.version;
    let cursor = await this.registry.accountCursor();
    this.checkpoint(generation);
    while (true) {
      const publishing = this.engine.pendingPlacements();
      const page = await this.api.getAccountFeed(cursor);
      this.checkpoint(generation);
      if (page.reset) {
        await this.reconcileSnapshot(generation);
        this.checkpoint(generation);
      }
      for (const event of page.events) {
        if (event.seq <= cursor) continue;
        await this.apply(event, generation, publishing.has(event.rootId));
        this.checkpoint(generation);
      }
      if (page.cursor < cursor) throw new Error('Account feed cursor moved backwards');
      if (page.cursor !== cursor) {
        await this.registry.setAccountCursor(page.cursor);
        this.checkpoint(generation);
      }
      const previous = cursor;
      cursor = page.cursor;
      if (cursor === previous) break;
      // The first catch-up has no WebSocket target yet, so an event-bearing page
      // must always be followed until the server returns an empty page.
      if (page.events.length === 0 && cursor >= this.target) break;
    }
    // Failed reads keep the old version so a retried page still reconciles.
    this.feedVersion = version;
  }

  private async apply(event: AccountFeedEvent, generation: number, publishing: boolean): Promise<void> {
    this.checkpoint(generation);
    // Another person's access change names roots whose metadata is unchanged
    // here. Applying it would do nothing, so it never joins a local action.
    if (event.kind === 'root.updated' && event.root !== null && await this.engine.rootInfoApplied(event.root)) {
      this.checkpoint(generation);
      this.onRootEvent(event.rootId);
      return;
    }
    const pending = this.coordinator.wait(event.rootId);
    if (pending) {
      await pending;
      this.checkpoint(generation);
    }
    if (this.coordinator.isDisposed) return;
    const stale = () => this.coordinator.changedSince(event.rootId, this.feedVersion);
    if (!pending && !stale()) await this.applyEvent(event, generation, stale, publishing);
    this.checkpoint(generation);
    if (pending || stale()) await this.reconcileSnapshot(generation, event.rootId);
    this.onRootEvent(event.rootId);
  }

  private async applyEvent(event: AccountFeedEvent, generation: number, stale: () => boolean, publishing: boolean): Promise<void> {
    if (event.kind === 'root.added') {
      if (event.root === null) return;
      if (event.root.parent !== null && this.engine.rootRecord(event.root.parent.rootId) !== null) {
        await this.engine.mountRoot(event.root);
        return;
      }
      const held = this.engine.rootRecord(event.rootId);
      if (held !== null) {
        await this.engine.updateRootFromAccount(event.root);
        this.checkpoint(generation);
        return;
      }
      if (event.root.parent !== null || !await this.registry.autoAdd() || await this.registry.stopped(event.rootId)) return;
      this.checkpoint(generation);
      await this.add(event.root, event.placement, generation, stale);
      this.checkpoint(generation);
      return;
    }
    if (event.kind === 'root.updated') {
      if (event.root !== null && this.engine.rootRecord(event.rootId) !== null) {
        await this.engine.updateRootFromAccount(event.root);
        this.checkpoint(generation);
      }
      return;
    }
    if (event.kind === 'root.removed') {
      // The host authenticates loss, including for cold registry entries.
      await this.engine.stopRoot(event.rootId, 'removed');
      return;
    }
    if (event.placement !== null) await this.applyPlacement(event.rootId, event.placement, generation, publishing);
  }

  private async applyPlacement(rootId: string, path: string | undefined, generation: number, pendingAtRead: boolean): Promise<void> {
    for (;;) {
      // A nested grant can be standalone on a device that lacks its parent.
      const local = this.engine.rootRecord(rootId);
      if (!local || local.mount || this.coordinator.isDisposed) return;
      if (local.pendingPlacement) {
        if (await this.engine.deferPlacement(rootId)) return;
        // Completion won the placement queue. Discard the pre-completion sample.
        this.checkpoint(generation);
      } else if (!pendingAtRead) {
        if (path === undefined || local.path === path) return;
        await this.engine.moveRootLocally(rootId, path);
        this.checkpoint(generation);
        if (!this.engine.rootRecord(rootId)?.pendingPlacement) return;
        continue;
      }
      const version = this.coordinator.version;
      path = (await this.api.listPlacements()).find((row) => row.rootId === rootId)?.path;
      this.checkpoint(generation);
      if (this.coordinator.changedSince(rootId, version)) return;
      pendingAtRead = false;
    }
  }

  /** Both passes must use a listing taken after the last overlapping action.
   * A single feed event only needs reconciliation for its own root. */
  private async reconcileSnapshot(generation: number, only?: string): Promise<void> {
    while (!this.coordinator.isDisposed) {
      const version = this.coordinator.version;
      const stale = () => this.coordinator.isDisposed || this.coordinator.version !== version;
      await this.applySnapshot(generation, stale, only);
      this.checkpoint(generation);
      if (!stale()) break;
    }
    if (only === undefined && !this.coordinator.isDisposed) this.onRootEvent(null);
  }

  private async applySnapshot(generation: number, stale: () => boolean, only?: string): Promise<void> {
    // Sample durable intents before asking the server. The PUT can settle while
    // either listing or the subsequent account metadata update is outstanding.
    const heldRoots = (await this.registry.roots()).filter((root) => only === undefined || root.rootId === only);
    this.checkpoint(generation);
    if (stale()) return;
    for (const held of heldRoots) {
      if (!held.pendingPlacement || held.mount) continue;
      await this.engine.deferPlacement(held.rootId);
      this.checkpoint(generation);
      if (stale()) return;
    }
    // A reset still needs the other roots' paths. A targeted read can wait for settlement.
    const deferListing = only !== undefined && heldRoots[0]?.pendingPlacement !== undefined;
    const [roots, placements] = await Promise.all([
      this.api.listRoots(),
      deferListing ? [] : this.api.listPlacements(),
    ]);
    this.checkpoint(generation);
    if (stale()) return;
    const visible = new Map(roots.map((root) => [root.id, root]));
    const paths = new Map(placements.map(({ rootId, path }) => [rootId, path]));
    for (const held of heldRoots) {
      const pending = this.coordinator.wait(held.rootId);
      if (pending !== null) {
        await pending;
        this.checkpoint(generation);
      }
      if (stale()) return;
      const current = visible.get(held.rootId);
      if (current === undefined) {
        await this.engine.stopRoot(held.rootId, 'removed');
        this.checkpoint(generation);
        continue;
      }
      await this.engine.updateRootFromAccount(current);
      this.checkpoint(generation);
      if (stale()) return;
      const path = paths.get(held.rootId);
      if (held.pendingPlacement && this.engine.rootRecord(held.rootId)?.pendingPlacement) continue;
      if (held.pendingPlacement || path !== held.path) {
        await this.applyPlacement(held.rootId, path, generation, held.pendingPlacement !== undefined);
      }
    }
    const autoAdd = await this.registry.autoAdd();
    this.checkpoint(generation);
    for (const root of roots) {
      if (only !== undefined && root.id !== only) continue;
      const pending = this.coordinator.wait(root.id);
      const cancelled = pending !== null && await pending === 'cancelled';
      this.checkpoint(generation);
      if (stale()) return;
      // A failed provisional owner setup explicitly cancels its auto-add echo.
      if (cancelled && root.role === 'owner' && !this.engine.rootRecord(root.id)) continue;
      if (root.parent !== null) {
        if (this.engine.rootRecord(root.parent.rootId) !== null) await this.engine.mountRoot(root);
        continue;
      }
      if (!autoAdd) continue;
      if (this.engine.rootRecord(root.id) === null && !await this.registry.stopped(root.id)) {
        await this.add(root, paths.get(root.id) ?? null, generation, stale);
        this.checkpoint(generation);
      }
    }
  }

  private async add(root: RootInfo, accountPath: string | null, generation: number, stale: () => boolean): Promise<void> {
    if (stale()) return;
    const path = await selectPlacement(
      this.engine,
      accountPath ?? this.groupPath(root) ?? standalonePath(root),
      standalonePath(root),
      root.id,
    );
    this.checkpoint(generation);
    if (stale()) return;
    const record = this.engine.createRootRecord(root, path);
    await this.engine.startRoot(record);
    this.checkpoint(generation);
  }

  /** A shared file whose note is already held lands beside it, in the note's group folder. */
  private groupPath(root: RootInfo): string | null {
    if (root.leadRootId === null) return null;
    const lead = this.engine.rootRecord(root.leadRootId);
    if (lead === null) return null;
    const slash = lead.path.lastIndexOf('/');
    const folder = slash < 0 ? '' : lead.path.slice(0, slash);
    // A mount's containing folder is itself synced. Put the independent file in
    // the note's group instead, keeping its basename available to wiki embeds.
    if (lead.mount !== undefined || !folder.startsWith(`${SHARED_WITH_ME}/`)) {
      return lead.role === 'owner' || lead.ownerName !== root.ownerName ? null
        : `${SHARED_WITH_ME}/${groupFolderName(root.ownerName, noteBasename(lead.name))}/${root.name}`;
    }
    return `${folder}/${root.name}`;
  }

  private current(generation: number): boolean {
    return generation === this.generation;
  }

  private checkpoint(generation: number): void {
    if (!this.current(generation)) throw new AccountSyncStopped();
  }

  private recordFailure(error: unknown, generation: number): void {
    this.failures++;
    if (this.failures >= AccountSync.MAX_ATTEMPTS) {
      this.engine.setAccountSyncError(error instanceof Error ? error.message : String(error));
      return;
    }
    this.scheduleRetry(generation);
  }

  private scheduleRetry(generation: number): void {
    if (!this.running || !this.current(generation) || this.retryTimer !== null ||
      this.failures >= AccountSync.MAX_ATTEMPTS) return;
    const delay = AccountSync.INITIAL_RETRY_MS * 2 ** Math.max(0, this.failures - 1);
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      if (this.running && this.current(generation)) void this.catchUp().catch(() => undefined);
    }, delay);
  }
}

const SHARED_WITH_ME = 'Shared with me';

function standalonePath(root: RootInfo): string {
  return root.role === 'owner' ? root.name : `Shared with me/${root.ownerName} · ${root.name}`;
}

class AccountSyncStopped extends Error {}

/** Uses an account path when possible, then a deterministic keep-both local path. */
export async function selectPlacement(
  engine: Pick<AccountSyncEngine, 'placementAvailable'>,
  preferred: string,
  fallback: string,
  rootId?: string,
  check: () => void = () => undefined,
): Promise<string> {
  check();
  const available = await engine.placementAvailable(preferred, rootId);
  check();
  if (available) return preferred;
  for (let ordinal = 1; ; ordinal++) {
    const candidate = ordinal === 1 ? fallback : keepBothPath(fallback, ordinal);
    const available = await engine.placementAvailable(candidate, rootId);
    check();
    if (available) return candidate;
  }
}

function keepBothPath(path: string, ordinal: number): string {
  const slash = path.lastIndexOf('/');
  const parent = slash < 0 ? '' : path.slice(0, slash + 1);
  const name = slash < 0 ? path : path.slice(slash + 1);
  return `${parent}${name} (${ordinal})`;
}
