import { nameKey, newId, validateName } from '@akashic-records/sync-shared';

import type { LocalChange, VaultAdapter } from './adapter';
import type {
  ApplyOpsResponse,
  FeedEvent,
  NodeKind,
  NodeView,
  OpResult,
  TreeOp,
  TreeSnapshot,
} from './contract';
import { childPath, classify, PathIndex } from './paths';
import type { LocalNode, LocalStore, QueuedOp } from './store';

const MAX_BATCH = 100;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

export interface DocHooks {
  noteCreatedLocally(nodeId: string): Promise<void>;
  noteChangedRemotely(nodeIds: string[]): Promise<void>;
  noteRemoved(nodeId: string): Promise<void>;
}

export interface TreeApi {
  getTree(vaultId: string): Promise<TreeSnapshot>;
  applyOps(vaultId: string, ops: TreeOp[]): Promise<ApplyOpsResponse>;
}

interface TreeSyncDeps {
  api: TreeApi;
  store: LocalStore;
  adapter: VaultAdapter;
  vaultId: string;
  deviceName: string;
  docs: DocHooks;
}

/** Reconciles vault paths with the durable server tree and its idempotent operation queue. */
export class TreeSync {
  private readonly api: TreeApi;
  private readonly store: LocalStore;
  private readonly adapter: VaultAdapter;
  private readonly vaultId: string;
  private readonly deviceName: string;
  private readonly docs: DocHooks;
  private readonly index = new PathIndex();
  private readonly localNodes = new Map<string, LocalNode>();
  private readonly retriedConflicts = new Set<string>();
  private readonly pendingRemote: FeedEvent[] = [];
  private readonly removedHooks = new Set<string>();
  private loading: Promise<void> | null = null;
  private flushing: Promise<void> | null = null;
  private retryTimer: number | null = null;
  private retryMs = INITIAL_RETRY_MS;

  constructor(deps: TreeSyncDeps) {
    this.api = deps.api;
    this.store = deps.store;
    this.adapter = deps.adapter;
    this.vaultId = deps.vaultId;
    this.deviceName = deps.deviceName;
    this.docs = deps.docs;
  }

  async onLocalChange(change: LocalChange): Promise<void> {
    if (change.type === 'modify' || !this.safePath(change.path)) return;
    await this.ensureLoaded();

    if (change.type === 'create') {
      const kind = this.newLocalKind(change.path, change.kind);
      if (kind === null) return;
      await this.createLocal(change.path, kind);
      await this.flush();
      return;
    }

    if (change.type === 'delete') {
      const nodeId = this.index.byPath(change.path);
      if (nodeId === null) return;
      const node = this.localNodes.get(nodeId);
      if (node === undefined) return;
      await this.store.enqueue({
        op_id: newId(),
        type: 'delete',
        node_id: node.id,
        expected_revision: node.revision,
      });
      await this.flush();
      return;
    }

    if (change.type !== 'rename' || !this.safePath(change.oldPath)) return;
    const nodeId = this.index.byPath(change.oldPath);
    if (nodeId === null) return;
    const node = this.localNodes.get(nodeId);
    if (node === undefined) return;
    if (node.kind === 'note' && classify(change.path, 'file', this.adapter.configDir) !== 'note') return;
    if (node.kind === 'folder' && classify(change.path, 'folder', this.adapter.configDir) !== 'folder') return;

    const nextName = baseName(change.path);
    const nextParentId = this.parentId(change.path);
    const oldParentPath = parentPath(change.oldPath);
    const newParentPath = parentPath(change.path);
    if (oldParentPath !== newParentPath && newParentPath !== '' && nextParentId === null) return;

    const operations: QueuedOp[] = [];
    if (node.name !== nextName) {
      operations.push({
        op_id: newId(),
        type: 'rename',
        node_id: node.id,
        name: nextName,
        expected_revision: node.revision,
      });
    }
    if (node.parentId !== nextParentId) {
      operations.push({
        op_id: newId(),
        type: 'move',
        node_id: node.id,
        parent_id: nextParentId,
        expected_revision: node.revision,
      });
    }
    if (operations.length === 0) return;

    await this.repathSubtree(node.path, change.path);
    const moved = this.localNodes.get(node.id);
    if (moved !== undefined) {
      await this.saveLocal({ ...moved, name: nextName, parentId: nextParentId });
    }
    for (const operation of operations) await this.store.enqueue(operation);
    await this.flush();
  }

  async applyRemote(events: FeedEvent[]): Promise<void> {
    await this.ensureLoaded();
    const queued = await this.store.queued();
    const blockedIds = new Set(queued.map((operation) => operation.node_id));
    const blockedPaths = new Set(queued.flatMap((operation) => {
      const path = this.intentPath(operation);
      return path === null ? [] : [pathIdentity(path)];
    }));
    const ready: FeedEvent[] = [];
    for (const event of events) {
      const eventPath = event.node === null ? null : this.pathForNode(event.node);
      if (blockedIds.has(event.node_id) || eventPath !== null && blockedPaths.has(pathIdentity(eventPath))) {
        this.pendingRemote.push(event);
      } else ready.push(event);
    }
    await this.applyEvents(ready);
    if (this.pendingRemote.length > 0) await this.flush();
  }

  flush(): Promise<void> {
    if (this.flushing !== null) return this.flushing;
    this.flushing = this.runFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async relist(): Promise<void> {
    await this.ensureLoaded();
    await this.flush();
    const snapshot = await this.api.getTree(this.vaultId);
    const entries = await this.adapter.list();
    const entryPaths = new Set(entries.map((entry) => entry.path));
    const remoteIds = new Set(snapshot.nodes.map((node) => node.id));
    const queuedIds = new Set((await this.store.queued()).map((operation) => operation.node_id));

    for (const node of orderParentsFirst(snapshot.nodes)) {
      const desiredPath = this.pathForNode(node);
      if (desiredPath === null) continue;
      const existing = this.localNodes.get(node.id);
      if (existing !== undefined && existing.path !== desiredPath) {
        const sourceExists = entryPaths.has(existing.path) || await this.adapter.stat(existing.path) !== null;
        const targetExists = entryPaths.has(desiredPath) || await this.adapter.stat(desiredPath) !== null;
        if (sourceExists && !targetExists) {
          await this.adapter.rename(existing.path, desiredPath);
          await this.repathSubtree(existing.path, desiredPath);
          entryPaths.delete(existing.path);
          entryPaths.add(desiredPath);
        }
      }

      if (!entryPaths.has(desiredPath) && await this.adapter.stat(desiredPath) === null) {
        await this.createRemoteEntry(node.kind, desiredPath);
        entryPaths.add(desiredPath);
      }
      await this.saveView(node, desiredPath);
    }

    for (const local of [...this.localNodes.values()]) {
      if (remoteIds.has(local.id) || queuedIds.has(local.id)) continue;
      if (await this.adapter.stat(local.path) !== null) await this.adapter.trash(local.path);
      await this.removeSubtree(local.id, true);
    }
  }

  private ensureLoaded(): Promise<void> {
    this.loading ??= this.loadNodes();
    return this.loading;
  }

  private async loadNodes(): Promise<void> {
    for (const node of await this.store.nodes()) {
      this.localNodes.set(node.id, node);
      this.index.set(node.id, node.path);
    }
  }

  private safePath(path: string): boolean {
    return classify(path, 'folder', this.adapter.configDir) === 'folder';
  }

  private newLocalKind(path: string, entryKind?: 'file' | 'folder'): 'note' | 'folder' | null {
    if (entryKind === 'folder') {
      return classify(path, 'folder', this.adapter.configDir) === 'folder' ? 'folder' : null;
    }
    const fileClass = classify(path, 'file', this.adapter.configDir);
    if (fileClass === 'note') return 'note';
    if (entryKind === 'file') return null;
    if (fileClass === 'excluded' || fileClass === 'not-synced' && baseName(path).includes('.')) return null;
    return classify(path, 'folder', this.adapter.configDir) === 'folder' ? 'folder' : null;
  }

  private async createLocal(path: string, kind: 'note' | 'folder'): Promise<void> {
    if (this.index.byPath(path) !== null) return;
    await this.ensureLocalParents(path);
    const parentId = this.parentId(path);
    if (parentPath(path) !== '' && parentId === null) return;
    const stats = await this.adapter.stat(path);
    if (stats === null) return;
    const id = newId();
    const node: LocalNode = {
      id,
      parentId,
      name: baseName(path),
      kind,
      revision: 1,
      path,
      syncedSha256: null,
      mtime: stats.mtime,
      size: stats.size,
    };
    await this.saveLocal(node);
    await this.store.enqueue({
      op_id: newId(),
      type: 'create',
      node_id: id,
      parent_id: parentId,
      name: node.name,
      kind,
    });
    if (kind === 'note') await this.docs.noteCreatedLocally(id);
  }

  private async ensureLocalParents(path: string): Promise<void> {
    const segments = path.split('/');
    segments.pop();
    let current = '';
    for (const segment of segments) {
      current = current === '' ? segment : `${current}/${segment}`;
      if (this.index.byPath(current) !== null) continue;
      const stats = await this.adapter.stat(current);
      if (stats === null) return;
      const id = newId();
      const parentId = this.parentId(current);
      await this.saveLocal({
        id,
        parentId,
        name: segment,
        kind: 'folder',
        revision: 1,
        path: current,
        syncedSha256: null,
        mtime: stats.mtime,
        size: stats.size,
      });
      await this.store.enqueue({
        op_id: newId(),
        type: 'create',
        node_id: id,
        parent_id: parentId,
        name: segment,
        kind: 'folder',
      });
    }
  }

  private async runFlush(): Promise<void> {
    await this.ensureLoaded();
    while (true) {
      const queued = await this.store.queued();
      if (queued.length === 0) {
        this.clearRetry();
        await this.drainPendingRemote();
        return;
      }
      const batch = queued.slice(0, MAX_BATCH);
      let response: ApplyOpsResponse;
      try {
        response = await this.api.applyOps(this.vaultId, batch);
      } catch {
        this.scheduleRetry();
        return;
      }
      this.clearRetry();
      if (response.results.length !== batch.length) {
        this.scheduleRetry();
        return;
      }
      let madeProgress = false;
      for (let index = 0; index < batch.length; index++) {
        const operation = batch[index]!;
        const result = response.results[index]!;
        if (result.op_id !== operation.op_id) continue;
        const stillQueued = (await this.store.queued()).some((candidate) => candidate.op_id === operation.op_id);
        if (!stillQueued) continue;
        madeProgress = await this.handleResult(operation, result) || madeProgress;
      }
      if (!madeProgress) return;
    }
  }

  private async handleResult(operation: QueuedOp, result: OpResult): Promise<boolean> {
    if (result.status === 'ok') {
      await this.store.dequeue(operation.op_id);
      await this.acceptSuccess(operation, result.node);
      return true;
    }

    if (result.status === 'conflict') {
      if (result.node !== null && this.intentMatches(operation, result.node)) {
        await this.store.dequeue(operation.op_id);
        await this.acceptSuccess(operation, result.node);
        return true;
      }
      if (result.node !== null && !this.retriedConflicts.has(operation.op_id)) {
        await this.store.dequeue(operation.op_id);
        const retry = {
          ...operation,
          op_id: newId(),
          expected_revision: result.node.revision,
        };
        this.retriedConflicts.add(retry.op_id);
        await this.store.enqueue(retry);
        const local = this.localNodes.get(operation.node_id);
        if (local !== undefined) await this.saveLocal({ ...local, revision: result.node.revision });
        return true;
      }
      return false;
    }

    if (result.status === 'name_taken' && result.node !== null && operation.type === 'create') {
      if (operation.kind === 'folder' && result.node.kind === 'folder') {
        await this.adoptFolder(operation, result.node);
        return true;
      }
      if (operation.kind === 'note' && result.node.kind === 'note') {
        await this.keepBothNotes(operation, result.node);
        return true;
      }
    }

    if (result.status === 'invalid_name') {
      await this.store.dequeue(operation.op_id);
      const local = this.localNodes.get(operation.node_id);
      if (local !== undefined) {
        this.localNodes.delete(local.id);
        this.index.delete(local.id);
        await this.store.deleteNode(local.id);
        if (local.kind === 'note') await this.docs.noteRemoved(local.id);
      }
      return true;
    }

    if (result.status === 'not_found' && operation.type === 'delete') {
      await this.store.dequeue(operation.op_id);
      await this.removeSubtree(operation.node_id, true);
      return true;
    }
    return false;
  }

  private async acceptSuccess(operation: QueuedOp, node: NodeView | null): Promise<void> {
    if (operation.type === 'delete') {
      await this.removeSubtree(operation.node_id, true);
      return;
    }
    if (node === null) return;
    const local = this.localNodes.get(node.id);
    const path = local?.path ?? this.pathForNode(node);
    if (path !== null) await this.saveView(node, path);
  }

  private intentMatches(operation: QueuedOp, node: NodeView): boolean {
    if (operation.type === 'create') {
      return node.id === operation.node_id && node.parent_id === (operation.parent_id ?? null)
        && node.name === operation.name && node.kind === operation.kind;
    }
    if (operation.type === 'rename') return node.name === operation.name;
    if (operation.type === 'move') return node.parent_id === (operation.parent_id ?? null);
    return false;
  }

  private async adoptFolder(operation: QueuedOp, serverFolder: NodeView): Promise<void> {
    const provisional = this.localNodes.get(operation.node_id);
    if (provisional === undefined) return;
    await this.store.dequeue(operation.op_id);
    await this.store.deleteNode(provisional.id);
    this.localNodes.delete(provisional.id);
    this.index.delete(provisional.id);
    await this.saveView(serverFolder, provisional.path);

    for (const child of [...this.localNodes.values()]) {
      if (child.parentId === provisional.id) {
        await this.saveLocal({ ...child, parentId: serverFolder.id });
      }
    }
    for (const queued of await this.store.queued()) {
      if (queued.parent_id !== provisional.id) continue;
      await this.store.dequeue(queued.op_id);
      await this.store.enqueue({ ...queued, op_id: newId(), parent_id: serverFolder.id });
    }
  }

  private async keepBothNotes(operation: QueuedOp, serverNote: NodeView): Promise<void> {
    const local = this.localNodes.get(operation.node_id);
    if (local === undefined) return;
    const renamed = await this.availableConflictPath(local.path);
    await this.adapter.rename(local.path, renamed);
    await this.store.dequeue(operation.op_id);
    await this.saveLocal({ ...local, path: renamed, name: baseName(renamed) });

    if (await this.adapter.stat(local.path) === null) await this.adapter.writeText(local.path, '');
    await this.saveView(serverNote, local.path);
    await this.docs.noteChangedRemotely([serverNote.id]);
    await this.store.enqueue({
      ...operation,
      op_id: newId(),
      name: baseName(renamed),
    });
  }

  private async availableConflictPath(path: string): Promise<string> {
    const parent = parentPath(path);
    const name = baseName(path);
    const lower = nameKey(name);
    const extension = lower.endsWith('.md') ? name.slice(-3) : '';
    const stem = extension === '' ? name : name.slice(0, -3);
    let counter = 1;
    while (true) {
      const ordinal = counter === 1 ? '' : ` ${counter}`;
      const candidateName = `${stem} (from ${this.deviceName}${ordinal})${extension}`;
      if (validateName(candidateName) !== null) throw new Error('The conflict copy name is not syncable');
      const candidate = parent === '' ? candidateName : `${parent}/${candidateName}`;
      if (await this.adapter.stat(candidate) === null) return candidate;
      counter++;
    }
  }

  private async applyEvents(events: FeedEvent[]): Promise<void> {
    const contentIds: string[] = [];
    const upserts = events
      .filter((event): event is FeedEvent & { node: NodeView } => event.kind === 'node.upsert' && event.node !== null);
    for (const node of orderParentsFirst(upserts.map((event) => event.node))) {
      await this.applyUpsert(node);
    }
    for (const event of events) {
      if (event.kind === 'node.removed') await this.applyRemoval(event.node_id);
      if (event.kind === 'note.content' && !contentIds.includes(event.node_id)) contentIds.push(event.node_id);
    }
    if (contentIds.length > 0) await this.docs.noteChangedRemotely(contentIds);
  }

  private async applyUpsert(node: NodeView): Promise<void> {
    const existing = this.localNodes.get(node.id);
    if (existing !== undefined && node.revision <= existing.revision) return;
    const desiredPath = this.pathForNode(node);
    if (desiredPath === null) return;
    if (existing !== undefined && existing.path !== desiredPath) {
      if (await this.adapter.stat(existing.path) !== null) {
        const occupied = await this.adapter.stat(desiredPath);
        if (occupied !== null && nameKey(existing.path) !== nameKey(desiredPath)) return;
        await this.adapter.rename(existing.path, desiredPath);
        await this.repathSubtree(existing.path, desiredPath);
      }
    } else if (existing === undefined && await this.adapter.stat(desiredPath) === null) {
      await this.createRemoteEntry(node.kind, desiredPath);
    }
    await this.saveView(node, desiredPath);
  }

  private async applyRemoval(nodeId: string): Promise<void> {
    const local = this.localNodes.get(nodeId);
    if (local !== undefined && await this.adapter.stat(local.path) !== null) {
      await this.adapter.trash(local.path);
    }
    await this.removeSubtree(nodeId, true);
    if (!this.removedHooks.has(nodeId)) {
      this.removedHooks.add(nodeId);
      await this.docs.noteRemoved(nodeId);
    }
  }

  private async createRemoteEntry(kind: NodeKind, path: string): Promise<void> {
    if (kind === 'folder') await this.adapter.createFolder(path);
    else if (kind === 'note') await this.adapter.writeText(path, '');
  }

  private async drainPendingRemote(): Promise<void> {
    if (this.pendingRemote.length === 0) return;
    const events = this.pendingRemote.splice(0);
    await this.applyEvents(events);
  }

  private pathForNode(node: NodeView): string | null {
    const parent = node.parent_id === null ? '' : this.index.byId(node.parent_id);
    if (parent === null) return null;
    return childPath(parent, node.name);
  }

  private parentId(path: string): string | null {
    const parent = parentPath(path);
    return parent === '' ? null : this.index.byPath(parent);
  }

  private intentPath(operation: QueuedOp): string | null {
    const local = this.localNodes.get(operation.node_id);
    if (local === undefined) return null;
    if (operation.type === 'create') return local.path;
    if (operation.type === 'rename' && operation.name !== undefined && operation.name !== null) {
      return childPath(parentPath(local.path), operation.name);
    }
    if (operation.type === 'move') {
      const parent = operation.parent_id === null || operation.parent_id === undefined
        ? ''
        : this.index.byId(operation.parent_id);
      return parent === null ? null : childPath(parent, local.name);
    }
    return local.path;
  }

  private async saveView(node: NodeView, path: string): Promise<void> {
    const stats = await this.adapter.stat(path);
    const current = this.localNodes.get(node.id);
    await this.saveLocal({
      id: node.id,
      parentId: node.parent_id,
      name: node.name,
      kind: node.kind,
      revision: node.revision,
      path,
      syncedSha256: node.text_sha256,
      mtime: stats?.mtime ?? current?.mtime ?? 0,
      size: stats?.size ?? current?.size ?? 0,
    });
  }

  private async saveLocal(node: LocalNode): Promise<void> {
    this.localNodes.set(node.id, node);
    this.index.set(node.id, node.path);
    await this.store.putNode(node);
  }

  private async repathSubtree(from: string, to: string): Promise<void> {
    const affected = [...this.localNodes.values()]
      .filter((node) => node.path === from || node.path.startsWith(`${from}/`))
      .sort((left, right) => left.path.length - right.path.length);
    for (const node of affected) {
      await this.saveLocal({ ...node, path: `${to}${node.path.slice(from.length)}` });
    }
  }

  private async removeSubtree(nodeId: string, notify: boolean): Promise<void> {
    const ids = new Set([nodeId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of this.localNodes.values()) {
        if (node.parentId !== null && ids.has(node.parentId) && !ids.has(node.id)) {
          ids.add(node.id);
          changed = true;
        }
      }
    }
    for (const id of ids) {
      const local = this.localNodes.get(id);
      if (local?.kind === 'note' && notify && !this.removedHooks.has(id)) {
        this.removedHooks.add(id);
        await this.docs.noteRemoved(id);
      }
      this.localNodes.delete(id);
      this.index.delete(id);
      await this.store.deleteNode(id);
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryMs = INITIAL_RETRY_MS;
  }
}

function baseName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function pathIdentity(path: string): string {
  return JSON.stringify(path.split('/').map((part) => nameKey(part)));
}

function orderParentsFirst(nodes: NodeView[]): NodeView[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const depth = (node: NodeView): number => {
    let result = 0;
    let parent = node.parent_id;
    const seen = new Set<string>();
    while (parent !== null && !seen.has(parent)) {
      seen.add(parent);
      result++;
      parent = byId.get(parent)?.parent_id ?? null;
    }
    return result;
  };
  return [...nodes].sort((left, right) => depth(left) - depth(right));
}

