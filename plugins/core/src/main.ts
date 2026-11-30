import { Notice, Plugin } from 'obsidian';
import { ConnectionService, type ConnectionSnapshot } from './client/connection';
import { obsidianTransport } from './obsidianTransport';
import { sanitizeSettings, type CoreSettings } from './settings';
import { ConnectionView, VIEW_TYPE_CONNECTION } from './ui/ConnectionView';
import { AkashicSettingTab } from './ui/SettingsTab';
import { noticeText } from './ui/format';

export default class AkashicRecordsPlugin extends Plugin {
  settings: CoreSettings = sanitizeSettings(undefined);
  connection: ConnectionService = new ConnectionService(obsidianTransport);

  override async onload(): Promise<void> {
    this.settings = sanitizeSettings(await this.loadData());
    this.applyConnectionConfig();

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
  }

  override onunload(): void {
    // Stops waiting on any request in flight and drops listeners; nothing keeps running.
    this.connection.dispose();
  }

  /** Read at check time; the token is never cached by the plugin. */
  private readonly getToken = (): string | null => {
    const name = this.settings.tokenSecretName;
    const storage = this.app.secretStorage as typeof this.app.secretStorage | undefined;
    if (!name || !storage) return null;
    return storage.getSecret(name);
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
