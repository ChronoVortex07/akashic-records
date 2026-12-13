import { nameKey, validateName } from '@akashic-records/sync-shared';

import { removalSegments, type RawVaultAdapter, type VaultAdapter } from './adapter';
import type { PluginDeleteReceipts } from './changeRouter';
import { sha256Bytes } from './hash';
import { isAlwaysLocal } from './paths';
import type { Registry, RootRecord, SurvivorMove } from './registry';
import type { LocalNode } from './store';

export interface SweepInput {
  adapter: VaultAdapter;
  record: RootRecord;
  current: () => Promise<RootRecord | null>;
  protectedPaths: readonly string[];
  tracked: readonly LocalNode[];
  createdFolders: readonly string[];
  receipts: PluginDeleteReceipts;
  hostError: (error: unknown) => void;
}

export function containsPath(parent: string, path: string): boolean {
  const key = nameKey(path), prefix = nameKey(parent);
  return !prefix || key === prefix || key.startsWith(`${prefix}/`);
}

export function containedRoots(lost: RootRecord, records: readonly RootRecord[]): RootRecord[] {
  return lost.kind === 'file' ? [] : records.filter((root) => root.rootId !== lost.rootId &&
    containsPath(lost.path, root.path) && nameKey(lost.path) !== nameKey(root.path));
}

/** The journal keeps the original snapshot. Only an exact, verified move carries a lost child. */
export function cleanupTarget(record: RootRecord, moves: readonly SurvivorMove[]): RootRecord {
  const move = moves.find(({ from }) => record.path.startsWith(`${from}/`));
  return move ? { ...record, path: move.to + record.path.slice(move.from.length) } : record;
}

export function samePlacement(record: RootRecord, current?: RootRecord | null): boolean {
  return current?.rootId === record.rootId && current.storeName === record.storeName &&
    current.kind === record.kind && current.path === record.path && !current.pendingPlacement && !record.pendingPlacement;
}

function overlaps(paths: readonly string[], path: string): boolean {
  return paths.some((other) => containsPath(other, path) || containsPath(path, other));
}

async function empty(adapter: VaultAdapter, path: string): Promise<boolean> {
  const { files, folders } = await adapter.listPath(path);
  return !files.length && !folders.length;
}

async function removeEntry(adapter: Pick<RawVaultAdapter, 'removePermanent'>, receipts: PluginDeleteReceipts,
  protectedPaths: readonly string[], path: string, kind: RootRecord['kind'], check?: () => boolean): Promise<void> {
  await receipts.perform(path, () => adapter.removePermanent(path, kind, () => {
    if (overlaps(protectedPaths, path) || check?.() === false) throw new Error('Cleanup boundary changed');
  }));
}

/** Check spelling and uniqueness component by component, including on case-insensitive disks. */
export async function exactKind(adapter: VaultAdapter, path: string): Promise<RootRecord['kind'] | null> {
  let parent = '';
  for (const part of removalSegments(path, adapter.configDir)) {
    const child = parent ? `${parent}/${part}` : part;
    const { files, folders } = await adapter.listPath(parent);
    const matches = [...files, ...folders].filter((entry) => nameKey(entry) === nameKey(child));
    if (!matches.length && !await adapter.pathExists(path)) return null;
    if (matches.length !== 1 || matches[0] !== child || (child !== path && !folders.includes(child))) {
      throw new Error('Ambiguous placement');
    }
    if (child === path) return folders.includes(child) ? 'folder' : 'file';
    parent = child;
  }
  throw new Error('Invalid placement');
}

/** The caller serializes this walk with placement publication. Re-read its proof after disk waits. */
export async function sweepPlacement(input: SweepInput): Promise<{ gone: boolean; protectedPaths: string[] }> {
  const { adapter, protectedPaths, receipts, current } = input;
  const record = { ...input.record }, top = record.path;
  const initial = await current();
  const missing = !initial && !record.pendingPlacement;
  let invalid = false;
  const report = () => input.hostError(new Error(`Unverified cleanup placement: ${record.rootId}`));
  const verify = async (): Promise<boolean> => {
    if (!invalid && (missing ? await current() === null : samePlacement(record, await current()))) return true;
    if (!invalid) report();
    invalid = true;
    return false;
  };
  const remove = async (path: string, kind: RootRecord['kind'], check?: () => boolean) => {
    if (overlaps(protectedPaths, path) || (kind === 'folder' && !await empty(adapter, path))) return;
    if (await verify() && !overlaps(protectedPaths, path)) {
      await removeEntry(adapter, receipts, protectedPaths, path, kind, check);
    }
  };
  const walk = async (path: string, kind: RootRecord['kind']): Promise<void> => {
    if (invalid || protectedPaths.some((other) => containsPath(other, path))) return;
    if (kind === 'folder') {
      const { files, folders } = await adapter.listPath(path);
      if (!await verify()) return;
      const seen = new Set<string>();
      for (const child of [...files, ...folders]) {
        removalSegments(child, adapter.configDir);
        const key = nameKey(child);
        if (!child.startsWith(`${path}/`) || child.lastIndexOf('/') !== path.length || seen.has(key)) {
          throw new Error('Invalid cleanup child');
        }
        seen.add(key);
      }
      for (const file of files) await walk(file, 'file');
      for (const folder of folders) await walk(folder, 'folder');
    }
    if (!invalid) await remove(path, kind);
  };

  let gone = false;
  if (!top || !samePlacement(record, initial)) {
    report();
    // Conflicting identities or outstanding moves give no authority over either location.
    // Without a registry row require an independent content match at a tracked address.
    if (missing || samePlacement(record, initial)) {
      const safe = (path: string) => path.split('/').every((part) => validateName(part) === null) &&
        !isAlwaysLocal(path, adapter.configDir) && !overlaps(protectedPaths, path);
      for (const node of input.tracked) {
        const path = record.kind === 'file' ? top : top ? `${top}/${node.path}` : node.path;
        if (node.kind === 'folder' || node.mount || !safe(path)) continue;
        if (!missing) await remove(path, 'file');
        else if (node.syncedSha256 && await adapter.pathExists(path)) {
          const revision = adapter.fileRevision(path);
          if (revision !== null && await sha256Bytes(await adapter.readBinary(path)) === node.syncedSha256) {
            await remove(path, 'file', () => adapter.fileRevision(path) === revision);
          }
        }
      }
      for (const path of [...input.createdFolders].sort((a, b) => b.length - a.length)) {
        if (record.kind === 'folder' && (!top || path === top || path.startsWith(`${top}/`)) &&
          safe(path) && await adapter.pathExists(path)) await remove(path, 'folder');
      }
    }
  } else if (!protectedPaths.some((other) => containsPath(other, top))) {
    const kind = await exactKind(adapter, top);
    if (kind && kind !== record.kind) throw new Error('Unexpected placement kind');
    if (kind && await verify()) await walk(top, kind);
    gone = !invalid && await exactKind(adapter, top) === null && await verify() && !overlaps(protectedPaths, top);
  }
  return { gone, protectedPaths: [...protectedPaths] };
}

export async function prunePlacementParents(adapter: VaultAdapter, registry: Registry, path: string,
  protectedPaths: readonly string[], receipts: PluginDeleteReceipts): Promise<void> {
  if (!path) return;
  const parts = removalSegments(path, adapter.configDir);
  while (parts.length > 1) {
    parts.pop();
    const parent = parts.join('/');
    if (overlaps(protectedPaths, parent) || !(await registry.createdFolders()).includes(parent) ||
      !await empty(adapter, parent) || !(await registry.createdFolders()).includes(parent) ||
      overlaps(protectedPaths, parent)) return;
    await removeEntry(adapter, receipts, protectedPaths, parent, 'folder');
    await registry.setCreatedFolder(parent, false);
  }
}
