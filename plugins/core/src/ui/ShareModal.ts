import { Menu, Modal, Notice, setIcon, type App } from 'obsidian';

import { SyncApiError, type SyncApi } from '../sync/api';
import type { CompanionCandidate, CompanionSource } from '../sync/companions';
import { PendingAdoptionError, SplitBusyError, type ShareInvite, type ShareTarget } from '../sync/rootActions';
import type { PendingInvitation, PeopleView, Person, ShareRole } from '../sync/contract';
import { ownersFirst, roleLabel, withArticle } from './format';
import { personAccess, ROLE_INHERITED_MESSAGE, SHARE_ROLES, type PersonAccess } from './personAccess';

type ShareApi = Pick<
  SyncApi,
  'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'
>;


export type ShareItem = (target: ShareTarget, invite: ShareInvite) => Promise<string>;

export class ShareModal extends Modal {
  private active = false;
  private generation = 0;
  private email = '';
  private role: ShareRole = 'editor';
  private busy = false;
  private view: PeopleView | null = null;
  private error = '';
  private declinedExpanded = false;
  private declinedFocusPending = false;
  private readonly context: { rootId: string; generation: number };
  /** The root whose people are shown; becomes the nested root once the first invite splits the item. */
  private rootId: string;
  private rel: string;
  private candidates: CompanionCandidate[] = [];
  /** Embedded files the user unticked, by vault path. */
  private excluded = new Set<string>();

  constructor(
    app: App,
    private readonly api: ShareApi,
    private readonly target: ShareTarget,
    generation = 0,
    private readonly isContextCurrent: (context: { rootId: string; generation: number }) => boolean = () => true,
    private readonly onPeopleChanged: (rootId: string, generation: number) => void = () => undefined,
    private readonly currentUserId: string | null = null,
    private readonly shareItem: ShareItem = async (item, invite) => {
      await api.invite(item.rootId, invite.email, invite.role, invite.withRoots);
      return item.rootId;
    },
    private readonly splitItem: (target: ShareTarget) => Promise<string> = async (item) => item.rootId,
    private readonly companions: CompanionSource = NO_COMPANIONS,
  ) {
    super(app);
    this.context = { rootId: target.rootId, generation };
    this.rootId = target.rootId;
    this.rel = target.rel;
  }

  override onOpen(): void {
    this.active = true;
    this.email = '';
    this.role = 'editor';
    this.busy = false;
    this.view = null;
    this.error = '';
    this.declinedExpanded = false;
    this.declinedFocusPending = false;
    this.candidates = [];
    this.excluded = new Set();
    this.rootId = this.target.rootId;
    this.rel = this.target.rel;
    const generation = ++this.generation;
    this.setTitle(`Share “${this.target.name}”`);
    this.modalEl.addClass('akashic-share-modal');
    this.contentEl.addClass('akashic-share');
    this.contentEl.setText('Loading people with access…');
    void this.refresh(generation);
  }

  override onClose(): void {
    this.active = false;
    this.generation++;
    this.declinedFocusPending = false;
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
  private async load(generation: number, keepSelection = false): Promise<boolean> {
    try {
      const view = await this.api.people(this.rootId);
      if (!this.current(generation)) return false;
      const candidates = keepSelection ? this.candidates : await this.companions.list(() => this.current(generation)).catch(() => []);
      if (this.current(generation)) {
        this.view = view;
        this.candidates = candidates;
      }
      return true;
    } catch {
      return false;
    }
  }

  private renderView(view: PeopleView, generation: number): void {
    this.contentEl.empty();
    this.renderInvite(generation);
    this.renderEmbeds(generation);
    this.contentEl.createDiv({ cls: 'akashic-error', text: this.error });

    const access = this.contentEl.createDiv({ cls: 'akashic-share-access' });
    access.createEl('h2', { cls: 'akashic-share-heading', text: 'People with access' });
    const rows = access.createDiv({ cls: 'akashic-share-list' });
    for (const person of ownersFirst(view.people)) this.renderPerson(rows, person, generation);

    // The item's own invitations start once it is split; the folder above keeps its own.
    const invitations = this.rel !== '' ? [] : view.invitations ?? [];
    for (const invitation of invitations) {
      if (invitation.status === 'waiting') this.renderWaiting(rows, invitation, generation);
    }
    const declined = invitations.filter((invitation) => invitation.status === 'declined');
    if (declined.length > 0) this.renderDeclined(access, declined, generation);

    const footer = this.contentEl.createDiv({ cls: 'akashic-share-footer' });
    const done = footer.createEl('button', { cls: 'mod-cta', text: 'Done' });
    done.type = 'button';
    done.disabled = this.busy;
    done.addEventListener('click', () => {
      if (!this.current(generation) || this.busy) return;
      const later = this.laterEmbeds();
      if (later.length === 0) {
        this.close();
        return;
      }
      // Files embedded since the last share go to the people who already have the note.
      let saved = false;
      void this.act(generation, async () => {
        await this.companions.grant(this.rootId, later);
        saved = true;
      }, null).then(() => {
        if (saved && this.current(generation)) this.close();
      });
    });
  }

  private renderInvite(generation: number): void {
    const invite = this.contentEl.createDiv({ cls: 'akashic-share-invite' });
    const email = invite.createEl('input', { cls: 'akashic-share-email' });
    email.type = 'email';
    email.placeholder = 'Add people by email';
    email.value = this.email;
    email.disabled = this.busy;
    email.addEventListener('input', () => {
      if (this.current(generation)) this.email = email.value;
    });

    this.createRoleButton(invite, roleLabel(this.role), 'akashic-share-invite-role', (event) => {
      if (!this.current(generation) || this.busy) return;
      this.openInviteRoleMenu(event, generation);
    });

    const inviteButton = invite.createEl('button', {
      cls: 'mod-cta akashic-share-invite-button',
      text: 'Invite',
    });
    inviteButton.type = 'button';
    inviteButton.disabled = this.busy;
    inviteButton.addEventListener('click', () => {
      if (!this.current(generation) || this.busy) return;
      const address = this.email.trim();
      if (address === '') {
        this.error = 'Enter an email address.';
        if (this.view !== null) this.renderView(this.view, generation);
        return;
      }
      void this.act(generation, async () => {
        const ticked = await this.inviteSelection(generation);
        if (!this.current(generation)) return;
        this.rootId = await this.shareItem(
          { ...this.target, rootId: this.rootId, rel: this.rel },
          {
            email: address,
            role: this.role,
            withRoots: [],
            ...(ticked.length === 0 ? {} : { companions: ticked }),
          },
        );
        this.rel = '';
        this.email = '';
      }, 'Invitation sent.', 'invite');
    });
  }

  /** Refresh metadata and versions without substituting another file, losing a
   * checked file during adoption, or forgetting the placement of a prior split. */
  private async inviteSelection(generation: number): Promise<CompanionCandidate[]> {
    const selected = this.candidates.filter((candidate) => !this.excluded.has(candidate.path));
    if (!selected.length) return [];
    const fresh = await this.companions.list(() => this.current(generation), selected);
    const same = (a: CompanionCandidate, b: CompanionCandidate) => a.nodeId === b.nodeId && a.path === b.path;
    return selected.map((previous) => {
      const item = fresh.find((candidate) => same(previous, candidate));
      if (!item) {
        // A new destination needs another click with its path visible. An
        // unavailable selection stays checked so the next attempt can recover.
        if (fresh.some((candidate) => !this.candidates.some((old) => same(old, candidate)))) {
          this.candidates = fresh;
          throw new SelectionChangedError();
        }
        throw new PendingAdoptionError();
      }
      return { ...item, rootId: previous.rootId, rel: previous.rel };
    });
  }

  /** A folder item's people can receive missing files too, without splitting the note. */
  private laterEmbeds(): CompanionCandidate[] {
    if (!this.view?.people.some((person) => person.role !== 'owner')) return [];
    return this.candidates.filter((candidate) => !candidate.shared && !this.excluded.has(candidate.path));
  }

  private renderEmbeds(generation: number): void {
    // New invitees can receive any of these files, including ones current readers already have.
    const offered = this.candidates;
    if (offered.length === 0) return;
    const wrap = this.contentEl.createDiv({ cls: 'akashic-share-embeds' });
    const master = wrap.createEl('label', { cls: 'akashic-share-embeds-row' });
    const all = master.createEl('input');
    all.type = 'checkbox';
    all.checked = offered.every((candidate) => !this.excluded.has(candidate.path));
    all.disabled = this.busy;
    master.createSpan({ cls: 'akashic-share-embeds-title', text: embedsTitle(offered, this.target.kind === 'folder') });
    all.addEventListener('click', () => {
      if (!this.current(generation) || this.busy || this.view === null) return;
      for (const candidate of offered) {
        if (all.checked) this.excluded.delete(candidate.path);
        else this.excluded.add(candidate.path);
      }
      this.renderView(this.view, generation);
    });
    for (const candidate of offered) {
      const row = wrap.createEl('label', { cls: 'akashic-share-embeds-file' });
      const box = row.createEl('input');
      box.type = 'checkbox';
      box.checked = !this.excluded.has(candidate.path);
      box.disabled = this.busy;
      row.createEl('bdi', { cls: 'akashic-attachment-path', text: candidate.path });
      box.addEventListener('click', () => {
        if (!this.current(generation) || this.busy || this.view === null) return;
        if (box.checked) this.excluded.delete(candidate.path);
        else this.excluded.add(candidate.path);
        this.renderView(this.view, generation);
      });
    }
  }

  private renderPerson(parent: HTMLElement, person: Person, generation: number): void {
    const row = parent.createDiv({ cls: 'akashic-share-row' });
    row.createSpan({ cls: 'akashic-share-avatar', text: initial(person.displayName) });
    const identity = row.createDiv({ cls: 'akashic-share-identity' });
    identity.createSpan({
      cls: 'akashic-share-name',
      text: `${person.displayName}${person.userId === this.currentUserId ? ' (you)' : ''}`,
    });
    identity.createSpan({ cls: 'akashic-share-detail', text: person.email ?? '' });
    if (person.role === 'owner') {
      row.createSpan({ cls: 'akashic-share-owner', text: 'Owner' });
      return;
    }
    const access = personAccess(person, this.rel !== '');
    if (access.floor !== null) {
      const lock = row.createSpan({ cls: 'akashic-share-lock' });
      lock.setAttribute('aria-label', 'Access from a folder above');
      setIcon(lock, 'lock');
      if (access.roles.length === 0) {
        row.createSpan({ cls: 'akashic-share-fixed-role', text: roleLabel(person.role) });
        return;
      }
    }
    this.createRoleButton(row, roleLabel(person.role), '', (event) => {
      if (!this.current(generation) || this.busy) return;
      this.openPersonMenu(event, person, access, generation);
    });
  }

  private renderWaiting(parent: HTMLElement, invitation: PendingInvitation, generation: number): void {
    const row = parent.createDiv({ cls: 'akashic-share-row' });
    const avatar = row.createSpan({ cls: 'akashic-share-avatar akashic-share-invitation-avatar' });
    setIcon(avatar, 'mail');
    const identity = row.createDiv({ cls: 'akashic-share-identity' });
    identity.createSpan({ cls: 'akashic-share-name', text: invitation.email });
    identity.createSpan({ cls: 'akashic-share-detail', text: 'Pending' });
    this.createRoleButton(row, roleLabel(invitation.role), '', (event) => {
      if (!this.current(generation) || this.busy) return;
      this.openWaitingMenu(event, invitation, generation);
    });
  }

  private renderDeclined(
    parent: HTMLElement,
    declined: PendingInvitation[],
    generation: number,
  ): void {
    const toggle = parent.createEl('button', {
      cls: 'akashic-share-declined-toggle',
    });
    toggle.type = 'button';
    toggle.disabled = this.busy;
    toggle.setAttribute('aria-expanded', String(this.declinedExpanded));
    const icon = toggle.createSpan({ cls: 'akashic-share-chevron' });
    setIcon(icon, this.declinedExpanded ? 'chevron-down' : 'chevron-right');
    toggle.createSpan({ text: `Declined · ${declined.length}` });
    toggle.addEventListener('click', () => {
      if (!this.current(generation) || this.busy || this.view === null) return;
      this.declinedExpanded = !this.declinedExpanded;
      this.declinedFocusPending = true;
      this.renderView(this.view, generation);
    });
    if (this.declinedFocusPending) {
      this.declinedFocusPending = false;
      toggle.focus();
    }
    if (!this.declinedExpanded) return;

    const list = parent.createDiv({ cls: 'akashic-share-declined-list' });
    for (const invitation of declined) {
      const row = list.createDiv({ cls: 'akashic-share-declined-row' });
      const avatar = row.createSpan({ cls: 'akashic-share-avatar akashic-share-declined-avatar' });
      setIcon(avatar, 'mail');
      const identity = row.createDiv({ cls: 'akashic-share-identity' });
      identity.createSpan({ cls: 'akashic-share-name', text: invitation.email });
      row.createSpan({
        cls: 'akashic-share-declined-role',
        text: `Declined · ${roleLabel(invitation.role)}`,
      });
    }
  }

  private createRoleButton(
    parent: HTMLElement,
    label: string,
    extraClass: string,
    onClick: (event: MouseEvent) => void,
  ): HTMLButtonElement {
    const button = parent.createEl('button', {
      cls: ['akashic-share-role', extraClass].filter(Boolean).join(' '),
    });
    button.type = 'button';
    button.disabled = this.busy;
    button.createSpan({ text: label });
    const icon = button.createSpan({ cls: 'akashic-share-chevron' });
    setIcon(icon, 'chevron-down');
    button.addEventListener('click', onClick);
    return button;
  }

  private openInviteRoleMenu(event: MouseEvent, generation: number): void {
    const menu = new Menu();
    for (const role of SHARE_ROLES) {
      menu.addItem((item) => item
        .setTitle(roleLabel(role))
        .setChecked(this.role === role)
        .setDisabled(this.busy)
        .onClick(() => {
          if (!this.current(generation) || this.busy) return;
          this.role = role;
          if (this.view !== null) this.renderView(this.view, generation);
        }));
    }
    menu.showAtMouseEvent(event);
  }

  private openPersonMenu(event: MouseEvent, person: Person, access: PersonAccess, generation: number): void {
    const menu = new Menu();
    for (const role of access.roles) {
      menu.addItem((item) => item
        .setTitle(roleLabel(role))
        .setChecked(person.role === role)
        .setDisabled(this.busy)
        .onClick(() => {
          if (!this.current(generation) || this.busy) return;
          void this.act(
            generation,
            async () => {
              // Back to the folder's role: end the raise; the folder's access remains.
              if (access.lowerToFloorRemoves && role === access.floor) {
                await this.api.removePerson(this.rootId, person.userId);
                return;
              }
              // A sub-item's people are the folder above's: raising one splits first, then grants on the nested root.
              if (this.rel !== '') {
                this.rootId = await this.splitItem({ ...this.target, rootId: this.rootId, rel: this.rel });
                this.rel = '';
              }
              if (!this.current(generation)) return;
              await this.api.setRole(this.rootId, person.userId, role);
            },
            `${person.displayName} is now ${withArticle(role)}.`,
            'people',
          );
        }));
    }
    if (!access.removable) {
      menu.showAtMouseEvent(event);
      return;
    }
    menu
      .addSeparator()
      .addItem((item) => item
        .setTitle('Remove access')
        .setIcon('user-minus')
        .setWarning(true)
        .setDisabled(this.busy)
        .onClick(() => {
          if (!this.current(generation) || this.busy) return;
          void this.act(
            generation,
            () => this.api.removePerson(this.rootId, person.userId),
            `Removed ${person.displayName}.`,
            'people',
          );
        }))
      .showAtMouseEvent(event);
  }

  private openWaitingMenu(
    event: MouseEvent,
    invitation: PendingInvitation,
    generation: number,
  ): void {
    new Menu()
      .addItem((item) => item
        .setTitle('Withdraw invitation')
        .setWarning(true)
        .setDisabled(this.busy)
        .onClick(() => {
          if (!this.current(generation) || this.busy) return;
          void this.act(
            generation,
            () => this.api.withdrawInvitation(this.rootId, invitation.id),
            'Invitation withdrawn.',
          );
        }))
      .showAtMouseEvent(event);
  }

  /** Runs one sharing change at a time and keeps every control disabled through its refresh. */
  private async act(
    generation: number,
    action: () => Promise<unknown>,
    done: string | null,
    change?: 'people' | 'invite',
  ): Promise<void> {
    if (!this.current(generation) || this.view === null) return;
    if (this.busy) {
      this.error = 'Wait for the current change to finish.';
      this.renderView(this.view, generation);
      return;
    }
    this.busy = true;
    this.error = '';
    this.renderView(this.view, generation);
    try {
      try {
        await action();
      } catch (error) {
        if (!this.current(generation)) return;
        if (error instanceof SelectionChangedError) {
          this.error = 'The linked files changed. Review them before inviting.';
          return;
        }
        // A busy split has already shown its own notice.
        this.error = error instanceof SplitBusyError ? ''
          : error instanceof SyncApiError && error.kind === 'role_inherited' ? ROLE_INHERITED_MESSAGE
          : 'The sharing change could not be saved. Try again.';
        // Placement can precede adoption. A retry must keep the exact selection
        // until its original node and every ticked attachment can be verified.
        if (!(error instanceof PendingAdoptionError)) await this.load(generation, change === 'invite');
        return;
      }
      if (!this.current(generation)) return;
      if (change === 'people') this.onPeopleChanged(this.rootId, this.context.generation);
      const loaded = await this.load(generation);
      if (!this.current(generation)) return;
      this.error = loaded ? '' : 'The change was saved, but the list could not be reloaded. Reopen to see it.';
      if (done !== null) new Notice(done);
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

class SelectionChangedError extends Error {}

const NO_COMPANIONS: CompanionSource = { list: async () => [], grant: async () => undefined };

function embedsTitle(offered: readonly CompanionCandidate[], folder: boolean): string {
  const count = offered.length;
  const noun = offered.every((candidate) => candidate.isImage) ? 'image' : 'file';
  return `Also share ${count} ${count === 1 ? noun : `${noun}s`} ${folder ? 'its notes use' : 'it uses'}`;
}

function initial(name: string): string {
  return [...name.trim()][0]?.toLocaleUpperCase() ?? '—';
}
