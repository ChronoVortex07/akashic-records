import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import type { SessionManager } from '../src/account/session';
import { NetworkError, type HttpResponse, type HttpTransport } from '../src/client/transport';
import { DevicesModal } from '../src/ui/DevicesModal';
import { FakeEl, Setting } from './stubs/obsidian';
import { BASE, TOKEN, deferred, flush, json } from './helpers';

const CURRENT_ID = '11111111111111111111111111111111';
const OTHER_ID = '22222222222222222222222222222222';

const devices = (includeOther = true) => ({
  devices: [
    {
      id: CURRENT_ID,
      name: 'Linux desktop',
      platform: 'linux',
      created_at: '2026-12-02T07:00:00Z',
      last_seen_at: '2026-12-02T08:00:00Z',
      current: true,
    },
    ...(includeOther ? [{
      id: OTHER_ID,
      name: 'iPad',
      platform: 'ios',
      created_at: '2026-12-01T07:00:00Z',
      last_seen_at: '2026-12-02T07:00:00Z',
      current: false,
    }] : []),
  ],
});

function sessions(token: string | null = TOKEN): SessionManager {
  return {
    getAccessToken: vi.fn(async () => token),
    onUnauthorized: vi.fn(async () => null),
  } as unknown as SessionManager;
}

describe('devices modal', () => {
  it('binds both token getters to its request destination', async () => {
    const manager = sessions();
    const transport = vi.fn<HttpTransport>(async () => json(401, {}));
    const modal = new DevicesModal({} as App, BASE, manager, transport);
    modal.open();
    await flush();
    expect(manager.getAccessToken).toHaveBeenCalledExactlyOnceWith(BASE);
    expect(manager.onUnauthorized).toHaveBeenCalledExactlyOnceWith(BASE, TOKEN);
    modal.close();
  });

  it.each(['success', 'failure', 'unauthorized'] as const)('ignores a late list %s after close', async (outcome) => {
    const answer = deferred<HttpResponse>();
    const transport = vi.fn<HttpTransport>(() => answer.promise);
    const manager = sessions();
    const modal = new DevicesModal({} as App, BASE, manager, transport);
    modal.open();
    await flush();
    expect(transport).toHaveBeenCalledTimes(1);
    modal.close();
    if (outcome === 'failure') answer.reject(new NetworkError('offline'));
    else answer.resolve(outcome === 'success' ? json(200, devices()) : json(401, {}));
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.textContent).toBe('');
    expect(content.settings).toHaveLength(0);
    expect(content.children).toHaveLength(0);
    expect(manager.onUnauthorized).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'] as const)('ignores a late revoke %s after close', async (outcome) => {
    const answer = deferred<HttpResponse>();
    const transport = vi.fn<HttpTransport>((request) => request.method === 'GET'
      ? Promise.resolve(json(200, devices())) : answer.promise);
    const modal = new DevicesModal({} as App, BASE, sessions(), transport);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const error = content.find('akashic-error')!;
    const button = content.settings[1]?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };
    const revocation = button.handler();
    await flush();
    expect(transport).toHaveBeenCalledTimes(2);
    modal.close();
    if (outcome === 'failure') answer.reject(new NetworkError('offline'));
    else answer.resolve(json(200, { revoked: true }));
    await revocation;
    expect(content.textContent).toBe('');
    expect(content.settings).toHaveLength(0);
    expect(content.children).toHaveLength(0);
    expect(error.text).toBe('');
    expect(button.disabled).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not send a request when closed while waiting for a token refresh', async () => {
    const answer = deferred<string | null>();
    const manager = sessions();
    vi.mocked(manager.getAccessToken).mockReturnValue(answer.promise);
    const transport = vi.fn<HttpTransport>(async () => json(200, devices()));
    const modal = new DevicesModal({} as App, BASE, manager, transport);
    modal.open();
    modal.close();
    answer.resolve(TOKEN);
    await flush();
    expect(transport).not.toHaveBeenCalled();
    expect((modal.contentEl as unknown as FakeEl).children).toHaveLength(0);
  });

  it('does not apply a response from an earlier opening after reopening', async () => {
    const older = deferred<HttpResponse>();
    const transport = vi.fn<HttpTransport>().mockReturnValueOnce(older.promise)
      .mockResolvedValue(json(200, devices(false)));
    const modal = new DevicesModal({} as App, BASE, sessions(), transport);
    modal.open();
    await flush();
    modal.close();
    modal.open();
    await flush();
    older.resolve(json(200, devices()));
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.map((row) => row.nameEl.text)).toEqual(['Linux desktop — This device']);
    modal.close();
  });

  it.each([BASE, `${BASE}/`])('lists and revokes devices using normalized URL %s', async (baseUrl) => {
    let includeOther = true;
    const calls: Array<{ method: string; url: string }> = [];
    const transport: HttpTransport = async (request) => {
      calls.push({ method: request.method, url: request.url });
      if (request.method === 'DELETE') {
        includeOther = false;
        return json(200, { revoked: true });
      }
      return json(200, devices(includeOther));
    };
    const modal = new DevicesModal({} as App, baseUrl, sessions(), transport);

    modal.open();
    await flush();

    let rows = (modal.contentEl as unknown as FakeEl).settings as Setting[];
    expect(rows.map((row) => row.nameEl.text)).toEqual(['Linux desktop — This device', 'iPad']);
    expect(rows[0]?.controls).toHaveLength(0);
    const signOut = rows[1]?.controls[0] as unknown as { label: string; handler: () => Promise<void> };
    expect(signOut.label).toBe('Sign out');

    await signOut.handler();
    rows = (modal.contentEl as unknown as FakeEl).settings as Setting[];
    expect(calls).toEqual([
      { method: 'GET', url: `${BASE}/v2/devices` },
      { method: 'DELETE', url: `${BASE}/v2/devices/${OTHER_ID}` },
      { method: 'GET', url: `${BASE}/v2/devices` },
    ]);
    expect(rows.map((row) => row.nameEl.text)).toEqual(['Linux desktop — This device']);
  });

  it('shows a plain inline network error', async () => {
    const transport: HttpTransport = async () => {
      throw new NetworkError('raw tunnel failure');
    };
    const modal = new DevicesModal({} as App, BASE, sessions(), transport);
    modal.open();
    await flush();
    expect((modal.contentEl as unknown as FakeEl).find('akashic-error')?.text).toBe(
      'Could not reach the service. Check your connection and try again.',
    );
    expect((modal.contentEl as unknown as FakeEl).textContent).not.toContain('raw tunnel failure');
  });
});
