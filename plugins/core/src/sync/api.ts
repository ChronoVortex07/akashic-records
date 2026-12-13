import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  CLIENT_REVISION,
  CLIENT_REVISION_HEADER,
  parseCapabilitiesV2,
  parseErrorEnvelope,
  safeJson,
  type CapabilitiesV2,
  type Parsed,
} from '../client/contract';
import { NetworkError, type HttpRequest, type HttpResponse, type HttpTransport } from '../client/transport';
import { endpoint } from '../client/url';
import type { ThumbnailType } from './imageType';
import {
  parseAcceptInvitationResponse,
  parseApplyOpsResponse,
  parseCommitResponse,
  parseCreateVaultResponse,
  parseEmptyTrashResponse,
  parseFeedPage,
  parseFileVersionsResponse,
  parseInvitationsResponse,
  parseInviteResponse,
  parsePassesResponse,
  parsePeopleView,
  parsePerson,
  parsePieceResponse,
  parseRestoreFileResponse,
  parseRestoreVersionResponse,
  parseStartUploadResponse,
  parseStorageInfo,
  parseTrashResponse,
  parseTreeSnapshot,
  parseVaultsResponse,
  parseVersionsResponse,
  parseVersionTextResponse,
  type ApplyOpsResponse,
  type AcceptInvitationResponse,
  type CommitResponse,
  type CreateVaultResponse,
  type EmptyTrashResponse,
  type FeedPage,
  type FileVersionsResponse,
  type InvitationsResponse,
  type InviteResponse,
  type PassesResponse,
  type PeopleView,
  type Person,
  type PieceResponse,
  type RestoreFileResponse,
  type RestoreVersionResponse,
  type StartUploadRequest,
  type StartUploadResponse,
  type StorageInfo,
  type TrashResponse,
  type TreeOp,
  type TreeSnapshot,
  type ShareRole,
  type VaultsResponse,
  type VersionsResponse,
  type VersionTextResponse,
  type SyncErrorCode,
} from './contract';
import {
  parseAccountFeedPage,
  parsePlacementsResponse,
  parseRootInfo,
  parseRootsResponse,
  type AccountFeedPage,
  type Placement,
  type RootInfo,
  type RootKind,
} from './rootsContract';

export interface AuthSource {
  readonly accountGeneration?: number;
  getAccessToken(baseUrl: string): Promise<string | null>;
  onUnauthorized(baseUrl: string, rejectedAccessToken: string): Promise<string | null>;
}

export type SyncApiErrorKind =
  | 'network'
  | 'auth'
  | 'not_found'
  | 'rate_limited'
  | 'unavailable'
  | 'invalid_response'
  | 'quota_exceeded'
  | 'file_too_large'
  | 'upload_mismatch'
  | 'conflict'
  | 'split_busy'
  | 'too_deep'
  | 'role_inherited'
  | 'moved'
  | SyncErrorCode;

export type SyncApiErrorDetails =
  | { usedBytes: number; quotaBytes: number; owner: string }
  | { maxFileBytes: number }
  | { rootId: string };

export class SyncApiError extends Error {
  readonly code: SyncApiErrorKind;

  constructor(
    readonly kind: SyncApiErrorKind,
    message: string,
    readonly details?: SyncApiErrorDetails,
  ) {
    super(message);
    this.name = 'SyncApiError';
    this.code = kind;
  }
}

/** Local only. Recheck the entire selection after each token wait, up to the transport call. */
export interface ShareGuard {
  verify(): Promise<void>;
  check(): void;
}

class DeadlineExceeded extends Error {}

export class SyncApi {
  constructor(
    private readonly transport: HttpTransport,
    private readonly auth: AuthSource,
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly transferTimeoutMs = 60_000,
  ) {}

  capabilities(): Promise<CapabilitiesV2> {
    return this.request('/v2/capabilities', 'GET', undefined, parseCapabilitiesV2);
  }

  listVaults(options?: { includeShared: boolean }): Promise<VaultsResponse> {
    const path = options?.includeShared === true ? '/v2/vaults?include=shared' : '/v2/vaults';
    return this.request(path, 'GET', undefined, parseVaultsResponse);
  }

  createVault(id: string, name: string): Promise<CreateVaultResponse> {
    return this.request('/v2/vaults', 'POST', { id, name }, parseCreateVaultResponse);
  }

  async listRoots(): Promise<RootInfo[]> {
    return (await this.request('/v2/roots', 'GET', undefined, parseRootsResponse)).roots;
  }

  createRoot(id: string, name: string, kind: RootKind): Promise<RootInfo> {
    return this.request('/v2/roots', 'POST', { id, name, kind }, parseRootInfo);
  }

  renameRoot(id: string, name: string): Promise<RootInfo> {
    return this.request(`/v2/roots/${segment(id)}`, 'PATCH', { name }, parseRootInfo);
  }

  splitRoot(rootId: string, nodeId: string, newRootId: string, intentId: string, guard?: ShareGuard): Promise<RootInfo> {
    return this.request(
      `/v2/roots/${segment(rootId)}/split`,
      'POST',
      { node_id: nodeId, new_root_id: newRootId, intent_id: intentId },
      parseRootInfo, this.timeoutMs, guard,
    );
  }

  grantCompanions(leadRootId: string, rootIds: readonly string[], guard?: ShareGuard): Promise<void> {
    return this.requestNoContentWithBody(
      `/v2/roots/${segment(leadRootId)}/companions`,
      'POST',
      { root_ids: [...rootIds] }, guard,
    );
  }

  trashRoot(id: string): Promise<void> {
    return this.requestNoContent(`/v2/roots/${segment(id)}/trash`, 'POST');
  }

  restoreRoot(id: string): Promise<void> {
    return this.requestNoContent(`/v2/roots/${segment(id)}/restore`, 'POST');
  }

  async listRootTrash(): Promise<RootInfo[]> {
    return (await this.request('/v2/roots/trash', 'GET', undefined, parseRootsResponse)).roots;
  }

  async listPlacements(): Promise<Placement[]> {
    return (await this.request('/v2/placements', 'GET', undefined, parsePlacementsResponse)).placements;
  }

  putPlacement(rootId: string, path: string): Promise<void> {
    return this.requestNoContentWithBody(`/v2/placements/${segment(rootId)}`, 'PUT', { path });
  }

  deletePlacement(rootId: string): Promise<void> {
    return this.requestNoContent(`/v2/placements/${segment(rootId)}`, 'DELETE');
  }

  getAccountFeed(after: number): Promise<AccountFeedPage> {
    return this.request(
      `/v2/account/feed?after=${encodeURIComponent(String(after))}`,
      'GET',
      undefined,
      parseAccountFeedPage,
    );
  }

  people(vaultId: string): Promise<PeopleView> {
    return this.request(`/v2/vaults/${segment(vaultId)}/people`, 'GET', undefined, parsePeopleView);
  }

  invite(
    vaultId: string,
    email: string,
    role: ShareRole,
    withRoots: readonly string[] = [],
    guard?: ShareGuard,
  ): Promise<InviteResponse> {
    return this.request(
      `/v2/vaults/${segment(vaultId)}/invitations`,
      'POST',
      { email, role, with_roots: [...withRoots] },
      parseInviteResponse, this.timeoutMs, guard,
    );
  }

  withdrawInvitation(vaultId: string, id: string): Promise<void> {
    return this.requestNoContent(
      `/v2/vaults/${segment(vaultId)}/invitations/${segment(id)}`,
      'DELETE',
    );
  }

  setRole(vaultId: string, userId: string, role: ShareRole): Promise<Person> {
    return this.request(
      `/v2/vaults/${segment(vaultId)}/people/${segment(userId)}`,
      'PUT',
      { role },
      parsePerson,
    );
  }

  removePerson(vaultId: string, userId: string): Promise<void> {
    return this.requestNoContent(`/v2/vaults/${segment(vaultId)}/people/${segment(userId)}`, 'DELETE');
  }

  leave(vaultId: string): Promise<void> {
    return this.requestNoContent(`/v2/vaults/${segment(vaultId)}/leave`, 'POST');
  }

  myInvitations(): Promise<InvitationsResponse> {
    return this.request('/v2/invitations', 'GET', undefined, parseInvitationsResponse);
  }

  acceptInvitation(id: string): Promise<AcceptInvitationResponse> {
    return this.request(
      `/v2/invitations/${segment(id)}/accept`,
      'POST',
      undefined,
      parseAcceptInvitationResponse,
    );
  }

  declineInvitation(id: string): Promise<void> {
    return this.requestNoContent(`/v2/invitations/${segment(id)}/decline`, 'POST');
  }

  storage(): Promise<StorageInfo> {
    return this.request('/v2/storage', 'GET', undefined, parseStorageInfo);
  }

  startUpload(vaultId: string, request: StartUploadRequest, guard?: ShareGuard): Promise<StartUploadResponse> {
    return this.request(
      `/v2/vaults/${segment(vaultId)}/uploads`,
      'POST',
      request,
      parseStartUploadResponse,
      this.timeoutMs, guard,
    );
  }

  async cancelUpload(uploadId: string, guard?: ShareGuard): Promise<void> {
    const response = await this.authenticatedResponse(
      `/v2/uploads/${segment(uploadId)}`, 'DELETE', { timeoutMs: this.timeoutMs, guard },
    );
    if (response.status !== 204) throw responseError(response);
  }

  async cancelUploadIntent(intentId: string, guard?: ShareGuard): Promise<void> {
    const response = await this.authenticatedResponse(
      `/v2/upload-intents/${segment(intentId)}`, 'DELETE', { timeoutMs: this.timeoutMs, guard },
    );
    if (response.status !== 204) throw responseError(response);
  }

  putPiece(uploadId: string, index: number, data: Uint8Array, sha256: string, guard?: ShareGuard): Promise<PieceResponse> {
    return this.requestWithOptions(
      `/v2/uploads/${segment(uploadId)}/pieces/${encodeURIComponent(String(index))}`,
      'PUT',
      {
        body: Uint8Array.from(data).buffer,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Piece-Sha256': sha256,
        },
        timeoutMs: this.transferTimeoutMs, guard,
      },
      parsePieceResponse,
    );
  }

  commitUpload(uploadId: string, guard?: ShareGuard): Promise<CommitResponse> {
    return this.request(
      `/v2/uploads/${segment(uploadId)}/commit`,
      'POST',
      {},
      parseCommitResponse,
      this.transferTimeoutMs, guard,
    );
  }

  async downloadRange(
    nodeId: string,
    versionId: string,
    start: number,
    endInclusive: number,
  ): Promise<Uint8Array> {
    const response = await this.authenticatedResponse(
      `/v2/files/${segment(nodeId)}/content?version_id=${encodeURIComponent(versionId)}`,
      'GET',
      {
        headers: { Range: `bytes=${start}-${endInclusive}` },
        accept: 'application/octet-stream',
        responseType: 'bytes',
        timeoutMs: this.transferTimeoutMs,
      },
    );
    if (response.status < 200 || response.status >= 300) throw responseError(response);
    if (response.bytes === undefined) throw apiError('invalid_response');
    return new Uint8Array(response.bytes);
  }

  async putContentThumbnail(
    nodeId: string,
    sha256: string,
    data: Uint8Array,
    type: ThumbnailType,
    guard?: ShareGuard,
  ): Promise<void> {
    return this.putThumbnailAt(`/v2/files/${segment(nodeId)}/thumbnails/${segment(sha256)}`, data, type, guard);
  }

  putVersionThumbnail(nodeId: string, versionId: string, data: Uint8Array, type: ThumbnailType, guard?: ShareGuard): Promise<void> {
    return this.putThumbnailAt(`/v2/files/${segment(nodeId)}/versions/${segment(versionId)}/thumbnail`, data, type, guard);
  }

  private async putThumbnailAt(path: string, data: Uint8Array, type: ThumbnailType, guard?: ShareGuard): Promise<void> {
    const response = await this.authenticatedResponse(
      path,
      'PUT',
      {
        body: Uint8Array.from(data).buffer,
        headers: { 'Content-Type': type },
        timeoutMs: this.timeoutMs, guard,
      },
    );
    if (response.status < 200 || response.status >= 300) throw responseError(response);
  }

  async getContentThumbnail(nodeId: string, sha256: string): Promise<Uint8Array | null> {
    return this.getThumbnailAt(`/v2/files/${segment(nodeId)}/thumbnails/${segment(sha256)}`);
  }

  getVersionThumbnail(nodeId: string, versionId: string): Promise<Uint8Array | null> {
    return this.getThumbnailAt(`/v2/files/${segment(nodeId)}/versions/${segment(versionId)}/thumbnail`);
  }

  private async getThumbnailAt(path: string): Promise<Uint8Array | null> {
    const response = await this.authenticatedResponse(
      path,
      'GET',
      {
        accept: 'application/octet-stream',
        responseType: 'bytes',
        timeoutMs: this.timeoutMs,
      },
    );
    if (response.status === 404) return null;
    if (response.status < 200 || response.status >= 300) throw responseError(response);
    if (response.bytes === undefined) throw apiError('invalid_response');
    return new Uint8Array(response.bytes);
  }

  listFileVersions(nodeId: string): Promise<FileVersionsResponse> {
    return this.request(
      `/v2/files/${segment(nodeId)}/versions`,
      'GET',
      undefined,
      parseFileVersionsResponse,
    );
  }

  restoreFileVersion(nodeId: string, versionId: string): Promise<RestoreFileResponse> {
    return this.request(
      `/v2/files/${segment(nodeId)}/versions/${segment(versionId)}/restore`,
      'POST',
      {},
      parseRestoreFileResponse,
    );
  }

  getTree(vaultId: string): Promise<TreeSnapshot> {
    return this.request(`/v2/vaults/${segment(vaultId)}/tree`, 'GET', undefined, parseTreeSnapshot);
  }

  applyOps(vaultId: string, ops: TreeOp[], guard?: ShareGuard): Promise<ApplyOpsResponse> {
    return this.request(`/v2/vaults/${segment(vaultId)}/ops`, 'POST', { ops }, parseApplyOpsResponse, this.timeoutMs, guard);
  }

  getFeed(vaultId: string, after: number): Promise<FeedPage> {
    return this.request(`/v2/vaults/${segment(vaultId)}/feed?after=${encodeURIComponent(String(after))}`, 'GET', undefined, parseFeedPage);
  }

  issuePasses(nodeIds: string[], guard?: ShareGuard): Promise<PassesResponse> {
    return this.request('/v2/passes', 'POST', { node_ids: nodeIds }, parsePassesResponse, this.timeoutMs, guard);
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
    body: object | undefined,
    parser: (value: unknown) => Parsed<T>,
    timeoutMs = this.timeoutMs,
    guard?: ShareGuard,
  ): Promise<T> {
    return this.requestWithOptions(
      path,
      method,
      {
        ...(body === undefined ? {} : {
          body: JSON.stringify(body),
          headers: { 'Content-Type': 'application/json' },
        }),
        timeoutMs, guard,
      },
      parser,
    );
  }

  private async requestNoContent(path: string, method: HttpRequest['method']): Promise<void> {
    const response = await this.authenticatedResponse(path, method, { timeoutMs: this.timeoutMs });
    if (response.status !== 204) throw responseError(response);
  }

  private async requestNoContentWithBody(
    path: string,
    method: HttpRequest['method'],
    body: object,
    guard?: ShareGuard,
  ): Promise<void> {
    const response = await this.authenticatedResponse(path, method, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      timeoutMs: this.timeoutMs, guard,
    });
    if (response.status !== 204) throw responseError(response);
  }

  private async requestWithOptions<T>(
    path: string,
    method: HttpRequest['method'],
    options: RequestOptions,
    parser: (value: unknown) => Parsed<T>,
  ): Promise<T> {
    const response = await this.authenticatedResponse(path, method, options);
    if (response.status < 200 || response.status >= 300) throw responseError(response);
    const parsed = parser(safeJson(response.text));
    if (!parsed.ok) throw apiError('invalid_response');
    return parsed.value;
  }

  private async authenticatedResponse(
    path: string,
    method: HttpRequest['method'],
    options: RequestOptions,
  ): Promise<HttpResponse> {
    const generation = this.auth.accountGeneration;
    const current = () => generation === this.auth.accountGeneration;
    let token: string | null;
    try {
      token = await this.auth.getAccessToken(this.baseUrl);
    } catch (error) {
      throw apiError(current() && error instanceof NetworkError ? 'network' : 'auth');
    }
    if (!current() || token === null) throw apiError('auth');

    const send = async (bearer: string) => {
      if (options.guard) {
        await options.guard.verify();
        if (!current()) throw apiError('auth');
        // No await between the final revision/identity checks and transport.
        options.guard.check();
      }
      return this.send(path, method, options, bearer);
    };
    let response = await send(token);
    if (response.status === 401) {
      if (!current()) throw apiError('auth');
      try {
        token = await this.auth.onUnauthorized(this.baseUrl, token);
      } catch (error) {
        throw apiError(current() && error instanceof NetworkError ? 'network' : 'auth');
      }
      if (!current() || token === null) throw apiError('auth');
      response = await send(token);
    }
    return response;
  }

  private async send(
    path: string,
    method: HttpRequest['method'],
    options: RequestOptions,
    token: string,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: options.accept ?? 'application/json',
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
      [CLIENT_REVISION_HEADER]: String(CLIENT_REVISION),
      ...options.headers,
    };
    const request: HttpRequest = {
      url: endpoint(this.baseUrl, path),
      method,
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(options.responseType === undefined ? {} : { responseType: options.responseType }),
    };
    try {
      return await withDeadline(this.transport(request), options.timeoutMs);
    } catch (error) {
      if (error instanceof SyncApiError) throw error;
      if (error instanceof NetworkError || error instanceof DeadlineExceeded) throw apiError('network');
      throw apiError('network');
    }
  }
}

interface RequestOptions {
  guard?: ShareGuard;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  accept?: string;
  responseType?: HttpRequest['responseType'];
  timeoutMs: number;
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
  const body = safeJson(response.text);
  const parsed = parseErrorEnvelope(body);
  if (parsed.ok) {
    if (parsed.value.error.code === 'quota_exceeded') {
      const fields = errorFields(body);
      if (
        fields !== null && isNonNegativeInteger(fields.used_bytes) &&
        isNonNegativeInteger(fields.quota_bytes) && typeof fields.owner === 'string'
      ) {
        return apiError('quota_exceeded', {
          usedBytes: fields.used_bytes,
          quotaBytes: fields.quota_bytes,
          owner: fields.owner,
        });
      }
      return apiError('invalid_response');
    }
    if (parsed.value.error.code === 'file_too_large') {
      const fields = errorFields(body);
      if (fields !== null && isNonNegativeInteger(fields.max_file_bytes)) {
        return apiError('file_too_large', { maxFileBytes: fields.max_file_bytes });
      }
      return apiError('invalid_response');
    }
    if (parsed.value.error.code === 'moved') {
      const fields = errorFields(body);
      if (fields !== null && isId(fields.root_id)) {
        return apiError('moved', { rootId: fields.root_id });
      }
      return apiError('invalid_response');
    }
    if (parsed.value.error.code === 'split_busy') return apiError('split_busy');
    if (parsed.value.error.code === 'too_deep') return apiError('too_deep');
    if (parsed.value.error.code === 'role_inherited') return apiError('role_inherited');
    if (parsed.value.error.code === 'upload_mismatch') return apiError('upload_mismatch');
    if (parsed.value.error.code === 'update_required') return apiError('update_required');
  }
  if (response.status === 401) return apiError('auth');
  if (response.status === 404) return apiError('not_found');
  if (response.status === 409) return apiError('conflict');
  if (response.status === 429) return apiError('rate_limited');
  if (response.status >= 500) return apiError('unavailable');
  return apiError('invalid_response');
}

function apiError(kind: SyncApiErrorKind, details?: SyncApiErrorDetails): SyncApiError {
  const messages: Record<SyncApiErrorKind, string> = {
    network: 'Could not reach the sync service',
    auth: 'Sign in is required to sync notes',
    not_found: 'The requested sync resource was not found',
    rate_limited: 'The sync service is rate limited; try again later',
    unavailable: 'The sync service is temporarily unavailable',
    invalid_response: 'The sync service returned an invalid response',
    quota_exceeded: 'The vault owner does not have enough storage for this file',
    file_too_large: 'The file is too large to sync',
    upload_mismatch: 'The uploaded file did not match its expected content',
    conflict: 'The sync request conflicts with the current server state',
    split_busy: 'The root split conflicts with an active transfer or restore',
    too_deep: 'The root split would exceed the nesting limit',
    role_inherited: 'The requested role is inherited from an ancestor root',
    moved: 'The sync node moved to another root',
    update_required: 'Update Akashic Records',
  };
  return new SyncApiError(kind, messages[kind], details);
}

function errorFields(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const error = (value as Record<string, unknown>).error;
  return typeof error === 'object' && error !== null && !Array.isArray(error)
    ? error as Record<string, unknown>
    : null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
