import type { Clock } from '../client/connection';
import type { SyncApi } from './api';
import { sha256Bytes } from './hash';
import { thumbnailType, type ThumbnailType } from './imageType';
import { supportsThumbnail, type ThumbnailRenderer, type ThumbnailResult } from './thumbnailRenderer';
import type { FileState, LocalNode, LocalStore, ThumbnailRecord } from './store';

const MAX_THUMBNAIL_BYTES = 49_152;
const MISSING_THUMBNAIL_TTL_MS = 10 * 60_000;

export interface ThumbnailServiceDeps {
  api: Pick<SyncApi, 'putThumbnail' | 'getThumbnail'>;
  store: LocalStore;
  renderer: ThumbnailRenderer;
  clock: Clock;
  nodes: () => ReadonlyMap<string, LocalNode>;
  fileStates: () => Promise<FileState[]>;
  readBinary: (path: string) => Promise<Uint8Array>;
}

export interface ThumbnailUrl {
  url: string;
  revoke(): void;
}

interface AvailableThumbnail {
  data: Uint8Array;
  type: ThumbnailType;
}

interface IdleJob { run(): Promise<void>; done(): void }

/** Makes, fetches and caches the one small preview associated with a file version. */
export class ThumbnailService {
  private readonly attemptedVersions = new Set<string>();
  private readonly loading = new Map<string, Promise<AvailableThumbnail | null>>();
  private readonly prefetchedVersions = new Set<string>();
  private readonly idleJobs: IdleJob[] = [];
  private readonly retries = new Map<string, unknown>();
  private readonly retained = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private idleTimer: unknown = null;
  private idleJobRunning = false;
  private backfillStarted = false;
  private disposed = false;

  constructor(private readonly deps: ThumbnailServiceDeps) {}

  async afterCommit(nodeId: string, versionId: string, path: string, sha256: string): Promise<void> {
    if (this.disposed || this.attemptedVersions.has(versionId)) return;
    this.attemptedVersions.add(versionId);
    await this.enqueue(() => this.renderVersion(nodeId, versionId, path, sha256));
  }

  subscribe(nodeId: string, versionId: string, listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    const key = `${nodeId}:${versionId}`;
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  async thumbnailFor(nodeId: string, versionId: string): Promise<ThumbnailUrl | null> {
    if (this.disposed) return null;
    let thumbnail: AvailableThumbnail | null;
    try {
      thumbnail = await this.load(nodeId, versionId);
    } catch {
      return null;
    }
    if (thumbnail === null || this.disposed) return null;

    const bytes = Uint8Array.from(thumbnail.data);
    const url = URL.createObjectURL(new Blob([bytes.buffer], { type: thumbnail.type }));
    let revoked = false;
    return {
      url,
      revoke: () => {
        if (revoked) return;
        revoked = true;
        URL.revokeObjectURL(url);
      },
    };
  }

  prefetch(nodeId: string, versionId: string): void {
    if (this.disposed || this.prefetchedVersions.has(versionId)) return;
    this.prefetchedVersions.add(versionId);
    this.retained.set(versionId, nodeId);
    void this.enqueue(async () => {
      try {
        await this.load(nodeId, versionId);
      } finally {
        this.prefetchedVersions.delete(versionId);
        await this.retryMissing(nodeId, versionId);
      }
    });
  }

  startBackfill(): void {
    if (this.disposed || this.backfillStarted) return;
    this.backfillStarted = true;
    void this.enqueue(async () => {
      const states = await this.deps.fileStates();
      if (this.disposed) return;
      for (const state of states) {
        if (state.status === 'placeholder' && state.versionId !== null &&
            this.deps.nodes().get(state.nodeId)?.contentVersionId === state.versionId) {
          this.prefetch(state.nodeId, state.versionId);
        }
        if (!downloadedCurrentVersion(state, this.deps.nodes())) continue;
        void this.enqueue(() => this.backfill(state.nodeId, state.versionId!));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer !== null) this.deps.clock.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    for (const job of this.idleJobs.splice(0)) job.done();
    for (const timer of this.retries.values()) this.deps.clock.clearTimeout(timer);
    this.retries.clear();
    this.retained.clear();
    this.listeners.clear();
    this.prefetchedVersions.clear();
  }

  private async backfill(nodeId: string, versionId: string): Promise<void> {
    if (this.disposed) return;
    const node = this.deps.nodes().get(nodeId);
    if (node?.kind !== 'file' || node.contentVersionId !== versionId) return;

    const existing = await this.load(nodeId, versionId);
    if (this.disposed || existing !== null || this.attemptedVersions.has(versionId)) return;
    // GET may have waited through a new version or a rename. Resolve its source again.
    const current = this.deps.nodes().get(nodeId);
    if (current?.kind !== 'file' || current.contentVersionId !== versionId || current.syncedSha256 === null) return;
    const states = await this.deps.fileStates();
    if (this.disposed || !states.some((state) => state.nodeId === nodeId && state.versionId === versionId &&
        downloadedCurrentVersion(state, this.deps.nodes()))) return;
    this.attemptedVersions.add(versionId);
    await this.renderVersion(nodeId, versionId, current.path, current.syncedSha256);
  }

  private async renderVersion(nodeId: string, versionId: string, path: string, sha256: string): Promise<void> {
    if (this.disposed || !supportsThumbnail(extensionOf(path))) return;
    // Read only inside the serial job; queued commits retain descriptors, never source buffers.
    const bytes = await this.deps.readBinary(path);
    if (this.disposed || await sha256Bytes(bytes) !== sha256 || this.disposed) return;
    const rendered = await this.deps.renderer.render(renderInput(path, bytes));
    if (this.disposed || !validRenderedThumbnail(rendered)) return;
    await this.upload(nodeId, versionId, rendered);
  }

  private async retryMissing(nodeId: string, versionId: string): Promise<void> {
    if (this.disposed || this.retries.has(versionId) || this.retained.get(versionId) !== nodeId) return;
    const cached = await this.deps.store.thumbnail(versionId);
    if (this.disposed || availableThumbnail(cached) !== null) return;
    const delay = cached?.data === null
      ? Math.max(0, cached.fetchedAt + MISSING_THUMBNAIL_TTL_MS - this.deps.clock.now()) || MISSING_THUMBNAIL_TTL_MS
      : MISSING_THUMBNAIL_TTL_MS;
    this.retries.set(versionId, this.deps.clock.setTimeout(() => {
      this.retries.delete(versionId);
      void this.enqueue(async () => {
        const states = await this.deps.fileStates();
        if (this.disposed) return;
        if (this.deps.nodes().get(nodeId)?.contentVersionId !== versionId || !states.some((state) =>
          state.nodeId === nodeId && state.status === 'placeholder' && state.versionId === versionId)) {
          this.retained.delete(versionId);
          return;
        }
        this.prefetch(nodeId, versionId);
      });
    }, delay));
  }

  private async upload(nodeId: string, versionId: string, thumbnail: ThumbnailResult): Promise<void> {
    await this.deps.api.putThumbnail(nodeId, versionId, thumbnail.data, thumbnail.type);
    if (this.disposed) return;
    await this.deps.store.putThumbnail({
      versionId,
      data: Uint8Array.from(thumbnail.data),
      type: thumbnail.type,
      fetchedAt: this.deps.clock.now(),
    });
  }

  private async load(nodeId: string, versionId: string): Promise<AvailableThumbnail | null> {
    const cached = await this.deps.store.thumbnail(versionId);
    if (this.disposed) return null;
    const available = availableThumbnail(cached);
    if (available !== null) return available;
    if (cached?.data === null && this.deps.clock.now() - cached.fetchedAt < MISSING_THUMBNAIL_TTL_MS) return null;

    const active = this.loading.get(versionId);
    if (active !== undefined) return active;
    const loading = this.fetch(nodeId, versionId);
    this.loading.set(versionId, loading);
    try {
      return await loading;
    } finally {
      if (this.loading.get(versionId) === loading) this.loading.delete(versionId);
    }
  }

  private async fetch(nodeId: string, versionId: string): Promise<AvailableThumbnail | null> {
    const data = await this.deps.api.getThumbnail(nodeId, versionId);
    if (this.disposed) return null;
    if (data === null) {
      await this.deps.store.putThumbnail({
        versionId,
        data: null,
        type: null,
        fetchedAt: this.deps.clock.now(),
      });
      return null;
    }
    const type = thumbnailType(data);
    if (type === null) return null;
    const record = {
      versionId,
      data: Uint8Array.from(data),
      type,
      fetchedAt: this.deps.clock.now(),
    };
    await this.deps.store.putThumbnail(record);
    if (this.disposed) return null;
    for (const listener of this.listeners.get(`${nodeId}:${versionId}`) ?? []) listener();
    return { data: record.data, type };
  }

  private enqueue(run: () => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((done) => {
      this.idleJobs.push({ run, done });
      this.scheduleIdleJob();
    });
  }

  private scheduleIdleJob(): void {
    if (this.disposed || this.idleJobRunning || this.idleTimer !== null || this.idleJobs.length === 0) return;
    this.idleTimer = this.deps.clock.setTimeout(() => {
      this.idleTimer = null;
      void this.runIdleJob();
    }, 0);
  }

  private async runIdleJob(): Promise<void> {
    if (this.disposed || this.idleJobRunning) return;
    const job = this.idleJobs.shift();
    if (job === undefined) return;
    this.idleJobRunning = true;
    try {
      await job.run();
    } catch {
      // Prefetch and backfill are opportunistic and resume with the next queued version.
    } finally {
      job.done();
      this.idleJobRunning = false;
      this.scheduleIdleJob();
    }
  }
}

function extensionOf(path: string): string {
  const name = path.split('/').at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLocaleLowerCase('en-US');
}

function renderInput(path: string, bytes: Uint8Array): Parameters<ThumbnailRenderer['render']>[0] {
  return { path, bytes, extension: extensionOf(path) };
}

function validRenderedThumbnail(thumbnail: ThumbnailResult | null): thumbnail is ThumbnailResult {
  return thumbnail !== null &&
    thumbnail.data.byteLength <= MAX_THUMBNAIL_BYTES &&
    thumbnailType(thumbnail.data) === thumbnail.type;
}

function availableThumbnail(record: ThumbnailRecord | null): AvailableThumbnail | null {
  if (record?.data === null || record === null) return null;
  const type = thumbnailType(record.data);
  return type === null ? null : { data: record.data, type };
}

function downloadedCurrentVersion(state: FileState, nodes: ReadonlyMap<string, LocalNode>): boolean {
  if (state.status !== 'synced' || state.versionId === null) return false;
  const node = nodes.get(state.nodeId);
  return node?.kind === 'file' && node.contentVersionId === state.versionId;
}
