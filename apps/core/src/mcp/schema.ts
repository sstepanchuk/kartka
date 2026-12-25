// The input schemas of the tools (ARCHITECTURE 7.1): lean(), which every row's schema goes through for tools/list,
// and the atoms more than one tool takes. Payloads the proto guards check (ops, where, data) stay loose in the rows,
// so a bad one gets the same `invalid` / `too_large` answer as on every other surface.

import { PATH_MAX_LENGTH } from "@kartka/proto/data";
import * as z from "zod";
import { ASSET_PATH_MAX } from "@kartka/proto/files";
import { CURSOR_MAX } from "./page.ts";

/**
 * What the SDK sees of a row's zod object schema: a leaner JSON Schema for tools/list (sent with every chat), with no
 * `$schema`, no integer bounds that are only the safe-integer range, no string length bounds, no `propertyNames:
 * {type: "string"}` and no empty `additionalProperties: {}` (the model never needs them); and a `validate` that lets
 * every value through, so the SDK's plain-text refusal (with every issue, and no cap) never answers: run() parses the
 * arguments with the row's own schema, which still enforces every bound, and answers the first issue as `invalid`
 * (item B8). The JSON Schema is built once per isolate (7.1): the server is built per request, and the SDK converts
 * the schema for each tools/list and each 2026-07-28 tools/call. Frozen, because every request shares it.
 */
export function lean<T extends z.ZodObject>(schema: T): T {
  const std = schema["~standard"];
  const built = new Map<string, Record<string, unknown>>();
  const once = (key: string, make: () => unknown): Record<string, unknown> => {
    let out = built.get(key);
    if (out === undefined) {
      out = deepFreeze(make()) as Record<string, unknown>;
      built.set(key, out);
    }
    return out;
  };
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (typeof node !== "object" || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema" || k === "minLength" || k === "maxLength") continue;
      if ((k === "minimum" && v === Number.MIN_SAFE_INTEGER) || (k === "maximum" && v === Number.MAX_SAFE_INTEGER))
        continue;
      // What every JSON object key is, and "any value": they say nothing (7.1).
      if (k === "propertyNames" && JSON.stringify(v) === '{"type":"string"}') continue;
      if (k === "additionalProperties" && JSON.stringify(v) === "{}") continue;
      out[k] = strip(v);
    }
    return out;
  };
  const json = std.jsonSchema;
  const wrapped = {
    "~standard": {
      ...std,
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: (o: Parameters<typeof json.input>[0]) => once(`input:${o.target}`, () => strip(json.input(o))),
        output: (o: Parameters<typeof json.output>[0]) => once(`output:${o.target}`, () => strip(json.output(o))),
      },
    },
  };
  return wrapped as unknown as T;
}

function deepFreeze(node: unknown): unknown {
  if (typeof node === "object" && node !== null && !Object.isFrozen(node)) {
    for (const v of Object.values(node)) deepFreeze(v);
    Object.freeze(node);
  }
  return node;
}

// The server instructions define ref and cursor in full; these hints stay because a client can drop them (7.1).
export const ref = z.string().min(1).max(2048).describe("id, open_url or share link");
export const cursor = z.string().max(CURSOR_MAX).optional().describe("From the previous result.");
// Paths are bounded here so an error that names one stays under the error cap (lean() keeps the bound out of tools/list).
export const assetPath = z.string().max(ASSET_PATH_MAX);
export const docPath = z.string().max(PATH_MAX_LENGTH);
export const offset = z.number().int().optional().describe("Characters to skip; next_offset of the previous result.");
export const limit = z.number().int().optional().describe("At most this many characters.");
