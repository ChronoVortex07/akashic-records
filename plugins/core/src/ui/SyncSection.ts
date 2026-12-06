import { Notice, Setting } from 'obsidian';

import type { Invitation, VaultInfo } from '../sync/contract';
import type { SyncStatus } from '../sync/engine';
import { isSharedBinding, type Binding } from '../sync/store';
import { formatBytes } from './format';

export type SyncSectionState =
  | { kind: 'signed-out' }
  | { kind: 'unbound' }
  | { kind: 'pending'; binding: Binding }
  | { kind: 'bound'; binding: Binding; status: SyncStatus };

export interface NotSyncedFile {
  path: string;
  reason: string;
}

export interface SyncSectionHost {
  getSyncSectionState(): SyncSectionState;
  subscribeSyncUi(listener: () => void): () => void;
  openBindModal(): void;
  turnOffSync(): Promise<void>;
  cancelSyncSetup(): Promise<void>;
  getNotSyncedFiles(): Promise<NotSyncedFile[]>;
  downloadAllFiles(): Promise<void>;
  openShareModal(): void;
  leaveSharedVault(): Promise<void>;
  getInvitations(): readonly Invitation[];
  checkInvitations(): Promise<void>;
  acceptInvitation(id: string): Promise<VaultInfo>;
  declineInvitation(id: string): Promise<void>;
  subscribeInvitations(listener: () => void): () => void;
}

export interface SyncSettingRow {
  name: string;
  desc: string;
  aliases: string[];
  render(setting: Setting): (() => void) | void;
}

export function createSyncSettingRows(host: SyncSectionHost): SyncSettingRow[] {
  return [
    createSyncSettingRow(host),
    createPeopleRow(host),
    createInvitationsRow(host),
    createStorageRow(host),
    createAttachmentsRow(host),
    createNotSyncedRow(host),
    createNotesNeedingAttentionRow(host),
  ];
}

export function createSyncSettingRow(host: SyncSectionHost): SyncSettingRow {
  return {
    name: 'Sync',
    desc: 'Turn on note sync for this vault and see its current status.',
    aliases: ['notes', 'vault', 'turn on sync', 'turn off sync'],
    render: (setting) => {
      let action = (): void => undefined;
      let updateButton = (_label: string, _hidden: boolean): void => undefined;
      let updateLeave = (_hidden: boolean): void => undefined;
      setting.addButton((button) => {
        updateButton = (label, hidden) => {
          button.setButtonText(label);
          button.buttonEl.toggleClass('akashic-hidden', hidden);
        };
        return button.onClick(() => action());
      });
      setting.addButton((button) => {
        updateLeave = (hidden) => button.buttonEl.toggleClass('akashic-hidden', hidden);
        return button.setButtonText('Leave').setWarning().onClick(() => void host.leaveSharedVault());
      });

      const render = (): void => {
        const state = host.getSyncSectionState();
        if (state.kind === 'signed-out') {
          setting.setDesc('Sign in to turn on sync.');
          updateButton('Turn on sync…', true);
          updateLeave(true);
          action = () => undefined;
          return;
        }
        if (state.kind === 'unbound') {
          setting.setDesc('Notes are not synced on this device.');
          updateButton('Turn on sync…', false);
          updateLeave(true);
          action = () => host.openBindModal();
          return;
        }
        if (state.kind === 'pending') {
          setting.setDesc(`Setup for ${state.binding.vaultName} did not finish.`);
          updateButton('Cancel setup', false);
          updateLeave(true);
          action = () => void host.cancelSyncSetup();
          return;
        }
        const shared = isSharedBinding(state.binding);
        setting.setDesc(shared
          ? `${state.binding.vaultName} — shared by ${state.binding.ownerName ?? 'the owner'} · you are ${state.binding.role}`
          : `Synced with ${state.binding.vaultName}`);
        setting.descEl.createDiv({ cls: 'akashic-sync-status', text: syncStatusText(state.status) });
        updateButton('Turn off sync', false);
        updateLeave(!shared);
        action = () => void host.turnOffSync();
      };

      render();
      return host.subscribeSyncUi(render);
    },
  };
}

function createPeopleRow(host: SyncSectionHost): SyncSettingRow {
  const desc = 'Invite people and manage who can use this vault.';
  return {
    name: 'People with access',
    desc,
    aliases: ['share', 'invite', 'roles', 'remove access'],
    render: (setting) => {
      setting.addButton((button) => button.setButtonText('Manage access').onClick(() => host.openShareModal()));
      const render = (): void => {
        const state = host.getSyncSectionState();
        const visible = state.kind === 'bound'
          && (state.binding.role === undefined || state.binding.role === 'owner' || state.binding.role === 'manager');
        setting.settingEl.toggleClass('akashic-hidden', !visible);
        setting.setDesc(desc);
      };
      render();
      return host.subscribeSyncUi(render);
    },
  };
}

function createInvitationsRow(host: SyncSectionHost): SyncSettingRow {
  const accepted = new Map<string, VaultInfo>();
  const answered = new Set<string>();
  const desc = 'Accept or decline vaults that other people want to share with you.';
  return {
    name: 'Invitations',
    desc,
    aliases: ['shared with me', 'accept share', 'decline share'],
    render: (setting) => {
      let active = true;
      const render = (): void => {
        if (!active) return;
        const state = host.getSyncSectionState();
        const visible = state.kind !== 'signed-out';
        setting.settingEl.toggleClass('akashic-hidden', !visible);
        if (!visible) {
          accepted.clear();
          setting.setDesc(desc);
          return;
        }
        const invitations = host.getInvitations();
        const currentIds = new Set(invitations.map((invitation) => invitation.id));
        for (const id of answered) {
          if (!currentIds.has(id)) answered.delete(id);
        }
        setting.setDesc(invitations.length === 0 && accepted.size === 0 ? 'No invitations.' : desc);
        for (const vault of accepted.values()) {
          new Setting(setting.descEl)
            .setName(`${vault.name} accepted`)
            .setDesc('A shared vault opens only in an empty Obsidian vault. Create a new vault for it.');
        }
        for (const invitation of invitations) {
          if (answered.has(invitation.id)) continue;
          const copy = `${invitation.fromName} wants to share ${invitation.vaultName} with you as ${invitation.role}`;
          const row = new Setting(setting.descEl).setName(copy).setDesc('Choose whether to accept this invitation.');
          row.addButton((button) => button.setButtonText('Accept').setCta().onClick(async () => {
            button.setDisabled(true);
            let vault: VaultInfo;
            try {
              vault = await host.acceptInvitation(invitation.id);
            } catch {
              if (active) new Notice('The invitation could not be accepted. Try again.');
              button.setDisabled(false);
              return;
            }
            if (!active) return;
            answered.add(invitation.id);
            accepted.set(invitation.id, vault);
            render();
            try {
              await host.checkInvitations();
            } catch {
              if (active) {
                new Notice('The invitation was accepted, but the invitations list could not be refreshed. Try again.');
              }
              return;
            }
            render();
          }));
          row.addButton((button) => button.setButtonText('Decline').setWarning().onClick(async () => {
            button.setDisabled(true);
            try {
              await host.declineInvitation(invitation.id);
            } catch {
              if (active) new Notice('The invitation could not be declined. Try again.');
              button.setDisabled(false);
              return;
            }
            if (!active) return;
            answered.add(invitation.id);
            render();
            try {
              await host.checkInvitations();
            } catch {
              if (active) {
                new Notice('The invitation was declined, but the invitations list could not be refreshed. Try again.');
              }
              return;
            }
            render();
          }));
        }
      };
      render();
      const offSync = host.subscribeSyncUi(render);
      const offInvitations = host.subscribeInvitations(render);
      return () => {
        active = false;
        offSync();
        offInvitations();
      };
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

function createStorageRow(host: SyncSectionHost): SyncSettingRow {
  const desc = 'Storage used by synced notes and attachments.';
  return boundRow(host, {
    name: 'Storage',
    desc,
    aliases: ['quota', 'usage', 'full'],
    renderBound: (setting, status) => {
      const storage = status.files.storage;
      setting.setDesc(storage === null
        ? 'Storage use is unavailable.'
        : `${formatBytes(storage.usedBytes)} of ${formatBytes(storage.quotaBytes)} used`);
      const blocked = status.files.quotaBlocked;
      if (blocked !== null) {
        const owner = blocked.owner === 'you' ? 'your' : `${blocked.owner}'s`;
        setting.descEl.createDiv({
          cls: 'akashic-sync-setting-line',
          text: `Last quota refusal: ${blocked.path} was not uploaded because ${owner} storage is full.`,
        });
      }
    },
  });
}

function createAttachmentsRow(host: SyncSectionHost): SyncSettingRow {
  const desc = 'Attachment transfers and files waiting to be downloaded.';
  return {
    name: 'Attachments',
    desc,
    aliases: ['files', 'transfers', 'not downloaded', 'download all'],
    render: (setting) => {
      let busy = false;
      let updateButton = (_disabled: boolean): void => undefined;
      const render = (): void => {
        const state = host.getSyncSectionState();
        const bound = state.kind === 'bound';
        setting.settingEl.toggleClass('akashic-hidden', !bound);
        if (!bound) {
          setting.setDesc(desc);
          updateButton(true);
          return;
        }
        const active = state.status.files.transfer === null ? 0 : 1;
        const transferring = active + state.status.files.queued;
        const notDownloaded = state.status.files.placeholders.length;
        setting.setDesc(`${transferring} transferring · ${notDownloaded} not downloaded`);
        if (state.status.filesSummary !== null) {
          setting.descEl.createDiv({ cls: 'akashic-sync-setting-line', text: state.status.filesSummary });
        }
        updateButton(busy || notDownloaded === 0);
      };
      setting.addButton((button) => {
        updateButton = (disabled) => button.setDisabled(disabled);
        return button.setButtonText('Download all').onClick(async () => {
          busy = true;
          render();
          try {
            await host.downloadAllFiles();
          } catch {
            new Notice('The attachments could not be downloaded. Try again from settings.');
          } finally {
            busy = false;
            render();
          }
        });
      });
      render();
      return host.subscribeSyncUi(render);
    },
  };
}

function createNotSyncedRow(host: SyncSectionHost): SyncSettingRow {
  const desc = 'Files excluded from sync, with the reason for each file.';
  return {
    name: 'Not synced',
    desc,
    aliases: ['invalid name', 'duplicate name', 'too large', 'excluded'],
    render: (setting) => {
      let generation = 0;
      const render = (): void => {
        const current = ++generation;
        const state = host.getSyncSectionState();
        const bound = state.kind === 'bound';
        setting.settingEl.toggleClass('akashic-hidden', !bound);
        if (!bound) {
          setting.setDesc(desc);
          return;
        }
        setting.setDesc('Loading the not-synced file list…');
        void host.getNotSyncedFiles().then((files) => {
          if (current !== generation) return;
          if (files.length === 0) {
            setting.setDesc('All supported files are synced.');
            return;
          }
          setting.setDesc('Files that are not synced:');
          for (const file of files) addListItem(setting, file.path, file.reason);
        }).catch(() => {
          if (current === generation) setting.setDesc('The not-synced file list is unavailable.');
        });
      };
      render();
      const unsubscribe = host.subscribeSyncUi(render);
      return () => {
        generation++;
        unsubscribe();
      };
    },
  };
}

function createNotesNeedingAttentionRow(host: SyncSectionHost): SyncSettingRow {
  const desc = 'Notes with sync errors that need action on this device.';
  return boundRow(host, {
    name: 'Notes needing attention',
    desc,
    aliases: ['document failures', 'errors', 'revoked'],
    renderBound: (setting, status) => {
      if (status.documentFailures.length === 0) {
        setting.setDesc('No notes need attention.');
        return;
      }
      setting.setDesc('Notes with sync errors:');
      for (const failure of status.documentFailures) {
        const kind = failure.kind.charAt(0).toUpperCase() + failure.kind.slice(1);
        addListItem(setting, failure.path, `${kind}: ${failure.error}`);
      }
    },
  });
}

function boundRow(
  host: SyncSectionHost,
  definition: Omit<SyncSettingRow, 'render'> & {
    renderBound(setting: Setting, status: SyncStatus): void;
  },
): SyncSettingRow {
  return {
    name: definition.name,
    desc: definition.desc,
    aliases: definition.aliases,
    render: (setting) => {
      const render = (): void => {
        const state = host.getSyncSectionState();
        const bound = state.kind === 'bound';
        setting.settingEl.toggleClass('akashic-hidden', !bound);
        if (bound) definition.renderBound(setting, state.status);
        else setting.setDesc(definition.desc);
      };
      render();
      return host.subscribeSyncUi(render);
    },
  };
}

function addListItem(setting: Setting, name: string, reason: string): void {
  const item = setting.descEl.createDiv({ cls: 'akashic-sync-setting-item' });
  item.createSpan({ cls: 'akashic-sync-setting-path', text: name });
  item.createSpan({ cls: 'akashic-sync-setting-reason', text: reason });
}
