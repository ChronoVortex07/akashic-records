// Minimal stand-in for the 'obsidian' module in unit tests (aliased in vitest.config.ts).
// The transport adapter's requestUrl/Notice, plus just enough of the settings UI
// (elements, Setting, PluginSettingTab, SecretComponent) to drive the settings tab's
// two rendering paths. Real rendering is still exercised on devices (test matrix).
import { vi } from 'vitest';

export const requestUrl = vi.fn();
export class Notice {
  static readonly messages: string[] = [];
  constructor(public message: string) {
    Notice.messages.push(message);
  }
}

export const Platform = {
  isWin: false,
  isMacOS: false,
  isLinux: true,
  isAndroidApp: false,
  isIosApp: false,
  isTablet: false,
  isPhone: false,
};

type ElOptions = { cls?: string; text?: string; href?: string };

/** The few HTMLElement helpers Obsidian adds that the plugin's UI code uses. */
export class FakeEl {
  children: FakeEl[] = [];
  text = '';
  cls: string;
  readonly tagName: string;
  readonly attributes: Record<string, string>;
  dataset: Record<string, string> = {};
  href = '';
  /** Settings created with this element as their container, in order. */
  settings: Setting[] = [];

  constructor(opts: ElOptions = {}, tagName = 'div') {
    this.tagName = tagName;
    this.cls = opts.cls ?? '';
    this.text = opts.text ?? '';
    this.href = opts.href ?? '';
    this.attributes = {};
    if (this.cls !== '') this.attributes.class = this.cls;
    if (this.href !== '') this.attributes.href = this.href;
  }
  createDiv(opts: ElOptions = {}): FakeEl {
    const el = new FakeEl(opts, 'div');
    this.children.push(el);
    return el;
  }
  createSpan(opts: ElOptions = {}): FakeEl {
    const el = new FakeEl(opts, 'span');
    this.children.push(el);
    return el;
  }
  createEl(tag: string, opts: ElOptions = {}): FakeEl {
    const el = new FakeEl(opts, tag);
    this.children.push(el);
    return el;
  }
  addClass(cls: string): void {
    this.cls = this.cls ? `${this.cls} ${cls}` : cls;
    this.attributes.class = this.cls;
  }
  addEventListener(_event: string, _handler: () => unknown): void {}
  empty(): void {
    this.children = [];
    this.text = '';
    this.settings = [];
  }
  setText(text: string): void {
    this.text = text;
  }
  get textContent(): string {
    return [this.text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
  }
  find(cls: string): FakeEl | undefined {
    if (this.cls === cls) return this;
    for (const child of this.children) {
      const hit = child.find(cls);
      if (hit) return hit;
    }
    return undefined;
  }
}

type Handler<T> = (value: T) => unknown;

class FakeText {
  placeholder = '';
  value = '';
  handler: Handler<string> | null = null;
  setPlaceholder(p: string) {
    this.placeholder = p;
    return this;
  }
  setValue(v: string) {
    this.value = v;
    return this;
  }
  onChange(h: Handler<string>) {
    this.handler = h;
    return this;
  }
}

class FakeSlider {
  limits: [number, number, number] = [0, 0, 0];
  value = 0;
  handler: Handler<number> | null = null;
  setLimits(min: number, max: number, step: number) {
    this.limits = [min, max, step];
    return this;
  }
  setValue(v: number) {
    this.value = v;
    return this;
  }
  setDynamicTooltip() {
    return this;
  }
  onChange(h: Handler<number>) {
    this.handler = h;
    return this;
  }
}

class FakeButton {
  label = '';
  cta = false;
  disabled = false;
  handler: (() => unknown) | null = null;
  setButtonText(t: string) {
    this.label = t;
    return this;
  }
  setCta() {
    this.cta = true;
    return this;
  }
  setDisabled(disabled: boolean) {
    this.disabled = disabled;
    return this;
  }
  onClick(h: () => unknown) {
    this.handler = h;
    return this;
  }
}

export class SecretComponent {
  value = '';
  handler: Handler<string> | null = null;
  constructor(
    public app: unknown,
    public el: FakeEl,
  ) {}
  setValue(v: string) {
    this.value = v;
    return this;
  }
  onChange(h: Handler<string>) {
    this.handler = h;
    return this;
  }
}

export type FakeControl = FakeText | FakeSlider | FakeButton | SecretComponent;

export class Setting {
  settingEl = new FakeEl({ cls: 'setting-item' });
  nameEl = new FakeEl({ cls: 'setting-item-name' });
  descEl = new FakeEl({ cls: 'setting-item-description' });
  controlEl = new FakeEl({ cls: 'setting-item-control' });
  controls: FakeControl[] = [];

  constructor(containerEl?: FakeEl) {
    containerEl?.settings.push(this);
  }
  setName(name: string) {
    this.nameEl.setText(name);
    return this;
  }
  /** Like Obsidian: replaces whatever the description element held. */
  setDesc(desc: string) {
    this.descEl.empty();
    this.descEl.setText(desc);
    return this;
  }
  addText(cb: (c: FakeText) => unknown) {
    const c = new FakeText();
    cb(c);
    this.controls.push(c);
    return this;
  }
  addSlider(cb: (c: FakeSlider) => unknown) {
    const c = new FakeSlider();
    cb(c);
    this.controls.push(c);
    return this;
  }
  addButton(cb: (c: FakeButton) => unknown) {
    const c = new FakeButton();
    cb(c);
    this.controls.push(c);
    return this;
  }
  addComponent(cb: (el: FakeEl) => FakeControl) {
    this.controls.push(cb(this.controlEl));
    return this;
  }
}

export class PluginSettingTab {
  containerEl = new FakeEl();
  constructor(
    public app: unknown,
    public plugin: unknown,
  ) {}
  hide(): void {}
}

export class Modal {
  contentEl = new FakeEl();
  titleEl = new FakeEl();
  opened = false;
  constructor(public app: unknown) {}
  setTitle(title: string) {
    this.titleEl.setText(title);
    return this;
  }
  open(): void {
    this.opened = true;
    void this.onOpen();
  }
  close(): void {
    this.opened = false;
    this.onClose();
  }
  onOpen(): Promise<void> | void {}
  onClose(): void {}
}

export class ItemView {
  contentEl = new FakeEl();
  constructor(public leaf: unknown) {}
}

export class Plugin {
  readonly commands: Array<{ id: string; name: string; callback?: () => unknown }> = [];
  readonly protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  constructor(
    public app: Record<string, unknown>,
    public manifest: Record<string, unknown>,
  ) {}
  loadData(): Promise<unknown> {
    return Promise.resolve(this.app.pluginData);
  }
  saveData(data: unknown): Promise<void> {
    this.app.pluginData = data;
    return Promise.resolve();
  }
  registerView(_type: string, _creator: (leaf: unknown) => unknown): void {}
  addSettingTab(_tab: unknown): void {}
  addRibbonIcon(_icon: string, _title: string, _callback: () => unknown): FakeEl {
    return new FakeEl();
  }
  addCommand(command: { id: string; name: string; callback?: () => unknown }): typeof command {
    this.commands.push(command);
    return command;
  }
  registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void {
    this.protocolHandlers.set(action, handler);
  }
}
