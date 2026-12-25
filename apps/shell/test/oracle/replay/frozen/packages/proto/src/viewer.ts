// FROZEN: packages/proto/src/viewer.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// The chat viewer contract (ARCHITECTURE 4.7, 9.7): what the Worker's MCP tools give the viewer, and the numbers the
// viewer works by. The Worker writes these JSON texts; the viewer (apps/shell/src/viewer.ts) parses them. Every tool
// still answers with ONE text block and no structuredContent (7): the viewer reads the same JSON text the model reads.

import { isPlainObject } from "./guards.ts";
import { isArtifactId, type ArtifactId } from "./ids.ts";

/** The viewer resource. Bump the number only when an old cached viewer can no longer work with the server. */
export const VIEWER_URI = "ui://kartka/viewer-v1";
/** MCP Apps resource MIME type (ext-apps spec 2026-01-26). */
export const VIEWER_MIME = "text/html;profile=mcp-app";
/** The MCP Apps protocol version the viewer speaks in `ui/initialize`. */
export const MCP_APPS_PROTOCOL = "2026-01-26";

/**
 * Model-visible tools whose `_meta` names the viewer, so a card appears after each call: a create and a request
 * (decision 117; Q66 had `kartka_edit` too). Every other change is silent: the card already in the chat follows the
 * live rev through its socket. A card that an older server mounted for a `kartka_edit` still gets that result again
 * when the host reloads it, so `parseCardToolResult` reads a result by its shape, never by the tool's name.
 */
export const CARD_TOOLS = ["kartka_publish", "kartka_show"] as const;
export type CardTool = (typeof CARD_TOOLS)[number];

/** The app-only tool the viewer calls for a view session. Arguments: `ViewerOpenArgs`. */
export const VIEWER_OPEN_TOOL = "viewer_open";
export type ViewerOpenArgs = { ref: string };

/**
 * The fields the viewer reads from the JSON text of a `kartka_publish` or `kartka_show` result, or of a `kartka_edit`
 * result for a card that an older server mounted (other fields may be present). Never `rev` or `version`: a card
 * follows the artifact's live rev through the socket, so an old card shows the newest page too.
 */
export type CardToolResult = {
  id: ArtifactId;
  title?: string;
  /** The address for a browser: the owner's `/open/<id>`, or the person's link that `kartka_show` was given. */
  open_url?: string;
};

/** The JSON text of a successful `viewer_open` result. */
export type ViewerOpenResult = {
  id: ArtifactId;
  title: string;
  /** The view session (`v<k><id>.<exp>.<mac>`, 4.7): only for the socket subprotocol and the upload's Bearer. */
  session: string;
  /** When the session stops opening sockets, epoch ms (the wire convention, like `ctExp`). */
  exp: number;
  /** The same browser address as in `CardToolResult`, for the fallback card's "Open" button. */
  open_url: string;
};

/** Get a new session before a connect or an upload when the one held has less than this left. */
export const VIEW_REFRESH_MARGIN_MS = 60 * 1000;

/** Q67: a page up to this content height shows whole inline; a taller one shows its top this tall and a fade. */
export const CARD_INLINE_MAX_PX = 500;
/** Height of the fade at the bottom of a clipped page; the "Open fully" button sits on it. */
export const CARD_FADE_PX = 64;
/** Height of the loading line, the fallback card's minimum and the line a terminal state shows. */
export const CARD_LINE_PX = 48;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isPlainObject(v) ? v : null;
  } catch {
    return null;
  }
}

function optionalString(o: Record<string, unknown>, key: string): string | undefined | null {
  const v = o[key];
  return v === undefined ? undefined : typeof v === "string" ? v : null;
}

/** The text of a card tool's result, or null when it is not one (an error text, another shape). */
export function parseCardToolResult(text: string): CardToolResult | null {
  const o = parseJsonObject(text);
  if (o === null || !isArtifactId(o["id"])) return null;
  const title = optionalString(o, "title");
  const open = optionalString(o, "open_url");
  if (title === null || open === null) return null;
  const out: CardToolResult = { id: o["id"] };
  if (title !== undefined) out.title = title;
  if (open !== undefined) out.open_url = open;
  return out;
}

/** The text of a `viewer_open` result, or null when it is not one. */
export function parseViewerOpenResult(text: string): ViewerOpenResult | null {
  const o = parseJsonObject(text);
  if (o === null || !isArtifactId(o["id"])) return null;
  const { title, session, exp, open_url } = o;
  if (typeof title !== "string" || typeof session !== "string" || typeof open_url !== "string") return null;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0) return null;
  return { id: o["id"], title, session, exp, open_url };
}
