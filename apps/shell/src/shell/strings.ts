// Every word of the chrome (ARCHITECTURE 9.15, decision 121): the link shell's table `EN`, which the shell shows in
// the phone's language (locale.ts), and the chat viewer's LINES and VIEWER_TEXT, which stay English (the viewer is
// inlined in Claude and loads no file). English is the base and the fallback. The translations of EN live in
// apps/shell/i18n/<code>.json, with the same keys; the build checks them and writes the served files.
//
// This file imports nothing, so the build (scripts/build/build.ts) imports it before any generated file exists. No key
// of these tables may be on MANGLED_PROPS (scripts/build/build-lib.ts): views look words up by key.

// One table a consumer, in the key order of EN, which is the order of each served locale file (decision 121): a new
// key changes LOCALE_VERSION and every file.

/**
 * #status's words (views/status-view.ts; client/card-state.ts statusKeys), shared by the link shell and the chat
 * viewer (viewer/chrome.ts, viewer/app.ts).
 */
export const STATUS_TEXT = {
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

/** The deck's notes (deck.ts DeckNote; ARCHITECTURE 9.13 item 7), which the toast shows (views/toast.ts). */
export const NOTE_TEXT = {
  opening: "Opening…",
  notOpen: "This card is not open to you.",
  notShared: "This card is not open through links.",
  openAsMember: "Open as member",
  cannotOpen: "Cannot open the card. Try again.",
} as const;

/** The back pill's words (views/pill.ts; 9.13 item 5): its fallback label, and the label screen readers hear. */
export const PILL_TEXT = {
  back: "Back",
  backTo: "Back to {title}",
} as const;

/** The card frame's title, which only screen readers hear (stage.ts). */
const FRAME_TEXT = {
  frame: "Artifact",
} as const;

/** The toast's own words (views/toast.ts; 9.13 item 7): the reconnect, and the label of the offline toast's close. */
const TOAST_TEXT = {
  online: "Back online",
  hide: "Hide",
} as const;

/** The cold-open loader's late line (views/loader.ts; ARCHITECTURE 9.15 item 10): link shell only. */
const LOADER_TEXT = {
  late: "Still connecting…",
} as const;

/**
 * The end screens' second lines and button (views/status-view.ts; 9.15 item 11), and the hint under Try again on a PC
 * window (PC А; `{key}` is where the key goes): link shell only, so the chat viewer, which bundles STATUS_TEXT, never
 * carries them.
 */
const END_TEXT = {
  netLine: "Check your internet connection.",
  retry: "Try again",
  orPress: "or press {key}",
  sessionLine: "Sign in to open this card again.",
} as const;

/**
 * The owner's share panel (9.16 item 1): the trigger's label (share/trigger.ts) and the label of the panel's close
 * (share/panel.ts). The panel's own words are share.js's files (s-<code>.json).
 */
const SHARE_TEXT = {
  share: "Share",
  close: "Close",
} as const;

/**
 * Copy (decision 129): the button's label (views/copy.ts) and its toast (views/toast.ts). `{place}` is the place's
 * name. Link shell only.
 */
const COPY_TEXT = {
  copy: "Copy link",
  copied: "Copied",
  copiedAt: "Copied · opens at «{place}»",
  copiedStart: "Copied · opens at the start of the card",
  fromStart: "From the start",
  copyFailed: "Could not copy the link.",
} as const;

// The whole table is built by a pure call: esbuild keeps an object spread that nothing uses, and so would put the
// shell's words into the viewer. A pure call that nothing uses goes.
const shellTable = () =>
  ({
    ...STATUS_TEXT,
    ...NOTE_TEXT,
    ...PILL_TEXT,
    ...FRAME_TEXT,
    ...TOAST_TEXT,
    ...LOADER_TEXT,
    ...END_TEXT,
    ...SHARE_TEXT,
    ...COPY_TEXT,
  }) as const;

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

/** The rest of the viewer's chrome (viewer/chrome.ts, viewer/app.ts). Its loading line is STATUS_TEXT.loading. */
export const VIEWER_TEXT = {
  back: "Back",
  open: "Open",
  openFully: "Open fully",
  openInBrowser: "Open in browser",
  frame: "Artifact",
} as const;

/**
 * The 16 languages of the chrome: English first (the base and the fallback). Russian and Belarusian are never offered
 * (decision 121): a phone with only those gets English, and the build refuses a file for them.
 */
export const LOCALES = [
  "en",
  "uk",
  "sk",
  "cs",
  "pl",
  "de",
  "fr",
  "es",
  "it",
  "pt",
  "nl",
  "ro",
  "hu",
  "tr",
  "ja",
  "zh",
] as const;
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
