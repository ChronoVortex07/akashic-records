import type { FeedHub } from './feedHub';
import type { Registry, RootRecord, RootState } from './registry';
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
  stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void>;
  moveRootLocally(rootId: string, to: string): Promise<boolean>;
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
  private target = 0;
  private running = false;

  constructor(
    private readonly engine: AccountSyncEngine,
    private readonly registry: Registry,
    private readonly api: AccountSyncApi,
    private readonly feedHub: Pick<FeedHub, 'onAccount'>,
  ) {}

  async start(): Promise<void> {
    if (this.running) return this.catchUp();
    this.running = true;
    this.offAccount = this.feedHub.onAccount((seq) => {
      this.target = Math.max(this.target, seq);
      void this.catchUp().catch(() => undefined);
    });
    await this.catchUp();
  }

  stop(): void {
    this.running = false;
    this.offAccount?.();
    this.offAccount = null;
  }

  catchUp(): Promise<void> {
    if (this.catchUpPromise !== null) return this.catchUpPromise;
    this.catchUpPromise = this.runCatchUp().finally(() => {
      this.catchUpPromise = null;
      if (this.running) {
        void this.registry.accountCursor().then((cursor) => {
          if (cursor < this.target) void this.catchUp().catch(() => undefined);
        });
      }
    });
    return this.catchUpPromise;
  }

  /** Establishes a first-vault baseline before AddRootsModal chooses existing roots. */
  async prime(): Promise<void> {
    let cursor = await this.registry.accountCursor();
    while (true) {
      const page = await this.api.getAccountFeed(cursor);
      if (page.cursor < cursor) throw new Error('Account feed cursor moved backwards');
      await this.registry.setAccountCursor(page.cursor);
      if (page.cursor === cursor || page.events.length === 0) return;
      cursor = page.cursor;
    }
  }

  private async runCatchUp(): Promise<void> {
    let cursor = await this.registry.accountCursor();
    while (true) {
      const page = await this.api.getAccountFeed(cursor);
      if (page.reset) await this.reconcileSnapshot();
      for (const event of page.events) {
        if (event.seq <= cursor) continue;
        await this.apply(event);
      }
      if (page.cursor < cursor) throw new Error('Account feed cursor moved backwards');
      if (page.cursor !== cursor) await this.registry.setAccountCursor(page.cursor);
      const previous = cursor;
      cursor = page.cursor;
      if (cursor === previous) return;
      // The first catch-up has no WebSocket target yet, so an event-bearing page
      // must always be followed until the server returns an empty page.
      if (page.events.length === 0 && cursor >= this.target) return;
    }
  }

  private async apply(event: AccountFeedEvent): Promise<void> {
    if (event.kind === 'root.added') {
      if (event.root === null) return;
      const held = this.engine.rootRecord(event.rootId);
      if (held !== null) {
        await this.engine.updateRootFromAccount(event.root);
        return;
      }
      if (!await this.registry.autoAdd()) return;
      await this.add(event.root, event.placement);
      return;
    }
    if (event.kind === 'root.updated') {
      if (event.root !== null && this.engine.rootRecord(event.rootId) !== null) {
        await this.engine.updateRootFromAccount(event.root);
      }
      return;
    }
    if (event.kind === 'root.removed') {
      if (this.engine.rootRecord(event.rootId) !== null) {
        await this.engine.stopRoot(event.rootId, 'removed');
      }
      return;
    }
    if (event.placement !== null && this.engine.rootRecord(event.rootId) !== null) {
      await this.engine.moveRootLocally(event.rootId, event.placement);
    }
  }

  private async reconcileSnapshot(): Promise<void> {
    const [roots, placements] = await Promise.all([
      this.api.listRoots(),
      this.api.listPlacements(),
    ]);
    const visible = new Map(roots.map((root) => [root.id, root]));
    const paths = new Map(placements.map(({ rootId, path }) => [rootId, path]));
    for (const held of await this.registry.roots()) {
      const current = visible.get(held.rootId);
      if (current === undefined) {
        await this.engine.stopRoot(held.rootId, 'removed');
        continue;
      }
      await this.engine.updateRootFromAccount(current);
      const path = paths.get(held.rootId);
      if (path !== undefined && path !== held.path) await this.engine.moveRootLocally(held.rootId, path);
    }
    if (!await this.registry.autoAdd()) return;
    for (const root of roots) {
      if (this.engine.rootRecord(root.id) === null) await this.add(root, paths.get(root.id) ?? null);
    }
  }

  private async add(root: RootInfo, accountPath: string | null): Promise<RootRecord> {
    const path = await selectPlacement(
      this.engine,
      accountPath ?? root.name,
      root.name,
      root.id,
    );
    const record = this.engine.createRootRecord(root, path);
    await this.engine.startRoot(record);
    return record;
  }
}

/** Uses an account path when possible, then a deterministic keep-both local path. */
export async function selectPlacement(
  engine: Pick<AccountSyncEngine, 'placementAvailable'>,
  preferred: string,
  fallback: string,
  rootId?: string,
): Promise<string> {
  if (await engine.placementAvailable(preferred, rootId)) return preferred;
  for (let ordinal = 1; ; ordinal++) {
    const candidate = ordinal === 1 ? fallback : keepBothPath(fallback, ordinal);
    if (await engine.placementAvailable(candidate, rootId)) return candidate;
  }
}

function keepBothPath(path: string, ordinal: number): string {
  const slash = path.lastIndexOf('/');
  const parent = slash < 0 ? '' : path.slice(0, slash + 1);
  const name = slash < 0 ? path : path.slice(slash + 1);
  return `${parent}${name} (${ordinal})`;
}
