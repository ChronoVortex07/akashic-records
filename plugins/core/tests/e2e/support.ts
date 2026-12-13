import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';

import { TEXT_KEY } from '@akashic-records/sync-shared';
import { expect, vi } from 'vitest';
import * as Y from 'yjs';

import { SessionManager, type SecretStore } from '../../src/account/session';
import { SignInFlow } from '../../src/account/signin';
import type { CapabilitiesV2 } from '../../src/client/contract';
import type { Clock } from '../../src/client/connection';
import { NetworkError, type HttpTransport } from '../../src/client/transport';
import { SyncApi } from '../../src/sync/api';
import { Notice } from '../stubs/obsidian';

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

export interface SignedInDevice {
  sessions: SessionManager;
  api: SyncApi;
  capabilities: CapabilitiesV2;
}

// Two vaults can share a login. The installation ID distinguishes them and survives restart.
const activeDevice = new AsyncLocalStorage<string>();

export function onDevice<T>(id: string, operation: () => T): T {
  return activeDevice.run(id, operation);
}

/** Feed and document callbacks enter the receiving device, including on reconnect. */
export function deviceWebSocket(id: string): typeof WebSocket {
  return class extends WebSocket {
    override dispatchEvent(event: Event): boolean {
      return onDevice(id, () => super.dispatchEvent(event));
    }
  };
}

/**
 * Read the full stub log delta on each assertion, sharing one start position
 * across devices. Exclude only notices from known other installations. Any
 * missing attribution fails the test, even if the expected notice also arrived.
 * The suites restore the push spy after each scenario.
 */
export function captureNotices(): (id: string) => string[] {
  const start = Notice.messages.length;
  const devices: Array<string | undefined> = [];
  vi.spyOn(Notice.messages, 'push').mockImplementation((...items) => {
    const offset = Notice.messages.length - start;
    items.forEach((_, i) => { devices[offset + i] = activeDevice.getStore(); });
    return Array.prototype.push.apply(Notice.messages, items);
  });
  return (id) => {
    const delta = Notice.messages.slice(start);
    expect(delta.filter((_, i) => devices[i] === undefined), 'Unattributed notices').toEqual([]);
    return delta.filter((_, i) => devices[i] === id);
  };
}

/** Signs one device in through the browser flow; each call spends one sign-in code for `address`. */
export async function signInDevice(
  address: string, deviceName: string, installId: string, transport: HttpTransport = fetchTransport,
): Promise<SignedInDevice> {
  if (URL_ === undefined) throw new Error('KAPI_E2E_URL is required');
  const secrets = new MemorySecrets();
  const sessions = new SessionManager(fetchTransport, secrets, installId, nodeClock);
  const flow = new SignInFlow(sessions, secrets, installId, nodeClock);
  const startUrl = await flow.begin(URL_, deviceName, 'linux');
  if (startUrl === null) throw new Error('SignInFlow did not return the browser URL');
  const browser = new BrowserSession();
  const start = await browser.get(startUrl);
  const before = mailFiles();
  const requested = await browser.postForm('/auth/email', { csrf: csrfFrom(await start.text()), email: address });
  const form = await browser.get(locationOf(requested));
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(address, before),
  });
  if (locationOf(verified) !== '/auth/done') throw new Error(`Sign-in for ${deviceName} did not finish`);
  const done = await browser.get(locationOf(verified));
  const code = extract(await done.text(), /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'fallback code');
  const result = await flow.completeFromTypedCode(code);
  flow.dispose();
  if (result.kind !== 'signed_in') throw new Error(`Sign-in for ${deviceName} ended as ${result.kind}`);
  const api = new SyncApi(transport, sessions, URL_, 5_000);
  return { sessions, api, capabilities: await api.capabilities() };
}

/**
 * Makes `memberEmail` an active member: one web sign-in code for the member, plus one for the
 * owner only when the member still waits for approval.
 */
export async function ensureActiveMember(ownerEmail: string, memberEmail: string): Promise<void> {
  const member = await webEmailSignIn(memberEmail);
  const destination = locationOf(member.response);
  if (destination === '/account') return;
  if (destination !== '/auth/waiting') throw new Error(`Member provisioning redirected to ${destination}`);
  const owner = await webEmailSignIn(ownerEmail);
  if (locationOf(owner.response) !== '/account') throw new Error('Owner web sign-in did not reach the account page');
  const admin = await owner.browser.get('/admin');
  if (admin.status !== 200) throw new Error(`Admin requests page returned ${admin.status}`);
  const html = await admin.text();
  const offset = html.indexOf(memberEmail);
  if (offset < 0) throw new Error('Pending member was not listed for approval');
  const end = html.indexOf('</li>', offset);
  if (end < 0) throw new Error('Pending member approval row was malformed');
  const approval = extract(html.slice(offset, end), /action="(\/admin\/requests\/[A-Za-z0-9_-]+\/approve)"/,
    'member approval action');
  const approved = await owner.browser.postForm(approval, { csrf: csrfFrom(html) });
  if (approved.status !== 303 || locationOf(approved) !== '/admin') {
    throw new Error(`Member approval returned ${approved.status}`);
  }
}

async function webEmailSignIn(address: string): Promise<{ browser: BrowserSession; response: Response }> {
  const browser = new BrowserSession();
  const start = await browser.get('/auth/start?client=web');
  if (start.status !== 200) throw new Error(`Web sign-in start returned ${start.status}`);
  const before = mailFiles();
  const requested = await browser.postForm('/auth/email', { csrf: csrfFrom(await start.text()), email: address });
  if (requested.status !== 303) throw new Error(`Web email request returned ${requested.status}`);
  const form = await browser.get(locationOf(requested));
  if (form.status !== 200) throw new Error(`Web email form returned ${form.status}`);
  const response = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(address, before),
  });
  if (response.status !== 303) throw new Error(`Web email verification returned ${response.status}`);
  return { browser, response };
}

/** The server's sync counters (uploads, pieces, versions, nodes), read over the internal socket. */
export interface ServerSyncObservations {
  uploadRequests: number;
  pieceRequests: number;
  commitRequests: number;
  downloadRangeRequests: number;
  uploads: number;
  pieces: number;
  fileVersions: number;
  nodes: number;
}

export async function serverSyncObservations(): Promise<ServerSyncObservations> {
  return JSON.parse((await internalRequest('GET', '/internal/e2e/sync-observations')).toString('utf8')) as
    ServerSyncObservations;
}

/** The text Python persisted for a note, read back through the relay's internal document load. */
export async function persistedText(nodeId: string): Promise<string> {
  const state = await internalRequest('POST', `/internal/documents/${encodeURIComponent(nodeId)}/load`);
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, state);
    return document.getText(TEXT_KEY).toString();
  } finally {
    document.destroy();
  }
}

function internalRequest(method: 'GET' | 'POST', path: string): Promise<Buffer> {
  const socketPath = process.env.KAPI_E2E_INTERNAL_SOCKET;
  const secretPath = process.env.KAPI_E2E_INTERNAL_SECRET_FILE;
  if (socketPath === undefined || secretPath === undefined) throw new Error('Internal E2E socket is not configured');
  const authorization = `Bearer ${readFileSync(secretPath).toString('hex')}`;
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, method, path, headers: { Authorization: authorization, Connection: 'close' } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          if (response.statusCode !== 200) reject(new Error(`Internal ${path} returned ${response.statusCode ?? 0}`));
          else resolve(Buffer.concat(chunks));
        });
      });
    request.on('error', reject);
    request.end();
  });
}

/** Polls `check` every `interval` ms (back off in budget-sensitive loops) until it holds or `timeout` passes. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 15_000,
  interval = 20,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
