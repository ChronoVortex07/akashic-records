import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { NetworkError, type HttpResponse, type HttpTransport } from '../src/client/transport';
import { deferred } from './helpers';
import {
  CLIENT_REVISION,
  CLIENT_REVISION_HEADER,
} from '../src/client/contract';
import { SyncApi, SyncApiError, type AuthSource } from '../src/sync/api';
import {
  parseApplyOpsRequest,
  parseApplyOpsResponse,
  parseAcceptInvitationResponse,
  parseCommitResponse,
  parseCreateVaultRequest,
  parseCreateVaultResponse,
  parseEmptyTrashRequest,
  parseEmptyTrashResponse,
  parseFeedEvent,
  parseFeedPage,
  parseFileVersionsResponse,
  parseInvitation,
  parseInvitationsResponse,
  parseInviteRequest,
  parseInviteResponse,
  parseNodeView,
  parseOpResult,
  parsePassesRequest,
  parsePassesResponse,
  parsePassGrant,
  parsePendingInvitation,
  parsePeopleView,
  parsePerson,
  parsePieceResponse,
  parseRestoreFileResponse,
  parseRestoreVersionRequest,
  parseRestoreVersionResponse,
  parseStartUploadRequest,
  parseStartUploadResponse,
  parseSetRoleRequest,
  parseStorageInfo,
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
import { sha256Bytes } from '../src/sync/hash';
import { thumbnailType } from '../src/sync/imageType';
import {
  CLIENT_REVISION_SUBPROTOCOL,
  MUX_FEED_SUBPROTOCOL,
  muxSubscribe,
  muxUnsubscribe,
  parseAccountFeedEvent,
  parseAccountFeedPage,
  parseCreateRootRequest,
  parseGrantCompanionsRequest,
  parseMuxServerFrame,
  parsePlacement,
  parsePlacementsResponse,
  parseRenameRootRequest,
  parseRootInfo,
  parseRootsResponse,
  parseSplitRootRequest,
} from '../src/sync/rootsContract';
import { scripted } from './helpers';
import type { Parsed } from '../src/client/contract';

const EXAMPLES = join(__dirname, '../../../contracts/examples/sync');
const ROOT_EXAMPLES = join(EXAMPLES, 'roots');
const FEED_V2_EXAMPLES = join(EXAMPLES, 'feed-v2');

const ROOT_VALIDATORS: Record<string, (value: unknown) => boolean> = {
  CreateRootRequest: (value) => parseCreateRootRequest(value).ok,
  GrantCompanionsRequest: (value) => parseGrantCompanionsRequest(value).ok,
  Placement: (value) => parsePlacement(value).ok,
  PlacementsResponse: (value) => parsePlacementsResponse(value).ok,
  RenameRootRequest: (value) => parseRenameRootRequest(value).ok,
  RootInfo: (value) => parseRootInfo(value).ok,
  RootsResponse: (value) => parseRootsResponse(value).ok,
  SplitRootRequest: (value) => parseSplitRootRequest(value).ok,
};

const FEED_V2_VALIDATORS: Record<string, (value: unknown) => boolean> = {
  AccountFeedEvent: (value) => parseAccountFeedEvent(value).ok,
  AccountFeedPage: (value) => parseAccountFeedPage(value).ok,
  MuxServerFrame: (value) => parseMuxServerFrame(value) !== null,
};

it('requires ordered file content but accepts contentless 2A nodes', () => {
  const node = { id: 'a'.repeat(32), parent_id: null, name: 'asset.bin', kind: 'file', revision: 1, text_sha256: null };
  expect(parseNodeView(node).ok).toBe(true);
  const content = { version_id: 'b'.repeat(32), sha256: 'c'.repeat(64), size: 1 };
  expect(parseNodeView({ ...node, content }).ok).toBe(false);
  expect(parseNodeView({ ...node, content: { ...content, seq: 2 } }).ok).toBe(true);
  expect(parseNodeView({ ...node, content: { ...content, seq: 0 } }).ok).toBe(false);
});

it('parses incoming uploads and optional content thumbnail flags', () => {
  const node = {
    id: 'a'.repeat(32),
    parent_id: null,
    name: 'asset.bin',
    kind: 'file',
    revision: 1,
    text_sha256: null,
    content: null,
    incoming: {
      sha256: 'b'.repeat(64),
      size: 100,
      received: 25,
      device_name: 'Android phone',
      thumbnail: true,
    },
  };
  expect(parseNodeView(node)).toEqual({ ok: true, value: { ...node, mount: null } });
  expect(parseNodeView({
    ...node,
    incoming: null,
    content: {
      version_id: 'c'.repeat(32),
      sha256: 'd'.repeat(64),
      size: 100,
      seq: 2,
      thumbnail: false,
    },
  })).toEqual({
    ok: true,
    value: {
      ...node,
      incoming: null,
      mount: null,
      content: {
        version_id: 'c'.repeat(32),
        sha256: 'd'.repeat(64),
        size: 100,
        seq: 2,
        thumbnail: false,
      },
    },
  });
});

it.each([
  {},
  { sha256: 'b'.repeat(64), size: 100, received: -1, device_name: null, thumbnail: false },
  { sha256: 'b'.repeat(64), size: 100, received: 25, device_name: 7, thumbnail: false },
  { sha256: 'b'.repeat(64), size: 100, received: 25, device_name: null, thumbnail: 'yes' },
])('rejects a present malformed incoming upload: %j', (incoming) => {
  expect(parseNodeView({
    id: 'a'.repeat(32),
    parent_id: null,
    name: 'asset.bin',
    kind: 'file',
    revision: 1,
    text_sha256: null,
    content: null,
    incoming,
  }).ok).toBe(false);
});

it('rejects a malformed optional content thumbnail flag', () => {
  expect(parseNodeView({
    id: 'a'.repeat(32),
    parent_id: null,
    name: 'asset.bin',
    kind: 'file',
    revision: 1,
    text_sha256: null,
    content: {
      version_id: 'c'.repeat(32),
      sha256: 'd'.repeat(64),
      size: 100,
      seq: 2,
      thumbnail: 'yes',
    },
  }).ok).toBe(false);
});

it('requires a 32 hex upload intent', () => {
  const request = { node_id: 'a'.repeat(32), sha256: 'c'.repeat(64), size: 1, base_version_id: null };
  expect(parseStartUploadRequest(request).ok).toBe(false);
  expect(parseStartUploadRequest({ ...request, intent_id: 'b'.repeat(32) }).ok).toBe(true);
  expect(parseStartUploadRequest({ ...request, intent_id: 'bad' }).ok).toBe(false);
});

it('defaults an older server VaultInfo owner name without weakening malformed-field checks', () => {
  expect(parseVaultInfo({ id: '1'.repeat(32), name: 'Personal', role: 'owner' })).toEqual({
    ok: true,
    value: { id: '1'.repeat(32), name: 'Personal', role: 'owner', ownerName: '' },
  });
  expect(parseVaultInfo({
    id: '1'.repeat(32), name: 'Personal', role: 'owner', owner_name: null,
  }).ok).toBe(false);
});


const VALIDATORS: Record<string, (value: unknown) => Parsed<unknown>> = {
  AcceptInvitationResponse: parseAcceptInvitationResponse,
  ApplyOpsRequest: parseApplyOpsRequest,
  ApplyOpsResponse: parseApplyOpsResponse,
  CommitResponse: parseCommitResponse,
  CreateVaultRequest: parseCreateVaultRequest,
  CreateVaultResponse: parseCreateVaultResponse,
  EmptyTrashRequest: parseEmptyTrashRequest,
  EmptyTrashResponse: parseEmptyTrashResponse,
  FeedEvent: parseFeedEvent,
  FeedPage: parseFeedPage,
  FileVersionsResponse: parseFileVersionsResponse,
  Invitation: parseInvitation,
  InvitationsResponse: parseInvitationsResponse,
  InviteRequest: parseInviteRequest,
  InviteResponse: parseInviteResponse,
  NodeView: parseNodeView,
  OpResult: parseOpResult,
  PassesRequest: parsePassesRequest,
  PassesResponse: parsePassesResponse,
  PassGrant: parsePassGrant,
  PendingInvitation: parsePendingInvitation,
  PeopleView: parsePeopleView,
  Person: parsePerson,
  PieceResponse: parsePieceResponse,
  RestoreFileResponse: parseRestoreFileResponse,
  RestoreVersionRequest: parseRestoreVersionRequest,
  RestoreVersionResponse: parseRestoreVersionResponse,
  StartUploadRequest: parseStartUploadRequest,
  StartUploadResponse: parseStartUploadResponse,
  SetRoleRequest: parseSetRoleRequest,
  StorageInfo: parseStorageInfo,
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

describe.each([
  ['root', ROOT_EXAMPLES, ROOT_VALIDATORS],
  ['feed v2', FEED_V2_EXAMPLES, FEED_V2_VALIDATORS],
] as const)('shared %s contract fixtures (also validated by the backend)', (_name, directory, validators) => {
  const valid = fixtures(directory);
  const invalid = fixtures(join(directory, 'invalid'));

  it('covers every parser with valid and invalid fixtures', () => {
    const schemas = (list: typeof valid) => new Set(list.map(([file]) => file.split('--')[0]!));
    expect(schemas(valid)).toEqual(new Set(Object.keys(validators)));
    expect(schemas(invalid)).toEqual(new Set(Object.keys(validators)));
  });

  it.each(valid)('accepts %s', (file, body) => {
    expect(validators[file.split('--')[0]!]!(body)).toBe(true);
  });

  it.each(invalid)('rejects invalid/%s', (file, body) => {
    expect(validators[file.split('--')[0]!]!(body)).toBe(false);
  });
});

it('parses mux frames without throwing and ignores unknown or incomplete frames', () => {
  const rootId = '1'.repeat(32);
  expect(parseMuxServerFrame(JSON.stringify({ type: 'seq', root_id: rootId, seq: 9 }))).toEqual({
    type: 'seq', rootId, seq: 9,
  });
  expect(parseMuxServerFrame({ type: 'future', seq: 9 })).toBeNull();
  expect(parseMuxServerFrame({ type: 'seq', seq: 9 })).toBeNull();
  expect(parseMuxServerFrame('{')).toBeNull();
  expect(() => parseMuxServerFrame(Symbol('frame'))).not.toThrow();
});

it('serializes mux subscriptions and pins the public and revision subprotocols', () => {
  const rootId = '1'.repeat(32);
  expect(JSON.parse(muxSubscribe(rootId))).toEqual({ type: 'subscribe', root_id: rootId });
  expect(JSON.parse(muxUnsubscribe(rootId))).toEqual({ type: 'unsubscribe', root_id: rootId });
  expect(MUX_FEED_SUBPROTOCOL).toBe('akashic.feed.v2');
  expect(CLIENT_REVISION_SUBPROTOCOL).toBe('akashic.client-revision.7');
});

it('defaults omitted root ancestry and normalizes visible nesting', () => {
  const root = {
    id: '1'.repeat(32), name: 'Research', kind: 'folder', role: 'owner', owner_name: 'Alex',
  };
  expect(parseRootInfo(root)).toEqual({
    ok: true,
    value: {
      id: '1'.repeat(32),
      name: 'Research',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Alex',
      parent: null,
      leadRootId: null,
    },
  });
  expect(parseRootInfo({
    ...root,
    parent: { root_id: '2'.repeat(32), mount_node_id: '3'.repeat(32) },
    lead_root_id: '4'.repeat(32),
  })).toMatchObject({
    ok: true,
    value: {
      parent: { rootId: '2'.repeat(32), mountNodeId: '3'.repeat(32) },
      leadRootId: '4'.repeat(32),
    },
  });
});

describe('shared sync contract fixtures (also validated by the backend)', () => {
  const valid = fixtures(EXAMPLES);
  const invalid = fixtures(join(EXAMPLES, 'invalid'));

  it('covers every valid sync schema and has a validator for every invalid fixture', () => {
    const schemas = (list: typeof valid) => new Set(list.map(([file]) => file.split('--')[0]!));
    expect(schemas(valid)).toEqual(new Set(Object.keys(VALIDATORS)));
    expect(new Set([
      ...schemas(invalid),
      'CommitResponse',
      'FileVersionsResponse',
      'PieceResponse',
      'RestoreFileResponse',
      'StartUploadRequest',
      'StartUploadResponse',
      'StorageInfo',
    ])).toEqual(new Set(Object.keys(VALIDATORS)));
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

  it('accepts root.mounted with a null node once the mount has left the root', () => {
    // Served when the mount was deleted, or moved into a newer nested root, after the event was written.
    const event = JSON.parse(readFileSync(join(EXAMPLES, 'FeedEvent--root-mounted-null-node.json'), 'utf8')) as unknown;
    expect(parseFeedEvent(event)).toEqual({
      ok: true,
      value: { seq: 8, kind: 'root.mounted', node_id: '20202020202020202020202020202020', node: null },
    });
    const withMount = JSON.parse(readFileSync(join(EXAMPLES, 'FeedEvent--root-mounted.json'), 'utf8')) as unknown;
    expect(parseFeedPage({ events: [event, { ...(withMount as object), seq: 9 }], last_seq: 9, reset: false }))
      .toMatchObject({ ok: true, value: { events: [{ node: null }, { node: { mount: { kind: 'folder' } } }] } });
    const without = JSON.parse(readFileSync(join(EXAMPLES, 'invalid', 'FeedEvent--root-mounted-without-mount.json'),
      'utf8')) as { node: unknown };
    expect(without.node).not.toBeNull();
    expect(parseFeedEvent(without)).toEqual({ ok: false, reason: 'feed event: root.mounted requires a mount node' });
  });

  it('normalizes omitted content on a 2A-shaped node to null', () => {
    expect(parseNodeView({
      id: '20202020202020202020202020202020',
      parent_id: null,
      name: 'note.md',
      kind: 'note',
      revision: 1,
      text_sha256: null,
    })).toEqual({
      ok: true,
      value: {
        id: '20202020202020202020202020202020',
        parent_id: null,
        name: 'note.md',
        kind: 'note',
        revision: 1,
        text_sha256: null,
        content: null,
        mount: null,
      },
    });
  });

  it('normalizes mounts, moved results, inheritance and invitation companions', () => {
    expect(parseNodeView({
      id: '2'.repeat(32),
      parent_id: null,
      name: 'Shared folder',
      kind: 'folder',
      revision: 1,
      text_sha256: null,
      content: null,
      mount: { root_id: '1'.repeat(32), kind: 'folder' },
    })).toMatchObject({
      ok: true,
      value: { mount: { rootId: '1'.repeat(32), kind: 'folder' } },
    });
    expect(parseOpResult({
      op_id: '3'.repeat(32), status: 'moved', node: null, root_id: '1'.repeat(32),
    })).toEqual({
      ok: true,
      value: { op_id: '3'.repeat(32), status: 'moved', node: null, rootId: '1'.repeat(32) },
    });
    expect(parsePerson({
      user_id: '2'.repeat(32), display_name: 'Sam', role: 'editor', email: null,
    })).toMatchObject({ ok: true, value: { inherited: false, inheritedRole: null } });
    const sam = { user_id: '2'.repeat(32), display_name: 'Sam', role: 'editor', email: null, inherited: false };
    expect(parsePerson({ ...sam, inherited_role: 'viewer' })).toMatchObject({ ok: true, value: { inheritedRole: 'viewer' } });
    expect(parsePerson({ ...sam, inherited_role: null })).toMatchObject({ ok: true, value: { inheritedRole: null } });
    expect(parsePerson({ ...sam, inherited_role: 'owner' }).ok).toBe(false);
    expect(parseInvitation({
      id: '3'.repeat(32),
      vault_id: '1'.repeat(32),
      vault_name: 'Reading.md',
      from_name: 'Alex',
      role: 'editor',
      created_at: '2026-12-05T00:00:00Z',
      companions: [{ root_id: '2'.repeat(32), name: 'photo.png', kind: 'file' }],
    })).toMatchObject({
      ok: true,
      value: { companions: [{ rootId: '2'.repeat(32), name: 'photo.png', kind: 'file' }] },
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

const vaultId = '10101010101010101010101010101010';
const nodeId = '20202020202020202020202020202020';
const uploadId = '30303030303030303030303030303030';
const versionId = '40404040404040404040404040404040';
const fileSha256 = 'a'.repeat(64);
const pieceSha256 = 'b'.repeat(64);
const fileNode = {
  id: nodeId,
  parent_id: null,
  name: 'photo.png',
  kind: 'file',
  revision: 2,
  text_sha256: null,
  content: { version_id: versionId, sha256: fileSha256, size: 3, seq: 1 },
  mount: null,
};
const commitResponse = { node: fileNode, version_id: versionId, replaced: null };

describe('thumbnailType', () => {
  it.each([
    [Uint8Array.from([0xff, 0xd8, 0xff, 0x00]), 'image/jpeg'],
    [new TextEncoder().encode('RIFF\x04\x00\x00\x00WEBP'), 'image/webp'],
    [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), null],
    [Uint8Array.from([0xff, 0xd8]), null],
    [new TextEncoder().encode('RIFFshort'), null],
  ] as const)('sniffs supported thumbnail magic bytes', (data, expected) => {
    expect(thumbnailType(data)).toBe(expected);
  });
});

describe('SyncApi', () => {
  beforeAll(() => {
    vi.stubGlobal('window', { setTimeout, clearTimeout });
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('cancels an upload with an authenticated DELETE and accepts 204', async () => {
    const transport = vi.fn(async (): Promise<HttpResponse> => ({ status: 204, headers: {}, text: '' }));
    const api = new SyncApi(transport, authSource(), 'https://service.test/base', 1000);
    await expect(api.cancelUpload('a'.repeat(32))).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({
      method: 'DELETE', url: `https://service.test/base/v2/uploads/${'a'.repeat(32)}`,
      headers: expect.objectContaining({
        Authorization: 'Bearer access-token-1',
        'X-Akashic-Client-Revision': '7',
      }),
    }));
  });

  it('cancels an upload intent with an authenticated DELETE and accepts 204', async () => {
    const transport = vi.fn(async (): Promise<HttpResponse> => ({ status: 204, headers: {}, text: '' }));
    const api = new SyncApi(transport, authSource(), 'https://service.test/base', 1000);
    await expect(api.cancelUploadIntent('a'.repeat(32))).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({
      method: 'DELETE', url: `https://service.test/base/v2/upload-intents/${'a'.repeat(32)}`,
      headers: expect.objectContaining({
        Authorization: 'Bearer access-token-1',
        'X-Akashic-Client-Revision': '7',
      }),
    }));
  });

  it('sends root, placement and account-feed routes with revision 7', async () => {
    const rootId = '1'.repeat(32);
    const root = {
      id: rootId, name: 'Research', kind: 'folder', role: 'owner', owner_name: 'Alex',
    };
    const rootReplies = [
      response(200, { roots: [root] }),
      response(201, root),
      response(200, { ...root, name: 'Renamed' }),
      { status: 204, headers: {}, text: '' },
      { status: 204, headers: {}, text: '' },
    ];
    const placementReplies = [
      response(200, { placements: [{ root_id: rootId, path: '' }] }),
      { status: 204, headers: {}, text: '' },
      { status: 204, headers: {}, text: '' },
    ];
    const { transport, calls } = scripted({
      'GET /v2/roots': () => rootReplies.shift()!,
      'POST /v2/roots': () => rootReplies.shift()!,
      [`PATCH /v2/roots/${rootId}`]: () => rootReplies.shift()!,
      [`POST /v2/roots/${rootId}/trash`]: () => rootReplies.shift()!,
      [`POST /v2/roots/${rootId}/restore`]: () => rootReplies.shift()!,
      'GET /v2/roots/trash': () => response(200, { roots: [root] }),
      'GET /v2/placements': () => placementReplies.shift()!,
      [`PUT /v2/placements/${rootId}`]: () => placementReplies.shift()!,
      [`DELETE /v2/placements/${rootId}`]: () => placementReplies.shift()!,
      'GET /v2/account/feed': () => response(200, { events: [], cursor: 9, reset: false }),
    });
    const api = new SyncApi(transport, authSource(), 'https://service.test', 1_000);

    await expect(api.listRoots()).resolves.toEqual([{
      id: rootId, name: 'Research', kind: 'folder', role: 'owner', ownerName: 'Alex',
      parent: null, leadRootId: null,
    }]);
    await expect(api.createRoot(rootId, 'Research', 'folder')).resolves.toMatchObject({ id: rootId });
    await expect(api.renameRoot(rootId, 'Renamed')).resolves.toMatchObject({ name: 'Renamed' });
    await expect(api.trashRoot(rootId)).resolves.toBeUndefined();
    await expect(api.restoreRoot(rootId)).resolves.toBeUndefined();
    await expect(api.listRootTrash()).resolves.toHaveLength(1);
    await expect(api.listPlacements()).resolves.toEqual([{ rootId, path: '' }]);
    await expect(api.putPlacement(rootId, '')).resolves.toBeUndefined();
    await expect(api.deletePlacement(rootId)).resolves.toBeUndefined();
    await expect(api.getAccountFeed(7)).resolves.toEqual({ events: [], cursor: 9, reset: false });

    expect(calls.map(({ method, url, body }) => [method, new URL(url).pathname + new URL(url).search, body]))
      .toEqual([
        ['GET', '/v2/roots', undefined],
        ['POST', '/v2/roots', JSON.stringify({ id: rootId, name: 'Research', kind: 'folder' })],
        ['PATCH', `/v2/roots/${rootId}`, JSON.stringify({ name: 'Renamed' })],
        ['POST', `/v2/roots/${rootId}/trash`, undefined],
        ['POST', `/v2/roots/${rootId}/restore`, undefined],
        ['GET', '/v2/roots/trash', undefined],
        ['GET', '/v2/placements', undefined],
        ['PUT', `/v2/placements/${rootId}`, JSON.stringify({ path: '' })],
        ['DELETE', `/v2/placements/${rootId}`, undefined],
        ['GET', '/v2/account/feed?after=7', undefined],
      ]);
    for (const call of calls) {
      expect(call.headers[CLIENT_REVISION_HEADER]).toBe(String(CLIENT_REVISION));
    }
  });

  it('sends split and companion calls with revision 7 and exact wire bodies', async () => {
    const rootId = '1'.repeat(32);
    const nodeId = '2'.repeat(32);
    const newRootId = '3'.repeat(32);
    const intentId = '4'.repeat(32);
    const companionId = '5'.repeat(32);
    const requests: Parameters<HttpTransport>[0][] = [];
    const nestedRoot = {
      id: newRootId,
      name: 'Shared folder',
      kind: 'folder',
      role: 'owner',
      owner_name: 'Alex',
      parent: { root_id: rootId, mount_node_id: nodeId },
      lead_root_id: null,
    };
    const replies: HttpResponse[] = [response(200, nestedRoot), { status: 204, headers: {}, text: '' }];
    const api = new SyncApi(async (request) => {
      requests.push(request);
      return replies.shift()!;
    }, authSource(), 'https://service.test/base', 1_000);

    await expect(api.splitRoot(rootId, nodeId, newRootId, intentId)).resolves.toMatchObject({
      id: newRootId,
      parent: { rootId, mountNodeId: nodeId },
    });
    await expect(api.grantCompanions(rootId, [companionId])).resolves.toBeUndefined();

    expect(requests.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', `https://service.test/base/v2/roots/${rootId}/split`, JSON.stringify({
        node_id: nodeId,
        new_root_id: newRootId,
        intent_id: intentId,
      })],
      ['POST', `https://service.test/base/v2/roots/${rootId}/companions`, JSON.stringify({
        root_ids: [companionId],
      })],
    ]);
    for (const request of requests) {
      expect(request.headers[CLIENT_REVISION_HEADER]).toBe('7');
    }
  });

  it('exposes update_required as a distinguishable SyncApiError code', async () => {
    const api = new SyncApi(async () => response(426, {
      error: { code: 'update_required', message: 'upgrade', request_id: 'req_1' },
    }), authSource(), 'https://service.test', 1_000);

    const error = await api.getTree(vaultId).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SyncApiError);
    expect(error).toMatchObject({ code: 'update_required' });
  });

  it('lists shared vaults only when asked and sends every sharing route exactly', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const person = {
      user_id: '2'.repeat(32), display_name: 'Sam', role: 'editor', email: 'sam@example.com', inherited: true,
    };
    const invitation = {
      id: '3'.repeat(32), vault_id: vaultId, vault_name: 'Personal', from_name: 'Alex',
      role: 'editor', created_at: '2026-12-05T00:00:00Z', companions: [{
        root_id: '4'.repeat(32), name: 'photo.png', kind: 'file',
      }],
    };
    const vault = { id: vaultId, name: 'Personal', role: 'editor', owner_name: 'Alex' };
    const replies: HttpResponse[] = [
      response(200, { vaults: [] }),
      response(200, { vaults: [vault] }),
      response(200, { people: [person], invitations: null }),
      response(202, {}),
      { status: 204, headers: {}, text: '' },
      response(200, person),
      { status: 204, headers: {}, text: '' },
      { status: 204, headers: {}, text: '' },
      response(200, { invitations: [invitation] }),
      response(200, { vault }),
      { status: 204, headers: {}, text: '' },
    ];
    const api = new SyncApi(async (request) => {
      requests.push(request);
      return replies.shift()!;
    }, authSource(), 'https://service.test/base', 1_000);

    await expect(api.listVaults({ includeShared: false })).resolves.toEqual({ vaults: [] });
    await expect(api.listVaults({ includeShared: true })).resolves.toEqual({
      vaults: [{ id: vaultId, name: 'Personal', role: 'editor', ownerName: 'Alex' }],
    });
    await expect(api.people(vaultId)).resolves.toEqual({
      people: [{
        userId: '2'.repeat(32), displayName: 'Sam', role: 'editor', email: 'sam@example.com', inherited: true, inheritedRole: null,
      }],
      invitations: null,
    });
    await expect(api.invite(vaultId, 'sam@example.com', 'editor', ['4'.repeat(32)])).resolves.toEqual({});
    await expect(api.withdrawInvitation(vaultId, '3'.repeat(32))).resolves.toBeUndefined();
    await expect(api.setRole(vaultId, '2'.repeat(32), 'manager')).resolves.toMatchObject({ role: 'editor' });
    await expect(api.removePerson(vaultId, '2'.repeat(32))).resolves.toBeUndefined();
    await expect(api.leave(vaultId)).resolves.toBeUndefined();
    await expect(api.myInvitations()).resolves.toEqual({
      invitations: [{
        id: '3'.repeat(32), vaultId, vaultName: 'Personal', fromName: 'Alex', role: 'editor',
        createdAt: '2026-12-05T00:00:00Z',
        companions: [{ rootId: '4'.repeat(32), name: 'photo.png', kind: 'file' }],
      }],
    });
    await expect(api.acceptInvitation('3'.repeat(32))).resolves.toEqual({
      vault: { id: vaultId, name: 'Personal', role: 'editor', ownerName: 'Alex' },
    });
    await expect(api.declineInvitation('3'.repeat(32))).resolves.toBeUndefined();

    expect(requests.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://service.test/base/v2/vaults', undefined],
      ['GET', 'https://service.test/base/v2/vaults?include=shared', undefined],
      ['GET', `https://service.test/base/v2/vaults/${vaultId}/people`, undefined],
      ['POST', `https://service.test/base/v2/vaults/${vaultId}/invitations`,
        JSON.stringify({ email: 'sam@example.com', role: 'editor', with_roots: ['4'.repeat(32)] })],
      ['DELETE', `https://service.test/base/v2/vaults/${vaultId}/invitations/${'3'.repeat(32)}`, undefined],
      ['PUT', `https://service.test/base/v2/vaults/${vaultId}/people/${'2'.repeat(32)}`,
        JSON.stringify({ role: 'manager' })],
      ['DELETE', `https://service.test/base/v2/vaults/${vaultId}/people/${'2'.repeat(32)}`, undefined],
      ['POST', `https://service.test/base/v2/vaults/${vaultId}/leave`, undefined],
      ['GET', 'https://service.test/base/v2/invitations', undefined],
      ['POST', `https://service.test/base/v2/invitations/${'3'.repeat(32)}/accept`, undefined],
      ['POST', `https://service.test/base/v2/invitations/${'3'.repeat(32)}/decline`, undefined],
    ]);
  });

  it.each(['getAccessToken', 'onUnauthorized'] as const)(
    "a token refresh cannot release a retired generation's request (%s)", async (method) => {
      const auth = authSource();
      const token = deferred<string>();
      const waiting = deferred<void>();
      let retired = false;
      const guard = {
        verify: async () => undefined,
        check: () => { if (retired) throw new Error('retired'); },
      };
      const transport = vi.fn(async () => response(401, {}));
      const api = new SyncApi(transport, auth, 'https://service.test', 1_000);
      const data = new Uint8Array([1, 2, 3]);
      const calls = [
        () => api.applyOps(vaultId, [], guard),
        () => api.issuePasses([nodeId], guard),
        () => api.startUpload(vaultId, { intent_id: uploadId, node_id: nodeId, sha256: fileSha256,
          size: 3, base_version_id: null }, guard),
        () => api.putPiece(uploadId, 0, data, pieceSha256, guard),
        () => api.commitUpload(uploadId, guard),
        () => api.cancelUpload(uploadId, guard),
        () => api.cancelUploadIntent(uploadId, guard),
        () => api.putContentThumbnail(nodeId, fileSha256, data, 'image/jpeg', guard),
        () => api.putVersionThumbnail(nodeId, versionId, data, 'image/jpeg', guard),
      ];
      let count = 0;
      auth[method].mockImplementation(() => {
        if (++count === calls.length) waiting.resolve();
        return token.promise;
      });
      const requests = Promise.allSettled(calls.map((call) => call()));
      await waiting.promise;
      retired = true;
      token.resolve('refreshed');
      const results = await requests;
      expect(transport).toHaveBeenCalledTimes(method === 'getAccessToken' ? 0 : calls.length);
      for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: new Error('retired') });
    });

  it.each(['getAccessToken', 'onUnauthorized'] as const)('stops if the sign-in changes during %s', async (method) => {
    const auth = { ...authSource(), accountGeneration: 1 };
    auth[method].mockImplementationOnce(async () => {
      auth.accountGeneration++;
      return 'next-account';
    });
    const transport = vi.fn(async () => response(401, {}));
    const api = new SyncApi(transport, auth, 'https://service.test', 1_000);
    await expect(api.grantCompanions(vaultId, [nodeId])).rejects.toMatchObject({ kind: 'auth' });
    expect(transport).toHaveBeenCalledTimes(method === 'getAccessToken' ? 0 : 1);
  });

  it('reports a network failure during forced refresh as transient', async () => {
    const auth = authSource();
    auth.onUnauthorized.mockRejectedValueOnce(new NetworkError('offline'));
    const transport = vi.fn(async () => response(401, {}));
    const api = new SyncApi(transport, auth, 'https://service.test', 1_000);
    await expect(api.people(vaultId)).rejects.toMatchObject({ kind: 'network' });
    expect(transport).toHaveBeenCalledOnce();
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

  it('sends every sync route with the API version, client revision and typed JSON body', async () => {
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
      expect(request.headers['X-Akashic-Client-Revision']).toBe('7');
      expect(request.headers.Accept).toBe('application/json');
      if (request.body !== undefined) expect(request.headers['Content-Type']).toBe('application/json');
    }
  });

  it('sends upload and download calls with their exact wire method, path, headers and body', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const downloadBytes = Uint8Array.from([9, 8, 7]);
    const replies: HttpResponse[] = [
      response(200, { status: 'open', upload_id: uploadId, piece_bytes: 4_194_304, missing: [0], result: null }),
      response(200, { missing: [] }),
      response(200, commitResponse),
      {
        status: 206,
        headers: { 'content-type': 'application/octet-stream' },
        text: '',
        bytes: downloadBytes.buffer,
      },
    ];
    const transport: HttpTransport = async (request) => {
      requests.push(request);
      return replies.shift()!;
    };
    const api = new SyncApi(transport, authSource(), 'https://service.test/base', 1_000, 60_000);
    const uploadRequest = { intent_id: 'a'.repeat(32), node_id: nodeId, sha256: fileSha256, size: 3, base_version_id: null };
    const pieceSource = Uint8Array.from([99, 1, 2, 3, 88]);
    const piece = pieceSource.subarray(1, 4);

    await expect(api.startUpload(vaultId, uploadRequest)).resolves.toMatchObject({ upload_id: uploadId });
    await expect(api.putPiece(uploadId, 0, piece, pieceSha256)).resolves.toEqual({ missing: [] });
    await expect(api.commitUpload(uploadId)).resolves.toEqual(commitResponse);
    await expect(api.downloadRange(nodeId, versionId, 4, 6)).resolves.toEqual(downloadBytes);

    expect(requests[0]).toEqual({
      url: `https://service.test/base/v2/vaults/${vaultId}/uploads`,
      method: 'POST',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/json',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(uploadRequest),
    });
    expect(requests[1]).toEqual({
      url: `https://service.test/base/v2/uploads/${uploadId}/pieces/0`,
      method: 'PUT',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/json',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
        'Content-Type': 'application/octet-stream',
        'X-Piece-Sha256': pieceSha256,
      },
      body: expect.any(ArrayBuffer),
    });
    expect(new Uint8Array(requests[1]!.body as ArrayBuffer)).toEqual(Uint8Array.from([1, 2, 3]));
    expect(requests[2]).toEqual({
      url: `https://service.test/base/v2/uploads/${uploadId}/commit`,
      method: 'POST',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/json',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(requests[3]).toEqual({
      url: `https://service.test/base/v2/files/${nodeId}/content?version_id=${versionId}`,
      method: 'GET',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/octet-stream',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
        Range: 'bytes=4-6',
      },
      responseType: 'bytes',
    });
  });

  it('puts and gets content thumbnails by sha256 and maps 404 to null', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const thumbnail = Uint8Array.from([0xff, 0xd8, 0xff, 0x01]);
    const replies: HttpResponse[] = [
      { status: 200, headers: {}, text: '' },
      { status: 200, headers: {}, text: '', bytes: thumbnail.buffer },
      response(404, { error: { code: 'not_found', message: 'missing', request_id: 'req_1' } }),
    ];
    const api = new SyncApi(async (request) => {
      requests.push(request);
      return replies.shift()!;
    }, authSource(), 'https://service.test/base', 1_000);
    const source = Uint8Array.from([0, ...thumbnail, 0]);

    await expect(api.putContentThumbnail(nodeId, fileSha256, source.subarray(1, 5), 'image/jpeg'))
      .resolves.toBeUndefined();
    await expect(api.getContentThumbnail(nodeId, fileSha256)).resolves.toEqual(thumbnail);
    await expect(api.getContentThumbnail(nodeId, 'e'.repeat(64))).resolves.toBeNull();

    expect(requests[0]).toEqual({
      url: `https://service.test/base/v2/files/${nodeId}/thumbnails/${fileSha256}`,
      method: 'PUT',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/json',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
        'Content-Type': 'image/jpeg',
      },
      body: expect.any(ArrayBuffer),
    });
    expect(new Uint8Array(requests[0]!.body as ArrayBuffer)).toEqual(thumbnail);
    expect(requests[1]).toEqual({
      url: `https://service.test/base/v2/files/${nodeId}/thumbnails/${fileSha256}`,
      method: 'GET',
      headers: {
        Authorization: 'Bearer access-token-1',
        Accept: 'application/octet-stream',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
      },
      responseType: 'bytes',
    });
    expect(requests[2]?.url).toBe(
      `https://service.test/base/v2/files/${nodeId}/thumbnails/${'e'.repeat(64)}`,
    );
  });

  it('uses the transfer deadline for piece, commit and range calls', async () => {
    const replies: HttpResponse[] = [
      response(200, { missing: [] }),
      response(200, commitResponse),
      { status: 206, headers: {}, text: '', bytes: new ArrayBuffer(0) },
    ];
    const api = new SyncApi(async () => replies.shift()!, authSource(), 'https://service.test', 111, 22_222);
    const timeout = vi.spyOn(window, 'setTimeout');

    await api.putPiece(uploadId, 0, Uint8Array.from([1]), pieceSha256);
    await api.commitUpload(uploadId);
    await api.downloadRange(nodeId, versionId, 0, 0);

    expect(timeout.mock.calls.map((call) => call[1])).toEqual([22_222, 22_222, 22_222]);
    timeout.mockRestore();
  });

  it('sends storage and file-version metadata calls on their exact routes', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const replies = [
      response(200, {
        used_bytes: 3,
        quota_bytes: 100,
        max_file_bytes: 268_435_456,
        piece_bytes: 4_194_304,
        mobile_download_bytes: 20_971_520,
      }),
      response(200, { versions: [] }),
      response(200, { node: fileNode }),
    ];
    const api = new SyncApi(async (request) => {
      requests.push(request);
      return replies.shift()!;
    }, authSource(), 'https://service.test/base', 1_000);

    await api.storage();
    await api.listFileVersions(nodeId);
    await api.restoreFileVersion(nodeId, versionId);

    expect(requests.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://service.test/base/v2/storage', undefined],
      ['GET', `https://service.test/base/v2/files/${nodeId}/versions`, undefined],
      ['POST', `https://service.test/base/v2/files/${nodeId}/versions/${versionId}/restore`, '{}'],
    ]);
    for (const request of requests) {
      expect(request.headers).toMatchObject({
        Authorization: 'Bearer access-token-1',
        Accept: 'application/json',
        'X-Knowledge-Api-Version': '2',
        'X-Akashic-Client-Revision': '7',
      });
    }
    expect(requests[2]?.headers['Content-Type']).toBe('application/json');
  });

  it('maps quota and size error codes to typed details before generic status handling', async () => {
    const quotaApi = new SyncApi(async () => response(409, {
      error: {
        code: 'quota_exceeded',
        message: 'secret server wording',
        request_id: 'req_1',
        used_bytes: 90,
        quota_bytes: 100,
        owner: 'you',
      },
    }), authSource(), 'https://service.test', 1_000);
    const sizeApi = new SyncApi(async () => response(413, {
      error: {
        code: 'file_too_large',
        message: 'secret server wording',
        request_id: 'req_2',
        max_file_bytes: 268_435_456,
      },
    }), authSource(), 'https://service.test', 1_000);

    await expect(quotaApi.startUpload(vaultId, {
      node_id: nodeId,
      intent_id: 'a'.repeat(32),
      sha256: fileSha256,
      size: 3,
      base_version_id: null,
    })).rejects.toMatchObject({
      kind: 'quota_exceeded',
      details: { usedBytes: 90, quotaBytes: 100, owner: 'you' },
    });
    await expect(sizeApi.startUpload(vaultId, {
      node_id: nodeId,
      intent_id: 'a'.repeat(32),
      sha256: fileSha256,
      size: 3,
      base_version_id: null,
    })).rejects.toMatchObject({
      kind: 'file_too_large',
      details: { maxFileBytes: 268_435_456 },
    });
  });

  it('maps upload mismatch by code and other HTTP 409 responses to conflict', async () => {
    const mismatch = new SyncApi(async () => response(422, {
      error: { code: 'upload_mismatch', message: 'mismatch', request_id: 'req_1' },
    }), authSource(), 'https://service.test', 1_000);
    const conflict = new SyncApi(async () => response(409, {
      error: { code: 'too_many_uploads', message: 'busy', request_id: 'req_2' },
    }), authSource(), 'https://service.test', 1_000);

    await expect(mismatch.commitUpload(uploadId)).rejects.toMatchObject({ kind: 'upload_mismatch' });
    await expect(conflict.commitUpload(uploadId)).rejects.toMatchObject({ kind: 'conflict' });
  });

  it.each([
    'split_busy',
    'too_deep',
    'role_inherited',
  ] as const)('maps the %s conflict code without exposing server wording', async (code) => {
    const api = new SyncApi(async () => response(409, {
      error: { code, message: 'secret server wording', request_id: 'req_1' },
    }), authSource(), 'https://service.test', 1_000);

    const request = code === 'role_inherited'
      ? api.setRole(vaultId, '2'.repeat(32), 'viewer')
      : api.splitRoot(vaultId, nodeId, '3'.repeat(32), '4'.repeat(32));
    const error = await request.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: code, code });
    expect((error as Error).message).not.toContain('secret server wording');
  });

  it('maps update_required from both new root mutation calls', async () => {
    const requests: Parameters<HttpTransport>[0][] = [];
    const api = new SyncApi(async (request) => {
      requests.push(request);
      return response(426, {
        error: { code: 'update_required', message: 'upgrade', request_id: 'req_1' },
      });
    }, authSource(), 'https://service.test', 1_000);

    await expect(api.splitRoot(vaultId, nodeId, '3'.repeat(32), '4'.repeat(32)))
      .rejects.toMatchObject({ kind: 'update_required' });
    await expect(api.grantCompanions(vaultId, ['5'.repeat(32)]))
      .rejects.toMatchObject({ kind: 'update_required' });
    expect(requests.map(({ url }) => new URL(url).pathname)).toEqual([
      `/v2/roots/${vaultId}/split`,
      `/v2/roots/${vaultId}/companions`,
    ]);
    expect(requests.every(({ headers }) => headers[CLIENT_REVISION_HEADER] === '7')).toBe(true);
  });

  it('maps moved upload errors only with a valid destination root id', async () => {
    const valid = new SyncApi(async () => response(409, {
      error: {
        code: 'moved',
        message: 'secret server wording',
        request_id: 'req_1',
        root_id: '5'.repeat(32),
      },
    }), authSource(), 'https://service.test', 1_000);
    const missing = new SyncApi(async () => response(409, {
      error: { code: 'moved', message: 'moved', request_id: 'req_2' },
    }), authSource(), 'https://service.test', 1_000);
    const malformed = new SyncApi(async () => response(409, {
      error: { code: 'moved', message: 'moved', request_id: 'req_3', root_id: 'not-a-root-id' },
    }), authSource(), 'https://service.test', 1_000);
    const request = {
      node_id: nodeId,
      intent_id: 'a'.repeat(32),
      sha256: fileSha256,
      size: 3,
      base_version_id: null,
    };

    await expect(valid.startUpload(vaultId, request)).rejects.toMatchObject({
      kind: 'moved',
      details: { rootId: '5'.repeat(32) },
    });
    await expect(missing.startUpload(vaultId, request)).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(malformed.startUpload(vaultId, request)).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('sha256Bytes', () => {
  it('passes the caller view directly to digest, preserving its offset and length', async () => {
    const backing = new TextEncoder().encode('beforeabcafter');
    const data = backing.subarray(6, 9);
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      await expect(sha256Bytes(data)).resolves.toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
      expect(digest.mock.calls[0]![1]).toBe(data);
      expect(new TextDecoder().decode(backing)).toBe('beforeabcafter');
    } finally {
      digest.mockRestore();
    }
  });

  it('matches the SHA-256 known vector for abc', async () => {
    await expect(sha256Bytes(new TextEncoder().encode('abc'))).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
