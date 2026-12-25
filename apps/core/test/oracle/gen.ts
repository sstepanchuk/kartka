// Seeded generators for the oracles (CODEMAP 8, the oracles): a PRNG, the token and address grammars with one-edit
// mutations, and hostile values for the guards (structured clones from an untrusted page: cycles, getters that throw,
// revoked proxies, Map and Date, holes, BigInt). Pure code with no runtime imports, so the shell's oracles use it too.
//
// Every run is the same run: the seed is fixed. To try others, set VITE_KARTKA_ORACLE_SEED (only VITE_ variables
// reach workerd) and VITE_KARTKA_ORACLE_SCALE (a multiplier of every case count). A failing case names its seed and
// index in the assertion message; never print a generated token or URL (the console guard, CODEMAP 8).

const ENV = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}) as Record<
  string,
  string | undefined
>;

/** The base seed of every generator; VITE_KARTKA_ORACLE_SEED changes it. */
export const BASE_SEED = ENV["VITE_KARTKA_ORACLE_SEED"] ?? "kartka-oracle-1";

/** Case counts are multiplied by this (VITE_KARTKA_ORACLE_SCALE, default 1). */
const SCALE = Math.max(1, Number(ENV["VITE_KARTKA_ORACLE_SCALE"] ?? "1") || 1);

export function cases(n: number): number {
  return Math.round(n * SCALE);
}

/** FNV-1a, 32 bits. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= text.charCodeAt(i) >>> 8;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** mulberry32 over a 32-bit state. `fork` gives an independent stream, so one case never shifts the next. */
export class Rng {
  #state: number;

  constructor(seed: string | number) {
    this.#state = typeof seed === "number" ? seed >>> 0 : hash(seed);
  }

  /** A generator for one named stream of the base seed. */
  static for(name: string): Rng {
    return new Rng(`${BASE_SEED}/${name}`);
  }

  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** An integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }

  /** An integer in [a, b]. */
  range(a: number, b: number): number {
    return a + this.int(b - a + 1);
  }

  bool(p = 0.5): boolean {
    return this.next() < p;
  }

  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }

  /** One of the weighted choices: [weight, value] pairs. */
  weighted<T>(choices: readonly (readonly [number, T])[]): T {
    let total = 0;
    for (const [w] of choices) total += w;
    let r = this.next() * total;
    for (const [w, v] of choices) {
      r -= w;
      if (r < 0) return v;
    }
    return choices.at(-1)![1];
  }

  chars(alphabet: string, length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) out += alphabet.charAt(this.int(alphabet.length));
    return out;
  }

  /** The seed of case `i` of a stream, as a number: build a value twice from it for two fresh instances. */
  fork(): number {
    return Math.floor(this.next() * 4294967296);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Alphabets and the token grammar (proto address.ts and ids.ts)

const LOWER_ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
const DIGITS = "0123456789";
export const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** What a token may hold in a path or a subprotocol: `[A-Za-z0-9_.~-]`. */
const TOKEN_CHARS = `${BASE64URL}.~`;
/** Single characters that sit at the grammar's edges. */
const EDGE_CHARS = [
  "~",
  ".",
  "o",
  "v",
  "m",
  "l",
  "0",
  "1",
  "9",
  "-",
  "_",
  "A",
  "z",
  " ",
  "/",
  "%",
  "+",
  "=",
  "\u0000",
  "é",
  "\u{1F600}",
  "\uD800",
  "~~",
  "..",
];

export function artifactId(r: Rng): string {
  return r.chars(LOWER_ALNUM, 12);
}

/** A link id, often one that also fits another field: a leading o or v, vm or vl, all digits. */
export function linkId(r: Rng): string {
  return r.weighted<() => string>([
    [6, () => r.chars(BASE64URL, 8)],
    [1, () => `o${r.chars(BASE64URL, 7)}`],
    [1, () => `v${r.pick(["m", "l"])}${r.chars(BASE64URL, 6)}`],
    [1, () => `${r.chars("123456789", 1)}${r.chars(DIGITS, 7)}`],
    [1, () => r.chars(DIGITS, 8)],
  ])();
}

export const memberId = linkId;

function mac(r: Rng): string {
  return r.chars(BASE64URL, 22);
}

/** A canonical exp: no leading zero, 1 to 11 digits (EXP_RE); mostly 10 digits, as a real one. */
function exp(r: Rng): string {
  const n = r.weighted([
    [6, 10],
    [1, 11],
    [1, r.range(1, 9)],
  ]);
  return `${r.chars("123456789", 1)}${r.chars(DIGITS, n - 1)}`;
}

/** An exp that EXP_RE refuses or that sits at its edge: leading zeros, 12 digits, 0, signs, exponents. */
export function hostileExp(r: Rng): string {
  return r.pick([
    "0",
    `0${exp(r)}`,
    `00${exp(r).slice(0, 9)}`,
    `${r.chars("123456789", 1)}${r.chars(DIGITS, 11)}`,
    "99999999999",
    "100000000000",
    `-${exp(r)}`,
    `+${exp(r)}`,
    "1e10",
    "1.5",
    "",
    exp(r),
  ]);
}

type TokenKind = "link" | "owner" | "content" | "viewm" | "viewl" | "followlink" | "followowner";
const TOKEN_KINDS: readonly TokenKind[] = ["link", "owner", "content", "viewm", "viewl", "followlink", "followowner"];

/** A token of `kind` with a random MAC: the right shape, never a valid MAC. */
function token(r: Rng, kind: TokenKind, e: () => string = () => exp(r)): string {
  switch (kind) {
    case "link":
      return `${linkId(r)}.${mac(r)}`;
    case "owner":
      return `o${memberId(r)}.${e()}.${mac(r)}`;
    case "content":
      return `${e()}.${mac(r)}`;
    case "viewm":
      return `vm${memberId(r)}.${e()}.${mac(r)}`;
    case "viewl":
      return `vl${linkId(r)}.${e()}.${mac(r)}`;
    case "followlink":
      return `${artifactId(r)}~${token(r, "link")}`;
    case "followowner":
      return `${artifactId(r)}~${token(r, "owner", e)}`;
  }
}

/** One edit at a random place: insert, delete, replace (with an edge character), duplicate, or case flip. */
export function mutate(r: Rng, s: string): string {
  const at = r.int(s.length + 1);
  switch (r.int(7)) {
    case 0:
      return s.slice(0, at) + r.pick(EDGE_CHARS) + s.slice(at);
    case 1:
      return s.length === 0 ? s : s.slice(0, Math.min(at, s.length - 1)) + s.slice(Math.min(at, s.length - 1) + 1);
    case 2:
      return s.length === 0
        ? r.pick(EDGE_CHARS)
        : s.slice(0, Math.min(at, s.length - 1)) + r.pick(EDGE_CHARS) + s.slice(Math.min(at, s.length - 1) + 1);
    case 3: {
      const parts = s.split(".");
      const i = r.int(parts.length);
      parts.splice(i, 0, parts[i] ?? "");
      return parts.join(".");
    }
    case 4:
      return s.slice(0, at) + s.slice(at, at + 1).toUpperCase() + s.slice(at + 1);
    case 5:
      return s.replace("~", r.pick(["%7E", "%7e", "~~", "", "."]));
    default:
      return r.bool() ? s.slice(0, at) : s + r.chars(TOKEN_CHARS, r.range(1, 3));
  }
}

/** A token-like string: a token of every kind, often with one to three edits, sometimes noise. */
export function tokenish(r: Rng): string {
  return r.weighted<() => string>([
    [10, () => token(r, r.pick(TOKEN_KINDS))],
    [3, () => token(r, r.pick(TOKEN_KINDS), () => hostileExp(r))],
    [
      10,
      () => {
        let s = token(r, r.pick(TOKEN_KINDS));
        for (let n = r.range(1, 3); n > 0; n--) s = mutate(r, s);
        return s;
      },
    ],
    [2, () => `${artifactId(r)}~${token(r, r.pick(TOKEN_KINDS))}`],
    [1, () => `${artifactId(r)}~${artifactId(r)}~${token(r, "link")}`],
    [2, () => r.chars(TOKEN_CHARS, r.range(0, 60))],
    [1, () => r.pick(["", ".", "..", "~", "o.1.x", "v", "vm", "vl", "o", "1.", ".1"])],
  ])();
}

// ---------------------------------------------------------------------------------------------------------
// Addresses (site address.ts parseRef and parseOwnerAddress; shell paths.ts)

/** A path segment of a card address: an id, a token, or a file name, sometimes broken. */
function segment(r: Rng): string {
  return r.weighted<() => string>([
    [3, () => artifactId(r)],
    [3, () => tokenish(r)],
    [1, () => r.pick(["data.json", "index.md", "open", "Data.json", "index.html", "x", "%7E", "..", "."])],
    [1, () => mutate(r, artifactId(r))],
  ])();
}

/** A path of a card address: the shapes the routes know, with one edit or a stray slash sometimes. */
export function cardPath(r: Rng, id = artifactId(r)): string {
  const tk = (): string => tokenish(r);
  const base = r.weighted<() => string>([
    [4, () => `/${id}/${tk()}/`],
    // A follow that names its own path's card (4.11 item 4: never valid).
    [1, () => `/${id}/${id}~${token(r, r.pick(["link", "owner"] as const))}/`],
    [2, () => `/${id}/${tk()}`],
    [2, () => `/${id}/${tk()}/data.json`],
    [2, () => `/${id}/${tk()}/index.md`],
    [3, () => `/open/${id}`],
    [1, () => `/open/${id}/`],
    [1, () => `/open/${id}/x`],
    [1, () => `/${id}`],
    [1, () => `/${id}/`],
    [1, () => `/${id}//${tk()}/`],
    [1, () => `/${id}/${tk()}/data.json/`],
    [1, () => `/${id}/${tk()}/x/y`],
    [1, () => `/${segment(r)}/${segment(r)}/${r.bool() ? segment(r) : ""}`],
    [1, () => "/"],
  ])();
  return r.bool(0.1) ? mutate(r, base) : base;
}

/** A query string for an owner address: none, one via, two, a bad one, other parameters. */
export function search(r: Rng, id: string): string {
  return r.weighted<() => string>([
    [4, () => ""],
    [3, () => `?via=${artifactId(r)}`],
    [1, () => `?via=${id}`],
    [1, () => `?via=${artifactId(r)}&via=${artifactId(r)}`],
    [1, () => `?via=${mutate(r, artifactId(r))}`],
    [1, () => `?utm=1&via=${artifactId(r)}`],
    [1, () => "?via="],
    [1, () => "?"],
  ])();
}

/** An input to parseRef: a bare id (padded), or a URL on the shell host and near it. */
export function refInput(r: Rng, shellHost: string, otherHosts: readonly string[] = []): string {
  const id = artifactId(r);
  const host = r.weighted<() => string>([
    [10, () => shellHost],
    [1, () => shellHost.toUpperCase()],
    [1, () => `${shellHost}.`],
    [1, () => `u.${shellHost}`],
    [1, () => `x${shellHost}`],
    [1, () => "example.org"],
    ...otherHosts.map((h) => [3, () => h] as const),
  ])();
  const scheme = r.weighted([
    [12, "https://"],
    [1, "http://"],
    [1, "HTTPS://"],
    [1, "wss://"],
    [1, "https:/"],
    [1, ""],
  ]);
  const auth = r.weighted([
    [12, ""],
    [1, "user@"],
    [1, "user:pass@"],
    [1, ":@"],
  ]);
  const port = r.weighted([
    [12, ""],
    [1, ":443"],
    [1, ":8443"],
    [1, ":"],
  ]);
  const tail = r.weighted([
    [10, ""],
    [1, `?x=1`],
    [1, `#frag`],
    [1, `?via=${artifactId(r)}`],
  ]);
  const pad = (s: string): string =>
    r.bool(0.15) ? `${r.pick([" ", "\n", "\t", "  "])}${s}${r.pick(["", " ", "\n"])}` : s;
  const choice = r.weighted<() => string>([
    [2, () => id],
    [1, () => mutate(r, id)],
    [1, () => id.toUpperCase()],
    [20, () => `${scheme}${auth}${host}${port}${cardPath(r, id)}${tail}`],
    [1, () => r.chars(TOKEN_CHARS + ":/?#@ ", r.range(0, 40))],
  ])();
  return pad(choice);
}

// ---------------------------------------------------------------------------------------------------------
// Values: JSON and the hostile clones a page can send (proto guards.ts header)

const KEYS = [
  "a",
  "b",
  "title",
  "done",
  "n",
  "x_y",
  "A-1",
  "__proto__",
  "__delete__",
  "",
  "a.b",
  "é",
  "k".repeat(129),
  "0",
  "constructor",
];

/** An object with these own keys, `__proto__` included as an own data key (as JSON.parse makes it). */
function objectOf(entries: readonly [string, unknown][]): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of entries)
    Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return o;
}

function jsonString(r: Rng): string {
  return r.weighted<() => string>([
    [6, () => r.chars("abcxyz ", r.range(0, 8))],
    [1, () => r.pick(["", "\u0000", "\b\t\n\f\r", '"\\', "\u001f", "é", "\u{1F600}", "\uD800", "\uDC00x", "\u2028"])],
    [1, () => "z".repeat(r.pick([128, 129, 1000, 70_000]))],
    [1, () => r.pick(KEYS)],
  ])();
}

function jsonNumber(r: Rng): number {
  return r.weighted<() => number>([
    [6, () => r.range(-5, 5)],
    [2, () => r.next() * 100],
    [
      1,
      () => r.pick([0, -0, 1e21, 1e-7, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 2, -1, 2 ** 53, 0.1 + 0.2]),
    ],
  ])();
}

/** A JSON value (finite numbers, plain objects, arrays), at most `depth` containers deep. */
export function json(r: Rng, depth = 3): unknown {
  const leaf = (): unknown =>
    r.weighted<() => unknown>([
      [1, () => null],
      [1, () => r.bool()],
      [3, () => jsonNumber(r)],
      [3, () => jsonString(r)],
    ])();
  if (depth <= 0) return leaf();
  return r.weighted<() => unknown>([
    [5, leaf],
    [2, () => Array.from({ length: r.range(0, 4) }, () => json(r, depth - 1))],
    [
      3,
      () =>
        objectOf(Array.from({ length: r.range(0, 4) }, () => [r.pick(KEYS), json(r, depth - 1)] as [string, unknown])),
    ],
    [1, () => objectOf([["__delete__", true]])],
  ])();
}

/** A value outside the JSON model, or a JSON value with something hostile inside. Build it twice for two instances. */
export function hostile(r: Rng, depth = 3): unknown {
  const kind = r.int(20);
  switch (kind) {
    case 0:
      return undefined;
    case 1:
      return r.pick([NaN, Infinity, -Infinity]);
    case 2:
      return BigInt(r.range(0, 9));
    case 3:
      return Symbol("s");
    case 4:
      return () => 1;
    case 5:
      return new Map([["a", 1]]);
    case 6:
      return new Date(0);
    case 7: {
      const o = Object.create(null) as Record<string, unknown>;
      o["a"] = json(r, depth - 1);
      return o;
    }
    case 8: {
      const a: unknown[] = [1, 2, 3];
      delete a[1];
      return a;
    }
    case 9: {
      const o: Record<string, unknown> = { a: 1 };
      o["self"] = o;
      return o;
    }
    case 10: {
      const shared = { k: json(r, 1) };
      return { a: shared, b: shared, c: [shared, shared] };
    }
    case 11: {
      const o = { a: 1 };
      Object.defineProperty(o, "b", {
        enumerable: true,
        get: () => {
          throw new Error("getter");
        },
      });
      return o;
    }
    case 12: {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return r.bool() ? proxy : { a: proxy };
    }
    case 13: {
      let v: unknown = r.bool() ? {} : 1;
      for (let i = 0, n = r.pick([31, 32, 33, 40]); i < n; i++) v = r.bool() ? [v] : { a: v };
      return v;
    }
    case 14:
      return new (class Thing {
        a = 1;
      })();
    case 15:
      return objectOf([["a", hostile(r, depth - 1)]]);
    case 16:
      return [json(r, 1), hostile(r, depth - 1)];
    case 17:
      return new Proxy(
        { a: 1 },
        {
          ownKeys: () => {
            throw new Error("keys");
          },
        },
      );
    case 18:
      return Object.freeze(objectOf([["__delete__", r.pick([true, false, 1, "true"])]]));
    default:
      return new Uint8Array(2);
  }
}

/** A JSON value most of the time, a hostile one sometimes. */
export function anyValue(r: Rng, depth = 3): unknown {
  return r.bool(0.75) ? json(r, depth) : hostile(r, depth);
}

// ---------------------------------------------------------------------------------------------------------
// Comparing outcomes strictly

/**
 * A canonical text of a value for comparing two sides: it tells undefined, NaN, -0, BigInt and a missing key apart,
 * keeps key order, names a cycle, and lists a Blob by reference count. A throwing getter is shown as such.
 */
export function show(v: unknown, seen: unknown[] = []): string {
  switch (typeof v) {
    case "undefined":
      return "undefined";
    case "number":
      return Object.is(v, -0) ? "-0" : String(v);
    case "bigint":
      return `${v}n`;
    case "string":
      return JSON.stringify(v);
    case "boolean":
      return String(v);
    case "symbol":
      return "symbol";
    case "function":
      return "function";
  }
  if (v === null) return "null";
  const i = seen.indexOf(v);
  if (i >= 0) return `<ref ${i}>`;
  seen.push(v);
  try {
    if (Array.isArray(v))
      return `[${Array.from({ length: v.length }, (_, k) => (k in v ? show(v[k], seen) : "<hole>")).join(",")}]`;
    const proto = Object.getPrototypeOf(v) as unknown;
    const tag =
      proto === Object.prototype
        ? ""
        : proto === null
          ? "null-proto"
          : ((proto as { constructor?: { name?: string } }).constructor?.name ?? "?");
    const keys = Reflect.ownKeys(v as object).filter((k): k is string => typeof k === "string");
    const body = keys.map((k) => {
      let val: string;
      try {
        val = show((v as Record<string, unknown>)[k], seen);
      } catch {
        val = "<throws>";
      }
      return `${JSON.stringify(k)}:${val}`;
    });
    return `${tag}{${body.join(",")}}`;
  } catch {
    return "<unreadable>";
  } finally {
    seen.pop();
  }
}

/** Runs `f`, giving its value or the fact that it threw (an outcome to compare like any other). */
export function outcome<T>(f: () => T): { ok: T } | { threw: string } {
  try {
    return { ok: f() };
  } catch (e) {
    return { threw: e instanceof Error ? e.constructor.name : typeof e };
  }
}

/** Counts outcome classes, and checks that each class of `want` came up at least `min` times. */
export class Floor {
  readonly counts = new Map<string, number>();

  add(cls: string): void {
    this.counts.set(cls, (this.counts.get(cls) ?? 0) + 1);
  }

  /** The classes in `want` seen fewer than `min` times (an empty list passes). */
  missing(want: readonly string[], min: number): string[] {
    return want.filter((c) => (this.counts.get(c) ?? 0) < min).map((c) => `${c}: ${this.counts.get(c) ?? 0} < ${min}`);
  }
}

// ---------------------------------------------------------------------------------------------------------
// The data model: paths, write ops, queries, socket frames (proto data.ts, guards.ts, ws.ts)

const SEGS = ["tasks", "t1", "t2", "notes", "n", "a-b", "A_1", "x", "y"];

/** A path segment: mostly valid, sometimes at or past PATH_SEGMENT_RE's edge. */
export function pathSegment(r: Rng): string {
  return r.weighted<() => string>([
    [10, () => r.pick(SEGS)],
    [1, () => r.chars(BASE64URL, r.range(1, 6))],
    [1, () => r.pick(["", ".", "..", "a.b", "a b", "é", "s".repeat(128), "s".repeat(129), "__proto__", "~"])],
  ])();
}

/** A document or collection path of 1 to 9 segments. */
export function path(r: Rng): string {
  const n = r.weighted([
    [3, 1],
    [6, 2],
    [2, 3],
    [2, 4],
    [1, r.range(5, 9)],
  ]);
  const s = Array.from({ length: n }, () => pathSegment(r)).join("/");
  return r.bool(0.05) ? mutate(r, s) : s;
}

export function docPath(r: Rng): string {
  return r.bool(0.85) ? `${r.pick(["tasks", "notes"])}/${r.pick(["t1", "t2", "t3"])}` : path(r);
}

export function collectionPath(r: Rng): string {
  return r.bool(0.85) ? r.pick(["tasks", "notes", "tasks/t1/sub"]) : path(r);
}

export function fieldPath(r: Rng): string {
  return r.weighted<() => string>([
    [8, () => r.pick(["title", "done", "n", "at", "tags", "meta.k", "meta.n", "x"])],
    [1, () => Array.from({ length: r.range(1, 34) }, () => r.pick(["a", "b"])).join(".")],
    [1, () => r.pick(["", ".", "a..b", "__proto__", "a.__proto__", "a b", "k".repeat(129)])],
  ])();
}

/** Document data that fits the model, small, on a few fields, so where clauses match often. */
export function docData(r: Rng): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const k of ["title", "done", "n", "at", "tags", "meta"]) {
    if (r.bool(0.35)) continue;
    o[k] = r.weighted<() => unknown>([
      [3, () => r.pick(["a", "b", "B", "ä", "\u{1F600}", "\uFFFF", ""])],
      [3, () => r.pick([0, 1, 2, -1, 1.5, -0])],
      [2, () => r.bool()],
      [1, () => null],
      [1, () => [r.pick(["a", "b"]), r.range(0, 2)]],
      [1, () => ({ k: r.pick(["a", "b"]), n: r.range(0, 2) })],
    ])();
  }
  return o;
}

/** A patch for `update`: fields, nested objects, the delete sentinel. */
export function patchData(r: Rng, depth = 2): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (let i = r.range(0, 3); i > 0; i--) {
    const k = r.pick(["title", "done", "n", "meta", "tags", "x"]);
    o[k] = r.weighted<() => unknown>([
      [4, () => docData(r)[r.pick(["title", "n", "done"])] ?? 1],
      [2, () => ({ __delete__: true })],
      [depth > 0 ? 3 : 0, () => patchData(r, depth - 1)],
      [1, () => [1, 2]],
      [1, () => null],
    ])();
  }
  return o;
}

/** A write op that validateWriteOps takes (mostly), for the query and coalesce oracles. */
export function validOp(r: Rng): Record<string, unknown> {
  const op = r.weighted([
    [4, "set"],
    [5, "update"],
    [1, "delete"],
  ]);
  const o: Record<string, unknown> = { op, path: `tasks/${r.pick(["t1", "t2"])}` };
  if (op === "set") o["data"] = docData(r);
  if (op === "update") o["data"] = patchData(r);
  if (r.bool(0.15)) o["ifVersion"] = r.range(0, 3);
  return o;
}

/** A write op, often with one hostile part: an extra key, a bad path, a sentinel out of place, a hostile value. */
export function writeOp(r: Rng): unknown {
  const o = validOp(r);
  switch (r.int(12)) {
    case 0:
      o["extra"] = 1;
      break;
    case 1:
      o["path"] = path(r);
      break;
    case 2:
      o["data"] = { a: [{ __delete__: true }] };
      break;
    case 3:
      o["data"] = { __delete__: true };
      break;
    case 4:
      o["ifVersion"] = r.pick([-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1]);
      break;
    case 5:
      o["data"] = anyValue(r, 3);
      break;
    case 6:
      o["op"] = r.pick(["Set", "merge", "", undefined]);
      break;
    case 7:
      o["data"] = { big: "z".repeat(r.pick([262_100, 262_200, 300_000])) };
      break;
    case 8:
      return hostile(r);
    default:
      break;
  }
  return o;
}

/** A `write` ops array: 0 to 51 ops (OPS_PER_WRITE_MAX is 50), or not an array. */
export function writeOps(r: Rng): unknown {
  if (r.bool(0.05)) return anyValue(r, 2);
  const n = r.weighted([
    [10, r.range(1, 3)],
    [1, 0],
    [1, r.pick([49, 50, 51])],
  ]);
  return Array.from({ length: n }, () => (r.bool(0.8) ? validOp(r) : writeOp(r)));
}

const WHERE_OPS = ["==", "!=", "<", "<=", ">", ">=", "in", "array-contains"] as const;

/** A where clause, valid when `valid`. */
function clause(r: Rng, valid: boolean): Record<string, unknown> {
  const op = r.pick(WHERE_OPS);
  const prim = (): unknown => r.pick(["a", "b", "B", 0, 1, 2, 1.5, true, false, null, -0, ""]);
  const c: Record<string, unknown> = {
    field: valid ? r.pick(["title", "done", "n", "at", "tags", "meta.k", "meta.n", "x"]) : fieldPath(r),
    op,
    value: op === "in" ? Array.from({ length: r.range(1, 3) }, prim) : prim(),
  };
  if (!valid) {
    switch (r.int(8)) {
      case 0:
        c["op"] = r.pick(["=", "contains", "IN", undefined]);
        break;
      case 1:
        c["value"] = r.pick([[], Array.from({ length: 31 }, () => 1), { a: 1 }, [1, [2]], NaN, undefined]);
        break;
      case 2:
        c["extra"] = true;
        break;
      case 3:
        c["value"] = hostile(r, 1);
        break;
      default:
        break;
    }
  }
  return c;
}

/** A query: valid (for runQuery) or with hostile parts (for validateQuery). */
export function query(r: Rng, valid = false): unknown {
  const q: Record<string, unknown> = { collection: valid ? "tasks" : collectionPath(r) };
  if (r.bool(0.7))
    q["where"] = Array.from({ length: valid ? r.range(0, 2) : r.pick([0, 1, 2, 10, 11]) }, () =>
      clause(r, valid || r.bool(0.7)),
    );
  if (r.bool(0.6))
    q["orderBy"] = {
      field: valid ? r.pick(["title", "done", "n", "at", "tags", "meta", "meta.k", "x"]) : fieldPath(r),
      dir: valid || r.bool(0.8) ? r.pick(["asc", "desc"]) : r.pick(["ASC", "up", undefined]),
    };
  if (r.bool(0.5)) q["limit"] = valid || r.bool(0.8) ? r.range(1, 6) : r.pick([0, -1, 1.5, 1000, 1001, "3"]);
  if (!valid && r.bool(0.1)) q[r.pick(["since", "offset", "__proto__"])] = 1;
  if (!valid && r.bool(0.05)) return hostile(r);
  return q;
}

/** A socket text frame from a client (or not a string at all). */
export function clientFrame(r: Rng): unknown {
  if (r.bool(0.03)) return r.pick([undefined, null, 1, new ArrayBuffer(2), {}]);
  const rid = (): unknown =>
    r.weighted<() => unknown>([
      [8, () => r.range(0, 99)],
      [1, () => r.pick([-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1])],
    ])();
  const wid = (): unknown =>
    r.weighted<() => unknown>([
      [6, () => `${r.chars(BASE64URL, r.range(1, 10))}.${r.range(0, 99)}`],
      [
        1,
        () =>
          r.pick(["a.01", "a.", ".1", "a.b.1", "a".repeat(64) + ".1", `${"a".repeat(62)}.1`, `a.${"9".repeat(17)}`, 1]),
      ],
    ])();
  const m: Record<string, unknown> = r.weighted<() => Record<string, unknown>>([
    [3, () => (r.bool(0.6) ? { t: "hello" } : { t: "hello", since: rid() })],
    [1, () => ({ t: "ct_req" })],
    [
      6,
      () => {
        const w: Record<string, unknown> = { t: "write", rid: rid(), ops: writeOps(r) };
        if (r.bool(0.5)) w["wid"] = wid();
        return w;
      },
    ],
    [3, () => ({ t: "sub", rid: rid(), collection: collectionPath(r) })],
    [1, () => ({ t: r.pick(["Hello", "ping", "ack", ""]) })],
  ])();
  if (r.bool(0.08)) m[r.pick(["x", "rid", "since", "ops"])] = r.pick([1, "a", null]);
  if (r.bool(0.03)) delete m["t"];
  let text: string;
  try {
    text = JSON.stringify(m);
  } catch {
    text = "{";
  }
  if (r.bool(0.03)) return r.pick(["", "{", "[]", "null", "1", '"x"', text.slice(0, -1), ` ${text}`]);
  return text;
}
