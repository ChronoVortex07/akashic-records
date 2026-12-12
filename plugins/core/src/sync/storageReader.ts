import type { Clock } from '../client/connection';
import type { StorageInfo } from './contract';

const STORAGE_CACHE_MS = 5_000;

interface ActiveRead {
  dirty: boolean;
  promise: Promise<StorageInfo>;
}

interface PendingRead {
  promise: Promise<StorageInfo>;
  resolve: (info: StorageInfo) => void;
  reject: (error: unknown) => void;
}

/** Account-scoped, single-flight storage reader shared by every root in an engine. */
export class StorageReader {
  private revision = 0;
  private cached: { info: StorageInfo; at: number; revision: number } | null = null;
  private active: ActiveRead | null = null;
  private trailing: PendingRead | null = null;

  constructor(
    private readonly fetch: () => Promise<StorageInfo>,
    private readonly clock: Pick<Clock, 'monotonic'>,
  ) {}

  /** Last known quota for display, even while a newer revision is being fetched. */
  get latest(): Readonly<StorageInfo> | null {
    return this.cached?.info ?? null;
  }

  read(): Promise<StorageInfo> {
    const cached = this.cached;
    if (cached !== null && cached.revision >= this.revision) {
      const age = this.clock.monotonic() - cached.at;
      if (age >= 0 && age < STORAGE_CACHE_MS) return Promise.resolve(cached.info);
    }
    return this.active?.promise ?? this.startRead();
  }

  /** Bypasses an idle cache and dirties a request which started before the refresh. */
  refresh(): Promise<StorageInfo> {
    this.invalidate();
    if (this.active === null) return this.startRead();
    return this.ensureTrailing().promise;
  }

  /** Marks reads started before a storage-affecting event as stale. */
  invalidate(): void {
    this.revision++;
    if (this.active !== null) {
      this.active.dirty = true;
      this.ensureTrailing();
    }
  }

  private startRead(): Promise<StorageInfo> {
    const active = { dirty: false } as ActiveRead;
    const revision = this.revision;
    let request: Promise<StorageInfo>;
    try {
      request = this.fetch();
    } catch (error: unknown) {
      request = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const promise = request.then(
      (info) => {
        if (active.dirty) return this.ensureTrailing().promise;
        this.cached = { info, at: this.clock.monotonic(), revision };
        return info;
      },
      (error: unknown) => {
        if (active.dirty) return this.ensureTrailing().promise;
        throw error;
      },
    );
    active.promise = promise;
    this.active = active;
    const scheduleCleanup = (): void => {
      queueMicrotask(() => this.finishRead(active));
    };
    void request.then(scheduleCleanup, scheduleCleanup);
    return promise;
  }

  private ensureTrailing(): PendingRead {
    if (this.trailing !== null) return this.trailing;
    let resolve!: (info: StorageInfo) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<StorageInfo>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    this.trailing = { promise, resolve, reject };
    return this.trailing;
  }

  private finishRead(active: ActiveRead): void {
    if (this.active !== active) return;
    this.active = null;
    const trailing = this.trailing;
    this.trailing = null;
    if (trailing === null) return;
    void this.startRead().then(trailing.resolve, trailing.reject);
  }
}
