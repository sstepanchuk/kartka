// Who asks for a share link (ARCHITECTURE 9.10 step 1; decisions Q100, Q102). Pure code: it reads the query and four
// request headers, so it costs no I/O. Browsers and every client that is not sure get the shell. Agents get the
// text view. Link-preview bots get the shell with the artifact title.

/** What `/<id>/<token>/` answers: the shell, the shell with the title, or the text view in one of two types. */
export type AgentChoice = "shell" | "title" | "markdown" | "plain";

/**
 * Link-preview bots (rule 4), as of 2026-12-22. They need `text/html`. iMessage sends `facebookexternalhit`, and
 * Signal sends `WhatsApp/2`.
 */
export const PREVIEW_BOT_TOKENS: readonly string[] = [
  "TelegramBot",
  "Twitterbot",
  "facebookexternalhit",
  "Facebot",
  "meta-externalagent",
  "Slackbot",
  "Discordbot",
  "LinkedInBot",
  "WhatsApp",
  "SkypeUriPreview",
  "Viber",
  "Snap URL Preview",
  "redditbot",
  "Embedly",
  "Mastodon",
  "Bluesky",
];

/** Fetchers that act for a person in an AI chat and run no JavaScript (rule 5), as of 2026-12-22. */
export const USER_FETCHER_TOKENS: readonly string[] = [
  "Claude-User",
  "ChatGPT-User",
  "Perplexity-User",
  "GoogleAgent-URLContext",
  "Google-GeminiNotebook",
  "MistralAI-User",
  "meta-externalfetcher",
];

/**
 * Agents that drive a real browser and run JavaScript, so they keep the shell (rule 5), as of 2026-12-22.
 * `GoogleAgent-URLContext` is not `Google-Agent`: the hyphen differs.
 */
export const BROWSER_AGENT_TOKENS: readonly string[] = ["Claude-Agent", "Google-Agent", "Manus-User", "HeadlessChrome"];

/** The four headers that detection reads. Every answer of `/<id>/<token>/` carries this `Vary`. */
export const AGENT_VARY = "Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest";

/**
 * A q value: digits with at most one dot. No two parts of the pattern can match the same digits, so a failed match
 * costs linear time. A quadratic pattern let one long `q` in `Accept` burn seconds of CPU before the HMAC check.
 */
const Q_RE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
/** The longest q value that counts: `0.123` or `1.000` (RFC 9110 allows 3 decimals). */
const Q_MAX_CHARS = 5;

/** The q of one media range: 1 when absent, null when it is not a number from 0 to 1. */
function qOf(params: readonly string[]): number | null {
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq < 0 || p.slice(0, eq).trim().toLowerCase() !== "q") continue;
    const v = p.slice(eq + 1).trim();
    if (v.length > Q_MAX_CHARS || !Q_RE.test(v)) return null;
    const q = Number(v);
    return q >= 0 && q <= 1 ? q : null;
  }
  return 1;
}

/**
 * Rule 2: the largest q of `text/markdown` or `text/x-markdown` is > 0 and ≥ the q of the most specific range that
 * matches `text/html` (`text/html`, else `text/*`, else `*\/*`, else 0). A range with a bad q does not count.
 */
export function prefersMarkdown(accept: string | null): boolean {
  if (accept === null || accept === "") return false;
  let md = 0;
  // The largest q of each kind of range that matches text/html; -1 while no such range is seen.
  let html = -1;
  let textAny = -1;
  let any = -1;
  for (const range of accept.split(",")) {
    const [type = "", ...params] = range.split(";");
    const q = qOf(params);
    if (q === null) continue;
    switch (type.trim().toLowerCase()) {
      case "text/markdown":
      case "text/x-markdown":
        md = Math.max(md, q);
        break;
      case "text/html":
        html = Math.max(html, q);
        break;
      case "text/*":
        textAny = Math.max(textAny, q);
        break;
      case "*/*":
        any = Math.max(any, q);
        break;
    }
  }
  const h = html >= 0 ? html : textAny >= 0 ? textAny : any >= 0 ? any : 0;
  return md > 0 && md >= h;
}

/** Whether `ua` holds one of `tokens`, compared case-insensitively. `ua` is lowercase already. */
function holds(ua: string, tokens: readonly string[]): boolean {
  return tokens.some((t) => ua.includes(t.toLowerCase()));
}

/** Rules 1–7 in order; the first that matches wins. Reads `view` from the query and four headers; no I/O. */
export function negotiate(url: URL, headers: Headers): AgentChoice {
  // 1. The live page, asked for by name.
  if (url.searchParams.getAll("view").includes("app")) return "shell";
  // 2. No browser sends text/markdown.
  if (prefersMarkdown(headers.get("Accept"))) return "markdown";
  // 3. The one browser signal that plain clients do not send. Node's fetch sends `Sec-Fetch-Mode: cors`.
  if (headers.get("Sec-Fetch-Mode") === "navigate" && headers.get("Sec-Fetch-Dest") === "document") return "shell";
  const ua = headers.get("User-Agent") ?? "";
  const lower = ua.toLowerCase();
  // 4. Before 5 and 6: several bots do not start with `Mozilla/`.
  if (holds(lower, PREVIEW_BOT_TOKENS)) return "title";
  // 5. An AI chat's fetcher, unless it drives a browser.
  if (holds(lower, USER_FETCHER_TOKENS) && !holds(lower, BROWSER_AGENT_TOKENS)) return "plain";
  // 6. curl, Python, Go, Node, ModelContextProtocol and other plain clients.
  if (!ua.startsWith("Mozilla/")) return "plain";
  // 7. A browser without the navigate pair, a web view or an unknown agent: not sure, so the shell.
  return "shell";
}
