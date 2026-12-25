import { inflateSync } from "node:zlib";
import { SCREEN, Tab, sleep, until } from "../cdp.ts";
import { topScript } from "../fixtures.ts";
import {
  FOLD_MS,
  LATE_MS,
  LINE_MIN_MS,
  LOADER_MS,
  LOCALE_WAIT_MS,
  NAV_GAP_MS,
  NAV_REVEAL_MAX_MS,
  OFFLINE_MS,
  ONLINE_MS,
  OPENING_MS,
} from "../harness/imports.ts";
import { A, B, BARE, C, OWNER, REV1, ROOT, SCHEMED, fixtures } from "../harness/probe.ts";
import { browser, check, noExceptions, opened, settle } from "../harness/run.ts";
import {
  DARK,
  LIGHT,
  SHOTS,
  addrOf,
  cardSrc,
  lineOf,
  noteOf,
  openDeck,
  shot,
  shown,
  sockets,
  stateOf,
  statusOf,
  tapIn,
  toastBox,
  topNow,
  still,
} from "../harness/tab.ts";
import type { Build } from "../servers/builds.ts";
import type { Fixture } from "../servers/content.ts";
import type { Pair } from "../servers/pair.ts";
import { recordPart } from "../record/recorder.ts";

/**
 * A link that does not work (decision 119): the server answers `bye revoked` and 4000 at once, as the Worker now does
 * for a forged token too, and the shell shows "This link doesn't work" with whom to ask, never "No connection", and
 * opens no second socket.
 */
export async function caseGone(pair: Pair, notes: string[]): Promise<string> {
  const GONE = "This link doesn't work. Ask the person who shared it for a new link.";
  const tab = await pair.tab();
  opened.push(tab);
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: topScript({
      cards: { [A]: { rev: REV1, level: "data", docs: [], token: ROOT } },
      strict: true,
      secrets: [],
    }),
  });
  const seen = new Set<string>();
  const t0 = Date.now();
  await tab.navigate(`${pair.shell}/${A}/${ROOT.slice(0, -2)}BB/`);
  const end = await until(
    "the end screen",
    async () => {
      const t = await statusOf(tab);
      if (t !== null) seen.add(t);
      return t === GONE ? Date.now() - t0 : null;
    },
    5000,
  );
  await sleep(1500);
  const socks = await tab.eval<number>("window.__probe.sockets.length");
  check(socks === 1, `sockets: ${socks}`);
  check(!seen.has("No connection.") && (await statusOf(tab)) === GONE, `the statuses: ${JSON.stringify([...seen])}`);
  check(
    (await tab.eval<number>(`document.querySelectorAll("#status button").length`)) === 0,
    "a button on the link holder's screen",
  );
  check((await tab.eval<number>(`document.querySelectorAll("#stage iframe").length`)) === 0, "a frame stayed");
  check((await stateOf(tab)) === "link", `data-state: ${await stateOf(tab)}`);
  noExceptions(tab, notes);
  notes.push(
    `a forged link: "${GONE}" ${end} ms after the navigation, one socket, statuses seen ${JSON.stringify([...seen])}`,
  );
  return `a link that does not work shows "${GONE}" at once (${end} ms), no "No connection", no second socket, no button`;
}

// -------------------------------------------------------------------------------------------------------------

// -------------------------------------------------------------------------------------------------------------
// The base of the chrome (decision 121): the card's canvas in dark mode, and the chrome's language

/** The RGB of pixel (x, y) of a PNG (8 bits, RGB or RGBA, not interlaced): the probe's screenshots stay in memory. */
function rgbAt(png: Buffer, x: number, y: number): [number, number, number] {
  let at = 8;
  let w = 0;
  let type = 0;
  const idat: Buffer[] = [];
  while (at < png.length) {
    const len = png.readUInt32BE(at);
    const kind = png.toString("latin1", at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (kind === "IHDR") {
      w = data.readUInt32BE(0);
      check(data[8] === 8 && data[12] === 0, "a PNG of another depth or interlaced");
      type = data[9]!;
    } else if (kind === "IDAT") idat.push(data);
    at += len + 12;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  check(bpp > 0, `a PNG of colour type ${type}`);
  const raw = inflateSync(Buffer.concat(idat));
  const line = w * bpp;
  let prev = Buffer.alloc(line);
  let row = prev;
  for (let r = 0; r <= y; r++) {
    const f = raw[r * (line + 1)]!;
    const src = raw.subarray(r * (line + 1) + 1, (r + 1) * (line + 1));
    row = Buffer.alloc(line);
    for (let i = 0; i < line; i++) {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]!;
      row[i] = (src[i]! + pred) & 255;
    }
    prev = row;
  }
  return [row[x * bpp]!, row[x * bpp + 1]!, row[x * bpp + 2]!];
}

/** The colour on screen at (x, y) of the top document, in CSS px: a 2 by 2 screenshot, decoded, never written. */
async function pixel(tab: Tab, x: number, y: number): Promise<[number, number, number]> {
  const shot = await tab.send("Page.captureScreenshot", {
    format: "png",
    clip: { x, y, width: 2, height: 2, scale: 1 },
  });
  return rgbAt(Buffer.from(String(shot["data"]), "base64"), 0, 0);
}

const near = (a: readonly number[], b: readonly number[], d = 8): boolean =>
  a.every((v, i) => Math.abs(v - b[i]!) <= d);

/**
 * The card's canvas (base.md 2.4, csswg #4772): the page says `color-scheme: light dark`, and `.frame` pins light. In
 * dark mode a card with no scheme and no background still shows the shell's dark background through its transparent
 * canvas. The control: the frame element made dark through CSSOM (the page's CSP does not stop it) gives the same card
 * an opaque white canvas, the look that the pin prevents.
 */
export async function caseCanvas(pair: Pair, notes: string[]): Promise<string> {
  const DARK = [{ name: "prefers-color-scheme", value: "dark" }];
  const tab = await pair.tab();
  opened.push(tab);
  await tab.emulateMedia(DARK);
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: topScript({
      cards: { [BARE]: { rev: REV1, level: "data", docs: [] }, [SCHEMED]: { rev: REV1, level: "data", docs: [] } },
      strict: true,
    }),
  });
  await tab.navigate(pair.card(BARE));
  await shown(tab, cardSrc(BARE));
  const spot = await tab.eval<{ x: number; y: number }>(
    `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom - 40) }; })()`,
  );
  const look = await tab.eval<{ root: string; frame: string; bg: string; state: string | null }>(
    `(() => ({ root: getComputedStyle(document.documentElement).colorScheme, frame: getComputedStyle(document.querySelector(${JSON.stringify(SCREEN)})).colorScheme, bg: getComputedStyle(document.body).backgroundColor, state: document.documentElement.getAttribute("data-state") }))()`,
  );
  check(look.root === "light dark" && look.frame === "light", `the schemes: ${JSON.stringify(look)}`);
  check(look.state === "live", `data-state: ${look.state}`);
  const bg = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(look.bg)?.slice(1).map(Number) ?? [];
  check(bg.length === 3 && bg.every((v) => v < 40), `the shell's dark background: ${look.bg}`);
  await still(tab);
  const through = await pixel(tab, spot.x, spot.y);
  check(
    near(through, bg),
    `dark mode, a card with no scheme: ${JSON.stringify(through)} on screen, not the shell's ${look.bg}`,
  );

  // The control: the frame element dark, the card light, so the browser paints the card's own (white) canvas.
  await tab.eval(`document.querySelector(${JSON.stringify(SCREEN)}).style.colorScheme = "dark", 1`);
  await still(tab);
  const opaque = await pixel(tab, spot.x, spot.y);
  check(
    opaque.every((v) => v > 235),
    `the control (frame dark): ${JSON.stringify(opaque)}, not an opaque white canvas`,
  );
  await tab.eval(`document.querySelector(${JSON.stringify(SCREEN)}).style.colorScheme = "", 1`);
  await still(tab);
  const back = await pixel(tab, spot.x, spot.y);
  check(near(back, bg), `after the control: ${JSON.stringify(back)}`);

  // A card that asks for `light dark` gets its own dark canvas, as it asked.
  await tab.navigate(pair.card(SCHEMED));
  await shown(tab, cardSrc(SCHEMED));
  await still(tab);
  const own = await pixel(tab, spot.x, spot.y);
  check(
    own.every((v) => v < 60),
    `a card in light dark: ${JSON.stringify(own)}`,
  );

  // Light mode: the shell's light background, and the same transparent canvas.
  await tab.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  await tab.navigate(pair.card(BARE));
  await shown(tab, cardSrc(BARE));
  await still(tab);
  const light = await pixel(tab, spot.x, spot.y);
  const lightBg = await tab.eval<string>("getComputedStyle(document.body).backgroundColor");
  check(
    light.every((v) => v > 235) && lightBg === "rgb(255, 255, 255)",
    `light mode: ${JSON.stringify(light)} on ${lightBg}`,
  );
  noExceptions(tab, notes);
  notes.push(
    `at (${spot.x}, ${spot.y}): dark ${JSON.stringify(through)} (shell ${look.bg}), control ${JSON.stringify(opaque)}, light dark card ${JSON.stringify(own)}, light ${JSON.stringify(light)}`,
  );
  return `dark mode: a card with no scheme shows the shell's ${look.bg} through its canvas; with the frame made dark it turns opaque white (the control); a light dark card is dark; light mode is white`;
}

/**
 * The chrome's language (decision 121): the phone's languages through the DevTools protocol's Accept-Language
 * override (navigator.languages follows it, word for word: so no q-values here). Ukrainian: one fetch of /l-uk.<hash>.json, the end screen and `lang` in
 * Ukrainian. Russian alone: English, with no fetch. Russian then Ukrainian: Ukrainian. A slow file: the card opens
 * without it, the end screen waits at most 800 ms in English, and the words change when the file comes.
 */
/** One sample of the toast in a frame: [ms from the start, hidden, display, opacity, translateY]. */
type ToastSample = [number, boolean, string, number, number];
/** Samples the toast in each frame for `ms`, into window.__toast (read it with toastSamples). */
const sampleToast = (tab: Tab, ms: number): Promise<unknown> =>
  tab.eval(
    `(() => { const n = document.getElementById("note"); const t0 = performance.now(); const out = (window.__toast = []); const f = () => { const c = getComputedStyle(n); const m = new DOMMatrixReadOnly(c.transform === "none" ? undefined : c.transform); out.push([Math.round(performance.now() - t0), n.hidden, c.display, Math.round(Number(c.opacity) * 100) / 100, Math.round(m.m42 * 10) / 10]); if (performance.now() - t0 < ${ms}) requestAnimationFrame(f); else window.__toastDone = true; }; window.__toastDone = false; f(); return 1; })()`,
  );
/** The samples of the last sampleToast, once its time is over. */
const toastSamples = async (tab: Tab): Promise<ToastSample[]> => {
  await until("the toast's samples", () => tab.eval<boolean>("window.__toastDone === true"), 5000);
  return tab.eval("window.__toast");
};
const OFFLINE = "Offline. Changes will be saved when the connection is back.";

/**
 * The entry and the exit of the toast from its samples: the entry starts under its place (translateY > 0) at a low
 * opacity and ends at rest; the exit fades and sinks while it still shows (display is not none), then it goes.
 */
function enterExit(xs: ToastSample[], dir: "in" | "out", reduce: boolean): string {
  const on = xs.filter((x) => (dir === "in" ? !x[1] : x[1]));
  check(on.length >= 3, `${dir}: too few frames ${JSON.stringify(xs)}`);
  const first = on[0]!;
  if (dir === "in") {
    const rest = on.find((x) => x[3] === 1 && x[4] === 0);
    check(first[3] < 0.6, `in: the first frame is at opacity ${first[3]}`);
    check(
      reduce ? on.every((x) => x[4] === 0) : first[4] > 20,
      `in: the first frame at translateY ${first[4]}${reduce ? " (reduced motion: no move)" : ""}`,
    );
    check(rest !== undefined, `in: never at rest ${JSON.stringify(on.slice(-3))}`);
    const ms = rest[0] - first[0];
    check(ms >= (reduce ? 80 : 200) && ms <= (reduce ? 300 : 500), `in: at rest after ${ms} ms`);
    return `in ${ms} ms from translateY ${first[4]} px, opacity ${first[3]}`;
  }
  const mid = on.filter((x) => x[2] !== "none" && x[3] > 0 && x[3] < 1);
  const gone = on.find((x) => x[2] === "none");
  check(mid.length >= 2, `out: it did not fade ${JSON.stringify(on.slice(0, 8))}`);
  check(
    mid.every((x) => x[4] >= 0 && x[4] <= (reduce ? 0 : 8)),
    `out: translateY ${JSON.stringify(mid.map((x) => x[4]))}`,
  );
  check(gone !== undefined, "out: still displayed");
  const ms = gone[0] - first[0];
  check(ms >= 100 && ms <= 400, `out: gone after ${ms} ms`);
  return `out in ${ms} ms, down to ${Math.max(...mid.map((x) => x[4]))} px`;
}

export async function caseToast(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const rect = (t: Tab): Promise<string> =>
    t.eval<string>(
      `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(Math.round).join(","); })()`,
    );
  const r0 = await rect(tab);
  const tries = async (): Promise<number> => (await sockets(tab, A)).length;
  // A drop that the next socket heals at once (a phone tab that wakes up): no toast at all, and no "Back online".
  const s0 = await tries();
  await tab.eval(
    `(() => { const n = document.getElementById("note"); window.__shown = 0; new MutationObserver(() => { if (!n.hidden) window.__shown++; }).observe(n, { attributes: true, attributeFilter: ["hidden"] }); window.__probe.drop(); return 1; })()`,
  );
  await sleep(OFFLINE_MS + 2500);
  const healed = {
    shown: await tab.eval<number>("window.__shown"),
    state: await stateOf(tab),
    tries: (await tries()) - s0,
  };
  check(
    healed.shown === 0 && healed.state === "live" && healed.tries >= 1,
    `a drop healed at once: ${JSON.stringify(healed)}`,
  );
  // The network goes: the socket drops, and each new one fails. The toast waits OFFLINE_MS.
  await tab.eval("(window.__probe.offline = true, window.__probe.drop(), 1)");
  await sleep(OFFLINE_MS - 500);
  check(
    (await noteOf(tab)) === null && (await stateOf(tab)) === "offline",
    `the offline toast before ${OFFLINE_MS} ms`,
  );
  await sampleToast(tab, 1200);
  const t = await until("the offline toast", () => noteOf(tab), 4000);
  check(
    t.text === OFFLINE && t.icon === "off" && t.close && t.button === null,
    `the offline toast: ${JSON.stringify(t)}`,
  );
  check(
    (await statusOf(tab)) === null && (await stateOf(tab)) === "offline",
    `the status line ${await statusOf(tab)}, state ${await stateOf(tab)}`,
  );
  const enter = enterExit(await toastSamples(tab), "in", false);
  check((await rect(tab)) === r0, `the toast moved the frame: ${r0} -> ${await rect(tab)}`);
  // The tab has a fine pointer (a PC window, PC А): the bottom left, 16 px in, up to 360 px wide.
  const box = await toastBox(tab);
  check(
    box.gap === 16 && box.left === 16 && box.h >= 44 && box.w <= Math.min(360, box.vw - 28),
    `the toast's place: ${JSON.stringify(box)}`,
  );
  // A failed reconnect says offline again: the same toast stays, no new entry.
  await tab.eval(`(document.querySelector("#note p").dataset.mark = "1", 1)`);
  const n0 = await tries();
  await until("a failed reconnect", async () => (await tries()) > n0, 6000);
  await sleep(100);
  check(
    (await tab.eval<string | undefined>(`document.querySelector("#note p")?.dataset.mark`)) === "1",
    "a failed reconnect showed the toast again",
  );

  // The close, a real tap: it hides, the state stays, and the next failed reconnect does not bring it back.
  const x = await tab.eval<{ x: number; y: number; w: number; h: number }>(
    `(() => { const r = document.querySelector("#note .x").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.round(r.width), h: Math.round(r.height) }; })()`,
  );
  await sampleToast(tab, 500);
  await tab.click(x.x, x.y);
  const exit = enterExit(await toastSamples(tab), "out", false);
  check(
    (await noteOf(tab)) === null && (await stateOf(tab)) === "offline" && (await statusOf(tab)) === null,
    "the close did not hide the toast, or changed the state",
  );
  const n1 = await tries();
  await until("another failed reconnect", async () => (await tries()) > n1, 8000);
  await sleep(100);
  check((await noteOf(tab)) === null, "a failed reconnect brought the hidden toast back");

  // The network comes back: "Back online" for about 2 s, the state live.
  await tab.eval("(window.__probe.offline = false, 1)");
  const back = await until(
    "Back online",
    async () => {
      const n = await noteOf(tab);
      return n?.text === "Back online" ? { n, at: Date.now() } : null;
    },
    20000,
  );
  check(back.n.icon === "on" && !back.n.close && back.n.button === null, `Back online: ${JSON.stringify(back.n)}`);
  check(
    (await stateOf(tab)) === "live" && (await statusOf(tab)) === null,
    `after Back online: ${await stateOf(tab)}, ${await statusOf(tab)}`,
  );
  await until("Back online gone", async () => (await noteOf(tab)) === null, ONLINE_MS + 2000);
  const held = Date.now() - back.at;
  check(held >= ONLINE_MS - 400 && held <= ONLINE_MS + 700, `Back online stayed ${held} ms`);
  check((await rect(tab)) === r0, "the frame moved");
  noExceptions(tab, notes);
  notes.push(`offline: ${enter}; the close ${x.w} x ${x.h} px: ${exit}; Back online for about ${held} ms`);

  // Lines at 360 px and at 1280 px: the offline toast and Back online on a phone (touch), the owner's note with its
  // action on a PC window at 1280 px (a click) and on a phone at 360 px (a tap, which turns touch on for the tab).
  const lines: string[] = [];
  const at = async (t2: Tab, w: number): Promise<void> => {
    await t2.send("Emulation.setDeviceMetricsOverride", { width: w, height: 760, deviceScaleFactor: 1, mobile: false });
    await still(t2);
  };
  await at(tab, 360);
  await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await tab.eval("(window.__probe.offline = true, window.__probe.drop(), 1)");
  await until("the offline toast at 360 px", async () => (await noteOf(tab))?.text === OFFLINE, 4000);
  await still(tab);
  const b360 = await toastBox(tab);
  check(
    b360.vw === 360 && b360.w <= 336 && b360.gap === 12 && Math.abs(b360.off) <= 1,
    `at 360 px: ${JSON.stringify(b360)}`,
  );
  lines.push(`offline at 360 px: ${b360.lines} lines, ${b360.w} x ${b360.h} px`);
  await tab.eval("(window.__probe.offline = false, 1)");
  await until("Back online at 360 px", async () => (await noteOf(tab))?.text === "Back online", 20000);
  await still(tab);
  const o360 = await toastBox(tab);
  check(o360.lines === 1, `Back online at 360 px: ${JSON.stringify(o360)}`);
  lines.push(`Back online at 360 px: ${o360.lines} line, ${o360.w} x ${o360.h} px`);
  noExceptions(tab, notes);
  await tab.close();
  opened.splice(opened.indexOf(tab), 1);

  const own = await openDeck(pair, { root: OWNER });
  for (const w of [1280, 360]) {
    const pc = w === 1280;
    await at(own, w);
    await sleep(NAV_GAP_MS);
    await (pc ? own.clickIn("#to-r", false, { still: true }) : tapIn(own, "#to-r"));
    await until(`the owner's toast at ${w} px`, async () => (await noteOf(own))?.button === "Open as member", 4000);
    await still(own);
    const m = await toastBox(own);
    const act = await own.eval<{ h: number; below: boolean; right: number }>(
      `(() => { const a = document.querySelector("#note .act").getBoundingClientRect(); const p = document.querySelector("#note p").getBoundingClientRect(); const t = document.getElementById("note").getBoundingClientRect(); return { h: Math.round(a.height), below: a.top >= p.bottom - 1, right: Math.round(t.right - a.right) }; })()`,
    );
    const place = pc
      ? m.gap === 16 && m.left === 16 && m.w <= 360
      : m.gap === 12 && Math.abs(m.off) <= 1 && m.w <= Math.min(448, w - 24);
    check(place && act.h === 32, `the owner's toast at ${w} px: ${JSON.stringify({ m, act })}`);
    lines.push(
      `the owner's note at ${w} px: ${m.lines} lines, ${m.w} x ${m.h} px, the action ${act.below ? "on its own row" : "beside the text"}, ${act.right} px from the right`,
    );
    await until("the owner's toast gone", async () => (await noteOf(own)) === null, 10000);
  }
  pair.log.mints.splice(0);
  noExceptions(own, notes);
  await own.close();
  opened.splice(opened.indexOf(own), 1);
  notes.push(lines.join("; "));

  // Reduced motion: the toast only fades.
  const calm = await openDeck(pair, { media: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await calm.eval("(window.__probe.offline = true, window.__probe.drop(), 1)");
  await sleep(OFFLINE_MS - 300);
  await sampleToast(calm, 900);
  await until("the offline toast with reduced motion", () => noteOf(calm), 4000);
  const cin = enterExit(await toastSamples(calm), "in", true);
  await sampleToast(calm, 400);
  await calm.eval(`(document.querySelector("#note .x").click(), 1)`);
  const cout = enterExit(await toastSamples(calm), "out", true);
  await calm.eval("(window.__probe.offline = false, 1)");
  noExceptions(calm, notes);
  notes.push(`reduced motion: ${cin}; ${cout}`);
  return `Offline in the toast with a close (the status line hidden, the state offline), Back online for about ${held} ms; at the bottom left on a PC window (16 px in, up to 360 px), at the bottom centre on a phone (12 px above the frame's bottom); the frame never moves; it rises in and sinks out, and only fades with reduced motion`;
}

/** One sample of a card box: [ms, card, class, opacity, translateX, visibility, the line on]. */
type BoxSample = [number, string, string, number, number, string, boolean];
/**
 * From now on, each change of a box's class starts 500 ms of samples of every box (window.__mv), each change of the
 * line's class is logged (window.__line: [ms, on, the card on screen]) and each layout shift too (window.__ls).
 */
const watchMotion = (tab: Tab): Promise<unknown> =>
  tab.eval(`(() => {
    const st = document.getElementById("stage");
    const line = document.getElementById("line");
    const cardOf = (b) => (b?.querySelector("iframe")?.getAttribute("src") ?? "").split("/")[3] ?? "";
    window.__mv = []; window.__line = []; window.__ls = [];
    let end = 0;
    const f = () => {
      for (const b of st.querySelectorAll(":scope > .card")) {
        const c = getComputedStyle(b);
        const m = new DOMMatrixReadOnly(c.transform === "none" ? undefined : c.transform);
        window.__mv.push([Math.round(performance.now()), cardOf(b), b.className, Math.round(Number(c.opacity) * 100) / 100, Math.round(m.m41 * 10) / 10, c.visibility, line.classList.contains("on")]);
      }
      if (performance.now() < end) requestAnimationFrame(f);
    };
    new MutationObserver((rs) => {
      if (rs.some((r) => r.target === line)) window.__line.push([Math.round(performance.now()), line.classList.contains("on"), cardOf(st.querySelector(":scope > .card:not(.away):not(.wait)"))]);
      if (!rs.some((r) => r.target !== line)) return;
      const go = performance.now() >= end;
      end = performance.now() + 500;
      if (go) requestAnimationFrame(f);
    }).observe(st, { subtree: true, attributes: true, attributeFilter: ["class"] });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__ls.push([Math.round(e.startTime), e.value]); }).observe({ type: "layout-shift" });
    return 1;
  })()`);
const motion = async (tab: Tab, from: number): Promise<BoxSample[]> =>
  (await tab.eval<BoxSample[]>("window.__mv")).filter((x) => x[0] >= from);

/**
 * Checks one switch from `out` to `inn` in its samples: the card that comes moves in from `sign` × 24 px to 0 and fades
 * in; the one that leaves moves to −sign × 24 px, fades out first, and is visible while it moves and hidden at the end.
 */
function oneSwitch(xs: BoxSample[], out: string, inn: string, sign: 1 | -1 | 0): string {
  const a = xs.filter((x) => x[1] === out && x[2] === "card away");
  const b = xs.filter((x) => x[1] === inn && x[2] === "card");
  check(a.length >= 3 && b.length >= 3, `too few frames: ${JSON.stringify(xs.slice(0, 12))}`);
  const b0 = b[0]!;
  const a1 = a.at(-1)!;
  const b1 = b.at(-1)!;
  if (sign === 0)
    check(
      xs.every((x) => x[4] === 0),
      `a box moved with reduced motion: ${JSON.stringify(xs.filter((x) => x[4] !== 0).slice(0, 4))}`,
    );
  else {
    check(Math.sign(b0[4]) === sign && Math.abs(b0[4]) >= 10, `${inn} came from translateX ${b0[4]}`);
    check(
      a.some((x) => Math.sign(x[4]) === -sign && x[5] === "visible"),
      `${out} did not move away while visible: ${JSON.stringify(a.slice(0, 6))}`,
    );
    check(Math.abs(a1[4]) === 24, `${out} ended at translateX ${a1[4]}`);
    // A fade-through: no frame shows both cards at more than half.
    for (const x of b) {
      const y = a.find((z) => z[0] === x[0]);
      check(y === undefined || x[3] <= 0.5 || y[3] <= 0.5, `both cards at once: ${JSON.stringify([x, y])}`);
    }
  }
  check(a.some((x) => x[3] > 0 && x[3] < 1) || a[0]![3] === 0, `${out} did not fade`);
  check(a1[5] === "hidden" && a1[3] === 0, `${out} at the end: ${JSON.stringify(a1)}`);
  check(b1[3] === 1 && b1[4] === 0 && b1[5] === "visible", `${inn} at the end: ${JSON.stringify(b1)}`);
  const rest = b.find((x) => x[3] === 1 && x[4] === 0)!;
  const hid = a.find((x) => x[5] === "hidden")!;
  return `${inn} at rest after ${rest[0] - b0[0]} ms, ${out} hidden after ${hid[0] - a[0]![0]} ms`;
}

/**
 * The line of the switch that started at `t0` (9.13 item 7): none when the new card showed within 300 ms; else it came
 * once, at least 300 ms after the tap, while the old card was still on screen, and it went within 400 ms of the reveal.
 */
async function lineRule(tab: Tab, t0: number, old: string): Promise<string> {
  const lg = (await tab.eval<[number, boolean, string][]>("window.__line")).filter((x) => x[0] >= t0);
  const reveal = (await tab.eval<[string, number, ...unknown[]][]>("window.__probe.frames")).find(
    (x) => x[0] === "box" && x[1] >= t0 && x[3] === "card",
  );
  check(reveal !== undefined, "no reveal");
  const ms = Math.round(reveal[1] - t0);
  const on = lg.filter((x) => x[1]);
  if (ms < 290) {
    check(on.length === 0, `the line on a switch of ${ms} ms: ${JSON.stringify(lg)}`);
    return `${ms} ms, no line`;
  }
  const off = lg.find((x) => !x[1] && on[0] !== undefined && x[0] > on[0][0]);
  check(on.length === 1 && off !== undefined, `the line on a switch of ${ms} ms: ${JSON.stringify(lg)}`);
  const at = Math.round(on[0]![0] - t0);
  const after = Math.round(off[0] - reveal[1]);
  check(
    at >= OPENING_MS - 10 && on[0]![2] === old,
    `the line came ${at} ms after the tap, with ${on[0]![2]} on screen`,
  );
  check(
    after >= -1 && after <= LINE_MIN_MS && off[0] - on[0]![0] >= LINE_MIN_MS - 5,
    `the line went ${after} ms after the reveal, ${Math.round(off[0] - on[0]![0])} ms after it came`,
  );
  return `${ms} ms, the line ${at} ms after the tap, off ${after} ms after the reveal`;
}

export async function caseMotion(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  await watchMotion(tab);
  const nav = (): Promise<string | null> => tab.eval(`document.documentElement.getAttribute("data-nav")`);
  const said: string[] = [];

  // A to B: forward. B's page waits for its row before nav.ready, so this switch is a slow one.
  const lines: string[] = [];
  let t0 = await topNow(tab);
  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  check((await settle(nav, (v) => v === "forward")) === "forward", `data-nav after A to B: ${await nav()}`);
  said.push(`forward ${oneSwitch(await motion(tab, t0), A, B, 1)}`);
  lines.push(`A to B ${await lineRule(tab, t0, A)}`);

  // B to C: no layout shift and no sideways overflow; then Back (back) and Forward (forward).
  await sleep(NAV_GAP_MS + 100);
  const rect = (): Promise<string> =>
    tab.eval<string>(
      `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(Math.round).join(","); })()`,
    );
  const r0 = await rect();
  t0 = await topNow(tab);
  await tapIn(tab, "#to-c");
  await shown(tab, cardSrc(C));
  const mid = await tab.eval<{ sw: number; cw: number; sx: number }>(
    "({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, sx: scrollX })",
  );
  await still(tab);
  const shifts = (await tab.eval<[number, number][]>("window.__ls")).filter((x) => x[0] >= t0);
  check(shifts.length === 0, `layout shifts in B to C: ${JSON.stringify(shifts)}`);
  check(mid.sw === mid.cw && mid.sx === 0, `the page pans sideways: ${JSON.stringify(mid)}`);
  check((await rect()) === r0, `the frame's place ${r0} -> ${await rect()}`);
  said.push(`B to C ${oneSwitch(await motion(tab, t0), B, C, 1)}`);
  lines.push(`B to C ${await lineRule(tab, t0, B)}`);
  t0 = await topNow(tab);
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(B));
  check((await settle(nav, (v) => v === "back")) === "back", `data-nav after Back: ${await nav()}`);
  said.push(`back ${oneSwitch(await motion(tab, t0), C, B, -1)}`);
  lines.push(`Back ${await lineRule(tab, t0, C)}`);
  t0 = await topNow(tab);
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(C));
  check((await settle(nav, (v) => v === "forward")) === "forward", `data-nav after Forward: ${await nav()}`);
  said.push(`Forward ${oneSwitch(await motion(tab, t0), B, C, 1)}`);
  lines.push(`Forward ${await lineRule(tab, t0, B)}`);

  // A slow switch (the welcome 800 ms late): the line shows after 300 ms while C is still the card on screen, and goes
  // within 400 ms of the reveal.
  await sleep(NAV_GAP_MS + 100);
  await tab.eval(`(window.__probe.delay[${JSON.stringify(A)}] = 800, 1)`);
  t0 = await topNow(tab);
  await tapIn(tab, "#to-a");
  await shown(tab, cardSrc(A), 10000);
  // The line stays LINE_MIN_MS once it shows: its log is whole after that.
  await sleep(LINE_MIN_MS + 200);
  await tab.eval(`(window.__probe.delay[${JSON.stringify(A)}] = 0, 1)`);
  const slow = await lineRule(tab, t0, C);
  check(!slow.endsWith("no line"), `C to A with the welcome 800 ms late: ${slow}`);
  lines.push(`C to A, the welcome 800 ms late: ${slow}`);
  check(
    lines.some((x) => x.endsWith("no line")),
    `no fast switch: ${lines.join("; ")}`,
  );
  notes.push(lines.join("; "));
  noExceptions(tab, notes);
  notes.push(said.join("; "));

  // Reduced motion: no box moves; the cards only fade.
  const calm = await openDeck(pair, { media: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await watchMotion(calm);
  const c0 = await topNow(calm);
  await tapIn(calm, "#to-b");
  await shown(calm, cardSrc(B));
  await still(calm);
  const reduced = oneSwitch(await motion(calm, c0), A, B, 0);
  noExceptions(calm, notes);
  notes.push(`reduced motion: ${reduced}`);
  return `forward, back and Forward move by 24 px the right way and fade through; the card that leaves is hidden at the end; no layout shift and no sideways pan; the line only on a slow switch; reduced motion only fades`;
}

/** Records the loader's class and the stage's data-cold, with the time of each change, into `window.__cold`. */
const COLD_LOG = `(() => {
  window.__cold = [];
  let last = "";
  new MutationObserver(() => {
    const st = document.getElementById("stage");
    const l = st && st.querySelector(":scope > .loader");
    const v = (l ? l.className : "-") + "|" + ((st && st.getAttribute("data-cold")) || "");
    if (v !== last) { last = v; window.__cold.push([Math.round(performance.now()), v]); }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "data-cold"] });
})();`;
type ColdLog = [number, string][];
/** The times after the wait began (data-cold="wait") at which the loader showed, said "Still connecting…" and the card's box came in. */
/** The cold log once the card came in and the motion after it ended. */
const coldDone = async (t: Tab): Promise<ColdLog> => {
  await until(
    "the card in, in the cold log",
    async () => coldTimes(await t.eval<ColdLog>("window.__cold")).in !== null,
    8000,
  );
  await still(t);
  return t.eval<ColdLog>("window.__cold");
};

const coldTimes = (log: ColdLog): { on: number | null; late: number | null; in: number | null; off: number | null } => {
  const t0 = log.find((e) => e[1].endsWith("|wait"))?.[0] ?? NaN;
  const at = (f: (v: string) => boolean): number | null => {
    const e = log.find((x) => f(x[1]));
    return e === undefined ? null : e[0] - t0;
  };
  const inAt = at((v) => v.endsWith("|in"));
  return {
    on: at((v) => v.startsWith("loader on")),
    late: at((v) => v.startsWith("loader on late")),
    in: inAt,
    off: inAt === null ? null : (log.find((x) => x[0] - t0 >= inAt && x[1].startsWith("loader|")) ?? [NaN])[0] - t0,
  };
};

/**
 * The cold open (9.15 items 10 and 11): a fast open shows no loader; a slow one shows the card glyph after 300 ms, says
 * "Still connecting…" from 5 s, and the card fades in over it; a failed owner token request ends on "No connection",
 * whose Try again asks again with no reload and opens the card.
 */
export async function caseColdOpen(pair: Pair, notes: string[]): Promise<string> {
  // Fast: the welcome at once.
  const fast = await openDeck(pair, { script: COLD_LOG });
  const f = coldTimes(await coldDone(fast));
  // When the card's page itself arrived, after the wait began: the reveal cannot come before it.
  const page = await fast.eval<number>(
    `(() => { const t0 = window.__cold.find((e) => e[1].endsWith("|wait"))[0]; const r = performance.getEntriesByType("resource").find((e) => e.name.includes(${JSON.stringify(`/${A}/`)})); return r ? Math.round(r.responseEnd - t0) : -1; })()`,
  );
  check(f.in !== null && page >= 0 && f.in >= page, `the card came in at ${f.in} ms, its page at ${page} ms`);
  check(f.in !== null, `the card never came in: ${JSON.stringify(f)}`);
  check(f.in >= LOADER_MS || f.on === null, `a loader on a card ready in ${f.in} ms: ${JSON.stringify(f)}`);
  check(f.on === null || f.on >= LOADER_MS - 5, `the loader showed at ${f.on} ms`);
  check(
    (await fast.eval<boolean>(`document.getElementById("stage").hasAttribute("data-cold")`)) === false,
    "data-cold stays",
  );
  noExceptions(fast, notes);
  notes.push(
    `fast: the card's page at ${page} ms, the card in at ${f.in} ms, ${f.on === null ? "no loader" : `the loader at ${f.on} ms`}`,
  );

  // Just past 300 ms: the glyph shows, the card comes in over it, and the box keeps its --bg until the glyph is gone.
  const mid = await openDeck(pair, { script: `${COLD_LOG} window.__probe.delay[${JSON.stringify(A)}] = 330;` });
  const ml = await coldDone(mid);
  const m = coldTimes(ml);
  const bare = ml.filter((e) => e[1] === "loader on|");
  check(
    m.on !== null && m.in !== null && m.in >= LOADER_MS && bare.length === 0,
    `a reveal just past 300 ms: ${JSON.stringify(ml)}`,
  );
  noExceptions(mid, notes);
  notes.push(`just past 300 ms: ${JSON.stringify(m)}`);

  // Slow: the welcome 6 s late; light, then dark for the screenshots.
  for (const dark of [false, true]) {
    const slow = await openDeck(pair, {
      script: `${COLD_LOG} window.__probe.delay[${JSON.stringify(A)}] = 6000;`,
      phone: true,
      wait: false,
      media: dark ? DARK : LIGHT,
    });
    await sleep(LATE_MS + 600);
    const caption = await slow.eval<string>(`document.querySelector("#stage > .loader p").textContent`);
    check(caption === "Still connecting…", `the caption: ${caption}`);
    check(
      (await slow.eval<string>(`getComputedStyle(document.querySelector("#stage > .loader p")).opacity`)) === "1",
      "the caption is not shown",
    );
    await shot(slow, `loader-${dark ? "dark" : "light"}`, notes);
    await shown(slow, cardSrc(A), 6000);
    const t = coldTimes(await coldDone(slow));
    check(t.on !== null && t.on >= 295 && t.on < 600, `the loader at ${t.on} ms`);
    check(t.late !== null && t.late >= 4995 && t.late < 5400, `"Still connecting…" at ${t.late} ms`);
    check(t.in !== null && t.in >= 6000 && t.off !== null && t.off - t.in < 100, `the reveal: ${JSON.stringify(t)}`);
    check((await statusOf(slow)) === null && (await stateOf(slow)) === "live", "the status after the slow open");
    noExceptions(slow, notes);
    if (!dark) notes.push(`slow: ${JSON.stringify(t)}`);
  }

  // No connection: the owner's token request fails once (a network error), then works.
  for (const dark of [false, true]) {
    const fail = `(() => { const f = window.fetch; let n = 0; window.fetch = (...a) => (n++ === 0 ? Promise.reject(new TypeError("Failed to fetch")) : f(...a)); })();`;
    const t = await openDeck(pair, {
      root: OWNER,
      script: `${COLD_LOG} ${fail}`,
      phone: true,
      wait: false,
      media: dark ? DARK : LIGHT,
    });
    const end = await until("No connection", async () => {
      const x = await statusOf(t);
      return x !== null && x.startsWith("No connection") ? x : null;
    });
    check(end === "No connection. Check your internet connection. Try again or press R", `the end screen: ${end}`);
    check((await stateOf(t)) === "net", `data-state: ${await stateOf(t)}`);
    const look = await t.eval<{
      pos: string;
      w: number;
      h: number;
      icon: string;
      n: string;
      bg: string;
      color: string;
    }>(
      `(() => { const s = document.getElementById("status"); const r = s.getBoundingClientRect(); const i = getComputedStyle(s, "::before"); return { pos: getComputedStyle(s).position, w: Math.round(r.width), h: Math.round(r.height), icon: i.width + " " + i.backgroundColor, n: getComputedStyle(s).getPropertyValue("--n").trim(), bg: getComputedStyle(s).backgroundColor, color: getComputedStyle(s.querySelector("span")).color }; })()`,
    );
    // The icon is wifi-off, the strip's first cell; 28 px, as on a PC window (the probe's tabs have a fine pointer).
    check(
      look.pos === "fixed" && look.w === 390 && look.h === 844 && look.icon.startsWith("28px") && look.n === "0",
      `the end screen's box: ${JSON.stringify(look)}`,
    );
    await still(t);
    await shot(t, `end-net-${dark ? "dark" : "light"}`, notes);
    const load = await t.eval<string>("window.__probe.loadId");
    pair.log.mints.splice(0);
    await t.eval(`document.querySelector("#status button").click(), 1`);
    check((await stateOf(t)) === "loading", `data-state after Try again: ${await stateOf(t)}`);
    await shown(t, cardSrc(A));
    check((await t.eval<string>("window.__probe.loadId")) === load, "Try again reloaded the page");
    check(pair.log.mints.length === 1, `the token requests after Try again: ${JSON.stringify(pair.log.mints)}`);
    check((await statusOf(t)) === null && (await stateOf(t)) === "live", "the status after Try again");
    noExceptions(t, notes);
  }
  return `a fast open shows no loader; a slow one shows the card glyph after 300 ms and "Still connecting…" from 5 s, then the card fades in; No connection's Try again asks again with no reload and the card opens`;
}

/**
 * A card whose header gives the back pill its room (decision 121, «Розумна»): padding-top: var(--kartka-top, 0px).
 * Its title starts under the pill, so the corner is free. The page records each change of its root's style attribute
 * with Date.now() in `__top`.
 */
const roomPage = (to: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Weekend groceries</title>` +
  `<style>body{margin:0;font:16px/1.4 system-ui;background:#faf9f6;color:#1d1d1f}header{padding:var(--kartka-top,0px) 16px 12px}h1{margin:0;font-size:30px}header p{margin:4px 0 0;color:#666}.row{margin:0;padding:14px 16px;border-bottom:1px solid #e5e5e5}a{display:block;margin:24px 16px;color:inherit}</style>` +
  `<script>window.__top = [[Date.now(), document.documentElement.style.getPropertyValue("--kartka-top")]]; new MutationObserver(() => window.__top.push([Date.now(), document.documentElement.style.getPropertyValue("--kartka-top")])).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });</script></head>` +
  `<body><header><h1>Weekend groceries</h1><p>7 of 12 bought</p></header>` +
  ["Avocados", "Cherry tomatoes", "Baby spinach", "Lemons", "Sourdough loaf", "Croissants", "Greek yogurt", "Oat milk"]
    .map((t) => `<p class="row">${t}</p>`)
    .join("") +
  `<a id="to-other" href="kartka:${to}">Shopping list</a></body></html>`;

/** Whether a build's rt answers the pill's corner check (`nav.busy`, decision 121 «Розумна»; r-2026-12-24-pill on). */
const knowsBusy = (b: Build): boolean => b.rt.includes("nav.busy");

/**
 * The back pill (9.13 item 5, decision 121: Г; its fold Б; its corner check «Розумна»). A free corner
 * (a header with padding-top: var(--kartka-top, 0px), set before B's box shows): the pill shows open over the card
 * with no layout shift, folds into a 36 px circle 3 s after it shows, a tap on the circle unfolds it and stays, a tap
 * on the open pill goes back. A busy corner (B's rows under it): the pill shows already folded, with no fold motion,
 * and never opens by itself; a tap opens it, it folds again 3 s later, and a tap on the open pill goes back. A
 * release's rt in B: one with the corner check opens the pill over a free corner as the new one does; one from before
 * it never answers: folded after NAV_REVEAL_MAX_MS, though its corner is free. Reduced motion crossfades.
 */
export async function caseBackPill(pair: Pair, notes: string[], olds: Build[]): Promise<string> {
  const pill = (
    t: Tab,
  ): Promise<{
    cls: string;
    hidden: boolean;
    w: number;
    h: number;
    x: number;
    y: number;
    op: string;
    dot: string;
    vis: string;
  }> =>
    t.eval(
      `(() => { const n = document.getElementById("back"); const b = n.querySelector("button"); const r = b.getBoundingClientRect(); return { cls: n.className, hidden: n.hidden, w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top), op: getComputedStyle(b).opacity, dot: getComputedStyle(n, "::before").opacity, vis: getComputedStyle(n).visibility }; })()`,
    );
  const rect = (t: Tab): Promise<string> =>
    t.eval<string>(
      `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(Math.round).join(","); })()`,
    );
  // The pill's classes (performance.now()), and the card boxes' classes (Date.now(), to compare with the frame's).
  const watch = (t: Tab): Promise<unknown> =>
    t.eval(
      `(() => { const n = document.getElementById("back"); window.__pill = []; window.__box = []; new MutationObserver(() => window.__pill.push([Math.round(performance.now()), n.className, n.hidden])).observe(n, { attributes: true }); new MutationObserver((ms) => { for (const m of ms) { const b = m.target; if (b.classList.contains("card")) window.__box.push([Date.now(), b.querySelector("iframe")?.getAttribute("src")?.split("/")[3] ?? null, b.className]); } }).observe(document.getElementById("stage"), { subtree: true, attributes: true, attributeFilter: ["class"] }); return 1; })()`,
    );
  type Log = [number, string, boolean][];
  const media = async (t: Tab, m: typeof DARK, name: string): Promise<void> => {
    await t.emulateMedia(m);
    await still(t);
    await shot(t, name, notes);
  };
  const keep = fixtures.get(B)!;
  const page = (html: string, rt?: string): Fixture => ({
    ...keep,
    page: (_rev, file) => (file === "index.html" ? html : null),
    ...(rt === undefined ? {} : { rt }),
  });
  const said: string[] = [];
  try {
    // 1. A free corner: B's header keeps the pill's room.
    fixtures.set(B, page(roomPage(A)));
    const tab = await openDeck(pair, { phone: true, media: LIGHT });
    await watchMotion(tab);
    await watch(tab);
    const r0 = await rect(tab);
    const t0 = await topNow(tab);
    // The link with no row: B shows at its nav.ready, not at NAV_REVEAL_MAX_MS.
    await tapIn(tab, "#to-b-anc");
    await shown(tab, cardSrc(B));
    await still(tab);
    const p0 = await pill(tab);
    check(
      !p0.hidden && p0.cls === "back" && p0.h === 36 && p0.w > 80 && p0.x === 8 && p0.y === 8,
      `the open pill over a free corner: ${JSON.stringify(p0)}`,
    );
    check((await rect(tab)) === r0, `the frame's place ${r0} -> ${await rect(tab)}`);
    const room = await tab.frame<{ top: string; h1: number; log: [number, string][] }>(
      `({ top: document.documentElement.style.getPropertyValue("--kartka-top"), h1: Math.round(document.querySelector("h1").getBoundingClientRect().top), log: window.__top })`,
    );
    const inAt =
      (await tab.eval<[number, string | null, string][]>("window.__box")).find(
        (e) => e[1] === B && e[2] === "card",
      )?.[0] ?? Number.NaN;
    const setAt = room.log.find((e) => e[1] === "52px")?.[0] ?? Number.NaN;
    check(room.top === "52px" && room.h1 >= 52, `B's room: ${JSON.stringify(room)}`);
    check(setAt <= inAt, `--kartka-top came at ${setAt}, B's box showed at ${inAt}: ${JSON.stringify(room.log)}`);
    await shot(tab, "pill-free-open-light", notes);
    await media(tab, DARK, "pill-free-open-dark");
    await tab.emulateMedia(LIGHT);
    // The fold, 3 s after it showed; two frames in the middle of the tuck.
    await until("the fold", async () => (await pill(tab)).cls === "back fold", FOLD_MS + 1000);
    await tab.eval(`(document.getAnimations().forEach((a) => a.pause()), 1)`);
    for (const ms of [150, 240]) {
      await tab.eval(`(document.getAnimations().forEach((a) => (a.currentTime = ${ms})), 1)`);
      await still(tab);
      await shot(tab, `pill-tuck-${ms}ms`, notes);
    }
    await tab.eval(`(document.getAnimations().forEach((a) => a.play()), 1)`);
    await still(tab);
    const log = await tab.eval<Log>("window.__pill");
    const shownAt = log.find((e) => e[1] === "back" && !e[2])?.[0] ?? Number.NaN;
    const askAt = log.find((e) => e[1] === "back wait" && !e[2])?.[0] ?? Number.NaN;
    const foldAt = log.find((e) => e[1] === "back fold")?.[0] ?? Number.NaN;
    check(
      foldAt - shownAt >= FOLD_MS - 10 && foldAt - shownAt < FOLD_MS + 600,
      `the fold ${foldAt - shownAt} ms after it showed`,
    );
    check(shownAt - askAt < 300, `the answer took ${shownAt - askAt} ms: ${JSON.stringify(log)}`);
    const p1 = await pill(tab);
    check(p1.w === 36 && p1.h === 36 && p1.x === 8, `the circle: ${JSON.stringify(p1)}`);
    const shifts = (await tab.eval<[number, number][]>("window.__ls")).filter((x) => x[0] >= t0);
    check(shifts.length === 0, `layout shifts with the pill: ${JSON.stringify(shifts)}`);
    check((await rect(tab)) === r0, `the frame's place after the fold: ${await rect(tab)}`);
    // A tap on the circle unfolds it, and B stays; a tap on the open pill goes back.
    const at = { x: p1.x + 18, y: p1.y + 18 };
    await tab.tap(at.x, at.y);
    await still(tab);
    const p2 = await pill(tab);
    check(p2.cls === "back unfold" && p2.w === p0.w, `after a tap on the circle: ${JSON.stringify(p2)}`);
    check(
      (await tab.eval<string>(`document.querySelector(${JSON.stringify(SCREEN)}).getAttribute("src")`)).includes(
        `/${B}/`,
      ),
      "a tap on the circle went back",
    );
    await tab.tap(at.x, at.y);
    await shown(tab, cardSrc(A));
    await until("the pill goes", async () => (await pill(tab)).hidden);
    noExceptions(tab, notes);
    said.push(
      `free: open ${p0.w} px wide ${shownAt - askAt} ms after the ask, folded ${foldAt - shownAt} ms after it showed; --kartka-top ${room.top} ${inAt - setAt} ms before B's box showed`,
    );

    // 2. A busy corner: B's rows lie under the pill.
    fixtures.set(B, keep);
    const busy = await openDeck(pair, { phone: true, media: LIGHT });
    await watch(busy);
    await tapIn(busy, "#to-b");
    await shown(busy, cardSrc(B));
    await still(busy);
    const q0 = await pill(busy);
    const anim = await busy.eval<string>(
      `getComputedStyle(document.querySelector("#back button"), "::before").animationName`,
    );
    check(
      q0.cls === "back fold born" &&
        q0.vis === "visible" &&
        q0.w === 36 &&
        q0.h === 36 &&
        q0.x === 8 &&
        q0.y === 8 &&
        anim === "none",
      `the pill over a busy corner: ${JSON.stringify({ q0, anim })}`,
    );
    await shot(busy, "pill-busy-folded-light", notes);
    await media(busy, DARK, "pill-busy-folded-dark");
    await busy.emulateMedia(LIGHT);
    await sleep(FOLD_MS);
    const blog = await busy.eval<Log>("window.__pill");
    check(
      !blog.some((e) => e[1] === "back" || e[1] === "back fold" || e[1] === "back unfold"),
      `the busy pill opened or folded by itself: ${JSON.stringify(blog)}`,
    );
    const c = { x: q0.x + 18, y: q0.y + 18 };
    await busy.tap(c.x, c.y);
    await still(busy);
    const q1 = await pill(busy);
    check(q1.cls === "back unfold" && q1.w > 80, `after a tap on the busy circle: ${JSON.stringify(q1)}`);
    check(
      (await busy.eval<string>(`document.querySelector(${JSON.stringify(SCREEN)}).getAttribute("src")`)).includes(
        `/${B}/`,
      ),
      "a tap on the busy circle went back",
    );
    await shot(busy, "pill-busy-tapped-light", notes);
    await media(busy, DARK, "pill-busy-tapped-dark");
    await busy.emulateMedia(LIGHT);
    await until("the fold after the tap", async () => (await pill(busy)).cls === "back fold", FOLD_MS + 1000);
    const tlog = await busy.eval<Log>("window.__pill");
    const openAt = tlog.find((e) => e[1] === "back unfold")?.[0] ?? Number.NaN;
    const refold = (tlog.find((e) => e[1] === "back fold")?.[0] ?? Number.NaN) - openAt;
    check(refold >= FOLD_MS - 10 && refold < FOLD_MS + 600, `the refold ${refold} ms after the tap`);
    await busy.tap(c.x, c.y);
    await still(busy);
    check((await pill(busy)).cls === "back unfold", "a tap on the circle did not open it again");
    await busy.tap(c.x, c.y);
    await shown(busy, cardSrc(A));
    await until("the pill goes", async () => (await pill(busy)).hidden);
    noExceptions(busy, notes);
    said.push(`busy: born folded (no gulp), stayed folded 3 s, opened on a tap and folded ${refold} ms later`);

    // 3. The rectangle's place: a small button under the open pill but outside the circle is busy; the same button
    // just past the pill's end, or a title just under it, is free. An empty corner is free; a release's rt from before
    // the corner check never answers there: folded after NAV_REVEAL_MAX_MS.
    const spot = (style: string, tag = "button"): string =>
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Spot</title><style>body{margin:0;font:16px system-ui}#x{position:absolute;${style};margin:0;padding:0;font-size:14px}a{position:absolute;top:400px;left:16px}</style></head><body><${tag} id="x">${tag === "button" ? "+" : "Title"}</${tag}><a id="to-other" href="kartka:${A}">A</a></body></html>`;
    const spots: { name: string; html: string; rt?: string; part?: string; want: string }[] = [
      {
        name: "a button at x 120, under the open pill",
        html: spot("left:120px;top:12px;width:20px;height:20px"),
        want: "back fold born",
      },
      {
        name: "a button at x 160, past the pill's end",
        html: spot("left:160px;top:12px;width:20px;height:20px"),
        want: "back",
      },
      { name: "a title at y 48, under the pill", html: spot("left:16px;top:48px", "h1"), want: "back" },
      { name: "an empty corner", html: tonePage("white", A), want: "back" },
      // A release's rt: one that knows the corner check answers it as the new one does; an older one never answers.
      ...olds.map((b) => ({
        name: `an empty corner, the ${b.name} rt`,
        html: tonePage("white", A),
        rt: b.rt,
        part: `${b.name}.rt`,
        want: knowsBusy(b) ? "back" : "back fold born",
      })),
    ];
    for (const sp of spots) {
      fixtures.set(B, page(sp.html, sp.rt));
      // A release's rt is recorded apart (record/recorder.ts recordPart): its messages change with the releases.
      recordPart(sp.part ?? null);
      const t = await openDeck(pair, { phone: true, media: LIGHT });
      await watch(t);
      await tapIn(t, "#to-b-anc");
      await shown(t, cardSrc(B), 8000);
      await until(`the pill over ${sp.name}`, async () => (await pill(t)).cls === sp.want, 3000);
      const olog = await t.eval<Log>("window.__pill");
      const ask = olog.find((e) => e[1] === "back wait" && !e[2])?.[0] ?? Number.NaN;
      const land = olog.find((e) => e[1] === sp.want)?.[0] ?? Number.NaN;
      if (sp.rt !== undefined && sp.want !== "back")
        check(
          land - ask >= NAV_REVEAL_MAX_MS - 10 && !olog.some((e) => e[1] === "back"),
          `${sp.name}: ${JSON.stringify(olog)}`,
        );
      else
        check(
          land - ask < 300 && !olog.some((e) => e[1] === (sp.want === "back" ? "back fold born" : "back")),
          `${sp.name}: ${JSON.stringify(olog)}`,
        );
      noExceptions(t, notes);
      said.push(`${sp.name}: ${sp.want === "back" ? "open" : "folded"} ${land - ask} ms after the ask`);
      await t.close();
    }
    recordPart(null);
    if (olds.length === 0) said.push("no release build: the old rt part is skipped (no release tag before HEAD)");

    // 4. Reduced motion: the pill fades out and a plain circle fades in; nothing slides.
    fixtures.set(B, page(roomPage(A)));
    const calm = await openDeck(pair, { phone: true, media: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await tapIn(calm, "#to-b-anc");
    await shown(calm, cardSrc(B));
    await until("the fold under reduced motion", async () => (await pill(calm)).cls === "back fold", FOLD_MS + 1000);
    await still(calm);
    const q = await pill(calm);
    const tx = await calm.eval<string>(`getComputedStyle(document.querySelector("#back span > span")).transform`);
    check(
      q.op === "0" && q.dot === "1" && q.w === 36 && tx === "none",
      `reduced motion, folded: ${JSON.stringify({ q, tx })}`,
    );
    await calm.tap(q.x + 18, q.y + 18);
    await still(calm);
    const q2 = await pill(calm);
    check(q2.op === "1" && q2.dot === "0" && q2.w === p0.w, `reduced motion, unfolded: ${JSON.stringify(q2)}`);
    noExceptions(calm, notes);
  } finally {
    fixtures.set(B, keep);
  }
  notes.push(...said);
  if (SHOTS !== null) await toneShots(pair, notes);
  return `a free corner: open, then a 36 px circle 3 s later, a tap unfolds, a tap goes back, --kartka-top before B showed; a busy corner: born folded, a tap opens, a tap goes back; a release's rt: as the new one with the corner check, folded without it; reduced motion crossfades`;
}

/** A card of one tone, white or black from its top, with a link to `to`. */
const tonePage = (tone: "white" | "black", to: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${tone === "white" ? "White" : "Black"} card</title>` +
  `<style>html,body{margin:0;min-height:100%;background:${tone === "white" ? "#fff" : "#000"};color:${tone === "white" ? "#000" : "#fff"};font:16px system-ui}a{display:block;margin:200px 20px;padding:12px;color:inherit}</style></head>` +
  `<body><a id="to-other" href="kartka:${to}">Other card</a></body></html>`;

/**
 * KARTKA_SHOTS only: the chrome over a card of its own tone (the final review of decision 121's stage 2), light and
 * dark. A is white and B black for these shots. The switch line over each card's top (the old card while the new one
 * waits for its `welcome`; the sweep paused at its middle), and the back pill with the keyboard's focus over each
 * card.
 */
async function toneShots(pair: Pair, notes: string[]): Promise<void> {
  const keep = [fixtures.get(A)!, fixtures.get(B)!] as const;
  const one = (tone: "white" | "black", to: string): Fixture => ({
    ...keep[0],
    page: (_rev, file) => (file === "index.html" ? tonePage(tone, to) : null),
  });
  fixtures.set(A, one("white", B));
  fixtures.set(B, one("black", A));
  try {
    const tab = await openDeck(pair, { phone: true, media: LIGHT });
    const line = async (from: "white" | "black", to: string): Promise<void> => {
      await tab.eval(`(window.__probe.delay[${JSON.stringify(to)}] = 4000, 1)`);
      await sleep(NAV_GAP_MS + 50);
      await tapIn(tab, "#to-other");
      await until("the line", async () => (await lineOf(tab)) !== null, 3000);
      await tab.eval(`(document.getAnimations().forEach((a) => { a.pause(); a.currentTime = 550; }), 1)`);
      for (const [scheme, media] of [
        ["light", LIGHT],
        ["dark", DARK],
      ] as const) {
        await tab.emulateMedia(media);
        await still(tab);
        await shot(tab, `line-${from}-${scheme}`, notes);
      }
      await tab.eval(`(document.getAnimations().forEach((a) => a.play()), 1)`);
      await tab.emulateMedia(LIGHT);
      await shown(tab, cardSrc(to), 8000);
      await still(tab);
    };
    const pill = async (over: "white" | "black"): Promise<void> => {
      // The keyboard's focus: Tab from the shell page reaches the pill first (#status holds no button on a live card).
      await tab.eval(
        `((document.activeElement instanceof HTMLElement) && document.activeElement.blur(), document.body.focus(), 1)`,
      );
      for (
        let i = 0;
        i < 6 && !(await tab.eval<boolean>(`document.activeElement === document.querySelector("#back button")`));
        i++
      )
        await tab.key("Tab", "Tab", 9);
      const ok = await tab.eval<boolean>(
        `(() => { const b = document.querySelector("#back button"); return document.activeElement === b && b.matches(":focus-visible"); })()`,
      );
      check(ok, `the pill over the ${over} card has no keyboard focus`);
      await still(tab);
      for (const [scheme, media] of [
        ["light", LIGHT],
        ["dark", DARK],
      ] as const) {
        await tab.emulateMedia(media);
        await still(tab);
        await shot(tab, `pill-focus-${over}-${scheme}`, notes);
      }
      await tab.emulateMedia(LIGHT);
      await tab.eval(`(document.activeElement instanceof HTMLElement && document.activeElement.blur(), 1)`);
    };
    await line("white", B);
    await pill("black");
    await line("black", A);
    await pill("white");
    noExceptions(tab, notes);
    await tab.close();
  } finally {
    fixtures.set(A, keep[0]);
    fixtures.set(B, keep[1]);
  }
}

export async function caseLocale(pair: Pair, notes: string[]): Promise<string> {
  const ua = String((await browser.send("Browser.getVersion"))["userAgent"]);
  const FORGED = `${pair.shell}/${A}/${ROOT.slice(0, -2)}BB/`;
  const EN_GONE = "This link doesn't work. Ask the person who shared it for a new link.";
  const UK_GONE = "Посилання не працює. Попросіть нове посилання в того, хто ним поділився.";
  // Each tab is a new visitor (a context with nothing stored): the Worker's locale files are immutable, so a second
  // tab of one context would take them from its cache, and the edge would not see the shell ask.
  const open = async (accept: string): Promise<Tab> => {
    const tab = await pair.tab({ fresh: true });
    opened.push(tab);
    await tab.send("Emulation.setUserAgentOverride", { userAgent: ua, acceptLanguage: accept });
    await tab.send("Page.addScriptToEvaluateOnNewDocument", {
      source: topScript({
        cards: { [A]: { rev: REV1, level: "data", docs: [], token: ROOT } },
        strict: true,
        secrets: [],
      }),
    });
    pair.log.locales.splice(0);
    return tab;
  };
  const ended = async (tab: Tab, want: string): Promise<void> => {
    await until(`the end screen "${want}"`, async () => ((await statusOf(tab)) === want ? true : null), 5000).catch(
      async (e: unknown) => {
        throw new Error(
          `${String(e)}: ${await statusOf(tab)}; languages ${await tab.eval<string>("JSON.stringify(navigator.languages)")}`,
        );
      },
    );
  };
  const langOf = (tab: Tab): Promise<string> => tab.eval<string>("document.documentElement.lang");
  const seen: string[] = [];

  for (const [accept, want, lang, files] of [
    ["uk-UA,uk,en", UK_GONE, "uk", 1],
    ["ru-RU,ru", EN_GONE, "en", 0],
    ["ru,uk", UK_GONE, "uk", 1],
    ["be,ru,en", EN_GONE, "en", 0],
  ] as const) {
    const tab = await open(accept);
    await tab.navigate(FORGED);
    await ended(tab, want);
    const got = {
      lang: await langOf(tab),
      state: await stateOf(tab),
      asked: pair.log.locales.map((a) => `${a.path} ${a.status}`),
    };
    check(got.lang === lang && got.state === "link", `${accept}: ${JSON.stringify(got)}`);
    check(
      got.asked.length === files && got.asked.every((a) => /^\/l-uk\.[0-9a-f]{8}\.json 200$/.test(a)),
      `${accept}: the locale files ${JSON.stringify(got.asked)}`,
    );
    check(
      (await tab.eval<string | null>(`document.getElementById("status").getAttribute("translate")`)) === "no",
      "#status is translatable",
    );
    noExceptions(tab, notes);
    seen.push(`${accept.split(",")[0]} -> ${lang}`);
    await tab.close();
    opened.splice(opened.indexOf(tab), 1);
  }

  // A slow file (3 s): the card is on screen before it, in Ukrainian words once it comes.
  pair.edge.localeDelayMs = 3000;
  try {
    const tab = await open("uk");
    const t0 = Date.now();
    await tab.navigate(`${pair.shell}${addrOf(A, ROOT)}`);
    await shown(tab, cardSrc(A));
    const cardMs = Date.now() - t0;
    check(cardMs < 2500, `the card waited for the locale file: ${cardMs} ms`);
    check(
      (await tab.eval<string>(`document.querySelector(${JSON.stringify(SCREEN)}).title`)) === "Artifact",
      "the frame's title before the file",
    );
    await until(
      "the frame's Ukrainian title",
      async () => (await tab.eval<string>(`document.querySelector(${JSON.stringify(SCREEN)}).title`)) === "Артефакт",
      6000,
    );
    check(
      (await langOf(tab)) === "uk" && (await stateOf(tab)) === "live",
      `lang and state: ${await langOf(tab)} ${await stateOf(tab)}`,
    );
    noExceptions(tab, notes);
    await tab.close();
    opened.splice(opened.indexOf(tab), 1);

    // The end screen of a forged link: English after at most 800 ms, Ukrainian when the file comes.
    const t2 = await open("uk");
    const t1 = Date.now();
    await t2.navigate(FORGED);
    await ended(t2, EN_GONE);
    const englishMs = Date.now() - t1;
    await ended(t2, UK_GONE);
    const ukMs = Date.now() - t1;
    check(englishMs < LOCALE_WAIT_MS + 1200 && ukMs >= 2500, `English at ${englishMs} ms, Ukrainian at ${ukMs} ms`);
    noExceptions(t2, notes);
    notes.push(
      `a slow file: the card in ${cardMs} ms; a forged link in English at ${englishMs} ms, in Ukrainian at ${ukMs} ms`,
    );
  } finally {
    pair.edge.localeDelayMs = 0;
  }
  return `${seen.join(", ")}; the card never waits for the file; early text waits at most 800 ms, then the file's words replace it`;
}
