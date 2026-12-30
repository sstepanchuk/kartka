// The owner's share panel, its plumbing (ARCHITECTURE 9.16): the trigger's rule and its lazy load (share/trigger.ts, in
// shell.js), the frame (share/panel.ts, share.js: the phone's sheet and the PC popover), the link client
// (share/links.ts) and the copy and send helpers (share/send.ts), under happy-dom with fakes. The real top layer, the
// gesture, the motion and Esc in a real page are the probe's (cases 36 and 37).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareHost, ShareModule, SharePanel } from "../../src/share/host.ts";
import { linksApi, linksInit, LINKS_HEADER, LINKS_VALUE } from "../../src/share/links.ts";
import { CLOSE_MAX_MS, CSS_WAIT_MS, decodeWords, mount, wordsPath } from "../../src/share/panel.ts";
import { SHARE_LOCALE_HASH, SHARE_LOCALE_VERSION } from "../../src/generated/share-locale.gen.ts";
import uk from "../../src/share/i18n/uk.json" with { type: "json" };
import type { MountContent } from "../../src/share/types.ts";
import { SHARE_EN, type ShareTable } from "../../src/share/words.ts";

/** A content of the frame for the tests of the frame itself (the state holder has its own, share-state.test.ts). */
const placeholder: MountContent = (el) => {
  const p = document.createElement("p");
  p.textContent = "stand-in";
  el.append(p);
  return { focus: () => null, back: () => false, unmount: () => {} };
};
import { copyLink, isLinkUrl, sendLink, type SendEnv } from "../../src/share/send.ts";
import { shareTrigger, type TriggerCard, type TriggerDeps } from "../../src/share/trigger.ts";
import { holderOf } from "../../src/client/access.ts";
import { START } from "../../src/client/card-state.ts";
import type { CardEnd } from "../../src/client/faults.ts";
import type { Level } from "@kartka/proto/ws";
import { ENGLISH } from "../../src/shell/locale.ts";
import { EN } from "../../src/shell/strings.ts";
import type { ArtifactId } from "@kartka/proto/ids";

const A = "list00000001" as ArtifactId;
const B = "recipes00001" as ArtifactId;
const OWNER = "oMbr0Prob.1999999999.AAAAAAAAAAAAAAAAAAAAAA";
const LINK = "Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA";
const FOLLOW = `${A}~${OWNER}`;
/** The card on screen: before `welcome` (level null), live at `level`, offline after it, or ended. */
const card = (
  id: ArtifactId,
  token: string,
  level: Level | null,
  at: "offline" | CardEnd | "live" = "live",
): TriggerCard => ({
  id,
  holder: holderOf(token),
  state:
    level === null
      ? START
      : at === "live"
        ? { kind: "live", level }
        : at === "offline"
          ? { kind: "offline", level }
          : { kind: "ended", end: at, screen: "session" },
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const realAnimate = Element.prototype.animate;
beforeEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = '<main id="stage"></main>';
  // A browser marks a cancelled animation's finished promise as handled (the popover lets go of its place at each
  // close); happy-dom does not.
  Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>): Animation {
    const a = realAnimate.apply(this, args);
    a.finished.catch(() => {});
    return a;
  };
});
afterEach(() => {
  Element.prototype.animate = realAnimate;
});

describe("who sees the trigger (9.16 item 1)", () => {
  it("only the owner's own card: level owner and its own owner token, not ended (card-state.ts canShare)", () => {
    const sees = (c: TriggerCard | null): boolean => {
      const { tr } = trigger();
      tr.sync(c);
      return !tr.button.hidden;
    };
    expect(sees(card(A, OWNER, "owner"))).toBe(true);
    expect(sees(card(A, OWNER, "owner", "offline"))).toBe(true);
    // A follow card of the owner's root: level owner, but A's token (the server refuses its link operations).
    expect(sees(card(B, FOLLOW, "owner"))).toBe(false);
    expect(sees(card(A, LINK, "data"))).toBe(false);
    expect(sees(card(A, LINK, "owner"))).toBe(false);
    expect(sees(card(A, OWNER, "data"))).toBe(false);
    expect(sees(card(A, OWNER, null))).toBe(false);
    expect(sees(null)).toBe(false);
    for (const end of ["revoked", "expired", "deleted", "closed", "invalid"] as const)
      expect(sees(card(A, OWNER, "owner", end)), end).toBe(false);
  });
});

/** A fake share.js: counts its mounts and opens. */
function fakeModule() {
  const calls = { mount: 0, open: 0, close: 0 };
  let open = false;
  const hosts: ShareHost[] = [];
  const mod: ShareModule = {
    mount(host) {
      calls.mount++;
      hosts.push(host);
      const p: SharePanel = {
        open: () => {
          calls.open++;
          open = true;
        },
        close: () => {
          calls.close++;
          open = false;
        },
        isOpen: () => open,
      };
      return p;
    },
  };
  return { mod, calls, hosts };
}

function trigger(over: Partial<TriggerDeps> = {}) {
  const fake = fakeModule();
  const load = vi.fn(async () => fake.mod);
  const deps: TriggerDeps = {
    doc: document,
    stage: document.getElementById("stage")!,
    strings: ENGLISH,
    load,
    css: "/share.0123abcd.css",
    fetch: async () => new Response("{}"),
    signIn: () => {},
    ...over,
  };
  return { tr: shareTrigger(deps), load, fake };
}

describe("the trigger (9.16 item 1)", () => {
  // happy-dom loads no stylesheet; it then says `load`, not an error on the console.
  const settings = (): { handleDisabledFileLoadingAsSuccess: boolean } =>
    (window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM
      .settings;
  beforeEach(() => void (settings().handleDisabledFileLoadingAsSuccess = true));
  afterEach(() => void (settings().handleDisabledFileLoadingAsSuccess = false));

  it("is a hidden button in the stage until the owner's card is on screen, labelled Share", () => {
    const { tr } = trigger();
    const b = tr.button;
    expect([b.parentElement?.id, b.tagName, b.type, b.className, b.hidden]).toEqual([
      "stage",
      "BUTTON",
      "button",
      "share",
      true,
    ]);
    expect([b.getAttribute("aria-label"), b.getAttribute("translate"), b.getAttribute("aria-haspopup")]).toEqual([
      EN.share,
      "no",
      "dialog",
    ]);
    tr.sync(card(A, OWNER, "owner"));
    expect(b.hidden).toBe(false);
    tr.sync(card(B, FOLLOW, "owner"));
    expect(b.hidden).toBe(true);
    tr.sync(card(A, OWNER, "owner"));
    tr.sync(card(A, OWNER, "owner", "revoked"));
    expect(b.hidden).toBe(true);
  });

  it("loads share.js and its stylesheet once, on the first touch, and opens on the click", async () => {
    const { tr, load, fake } = trigger();
    tr.sync(card(A, OWNER, "owner"));
    expect(load).not.toHaveBeenCalled();
    expect(document.querySelectorAll("link")).toHaveLength(0);
    tr.button.dispatchEvent(new Event("pointerdown"));
    tr.button.click();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect([...document.querySelectorAll("link")].map((l) => [l.rel, l.getAttribute("href")])).toEqual([
      ["stylesheet", "/share.0123abcd.css"],
    ]);
    expect([fake.calls.mount, fake.calls.open, tr.isOpen()]).toEqual([1, 1, true]);
    // The host: the card on screen at its owner address, the trigger, the stylesheet's link.
    const host = fake.hosts[0]!;
    expect([host.card(), host.trigger === tr.button, host.sheet === document.querySelector("link")]).toEqual([
      { id: A, path: `/open/${A}` },
      true,
      true,
    ]);
    tr.button.click();
    tr.button.dispatchEvent(new Event("pointerdown"));
    tr.button.click();
    await flush();
    expect([load.mock.calls.length, fake.calls.mount, document.querySelectorAll("link").length]).toEqual([1, 1, 1]);
  });

  it("tries again on the next tap after a failed load (an old hash after a release)", async () => {
    const fake = fakeModule();
    const load = vi
      .fn<() => Promise<ShareModule>>()
      .mockRejectedValueOnce(new TypeError("404"))
      .mockResolvedValue(fake.mod);
    const { tr } = trigger({ load });
    tr.sync(card(A, OWNER, "owner"));
    tr.button.click();
    await flush();
    expect([load.mock.calls.length, fake.calls.open, tr.isOpen()]).toEqual([1, 0, false]);
    tr.button.click();
    await flush();
    expect([load.mock.calls.length, fake.calls.open, tr.isOpen()]).toEqual([2, 1, true]);
  });

  it("closes the sheet when the card on screen changes or ends; a hidden trigger opens nothing", async () => {
    const { tr, fake } = trigger();
    tr.sync(card(A, OWNER, "owner"));
    tr.button.click();
    await flush();
    tr.sync(card(B, FOLLOW, "owner"));
    expect([fake.calls.close, tr.isOpen(), fake.hosts[0]!.card()]).toEqual([1, false, null]);
    tr.sync(card(A, OWNER, "owner"));
    tr.button.click();
    await flush();
    tr.sync(card(A, OWNER, "owner", "expired"));
    expect([fake.calls.close, tr.isOpen()]).toEqual([3, false]);
    // The click comes, the load ends after the trigger hid: no sheet.
    tr.button.click();
    await flush();
    expect(fake.calls.open).toBe(2);
  });

  it("a tap while the panel is open closes it (on a PC the chain button stays reachable beside the popover)", async () => {
    const { tr, fake } = trigger();
    tr.sync(card(A, OWNER, "owner"));
    tr.button.click();
    await flush();
    expect([fake.calls.open, fake.calls.close, tr.isOpen()]).toEqual([1, 0, true]);
    tr.button.click();
    await flush();
    expect([fake.calls.open, fake.calls.close, tr.isOpen()]).toEqual([1, 1, false]);
    tr.button.click();
    await flush();
    expect([fake.calls.open, tr.isOpen()]).toEqual([2, true]);
    // The host has no toast: the panel says "Copied" itself.
    expect("toast" in fake.hosts[0]!).toBe(false);
  });
});

// -------------------------------------------------------------------------------------------------------------

function sheetHost(over: Partial<ShareHost> = {}) {
  const trig = document.createElement("button");
  document.body.append(trig);
  const link = document.createElement("link");
  // happy-dom never loads it: `sheet` stays null, so each test says when it is in.
  document.head.append(link);
  const host: ShareHost = {
    doc: document,
    trigger: trig,
    strings: ENGLISH,
    sheet: link,
    card: () => ({ id: A, path: `/open/${A}` }),
    signIn: () => {},
    fetch: async () => new Response("{}"),
    ...over,
  };
  return { host, trig, link };
}

/** The main pointer: coarse (a phone: the sheet) or fine (a mouse: the popover). */
function pointer(coarse: boolean): void {
  const real = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((q: string) =>
    q === "(pointer: coarse)" ? ({ matches: coarse, media: q } as MediaQueryList) : real(q),
  );
}

const transitionEnd = (target: Element): void => {
  const end = new Event("transitionend", { bubbles: true }) as Event & { propertyName: string };
  Object.defineProperty(end, "propertyName", { value: "opacity" });
  target.dispatchEvent(end);
};

describe("the frame (9.16 item 4; swipe А, pc А)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function opened(o: { coarse?: boolean; content?: MountContent; host?: Partial<ShareHost> } = {}) {
    pointer(o.coarse !== false);
    const s = sheetHost(o.host);
    const panel = mount(s.host, o.content ?? placeholder);
    panel.open();
    s.link.dispatchEvent(new Event("load"));
    await flush();
    const dlg = document.querySelector("dialog")!;
    return {
      ...s,
      panel,
      dlg,
      x: dlg.querySelector<HTMLButtonElement>(".sheet-x")!,
      sheet: dlg.querySelector<HTMLElement>(".sheet-in")!,
    };
  }

  it("one dialog: the scrim, then the panel with the head (Back, the title), the content, ×, the live region and the grab bar", async () => {
    const { dlg, x } = await opened();
    expect([dlg.parentElement, dlg.getAttribute("translate"), dlg.getAttribute("aria-labelledby")]).toEqual([
      document.body,
      "no",
      "share-title",
    ]);
    expect([...dlg.children].map((e) => e.className)).toEqual(["sheet-scrim", "sheet-in ui-sheet ui-top"]);
    expect([...dlg.querySelector(".sheet-in")!.children].map((e) => e.className)).toEqual([
      "sheet-head",
      "sheet-body ui-scroll",
      "sheet-x",
      "sp-sr",
      "ui-grab",
    ]);
    expect([...dlg.querySelector(".sheet-head")!.children].map((e) => e.className)).toEqual([
      "sheet-back",
      "sheet-title",
    ]);
    // The title is the content's (it says it through the head); × is the chrome's word, Back the panel's.
    expect([
      x.getAttribute("aria-label"),
      dlg.querySelector(".sheet-back")!.getAttribute("aria-label"),
      dlg.querySelector<HTMLElement>(".sheet-back")!.hidden,
    ]).toEqual([EN.close, SHARE_EN.shareBack, true]);
    expect([
      dlg.querySelector(".sp-sr")!.getAttribute("role"),
      dlg.querySelector(".ui-grab")!.getAttribute("aria-hidden"),
    ]).toEqual(["status", "true"]);
    expect(dlg.querySelector(".sheet-body")!.textContent).toBe("stand-in");
  });

  it("touch: a modal sheet that slides in, the focus on ×", async () => {
    const { dlg, panel, x } = await opened();
    expect([dlg.open, dlg.classList.contains("in"), dlg.classList.contains("ui-pop"), panel.isOpen()]).toEqual([
      true,
      true,
      false,
      true,
    ]);
    expect(document.activeElement).toBe(x);
  });

  it("waits for its stylesheet before the first open, at most CSS_WAIT_MS", async () => {
    pointer(true);
    const s = sheetHost();
    const panel = mount(s.host, placeholder);
    panel.open();
    await flush();
    const dlg = document.querySelector("dialog")!;
    expect([dlg.open, panel.isOpen()]).toEqual([false, false]);
    vi.advanceTimersByTime(CSS_WAIT_MS);
    await flush();
    expect([dlg.open, panel.isOpen()]).toEqual([true, true]);
  });

  for (const [how, act] of [
    [
      "Esc on the first screen (cancel)",
      (d: HTMLDialogElement) => d.dispatchEvent(new Event("cancel", { cancelable: true })),
    ],
    ["a tap on the scrim", (d: HTMLDialogElement) => d.querySelector<HTMLElement>(".sheet-scrim")!.click()],
    ["×", (d: HTMLDialogElement) => d.querySelector<HTMLButtonElement>(".sheet-x")!.click()],
  ] as const) {
    it(`touch: closes on ${how}: slides out, open until its transition ends, the focus back on the trigger`, async () => {
      const { dlg, panel, trig, sheet } = await opened();
      act(dlg);
      expect([dlg.open, dlg.classList.contains("in"), panel.isOpen()]).toEqual([true, false, true]);
      transitionEnd(sheet);
      expect([dlg.open, panel.isOpen(), document.activeElement === trig]).toEqual([false, false, true]);
      expect(dlg.querySelector(".sheet-body")!.childElementCount).toBe(0);
    });
  }

  it("touch: Esc (or the system's Back) is a screen back while the content has one; the cancel is always the panel's", async () => {
    let screens = 2;
    const content: MountContent = (el) => (
      el.append("x"), { focus: () => null, back: () => (screens > 1 ? (screens--, true) : false), unmount: () => {} }
    );
    const { dlg, panel } = await opened({ content });
    const cancel = (): Event => {
      const e = new Event("cancel", { cancelable: true });
      dlg.dispatchEvent(e);
      return e;
    };
    expect([cancel().defaultPrevented, dlg.classList.contains("in")]).toEqual([true, true]);
    expect([cancel().defaultPrevented, dlg.classList.contains("in"), panel.isOpen()]).toEqual([true, false, true]);
  });

  it("touch: a tap inside the panel, or a drag out of it onto the scrim, does not close it", async () => {
    const { dlg, panel } = await opened();
    dlg.querySelector<HTMLElement>(".sheet-body")!.click();
    dlg.querySelector(".sheet-body")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    dlg.querySelector<HTMLElement>(".sheet-scrim")!.click();
    expect([panel.isOpen(), dlg.classList.contains("in")]).toEqual([true, true]);
  });

  it("closes after CLOSE_MAX_MS with no transitionend (reduced motion with no change, or no stylesheet)", async () => {
    const { dlg, panel } = await opened();
    panel.close();
    vi.advanceTimersByTime(CLOSE_MAX_MS - 1);
    expect(dlg.open).toBe(true);
    vi.advanceTimersByTime(1);
    expect([dlg.open, panel.isOpen()]).toEqual([false, false]);
  });

  it("a tap while it slides out brings it back; the browser's own close cleans up too", async () => {
    const { dlg, panel, trig } = await opened();
    panel.close();
    panel.open();
    expect([dlg.open, dlg.classList.contains("in"), panel.isOpen()]).toEqual([true, true, true]);
    vi.advanceTimersByTime(CLOSE_MAX_MS);
    expect(dlg.open).toBe(true);
    dlg.close();
    await flush();
    expect(panel.isOpen()).toBe(false);
    expect(trig).toBeDefined();
  });

  it("a mouse: a popover under the trigger, not modal; the trigger says it is open; the content's focus", async () => {
    const content: MountContent = (el) => {
      const input = document.createElement("input");
      el.append(input);
      return { focus: () => input, back: () => false, unmount: () => {} };
    };
    const { dlg, panel, trig } = await opened({ coarse: false, content });
    expect([
      dlg.open,
      dlg.classList.contains("ui-pop"),
      dlg.classList.contains("ui-on"),
      dlg.classList.contains("in"),
      panel.isOpen(),
    ]).toEqual([true, true, true, false, true]);
    expect([trig.getAttribute("aria-expanded"), document.activeElement]).toEqual([
      "true",
      dlg.querySelector(".sheet-body input"),
    ]);
  });

  it("a mouse: Esc closes it from any screen and gives the focus back; it fades, then the dialog closes", async () => {
    let backs = 0;
    const content: MountContent = (el) => (
      el.append("x"), { focus: () => null, back: () => (backs++, true), unmount: () => {} }
    );
    const { dlg, panel, trig } = await opened({ coarse: false, content });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect([dlg.classList.contains("ui-on"), document.activeElement, backs, panel.isOpen()]).toEqual([
      false,
      trig,
      0,
      true,
    ]);
    transitionEnd(dlg);
    expect([dlg.open, panel.isOpen(), trig.getAttribute("aria-expanded")]).toEqual([false, false, "false"]);
  });

  it("a mouse, then touch (a laptop with a touch screen): the sheet holds no place of the popover", async () => {
    const { dlg, panel } = await opened({ coarse: false });
    expect(dlg.getAnimations()).toHaveLength(1);
    panel.close();
    transitionEnd(dlg);
    expect([dlg.open, dlg.getAnimations()]).toEqual([false, []]);
    pointer(true);
    panel.open();
    await flush();
    expect([dlg.open, dlg.classList.contains("ui-pop"), dlg.getAnimations()]).toEqual([true, false, []]);
  });

  it("a mouse: a press outside closes it and leaves the focus where the person put it", async () => {
    const { dlg, panel, trig } = await opened({ coarse: false });
    const out = document.createElement("button");
    document.body.append(out);
    out.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    out.focus();
    vi.advanceTimersByTime(CLOSE_MAX_MS);
    expect([dlg.open, panel.isOpen(), document.activeElement === trig]).toEqual([false, false, false]);
  });

  it("mounts the content at each open with its ctx (words, pointer, card, head, say), and unmounts it on close", async () => {
    const seen: string[] = [];
    const content = vi.fn<MountContent>((el, ctx) => {
      el.append("x");
      ctx.head("Custom", () => seen.push("back"));
      ctx.say("hello");
      seen.push(`${ctx.card.id} ${ctx.card.path} ${ctx.ui.tag} ${ctx.pc} ${ctx.send === null}`);
      return { focus: () => null, back: () => false, unmount: () => void seen.push("unmount") };
    });
    const { dlg, panel } = await opened({ content });
    const bb = dlg.querySelector<HTMLButtonElement>(".sheet-back")!;
    expect([
      dlg.querySelector("#share-title")!.textContent,
      bb.hidden,
      dlg.querySelector(".sp-sr")!.textContent,
    ]).toEqual(["Custom", false, "hello"]);
    bb.click();
    dlg.close();
    await flush();
    panel.open();
    expect(content).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([`${A} /open/${A} en false true`, "back", "unmount", `${A} /open/${A} en false true`]);
  });

  it("kartka.share (decision 130): the trigger opens the real frame at the place, the focus in the dialog; the button opens the card itself", async () => {
    pointer(true);
    const hosts: ShareHost[] = [];
    const { tr } = trigger({
      load: async () => ({
        mount: (host: ShareHost) => {
          hosts.push(host);
          return mount(host, placeholder);
        },
      }),
    });
    tr.sync(card(A, OWNER, "owner"));
    const before = document.activeElement;
    expect(tr.open("answers/week-2")).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    document.querySelector("link")!.dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(0);
    const dlg = document.querySelector("dialog")!;
    expect([dlg.open, tr.isOpen(), dlg.contains(document.activeElement), document.activeElement === before]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(hosts[0]!.card()).toEqual({ id: A, path: `/open/${A}`, at: "answers/week-2" });
    // The same place again keeps the open panel; a reserved place is in its path form, behind the escape segment.
    expect(tr.open("answers/week-2")).toBe(true);
    expect(tr.isOpen()).toBe(true);
    expect(tr.open("index.md")).toBe(true);
    expect(hosts[0]!.card()).toEqual({ id: A, path: `/open/${A}`, at: "_/index.md" });
    // A panel open at another place closed first, then opened again at the new one.
    await vi.advanceTimersByTimeAsync(CLOSE_MAX_MS + 600);
    expect([tr.isOpen(), dlg.contains(document.activeElement)]).toEqual([true, true]);
    // The shell's own button: a tap on the open panel closes it; the next one opens the card itself, with no place.
    tr.button.click();
    await vi.advanceTimersByTimeAsync(CLOSE_MAX_MS + 100);
    expect(tr.isOpen()).toBe(false);
    tr.button.click();
    await vi.advanceTimersByTimeAsync(0);
    expect([tr.isOpen(), hosts[0]!.card()]).toEqual([true, { id: A, path: `/open/${A}` }]);
    // A hidden trigger (not the owner's card) opens nothing.
    tr.sync(card(A, LINK, "data"));
    expect(tr.open("x")).toBe(false);
  });

  it("opens nothing when no card may be shared any more", async () => {
    pointer(true);
    const s = sheetHost({ card: () => null });
    const panel = mount(s.host, placeholder);
    s.link.dispatchEvent(new Event("load"));
    await flush();
    panel.open();
    expect([document.querySelector("dialog")!.open, panel.isOpen()]).toEqual([false, false]);
  });
});

// -------------------------------------------------------------------------------------------------------------

describe("the link client (share/links.ts, the one client of owner.ts linksAnswer)", () => {
  type Call = { url: string; init: RequestInit };
  const client = (answer: (call: Call) => Response | Promise<Response>) => {
    const calls: Call[] = [];
    const api = linksApi(async (url, init) => {
      calls.push({ url, init });
      return answer({ url, init });
    }, `/open/${A}`);
    return { api, calls };
  };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const ROW = {
    link_id: "Lk0Probe",
    person: "Anna",
    level: "view",
    created_at: "2026-12-24T10:00:00Z",
    expires_at: "2026-12-31T10:00:00Z",
  };
  const ENDED = { ...ROW, link_id: "Lk1Ended", revoked_at: "2026-12-24T11:00:00Z" };
  const LIST = { links: [ROW], working: 1, working_max: 100, ended: 0 };
  const body = (c: Call | undefined): unknown => JSON.parse(String(c?.init.body));

  it("linksInit: the session only, Kartka-Request: links, and referrerPolicy strict-origin, so a POST carries the Origin", () => {
    const base = { credentials: "same-origin", cache: "no-store", redirect: "manual", referrerPolicy: "strict-origin" };
    expect(linksInit()).toEqual({ ...base, method: "GET", headers: { "Kartka-Request": "links" } });
    const create = { op: "create", person: "Ann", level: "view" } as const;
    expect(linksInit(create)).toEqual({
      ...base,
      method: "POST",
      headers: { "Kartka-Request": "links", "Content-Type": "application/json" },
      body: JSON.stringify(create),
    });
    // No Authorization header: an owner token has no part in it.
    expect(JSON.stringify(linksInit(create))).not.toContain("Authorization");
  });

  it("asks the owner address with Kartka-Request: links, same origin, no redirect, no cache, strict-origin", async () => {
    const { api, calls } = client(() => json(200, LIST));
    expect(await api.list()).toEqual({ ok: true, links: [ROW], ended_more: false, working_max: 100 });
    expect(await api.create({ person: "Anna", level: "view", expires_in: 604800 })).toMatchObject({
      ok: false,
      error: "unavailable",
      status: 200,
    });
    await api.revoke("Lk0Probe");
    const base = { credentials: "same-origin", redirect: "manual", cache: "no-store", referrerPolicy: "strict-origin" };
    expect(calls[0]).toEqual({
      url: `/open/${A}`,
      init: { method: "GET", headers: { [LINKS_HEADER]: LINKS_VALUE }, ...base },
    });
    expect([LINKS_HEADER, LINKS_VALUE]).toEqual(["Kartka-Request", "links"]);
    const post = {
      method: "POST",
      headers: { "Kartka-Request": "links", "Content-Type": "application/json" },
      ...base,
    };
    expect(calls[1]).toEqual({
      url: `/open/${A}`,
      init: { ...post, body: JSON.stringify({ op: "create", person: "Anna", level: "view", expires_in: 604800 }) },
    });
    expect(calls[2]).toEqual({
      url: `/open/${A}`,
      init: { ...post, body: JSON.stringify({ op: "revoke", link_id: "Lk0Probe" }) },
    });
  });

  it("the list: ended_more from the route's counts (working rows, then at most 20 ended ones), not the clock", async () => {
    const list = async (b: unknown) => client(() => json(200, b)).api.list();
    expect(await list({ links: [], working: 0, working_max: 100, ended: 0 })).toEqual({
      ok: true,
      links: [],
      ended_more: false,
      working_max: 100,
    });
    expect(await list({ links: [ROW, ENDED], working: 1, working_max: 100, ended: 1 })).toMatchObject({
      ok: true,
      ended_more: false,
    });
    expect(await list({ links: [ROW, ENDED], working: 1, working_max: 100, ended: 7 })).toMatchObject({
      ok: true,
      ended_more: true,
    });
    // A list without the route's counts, or with more working links than rows, is not the route's.
    for (const b of [
      { links: [ROW] },
      { links: [ROW], working: 2, working_max: 100, ended: 0 },
      { links: [ROW], working: 1, ended: 0 },
    ]) {
      expect(await list(b), JSON.stringify(b)).toEqual({ ok: false, error: "unavailable", status: 200 });
    }
  });

  it("create: field by field; Never sends no expires_in, and no other key ever goes", async () => {
    const minted = { ...ROW, url: "https://kartka.example.com/list00000001/Lk0Probe.AAAA/" };
    const { api, calls } = client(() => json(200, { link: minted }));
    expect(await api.create({ person: "Anna", level: "data" })).toEqual({ ok: true, link: minted });
    await api.create({ person: "Anna", level: "view", expires_in: 86400, extra: 1 } as unknown as Parameters<
      typeof api.create
    >[0]);
    expect(calls.map(body)).toEqual([
      { op: "create", person: "Anna", level: "data" },
      { op: "create", person: "Anna", level: "view", expires_in: 86400 },
    ]);
    expect(await client(() => json(200, { link: { ...ROW, revoked_at: "x" } })).api.revoke("Lk0Probe")).toEqual({
      ok: true,
      link: { ...ROW, revoked_at: "x" },
    });
  });

  it("extend (decision 122): a step or null, from now only with a step, one request per call and never a retry", async () => {
    const { api, calls } = client(() => json(200, { link: ROW }));
    expect(await api.extend({ link_id: "Lk0Probe", expires_in: 604800 })).toEqual({ ok: true, link: ROW });
    await api.extend({ link_id: "Lk0Probe", expires_in: 86400, from: "now" });
    await api.extend({ link_id: "Lk0Probe", expires_in: null });
    await api.extend({ link_id: "Lk0Probe", expires_in: null, from: "now" });
    expect(calls.map(body)).toEqual([
      { op: "extend", link_id: "Lk0Probe", expires_in: 604800 },
      { op: "extend", link_id: "Lk0Probe", expires_in: 86400, from: "now" },
      { op: "extend", link_id: "Lk0Probe", expires_in: null },
      { op: "extend", link_id: "Lk0Probe", expires_in: null },
    ]);
    // Not a step of the route: refused here, no request.
    const off = client(() => json(200, { link: ROW }));
    expect(await off.api.extend({ link_id: "Lk0Probe", expires_in: 3600 as 86400 })).toEqual({
      ok: false,
      error: "invalid",
      field: "expires_in",
    });
    expect(off.calls).toEqual([]);
    // A lost or refused answer is never asked again: a second request would add the time twice.
    for (const answer of [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => json(502, { error: "unavailable" }),
      () => json(429, { error: "rate_limited" }, { "Retry-After": "60" }),
    ]) {
      const c = client(answer);
      expect((await c.api.extend({ link_id: "Lk0Probe", expires_in: 604800 })).ok).toBe(false);
      expect(c.calls).toHaveLength(1);
    }
    // The route's own refusals reach the panel as they are.
    const far = await client(() =>
      json(400, { error: "invalid", field: "expires_in", reason: "the new end must be at most 366 days from now" }),
    ).api.extend({ link_id: "Lk0Probe", expires_in: 2592000 });
    expect(far).toEqual({
      ok: false,
      error: "invalid",
      field: "expires_in",
      reason: "the new end must be at most 366 days from now",
    });
  });

  it("maps every failure to a typed error", async () => {
    const cases: [string, () => Response | Promise<Response>, unknown][] = [
      [
        "an opaque redirect (the Access sign-in)",
        () => Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" }),
        { ok: false, error: "session" },
      ],
      ["401", () => json(401, { error: "unauthorized" }), { ok: false, error: "session" }],
      ["403", () => json(403, { error: "forbidden" }), { ok: false, error: "session" }],
      [
        "the plain 404 (no member behind this session)",
        () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } }),
        { ok: false, error: "session" },
      ],
      [
        "429 with Retry-After",
        () => json(429, { error: "rate_limited" }, { "Retry-After": "60" }),
        { ok: false, error: "rate", retry_after: 60 },
      ],
      ["429 without", () => json(429, { error: "rate_limited" }), { ok: false, error: "rate" }],
      [
        "413, the cap",
        () => json(413, { error: "too_large", reason: "at most 100 working links; revoke one first" }),
        { ok: false, error: "cap", reason: "at most 100 working links; revoke one first" },
      ],
      [
        "413 of the body (a panel bug)",
        () => json(413, { error: "too_large", field: "body" }),
        { ok: false, error: "unavailable", status: 413 },
      ],
      [
        "415",
        () => json(415, { error: "invalid", reason: "application/json" }),
        { ok: false, error: "unavailable", status: 415 },
      ],
      [
        "400",
        () => json(400, { error: "invalid", field: "person", reason: "1 to 64 characters" }),
        { ok: false, error: "invalid", field: "person", reason: "1 to 64 characters" },
      ],
      ["400 bare", () => json(400, { error: "invalid" }), { ok: false, error: "invalid" }],
      [
        "404 JSON (the link is unknown, revoked or ended)",
        () => json(404, { error: "not_found" }),
        { ok: false, error: "unavailable", status: 404 },
      ],
      ["410", () => json(410, { error: "trashed" }), { ok: false, error: "unavailable", status: 410 }],
      ["502", () => json(502, { error: "unavailable" }), { ok: false, error: "unavailable", status: 502 }],
      ["200 not JSON", () => new Response("<html>", { status: 200 }), { ok: false, error: "unavailable", status: 200 }],
      [
        "200 of another shape",
        () => json(200, { links: [{ person: 1 }], working: 0, working_max: 100, ended: 0 }),
        { ok: false, error: "unavailable", status: 200 },
      ],
      ["a network error", () => Promise.reject(new TypeError("Failed to fetch")), { ok: false, error: "offline" }],
    ];
    for (const [what, answer, want] of cases) expect(await client(answer).api.list(), what).toEqual(want);
  });
});

// -------------------------------------------------------------------------------------------------------------

describe("copy and send (9.16 item 6)", () => {
  const PAGE = `https://kartka.example.com/open/${A}`;
  const URL1 = `https://kartka.example.com/${A}/Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA/`;
  /** The link screen's own field (link-screen.ts), as the state holder passes it: the link without its scheme. */
  const screenField = (): HTMLInputElement => {
    const field = document.createElement("input");
    field.readOnly = true;
    field.value = URL1.replace(/^https:\/\//, "");
    document.body.replaceChildren(field);
    return field;
  };
  const env = (nav: SendEnv["nav"], field: HTMLInputElement | null = screenField()): SendEnv => ({
    doc: document,
    nav,
    page: PAGE,
    field,
  });

  it("shares only a minted link URL: never empty, never the page's own address, never another scheme", async () => {
    expect(isLinkUrl(URL1, PAGE)).toBe(true);
    for (const bad of [
      "",
      PAGE,
      `${PAGE}#x`,
      `${PAGE}?via=${B}`,
      "javascript:alert(1)",
      "data:text/html,x",
      "not a url",
    ])
      expect(isLinkUrl(bad, PAGE), bad).toBe(false);
    const share = vi.fn(async () => {});
    for (const bad of ["", PAGE]) expect(await sendLink(bad, env({ share })), bad).toBe("refused");
    expect(share).not.toHaveBeenCalled();
    expect(await sendLink(URL1, env({ share }))).toBe("sent");
    expect(share.mock.calls).toEqual([[{ url: URL1 }]]);
  });

  it("a cancelled share says nothing; a refused or missing share copies", async () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    const denied = Object.assign(new Error("x"), { name: "NotAllowedError" });
    const writeText = vi.fn(async () => {});
    expect(await sendLink(URL1, env({ share: () => Promise.reject(abort), clipboard: { writeText } }))).toBe(
      "cancelled",
    );
    expect(writeText).not.toHaveBeenCalled();
    expect(await sendLink(URL1, env({ share: () => Promise.reject(denied), clipboard: { writeText } }))).toBe("copied");
    expect(await sendLink(URL1, env({ clipboard: { writeText } }))).toBe("copied");
    expect(writeText.mock.calls).toEqual([[URL1], [URL1]]);
  });

  it("item B14: copies to the clipboard, else selects the link screen's own field: one fallback field, none added", async () => {
    const writeText = vi.fn(async () => {});
    expect(await copyLink(URL1, env({ clipboard: { writeText } }))).toBe("copied");
    expect(document.activeElement).toBe(document.body);
    const denied = { clipboard: { writeText: () => Promise.reject(new Error("denied")) } };
    const e = env(denied);
    const got = await copyLink(URL1, e);
    const field = e.field!;
    // Selected for the old copy command, or for the person's own copy, which the field gives as the whole link.
    expect([document.activeElement === field, field.selectionStart, field.selectionEnd]).toEqual([
      true,
      0,
      field.value.length,
    ]);
    expect(["copied", "shown"]).toContain(got);
    expect([document.querySelectorAll("input").length, field.value]).toEqual([1, URL1.replace(/^https:\/\//, "")]);
    // The copy command copies the selection: true only where the browser ran it (happy-dom has none: "shown" above).
    const exec = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
    expect(await copyLink(URL1, env(denied))).toBe("copied");
    exec.mockReturnValue(false);
    expect(await copyLink(URL1, env(denied))).toBe("shown");
    expect(exec.mock.calls).toEqual([["copy"], ["copy"]]);
    Reflect.deleteProperty(document, "execCommand");
    // No field (no link screen): nothing to show.
    expect(await copyLink(URL1, env(denied, null))).toBe("refused");
    expect(await copyLink(PAGE, env({ clipboard: { writeText } }))).toBe("refused");
    expect(await copyLink("", env({ clipboard: { writeText } }))).toBe("refused");
    expect(writeText).toHaveBeenCalledTimes(1);
  });
});

describe("the panel's words: one file per language, loaded as the chrome's, English meanwhile (9.16 item 3)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const keys = Object.keys(SHARE_EN) as (keyof typeof SHARE_EN)[];
  const UK = { v: SHARE_LOCALE_VERSION, s: keys.map((k) => (uk as ShareTable)[k]!) };
  // A Response's body is read over a few turns (no time passes).
  const flushAll = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
  };

  it("decodes the served file: its version, the English keys' count, each a text with the English slots", () => {
    expect(decodeWords(UK)?.shareSheet).toBe(uk.shareSheet);
    expect(decodeWords({ ...UK, v: "00000000" })).toBeNull();
    expect(decodeWords({ ...UK, s: UK.s.slice(1) })).toBeNull();
    expect(decodeWords({ ...UK, s: UK.s.map((w, i) => (i === 0 ? 7 : w)) })).toBeNull();
    expect(decodeWords({ ...UK, s: UK.s.map((w, i) => (i === 0 ? "" : w)) })).toBeNull();
    const slot = keys.indexOf("shareRetryIn");
    expect(decodeWords({ ...UK, s: UK.s.map((w, i) => (i === slot ? "Пізніше" : w)) })).toBeNull();
    // A count's words: the forms by plural category, each with the count's slot or none; `other` always.
    const count = keys.indexOf("shareOpens");
    const opens = (w: unknown): unknown => ({ ...UK, s: UK.s.map((x, i) => (i === count ? w : x)) });
    expect(decodeWords(opens({ 0: "Ще ні", one: "Раз", other: "{n} р." }))?.shareOpens).toEqual({
      0: "Ще ні",
      one: "Раз",
      other: "{n} р.",
    });
    expect(decodeWords(UK)?.shareOpens).toEqual(uk.shareOpens);
    for (const bad of [
      "Відкрито {n}",
      { one: "Раз" },
      { other: "{time}" },
      { other: "" },
      { other: "x", few: 2 },
      [],
      null,
    ])
      expect(decodeWords(opens(bad)), JSON.stringify(bad)).toBeNull();
    // A text where the English is a text: never the forms of a count.
    expect(decodeWords({ ...UK, s: UK.s.map((w, i) => (i === slot ? { other: "x" } : w)) })).toBeNull();
    expect([decodeWords(null), decodeWords("x"), decodeWords([])]).toEqual([null, null, null]);
    expect(wordsPath("uk")).toBe(`/s-uk.${SHARE_LOCALE_HASH}.json`);
  });

  // The content titles the panel in its words, as the state holder does.
  const titled: MountContent = (el, ctx) => (ctx.head(ctx.ui.t("shareSheet"), null), placeholder(el, ctx));
  const title = (): string | null | undefined => document.querySelector("#share-title")?.textContent;
  async function openIn(tag: string, fetch: ShareHost["fetch"], strings: ShareHost["strings"] = { ...ENGLISH, tag }) {
    const s = sheetHost({ strings, fetch });
    const panel = mount(s.host, titled);
    panel.open();
    s.link.dispatchEvent(new Event("load"));
    await flushAll();
    /** Closed to the end (the exit's fallback), then opened again: a new content in the words of now. */
    const reopen = async (): Promise<void> => {
      panel.close();
      await vi.advanceTimersByTimeAsync(CLOSE_MAX_MS);
      panel.open();
      await flushAll();
    };
    return { ...s, panel, title, reopen };
  }

  it("uk: one GET of its file, without credentials; the sheet opens in its words", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const r = await openIn("uk-UA", async (path, init) => (calls.push([path, init]), new Response(JSON.stringify(UK))));
    expect(calls).toEqual([[`/s-uk.${SHARE_LOCALE_HASH}.json`, { credentials: "omit" }]]);
    expect(r.title()).toBe(uk.shareSheet);
  });

  it("the content words itself with the file's words and Intl tag, counts too (Відкрито 21 раз)", async () => {
    let words: [string, string, string] | null = null;
    const counted: MountContent = (el, ctx) => (
      (words = [ctx.ui.tag, ctx.ui.t("shareSheet"), ctx.ui.n("shareOpens", 21)]), placeholder(el, ctx)
    );
    const s = sheetHost({ strings: { ...ENGLISH, tag: "uk" }, fetch: async () => new Response(JSON.stringify(UK)) });
    mount(s.host, counted).open();
    s.link.dispatchEvent(new Event("load"));
    await flushAll();
    expect(words).toEqual(["uk", uk.shareSheet, "Відкрито 21 раз"]);
  });

  it("English asks for no file; a failed, wrong or slow file gives English (at most CSS_WAIT_MS)", async () => {
    const asked: string[] = [];
    const en = await openIn("en-GB", async (path) => (asked.push(path), new Response("{}")));
    expect([asked, en.title()]).toEqual([[], SHARE_EN.shareSheet]);
    for (const fetch of [
      async () => Promise.reject(new Error("offline")),
      async () => new Response("{}", { status: 404 }),
      async () => new Response(JSON.stringify({ ...UK, v: "x" })),
    ]) {
      document.body.replaceChildren();
      const r = await openIn("uk", fetch as ShareHost["fetch"]);
      expect(r.title()).toBe(SHARE_EN.shareSheet);
    }
    document.body.replaceChildren();
    const slow = await openIn("uk", () => new Promise<Response>(() => {}));
    expect(document.querySelector("dialog")?.open ?? false).toBe(false);
    await vi.advanceTimersByTimeAsync(CSS_WAIT_MS);
    expect([document.querySelector("dialog")!.open, slow.title()]).toEqual([true, SHARE_EN.shareSheet]);
  });

  it("item B12: a file that comes after CSS_WAIT_MS still applies, from the next open", async () => {
    let answer: (r: Response) => void = () => {};
    const r = await openIn("uk", () => new Promise<Response>((res) => (answer = res)));
    await vi.advanceTimersByTimeAsync(CSS_WAIT_MS);
    expect(r.title()).toBe(SHARE_EN.shareSheet);
    answer(new Response(JSON.stringify(UK)));
    await flushAll();
    await r.reopen();
    expect(r.title()).toBe(uk.shareSheet);
  });

  it("item B12: a network error asks once more when the browser comes online, and only once (as the chrome's)", async () => {
    const asked: string[] = [];
    const answers = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.reject(new TypeError("Failed to fetch")),
      async () => new Response(JSON.stringify(UK)),
    ];
    const r = await openIn("uk", (path) => (asked.push(path), answers.shift()!()));
    expect([asked.length, r.title()]).toEqual([1, SHARE_EN.shareSheet]);
    window.dispatchEvent(new Event("online"));
    await flushAll();
    // Still offline then: no more asking, the panel stays English.
    window.dispatchEvent(new Event("online"));
    await flushAll();
    await r.reopen();
    expect([asked, r.title()]).toEqual([[wordsPath("uk"), wordsPath("uk")], SHARE_EN.shareSheet]);
    // Back online at the first "online": its words, from the next open.
    document.body.replaceChildren();
    const again = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      async () => new Response(JSON.stringify(UK)),
    ];
    const r2 = await openIn("uk", () => again.shift()!());
    window.dispatchEvent(new Event("online"));
    await flushAll();
    await r2.reopen();
    expect(r2.title()).toBe(uk.shareSheet);
    // A 404 is not asked again.
    document.body.replaceChildren();
    const gone: string[] = [];
    await openIn("uk", async (path) => (gone.push(path), new Response("", { status: 404 })));
    window.dispatchEvent(new Event("online"));
    await flushAll();
    expect(gone).toHaveLength(1);
  });

  it("item B12: the chrome's table comes late: the panel asks for its words then, and opens in them", async () => {
    const subs: (() => void)[] = [];
    const strings = { ...ENGLISH, settled: false, on: (f: () => void) => void subs.push(f) };
    const asked: string[] = [];
    const s = sheetHost({ strings, fetch: async (path) => (asked.push(path), new Response(JSON.stringify(UK))) });
    const panel = mount(s.host, titled);
    expect(asked).toEqual([]);
    Object.assign(strings, { tag: "uk", settled: true });
    for (const f of subs) f();
    await flushAll();
    expect(asked).toEqual([wordsPath("uk")]);
    panel.open();
    s.link.dispatchEvent(new Event("load"));
    await flushAll();
    expect(title()).toBe(uk.shareSheet);
  });
});
