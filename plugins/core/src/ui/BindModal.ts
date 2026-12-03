import { Modal, Setting, type App, type ButtonComponent } from 'obsidian';

import type { BindingPlan, BindingProgress } from '../sync/binding';
import type { OtherSyncSignal } from '../sync/otherSync';
import type { VaultInfo } from '../sync/contract';

export type BindTarget =
  | { kind: 'new'; name: string }
  | { kind: 'existing'; vault: VaultInfo };

export interface BindingPreview {
  target: BindTarget;
  plan: BindingPlan;
  localNotePaths: string[];
}

export interface BindModalHost {
  readonly vaultName: string;
  loadBindingChoices(): Promise<{ warnings: OtherSyncSignal[]; vaults: VaultInfo[] }>;
  previewBinding(target: BindTarget): Promise<BindingPreview>;
  startBinding(
    preview: BindingPreview,
    backup: boolean,
    onProgress: (progress: BindingProgress) => void,
  ): Promise<void>;
}

export class BindModal extends Modal {
  private generation = 0;

  constructor(app: App, private readonly host: BindModalHost) {
    super(app);
  }

  override onOpen(): void {
    const generation = ++this.generation;
    this.setTitle('Turn on sync');
    this.contentEl.setText('Checking this vault…');
    void this.load(generation);
  }

  override onClose(): void {
    this.generation++;
    this.contentEl.empty();
  }

  private async load(generation: number): Promise<void> {
    try {
      const choices = await this.host.loadBindingChoices();
      if (generation !== this.generation) return;
      await this.renderChoices(choices.warnings, choices.vaults, generation);
    } catch {
      if (generation === this.generation) this.showError('Could not prepare sync. Try again.');
    }
  }

  private async renderChoices(
    warnings: OtherSyncSignal[],
    vaults: VaultInfo[],
    generation: number,
  ): Promise<void> {
    this.contentEl.empty();
    for (const warning of warnings) {
      this.contentEl.createDiv({
        cls: 'akashic-sync-warning',
        text: `Another sync seems to be active in this vault (${signalLabel(warning)}). Turn it off before using Akashic sync, or files may be duplicated.`,
      });
    }

    let selection = 'new';
    let newName = this.host.vaultName;
    let backup = true;
    let preview: BindingPreview | null = null;
    let previewGeneration = 0;

    let nameSetting: Setting | null = null;
    new Setting(this.contentEl)
      .setName('Server vault')
      .setDesc('Create a server vault or connect this device to one you already use.')
      .addDropdown((dropdown) => {
        dropdown.addOption('new', 'New server vault');
        for (const vault of vaults) dropdown.addOption(vault.id, vault.name);
        return dropdown.setValue(selection).onChange((value) => {
          selection = value;
          nameSetting?.settingEl.toggleClass('akashic-hidden', selection !== 'new');
          void refreshPreview();
        });
      });
    nameSetting = new Setting(this.contentEl)
      .setName('Server vault name')
      .setDesc('The name shown for this vault on the sync server.')
      .addText((text) => text.setValue(newName).onChange((value) => {
        newName = value;
        void refreshPreview();
      }));
    const summaryEl = this.contentEl.createDiv({ cls: 'akashic-sync-summary' });
    new Setting(this.contentEl)
      .setName('Save a zip backup of my notes first')
      .setDesc('The backup is saved inside this Obsidian vault before any sync changes are applied.')
      .addToggle((toggle) => toggle.setValue(true).onChange((value) => {
        backup = value;
      }));
    const progressEl = this.contentEl.createDiv({ cls: 'akashic-sync-progress' });
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error' });
    let startButton: ButtonComponent | null = null;
    new Setting(this.contentEl)
      .setName('Start sync')
      .setDesc('Apply this plan and keep notes synchronized on this device.')
      .addButton((button) => {
        startButton = button;
        return button.setButtonText('Start sync').setCta().setDisabled(true).onClick(async () => {
          if (preview === null || generation !== this.generation) return;
          button.setDisabled(true);
          errorEl.setText('');
          progressEl.setText('Starting sync…');
          try {
            await this.host.startBinding(preview, backup, (progress) => {
              if (generation !== this.generation) return;
              progressEl.setText(progressText(progress));
            });
            if (generation === this.generation) this.close();
          } catch {
            if (generation !== this.generation) return;
            errorEl.setText('Could not start sync. Your notes are still on this device. Try again.');
            button.setDisabled(false);
          }
        });
      });

    const target = (): BindTarget | null => {
      if (selection === 'new') {
        const name = newName.trim();
        return name === '' ? null : { kind: 'new', name };
      }
      const vault = vaults.find(({ id }) => id === selection);
      return vault === undefined ? null : { kind: 'existing', vault };
    };
    const refreshPreview = async (): Promise<void> => {
      const requested = ++previewGeneration;
      const selected = target();
      preview = null;
      summaryEl.setText(selected === null ? 'Enter a server vault name.' : 'Comparing notes…');
      startButton?.setDisabled(true);
      if (selected === null) return;
      try {
        const next = await this.host.previewBinding(selected);
        if (generation !== this.generation || requested !== previewGeneration) return;
        preview = next;
        summaryEl.setText(planSummary(next.plan));
        startButton?.setDisabled(false);
      } catch {
        if (generation !== this.generation || requested !== previewGeneration) return;
        summaryEl.setText('Could not compare notes. Try another server vault.');
      }
    };
    await refreshPreview();
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }
}

function planSummary(plan: BindingPlan): string {
  return [
    `${plan.identical.length} identical`,
    `${plan.differ.length} differ`,
    `${plan.localOnly.length} only on this device`,
    `${plan.serverOnly.length} only on the server`,
    `${plan.notSynced.length} not synced`,
  ].join(', ');
}

function progressText(progress: BindingProgress): string {
  return `Applying ${progress.phase}: ${progress.done} of ${progress.total}.`;
}

function signalLabel(signal: OtherSyncSignal): string {
  const labels: Record<OtherSyncSignal['kind'], string> = {
    'obsidian-sync': 'Obsidian Sync',
    'remotely-save': 'Remotely Save',
    'obsidian-livesync': 'Obsidian LiveSync',
    syncthing: 'Syncthing',
    dropbox: 'Dropbox',
    'icloud-placeholder': 'iCloud placeholder',
    'conflict-copy': 'conflict copy',
    unreadable: 'unreadable sync configuration',
  };
  return labels[signal.kind];
}
