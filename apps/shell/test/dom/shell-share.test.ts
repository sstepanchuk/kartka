// shell.ts and the owner's share trigger (ARCHITECTURE 9.16 item 1): the trigger shows for the owner's own card only,
// loads share.js once on the first tap (here a fake module in place of the hashed file), and the sheet takes Esc while
// it is open. shell.ts runs main() on import, so each test sets the address, the DOM and a fake WebSocket first.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  path: new URL("./share-fake.ts", import.meta.url).pathname,
  css: "/share.0123abcd.css",
}));
vi.mock("../../src/generated/share.gen.ts", () => ({ SHARE_JS: fake.path, SHARE_CSS: fake.css }));

import { FAKE_SHARE } from "./share-fake.ts";
import { FakeMessageChannel, Page } from "./shell-fakes.ts";
import type { BridgeResponse } from "@kartka/proto/bridge";
import { NAV_GATE } from "@kartka/proto/pacing";
import { NOTE_ARM_MS } from "../../src/shell/timing.ts";

const ID = "abc123def456";
const A = "aaaaaaaaaaaa";
const OWNER = "oMember01.1900000000.OWNERSECRETOWNERSECRET";
const LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";

class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.last = this;
  }
  send(): void {}
  close(): void {}
}

const welcome = (level: string): void => {
  const ws = FakeWebSocket.last!;
  ws.onopen?.();
  ws.onmessage?.({
    data: JSON.stringify({
      t: "welcome",
      level,
      person: "P",
      version: 1,
      rev: "v1-aaaaaaaa",
      ct: "1.x",
      ctExp: Date.now() + 1e8,
      seq: 0,
      docs: [],
    }),
  });
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

/**
 * Loads shell.ts at `path`. A signed-in address (`/<id>`, `?via=<A>`) asks its sign-in entry for its token (decisions
 * 118, 128): the fetch answers `token`, and the deck starts once it is in.
 */
async function loadShellAt(path: string, token?: string): Promise<void> {
  vi.stubGlobal(
    "fetch",
    async () => new Response(JSON.stringify({ token }), { status: token === undefined ? 404 : 200 }),
  );
  history.replaceState(null, "", path);
  document.head.innerHTML = '<meta name="kartka-content-origin" content="http://127.0.0.1:9">';
  document.body.innerHTML =
    '<p id="status" class="status" role="status"></p><main id="stage"></main><p class="agents">a</p>';
  vi.resetModules();
  await import("../../src/shell.ts");
  await settle();
}

const trigger = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("#stage > button.share")!;
const copyButton = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>("#stage > button.copy")!;
const toastText = (): string => document.querySelector("#note p")?.textContent ?? "";

/** The person's tap as the top sees it (navigator.userActivation, which happy-dom lacks). */
const activate = (on: boolean): void =>
  void Object.defineProperty(navigator, "userActivation", { value: { isActive: on }, configurable: true });

/** The clipboard, focused document and all: what Copy writes. */
const clipboard = (): string[] => {
  const got: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (t: string) => void got.push(t) },
    configurable: true,
  });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  return got;
};

/** The result of one bridge call, or its error's code. */
const res = (r: BridgeResponse): unknown => ("result" in r ? r.result : undefined);
const code = (r: BridgeResponse): number | undefined => ("error" in r ? r.error.code : undefined);

/** The card's frame says hello, as rt does: the page's end of the port it gets. */
const page = (): Page => {
  const frame = document.querySelector<HTMLIFrameElement>("#stage iframe")!;
  let port: unknown;
  const win = { postMessage: (_m: unknown, _o: string, t: unknown[]) => void (port = t[0]) };
  Object.defineProperty(frame, "contentWindow", { value: win, configurable: true });
  window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: win as never }));
  return new Page(port as ConstructorParameters<typeof Page>[0]);
};

describe("shell.ts and the share trigger (9.16 item 1)", () => {
  beforeEach(() => {
    FakeWebSocket.last = null;
    FAKE_SHARE.mounts = 0;
    FAKE_SHARE.opens = 0;
    FAKE_SHARE.open = false;
    FAKE_SHARE.host = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("MessageChannel", FakeMessageChannel);
    (
      window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }
    ).happyDOM.settings.handleDisabledFileLoadingAsSuccess = true;
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    (
      window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }
    ).happyDOM.settings.handleDisabledFileLoadingAsSuccess = false;
  });

  it("shows for the owner's own card after its welcome, and hides at its end", async () => {
    await loadShellAt(`/${ID}`, OWNER);
    expect(trigger().hidden).toBe(true);
    welcome("owner");
    expect([trigger().hidden, trigger().getAttribute("aria-label")]).toEqual([false, "Share"]);
    FakeWebSocket.last!.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "revoked" }) });
    expect(trigger().hidden).toBe(true);
  });

  it("never for a person's link, an owner token at level data, or a follow card of the owner's root", async () => {
    for (const [path, level, token] of [
      [`/${ID}/${LINK}/`, "data", undefined],
      [`/${ID}/${LINK}/`, "view", undefined],
      [`/${ID}`, "data", OWNER],
      [`/${ID}?via=${A}`, "owner", `${A}~${OWNER}`],
    ] as const) {
      await loadShellAt(path, token);
      welcome(level);
      expect(trigger().hidden, `${path} ${level}`).toBe(true);
    }
  });

  it("loads share.js once on the first tap, opens the panel, closes it on the next, and the panel takes Esc while open", async () => {
    await loadShellAt(`/${ID}`, OWNER);
    welcome("owner");
    expect(document.querySelector("link[rel=stylesheet]")).toBeNull();
    trigger().click();
    await settle();
    expect([FAKE_SHARE.mounts, FAKE_SHARE.opens]).toEqual([1, 1]);
    expect(document.querySelector("link[rel=stylesheet]")?.getAttribute("href")).toBe(fake.css);
    // A second tap closes it (the chain button stays reachable beside the PC popover), a third opens it again.
    trigger().click();
    await settle();
    expect([FAKE_SHARE.mounts, FAKE_SHARE.opens, FAKE_SHARE.open]).toEqual([1, 1, false]);
    trigger().click();
    await settle();
    expect([FAKE_SHARE.mounts, FAKE_SHARE.opens, document.querySelectorAll("link[rel=stylesheet]").length]).toEqual([
      1, 2, 1,
    ]);
    // While it is open, the shell's Esc does nothing (the card's own step back would run under the sheet).
    const { Navigator } = await import("../../src/shell/nav.ts");
    const back = vi.spyOn(Navigator.prototype, "back");
    const esc = (): boolean => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    esc();
    expect(back).not.toHaveBeenCalled();
    FAKE_SHARE.open = false;
    esc();
    expect(back).toHaveBeenCalledTimes(1);
    expect(FAKE_SHARE.host?.card()).toEqual({ id: ID, path: `/open/${ID}` });
  });
});

describe("shell.ts and Copy (decision 129)", () => {
  beforeEach(() => {
    FakeWebSocket.last = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("MessageChannel", FakeMessageChannel);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows for every signed-in person, owner or member, and never for a person's link", async () => {
    for (const [path, level, token, shown] of [
      [`/${ID}`, "owner", OWNER, true],
      [`/${ID}`, "data", OWNER, true],
      [`/${ID}?via=${A}`, "view", `${A}~${OWNER}`, true],
      [`/${ID}/${LINK}/`, "data", undefined, false],
    ] as const) {
      await loadShellAt(path, token);
      expect(copyButton().hidden, path).toBe(true);
      welcome(level);
      expect(copyButton().hidden, `${path} ${level}`).toBe(!shown);
      expect(copyButton().getAttribute("aria-label")).toBe("Copy link");
    }
  });

  it("copies the address at the place, says where it opens, and From the start copies it with no place", async () => {
    const got = clipboard();
    await loadShellAt(`/${ID}#answers/week-2`, OWNER);
    welcome("data");
    expect(location.pathname).toBe(`/${ID}/answers/week-2`);
    copyButton().click();
    await settle();
    expect(got).toEqual([`${location.origin}/${ID}/answers/week-2`]);
    // No title from the page: the place's last segment names it.
    expect(toastText()).toBe("Copied · opens at «week-2»");
    const start = document.querySelector<HTMLButtonElement>("#note .act")!;
    expect(start.textContent).toBe("From the start");
    // The button arms after NOTE_ARM_MS, as every toast button does.
    await new Promise((r) => setTimeout(r, NOTE_ARM_MS + 20));
    start.click();
    await settle();
    expect(got.at(-1)).toBe(`${location.origin}/${ID}`);
    expect(toastText()).toBe("Copied · opens at the start of the card");
  });

  it("names the place by the page's title, unless it is the card's own; with no place it says Copied", async () => {
    const got = clipboard();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ token: OWNER, title: "Holidays", slug: "holidays" }), {
        status: 200,
      })) as typeof fetch;
    history.replaceState(null, "", `/${ID}#week-2`);
    document.head.innerHTML = '<meta name="kartka-content-origin" content="http://127.0.0.1:9">';
    document.body.innerHTML =
      '<p id="status" class="status" role="status"></p><main id="stage"></main><p class="agents">a</p>';
    vi.resetModules();
    await import("../../src/shell.ts");
    await settle();
    welcome("owner");
    const p = page();
    await p.call("ui.title", { t: "Week 2 answers" });
    await settle();
    copyButton().click();
    await settle();
    expect(got).toEqual([`${location.origin}/holidays-${ID}/week-2`]);
    expect(toastText()).toBe("Copied · opens at «Week 2 answers»");
    await p.call("ui.title", { t: "Holidays" });
    await settle();
    copyButton().click();
    await settle();
    expect(toastText()).toBe("Copied · opens at «week-2»");
    // Too long a title is refused by the bridge, and changes nothing.
    expect(code(await p.call("ui.title", { t: "x".repeat(10_000) }))).toBe(-32602);
    await settle();
    copyButton().click();
    await settle();
    expect(toastText()).toBe("Copied · opens at «week-2»");
  });
});

describe("shell.ts and kartka.share (decision 130)", () => {
  beforeEach(() => {
    FakeWebSocket.last = null;
    FAKE_SHARE.mounts = 0;
    FAKE_SHARE.opens = 0;
    FAKE_SHARE.open = false;
    FAKE_SHARE.host = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("MessageChannel", FakeMessageChannel);
    (
      window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }
    ).happyDOM.settings.handleDisabledFileLoadingAsSuccess = true;
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    activate(false);
    (
      window as unknown as { happyDOM: { settings: { handleDisabledFileLoadingAsSuccess: boolean } } }
    ).happyDOM.settings.handleDisabledFileLoadingAsSuccess = false;
  });

  it("the owner: opens the same panel as the button, at the page's place, only in a tap and once a second", async () => {
    await loadShellAt(`/${ID}`, OWNER);
    welcome("owner");
    const p = page();
    expect(res(await p.call("ui.canShare"))).toBe(true);
    // No tap: refused once the late activation's wait ends, and nothing opens.
    activate(false);
    const id = p.send("ui.share", undefined);
    await new Promise((r) => setTimeout(r, NAV_GATE.lateMs + 100));
    const late = p.response(id);
    expect(late && res(late)).toBe("unavailable");
    expect(FAKE_SHARE.opens).toBe(0);
    activate(true);
    expect(res(await p.call("ui.share", { place: "answers/week-2" }))).toBe("opened");
    await settle();
    expect([FAKE_SHARE.mounts, FAKE_SHARE.opens]).toEqual([1, 1]);
    expect(FAKE_SHARE.host?.card()).toEqual({ id: ID, path: `/open/${ID}`, at: "answers/week-2" });
    // Within the gap: refused.
    FAKE_SHARE.open = false;
    expect(res(await p.call("ui.share"))).toBe("unavailable");
    expect(FAKE_SHARE.opens).toBe(1);
    // The shell's own button shares the card with no place.
    trigger().click();
    await settle();
    expect(FAKE_SHARE.host?.card()).toEqual({ id: ID, path: `/open/${ID}` });
  });

  it("refuses a place that fails the place rule and bad params; a member gets Copy with its toast", async () => {
    const got = clipboard();
    await loadShellAt(`/${ID}`, OWNER);
    welcome("data");
    const p = page();
    activate(true);
    expect(res(await p.call("ui.canShare"))).toBe(true);
    for (const place of ["<b>", "a b", "../x", "a//b", "%2F", "x:~:text=y"])
      expect(res(await p.call("ui.share", { place })), place).toBe("unavailable");
    for (const bad of [{ place: 3 }, { place: "x", to: "y" }, "x", { place: "y".repeat(2000) }])
      expect(code(await p.call("ui.share", bad)), JSON.stringify(bad)).toBe(-32602);
    expect(got).toEqual([]);
    // The page's title names only the place on screen, not another place that the page asks for.
    await p.call("ui.title", { t: "Week 1 answers" });
    await settle();
    expect(res(await p.call("ui.share", { place: "week-2" }))).toBe("copied");
    expect(got).toEqual([`${location.origin}/${ID}/week-2`]);
    expect(toastText()).toBe("Copied · opens at «week-2»");
    expect(FAKE_SHARE.opens).toBe(0);
  });

  it("a place with `?` and a last slash: the copied address holds its path form; the toast names its last segment", async () => {
    const got = clipboard();
    await loadShellAt(`/${ID}`, OWNER);
    welcome("data");
    const p = page();
    activate(true);
    expect(res(await p.call("ui.share", { place: "!/items?id=3/" }))).toBe("copied");
    expect(got).toEqual([`${location.origin}/${ID}/!/items%3Fid=3/`]);
    expect(toastText()).toBe("Copied · opens at «items?id=3»");
  });

  it("the toast names the place from the page's own fragment, decoded once: never the path form's escapes", async () => {
    for (const [place, name] of [
      ["q/what%3F", "what?"],
      ["tag/50%25", "50%"],
      ["caf%c3%a9", "café"],
      ["caf%C3%A9", "café"],
      ["sec/%5Bdraft%5D", "[draft]"],
      ["x/%2541", "%41"],
    ] as const) {
      clipboard();
      await loadShellAt(`/${ID}`, OWNER);
      welcome("data");
      const p = page();
      activate(true);
      expect(res(await p.call("ui.share", { place })), place).toBe("copied");
      expect(toastText(), place).toBe(`Copied · opens at «${name}»`);
    }
  });

  it("a person's link: unavailable, and canShare is false", async () => {
    await loadShellAt(`/${ID}/${LINK}/`);
    welcome("data");
    const p = page();
    activate(true);
    expect(res(await p.call("ui.canShare"))).toBe(false);
    expect(res(await p.call("ui.share"))).toBe("unavailable");
    expect(FAKE_SHARE.opens).toBe(0);
  });
});
