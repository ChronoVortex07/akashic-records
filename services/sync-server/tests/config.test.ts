import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('loads raw secret bytes and defaults the public port', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-sync-config-'));
    const secretFile = join(directory, 'secret');
    const secret = Uint8Array.from([
      0x00, 0x80, 0xff, 0x0a,
      ...Array.from({ length: 28 }, (_, index) => index),
    ]);
    await writeFile(secretFile, secret);

    const config = await loadConfig({
      SYNC_INTERNAL_SOCKET: join(directory, 'sync.sock'),
      KAPI_INTERNAL_SOCKET: join(directory, 'kapi.sock'),
      SYNC_INTERNAL_SECRET_FILE: secretFile,
    });

    expect(config.port).toBe(8090);
    expect(config.secret).toEqual(Buffer.from(secret));
  });

  it('fails clearly when required configuration is absent', async () => {
    expect(() => loadConfig({})).toThrow('SYNC_INTERNAL_SOCKET');
  });
});
