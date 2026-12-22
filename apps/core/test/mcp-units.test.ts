// mcp module units: secret scan, file preparation and edits, the opens-log reader, ref resolution, guide text.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import { AGENT_HTML_CSP } from "../src/content.ts";
import { CARD_NOTE, guideText, ALLOWED_CDNS } from "../src/mcp/guide.ts";
import { OPENS_DATASET, OPENS_RETENTION_MS, analyticsOpensReader, opensQuery, rowToEvent } from "../src/mcp/opens.ts";
import { linkOrMemberTarget, ownerTarget } from "../src/mcp/refs.ts";
import { ToolFailure } from "../src/mcp/result.ts";
import { scanName, scanText } from "../src/mcp/secrets.ts";
import { applyEdits, encodeBase64, isBinaryType, prepareFiles as prepareWith, PUBLISH_TOTAL_MAX_BYTES, type FileInput, type InlineFile } from "../src/publish.ts";
import { keepAllCleaner } from "./mcp-helpers.ts";
import { mintLinkToken, mintOwnerToken } from "../src/tokens.ts";
import { ORIGIN } from "../src/hosts.ts";

const ID = "abc123def456" as ArtifactId;
const ME = { kind: "member", email: "me@example.com" } as const;

async function failure(p: Promise<unknown> | (() => unknown)): Promise<ToolFailure> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (e instanceof ToolFailure) return e;
    throw e;
  }
  throw new Error("expected a ToolFailure");
}

describe("secret scan", () => {
  const samples: [string, string][] = [
    ["private_key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["private_key", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["aws_access_key", "id = AKIAIOSFODNN7EXAMPLE"],
    ["github_token", `t = "ghp_${"a1".repeat(18)}"`],
    ["gitlab_token", "glpat-abcdefghij0123456789"],
    ["slack_token", "xoxb-1234567890-abcdefghij"],
    ["slack_webhook", `https://hooks.slack.com/services/T${"0".repeat(8)}/B${"0".repeat(8)}/${"x".repeat(24)}`],
    ["stripe_key", `sk_live_${"a".repeat(24)}`],
    ["anthropic_key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"],
    ["openai_key", "sk-proj-abcdefghijklmnopqrstuvwxyz0123"],
    ["google_api_key", `AIza${"B".repeat(35)}`],
    ["huggingface_token", `hf_${"a".repeat(34)}`],
    ["npm_token", `npm_${"a".repeat(36)}`],
    ["telegram_bot_token", `123456789:AA${"b".repeat(33)}`],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["url_credentials", "postgres://user:hunter2@db.example.com/app"],
    ["kartka_link", `${ORIGIN.shell}/abc123def456/AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`],
    ["kartka_link", `${ORIGIN.shell}/abc123def456/oAbCdEfGh.1767225600.AAAAAAAAAAAAAAAAAAAAAA/`],
    ["kartka_content_token", `${ORIGIN.content}/abc123def456/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v1-abcdefgh/x.png`],
    ["env_assignment", "OPENAI_API_KEY=abcdefgh12345678"],
    ["env_assignment", "export DB_PASSWORD='s3cretvalue'"],
    ["secret_assignment", 'const apiKey = "abcDEF123456ghiJKL7890";'],
    ["secret_assignment", "{ client_secret: 'Zx9Yw8Vu7Ts6Rq5Po4Nm3' }"],
  ];

  for (const [kind, line] of samples) {
    it(`finds ${kind}: ${line.slice(0, 24)}`, () => {
      const found = scanText("index.html", `<p>ok</p>\n${line}\n`);
      expect(found).toEqual([expect.objectContaining({ path: "index.html", line: 2, kind })]);
      expect(JSON.stringify(found)).not.toContain(line.slice(-12));
    });
  }

  it("leaves ordinary pages alone", () => {
    const page = [
      "<!doctype html>",
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&display=swap">',
      '<script src="https://cdn.jsdelivr.net/npm/chart.js@4" integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"></script>',
      '<input type="password" name="password" placeholder="Password">',
      "<script>const password = prompt('x'); const token = await kartka.me(); const apiKey = '';</script>",
      `<a href="${ORIGIN.shell}/">home</a> <img src="logo.png">`,
      "const API_KEY = process.env.API_KEY;",
      "<p>Use sk-... keys from your dashboard (never paste them here).</p>",
    ].join("\n");
    expect(scanText("index.html", page)).toEqual([]);
  });

  it("flags secret file names and scans very long lines", () => {
    expect(scanName(".env")).toEqual([expect.objectContaining({ kind: "secret_file", line: 0 })]);
    expect(scanName("keys/server.pem")).toHaveLength(1);
    expect(scanName("logo.png")).toEqual([]);
    const minified = `${"a=1;".repeat(20_000)}var k="AKIAIOSFODNN7EXAMPLE";${"b=2;".repeat(20_000)}`;
    expect(scanText("app.js", minified).map((f) => f.kind)).toEqual(["aws_access_key"]);
  });
});

/** prepareFiles with a cleaner that keeps everything; every entry here is inline. */
async function prepareFiles(files: readonly FileInput[]): Promise<InlineFile[]> {
  const out = await prepareWith(files, keepAllCleaner);
  return out.map((f) => {
    if (f.source !== "inline") throw new Error(`${f.path} is not inline`);
    return f;
  });
}

describe("prepareFiles", () => {
  it("decodes, types, hashes and sorts by code unit", async () => {
    const files = await prepareFiles([
      { path: "index.html", text: "<p>é</p>" },
      { path: "Z.css", text: "p{}" },
      { path: "a/b.png", base64: encodeBase64(new Uint8Array([1, 2, 3])) },
    ]);
    expect(files.map((f) => f.path)).toEqual(["Z.css", "a/b.png", "index.html"]);
    const html = files[2];
    expect(html?.type).toBe("text/html; charset=utf-8");
    expect(html?.bytes.byteLength).toBe(9);
    expect(html?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(files[1]?.text).toBeNull();
    expect(Array.from(files[1]?.bytes ?? [])).toEqual([1, 2, 3]);
  });

  it("scans text files given as base64 and rejects too much in total", async () => {
    const leaky = encodeBase64(new TextEncoder().encode("const k = 'AKIAIOSFODNN7EXAMPLE';"));
    const e = await failure(prepareFiles([{ path: "index.html", text: "x" }, { path: "app.js", base64: leaky }]));
    expect(e.error).toBe("secret_detected");
    const big = "x".repeat(2 * 1024 * 1024);
    const many = Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.txt`, text: big }));
    const t = await failure(prepareFiles([{ path: "index.html", text: "x" }, ...many]));
    expect(t.error).toBe("too_large");
    expect(PUBLISH_TOTAL_MAX_BYTES).toBe(10 * 1024 * 1024);
    const count = Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.txt`, text: "" }));
    expect((await failure(prepareFiles(count))).error).toBe("too_large");
  });
});

describe("prepareFiles secret scan of base64 files", () => {
  it("scans every file that is not known media, whatever its extension; images are only name-checked", async () => {
    const leak = encodeBase64(new TextEncoder().encode("AWS_SECRET_ACCESS_KEY=abcd1234abcd1234\nkey = AKIAIOSFODNN7EXAMPLE\n"));
    for (const path of ["config.yaml", "creds.conf", "secrets", "settings.ini", "deploy.sh", "app.ts"]) {
      const e = await failure(prepareFiles([{ path: "index.html", text: "x" }, { path, base64: leak }]));
      expect(e.error, path).toBe("secret_detected");
    }
    // Media bytes are not text; a PNG that happens to contain the pattern is accepted.
    const png = await prepareFiles([{ path: "index.html", text: "x" }, { path: "a.png", base64: leak }]);
    expect(png.map((f) => f.path)).toEqual(["a.png", "index.html"]);
    expect(isBinaryType("image/png")).toBe(true);
    expect(isBinaryType("image/svg+xml")).toBe(false);
    expect(isBinaryType("application/octet-stream")).toBe(false);
  });
});

describe("applyEdits", () => {
  it("applies in order against the text so far", () => {
    expect(applyEdits("a b c", [{ old: "b", new: "x" }, { old: "x c", new: "y" }], "f")).toBe("a y");
  });

  it("names the failing edit", async () => {
    expect((await failure(() => applyEdits("aa", [{ old: "a", new: "b" }], "f"))).details).toMatchObject({ index: 0, occurrences: 2 });
    expect((await failure(() => applyEdits("ab", [{ old: "a", new: "c" }, { old: "a", new: "d" }], "f"))).error).toBe(
      "edit_not_found",
    );
    expect((await failure(() => applyEdits("ab", [{ old: "", new: "d" }], "f"))).error).toBe("invalid");
  });
});

describe("opens reader", () => {
  it("builds a parameterized query on the OPENS_LAYOUT columns, always with a lower time bound", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const q = opensQuery(ID, { id: "AbCdEfGh", since: 1_767_225_600_500, limit: 5000 }, now);
    expect(q.query).toContain(`FROM events.analyticsEngine."${OPENS_DATASET}"`);
    expect(q.query).toContain("blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country");
    expect(q.query).toContain("WHERE index1 = $artifact AND blob3 = $subject_id AND timestamp >= $since ORDER BY");
    // One row past OPENS_LIMIT_MAX: link_log reads a page plus one to learn whether more follow.
    expect(q.query).toMatch(/ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5 LIMIT 1001$/);
    // Analytics SQL takes bounds as ISO strings with a zone, not toDateTime().
    expect(q.params).toEqual({ artifact: ID, subject_id: "AbCdEfGh", since: "2026-01-01T00:00:00Z" });
    // The service refuses a query with no lower bound: without `since` it is the retention window.
    const plain = opensQuery(ID, {}, now);
    expect(plain.query).toMatch(/WHERE index1 = \$artifact AND timestamp >= \$since ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5 LIMIT 100$/);
    expect(plain.params["since"]).toBe(new Date(now - OPENS_RETENTION_MS).toISOString().replace(/\.000Z$/, "Z"));
    const paged = opensQuery(ID, { before: 1_767_225_601_000, offset: 3, limit: 11 }, now);
    expect(paged.query).toContain("AND timestamp >= $since AND timestamp < $before ORDER BY");
    expect(paged.query).toMatch(/LIMIT 11 OFFSET 3$/);
    expect(paged.params["before"]).toBe("2026-01-01T00:00:01Z");
  });

  it("maps rows and drops ones that do not fit", async () => {
    const rows = [
      { timestamp: "2026-12-20 10:00:00", via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "DE" },
      { timestamp: "2026-12-20T09:00:00Z", via: "data.json", subject: "member", id: "m1234567", person: "me", country: "" },
      { timestamp: "nope", via: "ws", subject: "link", id: "x", person: "y", country: "" },
      { timestamp: "2026-12-20 10:00:00", via: "other", subject: "link", id: "x", person: "y", country: "" },
      // A chat card's socket (4.7), and a via that only looks like one.
      { timestamp: "2026-12-20 08:00:00", via: "chat", subject: "link", id: "AbCdEfGh", person: "Alice", country: "" },
      { timestamp: "2026-12-20 08:00:00", via: "toString", subject: "link", id: "x", person: "y", country: "" },
    ];
    expect(rowToEvent(rows[1] as never)).toEqual({
      at: Date.UTC(2026, 11, 20, 9),
      via: "data.json",
      subject: "member",
      id: "m1234567",
      person: "me",
      country: null,
    });
    const seen: unknown[] = [];
    const binding = {
      async query(req: unknown) {
        seen.push(req);
        return { data: rows, rows: rows.length, statistics: { elapsed_ms: 1, rows_read: 4, bytes_read: 1 } };
      },
    } as unknown as AnalyticsSQLBinding;
    expect(rowToEvent(rows[4] as never)).toEqual({
      at: Date.UTC(2026, 11, 20, 8),
      via: "chat",
      subject: "link",
      id: "AbCdEfGh",
      person: "Alice",
      country: null,
    });
    const events = await analyticsOpensReader(binding).list(ID, { limit: 2 });
    expect(events.map((e) => [e.at, e.via])).toEqual([
      [Date.UTC(2026, 11, 20, 10), "ws"],
      [Date.UTC(2026, 11, 20, 9), "data.json"],
      [Date.UTC(2026, 11, 20, 8), "chat"],
    ]);
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0] as object).sort()).toEqual(["params", "query"]);
  });
});

describe("refs", () => {
  const keys = env.K_LINK;
  const now = Math.floor(Date.now() / 1000);

  it("owner tools always act as the member", () => {
    expect(ownerTarget(ID, ME)).toEqual({ id: ID, caller: ME });
    expect(ownerTarget(`${ORIGIN.shell}/open/${ID}`, ME).caller).toBe(ME);
    expect(ownerTarget(`${ORIGIN.shell}/${ID}/AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`, ME).caller).toBe(ME);
  });

  it("read tools act at a verified link's level", async () => {
    const linkToken = await mintLinkToken(env.K_LINK, ID, "AbCdEfGh" as LinkId);
    const t = await linkOrMemberTarget(`${ORIGIN.shell}/${ID}/${linkToken}/data.json`, ME, keys, now);
    expect(t).toEqual({ id: ID, caller: { kind: "link", linkId: "AbCdEfGh" }, viaLink: true });
    const owner = await mintOwnerToken(env.K_LINK, ID, "Mid12345" as never, now);
    expect((await linkOrMemberTarget(`${ORIGIN.shell}/${ID}/${owner.token}/`, ME, keys, now)).caller).toMatchObject({
      kind: "owner",
    });
    // Expired owner token, forged MAC, garbage, an old invite URL.
    expect((await failure(linkOrMemberTarget(`${ORIGIN.shell}/${ID}/${owner.token}/`, ME, keys, owner.exp))).error).toBe(
      "invalid",
    );
    expect((await failure(linkOrMemberTarget(`${ORIGIN.shell}/${ID}/AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`, ME, keys, now))).error).toBe(
      "invalid",
    );
    expect((await failure(linkOrMemberTarget("http://example.com", ME, keys, now))).error).toBe("invalid");
    expect((await failure(linkOrMemberTarget(`${ORIGIN.shell}/invite/${ID}/${linkToken}`, ME, keys, now))).error).toBe(
      "invalid",
    );
  });
});

describe("guide text", () => {
  it("the basics carry the page rules, the runtime basics and every CDN the CSP allows; topics hold the rest", () => {
    const basics = guideText();
    for (const cdn of ALLOWED_CDNS) expect(basics).toContain(cdn);
    for (const must of ["kartka_publish", "link_create", "kartka.use(\"db\")", "textContent", "localStorage", "rate_limited", "100 files"]) {
      expect(basics).toContain(must);
    }
    expect(basics).not.toContain("declare global");
    expect(guideText("api")).toContain("declare global");
    expect(guideText("tools")).toContain("member_remove");
    expect(guideText("tools")).toContain("kartka_show {ref}");
    // The tools topic never tells the model to call the card's own tool.
    expect(guideText("tools")).not.toContain("viewer_open");
    expect(guideText("data")).toContain("writeId");
    expect(guideText("data")).toContain("truncated: true");
  });

  it("the basics carry one short paragraph on the chat card (9.7, Q67)", () => {
    expect(new TextEncoder().encode(CARD_NOTE).byteLength).toBeLessThanOrEqual(300);
    expect(guideText().split(CARD_NOTE)).toHaveLength(2);
    for (const must of ["kartka_publish, kartka_edit and kartka_show", "500 px", "Open fully", "Put what matters first", 'kartka.use("local")']) {
      expect(CARD_NOTE).toContain(must);
    }
  });

  it("quotes the CSP u.kartka actually sends, and every CDN it names is allowed there", () => {
    expect(guideText()).toContain(AGENT_HTML_CSP);
    for (const cdn of ALLOWED_CDNS) expect(AGENT_HTML_CSP).toContain(cdn);
  });
});
