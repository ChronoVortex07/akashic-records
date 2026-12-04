import { renderPreviewCard, type PreviewCardInput } from './PreviewCard';

interface ThumbnailRequest {
  nodeId: string;
  sha256: string;
  load(): Promise<{ url: string; revoke(): void } | null>;
}

/** Owns only its card layer; native media/PDF infrastructure stays attached. */
export class PlaceholderOpenView {
  private readonly layer: HTMLElement;
  private readonly hidden: Array<{ element: HTMLElement; wasHidden: HTMLElement['hidden'] }>;
  private disposed = false;
  private input: PreviewCardInput | null = null;
  private thumbnail: { url: string; revoke(): void } | null = null;
  private thumbnailIdentity: Pick<ThumbnailRequest, 'nodeId' | 'sha256'> | null = null;
  private thumbnailRequested = false;
  private thumbnailGeneration = 0;

  constructor(container: HTMLElement) {
    this.hidden = Array.from(container.children).filter((child): child is HTMLElement =>
      child instanceof container.ownerDocument.defaultView!.HTMLElement,
    ).map((element) => ({ element, wasHidden: element.hidden }));
    for (const { element } of this.hidden) element.hidden = true;
    this.layer = container.ownerDocument.createElement('div');
    this.layer.className = 'akashic-placeholder-open';
    container.append(this.layer);
  }

  render(input: PreviewCardInput, request?: ThumbnailRequest): void {
    if (this.disposed) return;
    const identityChanged = request === undefined
      ? this.thumbnailIdentity !== null
      : this.thumbnailIdentity?.nodeId !== request.nodeId || this.thumbnailIdentity.sha256 !== request.sha256;
    if (identityChanged) {
      this.thumbnailGeneration++;
      this.thumbnailRequested = false;
      this.thumbnailIdentity = request === undefined
        ? null
        : { nodeId: request.nodeId, sha256: request.sha256 };
      this.thumbnail?.revoke();
      this.thumbnail = null;
    }
    this.input = input;
    this.paint();
    if (request === undefined || this.thumbnailRequested) return;
    const generation = this.thumbnailGeneration;
    this.thumbnailRequested = true;
    void request.load().then((thumbnail) => {
      if (this.disposed || generation !== this.thumbnailGeneration) {
        thumbnail?.revoke();
        return;
      }
      if (thumbnail === null) {
        this.thumbnailRequested = false;
        return;
      }
      this.thumbnail?.revoke();
      this.thumbnail = thumbnail;
      this.paint();
    }).catch(() => {
      if (!this.disposed && generation === this.thumbnailGeneration) this.thumbnailRequested = false;
    });
  }

  private paint(): void {
    if (this.input === null) return;
    renderPreviewCard(this.layer, { ...this.input, thumbnail: this.thumbnail });
    if (this.input.state === 'incoming') {
      const message = this.layer.ownerDocument.createElement('div');
      message.className = 'akashic-placeholder-open-message';
      message.textContent = 'Opens when the upload finishes';
      this.layer.append(message);
    }
  }

  showNative(): void {
    for (const { element, wasHidden } of this.hidden) element.hidden = wasHidden;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.thumbnailGeneration++;
    this.thumbnail?.revoke();
    this.thumbnail = null;
    this.layer.remove();
    this.showNative();
  }
}
