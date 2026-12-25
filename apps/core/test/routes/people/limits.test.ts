// The link rate limit on data.json (ARCHITECTURE 9.10 step 10) and the DO's strict count. The slot
// itself: test/edge/slots.test.ts; the RollingLimit window: test/lib/rolling.test.ts.
// - Unit: the shell router with a fake LINK_RATE and a fake ARTIFACT namespace, so every answer is exact.
// - Integration: the real binding from wrangler.jsonc (made from the template) through `exports.default.fetch`, and
//   the strict count in the real ArtifactDO.
// The local binding counts in wall-clock windows, so the integration tests start well inside one window.
import { newArtifactId, newMemberId, newRevision, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { createExecutionContext, evictDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S } from "../../../src/contracts/quotas.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { type ArtifactRPC } from "../../../src/contracts/artifact-rpc.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { ORIGIN } from "@kartka/site/hosts";
import worker from "../../../src/index.ts";
import { mintLinkToken, mintOwnerToken, mintViewToken } from "../../../src/tokens/mac.ts";

const ID = "lim000000001" as ArtifactId;
const LINK = "Lm1_x-Z9" as LinkId;

type Limit = (o: RateLimitOptions) => Promise<RateLimitOutcome>;

/** The real env with a fake LINK_RATE and, when given, a fake ARTIFACT namespace. */
function fakeEnv(limit: Limit, dataJson?: ArtifactRPC["dataJson"]): Env {
  const out: Env = { ...env, LINK_RATE: { limit } as RateLimit };
  // Boundary: a test double standing in for the DO namespace binding.
  if (dataJson)
    out.ARTIFACT = {
      idFromName: (name: string) => ({ name }),
      get: () => ({ dataJson }),
    } as unknown as Env["ARTIFACT"];
  return out;
}

function dataJsonAt(e: Env, token: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN.shell}/${ID}/${token}/data.json`, init), e, createExecutionContext());
}

/** Waits when the current 60-second window ends within 5 s, so a run of requests stays in one window. */
async function freshWindow(): Promise<void> {
  const left = LINK_RATE_PERIOD_S * 1000 - (Date.now() % (LINK_RATE_PERIOD_S * 1000));
  if (left < 5000) await new Promise((r) => setTimeout(r, left + 200));
}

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
    const bad = await worker.fetch(
      new Request(`${ORIGIN.shell}/${ID}/${token}/data.json?since=-1`),
      e,
      createExecutionContext(),
    );
    expect(bad.status).toBe(429);
    expect(limit).toHaveBeenCalledTimes(3);
    expect(dataJson).not.toHaveBeenCalled();
  });

  it("takes the slot after the HMAC: a bad token, a wrong artifact, a view session and an owner token (item B2) take none", async () => {
    const limit = vi.fn<Limit>(async () => ({ success: false }));
    const e = fakeEnv(limit, vi.fn());
    const view = (await mintViewToken(env.K_VIEW, ID, { kind: "link", linkId: LINK })).token;
    const other = await mintLinkToken(env.K_LINK, newArtifactId(), LINK);
    const owner = (await mintOwnerToken(env.K_LINK, ID, newMemberId())).token;
    for (const token of [`${LINK}.AAAAAAAAAAAAAAAAAAAAAA`, other, view, owner]) {
      expect((await dataJsonAt(e, token)).status, token).toBe(404);
    }
    expect(limit).not.toHaveBeenCalled();
  });

  it("a binding error lets the request through", async () => {
    const body = { id: ID, title: "T", version: 1, level: "view", seq: 0, docs: [] };
    const dataJson = vi.fn(async () => ({ ok: true as const, body }));
    const limit = vi.fn<Limit>(() => Promise.reject(new Error("down")));
    const e = fakeEnv(limit, dataJson as unknown as ArtifactRPC["dataJson"]);
    const res = await dataJsonAt(e, await mintLinkToken(env.K_LINK, ID, LINK));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect(limit).toHaveBeenCalledWith({ key: `${ID}:l:${LINK}` });
    expect(dataJson).toHaveBeenCalledTimes(1);
  });
});

describe("data.json over the limit (real binding and DO)", () => {
  it("the 61st request of a link in one window is 429 and reaches no DO; another link still passes", {
    timeout: 20_000,
  }, async () => {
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
    const url = async (linkId: LinkId) =>
      `${ORIGIN.shell}/${id}/${await mintLinkToken(env.K_LINK, id, linkId)}/data.json`;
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

describe("the strict count in ArtifactDO (real DO and binding)", () => {
  afterEach(() => {
    ArtifactDO.clock = () => Date.now();
  });

  it("60 calls of one link, data.json and the text view together, then 429 with Retry-After; members, other links and later calls pass", {
    timeout: 20_000,
  }, async () => {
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
    // The access checks come first: a revoked link answers not_found (decision 119), never rate_limited.
    for (let i = 1; i < LINK_RATE_LIMIT; i++) await stub.dataJson(alice);
    expect(await stub.dataJson(alice)).toEqual(limited);
    expect((await stub.revokeLink(member, a.link.id)).ok).toBe(true);
    expect(await stub.dataJson(alice)).toEqual({ ok: false, error: "not_found" });
  });

  it("three budgets per link and member (decision 114): past 60 reads the preview title and a follow pass; each budget stops at 60 alone", async () => {
    const t0 = Date.UTC(2026, 11, 23, 12);
    ArtifactDO.clock = () => t0;
    const id = newArtifactId();
    const to = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const created = await stub.create({
      id,
      title: "Budgets",
      author: "author@example.com",
      rev: newRevision(1),
      manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
      links: [to],
    });
    if (!created.ok) throw new Error(created.error);
    const member = { kind: "member", email: "author@example.com" } as const;
    const made = await stub.createLink(member, { person: "Alice", level: "view", expiresAt: null });
    if (!made.ok) throw new Error("createLink");
    const alice = { kind: "link", linkId: made.link.id } as const;
    const limited = { ok: false, error: "rate_limited" };
    const preview = { head: true, preview: true } as const;

    // The reads: data.json and the text view, its HEAD and part=page (`head` without `preview`) too.
    for (let i = 0; i < LINK_RATE_LIMIT / 2; i++) {
      expect((await stub.dataJson(alice)).ok).toBe(true);
      expect((await stub.agentView(alice, { head: true })).ok).toBe(true);
    }
    expect(await stub.dataJson(alice)).toEqual(limited);
    expect(await stub.agentView(alice, { head: true })).toEqual(limited);
    // The preview title and the follows of the same link have their own 60.
    for (let i = 0; i < LINK_RATE_LIMIT; i++) {
      expect((await stub.agentView(alice, preview)).ok, `preview ${i}`).toBe(true);
      expect((await stub.vouch(alice, to, { count: true })).ok, `follow ${i}`).toBe(true);
    }
    expect(await stub.agentView(alice, preview)).toEqual(limited);
    // Past the follow budget the answer does not depend on `to`: a card that is no edge gets the same answer.
    expect(await stub.vouch(alice, to, { count: true })).toEqual(limited);
    expect(await stub.vouch(alice, newArtifactId(), { count: true })).toEqual(limited);
    // A vouch without `count` (an upload) takes none.
    expect((await stub.vouch(alice, to)).ok).toBe(true);

    // Each budget alone: an owner token's member fills its follows, then its previews; its reads stay open.
    const mid = created.member.mid;
    const owner = { kind: "owner", mid, exp: Math.floor(t0 / 1000) + 600 } as const;
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect((await stub.vouch(owner, to, { count: true })).ok).toBe(true);
    expect(await stub.vouch(owner, to, { count: true })).toEqual(limited);
    expect((await stub.agentView(owner, preview)).ok).toBe(true);
    expect((await stub.dataJson(owner)).ok).toBe(true);
    for (let i = 1; i < LINK_RATE_LIMIT; i++) expect((await stub.agentView(owner, preview)).ok).toBe(true);
    expect(await stub.agentView(owner, preview)).toEqual(limited);
    expect((await stub.dataJson(owner)).ok).toBe(true);
    expect((await stub.agentView(owner)).ok).toBe(true);

    // A rolling window: one period later every budget passes again.
    ArtifactDO.clock = () => t0 + LINK_RATE_PERIOD_S * 1000;
    expect((await stub.dataJson(alice)).ok).toBe(true);
    expect((await stub.agentView(alice, preview)).ok).toBe(true);
    expect((await stub.vouch(alice, to, { count: true })).ok).toBe(true);
    // The access checks come first in every budget: a revoked link answers not_found (decision 119), never
    // rate_limited.
    expect((await stub.revokeLink(member, made.link.id)).ok).toBe(true);
    expect(await stub.agentView(alice, preview)).toEqual({ ok: false, error: "not_found" });
    expect(await stub.vouch(alice, to, { count: true })).toEqual({ ok: false, error: "not_found" });
  });

  it("`preview` only with `head`: else invalid, counted as a read, and no document is read", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const created = await stub.create({
      id,
      title: "Preview",
      author: "author@example.com",
      rev: newRevision(1),
      manifest: [{ path: "index.html", size: 5, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
    });
    if (!created.ok) throw new Error(created.error);
    const made = await stub.createLink(
      { kind: "member", email: "author@example.com" },
      { person: "Bob", level: "view", expiresAt: null },
    );
    if (!made.ok) throw new Error("createLink");
    const bob = { kind: "link", linkId: made.link.id } as const;
    const bad: unknown[] = [
      { preview: true },
      { preview: true, after: "a/1" },
      { head: true, preview: false },
      { head: true, preview: 1 },
      { head: true, preview: true, after: "a/1" },
      { head: true, preview: true, noOpen: 1 },
    ];
    for (const opts of bad)
      expect(await stub.agentView(bob, opts as never), JSON.stringify(opts)).toEqual({ ok: false, error: "invalid" });
    // Those calls took reads, not previews.
    for (let i = bad.length; i < LINK_RATE_LIMIT; i++) expect((await stub.dataJson(bob)).ok).toBe(true);
    expect(await stub.dataJson(bob)).toEqual({ ok: false, error: "rate_limited" });
    const title = await stub.agentView(bob, { head: true, preview: true });
    expect(title.ok && title.body.data).toBeUndefined();
    expect(title.ok && title.body.title).toBe("Preview");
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
