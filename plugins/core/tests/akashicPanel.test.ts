import { afterEach, describe, expect, it, vi } from 'vitest';
import { Modal } from 'obsidian';

import type { Invitation, Person } from '../src/sync/contract';
import type { EngineStatus, SyncEngine, SyncStatus } from '../src/sync/engine';
import type { RootRecord } from '../src/sync/registry';
import type { RootInfo } from '../src/sync/rootsContract';
import type { TransferView } from '../src/sync/transferLane';
import { AddRootsModal } from '../src/ui/AddRootsModal';
import {
  AkashicPanel,
  type AkashicPanelHost,
} from '../src/ui/AkashicPanel';
import {
  AkashicUiState,
  type AkashicAccountView,
  type AkashicUiStateHost,
  type AkashicUiStateReader,
  type OverallView,
  type RootView,
  type StorageView,
} from '../src/ui/uiState';
import { FakeEl } from './stubs/obsidian';
import { flush } from './helpers';

const ROOT_A = 'a'.repeat(32);
const ROOT_B = 'b'.repeat(32);
const INVITATION = 'c'.repeat(32);

class TestUiState implements AkashicUiStateReader {
  account: AkashicAccountView = { kind: 'signed-out' };
  connection = { kind: 'idle', baseUrl: 'https://api.example.test', message: 'Ready' } as const;
  roots: RootView[] = [];
  transfers: TransferView[] = [];
  overall: OverallView = { state: 'signed-out', done: 0, total: 0 };
  invitations: Invitation[] = [];
  storage: StorageView | null = null;
  people = new Map<string, Person[]>();
  activeRoot: string | null = null;
  private readonly listeners = new Set<() => void>();

  peopleFor(rootId: string): Promise<readonly Person[]> {
    return Promise.resolve(this.people.get(rootId) ?? []);
  }

  rootIdForPath(_path: string): string | null {
    return this.activeRoot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of this.listeners) listener();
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
  };
}

function signedIn(state: TestUiState): void {
  state.account = { kind: 'signed-in', displayName: 'Alex', deviceName: 'iPad' };
  state.overall = { state: 'synced', done: 0, total: 0 };
  state.roots = [root()];
  state.activeRoot = ROOT_A;
}

function setup(state = new TestUiState()) {
  const host: AkashicPanelHost = {
    app: {} as never,
    settings: { serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
    uiState: state,
    signIn: vi.fn(async () => undefined),
    openSignInCodeModal: vi.fn(),
    openSettings: vi.fn(),
    pauseTransfers: vi.fn(),
    resumeTransfers: vi.fn(),
    acceptInvitation: vi.fn(async () => undefined),
    declineInvitation: vi.fn(async () => undefined),
    checkInvitations: vi.fn(async () => undefined),
    activeFilePath: vi.fn(() => 'Physics 2026/Lecture 2.md'),
    openShareModalForRoot: vi.fn(),
    openDevicesModal: vi.fn(),
    signOut: vi.fn(async () => undefined),
    listRoots: vi.fn(async () => []),
    addRoots: vi.fn(async () => undefined),
    setAutoAdd: vi.fn(async () => undefined),
    listDeletedRoots: vi.fn(async () => []),
    restoreDeletedRoot: vi.fn(async () => undefined),
  };
  const panel = new AkashicPanel({} as never, host);
  return { host, panel, root: panel.contentEl as unknown as FakeEl, state };
}

function descendants(rootEl: FakeEl): FakeEl[] {
  return [rootEl, ...rootEl.children.flatMap(descendants)];
}

function button(rootEl: FakeEl, label: string): FakeEl {
  const match = descendants(rootEl).find((el) => el.tagName === 'button' && el.textContent === label);
  if (match === undefined) throw new Error(`Missing button: ${label}`);
  return match;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Akashic panel', () => {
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

  it('panel lists transfers with progress and Pause all pauses the lane', async () => {
    const state = new TestUiState();
    signedIn(state);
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
    expect(rootEl.textContent).toContain('Lab video.mp4');
    expect(rootEl.textContent).toContain('↓ 32 MB of 70 MB');
    const progress = descendants(rootEl).find((el) => el.tagName === 'progress');
    expect(progress).toMatchObject({ value: 32 * 1_048_576, max: 70 * 1_048_576 });

    button(rootEl, 'Pause all').click();
    expect(host.pauseTransfers).toHaveBeenCalledOnce();
  });

  it('accept from the panel places the share under Shared with me', async () => {
    const state = new TestUiState();
    signedIn(state);
    state.invitations = [{
      id: INVITATION,
      vaultId: ROOT_B,
      vaultName: 'Biology',
      fromName: 'Cara',
      role: 'editor',
      createdAt: '2026-12-08T00:00:00Z',
    }];
    let placed = '';
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.acceptInvitation).mockImplementation(async (id) => {
      expect(id).toBe(INVITATION);
      placed = 'Shared with me/Cara · Biology';
      state.invitations = [];
      state.emit();
    });
    await panel.onOpen();

    expect(rootEl.textContent).toContain('Cara shared “Biology” with you as editor');
    button(rootEl, 'Accept').click();
    await flush();

    expect(host.acceptInvitation).toHaveBeenCalledExactlyOnceWith(INVITATION);
    expect(placed).toBe('Shared with me/Cara · Biology');
  });

  it('Add from Akashic lists only roots this vault does not hold', async () => {
    const state = new TestUiState();
    signedIn(state);
    const { host, panel, root: rootEl } = setup(state);
    const roots: RootInfo[] = [
      { id: ROOT_A, name: 'Physics 2026', kind: 'folder', role: 'owner', ownerName: 'Alex' },
      { id: ROOT_B, name: 'Biology', kind: 'folder', role: 'owner', ownerName: 'Alex' },
    ];
    vi.mocked(host.listRoots).mockResolvedValue(roots);
    let opened: AddRootsModal | null = null;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(AddRootsModal.prototype, 'open').mockImplementation(function (this: AddRootsModal) {
      opened = this;
      originalOpen.call(this);
    });
    await panel.onOpen();

    button(rootEl, 'More').click();
    button(rootEl, 'Add from Akashic…').click();
    await flush();

    expect(opened).not.toBeNull();
    const names = ((opened as unknown as { contentEl: FakeEl }).contentEl.settings)
      .map((setting) => setting.nameEl.text);
    expect(names).toContain('Biology');
    expect(names).not.toContain('Physics 2026');
  });

  it('restore from Deleted Akashic folders brings the root back', async () => {
    const state = new TestUiState();
    signedIn(state);
    const deleted: RootInfo = {
      id: ROOT_B,
      name: 'Biology',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Alex',
    };
    const { host, panel, root: rootEl } = setup(state);
    vi.mocked(host.listDeletedRoots).mockResolvedValue([deleted]);
    vi.mocked(host.restoreDeletedRoot).mockImplementation(async () => {
      state.roots.push(root(ROOT_B, 'Biology'));
      state.emit();
    });
    await panel.onOpen();

    button(rootEl, 'More').click();
    button(rootEl, 'Deleted Akashic folders').click();
    await flush();
    expect(rootEl.textContent).toContain('Biology');
    button(rootEl, 'Restore').click();
    await flush();

    expect(host.restoreDeletedRoot).toHaveBeenCalledExactlyOnceWith(ROOT_B);
    expect(state.roots.map(({ rootId }) => rootId)).toContain(ROOT_B);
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
      createdAt: '2026-12-08T00:00:00Z',
    }];
    const { panel, root: rootEl } = setup(state);
    await panel.onOpen();

    expect(descendants(rootEl).filter(({ tagName }) => tagName === 'p')).toEqual([]);
  });
});

describe('Akashic UI state', () => {
  it('projects only roots this account can see', async () => {
    const status = liveStatus();
    status.files.storage = { usedBytes: 12, quotaBytes: 50 };
    const engineStatus: EngineStatus = {
      aggregate: status,
      roots: new Map([[ROOT_A, status]]),
    };
    const engine = {
      status: () => engineStatus,
      transfers: () => [],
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
    }]);
    const host: AkashicUiStateHost = {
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

    expect(ui.roots.map(({ rootId }) => rootId)).toEqual([ROOT_A]);
    expect(ui.storage).toEqual({ used: 12, total: 50 });
    expect(await ui.peopleFor(ROOT_B)).toEqual([]);
    expect(people).not.toHaveBeenCalled();
    expect(await ui.peopleFor(ROOT_A)).toHaveLength(1);
    expect(people).toHaveBeenCalledExactlyOnceWith(ROOT_A);
    ui.dispose();
  });
});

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
