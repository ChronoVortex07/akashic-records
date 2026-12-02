import { Modal, Setting, type App } from 'obsidian';
import type AkashicRecordsPlugin from '../main';

export class SignInCodeModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: AkashicRecordsPlugin,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle('Enter sign-in code');
    this.contentEl.empty();
    this.contentEl.createEl('p', {
      text: 'Enter the one-time code shown in your browser after signing in.',
    });
    const errorEl = this.contentEl.createDiv({ cls: 'akashic-error' });
    let code = '';
    new Setting(this.contentEl)
      .setName('Sign-in code')
      .setDesc('The code has 10 characters and can only be used once.')
      .addText((text) => text.setPlaceholder('ABCDE12345').onChange((value) => {
        code = value;
        errorEl.setText('');
      }))
      .addButton((button) => button.setButtonText('Continue').setCta().onClick(async () => {
        button.setDisabled(true);
        const error = await this.plugin.completeSignInCode(code);
        if (error === null) {
          this.close();
          return;
        }
        errorEl.setText(error);
        button.setDisabled(false);
      }));
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
