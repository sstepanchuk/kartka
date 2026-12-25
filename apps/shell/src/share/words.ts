// The share panel's words: the English table SHARE_EN, the base and the fallback, and the `{tag, t}` that every view
// words itself with. The translations are flat files, ./i18n/<code>.json, with exactly the keys of SHARE_EN and the
// same `{name}` slots; the build serves each as `/s-<code>.<hash>.json` (scripts/build/build.ts), which panel.ts
// fetches. The build imports this file, so it imports nothing generated. Every key starts with `share`, so the table could join the shell's EN (src/shell/strings.ts) without a
// clash; no key may be on MANGLED_PROPS (scripts/build/build-lib.ts). Counts with a unit go through Intl
// (view/format.ts): `{time}` is already worded. The one count with words of its own, the open count (decision 124,
// «Відкрито N разів»), is a Plural: its forms by the language's plural category, `ui.n` picks one.

import { fill } from "../shell/strings.ts";

/** The panel's English words. */
export const SHARE_EN = {
  // The panel: its name (the phone's sheet and the PC popover alike), the head's Back.
  shareSheet: "Share this card",
  shareBack: "Back",
  // The form.
  shareName: "Name",
  shareNameHint: "Who is it for?",
  shareNameEmpty: "Enter a name.",
  shareNameLong: "Use at most {max} characters.",
  shareNameRefused: "This name can’t be used. Try another.",
  shareRecent: "Recent names",
  shareAccess: "Access",
  shareView: "View",
  shareEdit: "Edit data",
  shareExpires: "Expires",
  shareNever: "Never",
  share1d: "1 day",
  share7d: "7 days",
  share30d: "30 days",
  shareCreate: "Create",
  shareCreating: "Creating the link…",
  // Active links: the form's row to them and the list's title, a row's name, the ended group, the empty list.
  shareActive: "Active links",
  shareOpenFor: "Open link for {name}",
  shareEnded: "Ended ({n})",
  shareEndedMore: "Older ended links are not shown.",
  shareEmpty: "No active links.",
  shareEmptyLine: "A link opens this card for one person, no account needed.",
  shareLoading: "Loading links…",
  shareRevoked: "Revoked",
  shareExpired: "Expired",
  // The link screen: its title (just made, else "Link"), its name, the share block.
  shareNewLink: "New link",
  shareLink: "Link",
  shareLinkFor: "Link for {name}",
  shareReady: "Link ready",
  shareCopy: "Copy",
  shareCopyLink: "Copy link",
  shareCopied: "Copied",
  shareSend: "Send…",
  shareQr: "QR code",
  shareQrHint: "Point a phone’s camera at the code.",
  shareMore: "Make another link",
  shareRevoke: "Revoke",
  shareRevokeLink: "Revoke link",
  shareRevokeFor: "Revoke link for {name}",
  shareRevokeAsk: "Revoke this link?",
  shareKeep: "Keep",
  shareRevokedFor: "Link for {name} revoked",
  shareCreated: "Created {date}",
  shareOpens: { 0: "Not opened yet", one: "Opened once", other: "Opened {n} times" },
  // The term: the time left and the end, Extend and its steps, the line after a step.
  shareLeft: "{time} left",
  shareNoEnd: "No end",
  shareUntil: "until {date}",
  shareUntilRevoked: "until revoked",
  shareExtend: "Extend",
  shareAddEnd: "Add an end",
  sharePlus: "+{time}",
  shareFromDate: "From {date}",
  shareFromNow: "From now",
  shareOverYear: "Over a year",
  shareExtendedBy: "Extended by {time}",
  shareEndAdded: "End added",
  shareEndRemoved: "End removed",
  shareExtended: "Now until {date}",
  shareYearMax: "A link can last at most a year from today.",
  // Notices.
  shareOffline: "You’re offline.",
  shareOfflineLine: "Links can’t be created or revoked until you’re back online.",
  shareSession: "Session ended.",
  shareSessionLine: "Sign in again to manage links.",
  shareSignIn: "Sign in again",
  shareRate: "Too many actions.",
  shareRateLine: "Wait a minute, then try again.",
  shareCap: "Link limit reached: {max}.",
  shareCapLine: "Revoke a link to create a new one.",
  shareUnavailable: "Not available right now.",
  shareUnavailableLine: "Try again later.",
  shareRetryIn: "Try again in {time}",
} as const;

/**
 * A count's words: a form for each plural category of the language (Intl.PluralRules: `one`, `few`, `many`, `other`;
 * `other` always), and for an exact count by its number ("0"), which wins. A form has the slot `{n}`, the count as
 * Intl words it, or none ("Opened once").
 */
export type Plural = Readonly<Record<string, string>> & { readonly other: string };

type Words = typeof SHARE_EN;
/** A key of a text. */
export type ShareKey = { [K in keyof Words]: Words[K] extends string ? K : never }[keyof Words];
/** A key of a count's words. */
type ShareCountKey = Exclude<keyof Words, ShareKey>;
export type ShareTable = Readonly<Partial<Record<ShareKey, string> & Record<ShareCountKey, Plural>>>;

/**
 * How the panel words itself: `t(key)` in the chosen language, `n(key, count)` a count's words, and `tag`, the BCP 47
 * locale of every Intl call.
 */
export type ShareText = {
  readonly tag: string;
  t(key: ShareKey, vars?: Readonly<Record<string, string>>): string;
  n(key: ShareCountKey, count: number): string;
};

/**
 * The words of `table` (a decoded file) under the locale `tag`; a key the table lacks stays English. A count's form:
 * its exact number's, else its plural category's, else `other` (the phone's Intl may know a category the file lacks).
 */
export function shareText(tag = "en", table: ShareTable | null = null): ShareText {
  return {
    tag,
    t: (k, vars) => fill(table?.[k] ?? SHARE_EN[k], vars),
    n: (k, n) => {
      const f: Plural = table?.[k] ?? SHARE_EN[k];
      return fill(f[n] ?? f[new Intl.PluralRules(tag).select(n)] ?? f.other, { n: n.toLocaleString(tag) });
    },
  };
}

/** English: the default of every view. */
export const SHARE_ENGLISH: ShareText = shareText();

/** The `{name}` slots of a text, sorted: a translation keeps exactly the slots of its English. */
export function slotsOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? "").sort();
}

/**
 * Whether `w` (from a served file) can stand for the English `en`: a text with its slots, or, for a count's words, the
 * forms (each a text with no slot but the count's) with `other`.
 */
export function fits(w: unknown, en: string | Plural): boolean {
  const text = (x: unknown, slots: string): x is string =>
    typeof x === "string" && x !== "" && slotsOf(x).join() === slots;
  return typeof en === "string"
    ? text(w, slotsOf(en).join())
    : typeof w === "object" && w !== null && "other" in w && Object.values(w).every((f) => text(f, "n") || text(f, ""));
}
