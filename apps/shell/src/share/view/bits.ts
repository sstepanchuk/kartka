// The small pieces that the link screen and the rows share: a link's term as plain data, the avatar, the term glyph
// (a ring that empties, or ∞), and the "level · term" line. Text goes in with textContent only; no style is written
// (the arc is a presentation attribute, the hue a data attribute). The look is ../share.css.

import type { LinkLevel } from "@kartka/proto/share";
import type { ShareKey } from "../words.ts";
import type { Ui } from "./dom.ts";
import { el, icon, svgEl } from "./dom.ts";

/** A link's level as the wire has it: `data` reads "Edit data". */
export type Level = LinkLevel;

/** A link's term, worded by the host (it holds the clock and the locale): the view only places the words. */
export type Term = {
  /** The time left with its unit ("6 days", "18 hours"); null: the link has no end. */
  readonly left: string | null;
  /** The end as a date and time ("30 Dec, 14:00"); null: no end. */
  readonly until: string | null;
  /** Less than a day left: the warm colour. */
  readonly soon: boolean;
  /** The part of the link's life still ahead, 0 to 1: the arc of the ring (unused with no end). */
  readonly frac: number;
};

/** The smallest arc the ring shows, so a link about to end still reads as a ring. */
const ARC_MIN = 0.04;

/** The key of a step's day count: "1 day", "7 days", "30 days". */
export const DAYS_KEY = { 1: "share1d", 7: "share7d", 30: "share30d" } as const satisfies Record<number, ShareKey>;

/** "6 days left", "18 hours left", or "No end". */
export function leftWords(ui: Ui, term: Term): string {
  return term.left === null ? ui.t("shareNoEnd") : ui.t("shareLeft", { time: term.left });
}

/** `s` with its first letter in capitals, by the rules of `tag` (Turkish i is İ); the rest stays. */
export function capital(s: string, tag: string): string {
  const [first = "", ...rest] = s;
  return first.toLocaleUpperCase(tag) + rest.join("");
}

/** The words of a level. */
export const levelWords = (ui: Ui, level: Level): string => ui.t(level === "data" ? "shareEdit" : "shareView");

/** The first letter of a name, in capitals (any script), for the avatar. */
function initialOf(name: string, tag: string): string {
  return ([...name.trim()][0] ?? "?").toLocaleUpperCase(tag);
}
/** One of 8 avatar hues, from the name: the same person always has the same colour. */
function hueOf(name: string): number {
  let x = 7;
  for (const c of name) x = (Math.imul(x, 31) + (c.codePointAt(0) ?? 0)) >>> 0;
  return x % 8;
}

/** A person's avatar: the first letter on one of eight hues taken from the name (the same person, the same colour). */
export function avatar(ui: Ui, name: string, cls: string): HTMLSpanElement {
  const av = el(ui.doc, "span", cls, initialOf(name, ui.tag));
  av.dataset["hue"] = String(hueOf(name));
  av.setAttribute("aria-hidden", "true");
  return av;
}

/** The term as a glyph: a ring whose arc is the life still ahead, from 12 o'clock; ∞ with no end. Sized by CSS. */
export function glyph(ui: Ui, term: Term): SVGElement {
  if (term.left === null) return icon(ui.doc, "infinity", "su-g su-g--inf");
  const svg = svgEl(ui.doc, "svg", { class: "su-g", viewBox: "0 0 20 20", "aria-hidden": "true", focusable: "false" });
  const arc = Math.min(1, Math.max(ARC_MIN, term.frac)) * 100;
  svg.append(
    svgEl(ui.doc, "circle", { class: "su-g__track", cx: 10, cy: 10, r: 7.5, pathLength: 100 }),
    svgEl(ui.doc, "circle", {
      cx: 10,
      cy: 10,
      r: 7.5,
      pathLength: 100,
      "stroke-dasharray": `${arc.toFixed(1)} 100`,
      transform: "rotate(-90 10 10)",
    }),
  );
  return svg;
}

/** "View · 6 days left": the time left in the warm colour under a day. The dot is not read aloud. */
export function metaLine(ui: Ui, level: Level, term: Term, cls: string): HTMLSpanElement {
  const line = el(ui.doc, "span", cls, levelWords(ui, level));
  const dot = el(ui.doc, "span", "", " · ");
  dot.setAttribute("aria-hidden", "true");
  line.append(dot, el(ui.doc, "span", term.soon ? "su-warm" : "", leftWords(ui, term)));
  return line;
}
