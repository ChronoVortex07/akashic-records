import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { describe, expect, it, vi } from 'vitest';

import { createInternalServer, InternalUnavailableError } from '../src/internal.js';

const DOC_A = 'a'.repeat(32);
const DOC_B = 'b'.repeat(32);

describe('internal Unix socket', () => {
  it('flush-dirty authenticates and accepts only document ids', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-flush-dirty-'));
    const socketPath = join(directory, 'sync.sock');
    const secret = randomBytes(32);
    const flushDirty = vi.fn(async (_nodeIds: readonly string[]) => {});
    const internal = createInternalServer(socketPath, secret, {
      kick: () => 0,
      flush: async () => '',
      flushDirty,
      replaceText: async () => '',
    });
    const path = '/documents/flush-dirty';
    try {
      await internal.listen();
      expect((await post(socketPath, randomBytes(32), path, { node_ids: [DOC_A] })).status).toBe(404);
      for (const body of [
        { node_ids: ['bad'] }, { node_ids: [DOC_A, DOC_B.toUpperCase()] },
        { node_ids: [42] }, { node_ids: DOC_A }, { node_ids: [], root_id: DOC_A }, {},
      ]) {
        expect((await post(socketPath, secret, path, body)).status).toBe(422);
      }
      expect(flushDirty).not.toHaveBeenCalled();
      expect(await post(socketPath, secret, path, { node_ids: [DOC_A, DOC_B] }))
        .toEqual({ status: 200, body: '{}' });
      expect(flushDirty).toHaveBeenCalledWith([DOC_A, DOC_B]);
      expect((await post(socketPath, secret, path, { node_ids: [DOC_A, DOC_B, DOC_A] })).status).toBe(200);
      expect(flushDirty).toHaveBeenLastCalledWith([DOC_A, DOC_B]);
      expect((await post(socketPath, secret, path, { node_ids: [] })).status).toBe(200);
      flushDirty.mockRejectedValueOnce(new InternalUnavailableError());
      expect((await post(socketPath, secret, path, { node_ids: [DOC_A] })).status).toBe(503);
    } finally {
      await internal.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['user_root', 'user_vault'] as const)(
    'accepts %s and dispatches the canonical user_root kind',
    async (kind) => {
      const directory = await mkdtemp(join(tmpdir(), 'akashic-root-kick-'));
      const socketPath = join(directory, 'sync.sock');
      const secret = randomBytes(32);
      const calls: Array<[string, string]> = [];
      const internal = createInternalServer(socketPath, secret, {
        kick: (receivedKind, id) => {
          calls.push([receivedKind, id]);
          return 1;
        },
        flush: async () => '',
        flushDirty: vi.fn(async () => {}),
        replaceText: async () => '',
      });
      try {
        await internal.listen();
        const id = `${'1'.repeat(32)}:${'2'.repeat(32)}`;
        const response = await post(socketPath, secret, '/kick', { kind, id });
        expect(response.status).toBe(200);
        expect(response.body).toBe('{"closed":1}');
        expect(calls).toEqual([['user_root', id]]);
      } finally {
        await internal.destroy();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('reclaims a socket left by an unclean stop and applies mode 0660', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-internal-socket-'));
    const socketPath = join(directory, 'sync.sock');
    const childScript = [
      "import { createServer } from 'node:net';",
      'const server = createServer();',
      "server.listen(process.argv[1], () => process.stdout.write('ready\\n'));",
      'setInterval(() => {}, 1000);',
    ].join('');
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, socketPath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
    });
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    expect((await lstat(socketPath)).isSocket()).toBe(true);

    const secret = randomBytes(32);
    const internal = createInternalServer(socketPath, secret, {
      kick: () => 0,
      flush: async () => '',
      flushDirty: vi.fn(async () => {}),
      replaceText: async () => '',
    });
    try {
      await internal.listen();
      expect((await lstat(socketPath)).mode & 0o777).toBe(0o660);
      const response = await post(socketPath, secret, '/kick', { kind: 'node', id: 'a'.repeat(32) });
      expect(response.status).toBe(200);
    } finally {
      await internal.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses to unlink a socket that is still accepting connections', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'akashic-active-internal-socket-'));
    const socketPath = join(directory, 'sync.sock');
    const active = createNetServer((socket) => socket.end());
    await new Promise<void>((resolve, reject) => {
      active.once('error', reject);
      active.listen(socketPath, resolve);
    });
    const attempted = createInternalServer(socketPath, randomBytes(32), {
      kick: () => 0,
      flush: async () => '',
      flushDirty: vi.fn(async () => {}),
      replaceText: async () => '',
    });
    try {
      await expect(attempted.listen()).rejects.toThrow('already accepting connections');
      await new Promise<void>((resolve, reject) => {
        const socket = connect(socketPath);
        socket.once('connect', () => {
          socket.destroy();
          resolve();
        });
        socket.once('error', reject);
      });
    } finally {
      await attempted.destroy();
      await new Promise<void>((resolve) => active.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });
});

async function post(
  socketPath: string,
  secret: Buffer,
  path: string,
  value: unknown,
): Promise<{ status: number; body: string }> {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      method: 'POST',
      path,
      headers: {
        authorization: `Bearer ${secret.toString('hex')}`,
        'content-type': 'application/json',
        'content-length': body.length,
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
