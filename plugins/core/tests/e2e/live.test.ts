// Live contract test: the plugin's real ConnectionService against a real knowledge-api
// container. Run via scripts/e2e.sh (skipped in the unit suite). The transport is Node's
// fetch rather than Obsidian's requestUrl, so this proves the contract and the client
// logic — not requestUrl or TLS on a device (see docs/test-matrix.md).
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SignInFlow } from '../../src/account/signin';
import {
  sessionSecretName,
  SessionManager,
  type SecretStore,
} from '../../src/account/session';
import { ConnectionService, type Clock } from '../../src/client/connection';
import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  parseCapabilities,
  parseConnectionTest,
  parseErrorEnvelope,
  parseHealth,
  parseTokenResponse,
  safeJson,
  type TokenResponse,
} from '../../src/client/contract';
import { NetworkError, type HttpTransport } from '../../src/client/transport';

const URL_ = process.env.KAPI_E2E_URL;
const SECRETS = process.env.KAPI_E2E_SECRETS_DIR ?? '/secrets';
const MAIL = process.env.KAPI_E2E_MAIL_DIR;
const OWNER_EMAIL = 'e2e-owner@example.com';
const MEMBER_EMAIL = 'e2e-member@example.com';
const OWNER_INSTALL_ID = '0000000000000001';
const MEMBER_INSTALL_ID = '0000000000000002';
const readToken = (name: string) => readFileSync(`${SECRETS}/${name}.token`, 'utf8').trim();

const fetchTransport: HttpTransport = async (req) => {
  try {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    if (req.responseType === 'bytes') {
      return { status: res.status, headers, text: '', bytes: await res.arrayBuffer() };
    }
    return { status: res.status, headers, text: await res.text() };
  } catch (err) {
    throw new NetworkError(err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : 'fetch failed');
  }
};

// Node has no `window`; the plugin's default clock is Obsidian-only.
const nodeClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function serviceFor(token: string | null, baseUrl = URL_ ?? '') {
  const service = new ConnectionService(fetchTransport, nodeClock);
  service.configure({ baseUrl, timeoutMs: 5000, getToken: async () => token, onUnauthorized: async () => null });
  return service;
}

class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }
}

/** A deliberately small HTTP browser: it stores only __Host- cookies and never follows redirects. */
class BrowserSession {
  private readonly cookies = new Map<string, string>();

  async get(path: string): Promise<Response> {
    return this.request(path, { method: 'GET' });
  }

  async postForm(path: string, fields: Record<string, string>): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await fetch(new URL(path, URL_).toString(), { ...init, headers, redirect: 'manual' });
    this.storeCookies(response.headers);
    return response;
  }

  private storeCookies(headers: Headers): void {
    const extended = headers as Headers & { getSetCookie?: () => string[] };
    const combined = headers.get('set-cookie');
    const values = extended.getSetCookie?.() ?? (combined === null ? [] : [combined]);
    for (const header of values) {
      for (const match of header.matchAll(/(?:^|,\s*)(__Host-[A-Za-z0-9_-]+)=([^;,\s]*)/g)) {
        const name = match[1];
        const value = match[2]?.replace(/^"|"$/g, '');
        if (name === undefined || value === undefined) continue;
        if (value === '') this.cookies.delete(name);
        else this.cookies.set(name, value);
      }
    }
  }
}

function extract(html: string, pattern: RegExp, description: string): string {
  const value = pattern.exec(html)?.[1];
  if (value === undefined) throw new Error(`Live test could not find ${description}`);
  return value;
}

function csrfFrom(html: string): string {
  return extract(html, /<input type="hidden" name="csrf" value="([^"]+)">/, 'the CSRF token');
}

function fallbackCodeFrom(html: string): string {
  return extract(html, /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'the fallback sign-in code');
}

function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (location === null) throw new Error('Live test redirect had no Location header');
  return location;
}

function mailFiles(): Set<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required for the live account contract');
  return new Set(readdirSync(MAIL));
}

function emailCode(address: string, before: Set<string>): string {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required for the live account contract');
  for (const name of readdirSync(MAIL)) {
    if (before.has(name)) continue;
    const message = readFileSync(`${MAIL}/${name}`, 'utf8');
    if (!message.startsWith(`To: ${address}\n`)) continue;
    const code = /sign-in code is ([0-9]{6})/.exec(message)?.[1];
    if (code !== undefined) return code;
  }
  throw new Error(`Live test received no sign-in email for ${address}`);
}

/** Drive exactly the email POSTs for one flow and return its un-followed verification redirect. */
async function emailSignIn(browser: BrowserSession, startUrl: string, address: string): Promise<Response> {
  const start = await browser.get(startUrl);
  expect(start.status).toBe(200);
  const startCsrf = csrfFrom(await start.text());
  const before = mailFiles();

  const requested = await browser.postForm('/auth/email', { csrf: startCsrf, email: address });
  expect(requested.status).toBe(303);
  expect(locationOf(requested)).toBe('/auth/email');

  const form = await browser.get(locationOf(requested));
  expect(form.status).toBe(200);
  const verifyCsrf = csrfFrom(await form.text());
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: verifyCsrf,
    code: emailCode(address, before),
  });
  expect(verified.status).toBe(303);
  return verified;
}

function connectionFor(sessions: SessionManager): ConnectionService {
  const service = new ConnectionService(fetchTransport, nodeClock);
  service.configure({
    baseUrl: URL_ ?? '',
    timeoutMs: 5000,
    getToken: (baseUrl) => sessions.getAccessToken(baseUrl),
    onUnauthorized: (baseUrl, token) => sessions.onUnauthorized(baseUrl, token),
  });
  return service;
}

function storedRefreshToken(secrets: MemorySecrets, installId: string): string {
  const raw = secrets.get(sessionSecretName(installId));
  if (raw === null || raw === '') throw new Error('Live test has no stored plugin session');
  const parsed = safeJson(raw);
  if (typeof parsed !== 'object' || parsed === null || !('refresh_token' in parsed)) {
    throw new Error('Live test plugin session is malformed');
  }
  const refresh = parsed.refresh_token;
  if (typeof refresh !== 'string') throw new Error('Live test plugin session has no refresh token');
  return refresh;
}

async function refreshWith(token: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${URL_}/v2/auth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
    },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: token }),
  });
  return { status: response.status, body: await response.text() };
}

function tokenResponse(body: string): TokenResponse {
  const parsed = parseTokenResponse(safeJson(body));
  if (!parsed.ok) throw new Error('Live token endpoint returned an invalid success response');
  return parsed.value;
}

async function pluginEmailSignIn(
  flow: SignInFlow,
  opened: string[],
  address: string,
  deviceName: string,
  platform: string,
): Promise<void> {
  const startUrl = await flow.begin(URL_ ?? '', deviceName, platform);
  if (startUrl === null) throw new Error('SignInFlow did not return the browser URL');
  opened.push(startUrl);
  const browser = new BrowserSession();
  const verified = await emailSignIn(browser, startUrl, address);
  expect(locationOf(verified)).toBe('/auth/done');
  const done = await browser.get(locationOf(verified));
  expect(done.status).toBe(200);
  await expect(flow.completeFromTypedCode(fallbackCodeFrom(await done.text())))
    .resolves.toMatchObject({ kind: 'signed_in' });
}

describe.skipIf(!URL_)('live knowledge-api', () => {
  it('healthz answers without auth and without details', async () => {
    const res = await fetch(`${URL_}/healthz`);
    const body: unknown = await res.json();
    expect(res.status).toBe(200);
    expect(parseHealth(body).ok).toBe(true);
    expect(body).toEqual({ status: 'ok' });
  });

  it('connects with a valid device token', async () => {
    const token = readToken('valid');
    const headers = { Authorization: `Bearer ${token}`, [API_VERSION_HEADER]: '1' };
    const capabilities = await fetch(`${URL_}/v1/capabilities`, { headers });
    const parsedCapabilities = parseCapabilities(await capabilities.json());
    expect(capabilities.status).toBe(200);
    expect(parsedCapabilities.ok && parsedCapabilities.value.service.instance)
      .toBe(process.env.KAPI_E2E_INSTANCE);
    expect(parsedCapabilities.ok && parsedCapabilities.value.api.version).toBe(1);
    expect(parsedCapabilities.ok && parsedCapabilities.value.auth.token_name).toBe('e2e-valid');

    const nonce = '0123456789abcdef';
    const roundTrip = await fetch(`${URL_}/v1/connection-test`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    });
    const parsedRoundTrip = parseConnectionTest(await roundTrip.json());
    expect(roundTrip.status).toBe(200);
    expect(parsedRoundTrip.ok && parsedRoundTrip.value.nonce).toBe(nonce);
    expect(parsedRoundTrip.ok && parsedRoundTrip.value.request_id).toMatch(/^req_[0-9a-f]{32}$/);
  });

  it('reports auth_failed for a revoked token', async () => {
    const response = await fetch(`${URL_}/v1/capabilities`, {
      headers: { Authorization: `Bearer ${readToken('revoked')}`, [API_VERSION_HEADER]: '1' },
    });
    const body = parseErrorEnvelope(await response.json());
    expect(response.status).toBe(401);
    expect(body.ok && body.value.error.code).toBe('auth_invalid');
  });

  it('reports auth_failed for a forged token', async () => {
    const response = await fetch(`${URL_}/v1/capabilities`, {
      headers: {
        Authorization: `Bearer ${'kapi_000000000000_' + 'A'.repeat(43)}`,
        [API_VERSION_HEADER]: '1',
      },
    });
    expect(response.status).toBe(401);
    expect(parseErrorEnvelope(await response.json()).ok).toBe(true);
  });

  it('reports auth_failed without an account token and sends nothing', async () => {
    const service = new ConnectionService(async () => {
      throw new Error('transport must not be called without an account token');
    }, nodeClock);
    service.configure({
      baseUrl: URL_!,
      timeoutMs: 5000,
      getToken: async () => null,
      onUnauthorized: async () => null,
    });
    expect((await service.test()).kind).toBe('auth_failed');
  });

  it('server answers 401 envelopes to raw unauthenticated calls', async () => {
    for (const [method, path] of [['GET', '/v1/capabilities'], ['POST', '/v1/connection-test']] as const) {
      const res = await fetch(`${URL_}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{"nonce":"x"}' : undefined });
      expect(res.status).toBe(401);
      expect(parseErrorEnvelope(await res.json()).ok).toBe(true);
    }
  });

  it('server rejects an unsupported client API version', async () => {
    const res = await fetch(`${URL_}/v1/capabilities`, {
      headers: { Authorization: `Bearer ${readToken('valid')}`, 'X-Knowledge-Api-Version': '99' },
    });
    const body = parseErrorEnvelope(await res.json());
    expect(res.status).toBe(400);
    expect(body.ok && body.value.error.code).toBe('unsupported_api_version');
    expect(body.ok && body.value.error.supported_versions).toEqual([1, 2]);
  });

  it('reports offline for an unreachable service', async () => {
    const offline = await serviceFor(readToken('valid'), 'http://127.0.0.1:1').test();
    expect(offline.kind).toBe('offline');
  });

  it('signs in, rotates safely, approves a member, and revokes account devices', async () => {
    const ownerSecrets = new MemorySecrets();
    const ownerSessions = new SessionManager(fetchTransport, ownerSecrets, OWNER_INSTALL_ID, nodeClock);
    const ownerOpened: string[] = [];
    const ownerFlow = new SignInFlow(
      ownerSessions,
      ownerSecrets,
      OWNER_INSTALL_ID,
      nodeClock,
    );
    await pluginEmailSignIn(ownerFlow, ownerOpened, OWNER_EMAIL, 'E2E Owner Device', 'linux');

    const recoveringConnection = new ConnectionService(fetchTransport, nodeClock);
    const accountAuth = {
      timeoutMs: 5000,
      getToken: () => ownerSessions.getAccessToken(URL_!),
      onUnauthorized: (_baseUrl: string, token: string) => ownerSessions.onUnauthorized(URL_!, token),
    };
    recoveringConnection.configure({ baseUrl: 'http://127.0.0.1:1', ...accountAuth });
    expect((await recoveringConnection.test()).kind).toBe('offline');
    recoveringConnection.configure({ baseUrl: URL_!, ...accountAuth });
    expect((await recoveringConnection.test()).kind).toBe('connected');

    const ownerConnection = connectionFor(ownerSessions);
    const connected = await ownerConnection.test();
    expect(connected.kind, connected.message).toBe('connected');
    expect(connected.lastSuccess?.account).toContain(`E2E Owner (${OWNER_EMAIL})`);

    const firstRefresh = storedRefreshToken(ownerSecrets, OWNER_INSTALL_ID);
    const currentAccess = await ownerSessions.getAccessToken(URL_!);
    const rotatedAccess = await ownerSessions.onUnauthorized(URL_!, currentAccess!);
    expect(rotatedAccess).not.toBeNull();
    const rotatedRefresh = storedRefreshToken(ownerSecrets, OWNER_INSTALL_ID);
    expect(rotatedRefresh === firstRefresh).toBe(false);

    const retried = await refreshWith(firstRefresh);
    expect(retried.status).toBe(200);
    const retriedPair = tokenResponse(retried.body);
    expect(retriedPair.access_token === rotatedAccess).toBe(true);
    expect(retriedPair.refresh_token === rotatedRefresh).toBe(true);

    const nextAccess = await ownerSessions.onUnauthorized(URL_!, rotatedAccess!);
    expect(nextAccess).not.toBeNull();
    expect(storedRefreshToken(ownerSecrets, OWNER_INSTALL_ID) === rotatedRefresh).toBe(false);
    const reused = await refreshWith(firstRefresh);
    expect(reused.status).toBe(401);
    const reuseError = parseErrorEnvelope(safeJson(reused.body));
    expect(reuseError.ok && reuseError.value.error.code).toBe('session_revoked');
    expect((await ownerConnection.test()).kind).toBe('auth_failed');

    const memberSecrets = new MemorySecrets();
    const memberSessions = new SessionManager(fetchTransport, memberSecrets, MEMBER_INSTALL_ID, nodeClock);
    const memberOpened: string[] = [];
    const memberFlow = new SignInFlow(
      memberSessions,
      memberSecrets,
      MEMBER_INSTALL_ID,
      nodeClock,
    );
    const memberStartUrl = await memberFlow.begin(URL_!, 'E2E Member Device', 'android');
    if (memberStartUrl === null) throw new Error('SignInFlow did not return the browser URL');
    memberOpened.push(memberStartUrl);
    const pendingBrowser = new BrowserSession();
    const pending = await emailSignIn(pendingBrowser, memberOpened[0]!, MEMBER_EMAIL);
    expect(locationOf(pending)).toBe('/auth/waiting');
    const waiting = await pendingBrowser.get(locationOf(pending));
    expect(waiting.status).toBe(200);
    expect(await waiting.text()).toContain('administrator needs to approve');

    const ownerBrowser = new BrowserSession();
    const ownerWeb = await emailSignIn(ownerBrowser, '/auth/start?client=web', OWNER_EMAIL);
    expect(locationOf(ownerWeb)).toBe('/account');
    const admin = await ownerBrowser.get('/admin');
    expect(admin.status).toBe(200);
    const adminHtml = await admin.text();
    expect(adminHtml).toContain(MEMBER_EMAIL);
    const approvalPath = extract(
      adminHtml,
      /action="(\/admin\/requests\/[A-Za-z0-9_-]+\/approve)"/,
      'the pending-account approval action',
    );
    const approved = await ownerBrowser.postForm(approvalPath, { csrf: csrfFrom(adminHtml) });
    expect(approved.status).toBe(303);
    expect(locationOf(approved)).toBe('/admin');

    await pluginEmailSignIn(memberFlow, memberOpened, MEMBER_EMAIL, 'E2E Member Device', 'android');
    const memberConnection = connectionFor(memberSessions);
    const memberConnected = await memberConnection.test();
    expect(memberConnected.kind, memberConnected.message).toBe('connected');
    expect(memberConnected.lastSuccess?.account).toContain(MEMBER_EMAIL);

    const memberBrowser = new BrowserSession();
    const memberWeb = await emailSignIn(memberBrowser, '/auth/start?client=web', MEMBER_EMAIL);
    expect(locationOf(memberWeb)).toBe('/account');
    const account = await memberBrowser.get(locationOf(memberWeb));
    expect(account.status).toBe(200);
    const accountHtml = await account.text();
    const memberState = memberSessions.getState();
    if (memberState.kind !== 'signed_in') throw new Error('Member plugin session was not signed in');
    const signOutPath = `/account/devices/${memberState.deviceSessionId}/sign-out`;
    expect(accountHtml).toContain(`action="${signOutPath}"`);
    const signedOut = await memberBrowser.postForm(signOutPath, { csrf: csrfFrom(accountHtml) });
    expect(signedOut.status).toBe(303);
    expect(locationOf(signedOut)).toBe('/account');
    expect((await memberConnection.test()).kind).toBe('auth_failed');
  }, 30_000);

});
