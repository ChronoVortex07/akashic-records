import { nameKey } from '@akashic-records/sync-shared';
import { StateEffect, type EditorState } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { editorInfoField, editorLivePreviewField, Notice, type Plugin } from 'obsidian';

import { formatBytes } from '../ui/format';

interface NotDownloadedEntry {
  nodeId: string;
  path: string;
  size: number;
}

interface ResolvedDownload {
  nodeId: string;
  size: number;
}

type Download = (nodeId: string) => Promise<void>;

const DOWNLOAD_BUTTON_CLASS = 'akashic-download-button';
const DOWNLOAD_FAILURE_NOTICE = 'The file could not be downloaded. Try again from the Sync panel.';
const refreshDownloads = StateEffect.define<void>();

interface DownloadLink {
  end: number;
  linkpath: string;
}

/** Resolves note linkpaths against the files deliberately left off this device. */
export class NotDownloadedIndex {
  private byPath = new Map<string, NotDownloadedEntry>();
  private byBasename = new Map<string, NotDownloadedEntry | null>();
  private readonly listeners = new Set<() => void>();
  private signature = '';

  update(entries: Array<{ nodeId: string; path: string; size: number }>): void {
    const signature = JSON.stringify(entries);
    if (signature === this.signature) return;
    this.signature = signature;
    this.byPath = new Map();
    this.byBasename = new Map();
    for (const value of entries) {
      const entry = { ...value };
      this.byPath.set(pathKey(entry.path), entry);
      const basename = pathKey(fileName(entry.path));
      this.byBasename.set(basename, this.byBasename.has(basename) ? null : entry);
    }
    for (const listener of this.listeners) listener();
  }

  resolve(linkpath: string, sourcePath: string): ResolvedDownload | null {
    const clean = cleanLinkpath(linkpath);
    if (clean === '' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(clean)) return null;

    const exact = this.byPath.get(pathKey(clean));
    if (exact !== undefined) return resolved(exact);

    const relative = normalizeRelativePath(folderPath(sourcePath), clean);
    if (relative !== null) {
      const match = this.byPath.get(pathKey(relative));
      if (match !== undefined) return resolved(match);
    }

    const basename = this.byBasename.get(pathKey(fileName(clean)));
    return basename === undefined || basename === null ? null : resolved(basename);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

/** Installs one reading-view processor and one stable live-preview extension. */
export function registerDownloadButtons(
  plugin: Plugin,
  index: NotDownloadedIndex,
  download: Download,
): void {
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
      const match = index.resolve(linkpath, context.sourcePath);
      if (match === null) continue;

      if (target.classList.contains('internal-embed')) {
        target.replaceWith(downloadButton(target.ownerDocument, match, download, rerender));
      } else if (!target.nextElementSibling?.classList.contains(DOWNLOAD_BUTTON_CLASS)) {
        target.after(downloadButton(target.ownerDocument, match, download, rerender));
      }
    }
  });
  plugin.registerEditorExtension(livePreviewDownloads(index, download, rerender));
}

function livePreviewDownloads(
  index: NotDownloadedIndex,
  download: Download,
  rerender: () => void,
) {
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet;
    private destroyed = false;
    private readonly unsubscribe: () => void;

    constructor(private readonly view: EditorView) {
      this.decorations = downloadDecorations(view.state, index, download, rerender);
      this.unsubscribe = index.subscribe(() => {
        if (!this.destroyed) this.view.dispatch({ effects: refreshDownloads.of() });
      });
    }

    update(update: ViewUpdate): void {
      if (
        update.docChanged
        || update.viewportChanged
        || editorPath(update.startState) !== editorPath(update.state)
        || isLivePreview(update.startState) !== isLivePreview(update.state)
        || update.transactions.some((transaction) =>
          transaction.effects.some((effect) => effect.is(refreshDownloads)))
      ) {
        this.decorations = downloadDecorations(update.state, index, download, rerender);
      }
    }

    destroy(): void {
      this.destroyed = true;
      this.unsubscribe();
    }
  }, { decorations: (value) => value.decorations });
}

function downloadDecorations(
  state: EditorState,
  index: NotDownloadedIndex,
  download: Download,
  rerender: () => void,
): DecorationSet {
  if (!isLivePreview(state)) return Decoration.none;
  const sourcePath = editorPath(state);
  if (sourcePath === null) return Decoration.none;
  const text = state.doc.toString();
  const ranges: ReturnType<ReturnType<typeof Decoration.widget>['range']>[] = [];

  for (const link of scanDownloadLinks(text)) {
    addDownloadDecoration(ranges, link, sourcePath, index, download, rerender);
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
  sourcePath: string,
  index: NotDownloadedIndex,
  download: Download,
  rerender: () => void,
): void {
  const match = index.resolve(link.linkpath, sourcePath);
  if (match === null) return;
  ranges.push(Decoration.widget({
    widget: new DownloadWidget(match, download, rerender),
    side: 1,
  }).range(link.end));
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
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    void (async () => {
      try {
        await download(match.nodeId);
        rerender();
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
  return { end: end + 2, linkpath: text.slice(contentStart, end) };
}

function markdownLinkAt(text: string, start: number): DownloadLink | null {
  const image = text.startsWith('![', start);
  const link = text[start] === '[' && text[start - 1] !== '!' && text[start - 1] !== '[';
  if ((!image && !link) || text.startsWith('![[', start) || text.startsWith('[[', start)) return null;
  const labelEnd = markdownLabelEnd(text, start + (image ? 2 : 1));
  if (labelEnd === null || text[labelEnd] !== '(') return null;
  return markdownDestinationAt(text, labelEnd + 1);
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

function markdownDestinationAt(text: string, contentStart: number): DownloadLink | null {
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

function pathKey(path: string): string {
  return nameKey(path);
}

function folderPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function fileName(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function normalizeRelativePath(folder: string, linkpath: string): string | null {
  const result: string[] = [];
  for (const part of `${folder}/${linkpath}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (result.length === 0) return null;
      result.pop();
    } else {
      result.push(part);
    }
  }
  return result.join('/');
}

function resolved(entry: NotDownloadedEntry): ResolvedDownload {
  return { nodeId: entry.nodeId, size: entry.size };
}
