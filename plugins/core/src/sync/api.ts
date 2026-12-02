import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  parseCapabilitiesV2,
  parseErrorEnvelope,
  safeJson,
  type CapabilitiesV2,
  type Parsed,
} from '../client/contract';
import { NetworkError, type HttpRequest, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint } from '../client/url';
import {
  parseApplyOpsResponse,
  parseCreateVaultResponse,
  parseEmptyTrashResponse,
  parseFeedPage,
  parsePassesResponse,
  parseRestoreVersionResponse,
  parseTrashResponse,
  parseTreeSnapshot,
  parseVaultsResponse,
  parseVersionsResponse,
  parseVersionTextResponse,
  type ApplyOpsResponse,
  type CreateVaultResponse,
  type EmptyTrashResponse,
  type FeedPage,
  type PassesResponse,
  type RestoreVersionResponse,
  type TrashResponse,
  type TreeOp,
  type TreeSnapshot,
  type VaultsResponse,
  type VersionsResponse,
  type VersionTextResponse,
} from './contract';

export interface AuthSource {
  getAccessToken(baseUrl: string): Promise<string | null>;
  onUnauthorized(baseUrl: string, rejectedAccessToken: string): Promise<string | null>;
}

export type SyncApiErrorKind =
  | 'network'
  | 'auth'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response';

export class SyncApiError extends Error {
  constructor(readonly kind: SyncApiErrorKind, message: string) {
    super(message);
    this.name = 'SyncApiError';
  }
}

class DeadlineExceeded extends Error {}

export class SyncApi {
  constructor(
    private readonly transport: HttpTransport,
    private readonly auth: AuthSource,
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  capabilities(): Promise<CapabilitiesV2> {
    return this.request('/v2/capabilities', 'GET', undefined, parseCapabilitiesV2);
  }

  listVaults(): Promise<VaultsResponse> {
    return this.request('/v2/vaults', 'GET', undefined, parseVaultsResponse);
  }

  createVault(id: string, name: string): Promise<CreateVaultResponse> {
    return this.request('/v2/vaults', 'POST', { id, name }, parseCreateVaultResponse);
  }

  getTree(vaultId: string): Promise<TreeSnapshot> {
    return this.request(`/v2/vaults/${segment(vaultId)}/tree`, 'GET', undefined, parseTreeSnapshot);
  }

  applyOps(vaultId: string, ops: TreeOp[]): Promise<ApplyOpsResponse> {
    return this.request(`/v2/vaults/${segment(vaultId)}/ops`, 'POST', { ops }, parseApplyOpsResponse);
  }

  getFeed(vaultId: string, after: number): Promise<FeedPage> {
    return this.request(`/v2/vaults/${segment(vaultId)}/feed?after=${encodeURIComponent(String(after))}`, 'GET', undefined, parseFeedPage);
  }

  issuePasses(nodeIds: string[]): Promise<PassesResponse> {
    return this.request('/v2/passes', 'POST', { node_ids: nodeIds }, parsePassesResponse);
  }

  listVersions(nodeId: string): Promise<VersionsResponse> {
    return this.request(`/v2/notes/${segment(nodeId)}/versions`, 'GET', undefined, parseVersionsResponse);
  }

  getVersion(nodeId: string, versionId: string): Promise<VersionTextResponse> {
    return this.request(
      `/v2/notes/${segment(nodeId)}/versions/${segment(versionId)}`,
      'GET',
      undefined,
      parseVersionTextResponse,
    );
  }

  restoreVersion(nodeId: string, versionId: string): Promise<RestoreVersionResponse> {
    return this.request(
      `/v2/notes/${segment(nodeId)}/versions/${segment(versionId)}/restore`,
      'POST',
      {},
      parseRestoreVersionResponse,
    );
  }

  listTrash(vaultId: string): Promise<TrashResponse> {
    return this.request(`/v2/vaults/${segment(vaultId)}/trash`, 'GET', undefined, parseTrashResponse);
  }

  emptyTrash(vaultId: string): Promise<EmptyTrashResponse> {
    return this.request(`/v2/vaults/${segment(vaultId)}/trash/empty`, 'POST', {}, parseEmptyTrashResponse);
  }

  /** Supplies a bearer for transports, such as WebSocket, which cannot use request(). */
  getAccessToken(): Promise<string | null> {
    return this.auth.getAccessToken(this.baseUrl);
  }

  /** Performs the same single session refresh used after an HTTP 401. */
  onUnauthorized(rejectedAccessToken: string): Promise<string | null> {
    return this.auth.onUnauthorized(this.baseUrl, rejectedAccessToken);
  }

  private async request<T>(
    path: string,
    method: HttpRequest['method'],
    body: Record<string, unknown> | undefined,
    parser: (value: unknown) => Parsed<T>,
  ): Promise<T> {
    let token: string | null;
    try {
      token = await this.auth.getAccessToken(this.baseUrl);
    } catch {
      throw apiError('auth');
    }
    if (token === null) throw apiError('auth');

    let response = await this.send(path, method, body, token);
    if (response.status === 401) {
      try {
        token = await this.auth.onUnauthorized(this.baseUrl, token);
      } catch {
        throw apiError('auth');
      }
      if (token === null) throw apiError('auth');
      response = await this.send(path, method, body, token);
    }

    if (response.status < 200 || response.status >= 300) throw responseError(response);
    const parsed = parser(safeJson(response.text));
    if (!parsed.ok) throw apiError('invalid_response');
    return parsed.value;
  }

  private async send(
    path: string,
    method: HttpRequest['method'],
    body: Record<string, unknown> | undefined,
    token: string,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const request: HttpRequest = {
      url: endpoint(this.baseUrl, path),
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    try {
      return await withDeadline(this.transport(request), this.timeoutMs);
    } catch (error) {
      if (error instanceof SyncApiError) throw error;
      if (error instanceof NetworkError || error instanceof DeadlineExceeded) throw apiError('network');
      throw apiError('network');
    }
  }
}

function withDeadline<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let waiting = true;
    const timer = window.setTimeout(() => {
      waiting = false;
      reject(new DeadlineExceeded());
    }, Math.max(1, timeoutMs));
    void pending.then((value) => {
      if (!waiting) return;
      waiting = false;
      window.clearTimeout(timer);
      resolve(value);
    }, (error: unknown) => {
      if (!waiting) return;
      waiting = false;
      window.clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('Sync request failed'));
    });
  });
}

function responseError(response: HttpResponse): SyncApiError {
  // Parse the standard envelope so malformed error pages are never trusted or surfaced.
  parseErrorEnvelope(safeJson(response.text));
  if (response.status === 401) return apiError('auth');
  if (response.status === 404) return apiError('not_found');
  if (response.status === 429) return apiError('rate_limited');
  if (response.status >= 500) return apiError('unavailable');
  return apiError('invalid_response');
}

function apiError(kind: SyncApiErrorKind): SyncApiError {
  const messages: Record<SyncApiErrorKind, string> = {
    network: 'Could not reach the sync service',
    auth: 'Sign in is required to sync notes',
    not_found: 'The requested sync resource was not found',
    rate_limited: 'The sync service is rate limited; try again later',
    unavailable: 'The sync service is temporarily unavailable',
    invalid_response: 'The sync service returned an invalid response',
  };
  return new SyncApiError(kind, messages[kind]);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
