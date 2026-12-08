import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import {
  Notice,
  requestUrl,
  Vault,
  type App,
  type PluginManifest,
  type RequestUrlParam,
} from 'obsidian';
import AkashicRecordsPlugin from '../src/main';
import * as connection from '../src/client/connection';
import { pendingSecretName, sessionSecretName } from '../src/account/session';
import { DevicesModal } from '../src/ui/DevicesModal';
import { AkashicSettingTab } from '../src/ui/SettingsTab';
import { FakeEl } from './stubs/obsidian';
import { BASE, FakeClock, capabilities, deferred, flush, json } from './helpers';
import type { HttpResponse } from '../src/client/transport';

const ID = '0123456789abcdef';
const USER = capabilities().auth.user;
const DEVICE_ID = capabilities().auth.device_session_id;
const OFFLINE_SIGN_OUT = 'Signed out on this device. The server could not be reached, so also sign this device out from your account page.';
const pair = (suffix = 'one') => ({
  access_token: `access-secret-${suffix}`, refresh_token: `refresh-secret-${suffix}`, expires_in: 900,
  device_session_id: DEVICE_ID, user: USER,
});
const notices = () => (Notice as unknown as { messages: string[] }).messages;
const request = requestUrl as unknown as Mock<(request: RequestUrlParam) => Promise<HttpResponse>>;

function setup(restarted = false) {
  const clock = new FakeClock();
  vi.stubGlobal('window', { open: vi.fn(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  vi.spyOn(connection, 'defaultClock').mockReturnValue(clock);
  const secrets = new Map<string, string>();
  if (restarted) secrets.set(sessionSecretName(ID), JSON.stringify({
    v: 1, base_url: BASE, refresh_token: pair().refresh_token, device_session_id: DEVICE_ID,
    user: USER, device_name: 'Original device',
  }));
  const app = {
    pluginData: { serviceUrl: BASE, deviceName: 'Original device', timeoutSeconds: 2 },
    vault: new Vault(),
    secretStorage: {
      getSecret: (name: string) => secrets.get(name) ?? null,
      setSecret: vi.fn((name: string, value: string) => { secrets.set(name, value); }),
    },
    loadLocalStorage: vi.fn<() => string | null>(() => ID),
    saveLocalStorage: vi.fn(),
    workspace: {
      containerEl: { doc: { visibilityState: 'visible' } as Document },
      onLayoutReady: vi.fn(),
      on: vi.fn(() => ({ id: 1 })),
      getActiveFile: vi.fn(() => null),
    },
  };
  const plugin = new AkashicRecordsPlugin(app as unknown as App, { id: 'akashic-records' } as PluginManifest);
  const saveData = vi.spyOn(plugin, 'saveData');
  const handlers = (plugin as unknown as {
    commands: Array<{ id: string; callback: () => unknown }>;
    protocolHandlers: Map<string, (params: Record<string, string>) => Promise<void>>;
  });
  return { app, plugin, clock, secrets, saveData, handlers };
}

describe('final review plugin regressions', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('window', { open: vi.fn(), setTimeout, clearTimeout });
    notices().length = 0;
    request.mockReset();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(['command', 'settings'] as const)('explicit sign-out through %s cancels pending completions', async (entry) => {
    const { plugin, secrets, handlers, app } = setup(true);
    await plugin.onload();
    request.mockResolvedValue(json(200, pair()));
    await plugin.sessions.getAccessToken(BASE);
    await plugin.signIn();
    const pending = JSON.parse(secrets.get(pendingSecretName(ID))!) as { state: string };
    const answer = deferred<HttpResponse>();
    request.mockReturnValueOnce(answer.promise);
    const completion = handlers.protocolHandlers.get('akashic-records-auth')!({ code: 'authorization-secret', state: pending.state });
    const duplicate = plugin.completeSignInCode('ABCDE12345');
    if (entry === 'command') handlers.commands.find((command) => command.id === 'sign-out')!.callback();
    else {
      const tab = new AkashicSettingTab(app as unknown as App, plugin);
      tab.display();
      const row = (tab.containerEl as unknown as FakeEl).settings.find((row) => row.nameEl.text === 'Account')!;
      const button = row.controls[0] as unknown as { label: string; handler: () => void };
      expect(button.label).toBe('Sign out');
      button.handler();
      tab.hide();
    }
    await flush();
    expect(secrets.get(pendingSecretName(ID))).toBe('');
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    const writes = app.secretStorage.setSecret.mock.calls.length;
    const messages = [...notices()];
    answer.resolve(json(200, pair('late')));
    await Promise.all([completion, duplicate]);
    expect(app.secretStorage.setSecret).toHaveBeenCalledTimes(writes);
    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    expect(notices()).toEqual(messages);
    plugin.onunload();
  });

  it('explicit sign-out invalidates PKCE generation before a pending secret exists', async () => {
    const { plugin, handlers, secrets } = setup();
    await plugin.onload();
    const begin = plugin.signIn();
    handlers.commands.find((command) => command.id === 'sign-out')!.callback();
    await begin;
    expect(secrets.get(pendingSecretName(ID)) || '').toBe('');
    expect(window.open).not.toHaveBeenCalled();
    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    plugin.onunload();
  });

  it.each(['restart', 'expired'] as const)('refreshes before server sign-out after %s', async (mode) => {
    const { plugin, secrets, clock } = setup(true);
    request.mockResolvedValue(json(200, pair()));
    await plugin.onload();
    if (mode === 'expired') {
      await plugin.sessions.getAccessToken(BASE);
      clock.advance(901_000);
      request.mockClear();
    }
    request.mockResolvedValueOnce(json(200, pair('rotated'))).mockResolvedValueOnce(json(200, {}));
    await plugin.signOut();
    expect(request.mock.calls.map(([req]) => (req as RequestUrlParam).url)).toEqual([
      `${BASE}/v2/auth/token`, `${BASE}/v2/auth/sign-out`,
    ]);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: `Bearer ${pair('rotated').access_token}` }),
    }));
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    expect(notices()).toEqual(['Signed out.']);
    plugin.onunload();
  });

  it.each(['offline', 'refused', 'stalled'] as const)('clears local credentials and explains incomplete revocation when %s', async (mode) => {
    const { plugin, clock, secrets } = setup(true);
    if (mode === 'offline') request.mockRejectedValue(new Error('offline'));
    else if (mode === 'refused') request.mockResolvedValueOnce(json(200, pair())).mockResolvedValue(json(403, {}));
    else request.mockReturnValue(new Promise(() => undefined));
    await plugin.onload();
    const signOut = plugin.signOut();
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    for (const ms of mode === 'stalled' ? [10_000, 1_000, 10_000, 3_000, 10_000] : [1_000, 3_000]) {
      await flush(); clock.advance(ms);
    }
    await signOut;
    expect(notices()).toEqual([OFFLINE_SIGN_OUT]);
    expect(plugin.sessions.getState()).toEqual({ kind: 'signed_out' });
    expect(await plugin.sessions.getAccessToken(BASE)).toBeNull();
    expect(clock.timers.size).toBe(0);
    plugin.onunload();
  });

  it('retries a stalled rotated refresh within grace despite repeated connection checks', async () => {
    const { plugin, clock, secrets } = setup(true);
    const stalled = deferred<HttpResponse>();
    const refreshBodies: string[] = [];
    request.mockImplementation(async (raw) => {
      const req = raw;
      if (req.url.endsWith('/auth/token')) {
        refreshBodies.push(req.body as string);
        return (refreshBodies.length === 1 ? stalled.promise : json(200, pair('rotated')));
      }
      if (req.url.endsWith('/capabilities')) return json(200, capabilities());
      return json(200, { nonce: JSON.parse(req.body as string).nonce, server_time: '2026-12-02T00:00:00Z', request_id: 'req_rt' });
    });
    await plugin.onload();
    const waiting = plugin.sessions.getAccessToken(BASE);
    for (let check = 0; check < 5; check++) {
      const pending = plugin.testConnection();
      await flush(); clock.advance(2_000); await pending; await flush();
    }
    expect(refreshBodies).toHaveLength(1);
    clock.advance(1_000); await flush();
    expect(refreshBodies).toHaveLength(2);
    expect(refreshBodies[1]).toBe(refreshBodies[0]);
    expect(await waiting).toBe(pair('rotated').access_token);
    expect((await plugin.testConnection()).kind).toBe('connected');
    const saved = secrets.get(sessionSecretName(ID));
    stalled.resolve(json(200, pair('stale')));
    await flush();
    expect(secrets.get(sessionSecretName(ID))).toBe(saved);
    plugin.onunload();
  });

  it.each(['connection', 'devices'] as const)('reuses the refreshed token for staggered 401s when %s refreshes first', async (first) => {
    const { plugin } = setup(true);
    await plugin.onload();
    request.mockResolvedValue(json(200, pair()));
    await plugin.sessions.getAccessToken(BASE);
    const caps = deferred<HttpResponse>();
    const devices = deferred<HttpResponse>();
    const retriedCaps = deferred<HttpResponse>();
    let rotations = 0;
    const retriedTokens: string[] = [];
    request.mockImplementation(async (raw) => {
      const req = raw;
      if (req.url.endsWith('/auth/token')) {
        rotations++;
        return json(200, pair('rotated'));
      }
      if (req.headers?.Authorization === `Bearer ${pair().access_token}`) {
        return (req.url.endsWith('/devices') ? devices.promise : caps.promise);
      }
      retriedTokens.push(req.headers?.Authorization ?? '');
      if (req.url.endsWith('/devices')) return json(200, { devices: [] });
      if (req.url.endsWith('/capabilities')) return retriedCaps.promise;
      return json(200, { nonce: JSON.parse(req.body as string).nonce, server_time: '2026-12-02T00:00:00Z', request_id: 'req_rt' });
    });
    const opened = vi.spyOn(DevicesModal.prototype, 'onOpen');
    const check = plugin.testConnection();
    plugin.openDevicesModal();
    await flush();
    (first === 'connection' ? caps : devices).resolve(json(401, {}));
    await flush();
    expect(rotations).toBe(1);
    (first === 'connection' ? devices : caps).resolve(json(401, {}));
    await flush();
    expect(rotations).toBe(1);
    retriedCaps.resolve(json(200, capabilities()));
    expect((await check).kind).toBe('connected');
    expect(retriedTokens).toEqual(Array(3).fill(`Bearer ${pair('rotated').access_token}`));
    const modal = opened.mock.contexts[0] as DevicesModal;
    expect((modal.contentEl as unknown as FakeEl).textContent).toContain('No signed-in devices.');
    plugin.onunload();
  });

  it.each(['typed code', 'redirect'] as const)('names the completed device after settings change during %s sign-in', async (path) => {
    const { plugin, secrets, handlers } = setup();
    await plugin.onload();
    await plugin.signIn();
    const pending = JSON.parse(secrets.get(pendingSecretName(ID))!) as { state: string };
    await plugin.updateSettings({ deviceName: 'Changed device' });
    request.mockResolvedValue(json(200, pair()));
    if (path === 'typed code') await plugin.completeSignInCode('ABCDE12345');
    else await handlers.protocolHandlers.get('akashic-records-auth')!({ code: 'authorization-secret', state: pending.state });
    expect(notices()).toEqual(['Signed in as Alex (alex@example.com) on Original device.']);
    plugin.onunload();
  });

  async function credentialRun(leak?: 'data' | 'local' | 'notice', path: 'typed code' | 'redirect' = 'typed code') {
    const context = setup();
    const { app, plugin, secrets, saveData } = context;
    app.loadLocalStorage.mockReturnValue(null);
    await plugin.onload();
    const installId = app.saveLocalStorage.mock.calls[0]![1] as string;
    await plugin.signIn();
    const pending = JSON.parse(secrets.get(pendingSecretName(installId))!) as { verifier: string; state: string };
    request.mockResolvedValueOnce(json(200, pair())).mockResolvedValueOnce(json(200, pair('rotated')));
    if (path === 'typed code') await plugin.completeSignInCode('ABCDE12345');
    else await context.handlers.protocolHandlers.get('akashic-records-auth')!({ code: 'authorization-secret', state: pending.state });
    await plugin.updateSettings({ timeoutSeconds: 3 });
    context.clock.advance(841_000);
    await plugin.sessions.getAccessToken(BASE);
    await plugin.updateSettings({ timeoutSeconds: 4 });
    if (leak === 'data') await plugin.saveData({ leaked: pair('rotated').refresh_token });
    if (leak === 'local') app.saveLocalStorage('broken-stub', pair('rotated').access_token);
    if (leak === 'notice') new Notice(pending.verifier);
    const credentials = [pair().access_token, pair().refresh_token, pair('rotated').access_token,
      pair('rotated').refresh_token, 'ABCDE12345', 'authorization-secret', pending.verifier, pending.state];
    const prohibited = JSON.stringify({ dataJson: app.pluginData, savedData: saveData.mock.calls,
      localStorage: app.saveLocalStorage.mock.calls, notices: notices(), state: plugin.sessions.getState() });
    const secretWrites = JSON.stringify(app.secretStorage.setSecret.mock.calls);
    expect(secretWrites).toContain(pending.verifier);
    expect(secretWrites).toContain(pair().refresh_token);
    expect(secretWrites).toContain(pair('rotated').refresh_token);
    expect(secretWrites).not.toContain(pair().access_token);
    expect(secretWrites).not.toContain(pair('rotated').access_token);
    expect(saveData).toHaveBeenCalled();
    expect(app.saveLocalStorage).toHaveBeenCalled();
    expect(notices()).toHaveLength(leak === 'notice' ? 2 : 1);
    plugin.onunload();
    return () => {
      for (const credential of credentials) expect(prohibited).not.toContain(credential);
    };
  }

  it.each(['typed code', 'redirect'] as const)('keeps credentials out of data.json, local storage and Notices during successful %s sign-in and rotation', async (path) => {
    const assertSinks = await credentialRun(undefined, path);
    assertSinks();
  });

  it.each(['data', 'local', 'notice'] as const)('credential sink assertion detects a deliberately broken %s sink', async (sink) => {
    const assertSinks = await credentialRun(sink);
    expect(assertSinks).toThrow();
  });
});
