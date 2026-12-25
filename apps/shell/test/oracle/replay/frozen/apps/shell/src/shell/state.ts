// FROZEN: apps/shell/src/shell/state.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// What the link shell shows for a status (ARCHITECTURE 9.15, decision 121): the attribute `html[data-state]`, for the
// stylesheet (it draws the end screens by it), and the words of #status as keys of the
// string table, which the view translates. Pure: dom.ts and the tests use it. Both follow the end screen that the Shell chose (decisions 118, 119):
// a terminal status is "Session ended" when it came with Sign in again, else "This link doesn't work".

import type { StatusKey, Terminal } from "./app.ts";
import type { TextKey } from "./strings.ts";

/** The look of the page: loading, a live card, offline, or one of the three end screens (`link`, `net`, `session`). */
export type ShellState = "loading" | "live" | "offline" | "link" | "net" | "session";

/** A status that ends the card for good (app.ts `Terminal`). */
const ENDS: ReadonlySet<StatusKey> = new Set(["revoked", "expired", "deleted", "closed", "invalid"]);

/** `signIn`: the status came with the owner's "Sign in again" (the `session` screen). */
export function stateOf(key: StatusKey | null, signIn: boolean): ShellState {
  if (key === null) return "live";
  if (ENDS.has(key)) return signIn ? "session" : "link";
  if (key === "loading" || key === "offline") return key;
  // failing, and the chat's unloadable: "No connection".
  return "net";
}

/**
 * The words of an end screen. A link holder also reads whom to ask; the owner (an owner root) does not: there is no one
 * to ask. app.ts `endText` joins the English of the same keys.
 */
export function endLine(session: boolean, owner: boolean): readonly ("gone" | "goneAsk" | "session")[] {
  if (session) return ["session"];
  return owner ? ["gone"] : ["gone", "goneAsk"];
}

/**
 * The sentences of #status for a status, as keys (the first is an end screen's title); null hides it. "Session
 * ended" and "No connection" add the line under the title (BRIEF 3.5). `member`: the owner's end screen with "Open as
 * member" (app.ts `EndScreen`), in the words of a refused switch.
 */
export function statusLine(key: StatusKey | null, signIn: boolean, owner: boolean, member = false): readonly TextKey[] | null {
  if (key === null) return null;
  if (ENDS.has(key)) return signIn ? ["session", "sessionLine"] : member ? ["notShared"] : endLine(false, owner);
  return key === "failing" ? ["failing", "netLine"] : [key as Exclude<StatusKey, Terminal>];
}
