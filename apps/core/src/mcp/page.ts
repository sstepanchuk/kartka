// Paging for MCP results under MCP_RESULT_MAX_BYTES (ARCHITECTURE 7): opaque cursors, packing list items into
// a byte budget, and cutting long text (files, a document's JSON) into chunks by character offset.

import type { Query } from "@kartka/proto/data";
import { encodeBase64 } from "../publish.ts";
import { jsonBytes, ToolFailure, utf8Bytes } from "./result.ts";

/** Longest cursor string any tool returns; each envelope reserves this much. */
export const CURSOR_MAX = 4096;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** An opaque cursor: base64url of compact JSON. Only the tool that made it reads it back. */
export function encodeCursor(v: Record<string, unknown>): string {
  const s = encodeBase64(encoder.encode(JSON.stringify(v))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  // Bounded by construction (paths, ORDER_KEY_MAX); a longer one is a bug the result cap would catch later.
  if (s.length > CURSOR_MAX) throw new Error(`cursor of ${s.length} chars`);
  return s;
}

/** The object inside a cursor this server made, or `invalid`: a cursor is client input. */
export function decodeCursor(s: string, kind: string): Record<string, unknown> {
  const bad = (): never => {
    throw new ToolFailure("invalid", { field: "cursor", reason: "pass the cursor of the previous result unchanged" });
  };
  if (s.length > CURSOR_MAX || !/^[A-Za-z0-9_-]*$/.test(s)) bad();
  let v: unknown;
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    v = JSON.parse(decoder.decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch {
    bad();
  }
  if (typeof v !== "object" || v === null || Array.isArray(v) || (v as Record<string, unknown>)["k"] !== kind) bad();
  return v as Record<string, unknown>;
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
export async function pack<T, R>(items: readonly T[], budget: number, render: (item: T) => R | Promise<R>): Promise<{ out: R[]; more: boolean }> {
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
export function chunkArgs(offset: number | undefined, limit: number | undefined, length: number): { offset: number; limit: number } {
  const o = offset ?? 0;
  if (!Number.isSafeInteger(o) || o < 0 || o > length) throw new ToolFailure("invalid", { field: "offset", reason: `0 to ${length}` });
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new ToolFailure("invalid", { field: "limit", reason: "at least 1" });
  return { offset: o, limit: limit ?? Number.POSITIVE_INFINITY };
}

/**
 * The longest piece of `text` from `offset` with at most `maxChars` UTF-16 units and `maxBytes` UTF-8 bytes,
 * never ending between the two halves of a surrogate pair. `next` is where the rest starts, or null.
 */
export function sliceText(text: string, offset: number, maxChars: number, maxBytes: number): { chunk: string; next: number | null } {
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
