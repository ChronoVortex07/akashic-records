import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Notice, requestUrl } from 'obsidian';
import type { App, PluginManifest } from 'obsidian';
import AkashicRecordsPlugin from '../src/main';
import { pendingSecretName } from '../src/account/session';
import { BASE } from './helpers';

const INSTALL_ID = '0123456789abcdef';
const PENDING_STATE = 's'.repeat(32);
const USER = {
  id: '22222222222222222222222222222222',
  email: 'alex@example.com',
  display_name: 'Alex',
  role: 'member',
};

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
  const app = {
    pluginData: { serviceUrl: BASE, deviceName: 'Linux desktop', timeoutSeconds: 10 },
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: (name: string, value: string) => secrets.set(name, value),
    },
    loadLocalStorage: vi.fn<() => string | null>(() => INSTALL_ID),
    saveLocalStorage: vi.fn(),
    workspace: {},
  };
  const plugin = new AkashicRecordsPlugin(app as unknown as App, { id: 'akashic-records' } as PluginManifest);
  const originalRegister = plugin.registerObsidianProtocolHandler.bind(plugin);
  vi.spyOn(plugin, 'registerObsidianProtocolHandler').mockImplementation((action, handler) => {
    protocolHandlers.set(action, handler as (params: Record<string, string>) => unknown);
    originalRegister(action, handler);
  });
  return { app, plugin, protocolHandlers, secrets };
}

describe('plugin account wiring', () => {
  beforeEach(() => {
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

  it('registers the account commands', async () => {
    const { plugin } = setup();
    await plugin.onload();
    const commands = (plugin as unknown as { commands: Array<{ id: string }> }).commands;
    expect(commands.map((command) => command.id)).toEqual(expect.arrayContaining([
      'sign-in',
      'sign-out',
      'enter-sign-in-code',
    ]));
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
});
