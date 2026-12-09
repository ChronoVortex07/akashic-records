// @vitest-environment happy-dom

import { MarkdownView } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import type { SyncEngine } from '../src/sync/engine';
import { NoteHeader, type NoteHeaderActions, type NoteHeaderSyncSource } from '../src/ui/noteHeader';
import type { AkashicUiStateReader, RootView } from '../src/ui/uiState';
import { flush } from './helpers';

const ROOT = 'a'.repeat(32);

function root(): RootView {
  return {
    rootId: ROOT, name: 'Physics', kind: 'folder', role: 'owner', ownerName: 'Alex',
    path: 'Physics', state: 'live',
  };
}

function state(): AkashicUiStateReader {
  return {
    generation: 7,
    account: { kind: 'signed-in', displayName: 'Alex', deviceName: 'Desktop' },
    connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
    roots: [root()],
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
    const header = new NoteHeader(workspace as never, document, state(), actions);
    header.start();
    header.setEngine(syncSource());
    await flush();

    const group = containerEl.querySelector('.akashic-note-header');
    expect(group?.textContent).toContain('Ana');
    expect(group?.textContent).toContain('Synced');
    expect(group?.textContent).toContain('Share');
    group?.querySelector<HTMLButtonElement>('.akashic-note-header-share')?.click();
    expect(actions.share).toHaveBeenCalledExactlyOnceWith(ROOT, 7);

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
    });

    header.start();

    expect(main.querySelector('.akashic-note-header')).not.toBeNull();
    expect(popout.querySelector('.akashic-note-header')).toBeNull();
    header.stop();
  });
});
