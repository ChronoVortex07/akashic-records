import { MarkdownView, setIcon, type EventRef, type Workspace } from 'obsidian';
import type { Awareness } from 'y-protocols/awareness';

import type { SyncEngine } from '../sync/engine';
import type { AkashicUiStateReader, RootView } from './uiState';

export interface NoteHeaderSyncSource {
  badgeFor: SyncEngine['badgeFor'];
  nodeIdForPath: SyncEngine['nodeIdForPath'];
  awareness: SyncEngine['awareness'];
  subscribe: SyncEngine['subscribe'];
  subscribeNodes: SyncEngine['subscribeNodes'];
  subscribeAwareness: SyncEngine['subscribeAwareness'];
}

export interface NoteHeaderActions {
  openPanel(): void;
  share(rootId: string, generation: number): void;
}

/** Adds one plugin-owned action group to every public MarkdownView.containerEl. */
export class NoteHeader {
  private engine: NoteHeaderSyncSource | null = null;
  private refs: EventRef[] = [];
  private offState: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private offNodes: (() => void) | null = null;
  private offAwareness: (() => void) | null = null;
  private readonly groups = new Set<HTMLElement>();
  private readonly names = new Map<string, readonly string[]>();
  private readonly requests = new Set<string>();
  private started = false;

  constructor(
    private readonly workspace: Pick<Workspace, 'iterateAllLeaves' | 'on' | 'offref'>,
    private readonly state: AkashicUiStateReader,
    private readonly actions: NoteHeaderActions,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    const refresh = (): void => this.refresh();
    this.refs = [
      this.workspace.on('file-open', refresh),
      this.workspace.on('layout-change', refresh),
      this.workspace.on('active-leaf-change', refresh),
    ];
    this.offState = this.state.subscribe(() => this.refresh());
    this.refresh();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const ref of this.refs) this.workspace.offref(ref);
    this.refs = [];
    this.offState?.();
    this.offState = null;
    this.disconnectEngine();
    this.engine = null;
    for (const group of this.groups) group.remove();
    this.groups.clear();
    this.names.clear();
    this.requests.clear();
  }

  setEngine(engine: NoteHeaderSyncSource | null): void {
    if (engine === this.engine) {
      this.refresh();
      return;
    }
    this.disconnectEngine();
    this.engine = engine;
    this.names.clear();
    this.requests.clear();
    if (engine !== null) {
      this.offStatus = engine.subscribe(() => this.refresh());
      this.offNodes = engine.subscribeNodes(() => {
        this.names.clear();
        this.requests.clear();
        this.refresh();
      });
      this.offAwareness = engine.subscribeAwareness(() => {
        this.names.clear();
        this.requests.clear();
        this.refresh();
      });
    }
    this.refresh();
  }

  refresh(): void {
    if (!this.started) return;
    const current = new Set<HTMLElement>();
    this.workspace.iterateAllLeaves((leaf) => {
      if (!(leaf.view instanceof MarkdownView)) return;
      const view = leaf.view;
      const path = view.file?.path;
      const root = path === undefined ? null : rootForPath(this.state, path);
      const existing = view.containerEl.querySelector<HTMLElement>(':scope > .akashic-note-header');
      if (path === undefined || root === null) {
        existing?.remove();
        if (existing !== null) this.groups.delete(existing);
        return;
      }
      const group = existing ?? this.createGroup(view.containerEl);
      current.add(group);
      this.render(group, path, root);
      this.requestNames(path);
    });
    for (const group of this.groups) {
      if (!current.has(group)) group.remove();
    }
    this.groups.clear();
    for (const group of current) this.groups.add(group);
  }

  private createGroup(container: HTMLElement): HTMLElement {
    const group = container.ownerDocument.createElement('div');
    group.className = 'akashic-note-header';
    group.dataset.akashicNoteHeader = '';
    container.append(group);
    return group;
  }

  private render(group: HTMLElement, path: string, root: RootView): void {
    const badge = this.engine?.badgeFor(path) ?? null;
    const names = this.names.get(path) ?? [];
    const label = badge?.detail ?? (root.role === 'viewer' ? 'View only' : rootStateLabel(root));
    const signature = JSON.stringify({ path, rootId: root.rootId, role: root.role, label, names, generation: this.state.generation });
    if (group.dataset.state === signature) return;
    group.dataset.state = signature;
    group.replaceChildren();
    if (names.length > 0) {
      const people = group.ownerDocument.createElement('span');
      people.className = 'akashic-note-header-people';
      people.setAttribute('aria-label', `${names.join(', ')} here now`);
      for (const name of names) {
        const avatar = group.ownerDocument.createElement('span');
        avatar.className = 'akashic-note-header-avatar';
        avatar.textContent = name.trim().slice(0, 1).toLocaleUpperCase();
        avatar.title = name;
        people.append(avatar);
      }
      const peopleLabel = group.ownerDocument.createElement('span');
      peopleLabel.className = 'akashic-note-header-people-label';
      peopleLabel.textContent = names.join(', ');
      people.append(peopleLabel);
      group.append(people);
    }
    const state = group.ownerDocument.createElement('button');
    state.type = 'button';
    state.className = 'clickable-icon akashic-note-header-state';
    state.setAttribute('aria-label', `${label}. Open the Akashic panel`);
    state.addEventListener('click', () => this.actions.openPanel());
    const stateIcon = group.ownerDocument.createElement('span');
    setIcon(stateIcon, stateIconName(label));
    const stateLabel = group.ownerDocument.createElement('span');
    stateLabel.className = 'akashic-note-header-state-label';
    stateLabel.textContent = label;
    state.append(stateIcon, stateLabel);
    group.append(state);
    if (root.role === 'owner' || root.role === 'manager') {
      const share = group.ownerDocument.createElement('button');
      share.type = 'button';
      share.className = 'mod-cta akashic-note-header-share';
      share.setAttribute('aria-label', 'Share');
      const icon = group.ownerDocument.createElement('span');
      setIcon(icon, 'share');
      const text = group.ownerDocument.createElement('span');
      text.className = 'akashic-note-header-share-label';
      text.textContent = 'Share';
      share.append(icon, text);
      const generation = this.state.generation;
      share.addEventListener('click', () => this.actions.share(root.rootId, generation));
      group.append(share);
    }
  }

  private requestNames(path: string): void {
    const engine = this.engine;
    if (engine === null || this.names.has(path) || this.requests.has(path)) return;
    const generation = this.state.generation;
    this.requests.add(path);
    void engine.nodeIdForPath(path).then((nodeId) => {
      if (!this.started || engine !== this.engine || generation !== this.state.generation) return;
      this.names.set(path, awarenessNames(nodeId === null ? null : engine.awareness(nodeId)));
      this.refresh();
    }).catch(() => undefined).finally(() => this.requests.delete(path));
  }

  private disconnectEngine(): void {
    this.offStatus?.(); this.offStatus = null;
    this.offNodes?.(); this.offNodes = null;
    this.offAwareness?.(); this.offAwareness = null;
  }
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

function rootStateLabel(root: RootView): string {
  const labels: Record<RootView['state'], string> = {
    off: 'Not syncing',
    starting: 'Starting',
    live: 'Synced',
    offline: 'Offline',
    error: 'Needs attention',
    'signed-out': 'Not signed in',
  };
  return labels[root.state];
}

function stateIconName(label: string): string {
  if (label === 'Synced') return 'cloud-check';
  if (label.startsWith('Downloading')) return 'download';
  if (label.startsWith('Uploading')) return 'upload';
  if (label === 'View only') return 'eye';
  if (label === 'Needs attention') return 'circle-alert';
  return 'refresh-cw';
}
