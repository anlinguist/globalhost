// The chat composer: one rounded field holding the attachments (thumbnails and file chips, each removable), a "+" that
// opens the file picker (on iPhone: photo library, camera or files), the text, and a send button that becomes Stop while
// a reply runs. A pasted screenshot or a dropped file is attached like a picked one. Every file is checked against the
// rules in attachments.ts first, then uploaded at once, with progress; a failed one can be retried or removed.
// Image previews are blob: URLs of the owner's own files (CSP img-src 'self' blob:); nothing is read into the page as
// markup, and file names are set as text.
import { ACCEPT, checkFiles, formatSize, shortName, type AttachmentKind } from "./attachments.js";
import { composerPlaceholder, type AttachmentMeta, type AttachmentState } from "./chat-model.js";
import { uploadAttachment, type Upload, type UploadResult } from "./ghost-api.js";
import { icon } from "./icons.js";

export interface Attached {
  key: number;
  file: File;
  name: string;
  type: string;
  kind: AttachmentKind;
  status: "uploading" | "ready" | "failed";
  meta?: AttachmentMeta;
  /** A blob: URL for an image's preview; revoked when it's removed or the chat it was sent in is cleared. */
  url?: string;
  upload?: Upload;
  chip: HTMLLIElement;
  bar: HTMLElement;
}

export interface ComposerHooks {
  submit(): void;
  stop(): void;
  /** The text or the attachments changed (the screen re-checks whether it can send). */
  changed(): void;
}

const UPLOAD_TEXT: Record<string, string> = {
  offline: "You're offline.",
  too_large: "Too large for Ghost.",
  refused: "Ghost refused this file.",
  pdf_too_many_pages: "PDFs can be up to 30 pages.",
  pdf_pages_unknown: "Ghost couldn't count this PDF's pages.",
  error: "Upload failed.",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export const KIND_LABEL: Record<string, string> = {
  "application/pdf": "PDF",
  "text/plain": "Text",
  "text/markdown": "Markdown",
  "text/csv": "CSV",
  "application/json": "JSON",
};

export class Composer {
  readonly root = el("div", "composer");
  readonly input = el("textarea", "chat-input");
  readonly error = el("p", "composer-error");
  private readonly files = el("ul", "composer-files");
  private readonly add = el("button", "composer-add");
  private readonly send = el("button", "chat-send");
  private readonly picker = el("input");
  private items: Attached[] = [];
  private nextKey = 1;
  private busy = false;

  constructor(private readonly hooks: ComposerHooks) {
    this.files.setAttribute("aria-label", "Attachments");
    this.files.hidden = true;
    this.error.setAttribute("role", "alert");
    this.error.hidden = true;

    this.picker.type = "file";
    this.picker.multiple = true;
    this.picker.accept = ACCEPT;
    this.picker.hidden = true;
    this.picker.tabIndex = -1;
    this.picker.addEventListener("change", () => {
      this.addFiles([...(this.picker.files ?? [])]);
      this.picker.value = "";
    });

    this.add.type = "button";
    this.add.setAttribute("aria-label", "Attach files or photos");
    this.add.append(icon("plus", 22));
    this.add.addEventListener("click", () => this.picker.click());

    const i = this.input;
    i.rows = 1;
    i.maxLength = 8000;
    i.setAttribute("aria-label", "Message Ghost");
    i.autocomplete = "off";
    i.addEventListener("input", () => {
      this.grow();
      this.hooks.changed();
    });
    i.addEventListener("keydown", (ev) => {
      // A hardware keyboard sends on Enter (Shift+Enter for a new line); on a phone, Return is a new line.
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && matchMedia("(pointer: fine)").matches) {
        ev.preventDefault();
        if (!this.busy) this.hooks.submit();
      }
    });
    i.addEventListener("paste", (ev) => {
      const data = ev.clipboardData;
      const pasted = data ? [...data.files] : [];
      if (pasted.length === 0) return;
      // A screenshot or copied image: attach it. Text that came with it still pastes as text.
      if (!data!.types.includes("text/plain")) ev.preventDefault();
      this.addFiles(pasted);
    });

    this.send.type = "button";
    this.send.addEventListener("click", () => (this.busy ? this.hooks.stop() : this.hooks.submit()));
    this.setMode(false, false, false);

    const row = el("div", "composer-row");
    row.append(this.add, i, this.send);
    this.root.append(this.files, row, this.picker);
    // Tapping the field's padding focuses the text, as in any message field.
    this.root.addEventListener("click", (e) => {
      if (e.target === this.root || e.target === row) i.focus();
    });
  }

  text(): string {
    return this.input.value;
  }

  fill(text: string): void {
    this.input.value = text;
    this.grow();
    this.hooks.changed();
    this.input.focus();
    this.input.setSelectionRange(text.length, text.length);
  }

  state(): AttachmentState {
    const count = (s: Attached["status"]) => this.items.filter((a) => a.status === s).length;
    return { ready: count("ready"), uploading: count("uploading"), failed: count("failed") };
  }

  /** Empties the composer and hands back what was attached (their preview URLs now belong to the sent message). */
  take(): Attached[] {
    const sent = this.items.filter((a) => a.status === "ready");
    this.items = [];
    this.files.replaceChildren();
    this.files.hidden = true;
    this.input.value = "";
    this.grow();
    this.say([]);
    return sent;
  }

  /** Puts text back (after a failed send); attachments that were sent stay with the message. */
  putBack(text: string): void {
    this.fill(text);
  }

  /** `itemBound`: the conversation is about one inbox item, where a reply can steer it. */
  setMode(busy: boolean, awaiting: boolean, canSend: boolean, itemBound = false, project: string | null = null): void {
    this.busy = busy;
    this.send.replaceChildren(icon(busy ? "stop" : "up", busy ? 18 : 20));
    this.send.setAttribute("aria-label", busy ? "Stop" : "Send");
    this.send.classList.toggle("stop", busy);
    this.send.disabled = busy ? false : !canSend;
    this.input.placeholder = composerPlaceholder(awaiting, itemBound, project);
  }

  grow(): void {
    // CSSOM (allowed under style-src 'self'): fit the text, up to the CSS max-height, then scroll inside.
    this.input.style.height = "auto";
    this.input.style.height = `${this.input.scrollHeight}px`;
  }

  /** Shows what couldn't be attached; empty clears it. */
  say(errors: string[]): void {
    this.error.replaceChildren(...errors.map((e) => el("span", undefined, e)));
    this.error.hidden = errors.length === 0;
  }

  addFiles(files: File[]): void {
    const { accepted, errors } = checkFiles(files, this.items.length);
    this.say(errors);
    for (const { file, type, kind } of accepted) {
      const a = this.chip(file, type, kind);
      this.items.push(a);
      this.files.append(a.chip);
      this.start(a);
    }
    this.files.hidden = this.items.length === 0;
    this.hooks.changed();
  }

  private chip(file: File, type: string, kind: AttachmentKind): Attached {
    const key = this.nextKey++;
    const name = file.name || (kind === "image" ? "Pasted image" : "file");
    const li = el("li", kind === "image" ? "att att-image" : "att att-file");
    const bar = el("span", "att-bar");
    const progress = el("span", "att-progress");
    progress.append(bar);
    const a: Attached = { key, file, name, type, kind, status: "uploading", chip: li, bar };
    if (kind === "image") {
      a.url = URL.createObjectURL(file);
      const img = el("img", "att-thumb");
      img.src = a.url;
      img.alt = "";
      li.append(img);
    } else {
      const info = el("span", "att-info");
      info.append(el("span", "att-name", shortName(name)), el("span", "att-meta", `${KIND_LABEL[type] ?? "File"}, ${formatSize(file.size)}`));
      const glyph = el("span", "att-glyph");
      glyph.append(icon("file", 20));
      li.append(glyph, info);
    }
    const status = el("span", "att-status");
    status.setAttribute("role", "status");
    const retry = el("button", "att-retry");
    retry.type = "button";
    retry.setAttribute("aria-label", `Retry uploading ${shortName(name)}`);
    retry.append(icon("retry", 18));
    retry.hidden = true;
    retry.addEventListener("click", () => this.start(a));
    const remove = el("button", "att-remove");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${shortName(name)}`);
    remove.append(icon("close", 14));
    remove.addEventListener("click", () => this.remove(a));
    li.append(progress, status, retry, remove);
    li.title = shortName(name);
    return a;
  }

  private start(a: Attached): void {
    a.status = "uploading";
    this.mark(a, "uploading", `Uploading ${shortName(a.name)}`);
    a.bar.style.width = "4%";
    const up = uploadAttachment(a.file, a.name, a.type, (f) => {
      a.bar.style.width = `${Math.max(4, Math.round(f * 100))}%`;
    });
    a.upload = up;
    // Anything thrown on the way (a header the browser refuses, say) is a failed upload with Retry and Remove, never a
    // chip stuck uploading.
    void up.done.catch((): UploadResult => ({ ok: false, error: "error" })).then((r) => {
      if (a.upload !== up || !this.items.includes(a)) return;
      a.upload = undefined;
      if (r.ok) {
        a.status = "ready";
        a.meta = r.meta;
        this.mark(a, "ready", `${shortName(a.name)} attached`);
      } else if (r.error !== "aborted") {
        a.status = "failed";
        this.mark(a, "failed", `${shortName(a.name)}: ${UPLOAD_TEXT[r.error] ?? UPLOAD_TEXT.error} Retry or remove it.`);
      }
      this.hooks.changed();
    });
    this.hooks.changed();
  }

  private mark(a: Attached, status: Attached["status"], spoken: string): void {
    a.chip.classList.remove("uploading", "ready", "failed");
    a.chip.classList.add(status);
    const s = a.chip.querySelector(".att-status");
    if (s) s.textContent = spoken;
    const retry = a.chip.querySelector<HTMLButtonElement>(".att-retry");
    if (retry) retry.hidden = status !== "failed";
    // A file chip's second line says it didn't upload; back to its type and size once it does.
    const meta = a.chip.querySelector(".att-meta");
    if (meta) meta.textContent = status === "failed" ? "Didn't upload" : `${KIND_LABEL[a.type] ?? "File"}, ${formatSize(a.file.size)}`;
  }

  private remove(a: Attached): void {
    a.upload?.abort();
    if (a.url) URL.revokeObjectURL(a.url);
    this.items = this.items.filter((x) => x !== a);
    a.chip.remove();
    this.files.hidden = this.items.length === 0;
    this.input.focus();
    this.hooks.changed();
  }
}
