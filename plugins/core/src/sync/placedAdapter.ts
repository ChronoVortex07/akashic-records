import type {
  LocalChange,
  LocalDirectoryListing,
  LocalEntry,
  VaultAdapter,
} from './adapter';
import type { PlacementIndex } from './placements';
import type { RootRecord } from './registry';

/** A root-relative view over the one raw Obsidian vault adapter. */
export class PlacedRootAdapter implements VaultAdapter {
  readonly configDir: string;

  constructor(
    private readonly adapter: VaultAdapter,
    private readonly root: RootRecord,
    private readonly placements: PlacementIndex,
  ) {
    // Empty means that vault-top local names have no root-relative equivalent.
    this.configDir = root.kind === 'folder' && root.path === '' ? adapter.configDir : '';
  }

  async list(): Promise<LocalEntry[]> {
    const entries = await this.adapter.list();
    return entries.flatMap((entry) => {
      const rel = this.visibleRel(entry.path);
      if (rel === null || (this.root.kind === 'folder' && rel === '')) return [];
      return [{ ...entry, path: rel }];
    }).sort((left, right) => left.path.localeCompare(right.path));
  }

  async pathExists(path: string): Promise<boolean> {
    const vaultPath = this.visibleVaultPath(path);
    return vaultPath === null ? false : this.adapter.pathExists(vaultPath);
  }

  async listPath(path: string): Promise<LocalDirectoryListing> {
    if (this.root.kind === 'file') {
      if (path !== '') return { files: [], folders: [] };
      const slash = this.root.path.lastIndexOf('/');
      const parent = slash < 0 ? '' : this.root.path.slice(0, slash);
      return this.translatedListing(await this.adapter.listPath(parent));
    }
    const vaultPath = this.visibleVaultPath(path);
    if (vaultPath === null) return { files: [], folders: [] };
    return this.translatedListing(await this.adapter.listPath(vaultPath));
  }

  readText(path: string): Promise<string> {
    return this.adapter.readText(this.requiredVaultPath(path));
  }

  readBinary(path: string): Promise<Uint8Array> {
    return this.adapter.readBinary(this.requiredVaultPath(path));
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

  deleteFile(path: string): Promise<void> {
    return this.adapter.deleteFile(this.requiredVaultPath(path));
  }

  processText(path: string, fn: (current: string) => string): Promise<void> {
    return this.adapter.processText(this.requiredVaultPath(path), fn);
  }

  createFolder(path: string): Promise<void> {
    return this.adapter.createFolder(this.requiredVaultPath(path));
  }

  createFolderExclusive(path: string): Promise<boolean> {
    return this.adapter.createFolderExclusive(this.requiredVaultPath(path));
  }

  rename(from: string, to: string): Promise<void> {
    return this.adapter.rename(this.requiredVaultPath(from), this.requiredVaultPath(to));
  }

  trash(path: string): Promise<void> {
    return this.adapter.trash(this.requiredVaultPath(path));
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const vaultPath = this.visibleVaultPath(path);
    return vaultPath === null ? null : this.adapter.stat(vaultPath);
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

  private translatedListing(listing: LocalDirectoryListing): LocalDirectoryListing {
    return {
      files: listing.files.flatMap((path) => {
        const rel = this.visibleRel(path);
        return rel === null || this.hiddenTop(rel) ? [] : [rel];
      }).sort((left, right) => left.localeCompare(right)),
      folders: listing.folders.flatMap((path) => {
        const rel = this.visibleRel(path);
        return rel === null || this.hiddenTop(rel) ? [] : [rel];
      }).sort((left, right) => left.localeCompare(right)),
    };
  }

  private requiredVaultPath(rel: string): string {
    const path = this.visibleVaultPath(rel);
    if (path === null) throw new Error('Path is outside this root');
    return path;
  }

  private visibleVaultPath(rel: string): string | null {
    let path: string;
    try {
      path = this.placements.toVault(this.root.rootId, rel);
    } catch {
      return null;
    }
    const resolved = this.placements.resolve(path);
    return resolved?.rootId === this.root.rootId && resolved.rel === rel ? path : null;
  }

  private visibleRel(vaultPath: string): string | null {
    const resolved = this.placements.resolve(vaultPath);
    return resolved?.rootId === this.root.rootId ? resolved.rel : null;
  }

  private hiddenTop(rel: string): boolean {
    return this.root.kind === 'folder' && rel === '';
  }
}
