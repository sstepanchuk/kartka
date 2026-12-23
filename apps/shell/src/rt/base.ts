// Where this frame's content lives: `<origin>/<artifactId>/<contentToken>/<rev>` on u.kartka (ARCHITECTURE 4.3, 9.5).
// By link it is the frame's own address. In chat the frame is a srcdoc document with no address of its own, so the
// viewer hands the base over with the port (9.7 step 7), and `<base>` is only a fallback that a host's CSP may drop.

import { isArtifactId, isRevision } from "@kartka/proto/ids";

/** An http or https URL. */
export function isWeb(u: URL): boolean {
  return u.protocol === "https:" || u.protocol === "http:";
}

/** `<origin>/<id>/<ct>/<rev>` when `href` is an http(s) address under such a path, else null. */
function baseOf(href: string): string | null {
  try {
    const u = new URL(href);
    const seg = u.pathname.split("/");
    const ok = seg.length > 4 && isArtifactId(seg[1]) && (seg[2] ?? "") !== "" && isRevision(seg[3]);
    return isWeb(u) && ok ? `${u.origin}/${seg[1]}/${seg[2]}/${seg[3]}` : null;
  } catch {
    return null;
  }
}

/**
 * The `base` of a port message: only an https URL whose path is exactly `/<id>/<ct>/<rev>/`, without query, fragment
 * or credentials; anything else is ignored. Returned without the trailing slash, like the frame's own base.
 */
export function portBase(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return null;
  if (u.href !== v || !u.pathname.endsWith("/") || u.pathname.split("/").length !== 5) return null;
  return baseOf(v);
}

/** The port's base first, then the frame's address, then `document.baseURI` (`<base>`). */
export function frameBase(fromPort: string | null): string | null {
  if (fromPort !== null) return fromPort;
  for (const href of [location.href, document.baseURI]) {
    const b = baseOf(href);
    if (b !== null) return b;
  }
  return null;
}
