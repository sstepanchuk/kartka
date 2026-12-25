// How a link's term reads (src/share/view/format.ts; term А): the state of a link, the time left in its largest unit
// (days, hours under a day, minutes under an hour) with Intl's own plurals, the end's day and time, and the term the
// views draw. English, Ukrainian and Japanese, through the words' tag; the clock and the calendar are pinned.
import type { LinkWire } from "@kartka/proto/share";
import { describe, expect, it } from "vitest";
import { capital } from "../../src/share/view/bits.ts";
import { countOf, dateTime, DAY_MS, leftOf, linkState, termOf } from "../../src/share/view/format.ts";

/** Intl puts no-break and narrow no-break spaces in some formats: compare with plain ones. */
const plain = (s: string | null | undefined): string => (s ?? "").replace(/[\u00a0\u202f]/g, " ");

// 24 Dec 2026, 09:41 UTC; the calendar is UTC.
const NOW = Date.UTC(2026, 11, 24, 9, 41);
const HOUR = 3_600_000;
const iso = (t: number): string => new Date(t).toISOString();
const link = (over: Partial<LinkWire> = {}): LinkWire => ({
  link_id: "l1",
  person: "Ann",
  level: "view",
  created_at: iso(NOW - DAY_MS),
  ...over,
});
const w = (tag = "en") => ({ now: NOW, tag, timeZone: "UTC" });

describe("linkState", () => {
  it("revoked wins; an end in the past is expired; no end or an end ahead works", () => {
    expect(linkState(link({ revoked_at: iso(NOW - 1), expires_at: iso(NOW - 5) }), NOW)).toBe("revoked");
    expect(linkState(link({ expires_at: iso(NOW) }), NOW)).toBe("expired");
    expect(linkState(link({ expires_at: iso(NOW + 1) }), NOW)).toBe("working");
    expect(linkState(link(), NOW)).toBe("working");
  });
});

describe("the time left", () => {
  it("days from a day on, rounded, with Intl's plural in each language", () => {
    expect(plain(leftOf(7 * DAY_MS - 60_000, "en"))).toBe("7 days");
    expect(plain(leftOf(6.4 * DAY_MS, "en"))).toBe("6 days");
    expect(plain(leftOf(1.2 * DAY_MS, "en"))).toBe("1 day");
    expect([leftOf(2 * DAY_MS, "uk"), leftOf(5 * DAY_MS, "uk"), leftOf(21 * DAY_MS, "uk")].map(plain)).toEqual([
      "2 дні",
      "5 днів",
      "21 день",
    ]);
    expect(plain(leftOf(7 * DAY_MS, "ja"))).toBe("7 日");
  });

  it("hours under a day, in the same frame (term А: «Ще 18 годин»); never 24", () => {
    expect(plain(leftOf(18 * HOUR, "en"))).toBe("18 hours");
    expect(plain(leftOf(18 * HOUR, "uk"))).toBe("18 годин");
    expect(plain(leftOf(DAY_MS - 60_000, "en"))).toBe("23 hours");
    expect(plain(leftOf(HOUR, "en"))).toBe("1 hour");
  });

  it("minutes under an hour, at least one, never 60", () => {
    expect(plain(leftOf(25 * 60_000, "en"))).toBe("25 minutes");
    expect(plain(leftOf(1, "en"))).toBe("1 minute");
    expect(plain(leftOf(HOUR - 1, "en"))).toBe("59 minutes");
  });

  it("a count is Intl's unit in the words' tag", () => {
    expect([countOf("en", 1, "day"), countOf("de", 3, "hour")].map(plain)).toEqual(["1 day", "3 Stunden"]);
  });
});

describe("the end's day and time", () => {
  it("English the European way (day first, 24 hours); the year only if not this year's; the day alone on request", () => {
    expect(plain(dateTime(Date.UTC(2026, 11, 30, 14, 0), w()))).toBe("30 Dec, 14:00");
    expect(plain(dateTime(Date.UTC(2027, 0, 6, 14, 0), w()))).toBe("6 Jan 2027, 14:00");
    expect(plain(dateTime(Date.UTC(2026, 11, 30, 14, 0), w(), false))).toBe("30 Dec");
    expect(plain(dateTime(Date.UTC(2026, 11, 30, 14, 0), w("uk")))).toBe("30 груд., 14:00");
  });
});

describe("termOf: what the views draw", () => {
  it("6 days left of 7, until the end, not soon", () => {
    const t = termOf(link({ created_at: iso(NOW - DAY_MS), expires_at: iso(NOW + 6 * DAY_MS) }), w());
    expect([plain(t.left), plain(t.until), t.soon, t.frac]).toEqual(["6 days", "30 Dec, 09:41", false, 6 / 7]);
  });

  it("under a day it is soon, in hours", () => {
    const t = termOf(link({ expires_at: iso(NOW + 18 * HOUR) }), w());
    expect([plain(t.left), t.soon]).toEqual(["18 hours", true]);
  });

  it("no end: no time left, no date, the whole ring", () => {
    expect(termOf(link(), w())).toEqual({ left: null, until: null, soon: false, frac: 1 });
  });

  it("a link made with no life left (or a bad created_at) has an empty ring, never one past full", () => {
    expect(termOf(link({ created_at: iso(NOW + DAY_MS), expires_at: iso(NOW + DAY_MS) }), w()).frac).toBe(0);
    expect(
      termOf(link({ created_at: iso(NOW), expires_at: iso(NOW + DAY_MS) }), { ...w(), now: NOW - DAY_MS }).frac,
    ).toBe(1);
  });

  it("the term's head line starts with a capital in every language (Turkish i is İ)", () => {
    expect([
      capital("ще 6 днів", "uk"),
      capital("içinde", "tr"),
      capital("6 days left", "en"),
      capital("", "en"),
    ]).toEqual(["Ще 6 днів", "İçinde", "6 days left", ""]);
  });
});
