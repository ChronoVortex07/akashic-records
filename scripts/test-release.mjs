import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(ROOT, 'plugins', 'core');
const ROOT_MANIFEST = join(ROOT, 'manifest.json');
const DIST_MANIFEST = join(PLUGIN, 'dist', 'akashic-records', 'manifest.json');
const DIST = join(PLUGIN, 'dist', 'akashic-records');
const originalReleaseVersion = process.env.AKASHIC_RELEASE_VERSION;
const manifestBefore = readFileSync(ROOT_MANIFEST);
const rootVersion = JSON.parse(manifestBefore).version;
const rootVersionMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(rootVersion);
assert.ok(rootVersionMatch, `root manifest version must be x.y.z, got ${rootVersion}`);

const [, rootMajorText, rootMinorText, rootPatchText] = rootVersionMatch;
const rootMajor = BigInt(rootMajorText);
const rootMinor = BigInt(rootMinorText);
const rootPatch = BigInt(rootPatchText);
const stableVersion = (major, minor, patch) => `${major}.${minor}.${patch}`;
const nextMinor = stableVersion(rootMajor, rootMinor + 1n, 0n);
const packageBeta = `${nextMinor}-beta.1`;
const existingBeta = `${nextMinor}-beta.2`;
const validDryRunBeta = `${nextMinor}-beta.3`;
const invalidPrerelease = `${nextMinor}-rc1`;

let olderCore;
if (rootPatch > 0n) olderCore = stableVersion(rootMajor, rootMinor, rootPatch - 1n);
else if (rootMinor > 0n) olderCore = stableVersion(rootMajor, rootMinor - 1n, 0n);
else if (rootMajor > 0n) olderCore = stableVersion(rootMajor - 1n, 0n, 0n);
const olderThanRootBeta = olderCore === undefined ? undefined : `${olderCore}-beta.1`;

const run = (command, args, options = {}) => spawnSync(command, args, {
  cwd: options.cwd ?? ROOT,
  encoding: 'utf8',
  env: options.env ?? process.env,
});

const output = (result) => `${result.stdout ?? ''}${result.stderr ?? ''}`;

const packageEnv = (releaseVersion) => {
  const env = { ...process.env };
  if (releaseVersion === undefined) delete env.AKASHIC_RELEASE_VERSION;
  else env.AKASHIC_RELEASE_VERSION = releaseVersion;
  return env;
};

const runPackageCheck = (releaseVersion) => run(
  process.execPath,
  ['scripts/check-package.mjs'],
  { cwd: PLUGIN, env: packageEnv(releaseVersion) },
);

const assertPackageVersion = (releaseVersion, expectedVersion) => {
  const result = runPackageCheck(releaseVersion);
  assert.equal(result.status, 0, output(result));
  const packaged = JSON.parse(readFileSync(DIST_MANIFEST, 'utf8'));
  assert.equal(packaged.version, expectedVersion);
};

const temp = mkdtempSync(join(tmpdir(), 'akashic-release-test-'));
try {
  assertPackageVersion(undefined, rootVersion);
  assert.deepEqual(readdirSync(DIST).sort(), [
    'SHA256SUMS',
    'THIRD_PARTY_NOTICES.md',
    'main.js',
    'manifest.json',
    'styles.css',
  ]);
  assert.match(readFileSync(join(DIST, 'SHA256SUMS'), 'utf8'), /  THIRD_PARTY_NOTICES\.md$/m);
  assertPackageVersion(packageBeta, packageBeta);

  const invalidPackage = runPackageCheck(invalidPrerelease);
  assert.notEqual(invalidPackage.status, 0, 'an invalid release override unexpectedly passed');
  assert.match(output(invalidPackage), /AKASHIC_RELEASE_VERSION.*x\.y\.z-beta\.N/);
  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'the packaging gate changed root manifest.json');

  const fakeGit = join(temp, 'git');
  writeFileSync(fakeGit, `#!/usr/bin/env bash
case "$1" in
  tag)
    [[ "$2" == "--list" ]] || { echo "mutating git tag called in dry-run" >&2; exit 99; }
    printf '%s\\n' '${existingBeta}'
    ;;
  rev-parse)
    exit 1
    ;;
  *)
    echo "unexpected git command in dry-run: $*" >&2
    exit 99
    ;;
esac
`);
  chmodSync(fakeGit, 0o755);
  const dryRunEnv = { ...process.env, PATH: `${temp}:${process.env.PATH ?? ''}` };
  const release = (version) => run(
    'bash',
    ['scripts/release.sh', '--dry-run', '--beta', version],
    { env: dryRunEnv },
  );

  const badVersion = release(invalidPrerelease);
  assert.equal(badVersion.status, 2, output(badVersion));
  assert.match(output(badVersion), /beta version must match/);

  if (olderThanRootBeta !== undefined) {
    const olderThanRoot = release(olderThanRootBeta);
    const olderThanRootOutput = output(olderThanRoot);
    assert.equal(olderThanRoot.status, 1, olderThanRootOutput);
    assert.ok(
      olderThanRootOutput.includes(
        `release: ${olderThanRootBeta} is not newer than manifest version ${rootVersion}`,
      ),
      olderThanRootOutput,
    );
  }

  const olderThanExistingBeta = release(packageBeta);
  const olderThanExistingBetaOutput = output(olderThanExistingBeta);
  assert.equal(olderThanExistingBeta.status, 1, olderThanExistingBetaOutput);
  assert.ok(
    olderThanExistingBetaOutput.includes(
      `release: ${packageBeta} is not newer than existing beta ${existingBeta}`,
    ),
    olderThanExistingBetaOutput,
  );

  const validDryRun = release(validDryRunBeta);
  const validDryRunOutput = output(validDryRun);
  assert.equal(validDryRun.status, 0, validDryRunOutput);
  assert.ok(
    validDryRunOutput.includes(`release: beta ${validDryRunBeta} validation passed`),
    validDryRunOutput,
  );

  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'release validation changed root manifest.json');
  console.log('release tests OK: package override, immutable root metadata, beta validation');
} finally {
  const restore = runPackageCheck(originalReleaseVersion);
  rmSync(temp, { recursive: true, force: true });
  assert.equal(restore.status, 0, `could not restore packaged output:\n${output(restore)}`);
  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'root manifest.json changed during cleanup');
}
