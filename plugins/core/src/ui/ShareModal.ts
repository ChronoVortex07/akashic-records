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

  constructor(
    app: App,
    private readonly api: ShareApi,
    private readonly vaultId: string,
    private readonly vaultName: string,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.active = true;
    this.busy = false;
    this.view = null;
    this.error = '';
    const generation = ++this.generation;
    this.setTitle(`Share ${this.vaultName}`);
    this.contentEl.setText('Loading people with access…');
    void this.refresh(generation);
  }

  override onClose(): void {
    this.active = false;
    this.generation++;
    this.contentEl.empty();
  }

  private current(generation: number): boolean {
    return this.active && generation === this.generation;
  }

  private async refresh(generation: number): Promise<void> {
    try {
      const view = await this.api.people(this.vaultId);
      if (this.current(generation)) {
        this.view = view;
        this.renderView(view, generation);
      }
    } catch {
      if (!this.current(generation)) return;
      this.error = 'Could not load people with access. Try again.';
      if (this.view === null) this.showError(this.error);
      else this.renderView(this.view, generation);
    }
  }

  private renderView(view: PeopleView, generation: number): void {
    this.contentEl.empty();
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error', text: this.error });
    new Setting(this.contentEl)
      .setName('Invite someone')
      .setDesc('Enter the exact email address for the person you want to invite.')
      .addText((text) => text
        .setPlaceholder('friend@example.com')
        .setValue(this.email)
        .setDisabled(this.busy)
        .onChange((value) => { this.email = value; }))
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
          await this.api.invite(this.vaultId, email, this.role);
          this.email = '';
        });
      }));

    this.contentEl.createEl('p', {
      text: "Copies already on someone's device can't be recalled.",
    });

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
          await this.act(generation, () => this.api.setRole(this.vaultId, person.userId, value));
        });
      });
      row.addButton((button) => button.setButtonText('Remove').setWarning().setDisabled(this.busy)
        .onClick(() => this.act(generation, () => this.api.removePerson(this.vaultId, person.userId))));
    }

    for (const invitation of view.invitations ?? []) {
      new Setting(this.contentEl)
        .setName(invitation.email)
        .setDesc(`${statusLabel(invitation.status)} · ${invitation.role}`)
        .addButton((button) => button.setButtonText('Withdraw').setWarning().setDisabled(this.busy)
          .onClick(() => this.act(
            generation,
            () => this.api.withdrawInvitation(this.vaultId, invitation.id),
          )));
    }
  }

  private async act(generation: number, action: () => Promise<unknown>): Promise<void> {
    if (!this.current(generation) || this.busy) return;
    this.busy = true;
    this.error = '';
    try {
      await action();
      this.busy = false;
      if (this.current(generation)) await this.refresh(generation);
    } catch {
      this.busy = false;
      if (!this.current(generation)) return;
      this.error = 'The sharing change could not be saved. Try again.';
      if (this.view === null) this.showError(this.error);
      else this.renderView(this.view, generation);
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

function statusLabel(status: 'waiting' | 'declined'): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}
