// The share panel's own types (share.js only; U8 keeps the cross-bundle contract in host.ts): what the frame
// (panel.ts) gives the state holder (view/state.ts) at each open, as intents and words, never its own elements; and
// the results of copy and send.

import type { ShareCard } from "./host.ts";
import type { LinksApi } from "./links.ts";
import type { Ui } from "./view/dom.ts";

/** What the state holder gets at each open. */
export type ShareCtx = {
  /** The document and the panel's words in the chrome's language. */
  readonly ui: Ui;
  /** The PC popover (a fine pointer), else the phone's sheet: the views' sizes and the focus rules. */
  readonly pc: boolean;
  readonly card: ShareCard;
  /** The card's link operations. */
  readonly links: LinksApi;
  /**
   * Copies a minted link URL. Call it in the tap itself (Safari's activation): a create that awaits the server first
   * shows the link screen, whose Copy is the second tap. Where the clipboard refuses, `field` (the screen's own link
   * field, the one fallback) is selected for the copy command, whose `copy` event the field answers with the whole
   * link; `shown`: the command did not run either, the person copies the selected field.
   */
  copy(url: string, field: HTMLInputElement | null): Promise<CopyResult>;
  /** The phone's share sheet with the minted link URL only (in the tap itself), else a copy; null: no share sheet. */
  readonly send: ((url: string, field: HTMLInputElement | null) => Promise<SendResult>) | null;
  /** One sentence for screen readers (the panel's polite live region). */
  say(text: string): void;
  signIn(): void;
  /** Closes the panel. */
  close(): void;
  /** The head: the title's words, and Back (null: the first screen, none). */
  head(title: string, back: (() => void) | null): void;
};

/** The holder's part: where the focus goes on open, a step back (Esc on the phone), and its clean-up on close. */
export type ShareView = {
  focus(): HTMLElement | null;
  /** One screen back; false on the first screen (then the panel closes). */
  back(): boolean;
  unmount(): void;
};

/** Builds the panel's content into `el` (empty) at each open. */
export type MountContent = (el: HTMLElement, ctx: ShareCtx) => ShareView;

/** `refused`: not a minted link URL (empty, the page's own address, another scheme), or no field to fall back to. */
export type CopyResult = "copied" | "shown" | "refused";
export type SendResult = "sent" | "cancelled" | CopyResult;
