// The cold-open loader (ARCHITECTURE 9.15 item 10).
// Text goes in with textContent only; nothing from the network, the URL or the bridge is ever parsed as markup (10.2
// rule 1). It words its keys through `Strings` (locale.ts, 9.15): English by default, and again in the phone's language
// when its table comes in. The chrome carries `translate="no"`: it is in the phone's language already, and the card
// stays translatable (Q5 a).

import { ENGLISH, type Strings } from "../locale.ts";
import { COLD_OFF_MS, GLYPH_OFF_MS, LATE_MS, LINE_MIN_MS, LOADER_MS } from "../timing.ts";

/**
 * The cold-open loader (decision 121: Д «Картка»): a small card glyph centred on the empty canvas, under the
 * card's box, `<div class="loader" aria-hidden="true">` first in the stage (#status says it for screen readers). On:
 * the stage gets `data-cold="wait"` and `aria-busy` (the card's box stays unseen and paints, opacity 0); the glyph shows after
 * LOADER_MS, and from LATE_MS a calm caption under it. Off (the first frame is ready, or an end screen takes the
 * page): `data-cold="in"`, the box fades in (200 ms), never waiting for the glyph, which stays LINE_MIN_MS at least
 * once it showed and then fades. The 2 px line stays for switches.
 */
export function loaderView(
  doc: Document,
  stage: Element,
  timer: (f: () => void, ms: number) => unknown = (f, ms) => setTimeout(f, ms),
  s: Strings = ENGLISH,
): (on: boolean) => void {
  const el = doc.createElement("div");
  el.className = "loader";
  el.setAttribute("aria-hidden", "true");
  // Its caption is in the phone's language already.
  el.setAttribute("translate", "no");
  const glyph = doc.createElement("i");
  glyph.append(doc.createElement("b"), doc.createElement("i"), doc.createElement("i"), doc.createElement("i"));
  const late = doc.createElement("p");
  el.append(glyph, late);
  stage.prepend(el);
  let run = 0;
  let wait = false;
  let at = 0;
  const later = (cls: string, ms: number, r: number): unknown =>
    timer(() => {
      if (r !== run) return;
      if (at === 0) at = Date.now();
      late.textContent = s.t("late");
      el.className = cls;
    }, ms);
  return (on) => {
    if (on === wait) return;
    wait = on;
    const r = ++run;
    stage.setAttribute("data-cold", on ? "wait" : "in");
    stage.toggleAttribute("aria-busy", on);
    if (on) {
      later("loader on", LOADER_MS, r);
      later("loader on late", LATE_MS, r);
      return;
    }
    // The box keeps its --bg until its fade, and the glyph's under it, have ended.
    const left = at === 0 ? 0 : Math.max(0, at + LINE_MIN_MS - Date.now());
    timer(() => r === run && stage.removeAttribute("data-cold"), Math.max(COLD_OFF_MS, left + GLYPH_OFF_MS));
    if (at === 0) return;
    timer(() => {
      if (r !== run) return;
      at = 0;
      el.className = "loader";
    }, left);
  };
}
