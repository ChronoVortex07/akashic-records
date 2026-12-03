import {
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey as NodeJsonWebKey,
  type KeyObject,
} from 'node:crypto';

export interface Jwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
  alg: 'EdDSA';
  use: 'sig';
}

export interface PassClaims {
  iss: 'knowledge-api';
  aud: 'akashic-sync';
  sub: string;
  sid: string;
  doc: string;
  mode: 'read' | 'edit';
  iat: number;
  exp: number;
  jti: string;
}

type PassErrorCode =
  | 'malformed'
  | 'invalid_header'
  | 'unknown_kid'
  | 'invalid_key'
  | 'invalid_signature'
  | 'invalid_claims'
  | 'expired'
  | 'wrong_document';

export class PassError extends Error {
  override name = 'PassError';

  constructor(public readonly code: PassErrorCode) {
    super(`pass verification failed: ${code}`);
  }
}

interface Header {
  alg: 'EdDSA';
  typ: 'akashic-pass';
  kid: string;
}

export class PassVerifier {
  private keys: Map<string, KeyObject> | null = null;
  private lastUnknownKidRefresh = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly fetchKeys: () => Promise<Jwk[]>,
    private readonly now: () => number,
  ) {}

  async verify(token: string, documentName: string): Promise<PassClaims> {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
      throw new PassError('malformed');
    }
    const [protectedPart, claimsPart, signaturePart] = parts as [string, string, string];
    const header = parseHeader(decodeSegment(protectedPart));
    const claimsValue = parseJson(decodeSegment(claimsPart));
    const signature = decodeSegment(signaturePart);
    if (signature.length !== 64) throw new PassError('malformed');

    if (this.keys === null) await this.refreshKeys();
    let key = this.keys?.get(header.kid);
    if (key === undefined && this.now() - this.lastUnknownKidRefresh >= 30) {
      this.lastUnknownKidRefresh = this.now();
      await this.refreshKeys();
      key = this.keys?.get(header.kid);
    }
    if (key === undefined) throw new PassError('unknown_kid');

    const signed = Buffer.from(`${protectedPart}.${claimsPart}`, 'ascii');
    let valid = false;
    try {
      valid = verifySignature(null, signed, key, signature);
    } catch {
      valid = false;
    }
    if (!valid) throw new PassError('invalid_signature');

    const claims = parseClaims(claimsValue);
    const now = this.now();
    if (claims.iat > now) throw new PassError('invalid_claims');
    if (claims.exp <= now) throw new PassError('expired');
    if (claims.doc !== documentName) throw new PassError('wrong_document');
    return claims;
  }

  private async refreshKeys(): Promise<void> {
    const fetched = await this.fetchKeys();
    const next = new Map<string, KeyObject>();
    for (const jwk of fetched) {
      if (!isJwk(jwk) || next.has(jwk.kid)) throw new PassError('invalid_key');
      const raw = decodeSegment(jwk.x);
      if (raw.length !== 32) throw new PassError('invalid_key');
      try {
        const key: NodeJsonWebKey = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
        next.set(jwk.kid, createPublicKey({ key, format: 'jwk' }));
      } catch {
        throw new PassError('invalid_key');
      }
    }
    this.keys = next;
  }
}

function decodeSegment(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new PassError('malformed');
  const decoded = Buffer.from(value, 'base64url');
  const canonical = Buffer.from(decoded.toString('base64url'), 'ascii');
  const supplied = Buffer.from(value, 'ascii');
  if (canonical.length !== supplied.length || !timingSafeEqual(canonical, supplied)) {
    throw new PassError('malformed');
  }
  return decoded;
}

function parseJson(encoded: Buffer): unknown {
  try {
    return JSON.parse(encoded.toString('utf8')) as unknown;
  } catch {
    throw new PassError('malformed');
  }
}

function parseHeader(encoded: Buffer): Header {
  const value = parseJson(encoded);
  if (!isRecord(value)) throw new PassError('invalid_header');
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 3
    || keys[0] !== 'alg'
    || keys[1] !== 'kid'
    || keys[2] !== 'typ'
    || value.alg !== 'EdDSA'
    || value.typ !== 'akashic-pass'
    || typeof value.kid !== 'string'
    || !/^[0-9a-f]{16}$/.test(value.kid)
  ) {
    throw new PassError('invalid_header');
  }
  return value as unknown as Header;
}

function parseClaims(value: unknown): PassClaims {
  const claimKeys = isRecord(value) ? Object.keys(value).sort() : [];
  if (
    !isRecord(value)
    || claimKeys.length !== 9
    || claimKeys[0] !== 'aud'
    || claimKeys[1] !== 'doc'
    || claimKeys[2] !== 'exp'
    || claimKeys[3] !== 'iat'
    || claimKeys[4] !== 'iss'
    || claimKeys[5] !== 'jti'
    || claimKeys[6] !== 'mode'
    || claimKeys[7] !== 'sid'
    || claimKeys[8] !== 'sub'
    || value.iss !== 'knowledge-api'
    || value.aud !== 'akashic-sync'
    || typeof value.sub !== 'string'
    || value.sub.length === 0
    || typeof value.sid !== 'string'
    || value.sid.length === 0
    || typeof value.doc !== 'string'
    || (value.mode !== 'read' && value.mode !== 'edit')
    || !Number.isSafeInteger(value.iat)
    || !Number.isSafeInteger(value.exp)
    || typeof value.jti !== 'string'
    || value.jti.length === 0
  ) {
    throw new PassError('invalid_claims');
  }
  return value as unknown as PassClaims;
}

function isJwk(value: unknown): value is Jwk {
  return isRecord(value)
    && Object.keys(value).sort().join(',') === 'alg,crv,kid,kty,use,x'
    && value.kty === 'OKP'
    && value.crv === 'Ed25519'
    && typeof value.x === 'string'
    && typeof value.kid === 'string'
    && /^[0-9a-f]{16}$/.test(value.kid)
    && value.alg === 'EdDSA'
    && value.use === 'sig';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
