import { ID_PATTERN } from '@akashic-records/sync-shared';

import { pathKey } from './paths';
import type { RootKind, RootRole } from './rootsContract';
import type { Binding, LocalStore } from './store';

export const DATABASE_VERSION = 1;
const ROOTS = 'roots';
const LOCAL_ITEMS = 'localItems';
const DOWNLOAD_MODES = 'downloadModes';
const META = 'meta';
const ROOT_ID = 'rootId';
const ACCOUNT_CURSOR = 'accountCursor';
const AUTO_ADD = 'autoAdd';
const REGISTRY_PREFIX = 'akashic-records-vault:';
const LEGACY_STORE_PREFIX = 'akashic-records-sync:';
const BACKUP_FOLDER = 'Akashic Records backups';
const LEGACY_MIGRATION = 'legacyMigration';
const READ_MIGRATION_STATE = Symbol('readMigrationState');
const WRITE_MIGRATION_STATE = Symbol('writeMigrationState');

export type RootState = 'active' | 'setting-up' | 'leaving';
export type DownloadMode = 'available-offline' | 'notes-downloaded';

export interface RootRecord {
  rootId: string;
  name: string;
  kind: RootKind;
  role: RootRole;
  ownerName: string;
  storeName: string;
  path: string;
  state: RootState;
  pendingPlacement?: PendingPlacement;
}

export interface PendingPlacement {
  intentId: string;
  path: string;
  name?: string;
}

export interface PendingLocalItem {
  rootId: string;
  rel: string;
}

export interface Registry {
  close(): void;
  roots(): Promise<RootRecord[]>;
  putRoot(record: RootRecord): Promise<void>;
  deleteRoot(rootId: string): Promise<void>;
  localItems(rootId: string): Promise<string[]>;
  addLocalItem(rootId: string, rel: string): Promise<void>;
  pendingLocalItems(): Promise<PendingLocalItem[]>;
  completeLocalItem(rootId: string, rel: string): Promise<void>;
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

class IndexedDbRegistry implements Registry {
  constructor(private readonly database: IDBDatabase) {}

  close(): void {
    this.database.close();
  }

  async roots(): Promise<RootRecord[]> {
    const transaction = this.database.transaction(ROOTS, 'readonly');
    const stored = await requestResult(transaction.objectStore(ROOTS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isRootRecord)) throw new Error('Invalid root registry records');
    return stored.sort((left, right) => left.rootId.localeCompare(right.rootId));
  }

  async putRoot(record: RootRecord): Promise<void> {
    if (!isRootRecord(record)) throw new Error('Invalid root registry record');
    const transaction = this.database.transaction(ROOTS, 'readwrite');
    transaction.objectStore(ROOTS).put(record);
    await transactionDone(transaction);
  }

  async deleteRoot(rootId: string): Promise<void> {
    assertRootId(rootId);
    const transaction = this.database.transaction([ROOTS, LOCAL_ITEMS, DOWNLOAD_MODES], 'readwrite');
    transaction.objectStore(ROOTS).delete(rootId);
    deleteByRoot(transaction.objectStore(LOCAL_ITEMS), rootId);
    deleteByRoot(transaction.objectStore(DOWNLOAD_MODES), rootId);
    await transactionDone(transaction);
  }

  async localItems(rootId: string): Promise<string[]> {
    assertRootId(rootId);
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readonly');
    const stored = await requestResult(transaction.objectStore(LOCAL_ITEMS).index(ROOT_ID).getAll(rootId));
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalItemRecord)) throw new Error('Invalid local item records');
    return stored.map(({ rel }) => rel).sort((left, right) => left.localeCompare(right));
  }

  async addLocalItem(rootId: string, rel: string): Promise<void> {
    assertRootId(rootId);
    const record: LocalItemRecord = { key: `${rootId}:${pathKey(rel)}`, rootId, rel, pendingDelete: true };
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readwrite');
    const store = transaction.objectStore(LOCAL_ITEMS);
    const current = await requestResult(store.get(record.key));
    if (current === undefined) store.add(record);
    else {
      if (!isLocalItemRecord(current)) throw new Error('Invalid local item record');
      store.put({ ...current, pendingDelete: true });
    }
    await transactionDone(transaction);
  }

  async pendingLocalItems(): Promise<PendingLocalItem[]> {
    const transaction = this.database.transaction(LOCAL_ITEMS, 'readonly');
    const stored = await requestResult(transaction.objectStore(LOCAL_ITEMS).getAll());
    await transactionDone(transaction);
    if (!Array.isArray(stored) || !stored.every(isLocalItemRecord)) throw new Error('Invalid local item records');
    return stored.filter(({ pendingDelete }) => pendingDelete === true)
      .map(({ rootId, rel }) => ({ rootId, rel }))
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

  private async readMeta(key: string): Promise<unknown> {
    const transaction = this.database.transaction(META, 'readonly');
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

export async function openRegistry(installId: string, idb: IDBFactory): Promise<Registry> {
  return new IndexedDbRegistry(await openDatabase(`${REGISTRY_PREFIX}${installId}`, idb));
}

export async function migrateLegacyBinding(
  registry: Registry,
  legacyStore: LocalStore,
  installId: string,
  backup: MigrationBackupWriter,
): Promise<RootRecord | null> {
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
    (value.kind === 'folder' || value.kind === 'file') &&
    (value.role === 'owner' || value.role === 'manager' || value.role === 'editor' || value.role === 'viewer') &&
    typeof value.ownerName === 'string' && typeof value.storeName === 'string' && typeof value.path === 'string' &&
    (value.state === 'active' || value.state === 'setting-up' || value.state === 'leaving') &&
    (value.pendingPlacement === undefined || isPendingPlacement(value.pendingPlacement));
}

function isLocalItemRecord(value: unknown): value is LocalItemRecord {
  return isObject(value) && typeof value.key === 'string' && isId(value.rootId) &&
    typeof value.rel === 'string' &&
    (value.pendingDelete === undefined || typeof value.pendingDelete === 'boolean');
}

function isPendingPlacement(value: unknown): value is PendingPlacement {
  return isObject(value) && isId(value.intentId) && typeof value.path === 'string' &&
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
