// view/detect.ts (ARCHITECTURE 9.10 step 1): every rule in order, the Accept q edge cases, and the
// request shapes of the common fetchers. The user agents are synthetic: they keep the tokens and the form of the
// real strings, without vendor URLs or addresses.
import { describe, expect, it } from "vitest";
import {
  AGENT_VARY,
  BROWSER_AGENT_TOKENS,
  negotiate,
  prefersMarkdown,
  PREVIEW_BOT_TOKENS,
  USER_FETCHER_TOKENS,
  type AgentChoice,
} from "../../src/view/detect.ts";

const SHARE = "https://kartka.example.com/abc123def456/Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA/";
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const CHROME_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const NAVIGATE = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };

function choice(headers: Record<string, string>, query = ""): AgentChoice {
  return negotiate(new URL(`${SHARE}${query}`), new Headers(headers));
}

describe("prefersMarkdown (rule 2)", () => {
  it("needs text/markdown or text/x-markdown with q > 0", () => {
    expect(prefersMarkdown(null)).toBe(false);
    expect(prefersMarkdown("")).toBe(false);
    expect(prefersMarkdown("text/markdown")).toBe(true);
    expect(prefersMarkdown("text/x-markdown")).toBe(true);
    expect(prefersMarkdown("TEXT/X-MARKDOWN;Q=0.7, */*;q=0.5")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0")).toBe(false);
    expect(prefersMarkdown("*/*")).toBe(false);
    expect(prefersMarkdown("text/*")).toBe(false);
    expect(prefersMarkdown("text/plain, application/json")).toBe(false);
  });

  it("compares with the most specific range that matches text/html; a tie goes to markdown", () => {
    expect(prefersMarkdown("text/markdown, text/html, */*")).toBe(true);
    expect(prefersMarkdown("text/html;q=0.5, text/markdown;q=0.5")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.5, text/html")).toBe(false);
    expect(prefersMarkdown("text/html, text/markdown;q=0.9, */*")).toBe(false);
    expect(prefersMarkdown("text/*;q=0.9, text/markdown;q=0.9")).toBe(true);
    expect(prefersMarkdown("text/*;q=0.9, text/markdown;q=0.8")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0.5, */*")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0.5, */*;q=0.4")).toBe(true);
    // text/html is more specific than text/*, whatever their q.
    expect(prefersMarkdown("text/markdown;charset=utf-8;q=0.8, text/*;q=0.9, text/html;q=0.7")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.8, text/html;q=0.9, text/*;q=0.1")).toBe(false);
  });

  it("drops a range with a bad q", () => {
    expect(prefersMarkdown("text/markdown;q=abc")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=1.5")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=-1")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=.5")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.500")).toBe(true);
    // More than 5 characters is a bad q, even when it is a number from 0 to 1.
    expect(prefersMarkdown("text/markdown;q=0.5000")).toBe(false);
    // A bad text/html range does not count either, so nothing matches text/html.
    expect(prefersMarkdown("text/markdown;q=0.2, text/html;q=x")).toBe(true);
  });

  it("a long q fails fast: no quadratic backtracking before the HMAC check", () => {
    const digits = "1".repeat(100 * 1024);
    const t = Date.now();
    expect(prefersMarkdown(`text/markdown;q=${digits}x`)).toBe(false);
    expect(prefersMarkdown(`text/markdown;q=${digits}`)).toBe(false);
    expect(prefersMarkdown(`text/markdown;q=0.${digits}x, text/plain;q=.${digits}`)).toBe(false);
    // The quadratic pattern took seconds here; the length check takes microseconds. A loose bound, so CI never flakes.
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it("the Accept of each fetcher", () => {
    // Claude Code, Cursor, OpenCode, the MCP fetch server, VS Code.
    expect(prefersMarkdown("text/markdown, text/html, */*")).toBe(true);
    expect(
      prefersMarkdown(
        "text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.8,application/xml;q=0.7,image/webp;q=0.6,*/*;q=0.5",
      ),
    ).toBe(true);
    expect(
      prefersMarkdown("text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1"),
    ).toBe(true);
    expect(prefersMarkdown("text/markdown, text/html;q=0.9, */*;q=0.8")).toBe(true);
    expect(
      prefersMarkdown("text/markdown, text/html;q=0.9, application/xhtml+xml;q=0.9, application/xml;q=0.8, */*;q=0.7"),
    ).toBe(true);
    // Browsers, ChatGPT-User, LangChain.
    expect(prefersMarkdown(CHROME_ACCEPT)).toBe(false);
    expect(prefersMarkdown("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")).toBe(false);
  });
});

describe("negotiate", () => {
  it("rule 1: view=app always gives the shell", () => {
    expect(choice({ Accept: "text/markdown", "User-Agent": "curl/8.7.1" }, "?view=app")).toBe("shell");
    expect(choice({ "User-Agent": "TelegramBot (like TwitterBot)" }, "?x=1&view=app")).toBe("shell");
    expect(choice({ Accept: "text/markdown" }, "?view=x&view=app")).toBe("shell");
    expect(choice({ Accept: "text/markdown" }, "?view=APP")).toBe("markdown");
    expect(choice({ Accept: "text/markdown" }, "?view=")).toBe("markdown");
  });

  it("rule 2 comes before the navigate pair and the user agent", () => {
    expect(choice({ Accept: "text/markdown", ...NAVIGATE, "User-Agent": CHROME })).toBe("markdown");
    expect(choice({ Accept: "text/markdown", "User-Agent": "TelegramBot (like TwitterBot)" })).toBe("markdown");
  });

  it("rule 3: only the exact navigate pair", () => {
    expect(choice({ ...NAVIGATE, "User-Agent": CHROME, Accept: CHROME_ACCEPT })).toBe("shell");
    // A plain client with the pair still gets the shell: rule 3 comes before rule 6.
    expect(choice({ ...NAVIGATE, "User-Agent": "curl/8.7.1" })).toBe("shell");
    expect(choice({ ...NAVIGATE, "User-Agent": "facebookexternalhit/1.1" })).toBe("shell");
    expect(choice({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe", "User-Agent": "curl/8.7.1" })).toBe(
      "plain",
    );
    expect(choice({ "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "document", "User-Agent": "curl/8.7.1" })).toBe(
      "plain",
    );
    expect(choice({ "Sec-Fetch-Mode": "navigate", "User-Agent": "curl/8.7.1" })).toBe("plain");
    expect(choice({ "Sec-Fetch-Mode": "Navigate", "Sec-Fetch-Dest": "document", "User-Agent": "curl/8.7.1" })).toBe(
      "plain",
    );
  });

  it("rule 4: preview bots get the title, also when they do not start with Mozilla/", () => {
    for (const ua of [
      "TelegramBot (like TwitterBot)",
      "Twitterbot/1.0",
      "facebookexternalhit/1.1 Facebot Twitterbot/1.0",
      "facebookexternalhit/1.1",
      "meta-externalagent/1.1",
      "Slackbot-LinkExpanding 1.0",
      "Mozilla/5.0 (compatible; Discordbot/2.0)",
      "LinkedInBot/1.0 (compatible; Mozilla/5.0; Jakarta Commons-HttpClient/4.3)",
      "WhatsApp/2.23.20.0 A",
      "WhatsApp/2",
      "SkypeUriPreview Preview/0.5",
      "Viber/21.0",
      "Mozilla/5.0 (compatible; Snap URL Preview Service; bot)",
      "Mozilla/5.0 (compatible; redditbot/1.0)",
      "Mozilla/5.0 (compatible; Embedly/0.2)",
      "Mastodon/4.3.0 (http.rb/5.2.0)",
      "Mozilla/5.0 (compatible; Bluesky Cardyb/1.1)",
      "TELEGRAMBOT",
    ]) {
      expect(choice({ "User-Agent": ua, Accept: "*/*" }), ua).toBe("title");
    }
  });

  it("rule 5: user fetchers get the text, unless a browser-agent token is there too", () => {
    for (const ua of [
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0",
      "Mozilla/5.0 (compatible; Perplexity-User/1.0)",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36 (compatible; Google-GeminiNotebook)",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0)",
      "meta-externalfetcher/1.1",
      "Mozilla/5.0 claude-user/2.0",
    ]) {
      expect(choice({ "User-Agent": ua, Accept: CHROME_ACCEPT }), ua).toBe("plain");
    }
    expect(choice({ "User-Agent": "Mozilla/5.0 HeadlessChrome/145.0 Claude-User/1.0" })).toBe("shell");
    expect(choice({ "User-Agent": "Mozilla/5.0 (compatible; Claude-Agent/1.0; Claude-User/1.0) Chrome/154.0" })).toBe(
      "shell",
    );
  });

  it("GoogleAgent-URLContext is a user fetcher; Google-Agent drives a browser", () => {
    expect(choice({ "User-Agent": "GoogleAgent-URLContext", Accept: "*/*" })).toBe("plain");
    expect(choice({ "User-Agent": "Mozilla/5.0 (compatible; GoogleAgent-URLContext)", Accept: "*/*" })).toBe("plain");
    const mariner =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko; compatible; Google-Agent) Chrome/140.0.0.0 Safari/537.36";
    expect(choice({ "User-Agent": mariner, Accept: CHROME_ACCEPT })).toBe("shell");
  });

  it("rule 6: no user agent, an empty one, or one that does not start with Mozilla/", () => {
    expect(choice({})).toBe("plain");
    expect(choice({ "User-Agent": "" })).toBe("plain");
    for (const ua of [
      "curl/8.7.1",
      "python-requests/2.32.3",
      "Go-http-client/2.0",
      "node",
      "ModelContextProtocol/1.0 (Autonomous)",
      "mozilla/5.0",
    ]) {
      expect(choice({ "User-Agent": ua, Accept: "*/*" }), ua).toBe("plain");
    }
  });

  it("rule 7: anything else that starts with Mozilla/ gets the shell", () => {
    // Safari before 16.4, a web view, an unknown agent: no navigate pair, a browser user agent.
    expect(
      choice({
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 15_7 like Mac OS X) AppleWebKit/605.1.15 Version/15.6 Mobile/15E148 Safari/604.1",
      }),
    ).toBe("shell");
    expect(choice({ "User-Agent": CHROME, Accept: CHROME_ACCEPT, "Sec-Fetch-Mode": "cors" })).toBe("shell");
  });

  it("the requests of Claude Code, claude.ai, ChatGPT, Gemini, Node and a browser", () => {
    expect(choice({ "User-Agent": "Claude-User (claude-code/2.1.121)", Accept: "text/markdown, text/html, */*" })).toBe(
      "markdown",
    );
    expect(choice({ "User-Agent": "axios/1.8.4", Accept: "text/markdown, text/html, */*" })).toBe("markdown");
    expect(
      choice({
        "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)",
        Accept: "*/*",
      }),
    ).toBe("plain");
    expect(
      choice({
        "User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9",
      }),
    ).toBe("plain");
    expect(choice({ "User-Agent": "GoogleAgent-URLContext", Accept: "*/*" })).toBe("plain");
    expect(choice({ "User-Agent": "node", Accept: "*/*", "Accept-Language": "*", "Sec-Fetch-Mode": "cors" })).toBe(
      "plain",
    );
    expect(
      choice({
        "User-Agent": CHROME,
        Accept: CHROME_ACCEPT,
        ...NAVIGATE,
        "Sec-Fetch-User": "?1",
        "Sec-Fetch-Site": "none",
      }),
    ).toBe("shell");
    // Cursor: a Chrome user agent and Sec-Fetch headers, but markdown first.
    expect(
      choice({ "User-Agent": CHROME, Accept: "text/markdown,text/html;q=0.9,*/*;q=0.5", "Sec-Fetch-Mode": "no-cors" }),
    ).toBe("markdown");
  });

  it("the token lists and Vary", () => {
    expect(AGENT_VARY).toBe("Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest");
    expect(PREVIEW_BOT_TOKENS).toHaveLength(16);
    expect(USER_FETCHER_TOKENS).toHaveLength(7);
    expect(BROWSER_AGENT_TOKENS).toEqual(["Claude-Agent", "Google-Agent", "Manus-User", "HeadlessChrome"]);
    // No crawler is a user fetcher.
    for (const crawler of ["ClaudeBot", "GPTBot", "OAI-SearchBot", "PerplexityBot"]) {
      expect(choice({ "User-Agent": `Mozilla/5.0 (compatible; ${crawler}/1.0)` }), crawler).toBe("shell");
    }
  });
});
