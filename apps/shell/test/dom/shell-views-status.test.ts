// #status (shell/views/status-view.ts statusView): the card's state in words, by the selectors of client/card-state.ts,
// in the language of the strings; html[data-state]; an end screen's one button.
import { describe, expect, it, vi } from "vitest";
import { statusView } from "../../src/shell/views/status-view.ts";
import type { Strings } from "../../src/shell/locale.ts";
import { EN, STATUS_TEXT } from "../../src/shell/strings.ts";
import { START, type CardState, type EndScreen } from "../../src/client/card-state.ts";
import type { CardEnd } from "../../src/client/faults.ts";
import type { ArtifactId } from "@kartka/proto/ids";

const ID = "abc123def456";

describe("statusView", () => {
  // The cards of the statusView cases (client/hooks.ts CardView).
  const linkCard = { id: ID as ArtifactId, holder: "link" } as const;
  const ownerCard = { id: "recipes00001" as ArtifactId, holder: "owner" } as const;
  const viaCard = { id: "recipes00001" as ArtifactId, holder: "via" } as const;
  const ended = (end: CardEnd, screen: EndScreen): CardState => ({ kind: "ended", end, screen });

  it("statusView writes words, never markup, and hides with nothing to say", () => {
    const el = document.createElement("p");
    const strings: Strings = {
      t: (k) => (k === "loading" ? "<b>x</b>" : EN[k]),
      tag: "en",
      settled: true,
      on: () => {},
    };
    const show = statusView(el, { strings });
    show(START, linkCard);
    expect(el.textContent).toBe("<b>x</b>");
    expect([...el.children].map((c) => c.tagName)).toEqual(["SPAN"]);
    expect(el.querySelector("b")).toBeNull();
    expect(el.hidden).toBe(false);
    show({ kind: "live", level: "data" }, linkCard);
    expect([el.hidden, el.textContent]).toEqual([true, ""]);
  });

  it("statusView adds the one button only on the session screen with an action; the next state takes it away", () => {
    const el = document.createElement("p");
    const run = vi.fn();
    const show = statusView(el, { action: run });
    show(ended("expired", "session"), ownerCard);
    expect(el.textContent).toBe("Session ended. Sign in to open this card again. Sign in again");
    // One span per sentence, the title first; the button last.
    expect([...el.children].map((c) => c.tagName)).toEqual(["SPAN", "SPAN", "BUTTON"]);
    el.querySelector("button")!.click();
    expect(run).toHaveBeenCalledTimes(1);
    show(START, ownerCard);
    expect(el.querySelector("button")).toBeNull();
    statusView(el)(ended("expired", "session"), ownerCard);
    expect(el.querySelector("button")).toBeNull();
  });

  it("statusView: the owner's member end says the words of a refused switch, with Open as member to /open/<id>", () => {
    const el = document.createElement("p");
    const root = document.createElement("html");
    const open = vi.fn();
    const show = statusView(el, { action: () => {}, open, root });
    show(ended("revoked", "member"), viaCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual([
      "link",
      "This card is not open through links. Open as member",
    ]);
    expect([...el.children].map((c) => c.tagName)).toEqual(["SPAN", "BUTTON"]);
    el.querySelector("button")!.click();
    expect(open).toHaveBeenCalledWith("/open/recipes00001");
    // Without an `open`, or with no card, no button.
    statusView(el)(ended("revoked", "member"), viaCard);
    expect([el.textContent, el.querySelector("button")]).toEqual(["This card is not open through links.", null]);
    statusView(el, { open })(ended("revoked", "member"), { id: null, holder: "via" });
    expect(el.querySelector("button")).toBeNull();
  });

  it("statusView words the state's keys from the table and sets html[data-state]", () => {
    const el = document.createElement("p");
    const root = document.createElement("html");
    const show = statusView(el, { root });
    show(START, linkCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual(["loading", "Loading…"]);
    show({ kind: "offline", level: null }, linkCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual(["offline", STATUS_TEXT.offline]);
    show({ kind: "failing" }, linkCard);
    expect(root.getAttribute("data-state")).toBe("net");
    show({ kind: "unloadable", level: null }, linkCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual(["net", STATUS_TEXT.unloadable]);
    // A link holder also reads whom to ask, the owner does not.
    show(ended("revoked", "gone"), linkCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual([
      "link",
      `${STATUS_TEXT.gone} ${STATUS_TEXT.goneAsk}`,
    ]);
    show(ended("invalid", "gone"), ownerCard);
    expect([root.getAttribute("data-state"), el.textContent]).toEqual(["link", STATUS_TEXT.gone]);
    show(ended("expired", "session"), ownerCard);
    expect(root.getAttribute("data-state")).toBe("session");
    show({ kind: "live", level: "data" }, linkCard);
    expect([root.getAttribute("data-state"), el.hidden]).toEqual(["live", true]);
    // "Offline" of a card that had `welcome` is the toast's: the line hides, the state stays (9.13 item 7).
    show({ kind: "offline", level: "data" }, linkCard);
    expect([root.getAttribute("data-state"), el.hidden, el.textContent]).toEqual(["offline", true, ""]);
  });

  it("statusView gives No connection its line and Try again (with a retry); the same words again build nothing", () => {
    const el = document.createElement("p");
    const retry = vi.fn();
    const show = statusView(el, { retry });
    show({ kind: "failing" }, linkCard);
    expect(el.textContent).toBe("No connection. Check your internet connection. Try again or press R");
    const title = el.firstElementChild;
    // A retry that fails again says it again: the screen stays as it is (its entrance does not replay).
    show({ kind: "failing" }, linkCard);
    expect(el.firstElementChild).toBe(title);
    el.querySelector("button")!.click();
    expect(retry).toHaveBeenCalledTimes(1);
    show(START, linkCard);
    expect([el.textContent, el.querySelector("button")]).toEqual(["Loading…", null]);
    // No retry, no button; Sign in again is the owner's, not No connection's.
    statusView(el, { action: () => {} })({ kind: "failing" }, ownerCard);
    expect(el.querySelector("button")).toBeNull();
  });

  it("statusView: R does what No connection's Try again does (PC А), and the button names the key", () => {
    const el = document.createElement("p");
    document.body.append(el);
    const retry = vi.fn();
    const show = statusView(el, { retry });
    const press = (init: KeyboardEventInit, at: EventTarget = document.body): boolean =>
      at.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    show({ kind: "failing" }, linkCard);
    expect(el.querySelector("button")!.getAttribute("aria-keyshortcuts")).toBe("R");
    // The key as typed (r, or R with Shift or Caps Lock), or the R key of a layout without Latin letters.
    expect([
      press({ key: "r", code: "KeyR" }),
      press({ key: "R", code: "KeyR", shiftKey: true }),
      press({ key: "к", code: "KeyR" }),
    ]).toEqual([false, false, false]);
    expect(retry).toHaveBeenCalledTimes(3);
    // Never a shortcut of the browser (Ctrl+R, Cmd+R reload) or of the system, a held key, a key another handler took,
    // a key that composes, a Latin letter on the R key of another layout (Dvorak's p), a key typed into a field, or one
    // in an open dialog (the share sheet, over the end screen).
    press({ key: "r", code: "KeyR", ctrlKey: true });
    press({ key: "r", code: "KeyR", metaKey: true });
    press({ key: "r", code: "KeyR", altKey: true });
    press({ key: "r", code: "KeyR", repeat: true });
    press({ key: "r", code: "KeyR", isComposing: true });
    press({ key: "p", code: "KeyR" });
    const field = document.createElement("input");
    document.body.append(field);
    press({ key: "r", code: "KeyR" }, field);
    const sheet = document.createElement("dialog");
    sheet.append(document.createElement("button"));
    document.body.append(sheet);
    press({ key: "r", code: "KeyR" }, sheet.firstElementChild!);
    sheet.remove();
    document.body.addEventListener("keydown", (e) => e.preventDefault(), { once: true, capture: true });
    press({ key: "r", code: "KeyR" });
    expect(retry).toHaveBeenCalledTimes(3);
    // Only while Try again is on screen.
    show(START, linkCard);
    press({ key: "r", code: "KeyR" });
    show(ended("expired", "session"), ownerCard);
    press({ key: "r", code: "KeyR" });
    expect(retry).toHaveBeenCalledTimes(3);
    show({ kind: "failing" }, linkCard);
    press({ key: "r", code: "KeyR" });
    expect(retry).toHaveBeenCalledTimes(4);
    show(START, linkCard);
    field.remove();
    el.remove();
  });

  it("statusView: under Try again, the hint names the R key in a <kbd> where the words put {key}, and a late table redraws it (PC А)", () => {
    const el = document.createElement("p");
    statusView(el, { retry: () => {} })({ kind: "failing" }, linkCard);
    // Words in a <small> after the button; the stylesheet shows it only on a PC window (shell.css 8).
    expect([...el.children].map((c) => c.tagName)).toEqual(["SPAN", "SPAN", "BUTTON", "SMALL"]);
    const hint = el.querySelector("small")!;
    expect([hint.textContent, [...hint.children].map((c) => [c.tagName, c.textContent])]).toEqual([
      "or press R",
      [["KBD", "R"]],
    ]);
    // Each language puts the key where it goes; the key stays R (status-view.ts takes the R key of any layout).
    let w: Record<string, string> = { orPress: "veya {key} tuşuna basın" };
    const subs: (() => void)[] = [];
    const strings: Strings = { t: (k) => w[k] ?? EN[k], tag: "tr", settled: true, on: (f) => void subs.push(f) };
    statusView(el, { retry: () => {}, strings })({ kind: "failing" }, linkCard);
    const nodes = (): string[] => [...el.querySelector("small")!.childNodes].map((n) => n.textContent ?? "");
    expect(nodes()).toEqual(["veya ", "R", " tuşuna basın"]);
    // A table that changes only the hint still redraws it.
    w = { orPress: "{key} キー" };
    for (const f of subs) f();
    expect(nodes()).toEqual(["", "R", " キー"]);
    // No hint without Try again: no retry, or another end's button.
    statusView(el)({ kind: "failing" }, linkCard);
    expect(el.querySelector("small")).toBeNull();
    statusView(el, { action: () => {}, retry: () => {} })(ended("expired", "session"), ownerCard);
    expect([el.querySelector("button")?.textContent, el.querySelector("small")]).toEqual(["Sign in again", null]);
  });

  it("statusView joins the sentences of an end with no space in Japanese and Chinese, whose full stop holds it", () => {
    const words = (tag: string, w: Record<string, string>): Strings => ({
      t: (k) => w[k] ?? EN[k],
      tag,
      settled: true,
      on: () => {},
    });
    const el = document.createElement("p");
    statusView(el, {
      strings: words("ja", { gone: "このリンクは使えません。", goneAsk: "共有した人に新しいリンクを頼んでください。" }),
    })(ended("revoked", "gone"), linkCard);
    expect(el.textContent).toBe("このリンクは使えません。共有した人に新しいリンクを頼んでください。");
    statusView(el, { strings: words("zh-Hans", { gone: "此链接无效。", goneAsk: "请向分享者索取新链接。" }) })(
      ended("revoked", "gone"),
      linkCard,
    );
    expect(el.textContent).toBe("此链接无效。请向分享者索取新链接。");
    statusView(el, { strings: words("uk", { gone: "Посилання не працює.", goneAsk: "Попросіть нове посилання." }) })(
      ended("revoked", "gone"),
      linkCard,
    );
    expect(el.textContent).toBe("Посилання не працює. Попросіть нове посилання.");
  });

  it("statusView holds early text until the strings settle, then writes their words, and again for a late table", () => {
    const el = document.createElement("p");
    el.textContent = "Loading…";
    const root = document.createElement("html");
    let settled = false;
    let words: Record<string, string> = {};
    const subs: (() => void)[] = [];
    const strings: Strings = {
      t: (k) => words[k] ?? EN[k],
      tag: "uk",
      get settled() {
        return settled;
      },
      on: (f) => void subs.push(f),
    };
    const show = statusView(el, { root, strings, action: () => {} });
    show(ended("expired", "session"), ownerCard);
    // The look is at once; the words wait (at most LOCALE_WAIT_MS in locale.ts).
    expect([root.getAttribute("data-state"), el.textContent]).toEqual(["session", "Loading…"]);
    settled = true;
    for (const f of subs) f();
    expect(el.textContent).toBe("Session ended. Sign in to open this card again. Sign in again");
    words = {
      session: "Сеанс завершився.",
      sessionLine: "Увійдіть, щоб знову відкрити цю картку.",
      signIn: "Увійти знову",
    };
    for (const f of subs) f();
    expect(el.textContent).toBe("Сеанс завершився. Увійдіть, щоб знову відкрити цю картку. Увійти знову");
    expect(el.querySelectorAll("button")).toHaveLength(1);
  });
});
