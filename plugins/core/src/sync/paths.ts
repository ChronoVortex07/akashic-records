import { nameKey, validateName } from '@akashic-records/sync-shared';

export type PathClassification = 'note' | 'folder' | 'excluded' | 'not-synced';

const ROOT_EXCLUSIONS = new Set(['.trash', 'Akashic Records backups']);

function isAtOrBelow(path: string, root: string): boolean {
  return root !== '' && (path === root || path.startsWith(`${root}/`));
}

function segments(path: string): string[] | null {
  if (path === '') return [];
  if (path.startsWith('/') || path.endsWith('/')) return null;
  const parts = path.split('/');
  return parts.every((part) => validateName(part) === null) ? parts : null;
}

/** Classifies a vault-relative path without normalising or rewriting the user's path. */
export function classify(path: string, configDir: string): PathClassification {
  if (isAtOrBelow(path, configDir)) return 'excluded';
  const root = path.split('/', 1)[0];
  if (root !== undefined && ROOT_EXCLUSIONS.has(root)) return 'excluded';

  const parts = segments(path);
  if (parts === null) return 'not-synced';
  if (parts.length === 0) return 'folder';

  const name = parts.at(-1);
  if (name?.toLowerCase().endsWith('.md')) return 'note';

  // With only a path (rather than a LocalEntry), a terminal extension is the
  // available file signal. The adapter's kind remains authoritative to callers.
  return name?.includes('.') ? 'not-synced' : 'folder';
}

/** Joins one validated name to a validated vault-relative parent path. */
export function childPath(parentPath: string, name: string): string | null {
  if (validateName(name) !== null) return null;
  const parent = segments(parentPath);
  if (parent === null) return null;
  return parent.length === 0 ? name : `${parentPath}/${name}`;
}

function pathKey(path: string): string {
  return JSON.stringify(path.split('/').map((segment) => nameKey(segment)));
}

/** A one-to-one node-id/local-path index using server-compatible name equality. */
export class PathIndex {
  private readonly pathsById = new Map<string, string>();
  private readonly idsByPath = new Map<string, string>();

  constructor(entries: Iterable<readonly [nodeId: string, path: string]> = []) {
    for (const [nodeId, path] of entries) this.set(nodeId, path);
  }

  set(nodeId: string, path: string): void {
    this.delete(nodeId);
    const key = pathKey(path);
    const displacedId = this.idsByPath.get(key);
    if (displacedId !== undefined) this.pathsById.delete(displacedId);
    this.pathsById.set(nodeId, path);
    this.idsByPath.set(key, nodeId);
  }

  delete(nodeId: string): void {
    const path = this.pathsById.get(nodeId);
    if (path === undefined) return;
    this.pathsById.delete(nodeId);
    this.idsByPath.delete(pathKey(path));
  }

  byId(nodeId: string): string | null {
    return this.pathsById.get(nodeId) ?? null;
  }

  byPath(path: string): string | null {
    return this.idsByPath.get(pathKey(path)) ?? null;
  }
}
