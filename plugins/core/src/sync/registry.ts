import { ID_PATTERN, nameKey, newId, validateName } from '@akashic-records/sync-shared';

import { containsPath, overlaps, placementRenames, samePlacement } from './accessCleanup';
import { pathKey } from './paths';
import type { LocalChange, PlacementIdentity, RawVaultAdapter } from './adapter';
import type { RootKind, RootRole } from './rootsContract';
import { isFolderCtimes, legacyLocalPaths, openLocalStore, withoutLegacyFields, type Binding, type LocalStore, type SubtreeIdentity } from './store';

export const DATABASE_VERSION = 1;
const ROOTS = 'roots';
const LOCAL_ITEMS = 'localItems';
const DOWNLOAD_MODES = 'downloadModes';
const META = 'meta';
const ROOT_ID = 'rootId';
const ACCOUNT_CURSOR = 'accountCursor';
const AUTO_ADD = 'autoAdd';
const STOPPED_ROOTS = 'stoppedRoots';
const STOP_REQUESTS = 'stopRequests';
const STOP_VERSIONS = 'stopVersions';
const LOCAL_PATHS = 'localPaths';
const INCLUDE_PATHS = 'includePaths';
const DEFERRED_VAULT_CHANGES = 'deferredVaultChanges';
const ADOPTIONS = 'adoptions';
const CLEANUPS = 'cleanups';
const CREATED_FOLDERS = 'createdFolders';
const REGISTRY_PREFIX = 'akashic-records-vault:';
const LEGACY_STORE_PREFIX = 'akashic-records-sync:';
const BACKUP_FOLDER = 'Akashic Records backups';
const LEGACY_MIGRATION = 'legacyMigration';
const READ_MIGRATION_STATE = Symbol('readMigrationState');
const WRITE_MIGRATION_STATE = Symbol('writeMigrationState');
const BINDING_PATHS_MIGRATED = 'bindingPathsMigrated';
const VAULT_RESERVATIONS_MIGRATED = 'vaultReservationsMigrated';
const UNSCOPED_IMPORTED = 'unscopedImported';

export type RootState = 'active' | 'setting-up' | 'leaving';
export type DownloadMode = 'available-offline' | 'notes-downloaded';

export interface Adoption {
  rootId: string;
  fromRootId: string;
  mountNodeId: string;
  kind: RootKind;
  step: 'copying' | 'copied';
}

export interface RootRecord {
  rootId: string;
  name: string;
  kind: RootKind;
  role: RootRole;
  ownerName: string;
  leadRootId?: string | null;
  storeName: string;
  path: string;
  /** Last verified address when different from the account placement.
   * Older builds wrote null on detachment. Never a sweep target. */
  physicalPath?: string | null;
  /** A different folder was observed occupying the detached top's name.
   * Its creation time can veto a cold binding, never prove a location. */
  rejectedFolderCtime?: number;
  /** Legacy Leave evidence, ignored on recovery. */
  lossFolderCtimes?: Record<string, number>;
  state: RootState;
  mount?: { parentRootId: string; mountNodeId: string };
  /** Task 7 adopts the parent's durable subtree before this runtime may start. */
  adoptionNeeded?: true;
  /** Re-placement must restore the tracked files before this obligation can be cleared. */
  restorePending?: true;
  pendingPlacement?: PendingPlacement;
}

export type CleanupReason = 'removed' | 'left' | 'stop' | 'remote-delete' | 'owner-trash';
export interface StopRequest { rootId: string; storeName: string; boundAt?: number }
export type StopVersions = Readonly<Record<string, number>>;
export interface Activation {
  since?: StopVersions;
  explicit?: boolean;
  /** Preflight a proposed placement before changing the vault. */
  prospective?: boolean;
  /** An authenticated regrant resolves exactly this loss with the new placement. */
  regrant?: string;
}
export class ActivationBlocked extends Error {
  constructor() { super('Root stopped or awaiting cleanup'); }
}
export interface SurvivorMove {
  rootId: string;
  from: string;
  to: string;
}

/** Exists only for the current locked relocation. Never written to the registry. */
export interface CleanupRebase {
  intent: CleanupIntent;
  vacated: readonly string[];
  parentPath: string;
  reservations: string[];
}

export interface CleanupIntent {
  id: string;
  reason: CleanupReason;
  leadRootId: string;
  roots: RootRecord[];
  count: number;
  /** Frozen subset for a tracked-only retry. Older journals only saved the full count. */
  trackedCount?: number;
  /** An existing binding must still belong to the original installation on retry. */
  boundAt?: Record<string, number>;
  /** Legacy journals only. A timestamp cannot identify a folder. */
  folderCtimes?: Record<string, number>;
  moves: SurvivorMove[];
  /** Written before removing a top. A retry can check absence, never enter it. */
  sealed?: string[];
  /** Never traverse a swept path again. Store retirement still requires a fresh absence check. */
  swept?: string[];
  /** Lost the registry row before confirmation. Never grant a whole-placement sweep. */
  restricted?: true;
  /** Resolved by a regrant. Only these original participants can become survivors. */
  retained?: string[];
  cleared: string[];
  noticeClaimed: boolean;
}

interface CreatedFolder { path: string; ctime: number | null }

export interface PendingPlacement {
  /** Last settled path before this chain of unpublished local moves. */
  baseline?: string;
  intentId: string;
  path: string;
  name?: string;
  /** Pending account reconciliation. A settled publication retries only the server read. */
  reconcile?: 'deferred' | 'published' | 'failed';
}

export interface PendingLocalItem {
  rootId: string;
  rel: string;
  preparing?: boolean;
  including?: true;
  includeId?: string;
}

export interface DeferredVaultChange {
  id: string;
  change: LocalChange;
}

export interface AccountScope {
  serviceUrl: string;
  userId: string;
}

export function serviceIdentity(serviceUrl: string): string {
  const url = new URL(serviceUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Invalid sync service URL');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

export function accountScopeKey(scope: AccountScope): string {
  return encodeURIComponent(JSON.stringify([serviceIdentity(scope.serviceUrl), scope.userId]));
}

/** Only the successful claimant can cancel, and only before the destructive call. */
export type CancelUnusedSeal = () => Promise<void>;

export interface VaultPlacement {
  own: boolean;
  root: RootRecord;
  identity: PlacementIdentity | null;
  replacement?: PlacementIdentity;
  /** Only a new installation may bind from an ordinary vault create event. */
  awaitingCreation?: boolean;
}

export interface VaultPlacements {
  bindings: Map<string, VaultPlacement>;
  foreignReservations: string[];
}

type RegistrationListener = (key: string, root: RootRecord, own: boolean) => void;

function placementKey(database: string, root: RootRecord) {
  return JSON.stringify([database, root.rootId, root.storeName, root.kind]);
}

export function replacementAt(binding: VaultPlacement, adapter: RawVaultAdapter): PlacementIdentity | null {
  const { identity, root, replacement } = binding;
  if (root.kind !== 'folder' || !identity || identity.currentPath() !== null ||
    replacement?.currentPath() === identity.lastPath) return null;
  return adapter.placementIdentity(identity.lastPath, 'folder');
}

export interface Registry {
  readonly placementRevision: number;
  onRegistration(listener: RegistrationListener): () => void;
  vaultPlacements(adapter?: RawVaultAdapter, previous?: VaultPlacements): Promise<VaultPlacements>;
  foreignPlacementPaths(): Promise<string[]>;
  setLeavePending(rootId: string, pending: boolean): Promise<void>;
  leavePending(rootId: string): Promise<boolean>;
  pendingCleanups(): Promise<CleanupIntent[]>;
  retireCleanupPublication(intentId: string, root: RootRecord): Promise<RootRecord>;
  /** Progress is idempotent. Move reservations and top removals each have a single claimant. */
  putCleanup(intent: CleanupIntent, claimRootId?: string, sealRootId?: string, stop?: StopRequest): Promise<void | CancelUnusedSeal>;
  completeCleanup(id: string): Promise<void>;
  claimCleanupNotice(id: string): Promise<boolean>;
  /** The host supplies the physical creation time for every ownership check. */
  folderCreatedAt?: RawVaultAdapter['folderCreatedAt'];
  createdFolders(): Promise<string[]>;
  setCreatedFolder(path: string, created: boolean): Promise<void>;
  pendingAdoptions(): Promise<Adoption[]>;
  beginAdoption(adoption: Adoption): Promise<void>;
  markAdoptionCopied(rootId: string): Promise<void>;
  completeAdoption(rootId: string): Promise<void>;
  adoptSubtreeRows(adoption: Adoption, subtree: SubtreeIdentity): Promise<void>;
  readonly scope?: AccountScope;
  stopped(rootId: string): Promise<boolean>;
  stopVersions(): Promise<StopVersions>;
  checkActivation(record: RootRecord, activation?: Activation): Promise<void>;
  stoppedPlaceholders(rootId: string): Promise<string[]>;
  setStoppedPlaceholders(rootId: string, paths: string[]): Promise<void>;
  pendingStops(): Promise<StopRequest[]>;
  deferMountedStop(request: StopRequest): Promise<void>;
  setStopped(rootId: string, stopped: boolean, request?: StopRequest): Promise<void>;
  close(): void;
  roots(): Promise<RootRecord[]>;
  putRoot(record: RootRecord, replacing?: RootRecord, activation?: Activation): Promise<void>;
  deleteRoot(rootId: string, options?: { placementGone?: boolean }): Promise<void>;
  localItems(rootId: string): Promise<string[]>;
  prepareLocalItem(rootId: string, rel: string): Promise<void>;
  addLocalItem(rootId: string, rel: string): Promise<void>;
  pendingLocalItems(): Promise<PendingLocalItem[]>;
  completeLocalItem(rootId: string, rel: string): Promise<void>;
  beginInclude(rootId: string, rel: string): Promise<string | undefined>;
  completeInclude(rootId: string, rel: string, includeId?: string): Promise<void>;
  cancelInclude(rootId: string, rel: string): Promise<void>;
  /** Unscoped vault reservations survive root removal and account/service switches. */
  localPaths(): Promise<string[]>;
  /** Inclusion protection also excludes a different placement at or below the item itself. */
  includePaths(): Promise<string[]>;
  reserveLocalPath(path: string): Promise<void>;
  releaseLocalPath(path: string): Promise<void>;
  /** Protects moved local paths durably before publishing the moved placements. */
  rebasePaths(from: string, to: string, updated?: RootRecord, cleanup?: CleanupRebase, activation?: Activation): Promise<void>;
  deferredVaultChanges(): Promise<DeferredVaultChange[]>;
  deferVaultChanges(changes: readonly LocalChange[], includeDeletes?: boolean): Promise<void>;
  completeVaultChange(id: string): Promise<void>;
  downloadMode(rootId: string, folderNodeId: string): Promise<DownloadMode | null>;
  setDownloadMode(rootId: string, folderNodeId: string, mode: DownloadMode): Promise<void>;
  accountCursor(): Promise<number>;
  setAccountCursor(cursor: number): Promise<void>;
  autoAdd(): Promise<boolean>;
  setAutoAdd(enabled: boolean): Promise<void>;
}

export type MigrationBackupWriter = (path: string, contents: string) => Promise<void>;

interface LocalItemRecord {
  key: string;
  rootId: string;
  rel: string;
  pendingDelete?: boolean;
  preparing?: boolean;
  including?: true;
  includeId?: string;
}

interface DownloadModeRecord {
  key: string;
  rootId: string;
  folderNodeId: string;
  mode: DownloadMode;
}

interface MetaRecord {
  key: string;
  value: unknown;
}

interface MigrationState {
  backupComplete: boolean;
  migrationComplete: boolean;
}

interface MigrationRegistry extends Registry {
  [READ_MIGRATION_STATE](): Promise<MigrationState>;
  [WRITE_MIGRATION_STATE](state: MigrationState): Promise<void>;
}

// Scoped connections can outlive sign-out. Share invalidation across them.
interface VaultState {
  revision: number;
  listeners: Set<(name: string, root: RootRecord) => void>;
}
const states = new WeakMap<IDBFactory, Map<string, VaultState>>();

class IndexedDbRegistry implements Registry {
  private boundaryTail: Promise<unknown> = Promise.resolve();
  private readonly state: VaultState;
  folderCreatedAt?: Registry['folderCreatedAt'];

  constructor(
    private readonly database: IDBDatabase,
    private readonly vaultDatabase: IDBDatabase,
    readonly scope?: AccountScope,
    private readonly migrationVault?: MigrationVault,
    private readonly factory?: IDBFactory,
  ) {
    const vaults = (factory ? states.get(factory) : undefined) ?? new Map<string, VaultState>();
    this.state = vaults.get(vaultDatabase.name) ?? { revision: 0, listeners: new Set() };
    vaults.set(vaultDatabase.name, this.state);
    if (factory) states.set(factory, vaults);
  }

  get placementRevision(): number {
    return this.state.revision;
  }

  private invalidatePlacements(): void {
    this.state.revision++;
  }

  /** Capture a newly registered object before the next vault move, even
   * when another account made the registration and immediately closed. */
  onRegistration(listener: RegistrationListener): () => void {
    const notify = (name: string, root: RootRecord) => listener(placementKey(name, root), root, name === this.database.name);
    this.state.listeners.add(notify);
    return () => this.state.listeners.delete(notify);
  }

  /** Read every installation, including unopened accounts. Sample the live object
   * inside the row's transaction so a late save cannot resurrect a retired root
   * or overwrite a newer path. Never rebind a detached object to its replacement. */
  async vaultPlacements(adapter?: RawVaultAdapter, previous?: VaultPlacements): Promise<VaultPlacements> {
    if (!this.factory) throw new Error('Missing vault registry');
    const vault = this.vaultDatabase.name;
    const bindings = new Map<string, VaultPlacement>();
    const recovering = new Set<string>();
    const foreignReservations: string[] = [];
    const scoped = new Set<string>();
    // Never await a physical stat inside an IndexedDB transaction. A same-name
    // occupant seen while the old handle is dead is known to be a replacement.
    const replacements = new Map<string, { identity: PlacementIdentity; ctime?: number }>();
    if (adapter && previous) for (const [key, prior] of previous.bindings) {
      const identity = replacementAt(prior, adapter);
      if (!identity) continue;
      const ctime = await adapter.folderCreatedAt?.(identity.lastPath).catch(() => null);
      replacements.set(key, { identity, ctime: ctime ?? undefined });
    }
    const databases = new Set((await this.factory.databases()).flatMap(({ name }) =>
      name?.startsWith(vault + ':') ? [name] : []));
    if (this.database.name !== vault) databases.add(this.database.name);
    for (const name of [...databases, vault]) {
      const own = name === this.database.name;
      const source = own ? this.database : name === vault ? this.vaultDatabase : await openDatabase(name, this.factory);
      try {
        const tx = source.transaction([ROOTS, META], adapter ? 'readwrite' : 'readonly');
        const roots = tx.objectStore(ROOTS);
        const [rows, journals, deferred] = await Promise.all([
          requestResult(roots.getAll()), requestResult(tx.objectStore(META).get(CLEANUPS)),
          own ? undefined : requestResult(tx.objectStore(META).get(DEFERRED_VAULT_CHANGES)),
        ]);
        if (!Array.isArray(rows) || !rows.every(isRootRecord)) throw new Error('Invalid vault placements');
        const cleanups = cleanupRecords((journals as MetaRecord | undefined)?.value);
        if (own) for (const intent of cleanups) {
          if (intent.reason === 'stop' || intent.reason === 'owner-trash' || intent.restricted) continue;
          for (const root of intent.roots) {
            if (root.kind === 'folder' && !intent.cleared.includes(root.rootId)) {
              recovering.add(placementKey(name, root));
            }
          }
        }
        const foreignTops: string[] = [];
        for (const root of rows) {
          // A crash between scoped import and retiring the old copy can leave both rows.
          const installation = JSON.stringify([root.rootId, root.storeName]);
          if (name === vault && scoped.has(installation)) continue;
          if (name !== vault) scoped.add(installation);
          const key = placementKey(name, root);
          const path = root.physicalPath ?? root.path;
          const prior = previous?.bindings.get(key);
          const awaitingCreation = prior?.awaitingCreation === true && !prior.identity;
          // Never reconstruct a lost object from the occupant at its address.
          const identity = prior && !awaitingCreation ? prior.identity : recovering.has(key) ? null : path === '' && root.kind === 'folder'
            ? { currentPath: () => '', lastPath: '' } : adapter?.placementIdentity(path, root.kind) ?? null;
          const live = identity?.currentPath();
          const current = live ?? identity?.lastPath ?? path;
          const observed = replacements.get(key);
          const rejected = prior && live != null ? undefined : observed?.ctime ?? root.rejectedFolderCtime;
          if (adapter && (current !== path || root.physicalPath === null || root.rejectedFolderCtime !== rejected)) {
            if (current === root.path) delete root.physicalPath;
            else root.physicalPath = current;
            if (rejected === undefined) delete root.rejectedFolderCtime;
            else root.rejectedFolderCtime = rejected;
            roots.put(root);
          }
          bindings.set(key, { own, root, identity, awaitingCreation, replacement: observed?.identity ?? prior?.replacement });
          if (!own) {
            foreignTops.push(root.path);
            if (root.pendingPlacement) foreignReservations.push(root.pendingPlacement.path);
          }
        }
        if (!own) {
          const changes = ((deferred as MetaRecord | undefined)?.value ?? []) as DeferredVaultChange[];
          foreignReservations.push(...placementRenames(foreignTops, changes.map(({ change }) => change)));
          for (const journal of cleanups) {
            for (const move of journal.moves) foreignReservations.push(move.from, move.to);
          }
        }
        await transactionDone(tx);
      } finally {
        if (!own && source !== this.vaultDatabase) source.close();
      }
    }
    if (adapter) for (const [key, binding] of bindings) {
      const { root, identity } = binding;
      if (!identity || root.kind !== 'folder' || previous?.bindings.has(key) || root.rejectedFolderCtime === undefined) continue;
      const path = identity.currentPath();
      if (!path) continue;
      const ctime = await adapter.folderCreatedAt?.(path).catch(() => null);
      if (ctime == null || ctime === root.rejectedFolderCtime) binding.identity = null;
    }
    return { bindings, foreignReservations };
  }

  async foreignPlacementPaths(): Promise<string[]> {
    const { bindings, foreignReservations } = await this.vaultPlacements();
    const paths = new Set(foreignReservations);
    for (const { own, root } of bindings.values()) {
      if (!own) paths.add(root.physicalPath ?? root.path);
    }
    return [...paths];
  }

  private queueBoundary<T>(task: () => Promise<T>): Promise<T> {
    const result = this.boundaryTail.then(task);
    this.boundaryTail = result.catch(() => undefined);
    return result;
  }

  async pendingCleanups(): Promise<CleanupIntent[]> {
    return cleanupRecords(await this.readMeta(CLEANUPS));
  }

  /** A staged publication follows a completed local move. Retire only the
   * publication captured by this cleanup, atomically with its journal copy. */
  async retireCleanupPublication(intentId: string, root: RootRecord): Promise<RootRecord> {
    const tx = this.database.transaction([ROOTS, META], 'readwrite');
    const roots = tx.objectStore(ROOTS), meta = tx.objectStore(META);
    const [current, stored] = await Promise.all([requestResult(roots.get(root.rootId)), requestResult(meta.get(CLEANUPS))]);
    const rows = cleanupRecords((stored as MetaRecord | undefined)?.value);
    const intent = rows.find((row) => row.id === intentId);
    const saved = intent?.roots.find((row) => row.rootId === root.rootId);
    const pending = root.pendingPlacement;
    const physical = { ...root };
    delete physical.pendingPlacement;
    if (!intent || intent.cleared.includes(root.rootId) || intent.restricted || !pending || pending.path !== root.path ||
      !saved || saved.pendingPlacement?.path !== root.path || !samePlacement(root, saved, pending.intentId) ||
      !isRootRecord(current) || current.state === 'setting-up' ||
      !(samePlacement(physical, current) || current.pendingPlacement?.path === root.path &&
        samePlacement(root, current, pending.intentId))) throw new Error('Cleanup placement changed');
    delete saved.pendingPlacement;
    delete current.pendingPlacement;
    roots.put(current);
    meta.put({ key: CLEANUPS, value: rows });
    await transactionDone(tx);
    this.invalidatePlacements();
    return current;
  }

  async putCleanup(intent: CleanupIntent, claimRootId?: string, sealRootId?: string, stop?: StopRequest): Promise<void | CancelUnusedSeal> {
    cleanupRecords([intent], true);
    await this.changeCleanup(intent.id, (previous) => {
      if (claimRootId && (!previous || previous.moves.some((m) => m.rootId === claimRootId))) {
        throw new Error('Survivor move already attempted');
      }
      if (sealRootId && (!previous || previous.sealed?.includes(sealRootId) || previous.swept?.includes(sealRootId)
        || previous.cleared.includes(sealRootId) || !intent.sealed?.includes(sealRootId))) {
        throw new Error('Placement removal already attempted');
      }
      if (!previous) return intent;
      // Recoveries may have seen different checkpoints. Keep the original snapshot
      // and notice decision, and never redirect a move another recovery started.
      const moves = new Map(previous.moves.map((move) => [move.rootId, move]));
      for (const move of intent.moves) {
        const saved = moves.get(move.rootId);
        if (saved && (saved.from !== move.from || saved.to !== move.to)) throw new Error('Conflicting survivor move');
        if (!saved) moves.set(move.rootId, move);
      }
      const next = { ...previous, moves: [...moves.values()], cleared: [...new Set([...previous.cleared, ...intent.cleared])] };
      if (previous.reason === 'stop' && intent.reason === 'stop') {
        const added = intent.roots.filter((root) => !previous.roots.some((r) => r.rootId === root.rootId));
        if (added.length) {
          next.roots = [...added, ...previous.roots];
          for (const { rootId } of added) {
            const time = intent.boundAt?.[rootId];
            if (time !== undefined) (next.boundAt ??= {})[rootId] = time;
          }
        }
      }
      // Only a fresh claim can add a seal. A stale progress write may have
      // observed a claim that was cancelled before the deletion attempt.
      if (sealRootId) next.sealed = [...previous.sealed ?? [], sealRootId];
      for (const field of ['swept', 'retained'] as const) {
        if (intent[field]) next[field] = [...new Set([...(previous[field] ?? []), ...intent[field]])];
      }
      cleanupRecords([next], true);
      return next;
    }, stop);
    if (!sealRootId) return;
    const id = intent.id;
    let used = false;
    return async () => {
      if (used) return;
      used = true;
      await this.changeCleanup(id, (row) => {
        if (!row?.sealed?.includes(sealRootId) || row.swept?.includes(sealRootId) || row.cleared.includes(sealRootId)) return row;
        return { ...row, sealed: row.sealed.filter((root) => root !== sealRootId) };
      });
    };
  }

  async completeCleanup(id: string): Promise<void> {
    await this.changeCleanup(id, (intent) => {
      if (intent && (intent.reason === 'removed' || intent.reason === 'left') && !intent.noticeClaimed) {
        throw new Error('Cleanup notice decision pending');
      }
      return undefined;
    });
  }

  async claimCleanupNotice(id: string): Promise<boolean> {
    let claimed = false;
    await this.changeCleanup(id, (intent) => {
      if (!intent || intent.noticeClaimed) return intent;
      claimed = true;
      return { ...intent, noticeClaimed: true };
    });
    return claimed;
  }

  private async changeCleanup(id: string, change: (intent?: CleanupIntent) => CleanupIntent | undefined,
    stop?: StopRequest): Promise<void> {
    assertRootId(id);
    const transaction = this.database.transaction(META, 'readwrite');
    const meta = transaction.objectStore(META);
    if (stop) {
      const saved = await requestResult(meta.get(STOP_REQUESTS)) as MetaRecord | undefined;
      if (!stopRequests(saved?.value).some((r) => r.rootId === stop.rootId && r.storeName === stop.storeName &&
        r.boundAt === stop.boundAt)) throw new Error('Stop binding changed');
    }
    const current = await requestResult(meta.get(CLEANUPS)) as MetaRecord | undefined;
    const rows = cleanupRecords(current?.value);
    const index = rows.findIndex((row) => row.id === id);
    const next = change(rows[index]);
    // Keep only the completed id, atomically with removal. An older recovery may
    // write its copy even after every connection that saw completion has closed.
    const completed = `${CLEANUPS}:${id}`;
    if (next !== rows[index] && (index >= 0 || await requestResult(meta.getKey(completed)) === undefined)) {
      if (next === undefined) {
        rows.splice(index, 1);
        meta.put({ key: completed, value: true });
      } else rows[index < 0 ? rows.length : index] = next;
      meta.put({ key: CLEANUPS, value: rows });
    }
    await transactionDone(transaction);
    this.invalidatePlacements();
  }

  async pendingAdoptions(): Promise<Adoption[]> {
    return adoptionRecords(await this.readMeta(ADOPTIONS));
  }

  beginAdoption(adoption: Adoption): Promise<void> {
    adoptionRecords([adoption]);
    return this.changeAdoptions((rows) => rows.some((row) => row.rootId === adoption.rootId) ? rows : [...rows, adoption]);
  }

  markAdoptionCopied(rootId: string): Promise<void> {
    return this.changeAdoptions((rows) => rows.map((row) => row.rootId === rootId ? { ...row, step: 'copied' } : row));
  }

  completeAdoption(rootId: string): Promise<void> {
    return this.changeAdoptions((rows) => rows.filter((row) => row.rootId !== rootId));
  }

  private async changeAdoptions(change: (rows: Adoption[]) => Adoption[]): Promise<void> {
    const transaction = this.database.transaction(META, 'readwrite');
    const meta = transaction.objectStore(META);
    const previous = await requestResult(meta.get(ADOPTIONS)) as MetaRecord | undefined;
    meta.put({ key: ADOPTIONS, value: change(adoptionRecords(previous?.value)) });
    await transactionDone(transaction);
    this.invalidatePlacements();
  }

  adoptSubtreeRows(adoption: Adoption, subtree: SubtreeIdentity): Promise<void> {
    return this.queueBoundary(async () => {
      const transaction = this.database.transaction([LOCAL_ITEMS, DOWNLOAD_MODES], 'readwrite');
      const items = transaction.objectStore(LOCAL_ITEMS), modes = transaction.objectStore(DOWNLOAD_MODES);
      const local = await requestResult(items.index(ROOT_ID).getAll(adoption.fromRootId)) as LocalItemRecord[];
      const settings = await requestResult(modes.index(ROOT_ID).getAll(adoption.fromRootId)) as DownloadModeRecord[];
      for (const item of local) {
        const rel = relativePath(item.rel, subtree.sourcePath);
        if (rel === null) continue;
        const moved = { ...item, rootId: adoption.rootId, rel: subtree.kind === 'file' ? '' : rel };
        moved.key = modeKey(moved.rootId, pathKey(moved.rel));
        items.put(moved); items.delete(item.key);
      }
      const ids = new Set(subtree.nodeIds);
      for (const mode of settings) {
        if (mode.folderNodeId !== adoption.mountNodeId && !ids.has(mode.folderNodeId)) continue;
        const folderNodeId = mode.folderNodeId === adoption.mountNodeId ? '' : mode.folderNodeId;
        modes.put({ ...mode, rootId: adoption.rootId, folderNodeId, key: modeKey(adoption.rootId, folderNodeId) });
        modes.delete(mode.key);
      }
      await transactionDone(transaction);
    });
  }

  close(): void {
    this.database.close();
    if (this.vaultDatabase !== this.database) this.vaultDatabase.close();
  }

  async roots(): Promise<RootRecord[]> {
    const transaction = this.database.transaction(ROOTS, 'readonly');
    const stored = await requestResult(transaction.objectStore(ROOTS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isRootRecord)) throw new Error('Invalid root registry records');
    for (const record of stored) {
      if (withoutLegacyFields(record) === record) continue;
      await this.reserveOldLocations(record);
      // Reservations live in another database. Re-read under the write lock so a
      // concurrent placement change or removal cannot be undone by migration.
      const write = this.database.transaction(ROOTS, 'readwrite');
      const roots = write.objectStore(ROOTS);
      const current = await requestResult(roots.get(record.rootId));
      if (isRootRecord(current) && current.path === record.path && current.storeName === record.storeName) {
        roots.put(withoutLegacyFields(current));
      }
      await transactionDone(write);
      return this.roots();
    }
    return stored.sort((left, right) => left.rootId.localeCompare(right.rootId));
  }

  private async reserveOldLocations(record: RootRecord): Promise<void> {
    for (const rel of legacyLocalPaths(record)) {
      await reserveLegacyPath(this, record.kind === 'file' ? rel : joinPath(record.path, rel), this.migrationVault);
    }
  }

  async checkActivation(record: RootRecord, activation?: Activation): Promise<void> {
    const tx = this.database.transaction([ROOTS, META], 'readonly');
    await checkActivation(tx, record, activation);
    await transactionDone(tx);
  }

  async putRoot(record: RootRecord, replacing?: RootRecord, activation?: Activation): Promise<void> {
    if (!isRootRecord(record)) throw new Error('Invalid root registry record');
    const clean = withoutLegacyFields(record);
    if (clean !== record) await this.reserveOldLocations(record);
    const transaction = this.database.transaction(replacing ? [ROOTS, META, LOCAL_ITEMS] : [ROOTS, META], 'readwrite');
    const roots = transaction.objectStore(ROOTS);
    const previous = await requestResult(roots.get(record.rootId));
    if (replacing) {
      // A new installation at an independent address must not inherit the
      // prior object's physical location or its local-only descendants.
      if (!isRootRecord(previous) || !samePlacement(replacing, previous, replacing.pendingPlacement?.intentId) ||
        previous.state !== replacing.state) throw new Error('Retained placement changed');
    }
    await checkActivation(transaction, record, activation, previous);
    if (replacing) deleteByRoot(transaction.objectStore(LOCAL_ITEMS), record.rootId);
    const saved = withLocation(clean, !replacing && isRootRecord(previous) ? previous : undefined);
    roots.put(saved);
    await transactionDone(transaction);
    this.invalidatePlacements();
    if (replacing || !isRootRecord(previous) || previous.storeName !== saved.storeName || previous.kind !== saved.kind) {
      for (const listener of this.state.listeners) listener(this.database.name, saved);
    }
  }

  // Keep the decision on its placement. Retirement deletes it atomically and
  // retaining a grant replaces it with the active record (including restorePending).
  async setLeavePending(rootId: string, pending: boolean): Promise<void> {
    assertRootId(rootId);
    const transaction = this.database.transaction([ROOTS, META], 'readwrite');
    const roots = transaction.objectStore(ROOTS);
    const record = await requestResult(roots.get(rootId));
    if (!isRootRecord(record) || record.state === 'setting-up') throw new Error('Missing Leave placement');
    if (!pending) await checkActivation(transaction, record);
    delete record.lossFolderCtimes;
    roots.put({ ...record, state: pending ? 'leaving' : 'active' });
    await transactionDone(transaction);
  }

  async leavePending(rootId: string): Promise<boolean> {
    assertRootId(rootId);
    const transaction = this.database.transaction(ROOTS, 'readonly');
    const record = await requestResult(transaction.objectStore(ROOTS).get(rootId));
    await transactionDone(transaction);
    return isRootRecord(record) && record.state === 'leaving';
  }

  deleteRoot(rootId: string, options?: { placementGone?: boolean }): Promise<void> {
    return this.queueBoundary(() => this.deleteRootNow(rootId, options?.placementGone === true));
  }

  private async deleteRootNow(rootId: string, placementGone: boolean): Promise<void> {
    assertRootId(rootId);
    if (this.vaultDatabase !== this.database) {
      const record = (await this.roots()).find((root) => root.rootId === rootId);
      if (record) {
        if (!placementGone) await this.reserveLocalPath(record.physicalPath ?? record.path);
        // Retire an imported installation's duplicate first. Otherwise it
        // comes back as an unlocated foreign root after scoped retirement.
        const legacy = this.vaultDatabase.transaction(ROOTS, 'readwrite');
        const roots = legacy.objectStore(ROOTS);
        const copy = await requestResult(roots.get(rootId));
        if (isRootRecord(copy) && copy.storeName === record.storeName) roots.delete(rootId);
        await transactionDone(legacy);
      }
    }
    const transaction = this.database.transaction([ROOTS, LOCAL_ITEMS, DOWNLOAD_MODES, META], 'readwrite');
    const record = await requestResult(transaction.objectStore(ROOTS).get(rootId));
    if (record !== undefined) {
      if (!isRootRecord(record)) throw new Error('Invalid root registry record');
      // A scoped boundary is removed only after the vault reservation commits.
      if (!placementGone && this.vaultDatabase === this.database) {
        await reserveLocalPathIn(transaction.objectStore(META), record.physicalPath ?? record.path);
      }
    }
    transaction.objectStore(ROOTS).delete(rootId);
    await changeStopRequest(transaction.objectStore(META), rootId);
    deleteByRoot(transaction.objectStore(LOCAL_ITEMS), rootId);
    deleteByRoot(transaction.objectStore(DOWNLOAD_MODES), rootId);
    await transactionDone(transaction);
    this.invalidatePlacements();
  }

  async localItems(rootId: string): Promise<string[]> {
    assertRootId(rootId);
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readonly');
    const stored = await requestResult(transaction.objectStore(LOCAL_ITEMS).index(ROOT_ID).getAll(rootId));
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalItemRecord)) throw new Error('Invalid local item records');
    return stored.filter(({ preparing, including }) => !preparing && !including)
      .map(({ rel }) => rel).sort((left, right) => left.localeCompare(right));
  }

  async prepareLocalItem(rootId: string, rel: string): Promise<void> {
    assertRootId(rootId);
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const key = `${rootId}:${pathKey(rel)}`;
    // Never turn an already committed exclusion back into preparation on retry.
    if (await requestResult(store.get(key)) === undefined) {
      store.add({ key, rootId, rel, preparing: true });
    }
    await transactionDone(transaction);
  }

  async addLocalItem(rootId: string, rel: string): Promise<void> {
    assertRootId(rootId);
    const key = `${rootId}:${pathKey(rel)}`;
    const reading = this.database.transaction(LOCAL_ITEMS, 'readonly');
    const existing = await requestResult(reading.objectStore(LOCAL_ITEMS).get(key));
    await transactionDone(reading);
    if (existing !== undefined) {
      if (!isLocalItemRecord(existing)) throw new Error('Invalid local item record');
      if (existing.including) return;
    }
    const root = (await this.roots()).find((candidate) => candidate.rootId === rootId);
    if (root === undefined) throw new Error('Root is not held on this device');
    await this.reserveLocalPath(root.kind === 'file' ? root.path : joinPath(root.path, rel));
    const record: LocalItemRecord = { key: `${rootId}:${pathKey(rel)}`, rootId, rel, pendingDelete: true };
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = await requestResult(store.get(record.key));
    if (current === undefined) store.add(record);
    else {
      if (!isLocalItemRecord(current)) throw new Error('Invalid local item record');
      if (!current.including) store.put({ ...current, preparing: false, pendingDelete: true });
    }
    await transactionDone(transaction);
  }

  async pendingLocalItems(): Promise<PendingLocalItem[]> {
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readonly');
    const stored = await requestResult(transaction.objectStore(LOCAL_ITEMS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalItemRecord)) throw new Error('Invalid local item records');
    return stored.filter(({ pendingDelete, preparing, including }) => pendingDelete === true || preparing === true || including === true)
      .map(({ rootId, rel, preparing, including, includeId }) => ({ rootId, rel,
        ...(including ? { including: true as const, ...(includeId === undefined ? {} : { includeId }) }
          : preparing ? { preparing: true } : {}) }))
      .sort((left, right) => left.rootId.localeCompare(right.rootId) || left.rel.localeCompare(right.rel));
  }

  async completeLocalItem(rootId: string, rel: string): Promise<void> {
    assertRootId(rootId);
    const key = `${rootId}:${pathKey(rel)}`;
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = await requestResult(store.get(key));
    if (current !== undefined) {
      if (!isLocalItemRecord(current)) throw new Error('Invalid local item record');
      store.put({ ...current, pendingDelete: false });
    }
    await transactionDone(transaction);
  }

  async localPaths(): Promise<string[]> {
    return localPathsValue(await this.readMeta(LOCAL_PATHS, this.vaultDatabase));
  }

  async includePaths(): Promise<string[]> {
    return localPathsValue(await this.readMeta(INCLUDE_PATHS, this.vaultDatabase));
  }

  beginInclude(rootId: string, rel: string): Promise<string | undefined> {
    return this.queueBoundary(() => this.beginIncludeNow(rootId, rel));
  }

  private async beginIncludeNow(rootId: string, rel: string): Promise<string | undefined> {
    assertRootId(rootId);
    assertLocalPath(rel);
    const transaction = this.database.transaction([ROOTS, LOCAL_ITEMS], 'readonly');
    const done = transactionDone(transaction);
    const root = await requestResult(transaction.objectStore(ROOTS).get(rootId));
    if (!isRootRecord(root) || root.kind !== 'folder' || rel === '') {
      await done;
      throw new Error('Include requires an item below a folder root');
    }
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = await requestResult(store.get(`${rootId}:${pathKey(rel)}`));
    if (current === undefined) { await done; return; }
    if (!isLocalItemRecord(current)) { await done; throw new Error('Invalid local item record'); }
    const includeId = current.includeId ?? newId();
    await done;
    // Protect the vault before granting the scoped routing exception, including
    // when upgrading an interrupted intent written by an older client.
    const reservation = this.vaultDatabase.transaction(META, 'readwrite');
    const meta = reservation.objectStore(META);
    await reserveLocalPathIn(meta, joinPath(root.path, current.rel));
    await reserveLocalPathIn(meta, joinPath(root.path, current.rel), INCLUDE_PATHS);
    await transactionDone(reservation);
    const writing = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    writing.objectStore(LOCAL_ITEMS).put({ key: current.key, rootId, rel: current.rel, including: true, includeId } satisfies LocalItemRecord);
    await transactionDone(writing);
    return includeId;
  }

  completeInclude(rootId: string, rel: string, includeId?: string): Promise<void> {
    return this.queueBoundary(() => this.completeIncludeNow(rootId, rel, includeId));
  }

  private async completeIncludeNow(rootId: string, rel: string, includeId?: string): Promise<void> {
    assertRootId(rootId);
    if (this.vaultDatabase !== this.database) {
      const current = (await this.pendingLocalItems()).find((item) => item.rootId === rootId && item.including &&
        (includeId === undefined ? pathKey(item.rel) === pathKey(rel) : item.includeId === includeId));
      const root = (await this.roots()).find((root) => root.rootId === rootId);
      // Creates are already durable. Retain the recovery record if release fails.
      if (current !== undefined && root !== undefined) await this.releaseLocalPath(joinPath(root.path, current.rel));
    }
    const transaction = this.database.transaction([ROOTS, LOCAL_ITEMS, META], 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = includeId === undefined ? await requestResult(store.get(`${rootId}:${pathKey(rel)}`))
      : (await requestResult(store.index(ROOT_ID).getAll(rootId)) as LocalItemRecord[]).find((item) => item.includeId === includeId);
    if (current !== undefined) {
      if (!isLocalItemRecord(current)) throw new Error('Invalid local item record');
      if (current.including) {
        const root = await requestResult(transaction.objectStore(ROOTS).get(rootId));
        if (this.vaultDatabase === this.database && isRootRecord(root)) {
          await releaseLocalPathIn(transaction.objectStore(META), joinPath(root.path, current.rel));
          await releaseLocalPathIn(transaction.objectStore(META), joinPath(root.path, current.rel), INCLUDE_PATHS);
        }
        store.delete(current.key);
      }
    }
    await transactionDone(transaction);
  }

  cancelInclude(rootId: string, rel: string): Promise<void> {
    return this.queueBoundary(() => this.cancelIncludeNow(rootId, rel));
  }

  private async cancelIncludeNow(rootId: string, rel: string): Promise<void> {
    assertRootId(rootId);
    const root = (await this.roots()).find((root) => root.rootId === rootId);
    if (root !== undefined) await this.reserveLocalPath(joinPath(root.path, rel));
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = await requestResult(store.get(`${rootId}:${pathKey(rel)}`));
    if (current !== undefined) {
      if (!isLocalItemRecord(current)) throw new Error('Invalid local item record');
      if (current.including) store.put({ key: current.key, rootId, rel: current.rel } satisfies LocalItemRecord);
    }
    await transactionDone(transaction);
  }

  async deferredVaultChanges(): Promise<DeferredVaultChange[]> {
    return (await this.readMeta(DEFERRED_VAULT_CHANGES) ?? []) as DeferredVaultChange[];
  }

  async deferVaultChanges(changes: readonly LocalChange[], includeDeletes = false): Promise<void> {
    if (changes.length === 0) return;
    const transaction = this.database.transaction(META, 'readwrite');
    const store = transaction.objectStore(META);
    const current = await requestResult(store.get(DEFERRED_VAULT_CHANGES)) as MetaRecord | undefined;
    const pending = (current?.value ?? []) as DeferredVaultChange[];
    for (const change of changes) {
      if (change.type === 'delete' && !includeDeletes) continue;
      pending.push({ id: newId(), change });
    }
    store.put({ key: DEFERRED_VAULT_CHANGES, value: pending });
    await transactionDone(transaction);
    this.invalidatePlacements();
  }

  async completeVaultChange(id: string): Promise<void> {
    const transaction = this.database.transaction(META, 'readwrite');
    const store = transaction.objectStore(META);
    const current = await requestResult(store.get(DEFERRED_VAULT_CHANGES)) as MetaRecord | undefined;
    const pending = (current?.value ?? []) as DeferredVaultChange[];
    store.put({ key: DEFERRED_VAULT_CHANGES, value: pending.filter((entry) => entry.id !== id) });
    await transactionDone(transaction);
    this.invalidatePlacements();
  }

  createdFolders(): Promise<string[]> {
    return this.queueBoundary(async () => {
      const rows = folderRecords(await this.readMeta(CREATED_FOLDERS, this.vaultDatabase));
      const read = this.folderCreatedAt;
      if (!read) return rows.map(({ path }) => path);
      // Paths and loaded TFolder identities do not establish continuity across restarts.
      // Do physical checks outside IDB, then invalidate only the observations we read.
      const stale = new Map<string, number | null>();
      for (const { path, ctime } of rows) {
        if (ctime === null || await read(path) !== ctime) stale.set(path, ctime);
      }
      if (stale.size) await this.changeFolders((current) => current.filter(({ path, ctime }) => stale.get(path) !== ctime));
      return rows.filter(({ path }) => !stale.has(path)).map(({ path }) => path);
    });
  }

  setCreatedFolder(path: string, created: boolean): Promise<void> {
    return this.queueBoundary(async () => {
      assertPlacementPath(path);
      const ctime = created && this.folderCreatedAt ? await this.folderCreatedAt(path, true) : null;
      await this.changeFolders((rows) => {
        if (!created) return rows.filter((row) => relativePath(row.path, path) === null);
        const next = rows.filter((row) => pathKey(row.path) !== pathKey(path));
        if (ctime !== null || !this.folderCreatedAt) next.push({ path, ctime });
        return next;
      });
    });
  }

  private async changeFolders(change: (rows: CreatedFolder[]) => CreatedFolder[]): Promise<void> {
    const transaction = this.vaultDatabase.transaction(META, 'readwrite');
    await changeFoldersIn(transaction.objectStore(META), change);
    await transactionDone(transaction);
  }

  async reserveLocalPath(path: string): Promise<void> {
    assertLocalPath(path);
    const transaction = this.vaultDatabase.transaction(META, 'readwrite');
    await reserveLocalPathIn(transaction.objectStore(META), path);
    await transactionDone(transaction);
  }

  async releaseLocalPath(path: string): Promise<void> {
    assertLocalPath(path);
    const transaction = this.vaultDatabase.transaction(META, 'readwrite');
    await releaseLocalPathIn(transaction.objectStore(META), path);
    await releaseLocalPathIn(transaction.objectStore(META), path, INCLUDE_PATHS);
    await transactionDone(transaction);
  }

  rebasePaths(from: string, to: string, updated?: RootRecord, cleanup?: CleanupRebase, activation?: Activation): Promise<void> {
    return this.queueBoundary(() => this.rebasePathsNow(from, to, updated, cleanup, activation));
  }

  private async rebasePathsNow(from: string, to: string, updated?: RootRecord, cleanup?: CleanupRebase,
    activation?: Activation): Promise<void> {
    assertLocalPath(from);
    // The only new segments of any folder record are this prefix. Validate
    // before even staging reservations. A vault-top move drops provenance.
    assertPlacementPath(to, true);
    if (updated !== undefined && !isRootRecord(updated)) throw new Error('Invalid root registry record');
    // Only live descendants travel. A swept root and its reservations stay at
    // their original addresses until the caller retires its store.
    const vacated = (path: string) => cleanup?.vacated.some((source) => containsPath(source, path));
    const rebase = (path: string) => {
      const rel = relativePath(path, from);
      return rel === null || vacated(path) ? path : joinPath(to, rel);
    };
    // Never stage ownership at both ends. Only the final vault commit can move it.
    const moveFolders = (rows: CreatedFolder[]) => rows.flatMap((row) => {
      if (relativePath(row.path, from) === null) return relativePath(row.path, to) === null ? [row] : [];
      if (!from || !to || vacated(row.path) || updated?.restorePending ||
        !(row.path === from || row.path.startsWith(`${from}/`))) return [];
      return [{ ...row, path: to + row.path.slice(from.length) }];
    });
    if (this.vaultDatabase !== this.database) {
      // Cross-database commits cannot be atomic. Reserve destinations first and
      // retain sources until the scoped placement transaction has committed.
      // A crash at either boundary therefore over-protects, never exposes bytes.
      const staging = this.vaultDatabase.transaction(META, 'readwrite');
      const meta = staging.objectStore(META);
      const stored = await requestResult(meta.get(LOCAL_PATHS)) as MetaRecord | undefined;
      const paths = localPathsValue(stored?.value);
      meta.put({ key: LOCAL_PATHS, value: [...new Set([...paths, ...paths.map(rebase)])] });
      const includes = localPathsValue((await requestResult(meta.get(INCLUDE_PATHS)) as MetaRecord | undefined)?.value);
      meta.put({ key: INCLUDE_PATHS, value: [...new Set([...includes, ...includes.map(rebase)])] });
      await transactionDone(staging);
    }
    const transaction = this.database.transaction([ROOTS, LOCAL_ITEMS, META], 'readwrite');
    const roots = transaction.objectStore(ROOTS);
    const items = transaction.objectStore(LOCAL_ITEMS);
    const meta = transaction.objectStore(META);
    const [storedRoots, storedItems, storedPaths, storedChanges, cleanups] = await Promise.all([
      requestResult(roots.getAll()), requestResult(items.getAll()), requestResult(meta.get(LOCAL_PATHS)),
      requestResult(meta.get(DEFERRED_VAULT_CHANGES)), requestResult(meta.get(CLEANUPS)),
    ]);
    if (!Array.isArray(storedRoots) || !storedRoots.every(isRootRecord) ||
      !Array.isArray(storedItems) || !storedItems.every(isLocalItemRecord)) {
      transaction.abort();
      throw new Error('Invalid root registry records');
    }
    // Generic placement events cannot publish an attempted cleanup move. The live
    // caller must still own its reservation when this transaction commits.
    const journals = cleanupRecords((cleanups as MetaRecord | undefined)?.value);
    const active = journals.find((row) => row.id === cleanup?.intent.id);
    const conflict = journals.some((row) => row !== active && row.moves.some((m) => cleanup
      ? overlaps([m.from, m.to], from) || overlaps([m.from, m.to], to)
      : m.from === from && m.to === to));
    if (conflict || cleanup && !active?.moves.some((m) => m.rootId === updated?.rootId && m.from === from && m.to === to)) {
      transaction.abort();
      throw new Error('Unverified survivor rename');
    }
    const before = new Map(storedRoots.map((record) => [record.rootId, record]));
    // Cleanup can relocate a stopped survivor in place. Its subsequent
    // start is a separate guarded commit at the independent address.
    if (updated && !cleanup) await checkActivation(transaction, updated, activation, before.get(updated.rootId));
    const after = new Map(storedRoots.map((record) => {
      if (record.rootId === updated?.rootId) return [record.rootId, withLocation(updated, record)] as const;
      const path = rebase(record.path);
      if (path === record.path) return [record.rootId, record] as const;
      const pendingPlacement = { ...record.pendingPlacement, intentId: newId(), path,
        baseline: placementBaseline(record) };
      // The ancestor move creates a new publication, even during a previous refresh.
      if (pendingPlacement.reconcile) pendingPlacement.reconcile = 'deferred';
      return [record.rootId, withLocation({ ...record, path, pendingPlacement }, record)] as const;
    }));
    if (new Set([...after.values()].map(({ path }) => pathKey(path))).size !== after.size) {
      transaction.abort();
      throw new Error('Two roots cannot have the same placement');
    }
    const paths = localPathsValue((storedPaths as MetaRecord | undefined)?.value)
      .map(rebase);
    for (const item of storedItems) {
      const oldRoot = before.get(item.rootId);
      const newRoot = after.get(item.rootId);
      if (oldRoot === undefined || newRoot === undefined) continue;
      const absolute = oldRoot.kind === 'file' ? oldRoot.path : joinPath(oldRoot.path, item.rel);
      const moved = rebase(absolute);
      const rel = newRoot.kind === 'file' ? item.rel : relativePath(moved, newRoot.path);
      if (rel === null) {
        // An excluded item moved outside its old root remains vault-local.
        paths.push(moved);
        items.delete(item.key);
      } else if (rel !== item.rel) {
        items.delete(item.key);
        items.put({ ...item, key: `${item.rootId}:${pathKey(rel)}`, rel });
      }
    }
    for (const record of after.values()) roots.put(record);
    // Deferred events belong to the placement: publish their new addresses with the root record.
    const changes = ((storedChanges as MetaRecord | undefined)?.value ?? []) as DeferredVaultChange[];
    meta.put({ key: DEFERRED_VAULT_CHANGES, value: changes.map(({ id, change }) => ({ id, change: {
      ...change, path: rebase(change.path),
      ...(change.type === 'rename' ? { oldPath: rebase(change.oldPath) } : {}),
    } })) });
    if (this.vaultDatabase === this.database) {
      await changeFoldersIn(meta, moveFolders);
      meta.put({ key: LOCAL_PATHS, value: [...new Set(paths)] });
      const includes = localPathsValue((await requestResult(meta.get(INCLUDE_PATHS)) as MetaRecord | undefined)?.value);
      meta.put({ key: INCLUDE_PATHS, value: [...new Set(includes.map(rebase))] });
    }
    await transactionDone(transaction);
    this.invalidatePlacements();
    if (this.vaultDatabase !== this.database) {
      const finish = this.vaultDatabase.transaction(META, 'readwrite');
      const meta = finish.objectStore(META);
      await changeFoldersIn(meta, moveFolders);
      const stored = await requestResult(meta.get(LOCAL_PATHS)) as MetaRecord | undefined;
      meta.put({ key: LOCAL_PATHS, value: [...new Set(localPathsValue(stored?.value).map(rebase))] });
      const includes = localPathsValue((await requestResult(meta.get(INCLUDE_PATHS)) as MetaRecord | undefined)?.value);
      meta.put({ key: INCLUDE_PATHS, value: [...new Set(includes.map(rebase))] });
      await transactionDone(finish);
    }
  }

  async downloadMode(rootId: string, folderNodeId: string): Promise<DownloadMode | null> {
    assertRootId(rootId);
    assertFolderNodeId(folderNodeId);
    const transaction = this.database.transaction(DOWNLOAD_MODES, 'readonly');
    const stored = await requestResult(transaction.objectStore(DOWNLOAD_MODES).get(modeKey(rootId, folderNodeId)));
    await transactionDone(transaction);
    if (stored === undefined) return null;
    if (!isDownloadModeRecord(stored)) throw new Error('Invalid download mode record');
    return stored.mode;
  }

  async setDownloadMode(rootId: string, folderNodeId: string, mode: DownloadMode): Promise<void> {
    assertRootId(rootId);
    assertFolderNodeId(folderNodeId);
    if (!isDownloadMode(mode)) throw new Error('Invalid download mode');
    const record: DownloadModeRecord = {
      key: modeKey(rootId, folderNodeId),
      rootId,
      folderNodeId,
      mode,
    };
    const transaction = this.database.transaction(DOWNLOAD_MODES, 'readwrite');
    transaction.objectStore(DOWNLOAD_MODES).put(record);
    await transactionDone(transaction);
  }

  async stopped(rootId: string): Promise<boolean> {
    assertRootId(rootId);
    return ((await this.readMeta(STOPPED_ROOTS) ?? []) as string[]).includes(rootId);
  }

  async stopVersions(): Promise<StopVersions> {
    return (await this.readMeta(STOP_VERSIONS) ?? {}) as StopVersions;
  }

  async stoppedPlaceholders(rootId: string): Promise<string[]> {
    assertRootId(rootId);
    return localPathsValue(await this.readMeta(`stoppedPlaceholders:${rootId}`));
  }

  async setStoppedPlaceholders(rootId: string, paths: string[]): Promise<void> {
    assertRootId(rootId);
    await this.writeMeta(`stoppedPlaceholders:${rootId}`, localPathsValue(paths));
  }

  async pendingStops(): Promise<StopRequest[]> {
    return stopRequests(await this.readMeta(STOP_REQUESTS));
  }

  /** Preserve retirement on regrant without giving the mount a Stop preference. */
  deferMountedStop(request: StopRequest): Promise<void> {
    return this.writeStop(request.rootId, undefined, request);
  }

  setStopped(rootId: string, stopped: boolean, request?: StopRequest): Promise<void> {
    return this.writeStop(rootId, stopped, request);
  }

  private async writeStop(rootId: string, stopped: boolean | undefined, request?: StopRequest): Promise<void> {
    assertRootId(rootId);
    const transaction = this.database.transaction([ROOTS, META], 'readwrite');
    const store = transaction.objectStore(META);
    if (request) {
      const root = await requestResult(transaction.objectStore(ROOTS).get(rootId));
      // An unregistered cold legacy binding can also request retirement.
      if (stopped === false || request.rootId !== rootId || (root !== undefined || stopped === undefined) && (!isRootRecord(root) ||
        root.storeName !== request.storeName)) {
        throw new Error('Stop binding changed');
      }
    }
    // The preference outlives retirement. The request belongs to this binding only.
    if (request || !stopped) await changeStopRequest(store, rootId, request);
    if (stopped === undefined) return transactionDone(transaction);
    const current = await requestResult(store.get(STOPPED_ROOTS)) as MetaRecord | undefined;
    const ids = new Set((current?.value ?? []) as string[]);
    if (stopped) {
      ids.add(rootId);
      const versions = await stopVersions(store);
      store.put({ key: STOP_VERSIONS, value: { ...versions, [rootId]: (versions[rootId] ?? 0) + 1 } });
    }
    else ids.delete(rootId);
    store.put({ key: STOPPED_ROOTS, value: [...ids] });
    await transactionDone(transaction);
  }

  async accountCursor(): Promise<number> {
    const value = await this.readMeta(ACCOUNT_CURSOR);
    if (value === undefined) return 0;
    if (!isCursor(value)) throw new Error('Invalid account cursor');
    return value;
  }

  async setAccountCursor(cursor: number): Promise<void> {
    if (!isCursor(cursor)) throw new Error('Invalid account cursor');
    await this.writeMeta(ACCOUNT_CURSOR, cursor);
  }

  async autoAdd(): Promise<boolean> {
    const value = await this.readMeta(AUTO_ADD);
    if (value === undefined) return true;
    if (typeof value !== 'boolean') throw new Error('Invalid auto-add flag');
    return value;
  }

  async setAutoAdd(enabled: boolean): Promise<void> {
    await this.writeMeta(AUTO_ADD, enabled);
  }

  async [READ_MIGRATION_STATE](): Promise<MigrationState> {
    const value = await this.readMeta(LEGACY_MIGRATION);
    if (value === undefined) return { backupComplete: false, migrationComplete: false };
    if (!isMigrationState(value)) throw new Error('Invalid legacy migration state');
    return value;
  }

  async [WRITE_MIGRATION_STATE](state: MigrationState): Promise<void> {
    await this.writeMeta(LEGACY_MIGRATION, state);
  }

  private async readMeta(key: string, database = this.database): Promise<unknown> {
    const transaction = database.transaction(META, 'readonly');
    const stored = await requestResult(transaction.objectStore(META).get(key));
    await transactionDone(transaction);
    if (stored === undefined) return undefined;
    if (!isObject(stored) || stored.key !== key || !('value' in stored)) throw new Error('Invalid registry metadata');
    return stored.value;
  }

  private async writeMeta(key: string, value: unknown): Promise<void> {
    const transaction = this.database.transaction(META, 'readwrite');
    transaction.objectStore(META).put({ key, value } satisfies MetaRecord);
    await transactionDone(transaction);
  }
}

type MigrationVault = Pick<RawVaultAdapter, 'pathExists' | 'listPath' | 'configDir'>;

async function reserveLegacyPath(registry: Registry, path: string, vault?: MigrationVault, required = false): Promise<void> {
  // Older bindings selected a name even when no folder was ever created. Leave
  // unused names available. Invalid paths already fall outside the placement index.
  const parts = path.split('/');
  if (nameKey(parts[0]!) === '.trash' || parts.some((part) => validateName(part) !== null)) return;
  if (vault?.configDir && relativePath(path, vault.configDir) !== null) return;
  if (!required && vault && !await vault.pathExists(path)) {
    // Follow the physical spelling through each parent, including unindexed
    // entries. One folded reservation covers every spelling on ambiguity.
    let parent = '';
    for (const [index, part] of parts.entries()) {
      const { files, folders } = await vault.listPath(parent);
      const key = nameKey(joinPath(parent, part));
      const matches = [...folders, ...files].filter((entry) => nameKey(entry) === key);
      if (!matches.length) return;
      if (matches.length > 1 || index === parts.length - 1) break;
      parent = matches[0]!;
      if (!folders.includes(parent)) return;
    }
  }
  await registry.reserveLocalPath(path);
}

export async function openRegistry(
  installId: string, idb: IDBFactory, scope?: AccountScope, adapter?: MigrationVault,
): Promise<Registry> {
  const name = `${REGISTRY_PREFIX}${installId}`;
  const vaultDatabase = await openDatabase(name, idb);
  let database = vaultDatabase;
  try {
    // Discard the obsolete, potentially exponential list from pre-release builds.
    const obsolete = vaultDatabase.transaction(META, 'readwrite');
    obsolete.objectStore(META).delete('movedPlacements');
    await transactionDone(obsolete);
    // Include unopened scopes: signing into B first must still protect A's bytes.
    await migrateVaultReservations(vaultDatabase, name, idb, adapter);
    if (scope !== undefined) database = await openDatabase(`${name}:${accountScopeKey(scope)}`, idb);
    if (await reconcileUnscoped(database, vaultDatabase, idb, scope)) {
      const state = states.get(idb)?.get(name);
      if (state) state.revision++;
    }
    return new IndexedDbRegistry(database, vaultDatabase, scope, adapter, idb);
  } catch (error) { database.close(); vaultDatabase.close(); throw error; }
}

/** Export only physical exclusions; account state remains in its original scope. */
async function migrateVaultReservations(
  vault: IDBDatabase, name: string, idb: IDBFactory, adapter?: MigrationVault,
): Promise<void> {
  const databases = new Set((await idb.databases()).map((entry) => entry.name));
  const names = [...databases].filter((entry): entry is string => entry !== undefined && entry.startsWith(`${name}:`));
  const checkBindings = vault.transaction(META, 'readonly');
  const migrated = await requestResult(checkBindings.objectStore(META).get(BINDING_PATHS_MIGRATED));
  await transactionDone(checkBindings);
  const placements = new Map<string, Set<string>>();
  for (const sourceName of [name, ...names]) {
    const source = sourceName === name ? vault : await openDatabase(sourceName, idb);
    try {
      const check = source.transaction(META, 'readonly');
      const marker = await requestResult(check.objectStore(META).get(VAULT_RESERVATIONS_MIGRATED));
      await transactionDone(check);
      if (migrated === undefined) {
        const registry = new IndexedDbRegistry(source, vault, undefined, adapter);
        for (const root of await registry.roots()) {
          const paths = placements.get(root.storeName) ?? new Set<string>();
          paths.add(root.kind === 'file' ? '' : root.path);
          placements.set(root.storeName, paths);
        }
      }
      if (marker !== undefined) continue;
      const read = source.transaction([ROOTS, LOCAL_ITEMS, META], 'readonly');
      const [roots, items, stored] = await Promise.all([
        requestResult(read.objectStore(ROOTS).getAll()), requestResult(read.objectStore(LOCAL_ITEMS).getAll()),
        requestResult(read.objectStore(META).get(LOCAL_PATHS)),
      ]);
      await transactionDone(read);
      if (!Array.isArray(roots) || !roots.every(isRootRecord) || !Array.isArray(items) || !items.every(isLocalItemRecord)) {
        throw new Error('Invalid local reservation migration records');
      }
      const paths = localPathsValue((stored as MetaRecord | undefined)?.value);
      for (const item of items) {
        if (item.preparing) continue;
        const root = roots.find((record) => record.rootId === item.rootId);
        if (root !== undefined) paths.push(root.kind === 'file' ? root.path : joinPath(root.path, item.rel));
      }
      const write = vault.transaction(META, 'readwrite');
      for (const path of paths) await reserveLocalPathIn(write.objectStore(META), path);
      await transactionDone(write);
      const complete = source.transaction(META, 'readwrite');
      if (source !== vault) complete.objectStore(META).delete(LOCAL_PATHS);
      complete.objectStore(META).put({ key: VAULT_RESERVATIONS_MIGRATED, value: true });
      await transactionDone(complete);
    } finally { if (source !== vault) source.close(); }
  }

  // An imported store can have a stale unscoped placement and a newer scoped
  // placement. Collect both before consuming its only record of local paths.
  if (!placements.size) return;
  const registry = new IndexedDbRegistry(vault, vault);
  for (const [storeName, parents] of placements) {
    if (!databases.has(storeName)) continue; // Never recreate a store retired by cleanup.
    const store = await openLocalStore(storeName, idb);
    try {
      await store.migrateLocalPaths(async (rel, required) => {
        for (const parent of parents) await reserveLegacyPath(registry, joinPath(parent, rel), adapter, required);
      });
    } finally { store.close(); }
  }
  const complete = vault.transaction(META, 'readwrite');
  complete.objectStore(META).put({ key: BINDING_PATHS_MIGRATED, value: true });
  await transactionDone(complete);
}

/** Earlier imports left their source rows in the vault registry. Resolve these
 * even when a different account opens first, after migrating local reservations. */
async function reconcileUnscoped(database: IDBDatabase, vault: IDBDatabase, idb: IDBFactory,
  scope?: AccountScope): Promise<boolean> {
  const read = vault.transaction(ROOTS, 'readonly');
  const roots = await requestResult(read.objectStore(ROOTS).getAll());
  await transactionDone(read);
  if (!Array.isArray(roots) || !roots.every(isRootRecord)) throw new Error('Invalid legacy root records');
  const imported = new Set<string>();
  const copies = new Set<RootRecord>();
  const databases = new Set(roots.length ? (await idb.databases()).map(({ name }) => name) : [database.name]);
  for (const name of databases) {
    if (!name?.startsWith(vault.name + ':')) continue;
    const source = name === database.name ? database : await openDatabase(name, idb);
    try {
      const check = source.transaction([ROOTS, META], 'readonly');
      const [marker, rows] = await Promise.all([requestResult(check.objectStore(META).get(UNSCOPED_IMPORTED)),
        roots.length ? requestResult(check.objectStore(ROOTS).getAll()) : []]);
      await transactionDone(check);
      if (marker !== undefined) imported.add(name);
      if (!Array.isArray(rows) || !rows.every(isRootRecord)) throw new Error('Invalid scoped root records');
      for (const root of roots) {
        if (rows.some((row) => row.rootId === root.rootId && row.storeName === root.storeName)) copies.add(root);
      }
    } finally { if (source !== database) source.close(); }
  }
  const owned: RootRecord[] = [];
  for (const record of roots) {
    if (copies.has(record)) continue;
    let binding: Binding | null = null;
    // Retirement deletes the store. Never recreate it just to look for its owner.
    if (databases.has(record.storeName)) {
      const store = await openLocalStore(record.storeName, idb);
      try { binding = await store.getBinding() ?? await store.getPendingBinding(); }
      finally { store.close(); }
    }
    if (!binding) {
      // A committed installation needs its store. Some older opens recreated
      // an empty database after retirement. Provisional rows can lack a binding.
      if (imported.size && record.state !== 'setting-up') copies.add(record);
      continue;
    }
    if (binding.vaultId !== record.rootId) continue;
    const owner = vault.name + ':' + accountScopeKey(binding);
    if (imported.has(owner)) copies.add(record); // Imported once, then retired.
    else if (scope && owner === database.name) owned.push(record);
  }
  if (scope && !imported.has(database.name)) {
    const read = vault.transaction([LOCAL_ITEMS, DOWNLOAD_MODES, META], 'readonly');
    const [items, modes, meta] = await Promise.all([LOCAL_ITEMS, DOWNLOAD_MODES, META]
      .map((store) => requestResult(read.objectStore(store).getAll())));
    await transactionDone(read);
    const ids = new Set(owned.map(({ rootId }) => rootId));
    const write = database.transaction([ROOTS, LOCAL_ITEMS, DOWNLOAD_MODES, META], 'readwrite');
    for (const root of owned) write.objectStore(ROOTS).put(root);
    for (const item of items as LocalItemRecord[]) if (ids.has(item.rootId)) write.objectStore(LOCAL_ITEMS).put(item);
    for (const mode of modes as DownloadModeRecord[]) if (ids.has(mode.rootId)) write.objectStore(DOWNLOAD_MODES).put(mode);
    const deferred = (meta as MetaRecord[]).find(({ key }) => key === DEFERRED_VAULT_CHANGES);
    if (deferred !== undefined) write.objectStore(META).put({ ...deferred,
      value: (deferred.value as DeferredVaultChange[]).filter(({ change }) => owned.some(({ path, kind }) =>
        kind === 'file' ? pathKey(path) === pathKey(change.path) : relativePath(change.path, path) !== null)) });
    write.objectStore(META).put({ key: UNSCOPED_IMPORTED, value: true });
    await transactionDone(write);
    for (const root of owned) copies.add(root);
  }
  if (!copies.size) return false;
  // Commit the scoped installation first. Recheck the original row under the
  // write lock so an interrupted import can safely retry on the next open.
  const retire = vault.transaction([ROOTS, LOCAL_ITEMS, DOWNLOAD_MODES], 'readwrite');
  const legacy = retire.objectStore(ROOTS);
  for (const root of copies) {
    const current = await requestResult(legacy.get(root.rootId));
    if (!isRootRecord(current) || !samePlacement(root, current, root.pendingPlacement?.intentId)) continue;
    legacy.delete(root.rootId);
    deleteByRoot(retire.objectStore(LOCAL_ITEMS), root.rootId);
    deleteByRoot(retire.objectStore(DOWNLOAD_MODES), root.rootId);
  }
  await transactionDone(retire);
  return true;
}

export async function migrateLegacyBinding(
  registry: Registry,
  legacyStore: LocalStore,
  installId: string,
  backup: MigrationBackupWriter,
  adapter?: MigrationVault,
): Promise<RootRecord | null> {
  // A vault-top binding can predate the registry or have completed its earlier migration.
  await legacyStore.migrateLocalPaths((path, required) => reserveLegacyPath(registry, path, adapter, required));
  const legacyStoreName = `${LEGACY_STORE_PREFIX}${installId}`;
  const alreadyMigrated = (await registry.roots()).find((record) => record.storeName === legacyStoreName);
  const migrationRegistry = asMigrationRegistry(registry);
  const migration = migrationRegistry === null
    ? { backupComplete: alreadyMigrated !== undefined, migrationComplete: alreadyMigrated !== undefined }
    : await migrationRegistry[READ_MIGRATION_STATE]();
  if (migration.migrationComplete) return alreadyMigrated ?? null;

  const committed = await legacyStore.getBinding();
  const pending = committed === null ? await legacyStore.getPendingBinding() : null;
  const binding = committed ?? pending;
  if (binding === null) return null;
  const state: RootState = committed === null ? 'setting-up' : 'active';
  const record = rootFromBinding(binding, legacyStoreName, state);
  if (!migration.backupComplete) {
    const [cursor, nodes, queued, deferred, unsyncable, pendingHooks, bindingJournal, fileStates, transfers] =
      await Promise.all([
        legacyStore.cursor(),
        legacyStore.nodes(),
        legacyStore.queued(),
        legacyStore.deferred(),
        legacyStore.unsyncable(),
        legacyStore.pendingHooks(),
        legacyStore.bindingJournal(),
        legacyStore.fileStates(),
        legacyStore.transfers(),
      ]);
    const updateLists = await Promise.all(nodes.map(({ id }) => legacyStore.updates(id)));
    const backupRecord = {
      version: 1,
      binding: {
        rootId: binding.vaultId,
        name: binding.vaultName,
        userId: binding.userId,
        boundAt: binding.boundAt,
        role: binding.role ?? 'owner',
        ownerName: binding.ownerName ?? '',
        state,
      },
      cursor,
      counts: {
        nodes: nodes.length,
        queued: queued.length,
        deferred: deferred.length,
        unsyncable: unsyncable.length,
        pendingHooks: pendingHooks.length,
        bindingJournal: bindingJournal.length,
        updates: updateLists.reduce((count, updates) => count + updates.length, 0),
        fileStates: fileStates.length,
        transfers: transfers.length,
      },
    };
    await backup(
      `${BACKUP_FOLDER}/legacy-binding-${installId}.json`,
      `${JSON.stringify(backupRecord, null, 2)}\n`,
    );
    await migrationRegistry?.[WRITE_MIGRATION_STATE]({ backupComplete: true, migrationComplete: false });
  }
  if (alreadyMigrated === undefined) await registry.putRoot(record);
  await migrationRegistry?.[WRITE_MIGRATION_STATE]({ backupComplete: true, migrationComplete: true });
  return alreadyMigrated ?? record;
}

function rootFromBinding(binding: Binding, storeName: string, state: RootState): RootRecord {
  return {
    rootId: binding.vaultId,
    name: binding.vaultName,
    kind: 'folder',
    role: binding.role ?? 'owner',
    ownerName: binding.ownerName ?? '',
    storeName,
    path: '',
    state,
  };
}

function openDatabase(name: string, idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(ROOTS)) database.createObjectStore(ROOTS, { keyPath: 'rootId' });
      if (!database.objectStoreNames.contains(LOCAL_ITEMS)) {
        database.createObjectStore(LOCAL_ITEMS, { keyPath: 'key' }).createIndex(ROOT_ID, ROOT_ID);
      }
      if (!database.objectStoreNames.contains(DOWNLOAD_MODES)) {
        database.createObjectStore(DOWNLOAD_MODES, { keyPath: 'key' }).createIndex(ROOT_ID, ROOT_ID);
      }
      if (!database.objectStoreNames.contains(META)) database.createObjectStore(META, { keyPath: 'key' });
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open root registry'));
    request.onblocked = () => reject(new Error('Root registry upgrade was blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}

function requestResult(request: IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as unknown);
    request.onerror = () => reject(request.error ?? new Error('Root registry request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Root registry transaction failed'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Root registry transaction aborted'));
  });
}

function deleteByRoot(store: IDBObjectStore, rootId: string): void {
  const request = store.index(ROOT_ID).openCursor(rootId);
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) return;
    cursor.delete();
    cursor.continue();
  };
}

function modeKey(rootId: string, folderNodeId: string): string {
  return `${rootId}:${folderNodeId}`;
}

function assertLocalPath(path: string): void {
  if (path !== '' && path.split('/').some((part) => validateName(part) !== null)) {
    throw new Error('Invalid local path');
  }
}

function assertPlacementPath(path: string, allowTop = false): void {
  if (typeof path !== 'string' || (!path && !allowTop) || nameKey(path.split('/')[0]!) === '.trash') {
    throw new Error('Invalid placement path');
  }
  assertLocalPath(path);
}

function folderRecords(value: unknown): CreatedFolder[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((row): row is CreatedFolder => isObject(row) &&
    typeof row.path === 'string' && (row.ctime === null || typeof row.ctime === 'number' &&
      Number.isFinite(row.ctime) && row.ctime > 0))) throw new Error('Invalid created folders');
  for (const { path } of value) assertPlacementPath(path);
  return value;
}

async function changeFoldersIn(store: IDBObjectStore, change: (rows: CreatedFolder[]) => CreatedFolder[]): Promise<void> {
  const previous = await requestResult(store.get(CREATED_FOLDERS)) as MetaRecord | undefined;
  const current = folderRecords(previous?.value);
  const next = change(current);
  if (current.length || next.length) store.put({ key: CREATED_FOLDERS, value: next });
}

async function reserveLocalPathIn(store: IDBObjectStore, path: string, key = LOCAL_PATHS): Promise<void> {
  assertLocalPath(path);
  const current = await requestResult(store.get(key)) as MetaRecord | undefined;
  const paths = localPathsValue(current?.value);
  if (!paths.some((item) => pathKey(item) === pathKey(path))) paths.push(path);
  store.put({ key, value: paths });
}

async function releaseLocalPathIn(store: IDBObjectStore, path: string, key = LOCAL_PATHS): Promise<void> {
  const current = await requestResult(store.get(key)) as MetaRecord | undefined;
  const paths = localPathsValue(current?.value).filter((item) => pathKey(item) !== pathKey(path));
  store.put({ key, value: paths });
}

function localPathsValue(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((path): path is string => typeof path === 'string')) {
    throw new Error('Invalid local paths');
  }
  for (const path of value) assertLocalPath(path);
  return value;
}

/** An account operation may hold a stale copy. Only a live observation changes the location. */
function withLocation(record: RootRecord, previous?: RootRecord): RootRecord {
  const next = { ...record };
  delete next.physicalPath;
  delete next.rejectedFolderCtime;
  if (previous?.storeName === record.storeName && previous.kind === record.kind) {
    if (previous.physicalPath !== undefined && previous.physicalPath !== next.path) next.physicalPath = previous.physicalPath;
    if (previous.rejectedFolderCtime !== undefined) next.rejectedFolderCtime = previous.rejectedFolderCtime;
  }
  return next;
}

function joinPath(parent: string, rel: string): string {
  return parent === '' ? rel : rel === '' ? parent : `${parent}/${rel}`;
}

function relativePath(path: string, parent: string): string | null {
  const parts = path === '' ? [] : path.split('/');
  const prefix = parent === '' ? [] : parent.split('/');
  return prefix.length <= parts.length && prefix.every((part, i) => nameKey(part) === nameKey(parts[i]!))
    ? parts.slice(prefix.length).join('/') : null;
}

function isCursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDownloadMode(value: unknown): value is DownloadMode {
  return value === 'available-offline' || value === 'notes-downloaded';
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function isFolderNodeId(value: unknown): value is string {
  return value === '' || isId(value);
}

function assertRootId(rootId: string): void {
  if (!isId(rootId)) throw new Error('Invalid root id');
}

function assertFolderNodeId(folderNodeId: string): void {
  if (!isFolderNodeId(folderNodeId)) throw new Error('Invalid folder node id');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRootRecord(value: unknown): value is RootRecord {
  return isObject(value) && isId(value.rootId) && typeof value.name === 'string' &&
    (value.physicalPath == null || typeof value.physicalPath === 'string') &&
    (value.rejectedFolderCtime === undefined || typeof value.rejectedFolderCtime === 'number') &&
    (value.lossFolderCtimes === undefined || isFolderCtimes(value.lossFolderCtimes)) &&
    (value.leadRootId == null || isId(value.leadRootId)) &&
    (value.kind === 'folder' || value.kind === 'file') &&
    (value.role === 'owner' || value.role === 'manager' || value.role === 'editor' || value.role === 'viewer') &&
    typeof value.ownerName === 'string' && typeof value.storeName === 'string' && typeof value.path === 'string' &&
    (value.state === 'active' || value.state === 'setting-up' || value.state === 'leaving') &&
    (value.mount === undefined || isObject(value.mount) && isId(value.mount.parentRootId) && isId(value.mount.mountNodeId)) &&
    (value.adoptionNeeded === undefined || value.adoptionNeeded === true) &&
    (value.restorePending === undefined || value.restorePending === true) &&
    (value.pendingPlacement === undefined || isPendingPlacement(value.pendingPlacement));
}

async function stopVersions(meta: IDBObjectStore): Promise<StopVersions> {
  return ((await requestResult(meta.get(STOP_VERSIONS)) as MetaRecord | undefined)?.value ?? {}) as StopVersions;
}

/** Stop, mount publication and cleanup all use these two stores. Walk the
 * committed mount chain here, never the engine's earlier routing snapshot.
 * Read-only checks guard runtime admission. Only a registration commit can
 * consume an explicit Add or resolve the regrant's own journal participant. */
async function checkActivation(tx: IDBTransaction, record: RootRecord, activation?: Activation, previous?: unknown) {
  const meta = tx.objectStore(META), roots = tx.objectStore(ROOTS);
  const read = async (key: string) => (await requestResult(meta.get(key)) as MetaRecord | undefined)?.value;
  const since = activation?.since;
  const [preferences, requests, cleanups, versions, saved] = await Promise.all([
    read(STOPPED_ROOTS), read(STOP_REQUESTS), read(CLEANUPS), since && stopVersions(meta),
    tx.mode === 'readonly' ? requestResult(roots.get(record.rootId)) : previous,
  ]);
  const stopped = new Set((preferences ?? []) as string[]);
  const retiring = stopRequests(requests);
  const journals = cleanupRecords(cleanups);
  const id = record.rootId;
  const reopen = activation?.explicit && versions && stopped.has(id);
  const release = journals.find((row) => row.id === activation?.regrant && row.reason !== 'stop' &&
    !row.cleared.includes(id) && row.roots.some((root) => root.rootId === id));
  if (activation?.regrant && !release) throw new ActivationBlocked();
  // An old standalone snapshot cannot detach a child from a committed
  // mount to evade its parent's Stop. Check both sides of a hand-over.
  const chains = [record];
  if (isRootRecord(saved) && saved.mount && saved.mount.parentRootId !== record.mount?.parentRootId) chains.push(saved);
  for (const start of chains) {
    const seen = new Set<string>();
    let current = start;
    for (;;) {
      const key = current.rootId;
      if (stopped.has(key) && !(key === id && reopen) || retiring.some((r) => r.rootId === key) ||
          versions && since && versions[key] !== since[key]) throw new ActivationBlocked();
      if (seen.has(key) || journals.some((row) => !(row === release && (key === id || start !== record)) &&
          !row.cleared.includes(key) && row.roots.some((r) => r.rootId === key))) throw new ActivationBlocked();
      seen.add(key);
      if (!current.mount) break;
      const parent = await requestResult(roots.get(current.mount.parentRootId));
      if (!isRootRecord(parent)) throw new ActivationBlocked();
      current = parent;
    }
  }
  if (tx.mode === 'readonly') {
    if (!activation?.prospective && (!isRootRecord(saved) || saved.storeName !== record.storeName || saved.state !== record.state ||
        saved.mount?.parentRootId !== record.mount?.parentRootId)) throw new ActivationBlocked();
    return;
  }
  if (reopen) {
    stopped.delete(id);
    meta.put({ key: STOPPED_ROOTS, value: [...stopped] });
  }
  if (release) {
    release.cleared.push(id);
    (release.retained ??= []).push(id);
    meta.put({ key: CLEANUPS, value: journals });
  }
}

function stopRequests(value: unknown): StopRequest[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((row): row is StopRequest => isObject(row) && isId(row.rootId) &&
    typeof row.storeName === 'string' && (row.boundAt === undefined || isCursor(row.boundAt)))) throw new Error('Invalid Stop requests');
  return value;
}

async function changeStopRequest(store: IDBObjectStore, rootId: string, request?: StopRequest): Promise<void> {
  const current = await requestResult(store.get(STOP_REQUESTS)) as MetaRecord | undefined;
  const requests = stopRequests(current?.value).filter((row) => row.rootId !== rootId);
  if (request) requests.push(request);
  store.put({ key: STOP_REQUESTS, value: stopRequests(requests) });
}

function cleanupRecords(value: unknown, writing = false): CleanupIntent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((row): row is CleanupIntent => {
    if (!isObject(row) || !isId(row.id) || !isId(row.leadRootId) || !isCursor(row.count) ||
      row.trackedCount !== undefined && (!isCursor(row.trackedCount) || row.trackedCount > row.count) ||
      !['removed', 'left', 'stop', 'remote-delete', 'owner-trash'].includes(row.reason as string) ||
      typeof row.noticeClaimed !== 'boolean' || !Array.isArray(row.roots) || !row.roots.length ||
      !row.roots.every(isRootRecord) || !Array.isArray(row.moves) || !Array.isArray(row.cleared)) return false;
    const roots = row.roots;
    const ids = new Set(roots.map((root) => root.rootId));
    if (row.restricted !== undefined && (row.restricted !== true || roots.length !== 1)) return false;
    if (row.boundAt !== undefined && (!isObject(row.boundAt) ||
      !Object.entries(row.boundAt).every(([id, time]) => ids.has(id) && isCursor(time)))) return false;
    if (row.folderCtimes !== undefined && (!isFolderCtimes(row.folderCtimes) ||
      !Object.keys(row.folderCtimes).every((id) => ids.has(id)))) return false;
    for (const field of ['sealed', 'swept', 'retained'] as const) {
      const entries = row[field];
      if (entries !== undefined && (!Array.isArray(entries) ||
        !entries.every((id: unknown) => isId(id) && ids.has(id)))) return false;
    }
    const retained = new Set<string>(Array.isArray(row.retained) ? row.retained : []);
    for (const id of retained) if (!row.cleared.includes(id)) return false;
    if (ids.size !== roots.length || new Set(roots.map((root) => pathKey(root.path))).size !== roots.length ||
      new Set(row.cleared).size !== row.cleared.length ||
      !row.cleared.every((id: unknown) => isId(id) && ids.has(id))) return false;
    for (const root of roots) {
      assertPlacementPath(root.path, root.kind === 'folder');
      if (root.pendingPlacement) assertPlacementPath(root.pendingPlacement.path, root.kind === 'folder');
    }
    const sources: string[] = [], destinations: string[] = [];
    const moved = new Set<string>();
    return row.moves.every((move) => {
      if (!isObject(move) || !isId(move.rootId) || moved.has(move.rootId) ||
        ids.has(move.rootId) && !retained.has(move.rootId) ||
        writing && move.phase !== undefined ||
        typeof move.from !== 'string' || typeof move.to !== 'string') return false;
      // IndexedDB reads are private copies. Discard any obsolete proof before returning one.
      if (!writing) delete move.phase;
      const { rootId, from, to } = move;
      if (retained.has(rootId) && !roots.some((root) => root.rootId === rootId && root.path === from)) return false;
      assertPlacementPath(from);
      assertPlacementPath(to);
      // Accept an old destination-relative source only when reading a veto.
      const original = roots.some((root) => root.kind === 'folder' && relativePath(from, root.path));
      if (!original && (writing || !destinations.some((path) => relativePath(from, path)))) return false;
      // Nested sources must be recorded inner first, with a lost folder between them.
      for (const source of sources) {
        if (containsPath(source, from)) return false;
        if (containsPath(from, source) && !roots.some((root) => root.kind === 'folder' &&
          relativePath(root.path, from) && relativePath(source, root.path))) return false;
      }
      if (overlaps([...destinations, from], to) ||
        roots.some((root) => root.rootId !== rootId && pathKey(root.path) === pathKey(from) || overlaps([root.path], to))) return false;
      moved.add(rootId);
      sources.push(from);
      destinations.push(to);
      return true;
    });
  })) throw new Error('Invalid cleanup journal');
  return value;
}

function adoptionRecords(value: unknown): Adoption[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((row): row is Adoption => isObject(row) && isId(row.rootId) &&
    isId(row.fromRootId) && isId(row.mountNodeId) && (row.kind === 'folder' || row.kind === 'file') &&
    (row.step === 'copying' || row.step === 'copied'))) throw new Error('Invalid adoption journal');
  return value;
}

function isLocalItemRecord(value: unknown): value is LocalItemRecord {
  return isObject(value) && typeof value.key === 'string' && isId(value.rootId) &&
    typeof value.rel === 'string' &&
    (value.pendingDelete === undefined || typeof value.pendingDelete === 'boolean') &&
    (value.preparing === undefined || typeof value.preparing === 'boolean') &&
    (value.including === undefined || value.including === true) &&
    (value.includeId === undefined || isId(value.includeId));
}

export function placementBaseline(record: RootRecord): string | undefined {
  const previous = record.pendingPlacement;
  return !previous || previous.reconcile === 'published' ? record.path : previous.baseline;
}

function isPendingPlacement(value: unknown): value is PendingPlacement {
  return isObject(value) && isId(value.intentId) && typeof value.path === 'string' &&
    (value.baseline === undefined || typeof value.baseline === 'string') &&
    (value.reconcile === undefined || value.reconcile === 'deferred' ||
      value.reconcile === 'published' || value.reconcile === 'failed') &&
    (value.name === undefined || typeof value.name === 'string');
}

function isDownloadModeRecord(value: unknown): value is DownloadModeRecord {
  return isObject(value) && typeof value.key === 'string' && isId(value.rootId) &&
    isFolderNodeId(value.folderNodeId) && isDownloadMode(value.mode);
}

function isMigrationState(value: unknown): value is MigrationState {
  return isObject(value) && typeof value.backupComplete === 'boolean' &&
    typeof value.migrationComplete === 'boolean';
}

function asMigrationRegistry(registry: Registry): MigrationRegistry | null {
  const candidate = registry as Partial<MigrationRegistry>;
  return typeof candidate[READ_MIGRATION_STATE] === 'function' &&
    typeof candidate[WRITE_MIGRATION_STATE] === 'function'
    ? candidate as MigrationRegistry
    : null;
}
