import { describe, expect, it, vi } from 'vitest';
import type { App, Setting as ObsidianSetting } from 'obsidian';

import type AkashicRecordsPlugin from '../src/main';
import type { SessionState } from '../src/account/session';
import { DEFAULT_SETTINGS, effectiveMobileDownloadBytes, type CoreSettings } from '../src/settings';
import { AkashicSettingTab, type SettingRow } from '../src/ui/SettingsTab';
import { FakeEl, Setting, type FakeControl } from './stubs/obsidian';

const ROW_NAMES = ['Service URL', 'Account', 'Device name', 'Share linked files automatically'];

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
    listeners,
    setSession(next: SessionState) {
      session = next;
      for (const listener of listeners) listener();
    },
  };
}

function renderDeclaratively(definitions: SettingRow[]) {
  const cleanups: Array<() => void> = [];
  const settings = definitions.map((definition) => {
    const setting = new Setting().setName(definition.name).setDesc(definition.desc);
    const cleanup = definition.render(setting as unknown as ObsidianSetting);
    if (cleanup) cleanups.push(cleanup);
    return setting;
  });
  return { settings, cleanups };
}

function renderImperatively(tab: AkashicSettingTab): Setting[] {
  tab.display();
  return (tab.containerEl as unknown as FakeEl).settings;
}

const summary = (settings: Setting[]) => settings.map((setting) => ({
  name: setting.nameEl.text,
  desc: setting.descEl.textContent,
  controls: setting.controls.map((control: FakeControl) => [
    control.constructor.name,
    'label' in control ? control.label : control.value,
  ]),
}));

describe('settings tab', () => {
  it('clamps the effective mobile threshold to the live server file limit', () => {
    expect(effectiveMobileDownloadBytes(128, 20 * 1_048_576, 64 * 1_048_576)).toBe(64 * 1_048_576);
    expect(effectiveMobileDownloadBytes(null, 80 * 1_048_576, 64 * 1_048_576)).toBe(64 * 1_048_576);
  });

  it('lists the four settings without helper text', () => {
    const { tab } = setup();
    const definitions = tab.getSettingDefinitions();

    expect(definitions.map(({ name }) => name)).toEqual(ROW_NAMES);
    expect(definitions.every(({ desc }) => desc === '')).toBe(true);

    tab.display();
    const imperative = (tab.containerEl as unknown as FakeEl).settings;
    expect(imperative.map((setting) => setting.nameEl.text)).toEqual(ROW_NAMES);
  });

  it('builds the same rows through display() and the definitions', () => {
    const imperative = summary(renderImperatively(setup().tab));
    const declarative = summary(renderDeclaratively(setup().tab.getSettingDefinitions()).settings);

    expect(declarative).toEqual(imperative);
    expect(imperative).toEqual([
      { name: 'Service URL', desc: '', controls: [['FakeText', 'https://api.example.test']] },
      { name: 'Account', desc: 'Not signed in', controls: [['FakeButton', 'Sign in']] },
      { name: 'Device name', desc: '', controls: [['FakeText', 'iPad']] },
      { name: 'Share linked files automatically', desc: '', controls: [['FakeToggle', false]] },
    ]);
  });

  it('reads automatic sharing at render time and lets the user turn it off', async () => {
    const { tab, plugin } = setup();
    const definitions = tab.getSettingDefinitions();
    plugin.settings.shareLinkedFilesAutomatically = true;
    const toggle = renderDeclaratively(definitions).settings[3]?.controls[0];
    expect(toggle).toMatchObject({ value: true });
    await (toggle as { handler(value: boolean): Promise<void> }).handler(false);
    expect(plugin.updateSettings).toHaveBeenCalledExactlyOnceWith({ shareLinkedFilesAutomatically: false });
  });

  it('reads settings when a row renders, not when definitions are indexed', () => {
    const { tab, plugin } = setup();
    const definitions = tab.getSettingDefinitions();
    plugin.settings.serviceUrl = 'https://new.example.test';
    plugin.settings.deviceName = 'Phone';

    const [url, , device] = renderDeclaratively(definitions).settings;

    expect(url?.controls[0]).toMatchObject({ value: 'https://new.example.test' });
    expect(device?.controls[0]).toMatchObject({ value: 'Phone' });
  });

  it('prepares sign-in through both rendering paths', () => {
    for (const render of [
      (tab: AkashicSettingTab) => renderImperatively(tab),
      (tab: AkashicSettingTab) => renderDeclaratively(tab.getSettingDefinitions()).settings,
    ]) {
      const { tab, plugin } = setup();
      render(tab);
      expect(plugin.prepareSignIn).toHaveBeenCalledOnce();
    }
  });

  it('releases the account subscription on declarative teardown', () => {
    const { tab, listeners } = setup();
    const { cleanups } = renderDeclaratively(tab.getSettingDefinitions());
    expect(listeners.size).toBe(1);

    for (const cleanup of cleanups) cleanup();

    expect(listeners.size).toBe(0);
  });

  it('releases the account subscription on display refresh and hide', () => {
    const { tab, listeners } = setup();
    tab.display();
    tab.display();
    expect(listeners.size).toBe(1);

    tab.hide();

    expect(listeners.size).toBe(0);
  });

  it('shows invalid URL feedback through both rendering paths', async () => {
    for (const render of [
      (tab: AkashicSettingTab) => renderImperatively(tab),
      (tab: AkashicSettingTab) => renderDeclaratively(tab.getSettingDefinitions()).settings,
    ]) {
      const { tab, plugin } = setup();
      const url = render(tab)[0]!;
      const input = url.controls[0] as unknown as { handler(value: string): Promise<void> };
      const feedback = () => url.descEl.find('akashic-error')?.text;
      expect(feedback()).toBe('');

      await input.handler('http://api.example.test');
      expect(feedback()).toMatch(/https/);
      await input.handler('  https://api.example.test  ');

      expect(feedback()).toBe('');
      expect(plugin.updateSettings).toHaveBeenLastCalledWith({ serviceUrl: 'https://api.example.test' });
    }
  });

  it('keeps the sign-in, server and device controls working', async () => {
    const { plugin, tab, setSession } = setup();
    const [server, account, device] = renderDeclaratively(tab.getSettingDefinitions()).settings;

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

  it('signs out from the account row when a session is present', () => {
    const session: SessionState = {
      kind: 'signed_in',
      user: { id: '1'.repeat(32), email: null, display_name: 'Alex', role: 'member' },
      deviceSessionId: '2'.repeat(32),
      deviceName: 'Phone',
    };
    const { plugin, tab } = setup(session);
    const account = renderDeclaratively(tab.getSettingDefinitions()).settings[1]!;

    (account.controls[0] as unknown as { handler(): void }).handler();

    expect(plugin.signOut).toHaveBeenCalledOnce();
  });
});
