// The share-link rules (ARCHITECTURE 4.2, 7.1, 9.14; decisions 120 and 122): the checks that MCP's link tools, the
// share panel's request on `/open/<id>` and the Artifact DO share, so every one refuses the same input with the same
// `why`, and the order of a card's links. Pure: no Worker API, no DO call, no words (each surface words a `why`:
// edge/share-links.ts SHARING_REASON). The DO checks its input again (createLink, extendLink).

import type { LinkLevel } from "@kartka/proto/share";
import { EXTEND_STEPS_S, PERSON_BAD_RE, PERSON_MAX } from "@kartka/proto/share";
import type { LinkRow } from "../contracts/artifact-rpc.ts";
import type { Why } from "../contracts/fault.ts";

/** The shortest `expires_in`, in seconds. */
export const EXPIRES_IN_MIN_S = 60;
/** The longest `expires_in`, in seconds: 366 days. The DO refuses a later `expiresAt` too (decision 120). */
export const EXPIRES_IN_MAX_S = 366 * 24 * 60 * 60;

/** A check's value, or the `why` of its refusal. */
type Checked<T> = { ok: true; value: T } | { ok: false; why: Why };

/** An extend's input (decision 122): `by` seconds (or null: no end), from the link's end or from now. */
export type ExtendInput = { by: number | null; fromNow: boolean };

/** One of the extend steps (proto EXTEND_STEPS_S: 1, 7 and 30 days): a fixed set, so no fraction, NaN or huge value. */
export function isExtendStep(by: unknown): by is number {
  return typeof by === "number" && (EXTEND_STEPS_S as readonly number[]).includes(by);
}

/**
 * An extend's `expires_in` and `from`: `expires_in` is required, one of EXTEND_STEPS_S or null; `from` is absent or
 * "now", and "now" needs a number. Whether `from` fits the link (it must have no end) only the DO knows.
 */
export function checkExtend(
  by: unknown,
  from: unknown,
): { ok: true; value: ExtendInput } | { ok: false; field: "expires_in" | "from"; why: Why } {
  if (by !== null && !isExtendStep(by)) return { ok: false, field: "expires_in", why: "extend_step" };
  if (from !== undefined && (from !== "now" || by === null)) return { ok: false, field: "from", why: "from_now_only" };
  return { ok: true, value: { by, fromNow: from === "now" } };
}

/**
 * The person a link is for: a string, trimmed, 1 to PERSON_MAX UTF-16 units, nothing of PERSON_BAD_RE, and well-formed
 * (no lone surrogate): the DO's rule. Not a safe text (proto share.ts PERSON_BAD_RE): every surface shows it as text.
 */
export function checkPerson(v: unknown): Checked<string> {
  if (typeof v !== "string") return { ok: false, why: "person_length" };
  const p = v.trim();
  if (p.length === 0 || p.length > PERSON_MAX) return { ok: false, why: "person_length" };
  if (PERSON_BAD_RE.test(p)) return { ok: false, why: "person_control" };
  if (!p.isWellFormed()) return { ok: false, why: "person_utf16" };
  return { ok: true, value: p };
}

/** A link's level: `view` or `data`. `owner` comes only from membership (4.1). */
export function checkLevel(v: unknown): Checked<LinkLevel> {
  return v === "view" || v === "data" ? { ok: true, value: v } : { ok: false, why: "link_level" };
}

/**
 * `expires_in` (seconds) as an `expiresAt` (epoch ms) from `nowMs`: absent is null (no expiry); else a whole number
 * from EXPIRES_IN_MIN_S to EXPIRES_IN_MAX_S. `null`, a string or a fraction is refused.
 */
export function expiresAtOf(v: unknown, nowMs: number): Checked<number | null> {
  if (v === undefined) return { ok: true, value: null };
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < EXPIRES_IN_MIN_S || v > EXPIRES_IN_MAX_S) {
    return { ok: false, why: "expires_range" };
  }
  return { ok: true, value: nowMs + v * 1000 };
}

/** A link works while it is not revoked and not expired. */
export function isWorking(l: LinkRow, nowMs: number): boolean {
  return l.revokedAt === null && (l.expiresAt === null || l.expiresAt > nowMs);
}

/** Newest first: `createdAt` descending, then the id descending (binary order, as SQLite compares TEXT). */
export function newestFirst(a: LinkRow, b: LinkRow): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return byIdDesc(a, b);
}

/** When an ended link ended: the earlier of `revokedAt` and `expiresAt`. Infinity for a link that never ends. */
export function endOf(l: LinkRow): number {
  return Math.min(l.revokedAt ?? Infinity, l.expiresAt ?? Infinity);
}

/**
 * Ended links, the latest ended first: endOf descending, then the id descending. The DO prunes the ended rows in the
 * same order (`ORDER BY MIN(COALESCE(revoked_at, expires_at), COALESCE(expires_at, revoked_at)) DESC, id DESC`), so
 * "the newest ended" means one thing, and a link revoked a moment ago is the first one kept.
 */
export function endedFirst(a: LinkRow, b: LinkRow): number {
  const ea = endOf(a);
  const eb = endOf(b);
  if (ea !== eb) return eb - ea;
  return byIdDesc(a, b);
}

function byIdDesc(a: LinkRow, b: LinkRow): number {
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}
