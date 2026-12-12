import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Document } from '@hocuspocus/server';
import * as Y from 'yjs';

import {
  createSyncServer,
  type ConnectionTimerScheduler,
} from './server.js';
import type { Editor, Kapi, PassValidation, StoreSnapshot, ValidatedPass } from './kapi.js';
import { PassVerifier, type Jwk } from './passes.js';
import type { KickIngressKind } from './internal.js';

export interface TestKeys {
  jwk: Jwk;
  privateKey: KeyObject;
  mintPass(claims?: Record<string, unknown>): string;
}

export function testKeys(): TestKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const exported = publicKey.export({ format: 'jwk' });
  if (exported.x === undefined) throw new Error('Ed25519 export did not include x');
  const kid = createHash('sha256')
    .update(Buffer.from(exported.x, 'base64url'))
    .digest('hex')
    .slice(0, 16);
  const jwk: Jwk = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: exported.x,
    kid,
    alg: 'EdDSA',
    use: 'sig',
  };

  return {
    jwk,
    privateKey,
    mintPass(claims = {}) {
      const now = Math.floor(Date.now() / 1000);
      const header = encodeJson({ alg: 'EdDSA', typ: 'akashic-pass', kid });
      const payload = encodeJson({
        iss: 'knowledge-api',
        aud: 'akashic-sync',
        sub: 'test-user',
        sid: 'test-session',
        doc: '0'.repeat(32),
        mode: 'edit',
        iat: now,
        exp: now + 300,
        jti: randomUUID().replaceAll('-', ''),
        ...claims,
      });
      const signature = sign(null, Buffer.from(`${header}.${payload}`, 'ascii'), privateKey);
      return `${header}.${payload}.${signature.toString('base64url')}`;
    },
  };
}

export interface StoredDocument {
  nodeId: string;
  state: Uint8Array;
  editors: Editor[];
  snapshot?: StoreSnapshot;
}

export class MemoryKapi implements Kapi {
  readonly documents = new Map<string, Uint8Array>();
  readonly stores: StoredDocument[] = [];
  readonly loads: string[] = [];
  readonly validations: PassValidation[] = [];
  readonly trashedDocuments = new Set<string>();
  readonly vaults = new Map<string, string>();
  // People-list labels of a shared vault. A user absent from it validates with
  // a null label, as Python reports for an owner-only roster.
  readonly people = new Map<string, string>();
  validatePassImpl: (pass: PassValidation) => Promise<'read' | 'edit'> =
    async (pass) => pass.mode;

  constructor(public keys: Jwk[] = []) {}

  async passKeys(): Promise<Jwk[]> {
    return this.keys.map((key) => ({ ...key }));
  }

  async validatePass(pass: PassValidation): Promise<ValidatedPass> {
    this.validations.push({ ...pass });
    return {
      mode: await this.validatePassImpl(pass), rootId: this.vaults.get(pass.doc) ?? '1'.repeat(32),
      awarenessName: this.people.get(pass.sub) ?? null,
    };
  }

  async load(nodeId: string): Promise<Uint8Array | null> {
    this.loads.push(nodeId);
    if (this.trashedDocuments.has(nodeId)) return null;
    const state = this.documents.get(nodeId);
    return state === undefined ? null : new Uint8Array(state);
  }

  async store(
    nodeId: string,
    state: Uint8Array,
    editors: Editor[],
    snapshot?: StoreSnapshot,
  ): Promise<void> {
    if (!this.documents.has(nodeId)) throw new Error(`unknown test document ${nodeId}`);
    const incoming = new Uint8Array(state);
    const existing = this.documents.get(nodeId)!;
    const merged = existing.length === 0
      ? incoming
      : Y.mergeUpdates([existing, incoming]);
    this.documents.set(nodeId, merged);
    this.stores.push({
      nodeId,
      state: incoming,
      editors: editors.map((editor) => ({ ...editor })),
      ...(snapshot === undefined ? {} : { snapshot }),
    });
  }

  cancelPendingRequests(): void {
    // The in-memory implementation has no transport requests to cancel.
  }

  trash(nodeId: string): void {
    if (!this.documents.has(nodeId)) throw new Error(`unknown test document ${nodeId}`);
    this.trashedDocuments.add(nodeId);
  }

  restore(nodeId: string): void {
    this.trashedDocuments.delete(nodeId);
  }

  text(nodeId: string): string | null {
    const state = this.documents.get(nodeId);
    if (state === undefined) return null;
    const document = new Y.Doc();
    if (state.length > 0) Y.applyUpdate(document, state);
    const text = document.getText('content').toString();
    document.destroy();
    return text;
  }

  async waitForStores(count: number, timeout = 4_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (this.stores.length < count) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${count} stores`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

export interface TestServer {
  url: string;
  kapi: MemoryKapi;
  keys: TestKeys;
  internalSocketPath: string;
  kick(kind: KickIngressKind, id: string): Promise<{ closed: number }>;
  flush(nodeId: string): Promise<{ text: string }>;
  flushDirty(nodeIds: readonly string[]): Promise<void>;
  replaceText(nodeId: string, text: string): Promise<{ previous_text: string }>;
  loadedDocument(nodeId: string): Document | undefined;
  isDocumentLoaded(nodeId: string): boolean;
  directConnectionCount(nodeId: string): number;
  liveText(nodeId: string): string | null;
  shutdownState(): { pendingStores: number; trackedTimers: number; loadedDocuments: number };
  stop(): Promise<void>;
}

export async function startTestServer(
  options: {
    kapi?: MemoryKapi;
    keys?: TestKeys;
    now?: () => number;
    connectionTimerScheduler?: ConnectionTimerScheduler;
    kapiTimeoutMs?: number;
    shutdownStoreWaitMs?: number;
  } = {},
): Promise<TestServer> {
  const directory = await mkdtemp(join(tmpdir(), 'akashic-sync-test-'));
  const internalSocketPath = join(directory, 'sync.sock');
  const secret = randomBytes(32);
  const keys = options.keys ?? testKeys();
  const kapi = options.kapi ?? new MemoryKapi([keys.jwk]);
  const verifier = new PassVerifier(() => kapi.passKeys(), options.now ?? (() => Date.now() / 1000));
  const sync = createSyncServer(
    {
      port: 0,
      host: '127.0.0.1',
      internalSocket: internalSocketPath,
      kapiSocket: join(directory, 'kapi.sock'),
      kapiTimeoutMs: options.kapiTimeoutMs ?? 10_000,
      secret,
    },
    {
      kapi,
      verifier,
      now: options.now ?? (() => Date.now() / 1000),
      connectionTimerScheduler: options.connectionTimerScheduler,
      shutdownStoreWaitMs: options.shutdownStoreWaitMs,
    },
  );
  await sync.listen();
  let stopped = false;

  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const encoded = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise<T>((resolve, reject) => {
      const req = request({
        socketPath: internalSocketPath,
        method: 'POST',
        path,
        headers: {
          authorization: `Bearer ${secret.toString('hex')}`,
          'content-type': 'application/json',
          'content-length': encoded.length,
        },
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`internal request failed with ${response.statusCode}`));
            return;
          }
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
        });
      });
      req.on('error', reject);
      req.end(encoded);
    });
  };

  return {
    url: sync.url,
    kapi,
    keys,
    internalSocketPath,
    kick: (kind, id) => post('/kick', { kind, id }),
    flush: (nodeId) => post(`/documents/${nodeId}/flush`, {}),
    flushDirty: async (nodeIds) => {
      await post('/documents/flush-dirty', { node_ids: nodeIds });
    },
    replaceText: (nodeId, text) => post(`/documents/${nodeId}/replace-text`, {
      text, user_id: 'user-1', session_id: 'session-1',
    }),
    loadedDocument: (nodeId) => sync.hocuspocus.documents.get(nodeId),
    isDocumentLoaded: (nodeId) => sync.hocuspocus.documents.has(nodeId),
    directConnectionCount: (nodeId) => (
      sync.hocuspocus.documents.get(nodeId)?.directConnectionsCount ?? 0
    ),
    liveText: (nodeId) => sync.hocuspocus.documents.get(nodeId)?.getText('content').toString() ?? null,
    shutdownState: () => sync.shutdownState(),
    async stop() {
      if (stopped) return;
      stopped = true;
      await sync.destroy();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
