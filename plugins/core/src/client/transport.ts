// Transport seam. The plugin uses Obsidian's requestUrl (works on desktop and mobile,
// not subject to CORS); tests and the live e2e check use other implementations.

export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
  responseType?: 'text' | 'bytes';
}

export interface HttpResponse {
  status: number;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  text: string;
  /** Present when the request asked for a byte response. */
  bytes?: ArrayBuffer;
}

/** The request never produced an HTTP response (DNS, refused, TLS, offline, ...). */
export class NetworkError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'NetworkError';
  }
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export function lowerCaseKeys(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = String(v);
  return out;
}

export function describeError(err: unknown): string {
  const text = err instanceof Error ? err.message || err.name : typeof err === 'string' ? err : 'unknown error';
  return text.slice(0, 300);
}
