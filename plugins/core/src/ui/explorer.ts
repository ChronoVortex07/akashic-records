import { setIcon } from 'obsidian';

import type { Invitation } from '../sync/contract';
import type { InvitationActions } from '../sync/invitationActions';
import type { FileSyncBadgeState, SyncEngine } from '../sync/engine';
import { awarenessNames, roleRank, rootForPath } from './presenceProjection';
import type { AkashicUiChange, AkashicUiStateReader, OverallState, RootView } from './uiState';

export interface ExplorerSyncSource {
  badgeFor: SyncEngine['badgeFor'];
  nodeIdForPath: SyncEngine['nodeIdForPath'];
  downloadFile: SyncEngine['downloadFile'];
  awareness: SyncEngine['awareness'];
  subscribe: SyncEngine['subscribe'];
  subscribeNodes: SyncEngine['subscribeNodes'];
  subscribeAwareness: SyncEngine['subscribeAwareness'];
}

export interface ExplorerActions {
  openPanel(): void;
  newNote(path: string, generation: number): Promise<void>;
  newFolder(path: string, generation: number): Promise<void>;
  share(path: string, generation: number): void;
  more(path: string, generation: number, event: MouseEvent): void;
  /** Creates the `Shared with me` folder when it does not exist; never removes anything. */
  ensureSharedFolder(): void | Promise<void>;
  checkInvitations(): Promise<void>;
  watchInvitations(folder: HTMLElement): () => void;
}

const EXPLORER_SELECTOR = '.nav-files-container';
const ROW_SELECTOR = '.nav-file-title, .nav-folder-title';
const INJECTED_SELECTOR = '[data-akashic-explorer]';
const ACTIVE_CLASS = 'akashic-explorer-active';
const ITEM_CLASS = 'akashic-explorer-item';
const ICON_CLASS = 'akashic-explorer-icon';
const BADGE_CLASS = 'akashic-explorer-badge';
const LOCAL_BADGE_CLASS = 'akashic-explorer-badge-local';
const ACTIONS_CLASS = 'akashic-explorer-actions';
const INVITE_BADGE_CLASS = 'akashic-explorer-badge-invitations';
const SHARED_FOLDER = 'Shared with me';
const INVITATIONS_CLASS = 'akashic-explorer-invitations';
const CARDS_CLASS = 'akashic-explorer-cards';
const PHONE_WIDTH = 600;

/** Public-DOM file-explorer integration. All lookups fail soft when Obsidian recycles markup. */
export class Explorer {
  private engine: ExplorerSyncSource | null = null;
  private observer: MutationObserver | null = null;
  private offState: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private offNodes: (() => void) | null = null;
  private offAwareness: (() => void) | null = null;
  private readonly rowEvents = new Map<HTMLElement, { enter: () => void; leave: () => void }>();
  private readonly hovered = new Set<HTMLElement>();
  private readonly people = new Map<string, number | Promise<void>>();
  private readonly presence = new Map<string, readonly string[]>();
  private readonly presenceRequests = new Set<string>();
  private offInvitations: (() => void) | null = null;
  private resize: (() => void) | null = null;
  private folderRequested = false;
  private readonly sharedFolders = new Map<HTMLElement, (() => void) | null>();
  private started = false;

  constructor(
    private readonly document: Document,
    private readonly state: AkashicUiStateReader,
    private readonly actions: ExplorerActions,
    private readonly invitations: InvitationActions | null = null,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.offState = this.state.subscribe((change) => {
      this.consumeChange(change);
      this.prunePeople();
      this.refresh();
    });
    this.offInvitations = this.invitations?.subscribe(() => this.refresh()) ?? null;
    const view = this.document.defaultView;
    if (view !== null && view !== undefined) {
      this.resize = () => this.refresh();
      view.addEventListener('resize', this.resize);
    }
    const Observer = this.document.defaultView?.MutationObserver;
    const target = this.document.body ?? this.document.documentElement;
    if (Observer !== undefined && target !== null) {
      this.observer = new Observer(() => this.refresh());
      this.observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-path'],
      });
    }
    this.refresh();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.observer?.disconnect();
    this.observer = null;
    this.offState?.();
    this.offState = null;
    this.offInvitations?.();
    this.offInvitations = null;
    if (this.resize !== null) this.document.defaultView?.removeEventListener('resize', this.resize);
    this.resize = null;
    this.folderRequested = false;
    for (const hide of this.sharedFolders.values()) hide?.();
    this.sharedFolders.clear();
    this.detachEngine();
    this.engine = null;
    for (const [row, events] of this.rowEvents) {
      row.removeEventListener('mouseenter', events.enter);
      row.removeEventListener('mouseleave', events.leave);
      this.clearRow(row);
    }
    this.rowEvents.clear();
    this.hovered.clear();
    this.people.clear();
    const body = this.document.body;
    if (body !== null && body !== undefined) {
      for (const node of body.querySelectorAll(INJECTED_SELECTOR)) node.remove();
      for (const row of body.querySelectorAll<HTMLElement>(`.${ITEM_CLASS}`)) row.classList.remove(ITEM_CLASS);
      for (const explorer of body.querySelectorAll<HTMLElement>(EXPLORER_SELECTOR)) {
        explorer.classList.remove(ACTIVE_CLASS);
      }
    }
  }

  setEngine(engine: ExplorerSyncSource | null): void {
    if (engine === this.engine) {
      this.refresh();
      return;
    }
    this.detachEngine();
    this.engine = engine;
    this.presence.clear();
    this.presenceRequests.clear();
    if (engine !== null) {
      const refreshPresence = (): void => {
        this.presence.clear();
        this.presenceRequests.clear();
        this.refresh();
      };
      this.offStatus = engine.subscribe(() => this.refresh());
      this.offNodes = engine.subscribeNodes(refreshPresence);
      this.offAwareness = engine.subscribeAwareness(refreshPresence);
    }
    this.refresh();
  }

  refresh(): void {
    if (!this.started) return;
    const body = this.document.body;
    if (body === null || body === undefined) return;
    const current = new Set<HTMLElement>();
    for (const explorer of body.querySelectorAll<HTMLElement>(EXPLORER_SELECTOR)) {
      explorer.classList.toggle(ACTIVE_CLASS, this.state.roots.length > 0);
      this.renderSummary(explorer);
      for (const row of explorer.querySelectorAll<HTMLElement>(ROW_SELECTOR)) this.decorate(row);
      const title = explorer.querySelector<HTMLElement>(`.nav-folder-title[data-path="${SHARED_FOLDER}"]`);
      const folder = title?.parentElement ?? null;
      if (folder !== null && title !== null) {
        current.add(folder);
        this.trackSharedFolder(folder, title);
      }
      this.renderInvitations(explorer, folder);
    }
    for (const [folder, hide] of this.sharedFolders) {
      if (current.has(folder)) continue;
      hide?.();
      this.sharedFolders.delete(folder);
    }
    this.requestSharedFolder();
  }

  private waiting(): Invitation[] {
    return this.invitations?.visible(this.state.invitations) ?? [];
  }

  /** Asks once per waiting episode for the folder the invitations sit under. */
  private requestSharedFolder(): void {
    if (this.waiting().length === 0) {
      this.folderRequested = false;
      return;
    }
    if (this.folderRequested) return;
    this.folderRequested = true;
    void Promise.resolve(this.actions.ensureSharedFolder()).catch(() => {
      this.folderRequested = false;
    });
  }

  private trackSharedFolder(folder: HTMLElement, title: HTMLElement): void {
    // Observe collapse attributes only on this folder, never our own badge and action classes.
    this.observer?.observe(folder, { attributes: true, attributeFilter: ['class'] });
    this.observer?.observe(title, { attributes: true, attributeFilter: ['aria-expanded'] });
    const previous = this.sharedFolders.get(folder);
    if (folder.classList.contains('is-collapsed') || title.getAttribute('aria-expanded') === 'false') {
      previous?.();
      this.sharedFolders.set(folder, null);
    } else if (previous === null || previous === undefined) {
      this.sharedFolders.set(folder, this.actions.watchInvitations(folder));
      // An initially expanded or recycled row is not an expand action.
      if (previous === null) void this.actions.checkInvitations().catch(() => undefined);
    }
  }

  private renderInvitations(explorer: HTMLElement, folder: HTMLElement | null): void {
    const invitations = this.invitations;
    const waiting = this.waiting();
    const phone = (this.document.defaultView?.innerWidth ?? PHONE_WIDTH + 1) < PHONE_WIDTH;
    const signature = JSON.stringify([
      phone,
      waiting.map((invitation) => [
        invitation.id, invitation.fromName, invitation.vaultName, invitations?.inFlight(invitation.id) ?? false,
      ]),
    ]);
    // Rows go under the folder's own children; phone cards close the drawer.
    const children = folder?.querySelector<HTMLElement>(':scope > .nav-folder-children') ?? null;
    const holder = phone || waiting.length === 0 ? explorer : children;
    const className = phone ? CARDS_CLASS : INVITATIONS_CLASS;
    for (const stale of explorer.querySelectorAll<HTMLElement>(`.${INVITATIONS_CLASS}, .${CARDS_CLASS}`)) {
      if (waiting.length > 0 && stale.dataset.state === signature && stale.parentElement === holder
        && stale.classList.contains(className)) continue;
      stale.remove();
    }
    if (invitations === null || waiting.length === 0 || holder === null) return;
    if (holder.querySelector(`:scope > .${className}`) !== null) return;
    const list = this.document.createElement('div');
    list.className = className;
    list.dataset.state = signature;
    markInjected(list);
    for (const invitation of waiting) list.append(this.invitationRow(invitation, phone, invitations));
    if (phone) holder.append(list);
    else holder.prepend(list);
  }

  private invitationRow(invitation: Invitation, phone: boolean, invitations: InvitationActions): HTMLElement {
    const row = this.document.createElement('div');
    row.className = phone ? 'akashic-explorer-card' : 'akashic-explorer-invitation';
    markInjected(row);
    const name = this.document.createElement('span');
    name.className = phone ? 'akashic-explorer-card-text' : 'akashic-explorer-invitation-name';
    name.textContent = phone
      ? `${invitation.fromName} shared “${invitation.vaultName}” with you`
      : `${invitation.fromName} · ${invitation.vaultName}`;
    const buttons = this.document.createElement('span');
    buttons.className = 'akashic-explorer-invitation-actions';
    const busy = invitations.inFlight(invitation.id);
    for (const accept of [true, false]) {
      const button = this.document.createElement('button');
      button.type = 'button';
      button.textContent = accept ? 'Accept' : 'Decline';
      if (accept) button.classList.add('mod-cta');
      button.disabled = busy;
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        void invitations.answer(invitation.id, accept);
      });
      buttons.append(button);
    }
    row.append(name, buttons);
    return row;
  }

  private renderInvitationBadge(row: HTMLElement, count: number): void {
    for (const node of row.querySelectorAll(`:scope > ${INJECTED_SELECTOR}`)) {
      if (!node.classList.contains(INVITE_BADGE_CLASS)) node.remove();
    }
    row.classList.remove(ITEM_CLASS);
    const signature = `${SHARED_FOLDER}:${count}`;
    let badge = row.querySelector<HTMLElement>(`:scope > .${INVITE_BADGE_CLASS}`);
    if (badge?.dataset.state === signature) return;
    badge?.remove();
    badge = this.document.createElement('span');
    badge.classList.add(BADGE_CLASS, INVITE_BADGE_CLASS);
    badge.dataset.state = signature;
    badge.setAttribute('aria-label', `${count} new`);
    badge.textContent = `${count} new`;
    markInjected(badge);
    row.append(badge);
  }

  private renderSummary(explorer: HTMLElement): void {
    let summary = explorer.querySelector<HTMLButtonElement>(':scope > .akashic-explorer-summary');
    if (summary === null) {
      summary = this.document.createElement('button');
      summary.type = 'button';
      summary.className = 'akashic-explorer-summary';
      markInjected(summary);
      summary.addEventListener('click', () => this.actions.openPanel());
      explorer.prepend(summary);
    }
    const { state, done, total } = this.state.overall;
    const percent = progressPercent(done, total);
    const signature = `${state}:${done}:${total}`;
    if (summary.dataset.state === signature) return;
    summary.dataset.state = signature;
    summary.replaceChildren();
    const line = this.document.createElement('span');
    line.className = 'akashic-explorer-summary-line';
    const icon = this.document.createElement('span');
    icon.className = 'akashic-explorer-summary-icon';
    setIcon(icon, state === 'syncing' ? 'refresh-cw' : state === 'error' ? 'circle-alert' : 'cloud');
    const label = this.document.createElement('span');
    label.textContent = `${overallLabel(state)}${percent === null ? '' : ` · ${percent}%`}`;
    line.append(icon, label);
    summary.append(line);
    if (total > 0) {
      const progress = this.document.createElement('progress');
      progress.max = total;
      progress.value = Math.max(0, Math.min(total, done));
      summary.append(progress);
    }
    summary.setAttribute('aria-label', `${label.textContent}. Open the Akashic panel`);
  }

  private decorate(row: HTMLElement): void {
    this.bindRow(row);
    const path = row.dataset.path;
    const root = path === undefined ? null : rootForPath(this.state, path);
    if (path === undefined) {
      this.clearRow(row);
      return;
    }
    const waiting = path === SHARED_FOLDER && root === null ? this.waiting().length : 0;
    if (waiting > 0) {
      this.renderInvitationBadge(row, waiting);
      return;
    }
    if (root === null) {
      if (this.state.isLocalItem(path)) this.renderLocalBadge(row, path);
      else this.clearRow(row);
      return;
    }
    row.classList.add(ITEM_CLASS);
    const folder = row.classList.contains('nav-folder-title');
    this.renderIcon(row, path, folder);
    if (folder && this.hovered.has(row)) this.renderActions(row, path, root);
    else this.renderBadge(row, path, root);
    if (path === root.path) this.loadPeople(root);
    this.loadPresence(path);
  }

  private renderIcon(row: HTMLElement, path: string, folder: boolean): void {
    const signature = `${path}:${folder ? 'folder' : 'file'}`;
    let icon = row.querySelector<HTMLElement>(`:scope > .${ICON_CLASS}`);
    if (icon?.dataset.state === signature) return;
    icon?.remove();
    icon = this.document.createElement('span');
    icon.className = ICON_CLASS;
    icon.dataset.state = signature;
    icon.setAttribute('aria-hidden', 'true');
    markInjected(icon);
    setIcon(icon, folder ? 'folder-sync' : 'file');
    row.prepend(icon);
  }

  private renderBadge(row: HTMLElement, path: string, root: RootView): void {
    row.querySelector(`:scope > .${ACTIONS_CLASS}`)?.remove();
    const view = this.badgeView(path, root);
    const existing = row.querySelector<HTMLElement>(`:scope > .${BADGE_CLASS}`);
    if (view === null) {
      existing?.remove();
      return;
    }
    const signature = JSON.stringify([path, view.icon, view.text, view.label, view.download]);
    if (existing?.dataset.state === signature) return;
    existing?.remove();
    const badge = this.document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.dataset.path = path;
    badge.dataset.state = signature;
    badge.setAttribute('aria-label', view.label);
    badge.setAttribute('role', 'img');
    markInjected(badge);
    const icon = this.document.createElement('span');
    setIcon(icon, view.icon);
    badge.append(icon);
    if (view.text !== '') badge.append(this.document.createTextNode(view.text));
    if (view.download) this.enableDownload(badge, path);
    row.append(badge);
  }

  private renderLocalBadge(row: HTMLElement, path: string): void {
    row.classList.remove(ITEM_CLASS);
    for (const node of row.querySelectorAll(`:scope > ${INJECTED_SELECTOR}`)) {
      if (!node.classList.contains(LOCAL_BADGE_CLASS)) node.remove();
    }
    const signature = `${path}:local`;
    let badge = row.querySelector<HTMLElement>(`:scope > .${LOCAL_BADGE_CLASS}`);
    if (badge?.dataset.state === signature) return;
    badge?.remove();
    badge = this.document.createElement('span');
    badge.classList.add(BADGE_CLASS, LOCAL_BADGE_CLASS);
    badge.dataset.path = path;
    badge.dataset.state = signature;
    badge.setAttribute('aria-label', 'Local');
    badge.setAttribute('role', 'img');
    badge.textContent = 'local';
    markInjected(badge);
    row.append(badge);
  }

  private badgeView(path: string, root: RootView): BadgeView | null {
    const syncBadge = this.engine?.badgeFor(path) ?? null;
    if (syncBadge !== null) return syncBadgeView(syncBadge);
    const present = this.presence.get(path) ?? [];
    if (present.length > 0) {
      return { icon: 'users', text: present.map(initial).join(''), label: `${present.join(', ')} here now`, download: false };
    }
    if (roleRank(root.role) === 0) return { icon: 'eye', text: 'view only', label: 'View only', download: false };
    const cached = this.people.get(this.peopleKey(root));
    const count = typeof cached === 'number' ? cached : 0;
    if (path === root.path && count > 1) {
      return { icon: 'users', text: String(count), label: `Shared with ${count} people`, download: false };
    }
    return null;
  }

  private renderActions(row: HTMLElement, path: string, root: RootView): void {
    row.querySelector(`:scope > .${BADGE_CLASS}`)?.remove();
    const signature = `${path}:${root.rootId}:${root.role}:${this.state.generation}`;
    const existing = row.querySelector<HTMLElement>(`:scope > .${ACTIONS_CLASS}`);
    if (existing?.dataset.state === signature) return;
    existing?.remove();
    const actions = this.document.createElement('span');
    actions.className = ACTIONS_CLASS;
    actions.dataset.state = signature;
    markInjected(actions);
    const generation = this.state.generation;
    const permission = roleRank(root.role);
    const add = (
      label: string,
      icon: string,
      minimum: number,
      run: (event: MouseEvent) => void,
    ): void => {
      const button = this.document.createElement('button');
      button.type = 'button';
      button.className = 'clickable-icon akashic-explorer-action';
      button.setAttribute('aria-label', label);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.liveRoot(path, root.rootId, generation, minimum)) run(event);
      });
      setIcon(button, icon);
      actions.append(button);
    };
    if (permission >= 1) {
      add('New note', 'file-plus-2', 1, () => { void this.actions.newNote(path, generation); });
      add('New folder', 'folder-plus', 1, () => { void this.actions.newFolder(path, generation); });
    }
    if (permission >= 2) {
      add('Share', 'share', 2, () => this.actions.share(path, generation));
    }
    add('More', 'more-horizontal', 0, (event) => this.actions.more(path, generation, event));
    row.append(actions);
  }

  private liveRoot(
    path: string,
    rootId: string,
    generation: number,
    minimum: number,
  ): boolean {
    if (generation !== this.state.generation) return false;
    const root = rootForPath(this.state, path);
    return root?.rootId === rootId && roleRank(root.role) >= minimum;
  }

  private bindRow(row: HTMLElement): void {
    if (this.rowEvents.has(row)) return;
    const enter = (): void => {
      this.hovered.add(row);
      this.decorate(row);
    };
    const leave = (): void => {
      this.hovered.delete(row);
      this.decorate(row);
    };
    row.addEventListener('mouseenter', enter);
    row.addEventListener('mouseleave', leave);
    this.rowEvents.set(row, { enter, leave });
  }

  private clearRow(row: HTMLElement): void {
    row.classList.remove(ITEM_CLASS);
    for (const node of row.querySelectorAll(`:scope > ${INJECTED_SELECTOR}`)) node.remove();
  }

  private loadPeople(root: RootView): void {
    const key = this.peopleKey(root);
    if (this.people.has(key)) return;
    const request = this.state.peopleFor(root.rootId).then((people) => {
      if (
        !this.started || this.people.get(key) !== request
        || !this.state.roots.some((current) => this.peopleKey(current) === key)
      ) return;
      this.people.set(key, people.length);
      this.refresh();
    }).catch(() => {
      if (this.people.get(key) === request) this.people.delete(key);
    });
    this.people.set(key, request);
  }

  private peopleKey(root: RootView): string {
    return `${this.state.generation}:${root.rootId}:${root.role}`;
  }

  private consumeChange(change: AkashicUiChange): void {
    if (!this.started || change.type !== 'people' || change.generation !== this.state.generation) return;
    if (change.rootId === null) {
      this.people.clear();
      return;
    }
    const root = this.state.roots.find((candidate) => candidate.rootId === change.rootId);
    if (root !== undefined) this.people.delete(this.peopleKey(root));
  }

  private prunePeople(): void {
    const current = new Set(this.state.roots.map((root) => this.peopleKey(root)));
    for (const key of this.people.keys()) if (!current.has(key)) this.people.delete(key);
  }

  private loadPresence(path: string): void {
    const engine = this.engine;
    if (engine === null || this.presence.has(path) || this.presenceRequests.has(path)) return;
    const generation = this.state.generation;
    this.presenceRequests.add(path);
    void engine.nodeIdForPath(path).then((nodeId) => {
      if (!this.started || engine !== this.engine || generation !== this.state.generation) return;
      this.presence.set(path, awarenessNames(nodeId === null ? null : engine.awareness(nodeId)));
      this.refresh();
    }).catch(() => undefined).finally(() => this.presenceRequests.delete(path));
  }

  private enableDownload(badge: HTMLElement, path: string): void {
    badge.classList.add('clickable-icon');
    badge.setAttribute('role', 'button');
    badge.tabIndex = 0;
    const download = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      void this.download(path);
    };
    badge.addEventListener('click', download);
    badge.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') download(event);
    });
  }

  private async download(path: string): Promise<void> {
    const engine = this.engine;
    if (engine === null) return;
    const nodeId = await engine.nodeIdForPath(path).catch(() => null);
    if (nodeId === null || engine !== this.engine) return;
    await engine.downloadFile(nodeId).catch(() => undefined);
  }

  private detachEngine(): void {
    this.offStatus?.(); this.offStatus = null;
    this.offNodes?.(); this.offNodes = null;
    this.offAwareness?.(); this.offAwareness = null;
  }
}

interface BadgeView {
  icon: string;
  text: string;
  label: string;
  download: boolean;
}

function syncBadgeView(state: FileSyncBadgeState): BadgeView {
  if (state.badge === 'not-uploaded') {
    return { icon: 'cloud-upload', text: '', label: 'Not uploaded', download: false };
  }
  if (state.badge === 'transferring' || state.badge === 'arriving') {
    const percent = Math.round(Math.max(0, Math.min(1, state.progress ?? 0)) * 100);
    const down = state.detail.startsWith('Downloading');
    return { icon: down ? 'download' : 'upload', text: `${down ? '↓' : '↑'} ${percent}%`, label: state.detail, download: false };
  }
  const icon = state.badge === 'not-downloaded' ? 'cloud-download'
    : state.badge === 'waiting-for-storage' ? 'clock-3'
      : state.badge === 'too-large' ? 'file-warning'
        : state.badge === 'not-synced' ? 'cloud-off' : 'circle-alert';
  return { icon, text: '', label: state.detail, download: state.badge === 'not-downloaded' };
}

function progressPercent(done: number, total: number): number | null {
  return total <= 0 ? null : Math.round(Math.max(0, Math.min(1, done / total)) * 100);
}

function overallLabel(state: OverallState): string {
  const labels: Record<OverallState, string> = {
    'signed-out': 'Not signed in',
    off: 'Not syncing',
    starting: 'Starting',
    syncing: 'Syncing',
    paused: 'Paused',
    synced: 'Synced',
    offline: 'Offline',
    error: 'Needs attention',
  };
  return labels[state];
}

function initial(name: string): string {
  return name.trim().slice(0, 1).toLocaleUpperCase();
}

function markInjected(element: HTMLElement): void {
  element.dataset.akashicExplorer = '';
}
