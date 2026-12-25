// The owner route `/open/<id>[?via=<A>]` on the shell host, behind Access like /mcp
// (ARCHITECTURE 4.4, 8, 9.14; decisions 118, 120). The owner's address holds no token. The Worker maps it to the
// member each time it loads:
// - A navigation gets the shell page itself: 200, `no-store`, no agents line, and no token in its bytes, so a saved
//   page, a web archive or a shared copy carries none. GET never changes state: /open mints a short owner token and
//   stores nothing.
// - The shell then asks the same URL for its token with `Kartka-Request: owner-token` (proto share.ts
//   KARTKA_REQUEST_HEADER), from its own origin only. The answer is JSON, `no-store`, with no CORS header. The token
//   lives in the page's memory only.
// - The share panel asks the same URL with `Kartka-Request: links` (GET: the list; POST: a create, a revoke or an
//   extend), and with `Kartka-Request: opens` (GET: how often each link opened the card, item B26). Only Access authenticates it (the member's session cookie, or the member's Access OAuth token, which
//   reaches what the MCP link tools reach, and the extend: no new power, as `link_create` makes a link with any end;
//   decision 122), never an owner token, so a leaked owner token reads no link URL and makes, revokes or extends no
//   link (decision 120). The DO's link methods refuse an owner token too.

import type { ArtifactId } from "@kartka/proto/ids";
import { ownerShell } from "../people/page-rewrite.ts";
import { type MemberCaller } from "../../contracts/artifact-rpc.ts";
import {
  LINKS_REQUEST_VALUE,
  KARTKA_REQUEST_HEADER,
  OPENS_REQUEST_VALUE,
  OWNER_TOKEN_VALUE,
} from "@kartka/proto/share";
import { openUrl, parseOwnerAddress } from "@kartka/site/address";
import type { OwnerDeps } from "../../deps.ts";
import { OWNER, OWNER_JSON } from "../../edge/headers.ts";
import { nowSec } from "../../lib/time.ts";
import { mintOwnerToken } from "../../tokens/mac.ts";
import { FOLLOW_SEP } from "@kartka/proto/address";
import { ORIGIN } from "@kartka/site/hosts";
import { linksAnswer, opensAnswer } from "./links-api.ts";

/** The answers of one URL differ by this request header. */
const VARY = KARTKA_REQUEST_HEADER;

/**
 * What a request on the owner address asks, by its `Kartka-Request`: the page (no header), its token, its links, the
 * links' open count.
 */
type Ask = "page" | "token" | "links" | "opens";

const READ: ReadonlySet<string> = new Set(["GET", "HEAD"]);
/** The methods each ask takes; any other is the plain 404, as every refusal of /open. */
const METHODS: { readonly [A in Ask]: ReadonlySet<string> } = {
  page: READ,
  token: READ,
  links: new Set(["GET", "POST"]),
  opens: new Set(["GET"]),
};

function askOf(header: string | null): Ask | null {
  if (header === null) return "page";
  if (header === OWNER_TOKEN_VALUE) return "token";
  if (header === OPENS_REQUEST_VALUE) return "opens";
  return header === LINKS_REQUEST_VALUE ? "links" : null;
}

export function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { ...OWNER, "Content-Type": "text/plain" } });
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { ...OWNER, Location: location, Vary: VARY } });
}

/**
 * `/open/<id>[?via=<A>]` for the member Access verified (edge/access-gate.ts): the address, the ask and its method,
 * then one answer per ask. Every refusal is the plain 404, which does not reveal that either card exists. The root
 * card is A with `via`, else `id`; only a member (author or editor) of the root passes, with one DO request.
 */
export async function serveOpen(request: Request, me: MemberCaller, deps: OwnerDeps): Promise<Response> {
  const url = new URL(request.url);
  const addr = parseOwnerAddress(url.pathname, url.search);
  const ask = askOf(request.headers.get(KARTKA_REQUEST_HEADER));
  if (addr === null || ask === null || !METHODS[ask].has(request.method)) return notFound();
  switch (ask) {
    case "page":
      return pageAnswer(request, addr, me, deps);
    case "token":
      return fromShellPage(request, false) ? tokenAnswer(request, addr, me, deps) : notFound();
    case "links":
      // The panel's request is about the card in the path only: no `via`. Its POST must carry the shell's Origin.
      if (addr.via !== undefined || !fromShellPage(request, request.method === "POST")) return notFound();
      return (await linksAnswer(request, addr.id, me, deps)) ?? notFound();
    case "opens":
      // As the list GET: the card in the path only, from the shell's own page.
      if (addr.via !== undefined || !fromShellPage(request, false)) return notFound();
      return (await opensAnswer(addr.id, me, deps)) ?? notFound();
  }
}

/**
 * A navigation: the shell page for a member of the root. One exception (decision 118, Q5 a): with `via`, a member of
 * `id` who is not a member of A is sent to their own `/open/<id>` (a second DO request, only on this path). The
 * browser keeps the fragment over the redirect.
 */
async function pageAnswer(request: Request, addr: OwnerAddress, me: MemberCaller, deps: OwnerDeps): Promise<Response> {
  const member = await deps.artifact(addr.via ?? addr.id).getMemberByEmail(me.email);
  if (!member) {
    if (addr.via !== undefined && (await deps.artifact(addr.id).getMemberByEmail(me.email)))
      return redirect(openUrl(addr.id));
    return notFound();
  }
  const res = ownerShell(await deps.shellPage(request));
  res.headers.set("Vary", VARY);
  return res;
}

/**
 * The shell's token request: a 12-hour owner token of the root's member, or `<A>~<owner token of A>` with `via`
 * (4.11 item 4). Only the shell host's own pages may ask (fromShellPage): anything else, a page of u.<domain>
 * included (same site, another origin), gets 404. No CORS header, so no other origin can read it.
 */
async function tokenAnswer(request: Request, addr: OwnerAddress, me: MemberCaller, deps: OwnerDeps): Promise<Response> {
  const root = addr.via ?? addr.id;
  const member = await deps.artifact(root).getMemberByEmail(me.email);
  if (!member) return notFound();
  const { token } = await mintOwnerToken(deps.keys.link, root, member.mid, nowSec(deps.now()));
  const body = JSON.stringify({ token: addr.via === undefined ? token : `${addr.via}${FOLLOW_SEP}${token}` });
  return new Response(request.method === "HEAD" ? null : body, { status: 200, headers: OWNER_JSON });
}

type OwnerAddress = { readonly id: ArtifactId; readonly via?: ArtifactId };

/**
 * Whether the shell's own page sent the request. It guards browsers only; Access is the credential (the session
 * cookie, or an Access OAuth token, which a program outside a browser sends with any headers it likes). It does not
 * depend on Access's CORS settings: with a preflight answered or bypassed, this check still refuses another origin.
 * - `Sec-Fetch-Site`, when present, must be `same-origin`. Safari before 16.4 sends none (the shell's floor is
 *   Safari 15). The custom header alone already keeps other origins out: a cross-origin page cannot send it without
 *   a CORS preflight, which the Worker never answers (nor Access while its application has no CORS settings).
 * - Without `write`: `Origin` absent (a same-origin GET sends none) or the shell's.
 * - With `write` (the panel's POST): `Origin` must be the shell's. The cookie alone authenticates the write, so a
 *   request with no `Origin`, or `Origin: null`, is refused. The shell's page has `Referrer-Policy: no-referrer`, so
 *   the panel's fetch sets `referrerPolicy: "strict-origin"` (apps/shell/src/share/links.ts linksInit): by the Fetch
 *   standard ("append a request Origin header") a request in another mode than `cors` would send `Origin: null`
 *   under no-referrer. Chrome 156 sends the real Origin either way (the nav probe, case 33; docs/DEV.md 2).
 */
function fromShellPage(request: Request, write: boolean): boolean {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site !== null && site !== "same-origin") return false;
  const origin = request.headers.get("Origin");
  return write ? origin === ORIGIN.shell : origin === null || origin === ORIGIN.shell;
}
