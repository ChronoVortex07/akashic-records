import { sha256Bytes } from './hash';
import type { DownloadMode, Registry } from './registry';
import type { FileState, LocalNode } from './store';

export interface PlaceholderBaseline {
  path: string;
  sha256: string;
  size: number;
  mtime: number;
  versionId: string;
}

export interface DownloadModeTarget {
  nodes(): ReadonlyMap<string, LocalNode>;
  fileStates(): Promise<FileState[]>;
  stat(path: string): Promise<{ size: number; mtime: number } | null>;
  readBinary(path: string): Promise<Uint8Array>;
  isOpen(path: string): boolean;
  queueDownload(nodeId: string): Promise<void>;
  replaceWithPlaceholder(nodeId: string, baseline: PlaceholderBaseline): Promise<void>;
}

/** folderChain is ordered from the root towards the nearest containing folder. */
export async function resolveDownloadMode(
  registry: Registry,
  rootId: string,
  folderChain: string[],
  isMobile: boolean,
): Promise<DownloadMode> {
  for (let index = folderChain.length - 1; index >= 0; index--) {
    const mode = await registry.downloadMode(rootId, folderChain[index]!);
    if (mode !== null) return mode;
  }
  const rootMode = await registry.downloadMode(rootId, '');
  return rootMode ?? (isMobile ? 'notes-downloaded' : 'available-offline');
}

/** Persists a device-local mode before applying its reversible disk effects. */
export class DownloadModeController {
  constructor(
    private readonly registry: Registry,
    private readonly target: (rootId: string) => DownloadModeTarget | null,
  ) {}

  async applyModeChange(rootId: string, folderNodeId: string, mode: DownloadMode): Promise<void> {
    await this.registry.setDownloadMode(rootId, folderNodeId, mode);
    const target = this.target(rootId);
    if (target === null) return;
    const nodes = target.nodes();
    const states = await target.fileStates();
    for (const state of states) {
      const node = nodes.get(state.nodeId);
      if (node?.kind !== 'file' || !insideFolder(node, folderNodeId, nodes)) continue;
      if (mode === 'available-offline') {
        if (state.status === 'placeholder' || state.status === 'placeholder-pending') {
          await target.queueDownload(node.id);
        }
        continue;
      }
      if (state.status !== 'synced' || state.pinned || state.sha256 === null || state.versionId === null ||
          target.isOpen(node.path)) continue;
      const before = await target.stat(node.path);
      if (before === null || before.size !== state.size) continue;
      const data = await target.readBinary(node.path);
      const after = await target.stat(node.path);
      if (after === null || !sameStat(before, after) || data.length !== after.size ||
          await sha256Bytes(data) !== state.sha256) continue;
      await target.replaceWithPlaceholder(node.id, {
        path: node.path,
        sha256: state.sha256,
        size: after.size,
        mtime: after.mtime,
        versionId: state.versionId,
      });
    }
  }
}

export function folderChain(node: LocalNode, nodes: ReadonlyMap<string, LocalNode>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  let parentId = node.kind === 'folder' ? node.id : node.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = nodes.get(parentId);
    if (parent?.kind !== 'folder') break;
    result.push(parent.id);
    parentId = parent.parentId;
  }
  return result.reverse();
}

function insideFolder(
  node: LocalNode,
  folderNodeId: string,
  nodes: ReadonlyMap<string, LocalNode>,
): boolean {
  if (folderNodeId === '') return true;
  return folderChain(node, nodes).includes(folderNodeId);
}

function sameStat(left: { size: number; mtime: number }, right: { size: number; mtime: number }): boolean {
  return left.size === right.size && left.mtime === right.mtime;
}
