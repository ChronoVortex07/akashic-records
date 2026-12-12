import { ID_PATTERN, TEXT_KEY, applyTextDiff } from '@akashic-records/sync-shared';
import {
  Server,
  type Connection,
  type Document,
  type Hocuspocus,
} from '@hocuspocus/server';
import * as Y from 'yjs';

import type { SyncConfig } from './config.js';
import { claimAdmission, installAdmissionCancellation, type AdmissionContext, type AdmissionRoute } from './admissions.js';
import {
  createInternalServer,
  InternalNotFoundError,
  InternalUnavailableError,
  InternalForbiddenError,
  type KickKind,
} from './internal.js';
import {
  KapiError,
  type Editor,
  type Kapi,
  type StoreSnapshot,
  type ValidatedPass,
} from './kapi.js';
import { log } from './logger.js';
import type { PassClaims, PassVerifier } from './passes.js';

interface SyncContext extends AdmissionContext {
  userId?: string;
  rootId?: string;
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
  connectionTimerScheduler?: ConnectionTimerScheduler;
  shutdownStoreWaitMs?: number;
}

export interface ConnectionTimerScheduler {
  set(callback: () => void, delayMs: number): unknown;
  clear(timer: unknown): void;
}

export interface SyncServer {
  hocuspocus: Hocuspocus<SyncContext>;
  listen(): Promise<void>;
  destroy(): Promise<void>;
  shutdownState(): { pendingStores: number; trackedTimers: number; loadedDocuments: number };
  readonly url: string;
}

interface ConnectionTimers {
  expiry: unknown;
  renewal?: unknown;
}

interface PendingAdmission {
  id: string;
  nodeId: string;
  userId: string;
  rootId: string;
  sessionId: string;
  revoked: boolean;
  route: AdmissionRoute;
  cleanup: ReturnType<typeof setTimeout>;
}

interface PendingStore {
  document: Document;
  delayMs: number;
  timer?: ReturnType<typeof setTimeout>;
  operations: Set<Promise<void>>;
  lastStoredSnapshot?: Y.Snapshot;
  flushDirty?: Promise<void>;
  retryRequired: boolean;
  unloadAfterRecovery: boolean;
}

interface Denial {
  expiresAt: number;
  generation: number;
}

/**
 * The identity Python verified for one admitted connection. `name` is the
 * people-list label of a shared vault, or null on an owner-only roster, where
 * the sender keeps its own device label.
 */
interface AwarenessIdentity {
  userId: string;
  name: string | null;
}

const EXPIRED = { code: 4408, reason: 'pass-expired' } as const;
const KICKED = { code: 4403, reason: 'access-revoked' } as const;
const MAX_TIMER_MS = 2_147_483_647;
const STORE_RETRY_INITIAL_MS = 1_000;
const STORE_RETRY_MAX_MS = 60_000;
const BEFORE_RESTORE_STORE_ATTEMPTS = 5;
const SHUTDOWN_STORE_WAIT_MS = 10_000;
const KICK_DENY_SECONDS = 300;

export function createSyncServer(
  config: SyncConfig,
  deps: SyncServerDependencies,
): SyncServer {
  const connectionTimerScheduler = deps.connectionTimerScheduler ?? {
    set: (callback: () => void, delayMs: number) => setTimeout(callback, delayMs),
    clear: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  const editorVersions = new Map<string, Map<string, { editor: Editor; version: number }>>();
  const connectionTimers = new Map<Connection<SyncContext>, ConnectionTimers>();
  const closedConnections = new WeakSet<Connection<SyncContext>>();
  const pendingAdmissions = new Map<string, PendingAdmission>();
  const validatingAdmissions = new Set<{ userId: string; kickedRoots: Set<string> }>();
  const revokedAdmissions = new Set<string>();
  // Keyed by admission id: queued awareness can be handled before `connected`.
  // Set at admission, refreshed at renewal, dropped on kicks and closes.
  const awarenessIdentities = new Map<string, AwarenessIdentity>();
  const pendingStores = new Map<string, PendingStore>();
  const denied = {
    session: new Map<string, Denial>(),
    user: new Map<string, Denial>(),
    node: new Map<string, Denial>(),
  };
  let editorVersion = 0;
  let admissionVersion = 0;
  let denialVersion = 0;
  let destroyed = false;
  let shutdownDeadlineReached = false;
  let destroyPromise: Promise<void> | undefined;
  let pendingLoads = 0;
  const pendingStoreWaiters = new Set<() => void>();
  const pendingLoadWaiters = new Set<() => void>();

  const publicServer = new Server<SyncContext>({
    port: config.port,
    address: config.host,
    quiet: true,
    stopOnSignals: false,
    debounce: 1_000,
    maxDebounce: 3_000,
    onAuthenticate: async ({ documentName, token, connectionConfig, context }) => {
      if (destroyed || !ID_PATTERN.test(documentName)) throw null;
      const route = claimAdmission(context, token, documentName);
      if (route === undefined) throw null;
      let claims: PassClaims;
      let validated: ValidatedPass;
      try {
        claims = await deps.verifier.verify(token, documentName);
        if (destroyed) throw null;
        const priorNodeDenial = nodeDenialGeneration(claims.doc);
        // Root identity arrives from Python. Retain kicks only for this in-flight
        // validation so a stale response cannot admit it after a role change.
        const validation = { userId: claims.sub, kickedRoots: new Set<string>() };
        validatingAdmissions.add(validation);
        try {
          validated = await deps.kapi.validatePass({
            sid: claims.sid,
            sub: claims.sub,
            doc: claims.doc,
            mode: claims.mode,
          });
          if (validation.kickedRoots.has(validated.rootId)) throw null;
        } finally {
          validatingAdmissions.delete(validation);
        }
        retirePriorNodeDenial(claims.doc, priorNodeDenial);
        if (destroyed || isDenied(claims)) throw null;
        claims = {
          ...claims,
          mode: claims.mode === 'read' || validated.mode === 'read' ? 'read' : 'edit',
        };
      } catch {
        route.release();
        throw null;
      }
      if (route.closed) throw null;
      connectionConfig.readOnly = claims.mode === 'read';
      const admissionId = `${++admissionVersion}`;
      const cleanup = setTimeout(() => {
        route.close(EXPIRED);
        forgetAdmission(admissionId);
      }, Math.min(
        Math.max(0, claims.exp - deps.now()) * 1_000,
        MAX_TIMER_MS,
      ));
      pendingAdmissions.set(admissionId, {
        id: admissionId,
        nodeId: documentName,
        userId: claims.sub,
        rootId: validated.rootId,
        sessionId: claims.sid,
        revoked: false,
        route,
        cleanup,
      });
      awarenessIdentities.set(admissionId, {
        userId: claims.sub,
        name: validated.awarenessName ?? null,
      });
      return { ...contextFromClaims(claims, admissionId, validated.rootId), admissionRoute: route };
    },
    connected: async ({ connection, context }) => {
      connection.onClose(() => {
        clearTimers(connection);
        context.admissionRoute?.release();
        forgetAdmission(context.admissionId);
      });
      const admission = takeAdmission(context.admissionId);
      const revoked = admission?.revoked === true || isRevoked(context);
      if (
        !completeContext(context)
        || destroyed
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
      let claims: PassClaims;
      try {
        claims = await deps.verifier.verify(token, documentName);
      } catch {
        if (!connectionIsActive(connection, context)) return;
        terminate(connection, EXPIRED);
        return;
      }
      if (destroyed) {
        if (connectionIsActive(connection, context)) terminate(connection, EXPIRED);
        return;
      }
      let validated: ValidatedPass;
      const priorNodeDenial = nodeDenialGeneration(claims.doc);
      try {
        validated = await deps.kapi.validatePass({
          sid: claims.sid,
          sub: claims.sub,
          doc: claims.doc,
          mode: claims.mode,
        });
        retirePriorNodeDenial(claims.doc, priorNodeDenial);
      } catch (error) {
        if (!connectionIsActive(connection, context)) return;
        terminate(
          connection,
          error instanceof KapiError && error.status === 403 ? KICKED : EXPIRED,
        );
        return;
      }
      if (destroyed) {
        if (connectionIsActive(connection, context)) terminate(connection, EXPIRED);
        return;
      }
      if (!connectionIsActive(connection, context)) return;
      if (isDenied(claims)) {
        terminate(connection, KICKED);
        return;
      }
      if (
        claims.sub !== context.userId
        || claims.sid !== context.sessionId
        || validated.rootId !== context.rootId
      ) {
        terminate(connection, EXPIRED);
        return;
      }

      const readOnly = connection.readOnly
        || claims.mode === 'read'
        || validated.mode === 'read';
      connection.readOnly = readOnly;
      connectionConfig.readOnly = readOnly;
      connection.context = {
        ...connection.context,
        mode: readOnly ? 'read' : 'edit',
        exp: claims.exp,
      };
      // Refresh only a live entry: a kick's drop must stay final.
      const admissionId = connection.context.admissionId;
      if (admissionId !== undefined && awarenessIdentities.has(admissionId)) {
        awarenessIdentities.set(admissionId, {
          userId: claims.sub,
          name: validated.awarenessName ?? null,
        });
      }
      schedule(connection, claims.exp);
      return { mode: connection.context.mode, exp: claims.exp };
    },
    onLoadDocument: async ({ documentName, context }) => {
      if (
        destroyed
        || (!context.internal && (context.exp === undefined || context.exp <= deps.now()))
      ) throw null;
      let state: Uint8Array | null;
      pendingLoads += 1;
      try {
        state = await deps.kapi.load(documentName);
      } catch (error) {
        forgetAdmission(context.admissionId);
        log('document_load_failed', { node_id: documentName, error: errorName(error) });
        throw null;
      } finally {
        pendingLoads -= 1;
        if (pendingLoads === 0) {
          for (const resolve of pendingLoadWaiters) resolve();
          pendingLoadWaiters.clear();
        }
      }
      if (destroyed) {
        forgetAdmission(context.admissionId);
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
      if (destroyed) throw EXPIRED;
      if (!connectionIsActive(connection, context)) {
        if (isRevoked(context)) terminate(connection, KICKED);
        throw KICKED;
      }
      if (context.exp === undefined || context.exp <= deps.now()) {
        terminate(connection, EXPIRED);
        throw EXPIRED;
      }
    },
    beforeHandleAwareness: async ({ states, removedClients, context, connection }) => {
      if (connection === undefined || context === undefined) return;
      const drop = () => { states.clear(); removedClients.clear(); };
      // The identity verified at admission or the latest renewal: no Python
      // round trip per frame, so cursor moves never queue behind Python.
      const identity = context.admissionId === undefined
        ? undefined
        : awarenessIdentities.get(context.admissionId);
      if (
        !completeContext(context)
        || !connectionIsActive(connection, context)
        || identity?.userId !== context.userId
      ) {
        drop();
        return;
      }
      for (const state of states.values()) {
        const user: unknown = state.user;
        if (user !== undefined && (typeof user !== 'object' || user === null
          || ('uid' in user && user.uid !== context.userId))) {
          drop();
          return;
        }
      }
      for (const state of states.values()) {
        state.user = identity.name === null
          ? { ...state.user, uid: context.userId }
          : { ...state.user, uid: context.userId, name: identity.name };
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
      await runStoreAttempt(documentName, document, () => persistDocument(documentName, document));
    },
    beforeUnloadDocument: async ({ documentName, document }) => {
      const pending = pendingStores.get(documentName);
      if (!shutdownDeadlineReached && pending?.document === document) throw null;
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

  installAdmissionCancellation(publicServer.hocuspocus);

  async function persistDocument(
    documentName: string,
    document: Document,
    snapshotReason?: StoreSnapshot,
  ): Promise<void> {
    await persistDocumentWithSnapshot(documentName, document, snapshotReason);
  }

  async function persistDocumentWithSnapshot(
    documentName: string,
    document: Document,
    snapshotReason?: StoreSnapshot,
  ): Promise<Y.Snapshot> {
    const pending = pendingStore(documentName, document);
    const currentEditors = editorVersions.get(documentName);
    const editorSnapshot = currentEditors === undefined
      ? []
      : Array.from(currentEditors.entries());
    const snapshot = Y.snapshot(document);
    const state = Y.encodeStateAsUpdate(document);
    await deps.kapi.store(
      documentName,
      state,
      editorSnapshot.map(([, entry]) => entry.editor),
      snapshotReason,
    );
    pending.lastStoredSnapshot = snapshot;
    for (const [key, entry] of editorSnapshot) {
      if (currentEditors?.get(key)?.version === entry.version) currentEditors.delete(key);
    }
    if (
      currentEditors?.size === 0
      && editorVersions.get(documentName) === currentEditors
    ) {
      editorVersions.delete(documentName);
    }
    return snapshot;
  }

  function pendingStore(documentName: string, document: Document): PendingStore {
    if (shutdownDeadlineReached) throw new Error('store started after shutdown deadline');
    let pending = pendingStores.get(documentName);
    if (pending === undefined) {
      pending = {
        document,
        delayMs: STORE_RETRY_INITIAL_MS,
        operations: new Set(),
        retryRequired: false,
        unloadAfterRecovery: false,
      };
      pendingStores.set(documentName, pending);
    } else if (pending.document !== document) {
      throw new Error('store document changed while persistence was pending');
    }
    return pending;
  }

  function runStoreAttempt(
    documentName: string,
    document: Document,
    attempt: () => Promise<void>,
    retry = false,
  ): Promise<void> {
    let pending: PendingStore;
    try {
      pending = pendingStore(documentName, document);
    } catch (error) {
      return Promise.reject(error);
    }
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    // Register the promise before the attempt can queue for the save mutex.
    const operation = Promise.resolve().then(async () => {
      try {
        await attempt();
        if (pending.retryRequired || retry) pending.unloadAfterRecovery = true;
        pending.retryRequired = false;
      } catch (error) {
        pending.retryRequired = true;
        pending.unloadAfterRecovery = false;
        if (retry) {
          pending.delayMs = Math.min(pending.delayMs * 2, STORE_RETRY_MAX_MS);
          log('document_store_retry_failed', {
            node_id: documentName,
            error: errorName(error),
            retry_ms: pending.delayMs,
          }, 'warn');
        }
        throw error;
      } finally {
        pending.operations.delete(operation);
        settlePendingStore(documentName, pending);
      }
    });
    pending.operations.add(operation);
    return operation;
  }

  function settlePendingStore(documentName: string, pending: PendingStore): void {
    if (pendingStores.get(documentName) !== pending || pending.operations.size > 0) return;
    if (pending.retryRequired) {
      scheduleStoreRetry(documentName, pending);
      return;
    }
    pendingStores.delete(documentName);
    notifyPendingStoreWaiters();
    if (pending.unloadAfterRecovery && !destroyed) {
      log('document_store_recovered', { node_id: documentName });
      void publicServer.hocuspocus.unloadDocument(pending.document);
    }
  }

  function scheduleStoreRetry(documentName: string, pending: PendingStore): void {
    if (
      shutdownDeadlineReached
      || pending.timer !== undefined
      || pending.operations.size > 0
      || pendingStores.get(documentName) !== pending
    ) return;
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (shutdownDeadlineReached) return;
      runStoreRetry(documentName, pending);
    }, pending.delayMs);
  }

  function runStoreRetry(documentName: string, pending: PendingStore): void {
    if (
      shutdownDeadlineReached
      || pending.operations.size > 0
      || pendingStores.get(documentName) !== pending
    ) return;
    void runStoreAttempt(
      documentName,
      pending.document,
      () => pending.document.saveMutex.runExclusive(
        () => persistDocument(documentName, pending.document),
      ),
      true,
    ).catch(() => undefined);
  }

  function waitForPendingStores(): Promise<void> {
    if (pendingStores.size === 0) return Promise.resolve();
    return new Promise((resolve) => pendingStoreWaiters.add(resolve));
  }

  function waitForPendingLoads(): Promise<void> {
    if (pendingLoads === 0) return Promise.resolve();
    return new Promise((resolve) => pendingLoadWaiters.add(resolve));
  }

  function notifyPendingStoreWaiters(): void {
    if (pendingStores.size > 0) return;
    for (const resolve of pendingStoreWaiters) resolve();
    pendingStoreWaiters.clear();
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
    awarenessIdentities.delete(admissionId);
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
    return !destroyed
      && !closedConnections.has(connection)
      && connection.document.hasConnection(connection)
      && !isRevoked(context);
  }

  function schedule(connection: Connection<SyncContext>, exp: number): void {
    if (!connectionIsActive(connection, connection.context)) return;
    clearTimers(connection);
    const remainingSeconds = Math.max(0, exp - deps.now());
    const expiry = connectionTimerScheduler.set(() => {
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
        timers.renewal = connectionTimerScheduler.set(() => {
          if (connectionIsActive(connection, connection.context)) connection.requestToken();
        }, renewalDelay);
      }
    }
    connectionTimers.set(connection, timers);
  }

  function clearTimers(connection: Connection<SyncContext>): void {
    const timers = connectionTimers.get(connection);
    if (timers === undefined) return;
    connectionTimerScheduler.clear(timers.expiry);
    if (timers.renewal !== undefined) connectionTimerScheduler.clear(timers.renewal);
    connectionTimers.delete(connection);
  }

  function kick(kind: KickKind, id: string): number {
    if (kind === 'user_root') {
      const [userId, rootId] = id.split(':');
      for (const validation of validatingAdmissions) {
        if (validation.userId === userId && rootId !== undefined) {
          validation.kickedRoots.add(rootId);
        }
      }
    } else {
      rememberDenied(kind, id);
    }
    const matches: Connection<SyncContext>[] = [];
    const matchedAdmissions = new Set<string>();
    for (const document of publicServer.hocuspocus.documents.values()) {
      for (const connection of document.getConnections() as Connection<SyncContext>[]) {
        const context = connection.context;
        const matched = matchesKick(kind, id, document.name, context);
        if (matched && !closedConnections.has(connection)) {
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
      const matched = matchesKick(kind, id, admission.nodeId, admission);
      if (!matched || matchedAdmissions.has(admission.id) || admission.revoked) continue;
      admission.revoked = true;
      revokedAdmissions.add(admission.id);
      awarenessIdentities.delete(admission.id);
      if (admission.route.close(KICKED)) closed += 1;
    }
    if (closed > 0) log('connections_kicked', { kind, id, closed });
    return closed;
  }

  function rememberDenied(kind: Exclude<KickKind, 'user_root'>, id: string): void {
    pruneDenied();
    denied[kind].set(id, {
      expiresAt: deps.now() + KICK_DENY_SECONDS,
      generation: ++denialVersion,
    });
  }

  function nodeDenialGeneration(nodeId: string): number | undefined {
    pruneDenied();
    return denied.node.get(nodeId)?.generation;
  }

  function retirePriorNodeDenial(nodeId: string, generation: number | undefined): void {
    if (generation === undefined) return;
    if (denied.node.get(nodeId)?.generation === generation) denied.node.delete(nodeId);
  }

  function isDenied(value: PassClaims | SyncContext): boolean {
    pruneDenied();
    const sessionId = 'sid' in value ? value.sid : value.sessionId;
    const userId = 'sub' in value ? value.sub : value.userId;
    const nodeId = 'doc' in value ? value.doc : undefined;
    return (sessionId !== undefined && denied.session.has(sessionId))
      || (userId !== undefined && denied.user.has(userId))
      || (nodeId !== undefined && denied.node.has(nodeId));
  }

  function pruneDenied(): void {
    const now = deps.now();
    for (const values of Object.values(denied)) {
      for (const [id, denial] of values) {
        if (denial.expiresAt <= now) values.delete(id);
      }
    }
  }

  function terminate(
    connection: Connection<SyncContext>,
    event: { code: number; reason: string },
  ): void {
    if (closedConnections.has(connection)) return;
    clearTimers(connection);
    closedConnections.add(connection);
    if (connection.context.admissionId !== undefined) {
      awarenessIdentities.delete(connection.context.admissionId);
    }
    if (connection.context.admissionRoute !== undefined) {
      connection.context.admissionRoute.close(event, true);
      connection.close(event);
      return;
    }
    connection.sendStateless(JSON.stringify({
      type: 'akashic-close',
      code: event.code,
      reason: event.reason,
    }));
    terminateConnection(publicServer.hocuspocus, connection, event);
  }

  async function replaceText(nodeId: string, text: string, actor: Editor): Promise<string> {
    if (destroyed) throw new InternalUnavailableError();
    const direct = await publicServer.hocuspocus
      .openDirectConnection(nodeId, { internal: true })
      .catch(() => { throw new InternalNotFoundError(); });
    let previousText = '';
    let document: Document | undefined;
    try {
      await direct.transact((currentDocument) => {
        document = currentDocument;
      });
      if (document === undefined) throw new Error('replace-text transaction did not run');
      const storedDocument = document;
      try {
        await runStoreAttempt(
          nodeId,
          storedDocument,
          () => storedDocument.saveMutex.runExclusive(async () => {
            for (let attempt = 0; attempt < BEFORE_RESTORE_STORE_ATTEMPTS; attempt += 1) {
              const storedSnapshot = await persistDocumentWithSnapshot(
                nodeId,
                storedDocument,
                'before-restore',
              );
              if (!Y.equalSnapshots(storedSnapshot, Y.snapshot(storedDocument))) continue;
              // Prepare in isolation. Python authorizes and commits this update
              // under the same write lock as membership/session changes. Only a
              // committed replacement may be applied or broadcast to live peers.
              const candidate = new Y.Doc();
              let replacement: Uint8Array;
              try {
                Y.applyUpdate(candidate, Y.encodeStateAsUpdate(storedDocument));
                const vector = Y.encodeStateVector(candidate);
                previousText = candidate.getText(TEXT_KEY).toString();
                applyTextDiff(candidate.getText(TEXT_KEY), text, 'replace-text');
                replacement = Y.encodeStateAsUpdate(candidate, vector);
                await deps.kapi.store(nodeId, Y.encodeStateAsUpdate(candidate), [actor], undefined, actor);
              } finally {
                candidate.destroy();
              }
              await direct.transact((currentDocument) => {
                Y.applyUpdate(currentDocument, replacement, 'replace-text');
              });
              await persistDocument(nodeId, storedDocument);
              return;
            }
            throw new Error('document changed during before-restore stores');
          }),
        );
      } catch (error) {
        if (error instanceof KapiError && error.status === 403) throw new InternalForbiddenError();
        throw new InternalUnavailableError();
      }
    } finally {
      await direct.disconnect({ unloadImmediately: false });
    }
    return previousText;
  }

  async function flush(nodeId: string): Promise<string> {
    if (destroyed) throw new InternalUnavailableError();
    const direct = await publicServer.hocuspocus
      .openDirectConnection(nodeId, { internal: true })
      .catch(() => { throw new InternalNotFoundError(); });
    let document: Document | undefined;
    try {
      await direct.transact((currentDocument) => {
        document = currentDocument;
      });
      if (document === undefined) throw new Error('flush transaction did not run');
      const storedDocument = document;
      let liveText = '';
      try {
        await runStoreAttempt(
          nodeId,
          storedDocument,
          () => storedDocument.saveMutex.runExclusive(async () => {
            liveText = storedDocument.getText(TEXT_KEY).toString();
            await persistDocument(nodeId, storedDocument);
          }),
        );
      } catch {
        throw new InternalUnavailableError();
      }
      return liveText;
    } finally {
      await direct.disconnect({ unloadImmediately: false });
    }
  }

  async function flushDirty(nodeIds: readonly string[]): Promise<void> {
    const deadline = Date.now() + config.kapiTimeoutMs;
    const selected = new Map<string, Document>();

    function checkDeadline(): void {
      if (destroyed || Date.now() >= deadline) throw new InternalUnavailableError();
    }

    function currentDocument(nodeId: string): Document | undefined {
      const retained = pendingStores.get(nodeId)?.document;
      const document = publicServer.hocuspocus.documents.get(nodeId) ?? retained;
      const previous = selected.get(nodeId);
      if (document === undefined) return undefined;
      if (document.isDestroyed || (retained !== undefined && retained !== document)
        || (previous !== undefined && previous !== document)) {
        throw new InternalUnavailableError();
      }
      selected.set(nodeId, document);
      return document;
    }

    function needsStore(nodeId: string, ownOperations = 0): boolean {
      const pending = pendingStores.get(nodeId);
      return (editorVersions.get(nodeId)?.size ?? 0) > 0
        || pending?.retryRequired === true
        || (pending?.operations.size ?? 0) > ownOperations
        // A preceding store can clear all editors despite a local deletion.
        || (pending?.lastStoredSnapshot !== undefined
          && !Y.equalSnapshots(pending.lastStoredSnapshot, Y.snapshot(pending.document)));
    }

    function storeDirty(nodeId: string, document: Document): Promise<void> {
      const pending = pendingStore(nodeId, document);
      // Concurrent Leave requests must not keep queuing behind one another's
      // operations. Each caller still rechecks its entire selection afterwards.
      if (pending.flushDirty !== undefined) return pending.flushDirty;
      const preceding = [...pending.operations];
      pending.flushDirty = runStoreAttempt(nodeId, document, () =>
        document.saveMutex.runExclusive(async () => {
          // The mutex can pass to us before the previous holder records its
          // outcome. Only wait for attempts already ahead of us in the queue.
          await Promise.all(preceding);
          if (currentDocument(nodeId) !== document) throw new InternalUnavailableError();
          if (!needsStore(nodeId, 1)) return;
          for (;;) {
            checkDeadline();
            const stored = await persistDocumentWithSnapshot(nodeId, document);
            if (currentDocument(nodeId) !== document) throw new InternalUnavailableError();
            if (Y.equalSnapshots(stored, Y.snapshot(document))
              && !editorVersions.get(nodeId)?.size) return;
          }
        }),
      ).finally(() => { pending.flushDirty = undefined; });
      return pending.flushDirty;
    }

    async function drain(): Promise<void> {
      for (;;) {
        checkDeadline();
        const batch = new Map<string, Document>();
        for (const nodeId of nodeIds) {
          const document = currentDocument(nodeId);
          if (document !== undefined && needsStore(nodeId)) batch.set(nodeId, document);
        }
        checkDeadline();
        if (batch.size === 0) return;
        await Promise.all(Array.from(batch, ([nodeId, document]) => storeDirty(nodeId, document)));
      }
    }

    try {
      if (await completesWithin(drain(), deadline - Date.now())) return;
    } catch {
      // runStoreAttempt retains failed writes for the normal retry path.
    }
    throw new InternalUnavailableError();
  }

  const internalServer = createInternalServer(config.internalSocket, config.secret, {
    kick,
    flush,
    flushDirty,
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
        const shutdownDeadline = Date.now()
          + (deps.shutdownStoreWaitMs ?? SHUTDOWN_STORE_WAIT_MS);
        for (const connection of connectionTimers.keys()) clearTimers(connection);
        for (const admission of pendingAdmissions.values()) clearTimeout(admission.cleanup);
        pendingAdmissions.clear();
        revokedAdmissions.clear();
        awarenessIdentities.clear();
        const internalDestroy = internalServer.destroy();
        for (const [documentName, pending] of pendingStores) {
          if (pending.timer !== undefined) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
          }
          runStoreRetry(documentName, pending);
        }
        const publicDestroy = publicServer.destroy();
        const completed = await completesWithin(
          Promise.all([
            internalDestroy,
            publicDestroy,
            waitForPendingLoads(),
            waitForPendingStores(),
          ]).then(() => undefined),
          Math.max(0, shutdownDeadline - Date.now()),
        );
        if (completed) return;

        const nodeIds = Array.from(pendingStores.keys()).sort();
        if (nodeIds.length > 0) {
          log('shutdown_pending_stores', { node_ids: nodeIds }, 'error');
        }
        shutdownDeadlineReached = true;
        deps.kapi.cancelPendingRequests();
        await waitForPendingLoads();
        for (const pending of pendingStores.values()) {
          if (pending.timer !== undefined) clearTimeout(pending.timer);
        }
        pendingStores.clear();
        notifyPendingStoreWaiters();
        for (const document of publicServer.hocuspocus.documents.values()) document.destroy();
        publicServer.hocuspocus.documents.clear();
      })();
      return destroyPromise;
    },
    shutdownState() {
      let trackedTimers = pendingAdmissions.size;
      for (const timers of connectionTimers.values()) {
        trackedTimers += timers.renewal === undefined ? 1 : 2;
      }
      for (const pending of pendingStores.values()) {
        if (pending.timer !== undefined) trackedTimers += 1;
      }
      return {
        pendingStores: pendingStores.size,
        trackedTimers,
        loadedDocuments: publicServer.hocuspocus.documents.size,
      };
    },
    get url() {
      return publicServer.webSocketURL;
    },
  };
  return result;
}

function matchesKick(kind: KickKind, id: string, nodeId: string, context: SyncContext): boolean {
  switch (kind) {
    case 'node': return nodeId === id;
    case 'user': return context.userId === id;
    case 'session': return context.sessionId === id;
    case 'user_root': return `${context.userId}:${context.rootId}` === id;
  }
}

function contextFromClaims(claims: PassClaims, admissionId: string, rootId: string): SyncContext {
  return {
    userId: claims.sub,
    rootId,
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
  rootId: string;
  mode: 'read' | 'edit';
  exp: number;
} {
  return completeEditorContext(context)
    && typeof context.rootId === 'string'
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
