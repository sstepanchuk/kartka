// Route goldens (P0.3): the share URL `/<id>/<token>/` (src/index.ts) for every token kind: the shell
// for a browser (no HMAC, no DO), an old owner path as a dead link (item B3), the preview title for a bot (GET takes
// the preview budget, HEAD takes no slot and no DO), and the text view for an agent. Then the negotiation rules, the
// title's escaping, the limits and the error profiles.

import { beforeAll, describe, expect, it } from "vitest";
import {
  advance,
  BOT,
  brokenKeys,
  CHROME,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  indexEtag,
  makeRig,
  MARKDOWN,
  NAVIGATE,
  noOrphans,
  req,
  Scrub,
  send,
  shellIndex,
  Table,
  type Bodies,
  type Rig,
} from "./harness.ts";
import { card, Ids, link, type Card, type Link } from "./seed.ts";
import { KINDS_TABLES, recipe } from "./rows.ts";
import { answerOf, FORGED, kinds, makeWorld, type World } from "./world.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("people-page.");

let rig: Rig;
let w: World;
let bodies: Bodies;
let ids: Ids;

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  ids = new Ids("pp");
  w = await makeWorld(ids, scrub);
  bodies = await shellIndex(scrub);
});

/** The share URL's requests (rows.ts): the browser's shell, ROUTES.title for a bot, ROUTES.share_view for an agent. */
const PAGE = KINDS_TABLES["people-page.kinds"];

describe("the share URL", () => {
  it("every token kind × browser, bot and agent", async () => {
    advance(61_000);
    const t = new Table(
      "people-page.kinds",
      "GET|HEAD /<id>/<token>/ for every token kind (world.ts), as a browser, a preview bot and an agent.",
    );
    const answers = new Map<string, string[]>();
    const all = await kinds(w);
    for (const k of all) {
      for (const r of PAGE) {
        const s = await send(
          rig,
          `${r.name} · ${k.name}`,
          req(`/${k.card.id}/${k.token}/${r.path}`, { method: r.method ?? "GET", headers: r.headers }),
          { bodies },
        );
        t.add(s.lines);
        answers.set(`${r.name} · ${k.name}`, answerOf(s.lines));
        if (r.name.startsWith("browser")) {
          expect(rig.rec.slots, `${r.name} · ${k.name}: the shell takes no slot`).toEqual([]);
          expect(rig.rec.do, `${r.name} · ${k.name}: the shell asks no DO`).toEqual([]);
        }
        if (r.name === "bot HEAD (title)") {
          expect(rig.rec.slots, `${k.name}: the title HEAD takes no slot`).toEqual([]);
          expect(rig.rec.do, `${k.name}: the title HEAD asks no DO`).toEqual([]);
        }
        if (k.bad) {
          expect(rig.rec.slots, `${r.name} · ${k.name}: a bad token takes no slot`).toEqual([]);
          expect(rig.rec.do, `${r.name} · ${k.name}: a bad token reaches no DO`).toEqual([]);
        }
      }
    }
    // Every bad kind, an owner token included (item B2), answers exactly as a forged token does (decision 119).
    for (const k of all.filter((x) => x.bad)) {
      for (const r of PAGE)
        expect(answers.get(`${r.name} · ${k.name}`), `${r.name} · ${k.name}`).toEqual(
          answers.get(`${r.name} · ${FORGED}`),
        );
    }
    await t.check();
  });

  it("old owner paths: the answer of a dead link (item B3)", async () => {
    advance(61_000);
    const t = new Table(
      "people-page.owner-paths",
      "An owner-shaped token in the path (an owner page before decision 118) answers exactly as a dead link does (item B3): no redirect, no MAC check, no DO.",
    );
    const { a, b } = w;
    const shaped = "oAAAAAAAA.99999999999.AAAAAAAAAAAAAAAAAAAAAA";
    w.scrub.add(shaped, "<owner-shaped>");
    // A dead link of the same path form: a forged link token in the owner token's place.
    const dead = `${w.links.view.id}.AAAAAAAAAAAAAAAAAAAAAA`;
    const cases: [string, string][] = [
      ["owner-shaped, no MAC check", `/${a.id}/${shaped}/`],
      ["owner-shaped, no last slash", `/${a.id}/${shaped}`],
      ["follow with an owner-shaped root", `/${b.id}/${a.id}~${shaped}/`],
      ["follow from its own card (B~owner on B)", `/${b.id}/${b.id}~${shaped}/`],
      ["owner-shaped, with a query and a fragment", `/${a.id}/${shaped}/?x=1#frag`],
    ];
    for (const [name, path] of cases) {
      for (const r of ["browser GET", "browser HEAD", "bot GET (title)", "agent GET (markdown)"].map((n) =>
        recipe("people-page.kinds", n),
      )) {
        const init = { method: r.method ?? "GET", headers: r.headers };
        const s = await send(rig, `${r.name} · ${name}`, req(path, init), { bodies });
        t.add(s.lines);
        expect([rig.rec.slots, rig.rec.do], `${r.name} · ${name}: no slot, no DO`).toEqual([[], []]);
        const control = await send(rig, "a dead link", req(path.replace(shaped, dead), init), { bodies });
        expect(answerOf(s.lines), `${r.name} · ${name}`).toEqual(answerOf(control.lines));
      }
    }
    await t.check();
  });

  it("negotiation, methods, title escaping, limits and errors", async () => {
    advance(61_000);
    const t = new Table(
      "people-page.edges",
      "The share URL: the detection rules, methods, the title's escaping, the limits and the error profiles.",
    );
    const { a, b } = w;
    const tok = w.links.view.token;
    const page = `/${a.id}/${tok}/`;
    const agents: [string, Record<string, string>, string?][] = [
      ["?view=app wins over markdown", MARKDOWN, "?view=app"],
      ["?view=x&view=app", MARKDOWN, "?view=x&view=app"],
      ["no last slash, markdown", MARKDOWN],
      ["markdown with a bad q is not markdown", { Accept: "text/markdown;q=2", "User-Agent": "curl/8.7.1" }],
      ["markdown below html", { Accept: "text/html, text/markdown;q=0.5", "User-Agent": CHROME }],
      ["text/x-markdown", { Accept: "text/x-markdown", "User-Agent": CHROME }],
      ["a navigation with markdown still gets markdown", { ...NAVIGATE, Accept: "text/markdown" }],
      ["navigate without dest is not a browser signal", { "Sec-Fetch-Mode": "navigate", "User-Agent": CHROME }],
      ["Claude-User (an AI chat's fetcher): plain", { "User-Agent": "Mozilla/5.0 (compatible; Claude-User/1.0)" }],
      ["Claude-User driving a browser (Claude-Agent): shell", { "User-Agent": "Mozilla/5.0 Claude-User Claude-Agent" }],
      ["a bot token wins over a fetcher token", { "User-Agent": "Slackbot Claude-User" }],
      ["facebookexternalhit (iMessage)", { "User-Agent": "facebookexternalhit/1.1" }],
      ["an unknown Mozilla agent: shell", { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64)" }],
      ["no User-Agent at all: plain", {}],
    ];
    for (const [name, headers, query] of agents) {
      const path = name.startsWith("no last slash") ? page.slice(0, -1) : `${page}${query ?? ""}`;
      t.add((await send(rig, name, req(path, { headers }), { bodies })).lines);
    }
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS"])
      t.add((await send(rig, `method ${m}`, req(page, { method: m, headers: NAVIGATE }), { bodies })).lines);
    const tag = await indexEtag();
    t.add(
      (
        await send(
          rig,
          "browser: If-None-Match goes to ASSETS",
          req(page, { headers: { ...NAVIGATE, "If-None-Match": tag } }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "browser: an old -h1 tag",
          req(page, { headers: { ...NAVIGATE, "If-None-Match": `${tag.slice(0, -1)}-h1"` } }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "browser: Range and If-Modified-Since do not go to ASSETS",
          req(page, {
            headers: { ...NAVIGATE, Range: "bytes=0-10", "If-Modified-Since": "Wed, 01 Jan 2025 00:00:00 GMT" },
          }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "bot: If-None-Match never reaches ASSETS",
          req(page, { headers: { ...BOT, "If-None-Match": tag } }),
          { bodies },
        )
      ).lines,
    );

    // The preview title: escaping and the 200-unit cap.
    const titles: [string, string][] = [
      ["HTML and quotes", `Tom & Jerry <b>"bold"</b> 'single'`],
      ["runs of spaces", "  Many    spaces  here  "],
      ["an entity stays text", "Fish &amp; chips"],
      ["200 units, the DO's and the title's cap", "Long title ".repeat(19).slice(0, 199) + "!"],
      ["Cyrillic", "Хліб і молоко"],
    ];
    for (const [name, title] of titles) {
      const c: Card = await card(ids, w.scrub, `T${titles.findIndex((x) => x[0] === name)}`, { title, docs: false });
      const l: Link = await link(c, w.scrub, "view", "view");
      t.add((await send(rig, `bot title: ${name}`, req(`/${c.id}/${l.token}/`, { headers: BOT }), { bodies })).lines);
    }

    // The limits. A bot: a full binding or a refusing DO gives the plain shell with 200.
    const rk = w.links.rate;
    rig.full.add("<A>:p:l:<A.rate#id>");
    t.add(
      (
        await send(
          rig,
          "bot: the preview budget is full (plain shell)",
          req(`/${a.id}/${rk.token}/`, { headers: BOT }),
          { bodies },
        )
      ).lines,
    );
    rig.full.add("<A>:l:<A.rate#id>");
    t.add(
      (
        await send(rig, "agent: the reads budget is full (429)", req(`/${a.id}/${rk.token}/`, { headers: MARKDOWN }), {
          bodies,
        })
      ).lines,
    );
    rig.full.add("<A>:f:l:<A.rate#id>");
    t.add(
      (
        await send(
          rig,
          "bot through A: A's follow budget is full (plain shell)",
          req(`/${b.id}/${a.id}~${rk.token}/`, { headers: BOT }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "agent through A: A's follow budget is full (429)",
          req(`/${b.id}/${a.id}~${rk.token}/`, { headers: MARKDOWN }),
          { bodies },
        )
      ).lines,
    );
    rig.full.clear();
    // The DO's strict count of the preview budget: 60 titles pass, the 61st gets the plain shell.
    const rb = w.links.rateB;
    for (let i = 0; i < 60; i++) {
      const s = await send(rig, "fill", req(`/${b.id}/${rb.token}/`, { headers: BOT }));
      expect(s.status).toBe(200);
    }
    t.add(
      (
        await send(
          rig,
          "bot: the 61st title of the window (DO strict count): plain shell",
          req(`/${b.id}/${rb.token}/`, { headers: BOT }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "agent: the reads budget is apart from the preview budget",
          req(`/${b.id}/${rb.token}/`, { headers: MARKDOWN }),
          { bodies },
        )
      ).lines,
    );

    rig.failing.add(`${a.id}.agentView`);
    t.add((await send(rig, "bot: A's DO throws (plain shell)", req(page, { headers: BOT }), { bodies })).lines);
    t.add((await send(rig, "agent: A's DO throws (502)", req(page, { headers: MARKDOWN }), { bodies })).lines);
    rig.failing.clear();
    rig.failing.add(`${a.id}.vouch`);
    t.add(
      (
        await send(
          rig,
          "bot through A: A's vouch throws (plain shell)",
          req(`/${b.id}/${a.id}~${tok}/`, { headers: BOT }),
          { bodies },
        )
      ).lines,
    );
    t.add(
      (
        await send(
          rig,
          "agent through A: A's vouch throws (502)",
          req(`/${b.id}/${a.id}~${tok}/`, { headers: MARKDOWN }),
          { bodies },
        )
      ).lines,
    );
    rig.failing.clear();
    const broken = brokenKeys(rig);
    for (const r of ["browser GET", "bot GET (title)", "bot HEAD (title)", "agent GET (markdown)"].map((n) =>
      recipe("people-page.kinds", n),
    )) {
      t.add(
        (
          await send(
            rig,
            `every HMAC throws · ${r.name}`,
            req(page, { method: r.method ?? "GET", headers: r.headers }),
            { env: broken, bodies },
          )
        ).lines,
      );
    }
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(
      rig,
      "people-page.edges",
      "method POST",
      () => req(`/${w.a.id}/${w.links.view.token}/`, { method: "POST", headers: NAVIGATE }),
      { bodies },
    );
  });
});
