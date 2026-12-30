// The navigation browser probe (ARCHITECTURE 9.12, docs/DEV.md 2). happy-dom has no real history, no
// top layer, no layout and no cross-origin frames, so this drives a real Chromium through the DevTools protocol. It is
// not part of `pnpm test`.
//
//   pnpm probe --chrome <Chrome for Testing> [--fixtures <dir>] [--cases 1,5] [--dir <dir>]
//   (or: pnpm build, then KARTKA_CHROME=<binary> KARTKA_PROBE_DIR=<dir> node apps/shell/test/browser/nav-probe.ts)
//
// - The shell comes from the real Worker (apps/core), in local workerd through Miniflare (servers/worker.ts): the
//   example config, a run's own secrets, no Cloudflare account, no network. Its owner routes (/open/<id>: the page,
//   the token request, the share panel's links API) answer the browser themselves.
// - The browser is on the deployed origins over TLS (https://<domain>, https://u.<domain>): each pair of builds has
//   its own browser context, whose requests go through the pair's edge (servers/edge.ts), the stand-in for
//   Cloudflare's: Access's assertion for the owner, a log of the requests the cases look at, a slow locale file. The
//   probe's certificate (servers/tls.ts) is the only one the browser accepts.
// - Still stand-ins: the cards' socket (a fake one that the probe puts into the shell page before it runs,
//   fixtures.ts) and the content host (the probe's card pages with a build's rt inlined, servers/content.ts).
// - The browser starts only through cdp.ts Browser.launch: headless, a fresh profile under KARTKA_PROBE_DIR, the mock
//   keychain and the basic password store, and every host name but localhost and 127.0.0.1 resolving to nothing. The
//   probe stops only that browser and removes the profile.
// - Version skew: the release tags that open tabs may still hold (servers/builds.ts), each built once into
//   KARTKA_PROBE_BUILDS (default <KARTKA_PROBE_DIR>/builds) and reused; KARTKA_PROBE_TAGS names the tags instead. Their
//   bridge messages are recorded apart (record/<case>@<tag>....txt), so the cases' own files do not change with them.
// - KARTKA_FIXTURES: a directory with kauf-v3.html, car-v11.html and car-ph/<id>.webp (real card pages; not
//   committed). Without it those cases are skipped, and the probe says so.
// - NAV_CASES: a comma-separated list of case numbers (for example "1,5") runs only those; NAV_REPEAT=n runs each n
//   times.
// - KARTKA_SHOTS: a directory for the screenshots of the chrome and the share panel.
// - KARTKA_PROBE_TOKEN: the token in a person's address instead of the link-shaped one. A follow token
//   (zzz000000001~Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA) opens every card at /<B>/<A>~<root>/.
// - The bridge recordings (record/recorder.ts): each case's messages between the shell and rt, compared with
//   record/<case>.txt.
// It prints one line for each case and exits with 1 if a case failed. On a failure it also prints what each open tab
// recorded: the top history calls, the frames, the tab's history and the page's popstate and hashchange log.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Browser } from "./cdp.ts";
import { caseCopy, caseSecondLink, caseShareCall } from "./cases/address.ts";
import { caseCanvas, caseColdOpen, caseGone, caseLocale, caseMotion, caseToast, caseBackPill } from "./cases/chrome.ts";
import {
  caseChain,
  caseDeckGate,
  caseFirstTap,
  caseForwardBar,
  caseRefused,
  caseReloadOnB,
  caseRow,
  caseStopped,
  caseSwitch,
} from "./cases/deck.ts";
import {
  caseCarOverlay,
  caseClamp,
  caseDialog,
  caseEscOwnOverlay,
  caseGate,
  caseNativeHash,
  caseOtherFile,
  caseOverlayAnchor,
  casePhoto,
  casePushPop,
  caseRestore,
  caseSlowTop,
  caseTopReload,
} from "./cases/frame.ts";
import { caseLinksRequest, caseOwnerAddress } from "./cases/owner.ts";
import { caseOutside, caseStorage, caseStorageKept, caseStorageOpen } from "./cases/page.ts";
import { casePanel, caseShare } from "./cases/share.ts";
import { caseDeckSkew, caseFixture, caseOldRt, caseOldShell } from "./cases/skew.ts";
import { carNavEdit } from "./fixtures.ts";
import { REPO } from "./harness/imports.ts";
import { CAR, CARNAV, fixtures, KAUF, OWNER, OWNER_EMAIL, REV1, SEED, seeder, TOKEN } from "./harness/probe.ts";
import { results, run, useBrowser } from "./harness/run.ts";
import { Access } from "./servers/access.ts";
import { loadBuild, releaseBuilds, type Build } from "./servers/builds.ts";
import { CERT_HOSTS } from "./servers/edge.ts";
import { startPair, type Pair } from "./servers/pair.ts";
import { makeCert } from "./servers/tls.ts";
import { LocalWorker } from "./servers/worker.ts";

async function main(): Promise<number> {
  const chrome = process.env["KARTKA_CHROME"];
  const dir = process.env["KARTKA_PROBE_DIR"];
  if (!chrome || !dir) {
    console.error(
      "nav-probe: set KARTKA_CHROME (a Chromium binary) and KARTKA_PROBE_DIR (a scratch directory for the profile)",
    );
    return 2;
  }
  for (const gone of ["KARTKA_OLD_BUILD", "KARTKA_OLD_NAV_BUILD"]) {
    if (process.env[gone]) {
      console.error(
        `nav-probe: ${gone} is gone: the skew builds come from the release tags (servers/builds.ts, KARTKA_PROBE_BUILDS)`,
      );
      return 2;
    }
  }
  const work = await mkdtemp(join(dir, "run-"));
  const fxDir = process.env["KARTKA_FIXTURES"];
  const NEW = await loadBuild("new", REPO);
  const OLDS = await releaseBuilds(process.env["KARTKA_PROBE_BUILDS"] ?? join(dir, "builds"), work);
  const shellJs = async (b: Build): Promise<number> => (await readFile(join(b.staticDir, "shell.js"))).length;
  for (const b of [NEW, ...OLDS])
    console.log(`${b.name} build: rt.js ${b.rt.length} B, shell.js ${await shellJs(b)} B`);

  if (fxDir) {
    const kauf = await readFile(join(fxDir, "kauf-v3.html"), "utf8");
    const car = await readFile(join(fxDir, "car-v11.html"), "utf8");
    const items = JSON.parse(/<script type="application\/json" id="items">([\s\S]*?)<\/script>/.exec(kauf)![1]!) as {
      id: string;
    }[];
    const cars = JSON.parse(/<script type="application\/json" id="cars">([\s\S]*?)<\/script>/.exec(car)![1]!) as {
      id: string;
    }[];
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
    const carDocs = [
      { path: `answers/${cars[0]!.id}_s`, data: { car: cars[0]!.id, role: "s", vote: "yes", note: "Looks good" } },
    ];
    fixtures.set(CAR, {
      rev: REV1,
      level: "data",
      docs: carDocs,
      page: (_r, f) => (f === "index.html" ? car : null),
      file: photo,
    });
    const edited = carNavEdit(car);
    fixtures.set(CARNAV, {
      rev: REV1,
      level: "data",
      docs: carDocs,
      page: (_r, f) => (f === "index.html" ? edited : null),
      file: photo,
    });
  }

  const cert = await makeCert(work, CERT_HOSTS);
  const access = new Access();
  const browser = await Browser.launch(chrome, dir, cert.spki);
  useBrowser(browser);
  const workers = new Map<string, LocalWorker>();
  const pairs: Pair[] = [];
  try {
    const v = await browser.send("Browser.getVersion");
    console.log(`browser: ${String(v["product"])}`);
    await browser.send("Target.setDiscoverTargets", { discover: true });
    /** The pair of `shell`'s shell (on that build's Worker) and `rt`'s rt. */
    const pair = async (shell: Build, rt: Build): Promise<Pair> => {
      let worker = workers.get(shell.name);
      if (worker === undefined) {
        worker = await LocalWorker.start(shell.staticDir, access, seeder(SEED));
        workers.set(shell.name, worker);
      }
      const p = await startPair({
        browser,
        cert,
        access,
        owner: OWNER_EMAIL,
        worker,
        shell,
        rt,
        fixtures,
        token: TOKEN,
      });
      pairs.push(p);
      return p;
    };

    const nn = await pair(NEW, NEW);
    // Each release: its shell with the new rt, the new shell with its rt, and the release alone.
    const skew: { shell: Pair; rt: Pair; both: Pair }[] = [];
    for (const b of OLDS) skew.push({ shell: await pair(b, NEW), rt: await pair(NEW, b), both: await pair(b, b) });
    const noOld = OLDS.length > 0 ? null : "needs a release tag before HEAD (servers/builds.ts)";
    const noFx = fxDir ? null : "needs KARTKA_FIXTURES";

    await run("1 photo: open, Back, Esc, history.back(), new version", (n) => casePhoto(nn, n));
    await run("2 pushState and popstate, a #link, Esc in the shell page", (n) => casePushPop(nn, n));
    await run("3 clamp: history.back() never leaves the card", (n) => caseClamp(nn, n));
    await run("4 gate: a burst without activation becomes replaces", (n) => caseGate(nn, n));
    await run("5 restore: new version, reconnect, top reload", (n) => caseRestore(nn, n));
    await run("6 another file of the card, and Back", (n) => caseOtherFile(nn, n));
    await run("7 page dialog: showModal, Back, Esc, close()", (n) => caseDialog(nn, n));
    await run("8 top reload at a pushed view, then Back", (n) => caseTopReload(nn, n));
    await run(
      "9 skew: a release's shell.js with the new rt",
      (n) =>
        caseOldShell(
          skew.map((s) => s.shell),
          n,
        ),
      noOld,
    );
    await run(
      "10 skew: the new shell with a release's rt",
      (n) =>
        caseOldRt(
          skew.map((s) => s.rt),
          n,
        ),
      noOld,
    );
    await run(
      "11 fixture kauf-v3: a release's rt against the new rt",
      (n) =>
        caseFixture(
          "kauf",
          skew.map((s) => s.both),
          nn,
          n,
        ),
      noOld ?? noFx,
    );
    await run(
      "12 fixture car-v11: a release's rt against the new rt",
      (n) =>
        caseFixture(
          "car",
          skew.map((s) => s.both),
          nn,
          n,
        ),
      noOld ?? noFx,
    );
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
    await run(
      "24 between cards: version skew and the native clicks",
      (n) =>
        caseDeckSkew(
          skew.flatMap((s) => [s.shell, s.rt, s.both]),
          nn,
          n,
        ),
      noOld,
    );
    await run("25 between cards: the gate", (n) => caseDeckGate(nn, n));
    await run("26 between cards: a kartka: tap that the page keeps from rt's listener", (n) => caseStopped(nn, n));
    // The owner's addresses hold no token (decision 118): cases 18, 21 and 23 with the owner root, and case 27.
    await run("18o between cards with the owner root: a tap opens B in place, Back shows A as it was", (n) =>
      caseSwitch(nn, n, OWNER),
    );
    await run("21o between cards with the owner root: a top reload on B, then Back", (n) =>
      caseReloadOnB(nn, n, OWNER),
    );
    await run("23o between cards with the owner root: A, B, C, Back, Back, and B's link to A", (n) =>
      caseChain(nn, n, OWNER),
    );
    await run("27 owner addresses: the old path, another root, no access, another site", (n) =>
      caseOwnerAddress(nn, n),
    );
    // The server stays silent to link holders (decision 119): one end screen.
    await run("28 a link that does not work: This link doesn't work at once", (n) => caseGone(nn, n));
    // The base of the chrome (decision 121).
    await run("29 dark mode: a card with no scheme keeps a transparent canvas", (n) => caseCanvas(nn, n));
    await run("30 the chrome's language: uk, never ru, a slow file", (n) => caseLocale(nn, n));
    // The toast and the motion (decision 121).
    await run("31 the toast: Offline, its close, Back online, the owner's note at 360 and 1280 px", (n) =>
      caseToast(nn, n),
    );
    await run("32 the card switch: direction, fade-through, no layout shift, the line", (n) => caseMotion(nn, n));
    // The share panel's request on the Access session (decision 120): the Origin of a same-origin POST.
    await run("33 the link request: Origin and Sec-Fetch-Site of a same-origin POST from the shell page", (n) =>
      caseLinksRequest(nn, n),
    );
    // The loader, the end screens and the back pill (ARCHITECTURE 9.13 item 5, 9.15 items 10 and 11).
    await run(
      "34 the cold open: no loader when fast, the glyph after 300 ms, Still connecting at 5 s, Try again",
      (n) => caseColdOpen(nn, n),
    );
    await run(
      "35 the back pill: free, busy and old-rt corners, folds after 3 s, a tap unfolds, a tap goes back, reduced motion",
      (n) => caseBackPill(nn, n, OLDS),
    );
    // The owner's share panel (ARCHITECTURE 9.16).
    await run(
      "36 the share trigger and panel: owner only, one lazy load, the PC popover and the phone's sheet, Esc closes only the panel, reduced motion",
      (n) => caseShare(nn, n),
    );
    await run(
      "37 the share panel: create, the link screen, copy, QR, Active links, revoke, extend, a notice; the PC popover; uk at 320 px",
      (n) => casePanel(nn, n),
    );
    // The first tap of a document, whose activation may reach the top after rt's nav.go (PR-F1).
    await run("38 between cards: the first tap of a new tab, by touch, mouse and Enter", (n) => caseFirstTap(nn, n));
    // A card page's own browser APIs, as in a browser (items B7 and B24).
    await run(
      "39 outside links: plain, cancelled, stopped on the link and on document, in a shadow root, a download",
      (n) => caseOutside(nn, n),
    );
    await run(
      "40 Web Storage: a top reload keeps both areas, another tab's storage event, a full store's eviction and memory",
      (n) => caseStorage(nn, n),
    );
    await run("41 Web Storage: a full store never evicts the area of a page open in another tab", (n) =>
      caseStorageOpen(nn, n),
    );
    await run("42 Web Storage: a full store never evicts the area of a card kept in a deck", (n) =>
      caseStorageKept(nn, n),
    );
    // Addresses and the place (decisions 128 to 130, ARCHITECTURE 9.17).
    await run("43 a second address in the same tab: a pasted fragment, Back, a path at a place, a reload", (n) =>
      caseSecondLink(nn, n),
    );
    await run("44 Copy: the address of the place, the toast, From the start, the copy opens there", (n) =>
      caseCopy(nn, n),
    );
    await run("45 kartka.share: the owner's panel and its focus, a member's copy, a link holder, no tap", (n) =>
      caseShareCall(nn, n),
    );
    for (const [name, w] of workers)
      if (w.outbound.length > 0) console.log(`the ${name} Worker's refused fetches: ${JSON.stringify(w.outbound)}`);
  } finally {
    for (const p of pairs) await p.close();
    await browser.close();
    for (const w of workers.values()) await w.close();
    await rm(work, { recursive: true, force: true });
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
