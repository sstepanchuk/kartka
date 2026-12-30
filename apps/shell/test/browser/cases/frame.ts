import { SCREEN, sleep, until } from "../cdp.ts";
import { NAV_GAP_MS } from "../harness/imports.ts";
import { CAR, CARNAV, LAB, REV2, REV3, TOKEN } from "../harness/probe.ts";
import { check, noExceptions, opened, pages } from "../harness/run.ts";
import {
  anchor,
  count,
  frameLog,
  labReady,
  openCard,
  paintedAfter,
  reloadTop,
  samePlace,
  scrollFrame,
  settledText,
  shown,
  swapTimes,
  topHash,
  topState,
  zoomOpen,
} from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";

export async function casePhoto(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  const frame0 = await tab.frame<string>("window.__frameId");

  // 1. A tap (a touch, as on a phone) opens the photo: one top entry, the dialog's labels, the focus on Close.
  await tab.clickIn("#p1", true);
  const active = await tab.eval<boolean>("navigator.userActivation.isActive");
  notes.push(`after a tap in the frame, the top document's userActivation.isActive = ${active}`);
  check(active, "a tap in the frame did not activate the top document");
  check((await until("the photo open", () => zoomOpen(tab))) === "Green photo", "the wrong photo opened");
  const dlg = await tab.frame<string[]>(
    `(() => { const d = document.querySelector("dialog[open]"); return [d.getAttribute("role"), d.getAttribute("aria-modal"), document.activeElement.getAttribute("aria-label"), d.querySelector("img").alt, d.querySelector("[aria-live]").textContent, d.matches(":modal")]; })()`,
  );
  check(
    JSON.stringify(dlg) === JSON.stringify(["dialog", "true", "Close", "Green photo", "2 / 3", true]),
    `dialog: ${JSON.stringify(dlg)}`,
  );
  await until("the zoom entry", async () => (await topState<{ z?: string } | null>(tab))?.z === "1:g");
  const h1 = await tab.history();
  check(
    h1.urls.length === h0.urls.length + 1 && h1.index === h0.index + 1,
    `history after open: ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`,
  );
  check((await count(tab, "pushState")) === 1, "not exactly one top pushState");

  // 2. The browser's Back closes it; the card and the frame stay; the focus goes back to the photo; no popstate.
  await tab.traverse(-1);
  await until("the photo closed by Back", async () => (await zoomOpen(tab)) === null);
  check((await tab.history()).index === h0.index, "Back did not land on the card's entry");
  check((await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, "the top left the card");
  check((await tab.frame<string>("window.__frameId")) === frame0, "Back replaced the frame");
  check((await tab.frame<string>("document.activeElement.id")) === "p1", "the focus did not return to the photo");
  check(!(await frameLog(tab)).some((l) => l[0] === "popstate"), "the page got a popstate for the photo");

  // 3. Esc closes it.
  await tab.clickIn("#p2");
  await until("the photo open", () => zoomOpen(tab));
  await tab.escape();
  await until("the photo closed by Esc", async () => (await zoomOpen(tab)) === null);
  await until("Esc stepped back", async () => (await tab.history()).index === h0.index);

  // 4. Next photo (a replace, not a push), then the top's own history.back().
  await tab.clickIn("#p0");
  await until("the photo open", () => zoomOpen(tab));
  await tab.clickIn('dialog[open] [aria-label="Next photo"]');
  await until("the next photo", async () => (await zoomOpen(tab)) === "Green photo");
  await until(
    "the moved zoom written to the top",
    async () => (await topState<{ z?: string } | null>(tab))?.z === "1:g",
    3000,
  );
  check((await tab.history()).index === h0.index + 1, "Next photo made an entry");
  await tab.eval("history.back()");
  await until("the photo closed by the top's history.back()", async () => (await zoomOpen(tab)) === null);

  // 5. A new version keeps the photo open, and Back still closes it in the new frame.
  await tab.clickIn("#p2");
  await until("the photo open", () => zoomOpen(tab));
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2));
  check(
    (await until("the photo open again in the new frame", () => zoomOpen(tab))) === "Blue photo",
    "the new frame opened another photo",
  );
  await tab.traverse(-1);
  await until("the photo closed by Back in the new frame", async () => (await zoomOpen(tab)) === null);
  check((await tab.history()).index === h0.index, "Back after the new version did not land on the card's entry");
  noExceptions(tab, notes);
  await tab.close();
  return "a tap opens it (one entry); the browser's Back, Esc and the top's history.back() close it in the same frame; focus returns; a new version reopens it and Back closes it";
}

export async function casePushPop(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  await tab.clickIn("#tab");
  await until("the page's push", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  check((await tab.frame<{ tab: number }>("history.state")).tab === 2, "the page's history.state");
  // The place in the top path with no fragment (decision 128), or in the top fragment for a release's shell (case 9).
  await until("the top fragment", async () => (await topHash(tab, pair.placePath)) === "#tab2");
  if (pair.placePath) check((await tab.eval<string>("location.hash")) === "", "the top address has a fragment");
  const h1 = await tab.history();
  check(
    h1.urls.length === h0.urls.length + 1 && h1.index === h0.index + 1,
    "pushState did not make exactly one top entry",
  );

  await tab.traverse(-1);
  await until("popstate in the page", async () =>
    (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "" && l[2] === null),
  );
  check(!(await tab.frame<boolean>(`document.body.classList.contains("t2")`)), "the page did not close its tab");
  await tab.traverse(1);
  await until("popstate forward", async () =>
    (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "#tab2" && JSON.stringify(l[2]) === '{"tab":2}'),
  );

  // Esc in the shell page, with the focus out of the frame: one step back.
  await tab.eval("document.activeElement.blur()");
  check((await tab.eval<string>("document.activeElement.localName")) === "body", "the focus did not leave the frame");
  await tab.escape();
  await until("Esc in the shell page stepped back", async () => (await tab.history()).index === h0.index);

  // A "#sec" link: the fragment path, with :target and hashchange, and one entry. Back returns to the place the
  // person left, not to the section.
  await scrollFrame(tab, 300);
  await tab.clickIn("#sec-link");
  await until("the fragment link", async () => (await tab.frame<string>("location.hash")) === "#sec");
  check(
    (await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === "sec",
    ":target is not the section",
  );
  // The browser queues hashchange after the address changes.
  await until("hashchange for the link", async () =>
    (await frameLog(tab)).some((l) => l[0] === "hashchange" && l[1] === "#sec"),
  );
  const h2 = await tab.history();
  check(h2.index === h0.index + 1 && h2.urls.length === h0.urls.length + 1, "the link did not make exactly one entry");
  await tab.traverse(-1);
  await until("Back from the link", async () => (await tab.frame<string>("location.hash")) === "");
  check(
    (await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === null,
    ":target stayed after Back",
  );
  const back = await until(
    "the place before the link",
    async () => {
      const y = await tab.frame<number>("Math.round(scrollY)");
      return Math.abs(y - 300) <= 2 ? y : null;
    },
    3000,
  ).catch(async (e: unknown) => {
    throw new Error(`${String(e)}; scrollY ${await tab.frame<number>("Math.round(scrollY)")}, wanted 300`);
  });
  notes.push(`a #sec link from scrollY 300, then Back: scrollY ${back}`);
  check((await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, "the top left the card");
  noExceptions(tab, notes);
  await tab.close();
  return "pushState makes one top entry with the page's fragment; Back and Forward give the page popstate with its state; Esc in the shell page steps back; a #link sets :target and hashchange, and Back clears it and returns to the old scroll";
}

export async function caseClamp(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB, { before: true });
  await labReady(tab);
  await until(
    "the first entry written",
    async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string",
  );
  const h0 = await tab.history();
  check(h0.urls[h0.index - 1]?.endsWith("/before.html") === true, "no page before the card in the tab");
  const load0 = await tab.eval<string>("window.__probe.loadId");
  await tab.frame("history.back(), history.go(-9), history.back(), history.forward(), 1");
  const top = await tab.frame<string>(
    `(() => { try { top.location.href = "about:blank"; return "no error"; } catch (e) { return e.name; } })()`,
  );
  notes.push(`the frame setting top.location: ${top}`);
  await sleep(1500);
  const h1 = await tab.history();
  check(h1.index === h0.index, `the page moved the tab from entry ${h0.index} to ${h1.index}`);
  check((await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, "the top left the card");
  check((await tab.eval<string>("window.__probe.loadId")) === load0, "the shell page loaded again");
  check((await count(tab, "go")) === 0, "the shell called history.go");
  noExceptions(tab, notes);
  await tab.close();

  // Opened at a fragment: the page's history.back() shows the base view, in the card.
  const tab2 = await openCard(pair, LAB, { before: true, hash: "#sec" });
  await labReady(tab2);
  check((await tab2.frame<string>("location.hash")) === "#sec", "the shared fragment did not reach the page");
  const g0 = await tab2.history();
  await until(
    "the first entry written",
    async () => typeof (await topState<{ e?: string } | null>(tab2))?.e === "string",
  );
  await tab2.frame("history.back(), 1");
  await until(
    "the base view",
    async () => (await tab2.frame<string>("location.hash")) === "" && (await topHash(tab2)) === "",
  );
  await sleep(800);
  check((await tab2.history()).index === g0.index, "history.back() at the first entry moved the tab");
  check((await tab2.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, "the top left the card");
  noExceptions(tab2, notes);
  await tab2.close();

  // A fragment that is not a plain key never reaches the page: whoever writes the link chooses it.
  const tab3 = await openCard(pair, LAB, { hash: "#%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E" });
  await labReady(tab3);
  check((await tab3.frame<string>("location.hash")) === "", "a hostile fragment reached the page");
  check(!(await tab3.frame<string>("location.href")).includes("%3C"), "the frame's address has the fragment");
  await until("the first entry written", async () => (await topState<{ h?: string } | null>(tab3))?.h === "");
  noExceptions(tab3, notes);
  await tab3.close();
  return "back(), go(-9) and forward() from the page stay in the card (no top go, no reload); at a shared #fragment the page's history.back() gives the base view; a fragment that is not a plain key is dropped";
}

export async function caseGate(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await until(
    "the first entry written",
    async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string",
  );
  check(
    !(await tab.eval<boolean>("navigator.userActivation.hasBeenActive")),
    "the tab had an activation before the burst",
  );
  const h0 = await tab.history();
  const p0 = await count(tab, "pushState");
  await tab.frame(
    `(async () => { for (let k = 1; k <= 5; k++) { history.pushState({ b: k }, "", "#b" + k); await new Promise((r) => setTimeout(r, 120)); } return 1; })()`,
  );
  await until("the last replace written", async () => (await topHash(tab)) === "#b5", 3000);
  const pushes = (await count(tab, "pushState")) - p0;
  const h1 = await tab.history();
  notes.push(
    `5 pushes 120 ms apart without activation: ${pushes} top pushState, history ${h0.urls.length} -> ${h1.urls.length}`,
  );
  check(pushes === 1 && h1.urls.length === h0.urls.length + 1, "the burst without activation made more than one entry");
  check(
    JSON.stringify((await topState<{ s?: unknown }>(tab)).s) === '{"b":5}',
    "the last push did not replace the entry's state",
  );
  await tab.traverse(-1);
  await until("popstate to the base view", async () =>
    (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "" && l[2] === null),
  );

  // Open, close, open again within the 1 s gap, still without activation: the second push only replaces the entry
  // above, so it gets an entry too (the WebKit fallback).
  await sleep(NAV_GAP_MS + 100);
  const r0 = await count(tab, "pushState");
  const gap = await tab.frame<number>(`(async () => {
    const t0 = performance.now();
    history.pushState({ r: 1 }, "", "#r1");
    await new Promise((r) => setTimeout(r, 250));
    history.back();
    await new Promise((r) => setTimeout(r, 400));
    history.pushState({ r: 2 }, "", "#r2");
    return Math.round(performance.now() - t0);
  })()`);
  await until("the second open written", async () => (await topHash(tab)) === "#r2", 3000);
  const hr = await tab.history();
  notes.push(
    `open, close, open ${gap} ms apart without activation: ${(await count(tab, "pushState")) - r0} top pushState, index ${h0.index} -> ${hr.index}`,
  );
  check(
    gap < NAV_GAP_MS && hr.index === h0.index + 1 && (await count(tab, "pushState")) - r0 === 2,
    "the second open within the gap made no entry",
  );
  await tab.traverse(-1);
  await until("Back from the second open", async () => (await tab.frame<string>("location.hash")) === "");

  // With a tap each: at most NAV_GATE.burst (4) entries in a second; the fifth replaces.
  const p1 = await count(tab, "pushState");
  for (let k = 0; k < 5; k++) {
    await tab.clickIn("#push1");
    await sleep(120);
  }
  await until("the fifth push written as a replace", async () => (await topHash(tab)) === "#c5", 3000);
  const taps = (await count(tab, "pushState")) - p1;
  const h2 = await tab.history();
  notes.push(`5 taps 120 ms apart, one push each: ${taps} top pushState, index ${h0.index} -> ${h2.index}`);
  check(taps === 4 && h2.index === h0.index + 4, "the burst with taps did not stop at 4 entries");
  noExceptions(tab, notes);
  await tab.close();
  return "without activation 5 pushes give 1 entry (the rest replace it); with a tap each, 5 pushes in a second give 4 entries";
}

export async function caseRestore(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await scrollFrame(tab, 2345);
  const a = await anchor(tab);

  // A new version: 200 px more above the rows, and the rows render 300 ms after the data.
  const t0 = await tab.eval<number>("performance.now()");
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2));
  const y2 = await samePlace(tab, a, "new version");
  check(Math.abs(y2 - a.y - 200) <= 2, `scrollY ${a.y} -> ${y2}: the restore did not follow the row`);
  const s = await swapTimes(tab, t0, REV2);
  const atReady = await tab.frame<number | null>("window.__ready");
  notes.push(
    `new version: row ${a.id} at ${a.top} px; scrollY ${a.y} -> ${y2}; shown ${s.reveal - s.add} ms after mount; old frame gone ${s.remove - s.reveal} ms after; scrollY when rt sent nav.ready ${atReady}`,
  );
  check(s.reveal - s.add < 950, "the frame showed by the 1 s timer, not by nav.ready");
  check(s.remove >= s.reveal, "the old frame went before the new one showed");
  check(atReady !== null && Math.abs(atReady - y2) <= 2, "rt sent nav.ready before the frame reached its place");
  await sleep(1000); // the samples then cover at least 1 s after the reveal
  const painted = await paintedAfter(tab, s.reveal);
  const off = painted.filter((x) => Math.abs(x[1] - y2) > 2);
  notes.push(`after the reveal: ${painted.length} painted frames, ${off.length} more than 2 px from scrollY ${y2}`);
  check(
    painted.length > 0 && off.length === 0,
    `the shown frame moved after the reveal: ${JSON.stringify(off.slice(0, 5))}`,
  );
  notes.push(
    "Chromium: the waiting frame (opacity 0, inert) laid out and fired ResizeObserver: it reached its place and sent nav.ready before the 1 s timer",
  );

  // A reconnect that brings another rev.
  const t1 = await tab.eval<number>("performance.now()");
  await tab.eval(`window.__probe.drop(${JSON.stringify(REV3)})`);
  await shown(tab, new RegExp(REV3));
  await samePlace(tab, a, "reconnect");
  const s1 = await swapTimes(tab, t1, REV3);
  notes.push(`reconnect with a new rev: shown ${s1.reveal - s1.add} ms after mount`);

  // A reload of the top page.
  await reloadTop(tab);
  await shown(tab, new RegExp(REV3));
  await samePlace(tab, a, "top reload");
  const f = await tab.eval<[string, number, string | null][]>("window.__probe.frames");
  notes.push(
    `top reload: the first frame ${f.some((x) => x[0] === "reveal") ? "waited and was shown at nav.ready" : "mounted visible"}`,
  );
  noExceptions(tab, notes);
  await tab.close();
  return `row ${a.id} stays within 2 px after a new version (the layout grew 200 px above it), a reconnect with a new rev and a reload of the top page; the old frame stays until the new one is in place`;
}

export async function caseOtherFile(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await scrollFrame(tab, 1800);
  const a = await anchor(tab);
  const h0 = await tab.history();
  const targets0 = await pages();
  const t0 = await tab.eval<number>("performance.now()");
  await tab.clickIn("#other");
  await shown(tab, /\/other\.html#o2$/);
  check(
    (await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === "o2",
    "the other file did not open at #o2",
  );
  const h1 = await tab.history();
  check(
    h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1,
    "the file link did not make exactly one entry",
  );
  check((await topHash(tab)) === "#o2", "the top fragment is not #o2");
  const frames = (await tab.eval<[string, number, string | null][]>("window.__probe.frames")).filter((x) => x[1] >= t0);
  check(!frames.some((x) => x[0] === "src"), "the old frame's src was set");
  check(
    frames.some((x) => x[0] === "remove" && (x[2] ?? "").endsWith("/index.html")),
    "the old frame stayed",
  );
  check((await pages()) === targets0, "the file link opened a new tab");

  await tab.traverse(-1);
  await shown(tab, /\/index\.html$/);
  await labReady(tab);
  await samePlace(tab, a, "Back to index.html");
  notes.push(`Back to index.html: a new frame, row ${a.id} back at ${a.top} px`);
  noExceptions(tab, notes);
  await tab.close();
  return "a link to other.html#o2 mounts a new frame (the old frame's src never changes) with one entry; Back mounts index.html at the same row";
}

export async function caseDialog(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  const isOpen = (): Promise<boolean> => tab.frame<boolean>(`document.getElementById("dlg").open`);
  const logged = (await frameLog(tab)).length;
  const ways: [string, () => Promise<void>][] = [
    ["Back", () => tab.traverse(-1)],
    ["Esc", () => tab.escape()],
    ["the page's close()", () => tab.clickIn("#dlg-close")],
  ];
  for (const [way, close] of ways) {
    await tab.clickIn("#dlg-open");
    await until("the dialog open", isOpen);
    await until(
      "the dialog entry",
      async () =>
        (await topState<{ d?: boolean } | null>(tab))?.d === true && (await tab.history()).index === h0.index + 1,
    );
    await close();
    await until(`the dialog closed by ${way}`, async () => !(await isOpen()));
    await until(`${way} took the dialog's entry`, async () => (await tab.history()).index === h0.index);
  }
  // Forward after Back opens the dialog again; Back closes it again.
  await tab.clickIn("#dlg-open");
  await until("the dialog open", isOpen);
  await until("the dialog entry", async () => (await tab.history()).index === h0.index + 1);
  await tab.traverse(-1);
  await until("the dialog closed by Back", async () => !(await isOpen()));
  await tab.traverse(1);
  // The page opens the dialog at its popstate; the tab's index is read until it says the same.
  await until(
    "the dialog open again by Forward, on its entry",
    async () => (await isOpen()) && (await tab.history()).index === h0.index + 1,
  );
  await tab.traverse(-1);
  await until(
    "the dialog closed by Back after Forward",
    async () => !(await isOpen()) && (await tab.history()).index === h0.index,
  );
  check((await frameLog(tab)).length === logged, "the page got popstate or hashchange for its dialog");
  noExceptions(tab, notes);
  await tab.close();
  return "showModal() makes one entry; Back, Esc and the page's own close() each close it and take the entry; Forward opens it again; the page gets no popstate";
}

export async function caseTopReload(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  await tab.clickIn("#tab");
  await until("the tab view", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  await scrollFrame(tab, 1500);
  const a = await anchor(tab);
  // The shell writes a new position into the top entry at most once per TOP_WRITE_MS (1 s); a reload comes later.
  const t0 = Date.now();
  await until(
    "the position written to the top entry",
    async () => (await topState<{ pos?: { a?: string } } | null>(tab))?.pos !== undefined,
    3000,
  );
  notes.push(`the scroll reached the top entry ${Date.now() - t0} ms after the scroll had stopped`);
  await reloadTop(tab);
  await shown(tab, /#tab2$/);
  await labReady(tab);
  await until("the view restored after the top reload", () =>
    tab.frame<boolean>(`document.body.classList.contains("t2")`),
  );
  await samePlace(tab, a, "top reload at a pushed view");
  const load1 = await tab.eval<string>("window.__probe.loadId");
  await tab.traverse(-1);
  await until("Back after the reload closed the view", async () => {
    const t2 = await tab.frame<boolean>(`document.body.classList.contains("t2")`).catch(() => true);
    return !t2 && (await tab.frame<string>("location.hash")) === "";
  });
  const load2 = await tab.eval<string>("window.__probe.loadId");
  const how = load2 === load1 ? "popstate in the reloaded shell document" : "a new load of the shell page";
  notes.push(`Chromium: Back after a reload of the top page came as ${how}`);
  check((await tab.history()).index === h0.index, "Back after the reload did not land on the card's first entry");
  noExceptions(tab, notes);
  await tab.close();

  // Does a replaceState in pagehide reach the reloaded document? (The shell also writes the entry on pagehide.)
  const t = await pair.tab();
  opened.push(t);
  await t.navigate(`${pair.shell}/before.html`);
  await until("the plain page", () => t.eval<boolean>(`document.readyState === "complete"`));
  await t.eval(
    `history.replaceState({ n: 1 }, ""); addEventListener("pagehide", () => history.replaceState({ n: 2 }, "")); 1`,
  );
  await t.eval("(window.__before = 1)");
  await t.send("Page.reload");
  await until("the plain page again", () =>
    t.eval<boolean>(`window.__before === undefined && document.readyState === "complete"`).catch(() => false),
  );
  const after = await t.eval<{ n: number } | null>("history.state");
  notes.push(
    `Chromium: a top replaceState in pagehide ${after?.n === 2 ? "reaches" : "does not reach"} the reloaded document (state ${JSON.stringify(after)})`,
  );
  await t.close();
  return `a reload of the top page at a pushed view restores the view and row ${a.id}; Back then closes the view (${how})`;
}

export async function caseSlowTop(pair: Pair, notes: string[]): Promise<string> {
  // A slow device: the shell page is still busy with the step of an Esc (its popstate comes late) when the person
  // taps the next photo. The nav.state of that step comes while the photo's push has no answer: it must not close it.
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  const f = await tab.eval<{ x: number; y: number }>(
    `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return { x: r.left, y: r.top }; })()`,
  );
  const p = await tab.frame<{ x: number; y: number }>(
    `(() => { const r = document.getElementById("p0").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  for (let k = 0; k < 3; k++) {
    await tab.clickIn("#p1");
    await until("the photo open", () => zoomOpen(tab));
    await until("the zoom entry", async () => (await tab.history()).index === h0.index + 1);
    await tab.eval("window.__probe.slowGo = 300");
    await tab.escape();
    await sleep(60);
    await tab.click(f.x + p.x, f.y + p.y); // the shell page is busy: no eval there now
    await until(
      "the tapped photo open with its entry",
      async () => (await zoomOpen(tab)) === "Red photo" && (await tab.history()).index === h0.index + 1,
      3000,
    );
    await sleep(300);
    check(
      (await zoomOpen(tab)) === "Red photo" && (await tab.history()).index === h0.index + 1,
      "the tapped photo closed again",
    );
    await tab.eval("window.__probe.slowGo = 0");
    await tab.escape();
    await until(
      "the photo closed by Esc",
      async () => (await zoomOpen(tab)) === null && (await tab.history()).index === h0.index,
    );
  }
  noExceptions(tab, notes);
  await tab.close();
  return "3 times: Esc, then a tap on another photo while the shell page is busy for 300 ms; the photo stays open and gets its entry, and Esc then closes it";
}

export async function caseCarOverlay(pair: Pair, notes: string[]): Promise<string> {
  // The owner's edit: push on open, close on popstate, the close button calls history.back().
  const tab = await openCard(pair, CARNAV);
  await settledText(tab);
  const h0 = await tab.history();
  const view = (): Promise<boolean> => tab.frame<boolean>(`document.querySelector(".view") !== null`);
  const ways: [string, () => Promise<void>][] = [
    ["its close button", () => tab.clickIn(".view .vbar button:last-of-type")],
    ["Back", () => tab.traverse(-1)],
    ["Esc", () => tab.escape()],
  ];
  for (const [way, close] of ways) {
    await tab.clickIn(".slide");
    await until("the overlay open", view);
    await until("the overlay's entry", async () => (await tab.history()).index === h0.index + 1);
    await close();
    await until(`the overlay closed by ${way}`, async () => !(await view()));
    await until(`${way} took one entry`, async () => (await tab.history()).index === h0.index);
    check((await tab.eval<string>("location.pathname")) === `/${CARNAV}/${TOKEN}/`, "the top left the card");
  }
  noExceptions(tab, notes);
  await tab.close();

  // The page as it is today: no push, its own Esc closes the overlay, no entry before or after.
  const tab2 = await openCard(pair, CAR);
  await settledText(tab2);
  const g0 = await tab2.history();
  await tab2.clickIn(".slide");
  await until("the overlay open", () => tab2.frame<boolean>(`document.querySelector(".view") !== null`));
  check((await tab2.history()).urls.length === g0.urls.length, "the unchanged overlay made an entry");
  await tab2.escape();
  await until(
    "the overlay closed by its own Esc",
    async () => !(await tab2.frame<boolean>(`document.querySelector(".view") !== null`)),
  );
  await sleep(500);
  const g1 = await tab2.history();
  check(g1.index === g0.index && g1.urls.length === g0.urls.length, "Esc on the unchanged page changed the history");
  noExceptions(tab2, notes);
  await tab2.close();
  return "the edited overlay makes one entry and its close button, Back and Esc each close it and take the entry; the unchanged page's own Esc closes it with no entry";
}

export async function caseNativeHash(pair: Pair, notes: string[]): Promise<string> {
  // A card that makes its views with `location.hash =` and closes them with its own history.back(). rt marks the
  // frame entry and passes back() on to the native one. A page before the card in the tab shows any exit.
  const tab = await openCard(pair, LAB, { before: true });
  await labReady(tab);
  await until(
    "the first entry written",
    async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string",
  );
  const h0 = await tab.history();
  const load0 = await tab.eval<string>("window.__probe.loadId");
  const fhash = (): Promise<string> => tab.frame<string>("location.hash");
  // The top comes back to the card's start: the view's place, which the shell wrote while the view was open, can stay
  // for up to one gate gap (NAV_GATE.gapMs) after the page's back() (measured: gone within 1.2 s).
  const onCard = async (what: string): Promise<void> => {
    await until(
      `${what}: the top at the card's start`,
      async () => (await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`,
      2500,
    ).catch(async () => {
      throw new Error(`${what}: the top left the card (${await tab.eval<string>("location.pathname")})`);
    });
    check((await tab.eval<string>("window.__probe.loadId")) === load0, `${what}: the shell page loaded again`);
    check((await tab.history()).index >= h0.index, `${what}: the tab went back past the card`);
  };
  // Two marked entries: the page's back() lands on the first one. The page reads its state as null (rt hides the
  // mark from history.state and PopStateEvent.state), and a state that the page writes there keeps the mark.
  const start = (await tab.history()).index;
  for (const h of ["#h2", "#h3"]) {
    await tab.frame(`(location.hash = ${JSON.stringify(h)}, 1)`);
    await until(`the page at ${h}`, async () => (await fhash()) === h);
    await sleep(150);
  }
  check((await tab.history()).index === start + 2, "two fragment navigations did not make two frame entries");
  const n0 = (await frameLog(tab)).length;
  await tab.frame("(history.back(), 1)");
  await until("back to #h2", async () => (await fhash()) === "#h2");
  await sleep(300);
  const seen = await tab.frame<unknown>("history.state");
  const pops = (await frameLog(tab)).slice(n0).filter((l) => l[0] === "popstate");
  check(seen === null, `the page read the mark: history.state ${JSON.stringify(seen)}`);
  check(pops.length === 1 && pops[0]![2] === null, `the page's popstate on the marked entry: ${JSON.stringify(pops)}`);
  check((await tab.history()).index === start + 1, "the page's back() from #h3 did not pop the frame entry natively");
  await tab.frame(`(history.replaceState({ tab: 5 }, ""), 1)`);
  const own = await tab.frame<unknown>("history.state");
  check(JSON.stringify(own) === '{"tab":5}', `the page's own state on a marked entry: ${JSON.stringify(own)}`);
  await tab.frame("(history.back(), 1)");
  await until("back to the first view", async () => (await fhash()) === "");
  await sleep(400);
  await onCard("two marked entries");
  check((await tab.history()).index === start, "the page's back() from #h2 did not pop the frame entry natively");
  notes.push(
    `#h2 and #h3 by location.hash =, then back() twice: tab index ${start} -> ${start + 2} -> ${start}; on #h2 the page read state ${JSON.stringify(seen)}, popstate ${JSON.stringify(pops)}`,
  );

  for (let k = 1; k <= 3; k++) {
    const before = (await tab.history()).index;
    await tab.clickIn("#hash-open");
    await until(`open ${k}`, async () => (await fhash()) === "#h2");
    check((await tab.history()).index === before + 1, `open ${k} made no frame entry`);
    await until(`the top fragment follows the page (${k})`, async () => (await topHash(tab)) === "#h2", 3000);
    await tab.clickIn("#hash-close");
    await until(`closed by the page's back() (${k})`, async () => (await fhash()) === "");
    await sleep(400);
    await onCard(`close ${k}`);
    const after = (await tab.history()).index;
    notes.push(
      `location.hash = then back(), round ${k}: tab index ${before} -> ${after}, page log ${JSON.stringify((await frameLog(tab)).slice(-2))}`,
    );
    // Rounds 1 and 3 add an entry at the end: rt marks it, and the native back() pops it. Round 2 drops the entry
    // above and adds one (the history does not grow): no mark, the shell's base view, one entry stays (9.12).
    if (k !== 2)
      check(
        after === before,
        `round ${k}: the page's back() did not pop the frame entry (index ${before} -> ${after})`,
      );
  }
  await tab.clickIn("#hash-open");
  await until("open 4", async () => (await fhash()) === "#h2");
  await tab.traverse(-1);
  await until("closed by the browser's Back", async () => (await fhash()) === "");
  await tab.frame("history.back(), 1");
  await sleep(400);
  await tab.frame("history.back(), 1");
  await sleep(1200);
  await onCard("the page's back() twice after the browser's Back");
  check((await fhash()) === "", "the page's back() opened a view");
  noExceptions(tab, notes);
  await tab.close();
  return "two location.hash = views, then back() twice, pop natively, and the page never sees the mark; location.hash = then back(), three times, closes the view each time (rounds 1 and 3 pop the frame entry natively); after the browser's Back two more back() calls stay on the card";
}

export async function caseEscOwnOverlay(pair: Pair, notes: string[]): Promise<string> {
  // A "#sec" link makes entry 1; the page's own overlay closes on Esc and calls nothing. Esc must not also undo the
  // link.
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  await tab.clickIn("#sec-link");
  await until("the link's entry", async () => (await tab.history()).index === h0.index + 1);
  await tab.clickIn("#ov-open");
  const ov = (): Promise<boolean> => tab.frame<boolean>(`document.getElementById("ov") !== null`);
  await until("the overlay", ov);
  await tab.escape();
  await until("the overlay closed by its own Esc", async () => !(await ov()));
  await sleep(600);
  check((await tab.frame<string>("location.hash")) === "#sec", "Esc also undid the link");
  check((await tab.history()).index === h0.index + 1, "Esc stepped back");
  noExceptions(tab, notes);
  await tab.close();
  return "at a #link's entry, Esc closes the page's own overlay and leaves the entry and the fragment";
}

export async function caseOverlayAnchor(pair: Pair, notes: string[]): Promise<string> {
  // The entry under an overlay keeps its anchor, so a new version after the overlay closed lands on the same row.
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await scrollFrame(tab, 2345);
  const a = await anchor(tab);
  const h0 = await tab.history();
  const ways: [string, string][] = [
    ["a page dialog", "#dlg-open"],
    ["a photo", "#pbar"],
  ];
  for (const [what, open] of ways) {
    await tab.clickIn(open);
    await until(`${what} open`, () => tab.frame<boolean>(`document.querySelector("dialog[open]") !== null`));
    await until(`${what}'s entry`, async () => (await tab.history()).index === h0.index + 1);
    await tab.escape();
    await until(
      `${what} closed`,
      async () =>
        !(await tab.frame<boolean>(`document.querySelector("dialog[open]") !== null`)) &&
        (await tab.history()).index === h0.index,
    );
    const st = await until(
      `the entry under ${what} with its anchor`,
      async () => {
        const t = await topState<{ pos?: { y: number; a?: string } } | null>(tab);
        return t?.pos?.a !== undefined ? t.pos : null;
      },
      3000,
    ).catch(async (e: unknown) => {
      throw new Error(`${String(e)}; top entry ${JSON.stringify(await topState(tab))}`);
    });
    notes.push(`after ${what}: the entry under it has ${JSON.stringify(st)}`);
  }
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2));
  await samePlace(tab, a, "new version after the overlays");
  noExceptions(tab, notes);
  await tab.close();
  return `a page dialog and a photo open and close at row ${a.id}; the entry under them keeps its anchor, and a new version (200 px more above) lands on the same row`;
}
