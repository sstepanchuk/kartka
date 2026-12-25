/// <reference types="vite/client" />
// Socket transcripts (CODEMAP 8): the harness. A transcript is the life of the sockets of one
// caller kind, through the real Worker (`exports.default.fetch`, routed by Host, the token in the subprotocol as the
// shell sends it) and the real Artifact DOs: each frame the client sends and each frame the server sends, as the
// exact text on the wire, each close code and reason, each Worker answer to an open, and every
// `OPENS.writeDataPoint` call of the DOs, in call order, inline. Nothing in src/ is hooked except the DO's own
// `env.OPENS` (the Analytics Engine binding has no local implementation; artifact.test.ts replaces it the same way).
//
// Determinism. Date (and only Date: timers stay real) is frozen at T0, far in the future, so that no alarm the DOs arm
// against the frozen clock (the 30-day trash purge) comes due in real time during a run. The DOs share this isolate,
// so the DO clock, the Worker's token checks and every minted token (owner, view, content) read the same frozen
// time: the `ct`, `ctExp` and `exp` values are the same on every run. Card ids and revisions are fixed per test. The
// ids the DOs draw at random (link ids, member ids) become named placeholders (`<A.link:Bob>`, `<A.mid:editor>`), and
// so does every content token in a frame (`<ct:A@v2-aaaaaaab>`, after its MAC has been checked for that card and rev).
//
// Waiting. Every expected frame is awaited one by one (a missing frame fails with its socket and its number, never as
// a silent gap). "Heard nothing" is proven with a barrier: a `sub` of the empty collection `zz` on that socket, whose
// `docs` answer arrives after anything the server had queued before it. Every frame a socket ever receives lands in
// the transcript, at the next point the test reads that socket, so an extra frame from changed code shows up too.
//
// Goldens: ./files/<kind>.txt. Default: compare, never write; a missing file fails. Write (only VITE_ variables reach
// workerd): in apps/core, after `pnpm configure` with the example config,
//   VITE_KARTKA_GOLDEN_WRITE=1 npx vitest run test/sockets/golden
// then review `git diff` and commit. A changed transcript is a changed socket protocol.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, vi } from "vitest";
import { ORIGIN } from "@kartka/site/hosts";
import { verifyContentToken } from "../../../src/tokens/mac.ts";

// ---------------------------------------------------------------------------------------------------------
// Clock

/** 2035-03-04 05:06:07 UTC, whole seconds. */
export const T0 = Date.UTC(2035, 2, 4, 5, 6, 7);
export const SEC = 1000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export function freezeClock(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
}

export function thawClock(): void {
  vi.useRealTimers();
}

/** `T0+1h2m3s` for the transcript. */
function since0(ms: number): string {
  let s = Math.round((ms - T0) / 1000);
  const parts: string[] = [];
  for (const [unit, n] of [["d", 86_400], ["h", 3600], ["m", 60]] as const) {
    if (s >= n) {
      parts.push(`${Math.floor(s / n)}${unit}`);
      s %= n;
    }
  }
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `T0+${parts.join("")}`;
}

// ---------------------------------------------------------------------------------------------------------
// The opens log

/** Every point any DO of this isolate wrote, in call order. */
const POINTS: unknown[] = [];
const recorder = { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void POINTS.push(p ?? null) };

function doStub(id: string): DurableObjectStub {
  return env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
}

/** Replaces `env.OPENS` of the live instance of each card's DO with the recorder. */
export async function captureOpens(...ids: string[]): Promise<void> {
  for (const id of ids) {
    await runInDurableObject(doStub(id), (i: object) => {
      (i as { env: { OPENS: unknown } }).env.OPENS = recorder;
    });
  }
}

/** True when each card's live DO instance still writes to the recorder (an instance that restarted would not). */
export async function stillCaptured(...ids: string[]): Promise<boolean> {
  let ok = true;
  for (const id of ids) {
    await runInDurableObject(doStub(id), (i: object) => {
      if ((i as { env: { OPENS: unknown } }).env.OPENS !== recorder) ok = false;
    });
  }
  return ok;
}

// ---------------------------------------------------------------------------------------------------------
// Placeholders

class Scrub {
  private readonly pairs = new Map<string, string>();
  /** The cards and revisions a content token may be for, with their names. */
  private readonly cts: { id: ArtifactId; name: string; rev: Revision }[] = [];

  add(value: string, name: string): void {
    if (value === "") throw new Error(`empty value for ${name}`);
    const had = this.pairs.get(value);
    if (had !== undefined && had !== name) throw new Error(`${value} is already ${had}, not ${name}`);
    this.pairs.set(value, name);
  }

  /** A content token for (`id`, `rev`) may appear in frames: named `<ct:<name>@<rev>>`. */
  rev(id: ArtifactId, name: string, rev: Revision): void {
    this.cts.push({ id, name, rev });
  }

  /** Content tokens in `"ct":"…"`, each checked against the known cards and revs, then the plain values. */
  async apply(text: string): Promise<string> {
    let out = text;
    for (const m of text.matchAll(/"ct":"([^"]*)"/g)) {
      const token = m[1]!;
      let name: string | null = null;
      for (const c of this.cts) {
        // now = 0 checks the MAC and the shape alone; the exp is in the frame next to it (`ctExp`, `exp`).
        if ((await verifyContentToken(env.K_CONTENT, c.id, c.rev, token, 0)) !== null) name = `<ct:${c.name}@${c.rev}>`;
      }
      if (name === null) throw new Error(`a content token for no known card and rev: ${text}`);
      out = out.replaceAll(token, name);
    }
    for (const [from, to] of [...this.pairs].sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1))) {
      out = out.replaceAll(from, to);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Sockets

const WAIT_MS = 5000;

/** The client end of one socket: every text frame as received, and the close. */
export class Sock {
  readonly name: string;
  readonly ws: WebSocket;
  readonly frames: string[] = [];
  closed: { code: number; reason: string } | null = null;
  /** Frames already in the transcript. */
  shown = 0;
  closeShown = false;
  /** The next `rid` this test uses on the socket. */
  rid = 1;
  #wake: (() => void)[] = [];

  constructor(name: string, ws: WebSocket) {
    this.name = name;
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (e) => {
      this.frames.push(typeof e.data === "string" ? e.data : `<binary ${(e.data as ArrayBuffer).byteLength} B>`);
      this.#poke();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.#poke();
    });
  }

  #poke(): void {
    for (const w of this.#wake.splice(0)) w();
  }

  /** Resolves when `ok()` holds (checked on each frame and on the close), or fails after WAIT_MS of real time. */
  async until(ok: () => boolean, what: string): Promise<void> {
    if (ok()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${this.name}: timed out waiting for ${what}; got ${JSON.stringify(this.frames.slice(this.shown))}, closed ${JSON.stringify(this.closed)}`)), WAIT_MS);
    });
    try {
      while (!ok()) await Promise.race([new Promise<void>((r) => this.#wake.push(r)), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Closes from the client side (not in the transcript). */
  hangUp(): void {
    if (this.closed !== null) return;
    try {
      this.ws.close(1000, "done");
    } catch {
      // closing already
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// The transcript

type Json = Record<string, unknown>;

export class Transcript {
  readonly lines: string[] = [];
  readonly scrub = new Scrub();
  readonly socks: Sock[] = [];
  #points = POINTS.length;

  constructor(title: string) {
    this.lines.push(`# ${title}`);
  }

  /** A comment line: what the next lines show. */
  note(text: string): void {
    this.lines.push("", `## ${text}`);
  }

  /** Moves the frozen clock forward and writes the new time. */
  advance(ms: number): void {
    vi.setSystemTime(Date.now() + ms);
    this.lines.push(`~ ${since0(Date.now())}`);
  }

  async #push(line: string): Promise<void> {
    this.lines.push(await this.scrub.apply(line));
  }

  /** New opens points, inline. */
  async #opens(): Promise<number> {
    const fresh = POINTS.slice(this.#points);
    this.#points = POINTS.length;
    for (const p of fresh) await this.#push(`opens ${JSON.stringify(p)}`);
    return fresh.length;
  }

  /** An RPC to a DO, by name; the line holds the answer's `ok` or its error. */
  async rpc<T>(what: string, call: () => Promise<T>): Promise<T> {
    const r = await call();
    const v = r as { ok?: unknown; error?: unknown } | null | undefined;
    // An RPC answers `{ok, ...}`; a seeding helper answers something else, and throws when it fails.
    const answer = typeof v !== "object" || v === null || !("ok" in v) ? "done" : v.ok === true ? "ok" : `error ${JSON.stringify(v.error)}`;
    await this.#push(`* ${what} -> ${answer}`);
    await this.#opens();
    return r;
  }

  /**
   * Opens `/ws/<id>` through the Worker with `token` in the subprotocol (country FR). Writes the Worker's answer: the
   * status and the echoed subprotocol, or the body of a refusal; then the opens points it caused, or "none".
   */
  async open(name: string, id: ArtifactId, token: string, tokenName: string): Promise<Sock | null> {
    const request = new Request(`${ORIGIN.shell}/ws/${id}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `${WS_SUBPROTOCOL}, ${token}` },
      cf: { country: "FR" },
    });
    const res = await exports.default.fetch(request);
    const sock = res.webSocket ? new Sock(name, res.webSocket) : null;
    const proto = res.headers.get("Sec-WebSocket-Protocol");
    const tail = sock !== null ? `${proto === null ? "(no subprotocol)" : proto}` : `${JSON.stringify(await res.text())}${res.headers.has("Retry-After") ? ` Retry-After ${res.headers.get("Retry-After")}` : ""}`;
    await this.#push(`${name} open /ws/${id} [${tokenName}] -> ${res.status} ${tail}`);
    if ((await this.#opens()) === 0) this.lines.push(`${name} opens none`);
    if (sock !== null) this.socks.push(sock);
    return sock;
  }

  /** Writes every frame of `s` not yet written, then its close once it came. */
  async show(s: Sock): Promise<void> {
    for (; s.shown < s.frames.length; s.shown++) await this.#push(`${s.name} < ${s.frames[s.shown]!}`);
    if (s.closed !== null && !s.closeShown) {
      s.closeShown = true;
      this.lines.push(`${s.name} closed ${s.closed.code} ${JSON.stringify(s.closed.reason)}`);
    }
  }

  /** Sends one frame (an object as JSON, or raw text) and writes it. */
  async send(s: Sock, msg: Json | string): Promise<void> {
    if (s.closed !== null) throw new Error(`${s.name} is closed (${s.closed.code}); cannot send ${JSON.stringify(msg)}`);
    const text = typeof msg === "string" ? msg : JSON.stringify(msg);
    await this.#push(`${s.name} > ${text}`);
    s.ws.send(text);
  }

  /** Waits for `n` more frames on `s` (or its close), then writes them. */
  async frames(s: Sock, n = 1): Promise<void> {
    const want = s.shown + n;
    await s.until(() => s.frames.length >= want || s.closed !== null, `frame ${want} (${n} new)`);
    await this.show(s);
    if (s.frames.length < want) throw new Error(`${s.name} closed after ${s.frames.length} frames, ${want} expected`);
  }

  /** Sends `msg`, then waits for `n` answers. */
  async say(s: Sock, msg: Json | string, n = 1): Promise<void> {
    await this.send(s, msg);
    await this.frames(s, n);
  }

  /** The barrier: a `sub` of the empty collection `zz`; its `docs` comes after anything queued before it. */
  async quiet(s: Sock): Promise<void> {
    const rid = s.rid++;
    await this.send(s, { t: "sub", rid, collection: "zz" });
    const answered = (): boolean => s.frames.some((f, i) => i >= s.shown && f.startsWith('{"t":"docs"') && JSON.parse(f)["rid"] === rid);
    await s.until(() => answered() || s.closed !== null, `the barrier docs (rid ${rid})`);
    // The close event comes after the last frame; give it the same chance as a frame (a bye before a close).
    if (!answered()) await s.until(() => s.closed !== null, "the close after the last frame");
    await this.show(s);
  }

  /** Waits for the server to close `s`; writes the frames before it and the close. */
  async ends(s: Sock): Promise<void> {
    await s.until(() => s.closed !== null, "the close");
    await this.show(s);
  }

  /** Every socket still open: one last barrier; then each is closed from the client side. */
  async finish(): Promise<string> {
    const open = this.socks.filter((s) => s.closed === null);
    if (open.length > 0) this.note("the end: one last barrier on each socket still open");
    for (const s of open) await this.quiet(s);
    for (const s of this.socks) await this.show(s);
    for (const s of this.socks) s.hangUp();
    return `${this.lines.join("\n")}\n`;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Golden files

type Loopback = { fetch(url: string, init?: RequestInit): Promise<Response> };

const ENV = import.meta.env as Record<string, string | undefined>;
export const GOLDEN_WRITE = ENV["VITE_KARTKA_GOLDEN_WRITE"] === "1";

/** Compares `text` with `./files/<name>` (`files`: the test file's raw glob of ./files/*), or writes it. */
export async function golden(files: Record<string, string>, name: string, text: string): Promise<void> {
  const key = `./files/${name}`;
  if (GOLDEN_WRITE) {
    const testPath = expect.getState().testPath;
    if (testPath === undefined) throw new Error("golden: no test path");
    const path = `${testPath.slice(0, testPath.lastIndexOf("/"))}/files/${name}`;
    const svc = (env as unknown as Record<string, Loopback | undefined>)["__VITEST_POOL_WORKERS_LOOPBACK_SERVICE"];
    if (svc === undefined) throw new Error("golden: the vitest plugin's loopback service is missing; cannot write goldens");
    const res = await svc.fetch(`http://placeholder/snapshot?path=${encodeURIComponent(path)}`, { method: "PUT", body: text });
    if (res.status !== 204) throw new Error(`golden: writing ${path} answered ${res.status}`);
    return;
  }
  const want = files[key];
  if (want === undefined) throw new Error(`golden ${key} is missing; write it with VITE_KARTKA_GOLDEN_WRITE=1 (see transcript.ts)`);
  expect(text, `socket transcript ${key} (rewrite with VITE_KARTKA_GOLDEN_WRITE=1 only for an approved change)`).toBe(want);
}
