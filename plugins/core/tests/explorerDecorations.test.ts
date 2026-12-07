// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import {
  ExplorerDecorations,
  type ExplorerSyncSource,
} from '../src/ui/explorerDecorations';
import { SyncEngine, type SyncStatus } from '../src/sync/engine';
import { PlacementIndex } from '../src/sync/placements';
import { RootRuntime } from '../src/sync/rootRuntime';

function row(path: string): HTMLElement {
  const value = document.createElement('div');
  value.className = 'tree-item-self nav-file-title';
  value.dataset.path = path;
  return value;
}

function explorer(...rows: HTMLElement[]): HTMLElement {
  const value = document.createElement('div');
  value.className = 'nav-files-container';
  value.append(...rows);
  document.body.replaceChildren(value);
  return value;
}

function source(
  badges: Map<string, ReturnType<SyncEngine['badgeFor']>>,
  downloadFile = vi.fn(async () => undefined),
): ExplorerSyncSource & { emitStatus(): void; emitNodes(): void; downloadFile: typeof downloadFile } {
  let statusListener: () => void = () => undefined;
  let nodeListener: () => void = () => undefined;
  return {
    badgeFor: (path) => badges.get(path) ?? null,
    nodeIdForPath: async (path) => `node:${path}`,
    downloadFile,
    subscribe: (listener) => {
      statusListener = listener;
      return () => { statusListener = () => undefined; };
    },
    subscribeNodes: (listener) => {
      nodeListener = listener;
      return () => { nodeListener = () => undefined; };
    },
    emitStatus: () => statusListener(),
    emitNodes: () => nodeListener(),
  };
}

describe('ExplorerDecorations', () => {
  it.each([
    ['not-downloaded', 'download', 'Not downloaded'],
    ['transferring', 'loader-circle', 'Downloading — 42%'],
    ['arriving', 'cloud-upload', 'Uploading from Android phone — 40%'],
    ['waiting-for-storage', 'clock-3', 'Waiting for storage'],
    ['too-large', 'file-warning', 'Too large to sync'],
    ['not-synced', 'cloud-off', 'Not synced'],
    ['needs-attention', 'circle-alert', 'Needs attention — Document access was revoked'],
  ] as const)('renders one accessible %s badge', (badge, icon, label) => {
    const fileRow = row(`${badge}.bin`);
    explorer(fileRow);
    const badges = new Map([[fileRow.dataset.path!, {
      badge,
      detail: label,
      ...(badge === 'transferring' ? { progress: 0.42 } : {}),
    }]]);
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    decorations.setEngine(source(badges));

    const decoration = fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge');
    expect(decoration?.dataset.icon).toBe(icon);
    expect(decoration?.getAttribute('aria-label')).toBe(label);
    expect(fileRow.querySelectorAll('.akashic-file-sync-badge')).toHaveLength(1);
    decorations.stop();
  });

  it('downloads when the not-downloaded icon is tapped without opening the row', async () => {
    const fileRow = row('manual.pdf');
    explorer(fileRow);
    const badges = new Map([['manual.pdf', {
      badge: 'not-downloaded' as const,
      detail: 'Not downloaded',
    }]]);
    const engine = source(badges);
    const rowClick = vi.fn();
    fileRow.addEventListener('click', rowClick);
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    decorations.setEngine(engine);

    fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge')?.click();
    await vi.waitFor(() => expect(engine.downloadFile).toHaveBeenCalledOnce());

    expect(engine.downloadFile).toHaveBeenCalledExactlyOnceWith('node:manual.pdf');
    expect(rowClick).not.toHaveBeenCalled();
    decorations.stop();
  });

  it('rebinds a reused row to its current path when the badge state is unchanged', async () => {
    const fileRow = row('before.pdf');
    explorer(fileRow);
    const notDownloaded = { badge: 'not-downloaded' as const, detail: 'Not downloaded' };
    const engine = source(new Map([
      ['before.pdf', notDownloaded],
      ['after.pdf', notDownloaded],
    ]));
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    decorations.setEngine(engine);
    const previous = fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge');

    fileRow.dataset.path = 'after.pdf';

    await vi.waitFor(() => {
      const current = fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge');
      expect(current).not.toBe(previous);
      expect(current?.dataset.path).toBe('after.pdf');
    });
    fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge')?.click();
    await vi.waitFor(() => expect(engine.downloadFile).toHaveBeenCalledOnce());
    expect(engine.downloadFile).toHaveBeenCalledExactlyOnceWith('node:after.pdf');
    decorations.stop();
  });

  it('follows a rename, clears a finished state, and reacts to both engine signals', () => {
    const fileRow = row('before.pdf');
    explorer(fileRow);
    const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>([
      ['before.pdf', { badge: 'not-downloaded', detail: 'Not downloaded' }],
    ]);
    const engine = source(badges);
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    decorations.setEngine(engine);
    expect(fileRow.querySelector('.akashic-file-sync-badge')).not.toBeNull();

    badges.delete('before.pdf');
    badges.set('after.pdf', { badge: 'too-large', detail: 'Too large to sync' });
    fileRow.dataset.path = 'after.pdf';
    engine.emitNodes();
    expect(fileRow.querySelector<HTMLElement>('.akashic-file-sync-badge')?.dataset.icon)
      .toBe('file-warning');

    badges.clear();
    engine.emitStatus();
    expect(fileRow.querySelector('.akashic-file-sync-badge')).toBeNull();
    decorations.stop();
  });

  it('decorates a row added by an explorer re-render', async () => {
    const container = explorer();
    const badges = new Map<string, ReturnType<SyncEngine['badgeFor']>>([
      ['late.pdf', { badge: 'not-downloaded', detail: 'Not downloaded' }],
    ]);
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    decorations.setEngine(source(badges));

    const lateRow = row('late.pdf');
    container.append(lateRow);

    await vi.waitFor(() => {
      expect(lateRow.querySelector('.akashic-file-sync-badge')).not.toBeNull();
    });
    decorations.stop();
  });

  it('does nothing when the explorer markup is absent', () => {
    document.body.replaceChildren(document.createElement('main'));
    const decorations = new ExplorerDecorations(document);
    decorations.start();
    expect(() => decorations.setEngine(source(new Map()))).not.toThrow();
    expect(() => decorations.refresh()).not.toThrow();
    decorations.stop();
  });
});

describe('SyncEngine.badgeFor', () => {
  it('maps each per-path status and normalizes transfer progress', () => {
    const status: SyncStatus = {
      state: 'error',
      queued: 1,
      notSynced: ['invalid?.pdf', 'huge.pdf'],
      pendingDocumentUpdates: 0,
      documentFailures: [{
        nodeId: '1'.repeat(32), path: 'Note.md', kind: 'revoked', error: 'Document access was revoked',
      }],
      files: {
        transfer: { path: 'moving.pdf', doneBytes: 42, totalBytes: 100, direction: 'down' },
        queued: 1,
        incoming: [],
        placeholders: [{
          nodeId: '2'.repeat(32), path: 'manual.pdf', size: 10,
          versionId: '3'.repeat(32), sha256: 'a'.repeat(64),
        }],
        tooLarge: ['huge.pdf'],
        storage: null,
        quotaBlocked: { nodeId: '4'.repeat(32), path: 'waiting.pdf', owner: 'you' },
        maxFileBytes: 100,
      },
      filesSummary: null,
    };
    const runtime = Object.create(RootRuntime.prototype) as RootRuntime;
    Object.assign(runtime as unknown as { status: SyncStatus; incomingProgress: Map<string, never>;
      clock: { now(): number }; tree: null }, {
      status, incomingProgress: new Map(), clock: { now: () => 0 }, tree: null,
    });
    const rootId = 'f'.repeat(32);
    const engine = Object.create(SyncEngine.prototype) as SyncEngine;
    const record = { rootId, name: 'Migrated', kind: 'folder' as const, role: 'owner' as const, ownerName: '',
      storeName: 'legacy', path: '', state: 'active' as const };
    Object.assign(engine as unknown as { index: PlacementIndex;
      held: Map<string, { record: typeof record; runtime: RootRuntime }> }, {
      index: new PlacementIndex([record], new Map(), '.obsidian'),
      held: new Map([[rootId, { record, runtime }]]),
    });

    expect(engine.badgeFor('manual.pdf')).toEqual({ badge: 'not-downloaded', detail: 'Not downloaded' });
    expect(engine.badgeFor('moving.pdf')).toEqual({
      badge: 'transferring', detail: 'Downloading — 42%', progress: 0.42,
    });
    expect(engine.badgeFor('waiting.pdf')).toEqual({
      badge: 'waiting-for-storage', detail: 'Waiting for storage',
    });
    expect(engine.badgeFor('huge.pdf')).toEqual({ badge: 'too-large', detail: 'Too large to sync' });
    expect(engine.badgeFor('invalid?.pdf')).toEqual({ badge: 'not-synced', detail: 'Not synced' });
    expect(engine.badgeFor('Note.md')).toEqual({
      badge: 'needs-attention', detail: 'Needs attention — Document access was revoked',
    });
    expect(engine.badgeFor('plain.pdf')).toBeNull();
  });
});
