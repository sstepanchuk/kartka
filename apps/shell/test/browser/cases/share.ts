import { join } from "node:path";
import { Tab, sleep, until } from "../cdp.ts";

import { RETRY_AFTER_S } from "../harness/imports.ts";
import { A, B, OWNER, REV1, SEED } from "../harness/probe.ts";
import { check, noExceptions, settle } from "../harness/run.ts";
import { SHOTS, cardSrc, frameOf, openDeck, shown, still, topAddr, via } from "../harness/tab.ts";
import type { Pair } from "../servers/pair.ts";

// -------------------------------------------------------------------------------------------------------------
// The owner's share panel (ARCHITECTURE 9.16): the plumbing, on the real Worker's link routes. KARTKA_SHOTS: also the
// panel's screenshots.

/** The trigger: null when hidden, else its box (its right and bottom edges in the viewport too) and its label. */
const triggerOf = (
  tab: Tab,
): Promise<{
  x: number;
  y: number;
  top: number;
  right: number;
  w: number;
  edge: number;
  bottom: number;
  label: string | null;
} | null> =>
  tab.eval(
    `(() => { const b = document.querySelector("#stage > button.share"); if (!b || b.hidden || getComputedStyle(b).display === "none") return null; const r = b.getBoundingClientRect(); const s = document.getElementById("stage").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: Math.round(r.top - s.top), right: Math.round(s.right - r.right), w: Math.round(r.width), edge: Math.round(r.right), bottom: Math.round(r.bottom), label: b.getAttribute("aria-label") }; })()`,
  );

type Sheet = {
  pop: boolean;
  in: boolean;
  modal: boolean;
  focus: string;
  top: number;
  right: number;
  w: number;
  vw: number;
  title: string;
};
/**
 * The panel: null when it is closed, else its look (the PC popover, or the touch sheet), whether it is in, whether it
 * is modal, the focus, the panel's box and its title.
 */
const sheetOf = (tab: Tab): Promise<Sheet | null> =>
  tab.eval(
    `(() => { const d = document.querySelector("dialog.sheet"); if (!d || !d.open) return null; const pop = d.classList.contains("ui-pop"); const p = (pop ? d : d.querySelector(".sheet-in")).getBoundingClientRect(); const f = document.activeElement; return { pop, in: d.classList.contains(pop ? "ui-on" : "in"), modal: d.matches(":modal"), focus: f ? f.tagName.toLowerCase() + "." + f.className : "", top: Math.round(p.top), right: Math.round(p.right), w: Math.round(p.width), vw: innerWidth, title: d.querySelector("h2").textContent }; })()`,
  );
/** Whether the main pointer is coarse: the panel's choice of its look at each open (a sheet by touch, else a popover). */
const coarse = (tab: Tab): Promise<boolean> => tab.eval<boolean>(`matchMedia("(pointer: coarse)").matches`);

/** Samples the panel's opacity and translateY each frame for `ms`, from now (in the page): the sheet, or the popover. */
const slide = (tab: Tab, ms: number): Promise<{ t: number; o: number; y: number }[]> =>
  tab.eval(
    `new Promise((done) => { const p = () => { const d = document.querySelector("dialog.sheet"); return d && (d.classList.contains("ui-pop") ? d : d.querySelector(".sheet-in")); }; const t0 = performance.now(); const out = []; const step = () => { const e = p(); if (e) { const c = getComputedStyle(e); out.push({ t: Math.round(performance.now() - t0), o: +(+c.opacity).toFixed(2), y: +new DOMMatrixReadOnly(c.transform === "none" ? undefined : c.transform).m42.toFixed(1) }); } if (performance.now() - t0 < ${ms}) requestAnimationFrame(step); else done(out); }; requestAnimationFrame(step); })`,
  );

/** A swipe up from the sheet's grab bar, as a finger flicks it (Input.dispatchTouchEvent: the sheet's own gesture). */
async function swipeUp(tab: Tab): Promise<void> {
  const g = await until("the grab bar", () => centre(tab, "dialog.sheet .ui-grab"), 2000);
  await tab.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: g.x, y: g.y }] });
  for (let k = 1; k <= 6; k++) {
    await sleep(16);
    await tab.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g.x, y: g.y - k * 40 }] });
  }
  await tab.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

export async function caseShare(pair: Pair, notes: string[]): Promise<string> {
  // A person's link: no trigger at all.
  const link = await openDeck(pair);
  check((await triggerOf(link)) === null, "a person's link shows the share trigger");
  await link.close();

  // The owner's own card A; B through A has a follow token at level owner (the discriminating case). A mouse first.
  pair.log.share.splice(0);
  pair.log.links.splice(0);
  const tab = await openDeck(pair, {
    root: OWNER,
    cards: { [B]: { rev: REV1, level: "owner", docs: [], token: via(OWNER) } },
  });
  const t0 = await until("the trigger on A", () => triggerOf(tab), 3000);
  check(
    t0.label === "Share" && t0.top <= 8 && t0.right <= 8 && t0.w === 44,
    `the trigger's place: ${JSON.stringify(t0)}`,
  );
  check(pair.log.share.length === 0, `share files before a tap: ${JSON.stringify(pair.log.share)}`);
  await tab.clickIn("#to-b", false, { still: true });
  await shown(tab, cardSrc(B));
  check((await triggerOf(tab)) === null, "the trigger shows on B, a follow card of the owner's root");
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));

  // PC (a mouse at 1280 px): the popover under the chain button, not modal.
  await tab.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const t1 = await until("the trigger on A again", () => triggerOf(tab), 3000);
  check(!(await coarse(tab)), "a mouse at 1280 px matches (pointer: coarse)");
  // A view of the card, so that the shell's Esc would step back in it. The card lays out again at 1280 px first: the
  // click aims at where its button rests.
  await still(tab);
  await tab.clickIn("#view", false, { still: true });
  await until(
    "A's view",
    async () => (await topAddr(tab)) === `/open/${A}` && (await tab.eval<string>("location.hash")) === "#v1",
    3000,
  );

  // The first click loads share.js and share.css once; the popover rises from the button and fades in. The samples
  // run past the lazy load and the rise, so the last one is the rest.
  await tab.click(t1.x, t1.y);
  const rise = await slide(tab, 700);
  await until("the popover", async () => (await sheetOf(tab))?.in === true, 3000);
  await still(tab);
  const p1 = (await sheetOf(tab))!;
  const asked1 = [...pair.log.share];
  check(
    asked1.length === 2 && asked1.some((p) => p.endsWith(".js")) && asked1.some((p) => p.endsWith(".css")),
    `share files on the first click: ${JSON.stringify(asked1)}`,
  );
  const right = Math.min(t1.edge, p1.vw - 8);
  check(
    p1.pop &&
      !p1.modal &&
      p1.w === 400 &&
      Math.abs(p1.right - right) <= 1 &&
      p1.top === t1.bottom + 6 &&
      p1.title === "Share this card" &&
      p1.focus === "input.sp-field",
    `the popover: ${JSON.stringify(p1)} under ${JSON.stringify(t1)}`,
  );
  check(
    rise.some((x) => x.y < 0) && rise.at(-1)!.y === 0 && rise.at(-1)!.o === 1,
    `the popover's entrance: ${JSON.stringify(rise)}`,
  );

  // Esc closes only the popover: the card's view stays, the focus is back on the trigger.
  await tab.escape();
  await until("the popover closed", async () => (await sheetOf(tab)) === null, 2000);
  check((await tab.eval<string>("location.hash")) === "#v1", "Esc with the popover open also stepped back in the card");
  check(
    (await tab.eval<string>("document.activeElement?.className ?? ''")) === "share",
    "the focus did not return to the trigger",
  );
  // The same Esc with the popover closed is the card's step back.
  await tab.escape();
  await until("the card's step back", async () => (await tab.eval<string>("location.hash")) === "", 3000);

  // A second click on the chain button closes it, and it stays closed.
  await tab.click(t1.x, t1.y);
  await until("the popover again", async () => (await sheetOf(tab))?.in === true, 3000);
  await still(tab);
  await tab.click(t1.x, t1.y);
  await until("the popover closed by its button", async () => (await sheetOf(tab)) === null, 2000);
  await sleep(500);
  check((await sheetOf(tab)) === null, "a second click on the chain button opened the popover again");

  // A press in the card (its frame takes the focus from the shell's window) closes it.
  await tab.click(t1.x, t1.y);
  await until("the popover a third time", async () => (await sheetOf(tab))?.in === true, 3000);
  await still(tab);
  const inCard = await tab.eval<{ x: number; y: number; hit: string }>(
    `(() => { const r = document.querySelector(${JSON.stringify(frameOf(A))}).getBoundingClientRect(); const x = r.left + 40, y = r.top + 150; const e = document.elementFromPoint(x, y); return { x, y, hit: e ? e.tagName : "" }; })()`,
  );
  check(inCard.hit === "IFRAME", `under the press in the card: ${JSON.stringify(inCard)}`);
  await tab.click(inCard.x, inCard.y);
  await until("the popover closed by a press in the card", async () => (await sheetOf(tab)) === null, 2000);

  // Reduced motion: it only fades.
  await tab.emulateMedia([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await tab.click(t1.x, t1.y);
  const fade = await slide(tab, 260);
  await until("the popover, reduced", async () => (await sheetOf(tab))?.in === true, 3000);
  check(
    fade.every((x) => x.y === 0) && fade.some((x) => x.o < 1),
    `reduced motion, the popover: ${JSON.stringify(fade)}`,
  );
  await tab.escape();
  await until("the popover closed, reduced", async () => (await sheetOf(tab)) === null, 2000);
  await tab.emulateMedia(null);

  // Touch (a phone, 390 px): the modal sheet from the top, over its scrim.
  await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  check(await coarse(tab), "touch at 390 px does not match (pointer: coarse)");
  const t2 = await until("the trigger at 390 px", () => triggerOf(tab), 3000);
  await tab.tap(t2.x, t2.y);
  const samples = await slide(tab, 420);
  const s1 = await until("the sheet", () => sheetOf(tab), 3000);
  check(
    !s1.pop &&
      s1.modal &&
      s1.in &&
      s1.top === 0 &&
      s1.w === s1.vw &&
      s1.title === "Share this card" &&
      s1.focus === "button.sheet-x",
    `the sheet: ${JSON.stringify(s1)}`,
  );
  const moved = samples.filter((x) => x.y < -10);
  check(
    moved.length > 0 && samples.at(-1)!.y === 0 && samples.at(-1)!.o === 1,
    `the slide: ${JSON.stringify(samples)}`,
  );
  // A tap on the scrim closes it.
  await still(tab);
  const scrim = await tab.eval<{ x: number; y: number; hit: string }>(
    `(() => { const x = innerWidth / 2, y = innerHeight - 40; const e = document.elementFromPoint(x, y); return { x, y, hit: e ? e.tagName.toLowerCase() + "." + e.className : "" }; })()`,
  );
  check(scrim.hit === "div.sheet-scrim", `under the scrim: ${JSON.stringify(scrim)}`);
  await tab.tap(scrim.x, scrim.y);
  await until("the sheet closed by the scrim", async () => (await sheetOf(tab)) === null, 2000);
  // Esc (a keyboard, or the system's Back) closes it too.
  await tab.tap(t2.x, t2.y);
  await until("the sheet again", async () => (await sheetOf(tab))?.in === true, 3000);
  await tab.escape();
  await until("the sheet closed by Esc", async () => (await sheetOf(tab)) === null, 2000);
  // A swipe up closes it (swipe А).
  await tab.tap(t2.x, t2.y);
  await until("the sheet a third time", async () => (await sheetOf(tab))?.in === true, 3000);
  await still(tab);
  await swipeUp(tab);
  await until("the sheet closed by a swipe up", async () => (await sheetOf(tab)) === null, 2000);
  const asked2 = ((): string[] => pair.log.share)();
  check(asked2.length === 2, `share files after more opens: ${JSON.stringify(asked2)}`);

  // Reduced motion: the sheet only fades.
  await tab.emulateMedia([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await tab.tap(t2.x, t2.y);
  const fixed = await slide(tab, 260);
  await until("the sheet, reduced", async () => (await sheetOf(tab))?.in === true, 3000);
  check(
    fixed.every((x) => x.y === 0) && fixed.some((x) => x.o < 1),
    `reduced motion, the sheet: ${JSON.stringify(fixed)}`,
  );
  await tab.escape();
  await until("the sheet closed, reduced", async () => (await sheetOf(tab)) === null, 2000);
  await tab.emulateMedia(null);
  // Each of the 8 opens above lists the card's links once: a same-origin GET, nothing else (opening makes no link).
  check(
    pair.log.links.length === 8 && pair.log.links.every((l) => l.method === "GET" && l.site === "same-origin"),
    `link operations on open: ${JSON.stringify(pair.log.links)}`,
  );

  if (SHOTS !== null) await shareShots(tab, t2, SHOTS, notes);
  noExceptions(tab, notes);
  pair.log.mints.splice(0);
  const y = Math.min(...samples.map((x) => x.y));
  return `the trigger at the stage's top right (${t0.top}/${t0.right} px in) on A only, not on a link or B (a follow card at level owner); the first click loads share.js and share.css once; a mouse at 1280 px: the 400 px popover under the button, not modal, the focus in the name; Esc closes only it (the card's view stays, the focus returns), and so do a second click on the button and a press in the card; touch at 390 px: the modal sheet slides from ${y} px to 0 in ${samples.find((x) => x.y === 0 && x.o === 1)?.t ?? "?"} ms, a scrim tap, Esc and a swipe up close it; reduced motion only fades, both looks`;
}

/**
 * The centre of the first element of `sel` in the top page (null if none, or not laid out), brought into view first
 * if its panel scrolls.
 */
const centre = (
  tab: Tab,
  sel: string,
): Promise<{ x: number; y: number; w: number; h: number; top: number; left: number } | null> =>
  tab.eval(
    `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; if (e.closest(".sheet-body")) e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); if (r.width === 0) return null; return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left) }; })()`,
  );
/** Where `sel` sits in the panel's content (its scroll added): it moved only if this changed. */
const inPanel = (tab: Tab, sel: string): Promise<{ top: number; left: number } | null> =>
  tab.eval(
    `(() => { const e = document.querySelector(${JSON.stringify(sel)}); const b = document.querySelector("dialog.sheet .sheet-body"); if (!e || !b) return null; const r = e.getBoundingClientRect(); return { top: Math.round(r.top + b.scrollTop), left: Math.round(r.left) }; })()`,
  );
/**
 * A tap (or with `click`, a mouse click) on the middle of `sel` once it is there, has not moved for 50 ms and is what
 * the point hits (no slide, no scrim over it): the probe's tap lands where a person's finger would.
 */
async function press(tab: Tab, sel: string, how: "tap" | "click" = "tap"): Promise<void> {
  const c = await until(
    `${sel} on screen, at rest and on top`,
    async () => {
      const a = await centre(tab, sel);
      if (a === null) return null;
      await sleep(50);
      const b = await centre(tab, sel);
      if (b === null || a.x !== b.x || a.y !== b.y) return null;
      const hit = await tab.eval<boolean>(
        `(() => { const e = document.querySelector(${JSON.stringify(sel)}); const h = document.elementFromPoint(${b.x}, ${b.y}); return !!e && !!h && (e === h || e.contains(h)); })()`,
      );
      return hit ? b : null;
    },
    3000,
  );
  await (how === "tap" ? tab.tap(c.x, c.y) : tab.click(c.x, c.y));
}
/** The `data-k` of the focused control ("" if none). */
const focusK = (tab: Tab): Promise<string> =>
  tab.eval<string>(`document.activeElement?.dataset?.k ?? document.activeElement?.className ?? ""`);
/** The text of every element of `sel`. */
const texts = (tab: Tab, sel: string): Promise<string[]> =>
  tab.eval<string[]>(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((e) => e.textContent)`);
/** The text of the first element of `sel`, or null. */
const textOf = (tab: Tab, sel: string): Promise<string | null> =>
  tab.eval<string | null>(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`);
/** The controls of `sel` whose words do not fit (cut) or that stick out of the panel's content (out). */
const unfit = (tab: Tab, sel: string): Promise<{ cut: string[]; out: string[]; side: number }> =>
  tab.eval(
    `(() => { const b = document.querySelector("dialog.sheet .sheet-body"); const box = b.getBoundingClientRect(); const all = [...document.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getBoundingClientRect().width > 0); const name = (e) => (e.textContent || e.getAttribute("aria-label") || "").trim(); return { cut: all.filter((e) => e.scrollWidth > e.clientWidth + 1).map(name), out: all.filter((e) => { const r = e.getBoundingClientRect(); return r.right > box.right + 0.5 || r.left < box.left - 0.5; }).map(name), side: b.scrollWidth - b.clientWidth }; })()`,
  );

/** Decodes the panel's QR code with BarcodeDetector: the SVG drawn on a canvas. */
const decodeQr = (tab: Tab): Promise<string[]> =>
  tab.eval(
    `(async () => { const svg = document.querySelector(".su-qr__code svg"); if (!svg) return ["no svg"]; const c = svg.cloneNode(true); c.setAttribute("width", "360"); c.setAttribute("height", "360"); const img = new Image(); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(c)); await img.decode(); const k = document.createElement("canvas"); k.width = 360; k.height = 360; k.getContext("2d").drawImage(img, 0, 0); return (await new BarcodeDetector({ formats: ["qr_code"] }).detect(k)).map((f) => f.rawValue); })()`,
  );

/**
 * Uses up the Worker's limit of link requests for the owner on A (LINK_RATE: per card and member, in windows of the
 * wall clock, which Miniflare keeps as Cloudflare does) with the panel's own GET, so the panel's next request is
 * refused as a busy person's would be. It first waits for a window with time left, so the refusal holds while the
 * case taps. Returns the Retry-After the Worker gave.
 */
async function useUpLinks(pair: Pair): Promise<string | null> {
  const WINDOW_MS = 60_000;
  const left = WINDOW_MS - (Date.now() % WINDOW_MS);
  if (left < 15_000) await sleep(left + 100);
  for (let k = 0; k < 500; k++) {
    const r = await pair.edge.get(`/open/${A}`, { "kartka-request": "links", "sec-fetch-site": "same-origin" });
    if (r.status === 429) return r.retryAfter;
    check(r.status === 200, `a link request while using up the limit: ${r.status}`);
  }
  throw new Error("the Worker never refused a link request");
}

/** The id the Worker gave a seeded link (harness/probe.ts seeder). */
const linkOf = (person: string): string => {
  const id = SEED.ids[person];
  check(id !== undefined, `no seeded link of ${person}`);
  return id;
};
/** The Active links row of a seeded link. */
const rowOf = (person: string): string => `.su-row[data-k="row:${linkOf(person)}"]`;

export async function casePanel(pair: Pair, notes: string[]): Promise<string> {
  // The links of the panel's screenshots, made by the Worker itself; each pass starts again from them.
  SEED.links = true;
  await pair.worker.reset();
  const tab = await openDeck(pair, { root: OWNER });
  await tab.browser.send("Browser.grantPermissions", {
    origin: pair.shell,
    browserContextId: pair.context,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  // A phone: touch at 390 x 844 (the sheet). The page keeps the focus, so the clipboard can be read back.
  await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await tab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  check(await coarse(tab), "the phone does not match (pointer: coarse)");
  const dir = SHOTS;
  const { mkdir, writeFile } = await import("node:fs/promises");
  if (dir) await mkdir(dir, { recursive: true });
  const shotOf = async (t: Tab, name: string): Promise<void> => {
    if (!dir) return;
    await still(t);
    const png = (await t.send("Page.captureScreenshot", { format: "png" }))["data"] as string;
    await writeFile(join(dir, name), Buffer.from(png, "base64"));
    notes.push(`shot ${join(dir, name)}`);
  };
  const shot = (name: string): Promise<void> => shotOf(tab, name);
  const posts = (): Record<string, unknown>[] =>
    pair.log.links.filter((l) => l.method === "POST").map((l) => l.body ?? {});
  const openPanel = async (t: Tab, how: "tap" | "click"): Promise<void> => {
    const at = await until("the trigger", () => triggerOf(t), 3000);
    await (how === "tap" ? t.tap(at.x, at.y) : t.click(at.x, at.y));
    await until("the panel in", async () => (await sheetOf(t))?.in === true, 3000);
    await until("the names", () => t.eval<boolean>(`document.querySelectorAll(".sp-name").length > 0`), 3000);
    // The slide's end: a tap aims at where things rest.
    await still(t);
  };
  const closePanel = async (t: Tab): Promise<void> => {
    await t.escape();
    await until("the panel closed", async () => (await sheetOf(t)) === null, 2000);
  };
  const title = (): Promise<string | null> => textOf(tab, "#share-title");
  const screen = (what: string, sel: string): Promise<boolean> =>
    until(what, () => tab.eval<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`), 3000);
  const live = (): Promise<string | null> => textOf(tab, "dialog.sheet .sheet-in > .sp-sr");

  let decoded: string[] = [];
  let made = "";
  let copiedText = "";
  for (const scheme of ["light", "dark"] as const) {
    await tab.emulateMedia([{ name: "prefers-color-scheme", value: scheme }]);
    await openPanel(tab, "tap");
    // The form: chips of the recent names; typing filters them and the row keeps its height.
    const names = await texts(tab, ".sp-name");
    check(
      names.length === 7 && names.includes("Dasha") && names.includes("Olia"),
      `the recent names: ${JSON.stringify(names)}`,
    );
    const row0 = await centre(tab, ".sp-names");
    await press(tab, ".sp-field");
    await tab.type("Da");
    const typed = await texts(tab, ".sp-name");
    const typedIn = await tab.eval<string>(
      `document.querySelector(".sp-field").value + " / " + (document.activeElement?.className ?? "")`,
    );
    check(
      JSON.stringify(typed.sort()) === JSON.stringify(["Dad", "Dasha"]),
      `the names after "Da": ${JSON.stringify(typed)} (${typedIn})`,
    );
    await tab.type("zzz");
    const none = await centre(tab, ".sp-names");
    check(none !== null && row0 !== null && none.h === row0.h, `the names row height: ${JSON.stringify([row0, none])}`);
    await tab.eval(
      `(() => { const f = document.querySelector(".sp-field"); f.value = "Da"; f.dispatchEvent(new Event("input")); return 1; })()`,
    );
    await shot(`panel-390-${scheme}-form.png`);
    // A chip fills the field; Edit data and Never; Create: no expires_in. The link screen comes, the focus on Copy.
    await press(tab, `.sp-name:nth-child(1)`);
    const person = await tab.eval<string>(`document.querySelector(".sp-field").value`);
    await press(tab, `.sp-seg__opt[data-value="data"]`);
    await press(tab, `.sp-chips__opt[data-value="never"]`);
    await press(tab, ".sp-go");
    await screen("the new link's screen", ".su-ls.is-fresh");
    const create = posts().at(-1) ?? {};
    check(
      create["op"] === "create" &&
        create["person"] === person &&
        create["level"] === "data" &&
        !("expires_in" in create),
      `the create: ${JSON.stringify(create)}`,
    );
    const fresh = {
      title: await title(),
      ready: await textOf(tab, ".su-ready"),
      name: await textOf(tab, ".su-name"),
      line: await textOf(tab, ".su-line"),
      focus: await focusK(tab),
    };
    check(
      fresh.title === "New link" &&
        fresh.ready === "Link ready" &&
        fresh.name === person &&
        fresh.line === "Edit data · No end" &&
        fresh.focus === "copy",
      `the new link's screen: ${JSON.stringify(fresh)}`,
    );
    // The field shows the link without its scheme; every way of copying it gives the whole link.
    const field = await tab.eval<string>(`document.querySelector('[data-k="url"]').value`);
    check(!field.startsWith("https://") && field.includes("/"), `the link's field: ${field}`);
    made = `https://${field}`;
    await shot(`panel-390-${scheme}-ready.png`);
    // Copy: "Copied" on the button and said; the clipboard holds the whole link.
    await tab.eval(`navigator.clipboard.writeText("").then(() => 1)`);
    await press(tab, '[data-k="copy"]');
    await until(
      "Copied",
      () => tab.eval<boolean>(`document.querySelector(".su-copy").classList.contains("is-done")`),
      2000,
    );
    copiedText = await tab.eval<string>(`navigator.clipboard.readText()`);
    const said = await live();
    check(copiedText === made && said === "Copied", `the copy: ${JSON.stringify({ copiedText, made, said })}`);
    await shot(`panel-390-${scheme}-copied.png`);
    // The QR code opens in place under the buttons, which stay where they were; it decodes to the link.
    const copyAt = await inPanel(tab, ".su-copy");
    await press(tab, '[data-k="qr"]');
    await until("the QR code", () => centre(tab, ".su-qr__code svg"), 2000);
    await still(tab);
    const copyAt2 = await inPanel(tab, ".su-copy");
    check(
      copyAt !== null && copyAt2 !== null && copyAt.top === copyAt2.top && copyAt.left === copyAt2.left,
      `the buttons moved: ${JSON.stringify([copyAt, copyAt2])}`,
    );
    decoded = await decodeQr(tab);
    check(decoded.length === 1 && decoded[0] === made, `the QR code reads ${JSON.stringify(decoded)}, not ${made}`);
    await shot(`panel-390-${scheme}-qr.png`);
    await press(tab, '[data-k="qr"]');
    // Make another link: the form again, empty.
    await press(tab, '[data-k="another"]');
    await screen("the form again", ".sp-form");
    const again = {
      title: await title(),
      field: await tab.eval<string>(`document.querySelector(".sp-field").value`),
      back: await tab.eval<boolean>(`document.querySelector(".sheet-back").hidden`),
    };
    check(
      again.title === "Share this card" && again.field === "" && again.back,
      `Make another link: ${JSON.stringify(again)}`,
    );
    // Active links: pushed in the panel, Back in the head; a row a link (the avatar, "level · term", the ring), then
    // the ended ones.
    await press(tab, '[data-k="nav"]');
    await until(
      "the list",
      () =>
        tab.eval<boolean>(`document.querySelectorAll('.su-rows__list:not(.su-sk) .su-row[data-k^="row:"]').length > 0`),
      3000,
    );
    const rows = await tab.eval<{ n: number; rings: number; ended: string; back: boolean; title: string }>(
      `({ n: document.querySelectorAll('.su-rows__list .su-row[data-k^="row:"]').length, rings: document.querySelectorAll('.su-rows__list .su-row[data-k^="row:"] .su-row__ring').length, ended: document.querySelector(".su-ended__t")?.textContent ?? "", back: !document.querySelector(".sheet-back").hidden, title: document.querySelector("#share-title").textContent })`,
    );
    check(
      rows.n === rows.rings && rows.n === 6 && rows.ended === "Ended (2)" && rows.back && rows.title === "Active links",
      `the list: ${JSON.stringify(rows)}`,
    );
    await shot(`panel-390-${scheme}-list.png`);
    // Revoke asks in place and arms after 500 ms; Esc in the ask is Keep, and the panel stays.
    await press(tab, rowOf("Nika"));
    await screen("Nika's link", ".su-ls");
    const nika = { title: await title(), name: await textOf(tab, ".su-name"), focus: await focusK(tab) };
    check(
      nika.title === "Link" && nika.name === "Nika" && nika.focus === "copy",
      `a row's link screen: ${JSON.stringify(nika)}`,
    );
    await press(tab, '[data-k="revoke"]');
    const arming = await tab.eval<boolean>(`document.querySelector('[data-k="yes"]').disabled`);
    await tab.eval(
      `(() => { for (const a of document.querySelector(".su-foot").getAnimations({ subtree: true })) { a.pause(); a.currentTime = 200; } return 1; })()`,
    );
    await shot(`panel-390-${scheme}-arming.png`);
    await tab.eval(
      `(() => { for (const a of document.querySelector(".su-foot").getAnimations({ subtree: true })) a.play(); return 1; })()`,
    );
    // Armed within REVOKE_ARM_MS (500 ms) of the tap, not before: the shot above may have taken some of it.
    const t0 = Date.now();
    await until(
      "the red Revoke armed",
      () => tab.eval<boolean>(`!document.querySelector('[data-k="yes"]').disabled`),
      2000,
    );
    check(arming, `the arming: disabled at first, armed after ${Date.now() - t0} ms more`);
    await tab.escape();
    await sleep(200);
    const kept = {
      open: (await sheetOf(tab)) !== null,
      asking: await tab.eval<boolean>(`!!document.querySelector(".su-foot.is-conf")`),
      focus: await focusK(tab),
      title: await title(),
    };
    check(
      kept.open && !kept.asking && kept.focus === "revoke" && kept.title === "Link",
      `Esc in the ask: ${JSON.stringify(kept)}`,
    );
    // Revoke for real: the route's revoke, then the list, the link in its ended group.
    await press(tab, '[data-k="revoke"]');
    await until("armed again", () => tab.eval<boolean>(`!document.querySelector('[data-k="yes"]').disabled`), 2000);
    await press(tab, '[data-k="yes"]');
    await until("the list after the revoke", async () => (await title()) === "Active links", 3000);
    await still(tab);
    const revoked = {
      post: posts().at(-1),
      said: await live(),
      ended: await textOf(tab, ".su-ended__t"),
      row: await tab.eval<boolean>(`!!document.querySelector(${JSON.stringify(rowOf("Nika"))})`),
    };
    check(
      JSON.stringify(revoked.post) === JSON.stringify({ op: "revoke", link_id: linkOf("Nika") }) &&
        revoked.said === "Link for Nika revoked" &&
        revoked.ended === "Ended (3)" &&
        !revoked.row,
      `the revoke: ${JSON.stringify(revoked)}`,
    );
    // The term: "6 days left", "until …" and Extend; its steps open inline under the row (the phone); Esc closes only
    // them, the focus back on Extend.
    await press(tab, rowOf("Mom"));
    await screen("Mom's link", ".su-ls");
    const term = {
      big: await textOf(tab, ".su-term__big"),
      sub: await textOf(tab, ".su-term__sub"),
      pill: await textOf(tab, '[data-k="ext"]'),
    };
    check(
      term.big === "6 days left" && term.sub?.startsWith("until ") === true && term.pill === "Extend",
      `the term: ${JSON.stringify(term)}`,
    );
    await press(tab, '[data-k="ext"]');
    await screen("the steps", ".su-chips");
    const steps = await texts(tab, ".su-chip");
    check(steps.join("|") === "+1 day|+7 days|+30 days|No end", `the steps: ${JSON.stringify(steps)}`);
    await shot(`panel-390-${scheme}-term.png`);
    const before = posts().length;
    await tab.escape();
    await until("the steps closed", () => tab.eval<boolean>(`!document.querySelector(".su-chips")`), 2000);
    const afterEsc = { open: (await sheetOf(tab)) !== null, focus: await focusK(tab), title: await title() };
    check(
      afterEsc.open && afterEsc.focus === "ext" && afterEsc.title === "Link",
      `after Esc in the steps: ${JSON.stringify(afterEsc)}`,
    );
    // Extend (decision 122): +7 days on the link's end, the server's row on the screen; then No end; then an end from
    // now for the link with none. One POST per tap, each body as the route checks it.
    await press(tab, '[data-k="ext"]');
    await press(tab, '[data-k="step:7"]');
    const plus = await settle(
      () => textOf(tab, ".su-term__big"),
      (t) => t === "13 days left",
      3000,
    );
    check(
      plus === "13 days left",
      `+7 days: ${plus}; the links requests ${JSON.stringify(pair.log.links.slice(-3).map((l) => [l.method, l.answered, l.body]))}`,
    );
    check(
      posts().length === before + 1 &&
        JSON.stringify(posts().at(-1)) === JSON.stringify({ op: "extend", link_id: linkOf("Mom"), expires_in: 604800 }),
      `the extend: ${JSON.stringify(posts().slice(before))}`,
    );
    const extended = {
      ok: await textOf(tab, ".su-ok"),
      line: await textOf(tab, ".su-line"),
      note: await tab.eval<string | null>(`document.querySelector(".su-ls .sp-note")?.dataset.kind ?? null`),
    };
    check(
      extended.ok === "Extended by 7 days" && extended.line === "View · 13 days left" && extended.note === null,
      `after +7 days: ${JSON.stringify(extended)}`,
    );
    await shot(`panel-390-${scheme}-extended.png`);
    await press(tab, '[data-k="ext"]');
    await press(tab, '[data-k="step:0"]');
    const noEnd = await settle(
      () => textOf(tab, ".su-term__big"),
      (t) => t === "No end",
      2000,
    );
    check(
      noEnd === "No end",
      `No end: ${noEnd}; the steps ${JSON.stringify(await texts(tab, ".su-chip"))}, the focus ${await focusK(tab)}, the requests ${JSON.stringify(pair.log.links.slice(-2).map((l) => [l.method, l.answered, l.body]))}`,
    );
    check(
      JSON.stringify(posts().at(-1)) === JSON.stringify({ op: "extend", link_id: linkOf("Mom"), expires_in: null }),
      `no end: ${JSON.stringify(posts().at(-1))}`,
    );
    await press(tab, '[data-k="ext"]');
    await screen("the steps of a link with no end", ".su-chips");
    const addEnd = { pill: await textOf(tab, '[data-k="ext"]'), steps: await texts(tab, ".su-chip") };
    check(
      addEnd.pill === "Add an end" && addEnd.steps.join("|") === "1 day|7 days|30 days",
      `for a link with no end: ${JSON.stringify(addEnd)}`,
    );
    await press(tab, '[data-k="step:7"]');
    const fromNow = await settle(
      () => textOf(tab, ".su-term__big"),
      (t) => t === "7 days left",
      2000,
    );
    check(
      fromNow === "7 days left",
      `an end from now: ${fromNow}; the requests ${JSON.stringify(pair.log.links.slice(-2).map((l) => [l.method, l.answered, l.body]))}`,
    );
    check(
      JSON.stringify(posts().at(-1)) ===
        JSON.stringify({ op: "extend", link_id: linkOf("Mom"), expires_in: 604800, from: "now" }),
      `an end from now: ${JSON.stringify(posts().at(-1))}`,
    );
    check(posts().length === before + 3, `extend POSTs: ${posts().length - before}, not 3`);
    // A notice: too many actions, with the countdown on Create.
    await press(tab, ".sheet-back");
    await until("the list again", async () => (await title()) === "Active links", 2000);
    await press(tab, ".sheet-back");
    await until("the form", async () => (await title()) === "Share this card", 2000);
    await press(tab, ".sp-field");
    await tab.type("Sasha");
    const retry = await useUpLinks(pair);
    check(retry === String(RETRY_AFTER_S), `the Worker's Retry-After: ${retry}`);
    await press(tab, ".sp-go");
    await until(
      "the rate notice",
      () => tab.eval<boolean>(`document.querySelector('.su-view .sp-notes .sp-note[data-kind="rate"]') !== null`),
      2000,
    );
    const wait = await textOf(tab, ".sp-go__l");
    const refused = pair.log.links.at(-1);
    check(
      refused?.method === "POST" && refused.answered === 429 && refused.retryAfter === retry,
      `the create over the limit: ${JSON.stringify(refused)}`,
    );
    // The countdown starts at the Worker's Retry-After; a second or two may pass before the probe reads it.
    const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    const fresh2 = [0, 1, 2].map((k) => `Try again in ${clock(RETRY_AFTER_S - k)}`);
    check(wait !== null && fresh2.includes(wait), `the countdown: ${wait}, not one of ${JSON.stringify(fresh2)}`);
    await shot(`panel-390-${scheme}-notice.png`);
    await closePanel(tab);
    // The next pass starts again from the seeded links, and with the limit unused.
    await pair.worker.reset();
  }
  // A short screen (the keyboard up): the sheet scrolls and Create can be reached, nothing sideways.
  await tab.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 420, deviceScaleFactor: 2, mobile: true });
  await openPanel(tab, "tap");
  await press(tab, ".sp-field");
  const reach = await tab.eval<{ scrolls: boolean; go: number; vh: number; side: number; wide: string[] }>(
    `(() => { const b = document.querySelector(".sheet-body"); const go = document.querySelector(".sp-go"); go.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect().right; const wide = [...b.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > r + 1 && e.closest(".sp-names") === null).slice(0, 4).map((e) => e.className + ":" + Math.round(e.getBoundingClientRect().right)); return { scrolls: b.scrollHeight > b.clientHeight, go: Math.round(go.getBoundingClientRect().bottom), vh: innerHeight, side: b.scrollLeft + b.scrollWidth - b.clientWidth, wide }; })()`,
  );
  check(
    reach.scrolls && reach.go <= reach.vh && reach.side === 0,
    `Create on a short screen: ${JSON.stringify(reach)}`,
  );
  await shot("panel-390x420-light-keyboard.png");
  await closePanel(tab);
  await tab.send("Emulation.clearDeviceMetricsOverride");
  await tab.emulateMedia(null);
  noExceptions(tab, notes);
  await pair.worker.reset();

  // PC (a mouse at 1280 px): the popover. A row's link screen takes the focus to the link's field; Copy and Revoke
  // read "Copy link" and "Revoke link"; Extend is a menu with the new end of each step. Esc closes the menu only, then
  // the popover, from the pushed screen, and never steps back in the card.
  const pc = await openDeck(pair, { root: OWNER });
  await pc.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await pc.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  check(!(await coarse(pc)), "the PC matches (pointer: coarse)");
  // The card lays out again at 1280 px first: the click aims at where its button rests.
  await still(pc);
  await pc.clickIn("#view", false, { still: true });
  await until("A's view on the PC", async () => (await pc.eval<string>("location.hash")) === "#v1", 3000);
  await openPanel(pc, "click");
  const pop = await sheetOf(pc);
  check(
    pop !== null && pop.pop && !pop.modal && pop.w === 400 && pop.focus === "input.sp-field",
    `the PC popover: ${JSON.stringify(pop)}`,
  );
  await press(pc, '[data-k="nav"]', "click");
  await until(
    "the list on the PC",
    () => pc.eval<boolean>(`document.querySelectorAll('.su-rows__list .su-row[data-k^="row:"]').length > 0`),
    3000,
  );
  await press(pc, rowOf("Mom"), "click");
  await until("Mom's link on the PC", () => pc.eval<boolean>(`!!document.querySelector(".su-ls[data-pc]")`), 3000);
  const pcLink = {
    focus: await focusK(pc),
    copy: await textOf(pc, ".su-copy .su-swap__a"),
    revoke: await textOf(pc, '[data-k="revoke"]'),
  };
  check(
    pcLink.focus === "url" && pcLink.copy === "Copy link" && pcLink.revoke === "Revoke link",
    `the link screen on the PC: ${JSON.stringify(pcLink)}`,
  );
  await press(pc, '[data-k="ext"]', "click");
  await until("the Extend menu", () => pc.eval<boolean>(`!!document.querySelector(".su-menu:popover-open")`), 2000);
  const menu = {
    t: await textOf(pc, ".su-menu__t"),
    items: await texts(pc, ".su-mi > span:first-child"),
    focus: await focusK(pc),
  };
  check(
    menu.t?.startsWith("From ") === true &&
      menu.items.join("|") === "+1 day|+7 days|+30 days|No end" &&
      menu.focus === "step:1",
    `the Extend menu: ${JSON.stringify(menu)}`,
  );
  await shotOf(pc, "panel-1280-light-menu.png");
  await pc.escape();
  await until("the menu closed", () => pc.eval<boolean>(`!document.querySelector(".su-menu")`), 2000);
  const menuGone = { panel: await sheetOf(pc), focus: await focusK(pc), hash: await pc.eval<string>("location.hash") };
  check(
    menuGone.panel?.in === true && menuGone.focus === "ext" && menuGone.hash === "#v1",
    `Esc in the menu: ${JSON.stringify(menuGone)}`,
  );
  await pc.escape();
  await until("the popover closed from the link screen", async () => (await sheetOf(pc)) === null, 2000);
  const shut = {
    hash: await pc.eval<string>("location.hash"),
    focus: await pc.eval<string>("document.activeElement?.className ?? ''"),
  };
  check(
    shut.hash === "#v1" && shut.focus === "share",
    `Esc on the link screen of the popover: ${JSON.stringify(shut)}`,
  );
  noExceptions(pc, notes);
  await pc.close();

  // English above asked for no words file. Ukrainian: one same-origin GET of /s-uk.<hash>.json on the first open, the
  // panel in its words, and its longer words fit at 390 and 320 px (nothing cut, nothing out of the panel).
  const enWords = pair.log.share.filter((p) => p.startsWith("/s-"));
  check(enWords.length === 0, `words files in English: ${JSON.stringify(enWords)}`);
  await pair.worker.reset();
  const share0 = pair.log.share.length;
  const ukTab = await openDeck(pair, { root: OWNER, accept: "uk-UA,uk" });
  await ukTab.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await ukTab.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await ukTab.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  check(await coarse(ukTab), "the uk phone does not match (pointer: coarse)");
  await openPanel(ukTab, "tap");
  const ukWords = pair.log.share.slice(share0).filter((p) => p.startsWith("/s-"));
  const ukForm = {
    title: await textOf(ukTab, "#share-title"),
    lang: await ukTab.eval<string>("document.documentElement.lang"),
    labels: await texts(ukTab, ".sp-lbl"),
    ...(await unfit(ukTab, ".sp-chips__opt, .sp-seg__opt, .sp-go")),
  };
  check(
    ukWords.length === 1 &&
      /^\/s-uk\.[0-9a-f]{8}\.json$/.test(ukWords[0]!) &&
      ukForm.title === "Поділитися карткою" &&
      ukForm.cut.length === 0 &&
      ukForm.out.length === 0 &&
      ukForm.side === 0 &&
      ukForm.labels.includes("Термін"),
    `the panel in uk: ${JSON.stringify({ ukWords, ...ukForm })}`,
  );
  await shotOf(ukTab, "panel-390-light-uk-form.png");
  await press(ukTab, '[data-k="nav"]');
  await until(
    "the list in uk",
    () => ukTab.eval<boolean>(`document.querySelectorAll('.su-rows__list .su-row[data-k^="row:"]').length > 0`),
    3000,
  );
  await press(ukTab, rowOf("Mom"));
  await until("Mom's link in uk", () => ukTab.eval<boolean>(`!!document.querySelector(".su-ls")`), 3000);
  await press(ukTab, '[data-k="ext"]');
  await until("the steps in uk", () => ukTab.eval<boolean>(`!!document.querySelector(".su-chips")`), 2000);
  await still(ukTab);
  const CONTROLS = ".su-btn, .su-pill, .su-chip, .su-term__big, .su-term__sub";
  const uk390 = await unfit(ukTab, CONTROLS);
  // The time left starts the screen's text with a capital ("Ще 6 днів").
  const ukLeft = await textOf(ukTab, ".su-term__big");
  check(
    uk390.cut.length === 0 && uk390.out.length === 0 && uk390.side === 0 && ukLeft !== null && /^Ще \d/.test(ukLeft),
    `the link screen in uk at 390 px: ${JSON.stringify({ ...uk390, ukLeft })}`,
  );
  await shotOf(ukTab, "panel-390-light-uk-term.png");
  await ukTab.send("Emulation.setDeviceMetricsOverride", {
    width: 320,
    height: 640,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await still(ukTab);
  const uk320 = await unfit(ukTab, CONTROLS);
  check(
    uk320.cut.length === 0 && uk320.out.length === 0 && uk320.side === 0,
    `the link screen in uk at 320 px: ${JSON.stringify(uk320)}`,
  );
  await shotOf(ukTab, "panel-320-light-uk-term.png");
  check(pair.log.share.filter((p) => p.startsWith("/s-")).length === 1, "the uk words file asked once");
  noExceptions(ukTab, notes);
  pair.log.mints.splice(0);
  SEED.links = false;
  await pair.worker.reset();
  return `the phone (touch, 390 px): the form with ${7} name chips (filter, fixed row), Never sends no expires_in, the new link's screen with the focus on Copy, Copy puts the whole link on the clipboard and says Copied, the QR code decodes to the link (BarcodeDetector) with the buttons in place, Make another link, Active links with rings and Ended, revoke arms after 500 ms (Esc is Keep), then revokes, the term's steps inline (Esc closes only them), extend: +7 days, No end and an end from now, each the server's row, the countdown, Create reachable on a 420 px screen; PC (a mouse, 1280 px): the popover, a row's screen focuses the link, "Copy link", the Extend menu with the new ends, Esc closes the menu, then the popover, never the card's view; uk: one same-origin words file, nothing cut at 390 and 320 px`;
}

/** Screenshots at 390 x 844: the trigger at rest, the sheet open in light and dark, and one in the middle of the slide. */
async function shareShots(tab: Tab, t: { x: number; y: number }, dir: string, notes: string[]): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await tab.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const shot = async (name: string): Promise<void> => {
    const png = (await tab.send("Page.captureScreenshot", { format: "png" }))["data"] as string;
    await writeFile(join(dir, name), Buffer.from(png, "base64"));
    notes.push(`shot ${join(dir, name)}`);
  };
  const tr = async (): Promise<{ x: number; y: number }> =>
    (await until("the trigger at 390 px", () => triggerOf(tab), 3000)) ?? t;
  // The trigger at rest, over the card.
  await tab.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  await tr();
  await still(tab);
  await shot("share-trigger-light.png");
  for (const scheme of ["light", "dark"]) {
    await tab.emulateMedia([{ name: "prefers-color-scheme", value: scheme }]);
    await still(tab);
    const at = await tr();
    await tab.click(at.x, at.y);
    await until("the sheet in", async () => (await sheetOf(tab))?.in === true, 3000);
    await still(tab);
    await shot(`share-sheet-${scheme}.png`);
    await tab.escape();
    await until("the sheet closed", async () => (await sheetOf(tab)) === null, 2000);
  }
  // Mid-slide: the transitions paused at 45 % of their run.
  await tab.emulateMedia([{ name: "prefers-color-scheme", value: "light" }]);
  const at = await tr();
  await tab.click(at.x, at.y);
  await until("the sheet open", async () => (await sheetOf(tab)) !== null, 3000);
  await tab.eval(
    `(() => { for (const a of document.querySelector("dialog.sheet").getAnimations({ subtree: true })) { a.pause(); a.currentTime = 126; } return 1; })()`,
  );
  await still(tab);
  await shot("share-sheet-mid.png");
  await tab.eval(
    `(() => { for (const a of document.querySelector("dialog.sheet").getAnimations({ subtree: true })) { if (a.effect?.getComputedTiming().endTime === Infinity) a.cancel(); else a.finish(); } return 1; })()`,
  );
  await tab.escape();
  await until("the sheet closed", async () => (await sheetOf(tab)) === null, 2000);
  await tab.send("Emulation.clearDeviceMetricsOverride");
  await tab.emulateMedia(null);
}
