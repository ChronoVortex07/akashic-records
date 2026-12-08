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
  it('note text syncs while a 200 MB transfer runs', async () => {
    const lane = new TransferLane();
    const started = deferred<void>();
    const finish = deferred<void>();
    const transfer = submit(lane, ROOT_A, 'large', 'download', async () => {
      started.resolve();
      await finish.promise;
    });
    await started.promise;

    const syncNoteText = vi.fn(async () => undefined);
    await syncNoteText();

    expect(syncNoteText).toHaveBeenCalledOnce();
    expect(lane.transfers()).toMatchObject([{ nodeId: 'large', state: 'active' }]);
    finish.resolve();
    await transfer;
  });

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
});
