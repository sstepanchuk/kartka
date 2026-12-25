// The assertions of the smoke checks: each throws an Error whose message is the check's FAIL detail (redacted by
// the reporter before it is printed).

import { createHash } from "node:crypto";

export type Json = Record<string, unknown>;

/** Thrown by a check that depends on another site when that site fails: reported as SOFT, not as a failure. */
export class SoftMiss extends Error {}

export function expect(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** A value an earlier step should have produced; its absence fails this step with the reason. */
export function need<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`skipped: no ${what} from an earlier step`);
  return value;
}

export function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") throw new Error(`${what} missing or not a string`);
  return v;
}

export function snippet(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

export function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function sha256Hex(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

export function kb(n: number): string {
  return `${n} bytes (~${Math.round(n / 4)} tokens at 4 bytes/token)`;
}

function headerDiffs(res: Response, want: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(want)) {
    const got = res.headers.get(k);
    if (got !== v) out.push(`${k} is ${got === null ? "missing" : JSON.stringify(got)}, want ${JSON.stringify(v)}`);
  }
  return out;
}

export function expectHeaders(res: Response, want: Readonly<Record<string, string>>): void {
  const diffs = headerDiffs(res, want);
  expect(diffs.length === 0, diffs.join("; "));
}

/**
 * `Vary` holds each of `names`, case-insensitively. An edge that compresses the answer may add `Accept-Encoding`,
 * so the list is not compared as one string.
 */
export function expectVary(res: Response, names: string): void {
  const got = new Set((res.headers.get("vary") ?? "").split(",").map((v) => v.trim().toLowerCase()));
  const missing = names
    .split(",")
    .map((v) => v.trim())
    .filter((v) => !got.has(v.toLowerCase()));
  expect(missing.length === 0, `vary ${JSON.stringify(res.headers.get("vary"))} lacks ${missing.join(", ")}`);
}

/** The docs array of a data reply, as objects. */
export function docsOf(body: Json): Json[] {
  const docs = body["docs"];
  expect(Array.isArray(docs), `no docs array in reply (keys: ${Object.keys(body).join(", ")})`);
  return docs.filter(isObj);
}

export function findDoc(docs: readonly Json[], path: string): Json | undefined {
  return docs.find((d) => d["path"] === path);
}

export function dataOf(doc: Json | undefined): Json {
  return isObj(doc?.["data"]) ? doc["data"] : {};
}
