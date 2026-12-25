// How a link's term reads, for the state holder (the views get the words ready). Pure: each helper takes `now`
// (epoch ms) and the words' `tag`, so nothing here reads the clock or the phone's locale. Intl words the dates, the
// times and the counted units in the chosen language ("6 days", "6 днів", "6日"), so the tables need no plural forms
// for them (the open count has its own: words.ts, Plural).
// Owner's choice (term А, 2026-12-25): the time left is days from a day on, hours under a day ("18 hours left", in
// the same frame as "6 days left"), minutes under an hour; the end's date and time beside it.

import type { LinkWire } from "@kartka/proto/share";
import type { Term } from "./bits.ts";

export const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

type LinkState = "working" | "expired" | "revoked";

/** Options of the date words: `timeZone` pins the calendar (tests); by default it is the phone's. */
type When = { readonly now: number; readonly tag: string; readonly timeZone?: string };

const ms = (iso: string | undefined): number | null => {
  if (iso === undefined) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
};

/** Revoked wins over expired; a link with no end, or an end still ahead, works. */
export function linkState(link: LinkWire, now: number): LinkState {
  if (ms(link.revoked_at) !== null) return "revoked";
  const end = ms(link.expires_at);
  return end !== null && end <= now ? "expired" : "working";
}

const cache = new Map<string, Intl.DateTimeFormat | Intl.NumberFormat>();
function dateFormat(tag: string, timeZone: string | undefined, o: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `d|${tag}|${timeZone ?? ""}|${JSON.stringify(o)}`;
  let f = cache.get(key) as Intl.DateTimeFormat | undefined;
  if (f === undefined)
    cache.set(key, (f = new Intl.DateTimeFormat(tag, timeZone === undefined ? o : { ...o, timeZone })));
  return f;
}

/** A count with its unit in the words' language: "6 days", "18 годин". */
export function countOf(tag: string, n: number, unit: "day" | "hour" | "minute"): string {
  const key = `n|${tag}|${unit}`;
  let f = cache.get(key) as Intl.NumberFormat | undefined;
  if (f === undefined) cache.set(key, (f = new Intl.NumberFormat(tag, { style: "unit", unit, unitDisplay: "long" })));
  return f.format(n);
}

/**
 * A moment as a day with its time ("30 Dec, 14:00"), or the day alone; the year only if not this year's. English
 * reads it the European way (en-GB: day first, 24 hours), as the approved mockups do; the other languages as Intl has
 * them.
 */
export function dateTime(t: number, w: When, time = true): string {
  const year = (x: number): string => dateFormat("en-CA", w.timeZone, { year: "numeric" }).format(x);
  const o: Intl.DateTimeFormatOptions = {
    day: "numeric",
    month: "short",
    ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
  };
  if (year(t) !== year(w.now)) o.year = "numeric";
  return dateFormat(w.tag === "en" ? "en-GB" : w.tag, w.timeZone, o).format(t);
}

/** A time left, ms, in its largest whole unit, rounded: days from a day on, hours under a day, minutes under an hour. */
export function leftOf(left: number, tag: string): string {
  if (left >= DAY_MS) return countOf(tag, Math.round(left / DAY_MS), "day");
  if (left >= HOUR_MS) return countOf(tag, Math.min(23, Math.round(left / HOUR_MS)), "hour");
  return countOf(tag, Math.min(59, Math.max(1, Math.round(left / MINUTE_MS))), "minute");
}

/** A working link's term as the views show it: the time left, the end, under a day or not, the part ahead. */
export function termOf(link: LinkWire, w: When): Term {
  const end = ms(link.expires_at);
  if (end === null) return { left: null, until: null, soon: false, frac: 1 };
  const left = Math.max(end - w.now, 0);
  const life = end - (ms(link.created_at) ?? w.now);
  return {
    left: leftOf(left, w.tag),
    until: dateTime(end, w),
    soon: left < DAY_MS,
    frac: life > 0 ? Math.min(1, left / life) : 0,
  };
}
