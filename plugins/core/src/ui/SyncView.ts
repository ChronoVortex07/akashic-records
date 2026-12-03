import { ItemView, type WorkspaceLeaf } from 'obsidian';

import type { SyncSectionHost, SyncSectionState } from './SyncSection';

export const VIEW_TYPE_SYNC = 'akashic-records-sync';

export interface NotSyncedFile {
  path: string;
  reason: string;
}

export interface SyncViewHost extends Pick<SyncSectionHost, 'getSyncSectionState' | 'subscribeSyncUi'> {
  getNotSyncedFiles(): Promise<NotSyncedFile[]>;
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
    addRow(root, 'Last error', status?.lastError ?? 'None');
    const filesEl = root.createDiv({ cls: 'akashic-sync-files' });
    filesEl.createEl('h5', { text: 'Not synced' });
    const files = await this.host.getNotSyncedFiles();
    if (generation !== this.generation) return;
    if (files.length === 0) {
      filesEl.createEl('p', { text: 'All supported notes are synced.' });
      return;
    }
    for (const file of files) {
      const row = filesEl.createDiv({ cls: 'akashic-sync-file' });
      row.createSpan({ cls: 'akashic-sync-file-path', text: file.path });
      row.createSpan({ cls: 'akashic-sync-file-reason', text: file.reason });
    }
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
  return state.status.state.charAt(0).toUpperCase() + state.status.state.slice(1).replace('-', ' ');
}
