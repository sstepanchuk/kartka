// FROZEN: apps/core/src/images/decode.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// The spellings a URL may take inside a version's text files (ARCHITECTURE 9.9 step 1): HTML character references in
// markup and JS or JSON escapes in scripts and data. Each decoder runs once over one candidate, never repeatedly.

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

function fromCode(code: number): string {
  // What the HTML parser does with a null, a surrogate or a number past Unicode.
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(code);
}

const REF_RE = /&(?:#(\d{1,8});?|#[xX]([0-9a-fA-F]{1,7});?|([A-Za-z][A-Za-z0-9]{1,31});)/g;

/** Decodes numeric references and the named ones above. */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(REF_RE, (m, dec, hex, name) => {
    if (dec !== undefined) return fromCode(Number(dec));
    if (hex !== undefined) return fromCode(parseInt(hex as string, 16));
    return NAMED[name as string] ?? m;
  });
}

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
