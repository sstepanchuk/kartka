// What rt takes from the shell, as a table (ARCHITECTURE 9.2, 9.7, 9.12, 9.13): the port message in
// every shape (who sends it, its `kartka` and `v`, its port, its `base`, its `nav`), then each message the shell may
// post on the port, hostile shapes included, with what rt did with it. Recorded from the code before the rewrite
// (./rt-golden/bridge-*.txt): one parse per shell message must keep every line. The last table is the frame's own
// address read at boot (rt/boot.ts): its base for files, its origin for outside links, its artifact for the
// window.name mirror, for every address shape a frame may boot at, with and without a <base> and the port's base.
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import { STORAGE_NAME_PREFIX } from "@kartka/proto/storage";
import { NAV_VERSION } from "@kartka/proto/nav";
import { ORIGIN } from "@kartka/site/hosts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, stopAll, stopEvents, task, type Req } from "./rt-fakes.ts";

const SELF = "abcdefghijkl";
const PAGE = `/${SELF}/CT/v1-abcdefgh/index.html`;
const BASE = `${ORIGIN.content}/${SELF}/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v3-abcdefgh/`;
const NAV = { v: NAV_VERSION, at: { i: 0, h: "" } };
const FILE = "abcdefghij012345";

beforeEach(() => {
  // nav.probe asks the hit test, which happy-dom lacks: an empty corner.
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: () => [document.body, document.documentElement],
  });
});

afterEach(() => {
  delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
  stopAll();
  stopEvents();
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
  history.replaceState(null, "", "/");
});

const show = (r: Req): string =>
  `${r.method}${r.params === undefined ? "" : JSON.stringify(r.params, (k, v) => (k === "e" ? "<e>" : v))}`;

/** What rt did with a port message: the calls it let out, the nav it took, the base, the pill's room. */
async function port(
  data: unknown,
  how: { source?: "parent" | "other" | "none"; ports?: number; twice?: unknown } = {},
): Promise<string> {
  history.replaceState(null, "", PAGE);
  const s = connect({}, true);
  void s.rt.kartka.me();
  const source = how.source === "other" ? { postMessage: vi.fn() } : how.source === "none" ? null : s.parent;
  const ports = Array.from({ length: how.ports ?? 1 }, () => s.page as unknown as MessagePort);
  window.dispatchEvent(new MessageEvent("message", { data, source: source as unknown as Window, ports }));
  if (how.twice !== undefined)
    window.dispatchEvent(
      new MessageEvent("message", {
        data: how.twice,
        source: s.parent as unknown as Window,
        ports: [s.page as unknown as MessagePort],
      }),
    );
  await task();
  await task();
  const top = document.documentElement.style.getPropertyValue("--kartka-top");
  const base = s.rt.bridge.base;
  history.pushState({ p: 1 }, "", "#pushed");
  const a = document.createElement("a");
  a.setAttribute("href", "kartka:bbbbbbbbbbbb");
  document.body.append(a);
  const e = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(e, "isTrusted", { value: true });
  Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
  a.dispatchEvent(e);
  await task();
  const files = await Promise.race([s.rt.kartka.use("files"), task().then(() => "pending" as const)]);
  const url = files === "pending" ? "pending" : files === null ? "none" : files.url(FILE);
  const sent = s.reqs.filter((r) => r.method !== "ui.pos").map(show);
  // Whether rt took the port's base; its effect shows in files.url (rt keeps it in its own form).
  return `base=${base === null ? "-" : "taken"} top=${top || "-"} files=${url} sent=${sent.join(" ") || "-"}`;
}

const P = (extra: Record<string, unknown>): Record<string, unknown> => ({
  kartka: "port",
  v: BRIDGE_VERSION,
  ...extra,
});

const PORTS: readonly [string, unknown, Parameters<typeof port>[1]?][] = [
  ["plain", P({})],
  ["from another window", P({}), { source: "other" }],
  ["from no window", P({}), { source: "none" }],
  ["without a port", P({}), { ports: 0 }],
  ["with two ports", P({}), { ports: 2 }],
  ["v 2", P({ v: 2 })],
  ["v missing", { kartka: "port" }],
  ["v as a string", P({ v: "1" })],
  ["kartka hello", { kartka: "hello", v: BRIDGE_VERSION }],
  ["a string", "port"],
  ["null", null],
  ["an array", [P({})]],
  ["then a second port with nav", P({}), { twice: P({ nav: NAV }) }],
  ["base", P({ base: BASE })],
  ["base http", P({ base: BASE.replace("https:", "http:") })],
  ["base without the slash", P({ base: BASE.slice(0, -1) })],
  ["base with a file", P({ base: `${BASE}index.html` })],
  ["base with a query", P({ base: `${BASE}?x=1` })],
  ["base with a fragment", P({ base: `${BASE}#x` })],
  ["base with credentials", P({ base: BASE.replace("https://", "https://u:p@") })],
  ["base with a bad id", P({ base: BASE.replace(SELF, "NOT-AN-ID") })],
  ["base with a bad rev", P({ base: BASE.replace("v3-abcdefgh", "v0-abcdefgh") })],
  ["base with an empty ct", P({ base: BASE.replace("/1767225600.AAAAAAAAAAAAAAAAAAAAAA/", "//") })],
  ["base with _f", P({ base: `${BASE}_f/` })],
  ["base not a string", P({ base: 42 })],
  ["base not normal", P({ base: BASE.replace("https://", "HTTPS://") })],
  ["nav", P({ nav: NAV })],
  ["nav with base", P({ base: BASE, nav: NAV })],
  ["nav v 2", P({ nav: { ...NAV, v: 2 } })],
  ["nav without at", P({ nav: { v: NAV_VERSION } })],
  ["nav at not an object", P({ nav: { v: NAV_VERSION, at: "x" } })],
  ["nav i -1", P({ nav: { v: NAV_VERSION, at: { i: -1, h: "" } } })],
  ["nav i 1.5", P({ nav: { v: NAV_VERSION, at: { i: 1.5, h: "" } } })],
  ["nav i as a string", P({ nav: { v: NAV_VERSION, at: { i: "0", h: "" } } })],
  ["nav i 3", P({ nav: { v: NAV_VERSION, at: { i: 3, h: "" } } })],
  ["nav e", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "", e: "k.abc.1" } } })],
  ["nav e bad", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "", e: "k abc" } } })],
  ["nav e a number", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "", e: 5 } } })],
  ["nav h", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#a" } } })],
  ["nav h bad", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#a b" } } })],
  ["nav h #", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#" } } })],
  ["nav h missing", P({ nav: { v: NAV_VERSION, at: { i: 0 } } })],
  ["nav s", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "", e: "k.abc.1", s: { tab: 2 } } } })],
  ["nav go", P({ nav: { ...NAV, go: true } })],
  ["nav go 1", P({ nav: { ...NAV, go: 1 } })],
  ["nav go a string", P({ nav: { ...NAV, go: "true" } })],
  ["nav top 36", P({ nav: { ...NAV, top: 36 } })],
  ["nav top 0", P({ nav: { ...NAV, top: 0 } })],
  ["nav top 200", P({ nav: { ...NAV, top: 200 } })],
  ["nav top 201", P({ nav: { ...NAV, top: 201 } })],
  ["nav top 1.5", P({ nav: { ...NAV, top: 1.5 } })],
  ["nav top a string", P({ nav: { ...NAV, top: "36" } })],
  ["nav hit", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#r", hit: "r" }, go: true } })],
  ["nav hit with e", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#r", hit: "r", e: "k.1" }, go: true } })],
  ["nav hit with pos", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#r", hit: "r", pos: { y: 1 } }, go: true } })],
  ["nav hit bad", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#r", hit: "a.b" }, go: true } })],
  ["nav hit a number", P({ nav: { v: NAV_VERSION, at: { i: 0, h: "#r", hit: 3 }, go: true } })],
  ["nav not an object", P({ nav: "yes" })],
];

/** What rt did with one message on an open port with nav: the page's events, its address and state, rt's answers. */
async function message(data: unknown, before?: (s: ReturnType<typeof connect>) => Promise<unknown>): Promise<string> {
  history.replaceState(null, "", PAGE);
  const s = connect({ nav: NAV });
  await task();
  await task();
  const ready = await before?.(s);
  const seen: string[] = [];
  const off = new AbortController();
  for (const t of ["popstate", "hashchange"])
    addEventListener(t, (e) => seen.push(`${t}${t === "popstate" ? JSON.stringify((e as PopStateEvent).state) : ""}`), {
      signal: off.signal,
    });
  const from = s.reqs.length;
  (s.page.peer as unknown as { postMessage(d: unknown): void }).postMessage(data);
  await task();
  await task();
  off.abort();
  const sent = s.reqs
    .slice(from)
    .filter((r) => r.method !== "ui.pos")
    .map(show);
  const overflow = document.documentElement.style.getPropertyValue("overflow");
  return `events=${seen.join(",") || "-"} hash=${location.hash || "-"} state=${JSON.stringify(history.state)} overflow=${overflow || "-"} sent=${sent.join(" ") || "-"}${ready === undefined ? "" : ` ${String(ready)}`}`;
}

const N = (method: string, params?: unknown): Record<string, unknown> => ({
  jsonrpc: "2.0",
  method,
  ...(params === undefined ? {} : { params }),
});

const STATE = { e: "k.1", i: 1, h: "#a" };
const MESSAGES: readonly [string, unknown][] = [
  ["nav.state", N("nav.state", STATE)],
  ["nav.state with s", N("nav.state", { ...STATE, s: { tab: 2 } })],
  ["nav.state e missing", N("nav.state", { i: 1, h: "#a" })],
  ["nav.state e a number", N("nav.state", { ...STATE, e: 5 })],
  ["nav.state i as a string", N("nav.state", { ...STATE, i: "1" })],
  ["nav.state i 1.5", N("nav.state", { ...STATE, i: 1.5 })],
  ["nav.state i -1", N("nav.state", { ...STATE, i: -1 })],
  ["nav.state h bad", N("nav.state", { ...STATE, h: "#a b" })],
  ["nav.state h a number", N("nav.state", { ...STATE, h: 7 })],
  ["nav.state h missing", N("nav.state", { e: "k.1", i: 1 })],
  ["nav.state d", N("nav.state", { ...STATE, d: true })],
  ["nav.state d a string", N("nav.state", { ...STATE, d: "yes" })],
  ["nav.state z bad", N("nav.state", { ...STATE, z: 5 })],
  ["nav.state pos", N("nav.state", { ...STATE, pos: { y: 0 } })],
  ["nav.state params null", N("nav.state", null)],
  ["nav.state params an array", N("nav.state", [STATE])],
  ["nav.state no params", N("nav.state")],
  ["nav.probe", N("nav.probe", { n: 1, x: 0, y: 0, w: 10, h: 10 })],
  ["nav.probe an extra key", N("nav.probe", { n: 1, x: 0, y: 0, w: 10, h: 10, z: 1 })],
  ["nav.probe a key missing", N("nav.probe", { n: 1, x: 0, y: 0, w: 10 })],
  ["nav.probe n -1", N("nav.probe", { n: -1, x: 0, y: 0, w: 10, h: 10 })],
  ["nav.probe n 1.5", N("nav.probe", { n: 1.5, x: 0, y: 0, w: 10, h: 10 })],
  ["nav.probe x 2001", N("nav.probe", { n: 1, x: 2001, y: 0, w: 10, h: 10 })],
  ["nav.probe x NaN", N("nav.probe", { n: 1, x: Number.NaN, y: 0, w: 10, h: 10 })],
  ["nav.probe w a string", N("nav.probe", { n: 1, x: 0, y: 0, w: "10", h: 10 })],
  ["nav.probe params null", N("nav.probe", null)],
  ["ui.scroll false", N("ui.scroll", { enabled: false })],
  ["ui.scroll 0", N("ui.scroll", { enabled: 0 })],
  ["ui.scroll no enabled", N("ui.scroll", {})],
  ["ui.scroll params null", N("ui.scroll", null)],
  ["an unknown method", N("ui.other", { x: 1 })],
  ["a method not a string", { jsonrpc: "2.0", method: 5, params: {} }],
  ["a string", "nav.state"],
  ["null", null],
  ["a result for no call", { jsonrpc: "2.0", id: 999, result: null }],
  ["an id as a string", { jsonrpc: "2.0", id: "1", result: null }],
];

describe("the bridge", () => {
  it("takes the port message as the recorded table says", async () => {
    const lines: string[] = [];
    for (const [label, data, how] of PORTS) {
      lines.push(`port ${label} => ${await port(data, how)}`);
      stopAll();
      stopEvents();
      document.body.innerHTML = "";
      document.documentElement.removeAttribute("style");
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/bridge-port.txt");
  });

  it("takes each shell message as the recorded table says", async () => {
    const lines: string[] = [];
    for (const [label, data] of MESSAGES) {
      lines.push(`message ${label} => ${await message(data)}`);
      stopAll();
      stopEvents();
      document.documentElement.removeAttribute("style");
    }
    // An answer to a call: a result, an error with and without a known code, and a second answer for the same id.
    for (const [label, answer] of [
      ["result", (id: number) => [{ jsonrpc: "2.0", id, result: { level: "view", person: "Bo" } }]],
      [
        "error",
        (id: number) => [{ jsonrpc: "2.0", id, error: { code: -32000, message: "no", data: { code: "forbidden" } } }],
      ],
      [
        "error without data",
        (id: number) => [{ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }],
      ],
      [
        "error an unknown code",
        (id: number) => [{ jsonrpc: "2.0", id, error: { code: -32000, message: "x", data: { code: "nope" } } }],
      ],
      [
        "result twice",
        (id: number) => [
          { jsonrpc: "2.0", id, result: { level: "data", person: "A" } },
          { jsonrpc: "2.0", id, result: { level: "view", person: "B" } },
        ],
      ],
    ] as const) {
      history.replaceState(null, "", PAGE);
      const s = connect({ nav: NAV, manual: ["me"] });
      await task();
      const got = s.rt.kartka.me().then(
        (m) => `resolved ${JSON.stringify(m)}`,
        (e: { name: string; code: string; message: string }) => `rejected ${e.name} ${e.code} ${e.message}`,
      );
      await task();
      const id = s.all("me")[0]!.id;
      for (const m of answer(id)) (s.page.peer as unknown as { postMessage(d: unknown): void }).postMessage(m);
      lines.push(
        `answer ${label} => ${await Promise.race([
          got,
          task()
            .then(() => task())
            .then(() => "pending"),
        ])}`,
      );
      stopAll();
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/bridge-messages.txt");
  });

  it("db.snapshot reaches the listener of its sid, in the shapes the recorded table says", async () => {
    const lines: string[] = [];
    const SNAPS: readonly [string, (sid: number) => unknown][] = [
      [
        "docs",
        (sid) => ({
          sid,
          docs: [{ path: "c/a", v: 1, data: { n: 1 } }],
          metadata: { fromCache: false, hasPendingWrites: false },
        }),
      ],
      ["another sid", (sid) => ({ sid: sid + 1, docs: [], metadata: {} })],
      ["error", (sid) => ({ sid, error: "forbidden" })],
      ["error an unknown code", (sid) => ({ sid, error: "nope" })],
      ["docs not an array", (sid) => ({ sid, docs: {}, metadata: {} })],
      ["metadata missing", (sid) => ({ sid, docs: [] })],
      [
        "a doc of another collection",
        (sid) => ({
          sid,
          docs: [
            { path: "d/a", v: 1, data: {} },
            { path: "c/b", v: 2, data: { n: 2 } },
          ],
          metadata: { fromCache: true },
        }),
      ],
      ["a doc without data", (sid) => ({ sid, docs: [{ path: "c/a", v: 1 }], metadata: {} })],
      ["params null", () => null],
    ];
    for (const [label, snap] of SNAPS) {
      const got: string[] = [];
      const line = await message(undefined, async (s) => {
        const db = (await s.rt.kartka.use("db"))!;
        db.collection("c").onSnapshot(
          (q) =>
            got.push(
              `next ${JSON.stringify(q.docs.map((d) => [d.path, d.version, d.data()]))} ${JSON.stringify(q.metadata)}`,
            ),
          (e) => got.push(`error ${e.code}`),
        );
        await task();
        const sid = (s.all("db.subscribe")[0]!.params as { sid: number }).sid;
        (s.page.peer as unknown as { postMessage(d: unknown): void }).postMessage(N("db.snapshot", snap(sid)));
        await task();
        return "";
      });
      lines.push(`db.snapshot ${label} => ${got.join(" | ") || "-"} (${line.split(" sent=")[0]})`);
      stopAll();
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/bridge-snapshots.txt");
  });

  it("reads the frame's address at boot as the recorded table says", async () => {
    const ADDRESSES = [
      PAGE,
      `/${SELF}/CT.token/v3-abcdefgh/sub/page.html`,
      `/${SELF}/CT/v1-abcdefgh/`,
      `/${SELF}/CT/v1-abcdefgh`,
      `/${SELF}/CT/v1-abcdefgh/index.html?x=1#y`,
      `/${SELF}/CT/v1-abcdefgh/a%2Fb.html`,
      `/${SELF}/CT/v1-abcdefgh/_f/${FILE}`,
      // Not `_f/<anything else>`: no content route serves it (U5 contentPath), so no frame boots there.
      `/${SELF}//v1-abcdefgh/index.html`,
      `/NOT-AN-ID/CT/v1-abcdefgh/index.html`,
      `/ABCDEFGHIJKL/CT/v1-abcdefgh/index.html`,
      `/${SELF}/CT/v0-abcdefgh/index.html`,
      `/${SELF}/CT/rev/index.html`,
      `/${SELF}/index.html`,
      "/srcdoc",
      "/",
    ];
    const BASES = [
      null,
      `${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/`,
      `${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/sub/`,
      `${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/_f/${FILE}`,
      `${ORIGIN.content}/zzzzzzzzzzzz/BASE`,
      "https://elsewhere.example/a/b/c/d/",
    ];
    const lines: string[] = [];
    for (const address of ADDRESSES) {
      for (const baseHref of BASES) {
        for (const portBase of [null, BASE]) {
          history.replaceState(null, "", address);
          if (baseHref !== null) {
            const b = document.createElement("base");
            b.href = baseHref;
            document.head.append(b);
          }
          window.name = "";
          const s = connect(portBase === null ? {} : { base: portBase });
          localStorage.setItem("k", "v");
          // With a shell rt mirrors its storage in every frame (B24), named by the page of its content base: "+<id>",
          // or "+" without one.
          const mirrored = new RegExp(
            `^${STORAGE_NAME_PREFIX}([a-z0-9]*):\\{"local":\\{"k":"v"\\},"session":\\{\\}\\}$`,
          ).exec(window.name);
          const name = mirrored ? `+${mirrored[1]}` : window.name === "" ? "-" : "other";
          const files = (await s.rt.kartka.use("files"))!;
          const url = ((): string => {
            try {
              return files.url(FILE);
            } catch (e) {
              return `throws ${(e as Error).name}`;
            }
          })();
          const opened: string[] = [];
          for (const href of [`${ORIGIN.content}/x`, `${location.origin}/x`]) {
            const a = document.createElement("a");
            a.setAttribute("href", href);
            document.body.append(a);
            Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
            const from = s.reqs.length;
            a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
            await task();
            opened.push(s.reqs.slice(from).some((r) => r.method === "link.open") ? "out" : "in");
          }
          lines.push(
            `${address} base=${baseHref ?? "-"} port=${portBase === null ? "-" : "base"} => files=${url} name=${name} content=${opened[0]} own=${opened[1]}`,
          );
          stopAll();
          stopEvents();
          document.head.innerHTML = "";
          document.body.innerHTML = "";
          window.name = "";
        }
      }
    }
    await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot("./rt-golden/bridge-frame.txt");
  });
});
