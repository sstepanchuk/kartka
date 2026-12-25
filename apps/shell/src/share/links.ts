// The share panel's link client (ARCHITECTURE 9.14; decisions 120 and 122; item B26): the one client of `GET` and
// `POST /open/<id>` with `Kartka-Request: links` (apps/core/src/routes/owner/links-api.ts linksAnswer), and of the
// open count, `GET` with `Kartka-Request: opens` (opensAnswer). share.js uses it (share/panel.ts); the nav probe
// measures its fetch options (case 33); apps/core/test/routes/owner/links-api.test.ts drives it through the real route.
// No DOM and no Workers API here: only the shapes of fetch, so core's tests can import it.
//
// Same-origin requests with the Access session only (no token: share.js holds none). The panel never reads the path
// from `location`; it comes from the card's id.

import {
  EXTEND_STEPS_S,
  LINKS_REQUEST_VALUE,
  KARTKA_REQUEST_HEADER,
  OPENS_REQUEST_VALUE,
  type ExtendStep,
  type LinkLevel,
  type LinkWire,
  type LinksOp,
  type OpensWire,
} from "@kartka/proto/share";

/** The header that makes a request to the owner address a link operation (decision 118 has `owner-token`). */
export const LINKS_HEADER = KARTKA_REQUEST_HEADER;
export const LINKS_VALUE = LINKS_REQUEST_VALUE;

/**
 * Why an operation failed.
 * - `session`: an ended Access session (its redirect, which `redirect: "manual"` makes an opaque one), 401 or 403
 *   (the owner's rights), or the route's plain 404 (text, not JSON: no member of this card behind this session), as
 *   the token request reads it (paths.ts ownerToken): "Session ended" with Sign in again.
 * - `offline`: the request never reached the server.
 * - `rate`: 429, with its Retry-After in seconds.
 * - `cap`: 413 without `field`: too many working links (its reason).
 * - `invalid`: 400, the route's `field` and `reason`.
 * - `unavailable`: anything else, with its status: a 404 JSON (`not_found`: the link is unknown, revoked or ended),
 *   410 (the card is in the trash), 413 with `field` (the body), 411, 415, 502 and other 5xx, an answer that is not
 *   the expected JSON.
 */
export type LinksError =
  | { readonly ok: false; readonly error: "session" }
  | { readonly ok: false; readonly error: "offline" }
  | { readonly ok: false; readonly error: "rate"; readonly retry_after?: number }
  | { readonly ok: false; readonly error: "cap"; readonly reason?: string }
  | { readonly ok: false; readonly error: "invalid"; readonly field?: string; readonly reason?: string }
  | { readonly ok: false; readonly error: "unavailable"; readonly status: number };

export type LinksResult<T> = ({ readonly ok: true } & T) | LinksError;

export type LinksApi = {
  /**
   * The route's list: every working link (newest first, each with its `url`), then the ones that ended last (none
   * with a `url`). `ended_more`: the card keeps more ended links than the list shows; `working_max`: the card's cap.
   */
  list(): Promise<LinksResult<{ links: readonly LinkWire[]; ended_more: boolean; working_max: number }>>;
  /** A new link for one person, with its `url`. No `expires_in`: it never ends. */
  create(input: {
    person: string;
    level: LinkLevel;
    expires_in?: number;
  }): Promise<LinksResult<{ link: LinkWire & { url: string } }>>;
  /** Ends a link; a repeat answers the same row. */
  revoke(link_id: string): Promise<LinksResult<{ link: LinkWire }>>;
  /**
   * Moves a working link's end (decision 122): `expires_in` seconds on its current end, or null for no end; with
   * `from: "now"` (a link with no end) the end is `expires_in` seconds from now. The answer is the updated row, with
   * the same `url`. One request per call and never a retry: the op has no request id, so a second request after a
   * lost answer would add the time twice.
   */
  extend(input: {
    link_id: string;
    expires_in: ExtendStep | null;
    from?: "now";
  }): Promise<LinksResult<{ link: LinkWire }>>;
  /**
   * How often each link opened the card, by `link_id` (OpensWire: no key is 0; null, the log cannot say). The panel
   * asks it once its list is in, and shows the list without it.
   */
  opens(): Promise<LinksResult<OpensWire>>;
};

/** The fetch options of the link request: what a browser's `fetch` takes, and nothing of the DOM's types. */
type LinksInit = {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly credentials: "same-origin";
  readonly cache: "no-store";
  readonly redirect: "manual";
  readonly referrerPolicy: "strict-origin";
};

/** The part of a `Response` the client reads. */
type LinksResponse = {
  readonly status: number;
  readonly type?: string;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
};

export type LinksFetch = (path: string, init: LinksInit) => Promise<LinksResponse>;

/**
 * The fetch options of the link request on `/open/<id>` (decision 120): the Access session only, with
 * `Kartka-Request: links` (a GET may ask another value: OPENS_REQUEST_VALUE); no redirect followed (an ended session redirects to the sign-in), never cached. A POST
 * must carry the shell's Origin. The page's `Referrer-Policy: no-referrer` would make a request in a mode other than
 * `cors` send `Origin: null` (Fetch, "append a request Origin header"), so the client sets `referrerPolicy:
 * "strict-origin"`: the Origin is then the shell's in every mode. The Referer it allows is the origin alone (no path),
 * and only to the same origin here. DEV.md has the probe's measured headers.
 */
export function linksInit(op?: LinksOp, ask: string = LINKS_VALUE): LinksInit {
  const base = {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "manual",
    referrerPolicy: "strict-origin",
  } as const;
  if (op === undefined) return { ...base, method: "GET", headers: { [LINKS_HEADER]: ask } };
  return {
    ...base,
    method: "POST",
    headers: { [LINKS_HEADER]: LINKS_VALUE, "Content-Type": "application/json" },
    body: JSON.stringify(op),
  };
}

/** The client at the owner address `path` (`/open/<id>`). */
export function linksApi(fetchFn: LinksFetch, path: string): LinksApi {
  const call = async (
    op?: LinksOp,
    ask?: string,
  ): Promise<{ ok: true; data: Record<string, unknown> } | LinksError> => {
    let res: LinksResponse;
    try {
      res = await fetchFn(path, linksInit(op, ask));
    } catch {
      return { ok: false, error: "offline" };
    }
    if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403)
      return { ok: false, error: "session" };
    let data: Record<string, unknown> | null = null;
    try {
      const j: unknown = await res.json();
      if (j !== null && typeof j === "object" && !Array.isArray(j)) data = j as Record<string, unknown>;
    } catch {
      // Not JSON: the status decides.
    }
    if (res.status === 404 && data === null) return { ok: false, error: "session" };
    const text = (k: string): string | undefined => (typeof data?.[k] === "string" ? (data[k] as string) : undefined);
    if (res.status === 429) {
      const after = Number(res.headers.get("Retry-After"));
      return Number.isFinite(after) && after > 0
        ? { ok: false, error: "rate", retry_after: after }
        : { ok: false, error: "rate" };
    }
    if (res.status === 413 && text("field") === undefined)
      return withText({ ok: false, error: "cap" }, "reason", text("reason"));
    if (res.status === 400)
      return withText(withText({ ok: false, error: "invalid" }, "field", text("field")), "reason", text("reason"));
    if (res.status === 200 && data !== null) return { ok: true, data };
    return { ok: false, error: "unavailable", status: res.status };
  };
  const bad = (): LinksError => ({ ok: false, error: "unavailable", status: 200 });
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  return {
    async list() {
      const r = await call();
      if (!r.ok) return r;
      const { links, working, working_max: max, ended } = r.data;
      if (
        !Array.isArray(links) ||
        !links.every(isRow) ||
        !count(working) ||
        !count(max) ||
        !count(ended) ||
        working > links.length
      )
        return bad();
      // The list holds every working link and the latest ended ones; the rest of `ended` is not in it.
      return { ok: true, links, ended_more: ended > links.length - working, working_max: max };
    },
    async create(input) {
      const op: Extract<LinksOp, { op: "create" }> = { op: "create", person: input.person, level: input.level };
      if (input.expires_in !== undefined) op.expires_in = input.expires_in;
      const r = await call(op);
      if (!r.ok) return r;
      const link = r.data["link"];
      return isRow(link) && typeof link.url === "string"
        ? { ok: true, link: link as LinkWire & { url: string } }
        : bad();
    },
    async revoke(link_id) {
      const r = await call({ op: "revoke", link_id });
      if (!r.ok) return r;
      const link = r.data["link"];
      return isRow(link) ? { ok: true, link } : bad();
    },
    async extend(input) {
      const by = input.expires_in;
      // The route's own check (checkExtend), before any request: a step or null; `from` only with a step.
      if (by !== null && !EXTEND_STEPS_S.includes(by)) return { ok: false, error: "invalid", field: "expires_in" };
      const op: Extract<LinksOp, { op: "extend" }> = { op: "extend", link_id: input.link_id, expires_in: by };
      if (input.from === "now" && by !== null) op.from = "now";
      const r = await call(op);
      if (!r.ok) return r;
      const link = r.data["link"];
      return isRow(link) ? { ok: true, link } : bad();
    },
    async opens() {
      const r = await call(undefined, OPENS_REQUEST_VALUE);
      if (!r.ok) return r;
      const o = r.data["opens"];
      return o === null || (typeof o === "object" && !Array.isArray(o) && Object.values(o).every(count))
        ? { ok: true, opens: o as OpensWire["opens"] }
        : bad();
    },
  };
}

function isRow(v: unknown): v is LinkWire {
  if (v === null || typeof v !== "object") return false;
  const l = v as Record<string, unknown>;
  return (
    typeof l["link_id"] === "string" &&
    typeof l["person"] === "string" &&
    (l["level"] === "view" || l["level"] === "data") &&
    typeof l["created_at"] === "string"
  );
}

function withText<T extends LinksError>(e: T, k: string, v: string | undefined): T {
  return v === undefined ? e : { ...e, [k]: v };
}
