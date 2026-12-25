// Route goldens (P0.3 additions): `/mcp` as HTTP, through the Worker's entry (edge/access-gate.ts, mcp/http.ts;
// edge/hold.ts holdWhile): every refusal before the SDK (Access, the Host, the Origin, the method, the hold budget's
// 503) and the SDK's own answers to the transport (GET, DELETE, the Accept and Content-Type checks, a parse error, a
// notification, an unknown protocol version, a body over 16 MB, a body with no Content-Length). What the tools answer
// is P0.2's (test/mcp/golden/). The request body is not shown; each case's note says what it was.

import { beforeAll, describe, it } from "vitest";
import { HOLD_MAX_BYTES } from "../../src/contracts/quotas.ts";
import { MCP_HOLD_FREE_BYTES, MCP_MAX_BODY_BYTES } from "../../src/mcp/http.ts";
import { guardConsole } from "../support/console-guard.ts";
import {
  accessJwt,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  nowS,
  req,
  Scrub,
  send,
  Table,
  type Rig,
  type Sent,
} from "./harness.ts";
import { whileFull } from "./hold-full.ts";

guardConsole();

freezeClock();
noOrphans("mcp-http.");

const EMAIL = "routes-mcp@example.com";
const VERSION = "2025-06-18";
const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "routes", version: "1" } },
});
const LIST = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" });

let rig: Rig;
let jwt: string;

beforeAll(async () => {
  rig = makeRig(new Scrub());
  jwt = await accessJwt(EMAIL);
});

type Init = {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  jwt?: string | null;
  host?: string;
};

/** A request to /mcp with Access, JSON and the Accept the SDK wants, unless `init` says otherwise. */
function mcp(init: Init = {}): Request {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
    "MCP-Protocol-Version": VERSION,
    ...(init.jwt === null ? {} : { "Cf-Access-Jwt-Assertion": init.jwt ?? jwt }),
    ...init.headers,
  };
  for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
  const method = init.method ?? "POST";
  const body = init.body === undefined ? (method === "POST" ? INIT : null) : init.body;
  return req("/mcp", { method, headers, body, ...(init.host === undefined ? {} : { host: init.host }) });
}

/** A body of exactly `size` bytes: initialize, padded with spaces (still one JSON value). */
function padded(size: number, json = INIT): string {
  if (!Number.isInteger(size) || size < json.length) throw new Error(`padded: bad size ${size}`);
  return json + " ".repeat(size - json.length);
}

/**
 * A padded initialize that declares its Content-Length (a request built in the test has none of its own: the
 * Worker then reads ahead, as for a chunked body).
 */
function sized(size: number): Init {
  return { body: padded(size), headers: { "Content-Length": String(size) } };
}

/** A body with no Content-Length: a stream of the text in 64 KiB chunks. */
function streamed(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.byteLength) return c.close();
      c.enqueue(bytes.subarray(at, at + 65_536));
      at += 65_536;
    },
  });
}

describe("/mcp over HTTP", () => {
  it("the gate before the SDK: Access, Host, Origin, the method", async () => {
    const t = new Table(
      "mcp-http.gate",
      "/mcp before the SDK: the Access assertion, the Host header, the Origin, the method (mcp.ts serveMcp).",
    );
    const add = (s: Sent): void => t.add(s.lines);
    add(await send(rig, "a malformed assertion (401)", mcp({ jwt: "a.b.c" })));
    add(
      await send(
        rig,
        "an assertion for another AUD (401)",
        mcp({ jwt: await accessJwt(EMAIL, { aud: "f".repeat(64) }) }),
      ),
    );
    add(
      await send(
        rig,
        "an assertion of another issuer (401)",
        mcp({ jwt: await accessJwt(EMAIL, { iss: "https://evil.cloudflareaccess.com" }) }),
      ),
    );
    add(await send(rig, "an expired assertion (401)", mcp({ jwt: await accessJwt(EMAIL, { exp: nowS() - 10 }) })));
    add(await send(rig, "no assertion, PUT (401 before the method)", mcp({ jwt: null, method: "PUT" })));
    add(await send(rig, "initialize, no Origin", mcp(), { note: "body: initialize" }));
    for (const origin of ["https://claude.ai", "https://claude.com"])
      add(
        await send(rig, `initialize, Origin ${origin}`, mcp({ headers: { Origin: origin } }), {
          note: "body: initialize",
        }),
      );
    for (const origin of [
      "https://evil.example",
      "null",
      "https://claude.ai.evil.example",
      "http://claude.ai",
      "https://www.claude.ai",
    ]) {
      add(await send(rig, `Origin ${origin}`, mcp({ headers: { Origin: origin } }), { note: "body: initialize" }));
    }
    add(
      await send(rig, "a Host header of another host (404)", mcp({ headers: { Host: "other.example.com" } }), {
        note: "body: initialize",
      }),
    );
    add(
      await send(rig, "the Host header with a port", mcp({ headers: { Host: "kartka.example.com:443" } }), {
        note: "body: initialize",
      }),
    );
    add(
      await send(rig, "the Host header in capitals", mcp({ headers: { Host: "KARTKA.example.com" } }), {
        note: "body: initialize",
      }),
    );
    for (const method of ["PUT", "PATCH", "HEAD", "OPTIONS"])
      add(await send(rig, `method ${method} (405)`, mcp({ method, body: null })));
    add(
      await send(
        rig,
        "OPTIONS from claude.ai (no CORS preflight answer)",
        mcp({
          method: "OPTIONS",
          body: null,
          headers: { Origin: "https://claude.ai", "Access-Control-Request-Method": "POST" },
        }),
      ),
    );
    add(
      await send(
        rig,
        "a bad Origin wins over the method",
        mcp({ method: "PUT", body: null, headers: { Origin: "https://evil.example" } }),
      ),
    );
    await t.check();
  });

  it("the SDK's transport answers", async () => {
    const t = new Table(
      "mcp-http.sdk",
      "/mcp past the gate: what the SDK's stateless handler answers to the transport (not the tools).",
    );
    const add = (s: Sent): void => t.add(s.lines);
    add(
      await send(
        rig,
        "GET (no session stream when stateless)",
        mcp({ method: "GET", body: null, headers: { Accept: "text/event-stream", "Content-Type": "" } }),
      ),
    );
    add(
      await send(
        rig,
        "DELETE (no session to end)",
        mcp({ method: "DELETE", body: null, headers: { "Content-Type": "" } }),
      ),
    );
    add(await send(rig, "POST without Accept", mcp({ headers: { Accept: "" } }), { note: "body: initialize" }));
    add(
      await send(rig, "POST accepting JSON only", mcp({ headers: { Accept: "application/json" } }), {
        note: "body: initialize",
      }),
    );
    add(
      await send(rig, "POST as text/plain", mcp({ headers: { "Content-Type": "text/plain" } }), {
        note: "body: initialize",
      }),
    );
    add(await send(rig, "a body that is not JSON", mcp({ body: "{nope" }), { note: "body: {nope" }));
    add(await send(rig, "an empty batch", mcp({ body: "[]" }), { note: "body: []" }));
    add(
      await send(
        rig,
        "a notification only (202)",
        mcp({ body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }),
        { note: "body: notifications/initialized" },
      ),
    );
    add(
      await send(
        rig,
        "tools/list under a protocol version the SDK does not know",
        mcp({ body: LIST, headers: { "MCP-Protocol-Version": "1999-01-01" } }),
        { note: "body: tools/list" },
      ),
    );
    add(
      await send(
        rig,
        "tools/list with no protocol version header",
        mcp({ body: LIST, headers: { "MCP-Protocol-Version": "" } }),
        { note: "body: tools/list" },
      ),
    );
    const over = MCP_MAX_BODY_BYTES + 1;
    const large = MCP_HOLD_FREE_BYTES + 1;
    add(
      await send(rig, "Content-Length over 16 MB (413 before the body is read)", mcp(sized(over)), {
        note: `body: initialize padded to ${over} bytes`,
      }),
    );
    add(
      await send(
        rig,
        "a body over 16 MB with no Content-Length (413 once 16 MB are read)",
        mcp({ body: streamed(padded(over)) }),
        { note: `body: initialize padded to ${over} bytes, streamed` },
      ),
    );
    add(
      await send(rig, "a body of 16 MB (the most) is answered", mcp(sized(MCP_MAX_BODY_BYTES)), {
        note: `body: initialize padded to ${MCP_MAX_BODY_BYTES} bytes`,
      }),
    );
    add(
      await send(
        rig,
        "Content-Length over 1 MiB (it takes from the hold budget, then is answered)",
        mcp(sized(large)),
        { note: `body: initialize padded to ${large} bytes` },
      ),
    );
    add(
      await send(rig, "a small body with no Content-Length (read ahead, free)", mcp({ body: streamed(INIT) }), {
        note: "body: initialize, streamed",
      }),
    );
    add(
      await send(
        rig,
        "a body over 1 MiB with no Content-Length (charged as the largest)",
        mcp({ body: streamed(padded(large)) }),
        { note: `body: initialize padded to ${large} bytes, streamed` },
      ),
    );
    await t.check();
  });

  it("the hold budget is full (503)", async () => {
    const t = new Table(
      "mcp-http.busy",
      `/mcp while the isolate's hold budget (hold.ts, ${HOLD_MAX_BYTES} bytes, shared with people's uploads) is full: a large body waits, then 503; a small one passes.`,
    );
    const add = (s: Sent): void => t.add(s.lines);
    const large = MCP_HOLD_FREE_BYTES + 1;
    add(
      await whileFull(() =>
        send(rig, "Content-Length over 1 MiB: 503 after the wait", mcp(sized(large)), {
          note: `body: initialize padded to ${large} bytes`,
        }),
      ),
    );
    add(
      await whileFull(() =>
        send(rig, "over 1 MiB, no Content-Length: 503 after the wait", mcp({ body: streamed(padded(large)) }), {
          note: "the same body, streamed",
        }),
      ),
    );
    add(
      await whileFull(() =>
        send(rig, "Content-Length of 1 MiB passes (free)", mcp(sized(MCP_HOLD_FREE_BYTES)), {
          note: `body: initialize padded to ${MCP_HOLD_FREE_BYTES} bytes`,
        }),
      ),
    );
    add(
      await whileFull(() =>
        send(rig, "a small body with no Content-Length passes (free)", mcp({ body: streamed(INIT) }), {
          note: "body: initialize, streamed",
        }),
      ),
    );
    // The budget is free again: the same large body is answered.
    add(
      await send(rig, "the same body once the budget is free", mcp(sized(large)), {
        note: `body: initialize padded to ${large} bytes`,
      }),
    );
    await t.check();
  });

  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(rig, "mcp-http.gate", "method PUT (405)", () => mcp({ method: "PUT", body: null }));
    await expectCaseBites(rig, "mcp-http.sdk", "a body that is not JSON", () => mcp({ body: "{nope" }), {
      note: "body: {nope",
    });
  });
});
