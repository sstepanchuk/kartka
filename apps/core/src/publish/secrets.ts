// Publish-time secret scan (ARCHITECTURE 7, 10.2.7). Everything an agent publishes is readable by anyone with a
// link, so likely credentials are refused with an explanation. Findings name the file, line and kind, never the
// matched text: the tool result goes back into the chat transcript.

import { HOST } from "@kartka/site/hosts";

export type SecretFinding = { path: string; line: number; kind: string; why: string };

type Rule = { kind: string; re: RegExp; why: string; check?: (match: string) => boolean };

const hasLettersAndDigits = (s: string): boolean => /[A-Za-z]/.test(s) && /[0-9]/.test(s);

// The hosts come from the deployment's config, so their rules are built here; a host only has letters, digits,
// "-" and ".", and only the dots need escaping.
const hostRe = (host: string): string => host.replaceAll(".", "\\.");

// Ordered from most to least specific; one finding per line is enough to make the agent look.
const RULES: readonly Rule[] = [
  { kind: "private_key", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/, why: "a PEM private key" },
  { kind: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, why: "an AWS access key id" },
  { kind: "github_token", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/, why: "a GitHub token" },
  { kind: "gitlab_token", re: /\bglpat-[A-Za-z0-9_-]{20,}/, why: "a GitLab token" },
  { kind: "slack_token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/, why: "a Slack token" },
  { kind: "slack_webhook", re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/, why: "a Slack webhook URL" },
  { kind: "stripe_key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/, why: "a Stripe live secret key" },
  { kind: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/, why: "an Anthropic API key" },
  {
    kind: "openai_key",
    re: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/,
    why: "an OpenAI API key",
  },
  { kind: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{35}\b/, why: "a Google API key" },
  { kind: "huggingface_token", re: /\bhf_[A-Za-z0-9]{34,}\b/, why: "a Hugging Face token" },
  { kind: "npm_token", re: /\bnpm_[A-Za-z0-9]{36}\b/, why: "an npm token" },
  { kind: "sendgrid_key", re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/, why: "a SendGrid API key" },
  { kind: "telegram_bot_token", re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/, why: "a Telegram bot token" },
  {
    kind: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    why: "a signed JWT (bearer credential)",
  },
  {
    kind: "url_credentials",
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftp|https?):\/\/[^\s:@/'"]+:[^\s@/'"]+@/,
    why: "a URL with a password in it",
  },
  // Our own capability URLs: a page that embeds one hands that person's (or the owner's) access to every viewer. The
  // token class takes `~` too: a follow URL `/<B>/<A>~<token of A>/` (ARCHITECTURE 4.11) carries a token of card A.
  {
    kind: "kartka_link",
    re: new RegExp(`(?<![A-Za-z0-9.-])${hostRe(HOST.shell)}\\/[a-z0-9]{12}\\/[A-Za-z0-9_~-]{8,}\\.[A-Za-z0-9_.-]{10,}`),
    why: "a kartka link with its access token; never put links or owner tokens into a page",
  },
  {
    kind: "kartka_content_token",
    re: new RegExp(`\\b${hostRe(HOST.content)}\\/[a-z0-9]{12}\\/[0-9]{9,11}\\.[A-Za-z0-9_-]{22}`),
    why: "a u.kartka URL with a content token (expires in 24 h); refer to your own files by relative path",
  },
  {
    kind: "env_assignment",
    re: /^\s*(?:export\s+)?[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*['"]?([^\s'"#]{8,})/,
    why: "a .env-style secret assignment",
  },
  {
    kind: "secret_assignment",
    re: /\b(?:api[_-]?key|api[_-]?secret|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|bearer|password|passwd)\b["']?\s*[:=]\s*["'`]([A-Za-z0-9_\-+/=.]{20,})["'`]/i,
    why: "a hard-coded secret value",
    check: hasLettersAndDigits,
  },
];

// Files that are secrets by name, whatever their content.
const SECRET_FILE_RE =
  /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

export const FINDINGS_MAX = 20;
// Minified bundles can have megabyte-long lines; regexes run per line, so very long lines are scanned in slices.
const LINE_SLICE = 16_384;

function scanLine(path: string, lineNo: number, line: string, out: SecretFinding[]): void {
  for (const rule of RULES) {
    for (let start = 0; start < line.length; start += LINE_SLICE) {
      // Overlap slices so a match on a boundary is still seen.
      const part = line.slice(Math.max(0, start - 256), start + LINE_SLICE);
      const m = rule.re.exec(part);
      if (m && (!rule.check || rule.check(m[1] ?? m[0]))) {
        out.push({ path, line: lineNo, kind: rule.kind, why: rule.why });
        return;
      }
    }
  }
}

/** Scans one text file. Stops at FINDINGS_MAX findings across calls that share `out`. */
export function scanText(path: string, text: string, out: SecretFinding[] = []): SecretFinding[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (SECRET_FILE_RE.test(base)) {
    out.push({ path, line: 0, kind: "secret_file", why: "a file name that usually holds credentials" });
  }
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length && out.length < FINDINGS_MAX; i++) scanLine(path, i + 1, lines[i] ?? "", out);
  return out;
}

/** Scans a binary file: only its name (content of images, fonts and wasm is not text). */
export function scanName(path: string, out: SecretFinding[] = []): SecretFinding[] {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (SECRET_FILE_RE.test(base)) {
    out.push({ path, line: 0, kind: "secret_file", why: "a file name that usually holds credentials" });
  }
  return out;
}
