import { sleep, until } from "../cdp.ts";
import { NAV_GAP_MS, NAV_REVEAL_MAX_MS } from "../harness/imports.ts";
import { A, B, CAR, KAUF, LAB, REV2, ROOT } from "../harness/probe.ts";
import { check, noExceptions, pages } from "../harness/run.ts";
import {
  addrOf,
  cardSrc,
  closeOtherPages,
  inCard,
  labReady,
  noLeak,
  openCard,
  openDeck,
  settledText,
  shown,
  sockets,
  swapTimes,
  tapIn,
  via,
} from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";
import { casePhoto, casePushPop } from "./frame.ts";
import { recordPart } from "../record/recorder.ts";

// Version skew (DEV 2, the probe): an open tab may hold a release's shell.js while the Worker serves the new
// rt, and a card frame may hold a release's rt under the new shell. The releases are the tags of servers/builds.ts
// (the previous release, and the one before while it is new); they all know the bridge's navigation, so each skew
// pair must do what the new pair does. A case runs its checks on each skew pair in turn and names the pair that fails.

/** Runs `body` on each pair, records each pair apart (Pair.part), and names the pair in a failure. */
async function onEach(
  pairs: Pair[],
  notes: string[],
  body: (pair: Pair, notes: string[]) => Promise<string>,
): Promise<string[]> {
  const said: string[] = [];
  for (const pair of pairs) {
    const mine: string[] = [];
    recordPart(pair.part);
    try {
      said.push(`${pair.label}: ${await body(pair, mine)}`);
    } catch (e) {
      throw new Error(`${pair.label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      recordPart(null);
      notes.push(...mine.map((n) => `${pair.label}: ${n}`));
    }
  }
  return said;
}

/** Data in the lab card, a write that reaches the socket, and a new version shown at the frame's nav.ready. */
async function dataAndVersion(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await tab.clickIn("#r002 input");
  await until("the write reached the socket", () =>
    tab.eval<boolean>(
      `window.__probe.writes.some((w) => w.some((o) => o.path === "rows/r002" && o.data.done === true))`,
    ),
  );
  const t0 = await tab.eval<number>("performance.now()");
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2));
  await labReady(tab);
  const s = await swapTimes(tab, t0, REV2);
  notes.push(`a new version: shown ${s.reveal - s.add} ms after mount`);
  check(
    s.reveal - s.add < NAV_REVEAL_MAX_MS,
    `the new version waited for the ${NAV_REVEAL_MAX_MS} ms cap, not for nav.ready: ${s.reveal - s.add} ms`,
  );
  noExceptions(tab, notes);
  await tab.close();
  return `data and a write work; a new version shows at nav.ready (${s.reveal - s.add} ms)`;
}

/** Case 9: a release's shell.js with the new rt, as case 1 (the photo) and case 2 (pushState, Esc, a #link) ask. */
export async function caseOldShell(pairs: Pair[], notes: string[]): Promise<string> {
  const said = await onEach(
    pairs,
    notes,
    async (pair, n) => `${await dataAndVersion(pair, n)}; ${await casePhoto(pair, n)}; ${await casePushPop(pair, n)}`,
  );
  return said.map((x) => x.split(";")[0]).join("; ") + "; and each as cases 1 and 2";
}

/** Case 10: the new shell with a release's rt, as case 1 and case 2 ask. */
export async function caseOldRt(pairs: Pair[], notes: string[]): Promise<string> {
  const said = await onEach(
    pairs,
    notes,
    async (pair, n) => `${await dataAndVersion(pair, n)}; ${await casePhoto(pair, n)}; ${await casePushPop(pair, n)}`,
  );
  return said.map((x) => x.split(";")[0]).join("; ") + "; and each as cases 1 and 2";
}

/**
 * A real card page (KARTKA_FIXTURES) with each release's rt and with the new one: the same text, its write reaches the
 * socket, no exception, and no console error that the release's rt did not have.
 */
export async function caseFixture(
  id: "kauf" | "car",
  oldPairs: Pair[],
  newPair: Pair,
  notes: string[],
): Promise<string> {
  const card = id === "kauf" ? KAUF : CAR;
  const out: { label: string; text: string; errors: string[] }[] = [];
  for (const pair of [...oldPairs, newPair]) {
    recordPart(pair.part);
    const tab = await openCard(pair, card);
    const text = await settledText(tab);
    const h0 = await tab.history();
    if (id === "kauf") {
      const box = await tab.frame<string>(`document.querySelectorAll('#list input[type=checkbox]')[2].id`);
      await tab.clickIn(`#list input[id="${box}"]`);
      await until("the tick reached the socket", () =>
        tab.eval<boolean>(
          `window.__probe.writes.some((w) => w.some((o) => o.path === ${JSON.stringify(`ticks/${box}`)} && o.data.done === true))`,
        ),
      );
    } else {
      await tab.clickIn(".votes button");
      await until("the vote reached the socket", () =>
        tab.eval<boolean>(`window.__probe.writes.some((w) => w.some((o) => o.path.startsWith("answers/")))`),
      );
      const before = await pages();
      await tab.clickIn('a[target="_blank"]');
      await until("the advert link opened a new tab", async () => (await pages()) > before);
      await closeOtherPages(tab);
      check((await tab.history()).urls.length === h0.urls.length, "the advert link made a history entry");
    }
    out.push({ label: pair.label, text, errors: tab.errors.map((e) => `${e.kind} in ${e.where}: ${e.text}`) });
    const ex = tab.errors.filter((e) => e.kind === "exception");
    check(ex.length === 0, `${pair.label}: exceptions ${ex.map((e) => e.text).join(" | ")}`);
    await tab.close();
  }
  recordPart(null);
  const n = out.at(-1)!;
  for (const o of out.slice(0, -1)) {
    notes.push(
      `${id}: ${n.text.length} characters of text; console errors ${o.label} ${o.errors.length}, new rt ${n.errors.length}`,
    );
    const extra = n.errors.filter((e) => !o.errors.includes(e));
    check(extra.length === 0, `errors only with the new rt, not with ${o.label}: ${extra.join(" | ")}`);
    check(
      o.text === n.text,
      `the text differs between ${o.label} and the new rt (${o.text.length} vs ${n.text.length} characters)`,
    );
  }
  return id === "kauf"
    ? `renders the same text with ${out.length - 1} release rt(s) and the new rt; a tick reaches the socket; no exception`
    : `renders the same text with ${out.length - 1} release rt(s) and the new rt; a vote reaches the socket; a target=_blank advert link opens a new tab with no entry; no exception`;
}

/**
 * Case 24: moving between cards with a release on either side (its shell with the new rt, the new shell with its rt,
 * and the release alone): a tap on kartka:B opens B in place with one entry, Back shows A in the same frame, and
 * navigation inside the card works. Then the new pair's native clicks: a modifier or the middle button opens nothing,
 * target=_blank opens in place.
 */
export async function caseDeckSkew(pairs: Pair[], nn: Pair, notes: string[]): Promise<string> {
  const said = await onEach(pairs, notes, async (pair, n) => {
    const tab = await openDeck(pair, { before: true });
    const markA = await tab.frame<string>("window.__frameId");
    const h0 = await tab.history();
    await inCard(tab, `${pair.label}, in A`);
    await sleep(NAV_GAP_MS);
    await tapIn(tab, "#to-b");
    await shown(tab, cardSrc(B));
    const h1 = await tab.history();
    check(
      h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1,
      `the tap on kartka:B: ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`,
    );
    // B at the row of the link: the place in the path (decision 128), or a release's shell's top fragment.
    const atB = pair.placePath ? addrOf(B, ROOT, "borscht") : `${addrOf(B, ROOT)}#borscht`;
    const top = await tab.eval<string>("location.pathname + location.search + location.hash");
    check(top === atB, `B's address: ${top}, wanted ${atB}`);
    await inCard(tab, `${pair.label}, in B`);
    await tab.traverse(-1);
    await shown(tab, cardSrc(A));
    check((await tab.frame<string>("window.__frameId")) === markA, "Back did not show A's same frame");
    check((await tab.history()).index === h0.index, "Back did not return to A's entry");
    await noLeak(tab, ROOT);
    noExceptions(tab, n);
    await tab.close();
    return "a tap opens B in place, Back shows A's same frame, navigation inside each card works";
  });

  // The new shell and rt: a click with a modifier or the middle button opens nothing (natively Chromium opens a new tab
  // at the dead kartka: address, or Ctrl-click on macOS is the context menu) and switches nothing; target=_blank
  // opens in place.
  const tab = await openDeck(nn);
  const pages0 = await pages();
  const h0 = await tab.history();
  const markA = await tab.frame<string>("window.__frameId");
  const ways: [string, { button?: "middle"; modifiers?: number }][] = [
    ["Alt-click", { modifiers: 1 }],
    ["Ctrl-click", { modifiers: 2 }],
    ["Cmd-click", { modifiers: 4 }],
    ["Shift-click", { modifiers: 8 }],
    ["a middle click", { button: "middle" }],
  ];
  for (const [way, opts] of ways) {
    await tab.clickIn("#to-b", false, { still: true, ...opts });
    await sleep(700);
    check((await pages()) === pages0, `${way} opened a new target`);
    check((await sockets(tab, B)).length === 0, `${way} switched to B`);
    const h = await tab.history();
    check(h.index === h0.index && h.urls.length === h0.urls.length, `${way} changed the history`);
    check((await tab.frame<string>("window.__frameId")) === markA, `${way} moved A's frame`);
  }
  // location.assign("kartka:…") stays native: nobody can wrap Location. Measured, not checked; Back brings the card back.
  await tab.frame(`(setTimeout(() => location.assign("kartka:${B}")), 1)`);
  await sleep(1500);
  const hl = await tab.history();
  const at = await tab.frame<string>("location.href", "#stage iframe").catch((e: unknown) => `(${String(e)})`);
  const assigned = `${hl.urls.length - h0.urls.length} new entry, the frame at ${at.startsWith("chrome-error:") ? "an error page" : at.replace(/^https?:\/\/[^/]+/, "")}`;
  check((await sockets(tab, B)).length === 0, "location.assign switched to B");
  if (hl.index > h0.index) {
    await tab.traverse(-1);
    await shown(tab, cardSrc(A));
  }
  check((await tab.history()).index === h0.index, "Back after location.assign did not return to A");
  notes.push(`new shell and rt: location.assign("kartka:B") gives ${assigned}`);
  await sleep(NAV_GAP_MS);
  await tapIn(tab, "#to-b-blank");
  await shown(tab, cardSrc(B));
  check((await pages()) === pages0, "target=_blank opened a new target");
  check(
    (await tab.eval<string>("location.pathname + location.hash")) === `/${B}/${via(ROOT)}/`,
    "target=_blank did not open B in place",
  );
  notes.push(
    `new shell and rt, the native clicks: browser messages ${JSON.stringify(tab.logs.map((l) => `${l.where}: ${l.text}`)).slice(0, 400)}`,
  );
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return `${said.join("; ")}; the new pair: Alt, Ctrl, Cmd, Shift and middle clicks open nothing; target=_blank opens B in place`;
}
