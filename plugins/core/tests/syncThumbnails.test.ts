import { IDBFactory } from 'fake-indexeddb';
import type { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sha256Bytes } from '../src/sync/hash';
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
  type FileState,
  type LocalNode,
  type LocalStore,
  type ThumbnailRecord,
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
const OTHER_VERSION = '5'.repeat(32);
const THIRD_VERSION = '6'.repeat(32);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0x01]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

const stores: LocalStore[] = [];
const services: ThumbnailService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  for (const store of stores.splice(0)) store.close();
  loadPdfJsMock.mockReset();
  vi.restoreAllMocks();
});

interface FakeApi extends Pick<SyncApi, 'putThumbnail' | 'getThumbnail'> {
  putThumbnail: ReturnType<typeof vi.fn<SyncApi['putThumbnail']>>;
  getThumbnail: ReturnType<typeof vi.fn<SyncApi['getThumbnail']>>;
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
    syncedSha256: 'a'.repeat(64),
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
    sha256: 'a'.repeat(64),
    size: 4,
    mtime: 1,
    status,
    pinned: false,
  };
}

async function fixture(options: {
  render?: (input: Parameters<ThumbnailRenderer['render']>[0]) => Promise<ThumbnailResult | null>;
  get?: SyncApi['getThumbnail'];
  states?: FileState[];
  nodes?: LocalNode[];
  readBinary?: (path: string) => Promise<Uint8Array>;
} = {}) {
  const store = await openLocalStore(`thumbnails-${stores.length}`, new IDBFactory());
  stores.push(store);
  const api: FakeApi = {
    putThumbnail: vi.fn(async () => undefined),
    getThumbnail: vi.fn(options.get ?? (async () => null)),
  };
  const renderer: ThumbnailRenderer = {
    render: vi.fn(options.render ?? (async () => ({ data: JPEG, type: 'image/jpeg' as const }))),
  };
  const clock = new FakeClock();
  const nodes = new Map((options.nodes ?? [node(FILE, 'photo.png', VERSION)]).map((item) => [item.id, item]));
  const hash = await sha256Bytes(JPEG);
  for (const node of nodes.values()) node.syncedSha256 = hash;
  const fileStates = vi.fn(async () => options.states ?? []);
  const readBinary = vi.fn(options.readBinary ?? (async () => JPEG.slice()));
  const service = new ThumbnailService({
    api,
    store,
    renderer,
    clock,
    nodes: () => nodes,
    fileStates,
    readBinary,
  });
  services.push(service);
  return { api, clock, fileStates, nodes, renderer, service, store, readBinary };
}

async function commitThumbnail(
  f: Awaited<ReturnType<typeof fixture>>, nodeId: string, versionId: string, path: string,
): Promise<void> {
  let done = false;
  const committing = f.service.afterCommit(nodeId, versionId, path, await sha256Bytes(JPEG)).then(() => { done = true; });
  await vi.waitFor(() => { f.clock.advance(0); expect(done).toBe(true); });
  await committing;
}

describe('ThumbnailService', () => {
  it.each(['archive.zip', 'audio.MP3', 'extensionless'])(
    'N5 unsupported %s avoids source reads and rendering on commit and backfill', async (path) => {
      const f = await fixture({ nodes: [node(FILE, path, VERSION)], states: [state(FILE, VERSION)] });
      await commitThumbnail(f, FILE, OTHER_VERSION, path);
      expect(f.readBinary).not.toHaveBeenCalled();
      f.service.startBackfill();
      await vi.waitFor(() => { f.clock.advance(0); expect(f.fileStates).toHaveBeenCalled(); });
      // A supported sentinel queued after backfill proves the scheduler has drained it.
      await commitThumbnail(f, OTHER, THIRD_VERSION, 'sentinel.png');
      expect(f.readBinary.mock.calls).toEqual([['sentinel.png']]);
      expect(f.renderer.render).toHaveBeenCalledTimes(1);
    },
  );

  it('post-commit rendering uses a verified snapshot even if the path is replaced during rendering', async () => {
    let disk = JPEG.slice();
    const entered = deferred<void>();
    const release = deferred<void>();
    const f = await fixture({
      readBinary: async () => disk.slice(),
      render: async (input) => {
        entered.resolve();
        await release.promise;
        return { data: input.bytes ?? disk, type: 'image/jpeg' };
      },
    });
    const commit = f.service.afterCommit(FILE, VERSION, 'photo.png', await sha256Bytes(JPEG));
    f.clock.advance(0);
    await entered.promise;
    disk = new Uint8Array([0xff, 0xd8, 0xff, 2]);
    release.resolve();
    await commit;
    expect(f.api.putThumbnail).toHaveBeenCalledWith(FILE, VERSION, JPEG, 'image/jpeg');
  });

  it('post-commit skips a path replaced before its source can be verified', async () => {
    const replacement = new Uint8Array([0xff, 0xd8, 0xff, 2]);
    const f = await fixture({ readBinary: async () => replacement });
    const commit = f.service.afterCommit(FILE, VERSION, 'photo.png', await sha256Bytes(JPEG));
    f.clock.advance(0);
    await commit;
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.putThumbnail).not.toHaveBeenCalled();
  });

  it('backfill revalidates the version after an awaited missing-thumbnail GET', async () => {
    const missing = deferred<Uint8Array | null>();
    const f = await fixture({ states: [state(FILE, VERSION)], get: () => missing.promise });
    f.service.startBackfill();
    await vi.waitFor(() => { f.clock.advance(0); expect(f.api.getThumbnail).toHaveBeenCalledOnce(); });
    f.nodes.set(FILE, { ...f.nodes.get(FILE)!, contentVersionId: OTHER_VERSION });
    missing.resolve(null);
    // A sentinel prefetch observes completion of the preceding backfill job.
    f.service.prefetch(OTHER, OTHER_VERSION);
    await vi.waitFor(() => { f.clock.advance(0); expect(f.api.getThumbnail).toHaveBeenCalledTimes(2); });
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.putThumbnail).not.toHaveBeenCalled();
  });

  it('post-commit and backfill share one rendering slot', async () => {
    const release = deferred<ThumbnailResult | null>();
    const f = await fixture({ states: [state(FILE, VERSION)], render: () => release.promise });
    f.service.startBackfill();
    await vi.waitFor(() => { f.clock.advance(0); expect(f.renderer.render).toHaveBeenCalledOnce(); });
    const commits = Array.from({ length: 12 }, (_, i) =>
      f.service.afterCommit(OTHER, i.toString(16).padStart(32, '0'), 'photo.png', 'a'.repeat(64)));
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    f.service.dispose();
    release.resolve(null);
    await Promise.all(commits);
  });

  it('a retained placeholder retries an early 404 and becomes available offline without another event', async () => {
    const f = await fixture({ states: [state(FILE, VERSION, 'placeholder')] });
    f.service.prefetch(FILE, VERSION);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.thumbnail(VERSION)).toMatchObject({ data: null });
    });
    f.api.getThumbnail.mockResolvedValue(JPEG);
    f.clock.advance(600_001);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.thumbnail(VERSION)).toMatchObject({ data: JPEG });
    });
    f.api.getThumbnail.mockRejectedValue(new Error('offline'));
    const thumbnail = await f.service.thumbnailFor(FILE, VERSION);
    expect(thumbnail).not.toBeNull();
    thumbnail?.revoke();
    expect(f.api.getThumbnail).toHaveBeenCalledTimes(2);
  });

  it('queued commits read and render one snapshot at a time', async () => {
    const release = deferred<ThumbnailResult | null>();
    const f = await fixture({ render: () => release.promise });
    const hash = await sha256Bytes(JPEG);
    const commits = Array.from({ length: 12 }, (_, i) =>
      f.service.afterCommit(FILE, i.toString(16).padStart(32, '0'), 'photo.png', hash));
    f.clock.advance(0);
    await vi.waitFor(() => expect(f.renderer.render).toHaveBeenCalledOnce());
    expect(f.readBinary).toHaveBeenCalledOnce();
    release.resolve({ data: JPEG, type: 'image/jpeg' });
    await vi.waitFor(() => { f.clock.advance(0); expect(f.api.putThumbnail).toHaveBeenCalledTimes(12); });
    await Promise.all(commits);
    expect(f.readBinary).toHaveBeenCalledTimes(12);
  });

  it('late-thumbnail notifications are scoped to the version and stop after unsubscribe', async () => {
    const f = await fixture({ states: [state(FILE, VERSION, 'placeholder')] });
    const available = vi.fn();
    const unrelated = vi.fn();
    const removed = vi.fn();
    f.service.subscribe(FILE, VERSION, available);
    f.service.subscribe(FILE, OTHER_VERSION, unrelated);
    f.service.subscribe(FILE, VERSION, removed)();
    f.service.prefetch(FILE, VERSION);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.thumbnail(VERSION)).toMatchObject({ data: null });
    });
    expect(available).not.toHaveBeenCalled();
    f.api.getThumbnail.mockResolvedValue(JPEG);
    f.clock.advance(600_001);
    await vi.waitFor(() => { f.clock.advance(0); expect(available).toHaveBeenCalledOnce(); });
    expect(unrelated).not.toHaveBeenCalled();
    expect(removed).not.toHaveBeenCalled();
  });

  it.each(['downloaded', 'new version', 'deleted', 'disposed'])('missing-thumbnail retry stops for a %s placeholder', async (change) => {
    const f = await fixture({ states: [state(FILE, VERSION, 'placeholder')] });
    f.service.prefetch(FILE, VERSION);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.thumbnail(VERSION)).toMatchObject({ data: null });
    });
    if (change === 'downloaded') f.fileStates.mockResolvedValue([state(FILE, VERSION)]);
    if (change === 'new version') f.nodes.set(FILE, { ...f.nodes.get(FILE)!, contentVersionId: OTHER_VERSION });
    if (change === 'deleted') f.nodes.delete(FILE);
    if (change === 'disposed') f.service.dispose();
    f.clock.advance(600_001);
    await vi.waitFor(() => { f.clock.advance(0); expect(f.clock.timers.size).toBe(0); });
    expect(f.api.getThumbnail).toHaveBeenCalledOnce();
  });

  it('a commit uploads a thumbnail once', async () => {
    const f = await fixture();

    await commitThumbnail(f, FILE, VERSION, 'photo.png');
    await commitThumbnail(f, FILE, VERSION, 'photo.png');

    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(f.renderer.render).toHaveBeenCalledWith({ path: 'photo.png', bytes: JPEG, extension: 'png' });
    expect(f.api.putThumbnail).toHaveBeenCalledTimes(1);
    expect(f.api.putThumbnail).toHaveBeenCalledWith(FILE, VERSION, JPEG, 'image/jpeg');
    expect(await f.store.thumbnail(VERSION)).toMatchObject({
      versionId: VERSION,
      data: JPEG,
      type: 'image/jpeg',
    });
  });

  it('a renderer failure uploads nothing and does not retry for that version', async () => {
    const f = await fixture({ render: async () => null });

    await commitThumbnail(f, FILE, VERSION, 'broken.png');
    await commitThumbnail(f, FILE, VERSION, 'broken.png');

    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(f.api.putThumbnail).not.toHaveBeenCalled();
  });

  it('a thumbnail over the limit from the renderer is not uploaded', async () => {
    const oversized = new Uint8Array(49_153);
    oversized.set(JPEG);
    const f = await fixture({
      render: async () => ({ data: oversized, type: 'image/jpeg' }),
    });

    await commitThumbnail(f, FILE, VERSION, 'large.jpg');

    expect(f.api.putThumbnail).not.toHaveBeenCalled();
    expect(await f.store.thumbnail(VERSION)).toBeNull();
  });

  it('thumbnailFor uses the cache offline', async () => {
    const f = await fixture({ get: async () => { throw new Error('offline'); } });
    await f.store.putThumbnail({
      versionId: VERSION,
      data: WEBP,
      type: 'image/webp',
      fetchedAt: f.clock.now(),
    });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cached');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    const thumbnail = await f.service.thumbnailFor(FILE, VERSION);

    expect(thumbnail?.url).toBe('blob:cached');
    expect(f.api.getThumbnail).not.toHaveBeenCalled();
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob | undefined;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob?.type).toBe('image/webp');
    thumbnail?.revoke();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:cached');
  });

  it('a 404 is remembered for ten minutes', async () => {
    const f = await fixture();

    await expect(f.service.thumbnailFor(FILE, VERSION)).resolves.toBeNull();
    await expect(f.service.thumbnailFor(FILE, VERSION)).resolves.toBeNull();
    f.clock.advance(599_999);
    await expect(f.service.thumbnailFor(FILE, VERSION)).resolves.toBeNull();
    expect(f.api.getThumbnail).toHaveBeenCalledTimes(1);

    f.clock.advance(1);
    await expect(f.service.thumbnailFor(FILE, VERSION)).resolves.toBeNull();
    expect(f.api.getThumbnail).toHaveBeenCalledTimes(2);
  });

  it('placeholders prefetch their thumbnails one at a time', async () => {
    const first = deferred<Uint8Array | null>();
    const f = await fixture({
      get: vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValueOnce(WEBP),
    });

    f.service.prefetch(FILE, VERSION);
    f.service.prefetch(OTHER, OTHER_VERSION);
    f.clock.advance(0);
    await vi.waitFor(() => expect(f.api.getThumbnail).toHaveBeenCalledTimes(1));

    expect(f.api.getThumbnail).toHaveBeenCalledTimes(1);
    expect(f.api.getThumbnail).toHaveBeenLastCalledWith(FILE, VERSION);

    first.resolve(JPEG);
    await vi.waitFor(async () => {
      f.clock.advance(0);
      expect(await f.store.thumbnail(OTHER_VERSION)).toMatchObject({ data: WEBP });
    });

    expect(f.api.getThumbnail).toHaveBeenCalledTimes(2);
    expect(f.api.getThumbnail).toHaveBeenLastCalledWith(OTHER, OTHER_VERSION);
    expect(await f.store.thumbnail(VERSION)).toMatchObject({ data: JPEG, type: 'image/jpeg' });
    expect(await f.store.thumbnail(OTHER_VERSION)).toMatchObject({ data: WEBP, type: 'image/webp' });
  });

  it('backfill renders only downloaded files missing a thumbnail', async () => {
    const staleVersion = '7'.repeat(32);
    const missingNode = '8'.repeat(32);
    const f = await fixture({
      nodes: [
        node(FILE, 'photo.png', VERSION),
        node(OTHER, 'waiting.pdf', OTHER_VERSION),
        node(THIRD, 'ready.mp4', THIRD_VERSION),
        node(missingNode, 'changed.jpg', VERSION),
      ],
      states: [
        state(FILE, VERSION),
        state(OTHER, OTHER_VERSION, 'placeholder'),
        state(THIRD, THIRD_VERSION),
        state(missingNode, staleVersion),
      ],
      get: async (_nodeId, versionId) => versionId === THIRD_VERSION ? WEBP : null,
    });

    f.service.startBackfill();
    await vi.waitFor(() => {
      f.clock.advance(0);
      expect(f.api.getThumbnail).toHaveBeenCalledWith(THIRD, THIRD_VERSION);
    });

    expect(f.api.getThumbnail).toHaveBeenCalledTimes(3);
    expect(f.api.getThumbnail).toHaveBeenCalledWith(FILE, VERSION);
    expect(f.api.getThumbnail).toHaveBeenCalledWith(THIRD, THIRD_VERSION);
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(f.renderer.render).toHaveBeenCalledWith({ path: 'photo.png', bytes: JPEG, extension: 'png' });
    expect(f.api.putThumbnail).toHaveBeenCalledTimes(1);
    expect(f.api.putThumbnail).toHaveBeenCalledWith(FILE, VERSION, JPEG, 'image/jpeg');
  });

  it('dispose stops prefetch and backfill', async () => {
    const f = await fixture({ states: [state(FILE, VERSION)] });

    f.service.prefetch(FILE, VERSION);
    f.service.startBackfill();
    f.service.dispose();
    f.clock.advance(0);

    expect(f.api.getThumbnail).not.toHaveBeenCalled();
    expect(f.fileStates).not.toHaveBeenCalled();
    expect(f.renderer.render).not.toHaveBeenCalled();
    expect(f.api.putThumbnail).not.toHaveBeenCalled();
  });

  it('dispose while a prefetch awaits the cache prevents a network fetch', async () => {
    const cached = deferred<ThumbnailRecord | null>();
    const f = await fixture();
    const cacheLookup = vi.spyOn(f.store, 'thumbnail').mockReturnValue(cached.promise);

    f.service.prefetch(FILE, VERSION);
    f.clock.advance(0);
    await vi.waitFor(() => expect(cacheLookup).toHaveBeenCalledWith(VERSION));

    f.service.dispose();
    cached.resolve(null);
    await flush();

    expect(f.api.getThumbnail).not.toHaveBeenCalled();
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

  it('video decoding uses the verified snapshot URL and revokes it', async () => {
    const video = Object.assign(new EventTarget(), {
      muted: false, playsInline: false, preload: '', src: '', duration: 0, videoWidth: 100, videoHeight: 100,
      removeAttribute: vi.fn(), load: vi.fn(),
    });
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:verified-video');
    const revokeObjectURL = vi.fn();
    const getResourcePath = vi.fn(() => 'mutable-path');
    const view = { setTimeout, clearTimeout, URL: { createObjectURL, revokeObjectURL } };
    const canvas = { getContext: () => ({ drawImage: vi.fn() }), toBlob: (callback: BlobCallback) => callback(new Blob([JPEG])) };
    const document = { defaultView: view, createElement: (tag: string) => tag === 'video' ? video : canvas };
    const app = { workspace: { containerEl: { ownerDocument: document } }, vault: { adapter: { getResourcePath } } } as unknown as App;
    const renderer = createBrowserThumbnailRenderer(app);
    const rendering = renderer.render({ path: 'replaced.mp4', bytes: JPEG, extension: 'mp4' });
    video.dispatchEvent(new Event('loadeddata'));
    await rendering;
    expect(video.src).toBe('blob:verified-video');
    expect(getResourcePath).not.toHaveBeenCalled();
    expect(new Uint8Array(await (createObjectURL.mock.calls[0]![0] as Blob).arrayBuffer())).toEqual(JPEG);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:verified-video');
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
