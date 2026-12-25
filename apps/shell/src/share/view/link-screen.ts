// The link screen (owner choices of 2026-12-24: «Ще раз» А «Екран у панелі», «Термін» А «Рядок і кнопка», «ПК» А
// «Поповер від кнопки»): ONE screen for one link, pushed in the panel after Create and on a tap of an Active links
// row. From the top:
// - who: the avatar, the name and "level · term"; after Create also "Link ready" and a check on the avatar;
// - share: the link in a read-only field (shown without its https://; any copy of it gives the whole link, and Enter
//   or the system's copy key on it copies as Copy does), Copy (the primary action; it reads "Copied" for a moment),
//   Send… and a QR button; the code opens in place under the buttons, so no button moves under the finger;
// - the term row: the ring, "6 days left" and "until 30 Dec, 14:00", one quiet Extend pill (Add an end for a link
//   with no end). Its steps (+1 / +7 / +30 days, No end; or 1 / 7 / 30 days) show only after a tap: inline under the
//   row on the phone, a small menu with the new end of each step on PC. After a step, "✓ Extended by 7 days" for a
//   moment;
// - a notice of a refusal (offline, session ended, too many actions, unavailable), when the host has one;
// - Revoke, last, in red: it asks in place (Keep, Revoke), and the red Revoke works only once the host arms it;
//   after Create, "Make another link" beside it;
// - "Created …", a small footer line, with "Opened N times" once the server counts them.
// On PC (the popover) Copy and Revoke read "Copy link" and "Revoke link" (owner, PC А).
//
// A pure render: plain data in (everything the screen shows, the words already formatted), intents out, no state, no
// fetch, no timer. The host renders again on every change of the data and gives the focus back by `data-k` (see
// LinkScreenData). `enter` names the one part that just changed, so only that part animates. The one thing the
// screen does on its own is to show the PC menu in the top layer once the screen is in the document (a popover can
// only open there) and to focus its first step when it just opened.

import type { PanelNotice } from "../../client/faults.ts";
import { qrSvg } from "../qr.ts";
import { avatar, capital, DAYS_KEY, glyph, leftWords, metaLine, type Level, type Term } from "./bits.ts";
import { button, el, icon, type Ui } from "./dom.ts";
import { notice } from "./notice.ts";

/** A step of Extend in days; 0 is No end. */
export type StepDays = 1 | 7 | 30 | 0;

/** One step as the host computed it: the new end it gives, and whether that end is past the server's bound. */
export type Step = {
  readonly days: StepDays;
  /** The new end ("31 Dec, 14:00"); null for No end. Shown in the PC menu. */
  readonly end: string | null;
  /** The new end is later than the server allows (now + 366 days): the PC menu reads "too far". */
  readonly far: boolean;
};

/** The short confirmation after a step: an end was set on a link with none, removed, or moved by N days. */
export type Ok = "set" | "removed" | 1 | 7 | 30;

/**
 * Revoke: idle; asking (the red Revoke shows but does not work yet); armed (it works; the host arms it
 * REVOKE_ARM_MS after the ask, decision 116); busy (the revoke is on its way).
 */
export type RevokePhase = "idle" | "ask" | "armed" | "busy";

/** The part that just changed, which animates on this render (and only on it). */
export type Enter = "fresh" | "copied" | "qr" | "steps" | "ok" | "ask";

export type LinkScreenData = {
  /** The PC popover: the steps are a menu, the sizes are for a mouse, rows light up under it. */
  readonly pc: boolean;
  readonly name: string;
  readonly level: Level;
  /** The minted link; "" if the host has none (then there is nothing to share and the share block is left out). */
  readonly url: string;
  /** When it was made ("23 Dec, 14:00"). */
  readonly created: string;
  /** How often it was opened, in words ("Opened 3 times"); null while the server does not say. */
  readonly opens: string | null;
  readonly term: Term;
  /** Right after Create: "Link ready", the check on the avatar, "Make another link". */
  readonly fresh: boolean;
  /** Copy reads "Copied". */
  readonly copied: boolean;
  /** The QR code shows under the buttons. */
  readonly qr: boolean;
  readonly extend: {
    /** The steps show. */
    readonly open: boolean;
    /** In order: 1, 7, 30 and 0 for a link with an end; 1, 7, 30 for a link with none. */
    readonly steps: readonly Step[];
    /** The current end's day ("30 Dec"): the PC menu's title "Extend from 30 Dec". Null with no end. */
    readonly from: string | null;
    /** The step whose request is on its way; the steps take no tap meanwhile. */
    readonly busy: StepDays | null;
    readonly ok: Ok | null;
    /** One calm line under the term row, worded by the host (the year's bound, an error). */
    readonly note: string | null;
  };
  readonly revoke: RevokePhase;
  /** A refusal of the last action here (extend, revoke), as the panel words it. */
  readonly notice: PanelNotice | null;
  readonly enter?: Enter | null;
};

/**
 * What the screen asks for. Focus keys (`data-k`) of its controls, for the host to give the focus back after a
 * render: url, copy, send, qr, ext, step:<days>, revoke, keep, yes, another.
 */
export type LinkScreenIntents = {
  /** Copy, or Enter on the link's field: the host copies, in the tap itself. */
  copy(): void;
  /** The link's field was copied by the system (its copy key, or the copy command of a fallback). */
  copied(): void;
  /** Send… shows only with it (a browser without a share sheet has none). */
  send?(): void;
  qr(open: boolean): void;
  /** The Extend pill, or the PC menu closed by Esc or a click outside it. */
  extend(open: boolean): void;
  step(days: StepDays): void;
  /** Revoke: the ask. */
  revoke(): void;
  keep(): void;
  /** The armed red Revoke. */
  confirm(): void;
  /** "Make another link", after Create. */
  another(): void;
  /** "Sign in again" of the session notice. */
  signIn(): void;
};

const keyed = <E extends HTMLElement>(e: E, k: string): E => {
  e.dataset["k"] = k;
  return e;
};
/** `cls` with `is-in` when `part` is the one that just changed. */
const enter = (cls: string, data: LinkScreenData, part: Enter): string => (data.enter === part ? `${cls} is-in` : cls);

function who(ui: Ui, data: LinkScreenData): HTMLElement {
  const box = el(ui.doc, "div", "su-id");
  const av = avatar(ui, data.name, "su-av su-av--lg");
  if (data.fresh) {
    const ok = el(ui.doc, "span", enter("su-av__ok", data, "fresh"));
    ok.append(icon(ui.doc, "check", "su-i"));
    av.append(ok);
  }
  const text = el(ui.doc, "div", "su-who");
  if (data.fresh) text.append(el(ui.doc, "span", "su-ready", ui.t("shareReady")));
  text.append(el(ui.doc, "b", "su-name", data.name), metaLine(ui, data.level, data.term, "su-line"));
  box.append(av, text);
  return box;
}

function share(ui: Ui, data: LinkScreenData, on: LinkScreenIntents): HTMLElement {
  const { doc } = ui;
  const box = el(doc, "div", data.qr ? "su-share is-qr" : "su-share");
  const url = keyed(el(doc, "input", "su-url"), "url");
  url.type = "text";
  url.readOnly = true;
  url.spellcheck = false;
  // Shown without its scheme; every copy of the field gives the whole link. The link goes in `.value` only: an
  // attribute is read aloud and seen by DOM snapshots and extensions.
  url.value = data.url.replace(/^https:\/\//, "");
  url.setAttribute("aria-label", ui.t("shareLink"));
  url.addEventListener("focus", () => url.select());
  url.addEventListener("copy", (e) => {
    if (e.clipboardData === null) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", data.url);
    on.copied();
  });
  url.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    on.copy();
  });

  const copy = keyed(
    button(
      doc,
      enter(data.copied ? "su-btn su-btn--primary su-copy is-done" : "su-btn su-btn--primary su-copy", data, "copied"),
    ),
    "copy",
  );
  const a = el(doc, "span", "su-swap__a");
  a.append(icon(doc, "copy", "su-i"), doc.createTextNode(ui.t(data.pc ? "shareCopyLink" : "shareCopy")));
  const b = el(doc, "span", "su-swap__b");
  b.append(icon(doc, "check", "su-i"), doc.createTextNode(ui.t("shareCopied")));
  (data.copied ? a : b).setAttribute("aria-hidden", "true");
  copy.append(a, b);
  copy.addEventListener("click", () => on.copy());

  const acts = el(doc, "div", "su-acts");
  acts.append(copy);
  if (on.send !== undefined) {
    const send = on.send;
    const s = keyed(button(doc, "su-btn su-btn--tonal"), "send");
    s.append(icon(doc, "share", "su-i"), doc.createTextNode(ui.t("shareSend")));
    s.addEventListener("click", () => send());
    acts.append(s);
  } else acts.classList.add("is-one");
  const qrb = keyed(button(doc, "su-btn su-btn--tonal su-qrb"), "qr");
  // One name and its state (a name that changed with the state would read twice).
  qrb.setAttribute("aria-expanded", String(data.qr));
  qrb.setAttribute("aria-label", ui.t("shareQr"));
  qrb.append(icon(doc, "qr", "su-i"), icon(doc, "x", "su-i"));
  qrb.addEventListener("click", () => on.qr(!data.qr));
  acts.append(qrb);
  box.append(url, acts);

  if (data.qr) {
    const qr = el(doc, "div", enter("su-qr", data, "qr"));
    const code = el(doc, "div", "su-qr__code");
    const svg = qrSvg(doc, data.url, ui.t("shareQr"));
    if (svg !== null) code.append(svg);
    qr.append(code, el(doc, "p", "su-qr__hint", ui.t("shareQrHint")));
    box.append(qr);
    // Just opened: into view, if the panel scrolls (the reshare mockup).
    if (data.enter === "qr") queueMicrotask(() => qr.isConnected && qr.scrollIntoView({ block: "nearest" }));
  }
  return box;
}

/** The words of a step: "+7 days" (or "7 days" for a link with no end), "No end". */
function stepWords(ui: Ui, days: StepDays, hasEnd: boolean): string {
  if (days === 0) return ui.t("shareNoEnd");
  const n = ui.t(DAYS_KEY[days]);
  return hasEnd ? ui.t("sharePlus", { time: n }) : n;
}

function okWords(ui: Ui, ok: Ok): string {
  if (ok === "set") return ui.t("shareEndAdded");
  if (ok === "removed") return ui.t("shareEndRemoved");
  return ui.t("shareExtendedBy", { time: ui.t(DAYS_KEY[ok]) });
}

/** The PC menu's keys: up and down (and Home, End) move between the steps, wrapping round. */
function menuKeys(menu: HTMLElement, e: KeyboardEvent): void {
  const items = [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")];
  const at = items.indexOf(menu.ownerDocument.activeElement as HTMLElement);
  const to =
    e.key === "ArrowDown"
      ? (at + 1) % items.length
      : e.key === "ArrowUp"
        ? (at - 1 + items.length) % items.length
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : -1;
  if (to < 0) return;
  e.preventDefault();
  items[to]?.focus();
}

function termRow(ui: Ui, data: LinkScreenData, on: LinkScreenIntents): HTMLElement {
  const { doc } = ui;
  const { term, extend: ext } = data;
  const hasEnd = term.left !== null;
  const box = el(doc, "div", term.soon ? "su-term is-soon" : "su-term");

  const row = el(doc, "div", "su-term__row");
  const g = el(doc, "span", enter("su-term__g", data, "ok"));
  g.append(glyph(ui, term));
  const words = el(doc, "div", "su-term__w");
  words.append(
    // It starts the block, so with a capital in every language ("ще 6 днів" in a row, "Ще 6 днів" here).
    el(doc, "b", "su-term__big", capital(leftWords(ui, term), ui.tag)),
    el(
      doc,
      "span",
      "su-term__sub",
      term.until === null ? ui.t("shareUntilRevoked") : ui.t("shareUntil", { date: term.until }),
    ),
  );
  const pillWords = ui.t(hasEnd ? "shareExtend" : "shareAddEnd");
  const pill = keyed(button(doc, "su-pill su-ext", pillWords), "ext");
  pill.setAttribute("aria-expanded", String(ext.open));
  if (ext.busy !== null) pill.setAttribute("aria-busy", "true");
  pill.addEventListener("click", () => on.extend(!ext.open));
  row.append(g, words, pill);
  box.append(row);

  if (ext.ok !== null) {
    const ok = el(doc, "p", enter("su-ok", data, "ok"));
    ok.append(icon(doc, "check", "su-i"), doc.createTextNode(okWords(ui, ext.ok)));
    box.append(ok);
  }

  const pick = (days: StepDays): void => {
    if (ext.busy === null) on.step(days);
  };
  if (ext.open && !data.pc) {
    const chips = el(doc, "div", enter("su-chips", data, "steps"));
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", pillWords);
    if (ext.busy !== null) chips.setAttribute("aria-disabled", "true");
    for (const s of ext.steps) {
      const c = keyed(button(doc, "su-chip", stepWords(ui, s.days, hasEnd)), `step:${s.days}`);
      if (ext.busy === s.days) c.setAttribute("aria-busy", "true");
      c.addEventListener("click", () => pick(s.days));
      chips.append(c);
    }
    box.append(chips);
  }
  if (ext.open && data.pc) box.append(menu(ui, data, on, pick));

  if (ext.note !== null) box.append(el(doc, "p", "su-note", ext.note));
  // Esc closes the steps first (on the phone; the PC menu closes itself), and the panel does not hear it.
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !ext.open || data.pc) return;
    e.preventDefault();
    e.stopPropagation();
    on.extend(false);
  });
  return box;
}

/** The PC menu of steps: a popover in the top layer, anchored under the pill by ui.css (nothing clips it). */
function menu(ui: Ui, data: LinkScreenData, on: LinkScreenIntents, pick: (days: StepDays) => void): HTMLElement {
  const { doc } = ui;
  const { term, extend: ext } = data;
  const hasEnd = term.left !== null;
  const m = el(doc, "div", enter("su-menu", data, "steps"));
  m.setAttribute("popover", "auto");
  m.setAttribute("role", "menu");
  m.setAttribute("aria-label", ui.t(hasEnd ? "shareExtend" : "shareAddEnd"));
  m.append(el(doc, "p", "su-menu__t", hasEnd ? ui.t("shareFromDate", { date: ext.from ?? "" }) : ui.t("shareFromNow")));
  for (const s of ext.steps) {
    const it = keyed(button(doc, s.days === 0 ? "su-mi su-mi--sep" : "su-mi"), `step:${s.days}`);
    it.setAttribute("role", "menuitem");
    const when = s.days === 0 ? ui.t("shareUntilRevoked") : s.far ? ui.t("shareOverYear") : (s.end ?? "");
    it.append(el(doc, "span", "", stepWords(ui, s.days, hasEnd)), el(doc, "span", "su-mi__d", when));
    it.addEventListener("click", () => pick(s.days));
    m.append(it);
  }
  m.addEventListener("keydown", (e) => {
    menuKeys(m, e);
    // The popover closes on Esc by itself; the panel must not hear it too.
    if (e.key === "Escape") e.stopPropagation();
  });
  // Closed by Esc or a click outside (a popover taken out of the document fires no toggle).
  m.addEventListener("toggle", (e) => {
    if ((e as ToggleEvent).newState === "closed") on.extend(false);
  });
  // A popover opens only in the document: the host puts the screen in it in the same task as the render.
  queueMicrotask(() => {
    if (!m.isConnected || typeof m.showPopover !== "function") return;
    m.showPopover();
    // Just opened, or drawn again while open after the focus went with the old menu: the first step.
    if (data.enter === "steps" || doc.activeElement === doc.body)
      m.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  });
  return m;
}

function foot(ui: Ui, data: LinkScreenData, on: LinkScreenIntents): HTMLElement {
  const { doc } = ui;
  const asking = data.revoke !== "idle";
  let cls = data.fresh ? "su-foot has-two" : "su-foot";
  if (asking) cls += " is-conf";
  const box = el(doc, "div", enter(cls, data, "ask"));
  const row = el(doc, "div", "su-foot__row");
  if (data.fresh) {
    const more = keyed(button(doc, "su-btn su-btn--plain"), "another");
    more.append(icon(doc, "plus", "su-i"), doc.createTextNode(ui.t("shareMore")));
    more.addEventListener("click", () => on.another());
    row.append(more);
  }
  const rv = keyed(button(doc, "su-btn su-btn--quiet"), "revoke");
  rv.append(icon(doc, "linkOff", "su-i"), doc.createTextNode(ui.t(data.pc ? "shareRevokeLink" : "shareRevoke")));
  rv.setAttribute("aria-label", ui.t("shareRevokeFor", { name: data.name }));
  rv.addEventListener("click", () => on.revoke());
  row.append(rv);
  box.append(row);
  if (!asking) return box;

  // The ask takes the row's place in the same cell: nothing below moves.
  row.setAttribute("inert", "");
  const ask = el(doc, "div", "su-ask");
  const keep = keyed(button(doc, "su-btn su-btn--tonal su-btn--sm", ui.t("shareKeep")), "keep");
  keep.disabled = data.revoke === "busy";
  keep.addEventListener("click", () => on.keep());
  const yes = keyed(button(doc, "su-btn su-btn--danger su-btn--sm su-yes", ui.t("shareRevoke")), "yes");
  yes.setAttribute("aria-label", ui.t("shareRevokeFor", { name: data.name }));
  // Before the host arms it, the red Revoke takes no tap and no key (decision 116: a tap aimed at the first
  // Revoke never lands on it); while it works, it is busy.
  if (data.revoke === "armed") yes.classList.add("is-armed");
  else yes.disabled = true;
  if (data.revoke === "busy") yes.setAttribute("aria-busy", "true");
  yes.addEventListener("click", () => {
    if (data.revoke === "armed") on.confirm();
  });
  const b = el(doc, "span", "su-ask__b");
  b.append(keep, yes);
  ask.append(el(doc, "span", "su-ask__q", ui.t("shareRevokeAsk")), b);
  box.append(ask);
  // Esc in the ask is Keep, and the panel does not hear it.
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || data.revoke === "busy") return;
    e.preventDefault();
    e.stopPropagation();
    on.keep();
  });
  return box;
}

/** The link screen of one link. */
export function linkScreen(ui: Ui, data: LinkScreenData, on: LinkScreenIntents): HTMLElement {
  const { doc } = ui;
  const root = el(doc, "section", data.fresh ? "su-ls is-fresh" : "su-ls");
  root.setAttribute("aria-label", ui.t("shareLinkFor", { name: data.name }));
  if (data.pc) root.dataset["pc"] = "";
  root.append(who(ui, data));
  if (data.url !== "") root.append(share(ui, data, on));
  root.append(termRow(ui, data, on));
  if (data.notice !== null) root.append(notice(data.notice, { doc, text: ui, onSignIn: () => on.signIn() }));
  const made = ui.t("shareCreated", { date: data.created });
  root.append(foot(ui, data, on), el(doc, "p", "su-created", data.opens === null ? made : `${made} · ${data.opens}`));
  return root;
}
