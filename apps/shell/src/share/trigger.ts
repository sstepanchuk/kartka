// The owner's share trigger (ARCHITECTURE 9.16 item 1, decision 123), in shell.js: a round button at the top right of
// the stage, and the loader of share.js. It shows only while the card on screen is the owner's own: `welcome.level` is
// `owner` and the card holds its own owner token (a follow card of another root holds `<A>~<root>`, and the server
// refuses link operations for it), and the card has not ended. The chat viewer never bundles this file. No page event
// and no bridge method can open the sheet: only a tap on this button (9.16 item 1).
//
// The first touch (pointerdown, else the click) starts share.js (`import()`) and its stylesheet together, once per
// page; the click opens the panel when the module is in (or closes it, when it is open: on a PC the chain button stays
// reachable next to its popover), and the panel waits for its stylesheet (panel.ts). A failed load leaves the button
// as it was, and the next tap tries again. The panel has its own "Copied" (share/host.ts): the stage's toast is the
// deck's alone.

import type { ArtifactId } from "@kartka/proto/ids";
import { canShare, type CardState, type Holder } from "../client/card-state.ts";
import { ownerAddress } from "../paths.ts";
import type { Strings } from "../shell/locale.ts";
import type { ShareHost, ShareModule, SharePanel } from "./host.ts";

/** The card on screen as the deck has it (deck.ts DeckCard): its id, its state and whose card it is. */
export type TriggerCard = { readonly id: ArtifactId; readonly state: CardState; readonly holder: Holder };

export type TriggerDeps = {
  readonly doc: Document;
  readonly stage: HTMLElement;
  readonly strings: Strings;
  /** `import(SHARE_JS)`. */
  load(): Promise<ShareModule>;
  /** The hashed path of share.css (generated/share.gen.ts). */
  readonly css: string;
  fetch: ShareHost["fetch"];
  signIn(): void;
};

type Trigger = {
  /** The card on screen, or its state, changed: show or hide the button (card-state.ts canShare); a sheet of another card closes. */
  sync(card: TriggerCard | null): void;
  /** The panel is open or closing: the shell's Esc is the panel's. */
  isOpen(): boolean;
  readonly button: HTMLButtonElement;
};

export function shareTrigger(d: TriggerDeps): Trigger {
  const { doc } = d;
  const b = doc.createElement("button");
  b.type = "button";
  b.className = "share";
  b.hidden = true;
  b.setAttribute("translate", "no");
  b.setAttribute("aria-haspopup", "dialog");
  const words = (): void => b.setAttribute("aria-label", d.strings.t("share"));
  words();
  d.strings.on(words);
  d.stage.append(b);

  let card: { id: ArtifactId; path: string } | null = null;
  let panel: SharePanel | null = null;
  let loading: Promise<SharePanel | null> | null = null;

  let sheet: HTMLLinkElement | null = null;
  const host = (): ShareHost => ({
    doc,
    trigger: b,
    strings: d.strings,
    sheet: sheet!,
    card: () => card,
    signIn: d.signIn,
    fetch: d.fetch,
  });
  const get = (): Promise<SharePanel | null> => {
    if (sheet === null) {
      sheet = doc.createElement("link");
      sheet.rel = "stylesheet";
      sheet.href = d.css;
      doc.head.append(sheet);
    }
    return (loading ??= d.load().then(
      (m) => (panel = m.mount(host())),
      () => (loading = null),
    ));
  };
  b.addEventListener("pointerdown", () => void get());
  b.addEventListener("click", () => {
    void get().then((p) => {
      if (p === null) return;
      if (p.isOpen()) p.close();
      else if (!b.hidden) p.open();
    });
  });

  return {
    button: b,
    sync(c) {
      const id = c !== null && canShare(c.state, c.holder) ? c.id : null;
      if (id !== card?.id) {
        panel?.close();
        card = id === null ? null : { id, path: ownerAddress(id) };
      }
      b.hidden = id === null;
    },
    isOpen: () => panel?.isOpen() === true,
  };
}
