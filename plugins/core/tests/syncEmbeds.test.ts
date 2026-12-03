// @vitest-environment happy-dom

import { EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import {
  editorInfoField,
  editorLivePreviewField,
  Notice,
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
  (Notice as unknown as { messages: string[] }).messages.length = 0;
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
  it('rerenders reading previews when the index arrives and replaces a downloaded button with the embed', async () => {
    const index = new NotDownloadedIndex();
    const fixture = pluginFixture(index);
    const root = document.createElement('div');
    const markup = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.rerender.mockImplementation(() => {
      root.innerHTML = markup;
      fixture.processor(root, context('Notes/Page.md'));
    });
    root.innerHTML = markup;
    fixture.processor(root, context('Notes/Page.md'));
    index.update([{ nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 }]);
    expect(fixture.rerender).toHaveBeenCalledWith(true);
    const button = root.querySelector<HTMLButtonElement>('.akashic-download-button');
    expect(button).not.toBeNull();
    fixture.download.mockImplementation(async () => { index.update([]); });
    button!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector('.akashic-download-button')).toBeNull();
    expect(root.querySelector('.internal-embed')).not.toBeNull();
  });

  it('resolves ordinary Markdown links and encoded destinations while keeping wiki filenames literal', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: VIDEO_ID, path: 'Media/my video(1).mp4', size: 25 },
      { nodeId: PHOTO_ID, path: 'literal%20name.png', size: 25 },
    ]);
    const fixture = pluginFixture(index);
    const view = editorView([
      '[Video](Media/my%20video(1).mp4 "title")',
      '![](Media/my%20video(1).mp4)',
      '[Video](<../Media/my video(1).mp4>)',
      '[[literal%20name.png]]',
      '`[Video](Media/my%20video(1).mp4)`',
      '%% [Video](Media/my%20video(1).mp4) %%',
      String.raw`\[Video](Media/my%20video(1).mp4)`,
    ].join('\n'), fixture.extension);
    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(4);
    view.destroy();
  });

  it.each(['https://example.test/', 'http://example.test/', 'data:', 'obsidian:', 'custom:', '//example.test/'])(
    'never resolves external destinations via basename: %s', (prefix) => {
      expect(videoIndex().resolve(`${prefix}video.mp4`, 'Note.md')).toBeNull();
    },
  );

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

  it('the live-preview scanner skips code, comments and escaped syntax', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView([
      '`[[Media/video.mp4]]`',
      '```md',
      '[[Media/video.mp4]]',
      '```',
      '    ![[Media/video.mp4]]',
      '%% [[Media/video.mp4]] %%',
      '<!-- ![[Media/video.mp4]] -->',
      String.raw`\[[Media/video.mp4]]`,
      String.raw`!\[[Media/video.mp4]]`,
      String.raw`\![[Media/video.mp4]]`,
      '[[Media/video.mp4]]',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(1);
    view.destroy();
  });

  it('the live-preview scanner skips code inside blockquotes and list items', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView([
      '> ~~~md',
      '> [[Media/video.mp4]]',
      '> ~~~',
      '>     ![[Media/video.mp4]]',
      '- ~~~md',
      '  [[Media/video.mp4]]',
      '  ~~~',
      '-     ![[Media/video.mp4]]',
      '[[Media/video.mp4]]',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(1);
    view.destroy();
  });

  it('the live-preview scanner supports CommonMark image destinations and titles', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: VIDEO_ID, path: 'Media/video(1).mp4', size: 25 * 1_024 * 1_024 },
      { nodeId: PHOTO_ID, path: 'Media/my photo.png', size: 1_024 },
    ]);
    const fixture = pluginFixture(index);
    const view = editorView([
      '![](Media/video(1).mp4)',
      '![](Media/video(1).mp4 "Video title")',
      '![](<../Media/my photo.png>)',
      "![](<../Media/my photo.png> 'Photo title')",
      '![](<../Media/my photo.png> (Photo title))',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(5);
    view.destroy();
  });

  it('the live-preview scanner allows whitespace around CommonMark destinations', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView([
      '![]( Media/video.mp4 )',
      '![](\t<../Media/video.mp4>\t)',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(2);
    view.destroy();
  });

  it('the live-preview widget coexists with another decoration', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const otherDecoration = EditorView.decorations.of(Decoration.set([
      Decoration.mark({ class: 'other-decoration' }).range(0, 1),
    ]));
    const view = editorView('X ![[Media/video.mp4]]', [otherDecoration, fixture.extension]);

    expect(view.dom.querySelector('.other-decoration')?.textContent).toBe('X');
    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(1);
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

  it('a failed download shows path-free feedback, stays retryable and does not rerender', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    fixture.download.mockRejectedValueOnce(new Error('private path: Media/video.mp4'));
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.processor(root, context('Notes/Page.md'));
    const button = root.querySelector<HTMLButtonElement>('.akashic-download-button')!;

    button.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.updateOptions).not.toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([
      'The file could not be downloaded. Try again from the Sync panel.',
    ]);
    expect(button.disabled).toBe(false);

    button.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.download).toHaveBeenCalledTimes(2);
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
  rerender: ReturnType<typeof vi.fn>;
} {
  let processor: MarkdownPostProcessor | null = null;
  let extension: Extension | null = null;
  const download = vi.fn<(nodeId: string) => Promise<void>>(async () => {});
  const updateOptions = vi.fn();
  const rerender = vi.fn();
  const plugin = {
    app: { workspace: { updateOptions, getLeavesOfType: () => [{ view: { previewMode: { rerender } } }] } },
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
  return { processor, extension, download, updateOptions, rerender };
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
