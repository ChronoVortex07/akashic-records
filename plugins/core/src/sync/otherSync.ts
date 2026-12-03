import { nameKey } from '@akashic-records/sync-shared';

import type { VaultAdapter } from './adapter';

export type OtherSyncKind =
  | 'obsidian-sync'
  | 'remotely-save'
  | 'obsidian-livesync'
  | 'syncthing'
  | 'dropbox'
  | 'icloud-placeholder'
  | 'conflict-copy'
  | 'unreadable';

export interface OtherSyncSignal {
  kind: OtherSyncKind;
  path: string;
}

/** Finds known competing-sync markers without changing the vault. */
export async function detectOtherSync(adapter: VaultAdapter): Promise<OtherSyncSignal[]> {
  const entries = await adapter.list();
  const result: OtherSyncSignal[] = [];
  const corePluginsPath = `${adapter.configDir}/core-plugins.json`;
  if (await existsOrUnreadable(adapter, corePluginsPath, result)) {
    try {
      if (await obsidianSyncEnabled(adapter, corePluginsPath)) {
        result.push({ kind: 'obsidian-sync', path: corePluginsPath });
      }
    } catch {
      result.push({ kind: 'unreadable', path: corePluginsPath });
    }
  }

  for (const kind of ['remotely-save', 'obsidian-livesync'] as const) {
    const path = `${adapter.configDir}/plugins/${kind}`;
    if (await existsOrUnreadable(adapter, path, result)) result.push({ kind, path });
  }
  if (await existsOrUnreadable(adapter, '.stfolder', result)) {
    result.push({ kind: 'syncthing', path: '.stfolder' });
  }
  if (await existsOrUnreadable(adapter, '.dropbox', result)) {
    result.push({ kind: 'dropbox', path: '.dropbox' });
  }

  const icloud = new Set(entries.filter((entry) => entry.kind === 'file')
    .map((entry) => entry.path)
    .filter(isIcloudPlaceholder));
  const directories = new Set(['', ...entries.flatMap((entry) => entry.kind === 'folder'
    ? [entry.path]
    : [parentPath(entry.path)])]);
  for (const directory of directories) {
    try {
      const listed = await adapter.listPath(directory);
      for (const path of listed.files) {
        if (isIcloudPlaceholder(path)) icloud.add(path);
      }
    } catch {
      result.push({ kind: 'unreadable', path: directory });
    }
  }
  for (const path of [...icloud].sort((left, right) => left.localeCompare(right))) {
    result.push({ kind: 'icloud-placeholder', path });
  }

  for (const entry of entries) {
    const name = entry.path.split('/').at(-1) ?? entry.path;
    const key = nameKey(name);
    if (key.includes('sync-conflict-') || key.includes('conflicted copy')) {
      result.push({ kind: 'conflict-copy', path: entry.path });
    }
  }
  return result;
}

async function existsOrUnreadable(
  adapter: VaultAdapter,
  path: string,
  result: OtherSyncSignal[],
): Promise<boolean> {
  try {
    return await adapter.pathExists(path);
  } catch {
    result.push({ kind: 'unreadable', path });
    return false;
  }
}

function isIcloudPlaceholder(path: string): boolean {
  const name = path.split('/').at(-1) ?? path;
  return nameKey(name).endsWith('.icloud');
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

async function obsidianSyncEnabled(adapter: VaultAdapter, path: string): Promise<boolean> {
  const text = await adapter.readText(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (Array.isArray(parsed)) return parsed.includes('sync');
  return isRecord(parsed) && parsed.sync === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
