// Connection state machine: one authenticated round trip on demand, never in the background.
//
//   GET  /v2/capabilities     -> account, API version, required capability
//   POST /v2/connection-test  -> nonce echo; its duration is the reported latency
//
// requestUrl cannot be aborted, so "cancel" and "timeout" work by generation: the check
// stops waiting, settles its state immediately, and any late response is ignored.

import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  REQUIRED_CAPABILITY,
  parseCapabilitiesV2,
  parseConnectionTest,
  parseErrorEnvelope,
  safeJson,
  type ServiceInfo,
} from './contract';
import { NetworkError, describeError, type HttpRequest, type HttpResponse, type HttpTransport } from './transport';
import { endpoint, normalizeBaseUrl } from './url';

export type ConnectionStateKind =
  | 'not_configured'
  | 'idle'
  | 'checking'
  | 'connected'
  | 'offline'
  | 'auth_failed'
  | 'incompatible'
  | 'request_failed';

export interface LastSuccess {
  readonly at: number;
  readonly latencyMs: number;
  readonly service: ServiceInfo;
  readonly apiVersion: string;
  readonly account: string;
}

export interface ConnectionSnapshot {
  readonly kind: ConnectionStateKind;
  readonly baseUrl: string | null;
  readonly message: string;
  readonly hint?: string;
  readonly requestId?: string;
  readonly checkedAt?: number;
  /** The most recent successful check against this base URL during this session. */
  readonly lastSuccess?: LastSuccess;
}

export interface ConnectionConfig {
  baseUrl: string;
  timeoutMs: number;
  /** Read at check time so the credential is never held in long-lived state. */
  getToken: (baseUrl: string) => Promise<string | null>;
  /** Refresh after one rejected access token. The returned token is retried once. */
  onUnauthorized: (baseUrl: string, rejectedAccessToken: string) => Promise<string | null>;
}

export interface Clock {
  now(): number;
  monotonic(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Timers on Obsidian's window (popout-window safe). Code outside Obsidian passes its own Clock. */
export const defaultClock = (): Clock => ({
  now: () => Date.now(),
  monotonic: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
});

export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 120_000;

class DeadlineExceeded extends Error {}
class Cancelled extends Error {}

export type Outcome = Pick<ConnectionSnapshot, 'kind' | 'message' | 'hint' | 'requestId'>;

const SIGN_IN_HINT = 'Sign in again under Settings → Akashic Records → Account.';

interface CheckResult {
  outcome: Outcome;
  success?: Omit<LastSuccess, 'at'>;
  tokens: string[];
}

type AttemptResult = Omit<CheckResult, 'tokens'> | { unauthorized: HttpResponse };

export class ConnectionService {
  private config: ConnectionConfig | null = null;
  private snapshot: ConnectionSnapshot = { kind: 'not_configured', baseUrl: null, message: 'No service URL configured' };
  private readonly listeners = new Set<(s: ConnectionSnapshot) => void>();
  private generation = 0;
  private inFlight: Promise<ConnectionSnapshot> | null = null;
  private abortWait: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly transport: HttpTransport,
    private readonly clock: Clock = defaultClock(),
    private readonly makeNonce: () => string = randomNonce,
  ) {}

  getSnapshot(): ConnectionSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (s: ConnectionSnapshot) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Apply (possibly changed) settings. Invalidates any check in flight. */
  configure(config: ConnectionConfig): void {
    if (this.disposed) return;
    this.stopWaiting();
    this.config = config;
    const url = normalizeBaseUrl(config.baseUrl);
    if (!url.ok) {
      this.set({ kind: 'not_configured', baseUrl: null, message: url.reason, hint: 'Enter the service URL in settings.' });
      return;
    }
    const keep = this.snapshot.baseUrl === url.url ? this.snapshot.lastSuccess : undefined;
    this.set({ kind: 'idle', baseUrl: url.url, message: 'Not checked yet', lastSuccess: keep });
  }

  /** Run one check. Concurrent calls share the check already in flight. */
  test(): Promise<ConnectionSnapshot> {
    if (this.disposed) return Promise.resolve(this.snapshot);
    if (this.inFlight) return this.inFlight;
    const config = this.config;
    const url = normalizeBaseUrl(config?.baseUrl ?? '');
    if (!config || !url.ok) {
      this.set({
        kind: 'not_configured',
        baseUrl: null,
        message: url.ok ? 'No service URL configured' : url.reason,
        hint: 'Enter the service URL in settings.',
      });
      return Promise.resolve(this.snapshot);
    }
    const lastSuccess = this.snapshot.baseUrl === url.url ? this.snapshot.lastSuccess : undefined;
    const generation = ++this.generation;
    const timeoutMs = clampTimeout(config.timeoutMs);
    this.set({ kind: 'checking', baseUrl: url.url, message: 'Checking connection…', lastSuccess });
    const run = this.check(url.url, config, timeoutMs).then((result) => {
      if (generation === this.generation && !this.disposed) {
        this.inFlight = null;
        this.abortWait = null;
        const at = this.clock.now();
        const outcome = redactOutcome(result.outcome, result.tokens);
        this.set({
          ...outcome,
          baseUrl: url.url,
          checkedAt: at,
          lastSuccess: result.success ? { ...result.success, at } : lastSuccess,
        });
      }
      return this.snapshot;
    });
    this.inFlight = run;
    return run;
  }

  /** Stop waiting for the check in flight; a late response is ignored. */
  cancel(): void {
    if (!this.inFlight || this.disposed) return;
    this.stopWaiting();
    this.set({ ...this.snapshot, kind: 'idle', message: 'Check cancelled', hint: undefined, requestId: undefined });
  }

  dispose(): void {
    this.stopWaiting();
    this.disposed = true;
    this.listeners.clear();
  }

  // --- internals ----------------------------------------------------------------------

  private stopWaiting(): void {
    this.generation++;
    this.abortWait?.();
    this.abortWait = null;
    this.inFlight = null;
  }

  private set(next: ConnectionSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        // A broken view must not break the service or other views.
      }
    }
  }

  private async check(
    baseUrl: string,
    config: ConnectionConfig,
    timeoutMs: number,
  ): Promise<CheckResult> {
    const generation = this.generation;
    const ensureActive = (): void => {
      if (this.disposed || generation !== this.generation) throw new Cancelled();
    };
    let rejectWait: (e: Error) => void = () => undefined;
    const wait = new Promise<never>((_, reject) => {
      rejectWait = reject;
    });
    wait.catch(() => undefined);
    const timer = this.clock.setTimeout(() => rejectWait(new DeadlineExceeded()), timeoutMs);
    this.abortWait = () => rejectWait(new Cancelled());

    const send = (request: HttpRequest): Promise<HttpResponse> => {
      ensureActive();
      const pending = this.transport(request);
      pending.catch(() => undefined); // a late failure after timeout/cancel is expected, not unhandled
      return Promise.race([pending, wait]);
    };
    const tokens: string[] = [];

    try {
      let token = await Promise.race([config.getToken(baseUrl), wait]);
      ensureActive();
      if (token === null) return { outcome: notSignedIn(), tokens };
      tokens.push(token);

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await this.checkWithToken(baseUrl, token, send);
        if (!('unauthorized' in result)) return { ...result, tokens };
        if (attempt === 1) return { outcome: describeHttpFailure(result.unauthorized), tokens };
        ensureActive();
        token = await Promise.race([config.onUnauthorized(baseUrl, token), wait]);
        ensureActive();
        if (token === null) return { outcome: describeHttpFailure(result.unauthorized), tokens };
        tokens.push(token);
      }
      return { outcome: notSignedIn(), tokens };
    } catch (err) {
      if (err instanceof DeadlineExceeded) {
        return {
          outcome: {
            kind: 'offline',
            message: `No response within ${Math.round(timeoutMs / 1000)} s`,
            hint: 'Check that this device is online and the service URL is reachable from this network, or raise the timeout.',
          },
          tokens,
        };
      }
      if (err instanceof Cancelled) return { outcome: { kind: 'idle', message: 'Check cancelled' }, tokens };
      if (err instanceof NetworkError) {
        return {
          outcome: {
            kind: 'offline',
            message: `Could not reach the service: ${err.message}`,
            hint: 'Check that this device is online and the URL (including https://) is correct. Obsidian keeps working offline.',
          },
          tokens,
        };
      }
      return {
        outcome: {
          kind: 'request_failed',
          message: tokens.length === 0 ? 'Could not read the account session' : `Unexpected client error: ${describeError(err)}`,
        },
        tokens,
      };
    } finally {
      this.clock.clearTimeout(timer);
    }
  }

  private async checkWithToken(
    baseUrl: string,
    token: string,
    send: (request: HttpRequest) => Promise<HttpResponse>,
  ): Promise<AttemptResult> {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
    };
    const capsResponse = await send({ url: endpoint(baseUrl, '/v2/capabilities'), method: 'GET', headers });
    if (capsResponse.status === 401) return { unauthorized: capsResponse };
    if (capsResponse.status !== 200) return { outcome: describeHttpFailure(capsResponse) };
    const caps = parseCapabilitiesV2(safeJson(capsResponse.text));
    if (!caps.ok) return { outcome: unexpectedResponse(caps.reason, capsResponse) };
    const { api, service, capabilities, auth } = caps.value;
    if (api.version !== CLIENT_API_VERSION && !api.supported_versions.includes(CLIENT_API_VERSION)) {
      return {
        outcome: {
          kind: 'incompatible',
          message: `The service speaks API v${api.version} (supports ${api.supported_versions.join(', ') || 'none'}); this plugin speaks v${CLIENT_API_VERSION}`,
          hint: 'Update the plugin or the service so they share an API version.',
          requestId: capsResponse.headers['x-request-id'],
        },
      };
    }
    if (!capabilities.some((c) => c.id === REQUIRED_CAPABILITY)) {
      return {
        outcome: {
          kind: 'incompatible',
          message: `The service does not offer the ${REQUIRED_CAPABILITY} capability`,
          hint: 'Update the service to a version that supports this plugin.',
          requestId: capsResponse.headers['x-request-id'],
        },
      };
    }

    const nonce = this.makeNonce();
    const started = this.clock.monotonic();
    const rtResponse = await send({
      url: endpoint(baseUrl, '/v2/connection-test'),
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce }),
    });
    const latencyMs = Math.max(0, Math.round(this.clock.monotonic() - started));
    if (rtResponse.status === 401) return { unauthorized: rtResponse };
    if (rtResponse.status !== 200) return { outcome: describeHttpFailure(rtResponse) };
    const rt = parseConnectionTest(safeJson(rtResponse.text));
    if (!rt.ok) return { outcome: unexpectedResponse(rt.reason, rtResponse) };
    if (rt.value.nonce !== nonce) {
      return {
        outcome: {
          kind: 'request_failed',
          message: 'Round-trip check failed: the reply did not echo this request’s nonce',
          hint: 'A proxy or cache may be answering instead of the service.',
          requestId: rt.value.request_id,
        },
      };
    }
    const email = auth.user.email === null ? '' : ` (${auth.user.email})`;
    return {
      outcome: {
        kind: 'connected',
        message: `Connected to ${service.instance} (knowledge-api ${service.version})`,
        requestId: rt.value.request_id,
      },
      success: {
        latencyMs,
        service,
        apiVersion: `${api.version}.${api.revision}`,
        account: `${auth.user.display_name}${email} on ${auth.device_name}`,
      },
    };
  }
}

function clampTimeout(ms: number): number {
  if (!Number.isFinite(ms)) return 10_000;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(ms)));
}

function unexpectedResponse(reason: string, response: HttpResponse): Outcome {
  return {
    kind: 'request_failed',
    message: `Unexpected response from the service (${reason})`,
    hint: 'Check that the URL points at a knowledge-api service and not another site or a login page.',
    requestId: response.headers['x-request-id'],
  };
}

export function describeHttpFailure(response: HttpResponse): Outcome {
  const envelope = parseErrorEnvelope(safeJson(response.text));
  const error = envelope.ok ? envelope.value.error : null;
  const requestId = error?.request_id ?? response.headers['x-request-id'];
  const detail = error ? `: ${error.message}` : '';
  const status = response.status;

  if (status === 401) {
    return {
      kind: 'auth_failed',
      message:
        error?.code === 'auth_missing'
          ? 'The service did not receive a token'
          : `The service rejected this device session${detail}`,
      hint: SIGN_IN_HINT,
      requestId,
    };
  }
  if (error?.code === 'unsupported_api_version') {
    const supported = error.supported_versions?.join(', ') ?? 'unknown';
    return {
      kind: 'incompatible',
      message: `The service does not support API v${CLIENT_API_VERSION} (supports: ${supported})`,
      hint: 'Update the plugin or the service so they share an API version.',
      requestId,
    };
  }
  if (status === 404) {
    return {
      kind: 'request_failed',
      message: 'No knowledge-api endpoint at this URL (HTTP 404)',
      hint: 'Use the service’s base URL (for example https://api.chronovortex.dev/akashic-records), without /v2.',
      requestId,
    };
  }
  if (!error && (status === 403 || status === 302 || status === 429 || status === 503)) {
    return {
      kind: 'request_failed',
      message: `The request was blocked before reaching the service (HTTP ${status})`,
      hint: 'A proxy, firewall or tunnel (e.g. a login or bot challenge) may be intercepting requests to this URL.',
      requestId,
    };
  }
  if (!error && status >= 520 && status <= 530) {
    return {
      kind: 'request_failed',
      message: `Cloudflare could not get a response from the server (HTTP ${status})`,
      hint: 'Usually a transient tunnel problem: try again. If it persists, check cloudflared and the gateway on the server.',
      requestId,
    };
  }
  if (error?.code === 'auth_unavailable') {
    return {
      kind: 'request_failed',
      message: 'The service cannot check sessions right now (HTTP 503)',
      hint: 'This is a server-side problem: the operator should check the service logs.',
      requestId,
    };
  }
  return {
    kind: 'request_failed',
    message: status >= 500 ? `Service error (HTTP ${status})${detail}` : `Request rejected (HTTP ${status})${detail}`,
    hint: requestId ? `Quote request id ${requestId} when checking the service logs.` : undefined,
    requestId,
  };
}

function redact(text: string | undefined, token: string): string | undefined {
  if (text === undefined) return undefined;
  // eslint-disable-next-line no-control-regex -- stripping control characters from server text is the point
  const cleaned = text.split(token).join('[redacted]').replace(/[\u0000-\u001f\u007f]/g, ' ');
  return cleaned.length > 400 ? `${cleaned.slice(0, 399)}…` : cleaned;
}

function notSignedIn(): Outcome {
  return { kind: 'auth_failed', message: 'Sign in to test the connection', hint: SIGN_IN_HINT };
}

function redactOutcome(outcome: Outcome, tokens: string[]): Outcome {
  let redacted = outcome;
  for (const token of tokens) {
    redacted = {
      kind: redacted.kind,
      message: redact(redacted.message, token) ?? '',
      hint: redact(redacted.hint, token),
      requestId: redact(redacted.requestId, token),
    };
  }
  return {
    kind: redacted.kind,
    message: redacted.message,
    hint: redacted.hint,
    requestId: redacted.requestId,
  };
}
