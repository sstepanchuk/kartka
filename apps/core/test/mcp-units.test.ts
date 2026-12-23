// mcp module units: secret scan, file preparation and edits, the opens-log reader, ref resolution, guide text.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import { AGENT_FIX } from "../src/agent/feedback.ts";
import { AGENT_HTML_CSP } from "../src/content.ts";
import { CARD_NOTE, guideText, ALLOWED_CDNS } from "../src/mcp/guide.ts";
import {
  OPENS_DATASET,
  OPENS_GROUPS_MAX,
  OPENS_RETENTION_MS,
  analyticsOpensReader,
  opensQuery,
  opensSummaryQuery,
  rowToEvent,
  rowToGroup,
  summarize,
} from "../src/mcp/opens.ts";
import type { Extract, ExtractIsland } from "../src/agent/extract.ts";
import {
  ELISION_MARKER_RE,
  FIND_SNIPPETS_MAX,
  OUTLINE_HINT,
  OUTLINE_MAX_CHARS,
  OUTLINE_MISSING,
  OUTLINE_TEXT_CHARS,
  elide,
  findSnippets,
  outlineText,
} from "../src/mcp/read.ts";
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
    // A follow URL (links between cards, ARCHITECTURE 4.11): it carries a link or owner token of another card.
    ["kartka_link", `${ORIGIN.shell}/abc123def456/s3h8p0v6n2cd~AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`],
    ["kartka_link", `${ORIGIN.shell}/abc123def456/s3h8p0v6n2cd~oAbCdEfGh.1767225600.AAAAAAAAAAAAAAAAAAAAAA/`],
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
      '<a href="kartka:r7m2k9q4x1ba#beets">Borscht</a> <script type="application/json" id="r">[{"page":"kartka:r7m2k9q4x1ba"}]</script>',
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

describe("kartka_read text (ARCHITECTURE 7.1)", () => {
  it("elides base64 runs over 1,024 characters after data:<type>;base64, with the decoded size in KB", () => {
    const run = (n: number): string => "A".repeat(n);
    expect(elide(`x data:image/png;base64,${run(1024)}"`)).toBe(`x data:image/png;base64,${run(1024)}"`);
    expect(elide(`<img src="data:image/png;base64,${run(1025)}">`)).toBe('<img src="data:image/png;base64,…[1 KB elided]">');
    // n = length × 3 / 4096, rounded: 300,000 characters are 225,000 bytes, 220 KB.
    expect(elide(`url(data:font/woff2;charset=utf-8;base64,${run(300_000)}) b`)).toBe("url(data:font/woff2;charset=utf-8;base64,…[220 KB elided]) b");
    // Two runs, each its own marker; text between them stays.
    expect(elide(`data:a/b;base64,${run(4096)}==|data:c/d;base64,${run(8192)}`)).toBe("data:a/b;base64,…[3 KB elided]|data:c/d;base64,…[6 KB elided]");
    // Not a data: URI: a quote, a comma or white space in the type part, or no ;base64,.
    for (const t of [`data:"x;base64,${run(2000)}`, `data:a,b;base64,${run(2000)}`, `data:a b;base64,${run(2000)}`, `data:a/b,${run(2000)}`]) {
      expect(elide(t)).toBe(t);
    }
    expect(ELISION_MARKER_RE.test(elide(`data:a/b;base64,${run(2000)}`))).toBe(true);
    expect(ELISION_MARKER_RE.test("…[12 KB elided")).toBe(false);
    // The bracket part is enough: an agent may retype the ellipsis or drop it.
    for (const t of ["...[215 KB elided]", "[215 KB elided]", "base64,…[1 KB elided]"]) expect(ELISION_MARKER_RE.test(t), t).toBe(true);
  });

  it("find counts overlapping matches as kartka_edit does and joins overlapping snippets", () => {
    expect(findSnippets("aaaa", "aa", 0, 1000)).toEqual({ matches: 3, body: "@0\naaaa\n" });
    expect(findSnippets("abc", "zz", 5, 1000)).toEqual({ matches: 0, body: "" });
    const text = "0123456789".repeat(10);
    // Matches at 5, 15, ... 95 with 3 characters around: ten snippets of 8 characters that do not touch.
    expect(findSnippets(text, "56", 3, 1000)).toEqual({ matches: 10, body: Array.from({ length: 10 }, (_, i) => `@${i * 10 + 2}\n23456789\n`).join("") });
    // With 5 around they touch and join into one.
    expect(findSnippets(text, "56", 5, 1000).body).toBe(`@0\n${text}\n`);
  });

  it("never splits a surrogate pair, stops at 20 snippets and at the byte budget", () => {
    // The match starts right after an emoji: around 1 would start inside the pair, so the snippet takes it whole.
    expect(findSnippets("a😀b", "b", 1, 1000).body).toBe("@1\n😀b\n");
    expect(findSnippets("b😀a", "b", 1, 1000).body).toBe("@0\nb😀\n");
    const many = "x.".repeat(50);
    const all = findSnippets(many, "x", 0, 10_000);
    expect(all.matches).toBe(50);
    expect(all.body.match(/^@/gm)).toHaveLength(FIND_SNIPPETS_MAX);
    // A budget that a joined snippet passes: it is cut, and the answer stays within the budget.
    const long = "я".repeat(5000);
    const cut = findSnippets(long, "я", 2000, 300);
    expect(cut.matches).toBe(5000);
    expect(new TextEncoder().encode(cut.body).byteLength).toBeLessThanOrEqual(300);
    expect(cut.body.startsWith("@0\nяя")).toBe(true);
  });
});

describe("kartka_read outline (ARCHITECTURE 7.1)", () => {
  const isl = (over: Partial<ExtractIsland> = {}): ExtractIsland => ({
    id: "items",
    fields: ["name", "price"],
    moreFields: [],
    keyed: true,
    ids: ["bread", "milk", "eggs", "tea"],
    allIds: ["bread", "milk", "eggs", "tea"],
    partlyKnown: false,
    rows: [],
    total: 4,
    ...over,
  });
  const x = (over: Partial<Extract> = {}): Extract => ({
    v: 1,
    title: "T",
    description: "",
    lines: [],
    lineTotal: 0,
    notes: "",
    islands: [],
    skipped: [],
    ...over,
  });

  it("the hint, the description and the lines, the notes, one line per island, the skip lines", () => {
    const text = outlineText(
      x({
        description: "One shop trip.",
        lines: ["### Shop", "Button: Hide bought"],
        lineTotal: 2,
        notes: "ticks/\\<id\\> means bought.",
        islands: [isl(), isl({ id: "one", fields: [], total: 1, ids: [""], keyed: false })],
        skipped: [{ id: "bad", reason: "invalid_json" }],
      }),
    );
    expect(text).toBe(
      [
        OUTLINE_HINT,
        "Description: One shop trip.",
        "### Shop",
        "Button: Hide bought",
        "Notes: ticks/\\<id\\> means bought.",
        "Island items: 4 rows; fields name, price; ids bread, milk, eggs",
        "Island one: 1 row; fields ",
        "(island bad is not shown: its JSON does not parse)",
      ].join("\n"),
    );
    expect(outlineText(x())).toBe(`${OUTLINE_HINT}\n(no static text)`);
    expect(outlineText(null)).toBe(`${OUTLINE_HINT}\n${OUTLINE_MISSING}`);
  });

  it("cuts the page text at 1,500 characters, keeps the headings after it, counts the lines left out", () => {
    const line = "x".repeat(99);
    const lines = [...Array.from({ length: 20 }, () => line), "### Later", ...Array.from({ length: 5 }, () => line), "#### End"];
    const body = outlineText(x({ lines, lineTotal: lines.length + 10 })).split("\n").slice(1);
    // 15 lines of 100 characters with their line ends fill the budget; the 16th is cut.
    expect(body.slice(0, 15)).toEqual(Array.from({ length: 15 }, () => line));
    expect(body.slice(15)).toEqual(["### Later", "#### End", `(${lines.length + 10 - 17} more page lines)`]);
    expect(body.join("\n").length).toBeLessThanOrEqual(OUTLINE_TEXT_CHARS + 600);
  });

  it("cuts a line only with at least 40 characters left; else the text part stops before it", () => {
    const fill = Array.from({ length: 14 }, () => "x".repeat(99));
    const long = "z".repeat(99);
    // 49 characters left: the long line is cut there.
    const cut = outlineText(x({ lines: [...fill, "w".repeat(50), long], lineTotal: 16 })).split("\n").slice(1);
    expect(cut.slice(14)).toEqual(["w".repeat(50), `${"z".repeat(48)}…`]);
    // 24 characters left: no stub; a heading after it still comes, and the line counts as left out.
    const stop = outlineText(x({ lines: [...fill, "y".repeat(75), long, "### Later"], lineTotal: 17 })).split("\n").slice(1);
    expect(stop.slice(14)).toEqual(["y".repeat(75), "### Later", "(1 more page line)"]);
  });

  it("escapes and cuts row ids, cuts long fields, and stays under OUTLINE_MAX_CHARS", () => {
    const fields = Array.from({ length: 12 }, (_, i) => `field_${i}_${"f".repeat(40)}`);
    const one = outlineText(x({ islands: [isl({ fields, ids: ["a|b", "c\nd", "e".repeat(100)] })] })).split("\n")[2] ?? "";
    expect(one.startsWith("Island items: 4 rows; fields field_0_")).toBe(true);
    expect(one).toContain("…; ids a\\|b, c ⏎ d, ");
    expect(one.length).toBeLessThan(330);
    const big = x({
      description: "d".repeat(300),
      lines: Array.from({ length: 70 }, (_, i) => `${i % 5 === 0 ? "### " : ""}${"я".repeat(99)}`),
      lineTotal: 70,
      notes: "n".repeat(2_000),
      islands: Array.from({ length: 8 }, (_, i) => isl({ id: `i${"x".repeat(60)}${i}`, fields, ids: ["z".repeat(200)] })),
      skipped: Array.from({ length: 16 }, (_, i) => ({ id: `s${"y".repeat(60)}${i}`, reason: "too_large" as const })),
    });
    const text = outlineText(big);
    expect(text.length).toBeLessThanOrEqual(OUTLINE_HINT.length + 1 + OUTLINE_MAX_CHARS);
    expect(text.endsWith("…")).toBe(true);
  });
});

describe("opens reader", () => {
  it("builds a parameterized query on the OPENS_LAYOUT columns, always with a lower time bound", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const q = opensQuery(ID, { id: "AbCdEfGh", since: 1_767_225_600_500, limit: 5000 }, now);
    expect(q.query).toContain(`FROM events.analyticsEngine."${OPENS_DATASET}"`);
    expect(q.query).toContain("blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country, blob6 AS src");
    expect(q.query).toContain("WHERE index1 = $artifact AND blob3 = $subject_id AND timestamp >= $since ORDER BY");
    // One row past OPENS_LIMIT_MAX: link_log reads a page plus one to learn whether more follow.
    expect(q.query).toMatch(/ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5, blob6 LIMIT 1001$/);
    // Analytics SQL takes bounds as ISO strings with a zone, not toDateTime().
    expect(q.params).toEqual({ artifact: ID, subject_id: "AbCdEfGh", since: "2026-01-01T00:00:00Z" });
    // The service refuses a query with no lower bound: without `since` it is the retention window.
    const plain = opensQuery(ID, {}, now);
    expect(plain.query).toMatch(/WHERE index1 = \$artifact AND timestamp >= \$since ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5, blob6 LIMIT 100$/);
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

  it("the summary query groups by every column, `from` too, and counts sampled rows by _sample_interval (7.1)", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    const q = opensSummaryQuery(ID, { id: "AbCdEfGh", since: 1_767_225_600_500 }, now);
    expect(q.query).toContain("SUM(_sample_interval) AS opens, MIN(timestamp) AS first_at, MAX(timestamp) AS last_at");
    expect(q.query).toContain(`FROM events.analyticsEngine."${OPENS_DATASET}" WHERE index1 = $artifact AND blob3 = $subject_id AND timestamp >= $since`);
    expect(q.query).toMatch(new RegExp(`GROUP BY blob1, blob2, blob3, blob4, blob5, blob6 ORDER BY last_at DESC LIMIT ${OPENS_GROUPS_MAX}$`));
    expect(q.params).toEqual({ artifact: ID, subject_id: "AbCdEfGh", since: "2026-01-01T00:00:00Z" });
    // Without since: the retention window, as for the events.
    expect(opensSummaryQuery(ID, {}, now).params).toEqual({ artifact: ID, since: new Date(now - OPENS_RETENTION_MS).toISOString().replace(/\.000Z$/, "Z") });
  });

  it("maps summary rows: a count as a number or a 64-bit string; bad rows are dropped", () => {
    const row = { via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "SK", first_at: "2026-12-01 09:00:00", last_at: "2026-12-20 10:00:00" };
    const want = { via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "SK", opens: 10, first: Date.UTC(2026, 11, 1, 9), last: Date.UTC(2026, 11, 20, 10) };
    expect(rowToGroup({ ...row, opens: 10 })).toEqual(want);
    expect(rowToGroup({ ...row, opens: "10" })).toEqual(want);
    for (const bad of [{ opens: 0 }, { opens: "1e3" }, { opens: -1 }, { opens: 1, first_at: "nope" }, { opens: 1, via: "other" }, { opens: 1, subject: "x" }]) {
      expect(rowToGroup({ ...row, ...bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(rowToGroup({ ...row, opens: 1, country: "" })?.country).toBeNull();
  });

  it("folds the groups of one link or member: sums, bounds, distinct sorted vias and countries, newest first", () => {
    const t = (d: number) => Date.UTC(2026, 11, d);
    const g = (via: "ws" | "chat" | "data.json", country: string | null, opens: number, first: number, last: number, id = "AbCdEfGh") =>
      ({ subject: "link" as const, id, person: "Alice", via, country, opens, first, last });
    const people = summarize([
      // A sampled row: it stands for 10 opens.
      g("ws", "SK", 10, t(5), t(20)),
      { subject: "member", id: "m1234567", person: "bob", via: "ws", country: null, opens: 3, first: t(18), last: t(21) },
      g("chat", "SK", 2, t(3), t(9)),
      g("ws", "DE", 1, t(1), t(2)),
      g("data.json", null, 4, t(4), t(6), "ZzYyXxWw"),
    ]);
    expect(people).toEqual([
      { subject: "member", id: "m1234567", person: "bob", opens: 3, first: t(18), last: t(21), via: ["ws"], countries: [] },
      { subject: "link", id: "AbCdEfGh", person: "Alice", opens: 13, first: t(1), last: t(20), via: ["chat", "ws"], countries: ["DE", "SK"] },
      { subject: "link", id: "ZzYyXxWw", person: "Alice", opens: 4, first: t(4), last: t(6), via: ["data.json"], countries: [] },
    ]);
  });

  it("the reader's summary maps the binding's rows", async () => {
    const rows = [
      { via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "", opens: "7", first_at: "2026-12-01 09:00:00", last_at: "2026-12-02 09:00:00" },
      { via: "ws", subject: "nope", id: "x", person: "y", country: "", opens: 1, first_at: "2026-12-01 09:00:00", last_at: "2026-12-02 09:00:00" },
    ];
    const seen: { query: string }[] = [];
    const binding = {
      async query(req: { query: string }) {
        seen.push(req);
        return { data: rows };
      },
    } as unknown as AnalyticsSQLBinding;
    expect(await analyticsOpensReader(binding).summary(ID, {})).toEqual([
      { via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: null, opens: 7, first: Date.UTC(2026, 11, 1, 9), last: Date.UTC(2026, 11, 2, 9) },
    ]);
    expect(seen[0]?.query).toContain("GROUP BY");
  });

  it("reads the sixth blob as `from` only when it is an artifact id (4.11 item 10)", () => {
    const row = { timestamp: "2026-12-20 10:00:00", via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: "" };
    const from = "k3x9qv7m2p4a";
    expect(rowToEvent({ ...row, src: from } as never)).toMatchObject({ via: "ws", id: "AbCdEfGh", from });
    // A direct open (""), a row from before the sixth blob (absent), and anything that is not an id: no `from`.
    for (const src of ["", undefined, "NOT-AN-ID", 12, `${from}x`]) {
      expect(rowToEvent({ ...row, src } as never), String(src)).not.toHaveProperty("from");
    }
  });

  it("keeps a follow's opens apart from direct opens of the same id, in the rows and in the summary (4.11 item 10)", () => {
    const from = "k3x9qv7m2p4a" as ArtifactId;
    const row = { via: "agent", subject: "link", id: "AbCdEfGh", person: "Alice", country: "", opens: 5, first_at: "2026-12-03 00:00:00", last_at: "2026-12-04 00:00:00" };
    expect(rowToGroup({ ...row, src: from })).toMatchObject({ id: "AbCdEfGh", from, opens: 5 });
    expect(rowToGroup({ ...row, src: "" })).not.toHaveProperty("from");
    const t = (d: number) => Date.UTC(2026, 11, d);
    const base = { subject: "link" as const, id: "AbCdEfGh", person: "Alice", via: "agent" as const, country: null };
    expect(summarize([{ ...base, opens: 2, first: t(1), last: t(2) }, { ...base, from, opens: 5, first: t(3), last: t(4) }])).toEqual([
      { subject: "link", id: "AbCdEfGh", person: "Alice", from, opens: 5, first: t(3), last: t(4), via: ["agent"], countries: [] },
      { subject: "link", id: "AbCdEfGh", person: "Alice", opens: 2, first: t(1), last: t(2), via: ["agent"], countries: [] },
    ]);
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

  it("a follow URL (4.5, 4.11): the owner tools take its card id; every tool that would act with a token refuses it", async () => {
    const a = "a1b2c3d4e5f6" as ArtifactId;
    const root = await mintLinkToken(env.K_LINK, a, "AbCdEfGh" as LinkId);
    for (const tail of ["", "data.json", "index.md"]) {
      const url = `${ORIGIN.shell}/${ID}/${a}~${root}/${tail}`;
      // The member acts on the path's card B; the token, and so card A, is ignored, as a link's is.
      expect(ownerTarget(url, ME), url).toEqual({ id: ID, caller: ME });
      const f = await failure(linkOrMemberTarget(url, ME, keys, now));
      expect(f.error, url).toBe("invalid");
      expect(f.details).toMatchObject({ field: "ref", reason: expect.stringContaining("pass the page id") });
    }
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
    expect(guideText("tools")).toContain("member {ref, email, remove: true}");
    expect(guideText("tools")).toContain("kartka_trash {ref, restore?}");
    for (const old of ["kartka_delete", "kartka_restore", "member_add", "member_remove"]) expect(guideText("tools")).not.toContain(old);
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

  it("the basics carry the rules for pages that AI chats read, with one example; the tools topic names every code", () => {
    const basics = guideText();
    const at = basics.indexOf("## Pages that AI chats can read");
    const section = basics.slice(at, basics.indexOf("\n## ", at + 1));
    expect(at).toBeGreaterThan(0);
    // The rules take at most 600 bytes (MODULES 13.3); the one example comes on top.
    const example = /```html\n[\s\S]*?```\n/.exec(section)?.[0] ?? "";
    expect(example).toContain('data-k-notes');
    const bytes = (t: string): number => new TextEncoder().encode(t).byteLength;
    expect(bytes(section) - bytes(example)).toBeLessThanOrEqual(600);
    for (const must of ['type="application/json"', "JSON.parse", '"id"', "data-k-notes", "{{", 'name="description"', "agent_view"]) {
      expect(section).toContain(must);
    }
    for (const code of Object.keys(AGENT_FIX)) expect(guideText("tools")).toContain(code);
    expect(guideText("tools")).toContain("-> id, version, open_url, agent_view.");
    expect(guideText("tools")).toContain("kartka_read {ref}: an outline");
  });

  it("the basics carry the views rule (9.12) in one short block; the nav topic has the details and the rows example", () => {
    const basics = guideText();
    const at = basics.indexOf("## Views and Back");
    expect(at).toBeGreaterThan(basics.indexOf("## Pages that AI chats can read"));
    expect(at).toBeLessThan(basics.indexOf("## Limits"));
    const block = basics.slice(at, basics.indexOf("\n## Limits"));
    for (const must of ["history.pushState", "dialog.showModal()", "popstate", "history.back()", "Back closes views", '<a href="#id">', "data-k-zoom", "rows in place by id"]) {
      expect(block, must).toContain(must);
    }
    expect(basics).toContain('- "nav": views, Back, the photo viewer, scroll.');
    // Tokens first (decision 71): the base grows by this block and the More line only (ARCHITECTURE 6: 248 + 48
    // bytes). The rows example and every other detail live in the topic.
    expect(new TextEncoder().encode(block).byteLength).toBeLessThanOrEqual(250);
    const nav = guideText("nav");
    expect(nav.startsWith("# Views, Back and scroll")).toBe(true);
    // Esc closes only a view with a state (decision 97); by link no event brings the hash at start (ARCHITECTURE 6).
    for (const must of ['getAttribute("src")', "history.back()", "16 KB", 'data-k-zoom="garden"', "update rows in place by id", "preventDefault()", "list.insertBefore(li, list.children[k])", "pushed with a state (not null)", "At start, read location.hash"]) {
      expect(nav, must).toContain(must);
    }
    // img.src holds the content token and the rev: the example never stores it.
    expect(nav).not.toMatch(/\.src\b(?! =)/);
    // The topic took the rows example from the base (ARCHITECTURE 6): the cap of GUIDE_TOPIC_MAX in mcp-budget.test.ts.
    expect(new TextEncoder().encode(nav).byteLength).toBeLessThanOrEqual(3_447);
  });

  it("quotes the CSP u.kartka actually sends, and every CDN it names is allowed there", () => {
    expect(guideText("limits")).toContain(AGENT_HTML_CSP);
    for (const cdn of ALLOWED_CDNS) expect(AGENT_HTML_CSP).toContain(cdn);
  });

  it("the basics point to the limits topic, which holds the exact numbers (7.1, decision 79)", () => {
    const basics = guideText();
    // The CSP line and the daily ceilings left the basics; each place that needs them names the topic.
    expect(basics).not.toContain(AGENT_HTML_CSP);
    expect(basics).not.toContain("1,000,000");
    expect(basics).toContain('The exact policy: guide {topic: "limits"}.');
    expect(basics).toContain('rate_limited until 00:00 UTC: guide {topic: "limits"}.');
    expect(basics).toContain('kartka_read {ref, find: "<text>"}');
    expect(basics).toContain("data_query {ref} lists the collections");
    const limits = guideText("limits");
    for (const must of ["100 files", "250 MB", "2 MB each", "10 MB in all", "25 MB each", "24 KB", "1 GB", "10,000 files", "1,000,000", "500 uploads", "2 GB"]) {
      expect(limits, must).toContain(must);
    }
  });
});
