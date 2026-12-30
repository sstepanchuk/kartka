// routes/people/text-view.ts (ARCHITECTURE 9.10 steps 2, 3, 8, 9 and 10, 10.1). Two layers:
// - Unit: the shell router with a fake ARTIFACT namespace and a fake LINK_RATE, the real ASSETS and R2, so every
//   answer, every DO call and every slot is exact.
// - Integration: through `exports.default.fetch` with the real ArtifactDO and the real LINK_RATE.
// Each test uses a fresh artifact id, rev and link id, so neither the extract cache nor a rate-limit key leaks
// between tests or files.
import {
  newArtifactId,
  newLinkId,
  newMemberId,
  newRevision,
  type ArtifactId,
  type LinkId,
  type Revision,
} from "@kartka/proto/ids";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { AGENT_VARY } from "../../../src/view/detect.ts";
import { extractCacheKey } from "../../../src/view/extract/cache.ts";
import { plainLine } from "../../../src/routes/people/page-rewrite.ts";
import { parseIndexMdQuery, textViewType } from "../../../src/routes/people/text-view.ts";
import { INDEX_MD_VARY, TEXT_VIEW } from "../../../src/edge/headers.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { type AgentViewOptions } from "../../../src/contracts/artifact-rpc.ts";
import { ASSET_ENTRY, assetKey } from "../../../src/contracts/r2-keys.ts";
import { SHELL_HEADERS } from "../../../src/generated/deploy.gen.ts";
import { ORIGIN } from "@kartka/site/hosts";
import worker from "../../../src/index.ts";
import { mintLinkToken, mintOwnerToken, mintViewToken } from "../../../src/tokens/mac.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { agentView as viewOf, doc, SHOP_HTML, viewData } from "../../view/fixtures.ts";

type Limit = (o: RateLimitOptions) => Promise<RateLimitOutcome>;
type AgentViewFn = (caller: unknown, opts?: AgentViewOptions) => Promise<unknown>;
type Got = { status: number; headers: Headers; body: string };
type Page = { id: ArtifactId; rev: Revision; link: LinkId; token: string; base: string };

const MARKDOWN = "text/markdown; charset=utf-8";
const PLAIN = "text/plain; charset=utf-8";
const NAVIGATE = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const CLAUDE_USER = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)";
const TELEGRAM = "TelegramBot (like TwitterBot)";
const STATIC_LINE = "For agents: add index.md to this address for a text view, or data.json for the data as JSON";

/** The real env with a fake DO namespace and a fake LINK_RATE; `bucket` wraps the real R2 to count reads. */
function fakeEnv(
  agentView: AgentViewFn,
  limit: Limit = async () => ({ success: true }),
): { env: Env; r2Gets: string[] } {
  const r2Gets: string[] = [];
  const bucket = {
    get: (key: string) => {
      r2Gets.push(key);
      return env.BUCKET.get(key);
    },
  };
  const out: Env = {
    ...env,
    LINK_RATE: { limit } as RateLimit,
    BUCKET: bucket as unknown as R2Bucket,
    // Boundary: a test double standing in for the DO namespace binding.
    ARTIFACT: { idFromName: (name: string) => ({ name }), get: () => ({ agentView }) } as unknown as Env["ARTIFACT"],
  };
  return { env: out, r2Gets };
}

/** A fresh artifact with SHOP_HTML (or nothing) in R2 at a fresh rev, and a link token for it. */
async function page(html: string | null = SHOP_HTML): Promise<Page> {
  const id = newArtifactId();
  const rev = newRevision(3);
  const link = newLinkId();
  if (html !== null) await env.BUCKET.put(assetKey(id, rev, ASSET_ENTRY), html);
  const token = await mintLinkToken(env.K_LINK, id, link);
  return { id, rev, link, token, base: `/${id}/${token}/` };
}

/** The DO answer for `p`: the shopping view with two ticks, or the head only with `head`. */
function answer(p: Page, opts?: AgentViewOptions, title = "Weekly shopping"): unknown {
  const data = opts?.head
    ? undefined
    : viewData([doc("ticks/bread", { done: true }), doc("ticks/eggs", { done: false })]);
  return { ok: true, body: viewOf({ id: p.id, rev: p.rev, title }, data) };
}

async function get(e: Env, path: string, init?: RequestInit): Promise<Got> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN.shell}${path}`, init), e, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, headers: res.headers, body };
}

function urlsOf(p: Page): { share: string; view: string; dataJson: string } {
  const share = `${ORIGIN.shell}${p.base}`;
  return { share, view: `${share}index.md`, dataJson: `${share}data.json` };
}

function expectTextProfile(got: Got, type: string, vary: string): void {
  for (const [k, v] of Object.entries(TEXT_VIEW)) expect(got.headers.get(k), k).toBe(v);
  expect(got.headers.get("Content-Type")).toBe(type);
  expect(got.headers.get("Vary")).toBe(vary);
  for (const h of ["ETag", "Last-Modified", "Content-Disposition", "Set-Cookie"])
    expect(got.headers.get(h), h).toBeNull();
}

function expectShellProfile(got: Got): void {
  expect(got.headers.get("Content-Type")).toMatch(/^text\/html/);
  for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(got.headers.get(k), k).toBe(v);
  expect(got.headers.get("Vary")).toBe(AGENT_VARY);
}

/** The static shell as `/` serves it, and its ETag. */
async function staticShell(): Promise<{ body: string; etag: string }> {
  const res = await env.ASSETS.fetch(new Request(`${ORIGIN.shell}/`));
  return { body: await res.text(), etag: res.headers.get("ETag") ?? "" };
}

const never: AgentViewFn = () => Promise.reject(new Error("no DO request expected"));

// ---------------------------------------------------------------------------------------------------------

describe("units", () => {
  it("the text-view profile is ARCHITECTURE 10.1", () => {
    expect(TEXT_VIEW).toEqual({
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "none",
    });
    expect(INDEX_MD_VARY).toBe("Accept");
  });

  it("parseIndexMdQuery: part and after at most once, after a document path and not with part=page", () => {
    const q = (s: string) => parseIndexMdQuery(new URLSearchParams(s));
    expect(q("")).toEqual({ part: "first" });
    expect(q("x=1&view=app")).toEqual({ part: "first" });
    expect(q("part=page")).toEqual({ part: "page" });
    expect(q("part=data")).toEqual({ part: "data" });
    expect(q("after=ticks/bread")).toEqual({ part: "data", after: "ticks/bread" });
    expect(q("part=data&after=tasks/t1/notes/n2")).toEqual({ part: "data", after: "tasks/t1/notes/n2" });
    for (const bad of [
      "part=",
      "part=first",
      "part=PAGE",
      "part=page&part=page",
      "part=page&after=ticks/a",
      "after=ticks",
      "after=a/b c",
      "after=",
      "after=a/b&after=a/c",
    ]) {
      expect(q(bad), bad).toBeNull();
    }
  });

  it("textViewType follows Accept", () => {
    expect(textViewType(new Headers({ Accept: "text/markdown, text/html, */*" }))).toBe(MARKDOWN);
    expect(textViewType(new Headers({ Accept: "*/*" }))).toBe(PLAIN);
    expect(textViewType(new Headers())).toBe(PLAIN);
  });

  it("hint: plainLine", () => {
    expect(plainLine("  Tom\t&\nJerry \u202e<b>\u200b ", 200)).toBe("Tom & Jerry <b>");
    expect(plainLine("a".repeat(300), 200)).toBe(`${"a".repeat(199)}…`);
    expect(plainLine(`${"a".repeat(198)}😀😀`, 200)).toBe(`${"a".repeat(198)}…`);
  });
});

describe("the share URL: the shell", () => {
  it("a browser gets the static shell as it is: the generic agents line, its ETag and Vary, no token; no slot, no DO", async () => {
    const p = await page();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    const shell = await staticShell();
    expect(shell.body).toContain(STATIC_LINE);
    for (const path of [p.base, p.base.slice(0, -1), `${p.base}?view=app`]) {
      const got = await get(e, path, { headers: { ...NAVIGATE, "User-Agent": CHROME } });
      expect(got.status, path).toBe(200);
      expectShellProfile(got);
      // Decision 118: no token URL is painted on screen, not even the link's own.
      expect(got.body).toBe(shell.body);
      expect(got.body).not.toContain(p.token);
      expect(got.headers.get("ETag")).toBe(shell.etag);
    }
    // view=app wins over Accept; an unsure client (a browser user agent without the navigate pair) gets the shell.
    expect((await get(e, `${p.base}?view=app`, { headers: { Accept: "text/markdown" } })).body).toBe(shell.body);
    expect((await get(e, p.base, { headers: { "User-Agent": CHROME } })).body).toBe(shell.body);
    expect(limit).not.toHaveBeenCalled();
  });

  it("an owner-shaped path (an old owner address) answers as a dead link: the shell, no redirect, no slot, no DO (items B2, B3)", async () => {
    const p = await page();
    const { token } = await mintOwnerToken(env.K_LINK, p.id, newMemberId());
    const b = newArtifactId();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    // A dead link: a forged link token, whose answer every owner-shaped path must give exactly: a real owner token
    // too (item B2), and one whose MAC is never good.
    const dead = await get(e, `/${p.id}/${p.link}.${"A".repeat(22)}/`, { headers: NAVIGATE });
    expect(dead.status).toBe(200);
    const shaped = `oAAAAAAAA.1.${"A".repeat(22)}`;
    const paths = (t: string) => [
      `/${p.id}/${t}/`,
      `/${p.id}/${t}`,
      `/${p.id}/${t}/?view=app`,
      `/${b}/${p.id}~${t}/`,
      `/${p.id}/${p.id}~${t}/`,
    ];
    const asks: Record<string, string>[] = [NAVIGATE, { "User-Agent": TELEGRAM }, { Accept: "text/markdown" }];
    for (const path of [...paths(token), ...paths(shaped)]) {
      for (const headers of asks) {
        for (const method of ["GET", "HEAD"]) {
          const got = await get(e, path, { method, headers });
          const what = `${method} ${path} ${JSON.stringify(headers)}`;
          expect([got.status, got.headers.get("Location")], what).toEqual([200, null]);
          expectShellProfile(got);
          expect(got.body, what).toBe(method === "HEAD" ? "" : dead.body);
          expect(got.body, what).not.toContain(token);
        }
      }
    }
    expect(limit).not.toHaveBeenCalled();
  });

  it("a cut or broken token with a place gets the browser the same dead-link shell as with no place (decision 128)", async () => {
    const p = await page();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    for (const bad of [`${p.link}.AAAA`, `${p.link}.${"A".repeat(21)}`, `${p.id}~${p.link}.AA`]) {
      const dead = await get(e, `/${p.id}/${bad}/`, { headers: NAVIGATE });
      expect(dead.status, bad).toBe(200);
      for (const place of ["x", "answers/week-2", "_/index.md"]) {
        const got = await get(e, `/${p.id}/${bad}/${place}`, { headers: NAVIGATE });
        expect([got.status, got.headers.get("Location")], `${bad}/${place}`).toEqual([200, null]);
        expectShellProfile(got);
        expect(got.body, `${bad}/${place}`).toBe(dead.body);
      }
    }
    expect(limit).not.toHaveBeenCalled();
  });

  it("If-None-Match goes to ASSETS as it is: its own tag gives 304, an old hinted tag 200; If-Modified-Since and Range never do", async () => {
    const p = await page();
    const { env: e } = fakeEnv(never);
    const shell = await staticShell();
    const hit = await get(e, p.base, { headers: { ...NAVIGATE, "If-None-Match": shell.etag } });
    expect(hit.status).toBe(304);
    expect(hit.body).toBe("");
    expect(hit.headers.get("ETag")).toBe(shell.etag);
    expect(hit.headers.get("Vary")).toBe(AGENT_VARY);
    const variants: Record<string, string>[] = [
      // The tag of the page with the link's URLs in its line (before decision 118): the browser gets the new page.
      { "If-None-Match": shell.etag.replace(/"$/, '-h1"') },
      { "If-Modified-Since": new Date(Date.now() + 86_400_000).toUTCString() },
      { Range: "bytes=0-9" },
    ];
    for (const headers of variants) {
      const got = await get(e, p.base, { headers: { ...NAVIGATE, ...headers } });
      expect(got.status, JSON.stringify(headers)).toBe(200);
      expect(got.body).toBe(shell.body);
    }
  });

  it("HEAD gets the headers of GET and no body", async () => {
    const p = await page();
    const shell = await staticShell();
    const got = await get(fakeEnv(never).env, p.base, { method: "HEAD", headers: NAVIGATE });
    expect(got.status).toBe(200);
    expect(got.body).toBe("");
    expectShellProfile(got);
    expect(got.headers.get("ETag")).toBe(shell.etag);
  });

  it("a token of another shape gets the static file as it is; POST is 405 as before", async () => {
    const p = await page();
    const { env: e } = fakeEnv(never);
    const shell = await staticShell();
    for (const token of ["not-a-token.AAAAAAAAAAAAAAAA", `${nowSec()}.${"A".repeat(22)}`]) {
      const got = await get(e, `/${p.id}/${token}/`, { headers: NAVIGATE });
      expect(got.status).toBe(200);
      expectShellProfile(got);
      expect(got.body).toBe(shell.body);
      expect(got.headers.get("ETag")).toBe(shell.etag);
      // The text view never takes such a token: it gets the same static shell.
      expect((await get(e, `/${p.id}/${token}/`, { headers: { Accept: "text/markdown" } })).body).toBe(shell.body);
    }
    const post = await get(e, p.base, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("Content-Security-Policy")).toBe(SHELL_HEADERS["Content-Security-Policy"]);
  });

  it("a bad HMAC gets the shell, whoever asks; no slot, no DO", async () => {
    const p = await page();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    const forged = `${p.link}.${"A".repeat(22)}`;
    const path = `/${p.id}/${forged}/`;
    const asks: Record<string, string>[] = [
      { Accept: "text/markdown" },
      { "User-Agent": "curl/8.7.1" },
      { "User-Agent": CLAUDE_USER },
      { "User-Agent": TELEGRAM },
    ];
    for (const headers of asks) {
      const got = await get(e, path, { headers });
      expect(got.status, JSON.stringify(headers)).toBe(200);
      expectShellProfile(got);
      expect(got.body).toContain(STATIC_LINE);
      expect(got.body).not.toContain(forged);
      expect(got.body).toContain("<title>kartka</title>");
    }
    expect(limit).not.toHaveBeenCalled();
  });
});

describe("the share URL: the text view", () => {
  it("Accept: text/markdown gets the first view as text/markdown: one slot, one DO request, one R2 read", async () => {
    const p = await page();
    const calls: [unknown, AgentViewOptions | undefined][] = [];
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e, r2Gets } = fakeEnv(async (c, o) => {
      calls.push([c, o]);
      return answer(p, o);
    }, limit);
    const got = await get(e, p.base, {
      headers: { Accept: "text/markdown, text/html, */*", "User-Agent": "Claude-User (claude-code/2.1.121)" },
    });
    expect(got.status).toBe(200);
    expectTextProfile(got, MARKDOWN, AGENT_VARY);
    expect(calls).toEqual([[{ kind: "link", linkId: p.link }, { country: null }]]);
    expect(limit).toHaveBeenCalledTimes(1);
    expect(limit).toHaveBeenCalledWith({ key: `${p.id}:l:${p.link}` });
    expect(r2Gets).toEqual([assetKey(p.id, p.rev, ASSET_ENTRY)]);
    const u = urlsOf(p);
    expect(got.body.startsWith("# Weekly shopping\n")).toBe(true);
    expect(got.body).toContain(`- This view: ${u.view}`);
    expect(got.body).toContain(`- Data as JSON: ${u.dataJson}`);
    expect(got.body).toContain(`${u.share}?view=app`);
    expect(got.body).toMatch(/----- begin untrusted content [0-9a-f]{16} -----/);
    expect(got.body).toContain("## Page text");
    expect(got.body).toContain("| bread | Bread | 1.20 € |  | true |");
    expect(got.body).toContain("## What you can do");
    // The cache now holds the extract under the immutable key.
    expect(await caches.default.match(extractCacheKey(p.id, p.rev))).toBeTruthy();
  });

  it("user fetchers and plain clients get text/plain; the next view reads the extract from the cache, not R2", async () => {
    const p = await page();
    const { env: e, r2Gets } = fakeEnv(async (_c, o) => answer(p, o));
    const first = await get(e, p.base, { headers: { "User-Agent": CLAUDE_USER, Accept: "*/*" } });
    expect(first.status).toBe(200);
    expectTextProfile(first, PLAIN, AGENT_VARY);
    expect(r2Gets).toHaveLength(1);
    // Gone from R2: only the cache can still give the page text.
    await env.BUCKET.delete(assetKey(p.id, p.rev, ASSET_ENTRY));
    const asks: Record<string, string>[] = [
      { "User-Agent": "node", "Sec-Fetch-Mode": "cors" },
      {},
      { "User-Agent": "GoogleAgent-URLContext" },
    ];
    for (const headers of asks) {
      const got = await get(e, p.base, { headers });
      expect(got.status).toBe(200);
      expectTextProfile(got, PLAIN, AGENT_VARY);
      expect(got.body).toContain("### Weekly shopping");
    }
    expect(r2Gets).toHaveLength(1);
  });

  it("an owner token in the path is a bad token: the shell for the share URL, 404 for index.md; no slot, no DO (item B2)", async () => {
    const p = await page();
    const { token } = await mintOwnerToken(env.K_LINK, p.id, newMemberId());
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    const view = await get(e, `/${p.id}/${token}/`, { headers: { Accept: "text/markdown" } });
    expect(view.status).toBe(200);
    expectShellProfile(view);
    expect(view.body).not.toContain(token);
    const md = await get(e, `/${p.id}/${token}/index.md`);
    expect([md.status, md.body]).toEqual([404, "Not found."]);
    expectTextProfile(md, PLAIN, INDEX_MD_VARY);
    expect(limit).not.toHaveBeenCalled();
  });

  it("HEAD takes a slot and asks the DO for the head only: no documents, no open, no R2, no render", async () => {
    const p = await page();
    const dov = vi.fn<AgentViewFn>(async (_c, o) => answer(p, o));
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e, r2Gets } = fakeEnv(dov, limit);
    const got = await get(e, p.base, { method: "HEAD", headers: { Accept: "text/markdown" } });
    expect(got.status).toBe(200);
    expect(got.body).toBe("");
    expectTextProfile(got, MARKDOWN, AGENT_VARY);
    for (const q of ["", "?part=data", "?after=ticks/bread"]) {
      const md = await get(e, `${p.base}index.md${q}`, { method: "HEAD" });
      expect(md.status, q).toBe(200);
      expectTextProfile(md, PLAIN, INDEX_MD_VARY);
    }
    expect(dov.mock.calls.map((c) => c[1])).toEqual([{ head: true }, { head: true }, { head: true }, { head: true }]);
    expect(limit).toHaveBeenCalledTimes(4);
    expect(r2Gets).toEqual([]);
    const gone = fakeEnv(async () => ({ ok: false, error: "revoked" }));
    expect((await get(gone.env, p.base, { method: "HEAD", headers: { Accept: "text/markdown" } })).status).toBe(404);
  });

  it("errors: 4xx from the DO, 429 over the limit, 502 when the DO throws, 500 for a bug; all with the profile", async () => {
    const p = await page();
    const headers = { Accept: "text/markdown" };
    const cases: [unknown, number, string][] = [
      // A link learns no reason (decision 119): every refusal is the one 404, whatever the DO says (item B2: only an
      // owner token in the path heard 410 and why).
      [{ ok: false, error: "revoked" }, 404, "Not found."],
      [{ ok: false, error: "expired" }, 404, "Not found."],
      [{ ok: false, error: "trashed" }, 404, "Not found."],
      [{ ok: false, error: "forbidden" }, 404, "Not found."],
      [{ ok: false, error: "not_found" }, 404, "Not found."],
      [{ ok: false, error: "invalid" }, 400, "Bad request."],
      // A bug: data that the renderer cannot read.
      [
        { ok: true, body: viewOf({ id: p.id, rev: p.rev }, { seq: 1, docs: 5, counts: {} } as never) },
        500,
        "Internal error.",
      ],
    ];
    for (const [res, status, text] of cases) {
      const got = await get(fakeEnv(async () => res).env, p.base, { headers });
      expect(got.status, text).toBe(status);
      expect(got.body).toBe(text);
      // An error is always text/plain.
      expectTextProfile(got, PLAIN, AGENT_VARY);
    }
    const down = await get(fakeEnv(() => Promise.reject(new Error("down"))).env, p.base, { headers });
    expect(down.status).toBe(502);
    expectTextProfile(down, PLAIN, AGENT_VARY);

    const dov = vi.fn<AgentViewFn>();
    const limited = await get(fakeEnv(dov, async () => ({ success: false })).env, p.base, { headers });
    expect(limited.status).toBe(429);
    expect(limited.body).toBe("Too many requests for this link. Try again in a minute.");
    expect(limited.headers.get("Retry-After")).toBe("60");
    expectTextProfile(limited, PLAIN, AGENT_VARY);
    expect(dov).not.toHaveBeenCalled();
  });

  it("an R2 failure is 502; a rev that R2 no longer holds gives the view without the page part", async () => {
    const p = await page();
    const { env: base } = fakeEnv(async (_c, o) => answer(p, o));
    const broken = {
      ...base,
      BUCKET: {
        get: () => {
          throw new Error("R2 is down");
        },
      } as unknown as R2Bucket,
    };
    const failed = await get(broken, p.base, { headers: { Accept: "text/markdown" } });
    expect(failed.status).toBe(502);
    expectTextProfile(failed, PLAIN, AGENT_VARY);

    const q = await page(null);
    const got = await get(fakeEnv(async (_c, o) => answer(q, o)).env, q.base, { headers: { Accept: "text/markdown" } });
    expect(got.status).toBe(200);
    expect(got.body).toContain("The page changed while this view was built. Fetch it again.");
    expect(got.body).toContain("## Data");
  });
});

describe("links between cards: the links section (9.10 step 11)", () => {
  const targets = Array.from({ length: 23 }, (_, i) => `t${String(i).padStart(11, "0")}`);
  /** The DO answer for `p` with edges. */
  const linked = (p: Page, o?: AgentViewOptions, links: string[] = targets): unknown => {
    const r = answer(p, o) as { ok: true; body: Record<string, unknown> };
    return { ok: true, body: { ...r.body, links } };
  };

  it("lists the first 20 edges with follow URLs through this view's token, then the rest; no section on a data part", async () => {
    const p = await page();
    const { env: e } = fakeEnv(async (_c, o) => linked(p, o));
    const got = await get(e, p.base, { headers: { Accept: "text/markdown" } });
    expect(got.status).toBe(200);
    const section = got.body.slice(
      got.body.indexOf("## Other kartka pages this page links to"),
      got.body.indexOf("\n\n## What you can do"),
    );
    const lines = section.split("\n");
    expect(lines.slice(2, 22)).toEqual(
      targets.slice(0, 20).map((b) => `- ${b}: <${ORIGIN.shell}/${b}/${p.id}~${p.token}/>`),
    );
    expect(lines.slice(22)).toEqual(["- (3 more not shown)"]);
    // index.md and part=page show it too; a data part does not.
    for (const path of [`${p.base}index.md`, `${p.base}index.md?part=page`]) {
      expect((await get(e, path)).body, path).toContain(
        `- ${targets[0]}: <${ORIGIN.shell}/${targets[0]}/${p.id}~${p.token}/>`,
      );
    }
    for (const path of [`${p.base}index.md?part=data`, `${p.base}index.md?after=ticks/bread`]) {
      expect((await get(e, path)).body, path).not.toContain("## Other kartka pages");
    }
    // The printed URL takes the follow route (follow.test.ts): this card vouches for the target first, and a
    // refusal is 404 "Not found.".
    const asked: unknown[] = [];
    const refused = {
      ...env,
      ARTIFACT: {
        idFromName: (name: string) => ({ name }),
        get: (id: { name: string }) => ({
          vouch: async (root: unknown, to: unknown) => {
            asked.push([id.name, root, to]);
            return { ok: false, error: "not_found" };
          },
          agentView: never,
        }),
      } as unknown as Env["ARTIFACT"],
    };
    const followed = await get(refused, `/${targets[0]}/${p.id}~${p.token}/`, { headers: { Accept: "text/markdown" } });
    expect([followed.status, followed.body]).toEqual([404, "Not found."]);
    expect(asked).toEqual([[p.id, { kind: "link", linkId: p.link }, targets[0]]]);
    // No edges: no section.
    const { env: none } = fakeEnv(async (_c, o) => answer(p, o));
    expect((await get(none, p.base, { headers: { Accept: "text/markdown" } })).body).not.toContain(
      "## Other kartka pages",
    );
  });

  it("an owner token's view lists no URLs: it gives no view at all (item B2)", async () => {
    const p = await page();
    const { token } = await mintOwnerToken(env.K_LINK, p.id, newMemberId());
    const { env: e } = fakeEnv(never);
    const got = await get(e, `/${p.id}/${token}/index.md`);
    expect([got.status, got.body]).toEqual([404, "Not found."]);
  });
});

describe("index.md", () => {
  it("always gives the view, typed by Accept, with Vary: Accept", async () => {
    const p = await page();
    const calls: (AgentViewOptions | undefined)[] = [];
    const { env: e } = fakeEnv(async (_c, o) => {
      calls.push(o);
      return answer(p, o);
    });
    const md = await get(e, `${p.base}index.md`, { headers: { Accept: "text/markdown" } });
    expect(md.status).toBe(200);
    expectTextProfile(md, MARKDOWN, INDEX_MD_VARY);
    // A browser navigation still gets the view here.
    const browser = await get(e, `${p.base}index.md?x=1`, {
      headers: { ...NAVIGATE, "User-Agent": CHROME, Accept: "text/html,*/*;q=0.8" },
    });
    expect(browser.status).toBe(200);
    expectTextProfile(browser, PLAIN, INDEX_MD_VARY);
    expect(browser.body).toContain("## Page text");
    expect(calls).toEqual([{ country: null }, { country: null }]);
  });

  it("part=page asks the DO for the head only; part=data and after read no R2", async () => {
    const p = await page();
    const calls: (AgentViewOptions | undefined)[] = [];
    const { env: e, r2Gets } = fakeEnv(async (_c, o) => {
      calls.push(o);
      return answer(p, o);
    });
    const pagePart = await get(e, `${p.base}index.md?part=page`);
    expect(pagePart.status).toBe(200);
    expect(pagePart.body).toContain("## Page text");
    expect(pagePart.body).toContain("## Notes from the page author");
    expect(pagePart.body).toContain("## Fixed content: items");
    expect(pagePart.body).not.toContain("## Data");
    expect(r2Gets).toHaveLength(1);

    const dataPart = await get(e, `${p.base}index.md?part=data`);
    expect(dataPart.status).toBe(200);
    expect(dataPart.body).toContain("## Data");
    expect(dataPart.body).not.toContain("## Page text");
    const after = await get(e, `${p.base}index.md?after=ticks/bread`);
    expect(after.status).toBe(200);
    expect(after.body).toContain("## Data");
    expect(r2Gets).toHaveLength(1);
    // Only the first view logs an open: a data page asks with noOpen.
    expect(calls).toEqual([{ head: true }, { noOpen: true }, { after: "ticks/bread", noOpen: true }]);
  });

  it("404 for a bad id or token, before any slot or DO; 405 for other methods", async () => {
    const p = await page();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    const view = await mintViewToken(env.K_VIEW, p.id, { kind: "link", linkId: p.link });
    for (const path of [
      `/NOTANID/${p.token}/index.md`,
      `/${p.id}/${p.link}.${"A".repeat(22)}/index.md`,
      `/${newArtifactId()}/${p.token}/index.md`,
      `/${p.id}/${view.token}/index.md`,
      `/${p.id}/x/index.md`,
      // A follow token (4.11) whose root fails A's MAC, a nested one, and one through the page itself: bad tokens.
      `/${newArtifactId()}/${p.id}~${p.link}.${"A".repeat(22)}/index.md`,
      `/${newArtifactId()}/${newArtifactId()}~${p.id}~${p.token}/index.md`,
      `/${p.id}/${p.id}~${p.token}/index.md`,
    ]) {
      const got = await get(e, path, { headers: { Accept: "text/markdown" } });
      expect(got.status, path).toBe(404);
      expect(got.body).toBe("Not found.");
      expectTextProfile(got, PLAIN, INDEX_MD_VARY);
    }
    const post = await get(e, `${p.base}index.md`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
    expectTextProfile(post, PLAIN, INDEX_MD_VARY);
    expect(limit).not.toHaveBeenCalled();
  });

  it("400 for a bad query, after the slot and before the DO", async () => {
    const p = await page();
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e } = fakeEnv(never, limit);
    for (const q of [
      "part=x",
      "part=page&part=page",
      "part=page&after=ticks/a",
      "after=ticks",
      "after=a/b&after=a/c",
      "part=",
    ]) {
      const got = await get(e, `${p.base}index.md?${q}`);
      expect(got.status, q).toBe(400);
      expect(got.body).toBe("Bad query. index.md takes part=page, part=data or after=<document path>.");
      expectTextProfile(got, PLAIN, INDEX_MD_VARY);
    }
    expect(limit).toHaveBeenCalledTimes(6);
  });

  it("429 with Retry-After, and the DO's errors, with the profile; HEAD has no body", async () => {
    const p = await page();
    const limited = await get(fakeEnv(never, async () => ({ success: false })).env, `${p.base}index.md`);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expectTextProfile(limited, PLAIN, INDEX_MD_VARY);
    // A link learns no reason (decision 119): the DO's every refusal is the one 404.
    const trashed = await get(fakeEnv(async () => ({ ok: false, error: "trashed" })).env, `${p.base}index.md`, {
      method: "HEAD",
    });
    expect(trashed.status).toBe(404);
    expect(trashed.body).toBe("");
    expectTextProfile(trashed, PLAIN, INDEX_MD_VARY);
    const down = await get(fakeEnv(() => Promise.reject(new Error("down"))).env, `${p.base}index.md?part=data`);
    expect(down.status).toBe(502);
  });
});

describe("preview bots", () => {
  it("get the shell with the escaped artifact title, no-store and no ETag: one slot of the preview budget, one head DO request", async () => {
    const p = await page();
    const calls: (AgentViewOptions | undefined)[] = [];
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const { env: e, r2Gets } = fakeEnv(async (_c, o) => {
      calls.push(o);
      return answer(p, o, 'Tom & Jerry <b>"best"</b> &amp; \u202emore\nlines');
    }, limit);
    const got = await get(e, p.base, {
      headers: { "User-Agent": TELEGRAM, "If-None-Match": (await staticShell()).etag },
    });
    expect(got.status).toBe(200);
    expectShellProfile(got);
    expect(got.headers.get("Cache-Control")).toBe("no-store");
    expect(got.headers.get("ETag")).toBeNull();
    expect(got.headers.get("Last-Modified")).toBeNull();
    expect(got.body).toContain('<title>Tom &amp; Jerry &lt;b&gt;"best"&lt;/b&gt; &amp;amp; more lines</title>');
    expect(got.body).toContain(
      '<meta property="og:title" content="Tom &amp; Jerry <b>&quot;best&quot;</b> &amp;amp; more lines">',
    );
    expect(got.body).not.toContain("\\");
    expect(got.body).not.toContain("<b>&quot;best&quot;</b></title>");
    expect(got.body).toContain(STATIC_LINE);
    expect(got.body).not.toContain(p.token);
    // Decision 114: the preview title has its own budget, in the binding and in the DO.
    expect(calls).toEqual([{ head: true, preview: true }]);
    expect(limit).toHaveBeenCalledWith({ key: `${p.id}:p:l:${p.link}` });
    expect(r2Gets).toEqual([]);
    const head = await get(e, p.base, {
      method: "HEAD",
      headers: { "User-Agent": "facebookexternalhit/1.1 Facebot Twitterbot/1.0" },
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expectShellProfile(head);
    expect(head.headers.get("Cache-Control")).toBe("no-store");
    expect(head.headers.get("ETag")).toBeNull();
    expect(head.headers.get("Last-Modified")).toBeNull();
    // HEAD shows no title: no slot and no DO request.
    expect(calls).toEqual([{ head: true, preview: true }]);
    expect(limit).toHaveBeenCalledTimes(1);
    // A bad token on HEAD gets the plain shell headers.
    const bad = await get(e, `/${p.id}/${p.link}.${"A".repeat(22)}/`, {
      method: "HEAD",
      headers: { "User-Agent": TELEGRAM },
    });
    expect(bad.status).toBe(200);
    expect(bad.headers.get("ETag")).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(limit).toHaveBeenCalledTimes(1);
  });

  it("over the limit, on a DO error or a throw: the plain shell with status 200 and no title", async () => {
    const p = await page();
    const shell = await staticShell();
    const plain = shell.body;
    const dov = vi.fn<AgentViewFn>();
    for (const e of [
      fakeEnv(dov, async () => ({ success: false })).env,
      fakeEnv(async () => ({ ok: false, error: "revoked" })).env,
      fakeEnv(async () => ({ ok: false, error: "trashed" })).env,
      fakeEnv(() => Promise.reject(new Error("down"))).env,
    ]) {
      const got = await get(e, p.base, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; Discordbot/2.0)", "If-None-Match": shell.etag },
      });
      expect(got.status).toBe(200);
      expectShellProfile(got);
      expect(got.body).toBe(plain);
    }
    expect(dov).not.toHaveBeenCalled();
  });
});

describe("separate budgets for the preview title and the reads (decision 114)", () => {
  it("a full read slot leaves the title alone, and a full preview slot leaves the text view and data.json alone", async () => {
    const p = await page();
    const mid = newMemberId();
    const owner = (await mintOwnerToken(env.K_LINK, p.id, mid)).token;
    const full = new Set<string>();
    const keys: string[] = [];
    const limit = vi.fn<Limit>(async ({ key }) => {
      keys.push(key);
      return { success: !full.has(key) };
    });
    const calls: (AgentViewOptions | undefined)[] = [];
    const { env: e } = fakeEnv(async (_c, o) => {
      calls.push(o);
      return answer(p, o);
    }, limit);
    const bot = { headers: { "User-Agent": TELEGRAM } };

    // The reads are over: the text view is 429, the title still comes.
    full.add(`${p.id}:l:${p.link}`);
    expect((await get(e, `${p.base}index.md`)).status).toBe(429);
    expect((await get(e, p.base, { headers: { Accept: "text/markdown" } })).status).toBe(429);
    expect((await get(e, p.base, bot)).body).toContain("<title>Weekly shopping</title>");
    expect(calls).toEqual([{ head: true, preview: true }]);

    // The previews are over, the reads are not: the bot gets the plain shell with no DO request, the view comes.
    full.clear();
    full.add(`${p.id}:p:l:${p.link}`);
    const plain = await get(e, p.base, bot);
    expect(plain.status).toBe(200);
    expect(plain.body).toContain("<title>kartka</title>");
    expect(calls).toHaveLength(1);
    expect((await get(e, `${p.base}index.md`)).status).toBe(200);
    expect((await get(e, `${p.base}index.md?part=page`)).status).toBe(200);

    // An owner token in the path is a bad token (item B2): a bot gets the plain shell, the reads 404; no slot.
    const ownerTitle = await get(e, `/${p.id}/${owner}/`, bot);
    expect([ownerTitle.status, ownerTitle.body.includes("<title>kartka</title>")]).toEqual([200, true]);
    expect((await get(e, `/${p.id}/${owner}/index.md`)).status).toBe(404);
    expect(keys).toEqual([
      `${p.id}:l:${p.link}`,
      `${p.id}:l:${p.link}`,
      `${p.id}:p:l:${p.link}`,
      `${p.id}:p:l:${p.link}`,
      `${p.id}:l:${p.link}`,
      `${p.id}:l:${p.link}`,
    ]);
    expect(keys.some((k) => k.includes(`:m:${mid}`))).toBe(false);
  });
});

describe("through the Worker, with the real ArtifactDO and LINK_RATE", () => {
  const AUTHOR = "author@example.com";

  it("a script gets the view, data pages follow, and a revoked link answers 404 (decision 119) while a bot gets the plain shell", async () => {
    const id = newArtifactId();
    const rev = newRevision(1);
    const stub = artifactStub(env.ARTIFACT, id);
    await env.BUCKET.put(assetKey(id, rev, ASSET_ENTRY), SHOP_HTML);
    const created = await stub.create({
      id,
      title: "Route test",
      author: AUTHOR,
      rev,
      manifest: [
        { path: "index.html", size: SHOP_HTML.length, type: "text/html; charset=utf-8", sha256: "0".repeat(64) },
      ],
    });
    if (!created.ok) throw new Error(`create: ${created.error}`);
    const member = { kind: "member", email: AUTHOR } as const;
    const made = await stub.createLink(member, { person: "Alice", level: "data", expiresAt: null });
    if (!made.ok) throw new Error("createLink");
    const token = await mintLinkToken(env.K_LINK, id, made.link.id);
    const share = `${ORIGIN.shell}/${id}/${token}/`;
    const call = async (url: string, init?: RequestInit): Promise<Got> => {
      const res = await exports.default.fetch(new Request(url, init));
      return { status: res.status, headers: res.headers, body: await res.text() };
    };

    // No user agent: the text view.
    const view = await call(share);
    expect(view.status).toBe(200);
    expectTextProfile(view, PLAIN, AGENT_VARY);
    expect(view.body).toContain("# Route test\n");
    expect(view.body).toContain("for Alice");
    expect(view.body).toContain("| bread | Bread | 1.20 € |");
    const data = await call(`${share}index.md?part=data`, { headers: { Accept: "text/markdown" } });
    expect(data.status).toBe(200);
    expectTextProfile(data, MARKDOWN, INDEX_MD_VARY);
    expect(data.body).toContain("No documents yet.");
    const bot = await call(share, { headers: { "User-Agent": TELEGRAM } });
    expect(bot.body).toContain("<title>Route test</title>");

    await stub.revokeLink(member, made.link.id);
    // A person's link learns no reason (decision 119): the bytes of a bad token, on the share URL and index.md.
    const gone = await call(share, { headers: { Accept: "text/markdown" } });
    expect(gone.status).toBe(404);
    expect(gone.body).toBe("Not found.");
    expectTextProfile(gone, PLAIN, AGENT_VARY);
    const md = await call(`${share}index.md`);
    const forgedToken = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    const forged = await call(`${ORIGIN.shell}/${id}/${forgedToken}/index.md`);
    expect([md.status, md.body, md.headers.get("Content-Type")]).toEqual([
      forged.status,
      forged.body,
      forged.headers.get("Content-Type"),
    ]);
    expect(md.status).toBe(404);
    // A bad query: the dead link's MAC holds, so it gets 400; a forged token gets the same bytes.
    const mdBad = await call(`${share}index.md?part=x`);
    const forgedBad = await call(`${ORIGIN.shell}/${id}/${forgedToken}/index.md?part=x`);
    expect([mdBad.status, mdBad.body, mdBad.headers.get("Content-Type")]).toEqual([
      forgedBad.status,
      forgedBad.body,
      forgedBad.headers.get("Content-Type"),
    ]);
    expect(mdBad.status).toBe(400);
    const botGone = await call(share, { headers: { "User-Agent": TELEGRAM } });
    expect(botGone.status).toBe(200);
    expect(botGone.body).toContain("<title>kartka</title>");
    // A browser still gets the shell: it learns the state from the socket. Its agents line names no URL (decision 118).
    const browser = await call(share, { headers: NAVIGATE });
    expect(browser.status).toBe(200);
    expect(browser.body).toContain(STATIC_LINE);
    expect(browser.body).not.toContain(token);
  });
});
