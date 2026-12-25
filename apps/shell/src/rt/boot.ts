// What rt knows of its frame before the shell says anything (U7; ARCHITECTURE 9.2, 9.7, 9.12): one boot
// record, read once by startRuntime from the frame's address and `<base>` and handed to the parts that need it, in
// place of the reads of `location.href` in base.ts, dom.ts and nav.ts. The content base is the root of one publish
// on u.kartka, `<origin>/<artifactId>/<contentToken>/<rev>/` (4.3, 9.5; the Address model, U5 proto content-url.ts).
// By link it is the frame's own address; in chat the frame is a srcdoc document with no address of its own, so the
// viewer hands the base over with the port (9.7 step 7, portBase), and `<base>` is only a fallback that a host's CSP
// may drop. The frame's address keeps its first three segments while rt runs (a
// new rev is a new frame; nav moves only within the rev's folder), so one read at boot answers for every use. The
// other two boot channels are formats of their own: `window.name` (the page's Web Storage, storage.ts) and the port
// message (`base` and `nav`, bridge.ts accept), read once per port.

import { contentPath, contentUrlAt } from "@kartka/proto/content-url";

type FrameBoot = {
  /** The origin of the frame's http(s) address, else of `<base>`; "null" in an opaque sandbox with neither. */
  readonly origin: string;
  /** The content base of the frame's address, else of `<base>`; null without one (chat, before its port). */
  readonly base: string | null;
};

/** `href` as a URL when it is an http or https one, else null. */
function web(href: string): URL | null {
  try {
    const u = new URL(href);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

/** The content base of an address of one publish (an agent file or an upload under it), else null. */
function baseOf(u: URL | null): string | null {
  const p = contentPath(u?.pathname.split("/").slice(1) ?? []);
  return u && p && contentUrlAt(u.origin, p.id, p.ct, p.rev);
}

/**
 * The `base` of a port message: only an https URL that is a content base itself, without query, fragment or
 * credentials; anything else is ignored.
 */
export function portBase(v: unknown): string | null {
  try {
    const u = new URL(v as string);
    const b = baseOf(u);
    return u.protocol === "https:" && b === v ? b : null;
  } catch {
    return null;
  }
}

/** The boot record of a frame at `href` whose document has `baseURI` (`<base>`, or the address itself). */
export function frameBoot(href: string, baseURI: string): FrameBoot {
  const own = web(href);
  const doc = web(baseURI);
  return { origin: (own ?? doc)?.origin ?? "null", base: baseOf(own) ?? baseOf(doc) };
}
