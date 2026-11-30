// Wire contract for knowledge-api v1, mirrored from backend/src/knowledge_api/schemas.py.
// Shared fixtures in contracts/examples are validated by BOTH sides (see tests).
// Validators are deliberately lenient about unknown fields: an API *revision* may add
// fields, and clients must ignore what they do not understand.

export const CLIENT_API_VERSION = 1;
export const API_VERSION_HEADER = 'X-Knowledge-Api-Version';
export const SERVICE_NAME = 'knowledge-api';
export const REQUIRED_CAPABILITY = 'connection-test';

export interface ServiceInfo {
  name: typeof SERVICE_NAME;
  instance: string;
  version: string;
}

export interface ApiInfo {
  version: number;
  revision: number;
  supported_versions: number[];
}

export interface Capability {
  id: string;
  version: number;
}

export interface CapabilitiesResponse {
  service: ServiceInfo;
  api: ApiInfo;
  capabilities: Capability[];
  auth: { token_id: string; token_name: string };
}

export interface ConnectionTestRequest {
  nonce: string;
}

export interface ConnectionTestResponse {
  nonce: string;
  server_time: string;
  request_id: string;
}

export interface HealthResponse {
  status: 'ok';
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    request_id: string;
    supported_versions?: number[];
  };
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isIntList = (v: unknown): v is number[] => Array.isArray(v) && v.length <= 64 && v.every(isInt);

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

export function parseHealth(v: unknown): Parsed<HealthResponse> {
  if (!isObj(v) || v.status !== 'ok') return fail('health: expected {"status":"ok"}');
  return { ok: true, value: { status: 'ok' } };
}

export function parseCapabilities(v: unknown): Parsed<CapabilitiesResponse> {
  if (!isObj(v)) return fail('capabilities: not an object');
  const { service, api, capabilities, auth } = v;
  if (!isObj(service) || service.name !== SERVICE_NAME || !isStr(service.instance, 64) || !isStr(service.version, 64)) {
    return fail('capabilities: missing or unrecognised service identity');
  }
  if (!isObj(api) || !isInt(api.version) || !isInt(api.revision) || !isIntList(api.supported_versions)) {
    return fail('capabilities: missing or malformed api version');
  }
  if (!Array.isArray(capabilities) || capabilities.length > 256) return fail('capabilities: missing capability list');
  const caps: Capability[] = [];
  for (const c of capabilities) {
    if (!isObj(c) || !isStr(c.id, 64) || !isInt(c.version)) return fail('capabilities: malformed capability entry');
    caps.push({ id: c.id, version: c.version });
  }
  if (!isObj(auth) || !isStr(auth.token_id, 64) || !isStr(auth.token_name, 64)) {
    return fail('capabilities: missing auth info');
  }
  return {
    ok: true,
    value: {
      service: { name: SERVICE_NAME, instance: service.instance, version: service.version },
      api: { version: api.version, revision: api.revision, supported_versions: [...api.supported_versions] },
      capabilities: caps,
      auth: { token_id: auth.token_id, token_name: auth.token_name },
    },
  };
}

export function parseConnectionTest(v: unknown): Parsed<ConnectionTestResponse> {
  if (!isObj(v) || !isStr(v.nonce, 128) || !isStr(v.server_time, 64) || !isStr(v.request_id, 128)) {
    return fail('connection-test: missing nonce, server_time or request_id');
  }
  return { ok: true, value: { nonce: v.nonce, server_time: v.server_time, request_id: v.request_id } };
}

export function parseConnectionTestRequest(v: unknown): Parsed<ConnectionTestRequest> {
  if (!isObj(v) || typeof v.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(v.nonce)) {
    return fail('connection-test request: nonce must be 16-128 chars of [A-Za-z0-9_-]');
  }
  return { ok: true, value: { nonce: v.nonce } };
}

export function parseErrorEnvelope(v: unknown): Parsed<ErrorEnvelope> {
  if (!isObj(v) || !isObj(v.error)) return fail('error: not an error envelope');
  const { code, message, request_id, supported_versions } = v.error;
  if (!isStr(code, 64) || typeof message !== 'string' || !isStr(request_id, 128)) {
    return fail('error: missing code, message or request_id');
  }
  const error: ErrorEnvelope['error'] = { code, message: message.slice(0, 500), request_id };
  if (isIntList(supported_versions)) error.supported_versions = [...supported_versions];
  return { ok: true, value: { error } };
}

/** JSON.parse that never throws. */
export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
