import { PluginSettingTab, SecretComponent, Setting, type App } from 'obsidian';
import type LearningSuiteCorePlugin from '../main';
import { INSTALLED_BUILD } from '../build';
import { CANDIDATE_SERVICE_URL, normalizeBaseUrl } from '../client/url';
import { TIMEOUT_LIMITS } from '../settings';
import { buildLabel, describeUpdate } from './format';
import { renderRows, renderSnapshot } from './render';

export class CoreSettingTab extends PluginSettingTab {
  private unsubscribe: (() => void) | null = null;
  private unsubscribeUpdates: (() => void) | null = null;

  constructor(
    app: App,
    private readonly plugin: LearningSuiteCorePlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    this.unsubscribe?.();
    this.unsubscribeUpdates?.();
    const settings = this.plugin.settings;

    new Setting(containerEl).setName('Knowledge service').setHeading();

    let urlFeedback: HTMLElement | null = null;
    const showUrlFeedback = (value: string) => {
      if (!urlFeedback) return;
      const check = normalizeBaseUrl(value);
      urlFeedback.setText(check.ok || check.empty ? '' : check.reason);
    };
    const urlSetting = new Setting(containerEl)
      .setName('Service URL')
      .setDesc(`Base URL of your knowledge-api service, e.g. ${CANDIDATE_SERVICE_URL}. Must use https:// unless it is localhost.`)
      .addText((text) =>
        text
          .setPlaceholder(CANDIDATE_SERVICE_URL)
          .setValue(settings.serviceUrl)
          .onChange(async (value) => {
            showUrlFeedback(value);
            await this.plugin.updateSettings({ serviceUrl: value.trim() });
          }),
      );
    urlFeedback = urlSetting.descEl.createDiv({ cls: 'ls-core-error' });
    showUrlFeedback(settings.serviceUrl);

    new Setting(containerEl)
      .setName('Access token')
      .setDesc(
        'The secret holding this device’s token, kept in Obsidian’s secret storage on this device. ' +
          'Plugin settings store only the secret’s name, never the token. Use a separate token per device.',
      )
      .addComponent((el) =>
        new SecretComponent(this.app, el).setValue(settings.tokenSecretName).onChange(async (value) => {
          await this.plugin.updateSettings({ tokenSecretName: value ?? '' });
        }),
      );

    new Setting(containerEl)
      .setName('Connection timeout')
      .setDesc('Seconds to wait before reporting the service as unreachable.')
      .addSlider((slider) =>
        slider
          .setLimits(TIMEOUT_LIMITS.min, TIMEOUT_LIMITS.max, 1)
          .setValue(settings.timeoutSeconds)
          .setDynamicTooltip()
          .onChange(async (value) => {
            await this.plugin.updateSettings({ timeoutSeconds: value });
          }),
      );

    new Setting(containerEl)
      .setName('Test connection')
      .setDesc('Runs one authenticated round trip. Nothing is checked in the background.')
      .addButton((button) =>
        button
          .setButtonText('Test connection')
          .setCta()
          .onClick(() => void this.plugin.testConnection()),
      )
      .addButton((button) => button.setButtonText('Cancel').onClick(() => this.plugin.connection.cancel()));

    const statusEl = containerEl.createDiv();
    const render = () => renderSnapshot(statusEl, this.plugin.connection.getSnapshot(), Date.now());
    this.unsubscribe = this.plugin.connection.subscribe(render);
    render();

    new Setting(containerEl).setName('Plugin updates').setHeading();
    new Setting(containerEl)
      .setName('Check for updates on startup')
      .setDesc('One request to the service when Obsidian starts. Synced with the vault settings.')
      .addToggle((t) =>
        t.setValue(settings.checkUpdatesOnStartup).onChange(async (value) => {
          await this.plugin.updateSettings({ checkUpdatesOnStartup: value });
        }),
      );
    new Setting(containerEl)
      .setName('Install updates automatically on this device')
      .setDesc('Off: you get a notice with an Install button. This choice is stored on this device only.')
      .addToggle((t) =>
        t.setValue(this.plugin.autoInstallUpdates).onChange((value) => {
          this.plugin.autoInstallUpdates = value;
        }),
      );
    new Setting(containerEl)
      .setName('Installed build')
      .setDesc(buildLabel(INSTALLED_BUILD))
      .addButton((b) => b.setButtonText('Check now').onClick(() => void this.plugin.checkForUpdates()))
      .addButton((b) => b.setButtonText('Install').setCta().onClick(() => void this.plugin.installUpdate()));
    const updateEl = containerEl.createDiv();
    const renderUpdates = () => renderRows(updateEl, describeUpdate(this.plugin.updates.getSnapshot(), INSTALLED_BUILD), this.plugin.updates.getSnapshot().kind);
    this.unsubscribeUpdates = this.plugin.updates.subscribe(renderUpdates);
    renderUpdates();
  }

  override hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = null;
    super.hide();
  }
}
