import { ItemView, type WorkspaceLeaf } from 'obsidian';
import type LearningSuiteCorePlugin from '../main';
import { INSTALLED_BUILD } from '../build';
import type { ConnectionSnapshot } from '../client/connection';
import type { UpdateSnapshot } from '../update/updater';
import { describeUpdate } from './format';
import { renderRows, renderSnapshot } from './render';

export const VIEW_TYPE_CONNECTION = 'learning-suite-connection';

export class ConnectionView extends ItemView {
  private unsubscribe: (() => void) | null = null;
  private unsubscribeUpdates: (() => void) | null = null;
  private updateEl: HTMLElement | null = null;
  private installButton: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private testButton: HTMLButtonElement | null = null;
  private cancelButton: HTMLButtonElement | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: LearningSuiteCorePlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_CONNECTION;
  }

  getDisplayText(): string {
    return 'Knowledge service';
  }

  override getIcon(): string {
    return 'plug-zap';
  }

  override async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass('ls-core-view');
    root.createEl('h4', { text: 'Knowledge service connection' });
    this.statusEl = root.createDiv();
    const actions = root.createDiv({ cls: 'ls-core-actions' });
    this.testButton = actions.createEl('button', { text: 'Test connection', cls: 'mod-cta' });
    this.testButton.addEventListener('click', () => void this.plugin.testConnection());
    this.cancelButton = actions.createEl('button', { text: 'Cancel' });
    this.cancelButton.addEventListener('click', () => this.plugin.connection.cancel());
    root.createEl('p', {
      cls: 'setting-item-description',
      text: 'Checks run only when you ask. Configure the URL and token in Settings → Learning Suite Core.',
    });
    root.createEl('h4', { text: 'Plugin updates' });
    this.updateEl = root.createDiv();
    const updateActions = root.createDiv({ cls: 'ls-core-actions' });
    updateActions.createEl('button', { text: 'Check for updates' }).addEventListener('click', () => void this.plugin.checkForUpdates());
    this.installButton = updateActions.createEl('button', { text: 'Install update', cls: 'mod-cta' });
    this.installButton.addEventListener('click', () => void this.plugin.installUpdate());
    this.unsubscribe = this.plugin.connection.subscribe((s) => this.update(s));
    this.unsubscribeUpdates = this.plugin.updates.subscribe((s) => this.updateUpdates(s));
    this.update(this.plugin.connection.getSnapshot());
    this.updateUpdates(this.plugin.updates.getSnapshot());
  }

  override async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = null;
  }

  private updateUpdates(snapshot: UpdateSnapshot): void {
    if (this.updateEl) renderRows(this.updateEl, describeUpdate(snapshot, INSTALLED_BUILD), snapshot.kind);
    if (this.installButton) {
      this.installButton.disabled = snapshot.kind !== 'available';
      this.installButton.setText(snapshot.available?.onDisk ? 'Reload to activate' : 'Install update');
    }
  }

  private update(snapshot: ConnectionSnapshot): void {
    if (this.statusEl) renderSnapshot(this.statusEl, snapshot, Date.now());
    const checking = snapshot.kind === 'checking';
    if (this.testButton) this.testButton.disabled = checking;
    if (this.cancelButton) this.cancelButton.disabled = !checking;
  }
}
