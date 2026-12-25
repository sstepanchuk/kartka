// The share form (the share parts): the person's name, the access (View | Edit data), the expiry chips and the one
// primary button, Create. No fetch here: `onSubmit` gets `{person, level, expires_in?}`, and when it returns a
// promise the button is busy until it settles. The name is checked as the server checks it (checkPerson in
// apps/core/src/share-links.ts: trimmed, 1 to PERSON_MAX UTF-16 units); a refusal of the server comes back through
// `setError("refused")`. No `maxlength`: a cut paste would hide the "too long" error.

import { PERSON_MAX, type LinkLevel } from "@kartka/proto/share";
import type { ShareKey, ShareText } from "../words.ts";
import { button, el, icon, uid } from "./dom.ts";
import { DAY_MS } from "./format.ts";
import { radioGroup } from "./radio.ts";

type ExpiryChoice = "never" | "1d" | "7d" | "30d";
/** Every chip, in order; 7 days is the first choice. */
const EXPIRY_CHOICES: readonly ExpiryChoice[] = ["never", "1d", "7d", "30d"];
/** Seconds of each chip; Never sends no `expires_in`. */
const EXPIRES_IN: Readonly<Record<Exclude<ExpiryChoice, "never">, number>> = {
  "1d": DAY_MS / 1000,
  "7d": (7 * DAY_MS) / 1000,
  "30d": (30 * DAY_MS) / 1000,
};
const CHIP_KEY: Readonly<Record<ExpiryChoice, ShareKey>> = {
  never: "shareNever",
  "1d": "share1d",
  "7d": "share7d",
  "30d": "share30d",
};
const LEVELS: readonly LinkLevel[] = ["view", "data"];

export type ShareRequest = { person: string; level: LinkLevel; expires_in?: number };
type NameError = "empty" | "long" | "refused";

/** The name as the server takes it, or why not. */
function checkName(raw: string): { ok: true; person: string } | { ok: false; error: "empty" | "long" } {
  const person = raw.trim();
  if (person.length === 0) return { ok: false, error: "empty" };
  if (person.length > PERSON_MAX) return { ok: false, error: "long" };
  return { ok: true, person };
}

export type FormOptions = {
  readonly doc: Document;
  readonly text: ShareText;
  /** The form is busy until its promise settles. */
  readonly onSubmit: (req: ShareRequest) => Promise<void>;
};

type FormPart = {
  readonly el: HTMLFormElement;
  /** Shows an error under the name (null clears it). "refused" is the server's word on the name. */
  setError(error: NameError | null): void;
  /** A locked form (offline, session ended) keeps its values and sends nothing. */
  setLocked(on: boolean): void;
  /** Empties the name and clears the error; the access and the expiry stay. */
  reset(): void;
  /**
   * The card's names, newest first, e.g. once the list came in: chips under the field. Typing filters them (the start
   * of a word, any case); a tap fills the field. The row keeps its height when nothing matches, so nothing below moves.
   */
  setNames(names: readonly string[]): void;
  /** The button reads `label` and sends nothing ("Try again in 0:46"); null gives it back. */
  setWait(label: string | null): void;
  focus(): void;
};

const ERROR_KEY: Readonly<Record<NameError, ShareKey>> = {
  empty: "shareNameEmpty",
  long: "shareNameLong",
  refused: "shareNameRefused",
};

/** The form: View and 7 days first; the name's label is for screen readers only (the placeholder says it). */
export function form(o: FormOptions): FormPart {
  const { doc, text } = o;
  const root = el(doc, "form", "sp-form");
  root.noValidate = true;

  const nameId = uid("sp-name");
  const errId = uid("sp-err");
  const nameLbl = el(doc, "label", "sp-sr", text.t("shareName"));
  nameLbl.htmlFor = nameId;
  const field = el(doc, "input", "sp-field");
  field.id = nameId;
  field.type = "text";
  field.name = "person";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.setAttribute("enterkeyhint", "done");
  field.placeholder = text.t("shareNameHint");
  field.setAttribute("aria-describedby", errId);
  const err = el(doc, "p", "sp-err");
  err.id = errId;
  err.hidden = true;

  // The recent names: one row of chips, scrolled sideways, its height kept (`is-none` hides the chips, not the row).
  const recent = el(doc, "div", "sp-names");
  recent.setAttribute("role", "group");
  recent.setAttribute("aria-label", text.t("shareRecent"));
  let names: readonly string[] = [];
  const drawNames = (): void => {
    const q = field.value.trim().toLocaleLowerCase(text.tag);
    const shown = names.filter(
      (n) =>
        q === "" ||
        n
          .toLocaleLowerCase(text.tag)
          .split(/\s+/)
          .some((w) => w.startsWith(q)) ||
        n.toLocaleLowerCase(text.tag).startsWith(q),
    );
    const exact = shown.length === 1 && shown[0]!.toLocaleLowerCase(text.tag) === q;
    recent.replaceChildren(
      ...(exact ? [] : shown).map((n) => {
        const b = button(doc, "sp-name", n);
        b.addEventListener("click", () => {
          field.value = n;
          field.dispatchEvent(new Event("input"));
          field.focus();
        });
        return b;
      }),
    );
    recent.classList.toggle("is-none", recent.childElementCount === 0);
  };
  const setNames = (list: readonly string[]): void => {
    names = list;
    recent.hidden = list.length === 0;
    drawNames();
  };
  setNames([]);

  const accId = uid("sp-acc");
  const accLbl = el(doc, "p", "sp-lbl", text.t("shareAccess"));
  accLbl.id = accId;
  const access = radioGroup<LinkLevel>({
    doc,
    cls: "sp-seg",
    labelledBy: accId,
    options: LEVELS.map((value) => ({ value, label: text.t(value === "data" ? "shareEdit" : "shareView") })),
    value: "view",
  });
  access.el.prepend(el(doc, "span", "sp-seg__thumb"));

  const expId = uid("sp-exp");
  const expLbl = el(doc, "p", "sp-lbl", text.t("shareExpires"));
  expLbl.id = expId;
  const chips = radioGroup<ExpiryChoice>({
    doc,
    cls: "sp-chips",
    labelledBy: expId,
    options: EXPIRY_CHOICES.map((value) => ({ value, label: text.t(CHIP_KEY[value]) })),
    value: "7d",
  });

  const go = button(doc, "su-btn su-btn--primary sp-go");
  go.type = "submit";
  go.append(el(doc, "span", "sp-go__l", text.t("shareCreate")), el(doc, "span", "sp-go__b"));
  go.lastElementChild?.append(icon(doc, "spin", "su-i sp-spin"));
  const status = el(doc, "span", "sp-sr");
  status.setAttribute("role", "status");

  root.append(nameLbl, field, err, recent, accLbl, access.el, expLbl, chips.el, go, status);

  let busy = false;
  let locked = false;
  let shown: NameError | null = null;
  let tried = false;

  const setError = (e: NameError | null): void => {
    shown = e;
    err.hidden = e === null;
    err.textContent = e === null ? "" : text.t(ERROR_KEY[e], { max: String(PERSON_MAX) });
    if (e === null) field.removeAttribute("aria-invalid");
    else field.setAttribute("aria-invalid", "true");
  };
  const value = (): ShareRequest => {
    const level = access.value();
    const exp = chips.value();
    const req: ShareRequest = { person: field.value.trim(), level };
    if (exp !== "never") req.expires_in = EXPIRES_IN[exp];
    return req;
  };
  const setBusy = (on: boolean): void => {
    busy = on;
    go.classList.toggle("is-busy", on);
    if (on) {
      go.setAttribute("aria-disabled", "true");
      root.setAttribute("aria-busy", "true");
    } else {
      if (!locked && !waiting) go.removeAttribute("aria-disabled");
      root.removeAttribute("aria-busy");
    }
    status.textContent = on ? text.t("shareCreating") : "";
    field.readOnly = on || locked;
    access.lock(on || locked);
    chips.lock(on || locked);
  };

  let waiting = false;
  const goLabel = go.firstElementChild as HTMLElement;
  const setWait = (label: string | null): void => {
    waiting = label !== null;
    goLabel.textContent = label ?? text.t("shareCreate");
    go.classList.toggle("is-wait", waiting);
    if (waiting || locked) go.setAttribute("aria-disabled", "true");
    else if (!busy) go.removeAttribute("aria-disabled");
  };

  field.addEventListener("input", () => {
    drawNames();
    // "Too long" shows as soon as it is true; "empty" only after a try; a server refusal clears on any edit.
    const c = checkName(field.value);
    if (!c.ok && c.error === "long") setError("long");
    else if (!c.ok && tried) setError(c.error);
    else if (shown !== null) setError(null);
  });
  root.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy || locked || waiting) return;
    tried = true;
    const c = checkName(field.value);
    if (!c.ok) {
      setError(c.error);
      field.focus();
      return;
    }
    setError(null);
    setBusy(true);
    const idle = (): void => setBusy(false);
    void o.onSubmit({ ...value(), person: c.person }).then(idle, idle);
  });

  return {
    el: root,
    setError,
    setLocked: (on) => {
      locked = on;
      setBusy(busy);
      if (on) go.setAttribute("aria-disabled", "true");
    },
    reset: () => {
      field.value = "";
      tried = false;
      setError(null);
      drawNames();
    },
    setNames,
    setWait,
    focus: () => field.focus(),
  };
}
