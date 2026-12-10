import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';

import { HistoryModal, type HistoryApi } from '../src/ui/HistoryModal';
import { deferred, flush } from './helpers';
import { FakeEl } from './stubs/obsidian';

const NODE_ID = '2'.repeat(32);
const VERSION_ID = '3'.repeat(32);
const ROOT_ID = '1'.repeat(32);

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
        mount: null,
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

  it('sorts newest first and restores only after the exact confirmation', async () => {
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
          id: '5'.repeat(32),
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
    const api = noteApi();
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

  it('drops a version list response after its captured root generation changes', async () => {
    const response = deferred<Awaited<ReturnType<HistoryApi['listVersions']>>>();
    const api: HistoryApi = {
      listVersions: vi.fn(() => response.promise),
      getVersion: vi.fn(async () => ({ text: '' })),
      restoreVersion: vi.fn(async () => ({ restored: true as const })),
    };
    let generation = 8;
    const modal = new HistoryModal(
      {} as App,
      api,
      NODE_ID,
      undefined,
      () => true,
      'note',
      () => true,
      { rootId: ROOT_ID, generation },
      (context) => context.rootId === ROOT_ID && context.generation === generation,
    );
    modal.open();

    generation++;
    response.resolve({ versions: [{
      id: VERSION_ID,
      created_at: '2026-12-03T03:00:00Z',
      reason: 'idle',
      size: 5,
      author_display_name: 'Old account',
    }] });
    await flush();

    const content = modal.contentEl as unknown as FakeEl;
    expect(api.listVersions).toHaveBeenCalledExactlyOnceWith(NODE_ID);
    expect(content.settings).toHaveLength(0);
    expect(content.textContent).not.toContain('Old account');
  });

  it('lets a viewer read note versions without a restore action', async () => {
    const api = noteApi();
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

  it('refuses a version restore when the role drops to viewer after the dialog opened', async () => {
    const api = noteApi();
    let editor = true;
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

function noteApi(): HistoryApi {
  return {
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
}
