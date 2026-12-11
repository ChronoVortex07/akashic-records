// @vitest-environment happy-dom

import { MarkdownView } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import type { SyncEngine } from '../src/sync/engine';
import { NoteHeader, type NoteHeaderActions, type NoteHeaderSyncSource } from '../src/ui/noteHeader';
import type { AkashicUiStateReader, RootView } from '../src/ui/uiState';
import { flush } from './helpers';

const ROOT = 'a'.repeat(32);

function root(role: RootView['role'] = 'owner'): RootView {
  return {
    rootId: ROOT, name: 'Physics', kind: 'folder', role, ownerName: 'Alex',
    path: 'Physics', state: 'live',
  };
}

function state(role: RootView['role'] = 'owner'): AkashicUiStateReader {
  return {
    generation: 7,
    account: {
      kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'Desktop',
    },
    connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
    roots: [root(role)],
    transfers: [],
    overall: { state: 'synced', done: 0, total: 0 },
    invitations: [],
    storage: null,
    peopleFor: async () => [],
    rootIdForPath: (path) => path.startsWith('Physics/') ? ROOT : null,
    isLocalItem: () => false,
    subscribe: () => () => undefined,
  };
}

function syncSource(): NoteHeaderSyncSource {
  const awareness = {
    clientID: 1,
    getStates: () => new Map([
      [1, { user: { uid: 'me', name: 'Alex' } }],
      [2, { user: { uid: 'ana', name: 'Ana' } }],
    ]),
  };
  return {
    badgeFor: () => null,
    nodeIdForPath: async () => 'b'.repeat(32),
    awareness: () => awareness as unknown as ReturnType<SyncEngine['awareness']>,
    subscribe: () => () => undefined,
    subscribeNodes: () => () => undefined,
    subscribeAwareness: () => () => undefined,
  };
}

describe('Akashic note header', () => {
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
    const stateAction = view.containerEl.querySelector<HTMLElement>(
      '.akashic-note-action[aria-label="Synced. Open the Akashic panel"]',
    );
    const shareAction = view.containerEl.querySelector<HTMLElement>(
      '.akashic-note-action[aria-label="Share"]',
    );
    header.setEngine(syncSource());
    await flush();

    expect(view.containerEl.querySelector('.akashic-note-header')).toBeNull();
    expect(stateAction?.dataset.icon).toBe('cloud-check');
    expect(shareAction?.dataset.icon).toBe('share');
    const phoneActions = [...view.containerEl.querySelectorAll<HTMLElement>('.akashic-note-action')];
    expect(phoneActions.map((action) => action.getAttribute('aria-label'))).toEqual([
      'Ana here now',
      'Synced. Open the Akashic panel',
      'Share',
    ]);
    expect(phoneActions[0]?.querySelector('.akashic-note-action-avatar')?.textContent).toBe('A');
    expect(phoneActions[1]).toBe(stateAction);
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
    expect(phoneActions[0]?.getAttribute('aria-label')).toBe('Synced. Open the Akashic panel');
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
    const stateAction = view.containerEl.querySelector<HTMLElement>(
      '[aria-label="Synced. Open the Akashic panel"]',
    );
    expect(share).not.toBeNull();
    expect(stateAction).not.toBeNull();

    share!.click();
    stateAction!.click();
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
    expect(group?.textContent).toContain('Synced');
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
