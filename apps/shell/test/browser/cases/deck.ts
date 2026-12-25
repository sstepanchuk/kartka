import { SCREEN, sleep, until } from "../cdp.ts";
import { BORSCHT_MS } from "../fixtures.ts";
import { NAV_GAP_MS, NAV_GO_MAX_MS, NAV_HIT_MS, NOTE_ARM_MS } from "../harness/imports.ts";
import { A, B, C, OWNER, R, ROOT, S } from "../harness/probe.ts";
import { check, noExceptions, opened, settle } from "../harness/run.ts";
import {
  addrOf,
  anchor,
  barOf,
  boxes,
  cardSrc,
  frameLog,
  frameOf,
  hist,
  lineOf,
  noLeak,
  noteOf,
  openDeck,
  pushes,
  reloadTop,
  rowSeen,
  samePlace,
  scrollFrame,
  shown,
  sockets,
  statusOf,
  tapIn,
  toastBox,
  tokenIs,
  topAddr,
  topNow,
  topState,
  via,
  still,
} from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";

export async function caseSwitch(pair: Pair, notes: string[], root = ROOT): Promise<string> {
  const tab = await openDeck(pair, { before: true, root });
  // A word in the field, then the list scrolled to 2,000 px: both must survive the round trip.
  await tapIn(tab, "#word");
  await tab.type("beets");
  await scrollFrame(tab, 2000);
  const y0 = await tab.frame<number>("Math.round(scrollY)");
  check(Math.abs(y0 - 2000) <= 2, `A did not scroll to 2,000 px (${y0})`);
  const markA = await tab.frame<string>("window.__frameId");
  const h0 = await tab.history();
  const p0 = (await pushes(tab)).length;
  check((await barOf(tab)) === null, "the bar shows on the first card");

  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  const made = await pushes(tab, p0);
  check(made.length === 1, `pushes of the switch: ${JSON.stringify(made.map((x) => x[3]))}`);
  const [, , , url, entry, active] = made[0]!;
  check(url === `${addrOf(B, root)}#borscht`, `the switch's address: ${url}`);
  check(
    entry?.["c"] === B &&
      entry["i"] === 0 &&
      entry["h"] === "#borscht" &&
      entry["b"] === "Shopping list" &&
      /^[a-z0-9]{8}$/.test(String(entry["r"])),
    `B's first entry: ${JSON.stringify(entry)}`,
  );
  notes.push(`the switch's push: the top's userActivation.isActive = ${String(active)}`);
  const h1 = await tab.history();
  check(
    h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1,
    `history ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`,
  );
  check(
    (await tab.eval<string>("location.pathname + location.search + location.hash")) === `${addrOf(B, root)}#borscht`,
    "the top address is not B's",
  );
  const sb = await sockets(tab, B);
  check(sb.length === 1 && (await tokenIs(tab, sb[0]!.token, via(root))), `B's sockets: ${JSON.stringify(sb)}`);
  const bar = await barOf(tab);
  check(bar?.text === "Shopping list" && bar.label === "Back to Shopping list", `the bar on B: ${JSON.stringify(bar)}`);
  const bx = await boxes(tab);
  check(
    bx.length === 2 &&
      bx[0]!.card === A &&
      bx[0]!.cls === "card away" &&
      bx[0]!.inert &&
      bx[0]!.hidden === "true" &&
      bx[1]!.card === B &&
      bx[1]!.cls === "card",
    `boxes: ${JSON.stringify(bx)}`,
  );
  check((await tab.frame<string>("location.hash")) === "#borscht", "B's frame is not at #borscht");
  await rowSeen(tab);

  // Back, as the top's history.back(): A shows in the same frame, in the same task as the popstate.
  const tb = await topNow(tab);
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));
  const f = await tab.eval<[string, number, ...unknown[]][]>("window.__probe.frames");
  const pop = (await hist(tab)).find((x) => x[0] === "popstate" && x[1] >= tb);
  const showA = f.find((x) => x[0] === "box" && x[1] >= tb && x[3] === "card" && String(x[4] ?? "").includes(`/${A}/`));
  check(pop !== undefined && showA !== undefined, `no popstate or no box change: ${JSON.stringify(f.slice(-6))}`);
  notes.push(`Back: A's box shown ${showA[1] - pop[1]} ms after the popstate`);
  check(showA[1] - pop[1] <= 17, "A's box did not show within one frame of the popstate");
  check((await tab.frame<string>("window.__frameId")) === markA, "Back gave A a new frame");
  const yA = await tab.frame<number>("Math.round(scrollY)");
  check(Math.abs(yA - y0) <= 2, `A's scroll ${y0} -> ${yA}`);
  check(
    (await tab.frame<string>(`document.getElementById("word").value`)) === "beets",
    "the word in A's field is gone",
  );
  const sa = await sockets(tab, A);
  check(sa.length === 1 && sa[0]!.state === 1, `A's sockets: ${JSON.stringify(sa)}`);
  const h2 = await tab.history();
  check(h2.index === h0.index && h2.urls.length === h1.urls.length, `Back: index ${h2.index}, wanted ${h0.index}`);
  check((await topAddr(tab)) === addrOf(A, root), "the top address is not A's");
  check((await barOf(tab)) === null, "the bar stayed on A");
  const kept = await boxes(tab);
  check(
    kept.length === 2 && kept[1]!.card === B && kept[1]!.cls === "card away",
    `B is not kept: ${JSON.stringify(kept)}`,
  );
  check((await sockets(tab, B))[0]!.state === 1, "B's socket closed while kept");
  check(!(await frameLog(tab)).some((l) => l[0] === "popstate"), "A's page got a popstate");

  // The browser's own Back, here the mouse's back button over the bar (headless has no toolbar): it must not skip A.
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(B));
  const at = await tab.eval<{ x: number; y: number }>(
    `(() => { const r = document.getElementById("back").getBoundingClientRect(); return { x: r.right - 10, y: r.top + r.height / 2 }; })()`,
  );
  await tab.click(at.x, at.y, { button: "back" });
  await sleep(1500);
  const h3 = await tab.history();
  notes.push(
    `the mouse's back button on B: tab index ${h1.index} -> ${h3.index} (A is ${h0.index}, the page before it ${h0.index - 1})`,
  );
  check(h3.index === h0.index, `the mouse's back button did not land on A's entry (index ${h3.index})`);
  await shown(tab, cardSrc(A));
  await noLeak(tab, root);
  noExceptions(tab, notes);
  if (root === OWNER) {
    const mints = pair.log.mints.splice(0);
    check(
      mints.length === 1 &&
        mints[0]!.url === `/open/${A}` &&
        mints[0]!.site === "same-origin" &&
        mints[0]!.answered === 200,
      `the token requests: ${JSON.stringify(mints)}`,
    );
    return `with the owner root: one same-origin token request at /open/${A}; a tap on kartka:B#borscht pushes ${addrOf(B, root)}#borscht (no token); Back shows A's same frame at scrollY ${yA}, ${showA[1] - pop[1]} ms after the popstate; the token is in no address, entry or page byte`;
  }
  return `a tap on kartka:B#borscht makes one entry with B's follow path; Back shows A's same frame at scrollY ${yA} with the typed word, no new socket, ${showA[1] - pop[1]} ms after the popstate; B stays kept with its socket`;
}

export async function caseForwardBar(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const markA = await tab.frame<string>("window.__frameId");
  const hA = (await tab.history()).index;
  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  await rowSeen(tab);
  await scrollFrame(tab, 900);
  const yB = await tab.frame<number>("Math.round(scrollY)");
  const markB = await tab.frame<string>("window.__frameId");
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(B));
  check((await tab.frame<string>("window.__frameId")) === markB, "Forward gave B a new frame");
  const y = await tab.frame<number>("Math.round(scrollY)");
  check(Math.abs(y - yB) <= 2, `B's scroll ${yB} -> ${y}`);
  check((await sockets(tab, B)).length === 1, "Forward opened a new socket for B");
  check((await barOf(tab))?.text === "Shopping list", "no bar on B after Forward");

  // Two views of B, a tap each; then the bar's button goes back past both, to A.
  for (const k of [1, 2]) {
    await tapIn(tab, "#view");
    await until(
      `B's view ${k}`,
      async () => (await tab.frame<string>("location.hash")) === `#v${k}` && (await tab.history()).index === hA + 1 + k,
      3000,
    );
    await sleep(250);
  }
  check((await barOf(tab))?.text === "Shopping list", "the bar went at B's views");
  const g0 = (await hist(tab)).filter((x) => x[0] === "go").length;
  const bb = await tab.eval<{ x: number; y: number }>(
    `(() => { const r = document.querySelector("#back button").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  await tab.click(bb.x, bb.y);
  await shown(tab, cardSrc(A));
  const gos = (await hist(tab)).filter((x) => x[0] === "go").slice(g0);
  check(gos.length === 1 && gos[0]![2] === -3, `the bar's history calls: ${JSON.stringify(gos)}`);
  check((await tab.history()).index === hA, "the bar did not land on A's entry");
  check((await tab.frame<string>("window.__frameId")) === markA, "the bar gave A a new frame");
  check((await barOf(tab)) === null, "the bar stayed on A");
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return `Forward shows B's same frame at scrollY ${y}; with two views of B open, the bar's button calls go(-3) and lands on A's entry in A's same frame`;
}

type RowRecord = {
  at: number | null;
  marks: { t: number; hit: boolean; outline: string; mid: number; anims: number; reduce: boolean }[];
};

export async function caseRow(pair: Pair, notes: string[]): Promise<string> {
  const said: string[] = [];
  for (const reduce of [false, true]) {
    const tab = await openDeck(pair, reduce ? { media: [{ name: "prefers-reduced-motion", value: "reduce" }] } : {});
    await tapIn(tab, "#to-b");
    await shown(tab, cardSrc(B));
    await until(
      "the row marked and unmarked",
      () => tab.frame<boolean>(`window.__row.marks.length >= 2`),
      BORSCHT_MS + NAV_HIT_MS + 5000,
    );
    const row = await tab.frame<RowRecord>("window.__row");
    const [on, off] = row.marks as [RowRecord["marks"][0], RowRecord["marks"][0]];
    check(row.at !== null && on.hit && !off.hit, `the marks: ${JSON.stringify(row)}`);
    const found = Math.round(on.t - row.at);
    const held = Math.round(off.t - on.t);
    check(found < 300, `the row was marked ${found} ms after it came`);
    check(Math.abs(held - NAV_HIT_MS) <= 250, `the mark stayed ${held} ms`);
    check(on.outline !== "" && off.outline === "", `the outline: ${JSON.stringify([on.outline, off.outline])}`);
    check(Math.abs(on.mid) <= 25, `the row's middle is ${on.mid} px from the viewport's middle`);
    check(on.reduce === reduce, `prefers-reduced-motion in B's frame: ${on.reduce}`);
    if (reduce) check(on.anims === 0, `animations with reduced motion: ${on.anims}`);
    else check(on.anims >= 1, "no fade with motion allowed");
    const now = await tab.frame<{ mid: number; style: string | null }>(
      `(() => { const r = document.getElementById("borscht"); const b = r.getBoundingClientRect(); return { mid: Math.round(b.top + b.height / 2 - innerHeight / 2), style: r.getAttribute("style") }; })()`,
    );
    check(now.style === null || now.style === "", `the row keeps a style attribute: ${now.style}`);
    said.push(
      `${reduce ? "reduced motion" : "motion"}: marked ${found} ms after the row came (${BORSCHT_MS} ms after load), for ${held} ms, its middle ${on.mid} px from the viewport's middle (${now.mid} px after), ${on.anims} animation(s)`,
    );
    await noLeak(tab, ROOT);
    noExceptions(tab, notes);
    await tab.close();
  }
  for (const x of said) notes.push(x);
  return "the row that comes 1.5 s after load is found, centred and marked for 2 s, then the old style is back; with reduced motion there is no animation";
}

export async function caseReloadOnB(pair: Pair, notes: string[], root = ROOT): Promise<string> {
  const tab = await openDeck(pair, { root });
  await scrollFrame(tab, 1500);
  const a = await anchor(tab);
  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  await rowSeen(tab);
  await until(
    "B's position in its entry",
    async () => {
      const st = await topState<{ c?: string; pos?: unknown; b?: string; e?: string } | null>(tab);
      return st?.c === B && st.pos !== undefined && st.e !== undefined && st.b === "Shopping list";
    },
    5000,
  );
  await reloadTop(tab);
  await shown(tab, cardSrc(B));
  check((await barOf(tab))?.text === "Shopping list", "no bar on B after the top reload");
  check((await boxes(tab)).length === 1, "more than one box after the top reload");
  await sleep(BORSCHT_MS + 800);
  check((await tab.frame<RowRecord>("window.__row")).marks.length === 0, "the rebuilt B marked its row again");
  const load1 = await tab.eval<string>("window.__probe.loadId");
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));
  const load2 = await tab.eval<string>("window.__probe.loadId");
  const how = load2 === load1 ? "popstate in the reloaded shell document" : "a new load of the shell page";
  notes.push(`Chromium: Back across paths after a top reload came as ${how}`);
  await samePlace(tab, a, "Back across cards after a top reload");
  const sa = await sockets(tab, A);
  check(
    sa.length === 1 && (await tokenIs(tab, sa[0]!.token, root)) && sa[0]!.state === 1,
    `A's sockets: ${JSON.stringify(sa)}`,
  );
  check((await topAddr(tab)) === addrOf(A, root), "the top address is not A's");
  check((await barOf(tab)) === null, "the bar stayed on A");
  let fwd = "";
  if (load2 === load1) {
    const bx = await boxes(tab);
    check(
      bx.length === 2 && bx[0]!.card === B && bx[0]!.cls === "card away",
      `B is not kept after the rebuild: ${JSON.stringify(bx)}`,
    );
    const markB = await tab.frame<string>("window.__frameId", frameOf(B));
    await tab.eval("history.forward(), 1");
    await shown(tab, cardSrc(B));
    check((await tab.frame<string>("window.__frameId")) === markB, "Forward gave B a new frame");
    fwd = "; Forward shows the kept B";
  }
  await noLeak(tab, root);
  noExceptions(tab, notes);
  if (root === OWNER) {
    // The reload on B asked /open/<B>?via=<A> for a new follow token; Back to A took A's token from the root it holds.
    const mints = pair.log.mints.splice(0);
    const want = [`/open/${A}`, `/open/${B}?via=${A}`];
    check(
      mints.length === 2 && mints.every((m, i) => m.url === want[i] && m.site === "same-origin" && m.answered === 200),
      `the token requests: ${JSON.stringify(mints)}`,
    );
    return `with the owner root: the reload on B asks /open/${B}?via=${A} for the token once; Back rebuilds A at row ${a.id} with A's token from it (${how}), no other request${fwd}`;
  }
  return `after a top reload on B the bar shows; Back rebuilds A from its entry at row ${a.id} (${how})${fwd}`;
}

export async function caseRefused(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const markA = await tab.frame<string>("window.__frameId");
  const h0 = await tab.history();
  const p0 = (await pushes(tab)).length;
  const same = async (what: string): Promise<void> => {
    const h = await tab.history();
    check(
      h.index === h0.index && h.urls.length === h0.urls.length,
      `${what}: history ${h0.index}/${h0.urls.length} -> ${h.index}/${h.urls.length}`,
    );
    check((await pushes(tab)).length === p0, `${what}: a push`);
    check((await tab.frame<string>("window.__frameId")) === markA, `${what}: A is not on screen in its frame`);
    check((await tab.eval<string>("location.pathname")) === `/${A}/${ROOT}/`, `${what}: the top left A`);
    check((await statusOf(tab)) === null, `${what}: the status line shows ${await statusOf(tab)}`);
  };

  /** The frame on screen's place in the top document: the toast lies over it and must not move or resize it. */
  const rect = (): Promise<string> =>
    tab.eval<string>(
      `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(Math.round).join(","); })()`,
    );
  const r0 = await rect();
  const t0 = Date.now();
  await tapIn(tab, "#to-r");
  const n1 = await until("the toast", () => noteOf(tab), 3000);
  check(
    n1.text === "This card is not open to you." && n1.button === null && n1.icon === "no" && !n1.close,
    `the toast: ${JSON.stringify(n1)}`,
  );
  const r1 = await rect();
  check(r1 === r0, `the toast moved A's frame: ${r0} -> ${r1}`);
  await still(tab);
  const over = await toastBox(tab);
  check(
    over.gap === 12 && Math.abs(over.off) <= 1 && over.h >= 44,
    `the toast is not at the bottom centre of the frame: ${JSON.stringify(over)}`,
  );
  notes.push(
    `the toast lies over the bottom centre of the frame (${over.w} x ${over.h} px, ${over.gap} px above its bottom); the frame stays at ${r0}`,
  );
  await until("R's box gone", async () => (await boxes(tab)).length === 1, 2000);
  await same("the refusal");
  check(
    (await sockets(tab, R)).every((s) => s.state === 3),
    "R's socket stays open",
  );
  await until("the note gone", async () => (await noteOf(tab)) === null, 6000);
  const gone = Date.now() - t0;
  notes.push(`refused: the note "${n1.text}" for about ${gone} ms after the tap`);

  const t1 = Date.now();
  await tapIn(tab, "#to-s");
  const op = await until("the line", async () => ((await lineOf(tab)) === "Opening…" ? Date.now() - t1 : null), 3000);
  check((await noteOf(tab)) === null, `a toast while S opens: ${JSON.stringify(await noteOf(tab))}`);
  const bx = await boxes(tab);
  check(
    bx.length === 2 && bx[1]!.cls === "card wait" && bx[1]!.inert && bx[1]!.hidden === "true",
    `boxes while S waits: ${JSON.stringify(bx)}`,
  );
  const n2 = await until("the toast for S", () => noteOf(tab), NAV_GO_MAX_MS + 3000);
  check((await lineOf(tab)) === null, "the line stayed after S failed");
  const after = Date.now() - t1;
  check(
    n2.text === "Cannot open the card. Try again." && n2.button === null && n2.icon === "again",
    `the toast for S: ${JSON.stringify(n2)}`,
  );
  check(
    after >= NAV_GO_MAX_MS - 200 && after <= NAV_GO_MAX_MS + 1500,
    `the toast for S came ${after} ms after the tap`,
  );
  check((await boxes(tab)).length === 1, "S's box stayed");
  check(
    (await sockets(tab, S)).every((s) => s.state === 3),
    "S's socket stays open",
  );
  await same("the silent card");
  notes.push(
    `silent: the line ("Opening…" for screen readers) ${op} ms after the tap, "${n2.text}" ${after} ms after it`,
  );
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  await tab.close();

  const tab2 = await openDeck(pair, { root: OWNER });
  const g0 = await tab2.history();
  await tapIn(tab2, "#to-r");
  const n3 = await until("the owner's toast", () => noteOf(tab2), 3000);
  check(
    n3.text === "This card is not open through links." && n3.button === "Open as member",
    `the owner's toast: ${JSON.stringify(n3)}`,
  );
  const armed = await tab2.eval<boolean>(`document.querySelector("#note .act").disabled`);
  await sleep(NOTE_ARM_MS + 100);
  check(
    armed && !(await tab2.eval<boolean>(`document.querySelector("#note .act").disabled`)),
    `the action is not armed ${NOTE_ARM_MS} ms after it shows`,
  );
  await sleep(1000);
  const g1 = await tab2.history();
  check(g1.index === g0.index && g1.urls.length === g0.urls.length, "the owner's refusal changed the history");
  check((await topAddr(tab2)) === `/open/${A}`, "the owner's refusal navigated");
  pair.log.mints.splice(0);
  await noLeak(tab2, OWNER);
  noExceptions(tab2, notes);
  return `a refusing card: "${n1.text}" in the toast at the bottom centre, and nothing else changes; a silent card: the line, then "${n2.text}" at ${after} ms, no push; with an owner root: "${n3.text}" with "${n3.button}", armed after 500 ms (not clicked)`;
}

export async function caseChain(pair: Pair, notes: string[], root = ROOT): Promise<string> {
  const tab = await openDeck(pair, { root });
  await scrollFrame(tab, 1200);
  const a = await anchor(tab);
  const markA = await tab.frame<string>("window.__frameId");
  const hA = (await tab.history()).index;
  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  await rowSeen(tab);
  const markB = await tab.frame<string>("window.__frameId");
  await sleep(NAV_GAP_MS + 100);
  const p0 = (await pushes(tab)).length;
  await tapIn(tab, "#to-c");
  await shown(tab, cardSrc(C));
  const made = await pushes(tab, p0);
  check(
    made.length === 1 && made[0]![3] === addrOf(C, root),
    `the push to C: ${JSON.stringify(made.map((x) => x[3]))}`,
  );
  const sc = await sockets(tab, C);
  check(sc.length === 1 && (await tokenIs(tab, sc[0]!.token, via(root))), `C's sockets: ${JSON.stringify(sc)}`);
  const sa = await sockets(tab, A);
  check(sa.length === 1 && sa[0]!.state === 3, `A did not stop when C showed: ${JSON.stringify(sa)}`);
  const bx = await boxes(tab);
  check(
    bx.length === 2 && bx[0]!.card === B && bx[0]!.cls === "card away" && bx[1]!.card === C,
    `boxes with C on screen: ${JSON.stringify(bx)}`,
  );
  check((await barOf(tab))?.text === "Recipes", "the bar on C does not name B");

  // Back to B: kept, the same frame and socket.
  const tb = await topNow(tab);
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(B));
  const f = await tab.eval<[string, number, ...unknown[]][]>("window.__probe.frames");
  const pop = (await hist(tab)).find((x) => x[0] === "popstate" && x[1] >= tb);
  const showB = f.find((x) => x[0] === "box" && x[1] >= tb && x[3] === "card" && String(x[4] ?? "").includes(`/${B}/`));
  check(pop !== undefined && showB !== undefined && showB[1] - pop[1] <= 17, "B did not show at once");
  check((await tab.frame<string>("window.__frameId")) === markB, "Back gave B a new frame");
  check((await sockets(tab, B)).length === 1, "Back opened a new socket for B");
  check((await barOf(tab))?.text === "Shopping list", "the bar on B does not name A");

  // Back to A: not kept, so it comes back from its entry.
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));
  await samePlace(tab, a, "Back to the stopped A");
  check((await tab.frame<string>("window.__frameId")) !== markA, "A was not rebuilt");
  const sa2 = await sockets(tab, A);
  check(
    sa2.length === 2 && (await tokenIs(tab, sa2[1]!.token, root)) && sa2[1]!.state === 1,
    `A's sockets: ${JSON.stringify(sa2)}`,
  );
  check((await tab.history()).index === hA, "Back twice did not land on A's entry");
  const bx2 = await boxes(tab);
  check(
    bx2.length === 2 && bx2[0]!.card === B && bx2[0]!.cls === "card away" && bx2[1]!.card === A,
    `boxes after the rebuild: ${JSON.stringify(bx2)}`,
  );
  check(
    (await sockets(tab, C)).every((s) => s.state === 3),
    "C did not stop",
  );

  // From B, its link back to A opens A's own address: a new run of A.
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(B));
  check((await tab.frame<string>("window.__frameId")) === markB, "Forward gave B a new frame");
  await sleep(NAV_GAP_MS + 100);
  const p1 = (await pushes(tab)).length;
  await tapIn(tab, "#to-a");
  await shown(tab, cardSrc(A));
  const back = await pushes(tab, p1);
  check(
    back.length === 1 && back[0]![3] === `${addrOf(A, root)}#a030`,
    `the push to A: ${JSON.stringify(back.map((x) => x[3]))}`,
  );
  const runs = (await hist(tab)).filter((x) => x[4]?.["c"] === A).map((x) => x[4]!["r"]);
  check(new Set(runs).size >= 2, `A's runs: ${JSON.stringify([...new Set(runs)])}`);
  const sa3 = await sockets(tab, A);
  check(sa3.length === 3 && (await tokenIs(tab, sa3[2]!.token, root)), `A's sockets: ${JSON.stringify(sa3)}`);
  const hits = await until(
    "A's row a030 marked and unmarked",
    async () => {
      const h = await tab.frame<{ t: number; id: string; hit: boolean; mid: number }[]>("window.__hits");
      return h.length >= 2 ? h : null;
    },
    NAV_HIT_MS + 3000,
  );
  check(
    hits[0]!.id === "a030" && hits[0]!.hit && !hits[1]!.hit && Math.abs(hits[0]!.mid) <= 25,
    `A's row marks: ${JSON.stringify(hits)}`,
  );
  // When the person sees the mark: the box's reveal against the mark, on the top's clock.
  const origin =
    (await tab.frame<number>("performance.timeOrigin")) - (await tab.eval<number>("performance.timeOrigin"));
  const reveal = (await tab.eval<[string, number, ...unknown[]][]>("window.__probe.frames"))
    .filter((x) => x[0] === "box" && x[2] === "card wait" && x[3] === "card")
    .at(-1)![1];
  notes.push(
    `A's new run at row a030: marked ${Math.round(hits[0]!.t + origin - reveal)} ms after its box showed, for ${hits[1]!.t - hits[0]!.t} ms`,
  );
  await noLeak(tab, root);
  noExceptions(tab, notes);
  if (root === OWNER) {
    const mints = pair.log.mints.splice(0);
    check(mints.length === 1 && mints[0]!.url === `/open/${A}`, `the token requests: ${JSON.stringify(mints)}`);
    return `with the owner root: A -> B -> C pushes /open/<id>?via=${A}; Back, Back rebuilds A with the token the page holds (one token request in all); B's link to A pushes /open/${A}#a030`;
  }
  return "A -> B -> C: C's socket has <A>~<root>, A stops when C shows (2 cards kept); Back shows B at once in its frame; Back again rebuilds A at its row; B's link to A opens /<A>/<root>/#a030 as a new run at that row";
}

export async function caseDeckGate(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  check(
    !(await tab.eval<boolean>("navigator.userActivation.hasBeenActive")),
    "the tab had an activation before the case",
  );
  const h0 = await tab.history();
  // 1. Script clicks: a.click() and dispatchEvent, five each, with no tap.
  await tab.frame(
    `(() => { for (let k = 0; k < 5; k++) { document.getElementById("to-b").click(); document.getElementById("to-c").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); } return 1; })()`,
  );
  await sleep(1500);
  check((await sockets(tab, B)).length === 0 && (await sockets(tab, C)).length === 0, "a script click opened a card");
  check((await tab.history()).urls.length === h0.urls.length, "a script click made an entry");
  check(
    (await tab.frame<string>("location.href")).includes(`/${A}/`) && (await tab.frame<string>("location.hash")) === "",
    "a script click moved A's frame",
  );

  // 2. The page posts nav.go on its port itself, five times in 1 s, with no tap.
  await tab.frame(
    `(async () => { for (let k = 0; k < 5; k++) { window.__port.postMessage({ jsonrpc: "2.0", id: 9000 + k, method: "nav.go", params: { id: ${JSON.stringify(B)} } }); await new Promise((r) => setTimeout(r, 200)); } return 1; })()`,
  );
  await sleep(1500);
  const posted = (await sockets(tab, B)).length;
  notes.push(
    `5 nav.go posted by A's page in 1 s with no tap in the tab: ${posted} switch(es) (no fallback, DECISIONS 113)`,
  );
  check(posted === 0, `${posted} switches from 5 posts with no tap`);
  check((await tab.history()).urls.length === h0.urls.length, "a posted nav.go with no tap made an entry");

  // 3. Two taps 200 ms apart: one switch. C's welcome waits 800 ms, so the second tap still lands on A.
  await sleep(NAV_GAP_MS + 200);
  await tab.eval(`(window.__probe.delay[${JSON.stringify(C)}] = 800, 1)`);
  const p0 = (await pushes(tab)).length;
  await tapIn(tab, "#to-c");
  await sleep(200);
  await tapIn(tab, "#to-c");
  await shown(tab, cardSrc(C), 6000);
  await sleep(500);
  check((await sockets(tab, C)).length === 1, `two taps opened ${(await sockets(tab, C)).length} sockets for C`);
  check((await pushes(tab, p0)).length === 1, "two taps made more than one entry");

  // 4. C, opened by a tap, posts nav.go to B 1.2 s after it shows, with no new tap (ARCHITECTURE 15).
  const b0 = (await sockets(tab, B)).length;
  await tab.frame(
    `(setTimeout(() => window.__port.postMessage({ jsonrpc: "2.0", id: 9100, method: "nav.go", params: { id: ${JSON.stringify(B)} } }), 1200), 1)`,
  );
  await sleep(1150);
  const active = await tab.eval<boolean>("navigator.userActivation.isActive");
  await sleep(1500);
  const chained = (await sockets(tab, B)).length > b0;
  notes.push(
    `C posted nav.go 1.2 s after it showed, with no new tap: ${chained ? "it switched to B" : "no switch"} (the top's isActive just before: ${active})`,
  );
  if (chained) await shown(tab, cardSrc(B));
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  await tab.close();

  // 5. In a new tab with no tap at all, a posted nav.go opens nothing (DECISIONS 113). Then a tap switches to B, and the
  // mouse's back button over the bar returns to A (ARCHITECTURE 9.13 item 8). Chromium's toolbar Back skips an entry
  // that got no activation while it was current; A got the tap, so it must not be skipped. The button's press is
  // itself an activation of the top document, so this shows only what that button does (headless has no toolbar).
  const t2 = await openDeck(pair, { before: true });
  check(
    !(await t2.eval<boolean>("navigator.userActivation.hasBeenActive")),
    "the new tab had an activation before step 5",
  );
  const g0 = await t2.history();
  await t2.frame(
    `(window.__port.postMessage({ jsonrpc: "2.0", id: 9200, method: "nav.go", params: { id: ${JSON.stringify(B)} } }), 1)`,
  );
  await sleep(1500);
  check((await sockets(t2, B)).length === 0, "a nav.go with no tap in the new tab opened B");
  check((await t2.history()).urls.length === g0.urls.length, "a nav.go with no tap in the new tab made an entry");
  await tapIn(t2, "#to-b");
  await shown(t2, cardSrc(B));
  const at = await t2.eval<{ x: number; y: number }>(
    `(() => { const r = document.getElementById("back").getBoundingClientRect(); return { x: r.right - 10, y: r.top + r.height / 2 }; })()`,
  );
  await t2.click(at.x, at.y, { button: "back" });
  await sleep(1500);
  const g1 = await t2.history();
  const skipped = g1.index < g0.index;
  notes.push(
    `a tapped switch, then the mouse's back button on B: tab index ${g0.index + 1} -> ${g1.index} (A is ${g0.index}, the page before it ${g0.index - 1}): ${skipped ? "it skipped A" : "it stopped at A"}; the toolbar's Back is to verify by hand`,
  );
  check(
    g1.index === g0.index,
    `the mouse's back button after a tapped switch went to index ${g1.index}, not A's ${g0.index}`,
  );
  return `script clicks open nothing; 5 posted nav.go with no tap give no switch; two taps 200 ms apart give one; C's own nav.go 1.2 s after it showed: ${chained ? "switched (within the tap's activation, the documented limit)" : "no switch"}; a new tab with no tap: a posted nav.go opens nothing; the mouse's back button after a tapped switch stops at A`;
}

/**
 * A tap on a kartka: link that the page's own handler keeps from rt's listener on window: one that stops the
 * propagation on the link, one whose parent sets `cancelBubble`, and one in an open shadow root (9.13 item 1). Each
 * opens B in place with one entry; A's frame never becomes an error page. A link whose `onclick` returns false opens
 * B too: rt cancels natively first, so it cannot see that cancel (the documented limit).
 */
export async function caseStopped(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const markA = await tab.frame<string>("window.__frameId");
  const h0 = await tab.history();
  const ways: [string, string][] = [
    ["#to-b-stop", `/${B}/${via(ROOT)}/#borscht`],
    ["#to-b-anc", `/${B}/${via(ROOT)}/`],
    ["#host", `/${B}/${via(ROOT)}/#borscht`],
    ["#to-b-false", `/${B}/${via(ROOT)}/#beets`],
  ];
  for (const [sel, path] of ways) {
    const p0 = (await pushes(tab)).length;
    await tapIn(tab, sel);
    await shown(tab, cardSrc(B));
    const made = await pushes(tab, p0);
    check(made.length === 1 && made[0]![3] === path, `${sel}: pushes ${JSON.stringify(made.map((x) => x[3]))}`);
    const h1 = await tab.history();
    check(
      h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1,
      `${sel}: history ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`,
    );
    await tab.eval("history.back(), 1");
    await shown(tab, cardSrc(A));
    check((await tab.frame<string>("window.__frameId")) === markA, `${sel}: A's frame is not the same frame`);
    check((await tab.frame<string>("location.pathname")).includes(`/${A}/`), `${sel}: A's frame left the card`);
    check((await tab.history()).index === h0.index, `${sel}: Back did not land on A's entry`);
    await sleep(NAV_GAP_MS + 100);
  }
  const seen = await tab.frame<boolean[]>("window.__seen");
  check(JSON.stringify(seen) === "[false,false]", `the page's handlers saw defaultPrevented ${JSON.stringify(seen)}`);
  notes.push(`the page's own handlers saw defaultPrevented ${JSON.stringify(seen)} (rt's cancel is hidden from them)`);
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  notes.push("an onclick that returns false: B opens (rt does not see that cancel)");
  return "stopPropagation on the link, cancelBubble on its parent, a link in an open shadow root, and an onclick that returns false: each tap opens B in place with one entry, and Back shows A's same frame";
}

/**
 * PR-F1: the top's activation as the shell sees it at each `nav.go`, recorded before the shell's handler runs, and
 * how long after the message it showed (null while it waits, -1 if never in 3 s).
 */
const FIRST_TAP_SCRIPT = `(() => {
  window.__f1 = [];
  const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
  Object.defineProperty(MessagePort.prototype, "onmessage", {
    configurable: true,
    enumerable: d.enumerable,
    get() { return d.get.call(this); },
    set(fn) {
      d.set.call(this, typeof fn !== "function" ? fn : function (e) {
        if (e.data && e.data.method === "nav.go") {
          const t0 = performance.now();
          const r = { act: navigator.userActivation.isActive, vis: document.visibilityState, late: null };
          window.__f1.push(r);
          const poll = () => {
            if (navigator.userActivation.isActive) r.late = Math.round((performance.now() - t0) * 10) / 10;
            else if (performance.now() - t0 < 3000) setTimeout(poll, 0);
            else r.late = -1;
          };
          if (r.act) r.late = 0;
          else setTimeout(poll, 0);
        }
        return fn.call(this, e);
      });
    },
  });
})();`;

/** Taps per way and pair in case 38. */
const FIRST_TAPS = 10;
type Way = "touch" | "mouse" | "Enter";
type FirstTap = { act: boolean; vis: string; late: number | null };

/**
 * The first tap on a kartka: link of a document, which has no activation yet (a person who scrolled and read, then
 * taps): each time a new tab at A, then one tap on #to-b by touch, by mouse, or Enter on the focused link. The card's
 * frame is in another process (desktop Chromium isolates sandboxed frames), so the tap's activation reaches the top
 * through the browser while rt's nav.go comes straight over the port, and may come first (PR-F1: Enter, and touch
 * under load). Each nav.go of `pair` must open B. `others` are only counted (a release's shell).
 */
export async function caseFirstTap(pair: Pair, notes: string[], others: Pair[] = []): Promise<string> {
  const ways: Way[] = ["touch", "mouse", "Enter"];
  const out: string[] = [];
  const bad: string[] = [];
  for (const p of [pair, ...others]) {
    for (const way of ways) {
      const c = { sent: 0, late: 0, opened: 0, lost: 0, lags: [] as number[] };
      for (let k = 0; k < FIRST_TAPS; k++) {
        const tab = await openDeck(p, { script: FIRST_TAP_SCRIPT });
        check(
          !(await tab.eval<boolean>("navigator.userActivation.isActive")),
          `${p.label}: the new tab had an activation`,
        );
        if (way === "touch") await tapIn(tab, "#to-b");
        else if (way === "mouse") await tab.clickIn("#to-b", false, { still: true });
        else {
          await tab.frame(`(document.getElementById("to-b").focus(), 1)`);
          await tab.key("Enter", "Enter", 13);
        }
        const go = await settle(
          () => tab.eval<FirstTap[]>("window.__f1"),
          (v) => v.length > 0 && v[0]!.late !== null,
          2000,
        );
        if (go.length === 0) c.lost++;
        else {
          c.sent++;
          if (!go[0]!.act) {
            c.late++;
            c.lags.push(go[0]!.late!);
          }
          check(go[0]!.vis === "visible", `${p.label}: nav.go came to a hidden top`);
          if (
            (
              await settle(
                () => sockets(tab, B),
                (s) => s.length > 0,
                1500,
              )
            ).length > 0
          ) {
            c.opened++;
            // B on screen, and its frame's first messages in (the recording).
            await shown(tab, cardSrc(B));
            await still(tab);
            await sleep(400);
          }
        }
        noExceptions(tab, notes);
        await tab.close();
        opened.splice(opened.indexOf(tab), 1);
      }
      const line = `${p.label}, ${way}: ${FIRST_TAPS} taps, ${c.sent} nav.go, ${c.late} before the top's activation (it came ${JSON.stringify(c.lags)} ms later), ${c.opened} opened B, ${c.lost} with no nav.go`;
      notes.push(line);
      out.push(`${way} ${c.opened}/${c.sent}`);
      if (p === pair && c.lost > 0) bad.push(`${line}: a tap sent nothing`);
      if (p === pair && c.opened < c.sent) bad.push(`${line}: the shell dropped a tapped switch`);
    }
  }
  // The others are counted to the end first.
  check(bad.length === 0, bad.join("; "));
  return `the first tap of a new tab opens B each time: ${out.slice(0, ways.length).join(", ")} (B opened / nav.go)`;
}
