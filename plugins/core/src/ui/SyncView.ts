import { ItemView, Notice, Setting, type WorkspaceLeaf } from 'obsidian';

import type { SyncStatus } from '../sync/engine';
import type { SyncSectionHost, SyncSectionState } from './SyncSection';
import { formatBytes } from './format';

export const VIEW_TYPE_SYNC = 'akashic-records-sync';

export interface NotSyncedFile {
  path: string;
  reason: string;
}

export interface SyncViewHost extends Pick<SyncSectionHost, 'getSyncSectionState' | 'subscribeSyncUi'> {
  getNotSyncedFiles(): Promise<NotSyncedFile[]>;
  downloadFile(nodeId: string): Promise<void>;
  downloadAllFiles(): Promise<void>;
}

export class SyncView extends ItemView {
  private generation = 0;
  private unsubscribe: (() => void) | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly host: SyncViewHost) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_SYNC;
  }

  getDisplayText(): string {
    return 'Sync';
  }

  override getIcon(): string {
    return 'refresh-cw';
  }

  override async onOpen(): Promise<void> {
    this.unsubscribe = this.host.subscribeSyncUi(() => void this.render(++this.generation));
    await this.render(++this.generation);
  }

  override async onClose(): Promise<void> {
    this.generation++;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.contentEl.empty();
  }

  private async render(generation: number): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass('akashic-view');
    root.createEl('h4', { text: 'Sync' });
    const state = this.host.getSyncSectionState();
    const status = state.kind === 'bound' ? state.status : null;
    addRow(root, 'State', stateLabel(state));
    addRow(root, 'Queued operations', String(status?.queued ?? 0));
    addRow(root, 'Pending document updates', String(status?.pendingDocumentUpdates ?? 0));
    addRow(root, 'Document failures', String(status?.documentFailures.length ?? 0));
    addRow(root, 'Last error', status?.lastError ?? 'None');
    if (status !== null && status.documentFailures.length > 0) {
      const issues = root.createDiv({ cls: 'akashic-sync-document-failures' });
      issues.createEl('h5', { text: 'Notes needing attention' });
      for (const failure of status.documentFailures) {
        addRow(issues, failure.path, `${failure.kind}: ${failure.error}`);
      }
    }
    if (status?.filesSummary !== null && status?.filesSummary !== undefined) {
      root.createEl('p', { cls: 'akashic-sync-files-summary', text: status.filesSummary });
    }
    this.renderTransfers(root, status);
    this.renderNotDownloaded(root, status, generation);
    this.renderTooLarge(root, status);
    this.renderStorage(root, status);
    const filesEl = root.createDiv({ cls: 'akashic-sync-files' });
    filesEl.createEl('h5', { text: 'Not synced' });
    let files: NotSyncedFile[];
    try {
      files = await this.host.getNotSyncedFiles();
    } catch {
      if (generation !== this.generation) return;
      filesEl.createEl('p', { text: 'The not-synced file list is unavailable.' });
      return;
    }
    if (generation !== this.generation) return;
    const tooLarge = new Set(status?.files.tooLarge ?? []);
    files = files.filter((file) => !tooLarge.has(file.path));
    if (files.length === 0) {
      filesEl.createEl('p', { text: attachmentWorkPending(status) ? 'Attachments are waiting to sync.' : 'All supported files are synced.' });
      return;
    }
    for (const file of files) {
      const row = filesEl.createDiv({ cls: 'akashic-sync-file' });
      row.createSpan({ cls: 'akashic-sync-file-path', text: file.path });
      row.createSpan({ cls: 'akashic-sync-file-reason', text: file.reason });
    }
  }

  private renderTransfers(root: HTMLElement, status: SyncStatus | null): void {
    const section = root.createDiv({ cls: 'akashic-sync-transfers' });
    section.createEl('h5', { text: 'Transfers' });
    const queued = status?.files.queued ?? 0;
    if (queued > 0) section.createEl('p', { text: `${queued} attachment transfer${queued === 1 ? '' : 's'} queued.` });
    const blocked = status?.files.quotaBlocked;
    if (blocked) section.createEl('p', { text: blocked.owner === 'you'
      ? 'Your storage is full. Attachment uploads are waiting.'
      : `${blocked.owner}'s storage is full. Attachment uploads are waiting.` });
    const transfer = status?.files.transfer;
    if (transfer === null || transfer === undefined) {
      if (!attachmentWorkPending(status)) section.createEl('p', { text: 'No attachment transfers.' });
      return;
    }
    const direction = transfer.direction === 'up' ? 'Uploading' : 'Downloading';
    new Setting(section)
      .setName(fileName(transfer.path))
      .setDesc(`${direction} ${formatBytes(transfer.doneBytes)} of ${formatBytes(transfer.totalBytes)}`);
  }

  private renderNotDownloaded(root: HTMLElement, status: SyncStatus | null, generation: number): void {
    const section = root.createDiv({ cls: 'akashic-sync-not-downloaded' });
    const files = status?.files.notDownloaded ?? [];
    new Setting(section)
      .setName('Not downloaded')
      .addButton((button) => button.setButtonText('Download all').setDisabled(files.length === 0).onClick(async () => {
        button.setDisabled(true);
        try {
          await this.host.downloadAllFiles();
        } catch {
          new Notice('The file could not be downloaded. Try again from the Sync panel.');
        } finally {
          if (generation === this.generation) button.setDisabled(false);
        }
      }));
    if (files.length === 0) section.createEl('p', { text: 'All attachments are downloaded.' });
    for (const file of files) {
      new Setting(section)
        .setName(fileName(file.path))
        .setDesc(formatBytes(file.size))
        .addButton((button) => button.setButtonText('Download').onClick(async () => {
          button.setDisabled(true);
          try {
            await this.host.downloadFile(file.nodeId);
          } catch {
            new Notice('The file could not be downloaded. Try again from the Sync panel.');
          } finally {
            if (generation === this.generation) button.setDisabled(false);
          }
        }));
    }
  }

  private renderTooLarge(root: HTMLElement, status: SyncStatus | null): void {
    const section = root.createDiv({ cls: 'akashic-sync-too-large' });
    section.createEl('h5', { text: 'Too large to sync' });
    const files = status?.files.tooLarge ?? [];
    if (files.length === 0) section.createEl('p', { text: 'No files exceed the sync limit.' });
    for (const path of files) {
      new Setting(section)
        .setName(fileName(path))
        .setDesc(`over ${formatBytes(status?.files.maxFileBytes ?? 268_435_456)}`);
    }
  }

  private renderStorage(root: HTMLElement, status: SyncStatus | null): void {
    const section = root.createDiv({ cls: 'akashic-sync-storage' });
    section.createEl('h5', { text: 'Storage' });
    const storage = status?.files.storage;
    section.createEl('p', {
      text: storage === null || storage === undefined
        ? 'Storage use is unavailable.'
        : `${formatBytes(storage.usedBytes)} of ${formatBytes(storage.quotaBytes)} used`,
    });
  }
}

function addRow(root: HTMLElement, label: string, value: string): void {
  const row = root.createDiv({ cls: 'akashic-status-row' });
  row.createSpan({ cls: 'akashic-status-label', text: label });
  row.createSpan({ cls: 'akashic-status-value', text: value });
}

function stateLabel(state: SyncSectionState): string {
  if (state.kind === 'signed-out') return 'Signed out';
  if (state.kind === 'unbound') return 'Off';
  if (state.kind === 'pending') return 'Setup incomplete';
  return state.status.state.charAt(0).toUpperCase() + state.status.state.slice(1).replace('-', ' ');
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function attachmentWorkPending(status: SyncStatus | null): boolean {
  return status !== null && (status.files.queued > 0 || status.files.transfer !== null || status.files.quotaBlocked !== null);
}
