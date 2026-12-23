import { TFile, TFolder, type Menu, type MenuItem, type TAbstractFile } from 'obsidian';

import { canShare } from '../sync/companions';
import type { DownloadMode } from '../sync/registry';
import type { ShareTarget } from '../sync/rootActions';
import type { RootKind, RootRole } from '../sync/rootsContract';
import { roleRank } from './presenceProjection';

export interface MenuRootContext {
  rootId: string;
  rootPath: string;
  path: string;
  rel: string;
  role: RootRole;
  leadRootId?: string | null;
  generation: number;
  /** The root hangs off a parent root at this path (a split-off nested root). */
  mounted?: boolean;
}

export interface CreatedRootContext {
  rootId: string;
  generation: number;
}

export interface AkashicMenuHost {
  generation(): number;
  canMakeAkashic(path: string, kind: RootKind): boolean;
  localItemFor(path: string): { rootId: string; rel: string; role: RootRole; generation: number } | null;
  rootForPath(path: string): MenuRootContext | null;
  nodeIdForPath(path: string): Promise<string | null>;
  resolvedMode(rootId: string, folderNodeId: string, generation: number): Promise<DownloadMode>;
  makeAkashic(path: string, kind: RootKind, generation: number): Promise<CreatedRootContext | null>;
  applyModeChange(rootId: string, folderNodeId: string, mode: DownloadMode, generation: number): Promise<void>;
  stopSyncing(rootId: string, generation: number): Promise<void>;
  makeLocal(rootId: string, rel: string, generation: number): Promise<void>;
  includeLocal(rootId: string, rel: string, generation: number): Promise<void>;
  shareNodeId(file: TAbstractFile, target: ShareTarget): string | null;
  share(target: ShareTarget, generation: number): void;
  history(rootId: string, nodeId: string, mode: 'note' | 'file', generation: number): void;
  showTransfers(): void;
}

/** Adds only Task 11 entries; Obsidian's native menu entries remain untouched. */
export function addAkashicFileMenu(
  menu: Menu,
  file: TAbstractFile,
  host: AkashicMenuHost,
): void {
  const context = host.rootForPath(file.path);
  if (context === null) {
    addLocalItems(menu, file, host);
    return;
  }
  addRootItems(menu, file, context, host);
}

function addLocalItems(menu: Menu, file: TAbstractFile, host: AkashicMenuHost): void {
  const generation = host.generation();
  const kind: RootKind = file instanceof TFolder ? 'folder' : 'file';
  const local = host.localItemFor(file.path);
  if (local !== null) {
    if (local.generation !== generation || roleRank(local.role) < 1) return;
    addSeparator(menu);
    menu.addItem((item) => item
      .setTitle(`Make it an Akashic ${kind}`)
      .setIcon('cloud')
      .onClick(() => {
        const live = host.generation() === generation ? host.localItemFor(file.path) : null;
        if (
          live !== null && live.generation === generation
          && live.rootId === local.rootId && live.rel === local.rel && roleRank(live.role) >= 1
        ) {
          void host.includeLocal(local.rootId, local.rel, generation).catch(() => undefined);
        }
      }));
    return;
  }
  if (!host.canMakeAkashic(file.path, kind)) return;
  addSeparator(menu);
  menu.addItem((item) => item
    .setTitle(`Make it an Akashic ${kind}`)
    .setIcon('cloud')
    .onClick(() => { void host.makeAkashic(file.path, kind, generation).catch(() => undefined); }));
  menu.addItem((item) => item
    .setTitle('Share…')
    .setIcon('share')
    .onClick(() => {
      const path = file.path;
      if (file.vault.getAbstractFileByPath(path) !== file) return;
      void host.makeAkashic(path, kind, generation).then((created) => {
        if (created !== null && created.generation === host.generation() && file.vault.getAbstractFileByPath(path) === file) {
          host.share(
            { rootId: created.rootId, rel: '', name: shareName(file), kind },
            created.generation,
          );
        }
      }).catch(() => undefined);
    }));
}

function addRootItems(
  menu: Menu,
  file: TAbstractFile,
  context: MenuRootContext,
  host: AkashicMenuHost,
): void {
  const rootTop = context.rel === '';
  const folderMode = file instanceof TFolder || rootTop;
  addSeparator(menu);
  if (canShare(context)) {
    const nodeId = host.shareNodeId(file, shareTarget(file, context));
    menu.addItem((item) => item
      .setTitle('Share…')
      .setIcon('share')
      .onClick(() => {
        const live = current(host, context, file.path);
        if (!nodeId || !live || !canShare(live)) return;
        const target = shareTarget(file, live);
        if (host.shareNodeId(file, target) === nodeId) host.share(target, live.generation);
      }));
  }

  if (folderMode) {
    let notes: MenuItem | null = null;
    let offline: MenuItem | null = null;
    menu.addItem((item) => {
      notes = modeItem(
        item,
        'Notes downloaded, files on open',
        'notes-downloaded',
        file,
        context,
        host,
      );
      return notes;
    });
    menu.addItem((item) => {
      offline = modeItem(
        item,
        'Available offline',
        'available-offline',
        file,
        context,
        host,
      );
      return offline;
    });
    void markResolvedMode(notes, offline, file.path, context, host);
  }

  addSeparator(menu);
  menu.addItem((item) => item
    .setTitle('Version history')
    .setIcon('history')
    .onClick(() => {
      void resolveNode(file.path, context, host).then((nodeId) => {
        if (nodeId !== null) host.history(
          context.rootId,
          nodeId,
          file instanceof TFolder || file.name.toLocaleLowerCase().endsWith('.md') ? 'note' : 'file',
          context.generation,
        );
      });
    }));
  menu.addItem((item) => item
    .setTitle('Show transfers')
    .setIcon('arrow-up-down')
    .onClick(() => {
      if (current(host, context)) host.showTransfers();
    }));

  if (rootTop && context.mounted === true) return;
  addSeparator(menu);
  if (rootTop) {
    menu.addItem((item) => item
      .setTitle('Stop syncing')
      .setIcon('cloud-off')
      .onClick(() => {
        if (current(host, context)) {
          void host.stopSyncing(context.rootId, context.generation).catch(() => undefined);
        }
      }));
  } else if (roleRank(context.role) >= 1) {
    menu.addItem((item) => item
      .setTitle('Make local')
      .setIcon('unlink')
      .onClick(() => {
        const live = current(host, context);
        if (live !== null && roleRank(live.role) >= 1) {
          void host.makeLocal(context.rootId, context.rel, context.generation).catch(() => undefined);
        }
      }));
  }
}

function shareTarget(file: TAbstractFile, { rootId, rel }: MenuRootContext): ShareTarget {
  return { rootId, rel, name: shareName(file), kind: file instanceof TFolder ? 'folder' : 'file' };
}

/** The item's name as the Share title shows it: a note without `.md`, anything else as it is. */
function shareName(file: TAbstractFile): string {
  return file instanceof TFile && file.extension.toLocaleLowerCase() === 'md' ? file.basename : file.name;
}

function modeItem(
  item: MenuItem,
  title: string,
  mode: DownloadMode,
  file: TAbstractFile,
  context: MenuRootContext,
  host: AkashicMenuHost,
): MenuItem {
  return item.setTitle(title).setIcon(mode === 'available-offline' ? 'hard-drive-download' : 'file-down')
    .onClick(() => {
      void resolveFolderNode(file.path, context, host).then((nodeId) => {
        if (nodeId !== null) {
          void host.applyModeChange(context.rootId, nodeId, mode, context.generation).catch(() => undefined);
        }
      });
    });
}

async function markResolvedMode(
  notes: MenuItem | null,
  offline: MenuItem | null,
  path: string,
  context: MenuRootContext,
  host: AkashicMenuHost,
): Promise<void> {
  const nodeId = await resolveFolderNode(path, context, host);
  if (nodeId === null) return;
  const mode = await host.resolvedMode(context.rootId, nodeId, context.generation).catch(() => null);
  if (mode === null || current(host, context) === null) return;
  notes?.setChecked(mode === 'notes-downloaded');
  offline?.setChecked(mode === 'available-offline');
}

async function resolveFolderNode(
  path: string,
  context: MenuRootContext,
  host: AkashicMenuHost,
): Promise<string | null> {
  if (context.rel === '') return current(host, context) === null ? null : '';
  return resolveNode(path, context, host);
}

async function resolveNode(
  path: string,
  context: MenuRootContext,
  host: AkashicMenuHost,
): Promise<string | null> {
  const nodeId = await host.nodeIdForPath(path).catch(() => null);
  return nodeId !== null && current(host, context) !== null ? nodeId : null;
}

function current(host: AkashicMenuHost, context: MenuRootContext, path = context.path): MenuRootContext | null {
  if (host.generation() !== context.generation) return null;
  const currentContext = host.rootForPath(path);
  return currentContext !== null && currentContext.rootId === context.rootId
    && currentContext.generation === context.generation ? currentContext : null;
}

function addSeparator(menu: Menu): void {
  if (typeof menu.addSeparator === 'function') menu.addSeparator();
}
