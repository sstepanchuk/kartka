// The card's frames through the Shell, with fake socket, frame and channel: the content token refresh (4.3).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CT_EXPIRY_MARGIN_MS } from "../../src/client/frames.ts";
import { BACKOFF_BASE_MS } from "../../src/client/conn.ts";
import { CONTENT, FakeMessageChannel, harness, HOUR, ID } from "./shell-fakes.ts";

const NOW = Date.UTC(2026, 11, 20, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("content token refresh (4.3)", () => {
  function started(): ReturnType<typeof harness> {
    const h = harness();
    h.shell.start();
    h.connect({ ctExp: NOW + 24 * HOUR });
    return h;
  }

  const ctReqs = (h: ReturnType<typeof harness>): number =>
    h
      .socket()
      .messages()
      .filter((m) => m.t === "ct_req").length;

  it("asks only when the tab is visible with under an hour left, then reloads the frame", async () => {
    const h = started();
    vi.setSystemTime(NOW + 22 * HOUR);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(0);

    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.setVisible(false);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(0);

    h.setVisible(true);
    h.shell.onVisibilityChange();
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);

    h.socket().recv({ t: "ct", ct: "ct-new", exp: NOW + 47 * HOUR, rev: "v1-aaaaaaaa" as never });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-new/v1-aaaaaaaa/index.html`);
  });

  it("an hour left exactly is not under an hour: the ask comes a millisecond later", () => {
    const h = started();
    vi.setSystemTime(NOW + 23 * HOUR);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(0);
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);
  });

  it("a tab visible for 24 hours refreshes just before expiry", async () => {
    const h = started();
    await vi.advanceTimersByTimeAsync(24 * HOUR - CT_EXPIRY_MARGIN_MS - 1);
    expect(ctReqs(h)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctReqs(h)).toBe(1);
  });

  it("a hidden tab waits for visibility", async () => {
    const h = started();
    h.setVisible(false);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(ctReqs(h)).toBe(0);
    h.setVisible(true);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);
  });

  it("a fresher token from a reconnect is used without asking", async () => {
    const h = started();
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    vi.setSystemTime(NOW + 23.5 * HOUR);
    h.connect({ ct: "ct-re", ctExp: NOW + 47 * HOUR, docs: [] });
    expect(ctReqs(h)).toBe(0);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-re/v1-aaaaaaaa/index.html`);
  });

  it("a publish soon after a refresh needs no ct_req: the reload's token opens the new rev", () => {
    const h = started();
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    h.socket().recv({ t: "ct", ct: "ct-new", exp: NOW + 47 * HOUR, rev: "v1-aaaaaaaa" as never });
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-new/v1-aaaaaaaa/index.html`);
    // Within CT_REQ_INTERVAL_MS the DO would ignore another ct_req; none is needed.
    h.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 47 * HOUR });
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
    expect(ctReqs(h)).toBe(1);
  });

  it("a ct answer that arrives after a reload does not reload the frame again", () => {
    const h = started();
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);
    // A publish lands before the answer; reload brings the new rev and a token for it.
    h.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 47 * HOUR });
    expect(h.frames).toHaveLength(2);
    h.socket().recv({ t: "ct", ct: "ct3", exp: NOW + 47 * HOUR, rev: "v2-bbbbbbbb" as never });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
  });
});
