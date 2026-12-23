// The navigation browser probe (ARCHITECTURE 9.12, MODULES 16.3, docs/DEV.md 2). happy-dom has no real history, no
// top layer, no layout and no cross-origin frames, so this drives a real Chromium through the DevTools protocol. It is
// not part of `pnpm test`.
//
//   pnpm build
//   KARTKA_CHROME=<Chromium binary> KARTKA_PROBE_DIR=<scratch directory> \
//     [KARTKA_OLD_BUILD=<tree of the deployed commit before navigation, built>] [KARTKA_FIXTURES=<directory of card pages>] \
//     node apps/shell/test/browser/nav-probe.ts
//
// - Two local HTTP servers for each pair of builds: the shell page on localhost (the built shell.js, and a fake socket
//   that the probe puts into the page before it runs) and the content on 127.0.0.1 (fixture pages with rt inlined at
//   the start of <head>, as the Worker does, under the real agent CSP). The frame is cross-site and sandboxed, as in
//   production.
// - The browser starts headless with a fresh profile under KARTKA_PROBE_DIR, the mock keychain and the basic password
//   store, and every host name but localhost and 127.0.0.1 resolves to nothing. The probe stops only that browser
//   and removes the profile. Each tab is in front with focus emulation, as a person's tab would be.
// - KARTKA_OLD_BUILD: the version-skew cases (old shell.js with the new rt, the new shell with the old rt) and the
//   old/new comparison of the fixtures. Build it from the deployed commit before navigation, see docs/DEV.md 2.
// - KARTKA_FIXTURES: a directory with kauf-v3.html, car-v11.html and car-ph/<id>.webp (real card pages; not
//   committed). Without it those cases are skipped, and the probe says so.
// - NAV_CASES: a comma-separated list of case numbers (for example "1,5") runs only those.
// - KARTKA_PROBE_TOKEN: the token in the shell address instead of the link-shaped one. A follow token
//   (zzz000000001~Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA) opens every card at /<B>/<A>~<root>/. Its old build must know
//   follow tokens (docs/DEV.md 2).
// It prints one line for each case and exits with 1 if a case failed. On a failure it also prints what each open tab
// recorded: the top history calls, the frames, the tab's history and the page's popstate and hashchange log.

import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { agentCsp, headStart } from "../../../../packages/proto/src/html.ts";
import { Browser, SCREEN, sleep, until, type Tab } from "./cdp.ts";
import { NAV_GATE, NAV_GO_MAX_MS, NAV_HIT_MS } from "../../../../packages/proto/src/bridge.ts";
import {
  BEFORE_PAGE,
  BORSCHT_MS,
  carNavEdit,
  LAB_ROWS,
  labPage,
  labSeed,
  listPage,
  otherPage,
  plainPage,
  png,
  recipesPage,
  topScript,
  type CardConfig,
  type SeedDoc,
} from "./fixtures.ts";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const NAV_GAP_MS = NAV_GATE.gapMs;
/**
 * Link-token shaped; the fake socket checks nothing. KARTKA_PROBE_TOKEN replaces it, for example with a follow token
 * `<A>~<root>` (ARCHITECTURE 4.11): every case then runs at a follow address, which must work as any card (9.12).
 */
const TOKEN = process.env["KARTKA_PROBE_TOKEN"] ?? "Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA";
const REV1 = "v1-aaaaaaaa";
const REV2 = "v2-bbbbbbbb";
const REV3 = "v3-cccccccc";
/** Card ids (12 of [a-z0-9]): each one selects a fixture on the content server. */
const LAB = "lab000000001";
const KAUF = "kauf00000001";
const CAR = "car000000001";
const CARNAV = "carnav000001";
/**
 * Moving between cards (cases 18 to 26): the list A, the recipes B, a card C, a card R that refuses and a card S that
 * never answers. ROOT is the person's link to A, OWNER an owner-shaped root (a member's sign-in); neither is real.
 */
const A = "list00000001";
const B = "recipes00001";
const C = "cardc0000001";
const R = "refuse000001";
const S = "silent000001";
const ROOT = "Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "oMbr0Prob.1999999999.AAAAAAAAAAAAAAAAAAAAAA";

// -------------------------------------------------------------------------------------------------------------
// Builds and servers

type Build = { name: string; staticDir: string; rt: string };

async function loadBuild(name: string, root: string): Promise<Build> {
  const mod = (await import(pathToFileURL(join(root, "apps/core/src/generated/rt.gen.ts")).href)) as { default: string };
  return { name, staticDir: join(root, "apps/shell/static"), rt: mod.default };
}

type Fixture = { rev: string; level: "data" | "owner"; docs: SeedDoc[]; page(rev: string, file: string): string | null; file(path: string): Promise<Buffer | null> };

const fixtures = new Map<string, Fixture>();
const images: Record<string, Buffer> = {
  "p0.png": png(400, 300, [200, 30, 30]),
  "p1.png": png(400, 300, [30, 160, 60]),
  "p2.png": png(300, 400, [30, 60, 200]),
};
fixtures.set(LAB, {
  rev: REV1,
  level: "data",
  docs: labSeed(),
  page: (rev, file) => (file === "index.html" ? labPage(rev !== REV1) : file === "other.html" ? otherPage() : null),
  file: async (path) => images[path] ?? null,
});

// The cards of cases 18 to 26: no data, so a rebuild finds the same page at once.
for (const [id, page] of [
  [A, listPage({ b: B, c: C, r: R, s: S, self: A })],
  [B, recipesPage({ a: A, c: C })],
  [C, plainPage({ a: A })],
] as const) {
  fixtures.set(id, { rev: REV1, level: "data", docs: [], page: (_rev, file) => (file === "index.html" ? page : null), file: async () => null });
}

const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...headers });
  res.end(body);
};

function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, host: string): Promise<Server> {
  const server = createServer((req, res) => {
    handler(req, res).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, "text/plain", String(e));
    });
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve(server)));
}

type Pair = { label: string; shell: string; content: string; card(id: string, hash?: string): string; close(): Promise<void> };

/** A shell server with `shell`'s shell.js and a content server that inlines `rt`'s rt.js. */
async function startPair(shell: Build, rt: Build): Promise<Pair> {
  let contentOrigin = "";
  let shellOrigin = "";
  const shellServer = await listen(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (/^\/[a-z0-9]{12}\/[^/]+\/$/.test(path)) {
      const index = (await readFile(join(shell.staticDir, "index.html"), "utf8")).replace(
        '<meta charset="utf-8">',
        `<meta charset="utf-8"><meta name="kartka-content-origin" content="${contentOrigin}">`,
      );
      // The shell profile of ARCHITECTURE 10.1 with the local origins. The fake socket comes in through the
      // DevTools protocol, which no CSP governs.
      const csp = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src ${contentOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
      return send(res, 200, "text/html; charset=utf-8", index, { "Content-Security-Policy": csp });
    }
    if (path === "/shell.js") return send(res, 200, "text/javascript", await readFile(join(shell.staticDir, "shell.js")));
    if (path === "/shell.css") return send(res, 200, "text/css", await readFile(join(shell.staticDir, "shell.css")));
    if (path === "/before.html") return send(res, 200, "text/html; charset=utf-8", BEFORE_PAGE);
    send(res, 404, "text/plain", "not found");
  }, "127.0.0.1");
  const contentServer = await listen(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const m = /^\/([a-z0-9]{12})\/[^/]+\/(v[0-9]+-[a-z0-9]{8})\/(.+)$/.exec(path);
    const fx = m === null ? undefined : fixtures.get(m[1]!);
    if (m === null || fx === undefined) return send(res, 404, "text/plain", "not found", { "Content-Security-Policy": "sandbox; default-src 'none'" });
    const file = decodeURIComponent(m[3]!);
    if (/\.html?$/.test(file)) {
      const html = fx.page(m[2]!, file);
      if (html === null) return send(res, 404, "text/plain", "not found", { "Content-Security-Policy": "sandbox; default-src 'none'" });
      const at = headStart(html);
      const body = `${html.slice(0, at)}<script>${rt.rt}</script>${html.slice(at)}`;
      const csp = agentCsp({ content: contentOrigin, shell: shellOrigin }, "link");
      return send(res, 200, "text/html; charset=utf-8", body, { "Content-Security-Policy": csp, "Access-Control-Allow-Origin": "*" });
    }
    const bytes = await fx.file(file);
    if (bytes === null) return send(res, 404, "text/plain", "not found", { "Content-Security-Policy": "sandbox; default-src 'none'" });
    const type = file.endsWith(".png") ? "image/png" : file.endsWith(".webp") ? "image/webp" : "application/octet-stream";
    send(res, 200, type, bytes, { "Content-Security-Policy": "sandbox; default-src 'none'", "Access-Control-Allow-Origin": "*" });
  }, "127.0.0.1");
  // The shell on "localhost" and the content on "127.0.0.1": two sites, as the L3 probes had them.
  shellOrigin = `http://localhost:${(shellServer.address() as AddressInfo).port}`;
  contentOrigin = `http://127.0.0.1:${(contentServer.address() as AddressInfo).port}`;
  return {
    label: `${shell.name} shell + ${rt.name} rt`,
    shell: shellOrigin,
    content: contentOrigin,
    card: (id, hash = "") => `${shellOrigin}/${id}/${TOKEN}/${hash}`,
    async close() {
      shellServer.closeAllConnections();
      contentServer.closeAllConnections();
      await Promise.all([new Promise((r) => shellServer.close(r)), new Promise((r) => contentServer.close(r))]);
    },
  };
}

// -------------------------------------------------------------------------------------------------------------
// Helpers over a tab

let browser!: Browser;

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what);
}

/** Opens a card in a new tab: the fake socket goes in first. `before`: a page of the shell host comes first in the tab. */
async function openCard(pair: Pair, id: string, opts: { before?: boolean; hash?: string } = {}): Promise<Tab> {
  const fx = fixtures.get(id)!;
  const tab = await browser.tab();
  opened.push(tab);
  await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: topScript({ cards: { [id]: { rev: fx.rev, level: fx.level, docs: fx.docs } } }) });
  if (opts.before === true) {
    await tab.navigate(`${pair.shell}/before.html`);
    await until("the page before the card", () => tab.eval<boolean>(`document.readyState === "complete" && location.pathname === "/before.html"`));
  }
  await tab.navigate(pair.card(id, opts.hash));
  await shown(tab);
  return tab;
}

/**
 * One frame on screen, none waiting, its document loaded and rt's globals there. The frames live in the box of the card
 * on screen (9.13; a shell from before 9.13 has them in #stage); no card may be opening.
 */
async function shown(tab: Tab, src?: RegExp, ms = 8000): Promise<void> {
  await until(
    `the frame on screen${src === undefined ? "" : ` (${src.source})`}`,
    async () => {
      const f = await tab.eval<{ n: number; wait: number; src: string } | null>(
        `(() => {
          const box = document.querySelector("#stage > .card:not(.away):not(.wait)") ?? document.getElementById("stage");
          const s = box.querySelector(":scope > iframe:not(.wait)");
          const wait = box.querySelectorAll(":scope > iframe.wait").length + document.querySelectorAll("#stage > .card.wait").length;
          return s ? { n: box.querySelectorAll(":scope > iframe").length, wait, src: s.getAttribute("src") } : null;
        })()`,
      );
      if (f === null || f.n !== 1 || f.wait !== 0 || (src !== undefined && !src.test(f.src))) return false;
      return tab.frame<boolean>(`document.readyState === "complete" && typeof window.kartka === "object"`);
    },
    ms,
  ).catch(async (e: unknown) => {
    const top = await tab
      .eval<string>(`JSON.stringify({ url: location.href, status: document.getElementById("status")?.textContent, frames: [...document.querySelectorAll("iframe")].map((f) => [f.className, f.getAttribute("src")]) })`)
      .catch((x: unknown) => String(x));
    throw new Error(`${String(e)}; top ${top}; errors ${JSON.stringify(tab.errors)}`);
  });
  // Chromium sends input to a frame that was hidden (a kept card) only after its next compositor frame: a tap within
  // about 30 ms of a swap is lost (measured). A person cannot tap that fast; the probe waits two frames.
  await tab.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))");
}

/** Reloads the top page and waits until the new shell document runs (the old one may answer for a moment). */
async function reloadTop(tab: Tab): Promise<void> {
  const before = await tab.eval<string>("window.__probe.loadId");
  await tab.send("Page.reload");
  await until("the shell page loaded again", async () => {
    const now = await tab.eval<string | undefined>("window.__probe?.loadId");
    return typeof now === "string" && now !== before;
  });
}

const labReady = (tab: Tab): Promise<boolean> => until("the rows", () => tab.frame<boolean>(`window.__rows === ${LAB_ROWS}`));
const topState = <T = Record<string, unknown> | null>(tab: Tab): Promise<T> => tab.eval<T>("history.state");
const zoomOpen = (tab: Tab): Promise<string | null> => tab.frame<string | null>(`document.querySelector("dialog[open]")?.getAttribute("aria-label") ?? null`);
/** The top's history calls: [name, ms, state.i, url, state, active]; popstate: ["popstate", ms, state.i, hash, state, path]. */
type HistCall = [string, number, unknown, string, Record<string, unknown> | null, boolean | string | null];
const hist = (tab: Tab): Promise<HistCall[]> => tab.eval("window.__probe.hist");
const count = async (tab: Tab, name: string): Promise<number> => (await hist(tab)).filter((h) => h[0] === name).length;
const frameLog = (tab: Tab): Promise<[string, string, unknown][]> => tab.frame("window.__log");

/** The first row whose top is at or below the top of the frame's viewport, and where it is. */
const anchor = (tab: Tab): Promise<{ id: string; top: number; y: number }> =>
  tab.frame(
    `(() => { for (const r of document.querySelectorAll(".row")) { const t = r.getBoundingClientRect().top; if (t >= 0) return { id: r.id, top: Math.round(t), y: Math.round(scrollY) }; } return null; })()`,
  );
const placeOf = (tab: Tab, id: string): Promise<{ top: number; y: number } | null> =>
  tab.frame(`(() => { const r = document.getElementById(${JSON.stringify(id)}); return r ? { top: Math.round(r.getBoundingClientRect().top), y: Math.round(scrollY) } : null; })()`);

/** Scrolls the frame on screen and waits until rt has reported the position (NAV_POS_IDLE_MS is 150 ms). */
async function scrollFrame(tab: Tab, y: number): Promise<void> {
  await tab.frame(`scrollTo(0, ${y}), 1`);
  await sleep(500);
}

/** Checks that the row `a.id` is again `a.top` px from the top of the frame, within 2 px. Returns its new scrollY. */
async function samePlace(tab: Tab, a: { id: string; top: number }, what: string): Promise<number> {
  const p = await until(`row ${a.id} back in place (${what})`, async () => {
    const q = await placeOf(tab, a.id);
    return q !== null && Math.abs(q.top - a.top) <= 2 ? q : null;
  }, 4000).catch(async (e: unknown) => {
    throw new Error(`${String(e)}; now ${JSON.stringify(await placeOf(tab, a.id))}, wanted top ${a.top}`);
  });
  return p.y;
}

// -------------------------------------------------------------------------------------------------------------
// Cases

type Result = { name: string; status: "PASS" | "FAIL" | "SKIP"; detail: string; notes: string[] };
const results: Result[] = [];

/** The tabs a case opened: on a failure the probe prints what they recorded, then closes them. */
const opened: Tab[] = [];

/** Runs the cases whose number is in NAV_CASES (for example "1,5"), or all of them. */
const only = new Set((process.env["NAV_CASES"] ?? "").split(",").filter((x) => x !== ""));

async function run(name: string, body: (notes: string[]) => Promise<string>, needs: string | null = null): Promise<void> {
  if (only.size > 0 && !only.has(name.split(" ")[0]!)) return;
  if (needs !== null) {
    results.push({ name, status: "SKIP", detail: needs, notes: [] });
    console.log(`SKIP ${name}: ${needs}`);
    return;
  }
  const notes: string[] = [];
  const t0 = Date.now();
  try {
    const detail = await body(notes);
    results.push({ name, status: "PASS", detail, notes });
    console.log(`PASS ${name} (${Date.now() - t0} ms): ${detail}`);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    results.push({ name, status: "FAIL", detail, notes });
    console.log(`FAIL ${name} (${Date.now() - t0} ms): ${detail}`);
    for (const tab of opened) {
      const dump = async (what: string, get: () => Promise<unknown>): Promise<void> => {
        notes.push(`${what}: ${JSON.stringify(await get().catch((x: unknown) => String(x))).slice(0, Number(process.env["NAV_DUMP"] ?? 1500))}`);
      };
      await dump("top history calls", () => tab.eval("window.__probe.hist"));
      await dump("frames", () => tab.eval("window.__probe.frames"));
      await dump("tab history", () => tab.history());
      await dump("page log", () => tab.frame("window.__log ?? null"));
      await dump("page events", () => tab.frame("(window.__ev ?? []).slice(-30)"));
      if (tab.errors.length > 0) notes.push(`errors: ${JSON.stringify(tab.errors).slice(0, 1500)}`);
    }
  }
  for (const tab of opened.splice(0)) await tab.close();
  for (const n of notes) console.log(`     ${n}`);
}

/** No uncaught exception in the tab (top or frames); console errors go to the notes. */
function noExceptions(tab: Tab, notes: string[]): void {
  const ex = tab.errors.filter((e) => e.kind === "exception");
  for (const e of tab.errors.filter((x) => x.kind === "console")) notes.push(`console error in ${e.where}: ${e.text}`);
  check(ex.length === 0, `exceptions: ${ex.map((e) => `${e.where}: ${e.text}`).join(" | ")}`);
}

async function casePhoto(pair: Pair, notes: string[]): Promise<string> {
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
  check(JSON.stringify(dlg) === JSON.stringify(["dialog", "true", "Close", "Green photo", "2 / 3", true]), `dialog: ${JSON.stringify(dlg)}`);
  await until("the zoom entry", async () => (await topState<{ z?: string } | null>(tab))?.z === "1:g");
  const h1 = await tab.history();
  check(h1.urls.length === h0.urls.length + 1 && h1.index === h0.index + 1, `history after open: ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`);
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
  await until("the moved zoom written to the top", async () => (await topState<{ z?: string } | null>(tab))?.z === "1:g", 3000);
  check((await tab.history()).index === h0.index + 1, "Next photo made an entry");
  await tab.eval("history.back()");
  await until("the photo closed by the top's history.back()", async () => (await zoomOpen(tab)) === null);

  // 5. A new version keeps the photo open, and Back still closes it in the new frame.
  await tab.clickIn("#p2");
  await until("the photo open", () => zoomOpen(tab));
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2));
  check((await until("the photo open again in the new frame", () => zoomOpen(tab))) === "Blue photo", "the new frame opened another photo");
  await tab.traverse(-1);
  await until("the photo closed by Back in the new frame", async () => (await zoomOpen(tab)) === null);
  check((await tab.history()).index === h0.index, "Back after the new version did not land on the card's entry");
  noExceptions(tab, notes);
  await tab.close();
  return "a tap opens it (one entry); the browser's Back, Esc and the top's history.back() close it in the same frame; focus returns; a new version reopens it and Back closes it";
}

async function casePushPop(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  await tab.clickIn("#tab");
  await until("the page's push", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  check((await tab.frame<{ tab: number }>("history.state")).tab === 2, "the page's history.state");
  await until("the top fragment", async () => (await tab.eval<string>("location.hash")) === "#tab2");
  const h1 = await tab.history();
  check(h1.urls.length === h0.urls.length + 1 && h1.index === h0.index + 1, "pushState did not make exactly one top entry");

  await tab.traverse(-1);
  await until("popstate in the page", async () => (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "" && l[2] === null));
  check(!(await tab.frame<boolean>(`document.body.classList.contains("t2")`)), "the page did not close its tab");
  await tab.traverse(1);
  await until("popstate forward", async () => (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "#tab2" && JSON.stringify(l[2]) === '{"tab":2}'));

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
  check((await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === "sec", ":target is not the section");
  // The browser queues hashchange after the address changes.
  await until("hashchange for the link", async () => (await frameLog(tab)).some((l) => l[0] === "hashchange" && l[1] === "#sec"));
  const h2 = await tab.history();
  check(h2.index === h0.index + 1 && h2.urls.length === h0.urls.length + 1, "the link did not make exactly one entry");
  await tab.traverse(-1);
  await until("Back from the link", async () => (await tab.frame<string>("location.hash")) === "");
  check((await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === null, ":target stayed after Back");
  const back = await until("the place before the link", async () => {
    const y = await tab.frame<number>("Math.round(scrollY)");
    return Math.abs(y - 300) <= 2 ? y : null;
  }, 3000).catch(async (e: unknown) => {
    throw new Error(`${String(e)}; scrollY ${await tab.frame<number>("Math.round(scrollY)")}, wanted 300`);
  });
  notes.push(`a #sec link from scrollY 300, then Back: scrollY ${back}`);
  check((await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, "the top left the card");
  noExceptions(tab, notes);
  await tab.close();
  return "pushState makes one top entry with the page's fragment; Back and Forward give the page popstate with its state; Esc in the shell page steps back; a #link sets :target and hashchange, and Back clears it and returns to the old scroll";
}

async function caseClamp(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB, { before: true });
  await labReady(tab);
  await until("the first entry written", async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string");
  const h0 = await tab.history();
  check(h0.urls[h0.index - 1]?.endsWith("/before.html") === true, "no page before the card in the tab");
  const load0 = await tab.eval<string>("window.__probe.loadId");
  await tab.frame("history.back(), history.go(-9), history.back(), history.forward(), 1");
  const top = await tab.frame<string>(`(() => { try { top.location.href = "about:blank"; return "no error"; } catch (e) { return e.name; } })()`);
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
  await until("the first entry written", async () => typeof (await topState<{ e?: string } | null>(tab2))?.e === "string");
  await tab2.frame("history.back(), 1");
  await until("the base view", async () => (await tab2.frame<string>("location.hash")) === "" && (await tab2.eval<string>("location.hash")) === "");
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

async function caseGate(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await until("the first entry written", async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string");
  check(!(await tab.eval<boolean>("navigator.userActivation.hasBeenActive")), "the tab had an activation before the burst");
  const h0 = await tab.history();
  const p0 = await count(tab, "pushState");
  await tab.frame(`(async () => { for (let k = 1; k <= 5; k++) { history.pushState({ b: k }, "", "#b" + k); await new Promise((r) => setTimeout(r, 120)); } return 1; })()`);
  await until("the last replace written", async () => (await tab.eval<string>("location.hash")) === "#b5", 3000);
  const pushes = (await count(tab, "pushState")) - p0;
  const h1 = await tab.history();
  notes.push(`5 pushes 120 ms apart without activation: ${pushes} top pushState, history ${h0.urls.length} -> ${h1.urls.length}`);
  check(pushes === 1 && h1.urls.length === h0.urls.length + 1, "the burst without activation made more than one entry");
  check(JSON.stringify((await topState<{ s?: unknown }>(tab)).s) === '{"b":5}', "the last push did not replace the entry's state");
  await tab.traverse(-1);
  await until("popstate to the base view", async () => (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === "" && l[2] === null));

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
  await until("the second open written", async () => (await tab.eval<string>("location.hash")) === "#r2", 3000);
  const hr = await tab.history();
  notes.push(`open, close, open ${gap} ms apart without activation: ${(await count(tab, "pushState")) - r0} top pushState, index ${h0.index} -> ${hr.index}`);
  check(gap < NAV_GAP_MS && hr.index === h0.index + 1 && (await count(tab, "pushState")) - r0 === 2, "the second open within the gap made no entry");
  await tab.traverse(-1);
  await until("Back from the second open", async () => (await tab.frame<string>("location.hash")) === "");

  // With a tap each: at most NAV_GATE.burst (4) entries in a second; the fifth replaces.
  const p1 = await count(tab, "pushState");
  for (let k = 0; k < 5; k++) {
    await tab.clickIn("#push1");
    await sleep(120);
  }
  await until("the fifth push written as a replace", async () => (await tab.eval<string>("location.hash")) === "#c5", 3000);
  const taps = (await count(tab, "pushState")) - p1;
  const h2 = await tab.history();
  notes.push(`5 taps 120 ms apart, one push each: ${taps} top pushState, index ${h0.index} -> ${h2.index}`);
  check(taps === 4 && h2.index === h0.index + 4, "the burst with taps did not stop at 4 entries");
  noExceptions(tab, notes);
  await tab.close();
  return "without activation 5 pushes give 1 entry (the rest replace it); with a tap each, 5 pushes in a second give 4 entries";
}

/** Top-side record of the frame swap after `t0`: when the new frame came, when it showed, when the old one went. */
async function swapTimes(tab: Tab, t0: number, rev: string): Promise<{ add: number; reveal: number; remove: number }> {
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
async function paintedAfter(tab: Tab, reveal: number): Promise<[number, number][]> {
  const origin = await tab.eval<number>("performance.timeOrigin");
  const samples = await tab.frame<[number, number][]>("window.__samples");
  return samples.map((x): [number, number] => [Math.round(x[0] - origin - reveal), x[1]]).filter((x) => x[0] > 17);
}

async function caseRestore(pair: Pair, notes: string[]): Promise<string> {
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
  notes.push(`new version: row ${a.id} at ${a.top} px; scrollY ${a.y} -> ${y2}; shown ${s.reveal - s.add} ms after mount; old frame gone ${s.remove - s.reveal} ms after; scrollY when rt sent nav.ready ${atReady}`);
  check(s.reveal - s.add < 950, "the frame showed by the 1 s timer, not by nav.ready");
  check(s.remove >= s.reveal, "the old frame went before the new one showed");
  check(atReady !== null && Math.abs(atReady - y2) <= 2, "rt sent nav.ready before the frame reached its place");
  await sleep(1000); // the samples then cover at least 1 s after the reveal
  const painted = await paintedAfter(tab, s.reveal);
  const off = painted.filter((x) => Math.abs(x[1] - y2) > 2);
  notes.push(`after the reveal: ${painted.length} painted frames, ${off.length} more than 2 px from scrollY ${y2}`);
  check(painted.length > 0 && off.length === 0, `the shown frame moved after the reveal: ${JSON.stringify(off.slice(0, 5))}`);
  notes.push("Chromium: the waiting frame (opacity 0, inert) laid out and fired ResizeObserver: it reached its place and sent nav.ready before the 1 s timer");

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
  notes.push(`top reload: the first frame ${f.some((x) => x[0] === "reveal") ? "waited and was shown at nav.ready" : "mounted visible"}`);
  noExceptions(tab, notes);
  await tab.close();
  return `row ${a.id} stays within 2 px after a new version (the layout grew 200 px above it), a reconnect with a new rev and a reload of the top page; the old frame stays until the new one is in place`;
}

async function caseOtherFile(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await scrollFrame(tab, 1800);
  const a = await anchor(tab);
  const h0 = await tab.history();
  const targets0 = await pages();
  const t0 = await tab.eval<number>("performance.now()");
  await tab.clickIn("#other");
  await shown(tab, /\/other\.html#o2$/);
  check((await tab.frame<string | null>(`document.querySelector(":target")?.id ?? null`)) === "o2", "the other file did not open at #o2");
  const h1 = await tab.history();
  check(h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1, "the file link did not make exactly one entry");
  check((await tab.eval<string>("location.hash")) === "#o2", "the top fragment is not #o2");
  const frames = (await tab.eval<[string, number, string | null][]>("window.__probe.frames")).filter((x) => x[1] >= t0);
  check(!frames.some((x) => x[0] === "src"), "the old frame's src was set");
  check(frames.some((x) => x[0] === "remove" && (x[2] ?? "").endsWith("/index.html")), "the old frame stayed");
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

async function caseDialog(pair: Pair, notes: string[]): Promise<string> {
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
    await until("the dialog entry", async () => (await topState<{ d?: boolean } | null>(tab))?.d === true && (await tab.history()).index === h0.index + 1);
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
  await until("the dialog open again by Forward", isOpen);
  check((await tab.history()).index === h0.index + 1, "Forward did not land on the dialog's entry");
  await tab.traverse(-1);
  await until("the dialog closed by Back after Forward", async () => !(await isOpen()) && (await tab.history()).index === h0.index);
  check((await frameLog(tab)).length === logged, "the page got popstate or hashchange for its dialog");
  noExceptions(tab, notes);
  await tab.close();
  return "showModal() makes one entry; Back, Esc and the page's own close() each close it and take the entry; Forward opens it again; the page gets no popstate";
}

async function caseTopReload(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  await tab.clickIn("#tab");
  await until("the tab view", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  await scrollFrame(tab, 1500);
  const a = await anchor(tab);
  // The shell writes a new position into the top entry at most once per TOP_WRITE_MS (1 s); a reload comes later.
  const t0 = Date.now();
  await until("the position written to the top entry", async () => (await topState<{ pos?: { a?: string } } | null>(tab))?.pos !== undefined, 3000);
  notes.push(`the scroll reached the top entry ${Date.now() - t0} ms after the scroll had stopped`);
  await reloadTop(tab);
  await shown(tab, /#tab2$/);
  await labReady(tab);
  await until("the view restored after the top reload", () => tab.frame<boolean>(`document.body.classList.contains("t2")`));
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
  const t = await browser.tab();
  opened.push(t);
  await t.navigate(`${pair.shell}/before.html`);
  await until("the plain page", () => t.eval<boolean>(`document.readyState === "complete"`));
  await t.eval(`history.replaceState({ n: 1 }, ""); addEventListener("pagehide", () => history.replaceState({ n: 2 }, "")); 1`);
  await t.send("Page.reload");
  await sleep(300);
  await until("the plain page again", () => t.eval<boolean>(`document.readyState === "complete"`));
  const after = await t.eval<{ n: number } | null>("history.state");
  notes.push(`Chromium: a top replaceState in pagehide ${after?.n === 2 ? "reaches" : "does not reach"} the reloaded document (state ${JSON.stringify(after)})`);
  await t.close();
  return `a reload of the top page at a pushed view restores the view and row ${a.id}; Back then closes the view (${how})`;
}

async function caseOldShell(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await tab.clickIn("#r002 input");
  await until("the write reached the socket", () => tab.eval<boolean>(`window.__probe.writes.some((w) => w.some((o) => o.path === "rows/r002" && o.data.done === true))`));
  const h0 = await tab.history();
  check((await topState(tab)) === null, "the old shell wrote a history state");
  await tab.clickIn("#tab");
  await until("the page's push", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  const h1 = await tab.history();
  check(h1.urls.length === h0.urls.length + 1, "the native push did not add an entry");
  check((await tab.eval<string>("location.hash")) === "", "the old shell's address changed");
  await tab.traverse(-1);
  await until("native popstate in the page", async () => (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === ""));
  const h2 = await tab.history();
  await tab.clickIn("#p1");
  check((await until("the photo open without nav", () => zoomOpen(tab))) === "Green photo", "the zoom did not open");
  check((await tab.history()).urls.length === h2.urls.length, "the zoom made an entry without nav");
  await tab.escape();
  await until("Esc closed the zoom", async () => (await zoomOpen(tab)) === null);
  await tab.clickIn("#dlg-open");
  await until("the dialog open", () => tab.frame<boolean>(`document.getElementById("dlg").open`));
  await tab.escape();
  await until("Esc closed the dialog", async () => !(await tab.frame<boolean>(`document.getElementById("dlg").open`)));
  await tab.escape();
  await sleep(300);
  const h3 = await tab.history();
  check(h3.index === h2.index && h3.urls.length === h2.urls.length, "dialogs, the zoom or Esc changed the history under the old shell");
  noExceptions(tab, notes);
  await tab.close();
  return "data and writes work; pushState and Back stay native (a frame entry, the shell's address unchanged); the zoom and showModal make no entry; Esc only closes";
}

async function caseOldRt(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  await tab.clickIn("#r003 input");
  await until("the write reached the socket", () => tab.eval<boolean>(`window.__probe.writes.some((w) => w.some((o) => o.path === "rows/r003"))`));
  const st = await topState<{ kartka?: number; e?: string } | null>(tab);
  check(st?.kartka === 1 && st.e === undefined, `top state with the old rt: ${JSON.stringify(st)}`);
  const h0 = await tab.history();
  await tab.clickIn("#tab");
  await until("the page's push", async () => (await tab.frame<string>("location.hash")) === "#tab2");
  check((await tab.history()).urls.length === h0.urls.length + 1, "the old rt's native push did not add a frame entry");
  check((await tab.eval<string>("location.hash")) === "", "the new shell changed its address for the old rt");
  await tab.traverse(-1);
  await until("native popstate in the page", async () => (await frameLog(tab)).some((l) => l[0] === "popstate" && l[1] === ""));
  const t0 = await tab.eval<number>("performance.now()");
  await tab.eval(`window.__probe.reload(${JSON.stringify(REV2)})`);
  await shown(tab, new RegExp(REV2), 5000);
  await labReady(tab);
  const s = await swapTimes(tab, t0, REV2);
  notes.push(`new version with the old rt: shown ${s.reveal - s.add} ms after mount (no nav.ready; the 1 s timer)`);
  check(s.reveal - s.add >= 900 && s.reveal - s.add < 2000, "the new shell did not show the old rt's frame after NAV_REVEAL_MAX_MS");
  await tab.clickIn("#p1");
  await sleep(300);
  check((await zoomOpen(tab)) === null, "the old rt opened a zoom");
  noExceptions(tab, notes);
  await tab.close();
  return "data and writes work; the old rt's pushState stays native; a new version shows after the 1 s timer";
}

/** The page targets of the browser. */
let pages: () => Promise<number> = async () => 0;

async function settledText(tab: Tab): Promise<string> {
  let last = "";
  for (let k = 0; k < 20; k++) {
    await sleep(400);
    const t = await tab.frame<string>("document.body.innerText");
    if (t === last && t !== "") return t;
    last = t;
  }
  return last;
}

async function caseFixture(id: "kauf" | "car", oldPair: Pair, newPair: Pair, notes: string[]): Promise<string> {
  const card = id === "kauf" ? KAUF : CAR;
  const out: { text: string; errors: string[] }[] = [];
  for (const pair of [oldPair, newPair]) {
    const tab = await openCard(pair, card);
    const text = await settledText(tab);
    const h0 = await tab.history();
    if (id === "kauf") {
      const box = await tab.frame<string>(`document.querySelectorAll('#list input[type=checkbox]')[2].id`);
      await tab.clickIn(`#list input[id="${box}"]`);
      await until("the tick reached the socket", () =>
        tab.eval<boolean>(`window.__probe.writes.some((w) => w.some((o) => o.path === ${JSON.stringify(`ticks/${box}`)} && o.data.done === true))`),
      );
    } else {
      await tab.clickIn(".votes button");
      await until("the vote reached the socket", () => tab.eval<boolean>(`window.__probe.writes.some((w) => w.some((o) => o.path.startsWith("answers/")))`));
      const before = await pages();
      await tab.clickIn('a[target="_blank"]');
      await until("the advert link opened a new tab", async () => (await pages()) > before);
      await closeOtherPages(tab);
      check((await tab.history()).urls.length === h0.urls.length, "the advert link made a history entry");
    }
    out.push({ text, errors: tab.errors.map((e) => `${e.kind} in ${e.where}: ${e.text}`) });
    const ex = tab.errors.filter((e) => e.kind === "exception");
    check(ex.length === 0, `${pair.label}: exceptions ${ex.map((e) => e.text).join(" | ")}`);
    await tab.close();
  }
  const [o, n] = out as [(typeof out)[0], (typeof out)[0]];
  notes.push(`${id}: ${n.text.length} characters of text; console errors old rt ${o.errors.length}, new rt ${n.errors.length}`);
  const extra = n.errors.filter((e) => !o.errors.includes(e));
  check(extra.length === 0, `errors only with the new rt: ${extra.join(" | ")}`);
  check(o.text === n.text, `the text differs between the old and the new rt (${o.text.length} vs ${n.text.length} characters)`);
  return id === "kauf"
    ? "renders the same text with the old and the new rt; a tick reaches the socket; no exception"
    : "renders the same text with the old and the new rt; a vote reaches the socket; a target=_blank advert link opens a new tab with no entry; no exception";
}

async function closeOtherPages(keep: Tab): Promise<void> {
  const { targetInfos } = await browser.send("Target.getTargets");
  for (const t of targetInfos as { type: string; targetId: string }[]) {
    if (t.type === "page" && t.targetId !== keep.targetId) await browser.send("Target.closeTarget", { targetId: t.targetId });
  }
}

async function caseSlowTop(pair: Pair, notes: string[]): Promise<string> {
  // A slow device: the shell page is still busy with the step of an Esc (its popstate comes late) when the person
  // taps the next photo. The nav.state of that step comes while the photo's push has no answer: it must not close it.
  const tab = await openCard(pair, LAB);
  await labReady(tab);
  const h0 = await tab.history();
  const f = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return { x: r.left, y: r.top }; })()`);
  const p = await tab.frame<{ x: number; y: number }>(`(() => { const r = document.getElementById("p0").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  for (let k = 0; k < 3; k++) {
    await tab.clickIn("#p1");
    await until("the photo open", () => zoomOpen(tab));
    await until("the zoom entry", async () => (await tab.history()).index === h0.index + 1);
    await tab.eval("window.__probe.slowGo = 300");
    await tab.escape();
    await sleep(60);
    await tab.click(f.x + p.x, f.y + p.y); // the shell page is busy: no eval there now
    await until("the tapped photo open with its entry", async () => (await zoomOpen(tab)) === "Red photo" && (await tab.history()).index === h0.index + 1, 3000);
    await sleep(300);
    check((await zoomOpen(tab)) === "Red photo" && (await tab.history()).index === h0.index + 1, "the tapped photo closed again");
    await tab.eval("window.__probe.slowGo = 0");
    await tab.escape();
    await until("the photo closed by Esc", async () => (await zoomOpen(tab)) === null && (await tab.history()).index === h0.index);
  }
  noExceptions(tab, notes);
  await tab.close();
  return "3 times: Esc, then a tap on another photo while the shell page is busy for 300 ms; the photo stays open and gets its entry, and Esc then closes it";
}

async function caseCarOverlay(pair: Pair, notes: string[]): Promise<string> {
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
  await until("the overlay closed by its own Esc", async () => !(await tab2.frame<boolean>(`document.querySelector(".view") !== null`)));
  await sleep(500);
  const g1 = await tab2.history();
  check(g1.index === g0.index && g1.urls.length === g0.urls.length, "Esc on the unchanged page changed the history");
  noExceptions(tab2, notes);
  await tab2.close();
  return "the edited overlay makes one entry and its close button, Back and Esc each close it and take the entry; the unchanged page's own Esc closes it with no entry";
}

async function caseNativeHash(pair: Pair, notes: string[]): Promise<string> {
  // A card that makes its views with `location.hash =` and closes them with its own history.back(). rt marks the
  // frame entry and passes back() on to the native one. A page before the card in the tab shows any exit.
  const tab = await openCard(pair, LAB, { before: true });
  await labReady(tab);
  await until("the first entry written", async () => typeof (await topState<{ e?: string } | null>(tab))?.e === "string");
  const h0 = await tab.history();
  const load0 = await tab.eval<string>("window.__probe.loadId");
  const fhash = (): Promise<string> => tab.frame<string>("location.hash");
  const onCard = async (what: string): Promise<void> => {
    check((await tab.eval<string>("location.pathname")) === `/${LAB}/${TOKEN}/`, `${what}: the top left the card`);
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
  notes.push(`#h2 and #h3 by location.hash =, then back() twice: tab index ${start} -> ${start + 2} -> ${start}; on #h2 the page read state ${JSON.stringify(seen)}, popstate ${JSON.stringify(pops)}`);

  for (let k = 1; k <= 3; k++) {
    const before = (await tab.history()).index;
    await tab.clickIn("#hash-open");
    await until(`open ${k}`, async () => (await fhash()) === "#h2");
    check((await tab.history()).index === before + 1, `open ${k} made no frame entry`);
    await until(`the top fragment follows the page (${k})`, async () => (await tab.eval<string>("location.hash")) === "#h2", 3000);
    await tab.clickIn("#hash-close");
    await until(`closed by the page's back() (${k})`, async () => (await fhash()) === "");
    await sleep(400);
    await onCard(`close ${k}`);
    const after = (await tab.history()).index;
    notes.push(`location.hash = then back(), round ${k}: tab index ${before} -> ${after}, page log ${JSON.stringify((await frameLog(tab)).slice(-2))}`);
    // Rounds 1 and 3 add an entry at the end: rt marks it, and the native back() pops it. Round 2 drops the entry
    // above and adds one (the history does not grow): no mark, the shell's base view, one entry stays (9.12).
    if (k !== 2) check(after === before, `round ${k}: the page's back() did not pop the frame entry (index ${before} -> ${after})`);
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

async function caseEscOwnOverlay(pair: Pair, notes: string[]): Promise<string> {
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

async function caseOverlayAnchor(pair: Pair, notes: string[]): Promise<string> {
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
    await until(`${what} closed`, async () => !(await tab.frame<boolean>(`document.querySelector("dialog[open]") !== null`)) && (await tab.history()).index === h0.index);
    const st = await until(`the entry under ${what} with its anchor`, async () => {
      const t = await topState<{ pos?: { y: number; a?: string } } | null>(tab);
      return t?.pos?.a !== undefined ? t.pos : null;
    }, 3000).catch(async (e: unknown) => {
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

// -------------------------------------------------------------------------------------------------------------
// Moving between cards (ARCHITECTURE 9.13, MODULES 17.3 cases 18 to 26)

/** The follow token of every card opened through A. */
const via = (root: string): string => `${A}~${root}`;
const cardSrc = (id: string): RegExp => new RegExp(`/${id}/`);
/** A frame of card `id`, on screen or not. */
const frameOf = (id: string): string => `#stage iframe[src*="/${id}/"]`;

/**
 * Opens the list A at `/<A>/<root>/` in a new tab. The fake socket is strict per card: A takes only `root`, B and C
 * only `<A>~<root>` (the address of 9.13 item 2), R refuses, S never answers, and any other token or card is refused.
 * So a wrong path in the shell fails the case.
 */
async function openDeck(pair: Pair, opts: { root?: string; before?: boolean; media?: { name: string; value: string }[] } = {}): Promise<Tab> {
  const root = opts.root ?? ROOT;
  const card = (token: string, level: CardConfig["level"] = "data"): CardConfig => ({ rev: REV1, level, docs: [], token });
  const cards: Record<string, CardConfig> = {
    [A]: card(root, root === OWNER ? "owner" : "data"),
    [B]: card(via(root)),
    [C]: card(via(root)),
    [R]: { rev: REV1, level: "data", docs: [], mode: "refuse" },
    [S]: { rev: REV1, level: "data", docs: [], mode: "silent" },
  };
  const tab = await browser.tab();
  opened.push(tab);
  if (opts.media !== undefined) await tab.emulateMedia(opts.media);
  await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: topScript({ cards, strict: true, secrets: [root] }) });
  if (opts.before === true) {
    await tab.navigate(`${pair.shell}/before.html`);
    await until("the page before the card", () => tab.eval<boolean>(`document.readyState === "complete" && location.pathname === "/before.html"`));
  }
  await tab.navigate(`${pair.shell}/${A}/${root}/`);
  await shown(tab, cardSrc(A));
  return tab;
}

/** The card boxes in #stage, in order: classes, the card of their frame, inert and aria-hidden. */
type Box = { cls: string; card: string | null; inert: boolean; hidden: string | null };
const boxes = (tab: Tab): Promise<Box[]> =>
  tab.eval(
    `[...document.querySelectorAll("#stage > .card")].map((b) => ({ cls: b.className, card: b.querySelector("iframe")?.getAttribute("src")?.split("/")[3] ?? null, inert: b.inert, hidden: b.getAttribute("aria-hidden") }))`,
  );

type Sock = { card: string; token: string; state: number; t0: number; closedAt: number | null };
const sockets = (tab: Tab, id: string): Promise<Sock[]> =>
  tab.eval(
    `window.__probe.sockets.filter((s) => s.card === ${JSON.stringify(id)}).map((s) => ({ card: s.card, token: s.token, state: s.readyState, t0: s.t0, closedAt: s.closedAt ?? null }))`,
  );

/** The bar between cards: null when hidden, else its button's text and label. */
const barOf = (tab: Tab): Promise<{ text: string; label: string | null } | null> =>
  tab.eval(
    `(() => { const b = document.getElementById("back"); const x = b?.querySelector("button"); return b && !b.hidden && x ? { text: x.textContent, label: x.getAttribute("aria-label") } : null; })()`,
  );
/** The note line: null when hidden, else its text and its button's text. */
const noteOf = (tab: Tab): Promise<{ text: string; button: string | null } | null> =>
  tab.eval(
    `(() => { const n = document.getElementById("note"); return n && !n.hidden ? { text: n.firstChild?.textContent ?? "", button: n.querySelector("button")?.textContent ?? null } : null; })()`,
  );
const statusOf = (tab: Tab): Promise<string | null> =>
  tab.eval(`(() => { const s = document.getElementById("status"); return s && !s.hidden ? s.textContent : null; })()`);
const pushes = async (tab: Tab, from = 0): Promise<HistCall[]> => (await hist(tab)).filter((h) => h[0] === "pushState").slice(from);
const topNow = (tab: Tab): Promise<number> => tab.eval<number>("performance.now()");
/** Taps a link or a button in a fixed bar of the card on screen: the page does not scroll for it. */
const tapIn = (tab: Tab, selector: string): Promise<void> => tab.clickIn(selector, true, { still: true });
const rowSeen = (tab: Tab): Promise<boolean> =>
  until("B at its row", () => tab.frame<boolean>(`window.__row.marks.some((m) => m.hit)`), BORSCHT_MS + 4000);

/**
 * No frame address, no port message to a page, no message on a port and no top entry's state holds the root token or
 * a follow token: only the top path and the socket's subprotocol list may (MODULES 17.3).
 */
async function noLeak(tab: Tab, root: string): Promise<void> {
  const leaks = await tab.eval<unknown[]>("window.__probe.leaks");
  check(leaks.length === 0, `a token in a message or an entry: ${JSON.stringify(leaks).slice(0, 400)}`);
  const srcs = await tab.eval<string[]>(`[...document.querySelectorAll("iframe")].map((f) => f.getAttribute("src") ?? "")`);
  check(srcs.every((x) => !x.includes(root) && !x.includes("~")), `a token in a frame address: ${JSON.stringify(srcs)}`);
  const states = (await hist(tab)).filter((h) => h[0].endsWith("State")).map((h) => JSON.stringify(h[4]));
  check(states.every((x) => !x.includes(root) && !x.includes("~")), "a token in a top entry's state");
  const ids = await tab.eval<string[]>(`[...document.querySelectorAll("#stage iframe")].map((f) => f.getAttribute("src").split("/")[3])`);
  for (const id of new Set(ids)) {
    const msgs = await tab.frame<string[]>("window.__portMsgs ?? []", frameOf(id));
    check(msgs.length > 0 && msgs.every((m) => !m.includes(root) && !m.includes("~")), `the port message of ${id}: ${JSON.stringify(msgs).slice(0, 300)}`);
  }
}

async function caseSwitch(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair, { before: true });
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
  check(url === `/${B}/${via(ROOT)}/#borscht`, `the switch's address: ${url}`);
  check(
    entry?.["c"] === B && entry["i"] === 0 && entry["h"] === "#borscht" && entry["b"] === "Shopping list" && /^[a-z0-9]{8}$/.test(String(entry["r"])),
    `B's first entry: ${JSON.stringify(entry)}`,
  );
  notes.push(`the switch's push: the top's userActivation.isActive = ${String(active)}`);
  const h1 = await tab.history();
  check(h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1, `history ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`);
  check((await tab.eval<string>("location.pathname + location.hash")) === `/${B}/${via(ROOT)}/#borscht`, "the top address is not B's");
  const sb = await sockets(tab, B);
  check(sb.length === 1 && sb[0]!.token === via(ROOT), `B's sockets: ${JSON.stringify(sb)}`);
  const bar = await barOf(tab);
  check(bar?.text === "‹ Shopping list" && bar.label === "Back to Shopping list", `the bar on B: ${JSON.stringify(bar)}`);
  const bx = await boxes(tab);
  check(
    bx.length === 2 && bx[0]!.card === A && bx[0]!.cls === "card away" && bx[0]!.inert && bx[0]!.hidden === "true" && bx[1]!.card === B && bx[1]!.cls === "card",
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
  check((await tab.frame<string>(`document.getElementById("word").value`)) === "beets", "the word in A's field is gone");
  const sa = await sockets(tab, A);
  check(sa.length === 1 && sa[0]!.state === 1, `A's sockets: ${JSON.stringify(sa)}`);
  const h2 = await tab.history();
  check(h2.index === h0.index && h2.urls.length === h1.urls.length, `Back: index ${h2.index}, wanted ${h0.index}`);
  check((await tab.eval<string>("location.pathname")) === `/${A}/${ROOT}/`, "the top address is not A's");
  check((await barOf(tab)) === null, "the bar stayed on A");
  const kept = await boxes(tab);
  check(kept.length === 2 && kept[1]!.card === B && kept[1]!.cls === "card away", `B is not kept: ${JSON.stringify(kept)}`);
  check((await sockets(tab, B))[0]!.state === 1, "B's socket closed while kept");
  check(!(await frameLog(tab)).some((l) => l[0] === "popstate"), "A's page got a popstate");

  // The browser's own Back, here the mouse's back button over the bar (headless has no toolbar): it must not skip A.
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(B));
  const at = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById("back").getBoundingClientRect(); return { x: r.right - 10, y: r.top + r.height / 2 }; })()`);
  await tab.click(at.x, at.y, { button: "back" });
  await sleep(1500);
  const h3 = await tab.history();
  notes.push(`the mouse's back button on B: tab index ${h1.index} -> ${h3.index} (A is ${h0.index}, the page before it ${h0.index - 1})`);
  check(h3.index === h0.index, `the mouse's back button did not land on A's entry (index ${h3.index})`);
  await shown(tab, cardSrc(A));
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return `a tap on kartka:B#borscht makes one entry with B's follow path; Back shows A's same frame at scrollY ${yA} with the typed word, no new socket, ${showA[1] - pop[1]} ms after the popstate; B stays kept with its socket`;
}

async function caseForwardBar(pair: Pair, notes: string[]): Promise<string> {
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
  check((await barOf(tab))?.text === "‹ Shopping list", "no bar on B after Forward");

  // Two views of B, a tap each; then the bar's button goes back past both, to A.
  for (const k of [1, 2]) {
    await tapIn(tab, "#view");
    await until(`B's view ${k}`, async () => (await tab.frame<string>("location.hash")) === `#v${k}` && (await tab.history()).index === hA + 1 + k, 3000);
    await sleep(250);
  }
  check((await barOf(tab))?.text === "‹ Shopping list", "the bar went at B's views");
  const g0 = (await hist(tab)).filter((x) => x[0] === "go").length;
  const bb = await tab.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector("#back button").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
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

type RowRecord = { at: number | null; marks: { t: number; hit: boolean; outline: string; mid: number; anims: number; reduce: boolean }[] };

async function caseRow(pair: Pair, notes: string[]): Promise<string> {
  const said: string[] = [];
  for (const reduce of [false, true]) {
    const tab = await openDeck(pair, reduce ? { media: [{ name: "prefers-reduced-motion", value: "reduce" }] } : {});
    await tapIn(tab, "#to-b");
    await shown(tab, cardSrc(B));
    await until("the row marked and unmarked", () => tab.frame<boolean>(`window.__row.marks.length >= 2`), BORSCHT_MS + NAV_HIT_MS + 5000);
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

async function caseReloadOnB(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  await scrollFrame(tab, 1500);
  const a = await anchor(tab);
  await tapIn(tab, "#to-b");
  await shown(tab, cardSrc(B));
  await rowSeen(tab);
  await until("B's position in its entry", async () => {
    const st = await topState<{ c?: string; pos?: unknown; b?: string; e?: string } | null>(tab);
    return st?.c === B && st.pos !== undefined && st.e !== undefined && st.b === "Shopping list";
  }, 5000);
  await reloadTop(tab);
  await shown(tab, cardSrc(B));
  check((await barOf(tab))?.text === "‹ Shopping list", "no bar on B after the top reload");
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
  check(sa.length === 1 && sa[0]!.token === ROOT && sa[0]!.state === 1, `A's sockets: ${JSON.stringify(sa)}`);
  check((await tab.eval<string>("location.pathname")) === `/${A}/${ROOT}/`, "the top address is not A's");
  check((await barOf(tab)) === null, "the bar stayed on A");
  let fwd = "";
  if (load2 === load1) {
    const bx = await boxes(tab);
    check(bx.length === 2 && bx[0]!.card === B && bx[0]!.cls === "card away", `B is not kept after the rebuild: ${JSON.stringify(bx)}`);
    const markB = await tab.frame<string>("window.__frameId", frameOf(B));
    await tab.eval("history.forward(), 1");
    await shown(tab, cardSrc(B));
    check((await tab.frame<string>("window.__frameId")) === markB, "Forward gave B a new frame");
    fwd = "; Forward shows the kept B";
  }
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return `after a top reload on B the bar shows; Back rebuilds A from its entry at row ${a.id} (${how})${fwd}`;
}

async function caseRefused(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  const markA = await tab.frame<string>("window.__frameId");
  const h0 = await tab.history();
  const p0 = (await pushes(tab)).length;
  const same = async (what: string): Promise<void> => {
    const h = await tab.history();
    check(h.index === h0.index && h.urls.length === h0.urls.length, `${what}: history ${h0.index}/${h0.urls.length} -> ${h.index}/${h.urls.length}`);
    check((await pushes(tab)).length === p0, `${what}: a push`);
    check((await tab.frame<string>("window.__frameId")) === markA, `${what}: A is not on screen in its frame`);
    check((await tab.eval<string>("location.pathname")) === `/${A}/${ROOT}/`, `${what}: the top left A`);
    check((await statusOf(tab)) === null, `${what}: the status line shows ${await statusOf(tab)}`);
  };

  /** The frame on screen's place in the top document: the note lies over it and must not move or resize it. */
  const rect = (): Promise<string> =>
    tab.eval<string>(`(() => { const r = document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect(); return [r.top, r.left, r.width, r.height].map(Math.round).join(","); })()`);
  const r0 = await rect();
  const t0 = Date.now();
  await tapIn(tab, "#to-r");
  const n1 = await until("the note", () => noteOf(tab), 3000);
  check(n1.text === "This card is not open to you." && n1.button === null, `the note: ${JSON.stringify(n1)}`);
  const r1 = await rect();
  check(r1 === r0, `the note moved A's frame: ${r0} -> ${r1}`);
  const over = await tab.eval<{ top: number; bottom: number; frameTop: number }>(
    `(() => { const n = document.getElementById("note").getBoundingClientRect(); return { top: Math.round(n.top), bottom: Math.round(n.bottom), frameTop: Math.round(document.querySelector(${JSON.stringify(SCREEN)}).getBoundingClientRect().top) }; })()`,
  );
  check(over.top === over.frameTop && over.bottom > over.top, `the note is not over the top of the frame: ${JSON.stringify(over)}`);
  notes.push(`the note lies over the frame (${over.bottom - over.top} px high); the frame stays at ${r0}`);
  await until("R's box gone", async () => (await boxes(tab)).length === 1, 2000);
  await same("the refusal");
  check((await sockets(tab, R)).every((s) => s.state === 3), "R's socket stays open");
  await until("the note gone", async () => (await noteOf(tab)) === null, 6000);
  const gone = Date.now() - t0;
  notes.push(`refused: the note "${n1.text}" for about ${gone} ms after the tap`);

  const t1 = Date.now();
  await tapIn(tab, "#to-s");
  const op = await until("Opening…", async () => ((await noteOf(tab))?.text === "Opening…" ? Date.now() - t1 : null), 3000);
  const bx = await boxes(tab);
  check(bx.length === 2 && bx[1]!.cls === "card wait" && bx[1]!.inert && bx[1]!.hidden === "true", `boxes while S waits: ${JSON.stringify(bx)}`);
  const n2 = await until("the note for S", async () => {
    const n = await noteOf(tab);
    return n !== null && n.text !== "Opening…" ? n : null;
  }, NAV_GO_MAX_MS + 3000);
  const after = Date.now() - t1;
  check(n2.text === "Cannot open the card. Try again." && n2.button === null, `the note for S: ${JSON.stringify(n2)}`);
  check(after >= NAV_GO_MAX_MS - 200 && after <= NAV_GO_MAX_MS + 1500, `the note for S came ${after} ms after the tap`);
  check((await boxes(tab)).length === 1, "S's box stayed");
  check((await sockets(tab, S)).every((s) => s.state === 3), "S's socket stays open");
  await same("the silent card");
  notes.push(`silent: "Opening…" ${op} ms after the tap, "${n2.text}" ${after} ms after it`);
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  await tab.close();

  const tab2 = await openDeck(pair, { root: OWNER });
  const g0 = await tab2.history();
  await tapIn(tab2, "#to-r");
  const n3 = await until("the owner's note", () => noteOf(tab2), 3000);
  check(n3.text === "This card is not open through links." && n3.button === "Open as member", `the owner's note: ${JSON.stringify(n3)}`);
  await sleep(1000);
  const g1 = await tab2.history();
  check(g1.index === g0.index && g1.urls.length === g0.urls.length, "the owner's refusal changed the history");
  check((await tab2.eval<string>("location.pathname")) === `/${A}/${OWNER}/`, "the owner's refusal navigated");
  await noLeak(tab2, OWNER);
  noExceptions(tab2, notes);
  return `a refusing card: "${n1.text}" and nothing else changes; a silent card: "Opening…", then "${n2.text}" at ${after} ms, no push; with an owner root: "${n3.text}" with "${n3.button}" (not clicked)`;
}

async function caseChain(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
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
  check(made.length === 1 && made[0]![3] === `/${C}/${via(ROOT)}/`, `the push to C: ${JSON.stringify(made.map((x) => x[3]))}`);
  const sc = await sockets(tab, C);
  check(sc.length === 1 && sc[0]!.token === via(ROOT), `C's sockets: ${JSON.stringify(sc)}`);
  const sa = await sockets(tab, A);
  check(sa.length === 1 && sa[0]!.state === 3, `A did not stop when C showed: ${JSON.stringify(sa)}`);
  const bx = await boxes(tab);
  check(bx.length === 2 && bx[0]!.card === B && bx[0]!.cls === "card away" && bx[1]!.card === C, `boxes with C on screen: ${JSON.stringify(bx)}`);
  check((await barOf(tab))?.text === "‹ Recipes", "the bar on C does not name B");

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
  check((await barOf(tab))?.text === "‹ Shopping list", "the bar on B does not name A");

  // Back to A: not kept, so it comes back from its entry.
  await tab.eval("history.back(), 1");
  await shown(tab, cardSrc(A));
  await samePlace(tab, a, "Back to the stopped A");
  check((await tab.frame<string>("window.__frameId")) !== markA, "A was not rebuilt");
  const sa2 = await sockets(tab, A);
  check(sa2.length === 2 && sa2[1]!.token === ROOT && sa2[1]!.state === 1, `A's sockets: ${JSON.stringify(sa2)}`);
  check((await tab.history()).index === hA, "Back twice did not land on A's entry");
  const bx2 = await boxes(tab);
  check(bx2.length === 2 && bx2[0]!.card === B && bx2[0]!.cls === "card away" && bx2[1]!.card === A, `boxes after the rebuild: ${JSON.stringify(bx2)}`);
  check((await sockets(tab, C)).every((s) => s.state === 3), "C did not stop");

  // From B, its link back to A opens A's own address: a new run of A.
  await tab.eval("history.forward(), 1");
  await shown(tab, cardSrc(B));
  check((await tab.frame<string>("window.__frameId")) === markB, "Forward gave B a new frame");
  await sleep(NAV_GAP_MS + 100);
  const p1 = (await pushes(tab)).length;
  await tapIn(tab, "#to-a");
  await shown(tab, cardSrc(A));
  const back = await pushes(tab, p1);
  check(back.length === 1 && back[0]![3] === `/${A}/${ROOT}/#a030`, `the push to A: ${JSON.stringify(back.map((x) => x[3]))}`);
  const runs = (await hist(tab)).filter((x) => x[4]?.["c"] === A).map((x) => x[4]!["r"]);
  check(new Set(runs).size >= 2, `A's runs: ${JSON.stringify([...new Set(runs)])}`);
  const sa3 = await sockets(tab, A);
  check(sa3.length === 3 && sa3[2]!.token === ROOT, `A's sockets: ${JSON.stringify(sa3)}`);
  const hits = await until("A's row a030 marked and unmarked", async () => {
    const h = await tab.frame<{ t: number; id: string; hit: boolean; mid: number }[]>("window.__hits");
    return h.length >= 2 ? h : null;
  }, NAV_HIT_MS + 3000);
  check(hits[0]!.id === "a030" && hits[0]!.hit && !hits[1]!.hit && Math.abs(hits[0]!.mid) <= 25, `A's row marks: ${JSON.stringify(hits)}`);
  // When the person sees the mark: the box's reveal against the mark, on the top's clock.
  const origin = (await tab.frame<number>("performance.timeOrigin")) - (await tab.eval<number>("performance.timeOrigin"));
  const reveal = (await tab.eval<[string, number, ...unknown[]][]>("window.__probe.frames")).filter((x) => x[0] === "box" && x[2] === "card wait" && x[3] === "card").at(-1)![1];
  notes.push(`A's new run at row a030: marked ${Math.round(hits[0]!.t + origin - reveal)} ms after its box showed, for ${hits[1]!.t - hits[0]!.t} ms`);
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return "A -> B -> C: C's socket has <A>~<root>, A stops when C shows (2 cards kept); Back shows B at once in its frame; Back again rebuilds A at its row; B's link to A opens /<A>/<root>/#a030 as a new run at that row";
}

/** Navigation inside the card still works: a view by pushState makes one entry, and Back gives the page popstate. */
async function inCard(tab: Tab, what: string): Promise<void> {
  const h0 = await tab.history();
  const n0 = (await frameLog(tab)).length;
  await tapIn(tab, "#view");
  await until(`${what}: the page's view`, async () => /^#v[0-9]$/.test(await tab.frame<string>("location.hash")) && (await tab.history()).index === h0.index + 1, 3000);
  await tab.traverse(-1);
  await until(`${what}: popstate in the page`, async () => (await frameLog(tab)).slice(n0).some((l) => l[0] === "popstate" && l[1] === ""));
}

async function caseDeckSkew(onv: Pair, nov: Pair, oonv: Pair, nn: Pair, notes: string[]): Promise<string> {
  // The old shell.js of e5bf50c with the new rt: no `go`, so rt takes no kartka: link, and prevents the native one.
  {
    const tab = await openDeck(onv);
    const markA = await tab.frame<string>("window.__frameId");
    const h0 = await tab.history();
    const t0 = await topNow(tab);
    const pages0 = await pages();
    await tapIn(tab, "#to-b");
    await sleep(1500);
    const h1 = await tab.history();
    check(h1.index === h0.index && h1.urls.length === h0.urls.length, `${onv.label}: the tap changed the history`);
    check((await pages()) === pages0, `${onv.label}: the tap opened a target`);
    check((await sockets(tab, B)).length === 0, `${onv.label}: the tap opened a socket for B`);
    check(!(await tab.eval<[string, number][]>("window.__probe.frames")).some((x) => x[0] === "add" && x[1] >= t0), `${onv.label}: the tap added a frame`);
    check((await tab.frame<string>("window.__frameId")) === markA && (await tab.frame<string>("location.href")).includes(`/${A}/`), `${onv.label}: A's frame changed`);
    await inCard(tab, onv.label);
    check(tab.errors.filter((e) => e.kind === "console").length === 0, `${onv.label}: console errors ${JSON.stringify(tab.errors)}`);
    notes.push(`${onv.label}: a tap on kartka:B changes nothing; browser messages: ${JSON.stringify(tab.logs.map((l) => `${l.where}: ${l.text}`)).slice(0, 300)}`);
    noExceptions(tab, notes);
    await tab.close();
  }

  // The old rt of e5bf50c leaves the click native: the frame loads the kartka: address, the shell's frame-src blocks
  // it, and the frame shows an error page in a new entry. The new shell must do no worse than the deployed one (old
  // shell, old rt): the same outcome, and Back brings the card back.
  const seen: string[] = [];
  for (const pair of [oonv, nov]) {
    const tab = await openDeck(pair);
    const h0 = await tab.history();
    await tapIn(tab, "#to-b");
    await sleep(1500);
    const h1 = await tab.history();
    const at = await tab.frame<string>("location.href", "#stage iframe").catch((e: unknown) => `(${String(e)})`);
    check((await sockets(tab, B)).length === 0, `${pair.label}: the tap opened a socket for B`);
    const outcome = `${h1.urls.length - h0.urls.length} new entry, the frame at ${at.startsWith("chrome-error:") ? "an error page" : at.replace(/^https?:\/\/[^/]+/, "")}`;
    seen.push(outcome);
    if (h1.index > h0.index) {
      await tab.traverse(-1);
      await shown(tab, cardSrc(A));
    }
    check((await tab.history()).index === h0.index, `${pair.label}: Back did not return to the card's entry`);
    await inCard(tab, `${pair.label}, after Back`);
    notes.push(`${pair.label}: a tap on kartka:B gives ${outcome}; Back brings the card back. Browser messages: ${JSON.stringify(tab.logs.map((l) => l.text.split("\n")[0])).slice(0, 300)}`);
    noExceptions(tab, notes);
    await tab.close();
  }
  check(seen[0] === seen[1], `the new shell with the old rt does not do as the deployed build: ${JSON.stringify(seen)}`);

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
  check((await tab.eval<string>("location.pathname + location.hash")) === `/${B}/${via(ROOT)}/`, "target=_blank did not open B in place");
  notes.push(`new shell and rt, the native clicks: browser messages ${JSON.stringify(tab.logs.map((l) => `${l.where}: ${l.text}`)).slice(0, 400)}`);
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  return `old shell.js of e5bf50c with the new rt: a tap on kartka:B changes nothing; the old rt (deployed, and with the new shell): ${seen[1]}, as before, and Back restores the card; navigation inside the card works in each; Alt, Ctrl, Cmd, Shift and middle clicks open nothing; target=_blank opens B in place`;
}

async function caseDeckGate(pair: Pair, notes: string[]): Promise<string> {
  const tab = await openDeck(pair);
  check(!(await tab.eval<boolean>("navigator.userActivation.hasBeenActive")), "the tab had an activation before the case");
  const h0 = await tab.history();
  // 1. Script clicks: a.click() and dispatchEvent, five each, with no tap.
  await tab.frame(
    `(() => { for (let k = 0; k < 5; k++) { document.getElementById("to-b").click(); document.getElementById("to-c").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); } return 1; })()`,
  );
  await sleep(1500);
  check((await sockets(tab, B)).length === 0 && (await sockets(tab, C)).length === 0, "a script click opened a card");
  check((await tab.history()).urls.length === h0.urls.length, "a script click made an entry");
  check((await tab.frame<string>("location.href")).includes(`/${A}/`) && (await tab.frame<string>("location.hash")) === "", "a script click moved A's frame");

  // 2. The page posts nav.go on its port itself, five times in 1 s, with no tap.
  await tab.frame(
    `(async () => { for (let k = 0; k < 5; k++) { window.__port.postMessage({ jsonrpc: "2.0", id: 9000 + k, method: "nav.go", params: { id: ${JSON.stringify(B)} } }); await new Promise((r) => setTimeout(r, 200)); } return 1; })()`,
  );
  await sleep(1500);
  const posted = (await sockets(tab, B)).length;
  notes.push(`5 nav.go posted by A's page in 1 s with no tap in the tab: ${posted} switch(es) (no fallback, DECISIONS 113)`);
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
  await tab.frame(`(setTimeout(() => window.__port.postMessage({ jsonrpc: "2.0", id: 9100, method: "nav.go", params: { id: ${JSON.stringify(B)} } }), 1200), 1)`);
  await sleep(1150);
  const active = await tab.eval<boolean>("navigator.userActivation.isActive");
  await sleep(1500);
  const chained = (await sockets(tab, B)).length > b0;
  notes.push(`C posted nav.go 1.2 s after it showed, with no new tap: ${chained ? "it switched to B" : "no switch"} (the top's isActive just before: ${active})`);
  if (chained) await shown(tab, cardSrc(B));
  await noLeak(tab, ROOT);
  noExceptions(tab, notes);
  await tab.close();

  // 5. In a new tab with no tap at all, a posted nav.go opens nothing (DECISIONS 113). Then a tap switches to B, and the
  // mouse's back button over the bar returns to A (ARCHITECTURE 9.13 item 8). Chromium's toolbar Back skips an entry
  // that got no activation while it was current; A got the tap, so it must not be skipped. The button's press is
  // itself an activation of the top document, so this shows only what that button does (headless has no toolbar).
  const t2 = await openDeck(pair, { before: true });
  check(!(await t2.eval<boolean>("navigator.userActivation.hasBeenActive")), "the new tab had an activation before step 5");
  const g0 = await t2.history();
  await t2.frame(`(window.__port.postMessage({ jsonrpc: "2.0", id: 9200, method: "nav.go", params: { id: ${JSON.stringify(B)} } }), 1)`);
  await sleep(1500);
  check((await sockets(t2, B)).length === 0, "a nav.go with no tap in the new tab opened B");
  check((await t2.history()).urls.length === g0.urls.length, "a nav.go with no tap in the new tab made an entry");
  await tapIn(t2, "#to-b");
  await shown(t2, cardSrc(B));
  const at = await t2.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById("back").getBoundingClientRect(); return { x: r.right - 10, y: r.top + r.height / 2 }; })()`);
  await t2.click(at.x, at.y, { button: "back" });
  await sleep(1500);
  const g1 = await t2.history();
  const skipped = g1.index < g0.index;
  notes.push(`a tapped switch, then the mouse's back button on B: tab index ${g0.index + 1} -> ${g1.index} (A is ${g0.index}, the page before it ${g0.index - 1}): ${skipped ? "it skipped A" : "it stopped at A"}; the toolbar's Back is to verify by hand`);
  check(g1.index === g0.index, `the mouse's back button after a tapped switch went to index ${g1.index}, not A's ${g0.index}`);
  return `script clicks open nothing; 5 posted nav.go with no tap give no switch; two taps 200 ms apart give one; C's own nav.go 1.2 s after it showed: ${chained ? "switched (within the tap's activation, the documented limit)" : "no switch"}; a new tab with no tap: a posted nav.go opens nothing; the mouse's back button after a tapped switch stops at A`;
}

/**
 * A tap on a kartka: link that the page's own handler keeps from rt's listener on window: one that stops the
 * propagation on the link, one whose parent sets `cancelBubble`, and one in an open shadow root (9.13 item 1). Each
 * opens B in place with one entry; A's frame never becomes an error page. A link whose `onclick` returns false opens
 * B too: rt cancels natively first, so it cannot see that cancel (the documented limit).
 */
async function caseStopped(pair: Pair, notes: string[]): Promise<string> {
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
    check(h1.index === h0.index + 1 && h1.urls.length === h0.urls.length + 1, `${sel}: history ${h0.index}/${h0.urls.length} -> ${h1.index}/${h1.urls.length}`);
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

// -------------------------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const chrome = process.env["KARTKA_CHROME"];
  const dir = process.env["KARTKA_PROBE_DIR"];
  if (!chrome || !dir) {
    console.error("nav-probe: set KARTKA_CHROME (a Chromium binary) and KARTKA_PROBE_DIR (a scratch directory for the profile)");
    return 2;
  }
  const oldRoot = process.env["KARTKA_OLD_BUILD"];
  const oldNavRoot = process.env["KARTKA_OLD_NAV_BUILD"];
  const fxDir = process.env["KARTKA_FIXTURES"];
  const NEW = await loadBuild("new", REPO);
  const OLD = oldRoot ? await loadBuild("old", oldRoot) : null;
  const OLD_NAV = oldNavRoot ? await loadBuild("old-nav", oldNavRoot) : null;
  const shellJs = async (b: Build): Promise<number> => (await readFile(join(b.staticDir, "shell.js"))).length;
  console.log(`new build: rt.js ${NEW.rt.length} B, shell.js ${await shellJs(NEW)} B`);
  if (OLD) console.log(`old build (${oldRoot}): rt.js ${OLD.rt.length} B, shell.js ${await shellJs(OLD)} B`);
  if (OLD_NAV) console.log(`old nav build (${oldNavRoot}): rt.js ${OLD_NAV.rt.length} B, shell.js ${await shellJs(OLD_NAV)} B`);

  if (fxDir) {
    const kauf = await readFile(join(fxDir, "kauf-v3.html"), "utf8");
    const car = await readFile(join(fxDir, "car-v11.html"), "utf8");
    const items = JSON.parse(/<script type="application\/json" id="items">([\s\S]*?)<\/script>/.exec(kauf)![1]!) as { id: string }[];
    const cars = JSON.parse(/<script type="application\/json" id="cars">([\s\S]*?)<\/script>/.exec(car)![1]!) as { id: string }[];
    const photo = async (path: string): Promise<Buffer | null> => {
      const m = /^ph\/([a-z0-9]+)\.webp$/.exec(path);
      return m === null ? null : readFile(join(fxDir, "car-ph", `${m[1]}.webp`)).catch(() => null);
    };
    fixtures.set(KAUF, {
      rev: REV1,
      level: "data",
      docs: items.slice(0, 2).map((it) => ({ path: `ticks/${it.id}`, data: { done: true } })),
      page: (_rev, file) => (file === "index.html" ? kauf : null),
      file: async () => null,
    });
    const carDocs = [{ path: `answers/${cars[0]!.id}_s`, data: { car: cars[0]!.id, role: "s", vote: "yes", note: "Looks good" } }];
    fixtures.set(CAR, { rev: REV1, level: "data", docs: carDocs, page: (_r, f) => (f === "index.html" ? car : null), file: photo });
    const edited = carNavEdit(car);
    fixtures.set(CARNAV, { rev: REV1, level: "data", docs: carDocs, page: (_r, f) => (f === "index.html" ? edited : null), file: photo });
  }

  browser = await Browser.launch(chrome, dir);
  const pairs: Pair[] = [];
  try {
    const v = await browser.send("Browser.getVersion");
    console.log(`browser: ${String(v["product"])}`);
    await browser.send("Target.setDiscoverTargets", { discover: true });
    pages = async () => ((await browser.send("Target.getTargets"))["targetInfos"] as { type: string }[]).filter((t) => t.type === "page").length;

    const nn = await startPair(NEW, NEW);
    pairs.push(nn);
    const noOld = OLD ? null : "needs KARTKA_OLD_BUILD";
    const noFx = fxDir ? null : "needs KARTKA_FIXTURES";
    const on = OLD ? await startPair(OLD, NEW) : null;
    const no = OLD ? await startPair(NEW, OLD) : null;
    const oo = OLD ? await startPair(OLD, OLD) : null;
    for (const p of [on, no, oo]) if (p) pairs.push(p);
    // Moving between cards (case 24): the build of e5bf50c, navigation inside a card with no nav.go.
    const onv = OLD_NAV ? await startPair(OLD_NAV, NEW) : null;
    const nov = OLD_NAV ? await startPair(NEW, OLD_NAV) : null;
    const oonv = OLD_NAV ? await startPair(OLD_NAV, OLD_NAV) : null;
    for (const p of [onv, nov, oonv]) if (p) pairs.push(p);

    await run("1 photo: open, Back, Esc, history.back(), new version", (n) => casePhoto(nn, n));
    await run("2 pushState and popstate, a #link, Esc in the shell page", (n) => casePushPop(nn, n));
    await run("3 clamp: history.back() never leaves the card", (n) => caseClamp(nn, n));
    await run("4 gate: a burst without activation becomes replaces", (n) => caseGate(nn, n));
    await run("5 restore: new version, reconnect, top reload", (n) => caseRestore(nn, n));
    await run("6 another file of the card, and Back", (n) => caseOtherFile(nn, n));
    await run("7 page dialog: showModal, Back, Esc, close()", (n) => caseDialog(nn, n));
    await run("8 top reload at a pushed view, then Back", (n) => caseTopReload(nn, n));
    await run("9 skew: old shell.js with the new rt", (n) => caseOldShell(on!, n), noOld);
    await run("10 skew: new shell with the old rt", (n) => caseOldRt(no!, n), noOld);
    await run("11 fixture kauf-v3: old rt against new rt", (n) => caseFixture("kauf", oo!, nn, n), noOld ?? noFx);
    await run("12 fixture car-v11: old rt against new rt", (n) => caseFixture("car", oo!, nn, n), noOld ?? noFx);
    await run("13 car-v11 overlay: the owner's edit and the page as it is", (n) => caseCarOverlay(nn, n), noFx);
    await run("14 slow shell page: a tap while the shell still waits for a popstate", (n) => caseSlowTop(nn, n));
    await run("15 native entries: location.hash = then the page's back()", (n) => caseNativeHash(nn, n));
    await run("16 Esc at a #link's entry with the page's own overlay", (n) => caseEscOwnOverlay(nn, n));
    await run("17 the entry under an overlay keeps its anchor", (n) => caseOverlayAnchor(nn, n));
    await run("18 between cards: a tap opens B in place, Back shows A as it was", (n) => caseSwitch(nn, n));
    await run("19 between cards: Forward, and the bar past two views", (n) => caseForwardBar(nn, n));
    await run("20 between cards: the row, with and without reduced motion", (n) => caseRow(nn, n));
    await run("21 between cards: a top reload on B, then Back", (n) => caseReloadOnB(nn, n));
    await run("22 between cards: a refusing card, a silent card, an owner root", (n) => caseRefused(nn, n));
    await run("23 between cards: A, B, C, Back, Back, and B's link to A", (n) => caseChain(nn, n));
    await run("24 between cards: version skew and the native clicks", (n) => caseDeckSkew(onv!, nov!, oonv!, nn, n), OLD_NAV ? null : "needs KARTKA_OLD_NAV_BUILD");
    await run("25 between cards: the gate", (n) => caseDeckGate(nn, n));
    await run("26 between cards: a kartka: tap that the page keeps from rt's listener", (n) => caseStopped(nn, n));
  } finally {
    await browser.close();
    for (const p of pairs) await p.close();
  }
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  console.log(`nav-probe: ${pass} passed, ${fail} failed, ${skip} skipped`);
  return fail > 0 ? 1 : 0;
}

process.exitCode = await main().catch((e: unknown) => {
  console.error(e);
  return 1;
});
