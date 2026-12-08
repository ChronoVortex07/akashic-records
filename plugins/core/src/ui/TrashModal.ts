import { newId } from '@akashic-records/sync-shared';
import { Modal, Setting, type App } from 'obsidian';

import type {
  ApplyOpsResponse,
  EmptyTrashResponse,
  OpStatus,
  TrashEntry,
  TrashResponse,
  TreeOp,
  VaultsResponse,
} from '../sync/contract';
import { confirmAction, type ConfirmAction } from './ConfirmModal';

export interface TrashApi {
  listVaults(options?: { includeShared: boolean }): Promise<VaultsResponse>;
  listTrash(vaultId: string): Promise<TrashResponse>;
  applyOps(vaultId: string, ops: TreeOp[]): Promise<ApplyOpsResponse>;
  emptyTrash(vaultId: string): Promise<EmptyTrashResponse>;
}

/** Shown in place of Restore when the caller's role cannot restore from trash (spec §4.1). */
export const TRASH_RESTORE_NEEDS_MANAGER = 'Restoring from trash needs manager access.';

export class TrashModal extends Modal {
  private generation = 0;
  private readonly confirm: ConfirmAction;
  private readonly context: { rootId: string; generation: number };

  constructor(
    app: App,
    private readonly api: TrashApi,
    rootId: string,
    confirm?: ConfirmAction,
    private readonly isCurrent: () => boolean = () => true,
    generation = 0,
    private readonly isContextCurrent: (
      context: { rootId: string; generation: number },
    ) => boolean = () => true,
  ) {
    super(app);
    this.confirm = confirm ?? ((message) => confirmAction(this.app, message));
    this.context = { rootId, generation };
  }

  override onOpen(): void {
    this.setTitle('Trash');
    void this.refresh(++this.generation);
  }

  override onClose(): void {
    this.generation++;
    this.contentEl.empty();
  }

  private async refresh(generation: number): Promise<void> {
    if (!this.contextCurrent()) return;
    this.contentEl.setText('Loading trash…');
    try {
      // A shared vault is listed only with include=shared; its role there decides the actions.
      const [vaults, trash] = await Promise.all([
        this.api.listVaults({ includeShared: true }),
        this.api.listTrash(this.context.rootId),
      ]);
      if (generation !== this.generation || !this.contextCurrent()) return;
      const role = vaults.vaults.find(({ id }) => id === this.context.rootId)?.role;
      // Every role reads trash; restoring needs RESTORE (manager, owner), emptying is owner-only.
      this.renderEntries(trash.entries, role === 'owner' || role === 'manager', role === 'owner', generation);
    } catch {
      if (generation === this.generation && this.contextCurrent()) this.showError('Could not load trash. Try again.');
    }
  }

  private renderEntries(entries: TrashEntry[], canRestore: boolean, owner: boolean, generation: number): void {
    this.contentEl.empty();
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error' });
    if (entries.length === 0) this.contentEl.createEl('p', { text: 'Trash is empty.' });
    else if (!canRestore) this.contentEl.createEl('p', { text: TRASH_RESTORE_NEEDS_MANAGER });
    for (const entry of entries) {
      const row = new Setting(this.contentEl)
        .setName(entry.name)
        .setDesc(`Deleted ${formatTime(entry.deleted_at)} · ${daysLeft(entry.purge_after)} days left`);
      if (!canRestore) continue;
      row.addButton((button) => button.setButtonText('Restore').onClick(async () => {
        if (generation !== this.generation) return;
        errorEl.setText('');
        if (!this.isCurrent() || !this.contextCurrent()) {
          errorEl.setText('Sync changed. Open trash again.');
          return;
        }
        button.setDisabled(true);
        const operation: TreeOp = {
          op_id: newId(),
          type: 'restore',
          node_id: entry.node_id,
          parent_id: entry.original_parent_id,
        };
        try {
          const response = await this.api.applyOps(this.context.rootId, [operation]);
          const result = response.results.find(({ op_id }) => op_id === operation.op_id);
          if (result?.status !== 'ok') {
            if (generation === this.generation && this.contextCurrent()) {
              errorEl.setText(restoreFailureMessage(result?.status));
              button.setDisabled(false);
            }
            return;
          }
          if (generation === this.generation && this.contextCurrent()) await this.refresh(generation);
        } catch {
          if (generation === this.generation && this.contextCurrent()) {
            errorEl.setText('Could not restore this item. Check your connection and try again.');
            button.setDisabled(false);
          }
        }
      }));
    }
    if (owner && entries.length > 0) {
      new Setting(this.contentEl)
        .setName('Empty trash')
        .addButton((button) => button.setButtonText('Empty trash').setWarning().onClick(async () => {
          if (!await this.confirm(`Permanently delete ${entries.length} items? This cannot be undone.`)) return;
          if (generation !== this.generation) return;
          errorEl.setText('');
          if (!this.isCurrent() || !this.contextCurrent()) {
            errorEl.setText('Sync changed. Open trash again.');
            return;
          }
          button.setDisabled(true);
          try {
            await this.api.emptyTrash(this.context.rootId);
            if (generation === this.generation && this.contextCurrent()) await this.refresh(generation);
          } catch {
            if (generation === this.generation && this.contextCurrent()) {
              errorEl.setText('Could not empty trash. Check your connection and try again.');
              button.setDisabled(false);
            }
          }
        }));
    }
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }

  private contextCurrent(): boolean {
    return this.isContextCurrent(this.context);
  }
}

function restoreFailureMessage(status: OpStatus | undefined): string {
  if (status === 'conflict') {
    return 'Could not restore this item because it changed on the server. Reload trash and try again.';
  }
  if (status === 'name_taken') {
    return 'Could not restore this item because another item now uses its name. Rename that item and try again.';
  }
  return 'Could not restore this item because the server rejected the change. Reload trash and try again.';
}

function formatTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function daysLeft(value: string): number {
  const purgeAt = Date.parse(value);
  if (Number.isNaN(purgeAt)) return 0;
  return Math.max(0, Math.ceil((purgeAt - Date.now()) / 86_400_000));
}
