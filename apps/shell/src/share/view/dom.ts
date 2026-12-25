// Small DOM helpers of the share parts. Text goes in with textContent only, never as markup (ARCHITECTURE 10.2 rule
// 1); the icons are built node by node with createElementNS from the constant paths below. No style attribute and no
// style write: states are classes and attributes (CSP style-src 'self').

import type { ShareText } from "../words.ts";

/** What every view renders with: the document and the words (here, not in words.ts, which the build imports). */
export type Ui = ShareText & { readonly doc: Document };

/** An element with a class and, if given, its text. */
export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  cls = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls !== "") e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A `<button type="button">`. */
export function button(doc: Document, cls: string, text?: string): HTMLButtonElement {
  const b = el(doc, "button", cls, text);
  b.type = "button";
  return b;
}

let seq = 0;
/** An id unique in the page, for aria-labelledby and aria-describedby. */
export function uid(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

const SVG = "http://www.w3.org/2000/svg";

// Icons: Lucide (ISC License, https://lucide.dev), 24-unit paths; `c` is a circle (cx, cy, r).
type Shape = string | readonly [number, number, number];
const ICONS = {
  copy: [
    "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z",
    "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  ],
  check: ["M20 6 9 17l-5-5"],
  spin: ["M21 12a9 9 0 1 1-6.219-8.56"],
  chevron: ["m9 18 6-6-6-6"],
  infinity: ["M6 16c5 0 7-8 12-8a4 4 0 0 1 0 8c-5 0-7-8-12-8a4 4 0 1 0 0 8"],
  wifiOff: [
    "M12 20h.01",
    "M8.5 16.429a5 5 0 0 1 7 0",
    "M5 12.859a10 10 0 0 1 5.17-2.69",
    "M19 12.859a10 10 0 0 0-2.007-1.523",
    "M2 8.82a15 15 0 0 1 4.177-2.643",
    "M22 8.82a15 15 0 0 0-11.288-3.764",
    "m2 2 20 20",
  ],
  lock: ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  clock: [[12, 12, 10], "M12 6v6l4 2"],
  linkOff: ["M9 17H7A5 5 0 0 1 7 7", "M15 7h2a5 5 0 0 1 4 8", "M8 12h4", "m2 2 20 20"],
  link: [
    "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
    "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  ],
  share: ["M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8", "m16 6-4-4-4 4", "M12 2v13"],
  back: ["m15 18-6-6 6-6"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  plus: ["M5 12h14", "M12 5v14"],
  alert: [[12, 12, 10], "M12 8v4", "M12 16h.01"],
  qr: [
    "M4 3h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
    "M17 3h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
    "M4 16h3a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z",
    "M21 16h-3a2 2 0 0 0-2 2v3",
    "M21 21v.01",
    "M12 7v3a2 2 0 0 1-2 2H7",
    "M3 12h.01",
    "M12 3h.01",
    "M12 16v.01",
    "M16 12h1",
    "M21 12v.01",
    "M12 21v-1",
  ],
} as const satisfies Record<string, readonly Shape[]>;
export type IconName = keyof typeof ICONS;

/** An SVG element with its attributes. */
export function svgEl(doc: Document, tag: string, attrs: Readonly<Record<string, string | number>>): SVGElement {
  const e = doc.createElementNS(SVG, tag) as SVGElement;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** A 24-unit icon in the text colour, hidden from screen readers (the words carry the meaning). */
export function icon(doc: Document, name: IconName, cls = "su-i"): SVGElement {
  const s = svgEl(doc, "svg", {
    class: cls,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false",
  });
  for (const shape of ICONS[name] as readonly Shape[]) {
    s.append(
      typeof shape === "string"
        ? svgEl(doc, "path", { d: shape })
        : svgEl(doc, "circle", { cx: shape[0], cy: shape[1], r: shape[2] }),
    );
  }
  return s;
}
