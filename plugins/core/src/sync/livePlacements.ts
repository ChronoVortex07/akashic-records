import { containsPath, samePlacement } from './accessCleanup';
import type { LocalChange, PlacementIdentity, RawVaultAdapter } from './adapter';
import { replacementAt, type Registry, type RootRecord, type VaultPlacements } from './registry';

/** One engine lifetime. A fresh engine binds from disk before recovering
 * cleanups. During this lifetime even a dead handle takes precedence over
 * a new object that happens to occupy the same path. */
export class LivePlacements {
  private snapshot: VaultPlacements = { bindings: new Map(), foreignReservations: [] };
  private readonly granted = new WeakSet<PlacementIdentity>();
  private revision = -1;
  private generation = 0;
  private saving?: Promise<void>;
  private unregister?: () => void;

  constructor(private readonly registry: Registry, private readonly adapter: RawVaultAdapter, private readonly signal: AbortSignal) {}

  /** Indexing an address at startup is enough for routing, never for deletion.
   * Only a successful access check can admit the live object for this grant. */
  observeGrant(record: RootRecord): void {
    const identity = this.atPlacement(record);
    if (identity) this.granted.add(identity);
  }

  continuous(record: RootRecord): boolean {
    const identity = this.atPlacement(record);
    return !!identity && this.granted.has(identity);
  }

  /** A failed cleanup can leave a frozen placement on disk before its
   * journal exists. No later account event can resume that live grant. */
  interrupt(rootId: string): void {
    for (const { own, root, identity } of this.snapshot.bindings.values()) {
      if (own && root.rootId === rootId && identity) this.granted.delete(identity);
    }
  }

  private atPlacement(record: RootRecord): PlacementIdentity | undefined {
    for (const { own, root, identity } of this.snapshot.bindings.values()) {
      if (own && samePlacement(record, root, record.pendingPlacement?.intentId) &&
        identity?.currentPath() === record.path) return identity;
    }
    return undefined;
  }

  private listen(): void {
    if (this.unregister || this.signal.aborted) return;
    this.unregister = this.registry.onRegistration((key, root, own) => {
      // A reinstallation may reuse both the root ID and its local store name.
      const identity = this.adapter.placementIdentity(root.path, root.kind);
      this.snapshot.bindings.set(key, { root, own, identity, awaitingCreation: !identity });
    });
    const offCreated = this.adapter.onPlacementCreated((path, kind, identity) => this.bind(path, kind, identity));
    this.signal.addEventListener('abort', this.unregister, { once: true });
    this.signal.addEventListener('abort', offCreated, { once: true });
  }

  /** Move back also confirms a folder the user put back before we could create it. */
  restored(record: RootRecord): void {
    if (record.kind !== 'folder') return;
    const identity = this.adapter.placementIdentity(record.path, record.kind);
    if (identity) this.bind(record.path, record.kind, identity, record);
  }

  private bind(path: string, kind: RootRecord['kind'], identity: PlacementIdentity, restored?: RootRecord): void {
    for (const binding of this.snapshot.bindings.values()) {
      const { root } = binding;
      // Never displace a live object that is already somewhere else.
      if (!binding.own || root.kind !== kind || root.path !== path || binding.identity?.currentPath() != null ||
        restored && (root.rootId !== restored.rootId || root.storeName !== restored.storeName)) continue;
      binding.identity = identity;
      delete binding.replacement;
      this.generation++;
      this.revision = -1;
    }
  }

  /** An installation can have committed its row before its first local binding. */
  installing(record: RootRecord): void {
    for (const binding of this.snapshot.bindings.values()) {
      if (binding.own && binding.root.rootId === record.rootId && binding.root.storeName === record.storeName &&
        !binding.identity && binding.root.physicalPath === undefined) binding.awaitingCreation = true;
    }
  }

  /** A new registration can commit before its top is created. Capture the
   * create synchronously, even when the change router is still paused. */
  created(change: LocalChange): void {
    for (const binding of this.snapshot.bindings.values()) {
      const { root } = binding;
      if (binding.awaitingCreation && !binding.identity &&
        root.kind === change.kind && (root.physicalPath ?? root.path) === change.path) {
        binding.identity = this.adapter.placementIdentity(change.path, change.kind);
        this.revision = -1;
        this.generation++;
      }
    }
  }

  private changed(): boolean {
    // Sample every object even when a save is already running. A subsequent
    // delete may leave this callback as the last observation of a move.
    let changed = this.revision !== this.registry.placementRevision;
    for (const binding of this.snapshot.bindings.values()) {
      const { root, identity, awaitingCreation } = binding;
      const path = root.physicalPath ?? root.path;
      if (!identity) {
        if (awaitingCreation && this.adapter.placementIdentity(path, root.kind)) changed = true;
        continue;
      }
      const current = identity.currentPath();
      if (identity.lastPath !== path || (current === null ? replacementAt(binding, this.adapter) : root.rejectedFolderCtime !== undefined)) {
        changed = true;
      }
    }
    return changed;
  }

  /** Coalesce synchronous descendant echoes. Re-sample after the commit in
   * case another physical move or registration happened during the write. */
  async refresh(): Promise<VaultPlacements> {
    this.listen();
    while (this.changed() || this.saving) {
      if (!this.saving) {
        const revision = this.registry.placementRevision;
        const generation = this.generation;
        this.saving = this.registry.vaultPlacements(this.adapter, this.snapshot).then((snapshot) => {
          if (revision !== this.registry.placementRevision || generation !== this.generation) return;
          this.snapshot = snapshot;
          this.revision = revision;
        }).finally(() => { this.saving = undefined; });
      }
      await this.saving;
    }
    return this.snapshot;
  }

  /** Synchronous, including during a quiet window or while saving a move. */
  excludes(path: string, candidate?: RootRecord): boolean {
    for (const { own, identity, root } of this.snapshot.bindings.values()) {
      const current = identity?.currentPath();
      if (!own) {
        if (containsPath(current ?? identity?.lastPath ?? root.physicalPath ?? root.path, path)) return true;
      } else if (candidate && candidate.rootId !== root.rootId && current != null && current !== root.path &&
        !(root.mount?.parentRootId === candidate.rootId && path === current) &&
        containsPath(candidate.path, current) && containsPath(current, path)) {
        // This account's other root has arrived before its placement event.
        // A containing runtime must not read those bytes as its own.
        return true;
      }
    }
    return this.snapshot.foreignReservations.some((top) => containsPath(top, path));
  }
}
