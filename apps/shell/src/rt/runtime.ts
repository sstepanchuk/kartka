// Wires the runtime: bridge, globals (`kartka`, `claude`), storage shims, navigation and the photo viewer, links and
// frame height.

import type * as Page from "@kartka/proto/page-api";
import { frameBoot } from "./boot.ts";
import { Bridge, HANDSHAKE_TIMEOUT_MS } from "./bridge.ts";
import { Store, createDb } from "./db.ts";
import { cornerBusy, observeContentHeight, scrollControl } from "./dom.ts";
import { createFiles } from "./files.ts";
import { createKv } from "./kv.ts";
import { installStorage } from "./storage.ts";
import { installLinks } from "./links.ts";
import { installNav } from "./nav/nav.ts";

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
  // The frame's own address and <base>, read once before any page script can move them (boot.ts).
  const boot = frameBoot(location.href, document.baseURI);
  // Before any page script: the history and dialog wrappers, native until a port with `nav` arrives (9.12), and
  // the photo viewer, which works with or without it. Its click listener goes before the link listener below.
  const nav = installNav(boot.base);
  const bridge = new Bridge(parent, timeoutMs);
  // Synchronously, before any page script can touch the throwing originals.
  bridge.onStorage = installStorage(parent === null ? null : bridge, boot.base);

  const store = new Store(bridge);
  let me: Promise<Page.Me> | undefined;
  const meOnce = (): Promise<Page.Me> =>
    (me ??= bridge.ready.then((ok) =>
      ok ? bridge.call("me").then((m) => Object.freeze({ level: m.level, person: m.person })) : NO_SHELL_ME,
    ));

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
        // Without a shell `me` is the view level, so this needs no other check.
        return (await meOnce()).level === "view" ? null : createFiles(bridge, boot.base);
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

  // kartka.share (decision 130): the shell decides everything (the tap, the rate, the person, the place rule). Only a
  // place string goes out; an older shell answers methodNotFound, which is "unavailable".
  const share = (options?: { place?: string }): Promise<Page.ShareStatus> => {
    const place: unknown = options?.place;
    if (place !== undefined && typeof place !== "string") return Promise.resolve("unavailable");
    return bridge.ready.then((ok) =>
      ok
        ? bridge.call("ui.share", place === undefined ? undefined : { place }).catch(() => "unavailable" as const)
        : "unavailable",
    );
  };
  const canShare = (): Promise<boolean> =>
    bridge.ready.then((ok) => (ok ? bridge.call("ui.canShare").catch(() => false) : false));
  const kartka: Page.Kartka = Object.freeze({ use, me: meOnce, share, canShare });
  window.kartka = kartka;
  window.claude = Object.freeze({ use });

  const stopLinks = installLinks((url) => bridge.send("link.open", { url }), boot.origin, nav.follow);
  let stopHeight = (): void => {};
  // Only the chat viewer's port carries a base (9.7): it sizes the card from the content height. By link the frame
  // fills the viewport and scrolls itself, so nothing is measured there.
  bridge.onPort = (base, info) => {
    // The back pill's room (9.13 item 5), before nav.ready shows the frame: a header with
    // padding-top: var(--kartka-top, 0px) keeps the corner free from its first paint on screen.
    document.documentElement.style.setProperty("--kartka-top", `${info?.top ?? 0}px`);
    if (info !== null) nav.enable(bridge, info, base !== null);
    if (base !== null) stopHeight = observeContentHeight((height) => bridge.send("ui.resize", { height }));
  };
  bridge.onNavState = (st) => nav.apply(st);
  bridge.onProbe = (p) => bridge.send("nav.busy", { n: p.n, busy: cornerBusy(p) });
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
    },
  };
}
