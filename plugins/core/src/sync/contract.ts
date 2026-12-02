// Sync wire contracts mirrored from backend/src/knowledge_api/schemas.py.
// Response validators ignore unknown fields so additive API revisions remain compatible.
// Request validators reject unknown fields because the plugin builds those bodies itself.

import type { Parsed } from '../client/contract';

export type VaultRole = 'owner' | 'manager' | 'editor' | 'viewer';
export type NodeKind = 'folder' | 'note' | 'file';
export type TreeOpType = 'create' | 'rename' | 'move' | 'delete' | 'restore';
export type OpStatus = 'ok' | 'conflict' | 'name_taken' | 'invalid_name' | 'not_found' | 'invalid_parent';
export type FeedEventKind = 'node.upsert' | 'node.removed' | 'note.content';
export type PassMode = 'read' | 'edit';
export type VersionReason = 'idle' | 'interval' | 'before-restore' | 'restored';

export interface SyncInfo {
  url: string;
}

export interface VaultInfo {
  id: string;
  name: string;
  role: VaultRole;
}

export interface VaultsResponse {
  vaults: VaultInfo[];
}

export interface CreateVaultRequest {
  id: string;
  name: string;
}

export interface CreateVaultResponse {
  vault: VaultInfo;
}

export interface NodeView {
  id: string;
  parent_id: string | null;
  name: string;
  kind: NodeKind;
  revision: number;
  text_sha256: string | null;
}

export interface TreeSnapshot {
  seq: number;
  nodes: NodeView[];
}

export interface TreeOp {
  op_id: string;
  type: TreeOpType;
  node_id: string;
  parent_id?: string | null;
  name?: string | null;
  kind?: NodeKind | null;
  expected_revision?: number | null;
}

export interface ApplyOpsRequest {
  ops: TreeOp[];
}

export interface OpResult {
  op_id: string;
  status: OpStatus;
  node: NodeView | null;
}

export interface ApplyOpsResponse {
  results: OpResult[];
}

export interface FeedEvent {
  seq: number;
  kind: FeedEventKind;
  node_id: string;
  node: NodeView | null;
}

export interface FeedPage {
  events: FeedEvent[];
  last_seq: number;
  reset: boolean;
}

export interface TrashEntry {
  node_id: string;
  name: string;
  kind: NodeKind;
  original_parent_id: string | null;
  deleted_at: string;
  purge_after: string;
}

export interface TrashResponse {
  entries: TrashEntry[];
}

export type EmptyTrashRequest = Record<string, never>;

export interface EmptyTrashResponse {
  purged: number;
}

export interface PassesRequest {
  node_ids: string[];
}

export interface PassGrant {
  node_id: string;
  pass: string;
  mode: PassMode;
  expires_in: number;
}

export interface PassesResponse {
  passes: PassGrant[];
}

export interface VersionInfo {
  id: string;
  created_at: string;
  reason: VersionReason;
  size: number;
  author_display_name: string | null;
}

export interface VersionsResponse {
  versions: VersionInfo[];
}

export interface VersionTextResponse {
  text: string;
}

export type RestoreVersionRequest = Record<string, never>;

export interface RestoreVersionResponse {
  restored: true;
}

type Obj = Record<string, unknown>;
const ID = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isId = (value: unknown): value is string => isString(value) && ID.test(value);
const isSha256 = (value: unknown): value is string => isString(value) && SHA256.test(value);
const isIntAtLeast = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum;
const hasOnlyKeys = (value: Obj, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));
const isNodeKind = (value: unknown): value is NodeKind =>
  value === 'folder' || value === 'note' || value === 'file';
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function parseArray<T>(
  value: unknown,
  name: string,
  parser: (item: unknown) => Parsed<T>,
  maximum?: number,
): Parsed<T[]> {
  if (!Array.isArray(value) || (maximum !== undefined && value.length > maximum)) {
    return fail(`${name}: expected an array`);
  }
  const result: T[] = [];
  for (const item of value) {
    const parsed = parser(item);
    if (!parsed.ok) return fail(`${name}: ${parsed.reason}`);
    result.push(parsed.value);
  }
  return { ok: true, value: result };
}

export function parseSyncInfo(value: unknown): Parsed<SyncInfo> {
  if (!isObj(value) || !isString(value.url)) return fail('sync info: missing or malformed url');
  return { ok: true, value: { url: value.url } };
}

export function parseVaultInfo(value: unknown): Parsed<VaultInfo> {
  if (
    !isObj(value) || !isId(value.id) || !isString(value.name) ||
    (value.role !== 'owner' && value.role !== 'manager' && value.role !== 'editor' && value.role !== 'viewer')
  ) {
    return fail('vault: missing or malformed fields');
  }
  return { ok: true, value: { id: value.id, name: value.name, role: value.role } };
}

export function parseVaultsResponse(value: unknown): Parsed<VaultsResponse> {
  if (!isObj(value)) return fail('vaults: not an object');
  const vaults = parseArray(value.vaults, 'vaults', parseVaultInfo);
  return vaults.ok ? { ok: true, value: { vaults: vaults.value } } : vaults;
}

export function parseCreateVaultRequest(value: unknown): Parsed<CreateVaultRequest> {
  if (
    !isObj(value) || !hasOnlyKeys(value, ['id', 'name']) || !isId(value.id) || !isString(value.name)
  ) {
    return fail('create vault request: missing, extra or malformed fields');
  }
  return { ok: true, value: { id: value.id, name: value.name } };
}

export function parseCreateVaultResponse(value: unknown): Parsed<CreateVaultResponse> {
  if (!isObj(value)) return fail('create vault response: not an object');
  const vault = parseVaultInfo(value.vault);
  return vault.ok ? { ok: true, value: { vault: vault.value } } : fail(`create vault response: ${vault.reason}`);
}

export function parseNodeView(value: unknown): Parsed<NodeView> {
  if (
    !isObj(value) || !isId(value.id) ||
    (value.parent_id !== null && !isId(value.parent_id)) ||
    !isString(value.name) || !isNodeKind(value.kind) || !isIntAtLeast(value.revision, 1) ||
    (value.text_sha256 !== null && !isSha256(value.text_sha256))
  ) {
    return fail('node: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      id: value.id,
      parent_id: value.parent_id,
      name: value.name,
      kind: value.kind,
      revision: value.revision,
      text_sha256: value.text_sha256,
    },
  };
}

export function parseTreeSnapshot(value: unknown): Parsed<TreeSnapshot> {
  if (!isObj(value) || !isIntAtLeast(value.seq, 0)) return fail('tree snapshot: missing or malformed seq');
  const nodes = parseArray(value.nodes, 'tree snapshot nodes', parseNodeView);
  return nodes.ok ? { ok: true, value: { seq: value.seq, nodes: nodes.value } } : nodes;
}

export function parseTreeOp(value: unknown): Parsed<TreeOp> {
  const allowed = ['op_id', 'type', 'node_id', 'parent_id', 'name', 'kind', 'expected_revision'] as const;
  if (
    !isObj(value) || !hasOnlyKeys(value, allowed) || !isId(value.op_id) || !isId(value.node_id) ||
    (value.type !== 'create' && value.type !== 'rename' && value.type !== 'move' &&
      value.type !== 'delete' && value.type !== 'restore') ||
    (value.parent_id !== undefined && value.parent_id !== null && !isId(value.parent_id)) ||
    (value.name !== undefined && value.name !== null && !isString(value.name)) ||
    (value.kind !== undefined && value.kind !== null && !isNodeKind(value.kind)) ||
    (value.expected_revision !== undefined && value.expected_revision !== null &&
      !isIntAtLeast(value.expected_revision, 1))
  ) {
    return fail('tree op: missing, extra or malformed fields');
  }
  const op: TreeOp = { op_id: value.op_id, type: value.type, node_id: value.node_id };
  if ('parent_id' in value) op.parent_id = value.parent_id;
  if ('name' in value) op.name = value.name;
  if ('kind' in value) op.kind = value.kind;
  if ('expected_revision' in value) op.expected_revision = value.expected_revision;
  return { ok: true, value: op };
}

export function parseApplyOpsRequest(value: unknown): Parsed<ApplyOpsRequest> {
  if (!isObj(value) || !hasOnlyKeys(value, ['ops'])) return fail('apply ops request: missing or extra fields');
  const ops = parseArray(value.ops, 'apply ops request', parseTreeOp, 100);
  return ops.ok ? { ok: true, value: { ops: ops.value } } : ops;
}

export function parseOpResult(value: unknown): Parsed<OpResult> {
  if (
    !isObj(value) || !isId(value.op_id) ||
    (value.status !== 'ok' && value.status !== 'conflict' && value.status !== 'name_taken' &&
      value.status !== 'invalid_name' && value.status !== 'not_found' && value.status !== 'invalid_parent') ||
    (value.node !== null && !isObj(value.node))
  ) {
    return fail('operation result: missing or malformed fields');
  }
  if (value.node === null) return { ok: true, value: { op_id: value.op_id, status: value.status, node: null } };
  const node = parseNodeView(value.node);
  return node.ok
    ? { ok: true, value: { op_id: value.op_id, status: value.status, node: node.value } }
    : fail(`operation result: ${node.reason}`);
}

export function parseApplyOpsResponse(value: unknown): Parsed<ApplyOpsResponse> {
  if (!isObj(value)) return fail('apply ops response: not an object');
  const results = parseArray(value.results, 'apply ops response', parseOpResult, 100);
  return results.ok ? { ok: true, value: { results: results.value } } : results;
}

export function parseFeedEvent(value: unknown): Parsed<FeedEvent> {
  if (
    !isObj(value) || !isIntAtLeast(value.seq, 0) ||
    (value.kind !== 'node.upsert' && value.kind !== 'node.removed' && value.kind !== 'note.content') ||
    !isId(value.node_id)
  ) {
    return fail('feed event: missing or malformed fields');
  }
  const node = value.kind === 'note.content' && value.node === undefined ? null : value.node;
  if (node !== null && !isObj(node)) return fail('feed event: missing or malformed fields');
  if (node === null) {
    return { ok: true, value: { seq: value.seq, kind: value.kind, node_id: value.node_id, node: null } };
  }
  const parsedNode = parseNodeView(node);
  return parsedNode.ok
    ? { ok: true, value: { seq: value.seq, kind: value.kind, node_id: value.node_id, node: parsedNode.value } }
    : fail(`feed event: ${parsedNode.reason}`);
}

export function parseFeedPage(value: unknown): Parsed<FeedPage> {
  if (
    !isObj(value) || !isIntAtLeast(value.last_seq, 0) || typeof value.reset !== 'boolean'
  ) {
    return fail('feed page: missing or malformed fields');
  }
  const events = parseArray(value.events, 'feed page events', parseFeedEvent, 500);
  return events.ok
    ? { ok: true, value: { events: events.value, last_seq: value.last_seq, reset: value.reset } }
    : events;
}

export function parseTrashEntry(value: unknown): Parsed<TrashEntry> {
  if (
    !isObj(value) || !isId(value.node_id) || !isString(value.name) || !isNodeKind(value.kind) ||
    (value.original_parent_id !== null && !isId(value.original_parent_id)) ||
    !isString(value.deleted_at) || !isString(value.purge_after)
  ) {
    return fail('trash entry: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      node_id: value.node_id,
      name: value.name,
      kind: value.kind,
      original_parent_id: value.original_parent_id,
      deleted_at: value.deleted_at,
      purge_after: value.purge_after,
    },
  };
}

export function parseTrashResponse(value: unknown): Parsed<TrashResponse> {
  if (!isObj(value)) return fail('trash response: not an object');
  const entries = parseArray(value.entries, 'trash response', parseTrashEntry);
  return entries.ok ? { ok: true, value: { entries: entries.value } } : entries;
}

export function parseEmptyTrashRequest(value: unknown): Parsed<EmptyTrashRequest> {
  if (!isObj(value) || Object.keys(value).length !== 0) return fail('empty trash request: expected an empty object');
  return { ok: true, value: {} };
}

export function parseEmptyTrashResponse(value: unknown): Parsed<EmptyTrashResponse> {
  if (!isObj(value) || !isIntAtLeast(value.purged, 0)) return fail('empty trash response: missing purged');
  return { ok: true, value: { purged: value.purged } };
}

export function parsePassesRequest(value: unknown): Parsed<PassesRequest> {
  if (!isObj(value) || !hasOnlyKeys(value, ['node_ids'])) return fail('passes request: missing or extra fields');
  if (!Array.isArray(value.node_ids) || value.node_ids.length > 200 || !value.node_ids.every(isId)) {
    return fail('passes request: malformed node ids');
  }
  return { ok: true, value: { node_ids: [...value.node_ids] } };
}

export function parsePassGrant(value: unknown): Parsed<PassGrant> {
  if (
    !isObj(value) || !isId(value.node_id) || !isString(value.pass) ||
    (value.mode !== 'read' && value.mode !== 'edit') || !isIntAtLeast(value.expires_in, 1)
  ) {
    return fail('pass grant: missing or malformed fields');
  }
  return {
    ok: true,
    value: { node_id: value.node_id, pass: value.pass, mode: value.mode, expires_in: value.expires_in },
  };
}

export function parsePassesResponse(value: unknown): Parsed<PassesResponse> {
  if (!isObj(value)) return fail('passes response: not an object');
  const passes = parseArray(value.passes, 'passes response', parsePassGrant, 200);
  return passes.ok ? { ok: true, value: { passes: passes.value } } : passes;
}

export function parseVersionInfo(value: unknown): Parsed<VersionInfo> {
  if (
    !isObj(value) || !isId(value.id) || !isString(value.created_at) ||
    (value.reason !== 'idle' && value.reason !== 'interval' && value.reason !== 'before-restore' &&
      value.reason !== 'restored') ||
    !isIntAtLeast(value.size, 0) ||
    (value.author_display_name !== null && !isString(value.author_display_name))
  ) {
    return fail('version: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      id: value.id,
      created_at: value.created_at,
      reason: value.reason,
      size: value.size,
      author_display_name: value.author_display_name,
    },
  };
}

export function parseVersionsResponse(value: unknown): Parsed<VersionsResponse> {
  if (!isObj(value)) return fail('versions response: not an object');
  const versions = parseArray(value.versions, 'versions response', parseVersionInfo);
  return versions.ok ? { ok: true, value: { versions: versions.value } } : versions;
}

export function parseVersionTextResponse(value: unknown): Parsed<VersionTextResponse> {
  if (!isObj(value) || !isString(value.text)) return fail('version text response: missing text');
  return { ok: true, value: { text: value.text } };
}

export function parseRestoreVersionRequest(value: unknown): Parsed<RestoreVersionRequest> {
  if (!isObj(value) || Object.keys(value).length !== 0) return fail('restore version request: expected an empty object');
  return { ok: true, value: {} };
}

export function parseRestoreVersionResponse(value: unknown): Parsed<RestoreVersionResponse> {
  if (!isObj(value) || value.restored !== true) return fail('restore version response: expected restored true');
  return { ok: true, value: { restored: true } };
}
