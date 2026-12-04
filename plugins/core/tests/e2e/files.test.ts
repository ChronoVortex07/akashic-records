// Two headless plugin devices exercising attachment sync through the real API and sync server.
// Run only through scripts/e2e.sh; the ordinary unit suite has no KAPI_E2E_URL.
import { readdirSync, readFileSync } from 'node:fs';

import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { newId, TEXT_KEY } from '@akashic-records/sync-shared';
import { IDBFactory } from 'fake-indexeddb';
import { Notice } from 'obsidian';
import type * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { SignInFlow } from '../../src/account/signin';
import { SessionManager, type SecretStore } from '../../src/account/session';
import type { Clock } from '../../src/client/connection';
import {
  API_VERSION_HEADER,
  CLIENT_API_VERSION,
  safeJson,
  type CapabilitiesV2,
} from '../../src/client/contract';
import { NetworkError, type HttpTransport } from '../../src/client/transport';
import { inventoryLocalNotes, planBinding } from '../../src/sync/binding';
import { SyncApi } from '../../src/sync/api';
import type { NodeView, StartUploadResponse } from '../../src/sync/contract';
import { SyncEngine } from '../../src/sync/engine';
import type { WebSocketLike } from '../../src/sync/feed';
import { sha256Bytes } from '../../src/sync/hash';
import { openLocalStore, type Binding, type LocalNode, type LocalStore } from '../../src/sync/store';
import type { ThumbnailRenderer } from '../../src/sync/thumbnailRenderer';
import { deferred, FakeClock } from '../helpers';
import { seedLegacyStore } from '../legacyStore';
import { TreeSync } from '../../src/sync/tree';
import { MemoryVault } from '../memoryVault';

const URL_ = process.env.KAPI_E2E_URL;
const MAIL = process.env.KAPI_E2E_MAIL_DIR;
const OWNER_EMAIL = 'e2e-owner@example.com';
const TEST_TIMEOUT = 60_000;
const PIECE_BYTES = 4_194_304;
const OWNER_QUOTA_GIB = '10';
const LOG_CANARY_FOLDER = 'ARLogCanaryMedia-4a1e';
const LOG_CANARY_NAME = 'ARLogCanaryAttachment-5c2d.png';
const LOG_CANARY_PATH = `${LOG_CANARY_FOLDER}/${LOG_CANARY_NAME}`;
const LOG_CANARY_BYTES = new TextEncoder().encode(
  '\u0089PNG\r\n\u001a\nAR_LOG_CANARY_FILE_BYTES_2e6f',
);
const FAKE_THUMBNAIL_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x41, 0x6b, 0x61, 0x73, 0x68, 0x69, 0x63,
]);

const fetchTransport: HttpTransport = async (request) => {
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

const nodeClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

class MemorySecrets implements SecretStore {
  private readonly values = new Map<string, string>();

  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }

  set(name: string, value: string): void {
    this.values.set(name, value);
  }
}

class BrowserSession {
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

interface SignedInDevice {
  sessions: SessionManager;
  api: SyncApi;
  transport: HttpTransport;
  capabilities: CapabilitiesV2;
  uploadStartResponses: Array<{ status: number; text: string }>;
}

interface Runtime {
  auth: SignedInDevice;
  vault: MemoryVault;
  store: LocalStore;
  engine: SyncEngine;
  binding: Binding;
}

interface Fixture {
  a: Runtime;
  b: Runtime;
}

interface RuntimeOptions {
  clock?: Clock;
  legacy?: { nodes: LocalNode[]; cursor: number };
  isMobile?: boolean;
  mobileDownloadMb?: () => number | null;
  createThumbnailRenderer?: () => ThumbnailRenderer;
}

const runtimes: Runtime[] = [];
let deviceA: SignedInDevice;
let deviceB: SignedInDevice;
let adminBrowser: BrowserSession;
let installSequence = 101;
let quotaReduced = false;

beforeAll(async () => {
  if (URL_ === undefined) return;
  Object.assign(globalThis, { window: globalThis });
  deviceA = await signIn('E2E File Device A');
  deviceB = await signIn('E2E File Device B');
  adminBrowser = await signInAdminBrowser();
}, TEST_TIMEOUT);

afterEach(async () => {
  if (quotaReduced) {
    await setOwnerQuota(OWNER_QUOTA_GIB);
    quotaReduced = false;
  }
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.engine.stop();
    runtime.store.close();
  }
  noticeMessages().length = 0;
});

afterAll(() => {
  deviceA?.sessions.dispose();
  deviceB?.sessions.dispose();
});

describe.skipIf(!URL_)('live two-device file sync', () => {
  it('an image added on A appears on B with identical bytes', async () => {
    const fixture = await createFixture();
    await fixture.a.vault.createFolder(LOG_CANARY_FOLDER);
    fixture.a.vault.emit({ type: 'create', path: LOG_CANARY_FOLDER, kind: 'folder' });
    await waitFor(
      async () => await fixture.b.vault.stat(LOG_CANARY_FOLDER) !== null,
      'attachment canary folder did not reach device B',
    );

    await fixture.a.vault.writeBinary(LOG_CANARY_PATH, LOG_CANARY_BYTES);
    await waitForCommittedFile(fixture.a, LOG_CANARY_PATH);
    await waitForFile(fixture.b, LOG_CANARY_PATH, LOG_CANARY_BYTES);

    expect(fixture.b.vault.binary(LOG_CANARY_PATH)).toEqual(LOG_CANARY_BYTES);
  }, TEST_TIMEOUT);

  it('a 9 MiB file uploads in three pieces and downloads identically', async () => {
    const fixture = await createFixture();
    const data = patternedBytes(9 * 1024 * 1024, 17);
    const originalPutPiece = fixture.a.auth.api.putPiece.bind(fixture.a.auth.api);
    const pieces: Array<{ index: number; size: number }> = [];
    fixture.a.auth.api.putPiece = async (uploadId, index, piece, sha256) => {
      pieces.push({ index, size: piece.byteLength });
      return originalPutPiece(uploadId, index, piece, sha256);
    };
    try {
      await fixture.a.vault.writeBinary('nine-mebibytes.bin', data);
      await waitForFile(fixture.b, 'nine-mebibytes.bin', data, 30_000);
    } finally {
      fixture.a.auth.api.putPiece = originalPutPiece;
    }

    expect(pieces).toEqual([
      { index: 0, size: PIECE_BYTES },
      { index: 1, size: PIECE_BYTES },
      { index: 2, size: 1024 * 1024 },
    ]);
    expect(fixture.b.vault.binary('nine-mebibytes.bin')).toEqual(data);
  }, TEST_TIMEOUT);

  it('an upload interrupted after one piece resumes without resending it', async () => {
    const fixture = await createFixture();
    const data = patternedBytes(9 * 1024 * 1024, 29);
    const originalStartUpload = fixture.a.auth.api.startUpload.bind(fixture.a.auth.api);
    const originalPutPiece = fixture.a.auth.api.putPiece.bind(fixture.a.auth.api);
    const starts: StartUploadResponse[] = [];
    const attempts: number[] = [];
    let interrupted = false;
    fixture.a.auth.api.startUpload = async (vaultId, request) => {
      const result = await originalStartUpload(vaultId, request);
      starts.push(result);
      return result;
    };
    fixture.a.auth.api.putPiece = async (uploadId, index, piece, sha256) => {
      attempts.push(index);
      if (index === 1 && !interrupted) {
        interrupted = true;
        throw new NetworkError('injected interruption after one stored piece');
      }
      return originalPutPiece(uploadId, index, piece, sha256);
    };
    try {
      await fixture.a.vault.writeBinary('resumable-video.mp4', data);
      await waitForFile(fixture.b, 'resumable-video.mp4', data, 30_000);
    } finally {
      fixture.a.auth.api.startUpload = originalStartUpload;
      fixture.a.auth.api.putPiece = originalPutPiece;
    }

    const openStarts = starts.filter((start) => start.status === 'open');
    expect(openStarts[0]?.missing).toEqual([0, 1, 2]);
    expect(openStarts.at(-1)?.missing).toEqual([1, 2]);
    expect(attempts).toEqual([0, 1, 1, 2]);
    expect(attempts.filter((index) => index === 0)).toHaveLength(1);
  }, TEST_TIMEOUT);

  it('replacing the same file on both offline keeps both versions and notices the later committer', async () => {
    const fixture = await createFixture();
    const path = 'offline-photo.png';
    const baseline = new TextEncoder().encode('offline baseline');
    await fixture.a.vault.writeBinary(path, baseline);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForFile(fixture.b, path, baseline);
    await Promise.all([fixture.a.engine.stop(), fixture.b.engine.stop()]);

    const fromA = new TextEncoder().encode('replacement from device A');
    const fromB = new TextEncoder().encode('replacement from device B');
    const hashA = await sha256Bytes(fromA);
    const hashB = await sha256Bytes(fromB);
    await Promise.all([
      fixture.a.vault.writeBinary(path, fromA),
      fixture.b.vault.writeBinary(path, fromB),
    ]);
    noticeMessages().length = 0;

    await fixture.a.engine.start(fixture.a.binding);
    await waitFor(
      async () => (await fileNode(fixture.a, path))?.content?.sha256 === hashA,
      'device A offline replacement did not commit first',
    );
    await fixture.b.engine.start(fixture.b.binding);
    await waitFor(
      async () => (await fileNode(fixture.b, path))?.content?.sha256 === hashB,
      'device B offline replacement did not become the later commit',
    );
    await Promise.all([
      waitForFile(fixture.a, path, fromB),
      waitForFile(fixture.b, path, fromB),
    ]);

    const versions = await fixture.a.auth.api.listFileVersions(node.id);
    expect(versions.versions.map(({ sha256 }) => sha256)).toEqual(
      expect.arrayContaining([hashA, hashB]),
    );
    expect(noticeMessages()).toContain(
      `${path}: your version replaced a newer one from E2E File Device A. Theirs is in the file's history.`,
    );
  }, TEST_TIMEOUT);

  it('a large file becomes a 0-byte placeholder on B and is never uploaded', async () => {
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const path = 'mobile-placeholder.mp4';
    const data = patternedBytes(2 * 1024 * 1024, 41);
    const startUpload = vi.spyOn(fixture.b.auth.api, 'startUpload');
    try {
      await fixture.a.vault.writeBinary(path, data);
      const node = await waitForCommittedFile(fixture.a, path);
      await waitForPlaceholder(fixture.b, node.id);
      await (fixture.b.engine as unknown as { changeTail: Promise<void> }).changeTail;

      expect(await fixture.b.vault.stat(path)).toMatchObject({ size: 0 });
      expect(fixture.b.vault.binary(path)).toEqual(new Uint8Array());
      expect(await fixture.b.store.transfers()).toEqual([]);
      expect(startUpload).not.toHaveBeenCalled();
      expect((await fixture.a.auth.api.listFileVersions(node.id)).versions).toHaveLength(1);
    } finally {
      startUpload.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('B opening the placeholder downloads the real bytes', async () => {
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const path = 'mobile-open.mp4';
    const data = patternedBytes(2 * 1024 * 1024, 43);
    await fixture.a.vault.writeBinary(path, data);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForPlaceholder(fixture.b, node.id);

    await expect(fixture.b.engine.openPlaceholder(path)).resolves.toBe('downloaded');
    await waitForFile(fixture.b, path, data);
    await waitFor(
      () => fixture.b.engine.getStatus().files.placeholders.length === 0,
      'opened mobile attachment remained a placeholder',
    );
    expect((await fixture.b.store.fileStates()).find((state) => state.nodeId === node.id))
      .toMatchObject({ status: 'synced', pinned: true });
  }, TEST_TIMEOUT);

  it('renaming and deleting a placeholder on B syncs to A', async () => {
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const path = 'placeholder-tree.bin';
    const renamedPath = 'placeholder-renamed.bin';
    const data = patternedBytes(2 * 1024 * 1024, 47);
    const applyOps = vi.spyOn(fixture.b.auth.api, 'applyOps');
    try {
      await fixture.a.vault.writeBinary(path, data);
      const node = await waitForCommittedFile(fixture.a, path);
      await waitForPlaceholder(fixture.b, node.id);

      await fixture.b.vault.rename(path, renamedPath);
      fixture.b.vault.emit({ type: 'rename', oldPath: path, path: renamedPath, kind: 'file' });
      await waitForFile(fixture.a, renamedPath, data);
      expect(await fixture.a.vault.stat(path)).toBeNull();
      expect(await fixture.b.vault.stat(renamedPath)).toMatchObject({ size: 0 });
      expect((await fileNode(fixture.a, renamedPath))?.id).toBe(node.id);

      await fixture.b.vault.trash(renamedPath);
      fixture.b.vault.emit({ type: 'delete', path: renamedPath, kind: 'file' });
      await waitFor(
        async () => await fixture.a.vault.stat(renamedPath) === null,
        'placeholder delete on B did not reach device A',
      );
      await waitFor(
        async () => (await fixture.a.auth.api.listTrash(fixture.a.binding.vaultId)).entries
          .some((entry) => entry.node_id === node.id),
        'placeholder delete on B did not reach server trash',
      );

      const operations = applyOps.mock.calls.flatMap(([, ops]) => ops);
      expect(operations).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'rename', node_id: node.id, name: renamedPath }),
        expect.objectContaining({ type: 'delete', node_id: node.id }),
      ]));
    } finally {
      applyOps.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('writing content into a placeholder on B creates a second version of the same node', async () => {
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const path = 'filled-placeholder.bin';
    const original = patternedBytes(2 * 1024 * 1024, 59);
    const replacement = new TextEncoder().encode('content written into the mobile placeholder');
    const originalHash = await sha256Bytes(original);
    const replacementHash = await sha256Bytes(replacement);
    await fixture.a.vault.writeBinary(path, original);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForPlaceholder(fixture.b, node.id);
    expect((await fixture.a.auth.api.listFileVersions(node.id)).versions).toHaveLength(1);

    await fixture.b.vault.writeBinary(path, replacement);
    await waitFor(
      async () => (await fileNode(fixture.a, path))?.content?.sha256 === replacementHash,
      'content written into B placeholder did not commit on the same server node',
    );
    await waitForFile(fixture.a, path, replacement);

    const current = await fileNode(fixture.a, path);
    const versions = await fixture.a.auth.api.listFileVersions(node.id);
    expect(current?.id).toBe(node.id);
    expect(versions.versions).toHaveLength(2);
    expect(versions.versions.map(({ sha256 }) => sha256)).toEqual(
      expect.arrayContaining([originalHash, replacementHash]),
    );
    expect((await fixture.a.auth.api.getTree(fixture.a.binding.vaultId)).nodes
      .filter((candidate) => candidate.kind === 'file' && candidate.name === path)).toHaveLength(1);
  }, TEST_TIMEOUT);

  it("A's thumbnail signal lets B fetch by content and use the cache offline", async () => {
    const rendering = deferred<void>();
    const clock = new FakeClock();
    const render = vi.fn(async () => { await rendering.promise; return { data: FAKE_THUMBNAIL_JPEG, type: 'image/jpeg' as const }; });
    const fixture = await createFixture({
      a: { createThumbnailRenderer: () => ({ render }) },
      b: { isMobile: true, mobileDownloadMb: () => 1, clock },
    });
    const path = 'thumbnail-prefetch.png';
    const data = patternedBytes(2 * 1024 * 1024, 61);

    await fixture.a.vault.writeBinary(path, data);
    const node = await waitForCommittedFile(fixture.a, path);
    const versionId = node.content?.version_id;
    const sha256 = node.content?.sha256;
    if (versionId === undefined || sha256 === undefined) throw new Error('thumbnail fixture did not commit content');
    await waitForPlaceholder(fixture.b, node.id);
    expect(await fixture.b.store.contentThumbnail(node.id, sha256)).toBeNull();
    rendering.resolve();
    await waitFor(
      async () => equalOptionalBytes(
        await fixture.a.auth.api.getContentThumbnail(node.id, sha256),
        FAKE_THUMBNAIL_JPEG,
      ),
      'device A did not upload its rendered thumbnail',
    );
    expect(render).toHaveBeenCalledWith({ path, bytes: data, extension: 'png' });

    const getContentThumbnail = vi.spyOn(fixture.b.auth.api, 'getContentThumbnail');
    try {
      await waitFor(
        async () => {
          clock.advance(0);
          return equalOptionalBytes(
            (await fixture.b.store.contentThumbnail(node.id, sha256))?.data ?? null,
            FAKE_THUMBNAIL_JPEG,
          );
        },
        'device B did not prefetch the thumbnail',
      );
      expect(getContentThumbnail).toHaveBeenCalledWith(node.id, sha256);

      getContentThumbnail.mockClear();
      getContentThumbnail.mockRejectedValue(new NetworkError('injected offline thumbnail request'));
      const thumbnail = await fixture.b.engine.thumbnailFor(node.id, sha256);
      if (thumbnail === null) throw new Error('prefetched thumbnail was unavailable offline');
      try {
        const response = await fetch(thumbnail.url);
        expect(response.headers.get('content-type')).toBe('image/jpeg');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(FAKE_THUMBNAIL_JPEG);
        expect(getContentThumbnail).not.toHaveBeenCalled();
      } finally {
        thumbnail.revoke();
      }
    } finally {
      getContentThumbnail.mockRestore();
    }
  }, TEST_TIMEOUT);

  it("a remote delete removes B's placeholder outright", async () => {
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const path = 'remote-placeholder-delete.bin';
    const data = patternedBytes(2 * 1024 * 1024, 73);
    await fixture.a.vault.writeBinary(path, data);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForPlaceholder(fixture.b, node.id);
    const applyOps = vi.spyOn(fixture.b.auth.api, 'applyOps');
    try {
      await fixture.a.vault.trash(path);
      fixture.a.vault.emit({ type: 'delete', path, kind: 'file' });
      await waitFor(
        async () => await fixture.b.vault.stat(path) === null,
        'remote delete did not remove device B placeholder',
      );
      await waitFor(
        async () => (await fixture.a.auth.api.listTrash(fixture.a.binding.vaultId)).entries
          .some((entry) => entry.node_id === node.id),
        'remote delete did not reach server trash',
      );
      await (fixture.b.engine as unknown as { changeTail: Promise<void> }).changeTail;

      expect(fixture.b.vault.calls.filter((call) => call.method === 'deleteFile' && call.path === path))
        .toEqual([{ method: 'deleteFile', path }]);
      expect(fixture.b.vault.calls.some((call) => call.method === 'trash' && call.path === path)).toBe(false);
      expect(applyOps.mock.calls.flatMap(([, ops]) => ops)
        .some((operation) => operation.type === 'delete' && operation.node_id === node.id)).toBe(false);
    } finally {
      applyOps.mockRestore();
    }
  }, TEST_TIMEOUT);

  it("B (desktop) shows an incoming placeholder and thumbnail before A's first piece, then downloads at commit", async () => {
    const path = 'preview-desktop-before-piece.png';
    const data = patternedBytes(2 * 1024 * 1024, 79);
    const firstPiece = deferred<void>();
    const render = vi.fn(async () => ({
      data: FAKE_THUMBNAIL_JPEG,
      type: 'image/jpeg' as const,
    }));
    const fixture = await createFixture({
      a: { createThumbnailRenderer: () => ({ render }) },
      b: { isMobile: false },
    });
    const originalPutPiece = fixture.a.auth.api.putPiece.bind(fixture.a.auth.api);
    const putPiece = vi.spyOn(fixture.a.auth.api, 'putPiece').mockImplementation(
      async (uploadId, index, piece, sha256) => {
        await firstPiece.promise;
        return originalPutPiece(uploadId, index, piece, sha256);
      },
    );
    const getContentThumbnail = vi.spyOn(fixture.b.auth.api, 'getContentThumbnail');
    try {
      await fixture.a.vault.writeBinary(path, data);
      await waitFor(() => putPiece.mock.calls.length === 1, "A did not reach the held first piece");
      const node = await waitForIncomingFile(fixture.a, path);
      const incoming = node.incoming;
      if (incoming === null || incoming === undefined) throw new Error('server omitted incoming content');
      await waitForIncomingPlaceholder(fixture.b, node.id);
      await waitFor(
        async () => equalOptionalBytes(
          (await fixture.b.store.contentThumbnail(node.id, incoming.sha256))?.data ?? null,
          FAKE_THUMBNAIL_JPEG,
        ),
        'device B did not fetch the incoming thumbnail before the first piece',
      );

      expect((await fileNode(fixture.a, path))?.incoming).toMatchObject({
        sha256: incoming.sha256,
        size: data.byteLength,
        received: 0,
        thumbnail: true,
      });
      expect(await fixture.b.vault.stat(path)).toMatchObject({ size: 0 });
      expect(fixture.b.vault.binary(path)).toEqual(new Uint8Array());
      expect((await fixture.b.store.fileStates()).find((state) => state.nodeId === node.id))
        .toMatchObject({ status: 'placeholder', incoming: true, size: data.byteLength });
      expect(getContentThumbnail).toHaveBeenCalledWith(node.id, incoming.sha256);

      firstPiece.resolve();
      await waitForFile(fixture.b, path, data, 30_000);
      await waitFor(
        () => !fixture.b.engine.getStatus().files.incoming.some((file) => file.nodeId === node.id),
        'desktop device retained incoming state after commit',
      );
      expect((await fixture.b.store.fileStates()).find((state) => state.nodeId === node.id))
        .toMatchObject({ status: 'synced', sha256: incoming.sha256 });
    } finally {
      firstPiece.resolve();
      putPiece.mockRestore();
      getContentThumbnail.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('B (mobile) keeps a large incoming file as a placeholder at commit', async () => {
    const path = 'preview-mobile-at-commit.bin';
    const data = patternedBytes(2 * 1024 * 1024, 83);
    const firstPiece = deferred<void>();
    const fixture = await createFixture({
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const originalPutPiece = fixture.a.auth.api.putPiece.bind(fixture.a.auth.api);
    const putPiece = vi.spyOn(fixture.a.auth.api, 'putPiece').mockImplementation(
      async (uploadId, index, piece, sha256) => {
        await firstPiece.promise;
        return originalPutPiece(uploadId, index, piece, sha256);
      },
    );
    const startUpload = vi.spyOn(fixture.b.auth.api, 'startUpload');
    try {
      await fixture.a.vault.writeBinary(path, data);
      await waitFor(() => putPiece.mock.calls.length === 1, "A did not reach the held first piece");
      const node = await waitForIncomingFile(fixture.a, path);
      await waitForIncomingPlaceholder(fixture.b, node.id);
      expect(await fixture.b.vault.stat(path)).toMatchObject({ size: 0 });

      firstPiece.resolve();
      const committed = await waitForCommittedFile(fixture.a, path);
      await waitForPlaceholder(fixture.b, committed.id);
      await waitFor(
        () => !fixture.b.engine.getStatus().files.incoming.some((file) => file.nodeId === committed.id),
        'mobile device retained incoming state after commit',
      );
      await (fixture.b.engine as unknown as { changeTail: Promise<void> }).changeTail;

      expect(await fixture.b.vault.stat(path)).toMatchObject({ size: 0 });
      expect(fixture.b.vault.binary(path)).toEqual(new Uint8Array());
      const state = (await fixture.b.store.fileStates()).find((entry) => entry.nodeId === committed.id);
      expect(state).toMatchObject({ status: 'placeholder', size: data.byteLength });
      expect(state?.incoming).toBeUndefined();
      expect(startUpload).not.toHaveBeenCalled();
    } finally {
      firstPiece.resolve();
      putPiece.mockRestore();
      startUpload.mockRestore();
    }
  }, TEST_TIMEOUT);

  it("deleting the file on A mid-upload removes B's placeholder", async () => {
    const path = 'preview-delete-mid-upload.bin';
    const data = patternedBytes(PIECE_BYTES + 1024 * 1024, 89);
    const firstPiece = deferred<void>();
    const fixture = await createFixture({ b: { isMobile: false } });
    const originalPutPiece = fixture.a.auth.api.putPiece.bind(fixture.a.auth.api);
    const originalCommitUpload = fixture.a.auth.api.commitUpload.bind(fixture.a.auth.api);
    const successfulCommits: string[] = [];
    const putPiece = vi.spyOn(fixture.a.auth.api, 'putPiece').mockImplementation(
      async (uploadId, index, piece, sha256) => {
        await firstPiece.promise;
        return originalPutPiece(uploadId, index, piece, sha256);
      },
    );
    const commitUpload = vi.spyOn(fixture.a.auth.api, 'commitUpload').mockImplementation(
      async (uploadId) => {
        const result = await originalCommitUpload(uploadId);
        successfulCommits.push(uploadId);
        return result;
      },
    );
    const applyOps = vi.spyOn(fixture.b.auth.api, 'applyOps');
    try {
      await fixture.a.vault.writeBinary(path, data);
      await waitFor(() => putPiece.mock.calls.length === 1, "A did not reach the held first piece");
      expect(putPiece.mock.calls[0]?.[1]).toBe(0);
      expect(putPiece.mock.calls[0]?.[2]).toHaveLength(PIECE_BYTES);
      const node = await waitForIncomingFile(fixture.a, path);
      await waitForIncomingPlaceholder(fixture.b, node.id);
      expect(node.content).toBeNull();
      expect((await fixture.a.auth.api.listFileVersions(node.id)).versions).toEqual([]);
      expect(await fixture.b.vault.stat(path)).toMatchObject({ size: 0 });

      await fixture.a.vault.trash(path);
      fixture.a.vault.emit({ type: 'delete', path, kind: 'file' });
      await waitFor(
        async () => (await fixture.a.auth.api.listTrash(fixture.a.binding.vaultId)).entries
          .some((entry) => entry.node_id === node.id),
        'mid-upload delete did not reach server trash',
      );
      await waitFor(
        async () => await fixture.b.vault.stat(path) === null,
        'device B retained the placeholder after A deleted the active upload',
      );

      firstPiece.resolve();
      await waitFor(
        () => fixture.a.engine.getStatus().files.transfer === null &&
          fixture.a.engine.getStatus().files.queued === 0,
        'device A retained upload work after deleting the active upload',
      );
      await (fixture.b.engine as unknown as { changeTail: Promise<void> }).changeTail;

      expect(commitUpload).not.toHaveBeenCalled();
      expect(successfulCommits).toEqual([]);
      expect(fixture.b.vault.calls.some((call) =>
        call.method === 'writeBinary' && call.path === path && call.data.byteLength > 0)).toBe(false);
      expect((await fixture.b.store.fileStates()).some((state) => state.nodeId === node.id)).toBe(false);
      expect(fixture.b.engine.getStatus().files.incoming.some((file) => file.nodeId === node.id)).toBe(false);
      expect(applyOps.mock.calls.flatMap(([, ops]) => ops)
        .some((operation) => operation.type === 'delete' && operation.node_id === node.id)).toBe(false);
    } finally {
      firstPiece.resolve();
      putPiece.mockRestore();
      commitUpload.mockRestore();
      applyOps.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('a file whose bytes the server holds shows its thumbnail on B with no 404', async () => {
    const seedPath = 'preview-dedup-seed.bin';
    const path = 'preview-deduplicated-thumbnail.png';
    const data = patternedBytes(2 * 1024 * 1024, 97);
    const render = vi.fn(async ({ path: renderedPath }: { path: string }) => renderedPath === path
      ? { data: FAKE_THUMBNAIL_JPEG, type: 'image/jpeg' as const }
      : null);
    const fixture = await createFixture({
      a: { createThumbnailRenderer: () => ({ render }) },
      b: { isMobile: true, mobileDownloadMb: () => 1 },
    });
    const originalStartUpload = fixture.a.auth.api.startUpload.bind(fixture.a.auth.api);
    const targetStarts: StartUploadResponse[] = [];
    let targetPhase = false;
    const startUpload = vi.spyOn(fixture.a.auth.api, 'startUpload').mockImplementation(
      async (vaultId, request) => {
        const response = await originalStartUpload(vaultId, request);
        if (targetPhase) targetStarts.push(response);
        return response;
      },
    );
    const putPiece = vi.spyOn(fixture.a.auth.api, 'putPiece');
    const originalGetThumbnail = fixture.b.auth.api.getContentThumbnail.bind(fixture.b.auth.api);
    const targetThumbnailResponses: Array<Uint8Array | null> = [];
    const getContentThumbnail = vi.spyOn(fixture.b.auth.api, 'getContentThumbnail').mockImplementation(
      async (nodeId, sha256) => {
        const response = await originalGetThumbnail(nodeId, sha256);
        if (targetPhase) targetThumbnailResponses.push(response);
        return response;
      },
    );
    try {
      await fixture.a.vault.writeBinary(seedPath, data);
      await waitForCommittedFile(fixture.a, seedPath);
      await waitFor(
        () => fixture.a.engine.getStatus().files.transfer === null &&
          fixture.a.engine.getStatus().files.queued === 0,
        'seed upload did not settle',
      );
      targetPhase = true;
      putPiece.mockClear();

      await fixture.a.vault.writeBinary(path, data);
      const node = await waitForCommittedFile(fixture.a, path);
      const sha256 = node.content?.sha256;
      if (sha256 === undefined) throw new Error('deduplicated file did not commit content');
      await waitForPlaceholder(fixture.b, node.id);
      await waitFor(
        async () => equalOptionalBytes(
          (await fixture.b.store.contentThumbnail(node.id, sha256))?.data ?? null,
          FAKE_THUMBNAIL_JPEG,
        ),
        'device B did not fetch the deduplicated file thumbnail',
      );

      expect(targetStarts.length).toBeGreaterThan(0);
      expect(targetStarts.every((response) => response.status === 'committed')).toBe(true);
      expect(putPiece).not.toHaveBeenCalled();
      expect(targetThumbnailResponses.length).toBeGreaterThan(0);
      expect(targetThumbnailResponses.every((response) => response !== null)).toBe(true);
      expect(getContentThumbnail).toHaveBeenCalledWith(node.id, sha256);
    } finally {
      startUpload.mockRestore();
      putPiece.mockRestore();
      getContentThumbnail.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('a 0.4.0-beta.2-shaped client (version routes only) still gets thumbnails', async () => {
    const path = 'preview-beta2-thumbnail.png';
    const data = patternedBytes(32 * 1024, 101);
    const fixture = await createFixture();
    await fixture.b.engine.stop();
    await fixture.a.vault.writeBinary(path, data);
    const node = await waitForCommittedFile(fixture.a, path);
    const versionId = node.content?.version_id;
    if (versionId === undefined) throw new Error('compatibility file did not commit a version');
    const token = await fixture.b.auth.api.getAccessToken();
    if (token === null) throw new Error('compatibility client has no access token');
    const route = `/v2/files/${node.id}/versions/${versionId}/thumbnail`;
    const headers = {
      Authorization: `Bearer ${token}`,
      [API_VERSION_HEADER]: String(CLIENT_API_VERSION),
    };

    const put = await fixture.b.auth.transport({
      url: new URL(route, URL_).toString(),
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'image/jpeg' },
      body: Uint8Array.from(FAKE_THUMBNAIL_JPEG).buffer,
    });
    expect(put.status).toBe(200);

    const get = await fixture.b.auth.transport({
      url: new URL(route, URL_).toString(),
      method: 'GET',
      headers: { ...headers, Accept: 'application/octet-stream' },
      responseType: 'bytes',
    });
    expect(get.status).toBe(200);
    expect(get.headers).toMatchObject({
      'cache-control': 'no-store',
      'content-disposition': 'attachment',
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
    });
    expect(get.bytes).toBeDefined();
    expect(new Uint8Array(get.bytes!)).toEqual(FAKE_THUMBNAIL_JPEG);
  }, TEST_TIMEOUT);

  it('deleting a file trashes it on the other device and restoring brings it back', async () => {
    const fixture = await createFixture();
    const path = 'trash-and-restore.pdf';
    const data = new TextEncoder().encode('bytes retained through trash and restore');
    await fixture.a.vault.writeBinary(path, data);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForFile(fixture.b, path, data);

    await fixture.a.vault.trash(path);
    fixture.a.vault.emit({ type: 'delete', path, kind: 'file' });
    await waitFor(
      async () => await fixture.b.vault.stat(path) === null,
      'remote file deletion did not reach device B',
    );
    await waitFor(
      async () => (await fixture.a.auth.api.listTrash(fixture.a.binding.vaultId)).entries
        .some((entry) => entry.node_id === node.id),
      'deleted file did not reach server trash',
    );

    const restored = await fixture.a.auth.api.applyOps(fixture.a.binding.vaultId, [{
      op_id: newId(),
      type: 'restore',
      node_id: node.id,
    }]);
    expect(restored.results[0]?.status).toBe('ok');
    await Promise.all([
      waitForFile(fixture.a, path, data),
      waitForFile(fixture.b, path, data),
    ]);
  }, TEST_TIMEOUT);

  it('restoring an older file version reaches the other device', async () => {
    const fixture = await createFixture();
    const path = 'versioned-audio.ogg';
    const original = new TextEncoder().encode('original audio bytes');
    const replacement = new TextEncoder().encode('replacement audio bytes');
    const originalHash = await sha256Bytes(original);
    await fixture.a.vault.writeBinary(path, original);
    const node = await waitForCommittedFile(fixture.a, path);
    await waitForFile(fixture.b, path, original);

    await fixture.a.vault.writeBinary(path, replacement);
    await waitForFile(fixture.b, path, replacement);
    const versions = await fixture.a.auth.api.listFileVersions(node.id);
    const older = versions.versions.find(({ sha256 }) => sha256 === originalHash);
    if (older === undefined) throw new Error('original file version was not retained');
    await fixture.a.auth.api.restoreFileVersion(node.id, older.id);

    await Promise.all([
      waitForFile(fixture.a, path, original),
      waitForFile(fixture.b, path, original),
    ]);
    expect((await fileNode(fixture.b, path))?.content?.sha256).toBe(originalHash);
  }, TEST_TIMEOUT);

  it('quota refusal keeps notes live and resume uploads after quota restoration', async () => {
    const fixture = await createFixture({ note: 'notes remain live' });
    const note = (await fixture.a.auth.api.getTree(fixture.a.binding.vaultId)).nodes
      .find((node) => node.kind === 'note' && node.name === 'Shared.md');
    if (note === undefined) throw new Error('quota fixture note was not created');
    const [aDoc, bDoc] = await Promise.all([
      fixture.a.engine.attach(note.id, 'live'),
      fixture.b.engine.attach(note.id, 'live'),
    ]);
    await setOwnerQuota('0');
    quotaReduced = true;
    const storage = await fixture.a.auth.api.storage();
    expect(storage.quota_bytes).toBe(0);
    fixture.a.auth.uploadStartResponses.length = 0;
    noticeMessages().length = 0;
    const path = 'over-quota.bin';
    const data = patternedBytes(1024, 53);
    try {
      await fixture.a.vault.writeBinary(path, data);
      await waitFor(
        () => fixture.a.auth.uploadStartResponses.some(({ status }) => status === 409),
        'upload start did not return the quota refusal contract',
      );
      const refusal = fixture.a.auth.uploadStartResponses.find(({ status }) => status === 409);
      expect(refusal?.status).toBe(409);
      expect(safeJson(refusal?.text ?? '')).toMatchObject({
        error: {
          code: 'quota_exceeded',
          used_bytes: storage.used_bytes,
          quota_bytes: storage.quota_bytes,
          owner: 'you',
        },
      });

      await waitFor(
        () => fixture.a.engine.getStatus().files.quotaBlocked?.path === path,
        'over-quota upload was not refused',
      );

      expect(fixture.a.engine.getStatus().files.quotaBlocked).toMatchObject({ path, owner: 'you' });
      expect(await fixture.b.vault.stat(path)).toBeNull();
      expect(noticeMessages().some((message) =>
        message.includes(`${path} was not uploaded: your storage is full`))).toBe(true);

      aDoc.getText(TEXT_KEY).insert(aDoc.getText(TEXT_KEY).length, ' after refusal');
      await waitFor(
        () => docText(bDoc) === 'notes remain live after refusal',
        'note edits stopped while the attachment upload was over quota',
      );
      expect(docText(bDoc)).toBe('notes remain live after refusal');
      // RED state: the eventual recovery assertion fails while storage is refused.
      await expect(assertFileDelivered(fixture.b, path, data)).rejects.toThrow();
      await setOwnerQuota(OWNER_QUOTA_GIB);
      quotaReduced = false;
      await fixture.a.engine.onResume();
      await waitForFile(fixture.b, path, data);
      await waitFor(() => fixture.a.engine.getStatus().files.quotaBlocked === null &&
        fixture.a.engine.getStatus().files.queued === 0 && fixture.a.engine.getStatus().files.transfer === null,
      'quota recovery did not clear blocked work');
      await assertFileDelivered(fixture.b, path, data);
      expect(await fixture.a.store.transfers()).toEqual([]);
      expect((await waitForCommittedFile(fixture.a, path)).content?.sha256).toBe(await sha256Bytes(data));
    } finally {
      await setOwnerQuota(OWNER_QUOTA_GIB);
      quotaReduced = false;
    }
  }, TEST_TIMEOUT);

  it('two seeded v5 devices converge while B meets A before its first content commit', async () => {
    const path = 'already-present.epub';
    const data = patternedBytes(32 * 1024, 67);
    const vaultId = newId();
    const created = await deviceA.api.createVault(vaultId, 'Legacy file devices');
    const binding: Binding = {
      serviceUrl: URL_!, vaultId, vaultName: created.vault.name,
      userId: deviceA.capabilities.auth.user.id, boundAt: 1,
    };
    const aVault = new MemoryVault();
    const bVault = new MemoryVault();
    await aVault.writeBinary(path, data);
    await bVault.writeBinary(path, data);
    const held = deferred<void>();
    const reached = deferred<void>();
    const originalStart = deviceA.api.startUpload.bind(deviceA.api);
    const start = vi.spyOn(deviceA.api, 'startUpload').mockImplementation(async (...args) => {
      reached.resolve();
      await held.promise;
      return originalStart(...args);
    });
    try {
      const a = await bindRuntime(deviceA, aVault, binding, new IDBFactory(), { legacy: { nodes: [], cursor: 0 } });
      await reached.promise;
      const before = await deviceA.api.getTree(vaultId);
      expect(before.nodes).toHaveLength(1);
      const pending = before.nodes[0]!;
      expect(pending.content).toBeNull();
      expect((await deviceA.api.listFileVersions(pending.id)).versions).toHaveLength(0);
      // B's 2A store has already consumed A's contentless node, with the same bytes on disk.
      const b = await bindRuntime(deviceB, bVault, binding, new IDBFactory(), { legacy: {
        nodes: [legacyFileNode(pending, path)], cursor: before.seq,
      } });
      const committed = await waitForCommittedFile(b, path);
      expect(committed.id).toBe(pending.id);
      held.resolve();
      await waitFor(async () => (await a.store.fileStates()).some((state) => state.status === 'synced') &&
        (await b.store.fileStates()).some((state) => state.status === 'synced') &&
        (await a.store.transfers()).length === 0 && (await b.store.transfers()).length === 0,
      'upgraded devices did not finish their shared attachment');
      const tree = await deviceA.api.getTree(vaultId);
      expect(tree.nodes).toHaveLength(1);
      expect((await deviceA.api.listFileVersions(pending.id)).versions).toHaveLength(1);
      for (const runtime of [a, b]) {
        await assertFileDelivered(runtime, path, data);
        expect((await runtime.vault.list()).map((entry) => entry.path)).toEqual([path]);
        expect(await runtime.store.filesReconciledAt()).not.toBeNull();
        expect(await runtime.store.getBinding()).toEqual(binding);
      }
    } finally {
      held.resolve();
      start.mockRestore();
    }
  }, TEST_TIMEOUT);

  it('a consumed v5 attachment fails without relisting and downloads after the real upgrade', async () => {
    const path = 'consumed-by-2a.bin';
    const data = patternedBytes(1024, 71);
    const fixture = await createFixture({ aFiles: { [path]: data } });
    const committed = await waitForCommittedFile(fixture.a, path);
    await fixture.b.engine.stop();
    const snapshot = await deviceA.api.getTree(fixture.a.binding.vaultId);
    const legacy = { nodes: [legacyFileNode(committed, path)], cursor: snapshot.seq };
    // Executable RED control: restore the pre-fix omission against the real service.
    const noRelist = vi.spyOn(TreeSync.prototype, 'relist').mockResolvedValue();
    let old: Runtime | undefined;
    try {
      old = await bindRuntime(deviceB, new MemoryVault(), fixture.a.binding, new IDBFactory(), { legacy });
      await expect(assertFileDelivered(old, path, data)).rejects.toThrow();
      expect(old.engine.getStatus().files.placeholders).toEqual([]);
    } finally {
      noRelist.mockRestore();
      await old?.engine.stop();
    }
    const upgraded = await bindRuntime(deviceB, new MemoryVault(), fixture.a.binding, new IDBFactory(), { legacy });
    await waitForFile(upgraded, path, data);
    await assertFileDelivered(upgraded, path, data);
    expect((await deviceA.api.listFileVersions(committed.id)).versions).toHaveLength(1);
  }, TEST_TIMEOUT);
});

async function signIn(deviceName: string): Promise<SignedInDevice> {
  if (URL_ === undefined) throw new Error('KAPI_E2E_URL is required');
  const installId = (installSequence++).toString(16).padStart(16, '0');
  const secrets = new MemorySecrets();
  const uploadStartResponses: Array<{ status: number; text: string }> = [];
  const transport: HttpTransport = async (request) => {
    const response = await fetchTransport(request);
    if (
      request.method === 'POST' &&
      /\/v2\/vaults\/[^/]+\/uploads$/.test(new URL(request.url).pathname)
    ) {
      uploadStartResponses.push({ status: response.status, text: response.text });
    }
    return response;
  };
  const sessions = new SessionManager(transport, secrets, installId, nodeClock);
  const flow = new SignInFlow(sessions, secrets, installId, nodeClock);
  const startUrl = await flow.begin(URL_, deviceName, 'linux');
  if (startUrl === null) throw new Error('SignInFlow did not return a browser URL');
  const browser = new BrowserSession();
  const start = await browser.get(startUrl);
  const before = mailFiles();
  const requested = await browser.postForm('/auth/email', {
    csrf: csrfFrom(await start.text()),
    email: OWNER_EMAIL,
  });
  const form = await browser.get(locationOf(requested));
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(before),
  });
  const done = await browser.get(locationOf(verified));
  const code = extract(await done.text(), /<p class="code">([0-9A-Z]{5}-[0-9A-Z]{5})<\/p>/, 'fallback code');
  await flow.completeFromTypedCode(code);
  flow.dispose();
  const api = new SyncApi(transport, sessions, URL_, 5_000);
  return { sessions, api, transport, capabilities: await api.capabilities(), uploadStartResponses };
}

async function signInAdminBrowser(): Promise<BrowserSession> {
  const browser = new BrowserSession();
  const start = await browser.get('/auth/start?client=web');
  const before = mailFiles();
  const requested = await browser.postForm('/auth/email', {
    csrf: csrfFrom(await start.text()),
    email: OWNER_EMAIL,
  });
  const form = await browser.get(locationOf(requested));
  const verified = await browser.postForm('/auth/email/verify', {
    csrf: csrfFrom(await form.text()),
    code: await emailCode(before),
  });
  if (verified.status !== 303 || locationOf(verified) !== '/account') {
    throw new Error(`Web admin sign-in returned ${verified.status}`);
  }
  const account = await browser.get('/account');
  if (account.status !== 200) throw new Error(`Admin account page returned ${account.status}`);
  return browser;
}

async function createFixture(options: {
  note?: string;
  aFiles?: Readonly<Record<string, Uint8Array>>;
  bFiles?: Readonly<Record<string, Uint8Array>>;
  a?: RuntimeOptions;
  b?: RuntimeOptions;
} = {}): Promise<Fixture> {
  const vaultId = newId();
  const created = await deviceA.api.createVault(vaultId, `E2E files ${vaultId.slice(0, 8)}`);
  const binding: Binding = {
    serviceUrl: URL_!,
    vaultId,
    vaultName: created.vault.name,
    userId: deviceA.capabilities.auth.user.id,
    boundAt: Date.now(),
  };
  const aVault = new MemoryVault(options.note === undefined ? {} : { 'Shared.md': options.note });
  const bVault = new MemoryVault();
  await seedFiles(aVault, options.aFiles);
  await seedFiles(bVault, options.bFiles);
  const a = await bindRuntime(deviceA, aVault, binding, new IDBFactory(), options.a);
  const b = await bindRuntime(deviceB, bVault, binding, new IDBFactory(), options.b);
  return { a, b };
}

async function seedFiles(
  vault: MemoryVault,
  files: Readonly<Record<string, Uint8Array>> | undefined,
): Promise<void> {
  for (const [path, data] of Object.entries(files ?? {})) await vault.writeBinary(path, data);
}

async function bindRuntime(
  auth: SignedInDevice,
  vault: MemoryVault,
  binding: Binding,
  idb: IDBFactory,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  if (options.legacy) await seedLegacyStore(idb, 'akashic-files-e2e', binding, options.legacy.nodes, options.legacy.cursor);
  const store = await openLocalStore('akashic-files-e2e', idb);
  const engine = new SyncEngine({
    api: auth.api,
    store,
    adapter: vault,
    deviceName: auth.capabilities.auth.device_name,
    deviceSessionId: auth.capabilities.auth.device_session_id,
    createThumbnailRenderer: options.createThumbnailRenderer ?? (() => ({ render: async () => null })),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    openFeedSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as WebSocketLike,
    createDocSocket: (url) => new HocuspocusProviderWebsocket({
      url,
      WebSocketPolyfill: WebSocket,
      delay: 10,
      minDelay: 10,
      maxDelay: 100,
      jitter: false,
    }),
    ...(options.isMobile === undefined ? {} : { isMobile: options.isMobile }),
    ...(options.mobileDownloadMb === undefined ? {} : { mobileDownloadMb: options.mobileDownloadMb }),
  });
  const runtime = { auth, vault, store, engine, binding };
  runtimes.push(runtime);
  if (options.legacy) {
    expect(await store.getBinding()).toEqual(binding);
    expect(await store.cursor()).toBe(options.legacy.cursor);
    expect(await store.filesReconciledAt()).toBeNull();
    await engine.start(binding);
    return runtime;
  }
  const plan = planBinding(
    await inventoryLocalNotes(vault),
    await auth.api.getTree(binding.vaultId),
    vault.configDir,
  );
  const result = await engine.bind(binding, plan, () => undefined);
  if (!result.committed) throw new Error('E2E file binding was not committed');
  return runtime;
}

async function waitForCommittedFile(runtime: Runtime, path: string): Promise<NodeView> {
  let node: NodeView | undefined;
  await waitFor(async () => {
    node = await fileNode(runtime, path);
    return node?.content !== null && node?.content !== undefined;
  }, `file ${path} did not commit`);
  return node!;
}

async function waitForPlaceholder(runtime: Runtime, nodeId: string): Promise<void> {
  await waitFor(
    () => runtime.engine.getStatus().files.placeholders.some((file) => file.nodeId === nodeId),
    `mobile device did not create a placeholder for ${nodeId}`,
  );
}

async function waitForIncomingFile(runtime: Runtime, path: string): Promise<NodeView> {
  let node: NodeView | undefined;
  await waitFor(async () => {
    const current = await fileNode(runtime, path);
    if (current?.incoming === null || current?.incoming === undefined) return false;
    node = current;
    return true;
  }, `file ${path} did not become incoming`);
  return node!;
}

async function waitForIncomingPlaceholder(runtime: Runtime, nodeId: string): Promise<void> {
  await waitFor(
    () => runtime.engine.getStatus().files.incoming.some((file) => file.nodeId === nodeId),
    `device did not create an incoming placeholder for ${nodeId}`,
  );
}

async function fileNode(runtime: Runtime, path: string): Promise<NodeView | undefined> {
  const tree = await runtime.auth.api.getTree(runtime.binding.vaultId);
  return tree.nodes.find((node) => node.kind === 'file' && nodePath(tree.nodes, node) === path);
}

function nodePath(nodes: NodeView[], node: NodeView): string {
  const parts = [node.name];
  let parentId = node.parent_id;
  while (parentId !== null) {
    const parent = nodes.find(({ id }) => id === parentId);
    if (parent === undefined) throw new Error(`Tree parent ${parentId} is missing`);
    parts.unshift(parent.name);
    parentId = parent.parent_id;
  }
  return parts.join('/');
}

async function waitForFile(
  runtime: Runtime,
  path: string,
  expected: Uint8Array,
  timeout = 10_000,
): Promise<void> {
  await waitFor(async () => {
    const stat = await runtime.vault.stat(path);
    return stat?.size === expected.byteLength && equalBytes(await runtime.vault.readBinary(path), expected);
  }, `file ${path} did not arrive with identical bytes`, timeout);
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function equalOptionalBytes(left: Uint8Array | null, right: Uint8Array): boolean {
  return left !== null && equalBytes(left, right);
}

function patternedBytes(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  for (let index = 0; index < size; index++) data[index] = (index * 31 + seed) & 0xff;
  return data;
}

function docText(doc: Y.Doc): string {
  return doc.getText(TEXT_KEY).toString();
}

function noticeMessages(): string[] {
  return (Notice as unknown as { messages: string[] }).messages;
}

async function setOwnerQuota(quotaGib: string): Promise<void> {
  const page = await adminBrowser.get('/admin/users');
  if (page.status !== 200) throw new Error(`Admin users page returned ${page.status}`);
  const response = await adminBrowser.postForm(
    `/admin/users/${deviceA.capabilities.auth.user.id}/quota`,
    { csrf: csrfFrom(await page.text()), quota_gib: quotaGib },
  );
  if (response.status !== 303) throw new Error(`Quota update returned ${response.status}`);
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeout = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(20);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mailFiles(): Set<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  return new Set(readdirSync(MAIL));
}

async function emailCode(before: Set<string>): Promise<string> {
  if (MAIL === undefined) throw new Error('KAPI_E2E_MAIL_DIR is required');
  let code: string | undefined;
  await waitFor(() => {
    for (const name of readdirSync(MAIL)) {
      if (before.has(name)) continue;
      const message = readFileSync(`${MAIL}/${name}`, 'utf8');
      if (!message.startsWith(`To: ${OWNER_EMAIL}\n`)) continue;
      code = /sign-in code is ([0-9]{6})/.exec(message)?.[1];
      if (code !== undefined) return true;
    }
    return false;
  }, 'No owner sign-in email arrived', 2_000);
  return code!;
}

function extract(input: string, pattern: RegExp, description: string): string {
  const value = pattern.exec(input)?.[1];
  if (value === undefined) throw new Error(`Could not find ${description}`);
  return value;
}

function csrfFrom(html: string): string {
  return extract(html, /<input type="hidden" name="csrf" value="([^"]+)">/, 'CSRF token');
}

function locationOf(response: Response): string {
  const location = response.headers.get('location');
  if (location === null) throw new Error('Expected a redirect Location header');
  return location;
}

function legacyFileNode(node: NodeView, path: string): LocalNode {
  return { id: node.id, parentId: node.parent_id, name: node.name, kind: 'file',
    revision: node.revision, path, syncedSha256: null, mtime: 0, size: 0 };
}

async function assertFileDelivered(runtime: Runtime, path: string, data: Uint8Array): Promise<void> {
  expect(await runtime.vault.stat(path)).not.toBeNull();
  expect(await runtime.vault.readBinary(path)).toEqual(data);
}
