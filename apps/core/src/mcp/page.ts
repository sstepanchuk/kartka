// Paging for MCP results under MCP_RESULT_MAX_BYTES (ARCHITECTURE 7): opaque cursors, packing list items into
// a byte budget, and cutting long text (files, a document's JSON) into chunks by character offset.

import type { Query } from "@kartka/proto/data";
import { MCP_RESULT_MAX_BYTES } from "../contracts/quotas.ts";
import { encodeBase64 } from "../lib/bytes.ts";
import { jsonBytes, utf8Bytes } from "./result.ts";
import { denied } from "./errors.ts";

/** Longest cursor string any tool returns; each envelope reserves this much. */
export const CURSOR_MAX = 4096;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * The kinds of cursor (7.1), the `k` of each: a cursor of one tool's list is refused by another's. The keyset lists'
 * cursors are `{k, t, i}`, the (time, id) of the last row returned; link_log's events `{k, b, o}`; data_query's
 * `{k, t, s?, c}`.
 */
export const CURSOR_KIND = { artifacts: "a", links: "l", files: "f", opens: "o", query: "q" } as const;
type CursorKind = (typeof CURSOR_KIND)[keyof typeof CURSOR_KIND];
/** The lists that page by (time, id). */
type KeysetKind = (typeof CURSOR_KIND)["artifacts" | "links" | "files"];

/** An opaque cursor: base64url of compact JSON. Only the tool that made it reads it back. */
export function encodeCursor(v: { k: CursorKind } & Record<string, unknown>): string {
  const s = encodeBase64(encoder.encode(JSON.stringify(v)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  // Bounded by construction (paths, ORDER_KEY_MAX); a longer one is a bug the result cap would catch later.
  if (s.length > CURSOR_MAX) throw new Error(`cursor of ${s.length} chars`);
  return s;
}

export function badCursor(): never {
  denied("invalid", { field: "cursor", reason: "pass the cursor of the previous result unchanged" });
}

/** The object inside a cursor this server made, or `invalid`: a cursor is client input. */
export function decodeCursor(s: string, kind: CursorKind): Record<string, unknown> {
  if (s.length > CURSOR_MAX || !/^[A-Za-z0-9_-]*$/.test(s)) badCursor();
  let v: unknown;
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    v = JSON.parse(decoder.decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch {
    badCursor();
  }
  if (typeof v !== "object" || v === null || Array.isArray(v) || (v as Record<string, unknown>)["k"] !== kind)
    badCursor();
  return v as Record<string, unknown>;
}

export function isSeq(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Where a keyset list goes on: the (time, id) sort key of the last row returned. */
type Key = { readonly t: number; readonly i: string };

/** A keyset list's cursor, read before any DO request: its key, or null on the first page. */
export function keyCursor(s: string | undefined, kind: KeysetKind): Key | null {
  if (s === undefined) return null;
  const c = decodeCursor(s, kind);
  const t = c["t"];
  const i = c["i"];
  if (!isSeq(t) || typeof i !== "string" || i.length > 64) badCursor();
  return { t, i };
}

/** link_log's events cursor: before `b` (a whole second, in ms), skipping `o` events of that second. */
export function opensCursor(s: string): { before: number; skip: number } {
  const c = decodeCursor(s, CURSOR_KIND.opens);
  const b = c["b"];
  const o = c["o"];
  if (!isSeq(b) || b % 1000 !== 0 || !isSeq(o)) badCursor();
  return { before: b, skip: o };
}

/**
 * Longest keyset cursor ({k, t, i} or {k, b, o}): an id is at most 64 characters (keyCursor), a number at most 16
 * digits, so its base64url is under 140 characters; this leaves room for `,"cursor":""` too.
 */
export const KEY_CURSOR_MAX = 256;

/**
 * Bytes left for a list's items once the envelope and the longest cursor it can carry are counted: CURSOR_MAX for
 * data_query pages (their cursors carry order keys), KEY_CURSOR_MAX for the keyset lists, 0 for an answer without one.
 */
export function listBudget(envelope: Record<string, unknown>, cursorMax: number): number {
  return MCP_RESULT_MAX_BYTES - jsonBytes(envelope) - cursorMax;
}

/** How a keyset list is sorted: its cursor kind, a row's key, and `desc` for newest first (the ids still ascend). */
type Keyset<T> = { readonly kind: KeysetKind; readonly key: (row: T) => Key; readonly desc?: boolean };

/**
 * One page of a keyset list (kartka_list, link_list, files_list): `head`, then under `field` the rows after `from`
 * (in the list's order) that fit the cap with the longest cursor, then the cursor of the last one if more follow.
 */
export async function keysetPage<T>(
  head: Record<string, unknown>,
  field: string,
  rows: readonly T[],
  from: Key | null,
  set: Keyset<T>,
  render: (row: T) => unknown,
): Promise<Record<string, unknown>> {
  const after = (k: Key, f: Key): boolean => (set.desc === true ? k.t < f.t : k.t > f.t) || (k.t === f.t && k.i > f.i);
  const rest = from === null ? rows : rows.filter((r) => after(set.key(r), from));
  const { out, more } = await pack(rest, listBudget({ ...head, [field]: [] }, KEY_CURSOR_MAX), render);
  const body: Record<string, unknown> = { ...head, [field]: out };
  const last = rest[out.length - 1];
  if (more && last !== undefined) body["cursor"] = encodeCursor({ k: set.kind, ...set.key(last) });
  return body;
}

/** Short tag of a query's collection, where and orderBy, so a cursor is not reused with another query. */
export function queryTag(q: Query): string {
  const text = JSON.stringify([q.collection, q.where ?? [], q.orderBy ?? null]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/**
 * Renders items in order while their JSON (plus a comma each) fits `budget`; always at least one, so paging
 * moves on. `more` says whether items were left over.
 */
export async function pack<T, R>(
  items: readonly T[],
  budget: number,
  render: (item: T) => R | Promise<R>,
): Promise<{ out: R[]; more: boolean }> {
  const out: R[] = [];
  let used = 0;
  for (const item of items) {
    const r = await render(item);
    const n = jsonBytes(r) + 1;
    if (out.length > 0 && used + n > budget) return { out, more: true };
    used += n;
    out.push(r);
  }
  return { out, more: false };
}

/** Checks an offset/limit pair (characters); limit defaults to "as much as fits". */
export function chunkArgs(
  offset: number | undefined,
  limit: number | undefined,
  length: number,
): { offset: number; limit: number } {
  const o = offset ?? 0;
  if (!Number.isSafeInteger(o) || o < 0 || o > length) denied("invalid", { field: "offset", reason: `0 to ${length}` });
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    denied("invalid", { field: "limit", reason: "at least 1" });
  return { offset: o, limit: limit ?? Number.POSITIVE_INFINITY };
}

/**
 * The longest piece of `text` from `offset` with at most `maxChars` UTF-16 units and `maxBytes` UTF-8 bytes,
 * never ending between the two halves of a surrogate pair. `next` is where the rest starts, or null.
 */
export function sliceText(
  text: string,
  offset: number,
  maxChars: number,
  maxBytes: number,
): { chunk: string; next: number | null } {
  const end = maxChars >= text.length - offset ? text.length : offset + maxChars;
  let i = offset;
  let bytes = 0;
  while (i < end) {
    const c = text.charCodeAt(i);
    const pair = c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
    // A lone surrogate is sent as U+FFFD, 3 bytes.
    const n = pair ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    const units = pair ? 2 : 1;
    // The first character always goes, so a page never comes back empty (budgets are kilobytes anyway).
    if (i > offset && (i + units > end || bytes + n > maxBytes)) break;
    bytes += n;
    i += units;
  }
  return { chunk: text.slice(offset, i), next: i < text.length ? i : null };
}

/** Bytes left for a chunk after its header line (with a 16-digit next_offset reserved) and the newline. */
export function chunkBudget(head: Record<string, unknown>, cap: number): number {
  return cap - jsonBytes({ ...head, next_offset: 1e15 }) - utf8Bytes("\n");
}
