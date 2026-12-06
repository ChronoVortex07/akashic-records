import { IncomingMessage, MessageType, OutgoingMessage, type Hocuspocus } from '@hocuspocus/server';

type Socket = Parameters<Hocuspocus['handleConnection']>[0];

export interface AdmissionRoute {
  address: string;
  token?: string;
  closed: boolean;
  cancelled: Promise<void>;
  close(event: { code: number; reason: string }, established?: boolean): boolean;
  release(): void;
}

export interface AdmissionContext {
  admissionRoutes?: Map<string, AdmissionRoute>;
  admissionRoute?: AdmissionRoute;
}

/** Keep a cancellable document route before Hocuspocus has loaded a Document.
 * Only public transport/load entry points are wrapped. In particular, cancelling
 * one waiter must not cancel the shared document load or another socket's wait.
 */
export function installAdmissionCancellation<Context extends AdmissionContext>(server: Hocuspocus<Context>): void {
  const handleConnection = server.handleConnection.bind(server);
  server.handleConnection = (socket, request, context) => {
    const routes = new Map<string, AdmissionRoute>();
    const client = handleConnection(socket, request, { ...context, admissionRoutes: routes } as Context);
    const handleMessage = client.handleMessage.bind(client);
    client.handleMessage = (data) => {
      try {
        const message = new IncomingMessage(data);
        const address = message.readVarString();
        const type = message.readVarUint();
        const route = routes.get(address);
        if (type === MessageType.Auth && message.readVarUint() === 0 && (route === undefined || route.closed)) {
          routes.set(address, makeRoute(socket, routes, address, message.readVarString()));
        } else if (route?.closed) {
          return;
        }
      } catch {
        // The protocol receiver owns malformed-frame handling.
      }
      handleMessage(data);
    };
    const handleClose = client.handleClose.bind(client);
    client.handleClose = (event) => {
      for (const route of routes.values()) route.release();
      handleClose(event);
    };
    return client;
  };

  const createDocument = server.createDocument.bind(server);
  server.createDocument = async (...args) => {
    const context = args[4] as Context | undefined;
    const route = context?.admissionRoute;
    const loading = createDocument(...args);
    if (route === undefined) return loading;
    void loading.then((document) => {
      if (route.closed) setImmediate(() => { void server.unloadDocument(document); });
    }, () => undefined);
    try {
      return await Promise.race([
        loading,
        route.cancelled.then(() => { throw null; }),
      ]);
    } catch (error) {
      route.release();
      throw error;
    }
  };
}

export function claimAdmission(context: AdmissionContext, token: string, nodeId: string): AdmissionRoute | undefined {
  for (const route of context.admissionRoutes?.values() ?? []) {
    if (!route.closed && route.address.split('\0')[0] === nodeId && route.token === token) {
      route.token = undefined;
      return route;
    }
  }
  return undefined;
}

function makeRoute(socket: Socket, routes: Map<string, AdmissionRoute>, address: string, token: string): AdmissionRoute {
  let cancel!: () => void;
  const cancelled = new Promise<void>((resolve) => { cancel = resolve; });
  const route: AdmissionRoute = {
    address, token, closed: false, cancelled,
    close(event, established = false) {
      if (route.closed) return false;
      route.closed = true;
      route.token = undefined;
      cancel();
      if (socket.readyState !== 1) return false;
      socket.send(new Uint8Array(new OutgoingMessage(address).writeStateless(JSON.stringify({
        type: 'akashic-close', ...event,
      })).toUint8Array()));
      if (Array.from(routes.values()).some((other) => !other.closed)) {
        if (!established) {
          socket.send(new Uint8Array(new OutgoingMessage(address).writeCloseMessage(event.reason).toUint8Array()));
        }
      } else {
        socket.close(event.code, event.reason);
      }
      return true;
    },
    release() {
      route.closed = true;
      route.token = undefined;
      cancel();
      if (routes.get(address) === route) routes.delete(address);
    },
  };
  return route;
}
