// The owner routes on the shell host, behind Access like /mcp (core routes/owner/, decisions 118, 120 and 128): the
// sign-in entry /open/<id> and its redirect to the card address, the shell's token request and the share panel's links requests (read, then write on the run's own
// card: a link made, extended by a day and revoked). Every request carries the Access token as /mcp does. The shell's
// own page is what these routes answer to, so each request says what that page's would: `Sec-Fetch-Site: same-origin`,
// and for a write the shell's Origin, which is the production origin even when --shell points at wrangler dev (the
// Worker compares it with its configured host). A failure names statuses, keys and booleans, never a body: a body
// may hold a token.

import { defineCheck, type Ctx } from "../context.ts";
import { expect, expectHeaders, expectVary, isObj, need, str, type Json } from "../expect.ts";
import { OWNER_HEADERS, OWNER_JSON_HEADERS, PROD, SHELL_HEADERS } from "../profiles.ts";

const KARTKA_REQUEST = "Kartka-Request";
const SAME_ORIGIN = { "Sec-Fetch-Site": "same-origin" } as const;
/** An owner token: o<mid>.<exp>.<mac> (core tokens/mac.ts). */
const OWNER_TOKEN_RE = /^o[A-Za-z0-9_-]{8}\.([1-9][0-9]{0,10})\.[A-Za-z0-9_-]{22}$/;
const OWNER_TTL_S = 12 * 3600;
const ELSEWHERE = "https://elsewhere.example";
const PERSON = "smoke-owner";

/** Adds the values to the run's secrets (an empty one would hide nothing). */
function hide(c: Ctx, ...values: (string | undefined)[]): void {
  for (const v of values) if (v) c.secrets.add(v);
}

function openUrl(c: Ctx, id: string, via?: string): string {
  return `${c.cfg.shell}/open/${id}${via === undefined ? "" : `?via=${via}`}`;
}

function ask(c: Ctx, url: string, value: string, headers: Record<string, string> = SAME_ORIGIN): Promise<Response> {
  return c.http(url, { headers: { ...c.auth, [KARTKA_REQUEST]: value, ...headers } });
}

/** A links write as the share panel sends it: JSON, a declared length (fetch sets it), the shell's Origin. */
function post(c: Ctx, id: string, body: Json, origin: string | null = PROD.shell): Promise<Response> {
  const headers: Record<string, string> = {
    ...c.auth,
    ...SAME_ORIGIN,
    [KARTKA_REQUEST]: "links",
    "Content-Type": "application/json",
  };
  if (origin !== null) headers["Origin"] = origin;
  return c.http(openUrl(c, id), { method: "POST", headers, body: JSON.stringify(body) });
}

/** The JSON body of an answer, as an object; a failure names the status and the content type only. */
async function jsonOf(res: Response, what: string): Promise<Json> {
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  expect(
    isObj(body),
    `${what}: HTTP ${res.status}, ${res.headers.get("content-type") ?? "no content-type"}, not a JSON object`,
  );
  return body;
}

/** Runs a header check with the name of the request in front of its message. */
function named(what: string, check: () => void): void {
  try {
    check();
  } catch (e) {
    throw new Error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The plain 404 of the owner routes: it says nothing, and no other origin may read it. */
async function expectPlain404(res: Response, what: string): Promise<void> {
  const text = await res.text();
  expect(res.status === 404, `${what}: HTTP ${res.status}, want 404`);
  expect(text === "Not found", `${what}: not the plain "Not found" (${text.length} chars)`);
  expect(res.headers.get("content-type") === "text/plain", `${what}: content-type ${res.headers.get("content-type")}`);
  named(what, () => expectHeaders(res, OWNER_HEADERS));
  expect(res.headers.get("access-control-allow-origin") === null, `${what}: has Access-Control-Allow-Origin`);
}

/** A JSON answer of the shell's own requests: its profile, Vary on the request header, no CORS. */
function expectOwnerJson(res: Response, what: string): void {
  expect(res.status === 200, `${what}: HTTP ${res.status}, want 200`);
  named(what, () => {
    expectHeaders(res, OWNER_JSON_HEADERS);
    expectVary(res, KARTKA_REQUEST);
  });
  expect(res.headers.get("access-control-allow-origin") === null, `${what}: has Access-Control-Allow-Origin`);
}

type Link = {
  link_id: string;
  person: string;
  level: string;
  created_at: string;
  expires_at?: string;
  revoked_at?: string;
  url?: string;
};

/** A link of a links answer; its URL joins the secrets before anything else is looked at. */
function linkOf(c: Ctx, v: unknown, what: string): Link {
  expect(isObj(v), `${what} is not an object`);
  if (typeof v["url"] === "string") hide(c, v["url"], v["url"].split("/")[4]);
  str(v["link_id"], `${what}.link_id`);
  return v as Link;
}

async function list(c: Ctx, id: string): Promise<{ links: Link[]; working: number; body: Json }> {
  const res = await ask(c, openUrl(c, id), "links");
  const body = await jsonOf(res, "list");
  const links = Array.isArray(body["links"]) ? body["links"].map((l, i) => linkOf(c, l, `links[${i}]`)) : [];
  expectOwnerJson(res, "list");
  expect(Array.isArray(body["links"]), `list keys ${Object.keys(body).join(", ")}`);
  const working = body["working"];
  expect(
    typeof working === "number" && body["working_max"] === 100 && typeof body["ended"] === "number",
    `list counts: working ${typeof working}, working_max ${String(body["working_max"])}`,
  );
  return { links, working, body };
}

async function change(c: Ctx, id: string, body: Json, what: string): Promise<Link> {
  const res = await post(c, id, body);
  const answer = await jsonOf(res, what);
  const link = linkOf(c, answer["link"], `${what}: link`);
  expectOwnerJson(res, what);
  return link;
}

const seconds = (iso: string | undefined, what: string): number => {
  const ms = Date.parse(str(iso, what));
  expect(Number.isFinite(ms), `${what} is not a time`);
  return ms / 1000;
};

/** The card address `/<slug>-<id>` or `/<id>` (decision 128), with no place and no query. */
function isCardPath(path: string, id: string): boolean {
  return path === `/${id}` || (path.endsWith(`-${id}`) && /^\/[a-z0-9-]+$/.test(path));
}

export const page = defineCheck(
  "owner: /open/<id> sends the member to the card address, which is the shell page, no-store",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const res = await c.http(openUrl(c, id), { headers: { ...c.auth } });
    await res.body?.cancel();
    const location = res.headers.get("location") ?? "";
    expect(res.status === 302, `HTTP ${res.status}`);
    // The Worker builds the address from parsed parts on its configured host, the production one.
    const to = URL.canParse(location) ? new URL(location) : null;
    expect(
      to !== null && to.origin === PROD.shell && to.search === "" && to.hash === "" && isCardPath(to.pathname, id),
      to === null
        ? "the redirect has no absolute location"
        : "the redirect is not to the card address on the shell host",
    );
    expectHeaders(res, OWNER_HEADERS);
    expectVary(res, KARTKA_REQUEST);
    // The card address itself: the shell page, with no gate and no token.
    const shell = await c.http(`${c.cfg.shell}${to.pathname}`);
    const text = await shell.text();
    expect(shell.status === 200, `the card address: HTTP ${shell.status}`);
    expect(
      (shell.headers.get("content-type") ?? "").startsWith("text/html"),
      `content-type ${shell.headers.get("content-type")}`,
    );
    expectHeaders(shell, { ...SHELL_HEADERS, "cache-control": "no-store" });
    expect(text.includes("/shell.js"), "the page does not load /shell.js");
    expect(!text.includes("For agents: add index.md"), "the card address has the agents line");
    return "302 to the card address, no-store, Vary Kartka-Request; there, 200, the shell headers, no agents line";
  },
);

export const token = defineCheck(
  "owner: the token request answers a 12-hour owner token, and one through via",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const source = need(c.state.followSource, "source id");
    const target = need(c.state.followTarget, "target id");
    const res = await ask(c, openUrl(c, id), "owner-token");
    const body = await jsonOf(res, "token");
    const t = typeof body["token"] === "string" ? body["token"] : "";
    hide(c, t);
    expectOwnerJson(res, "token");
    // Without via the answer adds the card's title and its slug (decision 128); never another key.
    const keys = Object.keys(body).join(", ");
    expect(keys === "token, title, slug", `token answer keys [${keys}], want [token, title, slug]`);
    const m = OWNER_TOKEN_RE.exec(t);
    expect(m !== null, "the token has not the owner token's shape");
    const ttl = Number(m[1]) - Date.now() / 1000;
    expect(
      ttl > OWNER_TTL_S - 120 && ttl <= OWNER_TTL_S + 60,
      `the token ends in ${Math.round(ttl)} s, want about ${OWNER_TTL_S}`,
    );
    // Through a link from the source (4.11 item 4): the source's own owner token, behind the source's id.
    const viaRes = await ask(c, openUrl(c, target, source), "owner-token");
    const viaBody = await jsonOf(viaRes, "token with via");
    const viaToken = typeof viaBody["token"] === "string" ? viaBody["token"] : "";
    hide(c, viaToken, viaToken.slice(source.length + 1));
    expectOwnerJson(viaRes, "token with via");
    const viaKeys = Object.keys(viaBody).join(", ");
    expect(viaKeys === "token", `token answer with via keys [${viaKeys}], want [token]`);
    expect(
      viaToken.startsWith(`${source}~`) && OWNER_TOKEN_RE.test(viaToken.slice(source.length + 1)),
      "the via token is not <source>~<owner token>",
    );
    return `o<mid>.<exp>.<mac>, ${(ttl / 3600).toFixed(1)} h left; with via, <source>~<owner token>`;
  },
);

export const tokenRefused = defineCheck(
  "owner: the token request from another site or origin, or with another value, is the plain 404",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const url = openUrl(c, id);
    const cases: [string, string, Record<string, string>][] = [
      ["cross-site", "owner-token", { "Sec-Fetch-Site": "cross-site" }],
      [
        "same-site (a page of the content host)",
        "owner-token",
        { "Sec-Fetch-Site": "same-site", Origin: PROD.content },
      ],
      ["a typed address", "owner-token", { "Sec-Fetch-Site": "none" }],
      ["another Origin", "owner-token", { ...SAME_ORIGIN, Origin: ELSEWHERE }],
      ["Origin null", "owner-token", { Origin: "null" }],
      ["another Kartka-Request value", "owner", SAME_ORIGIN],
    ];
    for (const [what, value, headers] of cases) await expectPlain404(await ask(c, url, value, headers), what);
    return `${cases.length} refusals, each the plain 404 with COOP and no CORS header`;
  },
);

export const links = defineCheck("owner: the links list of the run's card", async (c) => {
  const id = need(c.state.id, "artifact id");
  const revoked = need(c.state.linkId, "revoked link id");
  const l = await list(c, id);
  const run = l.links.find((x) => x.link_id === revoked);
  expect(
    run !== undefined && typeof run.revoked_at === "string" && run.url === undefined,
    "the run's revoked link is not listed as ended, without a URL",
  );
  const view = l.links.find((x) => x.person === "smoke-view");
  expect(
    view !== undefined && typeof view.url === "string" && view.revoked_at === undefined,
    "the view link is not listed as working, with its URL",
  );
  expect(view.url.startsWith(`${PROD.shell}/${id}/`), "the view link's URL is not on the shell host");
  c.state.ownerList = { working: l.working, ids: l.links.map((x) => x.link_id).sort() };
  return `${l.links.length} links: ${l.working} working of at most 100, ${String(l.body["ended"])} ended`;
});

export const writeRefused = defineCheck(
  "owner: a links POST from another origin or with none is the plain 404, and changes nothing",
  async (c) => {
    const id = need(c.state.id, "artifact id");
    const before = need(c.state.ownerList, "links list");
    const create = { op: "create", person: PERSON, level: "view" };
    await expectPlain404(await post(c, id, create, ELSEWHERE), "another Origin");
    await expectPlain404(await post(c, id, create, null), "no Origin");
    const after = await list(c, id);
    expect(after.working === before.working, `working ${after.working}, was ${before.working}`);
    expect(
      after.links
        .map((x) => x.link_id)
        .sort()
        .join() === before.ids.join(),
      "the list changed",
    );
    return "404 for both; the list as before";
  },
);

export const linkLifecycle = defineCheck("owner: a link for an hour, extended by a day, then revoked", async (c) => {
  const id = need(c.state.id, "artifact id");
  const made = await change(c, id, { op: "create", person: PERSON, level: "view", expires_in: 3600 }, "create");
  expect(
    made.person === PERSON && made.level === "view" && made.revoked_at === undefined,
    `create: person or level not as sent, or revoked`,
  );
  const created = seconds(made.created_at, "created_at");
  const end = seconds(made.expires_at, "expires_at");
  expect(end - created === 3600, `create: ends ${end - created} s after it was made, want 3600`);
  const url = c.rebase(str(made.url, "create: url"));
  c.shareToken(id, str(made.url, "create: url"));
  const opened = await c.http(new URL("data.json", url).href);
  await opened.body?.cancel();
  expect(opened.status === 200, `the new link's data.json: HTTP ${opened.status}, want 200`);

  const longer = await change(c, id, { op: "extend", link_id: made.link_id, expires_in: 86_400 }, "extend");
  expect(longer.link_id === made.link_id, "extend answered another link");
  const moved = seconds(longer.expires_at, "extend: expires_at") - end;
  expect(moved === 86_400, `extend moved the end by ${moved} s, want 86400`);

  const gone = await change(c, id, { op: "revoke", link_id: made.link_id }, "revoke");
  expect(
    gone.link_id === made.link_id && typeof gone.revoked_at === "string" && gone.url === undefined,
    "revoke: no revoked_at, or still a URL",
  );
  const closed = await c.http(new URL("data.json", url).href);
  await closed.body?.cancel();
  expect(closed.status === 404, `the revoked link's data.json: HTTP ${closed.status}, want 404`);
  return `link ${made.link_id}: 1 h, then 1 day more, then revoked; its data.json 200, then 404`;
});
