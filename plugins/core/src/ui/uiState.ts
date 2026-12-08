import type { SessionState } from '../account/session';
import type { ConnectionSnapshot } from '../client/connection';
import type { Invitation, Person } from '../sync/contract';
import type { EngineStatus, SyncEngine } from '../sync/engine';
import type { RootRecord } from '../sync/registry';
import type { RootKind, RootRole } from '../sync/rootsContract';
import type { TransferView } from '../sync/transferLane';

export type AkashicAccountView =
  | { kind: 'signed-out' }
  | { kind: 'signed-in'; displayName: string; deviceName: string };

export type OverallState =
  | 'signed-out'
  | 'off'
  | 'starting'
  | 'syncing'
  | 'paused'
  | 'synced'
  | 'offline'
  | 'error';

export interface OverallView {
  state: OverallState;
  done: number;
  total: number;
}

export interface StorageView {
  used: number;
  total: number;
}

export interface RootView {
  rootId: string;
  name: string;
  kind: RootKind;
  role: RootRole;
  ownerName: string;
  path: string;
  state: EngineStatus['aggregate']['state'];
}

export interface AkashicUiStateReader {
  readonly account: AkashicAccountView;
  readonly connection: ConnectionSnapshot;
  readonly roots: readonly RootView[];
  readonly transfers: readonly TransferView[];
  readonly overall: OverallView;
  readonly invitations: readonly Invitation[];
  readonly storage: StorageView | null;
  peopleFor(rootId: string): Promise<readonly Person[]>;
  rootIdForPath(path: string): string | null;
  subscribe(listener: () => void): () => void;
}

export interface AkashicUiStateHost {
  sessionState(): SessionState;
  connectionSnapshot(): ConnectionSnapshot;
  engine(): SyncEngine | null;
  rootRecords(): Promise<RootRecord[]>;
  invitations(): readonly Invitation[];
  people(rootId: string): Promise<readonly Person[]>;
  rootIdForPath(path: string): string | null;
  subscribeSession(listener: () => void): () => void;
  subscribeConnection(listener: () => void): () => void;
  subscribeUi(listener: () => void): () => void;
  subscribeInvitations(listener: () => void): () => void;
}

/** Immutable account-scoped projection shared by every Task 10 UI surface. */
export class AkashicUiState implements AkashicUiStateReader {
  account: AkashicAccountView = { kind: 'signed-out' };
  connection: ConnectionSnapshot;
  roots: readonly RootView[] = [];
  transfers: readonly TransferView[] = [];
  overall: OverallView = { state: 'signed-out', done: 0, total: 0 };
  invitations: readonly Invitation[] = [];
  storage: StorageView | null = null;

  private readonly listeners = new Set<() => void>();
  private readonly cleanups: Array<() => void>;
  private refreshGeneration = 0;
  private disposed = false;

  constructor(private readonly host: AkashicUiStateHost) {
    this.connection = host.connectionSnapshot();
    const refresh = (): void => { void this.refresh(); };
    this.cleanups = [
      host.subscribeSession(refresh),
      host.subscribeConnection(refresh),
      host.subscribeUi(refresh),
      host.subscribeInvitations(refresh),
    ];
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.refreshGeneration;
    const session = this.host.sessionState();
    const engine = this.host.engine();
    const status = engine?.status() ?? null;

    this.account = session.kind === 'signed_in'
      ? { kind: 'signed-in', displayName: session.user.display_name, deviceName: session.deviceName }
      : { kind: 'signed-out' };
    this.connection = this.host.connectionSnapshot();
    this.invitations = session.kind === 'signed_in'
      ? this.host.invitations().map((invitation) => ({ ...invitation }))
      : [];
    this.transfers = session.kind === 'signed_in' && engine !== null
      ? engine.transfers().map((transfer) => ({ ...transfer }))
      : [];
    this.overall = overallView(this.account, status, this.transfers);
    const aggregateStorage = status?.aggregate.files.storage ?? null;
    this.storage = session.kind === 'signed_in' && aggregateStorage !== null
      ? { used: aggregateStorage.usedBytes, total: aggregateStorage.quotaBytes }
      : null;
    if (session.kind !== 'signed_in' || engine === null || status === null) this.roots = [];
    this.emit();

    if (session.kind !== 'signed_in' || engine === null || status === null) return;
    const visible = new Set(status.roots.keys());
    let records: RootRecord[];
    try {
      records = await this.host.rootRecords();
    } catch {
      return;
    }
    if (this.disposed || generation !== this.refreshGeneration || this.host.engine() !== engine) return;
    this.roots = records
      .filter(({ rootId }) => visible.has(rootId))
      .map((record) => rootView(record, status))
      .sort((left, right) => left.path.localeCompare(right.path) || left.rootId.localeCompare(right.rootId));
    this.emit();
  }

  async peopleFor(rootId: string): Promise<readonly Person[]> {
    if (this.account.kind !== 'signed-in' || !this.roots.some((root) => root.rootId === rootId)) return [];
    const people = await this.host.people(rootId);
    if (this.disposed || !this.roots.some((root) => root.rootId === rootId)) return [];
    return people.map((person) => ({ ...person }));
  }

  rootIdForPath(path: string): string | null {
    if (this.account.kind !== 'signed-in') return null;
    const rootId = this.host.rootIdForPath(path);
    return rootId !== null && this.roots.some((root) => root.rootId === rootId) ? rootId : null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.refreshGeneration++;
    for (const cleanup of this.cleanups) cleanup();
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

function rootView(record: RootRecord, status: EngineStatus): RootView {
  return {
    rootId: record.rootId,
    name: record.name,
    kind: record.kind,
    role: record.role,
    ownerName: record.ownerName,
    path: record.path,
    state: status.roots.get(record.rootId)?.state ?? 'off',
  };
}

function overallView(
  account: AkashicAccountView,
  status: EngineStatus | null,
  transfers: readonly TransferView[],
): OverallView {
  if (account.kind === 'signed-out') return { state: 'signed-out', done: 0, total: 0 };
  const done = transfers.reduce((total, transfer) => total + transfer.done, 0);
  const total = transfers.reduce((sum, transfer) => sum + transfer.total, 0);
  if (transfers.some(({ state }) => state === 'failed')) return { state: 'error', done, total };
  if (transfers.length > 0) {
    return {
      state: transfers.every(({ state }) => state === 'paused') ? 'paused' : 'syncing',
      done,
      total,
    };
  }
  const state = status?.aggregate.state ?? 'off';
  return {
    state: state === 'live' ? 'synced' : state,
    done,
    total,
  };
}
