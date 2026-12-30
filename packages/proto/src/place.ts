// The place inside a card (ARCHITECTURE 9.17, decision 128): the path after a card's key, which the page sees as
// `location.hash`. Two forms, shared by the Worker, the shell and its tests: the fragment, which the page wrote and
// reads, and the path form, which the top address and the server hold. The fragment goes into the path form with no
// loss (placeOfHash) and comes back byte for byte (hashOfPlace), so two different fragments never get one path form.
// Pure and with no imports. The escape of reserved first segments and the key split live with the path grammar
// (address.ts).

/** Longest place in its path form, characters. */
export const PLACE_MAX = 512;

/** The unreserved characters of RFC 3986: an escape of one of them is the same URI (§6.2.2.2). */
const UNRESERVED_RE = /^[A-Za-z0-9\-._~]$/;

/**
 * The characters that a path segment holds as they are: the unreserved ones, the sub-delimiters but `'` (which the
 * place rule refuses), `:` and `@` (RFC 3986 `pchar`), and `/` between segments.
 */
const KEEP_RE = /^[A-Za-z0-9\-._~!$&()*+,;=:@/]$/;

/**
 * The characters that a fragment may hold as they are and a path segment may not (`?`, `[`, `]`, `^`, `{`, `|`,
 * `}`), and `%`. The path form writes each as its escape, and hashOfPlace decodes only these escapes. So an escape of
 * one of them that the page wrote itself keeps its own spelling in the path form: its `%` goes as `%25`.
 */
const LIFT = "%?[]^{|}";

/**
 * What a place may not hold after decoding: `<`, `>`, `"`, `'`, a backtick, a space, `\`, `#`, a C0 control and DEL.
 * Markup stays out of a decoded place, and a browser or a proxy cannot turn it into another path.
 */
const BAD_RE = /[<>"'`\\# ]/;

/** A run of escapes of bytes from 0x80 (group 1), one other escape (its hex in group 2), or one code point. */
const TOKEN_RE = /((?:%[89A-Fa-f][0-9A-Fa-f])+)|%([0-9A-Fa-f]{2})|[\s\S]/gu;

/** Whether `s` holds a C0 control or DEL (a regex class of them is a lint error). */
const hasControl = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 32 || s.charCodeAt(i) === 127) return true;
  return false;
};

/** The character of the escape `%<hex>`. */
const byteOf = (hex: string): string => String.fromCharCode(Number.parseInt(hex, 16));

/**
 * The place rule, on `raw` decoded once (a fragment or a path form, the same rule): true when it takes the place.
 * `%2F` and `%5C` (an encoded slash) refuse it; a malformed escape (a lone `%`, bad UTF-8, a lone surrogate) refuses
 * it; BAD_RE, a control, a text directive (`:~:`), a `.` or `..` segment and an empty segment refuse it, but for one
 * empty segment at the end (the place ends with `/`).
 */
function allowed(raw: string): boolean {
  if (/%(?:2f|5c)/i.test(raw)) return false;
  let text: string;
  try {
    // encodeURIComponent makes every character outside an escape bytes (it throws on a lone surrogate), so one
    // decodeURIComponent decodes each escape exactly once and checks the UTF-8.
    text = decodeURIComponent(raw.replace(/[^%]+/g, (run) => encodeURIComponent(run)));
  } catch {
    return false;
  }
  if (BAD_RE.test(text) || hasControl(text) || text.includes(":~:")) return false;
  const segs = text.split("/");
  if (segs.length > 1 && segs.at(-1) === "") segs.pop();
  return segs.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

/**
 * The path form of `raw`, or null when the place rule refuses it or it has more than PLACE_MAX characters. A character
 * that a path segment may not hold becomes its UTF-8 escapes. An escape: as RFC 3986 §6.2.2 has it (`lift` false), or
 * as it is, but with its `%` as `%25` where canonicalPlace or hashOfPlace would read it otherwise (`lift` true).
 */
function pathForm(raw: string, lift: boolean): string | null {
  if (!allowed(raw)) return null;
  const out = raw.replace(TOKEN_RE, (tok, high: string | undefined, hex: string | undefined) => {
    // A run of bytes from 0x80 holds whole UTF-8 sequences (allowed checked it): all its `%` go as `%25`, or none.
    if (high !== undefined)
      return high === high.toUpperCase() ? high : lift ? high.replaceAll("%", "%25") : high.toUpperCase();
    if (hex === undefined) return KEEP_RE.test(tok) ? tok : encodeURIComponent(tok);
    const c = byteOf(hex);
    const plain = !UNRESERVED_RE.test(c);
    if (!lift) return plain ? `%${hex.toUpperCase()}` : c;
    return plain && hex === hex.toUpperCase() && !LIFT.includes(c) ? tok : `%25${hex}`;
  });
  return out.length > PLACE_MAX ? null : out;
}

/**
 * The canonical path form of a place, from the raw text after a card's key (a pathname part, or the `at` of the
 * sign-in entry). "" for no place. Null when the place rule refuses it: the card then opens at its start.
 * The only changes are those of RFC 3986 §6.2.2: hex in upper case, and an escape of an unreserved character
 * decoded. A character that a path segment may not hold becomes its escape. Every other escape stays as it is.
 * More than PLACE_MAX characters refuse it.
 */
export function canonicalPlace(raw: string): string | null {
  return raw === "" ? "" : pathForm(raw, false);
}

/**
 * The path form of a fragment as `location.hash` gives it: "" for no fragment, null when the place rule refuses it,
 * or more than PLACE_MAX characters. With no loss: hashOfPlace gives the fragment back byte for byte, so two different
 * fragments never get one path form. A character that a path segment may not hold becomes its escape. An escape that
 * the page wrote stays as it is, but when canonicalPlace or hashOfPlace would read it otherwise (an escape of a
 * character in LIFT, of an unreserved character, or in lower case): then its `%` goes as `%25` (for a byte from 0x80,
 * the `%` of each escape of its run, so the UTF-8 stays whole). A character outside ASCII becomes its UTF-8 escapes, as
 * the browser writes it in `location.hash`. The result is canonical: canonicalPlace keeps it as it is.
 */
export function placeOfHash(hash: string): string | null {
  if (hash === "" || hash === "#") return "";
  return hash[0] === "#" ? pathForm(hash.slice(1), true) : null;
}

/**
 * The fragment of a place in its path form (canonicalPlace, placeOfHash): `#` and the place with the escapes of LIFT
 * decoded, "" for no place. The inverse of placeOfHash: `hashOfPlace(placeOfHash(h))` is `h` for every fragment that
 * the browser can give and the place rule takes. A path form that no fragment gives (typed by hand, such as `100%25`,
 * whose decoded fragment would be a lone `%`) comes as its own text, which the place rule takes: the place stays.
 */
export function hashOfPlace(place: string): string {
  if (place === "") return "";
  const h = `#${place.replace(/%([0-9A-F]{2})/g, (tok, hex: string) => (LIFT.includes(byteOf(hex)) ? byteOf(hex) : tok))}`;
  return placeOfHash(h) === place ? h : `#${place}`;
}
