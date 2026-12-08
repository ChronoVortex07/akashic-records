import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import type { TreeOp } from '../src/sync/contract';
import { TrashModal, type TrashApi } from '../src/ui/TrashModal';
import { deferred, flush } from './helpers';
import { FakeEl } from './stubs/obsidian';

const ROOT_ID = '1'.repeat(32);
const NODE_ID = '2'.repeat(32);

describe('trash modal', () => {
  it('P4 F24 looks up permissions for the captured root, not another held root', async () => {
    const service = api('viewer');
    vi.mocked(service.listVaults).mockResolvedValue({ vaults: [
      { id: 'f'.repeat(32), name: 'Other', role: 'owner', ownerName: '' },
      { id: ROOT_ID, name: 'Notes', role: 'viewer', ownerName: 'Owner' },
    ] });
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));

    modal.open();
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    const row = content.settings.find((setting) => setting.nameEl.text === 'Deleted.md');
    expect(row?.controls).toHaveLength(0);
    expect(content.settings.some((setting) => setting.nameEl.text === 'Empty trash')).toBe(false);
  });

  it('restores with a restore operation', async () => {
    const service = api('owner');
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.map((setting) => setting.nameEl.text)).toContain('Deleted.md');
    const restore = content.settings.find((setting) => setting.nameEl.text === 'Deleted.md')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await restore.handler();

    expect(service.applyOps).toHaveBeenCalledWith(ROOT_ID, [expect.objectContaining({
      type: 'restore', node_id: NODE_ID, parent_id: null,
    })]);
  });

  it('lists trashed files like notes', async () => {
    const service = api('owner');
    vi.mocked(service.listTrash).mockResolvedValue({ entries: [{
      node_id: NODE_ID,
      name: 'scan.pdf',
      kind: 'file',
      original_parent_id: null,
      deleted_at: '2026-12-01T00:00:00Z',
      purge_after: '2026-12-31T00:00:00Z',
    }] });
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));

    modal.open();
    await flush();

    const row = (modal.contentEl as unknown as FakeEl).settings
      .find((setting) => setting.nameEl.text === 'scan.pdf');
    expect(row?.controls[0]).toMatchObject({ label: 'Restore' });
  });

  it.each([
    ['viewer', false, false],
    ['editor', false, false],
    ['manager', true, false],
    ['owner', true, true],
  ] as const)('the %s role reads shared trash; restore=%s, empty=%s', async (role, canRestore, canEmpty) => {
    const service = api(role);
    vi.mocked(service.listVaults).mockImplementation(async (options?: { includeShared: boolean }) => ({
      vaults: options?.includeShared === true || role === 'owner'
        ? [{ id: ROOT_ID, name: 'Notes', role, ownerName: 'Owner' }] : [],
    }));
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const row = content.settings.find((setting) => setting.nameEl.text === 'Deleted.md');

    expect(row).toBeDefined();
    expect(row?.controls.some((control) => 'label' in control && control.label === 'Restore')).toBe(canRestore);
    expect(content.settings.some((setting) => setting.nameEl.text === 'Empty trash')).toBe(canEmpty);
    if (!canRestore) expect(content.textContent).toContain('Restoring from trash needs manager access.');
    expect(service.applyOps).not.toHaveBeenCalled();
  });

  it('does not offer empty trash to non-owners', async () => {
    const modal = new TrashModal({} as App, api('editor'), ROOT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.some((setting) => setting.nameEl.text === 'Empty trash')).toBe(false);
  });

  it.each([
    ['a rejected request', async () => { throw new Error('offline'); },
      'Could not restore this item. Check your connection and try again.'],
    ['a non-success result', async (_rootId: string, ops: TreeOp[]) => ({
      results: ops.map((op) => ({ op_id: op.op_id, status: 'conflict' as const, node: null })),
    }), 'Could not restore this item because it changed on the server. Reload trash and try again.'],
  ])('shows an inline error for restore after %s', async (_case, applyOps, message) => {
    const service = api('owner');
    service.applyOps = vi.fn(applyOps);
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const restore = content.settings.find((setting) => setting.nameEl.text === 'Deleted.md')
      ?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };

    await restore.handler();

    expect(content.textContent).toContain(message);
    expect(restore.disabled).toBe(false);
  });

  it('empties owner trash only after the exact confirmation', async () => {
    const service = api('owner');
    const confirm = vi.fn(async () => false);
    const modal = new TrashModal({} as App, service, ROOT_ID, confirm);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const empty = content.settings.find((setting) => setting.nameEl.text === 'Empty trash')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await empty.handler();
    expect(confirm).toHaveBeenCalledWith('Permanently delete 1 items? This cannot be undone.');
    expect(service.emptyTrash).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    await empty.handler();
    expect(service.emptyTrash).toHaveBeenCalledExactlyOnceWith(ROOT_ID);
  });

  it('shows an inline error when empty trash is rejected', async () => {
    const service = api('owner');
    service.emptyTrash = vi.fn(async () => { throw new Error('offline'); });
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const empty = content.settings.find((setting) => setting.nameEl.text === 'Empty trash')
      ?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };

    await empty.handler();

    expect(content.textContent).toContain('Could not empty trash. Check your connection and try again.');
    expect(empty.disabled).toBe(false);
  });

  it('revalidates the captured sync context after empty-trash confirmation', async () => {
    const service = api('owner');
    const modal = new TrashModal({} as App, service, ROOT_ID, vi.fn(async () => true), () => false);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const empty = content.settings.find((setting) => setting.nameEl.text === 'Empty trash')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await empty.handler();

    expect(service.emptyTrash).not.toHaveBeenCalled();
    expect(content.textContent).toContain('Sync changed. Open trash again.');
  });

  it('drops a trash response after its captured root generation changes', async () => {
    const service = api('owner');
    const response = deferred<Awaited<ReturnType<TrashApi['listTrash']>>>();
    service.listTrash = vi.fn(() => response.promise);
    let generation = 12;
    const modal = new TrashModal(
      {} as App,
      service,
      ROOT_ID,
      undefined,
      () => true,
      generation,
      (context) => context.rootId === ROOT_ID && context.generation === generation,
    );
    modal.open();

    generation++;
    response.resolve({ entries: [{
      node_id: NODE_ID,
      name: 'Old account.md',
      kind: 'note',
      original_parent_id: null,
      deleted_at: '2026-12-01T00:00:00Z',
      purge_after: '2026-12-31T00:00:00Z',
    }] });
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    expect(service.listTrash).toHaveBeenCalledExactlyOnceWith(ROOT_ID);
    expect(content.settings).toHaveLength(0);
    expect(content.textContent).not.toContain('Old account.md');
  });
});

function api(role: 'owner' | 'manager' | 'editor' | 'viewer'): TrashApi {
  return {
    listVaults: vi.fn(async () => ({ vaults: [{ id: ROOT_ID, name: 'Notes', role, ownerName: '' }] })),
    listTrash: vi.fn(async () => ({ entries: [{
      node_id: NODE_ID,
      name: 'Deleted.md',
      kind: 'note' as const,
      original_parent_id: null,
      deleted_at: '2026-12-01T00:00:00Z',
      purge_after: '2026-12-31T00:00:00Z',
    }] })),
    applyOps: vi.fn(async (_rootId, ops) => ({
      results: ops.map((op: TreeOp) => ({ op_id: op.op_id, status: 'ok' as const, node: null })),
    })),
    emptyTrash: vi.fn(async () => ({ purged: 1 })),
  };
}
