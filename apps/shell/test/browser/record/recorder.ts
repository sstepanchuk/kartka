// Bridge recordings of the navigation probe (CODEMAP 8). nav-probe.ts wraps each case's body in
// `recordCase` (its one hook). While the case runs, every tab it opens gets a script in its top document that
// reports every message of the shell-rt bridge as it happens:
// - rt's hello on the top window (`{kartka: "hello", ...}` from a card frame), with that frame's address;
// - every message the top posts on a MessagePort (shell -> rt), and every message that reaches a port's `onmessage`
//   in the top (rt -> shell), by port. A port is named by the frame whose hello made it and a count
//   (`<card>/<rev>/<file> #2`: the second port of that frame's address in this document).
// The reports stream out through a DevTools binding, so they survive a top reload, a cross-document Back and the tab's
// close. Nothing else of the page changes: the script only wraps `MessagePort.prototype.postMessage` and the
// `onmessage` setter, and listens to `message` on the top window in the capture phase.
//
// Not seen from the top: the shell's own `{kartka: "port", ...}` answer to a hello. It goes to the frame's window with
// `postMessage`, and a cross-origin window's `postMessage` cannot be wrapped from the top (the probe does not touch
// rt or the frames). Its `nav` field is therefore not in the recordings.
//
// Each case's recording is one text file, record/<case id>.txt (the case name's first word: `18o.txt` for case 18o):
// per tab and top document, the hellos, then per port rt's requests in order with their answers, then the shell's
// notifications in order (rule 4 below says what order is kept).
//
// A part of a case that drives a release build (the skew pairs, servers/builds.ts) is recorded apart, in
// record/<case id>@<part>.txt (`recordPart`): the case's own file then does not change when the releases do. A new
// release has no files yet, so compare mode fails until they are written and reviewed; the files of a release that
// left the set stay, and compare mode names them in the notes.
//
//   KARTKA_PROBE_RECORD unset or "compare"  compare each passing case with its file; a difference fails the case
//                                           (a missing file too), and the first differing lines go to its notes.
//   KARTKA_PROBE_RECORD=write               write the file of each passing case. A failed or skipped case, and a
//                                           case left out by NAV_CASES, writes nothing; no file is ever deleted.
//   KARTKA_PROBE_RECORD=raw                 neither: with KARTKA_PROBE_RECORD_RAW=<dir>, each case's reports as they
//                                           came go to <dir>/<case id>.json (that variable also works with the others),
//                                           to measure a rule on several runs before changing it; a failed case's go
//                                           to <dir>/<case id>.fail-<time>.json.
//   KARTKA_PROBE_RECORD=off                 no recording.
// With KARTKA_PROBE_TOKEN set (the probe against a live follow address) the messages differ by design: no recording.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Tab } from "../cdp.ts";
import { HOST } from "../harness/imports.ts";

const DIR = fileURLToPath(new URL(".", import.meta.url));
const BINDING = "__kartkaBridgeRecord";
const MODE = process.env["KARTKA_PROBE_TOKEN"] !== undefined ? "off" : (process.env["KARTKA_PROBE_RECORD"] ?? "compare");
if (!["compare", "write", "raw", "off"].includes(MODE)) throw new Error(`KARTKA_PROBE_RECORD=${MODE}: use compare, write, raw or off`);
/** A directory for each case's reports as they came, before any rule (`<case>.json`): for a rule that is to change. */
const RAW = process.env["KARTKA_PROBE_RECORD_RAW"] ?? null;
if (MODE === "raw" && RAW === null) throw new Error("KARTKA_PROBE_RECORD=raw needs KARTKA_PROBE_RECORD_RAW=<directory>");

/** The script in each top document. Plain JS, as Page.addScriptToEvaluateOnNewDocument takes it. */
const PAGE_SCRIPT = `(() => {
  if (window !== window.top) return;
  const report = globalThis[${JSON.stringify(BINDING)}];
  if (typeof report !== "function") return;
  const doc = String(performance.timeOrigin);
  const send = (e) => { try { e.doc = doc; report(JSON.stringify(e)); } catch {} };
  const show = (v, depth) => {
    if (depth > 40) return { $deep: true };
    if (v === undefined) return { $undefined: true };
    if (v === null || typeof v === "boolean" || typeof v === "string") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : { $number: String(v) };
    if (typeof v === "bigint") return { $bigint: String(v) };
    if (typeof Blob !== "undefined" && v instanceof Blob) return { $blob: { size: v.size, type: v.type, name: typeof File !== "undefined" && v instanceof File ? v.name : null } };
    if (v instanceof ArrayBuffer) return { $bytes: v.byteLength };
    if (ArrayBuffer.isView(v)) return { $view: v.constructor.name, bytes: v.byteLength };
    if (v instanceof MessagePort) return { $port: true };
    if (Array.isArray(v)) return v.map((x) => show(x, depth + 1));
    if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return { $type: (v.constructor && v.constructor.name) || "?" };
      const o = {};
      for (const k of Object.keys(v)) o[k] = show(v[k], depth + 1);
      return o;
    }
    return { $type: typeof v };
  };
  // A port gets its name when the shell first sets its onmessage (right after the hello that made it) or first posts.
  const names = new WeakMap();
  const counts = new Map();
  let lastHello = "?";
  const nameOf = (port) => {
    let n = names.get(port);
    if (n === undefined) {
      const c = (counts.get(lastHello) || 0) + 1;
      counts.set(lastHello, c);
      n = lastHello + " #" + c;
      names.set(port, n);
    }
    return n;
  };
  const frameOf = (source) => {
    for (const f of document.querySelectorAll("iframe")) if (f.contentWindow === source) return f.getAttribute("src") || "(no src)";
    return "?";
  };
  addEventListener("message", (e) => {
    const d = e.data;
    if (d !== null && typeof d === "object" && d.kartka === "hello") {
      lastHello = frameOf(e.source);
      send({ k: "hello", frame: lastHello, data: show(d, 0) });
    } else if (e.source !== window && e.source !== null) {
      send({ k: "window", frame: frameOf(e.source), data: show(d, 0) });
    }
  }, true);
  const P = MessagePort.prototype;
  const post = P.postMessage;
  P.postMessage = function (m, ...rest) {
    send({ k: "out", port: nameOf(this), data: show(m, 0) });
    return post.call(this, m, ...rest);
  };
  const d = Object.getOwnPropertyDescriptor(P, "onmessage");
  if (d && d.set && d.get) {
    Object.defineProperty(P, "onmessage", {
      configurable: true,
      enumerable: d.enumerable,
      get() { return d.get.call(this); },
      set(fn) {
        const port = this;
        const known = names.has(port);
        const name = nameOf(port);
        if (known) send({ k: "handler", port: name });
        d.set.call(this, typeof fn !== "function" ? fn : function (e) {
          // act: the top's transient activation as the shell's handler sees it (raw reports only; not rendered).
          send({ k: "in", port: name, data: show(e.data, 0), act: navigator.userActivation ? navigator.userActivation.isActive : null });
          return fn.call(this, e);
        });
      },
    });
  }
})();`;

type Entry = { k: "hello" | "window" | "out" | "in" | "handler"; doc: string; frame?: string; port?: string; data?: unknown };

// -------------------------------------------------------------------------------------------------------------
// Normalization: what differs between runs of the same build, and nothing else (measured on nine whole runs, six of
// them under the load of three probes at once; the raw reports re-rendered offline). The P0.6 note lists the rules.
//
// 1. The two origins become `<shell>` and `<content>`: the example config's (the probe serves the shell from the real
//    Worker at its deployed origin, servers/edge.ts), and the two local servers' random ports of the probe before it
//    (`http://localhost:N`, `http://127.0.0.1:N`), so a recording reads the same on either.
// 2. Navigation entry keys are random per document: rt's `<1 to 8 of [a-z0-9]>.<n>` and the shell's `k.<1 to 6>.<n>`
//    become `<rt:1>.<n>` and `k.<shell:1>.<n>`, numbered in the order they first appear in the file.
// 3. JSON-RPC ids are rt's send order, and a measurement (rule 5) sent at a frame's timing moves every later id: an id
//    becomes `<method>#<k>`, the k-th request of that method on that port, in the request and in its answer.
// 4. Kept in order: each port's rt requests as they arrived, each followed by its answers, and then the shell's
//    notifications as they were sent. Not kept: the order between those two streams (a notification against the
//    requests), between ports and between frames; the hellos of a document are sorted.
// 5. rt's measurements, whose count and values follow layout and scroll timing: `ui.resize` keeps one request, with
//    the height as "<layout>", and one line for its answers (only whether the port carried it); `ui.pos` (a report
//    once scrolling stops; a case may end before it) is not kept; `nav.busy` keeps each request with `busy` as
//    "<timing>" (whether the page covers the corner at that moment); a `nav.state` position of `{"y":0}` alone is
//    dropped (the shell has the entry's top-of-page report or not yet, measured both ways in case 2). A position
//    after a scroll is kept: the probe waits for its report.
// 6. The cards of KARTKA_FIXTURES are real card pages, not in the repository: the messages of their ports keep only
//    the method (or the answered request) and a sha256 of the message after rules 1 to 5, so no content of those
//    pages lands in a tracked file.

const PRIVATE_FRAME = /\/(?:kauf00000001|car000000001|carnav000001)\//;
const NOT_KEPT = new Set(["ui.pos"]);
const ONE_LINE = new Set(["ui.resize"]);

type Rpc = Record<string, unknown>;

/** Rule 1, on the whole log of a tab. */
function origins(text: string): string {
  return text
    .replaceAll(`https://${HOST.content}`, "<content>")
    .replaceAll(`https://${HOST.shell}`, "<shell>")
    .replace(/http:\/\/localhost:\d+/g, "<shell>")
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "<content>");
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list === undefined) m.set(k, [v]);
  else list.push(v);
}

const isRpc = (v: unknown): v is Rpc => typeof v === "object" && v !== null && !Array.isArray(v);

/** Rule 5's `nav.state` position: `{"y":0}` alone is dropped. */
function topless(m: Rpc): Rpc {
  const p = m["params"];
  if (!isRpc(p) || JSON.stringify(p["pos"]) !== '{"y":0}') return m;
  const { pos: _, ...rest } = p;
  return { ...m, params: rest };
}

/** Rules 3 to 5 on one port; `line` formats a message (rule 6 swaps it for a hash). */
function portLines(entries: Entry[], line: (dir: string, label: string, msg: unknown) => string): string[] {
  const keyOf = new Map<string, string>();
  const counts = new Map<string, number>();
  const requests: { key: string; method: string; msg: Rpc }[] = [];
  const answers = new Map<string, Rpc[]>();
  const notes: Rpc[] = [];
  const other: string[] = [];
  for (const e of entries.filter((x) => x.k === "in")) {
    const m = e.data;
    if (isRpc(m) && typeof m["method"] === "string" && "id" in m) {
      const method = m["method"];
      const k = (counts.get(method) ?? 0) + 1;
      counts.set(method, k);
      const key = `${method}#${k}`;
      keyOf.set(JSON.stringify(m["id"]), key);
      const msg: Rpc = { ...m, id: key };
      if (method === "nav.busy" && isRpc(msg["params"])) msg["params"] = { ...msg["params"], busy: "<timing>" };
      requests.push({ key, method, msg });
    } else other.push(line("rt > shell", "(not a request)", m));
  }
  for (const e of entries.filter((x) => x.k === "out")) {
    const m = e.data;
    const key = isRpc(m) && "id" in m ? keyOf.get(JSON.stringify(m["id"])) : undefined;
    if (isRpc(m) && key !== undefined) push(answers, key, { ...m, id: key });
    else if (isRpc(m) && typeof m["method"] === "string" && !("id" in m)) notes.push(m["method"] === "nav.state" ? topless(m) : m);
    else other.push(line("shell > rt", "(answers no request of this port)", m));
  }
  const lines: string[] = [];
  for (const r of requests) {
    if (NOT_KEPT.has(r.method) || ONE_LINE.has(r.method)) continue;
    lines.push(line("rt > shell", r.key, r.msg));
    const got = answers.get(r.key) ?? [];
    if (got.length === 0) lines.push(`shell > rt (no answer to ${r.key})`);
    for (const a of got) lines.push(line("shell > rt", r.key, a));
  }
  for (const method of [...new Set(requests.map((r) => r.method))].filter((x) => ONE_LINE.has(x)).sort()) {
    const id = `${method}#any`;
    const mine = requests.filter((r) => r.method === method);
    const said = new Set(mine.map((r) => JSON.stringify({ ...r.msg, id, params: { height: "<layout>" } })));
    for (const m of [...said].sort()) lines.push(line("rt > shell", `${method}, any request (rule 5)`, JSON.parse(m)));
    const got = new Set(mine.flatMap((r) => (answers.get(r.key) ?? []).map((a) => JSON.stringify({ ...a, id }))));
    for (const a of [...got].sort()) lines.push(line("shell > rt", `${method}, any answer (rule 5)`, JSON.parse(a)));
  }
  for (const n of notes) lines.push(line("shell > rt", String(n["method"]), n));
  lines.push(...other);
  return lines;
}

// -------------------------------------------------------------------------------------------------------------
// The file of one case

type TabLog = { entries: Entry[]; part: string | null };

const HIDDEN = "\u0000hash:";

function render(name: string, tabs: TabLog[]): string {
  const out: string[] = [`# ${name}`, "# bridge recording (refactor P0.6, apps/shell/test/browser/record/recorder.ts says how to read and rewrite it)"];
  tabs.forEach((tab, ti) => {
    const entries = JSON.parse(origins(JSON.stringify(tab.entries))) as Entry[];
    const docs = [...new Set(entries.map((e) => e.doc))];
    docs.forEach((doc, di) => {
      const mine = entries.filter((e) => e.doc === doc);
      out.push("", `## tab ${ti + 1}, top document ${di + 1}`);
      const hellos = mine.filter((x) => x.k === "hello" || x.k === "window").map((e) => `${e.k} from ${e.frame}: ${JSON.stringify(e.data)}`);
      out.push(...hellos.sort());
      const ports = [...new Set(mine.filter((e) => e.port !== undefined).map((e) => e.port!))].sort();
      for (const p of ports) {
        const priv = PRIVATE_FRAME.test(p);
        out.push("", `### port ${p}${priv ? " (rule 6: a KARTKA_FIXTURES card, messages as hashes)" : ""}`);
        const own = mine.filter((x) => x.port === p);
        if (own.some((x) => x.k === "handler")) out.push(`the shell set its onmessage again (${own.filter((x) => x.k === "handler").length}x)`);
        const fmt = (dir: string, label: string, msg: unknown): string => (priv ? `${dir} ${label} ${HIDDEN}${JSON.stringify(msg)}` : `${dir} ${JSON.stringify(msg)}`);
        out.push(...portLines(own, fmt));
      }
    });
  });
  // Rule 2 on the whole file, in the order of the lines; then rule 6's hashes over the keyed messages.
  const named = new Map<string, string>();
  const nameOf = (kind: "rt" | "shell", prefix: string): string => {
    const k = `${kind}:${prefix}`;
    let n = named.get(k);
    if (n === undefined) {
      n = `<${kind}:${[...named.keys()].filter((x) => x.startsWith(`${kind}:`)).length + 1}>`;
      named.set(k, n);
    }
    return n;
  };
  const text = out
    .join("\n")
    .replace(/"e":"k\.([a-z0-9]{1,6})\.(\d+)"/g, (_, p: string, n: string) => `"e":"k.${nameOf("shell", p)}.${n}"`)
    .replace(/"e":"([a-z0-9]{1,8})\.(\d+)"/g, (_, p: string, n: string) => `"e":"${nameOf("rt", p)}.${n}"`)
    .replace(new RegExp(`${HIDDEN}(.*)$`, "gm"), (_, json: string) => `sha256:${createHash("sha256").update(json).digest("hex").slice(0, 16)}`);
  return `${text}\n`;
}

/** Where a line first differs from its recording, with 120 characters on each side (snapshot lines are long). */
function around(a: string, b: string): [string, string] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const cut = (x: string): string => `${i > 120 ? "..." : ""}${x.slice(Math.max(0, i - 120), i + 120)}${x.length > i + 120 ? "..." : ""}`;
  return [cut(a), cut(b)];
}

/** A small line diff for the notes: the first lines that differ, with their numbers. */
function diff(want: string, got: string, max = 6): string[] {
  const a = want.split("\n");
  const b = got.split("\n");
  const lines: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length) && lines.length < 2 * max; i++) {
    if (a[i] === b[i]) continue;
    const [was, now] = around(a[i] ?? "(no line)", b[i] ?? "(no line)");
    lines.push(`record/ line ${i + 1}: ${was}`, `this run line ${i + 1}: ${now}`);
  }
  return lines;
}

/** No new report for this long ends the case's recording (late messages of the last step still arrive). */
const SETTLE_MS = 400;
const SETTLE_MAX_MS = 4000;

/**
 * Runs one probe case with the recording on, then compares or writes its file (KARTKA_PROBE_RECORD). Throws when the
 * recording differs from its file, so the case fails; `notes` gets the diff.
 */
/** The part the case's new tabs go to: null for the case's own file. */
let part: string | null = null;

/**
 * From now until the case ends (or the next call), the case's new tabs go to record/<case id>@<label>.txt, not to the
 * case's own file: for a part that drives a release build. `label` is a file name part; null goes back to the case's
 * own file.
 */
export function recordPart(label: string | null): void {
  if (label !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`recordPart: ${label} is not a file name part`);
  part = label;
}

export async function recordCase(browser: Browser, name: string, notes: string[], body: () => Promise<string>): Promise<string> {
  part = null;
  if (MODE === "off") return body();
  const tabs: TabLog[] = [];
  const bySession = new Map<string, TabLog>();
  let last = Date.now();
  const off = browser.on((m) => {
    if (m["method"] !== "Runtime.bindingCalled") return;
    const p = (m["params"] ?? {}) as { name?: string; payload?: string };
    const tab = bySession.get(m["sessionId"] as string);
    if (tab === undefined || p.name !== BINDING || typeof p.payload !== "string") return;
    tab.entries.push(JSON.parse(p.payload) as Entry);
    last = Date.now();
  });
  const own = Object.getOwnPropertyDescriptor(browser, "tab");
  const make = browser.tab.bind(browser);
  browser.tab = async (context?: string): Promise<Tab> => {
    const tab = await make(context);
    const log: TabLog = { entries: [], part };
    bySession.set(tab.sessionId, log);
    tabs.push(log);
    await tab.send("Runtime.addBinding", { name: BINDING });
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT });
    return tab;
  };
  let detail: string;
  try {
    detail = await body();
    const end = Date.now() + SETTLE_MAX_MS;
    while (Date.now() - last < SETTLE_MS && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  } catch (e) {
    // A failed case's reports, as they came, to see which side dropped a message.
    if (RAW !== null) {
      await mkdir(RAW, { recursive: true });
      await writeFile(join(RAW, `${name.split(" ")[0]!}.fail-${Date.now()}.json`), JSON.stringify({ name, tabs }));
    }
    throw e;
  } finally {
    off();
    part = null;
    if (own === undefined) delete (browser as { tab?: unknown }).tab;
    else Object.defineProperty(browser, "tab", own);
  }
  const id = name.split(" ")[0]!;
  if (RAW !== null) {
    await mkdir(RAW, { recursive: true });
    await writeFile(join(RAW, `${id}.json`), JSON.stringify({ name, tabs }));
  }
  if (MODE === "raw") return detail;
  // The case's own file, then one file for each part, in the order the parts came.
  const parts = [null, ...new Set(tabs.map((t) => t.part).filter((p) => p !== null))];
  const files = parts.map((p) => ({
    file: join(DIR, p === null ? `${id}.txt` : `${id}@${p}.txt`),
    text: render(p === null ? name : `${name} @ ${p}`, tabs.filter((t) => t.part === p)),
  }));
  if (MODE === "write") {
    await mkdir(DIR, { recursive: true });
    for (const f of files) await writeFile(f.file, f.text);
    return `${detail} (bridge recording written${files.length > 1 ? `: ${files.length} files` : ""})`;
  }
  const mine = new Set(files.map((f) => f.file));
  const left = (await readdir(DIR)).filter((n) => n.startsWith(`${id}@`) && n.endsWith(".txt") && !mine.has(join(DIR, n)));
  if (left.length > 0) notes.push(`recordings of builds this run did not drive (a release that left the set): ${left.join(", ")}`);
  for (const f of files) {
    const want = await readFile(f.file, "utf8").catch(() => null);
    if (want === null) throw new Error(`no bridge recording ${f.file} (a new release?); review it and write it with KARTKA_PROBE_RECORD=write`);
    if (want !== f.text) {
      notes.push(...diff(want, f.text));
      throw new Error(`the bridge recording differs from ${f.file} (first differences in the notes; rewrite with KARTKA_PROBE_RECORD=write only for an approved change)`);
    }
  }
  return detail;
}
