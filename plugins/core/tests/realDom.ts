type CreateOptions = { cls?: string; text?: string; href?: string };

/** Adds the Obsidian DOM helpers the plugin uses to happy-dom's prototypes. */
export function installObsidianDomShim(): void {
  Object.assign(HTMLElement.prototype as unknown as Record<string, unknown>, {
    createDiv(this: HTMLElement, options: CreateOptions = {}) {
      return createChild(this, 'div', options);
    },
    createSpan(this: HTMLElement, options: CreateOptions = {}) {
      return createChild(this, 'span', options);
    },
    createEl(this: HTMLElement, tag: string, options: CreateOptions = {}) {
      return createChild(this, tag, options);
    },
    addClass(this: HTMLElement, className: string) {
      this.classList.add(className);
    },
    removeClass(this: HTMLElement, className: string) {
      this.classList.remove(className);
    },
    toggleClass(this: HTMLElement, className: string, enabled: boolean) {
      this.classList.toggle(className, enabled);
    },
    empty(this: HTMLElement) {
      this.replaceChildren();
    },
    setText(this: HTMLElement, value: string) {
      this.textContent = value;
    },
    setCssProps(this: HTMLElement, props: Record<string, string>) {
      for (const [name, value] of Object.entries(props)) this.style.setProperty(name, value);
    },
  });
  if (!('doc' in Node.prototype)) {
    Object.defineProperty(Node.prototype, 'doc', {
      configurable: true,
      get(this: Node) { return this.ownerDocument; },
    });
  }
  if (!('win' in Node.prototype)) {
    Object.defineProperty(Node.prototype, 'win', {
      configurable: true,
      get(this: Node) { return this.ownerDocument?.defaultView; },
    });
  }
}

export function realDomOwner<T extends object>(owner: T): T & { __obsidianTestRealDom: true } {
  return Object.assign(owner, { __obsidianTestRealDom: true as const });
}

export function sectionToggle(root: HTMLElement, title: string): HTMLButtonElement {
  const toggle = [...root.querySelectorAll<HTMLButtonElement>('.akashic-panel-section-toggle')]
    .find((candidate) => candidate.textContent?.includes(title));
  if (toggle === undefined) throw new Error(`Missing ${title} section toggle`);
  return toggle;
}

function createChild(parent: HTMLElement, tag: string, options: CreateOptions): HTMLElement {
  const child = document.createElement(tag);
  if (options.cls !== undefined) child.className = options.cls;
  if (options.text !== undefined) child.textContent = options.text;
  if (options.href !== undefined) child.setAttribute('href', options.href);
  parent.append(child);
  return child;
}
