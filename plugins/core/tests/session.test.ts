import { describe, expect, it, vi } from 'vitest';
import {
  pendingSecretName,
  sessionSecretName,
  SessionManager,
  type SecretStore,
} from '../src/account/session';
import { SignInFlow } from '../src/account/signin';
import { API_VERSION_HEADER, CLIENT_API_VERSION, type TokenResponse, type UserInfo } from '../src/client/contract';
import { NetworkError, type HttpRequest, type HttpResponse, type HttpTransport } from '../src/client/transport';
import { BASE, FakeClock, deferred, errorBody, json } from './helpers';

const ID = '0123456789abcdef';
const OTHER_BASE = 'https://other.example.test/root';
const DEVICE_ID = '11111111111111111111111111111111';
const ACCESS_1 = `kat_0123456789abcdef_${'A'.repeat(43)}`;
const ACCESS_2 = `kat_1111111111111111_${'B'.repeat(43)}`;
const REFRESH_1 = `krt_2222222222222222_${'C'.repeat(43)}`;
const REFRESH_2 = `krt_3333333333333333_${'D'.repeat(43)}`;
const CODE = 'ABCDE12345';
const VERIFIER = 'v'.repeat(43);

const USER: UserInfo = {
  id: '22222222222222222222222222222222',
  email: 'alex@example.com',
  display_name: 'Alex',
  role: 'member',
};

const tokenResponse = (
  accessToken = ACCESS_1,
  refreshToken = REFRESH_1,
  expiresIn = 900,
): TokenResponse => ({
  access_token: accessToken,
  refresh_token: refreshToken,
  expires_in: expiresIn,
  device_session_id: DEVICE_ID,
  user: USER,
});

class MemorySecrets implements SecretStore {
  readonly values = new Map<string, string>();
  readonly writes: Array<{ name: string; value: string }> = [];

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string): void {
    this.writes.push({ name, value });
    this.values.set(name, value);
  }
}

function persistedSession(refreshToken = REFRESH_1, baseUrl = BASE): string {
  return JSON.stringify({
    v: 1,
    base_url: baseUrl,
    refresh_token: refreshToken,
    device_session_id: DEVICE_ID,
    user: USER,
    device_name: 'iPad',
  });
}

function responseTransport(handler: (request: HttpRequest) => HttpResponse | Promise<HttpResponse>): {
  transport: HttpTransport;
  calls: HttpRequest[];
} {
  const calls: HttpRequest[] = [];
  return {
    calls,
    transport: async (request) => {
      calls.push(request);
      return handler(request);
    },
  };
}

function newConfiguredManager(
  transport: HttpTransport,
  secrets: SecretStore,
  clock: FakeClock,
  baseUrl = BASE,
): SessionManager {
  const manager = new SessionManager(transport, secrets, ID, clock);
  manager.configure(baseUrl);
  return manager;
}

function pendingState(openedUrl: string): string {
  const state = new URL(openedUrl).searchParams.get('state');
  if (state === null) throw new Error('test setup: opened URL had no state');
  return state;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('session secret names', () => {
  it('uses vault-install-specific names containing only safe characters', () => {
    expect(sessionSecretName(ID)).toBe(`akashic-records-session-${ID}`);
    expect(pendingSecretName(ID)).toBe(`akashic-records-pending-signin-${ID}`);
    expect(sessionSecretName(ID)).toMatch(/^[a-z0-9-]+$/);
    expect(() => sessionSecretName('../wrong')).toThrowError('Invalid install ID');
  });
});

describe('SignInFlow', () => {
  it('completes after restart from persisted pending sign-in', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const firstTransport = responseTransport(() => {
      throw new Error('the first plugin instance must not exchange the code');
    });
    const sessionsA = new SessionManager(firstTransport.transport, secrets, ID, clock);
    await new SignInFlow(sessionsA, secrets, ID, clock, (url) => opened.push(url)).begin(BASE, 'iPad', 'ios');

    const exchange = responseTransport((request) => {
      expect(request.url).toBe(`${BASE}/v2/auth/token`);
      expect(request.headers).toEqual({
        'Content-Type': 'application/json',
        [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
      });
      const body = JSON.parse(request.body ?? '') as Record<string, unknown>;
      expect(body).toEqual({
        grant_type: 'authorization_code',
        code: CODE,
        code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        device_name: 'iPad',
        platform: 'ios',
      });
      return json(200, tokenResponse());
    });
    const freshSessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const fresh = new SignInFlow(freshSessions, secrets, ID, clock, (url) => opened.push(url));
    const state = await fresh.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') });

    expect(state).toEqual({ kind: 'signed_in', user: USER, deviceSessionId: DEVICE_ID });
    expect(secrets.get(pendingSecretName(ID))).toBe('');
    expect(JSON.parse(secrets.get(sessionSecretName(ID)) ?? '')).toEqual({
      v: 1,
      base_url: BASE,
      refresh_token: REFRESH_1,
      device_session_id: DEVICE_ID,
      user: USER,
      device_name: 'iPad',
    });
  });

  it('opens the normalized browser URL only after persisting the complete pending flow', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const events: string[] = [];
    const originalSet = secrets.set.bind(secrets);
    secrets.set = (name, value) => {
      events.push('stored');
      originalSet(name, value);
    };
    const sessions = new SessionManager(vi.fn(), secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock, (url) => {
      events.push('opened');
      const parsed = new URL(url);
      expect(`${parsed.origin}${parsed.pathname}`).toBe(`${BASE}/auth/start`);
      expect(Object.fromEntries(parsed.searchParams)).toEqual({
        client: 'obsidian',
        code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        code_challenge_method: 'S256',
        state: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
        device_name: 'Phone & tablet',
        platform: 'android',
      });
    });

    await flow.begin(`${BASE}/`, 'Phone & tablet', 'android');

    expect(events).toEqual(['stored', 'opened']);
    const pending = JSON.parse(secrets.get(pendingSecretName(ID)) ?? '') as Record<string, unknown>;
    expect(pending).toEqual({
      v: 1,
      state: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      started_at: clock.now(),
      base_url: BASE,
      device_name: 'Phone & tablet',
      platform: 'android',
    });
  });

  it('rejects a redirect whose state does not match without cancelling the real sign-in', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const exchange = responseTransport(() => json(200, tokenResponse()));
    const sessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock, (url) => opened.push(url));
    await flow.begin(BASE, 'iPad', 'ios');
    const pending = secrets.get(pendingSecretName(ID));

    await expect(flow.completeFromRedirect({ code: CODE, state: 'hostile-state' })).rejects.toThrowError(
      'Sign-in link did not match the pending request',
    );
    expect(secrets.get(pendingSecretName(ID))).toBe(pending);
    expect(exchange.calls).toHaveLength(0);
    expect(sessions.getState()).toEqual({ kind: 'signed_out' });
    expect(pendingState(opened[0] ?? '')).not.toBe('hostile-state');
  });

  it('expires a pending sign-in after 10 minutes using wall-clock time', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const exchange = responseTransport(() => json(200, tokenResponse()));
    const sessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock, (url) => opened.push(url));
    await flow.begin(BASE, 'iPad', 'ios');
    clock.advance(10 * 60_000 + 1);

    await expect(
      flow.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') }),
    ).rejects.toThrowError('The pending sign-in has expired');
    expect(secrets.get(pendingSecretName(ID))).toBe('');
    expect(exchange.calls).toHaveLength(0);
  });

  it('rejects a pending sign-in more than five minutes in the future', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(
      pendingSecretName(ID),
      JSON.stringify({
        v: 1,
        state: 's'.repeat(32),
        verifier: VERIFIER,
        started_at: clock.now() + 5 * 60_000 + 1,
        base_url: BASE,
        device_name: 'iPad',
        platform: 'ios',
      }),
    );
    const flow = new SignInFlow(new SessionManager(vi.fn(), secrets, ID, clock), secrets, ID, clock, vi.fn());

    await expect(flow.completeFromRedirect({ code: CODE, state: 's'.repeat(32) })).rejects.toThrowError(
      'The pending sign-in has expired',
    );
    expect(secrets.get(pendingSecretName(ID))).toBe('');
  });

  it('normalizes the typed fallback code like the server and needs no redirect state', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const exchange = responseTransport((request) => {
      const body = JSON.parse(request.body ?? '') as { code: string };
      expect(body.code).toBe('0011100111');
      return json(200, tokenResponse());
    });
    const sessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock, (url) => opened.push(url));
    await flow.begin(BASE, 'iPad', 'ios');

    await expect(flow.completeFromTypedCode(' 0O1IL-0o1il ')).resolves.toMatchObject({ kind: 'signed_in' });
    expect(secrets.get(pendingSecretName(ID))).toBe('');
    expect(opened).toHaveLength(1);
  });

  it('clears the pending flow on invalid_grant without exposing sensitive input', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const serverMessage = `rejected ${CODE} ${VERIFIER}`;
    const exchange = responseTransport(() => json(400, errorBody('invalid_grant', serverMessage)));
    const sessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock, (url) => opened.push(url));
    await flow.begin(BASE, 'iPad', 'ios');

    const error = await flow
      .completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') })
      .then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toBe('AuthRequestError: The authorization grant is invalid or expired');
    expect(String(error)).not.toContain(CODE);
    expect(String(error)).not.toContain(VERIFIER);
    expect(String(error)).not.toContain(serverMessage);
    expect(secrets.get(pendingSecretName(ID))).toBe('');
  });

  it('keeps a valid pending flow after malformed typed input', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const flow = new SignInFlow(new SessionManager(vi.fn(), secrets, ID, clock), secrets, ID, clock, vi.fn());
    await flow.begin(BASE, 'iPad', 'ios');
    const pending = secrets.get(pendingSecretName(ID));

    await expect(flow.completeFromTypedCode('ABCDE-UFGHJ')).rejects.toThrowError('Enter a valid 10-character code');
    expect(secrets.get(pendingSecretName(ID))).toBe(pending);
  });
});

describe('SessionManager', () => {
  it('refreshes on 401 even when the monotonic clock says the token is fresh', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const requests = responseTransport((request) => {
      const body = JSON.parse(request.body ?? '') as { grant_type: string };
      if (body.grant_type === 'authorization_code') return json(200, tokenResponse(ACCESS_1, REFRESH_1));
      expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH_1 });
      return json(200, tokenResponse(ACCESS_2, REFRESH_2));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    expect(await manager.getAccessToken()).toBe(ACCESS_1);
    expect(await manager.onUnauthorized()).toBe(ACCESS_2);
    expect(requests.calls).toHaveLength(2);
  });

  it('shares one forced refresh when several requests receive 401 together', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const refreshAnswer = deferred<HttpResponse>();
    const requests = responseTransport((request) => {
      const body = JSON.parse(request.body ?? '') as { grant_type: string };
      return body.grant_type === 'authorization_code'
        ? json(200, tokenResponse(ACCESS_1, REFRESH_1))
        : refreshAnswer.promise;
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    const first = manager.onUnauthorized();
    const second = manager.onUnauthorized();
    expect(requests.calls).toHaveLength(2);
    refreshAnswer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));

    await expect(Promise.all([first, second])).resolves.toEqual([ACCESS_2, ACCESS_2]);
    expect(requests.calls).toHaveLength(2);
  });

  it('runs one refresh for concurrent getAccessToken calls', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const first = manager.getAccessToken();
    const second = manager.getAccessToken();
    expect(requests.calls).toHaveLength(1);
    answer.resolve(json(200, tokenResponse(ACCESS_1, REFRESH_2)));

    await expect(Promise.all([first, second])).resolves.toEqual([ACCESS_1, ACCESS_1]);
    expect(requests.calls).toHaveLength(1);
  });

  it('stores the rotated refresh token before using the new access token', async () => {
    const clock = new FakeClock();
    const events: string[] = [];
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const originalSet = secrets.set.bind(secrets);
    secrets.set = (name, value) => {
      const parsed = value === '' ? null : (JSON.parse(value) as { refresh_token?: string });
      if (parsed?.refresh_token === REFRESH_2) events.push('stored-rotated-refresh');
      originalSet(name, value);
    };
    const requests = responseTransport(() => json(200, tokenResponse(ACCESS_2, REFRESH_2)));
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const access = await manager.getAccessToken().then((value) => {
      events.push(`resolved-${value === ACCESS_2 ? 'new-access' : 'wrong-access'}`);
      return value;
    });

    expect(access).toBe(ACCESS_2);
    expect(events).toEqual(['stored-rotated-refresh', 'resolved-new-access']);
  });

  it('retries a lost refresh response after 1 s and 3 s with the same token', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const callTimes: number[] = [];
    const bodies: string[] = [];
    let count = 0;
    const requests = responseTransport((request) => {
      callTimes.push(clock.monotonic());
      bodies.push(request.body ?? '');
      count++;
      if (count === 1) throw new NetworkError('tunnel dropped the response');
      if (count === 2) return json(520, 'proxy failure');
      return json(200, tokenResponse(ACCESS_2, REFRESH_2));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const access = manager.getAccessToken();
    await settle();
    expect(requests.calls).toHaveLength(1);
    clock.advance(999);
    await settle();
    expect(requests.calls).toHaveLength(1);
    clock.advance(1);
    await settle();
    expect(requests.calls).toHaveLength(2);
    clock.advance(2_999);
    await settle();
    expect(requests.calls).toHaveLength(2);
    clock.advance(1);

    await expect(access).resolves.toBe(ACCESS_2);
    expect(callTimes).toEqual([0, 1_000, 4_000]);
    expect(bodies.map((body) => JSON.parse(body))).toEqual([
      { grant_type: 'refresh_token', refresh_token: REFRESH_1 },
      { grant_type: 'refresh_token', refresh_token: REFRESH_1 },
      { grant_type: 'refresh_token', refresh_token: REFRESH_1 },
    ]);
  });

  it('keeps the stored session unchanged and reports offline after all refresh retries fail', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const original = persistedSession();
    secrets.set(sessionSecretName(ID), original);
    let count = 0;
    const requests = responseTransport(() => {
      count++;
      if (count === 2) return json(503, errorBody('request_timeout', REFRESH_1));
      throw new NetworkError(REFRESH_1);
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const access = manager.getAccessToken();
    await settle();
    clock.advance(1_000);
    await settle();
    clock.advance(3_000);

    const error = await access.then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(NetworkError);
    expect(String(error)).toBe('NetworkError: Could not refresh the session');
    expect(String(error)).not.toContain(REFRESH_1);
    expect(secrets.get(sessionSecretName(ID))).toBe(original);
    expect(manager.getState()).toMatchObject({ kind: 'signed_in' });
    expect(requests.calls).toHaveLength(3);
  });

  it('goes to revoked on session_revoked and clears the secret', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const requests = responseTransport(() =>
      json(401, errorBody('session_revoked', `do not display ${REFRESH_1}`)),
    );
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    await expect(manager.getAccessToken()).resolves.toBeNull();
    expect(manager.getState()).toEqual({ kind: 'revoked', message: 'This device session has been revoked.' });
    expect(JSON.stringify(manager.getState())).not.toContain(REFRESH_1);
    expect(secrets.get(sessionSecretName(ID))).toBe('');
  });

  it('signs out on invalid_grant and clears the stale refresh token', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const requests = responseTransport(() => json(400, errorBody('invalid_grant')));
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    await expect(manager.getAccessToken()).resolves.toBeNull();
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    expect(secrets.get(sessionSecretName(ID))).toBe('');
  });

  it('never sends a stored refresh token to a different configured server', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const original = persistedSession(REFRESH_1, BASE);
    secrets.set(sessionSecretName(ID), original);
    const requests = responseTransport((request) => {
      expect(request.url).toBe(`${BASE}/v2/auth/token`);
      return json(200, tokenResponse(ACCESS_1, REFRESH_2));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock, `${OTHER_BASE}/`);

    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    await expect(manager.getAccessToken()).resolves.toBeNull();
    expect(requests.calls).toHaveLength(0);
    expect(secrets.get(sessionSecretName(ID))).toBe(original);

    manager.configure(`${BASE}/`);
    expect(manager.getState()).toMatchObject({ kind: 'signed_in' });
    await expect(manager.getAccessToken()).resolves.toBe(ACCESS_1);
    expect(requests.calls).toHaveLength(1);
  });

  it('signOut posts with an available access token and always clears local state', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const requests = responseTransport((request) => {
      const path = new URL(request.url).pathname;
      if (path === '/v2/auth/token') return json(200, tokenResponse());
      expect(request.url).toBe(`${BASE}/v2/auth/sign-out`);
      expect(request.headers).toEqual({
        Authorization: `Bearer ${ACCESS_1}`,
        'Content-Type': 'application/json',
        [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
      });
      throw new NetworkError('offline');
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    await expect(manager.signOut()).resolves.toBeUndefined();
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(requests.calls).toHaveLength(2);
  });

  it('does not refresh merely to sign out after a restart', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const requests = responseTransport(() => {
      throw new Error('sign-out must not make a request without an in-memory access token');
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    await manager.signOut();
    expect(requests.calls).toHaveLength(0);
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
  });

  it('never exposes tokens, codes, or verifiers through errors, state, or non-secret storage', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const requests = responseTransport(() =>
      json(422, errorBody('validation_failed', `${ACCESS_1} ${REFRESH_1} ${CODE} ${VERIFIER}`)),
    );
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const error = await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios').then(
      () => null,
      (reason: unknown) => reason,
    );
    const publicText = `${String(error)} ${JSON.stringify(manager.getState())}`;
    for (const secret of [ACCESS_1, REFRESH_1, CODE, VERIFIER]) expect(publicText).not.toContain(secret);
    expect(secrets.writes.every(({ name }) => name === sessionSecretName(ID))).toBe(true);
  });
});
