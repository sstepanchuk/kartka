// Active links (owner choice «Рядки» А «Шеврон ›», 2026-12-24): each working link is ONE button that opens its link
// screen. It shows the avatar, the name, "level · term", the term ring (a status only, never a button of its own) and
// a quiet ›. No Copy in the row: Copy is one tap further, on the link screen. On PC the row lights up under the mouse.
// Before the first list: three grey rows. Under the working links, the links that ended last in "Ended (n)", a
// native disclosure, closed at first: dimmed rows with no action ("View · Revoked"), and a line when the card keeps
// more of them than the list holds.
//
// A pure render: plain data in, intents out, no state. The host renders the list again when its links change and
// finds a row again by its `data-k` ("row:<id>"), to give the focus back after the link screen.

import type { PanelNotice } from "../../client/faults.ts";
import { avatar, glyph, levelWords, metaLine, type Level, type Term } from "./bits.ts";
import { button, el, icon, uid, type Ui } from "./dom.ts";
import { notice } from "./notice.ts";

/** One working link of the list. */
export type RowData = {
  readonly id: string;
  readonly name: string;
  readonly level: Level;
  readonly term: Term;
};

/** One ended link: revoked or expired. */
export type EndedRow = {
  readonly id: string;
  readonly name: string;
  readonly level: Level;
  readonly state: "revoked" | "expired";
};

export type RowsData = {
  /** The PC popover's sizes (40 px targets, hover); otherwise the phone's. */
  readonly pc: boolean;
  /** The working links, in the order to show (newest first); null while the first list is on its way. */
  readonly rows: readonly RowData[] | null;
  /** The links that ended last, newest first. */
  readonly ended: readonly EndedRow[];
  /** The card keeps more ended links than these. */
  readonly endedMore: boolean;
  /** The ended group is open. */
  readonly endedOpen: boolean;
  /** A refusal of the list (the first one failed, a revoke's reload), as the panel words it. */
  readonly notice: PanelNotice | null;
};

export type RowsIntents = {
  /** A tap on a row: open its link screen. */
  open(id: string): void;
  /** The ended group opened or closed. */
  ended(open: boolean): void;
  /** "Sign in again" of the session notice. */
  signIn(): void;
};

function row(ui: Ui, r: RowData, on: RowsIntents): HTMLLIElement {
  const b = button(ui.doc, "su-row");
  b.dataset["k"] = `row:${r.id}`;
  // Its name says what it does; its "level · term" line describes it.
  b.setAttribute("aria-label", ui.t("shareOpenFor", { name: r.name }));
  const sub = metaLine(ui, r.level, r.term, "su-row__sub");
  sub.id = uid("su-row");
  b.setAttribute("aria-describedby", sub.id);
  const main = el(ui.doc, "span", "su-row__main");
  main.append(el(ui.doc, "span", "su-row__name", r.name), sub);
  const ring = el(ui.doc, "span", r.term.soon ? "su-row__ring is-soon" : "su-row__ring");
  ring.setAttribute("aria-hidden", "true");
  ring.append(glyph(ui, r.term));
  b.append(avatar(ui, r.name, "su-av"), main, ring, icon(ui.doc, "chevron", "su-row__tail"));
  b.addEventListener("click", () => on.open(r.id));
  const li = el(ui.doc, "li");
  li.append(b);
  return li;
}

function endedRow(ui: Ui, r: EndedRow): HTMLLIElement {
  const li = el(ui.doc, "li", "su-row is-ended");
  const main = el(ui.doc, "span", "su-row__main");
  main.append(
    el(ui.doc, "span", "su-row__name", r.name),
    el(
      ui.doc,
      "span",
      "su-row__sub",
      `${levelWords(ui, r.level)} · ${ui.t(r.state === "revoked" ? "shareRevoked" : "shareExpired")}`,
    ),
  );
  li.append(avatar(ui, r.name, "su-av"), main);
  return li;
}

/** The list of working links, the grey rows while it loads, or "No active links."; then the ended group. */
export function linkRows(ui: Ui, data: RowsData, on: RowsIntents): HTMLElement {
  const { doc } = ui;
  const root = el(doc, "div", "su-rows");
  if (data.pc) root.dataset["pc"] = "";
  if (data.notice !== null) root.append(notice(data.notice, { doc, text: ui, onSignIn: () => on.signIn() }));
  if (data.rows === null) {
    root.setAttribute("aria-busy", "true");
    const sk = el(doc, "ul", "su-rows__list su-sk");
    sk.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 3; i++) sk.append(el(doc, "li", "su-row"));
    root.append(sk, el(doc, "p", "sp-sr", ui.t("shareLoading")));
    return root;
  }
  if (data.rows.length === 0) {
    const empty = el(doc, "div", "su-empty");
    empty.append(
      icon(doc, "link", "su-i"),
      el(doc, "b", "", ui.t("shareEmpty")),
      el(doc, "p", "", ui.t("shareEmptyLine")),
    );
    root.append(empty);
  } else {
    const list = el(doc, "ul", "su-rows__list");
    list.setAttribute("aria-label", ui.t("shareActive"));
    for (const r of data.rows) list.append(row(ui, r, on));
    root.append(list);
  }
  if (data.ended.length > 0) {
    const box = el(doc, "details", "su-ended");
    box.open = data.endedOpen;
    const head = el(doc, "summary", "su-ended__t");
    head.dataset["k"] = "ended";
    head.append(
      el(doc, "span", "", ui.t("shareEnded", { n: String(data.ended.length) })),
      icon(doc, "chevron", "su-i"),
    );
    const list = el(doc, "ul", "su-rows__list");
    for (const r of data.ended) list.append(endedRow(ui, r));
    box.append(head, list);
    if (data.endedMore) box.append(el(doc, "p", "su-fine", ui.t("shareEndedMore")));
    box.addEventListener("toggle", () => {
      if (box.open !== data.endedOpen) on.ended(box.open);
    });
    root.append(box);
  }
  return root;
}
