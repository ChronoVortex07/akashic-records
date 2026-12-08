import { Modal, Setting, type App } from 'obsidian';

import type {
  FileVersionInfo,
  FileVersionsResponse,
  RestoreFileResponse,
  RestoreVersionResponse,
  VersionInfo,
  VersionsResponse,
  VersionTextResponse,
} from '../sync/contract';
import { confirmAction, type ConfirmAction } from './ConfirmModal';
import { formatBytes } from './format';

export interface HistoryApi {
  listVersions(nodeId: string): Promise<VersionsResponse>;
  getVersion(nodeId: string, versionId: string): Promise<VersionTextResponse>;
  restoreVersion(nodeId: string, versionId: string): Promise<RestoreVersionResponse>;
  listFileVersions?(nodeId: string): Promise<FileVersionsResponse>;
  restoreFileVersion?(nodeId: string, versionId: string): Promise<RestoreFileResponse>;
}

/** Shown in place of restore actions when the binding's role cannot write (spec §4.1). */
export const VERSION_RESTORE_NEEDS_EDIT = 'Restoring a version needs edit access.';

export class HistoryModal extends Modal {
  private generation = 0;
  private readonly confirm: ConfirmAction;
  private readonly context: { rootId: string; generation: number };

  constructor(
    app: App,
    private readonly api: HistoryApi,
    private readonly nodeId: string,
    confirm?: ConfirmAction,
    private readonly isCurrent: () => boolean = () => true,
    private readonly mode: 'note' | 'file' = 'note',
    /** Every role may read history; restoring a version needs `WRITE` (editor and above). */
    private readonly canRestore: () => boolean = () => true,
    context: { rootId: string; generation: number } = { rootId: '', generation: 0 },
    private readonly isContextCurrent: (
      context: { rootId: string; generation: number },
    ) => boolean = () => true,
  ) {
    super(app);
    this.confirm = confirm ?? ((message) => confirmAction(this.app, message));
    this.context = { ...context };
  }

  override onOpen(): void {
    const generation = ++this.generation;
    this.setTitle('Version history');
    this.contentEl.setText('Loading versions…');
    void this.load(generation);
  }

  override onClose(): void {
    this.generation++;
    this.contentEl.empty();
  }

  private async load(generation: number): Promise<void> {
    if (!this.contextCurrent()) return;
    try {
      if (this.mode === 'file') {
        if (this.api.listFileVersions === undefined) throw new Error('File history is unavailable');
        const response = await this.api.listFileVersions(this.nodeId);
        if (generation !== this.generation || !this.contextCurrent()) return;
        this.renderFileVersions([...response.versions].sort(newestFileFirst), generation);
        return;
      }
      const response = await this.api.listVersions(this.nodeId);
      if (generation !== this.generation || !this.contextCurrent()) return;
      this.renderVersions([...response.versions].sort(newestFirst), generation);
    } catch {
      if (generation === this.generation && this.contextCurrent()) {
        this.showError('Could not load version history. Try again.');
      }
    }
  }

  private renderFileVersions(versions: FileVersionInfo[], generation: number): void {
    this.contentEl.empty();
    if (versions.length === 0) {
      this.contentEl.createEl('p', { text: 'No earlier versions are available.' });
      return;
    }
    const restorable = this.canRestore();
    if (!restorable) this.contentEl.createEl('p', { text: VERSION_RESTORE_NEEDS_EDIT });
    for (const version of versions) {
      const setting = new Setting(this.contentEl)
        .setName([
          formatTime(version.created_at),
          version.device_name ?? 'Unknown device',
          formatBytes(version.size),
          fileReasonLabel(version.reason),
        ].join(' · '));
      if (!restorable) continue;
      setting.addButton((button) => button.setButtonText('Restore').onClick(async () => {
        if (generation !== this.generation) return;
        if (!await this.confirm("The current file is kept in the file's history first.")) return;
        if (generation !== this.generation) return;
        if (!this.canRestore()) {
          setting.setDesc(VERSION_RESTORE_NEEDS_EDIT);
          return;
        }
        if (!this.isCurrent() || !this.contextCurrent()) {
          setting.setDesc('Sync changed. Open version history again.');
          return;
        }
        if (this.api.restoreFileVersion === undefined) {
          setting.setDesc('Could not restore this version. Try again.');
          return;
        }
        button.setDisabled(true);
        try {
          await this.api.restoreFileVersion(this.nodeId, version.id);
          if (generation === this.generation && this.contextCurrent()) this.close();
        } catch {
          if (generation === this.generation && this.contextCurrent()) {
            setting.setDesc('Could not restore this version. Try again.');
            button.setDisabled(false);
          }
        }
      }));
    }
  }

  private renderVersions(versions: VersionInfo[], generation: number): void {
    this.contentEl.empty();
    if (versions.length === 0) {
      this.contentEl.createEl('p', { text: 'No earlier versions are available.' });
      return;
    }

    let selected: VersionInfo | null = null;
    let setPreview = (_text: string): void => undefined;
    let setRestoreDisabled = (_disabled: boolean): void => undefined;
    let previewSetting: Setting;
    for (const version of versions) {
      new Setting(this.contentEl)
        .setName(formatTime(version.created_at))
        .setDesc(versionDescription(version))
        .addButton((button) => button.setButtonText('View').onClick(async () => {
          selected = version;
          setRestoreDisabled(true);
          previewSetting.setDesc('Loading version text…');
          try {
            const response = await this.api.getVersion(this.nodeId, version.id);
            if (generation !== this.generation || selected !== version || !this.contextCurrent()) return;
            setPreview(response.text);
            previewSetting.setDesc(`${reasonLabel(version.reason)} · ${authorLabel(version)}`);
            setRestoreDisabled(false);
          } catch {
            if (generation === this.generation && selected === version && this.contextCurrent()) {
              previewSetting.setDesc('Could not load this version. Try again.');
            }
          }
        }));
    }
    const restorable = this.canRestore();
    if (!restorable) this.contentEl.createEl('p', { text: VERSION_RESTORE_NEEDS_EDIT });
    previewSetting = new Setting(this.contentEl)
      .setName('Selected version');
    previewSetting.addTextArea((text) => {
      text.inputEl.readOnly = true;
      text.inputEl.addClass('akashic-history-preview');
      setPreview = (value) => text.setValue(value);
      return text;
    });
    if (!restorable) return;
    previewSetting.addButton((button) => {
      setRestoreDisabled = (disabled) => button.setDisabled(disabled);
      return button.setButtonText('Restore this version').setDisabled(true).onClick(async () => {
        const version = selected;
        if (version === null || generation !== this.generation) return;
        if (!await this.confirm('The current text is kept as a version first.')) return;
        if (generation !== this.generation) return;
        if (!this.canRestore()) {
          previewSetting.setDesc(VERSION_RESTORE_NEEDS_EDIT);
          return;
        }
        if (!this.isCurrent() || !this.contextCurrent()) {
          previewSetting.setDesc('Sync changed. Open version history again.');
          return;
        }
        button.setDisabled(true);
        try {
          await this.api.restoreVersion(this.nodeId, version.id);
          if (generation === this.generation && this.contextCurrent()) this.close();
        } catch {
          if (generation === this.generation && this.contextCurrent()) {
            previewSetting.setDesc('Could not restore this version. Try again.');
            button.setDisabled(false);
          }
        }
      });
    });
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }

  private contextCurrent(): boolean {
    return this.isContextCurrent(this.context);
  }
}

function newestFirst(left: VersionInfo, right: VersionInfo): number {
  return Date.parse(right.created_at) - Date.parse(left.created_at);
}

function newestFileFirst(left: FileVersionInfo, right: FileVersionInfo): number {
  return Date.parse(right.created_at) - Date.parse(left.created_at);
}

function formatTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function versionDescription(version: VersionInfo): string {
  return `${reasonLabel(version.reason)} · ${authorLabel(version)}`;
}

function authorLabel(version: VersionInfo): string {
  return version.author_display_name ?? 'Unknown author';
}

function reasonLabel(reason: VersionInfo['reason']): string {
  const labels: Record<VersionInfo['reason'], string> = {
    idle: 'Idle',
    interval: 'Interval',
    'before-restore': 'Before restore',
    restored: 'Restored',
  };
  return labels[reason];
}

function fileReasonLabel(reason: FileVersionInfo['reason']): string {
  return reason === 'upload' ? 'Upload' : 'Restored';
}
