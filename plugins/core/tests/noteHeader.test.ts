// @vitest-environment happy-dom

import { FileView, MarkdownView } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import type { SyncEngine } from '../src/sync/engine';
import { NoteHeader, type NoteHeaderActions, type NoteHeaderSyncSource } from '../src/ui/noteHeader';
import type { AkashicUiStateReader, RootView } from '../src/ui/uiState';
import { flush } from './helpers';

const ROOT = 'a'.repeat(32);
const FILE_ROOT = 'b'.repeat(32);

class AttachmentView extends FileView {
  getViewType(): string { return 'image'; }
}

function root(role: RootView['role'] = 'owner'): RootView {
  return {
    rootId: ROOT, name: 'Physics', kind: 'folder', role, ownerName: 'Alex',
    path: 'Physics', state: 'live', notUploaded: 0,
  };
}

function state(role: RootView['role'] = 'owner'): AkashicUiStateReader {
  return {
    generation: 7,
    account: {
      kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'Desktop',
    },
    connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
    roots: [root(role), { ...root(role), rootId: FILE_ROOT, name: 'Solo', kind: 'file', path: 'Solo.md' }],
    transfers: [],
    overall: { state: 'synced', done: 0, total: 0 },
    invitations: [],
    storage: null,
    peopleFor: async () => [],
    rootIdForPath: (path) => path === 'Solo.md' ? FILE_ROOT : path.startsWith('Physics/') ? ROOT : null,
    isLocalItem: () => false,
    subscribe: () => () => undefined,
  };
}

function syncSource(badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>()): NoteHeaderSyncSource & {
  emitStatus(): void;
} {
  let status = (): void => undefined;
  const awareness = {
    clientID: 1,
    getStates: () => new Map([
      [1, { user: { uid: 'me', name: 'Alex' } }],
      [2, { user: { uid: 'ana', name: 'Ana' } }],
    ]),
  };
  return {
    badgeFor: (path) => badges.get(path) ?? null,
    nodeIdForPath: async () => 'b'.repeat(32),
    awareness: () => awareness as unknown as ReturnType<SyncEngine['awareness']>,
    subscribe: (listener) => {
      status = listener;
      return () => { status = () => undefined; };
    },
    emitStatus: () => status(),
    subscribeNodes: () => () => undefined,
    subscribeAwareness: () => () => undefined,
  };
}

describe('Akashic note header', () => {
  describe.each([false, true])('phone = %s', (phone) => {
    const stateSelector = phone ? '.view-actions .akashic-note-action-state' : '.akashic-note-header-state';
    const panelSelector = phone ? '.view-actions .akashic-note-action' : '.akashic-note-header button';

    it('removes Share when a manager holds the file only through its note', () => {
      const view = new AttachmentView(undefined as never);
      view.containerEl.doc = document;
      view.file = { path: 'Photo.png' } as never;
      const workspace = {
        iterateAllLeaves: (visit: (leaf: { view: FileView }) => void) => visit({ view }),
        on: vi.fn(), offref: vi.fn(),
      };
      const ui = state('manager');
      ui.rootIdForPath = () => FILE_ROOT;
      const attachment = ui.roots[1]!;
      attachment.path = 'Photo.png';
      const header = new NoteHeader(workspace as never, document, ui, { openPanel: vi.fn(), share: vi.fn() }, phone);
      header.start();
      expect(view.containerEl.querySelector('[aria-label="Share"]')).not.toBeNull();
      attachment.leadRootId = ROOT;
      header.refresh();
      expect(view.containerEl.querySelector('[aria-label="Share"]')).toBeNull();
      header.stop();
    });

    it('a pending note or attachment has one upload badge and acknowledgement removes it', async () => {
      const files = [
        { view: new MarkdownView(undefined as never), path: 'Physics/Lecture.md', rootId: ROOT },
        { view: new AttachmentView(undefined as never), path: 'Physics/Image.png', rootId: ROOT },
        { view: new MarkdownView(undefined as never), path: 'Solo.md', rootId: FILE_ROOT },
      ];
      for (const { view, path } of files) {
        view.containerEl.doc = document;
        view.file = { path } as never;
      }
      const workspace = {
        iterateAllLeaves: (visit: (leaf: { view: FileView }) => void) => files.forEach(visit),
        on: vi.fn(), offref: vi.fn(),
      };
      const actions = { openPanel: vi.fn(), share: vi.fn() };
      const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>();
      const engine = syncSource(badges);
      const ui = state();
      const header = new NoteHeader(workspace as never, document, ui, actions, phone);
      header.start();
      header.setEngine(engine);
      await flush();
      for (const { view, path, rootId } of files) {
        // One status event swaps the pending file without changing the total.
        badges.clear();
        badges.set(path, { badge: 'not-uploaded', detail: 'Not uploaded' });
        for (const item of ui.roots) item.notUploaded = item.rootId === rootId ? 1 : 0;
        engine.emitStatus();
        const container = view.containerEl;
        expect(container.querySelectorAll(stateSelector)).toHaveLength(1);
        expect(container.querySelectorAll('[data-icon="cloud-upload"]')).toHaveLength(1);
        const action = container.querySelector<HTMLElement>(stateSelector)!;
        expect(action.getAttribute('aria-label')).toBe('Not uploaded. Open the Akashic panel');
        if (phone) expect(action.dataset.icon).toBe('cloud-upload');
        else {
          expect(action.querySelector('[data-icon="cloud-upload"]')).not.toBeNull();
          expect(action.textContent).toBe('Not uploaded');
        }
        action.click();
        expect(actions.openPanel).toHaveBeenCalledOnce();
        actions.openPanel.mockClear();
        for (const other of files) {
          if (other.view !== view) expect(other.view.containerEl.querySelector(stateSelector)).toBeNull();
        }
        expect(container.querySelector('[aria-label="Share"]')).not.toBeNull();
      }

      badges.clear();
      for (const item of ui.roots) item.notUploaded = 0;
      engine.emitStatus();
      for (const { view, path, rootId } of files) {
        const container = view.containerEl;
        expect(container.querySelector(stateSelector)).toBeNull();
        expect(container.querySelector('[data-icon="cloud-upload"], [aria-label^="Synced"]')).toBeNull();
        expect(container.querySelector('[aria-label="Ana here now"]')).not.toBeNull();
        container.querySelector<HTMLElement>(`${panelSelector}[aria-label="Open the Akashic panel"]`)!.click();
        expect(actions.openPanel).toHaveBeenCalledOnce();
        container.querySelector<HTMLElement>('[aria-label="Share"]')!.click();
        expect(actions.share).toHaveBeenCalledExactlyOnceWith(rootId, path, 7);
        actions.openPanel.mockClear();
        actions.share.mockClear();
      }
      header.stop();
      for (const { view } of files) {
        expect(view.containerEl.querySelector('.akashic-note-header, .akashic-note-action')).toBeNull();
      }
    });

    it('restores the viewer action when an attachment finishes downloading', () => {
      const view = new AttachmentView(undefined as never);
      const path = 'Physics/Image.png';
      view.containerEl.doc = document;
      view.file = { path } as never;
      const workspace = {
        iterateAllLeaves: (visit: (leaf: { view: FileView }) => void) => visit({ view }),
        on: vi.fn(), offref: vi.fn(),
      };
      const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>([
        [path, { badge: 'transferring', detail: 'Downloading — 42%', progress: 0.42 }],
      ]);
      const engine = syncSource(badges);
      const header = new NoteHeader(workspace as never, document, state('viewer'), {
        openPanel: vi.fn(), share: vi.fn(),
      }, phone);
      header.start();
      header.setEngine(engine);
      const label = () => view.containerEl.querySelector(stateSelector)?.getAttribute('aria-label');
      expect(label()).toBe('Downloading — 42%. Open the Akashic panel');
      badges.clear();
      engine.emitStatus();
      expect(label()).toBe('View only. Open the Akashic panel');
      expect(view.containerEl.querySelector('[aria-label="Share"]')).toBeNull();
      header.stop();
    });
  });

  it('phone note header uses view actions, not a floating group', async () => {
    const view = new MarkdownView(undefined as never);
    view.containerEl.doc = document;
    view.file = { path: 'Physics/Lecture 2.md' } as never;
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => visit({ view }),
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const header = new NoteHeader(workspace as never, document, state(), {
      openPanel: vi.fn(), share: vi.fn(),
    }, true);

    header.start();
    const panelAction = view.containerEl.querySelector<HTMLElement>(
      '.akashic-note-action[aria-label="Open the Akashic panel"]',
    );
    const shareAction = view.containerEl.querySelector<HTMLElement>(
      '.akashic-note-action[aria-label="Share"]',
    );
    header.setEngine(syncSource());
    await flush();

    expect(view.containerEl.querySelector('.akashic-note-header')).toBeNull();
    expect(view.containerEl.querySelector('.akashic-note-action-state')).toBeNull();
    expect(shareAction?.dataset.icon).toBe('share');
    const phoneActions = [...view.containerEl.querySelectorAll<HTMLElement>('.akashic-note-action')];
    expect(phoneActions.map((action) => action.getAttribute('aria-label'))).toEqual([
      'Ana here now',
      'Open the Akashic panel',
      'Share',
    ]);
    expect(phoneActions[0]?.querySelector('.akashic-note-action-avatar')?.textContent).toBe('A');
    expect(phoneActions[1]).toBe(panelAction);
    expect(phoneActions[2]).toBe(shareAction);

    header.stop();
  });

  it('phone actions are removed when the note leaves the root and on stop', () => {
    const view = new MarkdownView(undefined as never);
    view.containerEl.doc = document;
    view.file = { path: 'Physics/Lecture 2.md' } as never;
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => visit({ view }),
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const header = new NoteHeader(workspace as never, document, state(), {
      openPanel: vi.fn(), share: vi.fn(),
    }, true);

    header.start();
    expect(view.containerEl.querySelectorAll('.akashic-note-action')).toHaveLength(2);

    view.file = { path: 'Local.md' } as never;
    header.refresh();
    expect(view.containerEl.querySelectorAll('.akashic-note-action')).toHaveLength(0);

    view.file = { path: 'Physics/Lecture 2.md' } as never;
    header.refresh();
    expect(view.containerEl.querySelectorAll('.akashic-note-action')).toHaveLength(2);
    header.stop();
    expect(view.containerEl.querySelectorAll('.akashic-note-action')).toHaveLength(0);
  });

  it('phone Share action is absent for an editor', () => {
    const view = new MarkdownView(undefined as never);
    view.containerEl.doc = document;
    view.file = { path: 'Physics/Lecture 2.md' } as never;
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => visit({ view }),
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const header = new NoteHeader(workspace as never, document, state('editor'), {
      openPanel: vi.fn(), share: vi.fn(),
    }, true);

    header.start();

    const phoneActions = [...view.containerEl.querySelectorAll<HTMLElement>('.akashic-note-action')];
    expect(phoneActions).toHaveLength(1);
    expect(phoneActions[0]?.getAttribute('aria-label')).toBe('Open the Akashic panel');
    expect(view.containerEl.querySelector('[aria-label="Share"]')).toBeNull();
    header.stop();
  });

  it('phone actions invoke callbacks only for the current Share context', () => {
    const view = new MarkdownView(undefined as never);
    view.containerEl.doc = document;
    view.file = { path: 'Physics/Lecture 2.md' } as never;
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => visit({ view }),
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const uiState = state();
    const actions: NoteHeaderActions = { openPanel: vi.fn(), share: vi.fn() };
    const header = new NoteHeader(workspace as never, document, uiState, actions, true);

    header.start();
    const share = view.containerEl.querySelector<HTMLElement>('[aria-label="Share"]');
    const panelAction = view.containerEl.querySelector<HTMLElement>(
      '[aria-label="Open the Akashic panel"]',
    );
    expect(share).not.toBeNull();
    expect(panelAction).not.toBeNull();

    share!.click();
    panelAction!.click();
    expect(actions.share).toHaveBeenCalledExactlyOnceWith(ROOT, 'Physics/Lecture 2.md', 7);
    expect(actions.openPanel).toHaveBeenCalledOnce();

    view.file = { path: 'Local.md' } as never;
    vi.clearAllMocks();
    share!.click();
    expect(actions.share).not.toHaveBeenCalled();

    view.file = { path: 'Physics/Lecture 2.md' } as never;
    (uiState as { generation: number }).generation += 1;
    vi.clearAllMocks();
    share!.click();
    expect(actions.share).not.toHaveBeenCalled();
    header.stop();
  });

  it('note header shows people and Share', async () => {
    const containerEl = document.createElement('div');
    containerEl.doc = document;
    const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
      file: { path: 'Physics/Lecture 2.md' },
      containerEl,
    });
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => visit({ view }),
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const actions: NoteHeaderActions = { openPanel: vi.fn(), share: vi.fn() };
    const header = new NoteHeader(workspace as never, document, state(), actions, false);
    header.start();
    header.setEngine(syncSource());
    await flush();

    const group = containerEl.querySelector('.akashic-note-header');
    expect(group?.textContent).toContain('Ana');
    expect(group?.textContent).not.toContain('Synced');
    expect(group?.querySelector('.akashic-note-header-state')).toBeNull();
    expect(group?.textContent).toContain('Share');
    group?.querySelector<HTMLButtonElement>('.akashic-note-header-share')?.click();
    expect(actions.share).toHaveBeenCalledExactlyOnceWith(ROOT, 'Physics/Lecture 2.md', 7);

    header.stop();
    expect(containerEl.querySelector('.akashic-note-header')).toBeNull();
  });

  it('P4 F29 decorates the main workspace document, not a focused popout document', () => {
    const main = document.createElement('div');
    main.doc = document;
    const popoutDocument = document.implementation.createHTMLDocument('Popout');
    const popout = popoutDocument.createElement('div');
    popout.doc = popoutDocument;
    const views = [main, popout].map((containerEl) => Object.assign(
      Object.create(MarkdownView.prototype) as MarkdownView,
      { file: { path: 'Physics/Lecture 2.md' }, containerEl },
    ));
    const workspace = {
      iterateAllLeaves: (visit: (leaf: { view: MarkdownView }) => void) => {
        for (const view of views) visit({ view });
      },
      on: vi.fn(() => ({ id: 1 })),
      offref: vi.fn(),
    };
    const header = new NoteHeader(workspace as never, document, state(), {
      openPanel: vi.fn(), share: vi.fn(),
    }, false);

    header.start();

    expect(main.querySelector('.akashic-note-header')).not.toBeNull();
    expect(popout.querySelector('.akashic-note-header')).toBeNull();
    header.stop();
  });
});
