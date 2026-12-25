// The share form (src/share/view/form.ts) and its radio groups (radio.ts): the name check as the server's, the
// server's refusal, the busy Create, the request it sends, the recent names, and the keyboard of the access control
// and the chips.
import { PERSON_MAX } from "@kartka/proto/share";
import { afterEach, describe, expect, it, vi } from "vitest";
import { form, type FormOptions, type ShareRequest } from "../../src/share/view/form.ts";
import { SHARE_ENGLISH } from "../../src/share/words.ts";

function rig(over: Partial<FormOptions> = {}) {
  const sent: ShareRequest[] = [];
  const part = form({
    doc: document,
    text: SHARE_ENGLISH,
    onSubmit: (r) => (sent.push(r), Promise.resolve()),
    ...over,
  });
  document.body.replaceChildren(part.el);
  const field = part.el.querySelector<HTMLInputElement>(".sp-field")!;
  const err = part.el.querySelector<HTMLElement>(".sp-err")!;
  const go = part.el.querySelector<HTMLButtonElement>(".sp-go")!;
  const seg = [...part.el.querySelectorAll<HTMLButtonElement>(".sp-seg__opt")];
  const chips = [...part.el.querySelectorAll<HTMLButtonElement>(".sp-chips__opt")];
  const type = (v: string): void => {
    field.value = v;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const submit = (): void => void part.el.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  const key = (target: HTMLElement, k: string): void =>
    void target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  const checked = (list: HTMLButtonElement[]): string[] =>
    list.filter((b) => b.getAttribute("aria-checked") === "true").map((b) => b.textContent ?? "");
  const tabbable = (list: HTMLButtonElement[]): string[] =>
    list.filter((b) => b.tabIndex === 0).map((b) => b.textContent ?? "");
  const busy = (): boolean => go.classList.contains("is-busy");
  return { part, sent, field, err, go, seg, chips, type, submit, key, checked, tabbable, busy };
}

afterEach(() => void vi.useRealTimers());

describe("form: the parts and their first values", () => {
  it("a named field, View | Edit data, the four chips, Create; View and 7 days first", () => {
    const r = rig();
    // The name's label is for screen readers only: the placeholder says it.
    const label = r.part.el.querySelector("label")!;
    expect([label.htmlFor, label.className, label.textContent, r.field.placeholder]).toEqual([
      r.field.id,
      "sp-sr",
      "Name",
      "Who is it for?",
    ]);
    expect(r.field.getAttribute("aria-describedby")).toBe(r.err.id);
    expect(r.field.hasAttribute("maxlength")).toBe(false);
    expect(r.seg.map((b) => b.textContent)).toEqual(["View", "Edit data"]);
    expect(r.chips.map((b) => b.textContent)).toEqual(["Never", "1 day", "7 days", "30 days"]);
    expect([r.checked(r.seg), r.checked(r.chips)]).toEqual([["View"], ["7 days"]]);
    for (const g of r.part.el.querySelectorAll("[role=radiogroup]"))
      expect(g.getAttribute("aria-labelledby")).toMatch(/^sp-/);
    expect(r.go.type).toBe("submit");
    r.type("Ann");
    r.submit();
    expect(r.sent).toEqual([{ person: "Ann", level: "view", expires_in: 604_800 }]);
  });
});

describe("form: the recent names", () => {
  it("none: no row; then one chip a name, filtered by the start of a word as it is typed", () => {
    const r = rig();
    const row = r.part.el.querySelector<HTMLElement>(".sp-names")!;
    expect([row.hidden, row.getAttribute("role"), row.getAttribute("aria-label")]).toEqual([
      true,
      "group",
      "Recent names",
    ]);
    r.part.setNames(["Maria Ivanova", "Mom", "Ben"]);
    const names = () => [...row.querySelectorAll(".sp-name")].map((b) => b.textContent);
    expect([row.hidden, names()]).toEqual([false, ["Maria Ivanova", "Mom", "Ben"]]);
    r.type("iv");
    expect(names()).toEqual(["Maria Ivanova"]);
    r.type("x");
    // Nothing matches: the row keeps its height (the class hides the chips, not the row).
    expect([names(), row.hidden, row.classList.contains("is-none")]).toEqual([[], false, true]);
  });

  it("a tap fills the field and focuses it; the exact name hides its own chip", () => {
    const r = rig();
    r.part.setNames(["Mom", "Ben"]);
    r.part.el.querySelector<HTMLButtonElement>(".sp-name")!.click();
    expect([r.field.value, document.activeElement]).toEqual(["Mom", r.field]);
    expect(r.part.el.querySelectorAll(".sp-name")).toHaveLength(0);
  });
});

describe("form: the name check", () => {
  it("empty or only spaces: the error, aria-invalid, the focus, and nothing sent", () => {
    const r = rig();
    for (const v of ["", "   \t "]) {
      r.type(v);
      r.submit();
      expect([r.err.hidden, r.err.textContent, r.field.getAttribute("aria-invalid")]).toEqual([
        false,
        "Enter a name.",
        "true",
      ]);
      expect(document.activeElement).toBe(r.field);
    }
    expect(r.sent).toEqual([]);
  });

  it("too long shows as it is typed; 64 units after the trim pass; the name goes trimmed", () => {
    const r = rig();
    r.type("x".repeat(PERSON_MAX + 1));
    expect([r.err.hidden, r.err.textContent]).toEqual([false, "Use at most 64 characters."]);
    r.submit();
    expect(r.sent).toEqual([]);
    r.type(`  ${"x".repeat(PERSON_MAX)}  `);
    expect(r.err.hidden).toBe(true);
    expect(r.field.hasAttribute("aria-invalid")).toBe(false);
    r.submit();
    expect(r.sent).toEqual([{ person: "x".repeat(PERSON_MAX), level: "view", expires_in: 604_800 }]);
  });

  it("before a try, an empty field shows no error; after one, the error follows the typing", () => {
    const r = rig();
    r.type("a");
    r.type("");
    expect(r.err.hidden).toBe(true);
    r.submit();
    expect(r.err.hidden).toBe(false);
    r.type("Ann");
    expect(r.err.hidden).toBe(true);
  });

  it("the server's refusal shows until the name changes", () => {
    const r = rig();
    r.type("Ann\u2028");
    r.part.setError("refused");
    expect([r.err.textContent, r.field.getAttribute("aria-invalid")]).toEqual([
      "This name can’t be used. Try another.",
      "true",
    ]);
    r.type("Ann");
    expect(r.err.hidden).toBe(true);
    r.part.setError("long");
    r.part.setError(null);
    expect([r.err.hidden, r.err.textContent]).toEqual([true, ""]);
  });
});

describe("form: Create", () => {
  it("sends the choices; Never sends no expires_in", () => {
    const r = rig();
    r.type("Mom");
    r.seg[1]!.click();
    r.chips[0]!.click();
    r.submit();
    expect(r.sent).toEqual([{ person: "Mom", level: "data" }]);
    expect("expires_in" in r.sent[0]!).toBe(false);
  });

  it("busy while the promise of onSubmit runs: one cell, aria-disabled, a second submit ignored, the choices locked", async () => {
    let done!: () => void;
    const calls: ShareRequest[] = [];
    const r = rig({ onSubmit: (req) => (calls.push(req), new Promise<void>((res) => (done = res))) });
    r.type("Ann");
    r.submit();
    expect([r.busy(), r.go.getAttribute("aria-disabled"), r.part.el.getAttribute("aria-busy")]).toEqual([
      true,
      "true",
      "true",
    ]);
    expect(r.part.el.querySelector("[role=status]")?.textContent).toBe("Creating the link…");
    expect(r.field.readOnly).toBe(true);
    r.submit();
    r.seg[1]!.click();
    expect(r.checked(r.seg)).toEqual(["View"]);
    expect(calls).toHaveLength(1);
    // Both labels stay in the button: its width does not change.
    expect([...r.go.children].map((c) => c.className)).toEqual(["sp-go__l", "sp-go__b"]);
    done();
    await Promise.resolve();
    await Promise.resolve();
    expect([r.busy(), r.go.hasAttribute("aria-disabled"), r.field.readOnly]).toEqual([false, false, false]);
  });

  it("a rejected promise ends the busy state too; the caller words the error", async () => {
    const r = rig({ onSubmit: () => Promise.reject(new Error("refused")) });
    r.type("Ann");
    r.submit();
    expect(r.busy()).toBe(true);
    await new Promise((res) => setTimeout(res, 0));
    expect(r.busy()).toBe(false);
  });

  it("a locked form (offline) sends nothing and keeps its choices", () => {
    const r = rig();
    r.type("Ann");
    r.part.setLocked(true);
    r.submit();
    r.chips[3]!.click();
    expect([r.sent.length, r.checked(r.chips)[0], r.go.getAttribute("aria-disabled")]).toEqual([0, "7 days", "true"]);
    r.part.setLocked(false);
    r.submit();
    expect(r.sent).toHaveLength(1);
  });

  it("reset empties the name and the error, and keeps the access and the expiry", () => {
    const r = rig();
    r.seg[1]!.click();
    r.submit();
    r.part.reset();
    expect([r.field.value, r.err.hidden, r.checked(r.seg)]).toEqual(["", true, ["Edit data"]]);
  });
});

describe("form: the keyboard of the radio groups", () => {
  it("access: one tab stop; the arrows move the focus and the choice together, and wrap", () => {
    const r = rig();
    expect(r.tabbable(r.seg)).toEqual(["View"]);
    r.seg[0]!.focus();
    r.key(r.seg[0]!, "ArrowRight");
    expect([r.checked(r.seg), r.tabbable(r.seg), document.activeElement]).toEqual([
      ["Edit data"],
      ["Edit data"],
      r.seg[1],
    ]);
    expect(r.seg[0]!.parentElement?.dataset["i"]).toBe("1");
    r.key(r.seg[1]!, "ArrowRight");
    expect([r.checked(r.seg), document.activeElement]).toEqual([["View"], r.seg[0]]);
    r.key(r.seg[0]!, "ArrowLeft");
    expect(r.checked(r.seg)).toEqual(["Edit data"]);
    r.key(r.seg[1]!, "ArrowUp");
    expect(r.checked(r.seg)).toEqual(["View"]);
  });

  it("chips: Home and End, Down and Up; other keys do nothing", () => {
    const r = rig();
    r.chips[2]!.focus();
    r.key(r.chips[2]!, "End");
    expect([r.checked(r.chips), document.activeElement]).toEqual([["30 days"], r.chips[3]]);
    r.key(r.chips[3]!, "Home");
    expect([r.checked(r.chips), r.tabbable(r.chips)]).toEqual([["Never"], ["Never"]]);
    r.key(r.chips[0]!, "ArrowDown");
    expect(r.checked(r.chips)).toEqual(["1 day"]);
    r.key(r.chips[1]!, "ArrowUp");
    expect(r.checked(r.chips)).toEqual(["Never"]);
    const e = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    r.chips[0]!.dispatchEvent(e);
    expect([e.defaultPrevented, r.checked(r.chips)]).toEqual([false, ["Never"]]);
  });
});
