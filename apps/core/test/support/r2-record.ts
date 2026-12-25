// An R2 bucket that records its writes (for the MCP and storage goldens, CODEMAP 8): every put with its key, the body's
// size and sha256, the httpMetadata and the customMetadata as the caller passed them (key order kept), and every delete
// with its keys (more than DELETE_SHOWN_MAX keys as their count, the first and last, and the sha256 of all). Reads
// (get, head, list) pass through unrecorded, unless `reads` asks for them; a list shows what it returned. A streamed
// body (an R2 copy through a FixedLengthStream) is passed on untouched and shown as `stream`: reading it would break
// the put.
// Use: wrap `deps.bucket` of an MCP session, or `this.env.BUCKET` of a Durable Object instance (withDoBucket).

import { runInDurableObject } from "cloudflare:test";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function bodyText(v: unknown): Promise<string> {
  if (v === null || v === undefined) return "empty";
  if (v instanceof ReadableStream) return "stream";
  let bytes: Uint8Array;
  if (typeof v === "string") bytes = new TextEncoder().encode(v);
  else if (v instanceof ArrayBuffer) bytes = new Uint8Array(v);
  else if (ArrayBuffer.isView(v)) bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  else if (v instanceof Blob) bytes = new Uint8Array(await v.arrayBuffer());
  else return `(${typeof v})`;
  return `${bytes.byteLength} bytes, sha256 ${await sha256Hex(bytes)}`;
}

const DELETE_SHOWN_MAX = 20;

async function deleteText(keys: string | string[]): Promise<string> {
  if (!Array.isArray(keys) || keys.length <= DELETE_SHOWN_MAX) return `delete ${JSON.stringify(keys)}`;
  const all = await sha256Hex(new TextEncoder().encode(JSON.stringify(keys)));
  return `delete <${keys.length} keys: ${JSON.stringify(keys[0])} … ${JSON.stringify(keys[keys.length - 1])}; sha256 of the JSON array ${all}>`;
}

export type R2Record = {
  bucket: R2Bucket;
  /** The recorded lines since the last take, in call order (bodies are hashed in the background: awaited here). */
  take(): Promise<string[]>;
};

/** `bucket` with its writes recorded (and its reads, with `reads`). */
export function recordR2(bucket: R2Bucket, opts: { reads?: boolean } = {}): R2Record {
  let lines: Promise<string>[] = [];
  const rec = (line: Promise<string> | string): void => {
    lines.push(Promise.resolve(line));
  };
  const wrapped = new Proxy(bucket, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (typeof v !== "function") return v;
      const f = (v as (...a: unknown[]) => unknown).bind(t);
      if (k === "put") {
        return (key: string, value: unknown, o?: R2PutOptions) => {
          const meta = [
            o?.httpMetadata === undefined ? "" : ` httpMetadata ${JSON.stringify(o.httpMetadata)}`,
            o?.customMetadata === undefined ? "" : ` customMetadata ${JSON.stringify(o.customMetadata)}`,
          ];
          const other =
            o === undefined ? [] : Object.keys(o).filter((x) => x !== "httpMetadata" && x !== "customMetadata");
          rec(
            bodyText(value).then(
              (b) => `put ${key} (${b})${meta.join("")}${other.length > 0 ? ` +${other.join(",")}` : ""}`,
            ),
          );
          return f(key, value, o);
        };
      }
      if (k === "delete") {
        return (keys: string | string[]) => {
          rec(deleteText(keys));
          return f(keys);
        };
      }
      if (opts.reads === true && k === "list") {
        return (o?: R2ListOptions) => {
          const p = f(o) as Promise<R2Objects>;
          rec(
            p.then(
              (r) =>
                `list ${JSON.stringify(o ?? {})} -> ${r.objects.length} objects${r.truncated ? " (truncated)" : ""}`,
              (e: unknown) => `list ${JSON.stringify(o ?? {})} -> throws ${String(e)}`,
            ),
          );
          return p;
        };
      }
      if (opts.reads === true && (k === "get" || k === "head")) {
        return (a: unknown, o?: unknown) => {
          rec(`${String(k)} ${typeof a === "string" ? a : JSON.stringify(a ?? {})}`);
          return f(a, o);
        };
      }
      return f;
    },
  });
  return {
    bucket: wrapped,
    take: () => {
      const out = lines;
      lines = [];
      return Promise.all(out);
    },
  };
}

/**
 * Records the R2 calls a Durable Object makes from now on, by swapping `env.BUCKET` on its live instance (the base
 * class's env, the one the runtime gave the constructor). An eviction makes a new instance: call it again after one.
 */
export async function withDoBucket(stub: DurableObjectStub, record: (bucket: R2Bucket) => R2Bucket): Promise<void> {
  await runInDurableObject(stub, (instance: unknown) => {
    const i = instance as { env: Env };
    i.env = { ...i.env, BUCKET: record(i.env.BUCKET) };
  });
}
