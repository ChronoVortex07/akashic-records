import { describe, expect, it, vi } from 'vitest';
import type { App, Setting as ObsidianSetting } from 'obsidian';
import type AkashicRecordsPlugin from '../src/main';
import type { ConnectionSnapshot } from '../src/client/connection';
import { DEFAULT_SETTINGS, type CoreSettings } from '../src/settings';
import { AkashicSettingTab, type SettingRow } from '../src/ui/SettingsTab';
import { FakeEl, Setting, type FakeControl } from './stubs/obsidian';

const ROW_NAMES = ['Service URL', 'Access token', 'Connection timeout', 'Test connection'];

function setup(settings: Partial<CoreSettings> = {}) {
  const listeners = new Set<() => void>();
  const snapshot: ConnectionSnapshot = { kind: 'idle', baseUrl: 'https://kapi.example.test', message: 'Ready to test.' };
  const plugin = {
    settings: { ...DEFAULT_SETTINGS, ...settings },
    updateSettings: vi.fn(async (patch: Partial<CoreSettings>) => {
      Object.assign(plugin.settings, patch);
    }),
    testConnection: vi.fn(async () => {}),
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
  return { tab, plugin, listeners };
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
  it('declares its settings for Obsidian 1.13+ search', () => {
    const defs = setup().tab.getSettingDefinitions();
    expect(defs.map((d) => d.name)).toEqual(ROW_NAMES);
    for (const def of defs) {
      expect(def.desc.length).toBeGreaterThan(10);
      expect(typeof def.render).toBe('function');
    }
  });

  it('builds the same rows through display() (Obsidian < 1.13) and the definitions (1.13+)', () => {
    const settings = { serviceUrl: 'https://kapi.example.test', tokenSecretName: 'ipad', timeoutSeconds: 25 };
    const imperative = summary(renderImperatively(setup(settings).tab));
    const declarative = summary(renderDeclaratively(setup(settings).tab.getSettingDefinitions()).settings);
    expect(imperative.map((r) => r.name)).toEqual(ROW_NAMES);
    expect(declarative).toEqual(imperative);
    expect(imperative[0]?.controls).toEqual([['FakeText', 'https://kapi.example.test']]);
    expect(imperative[1]?.controls).toEqual([['SecretComponent', 'ipad']]);
    expect(imperative[2]?.controls).toEqual([['FakeSlider', 25]]);
    expect(imperative[3]?.controls).toEqual([
      ['FakeButton', 'Test connection'],
      ['FakeButton', 'Cancel'],
    ]);
    expect(imperative[3]?.desc).toContain('Ready to test.');
  });

  it('reads settings when a row renders, not when Obsidian indexes the definitions', () => {
    const { tab, plugin } = setup({ serviceUrl: 'https://old.example.test' });
    const defs = tab.getSettingDefinitions(); // Obsidian 1.13+ calls this once, from addSettingTab()
    plugin.settings.serviceUrl = 'https://new.example.test';
    const [url] = renderDeclaratively(defs).settings;
    expect(url?.controls[0]).toMatchObject({ value: 'https://new.example.test' });
  });

  it('releases the status subscription when Obsidian 1.13+ tears the rows down', () => {
    const { tab, listeners } = setup();
    const { cleanups } = renderDeclaratively(tab.getSettingDefinitions());
    expect(listeners.size).toBe(1);
    for (const cleanup of cleanups) cleanup();
    expect(listeners.size).toBe(0);
  });

  it('releases the status subscription on re-display and hide (Obsidian < 1.13)', () => {
    const { tab, listeners } = setup();
    tab.display();
    tab.display();
    expect(listeners.size).toBe(1);
    tab.hide();
    expect(listeners.size).toBe(0);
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
    const [, token, timeout, test] = renderDeclaratively(tab.getSettingDefinitions()).settings;
    type Fires<T> = { handler: (v: T) => unknown };
    await (token!.controls[0] as unknown as Fires<string | null>).handler(null);
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ tokenSecretName: '' });
    await (token!.controls[0] as unknown as Fires<string>).handler('ipad');
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ tokenSecretName: 'ipad' });
    await (timeout!.controls[0] as unknown as Fires<number>).handler(30);
    expect(plugin.updateSettings).toHaveBeenLastCalledWith({ timeoutSeconds: 30 });
    (test!.controls[0] as unknown as { handler: () => void }).handler();
    expect(plugin.testConnection).toHaveBeenCalledTimes(1);
    (test!.controls[1] as unknown as { handler: () => void }).handler();
    expect(plugin.connection.cancel).toHaveBeenCalledTimes(1);
  });
});
