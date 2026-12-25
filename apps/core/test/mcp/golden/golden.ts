/// <reference types="vite/client" />
// Golden files of the MCP interface (CODEMAP 8; the MCP interface does not change, decision 124). The tests here record
// what the released code answers, byte for byte, and later packages must keep every file equal. Never edit a file in
// files/ by hand, and never rewrite one to make a refactor pass: a changed golden is a changed interface.
//
// Compare (the default): each golden() reads its file and fails on any difference, and on a missing file.
// Write: VITE_KARTKA_GOLDEN_WRITE=1 rewrites every file (only the VITE_ prefix reaches the test Worker: workerd sees
// no other variable of the shell), e.g.
//   KARTKA_CONFIG=kartka.config.example.json VITE_KARTKA_GOLDEN_WRITE=1 pnpm --filter @kartka/core exec vitest run test/mcp/golden
// Writing needs the example config, so no real domain ever lands in a tracked file. Comparing works with any config:
// portable() maps the configured hosts and opens dataset to the example ones first.

import { expect, vi } from "vitest";
import { HOST } from "@kartka/site/hosts";
import { OPENS_DATASET } from "../../../src/generated/deploy.gen.ts";

/** kartka.config.example.json's hosts and the default opens dataset: the values every golden file holds. */
const EXAMPLE = { shell: "kartka.example.com", content: "u.kartka.example.com", dataset: "kartka_opens" } as const;

const IS_EXAMPLE_CONFIG = HOST.shell === EXAMPLE.shell && HOST.content === EXAMPLE.content && OPENS_DATASET === EXAMPLE.dataset;

export const WRITE = (import.meta.env as Record<string, unknown>)["VITE_KARTKA_GOLDEN_WRITE"] === "1";

const DIR = `${import.meta.dirname}/files`;

/**
 * The text as the example config would have made it: the hosts (the content host first: it contains the shell host)
 * and the opens dataset in link_log's SQL, also inside a JSON string.
 */
export function portable(text: string): string {
  if (IS_EXAMPLE_CONFIG) return text;
  return text
    .replaceAll(HOST.content, EXAMPLE.content)
    .replaceAll(HOST.shell, EXAMPLE.shell)
    .replaceAll(`analyticsEngine."${OPENS_DATASET}"`, `analyticsEngine."${EXAMPLE.dataset}"`)
    .replaceAll(`analyticsEngine.\\"${OPENS_DATASET}\\"`, `analyticsEngine.\\"${EXAMPLE.dataset}\\"`);
}

/** Every golden name a test file compared or wrote, to find the files no test makes any more. */
const used = new Set<string>();

function files() {
  return expect.getState().snapshotState.environment;
}

/** Compares `actual` with files/<name> byte for byte (soft: every mismatch of a test is reported), or writes it. */
export async function golden(name: string, actual: string): Promise<void> {
  used.add(name);
  const path = `${DIR}/${name}`;
  if (WRITE) {
    if (!IS_EXAMPLE_CONFIG) throw new Error("golden write: run with KARTKA_CONFIG=kartka.config.example.json");
    await files().saveSnapshotFile(path, actual);
    return;
  }
  const stored = await files().readSnapshotFile(path);
  if (stored === null) {
    expect.soft(null, `${name}: no golden file (VITE_KARTKA_GOLDEN_WRITE=1 writes it)`).toBe("a golden file");
    return;
  }
  expect.soft(portable(actual), `golden ${name}`).toBe(stored);
}

/**
 * The mutation checks' compare (support/teeth.ts): files/<name> as stored, and `actual` as golden() compares it
 * (portable). Never writes.
 */
export async function stored(name: string): Promise<string | undefined> {
  return (await files().readSnapshotFile(`${DIR}/${name}`)) ?? undefined;
}

/**
 * The files under files/<group>/ that no golden() of this test file made (call it last): they must not exist, since a
 * check that is gone is a gap. Never deleted here, also not in write mode (a test that failed early would make its
 * later files look stray): delete one by hand (git rm) only when its test is meant to be gone. `existing` is the
 * import.meta.glob of the caller: Vite resolves a glob only in the module that writes it.
 */
export function noStrays(group: string, existing: Record<string, unknown>): void {
  const prefix = "./files/";
  const stray = Object.keys(existing)
    .map((k) => k.slice(prefix.length))
    .filter((k) => k.startsWith(`${group}/`) && !used.has(k))
    .sort();
  expect(stray, "golden files that no test makes any more").toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------
// The wire

/** A request as sent: its headers (the Access assertion left out: it is signed per run) and its body, exactly. */
export type Sent = { headers: Record<string, string>; body: string };

/** The header that carries the Access assertion; it never goes into a golden file. */
const ACCESS_HEADER = "Cf-Access-Jwt-Assertion";

/**
 * One HTTP exchange as text: the request headers (sorted) and body, then the status, every response header
 * (lowercase, sorted) and the body exactly as received.
 */
export function exchange(title: string, sent: Sent, res: { status: number; headers: Headers }, body: string): string {
  const out = Object.entries(sent.headers)
    .filter(([k]) => k !== ACCESS_HEADER)
    .map(([k, v]) => `> ${k}: ${v}`)
    .sort();
  const back = [...res.headers].map(([k, v]) => `< ${k}: ${v}`).sort();
  return [`=== ${title}`, "> POST /mcp", ...out, `> ${sent.body}`, `< HTTP ${res.status}`, ...back, "", body].join("\n");
}

/** The 2026-07-28 protocol: no initialize; every request names its method (and tool) in headers and its _meta. */
export const MODERN = "2026-07-28";

/**
 * A JSON-RPC POST to /mcp with id 1, as a client of `version` sends it. MODERN adds the Mcp-Method and Mcp-Name
 * headers and the per-request _meta (protocol version, capabilities, client info).
 */
export function mcpRequest(url: string, jwt: string, version: string, method: string, params: Record<string, unknown>, name?: string): { request: Request; sent: Sent } {
  const modern = version === MODERN;
  const meta = {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "golden", version: "1" },
  };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: modern ? { ...params, _meta: meta } : params });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": version,
  };
  if (modern) headers["Mcp-Method"] = method;
  if (modern && name !== undefined) headers["Mcp-Name"] = name;
  const request = new Request(url, { method: "POST", headers: { ...headers, [ACCESS_HEADER]: jwt }, body });
  return { request, sent: { headers, body } };
}

/**
 * The JSON-RPC message of an answer: a 2025 client gets one `event: message` with one data line, a 2026-07-28
 * client plain JSON.
 */
export function rpcMessage(body: string): Record<string, unknown> {
  if (body.startsWith("{")) return JSON.parse(body) as Record<string, unknown>;
  const m = /^event: message\ndata: (.*)\n\n$/.exec(body);
  if (m === null) throw new Error(`not one SSE message: ${body.slice(0, 200)}`);
  return JSON.parse(m[1] ?? "") as Record<string, unknown>;
}

/** The one text block of a tools/call answer, and whether it is an error. */
export function toolText(body: string): { text: string; isError: boolean } {
  const msg = rpcMessage(body);
  const result = msg["result"] as { content?: { type: string; text: string }[]; isError?: boolean } | undefined;
  if (result?.content?.length !== 1 || result.content[0]?.type !== "text") throw new Error(`not one text block: ${body.slice(0, 300)}`);
  return { text: result.content[0].text, isError: result.isError === true };
}

// ---------------------------------------------------------------------------------------------------------
// Determinism

/**
 * crypto.getRandomValues from a seeded generator (mulberry32), for this isolate: the test and the Durable Objects
 * share it, so artifact, revision, link, member, file and upload ids repeat from run to run as long as the draws come
 * in the same order and sizes. Returns the restore.
 */
export function seedRandom(seed: number): () => void {
  let s = seed >>> 0;
  const next = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const fill = <T extends ArrayBufferView>(array: T): T => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    for (let i = 0; i < bytes.length; i += 4) {
      const v = next();
      for (let k = 0; k < 4 && i + k < bytes.length; k++) bytes[i + k] = (v >>> (8 * k)) & 0xff;
    }
    return array;
  };
  const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation(fill as typeof crypto.getRandomValues);
  return () => spy.mockRestore();
}
