export type RootActionResult = 'completed' | 'cancelled';

export interface RootActionClaim {
  complete(): void;
  cancel(): void;
  checkActive(): void;
}

interface ClaimState {
  result: RootActionResult | null;
  promise: Promise<RootActionResult>;
  resolve(result: RootActionResult): void;
}

/** Coordinates account-feed echoes with actions from one plugin lifecycle only. */
export class RootActionCoordinator {
  private readonly claims = new Map<string, ClaimState>();
  private readonly lastChange = new Map<string, number>();
  private revision = 0;
  private disposed = false;

  /** A claim may begin and end entirely inside an account read. */
  get version(): number { return this.revision; }
  get isDisposed(): boolean { return this.disposed; }

  changedSince(rootId: string, version: number): boolean {
    return (this.lastChange.get(rootId) ?? 0) > version;
  }

  /** Invalidate account pages and snapshots that straddle a placement publication. */
  placementSettled(rootId: string): void {
    this.lastChange.set(rootId, ++this.revision);
  }

  claim(rootId: string): RootActionClaim {
    if (this.disposed) throw new Error('Root action coordinator is disposed');
    if (this.claims.get(rootId)?.result === null) throw new Error(`Root action is already pending: ${rootId}`);
    let resolve!: (result: RootActionResult) => void;
    const state: ClaimState = {
      result: null,
      promise: new Promise<RootActionResult>((settle) => { resolve = settle; }),
      resolve: (result) => resolve(result),
    };
    this.claims.set(rootId, state);
    this.lastChange.set(rootId, ++this.revision);
    return {
      complete: () => this.settle(rootId, state, 'completed'),
      cancel: () => this.settle(rootId, state, 'cancelled'),
      checkActive: () => {
        if (this.disposed || state.result !== null) throw new Error('Root action lifecycle ended');
      },
    };
  }

  wait(rootId: string): Promise<RootActionResult> | null {
    return this.claims.get(rootId)?.promise ?? null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [rootId, state] of this.claims) this.settle(rootId, state, 'cancelled');
  }

  private settle(rootId: string, state: ClaimState, result: RootActionResult): void {
    if (state.result !== null) return;
    this.lastChange.set(rootId, ++this.revision);
    state.result = result;
    state.resolve(result);
    if (result === 'completed') this.claims.delete(rootId);
  }
}
