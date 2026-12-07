import {
  Modal,
  Notice,
  Setting,
  type App,
  type ButtonComponent,
  type DropdownComponent,
  type TextComponent,
  type ToggleComponent,
} from 'obsidian';

import type { BindingPlan, BindingProgress } from '../sync/binding';
import type { OtherSyncSignal } from '../sync/otherSync';
import type { VaultInfo } from '../sync/contract';

export const SHARED_VAULT_EMPTY_REFUSAL =
  'A shared vault opens only in an empty Obsidian vault. Create a new vault for it.';
/** Ruling R28: an interrupted shared setup resumes only under the role it started with. */
export const SHARED_SETUP_ROLE_CHANGED =
  'Your role in this shared vault changed while setup was interrupted. ' +
  'Cancel setup in settings, then open the vault in a new empty Obsidian vault.';
const SHARED_REFUSALS: readonly string[] = [SHARED_VAULT_EMPTY_REFUSAL, SHARED_SETUP_ROLE_CHANGED];

export type BindTarget =
  | { kind: 'new'; name: string }
  | { kind: 'existing'; vault: VaultInfo };

export interface BindingPreview {
  target: BindTarget;
  plan: BindingPlan;
  localNotePaths: string[];
  /** Set by the Obsidian host for shared targets, including local-only excluded paths. */
  sharedVaultEmpty?: boolean;
  /** What keeps a shared target from starting (root entries of this vault), so the dialog can name it. */
  sharedVaultBlockers?: string[];
  /** Set by the host when this shared target cannot start at all (e.g. SHARED_SETUP_ROLE_CHANGED). */
  sharedRefusal?: string;
}

export interface BindingStartResult {
  connected: boolean;
}

export interface BindModalHost {
  readonly vaultName: string;
  loadBindingChoices(): Promise<{ warnings: OtherSyncSignal[]; vaults: VaultInfo[] }>;
  previewBinding(target: BindTarget): Promise<BindingPreview>;
  startBinding(
    preview: BindingPreview,
    backup: boolean,
    onProgress: (progress: BindingProgress) => void,
  ): Promise<BindingStartResult>;
}

export class BindModal extends Modal {
  private generation = 0;
  private applying = false;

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
    let vaultDropdown: DropdownComponent | null = null;
    new Setting(this.contentEl)
      .setName('Server vault')
      .setDesc('Create a server vault or connect this device to one you already use.')
      .addDropdown((dropdown) => {
        vaultDropdown = dropdown;
        dropdown.addOption('new', 'New server vault');
        for (const vault of vaults.filter(({ role }) => role === 'owner')) {
          dropdown.addOption(vault.id, vault.name);
        }
        for (const vault of vaults.filter(({ role }) => role !== 'owner')) {
          dropdown.addOption(vault.id, sharedVaultLabel(vault));
        }
        return dropdown.setValue(selection).onChange((value) => {
          if (this.applying) return;
          selection = value;
          nameSetting?.settingEl.toggleClass('akashic-hidden', selection !== 'new');
          const shared = vaults.some(({ id, role }) => id === selection && role !== 'owner');
          backup = !shared;
          backupToggle?.setValue(backup);
          backupSetting?.settingEl.toggleClass('akashic-hidden', shared);
          void refreshPreview();
        });
      });
    const sharedVaults = vaults.filter(({ role }) => role !== 'owner');
    if (sharedVaults.length > 0) {
      new Setting(this.contentEl)
        .setName('Shared with you')
        .setDesc(sharedVaults.map(sharedVaultLabel).join('; '));
    }
    let nameInput: TextComponent | null = null;
    nameSetting = new Setting(this.contentEl)
      .setName('Server vault name')
      .setDesc('The name shown for this vault on the sync server.')
      .addText((text) => {
        nameInput = text;
        return text.setValue(newName).onChange((value) => {
          if (this.applying) return;
          newName = value;
          void refreshPreview();
        });
      });
    const summaryEl = this.contentEl.createDiv({ cls: 'akashic-sync-summary' });
    let backupToggle: ToggleComponent | null = null;
    let backupSetting: Setting | null = null;
    backupSetting = new Setting(this.contentEl)
      .setName('Save a zip backup of my notes first')
      .setDesc('The backup is saved inside this Obsidian vault before any sync changes are applied.')
      .addToggle((toggle) => {
        backupToggle = toggle;
        return toggle.setValue(true).onChange((value) => {
          if (this.applying) return;
          backup = value;
        });
      });
    const progressEl = this.contentEl.createDiv({ cls: 'akashic-sync-progress' });
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error' });
    let startButton: ButtonComponent | null = null;
    const setControlsDisabled = (disabled: boolean): void => {
      vaultDropdown?.setDisabled(disabled);
      nameInput?.setDisabled(disabled);
      backupToggle?.setDisabled(disabled);
      startButton?.setDisabled(disabled);
    };
    new Setting(this.contentEl)
      .setName('Start sync')
      .setDesc('Apply this plan and keep notes synchronized on this device.')
      .addButton((button) => {
        startButton = button;
        return button.setButtonText('Start sync').setCta().setDisabled(true).onClick(async () => {
          if (this.applying || preview === null || generation !== this.generation) return;
          this.applying = true;
          setControlsDisabled(true);
          errorEl.setText('');
          progressEl.setText('Starting sync…');
          try {
            const result = await this.host.startBinding(preview, backup, (progress) => {
              if (generation !== this.generation) return;
              progressEl.setText(progressText(progress));
            });
            if (generation === this.generation) {
              if (!result.connected) {
                new Notice('Sync is set up but could not connect yet. It will keep trying.');
              }
              this.close();
            }
          } catch (error) {
            if (generation !== this.generation) return;
            this.applying = false;
            errorEl.setText(
              error instanceof Error && SHARED_REFUSALS.includes(error.message)
                ? error.message
                : 'Could not start sync. Your notes are still on this device. Try again.',
            );
            setControlsDisabled(false);
            button.setDisabled(preview === null);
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
      if (this.applying) return;
      const requested = ++previewGeneration;
      const selected = target();
      preview = null;
      summaryEl.setText(selected === null ? 'Enter a server vault name.' : 'Comparing notes…');
      startButton?.setDisabled(true);
      if (selected === null) return;
      try {
        const next = await this.host.previewBinding(selected);
        if (generation !== this.generation || requested !== previewGeneration || this.applying) return;
        if (next.sharedRefusal !== undefined) {
          summaryEl.setText(next.sharedRefusal);
          return;
        }
        if (
          next.target.kind === 'existing' && next.target.vault.role !== 'owner' &&
          (next.sharedVaultEmpty === false || next.plan.reservedLocalPaths.length > 0)
        ) {
          const blockers = [...(next.sharedVaultBlockers ?? []), ...next.plan.reservedLocalPaths];
          summaryEl.setText(blockers.length === 0 ? SHARED_VAULT_EMPTY_REFUSAL
            : `${SHARED_VAULT_EMPTY_REFUSAL} Still here: ${[...new Set(blockers)].join(', ')}. Move or delete it, or use a new vault.`);
          return;
        }
        preview = next;
        summaryEl.setText(planSummary(next.plan));
        startButton?.setDisabled(false);
      } catch {
        if (generation !== this.generation || requested !== previewGeneration || this.applying) return;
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

function sharedVaultLabel(vault: VaultInfo): string {
  return `${vault.name} — shared by ${vault.ownerName} · you are ${vault.role}`;
}

function planSummary(plan: BindingPlan): string {
  return [
    `${plan.identical.length} identical`,
    `${plan.differ.length} differ`,
    `${plan.localOnly.length} only on this device`,
    `${plan.serverOnly.length} only on the server`,
    `${plan.notSynced.length} not synced`,
    `${plan.attachments} attachments (matched after binding)`,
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
