// The card's frames (ARCHITECTURE 4.3, 9.1, 9.7, 9.12): the sandboxed frame on screen and the one that waits on top
// of it for its restore, and what each is built from. By link a frame loads its address on the content host; in chat
// the page's HTML is fetched and mounted as a srcdoc (9.7 steps 5-6). The content token in that address opens one
// rev only, and a visible tab swaps in a fresh one before it runs out (4.3).
//
// The navigator (9.12) gives each frame its history entry (file, fragment, state, position); a new frame waits on
// top of the old one until it has restored the position, and the first frame shown is the card's `shown` (9.13).

import { NAV_REVEAL_MAX_MS, type NavStart } from "@kartka/proto/nav";
import { chatSrcdoc } from "@kartka/proto/html";
import { ORIGIN } from "@kartka/site/hosts";
import type { ShellDeps } from "./hooks.ts";

/** Refresh the content token when less than this is left and the tab is visible (4.3). */
const CT_REFRESH_MS = 60 * 60 * 1000;
/** A continuously visible tab refreshes this long before the frame's token expires (4.3). */
export const CT_EXPIRY_MARGIN_MS = 60 * 1000;
/** Chat: a failed fetch of the page's HTML is tried once more after this (9.7 step 5). */
export const PAGE_RETRY_MS = 1000;

/** What the bridge needs of the frame's window. */
export type FrameWindow = { postMessage(message: unknown, targetOrigin: string, transfer: Transferable[]): void };

/**
 * A mounted frame. `window` is read at message time: it is the identity the handshake checks. `reveal` shows a frame
 * that was mounted with `wait` (9.12); it does nothing for one that was not.
 */
export type FrameHandle = { readonly window: FrameWindow | null; remove(): void; reveal(): void };

/**
 * `wait`: mount the frame invisible and inert on top of the frame on screen, which goes inert, until `reveal` (9.12
 * "Scroll and view restore", step 4).
 */
export type MountOptions = { wait: boolean };

/**
 * A content token and the rev it is signed for, kept as one value: the token opens only that rev (4.3), so a frame
 * or file URL is always built from one of these, never from a token and a rev that arrived apart. `exp` is epoch ms.
 */
type Content = { rev: string; ct: string; exp: number };

/** What the frames ask of their card (client/shell.ts). */
type FrameHost = {
  /** The port of the frame that goes drains (a new frame gets its own at its hello). */
  closePort(): void;
  /** The next frame's window.name: the page's Web Storage as the host holds it now. */
  frameName(): string;
  /** Asks the socket for a fresh content token (`ct_req`): once per socket, and only once it said `welcome`. */
  requestCt(): void;
  /** Chat: the page's HTML did not load, twice (9.7 step 5). */
  pageUnloadable(): void;
  /** The first frame is ready, once. */
  frameShown(): void;
};

/** A card's frames, as its Shell (shell.ts) drives them. */
export type Frames = {
  /** The window of the frame on top: the only one whose hello starts the bridge (9.1 step 5). */
  readonly frameWindow: FrameWindow | null;
  /** Chat: the srcdoc frame has no address of its own, so it learns its content base in the port message (9.7 step 7). */
  readonly frameBase: string | null;
  /** The first frame was shown (`frameShown` ran). */
  readonly firstShown: boolean;
  /**
   * The newest token and rev. `welcome`: a frame of another rev, or none, is swapped (first open, or a publish while
   * offline). `reload`: a new rev, which the old token cannot open; the message carries one that can. `ct`: the answer
   * to `ct_req`, which swaps only if the frame still needs it (a `reload` since the request may have brought a token).
   */
  setContent(c: Content, from: "welcome" | "reload" | "ct"): void;
  /**
   * Mounts a frame with the latest rev and token, for the current history entry: its file and fragment (9.12). The
   * page holds no writes, so the old frame just goes, at once or once the new one has restored its position.
   */
  swapFrame(): void;
  /** 4.3: a visible tab whose frame token has under an hour left gets a fresh token and a reloaded frame. */
  checkCt(): void;
  /** Chat: a page whose HTML did not load tries again when the person is back (9.7 step 10, still trying). */
  retryPage(): void;
  /** `nav.ready` from the current frame: the frame that waits has restored its position, and the first frame is ready. */
  navReady(): void;
  /** The card's end: every frame goes, and nothing mounts again. */
  endFrames(): void;
};

/** A simple CORS GET (no preflight): no credentials, no referrer, no custom headers; u.kartka sends ACAO * (8). */
async function fetchPage(deps: Pick<ShellDeps, "fetch">, url: string): Promise<string | null> {
  try {
    const res = await deps.fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
    return res.status === 200 ? await res.text() : null;
  } catch {
    return null;
  }
}

/** The frames of the card that `deps` describes; `host` is its Shell. */
export function cardFrames(deps: ShellDeps, host: FrameHost): Frames {
  const { clock, nav } = deps;
  const chat = deps.access.mode === "chat";
  /** Newest token and rev from `welcome`, `reload` or `ct`; null again at the card's end. */
  let latest: Content | null = null;
  let frame: FrameHandle | null = null;
  /** The frame on screen while `frame` waits for its restore (9.12); it goes at `nav.ready` or NAV_REVEAL_MAX_MS. */
  let leaving: FrameHandle | null = null;
  let revealTimer: unknown;
  /** `shown`: armed at the first mount, null once it ran. */
  let shownTimer: unknown;
  /** What the mounted frame was loaded with. */
  let mounted: Content | null = null;
  let ctTimer: unknown;
  /** Chat: the content base the mounted frame was built for; it rides in the port message. */
  let base: string | null = null;
  /** Chat: the page HTML being fetched, until it is mounted or given up, and its file (null: index.html). */
  let pageLoad: Content | null = null;
  let pageFile: string | null = null;
  /** Chat: bumped by every load, drop and end, so an older fetch in flight mounts nothing. */
  let pageGen = 0;
  let pageTimer: unknown;

  /** `shown`, once. */
  const showFirst = (): void => {
    if (shownTimer === null) return;
    clock.clearTimeout(shownTimer);
    shownTimer = null;
    host.frameShown();
  };

  const dropLeaving = (): void => {
    clock.clearTimeout(revealTimer);
    revealTimer = undefined;
    leaving?.remove();
    leaving = null;
  };

  /**
   * `nav.ready` from the current frame, or NAV_REVEAL_MAX_MS passed: the new frame shows. rt sends nav.ready once its
   * restore or the switch's row is done, which can take longer (NAV_RESTORE_MAX_MS, NAV_HIT_WAIT_MS); a frame with no
   * rt (an error page) never sends it. The reveal never waits longer than this (9.13).
   */
  const reveal = (): void => {
    clock.clearTimeout(revealTimer);
    revealTimer = undefined;
    // Shown first, so the host can see whether the old frame had the focus.
    frame?.reveal();
    dropLeaving();
  };

  /**
   * Puts the next frame in place of the one on screen. A frame that replaces one on screen, or a first frame with a
   * position to restore, waits for `nav.ready` (at most NAV_REVEAL_MAX_MS) on top of the old one, which stays visible
   * and inert. A frame that never showed goes at once when another one comes. A first frame with nothing to restore
   * shows at once. Then the frame's token gets refreshed a minute before it expires, should the tab stay visible that
   * long (4.3).
   */
  const replace = (c: Content, source: string, at: NavStart): void => {
    mounted = c;
    const name = host.frameName();
    const mount = (opts?: MountOptions): FrameHandle => deps.mountFrame(source, name, opts);
    // Only the first mount arms it: null, once it ran, stays (`??=` would arm it again).
    if (shownTimer === undefined) shownTimer = clock.setTimeout(showFirst, NAV_REVEAL_MAX_MS);
    if (frame === null && leaving === null && at.pos === undefined) {
      dropLeaving();
      frame = mount();
    } else {
      if (leaving === null) leaving = frame;
      else frame?.remove();
      frame = mount({ wait: true });
      clock.clearTimeout(revealTimer);
      revealTimer = clock.setTimeout(reveal, NAV_REVEAL_MAX_MS);
    }
    clock.clearTimeout(ctTimer);
    ctTimer = clock.setTimeout(self.checkCt, Math.max(0, c.exp - clock.now() - CT_EXPIRY_MARGIN_MS));
  };

  /** The frame and its port go; nothing else changes. */
  const drop = (): void => {
    // Chat only (CHAT_ONLY): by link no page loads, and the base stays null.
    CHAT: {
      pageGen++;
      pageLoad = null;
      pageFile = null;
      base = null;
    }
    host.closePort();
    dropLeaving();
    frame?.remove();
    frame = null;
    mounted = null;
  };

  /**
   * Chat (9.7 steps 5-6): the page's HTML from u.kartka, then a srcdoc frame with the chat CSP and `<base>` before
   * rt. The old frame stays until the new HTML is in. A failure is tried once more after PAGE_RETRY_MS; then the
   * frame goes and the card says so, until a later `welcome` or `reload` loads it again. The port's base stays the
   * card's root; another file's `<base href>` is its own address, so its relative URLs resolve from its own folder
   * and rt knows which file it is (9.12 "The chat viewer").
   */
  const loadPage = (c: Content): void => {
    // Chat only: the build drops this block from shell.js (scripts/build/build-lib.ts CHAT_ONLY), and with it the
    // chat CSP document (proto html.ts) that no link card builds.
    CHAT: {
      // The current history entry's file (9.12); null: the root's index.html.
      const file = nav.frame().p ?? null;
      // A reconnect's `welcome` for the rev already on its way (with a newer token) does not start it again.
      if (pageLoad !== null && pageLoad.rev === c.rev && pageFile === file) return;
      clock.clearTimeout(pageTimer);
      pageLoad = c;
      pageFile = file;
      const gen = ++pageGen;
      const root = `${deps.contentBase}/${deps.id}/${c.ct}/${c.rev}/`;
      const attempt = async (last: boolean): Promise<void> => {
        const html = await fetchPage(deps, `${root}${file ?? "index.html"}`);
        // A drop or the end since: this load is over.
        if (gen !== pageGen) return;
        if (html !== null) {
          pageLoad = null;
          pageFile = null;
          host.closePort();
          base = root;
          return replace(
            c,
            chatSrcdoc(html, `${root}${file ?? ""}`, { content: deps.contentBase, shell: ORIGIN.shell }),
            nav.start(),
          );
        }
        if (!last) {
          pageTimer = clock.setTimeout(() => void attempt(true), PAGE_RETRY_MS);
          return;
        }
        drop();
        host.pageUnloadable();
      };
      void attempt(false);
    }
  };

  const self: Frames = {
    get frameWindow() {
      return frame?.window ?? null;
    },

    get frameBase() {
      return base;
    },

    get firstShown() {
      return shownTimer === null;
    },

    setContent(c, from) {
      latest = c;
      if (from === "reload" || (from === "welcome" && (frame === null || c.rev !== mounted?.rev))) self.swapFrame();
      else self.checkCt();
    },

    swapFrame() {
      const c = latest;
      if (c === null) return;
      if (chat) return loadPage(c);
      host.closePort();
      const f = nav.frame();
      replace(c, `${deps.contentBase}/${deps.id}/${c.ct}/${c.rev}/${f.p ?? "index.html"}${f.h}`, f.at);
    },

    checkCt() {
      if (mounted === null || !deps.visible()) return;
      const now = clock.now();
      if (mounted.exp - now >= CT_REFRESH_MS) return;
      // A reconnect or the answer to `ct_req` already brought a fresh token.
      if (latest !== null && latest.ct !== mounted.ct && latest.exp - now >= CT_REFRESH_MS) self.swapFrame();
      else host.requestCt();
    },

    retryPage() {
      // Chat only (CHAT_ONLY).
      CHAT: if (chat && frame === null && pageLoad === null) self.swapFrame();
    },

    navReady() {
      if (leaving !== null || revealTimer !== undefined) reveal();
      showFirst();
    },

    endFrames() {
      clock.clearTimeout(ctTimer);
      clock.clearTimeout(pageTimer);
      clock.clearTimeout(shownTimer);
      latest = null;
      drop();
    },
  };
  return self;
}
