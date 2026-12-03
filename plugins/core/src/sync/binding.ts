import { nameKey, validateName } from '@akashic-records/sync-shared';

import type { VaultAdapter } from './adapter';
import type { NodeKind, NodeView, TreeSnapshot } from './contract';
import type { DocManager } from './docs';
import { childPath, classify, PathIndex } from './paths';
import type { LocalNode, LocalStore } from './store';
import type { TreeSync } from './tree';

export interface LocalNoteInfo {
  path: string;
  sha256: string;
}

export interface BindingPath {
  path: string;
  nodeId?: string;
  kind: NodeKind;
  sha256?: string;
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
}

interface ResolvedServerNode {
  node: NodeView;
  path: string;
  valid: boolean;
}

/** Compares local note hashes with the server tree using server-compatible path equality. */
export function planBinding(local: LocalNoteInfo[], server: TreeSnapshot): BindingPlan {
  const plan: BindingPlan = {
    identical: [],
    differ: [],
    localOnly: [],
    serverOnly: [],
    notSynced: [],
  };
  const localIndex = new PathIndex();
  const localById = new Map<string, LocalNoteInfo>();
  const matchedLocalIds = new Set<string>();

  local.forEach((note, index) => {
    if (classify(note.path, 'file', '') !== 'note') {
      plan.notSynced.push(localPath(note));
      return;
    }
    if (localIndex.byPath(note.path) !== null) {
      plan.notSynced.push(localPath(note));
      return;
    }
    const id = `local:${index}`;
    localIndex.set(id, note.path);
    localById.set(id, note);
  });

  for (const resolved of resolveServerPaths(server.nodes)) {
    const { node, path, valid } = resolved;
    const entry = serverPath(resolved);
    const classification = node.kind === 'folder'
      ? classify(path, 'folder', '')
      : classify(path, 'file', '');
    if (!valid || node.kind === 'file' || classification === 'not-synced' || classification === 'excluded') {
      plan.notSynced.push(entry);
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
  return plan;
}

/** Applies a non-destructive binding plan, with server folders linked before any note work. */
export async function* applyBinding(
  plan: BindingPlan,
  deps: ApplyBindingDeps,
): AsyncIterable<BindingProgress> {
  const folders = plan.serverOnly.filter((entry) => entry.kind === 'folder');
  const notes = [
    ...plan.identical.map((entry) => ({ entry, action: 'server' as const })),
    ...plan.differ.map((entry) => ({ entry, action: 'differ' as const })),
    ...plan.localOnly.map((entry) => ({ entry, action: 'local' as const })),
    ...plan.serverOnly
      .filter((entry) => entry.kind === 'note')
      .map((entry) => ({ entry, action: 'server' as const })),
  ];
  const total = folders.length + notes.length;
  let done = 0;

  for (const entry of folders) {
    if (!await linkedToServer(deps.store, entry)) {
      await importServerNode(deps.tree, entry);
    }
    yield { done: ++done, total, phase: 'folders' };
  }

  for (const { entry, action } of notes) {
    if (action === 'local') {
      await importLocalNote(entry, deps);
    } else if (!await linkedToServer(deps.store, entry)) {
      if (action === 'differ') await importDifferingNote(entry, deps);
      else await importServerNote(entry, deps);
    }
    yield { done: ++done, total, phase: 'notes' };
  }
}

async function importServerNote(entry: BindingPath, deps: ApplyBindingDeps): Promise<void> {
  const desiredPath = entry.serverPath ?? entry.path;
  if (entry.path !== desiredPath && await deps.adapter.stat(desiredPath) === null) {
    await deps.adapter.rename(entry.path, desiredPath);
  }
  await importServerNode(deps.tree, entry);
  await deps.docs.attach(requireServerNode(entry).id, 'once');
}

async function importDifferingNote(entry: BindingPath, deps: ApplyBindingDeps): Promise<void> {
  const sourceExists = await deps.adapter.stat(entry.path) !== null;
  if (!sourceExists) {
    await importServerNote(entry, deps);
    return;
  }
  const conflictPath = await availableConflictPath(entry.path, deps.deviceName, deps.adapter);
  await deps.adapter.rename(entry.path, conflictPath);
  await importServerNode(deps.tree, entry);
  await deps.docs.attach(requireServerNode(entry).id, 'once');
  await deps.tree.onLocalChange({ type: 'create', path: conflictPath, kind: 'file' });
  const conflict = await nodeAtPath(deps.store, conflictPath);
  if (conflict === null) throw new Error(`Could not link conflict copy: ${conflictPath}`);
  await deps.docs.attach(conflict.id, 'once');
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
  await tree.applyRemote([{
    seq: node.revision,
    kind: 'node.upsert',
    node_id: node.id,
    node,
  }]);
}

async function linkedToServer(store: LocalStore, entry: BindingPath): Promise<boolean> {
  if (entry.nodeId === undefined) return false;
  const nodes = await store.nodes();
  const index = new PathIndex(nodes.map((node) => [node.id, node.path] as const));
  return index.byPath(entry.serverPath ?? entry.path) === entry.nodeId;
}

async function nodeAtPath(store: LocalStore, path: string): Promise<LocalNode | null> {
  const nodes = await store.nodes();
  const index = new PathIndex(nodes.map((node) => [node.id, node.path] as const));
  const id = index.byPath(path);
  return id === null ? null : nodes.find((node) => node.id === id) ?? null;
}

async function availableConflictPath(
  path: string,
  deviceName: string,
  adapter: VaultAdapter,
): Promise<string> {
  const slash = path.lastIndexOf('/');
  const parent = slash < 0 ? '' : path.slice(0, slash);
  const name = slash < 0 ? path : path.slice(slash + 1);
  const extension = nameKey(name).endsWith('.md') ? name.slice(-3) : '';
  const stem = extension === '' ? name : name.slice(0, -3);
  for (let counter = 1; ; counter++) {
    const ordinal = counter === 1 ? '' : ` ${counter}`;
    const candidateName = `${stem} (from ${deviceName}${ordinal})${extension}`;
    if (validateName(candidateName) !== null) throw new Error('The conflict copy name is not syncable');
    const candidate = parent === '' ? candidateName : `${parent}/${candidateName}`;
    if (await adapter.stat(candidate) === null) return candidate;
  }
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

function localPath(note: LocalNoteInfo): BindingPath {
  return { path: note.path, kind: 'note', sha256: note.sha256 };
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
