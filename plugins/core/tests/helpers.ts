import type { Clock } from '../src/client/connection';
import type { HttpRequest, HttpResponse, HttpTransport } from '../src/client/transport';

export const TOKEN = 'kapi_3f9a1c0be472_' + 'S'.repeat(43);
export const NONCE = '6f1d3c9a0b8e4f2a9c7d5e3b1a0f8e6d';
export const BASE = 'https://knowledge-api.example.test';

/** Manually advanced clock: timers fire only on advance(). */
export class FakeClock implements Clock {
  private t = 1_700_000_000_000;
  private mono = 0;
  private nextId = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  monotonic = () => this.mono;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.mono + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  advance(ms: number): void {
    this.mono += ms;
    this.t += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at <= this.mono) {
        this.timers.delete(id);
        timer.fn();
      }
    }
  }
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  text: typeof body === 'string' ? body : JSON.stringify(body),
});

export const capabilities = (overrides: Record<string, unknown> = {}) => ({
  service: { name: 'knowledge-api', instance: 'cvms02', version: '0.1.0' },
  api: { version: 2, revision: 0, supported_versions: [2] },
  capabilities: [{ id: 'connection-test', version: 1 }],
  auth: {
    user: {
      id: '22222222222222222222222222222222',
      email: 'alex@example.com',
      display_name: 'Alex',
      role: 'member',
    },
    device_session_id: '11111111111111111111111111111111',
    device_name: 'iPad',
  },
  ...overrides,
});

export const errorBody = (code: string, message = 'msg', extra: Record<string, unknown> = {}) => ({
  error: { code, message, request_id: 'req_' + 'a'.repeat(32), ...extra },
});

type Handler = (req: HttpRequest) => Promise<HttpResponse> | HttpResponse;

/** Scripted transport: routes by "METHOD path" and records every request. */
export function scripted(routes: Record<string, Handler>, clock?: FakeClock, latencyMs = 0) {
  const calls: HttpRequest[] = [];
  const transport: HttpTransport = async (req) => {
    calls.push(req);
    const key = `${req.method} ${new URL(req.url).pathname}`;
    const handler = routes[key];
    if (!handler) throw new Error(`unexpected request ${key}`);
    clock?.advance(latencyMs);
    return handler(req);
  };
  return { transport, calls };
}

export const happyRoutes = (): Record<string, Handler> => ({
  'GET /v2/capabilities': () => json(200, capabilities(), { 'x-request-id': 'req_caps' }),
  'POST /v2/connection-test': (req) => {
    const { nonce } = JSON.parse(typeof req.body === 'string' ? req.body : '{}') as { nonce: string };
    return json(200, { nonce, server_time: '2026-11-30T08:15:02.481Z', request_id: 'req_rt' });
  },
});

/** A promise plus its resolver, for transports that answer on demand. */
export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export const flush = () => new Promise<void>((r) => setTimeout(r, 0));
