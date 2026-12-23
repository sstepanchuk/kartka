// Wires the runtime: bridge, globals (`kartka`, `claude`), storage shims, navigation and the photo viewer, links and
// frame height.

import type { Page } from "@kartka/proto";
import { Bridge, HANDSHAKE_TIMEOUT_MS } from "./bridge.ts";
import { Store, createDb } from "./db.ts";
import { interceptLinks, observeContentHeight, observeHeight, scrollControl } from "./dom.ts";
import { createFiles } from "./files.ts";
import { createKv } from "./kv.ts";
import { Local, createLocalStore, installStorage } from "./local.ts";
import { installNav, type NavControl } from "./nav.ts";
import { installZoom } from "./zoom.ts";

declare global {
  interface Window {
    kartka: Page.Kartka;
    claude: Page.ClaudeCompat;
  }
}

export type Runtime = { kartka: Page.Kartka; bridge: Bridge; stop: () => void };

// Without a shell (opened outside it) the page still renders: no data, level view.
const NO_SHELL_ME: Page.Me = Object.freeze({ level: "view", person: "" });

/**
 * Starts rt in this window. `parent` is the shell's window (null at top level, where there is none).
 * Returns a teardown for tests; in a page rt lives as long as the document.
 */
export function startRuntime(parent: Window | null, timeoutMs = HANDSHAKE_TIMEOUT_MS): Runtime {
  // Before any page script: the history and dialog wrappers, native until a port with `nav` arrives (9.12), and
  // the photo viewer, which works with or without it. Its click listener goes before the link listener below.
  let nav: NavControl | null = null;
  const zoom = installZoom({
    opened: (z) => nav?.zoomOpened(z),
    moved: (z) => nav?.zoomMoved(z),
    closed: () => nav?.zoomClosed(),
  });
  nav = installNav(zoom);
  const bridge = new Bridge(parent, timeoutMs);
  const local = new Local(parent === null ? null : bridge);
  // Synchronously, before any page script can touch the throwing originals.
  installStorage(local);
  const localReady = bridge.ready.then(async (ok) => {
    let map = {};
    if (ok) {
      try {
        map = (await bridge.call("local.load")).map;
      } catch {
        // start empty; saves still go to the shell
      }
    }
    local.seed(map);
  });

  const store = new Store(bridge);
  let me: Promise<Page.Me> | undefined;
  const meOnce = (): Promise<Page.Me> =>
    (me ??= bridge.ready.then((ok) => (ok ? bridge.call("me").then((m) => Object.freeze({ level: m.level, person: m.person })) : NO_SHELL_ME)));

  const made = new Map<string, Promise<unknown>>();
  const make = async (name: string): Promise<unknown> => {
    switch (name) {
      case "db":
      case "storage": {
        if (!(await bridge.ready)) return null;
        const db = createDb(store);
        return name === "db" ? db : createKv(db);
      }
      case "files":
        return (await meOnce()).level === "view" || !(await bridge.ready) ? null : createFiles(bridge);
      case "local":
        await localReady;
        return createLocalStore(local);
      default:
        return null;
    }
  };
  // No `this`: pages call it detached, as `claude.use`.
  const use = ((name: string) => {
    if (typeof name !== "string") return Promise.resolve(null);
    let p = made.get(name);
    if (p === undefined) made.set(name, (p = make(name)));
    return p;
  }) as Page.Kartka["use"]; // the switch above pairs each name with its capability type

  const kartka: Page.Kartka = Object.freeze({ use, me: meOnce });
  window.kartka = kartka;
  window.claude = Object.freeze({ use });

  const stopLinks = interceptLinks((url) => bridge.send("link.open", { url }));
  const resize = (height: number): void => bridge.send("ui.resize", { height });
  let stopHeight = observeHeight(resize);
  // Only the chat viewer's port carries a base (9.7): it sizes the card from the content height, so switch to that
  // measure, and a height taken the link way before the port came must not reach it.
  bridge.onPort = (base, info) => {
    if (info !== null) nav.enable(bridge, info, base !== null);
    if (base === null) return;
    stopHeight();
    bridge.unqueue("ui.resize");
    stopHeight = observeContentHeight(resize);
  };
  bridge.onNavState = (st) => nav.apply(st);
  const scroll = scrollControl();
  bridge.onScroll = (enabled) => {
    nav.lock(!enabled);
    scroll(enabled);
  };

  return {
    kartka,
    bridge,
    stop() {
      bridge.stop();
      stopLinks();
      stopHeight();
      nav.stop();
      zoom.stop();
    },
  };
}
