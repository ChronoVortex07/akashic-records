import { nameKey } from '@akashic-records/sync-shared';

export interface LocalEntry {
  path: string;
  kind: 'folder' | 'file';
  mtime: number;
  size: number;
}

export interface LocalDirectoryListing {
  files: string[];
  folders: string[];
}

export interface RemovalGuard {
  /** Synchronous veto, including after any wait for the durable checkpoint. */
  verify(stat: { size: number; mtime: number } | null): void;
  /** Unindexed files have no stable vault object to compare after checkpointing. */
  verifyContent?(): Promise<void>;
  /** Only the verified adapter may arm an attempt. After rechecking, call the
   * returned function synchronously with issuing the actual deletion. */
  beforeDelete?(): Promise<() => void>;
}

/** A later matching stat cannot undo an observed change of identity. */
export class RemovalIdentityChanged extends Error {
  constructor() { super('Unverified file replacement'); }
}

/** The digest covers the bytes read, even if the path changes while hashing.
 * Recheck the physical file and issue removal in the same continuation. */
export async function removeAfterCheckpoint(
  adapter: RawVaultAdapter, path: string, guard: RemovalGuard,
  current: { size: number; mtime: number } | null, remove: () => void | Promise<void>,
): Promise<void> {
  guard.verify(current);
  if (guard.verifyContent) {
    if (!current) throw new RemovalIdentityChanged();
    const { size, mtime } = current;
    await guard.verifyContent();
    const latest = await adapter.stat(path, true);
    if (!latest || latest.size !== size || latest.mtime !== mtime) throw new RemovalIdentityChanged();
    guard.verify(latest);
  }
  return remove();
}

export type LocalChange =
  | { type: 'create' | 'modify'; path: string; kind: LocalEntry['kind'] }
  /** Only the physical adapter can identify an echo of its verified removal. */
  | { type: 'delete'; path: string; kind: LocalEntry['kind']; permanentDeleteEcho?: true }
  | { type: 'rename'; path: string; oldPath: string; kind: LocalEntry['kind'] };

/** The only vault surface used by the sync engine. */
export interface VaultAdapter {
  readonly configDir: string;
  /** Synchronous, local to this vault. A write in progress has no stable revision. */
  fileRevision(path: string): number | null;
  list(): Promise<LocalEntry[]>;
  /** Read-only exact-path access, including entries hidden from Obsidian's loaded-file index. */
  pathExists(path: string): Promise<boolean>;
  /** Read-only direct-child listing for one exact directory path. */
  listPath(path: string): Promise<LocalDirectoryListing>;
  /** Exact loaded object required by Obsidian trash and placeholder deletion. */
  loadedKind(path: string): LocalEntry['kind'] | null;
  /** Placed roots must validate the exact physical kind at the vault-relative path. */
  exactKind?(path: string): Promise<LocalEntry['kind'] | null>;
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  writeText(path: string, text: string): Promise<void>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  /** Exclusively creates a note with its complete text in the creation write. */
  createTextFile(path: string, text: string): Promise<boolean>;
  /** Creates a zero-byte file only when the exact path is unoccupied. */
  createEmptyFile(path: string): Promise<boolean>;
  /** Retires an empty placeholder or a verified download being evicted. */
  deleteFile(path: string, verify?: RemovalGuard): Promise<void>;
  /** False when a filtered listing hides a protected placement or local boundary. */
  canRemoveFolder?(path: string): boolean;
  /** Removes one verified file or physically empty folder, never its descendants. */
  removePermanent(path: string, kind: 'file' | 'folder', verify?: RemovalGuard): Promise<void>;
  /** Atomically replaces an existing file from its current text. */
  processText(path: string, fn: (current: string) => string): Promise<void>;
  createFolder(path: string): Promise<void>;
  /** Creates exactly this folder only when its path is unoccupied. */
  createFolderExclusive(path: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  /** Physical file metadata includes entries missing from the loaded index. */
  stat(path: string, physical?: boolean): Promise<{ mtime: number; size: number } | null>;
  /** Registers directly with the vault; the returned function offrefs every registration. */
  onChange(cb: (change: LocalChange) => void): () => void;
}

/** A path lookup is only a binding. Later lookups must prove the same object is still indexed. */
export interface PlacementIdentity {
  currentPath(): string | null;
  /** Last indexed address, even if the next callback arrives before the save. */
  readonly lastPath: string;
}

export function indexedIdentity(entry: { path: string }, lookup: (path: string) => unknown): PlacementIdentity {
  let lastPath = entry.path;
  return {
    get lastPath() { return lastPath; },
    currentPath() {
      if (lookup(entry.path) !== entry) return null;
      lastPath = entry.path;
      return lastPath;
    },
  };
}

export type PlacementCreated = (path: string, kind: LocalEntry['kind'], identity: PlacementIdentity) => void;

/** The physical adapter can recheck placement ownership after its asynchronous disk checks. */
export interface RawVaultAdapter extends VaultAdapter {
  placementIdentity(path: string, kind: LocalEntry['kind']): PlacementIdentity | null;
  /** The object returned by a plugin creation, independently of vault change echoes. */
  onPlacementCreated(listener: PlacementCreated): () => void;
  /** Exact physical kind, including occupants absent from the loaded-file index. */
  placementKind(path: string): Promise<LocalEntry['kind'] | null>;
  /** For a new claim, require the exact object returned by exclusive creation. */
  folderCreatedAt?(path: string, claim?: boolean): Promise<number | null>;
}

/** Prove each validated component against its parent, including non-syncable raw names. */
export async function physicalKind(raw: {
  list(path: string): Promise<LocalDirectoryListing>;
  exists(path: string): Promise<boolean>;
}, path: string, parts: string[]): Promise<LocalEntry['kind'] | null> {
  let parent = '';
  for (const part of parts) {
    const child = parent ? `${parent}/${part}` : part;
    const { files, folders } = await raw.list(parent);
    const key = nameKey(child);
    const matches = [...files, ...folders].filter((entry) => nameKey(entry) === key);
    if (!matches.length && !await raw.exists(child) && (child === path || !await raw.exists(path))) return null;
    if (matches.length !== 1 || matches[0] !== child || (child !== path && !folders.includes(child))) {
      throw new Error(`Unverified vault path: ${child}`);
    }
    if (child === path) return folders.includes(child) ? 'folder' : 'file';
    parent = child;
  }
  throw new Error('Invalid placement');
}

/** Raw entries can have non-syncable names. Never rewrite them or enter vault-private directories. */
export function removalSegments(path: string, configDir: string): string[] {
  const parts = path.split('/');
  const key = nameKey(path);
  const config = nameKey(configDir);
  if (parts.some((part) => !part || /^[. ]+$/.test(part) || part.includes('\\') || part.includes('\0') ||
    /^[a-z]:/i.test(part)) || nameKey(parts[0]!) === '.trash' ||
    (config && (key === config || key.startsWith(`${config}/`)))) {
    throw new Error(`Invalid vault path: ${path}`);
  }
  return parts;
}
