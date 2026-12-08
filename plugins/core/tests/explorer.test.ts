// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import type { SyncEngine } from '../src/sync/engine';
import {
  Explorer,
  type ExplorerActions,
  type ExplorerSyncSource,
} from '../src/ui/explorer';
import type {
  AkashicAccountView,
  AkashicUiStateReader,
  OverallView,
  RootView,
  StorageView,
} from '../src/ui/uiState';
import type { Invitation, Person } from '../src/sync/contract';
import type { TransferView } from '../src/sync/transferLane';

const ROOT = 'a'.repeat(32);

class TestUiState implements AkashicUiStateReader {
  generation = 1;
  account: AkashicAccountView = { kind: 'signed-in', displayName: 'Alex', deviceName: 'Desktop' };
  connection = { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' } as const;
  roots: RootView[] = [root()];
  transfers: TransferView[] = [];
  overall: OverallView = { state: 'synced', done: 0, total: 0 };
  invitations: Invitation[] = [];
  storage: StorageView | null = null;
  people: Person[] = [];
  private readonly listeners = new Set<() => void>();

  peopleFor(): Promise<readonly Person[]> { return Promise.resolve(this.people); }
  rootIdForPath(path: string): string | null {
    return path === 'Physics' || path.startsWith('Physics/') ? ROOT : null;
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(): void { for (const listener of this.listeners) listener(); }
}

function root(role: RootView['role'] = 'owner'): RootView {
  return {
    rootId: ROOT,
    name: 'Physics',
    kind: 'folder',
    role,
    ownerName: 'Alex',
    path: 'Physics',
    state: 'live',
  };
}

function row(path: string, kind: 'file' | 'folder' = 'file'): HTMLElement {
  const value = document.createElement('div');
  value.className = `tree-item-self nav-${kind}-title`;
  value.dataset.path = path;
  return value;
}

function explorer(...rows: HTMLElement[]): HTMLElement {
  const value = document.createElement('div');
  value.className = 'nav-files-container';
  value.append(...rows);
  document.body.replaceChildren(value);
  return value;
}

function source(
  badges: Map<string, ReturnType<SyncEngine['badgeFor']>> = new Map(),
): ExplorerSyncSource & { emitStatus(): void; emitNodes(): void } {
  let status: () => void = () => undefined;
  let nodes: () => void = () => undefined;
  return {
    badgeFor: (path) => badges.get(path) ?? null,
    nodeIdForPath: async (path) => `node:${path}`,
    downloadFile: vi.fn(async () => undefined),
    awareness: () => null,
    subscribe: (listener) => {
      status = listener;
      return () => { status = () => undefined; };
    },
    subscribeNodes: (listener) => {
      nodes = listener;
      return () => { nodes = () => undefined; };
    },
    subscribeAwareness: () => () => undefined,
    emitStatus: () => status(),
    emitNodes: () => nodes(),
  };
}

function actions(): ExplorerActions {
  return {
    openPanel: vi.fn(),
    newNote: vi.fn(async () => undefined),
    newFolder: vi.fn(async () => undefined),
    share: vi.fn(),
    more: vi.fn(),
  };
}

describe('Akashic explorer', () => {
  it('badge follows a reused explorer row', async () => {
    const fileRow = row('Physics/Before.pdf');
    explorer(fileRow);
    const state = new TestUiState();
    const sync = source(new Map([
      ['Physics/Before.pdf', { badge: 'transferring', detail: 'Downloading — 42%', progress: 0.42 }],
      ['Physics/After.pdf', { badge: 'transferring', detail: 'Downloading — 42%', progress: 0.42 }],
    ]));
    const integration = new Explorer(document, state, actions());
    integration.start();
    integration.setEngine(sync);
    const previous = fileRow.querySelector('.akashic-explorer-badge');

    fileRow.dataset.path = 'Physics/After.pdf';

    await vi.waitFor(() => {
      const current = fileRow.querySelector<HTMLElement>('.akashic-explorer-badge');
      expect(current).not.toBe(previous);
      expect(current?.dataset.path).toBe('Physics/After.pdf');
      expect(current?.textContent).toBe('↓ 42%');
    });
    integration.stop();
  });

  it('summary row shows overall progress', () => {
    const state = new TestUiState();
    state.overall = { state: 'syncing', done: 45, total: 100 };
    const openPanel = vi.fn();
    const integration = new Explorer(document, state, { ...actions(), openPanel });
    const container = explorer(row('Physics', 'folder'));

    integration.start();

    const summary = container.querySelector<HTMLButtonElement>('.akashic-explorer-summary');
    expect(summary?.textContent).toContain('Syncing · 45%');
    expect(summary?.querySelector('progress')).toMatchObject({ value: 45, max: 100 });
    summary?.click();
    expect(openPanel).toHaveBeenCalledOnce();
    integration.stop();
  });

  it('hover swaps the folder badge for actions', () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const handlers = actions();
    const integration = new Explorer(document, new TestUiState(), handlers);
    integration.start();
    integration.setEngine(source());
    expect(folder.querySelector('.akashic-explorer-badge')).not.toBeNull();

    folder.dispatchEvent(new MouseEvent('mouseenter'));

    expect(folder.querySelector('.akashic-explorer-badge')).toBeNull();
    const labels = [...folder.querySelectorAll<HTMLButtonElement>('.akashic-explorer-action')]
      .map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual(['New note', 'New folder', 'Share', 'More']);
    folder.querySelector<HTMLButtonElement>('[aria-label="Share"]')?.click();
    expect(handlers.share).toHaveBeenCalledExactlyOnceWith(ROOT, 1);
    integration.stop();
  });

  it('unload removes every injected node', () => {
    const folder = row('Physics', 'folder');
    const file = row('Physics/Note.md');
    explorer(folder, file);
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(source());
    folder.dispatchEvent(new MouseEvent('mouseenter'));
    expect(document.querySelectorAll('[data-akashic-explorer]').length).toBeGreaterThan(0);

    integration.stop();

    expect(document.querySelectorAll('[data-akashic-explorer]')).toHaveLength(0);
    expect(document.querySelectorAll('.akashic-explorer-item')).toHaveLength(0);
  });
});
