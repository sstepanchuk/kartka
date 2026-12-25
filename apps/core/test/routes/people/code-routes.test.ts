// The shell host's code routes (/ws, /api, /up, data.json; src/index.ts) in workerd. Two layers:
// - Unit: the shell router called directly with a fake ARTIFACT namespace (real R2), so forwarding, error mapping and
//   upload cleanup are checked exactly, whatever state the DO is in.
// - Integration: through `exports.default.fetch` on the shell host (the one Worker, decision Q93): every rejection
//   path is answered before any DO, and the positives reach the real ArtifactDO.
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { type ArtifactRPC } from "../../../src/contracts/artifact-rpc.ts";
import { buildUpgradeRequest, CLAIMS_HEADER, DO_WS_URL, UPGRADE_META_HEADER } from "../../../src/contracts/forward.ts";
import { mintLinkToken, mintOwnerToken, mintViewToken, verifyContentToken } from "../../../src/tokens/mac.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { VIEW_TTL_S } from "@kartka/proto/address";
import { newFileId, newRevision, type ArtifactId, type LinkId, type MemberId, type Revision } from "@kartka/proto/ids";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { FILE_MAX_BYTES, UPLOAD_BYTES_PER_DAY_MAX } from "@kartka/proto/data";
import { decodeFileName, encodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import { SHELL_HEADERS } from "../../../src/generated/deploy.gen.ts";
import { HOLD_MAX_BYTES } from "../../../src/contracts/quotas.ts";
import { HOLD_WAIT_MS, holdBytes } from "../../../src/edge/hold.ts";
import { ORIGIN } from "@kartka/site/hosts";
import worker from "../../../src/index.ts";
import { OCTET_STREAM } from "../../../src/media/sniff.ts";
import { offeredToken } from "../../../src/routes/people/ws.ts";

const ID = "abc123def456" as ArtifactId;
const LINK_A = "Ab3_x-Z9" as LinkId;
const LINK_B = "Zz9-y_Q1" as LinkId;
const FAKE_LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
// Where an MCP App card in Claude runs, without `ui.domain` (decision 45; P6: docs/history/architecture-16.md item 31).
// /ws checks no Origin (decision Q68): sockets authenticate with an explicit token, not cookies.
const CARD_ORIGIN = "https://0123456789abcdef0123456789abcdef.claudemcpcontent.com";
/** 1x1 grey+alpha PNG, 68 bytes, valid CRCs: a whole PNG, since the media cleaner refuses a cut-off one (9.5). */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

async function call(path: string, init?: RequestInit): Promise<Response> {
  const res = await exports.default.fetch(new Request(`${ORIGIN.shell}${path}`, init));
  if (res.webSocket) {
    res.webSocket.accept();
    res.webSocket.close(1000);
  } else await res.arrayBuffer();
  return res;
}

/** The Worker's answer, its body unread and its socket not accepted. */
function raw(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`${ORIGIN.shell}${path}`, init));
}

/** The first message and the close code of a socket the Worker answered with 101. */
async function firstBye(res: Response): Promise<[unknown, number]> {
  const ws = res.webSocket;
  if (ws === null) throw new Error(`no socket (HTTP ${res.status})`);
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (ev) => resolve(ev.code)));
  const first = new Promise<unknown>((resolve) =>
    ws.addEventListener("message", (ev) => resolve(JSON.parse(ev.data as string))),
  );
  ws.accept();
  return [await first, await closed];
}

function expectCodeHeaders(res: Response): void {
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("X-Robots-Tag")).toBe("none");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

// ---------------------------------------------------------------------------------------------------------
// Fake DO namespace for the unit layer

type FakeStub = Partial<Pick<ArtifactRPC, "dataJson" | "canUpload" | "recordFile" | "forgetFile" | "fetch">>;

function fakeEnv(stub: FakeStub): { env: Env; names: string[] } {
  const names: string[] = [];
  const ns = {
    idFromName: (name: string) => {
      names.push(name);
      return { name };
    },
    // canUpload says yes unless a test says otherwise; recordFile still decides.
    get: () => ({ canUpload: async () => ({ ok: true }), ...stub }),
  };
  // Boundary: a test double standing in for the DO namespace binding.
  return { env: { ...env, ARTIFACT: ns as unknown as Env["ARTIFACT"] }, names };
}

// Test requests carry no edge cf object; the handler only reads `cf.country` defensively.
function invoke(e: Env, req: Request): Promise<Response> {
  return worker.fetch(req, e, createExecutionContext());
}

async function direct(e: Env, path: string, init?: RequestInit): Promise<Response> {
  return invoke(e, new Request(`${ORIGIN.shell}${path}`, init));
}

async function linkToken(linkId: LinkId = LINK_A, id: ArtifactId = ID): Promise<string> {
  return mintLinkToken(env.K_LINK, id, linkId);
}

async function listFiles(id: ArtifactId): Promise<R2Object[]> {
  return (await env.BUCKET.list({ prefix: `f/${id}/` })).objects;
}

// ---------------------------------------------------------------------------------------------------------

describe("routing and rejections before any DO", () => {
  it("sets the code headers and 404s unknown paths with the shell profile, never cached", async () => {
    const res = await call(`/a/b/c/data.json`);
    expect(res.status).toBe(404);
    expectCodeHeaders(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toBe(SHELL_HEADERS["Content-Security-Policy"]);
  });

  it("/ws: needs an upgrade, GET, an artifact id, the kartka.v1 subprotocol and a valid token", async () => {
    expect((await call(`/ws/${ID}`)).status).toBe(426);
    const ws = { Upgrade: "websocket" };
    expect((await call(`/ws/NOTANID`, { headers: ws })).status).toBe(404);
    expect((await call(`/ws/${ID}/`, { headers: ws })).status).toBe(404);
    expect((await call(`/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": FAKE_LINK } })).status).toBe(400);
    const three = `kartka.v1, ${FAKE_LINK}, x`;
    expect((await call(`/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": three } })).status).toBe(400);
    // A path-shaped token that fails its MAC ends at once, as a dead link does (decision 119): 101, `bye revoked`,
    // close 4000, with no DO. Here a forged one and one minted for another artifact.
    const other = await linkToken(LINK_A, "zzz999zzz999" as ArtifactId);
    for (const token of [FAKE_LINK, other, `oMbr0Prob.${nowSec() + 600}.${"A".repeat(22)}`]) {
      const bad = await raw(`/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": `kartka.v1, ${token}` } });
      expect([bad.status, bad.headers.get("Sec-WebSocket-Protocol")], token).toEqual([101, "kartka.v1"]);
      expect(await firstBye(bad), token).toEqual([{ t: "bye", reason: "revoked" }, 4000]);
    }
    // An owner token whose MAC holds and whose exp passed: `bye expired` ("Session ended", whatever the phone's clock).
    const old = await mintOwnerToken(env.K_LINK, ID, "Mbr0Prob" as MemberId, nowSec() - 13 * 3600);
    const late = await raw(`/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": `kartka.v1, ${old.token}` } });
    expect(await firstBye(late)).toEqual([{ t: "bye", reason: "expired" }, 4000]);
    // No path shape: still 401.
    const none = await call(`/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": "kartka.v1, x.y.z.w" } });
    expect(none.status).toBe(401);
    expectCodeHeaders(none);
  });

  it("/ws: every refusal before the upgrade is never cached (item B9), as /up, /api and data.json", async () => {
    const ws = { Upgrade: "websocket" };
    // Through the entry itself: a POST with Upgrade reaches the Worker as it was sent.
    const refusals = [
      await direct(env, `/ws/${ID}`),
      await direct(env, `/ws/${ID}`, {
        method: "POST",
        headers: { ...ws, "Sec-WebSocket-Protocol": `kartka.v1, ${FAKE_LINK}` },
      }),
      await direct(env, `/ws/NOTANID`, { headers: ws }),
      await direct(env, `/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": FAKE_LINK } }),
      await direct(env, `/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": "kartka.v1, x.y.z.w" } }),
    ];
    expect(refusals.map((r) => [r.status, r.headers.get("Cache-Control")])).toEqual(
      [426, 405, 404, 400, 401].map((s) => [s, "no-store"]),
    );
    for (const r of refusals) expectCodeHeaders(r);
  });

  it("/ws from an MCP App card origin: a bad token gets 401 before any DO", async () => {
    const headers = { Origin: CARD_ORIGIN, Upgrade: "websocket", "Sec-WebSocket-Protocol": "kartka.v1, x.y" };
    expect((await call(`/ws/${ID}`, { headers })).status).toBe(401);
  });

  it("/api/<id>/files: POST with a valid bearer token only", async () => {
    expect((await call(`/api/${ID}/files`)).status).toBe(405);
    expect((await call(`/api/NOTANID/files`, { method: "POST" })).status).toBe(404);
    expect((await call(`/api/${ID}/files`, { method: "POST" })).status).toBe(401);
    const res = await call(`/api/${ID}/files`, { method: "POST", headers: { Authorization: `Bearer ${FAKE_LINK}` } });
    expect(res.status).toBe(401);
    expectCodeHeaders(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("data.json: 404 for a bad or wrong-kind token, 405 for other methods, no-store", async () => {
    const res = await call(`/${ID}/${FAKE_LINK}/data.json`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectCodeHeaders(res);
    expect((await call(`/${ID}/${FAKE_LINK}/data.json`, { method: "POST" })).status).toBe(405);
    // A view session (4.7) with a bad MAC: refused before any DO, and data.json never takes one.
    const view = `vl${LINK_A}.${Math.floor(Date.now() / 1000) + 600}.${"A".repeat(22)}`;
    expect((await call(`/${ID}/${view}/data.json`)).status).toBe(404);
    const ws = { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${view}` };
    expect((await call(`/ws/${ID}`, { headers: ws })).status).toBe(401);
    // Deeper paths that the run_worker_first glob also matches.
    expect((await call(`/x/${ID}/${await linkToken()}/data.json`)).status).toBe(404);
  });
});

describe("/ws forwarding (contracts/forward.ts)", () => {
  it("builds a fresh upgrade request from verified claims only", () => {
    const req = buildUpgradeRequest({ kind: "link", linkId: LINK_A }, { country: "FR" });
    expect(req.url).toBe(DO_WS_URL);
    expect(req.method).toBe("GET");
    expect([...req.headers.keys()].sort()).toEqual(
      ["upgrade", CLAIMS_HEADER.toLowerCase(), UPGRADE_META_HEADER.toLowerCase()].sort(),
    );
    expect(JSON.parse(req.headers.get(CLAIMS_HEADER) ?? "")).toEqual({ kind: "link", linkId: LINK_A });
    expect(JSON.parse(req.headers.get(UPGRADE_META_HEADER) ?? "")).toEqual({ country: "FR" });
  });

  it("offeredToken accepts exactly [kartka.v1, token]", () => {
    expect(offeredToken("kartka.v1, abc")).toBe("abc");
    expect(offeredToken("kartka.v1,abc")).toBe("abc");
    expect(offeredToken("abc, kartka.v1")).toBeNull();
    expect(offeredToken("kartka.v1")).toBeNull();
    expect(offeredToken("kartka.v1, ")).toBeNull();
    // The old working name is gone, not kept as a second subprotocol (decision 50).
    expect(offeredToken(`${"ar" + "t"}.v1, abc`)).toBeNull();
    expect(offeredToken(null)).toBeNull();
  });

  it("strips client headers, sends the verified claims and returns the DO's 101 untouched", async () => {
    let seen: Request | null = null;
    let reply: Response | null = null;
    const { env: e, names } = fakeEnv({
      fetch: async (req: Request) => {
        seen = req;
        const pair = new WebSocketPair();
        pair[1].accept();
        reply = new Response(null, {
          status: 101,
          webSocket: pair[0],
          headers: { "Sec-WebSocket-Protocol": "kartka.v1" },
        });
        return reply;
      },
    });
    const token = await linkToken(LINK_A);
    const res = await direct(e, `/ws/${ID}`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `kartka.v1, ${token}`,
        // Forged claims for another link, plus credentials that must never reach the DO.
        [CLAIMS_HEADER]: JSON.stringify({ kind: "link", linkId: LINK_B }),
        Authorization: "Bearer x",
        Cookie: "a=b",
      },
    });
    expect(res).toBe(reply);
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    res.webSocket?.close(1000);
    expect(names).toEqual([ID]);
    const req = seen as Request | null;
    expect(req?.url).toBe(DO_WS_URL);
    expect(JSON.parse(req?.headers.get(CLAIMS_HEADER) ?? "")).toEqual({ kind: "link", linkId: LINK_A });
    expect(req?.headers.get("Sec-WebSocket-Protocol")).toBeNull();
    expect(req?.headers.get("Authorization")).toBeNull();
    expect(req?.headers.get("Cookie")).toBeNull();
    expect(JSON.parse(req?.headers.get(UPGRADE_META_HEADER) ?? "")).toEqual({ country: null });
  });

  it("owner tokens are forwarded with their claims", async () => {
    let claims: unknown = null;
    const { env: e } = fakeEnv({
      fetch: async (req: Request) => {
        claims = JSON.parse(req.headers.get(CLAIMS_HEADER) ?? "null");
        return new Response("nope", { status: 400 });
      },
    });
    const { token, exp } = await mintOwnerToken(env.K_LINK, ID, "m1d_ab-9" as MemberId);
    const res = await direct(e, `/ws/${ID}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` },
    });
    // A non-101 from the DO gets the code headers.
    expect(res.status).toBe(400);
    expectCodeHeaders(res);
    expect(claims).toEqual({ kind: "owner", mid: "m1d_ab-9", exp });
  });

  it("checks no Origin: a valid token from an MCP App card origin is forwarded, and the DO gets no Origin", async () => {
    let seen: Request | null = null;
    const { env: e } = fakeEnv({
      fetch: async (req: Request) => {
        seen = req;
        const pair = new WebSocketPair();
        pair[1].accept();
        return new Response(null, {
          status: 101,
          webSocket: pair[0],
          headers: { "Sec-WebSocket-Protocol": "kartka.v1" },
        });
      },
    });
    const res = await direct(e, `/ws/${ID}`, {
      headers: {
        Origin: CARD_ORIGIN,
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `kartka.v1, ${await linkToken()}`,
      },
    });
    expect(res.status).toBe(101);
    res.webSocket?.accept();
    res.webSocket?.close(1000);
    const req = seen as Request | null;
    expect(req?.url).toBe(DO_WS_URL);
    expect(req?.headers.get("Origin")).toBeNull();
  });

  it("a DO outage is a 502 with the code headers", async () => {
    const { env: e } = fakeEnv({ fetch: () => Promise.reject(new Error("down")) });
    const res = await direct(e, `/ws/${ID}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${await linkToken()}` },
    });
    expect(res.status).toBe(502);
    expectCodeHeaders(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("data.json (unit)", () => {
  it("validates ?collection and ?since before any DO", async () => {
    const dataJson = vi.fn();
    const { env: e, names } = fakeEnv({ dataJson });
    const token = await linkToken();
    for (const q of ["?collection=a/b", "?collection=", "?since=-1", "?since=01", "?since=1.5", "?since=1&since=2"]) {
      const res = await direct(e, `/${ID}/${token}/data.json${q}`);
      expect(res.status, q).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    expect(dataJson).not.toHaveBeenCalled();
    expect(names).toEqual([]);
  });

  it("passes the verified claims, query and country; replies JSON with no-store", async () => {
    const body = { id: ID, title: "T", version: 1, level: "view", seq: 3, docs: [] };
    const dataJson = vi.fn(async () => ({ ok: true as const, body }));
    const { env: e } = fakeEnv({ dataJson: dataJson as unknown as ArtifactRPC["dataJson"] });
    const token = await linkToken();
    const res = await invoke(
      e,
      new Request(`${ORIGIN.shell}/${ID}/${token}/data.json?collection=tasks&since=2`, { cf: { country: "DE" } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectCodeHeaders(res);
    expect(await res.json()).toEqual(body);
    expect(dataJson).toHaveBeenCalledWith(
      { kind: "link", linkId: LINK_A },
      { collection: "tasks", since: 2, country: "DE" },
    );

    const head = await direct(e, `/${ID}/${token}/data.json`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("maps the RPC errors: invalid 400, and every refusal the one 404 (decision 119; item B2: no owner token, so no 410)", async () => {
    const token = await linkToken();
    const cases = {
      not_found: [404, "not_found"],
      revoked: [404, "not_found"],
      expired: [404, "not_found"],
      trashed: [404, "not_found"],
      forbidden: [404, "not_found"],
      invalid: [400, "invalid"],
    } as const;
    for (const [error, [status, code]] of Object.entries(cases)) {
      const { env: e } = fakeEnv({
        dataJson: (async () => ({ ok: false, error })) as unknown as ArtifactRPC["dataJson"],
      });
      const res = await direct(e, `/${ID}/${token}/data.json`);
      expect(res.status, error).toBe(status);
      expect(await res.json()).toEqual({ error: code });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("an owner token in the path is a bad token: the 404 of a dead link, no DO (item B2)", async () => {
    const dataJson = vi.fn();
    const { env: e } = fakeEnv({ dataJson: dataJson as unknown as ArtifactRPC["dataJson"] });
    const { token } = await mintOwnerToken(env.K_LINK, ID, "m1d_ab-9" as MemberId);
    // Through card A, with A's own owner token as the root.
    const A = "zzz999yyy888" as ArtifactId;
    const root = (await mintOwnerToken(env.K_LINK, A, "m1d_ab-9" as MemberId)).token;
    for (const path of [`/${ID}/${token}/data.json`, `/${ID}/${A}~${root}/data.json`]) {
      const res = await direct(e, path);
      expect([res.status, await res.text()], path).toEqual([404, '{"error":"not_found"}']);
    }
    expect(dataJson).not.toHaveBeenCalled();
  });

  it("a DO outage is a 502", async () => {
    const { env: e } = fakeEnv({ dataJson: () => Promise.reject(new Error("down")) });
    const res = await direct(e, `/${ID}/${await linkToken()}/data.json`);
    expect(res.status).toBe(502);
    expectCodeHeaders(res);
  });
});

describe("uploads (unit, real R2)", () => {
  type RecordArgs = Parameters<ArtifactRPC["recordFile"]>;

  function uploadInit(
    token: string,
    body: Uint8Array,
    name = "photo.png",
    extra: Record<string, string> = {},
  ): RequestInit {
    return {
      method: "POST",
      body,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Length": String(body.byteLength),
        "Content-Type": "text/html",
        [FILE_NAME_HEADER]: encodeFileName(name),
        ...extra,
      },
    };
  }

  it("stores the file with the sniffed type and records it", async () => {
    const id = "upl000000001" as ArtifactId;
    const seen: RecordArgs[] = [];
    const { env: e } = fakeEnv({
      recordFile: (async (...args: RecordArgs) => {
        seen.push(args);
        const [, f] = args;
        return { ok: true, file: { ...f, by: "Alice", at: 1 }, rev: "v4-abcdefgh" as Revision };
      }) as ArtifactRPC["recordFile"],
    });
    // A Cyrillic name on purpose: it must reach R2 and recordFile unchanged.
    const res = await direct(e, `/api/${id}/files`, uploadInit(await linkToken(LINK_A, id), PNG, "фото 1.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const out = await res.json<{ id: string; url: string }>();
    expect(out.id).toMatch(/^[a-z0-9]{16}$/);
    // The token is signed for the rev the DO reported, and the URL names that rev.
    const m = new RegExp(
      `^${RegExp.escape(ORIGIN.content)}/${id}/([0-9]+\\.[A-Za-z0-9_-]{22})/v4-abcdefgh/_f/${out.id}$`,
    ).exec(out.url);
    expect(m).not.toBeNull();
    expect(await verifyContentToken(env.K_CONTENT, id, "v4-abcdefgh", m?.[1] ?? "")).not.toBeNull();

    const obj = await env.BUCKET.get(`f/${id}/${out.id}`);
    expect(obj?.httpMetadata?.contentType).toBe("image/png");
    expect(obj?.customMetadata?.["name"]).toBe("фото 1.png");
    expect(new Uint8Array((await obj?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(PNG);
    expect(seen).toEqual([
      [
        { kind: "link", linkId: LINK_A },
        { id: out.id, name: "фото 1.png", type: "image/png", size: PNG.byteLength },
      ],
    ]);
  });

  it("decides the type from the bytes, not the name or the client's Content-Type", async () => {
    const id = "upl000000002" as ArtifactId;
    const types: string[] = [];
    const { env: e } = fakeEnv({
      recordFile: (async (_c: RecordArgs[0], f: RecordArgs[1]) => {
        types.push(f.type);
        return { ok: true, file: { ...f, by: "x", at: 1 }, rev: "v4-abcdefgh" as Revision };
      }) as ArtifactRPC["recordFile"],
    });
    const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
    const token = await linkToken(LINK_A, id);
    expect((await direct(e, `/api/${id}/files`, uploadInit(token, html, "x.png"))).status).toBe(200);
    expect((await direct(e, `/api/${id}/files`, uploadInit(token, PNG, "x.html"))).status).toBe(200);
    expect(types).toEqual([OCTET_STREAM, "image/png"]);
  });

  it("asks the DO first: a refused (revoked, view level, trashed) or failed upload never writes to R2", async () => {
    const id = "upl000000003" as ArtifactId;
    const token = await linkToken(LINK_A, id);
    const puts = vi.spyOn(env.BUCKET, "put");
    for (const [error, status] of [
      ["revoked", 410],
      ["forbidden", 403],
      ["trashed", 410],
      ["invalid", 400],
      ["rate_limited", 429],
    ] as const) {
      const { env: e } = fakeEnv({
        recordFile: (async () => ({ ok: false, error })) as unknown as ArtifactRPC["recordFile"],
      });
      const res = await direct(e, `/api/${id}/files`, uploadInit(token, PNG));
      expect(res.status, error).toBe(status);
      expect(await res.json()).toEqual({ error });
      expect(await listFiles(id)).toEqual([]);
    }
    expect(puts).not.toHaveBeenCalled();
    puts.mockRestore();
    const { env: down } = fakeEnv({ recordFile: () => Promise.reject(new Error("down")) });
    expect((await direct(down, `/api/${id}/files`, uploadInit(token, PNG))).status).toBe(502);
    expect(await listFiles(id)).toEqual([]);
  });

  it("rejects bad sizes before reading the body or touching the DO", async () => {
    const id = "upl000000004" as ArtifactId;
    const recordFile = vi.fn();
    const { env: e, names } = fakeEnv({ recordFile });
    const token = await linkToken(LINK_A, id);
    const tooLarge = String(FILE_MAX_BYTES + 1);
    const big = await direct(e, `/api/${id}/files`, uploadInit(token, PNG, "a.png", { "Content-Length": tooLarge }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large" });
    const empty = await direct(e, `/api/${id}/files`, uploadInit(token, new Uint8Array(0)));
    expect(empty.status).toBe(400);
    // Content-Length that disagrees with the body.
    const short = await direct(e, `/api/${id}/files`, uploadInit(token, PNG, "a.png", { "Content-Length": "3" }));
    expect(short.status).toBe(400);
    expect(recordFile).not.toHaveBeenCalled();
    expect(names).toEqual([]);
    expect(await listFiles(id)).toEqual([]);
  });

  it("a body that ends short of its Content-Length after the DO accepted it is forgotten again", async () => {
    const id = "upl000000006" as ArtifactId;
    const forgot: string[] = [];
    const { env: e } = fakeEnv({
      recordFile: (async (_c: RecordArgs[0], f: RecordArgs[1]) => ({
        ok: true,
        file: { ...f, by: "x", at: 1 },
      })) as ArtifactRPC["recordFile"],
      forgetFile: (async (_c: unknown, fileId: string) => {
        forgot.push(fileId);
        return { ok: true };
      }) as ArtifactRPC["forgetFile"],
    });
    // The head (64 bytes) is all there is, but 200 are declared: seen only while streaming. Not media, so it
    // streams (a photo is read whole before the DO: next test).
    const head = new Uint8Array(200).fill(0x41);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(head.subarray(0, 100));
        c.close();
      },
    });
    const res = await direct(e, `/api/${id}/files`, {
      method: "POST",
      body: stream,
      headers: {
        Authorization: `Bearer ${await linkToken(LINK_A, id)}`,
        "Content-Length": "200",
        [FILE_NAME_HEADER]: "a.png",
      },
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(400);
    expect(forgot).toHaveLength(1);
    expect(await listFiles(id)).toEqual([]);
  });

  it("storage failing while the body streams is 502 unavailable; the client's own broken body stays 400 (item B27)", async () => {
    const id = "upl00000000b" as ArtifactId;
    const forgot: string[] = [];
    const { env: e } = fakeEnv({
      recordFile: (async (_c: RecordArgs[0], f: RecordArgs[1]) => ({
        ok: true,
        file: { ...f, by: "x", at: 1 },
      })) as ArtifactRPC["recordFile"],
      forgetFile: (async (_c: unknown, fileId: string) => {
        forgot.push(fileId);
        return { ok: true };
      }) as ArtifactRPC["forgetFile"],
    });
    // Not media, so it streams: 300 bytes in three chunks, after the 64-byte head.
    const body = (fail: boolean): ReadableStream<Uint8Array> => {
      let n = 0;
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (fail && n === 1) return c.error(new Error("test: the client went away"));
          c.enqueue(new Uint8Array(100).fill(0x41));
          if (++n === 3) c.close();
        },
      });
    };
    const send = async (target: Env, fail: boolean): Promise<Response> =>
      direct(target, `/api/${id}/files`, {
        method: "POST",
        body: body(fail),
        headers: {
          Authorization: `Bearer ${await linkToken(LINK_A, id)}`,
          "Content-Length": "300",
          [FILE_NAME_HEADER]: "notes.txt",
        },
        duplex: "half",
      } as RequestInit);
    // R2 takes the first chunk, then fails (as a put can, mid-stream): the server's fault, so the client may retry.
    const midway = {
      put: async (_key: string, value: ReadableStream<Uint8Array>) => {
        const r = value.getReader();
        await r.read();
        await r.cancel(new Error("test: R2 failed midway"));
        throw new Error("test: R2 failed midway");
      },
      delete: (keys: string | string[]) => env.BUCKET.delete(keys),
    };
    const down = await send({ ...e, BUCKET: midway as unknown as R2Bucket }, false);
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({ error: "unavailable" });
    expect(forgot).toHaveLength(1);
    // The client's body breaks while it streams: its own fault, as before.
    const broken = await send(e, true);
    expect(broken.status).toBe(400);
    expect(await broken.json()).toEqual({ error: "invalid" });
    expect(forgot).toHaveLength(2);
    expect(await listFiles(id)).toEqual([]);
  });

  it("a photo whose body ends short of its Content-Length is 400 before the DO records it", async () => {
    const id = "upl000000007" as ArtifactId;
    const recordFile = vi.fn();
    const { env: e } = fakeEnv({ recordFile });
    const head = new Uint8Array(200);
    head.set(PNG);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(head.subarray(0, 100));
        c.close();
      },
    });
    const res = await direct(e, `/api/${id}/files`, {
      method: "POST",
      body: stream,
      headers: {
        Authorization: `Bearer ${await linkToken(LINK_A, id)}`,
        "Content-Length": "200",
        [FILE_NAME_HEADER]: "a.png",
      },
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid" });
    expect(recordFile).not.toHaveBeenCalled();
  });

  it("a photo whose body grows past its Content-Length after the head is 400 before the DO records it", async () => {
    const id = "upl000000009" as ArtifactId;
    const recordFile = vi.fn();
    const { env: e } = fakeEnv({ recordFile });
    // The head is a whole PNG, within the declared 100 bytes; the next chunk overruns while the body is read whole.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(PNG.slice());
        c.enqueue(new Uint8Array(100));
        c.close();
      },
    });
    const res = await direct(e, `/api/${id}/files`, {
      method: "POST",
      body: stream,
      headers: {
        Authorization: `Bearer ${await linkToken(LINK_A, id)}`,
        "Content-Length": "100",
        [FILE_NAME_HEADER]: "a.png",
      },
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid" });
    expect(recordFile).not.toHaveBeenCalled();
  });

  it("an .m4a name does not let an MP4 of an unknown brand past the cleaner; real M4A audio streams", async () => {
    const id = "upl00000000a" as ArtifactId;
    const recorded: RecordArgs[1][] = [];
    const { env: e } = fakeEnv({
      recordFile: (async (_c: RecordArgs[0], f: RecordArgs[1]) => {
        recorded.push(f);
        return { ok: true, file: { ...f, by: "x", at: 1 }, rev: newRevision(1) };
      }) as ArtifactRPC["recordFile"],
    });
    const ftypFile = (brand: string): Uint8Array => {
      const b = new Uint8Array(80);
      b.set([0, 0, 0, 16, ...[..."ftyp"].map((c) => c.charCodeAt(0)), ...[...brand].map((c) => c.charCodeAt(0))]);
      b.set([0, 0, 0, 64, ...[..."mdat"].map((c) => c.charCodeAt(0))], 16);
      return b;
    };
    const token = await linkToken(LINK_A, id);
    // sniffType keeps audio/mp4 for the name; the cleaner checks it as a video and cannot walk an unknown brand.
    const unknown = await direct(e, `/api/${id}/files`, uploadInit(token, ftypFile("zzzz"), "song.m4a"));
    expect(unknown.status).toBe(415);
    expect(await unknown.json()).toMatchObject({ error: "invalid" });
    expect(recorded).toEqual([]);
    const audio = await direct(e, `/api/${id}/files`, uploadInit(token, ftypFile("M4A "), "song.m4a"));
    expect(audio.status).toBe(200);
    await audio.arrayBuffer();
    expect(recorded.map((f) => [f.type, f.size])).toEqual([["audio/mp4", 80]]);
  });

  it("a photo the cleaner refuses is 415 with its reason, before the DO records it and before any R2 write", async () => {
    const id = "upl000000008" as ArtifactId;
    const recordFile = vi.fn();
    const { env: e } = fakeEnv({ recordFile });
    // A PNG cut off after its header: the cleaner cannot walk it, so it is never stored raw.
    const res = await direct(
      e,
      `/api/${id}/files`,
      uploadInit(await linkToken(LINK_A, id), PNG.subarray(0, 33), "a.png"),
    );
    expect(res.status).toBe(415);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["error"]).toBe("invalid");
    expect(typeof body["reason"]).toBe("string");
    expect(recordFile).not.toHaveBeenCalled();
    expect(await listFiles(id)).toEqual([]);
  });

  it("a link that may not upload is refused before a photo body is read or cleaned", async () => {
    const id = "upl00000000b" as ArtifactId;
    const token = await linkToken(LINK_A, id);
    const chunk = new Uint8Array(64 * 1024);
    chunk.set(PNG);
    const chunks = 16;
    for (const [error, status] of [
      ["forbidden", 403],
      ["revoked", 410],
      ["trashed", 410],
      ["rate_limited", 429],
    ] as const) {
      const recordFile = vi.fn();
      const canUpload = vi.fn(async () => ({ ok: false as const, error }));
      const { env: e } = fakeEnv({ canUpload: canUpload as unknown as ArtifactRPC["canUpload"], recordFile });
      let pulled = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          pulled++;
          c.enqueue(chunk.slice());
          if (pulled === chunks) c.close();
        },
      });
      const res = await direct(e, `/api/${id}/files`, {
        method: "POST",
        body,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Length": String(chunk.length * chunks),
          [FILE_NAME_HEADER]: "a.png",
        },
        duplex: "half",
      } as RequestInit);
      expect(res.status, error).toBe(status);
      expect(await res.json()).toEqual({ error });
      expect(canUpload).toHaveBeenCalledWith({ kind: "link", linkId: LINK_A }, chunk.length * chunks);
      expect(recordFile).not.toHaveBeenCalled();
      // Only the head was read (a stream may run one chunk ahead), never the whole body.
      expect(pulled, error).toBeLessThanOrEqual(3);
    }
    expect(await listFiles(id)).toEqual([]);
  });

  it("a body over 25 MB is 413 even when Content-Length claims less", async () => {
    const id = "upl000000005" as ArtifactId;
    const { env: e } = fakeEnv({ recordFile: vi.fn() });
    const body = new Uint8Array(FILE_MAX_BYTES + 1);
    const res = await direct(
      e,
      `/api/${id}/files`,
      uploadInit(await linkToken(LINK_A, id), body, "a.png", { "Content-Length": "100" }),
    );
    expect(res.status).toBe(413);
    expect(await listFiles(id)).toEqual([]);
  });
});

// parseLocation and socketProtocols are browser code: apps/shell/test/dom/paths.test.ts.
describe("upload file names (proto files.ts)", () => {
  it("file names survive the header and are cleaned", () => {
    // A Cyrillic name on purpose: non-ASCII must survive the header round trip.
    expect(decodeFileName(encodeFileName("Звіт 2026.pdf"))).toBe("Звіт 2026.pdf");
    expect(decodeFileName(encodeFileName("../../etc/passwd"))).toBe("....etcpasswd");
    expect(decodeFileName(encodeFileName("a\u202egnp.exe"))).toBe("agnp.exe");
    expect(decodeFileName("%E0%A4%A")).toBe("file");
    expect(decodeFileName(null)).toBe("file");
    expect(decodeFileName(encodeFileName("  "))).toBe("file");
    expect(decodeFileName(encodeFileName("x".repeat(500))).length).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Integration with the real ArtifactDO (the same Worker)

const AUTHOR = "author@example.com";

type Seeded = { id: ArtifactId; dataToken: string; viewToken: string; dataLink: LinkId; viewLink: LinkId };

async function seed(id: ArtifactId): Promise<Seeded> {
  const stub = artifactStub(env.ARTIFACT, id);
  const created = await stub.create({
    id,
    title: "Shell test",
    author: AUTHOR,
    rev: newRevision(1),
    manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
  });
  if (!created.ok) throw new Error(`create: ${created.error}`);
  const member = { kind: "member", email: AUTHOR } as const;
  const data = await stub.createLink(member, { person: "Alice", level: "data", expiresAt: null });
  const view = await stub.createLink(member, { person: "Bob", level: "view", expiresAt: null });
  if (!data.ok || !view.ok) throw new Error("createLink");
  return {
    id,
    dataLink: data.link.id,
    viewLink: view.link.id,
    dataToken: await mintLinkToken(env.K_LINK, id, data.link.id),
    viewToken: await mintLinkToken(env.K_LINK, id, view.link.id),
  };
}

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data)) as Record<string, unknown>), {
      once: true,
    });
    ws.addEventListener("close", () => reject(new Error("closed")), { once: true });
  });
}

describe("with the real ArtifactDO", () => {
  it("/ws with a valid link token upgrades with kartka.v1 and says welcome", async () => {
    const s = await seed("int000000001" as ArtifactId);
    const res = await exports.default.fetch(
      new Request(`${ORIGIN.shell}/ws/${s.id}`, {
        headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${s.dataToken}` },
      }),
    );
    expect(res.status).toBe(101);
    expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    const welcome = nextMessage(ws);
    ws.send(JSON.stringify({ t: "hello" }));
    expect(await welcome).toMatchObject({ t: "welcome", level: "data", person: "Alice" });
    ws.close(1000);
  });

  it("a client-supplied X-Kartka-Claims never reaches the DO", async () => {
    const s = await seed("int000000002" as ArtifactId);
    // Connect with the view link while forging claims for the data link.
    const res = await exports.default.fetch(
      new Request(`${ORIGIN.shell}/ws/${s.id}`, {
        headers: {
          Upgrade: "websocket",
          "Sec-WebSocket-Protocol": `kartka.v1, ${s.viewToken}`,
          [CLAIMS_HEADER]: JSON.stringify({ kind: "link", linkId: s.dataLink }),
        },
      }),
    );
    const ws = res.webSocket;
    if (!ws) throw new Error("no socket");
    ws.accept();
    const welcome = nextMessage(ws);
    ws.send(JSON.stringify({ t: "hello" }));
    expect(await welcome).toMatchObject({ t: "welcome", level: "view", person: "Bob" });
    ws.close(1000);
  });

  it("data.json: success body; an unknown artifact, a revoked link and a bad token give the same 404 (decision 119)", async () => {
    const s = await seed("int000000003" as ArtifactId);
    const ok = await exports.default.fetch(new Request(`${ORIGIN.shell}/${s.id}/${s.dataToken}/data.json`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(await ok.json()).toMatchObject({ id: s.id, title: "Shell test", version: 1, level: "data", docs: [] });

    const ghost = "int00000000x" as ArtifactId;
    const ghostToken = await mintLinkToken(env.K_LINK, ghost, LINK_A);
    const answer = async (path: string): Promise<[number, string | null, string]> => {
      const res = await raw(path);
      return [res.status, res.headers.get("Content-Type"), await res.text()];
    };
    const dead = await answer(`/${ghost}/${ghostToken}/data.json`);
    expect(dead).toEqual([404, "application/json; charset=utf-8", '{"error":"not_found"}']);

    await artifactStub(env.ARTIFACT, s.id).revokeLink({ kind: "member", email: AUTHOR }, s.dataLink);
    expect(await answer(`/${s.id}/${s.dataToken}/data.json`)).toEqual(dead);
    expect(await answer(`/${s.id}/${FAKE_LINK}/data.json`)).toEqual(dead);
    // A bad query: the dead link's MAC holds, so it gets 400; a forged token and a forged follow get the same bytes.
    const badQuery = await answer(`/${s.id}/${s.dataToken}/data.json?since=-1`);
    expect(badQuery).toEqual([400, "application/json; charset=utf-8", '{"error":"invalid"}']);
    expect(await answer(`/${s.id}/${FAKE_LINK}/data.json?since=-1`)).toEqual(badQuery);
    expect(await answer(`/${s.id}/${ID}~${FAKE_LINK}/data.json?since=-1`)).toEqual(badQuery);
    expect(await answer(`/${s.id}/${ID}~${FAKE_LINK}/data.json`)).toEqual(dead);
  });

  it("upload: stored at data level, refused and cleaned up at view level and after revocation", async () => {
    const s = await seed("int000000004" as ArtifactId);
    const init = (token: string): RequestInit => ({
      method: "POST",
      body: PNG,
      headers: { Authorization: `Bearer ${token}`, [FILE_NAME_HEADER]: encodeFileName("a.png") },
    });
    const ok = await exports.default.fetch(new Request(`${ORIGIN.shell}/api/${s.id}/files`, init(s.dataToken)));
    expect(ok.status).toBe(200);
    const { id: fileId } = await ok.json<{ id: string }>();
    expect((await env.BUCKET.head(`f/${s.id}/${fileId}`))?.httpMetadata?.contentType).toBe("image/png");

    expect((await call(`/api/${s.id}/files`, init(s.viewToken))).status).toBe(403);
    await artifactStub(env.ARTIFACT, s.id).revokeLink({ kind: "member", email: AUTHOR }, s.dataLink);
    // A person's link learns no reason (decision 119): 404 not_found, never 410.
    const gone = await raw(`/api/${s.id}/files`, init(s.dataToken));
    expect([gone.status, await gone.text()]).toEqual([404, '{"error":"not_found"}']);
    expect((await listFiles(s.id)).map((o) => o.key)).toEqual([`f/${s.id}/${fileId}`]);
  });

  it("upload: past today's upload ceiling it is 429 rate_limited, and nothing reaches R2", async () => {
    const s = await seed("int000000005" as ArtifactId);
    const stub = artifactStub(env.ARTIFACT, s.id);
    // Fill the day through the DO's own records: the files rows are what it counts.
    for (let left = UPLOAD_BYTES_PER_DAY_MAX; left > 0; left -= FILE_MAX_BYTES) {
      const r = await stub.recordFile(
        { kind: "link", linkId: s.dataLink },
        { id: newFileId(), name: "x", type: OCTET_STREAM, size: Math.min(left, FILE_MAX_BYTES) },
      );
      expect(r.ok).toBe(true);
    }
    const puts = vi.spyOn(env.BUCKET, "put");
    const init: RequestInit = {
      method: "POST",
      body: PNG,
      headers: { Authorization: `Bearer ${s.dataToken}`, [FILE_NAME_HEADER]: encodeFileName("a.png") },
    };
    const res = await exports.default.fetch(new Request(`${ORIGIN.shell}/api/${s.id}/files`, init));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(puts).not.toHaveBeenCalled();
    puts.mockRestore();
    expect(await listFiles(s.id)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// M4: the chat viewer's view session on /ws and /api, and CORS on /api (ARCHITECTURE 4.7, 8, 9.7)

describe("view sessions and /api CORS (M4)", () => {
  const MID = "m1d_ab-9" as MemberId;

  async function viewToken(
    id: ArtifactId = ID,
    subject: Parameters<typeof mintViewToken>[2] = { kind: "link", linkId: LINK_A },
    now = nowSec(),
  ) {
    return mintViewToken(env.K_VIEW, id, subject, now);
  }

  function upgrade(token: string): RequestInit {
    return { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` } };
  }

  function expectApiCors(res: Response, what: string): void {
    expect(res.headers.get("Access-Control-Allow-Origin"), what).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Credentials"), what).toBeNull();
  }

  it("/ws: a view session with a bad MAC, for another artifact, past its exp or under K_LINK is 401 before any DO", async () => {
    const fetch = vi.fn();
    const { env: e, names } = fakeEnv({ fetch });
    const { token } = await viewToken();
    const badMac = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const other = (await viewToken("zzz999zzz999" as ArtifactId)).token;
    const past = (await viewToken(ID, { kind: "member", mid: MID }, nowSec() - VIEW_TTL_S - 1)).token;
    // The right message under the wrong key: a view MAC is only K_VIEW's.
    const exp = nowSec() + 60;
    const underLink = (await mintViewToken(env.K_LINK, ID, { kind: "link", linkId: LINK_A }, exp - VIEW_TTL_S)).token;
    for (const [what, t] of [
      ["bad MAC", badMac],
      ["other artifact", other],
      ["expired", past],
      ["K_LINK", underLink],
    ]) {
      const res = await direct(e, `/ws/${ID}`, upgrade(t ?? ""));
      expect(res.status, what).toBe(401);
      expectCodeHeaders(res);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(names).toEqual([]);
  });

  it("/ws: a valid view session is forwarded with exactly its view claims (contracts/forward.ts)", async () => {
    const seen: string[] = [];
    const { env: e, names } = fakeEnv({
      fetch: async (req: Request) => {
        seen.push(req.headers.get(CLAIMS_HEADER) ?? "");
        return new Response("nope", { status: 400 });
      },
    });
    const link = await viewToken(ID, { kind: "link", linkId: LINK_A });
    const member = await viewToken(ID, { kind: "member", mid: MID });
    expect((await direct(e, `/ws/${ID}`, upgrade(link.token))).status).toBe(400);
    // From a card's origin too: no Origin check (Q68).
    const fromCard = { headers: { ...upgrade(member.token).headers, Origin: CARD_ORIGIN } };
    expect((await direct(e, `/ws/${ID}`, fromCard)).status).toBe(400);
    expect(names).toEqual([ID, ID]);
    expect(seen).toEqual([
      `{"kind":"view","subject":"link","linkId":"${LINK_A}","exp":${link.exp}}`,
      `{"kind":"view","subject":"member","mid":"${MID}","exp":${member.exp}}`,
    ]);
  });

  it("/ws: a valid view session reaches the real ArtifactDO and gets welcome at the link's level and person", async () => {
    const s = await seed("int000000101" as ArtifactId);
    for (const [linkId, level, person] of [
      [s.dataLink, "data", "Alice"],
      [s.viewLink, "view", "Bob"],
    ] as const) {
      const { token } = await viewToken(s.id, { kind: "link", linkId });
      const res = await exports.default.fetch(new Request(`${ORIGIN.shell}/ws/${s.id}`, upgrade(token)));
      expect(res.status).toBe(101);
      expect(res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
      const ws = res.webSocket;
      if (!ws) throw new Error("no socket");
      ws.accept();
      const welcome = nextMessage(ws);
      ws.send(JSON.stringify({ t: "hello" }));
      expect(await welcome).toMatchObject({ t: "welcome", level, person });
      ws.close(1000);
    }
  });

  it("OPTIONS /api/<id>/files: the CORS preflight at once, with no token and no DO", async () => {
    const recordFile = vi.fn();
    const { env: e, names } = fakeEnv({ recordFile });
    const headers = {
      Origin: CARD_ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization, x-file-name",
    };
    for (const res of [
      await direct(e, `/api/${ID}/files`, { method: "OPTIONS", headers }),
      await call(`/api/${ID}/files`, { method: "OPTIONS", headers }),
    ]) {
      expect(res.status).toBe(204);
      expectApiCors(res, "preflight");
      expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST");
      expect(res.headers.get("Access-Control-Allow-Headers")).toBe("authorization, content-type, x-file-name");
      expect(res.headers.get("Access-Control-Max-Age")).toBe("600");
      expectCodeHeaders(res);
      expect(await res.text()).toBe("");
    }
    expect(recordFile).not.toHaveBeenCalled();
    expect(names).toEqual([]);
  });

  it("every /api answer, success and each error, carries Access-Control-Allow-Origin: * and never credentials", async () => {
    const id = "upl000000101" as ArtifactId;
    const token = await linkToken(LINK_A, id);
    const post = (extra: Record<string, string> = {}, body: BodyInit = PNG): RequestInit => ({
      method: "POST",
      body,
      headers: {
        Authorization: `Bearer ${token}`,
        [FILE_NAME_HEADER]: "a.png",
        "Content-Length": String(PNG.byteLength),
        ...extra,
      },
    });
    const recorded = (async (_c: unknown, f: Parameters<ArtifactRPC["recordFile"]>[1]) => ({
      ok: true,
      file: { ...f, by: "x", at: 1 },
      rev: "v4-abcdefgh" as Revision,
    })) as ArtifactRPC["recordFile"];
    const refuse = (error: string) => (async () => ({ ok: false, error })) as unknown as ArtifactRPC["recordFile"];
    const cases: [string, FakeStub, string, RequestInit, number][] = [
      ["200", { recordFile: recorded }, `/api/${id}/files`, post(), 200],
      ["404 bad id", {}, `/api/NOTANID/files`, post(), 404],
      ["401 no token", {}, `/api/${id}/files`, { method: "POST", body: PNG }, 401],
      ["405 GET", {}, `/api/${id}/files`, {}, 405],
      ["413", {}, `/api/${id}/files`, post({ "Content-Length": String(FILE_MAX_BYTES + 1) }), 413],
      ["400", {}, `/api/${id}/files`, post({ "Content-Length": "3" }), 400],
      ["403", { recordFile: refuse("forbidden") }, `/api/${id}/files`, post(), 403],
      ["410", { recordFile: refuse("revoked") }, `/api/${id}/files`, post(), 410],
      ["429", { recordFile: refuse("rate_limited") }, `/api/${id}/files`, post(), 429],
      ["502", { recordFile: () => Promise.reject(new Error("down")) }, `/api/${id}/files`, post(), 502],
      // A bug past the DO answer (a malformed RPC result) lands in the router's catch-all.
      [
        "500",
        { recordFile: (async () => null) as unknown as ArtifactRPC["recordFile"] },
        `/api/${id}/files`,
        post(),
        500,
      ],
    ];
    for (const [what, stub, path, init, status] of cases) {
      const res = await direct(fakeEnv(stub).env, path, init);
      expect(res.status, what).toBe(status);
      expectApiCors(res, what);
      expectCodeHeaders(res);
      expect(res.headers.get("Cache-Control"), what).toBe("no-store");
      await res.arrayBuffer();
    }
    // 411: a streamed body has no Content-Length.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(PNG);
        c.close();
      },
    });
    const noLength = await direct(fakeEnv({}).env, `/api/${id}/files`, {
      method: "POST",
      body: stream,
      headers: { Authorization: `Bearer ${token}`, [FILE_NAME_HEADER]: "a.png" },
      duplex: "half",
    } as RequestInit);
    expect(noLength.status).toBe(411);
    expectApiCors(noLength, "411");
    // Other Worker routes stay without CORS.
    expect((await call(`/ws/${ID}`)).headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect((await call(`/${ID}/${FAKE_LINK}/data.json`)).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("/api: a view session uploads with its view claims; a bad one is 401 before any DO", async () => {
    const id = "upl000000102" as ArtifactId;
    const seen: unknown[] = [];
    const { env: e, names } = fakeEnv({
      recordFile: (async (c: unknown, f: Parameters<ArtifactRPC["recordFile"]>[1]) => {
        seen.push(c);
        return { ok: true, file: { ...f, by: "x", at: 1 }, rev: "v4-abcdefgh" as Revision };
      }) as ArtifactRPC["recordFile"],
    });
    const good = await viewToken(id, { kind: "member", mid: MID });
    const init = (t: string): RequestInit => ({
      method: "POST",
      body: PNG,
      headers: { Authorization: `Bearer ${t}`, [FILE_NAME_HEADER]: "a.png", "Content-Length": String(PNG.byteLength) },
    });
    const bad = await direct(
      e,
      `/api/${id}/files`,
      init(`${good.token.slice(0, -1)}${good.token.endsWith("A") ? "B" : "A"}`),
    );
    expect(bad.status).toBe(401);
    expect(
      (await direct(e, `/api/${id}/files`, init((await viewToken(ID, { kind: "member", mid: MID })).token))).status,
    ).toBe(401);
    expect(names).toEqual([]);
    const ok = await direct(e, `/api/${id}/files`, init(good.token));
    expect(ok.status).toBe(200);
    expectApiCors(ok, "view upload");
    expect(seen).toEqual([{ kind: "view", subject: "member", mid: MID, exp: good.exp }]);
  });

  it("data.json never takes a valid view session: 404 before any DO", async () => {
    const dataJson = vi.fn();
    const { env: e, names } = fakeEnv({ dataJson });
    const { token } = await viewToken(ID, { kind: "link", linkId: LINK_A });
    const res = await direct(e, `/${ID}/${token}/data.json`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(dataJson).not.toHaveBeenCalled();
    expect(names).toEqual([]);
    const s = await seed("int000000102" as ArtifactId);
    const real = await viewToken(s.id, { kind: "link", linkId: s.dataLink });
    expect((await call(`/${s.id}/${real.token}/data.json`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Answers that the route goldens do not record (these routes are rows of ROUTES, U2): each pinned here first.

describe("answers outside the goldens", () => {
  const ws = { Upgrade: "websocket" };
  const brokenKeys = (): Env => ({ ...env, K_LINK: "short", K_CONTENT: "short", K_VIEW: "short", K_IMAGE: "short" });

  it("HEAD on a route that takes no HEAD is its plain refusal, body included (/api 405, /ws 426 and 405)", async () => {
    const api = await direct(env, `/api/${ID}/files`, { method: "HEAD" });
    expect([
      api.status,
      api.headers.get("Allow"),
      api.headers.get("Access-Control-Allow-Origin"),
      await api.text(),
    ]).toEqual([405, null, "*", "Method not allowed"]);
    const noUpgrade = await direct(env, `/ws/${ID}`, { method: "HEAD" });
    expect([noUpgrade.status, await noUpgrade.text()]).toEqual([426, "WebSocket upgrade required"]);
    const head = await direct(env, `/ws/${ID}`, { method: "HEAD", headers: ws });
    expect([head.status, head.headers.get("Allow"), head.headers.get("Cache-Control"), await head.text()]).toEqual([
      405,
      null,
      "no-store",
      "Method not allowed",
    ]);
  });

  it("/ws: a non-101 from the DO keeps the code profile, no-store too", async () => {
    const { env: e } = fakeEnv({ fetch: async () => new Response("Bad request", { status: 400 }) });
    const res = await direct(e, `/ws/${ID}`, {
      headers: { ...ws, "Sec-WebSocket-Protocol": `kartka.v1, ${await linkToken()}` },
    });
    expect([res.status, res.headers.get("Cache-Control"), await res.text()]).toEqual([400, "no-store", "Bad request"]);
    expectCodeHeaders(res);
  });

  it("/api: the DO's daily ceiling is 429 with no Retry-After (a day is no minute), from canUpload and recordFile", async () => {
    const id = "upl0000000e3" as ArtifactId;
    const token = await linkToken(LINK_A, id);
    const limited = (async () => ({ ok: false, error: "rate_limited" })) as unknown as ArtifactRPC["recordFile"];
    for (const stub of [{ recordFile: limited }, { canUpload: limited as unknown as ArtifactRPC["canUpload"] }]) {
      const res = await direct(fakeEnv(stub).env, `/api/${id}/files`, {
        method: "POST",
        body: PNG,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Length": String(PNG.byteLength),
          [FILE_NAME_HEADER]: "a.png",
        },
      });
      expect([res.status, res.headers.get("Retry-After"), await res.json()]).toEqual([
        429,
        null,
        { error: "rate_limited" },
      ]);
    }
  });

  it("/api: a photo past the hold budget's wait is 503 with Retry-After 5 and the reason", async () => {
    const id = "upl0000001e3" as ArtifactId;
    const token = await linkToken(LINK_A, id);
    const full = await holdBytes(HOLD_MAX_BYTES);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
    try {
      const pending = direct(fakeEnv({ recordFile: vi.fn() }).env, `/api/${id}/files`, {
        method: "POST",
        body: PNG,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Length": String(PNG.byteLength),
          [FILE_NAME_HEADER]: "a.png",
        },
      });
      await vi.advanceTimersByTimeAsync(HOLD_WAIT_MS + 1_000);
      const res = await pending;
      expect([res.status, res.headers.get("Retry-After"), res.headers.get("Access-Control-Allow-Origin")]).toEqual([
        503,
        "5",
        "*",
      ]);
      expect(await res.json()).toEqual({ error: "unavailable", reason: "too many large uploads at once; try again" });
    } finally {
      vi.useRealTimers();
      full?.();
    }
  });

  it("a bug's 500 has the profile of its address: the code routes' line (HEAD too), the text routes' sentence", async () => {
    const e = brokenKeys();
    const token = FAKE_LINK;
    for (const method of ["GET", "HEAD"]) {
      const data = await direct(e, `/${ID}/${await linkToken()}/data.json`, { method });
      expect([data.status, data.headers.get("Vary"), await data.text()], method).toEqual([500, null, "Internal error"]);
      expectCodeHeaders(data);
      const md = await direct(e, `/${ID}/${token}/index.md`, { method });
      expect(
        [md.status, md.headers.get("Vary"), md.headers.get("Content-Security-Policy"), await md.text()],
        method,
      ).toEqual([500, "Accept", "sandbox; default-src 'none'", method === "HEAD" ? "" : "Internal error."]);
      const share = await direct(e, `/${ID}/${token}/`, { method, headers: { "User-Agent": "curl/8.7.1" } });
      expect(
        [share.status, share.headers.get("Vary"), share.headers.get("Cache-Control"), await share.text()],
        method,
      ).toEqual([
        500,
        "Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest",
        "no-store",
        method === "HEAD" ? "" : "Internal error.",
      ]);
    }
    const sock = await direct(e, `/ws/${ID}`, { headers: { ...ws, "Sec-WebSocket-Protocol": `kartka.v1, ${token}` } });
    expect([
      sock.status,
      sock.headers.get("Cache-Control"),
      sock.headers.get("Access-Control-Allow-Origin"),
      await sock.text(),
    ]).toEqual([500, "no-store", null, "Internal error"]);
    const api = await direct(e, `/api/${ID}/files`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    expect([api.status, api.headers.get("Access-Control-Allow-Origin"), await api.text()]).toEqual([
      500,
      "*",
      "Internal error",
    ]);
  });
});
