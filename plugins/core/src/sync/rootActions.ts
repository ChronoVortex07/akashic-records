import { newId } from '@akashic-records/sync-shared';
import { Modal, Setting, type App } from 'obsidian';

import { defaultClock, type Clock } from '../client/connection';
import type { BindingPlan, BindingProgress } from './binding';
import type { AcceptInvitationResponse } from './contract';
import type { InitialBindResult } from './engine';
import { selectPlacement } from './accountSync';
import type { PendingPlacement, Registry, RootRecord, RootState } from './registry';
import type { RootActionCoordinator } from './rootActionCoordinator';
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
  rollbackRootSetup(rootId: string): Promise<void>;
  placeholderCount(rootId: string): number;
  refreshPlacements(): Promise<void>;
  forgetSubtree(rootId: string, rel: string): Promise<void>;
  restoreRoot(rootId: string): Promise<void>;
  updatePlacement(rootId: string, to: string, name?: string): Promise<void>;
  stagePlacement(rootId: string, to: string, name?: string): Promise<PendingPlacement>;
  completePlacement(rootId: string, intentId: string): Promise<void>;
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
  coordinator: RootActionCoordinator;
  clock?: Clock;
}

interface PlacementSyncJob {
  dirty: boolean;
  promise: Promise<void>;
}

/** Per-root user actions. Confirmation is injected so ordering is deterministic under test. */
export class RootActions {
  private readonly engine: RootActionEngine;
  private readonly registry: Registry;
  private readonly api: RootActionsApi;
  private readonly prompt: RootActionPrompt;
  private readonly coordinator: RootActionCoordinator;
  private readonly clock: Clock;
  private running = false;
  private retryTimer: unknown = null;
  private retryDelay = 1_000;
  private retryPromise: Promise<void> | null = null;
  private readonly placementJobs = new Map<string, PlacementSyncJob>();

  constructor(deps: RootActionsDeps) {
    this.engine = deps.engine;
    this.registry = deps.registry;
    this.api = deps.api;
    this.prompt = deps.prompt;
    this.coordinator = deps.coordinator;
    this.clock = deps.clock ?? defaultClock();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.retryPending().catch(() => this.scheduleRetry());
  }

  stop(): void {
    this.running = false;
    this.coordinator.dispose();
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async makeAkashic(vaultPath: string, kind: RootKind): Promise<RootRecord> {
    const rootId = newId();
    const claim = this.coordinator.claim(rootId);
    let created = false;
    try {
      const createdRoot = await this.api.createRoot(rootId, fileName(vaultPath), kind);
      created = true;
      claim.checkActive();
      const record = this.engine.createRootRecord(createdRoot, vaultPath, 'setting-up');
      await this.api.putPlacement(record.rootId, vaultPath);
      claim.checkActive();
      const plan = await this.engine.planRootBinding(record);
      claim.checkActive();
      const result = await this.engine.bindRoot(record, plan, () => undefined);
      claim.checkActive();
      if (!result.committed) throw new Error('Akashic folder setup was interrupted');
      claim.complete();
      return { ...record, state: 'active' };
    } catch (error) {
      let cleanupError: Error | undefined;
      if (created) {
        try {
          await this.engine.rollbackRootSetup(rootId);
        } catch (failure) {
          cleanupError = failure instanceof Error ? failure : new Error('Root setup cleanup failed');
        }
        try {
          await this.api.trashRoot(rootId);
        } catch (failure) {
          cleanupError ??= failure instanceof Error ? failure : new Error('Root setup cleanup failed');
        }
      }
      claim.cancel();
      if (cleanupError !== undefined) throw cleanupError;
      throw error;
    }
  }

  async stopSyncing(rootId: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    const count = this.engine.placeholderCount(rootId);
    const suffix = count === 0 ? ''
      : ` ${count} ${count === 1 ? 'file' : 'files'} not downloaded here will be removed.`;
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
    if (this.requiredRoot(rootId).role === 'viewer') return;
    const choice = await this.prompt({
      message: `Make ‘${fileName(rel)}’ local? It leaves your other devices and everyone it's shared with.`,
      actions: [
        { id: 'make-local', label: 'Make local', warning: true },
        { id: 'cancel', label: 'Cancel' },
      ],
    });
    if (choice !== 'make-local') return;
    if (this.requiredRoot(rootId).role === 'viewer') return;

    // This is the crash boundary: routing must become local before a delete can reach the server.
    await this.registry.addLocalItem(rootId, rel);
    await this.engine.refreshPlacements();
    await this.engine.forgetSubtree(rootId, rel);
    await this.registry.completeLocalItem(rootId, rel);
  }

  async onTopDeleted(rootId: string): Promise<'left' | 'kept'> {
    const root = this.requiredRoot(rootId);
    if (root.role === 'owner') {
      await this.api.trashRoot(rootId);
      return 'kept';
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
      return 'left';
    } else {
      await this.engine.restoreRoot(rootId);
      return 'kept';
    }
  }

  async placementMoved(rootId: string, to: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    let renamed: string | undefined;
    if (root.role === 'owner' && parentPath(root.path) === parentPath(to) && fileName(root.path) !== fileName(to)) {
      renamed = fileName(to);
    }
    await this.engine.stagePlacement(rootId, to, renamed);
    try {
      await this.queuePlacementSync(rootId);
    } catch (error) {
      this.scheduleRetry();
      throw error;
    }
  }

  async acceptInvitation(id: string): Promise<RootRecord> {
    const { vault } = await this.api.acceptInvitation(id);
    const info = (await this.api.listRoots()).find((root) => root.id === vault.id);
    if (info === undefined) throw new Error('Accepted root is not visible to this account');
    const preferred = `Shared with me/${info.ownerName} · ${info.name}`;
    const path = await selectPlacement(this.engine, preferred, preferred, info.id);
    await this.api.putPlacement(info.id, path);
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

  retryPending(): Promise<void> {
    if (this.retryPromise !== null) return this.retryPromise;
    this.retryPromise = this.runPending().then(() => {
      this.retryDelay = 1_000;
    }).finally(() => {
      this.retryPromise = null;
    });
    return this.retryPromise;
  }

  private async runPending(): Promise<void> {
    let unresolved = false;
    for (const { rootId, rel } of await this.registry.pendingLocalItems()) {
      if (this.engine.rootRecord(rootId) === null) { unresolved = true; continue; }
      await this.engine.refreshPlacements();
      await this.engine.forgetSubtree(rootId, rel);
      await this.registry.completeLocalItem(rootId, rel);
    }
    // Discovery retains only root IDs. Pending values can change while earlier roots await I/O.
    const rootIds = (await this.registry.roots()).map(({ rootId }) => rootId);
    for (const rootId of rootIds) {
      if (this.engine.rootRecord(rootId) === null) { unresolved = true; continue; }
      await this.queuePlacementSync(rootId);
    }
    if (unresolved) this.scheduleRetry();
  }

  private queuePlacementSync(rootId: string): Promise<void> {
    const existing = this.placementJobs.get(rootId);
    if (existing !== undefined) {
      existing.dirty = true;
      return existing.promise;
    }
    const job: PlacementSyncJob = { dirty: true, promise: Promise.resolve() };
    this.placementJobs.set(rootId, job);
    job.promise = this.syncPlacement(rootId, job);
    return job.promise;
  }

  private async syncPlacement(rootId: string, job: PlacementSyncJob): Promise<void> {
    try {
      while (job.dirty) {
        job.dirty = false;
        const pending = (await this.registry.roots()).find((root) => root.rootId === rootId)?.pendingPlacement;
        if (pending === undefined || this.engine.rootRecord(rootId) === null) continue;
        try {
          await this.api.putPlacement(rootId, pending.path);
          if (pending.name !== undefined) await this.api.renameRoot(rootId, pending.name);
          await this.engine.completePlacement(rootId, pending.intentId);
        } catch (error) {
          const current = (await this.registry.roots()).find((root) => root.rootId === rootId)?.pendingPlacement;
          if (current?.intentId === pending.intentId && !job.dirty) throw error;
        }
        // Completion only clears the sent ID; drain any newer durable intent, even after a failure.
        job.dirty = true;
      }
    } finally {
      // Remove the job before yielding so a newly staged move cannot join a finished drain.
      this.placementJobs.delete(rootId);
    }
  }

  private scheduleRetry(): void {
    if (!this.running || this.retryTimer !== null) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(60_000, delay * 2);
    this.retryTimer = this.clock.setTimeout(() => {
      this.retryTimer = null;
      void this.retryPending().catch(() => this.scheduleRetry());
    }, delay);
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
