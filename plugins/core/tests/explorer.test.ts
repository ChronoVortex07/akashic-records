// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import { SyncEngine, type SyncStatus } from '../src/sync/engine';
import { PlacementIndex } from '../src/sync/placements';
import type { RootRecord } from '../src/sync/registry';
import { RootRuntime } from '../src/sync/rootRuntime';
import {
  Explorer,
  type ExplorerActions,
  type ExplorerSyncSource,
} from '../src/ui/explorer';
import type {
  AkashicAccountView,
  AkashicUiChange,
  AkashicUiStateReader,
  OverallView,
  RootView,
  StorageView,
} from '../src/ui/uiState';
import type { Invitation, Person } from '../src/sync/contract';
import { InvitationActions } from '../src/sync/invitationActions';
import type { TransferView } from '../src/sync/transferLane';
import { flush } from './helpers';

const ROOT = 'a'.repeat(32);

class TestUiState implements AkashicUiStateReader {
  generation = 1;
  account: AkashicAccountView = {
    kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'Desktop',
  };
  connection = { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' } as const;
  roots: RootView[] = [root()];
  transfers: TransferView[] = [];
  overall: OverallView = { state: 'synced', done: 0, total: 0 };
  invitations: Invitation[] = [];
  storage: StorageView | null = null;
  people: Person[] = [];
  localItems = new Set<string>();
  private readonly listeners = new Set<(change: AkashicUiChange) => void>();

  peopleFor(): Promise<readonly Person[]> { return Promise.resolve(this.people); }
  rootIdForPath(path: string): string | null {
    if ([...this.localItems].some((item) => path === item || path.startsWith(`${item}/`))) return null;
    return this.roots.find((item) => path === item.path ||
      (item.kind === 'folder' && path.startsWith(`${item.path}/`)))?.rootId ?? null;
  }
  isLocalItem(path: string): boolean { return this.localItems.has(path); }
  subscribe(listener: (change: AkashicUiChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(change: AkashicUiChange = { type: 'state' }): void {
    for (const listener of this.listeners) listener(change);
  }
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
    notUploaded: 0,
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
  downloadFile = vi.fn(async () => undefined),
): ExplorerSyncSource & { emitStatus(): void; emitNodes(): void; downloadFile: typeof downloadFile } {
  let status: () => void = () => undefined;
  let nodes: () => void = () => undefined;
  return {
    badgeFor: (path) => badges.get(path) ?? null,
    nodeIdForPath: async (path) => `node:${path}`,
    downloadFile,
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
    ensureSharedFolder: vi.fn(async () => undefined),
    checkInvitations: vi.fn(async () => undefined),
    watchInvitations: vi.fn(() => () => undefined),
  };
}

function invitation(id: string, fromName = 'Cara', vaultName = 'Biology'): Invitation {
  return {
    id, vaultId: 'b'.repeat(32), vaultName, fromName, role: 'editor',
    createdAt: '2026-12-08T00:00:00Z', companions: [],
  };
}

function invitationSurface(state: TestUiState) {
  const accept = vi.fn(async (_id: string): Promise<unknown> => undefined);
  const decline = vi.fn(async (_id: string): Promise<void> => undefined);
  const refresh = vi.fn(async (): Promise<void> => undefined);
  const notice = vi.fn();
  const invitations = new InvitationActions({
    accept, decline, refresh, notice, generation: () => state.generation,
  });
  return { invitations, accept, decline, refresh, notice };
}

function sharedFolder(): { folder: HTMLElement; title: HTMLElement; children: HTMLElement } {
  const folder = document.createElement('div');
  folder.className = 'tree-item nav-folder';
  const title = row('Shared with me', 'folder');
  const children = document.createElement('div');
  children.className = 'tree-item-children nav-folder-children';
  folder.append(title, children);
  return { folder, title, children };
}

function setWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
}

describe('Akashic explorer', () => {
  it('checks invitations only on real Shared with me expansion, even with zero roots', async () => {
    const { folder, children } = sharedFolder();
    folder.classList.add('is-collapsed');
    explorer(folder);
    const state = new TestUiState();
    state.roots = [];
    const checkInvitations = vi.fn(async () => undefined);
    const hide = vi.fn();
    const watchInvitations = vi.fn(() => hide);
    const integration = new Explorer(document, state, { ...actions(), checkInvitations, watchInvitations });
    integration.start();
    try {
      state.emit();
      expect(checkInvitations).not.toHaveBeenCalled();
      expect(watchInvitations).not.toHaveBeenCalled();
      folder.classList.remove('is-collapsed');
      await flush();
      expect(checkInvitations).toHaveBeenCalledOnce();
      expect(watchInvitations).toHaveBeenCalledOnce();
      children.append(row('Shared with me/A.md'));
      state.emit();
      integration.refresh();
      await flush();
      expect(checkInvitations).toHaveBeenCalledOnce();
      expect(watchInvitations).toHaveBeenCalledOnce();
      folder.classList.add('is-collapsed');
      await flush();
      expect(hide).toHaveBeenCalledOnce();
      folder.classList.remove('is-collapsed');
      await flush();
      expect(checkInvitations).toHaveBeenCalledTimes(2);
    } finally { integration.stop(); }
    expect(hide).toHaveBeenCalledTimes(2);
  });

  it('marks explorers active only while roots are held', () => {
    const container = explorer(row('Physics', 'folder'));
    const state = new TestUiState();
    const integration = new Explorer(document, state, actions());

    integration.start();
    try {
      expect(container.classList.contains('akashic-explorer-active')).toBe(true);

      state.roots = [];
      state.emit();
      expect(container.classList.contains('akashic-explorer-active')).toBe(false);

      state.roots = [root()];
      state.emit();
      expect(container.classList.contains('akashic-explorer-active')).toBe(true);
    } finally {
      integration.stop();
    }
    expect(container.classList.contains('akashic-explorer-active')).toBe(false);
  });

  it('recorded local items show a muted local badge', () => {
    const local = row('Physics/Private', 'folder');
    const descendant = row('Physics/Private/Note.md');
    const other = row('Daily.md');
    explorer(local, descendant, other);
    const state = new TestUiState();
    state.localItems.add('Physics/Private');
    const integration = new Explorer(document, state, actions());

    integration.start();

    const badge = local.querySelector<HTMLElement>('.akashic-explorer-badge-local');
    expect(badge?.classList.contains('akashic-explorer-badge')).toBe(true);
    expect(badge?.textContent).toBe('local');
    expect(badge?.getAttribute('aria-label')).toBe('Local');
    expect(badge?.querySelector('[data-icon]')).toBeNull();
    expect(local.querySelector('.akashic-explorer-icon')).toBeNull();
    expect(descendant.querySelector('.akashic-explorer-badge')).toBeNull();
    expect(other.querySelector('.akashic-explorer-badge')).toBeNull();
    integration.stop();
  });

  it('a pending note or attachment has one upload badge and acknowledgement removes it', () => {
    const folder = row('Physics', 'folder');
    const fileRow = row('Physics/Lecture.md');
    explorer(folder, fileRow);
    const state = new TestUiState();
    const standalone: RootView = {
      ...root(), rootId: 'b'.repeat(32), kind: 'file', name: 'Solo', path: 'Solo.md',
    };
    const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>();
    const sync = source(badges);
    const integration = new Explorer(document, state, actions());
    integration.start();
    integration.setEngine(sync);
    try {
      for (const path of ['Physics/Lecture.md', 'Solo.md', 'Physics/image.png']) {
        state.roots = [
          { ...root(), state: 'starting', notUploaded: path === standalone.path ? 0 : 1 },
          { ...standalone, notUploaded: path === standalone.path ? 1 : 0 },
        ];
        fileRow.dataset.path = path;
        badges.set(path, { badge: 'not-uploaded', detail: 'Not uploaded' });
        sync.emitStatus();
        const badge = fileRow.querySelector<HTMLElement>('.akashic-explorer-badge')!;
        expect(badge.getAttribute('aria-label')).toBe('Not uploaded');
        expect(badge.querySelector('[data-icon="cloud-upload"]')).not.toBeNull();
        expect(badge.textContent).toBe('');
        expect(fileRow.querySelectorAll('.akashic-explorer-badge')).toHaveLength(1);
        expect(fileRow.querySelector('[data-icon="file-check-2"]')).toBeNull();
        expect(folder.querySelector('.akashic-explorer-badge')).toBeNull();

        badges.clear();
        sync.emitStatus();
        expect(fileRow.querySelector('[aria-label="Synced"]')).toBeNull();
        expect(fileRow.querySelector('[aria-label="Not uploaded"]')).toBeNull();
        expect(fileRow.querySelector('.akashic-explorer-badge')).toBeNull();
      }
    } finally { integration.stop(); }
  });

  it('moves the upload badge between files when the root count stays the same', () => {
    const before = row('Physics/Before.md');
    const after = row('Physics/After.md');
    explorer(before, after);
    const state = new TestUiState();
    state.roots = [{ ...root(), notUploaded: 1 }];
    const pending = { badge: 'not-uploaded' as const, detail: 'Not uploaded' };
    const badges = new Map([['Physics/Before.md', pending]]);
    const sync = source(badges);
    const integration = new Explorer(document, state, actions());
    integration.start();
    integration.setEngine(sync);
    try {
      expect(before.querySelector('[aria-label="Not uploaded"]')).not.toBeNull();
      expect(after.querySelector('.akashic-explorer-badge')).toBeNull();
      badges.clear();
      badges.set('Physics/After.md', pending);
      sync.emitStatus();
      expect(before.querySelector('.akashic-explorer-badge')).toBeNull();
      expect(after.querySelector('[aria-label="Not uploaded"]')).not.toBeNull();
    } finally { integration.stop(); }
  });

  it.each([
    ['not-downloaded', 'cloud-download', '', 'Not downloaded', undefined],
    ['transferring', 'download', '↓ 42%', 'Downloading — 42%', 0.42],
    ['arriving', 'upload', '↑ 40%', 'Uploading from Android phone — 40%', 0.4],
    ['waiting-for-storage', 'clock-3', '', 'Waiting for storage', undefined],
    ['too-large', 'file-warning', '', 'Too large to sync', undefined],
    ['not-synced', 'cloud-off', '', 'Not synced', undefined],
    ['needs-attention', 'circle-alert', '', 'Needs attention — Document access was revoked', undefined],
  ] as const)('renders one accessible %s badge', (badge, icon, text, label, progress) => {
    const fileRow = row(`Physics/${badge}.bin`);
    explorer(fileRow);
    const badges = new Map([[fileRow.dataset.path!, {
      badge,
      detail: label,
      ...(progress === undefined ? {} : { progress }),
    }]]);
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(source(badges));

    const decoration = fileRow.querySelector<HTMLElement>('.akashic-explorer-badge');
    expect(decoration?.querySelector<HTMLElement>('[data-icon]')?.dataset.icon).toBe(icon);
    expect(decoration?.textContent).toBe(text);
    expect(decoration?.getAttribute('aria-label')).toBe(label);
    expect(fileRow.querySelectorAll('.akashic-explorer-badge')).toHaveLength(1);
    integration.stop();
  });

  it.each([
    ['transferring', -0.5, '↓ 0%'],
    ['arriving', 1.5, '↑ 100%'],
  ] as const)('normalizes %s progress before rendering', (badge, progress, text) => {
    const path = `Physics/${badge}.bin`;
    const fileRow = row(path);
    explorer(fileRow);
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(source(new Map([[path, {
      badge,
      progress,
      detail: badge === 'transferring' ? 'Downloading' : 'Uploading from phone',
    }]])));

    expect(fileRow.querySelector<HTMLElement>('.akashic-explorer-badge')?.textContent).toBe(text);
    integration.stop();
  });

  it('downloads when the not-downloaded badge is clicked without opening the row', async () => {
    const fileRow = row('Physics/manual.pdf');
    explorer(fileRow);
    const sync = source(new Map([['Physics/manual.pdf', {
      badge: 'not-downloaded' as const,
      detail: 'Not downloaded',
    }]]));
    const rowClick = vi.fn();
    fileRow.addEventListener('click', rowClick);
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(sync);

    fileRow.querySelector<HTMLElement>('.akashic-explorer-badge')?.click();
    await vi.waitFor(() => expect(sync.downloadFile).toHaveBeenCalledOnce());

    expect(sync.downloadFile).toHaveBeenCalledExactlyOnceWith('node:Physics/manual.pdf');
    expect(rowClick).not.toHaveBeenCalled();
    integration.stop();
  });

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
    fileRow.querySelector<HTMLElement>('.akashic-explorer-badge')?.click();
    expect(sync.downloadFile).not.toHaveBeenCalled();
    integration.stop();
  });

  it('rebinds a reused downloadable row to its current path', async () => {
    const fileRow = row('Physics/Before.pdf');
    explorer(fileRow);
    const notDownloaded = { badge: 'not-downloaded' as const, detail: 'Not downloaded' };
    const sync = source(new Map([
      ['Physics/Before.pdf', notDownloaded],
      ['Physics/After.pdf', notDownloaded],
    ]));
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(sync);
    const previous = fileRow.querySelector('.akashic-explorer-badge');

    fileRow.dataset.path = 'Physics/After.pdf';

    await vi.waitFor(() => {
      const current = fileRow.querySelector<HTMLElement>('.akashic-explorer-badge');
      expect(current).not.toBe(previous);
      expect(current?.dataset.path).toBe('Physics/After.pdf');
    });
    fileRow.querySelector<HTMLElement>('.akashic-explorer-badge')?.click();
    await vi.waitFor(() => expect(sync.downloadFile).toHaveBeenCalledOnce());
    expect(sync.downloadFile).toHaveBeenCalledExactlyOnceWith('node:Physics/After.pdf');
    integration.stop();
  });

  it('follows a rename, clears a finished state, and reacts to both engine signals', () => {
    const fileRow = row('Physics/Before.pdf');
    explorer(fileRow);
    const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>([
      ['Physics/Before.pdf', { badge: 'not-downloaded', detail: 'Not downloaded' }],
    ]);
    const sync = source(badges);
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(sync);
    try {
      expect(fileRow.querySelector('.akashic-explorer-badge')?.getAttribute('aria-label')).toBe('Not downloaded');

      badges.delete('Physics/Before.pdf');
      badges.set('Physics/After.pdf', { badge: 'too-large', detail: 'Too large to sync' });
      fileRow.dataset.path = 'Physics/After.pdf';
      sync.emitNodes();
      expect(fileRow.querySelector('.akashic-explorer-badge')?.getAttribute('aria-label')).toBe('Too large to sync');

      badges.clear();
      sync.emitStatus();
      expect(fileRow.querySelector('.akashic-explorer-badge')).toBeNull();
    } finally { integration.stop(); }
  });

  it('decorates a row added by an explorer re-render', async () => {
    const container = explorer();
    const integration = new Explorer(document, new TestUiState(), actions());
    integration.start();
    integration.setEngine(source(new Map([['Physics/Late.pdf', {
      badge: 'not-downloaded', detail: 'Not downloaded',
    }]])));

    const lateRow = row('Physics/Late.pdf');
    container.append(lateRow);

    await vi.waitFor(() => {
      expect(lateRow.querySelector('.akashic-explorer-badge')?.getAttribute('aria-label'))
        .toBe('Not downloaded');
    });
    integration.stop();
  });

  it('does nothing when explorer markup is absent', () => {
    document.body.replaceChildren(document.createElement('main'));
    const integration = new Explorer(document, new TestUiState(), actions());
    expect(() => integration.start()).not.toThrow();
    expect(() => integration.setEngine(source())).not.toThrow();
    expect(() => integration.refresh()).not.toThrow();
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

  it('hover swaps the folder badge for actions', async () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const handlers = actions();
    const state = new TestUiState();
    state.people = [
      { userId: '1', displayName: 'Alex', role: 'owner', email: null, inherited: false },
      { userId: '2', displayName: 'Ana', role: 'editor', email: null, inherited: false },
    ];
    const integration = new Explorer(document, state, handlers);
    integration.start();
    integration.setEngine(source());
    await flush();
    expect(folder.querySelector('[aria-label="Shared with 2 people"]')).not.toBeNull();

    folder.dispatchEvent(new MouseEvent('mouseenter'));

    expect(folder.querySelector('.akashic-explorer-badge')).toBeNull();
    const labels = [...folder.querySelectorAll<HTMLButtonElement>('.akashic-explorer-action')]
      .map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual(['New note', 'New folder', 'Share', 'More']);
    folder.querySelector<HTMLButtonElement>('[aria-label="Share"]')?.click();
    expect(handlers.share).toHaveBeenCalledExactlyOnceWith('Physics', 1);
    integration.stop();
  });

  it('renders hover actions from the live role and rechecks stale buttons', () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const state = new TestUiState();
    const handlers = actions();
    const integration = new Explorer(document, state, handlers);
    integration.start();
    integration.setEngine(source());
    folder.dispatchEvent(new MouseEvent('mouseenter'));
    const staleShare = folder.querySelector<HTMLButtonElement>('[aria-label="Share"]')!;

    state.roots = [root('editor')];
    state.emit();
    expect([...folder.querySelectorAll<HTMLButtonElement>('.akashic-explorer-action')]
      .map((button) => button.getAttribute('aria-label'))).toEqual(['New note', 'New folder', 'More']);
    staleShare.click();
    expect(handlers.share).not.toHaveBeenCalled();
    const staleNewNote = folder.querySelector<HTMLButtonElement>('[aria-label="New note"]')!;

    state.roots = [root('viewer')];
    state.emit();
    expect([...folder.querySelectorAll<HTMLButtonElement>('.akashic-explorer-action')]
      .map((button) => button.getAttribute('aria-label'))).toEqual(['More']);
    staleNewNote.click();
    expect(handlers.newNote).not.toHaveBeenCalled();
    integration.stop();
  });

  it('caches people per generation and root until that root role changes', async () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const state = new TestUiState();
    state.people = [
      { userId: '1', displayName: 'Alex', role: 'owner', email: null, inherited: false },
      { userId: '2', displayName: 'Ana', role: 'editor', email: null, inherited: false },
    ];
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const integration = new Explorer(document, state, actions());
    integration.start();
    await flush();
    expect(peopleFor).toHaveBeenCalledOnce();

    state.emit();
    state.emit();
    await flush();
    expect(peopleFor).toHaveBeenCalledOnce();

    state.roots = [root('manager')];
    state.emit();
    await flush();
    expect(peopleFor).toHaveBeenCalledTimes(2);
    integration.stop();
  });

  it('P4 F28 reloads a root badge from the shared people-change invalidation', async () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const state = new TestUiState();
    state.people = [{ userId: '1', displayName: 'Alex', role: 'owner', email: null, inherited: false }];
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const integration = new Explorer(document, state, actions());
    integration.start();
    await flush();
    expect(peopleFor).toHaveBeenCalledOnce();

    state.people = [
      { userId: '1', displayName: 'Alex', role: 'owner', email: null, inherited: false },
      { userId: '2', displayName: 'Ana', role: 'editor', email: null, inherited: false },
    ];
    state.emit({ type: 'people', rootId: ROOT, generation: state.generation });
    await flush();

    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(folder.querySelector('.akashic-explorer-badge')?.getAttribute('aria-label'))
      .toBe('Shared with 2 people');
    integration.stop();
  });

  it('a people change for every root drops each cached count, so a departed person leaves the badge', async () => {
    const folder = row('Physics', 'folder');
    explorer(folder);
    const state = new TestUiState();
    const owner: Person = { userId: '1', displayName: 'Alex', role: 'owner', email: null, inherited: false };
    state.people = [owner, { userId: '2', displayName: 'Ana', role: 'editor', email: null, inherited: false }];
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const integration = new Explorer(document, state, actions());
    integration.start();
    await flush();
    expect(folder.querySelector('.akashic-explorer-badge')?.getAttribute('aria-label')).toBe('Shared with 2 people');

    state.people = [owner];
    state.emit({ type: 'people', rootId: null, generation: state.generation });
    await flush();

    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(folder.querySelector('[aria-label="Shared with 2 people"]')).toBeNull();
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

describe('SyncEngine.badgeFor', () => {
  it('maps each per-path status and normalizes transfer progress', () => {
    const status: SyncStatus = {
      state: 'error',
      queued: 1,
      notSynced: ['invalid?.pdf', 'huge.pdf'],
      notUploaded: 0,
      pendingDocumentUpdates: 0,
      documentFailures: [{
        nodeId: '1'.repeat(32), path: 'Note.md', kind: 'revoked', error: 'Document access was revoked',
      }],
      files: {
        transfer: { path: 'moving.pdf', doneBytes: 142, totalBytes: 100, direction: 'down' },
        queued: 1,
        incoming: [],
        placeholders: [{
          nodeId: '2'.repeat(32), path: 'manual.pdf', size: 10,
          versionId: '3'.repeat(32), sha256: 'a'.repeat(64),
        }],
        tooLarge: ['huge.pdf'],
        storage: null,
        quotaBlocked: { nodeId: '4'.repeat(32), path: 'waiting.pdf', owner: 'you' },
        maxFileBytes: 100,
      },
      filesSummary: null,
    };
    const runtime = Object.create(RootRuntime.prototype) as RootRuntime;
    Object.assign(runtime as unknown as {
      status: SyncStatus;
      incomingProgress: Map<string, never>;
      clock: { now(): number };
      tree: null;
    }, {
      status, uploadsByPath: new Map(), incomingProgress: new Map(), clock: { now: () => 0 }, tree: null,
    });
    const rootId = 'f'.repeat(32);
    const engine = Object.create(SyncEngine.prototype) as SyncEngine;
    const record: RootRecord = {
      rootId, name: 'Migrated', kind: 'folder', role: 'owner', ownerName: '',
      storeName: 'legacy', path: '', state: 'active',
    };
    Object.assign(engine as unknown as {
      index: PlacementIndex;
      held: Map<string, { record: RootRecord; runtime: RootRuntime }>;
    }, {
      index: new PlacementIndex([record], new Map(), '.obsidian'),
      held: new Map([[rootId, { record, runtime }]]),
    });

    expect(engine.badgeFor('manual.pdf')).toEqual({ badge: 'not-downloaded', detail: 'Not downloaded' });
    expect(engine.badgeFor('moving.pdf')).toEqual({
      badge: 'transferring', detail: 'Downloading — 100%', progress: 1,
    });
    expect(engine.badgeFor('waiting.pdf')).toEqual({
      badge: 'waiting-for-storage', detail: 'Waiting for storage',
    });
    expect(engine.badgeFor('huge.pdf')).toEqual({ badge: 'too-large', detail: 'Too large to sync' });
    expect(engine.badgeFor('invalid?.pdf')).toEqual({ badge: 'not-synced', detail: 'Not synced' });
    expect(engine.badgeFor('Note.md')).toEqual({
      badge: 'needs-attention', detail: 'Needs attention — Document access was revoked',
    });
    expect(engine.badgeFor('plain.pdf')).toBeNull();
  });
});

describe('invitations in the explorer', () => {
  it('invitation rows render under Shared with me with Accept and Decline', () => {
    setWidth(1200);
    const { folder, children } = sharedFolder();
    explorer(folder);
    const state = new TestUiState();
    state.invitations = [invitation('1'.repeat(32)), invitation('2'.repeat(32), 'Dan', 'Notes.md')];
    const { invitations, accept, decline } = invitationSurface(state);
    const integration = new Explorer(document, state, actions(), invitations);
    integration.start();
    try {
      const rows = [...children.querySelectorAll<HTMLElement>('.akashic-explorer-invitation')];
      expect(rows).toHaveLength(2);
      expect(rows[0]?.querySelector('.akashic-explorer-invitation-name')?.textContent).toBe('Cara · Biology');
      expect(rows[1]?.querySelector('.akashic-explorer-invitation-name')?.textContent).toBe('Dan · Notes.md');
      expect([...rows[0]!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Accept', 'Decline']);
      rows[0]!.querySelectorAll('button')[0]!.click();
      expect(accept).toHaveBeenCalledExactlyOnceWith('1'.repeat(32));
      rows[1]!.querySelectorAll('button')[1]!.click();
      expect(decline).toHaveBeenCalledExactlyOnceWith('2'.repeat(32));
    } finally {
      integration.stop();
    }
  });

  it('answering from the explorer disables both surfaces', async () => {
    setWidth(1200);
    const { folder, children } = sharedFolder();
    explorer(folder);
    const state = new TestUiState();
    const id = '1'.repeat(32);
    state.invitations = [invitation(id)];
    const surface = invitationSurface(state);
    let finish: () => void = () => undefined;
    surface.accept.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const integration = new Explorer(document, state, actions(), surface.invitations);
    integration.start();
    try {
      [...children.querySelectorAll('button')][0]!.click();
      expect(surface.invitations.inFlight(id)).toBe(true);
      const [nextAccept, nextDecline] = [...children.querySelectorAll('button')];
      expect(nextAccept!.disabled).toBe(true);
      expect(nextDecline!.disabled).toBe(true);
      nextAccept!.click();
      expect(surface.accept).toHaveBeenCalledOnce();
      finish();
      await flush();
      expect(children.querySelector('.akashic-explorer-invitation')).toBeNull();
    } finally {
      integration.stop();
    }
  });

  it('Shared with me is created only while an invitation waits', () => {
    setWidth(1200);
    explorer(row('Daily.md'));
    const state = new TestUiState();
    const surface = invitationSurface(state);
    const handlers = actions();
    const integration = new Explorer(document, state, handlers, surface.invitations);
    integration.start();
    try {
      state.emit();
      expect(handlers.ensureSharedFolder).not.toHaveBeenCalled();

      state.invitations = [invitation('1'.repeat(32))];
      state.emit();
      state.emit();
      expect(handlers.ensureSharedFolder).toHaveBeenCalledOnce();

      state.invitations = [];
      state.emit();
      state.emit();
      expect(handlers.ensureSharedFolder).toHaveBeenCalledOnce();
    } finally {
      integration.stop();
    }
  });

  it('the folder badge counts waiting invitations', () => {
    setWidth(1200);
    const { folder, title } = sharedFolder();
    explorer(folder);
    const state = new TestUiState();
    const surface = invitationSurface(state);
    const integration = new Explorer(document, state, actions(), surface.invitations);
    integration.start();
    try {
      expect(title.querySelector('.akashic-explorer-badge')).toBeNull();
      state.invitations = [invitation('1'.repeat(32))];
      state.emit();
      expect(title.querySelector('.akashic-explorer-badge')?.textContent).toBe('1 new');
      state.invitations = [invitation('1'.repeat(32)), invitation('2'.repeat(32))];
      state.emit();
      expect(title.querySelectorAll('.akashic-explorer-badge')).toHaveLength(1);
      expect(title.querySelector('.akashic-explorer-badge')?.textContent).toBe('2 new');
      state.invitations = [];
      state.emit();
      expect(title.querySelector('.akashic-explorer-badge')).toBeNull();
    } finally {
      integration.stop();
    }
  });

  it('phone width renders cards', () => {
    setWidth(500);
    const { folder, children } = sharedFolder();
    const container = explorer(folder);
    const state = new TestUiState();
    state.invitations = [invitation('1'.repeat(32))];
    const { invitations, accept } = invitationSurface(state);
    const integration = new Explorer(document, state, actions(), invitations);
    integration.start();
    try {
      const cards = container.querySelectorAll<HTMLElement>('.akashic-explorer-card');
      expect(cards).toHaveLength(1);
      expect(cards[0]?.querySelector('.akashic-explorer-card-text')?.textContent)
        .toBe('Cara shared “Biology” with you');
      expect(children.querySelector('.akashic-explorer-invitation')).toBeNull();
      expect(container.lastElementChild?.classList.contains('akashic-explorer-cards')).toBe(true);
      cards[0]!.querySelectorAll('button')[0]!.click();
      expect(accept).toHaveBeenCalledOnce();
    } finally {
      integration.stop();
    }
  });

  it('injected rows never reach the vault', () => {
    setWidth(1200);
    const { folder, children } = sharedFolder();
    const container = explorer(folder);
    const state = new TestUiState();
    state.invitations = [invitation('1'.repeat(32))];
    const { invitations } = invitationSurface(state);
    const integration = new Explorer(document, state, actions(), invitations);
    integration.start();
    const injected = [...children.querySelectorAll<HTMLElement>('[data-akashic-explorer]')];
    expect(injected.length).toBeGreaterThan(0);
    for (const node of [...injected, ...injected.flatMap((n) => [...n.querySelectorAll<HTMLElement>('*')])]) {
      expect(node.dataset.path).toBeUndefined();
      expect(node.matches('.nav-file-title, .nav-folder-title')).toBe(false);
    }
    expect(container.querySelectorAll('[data-path]')).toHaveLength(1);
    integration.stop();
    expect(document.querySelector('[data-akashic-explorer]')).toBeNull();
  });
});
