import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(ROOT, 'plugins', 'core');
const ROOT_MANIFEST = join(ROOT, 'manifest.json');
const DIST_MANIFEST = join(PLUGIN, 'dist', 'akashic-records', 'manifest.json');
const originalReleaseVersion = process.env.AKASHIC_RELEASE_VERSION;
const manifestBefore = readFileSync(ROOT_MANIFEST);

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
  const rootVersion = JSON.parse(manifestBefore).version;
  assertPackageVersion(undefined, rootVersion);
  assertPackageVersion('0.2.0-beta.1', '0.2.0-beta.1');

  const invalidPackage = runPackageCheck('0.2.0-rc1');
  assert.notEqual(invalidPackage.status, 0, 'an invalid release override unexpectedly passed');
  assert.match(output(invalidPackage), /AKASHIC_RELEASE_VERSION.*x\.y\.z-beta\.N/);
  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'the packaging gate changed root manifest.json');

  const fakeGit = join(temp, 'git');
  writeFileSync(fakeGit, `#!/usr/bin/env bash
case "$1" in
  tag)
    [[ "$2" == "--list" ]] || { echo "mutating git tag called in dry-run" >&2; exit 99; }
    printf '%s\\n' '0.3.0-beta.2'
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

  const badVersion = release('0.2.0-rc1');
  assert.equal(badVersion.status, 2, output(badVersion));
  assert.match(output(badVersion), /beta version must match/);

  const olderThanRoot = release('0.1.1-beta.1');
  assert.equal(olderThanRoot.status, 1, output(olderThanRoot));
  assert.match(output(olderThanRoot), /not newer than manifest version 0\.1\.1/);

  const olderThanExistingBeta = release('0.3.0-beta.1');
  assert.equal(olderThanExistingBeta.status, 1, output(olderThanExistingBeta));
  assert.match(output(olderThanExistingBeta), /not newer than existing beta 0\.3\.0-beta\.2/);

  const validDryRun = release('0.3.0-beta.3');
  assert.equal(validDryRun.status, 0, output(validDryRun));
  assert.match(output(validDryRun), /beta 0\.3\.0-beta\.3 validation passed/);

  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'release validation changed root manifest.json');
  console.log('release tests OK: package override, immutable root metadata, beta validation');
} finally {
  const restore = runPackageCheck(originalReleaseVersion);
  rmSync(temp, { recursive: true, force: true });
  assert.equal(restore.status, 0, `could not restore packaged output:\n${output(restore)}`);
  assert.deepEqual(readFileSync(ROOT_MANIFEST), manifestBefore, 'root manifest.json changed during cleanup');
}
