// The content host of a pair (u.<domain>), still a stand-in for the Worker's content route: it serves the probe's
// card pages with a build's rt inlined at the start of <head>, as the Worker does, under the agent CSP of
// packages/proto (the Worker's own function, with the real origins). The frame is cross-origin and sandboxed, as in
// production. The cards' socket is the fake one of fixtures.ts, so the frame's content token is the fake socket's, and
// the real content route (its token check, R2) is not in this probe: apps/core's route tests cover it.

import type { IncomingMessage, ServerResponse } from "node:http";
import { agentCsp, headStart, HOST } from "../harness/imports.ts";
import type { SeedDoc } from "../fixtures.ts";

/** A card that the content host serves. `rt`: this card's own runtime source instead of the pair's (case 35). */
export type Fixture = {
  rev: string;
  level: "data" | "owner";
  docs: SeedDoc[];
  page(rev: string, file: string): string | null;
  file(path: string): Promise<Buffer | null>;
  rt?: string;
};

export const send = (
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
): void => {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...headers,
  });
  res.end(body);
};

const SANDBOX = { "Content-Security-Policy": "sandbox; default-src 'none'" };

/** The content host's answers: `fixtures` by card id, each page with `rt` (or the card's own). */
export function contentHandler(
  fixtures: ReadonlyMap<string, Fixture>,
  rt: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const csp = agentCsp({ content: `https://${HOST.content}`, shell: `https://${HOST.shell}` }, "link");
  return async (req, res) => {
    const path = new URL(req.url ?? "/", "https://x").pathname;
    const m = /^\/([a-z0-9]{12})\/[^/]+\/(v[0-9]+-[a-z0-9]{8})\/(.+)$/.exec(path);
    const fx = m === null ? undefined : fixtures.get(m[1]!);
    if (m === null || fx === undefined) return send(res, 404, "text/plain", "not found", SANDBOX);
    const file = decodeURIComponent(m[3]!);
    if (/\.html?$/.test(file)) {
      const html = fx.page(m[2]!, file);
      if (html === null) return send(res, 404, "text/plain", "not found", SANDBOX);
      const at = headStart(html);
      const body = `${html.slice(0, at)}<script>${fx.rt ?? rt}</script>${html.slice(at)}`;
      return send(res, 200, "text/html; charset=utf-8", body, {
        "Content-Security-Policy": csp,
        "Access-Control-Allow-Origin": "*",
      });
    }
    const bytes = await fx.file(file);
    if (bytes === null) return send(res, 404, "text/plain", "not found", SANDBOX);
    const type = file.endsWith(".png")
      ? "image/png"
      : file.endsWith(".webp")
        ? "image/webp"
        : "application/octet-stream";
    send(res, 200, type, bytes, { ...SANDBOX, "Access-Control-Allow-Origin": "*" });
  };
}
