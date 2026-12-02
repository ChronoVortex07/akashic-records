import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { nameKey, validateName, type NameError } from '../src/index.js';

interface NameFixture {
  valid: Array<{ name: string; key: string }>;
  invalid: Array<{ name: string; error: NameError }>;
}

const fixturePath = new URL('../../../contracts/sync/names.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as NameFixture;

describe('shared name contract', () => {
  for (const { name, key } of fixture.valid) {
    it(`accepts and keys ${JSON.stringify(name)}`, () => {
      expect(validateName(name)).toBeNull();
      expect(nameKey(name)).toBe(key);
    });
  }

  for (const { name, error } of fixture.invalid) {
    it(`rejects ${JSON.stringify(name)} as ${error}`, () => {
      expect(validateName(name)).toBe(error);
    });
  }
});
