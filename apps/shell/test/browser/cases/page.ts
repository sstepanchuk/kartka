// Cases 39 to 42: a card page's own browser APIs, as in a browser. Its outside links (item B7: a click that the page
// did not cancel opens through link.open, also when a page handler stopped it; the frame never follows one natively)
// and its Web Storage (item B24: a top reload keeps both areas, another tab of the page gets the storage event, and a
// full store loses no write unseen; eviction never takes the area of a page open in another tab, or kept in a deck).

import { sleep, type Tab } from "../cdp.ts";
import { A, B, OUTSIDE, STORE } from "../harness/probe.ts";
import { check, noExceptions, pages, settle } from "../harness/run.ts";
import { cardSrc, openCard, openDeck, reloadTop, shown, tapIn } from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";

/** The top's window.open, kept: frame.ts openExternal calls it for each link.open, so its URLs are what opened. */
const KEEP_OPENS = `(() => { window.__opened = []; window.open = function (u) { window.__opened.push(String(u)); return null; }; return 1; })()`;
/** How long a click that opens nothing is watched. */
const QUIET_MS = 400;

export async function caseOutside(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, OUTSIDE);
  await tab.eval(KEEP_OPENS);
  const mark = await tab.frame<string>("window.__mark");
  const tabs0 = await pages();
  const ways: [string, string | null][] = [
    ["#o-plain", "https://example.com/plain"],
    ["#o-blank", "https://example.com/blank"],
    ["#o-cancel", null],
    ["#o-stop", "https://example.com/stop"],
    ["#o-doc", "https://example.com/doc"],
    ["#o-false", null],
    ["#o-imm", "https://example.com/imm"],
    ["#o-imm-cancel", null],
    ["#o-host", "https://example.com/shadow"],
    // Natively the browser ignores `download` on another origin's URL, and the frame would follow it.
    ["#o-dl", "https://example.com/dl.zip"],
  ];
  const opened = (): Promise<string[]> => tab.eval<string[]>("window.__opened");
  for (const [sel, url] of ways) {
    const n0 = (await opened()).length;
    await tab.clickIn(sel);
    if (url === null) await sleep(QUIET_MS);
    const made = (await settle(opened, (o) => url === null || o.length > n0)).slice(n0);
    check(
      JSON.stringify(made) === JSON.stringify(url === null ? [] : [url]),
      `${sel}: link.open opened ${JSON.stringify(made)}`,
    );
    check(
      (await tab.frame<string | undefined>("window.__mark")) === mark,
      `${sel}: the frame left the card's document`,
    );
  }
  check((await pages()) === tabs0, "a click opened a tab of its own");
  noExceptions(tab, notes);
  return "plain, target=_blank, stopped on the link, stopped on document, stopImmediatePropagation, a link in a shadow root and a download link open through link.open; cancelled, onclick false and a stop then cancel open nothing; the frame stays, no tab of its own";
}

/** The page's area under the shell's key in the top's localStorage and sessionStorage. */
const KEY = JSON.stringify(`kartka:${STORE}`);
type At = { n: string | null; s: string | null; keys: string[] };

export async function caseStorage(pair: Pair, notes: string[]): Promise<string> {
  const at = (tab: Tab): Promise<string> => tab.frame<At>("window.__at").then((a) => JSON.stringify(a));
  const held = (tab: Tab): Promise<string> =>
    tab.eval<string>(`JSON.stringify([localStorage.getItem(${KEY}), sessionStorage.getItem(${KEY})])`);
  const t1 = await openCard(pair, STORE);
  check((await at(t1)) === '{"n":null,"s":null,"keys":[]}', `a page never opened read ${await at(t1)}`);
  await t1.frame(`localStorage.setItem("n", "1"), sessionStorage.setItem("s", "a"), 1`);
  const h1 = await settle(
    () => held(t1),
    (v) => v === '["{\\"n\\":\\"1\\"}","{\\"s\\":\\"a\\"}"]',
  );
  check(h1 === '["{\\"n\\":\\"1\\"}","{\\"s\\":\\"a\\"}"]', `the shell holds ${h1}`);

  // A top reload: the page reads both areas back at parse time.
  await reloadTop(t1);
  await shown(t1);
  check((await at(t1)) === '{"n":"1","s":"a","keys":["n"]}', `after a top reload the page read ${await at(t1)}`);

  // Another tab of the page: this device's localStorage, a sessionStorage of its own. Its change of localStorage
  // reaches the first tab as a storage event; its sessionStorage stays its own.
  const t2 = await openCard(pair, STORE);
  check((await at(t2)) === '{"n":"1","s":null,"keys":["n"]}', `a second tab read ${await at(t2)}`);
  await t2.frame(`localStorage.setItem("n", "2"), sessionStorage.setItem("s", "b"), 1`);
  const ev = await settle(
    () => t1.frame<unknown[]>("window.__se"),
    (v) => v.length > 0,
  );
  check(JSON.stringify(ev) === '[["n","1","2",true]]', `the first tab's storage events ${JSON.stringify(ev)}`);
  const now1 = await t1.frame<string>(`localStorage.getItem("n") + "/" + sessionStorage.getItem("s")`);
  check(now1 === "2/a", `the first tab has n/s ${now1}`);
  await t2.close();

  // The shell origin's store full of other pages' areas: the page's write evicts the one used least recently, and is
  // stored. The order goes in first, with names for every fake area, oldest first; then fakes to the brim.
  const fakes = await t1.eval<number>(`(() => {
    const name = (i) => "kartka:fake" + String(i).padStart(8, "0");
    const old = (localStorage.getItem("kartka") || "").split(" ").filter((k) => k !== "");
    localStorage.setItem("kartka", [...Array.from({ length: 200 }, (_, i) => name(i)), ...old].join(" "));
    let i = 0;
    for (let n = 400000; n >= 1; n = Math.floor(n / 4)) for (;;) { try { localStorage.setItem(name(i), "x".repeat(n)); i++; } catch { break; } }
    return i;
  })()`);
  check(fakes > 1 && fakes < 200, `${fakes} fake areas`);
  await t1.frame(`localStorage.setItem("big", "y".repeat(64)), 1`);
  const ev1 = await settle(
    () =>
      t1.eval<[string | null, boolean, boolean, string]>(
        `[localStorage.getItem(${KEY}), localStorage.getItem("kartka:fake00000000") === null, localStorage.getItem("kartka:fake00000001") !== null, localStorage.getItem("kartka")]`,
      ),
    (v) => v[0]?.includes("big") === true,
  );
  check(ev1[0] === JSON.stringify({ n: "2", big: "y".repeat(64) }), `the page's area after the full store ${ev1[0]}`);
  check(ev1[1] && ev1[2], `evicted: the oldest ${ev1[1]}, not the next ${!ev1[2]}`);
  const order = ev1[3].split(" ");
  check(
    !order.includes("kartka:fake00000000") && order.at(-1) === `kartka:${STORE}`,
    `the order after the eviction: ${order.slice(0, 2).join(" ")} ... ${order.at(-1)}`,
  );

  // Full of data that is no page's: the write lives in this document only, as in a private window; a top reload
  // reads what the store kept.
  const junk = await t1.eval<number>(`(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith("kartka:") && k !== ${KEY}) localStorage.removeItem(k);
    let i = 0;
    for (let n = 400000; n >= 1; n = Math.floor(n / 4)) for (;;) { try { localStorage.setItem("junk" + i, "x".repeat(n)); i++; } catch { break; } }
    return i;
  })()`);
  await t1.frame(`localStorage.setItem("mem", "z"), 1`);
  await sleep(QUIET_MS);
  const kept = await t1.frame<string | null>(`localStorage.getItem("mem")`);
  const stored = await t1.eval<string | null>(`localStorage.getItem(${KEY})`);
  check(
    kept === "z" && stored === JSON.stringify({ n: "2", big: "y".repeat(64) }),
    `in memory: the page has ${kept}, the store ${stored}`,
  );
  await reloadTop(t1);
  await shown(t1);
  check(
    (await at(t1)) === '{"n":"2","s":"a","keys":["big","n"]}',
    `after a top reload with the write in memory the page read ${await at(t1)}`,
  );
  await t1.eval(
    `(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("junk")) localStorage.removeItem(k); return 1; })()`,
  );
  await t1.frame("localStorage.clear(), sessionStorage.clear(), 1");
  notes.push(`${fakes} fake areas filled the store; ${junk} items of other data`);
  noExceptions(t1, notes);
  return "a top reload keeps localStorage and sessionStorage; a second tab shares localStorage, has its own sessionStorage, and its change is the first tab's storage event; a full store evicts the area used least recently and keeps the write; full of other data, the write lives in memory until a top reload";
}

/**
 * Fills the shell origin's localStorage from `tab`'s top: other cases' areas and data go, but `first`'s and the
 * writer's (STORE) areas; the order of use lists `first` as the least recently used, then `fakes` closed fake areas
 * of 1 KB, which go in; then other data to the brim. So the next page write that grows must evict, and a shell that
 * took the least recently used area would take `first`'s. Returns the junk count.
 */
function fillStore(tab: Tab, first: string, fakes: number): Promise<number> {
  return tab.eval<number>(`(() => {
    const name = (i) => "kartka:fake" + String(i).padStart(8, "0");
    for (const k of Object.keys(localStorage)) if (k.startsWith("junk") || (k.startsWith("kartka:") && k !== ${JSON.stringify(first)} && k !== ${JSON.stringify(`kartka:${STORE}`)})) localStorage.removeItem(k);
    const old = (localStorage.getItem("kartka") || "").split(" ").filter((k) => k !== "" && k !== ${JSON.stringify(first)});
    localStorage.setItem("kartka", [${JSON.stringify(first)}, ...Array.from({ length: ${fakes} }, (_, i) => name(i)), ...old].join(" "));
    for (let i = 0; i < ${fakes}; i++) localStorage.setItem(name(i), "x".repeat(1024));
    let i = 0;
    for (let n = 400000; n >= 1; n = Math.floor(n / 4)) for (;;) { try { localStorage.setItem("junk" + i, "x".repeat(n)); i++; } catch { break; } }
    return i;
  })()`);
}

/** Removes what fillStore put in, from `tab`'s top. */
const EMPTY_STORE = `(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("junk") || k.startsWith("kartka:fake")) localStorage.removeItem(k); return 1; })()`;

/** `id`'s area as the shell origin's localStorage holds it, read in `tab`'s top. */
const areaOf = (tab: Tab, id: string): Promise<string | null> =>
  tab.eval<string | null>(`localStorage.getItem(${JSON.stringify(`kartka:${id}`)})`);

/**
 * `tab` is the writer: its page grows its area in a full store whose least recently used area is `x`'s, a page that is
 * open elsewhere. The closed fake area goes and the write is stored; a second, bigger write finds only open areas left,
 * so it lives in memory, and `x`'s area stays `want`, whole.
 */
async function growPast(tab: Tab, x: string, want: string): Promise<void> {
  const junk = await fillStore(tab, `kartka:${x}`, 1);
  check(junk > 0, "the store took no other data");
  await tab.frame(`localStorage.setItem("w", "y".repeat(64)), 1`);
  const w = await settle(
    () => areaOf(tab, STORE),
    (v) => v?.includes("yyyy") === true,
  );
  check(w === JSON.stringify({ w: "y".repeat(64) }), `the writer's area after the eviction ${w?.slice(0, 40)}`);
  check(
    (await tab.eval<boolean>(`localStorage.getItem("kartka:fake00000000") === null`)) === true,
    "the closed fake area was not evicted",
  );
  check((await areaOf(tab, x)) === want, `${x}'s area after the first eviction: ${await areaOf(tab, x)}`);
  // Only open areas are left to take: the bigger write stays in this document's memory.
  await tab.frame(`localStorage.setItem("w2", "z".repeat(2048)), 1`);
  await sleep(QUIET_MS);
  check(
    (await tab.frame<number>(`(localStorage.getItem("w2") || "").length`)) === 2048,
    "the writer's page lost its write",
  );
  check((await areaOf(tab, STORE)) === w, "the bigger write was stored: an open area was taken");
  check((await areaOf(tab, x)) === want, `${x}'s area after the bigger write: ${await areaOf(tab, x)}`);
}

export async function caseStorageOpen(pair: Pair, notes: string[]): Promise<string> {
  // Tab A keeps page X open with two items; tab B's page fills the store.
  const ta = await openCard(pair, OUTSIDE);
  await ta.frame(`localStorage.setItem("keep", "x1"), localStorage.setItem("two", "x2"), 1`);
  const want = JSON.stringify({ keep: "x1", two: "x2" });
  check(
    (await settle(
      () => areaOf(ta, OUTSIDE),
      (v) => v === want,
    )) === want,
    `X's area ${await areaOf(ta, OUTSIDE)}`,
  );
  const tb = await openCard(pair, STORE);
  await growPast(tb, OUTSIDE, want);
  // X's page saw nothing go, and a top reload of tab A reads its area back.
  check(
    (await ta.frame<string>(`localStorage.getItem("keep") + "/" + localStorage.getItem("two")`)) === "x1/x2",
    "X's page lost an item",
  );
  await reloadTop(ta);
  await shown(ta);
  const back = await ta.frame<string>(`localStorage.getItem("keep") + "/" + localStorage.getItem("two")`);
  check(back === "x1/x2", `after a top reload of tab A, X read ${back}`);
  await tb.eval(EMPTY_STORE);
  await tb.frame("localStorage.clear(), 1");
  await ta.frame("localStorage.clear(), 1");
  noExceptions(ta, notes);
  noExceptions(tb, notes);
  await tb.close();
  return "with page X open in tab A and least recently used, tab B's write in a full store evicts a closed area, not X's; a bigger write finds only open areas and lives in memory; X keeps both items, also after a top reload";
}

export async function caseStorageKept(pair: Pair, notes: string[]): Promise<string> {
  // A has an item, then a switch to B keeps A in the deck, hidden and alive.
  const t1 = await openDeck(pair);
  await t1.frame(`localStorage.setItem("kept", "a1"), 1`);
  const want = JSON.stringify({ kept: "a1" });
  check(
    (await settle(
      () => areaOf(t1, A),
      (v) => v === want,
    )) === want,
    `A's area ${await areaOf(t1, A)}`,
  );
  await tapIn(t1, "#to-b");
  await shown(t1, cardSrc(B));
  const kept = await t1.eval<number>(`document.querySelectorAll("#stage > .card").length`);
  check(kept === 2, `${kept} card boxes: A is not kept`);
  const t2 = await openCard(pair, STORE);
  await growPast(t2, A, want);
  // Back shows the kept A at once, with its item; a top reload there reads it from the store.
  await t1.eval("history.back(), 1");
  await shown(t1, cardSrc(A));
  check((await t1.frame<string | null>(`localStorage.getItem("kept")`)) === "a1", "the kept card's page lost its item");
  await reloadTop(t1);
  await shown(t1, cardSrc(A));
  const back = await t1.frame<string | null>(`localStorage.getItem("kept")`);
  check(back === "a1", `after a top reload A read ${back}`);
  await t2.eval(EMPTY_STORE);
  await t2.frame("localStorage.clear(), 1");
  await t1.frame("localStorage.clear(), 1");
  noExceptions(t1, notes);
  noExceptions(t2, notes);
  await t2.close();
  return "A kept in the deck behind B and least recently used: another tab's write in a full store evicts a closed area, not A's; a bigger write lives in memory; Back shows A with its item, and a top reload reads it";
}
