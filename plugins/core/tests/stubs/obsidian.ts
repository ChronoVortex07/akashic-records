// Minimal stand-in for the 'obsidian' module in unit tests (aliased in vitest.config.ts).
// The transport adapter's requestUrl/Notice, plus just enough of the settings UI
// (elements, Setting, PluginSettingTab, SecretComponent) to drive the settings tab's
// two rendering paths. Real rendering is still exercised on devices (test matrix).
import { vi } from 'vitest';
import { StateEffect, StateField } from '@codemirror/state';

export const setEditorInfoEffect = StateEffect.define<{
  file: { path: string } | null;
}>();

export const activeDocument = { visibilityState: 'visible' } as Document;
export const activeWindow = new Proxy(globalThis as unknown as Window, {
  get(target, property) {
    const host = typeof window === 'undefined' ? target : window;
    const value: unknown = Reflect.get(host, property);
    return typeof value === 'function' ? value.bind(host) : value;
  },
});
(globalThis as typeof globalThis & { activeWindow: Window }).activeWindow = activeWindow;
(globalThis as typeof globalThis & { activeDocument: Document }).activeDocument = activeDocument;

export const editorInfoField = StateField.define<{
  file: { path: string } | null;
}>({
  create: () => ({ file: null }),
  update: (value, transaction) => {
    for (const effect of transaction.effects) {
      if (effect.is(setEditorInfoEffect)) return effect.value;
    }
    return value;
  },
});

export const editorLivePreviewField = StateField.define<boolean>({
  create: () => false,
  update: (value) => value,
});

export const requestUrl = vi.fn();
export class Notice {
  static readonly messages: string[] = [];
  constructor(public message: string) {
    Notice.messages.push(message);
  }
}

export function setIcon(parent: HTMLElement, iconId: string): void {
  parent.dataset.icon = iconId;
}

export class Component {
  private loaded = false;
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.onload();
  }
  unload(): void {
    if (!this.loaded) return;
    this.loaded = false;
    this.onunload();
  }
  onload(): void {}
  onunload(): void {}
}

export class MarkdownRenderChild extends Component {
  constructor(public containerEl: HTMLElement) {
    super();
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
  isMobile: false,
};

export class TAbstractFile {
  vault: Vault;
  path: string;
  name: string;
  parent: TFolder | null = null;

  constructor(vault: Vault, path: string) {
    this.vault = vault;
    this.path = path;
    this.name = path.split('/').at(-1) ?? path;
  }
}

export class TFile extends TAbstractFile {
  stat: { ctime: number; mtime: number; size: number };
  basename: string;
  extension: string;

  constructor(vault: Vault, path: string, mtime: number, size: number) {
    super(vault, path);
    const dot = this.name.lastIndexOf('.');
    this.basename = dot < 0 ? this.name : this.name.slice(0, dot);
    this.extension = dot < 0 ? '' : this.name.slice(dot + 1);
    this.stat = { ctime: mtime, mtime, size };
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  isRoot(): boolean {
    return this.path === '/';
  }
}

type VaultEvent = 'create' | 'modify' | 'delete' | 'rename';
type VaultCallback = (...args: unknown[]) => unknown;
type EventRef = { id: number; name: VaultEvent; callback: VaultCallback };

export class Vault {
  configDir = '.obsidian';
  private readonly entries = new Map<string, TAbstractFile>();
  private readonly contents = new Map<TFile, string>();
  private readonly binaries = new Map<TFile, Uint8Array>();
  private readonly refs = new Set<EventRef>();
  private nextRef = 1;
  private nextMtime = 1;
  adapter = {
    exists: async (path: string) => this.entries.has(path),
  };

  getAbstractFileByPath(path: string): TAbstractFile | null {
    return this.entries.get(path) ?? null;
  }
  getAllLoadedFiles(): TAbstractFile[] {
    return [...this.entries.values()];
  }
  getFiles(): TFile[] {
    return [...this.entries.values()].filter((entry): entry is TFile => entry instanceof TFile);
  }
  async createFolder(path: string): Promise<TFolder> {
    if (this.entries.has(path)) throw new Error(`Vault path already exists: ${path}`);
    this.requireParent(path);
    const folder = new TFolder(this, path);
    this.addEntry(folder);
    return folder;
  }
  async create(path: string, data: string): Promise<TFile> {
    if (this.entries.has(path)) throw new Error(`Vault path already exists: ${path}`);
    this.requireParent(path);
    const file = new TFile(this, path, this.nextMtime++, new TextEncoder().encode(data).byteLength);
    this.addEntry(file);
    this.contents.set(file, data);
    return file;
  }
  async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
    if (this.entries.has(path)) throw new Error(`Vault path already exists: ${path}`);
    this.requireParent(path);
    const copy = new Uint8Array(data.slice(0));
    const file = new TFile(this, path, this.nextMtime++, copy.byteLength);
    this.addEntry(file);
    this.binaries.set(file, copy);
    this.trigger('create', file);
    return file;
  }
  async readBinary(file: TFile): Promise<ArrayBuffer> {
    const binary = this.binaries.get(file);
    if (binary !== undefined) return Uint8Array.from(binary).buffer;
    const text = this.contents.get(file);
    if (text !== undefined) return new TextEncoder().encode(text).buffer;
    throw new Error(`Vault file does not exist: ${file.path}`);
  }
  async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
    if (!this.entries.has(file.path)) throw new Error(`Vault file does not exist: ${file.path}`);
    const copy = new Uint8Array(data.slice(0));
    this.contents.delete(file);
    this.binaries.set(file, copy);
    file.stat.mtime = this.nextMtime++;
    file.stat.size = copy.byteLength;
    this.trigger('modify', file);
  }
  async read(file: TFile): Promise<string> {
    const text = this.contents.get(file);
    if (text === undefined) throw new Error(`Vault file does not exist: ${file.path}`);
    return text;
  }
  async cachedRead(file: TFile): Promise<string> {
    return this.read(file);
  }
  async process(file: TFile, fn: (data: string) => string): Promise<string> {
    const text = fn(await this.read(file));
    this.contents.set(file, text);
    file.stat.mtime = this.nextMtime++;
    file.stat.size = new TextEncoder().encode(text).byteLength;
    return text;
  }
  async rename(file: TAbstractFile, newPath: string): Promise<void> {
    if (!this.entries.has(file.path)) throw new Error(`Vault path does not exist: ${file.path}`);
    if (this.entries.has(newPath)) throw new Error(`Vault path already exists: ${newPath}`);
    this.requireParent(newPath);
    const oldPath = file.path;
    const moved = [...this.entries.entries()]
      .filter(([path]) => path === oldPath || path.startsWith(`${oldPath}/`));
    for (const [path] of moved) this.entries.delete(path);
    for (const [path, entry] of moved) {
      entry.path = `${newPath}${path.slice(oldPath.length)}`;
      entry.name = entry.path.split('/').at(-1) ?? entry.path;
      if (entry instanceof TFile) {
        const dot = entry.name.lastIndexOf('.');
        entry.basename = dot < 0 ? entry.name : entry.name.slice(0, dot);
        entry.extension = dot < 0 ? '' : entry.name.slice(dot + 1);
      }
      this.entries.set(entry.path, entry);
    }
    this.rebuildRelationships();
  }
  async trash(file: TAbstractFile, _system: boolean): Promise<void> {
    this.remove(file);
  }
  async delete(file: TAbstractFile, _force?: boolean): Promise<void> {
    this.remove(file);
    this.trigger('delete', file);
  }
  on(name: VaultEvent, callback: VaultCallback): EventRef {
    const ref = { id: this.nextRef++, name, callback };
    this.refs.add(ref);
    return ref;
  }
  offref(ref: EventRef): void {
    this.refs.delete(ref);
  }
  trigger(name: VaultEvent, ...data: unknown[]): void {
    for (const ref of [...this.refs]) {
      if (ref.name === name) ref.callback(...data);
    }
  }

  private requireParent(path: string): void {
    const slash = path.lastIndexOf('/');
    if (slash < 0) return;
    const parent = this.entries.get(path.slice(0, slash));
    if (!(parent instanceof TFolder)) throw new Error(`Parent folder does not exist: ${path}`);
  }
  private addEntry(entry: TAbstractFile): void {
    this.entries.set(entry.path, entry);
    this.rebuildRelationships();
  }
  private remove(entry: TAbstractFile): void {
    for (const [path, candidate] of [...this.entries]) {
      if (path === entry.path || path.startsWith(`${entry.path}/`)) {
        this.entries.delete(path);
        if (candidate instanceof TFile) {
          this.contents.delete(candidate);
          this.binaries.delete(candidate);
        }
      }
    }
    this.rebuildRelationships();
  }
  private rebuildRelationships(): void {
    for (const entry of this.entries.values()) {
      entry.parent = null;
      if (entry instanceof TFolder) entry.children = [];
    }
    for (const entry of this.entries.values()) {
      const slash = entry.path.lastIndexOf('/');
      if (slash < 0) continue;
      const parent = this.entries.get(entry.path.slice(0, slash));
      if (parent instanceof TFolder) {
        entry.parent = parent;
        parent.children.push(entry);
      }
    }
  }
}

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
  placeholder = '';
  disabled = false;
  value = '';
  max = 0;
  removed = false;
  focused = false;
  cssProps: Record<string, string> = {};
  private readonly listeners = new Map<string, Array<() => unknown>>();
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
    const classes = new Set(this.cls.split(' ').filter(Boolean));
    classes.add(cls);
    this.cls = [...classes].join(' ');
    this.attributes.class = this.cls;
  }
  removeClass(cls: string): void {
    this.cls = this.cls.split(' ').filter((value) => value !== cls).join(' ');
    this.attributes.class = this.cls;
  }
  toggleClass(cls: string, enabled: boolean): void {
    if (enabled) this.addClass(cls);
    else this.removeClass(cls);
  }
  addEventListener(event: string, handler: () => unknown): void {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(handler);
    this.listeners.set(event, handlers);
  }
  click(): void {
    for (const handler of this.listeners.get('click') ?? []) handler();
  }
  input(): void {
    for (const handler of this.listeners.get('input') ?? []) handler();
  }
  focus(): void {
    this.focused = true;
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  /** Node-env panels have no document; nothing is ever focused. */
  get doc(): { activeElement: null } {
    return { activeElement: null };
  }
  removeAttribute(name: string): void {
    delete this.attributes[name];
  }
  setCssProps(props: Record<string, string>): void {
    Object.assign(this.cssProps, props);
  }
  remove(): void {
    this.removed = true;
  }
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
  inputEl = new FakeEl({}, 'input');
  placeholder = '';
  value = '';
  disabled = false;
  handler: Handler<string> | null = null;
  setPlaceholder(p: string) {
    this.placeholder = p;
    return this;
  }
  setValue(v: string) {
    this.value = v;
    return this;
  }
  setDisabled(disabled: boolean) {
    this.disabled = disabled;
    return this;
  }
  onChange(h: Handler<string>) {
    this.handler = h;
    return this;
  }
}

class FakeTextArea extends FakeText {
  override inputEl = Object.assign(new FakeEl({}, 'textarea'), { readOnly: false });
}

class FakeDropdown {
  options: Record<string, string> = {};
  value = '';
  disabled = false;
  handler: Handler<string> | null = null;
  addOption(value: string, label: string) {
    this.options[value] = label;
    return this;
  }
  setValue(value: string) {
    this.value = value;
    return this;
  }
  setDisabled(disabled: boolean) {
    this.disabled = disabled;
    return this;
  }
  onChange(handler: Handler<string>) {
    this.handler = handler;
    return this;
  }
}

class FakeToggle {
  value = false;
  disabled = false;
  handler: Handler<boolean> | null = null;
  setValue(value: boolean) {
    this.value = value;
    return this;
  }
  setDisabled(disabled: boolean) {
    this.disabled = disabled;
    return this;
  }
  onChange(handler: Handler<boolean>) {
    this.handler = handler;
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
  buttonEl = new FakeEl({}, 'button');
  label = '';
  cta = false;
  warning = false;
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
  setWarning() {
    this.warning = true;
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

export type FakeControl =
  | FakeText
  | FakeTextArea
  | FakeDropdown
  | FakeToggle
  | FakeSlider
  | FakeButton
  | SecretComponent;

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
  addTextArea(cb: (c: FakeTextArea) => unknown) {
    const c = new FakeTextArea();
    cb(c);
    this.controls.push(c);
    return this;
  }
  addDropdown(cb: (c: FakeDropdown) => unknown) {
    const c = new FakeDropdown();
    cb(c);
    this.controls.push(c);
    return this;
  }
  addToggle(cb: (c: FakeToggle) => unknown) {
    const c = new FakeToggle();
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
  modalEl: FakeEl;
  contentEl: FakeEl;
  titleEl: FakeEl;
  opened = false;
  private readonly realDom: boolean;
  constructor(public app: unknown) {
    this.realDom = wantsRealDom(app);
    this.modalEl = this.realDom
      ? document.createElement('div') as unknown as FakeEl
      : new FakeEl();
    this.contentEl = this.realDom
      ? document.createElement('div') as unknown as FakeEl
      : new FakeEl();
    this.titleEl = this.realDom
      ? document.createElement('div') as unknown as FakeEl
      : new FakeEl();
  }
  setTitle(title: string) {
    if (this.realDom) (this.titleEl as unknown as HTMLElement).textContent = title;
    else this.titleEl.setText(title);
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

export class MenuItem {
  title = '';
  icon = '';
  checked = false;
  warning = false;
  disabled = false;
  callback: (() => unknown) | null = null;
  setTitle(title: string): this { this.title = title; return this; }
  setIcon(icon: string): this { this.icon = icon; return this; }
  setChecked(checked: boolean): this { this.checked = checked; return this; }
  setWarning(isWarning: boolean): this { this.warning = isWarning; return this; }
  setDisabled(disabled: boolean): this { this.disabled = disabled; return this; }
  onClick(callback: () => unknown): this { this.callback = callback; return this; }
}

export class Menu {
  static shown: Menu | null = null;
  items: MenuItem[] = [];
  addItem(build: (item: MenuItem) => unknown): this {
    const item = new MenuItem();
    this.items.push(item);
    build(item);
    return this;
  }
  addSeparator(): this { return this; }
  showAtMouseEvent(_event: MouseEvent): this { Menu.shown = this; return this; }
}

export class ItemView {
  contentEl: FakeEl;
  constructor(public leaf: unknown) {
    this.contentEl = wantsRealDom(leaf)
      ? document.createElement('div') as unknown as FakeEl
      : new FakeEl();
  }
}

function wantsRealDom(owner: unknown): boolean {
  return typeof document !== 'undefined'
    && typeof owner === 'object' && owner !== null
    && (owner as { __obsidianTestRealDom?: unknown }).__obsidianTestRealDom === true;
}

export class FileView {
  file: TFile | null = null;
  containerEl: HTMLElement;
  actionsEl: HTMLElement;
  constructor(public leaf?: unknown) {
    if (typeof document === 'undefined') {
      this.containerEl = {} as HTMLElement;
      this.actionsEl = {} as HTMLElement;
      return;
    }
    this.containerEl = document.createElement('div');
    this.actionsEl = document.createElement('div');
    this.actionsEl.className = 'view-actions';
    this.containerEl.append(this.actionsEl);
  }
  addAction(icon: string, title: string, callback: (event: MouseEvent) => unknown): HTMLElement {
    const action = this.containerEl.ownerDocument.createElement('button');
    action.type = 'button';
    action.className = 'clickable-icon view-action';
    action.setAttribute('aria-label', title);
    setIcon(action, icon);
    action.addEventListener('click', callback);
    this.actionsEl.append(action);
    return action;
  }
}

export class MarkdownView extends FileView {}

export class Plugin {
  readonly commands: Array<{
    id: string;
    name: string;
    callback?: () => unknown;
    checkCallback?: (checking: boolean) => boolean | void;
    editorCheckCallback?: (...args: unknown[]) => boolean | void;
  }> = [];
  readonly protocolHandlers = new Map<string, (params: Record<string, string>) => unknown>();
  readonly registeredViews = new Map<string, (leaf: unknown) => unknown>();
  readonly statusBarItems: FakeEl[] = [];
  readonly ribbonItems: Array<{ icon: string; title: string; callback: () => unknown; el: FakeEl }> = [];
  constructor(
    public app: Record<string, unknown>,
    public manifest: Record<string, unknown>,
  ) {
    this.app.metadataCache ??= { on: () => ({}) };
    const workspace = this.app.workspace;
    if (workspace !== null && typeof workspace === 'object' && !('getLeavesOfType' in workspace)) {
      (workspace as { getLeavesOfType: () => unknown[] }).getLeavesOfType = () => [];
    }
    if (workspace !== null && typeof workspace === 'object' && !('updateOptions' in workspace)) {
      (workspace as { updateOptions: () => void }).updateOptions = () => {};
    }
    if (workspace !== null && typeof workspace === 'object' && !('iterateAllLeaves' in workspace)) {
      (workspace as { iterateAllLeaves: (visit: (leaf: unknown) => void) => void }).iterateAllLeaves = () => undefined;
    }
    if (workspace !== null && typeof workspace === 'object' && !('offref' in workspace)) {
      (workspace as { offref: (_ref: unknown) => void }).offref = () => undefined;
    }
  }
  loadData(): Promise<unknown> {
    return Promise.resolve(this.app.pluginData);
  }
  saveData(data: unknown): Promise<void> {
    this.app.pluginData = data;
    return Promise.resolve();
  }
  registerView(type: string, creator: (leaf: unknown) => unknown): void {
    this.registeredViews.set(type, creator);
  }
  addSettingTab(_tab: unknown): void {}
  addRibbonIcon(icon: string, title: string, callback: () => unknown): FakeEl {
    const el = new FakeEl();
    this.ribbonItems.push({ icon, title, callback, el });
    return el;
  }
  addStatusBarItem(): FakeEl {
    const item = new FakeEl();
    this.statusBarItems.push(item);
    return item;
  }
  addCommand<T extends (typeof this.commands)[number]>(command: T): T {
    this.commands.push(command);
    return command;
  }
  registerEvent(_eventRef: unknown): void {}
  register(_callback: () => void): void {}
  registerObsidianProtocolHandler(action: string, handler: (params: Record<string, string>) => unknown): void {
    this.protocolHandlers.set(action, handler);
  }
  registerEditorExtension(_extension: unknown): void {}
  registerMarkdownPostProcessor(_postProcessor: unknown): void {}
  registerDomEvent(_target: EventTarget, _type: string, _callback: (event: Event) => unknown): void {}
}
