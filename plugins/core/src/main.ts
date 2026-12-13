import { nameKey, newId } from '@akashic-records/sync-shared';
import {
  Menu,
  Notice,
  Platform,
  Plugin,
  type App,
  type EventRef,
  type FileView,
  type Modal,
  TFile,
  TFolder,
  type WorkspaceLeaf,
} from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { AuthRequestError, SessionManager, type SecretStore, type SessionState } from './account/session';
import { SignInFlow } from './account/signin';
import { ConnectionService, defaultClock, type ConnectionSnapshot } from './client/connection';
import { NetworkError } from './client/transport';
import { SyncApi, SyncApiError } from './sync/api';
import { AccountSync } from './sync/accountSync';
import { backupNotes } from './sync/backup';
import {
  captureFileRevision, embeddedCompanions, noteBasename, type CompanionSource,
} from './sync/companions';
import type { VaultAdapter } from './sync/adapter';
import { inventoryLocalNotes, planBinding, type BindingProgress } from './sync/binding';
import type { Invitation, ShareRole, VaultInfo } from './sync/contract';
import type { EditorSyncEngine } from './sync/editor';
import { syncEditorExtension } from './sync/editor';
import { EmbedIndexes, verifiedLinks } from './sync/embedIndexes';
import { NotDownloadedIndex, registerDownloadButtons } from './sync/embeds';
import { resolvePlaceholdersBeforeUnbind } from './sync/files';
import { SyncEngine, type EngineStatus, type OpenNotesSource, type SyncStatus } from './sync/engine';
import { ObsidianVaultAdapter } from './sync/obsidianAdapter';
import { classify } from './sync/paths';
import { InvitationActions } from './sync/invitationActions';
import { InvitationPoller } from './sync/invitations';
import { LinkedFiles, matchesNoteText, matchesSavedText } from './sync/linkedFiles';
import { migrateLegacyBinding, openRegistry, type Registry } from './sync/registry';
import { RootActionModal, RootActions, createRootActionPrompt, pinShareTarget, type SharePrimary, type ShareTarget } from './sync/rootActions';
import { RootActionCoordinator } from './sync/rootActionCoordinator';
import type { RootInfo, RootKind } from './sync/rootsContract';
import { chooseRescueFolder, RESCUE_MARKER } from './sync/roleGate';
import { isSharedBinding, openLocalStore, type Binding, type LocalStore } from './sync/store';
import { createBrowserThumbnailRenderer } from './sync/thumbnailRenderer';
import { obsidianTransport } from './obsidianTransport';
import { platformName, sanitizeSettings, type CoreSettings } from './settings';
import { normalizeBaseUrl } from './client/url';
import { BrowserContinuationModal } from './ui/BrowserContinuationModal';
import { AddRootsModal } from './ui/AddRootsModal';
import { AkashicPanel, VIEW_TYPE_AKASHIC } from './ui/AkashicPanel';
import { confirmAction } from './ui/ConfirmModal';
import { DevicesModal } from './ui/DevicesModal';
import { Explorer } from './ui/explorer';
import { HistoryModal } from './ui/HistoryModal';
import { addAkashicFileMenu, type AkashicMenuHost, type MenuRootContext } from './ui/menus';
import { NoteHeader } from './ui/noteHeader';
import type { PreviewCardInput } from './ui/PreviewCard';
import { PlaceholderOpenView } from './ui/PlaceholderOpenView';
import { ShareModal } from './ui/ShareModal';
import { AkashicSettingTab } from './ui/SettingsTab';
import { SignInCodeModal } from './ui/SignInCodeModal';
import { StatusBar } from './ui/statusBar';
import { TrashModal } from './ui/TrashModal';
import { AkashicUiState } from './ui/uiState';
import { noticeText } from './ui/format';

const INSTALL_ID_KEY = 'akashic-records-install-id';
const RESCUE_FOLDERS_KEY = 'akashic-records-rescue-folders';
const INSTALL_ID_PATTERN = /^[0-9a-f]{16}$/;
const RESCUE_NONCE_PATTERN = /^[0-9a-f]{32}$/;

export const SHARED_VAULT_EMPTY_REFUSAL =
  'A shared vault opens only in an empty Obsidian vault. Create a new vault for it.';
export const SHARED_SETUP_ROLE_CHANGED =
  'Your role in this shared vault changed while setup was interrupted. ' +
  'Cancel setup in settings, then open the vault in a new empty Obsidian vault.';

export type BindTarget =
  | { kind: 'new'; name: string }
  | { kind: 'existing'; vault: VaultInfo };

export interface BindingPreview {
  target: BindTarget;
  plan: Awaited<ReturnType<typeof planBinding>>;
  localNotePaths: string[];
  sharedVaultEmpty?: boolean;
  sharedVaultBlockers?: string[];
  sharedRefusal?: string;
}

export interface BindingStartResult {
  connected: boolean;
}

type SyncSectionState =
  | { kind: 'signed-out' }
  | { kind: 'unbound' }
  | { kind: 'pending'; binding: Binding }
  | { kind: 'bound'; binding: Binding; status: SyncStatus };

interface NotSyncedFile {
  path: string;
  reason: string;
}

interface RescueFolderRecord {
  path: string;
  nonce: string;
}

export default class AkashicRecordsPlugin extends Plugin {
  settings: CoreSettings = sanitizeSettings(undefined);
  connection: ConnectionService = new ConnectionService(obsidianTransport);
  sessions!: SessionManager;
  syncEngine: SyncEngine | null = null;
  rootActions: RootActions | null = null;
  uiState!: AkashicUiState;
  syncRegistry!: Registry;
  private syncStoreHandle: LocalStore | null = null;
  private syncStoreOpening: Promise<LocalStore> | null = null;
  private syncStoreEpoch = 0;
  private installId!: string;
  private signInFlow!: SignInFlow;
  private disposed = false;
  private workspaceReady = false;
  private signOutGeneration = 0;
  private syncGeneration = 0;
  private syncEngineGeneration = -1;
  private rootActionsGeneration = -1;
  private syncAccountIdentity: string | null = null;
  private syncTransition: Promise<void> = Promise.resolve();
  private offSession: (() => void) | null = null;
  private offSyncStatus: (() => void) | null = null;
  private offSyncTransfers: (() => void) | null = null;
  private offSyncNodes: (() => void) | null = null;
  private accountSync: AccountSync | null = null;
  private rootActionCoordinator: RootActionCoordinator | null = null;
  private invitationPoller: InvitationPoller | null = null;
  private readonly visibleInvitationViews = new Set<HTMLElement>();
  private offFeedStatus: (() => void) | null = null;
  readonly invitationActions: InvitationActions = new InvitationActions({
    accept: (id) => this.acceptInvitation(id),
    decline: (id) => this.declineInvitation(id),
    refresh: () => this.checkInvitations(true),
    generation: () => this.syncGeneration,
    notice: (message) => { if (!this.disposed) new Notice(message); },
  });
  private invitationAccount: string | null = null;
  private invitationBinding: string | null = null;
  private readonly editorSync = new EditorEngineHost((path, text) => this.linkedFiles?.unboundEdit(path, text));
  private readonly notDownloadedIndex = new NotDownloadedIndex();
  private readonly accountModals = new Set<Modal>();
  private readonly syncModals = new Set<Modal>();
  private readonly syncUiListeners = new Set<() => void>();
  private readonly restoredRootsAwaitingAdd = new Map<string, number>();
  private activeShareModal: ShareModal | null = null;
  private activeShareRootId: string | null = null;
  private linkedFiles: LinkedFiles | null = null;
  private readonly vaultAdapter = new ObsidianVaultAdapter(this.app);
  private readonly embedIndexes = new EmbedIndexes(this.app, (path) => this.syncEngine?.shareableNodeId(path, 'note') ?? null);
  private bindingInFlight = false;
  private syncBinding: Binding | null = null;
  private pendingSyncBinding: Binding | null = null;
  private syncCacheGeneration = 0;
  private syncNoteIdsByPath = new Map<string, string>();
  private syncFilePaths = new Set<string>();
  private bindingNotSynced: NotSyncedFile[] = [];
  private browserContinuationModal: BrowserContinuationModal | null = null;
  private explorer: Explorer | null = null;
  private noteHeader: NoteHeader | null = null;
  private readonly updateRequiredNotices = new Set<string>();
  private filesSummaryNoticeShown = false;
  private readonly pendingPlaceholderOpens = new Map<WorkspaceLeaf, { engine: SyncEngine; file: TFile }>();
  private readonly placeholderOpenViews = new Map<WorkspaceLeaf, {
    reloading?: boolean;
    file: TFile;
    nodeId: string | null;
    sha256: string | null;
    state: PreviewCardInput['state'];
    retry: () => void;
    card: PlaceholderOpenView;
  }>();

  get syncStore(): LocalStore {
    if (this.syncStoreHandle === null) throw new Error('Local sync storage is not open');
    return this.syncStoreHandle;
  }

  set syncStore(store: LocalStore) {
    this.syncStoreEpoch++;
    this.syncStoreHandle = store;
  }

  override async onload(): Promise<void> {
    const { vault, metadataCache } = this.app;
    const changed = (path: string) => {
      this.vaultAdapter.changed(path);
      this.linkedFiles?.retry(path);
    };
    this.registerEvent(vault.on('modify', (file) => { changed(file.path); this.embedIndexes.touch(file); }));
    this.registerEvent(vault.on('delete', (file) => { changed(file.path); this.embedIndexes.touch(file); }));
    this.registerEvent(vault.on('create', (file) => { changed(file.path); this.embedIndexes.touch(file, true); }));
    this.registerEvent(vault.on('rename', (file, oldPath) => {
      changed(oldPath);
      changed(file.path);
      this.embedIndexes.rename(file, oldPath);
    }));
    this.registerEvent(metadataCache.on('changed', (file, data, cache) => {
      const links = this.embedIndexes.changed(file, data, cache);
      this.linkedFiles?.changed(file, data, links);
    }));
    this.registerEvent(metadataCache.on('resolved', () => {
      this.embedIndexes.resolutionComplete();
      this.linkedFiles?.retry();
    }));
    const settings: unknown = await this.loadData();
    if (this.disposed) return;
    this.settings = sanitizeSettings(settings);
    const installId = this.getOrCreateInstallId();
    this.installId = installId;
    const syncStore = await openLocalStore(`akashic-records-sync:${installId}`, indexedDB);
    if (this.disposed) {
      syncStore.close();
      return;
    }
    this.syncStore = syncStore;
    const syncRegistry = await openRegistry(installId, indexedDB);
    if (this.disposed) {
      syncRegistry.close();
      this.dropSyncStore(syncStore);
      return;
    }
    try {
      await migrateLegacyBinding(syncRegistry, syncStore, installId,
        (path, contents) => this.vaultAdapter.writeText(path, contents));
    } catch (error) {
      syncRegistry.close();
      this.dropSyncStore(syncStore);
      throw error;
    }
    this.syncRegistry = syncRegistry;
    const secrets: SecretStore = {
      get: (name) => this.app.secretStorage.getSecret(name),
      set: (name, value) => this.app.secretStorage.setSecret(name, value),
    };
    const clock = defaultClock();
    this.sessions = new SessionManager(obsidianTransport, secrets, installId, clock);
    this.signInFlow = new SignInFlow(this.sessions, secrets, installId, clock);
    this.invitationPoller = new InvitationPoller(
      { myInvitations: () => this.createSyncApi().myInvitations() },
      (message) => { if (!this.disposed) new Notice(message); },
      clock,
    );
    this.applyConnectionConfig();
    // Invalidate the account generation before the projection handles the same session signal.
    this.offSession = this.sessions.subscribe((state) => {
      if (this.syncIdentity(state) === this.syncAccountIdentity) return;
      void this.setSyncState(state);
    });
    this.uiState = new AkashicUiState({
      generation: () => this.syncGeneration,
      sessionState: () => this.sessions.getState(),
      connectionSnapshot: () => this.connection.getSnapshot(),
      engine: () => {
        const engine = this.syncEngine;
        return this.syncEngineGeneration === this.syncGeneration
          && engine !== null && typeof engine.status === 'function' && typeof engine.transfers === 'function'
          ? engine
          : null;
      },
      rootRecords: () => this.syncRegistry.roots(),
      invitations: () => this.getInvitations(),
      people: async (rootId) => (await this.createSyncApi().people(rootId)).people,
      rootIdForPath: (path) => this.syncEngine?.rootForPath(path)?.rootId ?? null,
      subscribeSession: (listener) => this.sessions.subscribe(listener),
      subscribeConnection: (listener) => this.connection.subscribe(listener),
      subscribeUi: (listener) => this.subscribeSyncUi(listener),
      subscribeInvitations: (listener) => this.subscribeInvitations(listener),
    });
    const workspaceDocument = this.app.workspace.containerEl.doc;
    registerDownloadButtons(
      this,
      this.notDownloadedIndex,
      (nodeId) => this.downloadPreviewFile(nodeId),
      Object.assign((nodeId: string, sha256: string) => this.thumbnailFor(nodeId, sha256), {
        subscribe: (nodeId: string, sha256: string, listener: () => void) =>
          this.syncEngine?.subscribeThumbnail(nodeId, sha256, listener) ?? (() => undefined),
      }),
    );
    this.explorer = new Explorer(workspaceDocument, this.uiState, {
      openPanel: () => { void this.activateView(); },
      newNote: (path, generation) => this.createExplorerItem(path, 'note', generation),
      newFolder: (path, generation) => this.createExplorerItem(path, 'folder', generation),
      share: (path, generation) => {
        const context = this.rootMenuContext(path);
        if (context === null || context.generation !== generation) return;
        const folder = this.app.vault.getAbstractFileByPath(path);
        if (!(folder instanceof TFolder)) return;
        this.openShareTarget({
          rootId: context.rootId, rel: context.rel, name: folder.name, kind: 'folder',
        }, generation);
      },
      more: (path, generation, event) => this.openExplorerMenu(path, generation, event),
      ensureSharedFolder: () => this.ensureSharedFolder(),
      checkInvitations: () => this.checkInvitations(),
      watchInvitations: (folder) => this.watchInvitations(folder),
    }, this.invitationActions);
    this.explorer.start();
    this.noteHeader = new NoteHeader(this.app.workspace, workspaceDocument, this.uiState, {
      openPanel: () => { void this.activateView(); },
      share: (rootId, path, generation) => this.openShareNote(rootId, path, generation),
    }, Platform.isPhone);
    this.noteHeader.start();
    this.register(() => {
      this.explorer?.stop();
      this.explorer = null;
      this.noteHeader?.stop();
      this.noteHeader = null;
    });
    this.registerEvent(this.app.workspace.on('file-open', (file) => {
      this.notifySyncUi();
      if (file === null) return;
      this.routePlaceholderOpen(file);
    }));
    this.registerEvent(this.app.workspace.on('layout-change', () => {
      if (this.placeholderOpenViews.size === 0) return;
      const leaves = new Set<WorkspaceLeaf>();
      this.app.workspace.iterateAllLeaves((leaf) => { leaves.add(leaf); });
      for (const [leaf, owned] of this.placeholderOpenViews) {
        if (!leaves.has(leaf) || !this.leafStillShows(leaf, owned.file)) this.clearPlaceholderOpenView(leaf);
      }
    }));
    this.registerEditorExtension(syncEditorExtension(this.editorSync));
    await this.setSyncState(this.sessions.getState());
    if (this.disposed) return;
    this.app.workspace.onLayoutReady(() => {
      this.workspaceReady = true;
      this.app.workspace.detachLeavesOfType('akashic-records-sync');
      void this.prepareSignIn();
      this.restartInvitationPolling();
      void this.startAccountServices(this.syncGeneration);
    });

    this.registerDomEvent(workspaceDocument, 'visibilitychange', () => {
      this.updateInvitationCadence();
      if (workspaceDocument.visibilityState === 'visible') void this.resumeSync();
    });
    if (typeof window !== 'undefined') {
      this.registerDomEvent(window, 'online', () => void this.resumeSync());
    }

    this.registerObsidianProtocolHandler('akashic-records-auth', (params) => this.completeSignInRedirect({
      code: params.code,
      state: params.state,
    }));
    this.registerView(VIEW_TYPE_AKASHIC, (leaf) => new AkashicPanel(leaf, this));
    this.addSettingTab(new AkashicSettingTab(this.app, this));
    this.addRibbonIcon('cloud', 'Open the Akashic panel', () => void this.activateView());
    const statusBar = new StatusBar(this, this.uiState, () => { void this.activateView(); });
    this.register(() => statusBar.dispose());

    this.addCommand({
      id: 'open-akashic-panel',
      name: 'Open Akashic panel',
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: 'test-connection',
      name: 'Test connection',
      callback: () => void this.testConnection({ notify: true }),
    });
    this.addCommand({
      id: 'cancel-connection-test',
      name: 'Cancel connection test',
      checkCallback: (checking) => {
        if (this.connection.getSnapshot().kind !== 'checking') return false;
        if (!checking) this.connection.cancel();
        return true;
      },
    });
    this.addCommand({ id: 'sign-in', name: 'Sign in', callback: () => void this.signIn() });
    this.addCommand({ id: 'sign-out', name: 'Sign out', callback: () => void this.signOut() });
    this.addCommand({
      id: 'enter-sign-in-code',
      name: 'Enter sign-in code',
      callback: () => this.openSignInCodeModal(),
    });
    this.addCommand({
      id: 'download-all-attachments',
      name: 'Download all attachments',
      callback: () => {
        void this.downloadAllFiles().catch(() => {
          if (!this.disposed) new Notice('The attachments could not be downloaded. Try again from settings.');
        });
      },
    });
    this.addCommand({
      id: 'show-version-history',
      name: 'Show version history',
      // Every role reads version history (spec §4.1); the dialog offers restore to writers only.
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const context = file === null ? null : this.rootMenuContext(file.path);
        if (file === null || context === null) return false;
        if (!checking) {
          void this.syncEngine?.nodeIdForPath(file.path).then((nodeId) => {
            if (nodeId !== null) this.openHistoryModal(
              context.rootId,
              nodeId,
              file.path.toLocaleLowerCase().endsWith('.md') ? 'note' : 'file',
              context.generation,
            );
          }).catch(() => undefined);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'share-this-vault',
      name: 'Share this vault…',
      checkCallback: (checking) => {
        if (!this.canShareCurrentBinding()) return false;
        if (!checking) this.openShareModal();
        return true;
      },
    });
    const menuHost = this.createMenuHost();
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      addAkashicFileMenu(menu, file, menuHost);
    }));
    this.addCommand({
      id: 'open-trash',
      name: 'Open trash',
      // Every role reads trash (spec §4.1); the dialog gates restore and empty by role.
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const context = file === null ? null : this.rootMenuContext(file.path);
        if (context === null || this.sessions.getState().kind !== 'signed_in') return false;
        if (!checking) this.openTrashModal(context.rootId, context.generation);
        return true;
      },
    });
  }

  override onunload(): void {
    this.disposed = true;
    this.linkedFiles?.stop();
    this.linkedFiles = null;
    this.workspaceReady = false;
    this.invitationPoller?.stop();
    this.offFeedStatus?.();
    this.offFeedStatus = null;
    this.visibleInvitationViews.clear();
    this.syncGeneration++;
    this.offSession?.();
    this.offSession = null;
    this.offSyncStatus?.();
    this.offSyncStatus = null;
    this.offSyncTransfers?.();
    this.offSyncTransfers = null;
    this.offSyncNodes?.();
    this.offSyncNodes = null;
    const accountStopping = this.accountSync?.stop() ?? Promise.resolve();
    this.accountSync = null;
    this.rootActions?.stop();
    this.rootActions = null;
    this.rootActionCoordinator?.dispose();
    this.rootActionCoordinator = null;
    this.rootActionsGeneration = -1;
    this.pendingPlaceholderOpens.clear();
    for (const leaf of this.placeholderOpenViews.keys()) this.clearPlaceholderOpenView(leaf);
    this.explorer?.stop();
    this.explorer = null;
    this.noteHeader?.stop();
    this.noteHeader = null;
    this.editorSync.setEngine(null);
    const engine = this.syncEngine;
    this.syncEngine = null;
    this.syncEngineGeneration = -1;
    const stopping = engine?.stop() ?? Promise.resolve();
    const transitions = this.syncTransition;
    const store = this.syncStoreHandle;
    const registry = this.syncRegistry;
    void (async () => {
      try {
        await Promise.allSettled([accountStopping, stopping, transitions]);
      } finally {
        store?.close();
        registry?.close();
      }
    })();
    this.signInFlow?.dispose();
    this.sessions?.dispose();
    this.connection.dispose();
    this.uiState?.dispose();
    this.closeBrowserContinuationModal();
    for (const modal of this.accountModals) modal.close();
    this.accountModals.clear();
    this.closeSyncModals();
  }

  private applyConnectionConfig(): void {
    this.sessions.configure(this.settings.serviceUrl);
    this.connection.configure({
      baseUrl: this.settings.serviceUrl,
      timeoutMs: this.settings.timeoutSeconds * 1000,
      getToken: (baseUrl) => this.sessions.getAccessToken(baseUrl),
      onUnauthorized: (baseUrl, rejectedAccessToken) => this.sessions.onUnauthorized(baseUrl, rejectedAccessToken),
    });
  }

  private getOrCreateInstallId(): string {
    const stored: unknown = this.app.loadLocalStorage(INSTALL_ID_KEY);
    if (typeof stored === 'string' && INSTALL_ID_PATTERN.test(stored)) return stored;
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    const installId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    this.app.saveLocalStorage(INSTALL_ID_KEY, installId);
    return installId;
  }

  /** Creation-backed records survive removal locally; legacy name-only entries prove nothing. */
  private recordedRescueFolders(): RescueFolderRecord[] {
    try {
      const stored: unknown = this.app.loadLocalStorage(RESCUE_FOLDERS_KEY);
      const parsed: unknown = typeof stored === 'string' ? JSON.parse(stored) : [];
      return Array.isArray(parsed) ? (parsed as unknown[]).flatMap((entry): RescueFolderRecord[] => {
        if (
          typeof entry !== 'object' || entry === null
          || !('path' in entry) || typeof entry.path !== 'string' || entry.path === '' || entry.path.includes('/')
          || !('nonce' in entry) || typeof entry.nonce !== 'string' || !RESCUE_NONCE_PATTERN.test(entry.nonce)
        ) return [];
        return [{ path: entry.path, nonce: entry.nonce }];
      }) : [];
    } catch {
      return [];
    }
  }

  private recordRescueFolder(path: string, nonce: string): void {
    const records = [...this.recordedRescueFolders().filter((entry) =>
      nameKey(entry.path) !== nameKey(path) && entry.nonce !== nonce), { path, nonce }].slice(-8);
    try {
      this.app.saveLocalStorage(RESCUE_FOLDERS_KEY, JSON.stringify(records));
    } catch {
      // Rescue itself must still succeed. Without the record, a later bind safely blocks.
    }
  }

  /** A record, matching marker and unique case-folded disk entry jointly prove provenance. */
  private async proveRescueFolderAdoption(adapter: VaultAdapter): Promise<RescueFolderRecord | null> {
    const recorded = this.recordedRescueFolders();
    if (recorded.length === 0) return null;
    const root = await adapter.listPath('');
    for (const record of [...recorded].reverse()) {
      const matches = [...root.files, ...root.folders]
        .filter((entry) => nameKey(entry) === nameKey(record.path));
      if (matches.length !== 1 || !root.folders.includes(matches[0]!)) continue;
      const path = matches[0]!;
      try {
        if (await adapter.readText(`${path}/${RESCUE_MARKER}`) === record.nonce) {
          return { path, nonce: record.nonce };
        }
      } catch {
        // Missing/unreadable/mismatched markers leave the ordinary folder as a named blocker.
      }
    }
    return null;
  }

  async updateSettings(patch: Partial<CoreSettings>): Promise<void> {
    if (this.disposed) return;
    const previousService = serviceUrlIdentity(this.settings.serviceUrl);
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    const serviceChanged = serviceUrlIdentity(this.settings.serviceUrl) !== previousService;
    if (serviceChanged) {
      this.signInFlow.discardPrepared();
      this.closeBrowserContinuationModal();
      this.invitationAccount = null;
      this.invitationPoller?.reset();
    }
    this.applyConnectionConfig();
    if (serviceChanged) this.restartInvitationPolling();
    await this.saveData(this.settings);
  }

  async prepareSignIn(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.signInFlow.prepare();
    } catch {
      // A foreground sign-in will retry and report a useful failure if preparation remains unavailable.
    }
  }

  async signIn(): Promise<void> {
    if (this.disposed) return;
    const generation = this.signOutGeneration;
    try {
      const preparedUrl = this.signInFlow.beginPrepared(
        this.settings.serviceUrl, this.settings.deviceName, platformName(),
      );
      if (preparedUrl !== null) {
        this.closeBrowserContinuationModal();
        window.open(preparedUrl);
        return;
      }
      const url = await this.signInFlow.begin(this.settings.serviceUrl, this.settings.deviceName, platformName());
      if (url !== null && !this.disposed && generation === this.signOutGeneration) {
        this.openBrowserContinuationModal(url);
      }
    } catch (error) {
      if (!this.disposed) new Notice(signInFailureMessage(error));
    }
  }

  async signOut(): Promise<void> {
    if (this.disposed) return;
    this.signOutGeneration++;
    this.invitationAccount = null;
    this.invitationPoller?.reset();
    this.closeSyncModals();
    try {
      this.signInFlow.cancel();
      this.closeBrowserContinuationModal();
      const stopping = this.stopSyncEngine();
      // SessionManager clears local credentials synchronously before its first network wait.
      const signingOut = this.sessions.signOut();
      const [, revoked] = await Promise.all([stopping, signingOut]);
      if (!this.disposed) new Notice(revoked ? 'Signed out.'
        : 'Signed out on this device. The server could not be reached, so also sign this device out from your account page.');
    } catch {
      if (!this.disposed) new Notice('Obsidian could not clear the saved sign-in securely.');
    }
  }

  openSignInCodeModal(): void {
    if (this.disposed) return;
    const modal = new SignInCodeModal(this.app, this, () => this.accountModals.delete(modal));
    this.accountModals.add(modal);
    modal.open();
  }

  openDevicesModal(): void {
    if (this.disposed) return;
    const modal = new DevicesModal(this.app, this.settings.serviceUrl, this.sessions, obsidianTransport,
      () => this.accountModals.delete(modal));
    this.accountModals.add(modal);
    modal.open();
  }

  openShareModal(): void {
    const binding = this.syncBinding;
    if (binding !== null) this.openShareModalForRoot(binding.vaultId);
  }

  openShareModalForRoot(rootId: string, generation = this.syncGeneration): void {
    const record = this.syncEngine?.rootRecord(rootId);
    const binding = this.syncBinding?.vaultId === rootId ? this.syncBinding : null;
    const name = record?.name ?? binding?.vaultName;
    if (name === undefined) return;
    // A note that is its own file root is titled like any note: without `.md`.
    const title = record?.kind === 'file' && name.toLowerCase().endsWith('.md') ? noteBasename(name) : name;
    this.openShareTarget({ rootId, rel: '', name: title, kind: record?.kind ?? 'folder' }, generation);
  }

  /**
   * The note header shares only its note (owner ruling 2026-12-11): the note as an item of the root holding it
   * (the deepest, so a mounted nested root's own), or the top of a file root that is the note itself.
   */
  openShareNote(rootId: string, path: string, generation = this.syncGeneration): void {
    const record = this.syncEngineGeneration === generation ? this.syncEngine?.rootRecord(rootId) ?? null : null;
    if (record === null) return;
    const rel = nameKey(path) === nameKey(record.path) ? ''
      : record.path === '' ? path
        : nameKey(path).startsWith(`${nameKey(record.path)}/`) ? path.slice(record.path.length + 1) : null;
    if (rel === null) return;
    const base = path.slice(path.lastIndexOf('/') + 1);
    const name = base.toLowerCase().endsWith('.md') ? noteBasename(base) : base;
    this.openShareTarget({ rootId, rel, name, kind: rel === '' ? record.kind : 'file' }, generation);
  }

  openShareTarget(target: ShareTarget, generation = this.syncGeneration): void {
    const { rootId } = target;
    if (
      !this.rootContextCurrent(rootId, generation)
      || !this.canShareRoot(rootId)
      || this.sessions.getState().kind !== 'signed_in' || this.activeShareModal !== null
    ) return;
    const primary = pinShareTarget(this.syncEngine!, target, this.app.vault);
    // Only the placement changes when this dialog completes a split.
    const primaryAt = (item: ShareTarget) => primary && { ...primary, rootId: item.rootId, rel: item.rel };
    const modal = new ShareModal(
      this.app,
      this.createSyncApi(),
      target,
      generation,
      (context) => this.rootContextCurrent(context.rootId, context.generation),
      (changedRootId, changedGeneration) => this.uiState.peopleChanged(changedRootId, changedGeneration),
      this.uiState.account.kind === 'signed-in' ? this.uiState.account.userId : null,
      (item, invite) => this.requireMenuActions(rootId, generation).shareItem(item, invite, primaryAt(item)),
      (item) => this.requireMenuActions(rootId, generation).splitItem(item, primaryAt(item)),
      this.companionSource(target, generation, primary),
    );
    this.activeShareModal = modal;
    this.activeShareRootId = rootId;
    this.trackSyncModal(modal, () => {
      if (this.activeShareModal === modal) {
        this.embedIndexes.cancelWait();
        this.activeShareModal = null;
        this.activeShareRootId = null;
      }
    });
  }

  /** The files a shared note embeds, and how to share later ones with the people who already have the note. */
  private companionSource(target: ShareTarget, generation: number, primary: SharePrimary | null): CompanionSource {
    const none: CompanionSource = { list: async () => [], grant: async () => undefined };
    const engine = this.syncEngineGeneration === generation ? this.syncEngine : null;
    if (engine === null || primary?.kind !== 'note') return none;
    const { path } = primary;
    return {
      list: async (isOpen, selected = []) => {
        const current = () => isOpen() && this.rootContextCurrent(target.rootId, generation) && primary.current() &&
          engine.shareableNodeId(path, 'note') === primary.nodeId;
        if (!current()) return [];
        const note = this.app.vault.getAbstractFileByPath(path);
        if (!(note instanceof TFile)) return [];
        // Pin at Invite, before even waiting for the note's index. A different
        // destination can be displayed for review but cannot join this invite.
        const pins = new Map(selected.map((item) => [item.path, {
          nodeId: item.nodeId, current: captureFileRevision(engine, item.path, item.nodeId),
        }]));
        const index = await this.embedIndexes.forShare(note);
        if (!index?.links.size || !current()) return [];
        const api = this.createSyncApi();
        const revision = engine.fileRevision(path);
        if (revision === null) return [];
        const unchanged = () => current() && engine.fileRevision(path) === revision &&
          this.embedIndexes.get(note) === index;
        const data = await this.app.vault.read(note);
        const links = await verifiedLinks(index, data);
        if (!links.size || !unchanged()) return [];
        const text = data.replace(/\r\n/g, '\n');
        const verifyText = async () => unchanged() && matchesSavedText(this.app, note, text);
        const candidates = await embeddedCompanions(this.app.metadataCache, note, engine, async (id) => {
          if (!unchanged()) throw new Error('The shared note changed');
          return (await api.people(id)).people;
        }, (source, embed) => unchanged() && links.has(embed.link) &&
          matchesNoteText(this.app, engine, note, source.nodeId, text), verifyText);
        return candidates.filter((item) => {
          const pin = pins.get(item.path);
          return pin?.nodeId !== item.nodeId || pin.current?.();
        });
      },
      grant: async (leadRootId, items) => {
        await this.requireMenuActions(target.rootId, generation).shareCompanions(leadRootId, items);
      },
    };
  }

  async changePersonRole(
    rootId: string,
    userId: string,
    role: ShareRole,
    generation: number,
  ): Promise<void> {
    if (!this.rootContextCurrent(rootId, generation)) return;
    await this.createSyncApi().setRole(rootId, userId, role);
    this.uiState.peopleChanged(rootId, generation);
  }

  async removePerson(rootId: string, userId: string, generation: number): Promise<void> {
    if (!this.rootContextCurrent(rootId, generation)) return;
    await this.createSyncApi().removePerson(rootId, userId);
    this.uiState.peopleChanged(rootId, generation);
  }

  private createMenuHost(): AkashicMenuHost {
    return {
      generation: () => this.syncGeneration,
      canMakeAkashic: (path, kind) => this.canMakeAkashic(path, kind),
      localItemFor: (path) => this.localMenuContext(path),
      rootForPath: (path) => this.rootMenuContext(path),
      nodeIdForPath: (path) => this.syncEngine?.nodeIdForPath(path) ?? Promise.resolve(null),
      resolvedMode: (rootId, folderNodeId, generation) =>
        this.resolvedDownloadMode(rootId, folderNodeId, generation),
      makeAkashic: (path, kind, generation) => this.makeAkashicFromMenu(path, kind, generation),
      applyModeChange: (rootId, folderNodeId, mode, generation) =>
        this.applyMenuMode(rootId, folderNodeId, mode, generation),
      stopSyncing: (rootId, generation) => this.stopSyncingFromMenu(rootId, generation),
      makeLocal: (rootId, rel, generation) => this.makeLocalFromMenu(rootId, rel, generation),
      includeLocal: (rootId, rel, generation) => this.includeLocalFromMenu(rootId, rel, generation),
      shareNodeId: (file, target) => {
        const primary = this.syncEngine && pinShareTarget(this.syncEngine, target);
        return primary && this.app.vault.getAbstractFileByPath(primary.path) === file ? primary.nodeId : null;
      },
      share: (target, generation) => this.openShareTarget(target, generation),
      history: (rootId, nodeId, mode, generation) =>
        this.openHistoryModal(rootId, nodeId, mode, generation),
      showTransfers: () => { void this.activateView(); },
    };
  }

  private canMakeAkashic(path: string, kind: RootKind): boolean {
    const classification = classify(path, kind, this.app.vault.configDir);
    if (classification === 'excluded' || classification === 'not-synced') return false;
    return !this.uiState.roots.some((root) => root.kind === 'folder' && pathInside(path, root.path));
  }

  private rootMenuContext(path: string): MenuRootContext | null {
    const generation = this.syncGeneration;
    const engine = this.syncEngineGeneration === generation ? this.syncEngine : null;
    const rootId = engine?.rootForPath(path)?.rootId ?? null;
    const record = rootId === null ? null : engine?.rootRecord(rootId) ?? null;
    if (record === null || rootId === null) return null;
    const rootTop = nameKey(path) === nameKey(record.path);
    const rel = rootTop ? '' : record.path === '' ? path : path.slice(record.path.length + 1);
    return {
      rootId,
      rootPath: record.path,
      path,
      rel,
      role: record.role,
      generation,
      ...(record.mount === undefined ? {} : { mounted: true }),
    };
  }

  private localMenuContext(path: string): ReturnType<AkashicMenuHost['localItemFor']> {
    const generation = this.syncGeneration;
    const engine = this.syncEngineGeneration === generation ? this.syncEngine : null;
    const local = engine?.localItemForPath(path) ?? null;
    const record = local === null ? null : engine?.rootRecord(local.rootId) ?? null;
    if (local === null || record === null) return null;
    return { ...local, role: record.role, generation };
  }

  private async resolvedDownloadMode(
    rootId: string,
    folderNodeId: string,
    generation: number,
  ): Promise<'available-offline' | 'notes-downloaded'> {
    const engine = this.requireMenuEngine(rootId, generation);
    if (folderNodeId !== '') {
      const resolved = await engine.runtime(rootId)?.downloadModeTarget()?.effectiveDownloadMode(folderNodeId) ?? null;
      if (!this.rootContextCurrent(rootId, generation)) throw new Error('Akashic account changed');
      if (resolved !== null) return resolved;
    }
    const mode = await this.syncRegistry.downloadMode(rootId, '');
    if (!this.rootContextCurrent(rootId, generation)) throw new Error('Akashic account changed');
    return mode ?? (Platform.isMobile ? 'notes-downloaded' : 'available-offline');
  }

  private async makeAkashicFromMenu(
    path: string,
    kind: RootKind,
    generation: number,
  ): Promise<{ rootId: string; generation: number } | null> {
    const actions = this.currentRootActions();
    if (
      actions === null || generation !== this.syncGeneration
      || this.rootMenuContext(path) !== null || !this.canMakeAkashic(path, kind)
    ) return null;
    const record = await actions.makeAkashic(path, kind);
    if (record === null || generation !== this.syncGeneration || actions !== this.currentRootActions()) return null;
    this.notifySyncUi();
    return { rootId: record.rootId, generation };
  }

  private async applyMenuMode(
    rootId: string,
    folderNodeId: string,
    mode: 'available-offline' | 'notes-downloaded',
    generation: number,
  ): Promise<void> {
    const engine = this.requireMenuEngine(rootId, generation);
    await engine.applyModeChange(rootId, folderNodeId, mode);
  }

  private async stopSyncingFromMenu(rootId: string, generation: number): Promise<void> {
    const actions = this.requireMenuActions(rootId, generation);
    await actions.stopSyncing(rootId);
  }

  private async makeLocalFromMenu(rootId: string, rel: string, generation: number): Promise<void> {
    const actions = this.requireMenuActions(rootId, generation);
    await actions.makeLocal(rootId, rel);
  }

  private async includeLocalFromMenu(rootId: string, rel: string, generation: number): Promise<void> {
    try {
      const actions = this.requireMenuActions(rootId, generation);
      await actions.includeLocalItem(rootId, rel);
      if (actions === this.currentRootActions() && this.rootContextCurrent(rootId, generation)) {
        this.notifySyncUi();
      }
    } catch {
      if (!this.disposed && this.rootContextCurrent(rootId, generation)) {
        const name = rel.split('/').at(-1) ?? rel;
        new Notice(`Could not make ‘${name}’ Akashic. Try again.`);
      }
    }
  }

  private requireMenuEngine(rootId: string, generation: number): SyncEngine {
    const engine = this.syncEngine;
    if (
      engine === null || this.syncEngineGeneration !== generation
      || !this.rootContextCurrent(rootId, generation)
    ) throw new Error('Akashic account changed');
    return engine;
  }

  private requireMenuActions(rootId: string, generation: number): RootActions {
    const actions = this.currentRootActions();
    if (actions === null || !this.rootContextCurrent(rootId, generation)) {
      throw new Error('Akashic account changed');
    }
    return actions;
  }

  private rootContextCurrent(rootId: string, generation: number): boolean {
    const engine = this.syncEngine;
    return !this.disposed && generation === this.syncGeneration
      && this.syncEngineGeneration === generation
      && engine !== null && engine.rootRecord(rootId) !== null
      && this.sessions.getState().kind === 'signed_in';
  }

  private async createExplorerItem(
    parentPath: string,
    kind: 'note' | 'folder',
    generation: number,
  ): Promise<void> {
    const context = generation === this.syncGeneration ? this.rootMenuContext(parentPath) : null;
    if (context === null || context.role === 'viewer') return;
    const base = kind === 'note' ? 'Untitled' : 'New folder';
    const extension = kind === 'note' ? '.md' : '';
    let suffix = 1;
    let path = joinPath(parentPath, `${base}${extension}`);
    while (this.app.vault.getAbstractFileByPath(path) !== null) {
      suffix++;
      path = joinPath(parentPath, `${base} ${suffix}${extension}`);
    }
    try {
      if (kind === 'folder') await this.app.vault.createFolder(path);
      else {
        this.vaultAdapter.changed(path);
        const file = await this.app.vault.create(path, '');
        if (generation === this.syncGeneration) await this.app.workspace.getLeaf(false).openFile(file);
      }
    } catch {
      if (!this.disposed && generation === this.syncGeneration) new Notice(`Could not create the ${kind}.`);
    }
  }

  private openExplorerMenu(path: string, generation: number, event: MouseEvent): void {
    if (generation !== this.syncGeneration || this.rootMenuContext(path) === null) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file === null) return;
    const menu = new Menu();
    this.app.workspace.trigger('file-menu', menu, file, 'file-explorer');
    menu.showAtMouseEvent(event);
  }

  openSettings(): void {
    const app = this.app as App & {
      setting: { open(): void; openTabById(id: string): void };
    };
    app.setting.open();
    app.setting.openTabById(this.manifest.id);
  }

  activeFilePath(): string | null {
    return this.app.workspace.getActiveFile()?.path ?? null;
  }

  pauseTransfers(): void {
    this.syncEngine?.pauseTransfers();
  }

  resumeTransfers(): void {
    this.syncEngine?.resumeTransfers();
  }

  async listRoots(): Promise<RootInfo[]> {
    this.requireSignedIn();
    return this.createSyncApi().listRoots();
  }

  async addRoots(rootIds: readonly string[]): Promise<unknown> {
    this.requireSignedIn();
    const actions = this.currentRootActions();
    if (actions === null) throw new Error('Sync is not ready');
    return actions.addRoots(rootIds);
  }

  setAutoAdd(enabled: boolean): Promise<void> {
    this.requireSignedIn();
    return this.syncRegistry.setAutoAdd(enabled);
  }

  autoAdd(): Promise<boolean> {
    this.requireSignedIn();
    return this.syncRegistry.autoAdd();
  }

  async listDeletedRoots(): Promise<RootInfo[]> {
    this.requireSignedIn();
    return this.createSyncApi().listRootTrash();
  }

  async restoreDeletedRoot(rootId: string): Promise<void> {
    this.requireSignedIn();
    const generation = this.syncGeneration;
    const actions = this.currentRootActions();
    if (actions === null) throw new Error('Sync is not ready');
    if (this.restoredRootsAwaitingAdd.get(rootId) !== generation) {
      await this.createSyncApi().restoreRoot(rootId);
      if (generation !== this.syncGeneration || actions !== this.rootActions) {
        throw new Error('Akashic account changed during restore');
      }
      this.restoredRootsAwaitingAdd.set(rootId, generation);
    }
    await actions.addRoots([rootId]);
    if (generation !== this.syncGeneration || actions !== this.rootActions) {
      throw new Error('Akashic account changed during restore');
    }
    this.restoredRootsAwaitingAdd.delete(rootId);
    this.notifySyncUi();
  }

  getInvitations(): readonly Invitation[] {
    return this.invitationPoller?.getInvitations() ?? [];
  }

  subscribeInvitations(listener: () => void): () => void {
    return this.invitationPoller?.subscribe(listener) ?? (() => undefined);
  }

  /** Creates `Shared with me` for waiting invitations; an existing folder (or file) is left alone. */
  private async ensureSharedFolder(): Promise<void> {
    if (this.disposed || this.app.vault.getAbstractFileByPath('Shared with me') !== null) return;
    await this.app.vault.createFolder('Shared with me').catch(() => undefined);
  }

  async checkInvitations(afterAnswer = false): Promise<void> {
    if (this.disposed || this.sessions.getState().kind !== 'signed_in') return;
    await this.invitationPoller?.checkNow(afterAnswer);
  }

  /** A sidebar tab can stay mounted while hidden. Only visible surfaces need the faster timer. */
  watchInvitations(element: HTMLElement, checkOnReveal = false): () => void {
    const update = (visible: boolean): void => {
      if (visible) {
        if (checkOnReveal && !this.visibleInvitationViews.has(element)) {
          void this.checkInvitations().catch(() => undefined);
        }
        this.visibleInvitationViews.add(element);
      } else this.visibleInvitationViews.delete(element);
      this.updateInvitationCadence();
    };
    const Observer = element.ownerDocument?.defaultView?.IntersectionObserver;
    let watching = true;
    const observer = Observer === undefined ? null : new Observer((entries) => {
      if (!watching || this.disposed) return;
      for (const entry of entries) update(entry.isIntersecting);
    });
    update(true);
    observer?.observe(element);
    return () => {
      watching = false;
      observer?.disconnect();
      update(false);
    };
  }

  private updateInvitationCadence(): void {
    this.invitationPoller?.setVisible(
      this.visibleInvitationViews.size > 0 && this.app.workspace.containerEl.doc.visibilityState === 'visible',
    );
  }

  async acceptInvitation(id: string): Promise<VaultInfo> {
    this.requireSignedIn();
    const actions = this.currentRootActions();
    if (actions === null) throw new Error('Sync is not ready');
    const root = await actions.acceptInvitation(id);
    return { id: root.rootId, name: root.name, role: root.role, ownerName: root.ownerName };
  }

  async declineInvitation(id: string): Promise<void> {
    this.requireSignedIn();
    await this.createSyncApi().declineInvitation(id);
  }

  async leaveSharedVault(): Promise<void> {
    const binding = this.syncBinding;
    const engine = this.syncEngine;
    const monitor = engine?.accessMonitor;
    if (
      this.disposed || binding === null || !isSharedBinding(binding)
      || engine === null || monitor === null || monitor === undefined
    ) return;
    const confirmed = await confirmAction(
      this.app,
      `Leave ${binding.vaultName}? Synced files on this device will be moved to Obsidian's trash.`,
    );
    if (!confirmed || this.disposed || this.syncBinding !== binding || this.syncEngine !== engine) return;
    try {
      await this.createSyncApi().leave(binding.vaultId);
    } catch {
      if (!this.disposed) new Notice(`Could not leave ${binding.vaultName}. Try again.`);
      return;
    }
    this.closeSyncModals();
    try {
      await monitor.check('left');
      await engine.accessSettled;
    } catch {
      if (!this.disposed) {
        new Notice(
          `You left ${binding.vaultName}, but cleanup on this device did not finish. Restart Obsidian to try again.`,
        );
      }
    }
  }

  get vaultName(): string {
    return this.app.vault.getName();
  }

  getSyncSectionState(): SyncSectionState {
    if (this.sessions.getState().kind !== 'signed_in') return { kind: 'signed-out' };
    const binding = this.syncBinding;
    if (binding === null) {
      return this.pendingSyncBinding === null
        ? { kind: 'unbound' }
        : { kind: 'pending', binding: this.pendingSyncBinding };
    }
    return {
      kind: 'bound',
      binding,
      status: this.syncEngine?.getStatus() ?? emptySyncStatus(),
    };
  }

  subscribeSyncUi(listener: () => void): () => void {
    this.syncUiListeners.add(listener);
    return () => this.syncUiListeners.delete(listener);
  }

  async getNotSyncedFiles(): Promise<NotSyncedFile[]> {
    const records = await (await this.openSyncStore()).unsyncable();
    const files = new Map<string, NotSyncedFile>();
    for (const record of records) {
      if (record.reason === 'unsupported-file') continue;
      files.set(record.path, { path: record.path, reason: reasonLabel(record.reason) });
    }
    for (const file of this.bindingNotSynced) files.set(file.path, file);
    const adapter = this.vaultAdapter;
    for (const entry of await adapter.list()) {
      if (classify(entry.path, entry.kind, adapter.configDir) === 'not-synced' && !files.has(entry.path)) {
        files.set(entry.path, { path: entry.path, reason: reasonLabel('invalid_name') });
      }
    }
    return [...files.values()].sort((left, right) => left.path.localeCompare(right.path));
  }

  async downloadFile(nodeId: string): Promise<void> {
    await this.syncEngine?.downloadFile(nodeId);
  }

  private async downloadPreviewFile(nodeId: string): Promise<'downloaded' | 'offline' | 'failed'> {
    const engine = this.syncEngine;
    if (engine === null) return 'failed';
    try {
      await engine.downloadFile(nodeId);
      return this.syncEngine === engine ? 'downloaded' : 'failed';
    } catch (error: unknown) {
      return error instanceof SyncApiError && (error.kind === 'network' || error.kind === 'unavailable')
        ? 'offline'
        : 'failed';
    }
  }

  private async downloadPath(path: string): Promise<void> {
    const engine = this.syncEngine;
    if (engine === null) return;
    const nodeId = this.syncNoteIdsByPath.get(path) ?? await engine.nodeIdForPath(path);
    if (nodeId === null || this.syncEngine !== engine) return;
    await this.downloadPreviewFile(nodeId);
  }

  private routePlaceholderOpen(file: TFile): void {
    const engine = this.syncEngine;
    if (engine === null) return;
    const leaf = this.app.workspace.getMostRecentLeaf();
    if (leaf == null || !this.leafStillShows(leaf, file)) return;
    const previous = this.placeholderOpenViews.get(leaf);
    if (previous !== undefined && previous.file !== file) this.clearPlaceholderOpenView(leaf);
    if (!engine.isPlaceholder(file.path)) return;
    this.pendingPlaceholderOpens.delete(leaf);
    void this.openPlaceholderInLeaf(engine, file, leaf, false).catch(() => undefined);
  }

  private async openPlaceholderInLeaf(
    engine: SyncEngine,
    file: TFile,
    leaf: WorkspaceLeaf,
    reopenIfAlreadyDownloaded: boolean,
  ): Promise<void> {
    if (this.syncEngine !== engine || !this.leafStillShows(leaf, file)) return;
    this.pendingPlaceholderOpens.delete(leaf);
    if (engine.isPlaceholder(file.path)) {
      this.renderPlaceholderOpenCard(file, leaf, 'downloading', () => {
        void this.openPlaceholderInLeaf(engine, file, leaf, true).catch(() => undefined);
      });
    }
    const openedCard = this.placeholderOpenViews.get(leaf);
    const result = await engine.openPlaceholder(file.path);
    if (this.syncEngine !== engine || !this.leafStillShows(leaf, file)) return;
    // Automatic completion can reload and clear this card while pinning/opening
    // is still awaiting FileManager's serial queue.
    if (openedCard !== undefined && this.placeholderOpenViews.get(leaf) !== openedCard) return;
    if (result === 'downloaded') {
      this.pendingPlaceholderOpens.delete(leaf);
      await this.reloadPlaceholderViewer(engine, leaf, file);
      return;
    }
    if (result === null) {
      this.pendingPlaceholderOpens.delete(leaf);
      if (reopenIfAlreadyDownloaded && !engine.isPlaceholder(file.path)) {
        await this.reloadPlaceholderViewer(engine, leaf, file);
      }
      return;
    }
    const retry = () => {
      void this.openPlaceholderInLeaf(engine, file, leaf, true).catch(() => undefined);
    };
    this.renderPlaceholderOpenCard(file, leaf, result, retry);
    if (result === 'offline') this.pendingPlaceholderOpens.set(leaf, { engine, file });
    else this.pendingPlaceholderOpens.delete(leaf);
  }

  private renderPlaceholderOpenCard(
    file: TFile,
    leaf: WorkspaceLeaf,
    state: PreviewCardInput['state'],
    retry: () => void,
  ): void {
    const view = leaf.view as (typeof leaf.view & { contentEl?: HTMLElement }) | undefined;
    const container = view?.contentEl;
    if (container === undefined || typeof container.replaceChildren !== 'function') return;
    const match = this.notDownloadedIndex.atPath(file.path);
    const effectiveState = match?.state === 'incoming' ? 'incoming' : state;
    let owned = this.placeholderOpenViews.get(leaf);
    if (owned?.file !== file) {
      this.clearPlaceholderOpenView(leaf);
      owned = {
        file,
        nodeId: match?.nodeId ?? null,
        sha256: match?.sha256 ?? null,
        state: effectiveState,
        retry,
        card: new PlaceholderOpenView(container),
      };
      this.placeholderOpenViews.set(leaf, owned);
    }
    owned.nodeId = match?.nodeId ?? null;
    owned.sha256 = match?.sha256 ?? null;
    owned.state = effectiveState;
    owned.retry = retry;
    const nodeId = owned.nodeId;
    const sha256 = owned.sha256;
    const name = match?.name ?? file.name;
    const dot = name.lastIndexOf('.');
    owned.card.render({
      name,
      size: match?.size ?? file.stat.size,
      extension: match?.extension ?? (dot < 0 ? '' : name.slice(dot + 1)),
      thumbnail: null,
      state: effectiveState,
      ...(effectiveState === 'incoming' ? {
        incoming: match?.incoming ?? { deviceName: null, percent: 0, waiting: false },
      } : {}),
      ...(match?.progress === undefined ? {} : { progress: match.progress }),
      onDownload: retry,
    }, nodeId === null || sha256 === null ? undefined : {
      nodeId,
      sha256,
      load: () => this.thumbnailFor(nodeId, sha256),
    });
  }

  private refreshPlaceholderOpenViews(): void {
    for (const [leaf, owned] of [...this.placeholderOpenViews]) {
      if (!this.leafStillShows(leaf, owned.file)) {
        this.clearPlaceholderOpenView(leaf);
        continue;
      }
      if (owned.reloading) continue;
      const match = this.notDownloadedIndex.atPath(owned.file.path);
      if (owned.state === 'incoming' && match?.state !== 'incoming') {
        if (match === null) {
          // Tree state can lose `incoming` one refresh before FileManager exposes
          // either the committed placeholder or the completed removal.
          if (this.syncEngine?.isPlaceholder(owned.file.path) === true) continue;
          if (owned.nodeId !== null && this.syncEngine?.isDownloaded(owned.file.path, owned.nodeId)) {
            owned.state = 'downloading';
            void this.reloadPlaceholderViewer(this.syncEngine, leaf, owned.file).catch(() => undefined);
            continue;
          }
          this.clearPlaceholderOpenView(leaf);
          continue;
        }
        owned.state = match.state;
        const engine = this.syncEngine;
        if (engine !== null) {
          void this.openPlaceholderInLeaf(engine, owned.file, leaf, true).catch(() => undefined);
        }
        continue;
      }
      this.renderPlaceholderOpenCard(owned.file, leaf, owned.state, owned.retry);
    }
  }

  private leafStillShows(leaf: WorkspaceLeaf, file: TFile): boolean {
    const view = leaf.view as (typeof leaf.view & { file?: TFile | null }) | undefined;
    const leafFile = view?.file;
    return leafFile === file;
  }

  private async reloadPlaceholderViewer(engine: SyncEngine, leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    const view = leaf.view as FileView;
    if (this.syncEngine !== engine || !this.leafStillShows(leaf, file)) return;
    const owned = this.placeholderOpenViews.get(leaf);
    if (owned?.reloading) return;
    if (owned) owned.reloading = true;
    // openFile/loadFile skips the same TFile. The public onLoadFile hook is also
    // the native PDF view's modify handler; it reloads without navigating.
    this.placeholderOpenViews.get(leaf)?.card.showNative();
    try { await view.onLoadFile(file); }
    finally { if (owned) owned.reloading = false; }
    if (this.syncEngine === engine && leaf.view === view && this.leafStillShows(leaf, file)) {
      this.clearPlaceholderOpenView(leaf);
    }
  }

  private clearPlaceholderOpenView(leaf: WorkspaceLeaf): void {
    this.placeholderOpenViews.get(leaf)?.card.dispose();
    this.placeholderOpenViews.delete(leaf);
    this.pendingPlaceholderOpens.delete(leaf);
  }

  private async resumeSync(): Promise<void> {
    this.linkedFiles?.reconnect();
    void this.checkInvitations().catch(() => undefined);
    const engine = this.syncEngine;
    if (engine === null) return;
    await engine.onResume().catch(() => undefined);
    await this.accountSync?.catchUp().catch(() => undefined);
    if (this.syncEngine !== engine) return;
    const pending = [...this.pendingPlaceholderOpens.entries()];
    for (const [leaf, open] of pending) {
      if (open.engine !== engine || !this.leafStillShows(leaf, open.file)) {
        this.pendingPlaceholderOpens.delete(leaf);
        continue;
      }
      this.pendingPlaceholderOpens.delete(leaf);
      await this.openPlaceholderInLeaf(engine, open.file, leaf, true).catch(() => undefined);
    }
  }

  private thumbnailFor(
    nodeId: string,
    sha256: string,
  ): Promise<{ url: string; revoke(): void } | null> {
    return this.syncEngine?.thumbnailFor(nodeId, sha256) ?? Promise.resolve(null);
  }

  async downloadAllFiles(): Promise<void> {
    await this.syncEngine?.downloadAllFiles();
  }

  async previewBinding(target: BindTarget): Promise<BindingPreview> {
    const session = this.requireSignedIn();
    const adapter = this.vaultAdapter;
    const sharedVaultId = target.kind === 'existing' && target.vault.role !== 'owner' ? target.vault.id : null;
    const resume = sharedVaultId === null ? null : await this.sharedSetupResume(sharedVaultId, session.user.id);
    const roleChanged = resume !== null && target.kind === 'existing' && resume.pending.role !== target.vault.role;
    const resumable = resume === null ? null : resumableEntry(resume.placed, () => resume.pending);
    const adopted = sharedVaultId === null || resumable !== null ? null : await this.proveRescueFolderAdoption(adapter);
    const [local, server, sharedVaultBlockers] = await Promise.all([
      inventoryLocalNotes(adapter),
      target.kind === 'existing'
        ? this.createSyncApi().getTree(target.vault.id)
        : Promise.resolve({ seq: 0, nodes: [] }),
      sharedVaultId === null ? Promise.resolve([] as string[])
        : resumable === null ? obsidianVaultBlockers(adapter, adopted?.path ?? null) : resumableVaultBlockers(adapter, resumable),
    ]);
    // A resumed setup's own entries are server entries already placed, never local content.
    const comparable = resumable !== null ? local.filter((entry) => !resumable(entry.path, entry.kind ?? 'file'))
      : adopted === null ? local : local.filter((entry) => !withinExactFolder(entry.path, adopted.path));
    return {
      target,
      plan: planBinding(comparable, server, adapter.configDir),
      localNotePaths: comparable.flatMap((entry) => entry.sha256 === undefined ? [] : [entry.path]),
      ...(sharedVaultId === null ? {} : { sharedVaultEmpty: sharedVaultBlockers.length === 0, sharedVaultBlockers }),
      ...(roleChanged ? { sharedRefusal: SHARED_SETUP_ROLE_CHANGED } : {}),
    };
  }

  /**
   * The same validated shared setup, interrupted after its durable journal placed server
   * entries on disk. Its pending binding was written only after the empty-vault check passed.
   */
  private async sharedSetupResume(vaultId: string, userId: string): Promise<SharedSetupResume | null> {
    const store = await this.openSyncStore();
    const [persisted, pending] = await Promise.all([
      store.getBinding(),
      store.getPendingBinding(),
    ]);
    if (
      persisted !== null || pending === null || !isSharedBinding(pending) || pending.vaultId !== vaultId
      || pending.userId !== userId
      || serviceUrlIdentity(pending.serviceUrl) !== serviceUrlIdentity(this.settings.serviceUrl)
    ) return null;
    const placedIds = new Set((await store.bindingJournal()).flatMap((journal) =>
      journal.vaultId === vaultId && (journal.action === 'server' || journal.action === 'folder')
        && journal.nodeId !== undefined ? [journal.nodeId] : []));
    const placed = (await store.nodes()).filter((node) => placedIds.has(node.id)).map((node) => node.path);
    return { pending, placed };
  }

  async startBinding(
    preview: BindingPreview,
    saveBackup: boolean,
    onProgress: (progress: BindingProgress) => void,
  ): Promise<BindingStartResult> {
    if (this.bindingInFlight) throw new Error('Sync binding is already in progress');
    const session = this.requireSignedIn();
    const engine = this.syncEngine;
    if (engine === null || this.syncBinding !== null) throw new Error('Sync is not ready to bind');
    this.bindingInFlight = true;
    let stopSharedVaultMonitor = (): void => undefined;
    let sharedPendingPersisted = false;
    try {
      const store = await this.openSyncStore();
      const adapter = this.vaultAdapter;
      const sharedVault = preview.target.kind === 'existing' && preview.target.vault.role !== 'owner'
        ? preview.target.vault
        : null;
      let sharedVaultChanged = false;
      // Resuming the same setup admits only what its journal placed and its local-only rescue
      // roots, read from the live binding the engine's gate maintains. Nothing else imports.
      const resume = sharedVault === null ? null : await this.sharedSetupResume(sharedVault.id, session.user.id);
      // Ruling R28: a resume binds under the role its interrupted attempt started with. A changed
      // role would publish (or wrongly rescue) edits made under the old one, so the setup is
      // refused and kept: cancelling setup is how to discard it.
      if (resume !== null && resume.pending.role !== sharedVault?.role) throw new Error(SHARED_SETUP_ROLE_CHANGED);
      let liveBinding: Binding | null = null;
      const resumable = resume === null ? null : resumableEntry(resume.placed, () => liveBinding ?? resume.pending);
      const adopted = sharedVault === null || resumable !== null ? null : await this.proveRescueFolderAdoption(adapter);
      const requireEmptySharedVault = async (): Promise<void> => {
        let empty: boolean;
        if (resumable !== null) {
          empty = await isResumableSharedVault(adapter, resumable);
        } else {
          const currentAdoption = await this.proveRescueFolderAdoption(adapter);
          const adoptionStillProven = sameRescueFolderRecord(currentAdoption, adopted);
          const blockers = await obsidianVaultBlockers(adapter, adoptionStillProven ? adopted?.path ?? null : null);
          empty = adoptionStillProven && blockers.length === 0;
        }
        if (!empty || sharedVaultChanged) throw new Error(SHARED_VAULT_EMPTY_REFUSAL);
      };
      if (sharedVault !== null) {
        stopSharedVaultMonitor = adapter.onChange((change) => {
          if (
            (change.type === 'create' || change.type === 'rename')
            && !isObsidianConfigEntry(adapter.configDir, change.path, change.kind)
            && !isObsidianTrash(change.path)
            && (adopted === null || !withinExactFolder(change.path, adopted.path))
            && resumable?.(change.path, change.kind) !== true
          ) sharedVaultChanged = true;
        });
        await requireEmptySharedVault();
      }
      const persisted = await store.getBinding();
      if (
        persisted !== null
        && (persisted.userId !== session.user.id ||
          serviceUrlIdentity(persisted.serviceUrl) !== serviceUrlIdentity(this.settings.serviceUrl))
      ) {
        await store.clear();
      }
      const serviceUrl = this.settings.serviceUrl;
      const pending = await store.getPendingBinding();
      const requestedVault = preview.target.kind === 'existing'
        ? { id: preview.target.vault.id as string | null, name: preview.target.vault.name }
        : { id: null, name: preview.target.name };
      if (pending !== null && (
        pending.userId !== session.user.id ||
        serviceUrlIdentity(pending.serviceUrl) !== serviceUrlIdentity(serviceUrl) ||
        (requestedVault.id !== null && pending.vaultId !== requestedVault.id) ||
        (requestedVault.id === null && pending.vaultName !== requestedVault.name)
      )) {
        throw new Error(`Finish or cancel the pending binding to ${pending.vaultName} before choosing another vault`);
      }
      const binding: Binding = pending === null
        ? {
            serviceUrl,
            vaultId: requestedVault.id ?? newId(),
            vaultName: requestedVault.name,
            userId: session.user.id,
            boundAt: Date.now(),
            ...(sharedVault === null ? {} : { role: sharedVault.role, ownerName: sharedVault.ownerName }),
          }
        : sharedVault === null
          ? pending
          : { ...pending, role: sharedVault.role, ownerName: sharedVault.ownerName };
      if (sharedVault !== null && binding.rescueFolder === undefined) {
        // Durable from the first attempt, so a resumed setup recognizes its own rescue folder.
        const root = await adapter.listPath('');
        // A rescue folder this plugin made for an earlier share is adopted: it stays local-only.
        binding.rescueFolder = adopted?.path ?? chooseRescueFolder([...root.files, ...root.folders]);
        if (adopted !== null) binding.rescueFolderNonce = adopted.nonce;
      }
      if (pending === null || binding !== pending) {
        await store.setPendingBinding(binding);
        // A refused resume keeps its progress: cancelling setup is how to discard it.
        sharedPendingPersisted = sharedVault !== null && resume === null;
      }
      liveBinding = binding;
      this.pendingSyncBinding = binding;
      this.restartInvitationPolling();
      this.notifySyncUi();
      if (saveBackup && sharedVault === null) await backupNotes(adapter, preview.localNotePaths);
      if (preview.target.kind === 'new') {
        await this.createSyncApi().createVault(binding.vaultId, binding.vaultName);
      }
      const result = await engine.bind(
        binding,
        preview.plan,
        onProgress,
        sharedVault === null ? undefined : async () => {
          await requireEmptySharedVault();
          stopSharedVaultMonitor();
          stopSharedVaultMonitor = () => undefined;
        },
        // Apply has written the share's own entries by now: re-prove only the adoption, never emptiness.
        adopted === null ? undefined : async () => {
          if (!sameRescueFolderRecord(await this.proveRescueFolderAdoption(adapter), adopted)) {
            throw new Error(SHARED_VAULT_EMPTY_REFUSAL);
          }
        },
      );
      if (!result.committed) throw new Error('Sync binding was interrupted');
      await store.setPendingBinding(null);
      this.pendingSyncBinding = null;
      const currentSession = this.sessions.getState();
      if (
        this.disposed || engine !== this.syncEngine || currentSession.kind !== 'signed_in'
        || currentSession.user.id !== session.user.id
        || currentSession.deviceSessionId !== session.deviceSessionId
      ) return { connected: result.connected };
      this.syncBinding = binding;
      this.bindingNotSynced = preview.plan.notSynced
        .filter((entry) => entry.reason !== 'unsupported-file')
        .map((entry) => ({
          path: entry.path,
          reason: reasonLabel(entry.reason ?? 'invalid_name'),
        }));
      await this.refreshSyncNoteCache(engine).catch(() => undefined);
      this.restartInvitationPolling();
      this.notifySyncUi();
      return { connected: result.connected };
    } catch (error) {
      if (
        sharedPendingPersisted && error instanceof Error
        && error.message === SHARED_VAULT_EMPTY_REFUSAL
      ) {
        await (await this.openSyncStore()).setPendingBinding(null);
        this.pendingSyncBinding = null;
        this.restartInvitationPolling();
        this.notifySyncUi();
      }
      throw error;
    } finally {
      stopSharedVaultMonitor();
      this.bindingInFlight = false;
    }
  }

  async turnOffSync(): Promise<void> {
    const binding = this.syncBinding;
    if (binding === null) return;
    const confirmed = await confirmAction(
      this.app,
      isSharedBinding(binding)
        ? `Stop syncing ‘${binding.vaultName}’ on this device? Its files will be removed from this vault.`
        : 'Sync stops on this device. Your files stay here and on the server.',
    );
    if (!confirmed || this.disposed || this.syncBinding !== binding) return;
    this.closeSyncModals();
    if (this.syncEngine !== null) await this.syncEngine.stopRoot(binding.vaultId, 'stop');
    else if (isSharedBinding(binding)) {
      // Use the same journal and placement protections without starting a feed,
      // opening editors or requiring a connection. Retirement still cancels it.
      const legacyStoreName = `akashic-records-sync:${this.installId}`;
      const engine = new SyncEngine({
        api: this.createSyncApi(), registry: this.syncRegistry, adapter: this.vaultAdapter, legacyStoreName,
        openStore: (name) => name === legacyStoreName ? this.openSyncStore() : openLocalStore(name, indexedDB),
        onStoreReleased: (name) => this.releaseSyncStore(name), deleteStore: deleteLocalStore,
        serviceUrl: binding.serviceUrl, userId: binding.userId, deviceName: '', deviceSessionId: '',
        createThumbnailRenderer: () => createBrowserThumbnailRenderer(this.app),
      });
      this.syncEngine = engine;
      try { await engine.stopLegacyShare(binding); }
      finally {
        if (this.syncEngine === engine) this.syncEngine = null;
        await engine.stop();
      }
    } else {
      const store = await this.openSyncStore();
      const check = () => {
        if (this.disposed || this.syncBinding !== binding) throw new Error('Sync binding changed during turn-off');
      };
      await resolvePlaceholdersBeforeUnbind(store, this.vaultAdapter, check);
      check();
      await store.clear();
    }
    if (this.disposed || this.syncBinding !== binding) return;
    this.filesSummaryNoticeShown = false;
    this.syncCacheGeneration++;
    this.syncBinding = null;
    this.bindingNotSynced = [];
    this.syncNoteIdsByPath.clear();
    this.syncFilePaths.clear();
    this.restartInvitationPolling();
    this.notifySyncUi();
  }

  pendingSetup(): { name: string } | null {
    return this.pendingSyncBinding === null ? null : { name: this.pendingSyncBinding.vaultName };
  }

  async resumeSyncSetup(): Promise<void> {
    const pending = this.pendingSyncBinding;
    const generation = this.syncGeneration;
    if (pending === null || this.bindingInFlight) return;
    this.requireSignedIn();
    const root = (await this.createSyncApi().listRoots()).find(({ id }) => id === pending.vaultId);
    if (this.disposed || generation !== this.syncGeneration || pending !== this.pendingSyncBinding) return;
    if (root === undefined) throw new Error('Pending root is no longer available');
    const preview = await this.previewBinding({ kind: 'existing', vault: {
      id: root.id, name: root.name, role: root.role, ownerName: root.ownerName,
    } });
    if (this.disposed || generation !== this.syncGeneration || pending !== this.pendingSyncBinding) return;
    await this.startBinding(preview, false, () => undefined);
  }

  async cancelSyncSetup(): Promise<void> {
    const pending = this.pendingSyncBinding;
    if (pending === null || this.bindingInFlight) return;
    const confirmed = await confirmAction(
      this.app,
      'Setup stops on this device. Files already copied stay where they are.',
    );
    if (!confirmed || this.disposed || this.pendingSyncBinding !== pending || this.bindingInFlight) return;
    await (await this.openSyncStore()).cancelPendingBinding();
    await this.syncEngine?.rollbackRootSetup(pending.vaultId);
    this.pendingSyncBinding = null;
    this.restartInvitationPolling();
    this.notifySyncUi();
  }

  async completeSignInCode(code: string): Promise<string | null> {
    if (this.disposed) return null;
    const generation = this.signOutGeneration;
    try {
      const state = await this.signInFlow.completeFromTypedCode(code);
      if (generation !== this.signOutGeneration) return null;
      return this.finishSignIn(state);
    } catch (error) {
      return this.disposed || generation !== this.signOutGeneration ? null : signInFailureMessage(error);
    }
  }

  async testConnection(options: { notify?: boolean } = {}): Promise<ConnectionSnapshot> {
    const result = await this.connection.test();
    if (options.notify && !this.disposed) new Notice(noticeText(result));
    return result;
  }

  async activateView(): Promise<void> {
    if (this.disposed) return;
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_AKASHIC)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE_AKASHIC, active: true });
    } else if (!leaf.isDeferred) {
      // Count this explicit reveal once, even if the observer sees the same transition later.
      if (leaf.view instanceof AkashicPanel) this.visibleInvitationViews.add(leaf.view.contentEl);
      void this.checkInvitations().catch(() => undefined);
    }
    if (this.disposed) return;
    await workspace.revealLeaf(leaf);
  }

  private async completeSignInRedirect(params: { code?: string; state?: string }): Promise<void> {
    if (this.disposed) return;
    const generation = this.signOutGeneration;
    try {
      const state = await this.signInFlow.completeFromRedirect(params);
      if (generation !== this.signOutGeneration) return;
      const failure = this.finishSignIn(state);
      if (failure !== null) new Notice(failure);
    } catch (error) {
      if (this.disposed || generation !== this.signOutGeneration) return;
      if (error instanceof Error && error.message === 'Sign-in link did not match the pending request') {
        new Notice('This sign-in link is not from this device. Start signing in again.');
        return;
      }
      new Notice(signInFailureMessage(error));
    }
  }

  private finishSignIn(state: SessionState): string | null {
    if (this.disposed) return null;
    if (state.kind !== 'signed_in') return 'Sign-in could not be completed. Start signing in again.';
    this.closeBrowserContinuationModal();
    const email = state.user.email === null ? '' : ` (${state.user.email})`;
    new Notice(`Signed in as ${state.user.display_name}${email} on ${state.deviceName}.`);
    return null;
  }

  private openBrowserContinuationModal(url: string): void {
    this.closeBrowserContinuationModal();
    const modal = new BrowserContinuationModal(this.app, url, () => {
      this.accountModals.delete(modal);
      if (this.browserContinuationModal === modal) this.browserContinuationModal = null;
    });
    this.browserContinuationModal = modal;
    this.accountModals.add(modal);
    modal.open();
  }

  private closeBrowserContinuationModal(): void {
    this.browserContinuationModal?.close();
    this.browserContinuationModal = null;
  }

  private closeAccountModals(): void {
    for (const modal of [...this.accountModals]) modal.close();
    this.accountModals.clear();
    this.browserContinuationModal = null;
  }

  private setSyncState(state: SessionState): Promise<void> {
    this.syncAccountIdentity = this.syncIdentity(state);
    const generation = ++this.syncGeneration;
    this.linkedFiles?.stop();
    this.linkedFiles = null;
    this.offFeedStatus?.();
    this.offFeedStatus = null;
    const account = state.kind === 'signed_in'
      ? `${serviceUrlIdentity(this.settings.serviceUrl)}\n${state.user.id}` : null;
    if (account === null || account !== this.invitationAccount) this.invitationPoller?.reset();
    else this.invitationPoller?.stop();
    this.invitationAccount = account;
    // Invalidate actions now; an earlier network startup may still own the transition queue.
    this.rootActions?.stop();
    void this.syncEngine?.retire();
    this.updateRequiredNotices.clear();
    this.restoredRootsAwaitingAdd.clear();
    this.closeAccountModals();
    this.notifySyncUi();
    const transition = this.syncTransition.then(() => this.applySyncState(state, generation));
    this.syncTransition = transition.catch(() => undefined);
    return transition;
  }

  private stopSyncEngine(): Promise<void> {
    return this.setSyncState({ kind: 'signed_out' });
  }

  private async applySyncState(state: SessionState, generation: number): Promise<void> {
    this.closeSyncModals();
    const previous = this.syncEngine;
    this.offSyncStatus?.();
    this.offSyncStatus = null;
    this.offSyncTransfers?.();
    this.offSyncTransfers = null;
    this.offSyncNodes?.();
    this.offSyncNodes = null;
    const previousAccount = this.accountSync;
    this.accountSync = null;
    this.rootActions?.stop();
    this.rootActions = null;
    this.rootActionCoordinator?.dispose();
    this.rootActionCoordinator = null;
    this.rootActionsGeneration = -1;
    this.editorSync.setEngine(null);
    this.syncEngine = null;
    this.syncEngineGeneration = -1;
    this.pendingPlaceholderOpens.clear();
    for (const leaf of this.placeholderOpenViews.keys()) this.clearPlaceholderOpenView(leaf);
    this.explorer?.setEngine(null);
    this.noteHeader?.setEngine(null);
    this.syncCacheGeneration++;
    this.syncBinding = null;
    this.pendingSyncBinding = null;
    this.syncNoteIdsByPath.clear();
    this.syncFilePaths.clear();
    this.bindingNotSynced = [];
    this.notDownloadedIndex.update([]);
    this.notifySyncUi();
    await previousAccount?.stop();
    if (previous !== null) await previous.stop();
    if (this.disposed || generation !== this.syncGeneration || state.kind !== 'signed_in') return;

    const scopedRegistry = await openRegistry(this.installId, indexedDB, {
      serviceUrl: this.settings.serviceUrl, userId: state.user.id,
    });
    if (this.disposed || generation !== this.syncGeneration) { scopedRegistry.close(); return; }
    this.syncRegistry.close();
    this.syncRegistry = scopedRegistry;

    const api = new SyncApi(
      obsidianTransport,
      this.sessions,
      this.settings.serviceUrl,
      this.settings.timeoutSeconds * 1_000,
    );
    const engine = new SyncEngine({
      onNoteDocument: (path, id, doc) => {
        if (generation === this.syncGeneration) this.linkedFiles?.watch(path, id, doc);
      },
      onRescueFolderReady: (path, nonce) => {
        if (this.syncEngine === engine) this.recordRescueFolder(path, nonce);
      },
      onAccessLost: () => {
        if (this.syncEngine !== engine || generation !== this.syncGeneration || this.disposed) return;
        if (this.syncBinding && engine.rootRecord(this.syncBinding.vaultId)) {
          this.notifySyncUi();
          return;
        }
        this.closeSyncModals();
        this.filesSummaryNoticeShown = false;
        this.syncCacheGeneration++;
        this.syncBinding = null;
        this.bindingNotSynced = [];
        this.syncNoteIdsByPath.clear();
        this.syncFilePaths.clear();
        this.restartInvitationPolling();
        this.notifySyncUi();
      },
      api,
      registry: this.syncRegistry,
      openStore: (storeName) => storeName === `akashic-records-sync:${this.installId}`
        ? this.openSyncStore()
        : openLocalStore(storeName, indexedDB),
      deleteStore: deleteLocalStore,
      onStoreReleased: (storeName) => this.releaseSyncStore(storeName),
      legacyStoreName: `akashic-records-sync:${this.installId}`,
      adapter: this.vaultAdapter,
      serviceUrl: this.settings.serviceUrl,
      userId: state.user.id,
      deviceName: state.deviceName,
      deviceSessionId: state.deviceSessionId,
      createThumbnailRenderer: () => createBrowserThumbnailRenderer(this.app),
      openNotes: workspaceOpenFiles(this.app),
      mobileDownloadMb: () => this.settings.mobileDownloadMb,
    });
    const coordinator = new RootActionCoordinator();
    const actions = new RootActions({
      engine,
      registry: this.syncRegistry,
      api,
      prompt: createRootActionPrompt(this.app),
      coordinator,
    });
    engine.setRootActions(actions);
    this.syncEngine = engine;
    this.syncEngineGeneration = generation;
    this.rootActions = actions;
    this.rootActionCoordinator = coordinator;
    this.rootActionsGeneration = generation;
    const linkedFiles = new LinkedFiles({
      app: this.app, api, engine, actions,
      baseline: (note) => this.embedIndexes.get(note)?.links,
      current: (rootId) => this.rootContextCurrent(rootId, generation),
      prompt: (request) => new Promise((resolve) => {
        const modal = new RootActionModal(this.app, request, resolve);
        modal.modalEl.addClass('akashic-linked-files');
        this.trackSyncModal(modal);
      }),
    });
    this.linkedFiles = linkedFiles;
    this.explorer?.setEngine(engine);
    this.noteHeader?.setEngine(engine);
    this.offSyncStatus = engine.subscribe(() => {
      const status = engine.getStatus();
      this.showUpdateRequiredNotices(engine, engine.status());
      this.notDownloadedIndex.update([
        ...status.files.placeholders,
        ...status.files.incoming.map((file) => {
          const badge = engine.badgeFor(file.path);
          const progress = badge?.badge === 'arriving'
            ? badge.progress ?? 0
            : file.size <= 0 ? 0 : Math.max(0, Math.min(1, file.received / file.size));
          return {
            nodeId: file.nodeId,
            path: file.path,
            sha256: file.sha256,
            size: file.size,
            versionId: null,
            thumbnail: file.thumbnail,
            incoming: {
              deviceName: file.deviceName,
              percent: Math.round(progress * 100),
              waiting: badge?.badge === 'arriving' && badge.detail.startsWith('Waiting for '),
            },
          };
        }),
      ], status.files.transfer);
      this.refreshPlaceholderOpenViews();
      if (status.filesSummary !== null && !this.filesSummaryNoticeShown) {
        this.filesSummaryNoticeShown = true;
        new Notice(status.filesSummary);
      }
      if (this.activeShareRootId !== null && !this.canShareRoot(this.activeShareRootId)) {
        this.activeShareModal?.close();
      }
      if (this.currentInvitationBinding() !== this.invitationBinding) {
        this.restartInvitationPolling();
      }
      this.notifySyncUi();
    });
    this.offSyncTransfers = engine.subscribeTransfers(() => {
      linkedFiles.retry();
      this.notifySyncUi();
    });
    this.offSyncNodes = engine.subscribeNodes(() => {
      linkedFiles.retry();
      void this.refreshSyncNoteCache(engine);
    });
    this.editorSync.setEngine(engine);
    const store = await this.openSyncStore();
    const [binding, pendingBinding] = await Promise.all([
      store.getBinding(),
      store.getPendingBinding(),
    ]);
    if (this.disposed || generation !== this.syncGeneration) {
      this.offSyncStatus?.();
      this.offSyncStatus = null;
      this.offSyncTransfers?.();
      this.offSyncTransfers = null;
      this.offSyncNodes?.();
      this.offSyncNodes = null;
      this.editorSync.setEngine(null);
      this.syncEngine = null;
      this.syncEngineGeneration = -1;
      actions.stop();
      this.rootActions = null;
      if (this.rootActionCoordinator === coordinator) this.rootActionCoordinator = null;
      this.rootActionsGeneration = -1;
      this.explorer?.setEngine(null);
      this.noteHeader?.setEngine(null);
      await engine.stop();
      return;
    }
    // Recover cancellation interrupted between clearing the legacy journal and
    // removing its setting-up registry row. No binding means no runtime may start.
    if (binding === null && pendingBinding === null) {
      for (const record of await this.syncRegistry.roots()) {
        if (record.state === 'setting-up' && record.storeName === `akashic-records-sync:${this.installId}`) {
          await this.syncRegistry.deleteRoot(record.rootId);
        }
      }
    }
    await engine.startAll(() => {
      if (this.disposed || generation !== this.syncGeneration || this.syncEngine !== engine) return;
      actions.start();
      if (this.workspaceReady) void this.startAccountServices(generation);
    }).catch(() => undefined);
    if (this.disposed || generation !== this.syncGeneration || this.syncEngine !== engine) {
      actions.stop();
      await engine.stop();
      return;
    }

    if (
      binding !== null && engine.rootRecord(binding.vaultId) !== null
      && binding.userId === state.user.id
      && serviceUrlIdentity(binding.serviceUrl) === serviceUrlIdentity(this.settings.serviceUrl)
    ) {
      this.syncBinding = binding;
      await this.refreshSyncNoteCache(engine);
    }
    if (binding === null && pendingBinding !== null && pendingBinding.userId === state.user.id &&
      serviceUrlIdentity(pendingBinding.serviceUrl) === serviceUrlIdentity(this.settings.serviceUrl)) {
      this.pendingSyncBinding = pendingBinding;
    }
    this.notifySyncUi();
    this.restartInvitationPolling();
  }

  private createSyncApi(): SyncApi {
    return new SyncApi(
      obsidianTransport,
      this.sessions,
      this.settings.serviceUrl,
      this.settings.timeoutSeconds * 1_000,
    );
  }

  private showUpdateRequiredNotices(engine: SyncEngine, status: EngineStatus): void {
    if (
      engine !== this.syncEngine || this.disposed
      || this.syncEngineGeneration !== this.syncGeneration
    ) return;
    for (const [rootId, rootStatus] of status.roots) {
      if (rootStatus.lastError !== 'Update Akashic Records' || this.updateRequiredNotices.has(rootId)) continue;
      const root = engine.rootRecord(rootId);
      if (root === null) continue;
      this.updateRequiredNotices.add(rootId);
      new Notice(`Update Akashic Records to open ‘${root.name}’.`);
    }
  }

  private async startAccountServices(generation: number): Promise<void> {
    const engine = this.syncEngine;
    const actions = this.rootActions;
    const coordinator = this.rootActionCoordinator;
    if (
      !this.workspaceReady || this.disposed || generation !== this.syncGeneration
      || engine === null || actions === null || coordinator === null
      || this.sessions.getState().kind !== 'signed_in'
    ) return;
    let accountSync = this.accountSync;
    if (accountSync === null) {
      const api = this.createSyncApi();
      const hub = engine.accountFeedHub();
      accountSync = new AccountSync(engine, this.syncRegistry, api, hub, coordinator);
      if (
        this.disposed || generation !== this.syncGeneration
        || this.syncEngine !== engine || this.rootActions !== actions
        || this.rootActionCoordinator !== coordinator
      ) {
        await accountSync.stop();
        return;
      }
      this.accountSync = accountSync;
      engine.readAccountStorage();
      // A 4401 refresh replaces the socket through connecting, without going offline.
      let reconnect = hub.status === 'connected' || hub.status === 'offline';
      this.offFeedStatus = hub.onStatus((status) => {
        if (status === 'connected' && reconnect) {
          engine.readAccountStorage();
          this.linkedFiles?.reconnect();
          void this.checkInvitations().catch(() => undefined);
        }
        if (status === 'connected' || status === 'offline') reconnect = true;
      });
    }
    const firstRootSelection = (await this.syncRegistry.roots()).length === 0;
    if (
      this.disposed || generation !== this.syncGeneration
      || this.syncEngine !== engine || this.rootActions !== actions
      || this.accountSync !== accountSync
    ) return;
    if (!firstRootSelection) {
      void accountSync.start().catch(() => undefined);
      return;
    }
    try {
      await accountSync.prime();
    } catch {
      if (
        !this.disposed && generation === this.syncGeneration
        && this.syncEngine === engine && this.rootActions === actions
        && this.accountSync === accountSync
      ) void accountSync.start().catch(() => undefined);
      return;
    }
    if (
      this.disposed || generation !== this.syncGeneration
      || this.syncEngine !== engine || this.rootActions !== actions
      || this.accountSync !== accountSync
    ) return;
    const roots = await this.createSyncApi().listRoots().catch(() => []);
    if (
      this.disposed || generation !== this.syncGeneration
      || this.syncEngine !== engine || this.rootActions !== actions
      || this.accountSync !== accountSync
    ) return;
    if (roots.length === 0) {
      void accountSync.start().catch(() => undefined);
      return;
    }
    const modal = new AddRootsModal(this.app, roots, true, {
      addRoots: (rootIds) => actions.addRoots(rootIds),
      setAutoAdd: (enabled) => this.syncRegistry.setAutoAdd(enabled),
    });
    this.trackSyncModal(modal, () => {
      if (
        !this.disposed && generation === this.syncGeneration
        && this.syncEngine === engine && this.accountSync === accountSync
      ) void accountSync.start().catch(() => undefined);
    });
  }

  private canShareCurrentBinding(): boolean {
    return this.syncBinding !== null && this.canShareRoot(this.syncBinding.vaultId);
  }

  private canShareRoot(rootId: string): boolean {
    const role = this.syncEngine?.rootRecord(rootId)?.role
      ?? (this.syncBinding?.vaultId === rootId ? this.syncBinding.role ?? 'owner' : null);
    return role === 'owner' || role === 'manager';
  }

  private restartInvitationPolling(): void {
    const poller = this.invitationPoller;
    if (poller === null) return;
    this.invitationBinding = this.currentInvitationBinding();
    poller.stop();
    if (
      !this.disposed && this.workspaceReady
      && this.sessions.getState().kind === 'signed_in'
    ) poller.start();
  }

  private currentInvitationBinding(): string {
    const binding = this.syncBinding;
    if (binding !== null) return `${binding.vaultId}:${binding.role ?? 'owner'}`;
    const pending = this.pendingSyncBinding;
    return pending === null ? 'unbound' : `pending:${pending.vaultId}:${pending.role ?? 'owner'}`;
  }

  private requireSignedIn(): Extract<SessionState, { kind: 'signed_in' }> {
    const state = this.sessions.getState();
    if (state.kind !== 'signed_in') throw new Error('Sign in to use sync');
    return state;
  }

  private currentRootActions(): RootActions | null {
    return this.rootActionsGeneration === this.syncGeneration ? this.rootActions : null;
  }

  private syncIdentity(state: SessionState): string | null {
    return state.kind === 'signed_in'
      ? `${serviceUrlIdentity(this.settings.serviceUrl)}\n${state.user.id}\n${state.deviceSessionId}`
      : null;
  }

  private trackSyncModal(modal: Modal, afterClose?: () => void): void {
    this.syncModals.add(modal);
    const originalClose = modal.onClose.bind(modal);
    modal.onClose = () => {
      originalClose();
      this.syncModals.delete(modal);
      afterClose?.();
    };
    modal.open();
  }

  private closeSyncModals(): void {
    for (const modal of [...this.syncModals]) modal.close();
    this.syncModals.clear();
    this.activeShareModal = null;
    this.activeShareRootId = null;
  }

  private openHistoryModal(
    rootId: string,
    nodeId: string,
    mode: 'note' | 'file' = 'note',
    generation = this.syncGeneration,
  ): void {
    const record = this.syncEngine?.rootRecord(rootId);
    if (record === null || record === undefined || !this.rootContextCurrent(rootId, generation)) return;
    this.trackSyncModal(new HistoryModal(
      this.app,
      this.createSyncApi(),
      nodeId,
      undefined,
      () => this.rootContextCurrent(rootId, generation),
      mode,
      () => this.syncEngine?.rootRecord(rootId)?.role !== 'viewer',
      { rootId, generation },
      (context) => this.rootContextCurrent(context.rootId, context.generation),
    ));
  }

  private openTrashModal(rootId: string, generation = this.syncGeneration): void {
    if (!this.rootContextCurrent(rootId, generation)) return;
    this.trackSyncModal(new TrashModal(
      this.app,
      this.createSyncApi(),
      rootId,
      undefined,
      () => this.rootContextCurrent(rootId, generation),
      generation,
      (context) => this.rootContextCurrent(context.rootId, context.generation),
    ));
  }

  private async refreshSyncNoteCache(engine: SyncEngine): Promise<void> {
    const generation = ++this.syncCacheGeneration;
    const nodes = await (await this.openSyncStore()).nodes();
    if (engine !== this.syncEngine || this.disposed || generation !== this.syncCacheGeneration) return;
    this.syncNoteIdsByPath = new Map(nodes
      .filter((node) => node.kind === 'note' || node.kind === 'file')
      .map((node) => [node.path, node.id] as const));
    this.syncFilePaths = new Set(nodes
      .filter((node) => node.kind === 'file')
      .map((node) => node.path));
  }

  private async openSyncStore(): Promise<LocalStore> {
    if (this.syncStoreHandle !== null) return this.syncStoreHandle;
    if (this.syncStoreOpening !== null) return this.syncStoreOpening;
    const epoch = this.syncStoreEpoch;
    const opening = openLocalStore(`akashic-records-sync:${this.installId}`, indexedDB).then((store) => {
      if (this.disposed || epoch !== this.syncStoreEpoch) {
        store.close();
        throw new Error('Local sync storage is no longer active');
      }
      if (this.syncStoreHandle !== null) {
        store.close();
        return this.syncStoreHandle;
      }
      this.syncStoreHandle = store;
      return store;
    });
    this.syncStoreOpening = opening;
    try {
      return await opening;
    } finally {
      if (this.syncStoreOpening === opening) this.syncStoreOpening = null;
    }
  }

  private releaseSyncStore(storeName: string): void {
    if (storeName !== `akashic-records-sync:${this.installId}`) return;
    this.syncStoreEpoch++;
    this.dropSyncStore();
  }

  private dropSyncStore(expected?: LocalStore): void {
    if (expected !== undefined && this.syncStoreHandle !== expected) return;
    const store = this.syncStoreHandle;
    this.syncStoreHandle = null;
    store?.close();
  }

  private notifySyncUi(): void {
    for (const listener of this.syncUiListeners) listener();
  }
}

/** Obsidian's own trash: where the plugin itself sent a removed share's files. It is not vault content. */
const OBSIDIAN_TRASH = '.trash';
const isObsidianTrash = (path: string): boolean => path === OBSIDIAN_TRASH || path.startsWith(`${OBSIDIAN_TRASH}/`);

function deleteLocalStore(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('Could not delete root storage'));
    request.onblocked = () => reject(new Error('Root storage deletion was blocked'));
  });
}

function withinExactFolder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

function sameRescueFolderRecord(left: RescueFolderRecord | null, right: RescueFolderRecord | null): boolean {
  return left === null ? right === null : right !== null && left.path === right.path && left.nonce === right.nonce;
}

/** Root-level entries that keep this Obsidian vault from being empty (config and trash excluded). */
async function obsidianVaultBlockers(adapter: VaultAdapter, rescueFolder: string | null = null): Promise<string[]> {
  const blockers = new Set<string>();
  const ignored = (path: string): boolean =>
    isObsidianTrash(path) || rescueFolder !== null && withinExactFolder(path, rescueFolder);
  const configParts = adapter.configDir.split('/').filter((part) => part !== '');
  const configAncestors = new Set<string>();
  let configPath = '';
  for (const part of configParts) {
    configPath = configPath === '' ? part : `${configPath}/${part}`;
    configAncestors.add(configPath);
  }
  for (const entry of await adapter.list()) {
    const insideConfig = entry.path === adapter.configDir || entry.path.startsWith(`${adapter.configDir}/`);
    const configAncestor = entry.kind === 'folder' && configAncestors.has(entry.path);
    if (!insideConfig && !configAncestor && !ignored(entry.path)) blockers.add(entry.path.split('/')[0]!);
  }
  let parent = '';
  for (const part of configParts) {
    const expected = parent === '' ? part : `${parent}/${part}`;
    const listing = await adapter.listPath(parent);
    for (const file of listing.files) if (!ignored(file)) blockers.add(file);
    for (const folder of listing.folders) if (folder !== expected && !ignored(folder)) blockers.add(folder);
    if (!listing.folders.includes(expected)) break;
    parent = expected;
  }
  return [...blockers];
}

interface SharedSetupResume {
  pending: Binding;
  /** Current paths of the server entries this setup's journal placed before it stopped. */
  placed: string[];
}

type EntryFilter = (path: string, kind: 'folder' | 'file') => boolean;

/** A resumed shared setup's own entries: its placements, their folders and its rescue roots. */
function resumableEntry(placed: readonly string[], binding: () => Binding): EntryFilter {
  const keys = (path: string) => path.split('/').map(nameKey);
  const within = (path: string[], root: string[]) =>
    root.length <= path.length && root.every((part, index) => part === path[index]);
  const placedKeys = placed.map(keys);
  return (path, kind) => {
    const key = keys(path);
    // A placed entry itself, or (for folders) one of its ancestors.
    if (placedKeys.some((entry) => within(entry, key) && (entry.length === key.length || kind === 'folder'))) return true;
    const current = binding();
    const roots = [current.rescueFolder, current.rescueFolderMove?.from, current.rescueFolderMove?.to,
      ...(current.rescueRenames ?? []).map((entry) => entry.path)];
    return roots.some((root) => root !== undefined && within(key, keys(root)));
  };
}

async function isResumableSharedVault(adapter: VaultAdapter, resumable: EntryFilter): Promise<boolean> {
  return (await resumableVaultBlockers(adapter, resumable)).length === 0;
}

async function resumableVaultBlockers(adapter: VaultAdapter, resumable: EntryFilter): Promise<string[]> {
  const allowed: EntryFilter = (path, kind) =>
    isObsidianConfigEntry(adapter.configDir, path, kind) || isObsidianTrash(path) || resumable(path, kind);
  const blockers = new Set<string>();
  for (const entry of await adapter.list()) if (!allowed(entry.path, entry.kind)) blockers.add(entry.path.split('/')[0]!);
  // Root entries Obsidian does not index (dot files and folders) count as local content too.
  const root = await adapter.listPath('');
  for (const path of root.files) if (!allowed(path, 'file')) blockers.add(path);
  for (const path of root.folders) if (!allowed(path, 'folder')) blockers.add(path);
  return [...blockers];
}

function isObsidianConfigEntry(
  configDir: string,
  path: string,
  kind: 'folder' | 'file',
): boolean {
  if (path === configDir || path.startsWith(`${configDir}/`)) return true;
  if (kind !== 'folder') return false;
  const parts = configDir.split('/').filter((part) => part !== '');
  let ancestor = '';
  for (const part of parts) {
    ancestor = ancestor === '' ? part : `${ancestor}/${part}`;
    if (path === ancestor) return true;
  }
  return false;
}

/** Keeps the registered CodeMirror extension stable while signed-in engines are replaced. */
class EditorEngineHost implements EditorSyncEngine {
  constructor(readonly unboundEdit: (path: string, text: string) => void) {}

  get userId(): string { return this.engine?.userId ?? ''; }
  get presence(): SyncEngine['presence'] { return this.engine?.presence ?? null; }
  isReadOnly(path: string): boolean { return this.engine?.isReadOnly(path) ?? false; }
  isSyncing(path: string): boolean { return this.engine?.isSyncing(path) ?? false; }
  private engine: SyncEngine | null = null;
  private emptyBindingToken: object = {};
  private offEngine: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly awarenessListeners = new Set<(nodeId: string) => void>();
  private readonly attachmentRoutes = new Map<string, SyncEngine[]>();

  get deviceName(): string {
    return this.engine?.deviceName ?? '';
  }

  get deviceSessionId(): string {
    return this.engine?.deviceSessionId ?? '';
  }

  get bindingToken(): object {
    return this.engine?.bindingToken ?? this.emptyBindingToken;
  }

  setEngine(engine: SyncEngine | null): void {
    if (this.engine === engine) return;
    this.offEngine?.();
    this.offEngine = null;
    this.engine = engine;
    this.emptyBindingToken = {};
    if (engine !== null) {
      const offStatus = engine.subscribe(() => this.notify());
      const offAwareness = engine.subscribeAwareness((nodeId) => {
        for (const listener of this.awarenessListeners) listener(nodeId);
      });
      this.offEngine = () => { offStatus(); offAwareness(); };
    }
    this.notify();
  }

  nodeIdForPath(path: string): Promise<string | null> {
    return this.engine?.nodeIdForPath(path) ?? Promise.resolve(null);
  }

  async attach(nodeId: string, mode: 'live' | 'once'): Promise<Y.Doc> {
    const engine = this.engine;
    if (engine === null) throw new Error('Sync engine is not running');
    const document = await engine.attach(nodeId, mode);
    if (mode === 'live') {
      const routes = this.attachmentRoutes.get(nodeId) ?? [];
      routes.push(engine);
      this.attachmentRoutes.set(nodeId, routes);
    }
    return document;
  }

  detach(nodeId: string): void {
    const routes = this.attachmentRoutes.get(nodeId);
    const engine = routes?.pop();
    if (routes?.length === 0) this.attachmentRoutes.delete(nodeId);
    (engine ?? this.engine)?.detach(nodeId);
  }

  awareness(nodeId: string): Awareness | null {
    return this.attachmentRoutes.get(nodeId)?.at(-1)?.awareness(nodeId)
      ?? this.engine?.awareness(nodeId)
      ?? null;
  }

  async ingestDisk(nodeId: string, text: string, baseline?: Y.Doc): Promise<void> {
    const engine = this.engine;
    if (engine === null) throw new Error('Sync engine is not running');
    await engine.ingestDisk(nodeId, text, baseline);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  subscribeAwareness(fn: (nodeId: string) => void): () => void {
    this.awarenessListeners.add(fn);
    return () => this.awarenessListeners.delete(fn);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export function workspaceOpenFiles(app: App): OpenNotesSource {
  return {
    current: () => {
      const paths = new Set<string>();
      app.workspace.iterateAllLeaves((leaf) => {
        const file = (leaf.view as Partial<FileView>).file;
        if (file !== null && file !== undefined) paths.add(file.path);
      });
      return [...paths];
    },
    onChange: (callback) => {
      const refs: EventRef[] = [
        app.workspace.on('layout-change', callback),
        app.workspace.on('file-open', callback),
      ];
      return () => {
        for (const ref of refs) app.workspace.offref(ref);
      };
    },
  };
}

function joinPath(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

function pathInside(path: string, ancestor: string): boolean {
  if (ancestor === '') return true;
  const pathParts = path.split('/');
  const ancestorParts = ancestor.split('/');
  return ancestorParts.length <= pathParts.length
    && ancestorParts.every((part, index) => nameKey(part) === nameKey(pathParts[index] ?? ''));
}

function serviceUrlIdentity(value: string): string {
  const normalized = normalizeBaseUrl(value);
  return normalized.ok ? normalized.url : value.trim();
}

function emptySyncStatus(): SyncStatus {
  return {
    state: 'off',
    queued: 0,
    notSynced: [],
    notUploaded: 0,
    pendingDocumentUpdates: 0,
    documentFailures: [],
    files: {
      transfer: null,
      queued: 0,
      placeholders: [],
      incoming: [],
      tooLarge: [],
      storage: null,
      quotaBlocked: null,
      maxFileBytes: 268_435_456,
    },
    filesSummary: null,
  };
}

function reasonLabel(reason: string): string {
  if (reason === 'invalid_name') return 'The server rejected this file name';
  if (reason === 'too-large') return 'Too large to sync';
  if (reason === 'preserved-local') return 'Kept on this device because preservation could not upload';
  if (reason === 'duplicate-name') return 'Duplicate file name';
  if (reason === 'unsupported-file') return 'Unsupported file type';
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

function signInFailureMessage(error: unknown): string {
  if (error instanceof NetworkError) return 'Could not reach the service. Check your connection and try again.';
  if (error instanceof AuthRequestError) {
    if (error.code === 'service_url_changed') return 'The service URL changed after you started signing in. Sign in again.';
    if (error.code === 'invalid_grant') return 'This sign-in code is invalid or has expired. Start signing in again.';
    if (error.code === 'not_configured') return 'Enter the service URL in settings first.';
    if (error.code === 'no_pending_signin') return 'Start signing in before entering a code.';
    if (error.code === 'secret_storage_failed') return 'Obsidian could not access the saved sign-in securely.';
  }
  if (error instanceof Error) {
    if (error.message === 'No service URL configured') return 'Enter the service URL in settings first.';
    if (error.message === 'No sign-in request is pending') return 'Start signing in before entering a code.';
    if (error.message === 'The pending sign-in has expired') return 'This sign-in request has expired. Start signing in again.';
    if (error.message === 'Enter a valid 10-character code') return 'Enter the 10-character code shown in the browser.';
    if (error.message === 'The sign-in link is incomplete') return 'This sign-in link is incomplete. Start signing in again.';
  }
  return 'Sign-in could not be completed. Try again.';
}
