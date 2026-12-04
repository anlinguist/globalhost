// A recording fake of the few DOM operations rendering uses, with no HTML sink at all: assigning innerHTML or outerHTML
// throws, and so does any `on*`, `style` or `srcdoc` attribute, so a test passes only if rendering uses text alone.
import type { MiniDocument, MiniElement, MiniNode } from "../src/client/render.js";

export class FakeText implements MiniNode {
  readonly nodeType = 3;
  constructor(readonly data: string) {}
}

export class FakeElement implements MiniElement {
  readonly nodeType = 1;
  className = "";
  private text: string | null = null;
  readonly children: Array<FakeElement | FakeText> = [];
  readonly attrs = new Map<string, string>();
  readonly listeners: Array<() => void> = [];
  constructor(readonly tag: string) {}
  get textContent(): string | null {
    return this.text ?? this.children.map((c) => (c instanceof FakeText ? c.data : c.textContent)).join("");
  }
  set textContent(v: string | null) {
    this.children.length = 0;
    this.text = v;
  }
  set innerHTML(_: string) {
    throw new Error("innerHTML is an HTML sink");
  }
  set outerHTML(_: string) {
    throw new Error("outerHTML is an HTML sink");
  }
  append(...nodes: (MiniNode | string)[]): void {
    for (const n of nodes) {
      if (typeof n === "string") this.children.push(new FakeText(n));
      else if (n instanceof FakeElement || n instanceof FakeText) this.children.push(n);
      else throw new Error("foreign node");
    }
  }
  setAttribute(name: string, value: string): void {
    if (/^on/i.test(name) || name.toLowerCase() === "style" || name.toLowerCase() === "srcdoc") throw new Error(`attribute ${name} is a sink`);
    this.attrs.set(name, value);
  }
  addEventListener(_: "click", listener: () => void): void {
    this.listeners.push(listener);
  }
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => (c instanceof FakeElement ? c.all() : []))];
  }
}

export const doc: MiniDocument = {
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};
