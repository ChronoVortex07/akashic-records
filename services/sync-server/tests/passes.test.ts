import { sign } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { PassError, PassVerifier } from '../src/passes.js';
import { testKeys } from '../src/testing.js';

const DOC = 'a'.repeat(32);

function token(
  keys: ReturnType<typeof testKeys>,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): string {
  const protectedPart = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const claimsPart = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = sign(
    null,
    Buffer.from(`${protectedPart}.${claimsPart}`, 'ascii'),
    keys.privateKey,
  ).toString('base64url');
  return `${protectedPart}.${claimsPart}.${signature}`;
}

function claims(now: number): Record<string, unknown> {
  return {
    iss: 'knowledge-api',
    aud: 'akashic-sync',
    sub: 'user-1',
    sid: 'session-1',
    doc: DOC,
    mode: 'edit',
    iat: now,
    exp: now + 300,
    jti: '1'.repeat(32),
  };
}

describe('PassVerifier', () => {
  it('verifies the exact Ed25519 pass contract', async () => {
    const keys = testKeys();
    const now = 1_800_000_000;
    const verifier = new PassVerifier(async () => [keys.jwk], () => now);
    const token = keys.mintPass({
      sub: 'user-1',
      sid: 'session-1',
      doc: DOC,
      mode: 'edit',
      iat: now - 1,
      exp: now + 299,
    });

    await expect(verifier.verify(token, DOC)).resolves.toMatchObject({
      sub: 'user-1',
      sid: 'session-1',
      doc: DOC,
      mode: 'edit',
      exp: now + 299,
    });
  });

  it('refetches an unknown kid at most once in thirty seconds', async () => {
    const first = testKeys();
    const rotated = testKeys();
    let now = 1_800_000_000;
    const fetchKeys = vi.fn()
      .mockResolvedValueOnce([first.jwk])
      .mockResolvedValue([first.jwk]);
    const verifier = new PassVerifier(fetchKeys, () => now);
    const token = rotated.mintPass({ doc: DOC, iat: now, exp: now + 300 });

    await expect(verifier.verify(token, DOC)).rejects.toMatchObject({ code: 'unknown_kid' });
    await expect(verifier.verify(token, DOC)).rejects.toMatchObject({ code: 'unknown_kid' });
    expect(fetchKeys).toHaveBeenCalledTimes(2);

    now += 30;
    await expect(verifier.verify(token, DOC)).rejects.toBeInstanceOf(PassError);
    expect(fetchKeys).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['alg confusion', { alg: 'none', typ: 'akashic-pass' }],
    ['typ confusion', { alg: 'EdDSA', typ: 'JWT' }],
    ['missing kid', { alg: 'EdDSA', typ: 'akashic-pass' }],
    ['extra header', { alg: 'EdDSA', typ: 'akashic-pass', extra: true }],
  ])('rejects %s', async (_label, headerValues) => {
    const keys = testKeys();
    const now = 1_800_000_000;
    const verifier = new PassVerifier(async () => [keys.jwk], () => now);
    const header = { ...headerValues } as Record<string, unknown>;
    if (_label !== 'missing kid') header.kid = keys.jwk.kid;

    await expect(verifier.verify(token(keys, header, claims(now)), DOC))
      .rejects.toMatchObject({ code: 'invalid_header' });
  });

  it('rejects non-canonical base64url segments', async () => {
    const keys = testKeys();
    const now = 1_800_000_000;
    const verifier = new PassVerifier(async () => [keys.jwk], () => now);
    const valid = keys.mintPass({ doc: DOC, iat: now, exp: now + 300 });
    const [header, payload] = valid.split('.');
    const nonCanonicalHeader = `${header}=`;
    const signature = sign(
      null,
      Buffer.from(`${nonCanonicalHeader}.${payload}`, 'ascii'),
      keys.privateKey,
    ).toString('base64url');

    await expect(verifier.verify(`${nonCanonicalHeader}.${payload}.${signature}`, DOC))
      .rejects.toMatchObject({ code: 'malformed' });
  });

  it('rejects wrong key types and malformed Ed25519 key material', async () => {
    const keys = testKeys();
    const now = 1_800_000_000;
    const signed = keys.mintPass({ doc: DOC, iat: now, exp: now + 300 });
    const wrongType = new PassVerifier(async () => [{
      ...keys.jwk,
      kty: 'RSA',
    } as never], () => now);
    const malformed = new PassVerifier(async () => [{
      ...keys.jwk,
      x: Buffer.alloc(31).toString('base64url'),
    }], () => now);

    await expect(wrongType.verify(signed, DOC)).rejects.toMatchObject({ code: 'invalid_key' });
    await expect(malformed.verify(signed, DOC)).rejects.toMatchObject({ code: 'invalid_key' });
  });

  it.each([
    ['missing', (value: Record<string, unknown>) => { delete value.jti; }],
    ['extra', (value: Record<string, unknown>) => { value.extra = true; }],
    ['ill-typed', (value: Record<string, unknown>) => { value.exp = 'later'; }],
    ['future iat', (value: Record<string, unknown>) => { value.iat = 1_800_000_001; }],
  ])('rejects %s claims', async (_label, mutate) => {
    const keys = testKeys();
    const now = 1_800_000_000;
    const verifier = new PassVerifier(async () => [keys.jwk], () => now);
    const value = claims(now);
    mutate(value);
    const signed = token(
      keys,
      { alg: 'EdDSA', typ: 'akashic-pass', kid: keys.jwk.kid },
      value,
    );

    await expect(verifier.verify(signed, DOC)).rejects.toMatchObject({ code: 'invalid_claims' });
  });

  it('accepts a newly rotated key after one unknown-kid refresh', async () => {
    const oldKeys = testKeys();
    const newKeys = testKeys();
    const now = 1_800_000_000;
    const fetchKeys = vi.fn()
      .mockResolvedValueOnce([oldKeys.jwk])
      .mockResolvedValue([newKeys.jwk, oldKeys.jwk]);
    const verifier = new PassVerifier(fetchKeys, () => now);
    await verifier.verify(
      oldKeys.mintPass({ doc: DOC, iat: now, exp: now + 300 }),
      DOC,
    );

    await expect(verifier.verify(
      newKeys.mintPass({ doc: DOC, iat: now, exp: now + 300 }),
      DOC,
    )).resolves.toMatchObject({ sub: 'test-user', doc: DOC });
    expect(fetchKeys).toHaveBeenCalledTimes(2);
  });
});
