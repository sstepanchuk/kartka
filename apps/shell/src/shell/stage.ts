// A card in the stage (ARCHITECTURE 9.13 item 4): its box, the frames in it, the content origin they load from and
// the card's socket URL. Text goes in with textContent only (10.2 rule 1).

import { ORIGIN } from "@kartka/site/hosts";
import type { ArtifactId } from "@kartka/proto/ids";
import { sandboxedFrame, waitingFrame } from "../client/frame.ts";
import { socketPath } from "../paths.ts";
import type { FrameHandle, MountOptions } from "../client/frames.ts";
import { ENGLISH, type Strings } from "./locale.ts";

/** Optional `<meta name="kartka-content-origin" content="http://localhost:8788">` for local dev. */
const CONTENT_ORIGIN_META = "kartka-content-origin";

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

/** `container`: the card's box (9.13 item 4), where its frames live for its whole life. */
export function domFrameHost(
  doc: Document,
  container: HTMLElement,
  s: Strings = ENGLISH,
): (src: string, name: string, opts?: MountOptions) => FrameHandle {
  return (src, name, opts) => {
    const frame = sandboxedFrame(doc, s.t("frame"));
    // Before src: the name is the new browsing context's window.name, which rt reads from its first script on.
    if (name !== "") frame.name = name;
    frame.src = src;
    const reveal = waitingFrame(doc, container, frame, opts?.wait === true);
    container.append(frame);
    doc.body.classList.add("has-frame");
    return {
      get window() {
        return frame.contentWindow;
      },
      remove() {
        frame.remove();
        // Another card's box may still hold a frame.
        if (doc.querySelector("iframe") === null) doc.body.classList.remove("has-frame");
      },
      reveal,
    };
  };
}

/** A card's box in the stage (`div.card`): the deck sets its classes (9.13 item 4). */
export function cardBox(doc: Document, stage: HTMLElement): HTMLElement {
  const box = doc.createElement("div");
  box.className = "card";
  stage.append(box);
  return box;
}

/** A frame that mounted before the table came in gets its title in the new words (each frame of the page). */
export function frameTitles(doc: Document, s: Strings): void {
  s.on(() => {
    for (const f of doc.querySelectorAll<HTMLIFrameElement>("iframe.frame")) f.title = s.t("frame");
  });
}
