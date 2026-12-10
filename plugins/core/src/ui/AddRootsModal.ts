import { Modal, Setting, type App } from 'obsidian';

import type { RootInfo } from '../sync/rootsContract';

export interface AddRootsModalHost {
  addRoots(rootIds: readonly string[]): Promise<unknown>;
  setAutoAdd(enabled: boolean): Promise<void>;
}

/** First-vault root selection. It intentionally contains labels and actions only. */
export class AddRootsModal extends Modal {
  private readonly selected = new Set<string>();
  private autoAdd: boolean;
  private applying = false;

  constructor(
    app: App,
    private readonly roots: readonly RootInfo[],
    initialAutoAdd: boolean,
    private readonly host: AddRootsModalHost,
  ) {
    super(app);
    this.roots = roots.filter((root) => root.parent === null);
    this.autoAdd = initialAutoAdd;
    for (const root of this.roots) this.selected.add(root.id);
  }

  override onOpen(): void {
    this.setTitle('Add your Akashic folders');
    this.contentEl.empty();
    for (const root of this.roots) {
      new Setting(this.contentEl)
        .setName(root.name)
        .addToggle((toggle) => toggle.setValue(true).onChange((enabled) => {
          if (enabled) this.selected.add(root.id);
          else this.selected.delete(root.id);
        }));
    }
    new Setting(this.contentEl)
      .setName('Add new items automatically')
      .addToggle((toggle) => toggle.setValue(this.autoAdd).onChange((enabled) => {
        this.autoAdd = enabled;
      }));
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
      .addButton((button) => button.setButtonText('Add').setCta().onClick(() => {
        if (this.applying) return;
        this.applying = true;
        void Promise.all([
          this.host.setAutoAdd(this.autoAdd),
          this.host.addRoots([...this.selected]),
        ]).then(() => this.close(), () => { this.applying = false; });
      }));
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
