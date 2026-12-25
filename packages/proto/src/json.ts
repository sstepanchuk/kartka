// The JSON model's bounded walk (pure, total): plain objects, the delete sentinel, and the UTF-8 size of a value as
// JSON.stringify writes it, never deeper than JSON_MAX_DEPTH. Inputs may be hostile structured clones (guards.ts).

import { JSON_MAX_DEPTH, type DeleteSentinel, type JsonPrimitive } from "./data.ts";

// ---------------------------------------------------------------------------------------------------------
// JSON

/** An object created by `{}`, `JSON.parse` or structured clone of one: not an array, Map, Date, class, etc. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false; // throws on a revoked proxy
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Exactly `{ "__delete__": true }`. */
export function isDeleteSentinel(v: unknown): v is DeleteSentinel {
  try {
    if (!isPlainObject(v)) return false;
    const keys = Object.keys(v);
    return keys.length === 1 && keys[0] === "__delete__" && v["__delete__"] === true;
  } catch {
    return false;
  }
}

export function isJsonPrimitive(v: unknown): v is JsonPrimitive {
  return v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
}

/** UTF-8 bytes of `s` as JSON.stringify writes it, quotes included (ES2019 well-formed escaping). */
function jsonStringBytes(s: string): number {
  let n = 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22 || c === 0x5c) n += 2;
    else if (c < 0x20) n += c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
    else if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 6; // lone high surrogate: \udXXX
    } else if (c >= 0xdc00 && c <= 0xdfff)
      n += 6; // lone low surrogate
    else n += 3;
  }
  return n;
}

// What a walk enforces beyond the JSON model: nothing (measuring), `set` bodies, or `update` patches.
const RULES_ANY = 0;
export const RULES_SET = 1;
export const RULES_UPDATE = 2;
type Rules = typeof RULES_ANY | typeof RULES_SET | typeof RULES_UPDATE;

type Walk = {
  bytes: number;
  max: number;
  rules: Rules;
  bad: boolean;
};

function fail(w: Walk): false {
  w.bad = true;
  return false;
}

// Adds v's JSON size to w.bytes. Returns false to stop: either w.bad is set, or w.bytes passed w.max (the
// budget also bounds work on structured clones whose shared references expand exponentially).
// `field`: v is the value of an object property, the only place where an update may hold the sentinel.
function visit(w: Walk, v: unknown, depth: number, field: boolean): boolean {
  switch (typeof v) {
    case "string":
      w.bytes += jsonStringBytes(v);
      return w.bytes <= w.max;
    case "number":
      if (!Number.isFinite(v)) return fail(w);
      w.bytes += String(v).length;
      return w.bytes <= w.max;
    case "boolean":
      w.bytes += v ? 4 : 5;
      return w.bytes <= w.max;
    case "object":
      break;
    default:
      return fail(w); // undefined, bigint, function, symbol
  }
  if (v === null) {
    w.bytes += 4;
    return w.bytes <= w.max;
  }
  if (depth >= JSON_MAX_DEPTH) return fail(w);

  if (Array.isArray(v)) {
    // Arrays are replaced whole, so a sentinel anywhere below one is meaningless.
    const saved = w.rules;
    if (saved === RULES_UPDATE) w.rules = RULES_SET;
    w.bytes += v.length === 0 ? 2 : v.length + 1; // brackets and commas
    let ok = w.bytes <= w.max;
    for (let i = 0; ok && i < v.length; i++) ok = visit(w, v[i], depth + 1, false); // holes are undefined
    w.rules = saved;
    return ok;
  }

  if (!isPlainObject(v)) return fail(w);
  const keys = Object.keys(v);
  if (w.rules !== RULES_ANY) {
    for (const k of keys) {
      if (k === "__proto__") return fail(w);
      if (k === "__delete__") {
        const sentinel = w.rules === RULES_UPDATE && field && keys.length === 1 && v[k] === true;
        if (!sentinel) return fail(w);
      }
    }
  }
  w.bytes += keys.length === 0 ? 2 : keys.length + 1; // braces and commas
  if (w.bytes > w.max) return false;
  for (const k of keys) {
    w.bytes += jsonStringBytes(k) + 1; // key and colon
    if (w.bytes > w.max) return false;
    if (!visit(w, v[k], depth + 1, true)) return false;
  }
  return true;
}

export function walk(value: unknown, max: number, rules: Rules, field: boolean): Walk {
  const w: Walk = { bytes: 0, max, rules, bad: false };
  try {
    visit(w, value, 0, field);
  } catch {
    w.bad = true; // a throwing getter or a revoked proxy
  }
  return w;
}

/**
 * UTF-8 byte length of `JSON.stringify(value)`, for a value inside the JSON model: plain objects, arrays,
 * strings, finite numbers, booleans, null, at most JSON_MAX_DEPTH containers deep. Returns -1 for anything
 * else (undefined, NaN, BigInt, Map, Date, cycles, holes). Once the count passes `max` it stops and returns
 * a number greater than `max`; pass a `max` for untrusted structured clones.
 */
export function jsonByteLength(value: unknown, max: number = Infinity): number {
  const w = walk(value, max, RULES_ANY, false);
  return w.bad ? -1 : w.bytes;
}
