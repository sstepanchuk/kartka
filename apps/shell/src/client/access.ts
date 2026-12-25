// How a card proves who reads it (U6; ARCHITECTURE 4.3, 4.7, 9.7): one required strategy in place of the
// optional `chat?` and its branches the Shell had. A link card holds the token of its address; a chat card asks
// the viewer for a view session before each connect and upload. The Shell reads only this, never the token itself:
// the token goes to the socket subprotocol and the upload's Authorization header, and nowhere else.

import { isPathTokenShape, tokenShape } from "@kartka/proto/address";
import { isOwnerRoot, socketProtocols, tokenExpiry } from "../paths.ts";
import type { CardEnd } from "./faults.ts";
import type { Holder } from "./card-state.ts";

export type CardAccess = {
  readonly mode: "link" | "chat";
  /** Whom the card's end screens are for (card-state.ts). Chat: `link`, since the viewer words every end itself. */
  readonly holder: Holder;
  /**
   * The socket subprotocols, the credential in the second (conn.ts Protocols): by link the token's, fixed, so a
   * connect starts in the same task; in chat a function that reads a session before every attempt, so a reconnect
   * never offers an expired one (9.7 step 9). A rejection is one failed attempt.
   */
  readonly protocols: string[] | (() => Promise<string[]>);
  /** The Authorization bearer of a person's upload. A rejection is `offline`. */
  uploadToken(): Promise<string>;
  /**
   * An end before any socket, or after a drop: a token that cannot be one (`invalid`: only a link, owner or follow
   * token belongs in an address, never a view session) or an owner token past its exp (`expired`, which the Worker
   * answers with 401, a plain drop to a browser). Chat: never, its next attempt gets a new session (9.7 step 9).
   */
  refusal(now: number): CardEnd | null;
  /**
   * The held credential may be dead: SESSION_DROP_AFTER connects in a row closed before `welcome`, or an upload got
   * 401. Chat asks anew next time; a link has nothing to drop.
   */
  refused(): void;
  /** `ui.resize`, which only a chat card serves (client/checks.ts): it sizes itself to its page (Q67). */
  resize(height: number): void;
};

/** What the chat viewer gives its card (9.7): its sessions and its height. */
type ChatSession = {
  session(): Promise<string>;
  resize(height: number): void;
  /** Forget the held session. */
  refused(): void;
};

/** The holder of a path token: the owner's own, the owner through another card, else a link holder. */
export function holderOf(token: string): Holder {
  return tokenShape(token) === "owner" ? "owner" : isOwnerRoot(token) ? "via" : "link";
}

export function linkAccess(token: string): CardAccess {
  const protocols = socketProtocols(token);
  return {
    mode: "link",
    holder: holderOf(token),
    protocols,
    uploadToken: () => Promise.resolve(token),
    refusal(now) {
      if (!isPathTokenShape(tokenShape(token))) return "invalid";
      const exp = tokenExpiry(token);
      return exp !== null && exp <= now ? "expired" : null;
    },
    refused() {},
    resize() {},
  };
}

export function chatAccess(chat: ChatSession): CardAccess {
  return {
    mode: "chat",
    holder: "link",
    protocols: async () => socketProtocols(await chat.session()),
    uploadToken: () => chat.session(),
    refusal: () => null,
    refused: () => chat.refused(),
    resize: (h) => chat.resize(h),
  };
}
