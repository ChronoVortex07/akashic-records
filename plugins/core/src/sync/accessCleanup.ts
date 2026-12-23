import { nameKey, validateName } from '@akashic-records/sync-shared';

import { physicalKind, removalSegments, type LocalChange, type RawVaultAdapter, type VaultAdapter } from './adapter';
import type { ByteBudget } from './byteBudget';
import type { PluginDeleteReceipts } from './changeRouter';
import { sha256Bytes } from './hash';
import { isAlwaysLocal } from './paths';
import type { CancelUnusedSeal, CleanupReason, Registry, RootRecord } from './registry';
import type { FileState, LocalNode } from './store';

// Resolve the whole missing component, regardless of which kick or account row arrived first.
export function lossGroup(trigger: RootRecord, reason: Exclude<CleanupReason, 'stop'>, records: readonly RootRecord[],
  visible: ReadonlyMap<string, Pick<RootRecord, 'role'>>) {
  const missing = records.filter((root) => root.state !== 'setting-up' && !visible.has(root.rootId) &&
    (root.role === 'owner') === (trigger.role === 'owner'));
  const byId = new Map(missing.map((root) => [root.rootId, root]));
  const folders = missing.filter((root) => root.kind === 'folder' && root.path)
    .sort((a, b) => b.path.length - a.path.length);
  const leadOf = (root: RootRecord) => {
    const seen = new Set<string>();
    while (true) {
      if (seen.has(root.rootId)) throw new Error('Cyclic cleanup group');
      seen.add(root.rootId);
      const parent = byId.get(root.mount?.parentRootId ?? '') ?? byId.get(root.leadRootId ?? '')
        ?? folders.find((other) => other.path.length < root.path.length && containsPath(other.path, root.path));
      if (!parent) return root;
      root = parent;
    }
  };
  const lead = leadOf(trigger);
  const roots = missing.filter((root) => leadOf(root).rootId === lead.rootId);
  const parent = lead.mount && visible.get(lead.mount.parentRootId);
  if ((parent ?? lead).role === 'owner') reason = 'owner-trash';
  else if (parent) reason = 'remote-delete';
  return { lead, roots, reason };
}

export interface SweepInput {
  adapter: RawVaultAdapter;
  signal?: AbortSignal;
  /** A successful claim is good for this call only. On restart only absence can be checked. */
  sealed?: boolean;
  sealTop?: () => Promise<void | CancelUnusedSeal>;
  placeholders?: ReadonlySet<string>;
  ownerTrash?: {
    pending: ReadonlyMap<string, LocalNode>;
    /** Return the verified file revision for Obsidian trash, or null to defer. */
    prepare(node: LocalNode, path: string, revision: number, verify: () => Promise<boolean>): Promise<number | null>;
  };
  record: RootRecord;
  current: () => Promise<RootRecord | null>;
  /** Revocation and Leave cover every owned file path in the frozen tree. */
  revoked?: boolean;
  /** Synchronous veto for changes during adapter verification. */
  stillCurrent?: (path: string) => boolean;
  /** Only a located placement can prune empty folders. For partial remote
   * deletes and unlocated neighbours, keep the tree's one-shot checks. */
  partial?: {
    located(): boolean;
    unlocated(): boolean;
    removeFiles(authorize: (path: string, node: LocalNode) => Promise<(() => boolean) | null>): Promise<void>;
  };
  protectedPaths: readonly string[];
  /** Never enter a returned source. Its absence still permits removing an empty parent. */
  vacated?: readonly string[];
  tracked: readonly LocalNode[];
  fileStates?: ReadonlyMap<string, FileState>;
  pendingNoteUploads?: ReadonlySet<string>;
  createdFolders: Registry['createdFolders'];
  byteBudget: ByteBudget;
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

function sameAddress(record: RootRecord, current?: RootRecord | null): current is RootRecord {
  return current?.rootId === record.rootId && current.storeName === record.storeName &&
    current.kind === record.kind && current.path === record.path;
}

export function samePlacement(record: RootRecord, current?: RootRecord | null, pendingId?: string): boolean {
  return sameAddress(record, current) && current.pendingPlacement?.intentId === pendingId &&
    record.pendingPlacement?.intentId === pendingId;
}

/** A reconciliation read can rotate the ID of the publication a loss cleanup
 * captured. Accept it only for the same completed local destination. */
export function sameCleanupDestination(record: RootRecord, current: RootRecord | null | undefined, reason: CleanupReason): boolean {
  const pending = current?.pendingPlacement;
  return sameAddress(record, current) && (!pending || pending.path === record.path &&
    (pending.intentId === record.pendingPlacement?.intentId ||
      (reason === 'removed' || reason === 'left') && (current.physicalPath ?? current.path) === record.path));
}

export function overlaps(paths: readonly string[], path: string): boolean {
  return paths.some((other) => containsPath(other, path) || containsPath(path, other));
}

/** Reserve both endpoints of outstanding placement work. Never infer a new
 * placement from a sequence of events, which may arrive late or out of order. */
export function placementRenames(placements: readonly string[], changes: Iterable<LocalChange>): string[] {
  const protectedPaths = new Set<string>();
  for (const change of changes) {
    if (change.type !== 'rename' || change.oldPath === change.path) continue;
    if (placements.some((path) => containsPath(change.oldPath, path))) {
      protectedPaths.add(change.oldPath).add(change.path);
    }
  }
  return [...protectedPaths];
}

async function empty(adapter: VaultAdapter, path: string): Promise<boolean> {
  const { files, folders } = await adapter.listPath(path);
  return !files.length && !folders.length;
}

async function removeEntry(adapter: Pick<RawVaultAdapter, 'removePermanent'>, receipts: PluginDeleteReceipts,
  protectedPaths: readonly string[], path: string, kind: RootRecord['kind'], check?: () => boolean, signal?: AbortSignal,
  beforeDelete?: () => Promise<() => void>): Promise<void> {
  await receipts.perform(path, () => adapter.removePermanent(path, kind, {
    beforeDelete,
    verify() {
      signal?.throwIfAborted();
      if (overlaps(protectedPaths, path) || check?.() === false) throw new Error('Cleanup boundary changed');
    },
  }));
}

export function exactKind(adapter: VaultAdapter, path: string): Promise<RootRecord['kind'] | null> {
  return physicalKind({ list: (p) => adapter.listPath(p), exists: (p) => adapter.pathExists(p) },
    path, removalSegments(path, adapter.configDir));
}

/** Owner trash and remote item deletion still require proof outside the original placement. */
async function matchingRevision(input: SweepInput, path: string, node: LocalNode): Promise<number | null> {
  // A live editor save can update the disk hash before the server has
  // acknowledged the edit. Its local receipt alone cannot authorize removal.
  if (node.kind === 'note' && input.pendingNoteUploads?.has(node.id)) return null;
  // TreeSync may have advanced to V2 while V1 is still the last verified
  // download. Never mix sizes and digests between versions or nodes.
  const receipt = node.kind === 'file' ? input.fileStates?.get(node.id) : undefined;
  const synced = receipt?.status === 'synced' && receipt.versionId && receipt.sha256 ? receipt : undefined;
  if (!node.syncedSha256 && !synced) return null;
  const { adapter } = input;
  const revision = adapter.fileRevision(path);
  const stat = await adapter.stat(path, true);
  // The tree pairs an attachment's digest with contentSize. Its disk size
  // may still describe the placeholder that preceded the download.
  const size = node.kind === 'file' ? node.contentSize : node.size;
  if (revision === null || !stat || stat.size < 0 || !Number.isSafeInteger(stat.size) ||
    stat.size !== size && stat.size !== synced?.size ||
    adapter.fileRevision(path) !== revision) return null;
  // Never wait for a transfer while holding the placement queue.
  const release = input.byteBudget.tryRead(stat.size);
  if (!release) return null;
  try {
    const data = await adapter.readBinary(path);
    if (data.length !== stat.size) return null;
    const digest = await sha256Bytes(data);
    const matches = stat.size === size && digest === node.syncedSha256 ||
      stat.size === synced?.size && digest === synced.sha256;
    return matches && adapter.fileRevision(path) === revision ? revision : null;
  } finally { release(); }
}

/** The caller serializes this walk with placement publication. Re-read its proof after disk waits. */
export async function sweepPlacement(input: SweepInput): Promise<{
  gone: boolean; keptLocal?: boolean; trackedOnly?: boolean; protectedPaths: string[];
}> {
  const { adapter, protectedPaths, receipts, current } = input;
  const record = { ...input.record }, top = record.path;
  const vacated = (path: string) => input.vacated?.some((other) => containsPath(other, path));
  const initial = await current();
  const missing = !initial && !record.pendingPlacement;
  const fallback = !top || !samePlacement(record, initial);
  let invalid = false;
  let deferred = false;
  const report = () => input.hostError(new Error(`Unverified cleanup placement: ${record.rootId}`));
  const verify = async (): Promise<boolean> => {
    if (!invalid && (missing ? await current() === null : samePlacement(record, await current()))) return true;
    if (!invalid) report();
    invalid = true;
    return false;
  };
  // Restricted fallback and owner trash already operate on tracked items only.
  const sharedFolder = record.kind === 'folder' && !input.ownerTrash;
  const wholeFolder = !fallback && sharedFolder;
  const detached = () => sharedFolder && !input.partial?.located();
  let partial = false;
  const remove = async (path: string, kind: RootRecord['kind'], proof?: number | 'tracked') => {
    if (overlaps(protectedPaths, path) || (kind === 'folder' && !await empty(adapter, path))) return;
    if (!await verify() || overlaps(protectedPaths, path)) return;
    if (fallback && kind === 'folder' && !(await input.createdFolders()).includes(path)) return;
    // The unrestricted walk can lose its authority during adapter verification.
    let revision = typeof proof === 'number' ? proof : undefined;
    const allowed = () => {
      if (proof === 'tracked') return kind === 'file';
      if (fallback) return !detached() || kind === 'file' && revision !== undefined;
      return !detached() && (kind === 'folder' || !wholeFolder || !input.partial?.unlocated());
    };
    if (!allowed()) return;
    const check = () => allowed() && input.stillCurrent?.(path) !== false &&
      (revision === undefined || adapter.fileRevision(path) === revision);
    const stillOwned = async () => await verify() && !overlaps(protectedPaths, path) && check();
    const trash = kind === 'file' && input.ownerTrash;
    const placeholder = kind === 'file' && input.placeholders?.has(path);
    let emptyPlaceholder = false;
    const verified = async () => await stillOwned() && (!emptyPlaceholder || (await adapter.stat(path, true))?.size === 0);
    const loadedFile = () => check() && adapter.loadedKind(path) === 'file';
    if (trash || placeholder) {
      if (await exactKind(adapter, path) !== 'file') return;
      const initialRevision = adapter.fileRevision(path);
      if (initialRevision === null || !loadedFile()) { deferred = true; return; }
      if (placeholder) {
        const stat = await adapter.stat(path, true);
        if (!stat || !Number.isSafeInteger(stat.size) || stat.size < 0) { deferred = true; return; }
        emptyPlaceholder = stat.size === 0;
      }
      const pending = trash && trash.pending.get(path);
      const prepared = pending ? await trash.prepare(pending, path, initialRevision, stillOwned) : initialRevision;
      if (prepared === null) { deferred = true; return; }
      // processText invalidates the original proof. Finish physical verification
      // against the prepared revision before claiming the top.
      revision = prepared;
      if (await exactKind(adapter, path) !== 'file' || !await verified() || !loadedFile()) {
        deferred = true;
        return;
      }
    }
    input.signal?.throwIfAborted();
    const seal = path === top ? input.sealTop : undefined;
    let cancel: void | CancelUnusedSeal = undefined;
    let attempted = false;
    const start = () => { attempted = true; };
    const claim = async () => {
      cancel = await seal?.();
      if (!await verified() || placeholder && !loadedFile()) throw new Error('Cleanup boundary changed');
      input.signal?.throwIfAborted();
      return start;
    };
    try {
      if (!emptyPlaceholder && !trash) {
        await removeEntry(adapter, receipts, protectedPaths, path, kind, check, input.signal, seal && claim);
        return;
      }
      // Owner trash and placeholder retirement require a loaded file. A
      // write may have reached disk during the seal, ahead of its vault event.
      if (seal) {
        cancel = await seal();
        if (!await verified() || !loadedFile()) { deferred = true; return; }
      }
      input.signal?.throwIfAborted();
      await receipts.perform(path, () => {
        if (emptyPlaceholder) return adapter.deleteFile(path, {
          verify(stat) {
            input.signal?.throwIfAborted();
            if (stat?.size !== 0 || !loadedFile()) throw new Error('Cleanup boundary changed');
          },
          beforeDelete: async () => start,
        });
        start();
        return adapter.trash(path);
      }, true);
    } finally {
      if (!attempted) await cancel?.();
    }
  };
  // Owner trash has authority over tracked content only. Do not even
  // descend into unrelated folders that happen to share the placement.
  const owned = input.ownerTrash && new Map(input.tracked.filter((node) => !node.mount).map((node) =>
    [record.kind === 'file' ? top : `${top}/${node.path}`, node.kind === 'folder' ? 'folder' : 'file']));
  let keptLocal = false;
  const walk = async (path: string, kind: RootRecord['kind']): Promise<void> => {
    if (invalid || vacated(path) || protectedPaths.some((other) => containsPath(other, path))) return;
    if (owned && !(path === top && kind === 'folder') && owned.get(path) !== kind) {
      keptLocal = true;
      return;
    }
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
      if (!partial) for (const file of files) await walk(file, 'file');
      for (const folder of folders) await walk(folder, 'folder');
    }
    if (!invalid) await remove(path, kind);
  };

  const safe = (path: string) => path.split('/').every((part) => validateName(part) === null) &&
    !vacated(path) && !isAlwaysLocal(path, adapter.configDir) && !overlaps(protectedPaths, path);
  const removeTrackedPaths = async () => {
    for (const node of input.tracked) {
      if (node.kind === 'folder' || node.mount) continue;
      const path = record.kind === 'file' ? top : top ? `${top}/${node.path}` : node.path;
      if (!safe(path)) {
        if (input.revoked) deferred = true;
        continue;
      }
      if (input.revoked) {
        // Loss covers the file at this path even after an edit or an
        // interrupted per-file attempt. A folder here must stay untouched.
        if (await exactKind(adapter, path) === 'file') await remove(path, 'file', 'tracked');
        if (overlaps(protectedPaths, path)) deferred = true;
      } else if (!missing && !detached()) await remove(path, 'file');
      else {
        const revision = await matchingRevision(input, path, node);
        if (revision !== null) await remove(path, 'file', revision);
      }
    }
  };
  let trackedOnly = false;
  let gone = false;
  if (input.sealed) {
    // The removal may have failed, or a different occupant may have returned.
    // In either case even a tracked fallback would have to enter an ambiguous path.
    if (await exactKind(adapter, top)) return { gone, protectedPaths: [...protectedPaths, top] };
    return { gone: !fallback && await verify() && !overlaps(protectedPaths, top), protectedPaths: [...protectedPaths] };
  }
  if (fallback) {
    report();
    // Conflicting identities or outstanding moves give no authority over either location.
    if (missing || samePlacement(record, initial)) {
      await removeTrackedPaths();
      trackedOnly = !!input.revoked;
      // A retry may find different bytes after an interrupted owner write.
      // Skipping an unproven file must not retire the pending edit with its store.
      for (const path of input.ownerTrash?.pending.keys() ?? []) {
        if (!safe(path) || await adapter.pathExists(path)) deferred = true;
      }
      for (const path of (trackedOnly || detached() ? [] : await input.createdFolders()).sort((a, b) => b.length - a.length)) {
        if (record.kind === 'folder' && (!top || path === top || path.startsWith(`${top}/`)) &&
          safe(path) && await adapter.pathExists(path)) await remove(path, 'folder');
      }
    }
  } else if (!protectedPaths.some((other) => containsPath(other, top))) {
    const kind = await exactKind(adapter, top);
    if (kind && kind !== record.kind) throw new Error('Unexpected placement kind');
    if (!kind && !overlaps(protectedPaths, top) && await verify()) await input.sealTop?.();
    if (kind && await verify()) {
      if (input.revoked && detached()) {
        await removeTrackedPaths();
        trackedOnly = true;
      } else if (wholeFolder && input.partial && (detached() || input.partial.unlocated())) {
        partial = true;
        await input.partial.removeFiles(async (path, node) => {
          if (!path.startsWith(`${top}/`) || vacated(path) || overlaps(protectedPaths, path)) return null;
          if (await exactKind(adapter, path) === 'folder' || !await verify()) return null;
          const revision = detached() ? await matchingRevision(input, path, node) : undefined;
          if (revision === null) return null;
          const check = () => !input.signal?.aborted && !overlaps(protectedPaths, path) && input.stillCurrent?.(path) !== false &&
            (revision === undefined ? !detached() : adapter.fileRevision(path) === revision);
          return check() ? check : null;
        });
      }
      if (!trackedOnly && !detached()) await walk(top, kind);
    }
    gone = !invalid && await exactKind(adapter, top) === null && await verify() && !overlaps(protectedPaths, top);
  }
  if (keptLocal && !gone && !invalid && !deferred && await verify() && !overlaps(protectedPaths, top)) {
    return { gone, keptLocal, protectedPaths: [...protectedPaths] };
  }
  // A retained folder still needs attention, but the discard notice need
  // not wait for its removal once all tracked files have been handled.
  if (trackedOnly && !deferred) {
    if (await verify()) return { gone, trackedOnly, protectedPaths: [...protectedPaths] };
    deferred = true;
  }
  return { gone, protectedPaths: deferred ? [...protectedPaths, top] : [...protectedPaths] };
}

export async function prunePlacementParents(adapter: VaultAdapter, registry: Registry, path: string,
  protectedPaths: readonly string[], receipts: PluginDeleteReceipts, verify?: () => Promise<boolean>,
  signal?: AbortSignal, stillCurrent?: (path: string) => boolean): Promise<void> {
  if (!path) return;
  const parts = removalSegments(path, adapter.configDir);
  while (parts.length > 1) {
    parts.pop();
    const parent = parts.join('/');
    if (overlaps(protectedPaths, parent)) return;
    const kind = await exactKind(adapter, parent);
    if (!kind) continue;
    if (kind !== 'folder' || !(await registry.createdFolders()).includes(parent) ||
      !await empty(adapter, parent) || await verify?.() === false ||
      overlaps(protectedPaths, parent) || !(await registry.createdFolders()).includes(parent)) return;
    await removeEntry(adapter, receipts, protectedPaths, parent, 'folder', () => stillCurrent?.(parent) !== false, signal);
    await registry.setCreatedFolder(parent, false);
  }
}
