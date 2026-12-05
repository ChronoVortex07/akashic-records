// @vitest-environment happy-dom

import { EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import {
  editorInfoField,
  editorLivePreviewField,
  Notice,
  type MarkdownPostProcessor,
  type Plugin,
} from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NotDownloadedIndex, registerDownloadButtons, reloadStaleEmbeds } from '../src/sync/embeds';

const VIDEO_ID = '10101010101010101010101010101010';
const PHOTO_ID = '20202020202020202020202020202020';
const MANUAL_ID = '30303030303030303030303030303030';
const VIDEO_VERSION = '40404040404040404040404040404040';
const PHOTO_VERSION = '50505050505050505050505050505050';
const MANUAL_VERSION = '60606060606060606060606060606060';
const VIDEO_SHA256 = 'b'.repeat(64);
const PHOTO_SHA256 = 'a'.repeat(64);
const MANUAL_SHA256 = 'c'.repeat(64);

afterEach(() => {
  document.body.replaceChildren();
  (Notice as unknown as { messages: string[] }).messages.length = 0;
});

describe('NotDownloadedIndex', () => {
  it('resolve uses the metadata result for exact, relative and basename links', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: PHOTO_ID, path: 'photo.png', size: 1_024, versionId: PHOTO_VERSION, sha256: PHOTO_SHA256 },
      { nodeId: MANUAL_ID, path: 'Notes/manual.pdf', size: 2_048, versionId: MANUAL_VERSION, sha256: MANUAL_SHA256 },
      { nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 * 1_024 * 1_024, versionId: VIDEO_VERSION,
        sha256: VIDEO_SHA256 },
    ]);

    const resolve = vi.fn((link: string) => ({ path: {
      'PHOTO.PNG': 'photo.png', 'MANUAL.PDF': 'Notes/manual.pdf', 'VIDEO.MP4': 'Media/video.mp4',
    }[link]! }));
    expect(index.resolve('PHOTO.PNG', 'Notes/Page.md', resolve)).toMatchObject({ nodeId: PHOTO_ID, size: 1_024 });
    expect(index.resolve('MANUAL.PDF', 'Notes/Page.md', resolve)).toMatchObject({ nodeId: MANUAL_ID, size: 2_048 });
    expect(index.resolve('VIDEO.MP4', 'Notes/Page.md', resolve)).toMatchObject({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
  });

  it('an unresolved basename is never matched against just the placeholders', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: PHOTO_ID, path: 'First/photo.png', size: 1_024, versionId: PHOTO_VERSION, sha256: PHOTO_SHA256 },
      { nodeId: VIDEO_ID, path: 'Second/PHOTO.PNG', size: 2_048, versionId: VIDEO_VERSION, sha256: VIDEO_SHA256 },
    ]);

    expect(index.resolve('photo.png', 'Notes/Page.md', () => null)).toBeNull();
  });

  it('headings and aliases are ignored', () => {
    const index = new NotDownloadedIndex();
    index.update([{ nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25 * 1_024 * 1_024,
      versionId: VIDEO_VERSION, sha256: VIDEO_SHA256 }]);

    const resolve = vi.fn((path: string) => ({ path }));
    expect(index.resolve('Media/video.mp4#t=30|Watch this', 'Notes/Page.md', resolve)).toMatchObject({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
    expect(index.resolve('Media/video.mp4|Watch this#later', 'Notes/Page.md', resolve)).toMatchObject({
      nodeId: VIDEO_ID,
      size: 25 * 1_024 * 1_024,
    });
    expect(resolve).toHaveBeenCalledWith('Media/video.mp4', 'Notes/Page.md');
  });
});

describe('registerDownloadButtons', () => {
  it.each(['![multi\nline](Media/video.mp4)', '![](\nMedia/video.mp4)'])(
    'multiline embeds render safely in real CodeMirror: %s', (embed) => {
      const fixture = pluginFixture(videoIndex());
      const view = editorView(`Before\n${embed}\nAfter`, fixture.extension);
      expect(view.dom.querySelector('.akashic-preview-card')).not.toBeNull();
      view.dispatch({ selection: { anchor: 0 } });
      expect(view.dom.textContent).toContain('After');
      view.destroy();
    },
  );

  it.each(['Local/photo.png', 'photo.png', '../Local/photo.png']) (
    'both renderers leave the resolved downloaded attachment untouched: %s', (link) => {
      const index = new NotDownloadedIndex();
      index.update([{ nodeId: PHOTO_ID, path: 'Remote/photo.png', size: 25,
        versionId: PHOTO_VERSION, sha256: PHOTO_SHA256 }]);
      const resolve = vi.fn(() => ({ path: 'Local/photo.png' }));
      const fixture = pluginFixture(index, resolve);
      const root = document.createElement('div');
      root.innerHTML = `<span class="internal-embed" src="${link}"></span>`;
      fixture.processor(root, context('Local/Page.md'));
      expect(root.querySelector('.internal-embed')).not.toBeNull();
      const view = editorView(`Before\n![[${link}]]`, fixture.extension);
      expect(view.dom.querySelector('.akashic-preview-card')).toBeNull();
      expect(resolve).toHaveBeenCalledWith(link, 'Local/Page.md');
      expect(resolve).toHaveBeenCalledWith(link, 'Notes/Page.md');
      view.destroy();
    },
  );

  it('download from the card re-renders the real embed', async () => {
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
    index.update([{ nodeId: VIDEO_ID, path: 'Media/video.mp4', size: 25,
      versionId: VIDEO_VERSION, sha256: VIDEO_SHA256 }]);
    expect(fixture.rerender).toHaveBeenCalledWith(true);
    const button = root.querySelector<HTMLButtonElement>('.akashic-preview-card button');
    expect(button).not.toBeNull();
    fixture.download.mockImplementation(async () => {
      index.update([]);
      return 'downloaded';
    });
    button!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector('.akashic-download-button')).toBeNull();
    expect(root.querySelector('.internal-embed')).not.toBeNull();
  });

  it('an image embed of a placeholder renders the thumbnail card', async () => {
    const index = new NotDownloadedIndex();
    index.update([{
      nodeId: PHOTO_ID,
      path: 'Media/photo.png',
      size: 1_024,
      versionId: PHOTO_VERSION,
      sha256: PHOTO_SHA256,
    }]);
    const fixture = pluginFixture(index);
    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:photo', revoke: vi.fn() });
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/photo.png"></span>';

    fixture.processor(root, context('Notes/Page.md'));
    await flushPromises();

    expect(root.querySelector<HTMLImageElement>('.akashic-preview-card img')).toMatchObject({
      alt: 'photo.png',
    });
    expect(root.querySelector<HTMLImageElement>('.akashic-preview-card img')?.src).toBe('blob:photo');
    expect(fixture.thumbnailFor).toHaveBeenCalledWith(PHOTO_ID, PHOTO_SHA256);
  });

  it('a placeholder without a thumbnail renders the info card', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView('Before\n![[Media/video.mp4]]', fixture.extension);

    await flushPromises();

    expect(view.dom.querySelector('.akashic-preview-card')).not.toBeNull();
    expect(view.dom.querySelector('.akashic-preview-card img')).toBeNull();
    expect(view.dom.querySelector('.akashic-preview-card-icon')?.getAttribute('aria-label')).toBe('MP4 file');
    view.destroy();
  });

  it('card swaps in the thumbnail when its flag arrives', async () => {
    const index = incomingIndex();
    const fixture = pluginFixture(index);
    let available: (() => void) | undefined;
    Object.assign(fixture.thumbnailFor, {
      subscribe: vi.fn((_nodeId: string, _sha256: string, listener: () => void) => {
        available = listener;
        return vi.fn();
      }),
    });
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';

    fixture.processor(root, context('Notes/Page.md'));
    await flushPromises();
    expect(root.querySelector('[role="status"]')?.textContent)
      .toBe('Uploading from Android phone — 40%');
    expect(root.querySelector('button')).toBeNull();
    expect(root.querySelector('img')).toBeNull();

    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:incoming', revoke: vi.fn() });
    index.update([incomingEntry(true)]);
    available?.();

    await vi.waitFor(() => {
      expect(root.querySelector<HTMLImageElement>('.akashic-preview-card img')?.src)
        .toBe('blob:incoming');
    });
    expect(fixture.thumbnailFor).toHaveBeenLastCalledWith(VIDEO_ID, VIDEO_SHA256);
  });

  it.each(['2B.1 card', 'real embed'] as const)(
    'card becomes the %s at commit without reload', async (result) => {
      const index = incomingIndex();
      const fixture = pluginFixture(index);
      const root = document.createElement('div');
      const markup = '<span class="internal-embed" src="Media/video.mp4"></span>';
      fixture.rerender.mockImplementation(() => {
        root.innerHTML = markup;
        fixture.processor(root, context('Notes/Page.md'));
      });
      root.innerHTML = markup;
      fixture.processor(root, context('Notes/Page.md'));
      expect(root.querySelector('button')).toBeNull();

      index.update(result === '2B.1 card' ? [{
        nodeId: VIDEO_ID,
        path: 'Media/video.mp4',
        sha256: VIDEO_SHA256,
        size: 25 * 1_024 * 1_024,
        versionId: VIDEO_VERSION,
      }] : []);
      await flushPromises();

      if (result === '2B.1 card') {
        expect(root.querySelector<HTMLButtonElement>('.akashic-preview-card button')?.textContent)
          .toBe('Download');
      } else {
        expect(root.querySelector('.akashic-preview-card')).toBeNull();
        expect(root.querySelector('.internal-embed')).not.toBeNull();
      }
    },
  );

  it('a non-placeholder embed is untouched', () => {
    const fixture = pluginFixture(new NotDownloadedIndex());
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/photo.png"></span>';

    fixture.processor(root, context('Notes/Page.md'));

    expect(root.querySelector('.internal-embed')).not.toBeNull();
    expect(root.querySelector('.akashic-preview-card')).toBeNull();
    expect(fixture.thumbnailFor).not.toHaveBeenCalled();
  });

  it('resolves ordinary Markdown links and encoded destinations while keeping wiki filenames literal', () => {
    const index = new NotDownloadedIndex();
    index.update([
      { nodeId: VIDEO_ID, path: 'Media/my video(1).mp4', size: 25,
        versionId: VIDEO_VERSION, sha256: VIDEO_SHA256 },
      { nodeId: PHOTO_ID, path: 'literal%20name.png', size: 25,
        versionId: PHOTO_VERSION, sha256: PHOTO_SHA256 },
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
    expect(view.dom.querySelectorAll('.akashic-download-button')).toHaveLength(3);
    expect(view.dom.querySelectorAll('.akashic-preview-card')).toHaveLength(1);
    view.destroy();
  });

  it.each(['https://example.test/', 'http://example.test/', 'data:', 'obsidian:', 'custom:', '//example.test/'])(
    'never resolves external destinations via basename: %s', (prefix) => {
      const resolve = vi.fn(() => ({ path: 'Media/video.mp4' }));
      expect(videoIndex().resolve(`${prefix}video.mp4`, 'Note.md', resolve)).toBeNull();
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it('the reading-view processor replaces an embed and keeps a plain link inline', () => {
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
    expect([...buttons].map((button) => button.textContent)).toEqual(['Download (25 MB)']);
    expect(root.querySelector('.akashic-preview-card')).not.toBeNull();
    expect(root.querySelector('.internal-embed')).toBeNull();
    expect(root.querySelector('a.internal-link')?.nextElementSibling).toBe(buttons[0]);
  });

  it('the live-preview plugin renders cards for embeds and inline buttons for links', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView(
      '![[Media/video.mp4]] [[video.mp4]] [[missing.pdf]] ![](<../Media/video.mp4>)',
      fixture.extension,
    );

    const buttons = view.dom.querySelectorAll<HTMLButtonElement>('.akashic-download-button');
    expect([...buttons].map((button) => button.textContent)).toEqual(['Download (25 MB)']);
    expect(view.dom.querySelectorAll('.akashic-preview-card')).toHaveLength(2);
    index.update([]);
    expect(view.dom.querySelector('.akashic-download-button')).toBeNull();
    expect(view.dom.querySelector('.akashic-preview-card')).toBeNull();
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
      { nodeId: VIDEO_ID, path: 'Media/video(1).mp4', size: 25 * 1_024 * 1_024,
        versionId: VIDEO_VERSION, sha256: VIDEO_SHA256 },
      { nodeId: PHOTO_ID, path: 'Media/my photo.png', size: 1_024,
        versionId: PHOTO_VERSION, sha256: PHOTO_SHA256 },
    ]);
    const fixture = pluginFixture(index);
    const view = editorView([
      '![](Media/video(1).mp4)',
      '![](Media/video(1).mp4 "Video title")',
      '![](<../Media/my photo.png>)',
      "![](<../Media/my photo.png> 'Photo title')",
      '![](<../Media/my photo.png> (Photo title))',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-preview-card')).toHaveLength(5);
    view.destroy();
  });

  it('the live-preview scanner allows whitespace around CommonMark destinations', () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const view = editorView([
      '![]( Media/video.mp4 )',
      '![](\t<../Media/video.mp4>\t)',
    ].join('\n'), fixture.extension);

    expect(view.dom.querySelectorAll('.akashic-preview-card')).toHaveLength(2);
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
    expect(view.dom.querySelectorAll('.akashic-preview-card')).toHaveLength(1);
    view.destroy();
  });

  it('the live-preview card takes precedence over Obsidian\'s embed widget range', () => {
    const fixture = pluginFixture(videoIndex());
    const text = 'X ![[Media/video.mp4]]';
    const start = text.indexOf('!');
    const nativeEmbed = EditorView.decorations.of(Decoration.set([
      Decoration.replace({ widget: new NativeEmbedWidget() }).range(start, text.length),
    ]));
    const view = editorView(text, [nativeEmbed, fixture.extension]);

    expect(view.dom.querySelector('.akashic-preview-card')).not.toBeNull();
    expect(view.dom.querySelector('.native-embed-widget')).toBeNull();
    view.destroy();
  });

  it('the live-preview card reveals editable Markdown when the cursor enters the embed', () => {
    const fixture = pluginFixture(videoIndex());
    const text = 'Before ![[Media/video.mp4]] after';
    const view = editorView(text, fixture.extension);

    expect(view.dom.querySelector('.akashic-preview-card')).not.toBeNull();
    view.dispatch({ selection: { anchor: text.indexOf('video.mp4') } });
    expect(view.dom.querySelector('.akashic-preview-card')).toBeNull();
    expect(view.dom.textContent).toContain('Media/video.mp4');
    view.destroy();
  });

  it('clicking a card calls download with the node id', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.processor(root, context('Notes/Page.md'));

    root.querySelector<HTMLButtonElement>('.akashic-preview-card button')!.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.download).toHaveBeenCalledOnce();
    expect(fixture.download).toHaveBeenCalledWith(VIDEO_ID);
    expect(fixture.updateOptions).toHaveBeenCalled();
  });

  it('download failure shows the failed state and keeps the card', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    fixture.download.mockRejectedValueOnce(new Error('private path: Media/video.mp4'));
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.processor(root, context('Notes/Page.md'));
    const button = root.querySelector<HTMLButtonElement>('.akashic-preview-card button')!;

    button.click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.updateOptions).toHaveBeenCalled();
    expect((Notice as unknown as { messages: string[] }).messages).toEqual([]);
    expect(root.querySelector('[role="status"]')?.textContent).toBe('Download failed — try again');
    expect(button.disabled).toBe(false);

    button.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.download).toHaveBeenCalledTimes(2);
  });

  it('an offline download keeps the card with no-connection feedback', async () => {
    const fixture = pluginFixture(videoIndex());
    fixture.download.mockResolvedValueOnce('offline');
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    fixture.processor(root, context('Notes/Page.md'));

    root.querySelector<HTMLButtonElement>('.akashic-preview-card button')?.click();
    await flushPromises();

    expect(root.querySelector('[role="status"]')?.textContent).toBe('Not downloaded — no connection');
    expect(root.querySelector('.akashic-preview-card')).not.toBeNull();
  });

  it('a download transfer renders progress on the card', () => {
    const index = new NotDownloadedIndex();
    index.update(
      [{
        nodeId: VIDEO_ID,
        path: 'Media/video.mp4',
        sha256: VIDEO_SHA256,
        size: 25 * 1_024 * 1_024,
        versionId: VIDEO_VERSION,
      }],
      {
        path: 'Media/video.mp4',
        doneBytes: 5 * 1_024 * 1_024,
        totalBytes: 25 * 1_024 * 1_024,
        direction: 'down',
      },
    );
    const fixture = pluginFixture(index);
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';

    fixture.processor(root, context('Notes/Page.md'));

    expect(root.querySelector('[role="status"]')?.textContent).toBe('Downloading… 20%');
    expect(root.querySelector<HTMLProgressElement>('progress')?.value).toBe(0.2);
    expect(root.querySelector<HTMLButtonElement>('.akashic-preview-card button')?.disabled).toBe(true);
  });

  it('a plain link keeps the inline Download button', () => {
    const fixture = pluginFixture(videoIndex());
    const root = document.createElement('div');
    root.innerHTML = '<a class="internal-link" data-href="Media/video.mp4">video</a>';

    fixture.processor(root, context('Notes/Page.md'));

    expect(root.querySelector('.akashic-preview-card')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('.akashic-download-button')?.textContent).toBe('Download (25 MB)');
  });

  it.each(['reading', 'live preview'])('a mounted %s card refreshes when its late thumbnail arrives', async (mode) => {
    const fixture = pluginFixture(videoIndex());
    let available: (() => void) | undefined;
    const unsubscribe = vi.fn();
    Object.assign(fixture.thumbnailFor, {
      subscribe: vi.fn((_nodeId: string, _versionId: string, listener: () => void) => {
        available = listener;
        return unsubscribe;
      }),
    });
    const children: RenderChild[] = [];
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    const view = mode === 'live preview' ? editorView('Before\n![[Media/video.mp4]]', fixture.extension) : null;
    if (view === null) fixture.processor(root, context('Notes/Page.md', children));
    const container = view?.dom ?? root;
    await vi.waitFor(() => expect(fixture.thumbnailFor).toHaveBeenCalledOnce());
    expect(container.querySelector('.akashic-preview-card img')).toBeNull();
    const revoke = vi.fn();
    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:late-preview', revoke });
    available?.();
    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>('.akashic-preview-card img')?.src).toBe('blob:late-preview'));
    if (view === null) children[0]?.unload();
    else view.destroy();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledOnce();
    available?.();
    expect(fixture.thumbnailFor).toHaveBeenCalledTimes(2);
  });

  it('revokes a thumbnail object URL when a card is unrendered', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const revoke = vi.fn();
    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:video', revoke });
    const root = document.createElement('div');
    root.innerHTML = '<span class="internal-embed" src="Media/video.mp4"></span>';
    const children: RenderChild[] = [];

    fixture.processor(root, context('Notes/Page.md', children));
    await flushPromises();
    children[0]?.unload();

    expect(revoke).toHaveBeenCalledOnce();
  });

  it('revokes a live-preview thumbnail when its widget is destroyed', async () => {
    const fixture = pluginFixture(videoIndex());
    const revoke = vi.fn();
    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:video', revoke });
    const view = editorView('Before\n![[Media/video.mp4]]', fixture.extension);
    await flushPromises();

    view.destroy();

    expect(revoke).toHaveBeenCalledOnce();
  });

  it('revokes a live-preview thumbnail after an equivalent widget refresh reuses its DOM', async () => {
    const index = videoIndex();
    const fixture = pluginFixture(index);
    const revoke = vi.fn();
    fixture.thumbnailFor.mockResolvedValue({ url: 'blob:video', revoke });
    const view = editorView('Before\n![[Media/video.mp4]]', fixture.extension);
    await flushPromises();
    const card = view.dom.querySelector<HTMLElement>('.akashic-preview-card');
    expect(card).not.toBeNull();
    const widgetDOM = card!.parentElement as HTMLElement & { cmView?: { widget?: unknown } };
    const originalWidget = widgetDOM.cmView?.widget;
    expect(originalWidget).toBeDefined();

    view.dispatch({
      changes: {
        from: view.state.doc.toString().indexOf('!'),
        to: view.state.doc.length,
        insert: '![](Media/video.mp4)',
      },
    });

    expect(view.dom.querySelector('.akashic-preview-card')).toBe(card);
    expect(widgetDOM.cmView?.widget).not.toBe(originalWidget);
    index.update([]);
    expect(view.dom.querySelector('.akashic-preview-card')).toBeNull();
    await flushPromises();
    expect(revoke).toHaveBeenCalledOnce();
    view.destroy();
    await flushPromises();
    expect(revoke).toHaveBeenCalledOnce();
  });
});

describe('reloadStaleEmbeds', () => {
  it('reloads Obsidian\'s embed that loaded the empty placeholder once the card steps aside', async () => {
    // 2B.2 device check Q2: the note synced ahead of its photo, so Obsidian drew its
    // embed while the file was missing, healed it into the 0-byte placeholder and
    // kept that broken image after the download, until the note was reopened.
    const index = new NotDownloadedIndex();
    index.update([{ ...incomingEntry(), nodeId: PHOTO_ID, path: 'Media/photo.png', sha256: PHOTO_SHA256 }]);
    const fixture = pluginFixture(index);
    const text = 'X ![[Media/photo.png]]';
    const native = new CachedNativeEmbed('Media/photo.png');
    const nativeEmbed = EditorView.decorations.of(Decoration.set([
      Decoration.replace({ widget: native }).range(text.indexOf('!'), text.length),
    ]));
    const view = editorView(text, [nativeEmbed, fixture.extension]);
    expect(view.dom.querySelector('.akashic-preview-card')).not.toBeNull();

    index.update([]);
    await nextFrame();

    expect(view.dom.querySelector('.akashic-preview-card')).toBeNull();
    expect(view.dom.contains(native.image)).toBe(true);
    expect(native.image.getAttribute('src')).toBe('app://local/Media/photo.png?7');
    view.destroy();
  });

  it('reloads failed image, video and audio embeds once per file version', () => {
    const root = document.createElement('div');
    const image = failedMedia(root, 'img', 'photo.png');
    const video = failedMedia(root, 'video', 'clip.mp4');
    const audio = failedMedia(root, 'audio', 'memo.m4a|Memo');
    // A freshly built live-preview image sits in Obsidian's image wrapper.
    const wrapped = failedMedia(root, 'img', 'wrapped.png');
    const wrapper = wrapped.parentElement!.appendChild(document.createElement('div'));
    wrapper.className = 'image-wrapper';
    wrapper.appendChild(wrapped);
    let mtime = 7;
    const resolve = vi.fn((path: string) => ({ url: `app://local/${path}?${mtime}`, size: 10, mtime }));

    reloadStaleEmbeds(root, 'Notes/Page.md', resolve);
    expect(image.getAttribute('src')).toBe('app://local/photo.png?7');
    expect(video.getAttribute('src')).toBe('app://local/clip.mp4?7#t=0.001');
    expect(audio.getAttribute('src')).toBe('app://local/memo.m4a?7');
    expect(wrapped.getAttribute('src')).toBe('app://local/wrapped.png?7');
    expect(resolve).toHaveBeenCalledWith('memo.m4a', 'Notes/Page.md');

    image.setAttribute('src', 'still-broken');
    reloadStaleEmbeds(root, 'Notes/Page.md', resolve);
    expect(image.getAttribute('src')).toBe('still-broken');

    mtime = 8;
    reloadStaleEmbeds(root, 'Notes/Page.md', resolve);
    expect(image.getAttribute('src')).toBe('app://local/photo.png?8');
  });

  it('leaves working, nested, empty and unresolved embeds alone', () => {
    const root = document.createElement('div');
    const loaded = failedMedia(root, 'img', 'loaded.png');
    Object.defineProperty(loaded, 'naturalWidth', { value: 64 });
    const loading = failedMedia(root, 'img', 'loading.png');
    Object.defineProperty(loading, 'complete', { value: false });
    const playing = failedMedia(root, 'video', 'playing.mp4');
    Object.defineProperty(playing, 'error', { value: null });
    Object.defineProperty(playing, 'networkState', { value: 1 });
    const empty = failedMedia(root, 'img', 'empty.png');
    const missing = failedMedia(root, 'img', 'missing.png');
    const note = root.appendChild(document.createElement('div'));
    note.className = 'internal-embed';
    note.setAttribute('src', 'Note');
    // A nested embed's media is never reloaded with the outer note's file.
    const nested = failedMedia(note.appendChild(document.createElement('div')), 'img', 'inner.png');
    // A note embed is never treated as media, even around a failed preview card image.
    const card = note.appendChild(document.createElement('span'));
    card.className = 'akashic-preview-card';
    const cardImage = card.appendChild(document.createElement('img'));
    cardImage.setAttribute('src', 'broken');
    Object.defineProperty(cardImage, 'complete', { value: true });
    Object.defineProperty(cardImage, 'naturalWidth', { value: 0 });
    const resolve = vi.fn((path: string) => path === 'missing.png' || path === 'inner.png' ? null
      : { url: `app://local/${path}`, size: path === 'empty.png' ? 0 : 10, mtime: 1 });

    reloadStaleEmbeds(root, 'Notes/Page.md', resolve);

    for (const media of [loaded, loading, playing, empty, missing, nested, cardImage]) {
      expect(media.getAttribute('src')).toBe('broken');
    }
  });
});

class CachedNativeEmbed extends WidgetType {
  readonly image: HTMLImageElement;
  private readonly container: HTMLElement;

  constructor(src: string) {
    super();
    // Obsidian builds an embed widget's DOM once and returns it from every toDOM.
    this.container = document.createElement('div');
    this.container.className = 'internal-embed media-embed image-embed is-loaded';
    this.container.setAttribute('src', src);
    this.image = this.container.appendChild(document.createElement('img'));
    this.image.setAttribute('src', 'app://local/empty-placeholder');
    Object.defineProperty(this.image, 'complete', { value: true });
    Object.defineProperty(this.image, 'naturalWidth', { value: 0 });
  }

  override eq(other: CachedNativeEmbed): boolean {
    return other === this;
  }

  override toDOM(): HTMLElement {
    return this.container;
  }
}

function failedMedia<T extends 'img' | 'video' | 'audio'>(
  parent: HTMLElement,
  tag: T,
  src: string,
): HTMLElementTagNameMap[T] {
  const container = parent.appendChild(document.createElement('span'));
  container.className = 'internal-embed media-embed';
  container.setAttribute('src', src);
  const media = container.appendChild(document.createElement(tag));
  media.setAttribute('src', 'broken');
  if (tag === 'img') {
    Object.defineProperty(media, 'complete', { value: true, configurable: true });
    Object.defineProperty(media, 'naturalWidth', { value: 0, configurable: true });
  } else {
    Object.defineProperty(media, 'error', { value: { code: 4 }, configurable: true });
  }
  return media;
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function videoIndex(): NotDownloadedIndex {
  const index = new NotDownloadedIndex();
  index.update([{
    nodeId: VIDEO_ID,
    path: 'Media/video.mp4',
    sha256: VIDEO_SHA256,
    size: 25 * 1_024 * 1_024,
    versionId: VIDEO_VERSION,
  }]);
  return index;
}

function incomingEntry(thumbnail = false) {
  return {
    nodeId: VIDEO_ID,
    path: 'Media/video.mp4',
    sha256: VIDEO_SHA256,
    size: 25 * 1_024 * 1_024,
    versionId: null,
    thumbnail,
    incoming: { deviceName: 'Android phone', percent: 40, waiting: false },
  };
}

function incomingIndex(): NotDownloadedIndex {
  const index = new NotDownloadedIndex();
  index.update([incomingEntry()]);
  return index;
}

type DownloadResult = 'downloaded' | 'offline' | 'failed';
type RenderChild = { load(): void; unload(): void };

class NativeEmbedWidget extends WidgetType {
  override toDOM(view: EditorView): HTMLElement {
    const element = view.dom.ownerDocument.createElement('span');
    element.className = 'native-embed-widget';
    return element;
  }
}

function pluginFixture(index: NotDownloadedIndex, resolve: (path: string) => {
  path: string;
  stat?: { size: number; mtime: number };
} = vi.fn((path: string) => ({
  path: path === 'video.mp4' ? 'Media/video.mp4' : path.replace(/^\.\.\//, ''),
  stat: { size: 2_048, mtime: 7 },
}))): {
  processor: MarkdownPostProcessor;
  extension: Extension;
  download: ReturnType<typeof vi.fn<(nodeId: string) => Promise<DownloadResult>>>;
  thumbnailFor: ReturnType<typeof vi.fn<(nodeId: string, versionId: string) => Promise<{
    url: string;
    revoke(): void;
  } | null>>>;
  updateOptions: ReturnType<typeof vi.fn>;
  rerender: ReturnType<typeof vi.fn>;
} {
  let processor: MarkdownPostProcessor | null = null;
  let extension: Extension | null = null;
  const download = vi.fn<(nodeId: string) => Promise<DownloadResult>>(async () => 'downloaded');
  const thumbnailFor = vi.fn(async () => null);
  const updateOptions = vi.fn();
  const rerender = vi.fn();
  const plugin = {
    app: {
      metadataCache: { getFirstLinkpathDest: resolve },
      vault: {
        getResourcePath: (file: { path: string; stat: { mtime: number } }) =>
          `app://local/${file.path}?${file.stat.mtime}`,
      },
      workspace: { updateOptions, getLeavesOfType: () => [{ view: { previewMode: { rerender } } }] },
    },
    register: vi.fn(),
    registerMarkdownPostProcessor: vi.fn((next: MarkdownPostProcessor) => {
      processor = next;
      return next;
    }),
    registerEditorExtension: vi.fn((next: Extension) => {
      extension = next;
    }),
  } as unknown as Plugin;
  registerDownloadButtons(plugin, index, download, thumbnailFor);
  if (processor === null || extension === null) throw new Error('Download buttons were not registered');
  return { processor, extension, download, thumbnailFor, updateOptions, rerender };
}

function editorView(text: string, extension: Extension): EditorView {
  const state = EditorState.create({
    doc: text,
    selection: { anchor: text.length },
    extensions: [
      editorInfoField.init(() => ({ file: { path: 'Notes/Page.md' } } as never)),
      editorLivePreviewField.init(() => true),
      extension,
    ],
  });
  return new EditorView({ state, parent: document.body });
}

function context(sourcePath: string, children: RenderChild[] = []): Parameters<MarkdownPostProcessor>[1] {
  return {
    sourcePath,
    addChild(child: RenderChild) {
      children.push(child);
      child.load();
    },
  } as unknown as Parameters<MarkdownPostProcessor>[1];
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
