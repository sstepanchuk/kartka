// The share panel's link request (src/routes/owner/links-api.ts; ARCHITECTURE 4.4, 9.14; decision 120) in workerd: `GET` and `POST
// /open/<id>` with `Kartka-Request: links`, and the panel's open count (`GET` with `Kartka-Request: opens`, item B26), behind
// the Access gate (edge/access-gate.ts), with the real Artifact DO. Every card and member is made here through MCP. The deps
// record each DO method that a request reaches and each slot it takes; the opens log is the reader's fake.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import type { OpenEvent } from "../../../src/contracts/opens.ts";
import { LINK_OPENS_CACHE_MS, OPENS_GROUPS_MAX } from "../../../src/analytics/opens.ts";
import { beforeAll, describe, expect, it } from "vitest";
import { rateKey } from "../../../src/domain/caller.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import {
  EXTEND_STEPS_S as PANEL_STEPS,
  EXTEND_STEPS_S,
  OPENS_REQUEST_VALUE,
  SHARE_LINKS_WORKING_MAX,
} from "@kartka/proto/share";
import { ORIGIN } from "@kartka/site/hosts";
import { handleAccessGate } from "../../../src/edge/access-gate.ts";
import type { CoreDeps } from "../../../src/deps.ts";
import type { ExtendRefused } from "../../../src/contracts/fault.ts";
import { ENDED_SHOWN_MAX, LINKS_ANSWERS, LINKS_BODY_MAX } from "../../../src/routes/owner/links-api.ts";
import {
  EXPIRES_REASON,
  EXTEND_REASON,
  LEVEL_REASON,
  linkUrl,
  PERSON_CONTROL_REASON,
  PERSON_REASON,
  PERSON_UTF16_REASON,
} from "../../../src/edge/share-links.ts";
import { EXTEND_FAR_REASON, FROM_REASON } from "../../../src/contracts/compat.ts";
import { iso } from "../../../src/lib/time.ts";
import { linksApi, linksInit, type LinksFetch } from "../../../../shell/src/share/links.ts";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { PAGE } from "../../support/seed.ts";
import { ACCESS_ENV, signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";

const AUTHOR = "links-author@example.com";
const EDITOR = "links-editor@example.com";
const OTHER = "links-other@example.com";
const STRANGER = "links-stranger@example.com";
/** The headers that the shell's own same-origin fetch sends (apps/shell/src/share/links.ts linksInit). */
const SAME = { "Kartka-Request": "links", "Sec-Fetch-Site": "same-origin" } as const;
const POSTED = { ...SAME, Origin: ORIGIN.shell } as const;

const jwts: Record<string, string> = {};
beforeAll(async () => {
  for (const email of [AUTHOR, EDITOR, OTHER, STRANGER]) jwts[email] = await signAccess(email);
});

type Got = { status: number; headers: Headers; text: string; body: Record<string, unknown> | null };

/** Deps that record `<id>:<method>` for every DO method asked, and the key of every slot taken. */
function recording(over: Partial<CoreDeps> = {}): {
  deps: ReturnType<typeof realDeps>;
  calls: string[];
  slots: string[];
} {
  const calls: string[] = [];
  const slots: string[] = [];
  const deps = realDeps({
    artifact: (x) => {
      const s = artifactStub(env.ARTIFACT, x);
      return new Proxy(s, { get: (t, k) => (typeof k === "string" && calls.push(`${x}:${k}`), Reflect.get(t, k)) });
    },
    slot: async (id, grant, budget) => {
      slots.push(rateKey(id, grant, budget));
      return true;
    },
    ...over,
  });
  return { deps, calls, slots };
}

async function send(
  email: string,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  deps: CoreDeps = recording().deps,
): Promise<Got> {
  const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": jwts[email]!, ...init.headers };
  const req = new Request(`${ORIGIN.shell}${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  const res = await handleAccessGate(req, ACCESS_ENV, deps);
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // The plain 404 of a non-member is text.
  }
  return { status: res.status, headers: res.headers, text, body };
}

/** A POST as the panel sends it: JSON, its length, the shell's Origin. */
function post(
  body: unknown,
  headers: Record<string, string> = {},
): { method: string; headers: Record<string, string>; body: string } {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    method: "POST",
    body: text,
    headers: {
      ...POSTED,
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(text).byteLength),
      ...headers,
    },
  };
}

/** The profile of every JSON answer: no-store, same-origin CORP, the Vary, nosniff, and never a CORS header. */
function expectJson(got: Got, what: string): void {
  expect(got.headers.get("Content-Type"), what).toBe("application/json; charset=utf-8");
  expect(got.headers.get("Cache-Control"), what).toBe("no-store");
  expect(got.headers.get("Cross-Origin-Resource-Policy"), what).toBe("same-origin");
  expect(got.headers.get("Vary"), what).toBe("Kartka-Request");
  expect(got.headers.get("X-Content-Type-Options"), what).toBe("nosniff");
  expect(got.headers.get("Referrer-Policy"), what).toBe("no-referrer");
  for (const [k] of got.headers) expect(k.toLowerCase().startsWith("access-control-"), `${what}: ${k}`).toBe(false);
}

/** The plain 404 of the page for a non-member: the same bytes for every refusal, so nothing tells them apart. */
function expectPlain404(got: Got, what: string): void {
  expect(got.status, what).toBe(404);
  expect(got.text, what).toBe("Not found");
  expect(got.headers.get("Access-Control-Allow-Origin"), what).toBeNull();
  // The headers of every /open refusal (routes/owner/page.ts notFound), not JSON_HEADERS: no CORP and no Vary (ARCHITECTURE 8).
  expect(got.headers.get("Content-Type"), what).toBe("text/plain");
  expect(got.headers.get("Cache-Control"), what).toBe("no-store");
  expect(got.headers.get("X-Content-Type-Options"), what).toBe("nosniff");
  expect(got.headers.get("Cross-Origin-Resource-Policy"), what).toBeNull();
  expect(got.headers.get("Vary"), what).toBeNull();
}

async function publish(email: string, title: string): Promise<{ id: ArtifactId; client: McpClient }> {
  const client = new McpClient(jwts[email]!, { transport: viaHandler(realDeps()) });
  const pub = await client.ok("kartka_publish", { title, files: [{ path: "index.html", text: PAGE }] });
  return { id: pub["id"] as ArtifactId, client };
}

/** Rows written straight into the card's `links` table. */
async function insertLinks(
  id: ArtifactId,
  rows: [id: string, person: string, expiresAt: number | null, revokedAt: number | null, createdAt: number][],
): Promise<void> {
  await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (_i, state) => {
    const ins =
      "INSERT INTO links (id, person, level, expires_at, revoked_at, created_at) VALUES (?, ?, 'view', ?, ?, ?)";
    for (const r of rows) state.storage.sql.exec(ins, ...r);
  });
}

describe("the share panel's link request on /open/<id> (decision 120)", () => {
  it("GET: every working link with its url, newest first, then the 20 that ended last with none; the counts; no email", async () => {
    const { id, client } = await publish(AUTHOR, "List me");
    await client.ok("member", { ref: id, email: EDITOR });
    const first = await client.ok("link_create", { ref: id, person: "Ann", level: "view" });
    // A later millisecond, so "newest first" is not a tie.
    await new Promise((r) => setTimeout(r, 5));
    const second = await client.ok("link_create", { ref: id, person: "Bob", level: "data", expires_in: 3600 });
    const gone = await client.ok("link_create", { ref: id, person: "Cid", level: "view" });
    await client.ok("link_revoke", { ref: id, link_id: gone["link_id"] });
    const now = Date.now();
    // 24 more ended rows: the list shows the 20 that ended last, after Cid's (revoked a moment ago).
    await insertLinks(
      id,
      Array.from(
        { length: 24 },
        (_, i) => [`e${String(i).padStart(7, "0")}`, `E${i}`, null, now - 100_000 + i, now - 900_000] as const,
      ).map((r) => [...r]),
    );
    const { deps, calls, slots } = recording();
    const got = await send(AUTHOR, `/open/${id}`, { headers: SAME }, deps);
    expect(got.status).toBe(200);
    expectJson(got, "list");
    expect(Object.keys(got.body ?? {})).toEqual(["links", "working", "working_max", "ended"]);
    expect(got.body).toMatchObject({ working: 2, working_max: SHARE_LINKS_WORKING_MAX, ended: 25 });
    const links = got.body!["links"] as Record<string, unknown>[];
    expect(links).toHaveLength(2 + ENDED_SHOWN_MAX);
    // Working links newest first, each with the URL that link_list shows.
    expect(links.slice(0, 2).map((l) => l["link_id"])).toEqual([second["link_id"], first["link_id"]]);
    expect(links[0]).toEqual({
      link_id: second["link_id"],
      person: "Bob",
      level: "data",
      created_at: expect.any(String),
      expires_at: expect.any(String),
      url: await linkUrl(env.K_LINK, id, second["link_id"] as LinkId),
    });
    expect(links[1]!["url"]).toBe(first["url"]);
    // The ended ones: Cid first (it ended last), then the newest of the rows above; no url.
    expect(links[2]).toMatchObject({ link_id: gone["link_id"], person: "Cid", revoked_at: expect.any(String) });
    expect(links.slice(2).every((l) => !("url" in l))).toBe(true);
    expect(links[3]!["link_id"]).toBe("e0000023");
    expect(links.at(-1)!["link_id"]).toBe("e0000005");
    // No member email anywhere; the member list stays in the Worker.
    expect(got.text).not.toContain("@");
    expect(got.text).not.toContain("members");
    // Two DO requests: the member, then the list; one slot, keyed by the member.
    expect(calls).toEqual([`${id}:getMemberByEmail`, `${id}:listLinks`]);
    const mid = (await artifactStub(env.ARTIFACT, id).getMemberByEmail(AUTHOR))!.mid;
    expect(slots).toEqual([`${id}:k:m:${mid}`]);
    // The editor shares as the author does (Q7 a).
    const ed = await send(EDITOR, `/open/${id}`, { headers: SAME });
    expect(ed.status).toBe(200);
    expect((ed.body!["links"] as unknown[]).length).toBe(2 + ENDED_SHOWN_MAX);
  });

  it("POST create: {link} with its url; no expires_in is a link that never ends; then the list shows it", async () => {
    const { id } = await publish(AUTHOR, "Create");
    const { deps, calls } = recording();
    const never = await send(AUTHOR, `/open/${id}`, post({ op: "create", person: " Dasha ", level: "data" }), deps);
    expect(never.status).toBe(200);
    expectJson(never, "create");
    expect(Object.keys(never.body ?? {})).toEqual(["link"]);
    const link = never.body!["link"] as Record<string, unknown>;
    expect(Object.keys(link)).toEqual(["link_id", "person", "level", "created_at", "url"]);
    expect(link).toMatchObject({ person: "Dasha", level: "data" });
    expect(link["url"]).toBe(await linkUrl(env.K_LINK, id, link["link_id"] as LinkId));
    expect(calls).toEqual([`${id}:getMemberByEmail`, `${id}:createLink`]);
    const timed = await send(
      AUTHOR,
      `/open/${id}`,
      post({ op: "create", person: "Ann", level: "view", expires_in: 7 * 24 * 3600 }),
    );
    expect(timed.status).toBe(200);
    expect(Object.keys(timed.body!["link"] as object)).toEqual([
      "link_id",
      "person",
      "level",
      "created_at",
      "expires_at",
      "url",
    ]);
    const list = await send(AUTHOR, `/open/${id}`, { headers: SAME });
    // Both in one millisecond, maybe: the order of a tie is by link id (edge/share-links.test.ts), so compare as a set.
    expect((list.body!["links"] as Record<string, unknown>[]).map((l) => l["person"]).sort()).toEqual(["Ann", "Dasha"]);
    // The link works for the person.
    expect(
      (await artifactStub(env.ARTIFACT, id).resolveAccess({ kind: "link", linkId: link["link_id"] as LinkId })).ok,
    ).toBe(true);
  });

  it("POST revoke: {link} with revoked_at and no url; a repeat answers the same; an unknown link is 404 JSON", async () => {
    const { id, client } = await publish(AUTHOR, "Revoke");
    const made = await client.ok("link_create", { ref: id, person: "Eve", level: "view" });
    const { deps, calls } = recording();
    const r1 = await send(AUTHOR, `/open/${id}`, post({ op: "revoke", link_id: made["link_id"] }), deps);
    expect(r1.status).toBe(200);
    expectJson(r1, "revoke");
    const row = r1.body!["link"] as Record<string, unknown>;
    expect(Object.keys(row)).toEqual(["link_id", "person", "level", "created_at", "revoked_at"]);
    expect(calls).toEqual([`${id}:getMemberByEmail`, `${id}:revokeLink`]);
    const r2 = await send(AUTHOR, `/open/${id}`, post({ op: "revoke", link_id: made["link_id"] }));
    expect(r2.body).toEqual(r1.body);
    expect(
      await artifactStub(env.ARTIFACT, id).resolveAccess({ kind: "link", linkId: made["link_id"] as LinkId }),
    ).toEqual({ ok: false, error: "revoked" });
    const unknown = await send(AUTHOR, `/open/${id}`, post({ op: "revoke", link_id: "Zz9_zz-Z" }));
    expect(unknown.status).toBe(404);
    expectJson(unknown, "unknown link");
    expect(unknown.body).toEqual({ error: "not_found" });
  });

  it("POST extend (decision 122): +7 days adds to the end, null removes it, from now adds one; the row of the list, the same url", async () => {
    const DAY = 86_400_000;
    const { id, client } = await publish(AUTHOR, "Extend");
    await client.ok("member", { ref: id, email: EDITOR });
    const made = await client.ok("link_create", { ref: id, person: "Fay", level: "view", expires_in: 3600 });
    const linkId = made["link_id"] as LinkId;
    const end = async (): Promise<number | null | undefined> => {
      const l = await artifactStub(env.ARTIFACT, id).listLinks({ kind: "member", email: AUTHOR });
      return l.ok ? l.links.find((x) => x.id === linkId)?.expiresAt : undefined;
    };
    const before = (await end()) as number;
    const { deps, calls, slots } = recording();
    const week = await send(
      AUTHOR,
      `/open/${id}`,
      post({ op: "extend", link_id: linkId, expires_in: 7 * 86_400 }),
      deps,
    );
    expect(week.status).toBe(200);
    expectJson(week, "extend");
    expect(await end()).toBe(before + 7 * DAY);
    // The row as the list shows it; the token does not change, so the url is the one the person holds.
    expect(week.body).toEqual({
      link: {
        link_id: linkId,
        person: "Fay",
        level: "view",
        created_at: expect.any(String),
        expires_at: iso(before + 7 * DAY),
        url: made["url"],
      },
    });
    const list = await send(AUTHOR, `/open/${id}`, { headers: SAME });
    expect((list.body!["links"] as unknown[])[0]).toEqual((week.body as { link: unknown }).link);
    // Two DO requests and one slot, as a revoke.
    expect(calls).toEqual([`${id}:getMemberByEmail`, `${id}:extendLink`]);
    expect(slots).toHaveLength(1);
    // An editor extends as the author does (as a revoke). Then no end.
    const never = await send(EDITOR, `/open/${id}`, post({ op: "extend", link_id: linkId, expires_in: null }));
    expect(never.status).toBe(200);
    expect(Object.keys(never.body!["link"] as object)).toEqual(["link_id", "person", "level", "created_at", "url"]);
    expect(await end()).toBeNull();
    // +1 day on a link with no end, or from now on a link with an end: 400 with the DO's reason, after the member.
    for (const [body, first] of [
      [{ op: "extend", link_id: linkId, expires_in: 86_400 }, true],
      [{ op: "extend", link_id: linkId, expires_in: 86_400, from: "now" }, false],
    ] as const) {
      const r = recording();
      const got = await send(AUTHOR, `/open/${id}`, post(body), r.deps);
      if (first) {
        expect(got.status, JSON.stringify(body)).toBe(400);
        expect(got.body).toEqual({ error: "invalid", field: "from", reason: FROM_REASON });
        expect(r.calls).toEqual([`${id}:getMemberByEmail`, `${id}:extendLink`]);
      } else {
        // Add an end: now + 1 day.
        const t = Date.now();
        expect(got.status).toBe(200);
        const at = Date.parse((got.body!["link"] as { expires_at: string }).expires_at);
        expect(at).toBeGreaterThanOrEqual(Math.floor((t + DAY - 5_000) / 1000) * 1000);
        expect(at).toBeLessThanOrEqual(t + DAY + 5_000);
      }
    }
    const fromNowAgain = await send(
      AUTHOR,
      `/open/${id}`,
      post({ op: "extend", link_id: linkId, expires_in: 86_400, from: "now" }),
    );
    expect(fromNowAgain.status).toBe(400);
    expect(fromNowAgain.body).toEqual({ error: "invalid", field: "from", reason: FROM_REASON });
    // Past 366 days from now: 400 with the reason, and the end stays.
    const now = Date.now();
    await insertLinks(id, [["far00000", "Far", now + 360 * DAY, null, now]]);
    const far = await send(AUTHOR, `/open/${id}`, post({ op: "extend", link_id: "far00000", expires_in: 7 * 86_400 }));
    expect(far.status).toBe(400);
    expectJson(far, "far");
    expect(far.body).toEqual({ error: "invalid", field: "expires_in", reason: EXTEND_FAR_REASON });
    expect(
      (await send(AUTHOR, `/open/${id}`, post({ op: "extend", link_id: "far00000", expires_in: 86_400 }))).status,
    ).toBe(200);
  });

  it("POST extend across the deploy skew (CODEMAP rule 11): the words of a new DO's why; an old DO's reason as it is", async () => {
    const { id, client } = await publish(AUTHOR, "Skew");
    const made = await client.ok("link_create", { ref: id, person: "Sky", level: "view" });
    const refusing = (refusal: ExtendRefused): CoreDeps =>
      recording({
        artifact: (x) => {
          const s = artifactStub(env.ARTIFACT, x);
          return new Proxy(s, { get: (t, k) => (k === "extendLink" ? async () => refusal : Reflect.get(t, k)) });
        },
      }).deps;
    const body = post({ op: "extend", link_id: made["link_id"], expires_in: 86_400 });
    // An old DO (before R1): `reason` only, shown as it is.
    const old = await send(
      AUTHOR,
      `/open/${id}`,
      body,
      refusing({ ok: false, error: "invalid", field: "from", reason: FROM_REASON }),
    );
    expect([old.status, old.body]).toEqual([400, { error: "invalid", field: "from", reason: FROM_REASON }]);
    // A new DO: `why` first; its `reason` (the same words, for an old Worker) is not read.
    const far = refusing({ ok: false, error: "invalid", field: "expires_in", why: "extend_far", reason: "not read" });
    const got = await send(AUTHOR, `/open/${id}`, body, far);
    expect([got.status, got.body]).toEqual([400, { error: "invalid", field: "expires_in", reason: EXTEND_FAR_REASON }]);
  });

  it("POST extend of a revoked, an expired or an unknown link: the same 404 JSON; the trash 410 for each; nothing revives", async () => {
    const { id, client } = await publish(AUTHOR, "Ended");
    const gone = await client.ok("link_create", { ref: id, person: "Gus", level: "view" });
    await client.ok("link_revoke", { ref: id, link_id: gone["link_id"] });
    const now = Date.now();
    await insertLinks(id, [["exp00000", "Exp", now - 1000, null, now - 90_000]]);
    const live = await client.ok("link_create", { ref: id, person: "Hal", level: "view" });
    const answers: string[] = [];
    for (const linkId of [gone["link_id"], "exp00000", "Zz9_zz-Z"]) {
      for (const extra of [{ expires_in: 86_400 }, { expires_in: 86_400, from: "now" }, { expires_in: null }]) {
        const got = await send(AUTHOR, `/open/${id}`, post({ op: "extend", link_id: linkId, ...extra }));
        expect(got.status, `${linkId} ${JSON.stringify(extra)}`).toBe(404);
        expectJson(got, "ended");
        answers.push(got.text);
      }
    }
    expect(new Set(answers)).toEqual(new Set([JSON.stringify({ error: "not_found" })]));
    const stub = artifactStub(env.ARTIFACT, id);
    expect(await stub.resolveAccess({ kind: "link", linkId: gone["link_id"] as LinkId })).toEqual({
      ok: false,
      error: "revoked",
    });
    expect(await stub.resolveAccess({ kind: "link", linkId: "exp00000" as LinkId })).toEqual({
      ok: false,
      error: "expired",
    });
    // The trash: the member hears why, as for every link op; a working link and an unknown id answer alike.
    await client.ok("kartka_trash", { ref: id });
    for (const linkId of [live["link_id"], "Zz9_zz-Z"]) {
      const got = await send(AUTHOR, `/open/${id}`, post({ op: "extend", link_id: linkId, expires_in: null }));
      expect(got.status).toBe(410);
      expect(got.body).toEqual({ error: "trashed" });
    }
  });

  it("only a member of the card in the path: a member of A asking /open/<B> is 404, and so is a stranger; no slot", async () => {
    const a = await publish(AUTHOR, "A");
    const b = await publish(OTHER, "B");
    for (const init of [
      { headers: SAME },
      post({ op: "create", person: "Ann", level: "view" }),
      post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: null }),
    ]) {
      for (const [email, id] of [
        [AUTHOR, b.id],
        [STRANGER, a.id],
        [OTHER, a.id],
      ] as const) {
        const { deps, calls, slots } = recording();
        const got = await send(email, `/open/${id}`, init, deps);
        expectPlain404(got, `${email} ${id} ${init.headers["Kartka-Request"]}`);
        // One DO request, the member check; no slot and no link method.
        expect(calls).toEqual([`${id}:getMemberByEmail`]);
        expect(slots).toEqual([]);
      }
    }
    const listed = await send(OTHER, `/open/${b.id}`, { headers: SAME });
    expect(listed.body!["links"]).toEqual([]);
  });

  it("refuses ?via=, another host, another method, and a POST without the header, with the plain 404 and no DO", async () => {
    const { id } = await publish(AUTHOR, "Via");
    const other = await publish(AUTHOR, "Other");
    const cases: [string, Parameters<typeof send>[2]][] = [
      [`/open/${id}?via=${other.id}`, { headers: SAME }],
      [`/open/${id}?via=${other.id}`, post({ op: "create", person: "Ann", level: "view" })],
      [`/open/${id}`, { method: "HEAD", headers: SAME }],
      [`/open/${id}`, { method: "PUT", headers: SAME, body: "{}" }],
      [`/open/${id}`, { method: "DELETE", headers: SAME }],
      [
        `/open/${id}`,
        {
          method: "OPTIONS",
          headers: { ...SAME, Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
        },
      ],
      // A POST needs `Kartka-Request: links`: none, the token request's value, or another one is 404.
      [
        `/open/${id}`,
        {
          ...post({ op: "create", person: "Ann", level: "view" }),
          headers: { ...post({}).headers, "Kartka-Request": "owner-token" },
        },
      ],
      [
        `/open/${id}`,
        {
          ...post({ op: "create", person: "Ann", level: "view" }),
          headers: { Origin: ORIGIN.shell, "Content-Type": "application/json" },
        },
      ],
      [`/open/${id}`, { headers: { ...SAME, "Kartka-Request": "Links" } }],
    ];
    for (const [path, init] of cases) {
      const { deps, calls } = recording();
      const got = await send(AUTHOR, path, init, deps);
      const what = `${init?.method ?? "GET"} ${path} ${JSON.stringify(init?.headers)}`;
      expect(got.status, what).toBe(404);
      if (init?.method !== "HEAD") expect(got.text, what).toBe("Not found");
      expect(calls, what).toEqual([]);
    }
    // Another host never answers it, not even with a redirect (item B1: there are no aliases).
    const { deps, calls } = recording();
    const req = new Request(`https://mcp.kartka-old.example.net/open/${id}`, {
      headers: { "Cf-Access-Jwt-Assertion": jwts[AUTHOR]!, ...SAME },
    });
    const res = await handleAccessGate(req, ACCESS_ENV, deps);
    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("fetch metadata: a GET as the token request; a POST must carry the shell's Origin; else the plain 404 and no DO", async () => {
    const { id } = await publish(AUTHOR, "Meta");
    // GET: Sec-Fetch-Site same-origin or none (Safari before 16.4); Origin none or the shell's.
    for (const headers of [{ "Kartka-Request": "links" }, SAME, { ...SAME, Origin: ORIGIN.shell }]) {
      expect((await send(AUTHOR, `/open/${id}`, { headers })).status, JSON.stringify(headers)).toBe(200);
    }
    // POST: the shell's Origin, with Sec-Fetch-Site same-origin or none.
    const create = { op: "create", person: "Ann", level: "view" };
    const plain = post(create);
    const { "Sec-Fetch-Site": _site, ...noSite } = plain.headers;
    expect((await send(AUTHOR, `/open/${id}`, { ...plain, headers: noSite })).status).toBe(200);
    const refused: Record<string, string>[] = [
      { ...SAME, "Sec-Fetch-Site": "same-site" },
      { ...SAME, "Sec-Fetch-Site": "cross-site" },
      { ...SAME, "Sec-Fetch-Site": "none" },
      { ...SAME, Origin: ORIGIN.content },
      { ...SAME, Origin: "https://evil.example" },
      { ...SAME, Origin: "null" },
    ];
    for (const headers of refused) {
      const { deps, calls } = recording();
      expectPlain404(await send(AUTHOR, `/open/${id}`, { headers }, deps), `GET ${JSON.stringify(headers)}`);
      expect(calls).toEqual([]);
    }
    const { Origin: _origin, ...noOrigin } = plain.headers;
    for (const headers of [
      noOrigin,
      { ...plain.headers, Origin: "null" },
      { ...plain.headers, Origin: ORIGIN.content },
      { ...plain.headers, Origin: "https://evil.example" },
      { ...plain.headers, "Sec-Fetch-Site": "same-site" },
      { ...plain.headers, "Sec-Fetch-Site": "cross-site" },
    ]) {
      const { deps, calls } = recording();
      expectPlain404(await send(AUTHOR, `/open/${id}`, { ...plain, headers }, deps), `POST ${JSON.stringify(headers)}`);
      expect(calls).toEqual([]);
    }
  });

  it("refuses a bad POST before any DO: the framing, the JSON, the op, the keys and the reasons of link_create", async () => {
    const { id } = await publish(AUTHOR, "Bodies");
    const at = `/open/${id}`;
    type Case = [ReturnType<typeof post>, number, Record<string, unknown>];
    const cases: Case[] = [
      [
        post({ op: "create", person: "Ann", level: "view" }, { "Content-Type": "text/plain" }),
        415,
        { error: "invalid", reason: "application/json" },
      ],
      [post("x".repeat(LINKS_BODY_MAX + 1)), 413, { error: "too_large", field: "body" }],
      [
        post({ op: "create", person: "Ann", level: "view" }, { "Content-Length": "12x" }),
        400,
        { error: "invalid", field: "body", reason: "Content-Length" },
      ],
      [
        post({ op: "create", person: "Ann", level: "view" }, { "Content-Length": "3" }),
        400,
        { error: "invalid", field: "body", reason: "Content-Length" },
      ],
      [post("{"), 400, { error: "invalid", field: "body", reason: "a JSON object" }],
      [post("[]"), 400, { error: "invalid", field: "body", reason: "a JSON object" }],
      [
        post({ person: "Ann", level: "view" }),
        400,
        { error: "invalid", field: "op", reason: '"create", "revoke" or "extend"' },
      ],
      [
        post({ op: "delete", link_id: "Ab3_x-Z9" }),
        400,
        { error: "invalid", field: "op", reason: '"create", "revoke" or "extend"' },
      ],
      [
        post({ op: "create", person: "Ann", level: "view", url: "x" }),
        400,
        { error: "invalid", field: "body", reason: "op, person, level and expires_in (optional) only" },
      ],
      [
        post({ op: "revoke", link_id: "Ab3_x-Z9", person: "x" }),
        400,
        { error: "invalid", field: "body", reason: "op and link_id only" },
      ],
      [
        post({ op: "revoke", link_id: "bad" }),
        400,
        { error: "invalid", field: "link_id", reason: "a link_id of the list" },
      ],
      [
        post({ op: "create", person: "", level: "view" }),
        400,
        { error: "invalid", field: "person", reason: PERSON_REASON },
      ],
      [
        post({ op: "create", person: "Ann\u202e", level: "view" }),
        400,
        { error: "invalid", field: "person", reason: PERSON_CONTROL_REASON },
      ],
      [
        post({ op: "create", person: "Ann\ud800", level: "view" }),
        400,
        { error: "invalid", field: "person", reason: PERSON_UTF16_REASON },
      ],
      [
        post({ op: "create", person: "Ann", level: "owner" }),
        400,
        { error: "invalid", field: "level", reason: LEVEL_REASON },
      ],
      [
        post({ op: "create", person: "Ann", level: "view", expires_in: 59 }),
        400,
        { error: "invalid", field: "expires_in", reason: EXPIRES_REASON },
      ],
      [
        post({ op: "create", person: "Ann", level: "view", expires_in: 366 * 86400 + 1 }),
        400,
        { error: "invalid", field: "expires_in", reason: EXPIRES_REASON },
      ],
      [
        post({ op: "create", person: "Ann", level: "view", expires_in: null }),
        400,
        { error: "invalid", field: "expires_in", reason: EXPIRES_REASON },
      ],
      // An extend (decision 122): the keys, the link id, then expires_in (required: a step or null) and from.
      [
        post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: 86_400, person: "x" }),
        400,
        { error: "invalid", field: "body", reason: "op, link_id, expires_in and from (optional) only" },
      ],
      [
        post({ op: "extend", link_id: "bad", expires_in: 86_400 }),
        400,
        { error: "invalid", field: "link_id", reason: "a link_id of the list" },
      ],
      ...[undefined, 3600, 86_401, 86_400.5, -86_400, 0, 366 * 86_400, "86400", true, [86_400], {}].map(
        (v): Case => [
          post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: v }),
          400,
          { error: "invalid", field: "expires_in", reason: EXTEND_REASON },
        ],
      ),
      // 1e400 parses as Infinity; a number this long is no step either.
      [
        post('{"op":"extend","link_id":"Ab3_x-Z9","expires_in":1e400}'),
        400,
        { error: "invalid", field: "expires_in", reason: EXTEND_REASON },
      ],
      ...[null, "later", "Now", 0].map(
        (v): Case => [
          post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: 86_400, from: v }),
          400,
          { error: "invalid", field: "from", reason: FROM_REASON },
        ],
      ),
      [
        post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: null, from: "now" }),
        400,
        { error: "invalid", field: "from", reason: FROM_REASON },
      ],
    ];
    for (const [init, status, body] of cases) {
      const { deps, calls } = recording();
      const got = await send(AUTHOR, at, init, deps);
      const what = `${init.body.slice(0, 60)} ${JSON.stringify(body)}`;
      expect(got.status, what).toBe(status);
      expectJson(got, what);
      expect(got.body, what).toEqual(body);
      expect(calls, what).toEqual([]);
    }
    // No Content-Length: 411.
    const { "Content-Length": _len, ...noLength } = post({}).headers;
    const req = new Request(`${ORIGIN.shell}${at}`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": jwts[AUTHOR]!, ...noLength },
      body: new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("{}")), c.close()) }),
    });
    expect((await handleAccessGate(req, ACCESS_ENV, recording().deps)).status).toBe(411);
  });

  it("the slot: a full one is 429 with Retry-After: 60 and no link method; it comes after the member check", async () => {
    const { id } = await publish(AUTHOR, "Slot");
    const { deps, calls } = recording({ slot: async () => false });
    for (const init of [
      { headers: SAME },
      post({ op: "create", person: "Ann", level: "view" }),
      post({ op: "extend", link_id: "Ab3_x-Z9", expires_in: 86_400 }),
    ]) {
      calls.length = 0;
      const got = await send(AUTHOR, `/open/${id}`, init, deps);
      expect(got.status).toBe(429);
      expectJson(got, "429");
      expect(got.body).toEqual({ error: "rate_limited" });
      expect(got.headers.get("Retry-After")).toBe("60");
      expect(calls).toEqual([`${id}:getMemberByEmail`]);
    }
  });

  it("maps the DO's refusals: the cap 413 with a reason and no field, the trash 410, a DO that throws 502", async () => {
    const { id, client } = await publish(AUTHOR, "Caps");
    const now = Date.now();
    await insertLinks(
      id,
      Array.from(
        { length: SHARE_LINKS_WORKING_MAX },
        (_, i) => [`w${String(i).padStart(7, "0")}`, `W${i}`, null, null, now - 1000 + i] as const,
      ).map((r) => [...r]),
    );
    const full = await send(AUTHOR, `/open/${id}`, post({ op: "create", person: "One more", level: "view" }));
    expect(full.status).toBe(413);
    expect(full.body).toEqual({ error: "too_large", reason: "at most 100 working links; revoke one first" });
    const list = await send(AUTHOR, `/open/${id}`, { headers: SAME });
    expect(list.body).toMatchObject({
      working: SHARE_LINKS_WORKING_MAX,
      working_max: SHARE_LINKS_WORKING_MAX,
      ended: 0,
    });
    // A revoke frees a place.
    expect((await send(AUTHOR, `/open/${id}`, post({ op: "revoke", link_id: "w0000000" }))).status).toBe(200);
    expect((await send(AUTHOR, `/open/${id}`, post({ op: "create", person: "One more", level: "view" }))).status).toBe(
      200,
    );
    // The trash: a member hears why.
    await client.ok("kartka_trash", { ref: id });
    for (const init of [
      { headers: SAME },
      post({ op: "create", person: "Late", level: "view" }),
      post({ op: "revoke", link_id: "w0000001" }),
    ]) {
      const got = await send(AUTHOR, `/open/${id}`, init);
      expect(got.status).toBe(410);
      expect(got.body).toEqual({ error: "trashed" });
    }
    // A DO that throws after the member check.
    const broken = realDeps({
      artifact: (x) =>
        ({
          getMemberByEmail: async () => artifactStub(env.ARTIFACT, x).getMemberByEmail(AUTHOR),
          listLinks: async () => {
            throw new Error("down");
          },
        }) as never,
    });
    const down = await send(AUTHOR, `/open/${id}`, { headers: SAME }, broken);
    expect(down.status).toBe(502);
    expectJson(down, "502");
    expect(down.body).toEqual({ error: "unavailable" });
  });

  it("U3's owner table: a row for each Fault of the link request, today's answers; a code it does not know is not_found", async () => {
    // A row missing fails the typecheck; so does one of a fault the link request never meets (a named part of the union).
    const { slot: _s, ...short } = LINKS_ANSWERS;
    // @ts-expect-error the owner table without `slot`
    const table: typeof LINKS_ANSWERS = short;
    expect(table).not.toHaveProperty("slot");
    // @ts-expect-error the owner table has no `conflict`
    expect(LINKS_ANSWERS.conflict).toBeUndefined();
    expect(Object.keys(LINKS_ANSWERS)).toEqual([
      "not_found",
      "revoked",
      "expired",
      "trashed",
      "forbidden",
      "invalid",
      "too_large",
      "slot",
      "unavailable",
    ]);
    const { id } = await publish(AUTHOR, "Table");
    const refusing = (error: string): CoreDeps =>
      realDeps({
        artifact: (x) =>
          ({
            getMemberByEmail: async () => artifactStub(env.ARTIFACT, x).getMemberByEmail(AUTHOR),
            listLinks: async () => ({ ok: false, error }),
          }) as never,
      });
    for (const [error, status, body] of [
      ["not_found", 404, { error: "not_found" }],
      ["revoked", 410, { error: "revoked" }],
      ["expired", 410, { error: "expired" }],
      ["trashed", 410, { error: "trashed" }],
      ["forbidden", 403, { error: "forbidden" }],
      ["invalid", 400, { error: "invalid" }],
      ["too_large", 413, { error: "too_large", reason: "at most 100 working links; revoke one first" }],
      ["dummy_fault", 404, { error: "not_found" }],
    ] as const) {
      const got = await send(AUTHOR, `/open/${id}`, { headers: SAME }, refusing(error));
      expect([got.status, got.body], error).toEqual([status, body]);
      expectJson(got, error);
      expect(got.headers.get("Retry-After"), error).toBeNull();
    }
  });

  it("the panel's own client (apps/shell/src/share/links.ts) passes the route: list, create Never, revoke, extend +7 days, an end from now", async () => {
    const DAY = 86_400_000;
    const { id } = await publish(AUTHOR, "Panel client");
    const seen: { method: string; body: unknown }[] = [];
    // The browser's part of the request: the Access session, the fetch metadata, the Origin of a POST and its length.
    // The client's own options (credentials, cache, redirect, referrerPolicy) stay in the browser; they are checked.
    const fetchFn: LinksFetch = async (path, init) => {
      expect([init.credentials, init.cache, init.redirect, init.referrerPolicy]).toEqual([
        "same-origin",
        "no-store",
        "manual",
        "strict-origin",
      ]);
      const headers: Record<string, string> = {
        "Cf-Access-Jwt-Assertion": jwts[AUTHOR]!,
        "Sec-Fetch-Site": "same-origin",
        ...init.headers,
      };
      if (init.body !== undefined) {
        headers["Origin"] = ORIGIN.shell;
        headers["Content-Length"] = String(new TextEncoder().encode(init.body).byteLength);
      }
      seen.push({ method: init.method, body: init.body === undefined ? null : JSON.parse(init.body) });
      const req = new Request(`${ORIGIN.shell}${path}`, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
      });
      return handleAccessGate(req, ACCESS_ENV, recording().deps);
    };
    const api = linksApi(fetchFn, `/open/${id}`);
    expect(await api.list()).toEqual({ ok: true, links: [], ended_more: false, working_max: SHARE_LINKS_WORKING_MAX });
    // Never: no expires_in.
    const never = await api.create({ person: "Dasha", level: "data" });
    if (!never.ok) throw new Error(JSON.stringify(never));
    expect(never.link).toMatchObject({ person: "Dasha", level: "data" });
    expect(never.link.expires_at).toBeUndefined();
    const week = await api.create({ person: "Ann", level: "view", expires_in: 7 * 86_400 });
    if (!week.ok) throw new Error(JSON.stringify(week));
    // Extend +7 days: on the link's end; the same url.
    const plus = await api.extend({ link_id: week.link.link_id, expires_in: 604_800 });
    if (!plus.ok) throw new Error(JSON.stringify(plus));
    expect(Date.parse(plus.link.expires_at!)).toBe(Date.parse(week.link.expires_at!) + 7 * DAY);
    expect(plus.link.url).toBe(week.link.url);
    // Add an end to the link with none: from now.
    const t = Date.now();
    const end = await api.extend({ link_id: never.link.link_id, expires_in: 86_400, from: "now" });
    if (!end.ok) throw new Error(JSON.stringify(end));
    expect(Date.parse(end.link.expires_at!)).toBeGreaterThanOrEqual(Math.floor((t + DAY - 5_000) / 1000) * 1000);
    expect(Date.parse(end.link.expires_at!)).toBeLessThanOrEqual(t + DAY + 5_000);
    // The client's steps are the route's; +30 days on that end.
    expect([...PANEL_STEPS]).toEqual([...EXTEND_STEPS_S]);
    const month = await api.extend({ link_id: never.link.link_id, expires_in: 2_592_000 });
    if (!month.ok) throw new Error(JSON.stringify(month));
    expect(Date.parse(month.link.expires_at!)).toBe(Date.parse(end.link.expires_at!) + 30 * DAY);
    // No end again, then revoke; a second extend of the revoked link is the route's 404 JSON.
    expect((await api.extend({ link_id: never.link.link_id, expires_in: null })).ok).toBe(true);
    const revoked = await api.revoke(week.link.link_id);
    if (!revoked.ok) throw new Error(JSON.stringify(revoked));
    expect(revoked.link.revoked_at).toEqual(expect.any(String));
    expect(revoked.link.url).toBeUndefined();
    expect(await api.extend({ link_id: week.link.link_id, expires_in: 86_400 })).toEqual({
      ok: false,
      error: "unavailable",
      status: 404,
    });
    // A stale row: +1 day on the link that has no end now is the DO's `from`.
    expect(await api.extend({ link_id: never.link.link_id, expires_in: 86_400 })).toEqual({
      ok: false,
      error: "invalid",
      field: "from",
      reason: FROM_REASON,
    });
    // The list: one working link (with its url), one ended.
    const list = await api.list();
    if (!list.ok) throw new Error(JSON.stringify(list));
    expect(list.links.map((l) => [l.person, typeof l.url])).toEqual([
      ["Dasha", "string"],
      ["Ann", "undefined"],
    ]);
    expect(list.ended_more).toBe(false);
    expect(seen.map((s) => s.body)).toEqual([
      null,
      { op: "create", person: "Dasha", level: "data" },
      { op: "create", person: "Ann", level: "view", expires_in: 604_800 },
      { op: "extend", link_id: week.link.link_id, expires_in: 604_800 },
      { op: "extend", link_id: never.link.link_id, expires_in: 86_400, from: "now" },
      { op: "extend", link_id: never.link.link_id, expires_in: 2_592_000 },
      { op: "extend", link_id: never.link.link_id, expires_in: null },
      { op: "revoke", link_id: week.link.link_id },
      { op: "extend", link_id: week.link.link_id, expires_in: 86_400 },
      { op: "extend", link_id: never.link.link_id, expires_in: 86_400 },
      null,
    ]);
    // An ended Access session: the client asks with redirect "manual", so the browser gives an opaque redirect.
    const ended = linksApi(
      async () => ({ status: 0, type: "opaqueredirect", headers: new Headers(), json: async () => null }),
      `/open/${id}`,
    );
    expect(await ended.list()).toEqual({ ok: false, error: "session" });
    // A stranger's session: the route's plain 404 is the session's end, as for the token request.
    const stranger = linksApi(async (path, init) => {
      const headers = { "Cf-Access-Jwt-Assertion": jwts[STRANGER]!, "Sec-Fetch-Site": "same-origin", ...init.headers };
      return handleAccessGate(
        new Request(`${ORIGIN.shell}${path}`, { method: init.method, headers }),
        ACCESS_ENV,
        recording().deps,
      );
    }, `/open/${id}`);
    expect(await stranger.list()).toEqual({ ok: false, error: "session" });
  });

  it("through the Worker itself, with the real binding: the list passes, and a POST with no Origin is 404", async () => {
    const { id } = await publish(AUTHOR, "Worker");
    const jwt = await signAccess(AUTHOR);
    const res = await exports.default.fetch(
      new Request(`${ORIGIN.shell}/open/${id}`, { headers: { "Cf-Access-Jwt-Assertion": jwt, ...SAME } }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await res.json()).toMatchObject({ links: [], working: 0, ended: 0 });
    const { Origin: _o, ...noOrigin } = post({ op: "create", person: "Ann", level: "view" }).headers;
    const bad = await exports.default.fetch(
      new Request(`${ORIGIN.shell}/open/${id}`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": jwt, ...noOrigin },
        body: JSON.stringify({ op: "create", person: "Ann", level: "view" }),
      }),
    );
    expect(bad.status).toBe(404);
    await bad.body?.cancel();
    // Without the Access assertion nothing answers but 401.
    const anon = await exports.default.fetch(new Request(`${ORIGIN.shell}/open/${id}`, { headers: SAME }));
    expect(anon.status).toBe(401);
    await anon.body?.cancel();
  });
});

describe("the share panel's open count (item B26): GET /open/<id> with `Kartka-Request: opens`", () => {
  /** The headers that the panel's own same-origin fetch of the count sends (links.ts linksInit with OPENS_REQUEST_VALUE). */
  const OPENS = { "Kartka-Request": "opens", "Sec-Fetch-Site": "same-origin" } as const;
  /** One event of the opens log: a minute ago, by socket, from SK, unless it says otherwise. */
  const open = (over: Partial<OpenEvent> & Pick<OpenEvent, "id">): OpenEvent => ({
    at: Date.now() - 60_000,
    via: "ws",
    subject: "link",
    person: "Ann",
    country: "SK",
    ...over,
  });
  const linkOf = async (client: McpClient, id: ArtifactId, person: string): Promise<string> =>
    (await client.ok("link_create", { ref: id, person, level: "view" }))["link_id"] as string;

  it("each link's opens of this card by link_id (link_log's row of the link); one DO request, one slot, one query; ids and numbers only", async () => {
    const { id, client } = await publish(AUTHOR, "Counts");
    const ann = await linkOf(client, id, "Ann");
    const bob = await linkOf(client, id, "Bob");
    await linkOf(client, id, "Cid");
    const { deps, calls, slots } = recording();
    deps.opensFake.events = [
      open({ id: ann }),
      open({ id: ann, country: "DE" }),
      open({ id: ann, via: "data.json", country: null }),
      open({ id: ann, via: "chat" }),
      open({ id: bob, via: "agent", person: "Bob" }),
      // Through card X: the id is X's link (4.11 item 10); a member with a mid like Ann's link id; no link id.
      open({ id: bob, person: "Bob", from: "k3x9qv7m2p4a" as ArtifactId }),
      open({ id: ann, subject: "member", person: "links-author" }),
      open({ id: "short" }),
    ];
    const got = await send(AUTHOR, `/open/${id}`, { headers: OPENS }, deps);
    expect(got.status).toBe(200);
    expectJson(got, "opens");
    // Cid's link never opened: no key (0).
    expect(got.body).toEqual({ opens: { [ann]: 4, [bob]: 1 } });
    expect(got.text).toBe(JSON.stringify(got.body));
    expect(got.text).not.toContain("@");
    expect(got.text).not.toContain("Ann");
    expect(got.text).not.toContain("country");
    // The member's access (one DO request), one slot of the member's links budget, one summary query of this card.
    expect(calls).toEqual([`${id}:resolveAccess`]);
    const mid = (await artifactStub(env.ARTIFACT, id).getMemberByEmail(AUTHOR))!.mid;
    expect(slots).toEqual([`${id}:k:m:${mid}`]);
    expect(deps.opensFake.calls).toEqual([{ artifactId: id, opts: { summary: true } }]);
    // The editor asks as the author does.
    await client.ok("member", { ref: id, email: EDITOR });
    const ed = recording();
    ed.deps.opensFake.events = deps.opensFake.events;
    expect((await send(EDITOR, `/open/${id}`, { headers: OPENS }, ed.deps)).status).toBe(200);
  });

  it("cached briefly: for LINK_OPENS_CACHE_MS the card's copy answers with no query; then one query again; each card its own", async () => {
    const { id, client } = await publish(AUTHOR, "Cached");
    const other = await publish(AUTHOR, "Cached too");
    const ann = await linkOf(client, id, "Ann");
    let t = Date.now();
    const { deps } = recording({ now: () => t });
    deps.opensFake.events = [open({ id: ann })];
    const ask = async (card: ArtifactId = id) => (await send(AUTHOR, `/open/${card}`, { headers: OPENS }, deps)).body;
    expect(await ask()).toEqual({ opens: { [ann]: 1 } });
    await Promise.all(deps.deferred);
    deps.opensFake.events.push(open({ id: ann, country: "DE" }));
    t += LINK_OPENS_CACHE_MS - 1;
    expect(await ask()).toEqual({ opens: { [ann]: 1 } });
    expect(deps.opensFake.calls).toHaveLength(1);
    // Another card has no copy yet: its own query (the fake's log is one for every card).
    expect(await ask(other.id)).toEqual({ opens: { [ann]: 2 } });
    expect(deps.opensFake.calls.map((c) => c.artifactId)).toEqual([id, other.id]);
    t += 1;
    expect(await ask()).toEqual({ opens: { [ann]: 2 } });
    expect(deps.opensFake.calls.map((c) => c.artifactId)).toEqual([id, other.id, id]);
  });

  it("the cut: a summary of OPENS_GROUPS_MAX groups gives no count, `opens: null` (link_log's cut)", async () => {
    const { id, client } = await publish(AUTHOR, "Cut");
    const ann = await linkOf(client, id, "Ann");
    const { deps } = recording();
    deps.opensFake.events = Array.from({ length: OPENS_GROUPS_MAX + 1 }, (_, i) => open({ id: ann, country: `C${i}` }));
    const got = await send(AUTHOR, `/open/${id}`, { headers: OPENS }, deps);
    expect([got.status, got.text]).toEqual([200, '{"opens":null}']);
    expectJson(got, "cut");
  });

  it("refusals: a non-member is the plain 404 with no slot and no query; a full slot 429; a failing log 502, kept nowhere; the trash 410", async () => {
    const a = await publish(AUTHOR, "A");
    const b = await publish(OTHER, "B");
    for (const [email, id] of [
      [AUTHOR, b.id],
      [STRANGER, a.id],
      [OTHER, a.id],
    ] as const) {
      const { deps, calls, slots } = recording();
      expectPlain404(await send(email, `/open/${id}`, { headers: OPENS }, deps), `${email} ${id}`);
      expect(calls).toEqual([`${id}:resolveAccess`]);
      expect(slots).toEqual([]);
      expect(deps.opensFake.calls).toEqual([]);
    }
    const full = recording({ slot: async () => false });
    const rated = await send(AUTHOR, `/open/${a.id}`, { headers: OPENS }, full.deps);
    expect([rated.status, rated.body, rated.headers.get("Retry-After")]).toEqual([
      429,
      { error: "rate_limited" },
      "60",
    ]);
    expectJson(rated, "429");
    expect(full.deps.opensFake.calls).toEqual([]);
    let asked = 0;
    const down = recording({
      opens: {
        list: async () => [],
        summary: async () => {
          asked++;
          throw new Error("test: the opens log is down");
        },
      },
    });
    const failed = await send(AUTHOR, `/open/${a.id}`, { headers: OPENS }, down.deps);
    expect([failed.status, failed.body, asked]).toEqual([502, { error: "unavailable" }, 1]);
    expectJson(failed, "502");
    await Promise.all(down.deps.deferred);
    // Nothing was kept: the next ask queries the log.
    const next = recording();
    expect((await send(AUTHOR, `/open/${a.id}`, { headers: OPENS }, next.deps)).body).toEqual({ opens: {} });
    expect(next.deps.opensFake.calls).toHaveLength(1);
    await Promise.all(next.deps.deferred);
    // The trash: the member hears why, as for the list, before the card's copy.
    await a.client.ok("kartka_trash", { ref: a.id });
    const trashed = recording();
    const gone = await send(AUTHOR, `/open/${a.id}`, { headers: OPENS }, trashed.deps);
    expect([gone.status, gone.body]).toEqual([410, { error: "trashed" }]);
    expect(trashed.slots).toEqual([]);
    expect(trashed.deps.opensFake.calls).toEqual([]);
  });

  it("the list GET's guards: no ?via=, GET only, the shell's own page; else the plain 404 and no DO", async () => {
    const { id } = await publish(AUTHOR, "Guards");
    const other = await publish(AUTHOR, "Guards too");
    for (const headers of [{ "Kartka-Request": "opens" }, OPENS, { ...OPENS, Origin: ORIGIN.shell }]) {
      expect((await send(AUTHOR, `/open/${id}`, { headers })).status, JSON.stringify(headers)).toBe(200);
    }
    const cases: [string, Parameters<typeof send>[2]][] = [
      [`/open/${id}?via=${other.id}`, { headers: OPENS }],
      [`/open/${id}`, { method: "HEAD", headers: OPENS }],
      [
        `/open/${id}`,
        {
          ...post({ op: "create", person: "Ann", level: "view" }),
          headers: { ...post({}).headers, "Kartka-Request": "opens" },
        },
      ],
      [`/open/${id}`, { method: "PUT", headers: OPENS, body: "{}" }],
      [`/open/${id}`, { headers: { ...OPENS, "Kartka-Request": "Opens" } }],
      ...[
        { ...OPENS, "Sec-Fetch-Site": "same-site" },
        { ...OPENS, "Sec-Fetch-Site": "cross-site" },
        { ...OPENS, "Sec-Fetch-Site": "none" },
        { ...OPENS, Origin: ORIGIN.content },
        { ...OPENS, Origin: "https://evil.example" },
        { ...OPENS, Origin: "null" },
      ].map((headers): [string, Parameters<typeof send>[2]] => [`/open/${id}`, { headers }]),
    ];
    for (const [path, init] of cases) {
      const { deps, calls } = recording();
      const got = await send(AUTHOR, path, init, deps);
      const what = `${init?.method ?? "GET"} ${path} ${JSON.stringify(init?.headers)}`;
      expect(got.status, what).toBe(404);
      if (init?.method !== "HEAD") expect(got.text, what).toBe("Not found");
      expect(calls, what).toEqual([]);
      expect(deps.opensFake.calls, what).toEqual([]);
    }
  });

  it("the list never reads the log: its answer stays as it was, with no query (the panel never waits for the count)", async () => {
    const { id, client } = await publish(AUTHOR, "Lazy");
    await linkOf(client, id, "Ann");
    let asked = 0;
    const { deps } = recording({
      opens: {
        list: async () => (asked++, []),
        summary: async () => (asked++, []),
      },
    });
    const got = await send(AUTHOR, `/open/${id}`, { headers: SAME }, deps);
    expect(got.status).toBe(200);
    expect(Object.keys(got.body ?? {})).toEqual(["links", "working", "working_max", "ended"]);
    expect(Object.keys((got.body!["links"] as object[])[0]!)).toEqual([
      "link_id",
      "person",
      "level",
      "created_at",
      "url",
    ]);
    expect(asked).toBe(0);
    expect(deps.deferred).toEqual([]);
  });

  it("the panel's own client asks it (links.ts opens): the counts by link_id; the cut as null; a refusal as the client's error", async () => {
    const { id, client } = await publish(AUTHOR, "McpClient opens");
    const ann = await linkOf(client, id, "Ann");
    let deps = recording().deps;
    const fetchFn: LinksFetch = async (path, init) => {
      expect(init).toEqual({ ...linksInit(), headers: { "Kartka-Request": OPENS_REQUEST_VALUE } });
      const headers = { "Cf-Access-Jwt-Assertion": jwts[AUTHOR]!, "Sec-Fetch-Site": "same-origin", ...init.headers };
      return handleAccessGate(
        new Request(`${ORIGIN.shell}${path}`, { method: init.method, headers }),
        ACCESS_ENV,
        deps,
      );
    };
    const api = linksApi(fetchFn, `/open/${id}`);
    deps.opensFake.events = [open({ id: ann }), open({ id: ann, via: "agent" })];
    expect(await api.opens()).toEqual({ ok: true, opens: { [ann]: 2 } });
    // The cut; then a full slot. A fresh `now` each time, past the copy above.
    const later = (): number => Date.now() + 2 * LINK_OPENS_CACHE_MS;
    deps = recording({ now: later }).deps;
    deps.opensFake.events = Array.from({ length: OPENS_GROUPS_MAX }, (_, i) => open({ id: ann, country: `C${i}` }));
    expect(await api.opens()).toEqual({ ok: true, opens: null });
    deps = recording({ slot: async () => false }).deps;
    expect(await api.opens()).toEqual({ ok: false, error: "rate", retry_after: 60 });
    // An answer that is no count: the client's `unavailable`.
    const odd = (body: unknown) =>
      linksApi(async () => ({ status: 200, headers: new Headers(), json: async () => body }), `/open/${id}`);
    for (const body of [
      {},
      { opens: [] },
      { opens: { [ann]: -1 } },
      { opens: { [ann]: 1.5 } },
      { opens: { [ann]: "1" } },
      { opens: "x" },
    ]) {
      expect(await odd(body).opens(), JSON.stringify(body)).toEqual({ ok: false, error: "unavailable", status: 200 });
    }
  });
});
