import { MarkdownView, Notice, TFile, type App } from 'obsidian';
import { YSyncConfig } from 'y-codemirror.next';
import * as Y from 'yjs';

import { TEXT_KEY } from '@akashic-records/sync-shared';
import { defaultClock } from '../client/connection';
import type { SyncApi } from './api';
import {
  companionAccess, companionFile, companionLeads, companionNote, isAttachment, matchesNode, noteBasename, sharingRoot,
  type CompanionFile, type CompanionNode,
} from './companions';
import type { SyncEngine } from './engine';
import { SplitBusyError, UncommittedFileError, type RootActionPrompt, type RootActions } from './rootActions';

interface LinkedFilesHost {
  app: App;
  engine: SyncEngine;
  api: SyncApi;
  actions: RootActions;
  baseline: (note: TFile) => ReadonlySet<string> | undefined;
  current: (rootId: string) => boolean;
  prompt: RootActionPrompt;
}

interface Destination {
  file: TFile;
  path: string;
  rootId: string;
  nodeId: string | null;
}

interface Link {
  target: Destination | null;
  checked?: { item: CompanionFile; committed: boolean };
  expires?: number;
  readFailures?: number;
  readAfter?: number;
  splitRootId?: string;
}

interface Note {
  edited: boolean;
  source: CompanionNode;
  last: Set<string>;
  paths: Set<string>;
  pending: Map<string, Link>;
  pins: Map<string, Destination | null>;
  paused?: Batch;
}

interface UnboundEdit {
  nodeId?: string;
  baseline: ReadonlySet<string> | undefined;
  text: string;
  indexed?: { links: ReadonlySet<string>; revision: number };
}

interface Batch {
  state: Note;
  text: string;
  revision: number;
  failures: number;
  retryAfter?: number;
  batchUntil?: number;
  timer: unknown;
  running?: boolean;
  wake?: boolean;
}

const RETRY_MS = [1_000, 2_000, 4_000];
const MAX_BATCH_WAIT_MS = 5_000;
const RESOLUTION_WINDOW_MS = 30_000;

function subject(files: readonly CompanionFile[]): string {
  const names = files.map((file) => file.path);
  if (names.length <= 2) return names.join(' and ');
  return names.slice(0, -1).join(', ') + ', and ' + names.at(-1)!;
}

function linkpaths(links: Iterable<string> = []): Set<string> {
  const paths = new Set<string>();
  for (const link of links) {
    const path = link.split('#')[0];
    if (path) paths.add(path);
  }
  return paths;
}

/** One account generation. Only a fresh Obsidian index can add or remove an offer. */
export class LinkedFiles {
  private readonly clock = defaultClock();
  private readonly notes = new WeakMap<TFile, Note>();
  private readonly unbound = new WeakMap<TFile, UnboundEdit>();
  private readonly handled = new Map<string, Set<string>>();
  private readonly batches = new Map<TFile, Batch>();
  private readonly readRetries = new Map<TFile, unknown>();
  private queue = Promise.resolve();
  private stopped = false;

  constructor(private readonly host: LinkedFilesHost) {}

  /** Disk ingestion alone cannot distinguish typing from a peer's save. */
  unboundEdit(path: string, text: string): void {
    const note = this.host.app.vault.getAbstractFileByPath(path);
    if (this.stopped || !(note instanceof TFile) || note.extension.toLowerCase() !== 'md') return;
    const source = companionNote(this.host.engine, path);
    const previous = this.notes.get(note);
    if (!source && !previous && !sharingRoot(this.host.engine, path)) return;
    const edit = this.unbound.get(note);
    const baseline = edit ? edit.baseline : this.host.baseline(note);
    this.unbound.set(note, { nodeId: source?.nodeId ?? previous?.source.nodeId, baseline, text });
    this.cancel(note);
    const state = source ? this.state(note, source) : previous;
    if (state) {
      state.edited = true;
      this.pinNames(state, text);
    }
  }

  /** Observe the shared document once, before the provider connects. Mirrors don't write back into Yjs. */
  watch(path: string, nodeId: string, doc: Y.Doc): void {
    const note = this.host.app.vault.getAbstractFileByPath(path);
    if (!(note instanceof TFile) || note.extension.toLowerCase() !== 'md') return;
    const stateForEdit = (editing: boolean) => {
      const source = companionNote(this.host.engine, note.path);
      if (source?.nodeId !== nodeId || !this.host.current(source.rootId)) return null;
      const state = this.state(note, source);
      if (state) return state;
      // An attached document can precede startup resolution. Retry on the first
      // edit instead of recording an unavailable baseline as an empty note.
      const baseline = this.host.baseline(note);
      return baseline || editing ? this.seed(note, source, baseline) : null;
    };
    const text = doc.getText(TEXT_KEY);
    const resume = () => {
      const edit = this.unbound.get(note);
      if (edit?.indexed && edit.indexed.revision === this.host.engine.fileRevision(note.path) && text.toJSON() === edit.text) {
        this.changed(note, edit.text, edit.indexed.links);
      }
    };
    stateForEdit(false);
    resume();
    text.observe((event, transaction) => {
      if (this.stopped) return;
      const batch = this.batches.get(note);
      if (batch) batch.state.paused = batch;
      this.cancel(note);
      // Only a fresh index closes the edit window. A peer cannot supply our local binding.
      const origin: unknown = transaction.origin;
      const editor = origin instanceof YSyncConfig || origin instanceof Y.UndoManager &&
        [...origin.trackedOrigins].some((binding) => binding instanceof YSyncConfig && binding.ytext === text);
      const state = stateForEdit(transaction.local && editor);
      // Undo can restore the indexed document without another save or changed event.
      if (state?.paused && state.paused.revision === this.host.engine.fileRevision(note.path) &&
        text.toJSON() === state.paused.text) {
        this.schedule(note, { ...state.paused, running: false, wake: false });
        delete state.paused;
        state.edited = false;
        state.pins.clear();
        return;
      }
      if (!state || !transaction.local || !editor) {
        resume();
        return;
      }
      state.edited = true;
      // Freeze identities before indexing can race a rename or new namesake.
      // These hints can only veto a target. They never add a candidate.
      for (const { insert } of event.delta) {
        if (typeof insert !== 'string' || !/[!\])]/.test(insert)) continue;
        this.pinNames(state, insert.includes('![') ? insert : text.toJSON());
      }
    });
  }

  private pinNames(state: Note, text: string): void {
    for (const match of text.matchAll(/!\[\[([^\]|\n#]+)|!\[[^\]\n]*\]\(<?([^>\n)#]+)/g)) {
      let path = match[1];
      if (!path) {
        try { path = decodeURIComponent(match[2]!); } catch { continue; }
      }
      if (!state.pins.has(path)) state.pins.set(path, this.pin(state.source, path));
    }
  }

  private state(note: TFile, source: CompanionNode): Note | null {
    const state = this.notes.get(note);
    // A rename preserves the TFile and node. Resolve future links relative to the new source.
    if (state?.source.nodeId === source.nodeId && state.source.rootId === source.rootId &&
      state.source.path !== source.path) state.source = source;
    const edit = this.unbound.get(note);
    if (edit && (edit.nodeId === undefined || edit.nodeId === source.nodeId)) {
      edit.nodeId = source.nodeId;
      if (state?.source.nodeId === source.nodeId && state.source.path === source.path) state.source = source;
      else {
        const seeded = this.seed(note, source, edit.baseline);
        seeded.edited = true;
        this.pinNames(seeded, edit.text);
        return seeded;
      }
    } else if (edit) this.unbound.delete(note);
    return state?.source.nodeId === source.nodeId && state.source.rootId === source.rootId &&
      state.source.path === source.path ? state : null;
  }

  private seed(note: TFile, source: CompanionNode, links: Iterable<string> | undefined): Note {
    // With no baseline, ask about uncertain additions only if this device edits before indexing.
    this.cancel(note);
    const paths = linkpaths(links);
    const last = new Set<string>();
    for (const path of paths) {
      const id = this.pin(source, path)?.nodeId;
      if (id) last.add(id);
    }
    const state: Note = { source, edited: false, last, paths, pending: new Map(), pins: new Map() };
    this.notes.set(note, state);
    return state;
  }

  changed(note: TFile, data: string, links: ReadonlySet<string>): void {
    if (this.stopped || note.extension.toLowerCase() !== 'md') return;
    this.clearReadRetry(note);
    const text = data.replace(/\r\n/g, '\n');
    const revision = this.host.engine.fileRevision(note.path);
    if (revision === null) return;
    const edit = this.unbound.get(note);
    if (edit?.text === text) edit.indexed = { links, revision };
    const source = companionNote(this.host.engine, note.path);
    if (!source || !this.host.current(source.rootId)) return;
    const doc = this.host.engine.ydoc(source.nodeId);
    if (doc) {
      if (matchesNoteText(this.host.app, this.host.engine, note, source.nodeId, text)) this.evaluate(note, source, links, text, revision);
      return;
    }
    // An older index can arrive after a new save. Retry transient reads only
    // while this exact index, source node and account are still current.
    const current = () => this.current(note, source) && this.host.engine.fileRevision(note.path) === revision &&
      this.host.baseline(note) === links;
    const read = (attempt: number) => {
      this.readRetries.delete(note);
      if (!current()) return;
      void this.host.app.vault.read(note).then((disk) => {
        if (data === disk && current() && matchesNoteText(this.host.app, this.host.engine, note, source.nodeId, text)) {
          this.evaluate(note, source, links, text, revision);
        }
      }, () => {
        const delay = RETRY_MS[attempt];
        if (delay !== undefined && current()) {
          this.readRetries.set(note, this.clock.setTimeout(() => read(attempt + 1), delay));
        }
      });
    };
    read(0);
  }

  private clearReadRetry(note: TFile): void {
    if (this.readRetries.has(note)) this.clock.clearTimeout(this.readRetries.get(note));
    this.readRetries.delete(note);
  }

  private evaluate(note: TFile, source: CompanionNode, links: ReadonlySet<string>, text: string, revision: number): void {
    const state = this.state(note, source);
    if (!state) {
      this.seed(note, source, links);
      return;
    }
    const previous = this.batches.get(note);
    const paths = linkpaths(links);
    const last = new Set<string>();
    const pending = new Map<string, Link>();
    const byFile = new Map<TFile | string, Link>();
    for (const link of state.pending.values()) {
      if (!link.target) continue;
      const { file, path, nodeId } = link.target;
      byFile.set(file, link);
      // A rewritten link may precede both link resolution and tree publication.
      // Names only carry a pin forward. attachment() requires the same object and node.
      if (nodeId && file.path !== path) {
        byFile.set(file.path, link);
        byFile.set(file.name, link);
      }
    }
    for (const path of paths) {
      const target = this.pin(source, path);
      const id = target?.nodeId;
      if (id) last.add(id);
      const existing = state.pending.get(path) ?? byFile.get(target?.file ?? path);
      if (existing) {
        pending.set(path, existing);
        continue;
      }
      // A previously indexed link changing its resolution isn't a new embed.
      if (!state.edited || state.paths.has(path) || id && state.last.has(id)) continue;
      pending.set(path, { target: state.pins.get(path) ?? target });
    }
    state.edited = false;
    delete state.paused;
    state.pins.clear();
    state.paths = paths;
    state.last = last;
    state.pending = pending;
    // A save can be indexed on disk before the first attach. Keep its evidence
    // until ingestion can resume the offer against the live document.
    if (!pending.size || this.host.engine.ydoc(source.nodeId)) this.unbound.delete(note);
    this.cancel(note);
    if (pending.size) this.schedule(note, { state, text, revision, timer: null, failures: 0, batchUntil: previous?.batchUntil });
  }

  /** Upload, link resolution and metadata can finish in any order. */
  retry(path?: string): void {
    for (const [note, batch] of this.batches) {
      if (batch.retryAfter !== undefined) continue;
      if (![...batch.state.pending.values()].some(({ target, checked }) =>
        (path === undefined || target?.path === path || target?.file.path === path) &&
        (!checked || !checked.item.current()))) continue;
      if (batch.running) batch.wake = true;
      else if (batch.batchUntil !== undefined || batch.timer === null ||
        [...batch.state.pending.values()].some((link) => link.expires !== undefined || link.readAfter !== undefined)) {
        this.schedule(note, batch, 0);
      }
    }
  }

  reconnect(): void {
    for (const [note, batch] of this.batches) {
      if (!batch.failures) continue;
      batch.failures = 0;
      delete batch.retryAfter;
      this.schedule(note, batch);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const note of this.readRetries.keys()) this.clearReadRetry(note);
    for (const note of this.batches.keys()) this.cancel(note);
  }

  private cancel(note: TFile): void {
    this.clearReadRetry(note);
    const batch = this.batches.get(note);
    if (batch) this.clock.clearTimeout(batch.timer);
    this.batches.delete(note);
  }

  private schedule(note: TFile, batch: Batch, delay = 350): void {
    this.clock.clearTimeout(batch.timer);
    this.batches.set(note, batch);
    batch.timer = this.clock.setTimeout(() => {
      batch.timer = null;
      batch.running = true;
      this.queue = this.queue.then(async () => {
        if (this.batches.get(note) !== batch) return;
        try {
          await this.offer(note, batch);
        } catch (error) {
          if (this.current(note, batch.state.source) && !(error instanceof SplitBusyError)) {
            new Notice('Could not share linked files.');
          }
        } finally {
          batch.running = false;
          if (this.batches.get(note) === batch) {
            if (!batch.state.pending.size || !this.current(note, batch.state.source)) this.cancel(note);
            else if (batch.wake && batch.retryAfter === undefined) this.schedule(note, batch, 0);
            else if (batch.timer === null) {
              let next = batch.retryAfter ?? Infinity;
              for (const link of batch.state.pending.values()) {
                next = Math.min(next, link.expires ?? Infinity);
                if (batch.retryAfter === undefined) next = Math.min(next, link.readAfter ?? Infinity);
              }
              if (Number.isFinite(next)) this.schedule(note, batch, Math.max(0, next - this.clock.monotonic()));
            }
            batch.wake = false;
          }
        }
      });
    }, delay);
  }

  private current(note: TFile, source: CompanionNode): boolean {
    const { app, engine, current } = this.host;
    return !this.stopped && current(source.rootId) && note.path === source.path &&
      app.vault.getAbstractFileByPath(note.path) === note && matchesNode(engine, source, 'note');
  }

  private resolve(source: CompanionNode, path: string): TFile | null {
    const { metadataCache, vault } = this.host.app;
    const file = metadataCache.getFirstLinkpathDest(path, source.path);
    return file && vault.getAbstractFileByPath(file.path) === file ? file : null;
  }

  private pin(source: CompanionNode, path: string): Destination | null {
    const file = this.resolve(source, path);
    if (!file || !isAttachment(file)) return null;
    const { engine } = this.host;
    const root = sharingRoot(engine, file.path);
    if (!root || root.rootId === source.rootId) return null;
    return { file, path: file.path, rootId: root.rootId, nodeId: engine.shareableNodeId(file.path, 'file') };
  }

  private async attachment(state: Note, path: string, link: Link): Promise<CompanionFile | 'waiting' | 'unresolved' | null> {
    if (link.readAfter !== undefined && this.clock.monotonic() < link.readAfter) return 'waiting';
    delete link.readAfter;
    const { engine } = this.host;
    const file = this.resolve(state.source, path);
    if (!file) return link.target && link.target.file.path === link.target.path ? null : 'unresolved';
    const target = link.target ??= this.pin(state.source, path);
    if (!target || file !== target.file) return null;
    if (file.path !== target.path) {
      // The vault object moves before the tree publishes its new path.
      if (!target.nodeId || sharingRoot(engine, file.path)?.rootId !== target.rootId) return null;
      const moved = engine.shareableNodeId(file.path, 'file');
      if (!moved) return 'unresolved';
      if (moved !== target.nodeId) return null;
      target.path = file.path;
    }
    const root = sharingRoot(engine, target.path);
    if (!root) return link.splitRootId ? 'waiting' : null;
    if (root.rootId !== target.rootId &&
      (root.rootId !== link.splitRootId || root.mount?.parentRootId !== target.rootId)) return null;
    const badge = engine.badgeFor(target.path)?.badge;
    if (badge === 'too-large' || badge === 'not-synced') return null;
    const id = engine.shareableNodeId(target.path, 'file');
    if (!id && link.splitRootId) return 'waiting';
    if (target.nodeId && target.nodeId !== id) return null;
    target.nodeId ??= id;
    if (!target.nodeId) return 'unresolved';
    delete link.expires;
    state.last.add(target.nodeId);
    // Discovery hashes each stable pair of local and committed revisions once.
    // A transfer without a committed version waits without reading any bytes.
    if (link.checked?.item.rootId === root.rootId && link.checked.item.current()) {
      return link.checked.committed ? link.checked.item : 'waiting';
    }
    delete link.checked;
    const item = companionFile(engine, file);
    if (!item) return 'waiting';
    if (item.nodeId !== target.nodeId) return null;
    try {
      const committed = await engine.fileContentCommitted(item.path, item.nodeId);
      delete link.readFailures;
      if (!item.current()) return 'waiting';
      link.checked = { item, committed };
      return committed ? item : 'waiting';
    } catch {
      const failures = link.readFailures ?? 0;
      const delay = RETRY_MS[failures];
      if (delay === undefined) return null;
      link.readFailures = failures + 1;
      link.readAfter = this.clock.monotonic() + delay;
      return 'waiting';
    }
  }

  private async offer(note: TFile, batch: Batch): Promise<void> {
    const { state } = batch;
    const { source, pending } = state;
    const { engine, api, actions, app } = this.host;
    // Retire every expired link before any I/O, even while people lookups are paused.
    const now = this.clock.monotonic();
    for (const [path, link] of pending) {
      if (link.expires !== undefined && now >= link.expires) pending.delete(path);
    }
    if (batch.retryAfter !== undefined && now < batch.retryAfter) return;
    // A retry that finds only uploading files must allow the next upload notification.
    delete batch.retryAfter;
    const fresh = (index: Batch) => this.batches.get(note) === index && index.state === state &&
      this.current(note, source) && engine.fileRevision(note.path) === index.revision &&
      matchesNoteText(app, engine, note, source.nodeId, index.text);
    const handled = this.handled.get(source.nodeId) ?? new Set<string>();
    const ready = new Map<string, { item: CompanionFile; link: Link; path: string }>();
    let waiting = false;
    for (const [path, link] of pending) {
      const result = await this.attachment(state, path, link);
      if (this.batches.get(note) !== batch) return;
      if (result === 'unresolved') {
        link.expires ??= this.clock.monotonic() + RESOLUTION_WINDOW_MS;
        waiting = true;
        continue;
      }
      delete link.expires;
      if (result === 'waiting') waiting = true;
      else if (!result || handled.has(result.nodeId)) pending.delete(path);
      else ready.set(result.nodeId, { item: result, link, path });
    }
    if (!ready.size) return;
    if (waiting) {
      const now = this.clock.monotonic();
      batch.batchUntil ??= now + MAX_BATCH_WAIT_MS;
      if (now < batch.batchUntil) {
        this.schedule(note, batch, batch.batchUntil - now);
        return;
      }
    }
    const verifyText = async () => {
      const latest = this.batches.get(note);
      return !!latest && fresh(latest) && matchesSavedText(app, note, latest.text);
    };
    const lookup = async () => {
      if (!fresh(batch) || !await verifyText() || !fresh(batch)) return null;
      const files = [...ready.values()].map(({ item }) => item);
      const candidates = await companionAccess(engine, { ...source, verifyText }, files, async (id) => {
        if (!fresh(batch)) throw new Error('Akashic account changed');
        return (await api.people(id)).people;
      });
      return candidates.length && !await verifyText() ? null : candidates;
    };
    const marked = await lookup().catch(() => {
      if (!fresh(batch)) return null;
      const delay = RETRY_MS[batch.failures++];
      batch.retryAfter = delay === undefined ? Infinity : this.clock.monotonic() + delay;
      return null;
    });
    if (!marked || !fresh(batch)) return;
    batch.failures = 0;
    const items = marked.filter((item) => !item.shared);
    // Keep ownership in pending until the user responds. A newer index may carry the
    // same links forward, but cannot substitute a different destination for this offer.
    const active = () => {
      const latest = this.batches.get(note);
      if (!latest || !fresh(latest) || state.pending.size !== pending.size ||
        [...pending].some(([path, link]) => state.pending.get(path) !== link)) return false;
      return items.every((item) => {
        const entry = ready.get(item.nodeId)!;
        const file = this.resolve(source, entry.path);
        if (state.pending.get(entry.path) !== entry.link || !file ||
          file !== entry.link.target?.file || file.path !== item.path) return false;
        if (!item.current()) throw new UncommittedFileError();
        return true;
      });
    };
    const release = (ids: Set<string>) => {
      for (const [path, link] of state.pending) {
        const id = link.target?.nodeId;
        if (id && ids.has(id) && pending.get(path) === link) state.pending.delete(path);
      }
    };
    const offered = new Set(items.map((item) => item.nodeId));
    release(new Set([...ready.keys()].filter((id) => !offered.has(id))));
    if (!items.length) return;
    try {
      const leads = companionLeads(engine, source.rootId);
      const unchanged = () => active() && items.every((item) => matchesNode(engine, item, 'file'));
      if (!unchanged() || !items.every((item) => item.grantFrom.every((id) => leads.has(id)))) return;
      const choice = await this.host.prompt({
        message: `Share ${subject(items)} with the people who have ${noteBasename(note.name)}?`,
        actions: [{ id: 'share', label: 'Share' }, { id: 'skip', label: 'Not now' }],
      });
      if (choice === 'share') {
        if (!unchanged()) {
          // Re-evaluate surviving files even if only the destination changed.
          batch.wake = true;
          return;
        }
        // A stalled upload can become eligible without another index event.
        if (waiting) {
          for (const [path, link] of pending) {
            if (link.target?.nodeId && offered.has(link.target.nodeId)) continue;
            const item = await this.attachment(state, path, link);
            if (!active()) return;
            if (item && typeof item === 'object' && !handled.has(item.nodeId)) {
              batch.wake = true;
              return;
            }
          }
        }
        const revision = engine.fileRevision(note.path);
        await actions.shareCompanions(source.rootId, items, () => engine.fileRevision(note.path) === revision && active());
      }
      release(offered);
      if (choice !== 'share' && choice !== 'skip') return;
      for (const id of offered) handled.add(id);
      this.handled.set(source.nodeId, handled);
    } catch (error) {
      if (error instanceof UncommittedFileError) {
        for (const item of items) {
          const link = ready.get(item.nodeId)!.link;
          delete link.checked;
          const split = actions.companionSplit(item);
          if (split) link.splitRootId = split;
        }
        if (this.batches.get(note) === batch) this.schedule(note, batch);
        return;
      }
      if (this.batches.get(note) === batch) release(offered);
      throw error;
    }
  }
}

export async function matchesSavedText(app: App, note: TFile, text: string): Promise<boolean> {
  return (await app.vault.read(note)).replace(/\r\n/g, '\n') === text;
}

/** A save can be older than both the shared document and the active editor. */
export function matchesNoteText(app: App, engine: SyncEngine, note: TFile, nodeId: string, text: string): boolean {
  const doc = engine.ydoc(nodeId);
  if (doc && doc.getText(TEXT_KEY).toJSON() !== text) return false;
  let matches = true;
  app.workspace.iterateAllLeaves(({ view }) => {
    if (view instanceof MarkdownView && view.file === note && view.getMode() === 'source' &&
      view.editor.getValue().replace(/\r\n/g, '\n') !== text) matches = false;
  });
  return matches;
}
