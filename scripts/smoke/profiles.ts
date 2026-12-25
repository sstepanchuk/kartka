// What a deploy must answer, as smoke expects it: the production hosts (the one module that reads them: HOST from
// packages/site/src/hosts.ts, ACCESS from apps/core/src/generated/deploy.gen.ts) and the header profiles of
// ARCHITECTURE 10.1.

import { ACCESS } from "../../apps/core/src/generated/deploy.gen.ts";
import { HOST } from "../../packages/site/src/hosts.ts";

/** The two hosts (Q97): the domain (shell, /mcp, /open) and u.<domain> (agent content, the image proxy under /img/). */
export const PROD = {
  shell: `https://${HOST.shell}`,
  content: `https://${HOST.content}`,
} as const;
/** The MCP endpoint, as a connector names it, and the Access application the token is for. */
export const MCP_URL = `${PROD.shell}/mcp`;

export type HostKey = keyof typeof PROD;

// Expected headers, typed out from ARCHITECTURE 10.1 and scripts/configure.ts shellHeaders (not imported, so a drift
// in the code shows up here). Only the hosts come from the config. They name the production origins even in local
// dev: the code has them built in.

export const SHELL_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    `connect-src 'self' wss://${HOST.shell}; frame-src ${PROD.content}; frame-ancestors 'none'; ` +
    "base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "x-content-type-options": "nosniff",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "cross-origin-opener-policy": "same-origin",
};

/** Every answer of the owner routes /open/<id> (core edge/headers.ts OWNER), the plain 404 included. */
export const OWNER_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
};

/** A JSON answer to the shell's own requests there (the token, the links): only the shell's origin may read it. */
export const OWNER_JSON_HEADERS = {
  ...OWNER_HEADERS,
  "content-type": "application/json; charset=utf-8",
  "cross-origin-resource-policy": "same-origin",
};

const CDNS = "https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com";
export const AGENT_HTML_HEADERS = {
  "content-security-policy":
    "sandbox allow-scripts allow-forms; " +
    "default-src 'none'; " +
    `script-src 'unsafe-inline' ${CDNS} ${PROD.content}; ` +
    `style-src 'unsafe-inline' https://fonts.googleapis.com ${CDNS} ${PROD.content}; ` +
    `font-src https://fonts.gstatic.com ${CDNS} ${PROD.content} data:; ` +
    `img-src ${PROD.content} data: blob:; ` +
    `media-src ${PROD.content} data: blob:; ` +
    `connect-src ${PROD.content}; ` +
    "frame-src 'none'; " +
    "base-uri 'none'; " +
    "form-action 'none'; " +
    `frame-ancestors ${PROD.shell}`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "access-control-allow-origin": "*",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

/** The image proxy's replies, on the content host under /img/ (ARCHITECTURE 10.1, 9.9 step 5). */
export const IMAGE_HEADERS = {
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
};

export const FILES_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
};

/** `Vary` on every answer of the share URL: the four headers that detection reads (ARCHITECTURE 9.10 step 2). */
export const SHARE_VARY = "Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest";

/** The text view on the shell host (ARCHITECTURE 10.1): index.md and the text answers of the share URL. */
export const TEXT_VIEW_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
};
export const PLAIN = "text/plain; charset=utf-8";
export const MARKDOWN = "text/markdown; charset=utf-8";

/**
 * Synthetic user agents (ARCHITECTURE 9.10 step 1): a browser without the navigate pair (rule 7, the shell), an AI
 * chat's fetcher (rule 5, the text view) and a link-preview bot (rule 4, the shell with the title).
 */
export const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
export const CLAUDE_USER_UA = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)";
export const PREVIEW_BOT_UA = "TelegramBot (like TwitterBot)";

/** Headers the Worker sets on data.json (ARCHITECTURE 3.2). */
export const DATA_JSON_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "x-content-type-options": "nosniff",
};

/** The Zero Trust team domain: the authorization server of the protected resource metadata. */
export const TEAM_DOMAIN = ACCESS.teamDomain;
