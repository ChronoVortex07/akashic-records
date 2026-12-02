import type { Clock } from '../client/connection';
import { normalizeBaseUrl } from '../client/url';
import { createPkcePair, randomState } from './pkce';
import {
  AuthRequestError,
  pendingSecretName,
  type SecretStore,
  type SessionManager,
  type SessionState,
} from './session';

interface PendingSignIn {
  v: 1;
  state: string;
  verifier: string;
  started_at: number;
  base_url: string;
  device_name: string;
  platform: string;
}

interface PreparedSignIn {
  verifier: string;
  challenge: string;
  state: string;
}

const PENDING_LIFETIME_MS = 10 * 60_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const STATE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const USER_CODE_PATTERN = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{10}$/;

export class SignInFlow {
  private readonly secretName: string;
  private readonly completions = new Map<string, Promise<SessionState>>();
  private disposed = false;
  private generation = 0;
  private beginnings = 0;
  private prepared: PreparedSignIn | null = null;
  private preparation: Promise<void> | null = null;
  private preparationGeneration = 0;

  constructor(
    private readonly sessions: SessionManager,
    private readonly secrets: SecretStore,
    installId: string,
    private readonly clock: Clock,
  ) {
    this.secretName = pendingSecretName(installId);
  }

  prepare(): Promise<void> {
    if (this.disposed || this.prepared !== null) return Promise.resolve();
    if (this.preparation !== null) return this.preparation;
    const generation = this.preparationGeneration;
    const run = createPkcePair().then(({ verifier, challenge }) => {
      if (this.disposed || generation !== this.preparationGeneration) return;
      this.prepared = { verifier, challenge, state: randomState() };
    });
    this.preparation = run;
    const clear = (): void => {
      if (this.preparation === run) this.preparation = null;
    };
    void run.then(clear, clear);
    return run;
  }

  beginPrepared(baseUrl: string, deviceName: string, platform: string): string | null {
    if (this.disposed) return null;
    ++this.beginnings;
    return this.consumePrepared(baseUrl, deviceName, platform);
  }

  async begin(baseUrl: string, deviceName: string, platform: string): Promise<string | null> {
    if (this.disposed) return null;
    const generation = ++this.beginnings;
    await this.prepare();
    if (this.disposed || generation !== this.beginnings) return null;
    return this.consumePrepared(baseUrl, deviceName, platform);
  }

  discardPrepared(): void {
    if (this.disposed) return;
    this.preparationGeneration++;
    this.beginnings++;
    this.prepared = null;
    this.preparation = null;
  }

  private consumePrepared(baseUrl: string, deviceName: string, platform: string): string | null {
    const normalized = normalizeBaseUrl(baseUrl);
    if (!normalized.ok) throw new Error(normalized.reason);
    this.sessions.configure(normalized.url);
    if (!this.sessions.isConfiguredFor(normalized.url)) {
      throw new AuthRequestError('service_url_changed', 'The service URL changed after sign-in started');
    }
    const prepared = this.prepared;
    if (prepared === null) return null;
    this.prepared = null;
    const pending: PendingSignIn = {
      v: 1,
      state: prepared.state,
      verifier: prepared.verifier,
      started_at: this.clock.now(),
      base_url: normalized.url,
      device_name: deviceName,
      platform,
    };
    this.writePending(JSON.stringify(pending));

    const url = new URL(`${normalized.url}/auth/start`);
    url.searchParams.set('client', 'obsidian');
    url.searchParams.set('code_challenge', prepared.challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', pending.state);
    url.searchParams.set('device_name', deviceName);
    url.searchParams.set('platform', platform);
    void this.prepare().catch(() => undefined);
    return url.toString();
  }

  async completeFromRedirect(params: { code?: string; state?: string }): Promise<SessionState> {
    if (this.disposed) return this.sessions.getState();
    const pending = this.requirePending();
    if (!constantTimeEqual(pending.state, params.state ?? '')) {
      throw new Error('Sign-in link did not match the pending request');
    }
    this.requireCurrentService(pending);
    const inFlight = this.completions.get(pending.state);
    if (inFlight !== undefined) return inFlight;
    if (this.isExpired(pending)) {
      this.clearPending(pending);
      throw new Error('The pending sign-in has expired');
    }
    if (typeof params.code !== 'string' || params.code.length === 0) {
      throw new Error('The sign-in link is incomplete');
    }
    return this.complete(pending, params.code);
  }

  async completeFromTypedCode(code: string): Promise<SessionState> {
    if (this.disposed) return this.sessions.getState();
    const pending = this.requirePending();
    this.requireCurrentService(pending);
    const inFlight = this.completions.get(pending.state);
    if (inFlight !== undefined) return inFlight;
    if (this.isExpired(pending)) {
      this.clearPending(pending);
      throw new Error('The pending sign-in has expired');
    }
    const normalized = normalizeUserCode(code);
    if (normalized === null) throw new Error('Enter a valid 10-character code');
    return this.complete(pending, normalized);
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.beginnings++;
    this.preparationGeneration++;
    this.prepared = null;
    this.preparation = null;
    this.completions.clear();
  }

  cancel(): void {
    if (this.disposed) return;
    this.generation++;
    this.discardPrepared();
    const pending = this.readPending();
    if (pending !== null) this.clearPending(pending);
    this.completions.clear();
  }

  private requireCurrentService(pending: PendingSignIn): void {
    if (this.sessions.isConfiguredFor(pending.base_url)) return;
    this.clearPending(pending);
    throw new AuthRequestError('service_url_changed', 'The service URL changed after sign-in started');
  }

  private complete(pending: PendingSignIn, code: string): Promise<SessionState> {
    const run = this.exchange(pending, code);
    this.completions.set(pending.state, run);
    const clear = (): void => {
      if (this.completions.get(pending.state) === run) this.completions.delete(pending.state);
    };
    void run.then(clear, clear);
    return run;
  }

  private async exchange(pending: PendingSignIn, code: string): Promise<SessionState> {
    const generation = this.generation;
    const active = (): boolean => !this.disposed && generation === this.generation;
    try {
      const state = await this.sessions.exchangeCode(
        code, pending.verifier, pending.device_name, pending.platform, active,
      );
      if (!active()) return this.sessions.getState();
      this.clearPending(pending);
      return state;
    } catch (error) {
      if (!active()) return this.sessions.getState();
      if (error instanceof AuthRequestError && error.code === 'invalid_grant') this.clearPending(pending);
      throw error;
    }
  }

  private requirePending(): PendingSignIn {
    const pending = this.readPending();
    if (pending === null) throw new Error('No sign-in request is pending');
    return pending;
  }

  private readPending(): PendingSignIn | null {
    let raw: string | null;
    try {
      raw = this.secrets.get(this.secretName);
    } catch {
      throw new Error('The pending sign-in could not be read');
    }
    return raw ? parsePending(raw) : null;
  }

  private isExpired(pending: PendingSignIn): boolean {
    const age = this.clock.now() - pending.started_at;
    return age > PENDING_LIFETIME_MS || age < -MAX_FUTURE_SKEW_MS;
  }

  private clearPending(pending: PendingSignIn): void {
    if (this.disposed) return;
    if (this.readPending()?.state === pending.state) this.writePending('');
  }

  private writePending(value: string): void {
    if (this.disposed) return;
    try {
      this.secrets.set(this.secretName, value);
    } catch {
      throw new Error('The pending sign-in could not be saved securely');
    }
  }
}

function normalizeUserCode(code: string): string | null {
  const normalized = code.trim().replaceAll('-', '').replaceAll(' ', '').toUpperCase().replaceAll('O', '0')
    .replaceAll('I', '1').replaceAll('L', '1');
  return USER_CODE_PATTERN.test(normalized) ? normalized : null;
}

function constantTimeEqual(expected: string, supplied: string): boolean {
  const length = Math.max(expected.length, supplied.length);
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < length; index++) {
    difference |= (expected.charCodeAt(index) || 0) ^ (supplied.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function parsePending(raw: string): PendingSignIn | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isObject(value) || value.v !== 1) return null;
  const baseUrl = typeof value.base_url === 'string' ? normalizeBaseUrl(value.base_url) : null;
  if (
    typeof value.state !== 'string' ||
    !STATE_PATTERN.test(value.state) ||
    typeof value.verifier !== 'string' ||
    !VERIFIER_PATTERN.test(value.verifier) ||
    typeof value.started_at !== 'number' ||
    !Number.isFinite(value.started_at) ||
    baseUrl === null ||
    !baseUrl.ok ||
    typeof value.device_name !== 'string' ||
    value.device_name.length === 0 ||
    value.device_name.length > 256 ||
    typeof value.platform !== 'string' ||
    value.platform.length === 0 ||
    value.platform.length > 32
  ) {
    return null;
  }
  return {
    v: 1,
    state: value.state,
    verifier: value.verifier,
    started_at: value.started_at,
    base_url: baseUrl.url,
    device_name: value.device_name,
    platform: value.platform,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
