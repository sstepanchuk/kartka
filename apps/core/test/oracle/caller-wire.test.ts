// The wire forms of the caller, per kind (U1, CODEMAP 1): the RPC `Caller` objects that the edge hands
// the Artifact DO, and the `X-Kartka-Claims` JSON of the socket upgrade. They cross the Worker-DO line during a
// deploy (rule 11), so U1's `contracts/forward.ts` must build exactly these bytes. Recorded through the Worker's own
// entry with the route goldens' recording env (routes/harness.ts makeRig) and world (routes/world.ts), then the
// header grammar alone: `asciiJson` per claims kind (a follow with a person past ASCII) and the DO's parse of it.
// Ids are named by the world's scrub; no token or JWT is printed.
//
// Rewrite: cd apps/core && VITE_KARTKA_GOLDEN_WRITE=1 npx vitest run test/oracle/caller-wire.test.ts

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, it } from "vitest";
import type { FollowClaims } from "../../src/contracts/artifact-rpc.ts";
import { asciiJson, parseSocketClaims } from "../../src/contracts/forward.ts";
import worker from "../../src/index.ts";
import { goldens } from "../do/compat-golden.ts";
import { accessJwt, freezeClock, makeRig, req, Scrub, SHELL, type Rig } from "../routes/harness.ts";
import { AUTHOR, Ids, link, ownerToken, viewToken } from "../routes/seed.ts";
import { makeWorld, type World } from "../routes/world.ts";
import { guardConsole } from "../support/console-guard.ts";
import { McpClient } from "../support/mcp.ts";
import { TestSocket } from "../support/socket.ts";

const golden = goldens(import.meta.glob("./golden/*", { query: "?raw", import: "default", eager: true }), "./golden");

guardConsole();

freezeClock();

let rig: Rig;
let w: World;
let olga: { token: string };

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  w = await makeWorld(new Ids("wire"), scrub);
  // A person past ASCII: the follow's claims header escapes it (4.11 item 6).
  olga = await link(w.a, scrub, "olga", "data", { person: "Ölga 🌸 Жанна" });
});

/** One request through the Worker's entry; the DO calls it made, scrubbed. A socket is closed at once. */
async function calls(request: Request): Promise<string[]> {
  rig.rec.do.length = 0;
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, rig.env, ctx);
  if (res.webSocket !== null) {
    const s = new TestSocket(res.webSocket);
    await s.wait(20);
    s.close();
  } else await res.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return rig.rec.do.map((d) => rig.scrub.apply(d));
}

const ws = (id: string, token: string): Request =>
  req(`/ws/${id}`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` } });
const dataJson = (id: string, token: string): Request => req(`/${id}/${token}/data.json`);

describe("the caller on the wire", () => {
  it("per kind: the RPC Caller objects and the X-Kartka-Claims header", async () => {
    const { a, b } = w;
    const L = w.links;
    const owner = await ownerToken(a, w.scrub, w.mids.author, "owner");
    const editor = await ownerToken(a, w.scrub, w.mids.editor, "owner:editor");
    const vl = await viewToken(a, w.scrub, { kind: "link", linkId: L.data.id }, "session:link");
    const vm = await viewToken(a, w.scrub, { kind: "member", mid: w.mids.author }, "session:member");
    const out: string[] = ["# The caller on the wire, per kind", ""];
    const add = async (title: string, request: Request): Promise<void> => {
      out.push(`## ${title}`, ...(await calls(request)).map((l) => `  ${l}`), "");
    };
    await add("link (view) · data.json", dataJson(a.id, L.view.token));
    await add("link (data) · /ws", ws(a.id, L.data.token));
    // Item B2: an owner token in an address is a bad token, so the Worker makes no DO call.
    await add("owner (author) · data.json: a bad token, no DO call (item B2)", dataJson(a.id, owner));
    await add("owner (editor) · /ws", ws(a.id, editor));
    await add("view session (link) · /ws", ws(a.id, vl));
    await add("view session (member) · /ws", ws(a.id, vm));
    await add(
      "view session (link) · /api upload",
      req(`/api/${a.id}/files`, {
        method: "POST",
        headers: { Authorization: `Bearer ${vl}`, "Content-Length": "1", "X-File-Name": "a.txt" },
        body: "x",
      }),
    );
    await add("follow, link root · data.json", dataJson(b.id, `${a.id}~${L.data.token}`));
    await add("follow, link root past ASCII · /ws", ws(b.id, `${a.id}~${olga.token}`));
    await add("follow, owner root · /ws", ws(b.id, `${a.id}~${owner}`));
    // A member through Access: MCP, and the share panel's link request.
    const jwt = await accessJwt(AUTHOR);
    const mcp = new McpClient(jwt, {
      transport: async (r) => {
        rig.rec.do.length = 0;
        const ctx = createExecutionContext();
        const res = await worker.fetch(r as Request<unknown, IncomingRequestCfProperties>, rig.env, ctx);
        await waitOnExecutionContext(ctx);
        return res;
      },
    });
    await mcp.call("kartka_read", { ref: a.id });
    out.push("## member (Access) · MCP kartka_read {ref: id}", ...rig.rec.do.map((d) => `  ${rig.scrub.apply(d)}`), "");
    await mcp.call("kartka_read", { ref: `${SHELL}/${a.id}/${L.data.token}/` });
    out.push(
      "## link ref (an agent with a person's link) · MCP kartka_read {ref: url}",
      ...rig.rec.do.map((d) => `  ${rig.scrub.apply(d)}`),
      "",
    );
    await add(
      "member (Access) · /open links request",
      req(`/open/${a.id}`, {
        headers: {
          "Cf-Access-Jwt-Assertion": jwt,
          "Kartka-Request": "links",
          "Sec-Fetch-Site": "same-origin",
          Origin: SHELL,
        },
      }),
    );

    // The header grammar alone: what the edge writes for each claims kind, and what the DO parses back.
    out.push("# X-Kartka-Claims per kind: asciiJson, then parseSocketClaims", "");
    const follow = (over: Partial<FollowClaims>): FollowClaims =>
      ({
        kind: "follow",
        from: a.id,
        root: "link",
        rootId: L.data.id,
        level: "data",
        person: "Ölga 🌸 Жанна",
        publisher: AUTHOR,
        member: null,
        until: null,
        ...over,
      }) as FollowClaims;
    const forms: [string, unknown][] = [
      ["link", { kind: "link", linkId: L.view.id }],
      ["owner", { kind: "owner", mid: w.mids.author, exp: 2_000_000_000 }],
      ["view (link)", { kind: "view", subject: "link", linkId: L.view.id, exp: 2_000_000_000 }],
      ["view (member)", { kind: "view", subject: "member", mid: w.mids.author, exp: 2_000_000_000 }],
      ["follow (link root)", follow({ until: 2_000_000_000_000 })],
      [
        "follow (owner root)",
        follow({ root: "member", rootId: w.mids.author as never, level: "owner", person: "author", member: AUTHOR }),
      ],
    ];
    for (const [name, claims] of forms) {
      const header = asciiJson(claims);
      out.push(
        `## ${name}`,
        `  header: ${w.scrub.apply(header)}`,
        `  parsed: ${w.scrub.apply(JSON.stringify(parseSocketClaims(header)))}`,
        "",
      );
    }
    await golden("caller-wire.txt", out.join("\n"));
  });
});
