export interface LocalEntry {
  path: string;
  kind: 'folder' | 'file';
  mtime: number;
  size: number;
}

export type LocalChange =
  | { type: 'create' | 'modify' | 'delete'; path: string; kind: LocalEntry['kind'] }
  | { type: 'rename'; path: string; oldPath: string; kind: LocalEntry['kind'] };

/** The only vault surface used by the sync engine. */
export interface VaultAdapter {
  readonly configDir: string;
  list(): Promise<LocalEntry[]>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  /** Atomically replaces an existing file from its current text. */
  processText(path: string, fn: (current: string) => string): Promise<void>;
  createFolder(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  /** Registers directly with the vault; the returned function offrefs every registration. */
  onChange(cb: (change: LocalChange) => void): () => void;
}
