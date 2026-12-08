import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { Modal, Notice, Vault, type App, type PluginManifest } from 'obsidian';
import AkashicRecordsPlugin from '../src/main';
import type { SyncApi } from '../src/sync/api';
import type { Invitation } from '../src/sync/contract';
import type { SyncEngine } from '../src/sync/engine';
import type { Binding } from '../src/sync/store';
import { ShareModal } from '../src/ui/ShareModal';
import { FakeEl, Setting } from './stubs/obsidian';
import { BASE, deferred, flush } from './helpers';

const VAULT_ID = '1'.repeat(32);
const USER_ID = '2'.repeat(32);

type ShareApiStub = Pick<SyncApi, 'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'>;
type PeopleViewStub = Awaited<ReturnType<SyncApi['people']>>;
type ControlStub = { disabled: boolean; label?: string; handler: ((value?: string) => unknown) | null };

const rowsOf = (modal: ShareModal) => (modal.contentEl as unknown as FakeEl).settings as Setting[];
const textOf = (modal: ShareModal) => (modal.contentEl as unknown as FakeEl).textContent;
const allControls = (modal: ShareModal) =>
  rowsOf(modal).flatMap((row) => row.controls as unknown as ControlStub[]);
const buttonOf = (row: Setting, label: string) => {
  const button = (row.controls as unknown as ControlStub[]).find((control) => control.label === label);
  if (button === undefined) throw new Error(`no ${label} button`);
  return button as ControlStub & { handler: () => Promise<void> };
};

function setupPlugin() {
  const workspaceHandlers = new Map<string, (...args: unknown[]) => unknown>();
  let activeFile: { path: string } | null = null;
  const secrets = new Map<string, string>();
  const app = {
    pluginData: { serviceUrl: BASE, deviceName: 'Linux desktop', timeoutSeconds: 10 },
    vault: new Vault(),
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: (name: string, value: string) => secrets.set(name, value),
    },
    loadLocalStorage: () => '0123456789abcdef',
    saveLocalStorage: vi.fn(),
    workspace: {
      containerEl: { doc: { visibilityState: 'visible' } as Document },
      onLayoutReady: vi.fn(),
      detachLeavesOfType: vi.fn(),
      on: vi.fn((name: string, callback: (...args: unknown[]) => unknown) => {
        workspaceHandlers.set(name, callback);
        return { id: 1, name, callback };
      }),
      getActiveFile: vi.fn(() => activeFile),
    },
  };
  const plugin = new AkashicRecordsPlugin(
    app as unknown as App,
    { id: 'akashic-records' } as PluginManifest,
  );
  return {
    plugin,
    workspaceHandlers,
    setActiveFile: (file: { path: string } | null) => { activeFile = file; },
  };
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('window', { open: vi.fn(), setTimeout, clearTimeout });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('share modal', () => {
  it('drops a people response for a captured root generation after the account changes', async () => {
    const response = deferred<PeopleViewStub>();
    const api: ShareApiStub = {
      people: vi.fn(() => response.promise),
      invite: vi.fn(),
      withdrawInvitation: vi.fn(),
      setRole: vi.fn(),
      removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    let generation = 4;
    const modal = new ShareModal(
      {} as App,
      api,
      VAULT_ID,
      'Research',
      generation,
      (context) => context.rootId === VAULT_ID && context.generation === generation,
    );
    modal.open();

    generation++;
    response.resolve({
      people: [{ userId: USER_ID, displayName: 'Alex', role: 'owner', email: 'alex@example.com' }],
      invitations: [],
    });
    await flush();

    expect(api.people).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
    expect(rowsOf(modal)).toHaveLength(0);
    expect(textOf(modal)).not.toContain('Alex');
  });

  it('invites and shows the waiting row', async () => {
    let invitations: Array<{
      id: string;
      email: string;
      role: 'editor';
      status: 'waiting';
      createdAt: string;
    }> = [];
    const api = {
      people: vi.fn(async () => ({
        people: [{ userId: '2'.repeat(32), displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' }],
        invitations,
      })),
      invite: vi.fn(async () => {
        invitations = [{
          id: '3'.repeat(32), email: 'friend@example.com', role: 'editor', status: 'waiting',
          createdAt: '2026-12-05T00:00:00Z',
        }];
        return {};
      }),
      withdrawInvitation: vi.fn(async () => undefined),
      setRole: vi.fn(),
      removePerson: vi.fn(),
    } as unknown as Pick<SyncApi, 'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'>;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    let rows = (modal.contentEl as unknown as FakeEl).settings as Setting[];
    const invite = rows[0]!;
    await (invite.controls[0] as unknown as { handler: (value: string) => Promise<void> })
      .handler('friend@example.com');
    await (invite.controls[2] as unknown as { handler: () => Promise<void> }).handler();

    expect(api.invite).toHaveBeenCalledExactlyOnceWith(VAULT_ID, 'friend@example.com', 'editor');
    rows = (modal.contentEl as unknown as FakeEl).settings as Setting[];
    expect(rows.map((row) => row.nameEl.text)).toContain('friend@example.com');
    expect(rows.find((row) => row.nameEl.text === 'friend@example.com')?.descEl.textContent)
      .toContain('Waiting · editor');
    expect((modal.contentEl as unknown as FakeEl).textContent)
      .not.toContain("Copies already on someone's device can't be recalled.");
  });

  it('gives the email field its own full-width row above the role picker and Invite button', async () => {
    const api = {
      people: vi.fn(async () => ({
        people: [{ userId: '2'.repeat(32), displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' }],
        invitations: [],
      })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as Pick<SyncApi, 'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'>;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    const invite = rowsOf(modal)[0]!;
    const email = invite.controls[0] as unknown as { inputEl: FakeEl };
    expect(invite.settingEl.cls.split(' ')).toContain('akashic-share-invite');
    expect(email.inputEl.cls.split(' ')).toContain('akashic-share-email');
    const stylesheet = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(stylesheet).toMatch(/\.akashic-share-invite \.setting-item-control\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(stylesheet).toMatch(/\.akashic-share-invite \.akashic-share-email\s*\{[^}]*flex:\s*1 1 100%;/s);
    expect(stylesheet).toMatch(/\.akashic-share-invite \.akashic-share-email\s*\{[^}]*width:\s*100%;/s);
  });

  it('gives the owner row no role or remove controls', async () => {
    const api = {
      people: vi.fn(async () => ({
        people: [
          { userId: '2'.repeat(32), displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' },
          { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' },
        ],
        invitations: [],
      })),
      invite: vi.fn(), withdrawInvitation: vi.fn(), setRole: vi.fn(), removePerson: vi.fn(),
    } as unknown as Pick<SyncApi, 'people' | 'invite' | 'withdrawInvitation' | 'setRole' | 'removePerson'>;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    const rows = (modal.contentEl as unknown as FakeEl).settings as Setting[];
    expect(rows.find((row) => row.nameEl.text === 'Alex')?.controls).toHaveLength(0);
    expect(rows.find((row) => row.nameEl.text === 'Sam')?.controls).toHaveLength(2);
  });

  it('reports a successful people-role change to the root-scoped cache', async () => {
    const owner = { userId: USER_ID, displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' };
    let sam: {
      userId: string;
      displayName: string;
      role: 'editor' | 'viewer';
      email: string;
    } = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor', email: 'sam@example.com' };
    const api = {
      people: vi.fn(async () => ({ people: [owner, sam], invitations: [] })),
      invite: vi.fn(),
      withdrawInvitation: vi.fn(),
      setRole: vi.fn(async () => {
        sam = { ...sam, role: 'viewer' };
      }),
      removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const changed = vi.fn();
    const modal = new ShareModal(
      {} as App,
      api,
      VAULT_ID,
      'Research',
      6,
      () => true,
      changed,
    );
    modal.open();
    await flush();
    const role = rowsOf(modal).find((row) => row.nameEl.text === 'Sam')
      ?.controls[0] as unknown as { handler: (value: string) => Promise<void> };

    await role.handler('viewer');

    expect(api.setRole).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId, 'viewer');
    expect(changed).toHaveBeenCalledExactlyOnceWith(VAULT_ID, 6);
  });

  it('offers Withdraw only on waiting invitations, and Withdraw withdraws that invitation', async () => {
    const waiting = {
      id: '3'.repeat(32), email: 'waiting@example.com', role: 'editor' as const, status: 'waiting' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    const declined = {
      id: '4'.repeat(32), email: 'declined@example.com', role: 'viewer' as const, status: 'declined' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    let invitations = [waiting, declined];
    const api = {
      people: vi.fn(async () => ({
        people: [{ userId: USER_ID, displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' }],
        invitations,
      })),
      invite: vi.fn(),
      // The service accepts only waiting invitations (shares.py withdraw).
      withdrawInvitation: vi.fn(async (_vaultId: string, id: string) => {
        if (!invitations.some((invitation) => invitation.id === id && invitation.status === 'waiting')) {
          throw new Error('not found');
        }
        invitations = invitations.filter((invitation) => invitation.id !== id);
      }),
      setRole: vi.fn(),
      removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    const declinedRow = rowsOf(modal).find((row) => row.nameEl.text === 'declined@example.com')!;
    expect(declinedRow.descEl.textContent).toContain('Declined · viewer');
    expect(declinedRow.controls).toHaveLength(0);
    const waitingRow = rowsOf(modal).find((row) => row.nameEl.text === 'waiting@example.com')!;
    const withdraw = buttonOf(waitingRow, 'Withdraw');

    await withdraw.handler!();

    expect(api.withdrawInvitation).toHaveBeenCalledExactlyOnceWith(VAULT_ID, waiting.id);
    expect(rowsOf(modal).map((row) => row.nameEl.text)).not.toContain('waiting@example.com');
    expect(rowsOf(modal).map((row) => row.nameEl.text)).toContain('declined@example.com');
    expect(textOf(modal)).toContain('Invitation withdrawn.');
    expect(textOf(modal)).not.toContain('could not be saved');
  });

  it('disables every sharing control while a change and its refresh run, then shows the outcome', async () => {
    const remove = deferred<void>();
    const reload = deferred<PeopleViewStub>();
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const kim = { userId: '5'.repeat(32), displayName: 'Kim', role: 'viewer' as const, email: 'kim@example.com' };
    const owner = { userId: USER_ID, displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' };
    const waiting = {
      id: '6'.repeat(32), email: 'waiting@example.com', role: 'editor' as const, status: 'waiting' as const,
      createdAt: '2026-12-05T00:00:00Z',
    };
    const people = vi.fn()
      .mockResolvedValueOnce({ people: [owner, sam, kim], invitations: [waiting] })
      .mockImplementationOnce(() => reload.promise);
    const api = {
      people,
      invite: vi.fn(async () => ({})),
      withdrawInvitation: vi.fn(async () => undefined),
      setRole: vi.fn(async () => undefined),
      removePerson: vi.fn(() => remove.promise),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    const removing = buttonOf(rowsOf(modal).find((row) => row.nameEl.text === 'Sam')!, 'Remove').handler!();
    await flush();

    // Every control is disabled while the request is pending, and the modal says so.
    expect(allControls(modal).length).toBeGreaterThan(0);
    expect(allControls(modal).every((control) => control.disabled)).toBe(true);
    expect(textOf(modal)).toContain('Saving…');
    // A second attempt (a stale control's handler) is not sent and is not silently dropped.
    const kimRole = rowsOf(modal).find((row) => row.nameEl.text === 'Kim')!.controls[0] as unknown as {
      handler: (value: string) => Promise<void>;
    };
    await kimRole.handler('editor');
    expect(api.setRole).not.toHaveBeenCalled();
    expect(textOf(modal)).toContain('Wait for the current change to finish.');

    remove.resolve();
    await flush();
    // The lock holds through the refresh that follows the change.
    expect(people).toHaveBeenCalledTimes(2);
    expect(allControls(modal).every((control) => control.disabled)).toBe(true);
    await kimRole.handler('editor');
    expect(api.setRole).not.toHaveBeenCalled();
    expect(people).toHaveBeenCalledTimes(2);

    reload.resolve({ people: [owner, kim], invitations: [waiting] });
    await removing;
    await flush();
    expect(api.removePerson).toHaveBeenCalledExactlyOnceWith(VAULT_ID, sam.userId);
    expect(rowsOf(modal).map((row) => row.nameEl.text)).not.toContain('Sam');
    expect(allControls(modal).some((control) => control.disabled)).toBe(false);
    expect(textOf(modal)).toContain('Removed Sam.');
    expect(textOf(modal)).not.toContain('Saving…');
    expect(textOf(modal)).not.toContain('Wait for the current change to finish.');
  });

  it('a role change uses the chosen role, and a failed change restores the row and says so', async () => {
    const sam = { userId: '3'.repeat(32), displayName: 'Sam', role: 'editor' as const, email: 'sam@example.com' };
    const owner = { userId: USER_ID, displayName: 'Alex', role: 'owner' as const, email: 'alex@example.com' };
    const api = {
      people: vi.fn(async () => ({ people: [owner, sam], invitations: [] })),
      invite: vi.fn(),
      withdrawInvitation: vi.fn(),
      setRole: vi.fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(undefined),
      removePerson: vi.fn(),
    } as unknown as ShareApiStub;
    const modal = new ShareModal({} as App, api, VAULT_ID, 'Research');

    modal.open();
    await flush();
    const roleOf = () => rowsOf(modal).find((row) => row.nameEl.text === 'Sam')!.controls[0] as unknown as {
      value: string; disabled: boolean; handler: (value: string) => Promise<void>;
    };
    await roleOf().handler('manager');

    expect(api.setRole).toHaveBeenLastCalledWith(VAULT_ID, sam.userId, 'manager');
    expect(textOf(modal)).toContain('The sharing change could not be saved. Try again.');
    expect(roleOf().value).toBe('editor');
    expect(roleOf().disabled).toBe(false);

    await roleOf().handler('viewer');
    expect(api.setRole).toHaveBeenLastCalledWith(VAULT_ID, sam.userId, 'viewer');
    expect(textOf(modal)).toContain('Sam is now a viewer.');
    expect(textOf(modal)).not.toContain('could not be saved');
  });

  it('registers Share this vault only for owner and manager bindings', async () => {
    const { plugin } = setupPlugin();
    await plugin.onload();
    const command = (plugin as unknown as {
      commands: Array<{ id: string; name: string; checkCallback?: (checking: boolean) => boolean | void }>;
    }).commands.find(({ id }) => id === 'share-this-vault')!;
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
    };
    const setRole = (role: Binding['role']) => {
      Object.assign(plugin as unknown as Record<string, unknown>, {
        syncBinding: { ...binding, ...(role === undefined ? {} : { role }) },
      });
    };

    expect(command.name).toBe('Share this vault…');
    setRole(undefined);
    expect(command.checkCallback?.(true)).toBe(true);
    setRole('manager');
    expect(command.checkCallback?.(true)).toBe(true);
    setRole('editor');
    expect(command.checkCallback?.(true)).toBe(false);
    setRole('viewer');
    expect(command.checkCallback?.(true)).toBe(false);
    plugin.onunload();
  });

  it('gives a viewer read-only version history and trash (spec §4.1), without their restore actions', async () => {
    const { plugin, workspaceHandlers, setActiveFile } = setupPlugin();
    await plugin.onload();
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue({
      kind: 'signed_in',
      user: { id: USER_ID, email: 'alex@example.com', display_name: 'Alex', role: 'member' },
      deviceSessionId: '3'.repeat(32),
      deviceName: 'Linux desktop',
    });
    const path = 'tracked.pdf';
    (plugin as unknown as { syncNoteIdsByPath: Map<string, string> }).syncNoteIdsByPath
      .set(path, '3'.repeat(32));
    (plugin as unknown as { syncFilePaths: Set<string> }).syncFilePaths.add(path);
    setActiveFile({ path });
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const root = {
      rootId: VAULT_ID,
      name: 'Research',
      kind: 'folder' as const,
      role: 'viewer' as const,
      ownerName: 'Owner',
      storeName: `test:${VAULT_ID}`,
      path: '',
      state: 'active' as const,
    };
    plugin.syncEngine = {
      rootForPath: () => ({ rootId: VAULT_ID }),
      rootRecord: () => root,
      nodeIdForPath: async () => '3'.repeat(32),
    } as unknown as SyncEngine;
    Object.assign(plugin as unknown as Record<string, unknown>, {
      syncEngineGeneration: (plugin as unknown as { syncGeneration: number }).syncGeneration,
    });
    const titles: string[] = [];
    const menu = {
      addItem: (build: (item: { setTitle(title: string): unknown; setIcon(icon: string): unknown;
        onClick(callback: () => unknown): unknown; setDisabled(disabled: boolean): unknown }) => unknown) => {
        const item = {
          setTitle: (title: string) => { titles.push(title); return item; },
          setIcon: () => item, onClick: () => item, setDisabled: () => item,
        };
        build(item);
      },
    };

    const history = {
      listVersions: vi.fn(async () => ({ versions: [] })),
      getVersion: vi.fn(),
      restoreVersion: vi.fn(),
      listFileVersions: vi.fn(async () => ({ versions: [{
        id: '4'.repeat(32), created_at: '2026-12-03T03:00:00Z', reason: 'upload' as const, size: 10,
        sha256: 'a'.repeat(64), device_name: 'iPad', author_display_name: 'Alex',
      }] })),
      restoreFileVersion: vi.fn(),
      listVaults: vi.fn(async () => ({ vaults: [{ id: VAULT_ID, name: 'Research', role: 'viewer' as const,
        ownerName: 'Owner' }] })),
      listTrash: vi.fn(async () => ({ entries: [{
        node_id: '5'.repeat(32), name: 'Deleted.md', kind: 'note' as const, original_parent_id: null,
        deleted_at: '2026-12-01T00:00:00Z', purge_after: '2026-12-31T00:00:00Z',
      }] })),
      applyOps: vi.fn(),
      emptyTrash: vi.fn(),
    };
    const apiHost = plugin as unknown as { createSyncApi(): typeof history };
    vi.spyOn(apiHost, 'createSyncApi').mockReturnValue(history);
    const opened: Modal[] = [];
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      opened.push(this);
      originalOpen.call(this);
    });

    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).toContain('Version history');
    const commands = (plugin as unknown as {
      commands: Array<{ id: string; checkCallback?: (checking: boolean) => boolean | void }>;
    }).commands;
    const showHistory = commands.find(({ id }) => id === 'show-version-history')!;
    const openTrash = commands.find(({ id }) => id === 'open-trash')!;
    expect(showHistory.checkCallback?.(true)).toBe(true);
    expect(openTrash.checkCallback?.(true)).toBe(true);

    showHistory.checkCallback?.(false);
    openTrash.checkCallback?.(false);
    await flush();
    const contents = opened.map((modal) => modal.contentEl as unknown as FakeEl);
    const historyModal = contents.find((content) => content.settings.some((row) => row.nameEl.text.includes('iPad')));
    const trashModal = contents.find((content) => content.settings.some((row) => row.nameEl.text === 'Deleted.md'));
    expect(history.listFileVersions).toHaveBeenCalledExactlyOnceWith('3'.repeat(32));
    expect(historyModal?.settings[0]?.nameEl.text).toContain('iPad');
    expect(historyModal?.settings[0]?.controls).toHaveLength(0);
    expect(trashModal?.settings.find((row) => row.nameEl.text === 'Deleted.md')?.controls).toHaveLength(0);
    expect(trashModal?.settings.some((row) => row.nameEl.text === 'Empty trash')).toBe(false);

    binding.role = 'editor';
    Object.assign(root, { role: 'editor' as const });
    titles.length = 0;
    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).toContain('Version history');
    showHistory.checkCallback?.(false);
    await flush();
    const editorHistory = opened.at(-1)!.contentEl as unknown as FakeEl;
    expect((editorHistory.settings[0]?.controls[0] as unknown as { label: string }).label).toBe('Restore');
    plugin.syncEngine = null;
    plugin.onunload();
  });

  it('resets invitations and immediately checks the new service after a service switch', async () => {
    const { plugin } = setupPlugin();
    await plugin.onload();
    const state = {
      kind: 'signed_in' as const,
      user: { id: USER_ID, email: 'alex@example.com', display_name: 'Alex', role: 'member' as const },
      deviceSessionId: '3'.repeat(32), deviceName: 'Linux desktop',
    };
    vi.spyOn(plugin.sessions, 'getState').mockReturnValue(state);
    vi.spyOn(plugin.sessions, 'configure').mockImplementation(() => undefined);
    Object.assign(plugin as unknown as Record<string, unknown>, { workspaceReady: true });
    const oldInvitation: Invitation = {
      id: '4'.repeat(32), vaultId: '5'.repeat(32), vaultName: 'Old service vault',
      fromName: 'Old owner', role: 'editor', createdAt: '2026-12-05T00:00:00Z',
    };
    const newInvitation: Invitation = {
      ...oldInvitation, vaultName: 'New service vault', fromName: 'New owner',
    };
    const newResponse = deferred<{ invitations: Invitation[] }>();
    const services: string[] = [];
    const myInvitations = vi.fn(() => {
      services.push(plugin.settings.serviceUrl);
      return plugin.settings.serviceUrl === BASE
        ? Promise.resolve({ invitations: [oldInvitation] })
        : newResponse.promise;
    });
    const apiHost = plugin as unknown as { createSyncApi(): Pick<SyncApi, 'myInvitations'> };
    vi.spyOn(apiHost, 'createSyncApi').mockImplementation(() => ({ myInvitations }));

    await plugin.checkInvitations();
    expect(plugin.getInvitations()).toEqual([oldInvitation]);
    (Notice as unknown as { messages: string[] }).messages.length = 0;

    await plugin.updateSettings({ serviceUrl: 'https://new-service.example.test/' });

    expect(plugin.getInvitations()).toEqual([]);
    expect(services).toEqual([BASE, 'https://new-service.example.test/']);
    newResponse.resolve({ invitations: [newInvitation] });
    await flush();
    expect(plugin.getInvitations()).toEqual([newInvitation]);
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'New owner wants to share New service vault with you as editor',
    ]);
    plugin.onunload();
  });

  it('leave confirms, calls the API, then runs the access-lost path with left wording', async () => {
    const { plugin } = setupPlugin();
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const leave = vi.fn(async () => undefined);
    const apiHost = plugin as unknown as { createSyncApi(): { leave(vaultId: string): Promise<void> } };
    vi.spyOn(apiHost, 'createSyncApi').mockReturnValue({ leave });
    const check = vi.fn(async () => 'lost' as const);
    plugin.syncEngine = {
      accessMonitor: { check },
      accessSettled: Promise.resolve(),
    } as unknown as SyncEngine;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as { handler: () => void };
      confirm.handler();
    });

    await plugin.leaveSharedVault();

    expect(leave).toHaveBeenCalledExactlyOnceWith(binding.vaultId);
    expect(check).toHaveBeenCalledExactlyOnceWith('left');
  });

  it('reports local Leave cleanup separately after the server mutation succeeds', async () => {
    const { plugin } = setupPlugin();
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const leave = vi.fn(async () => undefined);
    const apiHost = plugin as unknown as { createSyncApi(): { leave(vaultId: string): Promise<void> } };
    vi.spyOn(apiHost, 'createSyncApi').mockReturnValue({ leave });
    const cleanup = deferred<void>();
    const engine = {
      accessMonitor: { check: vi.fn() },
      accessSettled: Promise.resolve(),
    } as unknown as SyncEngine;
    vi.mocked(engine.accessMonitor!.check).mockImplementation(async () => {
      engine.accessSettled = cleanup.promise;
      return 'lost';
    });
    plugin.syncEngine = engine;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as {
        handler: () => void;
      };
      confirm.handler();
    });

    const leaving = plugin.leaveSharedVault();
    await flush();
    cleanup.reject(new Error('trash unavailable'));
    await leaving;

    expect(leave).toHaveBeenCalledExactlyOnceWith(binding.vaultId);
    expect((Notice as unknown as { messages: string[] }).messages.at(-1)).toBe(
      'You left Research, but cleanup on this device did not finish. Restart Obsidian to try again.',
    );
    expect((Notice as unknown as { messages: string[] }).messages).not.toContain(
      'Could not leave Research. Try again.',
    );
  });

  it('reports a server Leave failure without starting local cleanup', async () => {
    const { plugin } = setupPlugin();
    const binding: Binding = {
      serviceUrl: BASE, vaultId: VAULT_ID, vaultName: 'Research', userId: USER_ID, boundAt: 1,
      role: 'viewer', ownerName: 'Owner',
    };
    Object.assign(plugin as unknown as Record<string, unknown>, { syncBinding: binding });
    const leave = vi.fn(async () => { throw new Error('offline'); });
    const apiHost = plugin as unknown as { createSyncApi(): { leave(vaultId: string): Promise<void> } };
    vi.spyOn(apiHost, 'createSyncApi').mockReturnValue({ leave });
    const check = vi.fn(async () => 'lost' as const);
    plugin.syncEngine = {
      accessMonitor: { check },
      accessSettled: Promise.resolve(),
    } as unknown as SyncEngine;
    const originalOpen = Modal.prototype.open;
    vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
      originalOpen.call(this);
      const confirm = (this.contentEl as unknown as FakeEl).settings[0]?.controls[1] as unknown as {
        handler: () => void;
      };
      confirm.handler();
    });

    await plugin.leaveSharedVault();

    expect(leave).toHaveBeenCalledExactlyOnceWith(binding.vaultId);
    expect(check).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages.at(-1))
      .toBe('Could not leave Research. Try again.');
  });
});
