// The share panel's link request on the owner address (ARCHITECTURE 9.14; decision 120): `GET` or `POST /open/<id>`
// with `Kartka-Request: links` (page.ts), behind Access; and its open count, `GET` with `Kartka-Request: opens` (item
// B26).

import { isPlainObject } from "@kartka/proto/json";
import { isLinkId, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { RETRY_AFTER_S } from "../../contracts/quotas.ts";
import { type MemberCaller } from "../../contracts/artifact-rpc.ts";
import type { AccessError, Fault } from "../../contracts/fault.ts";
import { SHARE_LINKS_WORKING_MAX, type LinkLevel } from "@kartka/proto/share";
import type { OwnerDeps } from "../../deps.ts";
import { linkBody, SHARING_REASON, WORKING_MAX_REASON } from "../../edge/share-links.ts";
import {
  checkExtend,
  checkLevel,
  checkPerson,
  endedFirst,
  expiresAtOf,
  isWorking,
  newestFirst,
  type ExtendInput,
} from "../../domain/sharing.ts";
import { cardLinkOpens } from "../../analytics/opens.ts";
import { contentLength, readHead } from "../../edge/body.ts";
import { OWNER_JSON } from "../../edge/headers.ts";

/** The largest POST body, in bytes. A create is under 300 B. */
export const LINKS_BODY_MAX = 1024;
/** Ended links (revoked or expired) that the list shows, the latest ended first (domain/sharing.ts endedFirst). */
export const ENDED_SHOWN_MAX = 20;

const JSON_TYPE_RE = /^application\/json(\s*;.*)?$/i;
const CREATE_KEYS: ReadonlySet<string> = new Set(["op", "person", "level", "expires_in"]);
const REVOKE_KEYS: ReadonlySet<string> = new Set(["op", "link_id"]);
const EXTEND_KEYS: ReadonlySet<string> = new Set(["op", "link_id", "expires_in", "from"]);
const OP_REASON = '"create", "revoke" or "extend"';
const CREATE_BODY_REASON = "op, person, level and expires_in (optional) only";
const REVOKE_BODY_REASON = "op and link_id only";
const EXTEND_BODY_REASON = "op, link_id, expires_in and from (optional) only";
const LINK_ID_REASON = "a link_id of the list";

/** What a POST asks: a create (`expiresAt` null: the link never ends), a revoke, or an extend (decision 122). */
type LinksOp =
  | { op: "create"; person: string; level: LinkLevel; expiresAt: number | null }
  | { op: "revoke"; linkId: LinkId }
  | { op: "extend"; linkId: LinkId; input: ExtendInput };

/**
 * `GET` or `POST /open/<id>` with `Kartka-Request: links`, from the shell's own page, with no `via` (page.ts checks
 * the three). Null: the plain 404 of a non-member. The checks run cheapest first: a POST's framing and body (no DO for
 * any of them), then the member of this card (one DO request, `getMemberByEmail`), one slot of the member's `links`
 * budget in the binding (`k:m:<mid>`), and the DO method with the Access caller, which checks the owner level, the
 * Access caller itself, the input, the cap and the 366-day bound again. Every answer is JSON with OWNER_JSON, except
 * the plain 404 of a non-member (page.ts `notFound()`: text, no CORP, no Vary, the same bytes as every refusal of
 * /open). Nothing is logged: answers hold link URLs.
 */
export async function linksAnswer(
  request: Request,
  id: ArtifactId,
  me: MemberCaller,
  deps: OwnerDeps,
): Promise<Response | null> {
  let op: LinksOp | null = null;
  if (request.method === "POST") {
    const framing = postFraming(request);
    if (framing !== null) return framing;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const parsed = parseOp(body, deps.now());
    if (parsed instanceof Response) return parsed;
    op = parsed;
  }
  const stub = deps.artifact(id);
  try {
    const member = await stub.getMemberByEmail(me.email);
    if (member === null) return null;
    // After the member, so a stranger takes no slot of anyone; before the method, so a refused call costs no more.
    if (!(await deps.slot(id, { kind: "member", mid: member.mid }, "links"))) return refused("slot");
    if (op === null) {
      const res = await stub.listLinks(me);
      if (!res.ok) return refused(res.error);
      const now = deps.now();
      const working = res.links.filter((l) => isWorking(l, now)).sort(newestFirst);
      const ended = res.links.filter((l) => !isWorking(l, now)).sort(endedFirst);
      // Each working link with its URL (one HMAC each, as link_list), the ended ones with none. `res.members` stays
      // here: no email in the answer.
      const links = await Promise.all(
        [...working, ...ended.slice(0, ENDED_SHOWN_MAX)].map((l) => linkBody(deps.keys.link, id, l, now)),
      );
      return answer(200, { links, working: working.length, working_max: SHARE_LINKS_WORKING_MAX, ended: ended.length });
    }
    if (op.op === "extend") {
      const res = await stub.extendLink(me, op.linkId, op.input);
      // An input that does not fit the row (`from` and the link's end, the 366 days): the DO's field, and the words
      // of its `why`; an old DO sends only `reason`, the same words (contracts/compat.ts, one release).
      if (!res.ok)
        return "field" in res
          ? invalid(res.field, res.why !== undefined ? SHARING_REASON[res.why] : res.reason)
          : refused(res.error);
      return answer(200, { link: await linkBody(deps.keys.link, id, res.link, deps.now()) });
    }
    const res =
      op.op === "create"
        ? await stub.createLink(me, { person: op.person, level: op.level, expiresAt: op.expiresAt })
        : await stub.revokeLink(me, op.linkId);
    if (!res.ok) return refused(res.error);
    return answer(200, { link: await linkBody(deps.keys.link, id, res.link, deps.now()) });
  } catch {
    return refused("unavailable");
  }
}

/**
 * `GET /open/<id>` with `Kartka-Request: opens` (item B26), with page.ts's checks of the list GET passed: how often each
 * link opened this card (proto share.ts OpensWire), for the panel's "Opened N times". The panel sends it after its
 * list and never waits for it; the list itself never reads the opens log. Null: the plain 404 of a non-member. The
 * member's access first (one DO request, `resolveAccess`, as link_log: a card in the trash answers 410), then one slot
 * of the member's `links` budget, then the card's brief copy or one query of the log (analytics/opens.ts
 * cardLinkOpens). A log that fails is 502. Nothing is logged.
 */
export async function opensAnswer(id: ArtifactId, me: MemberCaller, deps: OwnerDeps): Promise<Response | null> {
  try {
    const access = await deps.artifact(id).resolveAccess(me);
    if (!access.ok) return access.error === "not_found" ? null : refused(access.error);
    if (access.subject.kind !== "member") return null;
    // After the access, so a stranger takes no slot of anyone; before the log, so a refused call costs no query.
    if (!(await deps.slot(id, { kind: "member", mid: access.subject.mid }, "links"))) return refused("slot");
    return answer(200, { opens: await cardLinkOpens(deps, id) });
  } catch {
    return refused("unavailable");
  }
}

/** The body's op, checked by the rules of `link_create` (domain/sharing.ts) and worded alike, or the 400 that refuses it. */
function parseOp(body: Record<string, unknown>, nowMs: number): LinksOp | Response {
  const op = body["op"];
  if (op === "revoke") {
    if (Object.keys(body).some((k) => !REVOKE_KEYS.has(k))) return invalid("body", REVOKE_BODY_REASON);
    const linkId = body["link_id"];
    return isLinkId(linkId) ? { op, linkId } : invalid("link_id", LINK_ID_REASON);
  }
  if (op === "extend") {
    if (Object.keys(body).some((k) => !EXTEND_KEYS.has(k))) return invalid("body", EXTEND_BODY_REASON);
    const linkId = body["link_id"];
    if (!isLinkId(linkId)) return invalid("link_id", LINK_ID_REASON);
    // `expires_in` is required here: absent is refused, null removes the end.
    const ext = checkExtend(body["expires_in"], body["from"]);
    return ext.ok ? { op, linkId, input: ext.value } : invalid(ext.field, SHARING_REASON[ext.why]);
  }
  if (op !== "create") return invalid("op", OP_REASON);
  if (Object.keys(body).some((k) => !CREATE_KEYS.has(k))) return invalid("body", CREATE_BODY_REASON);
  const person = checkPerson(body["person"]);
  if (!person.ok) return invalid("person", SHARING_REASON[person.why]);
  const level = checkLevel(body["level"]);
  if (!level.ok) return invalid("level", SHARING_REASON[level.why]);
  // Absent: a link that never ends ("Never" in the panel). `null` or any other type is refused, as in MCP.
  const at = expiresAtOf(body["expires_in"], nowMs);
  if (!at.ok) return invalid("expires_in", SHARING_REASON[at.why]);
  return { op, person: person.value, level: level.value, expiresAt: at.value };
}

/** JSON, a declared length and at most LINKS_BODY_MAX bytes, from the headers alone; null when they pass. */
function postFraming(request: Request): Response | null {
  if (!JSON_TYPE_RE.test(request.headers.get("Content-Type") ?? ""))
    return answer(415, { error: "invalid", reason: "application/json" });
  const length = contentLength(request.headers);
  if (length === "absent") return answer(411, { error: "invalid", reason: "Content-Length" });
  if (length === "bad") return invalid("body", "Content-Length");
  if (length > LINKS_BODY_MAX) return answer(413, { error: "too_large", field: "body" });
  return null;
}

/** The body as a plain JSON object, read to at most LINKS_BODY_MAX + 1 bytes; else the answer. */
async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const length = Number(request.headers.get("Content-Length"));
  let bytes: Uint8Array = new Uint8Array(0);
  if (request.body !== null) {
    const reader = request.body.getReader();
    const { head, ended } = await readHead(reader, LINKS_BODY_MAX + 1);
    if (!ended) await reader.cancel().catch(() => {});
    bytes = head;
  }
  if (bytes.byteLength > LINKS_BODY_MAX) return answer(413, { error: "too_large", field: "body" });
  if (bytes.byteLength !== length) return invalid("body", "Content-Length");
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid("body", "a JSON object");
  }
  return isPlainObject(v) ? v : invalid("body", "a JSON object");
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: OWNER_JSON });
}

function invalid(field: string, reason: string): Response {
  return answer(400, { error: "invalid", field, reason });
}

/** The Faults the link request answers: the DO's refusals of its link methods, the binding's slot, a DO that threw. */
type LinksFault = Extract<Fault, AccessError | "forbidden" | "invalid" | "too_large" | "slot" | "unavailable">;

/** One row of the owner table: the status, the code the panel reads, and the words or the `Retry-After` it adds. */
type LinksRefusal = { readonly status: number; readonly error: Fault; readonly reason?: string; readonly retry?: true };

/**
 * U3's owner table (ARCHITECTURE 9.14): the answer of each Fault of the link request. The DO's refusals show their
 * code; the cap's 413 carries a reason and no `field`, which tells it from a body too large; the binding's slot is 429
 * with `Retry-After`; a DO that threw is 502.
 */
export const LINKS_ANSWERS: { readonly [F in LinksFault]: LinksRefusal } = {
  not_found: { status: 404, error: "not_found" },
  revoked: { status: 410, error: "revoked" },
  expired: { status: 410, error: "expired" },
  trashed: { status: 410, error: "trashed" },
  forbidden: { status: 403, error: "forbidden" },
  invalid: { status: 400, error: "invalid" },
  too_large: { status: 413, error: "too_large", reason: `${WORKING_MAX_REASON}; revoke one first` },
  slot: { status: 429, error: "rate_limited", retry: true },
  unavailable: { status: 502, error: "unavailable" },
};

/** The answer of a Fault, from the table; a code it does not know (a newer DO's) answers as `not_found`. */
function refused(fault: LinksFault): Response {
  const row = Object.hasOwn(LINKS_ANSWERS, fault) ? LINKS_ANSWERS[fault] : LINKS_ANSWERS.not_found;
  const res = answer(
    row.status,
    row.reason === undefined ? { error: row.error } : { error: row.error, reason: row.reason },
  );
  if (row.retry) res.headers.set("Retry-After", String(RETRY_AFTER_S));
  return res;
}
