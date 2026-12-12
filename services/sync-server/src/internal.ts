import { timingSafeEqual } from 'node:crypto';
import { chmod, lstat, unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';

import { ID_PATTERN } from '@akashic-records/sync-shared';

import { log } from './logger.js';
import type { Editor } from './kapi.js';

export type KickKind = 'session' | 'user' | 'node' | 'user_root';
export type KickIngressKind = KickKind | 'user_vault';

export interface InternalHandlers {
  kick(kind: KickKind, id: string): number;
  flush(nodeId: string): Promise<string>;
  flushDirty(nodeIds: readonly string[]): Promise<void>;
  replaceText(nodeId: string, text: string, actor: Editor): Promise<string>;
}

export interface InternalServer {
  listen(): Promise<void>;
  destroy(): Promise<void>;
}

export class InternalNotFoundError extends Error {}
export class InternalUnavailableError extends Error {}
export class InternalForbiddenError extends Error {}

const MAX_BODY_BYTES = 32 * 1024 * 1024;

export function createInternalServer(
  socketPath: string,
  secret: Uint8Array,
  handlers: InternalHandlers,
): InternalServer {
  const expected = Buffer.from(`Bearer ${Buffer.from(secret).toString('hex')}`, 'ascii');
  const server = createServer(async (request, response) => {
    try {
      if (!authorized(request, expected)) {
        bare(response, 404);
        return;
      }

      const url = new URL(request.url ?? '/', 'http://internal');
      if (request.method === 'POST' && url.pathname === '/kick') {
        const body = await readJson(request);
        if (
          !isRecord(body)
          || Object.keys(body).length !== 2
          || (body.kind !== 'session' && body.kind !== 'user' && body.kind !== 'node'
            && body.kind !== 'user_root' && body.kind !== 'user_vault')
          || typeof body.id !== 'string'
          || body.id.length === 0
          || ((body.kind === 'user_root' || body.kind === 'user_vault')
            && !/^[0-9a-f]{32}:[0-9a-f]{32}$/.test(body.id))
        ) {
          bare(response, 422);
          return;
        }
        const kind: KickKind = body.kind === 'user_vault' ? 'user_root' : body.kind;
        json(response, 200, { closed: handlers.kick(kind, body.id) });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/documents/flush-dirty') {
        const body = await readJson(request);
        if (!isRecord(body) || Object.keys(body).length !== 1 || !Array.isArray(body.node_ids)
          || !body.node_ids.every((id) => typeof id === 'string' && ID_PATTERN.test(id))) {
          bare(response, 422);
          return;
        }
        await handlers.flushDirty([...new Set<string>(body.node_ids)]);
        json(response, 200, {});
        return;
      }

      const match = /^\/documents\/([0-9a-f]{32})\/replace-text$/.exec(url.pathname);
      if (request.method === 'POST' && match !== null) {
        const body = await readJson(request);
        if (!isRecord(body) || Object.keys(body).length !== 3 || typeof body.text !== 'string'
          || typeof body.user_id !== 'string' || !body.user_id
          || typeof body.session_id !== 'string' || !body.session_id) {
          bare(response, 422);
          return;
        }
        const previousText = await handlers.replaceText(match[1]!, body.text, {
          user_id: body.user_id, session_id: body.session_id,
        });
        json(response, 200, { previous_text: previousText });
        return;
      }

      const flushMatch = /^\/documents\/([0-9a-f]{32})\/flush$/.exec(url.pathname);
      if (request.method === 'POST' && flushMatch !== null) {
        const text = await handlers.flush(flushMatch[1]!);
        json(response, 200, { text });
        return;
      }

      bare(response, 404);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        bare(response, 413);
      } else if (error instanceof InternalNotFoundError) {
        bare(response, 404);
      } else if (error instanceof InternalUnavailableError) {
        bare(response, 503);
      } else if (error instanceof InternalForbiddenError) {
        bare(response, 403);
      } else if (error instanceof SyntaxError) {
        bare(response, 422);
      } else {
        log('internal_request_failed', { error: errorName(error) }, 'error');
        bare(response, 500);
      }
    }
  });

  let listening = false;
  return {
    listen: async () => {
      await prepareSocketPath(socketPath);
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once('error', onError);
        const previousUmask = process.umask(0o117);
        try {
          server.listen(socketPath, () => {
            void (async () => {
              try {
                await chmod(socketPath, 0o660);
                server.off('error', onError);
                listening = true;
                resolve();
              } catch (error) {
                reject(error);
              }
            })();
          });
        } finally {
          process.umask(previousUmask);
        }
      });
    },
    destroy: () => new Promise<void>((resolve, reject) => {
      if (!listening) {
        resolve();
        return;
      }
      server.close((error) => {
        listening = false;
        if (error === undefined) resolve();
        else reject(error);
      });
    }),
  };
}

function authorized(request: IncomingMessage, expected: Buffer): boolean {
  const values: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === 'authorization') {
      values.push(request.rawHeaders[index + 1] ?? '');
    }
  }
  if (values.length !== 1) return false;
  const actual = Buffer.from(values[0]!, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
}

class BodyTooLargeError extends Error {}

function bare(response: ServerResponse, status: number): void {
  if (response.headersSent || response.writableEnded) return;
  response.writeHead(status, { 'content-length': '0' });
  response.end();
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': body.length,
  });
  response.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  let existing;
  try {
    existing = await lstat(socketPath);
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return;
    throw error;
  }
  if (!existing.isSocket()) {
    throw new Error('SYNC_INTERNAL_SOCKET exists and is not a socket');
  }
  if (await socketAcceptsConnections(socketPath)) {
    throw new Error('SYNC_INTERNAL_SOCKET is already accepting connections');
  }
  await unlink(socketPath);
}

function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      socket.destroy();
      if (isNodeError(error, 'ECONNREFUSED')) resolve(false);
      else reject(error);
    });
  });
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
