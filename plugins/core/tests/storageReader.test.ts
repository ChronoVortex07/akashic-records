import { describe, expect, it, vi } from 'vitest';

import type { StorageInfo } from '../src/sync/contract';
import { StorageReader } from '../src/sync/storageReader';
import { deferred, FakeClock } from './helpers';

const storageInfo = (usedBytes: number): StorageInfo => ({
  used_bytes: usedBytes,
  quota_bytes: 1_000_000_000,
  max_file_bytes: 268_435_456,
  piece_bytes: 4_194_304,
  mobile_download_bytes: 20_971_520,
});

describe('StorageReader', () => {
  it('single-flights concurrent root and file-manager reads', async () => {
    const response = deferred<StorageInfo>();
    const fetch = vi.fn(() => response.promise);
    const reader = new StorageReader(fetch, new FakeClock());

    const reads = Array.from({ length: 6 }, () => reader.read());
    expect(fetch).toHaveBeenCalledOnce();
    response.resolve(storageInfo(12));

    await expect(Promise.all(reads)).resolves.toEqual(Array.from({ length: 6 }, () => storageInfo(12)));
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('reuses storage for five seconds and reads again after the cache expires', async () => {
    const clock = new FakeClock();
    const fetch = vi.fn()
      .mockResolvedValueOnce(storageInfo(12))
      .mockResolvedValueOnce(storageInfo(34));
    const reader = new StorageReader(fetch, clock);

    expect((await reader.read()).used_bytes).toBe(12);
    clock.advance(4_999);
    expect((await reader.read()).used_bytes).toBe(12);
    expect(fetch).toHaveBeenCalledOnce();

    clock.advance(2);
    expect((await reader.read()).used_bytes).toBe(34);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('shares concurrent explicit refreshes', async () => {
    const response = deferred<StorageInfo>();
    const fetch = vi.fn(() => response.promise);
    const reader = new StorageReader(fetch, new FakeClock());

    const first = reader.refresh();
    const second = reader.refresh();
    expect(fetch).toHaveBeenCalledOnce();
    response.resolve(storageInfo(56));

    await expect(Promise.all([first, second])).resolves.toEqual([storageInfo(56), storageInfo(56)]);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
