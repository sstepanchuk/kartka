// Shared test support (CODEMAP 8): DO and R2 spies. `spyEnv` wraps a Worker env so a handler called with it
// (handleContent, the default export's fetch, ...) records what it asks of each binding, in call
// order, and passes everything through to the real binding:
// - ARTIFACT, SPACE: `idFromName`, `idFromString`, `get`, and every method called on a stub (one entry per DO request).
// - BUCKET: get, head, put, list, delete and the multipart calls, with their key or prefix.
// - LINK_RATE: each `limit` key (one entry per slot asked); keys in `full` are refused without asking the real one.
// - ASSETS: each `fetch` path (only the shell page module may ask ASSETS).
// What a DO does with its own env (its R2 deletes, its Space calls) runs inside the DO and is not seen here.
// Concurrent calls (Promise.all) log in the order they start, which may differ between runs: sort before pinning.

import { env as baseEnv } from "cloudflare:workers";

type SpyBinding = "ARTIFACT" | "SPACE" | "BUCKET" | "LINK_RATE" | "ASSETS";

/** One recorded call. `target`: the DO name, R2 key or prefix, rate key, or asset path. */
type SpyCall = { binding: SpyBinding; op: string; target: string };

type Spied = {
  env: Env;
  calls: SpyCall[];
  /** Rate keys that answer `success: false`. */
  full: Set<string>;
  /** `<binding>.<op> <target>` lines, in call order. */
  lines(): string[];
  /** The DO requests (stub method calls), as `<binding>.<method> <name>`. */
  doRequests(): string[];
  /** The R2 calls, as `<op> <key>`. */
  r2(): string[];
  /** The rate keys asked, in order. */
  slots(): string[];
  clear(): void;
};

const R2_OPS = new Set(["get", "head", "put", "list", "delete", "createMultipartUpload", "resumeMultipartUpload"]);
/** Stub properties that are not DO requests. */
const STUB_PASS = new Set(["id", "name", "then", "constructor", "toString", "toJSON"]);

function bound(target: object, prop: string | symbol): unknown {
  const v = Reflect.get(target, prop, target) as unknown;
  return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
}

function keyOf(op: string, args: unknown[]): string {
  const a = args[0];
  if (op === "list") return `prefix=${(a as { prefix?: string } | undefined)?.prefix ?? ""}`;
  if (Array.isArray(a)) return a.join(",");
  return String(a);
}

export function spyEnv(base: Env = baseEnv, opts: { rate?: "real" | "allow" } = {}): Spied {
  const calls: SpyCall[] = [];
  const full = new Set<string>();
  const log = (binding: SpyBinding, op: string, target: string): void => void calls.push({ binding, op, target });

  const stub = <T extends object>(binding: SpyBinding, s: T, name: string): T =>
    new Proxy(s, {
      get(target, prop) {
        if (typeof prop !== "string" || STUB_PASS.has(prop)) return Reflect.get(target, prop);
        // A DO stub's methods cannot be bound: forward each call instead.
        return (...args: unknown[]) => {
          log(binding, prop, name);
          return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args);
        };
      },
    });

  const namespace = (binding: "ARTIFACT" | "SPACE", ns: DurableObjectNamespace): DurableObjectNamespace => {
    const names = new WeakMap<DurableObjectId, string>();
    return new Proxy(ns, {
      get(target, prop) {
        if (prop === "idFromName") {
          return (name: string) => {
            log(binding, "idFromName", name);
            const id = target.idFromName(name);
            names.set(id, name);
            return id;
          };
        }
        if (prop === "idFromString") {
          return (hex: string) => {
            log(binding, "idFromString", hex);
            const id = target.idFromString(hex);
            names.set(id, hex);
            return id;
          };
        }
        if (prop === "get") {
          return (id: DurableObjectId, o?: DurableObjectNamespaceGetDurableObjectOptions) => {
            const name = names.get(id) ?? id.toString();
            log(binding, "get", name);
            return stub(binding, target.get(id, o), name);
          };
        }
        if (prop === "getByName") {
          return (name: string, o?: DurableObjectNamespaceGetDurableObjectOptions) => {
            log(binding, "get", name);
            return stub(binding, target.getByName(name, o), name);
          };
        }
        return bound(target, prop);
      },
    });
  };

  const bucket = new Proxy(base.BUCKET, {
    get(target, prop) {
      if (typeof prop === "string" && R2_OPS.has(prop)) {
        const fn = Reflect.get(target, prop, target) as (...a: unknown[]) => unknown;
        return (...args: unknown[]) => {
          log("BUCKET", prop, keyOf(prop, args));
          return fn.apply(target, args);
        };
      }
      return bound(target, prop);
    },
  });

  const rate: RateLimit = {
    limit: async (o: RateLimitOptions) => {
      log("LINK_RATE", "limit", o.key);
      if (full.has(o.key)) return { success: false };
      if (opts.rate === "allow") return { success: true };
      return base.LINK_RATE.limit(o);
    },
  };

  const assets = new Proxy(base.ASSETS, {
    get(target, prop) {
      if (prop === "fetch") {
        return (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          log("ASSETS", "fetch", new URL(url).pathname);
          return target.fetch(input, init);
        };
      }
      return bound(target, prop);
    },
  });

  const env: Env = {
    ...base,
    ARTIFACT: namespace("ARTIFACT", base.ARTIFACT as unknown as DurableObjectNamespace) as unknown as Env["ARTIFACT"],
    SPACE: namespace("SPACE", base.SPACE as unknown as DurableObjectNamespace) as unknown as Env["SPACE"],
    BUCKET: bucket,
    LINK_RATE: rate,
    ASSETS: assets,
  };

  const isDoRequest = (c: SpyCall): boolean =>
    (c.binding === "ARTIFACT" || c.binding === "SPACE") &&
    c.op !== "idFromName" &&
    c.op !== "idFromString" &&
    c.op !== "get";
  return {
    env,
    calls,
    full,
    lines: () => calls.map((c) => `${c.binding}.${c.op} ${c.target}`),
    doRequests: () => calls.filter(isDoRequest).map((c) => `${c.binding}.${c.op} ${c.target}`),
    r2: () => calls.filter((c) => c.binding === "BUCKET").map((c) => `${c.op} ${c.target}`),
    slots: () => calls.filter((c) => c.binding === "LINK_RATE").map((c) => c.target),
    clear: () => void calls.splice(0),
  };
}
