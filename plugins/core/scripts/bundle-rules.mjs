const ALLOWED_REQUIRES = new Set(['obsidian', '@codemirror/state', '@codemirror/view']);
const MAX_BUNDLE_BYTES = 1_000_000;

/** Return every release-blocking bundle problem found in the generated source. */
export function checkBundle(source) {
  const failures = [];
  const required = [...source.matchAll(/require\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map((match) => match[1]);
  const disallowed = [...new Set(required.filter((module) => !ALLOWED_REQUIRES.has(module)))];
  if (disallowed.length > 0) {
    failures.push(`bundle requires unsupported modules (desktop-only/unsupported on mobile): ${disallowed.join(', ')}`);
  }
  if (/\bprocess\.(env|platform|versions)\b/.test(source)) failures.push('bundle references Node "process" APIs');
  if (/sourceMappingURL=data:/.test(source)) failures.push('production bundle must not inline a source map');
  if (new TextEncoder().encode(source).byteLength >= MAX_BUNDLE_BYTES) {
    failures.push('bundle unexpectedly large (>=1000 KB)');
  }
  return failures;
}
