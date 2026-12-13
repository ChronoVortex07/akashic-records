import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/** Run both real entry points up to the first container build. */
function select(script: string, selection: string) {
  const root = mkdtempSync(join(tmpdir(), 'akashic-suites-'));
  try {
    const scripts = join(root, 'scripts');
    mkdirSync(scripts);
    for (const name of ['check.sh', 'e2e.sh']) {
      copyFileSync(join(__dirname, '../../../scripts', name), join(scripts, name));
    }
    for (const name of ['plugin.sh', 'test-backend.sh']) {
      writeFileSync(join(scripts, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    writeFileSync(join(root, 'docker'), '#!/bin/sh\nexit 78\n', { mode: 0o755 });
    return spawnSync('bash', [join(scripts, script)], {
      cwd: root, encoding: 'utf8', env: { PATH: root + ':' + process.env.PATH, E2E_SUITES: selection },
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

it('the full gate ignores an exported diagnostic suite filter', () => {
  const run = select('check.sh', 'sharing');
  expect(run.status).toBe(78);
  expect(run.stdout).toContain('Live suites: live sharing sync files roots nesting');
});

it('direct live runs print the requested diagnostic suites', () => {
  const run = select('e2e.sh', 'sharing nesting');
  expect(run.status).toBe(78);
  expect(run.stdout).toContain('Live suites: sharing nesting');
});

it.each(['sharing\nnesting', 'sharing\r\nnesting', 'sharing\ninvalid', '  ', 'unknown'])(
  'rejects incomplete or invalid suite selection %j before building', (selection) => {
    const run = select('e2e.sh', selection);
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/FAIL: .*E2E/);
  },
);
