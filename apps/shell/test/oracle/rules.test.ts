/// <reference types="vite/client" />
// The frozen rules of rules.ts against the real classes (CODEMAP 8, the oracles), on seeded event sequences: the outbox
// of a real Shell (the page's db.write through the bridge, the socket's write frames), the real Deck's switch (each
// card's `go` hook, the cards it makes), the real Viewer's go (the page's nav.go, the host's ui/open-link requests).
// Time is vitest's fake clock; steps cluster at the rules' own bounds. Floors make sure each branch of each rule ran.

import { NAV_GO_MAX_MS, type NavGoParams } from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import { WRITE_COALESCE_MS, type WriteOp } from "@kartka/proto/data";
import type { ArtifactId } from "@kartka/proto/ids";
import type { WriteMessage } from "@kartka/proto/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkAccess } from "../../src/client/access.ts";
import { addressOf } from "../../src/paths.ts";
import { Shell } from "../../src/client/shell.ts";
import { memoryStore } from "../../src/client/storage.ts";
import { Deck } from "../../src/shell/deck.ts";
import { cardBox } from "../../src/shell/stage.ts";
import { MemoryHistory, Navigator } from "../../src/shell/nav.ts";
import { OPEN_LINK_TIMEOUT_MS, Viewer, type ViewerDeps } from "../../src/viewer/app.ts";
import { FakeHost, type Msg } from "../dom/host-fakes.ts";
import {
  CONTENT,
  fakeClock,
  FakeMessageChannel,
  FakeSocket,
  harness,
  Page,
  tick,
  welcome,
} from "../dom/shell-fakes.ts";
import { artifactId, BASE_SEED, cases, Floor, Rng, show, validOp } from "../../../core/test/oracle/gen.ts";
import { openUrl } from "./frozen/apps/core/src/hosts.ts";
import { DeckGoRule, OutboxRule, ViewerGoRule } from "./rules.ts";

const NOW = Date.UTC(2026, 11, 24, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
});

const at = (name: string, run: number, step: number): string => `${name} run ${run} step ${step} (seed ${BASE_SEED})`;

/** A time step that lands on, just before and just after the gate's bounds, or anywhere. */
function gateStep(r: Rng, extra: number[]): number {
  const bounds = [NAV_GATE.mergeMs, NAV_GATE.burstMs, NAV_GATE.gapMs, NAV_GATE.windowMs, ...extra];
  return r.weighted<() => number>([
    [3, () => r.pick([0, 1])],
    [6, () => r.pick(bounds) + r.pick([-1, 0, 1])],
    [3, () => r.range(0, 1500)],
    [1, () => r.range(0, 40_000)],
  ])();
}

// ---------------------------------------------------------------------------------------------------------

describe("the outbox's join rule (Shell.#enqueue at the freeze, outbox.ts queueWrite now)", () => {
  it("sends the write frames the frozen rule gives, on seeded writes, clock steps and visibility", async () => {
    const r = Rng.for("outbox");
    const floor = new Floor();
    for (let run = 0; run < cases(40); run++) {
      const h = harness();
      h.shell.start();
      const s = h.connect();
      const page = h.handshake();
      const rule = new OutboxRule();
      let visible = true;
      let seq = 0;
      let acked = 0;
      const writes = (): WriteMessage[] => s.messages().flatMap((m) => (m.t === "write" ? [m] : []));
      const ackAll = async (): Promise<void> => {
        for (const w of writes().slice(acked)) {
          s.recv({ t: "ack", rid: w.rid, results: w.ops.map((op) => ({ path: op.path, v: 1, seq: ++seq })) });
          acked++;
        }
        await tick();
      };
      for (let step = 0; step < 40; step++) {
        const dt = r.weighted<() => number>([
          [4, () => 0],
          [4, () => r.range(1, WRITE_COALESCE_MS - 1)],
          [3, () => WRITE_COALESCE_MS + r.pick([-1, 0, 1])],
          [1, () => r.range(0, 3000)],
        ])();
        await vi.advanceTimersByTimeAsync(dt);
        const blink = r.bool(0.06);
        if (blink || r.bool(0.08)) {
          visible = !visible;
          h.setVisible(visible);
          h.shell.onVisibilityChange();
          if (!visible) rule.hidden();
          await tick();
        }
        if (blink) {
          // Hidden for a moment, then back: what waited went, so nothing joins it (5.4).
          visible = !visible;
          h.setVisible(visible);
          h.shell.onVisibilityChange();
          if (!visible) rule.hidden();
          await tick();
        }
        const ops = (r.bool(0.85) ? [validOp(r)] : [validOp(r), validOp(r)]) as WriteOp[];
        rule.enqueue(structuredClone(ops), Date.now(), visible);
        floor.add(rule.did);
        page.send("db.write", { ops });
        await tick();
        if (r.bool(0.5)) await ackAll();
      }
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS * 4);
        await ackAll();
      }
      // The frames went as JSON (a -0 is 0 there).
      expect(show(writes().map((w) => w.ops)), at("outbox", run, 40)).toBe(
        show(JSON.parse(JSON.stringify(rule.frames()))),
      );
      h.shell.stop();
    }
    expect(floor.missing(["joined", "held", "queued", "cut"], cases(20))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------

const A = "aaaaaaaaaaaa" as ArtifactId;
const B = "bbbbbbbbbbbb" as ArtifactId;
const C = "cccccccccccc" as ArtifactId;
const LINK = "Ab3_x-Z9.SECRETSECRETSECRETSECR";
const OWNER = "oMember01.1900000000.OWNERSECRETOWNERSECRET";

type Hooks = Parameters<ConstructorParameters<typeof Deck>[0]["makeCard"]>[1];
type Made = { id: ArtifactId; token: string; hooks: Hooks; socket: () => FakeSocket };

/** A real Deck whose cards are real Shells and Navigators over fakes; it keeps each card's hooks. */
function deckRig(token: string, flags: { visible: boolean; active: boolean }) {
  document.body.innerHTML = '<p id="status" class="status"></p><main id="stage" class="stage"></main>';
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (flags.visible ? "visible" : "hidden"),
  });
  const stage = document.getElementById("stage")!;
  const history = new MemoryHistory();
  const made: Made[] = [];
  const path = addressOf(A, token)!;
  const deck = new Deck({
    doc: document,
    history,
    location: { pathname: path.split("?")[0]!, search: path.includes("?") ? path.slice(path.indexOf("?")) : "" },
    reload: () => {},
    makeCard: (card, hooks) => {
      const box = cardBox(document, stage);
      const nav = new Navigator({
        card: card.id,
        history,
        clock: () => Date.now(),
        activation: () => flags.active,
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
        run: card.run,
        label: card.label,
        from: card.from,
        hit: card.hit,
        deck: true,
        ...(card.hidden ? { hidden: true as const } : {}),
      });
      let socket: FakeSocket | null = null;
      const shell = new Shell({
        ...hooks,
        id: card.id,
        access: linkAccess(card.token),
        wsUrl: `wss://kartka.test/ws/${card.id}`,
        contentBase: CONTENT,
        uploadUrl: `/api/${card.id}/files`,
        socket: (url, protocols, on) => (socket = new FakeSocket(url, protocols, on)),
        mountFrame: () => {
          throw new Error("no frame in this rig");
        },
        storage: memoryStore(),
        session: memoryStore(),
        watchStorage: () => () => {},
        fetch: vi.fn(),
        openWindow: () => {},
        clock: fakeClock(),
        nav,
        top: () => 0,
      });
      made.push({
        id: card.id,
        token: card.token,
        hooks,
        socket: () => {
          if (socket === null) throw new Error("no socket");
          return socket;
        },
      });
      return { shell, nav, box };
    },
    status: () => {},
    note: () => {},
    net: () => {},
    pill: () => {},
    cold: () => {},
    clock: () => Date.now(),
    activation: () => flags.active,
    random: (n) => new Uint8Array(n).fill(7),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  });
  deck.start(A, token);
  return { deck, made };
}

describe("the deck's switch gate (Deck.#onGo)", () => {
  it("opens the cards the frozen rule gives, on seeded taps, clock steps, visibility and targets", async () => {
    const r = Rng.for("deck-go");
    const floor = new Floor();
    for (let run = 0; run < cases(30); run++) {
      const flags = { visible: true, active: true };
      const token = r.bool() ? LINK : OWNER;
      const { made } = deckRig(token, flags);
      const screen = made[0]!;
      const rule = new DeckGoRule(
        () => Date.now(),
        () => flags.active,
      );
      let openUntil = -Infinity;
      for (let step = 0; step < 80; step++) {
        await vi.advanceTimersByTimeAsync(gateStep(r, [NAV_GO_MAX_MS]));
        if (Date.now() < openUntil && r.bool(0.3)) {
          // The opening card's socket refuses it (9.13 item 8): the opening ends now, a note says so.
          const s = made.at(-1)!.socket();
          s.on.open();
          s.recv({ t: "bye", reason: "revoked" });
          await tick();
          openUntil = -Infinity;
          floor.add("refused by its socket");
        }
        if (r.bool(0.08)) flags.visible = !flags.visible;
        flags.active = r.bool(0.6);
        const from = r.bool(0.85) || made.length === 1 ? screen : r.pick(made.slice(1));
        const p: NavGoParams = {
          id: r.weighted<() => ArtifactId>([
            [4, () => B],
            [2, () => C],
            [1, () => A],
            [2, () => artifactId(r) as ArtifactId],
          ])(),
        };
        if (r.bool(0.4)) p.row = r.pick(["r1", "borscht", "a-b_c"]);
        if (r.bool(0.3)) p.title = r.pick(["List", "Ölga"]);
        const now = Date.now();
        const want = rule.go({ id: from.id, token: from.token }, from === screen, now < openUntil, flags.visible, p);
        const before = made.length;
        from.hooks.go(p);
        const got = made.length > before ? { id: made.at(-1)!.id, token: made.at(-1)!.token } : null;
        expect(show(got), at("deck go", run, step)).toBe(
          show(want === null ? null : { id: want.id, token: want.token }),
        );
        expect(made.length - before, at("deck go count", run, step)).toBeLessThanOrEqual(1);
        floor.add(want === null ? `refused:${rule.refused}` : "opened");
        if (want !== null) openUntil = now + NAV_GO_MAX_MS;
        // A go that the gate refuses now waits up to NAV_GATE.lateMs for a late activation (PushGate.hold, PR-F1, a
        // change of rule): its wait ends here with the activation as it is, so the frozen answers still apply.
        if (rule.refused === "gate") await vi.advanceTimersByTimeAsync(NAV_GATE.lateMs);
      }
    }
    expect(
      floor.missing(
        [
          "opened",
          "refused:screen",
          "refused:opening",
          "refused:hidden",
          "refused:gap",
          "refused:token",
          "refused:gate",
        ],
        cases(10),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------

const ID = "abc123def456";
const SESSION = "vlAb3_x-Z9.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const PAGE = "<!doctype html><html><head><title>p</title></head><body></body></html>";
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
};
const toolText = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

/** A real Viewer with a page on its port, as viewer-go.test.ts mounts it. */
async function viewerRig(flags: { visible: boolean; active: boolean }) {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  const host = new FakeHost();
  const sockets: FakeSocket[] = [];
  const open = openUrl(ID as never);
  const viewer = new Viewer({
    doc: document,
    host,
    socket: (url, protocols, cb) => {
      const s = new FakeSocket(url, protocols, cb);
      sockets.push(s);
      return s;
    },
    fetch: vi.fn<ViewerDeps["fetch"]>(async () => ({ status: 200, text: async () => PAGE }) as unknown as Response),
    width: () => 400,
    visible: () => flags.visible,
    frame: () => {},
    clock: fakeClock(),
    activation: () => flags.active,
  });
  viewer.start();
  const send = (data: unknown): void => viewer.onMessage({ source: host, data });
  const answer = (req: Msg | undefined, result: unknown): void => {
    if (req === undefined) throw new Error("no request");
    send({ jsonrpc: "2.0", id: req.id, result });
  };
  answer(host.requests("ui/initialize")[0], {
    protocolVersion: "2026-01-26",
    hostInfo: { name: "h" },
    hostCapabilities: {},
    hostContext: CTX,
  });
  await tick();
  send({
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: toolText({ id: ID, title: "Groceries", version: 1, open_url: open }),
  });
  await tick();
  answer(
    host.requests("tools/call").at(-1),
    toolText({ id: ID, title: "Groceries", session: SESSION, exp: Date.now() + 600_000, open_url: open }),
  );
  await tick();
  sockets.at(-1)!.on.open();
  sockets.at(-1)!.recv(welcome());
  await tick();
  const win = document.querySelector<HTMLIFrameElement>("iframe.frame")!.contentWindow!;
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  viewer.onMessage({ source: win, data: { kartka: "hello", v: 1 } });
  const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, unknown[]];
  const page = new Page(call[2][0] as never);
  await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
  return { page, opens: () => host.requests("ui/open-link"), answer };
}

describe("the chat viewer's go gate (Viewer.#go)", () => {
  it("asks the host to open what the frozen rule gives, on seeded taps, clock steps, visibility and answers", async () => {
    const r = Rng.for("viewer-go");
    const floor = new Floor();
    for (let run = 0; run < cases(20); run++) {
      const flags = { visible: true, active: true };
      const v = await viewerRig(flags);
      const rule = new ViewerGoRule(
        () => Date.now(),
        () => flags.active,
      );
      let pending: { req: Msg; until: number } | null = null;
      for (let step = 0; step < 60; step++) {
        const dt = r.bool(0.03) ? OPEN_LINK_TIMEOUT_MS + r.pick([-1, 0, 1]) : gateStep(r, []);
        await vi.advanceTimersByTimeAsync(dt);
        await tick();
        if (pending !== null && Date.now() >= pending.until) {
          rule.settled();
          pending = null;
          floor.add("timed out");
        }
        if (pending !== null && r.bool(0.4)) {
          v.answer(pending.req, r.bool(0.8) ? {} : { isError: true });
          await tick();
          rule.settled();
          pending = null;
        }
        if (r.bool(0.08)) flags.visible = !flags.visible;
        flags.active = r.bool(0.6);
        const p: NavGoParams = { id: (r.bool(0.8) ? B : artifactId(r)) as ArtifactId };
        if (r.bool(0.4)) p.row = r.pick(["r1", "borscht", "a-b_c"]);
        const want = rule.go(flags.visible, p, (id) => openUrl(id as never));
        const before = v.opens().length;
        expect(await v.page.call("nav.go", p), at("viewer go answer", run, step)).toMatchObject({ result: null });
        await tick();
        const asked = v.opens().slice(before);
        expect(show(asked.map((m) => (m.params as { url: string }).url)), at("viewer go", run, step)).toBe(
          show(want === null ? [] : [want]),
        );
        floor.add(want === null ? `refused:${rule.refused}` : "asked");
        if (want !== null) pending = { req: asked[0]!, until: Date.now() + OPEN_LINK_TIMEOUT_MS };
        // As in the deck: the wait of a refused go for a late activation (PR-F1) ends with the activation as it is.
        if (rule.refused === "gate") await vi.advanceTimersByTimeAsync(NAV_GATE.lateMs);
      }
    }
    expect(
      floor.missing(["asked", "refused:wait", "refused:hidden", "refused:gap", "refused:gate"], cases(10)),
    ).toEqual([]);
    expect(floor.counts.get("timed out") ?? 0).toBeGreaterThan(0);
  });
});
