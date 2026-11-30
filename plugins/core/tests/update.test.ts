import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { HttpRequest, HttpResponse } from '../src/client/transport';
import { NetworkError } from '../src/client/transport';
import { verifyRelease } from '../src/update/release';
import { UpdateService, type InstalledBuild, type PluginFolder, type UpdaterDeps } from '../src/update/updater';
import { BASE, TOKEN } from './helpers';

const subtle = globalThis.crypto.subtle;
const PLUGIN = 'learning-suite-core';
const enc = new TextEncoder();
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');

async function keyPair() {
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = Buffer.from(await subtle.exportKey('spki', pair.publicKey)).toString('base64');
  const pem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`;
  return { pair, pem };
}

let signer: Awaited<ReturnType<typeof keyPair>>;
let otherKey: Awaited<ReturnType<typeof keyPair>>;
beforeAll(async () => {
  signer = await keyPair();
  otherKey = await keyPair();
});

interface Release {
  releaseJson: string;
  signature: string;
  files: Record<string, Uint8Array>;
  doc: Record<string, unknown>;
}

async function makeRelease(seq: number, overrides: Record<string, unknown> = {}, key = () => signer.pair.privateKey): Promise<Release> {
  const version = '0.1.0';
  const files: Record<string, Uint8Array> = {
    'manifest.json': enc.encode(JSON.stringify({ id: PLUGIN, version, minAppVersion: '1.11.4' })),
    'main.js': enc.encode(`module.exports = "build ${seq}";`),
    'styles.css': enc.encode(`.x{order:${seq}}`),
  };
  const doc = {
    format: 1,
    plugin_id: PLUGIN,
    release_id: `${version}-b${seq}`,
    version,
    seq,
    commit: 'a'.repeat(39) + String(seq % 10),
    min_app_version: '1.11.4',
    created_at: '2026-11-30T09:00:00Z',
    files: Object.entries(files).map(([name, data]) => ({ name, sha256: sha(data), size: data.length })),
    ...overrides,
  };
  const releaseJson = JSON.stringify(doc, null, 2) + '\n';
  const signature = b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key(), enc.encode(releaseJson)));
  return { releaseJson, signature, files, doc };
}

function memoryFolder(initial: Record<string, Uint8Array> = {}) {
  const store = new Map<string, Uint8Array>(Object.entries(initial));
  const writes: string[] = [];
  let corrupt: string | null = null;
  const folder: PluginFolder = {
    async read(name) {
      const v = store.get(name);
      return v ? (v.slice().buffer as ArrayBuffer) : null;
    },
    async write(name, data) {
      writes.push(name);
      const bytes = new Uint8Array(data.slice(0));
      if (name === corrupt) bytes[0] = bytes[0]! ^ 0xff;
      store.set(name, bytes);
    },
  };
  return { folder, store, writes, corruptOn: (n: string) => (corrupt = n) };
}

function server(release: Release | null, opts: { listing?: (r: Release) => unknown; file?: (name: string, data: Uint8Array) => Uint8Array; status?: number } = {}) {
  const calls: HttpRequest[] = [];
  const transport = async (req: HttpRequest): Promise<HttpResponse> => {
    calls.push(req);
    const path = new URL(req.url).pathname;
    if (opts.status) return { status: opts.status, headers: {}, text: '' };
    if (path === '/v1/plugins') {
      const plugins = release
        ? [{ id: PLUGIN, current: { release_id: release.doc.release_id, seq: release.doc.seq, release_json: release.releaseJson, signature: release.signature } }]
        : [];
      const body = opts.listing && release ? opts.listing(release) : { plugins };
      return { status: 200, headers: {}, text: JSON.stringify(body) };
    }
    const m = /^\/v1\/plugins\/[^/]+\/releases\/[^/]+\/files\/(.+)$/.exec(path);
    if (m && release?.files[m[1]!]) {
      const data = opts.file ? opts.file(m[1]!, release.files[m[1]!]!) : release.files[m[1]!]!;
      return { status: 200, headers: {}, text: '', body: data.slice().buffer as ArrayBuffer };
    }
    return { status: 404, headers: {}, text: '{"error":{"code":"not_found","message":"x","request_id":"req_1"}}' };
  };
  return { transport, calls };
}

function updater(release: Release | null, extra: Partial<UpdaterDeps> & { installed?: InstalledBuild | null; serverOpts?: Parameters<typeof server>[1] } = {}) {
  const srv = server(release, extra.serverOpts);
  const mem = memoryFolder();
  const service = new UpdateService({
    pluginId: PLUGIN,
    installed: extra.installed === undefined ? null : extra.installed,
    publicKeyPem: extra.publicKeyPem ?? signer.pem,
    transport: extra.transport ?? srv.transport,
    getContext: extra.getContext ?? (() => ({ ok: true, baseUrl: BASE, token: TOKEN, timeoutMs: 5000 })),
    folder: extra.folder ?? mem.folder,
    subtle,
    appSatisfies: extra.appSatisfies ?? (() => true),
  });
  return { service, ...srv, ...mem };
}

const installedAs = (r: Release): InstalledBuild => ({ release_id: r.doc.release_id as string, seq: r.doc.seq as number, commit: r.doc.commit as string });

describe('verifyRelease', () => {
  it('accepts a correctly signed release and rejects every tampering', async () => {
    const r = await makeRelease(3);
    expect((await verifyRelease(subtle, signer.pem, r.releaseJson, r.signature)).ok).toBe(true);
    expect((await verifyRelease(subtle, otherKey.pem, r.releaseJson, r.signature)).ok).toBe(false);
    expect((await verifyRelease(subtle, signer.pem, r.releaseJson.replace('"seq": 3', '"seq": 4'), r.signature)).ok).toBe(false);
    expect((await verifyRelease(subtle, signer.pem, r.releaseJson + ' ', r.signature)).ok).toBe(false);
    expect((await verifyRelease(subtle, signer.pem, r.releaseJson, 'AAAA')).ok).toBe(false);
    expect((await verifyRelease(subtle, '', r.releaseJson, r.signature)).ok).toBe(false);
  });

  it('rejects a validly signed document with a bad shape', async () => {
    for (const bad of [{ files: [] }, { release_id: '../x' }, { files: [{ name: 'data.json', sha256: '0'.repeat(64), size: 1 }] }, { format: 2 }]) {
      const r = await makeRelease(1, bad);
      expect((await verifyRelease(subtle, signer.pem, r.releaseJson, r.signature)).ok).toBe(false);
    }
  });
});

describe('UpdateService.check', () => {
  it('reports up to date when the running build is current', async () => {
    const r = await makeRelease(2);
    const { service } = updater(r, { installed: installedAs(r) });
    expect((await service.check()).kind).toBe('up_to_date');
  });

  it('offers the current release to a development build and to an older build', async () => {
    const r = await makeRelease(5);
    expect((await updater(r).service.check()).available).toMatchObject({ releaseId: '0.1.0-b5', rollback: false });
    const older = await makeRelease(4);
    expect((await updater(r, { installed: installedAs(older) }).service.check()).kind).toBe('available');
  });

  it('labels a withdrawn newer build as a rollback', async () => {
    const r = await makeRelease(3);
    const newer = await makeRelease(4);
    const s = await updater(r, { installed: installedAs(newer) }).service.check();
    expect(s.available?.rollback).toBe(true);
    expect(s.message).toMatch(/rollback/);
  });

  it.each<[string, () => Promise<Partial<UpdaterDeps> & { serverOpts?: Parameters<typeof server>[1] }>]>([
    ['signed by another key', async () => ({ publicKeyPem: otherKey.pem })],
    ['a build with no embedded key', async () => ({ publicKeyPem: '' })],
    ['listing release id differs from the signed one', async () => ({ serverOpts: { listing: (r) => ({ plugins: [{ id: PLUGIN, current: { release_id: '0.1.0-b99', seq: 99, release_json: r.releaseJson, signature: r.signature } }] }) } })],
    ['metadata tampered after signing', async () => ({ serverOpts: { listing: (r) => ({ plugins: [{ id: PLUGIN, current: { release_id: r.doc.release_id, seq: r.doc.seq, release_json: r.releaseJson.replace('"seq": 7', '"seq": 8'), signature: r.signature } }] }) } })],
  ])('refuses a release %s and changes nothing', async (_name, extra) => {
    const r = await makeRelease(7);
    const u = updater(r, await extra());
    const s = await u.service.check();
    expect(s.kind).toBe('failed');
    expect(s.message).toMatch(/Refusing/);
    expect((await u.service.install()).kind).toBe('failed');
    expect(u.writes).toEqual([]);
  });

  it('refuses a release for another plugin id', async () => {
    const r = await makeRelease(2, { plugin_id: 'someone-else' });
    const u = updater(r, { serverOpts: { listing: (rel) => ({ plugins: [{ id: PLUGIN, current: { release_id: rel.doc.release_id, seq: rel.doc.seq, release_json: rel.releaseJson, signature: rel.signature } }] }) } });
    expect((await u.service.check()).kind).toBe('failed');
  });

  it('refuses a release this Obsidian is too old for', async () => {
    const r = await makeRelease(2, { min_app_version: '9.0.0' });
    const s = await updater(r, { appSatisfies: (v) => v !== '9.0.0' }).service.check();
    expect(s.kind).toBe('failed');
    expect(s.message).toContain('9.0.0');
  });

  it('handles no release, an old server, offline and an unconfigured device', async () => {
    expect((await updater(null).service.check()).message).toMatch(/No release/);
    expect((await updater(null, { serverOpts: { status: 404 } }).service.check()).kind).toBe('unavailable');
    const offline = updater(null, {
      transport: async () => {
        throw new NetworkError(`ERR_INTERNET_DISCONNECTED Bearer ${TOKEN}`);
      },
    });
    const s = await offline.service.check();
    expect(s.kind).toBe('failed');
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect((await updater(null, { getContext: () => ({ ok: false, reason: 'No access token set for this device' }) }).service.check()).kind).toBe('unavailable');
  });

  it('maps a Cloudflare 520 to an actionable message', async () => {
    const s = await updater(null, { serverOpts: { status: 520 } }).service.check();
    expect(s.message).toMatch(/Cloudflare could not get a response/);
  });
});

describe('UpdateService.install', () => {
  it('verifies, writes styles/manifest/main and the marker LAST, and stores exact bytes', async () => {
    const r = await makeRelease(6);
    const u = updater(r);
    await u.service.check();
    const s = await u.service.install();
    expect(s.kind).toBe('installed');
    expect(u.writes).toEqual(['styles.css', 'manifest.json', 'main.js', 'release.json']);
    for (const name of ['manifest.json', 'main.js', 'styles.css']) expect(sha(u.store.get(name)!)).toBe(sha(r.files[name]!));
    expect(new TextDecoder().decode(u.store.get('release.json'))).toBe(r.releaseJson);
  });

  it.each<[string, (name: string, data: Uint8Array) => Uint8Array]>([
    ['a file whose hash differs', (n, d) => (n === 'main.js' ? enc.encode('evil();'.padEnd(d.length, ' ')) : d)],
    ['a truncated file', (n, d) => (n === 'styles.css' ? d.slice(0, 2) : d)],
  ])('writes nothing when the server sends %s', async (_name, file) => {
    const r = await makeRelease(6);
    const u = updater(r, { serverOpts: { file } });
    await u.service.check();
    const s = await u.service.install();
    expect(s.kind).toBe('failed');
    expect(s.message).toMatch(/nothing was changed/);
    expect(u.writes).toEqual([]);
  });

  it('refuses a signed release whose manifest does not match', async () => {
    const r = await makeRelease(6);
    const evilManifest = enc.encode(JSON.stringify({ id: 'other-plugin', version: '0.1.0' }));
    r.files['manifest.json'] = evilManifest;
    const doc = { ...r.doc, files: (r.doc.files as { name: string }[]).map((f) => (f.name === 'manifest.json' ? { name: f.name, sha256: sha(evilManifest), size: evilManifest.length } : f)) };
    const releaseJson = JSON.stringify(doc, null, 2) + '\n';
    const signature = b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer.pair.privateKey, enc.encode(releaseJson)));
    const u = updater({ ...r, doc, releaseJson, signature });
    await u.service.check();
    expect((await u.service.install()).kind).toBe('failed');
    expect(u.writes).toEqual([]);
  });

  it('stops before the marker when a write cannot be verified', async () => {
    const r = await makeRelease(6);
    const u = updater(r);
    u.corruptOn('main.js');
    await u.service.check();
    const s = await u.service.install();
    expect(s.kind).toBe('failed');
    expect(u.writes).not.toContain('release.json');
    // The next check offers the release again (no completion marker on disk).
    expect((await u.service.check()).available?.onDisk).toBe(false);
  });

  it('only reloads when vault sync already delivered the release', async () => {
    const r = await makeRelease(6);
    const u = updater(r, { folder: memoryFolder({ 'release.json': enc.encode(r.releaseJson) }).folder });
    const checked = await u.service.check();
    expect(checked.available?.onDisk).toBe(true);
    const before = u.calls.length;
    expect((await u.service.install()).kind).toBe('installed');
    expect(u.calls.length).toBe(before); // no downloads
  });

  it('install without a prior check runs the check itself; concurrent calls share one run', async () => {
    const r = await makeRelease(8);
    const u = updater(r);
    const [a, b] = await Promise.all([u.service.install(), u.service.install()]);
    expect(a).toBe(b);
    expect(a.kind).toBe('installed');
    expect(u.writes.filter((w) => w === 'main.js')).toHaveLength(1);
  });

  it('never exposes the token in any snapshot', async () => {
    const r = await makeRelease(6);
    const u = updater(r);
    const seen: unknown[] = [];
    u.service.subscribe((s) => seen.push(s));
    await u.service.check();
    await u.service.install();
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
    expect(u.calls.every((c) => c.headers.Authorization === `Bearer ${TOKEN}`)).toBe(true);
  });
});
