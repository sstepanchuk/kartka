// The mutation checks of the golden suites (CODEMAP 8, "Teeth"): a deliberately mutated
// answer must fail the compare. Each suite replays one recorded case, shows that the replay equals its golden, then
// changes the answer before it is rendered (one header, the order of two keys, one byte) and shows that each change
// fails the same compare. So a golden is known to pin headers, key order and bytes, not only to exist.

import { expect } from "vitest";

/** Whether `v` is a plain object (not an array, not null). */
function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Integer-like keys come first in any JS object whatever their order of insertion, so they cannot be swapped. */
const INDEX_KEY = /^(?:0|[1-9][0-9]*)$/;

/**
 * The first object (depth first) with two keys that are not integer-like, with those two keys swapped; every other
 * value is the same. Throws when there is no such object (pick another case).
 */
export function swapKeys<T>(value: T): T {
  let done = false;
  const walk = (v: unknown): unknown => {
    if (done) return v;
    if (Array.isArray(v)) return v.map(walk);
    if (!isObject(v)) return v;
    const keys = Object.keys(v).filter((k) => !INDEX_KEY.test(k));
    if (keys.length >= 2) {
      done = true;
      const [a, b] = keys as [string, string];
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v)) {
        if (k === a) out[b] = v[b];
        else if (k === b) out[a] = v[a];
        else out[k] = v[k];
      }
      return out;
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  const out = walk(value) as T;
  if (!done) throw new Error("swapKeys: no object with two keys to swap");
  return out;
}

/** JSON text with two keys swapped (swapKeys), as JSON.stringify writes it: the same value, another order. */
export function swapJsonKeys(text: string): string {
  const out = JSON.stringify(swapKeys(JSON.parse(text) as unknown));
  expect(JSON.parse(out), "a key swap keeps the value").toEqual(JSON.parse(text));
  expect(out, "a key swap changes the text").not.toBe(text);
  return out;
}

/**
 * The text with one character changed, a to b (anything else to a): its last letter or digit, or with `at` the first
 * one at or after that index (to change the middle of a long text).
 */
export function flipByte(text: string, at?: number): string {
  const flip = (i: number) => `${text.slice(0, i)}${text[i] === "a" ? "b" : "a"}${text.slice(i + 1)}`;
  if (at !== undefined) {
    for (let i = at; i < text.length; i++) if (/[A-Za-z0-9]/.test(text[i] ?? "")) return flip(i);
  } else {
    for (let i = text.length - 1; i >= 0; i--) if (/[A-Za-z0-9]/.test(text[i] ?? "")) return flip(i);
  }
  throw new Error("flipByte: no letter or digit");
}

/**
 * The value with one leaf changed (a deep copy): the last string that holds a letter or digit gets one byte changed
 * (flipByte); with no such string, the last number gets 1 more.
 */
export function flipLeaf<T>(value: T): T {
  const copy = structuredClone(value);
  type Slot = { parent: Record<string, unknown> | unknown[]; key: string | number; kind: "string" | "number" };
  let last: Slot | null = null;
  let lastNumber: Slot | null = null;
  const walk = (v: unknown, parent: Slot["parent"] | null, key: string | number): void => {
    if (typeof v === "string" && parent !== null && /[A-Za-z0-9]/.test(v)) last = { parent, key, kind: "string" };
    else if (typeof v === "number" && parent !== null) lastNumber = { parent, key, kind: "number" };
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, v, i));
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) walk(x, v as Record<string, unknown>, k);
  };
  walk(copy, null, "");
  const slot: Slot | null = last ?? lastNumber;
  if (slot === null) throw new Error("flipLeaf: no string or number leaf");
  const s = slot as Slot;
  const box = s.parent as Record<string | number, unknown>;
  box[s.key] = s.kind === "string" ? flipByte(box[s.key] as string) : (box[s.key] as number) + 1;
  return copy;
}

/** The headers with the value of `name` (default: the first header with a letter or digit) changed by one byte. */
export function flipHeader(h: Headers, name?: string): Headers {
  const out = new Headers(h);
  const k = name ?? [...h.keys()].sort().find((key) => /[A-Za-z0-9]/.test(h.get(key) ?? ""));
  if (k === undefined) throw new Error("flipHeader: no header");
  out.set(k, flipByte(h.get(k) ?? "x"));
  return out;
}

/** One case of a suite: the golden's text, the replay rendered, and each mutant rendered by the same code. */
export function expectBites(
  what: string,
  stored: string | undefined,
  replay: string,
  mutants: Record<string, string>,
): void {
  expect(stored, `${what}: the golden exists`).toBeTypeOf("string");
  expect(replay, `${what}: the replay of the case equals its golden`).toBe(stored);
  expect(Object.keys(mutants).length, `${what}: at least one mutant`).toBeGreaterThan(0);
  for (const [name, text] of Object.entries(mutants)) {
    expect(text === stored, `${what}: the mutant "${name}" must fail the compare`).toBe(false);
  }
}
