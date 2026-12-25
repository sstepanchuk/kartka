// Smoke tests for shell.ts under happy-dom. shell.ts runs main() on import, so each test sets the address, the
// DOM and a fake WebSocket first, then imports a fresh copy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAV_RUN_RE } from "../../src/shell/nav.ts";
import { EN, STATUS_TEXT } from "../../src/shell/strings.ts";
import { LOCALE_HASH, LOCALE_VERSION } from "../../src/generated/locale.gen.ts";

const ID = "abc123def456";
const TOKEN = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";

class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  readonly url: string;
  readonly protocols: string[];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: string[] = [];

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.last = this;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}
}

async function loadShellAt(path: string): Promise<string> {
  // A state left by an earlier test stays, as the browser keeps history.state across a reload.
  history.replaceState(history.state, "", path);
  // A closed local port, so a mounted frame never reaches the network.
  document.head.innerHTML = '<meta name="kartka-content-origin" content="http://127.0.0.1:9">';
  document.body.innerHTML =
    '<p id="status" class="status" role="status"></p><main id="stage"></main><p class="agents">a</p>';
  vi.resetModules();
  await import("../../src/shell.ts");
  return document.getElementById("status")?.textContent ?? "";
}

describe("shell.ts", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWebSocket.last = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("says this link doesn't work at a non-artifact address and opens no socket", async () => {
    expect(await loadShellAt("/")).toBe("This link doesn't work. Ask the person who shared it for a new link.");
    expect(FakeWebSocket.last).toBeNull();
    expect(document.documentElement.getAttribute("data-state")).toBe("link");
  });

  it("puts the pill, the line, the toast, the loader and the share trigger first in #stage, over the card (9.13 items 5 and 7, 9.15 item 10)", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    expect([...document.body.children].map((e) => e.id || e.className)).toEqual(["status", "stage", "agents"]);
    expect([...document.getElementById("stage")!.children].map((e) => e.id || e.className)).toEqual([
      "line",
      "note",
      "back",
      "loader",
      "share",
      "card",
    ]);
    // The cold open: the card's box waits unseen behind the loader.
    expect(document.getElementById("stage")!.getAttribute("data-cold")).toBe("wait");
    const toast = document.getElementById("note")!;
    expect([toast.className, toast.getAttribute("role"), toast.getAttribute("aria-live"), toast.hidden]).toEqual([
      "toast",
      "status",
      "polite",
      true,
    ]);
  });

  it("starts loading at /<id>/<token>/ with the token only in the subprotocol", async () => {
    expect(await loadShellAt(`/${ID}/${TOKEN}/`)).toBe(STATUS_TEXT.loading);
    expect(document.documentElement.getAttribute("data-state")).toBe("loading");
    const ws = FakeWebSocket.last;
    expect(ws?.url).toBe(`${location.protocol === "http:" ? "ws:" : "wss:"}//${location.host}/ws/${ID}`);
    expect(ws?.protocols).toEqual(["kartka.v1", TOKEN]);
    ws?.onopen?.();
    expect(ws?.sent).toEqual(['{"t":"hello"}']);
  });

  it("a welcome mounts the sandboxed frame in the stage and hides the status bar", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        level: "data",
        person: "P",
        version: 1,
        rev: "v1-aaaaaaaa",
        ct: "1.x",
        ctExp: Date.now() + 1e8,
        seq: 0,
        docs: [],
      }),
    });
    const frame = document.querySelector("#stage iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame?.getAttribute("src")).toBe(`http://127.0.0.1:9/${ID}/1.x/v1-aaaaaaaa/index.html`);
    expect(document.body.classList.contains("has-frame")).toBe(true);
    expect(document.getElementById("status")?.hidden).toBe(true);
    expect(document.documentElement.getAttribute("data-state")).toBe("live");
    expect(frame?.getAttribute("title")).toBe("Artifact");
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "revoked" }) });
    expect(document.querySelector("#stage iframe")).toBeNull();
    expect(document.body.classList.contains("has-frame")).toBe(false);
    expect(document.getElementById("status")?.textContent).toBe(`${STATUS_TEXT.gone} ${STATUS_TEXT.goneAsk}`);
    expect(document.documentElement.getAttribute("data-state")).toBe("link");
  });

  it("names the frame with the page's localStorage from this device's and its sessionStorage from this tab's; an older shell's key is neither read nor removed", async () => {
    localStorage.setItem(`kartka:${ID}`, '{"theme":"dark"}');
    localStorage.setItem(`art:local:${ID}`, "{}");
    sessionStorage.setItem(`kartka:${ID}`, '{"tab":"2"}');
    try {
      await loadShellAt(`/${ID}/${TOKEN}/`);
      // The sweep of the keys from before B24 ran for one release; MG1's release dropped it (decision 125).
      expect(localStorage.getItem(`art:local:${ID}`)).toBe("{}");
      const ws = FakeWebSocket.last;
      ws?.onopen?.();
      ws?.onmessage?.({
        data: JSON.stringify({
          t: "welcome",
          level: "data",
          person: "P",
          version: 1,
          rev: "v1-aaaaaaaa",
          ct: "1.x",
          ctExp: Date.now() + 1e8,
          seq: 0,
          docs: [],
        }),
      });
      expect(document.querySelector("#stage iframe")?.getAttribute("name")).toBe(
        `kartka-storage:${ID}:{"local":{"theme":"dark"},"session":{"tab":"2"}}`,
      );
    } finally {
      localStorage.clear();
      sessionStorage.clear();
    }
  });
});

describe("shell.ts in the phone's language (decision 121)", () => {
  const uk = {
    "Завантаження…": "loading",
    "Посилання не працює.": "gone",
    "Попросіть нове посилання в того, хто ним поділився.": "goneAsk",
  };
  let fetched: string[] = [];
  /** The phone's languages; the locale file answers `body` (or fails). */
  const phone = (languages: string[], body: () => Promise<Response>): void => {
    fetched = [];
    Object.defineProperty(navigator, "languages", { value: languages, configurable: true });
    vi.stubGlobal("fetch", (url: string) => {
      fetched.push(url);
      return body();
    });
  };
  const file = (words: Record<string, string>): Response => {
    const keys = Object.keys(EN) as (keyof typeof EN)[];
    return new Response(JSON.stringify({ v: LOCALE_VERSION, shell: keys.map((k) => words[k] ?? `${EN[k]} (uk)`) }), {
      status: 200,
    });
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };

  beforeEach(() => {
    vi.resetModules();
    FakeWebSocket.last = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    delete (navigator as { languages?: unknown }).languages;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.documentElement.lang = "en";
  });

  it("Ukrainian: one fetch of /l-uk.<hash>.json; the end screen and lang are Ukrainian, and the card did not wait", async () => {
    const words = Object.fromEntries(Object.entries(uk).map(([w, k]) => [k, w]));
    phone(["uk-UA", "en"], async () => file(words));
    await loadShellAt(`/${ID}/${TOKEN}/`);
    // The socket opens before the table is in.
    expect(FakeWebSocket.last).not.toBeNull();
    await settle();
    expect(fetched).toEqual([`/l-uk.${LOCALE_HASH}.json`]);
    expect(document.documentElement.lang).toBe("uk");
    expect(document.getElementById("status")?.textContent).toBe("Завантаження…");
    FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "revoked" }) });
    expect(document.getElementById("status")?.textContent).toBe(
      "Посилання не працює. Попросіть нове посилання в того, хто ним поділився.",
    );
  });

  it("an old hash (404): English, after one fetch; Russian alone: English with no fetch; ru then uk: Ukrainian", async () => {
    phone(["uk"], async () => new Response("Not found", { status: 404 }));
    await loadShellAt("/");
    await settle();
    expect(fetched).toHaveLength(1);
    expect(document.getElementById("status")?.textContent).toBe(`${STATUS_TEXT.gone} ${STATUS_TEXT.goneAsk}`);
    expect(document.documentElement.lang).toBe("en");
    phone(["ru-RU", "ru"], async () => file({}));
    await loadShellAt("/");
    await settle();
    expect(fetched).toEqual([]);
    phone(["ru", "uk"], async () => file({ gone: "Посилання не працює.", goneAsk: "Попросіть." }));
    await loadShellAt("/");
    await settle();
    expect(fetched).toEqual([`/l-uk.${LOCALE_HASH}.json`]);
    expect(document.getElementById("status")?.textContent).toBe("Посилання не працює. Попросіть.");
  });
});

describe("shell.ts on an owner address (decision 118)", () => {
  const OWNER = "oMember01.1900000000.OWNERSECRETOWNERSECRET";
  const A = "aaaaaaaaaaaa";
  let fetched: { url: string; init: RequestInit }[] = [];
  /** The page's token request answers `answer` (a function of the call's number). */
  const answer = (make: (n: number) => Response | Promise<Response>): void => {
    fetched = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return make(fetched.length);
    });
  };
  const json = (token: unknown): Response =>
    new Response(JSON.stringify({ token }), { status: 200, headers: { "Content-Type": "application/json" } });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const statusEl = (): HTMLElement => document.getElementById("status")!;

  beforeEach(() => {
    vi.resetModules();
    FakeWebSocket.last = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks the same address for the token, with the custom header and no redirect; the socket gets it, the address none", async () => {
    answer(() => json(OWNER));
    await loadShellAt(`/open/${ID}#row`);
    await settle();
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.url).toBe(`/open/${ID}`);
    expect(fetched[0]!.init).toMatchObject({
      headers: { "Kartka-Request": "owner-token" },
      redirect: "manual",
      cache: "no-store",
      credentials: "same-origin",
    });
    expect(FakeWebSocket.last?.protocols).toEqual(["kartka.v1", OWNER]);
    expect(location.pathname + location.search + location.hash).toBe(`/open/${ID}#row`);
    expect(JSON.stringify(history.state)).not.toContain("OWNERSECRET");
    expect(document.documentElement.outerHTML).not.toContain("OWNERSECRET");
  });

  it("through card A: the canonical /open/<id>?via=<A> in the address, and the follow token <A>~<owner> to the socket", async () => {
    answer(() => json(`${A}~${OWNER}`));
    await loadShellAt(`/open/${ID}?fbclid=x&via=${A}`);
    await settle();
    expect(location.pathname + location.search).toBe(`/open/${ID}?via=${A}`);
    expect(fetched[0]!.url).toBe(`/open/${ID}?via=${A}`);
    expect(FakeWebSocket.last?.protocols).toEqual(["kartka.v1", `${A}~${OWNER}`]);
  });

  it("Access's sign-in, a 401 or a 404: Session ended, and Sign in again reloads; nothing reloads by itself", async () => {
    const reload = vi.fn();
    for (const res of [new Response(null, { status: 401 }), new Response("Not found", { status: 404 }), json(42)]) {
      answer(() => res);
      vi.spyOn(location, "reload").mockImplementation(reload);
      await loadShellAt(`/open/${ID}`);
      await settle();
      expect(statusEl().textContent).toBe("Session ended. Sign in to open this card again. Sign in again");
      expect(document.documentElement.getAttribute("data-state")).toBe("session");
      const button = statusEl().querySelector("button")!;
      expect(button.textContent).toBe("Sign in again");
      expect(FakeWebSocket.last).toBeNull();
      expect(reload).not.toHaveBeenCalled();
      button.click();
      expect(reload).toHaveBeenCalledTimes(1);
      reload.mockClear();
    }
  });

  it("a token of another shape: This link doesn't work, with no button", async () => {
    for (const [path, token] of [
      [`/open/${ID}`, `${A}~${OWNER}`],
      [`/open/${ID}?via=${A}`, OWNER],
      [`/open/${ID}`, "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA"],
    ] as const) {
      answer(() => json(token));
      await loadShellAt(path);
      await settle();
      expect(statusEl().textContent, path).toBe("This link doesn't work.");
      expect(document.documentElement.getAttribute("data-state")).toBe("link");
      expect(statusEl().querySelector("button")).toBeNull();
      expect(FakeWebSocket.last).toBeNull();
    }
  });

  it("a network error: No connection, then it asks again when the browser comes online", async () => {
    answer((n) => (n === 1 ? Promise.reject(new TypeError("offline")) : json(OWNER)));
    await loadShellAt(`/open/${ID}`);
    await settle();
    expect(statusEl().textContent).toBe("No connection. Check your internet connection. Try again or press R");
    expect(document.documentElement.getAttribute("data-state")).toBe("net");
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(fetched).toHaveLength(2);
    expect(FakeWebSocket.last?.protocols).toEqual(["kartka.v1", OWNER]);
  });

  it("Try again on No connection asks again at once, with no reload, behind the loader; the deck's Try again after it", async () => {
    const reload = vi.fn();
    vi.spyOn(location, "reload").mockImplementation(reload);
    answer((n) => (n === 1 ? Promise.reject(new TypeError("offline")) : json(OWNER)));
    await loadShellAt(`/open/${ID}`);
    await settle();
    const stage = document.getElementById("stage")!;
    expect(stage.getAttribute("data-cold")).toBe("in");
    statusEl().querySelector("button")!.click();
    expect(document.documentElement.getAttribute("data-state")).toBe("loading");
    expect(stage.getAttribute("data-cold")).toBe("wait");
    await settle();
    expect(fetched).toHaveLength(2);
    expect(reload).not.toHaveBeenCalled();
    // The online event no longer asks a third time.
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(fetched).toHaveLength(2);
    expect(FakeWebSocket.last?.protocols).toEqual(["kartka.v1", OWNER]);
  });

  it("an owner token in the path (an old bookmark from before decision 118) is a dead link: the token never runs (item B3)", async () => {
    answer(() => json("unused"));
    for (const old of [`/${ID}/${OWNER}/#row`, `/${ID}/${A}~${OWNER}/`]) {
      history.replaceState({ keep: 1 }, "", "/");
      const len = history.length;
      FakeWebSocket.last = null;
      // The link holder's end screen, as at any address with no card (decision 119): no socket, no token request.
      expect(await loadShellAt(old), old).toBe(`${STATUS_TEXT.gone} ${STATUS_TEXT.goneAsk}`);
      expect(document.documentElement.getAttribute("data-state"), old).toBe("link");
      expect(FakeWebSocket.last, old).toBeNull();
      expect(fetched, old).toEqual([]);
      // Nothing is written: the address, the entry and its state stay as they came.
      expect(location.pathname + location.hash, old).toBe(old);
      expect([history.length, history.state], old).toEqual([len, { keep: 1 }]);
      expect(document.querySelector("#stage iframe"), old).toBeNull();
    }
  });

  it("a link page keeps its own address: its token is the person's own link", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    expect(location.pathname).toBe(`/${ID}/${TOKEN}/`);
  });
});

describe("shell.ts bridge listener", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("answers a hello only from the mounted iframe's contentWindow", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        level: "view",
        person: "P",
        version: 1,
        rev: "v1-aaaaaaaa",
        ct: "1.x",
        ctExp: Date.now() + 1e8,
        seq: 0,
        docs: [],
      }),
    });
    const frame = document.querySelector<HTMLIFrameElement>("#stage iframe");
    if (!frame) throw new Error("no frame");
    // happy-dom gives no window while iframe loading is disabled; the shell reads contentWindow at message time.
    const posted = vi.fn();
    const win = { postMessage: posted };
    Object.defineProperty(frame, "contentWindow", { value: win, configurable: true });
    const foreign = { postMessage: vi.fn() };
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: foreign as never }));
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: window as never }));
    expect(posted).not.toHaveBeenCalled();
    expect(foreign.postMessage).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: win as never }));
    expect(posted).toHaveBeenCalledTimes(1);
    // The shell declares navigation (9.12) with the entry the frame starts at: a first open, no fragment. It takes
    // nav.go too (9.13).
    expect(posted.mock.calls[0]?.[0]).toEqual({ kartka: "port", v: 1, nav: { v: 1, at: { i: 0, h: "" }, go: true } });
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "deleted" }) });
  });
});

describe("shell.ts navigation (9.12)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("a first open makes the current top entry the card's first one, with the address's fragment", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/#photo-1`);
    // A first open makes a new run (9.13 item 4).
    expect(history.state).toEqual({ kartka: 1, c: ID, i: 0, h: "#photo-1", r: expect.stringMatching(NAV_RUN_RE) });
    expect(location.pathname).toBe(`/${ID}/${TOKEN}/`);
    expect(location.hash).toBe("#photo-1");
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        level: "view",
        person: "P",
        version: 1,
        rev: "v1-aaaaaaaa",
        ct: "1.x",
        ctExp: Date.now() + 1e8,
        seq: 0,
        docs: [],
      }),
    });
    // The frame opens at the entry's fragment.
    expect(document.querySelector("#stage iframe")?.getAttribute("src")).toBe(
      `http://127.0.0.1:9/${ID}/1.x/v1-aaaaaaaa/index.html#photo-1`,
    );
    // Esc in the shell page at the card's first entry leaves the tab's history alone.
    const len = history.length;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
    expect([history.length, location.hash]).toEqual([len, "#photo-1"]);
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "deleted" }) });
  });

  it("a fragment out of form is not kept; another card's state counts as a first open", async () => {
    history.replaceState({ kartka: 1, c: "zzz999zzz999", i: 3, h: "#x" }, "", "/");
    await loadShellAt(`/${ID}/${TOKEN}/#${"a".repeat(300)}`);
    expect(history.state).toEqual({ kartka: 1, c: ID, i: 0, h: "", r: expect.stringMatching(NAV_RUN_RE) });
    expect(location.hash).toBe("");
  });
});
