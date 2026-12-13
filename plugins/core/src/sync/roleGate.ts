import { nameKey } from '@akashic-records/sync-shared';

import { exactKind } from './accessCleanup';
import type { LocalChange, VaultAdapter } from './adapter';
import type { VaultRole } from './contract';
import { sha256Bytes } from './hash';
import { classify } from './paths';
import { isSharedBinding, type Admission, type Binding, type LocalNode, type LocalStore, type UnsyncableRecord } from './store';

interface RoleGateDeps {
  adapter: VaultAdapter;
  tree: { trackedNodes(): ReadonlyMap<string, LocalNode>; restore(node: LocalNode): Promise<void> };
  store: LocalStore;
  owns?(path: string): boolean;
  notice(message: string): void;
  clock: { now(): number };
}

interface Receipt {
  path: string;
  type: 'write' | 'rename' | 'delete' | 'folder';
  oldPath?: string;
  hash?: Promise<string>;
  text?: string;
  stat?: Promise<{ mtime: number; size: number } | null>;
}

const NOTICE_WINDOW_MS = 10_000;

/** One binding's local-write policy, shared by events, startup and transfer admission. */
export class RoleGate {
  readonly adapter: VaultAdapter;
  private binding: Binding | null = null;
  private shared = false;
  private readonly receipts: Receipt[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly vaultListeners = new Set<(change: LocalChange) => void>();
  private readonly ownEvents = new WeakMap<LocalChange, Receipt | null>();
  private readonly ownText = new Map<string, string>();
  private readonly offVault: () => void;
  private frozen = false;
  restoring = false;
  /** Writable admissions held aside during the read-only retry of an interrupted upgrade. */
  retainedNodeIds: ReadonlySet<string> = new Set();
  private readonly duringRestore: LocalChange[] = [];
  private lastNoticeAt: number | null = null;

  constructor(private readonly deps: RoleGateDeps) {
    const raw = deps.adapter;
    this.offVault = raw.onChange((change) => {
      const receipt: Receipt | undefined = change.type === 'delete' && change.permanentDeleteEcho
        ? { path: change.path, type: 'delete' }
        : this.receipts.find((entry) => this.matches(entry, change));
      if (receipt !== undefined) this.forget(receipt);
      else this.ownText.delete(change.path);
      this.ownEvents.set(change, receipt ?? null);
      if (receipt === undefined && this.restoring) this.duringRestore.push(change);
      for (const listener of this.vaultListeners) listener(change);
    });
    const overrides: Partial<VaultAdapter> = {
      writeText: (path, text) => this.record({ path, type: 'write', text,
        hash: sha256Bytes(new TextEncoder().encode(text)) }, () => raw.writeText(path, text)),
      writeBinary: async (path, bytes) => {
        // FileManager verifies downloaded bytes using its existing byte budget. Echo handling
        // must not allocate a second attachment buffer beside an active transfer.
        let finished!: () => void;
        const done = new Promise<void>((resolve) => { finished = resolve; });
        const receipt: Receipt = { path, type: 'write', stat: done.then(() => raw.stat(path)) };
        this.remember(receipt);
        try {
          await raw.writeBinary(path, bytes);
          finished();
          await receipt.stat;
        } catch (error) { finished(); this.forget(receipt); throw error; }
      },
      processText: async (path, fn) => {
        await raw.processText(path, (current) => {
          const output = fn(current);
          this.remember({ path, type: 'write', ...(output === current ? {} : { text: output }),
            hash: sha256Bytes(new TextEncoder().encode(output)) });
          return output;
        });
      },
      createEmptyFile: async (path) => {
        const receipt: Receipt = { path, type: 'write', text: '', hash: sha256Bytes(new Uint8Array()) };
        this.remember(receipt);
        try {
          const created = await raw.createEmptyFile(path);
          if (!created) this.forget(receipt);
          return created;
        } catch (error) { this.forget(receipt); throw error; }
      },
      createTextFile: async (path, text) => {
        const receipt: Receipt = { path, type: 'write', text, hash: sha256Bytes(new TextEncoder().encode(text)) };
        this.remember(receipt);
        try {
          const created = await raw.createTextFile(path, text);
          if (!created) this.forget(receipt);
          return created;
        } catch (error) { this.forget(receipt); throw error; }
      },
      createFolder: async (path) => {
        if (await raw.pathExists(path)) await raw.createFolder(path);
        else await this.record({ path, type: 'folder' }, () => raw.createFolder(path));
      },
      createFolderExclusive: async (path) => {
        const receipt: Receipt = { path, type: 'folder' };
        this.remember(receipt);
        try {
          const created = await raw.createFolderExclusive(path);
          if (!created) this.forget(receipt);
          return created;
        } catch (error) { this.forget(receipt); throw error; }
      },
      rename: (from, to) => this.record({ path: to, oldPath: from, type: 'rename' }, () => raw.rename(from, to)),
      trash: (path) => this.record({ path, type: 'delete' }, () => raw.trash(path)),
      deleteFile: (path, guard) => this.record({ path, type: 'delete' },
        () => guard ? raw.deleteFile(path, guard) : raw.deleteFile(path)),
      onChange: (listener) => {
        this.vaultListeners.add(listener);
        return () => this.vaultListeners.delete(listener);
      },
    };
    this.adapter = new Proxy(raw, { get: (target, key: keyof VaultAdapter) => {
      const override = overrides[key];
      if (override !== undefined) return override;
      // eslint-disable-next-line @typescript-eslint/unbound-method -- rebound to the original adapter below
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    }, set: (_target, key, value: unknown) => Reflect.set(overrides, key, value) });
  }

  async initialize(binding: Binding): Promise<void> {
    this.binding = binding;
    this.shared = isSharedBinding(binding);
  }

  role(): VaultRole { return this.restoring || this.binding?.accessReset ? 'viewer' : this.binding?.role ?? 'owner'; }
  freeze(): void { this.frozen = true; }

  get pendingRestore(): boolean { return this.duringRestore.length > 0; }

  async drainRestore(): Promise<void> {
    for (const change of this.duringRestore) await this.admit(change);
    this.duringRestore.length = 0;
  }

  dispose(): void {
    this.offVault(); this.receipts.length = 0; this.ownText.clear();
    this.vaultListeners.clear(); this.listeners.clear();
  }

  isOwnText(path: string, text: string): boolean {
    return this.ownText.get(path) === text;
  }
  setRole(role: VaultRole): void {
    if (this.binding === null) return;
    this.binding.role = role;
    this.shared ||= isSharedBinding(this.binding);
    for (const listener of this.listeners) listener();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  async admit(change: LocalChange): Promise<'pass' | 'handled'> {
    if (this.frozen) return 'handled';
    if (!this.shared) return 'pass';
    if (await this.consumeOwnChange(change)) return 'handled';
    const source = this.at(change.type === 'rename' ? change.oldPath : change.path);
    if (this.frozen) return 'handled';
    if (this.role() === 'viewer' && change.type === 'rename' && source !== undefined) {
      this.refusedWrite(source.path);
      if (await this.adapter.pathExists(change.path)) {
        if (!await this.adapter.pathExists(source.path)) await this.adapter.rename(change.path, source.path);
        else if (nameKey(change.path) !== nameKey(source.path) && !this.at(change.path)) {
          await this.discard(change.path);
        }
      }
      await this.restore(source);
      return 'handled';
    }
    if (this.role() !== 'viewer') {
      // Tree operations carry their own admission. A tracked disk edit can
      // otherwise reach a retired manager before an upload or append exists.
      if (source && source.kind !== 'folder' && (change.type === 'modify' || change.type === 'create')) {
        await this.deps.store.mutate({ admitNode: { nodeId: source.id } });
      }
      return 'pass';
    }
    const classification = classify(change.path, change.kind, this.adapter.configDir);
    if (classification === 'excluded' || classification === 'not-synced') return 'handled';
    // The entry now at the event's path: a chained rename can land on a shared entry's path.
    const node = change.type === 'rename' ? this.at(change.path) : source;
    if (change.type === 'delete') {
      if (node !== undefined) {
        this.refusedWrite(node.path);
        await this.restore(node);
      }
    } else {
      // Relisting may already have replaced the event's occupant with the shared entry.
      const kind = await this.visibleKind(change.path);
      if (kind === null) return 'handled';
      if (kind === 'file' && node?.kind === 'note' && node.syncedSha256 != null
        && await sha256Bytes(await this.adapter.readBinary(change.path)) === node.syncedSha256) return 'handled';
      this.refusedWrite(change.path);
      if (node === undefined || node.kind === 'file' || (node.kind === 'folder') !== (kind === 'folder')) {
        await this.discardOccupant(change.path, kind);
      }
      if (node !== undefined) await this.restore(node);
    }
    return 'handled';
  }

  private async visibleKind(path: string): Promise<'file' | 'folder' | null> {
    // The physical listing also sees hidden entries outside the loaded vault index.
    if (await this.adapter.stat(path) === null) return null;
    return this.adapter.exactKind?.(path) ?? exactKind(this.adapter, path);
  }

  /** Only remove visible, owned entries. The adapter rechecks placement and emptiness at deletion. */
  async discard(path: string): Promise<void> {
    const type = classify(path, 'file', this.adapter.configDir);
    if (this.frozen || type === 'excluded' || type === 'not-synced') return;
    const kind = await this.visibleKind(path);
    if (kind !== null) await this.discardOccupant(path, kind);
  }

  private async discardOccupant(path: string, kind: 'file' | 'folder'): Promise<void> {
    if (this.frozen) return;
    const entries = kind === 'file' ? [{ path, kind }] : (await this.adapter.list())
      .filter((entry) => within(entry.path, path)).sort((a, b) => b.path.length - a.path.length);
    await this.removeEntries(entries);
  }

  /** The reset retained only writable admissions from this upgrade. A later viewer edit invalidates the receipt. */
  retainedFileAdmission(row: LocalNode | UnsyncableRecord, stat?: { size: number; mtime: number } | null): Admission | undefined {
    if (this.binding?.upgradeEpoch === undefined || row.admission?.role === 'viewer'
      || this.duringRestore.some((change) => change.path === row.path)) return undefined;
    if ('id' in row) return this.retainedNodeIds.has(row.id) ? row.admission : undefined;
    return row.disk && stat && row.disk.size === stat.size && row.disk.mtime === stat.mtime ? row.admission : undefined;
  }

  async discardUntracked(): Promise<void> {
    const tracked = new Set([...this.deps.tree.trackedNodes().values()].map((node) => nameKey(node.path)));
    const receipts = new Map(this.binding?.upgradeEpoch !== undefined
      ? (await this.deps.store.unsyncable()).map((row) => [row.path, row]) : []);
    const entries = (await this.adapter.list()).filter((entry) => {
      if (tracked.has(nameKey(entry.path))) return false;
      const row = receipts.get(entry.path);
      return !row || entry.kind !== 'file' || !this.retainedFileAdmission(row, entry);
    });
    await this.removeEntries(entries.sort((a, b) => b.path.length - a.path.length));
  }

  private async removeEntries(entries: { path: string; kind: 'file' | 'folder' }[]): Promise<void> {
    if (!entries.length) return;
    const [local, nodes] = await Promise.all([this.deps.store.unsyncable(), this.deps.store.nodes()]);
    const protectedPaths = [...local.filter((row) => row.reason === 'preserved-local'), ...nodes.filter((node) => node.mount)];
    for (const { path, kind } of entries) {
      const type = classify(path, kind, this.adapter.configDir);
      if (!path || this.frozen || type === 'excluded' || type === 'not-synced'
        || this.deps.owns?.(path) === false || protectedPaths.some((row) => within(path, row.path))) continue;
      if (kind === 'folder') {
        const listing = await this.adapter.listPath(path);
        if (listing.files.length || listing.folders.length) continue;
      }
      this.refusedWrite(path);
      await this.adapter.removePermanent(path, kind);
    }
  }

  /**
   * A refused delete brings back only what is missing on disk; mounts keep their folder, not content.
   * With `failed`, a failing entry is reported there and the rest are still restored.
   */
  restoreDeletedSubtree(node: LocalNode, mounts: readonly LocalNode[] = [],
    failed?: (error: unknown) => void): Promise<void> {
    return this.restore(node, mounts, true, failed);
  }

  refusedDelete(name: string): void {
    this.deps.notice(`‘${name}’ has its own sharing. Only its owner or a manager can delete it.`);
  }

  private at(path: string): LocalNode | undefined {
    return [...this.deps.tree.trackedNodes().values()].find((node) => nameKey(node.path) === nameKey(path));
  }
  private async restore(node: LocalNode, mounts: readonly LocalNode[] = [], missingOnly = false,
    failed?: (error: unknown) => void): Promise<void> {
    const mountIds = new Set(mounts.map((entry) => entry.id));
    const nodes = [...new Map([node, ...this.deps.tree.trackedNodes().values(), ...mounts]
      .map((entry) => [entry.id, entry])).values()]
      .filter((entry) => entry.id === node.id || entry.path.startsWith(`${node.path}/`))
      .sort((a, b) => a.path.length - b.path.length);
    for (const entry of nodes) {
      try {
        if (entry.kind === 'folder') await this.adapter.createFolder(entry.path);
        else if (!mountIds.has(entry.id) && !(missingOnly && await this.adapter.stat(entry.path) !== null)) {
          await this.deps.tree.restore(entry);
        }
      } catch (error) {
        if (failed === undefined) throw error;
        failed(error);
      }
    }
  }

  refusedWrite(path: string): void {
    if (this.frozen || this.binding?.accessReset) return;
    // An edit attempt in a read-only vault would otherwise notify on every keystroke: at most
    // one notice per window (global, not per file); a later attempt shows it again.
    const now = this.deps.clock.now();
    if (this.lastNoticeAt !== null && now - this.lastNoticeAt >= 0 && now - this.lastNoticeAt < NOTICE_WINDOW_MS) return;
    this.lastNoticeAt = now;
    this.deps.notice(`${path.split('/').at(-1)!} can't be synced (view only).`);
  }
  private remember(receipt: Receipt): void {
    if (receipt.text !== undefined) this.ownText.set(receipt.path, receipt.text);
    this.receipts.push(receipt);
    if (this.receipts.length > 1024) this.receipts.shift();
  }
  private forget(receipt: Receipt): void {
    const index = this.receipts.indexOf(receipt);
    if (index >= 0) this.receipts.splice(index, 1);
  }
  private async record(receipt: Receipt, action: () => Promise<void>): Promise<void> {
    this.remember(receipt);
    try { await action(); } catch (error) { this.forget(receipt); throw error; }
  }
  private async consumeOwnChange(change: LocalChange): Promise<boolean> {
    const captured = this.ownEvents.get(change);
    this.ownEvents.delete(change);
    const receipts = captured === null ? [] : captured === undefined
      ? this.receipts.filter((entry) => this.matches(entry, change)) : [captured];
    if (receipts.length === 0) return false;
    for (const receipt of receipts) this.forget(receipt);
    if (receipts[0]!.stat !== undefined) {
      const expected = await receipts[0]!.stat;
      const current = await this.adapter.stat(change.path);
      return current === null || expected !== null && expected !== undefined
        && current.mtime === expected.mtime && current.size === expected.size;
    }
    if (receipts[0]!.hash !== undefined) {
      if (!await this.adapter.pathExists(change.path)) return true;
      const hash = await sha256Bytes(await this.adapter.readBinary(change.path));
      const expected = await Promise.all([...receipts,
        ...this.receipts.filter((entry) => entry.path === change.path && entry.type === 'write')]
        .flatMap((receipt) => receipt.hash === undefined ? [] : [receipt.hash]));
      return expected.includes(hash);
    }
    return true;
  }
  private matches(entry: Receipt, change: LocalChange): boolean {
    return entry.path === change.path && (
      entry.type === 'write' && change.kind === 'file' && (change.type === 'create' || change.type === 'modify')
      || entry.type === 'folder' && change.type === 'create' && change.kind === 'folder'
      || entry.type === 'delete' && change.type === 'delete'
      || entry.type === 'rename' && change.type === 'rename' && entry.oldPath === change.oldPath);
  }
}

function within(path: string, parent: string): boolean {
  const key = nameKey(path);
  const root = nameKey(parent);
  return key === root || key.startsWith(`${root}/`);
}
