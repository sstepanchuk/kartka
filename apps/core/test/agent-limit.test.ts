// agent/limit.ts (ARCHITECTURE 9.10 step 10; MODULES 13.2) and its use on data.json (MODULES 13.3).
// - Unit: the shell router with a fake LINK_RATE and a fake ARTIFACT namespace, so every answer is exact; the
//   RollingLimit window.
// - Integration: the real binding from wrangler.jsonc (made from the template) through `exports.default.fetch`, and
//   the strict count in the real ArtifactDO.
// The local binding counts in wall-clock windows, so the integration tests start well inside one window.
import { newArtifactId, newLinkId, newMemberId, newRevision, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { createExecutionContext, evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S, RollingLimit, rateKey, takeSlot } from "../src/agent/limit.ts";
import { artifactStub, type ArtifactRPC } from "../src/contracts.ts";
import { ArtifactDO } from "../src/do/artifact.ts";
import { ORIGIN } from "../src/hosts.ts";
import { handleShellHost } from "../src/shell/router.ts";
import { mintLinkToken, mintOwnerToken, mintViewToken } from "../src/tokens.ts";

const ID = "lim000000001" as ArtifactId;
const LINK = "Lm1_x-Z9" as LinkId;

type Limit = (o: RateLimitOptions) => Promise<RateLimitOutcome>;

/** The real env with a fake LINK_RATE and, when given, a fake ARTIFACT namespace. */
function fakeEnv(limit: Limit, dataJson?: ArtifactRPC["dataJson"]): Env {
  const out: Env = { ...env, LINK_RATE: { limit } as RateLimit };
  // Boundary: a test double standing in for the DO namespace binding.
  if (dataJson) out.ARTIFACT = { idFromName: (name: string) => ({ name }), get: () => ({ dataJson }) } as unknown as Env["ARTIFACT"];
  return out;
}

function dataJsonAt(e: Env, token: string, init?: RequestInit): Promise<Response> {
  return handleShellHost(new Request(`${ORIGIN.shell}/${ID}/${token}/data.json`, init), e, createExecutionContext());
}

/** Waits when the current 60-second window ends within 5 s, so a run of requests stays in one window. */
async function freshWindow(): Promise<void> {
  const left = LINK_RATE_PERIOD_S * 1000 - (Date.now() % (LINK_RATE_PERIOD_S * 1000));
  if (left < 5000) await new Promise((r) => setTimeout(r, left + 200));
}

describe("rateKey and takeSlot", () => {
  it("keys a link by its id and an owner token by its member, under the artifact id", () => {
    const mid = newMemberId();
    expect(rateKey(ID, { kind: "link", linkId: LINK })).toBe(`${ID}:l:${LINK}`);
    expect(rateKey(ID, { kind: "owner", mid, exp: 1 })).toBe(`${ID}:m:${mid}`);
    expect([LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S]).toEqual([60, 60, 60]);
  });

  it("passes only the key; true when allowed, false when refused, true when the binding fails", async () => {
    const claims = { kind: "link", linkId: LINK } as const;
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    expect(await takeSlot(fakeEnv(limit), ID, claims)).toBe(true);
    expect(limit).toHaveBeenCalledWith({ key: `${ID}:l:${LINK}` });
    expect(await takeSlot(fakeEnv(async () => ({ success: false })), ID, claims)).toBe(false);
    expect(await takeSlot(fakeEnv(() => Promise.reject(new Error("down"))), ID, claims)).toBe(true);
    expect(
      await takeSlot(
        fakeEnv(() => {
          throw new Error("sync");
        }),
        ID,
        claims,
      ),
    ).toBe(true);
  });

  // freshWindow may wait 5 s, more than the default test timeout.
  it("the binding from the template allows LINK_RATE_LIMIT requests per key and refuses the next", { timeout: 20_000 }, async () => {
    await freshWindow();
    const claims = { kind: "link", linkId: newLinkId() } as const;
    const got: boolean[] = [];
    for (let i = 0; i <= LINK_RATE_LIMIT; i++) got.push(await takeSlot(env, ID, claims));
    expect(got.slice(0, LINK_RATE_LIMIT).every((x) => x)).toBe(true);
    expect(got[LINK_RATE_LIMIT]).toBe(false);
    // Another link of the same artifact has its own slots.
    expect(await takeSlot(env, ID, { kind: "link", linkId: newLinkId() })).toBe(true);
  });
});

describe("data.json over the limit (unit)", () => {
  it("429 JSON with Retry-After and no-store, before any DO; HEAD has no body", async () => {
    const dataJson = vi.fn();
    const limit = vi.fn<Limit>(async () => ({ success: false }));
    const e = fakeEnv(limit, dataJson);
    const token = await mintLinkToken(env.K_LINK, ID, LINK);
    const res = await dataJsonAt(e, token);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe(String(RETRY_AFTER_S));
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.json()).toEqual({ error: "rate_limited" });
    const head = await dataJsonAt(e, token, { method: "HEAD" });
    expect(head.status).toBe(429);
    expect(head.headers.get("Retry-After")).toBe(String(RETRY_AFTER_S));
    expect(await head.text()).toBe("");
    // Each GET or HEAD takes one slot, one with a bad query too.
    const bad = await handleShellHost(new Request(`${ORIGIN.shell}/${ID}/${token}/data.json?since=-1`), e, createExecutionContext());
    expect(bad.status).toBe(429);
    expect(limit).toHaveBeenCalledTimes(3);
    expect(dataJson).not.toHaveBeenCalled();
  });

  it("takes the slot after the HMAC: a bad token, a wrong artifact and a view session take none", async () => {
    const limit = vi.fn<Limit>(async () => ({ success: false }));
    const e = fakeEnv(limit, vi.fn());
    const view = (await mintViewToken(env.K_VIEW, ID, { kind: "link", linkId: LINK })).token;
    const other = await mintLinkToken(env.K_LINK, newArtifactId(), LINK);
    for (const token of [`${LINK}.AAAAAAAAAAAAAAAAAAAAAA`, other, view]) {
      expect((await dataJsonAt(e, token)).status, token).toBe(404);
    }
    expect(limit).not.toHaveBeenCalled();
  });

  it("an owner token takes the slot of its member; a binding error lets the request through", async () => {
    const mid = newMemberId();
    const body = { id: ID, title: "T", version: 1, level: "owner", seq: 0, docs: [] };
    const dataJson = vi.fn(async () => ({ ok: true as const, body }));
    const limit = vi.fn<Limit>(() => Promise.reject(new Error("down")));
    const e = fakeEnv(limit, dataJson as unknown as ArtifactRPC["dataJson"]);
    const owner = (await mintOwnerToken(env.K_LINK, ID, mid)).token;
    const res = await dataJsonAt(e, owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect(limit).toHaveBeenCalledWith({ key: `${ID}:m:${mid}` });
    expect(dataJson).toHaveBeenCalledTimes(1);
  });
});

describe("data.json over the limit (real binding and DO)", () => {
  it("the 61st request of a link in one window is 429 and reaches no DO; another link still passes", { timeout: 20_000 }, async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const created = await stub.create({
      id,
      title: "Limit",
      author: "author@example.com",
      rev: newRevision(1),
      manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
    });
    if (!created.ok) throw new Error(created.error);
    const member = { kind: "member", email: "author@example.com" } as const;
    const a = await stub.createLink(member, { person: "Alice", level: "view", expiresAt: null });
    const b = await stub.createLink(member, { person: "Bob", level: "view", expiresAt: null });
    if (!a.ok || !b.ok) throw new Error("createLink");
    const url = async (linkId: LinkId) => `${ORIGIN.shell}/${id}/${await mintLinkToken(env.K_LINK, id, linkId)}/data.json`;
    const first = await url(a.link.id);

    await freshWindow();
    const statuses: number[] = [];
    for (let i = 0; i < LINK_RATE_LIMIT; i++) {
      const res = await exports.default.fetch(new Request(first, { method: "HEAD" }));
      statuses.push(res.status);
    }
    expect(statuses.every((s) => s === 200)).toBe(true);
    const over = await exports.default.fetch(new Request(first));
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toBe("60");
    expect(await over.json()).toEqual({ error: "rate_limited" });
    expect((await exports.default.fetch(new Request(await url(b.link.id)))).status).toBe(200);
  });
});

describe("RollingLimit", () => {
  it("allows LINK_RATE_LIMIT calls per key in any period; a refused call is not counted; each call leaves after one period", () => {
    const r = new RollingLimit();
    const t0 = 1_000_000;
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect(r.take("l:a", t0 + i * 100)).toBe(true);
    expect(r.take("l:a", t0 + 6_000)).toBe(false);
    expect(r.take("m:b", t0 + 6_000)).toBe(true);
    // A rolling window: the first call counts until one whole period after it.
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000 - 1)).toBe(false);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000)).toBe(true);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000)).toBe(false);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000 + 100)).toBe(true);
    // Long after, the key starts over.
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect(r.take("l:a", t0 + 10 * LINK_RATE_PERIOD_S * 1000)).toBe(true);
  });

  it("drops idle keys when the map grows, and keeps the busy ones", () => {
    const r = new RollingLimit();
    const hits = (r as unknown as { hits: Map<string, number[]> }).hits;
    for (let i = 0; i < 1024; i++) r.take(`l:${i}`, 0);
    expect(hits.size).toBe(1024);
    r.take("l:0", LINK_RATE_PERIOD_S * 1000 - 1);
    r.take("l:new", LINK_RATE_PERIOD_S * 1000);
    expect([...hits.keys()].sort()).toEqual(["l:0", "l:new"]);
  });
});

describe("the strict count in ArtifactDO (real DO and binding)", () => {
  afterEach(() => {
    ArtifactDO.clock = () => Date.now();
  });

  it("60 calls of one link, data.json and the text view together, then 429 with Retry-After; members, other links and later calls pass", { timeout: 20_000 }, async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const created = await stub.create({
      id,
      title: "Strict",
      author: "author@example.com",
      rev: newRevision(1),
      manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
    });
    if (!created.ok) throw new Error(created.error);
    const member = { kind: "member", email: "author@example.com" } as const;
    const a = await stub.createLink(member, { person: "Alice", level: "view", expiresAt: null });
    const b = await stub.createLink(member, { person: "Bob", level: "view", expiresAt: null });
    if (!a.ok || !b.ok) throw new Error("createLink");
    const alice = { kind: "link", linkId: a.link.id } as const;
    const limited = { ok: false, error: "rate_limited" };

    // The DO counts every call of a path token, head too; the binding sees none of these.
    for (let i = 0; i < LINK_RATE_LIMIT / 2; i++) {
      expect((await stub.dataJson(alice)).ok).toBe(true);
      expect((await stub.agentView(alice, { head: true })).ok).toBe(true);
    }
    expect(await stub.dataJson(alice)).toEqual(limited);
    expect(await stub.agentView(alice)).toEqual(limited);
    // The publish orphan check calls as a member: it takes no call.
    for (let i = 0; i <= LINK_RATE_LIMIT; i++) expect((await stub.agentView(member)).ok).toBe(true);
    expect((await stub.dataJson({ kind: "link", linkId: b.link.id })).ok).toBe(true);

    // Through the Worker: the binding lets the request pass, the DO refuses, the answer is the binding's 429.
    await freshWindow();
    const token = await mintLinkToken(env.K_LINK, id, a.link.id);
    const json = await exports.default.fetch(new Request(`${ORIGIN.shell}/${id}/${token}/data.json`));
    expect(json.status).toBe(429);
    expect(json.headers.get("Retry-After")).toBe(String(RETRY_AFTER_S));
    expect(await json.json()).toEqual({ error: "rate_limited" });
    const view = await exports.default.fetch(new Request(`${ORIGIN.shell}/${id}/${token}/index.md`));
    expect(view.status).toBe(429);
    expect(view.headers.get("Retry-After")).toBe(String(RETRY_AFTER_S));
    expect(await view.text()).toBe("Too many requests for this link. Try again in a minute.");

    // One period later the calls have left the window.
    ArtifactDO.clock = () => Date.now() + LINK_RATE_PERIOD_S * 1000;
    expect((await stub.dataJson(alice)).ok).toBe(true);
    // The access checks come first: a revoked link answers revoked, never rate_limited.
    for (let i = 1; i < LINK_RATE_LIMIT; i++) await stub.dataJson(alice);
    expect(await stub.dataJson(alice)).toEqual(limited);
    expect((await stub.revokeLink(member, a.link.id)).ok).toBe(true);
    expect(await stub.dataJson(alice)).toEqual({ ok: false, error: "revoked" });
  });

  it("the count lives in memory: it starts over when the DO leaves memory", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const created = await stub.create({
      id,
      title: "Memory",
      author: "author@example.com",
      rev: newRevision(1),
      manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
    });
    if (!created.ok) throw new Error(created.error);
    const mid = created.member.mid;
    const owner = { kind: "owner", mid, exp: Math.floor(Date.now() / 1000) + 600 } as const;
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect((await stub.dataJson(owner)).ok).toBe(true);
    expect(await stub.dataJson(owner)).toEqual({ ok: false, error: "rate_limited" });
    await evictDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)));
    expect((await artifactStub(env.ARTIFACT, id).dataJson(owner)).ok).toBe(true);
  });
});
