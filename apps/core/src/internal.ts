// Contract between kartka-shell's Worker and the Artifact DO (requests that arrive over the script_name DO binding).

/**
 * Verified token claims (`SocketClaims` from tokens.ts: link, owner or view session) as JSON. Set only by
 * kartka-shell after its HMAC check; the DO is reachable only through bindings, so the header cannot come from the
 * internet. The DO still checks the `links` / `members` row (revocation, expiry, level).
 */
export const CLAIMS_HEADER = "X-Kartka-Claims";
