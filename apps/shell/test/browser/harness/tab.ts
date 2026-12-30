import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SCREEN, Tab, sleep, until } from "../cdp.ts";
import { BORSCHT_MS, LAB_ROWS, topScript, type CardConfig } from "../fixtures.ts";
import type { Pair } from "../servers/pair.ts";
import { NAV_POS_IDLE_MS } from "./imports.ts";
import { A, B, C, OWNER, R, REV1, ROOT, S, fixtures } from "./probe.ts";
import { browser, check, opened, settle } from "./run.ts";

/** Opens a card in a new tab: the fake socket goes in first. `before`: a page of the shell host comes first in the tab. */
export async function openCard(pair: Pair, id: string, opts: { before?: boolean; hash?: string } = {}): Promise<Tab> {
  const fx = fixtures.get(id)!;
  const tab = await pair.tab();
  opened.push(tab);
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: topScript({ cards: { [id]: { rev: fx.rev, level: fx.level, docs: fx.docs } } }),
  });
  if (opts.before === true) {
    await tab.navigate(`${pair.shell}/before.html`);
    await until("the page before the card", () =>
      tab.eval<boolean>(`document.readyState === "complete" && location.pathname === "/before.html"`),
    );
  }
  await tab.navigate(pair.card(id, opts.hash));
  await shown(tab);
  return tab;
}

/**
 * One frame on screen, none waiting, its document loaded and rt's globals there. The frames live in the box of the card
 * on screen (9.13; a shell from before 9.13 has them in #stage); no card may be opening, and the box has ended its
 * move (9.13 item 5: a tap during the 280 ms of the switch would land up to 24 px off). The cold-open loader must be
 * done too: while #stage has data-cold="wait" the card's box takes no taps (with an old rt it shows only after
 * NAV_REVEAL_MAX_MS).
 */
export async function shown(tab: Tab, src?: RegExp, ms = 8000): Promise<void> {
  await until(
    `the frame on screen${src === undefined ? "" : ` (${src.source})`}`,
    async () => {
      const f = await tab.eval<{ n: number; wait: number; src: string } | null>(
        `(() => {
          const box = document.querySelector("#stage > .card:not(.away):not(.wait)") ?? document.getElementById("stage");
          const s = box.querySelector(":scope > iframe:not(.wait)");
          const wait = box.querySelectorAll(":scope > iframe.wait").length + document.querySelectorAll("#stage > .card.wait").length + box.getAnimations().length + (document.getElementById("stage")?.getAttribute("data-cold") === "wait" ? 1 : 0);
          return s ? { n: box.querySelectorAll(":scope > iframe").length, wait, src: s.getAttribute("src") } : null;
        })()`,
      );
      if (f === null || f.n !== 1 || f.wait !== 0 || (src !== undefined && !src.test(f.src))) return false;
      return tab.frame<boolean>(`document.readyState === "complete" && typeof window.kartka === "object"`);
    },
    ms,
  ).catch(async (e: unknown) => {
    const top = await tab
      .eval<string>(
        `JSON.stringify({ url: location.href, status: document.getElementById("status")?.textContent, frames: [...document.querySelectorAll("iframe")].map((f) => [f.className, f.getAttribute("src")]) })`,
      )
      .catch((x: unknown) => String(x));
    throw new Error(`${String(e)}; top ${top}; errors ${JSON.stringify(tab.errors)}`);
  });
  // Chromium sends input to a frame that was hidden (a kept card) only after its next compositor frame: a tap within
  // about 30 ms of a swap is lost (measured). A person cannot tap that fast; the probe waits two frames.
  await tab.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))");
}

/** Reloads the top page and waits until the new shell document runs (the old one may answer for a moment). */
export async function reloadTop(tab: Tab): Promise<void> {
  const before = await tab.eval<string>("window.__probe.loadId");
  await tab.send("Page.reload");
  await until("the shell page loaded again", async () => {
    const now = await tab.eval<string | undefined>("window.__probe?.loadId");
    return typeof now === "string" && now !== before;
  });
}

export const labReady = (tab: Tab): Promise<boolean> =>
  until("the rows", () => tab.frame<boolean>(`window.__rows === ${LAB_ROWS}`));
export const topState = <T = Record<string, unknown> | null>(tab: Tab): Promise<T> => tab.eval<T>("history.state");
export const zoomOpen = (tab: Tab): Promise<string | null> =>
  tab.frame<string | null>(`document.querySelector("dialog[open]")?.getAttribute("aria-label") ?? null`);
/** The top's history calls: [name, ms, state.i, url, state, active]; popstate: ["popstate", ms, state.i, hash, state, path]. */
type HistCall = [string, number, unknown, string, Record<string, unknown> | null, boolean | string | null];
export const hist = (tab: Tab): Promise<HistCall[]> => tab.eval("window.__probe.hist");
export const count = async (tab: Tab, name: string): Promise<number> =>
  (await hist(tab)).filter((h) => h[0] === name).length;
export const frameLog = (tab: Tab): Promise<[string, string, unknown][]> => tab.frame("window.__log");

/** The first row whose top is at or below the top of the frame's viewport, and where it is. */
export const anchor = (tab: Tab): Promise<{ id: string; top: number; y: number }> =>
  tab.frame(
    `(() => { for (const r of document.querySelectorAll(".row")) { const t = r.getBoundingClientRect().top; if (t >= 0) return { id: r.id, top: Math.round(t), y: Math.round(scrollY) }; } return null; })()`,
  );
const placeOf = (tab: Tab, id: string): Promise<{ top: number; y: number } | null> =>
  tab.frame(
    `(() => { const r = document.getElementById(${JSON.stringify(id)}); return r ? { top: Math.round(r.getBoundingClientRect().top), y: Math.round(scrollY) } : null; })()`,
  );

/**
 * Scrolls the frame on screen and waits until rt's report of the position (NAV_POS_IDLE_MS after the scroll stops) is
 * in the top entry.
 */
export async function scrollFrame(tab: Tab, y: number): Promise<void> {
  await tab.frame(`scrollTo(0, ${y}), 1`);
  const at = await tab.frame<number>("Math.round(scrollY)");
  await settle(
    async () => (await topState<{ pos?: { y?: number } } | null>(tab))?.pos?.y,
    (v) => v === at,
    NAV_POS_IDLE_MS + 2000,
  );
}

/** Checks that the row `a.id` is again `a.top` px from the top of the frame, within 2 px. Returns its new scrollY. */
export async function samePlace(tab: Tab, a: { id: string; top: number }, what: string): Promise<number> {
  const p = await until(
    `row ${a.id} back in place (${what})`,
    async () => {
      const q = await placeOf(tab, a.id);
      return q !== null && Math.abs(q.top - a.top) <= 2 ? q : null;
    },
    4000,
  ).catch(async (e: unknown) => {
    throw new Error(`${String(e)}; now ${JSON.stringify(await placeOf(tab, a.id))}, wanted top ${a.top}`);
  });
  return p.y;
}

/** Top-side record of the frame swap after `t0`: when the new frame came, when it showed, when the old one went. */
export async function swapTimes(
  tab: Tab,
  t0: number,
  rev: string,
): Promise<{ add: number; reveal: number; remove: number }> {
  const frames = await tab.eval<[string, number, string | null, string?][]>("window.__probe.frames");
  const after = frames.filter((f) => f[1] >= t0);
  const add = after.find((f) => f[0] === "add" && (f[2] ?? "").includes(rev));
  const reveal = after.find((f) => f[0] === "reveal" && (f[2] ?? "").includes(rev));
  const remove = after.find((f) => f[0] === "remove" && !(f[2] ?? "").includes(rev));
  check(add !== undefined && reveal !== undefined && remove !== undefined, `frame record: ${JSON.stringify(after)}`);
  check(!frames.some((f) => f[0] === "src"), "a frame's src changed after it was mounted");
  return { add: add[1], reveal: reveal[1], remove: remove[1] };
}

/**
 * The new frame's painted scroll positions from `reveal` (top time) on, as [ms after the reveal, scrollY]. The frame's
 * samples come after each of its paints; a sample up to one frame (17 ms) after the reveal may still be the paint
 * before it, and the two documents' clocks may differ by a few ms, so those are left out.
 */
export async function paintedAfter(tab: Tab, reveal: number): Promise<[number, number][]> {
  const origin = await tab.eval<number>("performance.timeOrigin");
  const samples = await tab.frame<[number, number][]>("window.__samples");
  return samples.map((x): [number, number] => [Math.round(x[0] - origin - reveal), x[1]]).filter((x) => x[0] > 17);
}

export async function closeOtherPages(keep: Tab): Promise<void> {
  const { targetInfos } = await browser.send("Target.getTargets");
  for (const t of targetInfos as { type: string; targetId: string }[]) {
    if (t.type === "page" && t.targetId !== keep.targetId)
      await browser.send("Target.closeTarget", { targetId: t.targetId });
  }
}

// -------------------------------------------------------------------------------------------------------------
// Moving between cards (ARCHITECTURE 9.13; DEV 2, cases 18 to 26)

/** The follow token of every card opened through A. */
export const via = (root: string): string => `${A}~${root}`;
export const cardSrc = (id: string): RegExp => new RegExp(`/${id}/`);
/** A frame of card `id`, on screen or not. */
export const frameOf = (id: string): string => `#stage iframe[src*="/${id}/"]`;

/** A's signed-in address after the sign-in (decision 128): the slug of its seeded title "Weekend groceries". */
export const A_HOME = `/weekend-groceries-${A}`;

/**
 * The top address of card `id` opened through A with `root`, at `place` (decision 128: the place is a path, never a
 * fragment). A person's link holds its token (`/<A>/<root>/<place>`, `/<B>/<A>~<root>/<place>`); an owner root holds
 * none: A after a switch is `/<A>/<place>`, another card `/<id>/<place>?via=<A>` (the shell gives a switched card no
 * slug). A's first entry is entryOf, and after the sign-in homeOf.
 */
export const addrOf = (id: string, root: string, place = ""): string => {
  if (root !== OWNER) return id === A ? `/${A}/${root}/${place}` : `/${id}/${via(root)}/${place}`;
  const at = place === "" ? "" : `/${place}`;
  return id === A ? `/${A}${at}` : `/${id}${at}?via=${A}`;
};
/** The address that opens A in a new tab: the link, or for the owner the sign-in entry `/open/<A>` (decision 128). */
const entryOf = (root: string): string => (root === OWNER ? `/open/${A}` : addrOf(A, root));
/** Where entryOf lands: the link itself, or A's signed-in address (the Worker's 302, decision 128). */
export const homeOf = (root: string): string => (root === OWNER ? A_HOME : addrOf(A, root));
/**
 * The place of the top address as a fragment (decision 128), "" at a card's start: the path after the link's token
 * (a segment with "." or "~"), else after the first segment; the escape segment `_` is no part of it. `inPath` false
 * (Pair.placePath of a release's shell, which keeps the place in the top fragment): the top fragment itself.
 */
export const topHash = (tab: Tab, inPath = true): Promise<string> =>
  inPath
    ? tab.eval<string>(
        `(() => { const s = location.pathname.split("/").slice(1); if (s[0] === "open") return ""; let p = /[.~]/.test(s[1] ?? "") ? s.slice(2) : s.slice(1); if (p[0] === "_") p = p.slice(1); const h = p.join("/"); return h === "" ? "" : "#" + h; })()`,
      )
    : tab.eval<string>("location.hash");
export const topAddr = (tab: Tab): Promise<string> => tab.eval<string>("location.pathname + location.search");

/**
 * Opens the list A at its address (addrOf) in a new tab. The fake socket is strict per card: A takes only `root`, B
 * and C only `<A>~<root>` (the address of 9.13 item 2), R refuses, S never answers, and any other token or card is
 * refused. So a wrong path in the shell fails the case. With the owner root the page asks the Worker for the token,
 * and the fake socket takes only the one it gave. `cards`: other configs for some cards.
 */
export async function openDeck(
  pair: Pair,
  opts: {
    root?: string;
    before?: boolean;
    media?: { name: string; value: string }[];
    cards?: Record<string, CardConfig>;
    /** A script that runs in the page after the fake socket's, before the shell (a recorder, a delay). */
    script?: string;
    /** 390 × 844, as a phone. */
    phone?: boolean;
    /** false: return once the address is asked, without waiting for A on screen. */
    wait?: boolean;
    /** The phone's Accept-Language (case 30's way). */
    accept?: string;
    /** Another address of the tab's first card to open (path and query): a copied address at a place, decision 128. */
    at?: string;
  } = {},
): Promise<Tab> {
  const root = opts.root ?? ROOT;
  const card = (token: string, level: CardConfig["level"] = "data"): CardConfig => ({
    rev: REV1,
    level,
    docs: [],
    token,
  });
  const cards: Record<string, CardConfig> = {
    [A]: card(root, root === OWNER ? "owner" : "data"),
    [B]: card(via(root)),
    [C]: card(via(root)),
    [R]: { rev: REV1, level: "data", docs: [], mode: "refuse" },
    [S]: { rev: REV1, level: "data", docs: [], mode: "silent" },
    ...opts.cards,
  };
  const tab = await pair.tab();
  opened.push(tab);
  if (opts.media !== undefined) await tab.emulateMedia(opts.media);
  // The phone's languages (case 30's way): navigator.languages follows the Accept-Language override.
  if (opts.accept !== undefined) {
    const userAgent = String((await browser.send("Browser.getVersion"))["userAgent"]);
    await tab.send("Emulation.setUserAgentOverride", { userAgent, acceptLanguage: opts.accept });
  }
  await tab.send("Page.addScriptToEvaluateOnNewDocument", {
    source: topScript({ cards, strict: true, secrets: [root] }),
  });
  if (opts.script !== undefined) await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: opts.script });
  if (opts.phone === true)
    await tab.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
  if (opts.before === true) {
    await tab.navigate(`${pair.shell}/before.html`);
    await until("the page before the card", () =>
      tab.eval<boolean>(`document.readyState === "complete" && location.pathname === "/before.html"`),
    );
  }
  pair.log.mints.splice(0);
  await tab.navigate(`${pair.shell}${opts.at ?? entryOf(root)}`);
  if (opts.wait !== false) {
    await shown(tab, cardSrc(A));
    // The cold open's box takes taps once it came in (9.15 item 10): at nav.ready, at most NAV_REVEAL_MAX_MS after
    // mount.
    await until("the card's box in", () =>
      tab.eval<boolean>(`document.querySelector('#stage[data-cold="wait"]') === null`),
    );
  }
  return tab;
}

/** The card boxes in #stage, in order: classes, the card of their frame, inert and aria-hidden. */
type Box = { cls: string; card: string | null; inert: boolean; hidden: string | null };
export const boxes = (tab: Tab): Promise<Box[]> =>
  tab.eval(
    `[...document.querySelectorAll("#stage > .card")].map((b) => ({ cls: b.className, card: b.querySelector("iframe")?.getAttribute("src")?.split("/")[3] ?? null, inert: b.inert, hidden: b.getAttribute("aria-hidden") }))`,
  );

type Sock = { card: string; token: string; state: number; t0: number; closedAt: number | null };
export const sockets = (tab: Tab, id: string): Promise<Sock[]> =>
  tab.eval(
    `window.__probe.sockets.filter((s) => s.card === ${JSON.stringify(id)}).map((s) => ({ card: s.card, token: s.token, state: s.readyState, t0: s.t0, closedAt: s.closedAt ?? null }))`,
  );

/**
 * Whether a socket's token is `want`. In `want`, OWNER stands for an owner token the Worker gave this tab (its own
 * part, after `<A>~`): the probe never knows it before the shell asks.
 */
export async function tokenIs(tab: Tab, got: string | undefined, want: string): Promise<boolean> {
  if (got === undefined) return false;
  if (!want.includes(OWNER)) return got === want;
  const minted = await tab.eval<string[]>("window.__probe.minted");
  return minted.some((m) => got === want.replace(OWNER, m.slice(m.lastIndexOf("~") + 1)));
}

/** The bar between cards: null when hidden, else its button's text and label. */
export const barOf = (tab: Tab): Promise<{ text: string; label: string | null } | null> =>
  tab.eval(
    `(() => { const b = document.getElementById("back"); const x = b?.querySelector("button"); return b && !b.hidden && x ? { text: x.textContent, label: x.getAttribute("aria-label") } : null; })()`,
  );
/** The toast (9.13 item 7): null when hidden, else its text, its action's text, its icon and whether it has a close. */
export const noteOf = (
  tab: Tab,
): Promise<{ text: string; button: string | null; icon: string | null; close: boolean } | null> =>
  tab.eval(
    `(() => { const n = document.getElementById("note"); return n && !n.hidden ? { text: n.querySelector("p")?.textContent ?? "", button: n.querySelector(".act")?.textContent ?? null, icon: n.getAttribute("data-icon"), close: n.querySelector(".x") !== null } : null; })()`,
  );
/** The line at the top of the stage: its text (for screen readers) while it is on, else null. */
export const lineOf = (tab: Tab): Promise<string | null> =>
  tab.eval(
    `(() => { const l = document.getElementById("line"); return l && l.classList.contains("on") ? l.textContent : null; })()`,
  );
/**
 * Where the toast lies against the frame on screen: the gap from its bottom to the frame's bottom, how far its middle
 * is from the frame's middle, its size and its lines (of 20 px).
 */
export const toastBox = (
  tab: Tab,
): Promise<{ gap: number; off: number; left: number; w: number; h: number; lines: number; vw: number }> =>
  tab.eval(
    `(() => { const t = document.getElementById("note").getBoundingClientRect(); const f = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); const p = document.querySelector("#note p"); const c = getComputedStyle(p); const ph = p.getBoundingClientRect().height - parseFloat(c.paddingTop) - parseFloat(c.paddingBottom); return { gap: Math.round(f.bottom - t.bottom), off: Math.round((t.left + t.right) / 2 - (f.left + f.right) / 2), left: Math.round(t.left - f.left), w: Math.round(t.width), h: Math.round(t.height), lines: Math.round(ph / 20), vw: innerWidth }; })()`,
  );
export const statusOf = (tab: Tab): Promise<string | null> =>
  tab.eval(`(() => { const s = document.getElementById("status"); return s && !s.hidden ? s.textContent : null; })()`);
/** The page's look (`html[data-state]`, ARCHITECTURE 9.15). */
export const stateOf = (tab: Tab): Promise<string | null> =>
  tab.eval(`document.documentElement.getAttribute("data-state")`);
export const pushes = async (tab: Tab, from = 0): Promise<HistCall[]> =>
  (await hist(tab)).filter((h) => h[0] === "pushState").slice(from);
export const topNow = (tab: Tab): Promise<number> => tab.eval<number>("performance.now()");
/** Taps a link or a button in a fixed bar of the card on screen: the page does not scroll for it. */
export const tapIn = (tab: Tab, selector: string): Promise<void> => tab.clickIn(selector, true, { still: true });
export const rowSeen = (tab: Tab): Promise<boolean> =>
  until("B at its row", () => tab.frame<boolean>(`window.__row.marks.some((m) => m.hit)`), BORSCHT_MS + 4000);

/**
 * No frame address, no port message to a page, no message on a port and no top entry's state holds the root token or
 * a follow token: only the top path and the socket's subprotocol list may (ARCHITECTURE 9.13 item 8). The owner's token
 * is not even in the top address, an address given to the history, the tab's entries or the page's bytes (decision
 * 118).
 */
export async function noLeak(tab: Tab, root: string): Promise<void> {
  // The owner's root: the tokens the Worker gave this page (fixtures.ts records them), each without its "<A>~".
  const secrets =
    root === OWNER
      ? (await tab.eval<string[]>("window.__probe.minted")).map((t) => t.slice(t.lastIndexOf("~") + 1))
      : [root];
  check(secrets.length > 0, "the page got no owner token");
  const holds = (x: string): boolean => x.includes("~") || secrets.some((t) => x.includes(t));
  if (root === OWNER) {
    const urls = [
      await tab.eval<string>("location.href"),
      await tab.eval<string>("document.documentElement.outerHTML"),
      ...(await hist(tab)).filter((h) => h[0].endsWith("State")).map((h) => h[3]),
      ...(await tab.history()).urls,
    ];
    const bad = urls.filter(holds);
    check(
      bad.length === 0,
      `the owner's token in an address or the page: ${JSON.stringify(bad.map((x) => x.slice(0, 120)))}`,
    );
  }
  const leaks = await tab.eval<unknown[]>("window.__probe.leaks");
  check(leaks.length === 0, `a token in a message or an entry: ${JSON.stringify(leaks).slice(0, 400)}`);
  const srcs = await tab.eval<string[]>(
    `[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src") ?? "")`,
  );
  check(!srcs.some(holds), `a token in a frame address: ${JSON.stringify(srcs)}`);
  const states = (await hist(tab)).filter((h) => h[0].endsWith("State")).map((h) => JSON.stringify(h[4]));
  check(!states.some(holds), "a token in a top entry's state");
  const ids = await tab.eval<string[]>(
    `[...document.querySelectorAll("#stage iframe")].map((f) => f.getAttribute("src").split("/")[3])`,
  );
  for (const id of new Set(ids)) {
    const msgs = await tab.frame<string[]>("window.__portMsgs ?? []", frameOf(id));
    check(msgs.length > 0 && !msgs.some(holds), `the port message of ${id}: ${JSON.stringify(msgs).slice(0, 300)}`);
  }
}

/** Navigation inside the card still works: a view by pushState makes one entry, and Back gives the page popstate. */
export async function inCard(tab: Tab, what: string): Promise<void> {
  const h0 = await tab.history();
  const n0 = (await frameLog(tab)).length;
  const hash0 = await tab.frame<string>("location.hash");
  await tapIn(tab, "#view");
  await until(
    `${what}: the page's view`,
    async () =>
      /^#v[0-9]$/.test(await tab.frame<string>("location.hash")) && (await tab.history()).index === h0.index + 1,
    3000,
  );
  await tab.traverse(-1);
  await until(`${what}: popstate in the page`, async () =>
    (await frameLog(tab)).slice(n0).some((l) => l[0] === "popstate" && l[1] === hash0),
  );
}

/** KARTKA_SHOTS: a directory for the screenshots of the chrome and the share panel; without it none is taken. */
export const SHOTS = process.env["KARTKA_SHOTS"] ?? null;
export async function shot(tab: Tab, name: string, notes: string[]): Promise<void> {
  if (SHOTS === null) return;
  await mkdir(SHOTS, { recursive: true });
  const { data } = await tab.send("Page.captureScreenshot", { format: "png" });
  await writeFile(join(SHOTS, `${name}.png`), Buffer.from(data as string, "base64"));
  notes.push(`shot ${name}.png`);
}
export const DARK = [{ name: "prefers-color-scheme", value: "dark" }];
/** The host's own scheme may be dark: the light shots ask for light. */
export const LIGHT = [{ name: "prefers-color-scheme", value: "light" }];

/** The frame's text once two reads 400 ms apart agree, or its last text after 8 s: a real card renders as it likes. */
export async function settledText(tab: Tab): Promise<string> {
  let last = "";
  for (let k = 0; k < 20; k++) {
    await sleep(400);
    const t = await tab.frame<string>("document.body.innerText");
    if (t === last && t !== "") return t;
    last = t;
  }
  return last;
}

/**
 * Waits for two painted frames of the top document, then until it runs no finite animation or transition (a slide, a
 * fade, a toast's entry), at most `ms`: what is on screen is then at rest and painted. The share panel lives in the
 * top document, so this covers it too.
 */
export async function still(tab: Tab, ms = 2000): Promise<void> {
  await tab.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))");
  await settle(
    () =>
      tab.eval<number>(
        `document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity).length`,
      ),
    (n) => n === 0,
    ms,
  );
}
