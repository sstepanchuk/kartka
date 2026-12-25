// Self-tests of the shared dom test support (CODEMAP 8): one small check per helper.
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_TEXT } from "../../../src/shell/strings.ts";
import { bootShell, CLOSED_ORIGIN, loadPage, resetPage, staticIndex } from "./page.ts";
import { channelClass, FakePort, portPair } from "./port.ts";
import { task, tick } from "./tick.ts";
import { FakeWebSocket, installFakeWebSocket } from "./websocket.ts";

afterEach(() => {
  resetPage();
  vi.unstubAllGlobals();
});

describe("support/port: FakePort", () => {
  it("delivers on a microtask, by reference or as a clone, and never to or from a closed port", async () => {
    const [a, b] = portPair();
    const got: unknown[] = [];
    b.onmessage = (e) => got.push(e.data);
    const sent = { n: 1 };
    a.postMessage(sent);
    expect(got).toEqual([]);
    await tick(1);
    expect(got[0]).toBe(sent);

    const [c, d] = portPair({ clone: true });
    const heard: unknown[] = [];
    d.addEventListener("message", (e) => heard.push(e.data));
    c.postMessage(sent);
    sent.n = 2;
    await tick(1);
    expect(heard).toEqual([{ n: 1 }]);
    expect(() => c.postMessage({ f: () => 1 })).toThrow();

    d.close();
    c.postMessage("late");
    a.close();
    a.postMessage("never");
    await tick();
    expect([heard, got.length]).toEqual([[{ n: 1 }], 1]);

    const Channel = channelClass();
    vi.stubGlobal("MessageChannel", Channel);
    const ch = new MessageChannel() as unknown as InstanceType<typeof Channel>;
    expect([Channel.made.length, ch.port1 instanceof FakePort, ch.port1.peer]).toEqual([1, true, ch.port2]);
  });
});

describe("support/websocket: FakeWebSocket", () => {
  it("stands in for WebSocket: records, opens, answers and drops only when told", () => {
    const WS = installFakeWebSocket();
    const ws = new WebSocket("wss://kartka.test/ws/abc123def456", ["kartka.v1", "tok"]);
    expect([WS.last, WS.all.length]).toEqual([ws, 1]);
    const fake = WS.last!;
    const seen: string[] = [];
    fake.onopen = () => seen.push("open");
    fake.onmessage = (e) => seen.push(String(e.data));
    fake.onclose = (e) => seen.push(`close ${e.code}`);
    expect([fake.url, fake.protocols, fake.readyState]).toEqual([
      "wss://kartka.test/ws/abc123def456",
      ["kartka.v1", "tok"],
      FakeWebSocket.CONNECTING,
    ]);
    fake.open();
    fake.send('{"t":"hello"}');
    fake.send("ping");
    fake.recv({ t: "bye", reason: "revoked" });
    fake.drop(4000);
    expect(seen).toEqual(["open", '{"t":"bye","reason":"revoked"}', "close 4000"]);
    expect(fake.messages()).toEqual([{ t: "hello" }]);
    WS.reset();
    expect(WS.last).toBeNull();
  });
});

describe("support/tick: tick and task", () => {
  it("runs a promise chain in microtasks and a timer in one task", async () => {
    let depth = 0;
    void Promise.resolve()
      .then(() => depth++)
      .then(() => depth++)
      .then(() => depth++);
    await tick();
    expect(depth).toBe(3);
    let fired = false;
    setTimeout(() => (fired = true), 0);
    await tick();
    expect(fired).toBe(false);
    await task();
    expect(fired).toBe(true);
  });
});

describe("support/page: the page from static/index.html", () => {
  it("puts the file's html, head and body in place without its script and stylesheet", async () => {
    const page = await loadPage({ path: "/x/" });
    expect(page).toEqual({ scripts: ["/shell.js"], styles: ["/shell.css"] });
    expect(await staticIndex()).toContain('<script type="module" src="/shell.js"></script>');
    expect([
      location.pathname,
      document.documentElement.getAttribute("lang"),
      document.documentElement.getAttribute("data-state"),
    ]).toEqual(["/x/", "en", "loading"]);
    expect([...document.body.children].map((e) => e.id || e.className)).toEqual(["status", "stage", "agents"]);
    expect(document.querySelectorAll("script, link[rel=stylesheet]")).toHaveLength(0);
    expect(document.querySelector('meta[name="kartka-content-origin"]')?.getAttribute("content")).toBe(CLOSED_ORIGIN);
    expect(document.title).toBe("kartka");
  });

  it("boots shell.ts at a link address: the socket opens with the token only in the subprotocol", async () => {
    const WS = installFakeWebSocket();
    const token = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
    await bootShell({ path: `/abc123def456/${token}/` });
    expect(document.getElementById("status")?.textContent).toBe(STATUS_TEXT.loading);
    expect(WS.all).toHaveLength(1);
    expect(WS.last?.url).toBe(`${location.protocol === "http:" ? "ws:" : "wss:"}//${location.host}/ws/abc123def456`);
    expect(WS.last?.protocols).toEqual(["kartka.v1", token]);
    WS.last?.open();
    expect(WS.last?.sent).toEqual(['{"t":"hello"}']);
  });
});
