// smoke's owner checks (scripts/smoke/checks/owner.ts) against a fake of the owner routes. The fake's statuses and
// headers are the recorded answers of the real Worker (apps/core/test/routes/golden/open.*.txt, recorded with the
// example config, whose hosts smoke's profiles name under KARTKA_CONFIG=kartka.config.example.json); its bodies follow
// the same shapes. So the checks pass against what the Worker answers, fail on each drift a test below makes, and
// print no token either way.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as owner from "../smoke/checks/owner.ts";
import { makeCtx, type Check, type Ctx } from "../smoke/context.ts";
import { PROD } from "../smoke/profiles.ts";
import { Reporter } from "../smoke/report.ts";

type Answer = { status: number; headers: Record<string, string>; body: string };

/** The response of one case of a route golden: `< 200`, `< name: value` lines and `< body: ...`. */
function golden(file: string, name: string): Answer {
  const text = readFileSync(new URL(`../../apps/core/test/routes/golden/${file}`, import.meta.url), "utf8");
  const start = text.indexOf(`\n## ${name}\n`);
  if (start < 0) throw new Error(`${file}: no case "${name}"`);
  const end = text.indexOf("\n## ", start + 4);
  const lines = text
    .slice(start, end < 0 ? undefined : end)
    .split("\n")
    .filter((l) => l.startsWith("< "));
  const out: Answer = { status: Number(lines[0]?.slice(2)), headers: {}, body: "" };
  for (const l of lines.slice(1)) {
    const m = /^< ([a-z0-9-]+): (.*)$/.exec(l);
    if (m === null) continue;
    if (m[1] === "body") out.body = m[2] ?? "";
    else out.headers[m[1]!] = m[2]!;
  }
  return out;
}

const SIGN_IN = golden("open.page.txt", "the author: 302 to the signed-in address with the slug");
const CARD_PAGE = golden("shell-files.misc.txt", "/rtsf00000001");
const TOKEN = golden("open.token.txt", "same-origin: the author's token");
const PLAIN_404 = golden("open.token.txt", "Sec-Fetch-Site: cross-site (404)");
const LINKS = golden("open.links.txt", "list (author)");
const CREATED = golden("open.links.txt", "create: a data link for an hour (200)");
const LINKS_404 = golden("open.links.txt", "POST with Origin: null (plain 404)");

const ID = "smokecard001";
const SOURCE = "smokesource1";
const TARGET = "smoketarget1";
const MID = "Mid_0123";
const MAC = (n: number): string => `M${String(n).padStart(3, "0")}${"x".repeat(18)}`;

type FakeLink = {
  link_id: string;
  person: string;
  level: string;
  created: number;
  end: number | null;
  revoked: number | null;
  token: string;
};

/** Changes a test makes to the fake, each one drift the checks must catch. */
type Drift = {
  noCoopOn404?: boolean;
  postFromElsewhere?: boolean;
  extendBy?: number;
  ttl?: number;
  tokenBody?: string;
  location?: string;
  slug?: string;
};

function fakeOwnerRoutes(drift: Drift = {}) {
  const now = (): number => Math.floor(Date.now() / 1000);
  let minted = 0;
  const links = new Map<string, FakeLink>();
  const add = (l: Omit<FakeLink, "token">): void =>
    void links.set(l.link_id, { ...l, token: `${l.link_id}.${MAC(++minted)}` });
  add({ link_id: "runlink1", person: "smoke", level: "data", created: now() - 60, end: null, revoked: now() - 5 });
  add({ link_id: "viewlnk1", person: "smoke-view", level: "view", created: now() - 50, end: null, revoked: null });
  const seen: { method: string; url: string; headers: Record<string, string> }[] = [];
  const iso = (s: number): string => new Date(s * 1000).toISOString().replace(".000", "");
  const working = (l: FakeLink): boolean => l.revoked === null && (l.end === null || l.end > now());
  const body = (l: FakeLink) => ({
    link_id: l.link_id,
    person: l.person,
    level: l.level,
    created_at: iso(l.created),
    ...(l.end === null ? {} : { expires_at: iso(l.end) }),
    ...(l.revoked === null ? {} : { revoked_at: iso(l.revoked) }),
    ...(working(l) ? { url: `${PROD.shell}/${ID}/${l.token}/` } : {}),
  });
  const reply = (a: Answer, text: string | null = a.body, status = a.status): Response => {
    const headers = { ...a.headers };
    if (drift.noCoopOn404 && status === 404) delete headers["cross-origin-opener-policy"];
    return new Response(text, { status, headers });
  };
  const plain = (a = PLAIN_404): Response => reply(a);
  const SHELL_HTML =
    '<!doctype html><html><head><script type="module" src="/shell.js"></script></head><body></body></html>';

  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const h = new Headers(init.headers);
    const method = init.method ?? "GET";
    seen.push({ method, url, headers: Object.fromEntries(h) });
    const data = /^\/([a-z0-9]{12})\/([^/]+)\/data\.json$/.exec(u.pathname);
    if (data) {
      const l = [...links.values()].find((x) => x.token === data[2]);
      return new Response(l && working(l) ? "{}" : '{"error":"not_found"}', { status: l && working(l) ? 200 : 404 });
    }
    // The card address (decision 128): the shell page, with no gate.
    if (u.origin === PROD.shell && u.pathname === `/${drift.slug ?? "smoke"}-${ID}` && method === "GET")
      return reply(CARD_PAGE, SHELL_HTML);
    const open = /^\/open\/([a-z0-9]{12})$/.exec(u.pathname);
    if (u.origin !== PROD.shell || open === null) return new Response(null, { status: 599 });
    if (h.get("cf-access-token") !== "aaaa.bbbb.cccc") return new Response("Unauthorized", { status: 401 });
    const id = open[1]!;
    const via = u.searchParams.get("via");
    const site = h.get("sec-fetch-site");
    const origin = h.get("origin");
    const fromShell = (write: boolean): boolean =>
      (site === null || site === "same-origin") &&
      (write ? origin === PROD.shell || drift.postFromElsewhere === true : origin === null || origin === PROD.shell);
    const ask = h.get("kartka-request");
    if (ask === "links") {
      if (via !== null || id !== ID) return plain(LINKS_404);
      const post = method === "POST";
      if ((!post && method !== "GET") || !fromShell(post)) return plain(LINKS_404);
      if (!post) {
        const all = [...links.values()];
        const answer = {
          links: all.map(body),
          working: all.filter(working).length,
          working_max: 100,
          ended: all.filter((l) => !working(l)).length,
        };
        return reply(LINKS, JSON.stringify(answer));
      }
      if (h.get("content-type") !== "application/json") return reply(CREATED, '{"error":"invalid"}', 415);
      const op = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (op["op"] === "create") {
        const link_id = `made${String(links.size).padStart(4, "0")}`;
        const end = op["expires_in"] === undefined ? null : now() + Number(op["expires_in"]);
        add({ link_id, person: String(op["person"]), level: String(op["level"]), created: now(), end, revoked: null });
        return reply(CREATED, JSON.stringify({ link: body(links.get(link_id)!) }));
      }
      const l = links.get(String(op["link_id"]));
      if (l === undefined) return reply(CREATED, '{"error":"not_found"}', 404);
      if (op["op"] === "extend") l.end = (l.end ?? now()) + (drift.extendBy ?? Number(op["expires_in"]));
      else if (op["op"] === "revoke") l.revoked ??= now();
      return reply(CREATED, JSON.stringify({ link: body(l) }));
    }
    if (method !== "GET" && method !== "HEAD") return plain();
    if (ask !== null) {
      if (ask !== "owner-token" || !fromShell(false)) return plain();
      const token = `o${MID}.${now() + (drift.ttl ?? 43_200)}.${MAC(++minted)}`;
      const answer = via === null ? { token, title: "Smoke", slug: "smoke" } : { token: `${via}~${token}` };
      return reply(TOKEN, drift.tokenBody ?? JSON.stringify(answer));
    }
    const signIn = reply(SIGN_IN, null);
    signIn.headers.set("location", drift.location ?? `${PROD.shell}/smoke-${id}`);
    return signIn;
  };
  return { fetch, seen, links };
}

async function run(checks: readonly Check[], drift: Drift = {}) {
  const fake = fakeOwnerRoutes(drift);
  const lines: string[] = [];
  const report = new Reporter(1000, (l) => lines.push(l));
  const c: Ctx = makeCtx({
    cfg: { shell: PROD.shell, content: PROD.content, mcp: PROD.shell },
    timeout: 1000,
    accessToken: "aaaa.bbbb.cccc",
    secrets: report.secrets,
    fetch: fake.fetch,
  });
  Object.assign(c.state, { id: ID, linkId: "runlink1", followSource: SOURCE, followTarget: TARGET });
  for (const check of checks) await report.check(check.name, () => check.run(c));
  const text = lines.join("\n");
  // No token, of any kind, in what was printed.
  expect(text).not.toMatch(/o[A-Za-z0-9_-]{8}\.\d+\./);
  expect(text).not.toMatch(/M\d{3}x{18}/);
  return { lines, text, fake, report };
}

const ALL = [owner.page, owner.token, owner.tokenRefused, owner.links, owner.writeRefused, owner.linkLifecycle];

describe("smoke's owner checks against the recorded answers of the owner routes", () => {
  it("pass, sending what the shell's page would", async () => {
    const { lines, fake, report } = await run(ALL);
    expect(lines.map((l) => l.replace(/ +\d+ ms {2}/, " <ms>  "))).toEqual([
      "PASS <ms>  owner: /open/<id> sends the member to the card address, which is the shell page, no-store: 302 to the card address, no-store, Vary Kartka-Request; there, 200, the shell headers, no agents line",
      expect.stringMatching(
        /^PASS <ms> {2}owner: the token request answers a 12-hour owner token, and one through via: o<mid>\.<exp>\.<mac>, 1[12]\.\d h left; with via, <source>~<owner token>$/,
      ),
      "PASS <ms>  owner: the token request from another site or origin, or with another value, is the plain 404: 6 refusals, each the plain 404 with COOP and no CORS header",
      "PASS <ms>  owner: the links list of the run's card: 2 links: 1 working of at most 100, 1 ended",
      "PASS <ms>  owner: a links POST from another origin or with none is the plain 404, and changes nothing: 404 for both; the list as before",
      "PASS <ms>  owner: a link for an hour, extended by a day, then revoked: link made0002: 1 h, then 1 day more, then revoked; its data.json 200, then 404",
    ]);
    expect(report.tally).toEqual({ pass: 6, fail: 0, soft: 0 });
    // Every request to /open carried the Access token; every write, the production shell's Origin and JSON.
    const opens = fake.seen.filter((r) => new URL(r.url).pathname.startsWith("/open/"));
    expect(opens.every((r) => r.headers["cf-access-token"] === "aaaa.bbbb.cccc")).toBe(true);
    const writes = opens.filter((r) => r.method === "POST" && r.headers["origin"] === PROD.shell);
    expect(writes.map((r) => r.headers["content-type"])).toEqual([
      "application/json",
      "application/json",
      "application/json",
    ]);
    expect(
      writes.every((r) => r.headers["sec-fetch-site"] === "same-origin" && r.headers["kartka-request"] === "links"),
    ).toBe(true);
    // The link the run made is revoked at the end: nothing it made stays working.
    expect([...fake.links.values()].filter((l) => l.person === "smoke-owner" && l.revoked === null)).toEqual([]);
  });

  it("fail when a refusal loses COOP", async () => {
    const { lines } = await run([owner.tokenRefused], { noCoopOn404: true });
    expect(lines[0]).toMatch(/^FAIL .*cross-site: cross-origin-opener-policy is missing, want "same-origin"$/);
  });

  it("fail when a write from another origin goes through", async () => {
    const { lines } = await run([owner.links, owner.writeRefused], { postFromElsewhere: true });
    expect(lines[1]).toMatch(/^FAIL .*another Origin: HTTP 200, want 404$/);
  });

  it("fail when extend moves the end by other than a day", async () => {
    const { lines } = await run([owner.linkLifecycle], { extendBy: 2 * 86_400 });
    expect(lines[0]).toMatch(/^FAIL .*extend moved the end by 172800 s, want 86400$/);
  });

  it("fail when /open sends the member elsewhere than the card address (decision 128)", async () => {
    for (const location of [
      "https://elsewhere.example/smoke-smokecard001",
      `${PROD.shell}/smoke-smokecard001?x=1`,
      `${PROD.shell}/open/smokecard001`,
      `${PROD.shell}/smoke-othercard001`,
      "/smoke-smokecard001",
    ]) {
      const { lines } = await run([owner.page], { location });
      expect(lines[0], location).toMatch(
        /^FAIL .*: the redirect (is not to the card address on the shell host|has no absolute location)$/,
      );
    }
  });

  it("fail on a token answer without a token, or with more than it, naming keys only", async () => {
    const empty = await run([owner.token], { tokenBody: "{}" });
    expect(empty.lines[0]).toMatch(/^FAIL .*: token answer keys \[\], want \[token, title, slug\]$/);
    const more = await run([owner.token], {
      tokenBody: JSON.stringify({ token: `o${MID}.1.${MAC(9)}`, title: "T", slug: "t", mid: MID }),
    });
    expect(more.lines[0]).toMatch(
      /^FAIL .*: token answer keys \[token, title, slug, mid\], want \[token, title, slug\]$/,
    );
    expect(more.text).not.toContain(MID);
  });

  it("fail when the owner token lives longer than 12 hours", async () => {
    const { lines } = await run([owner.token], { ttl: 48 * 3600 });
    expect(lines[0]).toMatch(/^FAIL .*the token ends in \d+ s, want about 43200$/);
  });
});

describe("the reporter's redaction", () => {
  it("hides every token shape, even one it was never told", () => {
    const r = new Reporter(1000, () => {});
    const mac = "AbCdEfGhIjKlMnOpQrStUv";
    expect(r.redact(`owner oMid_0123.1798117211.${mac} end`)).toBe("owner <token> end");
    expect(r.redact(`via smokesource1~oMid_0123.1798117211.${mac}`)).toBe("via smokesource1~<token>");
    expect(r.redact(`${PROD.shell}/smokecard001/viewlnk1.${mac}/`)).toBe(`${PROD.shell}/smokecard001/<token>/`);
    expect(r.redact(`${PROD.shell}/up/space01.secret-part`)).toBe(`${PROD.shell}/up/<token>`);
    // Hosts, ids and plain words stay.
    expect(r.redact(`${PROD.shell}/open/smokecard001 link made0002`)).toBe(
      `${PROD.shell}/open/smokecard001 link made0002`,
    );
  });
});
