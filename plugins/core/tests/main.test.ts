import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangeSet, Text, type ChangeSpec } from '@codemirror/state';
import { IDBFactory } from 'fake-indexeddb';
import { Window } from 'happy-dom';
import { MarkdownView, Menu, Modal, Notice, requestUrl, Vault } from 'obsidian';
import type { App, PluginManifest, WorkspaceLeaf } from 'obsidian';
import AkashicRecordsPlugin, {
  SHARED_SETUP_ROLE_CHANGED,
  SHARED_VAULT_EMPTY_REFUSAL,
  workspaceOpenFiles,
} from '../src/main';
import { base64url } from '../src/account/pkce';
import { pendingSecretName, sessionSecretName } from '../src/account/session';
import * as connection from '../src/client/connection';
import { SyncEngine } from '../src/sync/engine';
import * as Y from 'yjs';
import { YSyncConfig } from 'y-codemirror.next';
import type { Person } from '../src/sync/contract';
import { SyncApi, SyncApiError } from '../src/sync/api';
import { AccountSync, type AccountSyncEngine } from '../src/sync/accountSync';
import { InvitationPoller } from '../src/sync/invitations';
import type { WebSocketLike } from '../src/sync/feed';
import type { BindingPlan } from '../src/sync/binding';
import { FileManager, type FilesApi } from '../src/sync/files';
import { ByteBudget } from '../src/sync/byteBudget';
import { sha256Bytes } from '../src/sync/hash';
import { MemoryVault } from './memoryVault';
import { migrateLegacyBinding, type RootRecord } from '../src/sync/registry';
import { RootActionCoordinator } from '../src/sync/rootActionCoordinator';
import { RootActionModal, RootActions, type RootActionEngine } from '../src/sync/rootActions';
import { MUX_FEED_SUBPROTOCOL, type RootInfo } from '../src/sync/rootsContract';
import * as syncStore from '../src/sync/store';
import type { Binding, LocalNode } from '../src/sync/store';
import { DevicesModal } from '../src/ui/DevicesModal';
import { AkashicPanel } from '../src/ui/AkashicPanel';
import { AkashicSettingTab } from '../src/ui/SettingsTab';
import { SignInCodeModal } from '../src/ui/SignInCodeModal';
import { FakeEl, type Menu as FakeMenu } from './stubs/obsidian';
import { BASE, FakeClock, deferred, flush } from './helpers';

const INSTALL_ID = '0123456789abcdef';
const RESCUE_NONCE = 'a'.repeat(32);
const RESCUE_MARKER = '.akashic-rescue';
const PENDING_STATE = 's'.repeat(32);
const USER = {
  id: '22222222222222222222222222222222',
  email: 'alex@example.com',
  display_name: 'Alex',
  role: 'member',
};

class TestWebSocket implements WebSocketLike {
  static readonly instances: TestWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = TestWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  constructor(readonly url: string | URL, readonly protocols?: string | string[]) {
    TestWebSocket.instances.push(this);
  }

  send(data: string): void { this.sent.push(data); }
  close(): void { this.readyState = TestWebSocket.CLOSED; }
  fail(): void { this.onerror?.(); }
}

function pending() {
  return JSON.stringify({
    v: 1,
    state: PENDING_STATE,
    verifier: 'v'.repeat(43),
    started_at: Date.now(),
    base_url: BASE,
    device_name: 'Linux desktop',
    platform: 'linux',
  });
}

function setup() {
  const secrets = new Map<string, string>();
  const protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  const layoutReadyCallbacks: Array<() => void> = [];
  const workspaceHandlers = new Map<string, (...args: unknown[]) => unknown>();
  let activeFile: { path: string } | null = null;
  const app = {
    pluginData: { serviceUrl: BASE, deviceName: 'Linux desktop', timeoutSeconds: 10 },
    vault: new Vault(),
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: (name: string, value: string) => secrets.set(name, value),
    },
    loadLocalStorage: vi.fn<() => string | null>(() => INSTALL_ID),
    saveLocalStorage: vi.fn(),
    workspace: {
      containerEl: { doc: { visibilityState: 'visible' } as Document },
      onLayoutReady: vi.fn((callback: () => void) => layoutReadyCallbacks.push(callback)),
      detachLeavesOfType: vi.fn(),
      on: vi.fn((name: string, callback: (...args: unknown[]) => unknown) => {
        workspaceHandlers.set(name, callback);
        return { id: 1, name, callback };
      }),
      getActiveFile: vi.fn(() => activeFile),
    },
  };
  const plugin = new AkashicRecordsPlugin(app as unknown as App, { id: 'akashic-records' } as PluginManifest);
  const originalRegister = plugin.registerObsidianProtocolHandler.bind(plugin);
  vi.spyOn(plugin, 'registerObsidianProtocolHandler').mockImplementation((action, handler) => {
    protocolHandlers.set(action, handler as (params: Record<string, string>) => unknown);
    originalRegister(action, handler);
  });
  return {
    app,
    plugin,
    protocolHandlers,
    secrets,
    layoutReadyCallbacks,
    workspaceHandlers,
    setActiveFile: (file: { path: string } | null) => { activeFile = file; },
  };
}

describe('plugin account wiring', () => {
  it('the legacy Leave entry uses the same action', async () => {
    const { plugin } = setup();
    const leave = vi.fn(async () => 'kept');
    const post = vi.spyOn(SyncApi.prototype, 'leave');
    Object.assign(plugin, {
      syncBinding: { vaultId: USER.id, vaultName: 'Projects', role: 'editor', ownerName: 'Alex' },
      rootActions: { leave }, rootActionsGeneration: 0,
    });
    await plugin.leaveSharedVault();
    expect(leave).toHaveBeenCalledExactlyOnceWith(USER.id);
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['close', 'abort', 'move-back'])('Leave progress updates one modal and unsubscribes once on %s', (exit) => {
    const { app } = setup();
    const controller = new AbortController(), off = vi.fn(), settle = vi.fn();
    let update!: (message: string) => void;
    const modal = new RootActionModal(app as unknown as App, {
      message: 'Leave ‘Projects’?', actions: [{ id: 'move-back', label: 'Move back' }],
      signal: controller.signal, onProgress: (setMessage) => { update = setMessage; return off; },
    }, settle);
    modal.open();
    const controls = (modal.contentEl as unknown as FakeEl).settings[0]!.controls;
    for (const message of ['Uploading 3 changes…', 'Uploading 1 changes…']) {
      update(message);
      expect(modal.titleEl.textContent).toBe(message);
      expect((modal.contentEl as unknown as FakeEl).settings[0]!.controls).toBe(controls);
    }
    if (exit === 'close') modal.close();
    if (exit === 'move-back') (controls[0] as unknown as { handler(): void }).handler();
    controller.abort();
    expect(settle).toHaveBeenCalledExactlyOnceWith(exit === 'move-back' ? exit : null);
    expect(off).toHaveBeenCalledTimes(1);
  });

  function captureEvents(plugin: AkashicRecordsPlugin) {
    const events = new Map<string, (event: Event) => unknown>();
    vi.spyOn(plugin, 'registerDomEvent').mockImplementation((
      _target: EventTarget, name: string, callback: (event: Event) => unknown,
    ) => { events.set(name, callback); });
    return (name: string) => events.get(name)!(new Event(name));
  }

  async function withoutRoots(doc?: Document) {
    const { plugin, app, secrets, layoutReadyCallbacks } = setup();
    if (doc !== undefined) app.workspace.containerEl.doc = doc;
    const clock = new FakeClock();
    vi.spyOn(connection, 'defaultClock').mockReturnValue(clock);
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1, base_url: BASE, refresh_token: 'refresh-token',
      device_session_id: '1'.repeat(32), user: USER, device_name: 'Linux desktop',
    }));
    const storage = vi.spyOn(SyncApi.prototype, 'storage').mockResolvedValue({
      used_bytes: 0, quota_bytes: 10 * 1024 ** 3, max_file_bytes: 1000, piece_bytes: 4, mobile_download_bytes: 20,
    });
    const invitations = vi.spyOn(SyncApi.prototype, 'myInvitations').mockResolvedValue({ invitations: [] });
    // Triggering the poll is synchronous. Await its actual completion (including
    // clearing the in-flight request) before moving the manual clock again.
    const polls = vi.spyOn(InvitationPoller.prototype, 'checkNow');
    const finishPoll = () => polls.mock.results.at(-1)!.value;
    vi.spyOn(SyncApi.prototype, 'getAccessToken').mockResolvedValue('token');
    vi.spyOn(SyncApi.prototype, 'getAccountFeed').mockResolvedValue({ events: [], cursor: 0, reset: false });
    vi.spyOn(SyncApi.prototype, 'listRoots').mockResolvedValue([]);
    const fire = captureEvents(plugin);
    await plugin.onload();
    layoutReadyCallbacks[0]!();
    await finishPoll();
    expect(plugin.uiState.roots).toEqual([]);
    expect(invitations).toHaveBeenCalledOnce();
    invitations.mockClear();
    const visibility = (visibilityState: DocumentVisibilityState) => {
      Object.assign(app.workspace.containerEl.doc, { visibilityState });
      fire('visibilitychange');
    };
    return { plugin, app, clock, invitations, storage, fire, visibility, finishPoll };
  }

  it('checks invitations on panel open and already-open panel reveal with zero roots', async () => {
    const { plugin, app, invitations } = await withoutRoots();
    const panel = new AkashicPanel({} as WorkspaceLeaf, plugin);
    const leaf = { view: panel };
    Object.assign(app.workspace, { getLeavesOfType: () => [leaf], revealLeaf: vi.fn() });
    try {
      await panel.onOpen();
      await flush();
      expect(invitations).toHaveBeenCalledOnce();
      await plugin.activateView();
      await flush();
      expect(invitations).toHaveBeenCalledTimes(2);
    } finally { await panel.onClose(); plugin.onunload(); }
  });

  it('keeps minute polling for visible Shared with me when a panel tab is hidden', async () => {
    const browser = new Window();
    const doc = browser.document as unknown as Document;
    const visibility = new Map<HTMLElement, (shown: boolean) => void>();
    class Observer {
      constructor(private readonly change: (entries: { isIntersecting: boolean }[]) => void) {}
      observe(element: HTMLElement): void {
        visibility.set(element, (isIntersecting) => this.change([{ isIntersecting }]));
      }
      disconnect(): void {}
    }
    Object.defineProperty(browser, 'IntersectionObserver', { value: Observer });
    const container = doc.body.appendChild(doc.createElement('div'));
    container.className = 'nav-files-container';
    const folder = container.appendChild(doc.createElement('div'));
    folder.className = 'nav-folder';
    const title = folder.appendChild(doc.createElement('div'));
    title.className = 'nav-folder-title';
    title.dataset.path = 'Shared with me';
    const { plugin, clock, invitations, finishPoll } = await withoutRoots(doc);
    const panel = new AkashicPanel({} as WorkspaceLeaf, plugin);
    Object.assign(panel.contentEl, { ownerDocument: doc });
    try {
      await panel.onOpen();
      await finishPoll();
      expect(invitations).toHaveBeenCalledOnce();
      invitations.mockClear();
      visibility.get(panel.contentEl)!(false);
      clock.advance(60_000);
      await finishPoll();
      expect(invitations).toHaveBeenCalledOnce();
      visibility.get(folder)!(false);
      clock.advance(60_000);
      expect(invitations).toHaveBeenCalledOnce();
      visibility.get(panel.contentEl)!(true);
      await finishPoll();
      expect(invitations).toHaveBeenCalledTimes(2);
    } finally {
      await panel.onClose();
      plugin.onunload();
      await browser.happyDOM.close();
    }
  });

  it('polls invitations every minute only while a panel is visible', async () => {
    const { plugin, clock, invitations, visibility, finishPoll } = await withoutRoots();
    const panel = new AkashicPanel({} as WorkspaceLeaf, plugin);
    try {
      await panel.onOpen();
      await finishPoll();
      expect(invitations).toHaveBeenCalledOnce();
      invitations.mockClear();
      clock.advance(59_999);
      expect(invitations).not.toHaveBeenCalled();
      clock.advance(1);
      await finishPoll();
      expect(invitations).toHaveBeenCalledOnce();
      visibility('hidden');
      clock.advance(60_000);
      expect(invitations).toHaveBeenCalledOnce();
      visibility('visible');
      await finishPoll();
      expect(invitations).toHaveBeenCalledTimes(2);
      await panel.onClose();
      clock.advance(899_999);
      expect(invitations).toHaveBeenCalledTimes(2);
      clock.advance(1);
      await finishPoll();
      expect(invitations).toHaveBeenCalledTimes(3);
    } finally { plugin.onunload(); }
  });

  it('checks invitations on foreground and online recovery with zero roots', async () => {
    const { plugin, invitations, fire, visibility } = await withoutRoots();
    try {
      visibility('hidden');
      expect(invitations).not.toHaveBeenCalled();
      visibility('visible');
      await flush();
      expect(invitations).toHaveBeenCalledOnce();
      fire('online');
      await flush();
      expect(invitations).toHaveBeenCalledTimes(2);
    } finally { plugin.onunload(); }
  });

  it('checks invitations when the account feed reconnects with zero roots', async () => {
    const { plugin, invitations } = await withoutRoots();
    try {
      const hub = plugin.syncEngine!.accountFeedHub();
      const socket = TestWebSocket.instances.at(-1)!;
      socket.onopen!();
      await flush();
      expect(invitations).not.toHaveBeenCalled();
      socket.fail();
      hub.reconnect();
      TestWebSocket.instances.at(-1)!.onopen!();
      await flush();
      expect(invitations).toHaveBeenCalledOnce();
    } finally { plugin.onunload(); }
  });

  it('checks invitations once when a 4401 refresh replaces an established feed socket', async () => {
    const { plugin, invitations } = await withoutRoots();
    try {
      vi.spyOn(SyncApi.prototype, 'onUnauthorized').mockResolvedValue('renewed');
      const socket = TestWebSocket.instances.at(-1)!;
      socket.onopen!();
      socket.onclose!({ code: 4401 });
      await flush();
      const replacement = TestWebSocket.instances.at(-1)!;
      expect(replacement).not.toBe(socket);
      expect(invitations).not.toHaveBeenCalled();
      replacement.onopen!();
      await flush();
      expect(invitations).toHaveBeenCalledOnce();
    } finally { plugin.onunload(); }
  });

  it('shows account storage and a bar with zero roots and updates on resume', async () => {
    const { plugin, storage, fire } = await withoutRoots();
    const panel = new AkashicPanel({} as WorkspaceLeaf, plugin);
    try {
      await panel.onOpen();
      const section = (panel.contentEl as unknown as FakeEl).find('akashic-panel-storage')!;
      expect(section.textContent).toBe('Storage 0 B of 10 GB');
      expect(section.children[1]).toMatchObject({ tagName: 'progress', value: 0, max: 10 * 1024 ** 3 });
      expect(storage).toHaveBeenCalledOnce();
      storage.mockResolvedValue({
        used_bytes: 42, quota_bytes: 10 * 1024 ** 3, max_file_bytes: 1000, piece_bytes: 4, mobile_download_bytes: 20,
      });
      fire('online');
      await vi.waitFor(() => expect(storage).toHaveBeenCalledTimes(2));
      expect(section.textContent).toBe('Storage 42 B of 10 GB');
    } finally { await panel.onClose(); plugin.onunload(); }
  });

  it('P4 F29 binds explorer and note-header DOM work to the main workspace document', async () => {
    const { app, plugin } = setup();
    const mainDocument = { visibilityState: 'visible' } as Document;
    app.workspace.containerEl.doc = mainDocument;

    await plugin.onload();

    expect((plugin as unknown as { explorer: { document: Document } }).explorer.document).toBe(mainDocument);
    expect((plugin as unknown as { noteHeader: { document: Document } }).noteHeader.document).toBe(mainDocument);
    plugin.onunload();
  });

  it('P4 F24 opens item trash for the active held root without a legacy binding', async () => {
    const { plugin, setActiveFile } = setup();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in', user: { ...USER, role: 'member' },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop',
    });
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    const rootId = 'b'.repeat(32);
    const rootRecord = {
      rootId, name: 'New root', kind: 'folder' as const, role: 'viewer' as const,
      ownerName: 'Bea', storeName: `test:${rootId}`, path: 'New root', state: 'active' as const,
    };
    plugin.syncEngine = {
      rootForPath: () => ({ rootId }),
      rootRecord: (id: string) => id === rootId ? rootRecord : null,
      stop: vi.fn(async () => undefined),
    } as unknown as SyncEngine;
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncBinding: null,
      syncEngineGeneration: generation,
    });
    setActiveFile({ path: 'New root/Deleted.md' });
    const open = vi.spyOn(plugin as unknown as {
      openTrashModal(rootId: string, generation: number): void;
    }, 'openTrashModal').mockImplementation(() => undefined);
    const command = (plugin as unknown as {
      commands: Array<{ id: string; checkCallback?: (checking: boolean) => boolean }>;
    }).commands.find(({ id }) => id === 'open-trash')!;

    expect(command.checkCallback?.(true)).toBe(true);
    expect(command.checkCallback?.(false)).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(rootId, generation);
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('P4 F28 publishes one people-change invalidation for every UI surface', async () => {
    const { plugin } = setup();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in', user: { ...USER, role: 'member' },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop',
    });
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    const rootId = 'a'.repeat(32);
    const peopleChanged = vi.fn();
    Object.assign(plugin.uiState, { peopleChanged });
    plugin.syncEngine = {
      rootRecord: () => ({
        rootId, name: 'Research', kind: 'folder', role: 'owner', ownerName: 'Alex',
        storeName: `test:${rootId}`, path: 'Research', state: 'active',
      }),
      stop: vi.fn(async () => undefined),
    } as unknown as SyncEngine;
    Object.assign(plugin as unknown as Record<string, unknown>, { syncEngineGeneration: generation });
    vi.spyOn(plugin as unknown as { createSyncApi(): unknown }, 'createSyncApi').mockReturnValue({
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    });

    plugin.openShareModalForRoot(rootId, generation);
    const modal = (plugin as unknown as { activeShareModal: {
      onPeopleChanged(rootId: string, generation: number): void;
    } }).activeShareModal;
    modal.onPeopleChanged(rootId, generation);

    expect(peopleChanged).toHaveBeenCalledExactlyOnceWith(rootId, generation);
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('P3 F21 sign-out retires Add immediately while an earlier startup transition is pending', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const state = { kind: 'signed_in' as const, user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop' };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(state);
    const ready = deferred<void>();
    const startup = deferred<void>();
    vi.spyOn(SyncEngine.prototype, 'startAll').mockImplementation(async (onReady) => {
      onReady?.(); ready.resolve(); await startup.promise;
    });
    const roots = deferred<RootInfo[]>();
    const listing = vi.spyOn(SyncApi.prototype, 'listRoots').mockReturnValue(roots.promise);
    vi.spyOn(SyncApi.prototype, 'listPlacements').mockResolvedValue([]);
    const transition = plugin as unknown as { setSyncState(s: typeof state | { kind: 'signed_out' }): Promise<void> };
    const starting = transition.setSyncState(state);
    await ready.promise;
    const add = plugin.addRoots(['a'.repeat(32)]);
    await vi.waitFor(() => expect(listing).toHaveBeenCalled());
    const put = vi.spyOn(plugin.syncRegistry, 'putRoot');
    const signingOut = transition.setSyncState({ kind: 'signed_out' });
    roots.resolve([{
      id: 'a'.repeat(32), name: 'Late', kind: 'folder', role: 'owner', ownerName: '',
      parent: null, leadRootId: null,
    }]);
    try {
      await expect(add).rejects.toThrow();
      expect(put).not.toHaveBeenCalled();
    } finally { startup.resolve(); await starting; await signingOut; plugin.onunload(); }
  });

  it.each(['Resume', 'Cancel'] as const)('P3 F22 real startup exposes an interrupted legacy journal in the panel (%s)', async (choice) => {
    const { plugin, app, secrets } = setup();
    const rootId = 'a'.repeat(32);
    const nodeId = 'b'.repeat(32);
    const store = await syncStore.openLocalStore(`akashic-records-sync:${INSTALL_ID}`, indexedDB);
    await store.setPendingBinding({ serviceUrl: BASE, userId: USER.id, vaultId: rootId,
      vaultName: 'Interrupted', boundAt: 1 });
    const serverNode = { id: nodeId, parent_id: null, name: 'Recovered', kind: 'folder' as const,
      revision: 1, text_sha256: null, content: null, mount: null };
    await store.mutate({ putBindingJournal: [{ id: `${rootId}:server:${nodeId}`, vaultId: rootId,
      action: 'folder', stage: 'planned', path: 'Recovered', nodeId, kind: 'folder', node: serverNode }] });
    store.close();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({ v: 1, base_url: BASE,
      refresh_token: 'refresh-token', device_session_id: '1'.repeat(32), user: USER, device_name: 'Linux desktop' }));
    vi.spyOn(SyncApi.prototype, 'listRoots').mockResolvedValue([{ id: rootId, name: 'Interrupted',
      kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null }]);
    vi.spyOn(SyncApi.prototype, 'people').mockResolvedValue({ people: [], invitations: null });
    vi.spyOn(SyncApi.prototype, 'getTree').mockResolvedValue({ seq: 0, nodes: [serverNode] });
    vi.spyOn(SyncApi.prototype, 'getFeed').mockResolvedValue({ last_seq: 0, reset: false, events: [] });
    vi.spyOn(SyncApi.prototype, 'storage').mockResolvedValue({ used_bytes: 0, quota_bytes: 1_000_000,
      max_file_bytes: 1_000_000, piece_bytes: 1024, mobile_download_bytes: 1024 });
    vi.spyOn(SyncApi.prototype, 'capabilities').mockResolvedValue({ service: { name: 'knowledge-api', instance: 'test', version: 'test' },
      api: { version: 2, revision: 0, supported_versions: [2] }, capabilities: [],
      auth: { user: { ...USER, role: 'member' }, device_session_id: '1'.repeat(32), device_name: 'Linux desktop' }, sync: { url: 'ws://service.test/v2/sync' } });
    vi.spyOn(SyncApi.prototype, 'getAccessToken').mockResolvedValue('token');
    const creates = vi.spyOn(SyncApi.prototype, 'applyOps');
    await app.vault.createFolder('.obsidian');
    await app.vault.create('.obsidian/keep', 'local settings');
    await plugin.onload();
    const panel = new AkashicPanel({} as WorkspaceLeaf, plugin);
    try {
      expect(await plugin.syncRegistry.roots()).toMatchObject([{ rootId, state: 'setting-up' }]);
      await panel.onOpen();
      const elements = (el: FakeEl): FakeEl[] => [el, ...el.children.flatMap(elements)];
      const controls = elements(panel.contentEl as unknown as FakeEl);
      expect(controls.filter((el) => el.tagName === 'button').map((el) => el.textContent)).toEqual(
        expect.arrayContaining(['Resume', 'Cancel']));
      if (choice === 'Cancel') {
        const originalOpen = Modal.prototype.open;
        vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
          originalOpen.call(this);
          const confirm = (this.contentEl as unknown as FakeEl).settings[0]!.controls[1] as unknown as { handler(): void };
          confirm.handler();
        });
      }
      controls.find((el) => el.tagName === 'button' && el.textContent === choice)!.click();
      await vi.waitFor(async () => expect((await plugin.syncRegistry.roots()).map(({ state }) => state))
        .toEqual(choice === 'Resume' ? ['active'] : []));
      const reopened = await syncStore.openLocalStore(`akashic-records-sync:${INSTALL_ID}`, indexedDB);
      expect(await reopened.getPendingBinding()).toBeNull();
      expect((await reopened.bindingJournal()).map(({ stage }) => stage)).toEqual(choice === 'Resume' ? ['done'] : []);
      if (choice === 'Resume') {
        expect(await reopened.getBinding()).toMatchObject({ vaultId: rootId });
        expect(app.vault.getAbstractFileByPath('Recovered')).not.toBeNull();
        const feedSocket = TestWebSocket.instances.find(({ protocols }) =>
          Array.isArray(protocols) && protocols.includes(MUX_FEED_SUBPROTOCOL));
        expect(feedSocket).toBeDefined();
        const setPollingInterval = vi.spyOn(window, 'setInterval');
        feedSocket!.fail();
        expect(setPollingInterval).toHaveBeenCalledWith(expect.any(Function), 30_000);
        await vi.waitFor(() => expect(plugin.syncEngine!.getStatus().state).toBe('offline'));
      }
      reopened.close();
      expect(creates).not.toHaveBeenCalled();
      expect(await app.vault.read(app.vault.getAbstractFileByPath('.obsidian/keep') as import('obsidian').TFile)).toBe('local settings');
    } finally { await panel.onClose(); plugin.onunload(); }
  });

  it('P2c F31 loads engine records before starting pending-work retries', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const signedIn = { kind: 'signed_in' as const, user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop' };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
    const loaded = deferred<void>();
    const entered = deferred<void>();
    const start = SyncEngine.prototype.startAll;
    const starting = vi.spyOn(SyncEngine.prototype, 'startAll').mockImplementation(async function (this: SyncEngine, ready) {
      entered.resolve();
      await loaded.promise;
      await start.call(this, ready);
    });
    const actions = vi.spyOn(RootActions.prototype, 'start').mockImplementation(() => undefined);
    const transition = (plugin as unknown as { setSyncState(s: typeof signedIn): Promise<void> }).setSyncState(signedIn);
    try {
      await entered.promise;
      expect(actions).not.toHaveBeenCalled();
      loaded.resolve();
      await transition;
      expect(actions).toHaveBeenCalledOnce();
    } finally {
      loaded.resolve(); await transition; plugin.onunload(); starting.mockRestore(); actions.mockRestore();
    }
  });

  it('P2b F14 starts account reconciliation while a root startup is still pending', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const signedIn = { kind: 'signed_in' as const, user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop' };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
    Object.assign(plugin, { workspaceReady: true });
    const pending = deferred<void>();
    const started = vi.spyOn(SyncEngine.prototype, 'startAll').mockImplementation(async (ready) => {
      ready?.();
      await pending.promise;
    });
    const account = vi.spyOn(plugin as unknown as { startAccountServices(g: number): Promise<void> },
      'startAccountServices').mockResolvedValue(undefined);
    const transition = (plugin as unknown as { setSyncState(s: typeof signedIn): Promise<void> }).setSyncState(signedIn);
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalled());
      await vi.waitFor(() => expect(account).toHaveBeenCalled());
    } finally { pending.resolve(); await transition; plugin.onunload(); }
  });

  it('P2b F13 plugin account switches use only the selected service-account registry', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const signedIn = { kind: 'signed_in' as const, user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop' };
    const state = vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
    const observed: Array<{ cursor: number; auto: boolean; roots: string[] }> = [];
    vi.spyOn(SyncEngine.prototype, 'startAll').mockImplementation(async () => {
      observed.push({ cursor: await plugin.syncRegistry.accountCursor(), auto: await plugin.syncRegistry.autoAdd(),
        roots: (await plugin.syncRegistry.roots()).map(({ rootId }) => rootId) });
    });
    const transition = (next: typeof signedIn) => (plugin as unknown as {
      setSyncState(s: typeof signedIn): Promise<void> }).setSyncState(next);
    await transition(signedIn);
    await plugin.syncRegistry.setAccountCursor(100);
    await plugin.syncRegistry.setAutoAdd(false);
    await plugin.syncRegistry.putRoot({ rootId: 'a'.repeat(32), name: 'A', kind: 'folder', role: 'owner',
      ownerName: '', path: 'A', storeName: 'scope-a', state: 'active' });
    const second = { ...signedIn, user: { ...signedIn.user, id: '3'.repeat(32) } };
    state.mockReturnValue(second);
    await transition(second);
    expect(observed.at(-1)).toEqual({ cursor: 0, auto: true, roots: [] });
    state.mockReturnValue(signedIn);
    await transition(signedIn);
    expect(observed.at(-1)).toEqual({ cursor: 100, auto: false, roots: ['a'.repeat(32)] });
    plugin.settings.serviceUrl = 'https://different.test/';
    await transition(signedIn);
    expect(observed.at(-1)).toEqual({ cursor: 0, auto: true, roots: [] });
    plugin.onunload();
  });

  it('requires root actions before restore and retries only the local add after the server commit', async () => {
    const { plugin } = setup();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in',
      user: { ...USER, role: 'member' },
      deviceSessionId: '1'.repeat(32),
      deviceName: 'Linux desktop',
    });
    const restored: RootInfo = {
      id: 'a'.repeat(32), name: 'Restored', kind: 'folder', role: 'owner', ownerName: 'Alex', parent: null, leadRootId: null,
    };
    const restoreRoot = vi.fn(async () => undefined);
    const api = {
      restoreRoot,
      createRoot: vi.fn(),
      putPlacement: vi.fn(async () => undefined),
      renameRoot: vi.fn(),
      trashRoot: vi.fn(),
      leave: vi.fn(),
      acceptInvitation: vi.fn(),
      myInvitations: vi.fn(async () => ({ invitations: [] })),
      listRoots: vi.fn(async () => [restored]),
      listPlacements: vi.fn(async () => []), splitRoot: vi.fn(), invite: vi.fn(), grantCompanions: vi.fn(),
    };
    const createApi = vi.spyOn(
      plugin as unknown as { createSyncApi(): typeof api },
      'createSyncApi',
    ).mockReturnValue(api);

    await expect(plugin.restoreDeletedRoot(restored.id)).rejects.toThrow('Sync is not ready');
    expect(createApi).not.toHaveBeenCalled();
    expect(restoreRoot).not.toHaveBeenCalled();

    const records = new Map<string, RootRecord>();
    const startRoot = vi.fn(async (record: RootRecord) => {
      if (startRoot.mock.calls.length === 1) throw new Error('local start failed');
      records.set(record.rootId, record);
      await plugin.syncRegistry.putRoot(record);
    });
    const engine: RootActionEngine = {
      userId: USER.id, rootForPath: () => null, shareableNodeId: () => null, committedFileId: () => null,
      fileRevision: () => 0, committedFileVersion: () => null, fileContentCommitted: async () => false, pendingMount: () => undefined,
      prepareLocalSubtree: vi.fn(),
      commitLocalSubtree: vi.fn(),
      mountRoot: vi.fn(),
      rootRecord: (rootId) => records.get(rootId) ?? null,
      createRootRecord: (root, path, state = 'active') => ({
        rootId: root.id,
        name: root.name,
        kind: root.kind,
        role: root.role,
        ownerName: root.ownerName,
        storeName: `test:${root.id}`,
        path,
        state,
      }),
      placementAvailable: async () => true,
      planRootBinding: vi.fn(),
      bindRoot: vi.fn(),
      startRoot,
      stopRoot: vi.fn(),
      leaveOnline: vi.fn(), postLeave: vi.fn(),
      prepareLeave: vi.fn(), finishLeave: vi.fn(),
      rollbackRootSetup: vi.fn(),
      placeholderCount: () => 0,
      refreshPlacements: vi.fn(),
      includeLocalSubtree: vi.fn(),
      hasPendingLocalDelete: vi.fn(async () => false),
      forgetSubtree: vi.fn(),
      restoreRoot: vi.fn(),
      updatePlacement: vi.fn(),
      stagePlacement: vi.fn(),
      completePlacement: vi.fn(),
      finishPlacementRefresh: vi.fn(),
    };
    const actions = new RootActions({
      engine,
      registry: plugin.syncRegistry,
      api,
      prompt: async () => null,
      coordinator: new RootActionCoordinator(),
    });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      rootActions: actions,
      rootActionsGeneration: (plugin as unknown as { syncGeneration: number }).syncGeneration,
    });

    await expect(plugin.restoreDeletedRoot(restored.id)).rejects.toThrow('local start failed');
    expect(restoreRoot).toHaveBeenCalledExactlyOnceWith(restored.id);
    expect(await plugin.syncRegistry.roots()).toEqual([]);

    await plugin.restoreDeletedRoot(restored.id);

    expect(restoreRoot).toHaveBeenCalledExactlyOnceWith(restored.id);
    expect(startRoot).toHaveBeenCalledTimes(2);
    expect(await plugin.syncRegistry.roots()).toEqual([
      expect.objectContaining({ rootId: restored.id, path: 'Restored' }),
    ]);
    plugin.onunload();
  });

  it('closes account-owned modals as soon as the account generation changes', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const close = vi.spyOn(SignInCodeModal.prototype, 'close');
    plugin.openSignInCodeModal();

    const transition = (plugin as unknown as {
      setSyncState(state: { kind: 'signed_out' }): Promise<void>;
    }).setSyncState({ kind: 'signed_out' });

    expect(close).toHaveBeenCalledOnce();
    await transition;
    plugin.onunload();
  });

  it('tracks open attachments from every workspace leaf', () => {
    const { app } = setup();
    const note = new MarkdownView({} as WorkspaceLeaf);
    note.file = { path: 'Note.md' } as never;
    const attachment = { file: { path: 'manual.pdf' } };
    Object.assign(app.workspace, {
      iterateAllLeaves: (visit: (leaf: unknown) => void) => {
        visit({ view: note });
        visit({ view: attachment });
        visit({ view: {} });
      },
    });

    expect(workspaceOpenFiles(app as unknown as App).current()).toEqual(['Note.md', 'manual.pdf']);
  });

  it.each(['navigation', 'tab close'])('an offline opened placeholder shows its cached preview and releases it on %s', async (action) => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const browser = new Window();
    const contentEl = browser.document.createElement('div');
    const file = { path: 'manual.pdf' };
    const leaf = { view: { file, contentEl } };
    Object.assign(app.workspace, { getMostRecentLeaf: () => leaf, getLeaf: () => leaf });
    setActiveFile(file);
    const revoke = vi.fn();
    (plugin as unknown as { notDownloadedIndex: { update(entries: unknown[]): void } }).notDownloadedIndex.update([{
      nodeId: '3'.repeat(32), path: file.path, size: 1_024,
      versionId: '4'.repeat(32), sha256: 'a'.repeat(64),
    }]);
    const thumbnailFor = vi.fn(async () => ({ url: 'blob:cached', revoke }));
    plugin.syncEngine = {
      isPlaceholder: (path: string) => path === file.path,
      badgeFor: (path: string) => path === file.path ? { badge: 'not-downloaded' } : null,
      openPlaceholder: async () => 'offline', thumbnailFor,
    } as unknown as SyncEngine;
    workspaceHandlers.get('file-open')?.(file);
    await flush();
    expect(contentEl.querySelector('img')?.src).toBe('blob:cached');
    expect(thumbnailFor).toHaveBeenCalledExactlyOnceWith('3'.repeat(32), 'a'.repeat(64));
    if (action === 'navigation') {
      const note = { path: 'Ordinary.md' };
      leaf.view.file = note;
      setActiveFile(note);
      workspaceHandlers.get('file-open')?.(note);
    } else {
      Object.assign(app.workspace, { iterateAllLeaves: () => undefined });
      workspaceHandlers.get('layout-change')?.();
    }
    expect(revoke).toHaveBeenCalledOnce();
    expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    plugin.syncEngine = null;
  });

  it('a completed placeholder download never reloads a leaf that navigated to an ordinary note', async () => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const file = { path: 'manual.pdf' };
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { view: { file, onLoadFile, onUnloadFile: async () => undefined } };
    Object.assign(app.workspace, { getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    const completion = deferred<'downloaded'>();
    plugin.syncEngine = {
      isPlaceholder: (path: string) => path === file.path,
      badgeFor: (path: string) => path === file.path ? { badge: 'not-downloaded' } : null,
      openPlaceholder: () => completion.promise,
    } as unknown as SyncEngine;
    workspaceHandlers.get('file-open')?.(file);
    const note = { path: 'Ordinary.md' };
    leaf.view.file = note;
    setActiveFile(note);
    workspaceHandlers.get('file-open')?.(note);
    completion.resolve('downloaded');
    await flush();
    expect(onLoadFile).not.toHaveBeenCalled();
    expect(app.workspace.getActiveFile()).toBe(note);
    plugin.syncEngine = null;
  });

  it.each(['png', 'mp4', 'pdf'])('N6 opening a transferring %s placeholder restores its native viewer', async (extension) => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const browser = new Window();
    const contentEl = browser.document.createElement('div');
    const nativeViewer = browser.document.createElement('div');
    contentEl.append(nativeViewer);
    const file = { path: `asset.${extension}`, name: `asset.${extension}`, stat: { size: 0 } };
    const completion = deferred<'downloaded'>();
    const view = {
      file, contentEl,
      onUnloadFile: vi.fn(async () => { nativeViewer.textContent = ''; }),
      onLoadFile: vi.fn(async () => { nativeViewer.textContent = 'Real attachment'; }),
    };
    const leaf = { view, openFile: vi.fn(async () => { /* FileView.loadFile short-circuits the same TFile. */ }) };
    Object.assign(app.workspace, { getLeaf: () => leaf, getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    plugin.syncEngine = {
      badgeFor: () => ({ badge: 'transferring' }),
      isPlaceholder: () => true,
      openPlaceholder: () => completion.promise,
    } as unknown as SyncEngine;
    workspaceHandlers.get('file-open')?.(file);
    expect(contentEl.contains(nativeViewer)).toBe(true);
    expect(contentEl.querySelector('.akashic-preview-card')).not.toBeNull();
    completion.resolve('downloaded');
    await flush();
    expect(contentEl.contains(nativeViewer)).toBe(true);
    expect(nativeViewer.textContent).toBe('Real attachment');
    expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    plugin.syncEngine = null;
  });

  it.each(['png', 'mp4', 'pdf'])('opening a %s placeholder preserves and reloads the native viewer', async (extension) => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const browser = new Window();
    const contentEl = browser.document.createElement('div');
    const nativeViewer = browser.document.createElement('div');
    contentEl.append(nativeViewer);
    const file = { path: `asset.${extension}`, name: `asset.${extension}`, stat: { size: 0 } };
    const completion = deferred<'downloaded'>();
    const view = {
      file, contentEl,
      onUnloadFile: vi.fn(async () => { nativeViewer.textContent = ''; }),
      onLoadFile: vi.fn(async () => { nativeViewer.textContent = 'Real attachment'; }),
    };
    const leaf = { view, openFile: vi.fn(async () => { /* FileView.loadFile short-circuits the same TFile. */ }) };
    Object.assign(app.workspace, { getLeaf: () => leaf, getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    plugin.syncEngine = {
      isPlaceholder: () => true,
      badgeFor: () => ({ badge: 'not-downloaded' }),
      openPlaceholder: () => completion.promise,
    } as unknown as SyncEngine;
    workspaceHandlers.get('file-open')?.(file);
    expect(contentEl.contains(nativeViewer)).toBe(true);
    expect(contentEl.querySelector('.akashic-preview-card')).not.toBeNull();
    completion.resolve('downloaded');
    await flush();
    expect(contentEl.contains(nativeViewer)).toBe(true);
    expect(nativeViewer.textContent).toBe('Real attachment');
    expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    plugin.syncEngine = null;
  });

  it.each([false, true])('file-open never selects another leaf (placeholder=%s)', async (placeholder) => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const file = { path: placeholder ? 'asset.pdf' : 'Pinned.md' };
    const pinned = { view: { file } };
    const other = { view: { file: { path: 'Other.md' } } };
    const getLeaf = vi.fn(() => { setActiveFile(other.view.file); return other; });
    Object.assign(app.workspace, { getLeaf, getMostRecentLeaf: () => pinned });
    setActiveFile(file);
    const openPlaceholder = vi.fn(async () => placeholder ? 'offline' : null);
    plugin.syncEngine = {
      isPlaceholder: () => placeholder,
      badgeFor: () => placeholder ? { badge: 'not-downloaded' } : null,
      openPlaceholder,
    } as unknown as SyncEngine;
    workspaceHandlers.get('file-open')?.(file);
    await flush();
    expect(app.workspace.getActiveFile()).toBe(file);
    expect(getLeaf).not.toHaveBeenCalled();
    expect(openPlaceholder).toHaveBeenCalledTimes(placeholder ? 1 : 0);
    plugin.syncEngine = null;
  });

  it.each(['downloaded', 'offline', 'failed', null] as const)('file-open routes a placeholder and reopens only after download (%s)', async (result) => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const completion = deferred<typeof result>();
    const openPlaceholder = vi.fn(() => completion.promise);
    const file = { path: 'scan.pdf' };
    const openFile = vi.fn(async () => undefined);
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { openFile, view: { file, onLoadFile, onUnloadFile: async () => undefined } };
    Object.assign(app.workspace, { getLeaf: () => leaf, getMostRecentLeaf: () => leaf });
    plugin.syncEngine = { openPlaceholder, isPlaceholder: () => true, badgeFor: () => ({ badge: 'not-downloaded' }) } as unknown as SyncEngine;
    setActiveFile(file);
    workspaceHandlers.get('file-open')?.(file);
    expect(openPlaceholder).toHaveBeenCalledExactlyOnceWith(file.path);
    expect(openFile).not.toHaveBeenCalled();
    completion.resolve(result);
    await flush();
    expect(onLoadFile).toHaveBeenCalledTimes(result === 'downloaded' ? 1 : 0);
    expect(openFile).not.toHaveBeenCalled();
    plugin.syncEngine = null;
  });

  it('opening a placeholder offline shows the card and retries in the same leaf on reconnect', async () => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    let online = () => undefined;
    vi.spyOn(plugin, 'registerDomEvent').mockImplementation((
      _target: EventTarget,
      type: string,
      callback: (event: Event) => unknown,
    ) => {
      if (type === 'online') online = () => { callback(new Event('online')); };
    });
    await plugin.onload();
    const file = { path: 'manual.pdf' };
    const browser = new Window();
    const contentEl = browser.document.createElement('div') as unknown as HTMLElement;
    const openFile = vi.fn(async () => undefined);
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { view: { file, contentEl, onLoadFile, onUnloadFile: async () => undefined }, openFile };
    Object.assign(app.workspace, { getLeaf: () => leaf, getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    (plugin as unknown as {
      notDownloadedIndex: { update(entries: unknown[]): void };
    }).notDownloadedIndex.update([{
      nodeId: '3'.repeat(32), path: file.path, size: 1_024,
      versionId: '4'.repeat(32), sha256: 'a'.repeat(64),
    }]);
    const openPlaceholder = vi.fn()
      .mockResolvedValueOnce('offline')
      .mockResolvedValueOnce('downloaded');
    const onResume = vi.fn(async () => undefined);
    plugin.syncEngine = {
      openPlaceholder, onResume, isPlaceholder: () => true, badgeFor: () => ({ badge: 'not-downloaded' }), thumbnailFor: async () => null,
    } as unknown as SyncEngine;

    workspaceHandlers.get('file-open')?.(file);
    await flush();

    expect(contentEl.querySelector('[role="status"]')?.textContent)
      .toBe('Not downloaded — no connection');
    expect(openFile).not.toHaveBeenCalled();

    online();
    await flush();
    await flush();

    expect(onResume).toHaveBeenCalledOnce();
    expect(openPlaceholder).toHaveBeenCalledTimes(2);
    expect(onLoadFile).toHaveBeenCalledExactlyOnceWith(file);
    expect(openFile).not.toHaveBeenCalled();
    plugin.syncEngine = null;
  });

  it('open view of an incoming file waits, then opens the real file', async () => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const file = { path: 'manual.pdf', name: 'manual.pdf', stat: { size: 0 } };
    const browser = new Window();
    const contentEl = browser.document.createElement('div') as unknown as HTMLElement;
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { view: { file, contentEl, onLoadFile } };
    Object.assign(app.workspace, { getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    const index = (plugin as unknown as {
      notDownloadedIndex: { update(entries: unknown[]): void };
    }).notDownloadedIndex;
    index.update([{
      nodeId: '3'.repeat(32), path: file.path, size: 10_240,
      versionId: null, sha256: 'a'.repeat(64), thumbnail: false,
      incoming: { deviceName: 'Android phone', percent: 40, waiting: false },
    }]);
    const downloaded = deferred<'downloaded'>();
    const openPlaceholder = vi.fn()
      .mockResolvedValueOnce('incoming')
      .mockReturnValueOnce(downloaded.promise);
    plugin.syncEngine = {
      openPlaceholder,
      isPlaceholder: () => true,
      thumbnailFor: async () => null,
    } as unknown as SyncEngine;

    workspaceHandlers.get('file-open')?.(file);
    await flush();

    expect(contentEl.querySelector('[role="status"]')?.textContent)
      .toBe('Uploading from Android phone — 40%');
    expect(contentEl.textContent).toContain('Opens when the upload finishes');
    expect(contentEl.querySelector('button')).toBeNull();

    index.update([{
      nodeId: '3'.repeat(32), path: file.path, size: 10_240,
      versionId: '4'.repeat(32), sha256: 'a'.repeat(64),
    }]);
    (plugin as unknown as { refreshPlaceholderOpenViews(): void }).refreshPlaceholderOpenViews();
    expect(openPlaceholder).toHaveBeenCalledTimes(2);
    downloaded.resolve('downloaded');
    await flush();

    expect(onLoadFile).toHaveBeenCalledExactlyOnceWith(file);
    expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    plugin.syncEngine = null;
  });

  it('real FileManager automatic incoming download reloads the native viewer without a committed placeholder entry', async () => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const browser = new Window();
    const file = { path: 'manual.pdf', name: 'manual.pdf', stat: { size: 0 } };
    const contentEl = browser.document.createElement('div') as unknown as HTMLElement;
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { view: { file, contentEl, onLoadFile } };
    Object.assign(app.workspace, { getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    const id = '3'.repeat(32);
    const data = new Uint8Array([1, 2, 3, 4]);
    const sha256 = await sha256Bytes(data);
    const nodes = new Map<string, LocalNode>([[id, {
      id, path: file.path, name: file.name, parentId: null, kind: 'file', revision: 1,
      syncedSha256: null, contentVersionId: null, size: 0, mtime: 0,
      incoming: { sha256, size: data.length, received: 0, deviceName: 'Phone', thumbnail: false },
    }]]);
    const store = await syncStore.openLocalStore('viewer-incoming', new IDBFactory());
    const adapter = new MemoryVault();
    const api: FilesApi = {
      storage: async () => ({ used_bytes: 0, quota_bytes: 1000, max_file_bytes: 1000, piece_bytes: 4, mobile_download_bytes: 20 }),
      startUpload: async () => { throw new Error('unexpected upload'); },
      putPiece: async () => { throw new Error('unexpected upload'); },
      commitUpload: async () => { throw new Error('unexpected upload'); },
      cancelUpload: async () => undefined, cancelUploadIntent: async () => undefined,
      downloadRange: async () => data,
    };
    const ui = plugin as unknown as { notDownloadedIndex: { update(entries: unknown[]): void }; refreshPlaceholderOpenViews(): void };
    const manager = new FileManager({
      api, store, adapter, nodes: () => nodes, byteBudget: new ByteBudget(),
      splitOccupied: async () => { throw new Error('unexpected split'); }, recordCommitted: async () => undefined,
      afterAnnounce: () => undefined, afterCommit: () => undefined, prefetchThumbnail: () => undefined, thumbnailSignal: () => undefined,
      vaultId: '5'.repeat(32), isMobile: false, downloadThreshold: () => 20, maxFileBytes: () => 1000, pieceBytes: () => 4,
      onNotice: () => undefined, clock: new FakeClock(), onStatus: () => {
        const status = manager.status();
        expect(status.placeholders).toEqual([]);
        ui.notDownloadedIndex.update(status.incoming.map((entry) => ({ ...entry, versionId: null,
          incoming: { deviceName: entry.deviceName, percent: 0, waiting: false } })));
        ui.refreshPlaceholderOpenViews();
      },
    });
    plugin.syncEngine = {
      openPlaceholder: () => manager.openPlaceholder(id), isPlaceholder: (path: string) => manager.isPlaceholder(path),
      isDownloaded: (path: string, nodeId: string) => manager.isDownloaded(path, nodeId),
      thumbnailFor: async () => null,
    } as unknown as SyncEngine;
    try {
      await manager.start();
      workspaceHandlers.get('file-open')?.(file);
      await flush();
      expect(contentEl.textContent).toContain('Opens when the upload finishes');
      nodes.set(id, { ...nodes.get(id)!, incoming: null, contentVersionId: '4'.repeat(32),
        syncedSha256: sha256, contentSize: data.length, contentSeq: 1 });
      await manager.fileContentChanged(id);
      await manager.settled();
      await flush();
      expect(await store.fileStates()).toMatchObject([{ status: 'synced' }]);
      expect(onLoadFile).toHaveBeenCalledExactlyOnceWith(file);
      expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    } finally { manager.dispose(); store.close(); plugin.syncEngine = null; }
  });

  it('open view of an incoming file that disappears', async () => {
    const { app, plugin, workspaceHandlers, setActiveFile } = setup();
    await plugin.onload();
    const file = { path: 'manual.pdf', name: 'manual.pdf', stat: { size: 0 } };
    const browser = new Window();
    const contentEl = browser.document.createElement('div') as unknown as HTMLElement;
    const onLoadFile = vi.fn(async () => undefined);
    const leaf = { view: { file, contentEl, onLoadFile } };
    Object.assign(app.workspace, { getMostRecentLeaf: () => leaf });
    setActiveFile(file);
    const index = (plugin as unknown as {
      notDownloadedIndex: { update(entries: unknown[]): void };
    }).notDownloadedIndex;
    index.update([{
      nodeId: '3'.repeat(32), path: file.path, size: 10_240,
      versionId: null, sha256: 'a'.repeat(64), thumbnail: false,
      incoming: { deviceName: null, percent: 40, waiting: false },
    }]);
    let placeholder = true;
    const openPlaceholder = vi.fn(async () => 'incoming' as const);
    plugin.syncEngine = {
      openPlaceholder,
      isPlaceholder: () => placeholder,
      isDownloaded: () => false,
      thumbnailFor: async () => null,
    } as unknown as SyncEngine;

    workspaceHandlers.get('file-open')?.(file);
    await flush();
    expect(contentEl.querySelector('.akashic-preview-card')).not.toBeNull();

    index.update([]);
    (plugin as unknown as { refreshPlaceholderOpenViews(): void }).refreshPlaceholderOpenViews();
    expect(contentEl.querySelector('.akashic-preview-card')).not.toBeNull();

    placeholder = false;
    expect(() => {
      (plugin as unknown as { refreshPlaceholderOpenViews(): void }).refreshPlaceholderOpenViews();
    }).not.toThrow();

    expect(contentEl.querySelector('.akashic-preview-card')).toBeNull();
    expect(openPlaceholder).toHaveBeenCalledOnce();
    expect(onLoadFile).not.toHaveBeenCalled();
    plugin.syncEngine = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    TestWebSocket.instances.length = 0;
    vi.stubGlobal('WebSocket', TestWebSocket);
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('window', { open: vi.fn(), setTimeout, clearTimeout, setInterval, clearInterval });
    (Notice as unknown as { messages: string[] }).messages.length = 0;
    (requestUrl as unknown as import('vitest').Mock).mockReset();
  });

  it('registers the auth protocol handler and rejects a state from another device without changing state', async () => {
    const { plugin, protocolHandlers, secrets } = setup();
    secrets.set(pendingSecretName(INSTALL_ID), pending());
    await plugin.onload();
    const pendingValue = secrets.get(pendingSecretName(INSTALL_ID));
    const handler = protocolHandlers.get('akashic-records-auth');

    expect(handler).toBeTypeOf('function');
    await handler?.({ action: 'akashic-records-auth', code: 'secret-code', state: 'x'.repeat(32) });

    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    expect(secrets.get(pendingSecretName(INSTALL_ID))).toBe(pendingValue);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'This sign-in link is not from this device. Start signing in again.',
    ]);
  });

  it('creates and reuses a vault-local 16-character install id outside plugin data', async () => {
    const { app, plugin } = setup();
    app.loadLocalStorage.mockReturnValueOnce(null);
    await plugin.onload();
    expect(app.saveLocalStorage).toHaveBeenCalledWith('akashic-records-install-id', expect.stringMatching(/^[0-9a-f]{16}$/));
    expect(app.pluginData).not.toHaveProperty('installId');

    const existing = setup();
    await existing.plugin.onload();
    expect(existing.app.saveLocalStorage).not.toHaveBeenCalled();
  });

  it('registers the attachment command and removes the sync-panel command', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const commands = (plugin as unknown as { commands: Array<{ id: string; name: string; callback?: () => unknown }> }).commands;
    expect(commands.map((command) => command.id)).toEqual(expect.arrayContaining([
      'sign-in',
      'sign-out',
      'enter-sign-in-code',
      'download-all-attachments',
      'show-version-history',
      'open-trash',
    ]));
    expect(commands.map((command) => command.id)).not.toContain('open-sync-panel');
    expect(commands.find(({ id }) => id === 'download-all-attachments')?.name)
      .toBe('Download all attachments');

    const downloadAllFiles = vi.fn(async () => undefined);
    plugin.syncEngine = { downloadAllFiles } as unknown as SyncEngine;
    commands.find(({ id }) => id === 'download-all-attachments')?.callback?.();
    await flush();
    expect(downloadAllFiles).toHaveBeenCalledOnce();
    plugin.syncEngine = null;
  });

  it('detaches stale saved sync-panel leaves once when the layout is ready', async () => {
    const { app, plugin, layoutReadyCallbacks } = setup();
    await plugin.onload();

    expect(layoutReadyCallbacks).toHaveLength(1);
    layoutReadyCallbacks[0]?.();

    expect(app.workspace.detachLeavesOfType).toHaveBeenCalledExactlyOnceWith('akashic-records-sync');
  });

  it.each(['registered', 'missing registration', 'uncommitted'])('shared turn-off without an engine journals before clearing the store (%s)', async (state) => {
    const { plugin } = setup();
    await plugin.onload();
    const store = plugin.syncStore;
    const binding: Binding = { serviceUrl: BASE, vaultId: 'a'.repeat(32), vaultName: 'Team',
      userId: USER.id, boundAt: 1, role: 'editor' };
    const vault = new MemoryVault({ 'Note.md': 'draft', 'Private.md': 'keep' });
    if (state === 'uncommitted') await store.setPendingBinding(binding);
    else await store.setBinding(binding);
    await store.mutate({ putNodes: [{ id: 'b'.repeat(32), parentId: null, name: 'Note.md', path: 'Note.md',
      kind: 'note', revision: 1, size: 5, mtime: 1, syncedSha256: await sha256Bytes(new TextEncoder().encode('draft')) }] });
    if (state !== 'missing registration') await migrateLegacyBinding(plugin.syncRegistry, store, INSTALL_ID, async () => undefined);
    Object.assign(plugin, { syncBinding: binding, vaultAdapter: vault });
    expect(plugin.syncEngine).toBeNull();
    const originalOpen = Modal.prototype.open;
    let message = '';
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const el = this.contentEl as unknown as FakeEl;
      message = el.children[0]!.text;
      (el.settings[0]!.controls[1] as unknown as { handler: () => void }).handler();
    });
    const remove = vault.removePermanent.bind(vault);
    vi.spyOn(vault, 'removePermanent').mockImplementation(async (...args) => {
      expect(await plugin.syncRegistry.pendingCleanups()).toMatchObject([{ reason: 'stop' }]);
      expect(await store.getBinding()).toEqual(binding);
      await remove(...args);
    });
    const clear = vi.spyOn(store, 'clear');
    const stop = plugin.turnOffSync();
    if (state !== 'uncommitted') {
      await stop;
      expect(await vault.pathExists('Note.md')).toBe(false);
      expect(await plugin.syncRegistry.stopped(binding.vaultId)).toBe(true);
      expect(await plugin.syncRegistry.roots()).toEqual([]);
      expect(await plugin.syncRegistry.pendingCleanups()).toEqual([]);
      expect(clear).toHaveBeenCalledOnce();
    } else {
      await expect(stop).rejects.toThrow();
      expect(clear).not.toHaveBeenCalled();
      expect(await store.getPendingBinding()).toEqual(binding);
    }
    expect(message).not.toContain('files stay');
    expect(await vault.readText('Private.md')).toBe('keep');
    expect(vault.calls.some((c) => c.method === 'trash')).toBe(false);
    plugin.onunload();
  });

  it('turn-off resolves owned placeholders before clearing their metadata', async () => {
    const { app, plugin } = setup();
    await plugin.onload();
    const store = (plugin as unknown as { syncStore: syncStore.LocalStore }).syncStore;
    const binding: Binding = { serviceUrl: BASE, vaultId: 'a'.repeat(32), vaultName: 'Vault', userId: USER.id, boundAt: 1 };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    await app.vault.createBinary('owned.png', new ArrayBuffer(0));
    await app.vault.createBinary('filled.png', new Uint8Array([1]).buffer);
    await app.vault.createBinary('user-empty.png', new ArrayBuffer(0));
    for (const [id, path] of [['1'.repeat(32), 'owned.png'], ['2'.repeat(32), 'filled.png']]) {
      await store.putFileState({ nodeId: id!, versionId: '3'.repeat(32), sha256: 'a'.repeat(64), size: 100,
        mtime: 0, pinned: false, status: 'placeholder', ...{ placeholderPath: path } });
    }
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as { handler: () => void };
      confirm.handler();
    });
    await plugin.turnOffSync();
    expect(app.vault.getAbstractFileByPath('owned.png')).toBeNull();
    expect(app.vault.getAbstractFileByPath('filled.png')).not.toBeNull();
    expect(app.vault.getAbstractFileByPath('user-empty.png')).not.toBeNull();
    expect(await store.fileStates()).toEqual([]);
    plugin.onunload();
  });

  it('rebinds a stopped migrated root with a fresh store handle in the same session', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const oldStore = plugin.syncStore;
    const binding: Binding = {
      serviceUrl: BASE,
      vaultId: 'a'.repeat(32),
      vaultName: 'Migrated root',
      userId: USER.id,
      boundAt: 1,
    };
    await oldStore.setBinding(binding);
    const record = await migrateLegacyBinding(
      plugin.syncRegistry,
      oldStore,
      INSTALL_ID,
      async () => undefined,
    );
    if (record === null) throw new Error('Expected a migrated root');
    const signedIn = {
      kind: 'signed_in' as const,
      user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32),
      deviceName: 'Linux desktop',
    };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
    vi.spyOn(SyncEngine.prototype, 'startAll').mockResolvedValueOnce(undefined);
    await (plugin as unknown as { setSyncState(state: typeof signedIn): Promise<void> }).setSyncState(signedIn);
    const engine = plugin.syncEngine!;
    (engine as unknown as { records: Map<string, RootRecord> }).records.set(record.rootId, record);

    await engine.stopRoot(record.rootId, 'stop');
    expect((await indexedDB.databases()).some(({ name }) => name === record.storeName)).toBe(false);
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: null });
    const bind = vi.spyOn(engine, 'bind').mockImplementation(async (nextBinding) => {
      const reopened = await (engine as unknown as {
        openStore(name: string): Promise<syncStore.LocalStore>;
      }).openStore(record.storeName);
      expect(reopened).not.toBe(oldStore);
      await reopened.setBinding(nextBinding);
      return { committed: true, connected: true };
    });

    await expect(plugin.startBinding({
      target: {
        kind: 'existing',
        vault: { id: 'b'.repeat(32), name: 'Replacement root', role: 'owner', ownerName: '' },
      },
      plan: {
        identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
        reservedLocalPaths: [],
      },
      localNotePaths: [],
    }, false, vi.fn())).resolves.toEqual({ connected: true });

    expect(bind).toHaveBeenCalledOnce();
    expect(plugin.syncStore).not.toBe(oldStore);
    expect(await plugin.syncStore.getPendingBinding()).toBeNull();
    plugin.onunload();
  });

  it('shows one attachment reconciliation Notice again after turn-off and rebind', async () => {
    const { plugin, secrets } = setup();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1,
      base_url: BASE,
      refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111',
      user: USER,
      device_name: 'Linux desktop',
    }));
    const statusListeners: Array<() => void> = [];
    vi.spyOn(SyncEngine.prototype, 'subscribe').mockImplementation((listener) => {
      statusListeners.push(listener);
      return () => undefined;
    });
    await plugin.onload();
    const firstSummary = '2 attachments matched, 1 queued, 0 kept beside';
    let summary = firstSummary;
    vi.spyOn(plugin.syncEngine!, 'getStatus').mockImplementation(() => ({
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
        maxFileBytes: 268_435_456,
      },
      filesSummary: summary,
    }));

    for (const listener of statusListeners) listener();
    for (const listener of statusListeners) listener();

    const notices = (Notice as unknown as { messages: string[] }).messages;
    expect(notices.filter((message) => message === firstSummary))
      .toHaveLength(1);

    const binding: Binding = {
      serviceUrl: BASE,
      vaultId: 'a'.repeat(32),
      vaultName: 'First vault',
      userId: USER.id,
      boundAt: 1,
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as {
        handler: () => void;
      };
      confirm.handler();
    });

    await plugin.turnOffSync();
    vi.spyOn(plugin.syncEngine!, 'bind').mockResolvedValue({ committed: true, connected: true });
    await plugin.startBinding({
      target: {
        kind: 'existing',
        vault: { id: 'b'.repeat(32), name: 'Second vault', role: 'owner', ownerName: '' },
      },
      plan: {
        identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
        reservedLocalPaths: [],
      },
      localNotePaths: [],
    }, false, vi.fn());

    const secondSummary = '1 attachment matched, 2 queued, 0 kept beside';
    summary = secondSummary;
    for (const listener of statusListeners) listener();
    for (const listener of statusListeners) listener();

    expect(notices.filter((message) => message === firstSummary)).toHaveLength(1);
    expect(notices.filter((message) => message === secondSummary)).toHaveLength(1);
  });

  it('getNotSyncedFiles retains binding duplicates and actionable inventory exclusions', async () => {
    const { plugin, app } = setup();
    const store = await syncStore.openLocalStore('not-synced-filter', new IDBFactory());
    await store.mutate({ putUnsyncable: [
      { path: 'huge.bin', reason: 'too-large', nodeId: '1'.repeat(32), kind: 'file' },
      { path: 'preserved.bin', reason: 'preserved-local', nodeId: '2'.repeat(32), kind: 'file' },
    ] });
    await app.vault.createBinary('ordinary.png', new ArrayBuffer(1));
    await app.vault.create('bad?.md', 'invalid');
    Object.assign(plugin as unknown as Record<string, unknown>, {
      sessions: { getState: () => ({ kind: 'signed_in', user: USER, deviceSessionId: '1'.repeat(32) }) },
      syncStore: store,
      syncEngine: { bind: async () => ({ committed: true, connected: true }), getStatus: () => ({}) },
      createSyncApi: () => ({ createVault: async () => undefined }),
    });
    await plugin.startBinding({
      target: { kind: 'new', name: 'test' }, localNotePaths: [],
      plan: { identical: [], differ: [], localOnly: [], serverOnly: [], attachments: 0, reservedLocalPaths: [],
        notSynced: [
          { path: 'photo.png', kind: 'file', reason: 'duplicate-name' },
          { path: 'ordinary.png', kind: 'file', reason: 'unsupported-file' },
        ],
      },
    }, false, () => undefined);
    const files = await plugin.getNotSyncedFiles();
    expect(files).toContainEqual({ path: 'photo.png', reason: 'Duplicate file name' });
    expect(files).toContainEqual({ path: 'huge.bin', reason: 'Too large to sync' });
    expect(files.some((file) => file.path === 'bad?.md')).toBe(true);
    expect(files.some((file) => file.path === 'preserved.bin')).toBe(true);
    expect(files.some((file) => file.path === 'ordinary.png')).toBe(false);
    store.close();
  });

  it('persists a shared binding with its role and owner without backup or local import work', async () => {
    const { app, plugin } = setup();
    Object.assign(app.vault.adapter, {
      list: vi.fn(async () => ({ files: [], folders: [] })),
    });
    const store = await syncStore.openLocalStore('shared-binding-fields', new IDBFactory());
    const signedIn = {
      kind: 'signed_in' as const,
      user: USER,
      deviceSessionId: '11111111111111111111111111111111',
      deviceName: 'Linux desktop',
    };
    let pendingAtEngine: Binding | null = null;
    let planAtEngine: BindingPlan | null = null;
    const bind = vi.fn(async (
      binding: Binding,
      plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
    ) => {
      pendingAtEngine = await store.getPendingBinding();
      planAtEngine = plan;
      await beforeApply?.();
      await store.setBinding(binding);
      return { committed: true, connected: true };
    });
    const createBinary = vi.spyOn(app.vault, 'createBinary');
    const target = {
      kind: 'existing' as const,
      vault: {
        id: '5'.repeat(32),
        name: 'Team',
        role: 'viewer' as const,
        ownerName: 'Alex',
      },
    };
    Object.assign(plugin as unknown as Record<string, unknown>, {
      settings: { ...plugin.settings, serviceUrl: BASE },
      sessions: { getState: () => signedIn },
      syncStore: store,
      syncEngine: {
        bind,
        getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }),
      },
      createSyncApi: () => ({
        getTree: async () => ({
          seq: 1,
          nodes: [{
            id: '6'.repeat(32), parent_id: null, name: 'Remote.md', kind: 'note' as const,
            revision: 1, text_sha256: null, content: null,
          }],
        }),
      }),
    });

    const preview = await plugin.previewBinding(target);
    await plugin.startBinding(preview, true, vi.fn());

    const expected = expect.objectContaining({
      vaultId: target.vault.id,
      vaultName: target.vault.name,
      role: 'viewer',
      ownerName: 'Alex',
    });
    expect(pendingAtEngine).toEqual(expected);
    expect(await store.getBinding()).toEqual(expected);
    expect(await store.getPendingBinding()).toBeNull();
    expect(planAtEngine).toMatchObject({ differ: [], localOnly: [], reservedLocalPaths: [] });
    expect(createBinary).not.toHaveBeenCalled();
    store.close();
  });

  it('aborts a shared binding when a root file appears during awaited engine setup', async () => {
    const { app, plugin } = setup();
    Object.assign(app.vault.adapter, {
      list: vi.fn(async () => ({ files: [], folders: [] })),
    });
    const store = await syncStore.openLocalStore('shared-binding-race', new IDBFactory());
    const signedIn = {
      kind: 'signed_in' as const,
      user: USER,
      deviceSessionId: '11111111111111111111111111111111',
      deviceName: 'Linux desktop',
    };
    const setupAwait = deferred<void>();
    const continueSetup = deferred<void>();
    const bind = vi.fn(async (
      _binding: Binding,
      _plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
    ) => {
      setupAwait.resolve();
      await continueSetup.promise;
      await beforeApply?.();
      throw new Error('binding should have been refused');
    });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      settings: { ...plugin.settings, serviceUrl: BASE },
      sessions: { getState: () => signedIn },
      syncStore: store,
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });
    const preview = {
      target: {
        kind: 'existing' as const,
        vault: {
          id: '5'.repeat(32), name: 'Team', role: 'editor' as const, ownerName: 'Alex',
        },
      },
      plan: {
        identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
        reservedLocalPaths: [],
      },
      localNotePaths: [],
    };

    const starting = plugin.startBinding(preview, true, vi.fn());
    await setupAwait.promise;
    expect(await store.getPendingBinding()).toMatchObject({ role: 'editor', ownerName: 'Alex' });
    await app.vault.createBinary('Late.md', new TextEncoder().encode('late').buffer);
    continueSetup.resolve();

    await expect(starting).rejects.toThrow(SHARED_VAULT_EMPTY_REFUSAL);
    expect(await store.getPendingBinding()).toBeNull();
    expect(await store.getBinding()).toBeNull();
    expect((plugin as unknown as { pendingSyncBinding: Binding | null }).pendingSyncBinding).toBeNull();
    expect((plugin as unknown as { syncBinding: Binding | null }).syncBinding).toBeNull();
    store.close();
  });

  // Final review C-I2: the empty-vault rule refused every retry once setup had downloaded a note.
  async function interruptedSharedSetup(
    name: string,
    extraRootFiles: Record<string, string> = {},
    duringSetup?: (app: ReturnType<typeof setup>['app']) => Promise<void>,
  ) {
    const { app, plugin } = setup();
    const store = await syncStore.openLocalStore(name, new IDBFactory());
    const vaultId = '5'.repeat(32);
    const folderId = '6'.repeat(32);
    const noteId = '7'.repeat(32);
    const folder = { id: folderId, parent_id: null, name: 'Docs', kind: 'folder' as const, revision: 1,
      text_sha256: null, content: null, mount: null };
    const note = { id: noteId, parent_id: folderId, name: 'Remote.md', kind: 'note' as const, revision: 1,
      text_sha256: 'a'.repeat(64), content: null, mount: null };
    await store.setPendingBinding({ serviceUrl: BASE, vaultId, vaultName: 'Team', userId: USER.id, boundAt: 1,
      role: 'editor', ownerName: 'Alex', rescueFolder: 'Unsynced changes' });
    await store.mutate({
      putNodes: [
        { id: folderId, parentId: null, name: 'Docs', kind: 'folder', revision: 1, path: 'Docs',
          syncedSha256: null, mtime: 0, size: 0 },
        { id: noteId, parentId: folderId, name: 'Remote.md', kind: 'note', revision: 1, path: 'Docs/Remote.md',
          syncedSha256: 'a'.repeat(64), mtime: 1, size: 11 },
      ],
      putBindingJournal: [
        { id: `${vaultId}:server:${folderId}`, vaultId, action: 'folder', stage: 'done', path: 'Docs',
          serverPath: 'Docs', nodeId: folderId, kind: 'folder', node: folder },
        { id: `${vaultId}:server:${noteId}`, vaultId, action: 'server', stage: 'done', path: 'Docs/Remote.md',
          serverPath: 'Docs/Remote.md', nodeId: noteId, kind: 'note', node: note },
      ],
    });
    await app.vault.createFolder('Docs');
    await app.vault.create('Docs/Remote.md', 'remote text edited during the interruption');
    await app.vault.createFolder('Unsynced changes');
    await app.vault.create('Unsynced changes/Remote (2026-12-06 14-05).md', 'rescued during the failed attempt');
    for (const [path, text] of Object.entries(extraRootFiles)) await app.vault.create(path, text);
    Object.assign(app.vault.adapter, {
      list: vi.fn(async (path: string) => {
        const children = app.vault.getAllLoadedFiles().filter((entry) => {
          const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
          return parent === path;
        });
        return {
          files: children.filter((entry) => !('children' in entry)).map((entry) => entry.path),
          folders: children.filter((entry) => 'children' in entry).map((entry) => entry.path),
        };
      }),
    });
    const bind = vi.fn(async (
      binding: Binding,
      _plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
    ) => {
      await duringSetup?.(app);
      await beforeApply?.();
      await store.setBinding(binding);
      return { committed: true, connected: true };
    });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      settings: { ...plugin.settings, serviceUrl: BASE },
      sessions: { getState: () => ({ kind: 'signed_in' as const, user: USER,
        deviceSessionId: '11111111111111111111111111111111', deviceName: 'Linux desktop' }) },
      syncStore: store,
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
      createSyncApi: () => ({ getTree: async () => ({ seq: 1, nodes: [folder, note] }) }),
    });
    const target = { kind: 'existing' as const,
      vault: { id: vaultId, name: 'Team', role: 'editor' as const, ownerName: 'Alex' } };
    return { app, plugin, store, bind, target, vaultId };
  }

  it('resumes an interrupted shared setup over the entries it already downloaded', async () => {
    const f = await interruptedSharedSetup('shared-binding-resume');
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(true);
    expect(preview.plan).toMatchObject({ differ: [], localOnly: [], reservedLocalPaths: [] });
    await f.plugin.startBinding(preview, false, vi.fn());
    expect(f.bind).toHaveBeenCalledOnce();
    expect(await f.store.getBinding()).toMatchObject({ vaultId: f.vaultId, role: 'editor', rescueFolder: 'Unsynced changes' });
    expect(await f.store.getPendingBinding()).toBeNull();
    f.store.close();
  });

  // 3A.1 defect 3: after removal the vault holds Obsidian's `.trash` (where the plugin itself sent the
  // shared files) and perhaps the rescue folder. The empty-vault rule must not count the first, and
  // must name the second instead of leaving a dead Start button.
  async function removedSharedVault(rootFolders: string[], loose: string[] = [], recorded: unknown[] = []) {
    const { app, plugin } = setup();
    app.loadLocalStorage.mockImplementation(((key: string) =>
      key === 'akashic-records-rescue-folders' ? JSON.stringify(recorded) : INSTALL_ID) as unknown as () => string | null);
    const store = await syncStore.openLocalStore(`after-removal-${rootFolders.join('-')}`, new IDBFactory());
    for (const path of loose) await app.vault.createFolder(path);
    Object.assign(app.vault.adapter, {
      list: vi.fn(async (path: string) => path === ''
        ? { files: [], folders: ['.obsidian', ...rootFolders] } : { files: [], folders: [] }),
    });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      settings: { ...plugin.settings, serviceUrl: BASE },
      sessions: { getState: () => ({ kind: 'signed_in' as const, user: USER,
        deviceSessionId: '11111111111111111111111111111111', deviceName: 'Linux desktop' }) },
      syncStore: store,
      createSyncApi: () => ({ getTree: async () => ({ seq: 0, nodes: [] }) }),
    });
    const target = { kind: 'existing' as const,
      vault: { id: '5'.repeat(32), name: 'Team', role: 'editor' as const, ownerName: 'Alex' } };
    return { app, plugin, store, target };
  }

  it('re-accepting a removed share can start: Obsidian trash does not make the vault non-empty', async () => {
    const f = await removedSharedVault(['.trash']);
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(true);
    expect(preview.sharedVaultBlockers ?? []).toEqual([]);
    f.store.close();
  });

  it('names what blocks a shared vault (the rescue folder) instead of a bare refusal', async () => {
    const f = await removedSharedVault(['.trash', 'Unsynced changes'], ['Unsynced changes']);
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.sharedVaultBlockers).toEqual(['Unsynced changes']);
    f.store.close();
  });

  it('does not record a rescue folder merely because a shared binding chose its name', async () => {
    const f = await removedSharedVault([]);
    const preview = await f.plugin.previewBinding(f.target);
    const bind = vi.fn(async () => ({ committed: true, connected: true }));
    Object.assign(f.plugin as unknown as Record<string, unknown>, {
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });

    await f.plugin.startBinding(preview, false, vi.fn());

    expect(f.app.saveLocalStorage.mock.calls
      .filter(([key]) => key === 'akashic-records-rescue-folders')).toEqual([]);
    f.store.close();
  });

  it('a deleted rescue folder recreated by the user with a note blocks the shared binding', async () => {
    const f = await removedSharedVault(['Unsynced changes'], ['Unsynced changes'], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.create('Unsynced changes/Private.md', 'ordinary user note');

    const preview = await f.plugin.previewBinding(f.target);

    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.sharedVaultBlockers).toEqual(['Unsynced changes']);
    f.store.close();
  });

  it('a rescue folder whose marker nonce does not match its record blocks the shared binding', async () => {
    const f = await removedSharedVault(['Unsynced changes'], [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, 'b'.repeat(32));

    const preview = await f.plugin.previewBinding(f.target);

    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.sharedVaultBlockers).toEqual(['Unsynced changes']);
    f.store.close();
  });

  it('case-ambiguous rescue folder twins block the shared binding and are both named', async () => {
    const f = await removedSharedVault(['Unsynced changes', 'UNSYNCED CHANGES'], [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, RESCUE_NONCE);
    await f.app.vault.createFolder('UNSYNCED CHANGES');

    const preview = await f.plugin.previewBinding(f.target);

    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.sharedVaultBlockers).toEqual(['Unsynced changes', 'UNSYNCED CHANGES']);
    f.store.close();
  });

  it('adopts the rescue folder this plugin made for the removed share and never uploads its content', async () => {
    const f = await removedSharedVault(['.trash', 'Unsynced changes'], [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, RESCUE_NONCE);
    await f.app.vault.create('Unsynced changes/Note (2026-12-06 14-05).md', 'rescued edit');
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(true);
    expect(preview.plan).toMatchObject({ localOnly: [], differ: [], reservedLocalPaths: [] });
    expect(preview.localNotePaths).toEqual([]);
    const bind = vi.fn(async (binding: Binding) => {
      await f.store.setBinding(binding);
      return { committed: true, connected: true };
    });
    Object.assign(f.plugin as unknown as Record<string, unknown>, {
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });
    await f.plugin.startBinding(preview, false, vi.fn());
    const [binding, plan] = bind.mock.calls[0] as unknown as [Binding, BindingPlan];
    expect(binding.rescueFolder).toBe('Unsynced changes');
    expect(binding.rescueFolderNonce).toBe(RESCUE_NONCE);
    expect(JSON.stringify(plan)).not.toContain('Unsynced changes');
    expect(JSON.stringify(plan)).not.toContain(RESCUE_MARKER);
    f.store.close();
  });

  it('a note created inside the adopted rescue folder during setup does not refuse Start', async () => {
    const f = await removedSharedVault(['Unsynced changes'], [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, RESCUE_NONCE);
    const setupAwait = deferred<void>();
    const continueSetup = deferred<void>();
    const bind = vi.fn(async (
      _binding: Binding,
      _plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
    ) => {
      setupAwait.resolve();
      await continueSetup.promise;
      await beforeApply?.();
      return { committed: true, connected: true };
    });
    Object.assign(f.plugin as unknown as Record<string, unknown>, {
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });

    const starting = f.plugin.startBinding(await f.plugin.previewBinding(f.target), false, vi.fn());
    await setupAwait.promise;
    await f.app.vault.createBinary(
      'Unsynced changes/Late rescue.md',
      new TextEncoder().encode('kept locally').buffer,
    );
    continueSetup.resolve();

    await expect(starting).resolves.toEqual({ connected: true });
    expect(bind).toHaveBeenCalledOnce();
    f.store.close();
  });

  it('a case-fold rescue twin created during setup refuses Start and is named', async () => {
    const rootFolders = ['Unsynced changes'];
    const f = await removedSharedVault(rootFolders, [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, RESCUE_NONCE);
    const beforeCommit = deferred<void>();
    const continueCommit = deferred<void>();
    const bind = vi.fn(async (
      _binding: Binding,
      _plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
      validateCommit?: () => Promise<void>,
    ) => {
      await beforeApply?.();
      beforeCommit.resolve();
      await continueCommit.promise;
      await validateCommit?.();
      return { committed: true, connected: true };
    });
    Object.assign(f.plugin as unknown as Record<string, unknown>, {
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });

    const starting = f.plugin.startBinding(await f.plugin.previewBinding(f.target), false, vi.fn());
    await beforeCommit.promise;
    rootFolders.push('UNSYNCED CHANGES');
    await f.app.vault.createFolder('UNSYNCED CHANGES');
    const privateNote = await f.app.vault.create('UNSYNCED CHANGES/Private.md', 'ordinary user note');
    f.app.vault.trigger('create', privateNote);
    continueCommit.resolve();

    await expect(starting).rejects.toThrow(SHARED_VAULT_EMPTY_REFUSAL);
    const retry = await f.plugin.previewBinding(f.target);
    expect(retry.sharedVaultEmpty).toBe(false);
    expect(retry.sharedVaultBlockers).toHaveLength(2);
    expect(retry.sharedVaultBlockers).toEqual(expect.arrayContaining([
      'Unsynced changes', 'UNSYNCED CHANGES',
    ]));
    f.store.close();
  });

  it('entries the apply step writes for the share never refuse the adopted binding at commit', async () => {
    const rootFolders = ['Unsynced changes'];
    const f = await removedSharedVault(rootFolders, [], [
      { path: 'Unsynced changes', nonce: RESCUE_NONCE },
    ]);
    await f.app.vault.createFolder('Unsynced changes');
    await f.app.vault.create(`Unsynced changes/${RESCUE_MARKER}`, RESCUE_NONCE);
    const bind = vi.fn(async (
      _binding: Binding,
      _plan: BindingPlan,
      _onProgress: unknown,
      beforeApply?: () => Promise<void>,
      validateCommit?: () => Promise<void>,
    ) => {
      await beforeApply?.();
      // What applyBinding does on a real vault: the share's own entries appear and Obsidian reports them.
      rootFolders.push('Shared projects');
      const folder = await f.app.vault.createFolder('Shared projects');
      f.app.vault.trigger('create', folder);
      const note = await f.app.vault.create('Shared projects/Plan.md', 'from the server');
      f.app.vault.trigger('create', note);
      await validateCommit?.();
      return { committed: true, connected: true };
    });
    Object.assign(f.plugin as unknown as Record<string, unknown>, {
      syncEngine: { bind, getStatus: () => ({ state: 'starting', queued: 0, notSynced: [] }) },
    });

    await expect(f.plugin.startBinding(await f.plugin.previewBinding(f.target), false, vi.fn()))
      .resolves.toEqual({ connected: true });
    f.store.close();
  });

  it('a user-made folder with the rescue folder name still blocks and is named', async () => {
    const f = await removedSharedVault(['Unsynced changes'], ['Unsynced changes'], []);
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.sharedVaultBlockers).toEqual(['Unsynced changes']);
    f.store.close();
  });

  it('a resumed shared setup still refuses unrelated local content and keeps its progress', async () => {
    const f = await interruptedSharedSetup('shared-binding-resume-refused', { 'Private.md': 'not from the shared vault' });
    const preview = await f.plugin.previewBinding(f.target);
    expect(preview.sharedVaultEmpty).toBe(false);
    expect(preview.plan.reservedLocalPaths).toEqual(['Private.md']);
    await expect(f.plugin.startBinding({ ...preview, plan: { ...preview.plan, localOnly: [], reservedLocalPaths: [] } },
      false, vi.fn())).rejects.toThrow(SHARED_VAULT_EMPTY_REFUSAL);
    expect(f.bind).not.toHaveBeenCalled();
    expect(await f.store.getPendingBinding()).toMatchObject({ vaultId: f.vaultId });
    expect(await f.store.bindingJournal()).toHaveLength(2);
    f.store.close();
  });

  it('a resumed shared setup refuses content created during setup and keeps its progress', async () => {
    const f = await interruptedSharedSetup('shared-binding-resume-late', {}, async (app) => {
      await app.vault.createBinary('Late.md', new TextEncoder().encode('late').buffer);
    });
    await expect(f.plugin.startBinding(await f.plugin.previewBinding(f.target), false, vi.fn()))
      .rejects.toThrow(SHARED_VAULT_EMPTY_REFUSAL);
    expect(f.bind).toHaveBeenCalledOnce();
    expect(await f.store.getBinding()).toBeNull();
    expect(await f.store.getPendingBinding()).toMatchObject({ vaultId: f.vaultId, rescueFolder: 'Unsynced changes' });
    expect(await f.store.bindingJournal()).toHaveLength(2);
    f.store.close();
  });

  // Ruling R28: resuming after a role change would bind under the new role and publish edits
  // made while the interrupted setup was a viewer (the initial bind clears upgradeReset).
  it.each([
    ['viewer', 'editor'],
    ['viewer', 'manager'],
    ['editor', 'viewer'],
  ] as const)('a shared setup interrupted as %s refuses to resume as %s and keeps its progress', async (before, now) => {
    const f = await interruptedSharedSetup(`shared-binding-resume-role-${before}-${now}`);
    await f.store.setPendingBinding({ ...(await f.store.getPendingBinding())!, role: before });
    const target = { ...f.target, vault: { ...f.target.vault, role: now } };

    const preview = await f.plugin.previewBinding(target);
    expect(preview.sharedRefusal).toBe(SHARED_SETUP_ROLE_CHANGED);
    await expect(f.plugin.startBinding(preview, false, vi.fn())).rejects.toThrow(SHARED_SETUP_ROLE_CHANGED);

    // Nothing ran: the engine never bound, so nothing was uploaded or published.
    expect(f.bind).not.toHaveBeenCalled();
    expect(await f.store.getBinding()).toBeNull();
    expect(await f.store.getPendingBinding()).toMatchObject({ vaultId: f.vaultId, role: before });
    expect(await f.store.bindingJournal()).toHaveLength(2);
    const edited = f.app.vault.getAbstractFileByPath('Docs/Remote.md') as unknown as Parameters<Vault['read']>[0];
    expect(await f.app.vault.read(edited)).toBe('remote text edited during the interruption');
    expect((f.plugin as unknown as { pendingSyncBinding: Binding | null }).pendingSyncBinding).toBeNull();
    f.store.close();
  });

  it('a viewer setup interrupted after downloads resumes as the same viewer role', async () => {
    const f = await interruptedSharedSetup('shared-binding-resume-viewer');
    await f.store.setPendingBinding({ ...(await f.store.getPendingBinding())!, role: 'viewer' });
    const target = { ...f.target, vault: { ...f.target.vault, role: 'viewer' as const } };

    const preview = await f.plugin.previewBinding(target);
    expect(preview.sharedRefusal).toBeUndefined();
    await f.plugin.startBinding(preview, false, vi.fn());

    expect(f.bind).toHaveBeenCalledOnce();
    expect(await f.store.getBinding()).toMatchObject({ vaultId: f.vaultId, role: 'viewer' });
    f.store.close();
  });

  it('a resumed shared setup refuses a root entry Obsidian does not index', async () => {
    const f = await interruptedSharedSetup('shared-binding-resume-hidden');
    const list = (f.app.vault.adapter as unknown as { list(path: string): Promise<{ files: string[]; folders: string[] }> }).list;
    Object.assign(f.app.vault.adapter, { list: vi.fn(async (path: string) => {
      const listing = await list(path);
      return path === '' ? { ...listing, files: [...listing.files, '.private-notes'] } : listing;
    }) });
    expect((await f.plugin.previewBinding(f.target)).sharedVaultEmpty).toBe(false);
    await expect(f.plugin.startBinding(await f.plugin.previewBinding(f.target), false, vi.fn()))
      .rejects.toThrow(SHARED_VAULT_EMPTY_REFUSAL);
    expect(f.bind).not.toHaveBeenCalled();
    f.store.close();
  });

  it('allows only one host binding operation while the first is pending', async () => {
    const { plugin } = setup();
    const binding = deferred<{ committed: boolean; connected: boolean }>();
    const signedIn = {
      kind: 'signed_in' as const,
      user: USER,
      deviceSessionId: '11111111111111111111111111111111',
      deviceName: 'Linux desktop',
    };
    const engine = {
      bind: vi.fn(() => binding.promise),
      getStatus: () => ({ state: 'error' as const, queued: 0, notSynced: [], lastError: 'offline' }),
    };
    const createVault = vi.fn(async (id: string, name: string) => ({
      vault: { id, name, role: 'owner' as const },
    }));
    Object.assign(plugin as unknown as Record<string, unknown>, {
      sessions: { getState: () => signedIn },
      syncEngine: engine,
      syncStore: {
        getBinding: vi.fn(async () => null),
        getPendingBinding: vi.fn(async () => null),
        setPendingBinding: vi.fn(async () => undefined),
        clear: vi.fn(async () => undefined),
        nodes: vi.fn(async () => []),
      },
      createSyncApi: vi.fn(() => ({ createVault })),
    });
    const preview = {
      target: { kind: 'new' as const, name: 'New vault' },
      plan: {
        identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
        reservedLocalPaths: [],
      },
      localNotePaths: [],
    };

    const first = plugin.startBinding(preview, false, vi.fn());
    const second = plugin.startBinding(preview, false, vi.fn());

    await expect(second).rejects.toThrow('already in progress');
    await flush();
    expect(createVault).toHaveBeenCalledOnce();
    expect(engine.bind).toHaveBeenCalledOnce();

    binding.resolve({ committed: true, connected: false });
    await expect(first).resolves.toEqual({ connected: false });
    expect(plugin.getSyncSectionState()).toMatchObject({
      kind: 'bound',
      binding: { vaultId: createVault.mock.calls[0]![0] },
      status: { state: 'error' },
    });
  });

  it('reuses one pending server-vault identity after an interrupted binding retry', async () => {
    const { plugin } = setup();
    const signedIn = {
      kind: 'signed_in' as const,
      user: USER,
      deviceSessionId: '11111111111111111111111111111111',
      deviceName: 'Linux desktop',
    };
    let pending: Binding | null = null;
    const bind = vi.fn()
      .mockRejectedValueOnce(new Error('interrupted after local mutation'))
      .mockResolvedValueOnce({ committed: true, connected: true });
    const createdVaultIds = new Set<string>();
    const createVault = vi.fn(async (id: string, name: string) => {
      createdVaultIds.add(id);
      return { vault: { id, name, role: 'owner' as const } };
    });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      sessions: { getState: () => signedIn },
      syncEngine: {
        bind,
        getStatus: () => ({ state: 'starting' as const, queued: 0, notSynced: [] }),
      },
      syncStore: {
        getBinding: vi.fn(async () => null),
        getPendingBinding: vi.fn(async () => pending),
        setPendingBinding: vi.fn(async (binding: Binding | null) => {
          pending = binding;
        }),
        clear: vi.fn(async () => undefined),
        nodes: vi.fn(async () => []),
      },
      createSyncApi: vi.fn(() => ({ createVault })),
    });
    const preview = {
      target: { kind: 'new' as const, name: 'Retry vault' },
      plan: {
        identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
        reservedLocalPaths: [],
      },
      localNotePaths: [],
    };

    await expect(plugin.startBinding(preview, false, vi.fn()))
      .rejects.toThrow('interrupted after local mutation');
    const pendingAfterFailure = pending;
    await expect(plugin.startBinding(preview, false, vi.fn())).resolves.toEqual({ connected: true });

    expect(pendingAfterFailure).not.toBeNull();
    expect(createVault).toHaveBeenCalledTimes(2);
    expect(createVault.mock.calls[0]![0]).toBe(createVault.mock.calls[1]![0]);
    expect(createdVaultIds).toHaveLength(1);
    expect(bind.mock.calls[0]![0]).toEqual(bind.mock.calls[1]![0]);
    expect(pending).toBeNull();
  });

  it('cancels pending setup after the exact confirmation without touching vault files', async () => {
    const { app, plugin } = setup();
    const pendingBinding: Binding = {
      serviceUrl: BASE,
      vaultId: 'a'.repeat(32),
      vaultName: 'Interrupted vault',
      userId: USER.id,
      boundAt: 1,
    };
    const cancelPendingBinding = vi.fn(async () => undefined);
    Object.assign(plugin as unknown as Record<string, unknown>, {
      sessions: { getState: () => ({ kind: 'signed_in', user: USER }) },
      syncStore: { cancelPendingBinding },
      pendingSyncBinding: pendingBinding,
    });
    const fileCalls = [
      vi.spyOn(app.vault, 'create'),
      vi.spyOn(app.vault, 'createFolder'),
      vi.spyOn(app.vault, 'rename'),
      vi.spyOn(app.vault, 'trash'),
      vi.spyOn(app.vault, 'delete'),
    ];
    let confirmation = '';
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      confirmation = (this.contentEl as unknown as FakeEl).textContent;
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as {
        handler: () => void;
      };
      confirm.handler();
    });

    await plugin.cancelSyncSetup();

    expect(confirmation).toContain('Setup stops on this device. Files already copied stay where they are.');
    expect(cancelPendingBinding).toHaveBeenCalledOnce();
    expect(fileCalls.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    expect(plugin.getSyncSectionState()).toEqual({ kind: 'unbound' });
  });

  it('keeps another account and service pending setup private and preserves its journal', async () => {
    const store = await syncStore.openLocalStore(`akashic-records-sync:${INSTALL_ID}`, indexedDB);
    const pendingBinding: Binding = {
      serviceUrl: 'https://previous.example.test',
      vaultId: 'a'.repeat(32),
      vaultName: 'Previous setup',
      userId: 'b'.repeat(32),
      boundAt: 1,
    };
    await store.setPendingBinding(pendingBinding);
    store.close();
    const { plugin, secrets } = setup();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1,
      base_url: BASE,
      refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111',
      user: USER,
      device_name: 'Linux desktop',
    }));

    await plugin.onload();

    expect(plugin.getSyncSectionState()).toEqual({ kind: 'unbound' });
    expect(await plugin.syncStore.getPendingBinding()).toEqual(pendingBinding);
    expect(await plugin.syncRegistry.roots()).toEqual([]);
  });

  it('closes tracked sync modals immediately on sign-out', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const modal = { close: vi.fn() };
    const syncModals = (plugin as unknown as { syncModals: Set<{ close(): void }> }).syncModals;
    syncModals.add(modal);

    await plugin.signOut();

    expect(modal.close).toHaveBeenCalledOnce();
    expect(syncModals).toHaveLength(0);
  });

  it('opens version history for the active held-root item', async () => {
    const { plugin, setActiveFile } = setup();
    await plugin.onload();
    const command = (plugin as unknown as {
      commands: Array<{
        id: string;
        checkCallback?: (checking: boolean) => boolean;
      }>;
    }).commands.find(({ id }) => id === 'show-version-history')!;
    const openHistory = vi.fn();
    (plugin as unknown as { openHistoryModal: typeof openHistory }).openHistoryModal = openHistory;
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    vi.spyOn(plugin as unknown as {
      rootMenuContext(path: string): unknown;
    }, 'rootMenuContext').mockReturnValue({
      rootId: 'a'.repeat(32), rootPath: '', path: 'scan.pdf', rel: 'scan.pdf',
      role: 'owner', generation,
    });
    plugin.syncEngine = {
      nodeIdForPath: async () => '3'.repeat(32),
    } as unknown as SyncEngine;

    setActiveFile({ path: 'scan.pdf' });
    expect(command.checkCallback?.(true)).toBe(true);
    expect(command.checkCallback?.(false)).toBe(true);
    await flush();
    expect(openHistory).toHaveBeenCalledExactlyOnceWith(
      'a'.repeat(32), '3'.repeat(32), 'file', generation,
    );

    setActiveFile({ path: 'Note.md' });
    expect(command.checkCallback?.(true)).toBe(true);
    setActiveFile(null);
    expect(command.checkCallback?.(true)).toBe(false);
    plugin.syncEngine = null;
  });

  it('does not create an explorer item after the root becomes view only', async () => {
    const { app, plugin } = setup();
    await plugin.onload();
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    vi.spyOn(plugin as unknown as {
      rootMenuContext(path: string): unknown;
    }, 'rootMenuContext').mockReturnValue({
      rootId: 'a'.repeat(32), rootPath: 'Physics', path: 'Physics', rel: '',
      role: 'viewer', generation,
    });
    const createFolder = vi.spyOn(app.vault, 'createFolder');

    await (plugin as unknown as {
      createExplorerItem(path: string, kind: 'folder', generation: number): Promise<void>;
    }).createExplorerItem('Physics', 'folder', generation);

    expect(createFolder).not.toHaveBeenCalled();
    plugin.onunload();
  });

  it('does not open Share from an engine outside the current account generation', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    const rootId = 'a'.repeat(32);
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in',
      user: { ...USER, role: 'member' },
      deviceSessionId: '1'.repeat(32),
      deviceName: 'Linux desktop',
    });
    const engine = {
      rootRecord: () => ({
        rootId, name: 'Research', kind: 'folder', role: 'owner', ownerName: 'Alex',
        storeName: `test:${rootId}`, path: 'Research', state: 'active',
      }),
      stop: vi.fn(async () => undefined),
    } as unknown as SyncEngine;
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncEngine: engine,
      syncEngineGeneration: generation - 1,
    });
    vi.spyOn(plugin as unknown as { createSyncApi(): unknown }, 'createSyncApi').mockReturnValue({
      people: vi.fn(async () => ({ people: [], invitations: [] })),
      invite: vi.fn(),
      withdrawInvitation: vi.fn(),
      setRole: vi.fn(),
      removePerson: vi.fn(),
    });

    plugin.openShareModalForRoot(rootId, generation);

    expect((plugin as unknown as { activeShareModal: Modal | null }).activeShareModal).toBeNull();
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('the file menu offers the two local-item actions without consulting legacy tracking', async () => {
    const { plugin, workspaceHandlers } = setup();
    await plugin.onload();
    const callback = workspaceHandlers.get('file-menu');
    expect(callback).toBeTypeOf('function');
    const items: Array<{ title: string; disabled: boolean; click: () => unknown }> = [];
    const menu = {
      addItem: (build: (item: {
        setTitle(title: string): unknown;
        setIcon(icon: string): unknown;
        onClick(callback: () => unknown): unknown;
        setDisabled(disabled: boolean): unknown;
      }) => unknown) => {
        const record = { title: '', disabled: false, click: () => undefined as unknown };
        const item = {
          setTitle: (title: string) => { record.title = title; return item; },
          setIcon: () => item,
          onClick: (click: () => unknown) => { record.click = click; return item; },
          setDisabled: (disabled: boolean) => { record.disabled = disabled; return item; },
        };
        build(item);
        items.push(record);
      },
    };

    callback?.(menu, { path: 'untracked.pdf' }, 'file-explorer');
    expect(items.map(({ title }) => title)).toEqual(['Make it an Akashic file', 'Share…']);
    items.length = 0;
    (plugin as unknown as { syncNoteIdsByPath: Map<string, string> }).syncNoteIdsByPath
      .set('tracked.pdf', '33333333333333333333333333333333');
    (plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths.add('tracked.pdf');
    callback?.(menu, { path: 'tracked.pdf' }, 'file-explorer');
    expect(items.map(({ title }) => title)).toEqual(['Make it an Akashic file', 'Share…']);
  });

  it('the file menu does not expose an internal transfer state as helper text', async () => {
    const { plugin, workspaceHandlers } = setup();
    await plugin.onload();
    const path = 'manual.pdf';
    const nodeId = '3'.repeat(32);
    (plugin as unknown as { syncNoteIdsByPath: Map<string, string> }).syncNoteIdsByPath.set(path, nodeId);
    (plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths.add(path);
    const downloadFile = vi.fn(async () => undefined);
    plugin.syncEngine = {
      badgeFor: () => ({ badge: 'not-downloaded', detail: 'Not downloaded' }),
      nodeIdForPath: async () => nodeId,
      downloadFile,
    } as unknown as SyncEngine;
    const records: Array<{ title: string; disabled: boolean; click: () => unknown }> = [];
    const menu = {
      addItem: (build: (item: {
        setTitle(title: string): unknown;
        setIcon(icon: string): unknown;
        onClick(callback: () => unknown): unknown;
        setDisabled(disabled: boolean): unknown;
      }) => unknown) => {
        const record = { title: '', disabled: false, click: () => undefined as unknown };
        const item = {
          setTitle: (title: string) => { record.title = title; return item; },
          setIcon: () => item,
          onClick: (click: () => unknown) => { record.click = click; return item; },
          setDisabled: (disabled: boolean) => { record.disabled = disabled; return item; },
        };
        build(item);
        records.push(record);
      },
    };

    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(records.map(({ title, disabled }) => ({ title, disabled }))).toEqual([
      { title: 'Make it an Akashic file', disabled: false },
      { title: 'Share…', disabled: false },
    ]);

    for (const [badge, detail] of [
      ['transferring', 'Uploading — 25%'],
      ['waiting-for-storage', 'Waiting for storage'],
      ['too-large', 'Too large to sync'],
      ['not-synced', 'Not synced'],
      ['needs-attention', 'Needs attention — Document access was revoked'],
    ] as const) {
      records.length = 0;
      plugin.syncEngine = {
        badgeFor: () => ({ badge, detail }),
      } as unknown as SyncEngine;
      workspaceHandlers.get('file-menu')?.(menu, { path: 'other.pdf' }, 'file-explorer');
      expect(records.map(({ title, disabled }) => ({ title, disabled }))).toEqual([
        { title: 'Make it an Akashic file', disabled: false },
        { title: 'Share…', disabled: false },
      ]);
      expect(records.some(({ title }) => title === detail)).toBe(false);
    }
    expect(downloadFile).not.toHaveBeenCalled();
    plugin.syncEngine = null;
  });

  it('reports one notice when making a local item Akashic fails', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const rootId = 'a'.repeat(32);
    const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in', user: { ...USER, role: 'member' },
      deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop',
    });
    plugin.syncEngine = {
      rootRecord: (id: string) => id === rootId ? {
        rootId, name: 'Physics', kind: 'folder', role: 'editor', ownerName: 'Alex',
        storeName: `test:${rootId}`, path: 'Physics', state: 'active',
      } : null,
      stop: vi.fn(async () => undefined),
    } as unknown as SyncEngine;
    const includeLocalItem = vi.fn(async () => { throw new Error('refused'); });
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncEngineGeneration: generation,
      rootActionsGeneration: generation,
      rootActions: { includeLocalItem, stop: vi.fn() },
    });

    await (plugin as unknown as {
      includeLocalFromMenu(rootId: string, rel: string, generation: number): Promise<void>;
    }).includeLocalFromMenu(rootId, 'Private.md', generation);

    expect(includeLocalItem).toHaveBeenCalledExactlyOnceWith(rootId, 'Private.md');
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Could not make ‘Private.md’ Akashic. Try again.',
    ]);
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('refreshes tracked file paths after remote rename and delete notifications', async () => {
    const { app, plugin, secrets, setActiveFile } = setup();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1,
      base_url: BASE,
      refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111',
      user: USER,
      device_name: 'Linux desktop',
    }));
    let nodesChanged: () => void = () => undefined;
    vi.spyOn(SyncEngine.prototype, 'subscribeNodes').mockImplementation((listener) => {
      nodesChanged = listener;
      return () => undefined;
    });
    await plugin.onload();
    const tracked: LocalNode = {
      id: '33333333333333333333333333333333',
      parentId: null,
      name: 'scan.pdf',
      kind: 'file',
      revision: 1,
      path: 'scan.pdf',
      syncedSha256: null,
      contentVersionId: null,
      mtime: 1,
      size: 10,
    };
    await plugin.syncStore.mutate({ putTreeNodes: [tracked] });
    nodesChanged();
    await vi.waitFor(() => {
      expect((plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths).toEqual(new Set(['scan.pdf']));
    });
    setActiveFile({ path: 'scan.pdf' });

    await plugin.syncStore.mutate({
      putTreeNodes: [{ ...tracked, name: 'renamed.pdf', path: 'renamed.pdf', revision: 2 }],
    });
    nodesChanged();
    await vi.waitFor(() => {
      expect((plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths).toEqual(new Set(['renamed.pdf']));
    });
    setActiveFile({ path: 'renamed.pdf' });

    await plugin.syncStore.mutate({ deleteNodeIds: [tracked.id] });
    nodesChanged();
    await vi.waitFor(() => {
      expect((plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths).toEqual(new Set());
    });
    expect(app.workspace.getActiveFile()).toEqual({ path: 'renamed.pdf' });
  });

  it('opens the install-scoped sync store and wires editor, resume and unload lifecycles', async () => {
    const { app, plugin, secrets } = setup();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1,
      base_url: BASE,
      refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111',
      user: USER,
      device_name: 'Linux desktop',
    }));
    const registerEditor = vi.spyOn(plugin, 'registerEditorExtension');
    const registerMarkdown = vi.spyOn(plugin, 'registerMarkdownPostProcessor');
    const registerDomEvent = vi.spyOn(plugin, 'registerDomEvent');

    await plugin.onload();

    expect(registerEditor).toHaveBeenCalledTimes(2);
    expect(registerMarkdown).toHaveBeenCalledOnce();
    expect((await indexedDB.databases()).map(({ name }) => name)).toContain(
      `akashic-records-sync:${INSTALL_ID}`,
    );
    expect(app.pluginData).toEqual({ serviceUrl: BASE, deviceName: 'Linux desktop', timeoutSeconds: 10 });
    const engine = plugin.syncEngine;
    expect(engine).not.toBeNull();
    const resume = vi.spyOn(engine!, 'onResume');
    const domCalls = registerDomEvent.mock.calls as unknown as Array<[
      EventTarget,
      string,
      (event: Event) => unknown,
    ]>;
    for (const [, type, callback] of domCalls) {
      if (type === 'visibilitychange' || type === 'online') callback(new Event(type));
    }
    expect(resume).toHaveBeenCalledTimes(2);
    const stop = vi.spyOn(engine!, 'stop');

    plugin.onunload();

    expect(stop).toHaveBeenCalledOnce();
  });

  it('stopping the first-vault prime never applies its late page or restarts the stale AccountSync', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const page = deferred<{
      events: [{ seq: number; kind: 'root.added'; rootId: string; root: {
        id: string; name: string; kind: 'folder'; role: 'owner'; ownerName: string;
        parent: null; leadRootId: null;
      }; placement: string }];
      cursor: number;
      reset: false;
    }>();
    const startRoot = vi.fn(async () => undefined);
    const engine: AccountSyncEngine = {
      rootRecord: () => null,
      createRootRecord: (root, path, state = 'active') => ({
        rootId: root.id, name: root.name, kind: root.kind, role: root.role,
        ownerName: root.ownerName, storeName: `test:${root.id}`, path, state,
      }),
      placementAvailable: async () => true,
      startRoot,
      updateRootFromAccount: async () => undefined,
      mountRoot: async () => undefined,
      stopRoot: async () => undefined,
      pendingPlacements: () => new Set(),
      deferPlacement: async () => false,
      moveRootLocally: async () => true,
      setAccountSyncError: () => undefined,
    };
    const api = {
      getAccountFeed: vi.fn(() => page.promise),
      listRoots: vi.fn(async () => []),
      listPlacements: vi.fn(async () => []), splitRoot: vi.fn(), invite: vi.fn(), grantCompanions: vi.fn(),
    };
    const accountSync = new AccountSync(engine, plugin.syncRegistry, api, {
      onAccount: () => () => undefined,
    } as never, new RootActionCoordinator());
    const start = vi.spyOn(accountSync, 'start');
    const generation = 41;
    const signedIn = {
      kind: 'signed_in' as const,
      user: { ...USER, role: 'member' as const },
      deviceSessionId: '1'.repeat(32),
      deviceName: 'Linux desktop',
    };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
    const actions = { addRoots: vi.fn(async () => []) };
    Object.assign(plugin as unknown as Record<string, unknown>, {
      workspaceReady: true,
      syncGeneration: generation,
      syncEngine: engine,
      rootActions: actions,
      rootActionCoordinator: new RootActionCoordinator(),
      accountSync,
    });
    const setCursor = vi.spyOn(plugin.syncRegistry, 'setAccountCursor');

    const starting = (plugin as unknown as {
      startAccountServices(generation: number): Promise<void>;
    }).startAccountServices(generation);
    await vi.waitFor(() => expect(api.getAccountFeed).toHaveBeenCalledOnce());
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncGeneration: generation + 1,
      syncEngine: null,
      rootActions: null,
      accountSync: null,
    });
    let stopped = false;
    const stopping = accountSync.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);

    page.resolve({
      events: [{
        seq: 1,
        kind: 'root.added',
        rootId: 'a'.repeat(32),
        root: {
          id: 'a'.repeat(32), name: 'Late', kind: 'folder', role: 'owner', ownerName: 'Me',
          parent: null, leadRootId: null,
        },
        placement: 'Late',
      }],
      cursor: 1,
      reset: false,
    });
    await Promise.all([starting, stopping]);

    expect(start).not.toHaveBeenCalled();
    expect(startRoot).not.toHaveBeenCalled();
    expect(setCursor).not.toHaveBeenCalled();
    expect(await plugin.syncRegistry.accountCursor()).toBe(0);
    plugin.onunload();
  });

  it('shows one update-required notice per root', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const rootId = 'a'.repeat(32);
    const syncStatus = {
      state: 'error' as const,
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
        maxFileBytes: 268_435_456,
      },
      filesSummary: null,
      lastError: 'Update Akashic Records',
    };
    const engine = {
      rootRecord: () => ({ rootId, name: 'Research', kind: 'folder', role: 'owner', ownerName: 'Alex',
        storeName: `test:${rootId}`, path: 'Research', state: 'active' }),
    } as unknown as SyncEngine;
    plugin.syncEngine = engine;
    (plugin as unknown as { syncEngineGeneration: number }).syncEngineGeneration =
      (plugin as unknown as { syncGeneration: number }).syncGeneration;
    const show = (plugin as unknown as {
      showUpdateRequiredNotices(engine: SyncEngine, status: unknown): void;
    }).showUpdateRequiredNotices.bind(plugin);

    show(engine, { aggregate: syncStatus, roots: new Map([[rootId, syncStatus]]) });
    show(engine, { aggregate: syncStatus, roots: new Map([[rootId, syncStatus]]) });

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Update Akashic Records to open ‘Research’.',
    ]);
    plugin.syncEngine = null;
  });

  it('ignores an old engine update-required signal after the account generation changes', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const rootId = 'a'.repeat(32);
    const syncStatus = {
      state: 'error' as const,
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
        maxFileBytes: 268_435_456,
      },
      filesSummary: null,
      lastError: 'Update Akashic Records',
    };
    const engine = {
      rootRecord: () => ({ rootId, name: 'Old account root', kind: 'folder', role: 'owner', ownerName: 'Alex',
        storeName: `test:${rootId}`, path: 'Research', state: 'active' }),
    } as unknown as SyncEngine;
    const fields = plugin as unknown as {
      syncGeneration: number;
      syncEngineGeneration: number;
      updateRequiredNotices: Set<string>;
      showUpdateRequiredNotices(engine: SyncEngine, status: unknown): void;
    };
    const generation = fields.syncGeneration;
    plugin.syncEngine = engine;
    fields.syncEngineGeneration = generation;
    fields.showUpdateRequiredNotices(engine, {
      aggregate: syncStatus,
      roots: new Map([[rootId, syncStatus]]),
    });

    fields.syncGeneration++;
    fields.updateRequiredNotices.clear();
    fields.showUpdateRequiredNotices(engine, {
      aggregate: syncStatus,
      roots: new Map([[rootId, syncStatus]]),
    });

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Update Akashic Records to open ‘Old account root’.',
    ]);
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('closes the sync store only after the engine drain settles on unload', async () => {
    const { plugin, secrets } = setup();
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1,
      base_url: BASE,
      refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111',
      user: USER,
      device_name: 'Linux desktop',
    }));
    await plugin.onload();
    const stopping = deferred<void>();
    vi.spyOn(plugin.syncEngine!, 'stop').mockReturnValue(stopping.promise);
    const close = vi.spyOn(plugin.syncStore, 'close');

    plugin.onunload();
    await flush();
    expect(close).not.toHaveBeenCalled();

    stopping.resolve();
    await flush();
    expect(close).toHaveBeenCalledOnce();
  });

  it('closes a store that finishes opening after unload', async () => {
    const { plugin } = setup();
    const store = await syncStore.openLocalStore('akashic-records-sync:pending-open', new IDBFactory());
    const close = vi.spyOn(store, 'close');
    const opening = deferred<syncStore.LocalStore>();
    vi.spyOn(syncStore, 'openLocalStore').mockReturnValue(opening.promise);

    const loading = plugin.onload();
    await flush();
    plugin.onunload();
    opening.resolve(store);
    await loading;

    expect(close).toHaveBeenCalledOnce();
  });

  it.each(['command', 'settings'] as const)(
    'opens the prepared sign-in URL from the %s click before its handler returns or a microtask runs',
    async (entry) => {
      const { app, plugin, layoutReadyCallbacks, secrets } = setup();
      await plugin.onload();
      expect(layoutReadyCallbacks).toHaveLength(1);
      layoutReadyCallbacks[0]?.();
      await plugin.prepareSignIn();
      const command = (plugin as unknown as { commands: Array<{ id: string; callback?: () => unknown }> }).commands
        .find(({ id }) => id === 'sign-in');
      let microtaskRan = false;
      void Promise.resolve().then(() => { microtaskRan = true; });

      if (entry === 'command') command?.callback?.();
      else {
        const tab = new AkashicSettingTab(app as unknown as App, plugin);
        tab.display();
        const account = (tab.containerEl as unknown as FakeEl).settings
          .find((setting) => setting.nameEl.text === 'Account');
        (account?.controls[0] as unknown as { handler: () => void }).handler();
      }

      expect(window.open).toHaveBeenCalledOnce();
      expect(microtaskRan).toBe(false);
      const url = new URL((window.open as import('vitest').Mock).mock.calls[0]?.[0] as string);
      expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/auth/start`);
      expect(secrets.get(pendingSecretName(INSTALL_ID))).toContain(url.searchParams.get('state'));
    },
  );

  it('renders a real sign-in anchor when no prepared flow is available and does not rely on window.open', async () => {
    const { plugin, protocolHandlers, secrets } = setup();
    await plugin.onload();
    const command = (plugin as unknown as { commands: Array<{ id: string; callback?: () => unknown }> }).commands
      .find(({ id }) => id === 'sign-in');
    const signIn = vi.spyOn(plugin, 'signIn');

    command?.callback?.();
    expect(window.open).not.toHaveBeenCalled();
    await signIn.mock.results[0]?.value;

    const modals = (plugin as unknown as {
      accountModals: Set<{ contentEl: FakeEl; titleEl: FakeEl; opened: boolean }>;
    }).accountModals;
    const modal = [...modals][0];
    const anchor = modal?.contentEl.find('external-link');
    const pendingFlow = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as {
      state: string;
      verifier: string;
    };
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pendingFlow.verifier));
    const expectedUrl = new URL(`${BASE}/auth/start`);
    expectedUrl.searchParams.set('client', 'obsidian');
    expectedUrl.searchParams.set('code_challenge', base64url(new Uint8Array(digest)));
    expectedUrl.searchParams.set('code_challenge_method', 'S256');
    expectedUrl.searchParams.set('state', pendingFlow.state);
    expectedUrl.searchParams.set('device_name', 'Linux desktop');
    expectedUrl.searchParams.set('platform', 'linux');
    const exposedDomValues = (element: FakeEl): string[] => [
      element.text,
      ...Object.values(element.attributes),
      ...element.children.flatMap(exposedDomValues),
    ];
    expect(modal?.titleEl.textContent).toBe('Continue in your browser');
    expect(modal?.contentEl.textContent).toContain('If your browser did not open, tap the link.');
    expect(anchor?.tagName).toBe('a');
    expect(anchor?.textContent).toBe('Open the sign-in page');
    expect(anchor?.href).toBe(expectedUrl.toString());
    expect(exposedDomValues(modal!.contentEl).join('\n')).not.toContain(pendingFlow.verifier);
    expect(window.open).not.toHaveBeenCalled();

    (requestUrl as unknown as import('vitest').Mock).mockResolvedValue({
      status: 200,
      headers: {},
      text: JSON.stringify({
        access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 900,
        device_session_id: '11111111111111111111111111111111', user: USER,
      }),
    });
    const state = new URL(anchor?.href ?? '').searchParams.get('state') ?? '';
    await protocolHandlers.get('akashic-records-auth')?.({ code: 'authorization-code', state });
    expect(modal?.opened).toBe(false);
    expect(modals.has(modal!)).toBe(false);
  });

  it('closes fallback A when prepared B is accepted and leaves only B pending', async () => {
    const { plugin, secrets } = setup();
    await plugin.onload();
    const command = (plugin as unknown as { commands: Array<{ id: string; callback?: () => unknown }> }).commands
      .find(({ id }) => id === 'sign-in');

    await plugin.signIn();
    const modals = (plugin as unknown as {
      accountModals: Set<{ contentEl: FakeEl; opened: boolean }>;
    }).accountModals;
    const modalA = [...modals][0];
    const pendingA = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as { state: string };
    await plugin.prepareSignIn();

    command?.callback?.();

    expect(window.open).toHaveBeenCalledOnce();
    const urlB = new URL((window.open as import('vitest').Mock).mock.calls[0]?.[0] as string);
    const pendingB = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as { state: string };
    expect(modalA?.opened).toBe(false);
    expect(modals).toHaveLength(0);
    expect(pendingB.state).toBe(urlB.searchParams.get('state'));
    expect(pendingB.state).not.toBe(pendingA.state);
  });

  it('closes fallback A when fallback B is accepted and leaves only B pending', async () => {
    const { plugin, secrets } = setup();
    await plugin.onload();

    await plugin.signIn();
    const modals = (plugin as unknown as {
      accountModals: Set<{ contentEl: FakeEl; opened: boolean }>;
      signInFlow: { discardPrepared: () => void };
    }).accountModals;
    const modalA = [...modals][0];
    const pendingA = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as { state: string };
    (plugin as unknown as { signInFlow: { discardPrepared: () => void } }).signInFlow.discardPrepared();

    await plugin.signIn();

    const modalB = [...modals][0];
    const anchorB = modalB?.contentEl.find('external-link');
    const pendingB = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as { state: string };
    expect(window.open).not.toHaveBeenCalled();
    expect(modalA?.opened).toBe(false);
    expect(modalB?.opened).toBe(true);
    expect(modals).toHaveLength(1);
    expect(anchorB?.href).toContain(`state=${encodeURIComponent(pendingB.state)}`);
    expect(pendingB.state).not.toBe(pendingA.state);
  });

  it('closes a fallback continuation and clears pending sign-in on explicit sign-out', async () => {
    const { plugin, secrets } = setup();
    await plugin.onload();

    await plugin.signIn();
    const modals = (plugin as unknown as {
      accountModals: Set<{ opened: boolean }>;
    }).accountModals;
    const modalA = [...modals][0];
    expect(secrets.get(pendingSecretName(INSTALL_ID))).not.toBe('');
    const signOut = (plugin as unknown as { commands: Array<{ id: string; callback?: () => unknown }> }).commands
      .find(({ id }) => id === 'sign-out');

    expect(signOut?.callback).toBeTypeOf('function');
    signOut?.callback?.();

    expect(modalA?.opened).toBe(false);
    expect(modals).toHaveLength(0);
    expect(secrets.get(pendingSecretName(INSTALL_ID))).toBe('');
  });

  it('closes a fallback continuation when the service URL changes', async () => {
    const { plugin } = setup();
    await plugin.onload();

    await plugin.signIn();
    const modals = (plugin as unknown as {
      accountModals: Set<{ opened: boolean }>;
    }).accountModals;
    const modal = [...modals][0];

    await plugin.updateSettings({ serviceUrl: 'https://other.example.test' });

    expect(modal?.opened).toBe(false);
    expect(modals).toHaveLength(0);
  });

  it('discards a prepared flow on service URL change and explicit sign-out', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const command = (plugin as unknown as { commands: Array<{ id: string; callback?: () => unknown }> }).commands
      .find(({ id }) => id === 'sign-in');
    await plugin.prepareSignIn();
    await plugin.updateSettings({ serviceUrl: 'https://other.example.test' });

    command?.callback?.();
    expect(window.open).not.toHaveBeenCalled();
    await flush();
    await plugin.prepareSignIn();
    await plugin.signOut();

    command?.callback?.();
    expect(window.open).not.toHaveBeenCalled();
  });

  it.each(['typed code', 'redirect'] as const)('rejects an old %s completion after changing the service URL', async (path) => {
    const { plugin, protocolHandlers, secrets } = setup();
    await plugin.onload();
    await plugin.signIn();
    const flow = JSON.parse(secrets.get(pendingSecretName(INSTALL_ID)) ?? '') as { state: string };
    const otherBase = 'https://other.example.test/root';
    await plugin.updateSettings({ serviceUrl: `${otherBase}/` });
    const configure = vi.spyOn(plugin.sessions, 'configure');
    const message = 'The service URL changed after you started signing in. Sign in again.';

    if (path === 'typed code') {
      await expect(plugin.completeSignInCode('ABCDE12345')).resolves.toBe(message);
    } else {
      await protocolHandlers.get('akashic-records-auth')?.({ code: 'authorization-code', state: flow.state });
      expect((Notice as unknown as { messages: string[] }).messages).toEqual([message]);
    }

    expect(configure).not.toHaveBeenCalled();
    expect(secrets.get(pendingSecretName(INSTALL_ID))).toBe('');
    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    await expect(plugin.sessions.getAccessToken(otherBase)).resolves.toBeNull();
    expect((await plugin.connection.test()).kind).toBe('auth_failed');
    expect(requestUrl).not.toHaveBeenCalled();
    plugin.onunload();
  });

  it('settles a refresh retry wait on unload without further requests, secret writes, timers, or notices', async () => {
    const { app, plugin, secrets } = setup();
    const clock = new FakeClock();
    vi.stubGlobal('window', {
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      setInterval,
      clearInterval,
    });
    vi.spyOn(connection, 'defaultClock').mockReturnValue(clock);
    secrets.set(sessionSecretName(INSTALL_ID), JSON.stringify({
      v: 1, base_url: BASE, refresh_token: 'refresh-token',
      device_session_id: '11111111111111111111111111111111', user: USER, device_name: 'Linux desktop',
    }));
    (requestUrl as unknown as import('vitest').Mock).mockRejectedValue(new Error('offline'));
    await plugin.onload();
    const write = vi.spyOn(app.secretStorage, 'setSecret');
    const listener = vi.fn();
    plugin.sessions.subscribe(listener);
    const state = plugin.sessions.getState();
    const check = plugin.testConnection({ notify: true });
    const refresh = plugin.sessions.getAccessToken(BASE);
    await flush();
    expect(clock.timers.size).toBe(2);

    plugin.onunload();

    await expect(refresh).resolves.toBeNull();
    await check;
    clock.advance(10_000);
    await flush();
    expect(requestUrl).toHaveBeenCalledTimes(1);
    expect(clock.timers.size).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(plugin.sessions.getState()).toBe(state);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);
  });

  it.each(['typed code', 'redirect'] as const)('ignores an in-flight %s completion after unload', async (path) => {
    const { app, plugin, protocolHandlers, secrets } = setup();
    secrets.set(pendingSecretName(INSTALL_ID), pending());
    const answer = deferred<{ status: number; headers: Record<string, string>; text: string }>();
    (requestUrl as unknown as import('vitest').Mock).mockReturnValue(answer.promise);
    await plugin.onload();
    const write = vi.spyOn(app.secretStorage, 'setSecret');
    const state = plugin.sessions.getState();
    const completion = path === 'typed code' ? plugin.completeSignInCode('ABCDE12345')
      : protocolHandlers.get('akashic-records-auth')?.({ code: 'authorization-code', state: PENDING_STATE });
    expect(requestUrl).toHaveBeenCalledTimes(1);

    plugin.onunload();
    answer.resolve({ status: 200, headers: {}, text: JSON.stringify({
      access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 900,
      device_session_id: '11111111111111111111111111111111', user: USER,
    }) });
    await completion;

    expect(write).not.toHaveBeenCalled();
    expect(plugin.sessions.getState()).toBe(state);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);
  });

  it('closes account modals on unload and ignores the pending devices response', async () => {
    const { plugin } = setup();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getAccessToken').mockResolvedValue('access-token');
    const answer = deferred<{ status: number; headers: Record<string, string>; text: string }>();
    (requestUrl as unknown as import('vitest').Mock).mockReturnValue(answer.promise);
    const devicesOpen = vi.spyOn(DevicesModal.prototype, 'onOpen');
    const codeClose = vi.spyOn(SignInCodeModal.prototype, 'onClose');
    const prepare = vi.spyOn(plugin, 'prepareSignIn');
    plugin.openDevicesModal();
    plugin.openSignInCodeModal();
    await flush();
    expect(requestUrl).toHaveBeenCalledTimes(1);
    const modal = devicesOpen.mock.contexts[0] as DevicesModal;

    plugin.onunload();
    answer.resolve({ status: 200, headers: {}, text: JSON.stringify({ devices: [] }) });
    await flush();

    expect(codeClose).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect((modal.contentEl as unknown as FakeEl).children).toHaveLength(0);
    expect(requestUrl).toHaveBeenCalledTimes(1);
  });

  it.each(['typed code', 'redirect'] as const)('shows the account and device after successful sign-in by %s', async (path) => {
    const { plugin, protocolHandlers, secrets } = setup();
    secrets.set(pendingSecretName(INSTALL_ID), pending());
    (requestUrl as unknown as import('vitest').Mock).mockResolvedValue({
      status: 200,
      headers: {},
      text: JSON.stringify({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
        expires_in: 900,
        device_session_id: '11111111111111111111111111111111',
        user: USER,
      }),
    });
    await plugin.onload();

    if (path === 'typed code') {
      await expect(plugin.completeSignInCode('ABCDE12345')).resolves.toBeNull();
    } else {
      await protocolHandlers.get('akashic-records-auth')?.({
        action: 'akashic-records-auth',
        code: 'authorization-code',
        state: PENDING_STATE,
      });
    }

    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Signed in as Alex (alex@example.com) on Linux desktop.',
    ]);
    expect(plugin.sessions.getState()).toMatchObject({ kind: 'signed_in', user: USER });
  });

  describe('linked files in shared notes', () => {
    const folder = 'c'.repeat(32);
    const noteRoot = 'd'.repeat(32);
    const media = 'e'.repeat(32);
    const owner: Person = { userId: USER.id, displayName: 'Alex', role: 'owner', email: null, inherited: false };
    const sam: Person = { ...owner, userId: 'f'.repeat(32), displayName: 'Sam', role: 'editor' };
    const lee: Person = { ...owner, userId: '1'.repeat(32), displayName: 'Lee', role: 'viewer' };
    let plugin: AkashicRecordsPlugin;
    afterEach(() => plugin.onunload());

    function cachedEmbed(link: string, line: number, offset: number, original = `![[${link}]]`) {
      return { link, original, position: {
        start: { line, col: 0, offset },
        end: { line, col: original.length, offset: offset + original.length },
      } };
    }

    async function linkedFixture(
      item = false, privateNote = false, initial: string[] = [], startup: 'normal' | 'late' | 'indexing' = 'normal',
      attach = true,
    ) {
      const harness = setup();
      const { app } = harness;
      plugin = harness.plugin;
      const clock = new FakeClock();
      vi.spyOn(connection, 'defaultClock').mockReturnValue(clock);
      const handlers = new Map<string, (...args: unknown[]) => void>();
      await app.vault.createFolder('Notes');
      await app.vault.createFolder('Media');
      if (privateNote) await app.vault.createFolder('Notes/Unsynced changes');
      const note = await app.vault.create(privateNote ? 'Notes/Unsynced changes/Private.md' : 'Notes/UntitledFFEF.md', '');
      const files = await Promise.all(['Notes/IMG_00567.png', 'Media/b.jpg', 'Media/c.pdf'].map((path) =>
        app.vault.createBinary(path, new Uint8Array([1]).buffer)));
      const unresolved = new Set<string>();
      const uploading = new Set<string>();
      const committedBytes = new Map(files.map(({ path }) => [path, 1]));
      let doc = Text.of(initial.map((link) => `![[${link}]]`).concat(''));
      const document = new Y.Doc();
      document.getText('content').insert(0, doc.toString());
      let live = attach;
      let saved = doc.toString();
      let embeds: { link: string }[] = initial.map((link, i) => cachedEmbed(link, i, doc.line(i + 1).from));
      let indexedAtOpen = startup !== 'indexing';
      vi.spyOn(app.vault, 'read').mockImplementation(async () => saved);
      const resolvedLinks: Record<string, Record<string, number>> = {};
      const cache = {
        resolvedLinks,
        on: (event: string, fn: (...args: unknown[]) => void) => { handlers.set(event, fn); return {}; },
        getFileCache: () => indexedAtOpen ? { embeds } : null,
        getFirstLinkpathDest: (link: string) => unresolved.has(link) ? null : files.find((f) => f.name === link || f.path === link) ?? null,
      };
      const resolved = (includeNote = true) => {
        indexedAtOpen = true;
        if (includeNote) resolvedLinks[note.path] = {};
        handlers.get('resolved')?.();
      };
      Object.assign(app, { metadataCache: cache });
      const fire = captureEvents(plugin);
      if (startup === 'late') {
        Object.assign(app.workspace, { layoutReady: true });
        resolved();
      }
      await plugin.onload();
      if (startup === 'normal') {
        // Vault load emits create even for files restored from the persisted index.
        app.vault.trigger('create', note);
        resolved();
      }
      const signedIn = { kind: 'signed_in' as const, user: { ...USER, role: 'member' as const },
        deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop' };
      vi.spyOn(plugin.sessions, 'getState').mockReturnValue(signedIn);
      const transition = plugin as unknown as { setSyncState(s: typeof signedIn | { kind: 'signed_out' }): Promise<void> };
      vi.spyOn(SyncEngine.prototype, 'startAll').mockResolvedValue();
      const nodes = vi.spyOn(SyncEngine.prototype, 'subscribeNodes');
      await transition.setSyncState(signedIn);
      const lead = item ? folder : noteRoot;
      const records: RootRecord[] = [
        { rootId: folder, path: 'Notes', name: 'Notes', kind: 'folder', role: 'owner', ownerName: 'Alex',
          storeName: folder, state: 'active' },
        { rootId: media, path: 'Media', name: 'Media', kind: 'folder', role: 'owner', ownerName: 'Alex',
          storeName: media, state: 'active' },
      ];
      if (!item) records.unshift({ ...records[0]!, rootId: noteRoot, kind: 'file', path: note.path, name: note.name,
        mount: { parentRootId: folder, mountNodeId: 'mount' } });
      const identities = new Map<string, string | null>();
      if (privateNote) identities.set(note.path, null);
      const node = (path: string) => identities.has(path) ? identities.get(path)! : `node:${path}`;
      Object.assign(plugin.syncEngine!, {
        rootForPath: (path: string) => records.find((r) => r.path === path || path.startsWith(`${r.path}/`)) ?? null,
        rootRecord: (rootId: string) => records.find((r) => r.rootId === rootId) ?? null,
        shareableNodeId: node,
        ydoc: () => live ? document : null,
        committedFileId: (path: string) => uploading.has(path) || path === note.path ? null : node(path),
        committedFileVersion: (path: string) => uploading.has(path) || !node(path) ? null : String(committedBytes.get(path)),
        fileContentCommitted: async (path: string, id: string) => {
          const file = files.find((item) => item.path === path);
          return !!file && !uploading.has(path) && node(path) === id &&
            new Uint8Array(await app.vault.readBinary(file))[0] === committedBytes.get(path);
        },
        nodeIdForPath: async (path: string) => node(path),
      });
      const access = new Map<string, Person[]>([[lead, [owner, sam, lee]], [media, [owner, lee]]]);
      const people = vi.spyOn(SyncApi.prototype, 'people').mockImplementation(async (id) =>
        ({ people: access.get(id) ?? [owner], invitations: [
          { id: 'pending', email: 'pending@example.test', role: 'editor', status: 'waiting', createdAt: '' },
        ] }));
      const split = vi.spyOn(SyncApi.prototype, 'splitRoot').mockImplementation(async (_root, _node, id) => ({
        id, name: 'IMG_00567.png', kind: 'file', ownerName: 'Alex', role: 'owner', parent: null, leadRootId: null,
      }));
      const grant = vi.spyOn(SyncApi.prototype, 'grantCompanions').mockResolvedValue();
      const open = vi.spyOn(Modal.prototype, 'open');
      const modal = () => open.mock.contexts.at(-1)! as Modal;
      const buttons = () => (modal().contentEl as unknown as FakeEl).settings[0]!.controls as
        Array<{ label: string; handler(): void }>;
      if (!indexedAtOpen) note.stat.size = saved.length;
      const view = new YSyncConfig(document.getText('content'), null);
      const mirror = new YSyncConfig(document.getText('content'), null);
      if (attach) {
        (plugin.syncEngine as unknown as { onNoteDocument(path: string, id: string, doc: Y.Doc): void })
          .onNoteDocument(note.path, `node:${note.path}`, document);
      }
      function indexed(links: string[]) {
        indexedAtOpen = true;
        embeds = links.map((link) => ({ link }));
        saved = document.getText('content').toString();
        note.stat.mtime++;
        handlers.get('changed')?.(note, saved, cache.getFileCache());
      }
      function change(spec: ChangeSpec, local = true, secondLeaf = false) {
        const changes = ChangeSet.of(spec, doc.length);
        const target = local ? document : new Y.Doc();
        if (!local) Y.applyUpdate(target, Y.encodeStateAsUpdate(document));
        const text = target.getText('content');
        target.transact(() => changes.iterChanges((from, to, start, _end, insert) => {
          if (to > from) text.delete(start, to - from);
          if (insert.length) text.insert(start, insert.toString());
        }), secondLeaf ? mirror : view);
        if (!local) {
          Y.applyUpdate(document, Y.encodeStateAsUpdate(target), Symbol('remote relay'));
          target.destroy();
        }
        doc = changes.apply(doc);
        expect(document.getText('content').toString()).toBe(doc.toString());
      }
      function update(next: string[], local = true, index = true, literals = next.map((link) => `![[${link}]]`)) {
        const after = Text.of(literals.concat(''));
        const old = doc.toString();
        const text = after.toString();
        change(text.endsWith(old) ? { from: 0, insert: text.slice(0, text.length - old.length) }
          : text.startsWith(old) ? { from: old.length, insert: text.slice(old.length) }
          : old.startsWith(text) ? { from: text.length, to: old.length }
          : { from: 0, to: old.length, insert: text }, local);
        if (index) indexed(next);
      }
      const settle = async (ms = 500) => { clock.advance(ms); await flush(); };
      const committed = () => { for (const [notify] of nodes.mock.calls) notify(); };
      const ready = async () => vi.waitFor(() => {
        const button = (modal().contentEl as unknown as FakeEl).find('mod-cta akashic-share-invite-button');
        expect(button?.disabled).toBe(false);
      }, { interval: 2 });
      async function submit(action: string, awaitingToken = false) {
        await ready();
        const content = modal().contentEl as unknown as FakeEl;
        if (action === 'Done') content.find('akashic-share-footer')!.children[0]!.click();
        else {
          const email = content.find('akashic-share-email')!;
          email.value = 'other@example.com';
          email.input();
          content.find('mod-cta akashic-share-invite-button')!.click();
          if (!awaitingToken) await ready();
        }
        await flush();
      }
      return { app, access, records, people, split, grant, open, modal, buttons, update, settle, note, files, identities, submit, ready,
        clock, unresolved, uploading, resolved, committed, transition, indexed, change, fire,
        renameNote: async (path: string) => {
          const old = note.path;
          const id = node(old);
          await app.vault.rename(note, path);
          app.vault.trigger('rename', note, old);
          identities.set(path, id);
        },
        menuShare: () => {
          const menu = new Menu() as unknown as FakeMenu;
          harness.workspaceHandlers.get('file-menu')!(menu, note);
          return menu.items.find((item) => item.title === 'Share…')!.callback!;
        },
        closeEditor: () => { live = false; document.destroy(); },
        stale: (data: string, links: string[] = [], file = note) =>
          handlers.get('changed')?.(file, data, { embeds: links.map((link) => ({ link })) }),
        committedBytes, document, view,
        resizeInMirror: () => change({ from: '![[b.jpg'.length, insert: '|200' }, true, true),
        expectPrompt: (...paths: string[]) => {
          const count = paths.length === 1 ? '1 file' : `${paths.length} files`;
          expect(modal().titleEl.textContent).toBe(`Share ${count} with the people who have Notes/UntitledFFEF?`);
          const list = (modal().contentEl as unknown as FakeEl).find('akashic-linked-paths');
          expect(list?.children.map((row) => row.textContent)).toEqual(paths);
        } };
    }

    it.each(['normal', 'late', 'indexing'] as const)('offers both cached images after restart (%s)', async (startup) => {
      const f = await linkedFixture(false, false, ['b.jpg', 'IMG_00567.png'], startup, false);
      plugin.openShareModalForRoot(noteRoot);
      if (startup === 'indexing') {
        await flush();
        f.resolved();
      }
      await f.ready();
      const content = f.modal().contentEl as unknown as FakeEl;
      expect(content.find('akashic-share-embeds-title')?.textContent).toBe('Also share 2 images it uses');
    });

    it.each(['Work', 'Home'])('identifies Notes/%s/Status in the linked-file prompt', async (dir) => {
      const f = await linkedFixture(true);
      await f.app.vault.createFolder(`Notes/${dir}`);
      await f.renameNote(`Notes/${dir}/Status.md`);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.modal().titleEl.textContent).toBe(`Share 1 file with the people who have Notes/${dir}/Status?`);
    });

    it.each([
      { count: '1 file', paths: ['Media/b.jpg and Media/c.pdf'] },
      { count: '2 files', paths: ['Media/b.jpg', 'Media/c.pdf'] },
    ])('shows separate paths for $count in both confirmations', async ({ count, paths }) => {
      const f = await linkedFixture();
      if (paths.length === 1) {
        await f.app.vault.createFolder('Media/b.jpg and Media');
        f.files.push(await f.app.vault.createBinary(paths[0]!, new Uint8Array([1]).buffer));
        f.committedBytes.set(paths[0]!, 1);
      }
      f.update(paths);
      await f.settle();
      f.expectPrompt(...paths);
      f.buttons()[1]!.handler();
      await f.settle();
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const list = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds')!;
      expect(list.find('akashic-share-embeds-title')?.textContent).toBe(`Also share ${count} it uses`);
      expect(list.children.filter((row) => row.cls === 'akashic-share-embeds-file').map((row) => row.textContent))
        .toEqual(paths);
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('shows the resolved path in both confirmations after a peer substitutes a namesake', async () => {
      const f = await linkedFixture();
      f.files.push(await f.app.vault.createBinary('Notes/b.jpg', new Uint8Array([1]).buffer));
      f.committedBytes.set('Notes/b.jpg', 1);
      f.update(['Media/b.jpg'], true, false);
      f.update(['Notes/b.jpg'], false);
      await f.settle();
      f.expectPrompt('Notes/b.jpg');
      f.buttons()[1]!.handler();
      await f.settle();
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')!.textContent).toContain('Notes/b.jpg');
      expect(f.split).not.toHaveBeenCalled();
    });

    it('advances only the affected file revisions for every kind of vault mutation', async () => {
      const f = await linkedFixture();
      const file = f.files[1]!;
      const revision = (path: string) => plugin.syncEngine!.fileRevision(path);
      const other = revision('Media/c.pdf');
      for (const event of ['create', 'modify', 'rename', 'delete'] as const) {
        const before = revision(file.path);
        const old = revision('Old.jpg');
        f.app.vault.trigger(event, file, 'Old.jpg');
        expect(revision(file.path)).not.toBe(before);
        if (event === 'rename') expect(revision('Old.jpg')).not.toBe(old);
        expect(revision('Media/c.pdf')).toBe(other);
      }
    });

    it.each(['Share', 'Done', 'Invite'])('refuses a same-stat change during the last hash on a %s auth retry', async (action) => {
      const f = await linkedFixture();
      f.grant.mockRestore();
      const response = vi.mocked(requestUrl);
      response.mockResolvedValue({ status: 401, headers: {}, text: '' } as never);
      vi.spyOn(plugin.sessions, 'getAccessToken').mockResolvedValue('expired');
      const refresh = vi.spyOn(plugin.sessions, 'onUnauthorized').mockResolvedValue('fresh');
      const engine = plugin.syncEngine!;
      const check = engine.fileContentCommitted.bind(engine);
      const replace = vi.spyOn(f.app.vault, 'modifyBinary');
      vi.spyOn(engine, 'fileContentCommitted').mockImplementation(async (path, id) => {
        if (path === 'Media/c.pdf' && refresh.mock.calls.length) {
          const first = f.files[1]!;
          const { mtime } = first.stat;
          await f.app.vault.modifyBinary(first, new Uint8Array([2]).buffer);
          first.stat.mtime = mtime;
        }
        return check(path, id);
      });
      f.update(['b.jpg', 'c.pdf'], action === 'Share');
      if (action === 'Share') {
        await f.settle();
        f.buttons()[0]!.handler();
        await f.settle();
      } else {
        plugin.openShareModalForRoot(noteRoot);
        await f.submit(action);
      }
      expect(refresh).toHaveBeenCalledOnce();
      expect(replace).toHaveBeenCalledOnce();
      expect(response).toHaveBeenCalledOnce();
    });

    it.each(['no image here', '`![[b.jpg]]`', '```\n![[b.jpg]]\n```', '%% ![[b.jpg]] %%'])(
      'rejects stale restored metadata on late enable with %s on disk', async (disk) => {
        const f = await linkedFixture(false, false, ['b.jpg'], 'late', false);
        vi.mocked(f.app.vault.read).mockResolvedValue(disk);
        plugin.openShareModalForRoot(noteRoot);
        await f.ready();
        const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
        await f.submit('Done');
        expect(f.grant).not.toHaveBeenCalled();
        expect(f.split).not.toHaveBeenCalled();
        expect(row).toBeFalsy();
      });

    it.each(['cost $5', 'closed `code`', '<!-- comment -->', '```\nexample\n```', '---\ntags: [picture]\n---', 'abc\nxyz'])(
      'offers a cached embed after restart following %s', async (prefix) => {
        const f = await linkedFixture(false, false, ['b.jpg'], 'late', false);
        const embed = cachedEmbed('b.jpg', prefix.split('\n').length, prefix.length + 1);
        vi.spyOn(plugin.app.metadataCache, 'getFileCache').mockReturnValue({ embeds: [embed] });
        vi.mocked(f.app.vault.read).mockResolvedValue(prefix + '\n' + embed.original + '\n');
        plugin.openShareModalForRoot(noteRoot);
        await f.ready();
        const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
        expect(row?.textContent).toBe('Media/b.jpg');
      });

    it.each(['```\nxyz\n![[b.jpg]]', '`![[b.jpg]]`'])('ignores code missing from the embed cache after restart (%s)', async (code) => {
      const f = await linkedFixture(false, false, ['c.pdf'], 'normal', false);
      vi.mocked(f.app.vault.read).mockResolvedValue('![[c.pdf]]\n' + code);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const list = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds')!;
      expect(list.find('akashic-share-embeds-title')?.textContent).toBe('Also share 1 file it uses');
      expect(list.find('akashic-share-embeds-file')?.textContent).toBe('Media/c.pdf');
    });

    it.each(['match', 'moved', 'wrong end', 'changed alias'])('checks both cached offsets and the original alias (%s)', async (mode) => {
      const f = await linkedFixture(false, false, ['b.jpg'], 'late', false);
      const embed = cachedEmbed('b.jpg', 1, 4, '![[b.jpg|200]]');
      if (mode === 'wrong end') embed.position.end.offset--;
      vi.spyOn(plugin.app.metadataCache, 'getFileCache').mockReturnValue({ embeds: [embed] });
      const prefix = mode === 'moved' ? 'abcd' : 'abc';
      const original = mode === 'changed alias' ? '![[b.jpg|300]]' : embed.original;
      vi.mocked(f.app.vault.read).mockResolvedValue(prefix + '\n' + original);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
      expect(!!row).toBe(mode === 'match');
    });

    it.each([true, false])('immediately resolves restored embeds from the renamed note (attached = %s)', async (attached) => {
      const f = await linkedFixture(true, false, ['b.jpg'], 'normal', attached);
      await f.app.vault.createFolder('Notes/New');
      await f.app.vault.createFolder('Media/New');
      const image = await f.app.vault.createBinary('Media/New/b.jpg', new Uint8Array([1]).buffer);
      f.files.push(image);
      f.committedBytes.set(image.path, 1);
      const path = 'Notes/New/Renamed.md';
      vi.spyOn(plugin.app.metadataCache, 'getFirstLinkpathDest').mockImplementation((_link, source) =>
        source === path ? image : f.files[1]!);
      await f.renameNote(path);
      plugin.openShareNote(folder, path);
      await flush();
      expect(f.app.vault.read).toHaveBeenCalledWith(f.note);
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
      expect(row?.textContent).toBe(image.path);
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('recognizes the restored node when the sync tree moves before the vault event', async () => {
      const f = await linkedFixture(true, false, ['b.jpg']);
      const old = f.note.path;
      await f.app.vault.rename(f.note, 'Notes/Renamed.md');
      f.identities.set(f.note.path, 'node:' + old);
      f.identities.set(old, null);
      f.app.vault.trigger('rename', f.note, old);
      plugin.openShareNote(folder, f.note.path);
      await flush();
      expect(f.app.vault.read).toHaveBeenCalledWith(f.note);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')?.textContent).toBe('Media/b.jpg');
    });

    it('rechecks each restored embed offset on disk after a rename', async () => {
      const f = await linkedFixture(true, false, ['b.jpg', 'c.pdf'], 'normal', false);
      vi.spyOn(plugin.app.metadataCache, 'getFileCache').mockReturnValue({
        embeds: [cachedEmbed('b.jpg', 0, 0), cachedEmbed('c.pdf', 1, '![[b.jpg]]\n'.length + 1)],
      });
      await f.renameNote('Notes/Renamed.md');
      plugin.openShareNote(folder, f.note.path);
      await flush();
      expect(f.app.vault.read).toHaveBeenCalledWith(f.note);
      await f.ready();
      const list = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds')!;
      expect(list.find('akashic-share-embeds-title')?.textContent).toBe('Also share 1 image it uses');
      expect(list.find('akashic-share-embeds-file')?.textContent).toBe('Media/b.jpg');
    });

    it.each(['edit before', 'edit after', 'different node'])('waits for changed on a restored rename with %s', async (mode) => {
      const f = await linkedFixture(true, false, ['b.jpg'], 'normal', mode !== 'edit before');
      const edit = () => {
        f.update(['c.pdf'], false, false);
        f.app.vault.trigger('modify', f.note);
      };
      if (mode === 'edit before') edit();
      await f.renameNote('Notes/Renamed.md');
      if (mode === 'edit after') edit();
      if (mode === 'different node') f.identities.set(f.note.path, 'replacement');
      f.resolved();
      plugin.openShareNote(folder, f.note.path);
      await flush();
      expect(f.app.vault.read).not.toHaveBeenCalled();
      f.indexed([mode === 'different node' ? 'b.jpg' : 'c.pdf']);
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
      expect(row?.textContent).toBe(mode === 'different node' ? 'Media/b.jpg' : 'Media/c.pdf');
    });

    it('keeps the verified index and edit baseline when a note is renamed without re-indexing', async () => {
      const f = await linkedFixture(true);
      f.update(['b.jpg'], false);
      const old = f.note.path;
      await f.app.vault.rename(f.note, 'Notes/Renamed.md');
      f.identities.set(f.note.path, 'node:' + old);
      f.app.vault.trigger('rename', f.note, old);
      plugin.openShareNote(folder, f.note.path);
      await flush();
      await f.settle(2_000);
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
      f.modal().close();
      f.change({ from: 0, insert: 'text' });
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(row?.textContent).toContain('Media/b.jpg');
    });

    it.each(['rename', 'move', 'resolution gap'])('retains an uploading file through a %s before the new path has an id', async (mode) => {
      const f = await linkedFixture();
      const file = f.files[1]!;
      const old = file.path;
      f.uploading.add(old);
      f.update(['b.jpg']);
      await f.settle();
      await f.app.vault.createFolder('Media/New');
      await f.app.vault.rename(file, mode === 'move' ? 'Media/New/b.jpg' : 'Media/a.jpg');
      f.identities.set(file.path, null);
      f.app.vault.trigger('rename', file, old);
      if (mode === 'resolution gap') f.unresolved.add('a.jpg');
      if (mode !== 'move') f.update(['a.jpg'], false);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.unresolved.clear();
      f.identities.set(file.path, 'node:' + old);
      f.committedBytes.set(file.path, 1);
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt(file.path);
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls[0]![1]).toBe('node:' + old);
    });

    it.each(['metadata refresh', 'replacement upload'])('refreshes selected Invite revisions after a %s', async (reason) => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg'], false);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      if (reason === 'metadata refresh') f.indexed(['b.jpg']);
      else {
        f.uploading.add('Media/b.jpg');
        await f.app.vault.modifyBinary(f.files[1]!, new Uint8Array([2]).buffer);
        await f.submit('Invite');
        expect(invite).not.toHaveBeenCalled();
        f.uploading.clear();
        f.committedBytes.set('Media/b.jpg', 2);
      }
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledOnce();
      expect(invite.mock.calls[0]![3]).toEqual([f.split.mock.calls[0]![2]]);
    });

    it('requires review of a different selected node on Invite retry', async () => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockRejectedValueOnce(new SyncApiError('network', 'offline'))
        .mockResolvedValue({} as never);
      f.update(['b.jpg'], false);
      plugin.openShareModalForRoot(noteRoot);
      await f.submit('Invite');
      f.identities.set('Media/b.jpg', 'different');
      f.indexed(['b.jpg']);
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledOnce();
      expect(f.split).toHaveBeenCalledOnce();
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledTimes(2);
      expect(f.split.mock.calls[1]![1]).toBe('different');
    });

    it('keeps the checked subset through partial adoption and another index', async () => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const links = ['IMG_00567.png', 'b.jpg', 'c.pdf'];
      f.update(links, false);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const first = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')!.children[0]!;
      Object.assign(first, { checked: false });
      first.click();
      f.identities.set('Media/c.pdf', null);
      await f.submit('Invite');
      expect(invite).not.toHaveBeenCalled();
      expect(f.split).not.toHaveBeenCalled();
      f.identities.clear();
      f.indexed(links);
      await f.submit('Invite');
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg', 'node:Media/c.pdf']);
      expect(invite).toHaveBeenCalledOnce();
    });

    it('does not pick up a newer committed file while refreshing Invite metadata', async () => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg'], false);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      f.indexed(['b.jpg']);
      const file = f.files[1]!;
      vi.mocked(f.app.vault.read).mockImplementationOnce(async () => {
        const { mtime } = file.stat;
        await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
        file.stat.mtime = mtime;
        f.committedBytes.set(file.path, 2);
        return f.document.getText('content').toString();
      });
      await f.submit('Invite');
      expect(f.split).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledOnce();
    });

    it('retries a transient saved-note read failure before the first batch', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.closeEditor();
      vi.mocked(f.app.vault.read).mockRejectedValueOnce(new Error('busy'));
      f.indexed(['b.jpg']);
      await flush();
      await f.settle(1_000);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.split).not.toHaveBeenCalled();
    });

    it.each(['persistent error', 'source replaced', 'signed out'])('bounds pre-batch saved-note reads after %s', async (reason) => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.closeEditor();
      const read = vi.mocked(f.app.vault.read).mockRejectedValue(new Error('busy'));
      f.indexed(['b.jpg']);
      await flush();
      if (reason === 'source replaced') f.identities.set(f.note.path, 'another');
      if (reason === 'signed out') await f.transition.setSyncState({ kind: 'signed_out' });
      for (const ms of [1_000, 2_000, 4_000, 60_000]) await f.settle(ms);
      expect(read).toHaveBeenCalledTimes(reason === 'persistent error' ? 4 : 1);
      expect(f.open).not.toHaveBeenCalled();
    });

    it.each(['file', 'transfer'])('parks a persistent mismatch until a relevant %s change', async (event) => {
      const transfers = vi.spyOn(SyncEngine.prototype, 'subscribeTransfers');
      const f = await linkedFixture();
      const file = f.files[1]!;
      const { mtime } = file.stat;
      await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
      file.stat.mtime = mtime;
      const reads = vi.spyOn(f.app.vault, 'readBinary');
      f.update(['b.jpg']);
      await f.settle();
      expect(reads).toHaveBeenCalledOnce();
      await f.settle(43_200_000);
      reads.mockClear();
      for (let i = 0; i < 10; i++) {
        f.resolved();
        f.committed();
        f.app.vault.trigger('modify', f.files[2]!);
        await f.settle();
      }
      expect(reads).not.toHaveBeenCalled();
      expect(f.open).not.toHaveBeenCalled();
      if (event === 'file') await f.app.vault.modifyBinary(file, new Uint8Array([1]).buffer);
      else {
        f.committedBytes.set(file.path, 2);
        for (const [notify] of transfers.mock.calls) notify();
      }
      await f.settle();
      expect(reads).toHaveBeenCalledOnce();
      expect(f.open).toHaveBeenCalledOnce();
    });

    it.each([false, true])('pins an uploading primary until Invite (replaced = %s)', async (replaced) => {
      const f = await linkedFixture();
      const file = f.files[1]!;
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.uploading.add(file.path);
      plugin.openShareTarget({ rootId: media, rel: file.name, name: file.name, kind: 'file' });
      await f.ready();
      if (replaced) f.identities.set(file.path, 'different');
      f.uploading.clear();
      await f.submit('Invite');
      expect(f.split).toHaveBeenCalledTimes(replaced ? 0 : 1);
      expect(invite).toHaveBeenCalledTimes(replaced ? 0 : 1);
    });

    it('resumes a waiting offer after the live text returns to the indexed text', async () => {
      const f = await linkedFixture();
      f.uploading.add('Media/b.jpg');
      f.update(['b.jpg']);
      await f.settle();
      f.change({ from: 0, insert: 'x' });
      f.change({ from: 0, to: 1 });
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it.each(['modify', 'rename', 'create'] as const)('waits for this note to be indexed after %s', async (event) => {
      const f = await linkedFixture(false, false, ['b.jpg']);
      if (event === 'modify') f.indexed(['b.jpg']);
      const other = await f.app.vault.create('Other.md', '');
      f.app.vault.trigger(event, f.note, 'Notes/Old.md');
      f.update(['c.pdf'], false, false);
      vi.mocked(f.app.vault.read).mockResolvedValue(f.document.getText('content').toString());
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      f.stale('', [], other);
      f.resolved();
      await flush();
      const content = f.modal().contentEl as unknown as FakeEl;
      expect(content.find('akashic-share-email')).toBeFalsy();
      expect(f.people).toHaveBeenCalledOnce();
      f.indexed(['c.pdf']);
      await f.ready();
      expect(content.find('akashic-share-embeds-file')?.textContent).toContain('c.pdf');
    });

    it('ignores a startup resolution batch that does not yet include this note', async () => {
      const f = await linkedFixture(false, false, ['b.jpg'], 'indexing');
      f.resolved(false);
      f.update(['c.pdf'], false, false);
      vi.mocked(f.app.vault.read).mockResolvedValue(f.document.getText('content').toString());
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      const content = f.modal().contentEl as unknown as FakeEl;
      expect(content.find('akashic-share-email')).toBeFalsy();
      f.indexed(['c.pdf']);
      await f.ready();
      expect(content.find('akashic-share-embeds-file')?.textContent).toContain('c.pdf');
    });

    it('cancels the index wait on close without reading the note', async () => {
      const f = await linkedFixture(false, false, ['b.jpg']);
      f.app.vault.trigger('modify', f.note);
      const timers = f.clock.timers.size;
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      expect(f.clock.timers.size).toBe(timers + 1);
      f.modal().close();
      expect(f.clock.timers.size).toBe(timers);
      f.indexed(['b.jpg']);
      await flush();
      expect(f.app.vault.read).not.toHaveBeenCalled();
    });

    it('invalidates the restored index if the note changes during the first read', async () => {
      const f = await linkedFixture(false, false, ['b.jpg']);
      f.closeEditor();
      const disk = deferred<string>();
      const read = vi.mocked(f.app.vault.read).mockReturnValueOnce(disk.promise);
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      expect(read).toHaveBeenCalledOnce();
      f.app.vault.trigger('modify', f.note);
      const fenced = '```\n![[b.jpg]]\n```\n';
      read.mockResolvedValue(fenced);
      disk.resolve(fenced);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')).toBeFalsy();
      expect(f.people).toHaveBeenCalledOnce();
    });

    it.each(['timeout', 'obsolete index'])('refuses a cached embed inside same-length fences after restart (%s)', async (reason) => {
      const f = await linkedFixture(false, false, ['b.jpg']);
      f.closeEditor();
      f.app.vault.trigger('modify', f.note);
      vi.mocked(f.app.vault.read).mockResolvedValue('```\n![[b.jpg]]\n```\n');
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      if (reason === 'timeout') await f.settle(5_000);
      else f.stale('abc\n![[b.jpg]]\nxyz\n', ['b.jpg']);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')).toBeFalsy();
      await f.submit('Done');
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('checks the saved text again before granting cached companions after restart', async () => {
      const f = await linkedFixture(false, false, ['b.jpg']);
      f.closeEditor();
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')).toBeTruthy();
      vi.mocked(f.app.vault.read).mockResolvedValue('```\n![[b.jpg]]\n```\n');
      await f.submit('Done');
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it.each(['normal', 'late', 'indexing'] as const)('prompts only for new links after restart (%s)', async (startup) => {
      const f = await linkedFixture(false, false, ['b.jpg'], startup);
      if (startup === 'indexing') f.resolved();
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/c.pdf');
    });

    it('distinguishes namesakes and reconfirms an expanded selection', async () => {
      const f = await linkedFixture();
      f.files.push(await f.app.vault.createBinary('Notes/b.jpg', new Uint8Array([1]).buffer));
      f.committedBytes.set('Notes/b.jpg', 1);
      f.update(['Media/b.jpg']);
      await f.settle();
      f.update(['Media/b.jpg', 'Notes/b.jpg']);
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.open).toHaveBeenCalledTimes(2);
      f.expectPrompt('Media/b.jpg', 'Notes/b.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg', 'node:Notes/b.jpg']);
    });

    it('reconfirms the survivor when a destination is replaced without another note edit', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      f.identities.set('Media/b.jpg', 'replacement');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      f.expectPrompt('Media/c.pdf');
    });

    it('reconfirms when another attachment finishes uploading with the prompt open', async () => {
      const f = await linkedFixture();
      f.uploading.add('Media/c.pdf');
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      await f.settle(5_000);
      f.expectPrompt('Media/b.jpg');
      f.uploading.clear();
      f.committed();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      await f.settle(0);
      f.expectPrompt('Media/b.jpg', 'Media/c.pdf');
    });

    it('menu Share follows the original node after a rename and replacement at the old path', async () => {
      const f = await linkedFixture(true);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const share = f.menuShare();
      const old = f.note.path;
      await f.app.vault.rename(f.note, 'Notes/Public.md');
      f.app.vault.trigger('rename', f.note, old);
      await f.app.vault.create(old, '');
      f.identities.set(f.note.path, 'node:' + old);
      f.identities.set(old, 'replacement');
      f.indexed([]);
      share();
      expect(f.modal().titleEl.textContent).toBe('Share “Public”');
      await f.submit('Invite');
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:' + old]);
      expect(invite).toHaveBeenCalledExactlyOnceWith(f.split.mock.calls[0]![2], 'other@example.com', 'editor', [], expect.any(Object));
    });

    it.each(['deleted', 'replaced file', 'different node', 'untracked'])('ignores stale menu Share (%s)', async (reason) => {
      const f = await linkedFixture(true);
      const share = f.menuShare();
      const path = f.note.path;
      if (reason === 'deleted' || reason === 'replaced file') await f.app.vault.delete(f.note);
      if (reason === 'replaced file') await f.app.vault.create(path, '');
      if (reason === 'different node') f.identities.set(path, 'replacement');
      if (reason === 'untracked') f.identities.set(path, null);
      share();
      await flush();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.people).not.toHaveBeenCalled();
    });

    it.each(['note', 'folder', 'file'])('pins the primary %s before the people request returns', async (kind) => {
      const f = await linkedFixture(true);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const primary = kind === 'note' ? f.note : kind === 'file' ? f.files[0]! : await f.app.vault.createFolder('Notes/Labs');
      plugin.openShareTarget({ rootId: folder, rel: primary.name, name: primary.name, kind: kind === 'folder' ? 'folder' : 'file' });
      f.identities.set(primary.path, 'replacement');
      await flush();
      await f.submit('Invite');
      expect(f.split).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
    });

    it('never reuses a failed invitation split for a replacement folder', async () => {
      const f = await linkedFixture(true);
      await f.app.vault.createFolder('Notes/Labs');
      const target = { rootId: folder, rel: 'Labs', name: 'Labs', kind: 'folder' as const };
      vi.spyOn(SyncApi.prototype, 'invite').mockRejectedValue(new SyncApiError('network', 'offline'));
      for (const node of ['first', 'second']) {
        f.identities.set('Notes/Labs', node);
        plugin.openShareTarget(target);
        await flush();
        await f.submit('Invite');
        f.modal().close();
      }
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['first', 'second']);
      expect(f.split.mock.calls[1]![2]).not.toBe(f.split.mock.calls[0]![2]);
    });

    it.each([true, false])('checks a binary root top without splitting it (committed = %s)', async (committed) => {
      const f = await linkedFixture();
      const file = f.files[2]!;
      const id = '9'.repeat(32);
      f.records.unshift({ ...f.records.at(-1)!, rootId: id, name: file.name, path: file.path, kind: 'file' });
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      if (!committed) await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
      plugin.openShareModalForRoot(id);
      await f.submit('Invite');
      expect(f.split).not.toHaveBeenCalled();
      expect(invite).toHaveBeenCalledTimes(committed ? 1 : 0);
      if (committed) expect(invite).toHaveBeenCalledWith(id, 'other@example.com', 'editor', [], expect.any(Object));
    });

    it.each(['blocked', 'revised before click', 'revised after split'])('checks direct binary invites when %s', async (stage) => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const file = f.files[2]!;
      const replace = async () => {
        const { mtime } = file.stat;
        await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
        file.stat.mtime = mtime;
        if (stage !== 'blocked') f.committedBytes.set(file.path, 2);
      };
      if (stage === 'blocked') await replace();
      plugin.openShareTarget({ rootId: media, rel: file.name, name: file.name, kind: 'file' });
      await flush();
      if (stage === 'revised before click') await replace();
      if (stage === 'revised after split') {
        const split = f.split.getMockImplementation()!;
        f.split.mockImplementationOnce(async (...args) => { await replace(); return split(...args); });
      }
      await f.submit('Invite');
      expect(f.split).toHaveBeenCalledTimes(stage === 'revised after split' ? 1 : 0);
      expect(invite).not.toHaveBeenCalled();
    });

    it.each(['split', 'invite'])('rechecks primary binary bytes on a %s auth retry', async (stage) => {
      const f = await linkedFixture();
      const file = f.files[2]!;
      if (stage === 'split') f.split.mockRestore();
      const response = vi.mocked(requestUrl);
      response.mockResolvedValue({ status: 401, headers: {}, text: '' } as never);
      vi.spyOn(plugin.sessions, 'getAccessToken').mockResolvedValue('expired');
      const token = deferred<string>();
      const refresh = vi.spyOn(plugin.sessions, 'onUnauthorized').mockReturnValue(token.promise);
      plugin.openShareTarget({ rootId: media, rel: file.name, name: file.name, kind: 'file' });
      await flush();
      await f.submit('Invite', true);
      expect(refresh).toHaveBeenCalledOnce();
      const { mtime } = file.stat;
      await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
      file.stat.mtime = mtime;
      token.resolve('fresh');
      await flush();
      expect(response).toHaveBeenCalledOnce();
    });

    it('expires unresolved links independently and backs off failing reads without repeated notices', async () => {
      const f = await linkedFixture();
      f.unresolved.add('b.jpg');
      f.update(['b.jpg', 'missing.jpg']);
      await f.settle();
      f.unresolved.clear();
      const reads = vi.spyOn(f.app.vault, 'readBinary').mockRejectedValue(new Error('read failed'));
      f.resolved();
      await f.settle(0);
      expect(reads).toHaveBeenCalledOnce();
      for (let i = 0; i < 3; i++) { f.committed(); await f.settle(0); }
      expect(reads).toHaveBeenCalledOnce();
      await f.settle(1_000);
      expect(reads).toHaveBeenCalledTimes(2);
      await f.settle(30_000);
      const count = reads.mock.calls.length;
      for (let i = 0; i < 8; i++) await f.settle(0);
      expect(reads).toHaveBeenCalledTimes(count);
      expect((Notice as unknown as { messages: string[] }).messages.length).toBeLessThanOrEqual(1);
      reads.mockRestore();
      await f.settle(4_000);
      f.expectPrompt('Media/b.jpg');
    });

    it.each(['success', 'lost response'])('retains the selected image through placement before lead adoption (%s)', async (result) => {
      const f = await linkedFixture(true);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg'], false);
      const split = f.split.getMockImplementation()!;
      f.split.mockImplementationOnce(async (...args) => {
        const root = await split(...args);
        f.records.unshift({ ...f.records[0]!, rootId: root.id, kind: 'file', name: f.note.name, path: f.note.path,
          mount: { parentRootId: folder, mountNodeId: 'mount' } });
        f.identities.set(f.note.path, null);
        if (result === 'lost response') throw new SyncApiError('network', 'offline');
        return root;
      });
      plugin.openShareNote(folder, f.note.path);
      await flush();
      await f.submit('Invite');
      expect(invite).not.toHaveBeenCalled();
      f.identities.clear();
      await f.submit('Invite');
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:' + f.note.path, 'node:Media/b.jpg']);
      expect(invite).toHaveBeenCalledExactlyOnceWith(f.split.mock.calls[0]![2], 'other@example.com', 'editor',
        [f.split.mock.calls[1]![2]], expect.any(Object));
    });

    it.each(['Done', 'Invite', 'Share'])('checks the closed note again at %s even with the same mtime', async (action) => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg'], action === 'Share', true, ['abc', '![[b.jpg]]', 'xyz']);
      f.closeEditor();
      if (action === 'Share') await f.settle();
      else {
        plugin.openShareModalForRoot(noteRoot);
        await f.ready();
        expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')).toBeTruthy();
      }
      vi.mocked(f.app.vault.read).mockResolvedValue('```\n![[b.jpg]]\n```\n');
      if (action === 'Share') {
        f.buttons()[0]!.handler();
        await f.settle();
      } else await f.submit(action);
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
    });

    it('does not offer an embed now inside same-length code fences with a stale index', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], false, true, ['abc', '![[b.jpg]]', 'xyz']);
      const changed = '```';
      f.change([{ from: 0, to: 3, insert: changed }, { from: 15, to: 18, insert: changed }], false);
      vi.mocked(f.app.vault.read).mockResolvedValue(f.document.getText('content').toString());
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file');
      await f.submit('Done');
      expect(f.grant).not.toHaveBeenCalled();
      expect(row).toBeFalsy();
    });

    it('retries a failed note read with backoff without notification spam', async () => {
      const f = await linkedFixture();
      const read = vi.mocked(f.app.vault.read);
      read.mockRejectedValueOnce(new Error('failed read'));
      f.update(['b.jpg']);
      await f.settle();
      for (let i = 0; i < 3; i++) { f.resolved(); await f.settle(0); }
      expect(read).toHaveBeenCalledOnce();
      await f.settle(1_000);
      expect(f.open).toHaveBeenCalledOnce();
    });

    it('wakes on upload completion when a people retry found no committed files', async () => {
      const f = await linkedFixture();
      f.people.mockRejectedValueOnce(new SyncApiError('rate_limited', 'busy'));
      f.update(['b.jpg']);
      await f.settle();
      f.uploading.add('Media/b.jpg');
      await f.settle(1_000);
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
    });

    it.each(['attachment', 'source'])('isolates a terminal %s access failure', async (which) => {
      const f = await linkedFixture();
      const people = f.people.getMockImplementation()!;
      f.people.mockImplementation(async (id) => {
        if (id === (which === 'source' ? noteRoot : media)) throw new SyncApiError('not_found', 'gone');
        return people(id);
      });
      f.update(['b.jpg', 'IMG_00567.png']);
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(which === 'source' ? 0 : 1);
      if (which === 'source') return;
      f.expectPrompt('Notes/IMG_00567.png');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Notes/IMG_00567.png']);
    });

    it('follows a verified rename of an uploading attachment', async () => {
      const f = await linkedFixture();
      const file = f.files[1]!;
      f.uploading.add(file.path);
      f.update(['b.jpg']);
      await f.settle();
      const original = 'node:' + file.path;
      await f.app.vault.rename(file, 'Media/a.jpg');
      f.identities.set(file.path, original);
      f.uploading.add(file.path);
      f.update(['a.jpg'], false);
      await f.settle();
      f.committedBytes.set(file.path, 1);
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/a.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls[0]![1]).toBe(original);
    });

    it.each(['before binding', 'before attach', 'during handover', 'disk only'])('handles a paste ingested through disk %s', async (stage) => {
      const f = await linkedFixture(true);
      const { editorSync } = plugin as unknown as { editorSync: { unboundEdit?(path: string, text: string): void } };
      const id = 'node:' + f.note.path;
      const text = '![[b.jpg]]';
      if (stage === 'during handover') f.identities.set(f.note.path, null);
      if (stage !== 'disk only') editorSync.unboundEdit?.(f.note.path, text);
      if (stage === 'during handover') {
        f.identities.clear();
        f.records.unshift({ ...f.records[0]!, rootId: noteRoot, kind: 'file', path: f.note.path, name: f.note.name,
          mount: { parentRootId: folder, mountNodeId: 'mount' } });
        f.access.set(noteRoot, [owner, sam]);
      }
      vi.mocked(f.app.vault.read).mockResolvedValue(text);
      if (stage === 'before attach') {
        f.closeEditor();
        f.stale(text, ['b.jpg']);
        await flush();
      }
      const doc = new Y.Doc();
      vi.spyOn(plugin.syncEngine!, 'ydoc').mockReturnValue(doc);
      (plugin.syncEngine as unknown as { onNoteDocument(path: string, id: string, doc: Y.Doc): void })
        .onNoteDocument(f.note.path, id, doc);
      const disk = new Y.Doc();
      disk.getText('content').insert(0, text);
      if (stage === 'before binding') f.stale(text, ['b.jpg']);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(disk), stage === 'during handover' ? 'editor' : 'disk');
      if (stage !== 'before binding' && stage !== 'before attach') f.stale(text, ['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(stage === 'disk only' ? 0 : 1);
      expect(f.grant).not.toHaveBeenCalled();
      doc.destroy();
      disk.destroy();
    });

    it('recognizes editor-owned redo after indexing an empty undo', async () => {
      const f = await linkedFixture();
      const history = new Y.UndoManager(f.document.getText('content'), { trackedOrigins: new Set([f.view]) });
      f.update(['b.jpg'], true, false);
      history.undo();
      f.indexed([]);
      history.redo();
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      history.destroy();
    });

    it('stops checking the note when the dialog closes during companion discovery', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], false);
      const pending = deferred<Awaited<ReturnType<SyncApi['people']>>>();
      f.people.mockResolvedValueOnce({ people: [owner], invitations: [] }).mockReturnValueOnce(pending.promise);
      plugin.openShareModalForRoot(noteRoot);
      await vi.waitFor(() => expect(f.people).toHaveBeenCalledTimes(2));
      f.modal().close();
      vi.mocked(f.app.vault.read).mockClear();
      pending.resolve({ people: [owner], invitations: [] });
      await flush();
      expect(f.app.vault.read).not.toHaveBeenCalled();
      expect(f.people).toHaveBeenCalledTimes(2);
    });

    it.each(['close', 'sign out', 'dispose'])('skips companion discovery after %s while people are loading', async (reason) => {
      const f = await linkedFixture();
      f.update(['b.jpg'], false);
      const pending = deferred<Awaited<ReturnType<SyncApi['people']>>>();
      f.people.mockReturnValueOnce(pending.promise);
      plugin.openShareModalForRoot(noteRoot);
      if (reason === 'close') f.modal().close();
      else if (reason === 'sign out') await f.transition.setSyncState({ kind: 'signed_out' });
      else plugin.onunload();
      vi.mocked(f.app.vault.read).mockClear();
      pending.resolve({ people: [owner], invitations: [] });
      await flush();
      expect(f.app.vault.read).not.toHaveBeenCalled();
    });

    it.each([
      ['Share', 'token', 'removed embed'], ['Share', 'refresh', 'uncommitted bytes'],
      ['Share', 'token', 'new revision'], ['Done', 'token', 'removed embed'],
      ['Invite', 'refresh', 'removed embed'], ['Invite', 'token', 'uncommitted bytes'],
      ['Split', 'refresh', 'removed embed'], ['Done split', 'token', 'removed embed'],
    ])('revalidates %s after waiting for %s with %s', async (action, wait, change) => {
      const f = await linkedFixture();
      if (action === 'Split' || action === 'Done split') f.split.mockRestore();
      else if (action !== 'Invite') f.grant.mockRestore();
      const response = requestUrl as unknown as import('vitest').Mock;
      response.mockResolvedValue({ status: 204, text: '' });
      const token = deferred<string>();
      const refresh = wait === 'refresh';
      if (refresh) response.mockResolvedValueOnce({ status: 401, text: '' });
      const acquire = vi.spyOn(plugin.sessions, 'getAccessToken').mockReturnValue(
        refresh ? Promise.resolve('expired') : token.promise);
      const renew = vi.spyOn(plugin.sessions, 'onUnauthorized').mockReturnValue(token.promise);
      const prompt = action === 'Share' || action === 'Split';
      f.update(['b.jpg'], prompt);
      if (prompt) {
        await f.settle();
        f.buttons()[0]!.handler();
        await flush();
      } else {
        plugin.openShareModalForRoot(noteRoot);
        await flush();
        await f.submit(action === 'Done split' ? 'Done' : action, true);
      }
      expect(refresh ? renew : acquire).toHaveBeenCalledOnce();
      if (change === 'removed embed') f.update([], false, false);
      else {
        const file = f.files[1]!;
        const { mtime } = file.stat;
        await f.app.vault.modifyBinary(file, new Uint8Array([2]).buffer);
        file.stat.mtime = mtime;
        if (change === 'new revision') f.committedBytes.set(file.path, 2);
      }
      token.resolve('fresh');
      await f.settle();
      expect(response).toHaveBeenCalledTimes(refresh ? 1 : 0);
    });

    it('rejects an unindexed removal already on disk when Share opens', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], false);
      f.change({ from: 0, to: '![[b.jpg]]'.length }, false);
      vi.mocked(f.app.vault.read).mockResolvedValue('\n');
      vi.spyOn(plugin.app.metadataCache, 'getFileCache').mockReturnValue({
        embeds: [{ link: 'b.jpg', original: '![[b.jpg]]', position: {
          start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: 10, offset: 10 },
        } }],
      });
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      await f.submit('Done');
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it.each(['Done', 'Invite'])('blocks Share %s if the first local file changes during the last hash', async (action) => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg', 'c.pdf'], false);
      plugin.openShareModalForRoot(noteRoot);
      await flush();
      const engine = plugin.syncEngine!;
      const check = engine.fileContentCommitted.bind(engine);
      const replace = vi.spyOn(f.app.vault, 'modifyBinary');
      vi.spyOn(engine, 'fileContentCommitted').mockImplementation(async (path, id) => {
        if (path === 'Media/c.pdf' && f.split.mock.calls.length === 2) {
          const { mtime } = f.files[1]!.stat;
          await f.app.vault.modifyBinary(f.files[1]!, new Uint8Array([2]).buffer);
          f.files[1]!.stat.mtime = mtime;
        }
        return check(path, id);
      });
      await f.submit(action);
      expect(replace).toHaveBeenCalledOnce();
      expect(f.grant).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
    });

    it.each(['re-index', 'collaborator edit'])('retains an open offer across a %s', async (event) => {
      const f = await linkedFixture();
      f.update(['b.jpg']);
      await f.settle();
      if (event === 'collaborator edit') f.change({ from: 0, insert: 'hello' }, false);
      f.indexed(['b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it.each(['lost split response', 'failed invitation'])('reconciles a late mount after a %s', async (failure) => {
      const f = await linkedFixture(true);
      f.update(['b.jpg'], false);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const offline = new SyncApiError('network', 'offline');
      if (failure === 'lost split response') f.split.mockRejectedValueOnce(offline);
      else invite.mockRejectedValueOnce(offline);
      plugin.openShareNote(folder, f.note.path);
      await flush();
      await f.submit('Invite');
      const nested = f.split.mock.calls[0]![2];
      const attempts = invite.mock.calls.length;
      // The modal has reloaded a parent-root candidate before the feed catches up.
      f.records.unshift({ ...f.records[0]!, rootId: nested, kind: 'file', name: f.note.name, path: f.note.path,
        mount: { parentRootId: folder, mountNodeId: 'mount' } });
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledTimes(attempts + 1);
      expect(invite.mock.calls.at(-1)![0]).toBe(nested);
      expect(f.split.mock.calls.filter(([, node]) => node === 'node:' + f.note.path)).toHaveLength(1);
    });

    it('retains the split intent when local validation fails before a late mount', async () => {
      const f = await linkedFixture(true);
      f.update(['b.jpg'], false);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.split.mockRejectedValueOnce(new SyncApiError('network', 'offline'));
      plugin.openShareNote(folder, f.note.path);
      await flush();
      await f.submit('Invite');
      const nested = f.split.mock.calls[0]![2];
      f.identities.set(f.note.path, null);
      await f.submit('Invite');
      expect(invite).not.toHaveBeenCalled();
      f.identities.clear();
      f.records.unshift({ ...f.records[0]!, rootId: nested, kind: 'file', name: f.note.name, path: f.note.path,
        mount: { parentRootId: folder, mountNodeId: 'mount' } });
      await f.submit('Invite');
      expect(invite).toHaveBeenCalledOnce();
      expect(invite.mock.calls[0]![0]).toBe(nested);
    });

    it.each(['original', 'different node', 'different root'])('checks the %s after attachment adoption', async (which) => {
      const f = await linkedFixture();
      const file = f.files[1]!;
      const split = f.split.getMockImplementation()!;
      f.split.mockImplementationOnce(async (...args) => {
        const root = await split(...args);
        f.identities.set(file.path, null);
        f.records.unshift({ ...f.records.at(-1)!, rootId: which === 'different root' ? 'other' : root.id,
          path: file.path, name: file.name, kind: 'file', mount: { parentRootId: media, mountNodeId: 'mount' } });
        return root;
      });
      f.update(['b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      f.committed();
      await f.settle();
      expect(f.grant).not.toHaveBeenCalled();
      f.identities.clear();
      if (which === 'different node') f.identities.set(file.path, 'replacement');
      f.committed();
      await f.settle();
      if (which === 'original') {
        expect(f.open).toHaveBeenCalledTimes(2);
        f.buttons()[0]!.handler();
        await f.settle();
        expect(f.grant.mock.calls[0]?.slice(0, 2)).toEqual([noteRoot, [f.split.mock.calls[0]![2]]]);
      } else expect(f.open).toHaveBeenCalledOnce();
      expect(f.split).toHaveBeenCalledOnce();
    });

    it('evaluates a local edit on a nonempty note against the first available index', async () => {
      const f = await linkedFixture(false, false, ['old.md'], 'indexing');
      f.update(['b.jpg', 'old.md']);
      await f.settle();
      await f.settle(5_000);
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('does not delay a paste for a permanently ineligible file', async () => {
      const f = await linkedFixture();
      f.identities.set('Media/c.pdf', null);
      vi.spyOn(plugin.syncEngine!, 'badgeFor').mockImplementation((path) =>
        path === 'Media/c.pdf' ? { badge: 'too-large', detail: 'Too large' } : null);
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      f.expectPrompt('Media/b.jpg');
    });

    it('waits for an untracked member of one paste to receive its node id', async () => {
      const f = await linkedFixture();
      f.identities.set('Media/c.pdf', null);
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.identities.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg', 'Media/c.pdf');
    });

    it('retires an unresolved batch and stops reading its note on global notifications', async () => {
      const f = await linkedFixture();
      const lookup = vi.spyOn(plugin.app.metadataCache, 'getFirstLinkpathDest');
      f.update(['missing.jpg']);
      await f.settle();
      for (const ms of [1_000, 2_000, 4_000, 60_000, 43_200_000]) await f.settle(ms);
      vi.mocked(f.app.vault.read).mockClear();
      lookup.mockClear();
      f.resolved();
      f.committed();
      await f.settle();
      expect(f.app.vault.read).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });

    it('waits for the quota-blocked replacement before sharing', async () => {
      const f = await linkedFixture();
      const path = 'Media/c.pdf';
      await f.app.vault.modifyBinary(f.files[2]!, new Uint8Array([2]).buffer);
      const badge = vi.spyOn(plugin.syncEngine!, 'badgeFor').mockImplementation((value) =>
        value === path ? { badge: 'waiting-for-storage', detail: 'Waiting for storage' } : null);
      f.update(['c.pdf']);
      await f.settle();
      await f.settle(10_000);
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      expect(f.open).not.toHaveBeenCalled();
      badge.mockReturnValue(null);
      f.committedBytes.set(path, 2);
      f.committed();
      await f.settle();
      f.expectPrompt('Media/c.pdf');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/c.pdf']);
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, [f.split.mock.calls[0]![2]], expect.any(Object));
    });

    it.each(['prompt', 'split'] as const)('rechecks the local bytes after a delayed %s', async (stage) => {
      const f = await linkedFixture();
      const split = f.split.getMockImplementation()!;
      const replace = () => f.app.vault.modifyBinary(f.files[1]!, new Uint8Array([2]).buffer);
      if (stage === 'split') f.split.mockImplementationOnce(async (...args) => {
        await replace();
        return split(...args);
      });
      f.update(['b.jpg']);
      await f.settle();
      if (stage === 'prompt') await replace();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).toHaveBeenCalledTimes(stage === 'prompt' ? 0 : 1);
      expect(f.grant).not.toHaveBeenCalled();
      f.committedBytes.set('Media/b.jpg', 2);
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, [f.split.mock.calls[0]![2]], expect.any(Object));
    });

    it('refuses the whole grant if the first file changes while verifying the last', async () => {
      const f = await linkedFixture();
      const engine = plugin.syncEngine!;
      const check = engine.fileContentCommitted.bind(engine);
      vi.spyOn(engine, 'fileContentCommitted').mockImplementation(async (path, id) => {
        if (path === 'Media/c.pdf' && f.split.mock.calls.length === 2 && f.committedBytes.get('Media/b.jpg') === 1) {
          const { mtime } = f.files[1]!.stat;
          await f.app.vault.modifyBinary(f.files[1]!, new Uint8Array([2]).buffer);
          f.files[1]!.stat.mtime = mtime;
        }
        return check(path, id);
      });
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).toHaveBeenCalledTimes(2);
      expect(f.grant).not.toHaveBeenCalled();
      f.committedBytes.set('Media/b.jpg', 2);
      f.committed();
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, f.split.mock.calls.slice(0, 2).map((call) => call[2]), expect.any(Object));
    });

    it('ignores an obsolete index after the document has closed', async () => {
      const f = await linkedFixture();
      f.update([]);
      f.closeEditor();
      f.stale('![[b.jpg]]', ['b.jpg']);
      await flush();
      await f.settle();
      expect(f.people).not.toHaveBeenCalled();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('preserves the offer but requires consent for a save no live document can attest to', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.closeEditor();
      f.indexed(['b.jpg']);
      await flush();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.open).toHaveBeenCalledOnce();
    });

    it('requires consent when the indexed destination is temporarily unresolved', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.unresolved.add('b.jpg');
      f.indexed(['b.jpg']);
      f.unresolved.clear();
      f.resolved();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.open).toHaveBeenCalledOnce();
    });

    it('leaves collaborator-only additions for Share and prompts only for the next local addition', async () => {
      const f = await linkedFixture();
      f.update(['c.pdf'], false);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.people).not.toHaveBeenCalled();
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')!.textContent).toContain('c.pdf');
      f.modal().close();
      f.update(['c.pdf', 'b.jpg']);
      await f.settle();
      f.expectPrompt('Media/b.jpg');
      expect(f.split).not.toHaveBeenCalled();
    });

    it('does not share an indexed embed wrapped in backticks before the debounce', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg']);
      f.change([{ from: 0, insert: '`' }, { from: 10, insert: '`' }]);
      await f.settle();
      f.indexed([]);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('keeps an upload-dependent offer after switching editors', async () => {
      const f = await linkedFixture();
      f.uploading.add('Media/b.jpg');
      f.update(['b.jpg']);
      await f.settle();
      f.closeEditor();
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
    });

    it('ignores an obsolete save while waiting for the latest metadata and upload', async () => {
      const f = await linkedFixture();
      f.uploading.add('Media/b.jpg');
      f.update(['b.jpg']);
      await f.settle();
      f.change({ from: 0, insert: 'x' });
      f.change({ from: 0, insert: 'y' });
      f.stale('x![[b.jpg]]\n');
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
    });

    it.each(['code sample', 'page fragment', 'second leaf'])('keeps the real embed across a %s', async (edit) => {
      const f = await linkedFixture();
      const name = edit === 'page fragment' ? 'c.pdf' : 'b.jpg';
      f.uploading.add('Media/' + name);
      if (edit === 'code sample') {
        f.change({ from: 0, insert: '`![[b.jpg]]`' });
        f.indexed([]);
        f.change({ from: 0, insert: '![[b.jpg]]\n' });
      } else {
        f.update([name]);
        await f.settle();
        if (edit === 'second leaf') f.resizeInMirror();
        else f.change({ from: '![[c.pdf'.length, insert: '#page=2' });
      }
      f.indexed([edit === 'page fragment' ? 'c.pdf#page=2' : name]);
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt(`Media/${name}`);
    });

    it('prompts for a local paste with an unrelated collaborator change in the same window', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.change({ from: 0, insert: 'x' }, false);
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
    });

    it('never shares from a manager’s untracked rescue note inside an active placement', async () => {
      const f = await linkedFixture(true, true);
      f.records[0]!.role = 'manager';
      f.records[1]!.role = 'manager';
      const managers = [{ ...owner, role: 'manager' as const }, { ...lee, role: 'owner' as const }];
      f.access.set(folder, [...managers, sam]);
      f.access.set(media, managers);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      expect(f.people).not.toHaveBeenCalled();
    });

    it('invalidates an offer when the source note changes node inside the same folder', async () => {
      const f = await linkedFixture(true);
      f.update(['b.jpg']);
      await f.settle();
      f.identities.set(f.note.path, 'another-note');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it.each(['before indexing', 'during upload', 'at the same path'])(
      'never follows a bare embed to a replacement %s', async (when) => {
        const f = await linkedFixture();
        f.uploading.add('Media/c.pdf');
        f.update(['b.jpg', 'c.pdf'], true, when !== 'before indexing');
        await f.settle();
        expect(f.split).not.toHaveBeenCalled();
        if (when === 'at the same path') f.identities.set('Media/b.jpg', 'replacement');
        else f.files.unshift(await f.app.vault.createBinary('Notes/b.jpg', new Uint8Array([2]).buffer));
        if (when === 'before indexing') f.update(['b.jpg', 'c.pdf'], false);
        f.uploading.clear();
        f.committed();
        await f.settle();
        f.buttons()[0]!.handler();
        await f.settle();
        expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/c.pdf']);
        expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, [f.split.mock.calls[0]![2]], expect.any(Object));
      });

    it.each(['unresolved', 'untracked'])('requires a prompt for an initially %s destination', async (reason) => {
      const f = await linkedFixture();
      if (reason === 'unresolved') f.unresolved.add('b.jpg');
      else f.identities.set('Media/b.jpg', null);
      f.update(['b.jpg']);
      f.unresolved.clear();
      f.identities.clear();
      f.resolved();
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.open).toHaveBeenCalledOnce();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it.each(['busy file', 'later file'])('refuses a replacement of the %s during split_busy', async (which) => {
      const f = await linkedFixture();
      f.split.mockRejectedValueOnce(new SyncApiError('split_busy', 'busy'));
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).toHaveBeenCalledOnce();
      f.identities.set(which === 'busy file' ? 'Media/b.jpg' : 'Media/c.pdf', 'replacement');
      await f.settle();
      await f.settle();
      // Changing either file invalidates the selection before even replaying the busy split.
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
      expect(f.grant).not.toHaveBeenCalled();
    });

    it.each(['lost response', 'companion', 'invite', 'replaced note', 'unticked file'])('checks the mounted note on retry after %s', async (failure) => {
      const f = await linkedFixture(true);
      f.update(['b.jpg'], false);
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      const split = f.split.getMockImplementation()!;
      f.split.mockImplementationOnce(async (...args) => {
        const root = await split(...args);
        f.records.unshift({ ...f.records[0]!, rootId: root.id, kind: 'file', name: f.note.name, path: f.note.path,
          mount: { parentRootId: folder, mountNodeId: 'mount' } });
        if (failure === 'lost response') throw offline;
        return root;
      });
      const offline = new SyncApiError('network', 'offline');
      if (failure === 'companion') f.split.mockRejectedValueOnce(offline);
      else if (failure !== 'lost response') invite.mockImplementationOnce(async () => {
        if (failure === 'replaced note') f.identities.set(f.note.path, 'replacement');
        throw offline;
      });
      plugin.openShareNote(folder, f.note.path);
      await f.submit('Invite');
      const nested = f.split.mock.calls[0]![2];
      const invited = failure === 'companion' || failure === 'lost response' ? 0 : 1;
      expect(invite).toHaveBeenCalledTimes(invited);
      if (failure === 'unticked file') {
        await f.ready();
        const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')!;
        Object.assign(row.children[0]!, { checked: false });
        row.children[0]!.click();
      }
      await f.submit('Invite');
      if (failure === 'replaced note') {
        expect(invite).toHaveBeenCalledOnce();
        return;
      }
      expect(invite).toHaveBeenCalledTimes(invited + 1);
      expect(invite.mock.calls.at(-1)!.slice(0, 4)).toEqual([nested, 'other@example.com', 'editor',
        failure === 'unticked file' ? [] : [f.split.mock.calls[1]![2]]]);
      expect(f.split.mock.calls.filter(([, node]) => node === `node:${f.note.path}`)).toHaveLength(1);
    });

    it.each(['Done', 'Invite'])('Share %s refuses a different node at a ticked path', async (action) => {
      const f = await linkedFixture();
      const invite = vi.spyOn(SyncApi.prototype, 'invite').mockResolvedValue({} as never);
      f.update(['b.jpg'], false);
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const content = f.modal().contentEl as unknown as FakeEl;
      expect(content.find('akashic-share-embeds-file')!.children[0]).toMatchObject({ checked: true });
      f.identities.set('Media/b.jpg', 'replacement');
      if (action === 'Done') content.find('akashic-share-footer')!.children[0]!.click();
      else {
        const email = content.find('akashic-share-email')!;
        email.value = 'other@example.com';
        email.input();
        content.find('mod-cta akashic-share-invite-button')!.click();
      }
      await flush();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      expect(invite).not.toHaveBeenCalled();
    });

    it('shares a new destination once across two editor leaves', async () => {
      const f = await linkedFixture();
      f.change({ from: 0, insert: '![[b.jpg]]' });
      f.change({ from: 0, insert: 'x' }, true, true);
      f.indexed(['b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it.each(['200', 'Preview'])('keeps a pending embed when its display changes to %s', async (alias) => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.change({ from: '![[b.jpg'.length, insert: `|${alias}` });
      f.indexed(['b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it('does not repin a replacement when the user edits the size', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.identities.set('Media/b.jpg', 'replacement');
      f.change({ from: '![[b.jpg'.length, insert: '|200' });
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.split).not.toHaveBeenCalled();
    });

    it('keeps the pending occurrence when a local command rewrites the line to add an alias', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.update(['b.jpg'], true, true, ['![[b.jpg|Preview]]']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it('keeps the original prompt requirement when editing Markdown alt text during upload', async () => {
      const f = await linkedFixture();
      f.identities.set('Media/b.jpg', null);
      f.update(['b.jpg'], true, true, ['![old](b.jpg)']);
      await f.settle();
      f.identities.clear();
      f.change({ from: 2, to: 5, insert: 'new' });
      f.indexed(['b.jpg']);
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('requires consent for both files when a collaborator adds another before indexing', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.update(['c.pdf', 'b.jpg'], false);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      f.expectPrompt('Media/c.pdf', 'Media/b.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/c.pdf', 'node:Media/b.jpg']);
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, f.split.mock.calls.map((call) => call[2]), expect.any(Object));
    });

    it('keeps both local transactions across an intervening remote edit and a single save', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.update(['b.jpg', 'c.pdf'], false, false);
      f.update(['b.jpg', 'c.pdf', 'IMG_00567.png']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      f.expectPrompt('Media/b.jpg', 'Media/c.pdf', 'Notes/IMG_00567.png');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg', 'node:Media/c.pdf', 'node:Notes/IMG_00567.png']);
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, f.split.mock.calls.map((call) => call[2]), expect.any(Object));
    });

    it('retires syntax indexed as plain text before a later metadata change makes it an embed', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg'], true, false);
      f.indexed([]);
      f.indexed(['b.jpg']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('keeps wiki aliases and inline Markdown embeds when owner names are stale but ids match', async () => {
      const f = await linkedFixture();
      f.records.at(-1)!.ownerName = 'Old display name';
      f.update(['b.jpg', 'c.pdf'], true, true, ['![[b.jpg|200]]', '![attachment](c.pdf)']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg', 'Media/c.pdf');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg', 'node:Media/c.pdf']);
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it('does not replay a failed grant’s split intent for another node at the old path', async () => {
      const f = await linkedFixture();
      f.grant.mockRejectedValueOnce(new Error('offline'));
      f.update(['b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      f.update([]);
      f.identities.set('Media/b.jpg', 'new-node');
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg', 'new-node']);
      expect(f.grant).toHaveBeenLastCalledWith(noteRoot, [f.split.mock.calls[1]![2]], expect.any(Object));
      expect(f.split.mock.calls[1]![2]).not.toBe(f.split.mock.calls[0]![2]);
    });

    it('rejects same-named owners with distinct user ids before any split', async () => {
      const f = await linkedFixture(true);
      for (const root of f.records) root.role = 'manager';
      const manager = { ...owner, role: 'manager' as const };
      f.access.set(folder, [manager, { ...owner, userId: lee.userId }, sam]);
      f.access.set(media, [manager, { ...owner, userId: '9'.repeat(32) }]);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      plugin.openShareNote(folder, f.note.path);
      await f.ready();
      expect((f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')).toBeFalsy();
    });

    it.each(['failure', 'dismissal', 'invalidated batch'])('offers the same pair again after %s', async (reason) => {
      const f = await linkedFixture();
      f.update(reason === 'invalidated batch' ? ['b.jpg', 'c.pdf'] : ['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      if (reason === 'failure') f.grant.mockRejectedValueOnce(new Error('offline'));
      if (reason === 'invalidated batch') f.update(['b.jpg']);
      if (reason === 'dismissal') f.modal().close();
      else f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledTimes(reason === 'failure' ? 1 : 0);
      // A changed selection should already have re-prompted for the surviving file.
      if (reason !== 'invalidated batch') {
        f.update([]);
        f.update(['b.jpg']);
        await f.settle();
      }
      expect(f.open).toHaveBeenCalledTimes(2);
      f.expectPrompt('Media/b.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      f.update([]);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      expect(f.grant).toHaveBeenCalledTimes(reason === 'failure' ? 2 : 1);
    });

    it('asks once after link resolution and upload, then splits and grants using the note as the role source', async () => {
      const f = await linkedFixture();
      f.unresolved.add('IMG_00567.png');
      f.uploading.add('Notes/IMG_00567.png');
      f.update(['IMG_00567.png']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.unresolved.clear();
      f.resolved();
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Notes/IMG_00567.png');
      expect((f.modal().modalEl as unknown as FakeEl).cls).toContain('akashic-linked-files');
      expect(f.buttons().map(({ label }) => label)).toEqual(['Share', 'Not now']);
      expect(f.split).not.toHaveBeenCalled();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).toHaveBeenCalledExactlyOnceWith(folder, 'node:Notes/IMG_00567.png', expect.any(String), expect.any(String), expect.any(Object));
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, [f.split.mock.calls[0]![2]], expect.any(Object));
    });

    it('requires a new confirmation for each grant as manager, without any setting', async () => {
      const f = await linkedFixture(true);
      f.records[0]!.role = 'manager';
      const managers = [{ ...owner, role: 'manager' as const }, { ...lee, role: 'owner' as const }];
      f.access.set(folder, [...managers, sam]);
      f.access.set(media, managers);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledExactlyOnceWith(folder, [f.split.mock.calls[0]![2]], expect.any(Object));
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      expect(f.grant).toHaveBeenCalledOnce();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.grant).toHaveBeenCalledTimes(2);
      expect(f.split.mock.calls[1]![1]).toBe('node:Media/c.pdf');
    });

    it('ignores existing embeds and metadata and placement echoes during sharing', async () => {
      const f = await linkedFixture(false, false, ['c.pdf']);
      f.update(['c.pdf'], false);
      await f.settle();
      expect(f.grant).not.toHaveBeenCalled();
      f.grant.mockImplementation(async () => {
        f.committed();
        f.update(['c.pdf', 'b.jpg'], false);
        f.resolved();
      });
      f.update(['c.pdf', 'b.jpg']);
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it.each(['editor', 'viewer', 'owner alone', 'already visible'] as const)('skips %s', async (reason) => {
      const f = await linkedFixture();
      if (reason === 'owner alone') f.access.set(noteRoot, [owner]);
      else if (reason === 'already visible') f.access.set(media, [owner, lee, { ...sam, inherited: true }]);
      else f.records[0]!.role = reason;
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
      if (reason === 'editor' || reason === 'viewer') expect(f.people).not.toHaveBeenCalled();
    });

    it('skips embeds in the same shared folder without fetching people', async () => {
      const f = await linkedFixture(true);
      f.update(['IMG_00567.png']);
      await f.settle();
      expect(f.people).not.toHaveBeenCalled();
      expect(f.open).not.toHaveBeenCalled();
    });

    it('honours a downgrade in the people list before the local root has caught up', async () => {
      const f = await linkedFixture();
      f.access.set(noteRoot, [{ ...owner, role: 'editor' }, { ...sam, role: 'owner' }, lee]);
      f.access.set(media, [owner]);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.split).not.toHaveBeenCalled();
      expect(f.grant).not.toHaveBeenCalled();
    });

    it('retries an offline people lookup without a second edit and rechecks the pinned node', async () => {
      const f = await linkedFixture();
      f.people.mockRejectedValueOnce(new SyncApiError('network', 'offline'));
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      expect(f.grant).not.toHaveBeenCalled();
      f.identities.set('Media/c.pdf', 'replacement');
      f.resolved();
      await f.settle();
      await f.settle();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
      expect(f.grant).toHaveBeenCalledOnce();
    });

    it('bounds people retries until reconnect even with repeated node notifications', async () => {
      const f = await linkedFixture();
      vi.spyOn(SyncEngine.prototype, 'onResume').mockResolvedValue();
      vi.spyOn(SyncApi.prototype, 'myInvitations').mockResolvedValue({ invitations: [] });
      const people = f.people.getMockImplementation()!;
      f.identities.set('Media/c.pdf', null);
      f.people.mockImplementation(async () => {
        f.committed(); // A deferred file wakes up while the access check is in flight.
        throw new SyncApiError('network', 'offline');
      });
      f.update(['b.jpg', 'c.pdf']);
      for (const ms of [500, 5_000, 1_000, 2_000, 4_000]) await f.settle(ms);
      f.resolved();
      f.committed();
      await f.settle(60_000);
      expect(f.people).toHaveBeenCalledTimes(4);
      expect(f.open).not.toHaveBeenCalled();
      f.people.mockImplementation(people);
      f.fire('online');
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
    });

    it('never lets a permanently untracked file block a ready attachment in the note', async () => {
      const f = await linkedFixture();
      f.identities.set('Media/c.pdf', null);
      f.update(['c.pdf']);
      await f.settle();
      f.update(['c.pdf', 'b.jpg']);
      await f.settle();
      await f.settle(5_000);
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split.mock.calls.map((call) => call[1])).toEqual(['node:Media/b.jpg']);
    });

    it('releases ready files after a bounded batch wait and offers a stalled upload once committed', async () => {
      const f = await linkedFixture();
      f.uploading.add('Media/c.pdf');
      f.update(['b.jpg', 'c.pdf']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      await f.settle(5_000);
      expect(f.open).toHaveBeenCalledOnce();
      f.expectPrompt('Media/b.jpg');
      f.buttons()[0]!.handler();
      await f.settle();
      f.uploading.clear();
      f.committed();
      await f.settle();
      expect(f.open).toHaveBeenCalledTimes(2);
      f.expectPrompt('Media/c.pdf');
    });

    it('drops a late people response without querying files under the next account', async () => {
      const f = await linkedFixture();
      const response = deferred<Awaited<ReturnType<SyncApi['people']>>>();
      f.people.mockReturnValueOnce(response.promise);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.people).toHaveBeenCalledExactlyOnceWith(noteRoot);
      await f.transition.setSyncState({ kind: 'signed_out' });
      response.resolve({ people: [owner, sam, lee], invitations: [] });
      await f.settle();
      expect(f.people).toHaveBeenCalledOnce();
      expect(f.open).not.toHaveBeenCalled();
      expect(f.split).not.toHaveBeenCalled();
    });

    it('keeps a paste together when only one link has resolved at first', async () => {
      const f = await linkedFixture();
      f.unresolved.add('b.jpg');
      f.update(['IMG_00567.png', 'b.jpg']);
      await f.settle();
      expect(f.open).not.toHaveBeenCalled();
      f.unresolved.clear();
      f.resolved();
      await f.settle();
      f.expectPrompt('Notes/IMG_00567.png', 'Media/b.jpg');
    });

    it('uses the sharing ancestor for people with inherited access, splitting only once', async () => {
      const f = await linkedFixture();
      f.access.set(noteRoot, [owner, sam, { ...lee, inherited: true }]);
      f.access.set(folder, [owner, lee]);
      f.access.set(media, [owner]);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.buttons()[0]!.handler();
      await f.settle();
      expect(f.split).toHaveBeenCalledOnce();
      const image = f.split.mock.calls[0]![2];
      expect(f.grant.mock.calls.map((call) => call.slice(0, 2))).toEqual([[noteRoot, [image]], [folder, [image]]]);
    });

    it.each([['images', ['IMG_00567.png', 'b.jpg']], ['files', ['IMG_00567.png', 'b.jpg', 'c.pdf']]] as const)(
      'batches %s across changes and waits for the last upload', async (_noun, links) => {
        const f = await linkedFixture();
        f.uploading.add('Media/b.jpg');
        f.update([links[0]]);
        f.update([...links, 'b.jpg']);
        f.resolved();
        await f.settle();
        expect(f.open).not.toHaveBeenCalled();
        f.uploading.clear();
        f.committed();
        await f.settle();
        expect(f.open).toHaveBeenCalledOnce();
        f.expectPrompt(...links.map((name) => name === 'IMG_00567.png' ? `Notes/${name}` : `Media/${name}`));
        f.buttons()[0]!.handler();
        await f.settle();
        expect(f.grant).toHaveBeenCalledExactlyOnceWith(noteRoot, f.split.mock.calls.map((call) => call[2]), expect.any(Object));
        expect(f.split).toHaveBeenCalledTimes(links.length);
      });

    it('Not now suppresses just that pair, leaving it ticked on the next Share', async () => {
      const f = await linkedFixture();
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      f.buttons()[1]!.handler();
      f.update([]);
      f.update(['b.jpg']);
      await f.settle();
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.split).not.toHaveBeenCalled();
      plugin.openShareModalForRoot(noteRoot);
      await f.ready();
      const row = (f.modal().contentEl as unknown as FakeEl).find('akashic-share-embeds-file')!;
      expect(row.children[0]).toMatchObject({ checked: true });
      f.modal().close();
      f.update(['c.pdf', 'b.jpg']);
      await f.settle();
      f.expectPrompt('Media/c.pdf');
    });

    it('Done can still grant a deferred embed in a shared folder after Not now', async () => {
      const f = await linkedFixture(true);
      f.update(['b.jpg']);
      await f.settle();
      f.buttons()[1]!.handler();
      plugin.openShareNote(folder, 'Notes/UntitledFFEF.md');
      await f.ready();
      const content = f.modal().contentEl as unknown as FakeEl;
      expect(content.find('akashic-share-embeds-file')!.children[0]).toMatchObject({ checked: true });
      expect(f.grant).not.toHaveBeenCalled();
      content.find('akashic-share-footer')!.children[0]!.click();
      await flush();
      expect(f.grant).toHaveBeenCalledOnce();
      expect(f.grant).toHaveBeenCalledWith(folder, [f.split.mock.calls[0]![2]], expect.any(Object));
    });

    it.each(['account change', 'root removal', 'role loss', 'embed removal', 'file removal', 'parent removal'])(
      'refuses Share after %s', async (reason) => {
        const f = await linkedFixture();
        if (reason === 'parent removal') {
          f.access.set(noteRoot, [owner, { ...sam, inherited: true }]);
          f.access.set(folder, [owner, sam]);
        }
        f.update(['c.pdf']);
        await f.settle();
        expect(f.open).toHaveBeenCalledOnce();
        const share = f.buttons()[0]!;
        if (reason === 'account change') await f.transition.setSyncState({ kind: 'signed_out' });
        if (reason === 'root removal') f.records.shift();
        if (reason === 'role loss') f.records[0]!.role = 'editor';
        if (reason === 'embed removal') f.update([]);
        if (reason === 'file removal') f.records.pop();
        if (reason === 'parent removal') f.records.splice(1, 1);
        share.handler();
        await f.settle();
        expect(f.split).not.toHaveBeenCalled();
        expect(f.grant).not.toHaveBeenCalled();
      });
  });

  describe('Share entry points', () => {
    const FOLDER_ROOT = 'c'.repeat(32);
    const NOTE_ROOT = 'd'.repeat(32);
    const NESTED_ROOT = 'e'.repeat(32);
    const IMAGE_EMBEDS = 'Also share 1 image it uses';
    const liveStatus = {
      state: 'live' as const, queued: 0, notSynced: [], notUploaded: 0, pendingDocumentUpdates: 0, documentFailures: [],
      files: { transfer: null, queued: 0, placeholders: [], incoming: [], tooLarge: [], storage: null,
        quotaBlocked: null, maxFileBytes: 268_435_456 },
      filesSummary: null, lastError: null,
    };

    /**
     * A held folder root `Research` (`Labs/Recipe.md` embeds `Labs/photo.png`), its mounted nested root
     * `Research/Nested` (`Plan.md`), and the note file root `Recipe.md`; every note embeds the photo.
     */
    async function shareFixture(doc?: Document) {
      const harness = setup();
      const { app, plugin } = harness;
      const handlers = new Map<string, (...args: unknown[]) => void>();
      Object.assign(app, { metadataCache: {
        on: (event: string, fn: (...args: unknown[]) => void) => { handlers.set(event, fn); return {}; },
      } });
      if (doc !== undefined) app.workspace.containerEl.doc = doc;
      await plugin.onload();
      vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
        kind: 'signed_in', user: { ...USER, role: 'member' },
        deviceSessionId: '1'.repeat(32), deviceName: 'Linux desktop',
      });
      const generation = (plugin as unknown as { syncGeneration: number }).syncGeneration;
      const records: RootRecord[] = [
        { rootId: FOLDER_ROOT, name: 'Research', kind: 'folder', role: 'owner', ownerName: 'Alex',
          storeName: `test:${FOLDER_ROOT}`, path: 'Research', state: 'active' },
        { rootId: NOTE_ROOT, name: 'Recipe.md', kind: 'file', role: 'owner', ownerName: 'Alex',
          storeName: `test:${NOTE_ROOT}`, path: 'Recipe.md', state: 'active' },
        { rootId: NESTED_ROOT, name: 'Nested', kind: 'folder', role: 'owner', ownerName: 'Alex',
          storeName: `test:${NESTED_ROOT}`, path: 'Research/Nested', state: 'active',
          mount: { parentRootId: FOLDER_ROOT, mountNodeId: '9'.repeat(32) } },
      ];
      for (const record of records) await plugin.syncRegistry.putRoot(record);
      // The deepest root holding a path owns it.
      const held = (path: string) => records.filter((record) =>
        record.path === path || record.kind === 'folder' && path.startsWith(`${record.path}/`))
        .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
      plugin.syncEngine = {
        userId: USER.id,
        shareableNodeId: (path: string) => `node:${path}`,
        ydoc: () => null,
        committedFileId: (path: string) => `node:${path}`,
        fileRevision: () => 0,
        committedFileVersion: () => 'version',
        rootForPath: (path: string) => { const record = held(path); return record === null ? null : { rootId: record.rootId }; },
        rootRecord: (id: string) => records.find((record) => record.rootId === id) ?? null,
        status: () => ({ aggregate: liveStatus, roots: new Map(records.map(({ rootId }) => [rootId, liveStatus])) }),
        transfers: () => [],
        localItemForPath: () => null,
        nodeIdForPath: async () => null,
        stop: vi.fn(async () => undefined),
      } as unknown as SyncEngine;
      Object.assign(plugin as unknown as Record<string, unknown>, { syncEngineGeneration: generation });
      const people = vi.fn(async () => ({ people: [
        { userId: USER.id, displayName: 'Alex', role: 'owner', email: null, inherited: false },
      ], invitations: [] }));
      vi.spyOn(plugin as unknown as { createSyncApi(): unknown }, 'createSyncApi').mockReturnValue({
        people, invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
      });
      await app.vault.createFolder('Research');
      await app.vault.createFolder('Research/Labs');
      await app.vault.createFolder('Research/Nested');
      const note = await app.vault.create('Research/Labs/Recipe.md', '![[photo.png]]');
      const rootNote = await app.vault.create('Recipe.md', '![[photo.png]]');
      const nestedNote = await app.vault.create('Research/Nested/Plan.md', '![[photo.png]]');
      const photo = await app.vault.createBinary('Research/Labs/photo.png', new Uint8Array([1]).buffer);
      const notes = new Set([note.path, rootNote.path, nestedNote.path]);
      const getFileCache = vi.fn((file: { path: string }) => notes.has(file.path)
        ? { embeds: [{ link: 'photo.png', original: '![[photo.png]]', displayText: 'photo.png' }] } : null);
      Object.assign(app, { metadataCache: {
        getFileCache, getFirstLinkpathDest: (link: string) => link === 'photo.png' ? photo : null,
      } });
      for (const file of [note, rootNote, nestedNote]) {
        handlers.get('changed')?.(file, await app.vault.read(file), getFileCache(file));
      }
      getFileCache.mockClear();
      return { ...harness, generation, note, rootNote, getFileCache, people };
    }

    const shareModal = (plugin: AkashicRecordsPlugin) =>
      (plugin as unknown as { activeShareModal: Modal | null }).activeShareModal;
    const titleOf = (modal: Modal) => (modal.titleEl as unknown as FakeEl).textContent;
    const embedsOf = (modal: Modal) => {
      const all = (el: FakeEl): FakeEl[] => [el, ...el.children.flatMap(all)];
      return all(modal.contentEl as unknown as FakeEl)
        .find((el) => el.cls.split(' ').includes('akashic-share-embeds-title'))?.textContent ?? null;
    };

    it.each([
      ['Research/Labs', FOLDER_ROOT, 'Labs'],
      ['Research', FOLDER_ROOT, ''],
      ['Research/Nested', NESTED_ROOT, ''],
    ] as const)('hover Share targets the folder at %s', async (path, rootId, rel) => {
      const browser = new Window();
      const doc = browser.document as unknown as Document;
      const container = doc.createElement('div');
      container.className = 'nav-files-container';
      const row = container.appendChild(doc.createElement('div'));
      row.className = 'nav-folder-title';
      row.dataset.path = path;
      doc.body.append(container);
      const { plugin } = await shareFixture(doc);
      try {
        await plugin.uiState.refresh();
        row.dispatchEvent(new browser.MouseEvent('mouseenter') as unknown as MouseEvent);
        row.querySelector<HTMLButtonElement>('[aria-label="Share"]')!.click();
        expect((shareModal(plugin) as unknown as { target: unknown }).target).toEqual({
          rootId, rel, name: path.split('/').at(-1), kind: 'folder',
        });
      } finally {
        shareModal(plugin)?.close();
        plugin.syncEngine = null;
        plugin.onunload();
        await browser.happyDOM.close();
      }
    });

    it('menu Share on a note in a folder offers the files it embeds', async () => {
      const f = await shareFixture();
      const menu = new Menu() as unknown as { items: Array<{ title: string; callback: (() => unknown) | null }> };
      f.workspaceHandlers.get('file-menu')!(menu, f.note);
      const share = menu.items.find((item) => item.title === 'Share…');
      share!.callback!();
      const modal = shareModal(f.plugin)!;
      expect(titleOf(modal)).toBe('Share “Recipe”');
      await vi.waitFor(() => expect(embedsOf(modal)).toBe(IMAGE_EMBEDS));
      expect(f.getFileCache).toHaveBeenCalledWith(f.note);
      expect(f.people).toHaveBeenCalledWith(FOLDER_ROOT);
      modal.close(); f.plugin.syncEngine = null; f.plugin.onunload();
    });

    it('panel Share on the open note offers the files it embeds', async () => {
      const f = await shareFixture();
      f.setActiveFile(f.note);
      await f.plugin.uiState.refresh();
      const panel = new AkashicPanel({} as WorkspaceLeaf, f.plugin);
      try {
        await panel.onOpen();
        const all = (el: FakeEl): FakeEl[] => [el, ...el.children.flatMap(all)];
        const button = () => all(panel.contentEl as unknown as FakeEl)
          .find((el) => el.tagName === 'button' && el.textContent === 'Share');
        await vi.waitFor(() => expect(button()).toBeDefined());
        button()!.click();
        const modal = shareModal(f.plugin)!;
        expect(titleOf(modal)).toBe('Share “Recipe”');
        await vi.waitFor(() => expect(embedsOf(modal)).toBe(IMAGE_EMBEDS));
        expect(f.getFileCache).toHaveBeenCalledWith(f.note);
        modal.close();
      } finally { await panel.onClose(); f.plugin.syncEngine = null; f.plugin.onunload(); }
    });

    it('explorer Share on a note file root is titled with its basename', async () => {
      const f = await shareFixture();
      f.plugin.openShareModalForRoot(NOTE_ROOT, f.generation);
      const modal = shareModal(f.plugin)!;
      expect(titleOf(modal)).toBe('Share “Recipe”');
      await vi.waitFor(() => expect(embedsOf(modal)).toBe(IMAGE_EMBEDS));
      expect(f.getFileCache).toHaveBeenCalledWith(f.rootNote);
      modal.close(); f.plugin.syncEngine = null; f.plugin.onunload();
    });

    // Owner ruling 2026-12-11: the note header's Share shares only that note.
    it.each([
      ['inside a folder root', 'Research/Labs/Recipe.md',
        { rootId: FOLDER_ROOT, rel: 'Labs/Recipe.md', name: 'Recipe', kind: 'file' }],
      ['that is its own file root', 'Recipe.md', { rootId: NOTE_ROOT, rel: '', name: 'Recipe', kind: 'file' }],
      ['in a mounted nested root', 'Research/Nested/Plan.md',
        { rootId: NESTED_ROOT, rel: 'Plan.md', name: 'Plan', kind: 'file' }],
    ] as const)('note header Share on a note %s shares only that note', async (_case, path, target) => {
      const f = await shareFixture();
      const header = (f.plugin as unknown as {
        noteHeader: { actions: { share(rootId: string, path: string, generation: number): void } };
      }).noteHeader;
      header.actions.share(target.rootId, path, f.generation);
      const modal = shareModal(f.plugin)!;
      expect((modal as unknown as { target: unknown }).target).toEqual(target);
      expect(titleOf(modal)).toBe(`Share “${target.name}”`);
      await vi.waitFor(() => expect(embedsOf(modal)).toBe(IMAGE_EMBEDS));
      expect(f.getFileCache).toHaveBeenCalledWith(f.app.vault.getAbstractFileByPath(path));
      expect(f.people).toHaveBeenCalledWith(target.rootId);
      modal.close(); f.plugin.syncEngine = null; f.plugin.onunload();
    });
  });
});
