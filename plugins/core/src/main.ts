import { Notice, Plugin, requireApiVersion } from 'obsidian';
import { ConnectionService, type ConnectionSnapshot } from './client/connection';
import { normalizeBaseUrl } from './client/url';
import { obsidianTransport } from './obsidianTransport';
import { sanitizeSettings, type CoreSettings } from './settings';
import { pluginFolder } from './update/obsidianFolder';
import { UpdateService, type RequestContext, type UpdateSnapshot } from './update/updater';
import { ConnectionView, VIEW_TYPE_CONNECTION } from './ui/ConnectionView';
import { CoreSettingTab } from './ui/SettingsTab';
import { noticeText } from './ui/format';
import { INSTALLED_BUILD, RELEASE_PUBLIC_KEY } from './build';

const AUTO_INSTALL_KEY = 'learning-suite-core-auto-install-updates';

interface PluginManagerLike {
  disablePlugin?(id: string): Promise<void>;
  enablePlugin?(id: string): Promise<void>;
}

export default class LearningSuiteCorePlugin extends Plugin {
  settings: CoreSettings = sanitizeSettings(undefined);
  connection: ConnectionService = new ConnectionService(obsidianTransport);
  updates!: UpdateService;
  private updateNotice: Notice | null = null;

  override async onload(): Promise<void> {
    this.settings = sanitizeSettings(await this.loadData());
    this.applyConnectionConfig();
    this.updates = new UpdateService({
      pluginId: this.manifest.id,
      installed: INSTALLED_BUILD,
      publicKeyPem: RELEASE_PUBLIC_KEY,
      transport: obsidianTransport,
      getContext: this.requestContext,
      folder: pluginFolder(this.app.vault.adapter, this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`),
      subtle: globalThis.crypto?.subtle as SubtleCrypto,
      appSatisfies: (min) => requireApiVersion(min),
    });

    this.registerView(VIEW_TYPE_CONNECTION, (leaf) => new ConnectionView(leaf, this));
    this.addSettingTab(new CoreSettingTab(this.app, this));
    this.addRibbonIcon('plug-zap', 'Open knowledge service status', () => void this.activateView());

    this.addCommand({ id: 'open-connection-status', name: 'Open connection status', callback: () => void this.activateView() });
    this.addCommand({ id: 'test-connection', name: 'Test connection', callback: () => void this.testConnection({ notify: true }) });
    this.addCommand({
      id: 'cancel-connection-test',
      name: 'Cancel connection test',
      checkCallback: (checking) => {
        if (this.connection.getSnapshot().kind !== 'checking') return false;
        if (!checking) this.connection.cancel();
        return true;
      },
    });
    this.addCommand({ id: 'check-for-updates', name: 'Check for plugin updates', callback: () => void this.checkForUpdates() });
    this.addCommand({
      id: 'install-update',
      name: 'Install plugin update',
      checkCallback: (checking) => {
        if (this.updates.getSnapshot().kind !== 'available') return false;
        if (!checking) void this.installUpdate();
        return true;
      },
    });

    // One check per start, after the workspace is ready, and only if configured. Silent on failure.
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.checkUpdatesOnStartup && this.requestContext().ok) void this.checkForUpdates({ startup: true });
    });
  }

  override onunload(): void {
    // Stops waiting on any request in flight and drops listeners; nothing keeps running.
    this.connection.dispose();
    this.updates?.dispose();
    this.updateNotice?.hide();
  }

  /** Read at check time; the token is never cached by the plugin. */
  private readonly getToken = (): string | null => {
    const name = this.settings.tokenSecretName;
    const storage = this.app.secretStorage as typeof this.app.secretStorage | undefined;
    if (!name || !storage) return null;
    return storage.getSecret(name);
  };

  private readonly requestContext = (): RequestContext => {
    const url = normalizeBaseUrl(this.settings.serviceUrl);
    if (!url.ok) return { ok: false, reason: url.reason };
    const token = this.getToken();
    if (!token) return { ok: false, reason: 'No access token set for this device' };
    // Downloads get at least 30 s even when the connection-check timeout is shorter.
    return { ok: true, baseUrl: url.url, token, timeoutMs: Math.max(30_000, this.settings.timeoutSeconds * 1000) };
  };

  private applyConnectionConfig(): void {
    this.connection.configure({
      baseUrl: this.settings.serviceUrl,
      timeoutMs: this.settings.timeoutSeconds * 1000,
      getToken: this.getToken,
    });
  }

  async updateSettings(patch: Partial<CoreSettings>): Promise<void> {
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    await this.saveData(this.settings);
    this.applyConnectionConfig();
  }

  async testConnection(options: { notify?: boolean } = {}): Promise<ConnectionSnapshot> {
    const result = await this.connection.test();
    if (options.notify) new Notice(noticeText(result));
    return result;
  }

  // --- updates (ADR-009) ------------------------------------------------------------

  /** Per-device preference (local storage, not synced with the vault). */
  get autoInstallUpdates(): boolean {
    return this.app.loadLocalStorage(AUTO_INSTALL_KEY) === true;
  }

  set autoInstallUpdates(value: boolean) {
    this.app.saveLocalStorage(AUTO_INSTALL_KEY, value ? true : null);
  }

  async checkForUpdates(options: { startup?: boolean } = {}): Promise<UpdateSnapshot> {
    const result = await this.updates.check();
    if (result.kind === 'available') {
      if (this.autoInstallUpdates) return this.installUpdate();
      this.showUpdateNotice(result);
    } else if (!options.startup) {
      new Notice(`Learning Suite Core: ${result.message}`);
    }
    return result;
  }

  async installUpdate(): Promise<UpdateSnapshot> {
    this.updateNotice?.hide();
    const result = await this.updates.install();
    if (result.kind === 'installed') this.reloadSelf(result.message);
    else new Notice(`Learning Suite Core: ${result.message}`, 10_000);
    return result;
  }

  private showUpdateNotice(s: UpdateSnapshot): void {
    this.updateNotice?.hide();
    const fragment = createFragment((f) => {
      f.createDiv({ text: `Learning Suite Core: ${s.message}` });
      const actions = f.createDiv({ cls: 'ls-core-actions' });
      const install = actions.createEl('button', { text: s.available?.onDisk ? 'Reload' : 'Install', cls: 'mod-cta' });
      install.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.installUpdate();
      });
      actions.createEl('button', { text: 'Later' });
    });
    this.updateNotice = new Notice(fragment, 0);
  }

  /** Reload this plugin so the new main.js runs. Uses Obsidian's (unofficial) plugin manager. */
  private reloadSelf(message: string): void {
    const manager = (this.app as unknown as { plugins?: PluginManagerLike }).plugins;
    const id = this.manifest.id;
    if (!manager?.disablePlugin || !manager.enablePlugin) {
      new Notice(`Learning Suite Core: ${message}. Restart Obsidian to finish.`, 0);
      return;
    }
    new Notice(`Learning Suite Core: ${message}`);
    const { disablePlugin, enablePlugin } = manager;
    window.setTimeout(() => {
      void disablePlugin
        .call(manager, id)
        .then(() => enablePlugin.call(manager, id))
        .catch(() => new Notice('Learning Suite Core: reload failed. Restart Obsidian to finish the update.', 0));
    }, 300);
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
}
