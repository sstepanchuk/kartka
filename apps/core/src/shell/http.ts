// Response helpers for the shell host's code routes. `_headers` does not apply to Worker responses (3.2), so every
// response the Worker builds gets these headers here; a 101 is the DO's and passes through untouched.

export const CODE_HEADERS: Readonly<Record<string, string>> = {
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
  "X-Content-Type-Options": "nosniff",
};

export function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export function json(status: number, body: unknown, head = false): Response {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  return new Response(head ? null : JSON.stringify(body), { status, headers });
}

export function withHeaders(res: Response, extra: Readonly<Record<string, string>> = {}): Response {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...CODE_HEADERS, ...extra })) out.headers.set(k, v);
  return out;
}

/** `request.cf.country` without depending on which cf shape the types pick. */
export function countryOf(request: Request): string | null {
  const cf = request.cf as { country?: unknown } | undefined;
  return typeof cf?.country === "string" && cf.country !== "" ? cf.country : null;
}

/**
 * `/api` answers the chat viewer, which runs on another origin (ARCHITECTURE 8, 9.7). Safe with `*`: the upload
 * carries an explicit bearer token, `kartka` sets no cookies (10.2 rule 4), and no answer allows credentials.
 */
export const API_CORS: Readonly<Record<string, string>> = { "Access-Control-Allow-Origin": "*" };

/** The preflight that `Authorization` and `X-File-Name` cause. */
export const API_PREFLIGHT: Readonly<Record<string, string>> = {
  ...API_CORS,
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers": "authorization, content-type, x-file-name",
  "Access-Control-Max-Age": "600",
};
