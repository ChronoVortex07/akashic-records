import {
  indexedIdentity,
  type LocalChange,
  type LocalDirectoryListing,
  type LocalEntry,
  type PlacementCreated,
  type RawVaultAdapter,
  type RemovalGuard,
  removalSegments,
  removeAfterCheckpoint,
} from '../src/sync/adapter';

export type MemoryVaultCall =
  | { method: 'list' }
  | { method: 'pathExists'; path: string }
  | { method: 'listPath'; path: string }
  | { method: 'readText'; path: string }
  | { method: 'readBinary'; path: string }
  | { method: 'writeText'; path: string; text: string }
  | { method: 'writeBinary'; path: string; data: Uint8Array }
  | { method: 'createEmptyFile'; path: string }
  | { method: 'createTextFile'; path: string; text: string }
  | { method: 'deleteFile'; path: string }
  | { method: 'removePermanent'; path: string; kind: LocalEntry['kind'] }
  | { method: 'processText'; path: string }
  | { method: 'createFolder'; path: string }
  | { method: 'rename'; from: string; to: string }
  | { method: 'trash'; path: string }
  | { method: 'stat'; path: string }
  | { method: 'onChange' };

type StoredEntry = LocalEntry & { text?: string; binary?: Uint8Array; ctime?: number };

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

export class MemoryVault implements RawVaultAdapter {
  readonly calls: MemoryVaultCall[] = [];
  private readonly entries = new Map<string, StoredEntry>();
  private readonly hiddenEntries = new Map<string, StoredEntry>();
  private readonly listeners = new Set<(change: LocalChange) => void>();
  private nextMtime = 1;
  private nextCtime = 1;
  private readonly created = new WeakSet<StoredEntry>();
  private readonly creations = new Set<PlacementCreated>();
  private readonly revisions = new Map<string, number>();

  fileRevision(path: string): number { return this.revisions.get(path) ?? 0; }

  placementIdentity(path: string, kind: LocalEntry['kind']) {
    const entry = this.entries.get(path);
    return entry?.kind === kind && entry.path === path ? indexedIdentity(entry, (current) => this.entries.get(current)) : null;
  }

  onPlacementCreated(listener: PlacementCreated): () => void {
    this.creations.add(listener);
    return () => this.creations.delete(listener);
  }

  private createdEntry(path: string, emit = true): void {
    const entry = this.entries.get(path)!;
    if (emit) this.emit({ type: 'create', path, kind: entry.kind });
    const identity = indexedIdentity(entry, (current) => this.entries.get(current));
    for (const notify of this.creations) notify(path, entry.kind, identity);
  }

  private changed(path: string): void {
    this.revisions.set(path, this.fileRevision(path) + 1);
  }

  constructor(
    initialFiles: Readonly<Record<string, string>> = {},
    readonly configDir = '.obsidian',
    hiddenFiles: Readonly<Record<string, string>> = {},
  ) {
    for (const [path, text] of Object.entries(initialFiles).sort(([left], [right]) => left.localeCompare(right))) {
      this.addParents(path);
      this.entries.set(path, {
        path,
        kind: 'file',
        mtime: this.nextMtime++,
        size: byteLength(text),
        text,
      });
    }
    for (const [path, text] of Object.entries(hiddenFiles).sort(([left], [right]) => left.localeCompare(right))) {
      this.addHiddenFile(path, text);
    }
  }

  addHiddenFile(path: string, text: string): void {
    this.addParents(path, true);
    this.hiddenEntries.set(path, { path, kind: 'file', mtime: this.nextMtime++, size: byteLength(text), text });
  }

  /** A filesystem replacement can preserve the timestamp even when the vault reports a change. */
  replacePreservingMtime(path: string, text: string): void {
    const entry = this.entries.get(path);
    if (entry?.kind !== 'file') throw new Error('Missing file');
    this.entries.set(path, { path, kind: 'file', mtime: entry.mtime, size: byteLength(text), text });
    this.emit({ type: 'modify', path, kind: 'file' });
  }

  indexHiddenFile(path: string): void {
    const entry = this.hiddenEntries.get(path);
    if (entry?.kind !== 'file') throw new Error(`Expected a hidden file at vault path: ${path}`);
    this.addParents(path);
    this.hiddenEntries.delete(path);
    this.entries.set(path, entry);
  }

  async list(): Promise<LocalEntry[]> {
    this.calls.push({ method: 'list' });
    return [...this.entries.values()]
      .map(({ path, kind, mtime, size }) => ({ path, kind, mtime, size }))
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  async pathExists(path: string): Promise<boolean> {
    this.calls.push({ method: 'pathExists', path });
    return this.entries.has(path) || this.hiddenEntries.has(path);
  }

  async listPath(path: string): Promise<LocalDirectoryListing> {
    this.calls.push({ method: 'listPath', path });
    const files = new Set<string>();
    const folders = new Set<string>();
    const prefix = path === '' ? '' : `${path}/`;
    const all = [...this.entries.values(), ...this.hiddenEntries.values()];
    for (const entry of all) {
      if (!entry.path.startsWith(prefix) || entry.path === path) continue;
      const remainder = entry.path.slice(prefix.length);
      const slash = remainder.indexOf('/');
      if (slash >= 0) {
        folders.add(`${prefix}${remainder.slice(0, slash)}`);
      } else if (entry.kind === 'folder') {
        folders.add(entry.path);
      } else {
        files.add(entry.path);
      }
    }
    return {
      files: [...files].sort((left, right) => left.localeCompare(right)),
      folders: [...folders].sort((left, right) => left.localeCompare(right)),
    };
  }

  async readText(path: string): Promise<string> {
    this.calls.push({ method: 'readText', path });
    const entry = this.entries.get(path) ?? this.hiddenEntries.get(path);
    if (entry?.kind !== 'file') throw new Error(`Expected a file at vault path: ${path}`);
    return entry.text ?? '';
  }

  async readBinary(path: string): Promise<Uint8Array> {
    this.calls.push({ method: 'readBinary', path });
    const entry = this.entries.get(path) ?? this.hiddenEntries.get(path);
    if (entry?.kind !== 'file') throw new Error(`Expected a file at vault path: ${path}`);
    if (entry.binary !== undefined) return entry.binary.slice();
    return new TextEncoder().encode(entry.text ?? '');
  }

  async writeText(path: string, text: string): Promise<void> {
    this.changed(path);
    this.calls.push({ method: 'writeText', path, text });
    const existing = this.entries.get(path);
    if (existing?.kind === 'folder') throw new Error(`Expected a file at vault path: ${path}`);
    this.addParents(path, false, true);
    if (existing) delete existing.binary;
    this.entries.set(path, Object.assign(existing ?? {}, {
      path,
      kind: 'file' as const,
      mtime: this.nextMtime++,
      size: byteLength(text),
      text,
    }));
    if (!existing) this.createdEntry(path, false);
  }

  async writeBinary(path: string, data: Uint8Array): Promise<void> {
    const copy = data.slice();
    this.calls.push({ method: 'writeBinary', path, data: copy });
    const existing = this.entries.get(path);
    if (existing?.kind === 'folder') throw new Error(`Expected a file at vault path: ${path}`);
    this.addParents(path);
    if (existing) delete existing.text;
    this.entries.set(path, Object.assign(existing ?? {}, {
      path,
      kind: 'file' as const,
      mtime: this.nextMtime++,
      size: copy.byteLength,
      binary: copy,
    }));
    if (existing) this.emit({ type: 'modify', path, kind: 'file' });
    else this.createdEntry(path);
  }

  async createEmptyFile(path: string): Promise<boolean> {
    this.calls.push({ method: 'createEmptyFile', path });
    if (this.entries.has(path) || this.hiddenEntries.has(path)) {
      return false;
    }
    this.addParents(path);
    this.entries.set(path, {
      path,
      kind: 'file',
      mtime: this.nextMtime++,
      size: 0,
      binary: new Uint8Array(),
    });
    this.createdEntry(path);
    return true;
  }

  async createTextFile(path: string, text: string): Promise<boolean> {
    this.calls.push({ method: 'createTextFile', path, text });
    if (this.entries.has(path) || this.hiddenEntries.has(path)) return false;
    this.addParents(path);
    this.entries.set(path, { path, kind: 'file', mtime: this.nextMtime++, size: byteLength(text), text });
    this.createdEntry(path);
    return true;
  }

  async deleteFile(path: string, guard?: RemovalGuard): Promise<void> {
    this.calls.push({ method: 'deleteFile', path });
    const existing = this.entries.get(path);
    if (existing?.kind !== 'file') throw new Error(`Expected a file at vault path: ${path}`);
    guard?.verify(existing);
    if (guard?.beforeDelete) {
      const start = await guard.beforeDelete();
      guard.verify(await this.stat(path, true));
      if (existing !== this.entries.get(path)) throw new Error('Vault index disagrees');
      start();
    }
    this.entries.delete(path);
    this.emit({ type: 'delete', path, kind: 'file' });
  }

  async removePermanent(path: string, kind: LocalEntry['kind'], guard?: RemovalGuard): Promise<void> {
    this.calls.push({ method: 'removePermanent', path, kind });
    removalSegments(path, this.configDir);
    const entry = this.entries.get(path) ?? this.hiddenEntries.get(path);
    guard?.verify(entry ?? null);
    if (!entry) return;
    if (entry.kind !== kind) throw new Error(`Expected a ${kind} at vault path: ${path}`);
    if (kind === 'folder' && [...this.entries.keys(), ...this.hiddenEntries.keys()]
      .some((child) => child.startsWith(`${path}/`))) throw new Error(`Folder is not empty: ${path}`);
    const remove = () => {
      if (this.entries.delete(path)) this.emit({ type: 'delete', path, kind, permanentDeleteEcho: true });
      else {
        this.hiddenEntries.delete(path);
        this.changed(path);
      }
    };
    if (guard?.beforeDelete) {
      const start = await guard.beforeDelete();
      if (kind === 'folder' && [...this.entries.keys(), ...this.hiddenEntries.keys()]
        .some((child) => child.startsWith(`${path}/`))) throw new Error('Folder is not empty');
      const latest = kind === 'file' ? await this.stat(path, true)
        : this.entries.get(path) ?? this.hiddenEntries.get(path) ?? null;
      return removeAfterCheckpoint(this, path, guard, latest, () => {
        start();
        remove();
      });
    }
    remove();
  }

  binary(path: string): Uint8Array | null {
    return this.entries.get(path)?.binary?.slice() ?? null;
  }

  async processText(path: string, fn: (current: string) => string): Promise<void> {
    this.changed(path);
    this.calls.push({ method: 'processText', path });
    const existing = this.entries.get(path);
    if (existing?.kind !== 'file') throw new Error(`Expected a file at vault path: ${path}`);
    const text = fn(existing.text ?? '');
    delete existing.binary;
    Object.assign(existing, { mtime: this.nextMtime++, size: byteLength(text), text });
  }

  async createFolder(path: string): Promise<void> {
    this.calls.push({ method: 'createFolder', path });
    const existing = this.entries.get(path);
    if (existing?.kind === 'file') throw new Error(`Expected a folder at vault path: ${path}`);
    this.addParents(`${path}/child`);
  }

  loadedKind(path: string): LocalEntry['kind'] | null {
    return this.entries.get(path)?.kind ?? null;
  }

  async placementKind(path: string): Promise<LocalEntry['kind'] | null> {
    return (this.entries.get(path) ?? this.hiddenEntries.get(path))?.kind ?? null;
  }

  async folderCreatedAt(path: string, claim = false): Promise<number | null> {
    const folder = this.entries.get(path);
    if (!folder || (claim && !this.created.delete(folder))) return null;
    return folder.ctime ?? null;
  }

  async createFolderExclusive(path: string): Promise<boolean> {
    this.calls.push({ method: 'createFolder', path });
    if (this.entries.has(path) || this.hiddenEntries.has(path)) return false;
    this.addParents(`${path}/child`);
    this.created.add(this.entries.get(path)!);
    this.createdEntry(path);
    return true;
  }

  async rename(from: string, to: string): Promise<void> {
    this.calls.push({ method: 'rename', from, to });
    const source = this.entries.get(from);
    if (source === undefined) throw new Error(`Vault path does not exist: ${from}`);
    if (this.entries.has(to)) throw new Error(`Vault path already exists: ${to}`);
    this.addParents(to);

    for (const entries of [this.entries, this.hiddenEntries]) {
      const moved = [...entries].filter(([path]) => path === from || path.startsWith(`${from}/`));
      for (const [path] of moved) entries.delete(path);
      for (const [oldPath, entry] of moved) {
        entry.path = `${to}${oldPath.slice(from.length)}`;
        this.changed(oldPath);
        this.changed(entry.path);
        if (entry.kind === 'file') entry.mtime = this.nextMtime++;
        entries.set(entry.path, entry);
      }
    }
  }

  /** The filesystem moved the bytes, but the vault discarded and recreated its index objects. */
  async renameExternally(from: string, to: string): Promise<void> {
    if (!this.entries.has(from) || await this.pathExists(to)) throw new Error('Invalid external move');
    this.addParents(to);
    for (const entries of [this.entries, this.hiddenEntries]) {
      const moved = [...entries].filter(([path]) => path === from || path.startsWith(`${from}/`));
      for (const [path, { kind }] of moved) {
        entries.delete(path);
        if (entries === this.entries) this.emit({ type: 'delete', path, kind });
      }
      for (const [oldPath, entry] of moved) {
        const path = to + oldPath.slice(from.length);
        entries.set(path, { ...entry, path });
        if (entries === this.entries) this.emit({ type: 'create', path, kind: entry.kind });
      }
    }
  }

  /** Simulates Obsidian-origin folder renames, which report the folder and every moved child path. */
  async renameFolderFromVault(from: string, to: string): Promise<void> {
    const moved = [...this.entries.entries()]
      .filter(([path]) => path === from || path.startsWith(`${from}/`));
    if (moved[0]?.[1].kind !== 'folder') throw new Error(`Expected a folder at vault path: ${from}`);
    await this.rename(from, to);
    for (const [oldPath, entry] of moved) {
      this.emit({
        type: 'rename',
        oldPath,
        path: `${to}${oldPath.slice(from.length)}`,
        kind: entry.kind,
      });
    }
  }

  async trash(path: string): Promise<void> {
    this.changed(path);
    this.calls.push({ method: 'trash', path });
    if (!this.entries.has(path)) throw new Error(`Vault path does not exist: ${path}`);
    for (const candidate of [...this.entries.keys()]) {
      if (candidate === path || candidate.startsWith(`${path}/`)) this.entries.delete(candidate);
    }
  }

  async stat(path: string, physical = false): Promise<{ mtime: number; size: number } | null> {
    this.calls.push({ method: 'stat', path });
    const entry = this.entries.get(path) ?? (physical ? this.hiddenEntries.get(path) : undefined);
    if (physical && entry?.kind !== 'file') return null;
    return entry === undefined ? null : { mtime: entry.mtime, size: entry.size };
  }

  onChange(cb: (change: LocalChange) => void): () => void {
    this.calls.push({ method: 'onChange' });
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  emit(change: LocalChange): void {
    this.changed(change.path);
    if (change.type === 'rename') this.changed(change.oldPath);
    for (const listener of [...this.listeners]) listener(change);
  }

  private addParents(path: string, hidden = false, notify = false): void {
    const parts = path.split('/');
    parts.pop();
    let parent = '';
    for (const part of parts) {
      parent = parent === '' ? part : `${parent}/${part}`;
      const existing = this.entries.get(parent);
      if (existing?.kind === 'file' || this.hiddenEntries.get(parent)?.kind === 'file') {
        throw new Error(`Expected a folder at vault path: ${parent}`);
      }
      if (existing === undefined) {
        if (!hidden) this.hiddenEntries.delete(parent);
        (hidden ? this.hiddenEntries : this.entries).set(parent,
          { path: parent, kind: 'folder', mtime: 0, size: 0, ctime: this.nextCtime++ });
        if (notify) this.emit({ type: 'create', path: parent, kind: 'folder' });
      }
    }
  }
}
