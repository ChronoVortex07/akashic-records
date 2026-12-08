import { describe, expect, it, vi } from 'vitest';

import {
  DownloadModeController,
  resolveDownloadMode,
  type DownloadModeTarget,
} from '../src/sync/downloadModes';
import { sha256Bytes } from '../src/sync/hash';
import type { DownloadMode, Registry } from '../src/sync/registry';
import type { FileState, LocalNode } from '../src/sync/store';

const ROOT = '1'.repeat(32);
const FOLDER = '2'.repeat(32);
const NESTED = '3'.repeat(32);
const CLEAN = '4'.repeat(32);
const MODIFIED = '5'.repeat(32);
const VERSION = '6'.repeat(32);

function registry(modes: Map<string, DownloadMode> = new Map()): Registry {
  return {
    downloadMode: vi.fn(async (rootId: string, folderNodeId: string) => modes.get(`${rootId}:${folderNodeId}`) ?? null),
    setDownloadMode: vi.fn(async (rootId: string, folderNodeId: string, mode: DownloadMode) => {
      modes.set(`${rootId}:${folderNodeId}`, mode);
    }),
  } as unknown as Registry;
}

function folder(id: string, parentId: string | null, path: string): LocalNode {
  return {
    id,
    parentId,
    name: path.split('/').at(-1)!,
    kind: 'folder',
    revision: 1,
    path,
    syncedSha256: null,
    mtime: 1,
    size: 0,
  };
}

async function target(): Promise<{
  target: DownloadModeTarget;
  queued: string[];
  replaced: string[];
}> {
  const clean = new TextEncoder().encode('server bytes');
  const modified = new TextEncoder().encode('local change');
  const baseline = await sha256Bytes(clean);
  const nodes = new Map<string, LocalNode>([
    [FOLDER, folder(FOLDER, null, 'Folder')],
    [CLEAN, {
      id: CLEAN, parentId: FOLDER, name: 'clean.bin', kind: 'file', revision: 1,
      path: 'Folder/clean.bin', syncedSha256: baseline, contentVersionId: VERSION,
      contentSize: clean.length, contentSeq: 1, mtime: 1, size: clean.length,
    }],
    [MODIFIED, {
      id: MODIFIED, parentId: FOLDER, name: 'modified.bin', kind: 'file', revision: 1,
      path: 'Folder/modified.bin', syncedSha256: baseline, contentVersionId: VERSION,
      contentSize: clean.length, contentSeq: 1, mtime: 1, size: modified.length,
    }],
  ]);
  const states: FileState[] = [CLEAN, MODIFIED].map((nodeId) => ({
    nodeId,
    versionId: VERSION,
    sha256: baseline,
    size: clean.length,
    mtime: 1,
    status: 'synced',
    pinned: false,
  }));
  const bytes = new Map([
    ['Folder/clean.bin', clean],
    ['Folder/modified.bin', modified],
  ]);
  const queued: string[] = [];
  const replaced: string[] = [];
  return {
    queued,
    replaced,
    target: {
      nodes: () => nodes,
      fileStates: async () => states,
      stat: async (path) => {
        const data = bytes.get(path);
        return data === undefined ? null : { size: data.length, mtime: 1 };
      },
      readBinary: async (path) => Uint8Array.from(bytes.get(path)!),
      isOpen: () => false,
      queueDownload: async (nodeId) => { queued.push(nodeId); },
      replaceWithPlaceholder: async (nodeId) => { replaced.push(nodeId); },
    },
  };
}

describe('download modes', () => {
  it('desktop folder switched to files-on-open turns synced files into placeholders and keeps a modified one', async () => {
    const modes = registry();
    const fixture = await target();
    const controller = new DownloadModeController(modes, (rootId) => rootId === ROOT ? fixture.target : null);

    await controller.applyModeChange(ROOT, FOLDER, 'notes-downloaded');

    expect(fixture.replaced).toEqual([CLEAN]);
    expect(await modes.downloadMode(ROOT, FOLDER)).toBe('notes-downloaded');
  });

  it('mode inherits from the nearest folder', async () => {
    const modes = registry(new Map([
      [`${ROOT}:`, 'notes-downloaded'],
      [`${ROOT}:${FOLDER}`, 'available-offline'],
      [`${ROOT}:${NESTED}`, 'notes-downloaded'],
    ]));

    await expect(resolveDownloadMode(modes, ROOT, [FOLDER, NESTED], false)).resolves.toBe('notes-downloaded');
    await expect(resolveDownloadMode(modes, ROOT, [FOLDER], false)).resolves.toBe('available-offline');
  });

  it('mobile default is notes downloaded', async () => {
    await expect(resolveDownloadMode(registry(), ROOT, [], true)).resolves.toBe('notes-downloaded');
    await expect(resolveDownloadMode(registry(), ROOT, [], false)).resolves.toBe('available-offline');
  });
});
