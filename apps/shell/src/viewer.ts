// The chat viewer (ARCHITECTURE 9.7): the kartka page as an MCP Apps card in Claude. The build inlines this bundle
// and src/viewer/viewer.css into one HTML document (scripts/build/build.ts), which the Worker serves as
// ui://kartka/viewer-v1. This file only wires the browser into src/viewer/app.ts, which holds the logic.

import { browserSocketFactory } from "./client/conn.ts";
import { browserActivation } from "./client/frame.ts";
import { Viewer } from "./viewer/app.ts";

function main(): void {
  const viewer = new Viewer({
    doc: document,
    host: window.parent,
    socket: browserSocketFactory,
    fetch: (url, init) => fetch(url, init),
    width: () => window.innerWidth,
    visible: () => document.visibilityState === "visible",
    frame: (cb) => void requestAnimationFrame(() => cb()),
    activation: browserActivation(window),
  });
  // The one listener (9.7 step 1); Viewer.onMessage sorts by source.
  window.addEventListener("message", (e) => viewer.onMessage(e));
  // As the link shell: a parked reconnect (5.4) resumes when the person comes back or the network does.
  document.addEventListener("visibilitychange", () => viewer.onVisibilityChange());
  window.addEventListener("online", () => viewer.onOnline());
  window.addEventListener("resize", () => viewer.onWindowResize());
  document.addEventListener("securitypolicyviolation", (e) => viewer.onSecurityViolation(e.blockedURI, e.disposition));
  viewer.start();
}

main();
