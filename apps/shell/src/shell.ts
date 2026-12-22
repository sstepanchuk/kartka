// The shell on the shell host (ARCHITECTURE 3.2, 9.1). Holds the link token, opens the WebSocket, shows the
// agent's HTML in a sandboxed frame from u.kartka and serves the bridge. This file only wires the browser into
// src/shell/app.ts, which holds the logic.

import { parseLocation, uploadPath } from "./paths.ts";
import { Shell } from "./shell/app.ts";
import { browserSocketFactory } from "./shell/conn.ts";
import { domFrameHost, openExternal, readContentBase, socketUrl, statusView } from "./shell/dom.ts";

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

  const shell = new Shell({
    id: loc.id,
    token: loc.token,
    wsUrl: socketUrl(location, loc.id),
    contentBase: readContentBase(document),
    uploadUrl: uploadPath(loc.id),
    socket: browserSocketFactory,
    mountFrame: domFrameHost(document, stage),
    status,
    storage: localStore(),
    fetch: (url, init) => fetch(url, init),
    openWindow: (url) => openExternal(window, url),
    visible: () => document.visibilityState === "visible",
  });
  window.addEventListener("message", (e) => shell.onWindowMessage(e));
  document.addEventListener("visibilitychange", () => shell.onVisibilityChange());
  window.addEventListener("online", () => shell.onOnline());
  shell.start();
}

main();
