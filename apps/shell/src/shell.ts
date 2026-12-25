// The shell on the shell host (ARCHITECTURE 3.2, 9.1). Holds the link token, opens the WebSocket, shows the
// agent's HTML in a sandboxed frame from u.kartka and serves the bridge. Between cards (9.13) the deck runs one Shell
// per live card, each in its own box. This file only wires the browser into the modules that hold the logic: the
// card client (src/client/shell.ts), the deck (src/shell/deck.ts), the views (src/shell/views/), the stage
// (src/shell/stage.ts) and the owner page's boot (src/shell/boot.ts).
//
// Two kinds of address (decision 118). A person's link holds its token in the path: `/<id>/<token>/`. An owner
// address holds none: `/open/<id>` or `/open/<id>?via=<A>`; the page asks the same URL for the token (shell/boot.ts,
// paths.ts ownerToken) and keeps it in memory only. An owner token in a path (`/<id>/o…/`, an old bookmark from before decision
// 118) is no card: the page shows the link holder's end screen and never runs that token (paths.ts parseLocation,
// item B3).
//
// The chrome speaks the phone's language (9.15, decision 121): the locale starts first, and the views word their keys
// through it. The card never waits for it.

import type { ArtifactId } from "@kartka/proto/ids";
import { ownerAddress, parseLocation, parseOwnerAddress, uploadPath } from "./paths.ts";
import { linkAccess } from "./client/access.ts";
import { browserClock } from "./client/clock.ts";
import { Shell } from "./client/shell.ts";
import { bootOwner, type Boot } from "./shell/boot.ts";
import { browserSocketFactory } from "./client/conn.ts";
import { Deck } from "./shell/deck.ts";
import { BACK_TOP, backPill } from "./shell/views/pill.ts";
import { cardBox, domFrameHost, frameTitles, readContentBase, socketUrl } from "./shell/stage.ts";
import { loaderView } from "./shell/views/loader.ts";
import { statusView } from "./shell/views/status-view.ts";
import { toastView } from "./shell/views/toast.ts";
import { browserActivation, openExternal } from "./client/frame.ts";
import { browserStore, dropOldStores, holdArea, storageKey } from "./client/storage.ts";
import { languagesOf, startLocale } from "./shell/locale.ts";
import { Navigator, windowHistory } from "./shell/nav.ts";
import { SHARE_CSS, SHARE_JS } from "./generated/share.gen.ts";
import { shareTrigger } from "./share/trigger.ts";

/** This document's localStorage or sessionStorage; null where storage is off (some private modes). */
function webStorage(name: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return window[name];
  } catch {
    return null;
  }
}

function main(): void {
  // Each card's one clock (client/clock.ts), and its timers for the locale, the navigators and the deck.
  const time = browserClock();
  const timers = { setTimeout: time.setTimeout, clearTimeout: time.clearTimeout };
  const strings = startLocale({
    languages: languagesOf(navigator),
    fetch: (url, init) => fetch(url, init),
    ...timers,
    root: document.documentElement,
    online: (f) => window.addEventListener("online", f, { once: true }),
  });
  frameTitles(document, strings);
  // "Sign in again" reloads the owner address: Access and the Worker map it, and the card comes back at its entry.
  // "Open as member" goes to the card's own /open/<id>. "Try again" goes to whoever said "No connection": the owner's
  // token request, else the deck.
  const ui: Boot = { cold: () => {}, retry: () => {} };
  // The page holds #status and #stage (static/index.html; the Worker's rewrites keep both).
  const status = statusView(document.getElementById("status")!, {
    action: () => location.reload(),
    open: (path) => location.assign(path),
    retry: () => ui.retry(),
    root: document.documentElement,
    strings,
  });

  const own = parseOwnerAddress(location.pathname, location.search);
  const loc = own === null ? parseLocation(location.pathname) : null;
  if (own === null && loc === null) {
    // An address with no card: the link holder's end screen (decision 119).
    status({ kind: "ended", end: "invalid", screen: "gone" }, { id: null, holder: "link" });
    return;
  }

  const stage = document.getElementById("stage")!;
  // The cold open's loader waits from the first moment: an owner page's token request counts too (9.15 item 10).
  ui.cold = loaderView(document, stage, undefined, strings);
  ui.cold(true);

  // This document owns the tab's history entries (9.12); the deck has its only popstate listener (9.13).
  const history = windowHistory(window);
  const clock = time.mono;
  const activation = browserActivation(window);
  const contentBase = readContentBase(document);
  // A page's Web Storage (B24, client/storage.ts browserStore): its localStorage in this device's, its sessionStorage
  // in this tab's, so a top reload keeps both, as in a browser. What older shells kept goes at every start, until MG1.
  // Each card holds its page's areas open for its whole life, kept or on screen (holdArea), so no tab evicts them.
  const device = webStorage("localStorage");
  if (device !== null) dropOldStores(device);
  // Absent where the context is not secure, or in an older browser: then nothing is evicted.
  const locks: LockManager | undefined = navigator.locks;
  const storage = browserStore(device, locks);
  const session = browserStore(webStorage("sessionStorage"), locks);
  const watchStorage =
    (id: ArtifactId) =>
    (changed: (key: string | null) => void): (() => void) => {
      const free = holdArea(locks, storageKey(id));
      const on = (e: StorageEvent): void => void (e.storageArea === device && changed(e.key));
      window.addEventListener("storage", on);
      return () => {
        free();
        window.removeEventListener("storage", on);
      };
    };

  // The back pill, the line and the toast are #stage's first children, over the card (each prepends itself). The
  // deck is not built yet; the pill calls it only on a tap.
  const pill = backPill(document, stage, () => deck.back(), strings);
  // The owner's share trigger (9.16 item 1): the top right of the stage; share.js loads on its first tap.
  const toast = toastView(document, stage, (path) => location.assign(path), undefined, strings);
  const share = shareTrigger({
    doc: document,
    stage,
    strings,
    load: () => import(SHARE_JS),
    css: SHARE_CSS,
    fetch: (url, init) => fetch(url, init),
    signIn: () => location.reload(),
  });

  const deck: Deck = new Deck({
    doc: document,
    history,
    location,
    reload: () => location.reload(),
    makeCard: (at, hooks) => {
      const card = cardBox(document, stage);
      const nav = new Navigator({
        card: at.id,
        history,
        clock,
        activation,
        ...timers,
        run: at.run,
        label: at.label,
        from: at.from,
        hit: at.hit,
        deck: true,
        ...(at.hidden ? { hidden: true as const } : {}),
      });
      const shell = new Shell({
        ...hooks,
        id: at.id,
        access: linkAccess(at.token),
        wsUrl: socketUrl(location, at.id),
        contentBase,
        uploadUrl: uploadPath(at.id),
        socket: browserSocketFactory,
        mountFrame: domFrameHost(document, card, strings),
        storage,
        session,
        watchStorage: watchStorage(at.id),
        fetch: (url, init) => fetch(url, init),
        openWindow: (url) => openExternal(window, url),
        clock: time,
        nav,
        // The pill shows on every entry of a run that a switch opened (`b`), so each frame of it gets the room.
        top: () => (nav.label === null ? 0 : BACK_TOP),
      });
      return { shell, nav, box: card };
    },
    status: (state, card) => {
      status(state, card);
      share.sync(deck.current);
    },
    pill,
    cold: (on) => ui.cold(on),
    note: toast.note,
    net: toast.net,
    clock,
    activation,
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    ...timers,
  });
  ui.retry = () => deck.retry();
  window.addEventListener("message", (e) => deck.onWindowMessage(e));
  document.addEventListener("visibilitychange", () => deck.onVisibilityChange());
  // Chromium drops this write when the top page reloads (measured; ARCHITECTURE 9.12 "Scroll and view restore").
  window.addEventListener("pagehide", () => deck.onPageHide());
  window.addEventListener("online", () => deck.onOnline());
  // Esc with the focus in the shell page, not in a frame (keys in the frame stay there): one step back in the card.
  document.addEventListener("keydown", (e) => {
    // The open share sheet takes its own Esc (its `cancel`).
    if (
      e.key !== "Escape" ||
      e.defaultPrevented ||
      e.repeat ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      e.shiftKey ||
      share.isOpen()
    )
      return;
    deck.onEscape();
  });
  if (loc !== null) return deck.start(loc.id, loc.token);
  // The canonical form, so that every later write keeps only `via` (a messenger may add its own parameters).
  const canon = ownerAddress(own!.id, own!.via);
  if (location.pathname + location.search !== canon)
    window.history.replaceState(window.history.state, "", canon + location.hash);
  void bootOwner(own!, status, (id, token) => deck.start(id, token), ui);
}

main();
