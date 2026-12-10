import { nameKey, newId } from '@akashic-records/sync-shared';

import type { LocalEntry, VaultAdapter } from './adapter';
import type { NodeKind, NodeView, TreeSnapshot } from './contract';
import type { DocManager } from './docs';
import {
  childPath,
  classify,
  conflictCopyPath,
  pathKey,
  PathIndex,
  sanitizeDeviceLabel,
} from './paths';
import type {
  BindingJournalAction,
  BindingJournalEntry,
  BindingJournalStage,
  LocalNode,
  LocalStore,
} from './store';
import type { TreeSync } from './tree';

export interface LocalNoteInfo {
  path: string;
  sha256: string;
  kind?: LocalEntry['kind'];
}

export interface LocalPathInfo {
  path: string;
  sha256?: string;
  kind?: LocalEntry['kind'];
}

export interface BindingPath {
  path: string;
  nodeId?: string;
  kind: NodeKind;
  sha256?: string;
  reason?: string;
  /** Internal server spelling used when a case-fold-equal local path has different casing. */
  serverPath?: string;
  /** Present for every server-backed entry. */
  node?: NodeView;
}

export interface BindingPlan {
  identical: BindingPath[];
  differ: BindingPath[];
  localOnly: BindingPath[];
  serverOnly: BindingPath[];
  notSynced: BindingPath[];
  attachments: number;
  /** Every non-excluded local path, including reservation-only folders and non-note files. */
  reservedLocalPaths: string[];
}

export interface BindingProgress {
  done: number;
  total: number;
  phase: 'folders' | 'notes';
}

interface ApplyBindingDeps {
  tree: TreeSync;
  docs: DocManager;
  adapter: VaultAdapter;
  store: LocalStore;
  deviceName: string;
  /** Final host-side validation after engine setup and before the first binding mutation. */
  beforeApply?: () => Promise<void>;
  /** Test-only interruption hook called immediately after durable sequence awaits. */
  afterAwait?: (completed: string) => void;
}

interface ResolvedServerNode {
  node: NodeView;
  path: string;
  valid: boolean;
}

interface BindingWork {
  action: Exclude<BindingJournalAction, 'remote'>;
  entry: BindingPath;
}

/** Lists every reservable path but hashes only syncable notes. */
export async function inventoryLocalNotes(adapter: VaultAdapter): Promise<LocalPathInfo[]> {
  const entries = await adapter.list();
  const inventory: Array<Promise<LocalPathInfo>> = [];
  for (const entry of entries) {
    const classification = classify(entry.path, entry.kind, adapter.configDir);
    if (classification === 'excluded') continue;
    if (classification !== 'note') {
      inventory.push(Promise.resolve({ path: entry.path, kind: entry.kind }));
      continue;
    }
    inventory.push(adapter.readText(entry.path).then(async (text) => ({
      path: entry.path,
      kind: entry.kind,
      sha256: await sha256(text),
    })));
  }
  return Promise.all(inventory);
}

/** Compares local note hashes with the server tree using server-compatible path equality. */
export function planBinding(
  local: LocalPathInfo[],
  server: TreeSnapshot,
  configDir: string,
): BindingPlan {
  const plan: BindingPlan = {
    identical: [],
    differ: [],
    localOnly: [],
    serverOnly: [],
    notSynced: [],
    attachments: 0,
    reservedLocalPaths: [],
  };
  const attachmentPaths = new Set<string>();
  const localIndex = new PathIndex();
  const localById = new Map<string, LocalNoteInfo>();
  const matchedLocalIds = new Set<string>();
  const candidates = new Map<string, Array<{ id: string; entry: LocalPathInfo }>>();
  const serverPaths = resolveServerPaths(server.nodes);
  const mounts = serverPaths.filter(({ node }) => node.mount != null).map(({ path }) => nameKey(path));

  local.forEach((entry, index) => {
    const keyPath = nameKey(entry.path);
    if (mounts.some((mount) => keyPath === mount || keyPath.startsWith(`${mount}/`))) return;
    const kind = entry.kind ?? 'file';
    const classification = classify(entry.path, kind, configDir);
    if (classification === 'excluded') {
      plan.notSynced.push(localPath(entry));
      return;
    }
    plan.reservedLocalPaths.push(entry.path);
    const id = `local:${index}`;
    const key = pathKey(entry.path);
    const group = candidates.get(key) ?? [];
    group.push({ id, entry });
    candidates.set(key, group);
  });

  const duplicateKeys = new Set<string>();
  for (const [key, group] of candidates) {
    if (group.length > 1) {
      duplicateKeys.add(key);
      for (const { entry } of group) {
        plan.notSynced.push({ ...localPath(entry), reason: 'duplicate-name' });
      }
      continue;
    }
    const candidate = group[0]!;
    const kind = candidate.entry.kind ?? 'file';
    const classification = classify(candidate.entry.path, kind, configDir);
    if (classification === 'file') {
      attachmentPaths.add(key);
      continue;
    }
    if (classification !== 'note' || candidate.entry.sha256 === undefined) {
      if (classification === 'not-synced' || kind === 'file') plan.notSynced.push(localPath(candidate.entry));
      continue;
    }
    const note: LocalNoteInfo = { path: candidate.entry.path, sha256: candidate.entry.sha256, kind };
    localIndex.set(candidate.id, note.path);
    localById.set(candidate.id, note);
  }

  for (const resolved of serverPaths) {
    const { node, path, valid } = resolved;
    const entry = serverPath(resolved);
    const classification = node.kind === 'folder'
      ? classify(path, 'folder', configDir)
      : classify(path, 'file', configDir);
    if (duplicateKeys.has(pathKey(path))) {
      plan.notSynced.push({ ...entry, reason: 'duplicate-name' });
      continue;
    }
    if (!valid || classification === 'not-synced' || classification === 'excluded') {
      plan.notSynced.push(entry);
      continue;
    }
    if (node.mount != null) {
      plan.serverOnly.push(entry);
      continue;
    }
    if (node.kind === 'file') {
      attachmentPaths.add(pathKey(path));
      continue;
    }
    if (node.kind === 'folder') {
      plan.serverOnly.push(entry);
      continue;
    }

    const localId = localIndex.byPath(path);
    const localNote = localId === null ? undefined : localById.get(localId);
    if (localId === null || localNote === undefined) {
      plan.serverOnly.push(entry);
      continue;
    }
    matchedLocalIds.add(localId);
    const compared: BindingPath = {
      ...entry,
      path: localNote.path,
      serverPath: path,
      sha256: localNote.sha256,
    };
    if (node.text_sha256 !== null && node.text_sha256 === localNote.sha256) {
      plan.identical.push(compared);
    } else {
      plan.differ.push(compared);
    }
  }

  for (const [id, note] of localById) {
    if (!matchedLocalIds.has(id)) plan.localOnly.push(localPath(note));
  }
  plan.attachments = attachmentPaths.size;
  return plan;
}

/** Applies a non-destructive binding plan, resuming every incomplete durable journal entry first. */
export async function* applyBinding(
  plan: BindingPlan,
  deps: ApplyBindingDeps,
): AsyncIterable<BindingProgress> {
  const vaultId = deps.tree.bindingVaultId();
  const persisted = (await deps.store.bindingJournal())
    .filter((journal) => journal.vaultId === vaultId && journal.action !== 'remote');
  const current = planWork(plan);
  const currentIds = new Set(current.map((work) => journalId(vaultId, work.entry)));
  const workById = new Map<string, BindingWork>();
  for (const journal of persisted) {
    if (journal.stage !== 'done' || currentIds.has(journal.id)) {
      workById.set(journal.id, journalWork(journal));
    }
  }
  for (const work of current) {
    const id = journalId(vaultId, work.entry);
    if (!workById.has(id)) workById.set(id, work);
  }
  const work = [...workById.values()].sort((left, right) =>
    Number(right.action === 'folder') - Number(left.action === 'folder'));
  const reservedPaths = bindingPaths(plan, persisted);
  let done = 0;

  await deps.beforeApply?.();
  for (const item of work) {
    let journal = persisted.find(({ id }) => id === journalId(vaultId, item.entry));
    if (journal === undefined) {
      journal = await createJournal(item, reservedPaths, deps);
    }
    if (journal.stage !== 'done') await applyJournalEntry(journal, deps);
    yield {
      done: ++done,
      total: work.length,
      phase: item.action === 'folder' ? 'folders' : 'notes',
    };
  }
}

async function createJournal(
  work: BindingWork,
  reservedPaths: string[],
  deps: ApplyBindingDeps,
): Promise<BindingJournalEntry> {
  const entry = work.entry;
  let journal: BindingJournalEntry = {
    id: journalId(deps.tree.bindingVaultId(), entry),
    vaultId: deps.tree.bindingVaultId(),
    action: work.action,
    stage: 'planned',
    path: entry.path,
    kind: entry.kind,
  };
  if (entry.serverPath !== undefined) journal.serverPath = entry.serverPath;
  if (entry.nodeId !== undefined) journal.nodeId = entry.nodeId;
  if (entry.sha256 !== undefined) journal.sha256 = entry.sha256;
  if (entry.node !== undefined) journal.node = { ...entry.node };
  if (work.action === 'differ') {
    const deviceLabel = sanitizeDeviceLabel(deps.deviceName);
    const allocation = await availableConflictPath(entry.path, deviceLabel, reservedPaths, deps.adapter);
    journal = {
      ...journal,
      conflictPath: allocation.path,
      conflictNodeId: newId(),
      deviceLabel,
      reservedPaths: [...reservedPaths],
      ordinal: allocation.ordinal,
    };
  }
  await checkpoint(deps.store.mutate({ putBindingJournal: [journal] }), deps, 'journal-planned');
  return journal;
}

async function applyJournalEntry(journal: BindingJournalEntry, deps: ApplyBindingDeps): Promise<void> {
  if (journal.action === 'differ') {
    await importDifferingNote(journal, deps);
    return;
  }
  if (journal.action === 'local') {
    if (journal.stage === 'planned') {
      await importLocalNote(journalPath(journal), deps);
      journal = await advance(journal, 'local-linked', deps);
    }
    if (journal.stage === 'local-linked') await advance(journal, 'done', deps);
    return;
  }

  if (journal.stage === 'planned') {
    await importServerEntry(journalPath(journal), deps);
    if (journal.action === 'server') {
      await deps.docs.attach(requireServerNode(journalPath(journal)).id, 'once');
    }
    journal = await advance(journal, 'server-linked', deps);
  }
  if (journal.stage === 'server-linked') await advance(journal, 'done', deps);
}

async function importDifferingNote(
  initial: BindingJournalEntry,
  deps: ApplyBindingDeps,
): Promise<void> {
  let journal = requireConflictJournal(initial);
  if (journal.stage === 'planned') {
    const source = await checkpoint(deps.adapter.stat(journal.path), deps, 'source-checked');
    const target = await checkpoint(deps.adapter.stat(journal.conflictPath), deps, 'conflict-checked');
    if (source !== null) {
      if (target !== null) throw new Error(`Conflict-copy path became occupied: ${journal.conflictPath}`);
      await checkpoint(
        deps.adapter.rename(journal.path, journal.conflictPath),
        deps,
        'local-renamed',
      );
    } else if (target === null) {
      const linked = await nodeById(deps.store, journal.conflictNodeId);
      if (linked === null) throw new Error(`Could not recover preserved note: ${journal.path}`);
      journal = { ...journal, conflictPath: linked.path };
    }
    journal = requireConflictJournal(await checkpoint(
      advance(journal, 'local-renamed', deps), deps, 'rename-recorded'));
  }

  if (journal.stage === 'local-renamed') {
    const linked = await checkpoint(deps.tree.linkBindingConflict(
      journal.conflictPath,
      journal.conflictNodeId,
      {
        sourcePath: journal.path,
        deviceLabel: journal.deviceLabel,
        reservedPaths: journal.reservedPaths,
        ordinal: journal.ordinal,
      },
      deps.afterAwait,
    ), deps, 'conflict-linked');
    if (linked === null) throw new Error(`Could not link conflict copy: ${journal.conflictPath}`);
    journal = { ...journal, conflictPath: linked.path };
    await checkpoint(deps.docs.attach(linked.id, 'once'), deps, 'conflict-attached');
    journal = requireConflictJournal(await checkpoint(
      advance(journal, 'conflict-linked', deps), deps, 'conflict-recorded'));
  }

  if (journal.stage === 'conflict-linked') {
    const entry = journalPath(journal);
    await checkpoint(importServerNode(deps.tree, entry), deps, 'server-linked');
    await checkpoint(
      deps.docs.attach(requireServerNode(entry).id, 'once'),
      deps,
      'server-attached',
    );
    journal = requireConflictJournal(await checkpoint(
      advance(journal, 'server-linked', deps), deps, 'server-recorded'));
  }

  if (journal.stage === 'server-linked') {
    await checkpoint(advance(journal, 'done', deps), deps, 'done-recorded');
  }
}

async function importLocalNote(entry: BindingPath, deps: ApplyBindingDeps): Promise<void> {
  let local = await nodeAtPath(deps.store, entry.path);
  if (local?.kind === 'note' && local.syncedSha256 !== null) return;
  if (local === null) {
    await deps.tree.onLocalChange({ type: 'create', path: entry.path, kind: 'file' });
    local = await nodeAtPath(deps.store, entry.path);
  }
  if (local === null || local.kind !== 'note') throw new Error(`Could not link local note: ${entry.path}`);
  await deps.docs.attach(local.id, 'once');
}

async function importServerNode(tree: TreeSync, entry: BindingPath): Promise<void> {
  const node = requireServerNode(entry);
  await tree.linkBindingServer(node, entry.sha256);
}

async function importServerEntry(entry: BindingPath, deps: ApplyBindingDeps): Promise<void> {
  const desiredPath = entry.serverPath ?? entry.path;
  if (entry.path !== desiredPath && await deps.adapter.stat(desiredPath) === null &&
      await deps.adapter.stat(entry.path) !== null) {
    await deps.adapter.rename(entry.path, desiredPath);
  }
  await importServerNode(deps.tree, entry);
}

async function advance(
  journal: BindingJournalEntry,
  stage: BindingJournalStage,
  deps: ApplyBindingDeps,
): Promise<BindingJournalEntry> {
  const advanced = { ...journal, stage };
  await deps.store.mutate({ putBindingJournal: [advanced] });
  return advanced;
}

async function checkpoint<T>(
  pending: Promise<T>,
  deps: ApplyBindingDeps,
  completed: string,
): Promise<T> {
  const value = await pending;
  deps.afterAwait?.(completed);
  return value;
}

async function nodeAtPath(store: LocalStore, path: string): Promise<LocalNode | null> {
  const nodes = await store.nodes();
  const index = new PathIndex(nodes.map((node) => [node.id, node.path] as const));
  const id = index.byPath(path);
  return id === null ? null : nodes.find((node) => node.id === id) ?? null;
}

async function nodeById(store: LocalStore, nodeId: string): Promise<LocalNode | null> {
  return (await store.nodes()).find(({ id }) => id === nodeId) ?? null;
}

async function availableConflictPath(
  sourcePath: string,
  deviceLabel: string,
  reservedPaths: readonly string[],
  adapter: VaultAdapter,
): Promise<{ path: string; ordinal: number }> {
  const reserved = new Set(reservedPaths.map(pathKey));
  for (let ordinal = 1; ; ordinal++) {
    const candidate = conflictCopyPath(sourcePath, deviceLabel, ordinal);
    if (!reserved.has(pathKey(candidate)) && await adapter.stat(candidate) === null) {
      return { path: candidate, ordinal };
    }
  }
}

function planWork(plan: BindingPlan): BindingWork[] {
  return [
    ...plan.serverOnly
      .filter((entry) => entry.kind === 'folder' || entry.node?.mount != null)
      .map((entry) => ({ entry, action: 'folder' as const })),
    ...plan.identical.map((entry) => ({ entry, action: 'server' as const })),
    ...plan.differ.map((entry) => ({ entry, action: 'differ' as const })),
    ...plan.localOnly.map((entry) => ({ entry, action: 'local' as const })),
    ...plan.serverOnly
      .filter((entry) => entry.kind === 'note' && entry.node?.mount == null)
      .map((entry) => ({ entry, action: 'server' as const })),
  ];
}

function bindingPaths(plan: BindingPlan, journals: readonly BindingJournalEntry[]): string[] {
  const paths = new Set<string>(plan.reservedLocalPaths);
  const categories: BindingPath[][] = [
    plan.identical,
    plan.differ,
    plan.localOnly,
    plan.serverOnly,
    plan.notSynced,
  ];
  for (const entries of categories) {
    for (const entry of entries) {
      paths.add(entry.path);
      if (entry.serverPath !== undefined) paths.add(entry.serverPath);
    }
  }
  for (const journal of journals) {
    paths.add(journal.path);
    if (journal.serverPath !== undefined) paths.add(journal.serverPath);
    if (journal.conflictPath !== undefined) paths.add(journal.conflictPath);
  }
  return [...paths];
}

function journalId(vaultId: string, entry: BindingPath): string {
  const workId = entry.nodeId === undefined ? `local:${pathKey(entry.path)}` : `server:${entry.nodeId}`;
  return `${vaultId}:${workId}`;
}

function journalWork(journal: BindingJournalEntry): BindingWork {
  if (journal.action === 'remote') throw new Error('Remote tree work is not binding work');
  return { action: journal.action, entry: journalPath(journal) };
}

function journalPath(journal: BindingJournalEntry): BindingPath {
  const entry: BindingPath = { path: journal.path, kind: journal.kind };
  if (journal.serverPath !== undefined) entry.serverPath = journal.serverPath;
  if (journal.nodeId !== undefined) entry.nodeId = journal.nodeId;
  if (journal.sha256 !== undefined) entry.sha256 = journal.sha256;
  if (journal.node !== undefined) entry.node = { ...journal.node };
  return entry;
}

type ConflictJournal = BindingJournalEntry & {
  conflictPath: string;
  conflictNodeId: string;
  deviceLabel: string;
  reservedPaths: string[];
  ordinal: number;
};

function requireConflictJournal(entry: BindingJournalEntry): ConflictJournal {
  if (entry.action !== 'differ' || entry.conflictPath === undefined ||
      entry.conflictNodeId === undefined || entry.deviceLabel === undefined ||
      entry.reservedPaths === undefined || entry.ordinal === undefined) {
    throw new Error(`Binding journal has incomplete conflict work for ${entry.path}`);
  }
  return entry as ConflictJournal;
}

function resolveServerPaths(nodes: readonly NodeView[]): ResolvedServerNode[] {
  const pending = new Map(nodes.map((node) => [node.id, node]));
  const resolved = new Map<string, ResolvedServerNode>();
  while (pending.size > 0) {
    let progressed = false;
    for (const [id, node] of pending) {
      const parent = node.parent_id === null ? null : resolved.get(node.parent_id);
      if (node.parent_id !== null && parent === undefined) continue;
      const parentPath = parent?.path ?? '';
      const path = childPath(parentPath, node.name) ?? rawChildPath(parentPath, node.name);
      resolved.set(id, {
        node,
        path,
        valid: (parent?.valid ?? true) && childPath(parentPath, node.name) !== null,
      });
      pending.delete(id);
      progressed = true;
    }
    if (progressed) continue;
    for (const [id, node] of pending) {
      resolved.set(id, { node, path: node.name, valid: false });
    }
    break;
  }
  return nodes.map((node) => resolved.get(node.id)!);
}

function rawChildPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

function localPath(entry: LocalPathInfo): BindingPath {
  const kind = entry.kind === 'folder'
    ? 'folder'
    : entry.sha256 === undefined ? 'file' : 'note';
  const path: BindingPath = { path: entry.path, kind };
  if (entry.sha256 !== undefined) path.sha256 = entry.sha256;
  return path;
}

function serverPath(resolved: ResolvedServerNode): BindingPath {
  return {
    path: resolved.path,
    serverPath: resolved.path,
    nodeId: resolved.node.id,
    kind: resolved.node.kind,
    node: { ...resolved.node },
  };
}

function requireServerNode(entry: BindingPath): NodeView {
  if (entry.node === undefined) throw new Error(`Binding plan has no server node for ${entry.path}`);
  return entry.node;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
