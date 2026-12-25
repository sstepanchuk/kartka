// Route goldens (P0.3): `/<id>/<token>/data.json` and `/<id>/<token>/index.md` for every token kind and refusal,
// their queries, methods and HEAD, both 429 sources, a DO that does not answer, and the 500 profile. The order
// rules are checked here as well as pinned: a bad token takes no slot and reaches no DO; a real token with a bad
// query takes its slot, then 400, and reaches no DO.

import { beforeAll, describe, expect, it } from "vitest";
import {
  advance,
  brokenKeys,
  CURL,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  MARKDOWN,
  noOrphans,
  req,
  Scrub,
  send,
  Table,
  type Rig,
} from "./harness.ts";
import { Ids } from "./seed.ts";
import { KINDS_TABLES, type PathRecipe } from "./rows.ts";
import { answerOf, FORGED, kinds, makeWorld, type World } from "./world.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("people-data.");

let rig: Rig;
let w: World;

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  w = await makeWorld(new Ids("pd"), scrub);
});

/**
 * The requests of one kinds table (rows.ts: each names its row of ROUTES), each sent once per token kind. Every bad
 * kind, an owner token included (item B2), answers exactly as a forged token does (decision 119).
 */
async function matrix(t: Table, routes: readonly PathRecipe[]): Promise<void> {
  const answers = new Map<string, string[]>();
  const all = await kinds(w);
  for (const k of all) {
    for (const r of routes) {
      const s = await send(
        rig,
        `${r.name} · ${k.name}`,
        req(`/${k.card.id}/${k.token}/${r.path}`, { method: r.method ?? "GET", headers: r.headers }),
      );
      t.add(s.lines);
      answers.set(`${r.name} · ${k.name}`, answerOf(s.lines));
      if (k.bad) {
        expect(rig.rec.slots, `${r.name} · ${k.name}: a bad token takes no slot`).toEqual([]);
        expect(rig.rec.do, `${r.name} · ${k.name}: a bad token reaches no DO`).toEqual([]);
      }
    }
  }
  for (const k of all.filter((x) => x.bad)) {
    for (const r of routes)
      expect(answers.get(`${r.name} · ${k.name}`), `${r.name} · ${k.name}`).toEqual(
        answers.get(`${r.name} · ${FORGED}`),
      );
  }
}

describe("data.json", () => {
  it("every token kind × GET, HEAD and a bad query", async () => {
    advance(61_000);
    const t = new Table(
      "people-data.data-json.kinds",
      "GET|HEAD /<id>/<token>/data.json for every token kind (world.ts).",
    );
    await matrix(t, KINDS_TABLES["people-data.data-json.kinds"]);
    await t.check();
  });

  it("queries, methods, ids, both 429 sources, a DO that throws, the 500", async () => {
    advance(61_000);
    const t = new Table(
      "people-data.data-json.edges",
      "data.json: each query, the methods, bad ids, the rate limits and the error profiles.",
    );
    const a = w.a.id;
    const tok = w.links.data.token;
    const path = (q: string) => `/${a}/${tok}/data.json${q}`;
    for (const q of [
      "?collection=items",
      "?collection=items&since=0",
      "?since=1",
      "?after=items/bread",
      "?collection=items&after=items/bread",
      "?x=1",
    ]) {
      t.add((await send(rig, `query ${q}`, req(path(q), { headers: CURL }))).lines);
    }
    for (const q of [
      "?collection=items&collection=notes",
      "?since=01",
      "?since=-1",
      "?since=99999999999999999",
      "?after=nope",
      "?collection=a/b",
      "?collection=",
    ]) {
      const s = await send(rig, `bad query ${q}`, req(path(q), { headers: CURL }));
      t.add(s.lines);
      expect(rig.rec.slots.length, `${q}: a real token takes its slot before the 400`).toBe(1);
      expect(rig.rec.do, `${q}: no DO for a bad query`).toEqual([]);
    }
    const bad = `/${a}/${w.links.view.id}.AAAAAAAAAAAAAAAAAAAAAA/data.json`;
    t.add((await send(rig, "bad token with a bad query", req(`${bad}?since=x`, { headers: CURL }))).lines);
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS"])
      t.add((await send(rig, `method ${m}`, req(path(""), { method: m, headers: CURL }))).lines);
    t.add((await send(rig, "bad id", req(`/NOT-AN-ID/${tok}/data.json`, { headers: CURL }))).lines);
    t.add(
      (await send(rig, "bad id, HEAD", req(`/NOT-AN-ID/${tok}/data.json`, { method: "HEAD", headers: CURL }))).lines,
    );
    t.add((await send(rig, "id of no card", req(`/rtpd99999999/${tok}/data.json`, { headers: CURL }))).lines);
    t.add(
      (
        await send(
          rig,
          "Access assertion on a people route changes nothing",
          req(bad, { headers: { ...CURL, "Cf-Access-Jwt-Assertion": "x.y.z" } }),
        )
      ).lines,
    );

    // 429 from the binding: the slot is refused, no DO; a follow's slot is A's follow budget.
    const rk = w.links.rate;
    rig.full.add(`<A>:l:<A.rate#id>`);
    t.add(
      (await send(rig, "429 from the binding (link)", req(`/${a}/${rk.token}/data.json`, { headers: CURL }))).lines,
    );
    t.add(
      (
        await send(
          rig,
          "429 from the binding (link), HEAD",
          req(`/${a}/${rk.token}/data.json`, { method: "HEAD", headers: CURL }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "429 from the binding with a bad query",
          req(`/${a}/${rk.token}/data.json?since=x`, { headers: CURL }),
        )
      ).lines,
    );
    rig.full.add(`<A>:f:l:<A.rate#id>`);
    t.add(
      (
        await send(
          rig,
          "429 from the binding (follow A~A.rate on B)",
          req(`/${w.b.id}/${a}~${rk.token}/data.json`, { headers: CURL }),
        )
      ).lines,
    );
    rig.full.clear();
    // A binding error lets the request through.
    rig.bindingThrows.on = true;
    t.add(
      (
        await send(
          rig,
          "binding error lets it through",
          req(`/${a}/${rk.token}/data.json?collection=notes`, { headers: CURL }),
        )
      ).lines,
    );
    rig.bindingThrows.on = false;

    // 429 from the DO's strict count: 60 calls in the window pass, the 61st is refused (the reads budget).
    const rb = w.links.rateB;
    for (let i = 0; i < 59; i++) {
      const s = await send(
        rig,
        "fill",
        req(`/${w.b.id}/${rb.token}/data.json?collection=none`, { method: "HEAD", headers: CURL }),
      );
      expect(s.status).toBe(200);
    }
    t.add(
      (
        await send(
          rig,
          "the 60th call of the window passes",
          req(`/${w.b.id}/${rb.token}/data.json?collection=none`, { headers: CURL }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "429 from the DO's strict count (61st)",
          req(`/${w.b.id}/${rb.token}/data.json`, { headers: CURL }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "429 from the DO's strict count, index.md shares the reads budget",
          req(`/${w.b.id}/${rb.token}/index.md`, { headers: CURL }),
        )
      ).lines,
    );
    // The follow budget is A's strict count in vouch: fill A.rate's follow budget through B.
    for (let i = 0; i < 59; i++) {
      const s = await send(
        rig,
        "fill",
        req(`/${w.b.id}/${a}~${rk.token}/data.json?collection=none`, { method: "HEAD", headers: CURL }),
      );
      expect(s.status).toBe(200);
    }
    t.add(
      (
        await send(
          rig,
          "follow: the 60th call of A's follow budget passes",
          req(`/${w.b.id}/${a}~${rk.token}/data.json?collection=none`, { headers: CURL }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "follow: 429 from A's strict count (61st)",
          req(`/${w.b.id}/${a}~${rk.token}/data.json`, { headers: CURL }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "follow: A's own reads budget is apart",
          req(`/${a}/${rk.token}/data.json?collection=none`, { headers: CURL }),
        )
      ).lines,
    );

    // A DO that throws: 502.
    rig.failing.add(`${a}.dataJson`);
    t.add((await send(rig, "502: A's DO throws on dataJson", req(path(""), { headers: CURL }))).lines);
    t.add((await send(rig, "502: HEAD", req(path(""), { method: "HEAD", headers: CURL }))).lines);
    rig.failing.clear();
    rig.failing.add(`${a}.vouch`);
    t.add(
      (
        await send(
          rig,
          "502: A's DO throws on vouch (follow)",
          req(`/${w.b.id}/${a}~${w.links.view.token}/data.json`, { headers: CURL }),
        )
      ).lines,
    );
    rig.failing.clear();
    rig.failing.add(`${w.b.id}.dataJson`);
    t.add(
      (
        await send(
          rig,
          "502: B's DO throws on dataJson (follow)",
          req(`/${w.b.id}/${a}~${w.links.view.token}/data.json`, { headers: CURL }),
        )
      ).lines,
    );
    rig.failing.clear();
    // An exception on the route: the router's 500 with the code headers.
    t.add(
      (await send(rig, "500: every HMAC throws", req(path(""), { headers: CURL }), { env: brokenKeys(rig) })).lines,
    );
    await t.check();
  });
});

describe("index.md", () => {
  it("every token kind × GET, HEAD and a bad query", async () => {
    advance(61_000);
    const t = new Table(
      "people-data.index-md.kinds",
      "GET|HEAD /<id>/<token>/index.md for every token kind (world.ts), as markdown.",
    );
    await matrix(t, KINDS_TABLES["people-data.index-md.kinds"]);
    await t.check();
  });

  it("parts, types, methods, ids, both 429 sources, a DO that throws, the 500", async () => {
    advance(61_000);
    const t = new Table(
      "people-data.index-md.edges",
      "index.md: each part, the content type by Accept, methods, ids, the limits and the error profiles.",
    );
    const a = w.a.id;
    const tok = w.links.data.token;
    const path = (q: string) => `/${a}/${tok}/index.md${q}`;
    for (const q of ["?part=page", "?part=data", "?after=items/bread", "?part=data&after=items/bread", "?x=1"]) {
      t.add((await send(rig, `part ${q}`, req(path(q), { headers: MARKDOWN }))).lines);
    }
    for (const accept of [
      "text/plain",
      "*/*",
      "text/html, text/markdown;q=0.9",
      "text/markdown;q=0.5, text/html;q=0.5",
    ]) {
      t.add(
        (
          await send(
            rig,
            `Accept: ${accept}`,
            req(path("?part=data&after=items/milk"), { headers: { Accept: accept } }),
          )
        ).lines,
      );
    }
    for (const q of [
      "?part=page&after=items/bread",
      "?part=data&part=page",
      "?after=a&after=b",
      "?after=nope",
      "?part=",
    ]) {
      const s = await send(rig, `bad query ${q}`, req(path(q), { headers: MARKDOWN }));
      t.add(s.lines);
      expect(rig.rec.slots.length, `${q}: a real token takes its slot before the 400`).toBe(1);
      expect(rig.rec.do, `${q}: no DO for a bad query`).toEqual([]);
    }
    const bad = `/${a}/${w.links.view.id}.AAAAAAAAAAAAAAAAAAAAAA/index.md`;
    t.add((await send(rig, "bad token with a bad query", req(`${bad}?part=x`, { headers: MARKDOWN }))).lines);
    t.add(
      (
        await send(
          rig,
          "bad follow token with a bad query",
          req(`/${w.b.id}/${a}~${w.links.view.id}.AAAAAAAAAAAAAAAAAAAAAA/index.md?part=x`, { headers: MARKDOWN }),
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "real follow token with a bad query (slot, then 400, no vouch)",
          req(`/${w.b.id}/${a}~${w.links.view.token}/index.md?part=x`, { headers: MARKDOWN }),
        )
      ).lines,
    );
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS"])
      t.add((await send(rig, `method ${m}`, req(path(""), { method: m, headers: MARKDOWN }))).lines);
    t.add((await send(rig, "bad id", req(`/NOT-AN-ID/${tok}/index.md`, { headers: MARKDOWN }))).lines);
    t.add((await send(rig, "id of no card", req(`/rtpd99999999/${tok}/index.md`, { headers: MARKDOWN }))).lines);

    const rk = w.links.rate;
    rig.full.add(`<A>:l:<A.rate#id>`);
    t.add(
      (await send(rig, "429 from the binding (link)", req(`/${a}/${rk.token}/index.md`, { headers: MARKDOWN }))).lines,
    );
    t.add(
      (
        await send(
          rig,
          "429 from the binding with a bad query",
          req(`/${a}/${rk.token}/index.md?part=x`, { headers: MARKDOWN }),
        )
      ).lines,
    );
    rig.full.add(`<A>:f:l:<A.rate#id>`);
    t.add(
      (
        await send(
          rig,
          "429 from the binding (follow A~A.rate on B)",
          req(`/${w.b.id}/${a}~${rk.token}/index.md`, { headers: MARKDOWN }),
        )
      ).lines,
    );
    rig.full.clear();

    rig.failing.add(`${a}.agentView`);
    t.add((await send(rig, "502: A's DO throws on agentView", req(path(""), { headers: MARKDOWN }))).lines);
    rig.failing.clear();
    rig.failing.add(`${a}.vouch`);
    t.add(
      (
        await send(
          rig,
          "502: A's DO throws on vouch (follow)",
          req(`/${w.b.id}/${a}~${w.links.view.token}/index.md`, { headers: MARKDOWN }),
        )
      ).lines,
    );
    rig.failing.clear();
    t.add(
      (await send(rig, "500: every HMAC throws", req(path(""), { headers: MARKDOWN }), { env: brokenKeys(rig) })).lines,
    );
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(rig, "people-data.data-json.edges", "bad id", () =>
      req(`/NOT-AN-ID/${w.links.data.token}/data.json`, { headers: CURL }),
    );
  });
});
