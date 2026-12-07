import { describe, expect, it, vi } from 'vitest';
import { Notice, type App, type Setting as ObsidianSetting } from 'obsidian';

import type { EngineFilesStatus, SyncStatus } from '../src/sync/engine';
import type { TreeOp } from '../src/sync/contract';
import {
  BindModal,
  SHARED_SETUP_ROLE_CHANGED,
  SHARED_VAULT_EMPTY_REFUSAL,
  type BindModalHost,
} from '../src/ui/BindModal';
import { HistoryModal, type HistoryApi } from '../src/ui/HistoryModal';
import {
  createSyncSettingRow,
  createSyncSettingRows,
  type SyncSectionHost,
  type SyncSectionState,
} from '../src/ui/SyncSection';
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

function renderSyncRows(host: SyncSectionHost): Setting[] {
  return createSyncSettingRows(host).map((definition) => {
    const setting = new Setting().setName(definition.name).setDesc(definition.desc);
    definition.render(setting as unknown as ObsidianSetting);
    return setting;
  });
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
    getNotSyncedFiles: vi.fn(async () => []),
    downloadAllFiles: vi.fn(async () => {}),
    openShareModal: vi.fn(),
    leaveSharedVault: vi.fn(async () => {}),
    getInvitations: () => [],
    checkInvitations: vi.fn(async () => {}),
    acceptInvitation: vi.fn(async () => ({
      id: VAULT_ID, name: 'Shared', role: 'editor' as const, ownerName: 'Owner',
    })),
    declineInvitation: vi.fn(async () => {}),
    subscribeInvitations: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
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
        vaults: [{ id: VAULT_ID, name: 'Existing', role: 'owner' as const, ownerName: '' }],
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
        vaults: [{ id: VAULT_ID, name: 'Existing', role: 'owner' as const, ownerName: '' }],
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

  it('lists shared vault details beneath owned vaults and refuses a non-empty local vault', async () => {
    const sharedId = '5'.repeat(32);
    const host: BindModalHost = {
      vaultName: 'My vault',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [
          { id: VAULT_ID, name: 'Mine', role: 'owner' as const, ownerName: 'Me' },
          { id: sharedId, name: 'Team', role: 'editor' as const, ownerName: 'Alex' },
        ],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: target.kind === 'existing' && target.vault.role !== 'owner' ? ['Local.md'] : [],
        ...(target.kind === 'existing' && target.vault.role !== 'owner'
          ? { sharedVaultEmpty: false }
          : {}),
      })),
      startBinding: vi.fn(async () => ({ connected: true })),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as {
        options: Record<string, string>; handler: (value: string) => void;
      };

    expect(Object.keys(dropdown.options)).toEqual(['new', VAULT_ID, sharedId]);
    expect(dropdown.options[sharedId]).toBe('Team — shared by Alex · you are editor');
    expect(content.settings.find((setting) => setting.nameEl.text === 'Shared with you')?.descEl.textContent)
      .toBe('Team — shared by Alex · you are editor');

    dropdown.handler(sharedId);
    await flush();

    expect(content.find('akashic-sync-summary')?.textContent).toBe(
      'A shared vault opens only in an empty Obsidian vault. Create a new vault for it.',
    );
    const start = content.settings.find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };
    expect(start.disabled).toBe(true);
    await start.handler();
    expect(host.startBinding).not.toHaveBeenCalled();
  });

  it('names the entries that keep a shared vault from starting', async () => {
    const sharedId = '5'.repeat(32);
    const host: BindModalHost = {
      vaultName: 'Team',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [{ id: sharedId, name: 'Team', role: 'editor' as const, ownerName: 'Alex' }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: [],
        sharedVaultEmpty: false,
        sharedVaultBlockers: ['Unsynced changes', 'Notes'],
      })),
      startBinding: vi.fn(async () => ({ connected: true })),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as { handler: (value: string) => void };
    dropdown.handler(sharedId);
    await flush();
    const summary = content.find('akashic-sync-summary')?.textContent ?? '';
    expect(summary).toContain(SHARED_VAULT_EMPTY_REFUSAL);
    expect(summary).toContain('Unsynced changes');
    expect(summary).toContain('Notes');
  });

  it('shows the role-changed refusal for an interrupted shared setup and keeps Start disabled', async () => {
    const sharedId = '5'.repeat(32);
    const host: BindModalHost = {
      vaultName: 'Team',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [{ id: sharedId, name: 'Team', role: 'editor' as const, ownerName: 'Alex' }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: [],
        sharedVaultEmpty: true,
        sharedRefusal: SHARED_SETUP_ROLE_CHANGED,
      })),
      startBinding: vi.fn(async () => ({ connected: true })),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as { handler: (value: string) => void };

    dropdown.handler(sharedId);
    await flush();

    expect(content.find('akashic-sync-summary')?.textContent).toBe(SHARED_SETUP_ROLE_CHANGED);
    const start = content.settings.find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };
    expect(start.disabled).toBe(true);
    await start.handler();
    expect(host.startBinding).not.toHaveBeenCalled();
  });

  it('starts an empty shared vault without requesting a backup', async () => {
    const sharedId = '5'.repeat(32);
    const host: BindModalHost = {
      vaultName: 'Empty vault',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [{ id: sharedId, name: 'Team', role: 'viewer' as const, ownerName: 'Alex' }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [{ path: 'Remote.md', kind: 'note' as const }],
          notSynced: [], attachments: 0, reservedLocalPaths: [],
        },
        localNotePaths: [],
      })),
      startBinding: vi.fn(async () => ({ connected: true })),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as { handler: (value: string) => void };

    dropdown.handler(sharedId);
    await flush();
    const start = content.settings.find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { handler: () => Promise<void> };
    await start.handler();

    expect(host.startBinding).toHaveBeenCalledWith(
      expect.objectContaining({ target: { kind: 'existing', vault: expect.objectContaining({ id: sharedId }) } }),
      false,
      expect.any(Function),
    );
  });

  it('shows the shared-vault refusal when the vault becomes non-empty during setup', async () => {
    const sharedId = '5'.repeat(32);
    const host: BindModalHost = {
      vaultName: 'Empty vault',
      loadBindingChoices: vi.fn(async () => ({
        warnings: [],
        vaults: [{ id: sharedId, name: 'Team', role: 'viewer' as const, ownerName: 'Alex' }],
      })),
      previewBinding: vi.fn(async (target) => ({
        target,
        plan: {
          identical: [], differ: [], localOnly: [], serverOnly: [], notSynced: [], attachments: 0,
          reservedLocalPaths: [],
        },
        localNotePaths: [],
        sharedVaultEmpty: true,
      })),
      startBinding: vi.fn(async () => { throw new Error(SHARED_VAULT_EMPTY_REFUSAL); }),
    };
    const modal = new BindModal({} as App, host);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const dropdown = content.settings.find((setting) => setting.nameEl.text === 'Server vault')
      ?.controls[0] as unknown as { handler: (value: string) => void };

    dropdown.handler(sharedId);
    await flush();
    const start = content.settings.find((setting) => setting.nameEl.text === 'Start sync')
      ?.controls[0] as unknown as { handler: () => Promise<void> };
    await start.handler();

    expect(content.find('akashic-error')?.textContent).toBe(SHARED_VAULT_EMPTY_REFUSAL);
    expect((modal as unknown as { opened: boolean }).opened).toBe(true);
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

  it('lets a viewer read note versions without a restore action', async () => {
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
    const modal = new HistoryModal({} as App, api, NODE_ID, vi.fn(async () => true), () => true, 'note', () => false);

    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    const view = content.settings[0]?.controls[0] as unknown as { label: string; handler: () => Promise<void> };
    expect(view.label).toBe('View');
    await view.handler();

    expect(api.getVersion).toHaveBeenCalledExactlyOnceWith(NODE_ID, VERSION_ID);
    const selected = content.settings.find((setting) => setting.nameEl.text === 'Selected version');
    expect(selected?.controls.some((control) => 'label' in control && control.label === 'Restore this version'))
      .toBe(false);
    expect(content.textContent).toContain('Restoring a version needs edit access.');
  });

  it('lets a viewer read file versions without restore actions', async () => {
    const api: HistoryApi = {
      listVersions: vi.fn(async () => ({ versions: [] })),
      getVersion: vi.fn(async () => ({ text: '' })),
      restoreVersion: vi.fn(async () => ({ restored: true as const })),
      listFileVersions: vi.fn(async () => ({ versions: [{
        id: VERSION_ID, created_at: '2026-12-03T03:00:00Z', reason: 'upload' as const, size: 10,
        sha256: 'a'.repeat(64), device_name: 'iPad', author_display_name: 'Alex',
      }] })),
      restoreFileVersion: vi.fn(),
    };
    const modal = new HistoryModal({} as App, api, NODE_ID, vi.fn(async () => true), () => true, 'file', () => false);

    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;

    expect(content.settings[0]?.nameEl.text).toContain('iPad');
    expect(content.settings[0]?.controls).toHaveLength(0);
    expect(content.textContent).toContain('Restoring a version needs edit access.');
  });

  it('refuses a version restore when the role dropped to viewer after the dialog opened', async () => {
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
    let editor = true;
    // The role drops while the confirmation is open (the binding's role is read live).
    const confirm = vi.fn(async () => { editor = false; return true; });
    const modal = new HistoryModal({} as App, api, NODE_ID, confirm, () => true, 'note', () => editor);
    modal.open();
    await flush();
    const content = modal.contentEl as unknown as FakeEl;
    await (content.settings[0]?.controls[0] as unknown as { handler: () => Promise<void> }).handler();
    const selected = content.settings.find((setting) => setting.nameEl.text === 'Selected version');
    const restore = selected?.controls.find(
      (control) => 'label' in control && control.label === 'Restore this version',
    ) as unknown as { handler: () => Promise<void> };

    await restore.handler();

    expect(confirm).toHaveBeenCalledOnce();
    expect(api.restoreVersion).not.toHaveBeenCalled();
    expect(selected?.descEl.textContent).toBe('Restoring a version needs edit access.');
  });
});

describe('trash modal', () => {
  function api(role: 'owner' | 'manager' | 'editor' | 'viewer'): TrashApi {
    return {
      listVaults: vi.fn(async () => ({ vaults: [{ id: VAULT_ID, name: 'Notes', role, ownerName: '' }] })),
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

  it.each([
    ['viewer', false, false],
    ['editor', false, false],
    ['manager', true, false],
    ['owner', true, true],
  ] as const)('the %s role reads shared trash; restore=%s, empty=%s', async (role, canRestore, canEmpty) => {
    const service = api(role);
    // A shared vault appears only in the include=shared listing.
    vi.mocked(service.listVaults).mockImplementation(async (options?: { includeShared: boolean }) => ({
      vaults: options?.includeShared === true || role === 'owner'
        ? [{ id: VAULT_ID, name: 'Notes', role, ownerName: 'Owner' }] : [],
    }));
    const modal = new TrashModal({} as App, service, VAULT_ID, vi.fn(async () => true));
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

describe('sync settings details', () => {
  it('shows storage, attachment counts, not-synced reasons, note failures and the first-run summary', async () => {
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
      files: {
        ...emptyFilesStatus(),
        transfer: { path: 'active.bin', doneBytes: 1, totalBytes: 2, direction: 'down' },
        queued: 2,
        placeholders: Array.from({ length: 5 }, (_, index) => ({
          nodeId: String(index).repeat(32),
          path: `Media/file-${index}.bin`,
          size: 25,
          versionId: 'b'.repeat(32),
          sha256: 'a'.repeat(64),
        })),
        tooLarge: ['huge.bin'],
        storage: { usedBytes: 2.1 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 },
        quotaBlocked: { path: 'waiting.bin', owner: 'you' },
      },
      filesSummary: '2 attachments matched, 1 queued, 0 kept beside',
    };
    const fixture = syncHost({
        kind: 'bound',
        binding: {
          serviceUrl: 'https://knowledge.example.test', vaultId: VAULT_ID,
          vaultName: 'Personal notes', userId: 'user', boundAt: 1,
        },
        status,
      });
    vi.mocked(fixture.host.getNotSyncedFiles).mockResolvedValue([
      { path: 'bad?.md', reason: 'The server rejected this file name' },
      { path: 'huge.bin', reason: 'Too large to sync' },
    ]);
    const rows = renderSyncRows(fixture.host);
    await flush();

    const byName = (name: string) => rows.find((row) => row.nameEl.text === name)!;
    expect(byName('Storage').descEl.textContent).toContain('2.1 GB of 10 GB used');
    expect(byName('Storage').descEl.textContent).toContain('waiting.bin');
    expect(byName('Attachments').descEl.textContent).toContain('3 transferring · 5 not downloaded');
    expect(byName('Attachments').descEl.textContent)
      .toContain('2 attachments matched, 1 queued, 0 kept beside');
    expect(byName('Not synced').descEl.textContent)
      .toContain('bad?.md The server rejected this file name');
    expect(byName('Not synced').descEl.textContent).toContain('huge.bin Too large to sync');
    expect(byName('Notes needing attention').descEl.textContent)
      .toContain('Broken.md Persistence: IndexedDB unavailable');
  });

  it('shows an unavailable message when the not-synced inventory rejects', async () => {
    const fixture = syncHost(boundState(syncStatus({})));
    vi.mocked(fixture.host.getNotSyncedFiles).mockRejectedValue(new Error('inventory failed'));
    const rows = renderSyncRows(fixture.host);
    await flush();

    expect(rows.find((row) => row.nameEl.text === 'Not synced')?.descEl.textContent)
      .toContain('The not-synced file list is unavailable.');
  });

  it('the settings Download all control reports failure and re-enables itself', async () => {
    (Notice as unknown as { messages: string[] }).messages.length = 0;
    const failure = async () => { throw new Error('private path'); };
    const fixture = syncHost(boundState(syncStatus({
      placeholders: [{
        nodeId: NODE_ID, path: 'private.bin', size: 25,
        versionId: 'b'.repeat(32), sha256: 'a'.repeat(64),
      }],
    })));
    fixture.host.downloadAllFiles = vi.fn(failure);
    const row = renderSyncRows(fixture.host).find((setting) => setting.nameEl.text === 'Attachments')!;
    const button = row.controls[0] as unknown as { disabled: boolean; handler: () => Promise<void> };

    await expect(button.handler()).resolves.toBeUndefined();

    expect(button.disabled).toBe(false);
    expect((Notice as unknown as { messages: string[] }).messages.at(-1))
      .toBe('The attachments could not be downloaded. Try again from settings.');
  });

  it('downloads all not-downloaded attachments from settings', async () => {
    const downloadAllFiles = vi.fn(async () => undefined);
    const fixture = syncHost(boundState(syncStatus({
      placeholders: [{
        nodeId: NODE_ID, path: 'Media/photo.png', size: 25 * 1024 * 1024,
        versionId: 'b'.repeat(32), sha256: 'a'.repeat(64),
      }],
    })));
    fixture.host.downloadAllFiles = downloadAllFiles;
    const row = renderSyncRows(fixture.host).find((setting) => setting.nameEl.text === 'Attachments')!;
    const button = row.controls[0] as unknown as { label: string; handler: () => Promise<void> };

    expect(button.label).toBe('Download all');
    await button.handler();

    expect(downloadAllFiles).toHaveBeenCalledOnce();
  });

  it('keeps detail rows hidden until sync is bound and reads state again when rendering updates', () => {
    const fixture = syncHost({ kind: 'unbound' });
    const rows = renderSyncRows(fixture.host);
    for (const row of rows.slice(1).filter((setting) => setting.nameEl.text !== 'Invitations')) {
      expect(row.settingEl.cls).toContain('akashic-hidden');
    }
    expect(rows.find((row) => row.nameEl.text === 'Invitations')?.settingEl.cls)
      .not.toContain('akashic-hidden');

    fixture.setState(boundState(syncStatus({ storage: { usedBytes: 1, quotaBytes: 2 } })));

    for (const row of rows.slice(1)) expect(row.settingEl.cls).not.toContain('akashic-hidden');
    expect(rows.find((row) => row.nameEl.text === 'Storage')?.descEl.textContent).toContain('1 B of 2 B used');
  });
});

function emptyFilesStatus(): EngineFilesStatus {
  return {
    transfer: null,
    queued: 0,
    placeholders: [],
    incoming: [],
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

function boundState(status: SyncStatus): SyncSectionState {
  return {
    kind: 'bound',
    binding: {
      serviceUrl: 'https://knowledge.example.test', vaultId: VAULT_ID,
      vaultName: 'Personal notes', userId: 'user', boundAt: 1,
    },
    status,
  };
}
