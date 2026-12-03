import { describe, expect, it, vi } from 'vitest';
import { Notice, type App, type Setting as ObsidianSetting, type WorkspaceLeaf } from 'obsidian';

import type { EngineFilesStatus, SyncStatus } from '../src/sync/engine';
import type { TreeOp } from '../src/sync/contract';
import { BindModal, type BindModalHost } from '../src/ui/BindModal';
import { HistoryModal, type HistoryApi } from '../src/ui/HistoryModal';
import { createSyncSettingRow, type SyncSectionHost, type SyncSectionState } from '../src/ui/SyncSection';
import { SyncView, type SyncViewHost } from '../src/ui/SyncView';
import { TrashModal, type TrashApi } from '../src/ui/TrashModal';
import { deferred, flush } from './helpers';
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
    cancelSyncSetup: vi.fn(async () => {}),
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
      status: {
        state: 'live',
        queued: 2,
        notSynced: ['archive.pdf'],
        pendingDocumentUpdates: 0,
        documentFailures: [],
        files: emptyFilesStatus(),
        filesSummary: null,
      },
    });
    expect(row.descEl.textContent).toContain('Synced with Personal notes');
    expect(row.descEl.textContent).toContain('State: Live. Queued operations: 2.');
    expect(button.label).toBe('Turn off sync');
    button.handler();
    expect(fixture.host.turnOffSync).toHaveBeenCalledOnce();
  });

  it('offers cancellation for an interrupted setup', () => {
    const fixture = syncHost({
      kind: 'pending',
      binding: {
        serviceUrl: 'https://knowledge.example.test',
        vaultId: VAULT_ID,
        vaultName: 'Interrupted vault',
        userId: 'user',
        boundAt: 1,
      },
    });
    const row = renderSyncRow(fixture.host);
    const button = row.controls[0] as unknown as { label: string; handler: () => unknown };

    expect(row.descEl.textContent).toBe('Setup for Interrupted vault did not finish.');
    expect(button.label).toBe('Cancel setup');
    button.handler();
    expect(fixture.host.cancelSyncSetup).toHaveBeenCalledOnce();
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
          attachments: 0,
          reservedLocalPaths: ['Same.md', 'Changed.md', 'Local.md', 'image.png'],
        },
        localNotePaths: ['Same.md', 'Changed.md', 'Local.md'],
      })),
      startBinding: vi.fn(async () => ({ connected: true })),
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
    expect(summary.textContent).toBe(
      '1 identical, 1 differ, 1 only on this device, 1 only on the server, 1 not synced, 0 attachments (matched after binding)',
    );

    const backup = content.settings.find((setting) =>
      setting.nameEl.text === 'Save a zip backup of my notes first');
    expect(backup?.controls[0]).toMatchObject({ value: true });
  });

  it('keeps every control disabled and ignores a second interaction while binding is pending', async () => {
    const applying = deferred<{ connected: boolean }>();
    const host: BindModalHost = {
      vaultName: 'My vault',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [{ id: VAULT_ID, name: 'Existing', role: 'owner' as const }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: [],
      })),
      startBinding: vi.fn(() => applying.promise),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as { disabled: boolean; handler: (value: string) => void };
    const name = content.settings.find((setting) => setting.nameEl.text === 'Server vault name')
      ?.controls[0] as unknown as { disabled: boolean; handler: (value: string) => void };
    const backup = content.settings.find((setting) =>
      setting.nameEl.text === 'Save a zip backup of my notes first')
      ?.controls[0] as unknown as { disabled: boolean };
    const start = content.settings.find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };

    const first = start.handler();
    dropdown.handler(VAULT_ID);
    name.handler('A different name');
    await start.handler();
    await flush();

    expect(host.startBinding).toHaveBeenCalledOnce();
    expect(host.previewBinding).toHaveBeenCalledOnce();
    expect([dropdown.disabled, name.disabled, backup.disabled, start.disabled]).toEqual([true, true, true, true]);

    applying.resolve({ connected: true });
    await first;
    expect((modal as unknown as { opened: boolean }).opened).toBe(false);
  });

  it('closes with a notice when the committed binding must connect in the background', async () => {
    (Notice as unknown as { messages: string[] }).messages.length = 0;
    const host: BindModalHost = {
      vaultName: 'My vault',
      loadBindingChoices: vi.fn(async () => ({ warnings: [], vaults: [] })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: [],
      })),
      startBinding: vi.fn(async () => ({ connected: false })),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const start = (modal.contentEl as unknown as FakeEl).settings
      .find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await start.handler();

    expect((modal as unknown as { opened: boolean }).opened).toBe(false);
    expect((Notice as unknown as { messages: string[] }).messages).toContain(
      'Sync is set up but could not connect yet. It will keep trying.',
    );
  });
});

describe('version history modal', () => {
  it('shows file versions with restore actions and no preview', async () => {
    const api: HistoryApi = {
      listVersions: vi.fn(async () => ({ versions: [] })),
      getVersion: vi.fn(async () => ({ text: '' })),
      restoreVersion: vi.fn(async () => ({ restored: true as const })),
      listFileVersions: vi.fn(async () => ({ versions: [{
        id: VERSION_ID,
        created_at: '2026-12-03T03:00:00Z',
        reason: 'upload' as const,
        size: 2_097_152,
        sha256: 'a'.repeat(64),
        device_name: 'iPad',
        author_display_name: 'Alex',
      }] })),
      restoreFileVersion: vi.fn(async () => ({ node: {
        id: NODE_ID,
        parent_id: null,
        name: 'scan.pdf',
        kind: 'file' as const,
        revision: 1,
        text_sha256: null,
        content: null,
      } })),
    };
    const modal = new HistoryModal(
      {} as App,
      api,
      NODE_ID,
      vi.fn(async () => true),
      () => true,
      'file',
    );

    modal.open();
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings[0]?.nameEl.text).toContain('iPad · 2 MB · Upload');
    expect(content.settings.some((setting) => setting.nameEl.text === 'Selected version')).toBe(false);
    expect(content.find('akashic-history-preview')).toBeUndefined();
    const restore = content.settings[0]?.controls[0] as unknown as { label: string; handler: () => Promise<void> };
    expect(restore.label).toBe('Restore');
    await restore.handler();
    expect(api.restoreFileVersion).toHaveBeenCalledExactlyOnceWith(NODE_ID, VERSION_ID);
  });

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

  it('revalidates the captured sync context after restore confirmation', async () => {
    const api: HistoryApi = {
      listVersions: vi.fn(async () => ({ versions: [{
        id: VERSION_ID,
        created_at: '2026-12-03T03:00:00Z',
        reason: 'idle' as const,
        size: 5,
        author_display_name: 'Alex',
      }] })),
      getVersion: vi.fn(async () => ({ text: 'older text' })),
      restoreVersion: vi.fn(async () => ({ restored: true as const })),
    };
    const modal = new HistoryModal({} as App, api, NODE_ID, vi.fn(async () => true), () => false);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const view = content.settings[0]?.controls[0] as unknown as { handler: () => Promise<void> };
    await view.handler();
    const selected = content.settings.find((setting) => setting.nameEl.text === 'Selected version');
    const restore = selected?.controls.find(
      (control) => 'label' in control && control.label === 'Restore this version',
    ) as unknown as { handler: () => Promise<void> };

    await restore.handler();

    expect(api.restoreVersion).not.toHaveBeenCalled();
    expect(selected?.descEl.textContent).toBe('Sync changed. Open version history again.');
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
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true));

    modal.open();
    await flush();

    const row = (modal.contentEl as unknown as FakeEl).settings
      .find((setting) => setting.nameEl.text === 'scan.pdf');
    expect(row?.controls[0]).toMatchObject({ label: 'Restore' });
  });

  it('does not offer empty trash to non-owners', async () => {
    const modal = new TrashModal({} as App, api('editor'), VAULT_ID, vi.fn(async () => true));
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    expect(content.settings.some((setting) => setting.nameEl.text === 'Empty trash')).toBe(false);
  });

  it.each([
    ['a rejected request', async () => { throw new Error('offline'); },
      'Could not restore this item. Check your connection and try again.'],
    ['a non-success result', async (_vaultId: string, ops: TreeOp[]) => ({
      results: ops.map((op) => ({ op_id: op.op_id, status: 'conflict' as const, node: null })),
    }), 'Could not restore this item because it changed on the server. Reload trash and try again.'],
  ])('shows an inline error for restore after %s', async (_case, applyOps, message) => {
    const service = api('owner');
    service.applyOps = vi.fn(applyOps);
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true));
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

  it('shows an inline error when empty trash is rejected', async () => {
    const service = api('owner');
    service.emptyTrash = vi.fn(async () => { throw new Error('offline'); });
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true));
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
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true), () => false);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const empty = content.settings.find((setting) => setting.nameEl.text === 'Empty trash')
      ?.controls[0] as unknown as { handler: () => Promise<void> };

    await empty.handler();

    expect(service.emptyTrash).not.toHaveBeenCalled();
    expect(content.textContent).toContain('Sync changed. Open trash again.');
  });
});

describe('sync panel', () => {
  it('shows status, queue, last error and not-synced reasons', async () => {
    const status: SyncStatus = {
      state: 'offline',
      queued: 3,
      lastError: 'Network unavailable',
      notSynced: ['image.png'],
      pendingDocumentUpdates: 2,
      documentFailures: [{
        nodeId: NODE_ID,
        path: 'Broken.md',
        kind: 'persistence',
        error: 'IndexedDB unavailable',
      }],
      files: emptyFilesStatus(),
      filesSummary: null,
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
      downloadFile: vi.fn(async () => undefined),
      downloadAllFiles: vi.fn(async () => undefined),
    };
    const view = new SyncView({} as WorkspaceLeaf, host);

    await view.onOpen();
    await flush();

    const text = (view.contentEl as unknown as FakeEl).textContent;
    expect(text).toContain('State Offline');
    expect(text).toContain('Queued operations 3');
    expect(text).toContain('Pending document updates 2');
    expect(text).toContain('Document failures 1');
    expect(text).toContain('Broken.md persistence: IndexedDB unavailable');
    expect(text).toContain('Last error Network unavailable');
    expect(text).toContain('image.png Unsupported file type');
  });

  it('shows an unavailable message when the not-synced inventory rejects', async () => {
    const host: SyncViewHost = {
      getSyncSectionState: () => ({ kind: 'unbound' }),
      subscribeSyncUi: () => () => undefined,
      getNotSyncedFiles: vi.fn(async () => { throw new Error('inventory failed'); }),
      downloadFile: vi.fn(async () => undefined),
      downloadAllFiles: vi.fn(async () => undefined),
    };
    const view = new SyncView({} as WorkspaceLeaf, host);

    await view.onOpen();

    expect((view.contentEl as unknown as FakeEl).textContent)
      .toContain('The not-synced file list is unavailable.');
  });

  it('shows queued attachment work and quota refusal without claiming sync success', async () => {
    const view = new SyncView({} as WorkspaceLeaf, boundViewHost(syncStatus({
      queued: 1, quotaBlocked: { path: 'asset.bin', owner: 'you' },
    })));
    await view.onOpen();
    const text = (view.contentEl as unknown as FakeEl).textContent;
    expect(text).toContain('1 attachment transfer queued');
    expect(text).toContain('Your storage is full');
    expect(text).not.toContain('All supported files are synced');
    expect(text).not.toContain('No attachment transfers');
  });

  it('both panel download controls report failure and re-enable themselves', async () => {
    const failure = async () => { throw new Error('private path'); };
    const view = new SyncView({} as WorkspaceLeaf, boundViewHost(syncStatus({
      placeholders: [{ nodeId: NODE_ID, path: 'private.bin', size: 25, versionId: 'b'.repeat(32) }],
    }), { downloadFile: failure, downloadAllFiles: failure }));
    await view.onOpen();
    const section = (view.contentEl as unknown as FakeEl).find('akashic-sync-not-downloaded')!;
    for (const row of section.settings) {
      const button = row.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };
      await expect(button.handler()).resolves.toBeUndefined();
      expect(button.disabled).toBe(false);
    }
    expect((Notice as unknown as { messages: string[] }).messages.slice(-2)).toEqual([
      'The file could not be downloaded. Try again from the Sync panel.',
      'The file could not be downloaded. Try again from the Sync panel.',
    ]);
  });

  it('lists not-downloaded files with Download and Download all', async () => {
    const downloadFile = vi.fn(async () => undefined);
    const downloadAllFiles = vi.fn(async () => undefined);
    const status = syncStatus({
      placeholders: [{ nodeId: NODE_ID, path: 'Media/photo.png', size: 25 * 1024 * 1024, versionId: 'b'.repeat(32) }],
    });
    const host = boundViewHost(status, { downloadFile, downloadAllFiles });
    const view = new SyncView({} as WorkspaceLeaf, host);

    await view.onOpen();

    const content = view.contentEl as unknown as FakeEl;
    const section = content.find('akashic-sync-not-downloaded')!;
    expect(section.settings[0]?.nameEl.text).toBe('Not downloaded');
    expect(section.settings[1]?.nameEl.text).toBe('photo.png');
    expect(section.settings[1]?.descEl.textContent).toBe('25 MB');
    const headerButton = section.settings[0]?.controls[0] as unknown as { label: string; handler: () => Promise<void> };
    const rowButton = section.settings[1]?.controls[0] as unknown as { label: string; handler: () => Promise<void> };
    expect([headerButton.label, rowButton.label]).toEqual(['Download all', 'Download']);
    await headerButton.handler();
    await rowButton.handler();
    expect(downloadAllFiles).toHaveBeenCalledOnce();
    expect(downloadFile).toHaveBeenCalledExactlyOnceWith(NODE_ID);
  });

  it('lists too-large files with the live limit', async () => {
    const status = syncStatus({ tooLarge: ['Media/movie.mp4'], maxFileBytes: 268_435_456 });
    const view = new SyncView({} as WorkspaceLeaf, boundViewHost(status));

    await view.onOpen();

    const section = (view.contentEl as unknown as FakeEl).find('akashic-sync-too-large')!;
    expect(section.textContent).toContain('Too large to sync');
    expect(section.settings[0]?.nameEl.text).toBe('movie.mp4');
    expect(section.settings[0]?.descEl.textContent).toBe('over 256 MB');
  });

  it('shows storage used of quota', async () => {
    const status = syncStatus({ storage: { usedBytes: 2.1 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 } });
    const view = new SyncView({} as WorkspaceLeaf, boundViewHost(status));

    await view.onOpen();

    expect((view.contentEl as unknown as FakeEl).find('akashic-sync-storage')?.textContent)
      .toContain('2.1 GB of 10 GB used');
  });
});

function emptyFilesStatus(): EngineFilesStatus {
  return {
    transfer: null,
    queued: 0,
    placeholders: [],
    tooLarge: [],
    storage: null,
    quotaBlocked: null,
    maxFileBytes: 268_435_456,
  };
}

function syncStatus(files: Partial<ReturnType<typeof emptyFilesStatus>>): SyncStatus {
  return {
    state: 'live',
    queued: 0,
    notSynced: [],
    pendingDocumentUpdates: 0,
    documentFailures: [],
    files: { ...emptyFilesStatus(), ...files },
    filesSummary: null,
  };
}

function boundViewHost(
  status: SyncStatus,
  actions: Partial<Pick<SyncViewHost, 'downloadFile' | 'downloadAllFiles'>> = {},
): SyncViewHost {
  return {
    getSyncSectionState: () => ({
      kind: 'bound',
      binding: {
        serviceUrl: 'https://knowledge.example.test', vaultId: VAULT_ID,
        vaultName: 'Personal notes', userId: 'user', boundAt: 1,
      },
      status,
    }),
    subscribeSyncUi: () => () => undefined,
    getNotSyncedFiles: vi.fn(async () => []),
    downloadFile: actions.downloadFile ?? vi.fn(async () => undefined),
    downloadAllFiles: actions.downloadAllFiles ?? vi.fn(async () => undefined),
  };
}
