import type { Clock } from '../client/connection';
import type { SyncApi } from './api';
import { thumbnailType, type ThumbnailType } from './imageType';
import type { ThumbnailRenderer, ThumbnailResult } from './thumbnailRenderer';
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
}

export interface ThumbnailUrl {
  url: string;
  revoke(): void;
}

interface AvailableThumbnail {
  data: Uint8Array;
  type: ThumbnailType;
}

type IdleJob = () => Promise<void>;

/** Makes, fetches and caches the one small preview associated with a file version. */
export class ThumbnailService {
  private readonly attemptedVersions = new Set<string>();
  private readonly loading = new Map<string, Promise<AvailableThumbnail | null>>();
  private readonly prefetchedVersions = new Set<string>();
  private readonly idleJobs: IdleJob[] = [];
  private idleTimer: unknown = null;
  private idleJobRunning = false;
  private backfillStarted = false;
  private disposed = false;

  constructor(private readonly deps: ThumbnailServiceDeps) {}

  async afterCommit(nodeId: string, versionId: string, path: string): Promise<void> {
    if (this.disposed || this.attemptedVersions.has(versionId)) return;
    this.attemptedVersions.add(versionId);
    try {
      const rendered = await this.deps.renderer.render(renderInput(path));
      if (this.disposed || !validRenderedThumbnail(rendered)) return;
      await this.upload(nodeId, versionId, rendered);
    } catch {
      // A committed file must stay committed when optional thumbnail work fails.
    }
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
    this.enqueue(async () => {
      try {
        await this.load(nodeId, versionId);
      } finally {
        this.prefetchedVersions.delete(versionId);
      }
    });
  }

  startBackfill(): void {
    if (this.disposed || this.backfillStarted) return;
    this.backfillStarted = true;
    this.enqueue(async () => {
      const states = await this.deps.fileStates();
      if (this.disposed) return;
      for (const state of states) {
        if (!downloadedCurrentVersion(state, this.deps.nodes())) continue;
        this.enqueue(() => this.backfill(state.nodeId, state.versionId!));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer !== null) this.deps.clock.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.idleJobs.length = 0;
    this.prefetchedVersions.clear();
  }

  private async backfill(nodeId: string, versionId: string): Promise<void> {
    if (this.disposed) return;
    const node = this.deps.nodes().get(nodeId);
    if (node?.kind !== 'file' || node.contentVersionId !== versionId) return;

    const existing = await this.load(nodeId, versionId);
    if (this.disposed || existing !== null || this.attemptedVersions.has(versionId)) return;
    this.attemptedVersions.add(versionId);

    const rendered = await this.deps.renderer.render(renderInput(node.path));
    if (this.disposed || !validRenderedThumbnail(rendered)) return;
    await this.upload(nodeId, versionId, rendered);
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
    return { data: record.data, type };
  }

  private enqueue(job: IdleJob): void {
    if (this.disposed) return;
    this.idleJobs.push(job);
    this.scheduleIdleJob();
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
      await job();
    } catch {
      // Prefetch and backfill are opportunistic and resume with the next queued version.
    } finally {
      this.idleJobRunning = false;
      this.scheduleIdleJob();
    }
  }
}

function renderInput(path: string): Parameters<ThumbnailRenderer['render']>[0] {
  const name = path.split('/').at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  return {
    path,
    bytes: null,
    extension: dot < 0 ? '' : name.slice(dot + 1).toLocaleLowerCase('en-US'),
  };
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
