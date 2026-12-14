import { nameKey, validateName } from '@akashic-records/sync-shared';

import { removalSegments } from './adapter';
import { isAlwaysLocal, pathKey } from './paths';
import type { PendingLocalItem, RootRecord } from './registry';

export interface ResolvedPlacement {
  rootId: string;
  rel: string;
}

export type LocalItemsByRoot = ReadonlyMap<string, readonly string[]>;

interface IndexedPlacement {
  record: RootRecord;
  parts: string[];
  localItems: string[][];
}

/** Pure, case-folded mapping between vault paths and held roots. */
export class PlacementIndex {
  private readonly byRootId = new Map<string, IndexedPlacement>();
  private readonly byDepth: IndexedPlacement[];
  private readonly localPaths: string[][];
  private readonly includes: Array<{ rootId: string; parts: string[] }>;
  private readonly includePaths: string[][];

  constructor(
    records: readonly RootRecord[],
    localItems: LocalItemsByRoot,
    private readonly configDir: string,
    localPaths: readonly string[] = [],
    private readonly fileNode: (rootId: string) => { id: string; path: string } | null = () => null,
    pendingItems: readonly PendingLocalItem[] = [],
    includePaths: readonly string[] = [],
    readonly foreign: (path: string, candidate?: RootRecord) => boolean = () => false,
  ) {
    this.localPaths = localPaths.map((path) => checkedPath(path, true));
    this.includePaths = includePaths.map((path) => checkedPath(path, false));
    this.includes = pendingItems.filter((item) => item.including).flatMap((item) => {
      const root = records.find((root) => root.rootId === item.rootId);
      return root === undefined ? [] : [{ rootId: item.rootId,
        parts: [...checkedPath(root.path, true), ...checkedPath(item.rel, false)] }];
    });
    const occupied = new Set<string>();
    const indexed: IndexedPlacement[] = [];
    for (const record of records) {
      if (this.byRootId.has(record.rootId)) throw new Error(`Duplicate root id: ${record.rootId}`);
      const parts = checkedPath(record.path, record.kind === 'folder');
      if (record.kind === 'file' && parts.length === 0) throw new Error('A file root must have a placement path');
      const key = pathKey(record.path);
      if (occupied.has(key)) throw new Error('Two roots cannot have the same placement');
      occupied.add(key);
      const itemParts = [...(localItems.get(record.rootId) ?? [])].map((rel) => checkedPath(rel, true));
      const placement = { record, parts, localItems: itemParts };
      this.byRootId.set(record.rootId, placement);
      indexed.push(placement);
    }
    this.byDepth = indexed.sort((left, right) => right.parts.length - left.parts.length ||
      left.record.rootId.localeCompare(right.record.rootId));
  }

  resolve(vaultPath: string): ResolvedPlacement | null {
    if (isAlwaysLocal(vaultPath, this.configDir)) return null;
    const vaultParts = pathParts(vaultPath, true);
    return vaultParts === null ? null : this.resolveParts(vaultParts);
  }

  /** Physical listings and removal may encounter names that cannot be synced. */
  physicalDescendant(rootId: string, rel: string, removing = false): string | null {
    const placement = this.byRootId.get(rootId);
    if (!rel || placement?.record.kind !== 'folder') return null;
    const path = placement.record.path ? `${placement.record.path}/${rel}` : rel;
    let parts: string[];
    try {
      parts = removalSegments(path, this.configDir);
    } catch {
      return null;
    }
    // A file placement resolves only at its top, even if it became a directory on disk.
    for (let end = placement.parts.length; end <= parts.length; end++) {
      const prefix = parts.slice(0, end);
      if (isAlwaysLocal(prefix.join('/'), this.configDir) || this.resolveParts(prefix)?.rootId !== rootId) return null;
    }
    return removing && this.hasBoundary(parts) ? null : path;
  }

  private resolveParts(vaultParts: string[]): ResolvedPlacement | null {
    for (const placement of this.byDepth) {
      const { record, parts } = placement;
      if (!hasPrefix(vaultParts, parts)) continue;
      if (this.foreign(vaultParts.join('/'), record)) return null;
      if (this.includePaths.some((path) => hasPrefix(vaultParts, path) &&
        !this.includes.some((item) => item.rootId === record.rootId && sameParts(item.parts, path)))) return null;
      if (this.includes.some((item) => hasPrefix(vaultParts, item.parts) && item.rootId !== record.rootId)) return null;
      // A deliberately held placement can reclaim its own top; reservations
      // within it still exclude local descendants from a containing root.
      if (this.localPaths.some((item) => item.length > parts.length && hasPrefix(vaultParts, item) &&
        !this.includes.some((including) => including.rootId === record.rootId && sameParts(including.parts, item)))) return null;
      if (record.kind === 'file') {
        if (!sameParts(vaultParts, parts)) continue;
        const rel = this.fileNode(record.rootId)?.path ?? parts.at(-1)!;
        if (placement.localItems.some((item) => sameParts([rel], item))) return null;
        return { rootId: record.rootId, rel };
      }
      if (!hasPrefix(vaultParts, parts)) continue;
      const relParts = vaultParts.slice(parts.length);
      if (placement.localItems.some((item) => hasPrefix(relParts, item))) return null;
      return { rootId: record.rootId, rel: relParts.join('/') };
    }
    return null;
  }

  localItemAt(vaultPath: string): ResolvedPlacement | null {
    if (isAlwaysLocal(vaultPath, this.configDir)) return null;
    const parts = pathParts(vaultPath, false);
    if (parts === null) return null;
    for (const placement of this.byDepth) {
      if (!hasPrefix(parts, placement.parts)) continue;
      if (placement.record.kind !== 'folder') return null;
      const item = placement.localItems.find((rel) => rel.length > 0 &&
        pathKey([...placement.parts, ...rel].join('/')) === pathKey(vaultPath));
      return item === undefined ? null : { rootId: placement.record.rootId, rel: item.join('/') };
    }
    return null;
  }

  toVault(rootId: string, rel: string): string {
    const placement = this.byRootId.get(rootId);
    if (placement === undefined) throw new Error(`Unknown root id: ${rootId}`);
    const relParts = checkedPath(rel, placement.record.kind === 'folder');
    if (placement.record.kind === 'file') {
      const nodePath = this.fileNode(rootId)?.path ?? placement.parts.at(-1)!;
      if (relParts.length !== 1 || nameKey(relParts[0]!) !== nameKey(nodePath)) {
        throw new Error('A file root path must identify its single node');
      }
      return placement.record.path;
    }
    if (placement.record.path === '') return rel;
    return rel === '' ? placement.record.path : `${placement.record.path}/${rel}`;
  }

  rootName(rootId: string): string {
    const placement = this.byRootId.get(rootId);
    if (placement === undefined) throw new Error(`Unknown root id: ${rootId}`);
    return placement.record.name;
  }

  root(rootId: string): RootRecord | null {
    return this.byRootId.get(rootId)?.record ?? null;
  }

  mountAt(parentRootId: string, vaultPath: string): RootRecord | null {
    return this.byDepth.find(({ record }) => record.mount?.parentRootId === parentRootId &&
      pathKey(record.path) === pathKey(vaultPath))?.record ?? null;
  }

  tops(): string[] {
    return [...this.byRootId.values()]
      .map(({ record }) => record.path)
      .sort((left, right) => left.localeCompare(right));
  }

  hasBoundariesWithin(path: string): boolean {
    return this.hasBoundary(checkedPath(path, true));
  }

  private hasBoundary(prefix: string[]): boolean {
    return this.includes.some((item) => hasPrefix(item.parts, prefix)) ||
      this.localPaths.some((item) => hasPrefix(item, prefix)) || this.byDepth.some((placement) =>
      hasPrefix(placement.parts, prefix) || placement.localItems.some((item) =>
        hasPrefix(placement.record.kind === 'file' ? placement.parts : [...placement.parts, ...item], prefix)));
  }
}

function checkedPath(path: string, allowEmpty: boolean): string[] {
  const parts = pathParts(path, allowEmpty);
  if (parts === null) throw new Error(`Invalid vault-relative path: ${path}`);
  return parts;
}

function pathParts(path: string, allowEmpty: boolean): string[] | null {
  if (path === '') return allowEmpty ? [] : null;
  if (path.startsWith('/') || path.endsWith('/')) return null;
  const parts = path.split('/');
  return parts.every((part) => validateName(part) === null) ? parts : null;
}

function hasPrefix(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) =>
    nameKey(part) === nameKey(path[index] ?? ''));
}

function sameParts(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && hasPrefix(left, right);
}
