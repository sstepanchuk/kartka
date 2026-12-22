// The view session provider (ARCHITECTURE 4.7, 9.7 steps 3 and 9). The Shell reads it before every connect and
// every upload. It hands out the held session while at least VIEW_REFRESH_MARGIN_MS is left, else asks `viewer_open`,
// one call at a time. The session stays in memory only: not in storage, not in the bridge, not in a URL.

import { VIEW_TTL_S } from "@kartka/core/tokens";
import { isPlainObject } from "@kartka/proto/guards";
import type { ArtifactId } from "@kartka/proto/ids";
import { parseViewerOpenResult, VIEW_REFRESH_MARGIN_MS, type ViewerOpenResult } from "@kartka/proto/viewer";
import { resultText } from "./host.ts";

/**
 * The `viewer_open` refusals that end the card: the answer will not change by asking again. Any other tool error
 * (`internal` above all, or a host's own error result) is one failed attempt, as a transport error is (9.7 step 9).
 */
export const FINAL_CODES: readonly string[] = ["not_found", "revoked", "expired", "trashed", "forbidden", "invalid"];

/**
 * A `viewer_open` answer: a session; a final refusal (a code of FINAL_CODES, or "unreadable"); or an error worth
 * another try.
 */
export type ViewerOpenOutcome =
  | { ok: true; result: ViewerOpenResult }
  | { ok: false; code: string; final: boolean };

/**
 * Reads the CallToolResult of `viewer_open`. A tool error carries `{"error": code}` (mcp/result.ts). A text that is
 * not a session for this very artifact is unreadable: our own server answered with another contract, so it is final.
 */
export function readViewerOpen(raw: unknown, id: ArtifactId): ViewerOpenOutcome {
  const text = resultText(raw);
  if (!isPlainObject(raw) || raw["isError"] === true) {
    let code = "internal";
    try {
      const body: unknown = JSON.parse(text);
      if (isPlainObject(body) && typeof body["error"] === "string") code = body["error"];
    } catch {
      // Not our error shape: the host's own error result, worth another try.
    }
    return { ok: false, code, final: FINAL_CODES.includes(code) };
  }
  const result = parseViewerOpenResult(text);
  return result === null || result.id !== id ? { ok: false, code: "unreadable", final: true } : { ok: true, result };
}

export type SessionEvents = {
  /** A new session came; its title and open_url are the card's from now on. */
  opened(result: ViewerOpenResult): void;
  /** A final refusal or an unreadable answer: no more tries. */
  final(code: string): void;
  /** Failed calls in a row: a JSON-RPC error from the host, no answer in time, or a tool error worth a retry. */
  failed(inARow: number): void;
};

/** Thrown to the Shell when no session can be had now; it counts as one failed attempt. */
export class NoSession extends Error {
  constructor() {
    super("no view session");
    this.name = "NoSession";
  }
}

type Held = { session: string; deadline: number };

export class ViewSession {
  private held: Held | null = null;
  private inflight: Promise<string> | null = null;
  private failures = 0;
  private ended = false;
  private readonly id: ArtifactId;
  private readonly call: () => Promise<unknown>;
  private readonly now: () => number;
  private readonly on: SessionEvents;

  /** `call` sends `tools/call viewer_open` and resolves with its CallToolResult (rejects on transport errors). */
  constructor(id: ArtifactId, call: () => Promise<unknown>, now: () => number, on: SessionEvents) {
    this.id = id;
    this.call = call;
    this.now = now;
    this.on = on;
  }

  get(): Promise<string> {
    if (this.ended) return Promise.reject(new NoSession());
    const held = this.held;
    if (held !== null && held.deadline - this.now() >= VIEW_REFRESH_MARGIN_MS) return Promise.resolve(held.session);
    this.inflight ??= this.open().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * The held session was refused (a 401 on upload) or a connect with it closed before `welcome`: the next attempt
   * asks `viewer_open` again rather than offer it once more (a key change, a clock far off).
   */
  forget(): void {
    this.held = null;
  }

  private async open(): Promise<string> {
    // Before the call: the session cannot be older than this, whatever the device clock says of the server's.
    const asked = this.now();
    let raw: unknown;
    try {
      raw = await this.call();
    } catch {
      return this.attemptFailed();
    }
    const outcome = readViewerOpen(raw, this.id);
    if (!outcome.ok) {
      this.held = null;
      if (!outcome.final) return this.attemptFailed();
      this.ended = true;
      this.on.final(outcome.code);
      throw new NoSession();
    }
    this.failures = 0;
    const r = outcome.result;
    // `exp` is server time. A device clock behind the server's would keep a dead session past `exp`, so the
    // deadline is also at most the lifetime from our own clock (the smaller one is always safe).
    this.held = { session: r.session, deadline: Math.min(r.exp, asked + VIEW_TTL_S * 1000) };
    this.on.opened(r);
    return r.session;
  }

  private attemptFailed(): never {
    this.failures++;
    this.on.failed(this.failures);
    throw new NoSession();
  }
}
