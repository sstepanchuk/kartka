// HTML character references in text taken from markup: `&#65;`, `&#x41;`, and the named ones a reader knows. Two
// readers decode them, each with its own names and digit bounds: the image rewrite (images/decode.ts, the names a
// URL may use) and the agent view's extractor (view/extract/text.ts, the names prose uses). Numbers follow the HTML
// parser; a name the reader does not know, or one without its `;`, stays as written.

/** The character of a numeric reference: U+FFFD for a null, a surrogate or a number past Unicode (the HTML rule). */
function fromCode(code: number): string {
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(code);
}

/**
 * A decoder of the references in a text: decimal ones of up to `digits` digits, hex ones of up to `digits - 1`, and
 * the names that `named` knows (2 to 32 letters and digits, then `;`). Each text is decoded once, never repeatedly.
 */
export function refDecoder(named: (name: string) => string | undefined, digits: number): (text: string) => string {
  const numbers = `#(\\d{1,${digits}});?|#[xX]([0-9a-fA-F]{1,${digits - 1}});?`;
  const re = new RegExp(`&(?:${numbers}|([A-Za-z][A-Za-z0-9]{1,31});)`, "g");
  const one = (m: string, dec: string | undefined, hex: string | undefined, name: string): string =>
    dec !== undefined ? fromCode(Number(dec)) : hex !== undefined ? fromCode(parseInt(hex, 16)) : (named(name) ?? m);
  return (text) => (text.includes("&") ? text.replace(re, one) : text);
}
