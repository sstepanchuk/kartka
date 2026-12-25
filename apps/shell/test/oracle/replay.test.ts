// The client engine's replay (U6; CODEMAP 8, the replay). One seeded script of socket, port, timer, visibility,
// storage and host events drives two card clients, each with fakes of its own: the Shell that the owner runs today,
// from the live release tag r-2026-12-24-pill (replay/frozen, copied byte for byte by replay/vendor.ts: shell/app.ts
// and the navigator it runs over, shell/nav.ts, with their whole closure of that tag), and the live one. Every output
// must come out the same and in the same order: what each socket sends and how it closes, every message posted to the
// page and to the frame, the frames mounted (and their names), revealed and removed, the card's states and hooks, the
// storage writes, the fetches, the opened links, the probe answers and the access calls. Both modes: by link (a link
// token, an owner token, one that expires during the run) and in chat (view sessions that may fail, pages that may not
// load). The script reads each run's own outputs (which write to ack, which sub to answer), so a run that went another
// way fails at its first difference.
//
// What the owner approved to change between the tag and the refactor changes some of those outputs. Each such change
// is one entry of APPROVED below: an item, the exact lines it changes on one side, and what they become. A line that
// differs and that no entry claims fails the run, and every entry must claim lines in the modes it names (its floor),
// so none stands for a broad skip or goes stale. The seam the hosts give a card changed too (U6, U8: `status` became
// `onState`, `token` and `chat` became `access`); that is no behaviour, and `oldShell` below adapts it in one place.
// Floors make sure every branch ran. The frozen copies are checked against SOURCE.json and the tag's blob ids.
//
// The approved items that live outside the card client give the replay no line, so they have no entry: B23, B26 and
// B27 are the Worker's (their route tests), B6 and the B7 refinement are rt's, B25 (the switch gate) and the PC А
// chrome are the deck's and the views' (their DOM tests and the probe), B3 and B4 are the deck's and the history's
// (a memory history holds no entry from before 9.13). B24's last rule (decision 124: an area the host lost while the
// page is open stays whole, in its frame and at its next write) has no line either: no shell clears an open page's
// area, so the script's clear spares it, and client-shell.test.ts and client-storage.test.ts test the rule.

/// <reference types="vite/client" />
import type { ShellToPage } from "@kartka/proto/bridge";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { STORAGE_MAX_BYTES } from "@kartka/proto/storage";
import type { ArtifactId } from "@kartka/proto/ids";
import type { ServerMessage, WelcomeMessage } from "@kartka/proto/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatAccess, linkAccess } from "../../src/client/access.ts";
import type { CardAccess } from "../../src/client/access.ts";
import type { ShellDeps } from "../../src/client/hooks.ts";
import { Shell } from "../../src/client/shell.ts";
import type { SocketHandlers, SocketLike } from "../../src/client/conn.ts";
import { MemoryHistory, Navigator } from "../../src/shell/nav.ts";
import {
  BASE_SEED,
  cases,
  docData,
  Floor,
  patchData,
  query,
  Rng,
  show,
  writeOps,
} from "../../../core/test/oracle/gen.ts";
import { IMPORT_RE, importAllowed } from "../../../core/test/oracle/imports.ts";
import { fakeClock, FakeMessageChannel, said, tick } from "../dom/shell-fakes.ts";
import { Shell as OldShell, type StatusKey } from "./replay/frozen/apps/shell/src/shell/app.ts";
import { MemoryHistory as OldHistory, Navigator as OldNavigator } from "./replay/frozen/apps/shell/src/shell/nav.ts";
import type { ArtifactId as OldArtifactId } from "./replay/frozen/packages/proto/src/ids.ts";

/** A value past the cap of an area (STORAGE_MAX_BYTES with its key): the shell answers too_large. */
const BIG = "x".repeat(STORAGE_MAX_BYTES);
const FROZEN = import.meta.glob("./replay/frozen/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
type Source = {
  ref: string;
  tag: string | null;
  sha: string;
  files: Record<string, { sha256: string; blob: string; rewrites: [string, string][] }>;
};
const SOURCE = JSON.parse(
  (
    import.meta.glob("./replay/frozen/SOURCE.json", { query: "?raw", import: "default", eager: true }) as Record<
      string,
      string
    >
  )["./replay/frozen/SOURCE.json"]!,
) as Source;

const NOW = Date.UTC(2026, 11, 20, 12);
const HOUR = 3_600_000;
const ID = "abc123def456" as ArtifactId;
const OTHER = "zzz999yyy888" as ArtifactId;
/** ID as the tag's copy of proto brands it (one string, two copies of the brand). */
const OLD_ID = ID as string as OldArtifactId;
const LINK = "Ab3_x-Z9.SECRETSECRETSECRETSECR";
const OWNER = "oMember01.1900000000.OWNERSECRETOWNERSECRET";
/** An owner token that stops working an hour into the run (its exp is read on the device). */
const SHORT = `oMember01.${NOW / 1000 + 3600}.OWNERSECRETOWNERSECRET`;
const FILE_ID = "abcdefghij012345";
const REVS = ["v1-aaaaaaaa", "v2-bbbbbbbb", "v3-cccccccc"];
const DOCS = ["tasks/t1", "tasks/t2", "notes/n"];
/** The tag's rt kept a page's localStorage items as the fields of this one key of its local map (rt/local.ts LS_KEY). */
const LS_KEY = "art:localStorage";

type Mode = "link" | "owner" | "short" | "chat";
type Side = "old" | "new";
/** What the script drives of a Shell; the old one has the same methods. */
type Driven = Pick<
  Shell,
  "start" | "retry" | "stop" | "setScroll" | "probe" | "onWindowMessage" | "onVisibilityChange" | "onOnline"
>;

async function digestHex(alg: "SHA-256" | "SHA-1", data: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest(alg, data));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The git blob id of a text (what `git rev-parse <tag>:<path>` gives). */
async function blobId(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return digestHex("SHA-1", all);
}

/** FNV-1a of a long text (a srcdoc), so a trace line stays short. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length}:${h.toString(16)}`;
}

/**
 * A trace line of a JSON value. Two random parts are one placeholder in both runs: a write's tab id (proto
 * newWriteClient) and the navigator's entry key prefix (shell/nav.ts).
 */
function line(v: unknown): string {
  return show(v)
    .replace(/"wid":"[A-Za-z0-9_-]{12}\./g, '"wid":"C.')
    .replace(/"k\.[a-z0-9]*\./g, '"k.K.');
}

/** The class of a trace line, for the floors: what kind of output it is (null: none worth a floor). */
function classOf(l: string): string | null {
  let m: RegExpExecArray | null;
  if ((m = /^s\d+ > \{"t":"(\w+)"(,"since")?/.exec(l))) return `send ${m[1]}${m[2] === undefined ? "" : " since"}`;
  if (/^s\d+ > "ping"/.test(l)) return "send ping";
  if ((m = /^s\d+ close (\S+)/.exec(l))) return `close ${m[1]}`;
  if ((m = /^state (\S+)/.exec(l))) return `state ${m[1]}`;
  if ((m = /^f\d+ mount \S+ .* (true|false)$/.exec(l))) return `frame mount wait ${m[1]}`;
  if ((m = /^f\d+ (reveal|remove|post)/.exec(l))) return `frame ${m[1]}`;
  if ((m = /^p\d+ < \{"jsonrpc":"2\.0","method":"([\w.]+)"/.exec(l)))
    return `notify ${m[1]}${l.includes(',"error":') ? " error" : ""}`;
  if ((m = /^p\d+ < \{"jsonrpc":"2\.0","id":[^,]+,"error":\{"code":-?\d+,"message":"([^"]+)"/.exec(l)))
    return `error ${m[1]}`;
  if (/^p\d+ < \{"jsonrpc":"2\.0","id":[^,]+,"result"/.test(l)) return "result";
  if ((m = /^fetch \S+ (GET|POST)/.exec(l))) return `fetch ${m[1]}`;
  if ((m = /^(store|open|go|shown|welcome|resize|refused|watch|unwatch|session (?:true|false))\b/.exec(l)))
    return m[1]!;
  if ((m = /^probe \d+ (\S+)/.exec(l))) return `probe ${m[1]}`;
  return null;
}

/**
 * The seam (U6): the tag's `status(text, key, signIn, member)` as the state the live Shell reports (said()). Its text
 * was English that the hosts now word themselves; the key, the Sign in again flag and the member path name the state.
 */
function oldSaid(key: StatusKey | null, signIn?: boolean, member?: string): string {
  switch (key) {
    case null:
      return "live";
    case "loading":
      return "connecting";
    case "offline":
    case "failing":
    case "unloadable":
      return key;
    default:
      return `${key}:${member !== undefined ? "member" : signIn === true ? "session" : "gone"}`;
  }
}

type PagePort = { onmessage: ((e: { data: unknown }) => void) | null; postMessage(data: unknown): void };
type FrameWindow = { postMessage(m: unknown, o: string, t: Transferable[]): void };
type Frame = { window: FrameWindow; remove(): void; reveal(): void };

/**
 * How one `storage.set` of the script reaches each Shell (B24, APPROVED): `local`, a valid change of localStorage,
 * which the tag's rt sent as `local.update` of the fields of LS_KEY; `session`, a valid change of sessionStorage,
 * which the tag's rt kept in the frame's own memory and never sent; `refused`, one that the live checks refuse
 * (an item that is no string), which the tag's Shell got as it is and did not know.
 */
type StorageCall = "local" | "session" | "refused";

function storageCall(params: { area: string; changes: Record<string, unknown> }): StorageCall {
  if (!Object.values(params.changes).every((v) => v === null || typeof v === "string")) return "refused";
  return params.area === "local" ? "local" : "session";
}

/** One run: the fakes, what the script has done, and the trace of every output. */
class World {
  readonly trace: string[] = [];
  readonly floor: string[] = [];
  readonly sockets: {
    s: SocketLike & { on: SocketHandlers; open: boolean; closed: boolean; sent: string[] };
    answered: Set<number>;
    welcomed: boolean;
  }[] = [];
  readonly frames: Frame[] = [];
  readonly ports: PagePort[] = [];
  readonly shell: Driven;
  readonly r: Rng;
  visible = true;
  top = 0;
  seq = 5;
  version = 1;
  nextId = 1;
  probes = 0;
  /** How many frames have had a hello from their own window. */
  ported = 0;
  /** How many `welcome`s the script sent on an open socket. */
  welcomes = 0;
  /** The device's localStorage, which another tab of the page also writes ("tab"), and the Shell's `storage` watchers. */
  readonly device = new Map<string, string>();
  readonly watchers = new Set<(key: string | null) => void>();
  /** The script's `storage.set` calls, `<port>:<id>`, by how they reached this Shell (StorageCall). */
  readonly storageCalls = new Map<string, StorageCall>();

  readonly side: Side;
  readonly mode: Mode;

  constructor(side: Side, mode: Mode, seed: number) {
    this.side = side;
    this.mode = mode;
    this.r = new Rng(seed);
    // Answers to the fetches and the sessions come from a stream of their own, so the script's choices do not move.
    const answers = new Rng(seed ^ 0x5bd1e995);
    const t = this.trace;
    const chat = {
      session: () => {
        const ok = answers.bool(0.85);
        t.push(`session ${ok}`);
        return ok
          ? Promise.resolve(`vlAbcdefgh.${NOW / 1000 + 600}.SESSIONSESSIONSESSION1`)
          : Promise.reject(new Error("no"));
      },
      resize: (h: number) => void t.push(`resize ${h}`),
      refused: () => void t.push("refused"),
    };
    const token = mode === "link" ? LINK : mode === "owner" ? OWNER : SHORT;
    const access: CardAccess = mode === "chat" ? chatAccess(chat) : linkAccess(token);
    const clock = fakeClock();
    const navDeps = {
      card: ID,
      run: "abcdefgh",
      clock: clock.mono,
      activation: () => false,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };
    const deps: ShellDeps = {
      id: ID,
      access,
      wsUrl: `wss://kartka.test/ws/${ID}`,
      contentBase: "https://u.test",
      uploadUrl: `/api/${ID}/files`,
      socket: (url, protocols, on) => {
        const n = this.sockets.length;
        t.push(`s${n} new ${url} ${protocols.join(",")}`);
        const s = {
          on,
          open: false,
          closed: false,
          sent: [] as string[],
          send: (data: string) => {
            s.sent.push(data);
            t.push(`s${n} > ${line(data === "ping" ? "ping" : JSON.parse(data))}`);
          },
          close: (code?: number) => {
            s.closed = true;
            t.push(`s${n} close ${code}`);
          },
        };
        this.sockets.push({ s, answered: new Set(), welcomed: false });
        return s;
      },
      mountFrame: (source, name, opts) => {
        const n = this.frames.length;
        t.push(
          `f${n} mount ${source.startsWith("https://") ? source : digest(source)} ${name === "" ? "unnamed" : name} ${opts?.wait === true}`,
        );
        const window: FrameWindow = {
          postMessage: (m, origin, transfer) => {
            t.push(`f${n} post ${line(m)} ${origin}`);
            const port = transfer[0] as unknown as PagePort;
            const p = this.ports.length;
            port.onmessage = (e) => void t.push(`p${p} < ${line(e.data as ShellToPage)}`);
            this.ports.push(port);
          },
        };
        const frame: Frame = {
          window,
          remove: () => void t.push(`f${n} remove`),
          reveal: () => void t.push(`f${n} reveal`),
        };
        this.frames.push(frame);
        return frame;
      },
      onState: (s) => void t.push(`state ${said(s)}`),
      // A host store never refuses a write (client/storage.ts browserStore): only the cap refuses a storage.set.
      storage: {
        getItem: (k: string) => this.device.get(k) ?? null,
        setItem: (k: string, v: string) => {
          t.push(`store ${k} ${v}`);
          this.device.set(k, v);
        },
      },
      session: (() => {
        const m = new Map<string, string>();
        return {
          getItem: (k: string) => m.get(k) ?? null,
          setItem: (k: string, v: string) => {
            t.push(`store session ${k} ${v}`);
            m.set(k, v);
          },
        };
      })(),
      watchStorage: (changed) => {
        t.push("watch");
        this.watchers.add(changed);
        return () => {
          t.push("unwatch");
          this.watchers.delete(changed);
        };
      },
      fetch: (url, init) => {
        const headers = init.headers as Record<string, string> | undefined;
        const body = init.body instanceof Blob ? `blob ${init.body.size}` : "";
        t.push(
          `fetch ${url} ${init.method ?? "GET"} ${show(headers ?? {})} ${init.credentials} ${init.referrerPolicy} ${body}`,
        );
        if (init.method !== "POST") {
          const kind = answers.weighted<"ok" | "404" | "throw">([
            [6, "ok"],
            [2, "404"],
            [1, "throw"],
          ]);
          if (kind === "throw") return Promise.reject(new Error("net"));
          const html = `<!doctype html><p>${answers.int(3)}</p>`;
          return Promise.resolve({ status: kind === "ok" ? 200 : 404, text: () => Promise.resolve(html) } as Response);
        }
        if (answers.bool(0.1)) return Promise.reject(new Error("net"));
        const status = answers.pick([200, 200, 200, 400, 401, 403, 404, 410, 413, 415, 429, 502]);
        const json = answers.pick<unknown>([
          { id: FILE_ID },
          { id: "nope" },
          { error: "trashed" },
          { error: "too_large" },
          { error: "forbidden" },
          null,
          "throw",
        ]);
        return Promise.resolve({
          status,
          ok: status === 200,
          json: () => (json === "throw" ? Promise.reject(new Error("json")) : Promise.resolve(json)),
        } as Response);
      },
      openWindow: (url) => void t.push(`open ${url}`),
      visible: () => this.visible,
      clock,
      nav: new Navigator({ ...navDeps, history: new MemoryHistory() }),
      go: (p) => void t.push(`go ${line(p)}`),
      welcome: () => void t.push("welcome"),
      shown: () => void t.push("shown"),
      top: () => this.top,
    };
    const oldNav = new OldNavigator({ ...navDeps, card: OLD_ID, history: new OldHistory() });
    this.shell =
      side === "new"
        ? new Shell(deps)
        : oldShell(deps, token, mode === "chat" ? chat : undefined, oldNav, (s) => void t.push(`state ${s}`));
  }

  /** The newest socket that is not closed. */
  socket(): World["sockets"][number] | undefined {
    const s = this.sockets.at(-1);
    return s === undefined || s.s.closed ? undefined : s;
  }

  recv(msg: ServerMessage): void {
    const s = this.socket();
    if (s === undefined || !s.s.open) return;
    this.trace.push(`< ${line(msg)}`);
    s.s.on.message(JSON.stringify(msg));
  }

  /** The `rid`s the current socket sent in frames of kind `t`, not answered yet. */
  unanswered(t: "write" | "sub"): { rid: number; frame: Record<string, unknown> }[] {
    const s = this.socket();
    if (s === undefined) return [];
    const out: { rid: number; frame: Record<string, unknown> }[] = [];
    for (const raw of s.s.sent) {
      if (raw === "ping") continue;
      const f = JSON.parse(raw) as Record<string, unknown>;
      if (f["t"] === t && !s.answered.has(f["rid"] as number)) out.push({ rid: f["rid"] as number, frame: f });
    }
    return out;
  }

  /** A page call on port `port`. A `storage.set` reaches the old Shell in the tag's own protocol (StorageCall). */
  call(port: number, method: string, params?: unknown): void {
    const p = this.ports[port];
    if (p === undefined) return;
    const id = this.nextId++;
    let msg: unknown = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    if (method === "storage.set") {
      const set = params as { area: string; changes: Record<string, unknown> };
      const how = storageCall(set);
      this.storageCalls.set(`${port}:${id}`, how);
      this.trace.push(`p${port} > ${method} ${set.area}`);
      if (this.side === "old" && how === "session") return;
      if (this.side === "old" && how === "local") {
        const changes = Object.entries(set.changes).map(([field, value]) =>
          value === null ? { key: LS_KEY, field } : { key: LS_KEY, field, value },
        );
        msg = { jsonrpc: "2.0", id, method: "local.update", params: { changes } };
      }
    } else this.trace.push(`p${port} > ${method}`);
    p.postMessage(msg);
  }
}

/**
 * The tag's Shell over the same fakes, given what the tag's hosts gave it (shell.ts, deck.ts, viewer/app.ts): the
 * address's token, or in chat "" and the viewer's sessions; `status` for `onState`; the one clock as `now`, `clock`
 * and `random`. Its `storage` is the device's localStorage by link and the card's memory in chat, as the live
 * Shell's; it had no sessionStorage and no watcher (B24).
 */
function oldShell(
  d: ShellDeps,
  token: string,
  chat: { session(): Promise<string>; resize(h: number): void; refused(): void } | undefined,
  nav: OldNavigator,
  report: (said: string) => void,
): Driven {
  return new OldShell({
    id: OLD_ID,
    token: chat === undefined ? token : "",
    wsUrl: d.wsUrl,
    contentBase: d.contentBase,
    uploadUrl: d.uploadUrl,
    socket: d.socket,
    mountFrame: (source, name, opts) => d.mountFrame(source, name, opts),
    status: (_text, key, signIn, member) => report(oldSaid(key, signIn, member)),
    storage: d.storage,
    fetch: d.fetch,
    openWindow: d.openWindow,
    visible: d.visible,
    now: d.clock.now,
    clock: d.clock.mono,
    random: d.clock.random,
    ...(chat === undefined ? {} : { chat }),
    nav,
    go: (p) => d.go({ ...p, id: p.id as string as ArtifactId }),
    welcome: d.welcome,
    shown: d.shown,
    top: d.top,
  });
}
/**
 * One change that the owner approved between the tag and the refactor, as it shows in the replay: the lines of one
 * side's trace it claims (`line`, the whole line), and what each becomes, the line the other Shell gives for it, or
 * null where the other Shell has none. `to` may also decline a line that matches (undefined): then the line stays,
 * and the comparison judges it.
 */
type Approved = {
  readonly id: string;
  /** Where the owner approved it. */
  readonly source: string;
  readonly side: Side;
  /** The modes that show it; each of them must claim it at least FLOOR_MIN times over its cases. */
  readonly modes: readonly Mode[];
  readonly line: RegExp;
  to(m: RegExpExecArray, w: World): string | null | undefined;
};

const LINK_MODES: readonly Mode[] = ["link", "owner", "short"];
const ALL_MODES: readonly Mode[] = [...LINK_MODES, "chat"];

/** The localStorage items in the tag's local map (its JSON): the fields of LS_KEY. */
function lsItems(json: string): string {
  const map = JSON.parse(json) as Record<string, unknown>;
  return JSON.stringify(map[LS_KEY] ?? {});
}

/** Call `id` on port `port` was a `storage.set` of the script that reached this Shell as `how`. */
function answers(w: World, port: string, id: string, how: StorageCall): boolean {
  return w.storageCalls.get(`${port}:${id}`) === how;
}

const APPROVED: readonly Approved[] = [
  {
    id: "B5 no state notification",
    source: "decision 124, Q5 (item B5): the shell posts no `state` ({online, pending}) to the page",
    side: "old",
    modes: ALL_MODES,
    line: /^p\d+ < \{"jsonrpc":"2\.0","method":"state","params":/,
    to: () => null,
  },
  {
    id: "B24 one store: the page's items under kartka:<id>",
    source: "decision 124, item B24: one store, the standard localStorage; the shell keeps one map per page",
    side: "old",
    modes: ALL_MODES,
    // The tag kept the page's local map under art:local:<id>, its localStorage items the fields of LS_KEY.
    line: /^store art:local:(\w+) (.*)$/,
    to: (m) => `store kartka:${m[1]} ${lsItems(m[2]!)}`,
  },
  {
    id: "B24 one store: the frame's name holds the page's items",
    source: "decision 124, item B24: values ready before the first page script",
    side: "old",
    modes: LINK_MODES,
    // The tag's mirror `kartka-local:<id>:<local map>`; the items are what the page read from it.
    line: /^(f\d+ mount \S+) kartka-local:(\w+):(.*) (true|false)$/,
    to: (m) => `${m[1]} ${m[2]} local=${lsItems(m[3]!)} ${m[4]}`,
  },
  {
    id: "B24 the frame's name: the page's items, and its sessionStorage",
    source: "decision 124, item B24: sessionStorage lives while the tab is open, mirrored the same way",
    side: "new",
    modes: LINK_MODES,
    line: /^(f\d+ mount \S+) kartka-storage:(\w+):(.*) (true|false)$/,
    to: (m) => `${m[1]} ${m[2]} local=${JSON.stringify((JSON.parse(m[3]!) as { local: unknown }).local)} ${m[4]}`,
  },
  {
    id: "B24 in chat the frame is named too",
    source:
      "decision 124, item B24: values ready before the first page script by link AND in chat (the chat viewer gives the frame the name mirror)",
    side: "new",
    modes: ["chat"],
    line: /^(f\d+ mount \S+) kartka-storage:\w+:.* (true|false)$/,
    to: (m) => `${m[1]} unnamed ${m[2]}`,
  },
  {
    id: "B24 sessionStorage kept by the shell",
    source:
      "decision 124, item B24: sessionStorage lives while the tab is open and survives a new version (shell memory)",
    side: "new",
    modes: ALL_MODES,
    line: /^store session /,
    to: () => null,
  },
  {
    id: "B24 sessionStorage: the answer to its storage.set",
    source: "decision 124, item B24 (the tag's rt kept sessionStorage in the frame and sent nothing)",
    side: "new",
    modes: ALL_MODES,
    // Its answers: stored, or past the cap of the area.
    line: /^p(\d+) < \{"jsonrpc":"2\.0","id":(\d+),(?:"result":null|"error":\{"code":-32000,"message":"too_large","data":\{"code":"too_large"\}\})\}$/,
    to: (m, w) => (answers(w, m[1]!, m[2]!, "session") ? null : undefined),
  },
  {
    id: "B24 storage.changed: what the frame has not seen",
    source: "decision 124, item B24: other tabs of the same page get the standard `storage` event",
    side: "new",
    modes: ALL_MODES,
    line: /^p\d+ < \{"jsonrpc":"2\.0","method":"storage\.changed","params":/,
    to: () => null,
  },
  {
    id: "B24 the shell watches the device's localStorage",
    source: "decision 124, item B24: other tabs of the same page get the standard `storage` event",
    side: "new",
    modes: ALL_MODES,
    line: /^(?:watch|unwatch)$/,
    to: () => null,
  },
  {
    id: "B24 storage.set: an item that is no string",
    source:
      "decision 124, item B24: one API, the standard localStorage (an item is a string); the tag had no storage.set",
    side: "old",
    modes: ALL_MODES,
    line: /^p(\d+) < \{"jsonrpc":"2\.0","id":(\d+),"error":\{"code":-32601,"message":"Method not found"\}\}$/,
    to: (m, w) =>
      answers(w, m[1]!, m[2]!, "refused")
        ? `p${m[1]} < {"jsonrpc":"2.0","id":${m[2]},"error":{"code":-32602,"message":"Invalid params","data":{"code":"invalid"}}}`
        : undefined,
  },
];

/** `w`'s trace as the other Shell would give it: each line that an entry of APPROVED claims, changed or gone. */
function approve(w: World, claimed: Floor): string[] {
  const out: string[] = [];
  next: for (const l of w.trace) {
    for (const a of APPROVED) {
      if (a.side !== w.side || !a.modes.includes(w.mode)) continue;
      const m = a.line.exec(l);
      if (m === null) continue;
      const to = a.to(m, w);
      if (to === undefined) continue;
      claimed.add(a.id);
      if (to !== null) out.push(to);
      continue next;
    }
    out.push(l);
  }
  return out;
}

/** The classes every mode must show (classOf on the live Shell's trace, and the script's own), at least FLOOR_MIN times over its cases. */
const COMMON = [
  ...["send hello", "send hello since", "send write", "send sub", "send ct_req", "send ping", "close 1000"],
  ...["state connecting", "state live", "state offline", "state failing"],
  ...["frame mount wait true", "frame mount wait false", "frame reveal", "frame remove", "frame post"],
  ...[
    "notify db.snapshot",
    "notify nav.probe",
    "notify ui.scroll",
    "notify storage.changed",
    "result",
    "error forbidden",
    "error invalid",
    "error too_large",
  ],
  ...[
    "error conflict",
    "error Invalid params",
    "error Invalid request",
    "error rate_limited",
    "error revoked",
    "error offline",
  ],
  ...["fetch POST", "store", "go", "shown", "welcome", "probe null"],
  ...[
    "ack ok",
    "ack replayed",
    "ack conflict",
    "ack gone",
    "ack error",
    "ack rate",
    "docs full",
    "docs more",
    "docs rate",
  ],
  ...[
    "drop 1006",
    "drop 4000",
    "drop 1011",
    "drained",
    "welcome omitted",
    "stop",
    "retry",
    "flake",
    "tab",
    "watch",
    "unwatch",
  ],
];
const FLOORS: Readonly<Record<Mode, readonly string[]>> = {
  link: [...COMMON, "open", "state closed:gone", "state revoked:gone", "state deleted:gone", "state expired:gone"],
  owner: [...COMMON, "open", "state closed:session", "state deleted:gone", "state revoked:session"],
  short: [...COMMON, "open", "state expired:session"],
  chat: [...COMMON, "fetch GET", "session false", "refused", "resize", "state unloadable", "state closed:gone"],
};
const FLOOR_MIN = 2;

/** One step of the script, chosen and resolved against the run's own state: what can happen now happens more often. */
async function step(w: World): Promise<void> {
  const r = w.r;
  const last = w.ports.length - 1;
  const s = w.socket();
  const open = s !== undefined && s.s.open;
  const welcomed = s?.welcomed === true;
  const unported = w.frames.length > 0 && w.ported < w.frames.length;
  const action = r.weighted<string>([
    [s !== undefined && !open ? 8 : 0, "open"],
    [open && !welcomed ? 8 : 0.2, "welcome"],
    [w.unanswered("write").length > 0 ? 6 : 0, "ack"],
    [w.unanswered("sub").length > 0 ? 5 : 0, "docs"],
    [welcomed ? 1 : 0, "changes"],
    [welcomed ? 1 : 0, "ct"],
    [welcomed ? 1 : 0, "reload"],
    [welcomed ? 0.15 : 0.05, "bye"],
    [open ? 1.2 : 0.8, "drop"],
    [4, "advance"],
    [1, "hide"],
    [0.6, "online"],
    [unported ? 6 : 0.4, "hello"],
    [last >= 0 ? 16 : 0, "page"],
    [last >= 1 ? 1.5 : 0, "drain"],
    [0.4, "retry"],
    [1, "tab"],
    [0.8, "probe"],
    [0.4, "scroll"],
    [0.4, "top"],
    [0.05, "stop"],
    // A server that never answers: a card with no `welcome` yet fails again and again ("No connection", the park).
    [w.welcomes === 0 ? 1.5 : 0, "flake"],
  ]);
  w.floor.push(action);
  switch (action) {
    case "open": {
      const s = w.socket();
      if (s === undefined || s.s.open) break;
      w.trace.push("> open");
      s.s.open = true;
      s.s.on.open();
      break;
    }
    case "welcome": {
      const docs = DOCS.filter(() => r.bool(0.5)).map((path) => ({
        path,
        id: path.split("/")[1]!,
        data: docData(r),
        v: r.range(1, 4),
        seq: ++w.seq,
      })) as WelcomeMessage["docs"];
      const omitted = r.weighted<string[] | undefined>([
        [4, undefined],
        [3, [r.pick(["tasks", "notes"])]],
        [1, ["tasks", "notes"]],
      ]);
      if (s !== undefined && s.s.open) {
        s.welcomed = true;
        w.welcomes++;
      }
      if (omitted !== undefined) w.floor.push("welcome omitted");
      w.recv({
        t: "welcome",
        level: r.weighted<"view" | "data" | "owner">([
          [1, "view"],
          [4, "data"],
          [2, "owner"],
        ]),
        person: "Alice",
        version: w.version,
        rev: r.pick(REVS) as never,
        ct: `ct${r.int(4)}`,
        ctExp: Date.now() + r.pick([30 * 60_000, 2 * HOUR, 24 * HOUR]),
        seq: ++w.seq,
        docs,
        ...(omitted === undefined ? {} : { omitted: omitted as never }),
        ...(r.bool(0.2) ? { reset: true } : {}),
      });
      break;
    }
    case "ack": {
      const pending = w.unanswered("write");
      if (pending.length === 0) break;
      const { rid, frame } = r.pick(pending);
      const ops = frame["ops"] as { path: string }[];
      w.socket()!.answered.add(rid);
      const kind = r.weighted<string>([
        [6, "ok"],
        [1, "replayed"],
        [1, "conflict"],
        [1, "gone"],
        [1, "error"],
        [1, "rate"],
      ]);
      w.floor.push(`ack ${kind}`);
      if (kind === "ok" || kind === "replayed") {
        w.recv({
          t: "ack",
          rid,
          results: ops.map(() => ({ v: r.range(1, 9), seq: ++w.seq })),
          ...(kind === "replayed" ? { replayed: true } : {}),
        } as ServerMessage);
      } else if (kind === "conflict") {
        const path = ops[0]!.path;
        w.recv({
          t: "ack",
          rid,
          error: "conflict",
          path,
          current: { path, id: path.split("/")[1]!, data: docData(r), v: r.range(2, 9), seq: ++w.seq },
        } as ServerMessage);
      } else if (kind === "gone") {
        w.recv({ t: "ack", rid, error: "conflict", path: ops[0]!.path, current: null } as ServerMessage);
      } else
        w.recv({
          t: "ack",
          rid,
          error: kind === "rate" ? "rate_limited" : r.pick(["invalid", "forbidden", "too_large"]),
        } as ServerMessage);
      break;
    }
    case "docs": {
      const pending = w.unanswered("sub");
      if (pending.length === 0) break;
      const { rid, frame } = r.pick(pending);
      const collection = frame["collection"] as string;
      const kind = r.weighted<string>([
        [5, "full"],
        [2, "more"],
        [1, "rate"],
        [1, "error"],
      ]);
      w.floor.push(`docs ${kind}`);
      const docs = [1, 2]
        .filter(() => r.bool(0.6))
        .map((i) => ({ path: `${collection}/d${i}`, id: `d${i}`, data: docData(r), v: 1, seq: ++w.seq }));
      if (kind !== "more") w.socket()!.answered.add(rid);
      if (kind === "full" || kind === "more")
        w.recv({
          t: "docs",
          rid,
          collection,
          docs,
          seq: ++w.seq,
          ...(kind === "more" ? { more: true } : {}),
        } as ServerMessage);
      else
        w.recv({ t: "docs", rid, collection, error: kind === "rate" ? "rate_limited" : "forbidden" } as ServerMessage);
      break;
    }
    case "changes": {
      const path = r.pick([...DOCS, "tasks/d1"]);
      w.recv({
        t: "changes",
        seq: ++w.seq,
        docs: [
          r.bool(0.8)
            ? { path, id: path.split("/")[1]!, data: docData(r), v: r.range(1, 9), seq: w.seq }
            : { path, id: path.split("/")[1]!, deleted: true, v: 0, seq: w.seq },
        ],
      } as ServerMessage);
      break;
    }
    case "ct":
      w.recv({
        t: "ct",
        rev: r.pick(REVS) as never,
        ct: `ct${r.range(4, 9)}`,
        exp: Date.now() + r.pick([30 * 60_000, 24 * HOUR]),
      });
      break;
    case "reload":
      w.recv({
        t: "reload",
        version: ++w.version,
        rev: r.pick(REVS) as never,
        ct: `ctr${w.version}`,
        ctExp: Date.now() + r.pick([30 * 60_000, 24 * HOUR]),
      });
      break;
    case "bye":
      w.recv({ t: "bye", reason: r.pick(["revoked", "expired", "deleted"]) });
      break;
    case "drop": {
      const s = w.socket();
      if (s === undefined) break;
      const code = r.weighted<number>([
        [8, 1006],
        [1, 4000],
        [1, 1011],
      ]);
      w.trace.push(`> drop ${code}`);
      w.floor.push(`drop ${code}`);
      s.s.closed = true;
      s.s.on.close(code);
      break;
    }
    case "advance": {
      const ms = r.pick([10, 100, 300, 1000, 1000, 5000, 30_000, 50_000, 2 * 60_000, 61 * 60_000]);
      w.trace.push(`> advance ${ms}`);
      await vi.advanceTimersByTimeAsync(ms);
      break;
    }
    case "hide":
      w.visible = !w.visible;
      w.trace.push(`> visible ${w.visible}`);
      w.shell.onVisibilityChange();
      break;
    case "online":
      w.trace.push("> online");
      w.shell.onOnline();
      break;
    case "hello": {
      const f = w.frames.at(r.bool(0.85) ? -1 : 0);
      if (f === undefined) break;
      const data = r.weighted<unknown>([
        [8, { kartka: "hello", v: 1 }],
        [1, { kartka: "hello", v: 2 }],
        [1, { kartka: "hello", v: 1, x: 1 }],
      ]);
      const source = r.bool(0.9) ? f.window : {};
      if (f === w.frames.at(-1)) w.ported = w.frames.length;
      w.trace.push(`> hello ${line(data)} ${source === f.window}`);
      w.shell.onWindowMessage({ source, data });
      break;
    }
    case "page":
      if (last >= 0) page(w, last);
      break;
    case "drain":
      // The page's old document still posts on its port after a newer hello (9.12).
      if (last >= 1) {
        const port = r.int(last);
        w.floor.push("drained");
        if (r.bool(0.6)) w.call(port, "db.write", { ops: [{ op: "set", path: r.pick(DOCS), data: docData(r) }] });
        else
          w.call(port, "storage.set", {
            area: r.pick(["local", "session"]),
            changes: { [r.pick(["k", "big"])]: r.bool(0.1) ? BIG : String(r.int(9)) },
          });
      }
      break;
    case "tab": {
      // Another tab changes localStorage: of this page, of another page, or it clears all but this open page's area,
      // as eviction does (B24's last rule). Each Shell's device holds the items where that Shell keeps them (B24,
      // APPROVED).
      const page = r.weighted<ArtifactId | null>([
        [6, ID],
        [1, OTHER],
        [1, null],
      ]);
      const items = Object.fromEntries(["k", "j", "t"].filter(() => r.bool(0.5)).map((k) => [k, String(r.int(9))]));
      if (page === null)
        for (const k of [...w.device.keys()])
          if (!k.endsWith(`:${ID}`)) w.device.delete(k);
          else if (w.side === "new") w.device.set(`kartka:${page}`, JSON.stringify(items));
          else w.device.set(`art:local:${page}`, JSON.stringify({ [LS_KEY]: items }));
      w.trace.push(`> tab ${page} ${show(items)}`);
      for (const changed of [...w.watchers]) changed(page === null ? null : `kartka:${page}`);
      break;
    }
    case "retry":
      w.trace.push("> retry");
      w.shell.retry();
      break;
    case "probe": {
      const n = ++w.probes;
      w.trace.push(`> probe ${n}`);
      w.shell.probe({ x: 1, y: 2, w: 30, h: 30 }, (busy) => void w.trace.push(`probe ${n} ${busy}`));
      break;
    }
    case "scroll": {
      const on = r.bool();
      w.trace.push(`> scroll ${on}`);
      w.shell.setScroll(on);
      break;
    }
    case "top":
      w.top = w.top === 0 ? 44 : 0;
      break;
    case "stop":
      w.trace.push("> stop");
      w.shell.stop();
      break;
    case "flake":
      await flake(w);
      break;
  }
  await tick(30);
}

/** The current socket fails, and the backoff runs out. */
async function flake(w: World): Promise<void> {
  const f = w.socket();
  w.trace.push("> flake");
  if (f !== undefined) {
    f.s.closed = true;
    f.s.on.close(1006);
  }
  await vi.advanceTimersByTimeAsync(31_000);
}

/** A page call on the newest port: every method, valid params mostly, some refused. */
function page(w: World, port: number): void {
  const r = w.r;
  const method = r.weighted<string>([
    [1, "me"],
    [2, "db.get"],
    [2, "db.query"],
    [8, "db.write"],
    [2, "db.subscribe"],
    [1, "db.unsubscribe"],
    [1, "files.upload"],
    [2, "storage.set"],
    [1, "link.open"],
    [1, "ui.resize"],
    [1, "nav.push"],
    [0.5, "nav.replace"],
    [0.5, "nav.step"],
    [1, "ui.pos"],
    [2, "nav.ready"],
    [1, "nav.go"],
    [1, "nav.busy"],
    [1, "raw"],
  ]);
  w.floor.push(`page ${method}`);
  switch (method) {
    case "me":
    case "nav.ready":
      return w.call(port, method);
    case "db.get":
      return w.call(port, method, { path: r.pick([...DOCS, "tasks/d1", "notes/d2"]) });
    case "db.query":
      return w.call(
        port,
        method,
        r.bool(0.9) ? { ...(query(r, true) as object), collection: r.pick(["tasks", "notes"]) } : query(r),
      );
    case "db.write": {
      const kind = r.weighted<string>([
        [6, "one"],
        [2, "cond"],
        [1, "many"],
        [1, "delete"],
        [0.5, "bad"],
      ]);
      const path = r.pick(DOCS);
      if (kind === "one")
        return w.call(port, method, {
          ops: [r.bool(0.5) ? { op: "set", path, data: docData(r) } : { op: "update", path, data: patchData(r) }],
        });
      if (kind === "cond")
        return w.call(port, method, { ops: [{ op: "update", path, data: patchData(r), ifVersion: r.range(0, 3) }] });
      if (kind === "delete") return w.call(port, method, { ops: [{ op: "delete", path }] });
      if (kind === "many")
        return w.call(port, method, {
          ops: DOCS.slice(0, r.range(2, 3)).map((p) => ({ op: "set", path: p, data: docData(r) })),
        });
      return w.call(port, method, { ops: writeOps(r) });
    }
    case "db.subscribe": {
      const sid = r.range(1, 4);
      const target = r.bool(0.5)
        ? { kind: "doc", path: r.pick([...DOCS, "tasks/d1"]) }
        : { kind: "query", query: { ...(query(r, true) as object), collection: r.pick(["tasks", "notes"]) } };
      return w.call(port, method, { sid, target });
    }
    case "db.unsubscribe":
      return w.call(port, method, { sid: r.range(1, 4) });
    case "files.upload": {
      const size = r.weighted<number>([
        [6, 5],
        [1, 0],
        [1, -1],
      ]);
      const blob = new Blob([size > 0 ? "hello" : ""], { type: "image/webp" });
      // A file past the cap, without 25 MB in memory.
      if (size < 0) Object.defineProperty(blob, "size", { value: FILE_MAX_BYTES + 1 });
      return w.call(port, method, { blob, name: r.pick(["a.webp", "фото.webp"]), type: r.pick(["image/webp", ""]) });
    }
    case "storage.set": {
      const value = r.weighted<unknown>([
        [6, String(r.int(99))],
        [2, null],
        [1, BIG],
        [0.6, 7],
      ]);
      return w.call(port, method, {
        area: r.pick(["local", "session"]),
        changes: { [r.pick(["k", "j", "__proto__"])]: value },
      });
    }
    case "link.open":
      return w.call(port, method, { url: r.pick(["https://example.com/x", "javascript:alert(1)"]) });
    case "ui.resize":
      return w.call(port, method, { height: r.pick([120, 640, -1]) });
    case "nav.push":
      return w.call(
        port,
        method,
        r.weighted<unknown>([
          [3, { kind: "view", e: `k${r.int(3)}`, h: "", ...(r.bool(0.3) ? { p: "b.html" } : {}) }],
          [1, { kind: "dialog" }],
          [1, { kind: "zoom", z: "0:x" }],
        ]),
      );
    case "nav.replace":
      return w.call(port, method, { kind: "view", e: `k${r.int(3)}`, h: "#a", s: { n: r.int(9) } });
    case "nav.step":
      return w.call(port, method, { n: r.pick([-1, 1, -2]) });
    case "ui.pos":
      return w.call(port, method, { y: r.range(0, 900) });
    case "nav.go":
      return w.call(port, method, {
        id: OTHER,
        ...(r.bool(0.5) ? { row: "r1" } : {}),
        ...(r.bool(0.5) ? { title: "B" } : {}),
      });
    case "nav.busy":
      return w.call(port, method, { n: r.range(Math.max(1, w.probes - 1), w.probes + 1), busy: r.bool() });
    case "raw": {
      const p = w.ports[port];
      const msg = r.pick<unknown>([
        { jsonrpc: "2.0", id: 9e9, method: "db.drop" },
        { jsonrpc: "1.0", id: 1, method: "me" },
        "x",
        { jsonrpc: "2.0", id: 2, method: "me", extra: 1 },
      ]);
      w.trace.push("p > raw");
      p?.postMessage(msg);
      return;
    }
  }
}

async function play(side: Side, mode: Mode, seed: number, steps: number): Promise<World> {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: NOW });
  const w = new World(side, mode, seed);
  w.trace.push("> start");
  w.shell.start();
  await tick(30);
  // Some runs start against a server that is down: "No connection" comes, then the park.
  const down = w.r.bool(0.12) ? w.r.range(4, 9) : 0;
  for (let i = 0; i < down; i++) await flake(w);
  for (let i = 0; i < steps; i++) await step(w);
  // Every timer the run left runs out, so a late output counts too.
  w.trace.push("> end");
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  w.shell.stop();
  await tick(30);
  return w;
}

beforeEach(() => {
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the client engine's replay (G7)", () => {
  it("replays the Shell of the live tag, byte for byte", async () => {
    expect(SOURCE.ref).toBe("r-2026-12-24-pill");
    expect(SOURCE.sha).toMatch(/^[0-9a-f]{40}$/);
    const copies = Object.keys(FROZEN)
      .map((p) => p.replace("./replay/frozen/", ""))
      .sort();
    expect(copies).toEqual(Object.keys(SOURCE.files).sort());
    for (const [path, text] of Object.entries(FROZEN)) {
      const repo = path.replace("./replay/frozen/", "");
      const want = SOURCE.files[repo]!;
      expect(await digestHex("SHA-256", new TextEncoder().encode(text)), repo).toBe(want.sha256);
      const head = `// FROZEN: ${repo} at ${SOURCE.ref} (${SOURCE.sha}),`;
      expect(text.startsWith(head), repo).toBe(true);
      // No live code: each import is another copy, or the generated hosts through live-config.ts.
      for (const [, copy] of want.rewrites)
        expect(
          importAllowed("apps/shell/test/oracle/replay/frozen", repo, copy, SOURCE.files),
          `${repo} imports ${copy}`,
        ).toBe(true);
      // The tag's text: the header off, each specifier as the tag wrote it.
      const rewrites = [...want.rewrites];
      const tagText = text.slice(text.indexOf("\n") + 1).replace(IMPORT_RE, (m, lead: string, spec: string) => {
        const [orig, copy] = rewrites.shift() ?? [];
        expect(spec, `${repo}: rewrite of ${orig}`).toBe(copy);
        return `${lead}${orig}"`;
      });
      expect(rewrites, repo).toEqual([]);
      expect(await blobId(tagText), `${repo}: the blob at ${SOURCE.ref}`).toBe(want.blob);
    }
  });

  for (const [mode, n, steps] of [
    ["link", 250, 90],
    ["owner", 120, 90],
    ["short", 150, 90],
    ["chat", 220, 90],
  ] as const) {
    it(`${mode}: every output of the tag's Shell, in the same order, from the live one, but what the owner approved`, async () => {
      const seeds = Rng.for(`replay-${mode}`);
      const floor = new Floor();
      const claimed = new Floor();
      for (let i = 0; i < cases(n); i++) {
        const seed = seeds.fork();
        const old = await play("old", mode, seed, steps);
        const now = await play("new", mode, seed, steps);
        for (const a of now.floor) floor.add(a);
        for (const l of now.trace) {
          const c = classOf(l);
          if (c !== null) floor.add(c);
        }
        const want = approve(old, claimed);
        const got = approve(now, claimed);
        const at = want.findIndex((l, k) => got[k] !== l);
        if (at >= 0 || got.length !== want.length) {
          const k = at >= 0 ? at : Math.min(want.length, got.length);
          expect(
            got.slice(Math.max(0, k - 8), k + 4),
            `${BASE_SEED} replay-${mode} case ${i} (seed ${seed}) line ${k}`,
          ).toEqual(want.slice(Math.max(0, k - 8), k + 4));
        }
      }
      expect(floor.missing(FLOORS[mode], cases(FLOOR_MIN)), `${mode}: the branches the script reached`).toEqual([]);
      const due = APPROVED.filter((a) => a.modes.includes(mode)).map((a) => a.id);
      expect(claimed.missing(due, cases(FLOOR_MIN)), `${mode}: the approved changes the replay saw`).toEqual([]);
    }, 240_000);
  }
});
