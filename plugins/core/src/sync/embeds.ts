import { Prec, StateEffect, StateField, type EditorState } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import {
  editorInfoField,
  editorLivePreviewField,
  MarkdownRenderChild,
  Notice,
  type Plugin,
} from 'obsidian';

import { formatBytes } from '../ui/format';
import {
  renderPreviewCard,
  type PreviewCardIncoming,
  type PreviewCardInput,
} from '../ui/PreviewCard';

export interface PreviewIndexEntry {
  nodeId: string;
  path: string;
  sha256: string;
  size: number;
  versionId: string | null;
  thumbnail?: boolean;
  incoming?: PreviewCardIncoming;
}

interface ResolvedDownload extends PreviewIndexEntry {
  extension: string;
  name: string;
  progress?: number;
  state: PreviewCardInput['state'];
}

type DownloadResult = 'downloaded' | 'offline' | 'failed';
type Download = (nodeId: string) => Promise<DownloadResult>;
type ResolveFile = (linkpath: string, sourcePath: string) => { path: string } | null;
/** A vault file's current URL and stat, as Obsidian would load it into an embed. */
type ResolveMedia = (linkpath: string, sourcePath: string) => { url: string; size: number; mtime: number } | null;
type Thumbnail = { url: string; revoke(): void };
type ThumbnailFor = {
  (nodeId: string, sha256: string): Promise<Thumbnail | null>;
  subscribe?(nodeId: string, sha256: string, listener: () => void): () => void;
};
type DownloadTransfer = {
  path: string;
  doneBytes: number;
  totalBytes: number;
  direction: 'up' | 'down';
} | null;

const DOWNLOAD_BUTTON_CLASS = 'akashic-download-button';
const DOWNLOAD_FAILURE_NOTICE = 'The file could not be downloaded. Try again.';
const refreshDownloads = StateEffect.define<void>();

interface DownloadLink {
  end: number;
  embedded: boolean;
  linkpath: string;
  start: number;
}

/** Resolves note linkpaths against the files deliberately left off this device. */
export class NotDownloadedIndex {
  private byPath = new Map<string, PreviewIndexEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly downloadStates = new Map<string, Exclude<PreviewCardInput['state'], 'idle' | 'incoming'>>();
  private nodeIds = new Set<string>();
  private signature = '';
  private transfer: DownloadTransfer = null;

  update(entries: PreviewIndexEntry[], transfer: DownloadTransfer = null): void {
    const download = transfer?.direction === 'down' ? transfer : null;
    const signature = JSON.stringify([entries, download]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.transfer = download;
    this.byPath = new Map();
    this.nodeIds = new Set(entries.map((entry) => entry.nodeId));
    for (const nodeId of this.downloadStates.keys()) {
      if (!this.nodeIds.has(nodeId)) this.downloadStates.delete(nodeId);
    }
    for (const value of entries) {
      const entry = { ...value };
      this.byPath.set(entry.path, entry);
    }
    this.emit();
  }

  atPath(path: string): ResolvedDownload | null {
    const entry = this.byPath.get(path);
    return entry === undefined ? null : this.resolved(entry);
  }

  resolve(linkpath: string, sourcePath: string, resolveFile: ResolveFile): ResolvedDownload | null {
    const clean = cleanLinkpath(linkpath);
    if (clean === '' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)) return null;

    const file = resolveFile(clean, sourcePath);
    return file === null ? null : this.atPath(file.path);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setDownloadState(
    nodeId: string,
    state: Exclude<PreviewCardInput['state'], 'idle' | 'incoming'> | null,
  ): void {
    if (state === null) {
      if (!this.downloadStates.delete(nodeId)) return;
    } else {
      if (!this.nodeIds.has(nodeId)) return;
      if (this.downloadStates.get(nodeId) === state) return;
      this.downloadStates.set(nodeId, state);
    }
    this.emit();
  }

  private resolved(entry: PreviewIndexEntry): ResolvedDownload {
    const name = fileName(entry.path);
    if (entry.incoming !== undefined) {
      return {
        ...entry,
        incoming: { ...entry.incoming },
        extension: fileExtension(name),
        name,
        state: 'incoming',
      };
    }
    const transfer = this.transfer?.direction === 'down'
      && this.transfer.path === entry.path ? this.transfer : null;
    const state = transfer === null
      ? this.downloadStates.get(entry.nodeId) ?? 'idle'
      : 'downloading';
    const progress = transfer === null ? undefined
      : transfer.totalBytes <= 0 ? 0 : transfer.doneBytes / transfer.totalBytes;
    return {
      ...entry,
      extension: fileExtension(name),
      name,
      state,
      ...(progress === undefined ? {} : { progress }),
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Installs one reading-view processor and one stable live-preview extension. */
export function registerDownloadButtons(
  plugin: Plugin,
  index: NotDownloadedIndex,
  download: Download,
  thumbnailFor: ThumbnailFor,
): void {
  const resolveFile: ResolveFile = (linkpath, sourcePath) =>
    plugin.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
  const resolveMedia: ResolveMedia = (linkpath, sourcePath) => {
    const file = plugin.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
    return file === null ? null : {
      url: plugin.app.vault.getResourcePath(file),
      size: file.stat.size,
      mtime: file.stat.mtime,
    };
  };
  const rerender = () => {
    plugin.app.workspace.updateOptions();
    for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
      // Obsidian 1.15.1 reading mode updateOptions is a no-op. Rebuild its sections
      // so post-processors run for newly indexed links and completed downloads.
      const view = leaf.view as typeof leaf.view & { previewMode?: { rerender(force: boolean): void } };
      view.previewMode?.rerender(true);
    }
  };
  plugin.register(index.subscribe(rerender));
  plugin.registerMarkdownPostProcessor((root, context) => {
    const candidates = root.querySelectorAll<HTMLElement>('.internal-embed, a.internal-link');
    for (const target of candidates) {
      const linkpath = target.classList.contains('internal-embed')
        ? target.getAttribute('src')
        : target.getAttribute('data-href') ?? target.getAttribute('href');
      if (linkpath === null) continue;
      const match = index.resolve(linkpath, context.sourcePath, resolveFile);
      if (match === null) continue;

      if (target.classList.contains('internal-embed')) {
        const container = target.ownerDocument.createElement('span');
        target.replaceWith(container);
        context.addChild(new PreviewCardChild(
          container,
          match,
          index,
          download,
          thumbnailFor,
          rerender,
        ));
      } else if (match.state !== 'incoming'
          && !target.nextElementSibling?.classList.contains(DOWNLOAD_BUTTON_CLASS)) {
        target.after(downloadButton(target.ownerDocument, match, download, rerender));
      }
    }
  });
  plugin.registerEditorExtension(Prec.highest(
    livePreviewDownloads(index, download, thumbnailFor, rerender, resolveFile, resolveMedia),
  ));
}

function livePreviewDownloads(
  index: NotDownloadedIndex,
  download: Download,
  thumbnailFor: ThumbnailFor,
  rerender: () => void,
  resolveFile: ResolveFile,
  resolveMedia: ResolveMedia,
) {
  // Direct state decorations may replace line breaks. View-plugin decorations
  // are computed after layout and cannot represent valid multiline embeds.
  const decorations = StateField.define<DecorationSet>({
    create: (state) => downloadDecorations(state, index, download, thumbnailFor, rerender, resolveFile),
    update: (value, transaction) => {
      if (transaction.docChanged || transaction.selection !== undefined
        || editorPath(transaction.startState) !== editorPath(transaction.state)
        || isLivePreview(transaction.startState) !== isLivePreview(transaction.state)
        || transaction.effects.some((effect) => effect.is(refreshDownloads))) {
        return downloadDecorations(transaction.state, index, download, thumbnailFor, rerender, resolveFile);
      }
      return value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  return [decorations, ViewPlugin.fromClass(class {
    private destroyed = false;
    private readonly unsubscribe: () => void;

    constructor(private readonly view: EditorView) {
      this.unsubscribe = index.subscribe(() => {
        if (!this.destroyed) this.view.dispatch({ effects: refreshDownloads.of() });
      });
    }

    update(update: ViewUpdate): void {
      // Obsidian's widgets are redrawn after plugins update, so check them in the
      // next measure cycle: after a card steps aside, and when scrolling draws more.
      if (!update.viewportChanged && !update.transactions.some((transaction) =>
        transaction.effects.some((effect) => effect.is(refreshDownloads)))) return;
      this.view.requestMeasure({
        key: this,
        read: () => null,
        write: () => {
          const sourcePath = editorPath(this.view.state);
          if (!this.destroyed && sourcePath !== null) {
            reloadStaleEmbeds(this.view.contentDOM, sourcePath, resolveMedia);
          }
        },
      });
    }

    destroy(): void {
      this.destroyed = true;
      this.unsubscribe();
    }
  })];
}

function downloadDecorations(
  state: EditorState,
  index: NotDownloadedIndex,
  download: Download,
  thumbnailFor: ThumbnailFor,
  rerender: () => void,
  resolveFile: ResolveFile,
): DecorationSet {
  if (!isLivePreview(state)) return Decoration.none;
  const sourcePath = editorPath(state);
  if (sourcePath === null) return Decoration.none;
  const text = state.doc.toString();
  const ranges: ReturnType<ReturnType<typeof Decoration.widget>['range']>[] = [];

  for (const link of scanDownloadLinks(text)) {
    addDownloadDecoration(ranges, link, state, sourcePath, index, download, thumbnailFor, rerender, resolveFile);
  }
  return Decoration.set(ranges, true);
}

function editorPath(state: EditorState): string | null {
  return state.field(editorInfoField, false)?.file?.path ?? null;
}

function isLivePreview(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) ?? false;
}

function addDownloadDecoration(
  ranges: ReturnType<ReturnType<typeof Decoration.widget>['range']>[],
  link: DownloadLink,
  state: EditorState,
  sourcePath: string,
  index: NotDownloadedIndex,
  download: Download,
  thumbnailFor: ThumbnailFor,
  rerender: () => void,
  resolveFile: ResolveFile,
): void {
  const match = index.resolve(link.linkpath, sourcePath, resolveFile);
  if (match === null) return;
  if (link.embedded && !selectionInside(state, link)) {
    ranges.push(Decoration.replace({
      widget: new PreviewCardWidget(match, index, download, thumbnailFor, rerender),
    }).range(link.start, link.end));
  } else if (match.state !== 'incoming') {
    ranges.push(Decoration.widget({
      widget: new DownloadWidget(match, download, rerender),
      side: 1,
    }).range(link.end));
  }
}

function selectionInside(state: EditorState, link: DownloadLink): boolean {
  return state.selection.ranges.some((range) =>
    range.from < link.end && range.to >= link.start);
}

class DownloadWidget extends WidgetType {
  constructor(
    private readonly match: ResolvedDownload,
    private readonly download: Download,
    private readonly rerender: () => void,
  ) {
    super();
  }

  override eq(other: DownloadWidget): boolean {
    return this.match.nodeId === other.match.nodeId && this.match.size === other.match.size;
  }

  override toDOM(view: EditorView): HTMLElement {
    return downloadButton(view.dom.ownerDocument, this.match, this.download, this.rerender);
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const livePreviewControllers = new WeakMap<HTMLElement, PreviewCardController>();

class PreviewCardWidget extends WidgetType {
  constructor(
    private readonly match: ResolvedDownload,
    private readonly index: NotDownloadedIndex,
    private readonly download: Download,
    private readonly thumbnailFor: ThumbnailFor,
    private readonly rerender: () => void,
  ) {
    super();
  }

  override eq(other: PreviewCardWidget): boolean {
    return sameResolved(this.match, other.match);
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = view.dom.ownerDocument.createElement('span');
    const controller = new PreviewCardController(
      container,
      this.match,
      this.index,
      this.download,
      this.thumbnailFor,
      this.rerender,
    );
    livePreviewControllers.set(container, controller);
    controller.mount();
    return container;
  }

  override destroy(dom: HTMLElement): void {
    const controller = livePreviewControllers.get(dom);
    if (controller === undefined) return;
    livePreviewControllers.delete(dom);
    controller.dispose();
  }

  override ignoreEvent(event: Event): boolean {
    const target = event.target as Node | null;
    return target?.nodeType === Node.ELEMENT_NODE
      && (target as Element).closest('button') !== null;
  }
}

class PreviewCardChild extends MarkdownRenderChild {
  private controller: PreviewCardController | null = null;

  constructor(
    container: HTMLElement,
    private readonly match: ResolvedDownload,
    private readonly index: NotDownloadedIndex,
    private readonly download: Download,
    private readonly thumbnailFor: ThumbnailFor,
    private readonly rerender: () => void,
  ) {
    super(container);
  }

  override onload(): void {
    this.controller = new PreviewCardController(
      this.containerEl,
      this.match,
      this.index,
      this.download,
      this.thumbnailFor,
      this.rerender,
    );
    this.controller.mount();
  }

  override onunload(): void {
    this.controller?.dispose();
    this.controller = null;
  }
}

class PreviewCardController {
  private offThumbnail: (() => void) | null = null;
  private loadingThumbnail = false;
  private reloadThumbnail = false;
  private disposed = false;
  private thumbnail: Thumbnail | null = null;
  private state: PreviewCardInput['state'];
  private progress: number | undefined;

  constructor(
    private readonly container: HTMLElement,
    private readonly match: ResolvedDownload,
    private readonly index: NotDownloadedIndex,
    private readonly download: Download,
    private readonly thumbnailFor: ThumbnailFor,
    private readonly rerender: () => void,
  ) {
    this.state = match.state;
    this.progress = match.progress;
  }

  mount(): void {
    this.offThumbnail = this.thumbnailFor.subscribe?.(this.match.nodeId, this.match.sha256, () => {
      void this.loadThumbnail();
    }) ?? null;
    this.render();
    void this.loadThumbnail();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.offThumbnail?.();
    this.offThumbnail = null;
    this.thumbnail?.revoke();
    this.thumbnail = null;
  }

  private async loadThumbnail(): Promise<void> {
    if (this.disposed || this.thumbnail !== null) return;
    if (this.loadingThumbnail) { this.reloadThumbnail = true; return; }
    this.loadingThumbnail = true;
    this.reloadThumbnail = false;
    const thumbnail = await this.thumbnailFor(this.match.nodeId, this.match.sha256).catch(() => null);
    this.loadingThumbnail = false;
    if (thumbnail === null) {
      if (this.reloadThumbnail) void this.loadThumbnail();
      return;
    }
    if (this.disposed) {
      thumbnail.revoke();
      return;
    }
    this.thumbnail = thumbnail;
    this.render();
  }

  private render(): void {
    if (this.disposed) return;
    renderPreviewCard(this.container, {
      name: this.match.name,
      size: this.match.size,
      extension: this.match.extension,
      thumbnail: this.thumbnail === null ? null : { url: this.thumbnail.url },
      state: this.state,
      ...(this.state === 'incoming' && this.match.incoming !== undefined
        ? { incoming: this.match.incoming }
        : {}),
      ...(this.progress === undefined ? {} : { progress: this.progress }),
      onDownload: () => { void this.startDownload(); },
    });
  }

  private async startDownload(): Promise<void> {
    if (this.state === 'downloading' || this.state === 'incoming') return;
    this.state = 'downloading';
    this.progress = 0;
    this.render();
    this.index.setDownloadState(this.match.nodeId, 'downloading');
    let result: DownloadResult;
    try {
      result = await this.download(this.match.nodeId);
    } catch {
      result = 'failed';
    }
    if (result === 'downloaded') {
      this.index.setDownloadState(this.match.nodeId, null);
      this.rerender();
      return;
    }
    this.state = result;
    this.progress = undefined;
    this.index.setDownloadState(this.match.nodeId, result);
    this.render();
  }
}

/**
 * Reloads Obsidian's own image, video and audio embeds that failed to load a file
 * which now has bytes. Live preview builds one embed widget per link target and
 * reuses it, DOM included, until the note is reopened, and a media embed loads
 * once. An embed drawn while its file was missing or a 0-byte placeholder (a note
 * that synced ahead of its file) therefore stayed broken after the download. Only
 * failed media is touched, once per file version, so working embeds keep playing.
 */
export function reloadStaleEmbeds(root: ParentNode, sourcePath: string, resolveMedia: ResolveMedia): void {
  // Obsidian's own media embeds only: never a note embed, never a preview card.
  for (const embed of Array.from(root.querySelectorAll<HTMLElement>('.internal-embed.media-embed[src]'))) {
    // An image sits in the container or in its image wrapper; media inside a
    // nested embed belongs to that embed's own container and link.
    const failed = Array.from(embed.querySelectorAll<HTMLImageElement | HTMLMediaElement>('img, video, audio'))
      .filter((media) => media.closest('.internal-embed') === embed && failedToLoad(media));
    if (failed.length === 0) continue;
    const linkpath = cleanLinkpath(embed.getAttribute('src') ?? '');
    if (linkpath === '') continue;
    const file = resolveMedia(linkpath, sourcePath);
    if (file === null || file.size <= 0) continue;
    const version = String(file.mtime);
    for (const media of failed) {
      if (media.dataset.akashicReloaded === version) continue;
      media.dataset.akashicReloaded = version;
      // Obsidian seeks videos to their first frame the same way.
      media.src = media.tagName === 'VIDEO' ? `${file.url}#t=0.001` : file.url;
    }
  }
}

const NETWORK_NO_SOURCE = 3;

function failedToLoad(media: HTMLImageElement | HTMLMediaElement): boolean {
  if (media.tagName === 'IMG') {
    const image = media as HTMLImageElement;
    return image.complete && image.naturalWidth === 0;
  }
  const player = media as HTMLMediaElement;
  return player.error !== null || player.networkState === NETWORK_NO_SOURCE;
}

function sameResolved(left: ResolvedDownload, right: ResolvedDownload): boolean {
  return left.nodeId === right.nodeId
    && left.versionId === right.versionId
    && left.sha256 === right.sha256
    && left.path === right.path
    && left.size === right.size
    && left.thumbnail === right.thumbnail
    && left.incoming?.deviceName === right.incoming?.deviceName
    && left.incoming?.percent === right.incoming?.percent
    && left.incoming?.waiting === right.incoming?.waiting
    && left.state === right.state
    && left.progress === right.progress;
}

function downloadButton(
  document: Document,
  match: ResolvedDownload,
  download: Download,
  rerender: () => void,
): HTMLButtonElement {
  // The widget may live in a popout; ownerDocument keeps it in the editor's window.
  const button = document.createElement('button');
  button.type = 'button';
  button.className = DOWNLOAD_BUTTON_CLASS;
  button.textContent = `Download (${formatBytes(match.size)})`;
  button.disabled = match.state === 'downloading';
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    void (async () => {
      try {
        const result = await download(match.nodeId);
        if (result === 'downloaded') rerender();
        else new Notice(DOWNLOAD_FAILURE_NOTICE);
      } catch {
        new Notice(DOWNLOAD_FAILURE_NOTICE);
      } finally {
        button.disabled = false;
      }
    })();
  });
  return button;
}

/** Scans only Markdown text that can produce live-preview links. */
function scanDownloadLinks(text: string): DownloadLink[] {
  const links: DownloadLink[] = [];
  let offset = 0;
  while (offset < text.length) {
    if (isLineStart(text, offset)) {
      const blockEnd = codeBlockEnd(text, offset);
      if (blockEnd !== null) {
        offset = blockEnd;
        continue;
      }
    }

    if (text.startsWith('<!--', offset)) {
      offset = commentEnd(text, offset + 4, '-->');
      continue;
    }
    if (text.startsWith('%%', offset)) {
      offset = commentEnd(text, offset + 2, '%%');
      continue;
    }
    if (text[offset] === '`') {
      const end = codeSpanEnd(text, offset);
      if (end !== null) {
        offset = end;
        continue;
      }
    }
    if (text[offset] === '\\' && isEscapable(text[offset + 1])) {
      offset += 2;
      continue;
    }

    const wiki = wikiLinkAt(text, offset);
    if (wiki !== null) {
      links.push(wiki);
      offset = wiki.end;
      continue;
    }
    const image = markdownLinkAt(text, offset);
    if (image !== null) {
      links.push(image);
      offset = image.end;
      continue;
    }
    offset++;
  }
  return links;
}

function isLineStart(text: string, offset: number): boolean {
  return offset === 0 || text[offset - 1] === '\n';
}

type CodeContainer =
  | { kind: 'blockquote' }
  | { indentation: number; kind: 'list' };

function codeBlockEnd(text: string, lineStart: number): number | null {
  const firstEnd = lineEnd(text, lineStart);
  const firstLine = text.slice(lineStart, withoutCarriageReturn(text, firstEnd));
  const opening = codeBlockOpening(firstLine);
  if (/^(?: {4}|\t)/.test(opening.content)) return firstEnd;

  const opener = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(opening.content);
  if (opener === null) return null;
  const marker = opener[2] ?? '';
  const info = opener[3] ?? '';
  if (marker[0] === '`' && info.includes('`')) return null;

  let next = firstEnd;
  while (next < text.length) {
    const end = lineEnd(text, next);
    const line = text.slice(next, withoutCarriageReturn(text, end));
    const content = codeBlockContent(line, opening.containers);
    if (content === null) {
      if (line.trim() === '') {
        next = end;
        continue;
      }
      return next;
    }
    const closing = /^( {0,3})(`+|~+)[ \t]*$/.exec(content);
    if (
      closing !== null
      && closing[2]?.[0] === marker[0]
      && (closing[2]?.length ?? 0) >= marker.length
    ) {
      return end;
    }
    next = end;
  }
  return text.length;
}

function codeBlockOpening(line: string): { containers: CodeContainer[]; content: string } {
  const containers: CodeContainer[] = [];
  let offset = 0;
  while (offset < line.length) {
    const remainder = line.slice(offset);
    const blockquote = /^( {0,3})>[ \t]?/.exec(remainder);
    if (blockquote !== null) {
      containers.push({ kind: 'blockquote' });
      offset += blockquote[0].length;
      continue;
    }

    const list = /^( {0,3})([*+-]|\d{1,9}[.)])([ \t]+)/.exec(remainder);
    if (list === null) break;
    const leading = list[1] ?? '';
    const marker = list[2] ?? '';
    const spacing = list[3] ?? '';
    const padding = spacing.startsWith('\t') || spacing.length > 4 ? 1 : spacing.length;
    const indentation = leading.length + marker.length + padding;
    containers.push({ indentation, kind: 'list' });
    offset += indentation;
  }
  return { containers, content: line.slice(offset) };
}

function codeBlockContent(line: string, containers: CodeContainer[]): string | null {
  let offset = 0;
  for (const container of containers) {
    if (container.kind === 'blockquote') {
      const blockquote = /^( {0,3})>[ \t]?/.exec(line.slice(offset));
      if (blockquote === null) return null;
      offset += blockquote[0].length;
      continue;
    }

    let indentation = 0;
    while (indentation < container.indentation && /[ \t]/.test(line[offset] ?? '')) {
      indentation++;
      offset++;
    }
    if (indentation < container.indentation) return null;
  }
  return line.slice(offset);
}

function lineEnd(text: string, lineStart: number): number {
  const newline = text.indexOf('\n', lineStart);
  return newline < 0 ? text.length : newline + 1;
}

function withoutCarriageReturn(text: string, lineEndOffset: number): number {
  let end = lineEndOffset;
  if (end > 0 && text[end - 1] === '\n') end--;
  if (end > 0 && text[end - 1] === '\r') end--;
  return end;
}

function commentEnd(text: string, contentStart: number, closing: string): number {
  const end = text.indexOf(closing, contentStart);
  return end < 0 ? text.length : end + closing.length;
}

function codeSpanEnd(text: string, start: number): number | null {
  const markerLength = characterRun(text, start, '`');
  let offset = start + markerLength;
  while (offset < text.length) {
    if (text[offset] !== '`') {
      offset++;
      continue;
    }
    const closingLength = characterRun(text, offset, '`');
    if (closingLength === markerLength) return offset + closingLength;
    offset += closingLength;
  }
  return null;
}

function characterRun(text: string, start: number, character: string): number {
  let end = start;
  while (text[end] === character) end++;
  return end - start;
}

function isEscapable(value: string | undefined): boolean {
  return value !== undefined && /^[!-/:-@[-`{-~]$/.test(value);
}

function wikiLinkAt(text: string, start: number): DownloadLink | null {
  const embedded = text.startsWith('![[', start);
  const linked = text.startsWith('[[', start) && text[start - 1] !== '!';
  if (!embedded && !linked) return null;
  const contentStart = start + (embedded ? 3 : 2);
  const end = text.indexOf(']]', contentStart);
  if (end < 0 || text.slice(contentStart, end).includes('\n')) return null;
  return { start, end: end + 2, embedded, linkpath: text.slice(contentStart, end) };
}

function markdownLinkAt(text: string, start: number): DownloadLink | null {
  const image = text.startsWith('![', start);
  const link = text[start] === '[' && text[start - 1] !== '!' && text[start - 1] !== '[';
  if ((!image && !link) || text.startsWith('![[', start) || text.startsWith('[[', start)) return null;
  const labelEnd = markdownLabelEnd(text, start + (image ? 2 : 1));
  if (labelEnd === null || text[labelEnd] !== '(') return null;
  const destination = markdownDestinationAt(text, labelEnd + 1);
  return destination === null ? null : { ...destination, embedded: image, start };
}

function markdownLabelEnd(text: string, contentStart: number): number | null {
  let depth = 1;
  for (let offset = contentStart; offset < text.length; offset++) {
    if (text[offset] === '\\' && isEscapable(text[offset + 1])) {
      offset++;
    } else if (text[offset] === '[') {
      depth++;
    } else if (text[offset] === ']') {
      depth--;
      if (depth === 0) return offset + 1;
    }
  }
  return null;
}

function markdownDestinationAt(
  text: string,
  contentStart: number,
): Pick<DownloadLink, 'end' | 'linkpath'> | null {
  const leading = linkWhitespaceEnd(text, contentStart);
  if (leading === null) return null;
  const destination = text[leading.end] === '<'
    ? angleDestination(text, leading.end)
    : bareDestination(text, leading.end);
  if (destination === null) return null;

  const whitespace = linkWhitespaceEnd(text, destination.end);
  if (whitespace === null) return null;
  let end = whitespace.end;
  if (text[end] !== ')') {
    if (!whitespace.found) return null;
    const titleEnd = linkTitleEnd(text, end);
    if (titleEnd === null) return null;
    const trailing = linkWhitespaceEnd(text, titleEnd);
    if (trailing === null) return null;
    end = trailing.end;
  }
  if (text[end] !== ')') return null;
  return { end: end + 1, linkpath: decodeDestination(unescapeMarkdown(destination.value)) };
}

function angleDestination(
  text: string,
  start: number,
): { value: string; end: number } | null {
  for (let offset = start + 1; offset < text.length; offset++) {
    const character = text[offset];
    if (character === '\n' || character === '\r' || character === '<') return null;
    if (character === '\\' && isEscapable(text[offset + 1])) {
      offset++;
    } else if (character === '>') {
      return { value: text.slice(start + 1, offset), end: offset + 1 };
    }
  }
  return null;
}

function bareDestination(
  text: string,
  start: number,
): { value: string; end: number } | null {
  let depth = 0;
  let offset = start;
  while (offset < text.length) {
    const character = text[offset];
    if (character === '\\' && isEscapable(text[offset + 1])) {
      offset += 2;
      continue;
    }
    if (character === '(') {
      depth++;
    } else if (character === ')') {
      if (depth === 0) break;
      depth--;
    } else if (/\s/.test(character ?? '') || character === '<') {
      break;
    }
    offset++;
  }
  if (depth !== 0) return null;
  return { value: text.slice(start, offset), end: offset };
}

function linkWhitespaceEnd(
  text: string,
  start: number,
): { end: number; found: boolean } | null {
  let offset = start;
  let lineEndings = 0;
  while (offset < text.length && /[ \t\r\n]/.test(text[offset] ?? '')) {
    if (text[offset] === '\n') lineEndings++;
    if (lineEndings > 1) return null;
    offset++;
  }
  return { end: offset, found: offset > start };
}

function linkTitleEnd(text: string, start: number): number | null {
  const opener = text[start];
  if (opener !== '"' && opener !== "'" && opener !== '(') return null;
  const closing = opener === '(' ? ')' : opener;
  for (let offset = start + 1; offset < text.length; offset++) {
    if (text[offset] === '\\' && isEscapable(text[offset + 1])) {
      offset++;
    } else if (text[offset] === closing) {
      return offset + 1;
    }
  }
  return null;
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

function decodeDestination(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function cleanLinkpath(linkpath: string): string {
  const heading = linkpath.indexOf('#');
  const alias = linkpath.indexOf('|');
  const separators = [heading, alias].filter((index) => index >= 0);
  const end = separators.length === 0 ? linkpath.length : Math.min(...separators);
  return linkpath.slice(0, end).trim();
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 || dot === name.length - 1
    ? ''
    : name.slice(dot + 1).toLocaleLowerCase('en-US');
}
