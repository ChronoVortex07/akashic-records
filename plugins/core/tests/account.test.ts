import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPkcePair, randomState } from '../src/account/pkce';
import { parseCapabilitiesV2, parseDevices, parseMe, parseTokenResponse } from '../src/client/contract';

const USER = {
  id: '11111111111111111111111111111111',
  email: 'alex@example.com',
  display_name: 'Alex',
  role: 'member',
};

const DEVICE = {
  id: '0123456789abcdef0123456789abcdef',
  name: "Alex's laptop",
  platform: 'linux',
  created_at: '2026-12-01T08:00:00Z',
  last_seen_at: '2026-12-02T08:00:00Z',
  current: true,
};

const CAPABILITIES = {
  service: { name: 'knowledge-api', instance: 'cvms02', version: '0.1.0' },
  api: { version: 2, revision: 0, supported_versions: [1, 2] },
  capabilities: [{ id: 'accounts', version: 1 }],
  auth: { user: USER, device_session_id: DEVICE.id, device_name: DEVICE.name },
};

const TOKEN = {
  access_token: 'kat_access',
  refresh_token: 'krt_refresh',
  expires_in: 900,
  device_session_id: DEVICE.id,
  user: USER,
};

describe('PKCE', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('matches the RFC 7636 appendix B challenge vector', async () => {
    const originalCrypto = globalThis.crypto;
    const random = new Uint8Array([
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214,
      191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
    ]);
    vi.stubGlobal('crypto', {
      subtle: originalCrypto.subtle,
      getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
        if (!(array instanceof Uint8Array)) throw new TypeError('expected Uint8Array');
        array.set(random);
        return array;
      },
    });

    await expect(createPkcePair()).resolves.toEqual({
      verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    });
  });

  it('creates a 43-character verifier and a 32-character state without base64 padding', async () => {
    const pair = await createPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomState()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });
});

describe('v2 contract parsers', () => {
  it('accepts nullable email and strips unknown fields at every level', () => {
    const futureUser = { ...USER, email: null, future_user: true };
    const token = parseTokenResponse({ ...TOKEN, user: futureUser, future_token: true });
    expect(token).toEqual({ ok: true, value: { ...TOKEN, user: { ...USER, email: null } } });

    const capabilities = parseCapabilitiesV2({
      ...CAPABILITIES,
      service: { ...CAPABILITIES.service, future_service: true },
      api: { ...CAPABILITIES.api, future_api: true },
      capabilities: [{ ...CAPABILITIES.capabilities[0], future_capability: true }],
      auth: { ...CAPABILITIES.auth, user: futureUser, future_auth: true },
      future_root: true,
    });
    expect(capabilities).toEqual({
      ok: true,
      value: { ...CAPABILITIES, auth: { ...CAPABILITIES.auth, user: { ...USER, email: null } } },
    });

    const me = parseMe({ user: futureUser, device: { ...DEVICE, future_device: true }, future_root: true });
    expect(me).toEqual({ ok: true, value: { user: { ...USER, email: null }, device: DEVICE } });

    const devices = parseDevices({ devices: [{ ...DEVICE, future_device: true }], future_root: true });
    expect(devices).toEqual({ ok: true, value: { devices: [DEVICE] } });
  });

  it.each([
    ['missing refresh token', { ...TOKEN, refresh_token: undefined }],
    ['empty access token', { ...TOKEN, access_token: '' }],
    ['overlong refresh token', { ...TOKEN, refresh_token: 'x'.repeat(4097) }],
    ['zero expiry', { ...TOKEN, expires_in: 0 }],
    ['fractional expiry', { ...TOKEN, expires_in: 1.5 }],
    ['unknown role', { ...TOKEN, user: { ...USER, role: 'superuser' } }],
  ])('rejects token response with %s', (_case, value) => {
    expect(parseTokenResponse(value).ok).toBe(false);
  });

  it.each(['web', 'darwin', '', null])('rejects device platform %j', (platform) => {
    expect(parseMe({ user: USER, device: { ...DEVICE, platform } }).ok).toBe(false);
  });

  it('never throws for malformed nested values', () => {
    for (const parser of [parseTokenResponse, parseCapabilitiesV2, parseMe, parseDevices]) {
      expect(() => parser({ user: null, auth: [], device: 'bad', devices: [null] })).not.toThrow();
      expect(parser({ user: null, auth: [], device: 'bad', devices: [null] }).ok).toBe(false);
    }
  });
});
