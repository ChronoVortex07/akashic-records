import { nameKey } from '@akashic-records/sync-shared';

import type { LocalEntry, VaultAdapter } from './adapter';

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
  const corePlugins = entryAt(entries, corePluginsPath);
  if (corePlugins?.kind === 'file') {
    try {
      if (await obsidianSyncEnabled(adapter, corePlugins.path)) {
        result.push({ kind: 'obsidian-sync', path: corePlugins.path });
      }
    } catch {
      result.push({ kind: 'unreadable', path: corePlugins.path });
    }
  }

  for (const kind of ['remotely-save', 'obsidian-livesync'] as const) {
    const path = `${adapter.configDir}/plugins/${kind}`;
    if (hasEntryAtOrBelow(entries, path)) result.push({ kind, path });
  }
  const stfolder = entryAt(entries, '.stfolder');
  if (stfolder !== undefined) result.push({ kind: 'syncthing', path: stfolder.path });
  const dropbox = entryAt(entries, '.dropbox');
  if (dropbox !== undefined) result.push({ kind: 'dropbox', path: dropbox.path });

  for (const entry of entries) {
    if (entry.kind !== 'file') continue;
    const name = entry.path.split('/').at(-1) ?? entry.path;
    const key = nameKey(name);
    if (key.endsWith('.icloud')) result.push({ kind: 'icloud-placeholder', path: entry.path });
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

function entryAt(entries: readonly LocalEntry[], path: string): LocalEntry | undefined {
  const key = pathKey(path);
  return entries.find((entry) => pathKey(entry.path) === key);
}

function hasEntryAtOrBelow(entries: readonly LocalEntry[], path: string): boolean {
  const parts = path.split('/').map(nameKey);
  return entries.some((entry) => {
    const candidate = entry.path.split('/').map(nameKey);
    return candidate.length >= parts.length && parts.every((part, index) => candidate[index] === part);
  });
}

function pathKey(path: string): string {
  return JSON.stringify(path.split('/').map(nameKey));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
