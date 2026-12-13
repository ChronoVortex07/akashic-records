// @vitest-environment happy-dom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import type { Person } from '../src/sync/contract';
import { InvitationActions } from '../src/sync/invitationActions';
import { InvitationPoller } from '../src/sync/invitations';
import { AkashicPanel, type AkashicPanelHost } from '../src/ui/AkashicPanel';
import type { AkashicUiChange, AkashicUiStateReader } from '../src/ui/uiState';
import { flush } from './helpers';
import { installObsidianDomShim, realDomOwner, sectionToggle } from './realDom';

const PANEL_SECTIONS_KEY = 'akashic-records-panel-collapsed';
const PANEL_WEIGHTS_KEY = 'akashic-records-panel-weights';

const ROOT = 'a'.repeat(32);
const PEOPLE: Person[] = ['Alex', 'Ben', 'Cara', 'Dee'].map((name, index) => ({
  userId: String(index + 1).repeat(32),
  displayName: name,
  role: index === 0 ? 'owner' : 'editor',
  email: null,
  inherited: false,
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
      ownerName: 'Alex', path: 'Physics', state: 'live', notUploaded: 0,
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
  const myInvitations = vi.fn(async () => ({ invitations: [] }));
  const poller = new InvitationPoller({ myInvitations }, vi.fn());
  const host = {
    app: app as unknown as App,
    settings: { serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
    uiState: state,
    checkInvitations: async () => { await poller.checkNow(); },
    watchInvitations: () => () => undefined,
    invitationActions: new InvitationActions({
      accept: vi.fn(), decline: vi.fn(), refresh: vi.fn(), generation: () => 1, notice: vi.fn(),
    }),
    activeFilePath: () => 'Physics/Lecture.md',
    pendingSetup: () => null,
    openShareTarget: vi.fn(),
  } as unknown as AkashicPanelHost;
  const panel = new AkashicPanel(realDomOwner({}) as never, host);
  const root = panel.contentEl as unknown as HTMLElement;
  document.body.append(root);
  await panel.onOpen();
  await flush();
  return { app, panel, root, state, myInvitations };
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
  it('refreshes an empty Invitations pane once per click without toggling it', async () => {
    const { panel, root, state, myInvitations } = await openPanel();
    const section = pane(root, 'invitations');
    const toggle = sectionToggle(root, 'Invitations');
    const refresh = section.querySelector<HTMLButtonElement>('button.clickable-icon[aria-label="Refresh invitations"]');
    expect(refresh?.dataset.icon).toBe('refresh-cw');
    expect(refresh?.textContent).toBe('');
    expect(toggle.contains(refresh)).toBe(false);
    const bubbled = vi.fn();
    section.addEventListener('click', bubbled);
    myInvitations.mockClear();
    refresh!.click();
    await flush();
    expect(myInvitations).toHaveBeenCalledOnce();
    expect(bubbled).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    toggle.click();
    state.emit();
    refresh!.click();
    await flush();
    expect(myInvitations).toHaveBeenCalledTimes(2);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await panel.onClose();
  });

  it('renders an empty storage bar without a value while signed-in storage is unknown', async () => {
    const { root } = await openPanel();
    const storage = root.querySelector('.akashic-panel-storage')!;
    expect(storage.querySelector('progress')?.value).toBe(0);
    expect(storage.querySelector('.akashic-panel-storage-value')).toBeNull();
    expect(storage.textContent).toBe('Storage');
  });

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

  it('dragging a handle moves height between its two panes', async () => {
    const { app, root } = await openPanel();
    sizePanes(root);
    const handle = sash(root, 'people');
    const panes = root.querySelector('.akashic-panel-panes')!;

    pointer(handle, 'pointerdown', 300);
    expect(panes.classList.contains('is-resizing')).toBe(true);
    pointer(document, 'pointermove', 250);

    expect(weights(root)).toEqual({ transfers: 1, invitations: 0.75, people: 1.25 });
    expect(app.saveLocalStorage).not.toHaveBeenCalledWith(PANEL_WEIGHTS_KEY, expect.anything());

    pointer(document, 'pointerup', 250);

    expect(panes.classList.contains('is-resizing')).toBe(false);
    expect(app.saveLocalStorage).toHaveBeenLastCalledWith(
      PANEL_WEIGHTS_KEY,
      { transfers: 1, invitations: 0.75, people: 1.25 },
    );
    pointer(document, 'pointermove', 100);
    expect(weights(root)).toEqual({ transfers: 1, invitations: 0.75, people: 1.25 });
  });

  it('a handle pairs with the nearest open pane above', async () => {
    const { root } = await openPanel(new Map([[PANEL_SECTIONS_KEY, ['invitations']]]));
    sizePanes(root);
    const people = sash(root, 'people');
    const invitations = sash(root, 'invitations');

    expect(people.classList.contains('is-active')).toBe(true);
    expect(people.getAttribute('role')).toBe('separator');
    expect(people.getAttribute('aria-orientation')).toBe('horizontal');
    expect(people.getAttribute('aria-label')).toBe('Resize');
    expect(people.getAttribute('tabindex')).toBe('0');
    expect(people.getAttribute('aria-valuenow')).toBe('50');
    expect(invitations.classList.contains('is-active')).toBe(false);
    expect(invitations.getAttribute('aria-hidden')).toBe('true');
    expect(invitations.hasAttribute('tabindex')).toBe(false);
    expect(invitations.hasAttribute('role')).toBe(false);

    pointer(people, 'pointerdown', 300);
    pointer(document, 'pointermove', 250);
    pointer(document, 'pointerup', 250);

    expect(weights(root).transfers).toBeCloseTo(0.75);
    expect(weights(root).people).toBeCloseTo(1.25);
  });

  it('the drag stops at the minimum', async () => {
    const { root } = await openPanel();
    sizePanes(root);

    pointer(sash(root, 'people'), 'pointerdown', 300);
    pointer(document, 'pointermove', -700);
    pointer(document, 'pointerup', -700);

    // The partner keeps its 32 px header plus MIN_PANE_BODY_PX (56).
    expect(weights(root).invitations).toBeCloseTo(2 * 88 / 400);
    expect(weights(root).people).toBeCloseTo(2 - 2 * 88 / 400);
    expect(weights(root).transfers).toBeCloseTo(1);
  });

  it('a UI update during a drag keeps dragging', async () => {
    const { root, state } = await openPanel();
    sizePanes(root);
    const handle = sash(root, 'people');

    pointer(handle, 'pointerdown', 300);
    state.emit();
    pointer(document, 'pointermove', 250);

    expect(sash(root, 'people')).toBe(handle);
    expect(root.querySelector('.akashic-panel-panes')!.classList.contains('is-resizing')).toBe(true);
    expect(weights(root)).toEqual({ transfers: 1, invitations: 0.75, people: 1.25 });
    pointer(document, 'pointerup', 250);
  });

  it('arrow keys resize', async () => {
    const { app, root } = await openPanel();
    sizePanes(root);
    const handle = sash(root, 'people');

    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));

    expect(weights(root).invitations).toBeCloseTo(2 * 216 / 400);
    expect(weights(root).people).toBeCloseTo(2 - 2 * 216 / 400);
    expect(handle.getAttribute('aria-valuenow')).toBe('54');
    expect(app.saveLocalStorage).toHaveBeenLastCalledWith(PANEL_WEIGHTS_KEY, expect.objectContaining({
      transfers: 1,
    }));
  });

  it('a collapsed pane body is inert', async () => {
    const { root } = await openPanel();

    sectionToggle(root, 'People').click();

    expect(paneBody(root, 'people').hasAttribute('inert')).toBe(true);
    expect(paneBody(root, 'transfers').hasAttribute('inert')).toBe(false);
    sectionToggle(root, 'People').click();
    expect(paneBody(root, 'people').hasAttribute('inert')).toBe(false);
  });

  it('keeps focus on a pane control across an update', async () => {
    const { root, state } = await openPanel();
    const ben = [...root.querySelectorAll<HTMLButtonElement>('button.akashic-panel-person')]
      .find((row) => row.textContent?.includes('Ben'));
    if (ben === undefined) throw new Error('Missing Ben row');
    ben.focus();

    state.emit();

    const focused = document.activeElement as HTMLElement | null;
    expect(focused?.classList.contains('akashic-panel-person')).toBe(true);
    expect(focused?.textContent).toContain('Ben');
  });

  it('keeps focus on an account button across an update', async () => {
    const { root, state } = await openPanel();
    root.querySelector<HTMLButtonElement>('[aria-label="Account menu"]')!.focus();

    state.emit();

    expect((document.activeElement as HTMLElement | null)?.getAttribute('aria-label')).toBe('Account menu');
  });

  it('a second pointer cannot move or end the drag', async () => {
    const { root } = await openPanel();
    sizePanes(root);
    const panes = root.querySelector('.akashic-panel-panes')!;

    pointer(sash(root, 'people'), 'pointerdown', 300, 1);
    pointer(document, 'pointermove', 250, 2);
    expect(weights(root)).toEqual({ transfers: 1, invitations: 1, people: 1 });
    pointer(document, 'pointerup', 250, 2);
    expect(panes.classList.contains('is-resizing')).toBe(true);

    pointer(document, 'pointermove', 250, 1);
    expect(weights(root)).toEqual({ transfers: 1, invitations: 0.75, people: 1.25 });
    pointer(document, 'pointerup', 250, 1);
    expect(panes.classList.contains('is-resizing')).toBe(false);
  });
});

function sash(root: HTMLElement, id: string): HTMLElement {
  const match = root.querySelector<HTMLElement>(`.akashic-panel-sash[data-section="${id}"]`);
  if (match === null) throw new Error(`Missing handle: ${id}`);
  return match;
}

/** happy-dom does not lay out: every pane is 200 px high with a 32 px header. */
function sizePanes(root: HTMLElement): void {
  for (const id of ['transfers', 'invitations', 'people']) {
    const section = pane(root, id);
    vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ height: 200 } as DOMRect);
    const toggle = section.querySelector<HTMLElement>('.akashic-panel-section-toggle')!;
    vi.spyOn(toggle, 'getBoundingClientRect').mockReturnValue({ height: 32 } as DOMRect);
  }
}

function pointer(target: EventTarget, type: string, clientY: number, pointerId = 1): void {
  target.dispatchEvent(new PointerEvent(type, { clientY, pointerId, bubbles: true }));
}

function weights(root: HTMLElement): Record<string, number> {
  return Object.fromEntries(['transfers', 'invitations', 'people'].map((id) => [
    id,
    Number(pane(root, id).style.getPropertyValue('--akashic-section-weight')),
  ]));
}
