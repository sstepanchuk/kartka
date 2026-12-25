// The owner page's boot (decision 118): before any card, the page asks its own address for the owner token, and keeps
// it in memory only. Browser-wired like shell.ts (location, fetch, window and document events).

import { cardAt, ownerRoot, ownerToken } from "../paths.ts";
import { START } from "../client/card-state.ts";
import type { StatusView } from "../client/hooks.ts";
import type { ArtifactId } from "@kartka/proto/ids";

/** The cold-open loader, and what "Try again" does now. */
export type Boot = { cold(on: boolean): void; retry(): void };

/**
 * The owner page's token (decision 118): one request to the same address. A network error shows "No connection" and
 * asks again on its "Try again", or when the browser comes online or the tab becomes visible. Every other failure is "Session ended" with
 * Sign in again; nothing reloads by itself. A traversal while the request ran may have moved the address: the card
 * then comes from the address and the root (paths.ts cardAt), and an address of another root reloads.
 */
export async function bootOwner(
  addr: { id: ArtifactId; via?: ArtifactId },
  status: StatusView,
  start: (id: ArtifactId, token: string) => void,
  ui: Boot,
): Promise<void> {
  const got = await ownerToken((url, init) => fetch(url, init), addr);
  if ("token" in got) {
    const root = ownerRoot(addr.id, got.token);
    const at = cardAt(location, root);
    if (at === null || at.token === null) return location.reload();
    return start(at.id, at.token);
  }
  // The owner's states before any card (card-state.ts): "Session ended" with Sign in again, "This link doesn't work"
  // with no one to ask, "No connection".
  ui.cold(false);
  const owner = { id: addr.id, holder: "owner" } as const;
  if (got.end === "session") return status({ kind: "ended", end: "expired", screen: "session" }, owner);
  if (got.end === "gone") return status({ kind: "ended", end: "invalid", screen: "gone" }, owner);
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
