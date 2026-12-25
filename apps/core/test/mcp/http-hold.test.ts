// /mcp takes memory from the same hold budget as the shell's uploads (src/edge/hold.ts): since decision Q93 one isolate
// (128 MB) serves both, so a 16 MB publish with inline media and two 25 MB photo uploads must not run at once.
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { beforeAll, describe, expect, it } from "vitest";
import { heldBytes, hold, holdBytes } from "../../src/edge/hold.ts";
import { HOLD_MAX_BYTES } from "../../src/contracts/quotas.ts";
import { handleAccessGate } from "../../src/edge/access-gate.ts";
import { MCP_HOLD_FACTOR, MCP_HOLD_FREE_BYTES, MCP_MAX_BODY_BYTES } from "../../src/mcp/http.ts";
import { MCP_URL, readRpc } from "../support/mcp.ts";
import { ACCESS_ENV, signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

let jwt: string;
beforeAll(async () => {
  jwt = await signAccess("hold@example.com");
});

const enc = new TextEncoder();

/** tools/list padded with JSON whitespace to `size` bytes: a large body any tool call could send. */
function listBody(size: number): Uint8Array {
  const head = enc.encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  const body = new Uint8Array(size).fill(0x20);
  body.set(head, 0);
  return body;
}

function post(body: BodyInit, headers: Record<string, string> = {}): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      "Cf-Access-Jwt-Assertion": jwt,
      ...headers,
    },
    body,
  });
}

/** A body without Content-Length, sent in 64 KiB chunks (chunked transfer, or HTTP/2 without the header). */
function chunked(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.byteLength) return c.close();
      c.enqueue(bytes.slice(at, at + 65_536));
      at += 65_536;
    },
  });
}

async function tools(res: Response): Promise<unknown[]> {
  expect(res.status).toBe(200);
  return ((await readRpc(res))["result"] as { tools: unknown[] }).tools;
}

describe("/mcp and the hold budget", () => {
  it("a large body holds three times its size until the response body ends", async () => {
    expect(heldBytes()).toBe(0);
    const size = 2 * 1024 * 1024;
    const res = await handleAccessGate(
      post(listBody(size), { "Content-Length": String(size) }),
      ACCESS_ENV,
      realDeps(),
    );
    // The SDK has answered, but the response body is still open: the hold stays until it ends.
    expect(heldBytes()).toBe(size * MCP_HOLD_FACTOR);
    expect((await tools(res)).length).toBeGreaterThan(0);
    expect(heldBytes()).toBe(0);
  });

  it("a large kartka_publish holds while it runs and gives everything back when its answer ends", async () => {
    // 1.5 MB of page text: over the free size, under the 10 MB text limit of a version.
    const html = `<!doctype html><title>big</title><p>${"x".repeat(1_500_000)}</p>`;
    const body = enc.encode(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "kartka_publish", arguments: { title: "Big", files: [{ path: "index.html", text: html }] } },
      }),
    );
    expect(body.byteLength).toBeGreaterThan(MCP_HOLD_FREE_BYTES);
    const res = await handleAccessGate(
      post(body, { "Content-Length": String(body.byteLength) }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(res.status).toBe(200);
    expect(heldBytes()).toBe(body.byteLength * MCP_HOLD_FACTOR);
    const result = (await readRpc(res))["result"] as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0]?.text ?? "{}")["id"]).toMatch(/^[a-z0-9]{12}$/);
    expect(heldBytes()).toBe(0);
  });

  it("an abandoned response gives the hold back when it is cancelled", async () => {
    const size = 3 * 1024 * 1024;
    const res = await handleAccessGate(
      post(listBody(size), { "Content-Length": String(size) }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(heldBytes()).toBe(size * MCP_HOLD_FACTOR);
    await res.body?.cancel();
    expect(heldBytes()).toBe(0);
  });

  it("a small body takes nothing, with or without Content-Length", async () => {
    const body = listBody(4096);
    const sized = await handleAccessGate(
      post(body, { "Content-Length": String(body.byteLength) }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(heldBytes()).toBe(0);
    expect((await tools(sized)).length).toBeGreaterThan(0);
    const unsized = await handleAccessGate(post(chunked(listBody(MCP_HOLD_FREE_BYTES))), ACCESS_ENV, realDeps());
    expect(heldBytes()).toBe(0);
    expect((await tools(unsized)).length).toBeGreaterThan(0);
  });

  it("a large body without Content-Length is charged as the largest allowed, and still arrives whole", async () => {
    const res = await handleAccessGate(post(chunked(listBody(MCP_HOLD_FREE_BYTES + 100_000))), ACCESS_ENV, realDeps());
    expect(heldBytes()).toBe(MCP_MAX_BODY_BYTES * MCP_HOLD_FACTOR);
    expect((await tools(res)).length).toBeGreaterThan(0);
    expect(heldBytes()).toBe(0);
  });

  it("waits for room the uploads hold, and answers 503 with Retry-After when none comes", async () => {
    // A photo upload on the shell host holds its cost (routes/people/upload.ts takes `hold(size)` the same way).
    const upload = await hold(FILE_MAX_BYTES);
    expect(upload).not.toBeNull();
    try {
      const size = 12 * 1024 * 1024;
      expect(heldBytes() + size * MCP_HOLD_FACTOR).toBeGreaterThan(HOLD_MAX_BYTES);
      const deps = { ...realDeps(), holdWaitMs: 50 };
      const res = await handleAccessGate(post(listBody(size), { "Content-Length": String(size) }), ACCESS_ENV, deps);
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("5");
      const msg = await readRpc(res);
      expect((msg["error"] as { code: number }).code).toBe(-32000);
      // Nothing more is held than the upload's own cost.
      expect(heldBytes()).toBe(2 * FILE_MAX_BYTES);

      // When the upload ends, the same request gets through.
      const waiting = handleAccessGate(post(listBody(size), { "Content-Length": String(size) }), ACCESS_ENV, {
        ...realDeps(),
        holdWaitMs: 5_000,
      });
      upload?.();
      expect((await tools(await waiting)).length).toBeGreaterThan(0);
    } finally {
      upload?.();
    }
    expect(heldBytes()).toBe(0);
  });

  it("an MCP hold makes a large upload wait in turn", async () => {
    const size = MCP_MAX_BODY_BYTES;
    const res = await handleAccessGate(
      post(listBody(size), { "Content-Length": String(size) }),
      ACCESS_ENV,
      realDeps(),
    );
    try {
      expect(heldBytes()).toBe(size * MCP_HOLD_FACTOR);
      expect(await hold(FILE_MAX_BYTES, 50)).toBeNull();
    } finally {
      await res.body?.cancel();
    }
    const release = await holdBytes(2 * FILE_MAX_BYTES, 50);
    expect(release).not.toBeNull();
    release?.();
    expect(heldBytes()).toBe(0);
  });
});
