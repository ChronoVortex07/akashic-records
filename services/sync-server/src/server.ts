import { ID_PATTERN, TEXT_KEY, applyTextDiff } from '@akashic-records/sync-shared';
import {
  Server,
  type Connection,
  type Document,
  type Hocuspocus,
} from '@hocuspocus/server';
import * as Y from 'yjs';

import type { SyncConfig } from './config.js';
import {
  createInternalServer,
  InternalNotFoundError,
  InternalUnavailableError,
  type KickKind,
} from './internal.js';
import type { Editor, Kapi } from './kapi.js';
import { log } from './logger.js';
import type { PassClaims, PassVerifier } from './passes.js';

interface SyncContext {
  userId?: string;
  sessionId?: string;
  mode?: 'read' | 'edit';
  exp?: number;
  admissionId?: string;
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

interface PendingAdmission {
  id: string;
  nodeId: string;
  userId: string;
  sessionId: string;
  revoked: boolean;
  cleanup: ReturnType<typeof setTimeout>;
}

interface PendingStore {
  document: Document;
  delayMs: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
}

const EXPIRED = { code: 4408, reason: 'pass-expired' } as const;
const KICKED = { code: 4403, reason: 'access-revoked' } as const;
const MAX_TIMER_MS = 2_147_483_647;
const STORE_RETRY_INITIAL_MS = 1_000;
const STORE_RETRY_MAX_MS = 60_000;
const SHUTDOWN_STORE_WAIT_MS = 10_000;

export function createSyncServer(
  config: SyncConfig,
  deps: SyncServerDependencies,
): SyncServer {
  const editorVersions = new Map<string, Map<string, { editor: Editor; version: number }>>();
  const connectionTimers = new Map<Connection<SyncContext>, ConnectionTimers>();
  const closedConnections = new WeakSet<Connection<SyncContext>>();
  const pendingAdmissions = new Map<string, PendingAdmission>();
  const revokedAdmissions = new Set<string>();
  const pendingStores = new Map<string, PendingStore>();
  let editorVersion = 0;
  let admissionVersion = 0;
  let destroyed = false;
  let allowPendingUnload = false;
  let destroyPromise: Promise<void> | undefined;

  const publicServer = new Server<SyncContext>({
    port: config.port,
    address: config.host,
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
      const admissionId = `${++admissionVersion}`;
      const cleanup = setTimeout(() => forgetAdmission(admissionId), Math.min(
        Math.max(0, claims.exp - deps.now()) * 1_000,
        MAX_TIMER_MS,
      ));
      pendingAdmissions.set(admissionId, {
        id: admissionId,
        nodeId: documentName,
        userId: claims.sub,
        sessionId: claims.sid,
        revoked: false,
        cleanup,
      });
      return contextFromClaims(claims, admissionId);
    },
    connected: async ({ connection, context }) => {
      connection.onClose(() => {
        clearTimers(connection);
        forgetAdmission(context.admissionId);
      });
      const admission = takeAdmission(context.admissionId);
      const revoked = admission?.revoked === true || isRevoked(context);
      if (
        !completeContext(context)
        || revoked
        || closedConnections.has(connection)
      ) {
        terminate(connection, revoked ? KICKED : EXPIRED);
        forgetAdmission(context.admissionId);
        return;
      }
      schedule(connection, context.exp);
    },
    onTokenSync: async ({ token, documentName, context, connection, connectionConfig }) => {
      try {
        const claims = await deps.verifier.verify(token, documentName);
        if (!connectionIsActive(connection, context)) return;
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
        if (!connectionIsActive(connection, context)) return;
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
        forgetAdmission(context.admissionId);
        log('document_load_failed', { node_id: documentName, error: errorName(error) });
        throw null;
      }
      if (state === null) {
        forgetAdmission(context.admissionId);
        throw null;
      }
      if (!context.internal && (context.exp === undefined || context.exp <= deps.now())) {
        forgetAdmission(context.admissionId);
        throw null;
      }
      return state.length === 0 ? undefined : state;
    },
    beforeHandleMessage: async ({ connection, context }) => {
      if (!connectionIsActive(connection, context)) {
        if (isRevoked(context)) terminate(connection, KICKED);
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
      try {
        await persistDocument(documentName, document);
        resolvePendingStore(documentName, document);
      } catch (error) {
        retainAndRetry(documentName, document);
        throw error;
      }
    },
    beforeUnloadDocument: async ({ documentName, document }) => {
      const pending = pendingStores.get(documentName);
      if (!allowPendingUnload && pending?.document === document) throw null;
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

  async function persistDocument(documentName: string, document: Document): Promise<void> {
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
  }

  function retainAndRetry(documentName: string, document: Document): void {
    let pending = pendingStores.get(documentName);
    if (pending?.document !== document) {
      if (pending?.timer !== undefined) clearTimeout(pending.timer);
      pending = { document, delayMs: STORE_RETRY_INITIAL_MS };
      pendingStores.set(documentName, pending);
    }
    scheduleStoreRetry(documentName, pending);
  }

  function scheduleStoreRetry(documentName: string, pending: PendingStore): void {
    if (allowPendingUnload || pending.timer !== undefined || pending.inFlight !== undefined) return;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      runStoreRetry(documentName, pending);
    }, pending.delayMs);
  }

  function runStoreRetry(documentName: string, pending: PendingStore): void {
    if (allowPendingUnload || pending.inFlight !== undefined) return;
    const retry = pending.document.saveMutex.runExclusive(async () => {
      await persistDocument(documentName, pending.document);
    });
    pending.inFlight = retry;
    void retry.then(() => {
      resolvePendingStore(documentName, pending.document);
      log('document_store_recovered', { node_id: documentName });
      setTimeout(() => void publicServer.hocuspocus.unloadDocument(pending.document), 0);
    }).catch((error: unknown) => {
      pending.delayMs = Math.min(pending.delayMs * 2, STORE_RETRY_MAX_MS);
      log('document_store_retry_failed', {
        node_id: documentName,
        error: errorName(error),
        retry_ms: pending.delayMs,
      }, 'warn');
    }).finally(() => {
      pending.inFlight = undefined;
      if (pendingStores.get(documentName) === pending) {
        if (allowPendingUnload) {
          void publicServer.hocuspocus.unloadDocument(pending.document);
        } else {
          scheduleStoreRetry(documentName, pending);
        }
      }
    });
  }

  function resolvePendingStore(documentName: string, document: Document): void {
    const pending = pendingStores.get(documentName);
    if (pending?.document !== document) return;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pendingStores.delete(documentName);
  }

  function takeAdmission(admissionId: string | undefined): PendingAdmission | undefined {
    if (admissionId === undefined) return undefined;
    const admission = pendingAdmissions.get(admissionId);
    pendingAdmissions.delete(admissionId);
    if (admission !== undefined) clearTimeout(admission.cleanup);
    return admission;
  }

  function forgetAdmission(admissionId: string | undefined): void {
    if (admissionId === undefined) return;
    const admission = pendingAdmissions.get(admissionId);
    if (admission !== undefined) clearTimeout(admission.cleanup);
    pendingAdmissions.delete(admissionId);
    revokedAdmissions.delete(admissionId);
  }

  function isRevoked(context: SyncContext): boolean {
    return context.admissionId !== undefined && (
      revokedAdmissions.has(context.admissionId)
      || pendingAdmissions.get(context.admissionId)?.revoked === true
    );
  }

  function connectionIsActive(
    connection: Connection<SyncContext>,
    context: SyncContext,
  ): boolean {
    return !closedConnections.has(connection)
      && connection.document.hasConnection(connection)
      && !isRevoked(context);
  }

  function schedule(connection: Connection<SyncContext>, exp: number): void {
    if (!connectionIsActive(connection, connection.context)) return;
    clearTimers(connection);
    const remainingSeconds = Math.max(0, exp - deps.now());
    const expiry = setTimeout(() => {
      if (!connectionIsActive(connection, connection.context)) {
        connectionTimers.delete(connection);
        return;
      }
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
          if (connectionIsActive(connection, connection.context)) connection.requestToken();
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
    const matchedAdmissions = new Set<string>();
    for (const document of publicServer.hocuspocus.documents.values()) {
      for (const connection of document.getConnections() as Connection<SyncContext>[]) {
        const context = connection.context;
        const matched = kind === 'node'
          ? document.name === id
          : kind === 'user'
            ? context.userId === id
            : context.sessionId === id;
        if (matched) {
          matches.push(connection);
          if (context.admissionId !== undefined) matchedAdmissions.add(context.admissionId);
        }
      }
    }
    for (const connection of matches) {
      terminate(connection, KICKED);
    }
    let closed = matches.length;
    for (const admission of pendingAdmissions.values()) {
      const matched = kind === 'node'
        ? admission.nodeId === id
        : kind === 'user'
          ? admission.userId === id
          : admission.sessionId === id;
      if (!matched || matchedAdmissions.has(admission.id) || admission.revoked) continue;
      admission.revoked = true;
      revokedAdmissions.add(admission.id);
      closed += 1;
    }
    if (closed > 0) log('connections_kicked', { kind, id, closed });
    return closed;
  }

  function terminate(
    connection: Connection<SyncContext>,
    event: { code: number; reason: string },
  ): void {
    if (closedConnections.has(connection)) return;
    clearTimers(connection);
    closedConnections.add(connection);
    connection.sendStateless(JSON.stringify({
      type: 'akashic-close',
      code: event.code,
      reason: event.reason,
    }));
    terminateConnection(publicServer.hocuspocus, connection, event);
  }

  async function replaceText(nodeId: string, text: string): Promise<string> {
    const direct = await publicServer.hocuspocus
      .openDirectConnection(nodeId, { internal: true })
      .catch(() => { throw new InternalNotFoundError(); });
    let previousText = '';
    let document: Document | undefined;
    try {
      await direct.transact((currentDocument) => {
        document = currentDocument;
        const ytext = currentDocument.getText(TEXT_KEY);
        previousText = ytext.toString();
        applyTextDiff(ytext, text, 'replace-text');
      });
      if (document === undefined) throw new Error('replace-text transaction did not run');
      try {
        await persistDocument(nodeId, document);
        resolvePendingStore(nodeId, document);
      } catch {
        retainAndRetry(nodeId, document);
        throw new InternalUnavailableError();
      }
    } finally {
      await direct.disconnect({ unloadImmediately: false });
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
        for (const admission of pendingAdmissions.values()) clearTimeout(admission.cleanup);
        pendingAdmissions.clear();
        revokedAdmissions.clear();
        await internalServer.destroy();
        for (const [documentName, pending] of pendingStores) {
          if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
          }
          runStoreRetry(documentName, pending);
        }
        const publicDestroy = publicServer.destroy();
        const completed = await completesWithin(publicDestroy, SHUTDOWN_STORE_WAIT_MS);
        if (completed) return;

        const nodeIds = Array.from(pendingStores.keys()).sort();
        log('shutdown_pending_stores', { node_ids: nodeIds }, 'error');
        allowPendingUnload = true;
        deps.kapi.cancelPendingRequests?.();
        for (const pending of pendingStores.values()) {
          if (pending.timer !== undefined) clearTimeout(pending.timer);
          if (pending.inFlight === undefined) {
            void publicServer.hocuspocus.unloadDocument(pending.document);
          }
        }
      })();
      return destroyPromise;
    },
    get url() {
      return publicServer.webSocketURL;
    },
  };
  return result;
}

function contextFromClaims(claims: PassClaims, admissionId: string): SyncContext {
  return {
    userId: claims.sub,
    sessionId: claims.sid,
    mode: claims.mode,
    exp: claims.exp,
    admissionId,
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

function completesWithin(promise: Promise<void>, milliseconds: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => resolve(false), milliseconds);
    void promise.then(() => {
      clearTimeout(timeout);
      resolve(true);
    }, (error: unknown) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}
