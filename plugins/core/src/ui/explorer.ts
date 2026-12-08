import { setIcon } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';

import type { FileSyncBadgeState, SyncEngine } from '../sync/engine';
import type { AkashicUiStateReader, OverallState, RootView } from './uiState';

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
  share(rootId: string, generation: number): void;
  more(path: string, generation: number, event: MouseEvent): void;
}

const EXPLORER_SELECTOR = '.nav-files-container';
const ROW_SELECTOR = '.nav-file-title, .nav-folder-title';
const INJECTED_SELECTOR = '[data-akashic-explorer]';
const ITEM_CLASS = 'akashic-explorer-item';
const ICON_CLASS = 'akashic-explorer-icon';
const BADGE_CLASS = 'akashic-explorer-badge';
const ACTIONS_CLASS = 'akashic-explorer-actions';

interface QueryRoot {
  querySelectorAll<E extends Element = Element>(selector: string): NodeListOf<E>;
}

function queryAll<E extends Element = Element>(root: ParentNode, selector: string): NodeListOf<E> {
  return (root as QueryRoot).querySelectorAll<E>(selector);
}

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
  private readonly people = new Map<string, number>();
  private readonly peopleRequests = new Set<string>();
  private readonly presence = new Map<string, readonly string[]>();
  private readonly presenceRequests = new Set<string>();
  private started = false;

  constructor(
    private readonly document: Document,
    private readonly state: AkashicUiStateReader,
    private readonly actions: ExplorerActions,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.offState = this.state.subscribe(() => {
      this.people.clear();
      this.peopleRequests.clear();
      this.refresh();
    });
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
    this.disconnectEngine();
    this.engine = null;
    for (const [row, events] of this.rowEvents) {
      row.removeEventListener('mouseenter', events.enter);
      row.removeEventListener('mouseleave', events.leave);
      this.clearRow(row);
    }
    this.rowEvents.clear();
    this.hovered.clear();
    const body = this.document.body;
    if (body !== null && body !== undefined) {
      for (const node of queryAll(body, INJECTED_SELECTOR)) node.remove();
      for (const row of queryAll<HTMLElement>(body, `.${ITEM_CLASS}`)) row.classList.remove(ITEM_CLASS);
    }
  }

  setEngine(engine: ExplorerSyncSource | null): void {
    if (engine === this.engine) {
      this.refresh();
      return;
    }
    this.disconnectEngine();
    this.engine = engine;
    this.presence.clear();
    this.presenceRequests.clear();
    if (engine !== null) {
      this.offStatus = engine.subscribe(() => this.refresh());
      this.offNodes = engine.subscribeNodes(() => {
        this.presence.clear();
        this.presenceRequests.clear();
        this.refresh();
      });
      this.offAwareness = engine.subscribeAwareness(() => {
        this.presence.clear();
        this.presenceRequests.clear();
        this.refresh();
      });
    }
    this.refresh();
  }

  refresh(): void {
    if (!this.started) return;
    const body = this.document.body;
    if (body === null || body === undefined) return;
    for (const explorer of queryAll<HTMLElement>(body, EXPLORER_SELECTOR)) {
      this.renderSummary(explorer);
      for (const row of explorer.querySelectorAll<HTMLElement>(ROW_SELECTOR)) this.decorate(row);
    }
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
    this.ensureRowEvents(row);
    const path = row.dataset.path;
    const root = path === undefined ? null : rootForPath(this.state, path);
    if (path === undefined || root === null) {
      this.clearRow(row);
      return;
    }
    row.classList.add(ITEM_CLASS);
    const folder = row.classList.contains('nav-folder-title');
    this.renderIcon(row, path, folder);
    if (folder && this.hovered.has(row)) this.renderActions(row, path, root);
    else this.renderBadge(row, path, root);
    if (path === root.path) this.requestPeople(root);
    this.requestPresence(path);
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
    setIcon(icon, folder ? 'folder-sync' : 'file-check-2');
    row.prepend(icon);
  }

  private renderBadge(row: HTMLElement, path: string, root: RootView): void {
    row.querySelector(`:scope > .${ACTIONS_CLASS}`)?.remove();
    const view = this.badgeView(path, root);
    const signature = JSON.stringify({ path, view });
    const existing = row.querySelector<HTMLElement>(`:scope > .${BADGE_CLASS}`);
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
    if (view.download) this.makeDownloadButton(badge, path);
    row.append(badge);
  }

  private badgeView(path: string, root: RootView): BadgeView {
    const syncBadge = this.engine?.badgeFor(path) ?? null;
    if (syncBadge !== null) return syncBadgeView(syncBadge);
    const present = this.presence.get(path) ?? [];
    if (present.length > 0) {
      return { icon: 'users', text: present.map(initial).join(''), label: `${present.join(', ')} here now`, download: false };
    }
    if (root.role === 'viewer') return { icon: 'eye', text: 'view only', label: 'View only', download: false };
    if (path === root.path && (this.people.get(root.rootId) ?? 0) > 1) {
      const count = this.people.get(root.rootId)!;
      return { icon: 'users', text: String(count), label: `Shared with ${count} people`, download: false };
    }
    if (root.state === 'starting') {
      return { icon: 'refresh-cw', text: '', label: 'Syncing', download: false };
    }
    return { icon: 'check', text: '', label: 'Synced', download: false };
  }

  private renderActions(row: HTMLElement, path: string, root: RootView): void {
    row.querySelector(`:scope > .${BADGE_CLASS}`)?.remove();
    const signature = `${path}:${root.rootId}:${this.state.generation}`;
    const existing = row.querySelector<HTMLElement>(`:scope > .${ACTIONS_CLASS}`);
    if (existing?.dataset.state === signature) return;
    existing?.remove();
    const actions = this.document.createElement('span');
    actions.className = ACTIONS_CLASS;
    actions.dataset.state = signature;
    markInjected(actions);
    const generation = this.state.generation;
    actions.append(
      this.actionButton('New note', 'file-plus-2', (event) => {
        event.stopPropagation();
        void this.actions.newNote(path, generation);
      }),
      this.actionButton('New folder', 'folder-plus', (event) => {
        event.stopPropagation();
        void this.actions.newFolder(path, generation);
      }),
      this.actionButton('Share', 'share', (event) => {
        event.stopPropagation();
        this.actions.share(root.rootId, generation);
      }),
      this.actionButton('More', 'more-horizontal', (event) => {
        event.stopPropagation();
        this.actions.more(path, generation, event);
      }),
    );
    row.append(actions);
  }

  private actionButton(label: string, icon: string, click: (event: MouseEvent) => void): HTMLButtonElement {
    const button = this.document.createElement('button');
    button.type = 'button';
    button.className = 'clickable-icon akashic-explorer-action';
    button.setAttribute('aria-label', label);
    button.addEventListener('click', click);
    setIcon(button, icon);
    return button;
  }

  private ensureRowEvents(row: HTMLElement): void {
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

  private requestPeople(root: RootView): void {
    if (this.people.has(root.rootId) || this.peopleRequests.has(root.rootId)) return;
    const generation = this.state.generation;
    this.peopleRequests.add(root.rootId);
    void this.state.peopleFor(root.rootId).then((people) => {
      if (!this.started || generation !== this.state.generation || !rootForId(this.state, root.rootId)) return;
      this.people.set(root.rootId, people.length);
      this.refresh();
    }).catch(() => undefined).finally(() => this.peopleRequests.delete(root.rootId));
  }

  private requestPresence(path: string): void {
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

  private makeDownloadButton(badge: HTMLElement, path: string): void {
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

  private disconnectEngine(): void {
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
  if (state.badge === 'transferring' || state.badge === 'arriving') {
    const percent = Math.round(Math.max(0, Math.min(1, state.progress ?? 0)) * 100);
    const down = state.detail.startsWith('Downloading');
    return { icon: down ? 'download' : 'upload', text: `${down ? '↓' : '↑'} ${percent}%`, label: state.detail, download: false };
  }
  const values: Record<Exclude<FileSyncBadgeState['badge'], 'transferring' | 'arriving'>, { icon: string; download: boolean }> = {
    'not-downloaded': { icon: 'cloud-download', download: true },
    'waiting-for-storage': { icon: 'clock-3', download: false },
    'too-large': { icon: 'file-warning', download: false },
    'not-synced': { icon: 'cloud-off', download: false },
    'needs-attention': { icon: 'circle-alert', download: false },
  };
  const value = values[state.badge];
  return { ...value, text: '', label: state.detail };
}

function awarenessNames(awareness: Awareness | null): readonly string[] {
  if (awareness === null) return [];
  const names = new Set<string>();
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const user: unknown = state.user;
    if (typeof user !== 'object' || user === null) continue;
    const name = (user as { name?: unknown }).name;
    if (typeof name === 'string' && name !== '') names.add(name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

function rootForPath(state: AkashicUiStateReader, path: string): RootView | null {
  const rootId = state.rootIdForPath(path);
  return rootId === null ? null : state.roots.find((root) => root.rootId === rootId) ?? null;
}

function rootForId(state: AkashicUiStateReader, rootId: string): boolean {
  return state.roots.some((root) => root.rootId === rootId);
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
