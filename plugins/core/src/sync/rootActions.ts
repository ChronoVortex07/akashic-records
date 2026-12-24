import { nameKey, newId } from '@akashic-records/sync-shared';
import { Modal, Notice, Setting, type App, type Vault } from 'obsidian';

import { defaultClock, type Clock } from '../client/connection';
import { SyncApiError, type ShareGuard } from './api';
import type { BindingPlan, BindingProgress } from './binding';
import type { AcceptInvitationResponse, InvitationsResponse, InviteResponse, NodeKind, ShareRole } from './contract';
import type { InitialBindResult } from './engine';
import { selectPlacement } from './accountSync';
import {
  canShare, captureFileRevision, companionLeads, groupFolderName, matchesNode, noteBasename, shareNodeId,
  type CompanionCandidate, type CompanionEngine, type CompanionNode,
} from './companions';
import { containsPath } from './accessCleanup';
import { pathKey } from './paths';
import type { PendingPlacement, Registry, RootRecord, RootState, StopVersions } from './registry';
import type { RootActionClaim, RootActionCoordinator } from './rootActionCoordinator';
import type { Placement, RootInfo, RootKind } from './rootsContract';

export type LeaveReadiness = { state: 'ready' | 'blocked' | 'offline'; count: number };
export type LeaveOutcome = 'left' | 'kept';

export interface RootActionEngine extends CompanionEngine {
  pendingMount(rootId: string): Promise<void> | undefined;
  fileContentCommitted(path: string, nodeId: string): Promise<boolean>;
  createRootRecord(root: RootInfo, path: string, state?: RootState): RootRecord;
  placementAvailable(path: string, rootId?: string): Promise<boolean>;
  planRootBinding(record: RootRecord): Promise<BindingPlan>;
  bindRoot(
    record: RootRecord,
    plan: BindingPlan,
    onProgress: (progress: BindingProgress) => void,
    add?: StopVersions,
  ): Promise<InitialBindResult>;
  startRoot(record: RootRecord, add?: StopVersions): Promise<void>;
  resumeRegrant(rootId: string): Promise<RootRecord | null>;
  /** Mounts a nested root of a held root at its mount node (C10). */
  mountRoot(root: RootInfo, add?: StopVersions): Promise<void>;
  stopRoot(rootId: string, mode: 'stop' | 'removed' | 'left'): Promise<void>;
  prepareLeave(rootId: string, progress: (count: number) => void, signal: AbortSignal): Promise<LeaveReadiness>;
  finishLeave(rootId: string, committed: boolean): Promise<void>;
  leaveOnline(rootId: string): boolean;
  postLeave(rootId: string, send: () => Promise<void>): Promise<LeaveOutcome | 'changed'>;
  rollbackRootSetup(rootId: string): Promise<void>;
  refreshPlacements(): Promise<void>;
  prepareLocalSubtree(rootId: string, rel: string): Promise<void>;
  commitLocalSubtree(rootId: string, rel: string, preparing: boolean): Promise<boolean | 'refused'>;
  hasPendingLocalDelete(rootId: string, rel: string): Promise<boolean>;
  includeLocalSubtree(rootId: string, rel: string, includeId?: string): Promise<void>;
  forgetSubtree(rootId: string, rel: string): Promise<void>;
  restoreRoot(rootId: string): Promise<void>;
  updatePlacement(rootId: string, to: string, name?: string): Promise<void>;
  stagePlacement(rootId: string, to: string, name?: string): Promise<PendingPlacement>;
  completePlacement(rootId: string, intentId: string, failed?: boolean, confirmedPath?: string): Promise<void>;
  finishPlacementRefresh(rootId: string, intentId: string, path: string | undefined): Promise<void>;
}

export interface RootActionsApi {
  createRoot(id: string, name: string, kind: RootKind): Promise<RootInfo>;
  putPlacement(rootId: string, path: string): Promise<void>;
  renameRoot(rootId: string, name: string): Promise<RootInfo>;
  trashRoot(rootId: string): Promise<void>;
  leave(rootId: string): Promise<void>;
  acceptInvitation(id: string): Promise<AcceptInvitationResponse>;
  myInvitations(): Promise<InvitationsResponse>;
  listRoots(): Promise<RootInfo[]>;
  listPlacements(): Promise<Placement[]>;
  splitRoot(rootId: string, nodeId: string, newRootId: string, intentId: string, guard?: ShareGuard): Promise<RootInfo>;
  invite(rootId: string, email: string, role: ShareRole, withRoots?: readonly string[], guard?: ShareGuard): Promise<InviteResponse>;
  grantCompanions(leadRootId: string, rootIds: readonly string[], guard?: ShareGuard): Promise<void>;
}

/** The item a Share dialog was opened on; `rel === ''` is a root top. */
export interface ShareTarget {
  rootId: string;
  rel: string;
  name: string;
  kind: RootKind;
}

export interface SharePrimary extends CompanionNode {
  kind: NodeKind;
  current(): boolean;
}

/** Take the snapshot synchronously, before the dialog's first people request. */
export function pinShareTarget(engine: CompanionEngine, target: ShareTarget, vault?: Vault): SharePrimary | null {
  const { rootId, rel } = target;
  const root = engine.rootRecord(rootId);
  if (!root) return null;
  const path = rel === '' ? root.path : root.path ? `${root.path}/${rel}` : rel;
  const kind = target.kind === 'file' && path.toLowerCase().endsWith('.md') ? 'note' : target.kind;
  const nodeId = kind === 'file' ? engine.shareableNodeId(path, kind) : shareNodeId(engine, root, path, kind);
  if (!nodeId) return null;
  const item = vault?.getAbstractFileByPath(path);
  // A first upload may finish while the dialog is open. Pin its identity now
  // and acquire the first available committed revision exactly once.
  let revision = kind === 'file' ? captureFileRevision(engine, path, nodeId) : null;
  return {
    path, rootId, rel, nodeId, kind,
    current: () => {
      if (vault && path && (!item || item.path !== path || vault.getAbstractFileByPath(path) !== item)) return false;
      if (kind !== 'file') return true;
      revision ??= captureFileRevision(engine, path, nodeId);
      return revision?.() === true;
    },
  };
}

export interface ShareInvite {
  email: string;
  role: ShareRole;
  withRoots: readonly string[];
  /** Embedded files to share with the note: each is split into a file root first and invited in the same group. */
  companions?: readonly CompanionCandidate[];
}

interface SplitIntent {
  nodeId: string;
  newRootId: string;
  intentId: string;
  completedRootId?: string;
}

function splitKey({ rootId, rel, nodeId }: CompanionNode): string {
  return JSON.stringify([rootId, pathKey(rel), nodeId]);
}

interface ShareSelection {
  splitKeys: readonly string[];
  check: () => void;
  verifyText?: () => Promise<boolean>;
}

function selectionFor(items: readonly CompanionCandidate[], check: () => void, primary?: SharePrimary): ShareSelection {
  const splitKeys = items.map(splitKey);
  if (primary) splitKeys.push(splitKey(primary));
  // A folder's files can come from several notes; each one's saved text must still hold.
  const checks = [...new Set(items.map(({ source }) => source.verifyText).filter((verify) => verify !== undefined))];
  const verifyText = checks.length <= 1 ? checks[0] : async () => {
    for (const verify of checks) if (!await verify()) return false;
    return true;
  };
  return { splitKeys, check, verifyText };
}

interface PinnedSplit {
  node: CompanionNode;
  kind: NodeKind;
  selection: ShareSelection;
}

/** A split that stayed busy past the cap; its notice has already been shown. */
export class SplitBusyError extends SyncApiError {
  constructor() {
    super('split_busy', 'Split is busy');
    this.name = 'SplitBusyError';
  }
}

export class UncommittedFileError extends Error {
  constructor() { super('The linked file has not finished syncing'); }
}

export class PendingAdoptionError extends Error {
  constructor() { super('Waiting for the shared item to finish syncing'); }
}

/** Failures after which the split may have reached the server; `invalid_response` is an applied split we could not read. */
const TRANSIENT_SPLIT_FAILURES: ReadonlySet<string> = new Set([
  'split_busy', 'network', 'unavailable', 'rate_limited', 'invalid_response',
]);

/** C8: a busy split is retried after 1, 2, 4, 8… s until this much time has passed. */
const SPLIT_BUSY_CAP_MS = 120_000;

export interface RootActionChoice {
  id: string;
  label: string;
  warning?: boolean;
}

export interface RootActionPromptRequest {
  message: string;
  paths?: readonly string[];
  actions: RootActionChoice[];
  signal?: AbortSignal;
  onProgress?: (setMessage: (message: string) => void) => () => void;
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

export class PendingLocalDeleteError extends Error {
  constructor() {
    super('Make-local deletion has not been acknowledged');
    this.name = 'PendingLocalDeleteError';
  }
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
  private retired = false;
  private retryTimer: unknown = null;
  private retryDelay = 1_000;
  private retryPromise: Promise<void> | null = null;
  private readonly placementJobs = new Map<string, PlacementSyncJob>();
  private readonly lifecycle = new AbortController();
  private readonly localJobs = new Map<string, Promise<void>>();
  /** In-memory claims so every retry of one dialog's split replays the same intent. */
  private readonly splitIntents = new Map<string, SplitIntent>();

  constructor(deps: RootActionsDeps) {
    this.engine = deps.engine;
    this.registry = deps.registry;
    this.api = deps.api;
    this.prompt = deps.prompt;
    this.coordinator = deps.coordinator;
    this.clock = deps.clock ?? defaultClock();
  }

  start(): void {
    this.checkActive();
    if (this.running) return;
    this.running = true;
    void this.retryPending().catch(() => this.scheduleRetry());
  }

  stop(): void {
    this.retired = true;
    this.lifecycle.abort();
    this.running = false;
    this.coordinator.dispose();
    if (this.retryTimer !== null) this.clock.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  async makeAkashic(vaultPath: string, kind: RootKind): Promise<RootRecord | null> {
    this.checkActive();
    const [since, roots] = await Promise.all([this.registry.stopVersions(), this.api.listRoots()]);
    const matches = roots.filter((root) => root.role === 'owner' && root.kind === kind &&
      nameKey(root.name) === nameKey(fileName(vaultPath)) && this.engine.rootRecord(root.id) === null);
    this.checkActive();
    if (matches.length > 0) {
      const choice = await this.prompt({ message: fileName(vaultPath), actions: [
        ...matches.map((root) => ({ id: `add:${root.id}`, label: matches.length === 1
          ? 'Add the existing one' : `Add the existing one · ${root.id}` })),
        { id: 'new', label: 'Create new' }, { id: 'cancel', label: 'Cancel' },
      ] });
      this.checkActive();
      const existing = matches.find((root) => choice === `add:${root.id}`);
      if (existing !== undefined) return this.bindExisting(existing, vaultPath, since);
      if (choice !== 'new') return null;
    }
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
      if (result.blocked) { claim.complete(); return null; }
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

  /**
   * Invites on the target. A sub-item is split into its own root first (same intent on every retry);
   * returns the root id the dialog now targets.
   */
  async shareItem(target: ShareTarget, invite: ShareInvite, primary = pinShareTarget(this.engine, target)): Promise<string> {
    this.checkActive();
    const items = invite.companions ?? [];
    const pin = this.primarySplit(target, primary, items);
    const { selection } = pin;
    const split = await this.splitFor(target, pin);
    this.checkActive();
    const companions = await this.companionRoots(items, selection);
    const roots = [...invite.withRoots, ...companions.map(({ rootId }) => rootId)];
    const guard = await this.shareGuard(pin.kind === 'file' ? [pin.node, ...items] : items, selection);
    guard.check();
    await this.api.invite(split.rootId, invite.email, invite.role, roots, guard);
    this.splitIntents.delete(split.key);
    for (const { key } of companions) this.splitIntents.delete(key);
    return split.rootId;
  }

  private primarySplit(target: ShareTarget, primary: SharePrimary | null, items: readonly CompanionCandidate[]): PinnedSplit {
    const root = this.requiredRoot(target.rootId);
    if (!canShare(root)) throw new Error('Sharing requires an owner or manager');
    if (!primary) throw new Error('Item is not synced yet');
    const { kind } = primary;
    const check = () => {
      this.checkActive();
      const verified = this.verifiedRoot(target, primary, kind);
      if (!primary.current()) throw new Error('The shared item changed');
      for (const { source, path } of items) {
        if (kind === 'folder') {
          // A note inside the folder, still that note, embedding a file the folder does not hold.
          if (!containsPath(primary.path, source.path) || containsPath(primary.path, path)) throw new Error('The shared note changed');
          const nodeId = this.engine.shareableNodeId(source.path, 'note');
          if (nodeId === null) throw new PendingAdoptionError();
          if (nodeId !== source.nodeId) throw new Error('The shared note changed');
          continue;
        }
        if (kind !== 'note' || source.nodeId !== primary.nodeId || source.path !== primary.path ||
          !(source.rootId === primary.rootId && source.rel === primary.rel ||
            source.rootId === verified && source.rel === '')) throw new Error('The shared note changed');
      }
      this.checkFiles(items);
    };
    return { node: primary, kind, selection: selectionFor(items, check, primary) };
  }

  /** The root itself, or one mounted (at any depth) inside it, as a folder's notes can be. */
  private heldUnder(rootId: string, leadRootId: string): boolean {
    const seen = new Set<string>();
    for (let root = this.engine.rootRecord(rootId); root !== null && !seen.has(root.rootId);
      root = root.mount ? this.engine.rootRecord(root.mount.parentRootId) : null) {
      if (root.rootId === leadRootId) return true;
      seen.add(root.rootId);
    }
    return false;
  }

  /** Split each verified node once, then reuse only the resulting root ids for inherited grants. */
  async shareCompanions(
    leadRootId: string, companions: readonly CompanionCandidate[], current: () => boolean = () => true,
  ): Promise<string[]> {
    const checkSource = () => {
      this.checkActive();
      const leads = companionLeads(this.engine, leadRootId);
      if (!current()) throw new Error('The linked files changed');
      for (const { source, grantFrom } of companions) {
        if (!this.heldUnder(source.rootId, leadRootId) || !grantFrom.length || !grantFrom.every((id) => leads.has(id))) {
          throw new Error('The shared note changed');
        }
        if (!matchesNode(this.engine, source, 'note')) throw new Error('The shared note changed');
      }
      this.checkFiles(companions);
    };
    const selection = selectionFor(companions, checkSource);
    const roots = await this.companionRoots(companions, selection);
    const groups = new Map<string, Set<string>>();
    for (const { rootId, grantFrom } of roots) {
      for (const id of grantFrom) {
        const group = groups.get(id) ?? new Set<string>();
        group.add(rootId);
        groups.set(id, group);
      }
    }
    for (const [id, group] of groups) {
      const guard = await this.shareGuard(companions, selection);
      guard.check();
      await this.api.grantCompanions(id, [...group], guard);
    }
    for (const { key } of roots) this.splitIntents.delete(key);
    return roots.map(({ rootId }) => rootId);
  }

  /** Only join work already underway for this selection's exact split intents. */
  private pendingMount(selection: ShareSelection): Promise<void> | undefined {
    this.checkActive();
    for (const key of selection.splitKeys) {
      const intent = this.splitIntents.get(key);
      if (!intent) continue;
      const pending = this.engine.pendingMount(intent.completedRootId ?? intent.newRootId);
      if (pending) return pending;
    }
    return undefined;
  }

  private async waitForMounts(selection: ShareSelection): Promise<void> {
    for (;;) {
      const pending = this.pendingMount(selection);
      if (!pending) return;
      await pending;
    }
  }

  private async shareGuard(files: readonly CompanionNode[], selection: ShareSelection): Promise<ShareGuard> {
    const verify = async (): Promise<void> => {
      await this.waitForMounts(selection);
      selection.check();
      if (selection.verifyText) {
        if (!await selection.verifyText()) throw new Error('The shared note changed');
        await this.waitForMounts(selection);
        selection.check();
      }
      for (const file of files) {
        this.checkActive();
        const { path, nodeId } = file;
        const before = this.engine.rootForPath(path)?.rootId;
        const committed = await this.engine.fileContentCommitted(path, nodeId);
        // A handover can invalidate the runtime doing the hash. Restart the entire check
        // so earlier files are also checked against their original revisions after the wait.
        if (!committed) {
          const mounted = this.companionSplit(file);
          if (mounted && before !== mounted &&
            (this.engine.pendingMount(mounted) || this.engine.rootForPath(path)?.rootId === mounted)) return verify();
          throw new UncommittedFileError();
        }
        if (this.pendingMount(selection)) return verify();
      }
    };
    await verify();
    return { verify, check: selection.check };
  }

  private checkFiles(files: readonly CompanionCandidate[]): void {
    for (const file of files) {
      if (!file.current()) throw new UncommittedFileError();
      this.verifiedRoot(file, file, 'file');
    }
  }

  /** Accept a mounted node only at the exact root requested by this operation. */
  private verifiedRoot(target: Pick<ShareTarget, 'rootId' | 'rel'>, node: CompanionNode, kind: NodeKind): string {
    if (node.rootId !== target.rootId || node.rel !== target.rel) throw new Error('The shared item changed');
    const intent = this.splitIntents.get(splitKey(node));
    const mounted = intent?.completedRootId ?? intent?.newRootId;
    const child = mounted && this.engine.rootRecord(mounted);
    if (child && child.mount?.parentRootId === target.rootId && child.path === node.path) {
      if (matchesNode(this.engine, { ...node, rootId: child.rootId, rel: '' }, kind)) return child.rootId;
      if (kind === 'note' && !this.engine.shareableNodeId(node.path, kind)) throw new PendingAdoptionError();
    }
    if (!matchesNode(this.engine, node, kind)) {
      if (kind === 'file' && mounted && !this.engine.committedFileId(node.path)) throw new UncommittedFileError();
      throw new Error('The shared item changed');
    }
    return node.rootId;
  }

  /** A completed split can be between placement and adoption when the final byte check runs. */
  companionSplit(file: CompanionNode): string | undefined {
    return this.splitIntents.get(splitKey(file))?.completedRootId;
  }

  private async companionRoots(companions: readonly CompanionCandidate[], selection: ShareSelection) {
    const roots: Array<{ rootId: string; key: string; grantFrom: string[] }> = [];
    for (const companion of companions) {
      const split = await this.splitFor(companion, { node: companion, kind: 'file', selection });
      this.checkActive();
      roots.push({ ...split, grantFrom: companion.grantFrom });
    }
    return roots;
  }

  /** Splits a sub-item into its own root without inviting; a root top is returned as it is. */
  async splitItem(target: ShareTarget, primary = pinShareTarget(this.engine, target)): Promise<string> {
    this.checkActive();
    const pin = this.primarySplit(target, primary, []);
    const split = await this.splitFor(target, pin);
    this.checkActive();
    await this.waitForMounts(pin.selection);
    pin.selection.check();
    this.splitIntents.delete(split.key);
    return split.rootId;
  }

  private async splitFor(target: ShareTarget, pin: PinnedSplit): Promise<{ rootId: string; key: string }> {
    const key = splitKey(pin.node);
    // The modal can reload either side of the feed mounting a split whose response was lost.
    await this.waitForMounts(pin.selection);
    pin.selection.check();
    const rootId = this.verifiedRoot(target, pin.node, pin.kind);
    if (target.rel === '' || rootId !== target.rootId) return { rootId, key };
    const root = this.requiredRoot(target.rootId);
    if (!canShare(root)) throw new Error('Sharing requires an owner or manager');
    let intent = this.splitIntents.get(key);
    if (intent === undefined) {
      intent = { nodeId: pin.node.nodeId, newRootId: newId(), intentId: newId() };
      this.splitIntents.set(key, intent);
    }
    try {
      intent.completedRootId = (await this.splitWithRetry(target, intent, pin)).id;
      return { rootId: intent.completedRootId, key };
    } catch (error) {
      // Local validation cannot disprove an earlier successful split.
      if (error instanceof SyncApiError && !TRANSIENT_SPLIT_FAILURES.has(error.kind)) this.splitIntents.delete(key);
      throw error;
    }
  }

  private async splitWithRetry(target: ShareTarget, intent: SplitIntent, pin: PinnedSplit): Promise<RootInfo> {
    const started = this.clock.monotonic();
    let delay = 1_000;
    for (;;) {
      try {
        const guard = await this.shareGuard(pin.kind === 'file' ? [pin.node] : [], pin.selection);
        guard.check();
        return await this.api.splitRoot(target.rootId, intent.nodeId, intent.newRootId, intent.intentId, guard);
      } catch (error) {
        if (!(error instanceof SyncApiError) || error.kind !== 'split_busy') throw error;
        const remaining = SPLIT_BUSY_CAP_MS - (this.clock.monotonic() - started);
        if (remaining <= 0) {
          new Notice(`Could not share ‘${target.name}’ yet. Try again in a moment.`);
          throw new SplitBusyError();
        }
        await new Promise<void>((resolve) => { this.clock.setTimeout(resolve, Math.min(delay, remaining)); });
        this.checkActive();
        delay *= 2;
      }
    }
  }

  async stopSyncing(rootId: string): Promise<void> {
    const root = this.requiredRoot(rootId);
    const choice = await this.prompt({
      message: `Stop syncing ‘${root.name}’ on this device?`,
      actions: [
        { id: 'stop', label: 'Stop syncing', warning: true },
        { id: 'cancel', label: 'Cancel' },
      ],
    });
    if (choice === 'stop') await this.engine.stopRoot(rootId, 'stop');
  }

  async makeLocal(rootId: string, rel: string): Promise<void> {
    this.checkActive();
    if (this.requiredRoot(rootId).role === 'viewer') return;
    const choice = await this.prompt({
      message: `Make ‘${fileName(rel)}’ local? It leaves your other devices and everyone it's shared with.`,
      actions: [
        { id: 'make-local', label: 'Make local', warning: true },
        { id: 'cancel', label: 'Cancel' },
      ],
    });
    if (choice !== 'make-local') return;
    this.checkActive();
    if (this.requiredRoot(rootId).role === 'viewer') return;

    try {
      await this.queueLocalJob(rootId, rel, async () => {
        this.checkLocalWrite(rootId);
        const pending = (await this.registry.pendingLocalItems()).find((item) =>
          item.rootId === rootId && pathKey(item.rel) === pathKey(rel));
        this.checkLocalWrite(rootId);
        if (pending?.including) await this.commitInclude(rootId, pending.rel);
        this.checkLocalWrite(rootId);
        await this.registry.prepareLocalItem(rootId, rel);
        this.checkLocalWrite(rootId);
        await this.commitLocalItem(rootId, rel, true);
      });
    }
    catch (error) { this.scheduleRetry(); throw error; }
  }

  async includeLocalItem(rootId: string, rel: string): Promise<void> {
    this.checkActive();
    const root = this.requiredRoot(rootId);
    if (root.kind !== 'folder' || rel === '') throw new Error('Include requires an item below a folder root');
    if (root.role === 'viewer') return;
    try {
      await this.queueLocalJob(rootId, rel, async () => {
        this.checkLocalWrite(rootId);
        if (await this.engine.hasPendingLocalDelete(rootId, rel)) throw new PendingLocalDeleteError();
        this.checkLocalWrite(rootId);
        const pending = (await this.registry.pendingLocalItems()).find((item) =>
          item.rootId === rootId && pathKey(item.rel) === pathKey(rel));
        this.checkLocalWrite(rootId);
        if (pending !== undefined && !pending.including) {
          await this.commitLocalItem(rootId, pending.rel, pending.preparing === true);
          this.checkLocalWrite(rootId);
        }
        const items = await this.registry.localItems(rootId);
        this.checkLocalWrite(rootId);
        const item = pending?.including ? pending.rel : items.find((item) => pathKey(item) === pathKey(rel));
        if (item !== undefined) await this.commitInclude(rootId, item);
      });
    } catch (error) { this.scheduleRetry(); throw error; }
  }

  async onTopDeleted(rootId: string, mounted = false): Promise<'left' | 'kept'> {
    if (mounted) return 'kept';
    const root = this.requiredRoot(rootId);
    if (root.role === 'owner') {
      await this.api.trashRoot(rootId);
      return 'kept';
    }
    return this.leave(rootId, true);
  }

  async leave(rootId: string, topDeleted = false): Promise<'left' | 'kept'> {
    this.checkActive();
    const root = this.requiredRoot(rootId);
    if (root.role === 'owner') return 'kept';
    const signal = this.lifecycle.signal;
    const message = `Leave ‘${root.name}’?`;
    const back = { id: 'move-back', label: 'Move back' };
    const online = this.engine.leaveOnline(rootId);
    const choice = await this.prompt({ message, signal, actions: online
      ? [{ id: 'leave', label: 'Leave', warning: true }, back] : [back] });
    let proceed = online && choice === 'leave';
    while (proceed && !signal.aborted) {
      const result = await this.tryLeave(root, message, back);
      if (result === 'left' || result === 'kept') return result;
      if (result === 'changed') continue;
      if (result === 'cancelled' || signal.aborted) break;
      // Retry may have resolved a lost reply before a new drain was needed.
      if (!this.engine.rootRecord(rootId)) return 'left';
      const retry = result === 'failed' && this.engine.leaveOnline(rootId);
      const next = await this.prompt({ signal, message: result === 'offline' ? message : `Could not leave ${root.name}. Try again.`,
        actions: retry ? [back, { id: 'retry', label: 'Retry' }] : [back] });
      proceed = retry && next === 'retry';
    }
    if (topDeleted && !signal.aborted && this.engine.rootRecord(rootId)?.state === 'active') {
      await this.engine.restoreRoot(rootId);
    }
    return 'kept';
  }

  private async waitForLeave(rootId: string, message: string, back: RootActionChoice): Promise<LeaveReadiness | null> {
    const signal = this.lifecycle.signal;
    const wait = new AbortController();
    const abort = () => wait.abort();
    signal.addEventListener('abort', abort);
    // The decision modal closes on click. This one stays cancellable even for
    // folder-only work, which has no file count to display.
    const progress = new AbortController();
    let update: ((message: string) => void) | undefined;
    const closed = this.prompt({ message, signal: progress.signal, actions: [back],
      onProgress: (setMessage) => {
        update = setMessage;
        return () => { update = undefined; };
      },
    }).then(() => { if (!progress.signal.aborted) abort(); });
    let readiness: LeaveReadiness;
    try {
      readiness = await this.engine.prepareLeave(rootId, (count) => {
        if (count > 0) update?.(`Uploading ${count} changes…`);
      }, wait.signal);
    } catch (error) {
      if (wait.signal.aborted) return null;
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      progress.abort();
      await closed;
    }
    return wait.signal.aborted ? null : readiness;
  }

  private async tryLeave({ rootId, name }: RootRecord, message: string, back: RootActionChoice):
    Promise<LeaveOutcome | 'changed' | 'cancelled' | 'offline' | 'failed'> {
    const signal = this.lifecycle.signal;
    let readiness: LeaveReadiness | null;
    try { readiness = await this.waitForLeave(rootId, message, back); }
    catch { return 'failed'; }
    if (!readiness) return 'cancelled';
    if (readiness.state === 'offline') return 'offline';
    let committed = false;
    try {
      if (readiness.state === 'blocked') {
        const discard = await this.prompt({ message, signal,
          actions: [{ id: 'leave-anyway', label: 'Leave anyway', warning: true }, back] });
        if (discard !== 'leave-anyway') return 'cancelled';
      }
      if (signal.aborted) return 'cancelled';
      const claim = this.coordinator.claim(rootId);
      let acknowledged = false;
      try {
        const outcome = await this.engine.postLeave(rootId, async () => {
          claim.checkActive();
          await this.api.leave(rootId);
          acknowledged = true;
        });
        if (outcome === 'changed') return outcome;
        committed = outcome === 'left';
        return committed || acknowledged ? outcome : 'failed';
      } catch (error) {
        if (!acknowledged) return 'failed';
        committed = true;
        throw new Error(`You left ${name}, but cleanup on this device did not finish. Restart Obsidian to try again.`,
          { cause: error });
      } finally { claim.complete(); }
    } finally { await this.engine.finishLeave(rootId, committed); }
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
    this.checkActive();
    const [since, inbox] = await Promise.all([this.registry.stopVersions(), this.api.myInvitations()]);
    const invitation = inbox.invitations.find((item) => item.id === id);
    this.checkActive();
    if (invitation === undefined) throw new Error('Invitation is no longer available');
    const claims: RootActionClaim[] = [];
    try {
      for (const rootId of [invitation.vaultId, ...invitation.companions.map((companion) => companion.rootId)]) {
        claims.push(this.coordinator.claim(rootId));
      }
      const claim = claims[0]!;
      const { vault } = await this.api.acceptInvitation(id);
      claim.checkActive();
      if (vault.id !== invitation.vaultId) throw new Error('Accepted root does not match invitation');
      const roots = await this.api.listRoots();
      claim.checkActive();
      const info = roots.find((root) => root.id === vault.id);
      if (info === undefined) throw new Error('Accepted root is not visible to this account');
      const companions = invitation.companions
        .map(({ rootId }) => roots.find((root) => root.id === rootId))
        .filter((root): root is RootInfo => root !== undefined);
      // C10: a nested root whose parent is held here is mounted at its mount node, never placed. Mounting also
      // keeps a record that is still waiting for adoption.
      const mounted = (root: RootInfo): boolean =>
        root.parent !== null && this.engine.rootRecord(root.parent.rootId) !== null;
      for (const root of [info, ...companions]) {
        if (!mounted(root)) continue;
        await this.engine.mountRoot(root, since);
        claim.checkActive();
      }
      // A group lands flat in one folder; a single share lands directly under Shared with me.
      const loose = companions.filter((root) => !mounted(root));
      const placed = [...(mounted(info) ? [] : [info]), ...loose];
      const folder = loose.length === 0 ? null : await this.groupFolder(info, placed, () => claim.checkActive());
      // A mounted lead answers with the engine's record; until its mount is discovered, with the accepted root.
      let record = this.engine.rootRecord(info.id) ?? this.engine.createRootRecord(info, '');
      const used = new Set<string>();
      if (!mounted(info)) {
        const resumed = await this.engine.resumeRegrant(info.id);
        claim.checkActive();
        const preferred = folder === null ? `Shared with me/${info.ownerName} · ${info.name}` : `${folder}/${info.name}`;
        const path = resumed?.path ?? await selectPlacement(this.engine, preferred, preferred, info.id, () => claim.checkActive());
        claim.checkActive();
        await this.api.putPlacement(info.id, path);
        claim.checkActive();
        record = resumed ?? this.engine.createRootRecord(info, path);
        if (!resumed) await this.engine.startRoot(record, since);
        claim.checkActive();
        used.add(pathKey(path));
      }
      if (folder !== null) {
        for (const companion of loose) {
          const place = await this.groupPlacement(`${folder}/${companion.name}`, companion.id, used, () => claim.checkActive());
          used.add(pathKey(place));
          await this.api.putPlacement(companion.id, place);
          claim.checkActive();
          await this.engine.startRoot(this.engine.createRootRecord(companion, place), since);
          claim.checkActive();
        }
      }
      for (const held of claims) held.complete();
      return record;
    } catch (error) { for (const held of claims) held.cancel(); throw error; }
  }

  /** The first `Shared with me/{owner} · {note}` folder (keep-both on collision) where every placed group file fits. */
  private async groupFolder(lead: RootInfo, placed: readonly RootInfo[], check: () => void): Promise<string> {
    const base = `Shared with me/${groupFolderName(lead.ownerName, lead.kind === 'folder' ? lead.name : noteBasename(lead.name))}`;
    for (let ordinal = 1; ; ordinal++) {
      const folder = ordinal === 1 ? base : `${base} (${ordinal})`;
      let free = true;
      for (const root of placed) {
        free = await this.engine.placementAvailable(`${folder}/${root.name}`, root.id);
        check();
        if (!free) break;
      }
      if (free) return folder;
    }
  }

  /** A file's path inside the group folder; two files with one name keep both. */
  private async groupPlacement(preferred: string, rootId: string, used: ReadonlySet<string>, check: () => void): Promise<string> {
    for (let ordinal = 1; ; ordinal++) {
      const candidate = ordinal === 1 ? preferred : `${preferred} (${ordinal})`;
      const free = !used.has(pathKey(candidate)) && await this.engine.placementAvailable(candidate, rootId);
      check();
      if (free) return candidate;
    }
  }

  async addRoots(rootIds: readonly string[]): Promise<RootRecord[]> {
    this.checkActive();
    const selected = new Set(rootIds);
    const claims: RootActionClaim[] = [];
    try {
      for (const id of selected) claims.push(this.coordinator.claim(id));
      const [since, roots, placements] = await Promise.all([
        this.registry.stopVersions(),
        this.api.listRoots(),
        this.api.listPlacements(),
      ]);
      this.checkActive();
      const accountPaths = new Map(placements.map(({ rootId, path }) => [rootId, path]));
      const added: RootRecord[] = [];
      for (const root of roots) {
        if (!selected.has(root.id) || this.engine.rootRecord(root.id) !== null) continue;
        const path = await selectPlacement(
          this.engine,
          accountPaths.get(root.id) ?? root.name,
          root.name,
          root.id,
          () => this.checkActive(),
        );
        this.checkActive();
        const record = this.engine.createRootRecord(root, path);
        await this.engine.startRoot(record, since);
        this.checkActive();
        added.push(record);
      }
      for (const claim of claims) claim.complete();
      return added;
    } catch (error) { for (const claim of claims) claim.cancel(); throw error; }
  }

  private async bindExisting(info: RootInfo, path: string, since: StopVersions): Promise<RootRecord | null> {
    const claim = this.coordinator.claim(info.id);
    let provisional = false;
    try {
      if (this.engine.rootRecord(info.id) !== null) {
        const record = this.engine.createRootRecord(info, path);
        await this.engine.startRoot(record, since);
        claim.checkActive();
        claim.complete();
        return record;
      }
      const record = this.engine.createRootRecord(info, path, 'setting-up');
      const plan = await this.engine.planRootBinding(record);
      claim.checkActive();
      await this.api.putPlacement(info.id, path);
      claim.checkActive();
      provisional = true;
      const result = await this.engine.bindRoot(record, plan, () => undefined, since);
      claim.checkActive();
      if (result.blocked) { claim.complete(); return null; }
      if (!result.committed) throw new Error('Akashic folder setup was interrupted');
      claim.complete();
      return { ...record, state: 'active' };
    } catch (error) {
      try { if (provisional) await this.engine.rollbackRootSetup(info.id); }
      finally { claim.cancel(); }
      throw error;
    }
  }

  private checkActive(): void {
    if (this.retired) throw new Error('Root action lifecycle ended');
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
    this.checkActive();
    let unresolved = false;
    for (const { rootId, rel } of await this.registry.pendingLocalItems()) {
      this.checkActive();
      try { await this.finishLocalItem(rootId, rel); }
      catch { this.checkActive(); unresolved = true; }
    }
    // Discovery retains only root IDs. Pending values can change while earlier roots await I/O.
    const rootIds = (await this.registry.roots()).filter((root) => root.pendingPlacement !== undefined).map(({ rootId }) => rootId);
    for (const rootId of rootIds) {
      if (this.engine.rootRecord(rootId) === null) { unresolved = true; continue; }
      try { await this.queuePlacementSync(rootId); }
      catch { this.checkActive(); unresolved = true; }
    }
    if (unresolved) this.scheduleRetry();
  }

  private async queueLocalJob(rootId: string, rel: string, action: () => Promise<void>): Promise<void> {
    const key = `${rootId}:${pathKey(rel)}`;
    const previous = this.localJobs.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(action);
    this.localJobs.set(key, pending);
    try { await pending; }
    finally { if (this.localJobs.get(key) === pending) this.localJobs.delete(key); }
  }

  private finishLocalItem(rootId: string, rel: string): Promise<void> {
    return this.queueLocalJob(rootId, rel, async () => {
      this.checkActive();
      // A queued opposite action may have completed since retry discovery.
      const pending = (await this.registry.pendingLocalItems()).find((item) =>
        item.rootId === rootId && pathKey(item.rel) === pathKey(rel));
      const root = this.engine.rootRecord(rootId);
      if (pending?.including && (root === null || root.role === 'viewer')) {
        await this.registry.cancelInclude(rootId, pending.rel);
        this.checkActive();
        await this.engine.refreshPlacements();
        return;
      }
      this.checkLocalWrite(rootId);
      if (pending?.including) await this.commitInclude(rootId, pending.rel);
      else if (pending !== undefined) await this.commitLocalItem(rootId, pending.rel, pending.preparing === true);
    });
  }

  private checkLocalWrite(rootId: string): void {
    this.checkActive();
    if (this.requiredRoot(rootId).role === 'viewer') throw new Error('Write access is required');
  }

  private async commitInclude(rootId: string, rel: string): Promise<void> {
    this.checkLocalWrite(rootId);
    if (this.requiredRoot(rootId).kind !== 'folder' || rel === '') throw new Error('Include requires an item below a folder root');
    if (await this.engine.hasPendingLocalDelete(rootId, rel)) throw new PendingLocalDeleteError();
    this.checkLocalWrite(rootId);
    const includeId = await this.registry.beginInclude(rootId, rel);
    this.checkLocalWrite(rootId);
    await this.engine.includeLocalSubtree(rootId, rel, includeId);
    this.checkLocalWrite(rootId);
    await this.registry.completeInclude(rootId, rel, includeId);
    this.checkLocalWrite(rootId);
  }

  private async commitLocalItem(rootId: string, rel: string, preparing: boolean): Promise<void> {
    this.checkActive();
    for (;;) {
      if (preparing) await this.engine.prepareLocalSubtree(rootId, rel);
      this.checkActive();
      if (this.requiredRoot(rootId).role === 'viewer') throw new Error('Write access is required');
      const result = await this.engine.commitLocalSubtree(rootId, rel, preparing);
      if (result === 'refused') return;
      if (result) break;
      this.checkActive();
    }
    this.checkActive();
    await this.registry.completeLocalItem(rootId, rel);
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
    let failure: { intentId: string; error: unknown } | undefined;
    try {
      while (job.dirty) {
        job.dirty = false;
        const pending = (await this.registry.roots()).find((root) => root.rootId === rootId)?.pendingPlacement;
        this.checkActive();
        if (pending === undefined || this.engine.rootRecord(rootId) === null) continue;
        const refresh = pending.reconcile === 'published' || pending.reconcile === 'failed';
        // The read found no competing placement. Leave this write for the usual retry timer.
        if (!refresh && failure?.intentId === pending.intentId && !job.dirty) throw failure.error;
        try {
          if (refresh) {
            const placement = (await this.api.listPlacements()).find((row) => row.rootId === rootId);
            this.checkActive();
            await this.engine.finishPlacementRefresh(rootId, pending.intentId, placement?.path);
          } else {
            failure = undefined;
            await this.publishPlacement(rootId, pending);
          }
        } catch (error) {
          this.checkActive();
          const current = (await this.registry.roots()).find((root) => root.rootId === rootId)?.pendingPlacement;
          if (current?.intentId === pending.intentId && !job.dirty) {
            if (refresh || current.reconcile !== 'failed') throw error;
            // A lost reply still needs the deferred GET before reporting the failure.
            failure = { intentId: pending.intentId, error };
          }
        }
        // Completion only clears the sent ID; drain any newer durable intent, even after a failure.
        job.dirty = true;
      }
      if (failure) throw failure.error;
    } finally {
      // Remove the job before yielding so a newly staged move cannot join a finished drain.
      this.placementJobs.delete(rootId);
    }
  }

  private async publishPlacement(rootId: string, pending: PendingPlacement): Promise<void> {
    let published = false;
    let confirmedPath: string | undefined;
    try {
      await this.api.putPlacement(rootId, pending.path);
      confirmedPath = pending.path;
      if (pending.name !== undefined) await this.api.renameRoot(rootId, pending.name);
      published = true;
    } finally {
      this.coordinator.placementSettled(rootId);
      await this.engine.completePlacement(rootId, pending.intentId, !published, confirmedPath);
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

export class RootActionModal extends Modal {
  private settled = false;
  private unsubscribe?: () => void;
  private readonly abort = () => this.finish(null);

  constructor(
    app: App,
    private readonly request: RootActionPromptRequest,
    private readonly settle: (choice: string | null) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    if (this.request.signal?.aborted) return this.abort();
    this.request.signal?.addEventListener('abort', this.abort);
    this.setTitle(this.request.message);
    this.unsubscribe = this.request.onProgress?.((message) => this.setTitle(message));
    this.contentEl.empty();
    if (this.request.paths?.length) {
      const list = this.contentEl.createEl('ol', { cls: 'akashic-linked-paths' });
      for (const path of this.request.paths) {
        list.createEl('li').createEl('bdi', { cls: 'akashic-attachment-path', text: path });
      }
    }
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
    this.request.signal?.removeEventListener('abort', this.abort);
    this.unsubscribe?.();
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
