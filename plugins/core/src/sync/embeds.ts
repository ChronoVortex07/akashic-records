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
import { editorInfoField, editorLivePreviewField, type Plugin } from 'obsidian';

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
const refreshDownloads = StateEffect.define<void>();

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
    if (clean === '') return null;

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
  const rerender = () => plugin.app.workspace.updateOptions();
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

  const wikiLink = /!?\[\[([^\]\n]+)\]\]/g;
  for (const match of text.matchAll(wikiLink)) {
    addDownloadDecoration(ranges, match, match[1] ?? '', sourcePath, index, download, rerender);
  }
  const markdownImage = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;
  for (const match of text.matchAll(markdownImage)) {
    addDownloadDecoration(
      ranges,
      match,
      markdownDestination(match[1] ?? ''),
      sourcePath,
      index,
      download,
      rerender,
    );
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
  syntax: RegExpMatchArray,
  linkpath: string,
  sourcePath: string,
  index: NotDownloadedIndex,
  download: Download,
  rerender: () => void,
): void {
  const match = index.resolve(linkpath, sourcePath);
  if (match === null || syntax.index === undefined) return;
  const end = syntax.index + syntax[0].length;
  ranges.push(Decoration.widget({
    widget: new DownloadWidget(match, download, rerender),
    side: 1,
  }).range(end));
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
      } finally {
        button.disabled = false;
      }
    })().catch(() => undefined);
  });
  return button;
}

function cleanLinkpath(linkpath: string): string {
  const heading = linkpath.indexOf('#');
  const alias = linkpath.indexOf('|');
  const separators = [heading, alias].filter((index) => index >= 0);
  const end = separators.length === 0 ? linkpath.length : Math.min(...separators);
  return linkpath.slice(0, end).trim();
}

function markdownDestination(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed;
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
