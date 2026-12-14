import { containsPath } from './accessCleanup';
import type { LocalChange, RawVaultAdapter } from './adapter';
import type { Registry, RootRecord, VaultPlacements } from './registry';

/** One engine lifetime. A fresh engine binds from disk before recovering
 * cleanups. During this lifetime even a dead handle takes precedence over
 * a new object that happens to occupy the same path. */
export class LivePlacements {
  private snapshot: VaultPlacements = { bindings: new Map(), foreignReservations: [] };
  private revision = -1;
  private saving?: Promise<void>;
  private unregister?: () => void;

  constructor(private readonly registry: Registry, private readonly adapter: RawVaultAdapter, private readonly signal: AbortSignal) {}

  private listen(): void {
    if (this.unregister || this.signal.aborted) return;
    this.unregister = this.registry.onRegistration((key, root, own) => {
      // A reinstallation may reuse both the root ID and its local store name.
      const identity = this.adapter.placementIdentity(root.path, root.kind);
      this.snapshot.bindings.set(key, { root, own, identity, awaitingCreation: !identity });
    });
    this.signal.addEventListener('abort', this.unregister, { once: true });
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
      if (binding.awaitingCreation && !binding.identity && root.physicalPath !== null &&
        root.kind === change.kind && (root.physicalPath ?? root.path) === change.path) {
        binding.identity = this.adapter.placementIdentity(change.path, change.kind);
      }
    }
  }

  private changed(): boolean {
    if (this.revision !== this.registry.placementRevision) return true;
    for (const { root, identity } of this.snapshot.bindings.values()) {
      if (root.physicalPath === null) continue;
      const path = root.physicalPath ?? root.path;
      if (!identity && this.adapter.placementIdentity(path, root.kind)) return true;
      if (identity && identity.currentPath() !== path) return true;
    }
    return false;
  }

  /** Coalesce synchronous descendant echoes. Re-sample after the commit in
   * case another physical move or registration happened during the write. */
  async refresh(): Promise<VaultPlacements> {
    this.listen();
    while (this.saving || this.changed()) {
      if (!this.saving) {
        const revision = this.registry.placementRevision;
        this.saving = this.registry.vaultPlacements(this.adapter, this.snapshot).then((snapshot) => {
          if (revision !== this.registry.placementRevision) return;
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
        // No live change can be admitted with an unknown foreign location.
        // Keep existing tracked files visible to their runtime, or an
        // unrelated missing folder would simulate a vault-wide deletion.
        if (current == null && !candidate || containsPath(current ?? root.physicalPath ?? root.path, path)) return true;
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
