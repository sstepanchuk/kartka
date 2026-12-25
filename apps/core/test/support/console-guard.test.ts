/// <reference types="vite/client" />
// Self-test of the log guard (console-guard.ts, CODEMAP 8): every token kind, a URL and a secret are
// found and named by kind (never echoed); the lines the code really logs pass; the guard captures what this isolate
// logs; and every golden test file calls it (a golden file added without the guard fails here).

import type { ArtifactId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { formatUploadToken } from "../../src/lib/upload-token.ts";
import { contentUrl, shellUrl } from "@kartka/site/address";
import { mintContentToken, mintLinkToken, mintOwnerToken, mintViewToken } from "../../src/tokens/mac.ts";
import { FOLLOW_SEP } from "@kartka/proto/address";
import { signAccess } from "./access.ts";
import { findTokens, guardConsole, type LogLine } from "./console-guard.ts";

const lines = guardConsole();

const ID = "cg0000000001" as ArtifactId;
const LINK = "CgLinkAa" as LinkId;
const MID = "CgMidAaa" as MemberId;
const REV = "v3-cgcgcgcg" as Revision;
const NOW = 2_000_000_000;

const line = (text: string): LogLine => ({ method: "error", text });

describe("support/console-guard: findTokens", () => {
  it("finds every token kind, a URL with or without a token, and a secret; the report never holds the match", async () => {
    const link = await mintLinkToken(env.K_LINK, ID, LINK);
    const owner = (await mintOwnerToken(env.K_LINK, ID, MID, NOW)).token;
    const content = (await mintContentToken(env.K_CONTENT, ID, REV, NOW)).token;
    const view = (await mintViewToken(env.K_VIEW, ID, { kind: "link", linkId: LINK }, NOW)).token;
    const follow = `${ID}${FOLLOW_SEP}${link}`;
    const upload = formatUploadToken("ab".repeat(32), "S".repeat(43));
    const jwt = await signAccess("guard@example.com");
    const cases: [string, string, string][] = [
      ["a link token", `failed for ${link} today`, "mac token"],
      ["an owner token", `token=${owner}`, "mac token"],
      ["a content token", `ct ${content}`, "mac token"],
      ["a view session", `"${view}"`, "mac token"],
      ["a follow token", `follow ${follow}`, "mac token"],
      ["an upload token", `PUT ${upload}`, "upload token"],
      ["an Access assertion", `jwt ${jwt}`, "jwt"],
      ["a person's link", `opened ${shellUrl(ID, link)}`, "url with a token"],
      ["a content URL", `fetch ${contentUrl(ID, content, REV, "index.html")}`, "url with a token"],
      ["a plain URL", "fetch https://pics.e2e.test/cat.png failed", "url"],
      ["a secret", `key ${env.K_LINK}`, "secret"],
    ];
    for (const [name, text, kind] of cases) {
      const found = findTokens([line(text)]);
      expect(found, name).toHaveLength(1);
      expect(found[0]?.kinds, name).toContain(kind);
      for (const secret of [link, owner, content, view, upload, jwt, env.K_LINK])
        expect(found[0]?.redacted, name).not.toContain(secret);
    }
  });

  it("passes what the code logs: ids, revs, emails, hashes, file names and its error texts", () => {
    const clean = [
      "purge failed; the armed alarm retries it zp0000000001 Error: test: R2 list failed",
      "space sync failed cg0000000001 Error: test: DO unavailable",
      `mcp tool link_log failed: test: the opens query failed`,
      "kartka_publish: a link failed: test: createLink failed",
      `publish: link check failed: ${"0".repeat(64)}`,
      `{"id":"${ID}","link_id":"${LINK}","mid":"${MID}","rev":"${REV}","by":"golden@example.com"}`,
      "space: staged upload delete failed: up/<space>/U5fbjp22IttQa1zCKvwL9Q",
      "a.b.c and v1.2.3 and receipt.webp and image/svg+xml",
      `mcp tool kartka_read: answer of 30000 bytes is over the 24576 byte cap`,
    ];
    expect(findTokens(clean.map(line))).toEqual([]);
  });

  it("captures what this isolate logs, every method, in order", () => {
    const from = lines.length;
    console.info("guard: an info line");
    console.warn("guard: a warning", { n: 1 });
    expect(lines.slice(from)).toEqual([
      { method: "info", text: "guard: an info line" },
      { method: "warn", text: 'guard: a warning {"n":1}' },
    ]);
  });
});

describe("support/console-guard: the ratchet", () => {
  it("every golden test file calls guardConsole() at module scope", () => {
    const files = import.meta.glob(
      [
        "../mcp/golden/*.test.ts",
        "../routes/*.test.ts",
        "../do/compat-*.test.ts",
        "../view/golden/*.test.ts",
        "../oracle/*.test.ts",
        "../**/golden/**/*.test.ts",
      ],
      {
        query: "?raw",
        import: "default",
        eager: true,
      },
    ) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(10);
    const missing = Object.entries(files)
      .filter(([, text]) => !/^guardConsole\(\);$/m.test(text))
      .map(([path]) => path)
      .sort();
    expect(missing, "golden test files without guardConsole() (support/console-guard.ts)").toEqual([]);
  });
});
