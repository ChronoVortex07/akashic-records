// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest';

import { renderPreviewCard } from '../src/ui/PreviewCard';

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
});
