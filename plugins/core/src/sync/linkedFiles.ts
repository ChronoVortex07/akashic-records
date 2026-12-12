import { MarkdownView, Notice, TFile, type App, type CachedMetadata } from 'obsidian';
import { YSyncConfig } from 'y-codemirror.next';
import type * as Y from 'yjs';

import { TEXT_KEY } from '@akashic-records/sync-shared';
import { defaultClock } from '../client/connection';
import { SyncApiError, type SyncApi } from './api';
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
  current: (rootId: string) => boolean;
  automatic: () => boolean;
  enable: () => Promise<void>;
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
  silent: boolean;
}

interface Ready {
  item: CompanionFile;
  mtime: number;
  size: number;
}

interface Note {
  source: CompanionNode;
  last: Set<string>;
  paths: Set<string>;
  pending: Map<string, Link>;
  pins: Map<string, Destination | null>;
}

interface Batch {
  state: Note;
  text: string;
  mtime: number;
  failures: number;
  batchUntil?: number;
  timer: unknown;
  running?: boolean;
  wake?: boolean;
}

const LOOKUP_RETRY_MS = [1_000, 2_000, 4_000];
const MAX_BATCH_WAIT_MS = 5_000;

function linkpaths(cache: CachedMetadata): Set<string> {
  const paths = new Set<string>();
  for (const { link } of cache.embeds ?? []) {
    const path = link.split('#')[0];
    if (path) paths.add(path);
  }
  return paths;
}

/** One account generation. Only a fresh Obsidian index can add or remove an offer. */
export class LinkedFiles {
  private readonly clock = defaultClock();
  private readonly notes = new WeakMap<TFile, Note>();
  private readonly mixed = new WeakSet<TFile>();
  private readonly handled = new Map<string, Set<string>>();
  private readonly batches = new Map<TFile, Batch>();
  private queue = Promise.resolve();
  private stopped = false;

  constructor(private readonly host: LinkedFilesHost) {}

  /** Observe the shared document once, before the provider connects. Mirrors don't write back into Yjs. */
  watch(path: string, nodeId: string, doc: Y.Doc): void {
    const { vault, metadataCache } = this.host.app;
    const note = vault.getAbstractFileByPath(path);
    if (!(note instanceof TFile) || note.extension.toLowerCase() !== 'md') return;
    const stateForEdit = () => {
      const source = companionNote(this.host.engine, note.path);
      if (source?.nodeId !== nodeId || !this.host.current(source.rootId)) return null;
      return this.state(note, source) ?? this.seed(note, source, metadataCache.getFileCache(note));
    };
    stateForEdit();
    // Observe the whole document, including changes made before the tree is
    // ready. Only a fresh index closes the window. Y.applyUpdate is nonlocal
    // and a peer cannot supply this device's binding object over the wire.
    const local = (tr: Y.Transaction) => tr.local && tr.origin instanceof YSyncConfig;
    doc.on('update', (_update, _origin, _doc, transaction) => {
      if (this.stopped || local(transaction)) return;
      this.mixed.add(note);
      const state = this.notes.get(note);
      if (state) for (const link of state.pending.values()) link.silent = false;
    });
    const text = doc.getText(TEXT_KEY);
    text.observe((event, transaction) => {
      if (this.stopped) return;
      this.cancel(note);
      const state = stateForEdit();
      if (!state || !local(transaction)) return;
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
    return state?.source.nodeId === source.nodeId && state.source.rootId === source.rootId &&
      state.source.path === source.path ? state : null;
  }

  private seed(note: TFile, source: CompanionNode, cache: CachedMetadata | null): Note | null {
    if (!cache && note.stat.size !== 0) return null;
    this.cancel(note);
    const paths = linkpaths(cache ?? {});
    const last = new Set<string>();
    for (const path of paths) {
      const id = this.pin(source, path)?.nodeId;
      if (id) last.add(id);
    }
    const state: Note = { source, last, paths, pending: new Map(), pins: new Map() };
    this.notes.set(note, state);
    return state;
  }

  changed(note: TFile, data: string, cache: CachedMetadata): void {
    if (this.stopped || note.extension.toLowerCase() !== 'md') return;
    const source = companionNote(this.host.engine, note.path);
    if (!source || !this.host.current(source.rootId)) return;
    const text = data.replace(/\r\n/g, '\n');
    const mtime = note.stat.mtime;
    const doc = this.host.engine.ydoc(source.nodeId);
    if (doc) {
      if (this.matchesText(note, source, text)) this.evaluate(note, source, cache, text, mtime, true);
      return;
    }
    // No live document. Read the file itself, since an older metadata event
    // can arrive with the TFile's already-updated mtime.
    void this.host.app.vault.read(note).then((disk) => {
      if (data === disk && note.stat.mtime === mtime && this.current(note, source) &&
        this.matchesText(note, source, text)) this.evaluate(note, source, cache, text, mtime, false);
    }).catch(() => undefined);
  }

  private matchesText(note: TFile, source: CompanionNode, text: string): boolean {
    const doc = this.host.engine.ydoc(source.nodeId);
    if (doc && doc.getText(TEXT_KEY).toJSON() !== text) return false;
    let matches = true;
    this.host.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof MarkdownView && view.file === note && view.getMode() === 'source' &&
        view.editor.getValue().replace(/\r\n/g, '\n') !== text) matches = false;
    });
    return matches;
  }

  private evaluate(note: TFile, source: CompanionNode, cache: CachedMetadata, text: string, mtime: number, live: boolean): void {
    const state = this.state(note, source);
    const mixed = this.mixed.has(note);
    this.mixed.delete(note);
    if (!state) {
      this.seed(note, source, cache);
      return;
    }
    const previous = this.batches.get(note);
    const paths = linkpaths(cache);
    const last = new Set<string>();
    const pending = new Map<string, Link>();
    const byId = new Map([...state.pending.values()].map((link) => [link.target?.nodeId, link]));
    for (const path of paths) {
      const target = this.pin(source, path);
      const id = target?.nodeId;
      if (id) last.add(id);
      const existing = state.pending.get(path) ?? (id && byId.get(id));
      if (existing) {
        if (mixed || !id || !live && previous?.text !== text) existing.silent = false;
        pending.set(path, existing);
        continue;
      }
      // A previously indexed link changing its resolution isn't a new embed.
      if (state.paths.has(path) || id && state.last.has(id)) continue;
      const pin = state.pins.get(path);
      pending.set(path, { target: pin ?? target, silent: live && !mixed && !!id && pin?.nodeId === id });
    }
    state.pins.clear();
    state.paths = paths;
    state.last = last;
    state.pending = pending;
    this.cancel(note);
    if (pending.size) this.schedule(note, { state, text, mtime, timer: null, failures: 0, batchUntil: previous?.batchUntil });
  }

  /** Upload, link resolution and metadata can finish in any order. */
  retry(): void {
    for (const [note, batch] of this.batches) {
      if (batch.failures) continue;
      if (batch.running) batch.wake = true;
      else if (batch.batchUntil !== undefined || batch.timer === null) this.schedule(note, batch, 0);
    }
  }

  reconnect(): void {
    for (const [note, batch] of this.batches) {
      if (!batch.failures) continue;
      batch.failures = 0;
      this.schedule(note, batch);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const note of this.batches.keys()) this.cancel(note);
  }

  private cancel(note: TFile): void {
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
            else if (batch.wake && !batch.failures) this.schedule(note, batch, 0);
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

  private async attachment(state: Note, path: string, link: Link): Promise<Ready | 'waiting' | 'untracked' | null> {
    const { engine } = this.host;
    const file = this.resolve(state.source, path);
    if (!file) return link.target ? null : 'waiting';
    const target = link.target ??= this.pin(state.source, path);
    if (!target || file !== target.file || file.path !== target.path ||
      sharingRoot(engine, target.path)?.rootId !== target.rootId) return null;
    const badge = engine.badgeFor(target.path)?.badge;
    if (badge === 'too-large' || badge === 'not-synced') return null;
    const id = engine.shareableNodeId(target.path, 'file');
    if (target.nodeId && target.nodeId !== id) return null;
    target.nodeId ??= id;
    if (!target.nodeId) return 'untracked';
    state.last.add(target.nodeId);
    const item = companionFile(engine, file);
    if (!item) return 'waiting';
    if (item.nodeId !== target.nodeId) return null;
    const { mtime, size } = file.stat;
    return await engine.fileContentCommitted(item.path, item.nodeId) ? { item, mtime, size } : 'waiting';
  }

  private async offer(note: TFile, batch: Batch): Promise<void> {
    const { state, text, mtime } = batch;
    const { source, pending } = state;
    const { engine, api, actions } = this.host;
    const fresh = () => this.batches.get(note) === batch && this.current(note, source) &&
      note.stat.mtime === mtime && this.matchesText(note, source, text);
    if (!fresh() || (await this.host.app.vault.read(note)).replace(/\r\n/g, '\n') !== text || !fresh()) return;

    const handled = this.handled.get(source.nodeId) ?? new Set<string>();
    const ready = new Map<string, Ready & { link: Link; path: string }>();
    let waiting = false;
    for (const [path, link] of pending) {
      const result = await this.attachment(state, path, link);
      if (this.batches.get(note) !== batch) return;
      if (result === 'waiting') waiting = true;
      else if (result === 'untracked') continue;
      else if (!result || handled.has(result.item.nodeId)) pending.delete(path);
      else ready.set(result.item.nodeId, { ...result, link, path });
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
    const files = [...ready.values()].map(({ item }) => item);
    const marked = await companionAccess(engine, source, files, async (id) => {
      if (!fresh()) throw new Error('Akashic account changed');
      return (await api.people(id)).people;
    }).catch((error: unknown) => {
      if (!fresh()) return null;
      if (error instanceof SyncApiError && !['network', 'unavailable', 'rate_limited'].includes(error.kind)) return [];
      const delay = LOOKUP_RETRY_MS[batch.failures++];
      if (delay !== undefined) this.schedule(note, batch, delay);
      return null;
    });
    if (!marked || !fresh()) return;
    batch.failures = 0;
    const items = marked.filter((item) => !item.shared);
    const active = () => fresh() && items.every(({ nodeId, path }) => {
      const entry = ready.get(nodeId)!;
      const file = this.resolve(source, entry.path);
      if (!file || file !== entry.link.target?.file || file.path !== path) return false;
      // The first file can change while hashing the last one. Check the entire
      // batch synchronously at each split and grant boundary.
      if (file.stat.mtime !== entry.mtime || file.stat.size !== entry.size) throw new UncommittedFileError();
      return true;
    });
    const valid = () => {
      const leads = companionLeads(engine, source.rootId);
      return active() && items.every((item) => item.grantFrom.every((id) => leads.has(id)) && matchesNode(engine, item, 'file'));
    };
    // A prompt already owns these entries. A concurrent index may retain the
    // waiting subset, but must not queue the same prompt a second time.
    for (const [path, link] of pending) if (link.target?.nodeId && ready.has(link.target.nodeId)) pending.delete(path);
    try {
      if (!items.length || !valid()) return;
      const noun = items.every((item) => item.isImage) ? 'images' : 'files';
      const subject = items.length === 1 ? items[0]!.name : `${items.length} ${noun}`;
      const silent = this.host.automatic() && items.every(({ nodeId }) => ready.get(nodeId)!.link.silent);
      const choice = silent ? 'share' : await this.host.prompt({
        message: `Share ${subject} with the people who have ${noteBasename(note.name)}?`,
        actions: [
          { id: 'share', label: 'Share' }, { id: 'always', label: 'Always' }, { id: 'skip', label: 'Not now' },
        ],
      });
      if (choice === 'share' || choice === 'always') {
        if (!valid()) return;
        await actions.shareCompanions(source.rootId, items, active);
      } else if (choice !== 'skip') return;
      for (const item of items) handled.add(item.nodeId);
      this.handled.set(source.nodeId, handled);
      if (choice === 'always' && this.current(note, source)) await this.host.enable();
    } catch (error) {
      if (error instanceof UncommittedFileError) {
        if (fresh()) for (const { path, link } of ready.values()) pending.set(path, link);
        return;
      }
      throw error;
    }
  }
}
