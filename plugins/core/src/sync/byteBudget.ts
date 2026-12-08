export const INTERLEAVED_READ_LIMIT = 20 * 1024 * 1024;

/** Source leases live as long as the source buffer, including asynchronous decoding.
 * A transfer owns the primary buffer; other readers share twenty MiB. */
export class ByteBudget {
  private sources = 0;
  private transfer = false;
  private readonly listeners = new Set<() => void>();

  canRead(size: number): boolean {
    return this.sources + size <= INTERLEAVED_READ_LIMIT || !this.transfer && this.sources === 0;
  }

  tryRead(size: number): (() => void) | null {
    if (!this.canRead(size)) return null;
    this.sources += size;
    return this.lease(() => { this.sources -= size; });
  }

  async read(size: number): Promise<() => void> {
    return this.waitFor(() => this.tryRead(size));
  }

  async beginTransfer(signal?: AbortSignal): Promise<() => void> {
    return this.waitFor(() => {
      if (this.transfer || this.sources > INTERLEAVED_READ_LIMIT) return null;
      this.transfer = true;
      return this.lease(() => { this.transfer = false; });
    }, signal);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private lease(release: () => void): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      for (const listener of [...this.listeners]) listener();
    };
  }

  private async waitFor(acquire: () => (() => void) | null, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const immediate = acquire();
    if (immediate) return immediate;
    return new Promise((resolve, reject) => {
      const off = this.subscribe(() => {
        const release = acquire();
        if (release) { cleanup(); resolve(release); }
      });
      const abort = () => {
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Transfer aborted', 'AbortError'));
      };
      const cleanup = () => {
        off();
        signal?.removeEventListener('abort', abort);
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
}
