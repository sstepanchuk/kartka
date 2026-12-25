// KartkaError for pages: every rejection and every onSnapshot error is one of these (page-api.ts).

import type { BridgeDoc } from "@kartka/proto/bridge";
import { ERROR_CODES, type ErrorCode } from "@kartka/proto/data";
import { isDocPath } from "@kartka/proto/paths";
import { isPlainObject } from "@kartka/proto/json";
import type * as Page from "@kartka/proto/page-api";
import { docSnapshot } from "./snap.ts";

export class KartkaError extends Error implements Page.KartkaError {
  readonly code: ErrorCode;
  readonly current?: Page.DocumentSnapshot;

  constructor(code: ErrorCode, message?: string, current?: Page.DocumentSnapshot) {
    super(message || code);
    this.name = "KartkaError";
    this.code = code;
    if (current !== undefined) this.current = current;
  }
}

/** A promise that rejects with `new KartkaError(code, message)`. */
export function rejectWith(code: ErrorCode, message?: string): Promise<never> {
  return Promise.reject(new KartkaError(code, message));
}

const CODES: ReadonlySet<unknown> = new Set(ERROR_CODES);

export function isErrorCode(v: unknown): v is ErrorCode {
  return CODES.has(v);
}

/** A JSON-RPC error from the shell. Standard JSON-RPC codes mean a bug in rt or the shell: `invalid`. */
export function fromRpcError(e: unknown): KartkaError {
  const err = isPlainObject(e) ? e : {};
  const data = isPlainObject(err["data"]) ? err["data"] : {};
  const code = isErrorCode(data["code"]) ? data["code"] : "invalid";
  const message = typeof err["message"] === "string" ? err["message"] : code;
  const path = data["path"];
  const cur = data["current"];
  let current: Page.DocumentSnapshot | undefined;
  if (code === "conflict" && isDocPath(path) && (cur === null || isPlainObject(cur))) {
    current = docSnapshot(path, (cur as BridgeDoc | null) ?? undefined, { fromCache: false, hasPendingWrites: false });
  }
  return new KartkaError(code, message, current);
}
