import type { Clock } from '../client/connection';
import type { StorageInfo } from './contract';

const STORAGE_CACHE_MS = 5_000;

interface ActiveRead {
  revision: number;
  promise: Promise<StorageInfo>;
}

/** Account-scoped, single-flight storage reader shared by every root in an engine. */
export class StorageReader {
  private revision = 0;
  private cached: { info: StorageInfo; at: number; revision: number } | null = null;
  private active: ActiveRead | null = null;

  constructor(
    private readonly fetch: () => Promise<StorageInfo>,
    private readonly clock: Pick<Clock, 'monotonic'>,
  ) {}

  read(): Promise<StorageInfo> {
    return this.readAtLeast(this.revision);
  }

  /** Bypasses an idle cache while still joining a request already fresh enough. */
  refresh(): Promise<StorageInfo> {
    if (this.active !== null && this.active.revision >= this.revision) return this.active.promise;
    if (this.active === null) this.invalidate();
    return this.readAtLeast(this.revision);
  }

  /** Marks reads started before a storage-affecting event as stale. */
  invalidate(): void {
    this.revision++;
    this.cached = null;
  }

  private readAtLeast(revision: number): Promise<StorageInfo> {
    const cached = this.cached;
    if (cached !== null && cached.revision >= revision) {
      const age = this.clock.monotonic() - cached.at;
      if (age >= 0 && age < STORAGE_CACHE_MS) return Promise.resolve(cached.info);
    }
    const active = this.active;
    if (active !== null) {
      if (active.revision >= revision) return active.promise;
      return active.promise.then(
        () => this.readAtLeast(revision),
        () => this.readAtLeast(revision),
      );
    }
    return this.startRead();
  }

  private startRead(): Promise<StorageInfo> {
    const revision = this.revision;
    const promise = this.fetch().then((info) => {
      this.cached = { info, at: this.clock.monotonic(), revision };
      return info;
    });
    const active = { revision, promise };
    this.active = active;
    void promise.then(
      () => { if (this.active === active) this.active = null; },
      () => { if (this.active === active) this.active = null; },
    );
    return promise;
  }
}
