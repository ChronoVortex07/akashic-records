// @vitest-environment happy-dom

import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  editorInfoField,
  editorLivePreviewField,
  type MarkdownPostProcessor,
  type Plugin,
} from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NotDownloadedIndex, registerDownloadButtons } from '../src/sync/embeds';

const VIDEO_ID = '10101010101010101010101010101010';
const PHOTO_ID = '20202020202020202020202020202020';
const MANUAL_ID = '30303030303030303030303030303030';

afterEach(() => {
  document.body.replaceChildren();
});

describe('NotDownloadedIndex', () => {
  it('resolve matches exact, relative and unique basename paths', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: PHOTO_ID, path: 'photo.png', size: 1_024 },
      { nodeId: MANUAL_ID, path: 'Notes/manual.pdf', size: 2_048 },
      { nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 * 1_024 * 1_024 },
    ]);

    expect(index.resolve('PHOTO.PNG', 'Notes/Page.md')).toEqual({ nodeId: PHOTO_ID, size: 1_024 });
    expect(index.resolve('MANUAL.PDF', 'Notes/Page.md')).toEqual({ nodeId: MANUAL_ID, size: 2_048 });
    expect(index.resolve('VIDEO.MP4', 'Notes/Page.md')).toEqual({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
  });

  it('an ambiguous basename resolves to nothing', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: PHOTO_ID, path: 'First/photo.png', size: 1_024 },
      { nodeId: VIDEO_ID, path: 'Second/PHOTO.PNG', size: 2_048 },
    ]);

    expect(index.resolve('photo.png', 'Notes/Page.md')).toBeNull();
  });

  it('headings and aliases are ignored', () => {
    const index = new NotDownloadedIndex();
    index.update([{ nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 * 1_024 * 1_024 }]);

    expect(index.resolve('Media/video.mp4#t=30|Watch this', 'Notes/Page.md')).toEqual({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
    expect(index.resolve('Media/video.mp4|Watch this#later', 'Notes/Page.md')).toEqual({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
  });
});

describe('registerDownloadButtons', () => {
  it('the reading-view processor adds one button per unresolved target', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const root = document.createElement('div');
    root.innerHTML = [
      '<span class="internal-embed is-unresolved" src="Media/video.mp4"></span>',
      '<a class="internal-link is-unresolved" data-href="Media/video.mp4">video</a>',
      '<a class="internal-link is-unresolved" data-href="missing.pdf">missing</a>',
    ].join('');

    fixture.processor(root, context('Notes/Page.md'));

    const buttons = root.querySelectorAll<HTMLButtonElement>('.akashic-download-button');
    expect([...buttons].map((button) => button.textContent)).toEqual([
      'Download (25 MB)',
      'Download (25 MB)',
    ]);
    expect(root.querySelector('.internal-embed')).toBeNull();
    expect(root.querySelector('a.internal-link')?.nextElementSibling).toBe(buttons[1]);
  });

  it('the live-preview plugin adds a widget only for not-downloaded targets', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView(
      '![[Media/video.mp4]] [[video.mp4]] [[missing.pdf]] ![](<../Media/video.mp4>)',
      fixture.extension,
    );

    const buttons = view.dom.querySelectorAll<HTMLButtonElement>('.akashic-download-button');
    expect([...buttons].map((button) => button.textContent)).toEqual([
      'Download (25 MB)',
      'Download (25 MB)',
      'Download (25 MB)',
    ]);
    index.update([]);
    expect(view.dom.querySelector('.akashic-download-button')).toBeNull();
    view.destroy();
  });

  it('clicking calls download with the node id', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.processor(root, context('Notes/Page.md'));

    root.querySelector<HTMLButtonElement>('.akashic-download-button')!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.download).toHaveBeenCalledOnce();
    expect(fixture.download).toHaveBeenCalledWith(VIDEO_ID);
    expect(fixture.updateOptions).toHaveBeenCalledOnce();
  });
});

function videoIndex(): NotDownloadedIndex {
  const index = new NotDownloadedIndex();
  index.update([{ nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 * 1_024 * 1_024 }]);
  return index;
}

function pluginFixture(index: NotDownloadedIndex): {
  processor: MarkdownPostProcessor;
  extension: Extension;
  download: ReturnType<typeof vi.fn<(nodeId: string) => Promise<void>>>;
  updateOptions: ReturnType<typeof vi.fn>;
} {
  let processor: MarkdownPostProcessor | null = null;
  let extension: Extension | null = null;
  const download = vi.fn<(nodeId: string) => Promise<void>>(async () => {});
  const updateOptions = vi.fn();
  const plugin = {
    app: { workspace: { updateOptions } },
    register: vi.fn(),
    registerMarkdownPostProcessor: vi.fn((next: MarkdownPostProcessor) => {
      processor = next;
      return next;
    }),
    registerEditorExtension: vi.fn((next: Extension) => {
      extension = next;
    }),
  } as unknown as Plugin;
  registerDownloadButtons(plugin, index, download);
  if (processor === null || extension === null) throw new Error('Download buttons were not registered');
  return { processor, extension, download, updateOptions };
}

function editorView(text: string, extension: Extension): EditorView {
  const state = EditorState.create({
    doc: text,
    extensions: [
      editorInfoField.init(() => ({ file: { path: 'Notes/Page.md' } } as never)),
      editorLivePreviewField.init(() => true),
      extension,
    ],
  });
  return new EditorView({ state, parent: document.body });
}

function context(sourcePath: string): Parameters<MarkdownPostProcessor>[1] {
  return { sourcePath } as Parameters<MarkdownPostProcessor>[1];
}
