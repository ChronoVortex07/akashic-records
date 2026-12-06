import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { Modal, Vault, type App, type PluginManifest } from 'obsidian';
import AkashicRecordsPlugin from '../src/main';
import type { SyncApi } from '../src/sync/api';
import type { SyncEngine } from '../src/sync/engine';
import type { Binding } from '../src/sync/store';
import { ShareModal } from '../src/ui/ShareModal';
import { FakeEl, Setting } from './stubs/obsidian';
import { BASE, flush } from './helpers';

const VAULT_ID = '1'.repeat(32);
const USER_ID = '2'.repeat(32);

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
      .toContain("Copies already on someone's device can't be recalled.");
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

  it('hides plugin write actions from a viewer file menu and commands', async () => {
    const { plugin, workspaceHandlers, setActiveFile } = setupPlugin();
    await plugin.onload();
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
    plugin.syncEngine = { badgeFor: () => null } as unknown as SyncEngine;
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

    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).not.toContain('Show version history');
    const commands = (plugin as unknown as {
      commands: Array<{ id: string; checkCallback?: (checking: boolean) => boolean | void }>;
    }).commands;
    expect(commands.find(({ id }) => id === 'show-version-history')?.checkCallback?.(true)).toBe(false);
    expect(commands.find(({ id }) => id === 'open-trash')?.checkCallback?.(true)).toBe(false);

    binding.role = 'editor';
    workspaceHandlers.get('file-menu')?.(menu, { path }, 'file-explorer');
    expect(titles).toContain('Show version history');
    expect(commands.find(({ id }) => id === 'show-version-history')?.checkCallback?.(true)).toBe(true);
    plugin.syncEngine = null;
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
});
