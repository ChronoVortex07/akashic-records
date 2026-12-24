import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// @ts-expect-error The production packaging helper is an intentionally plain Node ESM module.
import { checkBundle } from '../scripts/bundle-rules.mjs';

// @ts-expect-error The production notice generator is an intentionally plain Node ESM module.
import { checkThirdPartyNotices, generateThirdPartyNotices } from '../scripts/gen-notices.mjs';

describe('bundle rules', () => {
  it('rejects a Node built-in require', () => {
    expect(checkBundle('const fs = require("fs");')).toEqual([
      'bundle requires unsupported modules (desktop-only/unsupported on mobile): fs',
    ]);
  });

  it('allows CodeMirror modules provided by Obsidian', () => {
    expect(checkBundle('const view = require("@codemirror/view");')).toEqual([]);
  });

  it('rejects Node process APIs', () => {
    expect(checkBundle('const mode = process.env.NODE_ENV;')).toEqual([
      'bundle references Node "process" APIs',
    ]);
  });

  it('rejects an inline source map', () => {
    expect(checkBundle('//# sourceMappingURL=data:application/json;base64,e30=')).toEqual([
      'production bundle must not inline a source map',
    ]);
  });

  it('allows a bundle just under the 1 MB guard and rejects one at it (owner ruling 2026-12-24, beta.5)', () => {
    expect(checkBundle('a'.repeat(999_999))).toEqual([]);
    expect(checkBundle('a'.repeat(1_000_000))).toEqual(['bundle unexpectedly large (>=1000 KB)']);
  });
});

describe('third-party notices gate', () => {
  it('rejects a notice with part of one package license removed', () => {
    const notices = readFileSync(join(__dirname, '../../../THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).toBe(generateThirdPartyNotices());
    const licenseFragment = 'Permission is hereby granted, free of charge, to any person obtaining a copy';
    expect(notices).toContain(licenseFragment);

    const truncated = notices.replace(licenseFragment, '');

    expect(checkThirdPartyNotices(truncated)).toEqual([
      'THIRD_PARTY_NOTICES.md is stale or incomplete; regenerate it with plugins/core/scripts/gen-notices.mjs',
    ]);
  });
});
