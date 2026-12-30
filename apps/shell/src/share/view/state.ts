// The share panel's state holder (decision 124; the owner's choices of 2026-12-24 and 25: «Ще раз» А «Екран у
// панелі», «Рядки» А, «Термін» А, «ПК» А). It holds the card's links and the panel's screens, asks the links client,
// owns every timer, and renders the views (form.ts, rows.ts, link-screen.ts) from its state on each change; the
// views are pure and give intents back. It knows the frame (panel.ts) only through ShareCtx: words, the head, copy,
// send, say, close.
//
// - The form first ("Share this card"): the name with chips of the card's recent names, View | Edit data, Never |
//   1 day | 7 days | 30 days, Create; "Active links n ›" under it. Never sends no `expires_in`.
// - Create pushes the link screen ("New link", Back to the form): Copy, Send…, QR, the term with Extend, Revoke,
//   "Make another link". A tap on a row of Active links pushes the same screen ("Link", Back to the list).
// - Active links: a row per working link, then the links that ended last in "Ended (n)".
// - Extend asks the server (`op: "extend"`, decision 122); its answer is the row shown. A new end past now + 366 days
//   is refused here, calmly, before any request. One request per tap and never a retry (the op has no request id).
// - Revoke asks in place; the red Revoke works REVOKE_ARM_MS after the ask (decision 116). After it: "Link for Ann
//   revoked", and the list.
// - Errors: one calm notice where the owner is (U3's linksNotice): offline, session ended (Sign in again), too many
//   actions (the countdown on Create), the cap (the list's own working_max), unavailable.
// - The count (item B26): once the first list is in, one request for how often each link opened the card; the link
//   screen shows it ("Opened 3 times", «Відкрито 3 рази»; decision 124) when it comes, and nothing until then, or
//   when it fails.
// Focus: after each render it goes back to the control it was on (`data-k`). A pushed screen takes it to its first
// action: Copy after Create; on PC the link's field from a row (pc А), on the phone Copy.

import {
  EXTEND_STEPS_S,
  SHARE_LINKS_WORKING_MAX,
  type ExtendStep,
  type LinkWire,
  type OpensWire,
} from "@kartka/proto/share";
import { linksNotice, type PanelNotice } from "../../client/faults.ts";
import type { LinksError } from "../links.ts";
import type { MountContent } from "../types.ts";
import { button, el, icon } from "./dom.ts";
import { form, type ShareRequest } from "./form.ts";
import { dateTime, DAY_MS, linkState, termOf } from "./format.ts";
import {
  linkScreen,
  type Enter,
  type LinkScreenIntents,
  type Ok,
  type RevokePhase,
  type Step,
  type StepDays,
} from "./link-screen.ts";
import { notice } from "./notice.ts";
import { linkRows, type RowsIntents } from "./rows.ts";

/** The longest life of a link from now, ms: the server's bound (decision 120). */
const YEAR_MS = 366 * DAY_MS;
/** A 429 without Retry-After waits this long, s. */
const RATE_WAIT_S = 60;
/** Chips of recent names, at most. */
const NAMES_MAX = 8;
/** The red Revoke works this long after the ask (decision 116), ms; share.css draws its veil for as long. */
export const REVOKE_ARM_MS = 500;
/** Copy reads "Copied" this long, ms. */
export const COPIED_MS = 2000;
/** "✓ Extended by 7 days" stays this long, ms. */
export const OK_MS = 2500;

type Screen = "form" | "list" | "link";

/** The route's step of each Extend choice (links.ts EXTEND_STEPS_S). */
const STEP_OF: Readonly<Record<1 | 7 | 30, ExtendStep>> = {
  1: EXTEND_STEPS_S[0],
  7: EXTEND_STEPS_S[1],
  30: EXTEND_STEPS_S[2],
};

/** The names of the card's links, newest first, each once (any case), at most NAMES_MAX. */
export function recentNames(links: readonly LinkWire[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of [...links].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))) {
    const key = l.person.trim().toLowerCase();
    if (key === "" || seen.has(key)) continue;
    seen.add(key);
    out.push(l.person.trim());
    if (out.length === NAMES_MAX) break;
  }
  return out;
}

/** "0:46" */
const clock = (s: number): string => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export const panelState: MountContent = (root, ctx) => {
  const { ui, pc } = ctx;
  /** A link's URL at the place the page asked to share (kartka.share, decision 130); as it is without one. */
  const placed = (url: string): string => (url === "" ? url : `${url}${ctx.card.at ?? ""}`);
  const { doc } = ui;
  const when = (): { now: number; tag: string } => ({ now: Date.now(), tag: ui.tag });
  let alive = true;

  // ------------------------------------------------------------------------------------------------- the state
  let links: LinkWire[] = [];
  let loaded = false;
  let max = SHARE_LINKS_WORKING_MAX;
  let endedMore = false;
  let endedOpen = false;
  let screen: Screen = "form";
  /** Where Back goes from the link screen. */
  let from: "form" | "list" = "form";
  /** The link on the link screen, and its screen's own state. */
  let id: string | null = null;
  let fresh = false;
  let copied = false;
  let qr = false;
  let ext: { open: boolean; busy: StepDays | null; ok: Ok | null; note: string | null } = {
    open: false,
    busy: null,
    ok: null,
    note: null,
  };
  let revoke: RevokePhase = "idle";
  const notes: Record<Screen, PanelNotice | null> = { form: null, list: null, link: null };
  /** How often each link opened the card, by id (a link it does not name: 0); null until it comes, or none. */
  let opens: OpensWire["opens"] = null;

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const after = (name: string, ms: number, f: () => void): void => {
    clearTimeout(timers.get(name));
    timers.set(
      name,
      setTimeout(() => {
        timers.delete(name);
        if (alive) f();
      }, ms),
    );
  };
  const stop = (name: string): void => {
    clearTimeout(timers.get(name));
    timers.delete(name);
  };

  const working = (): LinkWire[] => links.filter((l) => linkState(l, Date.now()) === "working");
  const current = (): LinkWire | undefined => links.find((l) => l.link_id === id);
  /**
   * The server's row over ours: what an answer leaves out (a revoke's url) stays, but the end, which an
   * answer leaves out when No end took it away (JSON has no `expires_at` then).
   */
  const put = (next: LinkWire): void => {
    links = links.map((l) => (l.link_id === next.link_id ? { ...l, expires_at: undefined, ...next } : l));
  };

  // ------------------------------------------------------------------------------------------------- the form
  const formNotes = el(doc, "div", "sp-notes");
  formNotes.setAttribute("role", "status");
  let formNote = "";
  const theForm = form({ doc, text: ui, onSubmit: (req) => create(req) });
  // A row like the list's own (one model of a row that opens a screen), with a tile for the icon and the count.
  const nav = button(doc, "su-row su-nav");
  nav.dataset["k"] = "nav";
  const navN = el(doc, "span", "su-row__sub");
  nav.append(
    icon(doc, "link"),
    el(doc, "span", "su-row__name", ui.t("shareActive")),
    navN,
    icon(doc, "chevron", "su-row__tail"),
  );
  nav.addEventListener("click", () => go("list", "push"));
  const formView = el(doc, "div", "su-view");
  formView.append(formNotes, theForm.el, nav);

  /** The form's own parts: the count, and its notice (the cap when the card is full), each only when it changed. */
  const drawForm = (): void => {
    const n = working().length;
    navN.textContent = loaded ? new Intl.NumberFormat(ui.tag).format(n) : "";
    const kind = notes.form ?? (loaded && n >= max ? "cap" : null);
    const key = kind === null ? "" : `${kind}:${max}`;
    if (key === formNote) return;
    formNote = key;
    formNotes.replaceChildren(
      ...(kind === null ? [] : [notice(kind, { doc, text: ui, max, onSignIn: () => ctx.signIn() })]),
    );
  };

  let wait = 0;
  const startWait = (seconds: number): void => {
    wait = Math.max(1, Math.round(seconds));
    const tick = (): void => {
      if (wait <= 0) {
        theForm.setWait(null);
        if (notes.form === "rate") notes.form = null;
        drawForm();
        return;
      }
      theForm.setWait(ui.t("shareRetryIn", { time: clock(wait) }));
      wait -= 1;
      after("wait", 1000, tick);
    };
    tick();
  };

  /** A refusal on the form: the name's own, else a notice (the session locks the form, too many actions waits). */
  const fail = (e: LinksError): void => {
    if (e.error === "invalid" && e.field === "person") return theForm.setError("refused");
    notes.form = linksNotice(e.error);
    if (e.error === "session") theForm.setLocked(true);
    if (e.error === "rate") startWait(e.retry_after ?? RATE_WAIT_S);
    drawForm();
  };

  const create = async (req: ShareRequest): Promise<void> => {
    notes.form = null;
    drawForm();
    const r = await ctx.links.create(req);
    if (!alive) return;
    if (!r.ok) return fail(r);
    links = [r.link, ...links.filter((l) => l.link_id !== r.link.link_id)];
    theForm.setNames(recentNames(links));
    show(r.link.link_id, true);
  };

  // ------------------------------------------------------------------------------------------------- rendering
  const stage = el(doc, "div", "su-stage");
  root.append(stage);

  const back = (): void => {
    if (screen === "link") {
      const was = id;
      id = null;
      go(from, "pop", from === "list" ? `row:${was}` : "nav");
    } else if (screen === "list") go("form", "pop", "nav");
  };
  const title = (): string =>
    ui.t(screen === "form" ? "shareSheet" : screen === "list" ? "shareActive" : fresh ? "shareNewLink" : "shareLink");

  /**
   * Renders the screen. `enter`: the one part of the link screen that just changed; `move`: a push or a pop of a
   * screen; `focus`: the `data-k` to focus after (default: the one that had the focus; null: none).
   */
  const draw = (enter: Enter | null = null, move: "push" | "pop" | null = null, focus?: string | null): void => {
    const a = doc.activeElement;
    const k =
      focus === undefined
        ? a instanceof HTMLElement && stage.contains(a)
          ? a.dataset["k"]
          : undefined
        : (focus ?? undefined);
    ctx.head(title(), screen === "form" ? null : back);
    let v: HTMLElement;
    if (screen === "form") {
      drawForm();
      v = formView;
    } else if (screen === "list") v = linkRows(ui, rowsData(), rowsOn);
    else v = linkScreen(ui, screenData(enter), screenOn);
    if (move !== null) {
      v.classList.remove("is-push", "is-pop");
      // Restart the entrance on the form, which is kept: a class after a reflow (no style write).
      void v.offsetWidth;
      v.classList.add(`is-${move}`);
      root.scrollTop = 0;
    }
    if (stage.firstChild !== v) stage.replaceChildren(v);
    if (k === undefined) return;
    const keyed = [...stage.querySelectorAll<HTMLElement>("[data-k]")];
    // The control it was on, else (it went with the change) the screen's first.
    (keyed.find((e) => e.dataset["k"] === k) ?? (move === null ? undefined : keyed[0]))?.focus();
  };
  const go = (to: Screen, move: "push" | "pop", focus?: string | null): void => {
    screen = to;
    draw(null, move, focus === undefined ? (to === "list" ? "" : null) : focus);
  };

  // ------------------------------------------------------------------------------------------------- the list
  const rowsData = (): Parameters<typeof linkRows>[1] => {
    const w = when();
    const ended = links.filter((l) => linkState(l, w.now) !== "working");
    return {
      pc,
      rows: loaded
        ? working().map((l) => ({ id: l.link_id, name: l.person, level: l.level, term: termOf(l, w) }))
        : notes.list === null
          ? null
          : [],
      ended: ended.map((l) => ({
        id: l.link_id,
        name: l.person,
        level: l.level,
        state: linkState(l, w.now) === "revoked" ? "revoked" : "expired",
      })),
      endedMore,
      endedOpen,
      notice: notes.list,
    };
  };
  const rowsOn: RowsIntents = {
    open: (lid) => show(lid, false),
    ended: (open) => void (endedOpen = open),
    signIn: () => ctx.signIn(),
  };

  // ------------------------------------------------------------------------------------------------- the link screen
  /** Pushes the link screen of `lid`: just made (from the form), or from a row. */
  const show = (lid: string, made: boolean): void => {
    for (const t of ["copied", "ok", "arm"]) stop(t);
    id = lid;
    fresh = made;
    copied = false;
    qr = false;
    ext = { open: false, busy: null, ok: null, note: null };
    revoke = "idle";
    notes.link = null;
    from = made ? "form" : "list";
    screen = "link";
    draw(made ? "fresh" : null, "push", made || !pc ? "copy" : "url");
  };

  const screenData = (enter: Enter | null): Parameters<typeof linkScreen>[1] => {
    const l = current()!;
    const w = when();
    const end = l.expires_at === undefined ? null : Date.parse(l.expires_at);
    const days: readonly StepDays[] = end === null ? [1, 7, 30] : [1, 7, 30, 0];
    const steps: Step[] = days.map((d) => {
      const to = d === 0 ? null : (end === null ? w.now : Math.max(end, w.now)) + d * DAY_MS;
      return { days: d, end: to === null ? null : dateTime(to, w), far: to !== null && to > w.now + YEAR_MS };
    });
    return {
      pc,
      name: l.person,
      level: l.level,
      url: placed(l.url ?? ""),
      created: dateTime(Date.parse(l.created_at), w),
      opens: opens === null ? null : ui.n("shareOpens", opens[l.link_id] ?? 0),
      term: termOf(l, w),
      fresh,
      copied,
      qr,
      extend: { ...ext, steps, from: end === null ? null : dateTime(end, w, false) },
      revoke,
      notice: notes.link,
      enter,
    };
  };

  /** "Copied" on the button for COPIED_MS, and said; `flashes` counts them (one copy, one Copied). */
  let flashes = 0;
  const flash = (): void => {
    flashes++;
    copied = true;
    draw("copied");
    ctx.say(ui.t("shareCopied"));
    after("copied", COPIED_MS, () => {
      copied = false;
      draw("copied");
    });
  };

  const step = async (days: StepDays): Promise<void> => {
    const l = current();
    if (l === undefined || ext.busy !== null) return;
    const w = when();
    const end = l.expires_at === undefined ? null : Date.parse(l.expires_at);
    let input: { link_id: string; expires_in: ExtendStep | null; from?: "now" };
    let to: number | null;
    if (days === 0) {
      if (end === null) return;
      input = { link_id: l.link_id, expires_in: null };
      to = null;
    } else {
      input =
        end === null
          ? { link_id: l.link_id, expires_in: STEP_OF[days], from: "now" }
          : { link_id: l.link_id, expires_in: STEP_OF[days] };
      to = (end === null ? w.now : Math.max(end, w.now)) + days * DAY_MS;
    }
    // Past the server's bound: a calm line, no request, no change.
    if (to !== null && to > w.now + YEAR_MS) {
      ext = { ...ext, note: ui.t("shareYearMax") };
      return draw();
    }
    ext = { ...ext, busy: days, note: null };
    notes.link = null;
    draw();
    const r = await ctx.links.extend(input);
    if (!alive) return;
    ext = { ...ext, busy: null };
    if (!r.ok) {
      // The route's own 366 days (its clock is the truth): the same calm line.
      if (r.error === "invalid" && r.field === "expires_in") ext = { ...ext, note: ui.t("shareYearMax") };
      else notes.link = linksNotice(r.error);
      draw();
      // The row changed meanwhile (`from` no longer fits its end) or the link ended (404): the list again.
      if ((r.error === "invalid" && r.field === "from") || (r.error === "unavailable" && r.status === 404))
        void reload();
      return;
    }
    put(r.link);
    const ne = r.link.expires_at === undefined ? null : Date.parse(r.link.expires_at);
    ext = { open: false, busy: null, ok: end === null ? "set" : days === 0 ? "removed" : days, note: null };
    ctx.say(ne === null ? ui.t("shareEndRemoved") : ui.t("shareExtended", { date: dateTime(ne, when()) }));
    draw("ok", null, "ext");
    after("ok", OK_MS, () => {
      ext = { ...ext, ok: null };
      draw();
    });
  };

  const confirm = async (): Promise<void> => {
    const l = current();
    if (l === undefined || revoke !== "armed") return;
    revoke = "busy";
    notes.link = null;
    draw();
    const r = await ctx.links.revoke(l.link_id);
    if (!alive) return;
    if (!r.ok) {
      revoke = "idle";
      notes.link = linksNotice(r.error);
      draw(null, null, "revoke");
      // The route knows no such link (404): the list again; the screen goes if the link no longer works.
      if (r.error === "unavailable" && r.status === 404) void reload();
      return;
    }
    put(r.link);
    revoke = "idle";
    ctx.say(ui.t("shareRevokedFor", { name: l.person }));
    // To the list: the link is in its ended group now.
    id = null;
    go("list", "pop", "");
  };

  /**
   * Copy or Send, with the screen's link field as the fallback. The copy command's `copy` event on that field says
   * Copied itself (the field's `copied` intent), so a "copied" said already in this call is not said again.
   */
  const copyBy = async (how: (url: string, field: HTMLInputElement | null) => Promise<string>): Promise<void> => {
    const got = current()?.url;
    if (got === undefined) return;
    const url = placed(got);
    const was = flashes;
    const r = await how(url, root.querySelector<HTMLInputElement>('[data-k="url"]'));
    if (alive && r === "copied" && flashes === was) flash();
  };

  const screenOn: LinkScreenIntents = {
    // In the tap itself (Safari's activation): no await before the copy.
    copy: () => void copyBy(ctx.copy),
    copied: () => flash(),
    qr: (open) => {
      qr = open;
      draw(open ? "qr" : null);
    },
    extend: (open) => {
      if (ext.open === open) return;
      ext = { ...ext, open, note: null };
      draw(open ? "steps" : null, null, open ? undefined : "ext");
    },
    step: (days) => void step(days),
    revoke: () => {
      revoke = "ask";
      draw("ask", null, "keep");
      after("arm", REVOKE_ARM_MS, () => {
        if (revoke !== "ask") return;
        revoke = "armed";
        draw();
      });
    },
    keep: () => {
      stop("arm");
      revoke = "idle";
      draw(null, null, "revoke");
    },
    confirm: () => void confirm(),
    another: () => {
      theForm.reset();
      id = null;
      fresh = false;
      go("form", "pop", null);
      theForm.focus();
    },
    signIn: () => ctx.signIn(),
  };
  const send = ctx.send;
  if (send !== null) screenOn.send = () => void copyBy(send);

  // ------------------------------------------------------------------------------------------------- the list again
  const take = (r: { links: readonly LinkWire[]; ended_more: boolean; working_max: number }): void => {
    links = [...r.links];
    max = r.working_max;
    endedMore = r.ended_more;
    loaded = true;
    notes.list = null;
    theForm.setNames(recentNames(links));
  };
  /** The list again from the route (after a refusal that says our row is old); a link screen whose link ended goes. */
  const reload = async (): Promise<void> => {
    const r = await ctx.links.list();
    if (!alive || !r.ok) return;
    take(r);
    const l = current();
    if (screen === "link" && (l === undefined || linkState(l, Date.now()) !== "working")) {
      id = null;
      return go("list", "pop", "");
    }
    draw();
  };

  // ------------------------------------------------------------------------------------------------- the first list
  if (doc.defaultView?.navigator.onLine === false) notes.form = "offline";
  draw();
  void ctx.links.list().then((r) => {
    if (!alive) return;
    if (!r.ok) {
      fail(r);
      notes.list = linksNotice(r.error);
    } else {
      if (notes.form === "offline") notes.form = null;
      take(r);
      // The count after the list, which never waits for it: one request per open.
      void ctx.links.opens().then((o) => {
        if (!alive || !o.ok) return;
        opens = o.opens;
        if (screen === "link") draw();
      });
    }
    draw();
  });

  return {
    // On PC the name (pc А: Tab goes on from it); on the phone the frame's close (no keyboard pops up).
    focus: () => (pc ? theForm.el.querySelector("input") : null),
    back: () => {
      if (screen === "form") return false;
      back();
      return true;
    },
    unmount: () => {
      alive = false;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
};
