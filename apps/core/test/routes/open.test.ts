// Route goldens (P0.3): the owner's address `/open/<id>[?via=<A>]` behind Access (routes/owner/): the page, the shell's
// token request (`Kartka-Request: owner-token`), the share panel's link request (`Kartka-Request: links`: the
// list, create, revoke, extend and every 4xx) and its open count (`Kartka-Request: opens`, item B26). The Access assertion is signed with the per-run key whose JWKS the
// Worker fetches like production (vitest.config.ts), so the route runs exactly as deployed.

import { beforeAll, describe, it } from "vitest";
import { SHARE_LINKS_WORKING_MAX } from "@kartka/proto/share";
import { OPENS_GROUPS_MAX } from "../../src/analytics/opens.ts";
import {
  accessJwt,
  advance,
  brokenKeys,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  req,
  Scrub,
  send,
  SHELL,
  shellIndex,
  Table,
  type Bodies,
  type Rig,
  type Sent,
} from "./harness.ts";
import {
  addEditor,
  AUTHOR,
  card,
  EDITOR,
  Ids,
  link,
  removeMember,
  revoke,
  STRANGER,
  trash,
  type Card,
  type Link,
} from "./seed.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("open.");

let rig: Rig;
let scrub: Scrub;
let ids: Ids;
let bodies: Bodies;
/** O: the author's card with an editor; P links to nothing, the editor is not its member; Q is trashed; R is full. */
let o: Card;
let p: Card;
let q: Card;
let full: Card;
let jwt: Record<string, string>;
let links: { view: Link; data: Link; ending: Link; revoked: Link; far: Link };

const SAME_SITE = { "Sec-Fetch-Site": "same-origin" } as const;

beforeAll(async () => {
  scrub = new Scrub();
  rig = makeRig(scrub);
  ids = new Ids("op");
  o = await card(ids, scrub, "O", { title: "Owner page", docs: false });
  p = await card(ids, scrub, "P", { title: "Other page", docs: false });
  q = await card(ids, scrub, "Q", { title: "Trashed page", docs: false });
  full = await card(ids, scrub, "R", { title: "Full page", docs: false });
  await addEditor(o, scrub);
  await addEditor(o, scrub, "removed@example.com");
  await removeMember(o, "removed@example.com");
  await addEditor(q, scrub);
  await trash(q);
  const view = await link(o, scrub, "view", "view", { person: "Ann" });
  const data = await link(o, scrub, "data", "data", { person: "Bob" });
  const ending = await link(o, scrub, "ending", "data", { person: "Cat", expiresAt: Date.now() + 86_400_000 });
  const revoked = await link(o, scrub, "revoked", "view", { person: "Dan" });
  const far = await link(o, scrub, "far", "view", { person: "Eve", expiresAt: Date.now() + 365 * 86_400_000 });
  await revoke(o, revoked);
  advance(1000);
  links = { view, data, ending, revoked, far };
  for (let i = 0; i < SHARE_LINKS_WORKING_MAX; i++) {
    const r = await full.stub.createLink(
      { kind: "member", email: AUTHOR },
      { person: `P${i}`, level: "view", expiresAt: null },
    );
    if (!r.ok) throw new Error(r.error);
  }
  jwt = {};
  for (const e of [AUTHOR, EDITOR, STRANGER, "removed@example.com"]) jwt[e] = await accessJwt(e);
  bodies = await shellIndex(scrub);
});

let minted = 0;
/** Names a minted owner token, and a link the panel made (its id and its URL's token). */
function learn(json: unknown): void {
  const j = json as { token?: unknown; link?: { link_id?: unknown; url?: unknown } } | null;
  if (typeof j?.token === "string") {
    const tok = j.token.includes("~") ? j.token.slice(j.token.indexOf("~") + 1) : j.token;
    if (!scrub.has(tok)) scrub.add(tok, `<minted:${++minted}>`);
  }
  const l = j?.link;
  if (typeof l?.link_id === "string" && !scrub.has(l.link_id)) {
    scrub.add(l.link_id, `<made:${++minted}#id>`);
    if (typeof l.url === "string") scrub.add(new URL(l.url).pathname.split("/")[2] ?? "", `<made:${minted}>`);
  }
}

function open(
  path: string,
  email: string | null,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Request {
  const headers: Record<string, string> = {
    ...(email === null ? {} : { "Cf-Access-Jwt-Assertion": jwt[email] ?? email }),
    ...init.headers,
  };
  return req(path, { method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: init.body }) });
}

/** A panel POST as links.ts sends it: JSON, its exact length, the shell's Origin, same-origin. */
function post(id: string, body: unknown, email = AUTHOR, headers: Record<string, string> = {}): Request {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const all: Record<string, string> = {
    "Kartka-Request": "links",
    ...SAME_SITE,
    Origin: SHELL,
    "Content-Type": "application/json",
    "Content-Length": String(new TextEncoder().encode(text).byteLength),
    ...headers,
  };
  // An empty value leaves the header out.
  for (const [k, v] of Object.entries(all)) if (v === "") delete all[k];
  return open(`/open/${id}`, email, { method: "POST", body: text, headers: all });
}

describe("/open", () => {
  it("the page", async () => {
    const t = new Table(
      "open.page",
      "GET|HEAD /open/<id>[?via=<A>][&at=<place>]: Access, the member check, via, the redirect to the signed-in address " +
        "(decision 128), methods.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const O = o.id;
    add(await send(rig, "no Access assertion (401)", open(`/open/${O}`, null), { bodies }));
    add(
      await send(
        rig,
        "a malformed assertion (401)",
        open(`/open/${O}`, null, { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }),
        { bodies },
      ),
    );
    add(
      await send(
        rig,
        "an assertion for another AUD (401)",
        open(`/open/${O}`, null, {
          headers: { "Cf-Access-Jwt-Assertion": await accessJwt(AUTHOR, { aud: "f".repeat(64) }) },
        }),
        { bodies },
      ),
    );
    add(
      await send(
        rig,
        "an assertion of another issuer (401)",
        open(`/open/${O}`, null, {
          headers: { "Cf-Access-Jwt-Assertion": await accessJwt(AUTHOR, { iss: "https://evil.cloudflareaccess.com" }) },
        }),
        { bodies },
      ),
    );
    add(
      await send(
        rig,
        "an expired assertion (401)",
        open(`/open/${O}`, null, {
          headers: { "Cf-Access-Jwt-Assertion": await accessJwt(AUTHOR, { exp: Math.floor(Date.now() / 1000) - 10 }) },
        }),
        { bodies },
      ),
    );
    add(
      await send(
        rig,
        "the author: 302 to the signed-in address with the slug",
        open(`/open/${O}`, AUTHOR, { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } }),
        { bodies },
      ),
    );
    add(await send(rig, "the author, HEAD", open(`/open/${O}`, AUTHOR, { method: "HEAD" }), { bodies }));
    add(await send(rig, "the editor", open(`/open/${O}`, EDITOR), { bodies }));
    add(await send(rig, "a removed member (404)", open(`/open/${O}`, "removed@example.com"), { bodies }));
    add(await send(rig, "a stranger (404, one DO request)", open(`/open/${O}`, STRANGER), { bodies }));
    add(await send(rig, "a member of a trashed card", open(`/open/${q.id}`, EDITOR), { bodies }));
    add(
      await send(rig, "at: the place goes into the path", open(`/open/${O}?at=answers%2Fweek-2`, AUTHOR), { bodies }),
    );
    add(await send(rig, "at: a bad place is dropped", open(`/open/${O}?at=%3Cscript%3E`, AUTHOR), { bodies }));
    add(
      await send(rig, "other query parameters are ignored", open(`/open/${O}?utm_source=x&fbclid=y`, AUTHOR), {
        bodies,
      }),
    );
    add(
      await send(rig, "via: the author is a member of the root P", open(`/open/${O}?via=${p.id}`, AUTHOR), { bodies }),
    );
    add(
      await send(
        rig,
        "via: the editor of O is no member of P: 302 to O's own address",
        open(`/open/${O}?via=${p.id}`, EDITOR),
        { bodies },
      ),
    );
    add(
      await send(rig, "via: a stranger (404, two DO requests)", open(`/open/${O}?via=${p.id}`, STRANGER), { bodies }),
    );
    add(await send(rig, "via equal to the id (404, no DO)", open(`/open/${O}?via=${O}`, AUTHOR), { bodies }));
    add(await send(rig, "two via (404)", open(`/open/${O}?via=${p.id}&via=${q.id}`, AUTHOR), { bodies }));
    add(await send(rig, "a bad via (404)", open(`/open/${O}?via=NOPE`, AUTHOR), { bodies }));
    add(await send(rig, "a bad id (404, after Access)", open("/open/NOT-AN-ID", AUTHOR), { bodies }));
    add(await send(rig, "a bad id without Access (401)", open("/open/NOT-AN-ID", null), { bodies }));
    add(await send(rig, "/open/<id>/x is not /open (shell 404)", open(`/open/${O}/x`, AUTHOR), { bodies }));
    add(await send(rig, "/open with no id (shell 404)", open("/open", AUTHOR), { bodies }));
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS"])
      add(
        await send(rig, `method ${m} without Kartka-Request (404)`, open(`/open/${O}`, AUTHOR, { method: m }), {
          bodies,
        }),
      );
    add(
      await send(rig, "every HMAC throws (the page needs none)", open(`/open/${O}`, AUTHOR), {
        env: brokenKeys(rig),
        bodies,
      }),
    );
    // Without via, /open asks getMeta as the member: the access and the title for the slug (decision 128).
    rig.failing.add(`${O}.getMeta`);
    add(await send(rig, "the member lookup throws", open(`/open/${O}`, AUTHOR), { bodies }));
    rig.failing.clear();
    add(
      await send(
        rig,
        "POST with Kartka-Request: owner-token (404)",
        open(`/open/${O}`, AUTHOR, { method: "POST", headers: { "Kartka-Request": "owner-token", ...SAME_SITE } }),
        { bodies },
      ),
    );
    await t.check();
  });

  it("the token request", async () => {
    const t = new Table(
      "open.token",
      "GET|HEAD /open/<id>[?via=<A>] with `Kartka-Request: owner-token`: the fetch metadata, the member, via.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const O = o.id;
    const ask = (extra: Record<string, string>, email = AUTHOR, path = `/open/${O}`, method = "GET") =>
      open(path, email, { method, headers: { "Kartka-Request": "owner-token", ...extra } });
    add(await send(rig, "same-origin: the author's token", ask(SAME_SITE), { learn }));
    add(await send(rig, "no Sec-Fetch-Site (Safari before 16.4)", ask({}), { learn }));
    add(await send(rig, "HEAD", ask(SAME_SITE, AUTHOR, `/open/${O}`, "HEAD"), { learn }));
    add(await send(rig, "the shell's Origin", ask({ ...SAME_SITE, Origin: SHELL }), { learn }));
    add(await send(rig, "the editor's token", ask(SAME_SITE, EDITOR), { learn }));
    add(await send(rig, "via: <P>~<owner token of P>", ask(SAME_SITE, AUTHOR, `/open/${O}?via=${p.id}`), { learn }));
    add(await send(rig, "via: no member of P (404)", ask(SAME_SITE, EDITOR, `/open/${O}?via=${p.id}`), { learn }));
    add(
      await send(rig, "Sec-Fetch-Site: same-site (the content host, 404)", ask({ "Sec-Fetch-Site": "same-site" }), {
        learn,
      }),
    );
    add(await send(rig, "Sec-Fetch-Site: cross-site (404)", ask({ "Sec-Fetch-Site": "cross-site" }), { learn }));
    add(await send(rig, "Sec-Fetch-Site: none (404)", ask({ "Sec-Fetch-Site": "none" }), { learn }));
    add(
      await send(rig, "another Origin (404)", ask({ ...SAME_SITE, Origin: "https://u.kartka.example.com" }), { learn }),
    );
    add(await send(rig, "Origin: null (404)", ask({ ...SAME_SITE, Origin: "null" }), { learn }));
    add(
      await send(
        rig,
        "another value of Kartka-Request (404)",
        open(`/open/${O}`, AUTHOR, { headers: { "Kartka-Request": "token", ...SAME_SITE } }),
        { learn },
      ),
    );
    add(await send(rig, "a stranger (404)", ask(SAME_SITE, STRANGER), { learn }));
    add(
      await send(
        rig,
        "no Access assertion (401)",
        open(`/open/${O}`, null, { headers: { "Kartka-Request": "owner-token", ...SAME_SITE } }),
        { learn },
      ),
    );
    add(await send(rig, "a trashed card's member", ask(SAME_SITE, EDITOR, `/open/${q.id}`), { learn }));
    add(await send(rig, "every HMAC throws", ask(SAME_SITE), { env: brokenKeys(rig), learn }));
    rig.failing.add(`${O}.getMeta`);
    add(await send(rig, "the member lookup throws", ask(SAME_SITE), { learn }));
    rig.failing.clear();
    await t.check();
  });

  it("the link request: list, create, revoke, extend and every refusal", async () => {
    const t = new Table(
      "open.links",
      "GET|POST /open/<id> with `Kartka-Request: links` (the share panel): the guards, the framing, each op and each 4xx.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const O = o.id;
    const list = (email = AUTHOR, extra: Record<string, string> = SAME_SITE, path = `/open/${O}`, method = "GET") =>
      open(path, email, { method, headers: { "Kartka-Request": "links", ...extra } });

    add(await send(rig, "list (author)", list(), { learn }));
    add(await send(rig, "list (editor)", list(EDITOR), { learn }));
    add(await send(rig, "list with the shell's Origin", list(AUTHOR, { ...SAME_SITE, Origin: SHELL }), { learn }));
    add(await send(rig, "list without Sec-Fetch-Site", list(AUTHOR, {}), { learn }));
    add(await send(rig, "list: cross-site (plain 404, no DO)", list(AUTHOR, { "Sec-Fetch-Site": "cross-site" })));
    add(
      await send(rig, "list: another Origin (plain 404)", list(AUTHOR, { ...SAME_SITE, Origin: "https://claude.ai" })),
    );
    add(await send(rig, "list: with via (plain 404)", list(AUTHOR, SAME_SITE, `/open/${O}?via=${p.id}`)));
    add(await send(rig, "list: HEAD (plain 404)", list(AUTHOR, SAME_SITE, `/open/${O}`, "HEAD")));
    add(await send(rig, "list: PUT (plain 404)", list(AUTHOR, SAME_SITE, `/open/${O}`, "PUT")));
    add(await send(rig, "list: a stranger (plain 404 after one DO request)", list(STRANGER)));
    add(await send(rig, "list: a removed member (plain 404)", list("removed@example.com")));
    add(await send(rig, "list: a trashed card's member", list(EDITOR, SAME_SITE, `/open/${q.id}`)));
    add(
      await send(
        rig,
        "list: no Access assertion (401)",
        open(`/open/${O}`, null, { headers: { "Kartka-Request": "links", ...SAME_SITE } }),
      ),
    );

    // POST framing, before any DO.
    add(
      await send(
        rig,
        "POST without Origin (plain 404)",
        post(O, { op: "create", person: "Zed", level: "view" }, AUTHOR, { Origin: "" }),
      ),
    );
    add(
      await send(
        rig,
        "POST with Origin: null (plain 404)",
        post(O, { op: "create", person: "Zed", level: "view" }, AUTHOR, { Origin: "null" }),
      ),
    );
    add(
      await send(
        rig,
        "POST cross-site (plain 404)",
        post(O, { op: "create", person: "Zed", level: "view" }, AUTHOR, { "Sec-Fetch-Site": "cross-site" }),
      ),
    );
    add(
      await send(
        rig,
        "POST text/plain (415)",
        post(O, { op: "create", person: "Zed", level: "view" }, AUTHOR, { "Content-Type": "text/plain" }),
      ),
    );
    add(
      await send(
        rig,
        "POST application/json; charset=utf-8 passes the type",
        post(O, { op: "nope" }, AUTHOR, { "Content-Type": "application/json; charset=utf-8" }),
      ),
    );
    add(
      await send(
        rig,
        "POST without Content-Length (411)",
        open(`/open/${O}`, AUTHOR, {
          method: "POST",
          headers: { "Kartka-Request": "links", ...SAME_SITE, Origin: SHELL, "Content-Type": "application/json" },
        }),
      ),
    );
    const big = JSON.stringify({ op: "create", person: "x".repeat(1100), level: "view" });
    add(await send(rig, "POST of 1,1xx bytes (413)", post(O, big)));
    const short = JSON.stringify({ op: "create", person: "Zed", level: "view" });
    add(
      await send(rig, "POST: Content-Length not digits (400)", post(O, short, AUTHOR, { "Content-Length": "4.6e1" })),
    );
    add(
      await send(
        rig,
        "POST: a body longer than its Content-Length (400)",
        post(O, short, AUTHOR, { "Content-Length": "10" }),
      ),
    );
    add(
      await send(
        rig,
        "POST: a body shorter than its Content-Length (400)",
        post(O, short, AUTHOR, { "Content-Length": "100" }),
      ),
    );
    add(
      await send(
        rig,
        "POST: over 1,024 bytes under a small Content-Length (413)",
        post(O, big, AUTHOR, { "Content-Length": "10" }),
      ),
    );
    add(
      await send(
        rig,
        "POST: not UTF-8 (400)",
        req(`/open/${O}`, {
          method: "POST",
          headers: {
            "Cf-Access-Jwt-Assertion": jwt[AUTHOR] ?? "",
            "Kartka-Request": "links",
            ...SAME_SITE,
            Origin: SHELL,
            "Content-Type": "application/json",
            "Content-Length": "3",
          },
          body: new Uint8Array([0x7b, 0xff, 0x7d]),
        }),
      ),
    );
    add(await send(rig, "POST: not JSON", post(O, "{op: create}")));
    add(await send(rig, "POST: a JSON array", post(O, "[]")));
    add(await send(rig, "POST: JSON null", post(O, "null")));
    add(await send(rig, "POST: no op", post(O, { person: "Zed" })));
    add(await send(rig, "POST: an unknown op", post(O, { op: "delete", link_id: links.view.id })));

    // create
    const creates: [string, unknown][] = [
      ["create: an unknown key", { op: "create", person: "Zed", level: "view", note: "x" }],
      ["create: no person", { op: "create", level: "view" }],
      ["create: an empty person", { op: "create", person: "   ", level: "view" }],
      ["create: a person of 65", { op: "create", person: "x".repeat(65), level: "view" }],
      ["create: a person with a line break", { op: "create", person: "Ann\nBob", level: "view" }],
      ["create: a person with a lone surrogate", { op: "create", person: "Ann \ud800", level: "view" }],
      ["create: a person that is a number", { op: "create", person: 7, level: "view" }],
      ["create: level owner", { op: "create", person: "Zed", level: "owner" }],
      ["create: no level", { op: "create", person: "Zed" }],
      ["create: expires_in 59", { op: "create", person: "Zed", level: "view", expires_in: 59 }],
      ["create: expires_in null", { op: "create", person: "Zed", level: "view", expires_in: null }],
      ["create: expires_in a string", { op: "create", person: "Zed", level: "view", expires_in: "3600" }],
      ["create: expires_in 1.5", { op: "create", person: "Zed", level: "view", expires_in: 1.5 }],
      [
        "create: expires_in 366 days + 1 s",
        { op: "create", person: "Zed", level: "view", expires_in: 366 * 86400 + 1 },
      ],
    ];
    for (const [name, body] of creates) add(await send(rig, name, post(O, body)));
    add(
      await send(
        rig,
        "create: a view link that never ends (200)",
        post(O, { op: "create", person: "  Zed  ", level: "view" }),
        { learn },
      ),
    );
    advance(1000);
    add(
      await send(
        rig,
        "create: a data link for an hour (200)",
        post(O, { op: "create", person: "Yan 🙂", level: "data", expires_in: 3600 }),
        { learn },
      ),
    );
    advance(1000);
    add(
      await send(
        rig,
        "create: 366 days exactly (200)",
        post(O, { op: "create", person: "Xia", level: "view", expires_in: 366 * 86400 }),
        { learn },
      ),
    );
    advance(1000);
    add(
      await send(rig, "create by the editor (200)", post(O, { op: "create", person: "Wu", level: "view" }, EDITOR), {
        learn,
      }),
    );
    advance(1000);
    add(
      await send(
        rig,
        "create: a stranger (plain 404)",
        post(O, { op: "create", person: "Zed", level: "view" }, STRANGER),
      ),
    );
    add(
      await send(
        rig,
        "create past the cap of working links (413 with a reason)",
        post(full.id, { op: "create", person: "Zed", level: "view" }),
        { learn },
      ),
    );

    // revoke
    add(await send(rig, "revoke: an unknown key", post(O, { op: "revoke", link_id: links.data.id, x: 1 })));
    add(await send(rig, "revoke: a bad link_id", post(O, { op: "revoke", link_id: "nope" })));
    add(await send(rig, "revoke: no link_id", post(O, { op: "revoke" })));
    add(await send(rig, "revoke: a link_id of no link (404)", post(O, { op: "revoke", link_id: "AAAAAAAA" })));
    add(await send(rig, "revoke (200)", post(O, { op: "revoke", link_id: links.data.id }), { learn }));
    advance(1000);
    add(
      await send(rig, "revoke again (200, idempotent)", post(O, { op: "revoke", link_id: links.data.id }), { learn }),
    );

    // extend
    const extends_: [string, unknown][] = [
      ["extend: an unknown key", { op: "extend", link_id: links.ending.id, expires_in: 86400, x: 1 }],
      ["extend: no expires_in", { op: "extend", link_id: links.ending.id }],
      ["extend: expires_in 3600 (not a step)", { op: "extend", link_id: links.ending.id, expires_in: 3600 }],
      ["extend: from 'later'", { op: "extend", link_id: links.ending.id, expires_in: 86400, from: "later" }],
      ["extend: from now with null", { op: "extend", link_id: links.view.id, expires_in: null, from: "now" }],
      ["extend: a bad link_id", { op: "extend", link_id: "nope", expires_in: 86400 }],
      [
        "extend: from now on a link with an end (the DO's reason)",
        { op: "extend", link_id: links.ending.id, expires_in: 86400, from: "now" },
      ],
      ["extend: past 366 days (the DO's reason)", { op: "extend", link_id: links.far.id, expires_in: 2_592_000 }],
      ["extend: a revoked link (404)", { op: "extend", link_id: links.revoked.id, expires_in: 86400 }],
      ["extend: a link_id of no link (404)", { op: "extend", link_id: "AAAAAAAA", expires_in: 86400 }],
    ];
    for (const [name, body] of extends_) add(await send(rig, name, post(O, body)));
    add(
      await send(
        rig,
        "extend: 7 days after its end (200)",
        post(O, { op: "extend", link_id: links.ending.id, expires_in: 604_800 }),
        { learn },
      ),
    );
    advance(1000);
    add(
      await send(
        rig,
        "extend: 1 day from now, a link with no end (200)",
        post(O, { op: "extend", link_id: links.view.id, expires_in: 86_400, from: "now" }),
        { learn },
      ),
    );
    advance(1000);
    add(
      await send(rig, "extend: no end (200)", post(O, { op: "extend", link_id: links.far.id, expires_in: null }), {
        learn,
      }),
    );
    advance(1000);
    add(
      await send(
        rig,
        "extend: no end on a link with no end (200, unchanged)",
        post(O, { op: "extend", link_id: links.far.id, expires_in: null }),
        { learn },
      ),
    );
    add(await send(rig, "list after the changes", list(), { learn }));

    // A trashed card: each op is refused by the DO's gate.
    add(
      await send(
        rig,
        "create on a trashed card (410)",
        post(q.id, { op: "create", person: "Zed", level: "view" }, EDITOR),
      ),
    );
    add(
      await send(rig, "revoke on a trashed card (410)", post(q.id, { op: "revoke", link_id: links.view.id }, EDITOR)),
    );
    add(
      await send(
        rig,
        "extend on a trashed card (410)",
        post(q.id, { op: "extend", link_id: links.view.id, expires_in: 86_400 }, EDITOR),
      ),
    );

    // limits and errors
    rig.full.add(`<O>:k:m:<O.mid:author>`);
    add(await send(rig, "list: the member's links budget is full (429)", list()));
    add(
      await send(
        rig,
        "create: the member's links budget is full (429)",
        post(O, { op: "create", person: "Zed", level: "view" }),
      ),
    );
    rig.full.clear();
    rig.failing.add(`${O}.listLinks`);
    add(await send(rig, "list: the DO throws (502)", list()));
    rig.failing.clear();
    rig.failing.add(`${O}.getMemberByEmail`);
    add(await send(rig, "list: the member lookup throws (502)", list()));
    rig.failing.clear();
    add(await send(rig, "list: every HMAC throws (502)", list(), { env: brokenKeys(rig) }));
    add(
      await send(rig, "create: every HMAC throws (502)", post(O, { op: "create", person: "Zed", level: "view" }), {
        env: brokenKeys(rig),
      }),
    );
    await t.check();
  });

  it("the open count (item B26): the counts, the guards, each refusal", async () => {
    const t = new Table(
      "open.opens",
      "GET /open/<id> with `Kartka-Request: opens` (the share panel's open count): the counts, the guards, each refusal.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const O = o.id;
    /** One row of the summary query (analytics/opens.ts opensSummaryQuery), as the SQL API sends it. */
    const row = (id: string, via: string, opens: number, extra: Record<string, string> = {}) => ({
      via,
      subject: "link",
      id,
      person: "Ann",
      country: "SK",
      src: "",
      opens: String(opens),
      first_at: "2026-12-01 09:00:00",
      last_at: "2026-12-20 10:00:00",
      ...extra,
    });
    // The Analytics SQL binding is remote only (workerd's throws): the summary rows of each card's log.
    const log: Record<string, Record<string, string>[]> = {
      [O]: [
        row(links.view.id, "ws", 3),
        row(links.view.id, "chat", 1, { country: "" }),
        // Opened last a day before Ann's link: the answer's order (newest last open first) does not hang on the ids.
        row(links.data.id, "agent", 2, { person: "Bob", last_at: "2026-12-19 10:00:00" }),
        // Through card P: the id is P's link (4.11 item 10), not O's; and a member, whose mid reads like a link id.
        row(links.data.id, "ws", 5, { person: "Bob", src: p.id }),
        row("m1234567", "ws", 7, { subject: "member", person: "links" }),
      ],
      [full.id]: Array.from({ length: OPENS_GROUPS_MAX }, (_, i) => row(links.view.id, "ws", 1, { country: `C${i}` })),
    };
    const sql = {
      query: async ({ params }: { params?: Record<string, unknown> }) => ({
        data: log[String(params?.["artifact"])] ?? [],
      }),
    };
    const env = { ...rig.env, ANALYTICS_SQL: sql as unknown as AnalyticsSQLBinding };
    const ask = (
      email: string | null = AUTHOR,
      extra: Record<string, string> = SAME_SITE,
      path = `/open/${O}`,
      method = "GET",
    ) => open(path, email, { method, headers: { "Kartka-Request": "opens", ...extra } });

    add(await send(rig, "the counts (author)", ask(), { env }));
    add(await send(rig, "the editor (the card's copy)", ask(EDITOR), { env }));
    add(await send(rig, "with the shell's Origin", ask(AUTHOR, { ...SAME_SITE, Origin: SHELL }), { env }));
    add(await send(rig, "without Sec-Fetch-Site", ask(AUTHOR, {}), { env }));
    add(await send(rig, "a log of 2,000 groups: no count (null)", ask(AUTHOR, SAME_SITE, `/open/${full.id}`), { env }));
    add(await send(rig, "cross-site (plain 404, no DO)", ask(AUTHOR, { "Sec-Fetch-Site": "cross-site" }), { env }));
    add(
      await send(rig, "another Origin (plain 404)", ask(AUTHOR, { ...SAME_SITE, Origin: "https://claude.ai" }), {
        env,
      }),
    );
    add(await send(rig, "with via (plain 404)", ask(AUTHOR, SAME_SITE, `/open/${O}?via=${p.id}`), { env }));
    add(await send(rig, "HEAD (plain 404)", ask(AUTHOR, SAME_SITE, `/open/${O}`, "HEAD"), { env }));
    add(
      await send(rig, "POST (plain 404)", ask(AUTHOR, { ...SAME_SITE, Origin: SHELL }, `/open/${O}`, "POST"), { env }),
    );
    add(await send(rig, "a stranger (plain 404 after one DO request)", ask(STRANGER), { env }));
    add(await send(rig, "a removed member (plain 404)", ask("removed@example.com"), { env }));
    add(await send(rig, "a trashed card's member (410)", ask(EDITOR, SAME_SITE, `/open/${q.id}`), { env }));
    add(await send(rig, "no Access assertion (401)", ask(null), { env }));
    rig.full.add(`<O>:k:m:<O.mid:author>`);
    add(await send(rig, "the member's links budget is full (429)", ask(), { env }));
    rig.full.clear();
    rig.failing.add(`${O}.resolveAccess`);
    add(await send(rig, "the access check throws (502)", ask(), { env }));
    rig.failing.clear();
    add(
      await send(rig, "the opens log fails (502; workerd's binding throws)", ask(AUTHOR, SAME_SITE, `/open/${p.id}`)),
    );
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(
      rig,
      "open.page",
      "a malformed assertion (401)",
      () => open(`/open/${o.id}`, null, { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }),
      { bodies },
    );
  });
});
