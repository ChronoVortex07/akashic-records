import { nameKey, validateName } from '@akashic-records/sync-shared';

import { isAlwaysLocal, pathKey } from './paths';
import type { RootRecord } from './registry';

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

  constructor(
    records: readonly RootRecord[],
    localItems: LocalItemsByRoot,
    private readonly configDir: string,
  ) {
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
    if (vaultParts === null) return null;

    for (const placement of this.byDepth) {
      const { record, parts } = placement;
      if (record.kind === 'file') {
        if (!sameParts(vaultParts, parts)) continue;
        if (placement.localItems.some((item) => sameParts([record.name], item))) return null;
        return { rootId: record.rootId, rel: record.name };
      }
      if (!hasPrefix(vaultParts, parts)) continue;
      const relParts = vaultParts.slice(parts.length);
      if (placement.localItems.some((item) => hasPrefix(relParts, item))) return null;
      return { rootId: record.rootId, rel: relParts.join('/') };
    }
    return null;
  }

  toVault(rootId: string, rel: string): string {
    const placement = this.byRootId.get(rootId);
    if (placement === undefined) throw new Error(`Unknown root id: ${rootId}`);
    const relParts = checkedPath(rel, placement.record.kind === 'folder');
    if (placement.record.kind === 'file') {
      if (relParts.length !== 1 || nameKey(relParts[0]!) !== nameKey(placement.record.name)) {
        throw new Error('A file root path must be its root name');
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

  tops(): string[] {
    return [...this.byRootId.values()]
      .map(({ record }) => record.path)
      .sort((left, right) => left.localeCompare(right));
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
