import { nameKey, validateName } from '@akashic-records/sync-shared';
import { type App, type EventRef, type TAbstractFile, TFile, TFolder } from 'obsidian';

import { indexedIdentity, physicalKind, removalSegments, removeAfterCheckpoint, type LocalChange, type LocalDirectoryListing, type LocalEntry,
  type PlacementCreated, type RawVaultAdapter, type RemovalGuard } from './adapter';

function checkedSegments(path: string): string[] {
  if (path === '' || path.startsWith('/') || path.endsWith('/')) {
    throw new Error(`Invalid vault path: ${path}`);
  }
  const parts = path.split('/');
  if (parts.some((part) => validateName(part) !== null)) throw new Error(`Invalid vault path: ${path}`);
  return parts;
}

export class ObsidianVaultAdapter implements RawVaultAdapter {
  private readonly revisions = new Map<string, number>();
  private readonly writing = new Map<string, number>();
  private readonly created = new WeakSet<TFolder>();
  private readonly creations = new Set<PlacementCreated>();
  private readonly removals = new WeakMap<TAbstractFile, { path: string; done: Promise<void> }>();
  private readonly deleteReceipts = new WeakMap<TAbstractFile, { path: string; late: boolean }>();

  constructor(private readonly app: App) {}

  get configDir(): string { return this.app.vault.configDir; }

  placementIdentity(path: string, kind: LocalEntry['kind']) {
    const vault = this.app.vault;
    const entry = vault.getAbstractFileByPath(path);
    if (entry?.path !== path || !(kind === 'folder' ? entry instanceof TFolder : entry instanceof TFile)) return null;
    return indexedIdentity(entry, (current) => vault.getAbstractFileByPath(current));
  }

  onPlacementCreated(listener: PlacementCreated): () => void {
    this.creations.add(listener);
    return () => this.creations.delete(listener);
  }

  private createdEntry(path: string, entry: TFolder | TFile): void {
    const identity = indexedIdentity(entry, (current) => this.app.vault.getAbstractFileByPath(current));
    for (const notify of this.creations) notify(path, entry instanceof TFolder ? 'folder' : 'file', identity);
  }

  fileRevision(path: string): number | null {
    return this.writing.has(path) ? null : this.revisions.get(path) ?? 0;
  }

  /** Called by the plugin's vault listeners before sync queues or filters an event. */
  changed(path: string): void {
    this.revisions.set(path, (this.revisions.get(path) ?? 0) + 1);
  }

  /** Vault echoes can be delayed or absent. Invalidate before starting our own write. */
  private async write(paths: string[], perform: () => Promise<unknown>): Promise<void> {
    for (const path of paths) {
      this.changed(path);
      this.writing.set(path, (this.writing.get(path) ?? 0) + 1);
    }
    try { await perform(); }
    finally {
      for (const path of paths) {
        const count = this.writing.get(path)! - 1;
        if (count) this.writing.set(path, count);
        else this.writing.delete(path);
      }
    }
  }

  async list(): Promise<LocalEntry[]> {
    return this.app.vault.getAllLoadedFiles()
      .flatMap((file): LocalEntry[] => {
        if (file instanceof TFile) {
          return [{ path: file.path, kind: 'file', mtime: file.stat.mtime, size: file.stat.size }];
        }
        if (file instanceof TFolder && file.path !== '/') {
          return [{ path: file.path, kind: 'folder', mtime: 0, size: 0 }];
        }
        return [];
      })
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  async pathExists(path: string): Promise<boolean> {
    if (nameKey(path.split('/')[0]!) === '.trash') throw new Error('Invalid vault path');
    if (path && path.split('/').some((part) => validateName(part) !== null)) {
      return await physicalKind(this.app.vault.adapter, path, removalSegments(path, this.configDir)) !== null;
    }
    return this.app.vault.adapter.exists(path);
  }

  async listPath(path: string): Promise<LocalDirectoryListing> {
    const parts = path ? removalSegments(path, this.configDir) : [];
    if (parts.some((part) => validateName(part) !== null) && await physicalKind(this.app.vault.adapter, path, parts) !== 'folder') {
      throw new Error(`Expected a folder at vault path: ${path}`);
    }
    const listed = await this.app.vault.adapter.list(path);
    return {
      files: [...listed.files].sort((left, right) => left.localeCompare(right)),
      folders: [...listed.folders].sort((left, right) => left.localeCompare(right)),
    };
  }

  async readText(path: string): Promise<string> {
    checkedSegments(path);
    const loaded = this.app.vault.getAbstractFileByPath(path);
    if (loaded instanceof TFile) return this.app.vault.read(loaded);
    if (loaded !== null) throw new Error(`Expected a file at vault path: ${path}`);
    return this.app.vault.adapter.read(path);
  }

  async readBinary(path: string): Promise<Uint8Array> {
    checkedSegments(path);
    const loaded = this.app.vault.getAbstractFileByPath(path);
    if (loaded instanceof TFile) return new Uint8Array(await this.app.vault.readBinary(loaded));
    if (loaded !== null) throw new Error(`Expected a file at vault path: ${path}`);
    return new Uint8Array(await this.app.vault.adapter.readBinary(path));
  }

  async writeText(path: string, text: string): Promise<void> {
    checkedSegments(path);
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.processText(path, () => text);
      return;
    }
    if (existing !== null) throw new Error(`Expected a file at vault path: ${path}`);
    await this.ensureParentFolders(path);
    await this.createFile(path, () => this.app.vault.create(path, text));
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    checkedSegments(path);
    const existing = this.app.vault.getAbstractFileByPath(path);
    const buffer = data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : Uint8Array.from(data).buffer;
    if (existing instanceof TFile) {
      await this.write([path], () => this.app.vault.modifyBinary(existing, buffer));
      return;
    }
    if (existing !== null) throw new Error(`Expected a file at vault path: ${path}`);
    await this.ensureParentFolders(path);
    await this.createFile(path, () => this.app.vault.createBinary(path, buffer));
  }

  private createFile(path: string, create: () => Promise<TFile>): Promise<void> {
    return this.write([path], async () => this.createdEntry(path, await create()));
  }

  async createTextFile(path: string, text: string): Promise<boolean> {
    return this.createFileExclusive(path, () => this.app.vault.create(path, text));
  }

  async createEmptyFile(path: string): Promise<boolean> {
    return this.createFileExclusive(path, () => this.app.vault.createBinary(path, new ArrayBuffer(0)));
  }

  private async createFileExclusive(path: string, create: () => Promise<TFile>): Promise<boolean> {
    checkedSegments(path);
    if (this.app.vault.getAbstractFileByPath(path) !== null || await this.app.vault.adapter.exists(path)) {
      return false;
    }
    await this.ensureParentFolders(path);
    try {
      await this.createFile(path, create);
      return true;
    } catch (error) {
      if (await this.app.vault.adapter.exists(path)) return false;
      throw error;
    }
  }

  async deleteFile(path: string, guard?: RemovalGuard): Promise<void> {
    const deletePermanently = this.app.vault.delete.bind(this.app.vault);
    const file = this.requireFile(path);
    const remove = () => this.write([path], () => deletePermanently(file));
    if (!guard) return remove();
    return this.verifiedDelete(path, file, await this.stat(path, true), guard, remove);
  }

  async removePermanent(path: string, kind: LocalEntry['kind'], guard?: RemovalGuard): Promise<void> {
    const parts = removalSegments(path, this.configDir);
    const loaded = this.app.vault.getAbstractFileByPath(path);
    const pending = loaded && this.removals.get(loaded);
    const expected = kind === 'file' ? TFile : TFolder;
    if (loaded && (loaded.path !== path || !(loaded instanceof expected) || (pending && pending.path !== path))) {
      throw new Error(`Vault index disagrees at: ${path}`);
    }
    if (pending) {
      // A joiner has no attempt of its own and cannot checkpoint the first caller's deletion.
      if (guard?.beforeDelete) throw new Error('Vault removal in progress');
      guard?.verify(null);
      return pending.done;
    }
    const perform = () => this.verifyAndRemove(path, parts, kind, loaded, guard);
    if (!loaded) return perform();
    // Publish the shared promise before even the first listing can re-enter the adapter.
    // Verification itself must never attribute a user's delete to the plugin.
    const done = Promise.resolve().then(perform).finally(() => this.removals.delete(loaded));
    this.removals.set(loaded, { path, done });
    return done;
  }

  private async verifyAndRemove(
    path: string, parts: string[], kind: LocalEntry['kind'], loaded: TAbstractFile | null, guard?: RemovalGuard,
  ): Promise<void> {
    const vault = this.app.vault;
    const raw = vault.adapter;
    const physical = await physicalKind(raw, path, parts);
    if (physical === null && loaded === null && vault.getAbstractFileByPath(path) === null) {
      guard?.verify(null);
      return;
    }
    const stat = physical === kind ? await raw.stat(path) : null;
    if (stat?.type !== kind) {
      guard?.verify(null);
      throw new Error(`Expected a ${kind} at vault path: ${path}`);
    }
    if (kind === 'folder') {
      const children = await raw.list(path);
      if (children.files.length || children.folders.length) throw new Error(`Folder is not empty: ${path}`);
    }
    return this.verifiedDelete(path, loaded, stat, guard, () => this.removeEntry(path, kind, loaded), kind);
  }

  private async verifiedDelete(
    path: string, loaded: TAbstractFile | null, stat: { size: number; mtime: number } | null,
    guard: RemovalGuard | undefined, remove: () => Promise<void>, kind: LocalEntry['kind'] = 'file',
  ): Promise<void> {
    const verify = (current: typeof stat) => {
      guard?.verify(current);
      if (!current) throw new Error('Unverified file removal');
      if (loaded !== this.app.vault.getAbstractFileByPath(path) || (loaded && loaded.path !== path)) {
        throw new Error(`Vault index disagrees at: ${path}`);
      }
    };
    verify(stat);
    if (guard?.beforeDelete) {
      // The file can acquire an alias or a new occupant during the IndexedDB write.
      const start = await guard.beforeDelete();
      const physical = await physicalKind(this.app.vault.adapter, path, removalSegments(path, this.configDir));
      const raw = this.app.vault.adapter;
      const info = physical === kind ? await raw.stat(path) : null;
      const latest = info?.type === kind ? info : null;
      if (latest && kind === 'folder') {
        const children = await raw.list(path);
        if (children.files.length || children.folders.length) throw new Error('Folder is not empty');
      }
      return removeAfterCheckpoint(this, path, { ...guard, verify }, latest, () => {
        start();
        return remove();
      });
    }
    return remove();
  }

  private async removeEntry(path: string, kind: LocalEntry['kind'], loaded: TAbstractFile | null): Promise<void> {
    const vault = this.app.vault;
    const raw = vault.adapter;
    // One receipt stays armed from the verified mutation through the index check.
    const receipt = { path, late: false };
    if (loaded) this.deleteReceipts.set(loaded, receipt);
    try {
      // Vault.delete has no non-recursive option. A new child can arrive after the listing.
      if (loaded instanceof TFile) {
        const deletePermanently = vault.delete.bind(vault);
        await this.write([path], () => deletePermanently(loaded));
      } else {
        await this.write([path], () => kind === 'folder' ? raw.rmdir(path, false) : raw.remove(path));
      }
      // The index can catch up during exists(). Keep late echoes scoped to the old object.
      const present = loaded && vault.getAbstractFileByPath(path) === loaded && await raw.exists(path);
      const indexed = vault.getAbstractFileByPath(path);
      receipt.late = !present || indexed !== loaded;
      if (indexed !== null) throw new Error(`Vault path still indexed: ${path}`);
    } finally {
      if (loaded && !receipt.late) this.deleteReceipts.delete(loaded);
    }
  }

  async processText(path: string, fn: (current: string) => string): Promise<void> {
    await this.write([path], () => this.app.vault.process(this.requireFile(path), fn));
  }

  async createFolder(path: string): Promise<void> {
    const parts = checkedSegments(path);
    let current = '';
    for (const part of parts) {
      current = current === '' ? part : `${current}/${part}`;
      const existing = this.app.vault.getAbstractFileByPath(current);
      if (existing instanceof TFolder) continue;
      if (existing !== null) throw new Error(`Expected a folder at vault path: ${current}`);
      await this.app.vault.createFolder(current);
    }
  }

  async placementKind(path: string): Promise<LocalEntry['kind'] | null> {
    checkedSegments(path);
    const vault = this.app.vault;
    const kind = (await vault.adapter.stat(path))?.type ?? null;
    const loaded = vault.getAbstractFileByPath(path);
    if (loaded && (loaded.path !== path || (kind === 'folder' && !(loaded instanceof TFolder)))) {
      throw new Error(`Vault index disagrees at: ${path}`);
    }
    return kind;
  }

  async folderCreatedAt(path: string, claim = false): Promise<number | null> {
    checkedSegments(path);
    const vault = this.app.vault;
    const folder = vault.getAbstractFileByPath(path);
    if (!(folder instanceof TFolder) || folder.path !== path || (claim && !this.created.delete(folder))) return null;
    const stat = await vault.adapter.stat(path);
    return stat?.type === 'folder' && Number.isFinite(stat.ctime) && stat.ctime > 0 &&
      folder === vault.getAbstractFileByPath(path) && folder.path === path ? stat.ctime : null;
  }

  async createFolderExclusive(path: string): Promise<boolean> {
    const parts = checkedSegments(path);
    if (this.app.vault.getAbstractFileByPath(path) !== null || await this.app.vault.adapter.exists(path)) return false;
    const name = parts.pop()!;
    const parent = parts.join('/');
    if (parent !== '') await this.createFolder(parent);
    const target = parent === '' ? name : `${parent}/${name}`;
    try {
      const created = await this.app.vault.createFolder(target);
      this.created.add(created);
      this.createdEntry(target, created);
      return true;
    } catch (error) {
      if (this.app.vault.getAbstractFileByPath(target) !== null || await this.app.vault.adapter.exists(target)) {
        return false;
      }
      throw error;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    checkedSegments(from);
    checkedSegments(to);
    const file = this.requireEntry(from);
    await this.ensureParentFolders(to);
    await this.write([from, to], () => this.app.vault.rename(file, to));
  }

  async trash(path: string): Promise<void> {
    checkedSegments(path);
    const trashLocally = this.app.vault.trash.bind(this.app.vault);
    await this.write([path], () => trashLocally(this.requireEntry(path), false));
  }

  loadedKind(path: string): LocalEntry['kind'] | null {
    const entry = this.app.vault.getAbstractFileByPath(path);
    if (entry?.path !== path) return null;
    return entry instanceof TFile ? 'file' : entry instanceof TFolder ? 'folder' : null;
  }

  async stat(path: string, physical = false): Promise<{ mtime: number; size: number } | null> {
    checkedSegments(path);
    if (physical) {
      const stat = await this.app.vault.adapter.stat(path);
      return stat?.type === 'file' ? stat : null;
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) return { mtime: file.stat.mtime, size: file.stat.size };
    if (file instanceof TFolder) return { mtime: 0, size: 0 };
    return null;
  }

  onChange(cb: (change: LocalChange) => void): () => void {
    const vault = this.app.vault;
    const kind = (file: TAbstractFile): LocalEntry['kind'] => file instanceof TFolder ? 'folder' : 'file';
    const refs: EventRef[] = [
      vault.on('create', (file) => cb({ type: 'create', path: file.path, kind: kind(file) })),
      vault.on('modify', (file) => cb({ type: 'modify', path: file.path, kind: kind(file) })),
      vault.on('delete', (file) => {
        const receipt = this.deleteReceipts.get(file);
        const change: LocalChange = { type: 'delete', path: file.path, kind: kind(file) };
        if (receipt?.path === file.path) {
          if (receipt.late) return;
          change.permanentDeleteEcho = true;
        }
        cb(change);
      }),
      vault.on('rename', (file, oldPath) => cb({ type: 'rename', path: file.path, oldPath, kind: kind(file) })),
    ];
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const ref of refs) vault.offref(ref);
    };
  }

  private requireEntry(path: string) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file === null) throw new Error(`Vault path does not exist: ${path}`);
    return file;
  }

  private requireFile(path: string): TFile {
    checkedSegments(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`Expected a file at vault path: ${path}`);
    return file;
  }

  private async ensureParentFolders(path: string): Promise<void> {
    const parts = checkedSegments(path);
    parts.pop();
    if (parts.length > 0) await this.createFolder(parts.join('/'));
  }
}
