import type { Clock } from '../client/connection';
import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  parseErrorEnvelope,
  parseTokenResponse,
  safeJson,
  type TokenResponse,
  type UserInfo,
} from '../client/contract';
import { NetworkError, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint, normalizeBaseUrl } from '../client/url';

export interface SecretStore {
  get(name: string): string | null;
  set(name: string, value: string): void;
}

export type SessionState =
  | { kind: 'signed_out' }
  | { kind: 'signed_in'; user: UserInfo; deviceSessionId: string; deviceName: string }
  | { kind: 'revoked'; message: string };

interface PersistedSession {
  v: 1;
  base_url: string;
  refresh_token: string;
  device_session_id: string;
  user: UserInfo;
  device_name: string;
}

interface AccessToken {
  value: string;
  expiresAt: number;
}

const INSTALL_ID = /^[0-9a-f]{16}$/;
const REFRESH_EARLY_MS = 60_000;
const REFRESH_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const REQUEST_DEADLINE_MS = 10_000;
const REVOKED_MESSAGE = 'This device session has been revoked.';

export class AuthRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AuthRequestError';
  }
}

function checkedInstallId(installId: string): string {
  if (!INSTALL_ID.test(installId)) throw new Error('Invalid install ID');
  return installId;
}

export function sessionSecretName(installId: string): string {
  return `akashic-records-session-${checkedInstallId(installId)}`;
}

export function pendingSecretName(installId: string): string {
  return `akashic-records-pending-signin-${checkedInstallId(installId)}`;
}

export class SessionManager {
  private readonly secretName: string;
  private readonly pendingName: string;
  private readonly listeners = new Set<(state: SessionState) => void>();
  private state: SessionState = { kind: 'signed_out' };
  private configuredBaseUrl: string | null = null;
  private session: PersistedSession | null = null;
  private accessToken: AccessToken | null = null;
  private readonly refreshes = new Map<string, Promise<string | null>>();
  private readonly retryWaits = new Map<unknown, () => void>();
  private disposed = false;
  private signOutGeneration = 0;
  private generation = 0;

  /** Stable across access/refresh token rotation, unique to a configured sign-in. */
  get accountGeneration(): number { return this.generation; }

  constructor(
    private readonly transport: HttpTransport,
    private readonly secrets: SecretStore,
    installId: string,
    private readonly clock: Clock,
  ) {
    this.secretName = sessionSecretName(installId);
    this.pendingName = pendingSecretName(installId);
  }

  configure(baseUrl: string): void {
    if (this.disposed) return;
    const normalized = normalizeBaseUrl(baseUrl);
    const nextBaseUrl = normalized.ok ? normalized.url : null;
    if (nextBaseUrl === this.configuredBaseUrl) return;
    this.generation++;
    this.configuredBaseUrl = nextBaseUrl;
    this.session = null;
    this.accessToken = null;
    if (!normalized.ok) {
      this.setState({ kind: 'signed_out' });
      return;
    }

    const stored = this.readSession();
    if (stored === null || stored.base_url !== normalized.url) {
      this.setState({ kind: 'signed_out' });
      return;
    }
    this.session = stored;
    this.setState(signedInState(stored));
  }

  isConfiguredFor(baseUrl: string): boolean {
    const normalized = normalizeBaseUrl(baseUrl);
    return !this.disposed && normalized.ok && normalized.url === this.configuredBaseUrl;
  }

  getAccessToken(baseUrl: string): Promise<string | null> {
    if (!this.canUseSession(baseUrl)) {
      return Promise.resolve(null);
    }
    const inFlight = this.session === null ? undefined : this.refreshes.get(refreshKey(this.session));
    if (inFlight !== undefined) return inFlight;
    if (this.accessToken !== null && this.accessToken.expiresAt - this.clock.monotonic() > REFRESH_EARLY_MS) {
      return Promise.resolve(this.accessToken.value);
    }
    return this.refresh();
  }

  async exchangeCode(
    code: string,
    verifier: string,
    deviceName: string,
    platform: string,
    isFlowActive: () => boolean = () => true,
  ): Promise<SessionState> {
    const generation = this.signOutGeneration;
    const cancelled = (): boolean => this.disposed || generation !== this.signOutGeneration || !isFlowActive();
    if (cancelled()) return this.state;
    const baseUrl = this.configuredBaseUrl;
    if (baseUrl === null) throw new AuthRequestError('not_configured', 'No service URL is configured');
    const pendingState = this.readPendingState(baseUrl, verifier);
    if (pendingState === null) {
      throw new AuthRequestError('no_pending_signin', 'No matching sign-in request is pending');
    }
    // Both completion paths belong to the flow whose verifier they send.
    // Only that flow may replace the session, regardless of intervening refreshes.
    const ownsPending = (): boolean => this.readPendingState(baseUrl, verifier) === pendingState;
    let response: HttpResponse;
    try {
      response = await this.sendTokenRequest(baseUrl, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        device_name: deviceName,
        platform,
      });
    } catch (error) {
      if (cancelled()) return this.state;
      throw error;
    }
    if (cancelled()) return this.state;
    const token = this.parseTokenSuccess(response);
    if (token !== null) {
      if (ownsPending()) this.storeToken(token, baseUrl, deviceName.trim(), this.configuredBaseUrl === baseUrl, true);
      return this.state;
    }

    const errorCode = responseErrorCode(response);
    if (errorCode === 'session_revoked') {
      if (ownsPending()) {
        this.clearSession({ kind: 'revoked', message: REVOKED_MESSAGE }, this.configuredBaseUrl === baseUrl);
      }
      return this.state;
    }
    if (errorCode === 'invalid_grant') {
      throw new AuthRequestError('invalid_grant', 'The authorization grant is invalid or expired');
    }
    throw new AuthRequestError('request_failed', `Sign-in failed (HTTP ${response.status})`);
  }

  onUnauthorized(baseUrl: string, rejectedAccessToken: string): Promise<string | null> {
    if (!this.canUseSession(baseUrl)) {
      return Promise.resolve(null);
    }
    const inFlight = this.session === null ? undefined : this.refreshes.get(refreshKey(this.session));
    if (inFlight !== undefined) return inFlight;
    if (this.accessToken !== null && this.accessToken.value !== rejectedAccessToken) {
      return Promise.resolve(this.accessToken.value);
    }
    // A rejected token must stay unavailable even if this refresh fails offline.
    this.accessToken = null;
    return this.refresh();
  }

  async signOut(): Promise<boolean> {
    if (this.disposed) return false;
    this.signOutGeneration++;
    this.generation++;
    const session = this.session ?? this.readSession();
    let accessToken = this.session !== null && this.accessToken !== null &&
      this.accessToken.expiresAt > this.clock.monotonic() ? this.accessToken.value : null;
    // Clear locally before any network wait. Revocation uses only this snapshot,
    // never persists credentials, and cannot overwrite a later explicit sign-in.
    const pending = safeJson(this.secrets.get(this.pendingName) ?? '');
    if (isObject(pending) && typeof pending.state === 'string') {
      const current = safeJson(this.secrets.get(this.pendingName) ?? '');
      if (isObject(current) && current.state === pending.state) this.secrets.set(this.pendingName, '');
    }
    this.session = null;
    this.accessToken = null;
    this.writeSecret('');
    this.setState({ kind: 'signed_out' });

    if (session === null) return true;
    try {
      if (accessToken === null) {
        const response = await this.requestRefresh(session, () => !this.disposed);
        if (response === null || this.disposed) return false;
        accessToken = this.parseTokenSuccess(response)?.access_token ?? null;
      }
      if (accessToken === null || this.disposed) return false;
      const response = await this.withDeadline(this.transport({
        url: endpoint(session.base_url, '/v2/auth/sign-out'),
        method: 'POST',
        headers: authHeaders(accessToken),
        body: JSON.stringify({}),
      }));
      return response.status >= 200 && response.status < 300;
    } catch {
      // Signing out locally must succeed even while the service is unreachable.
      return false;
    }
  }

  getState(): SessionState {
    return this.state;
  }

  subscribe(listener: (state: SessionState) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.listeners.clear();
    for (const [handle, settle] of this.retryWaits) {
      this.clock.clearTimeout(handle);
      settle();
    }
    this.retryWaits.clear();
    this.refreshes.clear();
  }

  private canUseSession(baseUrl: string): boolean {
    return this.isConfiguredFor(baseUrl) && this.state.kind === 'signed_in' &&
      this.session !== null && this.session.base_url === this.configuredBaseUrl;
  }

  private refresh(): Promise<string | null> {
    const session = this.session;
    if (this.disposed || session === null || session.base_url !== this.configuredBaseUrl) return Promise.resolve(null);
    const key = refreshKey(session);
    const inFlight = this.refreshes.get(key);
    if (inFlight !== undefined) return inFlight;
    const run = this.runRefresh(session);
    this.refreshes.set(key, run);
    const clear = (): void => {
      if (this.refreshes.get(key) === run) this.refreshes.delete(key);
    };
    void run.then(clear, clear);
    return run;
  }

  private async runRefresh(session: PersistedSession): Promise<string | null> {
    let lateToken: string | null = null;
    const response = await this.requestRefresh(session, () => !this.disposed && this.isStoredSession(session),
      (late) => { lateToken = this.applyRefreshResponse(session, late); });
    if (this.disposed) return null;
    return response === null ? lateToken : this.applyRefreshResponse(session, response);
  }

  private async requestRefresh(
    session: PersistedSession,
    active: () => boolean,
    onLate: (response: HttpResponse) => void = () => undefined,
  ): Promise<HttpResponse | null> {
    let response: HttpResponse | null = null;
    for (let attempt = 0; attempt <= REFRESH_RETRY_DELAYS_MS.length; attempt++) {
      if (!active()) return null;
      if (attempt > 0) await this.wait(REFRESH_RETRY_DELAYS_MS[attempt - 1] ?? 0);
      if (!active()) return null;
      try {
        response = await this.withDeadline(this.transport({
          url: endpoint(session.base_url, '/v2/auth/token'),
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: session.refresh_token }),
        }), onLate);
      } catch (error) {
        if (this.disposed) return null;
        if (!(error instanceof NetworkError)) {
          throw new AuthRequestError('request_failed', 'The session could not be refreshed');
        }
        response = null;
      }
      if (!active()) return null;

      if (response === null || isRetryableStatus(response.status)) {
        if (attempt < REFRESH_RETRY_DELAYS_MS.length) continue;
        throw new NetworkError('Could not refresh the session');
      }

      return response;
    }
    throw new NetworkError('Could not refresh the session');
  }

  private applyRefreshResponse(session: PersistedSession, response: HttpResponse): string | null {
    if (this.disposed || !this.isStoredSession(session)) return null;
    const baseUrl = session.base_url;
    const token = this.parseTokenSuccess(response);
    if (token !== null) {
      if (!this.isStoredSession(session)) return null;
      const active = this.isActiveSession(baseUrl, session);
      // Persist even while another server is configured: dropping a rotation
      // would leave a used refresh token in SecretStorage.
      this.storeToken(token, baseUrl, session.device_name, active);
      return active ? token.access_token : null;
    }

    const errorCode = responseErrorCode(response);
    if (errorCode === 'invalid_grant') {
      if (this.isStoredSession(session)) this.clearSession({ kind: 'signed_out' }, this.isActiveSession(baseUrl, session));
      return null;
    }
    if (errorCode === 'session_revoked') {
      if (this.isStoredSession(session)) {
        this.clearSession({ kind: 'revoked', message: REVOKED_MESSAGE }, this.isActiveSession(baseUrl, session));
      }
      return null;
    }
    throw new AuthRequestError('request_failed', `The session could not be refreshed (HTTP ${response.status})`);
  }

  private withDeadline(
    pending: Promise<HttpResponse>,
    onLate: (response: HttpResponse) => void = () => undefined,
  ): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      let waiting = true;
      const expire = (): void => {
        waiting = false;
        this.retryWaits.delete(handle);
        reject(new NetworkError('Could not reach the service'));
      };
      const handle = this.clock.setTimeout(expire, REQUEST_DEADLINE_MS);
      this.retryWaits.set(handle, expire);
      void pending.then((response) => {
        if (!waiting) {
          // requestUrl cannot be aborted. A late rotation must still obey CAS.
          if (!this.disposed) {
            try { onLate(response); } catch { /* No caller remains to receive this outcome. */ }
          }
          return;
        }
        waiting = false;
        this.clock.clearTimeout(handle);
        this.retryWaits.delete(handle);
        resolve(response);
      }, (error: unknown) => {
        if (!waiting) return;
        waiting = false;
        this.clock.clearTimeout(handle);
        this.retryWaits.delete(handle);
        reject(error instanceof Error ? error : new AuthRequestError('request_failed', 'The request failed'));
      });
    });
  }

  private async sendTokenRequest(baseUrl: string, body: Record<string, unknown>): Promise<HttpResponse> {
    try {
      return await this.transport({
        url: endpoint(baseUrl, '/v2/auth/token'),
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (error instanceof NetworkError) throw new NetworkError('Could not reach the service');
      throw new AuthRequestError('request_failed', 'Sign-in could not be completed');
    }
  }

  private parseTokenSuccess(response: HttpResponse): TokenResponse | null {
    if (response.status < 200 || response.status >= 300) return null;
    const parsed = parseTokenResponse(safeJson(response.text));
    if (!parsed.ok) throw new AuthRequestError('invalid_response', 'The service returned an invalid token response');
    return parsed.value;
  }

  private isStoredSession(session: PersistedSession): boolean {
    const stored = this.readSession();
    return stored?.base_url === session.base_url && stored.refresh_token === session.refresh_token;
  }

  private isActiveSession(baseUrl: string, session: PersistedSession | null): boolean {
    return this.configuredBaseUrl === baseUrl && this.session?.base_url === session?.base_url &&
      this.session?.refresh_token === session?.refresh_token;
  }

  private storeToken(token: TokenResponse, baseUrl: string, deviceName: string, active: boolean, login = false): void {
    if (this.disposed) return;
    const stored: PersistedSession = {
      v: 1,
      base_url: baseUrl,
      refresh_token: token.refresh_token,
      device_session_id: token.device_session_id,
      user: token.user,
      device_name: deviceName,
    };
    this.writeSecret(JSON.stringify(stored));
    if (!active) return;
    if (login || this.session?.user.id !== stored.user.id ||
      this.session.device_session_id !== stored.device_session_id) this.generation++;
    this.session = stored;
    this.accessToken = {
      value: token.access_token,
      expiresAt: this.clock.monotonic() + token.expires_in * 1000,
    };
    this.setState(signedInState(stored));
  }

  private readSession(): PersistedSession | null {
    let raw: string | null;
    try {
      raw = this.readSecret();
    } catch {
      return null;
    }
    if (!raw) return null;
    return parsePersistedSession(safeJson(raw));
  }

  private readSecret(): string {
    try {
      return this.secrets.get(this.secretName) ?? '';
    } catch {
      throw new AuthRequestError('secret_storage_failed', 'The session could not be read securely');
    }
  }

  private readPendingState(baseUrl: string, verifier: string): string | null {
    let raw: string | null;
    try {
      raw = this.secrets.get(this.pendingName);
    } catch {
      throw new AuthRequestError('secret_storage_failed', 'The pending sign-in could not be read securely');
    }
    const pending = safeJson(raw ?? '');
    if (
      !isObject(pending) || pending.v !== 1 ||
      typeof pending.state !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(pending.state) ||
      pending.base_url !== baseUrl || pending.verifier !== verifier
    ) {
      return null;
    }
    return pending.state;
  }

  private writeSecret(value: string): void {
    if (this.disposed) return;
    try {
      this.secrets.set(this.secretName, value);
    } catch {
      throw new AuthRequestError('secret_storage_failed', 'The session could not be saved securely');
    }
  }

  private clearSession(state: SessionState, active: boolean): void {
    if (this.disposed) return;
    this.writeSecret('');
    if (!active) return;
    this.generation++;
    this.session = null;
    this.accessToken = null;
    this.setState(state);
  }

  private wait(ms: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const handle = this.clock.setTimeout(() => {
        this.retryWaits.delete(handle);
        resolve();
      }, ms);
      this.retryWaits.set(handle, resolve);
    });
  }

  private setState(state: SessionState): void {
    if (this.disposed) return;
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}

function refreshKey(session: PersistedSession): string {
  return JSON.stringify([session.base_url, session.refresh_token]);
}

function jsonHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
  };
}

function authHeaders(accessToken: string): Record<string, string> {
  return { Authorization: `Bearer ${accessToken}`, ...jsonHeaders() };
}

function signedInState(session: PersistedSession): SessionState {
  return { kind: 'signed_in', user: session.user, deviceSessionId: session.device_session_id, deviceName: session.device_name };
}

function responseErrorCode(response: HttpResponse): string | null {
  const parsed = parseErrorEnvelope(safeJson(response.text));
  return parsed.ok ? parsed.value.error.code : null;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

function parsePersistedSession(value: unknown): PersistedSession | null {
  if (!isObject(value) || value.v !== 1) return null;
  const baseUrl = typeof value.base_url === 'string' ? normalizeBaseUrl(value.base_url) : null;
  const user = parseStoredUser(value.user);
  if (
    baseUrl === null ||
    !baseUrl.ok ||
    typeof value.refresh_token !== 'string' ||
    value.refresh_token.length === 0 ||
    value.refresh_token.length > 4096 ||
    typeof value.device_session_id !== 'string' ||
    value.device_session_id.length === 0 ||
    value.device_session_id.length > 64 ||
    user === null ||
    typeof value.device_name !== 'string' ||
    value.device_name.length === 0 ||
    value.device_name.length > 256
  ) {
    return null;
  }
  return {
    v: 1,
    base_url: baseUrl.url,
    refresh_token: value.refresh_token,
    device_session_id: value.device_session_id,
    user,
    device_name: value.device_name,
  };
}

function parseStoredUser(value: unknown): UserInfo | null {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    value.id.length > 64 ||
    (value.email !== null && (typeof value.email !== 'string' || value.email.length === 0 || value.email.length > 254)) ||
    typeof value.display_name !== 'string' ||
    value.display_name.length === 0 ||
    value.display_name.length > 256 ||
    (value.role !== 'owner' && value.role !== 'admin' && value.role !== 'member')
  ) {
    return null;
  }
  return {
    id: value.id,
    email: value.email,
    display_name: value.display_name,
    role: value.role,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
