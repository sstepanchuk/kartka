// The slug of a card's address (ARCHITECTURE 9.17, decision 128): the title in Latin letters, which the server
// ignores. One pure function, shared by the Worker (the redirect of `/open/<id>`, `open_url`) and the tests. The shell
// gets the slug from the server, so it does not bundle the table.

/** Longest slug that this function makes, characters. The server accepts up to SLUG_RE's 100 (address.ts). */
export const SLUG_MAX = 48;

/**
 * Ukrainian letters by the national table of 2010 (Cabinet of Ministers resolution 55). A pair is the spelling at the
 * start of a word, then elsewhere. `ь` and the apostrophe have no Latin letter.
 */
const UK: Record<string, string | readonly [string, string]> = {
  а: "a",
  б: "b",
  в: "v",
  г: "h",
  ґ: "g",
  д: "d",
  е: "e",
  є: ["ye", "ie"],
  ж: "zh",
  з: "z",
  и: "y",
  і: "i",
  ї: ["yi", "i"],
  й: ["y", "i"],
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ь: "",
  ю: ["yu", "iu"],
  я: ["ya", "ia"],
  // Other Cyrillic letters: a small fixed table.
  ё: "e",
  ъ: "",
  ы: "y",
  э: "e",
  ў: "u",
  ђ: "dj",
  ј: "j",
  љ: "lj",
  њ: "nj",
  ћ: "c",
  џ: "dz",
  ѓ: "g",
  ќ: "k",
  ѕ: "dz",
};

/** The marks a subtitle starts with: the slug takes only the part before the first one. */
const SUBTITLE_RE = /[:|—–·]/;

/** Apostrophes inside a word: dropped, so «м'ясо» is `miaso`, not `m-iaso`. */
const APOSTROPHE_RE = /['’ʼ`]/g;

/**
 * The slug of a title: the part before the first subtitle mark (if it has a letter), transliterated (Ukrainian by the
 * 2010 table, other Cyrillic letters by the small table, Latin marks dropped by NFKD), lower case, each run of other
 * characters one `-`, no `-` at either end, cut at a `-` to at most SLUG_MAX characters. "" when nothing is left.
 */
export function slugOf(title: string): string {
  const cut = SUBTITLE_RE.exec(title);
  const head = cut === null ? title : title.slice(0, cut.index);
  const text = (/\p{L}/u.test(head) ? head : title).replace(APOSTROPHE_RE, "").toLowerCase();
  let latin = "";
  let prev = "";
  for (const ch of text) {
    const t = UK[ch];
    // "зг" is "zgh", so it does not read as "zh".
    if (ch === "г" && prev === "з") latin += "gh";
    else if (t === undefined) latin += ch;
    else latin += typeof t === "string" ? t : /\p{L}/u.test(prev) ? t[1] : t[0];
    prev = ch;
  }
  const slug = latin
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= SLUG_MAX) return slug;
  const dash = slug.lastIndexOf("-", SLUG_MAX);
  return (dash > 0 ? slug.slice(0, dash) : slug.slice(0, SLUG_MAX)).replace(/-+$/, "");
}
