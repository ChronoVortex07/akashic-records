import type { ShareGuard } from './api';
import type { PassGrant, PassesResponse } from './contract';

const MAX_BATCH = 200;
const RENEW_BEFORE_SECONDS = 60;

export interface PassApi {
  issuePasses(nodeIds: string[], guard?: ShareGuard): Promise<PassesResponse>;
}

interface CachedPass {
  grant: PassGrant;
  expiresAt: number;
}

/** Caches short-lived document passes and refreshes them in API-sized batches. */
export class PassCache {
  private epoch = 0;
  private readonly cached = new Map<string, CachedPass>();

  constructor(
    private readonly api: PassApi,
    private readonly now: () => number,
    private readonly accepts: (grant: PassGrant) => boolean = () => true,
  ) {}

  async get(nodeIds: string[]): Promise<Map<string, PassGrant>> {
    const epoch = this.epoch;
    const requested = [...new Set(nodeIds)];
    const refresh: string[] = [];
    const now = this.now();
    for (const nodeId of requested) {
      const entry = this.cached.get(nodeId);
      if (entry === undefined || entry.expiresAt - now < RENEW_BEFORE_SECONDS) {
        refresh.push(nodeId);
      }
    }

    for (let offset = 0; offset < refresh.length; offset += MAX_BATCH) {
      const batch = refresh.slice(offset, offset + MAX_BATCH);
      for (const nodeId of batch) this.cached.delete(nodeId);
      const issuedAt = this.now();
      const response = await this.api.issuePasses(batch);
      if (epoch !== this.epoch) throw new Error('Pass cache was reset');
      for (const grant of response.passes) {
        if (!batch.includes(grant.node_id)) continue;
        this.cached.set(grant.node_id, {
          grant,
          expiresAt: issuedAt + grant.expires_in,
        });
      }
    }

    const result = new Map<string, PassGrant>();
    for (const nodeId of requested) {
      const entry = this.cached.get(nodeId);
      if (entry !== undefined && this.accepts(entry.grant)) result.set(nodeId, entry.grant);
    }
    return result;
  }

  async refresh(nodeIds: string[]): Promise<Map<string, PassGrant>> {
    for (const nodeId of nodeIds) this.cached.delete(nodeId);
    return this.get(nodeIds);
  }

  clear(): void {
    this.epoch++;
    this.cached.clear();
  }

  invalidate(nodeId: string): void {
    this.cached.delete(nodeId);
  }
}
