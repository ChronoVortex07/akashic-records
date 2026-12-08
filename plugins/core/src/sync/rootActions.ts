import { newId } from '@akashic-records/sync-shared';
import { Modal, Setting, type App } from 'obsidian';

import type { BindingPlan, BindingProgress } from './binding';
import type { AcceptInvitationResponse } from './contract';
import type { InitialBindResult } from './engine';
import { selectPlacement } from './accountSync';
import type { Registry, RootRecord, RootState } from './registry';
import type { Placement, RootInfo, RootKind } from './rootsContract';

export interface RootActionEngine {
  rootRecord(rootId: string): RootRecord | null;
  createRootRecord(root: RootInfo, path: string, state?: RootState): RootRecord;
  placementAvailable(path: string, rootId?: string): Promise<boolean>;
  planRootBinding(record: RootRecord): Promise<BindingPlan>;
  bindRoot(
    record: RootRecord,
    plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void,
  ): Promise<InitialBindResult>;
  startRoot(record: RootRecord): Promise<void>;
  stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void>;
  placeholderCount(rootId: string): number;
  refreshPlacements(): Promise<void>;
  forgetSubtree(rootId: string, rel: string): Promise<void>;
  restoreRoot(rootId: string): Promise<void>;
  updatePlacement(rootId: string, to: string, name?: string): Promise<void>;
}

export interface RootActionsApi {
  createRoot(id: string, name: string, kind: RootKind): Promise<RootInfo>;
  putPlacement(rootId: string, path: string): Promise<void>;
  renameRoot(rootId: string, name: string): Promise<RootInfo>;
  trashRoot(rootId: string): Promise<void>;
  leave(rootId: string): Promise<void>;
  acceptInvitation(id: string): Promise<AcceptInvitationResponse>;
  listRoots(): Promise<RootInfo[]>;
  listPlacements(): Promise<Placement[]>;
}

export interface RootActionChoice {
  id: string;
  label: string;
  warning?: boolean;
}

export interface RootActionPromptRequest {
  message: string;
  actions: RootActionChoice[];
}

export type RootActionPrompt = (request: RootActionPromptRequest) => Promise<string | null>;

export interface RootActionsDeps {
  engine: RootActionEngine;
  registry: Registry;
  api: RootActionsApi;
  prompt: RootActionPrompt;
}

/** Per-root user actions. Confirmation is injected so ordering is deterministic under test. */
export class RootActions {
  private readonly engine: RootActionEngine;
  private readonly registry: Registry;
  private readonly api: RootActionsApi;
  private readonly prompt: RootActionPrompt;

  constructor(deps: RootActionsDeps) {
    this.engine = deps.engine;
    this.registry = deps.registry;
    this.api = deps.api;
    this.prompt = deps.prompt;
  }

  async makeAkashic(vaultPath: string, kind: RootKind): Promise<RootRecord> {
    const name = fileName(vaultPath);
    const created = await this.api.createRoot(newId(), name, kind);
    const record = this.engine.createRootRecord(created, vaultPath, 'setting-up');
    await this.api.putPlacement(record.rootId, vaultPath);
    const plan = await this.engine.planRootBinding(record);
    const result = await this.engine.bindRoot(record, plan, () => undefined);
    if (!result.committed) throw new Error('Akashic folder setup was interrupted');
    return { ...record, state: 'active' };
  }

  async stopSyncing(rootId: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    const count = this.engine.placeholderCount(rootId);
    const suffix = count === 0 ? ''
      : ` ${count} files not downloaded here will be removed.`;
    const choice = await this.prompt({
      message: `Stop syncing ‘${root.name}’ on this device?${suffix}`,
      actions: [
        { id: 'stop', label: 'Stop syncing', warning: true },
        { id: 'cancel', label: 'Cancel' },
      ],
    });
    if (choice === 'stop') await this.engine.stopRoot(rootId, 'stop');
  }

  async makeLocal(rootId: string, rel: string): Promise<void> {
    this.requiredRoot(rootId);
    const choice = await this.prompt({
      message: `Make ‘${fileName(rel)}’ local? It leaves your other devices and everyone it's shared with.`,
      actions: [
        { id: 'make-local', label: 'Make local', warning: true },
        { id: 'cancel', label: 'Cancel' },
      ],
    });
    if (choice !== 'make-local') return;

    // This is the crash boundary: routing must become local before a delete can reach the server.
    await this.registry.addLocalItem(rootId, rel);
    await this.engine.refreshPlacements();
    await this.engine.forgetSubtree(rootId, rel);
  }

  async onTopDeleted(rootId: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    if (root.role === 'owner') {
      await this.api.trashRoot(rootId);
      return;
    }
    const choice = await this.prompt({
      message: `Leave ‘${root.name}’?`,
      actions: [
        { id: 'leave', label: 'Leave', warning: true },
        { id: 'move-back', label: 'Move back' },
      ],
    });
    if (choice === 'leave') {
      await this.api.leave(rootId);
      await this.engine.stopRoot(rootId, 'left');
    } else {
      await this.engine.restoreRoot(rootId);
    }
  }

  async placementMoved(rootId: string, to: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    await this.api.putPlacement(rootId, to);
    let renamed: string | undefined;
    if (root.role === 'owner' && parentPath(root.path) === parentPath(to) && fileName(root.path) !== fileName(to)) {
      renamed = fileName(to);
      await this.api.renameRoot(rootId, renamed);
    }
    await this.engine.updatePlacement(rootId, to, renamed);
  }

  async acceptInvitation(id: string): Promise<RootRecord> {
    const { vault } = await this.api.acceptInvitation(id);
    const info: RootInfo = { ...vault, kind: 'folder' };
    const preferred = `Shared with me/${vault.ownerName} · ${vault.name}`;
    const path = await selectPlacement(this.engine, preferred, preferred, vault.id);
    await this.api.putPlacement(vault.id, path);
    const record = this.engine.createRootRecord(info, path);
    await this.engine.startRoot(record);
    return record;
  }

  async addRoots(rootIds: readonly string[]): Promise<RootRecord[]> {
    const selected = new Set(rootIds);
    const [roots, placements] = await Promise.all([
      this.api.listRoots(),
      this.api.listPlacements(),
    ]);
    const accountPaths = new Map(placements.map(({ rootId, path }) => [rootId, path]));
    const added: RootRecord[] = [];
    for (const root of roots) {
      if (!selected.has(root.id) || this.engine.rootRecord(root.id) !== null) continue;
      const path = await selectPlacement(
        this.engine,
        accountPaths.get(root.id) ?? root.name,
        root.name,
        root.id,
      );
      const record = this.engine.createRootRecord(root, path);
      await this.engine.startRoot(record);
      added.push(record);
    }
    return added;
  }

  private requiredRoot(rootId: string): RootRecord {
    const root = this.engine.rootRecord(rootId);
    if (root === null) throw new Error('Root is not held on this device');
    return root;
  }
}

export function createRootActionPrompt(app: App): RootActionPrompt {
  return (request) => new Promise((resolve) => new RootActionModal(app, request, resolve).open());
}

class RootActionModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private readonly request: RootActionPromptRequest,
    private readonly settle: (choice: string | null) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle(this.request.message);
    this.contentEl.empty();
    const controls = new Setting(this.contentEl);
    for (const action of this.request.actions) {
      controls.addButton((button) => {
        button.setButtonText(action.label);
        if (action.warning === true) button.setWarning();
        return button.onClick(() => this.finish(action.id));
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.settled) this.finish(null, false);
  }

  private finish(choice: string | null, close = true): void {
    if (this.settled) return;
    this.settled = true;
    this.settle(choice);
    if (close) this.close();
  }
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}
