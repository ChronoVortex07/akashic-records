import type { App } from 'obsidian';

import { thumbnailType, type ThumbnailType } from './imageType';

const MAX_LONG_SIDE_PX = 320;
const MAX_THUMBNAIL_BYTES = 49_152;
const RENDER_TIMEOUT_MS = 10_000;
const QUALITIES = [0.8, 0.7, 0.6, 0.5, 0.4] as const;

const IMAGE_EXTENSIONS = new Set([
  'avif', 'bmp', 'gif', 'heic', 'heif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'tif', 'tiff', 'webp',
]);
const VIDEO_EXTENSIONS = new Set([
  'm4v', 'mkv', 'mov', 'mp4', 'ogv', 'webm',
]);

export function supportsThumbnail(extension: string): boolean {
  const normalized = extension.toLocaleLowerCase('en-US').replace(/^\./, '');
  return IMAGE_EXTENSIONS.has(normalized) || VIDEO_EXTENSIONS.has(normalized) || normalized === 'pdf';
}

export interface ThumbnailResult {
  data: Uint8Array;
  type: ThumbnailType;
}

export interface ThumbnailRenderInput {
  path: string;
  bytes: Uint8Array | null;
  extension: string;
}

export interface ThumbnailRenderer {
  render(input: ThumbnailRenderInput): Promise<ThumbnailResult | null>;
}

type CanvasEncoder = Pick<HTMLCanvasElement, 'toBlob'>;

interface PdfViewport {
  width: number;
  height: number;
}

interface PdfRenderTask {
  promise: Promise<void>;
  cancel(): void;
}

interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport;
  render(options: { canvasContext: CanvasRenderingContext2D; viewport: PdfViewport }): PdfRenderTask;
}

interface PdfDocument {
  getPage(pageNumber: number): Promise<PdfPage>;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}

interface PdfJs {
  getDocument(options: { data: Uint8Array }): PdfLoadingTask;
}

/** Encode WebP when supported, otherwise JPEG, reducing quality through the fixed 0.8…0.4 range. */
export async function encodeWithinLimit(canvas: CanvasEncoder): Promise<ThumbnailResult | null> {
  for (const quality of QUALITIES) {
    const result = await encodedBlobResult(canvas, 'image/webp', quality);
    if (result?.type !== 'image/webp') break;
    if (result.data.byteLength <= MAX_THUMBNAIL_BYTES) return result;
  }

  for (const quality of QUALITIES) {
    const result = await encodedBlobResult(canvas, 'image/jpeg', quality);
    if (result?.type !== 'image/jpeg') return null;
    if (result.data.byteLength <= MAX_THUMBNAIL_BYTES) return result;
  }
  return null;
}

export function createBrowserThumbnailRenderer(app: App): ThumbnailRenderer {
  return {
    async render(input): Promise<ThumbnailResult | null> {
      const document = app.workspace.containerEl.ownerDocument;
      const view = document.defaultView;
      if (view === null) return null;
      const controller = new AbortController();
      try {
        return await withTimeout(
          renderInBrowser(document, input, controller.signal, (path) => app.vault.adapter.getResourcePath(path)),
          RENDER_TIMEOUT_MS,
          view,
          controller,
        );
      } catch {
        return null;
      }
    },
  };
}

async function renderInBrowser(
  document: Document,
  input: ThumbnailRenderInput,
  signal: AbortSignal,
  resourcePath: (path: string) => string,
): Promise<ThumbnailResult | null> {
  const extension = input.extension.toLocaleLowerCase('en-US').replace(/^\./, '');
  if (IMAGE_EXTENSIONS.has(extension)) return renderImage(document, input, signal);
  if (VIDEO_EXTENSIONS.has(extension)) return renderVideo(document, signal, resourcePath(input.path));
  if (extension === 'pdf') return renderPdf(document, input, signal);
  return null;
}

async function renderImage(
  document: Document,
  input: ThumbnailRenderInput,
  signal: AbortSignal,
): Promise<ThumbnailResult | null> {
  const bytes = input.bytes;
  if (bytes === null) return null;
  throwIfAborted(signal);
  const view = requiredView(document);
  const copy = Uint8Array.from(bytes);
  const bitmap = await view.createImageBitmap(new Blob([copy.buffer]));
  try {
    throwIfAborted(signal);
    const canvas = drawSource(document, bitmap, bitmap.width, bitmap.height);
    return canvas === null ? null : encodeWithinLimit(canvas);
  } finally {
    bitmap.close();
  }
}

async function renderVideo(
  document: Document,
  signal: AbortSignal,
  resourcePath: string,
): Promise<ThumbnailResult | null> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = resourcePath;
  try {
    await mediaEvent(video, 'loadeddata', signal);
    const target = Number.isFinite(video.duration) && video.duration > 0
      ? Math.min(1, video.duration * 0.1)
      : 0;
    if (target > 0) {
      video.currentTime = target;
      await mediaEvent(video, 'seeked', signal);
    }
    throwIfAborted(signal);
    const canvas = drawSource(document, video, video.videoWidth, video.videoHeight);
    return canvas === null ? null : encodeWithinLimit(canvas);
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

async function renderPdf(
  document: Document,
  input: ThumbnailRenderInput,
  signal: AbortSignal,
): Promise<ThumbnailResult | null> {
  const bytes = input.bytes;
  if (bytes === null) return null;
  throwIfAborted(signal);
  const { loadPdfJs } = await import('obsidian');
  const pdfJs = await loadPdfJs() as unknown as PdfJs;
  const loading = pdfJs.getDocument({ data: Uint8Array.from(bytes) });
  let cleanup: Promise<void> | null = null;
  const destroyLoading = (): Promise<void> => {
    if (cleanup !== null) return cleanup;
    try {
      cleanup = loading.destroy().catch(() => undefined);
    } catch {
      cleanup = Promise.resolve();
    }
    return cleanup;
  };
  const abortLoading = () => { void destroyLoading(); };
  signal.addEventListener('abort', abortLoading, { once: true });
  try {
    throwIfAborted(signal);
    const pdf = await loading.promise;
    throwIfAborted(signal);
    const page = await pdf.getPage(1);
    throwIfAborted(signal);
    const original = page.getViewport({ scale: 1 });
    const scale = fitScale(original.width, original.height);
    const viewport = page.getViewport({ scale });
    const canvas = sizedCanvas(document, viewport.width, viewport.height);
    const context = canvas.getContext('2d');
    if (context === null) return null;
    const rendering = page.render({ canvasContext: context, viewport });
    const cancel = () => rendering.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await rendering.promise;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    throwIfAborted(signal);
    return encodeWithinLimit(canvas);
  } finally {
    signal.removeEventListener('abort', abortLoading);
    await destroyLoading();
  }
}

function drawSource(
  document: Document,
  source: CanvasImageSource,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const scale = fitScale(width, height);
  const canvas = sizedCanvas(document, width * scale, height * scale);
  const context = canvas.getContext('2d');
  if (context === null) return null;
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function sizedCanvas(document: Document, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function fitScale(width: number, height: number): number {
  return Math.min(1, MAX_LONG_SIDE_PX / Math.max(width, height));
}

function mediaEvent(video: HTMLVideoElement, name: 'loadeddata' | 'seeked', signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener(name, loaded);
      video.removeEventListener('error', failed);
      signal.removeEventListener('abort', aborted);
    };
    const loaded = () => {
      cleanup();
      resolve();
    };
    const failed = () => {
      cleanup();
      reject(new Error('Video thumbnail could not be decoded'));
    };
    const aborted = () => {
      cleanup();
      reject(new Error('Thumbnail rendering timed out'));
    };
    if (signal.aborted) {
      aborted();
      return;
    }
    video.addEventListener(name, loaded, { once: true });
    video.addEventListener('error', failed, { once: true });
    signal.addEventListener('abort', aborted, { once: true });
  });
}

function requiredView(document: Document): Window & typeof globalThis {
  const view = document.defaultView;
  if (view === null) throw new Error('Thumbnail rendering document has no window');
  return view;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Thumbnail rendering timed out');
}

function canvasBlob(canvas: CanvasEncoder, type: ThumbnailType, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encodedBlobResult(
  canvas: CanvasEncoder,
  requestedType: ThumbnailType,
  quality: number,
): Promise<ThumbnailResult | null> {
  const blob = await canvasBlob(canvas, requestedType, quality);
  if (blob === null) return null;
  const data = new Uint8Array(await blob.arrayBuffer());
  const type = thumbnailType(data);
  return type === null ? null : { data, type };
}

function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  view: Window,
  controller: AbortController,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = view.setTimeout(() => {
      controller.abort();
      // Some browser decoders cannot be cancelled. Keep the scheduler slot until
      // their promise settles and cleanup runs; timeout must never permit overlap.
    }, milliseconds);
    void promise.then(
      (value) => {
        view.clearTimeout(timer);
        if (controller.signal.aborted) reject(new Error('Thumbnail rendering timed out'));
        else resolve(value);
      },
      (error: unknown) => {
        view.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('Thumbnail rendering failed'));
      },
    );
  });
}
