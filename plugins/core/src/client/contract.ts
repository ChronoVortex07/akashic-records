// Wire contracts for knowledge-api, mirrored from backend/src/knowledge_api/schemas.py.
// Shared fixtures in contracts/examples are validated by BOTH sides (see tests).
// Validators are deliberately lenient about unknown fields: an API *revision* may add
// fields, and clients must ignore what they do not understand.

export const CLIENT_API_VERSION = 2;
export const API_VERSION_HEADER = 'X-Knowledge-Api-Version';
export const CLIENT_REVISION = 6;
export const CLIENT_REVISION_HEADER = 'X-Akashic-Client-Revision';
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

export interface UserInfo {
  id: string;
  email: string | null;
  display_name: string;
  role: 'owner' | 'admin' | 'member';
}

export interface DeviceInfo {
  id: string;
  name: string;
  platform: 'windows' | 'macos' | 'linux' | 'android' | 'ios';
  created_at: string;
  last_seen_at: string;
  current: boolean;
}

export interface CapabilitiesV2 {
  service: ServiceInfo;
  api: ApiInfo;
  capabilities: Capability[];
  auth: {
    user: UserInfo;
    device_session_id: string;
    device_name: string;
  };
  sync?: { url: string };
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  device_session_id: string;
  user: UserInfo;
}

export interface MeResponse {
  user: UserInfo;
  device: DeviceInfo;
}

export interface DevicesResponse {
  devices: DeviceInfo[];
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
const isRole = (v: unknown): v is UserInfo['role'] => v === 'owner' || v === 'admin' || v === 'member';
const isPlatform = (v: unknown): v is DeviceInfo['platform'] =>
  v === 'windows' || v === 'macos' || v === 'linux' || v === 'android' || v === 'ios';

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

function parseUser(v: unknown): Parsed<UserInfo> {
  if (
    !isObj(v) ||
    !isStr(v.id, 64) ||
    (v.email !== null && !isStr(v.email, 254)) ||
    !isStr(v.display_name, 256) ||
    !isRole(v.role)
  ) {
    return fail('user: missing or malformed id, email, display_name or role');
  }
  return {
    ok: true,
    value: { id: v.id, email: v.email, display_name: v.display_name, role: v.role },
  };
}

function parseDevice(v: unknown): Parsed<DeviceInfo> {
  if (
    !isObj(v) ||
    !isStr(v.id, 64) ||
    !isStr(v.name, 256) ||
    !isPlatform(v.platform) ||
    !isStr(v.created_at, 64) ||
    !isStr(v.last_seen_at, 64) ||
    typeof v.current !== 'boolean'
  ) {
    return fail('device: missing or malformed device fields');
  }
  return {
    ok: true,
    value: {
      id: v.id,
      name: v.name,
      platform: v.platform,
      created_at: v.created_at,
      last_seen_at: v.last_seen_at,
      current: v.current,
    },
  };
}

export function parseTokenResponse(v: unknown): Parsed<TokenResponse> {
  if (
    !isObj(v) ||
    !isStr(v.access_token, 4096) ||
    !isStr(v.refresh_token, 4096) ||
    !isInt(v.expires_in) ||
    v.expires_in <= 0 ||
    !isStr(v.device_session_id, 64)
  ) {
    return fail('token: missing or malformed token fields');
  }
  const user = parseUser(v.user);
  if (!user.ok) return fail(`token: ${user.reason}`);
  return {
    ok: true,
    value: {
      access_token: v.access_token,
      refresh_token: v.refresh_token,
      expires_in: v.expires_in,
      device_session_id: v.device_session_id,
      user: user.value,
    },
  };
}

export function parseCapabilitiesV2(v: unknown): Parsed<CapabilitiesV2> {
  if (!isObj(v)) return fail('capabilities v2: not an object');
  const { service, api, capabilities, auth, sync } = v;
  if (!isObj(service) || service.name !== SERVICE_NAME || !isStr(service.instance, 64) || !isStr(service.version, 64)) {
    return fail('capabilities v2: missing or unrecognised service identity');
  }
  if (!isObj(api) || !isInt(api.version) || !isInt(api.revision) || !isIntList(api.supported_versions)) {
    return fail('capabilities v2: missing or malformed api version');
  }
  if (!Array.isArray(capabilities) || capabilities.length > 256) {
    return fail('capabilities v2: missing capability list');
  }
  const caps: Capability[] = [];
  for (const capability of capabilities) {
    if (!isObj(capability) || !isStr(capability.id, 64) || !isInt(capability.version)) {
      return fail('capabilities v2: malformed capability entry');
    }
    caps.push({ id: capability.id, version: capability.version });
  }
  if (!isObj(auth) || !isStr(auth.device_session_id, 64) || !isStr(auth.device_name, 256)) {
    return fail('capabilities v2: missing auth info');
  }
  const user = parseUser(auth.user);
  if (!user.ok) return fail(`capabilities v2: ${user.reason}`);
  let syncInfo: { url: string } | undefined;
  if (sync !== undefined && (!isObj(sync) || typeof sync.url !== 'string')) {
    return fail('capabilities v2: malformed sync info');
  }
  if (sync !== undefined && isObj(sync) && typeof sync.url === 'string') {
    syncInfo = { url: sync.url };
  }
  return {
    ok: true,
    value: {
      service: { name: SERVICE_NAME, instance: service.instance, version: service.version },
      api: { version: api.version, revision: api.revision, supported_versions: [...api.supported_versions] },
      capabilities: caps,
      auth: { user: user.value, device_session_id: auth.device_session_id, device_name: auth.device_name },
      ...(syncInfo === undefined ? {} : { sync: syncInfo }),
    },
  };
}

export function parseMe(v: unknown): Parsed<MeResponse> {
  if (!isObj(v)) return fail('me: not an object');
  const user = parseUser(v.user);
  if (!user.ok) return fail(`me: ${user.reason}`);
  const device = parseDevice(v.device);
  if (!device.ok) return fail(`me: ${device.reason}`);
  return { ok: true, value: { user: user.value, device: device.value } };
}

export function parseDevices(v: unknown): Parsed<DevicesResponse> {
  if (!isObj(v) || !Array.isArray(v.devices) || v.devices.length > 256) {
    return fail('devices: missing or malformed device list');
  }
  const devices: DeviceInfo[] = [];
  for (const value of v.devices) {
    const device = parseDevice(value);
    if (!device.ok) return fail(`devices: ${device.reason}`);
    devices.push(device.value);
  }
  return { ok: true, value: { devices } };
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
