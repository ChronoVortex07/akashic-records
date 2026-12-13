export type TransferPriority = 'demand' | 'upload' | 'download' | 'thumbnail';
export type TransferDirection = 'up' | 'down';

export interface TransferSignal extends AbortSignal {
  /** Reports verified bytes at a piece boundary. */
  progress(done: number): void;
}

export interface TransferJob {
  rootId: string;
  nodeId: string;
  path: string;
  direction: TransferDirection;
  size: number;
  priority: TransferPriority;
  /** Lifecycle owner used to retire one manager without disturbing another root. */
  scope?: object;
  run(signal: TransferSignal): Promise<void>;
}

export interface TransferView {
  rootId: string;
  nodeId: string;
  path: string;
  direction: TransferDirection;
  done: number;
  total: number;
  state: 'queued' | 'active' | 'paused' | 'failed';
}

interface LaneEntry {
  sequence: number;
  job: TransferJob;
  done: number;
  state: TransferView['state'];
  resolve(): void;
  reject(error: unknown): void;
}

const PRIORITIES: readonly TransferPriority[] = ['demand', 'upload', 'download', 'thumbnail'];

class TransferPaused extends Error {
  constructor() { super('Transfer lane paused'); }
}

class TransferCancelled extends Error {
  constructor() { super('Transfer lane job cancelled'); }
}

/** One cooperative attachment lane. Pausing aborts the active piece runner; its
 * durable job is retained and restarted when the lane resumes. */
export class TransferLane {
  private readonly entries: LaneEntry[] = [];
  private readonly controllers = new Map<LaneEntry, AbortController>();
  private readonly cancelled = new Set<LaneEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly lastRoot = new Map<TransferPriority, string>();
  private sequence = 0;
  private draining = false;
  private drainingThumbnails = false;
  private paused = false;

  submit(job: TransferJob): Promise<void> {
    for (const entry of [...this.entries]) {
      if (entry.state === 'failed' && sameJob(entry.job, job)) this.remove(entry);
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    this.entries.push({
      sequence: ++this.sequence,
      job,
      done: 0,
      state: this.paused ? 'paused' : 'queued',
      resolve,
      reject,
    });
    this.emit();
    this.schedule();
    this.scheduleInterleavedThumbnails();
    return result;
  }

  /** Promotes already-submitted work at its next scheduling boundary. */
  reprioritize(
    scope: object,
    nodeId: string,
    direction: TransferDirection,
    priority: TransferPriority,
  ): void {
    let changed = false;
    for (const entry of this.entries) {
      if (entry.job.scope !== scope || entry.job.nodeId !== nodeId || entry.job.direction !== direction ||
          entry.job.priority === priority) continue;
      entry.job = { ...entry.job, priority };
      changed = true;
    }
    if (!changed) return;
    this.emit();
    this.schedule();
  }

  /** Settles every queued/paused job owned by one retiring manager. */
  cancel(scope: object, nodeIds?: ReadonlySet<string>): void {
    let changed = false;
    for (const entry of [...this.entries]) {
      if (entry.job.scope !== scope || nodeIds !== undefined && !nodeIds.has(entry.job.nodeId)) continue;
      changed = true;
      const controller = this.controllers.get(entry);
      if (controller !== undefined) {
        this.cancelled.add(entry);
        controller.abort(new TransferCancelled());
      } else {
        this.remove(entry);
        entry.resolve();
      }
    }
    if (!changed) return;
    this.emit();
    this.schedule();
    this.scheduleInterleavedThumbnails();
  }

  get isPaused(): boolean { return this.paused; }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    for (const entry of this.entries) {
      if (entry.state === 'queued' || entry.state === 'active') entry.state = 'paused';
    }
    for (const controller of this.controllers.values()) controller.abort(new TransferPaused());
    this.emit();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const entry of this.entries) if (entry.state === 'paused') entry.state = 'queued';
    this.emit();
    this.schedule();
    this.scheduleInterleavedThumbnails();
  }

  transfers(): TransferView[] {
    return [...this.entries]
      .sort((left, right) => left.sequence - right.sequence)
      .map(({ job, done, state }) => ({
        rootId: job.rootId,
        nodeId: job.nodeId,
        path: job.path,
        direction: job.direction,
        done,
        total: job.size,
        state,
      }));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private schedule(): void {
    if (this.draining || this.paused) return;
    this.draining = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    try {
      while (!this.paused) {
        const entry = this.next();
        if (entry === null) return;
        if (await this.execute(entry) === 'paused') return;
      }
    } finally {
      this.draining = false;
      if (!this.paused && this.next() !== null) this.schedule();
    }
  }

  private scheduleInterleavedThumbnails(): void {
    if (this.drainingThumbnails || this.paused || !this.hasActivePrimary() || this.next('thumbnail') === null) return;
    this.drainingThumbnails = true;
    void this.drainInterleavedThumbnails();
  }

  private async drainInterleavedThumbnails(): Promise<void> {
    try {
      while (!this.paused && this.hasActivePrimary()) {
        const entry = this.next('thumbnail');
        if (entry === null || await this.execute(entry) === 'paused') return;
      }
    } finally {
      this.drainingThumbnails = false;
      if (!this.paused && this.hasActivePrimary() && this.next('thumbnail') !== null) {
        this.scheduleInterleavedThumbnails();
      }
    }
  }

  private async execute(entry: LaneEntry): Promise<'done' | 'paused'> {
    const controller = new AbortController();
    this.controllers.set(entry, controller);
    entry.state = 'active';
    const signal = controller.signal as TransferSignal;
    signal.progress = (done) => {
      if (!this.controllers.has(entry) || !Number.isFinite(done)) return;
      entry.done = Math.max(0, Math.min(entry.job.size, done));
      this.emit();
    };
    this.emit();
    try {
      await entry.job.run(signal);
      this.remove(entry);
      entry.done = entry.job.size;
      entry.resolve();
      return 'done';
    } catch (error: unknown) {
      if (this.cancelled.has(entry) || controller.signal.reason instanceof TransferCancelled) {
        this.remove(entry);
        entry.resolve();
        return 'done';
      }
      if (controller.signal.reason instanceof TransferPaused) {
        entry.state = this.paused ? 'paused' : 'queued';
        return 'paused';
      }
      entry.state = 'failed';
      entry.reject(error);
      return 'done';
    } finally {
      this.cancelled.delete(entry);
      this.controllers.delete(entry);
      this.emit();
    }
  }

  private next(onlyPriority?: TransferPriority): LaneEntry | null {
    for (const priority of onlyPriority === undefined ? PRIORITIES : [onlyPriority]) {
      const candidates = this.entries.filter((entry) =>
        entry.state === 'queued' && entry.job.priority === priority);
      if (candidates.length === 0) continue;
      const roots = [...new Set(candidates.map(({ job }) => job.rootId))];
      const previous = this.lastRoot.get(priority);
      const previousIndex = previous === undefined ? -1 : roots.indexOf(previous);
      const root = roots[(previousIndex + 1) % roots.length]!;
      this.lastRoot.set(priority, root);
      return candidates.find((entry) => entry.job.rootId === root) ?? null;
    }
    return null;
  }

  private hasActivePrimary(): boolean {
    return [...this.controllers].some(([entry]) => entry.job.priority !== 'thumbnail');
  }

  private remove(entry: LaneEntry): void {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function sameJob(left: TransferJob, right: TransferJob): boolean {
  return left.rootId === right.rootId && left.nodeId === right.nodeId && left.direction === right.direction &&
    left.priority === right.priority && left.scope === right.scope;
}
