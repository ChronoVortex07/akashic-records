// Packaging gate: validates release metadata and the built bundle, then assembles
// dist/akashic-records/{manifest.json,main.js,styles.css} plus SHA256SUMS.
// manifest.json and versions.json live at the REPOSITORY ROOT: the Obsidian community directory reads
// them there. Stable packages copy that manifest byte-for-byte; beta packages replace only its version in dist.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));

const ROOT = '../..';
const rootManifestPath = join(ROOT, 'manifest.json');
const rootManifest = read(rootManifestPath);
const versions = read(join(ROOT, 'versions.json'));
const pkg = read('package.json');
const hasReleaseVersion = Object.hasOwn(process.env, 'AKASHIC_RELEASE_VERSION');
const releaseVersion = process.env.AKASHIC_RELEASE_VERSION;
const betaVersionPattern = /^\d+\.\d+\.\d+-beta\.\d+$/;
if (hasReleaseVersion) {
  check(betaVersionPattern.test(releaseVersion ?? ''), 'AKASHIC_RELEASE_VERSION must match x.y.z-beta.N');
}
const manifest = hasReleaseVersion ? { ...rootManifest, version: releaseVersion } : rootManifest;

check(manifest.id === 'akashic-records', 'manifest.id must be akashic-records');
check(/^[a-z0-9-]+$/.test(manifest.id) && !manifest.id.includes('obsidian'), 'manifest.id must be [a-z0-9-] and not contain "obsidian"');
check(manifest.isDesktopOnly === false, 'manifest.isDesktopOnly must be false (mobile support is required)');
check(/^\d+\.\d+\.\d+$/.test(rootManifest.version), 'manifest.version must be x.y.z (the only format the directory accepts)');
const d = manifest.description ?? '';
check(d.length > 0 && d.length <= 250, 'description must be 1-250 characters (directory rule)');
check(d.endsWith('.'), 'description must end with a period (directory rule)');
check(!/^this (is a )?plugin/i.test(d), 'description must not start with "This plugin" (directory rule)');
check(!/\p{Extended_Pictographic}/u.test(d), 'description must not contain emoji (directory rule)');
check(existsSync(join(ROOT, 'LICENSE')) && existsSync(join(ROOT, 'README.md')), 'LICENSE and README.md must exist at the repository root (directory rule)');
check(rootManifest.version === pkg.version, `manifest.version ${rootManifest.version} != package.json version ${pkg.version}`);
if (!hasReleaseVersion) {
  check(versions[rootManifest.version] === rootManifest.minAppVersion, 'versions.json must map the manifest version to minAppVersion');
}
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
for (const [file, src] of [['manifest.json', rootManifestPath], ['main.js', 'main.js'], ['styles.css', 'styles.css']]) {
  const contents = file === 'manifest.json' && hasReleaseVersion
    ? Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    : readFileSync(src);
  if (file === 'manifest.json' && hasReleaseVersion) writeFileSync(join(out, file), contents);
  else copyFileSync(src, join(out, file));
  sums.push(`${createHash('sha256').update(contents).digest('hex')}  ${file}`);
}
writeFileSync(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`package check OK: ${manifest.id} ${manifest.version} (minAppVersion ${manifest.minAppVersion}, desktop+mobile) -> ${out}`);
