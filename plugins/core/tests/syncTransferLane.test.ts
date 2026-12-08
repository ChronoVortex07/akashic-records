import { describe, expect, it, vi } from 'vitest';

import { TransferLane, type TransferPriority } from '../src/sync/transferLane';
import { deferred } from './helpers';

const ROOT_A = '1'.repeat(32);
const ROOT_B = '2'.repeat(32);

function submit(
  lane: TransferLane,
  rootId: string,
  nodeId: string,
  priority: TransferPriority,
  run: Parameters<TransferLane['submit']>[0]['run'],
): Promise<void> {
  return lane.submit({
    rootId,
    nodeId,
    path: `${nodeId}.bin`,
    direction: 'down',
    size: 200 * 1024 * 1024,
    priority,
    run,
  });
}

describe('TransferLane', () => {
  it('roots share the lane fairly', async () => {
    const lane = new TransferLane();
    const first = deferred<void>();
    const order: string[] = [];
    const jobs = [
      submit(lane, ROOT_A, 'a1', 'download', async () => {
        order.push('a1');
        await first.promise;
      }),
      submit(lane, ROOT_A, 'a2', 'download', async () => { order.push('a2'); }),
      submit(lane, ROOT_B, 'b1', 'download', async () => { order.push('b1'); }),
      submit(lane, ROOT_A, 'a3', 'download', async () => { order.push('a3'); }),
      submit(lane, ROOT_B, 'b2', 'download', async () => { order.push('b2'); }),
    ];
    await vi.waitFor(() => expect(order).toEqual(['a1']));
    first.resolve();
    await Promise.all(jobs);

    expect(order).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
  });

  it('pause holds every transfer and resume continues', async () => {
    const lane = new TransferLane();
    const pieces = [deferred<void>(), deferred<void>()];
    let attempts = 0;
    const transfer = submit(lane, ROOT_A, 'pause-me', 'upload', async (signal) => {
      const piece = pieces[attempts++]!;
      await piece.promise;
      signal.throwIfAborted();
    });
    await vi.waitFor(() => expect(attempts).toBe(1));

    lane.pause();
    expect(lane.transfers()).toMatchObject([{ nodeId: 'pause-me', state: 'paused' }]);
    pieces[0]!.resolve();
    await vi.waitFor(() => expect(lane.transfers()).toMatchObject([{ state: 'paused' }]));
    expect(attempts).toBe(1);

    lane.resume();
    await vi.waitFor(() => expect(attempts).toBe(2));
    pieces[1]!.resolve();
    await transfer;
    expect(lane.transfers()).toEqual([]);
  });

  it('demand outranks background downloads', async () => {
    const lane = new TransferLane();
    const first = deferred<void>();
    const order: string[] = [];
    const jobs = [
      submit(lane, ROOT_A, 'active', 'download', async () => {
        order.push('active');
        await first.promise;
      }),
      submit(lane, ROOT_A, 'background-a', 'download', async () => { order.push('background-a'); }),
      submit(lane, ROOT_B, 'background-b', 'download', async () => { order.push('background-b'); }),
      submit(lane, ROOT_B, 'opened', 'demand', async () => { order.push('opened'); }),
    ];
    await vi.waitFor(() => expect(order).toEqual(['active']));
    first.resolve();
    await Promise.all(jobs);

    expect(order[1]).toBe('opened');
  });

  it('failed job identity distinguishes an unscoped thumbnail from an unscoped download', async () => {
    const lane = new TransferLane();
    const failed = submit(lane, ROOT_A, 'same-node', 'download', async () => {
      throw new Error('offline');
    });
    await expect(failed).rejects.toThrow('offline');

    await submit(lane, ROOT_A, 'same-node', 'thumbnail', async () => undefined);
    expect(lane.transfers()).toMatchObject([{ nodeId: 'same-node', state: 'failed' }]);

    await submit(lane, ROOT_A, 'same-node', 'download', async () => undefined);
    expect(lane.transfers()).toEqual([]);
  });
});
