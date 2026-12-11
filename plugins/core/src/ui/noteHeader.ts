import { MarkdownView, setIcon, type EventRef, type Workspace } from 'obsidian';

import type { SyncEngine } from '../sync/engine';
import { awarenessNames, roleRank, rootForPath } from './presenceProjection';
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
  /** Shares only the note at `path` (owner ruling 2026-12-11), not its whole root. */
  share(rootId: string, path: string, generation: number): void;
}

interface PhoneViewActions {
  people: HTMLElement | null;
  readonly state: HTMLElement;
  share: HTMLElement | null;
  rootId: string;
  generation: number;
  signature: string;
}

/** Adds plugin-owned note actions to public Markdown views. */
export class NoteHeader {
  private engine: NoteHeaderSyncSource | null = null;
  private refs: EventRef[] = [];
  private offState: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private offNodes: (() => void) | null = null;
  private offAwareness: (() => void) | null = null;
  private readonly groups = new Set<HTMLElement>();
  private readonly phoneActions = new Map<MarkdownView, PhoneViewActions>();
  private readonly names = new Map<string, readonly string[]>();
  private readonly requests = new Set<string>();
  private started = false;

  constructor(
    private readonly workspace: Pick<Workspace, 'iterateAllLeaves' | 'on' | 'offref'>,
    private readonly document: Document,
    private readonly state: AkashicUiStateReader,
    private readonly actions: NoteHeaderActions,
    private readonly phone: boolean,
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
    this.detachEngine();
    this.engine = null;
    for (const group of this.groups) group.remove();
    this.groups.clear();
    for (const actions of this.phoneActions.values()) this.removePhoneActions(actions);
    this.phoneActions.clear();
    this.names.clear();
    this.requests.clear();
  }

  setEngine(engine: NoteHeaderSyncSource | null): void {
    if (engine === this.engine) {
      this.refresh();
      return;
    }
    this.detachEngine();
    this.engine = engine;
    this.names.clear();
    this.requests.clear();
    if (engine !== null) {
      const refreshNames = (): void => {
        this.names.clear();
        this.requests.clear();
        this.refresh();
      };
      this.offStatus = engine.subscribe(() => this.refresh());
      this.offNodes = engine.subscribeNodes(refreshNames);
      this.offAwareness = engine.subscribeAwareness(refreshNames);
    }
    this.refresh();
  }

  refresh(): void {
    if (!this.started) return;
    if (this.phone) {
      this.refreshPhoneActions();
      return;
    }
    const current = new Set<HTMLElement>();
    this.workspace.iterateAllLeaves((leaf) => {
      if (!(leaf.view instanceof MarkdownView)) return;
      const view = leaf.view;
      if (view.containerEl.doc !== this.document) {
        view.containerEl.querySelector<HTMLElement>(':scope > .akashic-note-header')?.remove();
        return;
      }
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
      this.loadNames(path);
    });
    for (const group of this.groups) {
      if (!current.has(group)) group.remove();
    }
    this.groups.clear();
    for (const group of current) this.groups.add(group);
  }

  private refreshPhoneActions(): void {
    const current = new Set<MarkdownView>();
    this.workspace.iterateAllLeaves((leaf) => {
      if (!(leaf.view instanceof MarkdownView)) return;
      const view = leaf.view;
      if (view.containerEl.doc !== this.document) return;
      const path = view.file?.path;
      const root = path === undefined ? null : rootForPath(this.state, path);
      if (path === undefined || root === null) return;
      current.add(view);
      this.renderPhoneActions(view, path, root);
      this.loadNames(path);
    });
    for (const [view, actions] of this.phoneActions) {
      if (current.has(view)) continue;
      this.removePhoneActions(actions);
      this.phoneActions.delete(view);
    }
  }

  private renderPhoneActions(view: MarkdownView, path: string, root: RootView): void {
    const badge = this.engine?.badgeFor(path) ?? null;
    const names = this.names.get(path) ?? [];
    const label = badge?.detail ?? (roleRank(root.role) === 0 ? 'View only' : rootStateLabel(root));
    let owned = this.phoneActions.get(view);
    if (owned === undefined) {
      const state = view.addAction(stateIconName(label), `${label}. Open the Akashic panel`, () => {
        this.actions.openPanel();
      });
      state.classList.add('akashic-note-action', 'akashic-note-action-state');
      owned = {
        people: null,
        state,
        share: null,
        rootId: root.rootId,
        generation: this.state.generation,
        signature: '',
      };
      this.phoneActions.set(view, owned);
    }
    const signature = JSON.stringify([path, root.rootId, root.role, label, names, this.state.generation]);
    if (owned.signature === signature) return;
    owned.signature = signature;
    owned.rootId = root.rootId;
    owned.generation = this.state.generation;

    setIcon(owned.state, stateIconName(label));
    owned.state.setAttribute('aria-label', `${label}. Open the Akashic panel`);

    if (names.length === 0) {
      owned.people?.remove();
      owned.people = null;
    } else {
      const peopleLabel = `${names.join(', ')} here now`;
      if (owned.people === null) {
        owned.people = view.addAction('users', peopleLabel, () => undefined);
        owned.people.classList.add('akashic-note-action', 'akashic-note-action-people');
      }
      owned.people.setAttribute('aria-label', peopleLabel);
      const avatars = names.map((name) => {
        const avatar = owned.state.ownerDocument.createElement('span');
        avatar.className = 'akashic-note-action-avatar';
        avatar.textContent = name.trim().slice(0, 1).toLocaleUpperCase();
        avatar.title = name;
        return avatar;
      });
      owned.people.replaceChildren(...avatars);
    }

    if (roleRank(root.role) < 2) {
      owned.share?.remove();
      owned.share = null;
    } else if (owned.share === null) {
      owned.share = view.addAction('share', 'Share', () => {
        const currentPath = view.file?.path;
        if (currentPath === undefined || !this.shareContextCurrent(currentPath, owned.rootId, owned.generation)) return;
        this.actions.share(owned.rootId, currentPath, owned.generation);
      });
      owned.share.classList.add('akashic-note-action', 'akashic-note-action-share');
      setIcon(owned.share, 'share');
      owned.share.setAttribute('aria-label', 'Share');
    }

    if (owned.people !== null) owned.state.before(owned.people);
    if (owned.share !== null) owned.state.after(owned.share);
  }

  private removePhoneActions(actions: PhoneViewActions): void {
    actions.people?.remove();
    actions.state.remove();
    actions.share?.remove();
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
    const label = badge?.detail ?? (roleRank(root.role) === 0 ? 'View only' : rootStateLabel(root));
    const signature = JSON.stringify([path, root.rootId, root.role, label, names, this.state.generation]);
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
    if (roleRank(root.role) >= 2) {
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
      share.addEventListener('click', () => this.actions.share(root.rootId, path, generation));
      group.append(share);
    }
  }

  private shareContextCurrent(path: string | undefined, rootId: string, generation: number): boolean {
    if (!this.started || path === undefined || generation !== this.state.generation) return false;
    const root = rootForPath(this.state, path);
    return root?.rootId === rootId && roleRank(root.role) >= 2;
  }

  private loadNames(path: string): void {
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

  private detachEngine(): void {
    this.offStatus?.(); this.offStatus = null;
    this.offNodes?.(); this.offNodes = null;
    this.offAwareness?.(); this.offAwareness = null;
  }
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
