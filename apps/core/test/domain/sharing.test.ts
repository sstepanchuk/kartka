// domain/sharing.ts (ARCHITECTURE 9.14; decisions 120 and 122): the checks that MCP's link tools, the share panel's
// link request (routes/owner/links-api.ts) and the DO share, and the order of a card's links. Pure functions; each
// refusal is a `why` (U3), and SHARING_REASON (edge/share-links.ts) words each one, pinned word for word here.
import type { LinkId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import { CONTROL_RE, type LinkRow } from "../../src/contracts/artifact-rpc.ts";
import { EXTEND_STEPS_S, PERSON_BAD_RE, PERSON_MAX } from "@kartka/proto/share";
import {
  EXPIRES_REASON,
  EXTEND_REASON,
  LEVEL_REASON,
  PERSON_CONTROL_REASON,
  PERSON_REASON,
  PERSON_UTF16_REASON,
  SHARING_REASON,
} from "../../src/edge/share-links.ts";
import {
  checkExtend,
  checkLevel,
  checkPerson,
  endedFirst,
  endOf,
  EXPIRES_IN_MAX_S,
  expiresAtOf,
  isExtendStep,
  isWorking,
  newestFirst,
} from "../../src/domain/sharing.ts";
import { EXTEND_FAR_REASON, EXTEND_REASON_OF, FROM_REASON } from "../../src/contracts/compat.ts";
import type { Why } from "../../src/contracts/fault.ts";

const NOW = Date.parse("2026-12-23T12:00:00.250Z");

function row(over: Partial<LinkRow> = {}): LinkRow {
  return {
    id: "Ab3_x-Z9" as LinkId,
    person: "Alice",
    level: "view",
    expiresAt: null,
    revokedAt: null,
    createdAt: NOW - 1000,
    ...over,
  };
}

describe("the share-link rules", () => {
  it("words each why once, word for word (SHARING_REASON); the DO's compat words are the same constants", () => {
    expect(SHARING_REASON).toEqual({
      person_length: PERSON_REASON,
      person_control: PERSON_CONTROL_REASON,
      person_utf16: PERSON_UTF16_REASON,
      link_level: LEVEL_REASON,
      expires_range: EXPIRES_REASON,
      extend_step: EXTEND_REASON,
      from_now_only: FROM_REASON,
      extend_far: EXTEND_FAR_REASON,
    });
    expect(EXTEND_REASON_OF).toEqual({
      from_now_only: SHARING_REASON.from_now_only,
      extend_far: SHARING_REASON.extend_far,
    });
    // An exhaustive table: a Why without a row, or a row of no Why, fails the typecheck.
    // @ts-expect-error extend_far has no row
    const missing: { readonly [W in Why]: string } = { ...SHARING_REASON, extend_far: undefined };
    // @ts-expect-error not a Why
    const extra: { readonly [W in Why]: string } = { ...SHARING_REASON, not_a_why: "x" };
    expect([missing, extra].length).toBe(2);
  });

  it('checkExtend (decision 122): a step or null; from only "now" with a number; the reasons word for word', () => {
    expect(EXTEND_STEPS_S).toEqual([86_400, 604_800, 2_592_000]);
    expect(EXTEND_REASON).toBe("86400, 604800, 2592000 seconds, or null (no end)");
    expect(FROM_REASON).toBe('"now" with a number of seconds, for a link with no end only');
    expect(EXTEND_FAR_REASON).toBe("the new end must be at most 366 days from now");
    expect([86_400, 604_800, 2_592_000].every(isExtendStep)).toBe(true);
    expect([0, 3600, 86_400.5, "86400", null, undefined].some(isExtendStep)).toBe(false);
    expect(checkExtend(604_800, undefined)).toEqual({ ok: true, value: { by: 604_800, fromNow: false } });
    expect(checkExtend(86_400, "now")).toEqual({ ok: true, value: { by: 86_400, fromNow: true } });
    expect(checkExtend(null, undefined)).toEqual({ ok: true, value: { by: null, fromNow: false } });
    for (const by of [
      undefined,
      0,
      -86_400,
      3600,
      86_400.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      "86400",
      [86_400],
    ]) {
      expect(checkExtend(by, undefined), String(by)).toEqual({ ok: false, field: "expires_in", why: "extend_step" });
    }
    for (const [by, from] of [
      [null, "now"],
      [86_400, null],
      [86_400, "later"],
      [86_400, true],
    ] as const) {
      expect(checkExtend(by, from), `${by} ${String(from)}`).toEqual({
        ok: false,
        field: "from",
        why: "from_now_only",
      });
    }
  });

  it("checkPerson trims, bounds the length and refuses control characters", () => {
    expect(checkPerson(" Bob ")).toEqual({ ok: true, value: "Bob" });
    expect(checkPerson("Оля")).toEqual({ ok: true, value: "Оля" });
    expect(checkPerson("x".repeat(PERSON_MAX))).toEqual({ ok: true, value: "x".repeat(PERSON_MAX) });
    // Trimmed first, as the DO receives it: a newline at an end is whitespace, not a control character inside.
    expect(checkPerson("\nAnn\t")).toEqual({ ok: true, value: "Ann" });
    for (const v of ["", "   ", "x".repeat(PERSON_MAX + 1), 5, null, undefined, ["Ann"]]) {
      expect(checkPerson(v), JSON.stringify(v)).toEqual({ ok: false, why: "person_length" });
    }
    for (const v of ["a\nb", "a\u0000b", "a\u001fb", "a\u007fb"])
      expect(checkPerson(v), JSON.stringify(v)).toEqual({ ok: false, why: "person_control" });
  });

  it("checkPerson refuses C1 controls, line separators, bidi controls and invisible format characters (decision 120)", () => {
    const bad = {
      "C1 (NEL)": "Ann\u0085",
      "C1 (CSI)": "A\u009bnn",
      "line separator": "Ann\u2028Bob",
      "paragraph separator": "Ann\u2029Bob",
      "right-to-left override": "Ann\u202egnp.exe",
      "left-to-right embedding": "\u202aAnn",
      "pop directional formatting": "Ann\u202c",
      "right-to-left isolate": "Ann\u2067x",
      "pop directional isolate": "Ann\u2069",
      "left-to-right mark": "Ann\u200e",
      "right-to-left mark": "Ann\u200f",
      "Arabic letter mark": "Ann\u061c",
      "zero-width space": "Ann\u200b",
      "word joiner": "Ann\u2060",
      // Inside: at an end, trim() takes U+FEFF as white space.
      BOM: "An\ufeffn",
      "soft hyphen": "An\u00adn",
      "tag character": "Ann\u{e0041}",
    };
    for (const [what, v] of Object.entries(bad)) {
      expect(checkPerson(v), what).toEqual({ ok: false, why: "person_control" });
      expect(PERSON_BAD_RE.test(v), what).toBe(true);
      // Titles and file names keep the narrower rule.
      expect(CONTROL_RE.test(v), what).toBe(false);
    }
    // The joiners pass: Persian script needs ZWNJ, emoji sequences need ZWJ. So do variation selectors and accents.
    for (const v of ["می\u200cخواهم", "👩\u200d💻 Dasha", "❤\ufe0f Мама", "Zoë", "Ніка"])
      expect(checkPerson(v), v).toEqual({ ok: true, value: v });
  });

  it("checkPerson refuses a lone surrogate; a whole pair passes; PERSON_BAD_RE does not grow (decision 120)", () => {
    for (const v of ["Ann\ud800", "\udc00Ann", "A\udbffnn", "Ann\ud83d"]) {
      expect(checkPerson(v), JSON.stringify(v)).toEqual({ ok: false, why: "person_utf16" });
      // The check is isWellFormed, not the regex.
      expect(PERSON_BAD_RE.test(v), JSON.stringify(v)).toBe(false);
    }
    expect(checkPerson("Ann \ud83d\ude00")).toEqual({ ok: true, value: "Ann 😀" });
    // What the check does not refuse: right-to-left letters, combining marks, a blank-looking letter. Every surface
    // shows a person as plain text.
    for (const v of ["שלום Ann", "Z\u0301\u0301\u0301", "\u3164"])
      expect(checkPerson(v).ok, JSON.stringify(v)).toBe(true);
  });

  it("checkLevel takes view and data only", () => {
    expect(checkLevel("view")).toEqual({ ok: true, value: "view" });
    expect(checkLevel("data")).toEqual({ ok: true, value: "data" });
    for (const v of ["owner", "View", "", undefined, null, 1])
      expect(checkLevel(v)).toEqual({ ok: false, why: "link_level" });
  });

  it("expiresAtOf: absent is no expiry; else a whole number of seconds from 60 to 366 days", () => {
    expect(expiresAtOf(undefined, NOW)).toEqual({ ok: true, value: null });
    expect(expiresAtOf(60, NOW)).toEqual({ ok: true, value: NOW + 60_000 });
    expect(expiresAtOf(EXPIRES_IN_MAX_S, NOW)).toEqual({ ok: true, value: NOW + EXPIRES_IN_MAX_S * 1000 });
    for (const v of [
      59,
      0,
      -60,
      EXPIRES_IN_MAX_S + 1,
      1.5,
      "60",
      null,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 60,
    ]) {
      expect(expiresAtOf(v, NOW), String(v)).toEqual({ ok: false, why: "expires_range" });
    }
  });

  it("isWorking: not revoked and not expired at `now`", () => {
    expect(isWorking(row(), NOW)).toBe(true);
    expect(isWorking(row({ expiresAt: NOW + 1 }), NOW)).toBe(true);
    expect(isWorking(row({ expiresAt: NOW }), NOW)).toBe(false);
    expect(isWorking(row({ revokedAt: NOW - 1 }), NOW)).toBe(false);
  });

  it("newestFirst: created_at descending, then the id descending", () => {
    const a = row({ id: "AAAAAAAA" as LinkId, createdAt: 1 });
    const b = row({ id: "BBBBBBBB" as LinkId, createdAt: 2 });
    const c = row({ id: "aaaaaaaa" as LinkId, createdAt: 2 });
    expect([a, b, c].sort(newestFirst).map((l) => l.id)).toEqual(["aaaaaaaa", "BBBBBBBB", "AAAAAAAA"]);
    expect(newestFirst(a, a)).toBe(0);
  });

  it("endedFirst: by the end (the earlier of revokedAt and expiresAt) descending, then the id; not by created_at", () => {
    // An old link revoked a moment ago comes first; a new link that expired long ago comes last.
    const oldRevokedNow = row({ id: "Old00001" as LinkId, createdAt: 1, revokedAt: NOW - 1 });
    const newExpiredLongAgo = row({ id: "New00001" as LinkId, createdAt: NOW - 2000, expiresAt: NOW - 1500 });
    // Revoked after it expired: it ended at its expiry.
    const expiredThenRevoked = row({
      id: "Mid00001" as LinkId,
      createdAt: 5,
      expiresAt: NOW - 1000,
      revokedAt: NOW - 10,
    });
    const tieA = row({ id: "AAAAAAAA" as LinkId, revokedAt: NOW - 1200 });
    const tieB = row({ id: "BBBBBBBB" as LinkId, revokedAt: NOW - 1200 });
    expect(endOf(expiredThenRevoked)).toBe(NOW - 1000);
    expect(endOf(row())).toBe(Number.POSITIVE_INFINITY);
    const sorted = [newExpiredLongAgo, tieA, oldRevokedNow, tieB, expiredThenRevoked].sort(endedFirst).map((l) => l.id);
    expect(sorted).toEqual(["Old00001", "Mid00001", "BBBBBBBB", "AAAAAAAA", "New00001"]);
    expect(endedFirst(tieA, tieA)).toBe(0);
  });
});
