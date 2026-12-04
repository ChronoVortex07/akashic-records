import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SyncApi } from '../src/sync/api';
import {
  createBrowserThumbnailRenderer,
  encodeWithinLimit,
  type ThumbnailRenderer,
  type ThumbnailResult,
} from '../src/sync/thumbnailRenderer';
import { ThumbnailService } from '../src/sync/thumbnails';
import {
  openLocalStore,
  type ContentThumbnailRecord,
  type FileState,
  type LocalNode,
  type LocalStore,
} from '../src/sync/store';
import { deferred, FakeClock, flush } from './helpers';

const { loadPdfJsMock } = vi.hoisted(() => ({ loadPdfJsMock: vi.fn() }));

vi.mock('obsidian', async (importOriginal) => ({
  ...await importOriginal<object>(),
  loadPdfJs: loadPdfJsMock,
}));

const FILE = '1'.repeat(32);
const OTHER = '2'.repeat(32);
const THIRD = '3'.repeat(32);
const VERSION = '4'.repeat(32);
const SOURCE_SHA256 = '2501302c0464719ae433103d7f70c01350d8dceee909f52197fe284905e20a96';
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const OVERSIZED_JPEG = new Uint8Array(49_153);
OVERSIZED_JPEG.set(JPEG);

const stores: LocalStore[] = [];
const services: ThumbnailService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const store of stores.splice(0)) store.close();
  loadPdfJsMock.mockReset();
  vi.restoreAllMocks();
});

interface FakeApi extends Pick<SyncApi, 'putContentThumbnail' | 'getContentThumbnail'> {
  putContentThumbnail: ReturnType<typeof vi.fn<SyncApi['putContentThumbnail']>>;
  getContentThumbnail: ReturnType<typeof vi.fn<SyncApi['getContentThumbnail']>>;
}

function node(
  id: string,
  path: string,
  versionId: string,
): LocalNode {
  const name = path.split('/').at(-1) ?? path;
  return {
    id,
    parentId: null,
    name,
    kind: 'file',
    revision: 1,
    path,
    syncedSha256: SOURCE_SHA256,
    contentVersionId: versionId,
    contentSize: 4,
    contentSeq: 1,
    mtime: 1,
    size: 4,
  };
}

function state(
  nodeId: string,
  versionId: string,
  status: FileState['status'] = 'synced',
): FileState {
  return {
    nodeId,
    versionId,
    sha256: SOURCE_SHA256,
    size: 4,
    mtime: 1,
    status,
    pinned: false,
  };
}

async function fixture(options: {
  render?: (input: Parameters<ThumbnailRenderer['render']>[0]) => Promise<ThumbnailResult | null>;
  get?: SyncApi['getContentThumbnail'];
  states?: FileState[];
  nodes?: LocalNode[];
  readBinary?: (path: string) => Promise<Uint8Array>;
  stat?: (path: string) => Promise<{ size: number; mtime: number } | null>;
} = {}) {
  const store = await openLocalStore(`thumbnails-${stores.length}`, new IDBFactory());
  stores.push(store);
  const api: FakeApi = {
    putContentThumbnail: vi.fn(async () => undefined),
    getContentThumbnail: vi.fn(options.get ?? (async () => null)),
  };
  const renderer: ThumbnailRenderer = {
    render: vi.fn(options.render ?? (async () => ({ data: JPEG, type: 'image/jpeg' as const }))),
  };
  const clock = new FakeClock();
  const nodes = new Map((options.nodes ?? [node(FILE, 'photo.png', VERSION)]).map((item) => [item.id, item]));
  for (const node of nodes.values()) node.syncedSha256 = SOURCE_SHA256;
  const fileStates = vi.fn(async () => options.states ?? []);
  const readBinary = vi.fn(options.readBinary ?? (async () => JPEG.slice()));
  const stat = vi.fn(options.stat ?? (async () => ({ size: JPEG.byteLength, mtime: 1 })));
  const deps = {
    api,
    store,
    renderer,
    clock,
    nodes: () => nodes,
    fileStates,
    readBinary,
    stat,
  };
  const service = new ThumbnailService(deps);
  services.push(service);
  return { api, clock, fileStates, hash: SOURCE_SHA256, nodes, renderer, service, stat, store, readBinary };
}

async function runQueued(
  f: Awaited<ReturnType<typeof fixture>>,
  queued: Promise<void>,
): Promise<void> {
  let done = false;
  void queued.then(() => { done = true; });
  await vi.waitFor(() => {
    f.clock.advance(0);
    expect(done).toBe(true);
  });
  await queued;
}

describe('ThumbnailService', () => {
  it('announce renders from the local file and posts by content hash', async () => {
    const f = await fixture();
    const rendering = f.service.afterAnnounce(FILE, f.hash, 'photo.png', { size: JPEG.byteLength, mtime: 1 });
    f.clock.advance(0);
    await rendering;

    expect(f.readBinary).toHaveBeenCalledExactlyOnceWith('photo.png');
    expect(f.renderer.render).toHaveBeenCalledExactlyOnceWith({ path: 'photo.png', bytes: JPEG, extension: 'png' });
    expect(f.api.putContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, f.hash, JPEG, 'image/jpeg');
    expect(await f.store.contentThumbnail(FILE, f.hash)).toMatchObject({
      key: `${FILE}:${f.hash}`, nodeId: FILE, sha256: f.hash, data: JPEG, type: 'image/jpeg',
    });
  });

  it('video renders without reading bytes', async () => {
    const size = 70 * 1024 * 1024;
    const f = await fixture({
      readBinary: async () => { throw new Error('video bytes must not be read'); },
      stat: async () => ({ size, mtime: 1 }),
    });
    const rendering = f.service.afterAnnounce(FILE, f.hash, 'clip.mp4', { size, mtime: 1 });
    f.clock.advance(0);
    await rendering;

    expect(f.readBinary).not.toHaveBeenCalled();
    expect(f.renderer.render).toHaveBeenCalledExactlyOnceWith({ path: 'clip.mp4', bytes: null, extension: 'mp4' });
    expect(f.api.putContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, f.hash, JPEG, 'image/jpeg');
  });

  it('images and PDFs over the interleaved read limit are skipped at announce time', async () => {
    const size = 20 * 1024 * 1024 + 1;
    const f = await fixture({ stat: async () => ({ size, mtime: 1 }) });
    const rendering = f.service.afterAnnounce(FILE, f.hash, 'scan.pdf', { size, mtime: 1 });
    f.clock.advance(0);
    await rendering;
    expect(f.stat).not.toHaveBeenCalled();
    expect(f.readBinary).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
  });

  it('a changed file is not thumbnailed with the announced hash', async () => {
    const f = await fixture({
      stat: vi.fn()
        .mockResolvedValueOnce({ size: JPEG.byteLength, mtime: 1 })
        .mockResolvedValueOnce({ size: JPEG.byteLength, mtime: 2 }),
    });
    const rendering = f.service.afterAnnounce(FILE, f.hash, 'photo.png', { size: JPEG.byteLength, mtime: 1 });
    f.clock.advance(0);
    await rendering;

    expect(f.renderer.render).toHaveBeenCalledOnce();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
    expect(await f.store.contentThumbnail(FILE, f.hash)).toBeNull();
  });

  it('no fetch while the flag is false', async () => {
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: false };
    const f = await fixture({ nodes: [current] });
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    f.service.prefetch(FILE, f.hash);
    f.clock.advance(0);
    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
  });

  it('a flag turning true fetches and notifies once', async () => {
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: false };
    const f = await fixture({ nodes: [current] });
    f.api.getContentThumbnail.mockResolvedValue(JPEG);
    const listener = vi.fn();
    f.service.subscribe(FILE, f.hash, listener);

    f.service.notifyNode(current);
    f.clock.advance(0);
    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
    const available = { ...current, contentThumbnail: true };
    f.nodes.set(FILE, available);
    f.service.notifyNode(available);
    await vi.waitFor(() => { f.clock.advance(0); expect(listener).toHaveBeenCalledOnce(); });
    f.service.notifyNode(available);
    f.clock.advance(0);

    expect(f.api.getContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, f.hash);
    expect(listener).toHaveBeenCalledOnce();
  });

  it('reruns a deferred fetch when a true signal arrives during an active prefetch', async () => {
    const first = deferred<Uint8Array | null>();
    const current = node(FILE, 'photo.png', VERSION);
    const f = await fixture({
      nodes: [current],
      get: vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(JPEG),
    });
    const listener = vi.fn();
    f.service.subscribe(FILE, f.hash, listener);
    f.service.prefetch(FILE, f.hash);
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();
    });

    const available = { ...current, contentThumbnail: true };
    f.nodes.set(FILE, available);
    f.service.notifyNode(available);
    first.resolve(null);

    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(listener).toHaveBeenCalledOnce();
    });
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
  });

  it('reruns a thumbnailFor fetch when a true signal overlaps a missing response', async () => {
    const first = deferred<Uint8Array | null>();
    const current = node(FILE, 'photo.png', VERSION);
    const f = await fixture({
      nodes: [current],
      get: vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(JPEG),
    });
    const listener = vi.fn();
    f.service.subscribe(FILE, f.hash, listener);
    const cacheLookup = vi.spyOn(f.store, 'contentThumbnail');
    const thumbnail = f.service.thumbnailFor(FILE, f.hash);
    await vi.waitFor(() => expect(f.api.getContentThumbnail).toHaveBeenCalledOnce());

    const available = { ...current, contentThumbnail: true };
    f.nodes.set(FILE, available);
    f.service.notifyNode(available);
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(cacheLookup).toHaveBeenCalledTimes(2);
    });
    await flush();
    expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();
    first.resolve(null);

    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(listener).toHaveBeenCalledOnce();
    });
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
    const loaded = await thumbnail;
    expect(loaded).not.toBeNull();
    loaded?.revoke();
  });

  it('reruns a thumbnailFor fetch when a true signal overlaps a network failure', async () => {
    const first = deferred<Uint8Array | null>();
    const current = node(FILE, 'photo.png', VERSION);
    const f = await fixture({
      nodes: [current],
      get: vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(JPEG),
    });
    const listener = vi.fn();
    f.service.subscribe(FILE, f.hash, listener);
    const cacheLookup = vi.spyOn(f.store, 'contentThumbnail');
    const thumbnail = f.service.thumbnailFor(FILE, f.hash);
    await vi.waitFor(() => expect(f.api.getContentThumbnail).toHaveBeenCalledOnce());

    const available = { ...current, contentThumbnail: true };
    f.nodes.set(FILE, available);
    f.service.notifyNode(available);
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(cacheLookup).toHaveBeenCalledTimes(2);
    });
    await flush();
    expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();
    first.reject(new Error('offline'));

    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(listener).toHaveBeenCalledOnce();
    });
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
    const loaded = await thumbnail;
    expect(loaded).not.toBeNull();
    loaded?.revoke();
  });

  it('a true signal remains retryable after a network failure', async () => {
    const first = deferred<Uint8Array | null>();
    const available = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: true };
    const f = await fixture({
      nodes: [available],
      get: vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(JPEG),
    });
    const listener = vi.fn();
    f.service.subscribe(FILE, f.hash, listener);
    f.service.notifyNode(available);
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();
    });

    const drained = f.service.afterCommit(OTHER, f.hash, 'unsupported.zip');
    first.reject(new Error('offline'));
    await runQueued(f, drained);
    expect(listener).not.toHaveBeenCalled();
    expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();

    f.service.notifyNode(available);
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(listener).toHaveBeenCalledOnce();
    });
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
  });

  it('an incoming flag turning true fetches by its incoming content hash', async () => {
    const incomingSha256 = 'b'.repeat(64);
    const current = {
      ...node(FILE, 'photo.png', VERSION),
      syncedSha256: null,
      contentVersionId: null,
      incoming: { sha256: incomingSha256, size: 12, received: 0, deviceName: null, thumbnail: false },
    };
    const f = await fixture({ nodes: [current] });
    const available = { ...current, incoming: { ...current.incoming, thumbnail: true } };
    f.nodes.set(FILE, available);
    f.api.getContentThumbnail.mockResolvedValue(JPEG);
    f.service.notifyNode(available);
    await vi.waitFor(() => { f.clock.advance(0); expect(f.api.getContentThumbnail).toHaveBeenCalledOnce(); });
    expect(f.api.getContentThumbnail).toHaveBeenCalledWith(FILE, incomingSha256);
  });

  it('thumbnail follows the content hash, not the node', async () => {
    const oldSha256 = 'b'.repeat(64);
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: false };
    const f = await fixture({ nodes: [current] });
    await f.store.putContentThumbnail({
      key: `${FILE}:${oldSha256}`, nodeId: FILE, sha256: oldSha256,
      data: JPEG, type: 'image/jpeg', fetchedAt: f.clock.now(),
    });
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
  });

  it('older server without flags keeps the 10-minute memory', async () => {
    const f = await fixture();
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    f.clock.advance(599_999);
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(1);
    f.clock.advance(1);
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
  });

  it('a true flag does not remember a missing response', async () => {
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: true };
    const f = await fixture({ nodes: [current] });

    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();
    await expect(f.service.thumbnailFor(FILE, f.hash)).resolves.toBeNull();

    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
    expect(await f.store.contentThumbnail(FILE, f.hash)).toBeNull();
  });

  it('a retained legacy placeholder retries an early 404', async () => {
    const f = await fixture({ states: [state(FILE, VERSION, 'placeholder')] });
    f.service.prefetch(FILE, f.hash);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.contentThumbnail(FILE, f.hash)).toMatchObject({ data: null });
    });
    f.api.getContentThumbnail.mockResolvedValue(JPEG);
    f.clock.advance(600_001);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.contentThumbnail(FILE, f.hash)).toMatchObject({ data: JPEG });
    });
    expect(f.api.getContentThumbnail).toHaveBeenCalledTimes(2);
  });

  it('commit fallback skips content that already has a thumbnail', async () => {
    const f = await fixture();
    await f.store.putContentThumbnail({
      key: `${FILE}:${f.hash}`, nodeId: FILE, sha256: f.hash,
      data: JPEG, type: 'image/jpeg', fetchedAt: f.clock.now(),
    });
    const fallback = f.service.afterCommit(FILE, f.hash, 'photo.png');
    f.clock.advance(0);
    await fallback;
    expect(f.readBinary).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
  });

  it('commit fallback keeps the content hash check', async () => {
    const replacement = new Uint8Array([0xff, 0xd8, 0xff, 2]);
    const f = await fixture({ readBinary: async () => replacement });
    const fallback = f.service.afterCommit(FILE, f.hash, 'photo.png');
    f.clock.advance(0);
    await fallback;
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
  });

  it('backfill keys downloaded content by node and sha256', async () => {
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: false };
    const f = await fixture({ nodes: [current], states: [state(FILE, VERSION)] });
    f.service.startBackfill();
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.contentThumbnail(FILE, f.hash)).toMatchObject({ data: JPEG });
    });
    expect(f.api.putContentThumbnail).toHaveBeenCalledExactlyOnceWith(FILE, f.hash, JPEG, 'image/jpeg');
  });

  it.each(['archive.zip', 'audio.MP3', 'extensionless'])(
    'unsupported %s avoids source reads and rendering on commit and backfill', async (path) => {
      const current = { ...node(FILE, path, VERSION), contentThumbnail: false };
      const f = await fixture({ nodes: [current], states: [state(FILE, VERSION)] });
      await runQueued(f, f.service.afterCommit(OTHER, f.hash, path));
      expect(f.readBinary).not.toHaveBeenCalled();

      f.service.startBackfill();
      await vi.waitFor(() => {
        f.clock.advance(0);
        expect(f.fileStates).toHaveBeenCalled();
      });
      await runQueued(f, f.service.afterCommit(THIRD, f.hash, 'sentinel.png'));

      expect(f.readBinary.mock.calls).toEqual([['sentinel.png']]);
      expect(f.renderer.render).toHaveBeenCalledOnce();
    },
  );

  it('post-commit and backfill rendering share one serial slot', async () => {
    const release = deferred<ThumbnailResult | null>();
    const current = { ...node(FILE, 'photo.png', VERSION), contentThumbnail: false };
    const f = await fixture({
      nodes: [current], states: [state(FILE, VERSION)], render: () => release.promise,
    });
    f.service.startBackfill();
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(f.renderer.render).toHaveBeenCalledOnce();
    });

    const commits = Array.from({ length: 12 }, (_, i) =>
      f.service.afterCommit(i.toString(16).padStart(32, '0'), f.hash, 'photo.png'));
    expect(f.renderer.render).toHaveBeenCalledOnce();

    f.service.dispose();
    release.resolve(null);
    await Promise.all(commits);
  });

  it('queued commits read and render one snapshot at a time', async () => {
    const release = deferred<ThumbnailResult | null>();
    const f = await fixture({ render: () => release.promise });
    const commits = Array.from({ length: 12 }, (_, i) =>
      f.service.afterCommit(i.toString(16).padStart(32, '0'), f.hash, 'photo.png'));
    f.clock.advance(0);
    await vi.waitFor(() => expect(f.renderer.render).toHaveBeenCalledOnce());
    expect(f.readBinary).toHaveBeenCalledOnce();

    release.resolve({ data: JPEG, type: 'image/jpeg' });
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(f.api.putContentThumbnail).toHaveBeenCalledTimes(12);
    });
    await Promise.all(commits);
    expect(f.readBinary).toHaveBeenCalledTimes(12);
  });

  it('a null renderer result uploads nothing and is not retried for that content', async () => {
    const f = await fixture({ render: async () => null });
    await runQueued(f, f.service.afterCommit(FILE, f.hash, 'broken.png'));
    await runQueued(f, f.service.afterCommit(FILE, f.hash, 'broken.png'));
    await runQueued(f, f.service.afterCommit(OTHER, f.hash, 'sentinel.zip'));

    expect(f.renderer.render).toHaveBeenCalledOnce();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid', { data: WEBP, type: 'image/jpeg' as const }],
    ['oversized', { data: OVERSIZED_JPEG, type: 'image/jpeg' as const }],
  ])('a %s renderer result is not uploaded or retried', async (_kind, rendered) => {
    const f = await fixture({ render: async () => rendered });
    await runQueued(f, f.service.afterCommit(FILE, f.hash, 'broken.png'));
    await runQueued(f, f.service.afterCommit(FILE, f.hash, 'broken.png'));
    await runQueued(f, f.service.afterCommit(OTHER, f.hash, 'sentinel.zip'));

    expect(f.renderer.render).toHaveBeenCalledOnce();
    expect(f.api.putContentThumbnail).not.toHaveBeenCalled();
    expect(await f.store.contentThumbnail(FILE, f.hash)).toBeNull();
  });

  it.each(['downloaded', 'new content', 'deleted', 'disposed'])(
    'legacy missing-thumbnail retry stops when the placeholder is %s', async (change) => {
      const f = await fixture({ states: [state(FILE, VERSION, 'placeholder')] });
      f.service.prefetch(FILE, f.hash);
      await vi.waitFor(async () => {
        f.clock.advance(0);
        expect(await f.store.contentThumbnail(FILE, f.hash)).toMatchObject({ data: null });
      });

      if (change === 'downloaded') f.fileStates.mockResolvedValue([state(FILE, VERSION)]);
      if (change === 'new content') {
        f.nodes.set(FILE, { ...f.nodes.get(FILE)!, syncedSha256: 'b'.repeat(64) });
      }
      if (change === 'deleted') f.nodes.delete(FILE);
      if (change === 'disposed') f.service.dispose();
      f.clock.advance(600_001);
      await vi.waitFor(() => {
        f.clock.advance(0);
        expect(f.clock.timers.size).toBe(0);
      });

      expect(f.api.getContentThumbnail).toHaveBeenCalledOnce();
    },
  );

  it('dispose while a prefetch awaits the content cache prevents a network fetch', async () => {
    const cached = deferred<ContentThumbnailRecord | null>();
    const f = await fixture();
    const cacheLookup = vi.spyOn(f.store, 'contentThumbnail').mockReturnValue(cached.promise);

    f.service.prefetch(FILE, f.hash);
    f.clock.advance(0);
    await vi.waitFor(() => expect(cacheLookup).toHaveBeenCalledWith(FILE, f.hash));

    f.service.dispose();
    cached.resolve(null);
    await flush();

    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
  });

  it('thumbnailFor uses the content cache offline and revokes its URL once', async () => {
    const f = await fixture({ get: async () => { throw new Error('offline'); } });
    const record: ContentThumbnailRecord = {
      key: `${FILE}:${f.hash}`, nodeId: FILE, sha256: f.hash,
      data: WEBP, type: 'image/webp', fetchedAt: f.clock.now(),
    };
    await f.store.putContentThumbnail(record);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cached');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const thumbnail = await f.service.thumbnailFor(FILE, f.hash);
    expect(thumbnail?.url).toBe('blob:cached');
    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
    thumbnail?.revoke();
    thumbnail?.revoke();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:cached');
    expect((createObjectURL.mock.calls[0]?.[0] as Blob).type).toBe('image/webp');
  });

  it('dispose stops queued preview work', async () => {
    const f = await fixture({ states: [state(FILE, VERSION)] });
    f.service.startBackfill();
    f.service.dispose();
    f.clock.advance(0);
    await flush();
    expect(f.fileStates).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.getContentThumbnail).not.toHaveBeenCalled();
  });
});

describe('encodeWithinLimit', () => {
  it('steps WebP quality down from 0.8 until the thumbnail fits', async () => {
    const calls: Array<{ type: string | undefined; quality: number | undefined }> = [];
    const sizes = [60_000, 50_000, 49_000];
    const canvas = {
      toBlob(callback: BlobCallback, type?: string, quality?: number) {
        calls.push({ type, quality });
        callback(imageBlob(WEBP, sizes.shift()!, type));
      },
    };

    const result = await encodeWithinLimit(canvas);

    expect(result).toMatchObject({ type: 'image/webp' });
    expect(result?.data).toHaveLength(49_000);
    expect(calls).toEqual([
      { type: 'image/webp', quality: 0.8 },
      { type: 'image/webp', quality: 0.7 },
      { type: 'image/webp', quality: 0.6 },
    ]);
  });

  it('falls back to JPEG when declared WebP bytes are not WebP', async () => {
    const calls: Array<{ type: string | undefined; quality: number | undefined }> = [];
    const canvas = {
      toBlob(callback: BlobCallback, type?: string, quality?: number) {
        calls.push({ type, quality });
        const magic = type === 'image/webp'
          ? new Uint8Array([0x89, 0x50, 0x4e, 0x47])
          : JPEG;
        callback(imageBlob(magic, 4_000, type));
      },
    };

    const result = await encodeWithinLimit(canvas);

    expect(result).toMatchObject({ type: 'image/jpeg' });
    expect(result?.data.subarray(0, JPEG.byteLength)).toEqual(JPEG);
    expect(calls).toEqual([
      { type: 'image/webp', quality: 0.8 },
      { type: 'image/jpeg', quality: 0.8 },
    ]);
  });

  it('falls back to JPEG and gives up after quality 0.4', async () => {
    const calls: Array<{ type: string | undefined; quality: number | undefined }> = [];
    const canvas = {
      toBlob(callback: BlobCallback, type?: string, quality?: number) {
        calls.push({ type, quality });
        const magic = type === 'image/webp'
          ? new Uint8Array([0x89, 0x50, 0x4e, 0x47])
          : JPEG;
        callback(imageBlob(magic, 60_000, type));
      },
    };

    await expect(encodeWithinLimit(canvas)).resolves.toBeNull();
    expect(calls).toEqual([
      { type: 'image/webp', quality: 0.8 },
      { type: 'image/jpeg', quality: 0.8 },
      { type: 'image/jpeg', quality: 0.7 },
      { type: 'image/jpeg', quality: 0.6 },
      { type: 'image/jpeg', quality: 0.5 },
      { type: 'image/jpeg', quality: 0.4 },
    ]);
  });
});

describe('createBrowserThumbnailRenderer', () => {
  it('keeps the render slot until a timed-out image decoder releases its bitmap', async () => {
    const decoding = deferred<ImageBitmap>();
    const close = vi.fn();
    let timeout: (() => void) | undefined;
    const view = {
      createImageBitmap: vi.fn(() => decoding.promise),
      setTimeout(callback: () => void) { timeout = callback; return 1; },
      clearTimeout: vi.fn(),
    };
    const app = { workspace: { containerEl: { ownerDocument: { defaultView: view } } } } as unknown as App;
    const renderer = createBrowserThumbnailRenderer(app);
    let settled = false;
    const rendering = renderer.render({ path: 'slow.png', bytes: JPEG, extension: 'png' }).then((value) => {
      settled = true;
      return value;
    });
    await vi.waitFor(() => expect(view.createImageBitmap).toHaveBeenCalledOnce());
    timeout?.();
    await flush();
    expect(settled).toBe(false);
    decoding.resolve({ close } as unknown as ImageBitmap);
    await expect(rendering).resolves.toBeNull();
    expect(close).toHaveBeenCalledOnce();
  });

  it('video decoding uses the vault resource path and ignores bytes', async () => {
    const video = Object.assign(new EventTarget(), {
      muted: false, playsInline: false, preload: '', src: '', duration: 0, videoWidth: 100, videoHeight: 100,
      removeAttribute: vi.fn(), load: vi.fn(),
    });
    const getResourcePath = vi.fn(() => 'app://vault/replaced.mp4');
    const view = { setTimeout, clearTimeout };
    const canvas = { getContext: () => ({ drawImage: vi.fn() }), toBlob: (callback: BlobCallback) => callback(new Blob([JPEG])) };
    const document = { defaultView: view, createElement: (tag: string) => tag === 'video' ? video : canvas };
    const app = { workspace: { containerEl: { ownerDocument: document } }, vault: { adapter: { getResourcePath } } } as unknown as App;
    const renderer = createBrowserThumbnailRenderer(app);
    const rendering = renderer.render({ path: 'replaced.mp4', bytes: null, extension: 'mp4' });
    video.dispatchEvent(new Event('loadeddata'));
    await rendering;
    expect(video.src).toBe('app://vault/replaced.mp4');
    expect(getResourcePath).toHaveBeenCalledExactlyOnceWith('replaced.mp4');
  });

  it('destroys a stalled PDF loading task on timeout and handles destroy rejection', async () => {
    const loading = deferred<never>();
    const destroy = vi.fn(async () => {
      loading.reject(new Error('PDF loading cancelled'));
      throw new Error('PDF cleanup failed');
    });
    const getDocument = vi.fn(() => ({ promise: loading.promise, destroy }));
    loadPdfJsMock.mockResolvedValue({ getDocument });
    let timeout: (() => void) | undefined;
    const view = {
      setTimeout(callback: () => void) {
        timeout = callback;
        return 1;
      },
      clearTimeout: vi.fn(),
    };
    const document = { defaultView: view };
    const app = {
      workspace: { containerEl: { ownerDocument: document } },
    } as unknown as App;
    const renderer = createBrowserThumbnailRenderer(app);

    const result = renderer.render({ path: 'stalled.pdf', bytes: JPEG, extension: 'pdf' });
    await vi.waitFor(() => expect(getDocument).toHaveBeenCalledTimes(1));
    timeout?.();

    await expect(result).resolves.toBeNull();
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

function imageBlob(magic: Uint8Array, size: number, type: string | undefined): Blob {
  const data = new Uint8Array(size);
  data.set(magic);
  return new Blob([data], { type });
}
