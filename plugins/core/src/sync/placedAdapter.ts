import { validateName } from '@akashic-records/sync-shared';

import { exactKind } from './accessCleanup';
import type {
  LocalChange,
  LocalDirectoryListing,
  LocalEntry,
  RawVaultAdapter,
  RemovalGuard,
  VaultAdapter,
} from './adapter';
import type { PlacementIndex } from './placements';
import type { PluginDeleteReceipts } from './changeRouter';
import { pathKey } from './paths';
import type { RootRecord } from './registry';

/** A root-relative view over the one raw Obsidian vault adapter. */
export class PlacedRootAdapter implements VaultAdapter {
  constructor(
    private readonly adapter: RawVaultAdapter,
    private readonly rootSource: RootRecord | (() => RootRecord),
    private readonly placementsSource: PlacementIndex | (() => PlacementIndex),
    private readonly deleteReceipts?: PluginDeleteReceipts,
    private readonly placementSettled?: () => Promise<void>,
    private readonly placementVersion: () => unknown = () => this.root(),
    private readonly removalProof?: (path: string, emptyPlaceholder: boolean) => Promise<() => boolean>,
  ) {}

  get configDir(): string {
    const root = this.root();
    // Empty means that vault-top local names have no root-relative equivalent.
    return root.kind === 'folder' && root.path === '' ? this.adapter.configDir : '';
  }

  fileRevision(path: string): number | null {
    const vaultPath = this.visibleVaultPath(path);
    return vaultPath === null ? null : this.adapter.fileRevision(vaultPath);
  }

  async list(): Promise<LocalEntry[]> {
    return this.readPlacement(() => this.listNow(), () => true);
  }

  private async listNow(): Promise<LocalEntry[]> {
    const entries = await this.adapter.list();
    return entries.flatMap((entry) => {
      const rel = this.visibleRel(entry.path);
      if (rel === null || (this.root().kind === 'folder' && rel === '')) return [];
      return [{ ...entry, path: rel }];
    }).sort((left, right) => left.path.localeCompare(right.path));
  }

  async pathExists(path: string): Promise<boolean> {
    return this.readPlacement(() => {
      const vaultPath = this.physicalVaultPath(path);
      return vaultPath === null ? Promise.resolve(false) : this.adapter.pathExists(vaultPath);
    }, (exists) => !exists);
  }

  async listPath(path: string): Promise<LocalDirectoryListing> {
    return this.readPlacement(() => this.listPathNow(path), () => true);
  }

  loadedKind(path: string): LocalEntry['kind'] | null {
    const vaultPath = this.visibleVaultPath(path);
    return vaultPath === null ? null : this.adapter.loadedKind(vaultPath);
  }

  exactKind(path: string): Promise<LocalEntry['kind'] | null> {
    return this.readPlacement(() => exactKind(this.adapter, this.requiredVaultPath(path, true)), () => true);
  }

  private async listPathNow(path: string): Promise<LocalDirectoryListing> {
    const root = this.root();
    if (root.kind === 'file') {
      if (path !== '') return { files: [], folders: [] };
      const slash = root.path.lastIndexOf('/');
      const parent = slash < 0 ? '' : root.path.slice(0, slash);
      return this.translatedListing(await this.adapter.listPath(parent), parent);
    }
    const vaultPath = this.physicalVaultPath(path);
    if (vaultPath === null) return { files: [], folders: [] };
    // A new share has a placement before its first download creates that directory.
    // RoleGate lists the root at startup, and some adapters reject a missing directory.
    if (path === '' && vaultPath !== '' && !await this.adapter.pathExists(vaultPath)) {
      return { files: [], folders: [] };
    }
    return this.translatedListing(await this.adapter.listPath(vaultPath), vaultPath);
  }

  readText(path: string): Promise<string> {
    return this.readPlacement(() => this.adapter.readText(this.requiredVaultPath(path)));
  }

  readBinary(path: string): Promise<Uint8Array> {
    return this.readPlacement(() => this.adapter.readBinary(this.requiredVaultPath(path)));
  }

  writeText(path: string, text: string): Promise<void> {
    return this.adapter.writeText(this.requiredVaultPath(path), text);
  }

  writeBinary(path: string, data: Uint8Array): Promise<void> {
    return this.adapter.writeBinary(this.requiredVaultPath(path), data);
  }

  createEmptyFile(path: string): Promise<boolean> {
    return this.adapter.createEmptyFile(this.requiredVaultPath(path));
  }

  createTextFile(path: string, text: string): Promise<boolean> {
    return this.adapter.createTextFile(this.requiredVaultPath(path), text);
  }

  async deleteFile(path: string, guard?: RemovalGuard): Promise<void> {
    const vaultPath = this.requiredVaultPath(path);
    const version = this.placementVersion();
    const revision = this.adapter.fileRevision(vaultPath);
    // Eviction also uses deleteFile for verified downloaded bytes.
    const before = !guard && this.removalProof ? await this.adapter.stat(vaultPath, true) : undefined;
    const current = await this.removalProof?.(vaultPath, before?.size === 0);
    return this.pluginDelete(vaultPath, () => guard || current ? this.adapter.deleteFile(vaultPath, {
      ...guard,
      verify: (stat) => {
        guard?.verify(stat);
        if (revision === null || this.adapter.fileRevision(vaultPath) !== revision ||
          before !== undefined && (!before || stat?.size !== before.size || stat.mtime !== before.mtime) ||
          current?.() === false || this.placementVersion() !== version || this.requiredVaultPath(path) !== vaultPath) {
          throw new Error('Unverified root placement');
        }
      },
    }) : this.adapter.deleteFile(vaultPath));
  }

  canRemoveFolder(path: string): boolean {
    return this.placements().physicalDescendant(this.root().rootId, path, true) !== null;
  }

  async removePermanent(path: string, kind: LocalEntry['kind'], guard?: RemovalGuard): Promise<void> {
    if (!path) throw new Error('Cannot remove the placement folder');
    const version = this.placementVersion();
    const removalPath = () => {
      const root = this.root();
      if (root.kind === 'file') return kind === 'file' ? this.requiredVaultPath(path) : null;
      return this.placements().physicalDescendant(root.rootId, path, true);
    };
    const vaultPath = removalPath();
    if (vaultPath === null) throw new Error('Path is outside this root');
    await this.placementSettled?.();
    const current = await this.removalProof?.(vaultPath, false);
    const verify = () => {
      const root = this.root(), placements = this.placements();
      const indexed = placements.root(root.rootId);
      if (current?.() === false || indexed?.path !== root.path || indexed.kind !== root.kind || version !== this.placementVersion() ||
        removalPath() !== vaultPath) {
        throw new Error('Unverified root placement');
      }
    };
    verify();
    await this.pluginDelete(vaultPath, () => this.adapter.removePermanent(vaultPath, kind, {
      ...guard,
      verify: (stat) => {
        guard?.verify(stat);
        verify();
      },
    }), false);
  }

  processText(path: string, fn: (current: string) => string): Promise<void> {
    return this.adapter.processText(this.requiredVaultPath(path), fn);
  }

  createFolder(path: string): Promise<void> {
    return this.adapter.createFolder(this.requiredVaultPath(path, true));
  }

  createFolderExclusive(path: string): Promise<boolean> {
    return this.adapter.createFolderExclusive(this.requiredVaultPath(path, true));
  }

  rename(from: string, to: string): Promise<void> {
    if (this.root().kind === 'file') {
      this.requiredVaultPath(from);
      if (validateName(to) !== null) throw new Error('A file root has only one node');
      // FR: node.upsert changes the node name; account placement owns the disk top.
      return Promise.resolve();
    }
    return this.adapter.rename(this.requiredVaultPath(from, true), this.requiredVaultPath(to, true));
  }

  async trash(path: string): Promise<void> {
    const visible = this.visibleVaultPath(path);
    if (visible !== null && this.placements().mountAt(this.root().rootId, visible) !== null) return;
    const vaultPath = this.requiredVaultPath(path);
    if (!await this.physicallySafeToTrash(vaultPath)) return;
    const current = await this.removalProof?.(vaultPath, false);
    if (current?.() === false || this.requiredVaultPath(path) !== vaultPath) throw new Error('Unverified root placement');
    await this.pluginDelete(vaultPath, () => this.adapter.trash(vaultPath));
  }

  /** PE: only the raw adapter can prove a directory physically empty. */
  private async physicallySafeToTrash(vaultPath: string): Promise<boolean> {
    const slash = vaultPath.lastIndexOf('/');
    const parent = slash < 0 ? '' : vaultPath.slice(0, slash);
    const listing = await this.adapter.listPath(parent);
    if (listing.files.some((file) => pathKey(file) === pathKey(vaultPath))) return true;
    if (!listing.folders.some((folder) => pathKey(folder) === pathKey(vaultPath))) return false;
    const children = await this.adapter.listPath(vaultPath);
    return children.files.length === 0 && children.folders.length === 0;
  }

  private pluginDelete(path: string, action: () => Promise<void>, delayed = true): Promise<void> {
    return this.deleteReceipts === undefined ? action() : this.deleteReceipts.perform(path, action, delayed);
  }

  async stat(path: string, physical = false): Promise<{ mtime: number; size: number } | null> {
    return this.readPlacement(() => {
      const vaultPath = this.visibleVaultPath(path);
      if (vaultPath === null) return Promise.resolve(null);
      return physical ? this.adapter.stat(vaultPath, true) : this.adapter.stat(vaultPath);
    }, (stats) => stats === null);
  }

  /** A rename can finish before its new index is published. Absence in that interval is not a deletion. */
  private async readPlacement<T>(read: () => Promise<T>, reconsider: (value: T) => boolean = () => false): Promise<T> {
    const before = this.placementVersion(), beforePath = this.root().path;
    let result: { value: T } | { error: unknown };
    try {
      result = { value: await read() };
    } catch (error) {
      result = { error };
    }
    if ('value' in result && !reconsider(result.value)) return result.value;
    // Publication failures are not read misses and must propagate without a retry.
    await this.placementSettled?.();
    if (before === this.placementVersion() && beforePath === this.root().path) {
      if ('error' in result) throw result.error;
      return result.value;
    }
    // Re-resolve through the live index, exactly once; never replace a failed read with empty content.
    const retryPlacement = this.placementVersion(), retryPath = this.root().path;
    const value = await read();
    await this.placementSettled?.();
    if (retryPlacement !== this.placementVersion() || retryPath !== this.root().path) throw new Error('Root placement changed during read');
    return value;
  }

  onChange(cb: (change: LocalChange) => void): () => void {
    return this.adapter.onChange((change) => {
      if (change.type === 'rename') {
        const oldPath = this.visibleRel(change.oldPath);
        const path = this.visibleRel(change.path);
        if (oldPath === null || path === null || this.hiddenTop(oldPath) || this.hiddenTop(path)) return;
        cb({ ...change, oldPath, path });
        return;
      }
      const path = this.visibleRel(change.path);
      if (path === null || this.hiddenTop(path)) return;
      cb({ ...change, path });
    });
  }

  private physicalVaultPath(rel: string): string | null {
    return this.visibleVaultPath(rel) ?? this.placements().physicalDescendant(this.root().rootId, rel);
  }

  private translatedListing(listing: LocalDirectoryListing, parent: string): LocalDirectoryListing {
    const root = this.root();
    const prefix = root.path ? `${root.path}/` : '';
    const translate = (path: string): string[] => {
      const slash = path.lastIndexOf('/');
      if ((slash < 0 ? '' : path.slice(0, slash)) !== parent) return [];
      const rel = this.visibleRel(path);
      if (rel !== null) return this.hiddenTop(rel) ? [] : [rel];
      if (root.kind !== 'folder' || !path.startsWith(prefix)) return [];
      const raw = path.slice(prefix.length);
      return this.placements().physicalDescendant(root.rootId, raw) === path ? [raw] : [];
    };
    return {
      files: listing.files.flatMap(translate).sort((left, right) => left.localeCompare(right)),
      folders: listing.folders.flatMap(translate).sort((left, right) => left.localeCompare(right)),
    };
  }

  private requiredVaultPath(rel: string, mountTop = false): string {
    const path = this.visibleVaultPath(rel);
    if (path === null || !mountTop && this.placements().mountAt(this.root().rootId, path) !== null) {
      throw new Error('Path is outside this root');
    }
    return path;
  }

  private visibleVaultPath(rel: string): string | null {
    const root = this.root();
    const placements = this.placements();
    let path: string;
    try {
      path = placements.toVault(root.rootId, rel);
    } catch {
      return null;
    }
    const resolved = placements.resolve(path);
    // The parent owns the content-less mount top, but never its descendants.
    if (placements.mountAt(root.rootId, path) !== null) return path;
    return resolved?.rootId === root.rootId && resolved.rel === rel ? path : null;
  }

  private visibleRel(vaultPath: string): string | null {
    const root = this.root();
    const resolved = this.placements().resolve(vaultPath);
    return resolved?.rootId === root.rootId ? resolved.rel : null;
  }

  private hiddenTop(rel: string): boolean {
    return this.root().kind === 'folder' && rel === '';
  }

  private root(): RootRecord {
    return typeof this.rootSource === 'function' ? this.rootSource() : this.rootSource;
  }

  private placements(): PlacementIndex {
    return typeof this.placementsSource === 'function' ? this.placementsSource() : this.placementsSource;
  }
}
