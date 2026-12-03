import { describe, expect, it, vi } from 'vitest';
import type { App, Setting as ObsidianSetting, WorkspaceLeaf } from 'obsidian';

import type { SyncStatus } from '../src/sync/engine';
import type { TreeOp } from '../src/sync/contract';
import { BindModal, type BindModalHost } from '../src/ui/BindModal';
import { HistoryModal, type HistoryApi } from '../src/ui/HistoryModal';
import { createSyncSettingRow, type SyncSectionHost, type SyncSectionState } from '../src/ui/SyncSection';
import { SyncView, type SyncViewHost } from '../src/ui/SyncView';
import { TrashModal, type TrashApi } from '../src/ui/TrashModal';
import { flush } from './helpers';
import { FakeEl, Setting } from './stubs/obsidian';

const VAULT_ID = '11111111111111111111111111111111';
const NODE_ID = '22222222222222222222222222222222';
const VERSION_ID = '33333333333333333333333333333333';

function renderSyncRow(host: SyncSectionHost): Setting {
  const row = createSyncSettingRow(host);
  const setting = new Setting().setName(row.name).setDesc(row.desc);
  row.render(setting as unknown as ObsidianSetting);
  return setting;
}

function syncHost(initial: SyncSectionState) {
  let state = initial;
  const listeners = new Set<() => void>();
  const host: SyncSectionHost = {
    getSyncSectionState: () => state,
    subscribeSyncUi: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openBindModal: vi.fn(),
    turnOffSync: vi.fn(async () => {}),
  };
  return {
    host,
    setState: (next: SyncSectionState) => {
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

describe('sync settings section', () => {
  it('renders signed-out, unbound and bound states from the current state', () => {
    const fixture = syncHost({ kind: 'signed-out' });
    const row = renderSyncRow(fixture.host);
    const button = row.controls[0] as unknown as {
      label: string;
      buttonEl: FakeEl;
      handler: () => unknown;
    };

    expect(row.descEl.textContent).toBe('Sign in to turn on sync.');
    expect(button.buttonEl.cls).toContain('akashic-hidden');

    fixture.setState({ kind: 'unbound' });
    expect(row.descEl.textContent).toBe('Notes are not synced on this device.');
    expect(button.label).toBe('Turn on sync…');
    expect(button.buttonEl.cls).not.toContain('akashic-hidden');
    button.handler();
    expect(fixture.host.openBindModal).toHaveBeenCalledOnce();

    fixture.setState({
      kind: 'bound',
      binding: {
        serviceUrl: 'https://knowledge.example.test',
        vaultId: VAULT_ID,
        vaultName: 'Personal notes',
        userId: '44444444444444444444444444444444',
        boundAt: 1,
      },
      status: { state: 'live', queued: 2, notSynced: ['archive.pdf'] },
    });
    expect(row.descEl.textContent).toContain('Synced with Personal notes');
    expect(row.descEl.textContent).toContain('State: Live. Queued operations: 2.');
    expect(button.label).toBe('Turn off sync');
    button.handler();
    expect(fixture.host.turnOffSync).toHaveBeenCalledOnce();
  });
});

describe('bind modal', () => {
  it('shows competing-sync warnings before the plan and defaults backup on', async () => {
    const host: BindModalHost = {
      vaultName: 'My vault',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [{ kind: 'obsidian-sync' as const, path: '.obsidian/core-plugins.json' }],
        vaults: [{ id: VAULT_ID, name: 'Existing', role: 'owner' as const }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [{ path: 'Same.md', kind: 'note' as const }],
          differ: [{ path: 'Changed.md', kind: 'note' as const }],
          localOnly: [{ path: 'Local.md', kind: 'note' as const }],
          serverOnly: [{ path: 'Remote.md', kind: 'note' as const }],
          notSynced: [{ path: 'image.png', kind: 'file' as const }],
          reservedLocalPaths: ['Same.md', 'Changed.md', 'Local.md', 'image.png'],
        },
        localNotePaths: ['Same.md', 'Changed.md', 'Local.md'],
      })),
      startBinding: vi.fn(async () => {}),
    };
    const modal = new BindModal({} as App, host);

    modal.open();
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    const warning = content.find('akashic-sync-warning')!;
    const summary = content.find('akashic-sync-summary')!;
    expect(warning.textContent).toBe(
      'Another sync seems to be active in this vault (Obsidian Sync). Turn it off before using Akashic sync, or files may be duplicated.',
    );
    expect(content.children.indexOf(warning)).toBeLessThan(content.children.indexOf(summary));
    expect(summary.textContent).toBe('1 identical, 1 differ, 1 only on this device, 1 only on the server, 1 not synced');

    const backup = content.settings.find((setting) =>
      setting.nameEl.text === 'Save a zip backup of my notes first');
    expect(backup?.controls[0]).toMatchObject({ value: true });
  });
});

describe('version history modal', () => {
  it('sorts newest first and restores only after confirmation', async () => {
    const api: HistoryApi = {
      listVersions: vi.fn(async () => ({ versions: [
        {
          id: VERSION_ID,
          created_at: '2026-12-03T03:00:00Z',
          reason: 'idle' as const,
          size: 5,
          author_display_name: 'Alex',
        },
        {
          id: '55555555555555555555555555555555',
          created_at: '2026-12-03T04:00:00Z',
          reason: 'interval' as const,
          size: 6,
          author_display_name: null,
        },
      ] })),
      getVersion: vi.fn(async () => ({ text: 'older text' })),
      restoreVersion: vi.fn(async () => ({ restored: true as const })),
    };
    const confirm = vi.fn(async () => false);
    const modal = new HistoryModal({} as App, api, NODE_ID, confirm);

    modal.open();
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.slice(0, 2).map((setting) => setting.descEl.textContent)).toEqual([
      expect.stringContaining('Interval'),
      expect.stringContaining('Idle'),
    ]);
    const select = content.settings[1]?.controls[0] as unknown as { handler: () => Promise<void> };
    await select.handler();
    const restore = content.settings.find((setting) => setting.nameEl.text === 'Selected version')
      ?.controls.find((control) => 'label' in control && control.label === 'Restore this version') as unknown as {
        handler: () => Promise<void>;
      };

    await restore.handler();
    expect(confirm).toHaveBeenCalledWith('The current text is kept as a version first.');
    expect(api.restoreVersion).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    await restore.handler();
    expect(api.restoreVersion).toHaveBeenCalledExactlyOnceWith(NODE_ID, VERSION_ID);
  });
});

describe('trash modal', () => {
  function api(role: 'owner' | 'editor'): TrashApi {
    return {
      listVaults: vi.fn(async () => ({ vaults: [{ id: VAULT_ID, name: 'Notes', role }] })),
      listTrash: vi.fn(async () => ({ entries: [{
        node_id: NODE_ID,
        name: 'Deleted.md',
        kind: 'note' as const,
        original_parent_id: null,
        deleted_at: '2026-12-01T00:00:00Z',
        purge_after: '2026-12-31T00:00:00Z',
      }] })),
      applyOps: vi.fn(async (_vaultId, ops) => ({
        results: ops.map((op: TreeOp) => ({ op_id: op.op_id, status: 'ok' as const, node: null })),
      })),
      emptyTrash: vi.fn(async () => ({ purged: 1 })),
    };
  }

  it('restores with a restore operation', async () => {
    const service = api('owner');
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.map((setting) => setting.nameEl.text)).toContain('Deleted.md');
    const restore = content.settings.find((setting) => setting.nameEl.text === 'Deleted.md')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await restore.handler();

    expect(service.applyOps).toHaveBeenCalledWith(VAULT_ID, [expect.objectContaining({
      type: 'restore', node_id: NODE_ID, parent_id: null,
    })]);
  });

  it('does not offer empty trash to non-owners', async () => {
    const modal = new TrashModal({} as App, api('editor'), VAULT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.some((setting) => setting.nameEl.text === 'Empty trash')).toBe(false);
  });

  it('empties owner trash only after the exact confirmation', async () => {
    const service = api('owner');
    const confirm = vi.fn(async () => false);
    const modal = new TrashModal({} as App, service, VAULT_ID, confirm);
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
    expect(service.emptyTrash).toHaveBeenCalledExactlyOnceWith(VAULT_ID);
  });
});

describe('sync panel', () => {
  it('shows status, queue, last error and not-synced reasons', async () => {
    const status: SyncStatus = {
      state: 'offline',
      queued: 3,
      lastError: 'Network unavailable',
      notSynced: ['image.png'],
    };
    const host: SyncViewHost = {
      getSyncSectionState: () => ({
        kind: 'bound',
        binding: {
          serviceUrl: 'https://knowledge.example.test', vaultId: VAULT_ID,
          vaultName: 'Personal notes', userId: 'user', boundAt: 1,
        },
        status,
      }),
      subscribeSyncUi: () => () => undefined,
      getNotSyncedFiles: vi.fn(async () => [{ path: 'image.png', reason: 'Unsupported file type' }]),
    };
    const view = new SyncView({} as WorkspaceLeaf, host);

    await view.onOpen();
    await flush();

    const text = (view.contentEl as unknown as FakeEl).textContent;
    expect(text).toContain('State Offline');
    expect(text).toContain('Queued operations 3');
    expect(text).toContain('Last error Network unavailable');
    expect(text).toContain('image.png Unsupported file type');
  });
});
