import { strToU8, zipSync } from 'fflate';

import type { VaultAdapter } from './adapter';

const BACKUP_FOLDER = 'Akashic Records backups';

/** Writes the selected notes to a vault-local zip before binding changes begin. */
export async function backupNotes(adapter: VaultAdapter, paths: string[]): Promise<string> {
  const files: Record<string, Uint8Array> = {};
  for (const path of paths) files[path] = strToU8(await adapter.readText(path));
  const output = zipSync(files);
  const backupPath = `${BACKUP_FOLDER}/backup-${timestamp(new Date())}.zip`;
  await adapter.writeBinary(backupPath, output);
  return backupPath;
}

function timestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}
