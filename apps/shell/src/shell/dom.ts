// DOM pieces of the shell: the status bar, the sandboxed frame and the page's configuration. Text goes in with
// textContent only; nothing from the network, the URL or the bridge is ever parsed as markup (10.2 rule 1).

import { ORIGIN } from "@kartka/core/hosts";
import type { ArtifactId } from "@kartka/proto/ids";
import { socketPath } from "../paths.ts";
import type { FrameHandle } from "./app.ts";

/** Optional `<meta name="kartka-content-origin" content="http://localhost:8788">` for local dev. */
export const CONTENT_ORIGIN_META = "kartka-content-origin";

/** u.kartka's origin: the meta tag when it holds a bare http(s) origin, else production. */
export function readContentBase(doc: Document): string {
  const value = doc.querySelector(`meta[name="${CONTENT_ORIGIN_META}"]`)?.getAttribute("content") ?? "";
  if (value === "") return ORIGIN.content;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && value.replace(/\/$/, "") === url.origin) {
      return url.origin;
    }
  } catch {
    // Fall through to production.
  }
  return ORIGIN.content;
}

/** Same host as the shell, so `wrangler dev` on localhost needs no setting. */
export function socketUrl(loc: Pick<Location, "protocol" | "host">, id: ArtifactId): string {
  return `${loc.protocol === "http:" ? "ws:" : "wss:"}//${loc.host}${socketPath(id)}`;
}

/** The agent's page: scripts and form events only, no same-origin, no popups, no referrer (9.1 step 4). */
export function createFrame(doc: Document, src: string, name = ""): HTMLIFrameElement {
  const frame = doc.createElement("iframe");
  // Set before src: the name is the new browsing context's window.name from its first script on.
  if (name !== "") frame.name = name;
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = "Artifact";
  frame.className = "frame";
  frame.src = src;
  return frame;
}

export function domFrameHost(doc: Document, container: HTMLElement): (src: string, name: string) => FrameHandle {
  return (src, name) => {
    const frame = createFrame(doc, src, name);
    container.append(frame);
    doc.body.classList.add("has-frame");
    return {
      get window() {
        return frame.contentWindow;
      },
      remove() {
        frame.remove();
        if (container.querySelector("iframe") === null) doc.body.classList.remove("has-frame");
      },
    };
  };
}

/** `link.open`: a new browsing context that gets neither a handle to the shell nor a referrer (10.1). */
export function openExternal(win: Pick<Window, "open">, url: string): void {
  win.open(url, "_blank", "noopener,noreferrer");
}

/** The status bar: hidden when there is nothing to say. */
export function statusView(el: HTMLElement): (text: string | null) => void {
  return (text) => {
    el.textContent = text ?? "";
    el.hidden = text === null;
  };
}
