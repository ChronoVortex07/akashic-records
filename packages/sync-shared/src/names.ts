export type NameError =
  | 'empty'
  | 'too_long'
  | 'forbidden_character'
  | 'reserved'
  | 'trailing_dot_or_space'
  | 'dot_name';

const FORBIDDEN_CHARACTERS = new Set('/\\:*?"<>|');
const RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);
const FULL_CASE_FOLDS: Readonly<Record<string, string>> = {
  ß: 'ss',
  ς: 'σ',
  ſ: 's',
  ﬀ: 'ff',
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
  ﬅ: 'st',
  ﬆ: 'st',
};

export function validateName(name: string): NameError | null {
  if (name.length === 0) return 'empty';
  if (new TextEncoder().encode(name).byteLength > 255) return 'too_long';

  for (const character of name) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint === undefined
      || codePoint < 0x20
      || codePoint === 0x7f
      || FORBIDDEN_CHARACTERS.has(character)
    ) {
      return 'forbidden_character';
    }
  }

  if (name === '.' || name === '..') return 'dot_name';
  if (name.endsWith('.') || name.endsWith(' ')) return 'trailing_dot_or_space';

  const baseName = name.split('.', 1)[0] ?? '';
  if (RESERVED_NAMES.has(baseName.toLowerCase())) return 'reserved';

  return null;
}

export function nameKey(name: string): string {
  let key = '';
  for (const character of name.normalize('NFC')) {
    const lower = character.toLowerCase();
    key += FULL_CASE_FOLDS[lower] ?? lower;
  }
  return key;
}
