// The edge of one pair: what Cloudflare does in front of the Worker, and nothing more. The browser context of the pair
// (cdp.ts Browser.context) sends every request through this pair's proxy; the proxy takes CONNECT only for the
// example config's two hosts and one other site, and ends each tunnel in this TLS front (servers/tls.ts). Then:
// - the shell host goes to the real Worker (servers/worker.ts) with its own Host and `X-Forwarded-Proto: https`, so the
//   Worker sees the deployed URL; on its Access paths (`/open/*`, `/mcp`) the front adds the assertion that Access adds
//   for the signed-in owner (servers/access.ts). Origin, Sec-Fetch-*, Referer and the body go through as the browser
//   sent them; the answer comes back as the Worker gave it;
// - the content host goes to the pair's content stand-in (servers/content.ts);
// - the other site serves one page with no CSP (case 27 asks the owner address from there).
// The front keeps a log of the requests the cases look at (the token and link requests, the chrome's and the share
// panel's files), and can hold the locale files back. It never changes a request's meaning.

import {
  request as httpRequest,
  createServer as createHttp,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttps } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { HOST } from "../harness/imports.ts";
import type { Access } from "./access.ts";
import { send } from "./content.ts";
import type { Cert } from "./tls.ts";

/** A site of its own (not the config's domain), for a request from another site. */
export const OTHER_HOST = "elsewhere.example.net";
/** The hosts the probe's certificate names. */
export const CERT_HOSTS = [HOST.shell, HOST.content, OTHER_HOST] as const;

export type TokenAsked = { url: string; site: string; answered: number };
export type LinksAsked = {
  method: string;
  origin: string | null;
  site: string | null;
  referer: string | null;
  answered: number;
  /** The POST's JSON body, as the browser sent it (null for a GET, or a body that is no JSON object). */
  body: Record<string, unknown> | null;
  retryAfter: string | null;
};
export type EdgeLog = {
  /** The owner's token requests (`Kartka-Request: owner-token`, decision 118). */
  mints: TokenAsked[];
  /** The share panel's link requests (`Kartka-Request: links`, decision 120). */
  links: LinksAsked[];
  /** The chrome's locale files (ARCHITECTURE 9.15). */
  locales: { path: string; status: number }[];
  /** The share panel's module, stylesheet and words (ARCHITECTURE 9.16 items 2 and 3). */
  share: string[];
};

const ACCESS_PATH = /^\/(?:mcp(?:[/?]|$)|open\/)/;
const LOCALE_PATH = /^\/l-[a-z]{2}\.[0-9a-f]{8}\.json$/;
const SHARE_PATH = /^\/(?:share\.[0-9a-f]{8}\.(?:js|css)|s-[a-z]{2}\.[0-9a-f]{8}\.json)$/;

const header = (req: IncomingMessage, name: string): string | null => {
  const v = req.headers[name];
  return typeof v === "string" ? v : null;
};

type EdgeOptions = {
  cert: Cert;
  access: Access;
  /** The member whom Access lets through. */
  owner: string;
  /** The Worker's current address (a reset gives a new one). */
  worker: () => URL;
  content: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

export class Edge {
  readonly log: EdgeLog = { mints: [], links: [], locales: [], share: [] };
  /** How long the front holds a locale file back. */
  localeDelayMs = 0;
  /**
   * Whom Access lets through on the token requests: the owner, or (case 27's "Session ended") someone with a session
   * who is no member of the card, as when the session changed after the page loaded.
   */
  tokenAs: string;
  /** CONNECTs the proxy refused (a host that is not the probe's). */
  readonly refused: string[] = [];
  /** `http://127.0.0.1:<port>`: the proxy of this pair's browser context. */
  proxy = "";
  private readonly proxyServer = createHttp((_req, res) => send(res, 405, "text/plain", "CONNECT only"));
  private readonly sockets = new Set<Socket>();
  private readonly o: EdgeOptions;

  private constructor(o: EdgeOptions) {
    this.o = o;
    this.tokenAs = o.owner;
  }

  static async start(o: EdgeOptions): Promise<Edge> {
    const edge = new Edge(o);
    await edge.listen();
    return edge;
  }

  private async listen(): Promise<void> {
    const front = createHttps(
      { key: this.o.cert.key, cert: this.o.cert.cert, ALPNProtocols: ["http/1.1"] },
      (req, res) => {
        this.answer(req, res).catch((e: unknown) => {
          if (!res.headersSent) send(res, 502, "text/plain", `the probe's edge: ${String(e)}`);
          else res.destroy();
        });
      },
    );
    this.proxyServer.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      const [host, port] = (req.url ?? "").split(":");
      if (!(CERT_HOSTS as readonly string[]).includes(host ?? "") || port !== "443") {
        this.refused.push(req.url ?? "");
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) socket.unshift(head);
      front.emit("connection", socket);
    });
    await new Promise<void>((resolve) => this.proxyServer.listen(0, "127.0.0.1", resolve));
    this.proxy = `http://127.0.0.1:${(this.proxyServer.address() as AddressInfo).port}`;
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = header(req, "host");
    if (host === HOST.content) return this.o.content(req, res);
    if (host === OTHER_HOST) {
      if (new URL(req.url ?? "/", "https://x").pathname === "/cross.html")
        return send(res, 200, "text/html; charset=utf-8", "<!doctype html><title>Another site</title>");
      return send(res, 404, "text/plain", "not found");
    }
    if (host !== HOST.shell) return send(res, 421, "text/plain", "misdirected");
    return this.toWorker(req, res);
  }

  private async toWorker(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? "/";
    const pathname = new URL(path, "https://x").pathname;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const ask = header(req, "kartka-request");
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers))
      if (v !== undefined && k !== "cf-access-jwt-assertion") headers[k] = v;
    headers["host"] = HOST.shell;
    headers["x-forwarded-proto"] = "https";
    if (ACCESS_PATH.test(pathname))
      headers["cf-access-jwt-assertion"] = this.o.access.assertion(ask === "owner-token" ? this.tokenAs : this.o.owner);
    if (LOCALE_PATH.test(pathname) && this.localeDelayMs > 0)
      await new Promise((r) => setTimeout(r, this.localeDelayMs));
    const up = await this.forward(req.method ?? "GET", path, headers, body);
    const status = up.statusCode ?? 502;
    if (ask === "owner-token")
      this.log.mints.push({ url: path, site: header(req, "sec-fetch-site") ?? "", answered: status });
    else if (ask === "links") {
      let parsed: unknown = null;
      try {
        parsed = req.method === "POST" ? JSON.parse(body.toString("utf8")) : null;
      } catch {
        // Not JSON: the Worker refused it; the log keeps null.
      }
      this.log.links.push({
        method: req.method ?? "",
        origin: header(req, "origin"),
        site: header(req, "sec-fetch-site"),
        referer: header(req, "referer"),
        answered: status,
        body:
          parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null,
        retryAfter: typeof up.headers["retry-after"] === "string" ? up.headers["retry-after"] : null,
      });
    } else if (LOCALE_PATH.test(pathname)) this.log.locales.push({ path: pathname, status });
    else if (SHARE_PATH.test(pathname)) this.log.share.push(pathname);
    res.writeHead(status, up.headers);
    up.pipe(res);
  }

  private forward(
    method: string,
    path: string,
    headers: Record<string, string | string[]>,
    body: Buffer,
  ): Promise<IncomingMessage> {
    const url = this.o.worker();
    return new Promise<IncomingMessage>((resolve, reject) => {
      const r = httpRequest({ host: url.hostname, port: url.port, method, path, headers }, resolve);
      r.on("error", reject);
      r.end(body);
    });
  }

  /**
   * A GET of the probe itself to the Worker, as one from the owner's browser would come through this edge (Access's
   * assertion for the owner, the shell's own headers): for a case that needs the Worker in a state a page reaches
   * only by many requests. Not logged.
   */
  async get(path: string, headers: Record<string, string>): Promise<{ status: number; retryAfter: string | null }> {
    const up = await this.forward(
      "GET",
      path,
      {
        ...headers,
        host: HOST.shell,
        "x-forwarded-proto": "https",
        "cf-access-jwt-assertion": this.o.access.assertion(this.o.owner),
      },
      Buffer.alloc(0),
    );
    up.resume();
    return {
      status: up.statusCode ?? 502,
      retryAfter: typeof up.headers["retry-after"] === "string" ? up.headers["retry-after"] : null,
    };
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.proxyServer.closeAllConnections();
    await new Promise((r) => this.proxyServer.close(r));
  }
}
