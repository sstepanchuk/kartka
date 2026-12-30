// The one contract between shell.js and the lazy share.js (U8; ARCHITECTURE 9.16 item 2): what shell.js gives the panel
// once, on the owner's first tap, and what the panel gives back. Two builds: no name in this file is ever shortened
// (scripts/build/build-lib.ts SHELL_SHARED), so both always agree on these shapes. Types only: share.js imports no
// module of the shell at runtime.
//
// It fits the approved share UI (decision 124: one link screen pushed in the panel after Create and on a row tap;
// on touch a top sheet with two detents, on a PC a ~400 px popover under the chain button), since the host gives the
// panel what each presentation needs and nothing of how it looks:
// - `trigger` is the popover's anchor on a PC and the sheet's focus return on touch. The non-modal popover leaves
//   the chain button reachable, so its tap toggles: shell.js opens the panel, or closes it when `isOpen()`;
// - `card()` is read at each open, so the screens are the panel's own state, never the host's;
// - no toast: the panel has its own, in its own layer (the stage's toast lies under the sheet's scrim, and a
//   popover's copy note belongs next to the link it copied). shell.js keeps the stage's toast for the deck alone.

import type { ArtifactId } from "@kartka/proto/ids";
import type { Strings } from "../shell/locale.ts";

/** The card on screen while the owner may share it (card-state.ts canShare): its id and owner address `/open/<id>`. */
/**
 * The card the panel shares: its id, its sign-in entry `path` (`/open/<id>`, where the Access cookie goes), and the
 * place that `kartka.share` asked for (decision 130) in its path form (proto placePathOf), which every link's URL then
 * ends with. Absent: no place.
 */
export type ShareCard = { readonly id: ArtifactId; readonly path: string; readonly at?: string };

/** What shell.js gives share.js. */
export type ShareHost = {
  readonly doc: Document;
  /**
   * The chain button: the popover's anchor (PC), and where the focus returns when the panel closes. Its tap counts as
   * inside for "click outside": shell.js toggles on it, so a panel that closed on that tap would open again.
   */
  readonly trigger: HTMLElement;
  /** The chrome's words in the phone's language (`t`, `tag`); the panel loads its own table through it. */
  readonly strings: Strings;
  /** The `<link rel="stylesheet">` of share.css, which shell.js starts with the module: the panel waits for it. */
  readonly sheet: HTMLLinkElement;
  /** The card on screen, if the owner may share it now; read at each open. */
  card(): ShareCard | null;
  /** "Sign in again" after the session ended: location.reload(). */
  signIn(): void;
  /** Same-origin requests to the owner address (share/links.ts). */
  fetch(input: string, init: RequestInit): Promise<Response>;
};

/**
 * The panel. `open` shows it on its first screen, the form ("Share this card", with "Active links" under it); Active
 * links and the link screen are pushed inside it. `close` comes from shell.js too: a second tap on the chain button, or the card on screen changed
 * or can no longer be shared. `isOpen` stays true while it slides or fades out, so the shell's Esc stays away until
 * it is closed.
 */
export type SharePanel = { open(): void; close(): void; isOpen(): boolean };

/** share.js: its one export. A test may also give the panel's content (share/types.ts MountContent). */
export type ShareModule = { mount(host: ShareHost): SharePanel };
