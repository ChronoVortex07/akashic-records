import { MarkdownView, Notice, Plugin, type App, type EventRef, type Modal } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { AuthRequestError, SessionManager, type SecretStore, type SessionState } from './account/session';
import { SignInFlow } from './account/signin';
import { ConnectionService, defaultClock, type ConnectionSnapshot } from './client/connection';
import { NetworkError } from './client/transport';
import { SyncApi } from './sync/api';
import type { EditorSyncEngine } from './sync/editor';
import { syncEditorExtension } from './sync/editor';
import { SyncEngine, type OpenNotesSource } from './sync/engine';
import { ObsidianVaultAdapter } from './sync/obsidianAdapter';
import { openLocalStore, type LocalStore } from './sync/store';
import { obsidianTransport } from './obsidianTransport';
import { platformName, sanitizeSettings, type CoreSettings } from './settings';
import { normalizeBaseUrl } from './client/url';
import { BrowserContinuationModal } from './ui/BrowserContinuationModal';
import { ConnectionView, VIEW_TYPE_CONNECTION } from './ui/ConnectionView';
import { DevicesModal } from './ui/DevicesModal';
import { AkashicSettingTab } from './ui/SettingsTab';
import { SignInCodeModal } from './ui/SignInCodeModal';
import { noticeText } from './ui/format';

const INSTALL_ID_KEY = 'akashic-records-install-id';
const INSTALL_ID_PATTERN = /^[0-9a-f]{16}$/;

export default class AkashicRecordsPlugin extends Plugin {
  settings: CoreSettings = sanitizeSettings(undefined);
  connection: ConnectionService = new ConnectionService(obsidianTransport);
  sessions!: SessionManager;
  syncEngine: SyncEngine | null = null;
  syncStore!: LocalStore;
  private signInFlow!: SignInFlow;
  private disposed = false;
  private signOutGeneration = 0;
  private syncGeneration = 0;
  private syncTransition: Promise<void> = Promise.resolve();
  private offSession: (() => void) | null = null;
  private readonly editorSync = new EditorEngineHost();
  private readonly accountModals = new Set<Modal>();
  private browserContinuationModal: BrowserContinuationModal | null = null;

  override async onload(): Promise<void> {
    const settings: unknown = await this.loadData();
    if (this.disposed) return;
    this.settings = sanitizeSettings(settings);
    const installId = this.getOrCreateInstallId();
    const syncStore = await openLocalStore(`akashic-records-sync:${installId}`, indexedDB);
    if (this.disposed) {
      syncStore.close();
      return;
    }
    this.syncStore = syncStore;
    const secrets: SecretStore = {
      get: (name) => this.app.secretStorage.getSecret(name),
      set: (name, value) => this.app.secretStorage.setSecret(name, value),
    };
    const clock = defaultClock();
    this.sessions = new SessionManager(obsidianTransport, secrets, installId, clock);
    this.signInFlow = new SignInFlow(this.sessions, secrets, installId, clock);
    this.applyConnectionConfig();
    this.registerEditorExtension(syncEditorExtension(this.editorSync));
    this.offSession = this.sessions.subscribe((state) => { void this.setSyncState(state); });
    await this.setSyncState(this.sessions.getState());
    if (this.disposed) return;
    this.app.workspace.onLayoutReady(() => void this.prepareSignIn());

    this.registerDomEvent(activeDocument, 'visibilitychange', () => {
      if (activeDocument.visibilityState === 'visible') void this.syncEngine?.onResume().catch(() => undefined);
    });
    if (typeof window !== 'undefined') {
      this.registerDomEvent(window, 'online', () => void this.syncEngine?.onResume().catch(() => undefined));
    }

    this.registerObsidianProtocolHandler('akashic-records-auth', (params) => this.completeSignInRedirect({
      code: params.code,
      state: params.state,
    }));
    this.registerView(VIEW_TYPE_CONNECTION, (leaf) => new ConnectionView(leaf, this));
    this.addSettingTab(new AkashicSettingTab(this.app, this));
    this.addRibbonIcon('plug-zap', 'Open knowledge service status', () => void this.activateView());

    this.addCommand({
      id: 'open-connection-status',
      name: 'Open connection status',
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
  }

  override onunload(): void {
    this.disposed = true;
    this.syncGeneration++;
    this.offSession?.();
    this.offSession = null;
    this.editorSync.setEngine(null);
    const engine = this.syncEngine;
    this.syncEngine = null;
    const stopping = engine?.stop() ?? Promise.resolve();
    const transitions = this.syncTransition;
    const store = this.syncStore;
    void (async () => {
      try {
        await Promise.allSettled([stopping, transitions]);
      } finally {
        store?.close();
      }
    })();
    this.signInFlow?.dispose();
    this.sessions?.dispose();
    this.connection.dispose();
    this.closeBrowserContinuationModal();
    for (const modal of this.accountModals) modal.close();
    this.accountModals.clear();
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

  async updateSettings(patch: Partial<CoreSettings>): Promise<void> {
    if (this.disposed) return;
    const previousService = serviceUrlIdentity(this.settings.serviceUrl);
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    if (serviceUrlIdentity(this.settings.serviceUrl) !== previousService) {
      this.signInFlow.discardPrepared();
      this.closeBrowserContinuationModal();
    }
    this.applyConnectionConfig();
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
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_CONNECTION)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE_CONNECTION, active: true });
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

  private setSyncState(state: SessionState): Promise<void> {
    const generation = ++this.syncGeneration;
    const transition = this.syncTransition.then(() => this.applySyncState(state, generation));
    this.syncTransition = transition.catch(() => undefined);
    return transition;
  }

  private stopSyncEngine(): Promise<void> {
    return this.setSyncState({ kind: 'signed_out' });
  }

  private async applySyncState(state: SessionState, generation: number): Promise<void> {
    const previous = this.syncEngine;
    this.editorSync.setEngine(null);
    this.syncEngine = null;
    if (previous !== null) await previous.stop();
    if (this.disposed || generation !== this.syncGeneration || state.kind !== 'signed_in') return;

    const engine = new SyncEngine({
      api: new SyncApi(
        obsidianTransport,
        this.sessions,
        this.settings.serviceUrl,
        this.settings.timeoutSeconds * 1_000,
      ),
      store: this.syncStore,
      adapter: new ObsidianVaultAdapter(this.app),
      deviceName: state.deviceName,
      deviceSessionId: state.deviceSessionId,
      openNotes: workspaceOpenNotes(this.app),
    });
    this.syncEngine = engine;
    this.editorSync.setEngine(engine);
    const binding = await this.syncStore.getBinding();
    if (this.disposed || generation !== this.syncGeneration) {
      this.editorSync.setEngine(null);
      this.syncEngine = null;
      await engine.stop();
      return;
    }
    if (
      binding !== null
      && binding.userId === state.user.id
      && serviceUrlIdentity(binding.serviceUrl) === serviceUrlIdentity(this.settings.serviceUrl)
    ) {
      await engine.start(binding).catch(() => undefined);
    }
  }
}

/** Keeps the registered CodeMirror extension stable while signed-in engines are replaced. */
class EditorEngineHost implements EditorSyncEngine {
  private engine: SyncEngine | null = null;
  private emptyBindingToken: object = {};
  private offEngine: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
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
    if (engine !== null) this.offEngine = engine.subscribe(() => this.notify());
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

  async ingestDisk(nodeId: string, text: string): Promise<void> {
    const engine = this.engine;
    if (engine === null) throw new Error('Sync engine is not running');
    await engine.ingestDisk(nodeId, text);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

function workspaceOpenNotes(app: App): OpenNotesSource {
  return {
    current: () => {
      const paths = new Set<string>();
      app.workspace.iterateAllLeaves((leaf) => {
        if (leaf.view instanceof MarkdownView && leaf.view.file !== null) paths.add(leaf.view.file.path);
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

function serviceUrlIdentity(value: string): string {
  const normalized = normalizeBaseUrl(value);
  return normalized.ok ? normalized.url : value.trim();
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
