import { PluginSettingTab, Setting, type App } from 'obsidian';
import type AkashicRecordsPlugin from '../main';
import type { SessionState } from '../account/session';
import { CANDIDATE_SERVICE_URL, normalizeBaseUrl } from '../client/url';
import { TIMEOUT_LIMITS } from '../settings';
import { renderSnapshot } from './render';
import { createSyncSettingRows } from './SyncSection';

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
    return this.rows();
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

  private rows(): SettingRow[] {
    return [
      this.serviceUrlRow(),
      this.accountRow(),
      this.signInCodeRow(),
      this.devicesRow(),
      this.deviceNameRow(),
      this.timeoutRow(),
      this.testConnectionRow(),
      // Whole-vault binding is no longer a user entry point. Task 10 moves the
      // remaining per-root status rows into the Akashic panel.
      ...createSyncSettingRows(this.plugin).filter(({ name }) => name !== 'Sync'),
      this.mobileDownloadRow(),
    ];
  }

  private serviceUrlRow(): SettingRow {
    return {
      name: 'Service URL',
      desc: `Base URL of your knowledge service, e.g. ${CANDIDATE_SERVICE_URL}. Must use https:// unless it is localhost.`,
      aliases: ['server', 'address', 'endpoint', 'knowledge service'],
      render: (setting) => {
        // Both settings rendering paths render this first row once when the tab opens.
        void this.plugin.prepareSignIn();
        void this.plugin.checkInvitations().catch(() => undefined);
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

  private accountRow(): SettingRow {
    return {
      name: 'Account',
      desc: 'Sign in to use the knowledge service from this device.',
      aliases: ['sign in', 'sign out', 'user', 'profile'],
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
          setting.setDesc(accountDescription(state));
          updateButton(state);
        };
        render();
        return this.plugin.sessions.subscribe(render);
      },
    };
  }

  private signInCodeRow(): SettingRow {
    return {
      name: 'Enter sign-in code',
      desc: 'Use the one-time code shown in the browser when the link back to Obsidian does not open.',
      aliases: ['fallback code', 'authentication code'],
      render: (setting) => {
        setting.addButton((button) => button.setButtonText('Enter code').onClick(() => this.plugin.openSignInCodeModal()));
      },
    };
  }

  private devicesRow(): SettingRow {
    return {
      name: 'Signed-in devices',
      desc: 'View devices signed in to your account and sign out devices you no longer use.',
      aliases: ['sessions', 'sign out device'],
      render: (setting) => {
        setting.addButton((button) => button.setButtonText('Manage devices').onClick(() => this.plugin.openDevicesModal()));
      },
    };
  }

  private deviceNameRow(): SettingRow {
    return {
      name: 'Device name',
      desc: 'A name for this device, shown in your account’s signed-in device list.',
      aliases: ['computer name', 'phone name', 'tablet name'],
      render: (setting) => {
        setting.addText((text) =>
          text
            .setPlaceholder('My device')
            .setValue(this.plugin.settings.deviceName)
            .onChange(async (value) => {
              await this.plugin.updateSettings({ deviceName: value });
            }),
        );
      },
    };
  }

  private timeoutRow(): SettingRow {
    return {
      name: 'Timeout',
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
          .addButton((button) => button.setButtonText('Test connection').setCta()
            .onClick(() => void this.plugin.testConnection()))
          .addButton((button) => button.setButtonText('Cancel').onClick(() => this.plugin.connection.cancel()));
        const statusEl = setting.descEl.createDiv();
        const render = (): void => renderSnapshot(
          statusEl, this.plugin.connection.getSnapshot(), Date.now(),
        );
        render();
        return this.plugin.connection.subscribe(render);
      },
    };
  }

  private mobileDownloadRow(): SettingRow {
    return {
      name: 'Mobile download threshold',
      desc: 'Attachment size in MB above which downloads happen only when requested on mobile. Leave blank for the server default.',
      aliases: ['attachments', 'files', 'download size', 'phone', 'tablet'],
      render: (setting) => {
        const updateVisibility = (): void => {
          setting.settingEl.toggleClass(
            'akashic-hidden',
            this.plugin.getSyncSectionState().kind !== 'bound',
          );
        };
        setting.addText((text) => {
          const current = this.plugin.settings.mobileDownloadMb;
          return text
            .setPlaceholder('Server default')
            .setValue(current === null ? '' : String(current))
            .onChange(async (value) => {
              const trimmed = value.trim();
              if (trimmed === '') {
                await this.plugin.updateSettings({ mobileDownloadMb: null });
                return;
              }
              const parsed = Number(trimmed);
              if (Number.isFinite(parsed) && parsed >= 0) {
                await this.plugin.updateSettings({ mobileDownloadMb: parsed });
              }
            });
        });
        updateVisibility();
        return this.plugin.subscribeSyncUi(updateVisibility);
      },
    };
  }

}

function accountDescription(state: SessionState): string {
  if (state.kind === 'signed_in') {
    const email = state.user.email === null ? '' : ` (${state.user.email})`;
    return `Signed in as ${state.user.display_name}${email}.`;
  }
  if (state.kind === 'revoked') return 'This device session has been revoked. Sign in again.';
  return 'Not signed in.';
}
