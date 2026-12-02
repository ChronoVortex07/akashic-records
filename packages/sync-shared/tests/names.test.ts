import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { CASEFOLD_TABLE } from '../src/casefoldTable.js';
import { nameKey, validateName, type NameError } from '../src/index.js';

interface NameFixture {
  valid: Array<{ name: string; key: string }>;
  invalid: Array<{ name: string; error: NameError }>;
}

const fixturePath = new URL('../../../contracts/sync/names.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as NameFixture;
const casefoldPath = new URL('../../../contracts/sync/casefold.json', import.meta.url);
const casefoldFixture = JSON.parse(readFileSync(casefoldPath, 'utf8')) as Record<string, string>;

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

describe('pinned Python case-fold contract', () => {
  it('ships exactly the generated contract table', () => {
    const numericFixture = Object.fromEntries(
      Object.entries(casefoldFixture).map(([codePoint, folded]) => [
        Number.parseInt(codePoint, 16),
        folded,
      ]),
    );
    expect(CASEFOLD_TABLE).toEqual(numericFixture);
  });

  it('folds every mapped code point', () => {
    for (const [codePoint, folded] of Object.entries(casefoldFixture)) {
      const character = String.fromCodePoint(Number.parseInt(codePoint, 16));
      expect(nameKey(character)).toBe(nameKey(folded.normalize('NFC')));
    }
  });
});
