/// <reference types="vite/client" />
// MCP goldens (CODEMAP 8), part 1: what a client reads before it calls a tool, through the deployed
// Worker (exports.default.fetch: router, Access check on the outbound JWKS, production deps). initialize and the
// lists for two 2025 protocol versions, server/discover and the lists for 2026-07-28, the guide's every topic, and the
// error-hint table. resources/read is pinned without the viewer HTML, a build output (`pnpm sameness` checks it).
// golden.ts says how to compare and how to rewrite.

import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { ORIGIN } from "@kartka/site/hosts";
import { GUIDE_TOPICS } from "../../../src/mcp/guide.ts";
import { ERROR_HINTS } from "../../../src/mcp/errors.ts";
import { MODERN, WRITE, exchange, golden, mcpRequest, noStrays, portable, rpcMessage, stored, toolText } from "./golden.ts";
import { expectBites, flipByte, flipHeader, swapJsonKeys } from "../../support/teeth.ts";
import { guardConsole } from "../../support/console-guard.ts";
import { signAccess } from "../../support/access.ts";

guardConsole();

/** The 2025 versions a connector may negotiate: the one the tests use everywhere, and the SDK's latest. */
const LEGACY = ["2025-06-18", "2025-11-25"] as const;

let jwt: string;
beforeAll(async () => {
  jwt = await signAccess("golden@example.com");
});

async function post(version: string, method: string, params: Record<string, unknown> = {}, name?: string) {
  const { request, sent } = mcpRequest(`${ORIGIN.shell}/mcp`, jwt, version, method, params, name);
  const res = await exports.default.fetch(request);
  const body = await res.text();
  return { sent, res, body, text: exchange(`${method} (${version})`, sent, res, body) };
}

function resultOf(body: string): Record<string, unknown> {
  return rpcMessage(body)["result"] as Record<string, unknown>;
}

describe("MCP goldens: lists and texts", () => {
  for (const version of LEGACY) {
    it(`initialize, tools/list and resources/list (${version})`, async () => {
      const init = await post(version, "initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "golden", version: "1" } });
      expect(init.res.status).toBe(200);
      await golden(`lists/initialize-${version}.txt`, init.text);
      const tools = await post(version, "tools/list");
      await golden(`lists/tools-list-${version}.txt`, tools.text);
      const resources = await post(version, "resources/list");
      await golden(`lists/resources-list-${version}.txt`, resources.text);
    });
  }

  it(`server/discover, tools/list and resources/list (${MODERN})`, async () => {
    const discover = await post(MODERN, "server/discover");
    expect(discover.res.status).toBe(200);
    await golden(`lists/server-discover-${MODERN}.txt`, discover.text);
    await golden(`lists/tools-list-${MODERN}.txt`, (await post(MODERN, "tools/list")).text);
    await golden(`lists/resources-list-${MODERN}.txt`, (await post(MODERN, "resources/list")).text);
  });

  it("the instructions and the tool list, readable (the same bytes as in the exchanges above)", async () => {
    const init = resultOf((await post("2025-06-18", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "golden", version: "1" } })).body);
    await golden("lists/instructions.txt", `${String(init["instructions"])}\n`);
    const tools = resultOf((await post("2025-06-18", "tools/list")).body);
    await golden("lists/tools.pretty.json", `${JSON.stringify(tools["tools"], null, 2)}\n`);
  });

  it("resources/read without the viewer HTML: uri, MIME type and the resource _meta (the frame CSP)", async () => {
    for (const version of ["2025-06-18", MODERN]) {
      const read = await post(version, "resources/read", { uri: "ui://kartka/viewer-v1" }, "ui://kartka/viewer-v1");
      expect(read.res.status).toBe(200);
      const msg = rpcMessage(read.body);
      const contents = (msg["result"] as { contents: Record<string, unknown>[] }).contents;
      expect(contents).toHaveLength(1);
      const html = contents[0]?.["text"];
      expect(typeof html === "string" && html.length > 0).toBe(true);
      // The HTML is replaced by a marker; everything else keeps its order and bytes.
      (contents[0] as Record<string, unknown>)["text"] = "<viewer HTML: a build output, not pinned here>";
      await golden(`lists/resources-read-meta-${version}.json`, `${JSON.stringify(msg, null, 2)}\n`);
    }
  });

  it("the guide: the basics and every topic, each answer's text verbatim in the tool answer envelope", async () => {
    // GUIDE_TOPICS is the schema's enum; tools-list pins it too, so a new topic fails there first.
    for (const topic of [undefined, ...GUIDE_TOPICS]) {
      const call = await post("2025-06-18", "tools/call", { name: "guide", arguments: topic === undefined ? {} : { topic } });
      expect(call.res.status).toBe(200);
      const { text, isError } = toolText(call.body);
      expect(isError).toBe(false);
      // The envelope of every tool answer, byte for byte: one text block, then jsonrpc and the id.
      expect(call.body).toBe(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text }] }, jsonrpc: "2.0", id: 1 })}\n\n`);
      await golden(`guide/${topic ?? "basics"}.txt`, text);
    }
  });

  it("the error-hint table, in its order", async () => {
    await golden("lists/error-hints.json", `${JSON.stringify(ERROR_HINTS, null, 2)}\n`);
  });

  it.skipIf(WRITE)("the goldens bite: tools/list with one header, two keys or one byte changed fails its compare", async () => {
    const name = "lists/tools-list-2025-06-18.txt";
    const { sent, res, body } = await post("2025-06-18", "tools/list");
    const title = "tools/list (2025-06-18)";
    const render = (headers: Headers, text: string) => portable(exchange(title, sent, { status: res.status, headers }, text));
    const data = /^event: message\ndata: (.*)\n\n$/.exec(body)?.[1] ?? "";
    expectBites(name, await stored(name), render(res.headers, body), {
      "a header": render(flipHeader(res.headers, "content-type"), body),
      "two keys swapped": render(res.headers, `event: message\ndata: ${swapJsonKeys(data)}\n\n`),
      "one byte": render(res.headers, flipByte(body)),
    });
  });

  it("no golden file is left that no test makes", async () => {
    const existing = import.meta.glob("./files/**/*");
    noStrays("lists", existing);
    noStrays("guide", existing);
  });
});
