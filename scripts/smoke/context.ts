// What every smoke check gets: the origins, the run's deadline, its HTTP and MCP clients, the secrets to redact and
// the state the checks hand on to each other. A check is a name and a function of this context, so a test can run
// one against a fake fetch.

import { expect, need } from "./expect.ts";
import { McpClient, type Http } from "./mcp-client.ts";
import { PROD, type HostKey } from "./profiles.ts";
import { Sock } from "./socket.ts";

/** Where the run sends its requests: the production origins, or local ones (wrangler dev). */
export type Origins = { shell: string; content: string; mcp: string };

/** What a check hands on to the checks after it. */
type State = {
  id?: string;
  rev?: string;
  linkUrl?: string;
  linkToken?: string;
  linkId?: string;
  a?: Sock;
  b?: Sock;
  ct?: string;
  newRev?: string;
  newCt?: string;
  uploadId?: string;
  uploadUrl?: string;
  /** The agent upload of GPS_JPEG: its id, and the URL to PUT it to. */
  photoUpload?: string;
  photoTarget?: string;
  /** Size and sha256 of the stored (cleaned) photo, from the PUT reply. */
  photoStored?: { size: number; sha256: string };
  /** The stored photo as u.kartka served it in version 1. */
  photoBytes?: Uint8Array;
  /** The proxy URL that pics.html shows for OUTSIDE_IMAGE. */
  imageUrl?: string;
  /** Links between cards (4.11): the target, a reachable page that nothing links to, and the linking source. */
  followTarget?: string;
  followOther?: string;
  followSource?: string;
  /** The token of the source's share link: the root of the follow URL. */
  followRoot?: string;
  /** The share panel's list of the run's card, as the owner checks first read it. */
  ownerList?: { working: number; ids: string[] };
};

export type Ctx = {
  readonly cfg: Origins;
  /** The deadline of one request or socket wait, in ms. */
  readonly timeout: number;
  /** The Access token's headers, as /mcp and /open/* take them. */
  readonly auth: Readonly<Record<string, string>>;
  /** Tokens to redact: a check adds each one before anything can print it. */
  readonly secrets: Set<string>;
  readonly mcp: McpClient;
  readonly state: State;
  /** Every request: a deadline, and redirects reported rather than followed (an Access login page is not a 200). */
  http: Http;
  /** A URL from a server reply, moved to the overridden origin of its host (local dev); unchanged otherwise. */
  rebase(url: string): string;
  /** The token of a person's link `<shell>/<id>/<token>/`, after checking that shape; the token joins the secrets. */
  shareToken(id: string, url: string): string;
  /**
   * The link as the server writes it in the agents line and the text view: always the production shell origin, from
   * the configured hosts, even when --shell points elsewhere.
   */
  shareUrl(): string;
  wsUrl(id: string): string;
  /** The frame URL as the shell builds it (apps/shell/src/client/shell.ts): <content>/<id>/<ct>/<rev>/index.html. */
  frameUrl(id: string, ct: string, rev: string): string;
  /** A socket on the card with a root token, the run's deadline on every wait. */
  openSocket(id: string, token: string): Promise<Sock>;
};

export type Check = { readonly name: string; readonly run: (c: Ctx) => Promise<string> };

export function defineCheck(name: string, run: (c: Ctx) => Promise<string>): Check {
  return { name, run };
}

export function makeCtx(o: {
  cfg: Origins;
  timeout: number;
  accessToken: string;
  secrets: Set<string>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}): Ctx {
  const { cfg, timeout, secrets } = o;
  const fetchFn = o.fetch ?? fetch;
  const auth: Record<string, string> = { "cf-access-token": o.accessToken };
  // No Access edge in local dev: the Worker reads the assertion header that Access would otherwise add.
  if (cfg.mcp !== PROD.shell) auth["Cf-Access-Jwt-Assertion"] = o.accessToken;
  const http: Http = (url, init = {}) =>
    fetchFn(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(timeout) });
  const state: State = {};
  const wsUrl = (id: string): string => `${cfg.shell.replace(/^http/, "ws")}/ws/${id}`;
  return {
    cfg,
    timeout,
    auth,
    secrets,
    mcp: new McpClient(http, cfg.mcp, auth),
    state,
    http,
    rebase(url) {
      const u = new URL(url);
      for (const k of Object.keys(PROD) as HostKey[]) {
        if (u.origin === PROD[k] && cfg[k] !== PROD[k]) return `${cfg[k]}${u.pathname}${u.search}`;
      }
      return url;
    },
    shareToken(id, url) {
      const u = new URL(url);
      const segs = u.pathname.split("/");
      // `/<id>/<token>/` splits into ["", id, token, ""].
      expect(segs.length === 4 && segs[0] === "" && segs[3] === "", "url is not /<id>/<token>/");
      const token = segs[2] ?? "";
      secrets.add(token);
      expect(u.origin === PROD.shell, `url origin is ${u.origin}, want ${PROD.shell}`);
      expect(segs[1] === id, "url names another artifact");
      expect(token.length > 0, "url has no token");
      return token;
    },
    shareUrl() {
      return `${PROD.shell}/${need(state.id, "artifact id")}/${need(state.linkToken, "link token")}/`;
    },
    wsUrl,
    frameUrl: (id, ct, rev) => `${cfg.content}/${id}/${ct}/${rev}/index.html`,
    openSocket: (id, token) => Sock.open(wsUrl(id), token, timeout),
  };
}

/** The link with another MAC tail: a forged token of the same shape (never the real one by chance). */
export function forgedLink(url: string): { id: string; token: string; url: string } {
  const u = new URL(url);
  const [, id = "", token = ""] = u.pathname.split("/");
  const forged = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
  return { id, token: forged, url: `${u.origin}/${id}/${forged}/` };
}
