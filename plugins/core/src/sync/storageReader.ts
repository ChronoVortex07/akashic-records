import type { Clock } from '../client/connection';
import type { StorageInfo } from './contract';

const STORAGE_CACHE_MS = 5_000;

interface ActiveRead {
  dirty: boolean;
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
    return this.active?.promise ?? this.startRead();
  }

  /** Marks reads started before a storage-affecting event as stale. */
  invalidate(): void {
    this.revision++;
    this.cached = null;
    if (this.active !== null) this.active.dirty = true;
  }

  private startRead(): Promise<StorageInfo> {
    const active = { dirty: false } as ActiveRead;
    const promise = (async () => {
      for (;;) {
        active.dirty = false;
        const revision = this.revision;
        try {
          const info = await this.fetch();
          if (active.dirty) continue;
          this.cached = { info, at: this.clock.monotonic(), revision };
          return info;
        } catch (error: unknown) {
          // A forced refresh which arrived after this request began still owns a
          // trailing attempt. Otherwise expose the rejection so a later caller retries.
          if (!active.dirty) throw error;
        }
      }
    })();
    active.promise = promise;
    this.active = active;
    void promise.then(
      () => { if (this.active === active) this.active = null; },
      () => { if (this.active === active) this.active = null; },
    );
    return promise;
  }
}
