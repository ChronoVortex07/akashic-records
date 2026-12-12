export type RetryTimer = number | object;
export const INITIAL_RETRY_MS = 1_000;
export const MAX_RETRY_MS = 60_000;

export interface RetryScheduler {
  set(callback: () => void, delay: number): RetryTimer;
  clear(timer: RetryTimer): void;
}

export function defaultRetryScheduler(): RetryScheduler {
  // A document can outlive an editor popout. Keep a single timer host for
  // scheduling and cancellation throughout this manager's lifetime.
  const host = typeof window === 'undefined' ? activeWindow : window;
  return {
    set: (callback, delay) => host.setTimeout(callback, delay),
    clear: (timer) => host.clearTimeout(timer as number),
  };
}

/** Outlives a loaded Y.Doc. A detached note still owns its checkpoint and retry. */
export class NoteWork {
  live?: { attaching: number; attached: boolean };
  revoked = false;
  retired = false;
  ingestedHandover?: Uint8Array;
  upload?: { uploadId: string; closedText?: string };
  disk?: { text: string; snapshot: boolean };
  inventoryError?: Error;
  /** A pending download owns the empty file until its first successful save. */
  placeholder = false;
  /** The file write completed. Keep its exact identities through receipt failures and unloads. */
  written?: { output: string; state: Uint8Array; legacy?: boolean };
  reconcileDisk = false;
  exchange = false;
  checkpoint?: Promise<void>;
  failedCheckpoint?: string;
  retry?: Promise<void>;
  timer?: RetryTimer;
  delay = INITIAL_RETRY_MS;

  constructor(readonly id: string) {}

  get needsReplay(): boolean {
    return !this.live && (!!this.upload || this.exchange || this.placeholder && this.reconcileDisk);
  }

  get needsRetry(): boolean {
    return !!this.inventoryError || this.reconcileDisk || !!this.disk || !!this.failedCheckpoint || this.needsReplay;
  }
}

/** Startup, explicit sweeps and backoff all compete for the same four slots. */
export class NoteReplayQueue {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly scheduler: RetryScheduler,
    private readonly eligible: (work: NoteWork) => boolean,
    private readonly run: (work: NoteWork) => Promise<void>,
  ) {}

  enqueue(work: NoteWork): Promise<void> {
    if (work.retry) return work.retry;
    if (!this.eligible(work)) return Promise.resolve();
    this.cancelTimer(work);
    work.retry = this.execute(work).finally(() => {
      work.retry = undefined;
      this.schedule(work);
    });
    return work.retry;
  }

  private async execute(work: NoteWork): Promise<void> {
    if (this.running < 4) this.running++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      if (this.eligible(work)) await this.run(work);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  schedule(work: NoteWork): void {
    if (work.retry) return;
    if (!this.eligible(work)) {
      this.cancelTimer(work);
      work.delay = INITIAL_RETRY_MS;
      return;
    }
    if (work.timer !== undefined) return;
    work.timer = this.scheduler.set(() => {
      work.timer = undefined;
      void this.enqueue(work).catch(() => undefined);
    }, work.delay);
    work.delay = Math.min(MAX_RETRY_MS, work.delay * 2);
  }

  cancelTimer(work: NoteWork): void {
    if (work.timer !== undefined) this.scheduler.clear(work.timer);
    work.timer = undefined;
  }
}
