import { Modal, Setting, type App } from 'obsidian';

import type { SyncApi } from '../sync/api';
import type { PeopleView, ShareRole } from '../sync/contract';

type ShareApi = Pick<
  SyncApi,
  'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'
>;

const SHARE_ROLES: readonly ShareRole[] = ['viewer', 'editor', 'manager'];

export class ShareModal extends Modal {
  private active = false;
  private generation = 0;
  private email = '';
  private role: ShareRole = 'editor';
  private busy = false;
  private view: PeopleView | null = null;
  private error = '';
  /** The outcome of the last sharing change, or its progress while it runs. */
  private status = '';
  private readonly context: { rootId: string; generation: number };

  constructor(
    app: App,
    private readonly api: ShareApi,
    rootId: string,
    private readonly rootName: string,
    generation = 0,
    private readonly isContextCurrent: (context: { rootId: string; generation: number }) => boolean = () => true,
    private readonly onPeopleChanged: (rootId: string, generation: number) => void = () => undefined,
  ) {
    super(app);
    this.context = { rootId, generation };
  }

  override onOpen(): void {
    this.active = true;
    this.busy = false;
    this.view = null;
    this.error = '';
    this.status = '';
    const generation = ++this.generation;
    this.setTitle(`Share ${this.rootName}`);
    this.contentEl.setText('Loading people with access…');
    void this.refresh(generation);
  }

  override onClose(): void {
    this.active = false;
    this.generation++;
    this.contentEl.empty();
  }

  private current(generation: number): boolean {
    return this.active && generation === this.generation && this.isContextCurrent(this.context);
  }

  private async refresh(generation: number): Promise<void> {
    if (await this.load(generation)) {
      if (this.current(generation)) this.renderView(this.view!, generation);
      return;
    }
    if (!this.current(generation)) return;
    this.error = 'Could not load people with access. Try again.';
    if (this.view === null) this.showError(this.error);
    else this.renderView(this.view, generation);
  }

  /** Loads the people list into `view`; false when the request failed. */
  private async load(generation: number): Promise<boolean> {
    try {
      const view = await this.api.people(this.context.rootId);
      if (this.current(generation)) this.view = view;
      return true;
    } catch {
      return false;
    }
  }

  private renderView(view: PeopleView, generation: number): void {
    this.contentEl.empty();
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error', text: this.error });
    if (this.status !== '') this.contentEl.createDiv({ cls: 'akashic-sync-progress', text: this.status });
    const invite = new Setting(this.contentEl)
      .setName('Invite someone')
      .addText((text) => {
        // The address gets a full-width row of its own (styles.css), so it stays readable on narrow modals.
        text.inputEl.addClass('akashic-share-email');
        return text
          .setPlaceholder('friend@example.com')
          .setValue(this.email)
          .setDisabled(this.busy)
          .onChange((value) => { this.email = value; });
      })
      .addDropdown((dropdown) => {
        for (const role of SHARE_ROLES) dropdown.addOption(role, roleLabel(role));
        return dropdown.setValue(this.role).setDisabled(this.busy).onChange((value) => {
          if (isShareRole(value)) this.role = value;
        });
      })
      .addButton((button) => button.setButtonText('Invite').setCta().setDisabled(this.busy).onClick(async () => {
        const email = this.email.trim();
        if (email === '') {
          errorEl.setText('Enter an email address.');
          return;
        }
        await this.act(generation, async () => {
          await this.api.invite(this.context.rootId, email, this.role);
          this.email = '';
        }, 'Invitation sent.');
      }));
    invite.settingEl.addClass('akashic-share-invite');

    for (const person of view.people) {
      const email = person.email === null ? '' : ` · ${person.email}`;
      const row = new Setting(this.contentEl)
        .setName(person.displayName)
        .setDesc(`${roleLabel(person.role)}${email}`);
      if (person.role === 'owner') continue;
      row.addDropdown((dropdown) => {
        for (const role of SHARE_ROLES) dropdown.addOption(role, roleLabel(role));
        return dropdown.setValue(person.role).setDisabled(this.busy).onChange(async (value) => {
          if (!isShareRole(value) || value === person.role) return;
          await this.act(
            generation,
            () => this.api.setRole(this.context.rootId, person.userId, value),
            `${person.displayName} is now ${withArticle(value)}.`,
            true,
          );
        });
      });
      row.addButton((button) => button.setButtonText('Remove').setWarning().setDisabled(this.busy)
        .onClick(() => this.act(
          generation,
          () => this.api.removePerson(this.context.rootId, person.userId),
          `Removed ${person.displayName}.`,
          true,
        )));
    }

    for (const invitation of view.invitations ?? []) {
      const row = new Setting(this.contentEl)
        .setName(invitation.email)
        .setDesc(`${statusLabel(invitation.status)} · ${invitation.role}`);
      // Ruling R21 (spec §4.2): only a waiting invitation can be withdrawn; a declined row is
      // informational (the sharer can send another invitation).
      if (invitation.status !== 'waiting') continue;
      row.addButton((button) => button.setButtonText('Withdraw').setWarning().setDisabled(this.busy)
        .onClick(() => this.act(
          generation,
          () => this.api.withdrawInvitation(this.context.rootId, invitation.id),
          'Invitation withdrawn.',
        )));
    }
  }

  /**
   * Runs one sharing change at a time. Every control is disabled from the moment it starts
   * until the people list has been reloaded, and the outcome is shown in the modal.
   */
  private async act(
    generation: number,
    action: () => Promise<unknown>,
    done: string,
    peopleChanged = false,
  ): Promise<void> {
    if (!this.current(generation) || this.view === null) return;
    if (this.busy) {
      // Controls are disabled while busy; a stale control is told rather than silently ignored.
      this.error = 'Wait for the current change to finish.';
      this.renderView(this.view, generation);
      return;
    }
    this.busy = true;
    this.error = '';
    this.status = 'Saving…';
    this.renderView(this.view, generation);
    try {
      try {
        await action();
      } catch {
        if (!this.current(generation)) return;
        this.status = '';
        this.error = 'The sharing change could not be saved. Try again.';
        return;
      }
      if (!this.current(generation)) return;
      if (peopleChanged) this.onPeopleChanged(this.context.rootId, this.context.generation);
      const loaded = await this.load(generation);
      if (!this.current(generation)) return;
      this.status = done;
      this.error = loaded ? '' : 'The change was saved, but the list could not be reloaded. Reopen to see it.';
    } finally {
      this.busy = false;
      if (this.current(generation) && this.view !== null) this.renderView(this.view, generation);
    }
  }

  private showError(message: string): void {
    this.contentEl.empty();
    this.contentEl.createDiv({ cls: 'akashic-error', text: message });
  }
}

function isShareRole(value: string): value is ShareRole {
  return value === 'viewer' || value === 'editor' || value === 'manager';
}

function roleLabel(role: 'owner' | ShareRole): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function withArticle(role: ShareRole): string {
  return `${role === 'editor' ? 'an' : 'a'} ${role}`;
}

function statusLabel(status: 'waiting' | 'declined'): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}
