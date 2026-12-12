import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  pendingSecretName,
  sessionSecretName,
  SessionManager,
  type SecretStore,
} from '../src/account/session';
import { SignInFlow } from '../src/account/signin';
import { API_VERSION_HEADER, CLIENT_API_VERSION, type TokenResponse, type UserInfo } from '../src/client/contract';
import { NetworkError, type HttpRequest, type HttpResponse, type HttpTransport } from '../src/client/transport';
import { SyncApi } from '../src/sync/api';
import { BASE, FakeClock, deferred, errorBody, flush, json } from './helpers';

const ID = '0123456789abcdef';
const OTHER_BASE = 'https://other.example.test/root';
const DEVICE_ID = '11111111111111111111111111111111';
const ACCESS_1 = `kat_0123456789abcdef_${'A'.repeat(43)}`;
const ACCESS_2 = `kat_1111111111111111_${'B'.repeat(43)}`;
const REFRESH_1 = `krt_2222222222222222_${'C'.repeat(43)}`;
const REFRESH_2 = `krt_3333333333333333_${'D'.repeat(43)}`;
const CODE = 'ABCDE12345';
const VERIFIER = 'v'.repeat(43);

const requestJson = (request: HttpRequest | undefined): unknown => {
  if (typeof request?.body !== 'string') throw new Error('Expected a JSON request body');
  return JSON.parse(request.body) as unknown;
};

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

function persistedPending(clock: FakeClock, baseUrl = BASE, state = 's'.repeat(32)): string {
  return JSON.stringify({
    v: 1,
    state,
    verifier: VERIFIER,
    started_at: clock.now(),
    base_url: baseUrl,
    device_name: 'iPad',
    platform: 'ios',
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
  await flush();
}

describe('sync requests across session changes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('never retries a late grant 401 under a new sign-in on the same service', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const tokens = [tokenResponse(), { ...tokenResponse(ACCESS_2, REFRESH_2),
      device_session_id: '3'.repeat(32), user: { ...USER, id: '4'.repeat(32) } }];
    const sessions = newConfiguredManager(async () => json(200, tokens.shift()), secrets, clock);
    const login = async () => {
      secrets.set(pendingSecretName(ID), persistedPending(clock));
      await sessions.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
    };
    await login();
    const late = deferred<HttpResponse>();
    const requests = responseTransport(() => late.promise);
    const api = new SyncApi(requests.transport, sessions, BASE, 1000);
    const grant = api.grantCompanions('a'.repeat(32), ['b'.repeat(32)]);
    await flush();
    expect(requests.calls).toHaveLength(1);
    await login();
    expect(await sessions.getAccessToken(BASE)).toBe(ACCESS_2);
    late.resolve(json(401, errorBody('auth_invalid')));
    await expect(grant).rejects.toMatchObject({ kind: 'auth' });
    expect(requests.calls.map((call) => call.headers.Authorization)).toEqual([`Bearer ${ACCESS_1}`]);
  });

  it('keeps expired-token refresh failures transient for people lookup', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const sessions = newConfiguredManager(async () => { throw new NetworkError('offline'); }, secrets, clock);
    const api = new SyncApi(vi.fn(), sessions, BASE, 1000);
    const result = api.people('a'.repeat(32)).catch((error: unknown) => error);
    await flush();
    clock.advance(1000);
    await flush();
    clock.advance(3000);
    expect(await result).toMatchObject({ kind: 'network' });
    expect(sessions.getState().kind).toBe('signed_in');
  });
});

describe('session secret names', () => {
  it('uses vault-install-specific names containing only safe characters', () => {
    expect(sessionSecretName(ID)).toBe(`akashic-records-session-${ID}`);
    expect(pendingSecretName(ID)).toBe(`akashic-records-pending-signin-${ID}`);
    expect(sessionSecretName(ID)).toMatch(/^[a-z0-9-]+$/);
    expect(() => sessionSecretName('../wrong')).toThrowError('Invalid install ID');
  });
});

describe('SignInFlow', () => {
  it('consumes a prepared flow synchronously, replenishes it, and discards it on cancel and dispose', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const sessions = newConfiguredManager(vi.fn(), secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    await flow.prepare();
    expect(secrets.writes).toHaveLength(0);

    const first = flow.beginPrepared(BASE, 'iPad', 'ios');

    expect(first).toMatch(/^https:\/\/knowledge-api\.example\.test\/auth\/start\?/);
    expect(secrets.get(pendingSecretName(ID))).toContain(new URL(first ?? '').searchParams.get('state'));
    expect(flow.beginPrepared(BASE, 'iPad', 'ios')).toBeNull();
    await flow.prepare();
    expect(flow.beginPrepared(BASE, 'iPad', 'ios')).not.toBeNull();
    await flow.prepare();
    flow.cancel();
    expect(flow.beginPrepared(BASE, 'iPad', 'ios')).toBeNull();
    await flow.prepare();
    flow.dispose();
    expect(flow.beginPrepared(BASE, 'iPad', 'ios')).toBeNull();
  });

  it('does not persist or return a URL when disposed during PKCE generation', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const sessions = newConfiguredManager(vi.fn(), secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    const begin = flow.begin(BASE, 'iPad', 'ios');
    flow.dispose();
    await expect(begin).resolves.toBeNull();
    await expect(flow.begin(BASE, 'iPad', 'ios')).resolves.toBeNull();
    expect(secrets.writes).toHaveLength(0);
  });

  it.each(['success', 'invalid_grant', 'network failure'] as const)('ignores exchange %s after the flow alone is disposed', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const sessions = newConfiguredManager(requests.transport, secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    await flow.begin(BASE, 'iPad', 'ios');
    const completion = flow.completeFromTypedCode(CODE);
    const writes = secrets.writes.length;
    const state = sessions.getState();
    flow.dispose();
    if (outcome === 'network failure') answer.reject(new NetworkError('offline'));
    else answer.resolve(outcome === 'success' ? json(200, tokenResponse()) : json(400, errorBody(outcome)));
    await expect(completion).resolves.toBe(state);
    await flow.completeFromTypedCode(CODE);
    expect(requests.calls).toHaveLength(1);
    expect(secrets.writes).toHaveLength(writes);
    expect(sessions.getState()).toBe(state);
  });

  it.each(['success', 'invalid_grant', 'session_revoked'] as const)(
    'replaces the stored session when a refresh finishes with %s during the current sign-in',
    async (outcome) => {
      const clock = new FakeClock();
      const secrets = new MemorySecrets();
      secrets.set(sessionSecretName(ID), persistedSession());
      const refreshAnswer = deferred<HttpResponse>();
      const exchangeAnswer = deferred<HttpResponse>();
      let count = 0;
      const requests = responseTransport(() => ++count === 1 ? refreshAnswer.promise : exchangeAnswer.promise);
      const sessions = newConfiguredManager(requests.transport, secrets, clock);
      const refresh = sessions.getAccessToken(BASE);
      const flow = new SignInFlow(sessions, secrets, ID, clock);
      await flow.begin(BASE, 'iPad', 'ios');
      const exchange = flow.completeFromTypedCode(CODE);
      const pending = secrets.get(pendingSecretName(ID));

      refreshAnswer.resolve(outcome === 'success'
        ? json(200, tokenResponse(ACCESS_2, REFRESH_2))
        : json(401, errorBody(outcome)));
      await refresh;
      expect(secrets.get(pendingSecretName(ID))).toBe(pending);
      expect(secrets.get(sessionSecretName(ID))).toBe(outcome === 'success' ? persistedSession(REFRESH_2) : '');
      exchangeAnswer.resolve(json(200, tokenResponse()));

      await expect(exchange).resolves.toMatchObject({ kind: 'signed_in' });
      expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
      expect(secrets.get(pendingSecretName(ID))).toBe('');
      await expect(sessions.getAccessToken(BASE)).resolves.toBe(ACCESS_1);
      expect(requests.calls).toHaveLength(2);
    },
  );

  describe.each([BASE, OTHER_BASE])('overlapping sign-ins at %s', (baseUrl) => {
    it.each(['older first', 'newer first', 'older invalid_grant', 'older session_revoked'] as const)(
      'keeps the newest flow when responses arrive: %s',
      async (order) => {
        const clock = new FakeClock();
        const secrets = new MemorySecrets();
        const opened: string[] = [];
        const olderAnswer = deferred<HttpResponse>();
        const newerAnswer = deferred<HttpResponse>();
        let count = 0;
        const requests = responseTransport(() => ++count === 1 ? olderAnswer.promise : newerAnswer.promise);
        const sessions = newConfiguredManager(requests.transport, secrets, clock);
        const flow = new SignInFlow(sessions, secrets, ID, clock);
        opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');
        const older = flow.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') });
        opened.push((await flow.begin(baseUrl, 'Phone', 'android')) ?? '');
        const pending = secrets.get(pendingSecretName(ID));
        const newer = flow.completeFromTypedCode(CODE);
        const stateBefore = sessions.getState();
        const writesBefore = secrets.writes.length;
        const listener = vi.fn();
        sessions.subscribe(listener);
        expect(requests.calls).toHaveLength(2);
        expect(requests.calls[1]?.url).toBe(`${baseUrl}/v2/auth/token`);
        expect(requestJson(requests.calls[1])).toMatchObject({
          code_verifier: (JSON.parse(pending ?? '') as { verifier: string }).verifier,
          device_name: 'Phone',
          platform: 'android',
        });

        const finishOlder = async () => {
          if (order === 'older invalid_grant') {
            olderAnswer.resolve(json(400, errorBody('invalid_grant')));
            await expect(older).rejects.toMatchObject({ code: 'invalid_grant' });
          } else {
            olderAnswer.resolve(order === 'older session_revoked'
              ? json(401, errorBody('session_revoked'))
              : json(200, tokenResponse()));
            await older;
          }
        };

        if (order !== 'newer first') {
          await finishOlder();
          expect(secrets.get(sessionSecretName(ID))).toBeNull();
          expect(secrets.get(pendingSecretName(ID))).toBe(pending);
          expect(secrets.writes).toHaveLength(writesBefore);
          expect(sessions.getState()).toBe(stateBefore);
          expect(listener).not.toHaveBeenCalled();
        }

        newerAnswer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));
        const newerState = await newer;
        expect(newerState.kind).toBe('signed_in');
        const writesAfter = secrets.writes.length;
        if (order === 'newer first') await finishOlder();

        expect(JSON.parse(secrets.get(sessionSecretName(ID)) ?? '')).toEqual({
          ...(JSON.parse(persistedSession(REFRESH_2, baseUrl)) as Record<string, unknown>),
          device_name: 'Phone',
        });
        expect(secrets.get(pendingSecretName(ID))).toBe('');
        expect(secrets.writes).toHaveLength(writesAfter);
        expect(sessions.getState()).toBe(newerState);
        expect(listener).toHaveBeenCalledExactlyOnceWith(newerState);
        await expect(sessions.getAccessToken(baseUrl)).resolves.toBe(ACCESS_2);
        expect(requests.calls).toHaveLength(2);
      },
    );
  });

  it.each(['redirect', 'typed', 'mixed'] as const)('shares duplicate %s completions for one pending flow', async (mode) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const sessions = newConfiguredManager(requests.transport, secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');
    const redirect = () => flow.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') });

    const first = mode === 'typed' ? flow.completeFromTypedCode(CODE) : redirect();
    const second = mode === 'redirect' ? redirect() : flow.completeFromTypedCode(CODE);
    expect(requests.calls).toHaveLength(1);
    answer.resolve(json(200, tokenResponse()));

    const results = await Promise.all([first, second]);
    expect(results[0]).toMatchObject({ kind: 'signed_in' });
    expect(results[1]).toBe(results[0]);
    expect(secrets.get(pendingSecretName(ID))).toBe('');
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
  });

  it('shares an invalid_grant result between duplicate completions', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const sessions = newConfiguredManager(requests.transport, secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    await flow.begin(BASE, 'iPad', 'ios');
    const results = Promise.allSettled([
      flow.completeFromTypedCode(CODE),
      flow.completeFromTypedCode(CODE),
    ]);
    expect(requests.calls).toHaveLength(1);
    answer.resolve(json(400, errorBody('invalid_grant')));

    expect(await results).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ code: 'invalid_grant' }) },
      { status: 'rejected', reason: expect.objectContaining({ code: 'invalid_grant' }) },
    ]);
    expect(secrets.get(pendingSecretName(ID))).toBe('');
  });

  it.each(['success', 'invalid_grant'] as const)('preserves a replacement pending flow after an older %s', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const answer = deferred<HttpResponse>();
    let count = 0;
    const requests = responseTransport(() => ++count === 1 ? answer.promise : json(200, tokenResponse(ACCESS_2, REFRESH_2)));
    const sessions = newConfiguredManager(requests.transport, secrets, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');
    const first = flow.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') });
    opened.push((await flow.begin(OTHER_BASE, 'Phone', 'android')) ?? '');
    const replacement = secrets.get(pendingSecretName(ID));
    expect(pendingState(opened[1] ?? '')).not.toBe(pendingState(opened[0] ?? ''));

    answer.resolve(outcome === 'success' ? json(200, tokenResponse()) : json(400, errorBody(outcome)));
    if (outcome === 'success') await first;
    else await expect(first).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(secrets.get(pendingSecretName(ID))).toBe(replacement);
    expect(secrets.get(sessionSecretName(ID))).toBeNull();

    await expect(flow.completeFromTypedCode(CODE)).resolves.toMatchObject({ kind: 'signed_in' });
    expect(requests.calls).toHaveLength(2);
    expect(requests.calls[1]?.url).toBe(`${OTHER_BASE}/v2/auth/token`);
    expect(requestJson(requests.calls[1])).toMatchObject({
      code_verifier: (JSON.parse(replacement ?? '') as { verifier: string }).verifier,
      device_name: 'Phone',
      platform: 'android',
    });
    expect(secrets.get(pendingSecretName(ID))).toBe('');
  });

  it('completes after restart from persisted pending sign-in', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const opened: string[] = [];
    const firstTransport = responseTransport(() => {
      throw new Error('the first plugin instance must not exchange the code');
    });
    const sessionsA = new SessionManager(firstTransport.transport, secrets, ID, clock);
    opened.push((await new SignInFlow(sessionsA, secrets, ID, clock).begin(BASE, 'iPad', 'ios')) ?? '');

    const exchange = responseTransport((request) => {
      expect(request.url).toBe(`${BASE}/v2/auth/token`);
      expect(request.headers).toEqual({
        'Content-Type': 'application/json',
        [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
      });
      const body = requestJson(request) as Record<string, unknown>;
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
    freshSessions.configure(BASE);
    const fresh = new SignInFlow(freshSessions, secrets, ID, clock);
    await fresh.prepare();
    const state = await fresh.completeFromRedirect({ code: CODE, state: pendingState(opened[0] ?? '') });

    expect(state).toEqual({ kind: 'signed_in', user: USER, deviceSessionId: DEVICE_ID, deviceName: 'iPad' });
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

  it('returns the normalized browser URL only after persisting the complete pending flow', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    const events: string[] = [];
    const originalSet = secrets.set.bind(secrets);
    secrets.set = (name, value) => {
      events.push('stored');
      originalSet(name, value);
    };
    const sessions = new SessionManager(vi.fn(), secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);

    const returned = await flow.begin(`${BASE}/`, 'Phone & tablet', 'android');
    events.push('returned');

    expect(events).toEqual(['stored', 'returned']);
    const parsed = new URL(returned ?? '');
    expect(`${parsed.origin}${parsed.pathname}`).toBe(`${BASE}/auth/start`);
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      client: 'obsidian',
      code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: 'S256',
      state: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      device_name: 'Phone & tablet',
      platform: 'android',
    });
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
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');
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
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');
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
    const flow = new SignInFlow(newConfiguredManager(vi.fn(), secrets, clock), secrets, ID, clock);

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
      const body = requestJson(request) as { code: string };
      expect(body.code).toBe('0011100111');
      return json(200, tokenResponse());
    });
    const sessions = new SessionManager(exchange.transport, secrets, ID, clock);
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');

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
    const flow = new SignInFlow(sessions, secrets, ID, clock);
    opened.push((await flow.begin(BASE, 'iPad', 'ios')) ?? '');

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
    const flow = new SignInFlow(new SessionManager(vi.fn(), secrets, ID, clock), secrets, ID, clock);
    await flow.begin(BASE, 'iPad', 'ios');
    const pending = secrets.get(pendingSecretName(ID));

    await expect(flow.completeFromTypedCode('ABCDE-UFGHJ')).rejects.toThrowError('Enter a valid 10-character code');
    expect(secrets.get(pendingSecretName(ID))).toBe(pending);
  });
});

describe('SessionManager', () => {
  it.each(['stored', 'cached', 'refreshing'] as const)('returns no token or refresh for a mismatched request URL with a %s token', async (phase) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => phase === 'refreshing' ? answer.promise : json(200, tokenResponse()));
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    let refresh: Promise<string | null> | undefined;
    if (phase === 'cached') await manager.getAccessToken(BASE);
    if (phase === 'refreshing') refresh = manager.getAccessToken(BASE);
    const count = requests.calls.length;
    await expect(manager.getAccessToken(OTHER_BASE)).resolves.toBeNull();
    await expect(manager.onUnauthorized(OTHER_BASE, ACCESS_1)).resolves.toBeNull();
    expect(requests.calls).toHaveLength(count);
    answer.resolve(json(200, tokenResponse()));
    if (refresh) await refresh;
    await expect(manager.getAccessToken(` ${BASE}/// `)).resolves.toBe(ACCESS_1);
    expect(requests.calls.every((request) => request.url === `${BASE}/v2/auth/token`)).toBe(true);
  });

  it.each(['success', 'invalid_grant', 'session_revoked', 'network failure'] as const)('ignores a refresh %s after disposal and drops listeners', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const listener = vi.fn();
    manager.subscribe(listener);
    const state = manager.getState();
    const writes = secrets.writes.length;
    const refresh = manager.getAccessToken(BASE);
    manager.dispose();
    manager.dispose();
    manager.configure(OTHER_BASE);
    if (outcome === 'network failure') answer.reject(new NetworkError('offline'));
    else answer.resolve(outcome === 'success' ? json(200, tokenResponse()) : json(401, errorBody(outcome)));
    await expect(refresh).resolves.toBeNull();
    await manager.signOut();
    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
    await expect(manager.onUnauthorized(BASE, ACCESS_1)).resolves.toBeNull();
    expect(requests.calls).toHaveLength(1);
    expect(secrets.writes).toHaveLength(writes);
    expect(manager.getState()).toBe(state);
    expect(listener).not.toHaveBeenCalled();
    expect(clock.timers.size).toBe(0);
    expect((manager as unknown as { listeners: Set<unknown> }).listeners.size).toBe(0);
  });

  it.each(['missing', 'different verifier'] as const)('rejects an exchange with a %s pending flow', async (pending) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    if (pending === 'different verifier') secrets.set(pendingSecretName(ID), persistedPending(clock));
    const requests = responseTransport(() => json(200, tokenResponse()));
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    await expect(manager.exchangeCode(CODE, 'x'.repeat(43), 'iPad', 'ios')).rejects.toMatchObject({
      code: 'no_pending_signin',
    });
    expect(secrets.get(sessionSecretName(ID))).toBeNull();
    expect(requests.calls).toHaveLength(0);
  });

  it('persists the current flow after the session was stored externally', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const exchange = manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    secrets.set(sessionSecretName(ID), persistedSession(REFRESH_2));
    answer.resolve(json(200, tokenResponse()));

    await expect(exchange).resolves.toMatchObject({ kind: 'signed_in' });
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
    await expect(manager.getAccessToken(BASE)).resolves.toBe(ACCESS_1);
    expect(requests.calls).toHaveLength(1);
  });

  it('joins a forced refresh before returning a locally fresh cached access token', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const answer = deferred<HttpResponse>();
    let count = 0;
    const requests = responseTransport(() => ++count === 1 ? json(200, tokenResponse()) : answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    const forced = manager.onUnauthorized(BASE, ACCESS_1);
    const proactive = manager.getAccessToken(BASE);
    const anotherForced = manager.onUnauthorized(BASE, ACCESS_1);
    expect(proactive).toBe(forced);
    expect(requests.calls).toHaveLength(2);
    answer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));

    await expect(Promise.all([forced, proactive, anotherForced])).resolves.toEqual([ACCESS_2, ACCESS_2, ACCESS_2]);
    expect(requests.calls).toHaveLength(2);
  });

  it.each(['success', 'session_revoked'] as const)('re-sends the same token on a later call after retry exhaustion: %s', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    let count = 0;
    const requests = responseTransport(() => {
      count++;
      if (count === 1) return json(200, tokenResponse());
      if (count <= 4) throw new NetworkError('offline');
      return outcome === 'success' ? json(200, tokenResponse(ACCESS_2, REFRESH_2)) : json(401, errorBody(outcome));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
    const first = manager.onUnauthorized(BASE, ACCESS_1);
    await settle();
    clock.advance(1_000);
    await settle();
    clock.advance(3_000);
    await expect(first).rejects.toBeInstanceOf(NetworkError);
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
    expect(manager.getState().kind).toBe('signed_in');

    clock.advance(31_000);
    await expect(manager.getAccessToken(BASE)).resolves.toBe(outcome === 'success' ? ACCESS_2 : null);
    expect(requests.calls.slice(1).map((request) => requestJson(request))).toEqual(
      Array.from({ length: 4 }, () => ({ grant_type: 'refresh_token', refresh_token: REFRESH_1 })),
    );
    expect(secrets.get(sessionSecretName(ID))).toBe(outcome === 'success' ? persistedSession(REFRESH_2) : '');
    expect(manager.getState().kind).toBe(outcome === 'success' ? 'signed_in' : 'revoked');
  });

  it('treats equivalent configuration as a no-op during exchanges, cached access, and refreshes', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const exchangeAnswer = deferred<HttpResponse>();
    const refreshAnswer = deferred<HttpResponse>();
    let count = 0;
    const requests = responseTransport(() => ++count === 1 ? exchangeAnswer.promise : refreshAnswer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const listener = vi.fn();
    manager.subscribe(listener);

    const exchange = manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
    manager.configure(` ${BASE}/// `);
    expect(listener).not.toHaveBeenCalled();
    exchangeAnswer.resolve(json(200, tokenResponse()));
    await expect(exchange).resolves.toMatchObject({ kind: 'signed_in' });
    manager.configure(`${BASE}/`);
    await expect(manager.getAccessToken(BASE)).resolves.toBe(ACCESS_1);
    expect(requests.calls).toHaveLength(1);

    const refresh = manager.onUnauthorized(BASE, ACCESS_1);
    manager.configure(BASE);
    const joined = manager.getAccessToken(BASE);
    refreshAnswer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));
    await expect(Promise.all([refresh, joined])).resolves.toEqual([ACCESS_2, ACCESS_2]);
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession(REFRESH_2));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(requests.calls).toHaveLength(2);
  });

  it('persists a rotation while another URL is configured and uses it when switching back', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    let count = 0;
    const requests = responseTransport(() => ++count === 1 ? answer.promise : json(200, tokenResponse()));
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const first = manager.getAccessToken(BASE);
    manager.configure(OTHER_BASE);
    const listener = vi.fn();
    manager.subscribe(listener);
    answer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));

    await expect(first).resolves.toBeNull();
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession(REFRESH_2));
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    expect(listener).not.toHaveBeenCalled();
    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
    manager.configure(BASE);
    await expect(manager.getAccessToken(BASE)).resolves.toBe(ACCESS_1);
    expect(requests.calls.map((request) => request.url)).toEqual([`${BASE}/v2/auth/token`, `${BASE}/v2/auth/token`]);
    expect(requestJson(requests.calls[1])).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH_2 });
  });

  it('joins the original refresh after switching away and back before it completes', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const first = manager.getAccessToken(BASE);
    manager.configure(OTHER_BASE);
    manager.configure(BASE);
    const second = manager.getAccessToken(BASE);
    expect(requests.calls).toHaveLength(1);
    answer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));
    await expect(Promise.all([first, second])).resolves.toEqual([ACCESS_2, ACCESS_2]);
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession(REFRESH_2));
  });

  it.each(['invalid_grant', 'session_revoked'] as const)('clears the originating stored session on %s without changing another configuration', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const manager = newConfiguredManager(responseTransport(() => answer.promise).transport, secrets, clock);
    const first = manager.getAccessToken(BASE);
    manager.configure(OTHER_BASE);
    const listener = vi.fn();
    manager.subscribe(listener);
    answer.resolve(json(401, errorBody(outcome)));

    await expect(first).resolves.toBeNull();
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    expect(listener).not.toHaveBeenCalled();
  });

  it.each(['success', 'invalid_grant', 'session_revoked'] as const)('preserves an externally stored session after a stale refresh returns %s', async (outcome) => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const manager = newConfiguredManager(responseTransport(() => answer.promise).transport, secrets, clock);
    const first = manager.getAccessToken(BASE);
    const state = manager.getState();
    const replacement = persistedSession(REFRESH_2);
    secrets.set(sessionSecretName(ID), replacement);
    const writes = secrets.writes.length;
    const listener = vi.fn();
    manager.subscribe(listener);
    answer.resolve(outcome === 'success' ? json(200, tokenResponse()) : json(401, errorBody(outcome)));

    await first;
    expect(secrets.get(sessionSecretName(ID))).toBe(replacement);
    expect(secrets.writes).toHaveLength(writes);
    expect(manager.getState()).toBe(state);
    expect(listener).not.toHaveBeenCalled();
  });

  describe.each(['refresh', 'exchange'] as const)('late %s outcomes', (operation) => {
    describe.each([BASE, OTHER_BASE])('with a newer sign-in at %s', (baseUrl) => {
      it.each(['success', 'invalid_grant', 'session_revoked'] as const)('ignores stale %s and preserves the newer access token', async (outcome) => {
        const clock = new FakeClock();
        const secrets = new MemorySecrets();
        secrets.set(sessionSecretName(ID), persistedSession());
        secrets.set(pendingSecretName(ID), persistedPending(clock));
        const answer = deferred<HttpResponse>();
        let count = 0;
        const requests = responseTransport(() => ++count === 1 ? answer.promise : json(200, tokenResponse(ACCESS_2, REFRESH_2)));
        const manager = newConfiguredManager(requests.transport, secrets, clock);
        const first = operation === 'refresh' ? manager.getAccessToken(BASE) : manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
        manager.configure(baseUrl);
        secrets.set(pendingSecretName(ID), persistedPending(clock, baseUrl, 't'.repeat(32)));
        const newState = await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
        expect(newState.kind).toBe('signed_in');
        secrets.set(pendingSecretName(ID), '');
        await expect(manager.getAccessToken(baseUrl)).resolves.toBe(ACCESS_2);
        const listener = vi.fn();
        manager.subscribe(listener);
        answer.resolve(outcome === 'success' ? json(200, tokenResponse()) : json(401, errorBody(outcome)));

        if (operation === 'exchange' && outcome === 'invalid_grant') await expect(first).rejects.toMatchObject({ code: outcome });
        else await first;
        expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession(REFRESH_2, baseUrl));
        expect(manager.getState()).toBe(newState);
        expect(listener).not.toHaveBeenCalled();
        await expect(manager.getAccessToken(baseUrl)).resolves.toBe(ACCESS_2);
        expect(requests.calls).toHaveLength(2);
      });
    });

    it('does not resurrect a session after explicit sign-out', async () => {
      const clock = new FakeClock();
      const secrets = new MemorySecrets();
      if (operation === 'refresh') secrets.set(sessionSecretName(ID), persistedSession());
      secrets.set(pendingSecretName(ID), persistedPending(clock));
      const answer = deferred<HttpResponse>();
      const requests = responseTransport((request) => request.url.endsWith('/sign-out') ? json(200, {}) : answer.promise);
      const manager = newConfiguredManager(requests.transport, secrets, clock);
      const first = operation === 'refresh' ? manager.getAccessToken(BASE) : manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
      const signOut = manager.signOut();
      answer.resolve(json(200, tokenResponse()));
      await first;
      await signOut;
      expect(secrets.get(sessionSecretName(ID))).toBe('');
      expect(manager.getState()).toEqual({ kind: 'signed_out' });
    });
  });

  it('persists an exchange for its original URL without signing into a different configuration', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const answer = deferred<HttpResponse>();
    const manager = newConfiguredManager(responseTransport(() => answer.promise).transport, secrets, clock);
    const first = manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
    manager.configure(OTHER_BASE);
    answer.resolve(json(200, tokenResponse()));
    await expect(first).resolves.toEqual({ kind: 'signed_out' });
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
    manager.configure(BASE);
    expect(manager.getState().kind).toBe('signed_in');
  });

  it('refreshes on 401 even when the monotonic clock says the token is fresh', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const requests = responseTransport((request) => {
      const body = requestJson(request) as { grant_type: string };
      if (body.grant_type === 'authorization_code') return json(200, tokenResponse(ACCESS_1, REFRESH_1));
      expect(body).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH_1 });
      return json(200, tokenResponse(ACCESS_2, REFRESH_2));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    expect(await manager.getAccessToken(BASE)).toBe(ACCESS_1);
    expect(await manager.onUnauthorized(BASE, ACCESS_1)).toBe(ACCESS_2);
    expect(requests.calls).toHaveLength(2);
  });

  it('shares one forced refresh when several requests receive 401 together', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const refreshAnswer = deferred<HttpResponse>();
    const requests = responseTransport((request) => {
      const body = requestJson(request) as { grant_type: string };
      return body.grant_type === 'authorization_code'
        ? json(200, tokenResponse(ACCESS_1, REFRESH_1))
        : refreshAnswer.promise;
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');

    const first = manager.onUnauthorized(BASE, ACCESS_1);
    const second = manager.onUnauthorized(BASE, ACCESS_1);
    expect(requests.calls).toHaveLength(2);
    refreshAnswer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));

    await expect(Promise.all([first, second])).resolves.toEqual([ACCESS_2, ACCESS_2]);
    expect(requests.calls).toHaveLength(2);
  });

  it('does not rotate a different current token even near its local expiry after a stale 401', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    const requests = responseTransport(() => json(200, tokenResponse(ACCESS_2, REFRESH_2)));
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    await manager.exchangeCode(CODE, VERIFIER, 'iPad', 'ios');
    clock.advance(850_000);
    await expect(manager.onUnauthorized(BASE, ACCESS_1)).resolves.toBe(ACCESS_2);
    expect(requests.calls).toHaveLength(1);
    manager.dispose();
  });

  it('runs one refresh for concurrent getAccessToken calls', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const answer = deferred<HttpResponse>();
    const requests = responseTransport(() => answer.promise);
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const first = manager.getAccessToken(BASE);
    const second = manager.getAccessToken(BASE);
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

    const access = await manager.getAccessToken(BASE).then((value) => {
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
      bodies.push(typeof request.body === 'string' ? request.body : '');
      count++;
      if (count === 1) throw new NetworkError('tunnel dropped the response');
      if (count === 2) return json(520, 'proxy failure');
      return json(200, tokenResponse(ACCESS_2, REFRESH_2));
    });
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    const access = manager.getAccessToken(BASE);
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

    const access = manager.getAccessToken(BASE);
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

    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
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

    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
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
    await expect(manager.getAccessToken(BASE)).resolves.toBeNull();
    expect(requests.calls).toHaveLength(0);
    expect(secrets.get(sessionSecretName(ID))).toBe(original);

    manager.configure(`${BASE}/`);
    expect(manager.getState()).toMatchObject({ kind: 'signed_in' });
    await expect(manager.getAccessToken(BASE)).resolves.toBe(ACCESS_1);
    expect(requests.calls).toHaveLength(1);
  });

  it('signOut posts with an available access token and always clears local state', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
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

    await expect(manager.signOut()).resolves.toBe(false);
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(requests.calls).toHaveLength(2);
  });

  it('refreshes to revoke the saved session after a restart', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const requests = responseTransport((request) => request.url.endsWith('/token')
      ? json(200, tokenResponse()) : json(200, {}));
    const manager = newConfiguredManager(requests.transport, secrets, clock);

    await manager.signOut();
    expect(requests.calls.map((request) => request.url)).toEqual([`${BASE}/v2/auth/token`, `${BASE}/v2/auth/sign-out`]);
    expect(secrets.get(sessionSecretName(ID))).toBe('');
    expect(manager.getState()).toEqual({ kind: 'signed_out' });
  });

  it('never exposes tokens, codes, or verifiers through rejected-exchange errors or state', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(pendingSecretName(ID), persistedPending(clock));
    secrets.writes.length = 0;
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
    expect(secrets.writes).toHaveLength(0);
  });

  it('bounds every stalled refresh attempt to ten seconds and retries at one and three seconds', async () => {
    const clock = new FakeClock();
    const secrets = new MemorySecrets();
    secrets.set(sessionSecretName(ID), persistedSession());
    const requests = responseTransport(() => new Promise(() => undefined));
    const manager = newConfiguredManager(requests.transport, secrets, clock);
    const refresh = manager.getAccessToken(BASE);
    const failed = expect(refresh).rejects.toBeInstanceOf(NetworkError);
    for (const delay of [1_000, 3_000]) {
      clock.advance(9_999); await settle();
      expect(manager.getAccessToken(BASE)).toBe(refresh);
      clock.advance(1); await settle();
      const count = requests.calls.length;
      clock.advance(delay - 1); await settle();
      expect(requests.calls).toHaveLength(count);
      clock.advance(1); await settle();
      expect(requests.calls).toHaveLength(count + 1);
    }
    clock.advance(10_000); await failed;
    expect(clock.timers.size).toBe(0);
    expect(requests.calls).toHaveLength(3);
    expect(requests.calls.every((request) =>
      (requestJson(request) as { refresh_token?: string }).refresh_token === REFRESH_1)).toBe(true);
    expect(secrets.get(sessionSecretName(ID))).toBe(persistedSession());
    manager.dispose();
  });

  it.each(['same URL', 'different URL', 'newer session', 'signed out', 'disposed'] as const)(
    'applies stored-token CAS to a response arriving after its deadline with %s', async (change) => {
      const clock = new FakeClock();
      const secrets = new MemorySecrets();
      secrets.set(sessionSecretName(ID), persistedSession());
      const answer = deferred<HttpResponse>();
      const requests = responseTransport(() => answer.promise);
      const manager = newConfiguredManager(requests.transport, secrets, clock);
      const refresh = manager.getAccessToken(BASE);
      const failed = expect(refresh).rejects.toBeInstanceOf(NetworkError);
      for (const ms of [10_000, 1_000, 10_000, 3_000, 10_000]) { clock.advance(ms); await settle(); }
      await failed;
      let signOut: Promise<unknown> | undefined;
      if (change === 'different URL') manager.configure(OTHER_BASE);
      if (change === 'newer session') secrets.set(sessionSecretName(ID), persistedSession('newer-refresh'));
      if (change === 'signed out') signOut = manager.signOut();
      if (change === 'disposed') manager.dispose();
      answer.resolve(json(200, tokenResponse(ACCESS_2, REFRESH_2)));
      await settle();
      if (signOut) { clock.advance(10_000); await signOut; }
      expect(secrets.get(sessionSecretName(ID))).toBe(change === 'newer session' ? persistedSession('newer-refresh')
        : change === 'signed out' ? '' : change === 'disposed' ? persistedSession() : persistedSession(REFRESH_2));
      if (change === 'same URL') await expect(manager.getAccessToken(BASE)).resolves.toBe(ACCESS_2);
      if (change === 'different URL' || change === 'signed out') expect(manager.getState()).toEqual({ kind: 'signed_out' });
      manager.dispose();
    },
  );
});
