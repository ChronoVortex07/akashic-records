import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { KapiClient } from '../src/kapi.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('KapiClient', () => {
  it.each(['read', 'edit'])('validates %s passes with the authoritative vault id', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-kapi-validation-'));
    const socketPath = join(directory, 'kapi.sock');
    let payload: unknown = { mode, vault_id: 'a'.repeat(32), awareness_name: null };
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    });
    const client = new KapiClient(socketPath, Buffer.alloc(32, 1));
    const validation = { sid: 's', sub: 'u', doc: 'b'.repeat(32), mode: 'edit' as const };
    await expect(client.validatePass(validation)).resolves.toEqual({ mode, vaultId: 'a'.repeat(32), awarenessName: null });
    for (const invalid of [
      { mode }, { mode, vault_id: null }, { mode, vault_id: 'a'.repeat(31) },
      { mode, vault_id: 'A'.repeat(32) }, { mode, vault_id: 'z'.repeat(32) },
      { mode: 'owner', vault_id: 'a'.repeat(32) },
      { mode, vault_id: 'a'.repeat(32), extra: true },
    ]) {
      payload = invalid;
      await expect(client.validatePass(validation)).rejects.toThrow('wrong shape');
    }
  });

  it('destroys and rejects a Python request at its overall deadline', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-kapi-timeout-'));
    const socketPath = join(directory, 'kapi.sock');
    const server = createServer(() => {
      // Accept the request and deliberately never produce a response.
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    });

    const client = new KapiClient(socketPath, Buffer.alloc(32, 1), 75);
    const started = Date.now();
    await expect(client.passKeys()).rejects.toThrow('timed out');
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
