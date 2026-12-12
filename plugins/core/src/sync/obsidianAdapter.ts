import { validateName } from '@akashic-records/sync-shared';
import { type App, type EventRef, type TAbstractFile, TFile, TFolder } from 'obsidian';

import type { LocalChange, LocalDirectoryListing, LocalEntry, VaultAdapter } from './adapter';

function checkedSegments(path: string): string[] {
  if (path === '' || path.startsWith('/') || path.endsWith('/')) {
    throw new Error(`Invalid vault path: ${path}`);
  }
  const parts = path.split('/');
  if (parts.some((part) => validateName(part) !== null)) throw new Error(`Invalid vault path: ${path}`);
  return parts;
}

export class ObsidianVaultAdapter implements VaultAdapter {
  private readonly revisions = new Map<string, number>();
  private readonly writing = new Map<string, number>();

  constructor(private readonly app: App) {}

  get configDir(): string { return this.app.vault.configDir; }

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
    if (path !== '') checkedSegments(path);
    return this.app.vault.adapter.exists(path);
  }

  async listPath(path: string): Promise<LocalDirectoryListing> {
    if (path !== '') checkedSegments(path);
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
    await this.write([path], () => this.app.vault.create(path, text));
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
    await this.write([path], () => this.app.vault.createBinary(path, buffer));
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
      await this.write([path], create);
      return true;
    } catch (error) {
      if (await this.app.vault.adapter.exists(path)) return false;
      throw error;
    }
  }

  async deleteFile(path: string): Promise<void> {
    const deletePermanently = this.app.vault.delete.bind(this.app.vault);
    await this.write([path], () => deletePermanently(this.requireFile(path)));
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

  async createFolderExclusive(path: string): Promise<boolean> {
    const parts = checkedSegments(path);
    if (this.app.vault.getAbstractFileByPath(path) !== null || await this.app.vault.adapter.exists(path)) return false;
    const name = parts.pop()!;
    const parent = parts.join('/');
    if (parent !== '') await this.createFolder(parent);
    const target = parent === '' ? name : `${parent}/${name}`;
    try {
      await this.app.vault.createFolder(target);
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

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    checkedSegments(path);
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
      vault.on('delete', (file) => cb({ type: 'delete', path: file.path, kind: kind(file) })),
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
