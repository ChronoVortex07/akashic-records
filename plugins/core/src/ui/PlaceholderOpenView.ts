import { renderPreviewCard, type PreviewCardInput } from './PreviewCard';

/** Owns only its card layer; native media/PDF infrastructure stays attached. */
export class PlaceholderOpenView {
  private readonly layer: HTMLElement;
  private readonly hidden: Array<{ element: HTMLElement; wasHidden: HTMLElement['hidden'] }>;
  private disposed = false;
  private input: PreviewCardInput | null = null;
  private thumbnail: { url: string; revoke(): void } | null = null;
  private thumbnailRequested = false;

  constructor(container: HTMLElement) {
    this.hidden = Array.from(container.children).filter((child): child is HTMLElement =>
      child instanceof container.ownerDocument.defaultView!.HTMLElement,
    ).map((element) => ({ element, wasHidden: element.hidden }));
    for (const { element } of this.hidden) element.hidden = true;
    this.layer = container.ownerDocument.createElement('div');
    this.layer.className = 'akashic-placeholder-open';
    container.append(this.layer);
  }

  render(input: PreviewCardInput, loadThumbnail?: () => Promise<{ url: string; revoke(): void } | null>): void {
    if (this.disposed) return;
    this.input = input;
    this.paint();
    if (loadThumbnail === undefined || this.thumbnailRequested) return;
    this.thumbnailRequested = true;
    void loadThumbnail().then((thumbnail) => {
      if (this.disposed) { thumbnail?.revoke(); return; }
      this.thumbnail = thumbnail;
      this.paint();
    }).catch(() => undefined);
  }

  private paint(): void {
    if (this.input !== null) renderPreviewCard(this.layer, { ...this.input, thumbnail: this.thumbnail });
  }

  showNative(): void {
    for (const { element, wasHidden } of this.hidden) element.hidden = wasHidden;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.thumbnail?.revoke();
    this.thumbnail = null;
    this.layer.remove();
    this.showNative();
  }
}
