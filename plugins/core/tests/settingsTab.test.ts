import { describe, expect, it, vi } from 'vitest';
import type { App, Setting as ObsidianSetting } from 'obsidian';

import type AkashicRecordsPlugin from '../src/main';
import type { SessionState } from '../src/account/session';
import { DEFAULT_SETTINGS, type CoreSettings } from '../src/settings';
import { AkashicSettingTab, type SettingRow } from '../src/ui/SettingsTab';
import { FakeEl, Setting } from './stubs/obsidian';

const ROW_NAMES = ['Service URL', 'Account', 'Device name'];

function setup(initialSession: SessionState = { kind: 'signed_out' }) {
  const listeners = new Set<() => void>();
  let session = initialSession;
  const plugin = {
    settings: { ...DEFAULT_SETTINGS, serviceUrl: 'https://api.example.test', deviceName: 'iPad' },
    updateSettings: vi.fn(async (patch: Partial<CoreSettings>) => Object.assign(plugin.settings, patch)),
    prepareSignIn: vi.fn(async () => undefined),
    signIn: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    sessions: {
      getState: () => session,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const tab = new AkashicSettingTab({} as App, plugin as unknown as AkashicRecordsPlugin);
  return {
    plugin,
    tab,
    setSession(next: SessionState) {
      session = next;
      for (const listener of listeners) listener();
    },
  };
}

function renderDeclaratively(definitions: SettingRow[]): Setting[] {
  return definitions.map((definition) => {
    const setting = new Setting().setName(definition.name).setDesc(definition.desc);
    definition.render(setting as unknown as ObsidianSetting);
    return setting;
  });
}

describe('settings tab', () => {
  it('settings have only sign-in, server and device rows', () => {
    const { tab } = setup();
    const definitions = tab.getSettingDefinitions();

    expect(definitions.map(({ name }) => name)).toEqual(ROW_NAMES);
    expect(definitions.every(({ desc }) => desc === '')).toBe(true);

    tab.display();
    const imperative = (tab.containerEl as unknown as FakeEl).settings;
    expect(imperative.map((setting) => setting.nameEl.text)).toEqual(ROW_NAMES);
  });

  it('keeps the sign-in, server and device controls working', async () => {
    const { plugin, tab, setSession } = setup();
    const [server, account, device] = renderDeclaratively(tab.getSettingDefinitions());

    expect(server?.controls[0]).toMatchObject({ value: 'https://api.example.test' });
    expect(account?.controls[0]).toMatchObject({ label: 'Sign in' });
    expect(device?.controls[0]).toMatchObject({ value: 'iPad' });

    await (server?.controls[0] as unknown as { handler(value: string): Promise<void> })
      .handler('https://new.example.test');
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ serviceUrl: 'https://new.example.test' });
    (account?.controls[0] as unknown as { handler(): void }).handler();
    expect(plugin.signIn).toHaveBeenCalledOnce();
    await (device?.controls[0] as unknown as { handler(value: string): Promise<void> }).handler('Phone');
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ deviceName: 'Phone' });

    setSession({
      kind: 'signed_in',
      user: { id: '1'.repeat(32), email: null, display_name: 'Alex', role: 'member' },
      deviceSessionId: '2'.repeat(32),
      deviceName: 'Phone',
    });
    expect(account?.controls[0]).toMatchObject({ label: 'Sign out' });
  });
});
