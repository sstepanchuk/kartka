// The spellings a URL may take inside a version's text files (ARCHITECTURE 9.9 step 1): HTML character references in
// markup and JS or JSON escapes in scripts and data. Each decoder runs once over one candidate, never repeatedly.

import { refDecoder } from "../lib/char-refs.ts";

// Named references that can appear in a URL's text. Unknown names stay as written, so a URL using one is not
// matched and its image stays blocked; nothing is ever decoded into a wrong URL.
const NAMED: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  sol: "/",
  colon: ":",
  period: ".",
  comma: ",",
  quest: "?",
  equals: "=",
  num: "#",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  lowbar: "_",
  excl: "!",
  plus: "+",
  semi: ";",
  commat: "@",
  lsqb: "[",
  rsqb: "]",
  dollar: "$",
  ast: "*",
  verbar: "|",
  Tab: "\t",
  NewLine: "\n",
};

/**
 * Decodes numeric references and the named ones above. The names are looked up as an object's keys, so a name of
 * Object.prototype (`&toString;`) decodes into that function's source text; no URL matches it either.
 */
export const decodeHtmlEntities = refDecoder((name) => NAMED[name], 8);

const ESCAPE_RE = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([/\\"'`]))/g;

/** Decodes `\/`, `\\`, quotes, `\xHH`, `\uHHHH` and `\u{H...}`. */
export function decodeJsEscapes(text: string): string {
  if (!text.includes("\\")) return text;
  return text.replace(ESCAPE_RE, (_, cp, u, x, c) => {
    if (c !== undefined) return c as string;
    const code = parseInt((cp ?? u ?? x) as string, 16);
    return code > 0x10ffff ? "\uFFFD" : String.fromCodePoint(code);
  });
}
