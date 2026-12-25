// Agent HTML rules shared by the Worker (u.kartka serves the page, ARCHITECTURE 3.4, 10.1) and the chat viewer
// (which puts the same page into a srcdoc frame, 9.7). Pure string code: no DOM, no Workers APIs, so both import it.

// What the HTML parser passes over before it opens <html>: whitespace, comments (including the abrupt "<!-->"
// forms), the doctype and bogus comments ("<?xml ...>", "<!foo>"). Not a BOM: only a leading one is dropped (by the
// decoder); anywhere later it is text, which would open <body> before our tags (headStart skips it at 0 only). Anything put before these would drop
// the page into quirks mode or land inside a comment. An unclosed comment is left alone: it runs to the end of the
// file, so nothing after it would render anyway. A doctype ends at its first ">" even inside quotes, as in the
// tokenizer.
const PROLOG_RE = /(?:[\t\n\f\r ]|<!--(?:-?>|[\s\S]*?--!?>)|<!(?!--)[^>]*>|<\?[^>]*>)*/y;

const WS = "\t\n\f\r ";

function isWs(c: string | undefined): boolean {
  return c !== undefined && WS.includes(c);
}

/**
 * Where the start tag `<name ...>` at `at` ends, scanned as the WHATWG tokenizer does, or `at` when there is no such
 * tag there or it never closes (the parser then drops it at the end of the file). A regex is not enough: a quote
 * opens a value only right after `=`; inside a name or an unquoted value it is a plain character, and the tag ends
 * at the first `>`. Taking such a quote for a value would let a page put a script before our insertion point.
 */
function startTagEnd(html: string, at: number, name: string): number {
  const open = `<${name}`;
  if (html.slice(at, at + open.length).toLowerCase() !== open) return at;
  let i = at + open.length;
  // The exact name: <header> or <html-foo> is another tag.
  const next = html[i];
  if (!(isWs(next) || next === "/" || next === ">")) return at;
  const n = html.length;
  while (i < n) {
    const c = html[i];
    // Before an attribute name: whitespace and a "/" not followed by ">" are skipped.
    if (isWs(c) || c === "/") {
      i++;
      continue;
    }
    if (c === ">") return i + 1;
    // An attribute name: its first character may be anything here, "=" and quotes included.
    i++;
    while (i < n && !isWs(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    let j = i;
    while (isWs(html[j])) j++;
    if (html[j] !== "=") {
      i = j;
      continue;
    }
    // The value: quoted only when a quote comes first, else up to whitespace or ">".
    i = j + 1;
    while (isWs(html[i])) i++;
    const q = html[i];
    if (q === '"' || q === "'") {
      const close = html.indexOf(q, i + 1);
      if (close < 0) return at;
      i = close + 1;
      continue;
    }
    while (i < n && !isWs(html[i]) && html[i] !== ">") i++;
  }
  return at;
}

function skip(re: RegExp, html: string, at: number): number {
  re.lastIndex = at;
  return re.exec(html) ? re.lastIndex : at;
}

/**
 * Where the first thing inside <head> goes: after the prolog and the <html>/<head> start tags, or where the parser
 * would open the implied head. Only the leading prolog and those two start tags are scanned, so a "<head>" in a
 * comment, string or body text is never taken for the real one, and nothing the page wrote can run before it.
 * u.kartka puts rt.js here (3.4); the chat viewer puts its CSP <meta> and <base> here, just before rt.js (9.7).
 */
export function headStart(html: string): number {
  let at = skip(PROLOG_RE, html, html.startsWith("\uFEFF") ? 1 : 0);
  at = startTagEnd(html, at, "html");
  at = skip(PROLOG_RE, html, at);
  return startTagEnd(html, at, "head");
}

/** Script, style and font CDNs that agent pages may load (decision 11). */
export const AGENT_CDNS = ["https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://unpkg.com"] as const;
/** Google Fonts: the stylesheet host and the font file host. */
export const FONT_CSS_ORIGIN = "https://fonts.googleapis.com";
export const FONT_FILE_ORIGIN = "https://fonts.gstatic.com";

/** Origins in the agent policy: the content host (the page's files and the image proxy), the link frame's parent. */
type AgentOrigins = { content: string; shell: string };

/**
 * The agent HTML policy (ARCHITECTURE 10.1), one line. An image from another site loads only through the signed
 * proxy on the content host's own origin (9.9, Q92), never by a wildcard, so `img-src` names no other host.
 * - `link`: the u.kartka response header. The frame is sandboxed by the header and only the shell may embed it.
 * - `chat`: the `<meta>` the viewer puts first in the srcdoc frame (9.7). A meta policy cannot carry `sandbox` or
 *   `frame-ancestors` (the iframe's sandbox attribute does that job), and `base-uri` must allow the viewer's own
 *   `<base>` on u.kartka. The host's policy applies on top; this only narrows it to what the page gets by link.
 */
export function agentCsp(origins: AgentOrigins, frame: "link" | "chat"): string {
  const cdns = AGENT_CDNS.join(" ");
  const c = origins.content;
  const directives = [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${cdns} ${c}`,
    `style-src 'unsafe-inline' ${FONT_CSS_ORIGIN} ${cdns} ${c}`,
    `font-src ${FONT_FILE_ORIGIN} ${cdns} ${c} data:`,
    `img-src ${c} data: blob:`,
    `media-src ${c} data: blob:`,
    `connect-src ${c}`,
    "frame-src 'none'",
    frame === "link" ? "base-uri 'none'" : `base-uri ${c}`,
    "form-action 'none'",
  ];
  if (frame === "chat") return directives.join("; ");
  return ["sandbox allow-scripts allow-forms", ...directives, `frame-ancestors ${origins.shell}`].join("; ");
}

/** `value` escaped for a double-quoted HTML attribute. */
export function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** `html` with `text` inserted at `headStart`: before anything of the page, after its doctype and head start tags. */
export function insertAtHead(html: string, text: string): string {
  const at = headStart(html);
  return html.slice(0, at) + text + html.slice(at);
}

/**
 * The chat frame's srcdoc: the u.kartka HTML (rt.js already inlined) with the chat policy and a `<base>` for the
 * page's relative URLs inserted at `headStart`, so the doctype stays first and both come before rt.js.
 * `base` is `contentUrl(id, ct, rev)`: `https://<content host>/<id>/<ct>/<rev>/`.
 */
export function chatSrcdoc(html: string, base: string, origins: AgentOrigins): string {
  const at = headStart(html);
  const head =
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(agentCsp(origins, "chat"))}">` +
    `<base href="${escapeAttr(base)}">`;
  return html.slice(0, at) + head + html.slice(at);
}
