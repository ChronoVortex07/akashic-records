import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { requestUrl } from 'obsidian';
import {
  parseCapabilities,
  parseCapabilitiesV2,
  parseConnectionTest,
  parseConnectionTestRequest,
  parseDevices,
  parseErrorEnvelope,
  parseHealth,
  parseMe,
  parseTokenResponse,
  type Parsed,
} from '../src/client/contract';
import { describeHttpFailure, type ConnectionSnapshot } from '../src/client/connection';
import { NetworkError } from '../src/client/transport';
import { CANDIDATE_SERVICE_URL, normalizeBaseUrl } from '../src/client/url';
import { obsidianTransport } from '../src/obsidianTransport';
import { DEFAULT_SETTINGS, defaultDeviceName, platformName, sanitizeSettings } from '../src/settings';
import { STATE_LABELS, describeSnapshot, formatAgo, noticeText } from '../src/ui/format';

const EXAMPLES = join(__dirname, '../../../contracts/examples');
const VALIDATORS: Record<string, (v: unknown) => Parsed<unknown>> = {
  HealthResponse: parseHealth,
  CapabilitiesResponse: parseCapabilities,
  CapabilitiesV2: parseCapabilitiesV2,
  ConnectionTestRequest: parseConnectionTestRequest,
  ConnectionTestResponse: parseConnectionTest,
  DevicesResponse: parseDevices,
  ErrorEnvelope: parseErrorEnvelope,
  MeResponse: parseMe,
  TokenResponse: parseTokenResponse,
};
const fixtures = (dir: string) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown] as const);

describe('shared contract fixtures (also validated by the backend)', () => {
  const valid = fixtures(EXAMPLES);
  const invalid = fixtures(join(EXAMPLES, 'invalid'));

  it('cover every schema', () => {
    const schemas = (list: typeof valid) => new Set(list.map(([f]) => f.split('--')[0]));
    expect(schemas(valid)).toEqual(new Set(Object.keys(VALIDATORS)));
    expect(schemas(invalid)).toEqual(new Set(Object.keys(VALIDATORS)));
  });

  it.each(valid)('accepts %s', (file, body) => {
    const result = VALIDATORS[file.split('--')[0]!]!(body);
    expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  });

  it.each(invalid)('rejects invalid/%s', (file, body) => {
    expect(VALIDATORS[file.split('--')[0]!]!(body).ok).toBe(false);
  });
});

describe('normalizeBaseUrl', () => {
  it.each([
    ['https://knowledge-api.chronovortex.dev', 'https://knowledge-api.chronovortex.dev'],
    ['  https://knowledge-api.chronovortex.dev/  ', 'https://knowledge-api.chronovortex.dev'],
    ['https://api.chronovortex.dev/akashic-records', 'https://api.chronovortex.dev/akashic-records'],
    ['https://api.chronovortex.dev/akashic-records/', 'https://api.chronovortex.dev/akashic-records'],
    ['https://example.test:8443/prefix//', 'https://example.test:8443/prefix'],
    ['http://localhost:8792', 'http://localhost:8792'],
    ['http://127.0.0.1:8792/', 'http://127.0.0.1:8792'],
    ['http://[::1]:8792', 'http://[::1]:8792'],
    ['HTTPS://Example.TEST', 'https://example.test'],
  ])('accepts %s', (input, expected) => {
    expect(normalizeBaseUrl(input)).toEqual({ ok: true, url: expected });
  });

  it.each([
    ['', /No service URL/],
    ['knowledge-api.chronovortex.dev', /valid URL/],
    ['http://knowledge-api.chronovortex.dev', /https/],
    ['http://192.168.1.10:8792', /https/],
    ['ftp://example.test', /https/],
    ['https://user:pass@example.test', /credentials/],
    ['https://example.test/?token=x', /query/],
    ['https://example.test/#x', /fragment/],
    ['https://example.test/v1', /without the \/v1/],
    ['https://api.chronovortex.dev/akashic-records/v2', /without the \/v1/],
  ])('rejects %j', (input, reason) => {
    const r = normalizeBaseUrl(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(reason);
  });

  it('uses the shared application API path as the candidate service URL', () => {
    expect(CANDIDATE_SERVICE_URL).toBe('https://api.chronovortex.dev/akashic-records');
  });

  it('uses the shared application API path in 404 guidance', () => {
    expect(describeHttpFailure({ status: 404, headers: {}, text: '' }).hint).toContain(
      'https://api.chronovortex.dev/akashic-records',
    );
  });
});

describe('sanitizeSettings', () => {
  it('returns defaults for missing or garbled data', () => {
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings('nonsense')).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ timeoutSeconds: 'x', serviceUrl: 5 })).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps only known keys and drops the legacy token secret name', () => {
    const s = sanitizeSettings({ serviceUrl: 'https://a.test', tokenSecretName: 'knowledge-api', token: 'kapi_x', apiKey: 'y' });
    expect(Object.keys(s).sort()).toEqual([
      'deviceName', 'mobileDownloadMb', 'serviceUrl', 'shareLinkedFilesAutomatically', 'timeoutSeconds',
    ]);
    expect(JSON.stringify(s)).not.toContain('kapi_');
    expect(JSON.stringify(s)).not.toContain('tokenSecretName');
  });

  it('enables automatic sharing only for an explicit boolean true', () => {
    for (const value of [undefined, 'true', 1, false, true]) {
      expect(sanitizeSettings({ shareLinkedFilesAutomatically: value }).shareLinkedFilesAutomatically)
        .toBe(value === true);
    }
  });

  it('clamps the timeout and device name', () => {
    expect(sanitizeSettings({ timeoutSeconds: 0 }).timeoutSeconds).toBe(2);
    expect(sanitizeSettings({ timeoutSeconds: 999 }).timeoutSeconds).toBe(60);
    expect(sanitizeSettings({ deviceName: `  ${'x'.repeat(80)}  ` }).deviceName).toBe('x'.repeat(64));
  });

  it.each([
    [{ isIosApp: true, isAndroidApp: false, isTablet: true, isPhone: false, isWin: false, isMacOS: true, isLinux: false }, 'iPad', 'ios'],
    [{ isIosApp: true, isAndroidApp: false, isTablet: false, isPhone: true, isWin: false, isMacOS: true, isLinux: false }, 'iPhone', 'ios'],
    [{ isIosApp: false, isAndroidApp: true, isTablet: true, isPhone: false, isWin: false, isMacOS: false, isLinux: false }, 'Android tablet', 'android'],
    [{ isIosApp: false, isAndroidApp: true, isTablet: false, isPhone: true, isWin: false, isMacOS: false, isLinux: false }, 'Android phone', 'android'],
    [{ isIosApp: false, isAndroidApp: false, isTablet: false, isPhone: false, isWin: true, isMacOS: false, isLinux: false }, 'Windows desktop', 'windows'],
    [{ isIosApp: false, isAndroidApp: false, isTablet: false, isPhone: false, isWin: false, isMacOS: true, isLinux: false }, 'Mac desktop', 'macos'],
    [{ isIosApp: false, isAndroidApp: false, isTablet: false, isPhone: false, isWin: false, isMacOS: false, isLinux: true }, 'Linux desktop', 'linux'],
  ] as const)('uses the platform flags for the default device name', (platform, deviceName, name) => {
    expect(defaultDeviceName(platform)).toBe(deviceName);
    expect(platformName(platform)).toBe(name);
  });
});

describe('obsidianTransport', () => {
  const mock = requestUrl as unknown as import('vitest').Mock;
  // Braces matter: a function returned from beforeEach is run as teardown, and
  // mockReset() returns the mock itself.
  beforeEach(() => {
    mock.mockReset();
  });

  it('calls requestUrl with throw:false and moves Content-Type to contentType', async () => {
    mock.mockResolvedValue({ status: 401, headers: { 'X-Request-ID': 'req_1' }, text: '{}' });
    const res = await obsidianTransport({
      url: 'https://a.test/v1/connection-test',
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(mock).toHaveBeenCalledWith({
      url: 'https://a.test/v1/connection-test',
      method: 'POST',
      headers: { Authorization: 'Bearer t' },
      body: '{}',
      contentType: 'application/json',
      throw: false,
    });
    expect(res).toEqual({ status: 401, headers: { 'x-request-id': 'req_1' }, text: '{}' });
  });

  it('turns a thrown requestUrl into a NetworkError without request details', async () => {
    mock.mockRejectedValue(new Error('net::ERR_NAME_NOT_RESOLVED'));
    const err = await obsidianTransport({ url: 'https://a.test', method: 'GET', headers: { Authorization: 'Bearer secret' } }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(NetworkError);
    expect((err as Error).message).toBe('net::ERR_NAME_NOT_RESOLVED');
  });

  it('sends ArrayBuffer bodies and returns ArrayBuffer responses when bytes are requested', async () => {
    const body = Uint8Array.from([1, 2, 3]).buffer;
    const bytes = Uint8Array.from([4, 5, 6]).buffer;
    mock.mockResolvedValue({ status: 206, headers: {}, arrayBuffer: bytes });

    const response = await obsidianTransport({
      url: 'https://a.test/v2/uploads/id/pieces/0',
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
      responseType: 'bytes',
    });

    expect(mock).toHaveBeenCalledWith({
      url: 'https://a.test/v2/uploads/id/pieces/0',
      method: 'PUT',
      headers: {},
      body,
      contentType: 'application/octet-stream',
      throw: false,
    });
    expect(response).toEqual({ status: 206, headers: {}, text: '', bytes });
  });
});

describe('status formatting', () => {
  const base: ConnectionSnapshot = { kind: 'idle', baseUrl: 'https://a.test', message: 'Not checked yet' };

  it('has a label for every state', () => {
    expect(Object.keys(STATE_LABELS).sort()).toEqual(
      ['auth_failed', 'checking', 'connected', 'idle', 'incompatible', 'not_configured', 'offline', 'request_failed'],
    );
  });

  it('shows identity, version, last success and latency when known', () => {
    const at = 1_700_000_000_000;
    const rows = describeSnapshot(
      {
        ...base,
        kind: 'offline',
        message: 'No response within 10 s',
        hint: 'Check network',
        lastSuccess: { at, latencyMs: 87, apiVersion: '2.0', account: 'Alex (alex@example.com) on iPad', service: { name: 'knowledge-api', instance: 'cvms02', version: '0.1.0' } },
      },
      at + 120_000,
    );
    const byLabel = Object.fromEntries(rows.map((r) => [r.label, r.value]));
    expect(byLabel['State']).toBe('Offline');
    expect(byLabel['What to do']).toBe('Check network');
    expect(byLabel['Service']).toBe('cvms02 (knowledge-api 0.1.0)');
    expect(byLabel['API version']).toBe('2.0');
    expect(byLabel['Account']).toBe('Alex (alex@example.com) on iPad');
    expect(byLabel['Round-trip latency']).toBe('87 ms');
    expect(byLabel['Last success']).toContain('2 min ago');
  });

  it('formats relative times and notices', () => {
    expect(formatAgo(0, 30_000)).toBe('30s ago');
    expect(formatAgo(0, 3 * 3600_000)).toBe('3 h ago');
    expect(noticeText({ ...base, kind: 'auth_failed', message: 'rejected' })).toBe(
      'Knowledge service: Authentication failed — rejected',
    );
  });
});
