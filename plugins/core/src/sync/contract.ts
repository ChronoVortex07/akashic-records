// Sync wire contracts mirrored from backend/src/knowledge_api/schemas.py.
// Response validators ignore unknown fields so additive API revisions remain compatible.
// Request validators reject unknown fields because the plugin builds those bodies itself.

import type { Parsed } from '../client/contract';
import type { RootKind } from './rootsContract';

export type VaultRole = 'owner' | 'manager' | 'editor' | 'viewer';
export type ShareRole = Exclude<VaultRole, 'owner'>;
export type NodeKind = 'folder' | 'note' | 'file';
export type TreeOpType = 'create' | 'rename' | 'move' | 'delete' | 'restore';
export type OpStatus =
  | 'ok'
  | 'conflict'
  | 'name_taken'
  | 'invalid_name'
  | 'not_found'
  | 'invalid_parent'
  | 'moved'
  | 'nested_root';
export type FeedEventKind = 'node.upsert' | 'node.removed' | 'note.content' | 'root.mounted';
export type PassMode = 'read' | 'edit';
export type VersionReason = 'idle' | 'interval' | 'before-restore' | 'restored';
export type FileVersionReason = 'upload' | 'restored';
export type SyncErrorCode = 'update_required';

export interface SyncInfo {
  url: string;
}

export interface VaultInfo {
  id: string;
  name: string;
  role: VaultRole;
  ownerName: string;
}

export interface VaultsResponse {
  vaults: VaultInfo[];
}

export interface Person {
  userId: string;
  displayName: string;
  role: VaultRole;
  email: string | null;
  inherited: boolean;
  /** The role held from folders above; told only to owners and managers. Absent from older servers. */
  inheritedRole?: ShareRole | null;
}

export interface PendingInvitation {
  id: string;
  email: string;
  role: ShareRole;
  status: 'waiting' | 'declined';
  createdAt: string;
}

export interface PeopleView {
  people: Person[];
  invitations: PendingInvitation[] | null;
}

export interface Invitation {
  id: string;
  vaultId: string;
  vaultName: string;
  fromName: string;
  role: ShareRole;
  createdAt: string;
  companions: InvitationCompanion[];
}

export interface InvitationCompanion {
  rootId: string;
  name: string;
  kind: RootKind;
}

export interface InvitationsResponse {
  invitations: Invitation[];
}

export interface InviteRequest {
  email: string;
  role: ShareRole;
  with_roots: string[];
}

export type InviteResponse = Record<string, never>;

export interface SetRoleRequest {
  role: ShareRole;
}

export interface AcceptInvitationResponse {
  vault: VaultInfo;
}

export interface CreateVaultRequest {
  id: string;
  name: string;
}

export interface CreateVaultResponse {
  vault: VaultInfo;
}

export interface FileContent {
  version_id: string;
  sha256: string;
  size: number;
  seq: number;
  thumbnail?: boolean;
}

export interface IncomingContent {
  sha256: string;
  size: number;
  received: number;
  device_name: string | null;
  thumbnail: boolean;
}

export interface NodeView {
  id: string;
  parent_id: string | null;
  name: string;
  kind: NodeKind;
  revision: number;
  text_sha256: string | null;
  content: FileContent | null;
  incoming?: IncomingContent | null;
  mount: NodeMount | null;
}

export interface NodeMount {
  rootId: string;
  kind: RootKind;
}

export interface StorageInfo {
  used_bytes: number;
  quota_bytes: number;
  max_file_bytes: number;
  piece_bytes: number;
  mobile_download_bytes: number;
}

export interface StartUploadRequest {
  /** Immutable within a session, including a null base. Cancelled intents return 409 upload_mismatch. */
  intent_id: string;
  node_id: string;
  sha256: string;
  size: number;
  base_version_id: string | null;
}

export interface ReplacedVersion {
  version_id: string;
  device_name: string | null;
}

export interface CommitResponse {
  node: NodeView;
  version_id: string;
  replaced: ReplacedVersion | null;
}

export interface StartUploadResponse {
  status: 'open' | 'committed';
  upload_id: string | null;
  piece_bytes: number;
  missing: number[];
  result: CommitResponse | null;
}

export interface PieceResponse {
  missing: number[];
}

export interface FileVersionInfo {
  id: string;
  created_at: string;
  reason: FileVersionReason;
  size: number;
  sha256: string;
  device_name: string | null;
  author_display_name: string | null;
}

export interface FileVersionsResponse {
  versions: FileVersionInfo[];
}

export interface RestoreFileResponse {
  node: NodeView;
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
  rootId?: string;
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
const isRootKind = (value: unknown): value is RootKind => value === 'folder' || value === 'file';
const isVaultRole = (value: unknown): value is VaultRole =>
  value === 'owner' || value === 'manager' || value === 'editor' || value === 'viewer';
const isShareRole = (value: unknown): value is ShareRole =>
  value === 'manager' || value === 'editor' || value === 'viewer';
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
  const ownerName = isObj(value) && value.owner_name === undefined ? '' : isObj(value) ? value.owner_name : undefined;
  if (
    !isObj(value) || !isId(value.id) || !isString(value.name) ||
    !isVaultRole(value.role) || !isString(ownerName)
  ) {
    return fail('vault: missing or malformed fields');
  }
  return { ok: true, value: { id: value.id, name: value.name, role: value.role, ownerName } };
}

export function parseVaultsResponse(value: unknown): Parsed<VaultsResponse> {
  if (!isObj(value)) return fail('vaults: not an object');
  const vaults = parseArray(value.vaults, 'vaults', parseVaultInfo);
  return vaults.ok ? { ok: true, value: { vaults: vaults.value } } : vaults;
}

export function parsePerson(value: unknown): Parsed<Person> {
  const inherited = isObj(value) && value.inherited === undefined ? false : isObj(value) ? value.inherited : undefined;
  const inheritedRole = isObj(value) ? value.inherited_role ?? null : undefined;
  if (
    !isObj(value) || !isId(value.user_id) || !isString(value.display_name) || !isVaultRole(value.role) ||
    (value.email !== null && !isString(value.email)) || typeof inherited !== 'boolean' ||
    (inheritedRole !== null && !isShareRole(inheritedRole))
  ) {
    return fail('person: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      userId: value.user_id,
      displayName: value.display_name,
      role: value.role,
      email: value.email,
      inherited,
      inheritedRole,
    },
  };
}

export function parsePendingInvitation(value: unknown): Parsed<PendingInvitation> {
  if (
    !isObj(value) || !isId(value.id) || !isString(value.email) || !isShareRole(value.role) ||
    (value.status !== 'waiting' && value.status !== 'declined') || !isString(value.created_at)
  ) {
    return fail('pending invitation: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      id: value.id,
      email: value.email,
      role: value.role,
      status: value.status,
      createdAt: value.created_at,
    },
  };
}

export function parsePeopleView(value: unknown): Parsed<PeopleView> {
  if (!isObj(value)) return fail('people view: not an object');
  const people = parseArray(value.people, 'people', parsePerson);
  if (!people.ok) return people;
  if (value.invitations === null) {
    return { ok: true, value: { people: people.value, invitations: null } };
  }
  const invitations = parseArray(value.invitations, 'invitations', parsePendingInvitation);
  return invitations.ok
    ? { ok: true, value: { people: people.value, invitations: invitations.value } }
    : invitations;
}

export function parseInvitation(value: unknown): Parsed<Invitation> {
  if (
    !isObj(value) || !isId(value.id) || !isId(value.vault_id) || !isString(value.vault_name) ||
    !isString(value.from_name) || !isShareRole(value.role) || !isString(value.created_at)
  ) {
    return fail('invitation: missing or malformed fields');
  }
  const companions = parseArray(value.companions, 'invitation companions', parseInvitationCompanion);
  if (!companions.ok) return companions;
  return {
    ok: true,
    value: {
      id: value.id,
      vaultId: value.vault_id,
      vaultName: value.vault_name,
      fromName: value.from_name,
      role: value.role,
      createdAt: value.created_at,
      companions: companions.value,
    },
  };
}

function parseInvitationCompanion(value: unknown): Parsed<InvitationCompanion> {
  if (!isObj(value) || !isId(value.root_id) || !isString(value.name) || !isRootKind(value.kind)) {
    return fail('invitation companion: missing or malformed fields');
  }
  return {
    ok: true,
    value: { rootId: value.root_id, name: value.name, kind: value.kind },
  };
}

export function parseInvitationsResponse(value: unknown): Parsed<InvitationsResponse> {
  if (!isObj(value)) return fail('invitations response: not an object');
  const invitations = parseArray(value.invitations, 'invitations', parseInvitation);
  return invitations.ok ? { ok: true, value: { invitations: invitations.value } } : invitations;
}

export function parseInviteRequest(value: unknown): Parsed<InviteRequest> {
  const email = isObj(value) ? normalizeEmail(value.email) : null;
  const withRoots = isObj(value) && value.with_roots === undefined ? [] : isObj(value) ? value.with_roots : undefined;
  if (
    !isObj(value) || !hasOnlyKeys(value, ['email', 'role', 'with_roots']) || email === null ||
    !isShareRole(value.role) || !Array.isArray(withRoots) || !withRoots.every(isId)
  ) {
    return fail('invite request: missing, extra or malformed fields');
  }
  return { ok: true, value: { email, role: value.role, with_roots: [...withRoots] } };
}

export function parseInviteResponse(value: unknown): Parsed<InviteResponse> {
  if (!isObj(value) || !hasOnlyKeys(value, [])) return fail('invite response: expected an empty object');
  return { ok: true, value: {} };
}

export function parseSetRoleRequest(value: unknown): Parsed<SetRoleRequest> {
  if (!isObj(value) || !hasOnlyKeys(value, ['role']) || !isShareRole(value.role)) {
    return fail('set role request: missing, extra or malformed fields');
  }
  return { ok: true, value: { role: value.role } };
}

export function parseAcceptInvitationResponse(value: unknown): Parsed<AcceptInvitationResponse> {
  if (!isObj(value)) return fail('accept invitation response: not an object');
  const vault = parseVaultInfo(value.vault);
  return vault.ok
    ? { ok: true, value: { vault: vault.value } }
    : fail(`accept invitation response: ${vault.reason}`);
}

function normalizeEmail(value: unknown): string | null {
  if (!isString(value) || [...value].some((character) => character.codePointAt(0)! > 127)) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length > 254 || normalized.split('@').length !== 2) return null;
  const [local = '', domain = ''] = normalized.split('@');
  if (local.length < 1 || local.length > 64) return null;
  const localAtom = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/u;
  if (local.split('.').some((atom) => atom === '' || !localAtom.test(atom))) return null;
  const domainLabel = /^[a-z0-9-]+$/u;
  const labels = domain.split('.');
  if (
    labels.length < 2 || labels.some((label) => label.length < 1 || label.length > 63 ||
      label.startsWith('-') || label.endsWith('-') || !domainLabel.test(label))
  ) return null;
  return normalized;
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

function parseFileContent(value: unknown): Parsed<FileContent> {
  if (
    !isObj(value) || !isId(value.version_id) || !isSha256(value.sha256) ||
    !isIntAtLeast(value.size, 0) || !isIntAtLeast(value.seq, 1) ||
    (value.thumbnail !== undefined && typeof value.thumbnail !== 'boolean')
  ) {
    return fail('file content: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      version_id: value.version_id,
      sha256: value.sha256,
      size: value.size,
      seq: value.seq,
      ...(value.thumbnail === undefined ? {} : { thumbnail: value.thumbnail }),
    },
  };
}

function parseIncomingContent(value: unknown): Parsed<IncomingContent> {
  if (
    !isObj(value) || !isSha256(value.sha256) || !isIntAtLeast(value.size, 0) ||
    !isIntAtLeast(value.received, 0) ||
    (value.device_name !== null && !isString(value.device_name)) ||
    typeof value.thumbnail !== 'boolean'
  ) {
    return fail('incoming content: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      sha256: value.sha256,
      size: value.size,
      received: value.received,
      device_name: value.device_name,
      thumbnail: value.thumbnail,
    },
  };
}

function parseNodeMount(value: unknown): Parsed<NodeMount> {
  if (!isObj(value) || !isId(value.root_id) || !isRootKind(value.kind)) {
    return fail('node mount: missing or malformed fields');
  }
  return { ok: true, value: { rootId: value.root_id, kind: value.kind } };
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
  const content = value.content === undefined || value.content === null
    ? { ok: true, value: null } as const
    : parseFileContent(value.content);
  if (!content.ok) return fail(`node: ${content.reason}`);
  const incoming = value.incoming === undefined
    ? { ok: true, value: undefined } as const
    : value.incoming === null
      ? { ok: true, value: null } as const
      : parseIncomingContent(value.incoming);
  if (!incoming.ok) return fail(`node: ${incoming.reason}`);
  const mount = value.mount === undefined || value.mount === null
    ? { ok: true, value: null } as const
    : parseNodeMount(value.mount);
  if (!mount.ok) return fail(`node: ${mount.reason}`);
  return {
    ok: true,
    value: {
      id: value.id,
      parent_id: value.parent_id,
      name: value.name,
      kind: value.kind,
      revision: value.revision,
      text_sha256: value.text_sha256,
      content: content.value,
      ...(incoming.value === undefined ? {} : { incoming: incoming.value }),
      mount: mount.value,
    },
  };
}

export function parseStorageInfo(value: unknown): Parsed<StorageInfo> {
  if (
    !isObj(value) || !isIntAtLeast(value.used_bytes, 0) || !isIntAtLeast(value.quota_bytes, 0) ||
    !isIntAtLeast(value.max_file_bytes, 0) || !isIntAtLeast(value.piece_bytes, 0) ||
    !isIntAtLeast(value.mobile_download_bytes, 0)
  ) {
    return fail('storage info: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      used_bytes: value.used_bytes,
      quota_bytes: value.quota_bytes,
      max_file_bytes: value.max_file_bytes,
      piece_bytes: value.piece_bytes,
      mobile_download_bytes: value.mobile_download_bytes,
    },
  };
}

export function parseStartUploadRequest(value: unknown): Parsed<StartUploadRequest> {
  if (
    !isObj(value) || !hasOnlyKeys(value, ['intent_id', 'node_id', 'sha256', 'size', 'base_version_id']) ||
    !isId(value.intent_id) || !isId(value.node_id) || !isSha256(value.sha256) || !isIntAtLeast(value.size, 0) ||
    (value.base_version_id !== null && !isId(value.base_version_id))
  ) {
    return fail('start upload request: missing, extra or malformed fields');
  }
  return {
    ok: true,
    value: {
      node_id: value.node_id,
      sha256: value.sha256,
      size: value.size,
      base_version_id: value.base_version_id,
      intent_id: value.intent_id,
    },
  };
}

function parseReplacedVersion(value: unknown): Parsed<ReplacedVersion> {
  if (
    !isObj(value) || !isId(value.version_id) ||
    (value.device_name !== null && !isString(value.device_name))
  ) {
    return fail('replaced version: missing or malformed fields');
  }
  return {
    ok: true,
    value: { version_id: value.version_id, device_name: value.device_name },
  };
}

export function parseCommitResponse(value: unknown): Parsed<CommitResponse> {
  if (!isObj(value) || !isId(value.version_id)) {
    return fail('commit response: missing or malformed fields');
  }
  const node = parseNodeView(value.node);
  if (!node.ok) return fail(`commit response: ${node.reason}`);
  if (value.replaced === null) {
    return { ok: true, value: { node: node.value, version_id: value.version_id, replaced: null } };
  }
  const replaced = parseReplacedVersion(value.replaced);
  return replaced.ok
    ? { ok: true, value: { node: node.value, version_id: value.version_id, replaced: replaced.value } }
    : fail(`commit response: ${replaced.reason}`);
}

export function parseStartUploadResponse(value: unknown): Parsed<StartUploadResponse> {
  if (
    !isObj(value) || (value.status !== 'open' && value.status !== 'committed') ||
    (value.upload_id !== null && !isId(value.upload_id)) || !isIntAtLeast(value.piece_bytes, 0)
  ) {
    return fail('start upload response: missing or malformed fields');
  }
  const missing = parseArray(value.missing, 'start upload response missing', (item) =>
    isIntAtLeast(item, 0) ? { ok: true, value: item } : fail('expected a non-negative integer'));
  if (!missing.ok) return missing;
  if (value.result === null) {
    return {
      ok: true,
      value: {
        status: value.status,
        upload_id: value.upload_id,
        piece_bytes: value.piece_bytes,
        missing: missing.value,
        result: null,
      },
    };
  }
  const result = parseCommitResponse(value.result);
  return result.ok
    ? {
        ok: true,
        value: {
          status: value.status,
          upload_id: value.upload_id,
          piece_bytes: value.piece_bytes,
          missing: missing.value,
          result: result.value,
        },
      }
    : fail(`start upload response: ${result.reason}`);
}

export function parsePieceResponse(value: unknown): Parsed<PieceResponse> {
  if (!isObj(value)) return fail('piece response: not an object');
  const missing = parseArray(value.missing, 'piece response missing', (item) =>
    isIntAtLeast(item, 0) ? { ok: true, value: item } : fail('expected a non-negative integer'));
  return missing.ok ? { ok: true, value: { missing: missing.value } } : missing;
}

export function parseFileVersionInfo(value: unknown): Parsed<FileVersionInfo> {
  if (
    !isObj(value) || !isId(value.id) || !isString(value.created_at) ||
    (value.reason !== 'upload' && value.reason !== 'restored') || !isIntAtLeast(value.size, 0) ||
    !isSha256(value.sha256) || (value.device_name !== null && !isString(value.device_name)) ||
    (value.author_display_name !== null && !isString(value.author_display_name))
  ) {
    return fail('file version: missing or malformed fields');
  }
  return {
    ok: true,
    value: {
      id: value.id,
      created_at: value.created_at,
      reason: value.reason,
      size: value.size,
      sha256: value.sha256,
      device_name: value.device_name,
      author_display_name: value.author_display_name,
    },
  };
}

export function parseFileVersionsResponse(value: unknown): Parsed<FileVersionsResponse> {
  if (!isObj(value)) return fail('file versions response: not an object');
  const versions = parseArray(value.versions, 'file versions response', parseFileVersionInfo);
  return versions.ok ? { ok: true, value: { versions: versions.value } } : versions;
}

export function parseRestoreFileResponse(value: unknown): Parsed<RestoreFileResponse> {
  if (!isObj(value)) return fail('restore file response: not an object');
  const node = parseNodeView(value.node);
  return node.ok
    ? { ok: true, value: { node: node.value } }
    : fail(`restore file response: ${node.reason}`);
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
    (value.name !== undefined && !isString(value.name)) ||
    (value.kind !== undefined && !isNodeKind(value.kind)) ||
    (value.expected_revision !== undefined && !isIntAtLeast(value.expected_revision, 1))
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
      value.status !== 'invalid_name' && value.status !== 'not_found' && value.status !== 'invalid_parent' &&
      value.status !== 'moved' && value.status !== 'nested_root') ||
    (value.node !== null && !isObj(value.node))
  ) {
    return fail('operation result: missing or malformed fields');
  }
  const rootId = value.root_id === undefined || value.root_id === null
    ? undefined
    : isId(value.root_id)
      ? value.root_id
      : null;
  if (rootId === null || (value.status === 'moved' && rootId === undefined)) {
    return fail('operation result: missing or malformed root id');
  }
  if (value.node === null) {
    return {
      ok: true,
      value: {
        op_id: value.op_id,
        status: value.status,
        node: null,
        ...(rootId === undefined ? {} : { rootId }),
      },
    };
  }
  const node = parseNodeView(value.node);
  return node.ok
    ? {
        ok: true,
        value: {
          op_id: value.op_id,
          status: value.status,
          node: node.value,
          ...(rootId === undefined ? {} : { rootId }),
        },
      }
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
    (value.kind !== 'node.upsert' && value.kind !== 'node.removed' && value.kind !== 'note.content' &&
      value.kind !== 'root.mounted') ||
    !isId(value.node_id)
  ) {
    return fail('feed event: missing or malformed fields');
  }
  const node = value.kind === 'note.content' && value.node === undefined ? null : value.node;
  if (node !== null && !isObj(node)) return fail('feed event: missing or malformed fields');
  // A root.mounted row renders its node live: null once the mount was deleted or moved into a newer nested root.
  if (node === null) return { ok: true, value: { seq: value.seq, kind: value.kind, node_id: value.node_id, node: null } };
  const parsedNode = parseNodeView(node);
  if (parsedNode.ok && value.kind === 'root.mounted' && parsedNode.value.mount === null) {
    return fail('feed event: root.mounted requires a mount node');
  }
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
