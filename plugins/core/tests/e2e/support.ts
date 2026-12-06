import { readdirSync, readFileSync } from 'node:fs';

import type { SecretStore } from '../../src/account/session';
import type { Clock } from '../../src/client/connection';
import { NetworkError, type HttpTransport } from '../../src/client/transport';

const URL_ = process.env.KAPI_E2E_URL;
const MAIL = process.env.KAPI_E2E_MAIL_DIR;

export const fetchTransport: HttpTransport = async (request) => {
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => (headers[key] = value));
    if (request.responseType === 'bytes') {
      return { status: response.status, headers, text: '', bytes: await response.arrayBuffer() };
    }
    return { status: response.status, headers, text: await response.text() };
  } catch (error) {
    throw new NetworkError(error instanceof Error ? error.message : 'fetch failed');
  }
};

export const nodeClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }
}

/** A deliberately small HTTP browser: it stores only __Host- cookies and never follows redirects. */
export class BrowserSession {
  private readonly cookies = new Map<string, string>();

  get(path: string): Promise<Response> {
    return this.request(path, { method: 'GET' });
  }

  postForm(path: string, fields: Record<string, string>): Promise<Response> {
    return this.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    });
  }

  private async request(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set('Cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    }
    const response = await fetch(new URL(path, URL_).toString(), { ...init, headers, redirect: 'manual' });
    const extended = response.headers as Headers & { getSetCookie?: () => string[] };
    const combined = response.headers.get('set-cookie');
    for (const header of extended.getSetCookie?.() ?? (combined === null ? [] : [combined])) {
      for (const match of header.matchAll(/(?:^|,\s*)(__Host-[A-Za-z0-9_-]+)=([^;,\s]*)/g)) {
        const name = match[1];
        const value = match[2]?.replace(/^"|"$/g, '');
        if (name === undefined || value === undefined) continue;
        if (value === '') this.cookies.delete(name);
        else this.cookies.set(name, value);
      }
    }
    return response;
  }
}

export function mailFiles(): Set<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  return new Set(readdirSync(MAIL));
}

export async function emailCode(address: string, before: Set<string>): Promise<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  let code: string | undefined;
  const deadline = Date.now() + 2_000;
  while (code === undefined) {
    for (const name of readdirSync(MAIL)) {
      if (before.has(name)) continue;
      const message = readFileSync(`${MAIL}/${name}`, 'utf8');
      if (!message.startsWith(`To: ${address}\n`)) continue;
      code = /sign-in code is ([0-9]{6})/.exec(message)?.[1];
      if (code !== undefined) break;
    }
    if (code !== undefined) break;
    if (Date.now() >= deadline) throw new Error(`No sign-in email arrived for ${address}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return code;
}

export function extract(input: string, pattern: RegExp, description: string): string {
  const value = pattern.exec(input)?.[1];
  if (value === undefined) throw new Error(`Could not find ${description}`);
  return value;
}

export function csrfFrom(html: string): string {
  return extract(html, /<input type="hidden" name="csrf" value="([^"]+)">/, 'CSRF token');
}

export function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (location === null) throw new Error('Expected a redirect Location header');
  return location;
}
