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
  private disposed = false;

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
    state.result = result;
    state.resolve(result);
    if (result === 'completed') this.claims.delete(rootId);
  }
}
