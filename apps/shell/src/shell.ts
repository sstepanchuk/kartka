// The shell on the shell host (ARCHITECTURE 3.2, 9.1). Holds the link token, opens the WebSocket, shows the
// agent's HTML in a sandboxed frame from u.kartka and serves the bridge. Between cards (9.13) the deck runs one Shell
// per live card, each in its own box. This file only wires the browser into src/shell/app.ts and src/shell/deck.ts,
// which hold the logic.

import { parseLocation, uploadPath } from "./paths.ts";
import { Shell } from "./shell/app.ts";
import { browserSocketFactory } from "./shell/conn.ts";
import { Deck } from "./shell/deck.ts";
import {
  backBar,
  browserActivation,
  cardBox,
  domFrameHost,
  noteView,
  openExternal,
  readContentBase,
  socketUrl,
  statusView,
} from "./shell/dom.ts";
import { Navigator, windowHistory } from "./shell/nav.ts";

export const NO_ARTIFACT = "No artifact at this address.";

function localStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    // Storage disabled (some private modes): the local map then lives only as long as the page.
    return null;
  }
}

function main(): void {
  let statusEl = document.getElementById("status");
  if (statusEl === null) {
    statusEl = document.createElement("p");
    statusEl.id = "status";
    document.body.prepend(statusEl);
  }
  const status = statusView(statusEl);

  const loc = parseLocation(location.pathname);
  if (!loc) {
    status(NO_ARTIFACT);
    return;
  }

  let stage = document.getElementById("stage");
  if (stage === null) {
    stage = document.createElement("main");
    stage.id = "stage";
    document.body.append(stage);
  }
  // A const for the closures below.
  const stageEl = stage;

  // This document owns the tab's history entries (9.12); the deck has its only popstate listener (9.13).
  const history = windowHistory(window);
  const clock = (): number => performance.now();
  const activation = browserActivation(window);
  const timers = {
    setTimeout: (cb: () => void, ms: number): unknown => setTimeout(cb, ms),
    clearTimeout: (t: unknown): void => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
  const contentBase = readContentBase(document);
  const storage = localStore();

  const deck: Deck = new Deck({
    doc: document,
    stage,
    history,
    location,
    makeCard: (at, hooks) => {
      const card = cardBox(document, stageEl);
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
        id: at.id,
        token: at.token,
        wsUrl: socketUrl(location, at.id),
        contentBase,
        uploadUrl: uploadPath(at.id),
        socket: browserSocketFactory,
        mountFrame: domFrameHost(document, card),
        status: hooks.status,
        storage,
        fetch: (url, init) => fetch(url, init),
        openWindow: (url) => openExternal(window, url),
        visible: hooks.visible,
        nav,
        go: hooks.go,
        welcome: hooks.welcome,
        shown: hooks.shown,
      });
      return { shell, nav, box: card };
    },
    status,
    // The bar goes just before #stage (#status, the bar, #stage); the note is #stage's first child, over the card.
    bar: backBar(document, stage, () => deck.back()),
    note: noteView(document, stage, (path) => location.assign(path)),
    clock,
    activation,
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    ...timers,
  });
  window.addEventListener("message", (e) => deck.onWindowMessage(e));
  document.addEventListener("visibilitychange", () => deck.onVisibilityChange());
  // Chromium drops this write when the top page reloads (measured; ARCHITECTURE 9.12 "Scroll and view restore").
  window.addEventListener("pagehide", () => deck.onPageHide());
  window.addEventListener("online", () => deck.onOnline());
  // Esc with the focus in the shell page, not in a frame (keys in the frame stay there): one step back in the card.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    deck.onEscape();
  });
  deck.start(loc.id, loc.token);
}

main();
