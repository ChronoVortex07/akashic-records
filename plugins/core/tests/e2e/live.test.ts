// Live contract test: the plugin's real ConnectionService against a real knowledge-api
// container. Run via scripts/e2e.sh (skipped in the unit suite). The transport is Node's
// fetch rather than Obsidian's requestUrl, so this proves the contract and the client
// logic — not requestUrl or TLS on a device (see docs/test-matrix.md).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectionService } from '../../src/client/connection';
import { parseErrorEnvelope, parseHealth } from '../../src/client/contract';
import { NetworkError, type HttpTransport } from '../../src/client/transport';
import { UpdateService } from '../../src/update/updater';

const URL_ = process.env.KAPI_E2E_URL;
const SECRETS = process.env.KAPI_E2E_SECRETS_DIR ?? '/secrets';
const readToken = (name: string) => readFileSync(`${SECRETS}/${name}.token`, 'utf8').trim();

const fetchTransport: HttpTransport = async (req) => {
  try {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const body = await res.arrayBuffer();
    return { status: res.status, headers, text: new TextDecoder().decode(body), body };
  } catch (err) {
    throw new NetworkError(err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : 'fetch failed');
  }
};

function serviceFor(token: string | null, baseUrl = URL_ ?? '') {
  const service = new ConnectionService(fetchTransport);
  service.configure({ baseUrl, timeoutMs: 5000, getToken: () => token });
  return service;
}

describe.skipIf(!URL_)('live knowledge-api', () => {
  it('healthz answers without auth and without details', async () => {
    const res = await fetch(`${URL_}/healthz`);
    const body: unknown = await res.json();
    expect(res.status).toBe(200);
    expect(parseHealth(body).ok).toBe(true);
    expect(body).toEqual({ status: 'ok' });
  });

  it('connects with a valid device token', async () => {
    const s = await serviceFor(readToken('valid')).test();
    expect(s.kind, s.message).toBe('connected');
    expect(s.lastSuccess?.service.instance).toBe(process.env.KAPI_E2E_INSTANCE);
    expect(s.lastSuccess?.tokenName).toBe('e2e-valid');
    expect(s.lastSuccess?.apiVersion).toMatch(/^1\.\d+$/);
    expect(s.requestId).toMatch(/^req_[0-9a-f]{32}$/);
  });

  it('reports auth_failed for a revoked token', async () => {
    const s = await serviceFor(readToken('revoked')).test();
    expect(s.kind).toBe('auth_failed');
    expect(s.message).toMatch(/revoked/);
  });

  it('reports auth_failed for a forged token', async () => {
    const s = await serviceFor('kapi_000000000000_' + 'A'.repeat(43)).test();
    expect(s.kind).toBe('auth_failed');
  });

  it('is not_configured without a token and sends nothing', async () => {
    expect((await serviceFor(null).test()).kind).toBe('not_configured');
  });

  it('server answers 401 envelopes to raw unauthenticated calls', async () => {
    for (const [method, path] of [['GET', '/v1/capabilities'], ['POST', '/v1/connection-test']] as const) {
      const res = await fetch(`${URL_}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{"nonce":"x"}' : undefined });
      expect(res.status).toBe(401);
      expect(parseErrorEnvelope(await res.json()).ok).toBe(true);
    }
  });

  it('server rejects an unsupported client API version', async () => {
    const res = await fetch(`${URL_}/v1/capabilities`, {
      headers: { Authorization: `Bearer ${readToken('valid')}`, 'X-Knowledge-Api-Version': '99' },
    });
    const body = parseErrorEnvelope(await res.json());
    expect(res.status).toBe(400);
    expect(body.ok && body.value.error.code).toBe('unsupported_api_version');
    expect(body.ok && body.value.error.supported_versions).toEqual([1]);
  });

  it('reports offline for an unreachable service and recovers', async () => {
    const offline = await serviceFor(readToken('valid'), 'http://127.0.0.1:1').test();
    expect(offline.kind).toBe('offline');
    const service = serviceFor(readToken('valid'), 'http://127.0.0.1:1');
    await service.test();
    service.configure({ baseUrl: URL_!, timeoutMs: 5000, getToken: () => readToken('valid') });
    expect((await service.test()).kind).toBe('connected');
  });

  it('serves a signed release that the updater verifies, downloads and installs (yanked b2 skipped)', async () => {
    const store = new Map<string, Uint8Array>();
    const updates = new UpdateService({
      pluginId: 'learning-suite-core',
      installed: null,
      publicKeyPem: readFileSync(`${SECRETS}/release.pub`, 'utf8'),
      transport: fetchTransport,
      getContext: () => ({ ok: true, baseUrl: URL_!, token: readToken('valid'), timeoutMs: 5000 }),
      folder: {
        read: async (name) => (store.has(name) ? (store.get(name)!.slice().buffer as ArrayBuffer) : null),
        write: async (name, data) => void store.set(name, new Uint8Array(data.slice(0))),
      },
      subtle: globalThis.crypto.subtle,
      appSatisfies: () => true,
    });
    const checked = await updates.check();
    expect(checked.kind, checked.message).toBe('available');
    expect(checked.available?.releaseId).toBe('0.1.0-b1');
    const installed = await updates.install();
    expect(installed.kind, installed.message).toBe('installed');
    const dist = '/repo/plugins/core/dist/learning-suite-core';
    for (const name of ['manifest.json', 'main.js', 'styles.css']) {
      expect(Buffer.from(store.get(name)!).equals(readFileSync(`${dist}/${name}`))).toBe(true);
    }
    // The real public key compiled into the plugin must NOT accept the throwaway-key release.
    const strict = new UpdateService({ ...(updates as unknown as { deps: ConstructorParameters<typeof UpdateService>[0] }).deps, publicKeyPem: readFileSync('/repo/plugins/core/release-signing.pub.pem', 'utf8') });
    expect((await strict.check()).kind).toBe('failed');
  });

  it('refuses release listings and files to a revoked token', async () => {
    const headers = { Authorization: `Bearer ${readToken('revoked')}` };
    expect((await fetch(`${URL_}/v1/plugins`, { headers })).status).toBe(401);
    expect((await fetch(`${URL_}/v1/plugins/learning-suite-core/releases/0.1.0-b1/files/main.js`, { headers })).status).toBe(401);
  });
});
