import { sleep, until } from "../cdp.ts";
import { topScript } from "../fixtures.ts";
import { linksInit } from "../harness/imports.ts";
import { A, B, C, OLD_OWNER, OWNER, OWNER_EMAIL, REV1, STRANGER_EMAIL } from "../harness/probe.ts";
import { check, noExceptions, opened } from "../harness/run.ts";
import {
  cardSrc,
  hist,
  noLeak,
  openDeck,
  reloadTop,
  shown,
  sockets,
  stateOf,
  statusOf,
  topAddr,
} from "../harness/tab.ts";
import type { LinksAsked, TokenAsked } from "../servers/edge.ts";
import type { Pair } from "../servers/pair.ts";

/** The token requests the edge saw (a call, so a check on one count does not narrow the next). */
const mints = (pair: Pair): TokenAsked[] => pair.log.mints;

/**
 * The owner's addresses (decisions 118 and 128): an old owner path (an old bookmark) is a dead link, and its token
 * never runs (item B3); a token request that gets 404 is "This link doesn't work." with no button; a page of another
 * site cannot get the token; a traversal to a signed-in address of another root reloads, and the page maps it.
 */
export async function caseOwnerAddress(pair: Pair, notes: string[]): Promise<string> {
  // An old owner path, as a bookmark from before decision 118 has it (item B3, decision 124 Q4 b: a deliberate update of
  // this case, which checked the server's 302 to /open). The server serves the shell page there, and the page shows the
  // link holder's end screen: the path's token never runs (no socket, no token request), and nothing is written.
  const GONE = "This link doesn't work. Ask the person who shared it for a new link.";
  const gone: string[] = [];
  for (const old of [`/${A}/${OLD_OWNER}/#a010`, `/${B}/${A}~${OLD_OWNER}/`]) {
    const t = await pair.tab();
    opened.push(t);
    await t.send("Page.addScriptToEvaluateOnNewDocument", {
      source: topScript({
        cards: {
          [A]: { rev: REV1, level: "owner", docs: [], token: OLD_OWNER },
          [B]: { rev: REV1, level: "data", docs: [], token: `${A}~${OLD_OWNER}` },
        },
        strict: true,
        secrets: [OLD_OWNER],
      }),
    });
    pair.log.mints.splice(0);
    await t.navigate(`${pair.shell}${old}`);
    await until(`the end screen at ${old}`, async () => (await statusOf(t)) === GONE, 5000);
    await sleep(500);
    check((await stateOf(t)) === "link", `data-state at ${old}: ${await stateOf(t)}`);
    check((await t.eval<number>("window.__probe.sockets.length")) === 0, `a socket at ${old}`);
    check(mints(pair).length === 0, `a token request at ${old}: ${JSON.stringify(pair.log.mints)}`);
    const writes = (await hist(t)).filter((h) => h[0] === "replaceState" || h[0] === "pushState");
    check(writes.length === 0, `history calls at ${old}: ${JSON.stringify(writes.map((h) => [h[0], h[3]]))}`);
    const at = await t.eval<string>("location.pathname + location.search + location.hash");
    check(at === old, `the address at ${old}: ${at}`);
    check(
      (await t.eval<number>(`document.querySelectorAll("#stage iframe, #status button").length`)) === 0,
      `a frame or a button at ${old}`,
    );
    noExceptions(t, notes);
    gone.push(at);
    await t.close();
  }

  const tab = await openDeck(pair, {
    root: OWNER,
    before: true,
    cards: { [C]: { rev: REV1, level: "data", docs: [], token: OWNER } },
  });
  pair.log.mints.splice(0);
  // A traversal to a signed-in address of another root (decision 128: `/<id>`, no slug, as a switched card has it):
  // the page holds no token for it, so it reloads there, and the shell page asks the sign-in entry for the token.
  await tab.eval(
    `history.pushState({ kartka: 1, c: ${JSON.stringify(C)}, i: 0, h: "", r: "zzzzzzzz" }, "", "/${C}"), 1`,
  );
  await tab.eval(
    `history.pushState({ kartka: 1, c: ${JSON.stringify(A)}, i: 0, h: "", r: "yyyyyyyy" }, "", "/${A}"), 1`,
  );
  const load1 = await tab.eval<string>("window.__probe.loadId");
  const h2 = await tab.history();
  await tab.eval("history.back(), 1");
  await until("the reload at C", async () => {
    const now = await tab.eval<string | undefined>("window.__probe?.loadId").catch(() => undefined);
    return typeof now === "string" && now !== load1;
  });
  await shown(tab, cardSrc(C));
  // The shell shows the card's slug once it has access (decision 128): C's seeded title is "Card C".
  check((await topAddr(tab)) === `/card-c-${C}`, `the address after the reload: ${await topAddr(tab)}`);
  const h3 = await tab.history();
  check(
    h3.urls.length === h2.urls.length && h3.index === h2.index - 1,
    `the reload changed the entries: ${h2.index}/${h2.urls.length} -> ${h3.index}/${h3.urls.length}`,
  );
  const m2 = pair.log.mints.splice(0);
  check(
    m2.length === 1 && m2[0]!.url === `/open/${C}` && m2[0]!.site === "same-origin",
    `the token requests at C: ${JSON.stringify(m2)}`,
  );
  const minted = await tab.eval<string[]>("window.__probe.minted");
  check(
    minted.length === 1 && (await sockets(tab, C)).at(-1)?.token === minted[0],
    `C's socket has not the owner token the Worker gave: ${JSON.stringify(minted)}`,
  );
  await noLeak(tab, OWNER);
  noExceptions(tab, notes);
  await tab.close();

  // The token request fails: the page came for the owner, but Access lets its token request through as someone who is
  // no member (the session changed in between), so the Worker answers 404. Since decision 128 a copied signed-in
  // address can reach anyone, so a 404 is "This link doesn't work." with no button (Sign in again would lead only to
  // the Worker's plain 404); a reload with access opens the card.
  pair.edge.tokenAs = STRANGER_EMAIL;
  const t2 = await pair.tab();
  opened.push(t2);
  let ended: string | null = null;
  try {
    await t2.send("Page.addScriptToEvaluateOnNewDocument", {
      source: topScript({
        cards: { [A]: { rev: REV1, level: "owner", docs: [], token: OWNER } },
        strict: true,
        secrets: [OWNER],
      }),
    });
    await t2.navigate(`${pair.shell}/open/${A}`);
    ended = await until("This link doesn't work", async () => {
      const t = await statusOf(t2);
      return t !== null && t.startsWith("This link") ? t : null;
    });
    check(ended === "This link doesn't work.", `the status: ${ended}`);
    check((await stateOf(t2)) === "link", `data-state at the 404: ${await stateOf(t2)}`);
    check((await t2.eval<number>(`document.querySelectorAll("#status button").length`)) === 0, "a button at the 404");
    check((await t2.eval<number>("window.__probe.sockets.length")) === 0, "a socket without a token");
    await sleep(1000);
    check(mints(pair).length === 1, `it asked again by itself: ${JSON.stringify(pair.log.mints)}`);
  } finally {
    pair.edge.tokenAs = OWNER_EMAIL;
  }
  await reloadTop(t2);
  await shown(t2, cardSrc(A));
  check((await statusOf(t2)) === null, "the status stays after the reload");
  check((await stateOf(t2)) === "live", `data-state with the card: ${await stateOf(t2)}`);
  const m3 = pair.log.mints.splice(0);
  check(
    m3.length === 2 && m3[0]!.answered === 404 && m3[1]!.answered === 200,
    `the token requests: ${JSON.stringify(m3)}`,
  );
  noExceptions(t2, notes);

  // A page of another site asks the owner address with the header: the browser sends a preflight, which gets no CORS
  // answer, so the request with the header never goes; a request without it gets the shell page, which holds no token.
  const t3 = await pair.tab();
  opened.push(t3);
  await t3.navigate(`${pair.other}/cross.html`);
  const got = await t3.eval<string>(
    `fetch(${JSON.stringify(`${pair.shell}/open/${A}`)}, { headers: { "Kartka-Request": "owner-token" }, credentials: "include" }).then((r) => "status " + r.status, (e) => "error " + e.name)`,
  );
  const plain = await t3.eval<string>(
    `fetch(${JSON.stringify(`${pair.shell}/open/${A}`)}, { mode: "no-cors", credentials: "include" }).then((r) => r.type, (e) => "error " + e.name)`,
  );
  check(got.startsWith("error"), `a cross-site request with the header: ${got}`);
  check(mints(pair).length === 0, `a cross-site request reached the token answer: ${JSON.stringify(pair.log.mints)}`);
  notes.push(
    `another site: the request with the header ends in "${got}" (a preflight); one without it is "${plain}" (the shell page)`,
  );
  return `an old owner path (${gone.length} forms) shows "${GONE}" with no socket, no token request and no history write; a traversal to /${C} of another root reloads there and asks /open/${C} once; a token request that gets 404 shows "${ended}" with no button and asks nothing by itself, and a reload with access opens the card; another site cannot get the token`;
}

/**
 * The share panel's link request (decision 120): the headers that a same-origin fetch from the shell page sends. The
 * page has `Referrer-Policy: no-referrer`, as the Worker serves it. The Worker refuses a POST without the shell's
 * Origin, so the probe records the Origin, Sec-Fetch-Site and Referer that the server receives for the panel's init
 * (share/links.ts linksInit, `referrerPolicy: "strict-origin"`), for the same init without that option, and for both in
 * mode `same-origin`, where the Fetch standard asks for `Origin: null` under no-referrer. Only the panel's init must
 * pass; the others are facts for docs/DEV.md (Chrome 156 sent the real Origin in all four).
 */
export async function caseLinksRequest(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair, { root: OWNER });
  pair.log.links.splice(0);
  const policy = await tab.eval<string | null>(
    `fetch(location.href, { cache: "no-store" }).then((r) => r.headers.get("Referrer-Policy"), () => null)`,
  );
  check(policy === "no-referrer", `the shell page's Referrer-Policy: ${policy}`);
  const create = { op: "create", person: "Ann", level: "view" } as const;
  const { referrerPolicy: _p, ...plain } = linksInit(create);
  const variants: [string, RequestInit][] = [
    ["GET, the panel's init", linksInit()],
    ["POST, the panel's init (strict-origin)", linksInit(create)],
    ["POST, no referrerPolicy (the page's no-referrer)", plain],
    ["POST, mode same-origin, no referrerPolicy", { ...plain, mode: "same-origin" }],
    ["POST, mode same-origin, strict-origin", { ...linksInit(create), mode: "same-origin" }],
  ];
  const seen: (LinksAsked & { what: string; status: number | string })[] = [];
  for (const [what, init] of variants) {
    const status = await tab.eval<number | string>(
      `fetch(${JSON.stringify(`/open/${A}`)}, ${JSON.stringify(init)}).then((r) => r.status, (e) => "error " + e.name)`,
    );
    const got = pair.log.links.splice(0);
    check(got.length === 1, `${what}: ${got.length} requests reached the server`);
    seen.push({ what, status, ...got[0]! });
    notes.push(
      `${what}: Origin ${got[0]!.origin ?? "(none)"}, Sec-Fetch-Site ${got[0]!.site ?? "(none)"}, Referer ${got[0]!.referer ?? "(none)"} -> ${status}`,
    );
  }
  const [get, panel, noOption, sameNull, sameStrict] = seen as [
    (typeof seen)[0],
    (typeof seen)[0],
    (typeof seen)[0],
    (typeof seen)[0],
    (typeof seen)[0],
  ];
  check(get.origin === null && get.site === "same-origin" && get.status === 200, `the GET: ${JSON.stringify(get)}`);
  check(
    panel.origin === pair.shell && panel.site === "same-origin" && panel.status === 200,
    `the panel's POST: ${JSON.stringify(panel)}`,
  );
  check(panel.referer === `${pair.shell}/`, `the panel's POST sends the origin alone as Referer: ${panel.referer}`);
  check(
    sameStrict.origin === pair.shell && sameStrict.status === 200,
    `mode same-origin with strict-origin: ${JSON.stringify(sameStrict)}`,
  );
  // The two variants without the option: recorded, not checked. A browser that follows the standard to the letter
  // sends `Origin: null` in mode same-origin; the server must then refuse it.
  for (const v of [noOption, sameNull])
    check(v.origin === pair.shell ? v.status === 200 : v.status === 404, `${v.what}: ${JSON.stringify(v)}`);
  noExceptions(tab, notes);
  await tab.close();
  return (
    `GET: no Origin, same-origin; the panel's POST: Origin ${panel.origin}, Referer ${panel.referer}; ` +
    `without referrerPolicy: Origin ${noOption.origin ?? "(none)"} (${noOption.status}); mode same-origin: Origin ${sameNull.origin ?? "(none)"} (${sameNull.status}), with strict-origin ${sameStrict.origin ?? "(none)"}`
  );
}
