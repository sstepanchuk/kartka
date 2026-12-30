// Copy (decision 129): a round button beside the share button, for a signed-in person. It copies the address of the
// place the person is at, and the toast says where it opens, with "From the start", which copies the address with no
// place. In shell.js; the share panel's own copy is share.js's. Text goes in with textContent only (10.2 rule 1).

import type { DeckNote } from "../deck.ts";
import { cleanLabel } from "../deck.ts";
import type { Strings } from "../locale.ts";
import { NOTE_ACTION_MS, NOTE_MS } from "../timing.ts";

/** What Copy copies for the card on screen: the address at its place, the address with no place, the place's name. */
export type CopyTarget = { readonly url: string; readonly start: string; readonly name: string };

/** Longest place name in the toast, characters. */
const NAME_MAX = 60;

/**
 * The name of a place for the toast (PLAN 5.1): the page's title if it is not empty and not the card's own title,
 * else the last segment of `place` (the page's fragment without `#`), decoded once; "" for no place. Cut to NAME_MAX.
 */
export function placeName(title: string, card: string | undefined, place: string): string {
  if (place === "") return "";
  const t = cleanLabel(title);
  let name = t;
  if (t === "" || t === cleanLabel(card ?? "")) {
    // A place may end with "/" (decision 128): its last segment is the one before it. Each run of escapes is
    // decoded once; a run that is no UTF-8 stays as it is.
    const last = place.replace(/\/$/, "").split("/").at(-1) ?? "";
    name = cleanLabel(
      last.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      }),
    );
  }
  return name.length > NAME_MAX ? `${name.slice(0, NAME_MAX - 1)}…` : name;
}

/**
 * Writes `text` to the clipboard. The async clipboard needs a focused document, and a tap in the card's frame leaves
 * the focus there, so without the focus (or when the async clipboard refuses) a selected field and the copy command
 * do it, in the same user activation. False when both fail.
 */
export async function writeText(doc: Document, text: string): Promise<boolean> {
  const clip = doc.defaultView?.navigator.clipboard;
  if (clip !== undefined && doc.hasFocus()) {
    try {
      await clip.writeText(text);
      return true;
    } catch {
      // the copy command below
    }
  }
  // The focus comes back where it was (the card's frame, after kartka.share).
  const was = doc.activeElement;
  const field = doc.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.className = "clip";
  doc.body.append(field);
  field.select();
  let ok = false;
  try {
    ok = doc.execCommand("copy");
  } catch {
    ok = false;
  }
  field.remove();
  if (was instanceof HTMLElement) was.focus();
  return ok;
}

type CopyDeps = {
  readonly doc: Document;
  readonly stage: HTMLElement;
  readonly strings: Strings;
  /** The card on screen's target; null hides the button (no card, a link holder, an ended card). */
  target(): CopyTarget | null;
  /** The clipboard (writeText). */
  write(text: string): Promise<boolean>;
  /** The deck's one toast channel (Deck.notify). */
  notify(n: DeckNote, ms: number): void;
};

type CopyButton = {
  readonly button: HTMLButtonElement;
  /** The card on screen, or its state, changed: show or hide the button. */
  sync(): void;
  /** Copies `target` now, with its toast (the button, and kartka.share for a person with no panel). */
  copy(target: CopyTarget): Promise<boolean>;
};

export function copyButton(d: CopyDeps): CopyButton {
  const b = d.doc.createElement("button");
  b.type = "button";
  b.className = "copy";
  b.hidden = true;
  b.setAttribute("translate", "no");
  const words = (): void => b.setAttribute("aria-label", d.strings.t("copy"));
  words();
  d.strings.on(words);
  d.stage.append(b);

  const put = async (url: string, note: DeckNote): Promise<boolean> => {
    const ok = await d.write(url);
    d.notify(ok ? note : { key: "copyFailed" }, ok && note.action !== undefined ? NOTE_ACTION_MS : NOTE_MS);
    return ok;
  };
  const copy = (t: CopyTarget): Promise<boolean> =>
    t.name === "" || t.url === t.start
      ? put(t.url, { key: "copied" })
      : put(t.url, {
          key: "copiedAt",
          place: t.name,
          action: { key: "fromStart", run: () => void put(t.start, { key: "copiedStart" }) },
        });
  b.addEventListener("click", () => {
    const t = d.target();
    if (t !== null) void copy(t);
  });
  return {
    button: b,
    sync() {
      b.hidden = d.target() === null;
    },
    copy,
  };
}
