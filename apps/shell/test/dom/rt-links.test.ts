// rt's link router as a table (ARCHITECTURE 9.12, 9.13 item 1): every kind of link the page can hold,
// clicked in every way that rt tells apart, in each state of the port, with the page's own handlers in front. One
// line per case: whether the click's native action was cancelled (dispatchEvent's answer), the fragment after it,
// and what rt sent. The table is recorded from the code before the rewrite (./rt-golden/links.txt), so a rewrite of
// the router must give the same lines; an approved item changes only its own lines.
//
// The routes are not symmetric: an outside link goes to link.open with any modifier and any target, before the port
// and without nav; an in-card link and a kartka: link take only a plain click, and need the port's nav (and `go`).
// happy-dom runs a link's native action inside the dispatch as window.open, which rt patches, and for a click that
// starts below the link before the listeners on document and window: each link here dispatches as a plain
// EventTarget, so no case has a native action and dispatchEvent's answer is the event's own canceled flag.
//
// What happy-dom cannot show (the probe covers it in Chromium): it does not retarget an event that leaves a shadow
// root, so the "shadow" rows find every link through e.target, where Chromium sees only the host (and only kartka:
// links are found through composedPath). And the "chat" rows here are a frame at http://localhost/srcdoc with a
// <base> on u.kartka, so the frame's origin is not the base's and every card link counts as outside; the real chat
// frame is rt-links-chat.test.ts.
import { NAV_VERSION } from "@kartka/proto/nav";
import { ORIGIN } from "@kartka/site/hosts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, stopAll, stopEvents, task, type Req } from "./rt-fakes.ts";

const SELF = "abcdefghijkl";
const ROOT = `/${SELF}/CT/v1-abcdefgh/`;
const PAGE = `${ROOT}index.html`;
/** The chat viewer's base (an https content address), for its <base> and its port. */
const CHAT_BASE = `${ORIGIN.content}/${SELF}/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v3-abcdefgh/`;
const NAV = { v: NAV_VERSION, at: { i: 0, h: "" } };
const GO = { ...NAV, go: true };

/** The state of the port when the person clicks. */
const MODES = ["early", "nonav", "nav", "go", "chat"] as const;
type Mode = (typeof MODES)[number];

const KINDS: readonly [string, string][] = [
  ["out", "https://example.com/x?y=1"],
  ["out-http", "http://example.org/y"],
  ["origin", "/other.html"],
  ["hash", "#sec"],
  ["doc-hash", "index.html#sec"],
  ["file", "other.html"],
  ["file-query", "other.html?x=1"],
  ["json", "data.json"],
  ["card", "kartka:bbbbbbbbbbbb"],
  ["card-row", "kartka:bbbbbbbbbbbb#row-1"],
  ["self-row", `kartka:${SELF}#row-2`],
  ["self", `kartka:${SELF}`],
  ["card-bad", "kartka:BAD"],
  ["mail", "mailto:a@b.c"],
];

/** How the click comes: its type and init. */
const EVENTS: readonly [string, string, MouseEventInit][] = [
  ["plain", "click", {}],
  ["ctrl", "click", { ctrlKey: true }],
  ["meta", "click", { metaKey: true }],
  ["shift", "click", { shiftKey: true }],
  ["alt", "click", { altKey: true }],
  ["middle", "auxclick", { button: 1 }],
  ["right", "auxclick", { button: 2 }],
];

/** What the page does with the click before rt sees it (or after, on document: rt's listeners come first there). */
const PAGES = ["none", "link-prevent", "doc-prevent", "link-stop", "doc-stop"] as const;
type PageHandler = (typeof PAGES)[number];

type Case = {
  mode: Mode;
  kind: string;
  href: string;
  event: string;
  type: string;
  init: MouseEventInit;
  trusted: boolean;
  target: string;
  download: boolean;
  page: PageHandler;
};

function cases(): Case[] {
  const out: Case[] = [];
  for (const mode of MODES) {
    for (const [kind, href] of KINDS) {
      const base = { mode, kind, href, target: "", download: false, page: "none" as PageHandler };
      for (const [event, type, init] of EVENTS)
        for (const trusted of [true, false]) out.push({ ...base, event, type, init, trusted });
      for (const target of ["", "_blank", "_self"]) {
        for (const download of [false, true]) {
          for (const page of PAGES) {
            if (target === "" && !download && page === "none") continue; // the plain trusted click is above
            out.push({ ...base, event: "plain", type: "click", init: {}, trusted: true, target, download, page });
          }
        }
      }
    }
  }
  return out;
}

const SENT = new Set(["link.open", "nav.go", "nav.push", "nav.step", "nav.replace"]);

function show(r: Req): string {
  const p = (r.params ?? {}) as Record<string, unknown>;
  const keep = Object.entries(p).filter(([k]) => k !== "e"); // the view key is random
  return `${r.method}${JSON.stringify(Object.fromEntries(keep))}`;
}

async function run(c: Case): Promise<string> {
  history.replaceState(null, "", c.mode === "chat" ? "/srcdoc" : PAGE);
  if (c.mode === "chat") {
    const b = document.createElement("base");
    b.href = CHAT_BASE;
    document.head.append(b);
  }
  document.title = "Title";
  const nav = c.mode === "early" || c.mode === "nonav" ? null : c.mode === "nav" ? NAV : GO;
  const s = connect({ nav, ...(c.mode === "chat" ? { base: CHAT_BASE } : {}) }, c.mode === "early");
  // nav starts the frame's first entry in a task of its own (rt/nav/nav.ts enable).
  if (nav !== null) await task();
  const before = s.reqs.length;

  const a = document.createElement("a");
  a.setAttribute("href", c.href);
  if (c.target !== "") a.setAttribute("target", c.target);
  if (c.download) a.setAttribute("download", "");
  a.textContent = "go";
  // No native action (the header): the link dispatches as a plain EventTarget.
  Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
  document.body.append(a);
  const off = new AbortController();
  const handler = (e: Event): void => (c.page.endsWith("prevent") ? e.preventDefault() : e.stopPropagation());
  if (c.page.startsWith("link")) a.addEventListener("click", handler, { signal: off.signal });
  if (c.page.startsWith("doc")) document.addEventListener("click", handler, { signal: off.signal });

  const e = new MouseEvent(c.type, { bubbles: true, cancelable: true, composed: true, button: 0, ...c.init });
  if (c.trusted) Object.defineProperty(e, "isTrusted", { value: true });
  const cancelled = !a.dispatchEvent(e);
  off.abort();
  if (c.mode === "early") s.deliver();
  // A kartka: click whose propagation the page stopped is decided after the dispatch, in a task.
  await task();
  const sent = s.reqs
    .slice(c.mode === "early" ? 0 : before)
    .filter((r) => SENT.has(r.method))
    .map(show);
  const hash =
    location.pathname === PAGE || location.pathname === "/srcdoc"
      ? location.hash
      : `${location.pathname}${location.hash}`;
  stopAll();
  stopEvents();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  return `${cancelled ? "cancelled" : "native"} ${hash || "-"} ${sent.join(" ") || "-"}`;
}

afterEach(() => {
  stopAll();
  stopEvents();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.title = "";
  history.replaceState(null, "", "/");
});

describe("the link router", () => {
  it("routes each link, click and port state as the recorded table says", async () => {
    const lines: string[] = [];
    for (const c of cases()) {
      const key = [
        c.mode,
        c.kind,
        c.event,
        c.trusted ? "person" : "script",
        c.target || "-",
        c.download ? "download" : "-",
        c.page,
      ].join(" ");
      lines.push(`${key} => ${await run(c)}`);
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/links.txt");
  }, 120_000);

  it("window.open: an outside URL goes to link.open in every port state; any other URL stays native", async () => {
    const lines: string[] = [];
    for (const mode of MODES) {
      for (const [kind, href] of KINDS) {
        history.replaceState(null, "", mode === "chat" ? "/srcdoc" : PAGE);
        if (mode === "chat") {
          const b = document.createElement("base");
          b.href = CHAT_BASE;
          document.head.append(b);
        }
        const nativeOpen = vi.fn(() => null);
        vi.stubGlobal("open", nativeOpen);
        const nav = mode === "early" || mode === "nonav" ? null : mode === "nav" ? NAV : GO;
        const s = connect({ nav, ...(mode === "chat" ? { base: CHAT_BASE } : {}) }, mode === "early");
        await task();
        const before = mode === "early" ? 0 : s.reqs.length;
        const got = window.open(href, "_blank");
        if (mode === "early") s.deliver();
        await task();
        const sent = s.reqs
          .slice(before)
          .filter((r) => SENT.has(r.method))
          .map(show);
        const native = nativeOpen.mock.calls.map((args) => JSON.stringify(args)).join(" ");
        lines.push(
          `${mode} ${kind} => ${got === null ? "null" : "window"} native:${native || "-"} ${sent.join(" ") || "-"}`,
        );
        stopAll();
        vi.unstubAllGlobals();
        document.head.innerHTML = "";
      }
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/window-open.txt");
  });

  it("a zoomable image in a link, and a link in a shadow root, go as the recorded table says", async () => {
    const lines: string[] = [];
    for (const mode of MODES) {
      for (const [kind, href] of KINDS) {
        for (const where of ["zoom", "shadow"] as const) {
          history.replaceState(null, "", mode === "chat" ? "/srcdoc" : PAGE);
          if (mode === "chat") {
            const b = document.createElement("base");
            b.href = CHAT_BASE;
            document.head.append(b);
          }
          const nav = mode === "early" || mode === "nonav" ? null : mode === "nav" ? NAV : GO;
          const s = connect({ nav, ...(mode === "chat" ? { base: CHAT_BASE } : {}) }, mode === "early");
          if (nav !== null) await task();
          const before = mode === "early" ? 0 : s.reqs.length;
          const a = document.createElement("a");
          a.setAttribute("href", href);
          Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
          let target: EventTarget;
          if (where === "zoom") {
            const img = document.createElement("img");
            img.setAttribute("data-k-zoom", "");
            img.src = "a.png";
            Object.defineProperty(img, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
            a.append(img);
            document.body.append(a);
            target = img;
          } else {
            const host = document.createElement("div");
            document.body.append(host);
            host.attachShadow({ mode: "open" }).append(a);
            target = a;
          }
          const e = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0 });
          Object.defineProperty(e, "isTrusted", { value: true });
          const cancelled = !target.dispatchEvent(e);
          if (mode === "early") s.deliver();
          await task();
          const open = document.querySelector("dialog")?.open === true;
          const sent = s.reqs
            .slice(before)
            .filter((r) => SENT.has(r.method))
            .map(show);
          lines.push(
            `${mode} ${kind} ${where} => ${cancelled ? "cancelled" : "native"} ${open ? "zoom" : "-"} ${location.hash || "-"} ${sent.join(" ") || "-"}`,
          );
          stopAll();
          stopEvents();
          document.head.innerHTML = "";
          document.body.innerHTML = "";
        }
      }
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/links-zoom-shadow.txt");
  });

  // Item B7: an outside link that the page did not cancel opens through link.open, also when a page handler stopped
  // its propagation; one that the page cancelled opens nothing. rt decides after the page's handlers, wherever the
  // click stops. (A handler's `return false` is a cancel too; happy-dom ignores it, the probe has it in Chromium.)
  it("opens an outside link that a page handler stopped, unless the page cancelled it", async () => {
    history.replaceState(null, "", PAGE);
    const s = connect({ nav: null });
    await task();
    const H: Record<string, (e: Event) => void> = {
      stop: (e) => e.stopPropagation(),
      "stop+prevent": (e) => (e.stopPropagation(), e.preventDefault()),
      "prevent+stop": (e) => (e.preventDefault(), e.stopPropagation()),
      immediate: (e) => e.stopImmediatePropagation(),
      "immediate+prevent": (e) => (e.stopImmediatePropagation(), e.preventDefault()),
      "prevent+immediate": (e) => (e.preventDefault(), e.stopImmediatePropagation()),
    };
    const lines: string[] = [];
    for (const on of ["link", "body", "document", "window"] as const) {
      for (const [name, h] of Object.entries(H)) {
        const a = document.createElement("a");
        a.setAttribute("href", `https://example.com/${on}/${name}`);
        document.body.append(a);
        Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
        const off = new AbortController();
        // Two handlers, so that a stopImmediatePropagation leaves one of the page's own behind.
        const t = { link: a, body: document.body, document, window }[on];
        t.addEventListener("click", h, { signal: off.signal });
        t.addEventListener("click", () => lines.push("  the next handler ran"), { signal: off.signal });
        const before = s.reqs.length;
        const cancelled = !a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
        off.abort();
        await task();
        const sent = s.reqs
          .slice(before)
          .filter((r) => r.method === "link.open")
          .map(show);
        lines.push(`${on} ${name} => ${cancelled ? "cancelled" : "native"} ${sent.join(" ") || "-"}`);
        a.remove();
      }
    }
    expect(lines).toEqual([
      ...["link", "body", "document", "window"].flatMap((on) => [
        "  the next handler ran",
        `${on} stop => cancelled link.open{"url":"https://example.com/${on}/stop"}`,
        "  the next handler ran",
        `${on} stop+prevent => cancelled -`,
        "  the next handler ran",
        `${on} prevent+stop => cancelled -`,
        `${on} immediate => cancelled link.open{"url":"https://example.com/${on}/immediate"}`,
        `${on} immediate+prevent => cancelled -`,
        `${on} prevent+immediate => cancelled -`,
      ]),
    ]);
  });

  // Item B7: rt routes outside links after every page handler, also the page's own handlers on document, which a
  // page adds after rt's.
  it("leaves an outside link alone when the page's document listener cancels it", async () => {
    history.replaceState(null, "", PAGE);
    const s = connect({ nav: null });
    await task();
    const tap = (href: string): boolean => {
      const a = document.createElement("a");
      a.setAttribute("href", href);
      document.body.append(a);
      Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
      return !a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    };
    const off = new AbortController();
    document.addEventListener("click", (e) => e.preventDefault(), { signal: off.signal });
    expect(tap("https://example.com/menu")).toBe(true);
    off.abort();
    expect(tap("https://example.com/x")).toBe(true);
    await task();
    expect(s.all("link.open").map((r) => r.params)).toEqual([{ url: "https://example.com/x" }]);
  });
});
