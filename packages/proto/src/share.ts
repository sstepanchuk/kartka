// The share panel's wire (ARCHITECTURE 9.14, 9.16; decisions 118, 120 and 122; item B26): the request header of the
// owner address and its values, a link's level, person and caps, the extend steps, and the shapes the links route
// answers and takes. The Worker (routes/owner/, share-links.ts, the Artifact DO) and the panel (share.js) read them
// here.

import type { Level } from "./ws.ts";

/**
 * The shell's own token request (decision 118): `GET /open/<id>[?via=<A>]` with this header and this value. A
 * custom header, not a path or an `Accept` value: no navigation, form, link or saved page can send it, a script on
 * another origin must pass a CORS preflight first, which the Worker never answers (Access answers none while its
 * application has no CORS settings: provision warns of any), and the path keeps its two segments
 * (the Access destination `/open/*`, the path of its cookie, edge/access-gate.ts and the `/open/<id>/x` 404 stay as
 * they are).
 */
export const KARTKA_REQUEST_HEADER = "Kartka-Request";
export const OWNER_TOKEN_VALUE = "owner-token";
/**
 * The share panel's link request (decision 120): `GET` or `POST /open/<id>` with KARTKA_REQUEST_HEADER set to this
 * value. Access alone authenticates it (the member's session cookie, or the member's Access OAuth token): no owner
 * token lists, makes or revokes a link (routes/owner/links-api.ts, and the DO's link methods).
 */
export const LINKS_REQUEST_VALUE = "links";
/**
 * The share panel's open count (item B26): `GET /open/<id>` with KARTKA_REQUEST_HEADER set to this value, which the
 * panel sends once its list is in and never waits for. Access alone authenticates it, as LINKS_REQUEST_VALUE.
 */
export const OPENS_REQUEST_VALUE = "opens";

/** Levels a person's link can carry; `owner` comes only from membership (4.1). */
export type LinkLevel = Exclude<Level, "owner">;

export const PERSON_MAX = 64;
/**
 * What a link's person may not hold (decision 120), for MCP and the panel alike: every control character (Unicode
 * Cc: C0, DEL and C1), the line and paragraph separators (Zl, Zp), and every format character (Cf: the bidi marks,
 * embeddings, overrides and isolates, the zero-width space, the word joiner, the BOM, the soft hyphen, the tag
 * characters), except the two joiners U+200C and U+200D that Persian script and emoji sequences need. A person
 * must also be well-formed UTF-16 (`isWellFormed`: no lone surrogate). So a person name breaks no line and holds no
 * bidi control and no zero-width format character. It is not a safe text: right-to-left letters still change the order of the
 * text next to them, combining marks can stack, and blank-looking letters (U+3164, U+2800) and look-alikes pass.
 * The panel and the agent show it as plain text, and rows differ by `link_id`.
 */
export const PERSON_BAD_RE = /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/u;
/**
 * Share links of one card that work at once (not revoked, not expired; decision 120). Past it `createLink` answers
 * `too_large`, for MCP and the panel alike. Not EDGES_MAX, which bounds the links between cards (4.11).
 */
export const SHARE_LINKS_WORKING_MAX = 100;
/**
 * Ended share links (revoked or expired) that a card keeps: each `createLink` deletes the older ones (decision 120).
 * Newest is by the end: the earlier of `revoked_at` and `expires_at`, then the id. So a link revoked a moment ago
 * stays, however old it is. A card holds at most SHARE_LINKS_WORKING_MAX + this many link rows.
 */
export const SHARE_LINKS_ENDED_KEPT = 200;

/** The extend steps the route takes (core share-links.ts EXTEND_STEPS_S): 1, 7 and 30 days, in seconds. */
export const EXTEND_STEPS_S = [86_400, 604_800, 2_592_000] as const;
export type ExtendStep = (typeof EXTEND_STEPS_S)[number];

/** A link as the route shows it (core share-links.ts linkBody): `url` only while it works, never a member email. */
export type LinkWire = {
  readonly link_id: string;
  readonly person: string;
  readonly level: LinkLevel;
  readonly created_at: string;
  readonly expires_at?: string;
  readonly revoked_at?: string;
  readonly url?: string;
};

/**
 * The answer of OPENS_REQUEST_VALUE: how often each share link opened this card, by `link_id`, over the opens log's
 * 92 days. It is the `opens` of the link's own `link_log` row: every via (a chat card's socket too), no follow
 * through another card (that open is the other card's link). A link that never opened has no key: 0. Null when the
 * log holds more groups than one summary reads (link_log's `cut`): the counts could be short, so none is shown.
 */
export type OpensWire = { readonly opens: Readonly<Record<string, number>> | null };

/**
 * A change that the panel asks for. A create with no `expires_in`: the link never ends ("Never"). An extend:
 * `expires_in` of 1, 7 or 30 days after the link's end, or after now with `from: "now"` (a link with no end only), or
 * null for no end (never with `from`).
 */
export type LinksOp =
  | { op: "create"; person: string; level: LinkLevel; expires_in?: number }
  | { op: "revoke"; link_id: string }
  | { op: "extend"; link_id: string; expires_in: ExtendStep | null; from?: "now" };
