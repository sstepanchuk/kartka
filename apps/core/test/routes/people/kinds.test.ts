// The people-route model (U2; review item 1): the rows of ROUTES (src/routes/people/table.ts), one of each answer
// kind, run through servePeople (serve.ts) in their order. The rows are the routes themselves, their methods, proofs,
// slots, queries, answers and profiles; only /api's call is a stand-in here (the real one reads a body: the route
// goldens and test/e2e/uploads.test.ts drive it), and the DO is a fake that records. Each `@ts-expect-error` sits on
// the one property that breaks a row.
import { mintLinkToken, mintOwnerToken, mintViewToken } from "../../../src/tokens/mac.ts";
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import type { Grant } from "../../../src/domain/caller.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { type Answers, TEXT_ANSWERS, WS_ANSWERS } from "../../../src/routes/people/answers.ts";
import { servePeople } from "../../../src/routes/people/serve.ts";
import { type CallContext, type PeopleProof, type PeopleRoute, ROUTES } from "../../../src/routes/people/table.ts";
import type { IndexMdQuery } from "../../../src/routes/people/text-view.ts";
import { fakeArtifact, fakeDeps as fakeCore } from "../../support/deps.ts";

const B = "bbbbbbbbbbbb" as ArtifactId;
const A = "aaaaaaaaaaaa" as ArtifactId;
const LINK = "Ab3_x-Z9" as LinkId;
const MID = "Mm1_x-Z9" as MemberId;
const K = {
  link: "k".repeat(32) + "-link",
  content: "k".repeat(32) + "-content",
  view: "k".repeat(32) + "-view",
  image: "k".repeat(32) + "-image",
};

const { ws: WS, index_md: INDEX_MD, share_view: SHARE, title: TITLE } = ROUTES;

/** ROUTES.api with a call that asks A when it is a follow, then this card's DO: the late vouch, as upload.ts does. */
const API = {
  ...ROUTES.api,
  call: async ({ deps, id, caller }) => {
    const c = caller.kind === "follow_root" ? await caller.vouch() : ({ ok: true, claims: caller } as const);
    if (!c.ok) return c;
    const may = await deps.artifact(id).canUpload(c.claims, 1);
    return may.ok ? { ok: true, body: { checked: true } } : may;
  },
} satisfies PeopleRoute<"json", PeopleProof, object, "late">;

describe("the types refuse a row that breaks the model", () => {
  it("a path takes no owner token or view session; a call takes only its proofs' callers; tables are total", () => {
    const ownerOnAddress = {
      ...INDEX_MD,
      // @ts-expect-error an address takes no owner token (item B2): an owner proof needs a header
      carrier: "path",
      proofs: { link: "read", follow: "follow", owner: null },
    } satisfies PeopleRoute<"text", "link" | "follow" | "owner", IndexMdQuery>;
    const viewOnAddress = {
      ...INDEX_MD,
      // @ts-expect-error nor a view session (4.7)
      carrier: "path",
      proofs: { link: "read", follow: "follow", view: null },
    } satisfies PeopleRoute<"text", "link" | "follow" | "view", IndexMdQuery>;
    const ownerCall = async (c: CallContext<"owner", object>) => ({ ok: true as const, body: c.caller.mid });
    const wrongCaller = {
      ...API,
      vouch: "first",
      proofs: { link: null, follow: "follow" },
      // @ts-expect-error a call for an owner token, on a route of link and follow proofs
      call: ownerCall,
    } satisfies PeopleRoute<"json", "link" | "follow", object>;
    const ownerSlot = {
      ...WS,
      // @ts-expect-error an owner token takes no slot; a follow takes the follow budget only
      proofs: { link: "read", owner: "read", view: null, follow: "read" },
    } satisfies PeopleRoute<"upgrade", PeopleProof, object>;
    const { query: _q, ...short } = TEXT_ANSWERS;
    // @ts-expect-error a table without `query`
    const noQuery: Answers<"text"> = short;
    const jsonOnPage: Answers<"page"> = {
      ...TITLE.answers,
      // @ts-expect-error a page route answers no refusal as JSON
      not_found: { as: "json", status: 404, error: "not_found" },
    };
    // @ts-expect-error a socket refuses with `bye` or text, never the page
    const pageOnSocket: Answers<"upgrade"> = { ...WS_ANSWERS, bad_token: { as: "page", conditional: false } };
    expect([ownerOnAddress, viewOnAddress, wrongCaller, ownerSlot, noQuery, jsonOnPage, pageOnSocket]).toHaveLength(7);
  });
});

const SHELL_PAGE = "<html><head><title>kartka</title></head><body></body></html>";

/** Fake EdgeDeps: the slots and DO calls they saw, and the answers they give. */
function fakeDeps(opts: { slot?: boolean; vouch?: "ok" | "not_found" | "rate_limited" | "throw" } = {}) {
  const seen: string[] = [];
  const vouch = {
    root: "link",
    rootId: LINK,
    level: "view",
    person: "P",
    publisher: "p@example.com",
    member: null,
    until: null,
  };
  const stub = (card: ArtifactId) =>
    fakeArtifact({
      vouch: async (_root, to, o) => {
        seen.push(`vouch ${card}->${to}${o?.count ? " counted" : ""}`);
        if (opts.vouch === "throw") throw new Error("down");
        return opts.vouch === undefined || opts.vouch === "ok" ? { ok: true, vouch } : { ok: false, error: opts.vouch };
      },
      fetch: async () => {
        seen.push(`fetch ${card}`);
        return new Response("upgraded", { status: 200 });
      },
      agentView: async (c, o) => {
        seen.push(`agentView ${card} ${c.kind}${o?.preview ? " preview" : ""}`);
        return { ok: true, body: { title: "T" } };
      },
      canUpload: async (c) => {
        seen.push(`canUpload ${card} ${c.kind}`);
        return { ok: true };
      },
    });
  const deps = fakeCore({
    artifact: stub,
    keys: K,
    slot: async (id: ArtifactId, g: Grant, budget: string) => {
      seen.push(`slot ${id} ${g.kind} ${budget}`);
      return opts.slot ?? true;
    },
    shellPage: async () => new Response(SHELL_PAGE, { status: 200, headers: { "Content-Type": "text/html" } }),
  });
  return { deps, seen };
}

const req = (method: string, headers: Record<string, string> = {}) =>
  new Request("https://s.test/x?y", { method, headers });
const UP = { Upgrade: "websocket" };

/** The first message and close code of a socket answered with 101 (answers.ts, a `bye` row). */
async function bye(res: Response): Promise<[unknown, number]> {
  const ws = res.webSocket;
  if (ws === null) throw new Error(`no socket (HTTP ${res.status})`);
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  const first = new Promise<unknown>((resolve) =>
    ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data as string))),
  );
  ws.accept();
  return [await first, await closed];
}

describe("the pipeline runs every kind in its order", () => {
  it("upgrade: 426 before 405, the id, the subprotocol, the token by its shape, a follow's slot and counted vouch", async () => {
    const link = await mintLinkToken(K.link, B, LINK);
    const { deps, seen } = fakeDeps();
    const no = await servePeople(WS, req("GET"), deps, B, link);
    expect([no.status, no.headers.get("X-Content-Type-Options"), no.headers.get("X-Robots-Tag")]).toEqual([
      426,
      "nosniff",
      "none",
    ]);
    expect((await servePeople(WS, req("POST", UP), deps, B, link)).status).toBe(405);
    expect((await servePeople(WS, req("GET", UP), deps, "nope", link)).status).toBe(404);
    expect((await servePeople(WS, req("GET", UP), deps, B, null)).status).toBe(400);
    expect((await servePeople(WS, req("GET", UP), deps, B, "garbage")).status).toBe(401);
    const view = await mintViewToken(K.view, B, { kind: "link", linkId: LINK }, nowSec() - 3600);
    expect((await servePeople(WS, req("GET", UP), deps, B, view.token)).status).toBe(401);
    expect(await bye(await servePeople(WS, req("GET", UP), deps, B, `${LINK}.AAAAAAAAAAAAAAAAAAAAAA`))).toEqual([
      { t: "bye", reason: "revoked" },
      4000,
    ]);
    const old = await mintOwnerToken(K.link, B, MID, nowSec() - 13 * 3600);
    expect(await bye(await servePeople(WS, req("GET", UP), deps, B, old.token))).toEqual([
      { t: "bye", reason: "expired" },
      4000,
    ]);
    const oldRoot = await mintOwnerToken(K.link, A, MID, nowSec() - 13 * 3600);
    expect(await bye(await servePeople(WS, req("GET", UP), deps, B, `${A}~${oldRoot.token}`))).toEqual([
      { t: "bye", reason: "expired" },
      4000,
    ]);
    expect(seen).toEqual([]);
    expect(await (await servePeople(WS, req("GET", UP), deps, B, link)).text()).toBe("upgraded");
    const owner = await mintOwnerToken(K.link, A, MID);
    expect((await servePeople(WS, req("GET", UP), deps, B, `${A}~${owner.token}`)).status).toBe(200);
    expect(seen).toEqual([`fetch ${B}`, `slot ${A} member follow`, `vouch ${A}->${B} counted`, `fetch ${B}`]);
  });

  it("upgrade: A's refusal ends like a dead link, past A's limit 429, A down 502", async () => {
    const root = await mintLinkToken(K.link, A, LINK);
    for (const [v, want] of [
      ["not_found", 101],
      ["rate_limited", 429],
      ["throw", 502],
    ] as const) {
      const res = await servePeople(WS, req("GET", UP), fakeDeps({ vouch: v }).deps, B, `${A}~${root}`);
      expect(res.status, v).toBe(want);
      if (want === 101) expect(await bye(res)).toEqual([{ t: "bye", reason: "revoked" }, 4000]);
      if (want === 429) expect(res.headers.get("Retry-After")).toBe("60");
    }
    expect((await servePeople(WS, req("GET", UP), fakeDeps({ slot: false }).deps, B, `${A}~${root}`)).status).toBe(429);
  });

  it("json with a late vouch: no slot for any proof; A vouches, uncounted, only when the call asks", async () => {
    const { deps, seen } = fakeDeps();
    const root = await mintLinkToken(K.link, A, LINK);
    const res = await servePeople(API, req("POST"), deps, B, `${A}~${root}`);
    expect([res.status, await res.json()]).toEqual([200, { checked: true }]);
    expect([res.headers.get("Access-Control-Allow-Origin"), res.headers.get("Cache-Control")]).toEqual([
      "*",
      "no-store",
    ]);
    const view = await mintViewToken(K.view, B, { kind: "member", mid: MID });
    expect((await servePeople(API, req("POST"), deps, B, view.token)).status).toBe(200);
    expect(seen).toEqual([`vouch ${A}->${B}`, `canUpload ${B} follow`, `canUpload ${B} view`]);
    expect((await servePeople(API, req("POST"), fakeDeps({ vouch: "not_found" }).deps, B, `${A}~${root}`)).status).toBe(
      404,
    );
    for (const bad of [`${LINK}.AAAAAAAAAAAAAAAAAAAAAA`, "garbage", ""])
      expect((await servePeople(API, req("POST"), deps, B, bad)).status, bad).toBe(401);
    expect((await servePeople(API, req("GET"), deps, B, "")).status).toBe(405);
  });

  it("text: a bad token with a bad query is 400; a real one takes its slot first; a follow takes A's slot and vouch first", async () => {
    const link = await mintLinkToken(K.link, B, LINK);
    const { deps, seen } = fakeDeps();
    const at = (q: string, method = "GET") => new Request(`https://s.test/x${q}`, { method });
    expect((await servePeople(INDEX_MD, at("?part=x"), deps, B, "bad")).status).toBe(400);
    expect(seen).toEqual([]);
    const bad = await servePeople(INDEX_MD, at("?part=x"), deps, B, link);
    expect([bad.status, await bad.text()]).toEqual([
      400,
      "Bad query. index.md takes part=page, part=data or after=<document path>.",
    ]);
    expect(seen).toEqual([`slot ${B} link read`]);
    const m = await servePeople(INDEX_MD, at("", "PUT"), deps, B, link);
    expect([m.status, m.headers.get("Allow")]).toEqual([405, "GET, HEAD"]);
    const owner = await mintOwnerToken(K.link, B, MID);
    expect((await servePeople(INDEX_MD, at(""), deps, B, owner.token)).status).toBe(404);
    const rootOwner = await mintOwnerToken(K.link, A, MID);
    expect((await servePeople(INDEX_MD, at(""), deps, B, `${A}~${rootOwner.token}`)).status).toBe(404);
    const root = await mintLinkToken(K.link, A, LINK);
    const ok = await servePeople(INDEX_MD, at("", "HEAD"), deps, B, `${A}~${root}`);
    expect([ok.status, ok.headers.get("Content-Type"), await ok.text()]).toEqual([
      200,
      "text/plain; charset=utf-8",
      "",
    ]);
    expect([
      ok.headers.get("Content-Security-Policy"),
      ok.headers.get("Vary"),
      bad.headers.get("Cache-Control"),
    ]).toEqual(["sandbox; default-src 'none'", "Accept", "no-store"]);
    expect(seen.slice(1)).toEqual([`slot ${A} link follow`, `vouch ${A}->${B} counted`, `agentView ${B} follow`]);
    const head = await servePeople(INDEX_MD, at("", "HEAD"), deps, B, link);
    expect([head.status, await head.text()]).toEqual([200, ""]);
    const shell = await servePeople(SHARE, at(""), deps, B, "bad");
    // The shell page keeps its own headers: no profile of a text route goes on it.
    expect([await shell.text(), shell.headers.get("Content-Security-Policy")]).toEqual([SHELL_PAGE, null]);
    expect(SHARE.profile.Vary).not.toBe(INDEX_MD.profile.Vary);
  });

  it("page: HEAD stops after the MAC; a link asks with its preview budget, a follow with A's; refusals are the shell", async () => {
    const link = await mintLinkToken(K.link, B, LINK);
    const { deps, seen } = fakeDeps();
    const head = await servePeople(TITLE, req("HEAD"), deps, B, link);
    expect([head.status, head.headers.get("Cache-Control")]).toEqual([200, "no-store"]);
    expect(seen).toEqual([]);
    expect(await (await servePeople(TITLE, req("GET"), deps, B, link)).text()).toContain("<title>T</title>");
    const root = await mintLinkToken(K.link, A, LINK);
    expect(await (await servePeople(TITLE, req("GET"), deps, B, `${A}~${root}`)).text()).toContain("<title>T</title>");
    expect(seen).toEqual([
      `slot ${B} link preview`,
      `agentView ${B} link preview`,
      `slot ${A} link follow`,
      `vouch ${A}->${B} counted`,
      `agentView ${B} follow`,
    ]);
    const refused = await servePeople(TITLE, req("GET"), fakeDeps({ slot: false }).deps, B, link);
    expect([refused.status, await refused.text()]).toEqual([200, SHELL_PAGE]);
  });
});
