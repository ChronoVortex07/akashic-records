import { ItemView, Menu, Notice, setIcon, type App, type WorkspaceLeaf } from 'obsidian';

import type { CoreSettings } from '../settings';
import type { RootInfo } from '../sync/rootsContract';
import { AddRootsModal } from './AddRootsModal';
import { formatBytes } from './format';
import type { AkashicUiChange, AkashicUiStateReader, RootView } from './uiState';

export const VIEW_TYPE_AKASHIC = 'akashic-panel';

export interface AkashicPanelHost {
  readonly app: App;
  readonly settings: Pick<CoreSettings, 'serviceUrl' | 'deviceName'>;
  readonly uiState: AkashicUiStateReader;
  signIn(): Promise<void>;
  openSignInCodeModal(): void;
  openSettings(): void;
  pauseTransfers(): void;
  resumeTransfers(): void;
  acceptInvitation(id: string): Promise<unknown>;
  declineInvitation(id: string): Promise<void>;
  checkInvitations(): Promise<void>;
  activeFilePath(): string | null;
  openShareModalForRoot(rootId: string): void;
  openDevicesModal(): void;
  signOut(): Promise<void>;
  listRoots(): Promise<RootInfo[]>;
  addRoots(rootIds: readonly string[]): Promise<unknown>;
  autoAdd(): Promise<boolean>;
  setAutoAdd(enabled: boolean): Promise<void>;
  listDeletedRoots(): Promise<RootInfo[]>;
  restoreDeletedRoot(rootId: string): Promise<void>;
  pendingSetup(): { name: string } | null;
  resumeSyncSetup(): Promise<void>;
  cancelSyncSetup(): Promise<void>;
}

/** Right-sidebar and mobile ribbon view for account and root activity. */
export class AkashicPanel extends ItemView {
  private unsubscribe: (() => void) | null = null;
  private deletedOpen = false;
  private deletedRoots: RootInfo[] | null = null;
  private peopleRootId: string | null = null;
  private people: Awaited<ReturnType<AkashicUiStateReader['peopleFor']>> = [];
  private peopleGeneration = 0;
  private addRootsModal: AddRootsModal | null = null;
  private accountGeneration: number | null = null;
  private addRootsRequest = 0;
  private trashRequest = 0;
  private readonly invitationsInFlight = new Set<string>();
  private readonly settledInvitations = new Set<string>();
  private readonly restoringRoots = new Set<string>();
  private setupBusy = false;

  constructor(leaf: WorkspaceLeaf, private readonly host: AkashicPanelHost) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_AKASHIC;
  }

  getDisplayText(): string {
    return 'Akashic';
  }

  override getIcon(): string {
    return 'cloud';
  }

  override async onOpen(): Promise<void> {
    this.unsubscribe = this.host.uiState.subscribe((change) => {
      this.consumeChange(change);
      this.render();
    });
    this.render();
  }

  override async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.resetAccountState();
    this.accountGeneration = null;
    this.contentEl.empty();
  }

  private render(): void {
    this.syncAccountGeneration();
    const root = this.contentEl;
    root.empty();
    root.addClass('akashic-panel');
    const header = root.createDiv({ cls: 'akashic-panel-header' });
    const icon = header.createSpan({ cls: 'akashic-panel-logo' });
    setIcon(icon, 'cloud');
    header.createEl('h2', { text: 'Akashic' });

    if (this.host.uiState.account.kind === 'signed-out') this.renderSignedOut(root);
    else this.renderSignedIn(root);
  }

  private renderSignedOut(root: HTMLElement): void {
    const signIn = root.createDiv({ cls: 'akashic-panel-sign-in' });
    const mark = signIn.createDiv({ cls: 'akashic-panel-sign-in-mark' });
    setIcon(mark, 'cloud');
    signIn.createEl('h3', { text: 'Sign in' });
    const actions = signIn.createDiv({ cls: 'akashic-panel-stack' });
    const browser = actions.createEl('button', { cls: 'mod-cta', text: 'Continue in browser' });
    // WKWebView requires signIn() to begin synchronously in this event callback.
    browser.addEventListener('click', () => { void this.host.signIn(); });
    const code = actions.createEl('button', { text: 'Use a code' });
    code.addEventListener('click', () => this.host.openSignInCodeModal());
    const server = signIn.createDiv({ cls: 'akashic-panel-server' });
    server.createSpan({ text: this.host.settings.serviceUrl });
    const change = server.createEl('button', { cls: 'clickable-icon', text: 'Change' });
    change.addEventListener('click', () => this.host.openSettings());

    const account = root.createDiv({ cls: 'akashic-panel-account' });
    account.createSpan({ cls: 'akashic-panel-avatar', text: '—' });
    account.createSpan({ cls: 'akashic-panel-account-name', text: 'Not signed in' });
    const settings = account.createEl('button', { cls: 'clickable-icon', text: 'Settings' });
    settings.addEventListener('click', () => this.host.openSettings());
  }

  private renderSignedIn(root: HTMLElement): void {
    const body = root.createDiv({ cls: 'akashic-panel-body' });
    const pending = this.host.pendingSetup();
    if (pending !== null) {
      const setup = this.section(body, pending.name);
      for (const label of ['Resume', 'Cancel'] as const) {
        const button = setup.createEl('button', { text: label });
        button.disabled = this.setupBusy;
        button.addEventListener('click', () => { void this.finishSetup(label); });
      }
    }
    if (this.deletedOpen) this.renderDeleted(body);
    else {
      this.renderTransfers(body);
      this.renderInvitations(body);
      this.renderPeople(body);
      this.renderStorage(body);
    }
    this.renderAccountBar(root);
  }

  private renderTransfers(parent: HTMLElement): void {
    const section = this.section(parent, 'Transfers');
    for (const transfer of this.host.uiState.transfers) {
      const row = section.createDiv({ cls: 'akashic-panel-transfer' });
      const line = row.createDiv({ cls: 'akashic-panel-line' });
      line.createSpan({ cls: 'akashic-panel-file-name', text: fileName(transfer.path) });
      const direction = transfer.direction === 'down' ? '↓' : '↑';
      line.createSpan({
        cls: 'akashic-panel-value',
        text: `${direction} ${formatBytes(transfer.done)} of ${formatBytes(transfer.total)}`,
      });
      const progress = row.createEl('progress');
      progress.max = Math.max(transfer.total, 1);
      progress.value = transfer.done;
    }
    if (this.host.uiState.transfers.length === 0) return;
    const paused = this.host.uiState.overall.state === 'paused';
    const pause = section.createEl('button', { text: paused ? 'Resume all' : 'Pause all' });
    pause.addEventListener('click', () => {
      if (paused) this.host.resumeTransfers();
      else this.host.pauseTransfers();
    });
  }

  private renderInvitations(parent: HTMLElement): void {
    const section = this.section(parent, 'Invitations');
    const visibleIds = new Set(this.host.uiState.invitations.map(({ id }) => id));
    for (const id of this.settledInvitations) {
      if (!visibleIds.has(id)) this.settledInvitations.delete(id);
    }
    for (const invitation of this.host.uiState.invitations) {
      if (this.settledInvitations.has(invitation.id)) continue;
      const card = section.createDiv({ cls: 'akashic-panel-card' });
      card.createDiv({
        cls: 'akashic-panel-line',
        text: `${invitation.fromName} shared “${invitation.vaultName}” with you as ${invitation.role}`,
      });
      const actions = card.createDiv({ cls: 'akashic-panel-actions' });
      const accept = actions.createEl('button', { cls: 'mod-cta', text: 'Accept' });
      accept.disabled = this.invitationsInFlight.has(invitation.id);
      accept.addEventListener('click', () => {
        void this.answerInvitation(invitation.id, true);
      });
      const decline = actions.createEl('button', { text: 'Decline' });
      decline.disabled = this.invitationsInFlight.has(invitation.id);
      decline.addEventListener('click', () => {
        void this.answerInvitation(invitation.id, false);
      });
    }
  }

  private renderPeople(parent: HTMLElement): void {
    const section = this.section(parent, 'People');
    const path = this.host.activeFilePath();
    const rootId = path === null ? null : this.host.uiState.rootIdForPath(path);
    if (rootId !== this.peopleRootId) {
      this.peopleRootId = rootId;
      this.people = [];
      const generation = ++this.peopleGeneration;
      if (rootId !== null) void this.loadPeople(rootId, generation);
    }
    for (const person of this.people) {
      const line = section.createDiv({ cls: 'akashic-panel-person' });
      line.createSpan({ cls: 'akashic-panel-avatar', text: initial(person.displayName) });
      line.createSpan({ text: person.displayName });
      line.createSpan({ cls: 'akashic-panel-value', text: person.role });
    }
    const activeRoot = rootId === null ? undefined
      : this.host.uiState.roots.find((candidate) => candidate.rootId === rootId);
    if (activeRoot !== undefined && canShare(activeRoot)) {
      const share = section.createEl('button', { text: 'Share…' });
      share.addEventListener('click', () => this.host.openShareModalForRoot(activeRoot.rootId));
    }
  }

  private renderStorage(parent: HTMLElement): void {
    const section = this.section(parent, 'Storage');
    const storage = this.host.uiState.storage;
    if (storage === null) return;
    const progress = section.createEl('progress');
    progress.max = Math.max(storage.total, 1);
    progress.value = storage.used;
    section.createSpan({
      cls: 'akashic-panel-value',
      text: `${formatBytes(storage.used)} of ${formatBytes(storage.total)} used`,
    });
  }

  private renderDeleted(parent: HTMLElement): void {
    const section = this.section(parent, 'Deleted Akashic folders');
    const back = section.createEl('button', { text: 'Back' });
    back.addEventListener('click', () => {
      this.deletedOpen = false;
      this.render();
    });
    if (this.deletedRoots === null) return;
    for (const root of this.deletedRoots) {
      const row = section.createDiv({ cls: 'akashic-panel-line' });
      row.createSpan({ text: root.name });
      const restore = row.createEl('button', { text: 'Restore' });
      restore.disabled = this.restoringRoots.has(root.id);
      restore.addEventListener('click', () => { void this.restoreRoot(root); });
    }
  }

  private renderAccountBar(root: HTMLElement): void {
    const account = this.host.uiState.account;
    if (account.kind !== 'signed-in') return;
    const bar = root.createDiv({ cls: 'akashic-panel-account' });
    bar.createSpan({ cls: 'akashic-panel-avatar', text: initial(account.displayName) });
    const identity = bar.createDiv({ cls: 'akashic-panel-identity' });
    identity.createSpan({ cls: 'akashic-panel-account-name', text: account.displayName });
    identity.createSpan({ cls: 'akashic-panel-value', text: account.deviceName });
    const devices = bar.createEl('button', { cls: 'clickable-icon', text: 'Devices' });
    devices.addEventListener('click', () => this.host.openDevicesModal());
    const settings = bar.createEl('button', { cls: 'clickable-icon', text: 'Settings' });
    settings.addEventListener('click', () => this.host.openSettings());
    const more = bar.createEl('button', { cls: 'clickable-icon', text: 'More' });
    more.addEventListener('click', (event) => this.openMoreMenu(event));
  }

  private openMoreMenu(event: MouseEvent): void {
    const generation = this.currentGeneration();
    const current = (action: () => void): void => {
      if (this.isCurrent(generation)) action();
    };
    new Menu()
      .addItem((item) => item.setTitle('Add from Akashic…').setIcon('folder-plus').onClick(() => {
        current(() => { void this.openAddRoots(); });
      }))
      .addItem((item) => item.setTitle('Deleted Akashic folders').setIcon('trash-2').onClick(() => {
        current(() => { void this.openDeletedRoots(); });
      }))
      .addSeparator()
      .addItem((item) => item.setTitle('Sign out').setIcon('log-out').onClick(() => {
        current(() => { void this.signOut(); });
      }))
      .showAtMouseEvent(event);
  }

  private section(parent: HTMLElement, title: string): HTMLElement {
    const section = parent.createEl('section', { cls: 'akashic-panel-section' });
    section.createEl('h3', { text: title });
    return section;
  }

  private async answerInvitation(id: string, accept: boolean): Promise<void> {
    if (this.invitationsInFlight.has(id) || this.settledInvitations.has(id)) return;
    const generation = this.currentGeneration();
    this.invitationsInFlight.add(id);
    this.render();
    try {
      if (accept) await this.host.acceptInvitation(id);
      else await this.host.declineInvitation(id);
    } catch {
      if (!this.isCurrent(generation)) return;
      this.invitationsInFlight.delete(id);
      this.render();
      new Notice(`Could not ${accept ? 'accept' : 'decline'} the invitation. Try again.`);
      return;
    }
    if (!this.isCurrent(generation)) return;
    this.invitationsInFlight.delete(id);
    this.settledInvitations.add(id);
    this.render();
    try {
      await this.host.checkInvitations();
    } catch {
      if (this.isCurrent(generation)) {
        new Notice(
          `The invitation was ${accept ? 'accepted' : 'declined'}, ` +
          'but the invitations list could not be refreshed. Try again.',
        );
      }
    }
  }

  private async loadPeople(rootId: string, generation: number): Promise<void> {
    const accountGeneration = this.currentGeneration();
    let people: Awaited<ReturnType<AkashicUiStateReader['peopleFor']>>;
    try {
      people = await this.host.uiState.peopleFor(rootId);
    } catch {
      if (
        this.isCurrent(accountGeneration)
        && generation === this.peopleGeneration && rootId === this.peopleRootId
      ) new Notice('Could not load people. Try again.');
      return;
    }
    if (
      !this.isCurrent(accountGeneration)
      || generation !== this.peopleGeneration || rootId !== this.peopleRootId
    ) return;
    this.people = people;
    this.render();
  }

  private async openAddRoots(): Promise<void> {
    const generation = this.currentGeneration();
    const request = ++this.addRootsRequest;
    const held = new Set(this.host.uiState.roots.map(({ rootId }) => rootId));
    let roots: RootInfo[];
    let autoAdd: boolean;
    try {
      const [listed, savedAutoAdd] = await Promise.all([this.host.listRoots(), this.host.autoAdd()]);
      roots = listed.filter(({ id }) => !held.has(id));
      autoAdd = savedAutoAdd;
    } catch {
      if (this.isCurrent(generation) && request === this.addRootsRequest) {
        new Notice('Could not load Akashic folders. Try again.');
      }
      return;
    }
    if (!this.isCurrent(generation) || request !== this.addRootsRequest) return;
    const modal = new AddRootsModal(this.host.app, roots, autoAdd, {
      addRoots: async (rootIds) => {
        this.requireCurrent(generation);
        try {
          const result = await this.host.addRoots(rootIds);
          this.requireCurrent(generation);
          return result;
        } catch (error) {
          if (this.isCurrent(generation)) new Notice('Could not add the selected folders. Try again.');
          throw error;
        }
      },
      setAutoAdd: async (enabled) => {
        this.requireCurrent(generation);
        try {
          await this.host.setAutoAdd(enabled);
          this.requireCurrent(generation);
        } catch (error) {
          if (this.isCurrent(generation)) new Notice('Could not save the automatic add setting. Try again.');
          throw error;
        }
      },
    });
    this.addRootsModal = modal;
    modal.open();
  }

  private async finishSetup(choice: 'Resume' | 'Cancel'): Promise<void> {
    if (this.setupBusy) return;
    const generation = this.currentGeneration();
    this.setupBusy = true;
    this.render();
    try {
      this.requireCurrent(generation);
      if (choice === 'Resume') await this.host.resumeSyncSetup();
      else await this.host.cancelSyncSetup();
    } catch {
      if (this.isCurrent(generation)) new Notice('Could not finish setup. Try again.');
    } finally {
      this.setupBusy = false;
      if (this.isCurrent(generation)) this.render();
    }
  }

  private async openDeletedRoots(): Promise<void> {
    const generation = this.currentGeneration();
    const request = ++this.trashRequest;
    this.deletedOpen = true;
    this.deletedRoots = null;
    this.render();
    try {
      const roots = await this.host.listDeletedRoots();
      if (!this.isCurrent(generation) || request !== this.trashRequest || !this.deletedOpen) return;
      this.deletedRoots = [...roots];
      this.render();
    } catch {
      if (this.isCurrent(generation) && request === this.trashRequest && this.deletedOpen) {
        this.deletedRoots = [];
        this.render();
        new Notice('Could not load deleted Akashic folders. Try again.');
      }
    }
  }

  private async restoreRoot(root: RootInfo): Promise<void> {
    if (this.restoringRoots.has(root.id)) return;
    const generation = this.currentGeneration();
    this.restoringRoots.add(root.id);
    this.render();
    try {
      await this.host.restoreDeletedRoot(root.id);
      if (!this.isCurrent(generation)) return;
      this.restoringRoots.delete(root.id);
      this.deletedRoots = this.deletedRoots?.filter(({ id }) => id !== root.id) ?? [];
      this.render();
    } catch {
      if (!this.isCurrent(generation)) return;
      this.restoringRoots.delete(root.id);
      this.render();
      new Notice(`Could not restore ${root.name}. Try again.`);
    }
  }

  private async signOut(): Promise<void> {
    const generation = this.currentGeneration();
    try {
      await this.host.signOut();
    } catch {
      if (this.isCurrent(generation)) new Notice('Could not sign out. Try again.');
    }
  }

  private syncAccountGeneration(): void {
    const generation = this.host.uiState.generation;
    if (generation === this.accountGeneration) return;
    this.resetAccountState();
    this.accountGeneration = generation;
  }

  private resetAccountState(): void {
    this.deletedOpen = false;
    this.deletedRoots = null;
    this.peopleRootId = null;
    this.people = [];
    this.peopleGeneration++;
    this.addRootsRequest = 0;
    this.trashRequest = 0;
    this.invitationsInFlight.clear();
    this.settledInvitations.clear();
    this.restoringRoots.clear();
    this.addRootsModal?.close();
    this.addRootsModal = null;
  }

  private consumeChange(change: AkashicUiChange): void {
    if (
      change.type !== 'people' || change.generation !== this.host.uiState.generation
      || change.rootId !== this.peopleRootId
    ) return;
    this.people = [];
    const generation = ++this.peopleGeneration;
    void this.loadPeople(change.rootId, generation);
  }

  private currentGeneration(): number {
    return this.accountGeneration ?? this.host.uiState.generation;
  }

  private isCurrent(generation: number): boolean {
    return this.accountGeneration === generation && this.host.uiState.generation === generation;
  }

  private requireCurrent(generation: number): void {
    if (!this.isCurrent(generation)) throw new Error('Akashic account changed');
  }
}

function canShare(root: RootView): boolean {
  return root.role === 'owner' || root.role === 'manager';
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function initial(name: string): string {
  return [...name.trim()][0]?.toLocaleUpperCase() ?? '—';
}
