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

export type LocalChange =
  | { type: 'create' | 'modify' | 'delete'; path: string; kind: LocalEntry['kind'] }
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
  readText(path: string): Promise<string>;
  readBinary(path: string): Promise<Uint8Array>;
  writeText(path: string, text: string): Promise<void>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  /** Exclusively creates a note with its complete text in the creation write. */
  createTextFile(path: string, text: string): Promise<boolean>;
  /** Creates a zero-byte file only when the exact path is unoccupied. */
  createEmptyFile(path: string): Promise<boolean>;
  /** Permanently deletes a file. Reserved for plugin-created empty placeholders. */
  deleteFile(path: string): Promise<void>;
  /** Atomically replaces an existing file from its current text. */
  processText(path: string, fn: (current: string) => string): Promise<void>;
  createFolder(path: string): Promise<void>;
  /** Creates exactly this folder only when its path is unoccupied. */
  createFolderExclusive(path: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  /** Registers directly with the vault; the returned function offrefs every registration. */
  onChange(cb: (change: LocalChange) => void): () => void;
}
