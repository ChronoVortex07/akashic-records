import { describe, expect, it, vi } from 'vitest';
import { Notice, type App, type Setting as ObsidianSetting } from 'obsidian';
import type AkashicRecordsPlugin from '../src/main';
import type { SessionState } from '../src/account/session';
import type { ConnectionSnapshot } from '../src/client/connection';
import { DEFAULT_SETTINGS, effectiveMobileDownloadBytes, type CoreSettings } from '../src/settings';
import type { Invitation, VaultInfo } from '../src/sync/contract';
import type { SyncSectionState } from '../src/ui/SyncSection';
import { AkashicSettingTab, type SettingRow } from '../src/ui/SettingsTab';
import { FakeEl, Setting, type FakeControl } from './stubs/obsidian';

const ROW_NAMES = [
  'Service URL', 'Account', 'Enter sign-in code', 'Signed-in devices', 'Device name', 'Timeout', 'Test connection',
  'Sync', 'People with access', 'Invitations', 'Storage', 'Attachments', 'Not synced', 'Notes needing attention',
  'Mobile download threshold',
];

function setup(settings: Partial<CoreSettings> = {}, initialSession: SessionState = { kind: 'signed_out' }) {
  const listeners = new Set<() => void>();
  let sessionState = initialSession;
  let syncState: SyncSectionState = sessionState.kind === 'signed_in'
    ? { kind: 'unbound' }
    : { kind: 'signed-out' };
  let invitations: Invitation[] = [];
  let snapshot: ConnectionSnapshot = { kind: 'idle', baseUrl: 'https://kapi.example.test', message: 'Ready to test.' };
  const plugin = {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    updateSettings: vi.fn(async (patch: Partial<CoreSettings>) => {
      Object.assign(plugin.settings, patch);
    }),
    signIn: vi.fn(async () => {}),
    signOut: vi.fn(async () => {}),
    openSignInCodeModal: vi.fn(),
    openDevicesModal: vi.fn(),
    testConnection: vi.fn(async () => {}),
    prepareSignIn: vi.fn(async () => {}),
    getSyncSectionState: () => syncState,
    subscribeSyncUi: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    openBindModal: vi.fn(),
    turnOffSync: vi.fn(async () => {}),
    cancelSyncSetup: vi.fn(async () => {}),
    getNotSyncedFiles: vi.fn(async () => []),
    downloadAllFiles: vi.fn(async () => {}),
    openShareModal: vi.fn(),
    leaveSharedVault: vi.fn(async () => {}),
    getInvitations: () => invitations,
    checkInvitations: vi.fn(async () => {}),
    acceptInvitation: vi.fn(async (id: string): Promise<VaultInfo> => {
      invitations = invitations.filter((entry) => entry.id !== id);
      return { id: '9'.repeat(32), name: 'Accepted vault', role: 'editor', ownerName: 'Alex' };
    }),
    declineInvitation: vi.fn(async (id: string) => {
      invitations = invitations.filter((entry) => entry.id !== id);
    }),
    subscribeInvitations: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    sessions: {
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      getState: () => sessionState,
    },
    connection: {
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      getSnapshot: () => snapshot,
      cancel: vi.fn(),
    },
  };
  const tab = new AkashicSettingTab({} as App, plugin as unknown as AkashicRecordsPlugin);
  return {
    tab,
    plugin,
    listeners,
    setSessionState: (state: SessionState) => {
      sessionState = state;
      syncState = state.kind === 'signed_in' ? { kind: 'unbound' } : { kind: 'signed-out' };
      for (const listener of listeners) listener();
    },
    setSyncState: (state: SyncSectionState) => {
      syncState = state;
      for (const listener of listeners) listener();
    },
    setInvitations: (value: Invitation[]) => {
      invitations = value;
      for (const listener of listeners) listener();
    },
    setSnapshot: (value: ConnectionSnapshot) => {
      snapshot = value;
      for (const listener of listeners) listener();
    },
  };
}

/** What Obsidian 1.13+ does with a render definition (read from the 1.15.1 app): name, desc, then render(setting). */
function renderDeclaratively(defs: SettingRow[]) {
  const cleanups: (() => void)[] = [];
  const settings = defs.map((def) => {
    const setting = new Setting().setName(def.name).setDesc(def.desc);
    const cleanup = def.render(setting as unknown as ObsidianSetting);
    if (cleanup) cleanups.push(cleanup);
    return setting;
  });
  return { settings, cleanups };
}

function renderImperatively(tab: AkashicSettingTab): Setting[] {
  tab.display();
  return (tab.containerEl as unknown as FakeEl).settings;
}

const summary = (settings: Setting[]) =>
  settings.map((s) => ({
    name: s.nameEl.text,
    desc: s.descEl.textContent,
    controls: s.controls.map((c: FakeControl) => [c.constructor.name, 'label' in c ? c.label : c.value]),
  }));

describe('settings tab', () => {
  it('clamps the effective mobile threshold to the live server file limit', () => {
    expect(effectiveMobileDownloadBytes(128, 20 * 1_048_576, 64 * 1_048_576)).toBe(64 * 1_048_576);
    expect(effectiveMobileDownloadBytes(null, 80 * 1_048_576, 64 * 1_048_576)).toBe(64 * 1_048_576);
  });

  it('declares its settings for Obsidian 1.13+ search', () => {
    const defs = setup().tab.getSettingDefinitions();
    expect(defs.map((d) => d.name)).toEqual(ROW_NAMES);
    for (const def of defs) {
      expect(def.desc.length).toBeGreaterThan(10);
      expect(typeof def.render).toBe('function');
    }
  });

  it('builds the same rows through display() (Obsidian < 1.13) and the definitions (1.13+)', () => {
    const settings = { serviceUrl: 'https://kapi.example.test', deviceName: 'Alex’s iPad', timeoutSeconds: 25 };
    const imperative = summary(renderImperatively(setup(settings).tab));
    const declarative = summary(renderDeclaratively(setup(settings).tab.getSettingDefinitions()).settings);
    expect(imperative.map((r) => r.name)).toEqual(ROW_NAMES);
    expect(declarative).toEqual(imperative);
    expect(imperative[0]?.controls).toEqual([['FakeText', 'https://kapi.example.test']]);
    expect(imperative[1]?.controls).toEqual([['FakeButton', 'Sign in']]);
    expect(imperative[2]?.controls).toEqual([['FakeButton', 'Enter code']]);
    expect(imperative[3]?.controls).toEqual([['FakeButton', 'Manage devices']]);
    expect(imperative[4]?.controls).toEqual([['FakeText', 'Alex’s iPad']]);
    expect(imperative[5]?.controls).toEqual([['FakeSlider', 25]]);
    expect(imperative[6]?.controls).toEqual([
      ['FakeButton', 'Test connection'],
      ['FakeButton', 'Cancel'],
    ]);
    const byName = (name: string) => imperative.find((row) => row.name === name)!;
    expect(byName('Sync').controls).toEqual([
      ['FakeButton', 'Turn on sync…'],
      ['FakeButton', 'Leave'],
    ]);
    expect(byName('People with access').controls).toEqual([['FakeButton', 'Manage access']]);
    expect(byName('Invitations').controls).toEqual([]);
    expect(byName('Storage').controls).toEqual([]);
    expect(byName('Attachments').controls).toEqual([['FakeButton', 'Download all']]);
    expect(byName('Not synced').controls).toEqual([]);
    expect(byName('Notes needing attention').controls).toEqual([]);
    expect(byName('Mobile download threshold').controls).toEqual([['FakeText', '']]);
    expect(imperative.some((row) => row.name === 'Access token')).toBe(false);
    expect(imperative.flatMap((row) => row.controls).some(([control]) => control === 'SecretComponent')).toBe(false);
  });

  it('reads settings when a row renders, not when Obsidian indexes the definitions', () => {
    const { tab, plugin } = setup({ serviceUrl: 'https://old.example.test' });
    const defs = tab.getSettingDefinitions(); // Obsidian 1.13+ calls this once, from addSettingTab()
    plugin.settings.serviceUrl = 'https://new.example.test';
    plugin.settings.deviceName = 'Phone';
    const [url, , , , device] = renderDeclaratively(defs).settings;
    expect(url?.controls[0]).toMatchObject({ value: 'https://new.example.test' });
    expect(device?.controls[0]).toMatchObject({ value: 'Phone' });
  });

  it('prepares sign-in when either settings rendering path is shown', () => {
    for (const render of [
      (tab: AkashicSettingTab) => renderImperatively(tab),
      (tab: AkashicSettingTab) => renderDeclaratively(tab.getSettingDefinitions()).settings,
    ]) {
      const { tab, plugin } = setup();
      render(tab);
      expect(plugin.prepareSignIn).toHaveBeenCalledTimes(1);
    }
  });

  it('releases the account subscription when Obsidian 1.13+ tears the rows down', () => {
    const { tab, listeners } = setup();
    const { cleanups } = renderDeclaratively(tab.getSettingDefinitions());
    expect(listeners.size).toBe(10);
    for (const cleanup of cleanups) cleanup();
    expect(listeners.size).toBe(0);
  });

  it('releases the account and connection subscriptions on re-display and hide (Obsidian < 1.13)', () => {
    const { tab, listeners } = setup();
    tab.display();
    tab.display();
    expect(listeners.size).toBe(10);
    tab.hide();
    expect(listeners.size).toBe(0);
  });

  it('updates the account row when the session state changes', () => {
    const { tab, setSessionState } = setup();
    const account = renderDeclaratively(tab.getSettingDefinitions()).settings[1]!;
    expect(account.descEl.textContent).toContain('Not signed in');
    expect(account.controls[0]).toMatchObject({ label: 'Sign in' });

    setSessionState({
      kind: 'signed_in',
      user: { id: 'user-1', email: 'alex@example.com', display_name: 'Alex', role: 'member' },
      deviceSessionId: 'device-1', deviceName: 'Device',
    });

    expect(account.descEl.textContent).toContain('Alex (alex@example.com)');
    expect(account.controls[0]).toMatchObject({ label: 'Sign out' });
  });

  it('renders the connected Account line in both paths and releases the row subscription', () => {
    for (const renderingPath of ['display', 'definitions'] as const) {
      const { tab, listeners, setSnapshot } = setup();
      const rendered = renderingPath === 'display'
        ? { settings: renderImperatively(tab), cleanups: [() => tab.hide()] }
        : renderDeclaratively(tab.getSettingDefinitions());
      const connection = rendered.settings[6]!;
      expect(connection.descEl.textContent).toContain('Service URL https://kapi.example.test');
      expect(connection.descEl.textContent).toContain('State Not checked');
      expect(connection.descEl.textContent).toContain('Details Ready to test.');

      setSnapshot({
        kind: 'connected',
        baseUrl: 'https://kapi.example.test',
        message: 'Connected to cvms02',
        lastSuccess: {
          at: Date.now(), latencyMs: 42, apiVersion: '2.0',
          service: { name: 'knowledge-api', instance: 'cvms02', version: '0.2.0-beta.2' },
          account: 'Owner (owner@example.com) on Android phone',
        },
      });
      expect(connection.descEl.textContent).toContain('Details Connected to cvms02');
      expect(connection.descEl.textContent).toContain('Account Owner (owner@example.com) on Android phone');

      for (const cleanup of rendered.cleanups) cleanup();
      expect(listeners.size).toBe(0);
    }
  });

  it('validates the service URL as it is typed, in both rendering paths', async () => {
    for (const render of [
      (tab: AkashicSettingTab) => renderImperatively(tab),
      (tab: AkashicSettingTab) => renderDeclaratively(tab.getSettingDefinitions()).settings,
    ]) {
      const { tab, plugin } = setup();
      const url = render(tab)[0]!;
      const input = url.controls[0] as unknown as { handler: (v: string) => Promise<void> };
      const feedback = () => url.descEl.find('akashic-error')?.text;
      expect(feedback()).toBe('');
      await input.handler('http://kapi.example.test');
      expect(feedback()).toMatch(/https/);
      await input.handler('  https://kapi.example.test  ');
      expect(feedback()).toBe('');
      expect(plugin.updateSettings).toHaveBeenLastCalledWith({ serviceUrl: 'https://kapi.example.test' });
    }
  });

  it('writes every control through the plugin', async () => {
    const { tab, plugin } = setup();
    const [, account, code, devices, device, timeout, connection] = renderDeclaratively(tab.getSettingDefinitions()).settings;
    type Fires<T> = { handler: (v: T) => unknown };
    (account!.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.signIn).toHaveBeenCalledTimes(1);
    (code!.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.openSignInCodeModal).toHaveBeenCalledTimes(1);
    (devices!.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.openDevicesModal).toHaveBeenCalledTimes(1);
    await (device!.controls[0] as unknown as Fires<string>).handler('Phone');
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ deviceName: 'Phone' });
    await (timeout!.controls[0] as unknown as Fires<number>).handler(30);
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ timeoutSeconds: 30 });
    (connection!.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.testConnection).toHaveBeenCalledTimes(1);
    (connection!.controls[1] as unknown as { handler: () => void }).handler();
    expect(plugin.connection.cancel).toHaveBeenCalledTimes(1);
  });

  it('signs out from the account row when a session is present', () => {
    const session: SessionState = {
      kind: 'signed_in',
      user: { id: 'user-1', email: null, display_name: 'Alex', role: 'member' },
      deviceSessionId: 'device-1', deviceName: 'Device',
    };
    const { tab, plugin } = setup({}, session);
    const account = renderDeclaratively(tab.getSettingDefinitions()).settings[1]!;
    (account.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.signOut).toHaveBeenCalledTimes(1);
  });

  it.each(['editor', 'viewer'] as const)('hides share actions for a %s binding', (role) => {
    const session: SessionState = {
      kind: 'signed_in',
      user: { id: 'user-1', email: null, display_name: 'Alex', role: 'member' },
      deviceSessionId: 'device-1', deviceName: 'Device',
    };
    const { tab, setSyncState } = setup({}, session);
    setSyncState({
      kind: 'bound',
      binding: {
        serviceUrl: 'https://service.test', vaultId: '1'.repeat(32), vaultName: 'Research',
        userId: 'user-1', boundAt: 1, role, ownerName: 'Owner',
      },
      status: {
        state: 'off', queued: 0, notSynced: [], pendingDocumentUpdates: 0, documentFailures: [],
        files: { transfer: null, queued: 0, placeholders: [], incoming: [], tooLarge: [], storage: null,
          quotaBlocked: null, maxFileBytes: 1 },
        filesSummary: null,
      },
    });

    const rows = renderDeclaratively(tab.getSettingDefinitions()).settings;
    const people = rows.find((row) => row.nameEl.text === 'People with access')!;
    const sync = rows.find((row) => row.nameEl.text === 'Sync')!;
    expect(people.settingEl.cls).toContain('akashic-hidden');
    expect(sync.descEl.textContent).toContain(`Research — shared by Owner · you are ${role}`);
    expect(sync.controls).toContainEqual(expect.objectContaining({ label: 'Leave' }));
  });

  it('accepts and declines invitations, refreshes, and shows empty-vault instructions', async () => {
    const session: SessionState = {
      kind: 'signed_in',
      user: { id: 'user-1', email: null, display_name: 'Alex', role: 'member' },
      deviceSessionId: 'device-1', deviceName: 'Device',
    };
    const { tab, plugin, setInvitations } = setup({}, session);
    setInvitations([
      { id: '1'.repeat(32), vaultId: '2'.repeat(32), vaultName: 'One', fromName: 'Owner one',
        role: 'editor', createdAt: '2026-12-05T00:00:00Z' },
      { id: '3'.repeat(32), vaultId: '4'.repeat(32), vaultName: 'Two', fromName: 'Owner two',
        role: 'viewer', createdAt: '2026-12-05T00:00:00Z' },
    ]);
    const invitationRow = renderDeclaratively(tab.getSettingDefinitions()).settings
      .find((row) => row.nameEl.text === 'Invitations')!;
    expect(plugin.checkInvitations).toHaveBeenCalledOnce();

    let invitationSettings = invitationRow.descEl.settings;
    await (invitationSettings[0]?.controls[0] as unknown as { handler: () => Promise<void> }).handler();
    expect(plugin.acceptInvitation).toHaveBeenCalledExactlyOnceWith('1'.repeat(32));
    expect(invitationRow.descEl.settings.find((row) => row.nameEl.text === 'Accepted vault accepted')
      ?.descEl.textContent).toContain(
      'A shared vault opens only in an empty Obsidian vault. Create a new vault for it.',
    );

    invitationSettings = invitationRow.descEl.settings;
    const declined = invitationSettings.find((row) => row.nameEl.text === 'Owner two wants to share Two with you as viewer')!;
    await (declined.controls[1] as unknown as { handler: () => Promise<void> }).handler();
    expect(plugin.declineInvitation).toHaveBeenCalledExactlyOnceWith('3'.repeat(32));
    expect(plugin.checkInvitations).toHaveBeenCalledTimes(3);
  });

  it.each(['accepted', 'declined'] as const)(
    'keeps a successfully %s invitation settled when refreshing fails',
    async (answer) => {
      (Notice as unknown as { messages: string[] }).messages.length = 0;
      const session: SessionState = {
        kind: 'signed_in',
        user: { id: 'user-1', email: null, display_name: 'Alex', role: 'member' },
        deviceSessionId: 'device-1', deviceName: 'Device',
      };
      const { tab, plugin, setInvitations } = setup({}, session);
      const id = '1'.repeat(32);
      const vault: VaultInfo = {
        id: '2'.repeat(32), name: 'Shared research', role: 'editor', ownerName: 'Owner',
      };
      setInvitations([{
        id, vaultId: vault.id, vaultName: vault.name, fromName: 'Owner',
        role: 'editor', createdAt: '2026-12-05T00:00:00Z',
      }]);
      plugin.acceptInvitation.mockResolvedValueOnce(vault);
      plugin.declineInvitation.mockResolvedValueOnce(undefined);
      const invitationRow = renderDeclaratively(tab.getSettingDefinitions()).settings
        .find((row) => row.nameEl.text === 'Invitations')!;
      const invitation = invitationRow.descEl.settings.find((row) =>
        row.nameEl.text === 'Owner wants to share Shared research with you as editor')!;
      const control = answer === 'accepted' ? invitation.controls[0] : invitation.controls[1];
      plugin.checkInvitations.mockRejectedValueOnce(new Error('offline'));

      await (control as unknown as { handler: () => Promise<void> }).handler();

      expect(control).toMatchObject({ disabled: true });
      expect(invitationRow.descEl.settings).not.toContainEqual(expect.objectContaining({
        nameEl: expect.objectContaining({ text: 'Owner wants to share Shared research with you as editor' }),
      }));
      if (answer === 'accepted') {
        expect(invitationRow.descEl.settings.find((row) => row.nameEl.text === 'Shared research accepted')
          ?.descEl.textContent).toContain(
          'A shared vault opens only in an empty Obsidian vault. Create a new vault for it.',
        );
      }
      expect((Notice as unknown as { messages: string[] }).messages).toEqual([
        `The invitation was ${answer}, but the invitations list could not be refreshed. Try again.`,
      ]);
    },
  );
});
