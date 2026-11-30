// Packaging gate: validates release metadata and the built bundle, then assembles
// dist/learning-suite-core/{manifest.json,main.js,styles.css} plus SHA256SUMS.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

const manifest = read('manifest.json');
const versions = read('versions.json');
const pkg = read('package.json');

check(manifest.id === 'learning-suite-core', 'manifest.id must be learning-suite-core');
check(/^[a-z0-9-]+$/.test(manifest.id) && !manifest.id.includes('obsidian'), 'manifest.id must be [a-z0-9-] and not contain "obsidian"');
check(manifest.isDesktopOnly === false, 'manifest.isDesktopOnly must be false (mobile support is required)');
check(/^\d+\.\d+\.\d+$/.test(manifest.version), 'manifest.version must be x.y.z');
check(manifest.version === pkg.version, `manifest.version ${manifest.version} != package.json version ${pkg.version}`);
check(versions[manifest.version] === manifest.minAppVersion, 'versions.json must map the manifest version to minAppVersion');
check(pkg.devDependencies?.obsidian === manifest.minAppVersion,
  `obsidian typings (${pkg.devDependencies?.obsidian}) must be pinned to minAppVersion (${manifest.minAppVersion}) so newer APIs fail to compile`);
for (const key of ['name', 'description', 'author', 'minAppVersion']) check(typeof manifest[key] === 'string' && manifest[key], `manifest.${key} missing`);

check(existsSync('main.js'), 'main.js not built');
if (existsSync('main.js')) {
  const bundle = readFileSync('main.js', 'utf8');
  const required = [...bundle.matchAll(/require\(\s*["'`]([^"'`]+)["'`]\s*\)/g)].map((m) => m[1]);
  const disallowed = [...new Set(required.filter((r) => r !== 'obsidian'))];
  check(disallowed.length === 0, `bundle requires modules other than "obsidian" (desktop-only/unsupported on mobile): ${disallowed.join(', ')}`);
  check(!/\bprocess\.(env|platform|versions)\b/.test(bundle), 'bundle references Node "process" APIs');
  check(!/sourceMappingURL=data:/.test(bundle), 'production bundle must not inline a source map');
  check(statSync('main.js').size < 200_000, 'bundle unexpectedly large (>200 KB)');
}

if (failures.length) {
  console.error('package check FAILED:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}

const out = join('dist', manifest.id);
rmSync('dist', { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const sums = [];
for (const file of ['manifest.json', 'main.js', 'styles.css']) {
  copyFileSync(file, join(out, file));
  sums.push(`${createHash('sha256').update(readFileSync(file)).digest('hex')}  ${file}`);
}
writeFileSync(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`package check OK: ${manifest.id} ${manifest.version} (minAppVersion ${manifest.minAppVersion}, desktop+mobile) -> ${out}`);
