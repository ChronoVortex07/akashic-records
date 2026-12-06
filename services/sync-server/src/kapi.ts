import { request, type ClientRequest } from 'node:http';

import { ID_PATTERN } from '@akashic-records/sync-shared';

import type { Jwk } from './passes.js';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface Editor {
  user_id: string;
  session_id: string;
}

export type StoreSnapshot = 'before-restore';

export interface PassValidation {
  sid: string;
  sub: string;
  doc: string;
  mode: 'read' | 'edit';
}

export interface ValidatedPass {
  mode: 'read' | 'edit';
  vaultId: string;
  awarenessName?: string | null;
}

export interface Kapi {
  passKeys(): Promise<Jwk[]>;
  validatePass(pass: PassValidation): Promise<ValidatedPass>;
  load(nodeId: string): Promise<Uint8Array | null>;
  store(
    nodeId: string,
    state: Uint8Array,
    editors: Editor[],
    snapshot?: StoreSnapshot,
    restore?: Editor,
  ): Promise<void>;
  cancelPendingRequests(): void;
}

export class KapiError extends Error {
  override name = 'KapiError';

  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export class KapiClient implements Kapi {
  private readonly authorization: string;
  private readonly activeRequests = new Set<ClientRequest>();

  constructor(
    private readonly socketPath: string,
    secret: Uint8Array,
    private readonly timeoutMs = 10_000,
  ) {
    this.authorization = `Bearer ${Buffer.from(secret).toString('hex')}`;
  }

  async passKeys(): Promise<Jwk[]> {
    const response = await this.call('GET', '/internal/pass-keys');
    if (response.status !== 200) throw new KapiError('pass key request failed', response.status);
    let body: unknown;
    try {
      body = JSON.parse(response.body.toString('utf8')) as unknown;
    } catch {
      throw new KapiError('pass key response was not JSON');
    }
    if (!isRecord(body) || !Array.isArray(body.keys)) {
      throw new KapiError('pass key response had the wrong shape');
    }
    return body.keys as Jwk[];
  }

  async validatePass(pass: PassValidation): Promise<ValidatedPass> {
    const body = Buffer.from(JSON.stringify(pass), 'utf8');
    const response = await this.call(
      'POST',
      '/internal/passes/validate',
      body,
      'application/json',
    );
    if (response.status !== 200) {
      throw new KapiError('pass validation failed', response.status);
    }
    let value: unknown;
    try {
      value = JSON.parse(response.body.toString('utf8')) as unknown;
    } catch {
      throw new KapiError('pass validation response was not JSON');
    }
    if (
      !isRecord(value)
      || Object.keys(value).length !== 3
      || (value.mode !== 'read' && value.mode !== 'edit')
      || typeof value.vault_id !== 'string'
      || !ID_PATTERN.test(value.vault_id)
      || (value.awareness_name !== null && typeof value.awareness_name !== 'string')
    ) {
      throw new KapiError('pass validation response had the wrong shape');
    }
    return { mode: value.mode, vaultId: value.vault_id, awarenessName: value.awareness_name };
  }

  async load(nodeId: string): Promise<Uint8Array | null> {
    const response = await this.call('POST', `/internal/documents/${nodeId}/load`);
    if (response.status === 404) return null;
    if (response.status !== 200) throw new KapiError('document load failed', response.status);
    return new Uint8Array(response.body);
  }

  async store(
    nodeId: string,
    state: Uint8Array,
    editors: Editor[],
    snapshot?: StoreSnapshot,
    restore?: Editor,
  ): Promise<void> {
    const body = Buffer.from(JSON.stringify({
      state: Buffer.from(state).toString('base64'),
      editors,
      ...(snapshot === undefined ? {} : { snapshot }),
      ...(restore === undefined ? {} : { restore }),
    }), 'utf8');
    const response = await this.call(
      'POST',
      `/internal/documents/${nodeId}/store`,
      body,
      'application/json',
    );
    if (response.status !== 204) throw new KapiError('document store failed', response.status);
  }

  cancelPendingRequests(): void {
    for (const request of this.activeRequests) {
      request.destroy(new KapiError('internal request cancelled during shutdown'));
    }
  }

  private call(
    method: string,
    path: string,
    body?: Buffer,
    contentType?: string,
  ): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = <T>(callback: (value: T) => void, value: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        this.activeRequests.delete(req);
        callback(value);
      };
      const headers: Record<string, string | number> = {
        authorization: this.authorization,
      };
      if (body !== undefined) {
        headers['content-length'] = body.length;
        headers['content-type'] = contentType ?? 'application/octet-stream';
      }
      const req = request({ socketPath: this.socketPath, method, path, headers }, (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            response.destroy(new KapiError('internal response exceeded 32 MiB'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', (error) => finish(reject, error));
        response.on('end', () => finish(resolve, {
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks, total),
        }));
      });
      const deadline = setTimeout(() => {
        req.destroy(new KapiError(`internal request timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.activeRequests.add(req);
      req.on('error', (error) => finish(reject, error));
      req.end(body);
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
