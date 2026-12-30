// The people routes as data (U2; ARCHITECTURE 5.4, 8, 9.4, 9.5, 9.10, 4.11): what each route takes and answers, so
// one pipeline (serve.ts servePeople) runs them all and a follow is one branch of the proof, not a twin of the route.
// A route names where it sits on the shell host (`match`), its answer kind, where its token comes from, the methods
// and the proofs it takes with the slot budget of each, its query parser, its DO call (the route's module), its
// answer for every Outcome (answers.ts) and its header profile (edge/headers.ts). The shell host (index.ts) finds a
// request's row by `match` alone, for its dispatch and its backstop.

import { type PageFile, pagePath, shellRoute } from "@kartka/proto/address";
import type { ArtifactId } from "@kartka/proto/ids";
import { isCollectionPath, isDocPath } from "@kartka/proto/paths";
import type { DataJsonOptions, FollowClaims } from "../../contracts/artifact-rpc.ts";
import type { Err, Ok } from "../../contracts/fault.ts";
import { countryOf } from "../../contracts/forward.ts";
import type { RateBudget } from "../../contracts/quotas.ts";
import type { EdgeDeps } from "../../deps.ts";
import { API, CODE, type HeaderSet, INDEX_MD_VARY, TEXT_VIEW } from "../../edge/headers.ts";
import type { LinkClaims, OwnerClaims, ViewClaims } from "../../tokens/mac.ts";
import { AGENT_VARY } from "../../view/detect.ts";
import {
  type AnswerKind,
  type Answers,
  API_ANSWERS,
  READ_ANSWERS,
  type Refused,
  SHARE_ANSWERS,
  TEXT_ANSWERS,
  TITLE_ANSWERS,
  WS_ANSWERS,
} from "./answers.ts";
import { reach } from "./serve.ts";
import { type IndexMdQuery, parseIndexMdQuery, textView, title, titleHead } from "./text-view.ts";
import { bearerToken, upload } from "./upload.ts";
import { offeredToken, upgrade } from "./ws.ts";

/**
 * A proof a people route may take: a link token, a follow token `<A>~<root>` (4.11), an owner token (4.4) or a view
 * session (4.7). An address (a token in the path) takes a link token, and a follow whose root is a link token (item
 * B2); only a header (the socket's subprotocol, /api's bearer) takes an owner token, a view session, and a follow
 * whose root is an owner token (the follow that `/open/<B>?via=<A>` mints, decision 118).
 */
export type PeopleProof = "link" | "follow" | "owner" | "view";

/**
 * Where a route sits on the shell host: the kind of path (U5: proto address.ts shellRoute), a card address's file
 * (null for a path of fixed words), and the card id and the token as the request carries them (a null token: its
 * carrier held none). The share URL (file "") is two rows, the title and share_view, beside the shell page: the
 * shell host's negotiation (view/detect.ts negotiate) picks one.
 */
type Match = {
  readonly path: "page" | "ws" | "api";
  readonly file: PageFile | null;
  readonly read: (segs: readonly string[], headers: Headers) => { readonly id: string; readonly token: string | null };
};

/** A card address `/<id>/<token>/<file>`: the id and the token are its first two segments. */
const ADDRESS = (file: PageFile): Match => ({ path: "page", file, read: ([id = "", token = ""]) => ({ id, token }) });

/** Where a route reads its token: `path` for the proofs of an address only, `header` for every proof. */
type CarrierOf<P extends PeopleProof> = [Exclude<P, "link" | "follow">] extends [never] ? "path" | "header" : "header";

/**
 * The slot each proof takes before the DO (9.10 step 10), or null for none. A follow always takes the follow budget of
 * A's link (decision 114), in the binding and in A's vouch; an owner token and a view session take none.
 */
type Slots<P extends PeopleProof> = {
  readonly [K in P]: K extends "link" ? RateBudget | null : K extends "follow" ? "follow" | null : null;
};

/**
 * When A vouches for a follow (4.11 item 5 step 4): `first`, in the pipeline, right after the slot and the query; or
 * `late`, by the route itself, once its own cheaper checks passed (/api: after the size checks, just before the DO).
 */
type VouchAt = "first" | "late";

/** A follow whose root passed A's MAC, still to be vouched by A: `vouch()` asks A's DO (uncounted). */
export type LateFollow = {
  readonly kind: "follow_root";
  readonly from: ArtifactId;
  vouch(): Promise<Ok<{ claims: FollowClaims }> | Err<"not_found" | "rate_limited" | "unavailable">>;
};

/** The verified claims of each proof, which the route's DO call gets: never anything read from the request. */
type ClaimsOf<P extends PeopleProof, V extends VouchAt> = {
  link: LinkClaims;
  follow: V extends "late" ? LateFollow : FollowClaims;
  owner: OwnerClaims;
  view: ViewClaims;
}[P];

/** What a route's DO call sees: the deps, the request, the card, the token as it came, the caller, the query. */
export type CallContext<P extends PeopleProof, Q, V extends VouchAt = "first"> = {
  readonly deps: EdgeDeps;
  readonly request: Request;
  readonly id: ArtifactId;
  /** The path or header token as it came: a view's links go through a follow's root (4.11 item 13). */
  readonly token: string;
  readonly caller: ClaimsOf<P, V>;
  readonly query: Q;
};

/**
 * What each answer kind's call gives on success. `json`: the body, as JSON, 200 (HEAD: no body). `text`: the body and
 * its content type, 200 (HEAD: no body). `page`: the shell page the route built (deps.shellPage). `upgrade`: the DO's
 * answer, its 101 untouched (any other with the route's profile).
 */
export type Success = {
  readonly json: { readonly body: unknown };
  readonly text: { readonly type: string; readonly text: string };
  readonly page: { readonly page: Response };
  readonly upgrade: { readonly response: Response };
};

/**
 * One people route. The order rules of 9.10 step 10 are data here: a bad token takes no slot (the proof comes first),
 * a real token with a bad query takes its slot and then gets 400 (`parseQuery` runs before any I/O, its answer is
 * judged after the slot), and a route with `head` answers HEAD after the proof alone, with no slot and no DO (the
 * preview title). `proofs` names every proof the route takes; any other token is a bad one.
 */
export type PeopleRoute<K extends AnswerKind, P extends PeopleProof, Q, V extends VouchAt = "first"> = {
  readonly match: Match;
  readonly kind: K;
  readonly carrier: CarrierOf<P>;
  readonly methods: readonly string[];
  readonly proofs: Slots<P>;
  readonly vouch: V;
  readonly parseQuery: (params: URLSearchParams) => Q | null;
  readonly head?: (deps: EdgeDeps, request: Request) => Promise<Success[K]>;
  readonly call: (c: CallContext<P, Q, V>) => Promise<Ok<Success[K]> | Refused>;
  readonly answers: Answers<K>;
  readonly profile: ProfileOf<K>;
};

/**
 * The header profile of a route's JSON, text and socket answers, refusals included (edge/headers.ts); a 101 is the
 * DO's. A page keeps the shell's own (SHELL_HEADERS, from deps.shellPage), so a page route has none.
 */
type ProfileOf<K extends AnswerKind> = K extends "page" ? null : HeaderSet;

const SINCE_RE = /^(?:0|[1-9][0-9]{0,15})$/;

/** `?collection=`, `?since=` and `?after=` (next page, of a feed too), each at most once; null when one is malformed. */
export function parseDataJsonQuery(params: URLSearchParams): Omit<DataJsonOptions, "country"> | null {
  const collections = params.getAll("collection");
  const sinces = params.getAll("since");
  const afters = params.getAll("after");
  if (collections.length > 1 || sinces.length > 1 || afters.length > 1) return null;
  const out: Omit<DataJsonOptions, "country"> = {};
  const collection = collections[0];
  if (collection !== undefined) {
    if (!isCollectionPath(collection)) return null;
    out.collection = collection;
  }
  const since = sinces[0];
  if (since !== undefined) {
    if (!SINCE_RE.test(since) || !Number.isSafeInteger(Number(since))) return null;
    out.since = Number(since);
  }
  const after = afters[0];
  if (after !== undefined) {
    if (!isDocPath(after)) return null;
    out.after = after;
  }
  return out;
}

export const ROUTES = {
  /**
   * `GET|HEAD /<id>/<token>/data.json` (ARCHITECTURE 8, 9.4): read-only JSON for agents and scripts without MCP. Link
   * tokens, and follow tokens `<A>~<root>` with a link root (4.11): an owner token never stands in an address (item
   * B2), so it is a bad token here. GET changes nothing; the DO only logs the open.
   */
  data_json: {
    match: ADDRESS("data.json"),
    kind: "json",
    carrier: "path",
    methods: ["GET", "HEAD"],
    proofs: { link: "read", follow: "follow" },
    vouch: "first",
    parseQuery: parseDataJsonQuery,
    call: ({ deps, request, id, caller, query }) =>
      reach(() => deps.artifact(id).dataJson(caller, { ...query, country: countryOf(request) })),
    answers: READ_ANSWERS,
    profile: CODE,
  } satisfies PeopleRoute<"json", "link" | "follow", Omit<DataJsonOptions, "country">>,
  /**
   * `GET|HEAD /<id>/<token>/index.md` (9.10 step 2): always the text view, its type by `Accept`. As data.json: the
   * link's reads budget, a follow A's follow budget; a bad token with a bad query gets the 400 of a real one.
   */
  index_md: {
    match: ADDRESS("index.md"),
    kind: "text",
    carrier: "path",
    methods: ["GET", "HEAD"],
    proofs: { link: "read", follow: "follow" },
    vouch: "first",
    parseQuery: parseIndexMdQuery,
    call: textView,
    answers: TEXT_ANSWERS,
    profile: { ...TEXT_VIEW, Vary: INDEX_MD_VARY },
  } satisfies PeopleRoute<"text", "link" | "follow", IndexMdQuery>,
  /**
   * The share URL's text view for an agent (9.10 steps 3 to 5; the negotiation: index.ts): index.md's
   * first view, whatever the query; a bad token gets the shell.
   */
  share_view: {
    match: ADDRESS(""),
    kind: "text",
    carrier: "path",
    methods: ["GET", "HEAD"],
    proofs: { link: "read", follow: "follow" },
    vouch: "first",
    parseQuery: () => ({ part: "first" }),
    call: textView,
    answers: SHARE_ANSWERS,
    profile: { ...TEXT_VIEW, Vary: AGENT_VARY },
  } satisfies PeopleRoute<"text", "link" | "follow", IndexMdQuery>,
  /**
   * The share URL for a preview bot (9.10 step 9): the shell with the card's title. GET takes the link's preview budget
   * (decision 114), a follow A's follow budget; HEAD has no body, so after the MAC it takes no slot and asks no DO.
   */
  title: {
    match: ADDRESS(""),
    kind: "page",
    carrier: "path",
    methods: ["GET", "HEAD"],
    proofs: { link: "preview", follow: "follow" },
    vouch: "first",
    parseQuery: () => ({}),
    head: titleHead,
    call: title,
    answers: TITLE_ANSWERS,
    profile: null,
  } satisfies PeopleRoute<"page", "link" | "follow", object>,
  /**
   * `GET /ws/<id>` (5.4): the token in `Sec-WebSocket-Protocol` (`["kartka.v1", token]`, never in a URL). A link
   * token, an owner token, the chat viewer's view session (4.7), a follow with a link or an owner root (decision 118).
   * Only a follow takes a slot: A's follow budget, and A's strict count in the vouch (a follow socket costs two DO
   * requests). No Origin check (Q68): the explicit token decides, and no cookie rides along.
   */
  ws: {
    match: {
      path: "ws",
      file: null,
      read: ([, id = ""], h) => ({ id, token: offeredToken(h.get("Sec-WebSocket-Protocol")) }),
    },
    kind: "upgrade",
    carrier: "header",
    methods: ["GET"],
    proofs: { link: null, owner: null, view: null, follow: "follow" },
    vouch: "first",
    parseQuery: () => ({}),
    call: upgrade,
    answers: WS_ANSWERS,
    profile: CODE,
  } satisfies PeopleRoute<"upgrade", PeopleProof, object>,
  /**
   * `POST /api/<id>/files` (9.5): one person's upload, the token in `Authorization: Bearer`. No slot for any proof;
   * A vouches for a follow after the size checks, uncounted, just before this card's DO (upload.ts). CORS for the
   * chat viewer, which runs on another origin: its errors too.
   */
  api: {
    match: { path: "api", file: null, read: ([, id = ""], h) => ({ id, token: bearerToken(h.get("Authorization")) }) },
    kind: "json",
    carrier: "header",
    methods: ["POST"],
    proofs: { link: null, owner: null, view: null, follow: null },
    vouch: "late",
    parseQuery: () => ({}),
    call: upload,
    answers: API_ANSWERS,
    profile: API,
  } satisfies PeopleRoute<"json", PeopleProof, object, "late">,
};

export type RowName = keyof typeof ROUTES;

/**
 * The rows that a path serves, by their `match` on its shellRoute (U5): one, the share URL's two (share_view, then
 * title), or none. The shell host's one lookup, for its dispatch and its backstop (index.ts).
 */
export function rowsAt(segs: readonly string[]): readonly RowName[] {
  const path = shellRoute(segs);
  // A place after the token (decision 128) is the share URL's file "".
  const file = pagePath(segs)?.file ?? segs[2] ?? "";
  return (Object.keys(ROUTES) as RowName[]).filter(
    (n) => ROUTES[n].match.path === path && (ROUTES[n].match.file ?? file) === file,
  );
}
