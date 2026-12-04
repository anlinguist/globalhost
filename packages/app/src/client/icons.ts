// The app's few line icons, built as SVG elements (createElementNS, fixed path data from this file only), stroked in
// currentColor so they take the text color of their button. Decorative: the button carries the label.

const NS = "http://www.w3.org/2000/svg";

/** 24×24 path data, drawn with a 1.8 stroke and round caps. */
const PATHS = {
  plus: ["M12 5v14", "M5 12h14"],
  up: ["M12 19V6", "M6.5 11.5 12 6l5.5 5.5"],
  close: ["M6 6l12 12", "M18 6 6 18"],
  file: ["M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z", "M14 3v5h5"],
  trash: ["M4.5 7h15", "M9.5 7V4.8c0-.4.4-.8.8-.8h3.4c.4 0 .8.4.8.8V7", "M6.5 7l.8 12.2c.1 1 .9 1.8 1.9 1.8h5.6c1 0 1.8-.8 1.9-1.8L17.5 7"],
  retry: ["M4.5 12a7.5 7.5 0 1 0 2.2-5.3", "M4.5 4.5v4h4"],
  back: ["M14.5 5.5 8 12l6.5 6.5"],
  chevron: ["M9.5 5.5 16 12l-6.5 6.5"],
} as const;

export type IconName = keyof typeof PATHS | "stop";

export function icon(name: IconName, size = 22): SVGSVGElement {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.classList.add("icon");
  if (name === "stop") {
    const r = document.createElementNS(NS, "rect");
    for (const [k, v] of [["x", "7"], ["y", "7"], ["width", "10"], ["height", "10"], ["rx", "2"], ["fill", "currentColor"]]) r.setAttribute(k!, v!);
    svg.append(r);
    return svg;
  }
  for (const d of PATHS[name]) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.8");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    svg.append(p);
  }
  return svg;
}
