// The shell on the shell host (ARCHITECTURE 3.2, 9.1). Holds the link token, opens the WebSocket, shows the
// agent's HTML in a sandboxed frame from u.kartka and serves the bridge. Between cards (9.13) the deck runs one Shell
// per live card, each in its own box. This file only wires the browser into the modules that hold the logic: the
// card client (src/client/shell.ts), the deck (src/shell/deck.ts), the views (src/shell/views/), the stage
// (src/shell/stage.ts) and the owner page's boot (src/shell/boot.ts).
//
// Two kinds of address (decisions 118, 128). A person's link holds its token in the path: `/<id>/<token>/`, then the
// place. A signed-in address holds none: `/<slug>-<id>/<place>`, with `?via=<A>` through card A; the page asks the
// card's sign-in entry `/open/<id>` for the token (shell/boot.ts, paths.ts ownerToken) and keeps it in memory only.
// An owner token in a path (`/<id>/o…/`, an old bookmark from before decision 118) is no card: the page shows the
// link holder's end screen and never runs that token (paths.ts parseLocation, item B3).
//
// The chrome speaks the phone's language (9.15, decision 121): the locale starts first, and the views word their keys
// through it. The card never waits for it.

import type { ShareStatus } from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import { NAV_GATE } from "@kartka/proto/pacing";
import { canShare, levelOf } from "./client/card-state.ts";
import {
  baseOf,
  hashPlace,
  parseCardLocation,
  parseLocation,
  placeHash,
  placeUrl,
  signInPath,
  uploadPath,
} from "./paths.ts";
import { linkAccess } from "./client/access.ts";
import { browserClock } from "./client/clock.ts";
import { Shell } from "./client/shell.ts";
import { bootOwner, type Boot } from "./shell/boot.ts";
import { browserSocketFactory } from "./client/conn.ts";
import { Deck, type DeckCard } from "./shell/deck.ts";
import { copyButton, placeName, writeText, type CopyTarget } from "./shell/views/copy.ts";
import { BACK_TOP, backPill } from "./shell/views/pill.ts";
import { cardBox, domFrameHost, frameTitles, readContentBase, socketUrl } from "./shell/stage.ts";
import { loaderView } from "./shell/views/loader.ts";
import { statusView } from "./shell/views/status-view.ts";
import { toastView } from "./shell/views/toast.ts";
import { browserActivation, openExternal } from "./client/frame.ts";
import { browserStore, holdArea, storageKey } from "./client/storage.ts";
import { languagesOf, startLocale } from "./shell/locale.ts";
import { Navigator, SwitchGate, windowHistory } from "./shell/nav.ts";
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
  // "Sign in again" goes to the card's sign-in entry with the place (decision 128): Access and the Worker map it, and
  // the card comes back at its place. "Open as member" goes to the card's own /open/<id>. "Try again" goes to whoever
  // said "No connection": the token request, else the deck.
  const signIn = (): void => {
    const to = signInPath(location);
    if (to === null) location.reload();
    else location.assign(to);
  };
  const ui: Boot = { cold: () => {}, retry: () => {} };
  // The page holds #status and #stage (static/index.html; the Worker's rewrites keep both).
  const status = statusView(document.getElementById("status")!, {
    action: signIn,
    open: (path) => location.assign(path),
    retry: () => ui.retry(),
    root: document.documentElement,
    strings,
  });

  const loc = parseLocation(location.pathname);
  const own = loc === null ? parseCardLocation(location.pathname, location.search) : null;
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
  // in this tab's, so a top reload keeps both, as in a browser. Each card holds its page's areas open for its whole
  // life, kept or on screen (holdArea), so no tab evicts them.
  const device = webStorage("localStorage");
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
    signIn,
  });
  // The card titles that the token request gave (decision 128): the copy toast does not name a place by them.
  const titles = new Map<ArtifactId, string>();
  /**
   * What Copy copies for card `c` at fragment `h` (its entry's by default); null when it has no Copy (decision 129).
   * The page's title names only the place on screen: another place (kartka.share's) is named by its last segment.
   */
  const copyTarget = (c: DeckCard | null, h?: string): CopyTarget | null => {
    if (c === null || c.holder === "link" || levelOf(c.state) === null) return null;
    const base = baseOf(location.pathname, location.search);
    if (base === null) return null;
    const hash = h ?? c.nav.entry.h;
    const here = hashPlace(hash) === hashPlace(c.nav.entry.h);
    return {
      url: location.origin + placeUrl(base, hash),
      start: location.origin + placeUrl(base, ""),
      // Named from the page's own fragment (decision 129), not from the path form, whose escapes it did not write.
      name: placeName(here ? c.shell.title : "", titles.get(c.id), placeHash(hash).slice(1)),
    };
  };
  const copy = copyButton({
    doc: document,
    stage,
    strings,
    target: () => copyTarget(deck.current),
    write: (text) => writeText(document, text),
    notify: (n, ms) => deck.notify(n, ms),
  });
  // kartka.share (decision 130): one gate for the page's asks, as for a switch: a person's tap (the top's activation,
  // which may come a little after the call), at most one per NAV_GATE.gapMs.
  const shareGate = new SwitchGate(time.mono, browserActivation(window), (cb, ms) => time.setTimeout(cb, ms));
  const onScreen = (shell: Shell): DeckCard | null => {
    const c = deck.current;
    return c !== null && c.shell === shell && document.visibilityState === "visible" ? c : null;
  };
  const pageShare = (shell: Shell, place: string | null): Promise<ShareStatus> => {
    const c = onScreen(shell);
    const panel = c !== null && canShare(c.state, c.holder);
    if (c === null || (!panel && copyTarget(c) === null)) return Promise.resolve("unavailable");
    let h = c.nav.entry.h;
    if (place !== null) {
      // The place as `location.hash` gives it without `#`: the fragment itself, when it is a place (decision 130).
      h = placeHash(place === "" ? "" : `#${place}`);
      if (place !== "" && h === "") return Promise.resolve("unavailable");
    }
    return new Promise((resolve) => {
      let done = false;
      const give = time.setTimeout(() => done || resolve("unavailable"), NAV_GATE.lateMs + 2 * NAV_GATE.tickMs);
      const waits = shareGate.go(
        () => onScreen(shell) === c,
        () => {
          done = true;
          time.clearTimeout(give);
          if (panel) return resolve(share.open(hashPlace(h)) ? "opened" : "unavailable");
          const t = copyTarget(c, h);
          if (t === null) return resolve("unavailable");
          void copy.copy(t).then((ok) => resolve(ok ? "copied" : "unavailable"));
        },
      );
      if (!waits) {
        time.clearTimeout(give);
        resolve("unavailable");
      }
    });
  };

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
        share: (place) => pageShare(shell, place),
        canShare: () => {
          const c = onScreen(shell);
          return c !== null && (canShare(c.state, c.holder) || copyTarget(c) !== null);
        },
      });
      return { shell, nav, box: card };
    },
    status: (state, card) => {
      status(state, card);
      share.sync(deck.current);
      copy.sync();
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
  // A fragment that the person pasted in the same tab (decision 128): a new step of the card on screen.
  window.addEventListener("hashchange", () => deck.onHashChange());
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
  // The navigator's first write keeps only `via` in the query (a messenger may add its own parameters).
  void bootOwner(
    own!,
    status,
    (id, token, title) => {
      if (title !== undefined) titles.set(id, title);
      deck.start(id, token);
    },
    ui,
  );
}

main();
