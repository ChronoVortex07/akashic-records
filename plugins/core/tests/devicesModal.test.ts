import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import type { SessionManager } from '../src/account/session';
import { NetworkError, type HttpTransport } from '../src/client/transport';
import { DevicesModal } from '../src/ui/DevicesModal';
import { FakeEl, Setting } from './stubs/obsidian';
import { BASE, TOKEN, flush, json } from './helpers';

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
  it('lists devices, marks this device, and signs out another device before refreshing', async () => {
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
    const modal = new DevicesModal({} as App, BASE, sessions(), transport);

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
