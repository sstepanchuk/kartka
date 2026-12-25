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
 * Loads shell.ts at `path`. An owner address (`/open/<id>`, `?via=<A>`) asks the same URL for its token (decision 118):
 * the fetch answers `token`, and the deck starts once it is in.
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

describe("shell.ts and the share trigger (9.16 item 1)", () => {
  beforeEach(() => {
    FakeWebSocket.last = null;
    FAKE_SHARE.mounts = 0;
    FAKE_SHARE.opens = 0;
    FAKE_SHARE.open = false;
    FAKE_SHARE.host = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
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
    await loadShellAt(`/open/${ID}`, OWNER);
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
      [`/open/${ID}`, "data", OWNER],
      [`/open/${ID}?via=${A}`, "owner", `${A}~${OWNER}`],
    ] as const) {
      await loadShellAt(path, token);
      welcome(level);
      expect(trigger().hidden, `${path} ${level}`).toBe(true);
    }
  });

  it("loads share.js once on the first tap, opens the panel, closes it on the next, and the panel takes Esc while open", async () => {
    await loadShellAt(`/open/${ID}`, OWNER);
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
