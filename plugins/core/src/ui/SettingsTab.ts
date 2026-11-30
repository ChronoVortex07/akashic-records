import { PluginSettingTab, SecretComponent, Setting, type App } from 'obsidian';
import type AkashicRecordsPlugin from '../main';
import { CANDIDATE_SERVICE_URL, normalizeBaseUrl } from '../client/url';
import { TIMEOUT_LIMITS } from '../settings';
import { renderSnapshot } from './render';

type Cleanup = () => void;

/**
 * One settings row. It matches the "render" kind of definition that Obsidian 1.13 added for
 * getSettingDefinitions(). The typings stay pinned to the 1.11.4 floor (minAppVersion), so
 * this is declared here. Obsidian sets the row's name and description, then calls
 * render(setting), and runs the returned cleanup before it tears the row down.
 */
export interface SettingRow {
  name: string;
  desc: string;
  /** Extra terms for Obsidian's settings search. */
  aliases?: string[];
  render: (setting: Setting) => Cleanup | void;
}

/**
 * Both rendering paths build the same rows:
 * - Obsidian 1.13+ renders the tab from getSettingDefinitions(), which also puts these
 *   settings in its settings search. It does not call display() then.
 * - Obsidian 1.11.4–1.12 knows nothing of getSettingDefinitions() and calls display().
 */
export class AkashicSettingTab extends PluginSettingTab {
  private cleanups: Cleanup[] = [];

  constructor(
    app: App,
    private readonly plugin: AkashicRecordsPlugin,
  ) {
    super(app, plugin);
  }

  /**
   * Obsidian 1.13+ calls this once, from addSettingTab(), and keeps the result. So rows read
   * settings when they render, never when they are defined.
   */
  getSettingDefinitions(): SettingRow[] {
    return [this.serviceUrlRow(), this.tokenRow(), this.timeoutRow(), this.testConnectionRow()];
  }

  display(): void {
    this.releaseRows();
    this.containerEl.empty();
    for (const row of this.getSettingDefinitions()) {
      const setting = new Setting(this.containerEl).setName(row.name).setDesc(row.desc);
      const cleanup = row.render(setting);
      if (cleanup) this.cleanups.push(cleanup);
    }
  }

  override hide(): void {
    this.releaseRows();
    super.hide();
  }

  private releaseRows(): void {
    const cleanups = this.cleanups;
    this.cleanups = [];
    for (const cleanup of cleanups) cleanup();
  }

  private serviceUrlRow(): SettingRow {
    return {
      name: 'Service URL',
      desc: `Base URL of your knowledge service, e.g. ${CANDIDATE_SERVICE_URL}. Must use https:// unless it is localhost.`,
      aliases: ['server', 'address', 'endpoint', 'knowledge service'],
      render: (setting) => {
        const feedback = setting.descEl.createDiv({ cls: 'akashic-error' });
        const showFeedback = (value: string) => {
          const check = normalizeBaseUrl(value);
          feedback.setText(check.ok || check.empty ? '' : check.reason);
        };
        setting.addText((text) =>
          text
            .setPlaceholder(CANDIDATE_SERVICE_URL)
            .setValue(this.plugin.settings.serviceUrl)
            .onChange(async (value) => {
              showFeedback(value);
              await this.plugin.updateSettings({ serviceUrl: value.trim() });
            }),
        );
        showFeedback(this.plugin.settings.serviceUrl);
      },
    };
  }

  private tokenRow(): SettingRow {
    return {
      name: 'Access token',
      desc:
        'The secret holding this device’s token, kept in Obsidian’s secret storage on this device. ' +
        'Plugin settings store only the secret’s name, never the token. Use a separate token per device.',
      aliases: ['device token', 'secret', 'credentials'],
      render: (setting) => {
        setting.addComponent((el) =>
          new SecretComponent(this.app, el).setValue(this.plugin.settings.tokenSecretName).onChange(async (value) => {
            await this.plugin.updateSettings({ tokenSecretName: value ?? '' });
          }),
        );
      },
    };
  }

  private timeoutRow(): SettingRow {
    return {
      name: 'Connection timeout',
      desc: 'Seconds to wait before reporting the service as unreachable.',
      render: (setting) => {
        setting.addSlider((slider) =>
          slider
            .setLimits(TIMEOUT_LIMITS.min, TIMEOUT_LIMITS.max, 1)
            .setValue(this.plugin.settings.timeoutSeconds)
            .setDynamicTooltip()
            .onChange(async (value) => {
              await this.plugin.updateSettings({ timeoutSeconds: value });
            }),
        );
      },
    };
  }

  private testConnectionRow(): SettingRow {
    return {
      name: 'Test connection',
      desc: 'Runs one authenticated round trip. Nothing is checked in the background.',
      aliases: ['status', 'check connection'],
      render: (setting) => {
        setting
          .addButton((button) =>
            button
              .setButtonText('Test connection')
              .setCta()
              .onClick(() => void this.plugin.testConnection()),
          )
          .addButton((button) => button.setButtonText('Cancel').onClick(() => this.plugin.connection.cancel()));
        const statusEl = setting.descEl.createDiv();
        const render = () => renderSnapshot(statusEl, this.plugin.connection.getSnapshot(), Date.now());
        render();
        return this.plugin.connection.subscribe(render);
      },
    };
  }
}
