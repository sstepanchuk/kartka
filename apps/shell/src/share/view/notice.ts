// The share panel's notices (the share parts): one calm block with an icon, a title and a line, grey like every
// routine state (shell.css 1: colour has a job). "session" carries the one action, "Sign in again". The cap names
// the limit it hit (`max`): 100 for the card, 50 for one member's tokens (decision 120).

import { SHARE_LINKS_WORKING_MAX } from "@kartka/proto/share";
import type { PanelNotice } from "../../client/faults.ts";
import type { ShareKey, ShareText } from "../words.ts";
import { button, el, icon, type IconName } from "./dom.ts";

const PARTS: Readonly<Record<PanelNotice, readonly [IconName, ShareKey, ShareKey]>> = {
  offline: ["wifiOff", "shareOffline", "shareOfflineLine"],
  session: ["lock", "shareSession", "shareSessionLine"],
  rate: ["clock", "shareRate", "shareRateLine"],
  cap: ["linkOff", "shareCap", "shareCapLine"],
  unavailable: ["alert", "shareUnavailable", "shareUnavailableLine"],
};

type NoticeOptions = {
  readonly doc: Document;
  readonly text: ShareText;
  /** The limit the cap notice names: the list's `working_max` (default SHARE_LINKS_WORKING_MAX). */
  readonly max?: number;
  /** "Sign in again" of the session notice. */
  readonly onSignIn: () => void;
};

export function notice(kind: PanelNotice, o: NoticeOptions): HTMLElement {
  const { doc, text } = o;
  const [ic, title, line] = PARTS[kind];
  const root = el(doc, "div", "sp-note");
  root.dataset["kind"] = kind;
  const words = el(doc, "div");
  const max = new Intl.NumberFormat(text.tag).format(o.max ?? SHARE_LINKS_WORKING_MAX);
  words.append(el(doc, "b", "", text.t(title, { max })), el(doc, "p", "", text.t(line)));
  if (kind === "session") {
    const b = button(doc, "sp-note__btn", text.t("shareSignIn"));
    b.addEventListener("click", () => o.onSignIn());
    words.append(b);
  }
  root.append(icon(doc, ic), words);
  return root;
}
