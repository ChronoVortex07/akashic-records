// Packaging gate: validates release metadata and the built bundle, then assembles
// dist/akashic-records/{manifest.json,main.js,styles.css,THIRD_PARTY_NOTICES.md} plus SHA256SUMS.
// manifest.json and versions.json live at the REPOSITORY ROOT: the Obsidian community directory reads
// them there. Stable packages copy that manifest byte-for-byte; beta packages replace only its version in dist.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBundle } from './bundle-rules.mjs';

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
  failures.push(...checkBundle(bundle));
}

const noticesPath = join(ROOT, 'THIRD_PARTY_NOTICES.md');
check(existsSync(noticesPath), 'THIRD_PARTY_NOTICES.md must exist at the repository root');
if (existsSync(noticesPath)) {
  const notices = readFileSync(noticesPath, 'utf8');
  for (const [packageName, version, license] of [
    ['yjs', '13.6.33', 'MIT'],
    ['y-protocols', '1.0.7', 'MIT'],
    ['lib0', '0.2.120', 'MIT'],
    ['isomorphic.js', '0.2.5', 'MIT'],
    ['y-codemirror.next', '0.3.6', 'MIT'],
    ['@hocuspocus/provider', '4.9.0', 'MIT'],
    ['@hocuspocus/common', '4.9.0', 'MIT'],
    ['@lifeomic/attempt', '3.1.0', 'MIT'],
    ['fast-diff', '1.3.0', 'Apache-2.0'],
    ['fflate', '0.8.3', 'MIT'],
    ['@akashic-records/sync-shared', '0.1.0', 'MIT'],
  ]) {
    check(notices.includes(`| ${packageName} | ${version} | ${license} |`),
      `THIRD_PARTY_NOTICES.md must list ${packageName} ${version} (${license})`);
  }
  check(notices.includes('MIT License') && notices.includes('Permission is hereby granted'),
    'THIRD_PARTY_NOTICES.md must contain the MIT license text');
  check(notices.includes('Apache License') && notices.includes('Version 2.0, January 2004'),
    'THIRD_PARTY_NOTICES.md must contain the Apache-2.0 license text');
}

if (failures.length) {
  console.error('package check FAILED:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}

const out = join('dist', manifest.id);
rmSync('dist', { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const sums = [];
for (const [file, src] of [
  ['manifest.json', rootManifestPath],
  ['main.js', 'main.js'],
  ['styles.css', 'styles.css'],
  ['THIRD_PARTY_NOTICES.md', noticesPath],
]) {
  const contents = file === 'manifest.json' && hasReleaseVersion
    ? Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)
    : readFileSync(src);
  if (file === 'manifest.json' && hasReleaseVersion) writeFileSync(join(out, file), contents);
  else copyFileSync(src, join(out, file));
  sums.push(`${createHash('sha256').update(contents).digest('hex')}  ${file}`);
}
writeFileSync(join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`package check OK: ${manifest.id} ${manifest.version} (minAppVersion ${manifest.minAppVersion}, desktop+mobile) -> ${out}`);
