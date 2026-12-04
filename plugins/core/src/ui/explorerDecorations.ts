import { setIcon } from 'obsidian';

import type { FileSyncBadge, SyncEngine } from '../sync/engine';

export interface ExplorerSyncSource {
  badgeFor: SyncEngine['badgeFor'];
  nodeIdForPath: SyncEngine['nodeIdForPath'];
  downloadFile: SyncEngine['downloadFile'];
  subscribe: SyncEngine['subscribe'];
  subscribeNodes: SyncEngine['subscribeNodes'];
}

const BADGE_ICONS: Record<FileSyncBadge, string> = {
  'arriving': 'cloud-upload',
  'not-downloaded': 'download',
  'transferring': 'loader-circle',
  'waiting-for-storage': 'clock-3',
  'too-large': 'file-warning',
  'not-synced': 'cloud-off',
  'needs-attention': 'circle-alert',
};

const EXPLORER_SELECTOR = '.nav-files-container';
const FILE_ROW_SELECTOR = '.nav-file-title';
const BADGE_CLASS = 'akashic-file-sync-badge';

interface QueryRoot {
  querySelectorAll<E extends Element = Element>(selector: string): NodeListOf<E>;
}

function queryAll<E extends Element = Element>(root: ParentNode, selector: string): NodeListOf<E> {
  return (root as QueryRoot).querySelectorAll<E>(selector);
}

/** Adds one sync-state icon to each rendered Obsidian file-explorer row. */
export class ExplorerDecorations {
  private engine: ExplorerSyncSource | null = null;
  private observer: MutationObserver | null = null;
  private offStatus: (() => void) | null = null;
  private offNodes: (() => void) | null = null;
  private started = false;

  constructor(private readonly document: Document) {}

  start(): void {
    if (this.started) return;
    this.started = true;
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
    this.disconnectEngine();
    this.engine = null;
    const root = this.document.body;
    if (root !== null && root !== undefined) {
      for (const badge of queryAll(root, `.${BADGE_CLASS}`)) badge.remove();
    }
  }

  setEngine(engine: ExplorerSyncSource | null): void {
    if (engine === this.engine) {
      this.refresh();
      return;
    }
    this.disconnectEngine();
    this.engine = engine;
    if (engine !== null) {
      this.offStatus = engine.subscribe(() => this.refresh());
      this.offNodes = engine.subscribeNodes(() => this.refresh());
    }
    this.refresh();
  }

  refresh(): void {
    const root = this.document.body;
    if (root === null || root === undefined) return;
    const explorers = queryAll(root, EXPLORER_SELECTOR);
    for (const explorer of explorers) {
      for (const row of explorer.querySelectorAll<HTMLElement>(FILE_ROW_SELECTOR)) this.decorate(row);
    }
  }

  private decorate(row: HTMLElement): void {
    const existing = row.querySelector<HTMLElement>(`:scope > .${BADGE_CLASS}`);
    const path = row.dataset.path;
    const state = path === undefined ? null : this.engine?.badgeFor(path) ?? null;
    if (state === null) {
      existing?.remove();
      return;
    }
    const signature = JSON.stringify({ path, state });
    if (existing?.dataset.state === signature) return;
    existing?.remove();

    const badge = this.document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.dataset.badge = state.badge;
    badge.dataset.path = path;
    badge.dataset.state = signature;
    badge.setAttribute('aria-label', state.detail);
    setIcon(badge, BADGE_ICONS[state.badge]);
    if (state.badge === 'not-downloaded' && path !== undefined) this.makeDownloadButton(badge, path);
    else badge.setAttribute('role', 'img');
    row.append(badge);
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
    if (nodeId === null || this.engine !== engine) return;
    await engine.downloadFile(nodeId).catch(() => undefined);
  }

  private disconnectEngine(): void {
    this.offStatus?.();
    this.offStatus = null;
    this.offNodes?.();
    this.offNodes = null;
  }
}
