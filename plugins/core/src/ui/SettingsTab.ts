import { PluginSettingTab, Setting, type App } from 'obsidian';

import type AkashicRecordsPlugin from '../main';
import type { SessionState } from '../account/session';
import { normalizeBaseUrl } from '../client/url';

type Cleanup = () => void;

/** Obsidian 1.13 setting definition, kept local for the 1.11.4 type floor. */
export interface SettingRow {
  name: string;
  desc: string;
  aliases?: string[];
  render: (setting: Setting) => Cleanup | void;
}

export class AkashicSettingTab extends PluginSettingTab {
  private cleanups: Cleanup[] = [];

  constructor(
    app: App,
    private readonly plugin: AkashicRecordsPlugin,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingRow[] {
    return [this.serviceUrlRow(), this.accountRow(), this.deviceNameRow(), this.linkedFilesRow()];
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
      desc: '',
      aliases: ['server', 'address'],
      render: (setting) => {
        void this.plugin.prepareSignIn();
        const feedback = setting.descEl.createDiv({ cls: 'akashic-error' });
        const showFeedback = (value: string): void => {
          const check = normalizeBaseUrl(value);
          feedback.setText(check.ok || check.empty ? '' : check.reason);
        };
        setting.addText((text) => text
          .setValue(this.plugin.settings.serviceUrl)
          .onChange(async (value) => {
            showFeedback(value);
            await this.plugin.updateSettings({ serviceUrl: value.trim() });
          }));
        showFeedback(this.plugin.settings.serviceUrl);
      },
    };
  }

  private accountRow(): SettingRow {
    return {
      name: 'Account',
      desc: '',
      aliases: ['sign in', 'sign out'],
      render: (setting) => {
        let updateButton = (_state: SessionState): void => undefined;
        setting.addButton((button) => {
          updateButton = (state) => button.setButtonText(state.kind === 'signed_in' ? 'Sign out' : 'Sign in');
          return button.setCta().onClick(() => {
            if (this.plugin.sessions.getState().kind === 'signed_in') void this.plugin.signOut();
            else void this.plugin.signIn();
          });
        });
        const render = (): void => {
          const state = this.plugin.sessions.getState();
          setting.setDesc(accountValue(state));
          updateButton(state);
        };
        render();
        return this.plugin.sessions.subscribe(render);
      },
    };
  }

  private deviceNameRow(): SettingRow {
    return {
      name: 'Device name',
      desc: '',
      aliases: ['computer', 'phone', 'tablet'],
      render: (setting) => {
        setting.addText((text) => text
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            await this.plugin.updateSettings({ deviceName: value });
          }));
      },
    };
  }

  private linkedFilesRow(): SettingRow {
    return {
      name: 'Share linked files automatically',
      desc: '',
      render: (setting) => {
        setting.addToggle((toggle) => toggle
          .setValue(this.plugin.settings.shareLinkedFilesAutomatically)
          .onChange((value) => this.plugin.updateSettings({ shareLinkedFilesAutomatically: value })));
      },
    };
  }
}

function accountValue(state: SessionState): string {
  if (state.kind === 'signed_in') return state.user.display_name;
  if (state.kind === 'revoked') return 'Session revoked';
  return 'Not signed in';
}
