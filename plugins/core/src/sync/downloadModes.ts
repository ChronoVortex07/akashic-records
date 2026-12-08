import type { DownloadMode, Registry } from './registry';
import type { FileState, LocalNode } from './store';

export interface DownloadModeTarget {
  nodes(): ReadonlyMap<string, LocalNode>;
  fileStates(): Promise<FileState[]>;
  effectiveDownloadMode(nodeId: string): Promise<DownloadMode | null>;
  /** Orders the registry write with this root's final eviction decisions. */
  serializeDownloadModeWrite(write: () => Promise<void>): Promise<void>;
  queueDownload(nodeId: string): Promise<void>;
  replaceWithPlaceholder(nodeId: string): Promise<void>;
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
    const target = this.target(rootId);
    if (target === null) {
      await this.registry.setDownloadMode(rootId, folderNodeId, mode);
      return;
    }
    await target.serializeDownloadModeWrite(
      () => this.registry.setDownloadMode(rootId, folderNodeId, mode),
    );
    const nodes = target.nodes();
    const states = await target.fileStates();
    for (const state of states) {
      const node = nodes.get(state.nodeId);
      if (node?.kind !== 'file' || !insideFolder(node, folderNodeId, nodes)) continue;
      const effective = await target.effectiveDownloadMode(node.id);
      if (effective === null) continue;
      if (effective === 'available-offline') {
        if (state.status === 'placeholder' || state.status === 'placeholder-pending') {
          await target.queueDownload(node.id);
        }
        continue;
      }
      if (state.status === 'synced') await target.replaceWithPlaceholder(node.id);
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
