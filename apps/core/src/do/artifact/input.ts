// What every RPC group of ArtifactDO shares at its door: the refusal it returns, and the one text check of a title, a
// person and a file's name and type. Each group parses its own input with these, at the point its order rules set
// (the caller is checked first wherever a refusal must not tell a stranger more).

import { CONTROL_RE } from "../../contracts/artifact-rpc.ts";
import type { Err } from "../../contracts/fault.ts";

export function err<E extends string>(error: E): Err<E> {
  return { ok: false, error };
}

/** Non-blank text of at most `max` UTF-16 units, without a control character. */
export function isText(v: unknown, max: number): v is string {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max && !CONTROL_RE.test(v);
}
