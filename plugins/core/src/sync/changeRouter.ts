import { nameKey } from '@akashic-records/sync-shared';

import type { LocalChange } from './adapter';
import { pathKey } from './paths';
import type { PlacementIndex } from './placements';

export type Routed =
  | { type: 'root'; rootId: string; change: LocalChange }
  | { type: 'into'; rootId: string; change: LocalChange }
  | { type: 'placement'; rootId: string; from: string; to: string }
  | { type: 'moveBack'; from: string; to: string; rootName: string }
  | { type: 'topDeleted'; rootId: string; mounted: boolean }
  | { type: 'local' };

/** Vault-path receipts are consumed before any root-top deletion classification. */
export class PluginDeleteReceipts {
  private readonly pending = new Set<{ path: string }>();

  /** Only the existing trash and placeholder operations expect delayed path-based echoes. */
  async perform(path: string, action: () => Promise<void>, delayed = false): Promise<void> {
    // Permanent removals identify their own echoes. A path receipt would cover verification too.
    if (!delayed) return action();
    const receipt = { path: pathKey(path) };
    this.pending.add(receipt);
    try {
      await action();
    } catch (error) {
      this.pending.delete(receipt);
      throw error;
    }
  }

  consume(change: LocalChange): boolean {
    if (change.type !== 'delete') return false;
    if (change.permanentDeleteEcho) return true;
    const receipt = [...this.pending].find(({ path }) => path === pathKey(change.path));
    return receipt !== undefined && this.pending.delete(receipt);
  }
}

/** Instance-scoped receipts for rename events caused by executing a move-back route. */
export class MoveBackReceipts {
  private readonly expected = new Map<string, number>();
  private descendantRename: DescendantRename | null = null;
  private deletedSubtree: string[] | null = null;

  record(from: string, to: string): void {
    const key = receiptKey(from, to);
    this.expected.set(key, (this.expected.get(key) ?? 0) + 1);
  }

  consume(from: string, to: string): boolean {
    const key = receiptKey(from, to);
    const count = this.expected.get(key) ?? 0;
    if (count === 0) return false;
    if (count === 1) this.expected.delete(key);
    else this.expected.set(key, count - 1);
    return true;
  }

  /** Ignores the rest of one synchronous Obsidian folder-rename event sequence. */
  consumeDescendant(change: LocalChange): boolean {
    const suppression = this.descendantRename;
    if (suppression === null) return false;
    if (change.type === 'rename' && isDescendantRename(change, suppression)) return true;
    this.descendantRename = null;
    return false;
  }

  suppressDescendants(from: string, to: string): void {
    // One prefix pair bounds memory independently of the number of descendants.
    // Obsidian emits one folder's descendants contiguously; the next unrelated
    // event clears this record before it is classified.
    this.descendantRename = { from: from.split('/'), to: to.split('/') };
  }

  /** A delete covering a mount stands for its whole subtree; the engine drops the rest of its batch. */
  suppressDeletedSubtree(path: string): void {
    this.deletedSubtree = path.split('/');
  }

  consumeDeletedDescendant(change: LocalChange): boolean {
    const top = this.deletedSubtree;
    if (change.type === 'delete' && top !== null) {
      const path = change.path.split('/');
      if (path.length > top.length && hasPrefix(path, top)) return true;
    }
    this.deletedSubtree = null;
    return false;
  }
}

interface DescendantRename {
  from: string[];
  to: string[];
}

/** Classifies a vault-wide change before any root-specific runtime can observe it. */
export function routeChange(
  change: LocalChange,
  index: PlacementIndex,
  receipts: MoveBackReceipts,
): Routed[] {
  if (receipts.consumeDeletedDescendant(change)) return [{ type: 'local' }];
  if (receipts.consumeDescendant(change)) return [{ type: 'local' }];
  if (change.type === 'rename' && receipts.consume(change.oldPath, change.path)) {
    if (change.kind === 'folder') receipts.suppressDescendants(change.oldPath, change.path);
    return [{ type: 'local' }];
  }
  // A foreign top is not an import source or a move-back destination.
  if (index.foreign(change.path) || change.type === 'rename' && index.foreign(change.oldPath)) {
    return [{ type: 'local' }];
  }

  const exactTop = placementAt(index, change.type === 'rename' ? change.oldPath : change.path);
  if (change.type === 'delete') {
    const path = change.path.split('/');
    const mounted = index.tops().flatMap((top) => {
      const record = index.root(index.resolve(top)?.rootId ?? '');
      return record?.mount !== undefined && hasPrefix(top.split('/'), path) ? [{ top, record }] : [];
    });
    if (mounted.length > 0) {
      receipts.suppressDeletedSubtree(change.path);
      let routed: Routed;
      const exact = exactTop === null ? null : index.root(exactTop.rootId);
      if (exact?.mount !== undefined) {
        const parent = index.root(exact.mount.parentRootId);
        if (parent === null) return [{ type: 'local' }];
        const relative = parent.path === '' ? change.path : change.path.slice(parent.path.length + 1);
        routed = { type: 'root', rootId: parent.rootId, change: { ...change, path: relative } };
      } else if (exactTop !== null) {
        routed = { type: 'topDeleted', rootId: exactTop.rootId, mounted: false };
      } else {
        routed = routeSimple(change, index, exactTop)[0]!;
      }
      return [routed, ...mounted.map(({ record }) => ({
        type: 'topDeleted' as const, rootId: record.rootId, mounted: true,
      }))];
    }
    if (exactTop !== null) return [{ type: 'topDeleted', rootId: exactTop.rootId, mounted: false }];
  }
  if (change.type !== 'rename') return routeSimple(change, index, exactTop);

  let routes: Routed[];
  const mounted = exactTop === null ? undefined : index.root(exactTop.rootId)?.mount;
  if (exactTop !== null && mounted !== undefined) {
    const parent = index.root(mounted.parentRootId);
    const destination = index.resolve(change.path);
    if (parent === null || destination?.rootId !== parent.rootId && destination?.rootId !== exactTop.rootId) {
      routes = [{ type: 'moveBack', from: change.path, to: change.oldPath, rootName: index.rootName(exactTop.rootId) }];
    } else {
      const relative = (path: string): string => parent.path === '' ? path : path.slice(parent.path.length + 1);
      routes = [{ type: 'root', rootId: parent.rootId,
        change: { ...change, oldPath: relative(change.oldPath), path: relative(change.path) } }];
    }
  } else if (exactTop !== null) {
    routes = [{
      type: 'placement',
      rootId: exactTop.rootId,
      from: exactTop.path,
      to: change.path,
    }];
    if (change.kind === 'folder') routes.push(...movedDescendantPlacements(change.oldPath, change.path, index));
  } else {
    const base = routeRename(change, index);
    if (change.kind !== 'folder' || base.type === 'moveBack') {
      routes = [base];
    } else {
      const placements = movedDescendantPlacements(change.oldPath, change.path, index);
      routes = placements.length === 0
        ? [base]
        : base.type === 'local' ? placements : [...placements, base];
    }
  }
  if (change.kind === 'folder') receipts.suppressDescendants(change.oldPath, change.path);
  return routes;
}

function routeSimple(
  change: Exclude<LocalChange, { type: 'rename' }>,
  index: PlacementIndex,
  top: PlacementTop | null,
): Routed[] {
  const destination = index.resolve(change.path);
  if (destination === null || top !== null && destination.rel === '') return [{ type: 'local' }];
  return [{
    type: 'root',
    rootId: destination.rootId,
    change: { ...change, path: destination.rel },
  }];
}

function routeRename(change: Extract<LocalChange, { type: 'rename' }>, index: PlacementIndex): Routed {
  const source = index.resolve(change.oldPath);
  const destination = index.resolve(change.path);
  if (source === null && destination === null) return { type: 'local' };
  if (source === null) {
    if (index.root(destination!.rootId)?.mount !== undefined) return {
      type: 'moveBack', from: change.path, to: change.oldPath, rootName: index.rootName(destination!.rootId),
    };
    return {
      type: 'into',
      rootId: destination!.rootId,
      change: { type: 'create', path: destination!.rel, kind: change.kind },
    };
  }
  if (destination === null || destination.rootId !== source.rootId) {
    return {
      type: 'moveBack',
      from: change.path,
      to: change.oldPath,
      rootName: index.rootName(source.rootId),
    };
  }
  return {
    type: 'root',
    rootId: source.rootId,
    change: {
      type: 'rename',
      oldPath: source.rel,
      path: destination.rel,
      kind: change.kind,
    },
  };
}

interface PlacementTop {
  rootId: string;
  path: string;
}

function placementAt(index: PlacementIndex, path: string): PlacementTop | null {
  const key = pathKey(path);
  for (const top of index.tops()) {
    if (pathKey(top) !== key) continue;
    const placement = index.resolve(top);
    if (placement !== null) return { rootId: placement.rootId, path: top };
  }
  return null;
}

function movedDescendantPlacements(from: string, to: string, index: PlacementIndex): Routed[] {
  const fromParts = from.split('/');
  const toParts = to.split('/');
  const routes: Routed[] = [];
  for (const top of index.tops()) {
    const topParts = top.split('/');
    if (topParts.length <= fromParts.length || !hasPrefix(topParts, fromParts)) continue;
    const placement = index.resolve(top);
    if (placement === null) continue;
    if (index.root(placement.rootId)?.mount !== undefined) continue;
    routes.push({
      type: 'placement',
      rootId: placement.rootId,
      from: top,
      to: [...toParts, ...topParts.slice(fromParts.length)].join('/'),
    });
  }
  return routes;
}

function hasPrefix(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.every((part, offset) => nameKey(part) === nameKey(path[offset] ?? ''));
}

function isDescendantRename(
  change: Extract<LocalChange, { type: 'rename' }>,
  suppression: DescendantRename,
): boolean {
  const from = change.oldPath.split('/');
  const to = change.path.split('/');
  if (from.length <= suppression.from.length || to.length <= suppression.to.length) return false;
  if (!hasPrefix(from, suppression.from) || !hasPrefix(to, suppression.to)) return false;
  const fromSuffix = from.slice(suppression.from.length);
  const toSuffix = to.slice(suppression.to.length);
  return fromSuffix.length === toSuffix.length && hasPrefix(fromSuffix, toSuffix);
}

function receiptKey(from: string, to: string): string {
  return `${pathKey(from)}\n${pathKey(to)}`;
}
