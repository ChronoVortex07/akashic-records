import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type KickKind = 'session' | 'user' | 'node';

export interface InternalHandlers {
  kick(kind: KickKind, id: string): number;
  replaceText(nodeId: string, text: string): Promise<string>;
}

export interface InternalServer {
  listen(): Promise<void>;
  destroy(): Promise<void>;
}

export class InternalNotFoundError extends Error {}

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
          || (body.kind !== 'session' && body.kind !== 'user' && body.kind !== 'node')
          || typeof body.id !== 'string'
          || body.id.length === 0
        ) {
          bare(response, 422);
          return;
        }
        json(response, 200, { closed: handlers.kick(body.kind, body.id) });
        return;
      }

      const match = /^\/documents\/([0-9a-f]{32})\/replace-text$/.exec(url.pathname);
      if (request.method === 'POST' && match !== null) {
        const body = await readJson(request);
        if (!isRecord(body) || Object.keys(body).length !== 1 || typeof body.text !== 'string') {
          bare(response, 422);
          return;
        }
        const previousText = await handlers.replaceText(match[1]!, body.text);
        json(response, 200, { previous_text: previousText });
        return;
      }

      bare(response, 404);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        bare(response, 413);
      } else if (error instanceof InternalNotFoundError) {
        bare(response, 404);
      } else if (error instanceof SyntaxError) {
        bare(response, 422);
      } else {
        log('internal_request_failed', { error: errorName(error) });
        bare(response, 500);
      }
    }
  });

  let listening = false;
  return {
    listen: () => new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once('error', onError);
      server.listen(socketPath, () => {
        server.off('error', onError);
        listening = true;
        resolve();
      });
    }),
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

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ level: 'error', event, ...fields }));
}
