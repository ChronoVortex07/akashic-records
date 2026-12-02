import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { NetworkError, type HttpResponse, type HttpTransport } from '../src/client/transport';
import { SyncApi, SyncApiError, type AuthSource } from '../src/sync/api';
import {
  parseApplyOpsRequest,
  parseApplyOpsResponse,
  parseCreateVaultRequest,
  parseCreateVaultResponse,
  parseEmptyTrashRequest,
  parseEmptyTrashResponse,
  parseFeedEvent,
  parseFeedPage,
  parseNodeView,
  parseOpResult,
  parsePassesRequest,
  parsePassesResponse,
  parsePassGrant,
  parseRestoreVersionRequest,
  parseRestoreVersionResponse,
  parseSyncInfo,
  parseTrashEntry,
  parseTrashResponse,
  parseTreeOp,
  parseTreeSnapshot,
  parseVaultInfo,
  parseVaultsResponse,
  parseVersionInfo,
  parseVersionsResponse,
  parseVersionTextResponse,
} from '../src/sync/contract';
import type { Parsed } from '../src/client/contract';

const EXAMPLES = join(__dirname, '../../../contracts/examples/sync');
const VALIDATORS: Record<string, (value: unknown) => Parsed<unknown>> = {
  ApplyOpsRequest: parseApplyOpsRequest,
  ApplyOpsResponse: parseApplyOpsResponse,
  CreateVaultRequest: parseCreateVaultRequest,
  CreateVaultResponse: parseCreateVaultResponse,
  EmptyTrashRequest: parseEmptyTrashRequest,
  EmptyTrashResponse: parseEmptyTrashResponse,
  FeedEvent: parseFeedEvent,
  FeedPage: parseFeedPage,
  NodeView: parseNodeView,
  OpResult: parseOpResult,
  PassesRequest: parsePassesRequest,
  PassesResponse: parsePassesResponse,
  PassGrant: parsePassGrant,
  RestoreVersionRequest: parseRestoreVersionRequest,
  RestoreVersionResponse: parseRestoreVersionResponse,
  SyncInfo: parseSyncInfo,
  TrashEntry: parseTrashEntry,
  TrashResponse: parseTrashResponse,
  TreeOp: parseTreeOp,
  TreeSnapshot: parseTreeSnapshot,
  VaultInfo: parseVaultInfo,
  VaultsResponse: parseVaultsResponse,
  VersionInfo: parseVersionInfo,
  VersionsResponse: parseVersionsResponse,
  VersionTextResponse: parseVersionTextResponse,
};

const fixtures = (directory: string) =>
  readdirSync(directory)
    .filter((file) => file.endsWith('.json'))
    .map((file) => [file, JSON.parse(readFileSync(join(directory, file), 'utf8')) as unknown] as const);

describe('shared sync contract fixtures (also validated by the backend)', () => {
  const valid = fixtures(EXAMPLES);
  const invalid = fixtures(join(EXAMPLES, 'invalid'));

  it('covers every sync schema', () => {
    const schemas = (list: typeof valid) => new Set(list.map(([file]) => file.split('--')[0]));
    expect(schemas(valid)).toEqual(new Set(Object.keys(VALIDATORS)));
    expect(schemas(invalid)).toEqual(new Set(Object.keys(VALIDATORS)));
  });

  it.each(valid)('accepts %s', (file, body) => {
    const result = VALIDATORS[file.split('--')[0]!]!(body);
    expect(result.ok, result.ok ? '' : result.reason).toBe(true);
  });

  it.each(invalid)('rejects invalid/%s', (file, body) => {
    expect(VALIDATORS[file.split('--')[0]!]!(body).ok).toBe(false);
  });

  it('normalizes an omitted node on note.content feed events to null', () => {
    expect(parseFeedEvent({
      seq: 8,
      kind: 'note.content',
      node_id: '20202020202020202020202020202020',
    })).toEqual({
      ok: true,
      value: {
        seq: 8,
        kind: 'note.content',
        node_id: '20202020202020202020202020202020',
        node: null,
      },
    });
  });

  it('accepts tree snapshots larger than the former generic 10,000-item cap', () => {
    const repeatedNode = {
      id: '20202020202020202020202020202020',
      parent_id: null,
      name: 'note.md',
      kind: 'note',
      revision: 1,
      text_sha256: null,
    };
    const result = parseTreeSnapshot({ seq: 1, nodes: Array.from({ length: 10_001 }, () => repeatedNode) });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.nodes).toHaveLength(10_001);
  });
});

const response = (status: number, body: unknown): HttpResponse => ({
  status,
  headers: { 'x-request-id': 'req_test' },
  text: JSON.stringify(body),
});

const authSource = (initial = 'access-token-1', refreshed: string | null = 'access-token-2') => ({
  getAccessToken: vi.fn(async () => initial),
  onUnauthorized: vi.fn(async () => refreshed),
}) satisfies AuthSource;

describe('SyncApi', () => {
  beforeAll(() => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes after one 401 and retries exactly once', async () => {
    const replies = [response(401, { error: { code: 'auth_invalid', message: 'no', request_id: 'req_1' } }), response(200, { vaults: [] })];
    const transport = vi.fn(async (_request: Parameters<HttpTransport>[0]) => replies.shift()!);
    const auth = authSource();
    const api = new SyncApi(transport, auth, 'https://service.test/base', 1_000);

    await expect(api.listVaults()).resolves.toEqual({ vaults: [] });
    expect(auth.onUnauthorized).toHaveBeenCalledOnce();
    expect(auth.onUnauthorized).toHaveBeenCalledWith('https://service.test/base', 'access-token-1');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.map(([request]) => request.headers.Authorization)).toEqual([
      'Bearer access-token-1',
      'Bearer access-token-2',
    ]);
  });

  it('turns a second 401 into a redacted auth error', async () => {
    const transport: HttpTransport = vi.fn(async () => response(401, {
      error: { code: 'auth_invalid', message: 'body-secret', request_id: 'req_1' },
    }));
    const api = new SyncApi(transport, authSource('token-secret-1', 'token-secret-2'), 'https://service.test', 1_000);

    const error = await api.listVaults().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SyncApiError);
    expect(error).toMatchObject({ kind: 'auth' });
    expect((error as Error).message).not.toContain('token-secret-1');
    expect((error as Error).message).not.toContain('token-secret-2');
    expect((error as Error).message).not.toContain('body-secret');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('maps a concealed 404 to not_found without exposing its body', async () => {
    const transport: HttpTransport = async () => response(404, {
      error: { code: 'not_found', message: 'body-secret', request_id: 'req_1' },
    });
    const api = new SyncApi(transport, authSource(), 'https://service.test', 1_000);

    const error = await api.getTree('10101010101010101010101010101010').catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'not_found' });
    expect((error as Error).message).not.toContain('body-secret');
  });

  it('rejects a malformed success body as invalid_response', async () => {
    const api = new SyncApi(async () => response(200, { vaults: 'not-an-array' }), authSource(), 'https://service.test', 1_000);
    await expect(api.listVaults()).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('redacts transport details from network errors', async () => {
    const transport: HttpTransport = async () => { throw new NetworkError('request failed with token-secret'); };
    const api = new SyncApi(transport, authSource('token-secret'), 'https://service.test', 1_000);
    const error = await api.listVaults().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'network' });
    expect((error as Error).message).not.toContain('token-secret');
  });

  it('applies the request deadline without exposing the token', async () => {
    const transport: HttpTransport = async () => new Promise(() => undefined);
    const api = new SyncApi(transport, authSource('deadline-token'), 'https://service.test', 1);
    const error = await api.listVaults().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: 'network' });
    expect((error as Error).message).not.toContain('deadline-token');
  });

  it.each([
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
  ] as const)('maps HTTP %i to %s', async (status, kind) => {
    const api = new SyncApi(async () => response(status, {}), authSource(), 'https://service.test', 1_000);
    await expect(api.listVaults()).rejects.toMatchObject({ kind });
  });

  it('sends every sync route with the API version and typed JSON body', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const replies = [
      response(200, {
        service: { name: 'knowledge-api', instance: 'test', version: '1.0.0' },
        api: { version: 2, revision: 3, supported_versions: [1, 2] },
        capabilities: [{ id: 'sync', version: 1 }],
        auth: {
          user: { id: 'user-1', email: null, display_name: 'Alex', role: 'owner' },
          device_session_id: 'session-1',
          device_name: 'Phone',
        },
        sync: { url: 'wss://sync.test' },
      }),
      response(201, { vault: { id: '10101010101010101010101010101010', name: 'Personal', role: 'owner' } }),
      response(200, { seq: 0, nodes: [] }),
      response(200, { results: [] }),
      response(200, { events: [], last_seq: 0, reset: false }),
      response(200, { passes: [] }),
      response(200, { versions: [] }),
      response(200, { text: 'hello' }),
      response(200, { restored: true }),
      response(200, { entries: [] }),
      response(200, { purged: 0 }),
    ];
    const transport: HttpTransport = async (request) => {
      requests.push(request);
      return replies.shift()!;
    };
    const api = new SyncApi(transport, authSource(), 'https://service.test/base', 1_000);
    const vaultId = '10101010101010101010101010101010';
    const nodeId = '20202020202020202020202020202020';
    const versionId = '40404040404040404040404040404040';
    const op = { op_id: '30303030303030303030303030303030', type: 'delete', node_id: nodeId } as const;

    await api.capabilities();
    await api.createVault(vaultId, 'Personal');
    await api.getTree(vaultId);
    await api.applyOps(vaultId, [op]);
    await api.getFeed(vaultId, 7);
    await api.issuePasses([nodeId]);
    await api.listVersions(nodeId);
    await api.getVersion(nodeId, versionId);
    await api.restoreVersion(nodeId, versionId);
    await api.listTrash(vaultId);
    await api.emptyTrash(vaultId);

    expect(requests.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://service.test/base/v2/capabilities', undefined],
      ['POST', 'https://service.test/base/v2/vaults', JSON.stringify({ id: vaultId, name: 'Personal' })],
      ['GET', `https://service.test/base/v2/vaults/${vaultId}/tree`, undefined],
      ['POST', `https://service.test/base/v2/vaults/${vaultId}/ops`, JSON.stringify({ ops: [op] })],
      ['GET', `https://service.test/base/v2/vaults/${vaultId}/feed?after=7`, undefined],
      ['POST', 'https://service.test/base/v2/passes', JSON.stringify({ node_ids: [nodeId] })],
      ['GET', `https://service.test/base/v2/notes/${nodeId}/versions`, undefined],
      ['GET', `https://service.test/base/v2/notes/${nodeId}/versions/${versionId}`, undefined],
      ['POST', `https://service.test/base/v2/notes/${nodeId}/versions/${versionId}/restore`, '{}'],
      ['GET', `https://service.test/base/v2/vaults/${vaultId}/trash`, undefined],
      ['POST', `https://service.test/base/v2/vaults/${vaultId}/trash/empty`, '{}'],
    ]);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe('Bearer access-token-1');
      expect(request.headers['X-Knowledge-Api-Version']).toBe('2');
      expect(request.headers.Accept).toBe('application/json');
      if (request.body !== undefined) expect(request.headers['Content-Type']).toBe('application/json');
    }
  });
});
