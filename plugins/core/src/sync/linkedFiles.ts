import type { Text } from '@codemirror/state';
import { Notice, type App, type CachedMetadata, type TFile } from 'obsidian';

import { defaultClock } from '../client/connection';
import type { SyncApi } from './api';
import { companionAccess, companionLeads, embeddedCompanions, grantCompanions, noteBasename } from './companions';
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

interface Pending {
  rootId: string;
  links: Set<string>;
  resolved: boolean;
  timer: unknown;
}

interface LocalEdit {
  rootId: string;
  before: Text;
  after: Text;
  previous: Set<string>;
}

/** One account generation. Only local edits can offer a file or authorize a silent grant. */
export class LinkedFiles {
  private readonly clock = defaultClock();
  private readonly edits = new WeakMap<TFile, LocalEdit>();
  private readonly handled = new WeakMap<TFile, Set<string>>();
  private readonly pending = new Map<TFile, Pending>();
  private queue = Promise.resolve();

  constructor(private readonly host: LinkedFilesHost) {}

  /** Keep immutable editor snapshots until Obsidian indexes the save. Remote updates break the chain. */
  edited(note: TFile, before: Text, after: Text): void {
    const edit = this.edits.get(note);
    if (edit?.after === before) {
      edit.after = after;
      return;
    }
    if (note.extension.toLowerCase() !== 'md') return;
    const rootId = this.host.engine.rootForPath(note.path)?.rootId;
    if (!rootId || !this.current(note, rootId)) return;
    const metadata = this.host.app.metadataCache.getFileCache(note);
    const previous = new Set(metadata?.embeds?.map((embed) => embed.link));
    this.edits.set(note, { rootId, before, after, previous });
  }

  changed(note: TFile, data: string, cache: CachedMetadata): void {
    const edit = this.edits.get(note);
    if (!edit || edit.after.toString() !== data.replace(/\r\n/g, '\n')) return;
    this.edits.delete(note);
    const { rootId } = edit;
    if (!cache.embeds?.length || !this.current(note, rootId)) return;
    const before = edit.before.toString();
    const links = new Set(cache.embeds.filter(({ link, original }) =>
      !edit.previous.has(link) && !before.includes(original)).map(({ link }) => link));
    if (links.size === 0) return;
    const pending = this.pending.get(note);
    if (pending) {
      this.clock.clearTimeout(pending.timer);
      if (pending.rootId === rootId) for (const link of pending.links) links.add(link);
    }
    this.schedule(note, { rootId, links, resolved: false, timer: null });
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
        return this.offer(note, pending);
      }).catch((error: unknown) => {
        if (this.current(note, pending.rootId) && !(error instanceof SplitBusyError)) {
          new Notice('Could not share linked files.');
        }
      });
    }, 350);
  }

  private current(note: TFile, rootId: string): boolean {
    const { app, engine, current } = this.host;
    const root = engine.rootRecord(rootId);
    return current(rootId) && root?.state === 'active' && (root.role === 'owner' || root.role === 'manager')
      && app.vault.getAbstractFileByPath(note.path) === note && engine.rootForPath(note.path)?.rootId === rootId;
  }

  private async offer(note: TFile, pending: Pending): Promise<void> {
    const { rootId, links } = pending;
    if (!this.current(note, rootId)) return;
    const { app, engine, api, actions } = this.host;
    const cache = app.metadataCache;
    const handled = this.handled.get(note) ?? new Set<string>();
    const found = embeddedCompanions(cache, note, engine, links).filter((item) => {
      const badge = engine.badgeFor(item.path)?.badge;
      return item.rootId !== rootId && !handled.has(item.path) && badge !== 'too-large' && badge !== 'not-synced';
    });
    const nodes = new Map(found.map(({ path }) => [path, engine.committedFileId(path)]));
    // Wait for Obsidian's resolution pass before discarding broken links from a multi-file paste.
    const resolving = !pending.resolved && cache.getFileCache(note)?.embeds?.some(({ link }) =>
      links.has(link) && !cache.getFirstLinkpathDest(link.split('#')[0]!, note.path));
    if (resolving || found.some(({ path }) => !nodes.get(path))) {
      pending.timer = null;
      this.pending.set(note, pending);
      return;
    }
    if (found.length === 0) return;
    // The people list can see a role change before the account feed. If access cannot be verified,
    // leave the links for Share and don't start a split or a second lookup under a new account.
    const marked = await companionAccess(engine, rootId, found, async (id) => {
      if (!this.current(note, rootId)) throw new Error('Akashic account changed');
      const { people } = await api.people(id);
      const role = people.find((person) => person.userId === engine.userId)?.role;
      if (role !== 'owner' && role !== 'manager') throw new Error('Sharing requires an owner or manager');
      return people;
    }).catch(() => []);
    const items = marked.filter((item) => !item.shared);
    const valid = (): boolean => {
      if (!this.current(note, rootId)) return false;
      const now = embeddedCompanions(cache, note, engine, links);
      const leads = companionLeads(engine, rootId);
      return items.every((item) => item.grantFrom?.every((id) => leads.has(id))
        && engine.committedFileId(item.path) === nodes.get(item.path)
        && now.some((other) => other.path === item.path && other.rootId === item.rootId && other.rel === item.rel));
    };
    if (!items.length || !valid()) return;
    for (const item of items) handled.add(item.path);
    this.handled.set(note, handled);
    const noun = items.every((item) => item.isImage) ? 'images' : 'files';
    const subject = items.length === 1 ? items[0]!.name : `${items.length} ${noun}`;
    const choice = this.host.automatic() ? 'share' : await this.host.prompt({
      message: `Share ${subject} with the people who have ${noteBasename(note.name)}?`,
      actions: [
        { id: 'share', label: 'Share' }, { id: 'always', label: 'Always' }, { id: 'skip', label: 'Not now' },
      ],
    });
    if ((choice !== 'share' && choice !== 'always') || !valid()) return;
    await grantCompanions(actions, rootId, items);
    if (choice === 'always' && this.current(note, rootId)) await this.host.enable();
  }
}
