// The failures that the DOs return and the surfaces answer (U3). Expected failures
// are returned, not thrown: `{ ok: false, error }`; a throw means a bug or an outage. The DOs return codes, never
// words: each surface projects a Fault through its own table, and words a `why` itself (edge/share-links.ts
// SHARING_REASON).

export type Ok<T extends object = object> = { ok: true } & T;
export type Err<E extends string> = { ok: false; error: E };

/**
 * Why a caller has no access at all.
 * - `not_found`: no such artifact (never created, or purged), link or member.
 * - `revoked`: the link was revoked, or the member is no longer in `members`.
 * - `expired`: the link's `expires_at`, or the token's `exp`, is in the past.
 * - `trashed`: the artifact is in the trash (links answer 410, sockets get `bye: deleted`).
 */
export type AccessError = "not_found" | "revoked" | "expired" | "trashed";

/**
 * What the edge decides before a DO, or instead of its answer, never a tool's: `bad_token`, a token that fails its
 * grammar or its MAC (it takes no slot and reaches no DO); `slot`, the rate binding refused the request (9.10 step
 * 10); `unavailable`, a DO, R2 or the cache did not answer, so trying again may help; `busy`, the isolate's hold
 * budget stayed spent (edge/hold.ts, QUOTAS.hold), so trying again in a few seconds will.
 */
export type EdgeFault = "bad_token" | "slot" | "unavailable" | "busy";

/**
 * The publish pipeline's own refusals (publish/), which only kartka_publish and kartka_edit answer, each with its
 * reason: credentials in a file (`secret_detected`), an edit whose `old` text occurs never (`edit_not_found`) or more
 * than once (`edit_ambiguous`).
 */
export type PublishFault = "secret_detected" | "edit_not_found" | "edit_ambiguous";

/**
 * Every failure a surface answers: the DO codes (access, level, input, size, the strict counts and daily ceilings,
 * a stale version, an id taken), the media cleaner's refusal, the publish pipeline's own and the edge's own. A
 * surface's table is `{ [F in Fault]: … }` over the part it meets (the people routes: all but the publish faults;
 * MCP: all but the edge's), so a new member fails the typecheck until each table has its row.
 */
export type Fault =
  | AccessError
  | "forbidden"
  | "invalid"
  | "too_large"
  | "rate_limited"
  | "conflict"
  | "exists"
  | "unsupported_media"
  | PublishFault
  | EdgeFault;

/**
 * Why an input was refused, where a surface shows the reason: a code, never words (each surface words it, one text
 * per code: edge/share-links.ts SHARING_REASON). The share links' checks (domain/sharing.ts) and the DO's extend.
 */
export type Why =
  | "person_length"
  | "person_control"
  | "person_utf16"
  | "link_level"
  | "expires_range"
  | "extend_step"
  | "from_now_only"
  | "extend_far";

/** Access exists but the level or role does not allow this call (e.g. a write at `view`, trash by an editor). */
export type Denied = Err<AccessError | "forbidden">;

/** An argument failed validation (bad path, title, person, manifest, revision...). Retrying cannot succeed. */
export type Invalid = Err<"invalid">;

/** Why the DO refuses an extend's input that does not fit the link's row (decision 122). */
export type ExtendWhy = Extract<Why, "from_now_only" | "extend_far">;

/**
 * An extend's input that does not fit the link (decision 122): the field and `why`. The share panel shows the words
 * of `why`. For one release (CODEMAP rule 11) the DO also sends the words as `reason` (contracts/compat.ts), which an
 * old Worker reads; an old DO sends `reason` only, so `why` is optional until then. The first release after R1 drops
 * `reason` and makes `why` required.
 */
export type ExtendRefused = Invalid & { field: "expires_in" | "from"; why?: ExtendWhy; reason: string };
