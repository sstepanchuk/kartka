// The signed-in address's boot (decisions 118, 128): before any card, the page asks the card's sign-in entry
// `/open/<id>` for the owner token, and keeps it in memory only. Browser-wired like shell.ts (location, fetch,
// sessionStorage, window and document events).

import { cardAt, ownerRoot, ownerToken, signInPath, withSlug } from "../paths.ts";
import { START } from "../client/card-state.ts";
import type { StatusView } from "../client/hooks.ts";
import type { ArtifactId } from "@kartka/proto/ids";

/** The cold-open loader, and what "Try again" does now. */
export type Boot = { cold(on: boolean): void; retry(): void };

/** The sessionStorage key of the last automatic sign-in: `<id> <ms>`. */
const SIGN_IN_KEY = "kartka.signin";

/** No second automatic sign-in for the same card within this time, ms: a page that comes back without a session stops. */
const SIGN_IN_GAP_MS = 60_000;

/**
 * Whether the page may go to the sign-in entry by itself now: not for the same card within SIGN_IN_GAP_MS, so a
 * session that the token request never sees ends on "Session ended" with Sign in again, not in a loop. Storage that
 * is off allows it once per page.
 */
function mayGoSignIn(id: ArtifactId): boolean {
  const now = Date.now();
  try {
    const [last, at] = (sessionStorage.getItem(SIGN_IN_KEY) ?? "").split(" ");
    if (last === id && now - Number(at) < SIGN_IN_GAP_MS) return false;
    sessionStorage.setItem(SIGN_IN_KEY, `${id} ${now}`);
  } catch {
    // No storage: the page goes once; the next load asks again.
  }
  return true;
}

/**
 * The signed-in address's token (decisions 118, 128): one request to the card's sign-in entry. With the token, the
 * address gets the card's current slug (`replaceState`, only now that access is granted, and only while the address
 * still names this card with no `via`). With no session, the page goes to the sign-in entry with the place in `at`
 * (`location.replace`), at most once a minute per card. A network
 * error shows "No connection" and asks again on its "Try again", or when the browser comes online or the tab becomes
 * visible. 404 is the screen of a card that does not exist (through card A, after one go to the sign-in entry); any
 * other failure "Session ended" with Sign in again. A traversal while the request ran may have moved the address:
 * the card then comes from the address and the root (paths.ts cardAt), and an address of another root reloads.
 */
export async function bootOwner(
  addr: { id: ArtifactId; via?: ArtifactId },
  status: StatusView,
  start: (id: ArtifactId, token: string, title?: string) => void,
  ui: Boot,
): Promise<void> {
  const got = await ownerToken((url, init) => fetch(url, init), addr);
  if ("token" in got) {
    // Only while the address still names this card: a traversal during the request may have moved it.
    const slugged = got.slug === undefined ? null : withSlug(location, addr.id, got.slug);
    if (slugged !== null) history.replaceState(history.state, "", slugged);
    const root = ownerRoot(addr.id, got.token);
    const at = cardAt(location, root);
    if (at === null || at.token === null) return location.reload();
    return start(at.id, at.token, at.id === addr.id ? got.title : undefined);
  }
  // Through card A (`?via=<A>`), a 404 can be a member of this card who is no member of A: the sign-in entry sends
  // them to this card's own address (decision 118, Q5 a), once, as for no session.
  const toSignIn = got.end === "signin" || (got.end === "denied" && addr.via !== undefined);
  const signIn = toSignIn ? signInPath(location) : null;
  if (signIn !== null && mayGoSignIn(addr.id)) return location.replace(signIn);
  // The owner's states before any card (card-state.ts): "Session ended" with Sign in again, "This link doesn't work"
  // with no one to ask, "No connection".
  ui.cold(false);
  const owner = { id: addr.id, holder: "owner" } as const;
  if (got.end === "session" || got.end === "signin")
    return status({ kind: "ended", end: "expired", screen: "session" }, owner);
  if (got.end === "gone" || got.end === "denied")
    return status({ kind: "ended", end: "invalid", screen: "gone" }, owner);
  status({ kind: "failing" }, owner);
  // The deck's "Try again", back once the request runs again.
  const deck = ui.retry;
  const again = (e?: Event): void => {
    if (e?.type === "visibilitychange" && document.visibilityState !== "visible") return;
    window.removeEventListener("online", again);
    document.removeEventListener("visibilitychange", again);
    ui.retry = deck;
    status(START, owner);
    ui.cold(true);
    void bootOwner(addr, status, start, ui);
  };
  ui.retry = again;
  window.addEventListener("online", again);
  document.addEventListener("visibilitychange", again);
}
