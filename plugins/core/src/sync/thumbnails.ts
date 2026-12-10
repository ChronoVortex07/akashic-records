import type { Clock } from '../client/connection';
import type { SyncApi } from './api';
import { ByteBudget, INTERLEAVED_READ_LIMIT } from './byteBudget';
import { sha256Bytes } from './hash';
import { thumbnailType, type ThumbnailType } from './imageType';
import { supportsThumbnail, type ThumbnailRenderer, type ThumbnailResult } from './thumbnailRenderer';
import type { ContentThumbnailRecord, FileState, LocalNode, LocalStore } from './store';
import { TransferLane } from './transferLane';

const MAX_THUMBNAIL_BYTES = 49_152;
const MISSING_THUMBNAIL_TTL_MS = 10 * 60_000;
const VIDEO_EXTENSIONS = new Set(['m4v', 'mkv', 'mov', 'mp4', 'ogv', 'webm']);

export interface ThumbnailServiceDeps {
  byteBudget: ByteBudget;
  transferLane?: TransferLane;
  rootId?: string;
  api: Pick<SyncApi, 'putContentThumbnail' | 'getContentThumbnail' | 'putVersionThumbnail' | 'getVersionThumbnail'>;
  store: LocalStore;
  renderer: ThumbnailRenderer;
  clock: Clock;
  nodes: () => ReadonlyMap<string, LocalNode>;
  fileStates: () => Promise<FileState[]>;
  readBinary: (path: string) => Promise<Uint8Array>;
  stat: (path: string) => Promise<{ size: number; mtime: number } | null>;
}

export interface ThumbnailUrl {
  url: string;
  revoke(): void;
}

interface AvailableThumbnail {
  data: Uint8Array;
  type: ThumbnailType;
}

interface LoadingThumbnail {
  promise: Promise<AvailableThumbnail | null>;
  rerunAfterMiss: boolean;
}

interface IdleJob { run(): Promise<void>; done(): void; bytes?: number; background: boolean; key: string | null }

class SourceReadDeferred extends Error {
  constructor(readonly bytes: number) { super('Thumbnail source awaits byte capacity'); }
}

/** Makes, fetches and caches the one small preview associated with file content. */
export class ThumbnailService {
  private readonly transferLane: TransferLane;
  private readonly announcedContent = new Set<string>();
  private readonly attemptedFallbacks = new Set<string>();
  private readonly loading = new Map<string, LoadingThumbnail>();
  private readonly prefetchedContent = new Set<string>();
  private readonly idleJobs: IdleJob[] = [];
  private readonly retries = new Map<string, unknown>();
  private readonly retryDelays = new Map<string, number>();
  private readonly retained = new Map<string, { nodeId: string; sha256: string }>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly signaledFlags = new Map<string, boolean | undefined>();
  private idleTimer: unknown = null;
  private idleJobRunning = false;
  private backfillStarted = false;
  private disposed = false;
  private readonly handedOver = new Set<string>();
  private readonly cacheWrites = new Map<Promise<void>, string>();
  private readonly offBudget: () => void;

  constructor(private readonly deps: ThumbnailServiceDeps) {
    this.transferLane = deps.transferLane ?? new TransferLane();
    this.offBudget = deps.byteBudget.subscribe(() => this.scheduleIdleJob());
  }

  afterAnnounce(
    nodeId: string,
    sha256: string,
    path: string,
    stat: { size: number; mtime: number },
  ): Promise<void> {
    const key = contentKey(nodeId, sha256);
    if (this.disposed || this.announcedContent.has(key)) return Promise.resolve();
    this.announcedContent.add(key);
    return this.enqueue(() => this.renderAnnounced(nodeId, sha256, path, stat));
  }

  afterCommit(nodeId: string, sha256: string, path: string): Promise<void> {
    const key = contentKey(nodeId, sha256);
    if (this.disposed || this.attemptedFallbacks.has(key)) return Promise.resolve();
    this.attemptedFallbacks.add(key);
    return this.enqueue(() => this.renderCommitted(nodeId, sha256, path));
  }

  subscribe(nodeId: string, sha256: string, listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    const key = contentKey(nodeId, sha256);
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  async thumbnailFor(nodeId: string, sha256: string): Promise<ThumbnailUrl | null> {
    if (this.disposed) return null;
    let thumbnail: AvailableThumbnail | null;
    try {
      thumbnail = await this.load(nodeId, sha256);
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

  prefetch(nodeId: string, sha256: string, background = false): void {
    const key = contentKey(nodeId, sha256);
    if (!background) this.promote(key);
    if (this.disposed || this.prefetchedContent.has(key) || thumbnailFlag(this.deps.nodes().get(nodeId), sha256) === false) {
      return;
    }
    this.prefetchedContent.add(key);
    this.retained.set(key, { nodeId, sha256 });
    void this.enqueue(async () => {
      let found = false;
      try {
        const available = await this.load(nodeId, sha256);
        found = available !== null;
        if (found) this.notifyListeners(key);
      } finally {
        this.prefetchedContent.delete(key);
        if (!found && this.signaledFlags.get(key) === true) this.signaledFlags.delete(key);
        await this.retryMissing(nodeId, sha256);
      }
    }, background, key);
  }

  /** Handles content-only node events, including an incoming thumbnail becoming available. */
  notifyNode(node: LocalNode): void {
    if (this.disposed || node.kind !== 'file') return;
    const signals = new Map<string, boolean | undefined>();
    if (node.syncedSha256 !== null) signals.set(node.syncedSha256, node.contentThumbnail);
    if (node.incoming !== null && node.incoming !== undefined) {
      const current = signals.get(node.incoming.sha256);
      signals.set(node.incoming.sha256, current === true || node.incoming.thumbnail
        ? true
        : current === undefined ? false : current);
    }
    for (const [key, retained] of this.retained) {
      if (retained.nodeId === node.id && (!signals.has(retained.sha256) || signals.get(retained.sha256) === false)) {
        this.clearRetry(key);
        this.retained.delete(key);
        this.signaledFlags.delete(key);
      }
    }
    for (const [sha256, flag] of signals) {
      const key = contentKey(node.id, sha256);
      const previous = this.signaledFlags.get(key);
      this.signaledFlags.set(key, flag);
      if (flag !== true) continue;
      const loading = this.loading.get(key);
      if (loading !== undefined) loading.rerunAfterMiss = true;
      this.promote(key);
      if (!this.prefetchedContent.has(key) && previous !== true) {
        this.prefetch(node.id, sha256);
      }
    }
  }

  startBackfill(): void {
    if (this.disposed || this.backfillStarted) return;
    this.backfillStarted = true;
    void this.enqueue(async () => {
      const states = await this.deps.fileStates();
      if (this.disposed) return;
      for (const state of states) {
        const node = this.deps.nodes().get(state.nodeId);
        if (state.status === 'placeholder' && state.sha256 !== null &&
            node?.kind === 'file' && node.syncedSha256 === state.sha256) {
          this.prefetch(state.nodeId, state.sha256, true);
        }
        if (!downloadedCurrentContent(state, this.deps.nodes())) continue;
        void this.enqueue(() => this.backfill(state.nodeId, state.sha256!), true);
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offBudget();
    if (this.idleTimer !== null) this.deps.clock.clearTimeout(this.idleTimer);
    this.idleTimer = null;
    for (const job of this.idleJobs.splice(0)) job.done();
    for (const timer of this.retries.values()) this.deps.clock.clearTimeout(timer);
    this.retries.clear();
    this.retryDelays.clear();
    this.retained.clear();
    this.listeners.clear();
    this.prefetchedContent.clear();
    this.signaledFlags.clear();
  }

  async handOver(nodeIds: readonly string[]): Promise<void> {
    for (const id of nodeIds) this.handedOver.add(id);
    await Promise.all([...this.cacheWrites].filter(([, id]) => this.handedOver.has(id)).map(([write]) => write));
  }

  private async cache(record: ContentThumbnailRecord): Promise<void> {
    if (this.disposed || this.handedOver.has(record.nodeId)) return;
    const write = this.deps.store.putContentThumbnail(record);
    this.cacheWrites.set(write, record.nodeId);
    try { await write; } finally { this.cacheWrites.delete(write); }
  }

  private async backfill(nodeId: string, sha256: string): Promise<void> {
    if (this.disposed) return;
    const node = this.deps.nodes().get(nodeId);
    if (node?.kind !== 'file' || node.syncedSha256 !== sha256) return;

    const existing = await this.load(nodeId, sha256);
    const key = contentKey(nodeId, sha256);
    if (this.disposed || existing !== null || this.attemptedFallbacks.has(key)) return;
    // GET may have waited through new content or a rename. Resolve its source again.
    const current = this.deps.nodes().get(nodeId);
    if (current?.kind !== 'file' || current.syncedSha256 !== sha256) return;
    const states = await this.deps.fileStates();
    if (this.disposed || !states.some((state) => state.nodeId === nodeId && state.sha256 === sha256 &&
        downloadedCurrentContent(state, this.deps.nodes()))) return;
    await this.renderCommitted(nodeId, sha256, current.path);
    this.attemptedFallbacks.add(key);
  }

  private async renderAnnounced(
    nodeId: string,
    sha256: string,
    path: string,
    announcedStat: { size: number; mtime: number },
  ): Promise<void> {
    const extension = extensionOf(path);
    if (this.disposed || !supportsThumbnail(extension)) return;
    const readsBytes = !VIDEO_EXTENSIONS.has(extension);
    if (readsBytes && announcedStat.size > INTERLEAVED_READ_LIMIT) return;
    if (await this.known(nodeId, sha256)) return;
    const before = await this.deps.stat(path);
    if (this.disposed || !sameStat(before, announcedStat)) return;
    const release = this.reserveSource(readsBytes ? announcedStat.size : 0);
    try {
      const bytes = readsBytes ? await this.deps.readBinary(path) : null;
      if (this.disposed || bytes !== null && bytes.byteLength !== announcedStat.size) return;
      const rendered = await this.deps.renderer.render(renderInput(path, bytes));
      if (this.disposed || !validRenderedThumbnail(rendered)) return;
      const after = await this.deps.stat(path);
      if (this.disposed || !sameStat(after, announcedStat)) return;
      await this.upload(nodeId, sha256, rendered);
    } finally { release(); }
  }

  private async renderCommitted(nodeId: string, sha256: string, path: string): Promise<void> {
    if (this.disposed || !supportsThumbnail(extensionOf(path)) || await this.known(nodeId, sha256)) return;
    const before = await this.deps.stat(path);
    if (this.disposed || before === null) return;
    const release = this.reserveSource(before.size);
    try {
      const bytes = await this.deps.readBinary(path);
      if (this.disposed || bytes.length !== before.size || await sha256Bytes(bytes) !== sha256 || this.disposed) return;
      const extension = extensionOf(path);
      const rendered = await this.deps.renderer.render(renderInput(
        path,
        VIDEO_EXTENSIONS.has(extension) ? null : bytes,
      ));
      if (this.disposed || !validRenderedThumbnail(rendered)) return;
      if (!sameStat(await this.deps.stat(path), before) || this.disposed) return;
      await this.upload(nodeId, sha256, rendered);
    } finally { release(); }
  }

  private reserveSource(size: number): () => void {
    if (size === 0) return () => undefined;
    const release = this.deps.byteBudget.tryRead(size);
    if (!release) throw new SourceReadDeferred(size);
    return release;
  }

  private async known(nodeId: string, sha256: string): Promise<boolean> {
    if (thumbnailFlag(this.deps.nodes().get(nodeId), sha256) === true) return true;
    return availableThumbnail(await this.deps.store.contentThumbnail(nodeId, sha256)) !== null;
  }

  private async retryMissing(nodeId: string, sha256: string): Promise<void> {
    const key = contentKey(nodeId, sha256);
    const flag = thumbnailFlag(this.deps.nodes().get(nodeId), sha256);
    if (this.disposed || this.retries.has(key) || this.retained.get(key)?.nodeId !== nodeId ||
        flag === false) return;
    const cached = await this.deps.store.contentThumbnail(nodeId, sha256);
    if (this.disposed) return;
    if (availableThumbnail(cached) !== null) { this.clearRetry(key); return; }
    const delay = flag === true ? this.retryDelays.get(key) ?? 1_000 : cached?.data === null
      ? Math.max(0, cached.fetchedAt + MISSING_THUMBNAIL_TTL_MS - this.deps.clock.now()) || MISSING_THUMBNAIL_TTL_MS
      : MISSING_THUMBNAIL_TTL_MS;
    if (flag === true) this.retryDelays.set(key, Math.min(60_000, delay * 2));
    this.retries.set(key, this.deps.clock.setTimeout(() => {
      this.retries.delete(key);
      void this.enqueue(async () => {
        const states = await this.deps.fileStates();
        if (this.disposed) return;
        const node = this.deps.nodes().get(nodeId);
        const currentFlag = thumbnailFlag(node, sha256);
        if (currentFlag === false || currentFlag === undefined && (node?.syncedSha256 !== sha256 || !states.some((state) =>
          state.nodeId === nodeId && state.status === 'placeholder' && state.sha256 === sha256))) {
          this.retained.delete(key);
          this.retryDelays.delete(key);
          return;
        }
        this.prefetch(nodeId, sha256);
      });
    }, delay));
  }

  private clearRetry(key: string): void {
    const timer = this.retries.get(key);
    if (timer !== undefined) this.deps.clock.clearTimeout(timer);
    this.retries.delete(key);
    this.retryDelays.delete(key);
  }

  private async upload(nodeId: string, sha256: string, thumbnail: ThumbnailResult): Promise<void> {
    if (this.handedOver.has(nodeId)) return;
    const versionId = this.legacyVersion(nodeId, sha256);
    if (versionId !== null) await this.deps.api.putVersionThumbnail(nodeId, versionId, thumbnail.data, thumbnail.type);
    else await this.deps.api.putContentThumbnail(nodeId, sha256, thumbnail.data, thumbnail.type);
    if (this.disposed) return;
    await this.cache({
      key: contentKey(nodeId, sha256),
      nodeId,
      sha256,
      data: Uint8Array.from(thumbnail.data),
      type: thumbnail.type,
      fetchedAt: this.deps.clock.now(),
    });
  }

  private async load(nodeId: string, sha256: string): Promise<AvailableThumbnail | null> {
    if (this.handedOver.has(nodeId)) return null;
    const cached = await this.deps.store.contentThumbnail(nodeId, sha256);
    if (this.disposed) return null;
    const available = availableThumbnail(cached);
    if (available !== null) return available;
    const flag = thumbnailFlag(this.deps.nodes().get(nodeId), sha256);
    if (flag === false) return null;
    if (flag === undefined && cached?.data === null &&
        this.deps.clock.now() - cached.fetchedAt < MISSING_THUMBNAIL_TTL_MS) return null;

    const key = contentKey(nodeId, sha256);
    const active = this.loading.get(key);
    if (active !== undefined) return active.promise;
    let resolveLoading!: (thumbnail: AvailableThumbnail | null) => void;
    let rejectLoading!: (reason: unknown) => void;
    const loading: LoadingThumbnail = {
      promise: new Promise((resolve, reject) => {
        resolveLoading = resolve;
        rejectLoading = reject;
      }),
      rerunAfterMiss: false,
    };
    this.loading.set(key, loading);
    void this.fetchWithSignalReruns(nodeId, sha256, flag === undefined, loading)
      .then(resolveLoading, rejectLoading);
    try {
      return await loading.promise;
    } finally {
      if (this.loading.get(key) === loading) this.loading.delete(key);
    }
  }

  private async fetchWithSignalReruns(
    nodeId: string,
    sha256: string,
    rememberMissing: boolean,
    loading: LoadingThumbnail,
  ): Promise<AvailableThumbnail | null> {
    let shouldRememberMissing = rememberMissing;
    while (true) {
      let failed = false;
      let failure: unknown;
      let available: AvailableThumbnail | null = null;
      try {
        available = await this.fetch(nodeId, sha256, shouldRememberMissing);
      } catch (error) {
        failed = true;
        failure = error;
      }
      if (available !== null) return available;
      if (this.disposed || !loading.rerunAfterMiss) {
        if (failed) throw failure;
        return null;
      }
      loading.rerunAfterMiss = false;
      shouldRememberMissing = thumbnailFlag(this.deps.nodes().get(nodeId), sha256) === undefined;
    }
  }

  private async fetch(
    nodeId: string,
    sha256: string,
    rememberMissing: boolean,
  ): Promise<AvailableThumbnail | null> {
    if (this.handedOver.has(nodeId)) return null;
    const versionId = this.legacyVersion(nodeId, sha256);
    const data = versionId !== null ? await this.deps.api.getVersionThumbnail(nodeId, versionId)
      : await this.deps.api.getContentThumbnail(nodeId, sha256);
    if (this.disposed) return null;
    if (data === null) {
      if (rememberMissing) await this.cache({
        key: contentKey(nodeId, sha256),
        nodeId,
        sha256,
        data: null,
        type: null,
        fetchedAt: this.deps.clock.now(),
      });
      return null;
    }
    const type = thumbnailType(data);
    if (type === null) return null;
    const record: ContentThumbnailRecord = {
      key: contentKey(nodeId, sha256),
      nodeId,
      sha256,
      data: Uint8Array.from(data),
      type,
      fetchedAt: this.deps.clock.now(),
    };
    await this.cache(record);
    return this.disposed ? null : { data: record.data!, type };
  }

  private legacyVersion(nodeId: string, sha256: string): string | null {
    const node = this.deps.nodes().get(nodeId);
    return thumbnailFlag(node, sha256) === undefined && node?.syncedSha256 === sha256
      ? node.contentVersionId ?? null : null;
  }

  private notifyListeners(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  private promote(key: string): void {
    for (const job of this.idleJobs) if (job.key === key) job.background = false;
  }

  private enqueue(run: () => Promise<void>, background = false, key: string | null = null): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((done) => {
      this.idleJobs.push({ run, done, background, key });
      this.scheduleIdleJob();
    });
  }

  private scheduleIdleJob(): void {
    if (this.disposed || this.idleJobRunning || this.idleTimer !== null || this.nextJob() < 0) return;
    this.idleTimer = this.deps.clock.setTimeout(() => {
      this.idleTimer = null;
      void this.runIdleJob();
    }, 0);
  }

  private async runIdleJob(): Promise<void> {
    if (this.disposed || this.idleJobRunning) return;
    const index = this.nextJob();
    if (index < 0) return;
    const job = this.idleJobs.splice(index, 1)[0];
    if (job === undefined) return;
    this.idleJobRunning = true;
    try {
      let deferredBytes: number | null = null;
      await this.transferLane.submit({
        rootId: this.deps.rootId ?? 'thumbnail',
        nodeId: job.key?.split(':', 1)[0] ?? 'thumbnail',
        path: job.key ?? '',
        direction: 'down',
        size: job.bytes ?? 0,
        priority: 'thumbnail',
        run: async (signal) => {
          signal.throwIfAborted();
          try { await job.run(); }
          catch (error: unknown) {
            if (error instanceof SourceReadDeferred) deferredBytes = error.bytes;
            // Prefetch and backfill are opportunistic and resume with the next queued content.
          }
          signal.throwIfAborted();
        },
      });
      if (deferredBytes !== null) {
        job.bytes = deferredBytes;
        this.idleJobs.push(job);
        return;
      }
    } finally {
      if (!this.idleJobs.includes(job)) job.done();
      this.idleJobRunning = false;
      this.scheduleIdleJob();
    }
  }

  private nextJob(): number {
    const ready = (job: IdleJob) => job.bytes === undefined || this.deps.byteBudget.canRead(job.bytes);
    const urgent = this.idleJobs.findIndex((job) => !job.background && ready(job));
    return urgent >= 0 ? urgent : this.idleJobs.findIndex(ready);
  }
}

function contentKey(nodeId: string, sha256: string): string {
  return `${nodeId}:${sha256}`;
}

function extensionOf(path: string): string {
  const name = path.split('/').at(-1) ?? path;
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLocaleLowerCase('en-US');
}

function renderInput(path: string, bytes: Uint8Array | null): Parameters<ThumbnailRenderer['render']>[0] {
  return { path, bytes, extension: extensionOf(path) };
}

function validRenderedThumbnail(thumbnail: ThumbnailResult | null): thumbnail is ThumbnailResult {
  return thumbnail !== null &&
    thumbnail.data.byteLength <= MAX_THUMBNAIL_BYTES &&
    thumbnailType(thumbnail.data) === thumbnail.type;
}

function availableThumbnail(record: ContentThumbnailRecord | null): AvailableThumbnail | null {
  if (record?.data === null || record === null) return null;
  const type = thumbnailType(record.data);
  return type === null ? null : { data: record.data, type };
}

function thumbnailFlag(node: LocalNode | undefined, sha256: string): boolean | undefined {
  if (node?.kind !== 'file') return false;
  let matched = false;
  let unknown = false;
  if (node.syncedSha256 === sha256) {
    matched = true;
    if (node.contentThumbnail === true) return true;
    unknown = node.contentThumbnail === undefined;
  }
  if (node.incoming?.sha256 === sha256) {
    matched = true;
    if (node.incoming.thumbnail) return true;
  }
  if (!matched) return false;
  return unknown ? undefined : false;
}

function downloadedCurrentContent(state: FileState, nodes: ReadonlyMap<string, LocalNode>): boolean {
  if (state.status !== 'synced' || state.versionId === null || state.sha256 === null) return false;
  const node = nodes.get(state.nodeId);
  return node?.kind === 'file' && node.contentVersionId === state.versionId && node.syncedSha256 === state.sha256;
}

function sameStat(
  left: { size: number; mtime: number } | null,
  right: { size: number; mtime: number },
): boolean {
  return left !== null && left.size === right.size && left.mtime === right.mtime;
}
