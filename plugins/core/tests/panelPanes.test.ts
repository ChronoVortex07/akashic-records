// @vitest-environment happy-dom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import type { Person } from '../src/sync/contract';
import { AkashicPanel, type AkashicPanelHost } from '../src/ui/AkashicPanel';
import type { AkashicUiChange, AkashicUiStateReader } from '../src/ui/uiState';
import { flush } from './helpers';
import { installObsidianDomShim, realDomOwner, sectionToggle } from './realDom';

const ROOT = 'a'.repeat(32);
const PEOPLE: Person[] = ['Alex', 'Ben', 'Cara', 'Dee'].map((name, index) => ({
  userId: String(index + 1).repeat(32),
  displayName: name,
  role: index === 0 ? 'owner' : 'editor',
  email: null,
}));

beforeAll(() => {
  installObsidianDomShim();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function openPanel(stored = new Map<string, unknown>()) {
  const listeners = new Set<(change: AkashicUiChange) => void>();
  const state: AkashicUiStateReader & { emit(): void } = {
    generation: 1,
    account: { kind: 'signed-in', userId: '1'.repeat(32), displayName: 'Alex', deviceName: 'iPad' },
    connection: { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' },
    roots: [{
      rootId: ROOT, name: 'Physics', kind: 'folder', role: 'owner',
      ownerName: 'Alex', path: 'Physics', state: 'live',
    }],
    transfers: [],
    overall: { state: 'synced', done: 0, total: 0 },
    invitations: [],
    storage: null,
    peopleFor: async () => PEOPLE,
    rootIdForPath: () => ROOT,
    isLocalItem: () => false,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: () => {
      for (const listener of listeners) listener({ type: 'state' });
    },
  };
  const app = realDomOwner({
    loadLocalStorage: (key: string) => stored.get(key) ?? null,
    saveLocalStorage: vi.fn((key: string, value: unknown) => { stored.set(key, value); }),
  });
  const host = {
    app: app as unknown as App,
    settings: { serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
    uiState: state,
    activeFilePath: () => 'Physics/Lecture.md',
    pendingSetup: () => null,
    openShareModalForRoot: vi.fn(),
  } as unknown as AkashicPanelHost;
  const panel = new AkashicPanel(realDomOwner({}) as never, host);
  const root = panel.contentEl as unknown as HTMLElement;
  document.body.append(root);
  await panel.onOpen();
  await flush();
  return { app, panel, root, state };
}

function pane(root: HTMLElement, id: string): HTMLElement {
  const match = root.querySelector<HTMLElement>(`.akashic-panel-pane[data-section="${id}"]`);
  if (match === null) throw new Error(`Missing pane: ${id}`);
  return match;
}

function paneBody(root: HTMLElement, id: string): HTMLElement {
  const match = pane(root, id).querySelector<HTMLElement>('.akashic-panel-pane-body');
  if (match === null) throw new Error(`Missing pane body: ${id}`);
  return match;
}

describe('panel panes in a real DOM', () => {
  it('panes survive a UI update', async () => {
    const { root, state } = await openPanel();
    const ids = ['transfers', 'invitations', 'people'];
    const panes = ids.map((id) => pane(root, id));
    const toggles = ['Transfers', 'Invitations', 'People'].map((title) => sectionToggle(root, title));
    const bodies = ids.map((id) => paneBody(root, id));

    state.emit();
    state.emit();

    expect(ids.map((id) => pane(root, id))).toEqual(panes);
    ids.forEach((id, index) => expect(pane(root, id)).toBe(panes[index]));
    ['Transfers', 'Invitations', 'People'].forEach((title, index) =>
      expect(sectionToggle(root, title)).toBe(toggles[index]));
    ids.forEach((id, index) => expect(paneBody(root, id)).toBe(bodies[index]));
    expect(root.querySelector('.akashic-panel-pane[data-section="people"]')?.textContent)
      .toContain('Dee');
  });

  it("keeps a pane's scroll position across an update", async () => {
    const { root, state } = await openPanel();
    const body = paneBody(root, 'people');
    // A browser clamps scrollTop to 0 once the content is gone; happy-dom does not lay out.
    let stored = 0;
    Object.defineProperty(body, 'scrollTop', {
      configurable: true,
      get: () => stored,
      set: (value: number) => { stored = body.childElementCount === 0 ? 0 : value; },
    });
    const empty = body.replaceChildren.bind(body);
    body.replaceChildren = (...nodes: Array<Node | string>) => {
      if (nodes.length === 0) stored = 0;
      empty(...nodes);
    };
    body.scrollTop = 40;
    expect(body.scrollTop).toBe(40);

    state.emit();

    expect(paneBody(root, 'people')).toBe(body);
    expect(body.scrollTop).toBe(40);
  });
});
