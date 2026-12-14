import { Notice, TFile, TFolder, Vault } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MoveBackReceipts } from '../src/sync/changeRouter';
import { SyncEngine } from '../src/sync/engine';
import { PlacementIndex } from '../src/sync/placements';
import type { RootRecord } from '../src/sync/registry';
import {
  addAkashicFileMenu,
  type AkashicMenuHost,
  type MenuRootContext,
} from '../src/ui/menus';
import { flush } from './helpers';

const ROOT = 'a'.repeat(32);
const OTHER_ROOT = 'b'.repeat(32);

class TestMenuItem {
  title = '';
  icon = '';
  checked = false;
  disabled = false;
  callback: (() => unknown) | null = null;
  setTitle(value: string): this { this.title = value; return this; }
  setIcon(value: string): this { this.icon = value; return this; }
  setChecked(value: boolean): this { this.checked = value; return this; }
  setDisabled(value: boolean): this { this.disabled = value; return this; }
  onClick(callback: () => unknown): this { this.callback = callback; return this; }
}

class TestMenu {
  items: TestMenuItem[] = [];
  addItem(build: (item: TestMenuItem) => unknown): this {
    const item = new TestMenuItem();
    this.items.push(item);
    build(item);
    return this;
  }
  addSeparator(): this { return this; }
  titles(): string[] { return this.items.map(({ title }) => title); }
  click(title: string): void {
    const item = this.items.find((candidate) => candidate.title === title);
    if (item === undefined) throw new Error(`Missing menu item: ${title}`);
    item.callback?.();
  }
}

function host(context: MenuRootContext | null): AkashicMenuHost {
  return {
    generation: () => 3,
    canMakeAkashic: () => true,
    localItemFor: () => null,
    rootForPath: () => context,
    nodeIdForPath: vi.fn(async () => 'b'.repeat(32)),
    resolvedMode: vi.fn(async () => 'notes-downloaded' as const),
    makeAkashic: vi.fn(async () => ({ rootId: ROOT, generation: 3 })),
    applyModeChange: vi.fn(async () => undefined),
    stopSyncing: vi.fn(async () => undefined),
    makeLocal: vi.fn(async () => undefined),
    includeLocal: vi.fn(async () => undefined),
    shareNodeId: () => 'b'.repeat(32),
    share: vi.fn(),
    history: vi.fn(),
    showTransfers: vi.fn(),
  };
}

function context(path: string, role: MenuRootContext['role'] = 'owner'): MenuRootContext {
  return { rootId: ROOT, rootPath: 'Physics', path, rel: path === 'Physics' ? '' : path.slice(8), role, generation: 3 };
}

function folder(path: string): TFolder {
  const Folder = TFolder as unknown as new (vault: Vault, path: string) => TFolder;
  return new Folder(new Vault(), path);
}

function file(path: string): TFile {
  const File = TFile as unknown as new (vault: Vault, path: string, mtime: number, size: number) => TFile;
  return new File(new Vault(), path, 1, 0);
}

afterEach(() => {
  (Notice as unknown as { messages: string[] }).messages.length = 0;
});

describe('Akashic context menus', () => {
  it('menu items per item kind', async () => {
    const localMenu = new TestMenu();
    const localHost = host(null);
    addAkashicFileMenu(localMenu as never, folder('Daily'), localHost);
    expect(localMenu.titles()).toEqual(['Make it an Akashic folder', 'Share…']);

    const rootMenu = new TestMenu();
    const rootHost = host(context('Physics'));
    addAkashicFileMenu(rootMenu as never, folder('Physics'), rootHost);
    expect(rootMenu.titles()).toEqual([
      'Share…',
      'Notes downloaded, files on open',
      'Available offline',
      'Version history',
      'Show transfers',
      'Stop syncing',
    ]);
    await flush();
    expect(rootHost.resolvedMode).toHaveBeenCalledExactlyOnceWith(ROOT, '', 3);
    expect(rootMenu.items.find(({ title }) => title === 'Notes downloaded, files on open')?.checked).toBe(true);

    const insideMenu = new TestMenu();
    const insideHost = host(context('Physics/Labs'));
    addAkashicFileMenu(insideMenu as never, folder('Physics/Labs'), insideHost);
    expect(insideMenu.titles()).toEqual([
      'Share…',
      'Notes downloaded, files on open',
      'Available offline',
      'Version history',
      'Show transfers',
      'Make local',
    ]);
    insideMenu.click('Available offline');
    insideMenu.click('Version history');
    await flush();
    expect(insideHost.applyModeChange).toHaveBeenCalledExactlyOnceWith(
      ROOT, 'b'.repeat(32), 'available-offline', 3,
    );
    expect(insideHost.history).toHaveBeenCalledExactlyOnceWith(
      ROOT, 'b'.repeat(32), 'note', 3,
    );

    const viewerMenu = new TestMenu();
    addAkashicFileMenu(viewerMenu as never, folder('Physics/Read only'), host(context('Physics/Read only', 'viewer')));
    expect(viewerMenu.titles()).not.toContain('Make local');
    expect(viewerMenu.titles()).not.toContain('Share…');

    const editorMenu = new TestMenu();
    addAkashicFileMenu(editorMenu as never, folder('Physics/Editable'), host(context('Physics/Editable', 'editor')));
    expect(editorMenu.titles()).not.toContain('Share…');
  });

  it('a made-local item offers Make it Akashic again', () => {
    const menu = new TestMenu();
    const menuHost = host(null);
    menuHost.localItemFor = () => ({ rootId: ROOT, rel: 'Private', role: 'editor', generation: 3 });

    addAkashicFileMenu(menu as never, folder('Physics/Private'), menuHost);

    expect(menu.titles()).toEqual(['Make it an Akashic folder']);
    expect(menu.items[0]?.icon).toBe('cloud');
    menu.click('Make it an Akashic folder');
    expect(menuHost.includeLocal).toHaveBeenCalledExactlyOnceWith(ROOT, 'Private', 3);
  });

  it('a made-local file is labelled as a file', () => {
    const menu = new TestMenu();
    const menuHost = host(null);
    menuHost.localItemFor = () => ({ rootId: ROOT, rel: 'Private.md', role: 'owner', generation: 3 });

    addAkashicFileMenu(menu as never, file('Physics/Private.md'), menuHost);

    expect(menu.titles()).toEqual(['Make it an Akashic file']);
  });

  it('local files outside roots say file', () => {
    const menu = new TestMenu();

    addAkashicFileMenu(menu as never, file('Daily.md'), host(null));

    expect(menu.titles()).toEqual(['Make it an Akashic file', 'Share…']);
  });

  it('a viewer gets no include entry', () => {
    const menu = new TestMenu();
    const menuHost = host(null);
    menuHost.localItemFor = () => ({ rootId: ROOT, rel: 'Private', role: 'viewer', generation: 3 });

    addAkashicFileMenu(menu as never, folder('Physics/Private'), menuHost);

    expect(menu.titles()).toEqual([]);
  });

  it('stale include click does nothing', () => {
    let generation = 3;
    const menu = new TestMenu();
    const menuHost = host(null);
    menuHost.generation = () => generation;
    menuHost.localItemFor = () => ({ rootId: ROOT, rel: 'Private', role: 'editor', generation });
    addAkashicFileMenu(menu as never, folder('Physics/Private'), menuHost);

    generation = 4;
    menu.click('Make it an Akashic folder');

    expect(menuHost.includeLocal).not.toHaveBeenCalled();
  });

  it('rechecks the live role after the menu opens', () => {
    let live = context('Physics/Labs', 'editor');
    const menuHost = host(live);
    menuHost.rootForPath = () => live;
    const menu = new TestMenu();
    addAkashicFileMenu(menu as never, folder('Physics/Labs'), menuHost);
    expect(menu.titles()).toContain('Make local');

    live = context('Physics/Labs', 'viewer');
    menu.click('Make local');

    expect(menuHost.makeLocal).not.toHaveBeenCalled();
  });

  it('Share targets the clicked item under its display name', () => {
    const cases = [
      [file('Physics/Lecture 2.md'), 'Lecture 2', 'file', 'Lecture 2.md'],
      [file('Physics/photo.png'), 'photo.png', 'file', 'photo.png'],
      [folder('Physics/Labs'), 'Labs', 'folder', 'Labs'],
    ] as const;
    for (const [item, name, kind, rel] of cases) {
      const menuHost = host(context(item.path));
      const menu = new TestMenu();
      addAkashicFileMenu(menu as never, item, menuHost);
      menu.click('Share…');
      expect(menuHost.share).toHaveBeenCalledExactlyOnceWith({ rootId: ROOT, rel, name, kind }, 3);
    }
  });

  it('a mounted top offers neither Stop syncing nor Make local', () => {
    const mounted = { ...context('Physics/Labs'), rel: '', rootPath: 'Physics/Labs', mounted: true };
    const menu = new TestMenu();
    addAkashicFileMenu(menu as never, folder('Physics/Labs'), host(mounted));
    expect(menu.titles()).toEqual([
      'Share…', 'Notes downloaded, files on open', 'Available offline', 'Version history', 'Show transfers',
    ]);
    const inside = new TestMenu();
    addAkashicFileMenu(inside as never, file('Physics/Labs/a.md'), host({ ...mounted, rel: 'a.md', path: 'Physics/Labs/a.md' }));
    expect(inside.titles()).toContain('Make local');
  });

  it('viewers and editors see no Share', () => {
    for (const role of ['viewer', 'editor'] as const) {
      const menu = new TestMenu();
      addAkashicFileMenu(menu as never, file('Physics/Lecture 2.md'), host(context('Physics/Lecture 2.md', role)));
      expect(menu.titles()).not.toContain('Share…');
    }
  });

  it('rechecks sharing permission after the menu opens', () => {
    let live = context('Physics/Labs', 'owner');
    const menuHost = host(live);
    menuHost.rootForPath = () => live;
    const menu = new TestMenu();
    addAkashicFileMenu(menu as never, folder('Physics/Labs'), menuHost);
    expect(menu.titles()).toContain('Share…');

    live = context('Physics/Labs', 'editor');
    menu.click('Share…');

    expect(menuHost.share).not.toHaveBeenCalled();
  });

  it('local Share makes the item Akashic before opening sharing', async () => {
    const menu = new TestMenu();
    const menuHost = host(null);
    const daily = await new Vault().createFolder('Daily');
    addAkashicFileMenu(menu as never, daily, menuHost);

    menu.click('Share…');
    await flush();

    expect(menuHost.makeAkashic).toHaveBeenCalledExactlyOnceWith('Daily', 'folder', 3);
    expect(menuHost.share).toHaveBeenCalledExactlyOnceWith(
      { rootId: ROOT, rel: '', name: 'Daily', kind: 'folder' }, 3,
    );
  });

  it('local Share ignores a replacement at the original path', async () => {
    const vault = new Vault();
    const daily = await vault.create('Daily.md', '');
    const menu = new TestMenu();
    const menuHost = host(null);
    addAkashicFileMenu(menu as never, daily, menuHost);
    await vault.delete(daily);
    await vault.create('Daily.md', '');
    menu.click('Share…');
    await flush();
    expect(menuHost.makeAkashic).not.toHaveBeenCalled();
    expect(menuHost.share).not.toHaveBeenCalled();
  });

  it('always-local and Make-local items do not get root actions', () => {
    const menu = new TestMenu();
    const menuHost = host(null);
    menuHost.canMakeAkashic = () => false;

    addAkashicFileMenu(menu as never, folder('Shared with me'), menuHost);

    expect(menu.titles()).toEqual([]);
  });

  it('one notice for a move-back', async () => {
    const record: RootRecord = {
      rootId: ROOT,
      name: 'Physics',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Alex',
      storeName: `test:${ROOT}`,
      path: 'Physics',
      state: 'active',
    };
    const rename = vi.fn(async () => undefined);
    const engine = Object.create(SyncEngine.prototype) as SyncEngine;
    Object.assign(engine as unknown as Record<string, unknown>, {
      index: new PlacementIndex([record], new Map(), '.obsidian'),
      livePlacements: { refresh: async () => undefined },
      receipts: new MoveBackReceipts(),
      adapter: { rename },
      held: new Map(),
      adoptingRoots: new Set(),
      records: new Map([[ROOT, record]]),
      rootActions: null,
    });

    await (engine as unknown as {
      routeVaultChange(change: unknown): Promise<void>;
    }).routeVaultChange({
      type: 'rename', oldPath: 'Physics/Lecture.md', path: 'Local/Lecture.md', kind: 'file',
    });

    expect(rename).toHaveBeenCalledExactlyOnceWith('Local/Lecture.md', 'Physics/Lecture.md');
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Moved ‘Lecture.md’ back to ‘Physics’.',
    ]);
  });

  it('one notice when a move between Akashic roots is moved back', async () => {
    const sourceRecord: RootRecord = {
      rootId: ROOT,
      name: 'Physics',
      kind: 'folder',
      role: 'owner',
      ownerName: 'Alex',
      storeName: `test:${ROOT}`,
      path: 'Physics',
      state: 'active',
    };
    const destinationRecord: RootRecord = {
      ...sourceRecord,
      rootId: OTHER_ROOT,
      name: 'Research',
      storeName: `test:${OTHER_ROOT}`,
      path: 'Research',
    };
    const rename = vi.fn(async () => undefined);
    const engine = Object.create(SyncEngine.prototype) as SyncEngine;
    Object.assign(engine as unknown as Record<string, unknown>, {
      index: new PlacementIndex([sourceRecord, destinationRecord], new Map(), '.obsidian'),
      livePlacements: { refresh: async () => undefined },
      receipts: new MoveBackReceipts(),
      adapter: { rename },
      held: new Map(),
      adoptingRoots: new Set(),
      records: new Map([
        [ROOT, sourceRecord],
        [OTHER_ROOT, destinationRecord],
      ]),
      rootActions: null,
    });

    await (engine as unknown as {
      routeVaultChange(change: unknown): Promise<void>;
    }).routeVaultChange({
      type: 'rename', oldPath: 'Physics/Lecture.md', path: 'Research/Lecture.md', kind: 'file',
    });

    expect(rename).toHaveBeenCalledExactlyOnceWith('Research/Lecture.md', 'Physics/Lecture.md');
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'Moved ‘Lecture.md’ back to ‘Physics’.',
    ]);
  });
});
