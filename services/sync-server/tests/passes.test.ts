import { describe, expect, it, vi } from 'vitest';

import { PassError, PassVerifier } from '../src/passes.js';
import { testKeys } from '../src/testing.js';

const DOC = 'a'.repeat(32);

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
});
