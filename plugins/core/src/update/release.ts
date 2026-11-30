// Signed release metadata. Order matters: verify the signature over the exact bytes FIRST,
// parse second. Nothing from an unverified document is trusted, not even for messages.

import type { Parsed } from '../client/contract';

export interface ReleaseFile {
  name: 'manifest.json' | 'main.js' | 'styles.css';
  sha256: string;
  size: number;
}

export interface ReleaseDoc {
  format: 1;
  plugin_id: string;
  release_id: string;
  version: string;
  seq: number;
  commit: string;
  min_app_version: string;
  created_at: string;
  files: ReleaseFile[];
}

export const RELEASE_FILE_NAMES: readonly ReleaseFile['name'][] = ['manifest.json', 'main.js', 'styles.css'];
export const MAX_RELEASE_FILE_BYTES = 8 * 1024 * 1024;
const RELEASE_ID_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}-b\d{1,9}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function base64ToBytes(b64: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    const bin = atob(b64);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

function pemToSpki(pem: string): Uint8Array | null {
  const match = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(pem);
  return match?.[1] ? base64ToBytes(match[1].replace(/\s+/g, '')) : null;
}

export async function sha256Hex(subtle: SubtleCrypto, data: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Verify `signature` (base64 P1363 ECDSA P-256/SHA-256) over `releaseJson`, then validate its shape. */
export async function verifyRelease(
  subtle: SubtleCrypto,
  publicKeyPem: string,
  releaseJson: string,
  signatureB64: string,
): Promise<Parsed<ReleaseDoc>> {
  const spki = pemToSpki(publicKeyPem);
  if (!spki) return fail('this build has no release-signing key, so it cannot verify updates');
  const signature = base64ToBytes(signatureB64.trim());
  if (!signature || signature.length !== 64) return fail('release signature is malformed');
  let valid = false;
  try {
    const key = await subtle.importKey('spki', spki as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    valid = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      signature as BufferSource,
      new TextEncoder().encode(releaseJson) as BufferSource,
    );
  } catch {
    return fail('release signature could not be checked on this device');
  }
  if (!valid) return fail('release signature is not valid for this plugin’s signing key');
  return parseReleaseDoc(releaseJson);
}

function parseReleaseDoc(text: string): Parsed<ReleaseDoc> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return fail('signed release metadata is not JSON');
  }
  const d = v as Record<string, unknown>;
  if (typeof v !== 'object' || v === null || d.format !== 1) return fail('unsupported release format');
  const str = (k: string, max = 128) => typeof d[k] === 'string' && (d[k] as string).length > 0 && (d[k] as string).length <= max;
  if (!str('plugin_id', 64) || !str('commit') || !str('created_at', 64) || !str('min_app_version', 16)) {
    return fail('release metadata is missing fields');
  }
  if (!str('release_id', 64) || !RELEASE_ID_RE.test(d.release_id as string)) return fail('release id is malformed');
  if (!str('version', 16) || !VERSION_RE.test(d.version as string)) return fail('release version is malformed');
  if (!Number.isInteger(d.seq) || (d.seq as number) < 1) return fail('release sequence is malformed');
  if (!Array.isArray(d.files) || d.files.length === 0 || d.files.length > RELEASE_FILE_NAMES.length) {
    return fail('release file list is malformed');
  }
  const files: ReleaseFile[] = [];
  const seen = new Set<string>();
  for (const f of d.files as unknown[]) {
    const e = f as Record<string, unknown>;
    if (
      typeof f !== 'object' ||
      f === null ||
      !RELEASE_FILE_NAMES.includes(e.name as ReleaseFile['name']) ||
      seen.has(e.name as string) ||
      typeof e.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(e.sha256) ||
      !Number.isInteger(e.size) ||
      (e.size as number) < 0 ||
      (e.size as number) > MAX_RELEASE_FILE_BYTES
    ) {
      return fail('release file entry is malformed');
    }
    seen.add(e.name as string);
    files.push({ name: e.name as ReleaseFile['name'], sha256: e.sha256, size: e.size as number });
  }
  if (!seen.has('main.js') || !seen.has('manifest.json')) return fail('release lacks main.js or manifest.json');
  return {
    ok: true,
    value: {
      format: 1,
      plugin_id: d.plugin_id as string,
      release_id: d.release_id as string,
      version: d.version as string,
      seq: d.seq as number,
      commit: d.commit as string,
      min_app_version: d.min_app_version as string,
      created_at: d.created_at as string,
      files,
    },
  };
}
