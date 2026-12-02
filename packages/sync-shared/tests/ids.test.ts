import { describe, expect, it } from 'vitest';

import { ID_PATTERN, newId } from '../src/index.js';

describe('sync ids', () => {
  it('creates 16-byte lowercase hexadecimal ids', () => {
    const ids = Array.from({ length: 100 }, () => newId());

    expect(ids.every((id) => ID_PATTERN.test(id))).toBe(true);
    expect(new Set(ids)).toHaveLength(ids.length);
  });

  it('rejects malformed ids', () => {
    expect(ID_PATTERN.test('a'.repeat(31))).toBe(false);
    expect(ID_PATTERN.test('a'.repeat(33))).toBe(false);
    expect(ID_PATTERN.test('A'.repeat(32))).toBe(false);
    expect(ID_PATTERN.test('g'.repeat(32))).toBe(false);
  });
});
