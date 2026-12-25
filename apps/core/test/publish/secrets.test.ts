// The publish-time secret scan (publish/secrets.ts; ARCHITECTURE 7, 10.2.7): the kinds it finds, what it leaves alone,
// secret file names and very long lines. A finding never carries the matched text.
import { describe, expect, it } from "vitest";
import { scanName, scanText } from "../../src/publish/secrets.ts";
import { ORIGIN } from "@kartka/site/hosts";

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
