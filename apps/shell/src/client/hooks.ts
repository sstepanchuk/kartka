// The seams of a card (U8, CODEMAP 1): what a card client (the Shell) needs from its host, and what it tells it. The
// two hosts are the link shell's deck (shell/deck.ts) and the chat viewer (viewer/app.ts). One seam (U8, CODEMAP 1):
// a change of these types changes every host; the frame types live with the frame code (frames.ts) and the Clock in
// clock.ts, and are imported from there.
//
// What changed from the old ShellDeps (shell/app.ts before the refactor): one `onState(state)` (card-state.ts) in place
// of `status(text, key, signIn, member)`, which carried English text, a key and two flags; `access` (access.ts) in
// place of `token` and the optional `chat`; `nav`, `go` and `top` required (a card without navigation gets the inert
// ones of its host); one `clock` in place of `now`, `clock`, `random` and the global timers.

import type { ShareStatus } from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import type { NavGoParams } from "@kartka/proto/nav";
import type { FrameHandle, MountOptions } from "./frames.ts";
import type { SocketFactory } from "./conn.ts";
import type { Navigator } from "../shell/nav.ts";
import type { CardAccess } from "./access.ts";
import type { CardState, Holder } from "./card-state.ts";
import type { Clock } from "./clock.ts";

/**
 * What a card tells its host. Every hook is required, so the client holds no `?.` for a host that lacks one: the chat
 * viewer, with no deck and no pill, passes no-ops for `welcome` and `shown` and a ShellDeps `top` of 0 (the spike
 * with the one Clock: +65 B in the viewer).
 */
export type CardHooks = {
  /**
   * Each state of the card (card-state.ts), in order. A state may repeat (each failed retry is `offline` again), as
   * the status calls repeat today: a reader is idempotent. A quiet stop (the host's own teardown, or a final answer
   * that the host shows itself) ends the card with no call.
   */
  onState(state: CardState): void;
  /** Once, at the first `welcome`, before the first frame mounts: the deck pushes the card's entry here. */
  welcome(): void;
  /** Once, when the first frame is ready: its `nav.ready`, or NAV_REVEAL_MAX_MS after it mounted. */
  shown(): void;
  /** `nav.go` from the card's current port, already checked; the page gets `null` at once. */
  go(params: NavGoParams): void;
  /** The tab is visible and, between cards (9.13), this card is the one on screen. */
  visible(): boolean;
};

/**
 * Whose card a view words (the deck's DeckDeps.status, shell/views/status-view.ts, the share trigger): its id, for the
 * member screen's "Open as member" (`/open/<id>`), null before a card exists (the owner's token request, an address
 * with no card); and its holder, for the end screens' words and canShare. onState carries neither: the deck knows both.
 */
type CardView = { readonly id: ArtifactId | null; readonly holder: Holder };

/** #status and `html[data-state]` for a card's state (card-state.ts selectors). */
export type StatusView = (state: CardState, card: CardView) => void;

/** What a card client needs: its hooks, and every side effect, injected. */
export type ShellDeps = CardHooks & {
  readonly id: ArtifactId;
  /** How the card proves who reads it: the link token, or the chat viewer's sessions. */
  readonly access: CardAccess;
  /** `wss://<shell host>/ws/<id>`. */
  readonly wsUrl: string;
  /** Origin of the content host, without a trailing slash. */
  readonly contentBase: string;
  /** `/api/<id>/files` (chat: the absolute URL on the shell host). */
  readonly uploadUrl: string;
  readonly socket: SocketFactory;
  /**
   * Link: `source` is the frame's content-host address. Chat: the whole srcdoc document (9.7 step 6). `name` is the
   * frame's window.name, set before its source: the page's Web Storage, which rt reads at parse time (B24, storage.ts).
   */
  mountFrame(source: string, name: string, opts?: MountOptions): FrameHandle;
  /**
   * Where the page's localStorage lives (B24, storage.ts): by link this device's localStorage (browserStore, which
   * never refuses a write), in chat the card's memory.
   */
  readonly storage: Pick<Storage, "getItem" | "setItem">;
  /** Where the page's sessionStorage lives: by link this tab's sessionStorage (a top reload keeps it), in chat the card's memory. */
  readonly session: Pick<Storage, "getItem" | "setItem">;
  /**
   * Calls `changed` with the key of each change another tab makes to `storage` (null: it was cleared), until the
   * returned stop runs. By link the window's `storage` event, and for that long the page's areas are held open against
   * eviction (storage.ts holdArea); in chat nothing, as no other tab shares the card's memory.
   */
  watchStorage(changed: (key: string | null) => void): () => void;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** `link.open`, only while `visible()`. */
  openWindow(url: string): void;
  /** The card's one clock (clock.ts): every time, timer and chance that it reads. */
  readonly clock: Clock;
  /** Navigation inside the card (9.12): by link over the tab's history, in chat over the viewer's memory stack. */
  readonly nav: Navigator;
  /** The CSS px at the top of the frame that the back pill takes, 0 for none; read at each hello (9.13 item 5). */
  top(): number;
  /**
   * `kartka.share` from the page (decision 130): the raw place it asked for (null: where the person is), and what the
   * shell did. Absent (the chat viewer): "unavailable".
   */
  share?(place: string | null): Promise<ShareStatus>;
  /** `kartka.canShare`: whether `share` would open the panel or copy now. Absent: false. */
  canShare?(): boolean;
};
