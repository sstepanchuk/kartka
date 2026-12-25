// FROZEN: apps/core/src/agent/extract.ts lines 146-208 at a4a613657310b349c87f5e092f15426ef61f4d39 (NAMED_REFS, REF_RE, fromCode, decodeRefs),
// copied by git show; the last line exports NAMED_REFS and decodeRefs. Do not edit.
const NAMED_REFS: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["ensp", "\u2002"],
  ["emsp", "\u2003"],
  ["thinsp", "\u2009"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["hellip", "\u2026"],
  ["laquo", "\u00ab"],
  ["raquo", "\u00bb"],
  ["lsaquo", "\u2039"],
  ["rsaquo", "\u203a"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["sbquo", "\u201a"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
  ["bdquo", "\u201e"],
  ["copy", "\u00a9"],
  ["reg", "\u00ae"],
  ["trade", "\u2122"],
  ["euro", "\u20ac"],
  ["pound", "\u00a3"],
  ["yen", "\u00a5"],
  ["cent", "\u00a2"],
  ["times", "\u00d7"],
  ["divide", "\u00f7"],
  ["middot", "\u00b7"],
  ["bull", "\u2022"],
  ["deg", "\u00b0"],
  ["minus", "\u2212"],
  ["plusmn", "\u00b1"],
  ["frac12", "\u00bd"],
  ["frac14", "\u00bc"],
  ["frac34", "\u00be"],
  ["para", "\u00b6"],
  ["sect", "\u00a7"],
  // A soft hyphen is a hint for line breaks, not text.
  ["shy", ""],
]);

const REF_RE = /&(?:#(\d{1,7});?|#[xX]([0-9a-fA-F]{1,6});?|([A-Za-z][A-Za-z0-9]{1,7});)/g;

function fromCode(code: number): string {
  // What the HTML parser does with a null, a surrogate or a number past Unicode.
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(code);
}

/** Decodes numeric references and the fixed named ones. Other names stay as written. */
function decodeRefs(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(REF_RE, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (dec !== undefined) return fromCode(Number(dec));
    if (hex !== undefined) return fromCode(parseInt(hex, 16));
    return NAMED_REFS.get(name as string) ?? m;
  });
}

export { decodeRefs, NAMED_REFS };
