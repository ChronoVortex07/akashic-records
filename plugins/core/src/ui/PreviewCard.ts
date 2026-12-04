import { setIcon } from 'obsidian';

import { formatBytes } from './format';

export interface PreviewCardIncoming {
  deviceName: string | null;
  percent: number;
  waiting: boolean;
}

export interface PreviewCardInput {
  name: string;
  size: number;
  extension: string;
  thumbnail: { url: string } | null;
  state: 'idle' | 'downloading' | 'offline' | 'failed' | 'incoming';
  incoming?: PreviewCardIncoming;
  progress?: number;
  onDownload: () => void;
}

/** Renders one self-contained attachment preview using text-only user data. */
export function renderPreviewCard(container: HTMLElement, input: PreviewCardInput): void {
  const document = container.ownerDocument;
  container.replaceChildren();

  const card = document.createElement('span');
  card.className = 'akashic-preview-card';
  card.dataset.state = input.state;
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', input.state === 'incoming'
    ? `${input.name}, ${incomingText(input.incoming)}`
    : `${input.name}, not downloaded`);

  const media = document.createElement('span');
  media.className = 'akashic-preview-card-media';
  if (input.thumbnail === null) {
    const icon = document.createElement('span');
    icon.className = 'akashic-preview-card-icon';
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', typeLabel(input.extension));
    setIcon(icon, typeIcon(input.extension));
    media.append(icon);
  } else {
    const image = document.createElement('img');
    image.className = 'akashic-preview-card-thumbnail';
    image.src = input.thumbnail.url;
    image.alt = input.name;
    media.append(image);
  }
  card.append(media);

  const details = document.createElement('span');
  details.className = 'akashic-preview-card-details';
  const name = document.createElement('span');
  name.className = 'akashic-preview-card-name';
  name.textContent = input.name;
  details.append(name);
  const meta = document.createElement('span');
  meta.className = 'akashic-preview-card-meta';
  meta.textContent = `${typeName(input.extension)} · ${formatBytes(input.size)}`;
  details.append(meta);

  const statusText = stateText(input);
  if (statusText !== null) {
    const status = document.createElement('span');
    status.className = 'akashic-preview-card-status';
    status.setAttribute('role', 'status');
    status.textContent = statusText;
    details.append(status);
    if (input.state === 'downloading') {
      const progress = document.createElement('progress');
      progress.className = 'akashic-preview-card-progress';
      progress.max = 1;
      progress.value = normalizedProgress(input.progress);
      progress.setAttribute('aria-label', `Downloading ${input.name}`);
      details.append(progress);
    }
  }
  card.append(details);

  if (input.state !== 'incoming') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'akashic-preview-card-download';
    button.textContent = 'Download';
    button.disabled = input.state === 'downloading';
    button.addEventListener('click', () => {
      if (!button.disabled) input.onDownload();
    });
    card.append(button);
  }
  container.append(card);
}

function stateText(input: PreviewCardInput): string | null {
  if (input.state === 'incoming') return incomingText(input.incoming);
  if (input.state === 'offline') return 'Not downloaded — no connection';
  if (input.state === 'failed') return 'Download failed — try again';
  if (input.state === 'downloading') {
    return input.progress === undefined
      ? 'Downloading…'
      : `Downloading… ${Math.round(normalizedProgress(input.progress) * 100)}%`;
  }
  return null;
}

function incomingText(incoming: PreviewCardIncoming | undefined): string {
  const detail = incoming ?? { deviceName: null, percent: 0, waiting: false };
  const action = detail.waiting ? 'Waiting' : 'Uploading';
  const preposition = detail.waiting ? 'for' : 'from';
  return `${action} ${preposition} ${detail.deviceName ?? 'another device'} — ${normalizedPercent(detail.percent)}%`;
}

function normalizedPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.round(Math.max(0, Math.min(100, percent)));
}

function normalizedProgress(progress: number | undefined): number {
  if (progress === undefined || !Number.isFinite(progress)) return 0;
  return Math.max(0, Math.min(1, progress));
}

function typeName(extension: string): string {
  const normalized = extension.trim().toLocaleUpperCase('en-US');
  return normalized === '' ? 'File' : normalized;
}

function typeLabel(extension: string): string {
  return `${typeName(extension)} file`;
}

function typeIcon(extension: string): string {
  const normalized = extension.toLocaleLowerCase('en-US');
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'bmp'].includes(normalized)) return 'file-image';
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(normalized)) return 'file-video';
  if (['mp3', 'm4a', 'wav', 'ogg', 'flac'].includes(normalized)) return 'file-audio';
  if (['zip', '7z', 'rar', 'tar', 'gz'].includes(normalized)) return 'file-archive';
  if (['pdf', 'txt', 'rtf', 'doc', 'docx', 'odt'].includes(normalized)) return 'file-text';
  return 'file';
}
