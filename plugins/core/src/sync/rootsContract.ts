// Root, placement, account-feed and multiplexed-feed wire contracts mirrored
// from backend/src/knowledge_api/schemas.py and feed_mux.py.

import {
  CLIENT_REVISION,
  type Parsed,
} from '../client/contract';
import type { VaultRole } from './contract';

export const MUX_FEED_SUBPROTOCOL = 'akashic.feed.v2';
export const CLIENT_REVISION_SUBPROTOCOL = `akashic.client-revision.${CLIENT_REVISION}`;

export type RootKind = 'folder' | 'file';
export type RootRole = VaultRole;
export type AccountFeedEventKind =
  | 'root.added'
  | 'root.updated'
  | 'root.removed'
  | 'placement.changed';

export interface RootParent {
  rootId: string;
  mountNodeId: string;
}

export interface RootInfo {
  id: string;
  name: string;
  kind: RootKind;
  role: RootRole;
  ownerName: string;
  parent: RootParent | null;
  leadRootId: string | null;
}

export interface RootsResponse {
  roots: RootInfo[];
}

export interface CreateRootRequest {
  id: string;
  name: string;
  kind: RootKind;
}

export interface RenameRootRequest {
  name: string;
}

export interface SplitRootRequest {
  nodeId: string;
  newRootId: string;
  intentId: string;
}

export interface GrantCompanionsRequest {
  rootIds: string[];
}

export interface Placement {
  rootId: string;
  path: string;
}

export interface PlacementsResponse {
  placements: Placement[];
}

export interface AccountFeedEvent {
  seq: number;
  kind: AccountFeedEventKind;
  rootId: string;
  root: RootInfo | null;
  placement: string | null;
}

export interface AccountFeedPage {
  events: AccountFeedEvent[];
  cursor: number;
  reset: boolean;
}

export type MuxServerFrame =
  | { type: 'seq'; rootId: string; seq: number }
  | { type: 'account'; seq: number }
  | { type: 'denied'; rootId: string }
  | { type: 'revoked'; rootId: string }
  | { type: 'ping' };

type Obj = Record<string, unknown>;
const ID = /^[0-9a-f]{32}$/;

const isObj = (value: unknown): value is Obj =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string';
const isId = (value: unknown): value is string => isString(value) && ID.test(value);
const isIntAtLeast = (value: unknown, minimum: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= minimum;
const isRootKind = (value: unknown): value is RootKind => value === 'folder' || value === 'file';
const isRootRole = (value: unknown): value is RootRole =>
  value === 'owner' || value === 'manager' || value === 'editor' || value === 'viewer';
const isAccountFeedEventKind = (value: unknown): value is AccountFeedEventKind =>
  value === 'root.added' || value === 'root.updated' || value === 'root.removed' ||
  value === 'placement.changed';
const hasOnlyKeys = (value: Obj, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function parseArray<T>(
  value: unknown,
  name: string,
  parser: (item: unknown) => Parsed<T>,
): Parsed<T[]> {
  if (!Array.isArray(value)) return fail(`${name}: expected an array`);
  const result: T[] = [];
  for (const item of value) {
    const parsed = parser(item);
    if (!parsed.ok) return fail(`${name}: ${parsed.reason}`);
    result.push(parsed.value);
  }
  return { ok: true, value: result };
}

export function parseRootInfo(value: unknown): Parsed<RootInfo> {
  if (
    !isObj(value) || !isId(value.id) || !isString(value.name) || !isRootKind(value.kind) ||
    !isRootRole(value.role) || !isString(value.owner_name)
  ) {
    return fail('root: missing or malformed fields');
  }
  const parent = value.parent === undefined || value.parent === null
    ? null
    : isObj(value.parent) && isId(value.parent.root_id) && isId(value.parent.mount_node_id)
      ? { rootId: value.parent.root_id, mountNodeId: value.parent.mount_node_id }
      : undefined;
  const leadRootId = value.lead_root_id === undefined || value.lead_root_id === null
    ? null
    : isId(value.lead_root_id)
      ? value.lead_root_id
      : undefined;
  if (parent === undefined || leadRootId === undefined) {
    return fail('root: malformed nesting fields');
  }
  return {
    ok: true,
    value: {
      id: value.id,
      name: value.name,
      kind: value.kind,
      role: value.role,
      ownerName: value.owner_name,
      parent,
      leadRootId,
    },
  };
}

export function parseRootsResponse(value: unknown): Parsed<RootsResponse> {
  if (!isObj(value)) return fail('roots response: not an object');
  const roots = parseArray(value.roots, 'roots', parseRootInfo);
  return roots.ok ? { ok: true, value: { roots: roots.value } } : roots;
}

export function parseCreateRootRequest(value: unknown): Parsed<CreateRootRequest> {
  if (
    !isObj(value) || !hasOnlyKeys(value, ['id', 'name', 'kind']) || !isId(value.id) ||
    !isString(value.name) || !isRootKind(value.kind)
  ) {
    return fail('create root request: missing, extra or malformed fields');
  }
  return { ok: true, value: { id: value.id, name: value.name, kind: value.kind } };
}

export function parseRenameRootRequest(value: unknown): Parsed<RenameRootRequest> {
  if (!isObj(value) || !hasOnlyKeys(value, ['name']) || !isString(value.name)) {
    return fail('rename root request: missing, extra or malformed fields');
  }
  return { ok: true, value: { name: value.name } };
}

export function parseSplitRootRequest(value: unknown): Parsed<SplitRootRequest> {
  if (
    !isObj(value) || !hasOnlyKeys(value, ['node_id', 'new_root_id', 'intent_id']) ||
    !isId(value.node_id) || !isId(value.new_root_id) || !isId(value.intent_id)
  ) {
    return fail('split root request: missing, extra or malformed fields');
  }
  return {
    ok: true,
    value: { nodeId: value.node_id, newRootId: value.new_root_id, intentId: value.intent_id },
  };
}

export function parseGrantCompanionsRequest(value: unknown): Parsed<GrantCompanionsRequest> {
  if (
    !isObj(value) || !hasOnlyKeys(value, ['root_ids']) ||
    !Array.isArray(value.root_ids) || !value.root_ids.every(isId)
  ) {
    return fail('grant companions request: missing, extra or malformed fields');
  }
  return { ok: true, value: { rootIds: [...value.root_ids] } };
}

export function parsePlacement(value: unknown): Parsed<Placement> {
  if (!isObj(value) || !isId(value.root_id) || !isString(value.path)) {
    return fail('placement: missing or malformed fields');
  }
  return { ok: true, value: { rootId: value.root_id, path: value.path } };
}

export function parsePlacementsResponse(value: unknown): Parsed<PlacementsResponse> {
  if (!isObj(value)) return fail('placements response: not an object');
  const placements = parseArray(value.placements, 'placements', parsePlacement);
  return placements.ok ? { ok: true, value: { placements: placements.value } } : placements;
}

export function parseAccountFeedEvent(value: unknown): Parsed<AccountFeedEvent> {
  if (
    !isObj(value) || !isIntAtLeast(value.seq, 1) || !isAccountFeedEventKind(value.kind) ||
    !isId(value.root_id) ||
    (value.placement !== null && !isString(value.placement))
  ) {
    return fail('account feed event: missing or malformed fields');
  }
  if (value.root === null) {
    return {
      ok: true,
      value: {
        seq: value.seq,
        kind: value.kind,
        rootId: value.root_id,
        root: null,
        placement: value.placement,
      },
    };
  }
  const root = parseRootInfo(value.root);
  return root.ok
    ? {
      ok: true,
      value: {
        seq: value.seq,
        kind: value.kind,
        rootId: value.root_id,
        root: root.value,
        placement: value.placement,
      },
    }
    : fail(`account feed event: ${root.reason}`);
}

export function parseAccountFeedPage(value: unknown): Parsed<AccountFeedPage> {
  if (!isObj(value) || !isIntAtLeast(value.cursor, 0) || typeof value.reset !== 'boolean') {
    return fail('account feed page: missing or malformed fields');
  }
  const events = parseArray(value.events, 'account feed events', parseAccountFeedEvent);
  return events.ok
    ? { ok: true, value: { events: events.value, cursor: value.cursor, reset: value.reset } }
    : events;
}

export function parseMuxServerFrame(data: unknown): MuxServerFrame | null {
  let value = data;
  if (typeof data === 'string') {
    try {
      value = JSON.parse(data) as unknown;
    } catch {
      return null;
    }
  }
  if (!isObj(value) || typeof value.type !== 'string') return null;
  if (value.type === 'ping') return { type: 'ping' };
  if (value.type === 'account') {
    return isIntAtLeast(value.seq, 0) ? { type: 'account', seq: value.seq } : null;
  }
  if (value.type === 'seq') {
    return isId(value.root_id) && isIntAtLeast(value.seq, 0)
      ? { type: 'seq', rootId: value.root_id, seq: value.seq }
      : null;
  }
  if (value.type === 'denied' || value.type === 'revoked') {
    return isId(value.root_id) ? { type: value.type, rootId: value.root_id } : null;
  }
  return null;
}

export function muxSubscribe(rootId: string): string {
  return JSON.stringify({ type: 'subscribe', root_id: rootId });
}

export function muxUnsubscribe(rootId: string): string {
  return JSON.stringify({ type: 'unsubscribe', root_id: rootId });
}
