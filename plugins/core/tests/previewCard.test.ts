// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import { renderPreviewCard } from '../src/ui/PreviewCard';
import { PlaceholderOpenView } from '../src/ui/PlaceholderOpenView';
import { deferred, flush } from './helpers';

const previewInput = (name: string) => ({
  name,
  size: 1_024,
  extension: 'jpg',
  thumbnail: null,
  state: 'idle' as const,
  onDownload: vi.fn(),
});

describe('renderPreviewCard', () => {
  it('renders an accessible thumbnail card', () => {
    const container = document.createElement('div');
    const onDownload = vi.fn();

    renderPreviewCard(container, {
      name: 'holiday photo.jpg',
      size: 25 * 1_024 * 1_024,
      extension: 'jpg',
      thumbnail: { url: 'blob:holiday' },
      state: 'idle',
      onDownload,
    });

    const image = container.querySelector<HTMLImageElement>('img');
    expect(image?.src).toBe('blob:holiday');
    expect(image?.alt).toBe('holiday photo.jpg');
    expect(container.querySelector('.akashic-preview-card-name')?.textContent).toBe('holiday photo.jpg');
    expect(container.querySelector('.akashic-preview-card-meta')?.textContent).toBe('JPG · 25 MB');
    const button = container.querySelector<HTMLButtonElement>('button');
    expect(button?.textContent).toBe('Download');
    expect(button?.disabled).toBe(false);

    button?.click();
    expect(onDownload).toHaveBeenCalledOnce();
  });

  it('renders a labelled type icon when no thumbnail exists', () => {
    const container = document.createElement('div');

    renderPreviewCard(container, {
      name: 'archive.zip',
      size: 2_048,
      extension: 'zip',
      thumbnail: null,
      state: 'idle',
      onDownload: vi.fn(),
    });

    expect(container.querySelector('img')).toBeNull();
    const icon = container.querySelector('.akashic-preview-card-icon');
    expect(icon?.getAttribute('aria-label')).toBe('ZIP file');
    expect(icon?.getAttribute('data-icon')).toBe('file-archive');
    expect(container.textContent).toContain('archive.zip');
    expect(container.textContent).toContain('ZIP · 2 KB');
  });

  it.each([
    ['offline', undefined, 'Not downloaded — no connection'],
    ['failed', undefined, 'Download failed — try again'],
    ['downloading', 0.42, 'Downloading… 42%'],
  ] as const)('renders the %s state', (state, progress, message) => {
    const container = document.createElement('div');

    renderPreviewCard(container, {
      name: 'manual.pdf',
      size: 1_024,
      extension: 'pdf',
      thumbnail: null,
      state,
      ...(progress === undefined ? {} : { progress }),
      onDownload: vi.fn(),
    });

    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
    expect(container.querySelector<HTMLButtonElement>('button')?.disabled).toBe(state === 'downloading');
    if (state === 'downloading') {
      expect(container.querySelector<HTMLProgressElement>('progress')?.value).toBe(0.42);
    }
  });

  it('card shows incoming progress without a download button', () => {
    const container = document.createElement('div');

    renderPreviewCard(container, {
      name: 'manual.pdf',
      size: 10_240,
      extension: 'pdf',
      thumbnail: null,
      state: 'incoming',
      incoming: { deviceName: 'Android phone', percent: 40, waiting: false },
      onDownload: vi.fn(),
    });

    expect(container.querySelector('[role="status"]')?.textContent)
      .toBe('Uploading from Android phone — 40%');
    expect(container.querySelector('button')).toBeNull();
  });

  it('unknown device name says another device', () => {
    const container = document.createElement('div');

    renderPreviewCard(container, {
      name: 'manual.pdf',
      size: 10_240,
      extension: 'pdf',
      thumbnail: null,
      state: 'incoming',
      incoming: { deviceName: null, percent: 40, waiting: true },
      onDownload: vi.fn(),
    });

    expect(container.querySelector('[role="status"]')?.textContent)
      .toBe('Waiting for another device — 40%');
    expect(container.querySelector('button')).toBeNull();
  });
});

describe('PlaceholderOpenView', () => {
  it('replaces and revokes a loaded thumbnail when the content SHA changes', async () => {
    const container = document.createElement('div');
    const view = new PlaceholderOpenView(container);
    const oldThumbnail = { url: 'blob:old', revoke: vi.fn() };
    const newThumbnail = { url: 'blob:new', revoke: vi.fn() };

    view.render(previewInput('old.jpg'), {
      nodeId: '1'.repeat(32), sha256: 'a'.repeat(64), load: async () => oldThumbnail,
    });
    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>('img')?.src).toBe('blob:old'));

    view.render(previewInput('new.jpg'), {
      nodeId: '1'.repeat(32), sha256: 'b'.repeat(64), load: async () => newThumbnail,
    });
    expect(oldThumbnail.revoke).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>('img')?.src).toBe('blob:new'));

    view.dispose();
    expect(newThumbnail.revoke).toHaveBeenCalledOnce();
  });

  it('revokes and ignores an old request that resolves after the content SHA changes', async () => {
    const container = document.createElement('div');
    const view = new PlaceholderOpenView(container);
    const oldRequest = deferred<{ url: string; revoke(): void } | null>();
    const oldThumbnail = { url: 'blob:late-old', revoke: vi.fn() };
    const newThumbnail = { url: 'blob:current', revoke: vi.fn() };

    view.render(previewInput('old.jpg'), {
      nodeId: '1'.repeat(32), sha256: 'a'.repeat(64), load: () => oldRequest.promise,
    });
    view.render(previewInput('new.jpg'), {
      nodeId: '1'.repeat(32), sha256: 'b'.repeat(64), load: async () => newThumbnail,
    });
    await vi.waitFor(() => expect(container.querySelector<HTMLImageElement>('img')?.src).toBe('blob:current'));

    oldRequest.resolve(oldThumbnail);
    await flush();

    expect(oldThumbnail.revoke).toHaveBeenCalledOnce();
    expect(container.querySelector<HTMLImageElement>('img')?.src).toBe('blob:current');
    expect(newThumbnail.revoke).not.toHaveBeenCalled();
    view.dispose();
  });
});
