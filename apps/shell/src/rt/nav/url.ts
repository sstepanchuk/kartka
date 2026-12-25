// The card's addresses, the pure half of rt's navigation (ARCHITECTURE 9.12): what a URL is to the card, and the
// page's view and title as the shell keeps them.

import { isNavFile, isNavHash } from "@kartka/proto/guards";
import { TITLE_MAX } from "@kartka/proto/ids";
import { NAV_STATE_MAX_BYTES, type NavView } from "@kartka/proto/nav";
import type { JsonValue } from "@kartka/proto/data";
import { jsonByteLength } from "@kartka/proto/json";

type NavLink = { kind: "hash"; h: string } | { kind: "file"; p: string; h: string };

/** The URL without its fragment. */
export const bare = (u: string): string => u.split("#")[0]!;

/** The page's title for nav.go: white space collapsed, trimmed, cut to the card title's cap (TITLE_MAX); undefined when empty. */
export function navTitle(doc: Document): string | undefined {
  return doc.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || undefined;
}

/** The page's view as the shell keeps it: the fragment if it fits NAV_HASH_RE, the state if it is small JSON. */
export function pageView(e: string): NavView {
  const v: NavView = { e, h: isNavHash(location.hash) ? location.hash : "" };
  const s: unknown = history.state;
  const n = jsonByteLength(s, NAV_STATE_MAX_BYTES);
  if (s !== null && n >= 0 && n <= NAV_STATE_MAX_BYTES) v.s = s as JsonValue;
  return v;
}

// `root`: the card's content base "…/<id>/<ct>/<rev>/" (boot.ts), null without one; `file`: the frame's file under it.

/** The file of `u` under `root` ("index.html" for the root itself), or null outside it. */
export function fileOf(u: URL, root: string | null): string | null {
  const path = u.origin + u.pathname;
  return root !== null && path.startsWith(root) ? path.slice(root.length) || "index.html" : null;
}

/** This document: the frame's address without the fragment, or the root plus the frame's file. */
export const sameDoc = (u: URL, root: string | null, file: string): boolean =>
  bare(u.href) === bare(location.href) || (u.search === "" && fileOf(u, root) === file);

/** Whether a URL stays in the card: this document plus a fragment, or another .html file of the card. */
export function classify(u: URL, root: string | null, file: string): NavLink | null {
  const h = isNavHash(u.hash) ? u.hash : "";
  if (u.href.includes("#") && sameDoc(u, root, file)) return { kind: "hash", h };
  const p = u.search === "" ? fileOf(u, root) : null;
  return p !== null && isNavFile(p) ? { kind: "file", p, h } : null;
}
