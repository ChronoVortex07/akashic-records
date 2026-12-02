import { describe, expect, it } from 'vitest';

// @ts-expect-error The production packaging helper is an intentionally plain Node ESM module.
import { checkBundle } from '../scripts/bundle-rules.mjs';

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
});
