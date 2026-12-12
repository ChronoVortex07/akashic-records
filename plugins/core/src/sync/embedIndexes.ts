import { TFile, type App, type CachedMetadata, type TAbstractFile } from 'obsidian';

import { defaultClock } from '../client/connection';
import { sha256Bytes } from './hash';

const INDEX_WAIT_MS = 2_000;

interface EmbedIndex {
  links: ReadonlySet<string>;
  digest?: Promise<string | null>;
}

// An empty index is conclusive and never needs a text hash.
const EMPTY_INDEX: EmbedIndex = { links: new Set() };

/** Obsidian restores unchanged notes without emitting changed. Track writes even while signed out. */
export class EmbedIndexes {
  private readonly indexes = new WeakMap<TFile, EmbedIndex>();
  private readonly touched = new WeakSet<TFile>();
  private resolved = false;
  private pending?: { note: TFile; finish(index?: EmbedIndex): void };

  constructor(private readonly app: App) {}

  touch(file: TAbstractFile, created = false): void {
    if (!(file instanceof TFile)) return;
    // Vault load emits create for every existing file before initial resolution.
    if (created && !this.resolved && !this.app.workspace.layoutReady && !this.indexes.has(file)) return;
    this.indexes.delete(file);
    this.touched.add(file);
  }

  changed(file: TFile, data: string, cache: CachedMetadata): ReadonlySet<string> {
    this.touched.delete(file);
    const index = cache.embeds?.length ? {
      links: new Set(cache.embeds.map(({ link }) => link)),
      digest: sha256Bytes(new TextEncoder().encode(data)).catch(() => null),
    } : EMPTY_INDEX;
    this.indexes.set(file, index);
    if (this.pending?.note === file) this.pending.finish(index);
    return index.links;
  }

  resolutionComplete(): void {
    this.resolved = true;
    if (this.pending) {
      const index = this.get(this.pending.note);
      if (index) this.pending.finish(index);
    }
  }

  get(note: TFile): EmbedIndex | undefined {
    const index = this.indexes.get(note);
    if (index) return index;
    if (this.touched.has(note)) return;
    // A late enable can miss resolved. The public per-source map also excludes
    // notes still awaiting their startup re-index when another batch resolves.
    const { metadataCache, workspace } = this.app;
    if (!this.resolved && !workspace.layoutReady) return;
    if (!Object.hasOwn(metadataCache.resolvedLinks, note.path)) return;
    const cache = metadataCache.getFileCache(note);
    if (!cache) return;
    const restored = cache.embeds?.length ? { links: new Set(cache.embeds.map(({ link }) => link)) } : EMPTY_INDEX;
    this.indexes.set(note, restored);
    return restored;
  }

  /** Only one Share dialog can be open. Closing it also releases the pending read. */
  cancelWait(): void {
    this.pending?.finish();
  }

  async forShare(note: TFile): Promise<EmbedIndex | undefined> {
    this.cancelWait();
    const index = this.get(note);
    if (index) return index;
    const clock = defaultClock();
    return new Promise((resolve) => {
      const finish = (result?: EmbedIndex) => {
        clock.clearTimeout(timer);
        this.pending = undefined;
        resolve(result);
      };
      const timer = clock.setTimeout(finish, INDEX_WAIT_MS);
      this.pending = { note, finish };
    });
  }
}
