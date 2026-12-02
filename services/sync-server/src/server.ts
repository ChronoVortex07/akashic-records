import { ID_PATTERN, TEXT_KEY, applyTextDiff } from '@akashic-records/sync-shared';
import {
  Server,
  type Connection,
  type Hocuspocus,
} from '@hocuspocus/server';
import * as Y from 'yjs';

import type { SyncConfig } from './config.js';
import {
  createInternalServer,
  InternalNotFoundError,
  type KickKind,
} from './internal.js';
import type { Editor, Kapi } from './kapi.js';
import type { PassClaims, PassVerifier } from './passes.js';

interface SyncContext {
  userId?: string;
  sessionId?: string;
  mode?: 'read' | 'edit';
  exp?: number;
  internal?: boolean;
}

export interface SyncServerDependencies {
  kapi: Kapi;
  verifier: PassVerifier;
  now: () => number;
}

export interface SyncServer {
  hocuspocus: Hocuspocus<SyncContext>;
  listen(): Promise<void>;
  destroy(): Promise<void>;
  readonly url: string;
}

interface ConnectionTimers {
  expiry: ReturnType<typeof setTimeout>;
  renewal?: ReturnType<typeof setTimeout>;
}

const EXPIRED = { code: 4408, reason: 'Pass expired' };
const KICKED = { code: 4403, reason: 'Access revoked' };
const MAX_TIMER_MS = 2_147_483_647;

export function createSyncServer(
  config: SyncConfig,
  deps: SyncServerDependencies,
): SyncServer {
  const editorVersions = new Map<string, Map<string, { editor: Editor; version: number }>>();
  const connectionTimers = new Map<Connection<SyncContext>, ConnectionTimers>();
  const closedConnections = new WeakSet<Connection<SyncContext>>();
  let editorVersion = 0;
  let destroyed = false;
  let destroyPromise: Promise<void> | undefined;

  const publicServer = new Server<SyncContext>({
    port: config.port,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    debounce: 2_000,
    maxDebounce: 10_000,
    onAuthenticate: async ({ documentName, token, connectionConfig }) => {
      if (!ID_PATTERN.test(documentName)) throw null;
      let claims: PassClaims;
      try {
        claims = await deps.verifier.verify(token, documentName);
      } catch {
        throw null;
      }
      connectionConfig.readOnly = claims.mode === 'read';
      return contextFromClaims(claims);
    },
    connected: async ({ connection, context }) => {
      if (!completeContext(context)) {
        terminate(connection, EXPIRED);
        return;
      }
      schedule(connection, context.exp);
      connection.onClose(() => clearTimers(connection));
    },
    onTokenSync: async ({ token, documentName, context, connection, connectionConfig }) => {
      try {
        const claims = await deps.verifier.verify(token, documentName);
        if (claims.sub !== context.userId || claims.sid !== context.sessionId) {
          terminate(connection, EXPIRED);
          return;
        }

        const readOnly = connection.readOnly || claims.mode === 'read';
        connection.readOnly = readOnly;
        connectionConfig.readOnly = readOnly;
        connection.context = {
          ...connection.context,
          mode: readOnly ? 'read' : 'edit',
          exp: claims.exp,
        };
        schedule(connection, claims.exp);
        return { mode: connection.context.mode, exp: claims.exp };
      } catch {
        terminate(connection, EXPIRED);
        return;
      }
    },
    onLoadDocument: async ({ documentName, context }) => {
      if (!context.internal && (context.exp === undefined || context.exp <= deps.now())) throw null;
      let state: Uint8Array | null;
      try {
        state = await deps.kapi.load(documentName);
      } catch (error) {
        log('document_load_failed', { node_id: documentName, error: errorName(error) });
        throw null;
      }
      if (state === null) throw null;
      if (!context.internal && (context.exp === undefined || context.exp <= deps.now())) throw null;
      return state.length === 0 ? undefined : state;
    },
    beforeHandleMessage: async ({ connection, context }) => {
      if (closedConnections.has(connection) || !connection.document.hasConnection(connection)) {
        throw KICKED;
      }
      if (context.exp === undefined || context.exp <= deps.now()) {
        terminate(connection, EXPIRED);
        throw EXPIRED;
      }
    },
    onChange: async ({ documentName, context }) => {
      if (!completeEditorContext(context)) return;
      let editors = editorVersions.get(documentName);
      if (editors === undefined) {
        editors = new Map();
        editorVersions.set(documentName, editors);
      }
      const editor = { user_id: context.userId, session_id: context.sessionId };
      editors.set(`${context.userId}\0${context.sessionId}`, {
        editor,
        version: ++editorVersion,
      });
    },
    onStoreDocument: async ({ documentName, document }) => {
      const currentEditors = editorVersions.get(documentName);
      const snapshot = currentEditors === undefined ? [] : Array.from(currentEditors.entries());
      await deps.kapi.store(
        documentName,
        Y.encodeStateAsUpdate(document),
        snapshot.map(([, entry]) => entry.editor),
      );
      for (const [key, entry] of snapshot) {
        if (currentEditors?.get(key)?.version === entry.version) currentEditors.delete(key);
      }
      if (currentEditors?.size === 0) editorVersions.delete(documentName);
    },
    onRequest: async ({ request, response }) => {
      if (request.method === 'GET' && request.url === '/healthz') {
        const body = Buffer.from('{"status":"ok"}', 'utf8');
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-length': body.length,
        });
        response.end(body);
      } else {
        response.writeHead(404, { 'content-length': '0' });
        response.end();
      }
      throw null;
    },
  });

  function schedule(connection: Connection<SyncContext>, exp: number): void {
    clearTimers(connection);
    const remainingSeconds = Math.max(0, exp - deps.now());
    const expiry = setTimeout(() => {
      const currentExp = connection.context.exp;
      if (currentExp !== undefined && currentExp > deps.now()) {
        schedule(connection, currentExp);
        return;
      }
      connectionTimers.delete(connection);
      terminate(connection, EXPIRED);
    }, Math.min(remainingSeconds * 1_000, MAX_TIMER_MS));
    const timers: ConnectionTimers = { expiry };

    if (remainingSeconds > 60) {
      const renewalDelay = (remainingSeconds - 30) * 1_000;
      if (renewalDelay <= MAX_TIMER_MS) {
        timers.renewal = setTimeout(() => {
          if (connection.document.hasConnection(connection)) connection.requestToken();
        }, renewalDelay);
      }
    }
    connectionTimers.set(connection, timers);
  }

  function clearTimers(connection: Connection<SyncContext>): void {
    const timers = connectionTimers.get(connection);
    if (timers === undefined) return;
    clearTimeout(timers.expiry);
    if (timers.renewal !== undefined) clearTimeout(timers.renewal);
    connectionTimers.delete(connection);
  }

  function kick(kind: KickKind, id: string): number {
    const matches: Connection<SyncContext>[] = [];
    for (const document of publicServer.hocuspocus.documents.values()) {
      for (const connection of document.getConnections() as Connection<SyncContext>[]) {
        const context = connection.context;
        const matched = kind === 'node'
          ? document.name === id
          : kind === 'user'
            ? context.userId === id
            : context.sessionId === id;
        if (matched) matches.push(connection);
      }
    }
    for (const connection of matches) {
      clearTimers(connection);
      terminate(connection, KICKED);
    }
    if (matches.length > 0) log('connections_kicked', { kind, id, closed: matches.length });
    return matches.length;
  }

  function terminate(
    connection: Connection<SyncContext>,
    event: { code: number; reason: string },
  ): void {
    closedConnections.add(connection);
    terminateConnection(publicServer.hocuspocus, connection, event);
  }

  async function replaceText(nodeId: string, text: string): Promise<string> {
    const direct = await publicServer.hocuspocus
      .openDirectConnection(nodeId, { internal: true })
      .catch(() => { throw new InternalNotFoundError(); });
    let previousText = '';
    try {
      await direct.transact((document) => {
        const ytext = document.getText(TEXT_KEY);
        previousText = ytext.toString();
        applyTextDiff(ytext, text, 'replace-text');
      });
    } finally {
      await direct.disconnect();
    }
    return previousText;
  }

  const internalServer = createInternalServer(config.internalSocket, config.secret, {
    kick,
    replaceText,
  });

  const result: SyncServer = {
    hocuspocus: publicServer.hocuspocus,
    async listen() {
      await publicServer.listen();
      try {
        await internalServer.listen();
      } catch (error) {
        await publicServer.destroy();
        throw error;
      }
    },
    destroy() {
      destroyPromise ??= (async () => {
        if (destroyed) return;
        destroyed = true;
        for (const connection of connectionTimers.keys()) clearTimers(connection);
        await internalServer.destroy();
        await publicServer.destroy();
      })();
      return destroyPromise;
    },
    get url() {
      return publicServer.webSocketURL;
    },
  };
  return result;
}

function contextFromClaims(claims: PassClaims): SyncContext {
  return {
    userId: claims.sub,
    sessionId: claims.sid,
    mode: claims.mode,
    exp: claims.exp,
  };
}

function completeContext(
  context: SyncContext,
): context is SyncContext & {
  userId: string;
  sessionId: string;
  mode: 'read' | 'edit';
  exp: number;
} {
  return completeEditorContext(context)
    && (context.mode === 'read' || context.mode === 'edit')
    && typeof context.exp === 'number';
}

function completeEditorContext(
  context: SyncContext,
): context is SyncContext & { userId: string; sessionId: string } {
  return typeof context.userId === 'string' && typeof context.sessionId === 'string';
}

function terminateConnection(
  hocuspocus: Hocuspocus<SyncContext>,
  connection: Connection<SyncContext>,
  event: { code: number; reason: string },
): void {
  let sameSocketConnections = 0;
  for (const document of hocuspocus.documents.values()) {
    for (const candidate of document.getConnections()) {
      if (candidate.webSocket === connection.webSocket) sameSocketConnections += 1;
    }
  }
  if (sameSocketConnections <= 1) {
    connection.webSocket.close(event.code, event.reason);
  } else {
    connection.close(event);
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: 'info', event, ...fields }));
}
