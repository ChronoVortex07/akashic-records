import { type Setting } from 'obsidian';

import type { SyncStatus } from '../sync/engine';
import type { Binding } from '../sync/store';

export type SyncSectionState =
  | { kind: 'signed-out' }
  | { kind: 'unbound' }
  | { kind: 'pending'; binding: Binding }
  | { kind: 'bound'; binding: Binding; status: SyncStatus };

export interface SyncSectionHost {
  getSyncSectionState(): SyncSectionState;
  subscribeSyncUi(listener: () => void): () => void;
  openBindModal(): void;
  turnOffSync(): Promise<void>;
  cancelSyncSetup(): Promise<void>;
}

export interface SyncSettingRow {
  name: string;
  desc: string;
  aliases: string[];
  render(setting: Setting): (() => void) | void;
}

export function createSyncSettingRow(host: SyncSectionHost): SyncSettingRow {
  return {
    name: 'Sync',
    desc: 'Turn on note sync for this vault and see its current status.',
    aliases: ['notes', 'vault', 'turn on sync', 'turn off sync'],
    render: (setting) => {
      let action = (): void => undefined;
      let updateButton = (_label: string, _hidden: boolean): void => undefined;
      setting.addButton((button) => {
        updateButton = (label, hidden) => {
          button.setButtonText(label);
          button.buttonEl.toggleClass('akashic-hidden', hidden);
        };
        return button.onClick(() => action());
      });

      const render = (): void => {
        const state = host.getSyncSectionState();
        if (state.kind === 'signed-out') {
          setting.setDesc('Sign in to turn on sync.');
          updateButton('Turn on sync…', true);
          action = () => undefined;
          return;
        }
        if (state.kind === 'unbound') {
          setting.setDesc('Notes are not synced on this device.');
          updateButton('Turn on sync…', false);
          action = () => host.openBindModal();
          return;
        }
        if (state.kind === 'pending') {
          setting.setDesc(`Setup for ${state.binding.vaultName} did not finish.`);
          updateButton('Cancel setup', false);
          action = () => void host.cancelSyncSetup();
          return;
        }
        setting.setDesc(`Synced with ${state.binding.vaultName}`);
        setting.descEl.createDiv({ cls: 'akashic-sync-status', text: syncStatusText(state.status) });
        updateButton('Turn off sync', false);
        action = () => void host.turnOffSync();
      };

      render();
      return host.subscribeSyncUi(render);
    },
  };
}

export function syncStatusText(status: SyncStatus): string {
  const state = status.state.charAt(0).toUpperCase() + status.state.slice(1).replace('-', ' ');
  const queued = `State: ${state}. Queued operations: ${status.queued}. ` +
    `Pending document updates: ${status.pendingDocumentUpdates}. ` +
    `Document failures: ${status.documentFailures.length}.`;
  return status.lastError === undefined ? queued : `${queued} Last error: ${status.lastError}`;
}
