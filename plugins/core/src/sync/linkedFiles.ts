import type { ChangeDesc, Text } from '@codemirror/state';
import { Notice, type App, type CachedMetadata, type TFile } from 'obsidian';

import { defaultClock } from '../client/connection';
import type { SyncApi } from './api';
import {
  companionAccess, companionFile, companionLeads, companionNote, isAttachment, matchesNode, noteBasename, sharingRoot,
  type CompanionFile, type CompanionNode,
} from './companions';
import type { SyncEngine } from './engine';
import { SplitBusyError, type RootActionPrompt, type RootActions } from './rootActions';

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

interface LocalEmbed {
  source: CompanionNode;
  original: string;
  linkpath: string;
  from: number;
  indexed: boolean;
  destination: Destination | null;
  /** Only an identity known at the local transaction can authorize a silent grant. */
  silent: boolean;
}

interface Pending {
  source: CompanionNode;
  links: Set<LocalEmbed>;
  resolved: boolean;
  timer: unknown;
}

/** Recognize direct wiki and Markdown embeds. Obsidian must confirm the same occurrence and target. */
function* embeds(text: string) {
  const pattern = /!\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]|!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\s()]+))\)/g;
  for (const match of text.matchAll(pattern)) {
    let path = match[1];
    if (!path) {
      try { path = decodeURIComponent(match[2] ?? match[3]!); } catch { continue; }
    }
    const linkpath = path.split('#')[0];
    if (linkpath) yield { original: match[0], linkpath, from: match.index };
  }
}

/** One account generation. Only local edits can offer a file or authorize a silent grant. */
export class LinkedFiles {
  private readonly clock = defaultClock();
  private readonly edits = new WeakMap<TFile, Set<LocalEmbed>>();
  private readonly handled = new Map<string, Set<string>>();
  private readonly pending = new Map<TFile, Pending>();
  private queue = Promise.resolve();

  constructor(private readonly host: LinkedFilesHost) {}

  /** Both kinds of transaction can move or destroy a local occurrence. Only edited() can create one. */
  remap(note: TFile, after: Text, changes: ChangeDesc): void {
    const edits = this.edits.get(note);
    if (!edits) return;
    for (const edit of edits) {
      const end = edit.from + edit.original.length;
      let replaced = false;
      changes.iterChangedRanges((from, to) => {
        if (from < end && to > edit.from) replaced = true;
      });
      if (end > changes.length || replaced) {
        edits.delete(edit);
        continue;
      }
      edit.from = changes.mapPos(edit.from, 1);
      if (after.sliceString(edit.from, changes.mapPos(end, -1)) !== edit.original) edits.delete(edit);
    }
  }

  edited(note: TFile, before: Text, after: Text, changes: ChangeDesc, boundId: string): void {
    this.remap(note, after, changes);
    if (note.extension.toLowerCase() !== 'md') return;
    // Examine just the edited lines while typing. Consult the old targets only for a potential addition.
    const additions = new Map<string, { original: string; linkpath: string; from: number }>();
    changes.iterChangedRanges((_a, _b, from, to) => {
      const start = after.lineAt(from).from;
      for (const embed of embeds(after.sliceString(start, after.lineAt(to).to))) {
        embed.from += start;
        if (embed.from < to && embed.from + embed.original.length > from) additions.set(embed.linkpath, embed);
      }
    });
    if (!additions.size) return;
    const source = companionNote(this.host.engine, note.path);
    if (!source || source.nodeId !== boundId || !this.host.current(source.rootId)) return;
    for (const { linkpath } of embeds(before.toString())) additions.delete(linkpath);
    const edits = this.edits.get(note) ?? new Set<LocalEmbed>();
    for (const embed of additions.values()) {
      const file = this.resolve(source, embed.linkpath);
      const destination = file && this.pin(file, source);
      if (file && !destination) continue;
      edits.add({ ...embed, source, indexed: false, destination, silent: !!destination?.nodeId });
    }
    this.edits.set(note, edits);
  }

  changed(note: TFile, data: string, cache: CachedMetadata): void {
    const edits = this.edits.get(note);
    if (!edits?.size) return;
    const links = new Set<LocalEmbed>();
    const text = data.replace(/\r\n/g, '\n');
    const indexed = new Map((cache.embeds ?? []).map((embed) => {
      const offset = embed.position.start.offset;
      return [text.length === data.length ? offset : data.slice(0, offset).replace(/\r\n/g, '\n').length, embed];
    }));
    for (const edit of edits) {
      if (!this.current(note, edit.source)) {
        edits.delete(edit);
        continue;
      }
      // An older save may predate the edit. Once the literal is indexed, plain text (e.g. a
      // code sample) must never become an authorization on a later metadata change.
      if (!text.startsWith(edit.original, edit.from)) {
        if (edit.indexed) edits.delete(edit);
        continue;
      }
      const embed = indexed.get(edit.from);
      if (embed?.original !== edit.original || embed.link.split('#')[0] !== edit.linkpath) {
        edits.delete(edit);
      } else if (!edit.indexed) {
        edit.indexed = true;
        links.add(edit);
      }
    }
    const source = links.values().next().value?.source;
    if (!source) return;
    const pending = this.pending.get(note);
    if (pending) {
      this.clock.clearTimeout(pending.timer);
      if (pending.source.nodeId === source.nodeId) for (const link of pending.links) links.add(link);
    }
    this.schedule(note, { source, links, resolved: false, timer: null });
  }

  /** Resolution and upload can finish in either order. Only retry notes still waiting for them. */
  retry(resolved = false): void {
    for (const [note, pending] of this.pending) {
      if (resolved) pending.resolved = true;
      if (pending.timer === null) this.schedule(note, pending);
    }
  }

  stop(): void {
    for (const pending of this.pending.values()) this.clock.clearTimeout(pending.timer);
    this.pending.clear();
  }

  private schedule(note: TFile, pending: Pending): void {
    this.pending.set(note, pending);
    pending.timer = this.clock.setTimeout(() => {
      // Serialize prompts, including the resulting splits, across notes.
      this.queue = this.queue.then(() => {
        if (this.pending.get(note) !== pending) return;
        this.pending.delete(note);
        return this.offer(note, pending).finally(() => {
          if (this.pending.get(note) === pending) return; // Still waiting for an upload or resolution.
          for (const edit of pending.links) this.edits.get(note)?.delete(edit);
        });
      }).catch((error: unknown) => {
        if (this.current(note, pending.source) && !(error instanceof SplitBusyError)) {
          new Notice('Could not share linked files.');
        }
      });
    }, 350);
  }

  private current(note: TFile, source: CompanionNode): boolean {
    const { app, engine, current } = this.host;
    if (!current(source.rootId) || note.path !== source.path || app.vault.getAbstractFileByPath(source.path) !== note) return false;
    return matchesNode(engine, source, 'note');
  }

  private resolve(source: CompanionNode, linkpath: string): TFile | null {
    const { metadataCache, vault } = this.host.app;
    const file = metadataCache.getFirstLinkpathDest(linkpath, source.path);
    return file && vault.getAbstractFileByPath(file.path) === file ? file : null;
  }

  private pin(file: TFile, source: CompanionNode): Destination | null {
    const { engine } = this.host;
    const root = sharingRoot(engine, file.path);
    if (!root || root.rootId === source.rootId || !isAttachment(file)) return null;
    return { file, path: file.path, rootId: root.rootId, nodeId: engine.shareableNodeId(file.path, 'file') };
  }

  /** A missing identity can be filled once for a prompted offer. An existing identity can only be lost. */
  private attachment(edit: LocalEmbed, resolved: boolean): CompanionFile | 'waiting' | null {
    const { engine } = this.host;
    const file = this.resolve(edit.source, edit.linkpath);
    if (!file) return !edit.destination && !resolved ? 'waiting' : null;
    const target = edit.destination ??= this.pin(file, edit.source);
    if (!target || file !== target.file || file.path !== target.path ||
      sharingRoot(engine, target.path)?.rootId !== target.rootId) return null;
    const badge = engine.badgeFor(target.path)?.badge;
    if (badge === 'too-large' || badge === 'not-synced') return null;
    const id = engine.shareableNodeId(target.path, 'file');
    if (target.nodeId && target.nodeId !== id) return null;
    target.nodeId ??= id;
    const item = companionFile(engine, file);
    if (!item) return 'waiting';
    return item.nodeId === target.nodeId ? item : null;
  }

  private async offer(note: TFile, pending: Pending): Promise<void> {
    const { source, links } = pending;
    if (!this.current(note, source)) return;
    const { engine, api, actions } = this.host;
    const handled = this.handled.get(source.nodeId) ?? new Set<string>();
    const ready = new Map<string, { item: CompanionFile; edit: LocalEmbed }>();
    let waiting = false;
    for (const edit of links) {
      const item = this.edits.get(note)?.has(edit) ? this.attachment(edit, pending.resolved) : null;
      if (item === 'waiting') waiting = true;
      else if (!item || handled.has(item.nodeId)) {
        links.delete(edit);
        this.edits.get(note)?.delete(edit);
      } else ready.set(item.nodeId, { item, edit });
    }
    if (waiting) {
      pending.timer = null;
      this.pending.set(note, pending);
      return;
    }
    const marked = await companionAccess(engine, source, [...ready.values()].map(({ item }) => item), async (id) => {
      if (!this.current(note, source)) throw new Error('Akashic account changed');
      return (await api.people(id)).people;
    }).catch(() => []);
    const items = marked.filter((item) => !item.shared);
    const active = (): boolean => this.current(note, source) && items.every(({ nodeId, path }) => {
      const { edit } = ready.get(nodeId)!;
      const file = this.resolve(source, edit.linkpath);
      return this.edits.get(note)?.has(edit) && file === edit.destination?.file && file?.path === path;
    });
    const valid = (): boolean => {
      const leads = companionLeads(engine, source.rootId);
      return active() && items.every((item) => item.grantFrom.every((id) => leads.has(id))
        && matchesNode(engine, item, 'file'));
    };
    if (!items.length || !valid()) return;
    const noun = items.every((item) => item.isImage) ? 'images' : 'files';
    const subject = items.length === 1 ? items[0]!.name : `${items.length} ${noun}`;
    const silent = this.host.automatic() && items.every(({ nodeId }) => ready.get(nodeId)!.edit.silent);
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
  }
}
