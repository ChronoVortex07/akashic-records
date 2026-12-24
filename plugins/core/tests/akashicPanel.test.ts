import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu, Modal, Notice } from 'obsidian';

import { SyncApiError } from '../src/sync/api';
import type { Invitation, Person } from '../src/sync/contract';
import { ROLE_INHERITED_MESSAGE } from '../src/ui/personAccess';
import { InvitationActions } from '../src/sync/invitationActions';
import type { EngineStatus, SyncEngine, SyncStatus } from '../src/sync/engine';
import type { RootRecord } from '../src/sync/registry';
import type { RootInfo } from '../src/sync/rootsContract';
import { TransferLane, type TransferView } from '../src/sync/transferLane';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import {
  AkashicPanel,
  type AkashicPanelHost,
} from '../src/ui/AkashicPanel';
import {
  AkashicUiState,
  type AkashicAccountView,
  type AkashicUiChange,
  type AkashicUiStateHost,
  type AkashicUiStateReader,
  type OverallView,
  type RootView,
  type StorageView,
} from '../src/ui/uiState';
import { FakeEl } from './stubs/obsidian';
import { deferred, flush } from './helpers';

const ROOT_A = 'a'.repeat(32);
const ROOT_B = 'b'.repeat(32);
const INVITATION = 'c'.repeat(32);
const USER_ME = '1'.repeat(32);
const USER_OWNER = '2'.repeat(32);
const USER_SAM = '3'.repeat(32);
const PANEL_SECTIONS_KEY = 'akashic-records-panel-collapsed';
const PANEL_WEIGHTS_KEY = 'akashic-records-panel-weights';
type StubMenuStatic = {
  shown: {
    items: Array<{
      title: string;
      icon: string;
      checked: boolean;
      warning: boolean;
      callback?: () => void;
    }>;
  } | null;
};

class TestUiState implements AkashicUiStateReader {
  generation = 1;
  account: AkashicAccountView = { kind: 'signed-out' };
  connection = { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' } as const;
  roots: RootView[] = [];
  transfers: TransferView[] = [];
  overall: OverallView = { state: 'signed-out', done: 0, total: 0 };
  invitations: Invitation[] = [];
  storage: StorageView | null = null;
  people = new Map<string, Person[]>();
  activeRoot: string | null = null;
  private readonly listeners = new Set<(change: AkashicUiChange) => void>();

  peopleFor(rootId: string): Promise<readonly Person[]> {
    return Promise.resolve(this.people.get(rootId) ?? []);
  }

  pathRoots = new Map<string, string>();

  rootIdForPath(path: string): string | null {
    return this.pathRoots.get(path) ?? this.activeRoot;
  }

  isLocalItem(_path: string): boolean {
    return false;
  }

  subscribe(listener: (change: AkashicUiChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(change: AkashicUiChange = { type: 'state' }): void {
    for (const listener of this.listeners) listener(change);
  }
}

function root(rootId = ROOT_A, name = 'Physics 2026'): RootView {
  return {
    rootId,
    name,
    kind: 'folder',
    role: 'owner',
    ownerName: 'Alex',
    path: name,
    state: 'live',
    notUploaded: 0,
  };
}

function signedIn(state: TestUiState): void {
  state.account = {
    kind: 'signed-in', userId: USER_ME, displayName: 'Alex', deviceName: 'iPad',
  };
  state.overall = { state: 'synced', done: 0, total: 0 };
  state.roots = [root()];
  state.activeRoot = ROOT_A;
}

function setup(state: AkashicUiStateReader = new TestUiState(), storage = new Map<string, unknown>()) {
  const app = {
    loadLocalStorage: vi.fn((key: string): unknown | null =>
      storage.has(key) ? storage.get(key) ?? null : null),
    saveLocalStorage: vi.fn((key: string, value: unknown | null) => {
      if (value === null) storage.delete(key);
      else storage.set(key, value);
    }),
  };
  const invitationMocks = {
    acceptInvitation: vi.fn(async (_id: string): Promise<unknown> => undefined),
    declineInvitation: vi.fn(async (_id: string): Promise<void> => undefined),
    checkInvitations: vi.fn(async (): Promise<void> => undefined),
  };
  const baseHost: AkashicPanelHost = {
    app: app as never,
    settings: { serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
    uiState: state,
    signIn: vi.fn(async () => undefined),
    openSignInCodeModal: vi.fn(),
    openSettings: vi.fn(),
    pauseTransfers: vi.fn(),
    resumeTransfers: vi.fn(),
    checkInvitations: invitationMocks.checkInvitations,
    watchInvitations: () => () => undefined,
    invitationActions: new InvitationActions({
      accept: (id) => invitationMocks.acceptInvitation(id),
      decline: (id) => invitationMocks.declineInvitation(id),
      refresh: () => invitationMocks.checkInvitations(),
      generation: () => state.generation,
      notice: (message) => { new Notice(message); },
    }),
    activeFilePath: vi.fn(() => 'Physics 2026/Lecture 2.md'),
    openShareTarget: vi.fn(),
    changePersonRole: vi.fn(async () => undefined),
    removePerson: vi.fn(async () => undefined),
    openDevicesModal: vi.fn(),
    signOut: vi.fn(async () => undefined),
    listRoots: vi.fn(async () => []),
    addRoots: vi.fn(async () => undefined),
    autoAdd: vi.fn(async () => true),
    setAutoAdd: vi.fn(async () => undefined),
    listDeletedRoots: vi.fn(async () => []),
    restoreDeletedRoot: vi.fn(async () => undefined),
    pendingSetup: () => null,
    resumeSyncSetup: vi.fn(async () => undefined),
    cancelSyncSetup: vi.fn(async () => undefined),
  };
  const host = Object.assign(baseHost, invitationMocks);
  const panel = new AkashicPanel({} as never, host);
  return { app, host, panel, root: panel.contentEl as unknown as FakeEl, state, storage };
}

function descendants(rootEl: FakeEl): FakeEl[] {
  return [rootEl, ...rootEl.children.flatMap(descendants)];
}

function button(rootEl: FakeEl, label: string): FakeEl {
  const match = descendants(rootEl).find((el) => el.tagName === 'button' && el.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

function labelledButton(rootEl: FakeEl, label: string): FakeEl {
  const match = descendants(rootEl).find((el) =>
    el.tagName === 'button' && el.attributes['aria-label'] === label);
  if (match === undefined) throw new Error(`Missing labelled button: ${label}`);
  return match;
}

function hasClass(el: FakeEl, className: string): boolean {
  return el.cls.split(' ').includes(className);
}

function withClass(rootEl: FakeEl, className: string): FakeEl[] {
  return descendants(rootEl).filter((el) => hasClass(el, className));
}

function personRow(rootEl: FakeEl, name: string): FakeEl {
  const match = withClass(rootEl, 'akashic-panel-person')
    .find((row) => descendants(row).some((el) => el.text === name));
  if (match === undefined) throw new Error(`Missing person row: ${name}`);
  return match;
}

function sectionToggle(rootEl: FakeEl, title: string): FakeEl {
  const match = withClass(rootEl, 'akashic-panel-section-toggle').find((toggle) =>
    descendants(toggle).some((el) =>
      hasClass(el, 'akashic-panel-section-title') && el.text === title));
  if (match === undefined) throw new Error(`Missing section toggle: ${title}`);
  return match;
}

function sectionTitles(rootEl: FakeEl): string[] {
  return withClass(rootEl, 'akashic-panel-section-toggle').map((toggle) => {
    const title = descendants(toggle).find((el) => hasClass(el, 'akashic-panel-section-title'));
    if (title === undefined) throw new Error('Section toggle has no title');
    return title.text;
  });
}

function pane(rootEl: FakeEl, id: string): FakeEl {
  const match = withClass(rootEl, 'akashic-panel-pane').find((el) => el.dataset.section === id);
  if (match === undefined) throw new Error(`Missing pane: ${id}`);
  return match;
}

function paneTitles(rootEl: FakeEl): string[] {
  const panes = withClass(rootEl, 'akashic-panel-panes')[0];
  if (panes === undefined) throw new Error('Missing panes');
  return sectionTitles(panes);
}

function weightOf(el: FakeEl): string | undefined {
  return el.cssProps['--akashic-section-weight'];
}

function menuItem(label: string): { click(): void } {
  const item = (Menu as unknown as StubMenuStatic).shown?.items.find(({ title }) => title === label);
  if (item === undefined) throw new Error(`Missing menu item: ${label}`);
  return { click: () => { item.callback?.(); } };
}

afterEach(() => {
  vi.restoreAllMocks();
  (Notice as unknown as { messages: string[] }).messages.length = 0;
  (Menu as unknown as StubMenuStatic).shown = null;
});

describe('Akashic panel', () => {
  it('panes keep their order and toggle in place', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.storage = { used: 1_048_576, total: 5 * 1_048_576 };
    const { app, panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(paneTitles(rootEl)).toEqual(['Transfers', 'Invitations', 'People']);
    expect(['transfers', 'invitations', 'people'].map((id) => hasClass(pane(rootEl, id), 'is-open')))
      .toEqual([true, true, true]);
    const people = sectionToggle(rootEl, 'People');
    expect((people as unknown as { ariaExpanded: string }).ariaExpanded).toBe('true');
    expect(withClass(people, 'akashic-panel-section-chevron')[0]?.dataset.icon).toBe('chevron-down');

    people.click();

    expect(paneTitles(rootEl)).toEqual(['Transfers', 'Invitations', 'People']);
    expect(hasClass(pane(rootEl, 'people'), 'is-open')).toBe(false);
    expect(sectionToggle(rootEl, 'People')).toBe(people);
    expect((people as unknown as { ariaExpanded: string }).ariaExpanded).toBe('false');
    expect(withClass(people, 'akashic-panel-section-chevron')[0]?.dataset.icon).toBe('chevron-right');
    expect(app.saveLocalStorage).toHaveBeenCalledWith(PANEL_SECTIONS_KEY, ['people']);
    expect(app.saveLocalStorage).toHaveBeenCalledWith(
      PANEL_WEIGHTS_KEY,
      { transfers: 1, invitations: 1 },
    );
    expect(rootEl.children.map(({ cls }) => cls)).toEqual([
      'akashic-panel-header',
      'akashic-panel-body',
      'akashic-panel-storage',
      'akashic-panel-account',
    ]);
    const storage = withClass(rootEl, 'akashic-panel-storage')[0]!;
    expect(storage.textContent).toBe('Storage 1 MB of 5 MB');
    expect(storage.children.map(({ tagName }) => tagName)).toEqual(['div', 'progress']);
  });

  it('restores open panes and weights per device', async () => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([
      [PANEL_SECTIONS_KEY, ['invitations']],
      [PANEL_WEIGHTS_KEY, { transfers: 0.5, people: 1.5 }],
    ]);
    const { app, panel, root: rootEl } = setup(state, storage);

    await panel.onOpen();

    expect(app.loadLocalStorage).toHaveBeenCalledWith(PANEL_SECTIONS_KEY);
    expect(app.loadLocalStorage).toHaveBeenCalledWith(PANEL_WEIGHTS_KEY);
    expect(paneTitles(rootEl)).toEqual(['Transfers', 'Invitations', 'People']);
    expect(hasClass(pane(rootEl, 'invitations'), 'is-open')).toBe(false);
    expect(weightOf(pane(rootEl, 'transfers'))).toBe('0.5');
    expect(weightOf(pane(rootEl, 'people'))).toBe('1.5');
  });

  it('ignores invalid weight storage', async () => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([[PANEL_WEIGHTS_KEY, { bogus: 1 }]]);
    const { panel, root: rootEl } = setup(state, storage);

    await panel.onOpen();

    expect(['transfers', 'invitations', 'people'].map((id) => weightOf(pane(rootEl, id))))
      .toEqual(['1', '1', '1']);
  });

  it('partial weight storage falls back to equal', async () => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([[PANEL_WEIGHTS_KEY, { transfers: 2 }]]);
    const { panel, root: rootEl } = setup(state, storage);

    await panel.onOpen();

    expect(['transfers', 'invitations', 'people'].map((id) => weightOf(pane(rootEl, id))))
      .toEqual(['1', '1', '1']);
  });

  it.each([
    ['unparseable text', '{'],
    ['non-array value', 42],
    ['unknown section id', ['bogus']],
    ['known and unknown section ids', ['transfers', 'bogus']],
  ])('ignores invalid collapsed-section storage: %s', async (_case, stored) => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([[PANEL_SECTIONS_KEY, stored]]);
    const { panel, root: rootEl } = setup(state, storage);

    await panel.onOpen();

    expect(['transfers', 'invitations', 'people'].map((id) => hasClass(pane(rootEl, id), 'is-open')))
      .toEqual([true, true, true]);
  });

  it('opening a pane joins at an equal share', async () => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([
      [PANEL_SECTIONS_KEY, ['invitations']],
      [PANEL_WEIGHTS_KEY, { transfers: 0.5, people: 1.5 }],
    ]);
    const { app, panel, root: rootEl } = setup(state, storage);
    await panel.onOpen();

    sectionToggle(rootEl, 'Invitations').click();

    expect(['transfers', 'invitations', 'people'].map((id) => weightOf(pane(rootEl, id))))
      .toEqual(['0.5', '1', '1.5']);
    expect(app.saveLocalStorage).toHaveBeenLastCalledWith(
      PANEL_WEIGHTS_KEY,
      { transfers: 0.5, invitations: 1, people: 1.5 },
    );
  });

  it('collapsed Transfers shows count and progress', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.transfers = ['1', '2'].map((id) => ({
      rootId: ROOT_A,
      nodeId: id.repeat(32),
      path: `Physics 2026/${id}.mp4`,
      direction: 'down' as const,
      done: 26,
      total: 50,
      state: 'active' as const,
    }));
    state.overall = { state: 'syncing', done: 52, total: 100 };
    const storage = new Map<string, unknown>([[PANEL_SECTIONS_KEY, ['transfers']]]);
    const { panel, root: rootEl } = setup(state, storage);

    await panel.onOpen();

    const transfers = sectionToggle(pane(rootEl, 'transfers'), 'Transfers');
    expect(withClass(transfers, 'akashic-panel-count')[0]?.text).toBe('2 · 52%');
  });

  it('Deleted view hides the panes and Back restores them', async () => {
    const state = new TestUiState();
    signedIn(state);
    const storage = new Map<string, unknown>([[PANEL_SECTIONS_KEY, ['invitations']]]);
    const { panel, root: rootEl } = setup(state, storage);
    await panel.onOpen();
    const panes = withClass(rootEl, 'akashic-panel-panes')[0]!;

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();
    await flush();

    expect(hasClass(panes, 'is-hidden')).toBe(true);
    expect(rootEl.textContent).toContain('Deleted Akashic folders');

    button(rootEl, 'Back').click();

    expect(withClass(rootEl, 'akashic-panel-panes')[0]).toBe(panes);
    expect(hasClass(panes, 'is-hidden')).toBe(false);
    expect(rootEl.textContent).not.toContain('Deleted Akashic folders');
    expect(hasClass(pane(rootEl, 'invitations'), 'is-open')).toBe(false);
  });

  it('sign-out then sign-in rebuilds the skeleton', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    const panes = withClass(rootEl, 'akashic-panel-panes')[0]!;

    state.account = { kind: 'signed-out' };
    state.emit();

    expect(withClass(rootEl, 'akashic-panel-panes')).toEqual([]);
    expect(button(rootEl, 'Continue in browser')).toBeDefined();

    signedIn(state);
    state.emit();

    const rebuilt = withClass(rootEl, 'akashic-panel-panes')[0];
    expect(rebuilt).toBeDefined();
    expect(rebuilt).not.toBe(panes);
    expect(paneTitles(rootEl)).toEqual(['Transfers', 'Invitations', 'People']);
    expect(withClass(rootEl, 'akashic-panel-sign-in')).toEqual([]);
  });

  it('People heading names the active root', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);

    await panel.onOpen();

    const people = sectionToggle(rootEl, 'People');
    expect(people.textContent).toBe('People · Lecture 2');
    expect(withClass(people, 'akashic-panel-count').map(({ text }) => text)).toEqual(['']);
  });

  it('renders the owner first while preserving the order of other people', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
      { userId: USER_OWNER, displayName: 'Owner', role: 'owner', email: null, inherited: false },
      { userId: USER_ME, displayName: 'Alex', role: 'manager', email: null, inherited: false },
    ]);
    const { panel, root: rootEl } = setup(state);

    await panel.onOpen();
    await flush();

    expect(withClass(rootEl, 'akashic-panel-person').map((row) => row.textContent)).toEqual([
      'O Owner owner',
      'S Sam editor',
      'A Alex manager',
    ]);
  });

  it('section counts reflect visible invitations and loaded people', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [
      {
        id: INVITATION,
        vaultId: ROOT_B,
        vaultName: 'Biology',
        fromName: 'Cara',
        role: 'editor',
        createdAt: '2026-12-08T00:00:00Z', companions: [],
      },
      {
        id: 'd'.repeat(32),
        vaultId: ROOT_B,
        vaultName: 'Chemistry',
        fromName: 'Dee',
        role: 'viewer',
        createdAt: '2026-12-08T00:00:00Z', companions: [],
      },
    ];
    const people = deferred<readonly Person[]>();
    vi.spyOn(state, 'peopleFor').mockImplementationOnce(() => people.promise);
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(withClass(sectionToggle(rootEl, 'Invitations'), 'akashic-panel-count')[0]?.text).toBe('2');
    button(rootEl, 'Accept').click();
    await flush();
    expect(withClass(sectionToggle(rootEl, 'Invitations'), 'akashic-panel-count')[0]?.text).toBe('1');

    people.resolve([
      { userId: USER_OWNER, displayName: 'Owner', role: 'owner', email: null, inherited: false },
      { userId: USER_ME, displayName: 'Alex', role: 'manager', email: null, inherited: false },
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    await flush();
    expect(withClass(sectionToggle(rootEl, 'People'), 'akashic-panel-count')[0]?.text).toBe('3');
  });

  it.each(['owner', 'manager'] as const)(
    'owners and managers can open a person\'s access menu: %s',
    async (role) => {
      const state = new TestUiState();
      signedIn(state);
      state.roots = [{ ...root(), role }];
      state.people.set(ROOT_A, [
        { userId: USER_OWNER, displayName: 'Owner', role: 'owner', email: null, inherited: false },
        { userId: USER_ME, displayName: 'Alex', role, email: null, inherited: false },
        { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
      ]);
      const { panel, root: rootEl } = setup(state);
      await panel.onOpen();
      await flush();

      personRow(rootEl, 'Sam').click();

      const menu = (Menu as unknown as StubMenuStatic).shown;
      expect(menu?.items.map((item) => `${item.title}${item.checked ? ' ✓' : ''}`)).toEqual([
        'Viewer', 'Editor ✓', 'Manager', 'Remove access',
      ]);
      expect(menu?.items[3]).toMatchObject({ icon: 'user-minus', warning: true });
    },
  );

  // A companion grant made before the upgrade does not follow its note (owner
  // ruling B6), so an effective manager must still be able to remove it.
  it('lets a manager who holds a file only through its note remove people but not invite or change roles', async () => {
    const state = new TestUiState();
    signedIn(state);
    const direct: RootView = { ...root(), kind: 'file', path: 'Photo.png', role: 'manager' };
    state.roots = [{ ...direct, leadRootId: ROOT_B }];
    state.pathRoots.set('Photo.png', ROOT_A);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.activeFilePath).mockReturnValue('Photo.png');
    await panel.onOpen();
    await flush();
    expect(withClass(rootEl, 'akashic-panel-share')).toEqual([]);
    personRow(rootEl, 'Sam').click();
    expect((Menu as unknown as StubMenuStatic).shown?.items.map(({ title }) => title)).toEqual(['Remove access']);
    menuItem('Remove access').click();
    await flush();
    expect(host.removePerson).toHaveBeenCalledExactlyOnceWith(ROOT_A, USER_SAM, state.generation);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual(['Removed Sam.']);

    // A role item opened while the file was held directly is refused once its note covers it.
    state.roots = [direct];
    state.emit({ type: 'state' });
    await flush();
    personRow(rootEl, 'Sam').click();
    const viewer = menuItem('Viewer');
    state.roots = [{ ...direct, leadRootId: ROOT_B }];
    state.emit({ type: 'state' });
    await flush();
    viewer.click();
    await flush();
    expect(host.changePersonRole).not.toHaveBeenCalled();
  });

  it('choosing a role calls the host and reloads people', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.changePersonRole).mockImplementation(async () => {
      state.people.set(ROOT_A, [
        { userId: USER_SAM, displayName: 'Sam', role: 'viewer', email: null, inherited: false },
      ]);
      state.emit({ type: 'people', rootId: ROOT_A, generation: state.generation });
    });
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Viewer').click();
    await flush();

    expect(host.changePersonRole).toHaveBeenCalledExactlyOnceWith(
      ROOT_A, USER_SAM, 'viewer', state.generation,
    );
    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(personRow(rootEl, 'Sam').textContent).toContain('viewer');
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Sam is now a viewer.',
    ]);
  });

  it('sends an explicit role choice after a successful change refresh fails', async () => {
    const state = new TestUiState();
    signedIn(state);
    const sam: Person = {
      userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false,
    };
    vi.spyOn(state, 'peopleFor')
      .mockResolvedValueOnce([sam])
      .mockRejectedValueOnce(new Error('refresh failed'));
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.changePersonRole)
      .mockImplementationOnce(async () => {
        state.emit({ type: 'people', rootId: ROOT_A, generation: state.generation });
      })
      .mockResolvedValueOnce(undefined);
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Manager').click();
    await flush();

    expect(host.changePersonRole).toHaveBeenNthCalledWith(
      1, ROOT_A, USER_SAM, 'manager', state.generation,
    );
    expect(state.peopleFor).toHaveBeenCalledTimes(2);
    expect(personRow(rootEl, 'Sam').textContent).toContain('editor');

    personRow(rootEl, 'Sam').click();
    menuItem('Editor').click();
    await flush();

    expect(host.changePersonRole).toHaveBeenNthCalledWith(
      2, ROOT_A, USER_SAM, 'editor', state.generation,
    );
  });

  it('serializes access changes and keeps person controls disabled through refresh', async () => {
    const state = new TestUiState();
    signedIn(state);
    const sam: Person = {
      userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false,
    };
    state.people.set(ROOT_A, [sam]);
    const mutation = deferred<void>();
    const refresh = deferred<readonly Person[]>();
    vi.spyOn(state, 'peopleFor')
      .mockResolvedValueOnce([sam])
      .mockImplementationOnce(() => refresh.promise);
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.changePersonRole).mockImplementation(async () => {
      await mutation.promise;
      state.emit({ type: 'people', rootId: ROOT_A, generation: state.generation });
    });
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    const manager = menuItem('Manager');
    const viewer = menuItem('Viewer');
    manager.click();
    await flush();

    expect(personRow(rootEl, 'Sam').disabled).toBe(true);
    viewer.click();
    expect(host.changePersonRole).toHaveBeenCalledExactlyOnceWith(
      ROOT_A, USER_SAM, 'manager', state.generation,
    );

    mutation.resolve();
    await flush();
    expect(state.peopleFor).toHaveBeenCalledTimes(2);
    expect(personRow(rootEl, 'Sam').disabled).toBe(true);
    viewer.click();
    expect(host.changePersonRole).toHaveBeenCalledTimes(1);

    refresh.resolve([{ ...sam, role: 'manager' }]);
    await flush();
    expect(personRow(rootEl, 'Sam')).toMatchObject({ disabled: false });
    expect(personRow(rootEl, 'Sam').textContent).toContain('manager');
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Sam is now a manager.',
    ]);
  });

  it('Remove access calls the host', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Remove access').click();
    await flush();

    expect(host.removePerson).toHaveBeenCalledExactlyOnceWith(
      ROOT_A, USER_SAM, state.generation,
    );
    expect((Notice as unknown as { messages: string[] }).messages).toEqual(['Removed Sam.']);
  });

  it('a raised person offers roles from the folder floor; the floor removes the raise', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false, inheritedRole: 'viewer' },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    expect(personRow(rootEl, 'Sam').children.some((child) => child.attributes['aria-label'] === 'Access from a folder above')).toBe(true);
    personRow(rootEl, 'Sam').click();
    expect((Menu as unknown as StubMenuStatic).shown?.items.map(({ title }) => title)).toEqual(['Viewer', 'Editor', 'Manager']);
    menuItem('Viewer').click();
    await flush();

    expect(host.removePerson).toHaveBeenCalledExactlyOnceWith(ROOT_A, USER_SAM, state.generation);
    expect(host.changePersonRole).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages).toEqual(['Sam is now a viewer.']);
  });

  it('role_inherited shows the folder-above notice', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.changePersonRole).mockRejectedValue(new SyncApiError('role_inherited', 'inherited'));
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Viewer').click();
    await flush();

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([ROLE_INHERITED_MESSAGE]);
  });

  it('a person inherited at the floor can only be raised and not removed', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: true, inheritedRole: 'editor' },
    ]);
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    expect((Menu as unknown as StubMenuStatic).shown?.items.map(({ title }) => title)).toEqual(['Manager']);
  });

  it.each(['editor', 'viewer'] as const)('editors and viewers get plain person rows: %s', async (role) => {
    const state = new TestUiState();
    signedIn(state);
    state.roots = [{ ...root(), role }];
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    expect(personRow(rootEl, 'Sam').tagName).toBe('div');
    personRow(rootEl, 'Sam').click();
    expect((Menu as unknown as StubMenuStatic).shown).toBeNull();
  });

  it('no menu on the owner row or your own row', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_OWNER, displayName: 'Owner', role: 'owner', email: null, inherited: false },
      { userId: USER_ME, displayName: 'Alex', role: 'manager', email: null, inherited: false },
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    expect(personRow(rootEl, 'Owner').tagName).toBe('div');
    expect(personRow(rootEl, 'Alex').tagName).toBe('div');
    expect(personRow(rootEl, 'Sam').tagName).toBe('button');
    personRow(rootEl, 'Owner').click();
    personRow(rootEl, 'Alex').click();
    expect((Menu as unknown as StubMenuStatic).shown).toBeNull();
  });

  it('stale person-menu click does nothing', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    state.generation++;
    menuItem('Manager').click();
    menuItem('Remove access').click();
    await flush();

    expect(host.changePersonRole).not.toHaveBeenCalled();
    expect(host.removePerson).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);
  });

  it('stale person-menu click after a same-generation active-root switch does nothing', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.roots = [root(), root(ROOT_B, 'Biology')];
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    state.activeRoot = ROOT_B;
    menuItem('Manager').click();
    menuItem('Remove access').click();
    await flush();

    expect(state.generation).toBe(1);
    expect(host.changePersonRole).not.toHaveBeenCalled();
    expect(host.removePerson).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);
  });

  it('a refused change shows one notice and keeps the list', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.changePersonRole).mockRejectedValue(new Error('forbidden'));
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Manager').click();
    await flush();

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Could not change access. Try again.',
    ]);
    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(personRow(rootEl, 'Sam').textContent).toContain('editor');
  });

  it('a refused removal shows one notice and keeps the list', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [
      { userId: USER_SAM, displayName: 'Sam', role: 'editor', email: null, inherited: false },
    ]);
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.removePerson).mockRejectedValue(new Error('forbidden'));
    await panel.onOpen();
    await flush();

    personRow(rootEl, 'Sam').click();
    menuItem('Remove access').click();
    await flush();

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Could not change access. Try again.',
    ]);
    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(personRow(rootEl, 'Sam').textContent).toContain('editor');
  });

  it('panel People follows the open file and Share opens it', async () => {
    const state = new TestUiState();
    signedIn(state);
    const nested = { ...root(ROOT_B, 'Labs'), path: 'Physics 2026/Labs' };
    state.roots = [root(), nested];
    state.pathRoots.set('Physics 2026/Labs/Bench.md', ROOT_B);
    state.pathRoots.set('Physics 2026/Labs/photo.png', ROOT_B);
    state.pathRoots.set('Physics 2026/Labs', ROOT_B);
    const person = (id: string, displayName: string, inherited: boolean) =>
      ({ userId: id, displayName, role: 'editor' as const, email: null, inherited });
    state.people.set(ROOT_A, [person('4'.repeat(32), 'Ana', false)]);
    state.people.set(ROOT_B, [person('5'.repeat(32), 'Ben', false), person('6'.repeat(32), 'Cy', true)]);
    const { panel, root: rootEl, host } = setup(state);
    await panel.onOpen();
    await flush();
    expect(sectionToggle(rootEl, 'People').textContent).toMatch(/^People · Lecture 2( \d+)?$/);
    expect(personRow(rootEl, 'Ana')).toBeDefined();
    button(rootEl, 'Share').click();
    expect(host.openShareTarget).toHaveBeenLastCalledWith(
      { rootId: ROOT_A, rel: 'Lecture 2.md', name: 'Lecture 2', kind: 'file' },
    );

    vi.mocked(host.activeFilePath).mockReturnValue('Physics 2026/Labs/Bench.md');
    state.emit();
    await flush();
    expect(sectionToggle(rootEl, 'People').textContent).toMatch(/^People · Bench( \d+)?$/);
    expect(rootEl.textContent).toContain('Ben');
    expect(rootEl.textContent).not.toContain('Ana');
    const lock = descendants(personRow(rootEl, 'Cy')).find((el) => hasClass(el, 'akashic-panel-lock'));
    expect(lock?.attributes['aria-label']).toBe('Access from a folder above');
    button(rootEl, 'Share').click();
    expect(host.openShareTarget).toHaveBeenLastCalledWith(
      { rootId: ROOT_B, rel: 'Bench.md', name: 'Bench', kind: 'file' },
    );

    vi.mocked(host.activeFilePath).mockReturnValue('Physics 2026/Labs/photo.png');
    state.emit();
    await flush();
    expect(sectionToggle(rootEl, 'People').textContent).toMatch(/^People · photo\.png( \d+)?$/);
  });

  it('viewers and editors see no Share in the panel', async () => {
    for (const role of ['viewer', 'editor'] as const) {
      const state = new TestUiState();
      signedIn(state);
      state.roots = [{ ...root(), role }];
      const { panel, root: rootEl } = setup(state);
      await panel.onOpen();
      await flush();
      expect(descendants(rootEl).some((el) => el.tagName === 'button' && el.textContent === 'Share')).toBe(false);
    }
  });

  it('Share is an accent button', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);

    await panel.onOpen();

    const share = button(rootEl, 'Share');
    expect(share.cls.split(' ')).toEqual(expect.arrayContaining(['mod-cta', 'akashic-panel-share']));
    expect(descendants(share).some(({ dataset }) => dataset.icon === 'share')).toBe(true);
  });

  it('device name is not a right-aligned value', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);

    await panel.onOpen();

    const device = descendants(rootEl).find((el) => el.tagName === 'span' && el.text === 'iPad');
    expect(device).toBeDefined();
    expect(device?.cls.split(' ')).toContain('akashic-panel-device');
    expect(device?.cls.split(' ')).not.toContain('akashic-panel-value');
  });

  it('account actions are accessible icon buttons', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);

    await panel.onOpen();

    const account = withClass(rootEl, 'akashic-panel-account')[0]!;
    const actions = descendants(account).filter((element) => element.tagName === 'button');
    expect(actions.map((action) => ({
      label: action.attributes['aria-label'],
      icon: action.dataset.icon,
      text: action.textContent,
    }))).toEqual([
      { label: 'Devices', icon: 'smartphone', text: '' },
      { label: 'Akashic settings', icon: 'settings', text: '' },
      { label: 'Account menu', icon: 'more-horizontal', text: '' },
    ]);
  });

  it('P4 F25 opens the account More actions in an Obsidian Menu', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { panel, root: rootEl } = setup(state);
    const show = vi.spyOn(Menu.prototype, 'showAtMouseEvent');
    await panel.onOpen();
    const event = { clientX: 24, clientY: 48 } as MouseEvent;

    (panel as unknown as { openMoreMenu(event: MouseEvent): void }).openMoreMenu(event);

    expect(show).toHaveBeenCalledExactlyOnceWith(event);
    expect(rootEl.find('akashic-panel-menu')).toBeUndefined();
  });

  it('P4 F27 initializes later Add selection from the saved automatic-add preference', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { host, panel } = setup(state);
    vi.mocked(host.autoAdd).mockResolvedValue(false);
    vi.mocked(host.listRoots).mockResolvedValue([{
      id: ROOT_B, name: 'Biology', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    const originalOpen = Modal.prototype.open;
    let opened: AddRootsModal | null = null;
    vi.spyOn(AddRootsModal.prototype, 'open').mockImplementation(function (this: AddRootsModal) {
      opened = this;
      originalOpen.call(this);
    });
    await panel.onOpen();

    await (panel as unknown as { openAddRoots(): Promise<void> }).openAddRoots();

    expect(host.autoAdd).toHaveBeenCalledOnce();
    const setting = (opened as unknown as { contentEl: FakeEl }).contentEl.settings
      .find(({ nameEl }) => nameEl.text === 'Add new items automatically');
    expect(setting?.controls[0]).toMatchObject({ value: false });
  });

  it('P4 F28 reloads active-root People from the shared people-change invalidation', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [{
      userId: '1'.repeat(32), displayName: 'Alex', role: 'owner', email: null, inherited: false,
    }]);
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();
    expect(rootEl.textContent).toContain('Alex');

    state.people.set(ROOT_A, [{
      userId: '2'.repeat(32), displayName: 'Ana', role: 'editor', email: null, inherited: false,
    }]);
    state.emit({ type: 'people', rootId: ROOT_A, generation: state.generation });
    await flush();

    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(rootEl.textContent).toContain('Ana');
  });

  it('reloads active-root People when the people of every root may have changed', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.people.set(ROOT_A, [{
      userId: '1'.repeat(32), displayName: 'Alex', role: 'owner', email: null, inherited: false,
    }]);
    const peopleFor = vi.spyOn(state, 'peopleFor');
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();
    await flush();

    state.people.set(ROOT_A, [{
      userId: '2'.repeat(32), displayName: 'Ana', role: 'editor', email: null, inherited: false,
    }]);
    state.emit({ type: 'people', rootId: null, generation: state.generation });
    await flush();

    expect(peopleFor).toHaveBeenCalledTimes(2);
    expect(rootEl.textContent).toContain('Ana');
  });

  it('signed-out panel is the sign-in page', async () => {
    const { host, panel, root: rootEl } = setup();
    await panel.onOpen();

    expect(rootEl.textContent).toContain('Akashic');
    expect(rootEl.textContent).toContain('Sign in');
    expect(rootEl.textContent).toContain('Continue in browser');
    expect(rootEl.textContent).toContain('Use a code');
    expect(rootEl.textContent).toContain('https://api.example.test');
    expect(rootEl.textContent).toContain('Change');
    expect(rootEl.textContent).toContain('Not signed in');

    button(rootEl, 'Continue in browser').click();
    expect(host.signIn).toHaveBeenCalledOnce();
    button(rootEl, 'Use a code').click();
    expect(host.openSignInCodeModal).toHaveBeenCalledOnce();
  });

  it('the panel shows only the positive root count, never a file list', async () => {
    const pending = ['Physics 2026/Private pending note.md', 'Physics 2026/Talk.md', 'Physics 2026/Chart.png'];
    const roots = new Map([
      [ROOT_A, { ...liveStatus(), notUploaded: pending.length }],
      [ROOT_B, { ...liveStatus(), notUploaded: 1 }],
    ]);
    const projection = projectionHost(projectionEngine(roots), async () => [
      record(ROOT_A, 'Physics 2026'), record(ROOT_B, 'Biology'),
    ]);
    projection.rootIdForPath = (path) => path.startsWith('Biology/') ? ROOT_B : ROOT_A;
    const ui = new AkashicUiState(projection);
    await ui.refresh();
    const { host, panel, root: rootEl } = setup(ui);
    vi.mocked(host.activeFilePath).mockReturnValue(pending[0]!);
    await panel.onOpen();
    const statuses = () => withClass(pane(rootEl, 'transfers'), 'akashic-panel-line').map((line) => line.textContent);
    expect(rootEl.textContent).toContain('3 not uploaded');
    expect(rootEl.textContent).not.toContain('Private pending note.md');
    expect(statuses()).toEqual(['Physics 2026 3 not uploaded', 'Biology 1 not uploaded']);
    expect(pane(rootEl, 'transfers').textContent).not.toContain('Private pending note');
    expect(rootEl.textContent).not.toContain('Pause all');

    vi.mocked(host.activeFilePath).mockReturnValue('Biology/Outline.md');
    await ui.refresh();
    expect(statuses()).toEqual(['Biology 1 not uploaded', 'Physics 2026 3 not uploaded']);
    roots.set(ROOT_B, liveStatus());
    await ui.refresh();
    expect(statuses()).toEqual(['Physics 2026 3 not uploaded']);
    expect(rootEl.textContent).not.toContain('0 not uploaded');
    roots.set(ROOT_A, liveStatus());
    await ui.refresh();
    expect(rootEl.textContent).not.toContain('not uploaded');
    await panel.onClose();
    ui.dispose();
  });

  it('Resume all releases a paused restoration download while the root is starting', async () => {
    const lane = new TransferLane();
    lane.pause();
    const restore = vi.fn(async () => undefined);
    const pending = lane.submit({ rootId: ROOT_A, nodeId: '1'.repeat(32), direction: 'down',
      priority: 'download', size: 4, path: 'Physics 2026/scan.pdf', run: restore });
    const engine = projectionEngine(new Map([[ROOT_A, { ...liveStatus(), state: 'starting' }]]));
    engine.transfers = () => lane.transfers();
    const ui = new AkashicUiState(projectionHost(engine, async () => [record(ROOT_A, 'Physics 2026')]));
    await ui.refresh();
    const { host, panel, root: rootEl } = setup(ui);
    vi.mocked(host.resumeTransfers).mockImplementation(() => lane.resume());
    try {
      await panel.onOpen();
      expect(ui.overall.state).toBe('starting');
      expect(restore).not.toHaveBeenCalled();
      button(rootEl, 'Resume all').click();
      await pending;
      expect(restore).toHaveBeenCalledOnce();
      expect(host.pauseTransfers).not.toHaveBeenCalled();
    } finally {
      lane.resume();
      await panel.onClose();
      ui.dispose();
    }
  });

  it('panel lists transfers with progress and Pause all pauses the lane', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.roots = [{ ...root(), notUploaded: 2 }];
    state.transfers = [{
      rootId: ROOT_A,
      nodeId: '1'.repeat(32),
      path: 'Physics 2026/Lab video.mp4',
      direction: 'down',
      done: 32 * 1_048_576,
      total: 70 * 1_048_576,
      state: 'active',
    }];
    state.overall = {
      state: 'syncing',
      done: state.transfers[0]!.done,
      total: state.transfers[0]!.total,
    };
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(rootEl.textContent).toContain('Transfers');
    expect(rootEl.textContent).toContain('Physics 2026 2 not uploaded');
    expect(rootEl.textContent).toContain('Lab video.mp4');
    expect(rootEl.textContent).toContain('↓ 32 MB of 70 MB');
    const progress = descendants(rootEl).find((el) => el.tagName === 'progress');
    expect(progress).toMatchObject({ value: 32 * 1_048_576, max: 70 * 1_048_576 });

    button(rootEl, 'Pause all').click();
    expect(host.pauseTransfers).toHaveBeenCalledOnce();
  });

  it('forwards invitation acceptance to the host and removes the settled card', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [{
      id: INVITATION,
      vaultId: ROOT_B,
      vaultName: 'Biology',
      fromName: 'Cara',
      role: 'editor',
      createdAt: '2026-12-08T00:00:00Z', companions: [],
    }];
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.acceptInvitation).mockImplementation(async (id) => {
      expect(id).toBe(INVITATION);
      state.invitations = [];
      state.emit();
    });
    await panel.onOpen();

    expect(rootEl.textContent).toContain('Cara shared “Biology” with you as editor');
    button(rootEl, 'Accept').click();
    await flush();

    expect(host.acceptInvitation).toHaveBeenCalledExactlyOnceWith(INVITATION);
    expect(rootEl.textContent).not.toContain('Cara shared “Biology”');
  });

  it('an answer started on another surface disables the panel buttons', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [{
      id: INVITATION, vaultId: ROOT_B, vaultName: 'Biology', fromName: 'Cara', role: 'editor',
      createdAt: '2026-12-08T00:00:00Z', companions: [],
    }];
    const { host, panel, root: rootEl } = setup(state);
    const pending = deferred<undefined>();
    vi.mocked(host.acceptInvitation).mockImplementation(() => pending.promise);
    await panel.onOpen();
    expect(button(rootEl, 'Accept').disabled).toBe(false);

    const answer = host.invitationActions.answer(INVITATION, true);
    expect(button(rootEl, 'Accept').disabled).toBe(true);
    expect(button(rootEl, 'Decline').disabled).toBe(true);
    pending.resolve(undefined);
    await answer;
    await flush();
    expect(rootEl.textContent).not.toContain('Cara shared “Biology”');
  });

  it('an invitation group shows as one invitation answered once', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [{
      id: INVITATION, vaultId: ROOT_B, vaultName: 'Plan.md', fromName: 'Cara', role: 'editor',
      createdAt: '2026-12-08T00:00:00Z',
      companions: [{ rootId: ROOT_A, name: 'photo.png', kind: 'file' }],
    }];
    const { host, panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(rootEl.textContent).toContain('Cara shared “Plan.md” with you as editor');
    expect(rootEl.textContent).not.toContain('photo.png');
    button(rootEl, 'Accept').click();
    await flush();
    expect(host.acceptInvitation).toHaveBeenCalledExactlyOnceWith(INVITATION);
  });

  it('Add from Akashic lists only roots this vault does not hold', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { host, panel, root: rootEl } = setup(state);
    const roots: RootInfo[] = [
      { id: ROOT_A, name: 'Physics 2026', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null },
      { id: ROOT_B, name: 'Biology', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null },
    ];
    vi.mocked(host.listRoots).mockResolvedValue(roots);
    let opened: AddRootsModal | null = null;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(AddRootsModal.prototype, 'open').mockImplementation(function (this: AddRootsModal) {
      opened = this;
      originalOpen.call(this);
    });
    await panel.onOpen();

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Add from Akashic…').click();
    await flush();

    expect(opened).not.toBeNull();
    const names = ((opened as unknown as { contentEl: FakeEl }).contentEl.settings)
      .map((setting) => setting.nameEl.text);
    expect(names).toContain('Biology');
    expect(names).not.toContain('Physics 2026');
  });

  it('forwards a deleted-root restore to the host and removes the settled row', async () => {
    const state = new TestUiState();
    signedIn(state);
    const deleted: RootInfo = {
      id: ROOT_B,
      name: 'Biology',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Alex',
      parent: null,
      leadRootId: null,
    };
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listDeletedRoots).mockResolvedValue([deleted]);
    await panel.onOpen();

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();
    await flush();
    expect(rootEl.textContent).toContain('Biology');
    button(rootEl, 'Restore').click();
    await flush();

    expect(host.restoreDeletedRoot).toHaveBeenCalledExactlyOnceWith(ROOT_B);
    expect(rootEl.textContent).not.toContain('Biology');
  });

  it.each(['accepted', 'declined'] as const)(
    'keeps a successfully %s invitation settled when refresh fails',
    async (answer) => {
      const state = new TestUiState();
      signedIn(state);
      state.invitations = [{
        id: INVITATION,
        vaultId: ROOT_B,
        vaultName: 'Biology',
        fromName: 'Cara',
        role: 'editor',
        createdAt: '2026-12-08T00:00:00Z', companions: [],
      }];
      const { host, panel, root: rootEl } = setup(state);
      vi.mocked(host.checkInvitations).mockRejectedValueOnce(new Error('offline'));
      await panel.onOpen();

      button(rootEl, answer === 'accepted' ? 'Accept' : 'Decline').click();
      await flush();
      state.emit();

      expect(rootEl.textContent).not.toContain('Cara shared “Biology”');
      expect((Notice as unknown as { messages: string[] }).messages).toContain(
        `The invitation was ${answer}, but the invitations list could not be refreshed. Try again.`,
      );
    },
  );

  it('drops an old trash response after an account switch and a new trash request', async () => {
    const state = new TestUiState();
    signedIn(state);
    const oldTrash = deferred<RootInfo[]>();
    const newTrash = deferred<RootInfo[]>();
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listDeletedRoots)
      .mockImplementationOnce(() => oldTrash.promise)
      .mockImplementationOnce(() => newTrash.promise);
    await panel.onOpen();

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();
    state.generation++;
    state.account = {
      kind: 'signed-in', userId: '4'.repeat(32), displayName: 'Bea', deviceName: 'Phone',
    };
    state.roots = [root(ROOT_A, 'Bea root')];
    state.emit();
    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();

    oldTrash.resolve([{
      id: ROOT_B, name: 'Account A secret', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await flush();
    expect(rootEl.textContent).not.toContain('Account A secret');

    newTrash.resolve([{
      id: ROOT_A, name: 'Account B trash', kind: 'folder', role: 'owner', ownerName: 'Bea', parent: null, leadRootId: null,
    }]);
    await flush();
    expect(rootEl.textContent).toContain('Account B trash');
  });

  it('closes the add-roots modal when the account generation changes', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listRoots).mockResolvedValue([{
      id: ROOT_B, name: 'Biology', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    let opened: AddRootsModal | null = null;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(AddRootsModal.prototype, 'open').mockImplementation(function (this: AddRootsModal) {
      opened = this;
      originalOpen.call(this);
    });
    await panel.onOpen();
    labelledButton(rootEl, 'Account menu').click();
    menuItem('Add from Akashic…').click();
    await flush();
    expect(opened).not.toBeNull();
    expect((opened as unknown as { opened: boolean }).opened).toBe(true);

    state.generation++;
    state.account = {
      kind: 'signed-in', userId: '4'.repeat(32), displayName: 'Bea', deviceName: 'Phone',
    };
    state.emit();

    expect((opened as unknown as { opened: boolean }).opened).toBe(false);
  });

  it('drops an add-roots list that resolves after the account generation changes', async () => {
    const state = new TestUiState();
    signedIn(state);
    const roots = deferred<RootInfo[]>();
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listRoots).mockImplementationOnce(() => roots.promise);
    const open = vi.spyOn(AddRootsModal.prototype, 'open');
    await panel.onOpen();

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Add from Akashic…').click();
    state.generation++;
    state.account = {
      kind: 'signed-in', userId: '4'.repeat(32), displayName: 'Bea', deviceName: 'Phone',
    };
    state.emit();
    roots.resolve([{
      id: ROOT_B, name: 'Account A secret', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    await flush();

    expect(open).not.toHaveBeenCalled();
    expect(rootEl.textContent).not.toContain('Account A secret');
  });

  it('reports people, add-list, trash-list, and restore failures', async () => {
    const state = new TestUiState();
    signedIn(state);
    vi.spyOn(state, 'peopleFor').mockRejectedValue(new Error('offline'));
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listRoots).mockRejectedValue(new Error('offline'));
    vi.mocked(host.listDeletedRoots).mockRejectedValue(new Error('offline'));
    vi.mocked(host.restoreDeletedRoot).mockRejectedValue(new Error('offline'));
    await panel.onOpen();
    await flush();

    labelledButton(rootEl, 'Account menu').click();
    menuItem('Add from Akashic…').click();
    await flush();
    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();
    await flush();

    vi.mocked(host.listDeletedRoots).mockResolvedValueOnce([{
      id: ROOT_B, name: 'Biology', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    }]);
    button(rootEl, 'Back').click();
    labelledButton(rootEl, 'Account menu').click();
    menuItem('Deleted Akashic folders').click();
    await flush();
    button(rootEl, 'Restore').click();
    await flush();

    expect((Notice as unknown as { messages: string[] }).messages).toEqual(expect.arrayContaining([
      'Could not load people. Try again.',
      'Could not load Akashic folders. Try again.',
      'Could not load deleted Akashic folders. Try again.',
      'Could not restore Biology. Try again.',
    ]));
    expect(button(rootEl, 'Restore').disabled).toBe(false);
  });

  it('has no explanatory paragraph elements', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [{
      id: INVITATION,
      vaultId: ROOT_B,
      vaultName: 'Biology',
      fromName: 'Cara',
      role: 'editor',
      createdAt: '2026-12-08T00:00:00Z', companions: [],
    }];
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(descendants(rootEl).filter(({ tagName }) => tagName === 'p')).toEqual([]);
  });
});

describe('Akashic UI state', () => {
  it.each([
    ['unacknowledged upload', { notUploaded: 1 }, new Map([[ROOT_A, { ...liveStatus(), notUploaded: 1 }]]), 'syncing'],
    ['pending note update', { pendingDocumentUpdates: 1 }, new Map([[ROOT_A, liveStatus()]]), 'syncing'],
    ['queued tree operation', { queued: 1 }, new Map([[ROOT_A, liveStatus()]]), 'syncing'],
    ['queued attachment', { files: { ...liveStatus().files, queued: 1 } }, new Map([[ROOT_A, liveStatus()]]), 'syncing'],
    ['mixed live and offline roots', {}, new Map([
      [ROOT_A, liveStatus()],
      [ROOT_B, { ...liveStatus(), state: 'offline' as const }],
    ]), 'offline'],
  ] as const)('P4 F26 does not report Synced with %s', async (_scenario, aggregatePatch, roots, expected) => {
    const aggregate = { ...liveStatus(), ...aggregatePatch };
    const engine = {
      status: () => ({ aggregate, roots }),
      transfers: () => [],
    } as unknown as SyncEngine;
    const ui = new AkashicUiState(projectionHost(
      engine,
      async () => [...roots.keys()].map((rootId) => record(rootId, rootId === ROOT_A ? 'A' : 'B')),
    ));

    await ui.refresh();

    expect(ui.overall.state).toBe(expected);
    ui.dispose();
  });

  it('projects only roots this account can see', async () => {
    const status = liveStatus();
    status.files.storage = { usedBytes: 10, quotaBytes: 50 };
    const engineStatus: EngineStatus = {
      aggregate: status,
      accountStorage: { usedBytes: 12, quotaBytes: 50 },
      roots: new Map([[ROOT_A, status]]),
    };
    const localItemForPath = vi.fn((path: string) => path === 'Visible/Private'
      ? { rootId: ROOT_A, rel: 'Private' }
      : null);
    const engine = {
      status: () => engineStatus,
      transfers: () => [],
      localItemForPath,
    } as unknown as SyncEngine;
    const rootRecords: RootRecord[] = [
      record(ROOT_A, 'Visible'),
      record(ROOT_B, 'Stale'),
    ];
    const people = vi.fn(async () => [{
      userId: '1'.repeat(32),
      displayName: 'Cara',
      role: 'editor' as const,
      email: null,
      inherited: false,
    }]);
    const host: AkashicUiStateHost = {
      generation: () => 1,
      sessionState: () => ({
        kind: 'signed_in',
        user: { id: '2'.repeat(32), email: null, display_name: 'Alex', role: 'member' },
        deviceSessionId: '3'.repeat(32),
        deviceName: 'iPad',
      }),
      connectionSnapshot: () => ({ kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' }),
      engine: () => engine,
      rootRecords: async () => rootRecords,
      invitations: () => [],
      people,
      rootIdForPath: () => ROOT_A,
      subscribeSession: () => () => undefined,
      subscribeConnection: () => () => undefined,
      subscribeUi: () => () => undefined,
      subscribeInvitations: () => () => undefined,
    };
    const ui = new AkashicUiState(host);

    await ui.refresh();

    expect(ui.account).toMatchObject({ kind: 'signed-in', userId: '2'.repeat(32) });
    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_A]);
    expect(ui.storage).toEqual({ used: 12, total: 50 });
    expect(await ui.peopleFor(ROOT_B)).toEqual([]);
    expect(people).not.toHaveBeenCalled();
    expect(await ui.peopleFor(ROOT_A)).toHaveLength(1);
    expect(people).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    expect(ui.isLocalItem('Visible/Private')).toBe(true);
    expect(ui.isLocalItem('Visible/Private/Note.md')).toBe(false);
    expect(localItemForPath).toHaveBeenCalledWith('Visible/Private');
    expect(localItemForPath).toHaveBeenCalledWith('Visible/Private/Note.md');
    rootRecords[0] = { ...rootRecords[0]!, kind: 'file', role: 'manager', leadRootId: ROOT_B };
    await ui.refresh();
    expect(ui.roots[0]).toMatchObject({ role: 'manager', leadRootId: ROOT_B });
    ui.dispose();
  });

  it('clears roots before the first account-transition emit and drops old people results', async () => {
    let generation = 1;
    let session = signedInSession('Alex', '2'.repeat(32));
    let engine = projectionEngine(new Map([[ROOT_A, liveStatus()]]));
    const rootRecords = vi.fn(async () => [record(ROOT_A, 'Visible A')]);
    const pendingPeople = deferred<readonly Person[]>();
    const people = vi.fn(() => pendingPeople.promise);
    const host: AkashicUiStateHost = {
      generation: () => generation,
      sessionState: () => session,
      connectionSnapshot: () => ({ kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' }),
      engine: () => engine,
      rootRecords,
      invitations: () => [],
      people,
      rootIdForPath: () => ROOT_A,
      subscribeSession: () => () => undefined,
      subscribeConnection: () => () => undefined,
      subscribeUi: () => () => undefined,
      subscribeInvitations: () => () => undefined,
    };
    const ui = new AkashicUiState(host);
    await flush();
    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_A]);
    const oldPeople = ui.peopleFor(ROOT_A);

    const nextRecords = deferred<RootRecord[]>();
    rootRecords.mockImplementationOnce(() => nextRecords.promise);
    generation = 2;
    session = signedInSession('Bea', '4'.repeat(32));
    engine = projectionEngine(new Map([[ROOT_B, liveStatus()]]));
    const refreshing = ui.refresh();

    expect(ui.generation).toBe(2);
    expect(ui.roots).toEqual([]);
    expect(await ui.peopleFor(ROOT_A)).toEqual([]);
    expect(people).toHaveBeenCalledOnce();
    pendingPeople.resolve([{
      userId: '5'.repeat(32), displayName: 'Cara', role: 'editor', email: null, inherited: false,
    }]);
    expect(await oldPeople).toEqual([]);
    nextRecords.resolve([record(ROOT_B, 'Visible B')]);
    await refreshing;
    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_B]);
    ui.dispose();
  });

  it('removes a revoked root before waiting for the registry read', async () => {
    let status = new Map([[ROOT_A, liveStatus()]]);
    const engine = {
      status: () => ({ aggregate: liveStatus(), roots: status }),
      transfers: () => [],
    } as unknown as SyncEngine;
    const rootRecords = vi.fn(async () => [record(ROOT_A, 'Visible')]);
    const host = projectionHost(engine, rootRecords);
    const ui = new AkashicUiState(host);
    await flush();
    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_A]);

    const pending = deferred<RootRecord[]>();
    rootRecords.mockImplementationOnce(() => pending.promise);
    status = new Map();
    const refreshing = ui.refresh();

    expect(ui.roots).toEqual([]);
    pending.resolve([record(ROOT_A, 'Stale')]);
    await refreshing;
    expect(ui.roots).toEqual([]);
    ui.dispose();
  });

  it('fails closed when the registry root read is rejected', async () => {
    const engine = projectionEngine(new Map([[ROOT_A, liveStatus()]]));
    const rootRecords = vi.fn(async () => [record(ROOT_A, 'Visible')]);
    const ui = new AkashicUiState(projectionHost(engine, rootRecords));
    await flush();
    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_A]);

    rootRecords.mockRejectedValueOnce(new Error('indexeddb failed'));
    await ui.refresh();

    expect(ui.roots).toEqual([]);
    ui.dispose();
  });
});

function signedInSession(displayName: string, userId: string) {
  return {
    kind: 'signed_in' as const,
    user: { id: userId, email: null, display_name: displayName, role: 'member' as const },
    deviceSessionId: '3'.repeat(32),
    deviceName: 'iPad',
  };
}

function projectionEngine(roots: EngineStatus['roots']): SyncEngine {
  return {
    status: () => ({ aggregate: liveStatus(), roots }),
    transfers: () => [],
  } as unknown as SyncEngine;
}

function projectionHost(
  engine: SyncEngine,
  rootRecords: () => Promise<RootRecord[]>,
): AkashicUiStateHost {
  return {
    generation: () => 1,
    sessionState: () => signedInSession('Alex', '2'.repeat(32)),
    connectionSnapshot: () => ({ kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' }),
    engine: () => engine,
    rootRecords,
    invitations: () => [],
    people: async () => [],
    rootIdForPath: () => ROOT_A,
    subscribeSession: () => () => undefined,
    subscribeConnection: () => () => undefined,
    subscribeUi: () => () => undefined,
    subscribeInvitations: () => () => undefined,
  };
}

function record(rootId: string, name: string): RootRecord {
  return {
    rootId,
    name,
    kind: 'folder',
    role: 'owner',
    ownerName: 'Alex',
    storeName: `akashic-records-sync:${rootId}`,
    path: name,
    state: 'active',
  };
}

function liveStatus(): SyncStatus {
  return {
    state: 'live',
    queued: 0,
    notSynced: [],
    notUploaded: 0,
    pendingDocumentUpdates: 0,
    documentFailures: [],
    files: {
      transfer: null,
      queued: 0,
      placeholders: [],
      incoming: [],
      tooLarge: [],
      storage: null,
      quotaBlocked: null,
      maxFileBytes: 1,
    },
    filesSummary: null,
  };
}
