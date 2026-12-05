// A bottom sheet on a modal <dialog>: the Inbox, Settings and Chats panels, and the smaller sheets that confirm a write.
// showModal() makes the page behind it inert, so focus stays in the sheet; closing returns focus to what opened it.
// It goes away four ways, all the same to the caller (`onDismiss`): a swipe down (on the grabber and title bar, or on the
// content once it is scrolled to the top), a tap on the backdrop, Esc, or its own Close/Done button.
// Motion is a slide in from the bottom and back out, none at all under prefers-reduced-motion. Transforms are set
// through the CSSOM (allowed under style-src 'self'); no style attribute is written.

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const INTERACTIVE = "button, a, input, textarea, select, summary, label";

export interface SheetOptions {
  /** Called when the owner dismisses the sheet (not when the app closes it). */
  onDismiss?: () => void;
}

export class Sheet {
  private opener: Element | null = null;
  private closing = false;
  private programmatic = false;
  private drag: { y: number; t: number; dy: number; id: number | null; h: number } | null = null;
  /** Drops .rising if animationend never comes; cleared on the next open so an old timer can't cut a new rise short. */
  private riseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly dialog: HTMLDialogElement,
    private readonly opts: SheetOptions = {},
  ) {
    dialog.addEventListener("cancel", (e) => {
      // Esc: slide out like every other dismissal.
      e.preventDefault();
      this.dismiss();
    });
    dialog.addEventListener("close", () => {
      this.reset();
      const byApp = this.programmatic;
      this.programmatic = false;
      if (this.opener instanceof HTMLElement && this.opener.isConnected) this.opener.focus({ preventScroll: true });
      this.opener = null;
      if (!byApp) this.opts.onDismiss?.();
    });
    // The backdrop: a click whose point is outside the sheet's box (the dialog element is the backdrop's hit target).
    dialog.addEventListener("click", (e) => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) this.dismiss();
    });
    this.wireDrag();
  }

  get open(): boolean {
    return this.dialog.open && !this.closing;
  }

  /** Shows `content` (replacing what was there), labelled for assistive tech by `label`. */
  show(content: Node, label: string): void {
    this.dialog.setAttribute("aria-label", label);
    this.dialog.replaceChildren(content);
    if (this.closing) {
      // Reopened mid-slide-out: stay open.
      this.closing = false;
      this.reset();
    }
    if (!this.dialog.open) {
      this.opener = document.activeElement;
      this.dialog.scrollTop = 0;
      clearTimeout(this.riseTimer);
      this.dialog.classList.add("rising");
      this.dialog.addEventListener("animationend", () => this.dialog.classList.remove("rising"), { once: true });
      this.riseTimer = setTimeout(() => this.dialog.classList.remove("rising"), 400);
      this.dialog.showModal();
      // showModal() focuses the first control (Done), which draws its focus ring on every open. Focus the sheet itself
      // instead: keyboard users still Tab to Done, and nobody sees a ring they didn't ask for.
      this.dialog.tabIndex = -1;
      this.dialog.focus({ preventScroll: true });
    }
  }

  /** The owner's dismissal: slides out, then onDismiss. */
  dismiss(): void {
    this.slideOut(false);
  }

  /** The app's close (a route change, a finished action): slides out, no onDismiss. */
  close(): void {
    this.slideOut(true);
  }

  private slideOut(byApp: boolean): void {
    if (!this.dialog.open || this.closing) return;
    this.programmatic = byApp;
    if (reducedMotion()) return this.dialog.close();
    this.closing = true;
    this.dialog.classList.remove("rising");
    this.dialog.classList.add("leaving");
    this.dialog.style.setProperty("--sheet-fade", "0");
    this.dialog.style.transform = `translateY(${this.dialog.offsetHeight + 40}px)`;
    const done = () => {
      if (!this.closing) return;
      this.closing = false;
      this.dialog.close();
    };
    this.dialog.addEventListener("transitionend", done, { once: true });
    setTimeout(done, 320);
  }

  private reset(): void {
    this.dialog.classList.remove("leaving", "dragging", "settling", "rising");
    this.dialog.style.transform = "";
    this.dialog.style.removeProperty("--sheet-fade");
    this.drag = null;
  }

  /** A drag takes over from the rise: once it starts, nothing may replay the open animation. */
  private startDrag(y: number, id: number | null): void {
    clearTimeout(this.riseTimer);
    this.dialog.classList.remove("rising");
    this.drag = { y, t: performance.now(), dy: 0, id, h: Math.max(1, this.dialog.offsetHeight) };
    this.dialog.classList.add("dragging");
  }

  private move(y: number): void {
    if (!this.drag) return;
    // Up past the rest position resists; down follows the finger.
    const dy = y - this.drag.y;
    this.drag.dy = dy;
    this.dialog.style.transform = `translateY(${dy > 0 ? dy : dy / 6}px)`;
    const h = this.drag.h;
    this.dialog.style.setProperty("--sheet-fade", String(Math.max(0, 1 - Math.max(0, dy) / h)));
  }

  private release(y: number): void {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.dialog.classList.remove("dragging");
    const dy = y - d.y;
    const speed = dy / Math.max(1, performance.now() - d.t);
    if (dy > Math.min(140, this.dialog.offsetHeight * 0.3) || (dy > 24 && speed > 0.6)) return this.dismiss();
    this.dialog.classList.add("settling");
    this.dialog.style.transform = "";
    this.dialog.style.removeProperty("--sheet-fade");
    setTimeout(() => this.dialog.classList.remove("settling"), 260);
  }

  private wireDrag(): void {
    const d = this.dialog;
    // The grabber and the title bar: pointer events (touch-action: none on them in CSS).
    d.addEventListener("pointerdown", (e) => {
      const t = e.target as Element;
      if (this.closing || !t.closest(".grabber, .sheet-head") || t.closest(INTERACTIVE)) return;
      this.startDrag(e.clientY, e.pointerId);
      d.setPointerCapture(e.pointerId);
    });
    d.addEventListener("pointermove", (e) => {
      if (this.drag && this.drag.id === e.pointerId) this.move(e.clientY);
    });
    const up = (e: PointerEvent) => {
      if (this.drag && this.drag.id === e.pointerId) this.release(e.clientY);
    };
    d.addEventListener("pointerup", up);
    d.addEventListener("pointercancel", up);

    // The content: a pull down while scrolled to the top drags the sheet instead of overscrolling.
    let startY = 0;
    let armed = false;
    d.addEventListener(
      "touchstart",
      (e) => {
        const t = e.target as Element;
        armed = !this.closing && !this.drag && d.scrollTop <= 0 && e.touches.length === 1 && !t.closest(".sheet-head, .grabber, textarea, input, .scroll-x");
        startY = e.touches[0]?.clientY ?? 0;
      },
      { passive: true },
    );
    d.addEventListener(
      "touchmove",
      (e) => {
        const y = e.touches[0]?.clientY ?? 0;
        if (armed && !this.drag) {
          if (y - startY < -4 || d.scrollTop > 0) armed = false;
          else if (y - startY > 8) {
            this.startDrag(startY, null);
          }
        }
        if (this.drag && this.drag.id === null) {
          e.preventDefault();
          this.move(y);
        }
      },
      { passive: false },
    );
    const end = (e: TouchEvent) => {
      armed = false;
      if (this.drag && this.drag.id === null) this.release(e.changedTouches[0]?.clientY ?? this.drag.y);
    };
    d.addEventListener("touchend", end);
    d.addEventListener("touchcancel", end);
  }
}
