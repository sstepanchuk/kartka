// FROZEN: apps/shell/src/shell/strings.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Every word of the chrome (ARCHITECTURE 9.15, decision 121): the link shell's table `EN`, which the shell shows in
// the phone's language (locale.ts), and the chat viewer's `VIEWER_EN`, which stays English at runtime (the viewer is
// inlined in Claude and loads no file). English is the base and the fallback. The translations live in
// apps/shell/i18n/<code>.json, with the same keys as these tables; the build checks them and writes the served files.
//
// This file imports nothing, so the build (scripts/build.ts) imports it before any generated file exists. No key of
// these tables may be on MANGLED_PROPS (scripts/build-lib.ts): views look words up by key.

/** The Shell's status words (app.ts), shared by the link shell and the chat viewer. */
export const TEXT = {
  loading: "Loading…",
  offline: "Offline. Changes will be saved when the connection is back.",
  failing: "No connection.",
  gone: "This link doesn't work.",
  goneAsk: "Ask the person who shared it for a new link.",
  session: "Session ended.",
  signIn: "Sign in again",
  /** Chat only: the page's HTML did not load twice in a row (9.7 step 10). */
  unloadable: "Cannot load the page.",
} as const;

/** The deck's words (ARCHITECTURE 9.13 items 5 and 7): the note line and the bar's fallback. */
export const DECK_TEXT = {
  opening: "Opening…",
  notOpen: "This card is not open to you.",
  notShared: "This card is not open through links.",
  openAsMember: "Open as member",
  cannotOpen: "Cannot open the card. Try again.",
  back: "Back",
} as const;

/** The words that only screen readers hear: the bar's label and the frame's title. */
export const DOM_TEXT = {
  backTo: "Back to {title}",
  frame: "Artifact",
} as const;

/**
 * The words of the cold-open loader and the end screens' second lines and button (BRIEF 3.1, 3.5): link shell only,
 * so the chat viewer, which bundles TEXT, never carries them.
 */
export const SCREEN_TEXT = {
  late: "Still connecting…",
  netLine: "Check your internet connection.",
  retry: "Try again",
  sessionLine: "Sign in to open this card again.",
} as const;

/** The toast's own words (ARCHITECTURE 9.13 item 7): the reconnect, and the label of the offline toast's close. */
export const TOAST_TEXT = {
  online: "Back online",
  hide: "Hide",
} as const;

/**
 * The owner's share panel (BRIEF 4): the trigger's label, the sheet's title, close and stand-in text, and the toast
 * after a copy. The panel's own words (round 3) come after these.
 */
export const SHARE_TEXT = {
  share: "Share",
  close: "Close",
  copied: "Link copied",
} as const;

// The two whole tables are built by pure calls: esbuild keeps an object spread that nothing uses, and so would put
// the shell's words into the viewer and the viewer's into shell.js. A pure call that nothing uses goes.
const shellTable = () => ({ ...TEXT, ...DECK_TEXT, ...DOM_TEXT, ...TOAST_TEXT, ...SCREEN_TEXT, ...SHARE_TEXT }) as const;
const viewerTable = () => ({ ...LINES, ...VIEWER_TEXT }) as const;

/** The link shell's table: what shell.js shows. Its key order is the order of each served locale file. */
export const EN = /* @__PURE__ */ shellTable();
export type TextKey = keyof typeof EN;

/**
 * The chat viewer's fallback lines (9.7 step 10). The card's socket says why only on a member's card by id: a card of
 * a person's link hears `revoked` for every end, whoever opened it, so it says "Link revoked." (decision 119). The
 * link shell words its ends as three screens (decisions 118, 119).
 */
export const LINES = {
  revoked: "Link revoked.",
  expired: "Link expired.",
  deleted: "Artifact deleted.",
  closed: "Connection closed.",
  invalid: "Link not valid.",
  cannotConnect: "Cannot connect.",
  blocked: "Blocked by this app's security policy.",
  notFound: "Artifact not found.",
  forbidden: "No access to this artifact.",
  cannotOpen: "Cannot open this artifact.",
} as const;

/** The rest of the viewer's chrome (viewer/chrome.ts, viewer/app.ts). Its loading line is TEXT.loading. */
export const VIEWER_TEXT = {
  back: "Back",
  open: "Open",
  openFully: "Open fully",
  openInBrowser: "Open in browser",
  frame: "Artifact",
} as const;

/** The viewer's table: the `viewer` part of each i18n file, translated for later. English at runtime (decision 121). */
export const VIEWER_EN = /* @__PURE__ */ viewerTable();

/**
 * The 16 languages of the chrome: English first (the base and the fallback). Russian and Belarusian are never offered
 * (decision 121): a phone with only those gets English, and the build refuses a file for them.
 */
export const LOCALES = ["en", "uk", "sk", "cs", "pl", "de", "fr", "es", "it", "pt", "nl", "ro", "hu", "tr", "ja", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

/** Never a language of the chrome, whatever a file or a list says. */
export const NEVER: readonly string[] = ["ru", "be"];

/**
 * The BCP 47 tag of each language: the `lang` attribute and the locale of every Intl call. Chinese is Simplified,
 * Portuguese Brazilian and Spanish Latin American (Q2 a, Q3 a).
 */
export function localeTag(l: Locale): string {
  return l === "zh" ? "zh-Hans" : l === "pt" ? "pt-BR" : l === "es" ? "es-419" : l;
}

/**
 * The language of the chrome for the phone's list (`navigator.languages`): the first entry whose primary subtag is one
 * of LOCALES, else English. Chinese counts only as Simplified (`zh`, `zh-Hans…`, `zh-CN`, `zh-SG`); a Traditional
 * entry (`zh-TW`, `zh-HK`, `zh-Hant…`) skips to the next one. `ru` and `be` are not in LOCALES, so they skip too:
 * `["ru", "uk"]` gives `uk` (Q4 a).
 */
export function pickLocale(langs: readonly string[]): Locale {
  for (const raw of langs) {
    const tag = raw.toLowerCase().replaceAll("_", "-");
    const primary = tag.split("-")[0] ?? "";
    if (NEVER.includes(primary)) continue;
    if (primary === "zh" && !/^zh(?:-(?:hans|cn|sg)(?:-|$)|$)/.test(tag)) continue;
    if ((LOCALES as readonly string[]).includes(primary)) return primary as Locale;
  }
  return "en";
}

/** `{name}` in `text` becomes `vars[name]`; a name with no value stays as it is. */
export function fill(text: string, vars?: Readonly<Record<string, string>>): string {
  return vars === undefined ? text : text.replace(/\{(\w+)\}/g, (all, name: string) => vars[name] ?? all);
}
