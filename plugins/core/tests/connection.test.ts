import { describe, expect, it } from 'vitest';
import { ConnectionService, type ConnectionSnapshot } from '../src/client/connection';
import { NetworkError, type HttpRequest, type HttpResponse } from '../src/client/transport';
import {
  BASE,
  FakeClock,
  NONCE,
  TOKEN,
  capabilities,
  deferred,
  errorBody,
  flush,
  happyRoutes,
  json,
  scripted,
} from './helpers';

function setup(routes = happyRoutes(), opts: { token?: string | null; url?: string; timeoutMs?: number; latency?: number } = {}) {
  const clock = new FakeClock();
  const { transport, calls } = scripted(routes, clock, opts.latency ?? 42);
  const service = new ConnectionService(transport, clock, () => NONCE);
  const states: ConnectionSnapshot[] = [];
  service.subscribe((s) => states.push(s));
  service.configure({
    baseUrl: opts.url ?? BASE,
    timeoutMs: opts.timeoutMs ?? 10_000,
    getToken: () => (opts.token === undefined ? TOKEN : opts.token),
  });
  return { clock, calls, service, states };
}

const expectNoTokenLeak = (s: ConnectionSnapshot) => expect(JSON.stringify(s)).not.toContain(TOKEN);

describe('configuration states', () => {
  it('is not_configured without a URL and sends nothing', async () => {
    const { service, calls } = setup(undefined, { url: '' });
    const s = await service.test();
    expect(s.kind).toBe('not_configured');
    expect(calls).toHaveLength(0);
  });

  it('rejects a plain-http remote URL before sending anything', async () => {
    const { service, calls } = setup(undefined, { url: 'http://knowledge-api.example.test' });
    const s = await service.test();
    expect(s.kind).toBe('not_configured');
    expect(s.message).toMatch(/https/);
    expect(calls).toHaveLength(0);
  });

  it('is not_configured without a token and sends nothing', async () => {
    const { service, calls } = setup(undefined, { token: null });
    const s = await service.test();
    expect(s.kind).toBe('not_configured');
    expect(s.message).toMatch(/token/i);
    expect(s.hint).toMatch(/Access token/);
    expect(calls).toHaveLength(0);
  });

  it('starts idle once configured', () => {
    const { service } = setup();
    expect(service.getSnapshot()).toMatchObject({ kind: 'idle', baseUrl: BASE });
  });
});

describe('successful round trip', () => {
  it('reports identity, API version, token name and latency', async () => {
    const { service, calls, clock, states } = setup();
    const s = await service.test();
    expect(s.kind).toBe('connected');
    expect(s.lastSuccess).toMatchObject({
      service: { instance: 'cvms02', version: '0.1.0' },
      apiVersion: '1.0',
      tokenName: 'ipad',
      latencyMs: 42,
      at: clock.now(),
    });
    expect(s.requestId).toBe('req_rt');
    expect(states.map((x) => x.kind)).toEqual(['idle', 'checking', 'connected']);
    expectNoTokenLeak(s);

    const [caps, rt] = calls as [HttpRequest, HttpRequest];
    expect(caps).toMatchObject({ method: 'GET', url: `${BASE}/v1/capabilities` });
    expect(caps.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'X-Knowledge-Api-Version': '1' });
    expect(rt).toMatchObject({ method: 'POST', url: `${BASE}/v1/connection-test` });
    expect(rt.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(rt.body ?? '')).toEqual({ nonce: NONCE });
  });

  it('honours a path prefix in the base URL', async () => {
    const { service, calls } = setup(undefined, { url: 'https://example.test/knowledge/' });
    await service.test().catch(() => undefined);
    expect(calls[0]?.url).toBe('https://example.test/knowledge/v1/capabilities');
  });
});

describe('authentication failures', () => {
  it.each([
    ['auth_invalid', /rejected/],
    ['auth_missing', /did not receive/],
  ])('maps 401 %s to auth_failed with an actionable hint', async (code, message) => {
    const { service, calls } = setup({ 'GET /v1/capabilities': () => json(401, errorBody(code, 'Token is invalid')) });
    const s = await service.test();
    expect(s.kind).toBe('auth_failed');
    expect(s.message).toMatch(message);
    expect(s.hint).toMatch(/revoked/);
    expect(s.requestId).toMatch(/^req_/);
    expect(calls).toHaveLength(1); // never proceeds to the round trip
  });
});

describe('version compatibility', () => {
  it('maps the server rejecting our API version to incompatible', async () => {
    const { service } = setup({
      'GET /v1/capabilities': () => json(400, errorBody('unsupported_api_version', 'nope', { supported_versions: [2, 3] })),
    });
    const s = await service.test();
    expect(s.kind).toBe('incompatible');
    expect(s.message).toContain('supports: 2, 3');
  });

  it('detects a server whose advertised versions exclude ours', async () => {
    const { service } = setup({
      'GET /v1/capabilities': () => json(200, capabilities({ api: { version: 2, revision: 0, supported_versions: [2] } })),
    });
    expect((await service.test()).kind).toBe('incompatible');
  });

  it('detects a server missing the connection-test capability', async () => {
    const { service } = setup({ 'GET /v1/capabilities': () => json(200, capabilities({ capabilities: [] })) });
    const s = await service.test();
    expect(s.kind).toBe('incompatible');
    expect(s.message).toMatch(/connection-test/);
  });

  it('accepts a newer revision with extra fields (additive change)', async () => {
    const routes = happyRoutes();
    routes['GET /v1/capabilities'] = () =>
      json(200, { ...capabilities({ api: { version: 1, revision: 7, supported_versions: [1, 2] } }), future: { x: 1 } });
    const s = await setup(routes).service.test();
    expect(s.kind).toBe('connected');
    expect(s.lastSuccess?.apiVersion).toBe('1.7');
  });
});

describe('network failure, timeout and recovery', () => {
  it('maps a transport failure to offline, then recovers', async () => {
    let down = true;
    const routes = happyRoutes();
    const caps = routes['GET /v1/capabilities']!;
    routes['GET /v1/capabilities'] = (req) => {
      if (down) throw new NetworkError('net::ERR_INTERNET_DISCONNECTED');
      return caps(req);
    };
    const { service } = setup(routes);
    const offline = await service.test();
    expect(offline.kind).toBe('offline');
    expect(offline.message).toContain('ERR_INTERNET_DISCONNECTED');
    expect(offline.hint).toMatch(/online/);
    down = false;
    expect((await service.test()).kind).toBe('connected');
  });

  it('times out, settles offline, and ignores the late response', async () => {
    const late = deferred<HttpResponse>();
    const { service, clock } = setup({ 'GET /v1/capabilities': () => late.promise }, { timeoutMs: 5000, latency: 0 });
    const pending = service.test();
    await flush();
    expect(service.getSnapshot().kind).toBe('checking');
    clock.advance(5000);
    const s = await pending;
    expect(s.kind).toBe('offline');
    expect(s.message).toBe('No response within 5 s');
    late.resolve(json(200, capabilities()));
    await flush();
    expect(service.getSnapshot().kind).toBe('offline');
    expect(clock.timers.size).toBe(0);
  });

  it('clamps absurd timeouts', async () => {
    const late = deferred<HttpResponse>();
    const { service, clock } = setup({ 'GET /v1/capabilities': () => late.promise }, { timeoutMs: 0, latency: 0 });
    const pending = service.test();
    clock.advance(999);
    await flush();
    expect(service.getSnapshot().kind).toBe('checking');
    clock.advance(1);
    expect((await pending).kind).toBe('offline');
  });

  it('keeps the last success visible after a later failure', async () => {
    let fail = false;
    const routes = happyRoutes();
    const caps = routes['GET /v1/capabilities']!;
    routes['GET /v1/capabilities'] = (req) => {
      if (fail) throw new NetworkError('down');
      return caps(req);
    };
    const { service } = setup(routes);
    await service.test();
    fail = true;
    const s = await service.test();
    expect(s.kind).toBe('offline');
    expect(s.lastSuccess?.latencyMs).toBe(42);
  });
});

describe('invalid responses', () => {
  it.each<[string, () => HttpResponse, RegExp]>([
    ['non-JSON 200', () => ({ status: 200, headers: {}, text: '<html>login</html>' }), /Unexpected response/],
    ['wrong shape', () => json(200, { hello: 'world' }), /service identity/],
    ['foreign service', () => json(200, capabilities({ service: { name: 'other', instance: 'x', version: '1' } })), /service identity/],
    ['HTML 403 from a proxy', () => ({ status: 403, headers: {}, text: '<html>challenge</html>' }), /blocked before reaching/],
    ['500 with envelope', () => json(500, errorBody('internal_error', 'Internal server error')), /Service error \(HTTP 500\)/],
    ['404', () => json(404, errorBody('not_found', 'No such endpoint')), /HTTP 404/],
    ['503 token store', () => json(503, errorBody('auth_unavailable', 'x')), /cannot check tokens/],
  ])('%s -> request_failed', async (_name, response, message) => {
    const { service } = setup({ 'GET /v1/capabilities': response });
    const s = await service.test();
    expect(s.kind).toBe('request_failed');
    expect(s.message).toMatch(message);
  });

  it('fails when the nonce is not echoed', async () => {
    const routes = happyRoutes();
    routes['POST /v1/connection-test'] = () =>
      json(200, { nonce: 'someone-elses-nonce-000', server_time: 't', request_id: 'req_x' });
    const s = await setup(routes).service.test();
    expect(s.kind).toBe('request_failed');
    expect(s.message).toMatch(/nonce/);
  });

  it('fails when the round trip itself is rejected', async () => {
    const routes = happyRoutes();
    routes['POST /v1/connection-test'] = () => json(422, errorBody('validation_failed', 'Request body failed validation'));
    const s = await setup(routes).service.test();
    expect(s.kind).toBe('request_failed');
    expect(s.message).toContain('HTTP 422');
  });
});

describe('safe error handling', () => {
  it('redacts the token from transport errors and server messages', async () => {
    const a = setup({
      'GET /v1/capabilities': () => {
        throw new NetworkError(`failed GET with Authorization: Bearer ${TOKEN}`);
      },
    });
    const s1 = await a.service.test();
    expect(s1.message).toContain('[redacted]');
    expectNoTokenLeak(s1);

    const b = setup({ 'GET /v1/capabilities': () => json(401, errorBody('auth_invalid', `bad token ${TOKEN}`)) });
    const s2 = await b.service.test();
    expectNoTokenLeak(s2);
  });

  it.each<[string, () => HttpResponse]>([
    ['500 envelope echoing it', () => json(500, errorBody('internal_error', `oops ${TOKEN}`))],
    ['422 envelope echoing it', () => json(422, errorBody('validation_failed', `bad ${TOKEN}`))],
    ['request id carrying it', () => json(500, errorBody('internal_error', 'x', { request_id: TOKEN }))],
  ])('never emits a snapshot containing the token (%s)', async (_name, response) => {
    // Each scenario routes the token onto a path that IS displayed, so this fails without redaction.
    const { service, states } = setup({ 'GET /v1/capabilities': response });
    await service.test();
    expect(states.length).toBeGreaterThan(2);
    for (const s of states) expectNoTokenLeak(s);
  });

  it('survives a throwing token provider and a throwing listener', async () => {
    const clock = new FakeClock();
    const { transport } = scripted(happyRoutes(), clock);
    const service = new ConnectionService(transport, clock, () => NONCE);
    service.subscribe(() => {
      throw new Error('broken view');
    });
    service.configure({
      baseUrl: BASE,
      timeoutMs: 1000,
      getToken: () => {
        throw new Error('keychain locked');
      },
    });
    expect((await service.test()).kind).toBe('not_configured');
  });
});

describe('repeated requests, cancellation, reconfiguration and unload', () => {
  it('shares one in-flight check between concurrent callers', async () => {
    const { service, calls } = setup();
    const [a, b] = await Promise.all([service.test(), service.test()]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(2); // one GET + one POST, not two of each
  });

  it('cancel settles immediately and ignores the late response', async () => {
    const late = deferred<HttpResponse>();
    const { service, clock } = setup({ 'GET /v1/capabilities': () => late.promise }, { latency: 0 });
    const pending = service.test();
    service.cancel();
    expect(service.getSnapshot()).toMatchObject({ kind: 'idle', message: 'Check cancelled' });
    expect((await pending).kind).toBe('idle');
    late.resolve(json(200, capabilities()));
    await flush();
    expect(service.getSnapshot().kind).toBe('idle');
    expect(clock.timers.size).toBe(0);
  });

  it('a new check after cancel runs normally', async () => {
    let first = true;
    const late = deferred<HttpResponse>();
    const routes = happyRoutes();
    const caps = routes['GET /v1/capabilities']!;
    routes['GET /v1/capabilities'] = (req) => {
      if (first) {
        first = false;
        return late.promise;
      }
      return caps(req);
    };
    const { service } = setup(routes, { latency: 0 });
    void service.test();
    service.cancel();
    expect((await service.test()).kind).toBe('connected');
    late.resolve(json(401, errorBody('auth_invalid')));
    await flush();
    expect(service.getSnapshot().kind).toBe('connected');
  });

  it('changing the URL mid-check discards the old result and the old last-success', async () => {
    const late = deferred<HttpResponse>();
    const { service } = setup({ 'GET /v1/capabilities': () => late.promise }, { latency: 0 });
    void service.test();
    service.configure({ baseUrl: 'https://other.example.test', timeoutMs: 1000, getToken: () => TOKEN });
    late.resolve(json(200, capabilities()));
    await flush();
    expect(service.getSnapshot()).toMatchObject({ kind: 'idle', baseUrl: 'https://other.example.test' });
    expect(service.getSnapshot().lastSuccess).toBeUndefined();
  });

  it('dispose stops everything: no timers, no notifications, no new requests', async () => {
    const late = deferred<HttpResponse>();
    const { service, clock, states, calls } = setup({ 'GET /v1/capabilities': () => late.promise }, { latency: 0 });
    void service.test();
    const seen = states.length;
    service.dispose();
    late.resolve(json(200, capabilities()));
    await flush();
    expect(states.length).toBe(seen);
    expect(clock.timers.size).toBe(0);
    await service.test();
    expect(calls).toHaveLength(1);
  });
});
