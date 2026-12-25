// The chrome's language at runtime (ARCHITECTURE 9.15, decision 121). shell.ts starts it first, before the deck: on a
// phone whose language is one of LOCALES but not English, it fetches that language's table once, a flat JSON file at
// the shell host's root with the build's hash in its name (`/l-uk.<hash>.json`, cached for a year). The card never
// waits for it. Views ask `t(key)`: English until the table is in, and for good when it does not come (an old tab's
// file is gone after a release: 404, so English). A fetch that fails on the network (the tab opened offline) is asked
// once more when the browser comes online. Text that would show early waits until `settled`: the table is in, it
// failed, or LOCALE_WAIT_MS passed. A table that comes later still replaces the English, once. The share panel loads
// its own words with the same fetchTable (share/panel.ts): one loader for both.

import { LOCALE_HASH, LOCALE_VERSION } from "../generated/locale.gen.ts";
import { EN, fill, localeTag, pickLocale, type Locale, type TextKey } from "./strings.ts";

/** Early text (an end screen, #status) waits at most this long for the table, ms. */
export const LOCALE_WAIT_MS = 800;

export type Strings = {
  /** The words of `key` in the chosen language, with `{name}` filled from `vars`. */
  t(key: TextKey, vars?: Readonly<Record<string, string>>): string;
  /** The BCP 47 tag of the words that `t` gives now: the locale of every Intl call (never a bare locale call). */
  readonly tag: string;
  /** The table is in, failed, or LOCALE_WAIT_MS passed: early text may show. */
  readonly settled: boolean;
  /** `f` runs when the strings settle, and again if a table comes in after that. */
  on(f: () => void): void;
};

/** English, settled at once: the views' default, and the shell on a phone whose language is English or not offered. */
export const ENGLISH: Strings = { t: (k, vars) => fill(EN[k], vars), tag: "en", settled: true, on: () => {} };

/** The served file of a language (written by scripts/build/build.ts). */
export function localePath(l: Locale): string {
  return `/l-${l}.${LOCALE_HASH}.json`;
}

// Pure: a bundle that never decodes a file (the chat viewer reaches dom.ts) keeps none of the shell's words.
const KEYS = /* @__PURE__ */ Object.keys(EN) as TextKey[];

/**
 * A served file's table: `{"v": LOCALE_VERSION, "shell": [the words, in the key order of EN]}`. Null for anything else:
 * another version, another length, or a word that is not a non-empty string.
 */
export function decodeLocale(data: unknown): Readonly<Partial<Record<TextKey, string>>> | null {
  if (typeof data !== "object" || data === null) return null;
  const { v, shell } = data as { v?: unknown; shell?: unknown };
  if (v !== LOCALE_VERSION || !Array.isArray(shell) || shell.length !== KEYS.length) return null;
  const out: Partial<Record<TextKey, string>> = {};
  for (const [i, k] of KEYS.entries()) {
    const s: unknown = shell[i];
    if (typeof s !== "string" || s === "") return null;
    out[k] = s;
  }
  return out;
}

/** What fetching a served table uses of the browser. */
type TableDeps = {
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** Runs `f` once, the next time the browser comes online (window "online"). */
  online?(f: () => void): void;
};

/**
 * Fetches the served table at `path` without credentials: `got(table)` when it is in, `got(null)` when it is not (a
 * 404 or a bad file: for good). A network error (the fetch rejects: the tab opened offline) is asked once more when
 * the browser comes online, so `got` may run twice: null, then the table.
 */
export function fetchTable<T>(
  deps: TableDeps,
  path: string,
  decode: (data: unknown) => T | null,
  got: (table: T | null) => void,
): void {
  const load = (again: boolean): void =>
    void deps
      .fetch(path, { credentials: "omit" })
      .then(
        (r) => (r.ok ? r.json() : null),
        (e: unknown) => {
          if (again) deps.online?.(() => load(false));
          throw e;
        },
      )
      .then(
        (data: unknown) => got(decode(data)),
        () => got(null),
      );
  load(true);
}

export type LocaleDeps = TableDeps & {
  /** navigator.languages (or [navigator.language]). */
  languages: readonly string[];
  setTimeout(cb: () => void, ms: number): unknown;
  /** `<html>`: its `lang` becomes the tag once a table is in. */
  root?: { lang: string } | null;
};

/** Picks the language and, unless it is English, loads its table. English is synchronous: no fetch, no wait. */
export function startLocale(deps: LocaleDeps): Strings {
  const locale = pickLocale(deps.languages);
  if (locale === "en") return ENGLISH;
  let table: Readonly<Partial<Record<TextKey, string>>> | null = null;
  let tag = "en";
  let settled = false;
  const subs: (() => void)[] = [];
  const notify = (): void => {
    for (const f of [...subs]) f();
  };
  const settle = (): void => {
    if (settled) return;
    settled = true;
    notify();
  };
  deps.setTimeout(settle, LOCALE_WAIT_MS);
  fetchTable(deps, localePath(locale), decodeLocale, (got) => {
    if (got !== null) {
      table = got;
      tag = localeTag(locale);
      if (deps.root) deps.root.lang = tag;
    }
    if (settled && got !== null) notify();
    else settle();
  });
  return {
    t: (k, vars) => fill(table?.[k] ?? EN[k], vars),
    get tag() {
      return tag;
    },
    get settled() {
      return settled;
    },
    on: (f) => void subs.push(f),
  };
}

/** The phone's language list: navigator.languages, else navigator.language, else none. */
export function languagesOf(nav: Pick<Navigator, "language"> & { languages?: readonly string[] }): readonly string[] {
  if (nav.languages !== undefined && nav.languages.length > 0) return nav.languages;
  return nav.language ? [nav.language] : [];
}
