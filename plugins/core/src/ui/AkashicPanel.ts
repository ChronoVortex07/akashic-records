import { ItemView, Menu, Notice, setIcon, type App, type WorkspaceLeaf } from 'obsidian';

import type { CoreSettings } from '../settings';
import { SyncApiError } from '../sync/api';
import { canShare } from '../sync/companions';
import type { Invitation, Person, ShareRole } from '../sync/contract';
import type { InvitationActions } from '../sync/invitationActions';
import type { ShareTarget } from '../sync/rootActions';
import type { RootInfo } from '../sync/rootsContract';
import { AddRootsModal } from './AddRootsModal';
import { formatBytes, ownersFirst, roleLabel, withArticle } from './format';
import { personAccess, ROLE_INHERITED_MESSAGE } from './personAccess';
import {
  MIN_PANE_BODY_PX,
  PANEL_SECTION_ORDER,
  PANEL_SECTIONS_KEY,
  PANEL_WEIGHTS_KEY,
  handlePartner,
  normalizeWeights,
  parseCollapsed,
  parseWeights,
  resizePair,
  weightsToStorage,
  type PaneMeasure,
  type PanelSectionId,
} from './panelSections';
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
  readonly invitationActions: InvitationActions;
  checkInvitations(): Promise<void>;
  watchInvitations(element: HTMLElement, checkOnReveal: boolean): () => void;
  activeFilePath(): string | null;
  openShareTarget(target: ShareTarget): void;
  changePersonRole(
    rootId: string,
    userId: string,
    role: ShareRole,
    generation: number,
  ): Promise<void>;
  removePerson(rootId: string, userId: string, generation: number): Promise<void>;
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

const FOCUS_KEY = 'data-focus-key';

function keyed<T extends HTMLElement>(element: T, key: string): T {
  element.setAttribute(FOCUS_KEY, key);
  return element;
}

/** How far one arrow-key press moves a handle. */
const KEY_RESIZE_PX = 16;

interface PanePair {
  aboveId: PanelSectionId;
  belowId: PanelSectionId;
  above: PaneMeasure;
  below: PaneMeasure;
}

interface PaneEls {
  section: HTMLElement;
  toggle: HTMLButtonElement;
  chevron: HTMLElement;
  context: HTMLElement;
  count: HTMLElement;
  body: HTMLElement;
}

/** Signed-in elements that persist across updates, so transitions, drags, focus and scroll survive them. */
interface SignedInSkeleton {
  setup: HTMLElement;
  panes: HTMLElement;
  deleted: HTMLElement;
  storage: HTMLElement;
  account: HTMLElement;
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
  private offInvitations: (() => void) | null = null;
  private offVisibility: (() => void) | null = null;
  private readonly restoringRoots = new Set<string>();
  private openSections = new Set<PanelSectionId>(PANEL_SECTION_ORDER);
  private weights = new Map<PanelSectionId, number>();
  private skeleton: SignedInSkeleton | null = null;
  private readonly panes = new Map<PanelSectionId, PaneEls>();
  private readonly handles = new Map<PanelSectionId, HTMLElement>();
  private endDrag: (() => void) | null = null;
  private setupBusy = false;
  private personAccessBusy = false;
  private personAccessRefresh: Promise<void> | null = null;
  private personAccessRequest = 0;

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
    const collapsed = parseCollapsed(this.host.app.loadLocalStorage(PANEL_SECTIONS_KEY));
    this.openSections = new Set(PANEL_SECTION_ORDER.filter((id) => !collapsed.has(id)));
    // Stored weights count only when they cover every open pane; anything less means equal heights.
    const stored = parseWeights(this.host.app.loadLocalStorage(PANEL_WEIGHTS_KEY));
    const complete = [...this.openSections].every((id) => stored.has(id));
    this.weights = normalizeWeights(complete ? stored : new Map(), this.openSections);
    this.unsubscribe = this.host.uiState.subscribe((change) => {
      this.consumeChange(change);
      this.render();
    });
    this.offInvitations = this.host.invitationActions.subscribe(() => this.render());
    this.render();
    this.offVisibility = this.host.watchInvitations(this.contentEl, true);
  }

  override async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.offInvitations?.();
    this.offInvitations = null;
    this.offVisibility?.();
    this.offVisibility = null;
    this.resetAccountState();
    this.accountGeneration = null;
    this.endDrag?.();
    this.skeleton = null;
    this.panes.clear();
    this.handles.clear();
    this.contentEl.empty();
  }

  private render(): void {
    this.syncAccountGeneration();
    const root = this.contentEl;
    root.addClass('akashic-panel');
    if (this.host.uiState.account.kind === 'signed-out') {
      this.endDrag?.();
      this.skeleton = null;
      this.panes.clear();
      this.handles.clear();
      root.empty();
      this.renderHeader(root);
      this.renderSignedOut(root);
      return;
    }
    this.skeleton ??= this.buildSkeleton(root);
    const focusKey = this.focusedKey();
    this.refreshSignedIn(this.skeleton);
    this.restoreFocus(focusKey);
  }

  /** Rebuilt controls carry a stable key so an update can hand focus to the new element. */
  private focusedKey(): string | null {
    const active = this.contentEl.doc.activeElement;
    if (active === null || !this.contentEl.contains(active)) return null;
    return active.getAttribute(FOCUS_KEY);
  }

  private restoreFocus(key: string | null): void {
    if (key === null) return;
    const target = Array.from(this.contentEl.querySelectorAll<HTMLElement>(`[${FOCUS_KEY}]`))
      .find((el) => el.getAttribute(FOCUS_KEY) === key);
    if (target !== undefined && this.contentEl.doc.activeElement !== target) target.focus({ preventScroll: true });
  }

  private renderHeader(root: HTMLElement): void {
    const header = root.createDiv({ cls: 'akashic-panel-header' });
    const icon = header.createSpan({ cls: 'akashic-panel-logo' });
    setIcon(icon, 'cloud');
    header.createEl('h2', { text: 'Akashic' });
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

  private buildSkeleton(root: HTMLElement): SignedInSkeleton {
    root.empty();
    this.panes.clear();
    this.handles.clear();
    this.renderHeader(root);
    const body = root.createDiv({ cls: 'akashic-panel-body' });
    const setup = body.createDiv({ cls: 'akashic-panel-setup' });
    const panes = body.createDiv({ cls: 'akashic-panel-panes' });
    for (const id of PANEL_SECTION_ORDER) {
      if (id !== PANEL_SECTION_ORDER[0]) this.handles.set(id, this.buildHandle(panes, id));
      this.panes.set(id, this.buildPane(panes, id));
    }
    const deleted = body.createDiv({ cls: 'akashic-panel-deleted' });
    const storage = root.createDiv({ cls: 'akashic-panel-storage' });
    const account = root.createDiv({ cls: 'akashic-panel-account' });
    this.applyLayout();
    return { setup, panes, deleted, storage, account };
  }

  private buildPane(parent: HTMLElement, id: PanelSectionId): PaneEls {
    const section = parent.createEl('section', { cls: 'akashic-panel-pane' });
    section.dataset.section = id;
    const header = section.createDiv({ cls: 'akashic-panel-section-header' });
    const toggle = header.createEl('button', { cls: 'akashic-panel-section-toggle' });
    const chevron = toggle.createSpan({ cls: 'akashic-panel-section-chevron' });
    toggle.createSpan({ cls: 'akashic-panel-section-title', text: sectionTitle(id) });
    const context = toggle.createSpan({ cls: 'akashic-panel-section-context' });
    const count = toggle.createSpan({ cls: 'akashic-panel-count' });
    toggle.addEventListener('click', () => this.toggleSection(id));
    if (id === 'invitations') {
      const refresh = header.createEl('button', { cls: 'clickable-icon' });
      refresh.type = 'button';
      refresh.setAttribute('aria-label', 'Refresh invitations');
      setIcon(refresh, 'refresh-cw');
      refresh.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.host.checkInvitations().catch(() => undefined);
      });
    }
    const body = section.createDiv({ cls: 'akashic-panel-pane-body' });
    return { section, toggle, chevron, context, count, body };
  }

  /** The handle above pane `id`; it trades height between `id` and the nearest open pane above. */
  private buildHandle(parent: HTMLElement, id: PanelSectionId): HTMLElement {
    const handle = parent.createDiv({ cls: 'akashic-panel-sash' });
    handle.dataset.section = id;
    handle.addEventListener('pointerdown', (event) => this.startDrag(id, event));
    handle.addEventListener('keydown', (event) => this.resizeWithKey(id, event));
    return handle;
  }

  private startDrag(id: PanelSectionId, event: PointerEvent): void {
    const handle = this.handles.get(id);
    const pair = this.measurePair(id);
    if (handle === undefined || pair === null || event.button !== 0 || this.endDrag !== null) return;
    event.preventDefault();
    const doc = handle.doc;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const panes = this.skeleton?.panes;
    // Only the pointer that started the drag moves or ends it; a second touch is ignored.
    const move = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId === pointerId) this.resizePanes(pair, moveEvent.clientY - startY);
    };
    const release = (endEvent: PointerEvent): void => {
      if (endEvent.pointerId === pointerId) end();
    };
    const end = (): void => {
      doc.removeEventListener('pointermove', move);
      doc.removeEventListener('pointerup', release);
      doc.removeEventListener('pointercancel', release);
      panes?.removeClass('is-resizing');
      handle.removeClass('is-dragging');
      this.endDrag = null;
      this.saveLayout();
    };
    doc.addEventListener('pointermove', move);
    doc.addEventListener('pointerup', release);
    doc.addEventListener('pointercancel', release);
    panes?.addClass('is-resizing');
    handle.addClass('is-dragging');
    this.endDrag = end;
  }

  private resizeWithKey(id: PanelSectionId, event: KeyboardEvent): void {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const pair = this.measurePair(id);
    if (pair === null) return;
    event.preventDefault();
    this.resizePanes(pair, event.key === 'ArrowDown' ? KEY_RESIZE_PX : -KEY_RESIZE_PX);
    this.saveLayout();
  }

  private measurePair(id: PanelSectionId): PanePair | null {
    const partner = handlePartner(this.openSections, id);
    if (partner === null) return null;
    const above = this.measurePane(partner);
    const below = this.measurePane(id);
    if (above === null || below === null) return null;
    return { aboveId: partner, belowId: id, above, below };
  }

  private measurePane(id: PanelSectionId): PaneMeasure | null {
    const pane = this.panes.get(id);
    if (pane === undefined) return null;
    return {
      weight: this.weights.get(id) ?? 1,
      height: pane.section.getBoundingClientRect().height,
      min: pane.toggle.getBoundingClientRect().height + MIN_PANE_BODY_PX,
    };
  }

  /** Applies a resize against the measurements taken when it began, so a drag tracks the pointer exactly. */
  private resizePanes(pair: PanePair, delta: number): void {
    const next = resizePair(pair.above, pair.below, delta);
    this.weights.set(pair.aboveId, next.above);
    this.weights.set(pair.belowId, next.below);
    this.applyWeights();
  }

  private refreshSignedIn(skeleton: SignedInSkeleton): void {
    skeleton.setup.empty();
    const pending = this.host.pendingSetup();
    if (pending !== null) {
      const setup = this.section(skeleton.setup, pending.name);
      for (const label of ['Resume', 'Cancel'] as const) {
        const button = keyed(setup.createEl('button', { text: label }), `setup:${label}`);
        button.disabled = this.setupBusy;
        button.addEventListener('click', () => { void this.finishSetup(label); });
      }
    }
    skeleton.deleted.empty();
    skeleton.panes.toggleClass('is-hidden', this.deletedOpen);
    if (this.deletedOpen) this.renderDeleted(skeleton.deleted);
    else {
      const activeRoot = this.syncPeopleRoot();
      for (const id of PANEL_SECTION_ORDER) this.refreshPane(id, activeRoot);
    }
    skeleton.storage.empty();
    this.renderStorage(skeleton.storage);
    skeleton.account.empty();
    this.renderAccountBar(skeleton.account);
  }

  private refreshPane(id: PanelSectionId, activeRoot: RootView | undefined): void {
    const pane = this.panes.get(id);
    if (pane === undefined) return;
    pane.context.setText(id === 'people' && activeRoot !== undefined ? `· ${this.openItemName(activeRoot)}` : '');
    pane.count.setText(this.sectionCount(id, this.openSections.has(id)));
    // Emptying a scrolled container clamps its scrollTop to 0 in a browser; put it back after the refill.
    const scrollTop = pane.body.scrollTop;
    pane.body.empty();
    if (id === 'transfers') this.renderTransfers(pane.body, activeRoot);
    else if (id === 'invitations') this.renderInvitations(pane.body);
    else this.renderPeople(pane.body, activeRoot);
    pane.body.scrollTop = scrollTop;
  }

  /** Puts the open set and weights on the persistent panes; transitions run only when a value changes. */
  private applyLayout(): void {
    for (const [id, pane] of this.panes) {
      const open = this.openSections.has(id);
      pane.section.toggleClass('is-open', open);
      const expanded = String(open);
      pane.toggle.setAttribute('aria-expanded', expanded);
      pane.toggle.ariaExpanded = expanded;
      setIcon(pane.chevron, open ? 'chevron-down' : 'chevron-right');
      // A collapsed body stays in the DOM for the animation but must not take focus or reach assistive tech.
      if (open) pane.body.removeAttribute('inert');
      else pane.body.setAttribute('inert', '');
    }
    this.applyWeights();
  }

  private applyWeights(): void {
    for (const [id, pane] of this.panes) {
      const weight = this.weights.get(id);
      if (weight !== undefined) pane.section.setCssProps({ '--akashic-section-weight': String(weight) });
    }
    for (const [id, handle] of this.handles) {
      const partner = handlePartner(this.openSections, id);
      handle.toggleClass('is-active', partner !== null);
      if (partner === null) {
        for (const name of ['role', 'aria-orientation', 'aria-label', 'aria-valuenow', 'tabindex']) {
          handle.removeAttribute(name);
        }
        handle.setAttribute('aria-hidden', 'true');
        continue;
      }
      const above = this.weights.get(partner) ?? 1;
      const below = this.weights.get(id) ?? 1;
      handle.removeAttribute('aria-hidden');
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-orientation', 'horizontal');
      handle.setAttribute('aria-label', 'Resize');
      handle.setAttribute('aria-valuenow', String(Math.round(100 * above / (above + below))));
      handle.setAttribute('tabindex', '0');
    }
  }

  private saveLayout(): void {
    const collapsed = PANEL_SECTION_ORDER.filter((id) => !this.openSections.has(id));
    this.host.app.saveLocalStorage(PANEL_SECTIONS_KEY, collapsed);
    this.host.app.saveLocalStorage(PANEL_WEIGHTS_KEY, weightsToStorage(this.weights));
  }

  private renderTransfers(section: HTMLElement, activeRoot: RootView | undefined): void {
    const pending = this.host.uiState.roots
      .filter((root) => root.notUploaded > 0)
      .sort((left, right) => Number(right === activeRoot) - Number(left === activeRoot));
    for (const root of pending) {
      const line = section.createDiv({ cls: 'akashic-panel-line' });
      line.createSpan({ cls: 'akashic-panel-file-name', text: root.name });
      line.createSpan({ cls: 'akashic-panel-value', text: `${root.notUploaded} not uploaded` });
    }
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
    // Root startup can itself be waiting on one of these paused downloads.
    const paused = this.host.uiState.transfers.some((transfer) => transfer.state === 'paused');
    const pause = keyed(section.createEl('button', { text: paused ? 'Resume all' : 'Pause all' }), 'transfers:pause');
    pause.addEventListener('click', () => {
      if (paused) this.host.resumeTransfers();
      else this.host.pauseTransfers();
    });
  }

  private renderInvitations(section: HTMLElement): void {
    const visibleInvitations = this.visibleInvitations();
    for (const invitation of visibleInvitations) {
      const card = section.createDiv({ cls: 'akashic-panel-card' });
      card.createDiv({
        cls: 'akashic-panel-line',
        text: `${invitation.fromName} shared “${invitation.vaultName}” with you as ${invitation.role}`,
      });
      const actions = card.createDiv({ cls: 'akashic-panel-actions' });
      const accept = keyed(actions.createEl('button', { cls: 'mod-cta', text: 'Accept' }), `invitation:${invitation.id}:accept`);
      accept.disabled = this.host.invitationActions.inFlight(invitation.id);
      accept.addEventListener('click', () => {
        void this.host.invitationActions.answer(invitation.id, true);
      });
      const decline = keyed(actions.createEl('button', { text: 'Decline' }), `invitation:${invitation.id}:decline`);
      decline.disabled = this.host.invitationActions.inFlight(invitation.id);
      decline.addEventListener('click', () => {
        void this.host.invitationActions.answer(invitation.id, false);
      });
    }
  }

  private visibleInvitations(): readonly Invitation[] {
    return this.host.invitationActions.visible(this.host.uiState.invitations);
  }

  private syncPeopleRoot(): RootView | undefined {
    const path = this.host.activeFilePath();
    const rootId = path === null ? null : this.host.uiState.rootIdForPath(path);
    if (rootId !== this.peopleRootId) {
      this.peopleRootId = rootId;
      this.people = [];
      const generation = ++this.peopleGeneration;
      if (rootId !== null) void this.loadPeople(rootId, generation);
    }
    return this.activePeopleRoot();
  }

  private activePeopleRoot(): RootView | undefined {
    return this.peopleRootId === null ? undefined
      : this.host.uiState.roots.find(({ rootId }) => rootId === this.peopleRootId);
  }

  private renderPeople(section: HTMLElement, activeRoot: RootView | undefined): void {
    const account = this.host.uiState.account;
    for (const person of ownersFirst(this.people)) {
      const access = personAccess(person, false);
      const canManage = activeRoot !== undefined && managesPeople(activeRoot)
        && person.role !== 'owner' && account.kind === 'signed-in'
        && person.userId !== account.userId && (access.roles.length > 0 || access.removable);
      const line = canManage
        ? keyed(section.createEl('button', { cls: 'akashic-panel-person' }), `person:${person.userId}`)
        : section.createDiv({ cls: 'akashic-panel-person' });
      if (canManage) (line as HTMLButtonElement).disabled = this.personAccessBusy;
      line.createSpan({ cls: 'akashic-panel-avatar', text: initial(person.displayName) });
      line.createSpan({ text: person.displayName });
      if (access.floor !== null) {
        const lock = line.createSpan({ cls: 'akashic-panel-lock' });
        lock.setAttribute('aria-label', 'Access from a folder above');
        setIcon(lock, 'lock');
      }
      line.createSpan({ cls: 'akashic-panel-value', text: person.role });
      if (canManage) {
        line.addEventListener('click', (event) => {
          if (this.personAccessBusy) return;
          this.openPersonMenu(event as MouseEvent, activeRoot.rootId, person);
        });
      }
    }
    if (activeRoot !== undefined && canShare(activeRoot)) {
      const share = keyed(section.createEl('button', { cls: 'mod-cta akashic-panel-share' }), 'people:share');
      const icon = share.createSpan({ cls: 'akashic-panel-share-icon' });
      setIcon(icon, 'share');
      share.createSpan({ text: 'Share' });
      share.addEventListener('click', () => {
        const target = this.shareTarget(activeRoot);
        if (target !== null) this.host.openShareTarget(target);
      });
    }
  }

  /** The open file relative to its root; the root's own name when the file is the root top. */
  private openItem(root: RootView): { rel: string; name: string } | null {
    const path = this.host.activeFilePath();
    if (path === null) return null;
    const rel = path === root.path ? '' : root.path === '' ? path : path.startsWith(`${root.path}/`)
      ? path.slice(root.path.length + 1) : null;
    if (rel === null) return null;
    const base = fileName(path);
    return { rel, name: base.toLocaleLowerCase().endsWith('.md') ? base.slice(0, -3) : base };
  }

  private openItemName(root: RootView): string {
    return this.openItem(root)?.name ?? root.name;
  }

  private shareTarget(root: RootView): ShareTarget | null {
    const item = this.openItem(root);
    return item === null ? null
      : { rootId: root.rootId, rel: item.rel, name: item.name, kind: item.rel === '' ? root.kind : 'file' };
  }

  private openPersonMenu(event: MouseEvent, rootId: string, person: Person): void {
    if (this.personAccessBusy) return;
    const generation = this.currentGeneration();
    const menu = new Menu();
    const root = this.activePeopleRoot();
    const access = personAccess(person, false);
    const roles = root !== undefined && canShare(root) ? access.roles : [];
    if (roles.length === 0 && !access.removable) return;
    if (roles.length > 0) {
      for (const role of roles) {
        menu.addItem((item) => item
          .setTitle(roleLabel(role))
          .setChecked(person.role === role)
          .setDisabled(this.personAccessBusy)
          .onClick(() => {
            // Back to the folder's role: end the raise; the folder's access remains.
            if (access.lowerToFloorRemoves && role === access.floor) {
              void this.runPersonAccessChange(rootId, generation,
                () => this.host.removePerson(rootId, person.userId, generation),
                `${person.displayName} is now ${withArticle(role)}.`);
            } else void this.changePersonRole(rootId, person, role, generation);
          }));
      }
      if (access.removable) menu.addSeparator();
    }
    if (!access.removable) {
      menu.showAtMouseEvent(event);
      return;
    }
    menu
      .addItem((item) => item
        .setTitle('Remove access')
        .setIcon('user-minus')
        .setWarning(true)
        .setDisabled(this.personAccessBusy)
        .onClick(() => { void this.removePerson(rootId, person, generation); }))
      .showAtMouseEvent(event);
  }

  private async changePersonRole(
    rootId: string,
    person: Person,
    role: ShareRole,
    generation: number,
  ): Promise<void> {
    const root = this.activePeopleRoot();
    if (root === undefined || !canShare(root)) return;
    await this.runPersonAccessChange(
      rootId,
      generation,
      () => this.host.changePersonRole(rootId, person.userId, role, generation),
      `${person.displayName} is now ${withArticle(role)}.`,
    );
  }

  private async removePerson(
    rootId: string,
    person: Person,
    generation: number,
  ): Promise<void> {
    await this.runPersonAccessChange(
      rootId,
      generation,
      () => this.host.removePerson(rootId, person.userId, generation),
      `Removed ${person.displayName}.`,
    );
  }

  private async runPersonAccessChange(
    rootId: string,
    generation: number,
    change: () => Promise<void>,
    successNotice: string,
  ): Promise<void> {
    if (this.personAccessBusy || !this.personContextCurrent(rootId, generation)) return;
    const request = ++this.personAccessRequest;
    this.personAccessBusy = true;
    this.personAccessRefresh = null;
    this.render();
    let failed = false;
    try {
      await change();
    } catch (error) {
      failed = true;
      if (this.personAccessCurrent(request, rootId, generation)) {
        new Notice(error instanceof SyncApiError && error.kind === 'role_inherited'
          ? ROLE_INHERITED_MESSAGE : 'Could not change access. Try again.');
        await this.reloadPeopleAfterRefusal(rootId, generation);
      }
    }
    if (request !== this.personAccessRequest) return;
    const refresh = this.currentPersonAccessRefresh();
    if (refresh !== null) await refresh;
    if (request !== this.personAccessRequest) return;
    this.personAccessBusy = false;
    this.personAccessRefresh = null;
    if (this.isCurrent(generation)) this.render();
    if (!failed && this.personContextCurrent(rootId, generation)) {
      new Notice(successNotice);
    }
  }

  private personAccessCurrent(request: number, rootId: string, generation: number): boolean {
    return request === this.personAccessRequest
      && this.personAccessBusy && this.personContextCurrent(rootId, generation);
  }

  private currentPersonAccessRefresh(): Promise<void> | null {
    return this.personAccessRefresh;
  }

  private async reloadPeopleAfterRefusal(rootId: string, accountGeneration: number): Promise<void> {
    if (!this.personContextCurrent(rootId, accountGeneration)) return;
    const generation = ++this.peopleGeneration;
    let people: Awaited<ReturnType<AkashicUiStateReader['peopleFor']>>;
    try {
      people = await this.host.uiState.peopleFor(rootId);
    } catch {
      return;
    }
    if (
      !this.personContextCurrent(rootId, accountGeneration)
      || generation !== this.peopleGeneration
    ) return;
    this.people = people;
    this.render();
  }

  private renderStorage(section: HTMLElement): void {
    const line = section.createDiv({ cls: 'akashic-panel-storage-line' });
    line.createSpan({ cls: 'akashic-panel-storage-title', text: 'Storage' });
    const storage = this.host.uiState.storage;
    if (storage !== null) {
      line.createSpan({
        cls: 'akashic-panel-storage-value',
        text: `${formatBytes(storage.used)} of ${formatBytes(storage.total)}`,
      });
    }
    const progress = section.createEl('progress');
    progress.max = Math.max(storage?.total ?? 0, 1);
    progress.value = storage?.used ?? 0;
  }

  private renderDeleted(parent: HTMLElement): void {
    const section = this.section(parent, 'Deleted Akashic folders');
    const back = keyed(section.createEl('button', { text: 'Back' }), 'deleted:back');
    back.addEventListener('click', () => {
      this.deletedOpen = false;
      this.render();
    });
    if (this.deletedRoots === null) return;
    for (const root of this.deletedRoots) {
      const row = section.createDiv({ cls: 'akashic-panel-line' });
      row.createSpan({ text: root.name });
      const restore = keyed(row.createEl('button', { text: 'Restore' }), `deleted:restore:${root.id}`);
      restore.disabled = this.restoringRoots.has(root.id);
      restore.addEventListener('click', () => { void this.restoreRoot(root); });
    }
  }

  private renderAccountBar(bar: HTMLElement): void {
    const account = this.host.uiState.account;
    if (account.kind !== 'signed-in') return;
    bar.createSpan({ cls: 'akashic-panel-avatar', text: initial(account.displayName) });
    const identity = bar.createDiv({ cls: 'akashic-panel-identity' });
    identity.createSpan({ cls: 'akashic-panel-account-name', text: account.displayName });
    identity.createSpan({ cls: 'akashic-panel-device', text: account.deviceName });
    const devices = keyed(bar.createEl('button', { cls: 'clickable-icon' }), 'account:devices');
    devices.type = 'button';
    devices.setAttribute('aria-label', 'Devices');
    setIcon(devices, 'smartphone');
    devices.addEventListener('click', () => this.host.openDevicesModal());
    const settings = keyed(bar.createEl('button', { cls: 'clickable-icon' }), 'account:settings');
    settings.type = 'button';
    settings.setAttribute('aria-label', 'Akashic settings');
    setIcon(settings, 'settings');
    settings.addEventListener('click', () => this.host.openSettings());
    const more = keyed(bar.createEl('button', { cls: 'clickable-icon' }), 'account:menu');
    more.type = 'button';
    more.setAttribute('aria-label', 'Account menu');
    setIcon(more, 'more-horizontal');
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

  private sectionCount(id: PanelSectionId, expanded: boolean): string {
    if (id === 'invitations') return countText(this.visibleInvitations().length);
    if (id === 'people') return countText(this.people.length);
    const count = this.host.uiState.transfers.length;
    if (count === 0) return '';
    if (expanded || this.host.uiState.overall.total <= 0) return String(count);
    const { done, total } = this.host.uiState.overall;
    const percent = Math.min(100, Math.max(0, Math.round(100 * done / total)));
    return `${count} · ${percent}%`;
  }

  private toggleSection(id: PanelSectionId): void {
    if (this.openSections.has(id)) this.openSections.delete(id);
    else this.openSections.add(id);
    this.weights = normalizeWeights(this.weights, this.openSections);
    this.applyLayout();
    this.saveLayout();
    this.render();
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
    this.personAccessBusy = false;
    this.personAccessRefresh = null;
    this.personAccessRequest++;
    this.addRootsRequest = 0;
    this.trashRequest = 0;
    this.restoringRoots.clear();
    this.addRootsModal?.close();
    this.addRootsModal = null;
  }

  private consumeChange(change: AkashicUiChange): void {
    if (
      change.type !== 'people' || change.generation !== this.host.uiState.generation
      || this.peopleRootId === null || (change.rootId !== null && change.rootId !== this.peopleRootId)
    ) return;
    const generation = ++this.peopleGeneration;
    const refresh = this.loadPeople(this.peopleRootId, generation);
    if (this.personAccessBusy) this.personAccessRefresh = refresh;
    void refresh;
  }

  private currentGeneration(): number {
    return this.accountGeneration ?? this.host.uiState.generation;
  }

  private isCurrent(generation: number): boolean {
    return this.accountGeneration === generation && this.host.uiState.generation === generation;
  }

  private personContextCurrent(rootId: string, generation: number): boolean {
    const account = this.host.uiState.account;
    const root = this.activePeopleRoot();
    const activePath = this.host.activeFilePath();
    const activeRootId = activePath === null ? null : this.host.uiState.rootIdForPath(activePath);
    return this.isCurrent(generation) && this.peopleRootId === rootId
      && activeRootId === rootId && root?.rootId === rootId
      && managesPeople(root) && account.kind === 'signed-in';
  }

  private requireCurrent(generation: number): void {
    if (!this.isCurrent(generation)) throw new Error('Akashic account changed');
  }
}

/** Removal only reduces access, so any effective manager may remove a person.
 * Invites and role changes follow `canShare` (owner ruling B5). */
function managesPeople(root: RootView): boolean {
  return root.role === 'owner' || root.role === 'manager';
}

function sectionTitle(id: PanelSectionId): string {
  if (id === 'transfers') return 'Transfers';
  if (id === 'invitations') return 'Invitations';
  return 'People';
}

function countText(count: number): string {
  return count === 0 ? '' : String(count);
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function initial(name: string): string {
  return [...name.trim()][0]?.toLocaleUpperCase() ?? '—';
}
