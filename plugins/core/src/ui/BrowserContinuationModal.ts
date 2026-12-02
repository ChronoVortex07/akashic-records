import { Modal, type App } from 'obsidian';

export class BrowserContinuationModal extends Modal {
  constructor(
    app: App,
    private readonly url: string,
    private readonly onClosed: () => void = () => undefined,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle('Continue in your browser');
    this.contentEl.empty();
    this.contentEl.createEl('a', {
      href: this.url,
      text: 'Open the sign-in page',
      cls: 'external-link',
    });
    this.contentEl.createEl('p', {
      text: 'If your browser did not open, tap the link.',
    });
  }

  override onClose(): void {
    this.contentEl.empty();
    this.onClosed();
  }
}
