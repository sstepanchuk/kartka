// Links between cards on the shell host's routes (ARCHITECTURE 4.11 items 5 and 7): the text view (the
// negotiated share URL and index.md), data.json, /ws and /api with a follow token `<A>~<root>`, against the real
// ArtifactDO and R2. The router is called with a fake LINK_RATE (to see each slot's key and to fill it) and the real
// ARTIFACT namespace wrapped to record which cards' DOs a request reached. Every card, link and token here is made in
// the test; the host is the configured example host.
import { FILE_NAME_HEADER, encodeFileName } from "@kartka/proto/files";
import { newArtifactId, newRevision, type ArtifactId, type LinkId, type Revision } from "@kartka/proto/ids";
import { WS_CLOSE, type ServerMessage } from "@kartka/proto/ws";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_VARY } from "../../../src/view/detect.ts";
import { INDEX_MD_VARY, TEXT_VIEW } from "../../../src/edge/headers.ts";
import { artifactStub, type ArtifactStub } from "../../../src/contracts/stubs.ts";
import {
  FOLLOW_CUT_MS,
  LIST_FILES_LIMIT_MAX,
  type MemberRow,
  type Reach,
} from "../../../src/contracts/artifact-rpc.ts";
import { ASSET_ENTRY, assetContentType, assetKey } from "../../../src/contracts/r2-keys.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { contentUrl } from "@kartka/site/address";
import { ORIGIN } from "@kartka/site/hosts";
import worker from "../../../src/index.ts";
import { mintLinkToken, mintOwnerToken, verifyContentToken } from "../../../src/tokens/mac.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { LINK_RATE_LIMIT } from "../../../src/contracts/quotas.ts";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";

const AUTHOR = "author@example.com";
const EDITOR = "editor@example.com";
const OWNER2 = "owner2@example.com";
const TELEGRAM = "TelegramBot (like TwitterBot)";
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const NAVIGATE = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "User-Agent": CHROME };
/** 1x1 PNG: a whole file, so the media cleaner takes it (9.5). */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

afterEach(() => {
  ArtifactDO.clock = () => Date.now();
});

type Card = { id: ArtifactId; stub: ArtifactStub; author: MemberRow };

/** A published card: its index.html in R2 at rev 1, and the edges and opt-in that a publish sends. */
async function card(
  opts: { author?: string; title?: string; links?: ArtifactId[]; reach?: Reach | null; html?: string } = {},
): Promise<Card> {
  const id = newArtifactId();
  const rev = newRevision(1);
  const title = opts.title ?? "Card";
  const html =
    opts.html ??
    `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>Boil water.</p></body></html>`;
  await env.BUCKET.put(assetKey(id, rev, ASSET_ENTRY), html);
  const stub = artifactStub(env.ARTIFACT, id);
  const r = await stub.create({
    id,
    title,
    author: opts.author ?? AUTHOR,
    rev,
    manifest: [{ path: ASSET_ENTRY, size: html.length, type: assetContentType(ASSET_ENTRY), sha256: "0".repeat(64) }],
    ...(opts.links !== undefined ? { links: opts.links } : {}),
    ...(opts.reach !== undefined ? { reach: opts.reach } : {}),
  });
  if (!r.ok) throw new Error(`card: ${r.error}`);
  return { id, stub, author: r.member };
}

const member = (email: string) => ({ kind: "member", email }) as const;

/** A link of `c` and its token. */
async function linkOf(c: Card, level: "view" | "data", person = "Alice", expiresAt: number | null = null, by = AUTHOR) {
  const r = await c.stub.createLink(member(by), { person, level, expiresAt });
  if (!r.ok) throw new Error(`link: ${r.error}`);
  return { id: r.link.id, token: await mintLinkToken(env.K_LINK, c.id, r.link.id) };
}

/** B (the recipe, with `reach`) and A (the shopping list) that links to it, both the author's; a link of A. */
async function pair(reach: Reach | null = "view", level: "view" | "data" = "data") {
  const b = await card({ title: "Pasta", reach });
  const a = await card({ title: "Shopping", links: [b.id] });
  const link = await linkOf(a, level);
  return { a, b, link, token: `${a.id}~${link.token}` };
}

type Env2 = { env: Env; keys: string[]; dos: string[]; full: Set<string> };

/** The real env with a recording LINK_RATE (keys in `full` are over the limit) and a recording ARTIFACT namespace. */
function harness(): Env2 {
  const keys: string[] = [];
  const dos: string[] = [];
  const full = new Set<string>();
  const real = env.ARTIFACT;
  const e: Env = {
    ...env,
    LINK_RATE: {
      limit: async ({ key }: RateLimitOptions) => {
        keys.push(key);
        return { success: !full.has(key) };
      },
    } as RateLimit,
    ARTIFACT: {
      idFromName: (name: string) => {
        dos.push(name);
        return real.idFromName(name);
      },
      get: (id: DurableObjectId) => real.get(id),
    } as unknown as Env["ARTIFACT"],
  };
  return { env: e, keys, dos, full };
}

type Got = { status: number; type: string | null; body: string; headers: Headers };

async function http(e: Env, path: string, init?: RequestInit): Promise<Got> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN.shell}${path}`, init), e, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, type: res.headers.get("Content-Type"), body, headers: res.headers };
}

/** One socket on /ws/<b> with `token`: the status, and the client end, accepted, with its messages queued. */
class Sock {
  readonly status: number;
  readonly protocol: string | null;
  readonly ws: WebSocket | null;
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: ((m: ServerMessage) => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(res: Response) {
    this.status = res.status;
    this.protocol = res.headers.get("Sec-WebSocket-Protocol");
    this.ws = res.webSocket;
    const ws = this.ws;
    if (ws === null) {
      this.closed = Promise.resolve({ code: 0, reason: "" });
      return;
    }
    ws.accept();
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data as string) as ServerMessage;
      const w = this.waiters.shift();
      if (w) w(m);
      else this.queue.push(m);
    });
    this.closed = new Promise((resolve) =>
      ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason })),
    );
  }

  next(ms = 3000): Promise<ServerMessage> {
    const m = this.queue.shift();
    if (m) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message")), ms);
      this.waiters.push((x) => {
        clearTimeout(timer);
        resolve(x);
      });
    });
  }

  send(m: unknown): void {
    this.ws?.send(JSON.stringify(m));
  }

  /** What a refused socket shows: status, subprotocol, the first message and the close. */
  async refusal(): Promise<unknown> {
    return { status: this.status, protocol: this.protocol, first: await this.next(), close: await this.closed };
  }

  close(): void {
    try {
      this.ws?.close(1000, "done");
    } catch {
      // already closed
    }
  }
}

async function socket(e: Env, b: ArtifactId, token: string): Promise<Sock> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${ORIGIN.shell}/ws/${b}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` },
    }),
    e,
    ctx,
  );
  return new Sock(res);
}

function upload(token: string, body: Uint8Array = PNG): RequestInit {
  return {
    method: "POST",
    body,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Length": String(body.byteLength),
      [FILE_NAME_HEADER]: encodeFileName("photo.png"),
    },
  };
}

const MD = { Accept: "text/markdown" };

/** The answer of each of the five routes to `token` on card `b` (a socket only shows its refusal). */
async function allRoutes(e: Env, b: ArtifactId, token: string): Promise<Record<string, unknown>> {
  const view = await http(e, `/${b}/${token}/`, { headers: MD });
  const md = await http(e, `/${b}/${token}/index.md`);
  const json = await http(e, `/${b}/${token}/data.json`);
  const files = await http(e, `/api/${b}/files`, upload(token));
  const ws = await (await socket(e, b, token)).refusal();
  const pick = (g: Got) => ({ status: g.status, type: g.type, body: g.body, vary: g.headers.get("Vary") });
  return { view: pick(view), md: pick(md), json: pick(json), files: pick(files), ws };
}

/**
 * What `allRoutes` gives for a follow with an owner root that is refused on the socket routes: an address takes a
 * link root only (item B2), so the three path routes answer it as the bad token `bad` (any bad token of card `b`),
 * and only /ws and /api ask A and refuse it as any refusal.
 */
async function ownerRootRefused(e: Env, b: ArtifactId): Promise<Record<string, unknown>> {
  const bad = await allRoutes(e, b, `${newArtifactId()}~Lnk0_-9z.${"A".repeat(22)}`);
  return { ...REFUSED, view: bad["view"], md: bad["md"], json: bad["json"] };
}

/** The one refusal of each route (4.11 item 7). */
const REFUSED = {
  view: { status: 404, type: "text/plain; charset=utf-8", body: "Not found.", vary: AGENT_VARY },
  md: { status: 404, type: "text/plain; charset=utf-8", body: "Not found.", vary: INDEX_MD_VARY },
  json: { status: 404, type: "application/json; charset=utf-8", body: '{"error":"not_found"}', vary: null },
  files: { status: 404, type: "application/json; charset=utf-8", body: '{"error":"not_found"}', vary: null },
  ws: {
    status: 101,
    protocol: "kartka.v1",
    first: { t: "bye", reason: "revoked" },
    close: { code: WS_CLOSE.bye, reason: "bye" },
  },
};

// ---------------------------------------------------------------------------------------------------------

describe("a follow that passes", () => {
  it("the text view: B at the lower level, the follow footer, B's own links through A", async () => {
    const c = await card({ title: "Sauce", reach: "view" });
    const b = await card({ title: "Pasta", reach: "view", links: [c.id] });
    const a = await card({ title: "Shopping", links: [b.id] });
    // B also links back to A: its URL is A's own, through the same token.
    await b.stub.commitVersion(member(AUTHOR), {
      baseVersion: 1,
      rev: newRevision(2),
      manifest: [{ path: ASSET_ENTRY, size: 1, type: assetContentType(ASSET_ENTRY), sha256: "0".repeat(64) }],
      links: [c.id, a.id],
    });
    await env.BUCKET.put(
      assetKey(b.id, newRevision(2), ASSET_ENTRY),
      "<!doctype html><title>Pasta</title><h1>Pasta</h1>",
    );
    const link = await linkOf(a, "data", "Alice");
    const token = `${a.id}~${link.token}`;
    const h = harness();
    const got = await http(h.env, `/${b.id}/${token}/`, { headers: MD });
    expect(got.status).toBe(200);
    for (const [k, v] of Object.entries(TEXT_VIEW)) expect(got.headers.get(k), k).toBe(v);
    expect(got.body).toContain("this link: view");
    expect(got.body).toContain("for Alice");
    expect(got.body).toContain(`- This view: <${ORIGIN.shell}/${b.id}/${token}/index.md>`);
    // MCP refuses a follow ref, so the footer offers none (9.10 step 4).
    expect(got.body).not.toContain("as ref to data_write");
    expect(got.body).toContain("A page opens only if it allows links and the page you came from links to it too.");
    expect(got.body).toContain(`- ${c.id}: <${ORIGIN.shell}/${c.id}/${token}/>`);
    expect(got.body).toContain(`- ${a.id}: ${ORIGIN.shell}/${a.id}/${link.token}/`);
    // The follow slot of A's link (decision 114), then A's DO, then B's: two DO requests.
    expect(h.keys).toEqual([`${a.id}:f:l:${link.id}`]);
    expect(h.dos).toEqual([a.id, b.id]);
    const md = await http(h.env, `/${b.id}/${token}/index.md?part=page`);
    expect(md.status).toBe(200);
    expect(md.body).toContain("# Pasta");
  });

  it("data.json, /ws and /api at the follow's level; the slot is A's", async () => {
    const { a, b, link, token } = await pair("data", "data");
    const h = harness();
    const json = await http(h.env, `/${b.id}/${token}/data.json`);
    expect(json.status).toBe(200);
    expect(JSON.parse(json.body)).toMatchObject({ id: b.id, level: "data" });
    const ws = await socket(h.env, b.id, token);
    expect([ws.status, ws.protocol]).toEqual([101, "kartka.v1"]);
    ws.send({ t: "hello" });
    const welcome = await ws.next();
    expect(welcome).toMatchObject({ t: "welcome", level: "data", person: "Alice" });
    // B mints its own content token on the follow socket, as on any socket: it opens B's frame, never A's.
    const { ct, rev } = welcome as { ct: string; rev: Revision };
    expect(await verifyContentToken(env.K_CONTENT, b.id, rev, ct)).not.toBeNull();
    expect(await verifyContentToken(env.K_CONTENT, a.id, rev, ct)).toBeNull();
    const frame = await exports.default.fetch(new Request(contentUrl(b.id, ct, rev, ASSET_ENTRY)));
    expect(frame.status).toBe(200);
    expect(await frame.text()).toContain("<h1>Pasta</h1>");
    ws.send({ t: "write", rid: 1, ops: [{ op: "set", path: "notes/a", data: { x: 1 } }] });
    expect(await ws.next()).toMatchObject({ t: "ack", rid: 1 });
    ws.close();
    const files = await http(h.env, `/api/${b.id}/files`, upload(token));
    expect(files.status).toBe(200);
    expect(JSON.parse(files.body)).toMatchObject({ url: expect.stringContaining(`/${b.id}/`) });
    // data.json and the socket take a follow slot of A's link; the upload takes none.
    expect(h.keys).toEqual([`${a.id}:f:l:${link.id}`, `${a.id}:f:l:${link.id}`]);
  });

  it("an owner root, on the socket only: owner on the member's own card; the reach level for an editor of A who is no member of B", async () => {
    const { a, b } = await pair("view");
    const own = (await mintOwnerToken(env.K_LINK, a.id, a.author.mid)).token;
    const h = harness();
    const welcome = async (token: string): Promise<unknown> => {
      const ws = await socket(h.env, b.id, token);
      ws.send({ t: "hello" });
      const got = await ws.next();
      ws.close();
      return got;
    };
    expect(await welcome(`${a.id}~${own}`)).toMatchObject({ t: "welcome", level: "owner" });
    expect(h.keys).toEqual([`${a.id}:f:m:${a.author.mid}`]);
    // An address takes a link root only (item B2): data.json answers it as a bad token, with no slot and no DO.
    const before = h.dos.length;
    const json = await http(h.env, `/${b.id}/${a.id}~${own}/data.json`);
    expect([json.status, json.body]).toEqual([404, '{"error":"not_found"}']);
    expect([h.keys.length, h.dos.length]).toEqual([1, before]);
    const added = await a.stub.addMember(member(AUTHOR), EDITOR);
    if (!added.ok) throw new Error(added.error);
    const editor = (await mintOwnerToken(env.K_LINK, a.id, added.member.mid)).token;
    expect(await welcome(`${a.id}~${editor}`)).toMatchObject({ t: "welcome", level: "view" });
  });

  it("a write through a view reach: the socket's write is forbidden and the upload is 403", async () => {
    const { b, token } = await pair("view", "data");
    const h = harness();
    const ws = await socket(h.env, b.id, token);
    ws.send({ t: "hello" });
    expect(await ws.next()).toMatchObject({ t: "welcome", level: "view" });
    ws.send({ t: "write", rid: 1, ops: [{ op: "set", path: "notes/a", data: { x: 1 } }] });
    expect(await ws.next()).toEqual({ t: "ack", rid: 1, error: "forbidden" });
    ws.close();
    const files = await http(h.env, `/api/${b.id}/files`, upload(token));
    expect([files.status, files.body]).toEqual([403, '{"error":"forbidden"}']);
  });

  it("through the Worker itself (exports.default.fetch), with the real LINK_RATE", async () => {
    const { b, token } = await pair("view");
    const res = await exports.default.fetch(new Request(`${ORIGIN.shell}/${b.id}/${token}/data.json`));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: b.id, level: "view" });
  });
});

describe("every refusal is the same answer on its route (4.11 item 7)", () => {
  it("the edge missing, the reach missing, a revoked or expired root, a trashed A or B, the wrong owner", async () => {
    const answers: [string, Record<string, unknown>][] = [];
    const h = harness();
    const check = async (why: string, b: ArtifactId, token: string) =>
      answers.push([why, await allRoutes(h.env, b, token)]);

    {
      const b = await card({ reach: "view" });
      const a = await card({ links: [] });
      await check("the edge missing", b.id, `${a.id}~${(await linkOf(a, "data")).token}`);
    }
    {
      const { b, token } = await pair(null);
      await check("the reach missing", b.id, token);
    }
    {
      const { a, b, link, token } = await pair("data");
      await a.stub.revokeLink(member(AUTHOR), link.id as LinkId);
      await check("a revoked root", b.id, token);
    }
    {
      const b = await card({ reach: "data" });
      const a = await card({ links: [b.id] });
      const link = await linkOf(a, "data", "Exp", Date.now() + 60_000);
      ArtifactDO.clock = () => Date.now() + 120_000;
      await check("an expired root", b.id, `${a.id}~${link.token}`);
      ArtifactDO.clock = () => Date.now();
    }
    {
      const { a, b, token } = await pair("data");
      await a.stub.trash(member(AUTHOR));
      await check("a trashed A", b.id, token);
    }
    {
      const { b, token } = await pair("data");
      await b.stub.trash(member(AUTHOR));
      await check("a trashed B", b.id, token);
    }
    {
      // B is another owner's: the edge's voucher is no member of B. A link root, and an owner root whose member is no
      // member of B either.
      const b = await card({ author: OWNER2, reach: "data" });
      const a = await card({ links: [b.id] });
      await check("the voucher no member of B", b.id, `${a.id}~${(await linkOf(a, "data")).token}`);
      const own = (await mintOwnerToken(env.K_LINK, a.id, a.author.mid)).token;
      expect(await allRoutes(h.env, b.id, `${a.id}~${own}`), "an owner root, no member of B").toEqual(
        await ownerRootRefused(h.env, b.id),
      );
    }
    for (const [why, got] of answers) expect(got, why).toEqual(REFUSED);
  });

  it("A refuses (a revoked or expired root, a trashed A): only A's DO is reached, never B's", async () => {
    const cases: [string, () => Promise<{ a: Card; b: Card; token: string }>][] = [
      [
        "a revoked root",
        async () => {
          const p = await pair("data");
          await p.a.stub.revokeLink(member(AUTHOR), p.link.id as LinkId);
          return p;
        },
      ],
      [
        "an expired root",
        async () => {
          const b = await card({ reach: "data" });
          const a = await card({ links: [b.id] });
          const link = await linkOf(a, "data", "Exp", Date.now() + 60_000);
          ArtifactDO.clock = () => Date.now() + 120_000;
          return { a, b, token: `${a.id}~${link.token}` };
        },
      ],
      [
        "a trashed A",
        async () => {
          const p = await pair("data");
          await p.a.stub.trash(member(AUTHOR));
          return p;
        },
      ],
    ];
    for (const [why, make] of cases) {
      const { a, b, token } = await make();
      const h = harness();
      expect(await allRoutes(h.env, b.id, token), why).toEqual(REFUSED);
      expect(new Set(h.dos), why).toEqual(new Set([a.id]));
      ArtifactDO.clock = () => Date.now();
    }
  });

  it("the invariant: a card from before the deploy (no links) or a B without reach opens nothing, for a link and an owner root", async () => {
    const h = harness();
    const open = await card({ reach: "data" });
    const old = await card();
    const closed = await card({ reach: null });
    const toClosed = await card({ links: [closed.id] });
    for (const [why, a, b] of [
      ["no links key", old, open],
      ["no reach", toClosed, closed],
    ] as const) {
      const link = (await linkOf(a, "data")).token;
      const own = (await mintOwnerToken(env.K_LINK, a.id, a.author.mid)).token;
      expect(await allRoutes(h.env, b.id, `${a.id}~${link}`), `${why}, link`).toEqual(REFUSED);
      expect(await allRoutes(h.env, b.id, `${a.id}~${own}`), `${why}, owner`).toEqual(
        await ownerRootRefused(h.env, b.id),
      );
    }
  });

  it("an edge that an editor added stays the editor's: the author's later commit does not vouch for it (4.11 item 13)", async () => {
    // The author's private card P opted in for the author's own lists. Q is another such card. An editor of A is no
    // member of P or Q.
    const p = await card({ title: "Private", reach: "view" });
    const q = await card({ title: "Recipe", reach: "view" });
    const a = await card({ title: "Shopping" });
    const added = await a.stub.addMember(member(AUTHOR), EDITOR);
    if (!added.ok) throw new Error(added.error);
    const manifest = [{ path: ASSET_ENTRY, size: 1, type: assetContentType(ASSET_ENTRY), sha256: "0".repeat(64) }];
    const commit = async (by: string, version: number, links: ArtifactId[]) => {
      const r = await a.stub.commitVersion(member(by), {
        baseVersion: version,
        rev: newRevision(version + 1),
        manifest,
        links,
      });
      if (!r.ok) throw new Error(r.error);
      return r.vouched;
    };
    // The editor plants P (in any file: every text file is scanned) and makes a link of A for themselves.
    expect(await commit(EDITOR, 1, [p.id])).toEqual([p.id]);
    const link = await linkOf(a, "data", "Eve", null, EDITOR);
    const token = `${a.id}~${link.token}`;
    const h = harness();
    expect(await allRoutes(h.env, p.id, token), "the editor's own edge").toEqual(REFUSED);
    // The author's unrelated commit keeps P, and adds Q: P keeps the editor as its voucher, Q gets the author.
    expect(await commit(AUTHOR, 2, [p.id, q.id])).toEqual([q.id]);
    expect(await allRoutes(h.env, p.id, token), "after the author's commit").toEqual(REFUSED);
    // The positive control: the edge that the author added in the same commit opens, at the reach level.
    const json = await http(h.env, `/${q.id}/${token}/data.json`);
    expect([json.status, JSON.parse(json.body).level]).toEqual([200, "view"]);
    // The author drops P, then adds it again: now the author vouches for it, and it opens. The drop sent P a cut,
    // which refuses follows from A for FOLLOW_CUT_MS (4.11 item 9).
    expect(await commit(AUTHOR, 3, [q.id])).toEqual([q.id]);
    expect(await commit(AUTHOR, 4, [q.id, p.id])).toEqual([q.id, p.id]);
    await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(a.id)), async (i: ArtifactDO) => {
      await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
    });
    expect(await http(h.env, `/${p.id}/${token}/data.json`), "within the cut").toMatchObject({ status: 404 });
    ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS + 1;
    const again = await http(h.env, `/${p.id}/${token}/data.json`);
    expect([again.status, JSON.parse(again.body).level]).toEqual([200, "view"]);
  });

  it("a missing edge costs one DO request (A's), and B's DO is never reached", async () => {
    const b = await card({ reach: "view" });
    const a = await card({ links: [] });
    const token = `${a.id}~${(await linkOf(a, "data")).token}`;
    const h = harness();
    await allRoutes(h.env, b.id, token);
    expect(new Set(h.dos)).toEqual(new Set([a.id]));
  });
});

describe("bad follow tokens answer as bad tokens, before any slot or DO", () => {
  it("a bad MAC, a MAC made for B, A = B, a nested token, an expired owner root, %7E", async () => {
    const { a, b, link } = await pair("data");
    const forB = await mintLinkToken(env.K_LINK, b.id, link.id as LinkId);
    const expired = (await mintOwnerToken(env.K_LINK, a.id, a.author.mid, nowSec() - 13 * 3600)).token;
    const h = harness();
    // The socket's end (decision 119): a follow-shaped token hears `bye revoked` and 4000 from the Worker, an owner
    // root whose MAC holds and whose exp passed `bye expired`; a token of no path shape (nested) keeps 401.
    for (const [token, end] of [
      [`${a.id}~${link.id}.${"A".repeat(22)}`, "revoked"],
      [`${a.id}~${forB}`, "revoked"],
      [`${b.id}~${link.token}`, "revoked"],
      [`${newArtifactId()}~${a.id}~${link.token}`, 401],
      [`${a.id}~${expired}`, "expired"],
    ] as const) {
      expect((await http(h.env, `/${b.id}/${token}/index.md`)).body, token).toBe("Not found.");
      const json = await http(h.env, `/${b.id}/${token}/data.json`);
      // The bytes of a dead link (decision 119): a bad token tells nothing more.
      expect([json.status, json.body], token).toEqual([404, '{"error":"not_found"}']);
      const ws = await socket(h.env, b.id, token);
      if (end === 401) expect(ws.status, token).toBe(401);
      else {
        expect([ws.status, ws.protocol], token).toEqual([101, "kartka.v1"]);
        expect(await ws.next(), token).toEqual({ t: "bye", reason: end });
        expect((await ws.closed).code, token).toBe(4000);
      }
      expect((await http(h.env, `/api/${b.id}/files`, upload(token))).status, token).toBe(401);
      // The negotiated URL: the shell with the agents line, as for any bad token, an owner root's shape too (item B3:
      // no 302).
      const view = await http(h.env, `/${b.id}/${token}/`, { headers: MD });
      expect([view.status, view.type?.startsWith("text/html")], token).toEqual([200, true]);
    }
    // `%7E` is not decoded: no token, no shell page.
    expect((await http(h.env, `/${b.id}/${a.id}%7E${link.token}/`, { headers: NAVIGATE })).status).toBe(404);
    expect(h.keys).toEqual([]);
    expect(h.dos).toEqual([]);
  });
});

describe("the rate limit of A's link", () => {
  it("over the limit: 429 on the text view, index.md, data.json and /ws, before any DO; /api takes no slot", async () => {
    const { a, b, link, token } = await pair("data");
    const h = harness();
    h.full.add(`${a.id}:f:l:${link.id}`);
    const view = await http(h.env, `/${b.id}/${token}/`, { headers: MD });
    expect([view.status, view.body, view.headers.get("Retry-After")]).toEqual([
      429,
      "Too many requests for this link. Try again in a minute.",
      "60",
    ]);
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(429);
    const json = await http(h.env, `/${b.id}/${token}/data.json`);
    expect([json.status, json.body, json.headers.get("Retry-After")]).toEqual([429, '{"error":"rate_limited"}', "60"]);
    const ws = await socket(h.env, b.id, token);
    expect(ws.status).toBe(429);
    expect(h.dos).toEqual([]);
    expect(h.keys).toEqual(Array(4).fill(`${a.id}:f:l:${link.id}`));
    expect((await http(h.env, `/api/${b.id}/files`, upload(token))).status).toBe(200);
    expect(h.keys).toHaveLength(4);
  });

  it("each kind takes its own key (decision 114): the link's reads, the follows through it, its preview title", async () => {
    const { a, b, link, token } = await pair("view");
    const own = (await mintOwnerToken(env.K_LINK, a.id, a.author.mid)).token;
    const h = harness();
    const bot = { headers: { "User-Agent": TELEGRAM } };
    await http(h.env, `/${a.id}/${link.token}/data.json`);
    await http(h.env, `/${a.id}/${link.token}/index.md`);
    await http(h.env, `/${a.id}/${link.token}/`, bot);
    await http(h.env, `/${b.id}/${token}/data.json`);
    await http(h.env, `/${b.id}/${token}/index.md`);
    // A preview title through A is a follow: it takes the follow key, not A's preview key.
    await http(h.env, `/${b.id}/${token}/`, bot);
    (await socket(h.env, b.id, token)).close();
    // An owner token in an address, alone or as a follow's root, is a bad token (item B2): no key, no DO request.
    expect((await http(h.env, `/${a.id}/${own}/data.json`)).status).toBe(404);
    expect((await http(h.env, `/${a.id}/${own}/`, bot)).status).toBe(200);
    expect((await http(h.env, `/${b.id}/${a.id}~${own}/data.json`)).status).toBe(404);
    // On the socket, a follow with an owner root takes the follow key of its member.
    (await socket(h.env, b.id, `${a.id}~${own}`)).close();
    const [read, follow, preview] = [`${a.id}:l:${link.id}`, `${a.id}:f:l:${link.id}`, `${a.id}:p:l:${link.id}`];
    const m = a.author.mid;
    expect(h.keys).toEqual([read, read, preview, follow, follow, follow, follow, `${a.id}:f:m:${m}`]);
    expect(new Set(h.keys).size).toBe(4);
  });

  it("a full key refuses only its own kind: reads over, follows and the title pass; follows over, the reads and the title pass", async () => {
    const { a, b, link, token } = await pair("view");
    const h = harness();
    const bot = { headers: { "User-Agent": TELEGRAM } };
    h.full.add(`${a.id}:l:${link.id}`);
    expect((await http(h.env, `/${a.id}/${link.token}/data.json`)).status).toBe(429);
    expect((await http(h.env, `/${b.id}/${token}/data.json`)).status).toBe(200);
    expect((await http(h.env, `/${a.id}/${link.token}/`, bot)).body).toContain("<title>Shopping</title>");
    h.full.clear();
    h.full.add(`${a.id}:f:l:${link.id}`);
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(429);
    expect((await http(h.env, `/${a.id}/${link.token}/index.md`)).status).toBe(200);
    expect((await http(h.env, `/${a.id}/${link.token}/`, bot)).body).toContain("<title>Shopping</title>");
    h.full.clear();
    h.full.add(`${a.id}:p:l:${link.id}`);
    h.dos.length = 0;
    const plain = await http(h.env, `/${a.id}/${link.token}/`, bot);
    expect([plain.status, plain.body.includes("<title>kartka</title>")]).toEqual([200, true]);
    expect(h.dos).toEqual([]);
    expect((await http(h.env, `/${a.id}/${link.token}/data.json`)).status).toBe(200);
    expect((await http(h.env, `/${b.id}/${token}/data.json`)).status).toBe(200);
  });
});

describe("the strict count of A's link (9.10 step 10): three budgets (decision 114)", () => {
  it("past 60 reads of a link in 60 s its reads get 429, but the follows through it and its preview title still pass", async () => {
    const t0 = Date.UTC(2026, 11, 23, 12);
    ArtifactDO.clock = () => t0;
    const { a, b, link, token } = await pair("data", "data");
    const h = harness();
    const bot = { headers: { "User-Agent": TELEGRAM } };
    // The binding lets everything through (it counts per machine): only the DO's strict count limits here.
    for (let i = 0; i < LINK_RATE_LIMIT; i++)
      expect((await http(h.env, `/${a.id}/${link.token}/data.json`)).status, `read ${i}`).toBe(200);
    const json = await http(h.env, `/${a.id}/${link.token}/data.json`);
    expect([json.status, json.body, json.headers.get("Retry-After")]).toEqual([429, '{"error":"rate_limited"}', "60"]);
    expect((await http(h.env, `/${a.id}/${link.token}/index.md`)).status).toBe(429);
    // Follows through the same link have their own count.
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(200);
    expect((await http(h.env, `/${b.id}/${token}/data.json`)).status).toBe(200);
    const ws = await socket(h.env, b.id, token);
    expect(ws.status).toBe(101);
    ws.close();
    // The link's preview title, and B's title through A.
    const title = await http(h.env, `/${a.id}/${link.token}/`, bot);
    expect([title.status, title.body.includes("<title>Shopping</title>")]).toEqual([200, true]);
    expect((await http(h.env, `/${b.id}/${token}/`, bot)).body).toContain("<title>Pasta</title>");
  });

  it("follows alone stop at 60: past them 429 on every counted route, for any B; the link's reads and title pass; uploads count none", async () => {
    const t0 = Date.UTC(2026, 11, 23, 12);
    ArtifactDO.clock = () => t0;
    const { a, b, link, token } = await pair("data", "data");
    const other = await card({ title: "Not linked", reach: "view" });
    const h = harness();
    const bot = { headers: { "User-Agent": TELEGRAM } };
    for (let i = 0; i < LINK_RATE_LIMIT - 1; i++)
      expect((await http(h.env, `/${b.id}/${token}/data.json`)).status, `follow ${i}`).toBe(200);
    // The 60th follow is a text view: the same count.
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(200);
    const json = await http(h.env, `/${b.id}/${token}/data.json`);
    expect([json.status, json.body, json.headers.get("Retry-After")]).toEqual([429, '{"error":"rate_limited"}', "60"]);
    const md = await http(h.env, `/${b.id}/${token}/index.md`);
    expect([md.status, md.body, md.headers.get("Retry-After")]).toEqual([
      429,
      "Too many requests for this link. Try again in a minute.",
      "60",
    ]);
    expect((await http(h.env, `/${b.id}/${token}/`, { headers: MD })).status).toBe(429);
    const ws = await socket(h.env, b.id, token);
    expect([ws.status, ws.ws]).toEqual([429, null]);
    // The answer past the limit does not depend on B: a card that A does not link to gets the same 429.
    expect((await http(h.env, `/${other.id}/${token}/index.md`)).status).toBe(429);
    // B's DO is never asked past the limit.
    h.dos.length = 0;
    expect((await http(h.env, `/${b.id}/${token}/data.json`)).status).toBe(429);
    expect(h.dos).toEqual([a.id]);
    // B's title through A is a follow too: the plain shell.
    const followTitle = await http(h.env, `/${b.id}/${token}/`, bot);
    expect([followTitle.status, followTitle.body.includes("<title>Pasta</title>")]).toEqual([200, false]);
    // The link's own reads and its own preview title have their own counts.
    expect((await http(h.env, `/${a.id}/${link.token}/data.json`)).status).toBe(200);
    expect((await http(h.env, `/${a.id}/${link.token}/index.md`)).status).toBe(200);
    expect((await http(h.env, `/${a.id}/${link.token}/`, bot)).body).toContain("<title>Shopping</title>");
    // An upload takes no slot and no call of the count.
    expect((await http(h.env, `/api/${b.id}/files`, upload(token))).status).toBe(200);
    // Another link of A has its own count.
    const second = await linkOf(a, "view", "Bob");
    expect((await http(h.env, `/${b.id}/${a.id}~${second.token}/index.md`)).status).toBe(200);
    // A rolling window: a minute later the link follows again.
    ArtifactDO.clock = () => t0 + 60_001;
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(200);
  });

  it("previews alone stop at 60: past them the bot gets the plain shell; the link's reads and follows pass", async () => {
    const t0 = Date.UTC(2026, 11, 23, 12);
    ArtifactDO.clock = () => t0;
    const { a, b, link, token } = await pair("view", "data");
    const h = harness();
    const bot = { headers: { "User-Agent": TELEGRAM } };
    const share = `/${a.id}/${link.token}/`;
    for (let i = 0; i < LINK_RATE_LIMIT; i++)
      expect((await http(h.env, share, bot)).body, `preview ${i}`).toContain("<title>Shopping</title>");
    const plain = await http(h.env, share, bot);
    expect(plain.status).toBe(200);
    expect(plain.body).toContain("<title>kartka</title>");
    expect(plain.body).not.toContain("Shopping");
    // HEAD takes no slot: still the title headers.
    expect((await http(h.env, share, { method: "HEAD", headers: bot.headers })).status).toBe(200);
    // The reads (part=page too) and the follows of the same link pass.
    expect((await http(h.env, `${share}data.json`)).status).toBe(200);
    expect((await http(h.env, `${share}index.md?part=page`)).status).toBe(200);
    expect((await http(h.env, `${share}`, { headers: MD })).status).toBe(200);
    expect((await http(h.env, `/${b.id}/${token}/index.md`)).status).toBe(200);
    expect((await http(h.env, `/${b.id}/${token}/`, bot)).body).toContain("<title>Pasta</title>");
    // A minute later the title comes again.
    ArtifactDO.clock = () => t0 + 60_001;
    expect((await http(h.env, share, bot)).body).toContain("<title>Shopping</title>");
  });
});

describe("the MCP tools that end follows: kartka_trash and member (7.1, 4.11 item 9)", () => {
  const mcp = async (email: string): Promise<McpClient> =>
    new McpClient(await signAccess(email), { transport: viaHandler(realDeps()) });
  const page = (body: string, head = ""): string =>
    `<!doctype html><html><head><title>Card</title><meta name="description" content="A test card.">${head}</head><body>${body}</body></html>`;

  it("a publish with links makes the share link; kartka_trash cuts its follows on B, restore opens them again", async () => {
    const c = await mcp(AUTHOR);
    const b = (
      await c.ok("kartka_publish", {
        title: "Pasta",
        files: [{ path: "index.html", text: page("<p>Boil.</p>", '<meta name="kartka-reach" content="view">') }],
      })
    )["id"] as ArtifactId;
    const list = await c.ok("kartka_publish", {
      title: "Shopping",
      files: [{ path: "index.html", text: page(`<a href="kartka:${b}">Pasta</a>`) }],
      links: [{ person: "Alice", level: "data" }],
    });
    const a = list["id"] as ArtifactId;
    const url = (list["links"] as { url: string }[])[0]?.url ?? "";
    const root = url.split("/").at(-2) ?? "";
    const token = `${a}~${root}`;
    const h = harness();
    expect((await http(h.env, `/${b}/${token}/index.md`)).status).toBe(200);
    const s = await socket(h.env, b, token);
    s.send({ t: "hello" });
    expect(await s.next()).toMatchObject({ t: "welcome", level: "view", person: "Alice" });
    expect(await c.ok("kartka_trash", { ref: a })).toMatchObject({ id: a });
    // A's fan-out (waitUntil) reaches B: the follow socket gets `bye revoked`, and every route through A is refused.
    expect(await s.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await s.closed).code).toBe(WS_CLOSE.bye);
    expect((await http(h.env, `/${b}/${token}/index.md`)).status).toBe(404);
    await c.ok("kartka_trash", { ref: a, restore: true });
    // A restore needs no fan-out: the live checks pass again once B's cut entry (FOLLOW_CUT_MS) has gone.
    const now = Date.now();
    ArtifactDO.clock = () => now + FOLLOW_CUT_MS + 1;
    expect((await http(h.env, `/${b}/${token}/index.md`)).status).toBe(200);
  });

  it("member with remove: true cuts the removed member's follows on B; a link's follow stays", async () => {
    const c = await mcp(AUTHOR);
    const b = (
      await c.ok("kartka_publish", {
        title: "Soup",
        files: [{ path: "index.html", text: page("<p>Cut.</p>", '<meta name="kartka-reach" content="view">') }],
      })
    )["id"] as ArtifactId;
    const list = await c.ok("kartka_publish", {
      title: "Shared list",
      files: [{ path: "index.html", text: page(`<a href="kartka:${b}">Soup</a>`) }],
      links: [{ person: "Alice", level: "view" }],
    });
    const a = list["id"] as ArtifactId;
    const root = ((list["links"] as { url: string }[])[0]?.url ?? "").split("/").at(-2) ?? "";
    await c.ok("member", { ref: a, email: EDITOR });
    const ed = await artifactStub(env.ARTIFACT, a).getMemberByEmail(EDITOR);
    if (ed === null) throw new Error("no editor");
    const own = (await mintOwnerToken(env.K_LINK, a, ed.mid)).token;
    const h = harness();
    const viaEditor = await socket(h.env, b, `${a}~${own}`);
    viaEditor.send({ t: "hello" });
    // The editor is no member of B: the reach level, through the author who added the edge.
    expect(await viaEditor.next()).toMatchObject({ t: "welcome", level: "view" });
    const viaLink = await socket(h.env, b, `${a}~${root}`);
    viaLink.send({ t: "hello" });
    expect(await viaLink.next()).toMatchObject({ t: "welcome", person: "Alice" });
    expect(await c.ok("member", { ref: a, email: EDITOR, remove: true })).toMatchObject({ removed: true });
    expect(await viaEditor.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await viaEditor.closed).code).toBe(WS_CLOSE.bye);
    expect((await http(h.env, `/${b}/${a}~${own}/index.md`)).status).toBe(404);
    // The link's follow is not the member's: it stays open and still reads.
    viaLink.send({ t: "sub", rid: 1, collection: "notes" });
    expect(await viaLink.next()).toMatchObject({ t: "docs", rid: 1, collection: "notes" });
    expect((await http(h.env, `/${b}/${a}~${root}/index.md`)).status).toBe(200);
    viaLink.close();
  });
});

describe("a media upload asks A again after the body (4.11 item 7)", () => {
  /** A media upload whose body comes in two parts: `between` runs after the head was read, before the rest. */
  function slowUpload(token: string, between: () => Promise<void>): RequestInit {
    let part = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          part++;
          if (part === 1) return c.enqueue(PNG.slice(0, 64));
          await between();
          c.enqueue(PNG.slice(64));
          c.close();
        },
      },
      { highWaterMark: 0 },
    );
    return {
      method: "POST",
      body,
      duplex: "half",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Length": String(PNG.byteLength),
        [FILE_NAME_HEADER]: encodeFileName("photo.png"),
      },
    } as RequestInit;
  }

  it("A vouches twice; a revoke during the body refuses the record, also after B's cut entry is gone", async () => {
    const { a, b, link, token } = await pair("data", "data");
    const h = harness();
    // The control: the same slow upload, nothing changes on A.
    const ok = await http(
      h.env,
      `/api/${b.id}/files`,
      slowUpload(token, async () => {}),
    );
    expect(ok.status).toBe(200);
    expect(h.dos.filter((d) => d === a.id)).toHaveLength(2);
    // The link is revoked while the body comes in, and B's cut entry from the fan-out has expired by the record.
    const refused = await http(
      h.env,
      `/api/${b.id}/files`,
      slowUpload(token, async () => {
        await a.stub.revokeLink(member(AUTHOR), link.id as LinkId);
        await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(a.id)), async (i: ArtifactDO) => {
          await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
        });
        ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS + 1;
      }),
    );
    expect([refused.status, refused.body]).toEqual([404, '{"error":"not_found"}']);
    const files = await b.stub.listFiles(member(AUTHOR), { limit: LIST_FILES_LIMIT_MAX });
    expect(files.ok && files.files).toHaveLength(1);
  });
});

describe("the shell page and preview bots", () => {
  it("the shell page: the generic agents line and no token URL, with no HMAC and no DO (decision 118)", async () => {
    const { b, token } = await pair("view");
    const h = harness();
    const got = await http(h.env, `/${b.id}/${token}/`, { headers: NAVIGATE });
    expect(got.status).toBe(200);
    expect(got.body).toContain(
      "For agents: add index.md to this address for a text view, or data.json for the data as JSON",
    );
    expect(got.body).not.toContain(token);
    expect(h.dos).toEqual([]);
    expect(h.keys).toEqual([]);
  });

  it("a preview bot gets B's title through A; a refusal gets the plain shell; HEAD checks only the MAC", async () => {
    const { a, b, link, token } = await pair("view");
    const h = harness();
    const got = await http(h.env, `/${b.id}/${token}/`, { headers: { "User-Agent": TELEGRAM } });
    expect(got.body).toContain("<title>Pasta</title>");
    // A preview through A is a follow: the follow slot of A's link (decision 114).
    expect(h.keys).toEqual([`${a.id}:f:l:${link.id}`]);
    expect(h.dos).toEqual([a.id, b.id]);
    const head = await http(h.env, `/${b.id}/${token}/`, { method: "HEAD", headers: { "User-Agent": TELEGRAM } });
    expect([head.status, head.body, head.headers.get("ETag")]).toEqual([200, "", null]);
    expect(h.keys).toHaveLength(1);
    expect(h.dos).toHaveLength(2);
    await a.stub.revokeLink(member(AUTHOR), link.id as LinkId);
    const refused = await http(h.env, `/${b.id}/${token}/`, { headers: { "User-Agent": TELEGRAM } });
    expect(refused.status).toBe(200);
    expect(refused.body).not.toContain("<title>Pasta</title>");
  });
});

describe("other places that see a follow token", () => {
  it("a content path and /up refuse it as a bad path", async () => {
    const { b, token } = await pair("view");
    const content = await exports.default.fetch(
      new Request(`${ORIGIN.content}/${b.id}/${token}/${newRevision(1)}/index.html`),
    );
    expect(content.status).toBe(404);
    await content.arrayBuffer();
    const up = await exports.default.fetch(new Request(`${ORIGIN.shell}/up/${token}`, { method: "PUT", body: PNG }));
    expect(up.status).toBe(404);
    await up.arrayBuffer();
  });

  it("a non-ASCII person reaches B through the claims header as ASCII", async () => {
    const { a, b } = await pair("view");
    const r = await a.stub.createLink(member(AUTHOR), { person: "Оля", level: "data", expiresAt: null });
    if (!r.ok) throw new Error(r.error);
    const token = `${a.id}~${await mintLinkToken(env.K_LINK, a.id, r.link.id)}`;
    const ws = await socket(harness().env, b.id, token);
    ws.send({ t: "hello" });
    expect(await ws.next()).toMatchObject({ t: "welcome", person: "Оля", level: "view" });
    ws.close();
  });
});
