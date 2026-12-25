// The text helpers of the extract: character references, whitespace, line joins, and the link and image addresses
// that a line prints.

import { refDecoder } from "../../lib/char-refs.ts";
import { EXTRACT_LIMITS as L } from "./model.ts";

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** A line buffer stops growing here; the line is cut at lineChars anyway. */
const LINE_BUF_MAX = L.lineChars + 8;

const NAMED_REFS: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["ensp", "\u2002"],
  ["emsp", "\u2003"],
  ["thinsp", "\u2009"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["hellip", "\u2026"],
  ["laquo", "\u00ab"],
  ["raquo", "\u00bb"],
  ["lsaquo", "\u2039"],
  ["rsaquo", "\u203a"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["sbquo", "\u201a"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
  ["bdquo", "\u201e"],
  ["copy", "\u00a9"],
  ["reg", "\u00ae"],
  ["trade", "\u2122"],
  ["euro", "\u20ac"],
  ["pound", "\u00a3"],
  ["yen", "\u00a5"],
  ["cent", "\u00a2"],
  ["times", "\u00d7"],
  ["divide", "\u00f7"],
  ["middot", "\u00b7"],
  ["bull", "\u2022"],
  ["deg", "\u00b0"],
  ["minus", "\u2212"],
  ["plusmn", "\u00b1"],
  ["frac12", "\u00bd"],
  ["frac14", "\u00bc"],
  ["frac34", "\u00be"],
  ["para", "\u00b6"],
  ["sect", "\u00a7"],
  // A soft hyphen is a hint for line breaks, not text.
  ["shy", ""],
]);

/** Decodes numeric references and the fixed named ones. Other names stay as written. */
export const decodeRefs = refDecoder((name) => NAMED_REFS.get(name), 7);

/** One space for each run of whitespace (no-break spaces included). */
export function collapse(s: string): string {
  return s.replace(/\s+/g, " ");
}

/** Appends collapsed text to a line buffer: one space at a join, and nothing past LINE_BUF_MAX. */
export function join(a: string, b: string): string {
  if (a.length >= LINE_BUF_MAX) return a;
  if (a === "") return b === " " ? "" : b;
  if (a.endsWith(" ") && b.startsWith(" ")) return a + b.slice(1);
  return a + b;
}

/** An absolute http or https URL from an href, or null. */
export function linkUrl(raw: string): string | null {
  const v = raw.trim();
  if (!/^https?:\/\//i.test(v)) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.href.length > 500) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** An image source to print: an absolute https URL or a relative path; never data: or another scheme. */
export function imageSrc(raw: string): string | null {
  const v = raw.trim();
  if (v === "") return null;
  if (/^https:\/\//i.test(v)) return linkUrl(v);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(v) || v.startsWith("//")) return null;
  return v.length <= 300 && /^[^\s<>"'`\\]+$/.test(v) ? v : null;
}
