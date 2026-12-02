import { Notice, Plugin } from 'obsidian';
import { AuthRequestError, SessionManager, type SecretStore, type SessionState } from './account/session';
import { SignInFlow } from './account/signin';
import { ConnectionService, defaultClock, type ConnectionSnapshot } from './client/connection';
import { NetworkError } from './client/transport';
import { obsidianTransport } from './obsidianTransport';
import { platformName, sanitizeSettings, type CoreSettings } from './settings';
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
  private signInFlow!: SignInFlow;

  override async onload(): Promise<void> {
    this.settings = sanitizeSettings(await this.loadData());
    const installId = this.getOrCreateInstallId();
    const secrets: SecretStore = {
      get: (name) => this.app.secretStorage.getSecret(name),
      set: (name, value) => this.app.secretStorage.setSecret(name, value),
    };
    const clock = defaultClock();
    this.sessions = new SessionManager(obsidianTransport, secrets, installId, clock);
    this.signInFlow = new SignInFlow(this.sessions, secrets, installId, clock, (url) => {
      window.open(url);
    });
    this.applyConnectionConfig();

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
    // Stops waiting on any request in flight and drops listeners; nothing keeps running.
    this.connection.dispose();
  }

  private applyConnectionConfig(): void {
    this.sessions.configure(this.settings.serviceUrl);
    this.connection.configure({
      baseUrl: this.settings.serviceUrl,
      timeoutMs: this.settings.timeoutSeconds * 1000,
      getToken: () => this.sessions.getAccessToken(),
      onUnauthorized: () => this.sessions.onUnauthorized(),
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
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    await this.saveData(this.settings);
    this.applyConnectionConfig();
  }

  async signIn(): Promise<void> {
    try {
      await this.signInFlow.begin(this.settings.serviceUrl, this.settings.deviceName, platformName());
    } catch (error) {
      new Notice(signInFailureMessage(error));
    }
  }

  async signOut(): Promise<void> {
    try {
      await this.sessions.signOut();
      new Notice('Signed out.');
    } catch {
      new Notice('Obsidian could not clear the saved sign-in securely.');
    }
  }

  openSignInCodeModal(): void {
    new SignInCodeModal(this.app, this).open();
  }

  openDevicesModal(): void {
    new DevicesModal(this.app, this.settings.serviceUrl, this.sessions, obsidianTransport).open();
  }

  async completeSignInCode(code: string): Promise<string | null> {
    try {
      const state = await this.signInFlow.completeFromTypedCode(code);
      return this.finishSignIn(state);
    } catch (error) {
      return signInFailureMessage(error);
    }
  }

  async testConnection(options: { notify?: boolean } = {}): Promise<ConnectionSnapshot> {
    const result = await this.connection.test();
    if (options.notify) new Notice(noticeText(result));
    return result;
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_CONNECTION)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE_CONNECTION, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  private async completeSignInRedirect(params: { code?: string; state?: string }): Promise<void> {
    try {
      const state = await this.signInFlow.completeFromRedirect(params);
      const failure = this.finishSignIn(state);
      if (failure !== null) new Notice(failure);
    } catch (error) {
      if (error instanceof Error && error.message === 'Sign-in link did not match the pending request') {
        new Notice('This sign-in link is not from this device. Start signing in again.');
        return;
      }
      new Notice(signInFailureMessage(error));
    }
  }

  private finishSignIn(state: SessionState): string | null {
    if (state.kind !== 'signed_in') return 'Sign-in could not be completed. Start signing in again.';
    const email = state.user.email === null ? '' : ` (${state.user.email})`;
    new Notice(`Signed in as ${state.user.display_name}${email} on ${this.settings.deviceName}.`);
    return null;
  }
}

function signInFailureMessage(error: unknown): string {
  if (error instanceof NetworkError) return 'Could not reach the service. Check your connection and try again.';
  if (error instanceof AuthRequestError) {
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
