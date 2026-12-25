// The answers of the route kit: a JSON or a plain-text body with its status. The header profile goes on after
// (edge/headers.ts), so one answer serves every route that shows it.

import { QUOTAS } from "../contracts/quotas.ts";

export function text(status: number, body: string, head = false): Response {
  return new Response(head ? null : body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export function json(status: number, body: unknown, head = false): Response {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  return new Response(head ? null : JSON.stringify(body), { status, headers });
}

/** The 503 of a large upload when the hold budget has no room within HOLD_WAIT_MS (edge/hold.ts): try again soon. */
export function busy(reason: string): Response {
  const res = json(503, { error: "unavailable", reason });
  res.headers.set("Retry-After", String(QUOTAS.hold.retryAfterS));
  return res;
}
