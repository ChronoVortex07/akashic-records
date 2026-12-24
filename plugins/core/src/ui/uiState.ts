import type { SessionState } from '../account/session';
import type { ConnectionSnapshot } from '../client/connection';
import type { Invitation, Person } from '../sync/contract';
import type { EngineStatus, SyncEngine } from '../sync/engine';
import type { RootRecord } from '../sync/registry';
import type { RootKind, RootRole } from '../sync/rootsContract';
import type { TransferView } from '../sync/transferLane';

export type AkashicAccountView =
  | { kind: 'signed-out' }
  | { kind: 'signed-in'; userId: string; displayName: string; deviceName: string };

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

export type AkashicUiChange =
  | { type: 'state' }
  /** `rootId` null: any root's people may have changed. */
  | { type: 'people'; rootId: string | null; generation: number };

export interface RootView {
  rootId: string;
  name: string;
  kind: RootKind;
  role: RootRole;
  leadRootId?: string | null;
  ownerName: string;
  path: string;
  state: EngineStatus['aggregate']['state'];
  notUploaded: number;
}

export interface AkashicUiStateReader {
  readonly generation: number;
  readonly account: AkashicAccountView;
  readonly connection: ConnectionSnapshot;
  readonly roots: readonly RootView[];
  readonly transfers: readonly TransferView[];
  readonly overall: OverallView;
  readonly invitations: readonly Invitation[];
  readonly storage: StorageView | null;
  peopleFor(rootId: string): Promise<readonly Person[]>;
  rootIdForPath(path: string): string | null;
  isLocalItem(path: string): boolean;
  subscribe(listener: (change: AkashicUiChange) => void): () => void;
}

export interface AkashicUiStateHost {
  generation(): number;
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
  generation: number;
  account: AkashicAccountView = { kind: 'signed-out' };
  connection: ConnectionSnapshot;
  roots: readonly RootView[] = [];
  transfers: readonly TransferView[] = [];
  overall: OverallView = { state: 'signed-out', done: 0, total: 0 };
  invitations: readonly Invitation[] = [];
  storage: StorageView | null = null;

  private readonly listeners = new Set<(change: AkashicUiChange) => void>();
  private readonly cleanups: Array<() => void>;
  private refreshGeneration = 0;
  private projectedEngine: SyncEngine | null = null;
  private disposed = false;

  constructor(private readonly host: AkashicUiStateHost) {
    this.generation = host.generation();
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
    const refreshGeneration = ++this.refreshGeneration;
    const accountGeneration = this.host.generation();
    const session = this.host.sessionState();
    const engine = this.host.engine();
    const status = engine?.status() ?? null;
    const projectionChanged = accountGeneration !== this.generation || engine !== this.projectedEngine;
    this.generation = accountGeneration;
    this.projectedEngine = engine;

    this.account = session.kind === 'signed_in'
      ? {
        kind: 'signed-in',
        userId: session.user.id,
        displayName: session.user.display_name,
        deviceName: session.deviceName,
      }
      : { kind: 'signed-out' };
    this.connection = this.host.connectionSnapshot();
    this.invitations = session.kind === 'signed_in'
      ? this.host.invitations().map((invitation) => ({ ...invitation }))
      : [];
    this.transfers = session.kind === 'signed_in' && engine !== null
      ? engine.transfers().map((transfer) => ({ ...transfer }))
      : [];
    this.overall = overallView(this.account, status, this.transfers);
    const storage = status?.accountStorage ?? null;
    this.storage = session.kind === 'signed_in' && storage !== null
      ? { used: storage.usedBytes, total: storage.quotaBytes }
      : null;
    const visible = session.kind === 'signed_in' && engine !== null && status !== null
      ? new Set(status.roots.keys())
      : null;
    this.roots = visible === null || projectionChanged
      ? []
      : this.roots.filter(({ rootId }) => visible.has(rootId));
    this.emit();

    if (visible === null || engine === null || status === null) return;
    let records: RootRecord[];
    try {
      records = await this.host.rootRecords();
    } catch {
      if (this.isCurrent(refreshGeneration, accountGeneration, engine)) {
        this.roots = [];
        this.emit();
      }
      return;
    }
    if (!this.isCurrent(refreshGeneration, accountGeneration, engine)) return;
    this.roots = records
      .filter(({ rootId }) => visible.has(rootId))
      .map((record) => rootView(record, status))
      .sort((left, right) => left.path.localeCompare(right.path) || left.rootId.localeCompare(right.rootId));
    this.emit();
  }

  async peopleFor(rootId: string): Promise<readonly Person[]> {
    const generation = this.generation;
    const engine = this.projectedEngine;
    if (
      this.account.kind !== 'signed-in' || engine === null
      || this.host.generation() !== generation || this.host.engine() !== engine
      || !this.roots.some((root) => root.rootId === rootId)
    ) return [];
    const people = await this.host.people(rootId);
    if (
      this.disposed || this.generation !== generation || this.host.generation() !== generation
      || this.projectedEngine !== engine || this.host.engine() !== engine
      || !this.roots.some((root) => root.rootId === rootId)
    ) return [];
    return people.map((person) => ({ ...person }));
  }

  peopleChanged(rootId: string, generation: number): void {
    if (
      this.disposed || generation !== this.generation || this.host.generation() !== generation
      || !this.roots.some((root) => root.rootId === rootId)
    ) return;
    this.emit({ type: 'people', rootId, generation });
  }

  allPeopleChanged(generation: number): void {
    if (this.disposed || generation !== this.generation || this.host.generation() !== generation) return;
    this.emit({ type: 'people', rootId: null, generation });
  }

  rootIdForPath(path: string): string | null {
    if (
      this.account.kind !== 'signed-in' || this.projectedEngine === null
      || this.host.generation() !== this.generation || this.host.engine() !== this.projectedEngine
    ) return null;
    const rootId = this.host.rootIdForPath(path);
    return rootId !== null && this.roots.some((root) => root.rootId === rootId) ? rootId : null;
  }

  isLocalItem(path: string): boolean {
    if (
      this.account.kind !== 'signed-in' || this.projectedEngine === null
      || this.host.generation() !== this.generation || this.host.engine() !== this.projectedEngine
    ) return false;
    return this.projectedEngine.localItemForPath(path) !== null;
  }

  subscribe(listener: (change: AkashicUiChange) => void): () => void {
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

  private emit(change: AkashicUiChange = { type: 'state' }): void {
    for (const listener of this.listeners) listener(change);
  }

  private isCurrent(refreshGeneration: number, accountGeneration: number, engine: SyncEngine): boolean {
    return !this.disposed && refreshGeneration === this.refreshGeneration
      && accountGeneration === this.generation && accountGeneration === this.host.generation()
      && engine === this.projectedEngine && engine === this.host.engine();
  }
}

function rootView(record: RootRecord, status: EngineStatus): RootView {
  const root = status.roots.get(record.rootId);
  return {
    rootId: record.rootId,
    name: record.name,
    kind: record.kind,
    role: record.role,
    leadRootId: record.leadRootId,
    ownerName: record.ownerName,
    path: record.path,
    state: root?.state ?? 'off',
    notUploaded: root?.notUploaded ?? 0,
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
  const rootStates = [...(status?.roots.values() ?? [])].map(({ state }) => state);
  for (const state of ['error', 'signed-out', 'offline', 'starting', 'off'] as const) {
    if (rootStates.includes(state)) return { state, done, total };
  }
  if (transfers.length > 0) {
    return {
      state: transfers.every(({ state }) => state === 'paused') ? 'paused' : 'syncing',
      done,
      total,
    };
  }
  if (
    status !== null && (
      status.aggregate.queued > 0
      || status.aggregate.notUploaded > 0
      || status.aggregate.pendingDocumentUpdates > 0
      || status.aggregate.files.queued > 0
    )
  ) return { state: 'syncing', done, total };
  if (rootStates.length > 0 && rootStates.every((state) => state === 'live')) {
    return { state: 'synced', done, total };
  }
  const state = status?.aggregate.state ?? 'off';
  return { state: state === 'live' ? 'synced' : state, done, total };
}
