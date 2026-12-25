// Copy and send a minted link (ARCHITECTURE 9.16 item 6), in share.js. Only a link URL that the server minted leaves
// the panel: never the page's own address (`location.href` held the owner token before decision 118, and an empty
// URL means the current page to navigator.share), never a URL of another scheme.

import type { CopyResult, SendResult } from "./types.ts";

/** What the helpers use of the browser: injected, so the tests drive them with fakes. */
export type SendEnv = {
  readonly doc: Document;
  readonly nav: {
    readonly clipboard?: { writeText(text: string): Promise<void> };
    share?(data: { url: string }): Promise<void>;
  };
  /** The page's own address (location.href): never shared. */
  readonly page: string;
  /** The fallback: the link screen's own read-only field, whose `copy` event gives the whole link (null: none). */
  readonly field: HTMLInputElement | null;
};

/** A minted link: an http(s) URL with a path other than the page's own. */
export function isLinkUrl(url: string, page: string): boolean {
  if (url === "") return false;
  let u: URL;
  let p: URL;
  try {
    u = new URL(url);
    p = new URL(page);
  } catch {
    return false;
  }
  return (u.protocol === "https:" || u.protocol === "http:") && !(u.origin === p.origin && u.pathname === p.pathname);
}

/**
 * Copies `url`: the clipboard, else the link screen's field selected (one fallback field; the old copy command may
 * still work in the tap). `shown`: the person copies it from the field.
 */
export async function copyLink(url: string, env: SendEnv): Promise<CopyResult> {
  if (!isLinkUrl(url, env.page)) return "refused";
  try {
    if (env.nav.clipboard === undefined) throw new Error("no clipboard");
    await env.nav.clipboard.writeText(url);
    return "copied";
  } catch {
    // Refused or missing: the field below.
  }
  const { field } = env;
  if (field === null) return "refused";
  field.focus();
  field.select();
  try {
    if (env.doc.execCommand("copy")) return "copied";
  } catch {
    // The field stays, selected.
  }
  return "shown";
}

/**
 * The phone's share sheet with `{url}` only, in the tap that called it (9.16 item 6): no title and no text, so nothing
 * of the card or the person leaves with it. Cancelled by the person: `cancelled`, and nothing more. No share sheet,
 * or refused: a copy.
 */
export async function sendLink(url: string, env: SendEnv): Promise<SendResult> {
  if (!isLinkUrl(url, env.page)) return "refused";
  if (typeof env.nav.share === "function") {
    try {
      await env.nav.share({ url });
      return "sent";
    } catch (e) {
      if ((e as { name?: unknown } | null)?.name === "AbortError") return "cancelled";
    }
  }
  return copyLink(url, env);
}
