// The sharing tools (ARCHITECTURE 7.1, 4.1, 9.14; decisions 119 and 120): a person's share links, who opened them,
// and the card's members. Every one of them is an owner tool: it acts as the Access-verified member, whatever form
// of the ref it is given (access.ts ownerAs). kartka_publish's `links` are made here too.

import { isLinkId, type ArtifactId } from "@kartka/proto/ids";
import { PERSON_MAX } from "@kartka/proto/share";
import * as z from "zod";
import { normalizeEmail } from "../../edge/access.ts";
import { MEMBERS_MAX, type MemberCaller, type MemberRow } from "../../contracts/artifact-rpc.ts";
import type { McpDeps } from "../../deps.ts";
import { checkLevel, checkPerson as personOf, expiresAtOf } from "../../domain/sharing.ts";
import { logFailure } from "../../lib/log.ts";
import { iso } from "../../lib/time.ts";
import { linkBody, linkUrl, SHARING_REASON, WORKING_MAX_REASON } from "../../edge/share-links.ts";
import { ownerAs } from "../access.ts";
import { denied } from "../errors.ts";
import { OPENS_GROUPS_MAX, OPENS_LIMIT_DEFAULT, OPENS_LIMIT_MAX, summarize } from "../../analytics/opens.ts";
import {
  CURSOR_KIND,
  encodeCursor,
  KEY_CURSOR_MAX,
  keyCursor,
  keysetPage,
  listBudget,
  opensCursor,
  pack,
} from "../page.ts";
import { ok, type Structured } from "../result.ts";
import { cursor, ref } from "../schema.ts";
import { DESTRUCTIVE, DESTRUCTIVE_IDEMPOTENT, MODEL_ONLY, READ, tool, WRITE, type Tool } from "../tool.ts";

/** Share links one kartka_publish makes (7.1); link_create makes more. */
export const PUBLISH_LINKS_MAX = 20;
const LINK_ID_NEXT = "link_list shows the link ids";
/** link_create past SHARE_LINKS_WORKING_MAX (decision 120): a reason, not a guide line. */
const LINK_CAP_NEXT = `${WORKING_MAX_REASON}; revoke one with link_revoke`;

function parseSince(v: string | number | undefined): number | undefined {
  if (v === undefined) return undefined;
  const ms = typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(ms) || ms < 0) denied("invalid", { field: "since", reason: "ISO 8601 time or epoch ms" });
  return ms;
}

/** domain/sharing.ts checkPerson at this edge: a refusal names the field and words its `why` (edge/share-links.ts). */
function checkPerson(person: string, field: string): string {
  const p = personOf(person);
  if (!p.ok) denied("invalid", { field, reason: SHARING_REASON[p.why] });
  return p.value;
}

type LinkInput = { person: string; level: "view" | "data"; expiresIn: number | undefined };

/** kartka_publish `links`, all checked before anything is written (7.1). */
export function checkLinks(
  deps: McpDeps,
  links: readonly { person: string; level: string; expires_in?: number | undefined }[],
): LinkInput[] {
  if (links.length > PUBLISH_LINKS_MAX)
    denied("invalid", { field: "links", reason: `at most ${PUBLISH_LINKS_MAX} links; link_create makes more` });
  return links.map((l, i) => {
    const person = checkPerson(l.person, `links[${i}].person`);
    const level = checkLevel(l.level);
    if (!level.ok) denied("invalid", { field: `links[${i}].level`, reason: SHARING_REASON[level.why] });
    expiresAt(deps, l.expires_in, `links[${i}].expires_in`);
    return { person, level: level.value, expiresIn: l.expires_in };
  });
}

/** domain/sharing.ts expiresAtOf at this edge: a refusal names the field and words its `why`. */
function expiresAt(deps: McpDeps, seconds: number | undefined, field: string): number | null {
  const at = expiresAtOf(seconds, deps.now());
  if (!at.ok) denied("invalid", { field, reason: SHARING_REASON[at.why] });
  return at.value;
}

/** Why a member tool was refused, beyond the error code's hint. */
function memberDetails(error: string, forbidden: string): Structured {
  if (error === "invalid") return { field: "email" };
  if (error === "forbidden") return { reason: forbidden };
  if (error === "too_large") return { reason: `at most ${MEMBERS_MAX} members` };
  return {};
}

function memberList(members: MemberRow[]): Structured[] {
  return members.map((m) => ({ email: m.email, role: m.role }));
}

/**
 * Makes kartka_publish's links after the commit, in parallel (7.1). Nothing here throws: the artifact is
 * published, so a failed link is reported in its entry with the next step, never as a failed publish that the
 * agent would retry.
 */
export async function makeLinks(
  deps: McpDeps,
  id: ArtifactId,
  caller: MemberCaller,
  links: readonly LinkInput[],
): Promise<Structured[]> {
  const next = "the page is published; make this link with link_create";
  return Promise.all(
    links.map(async (l): Promise<Structured> => {
      try {
        // expires_in counts from the link, as in link_create, not from the start of a long publish.
        const input = { person: l.person, level: l.level, expiresAt: expiresAt(deps, l.expiresIn, "expires_in") };
        const res = await deps.artifact(id).createLink(caller, input);
        if (!res.ok) return { person: l.person, error: res.error, reason: next };
        const made: Structured = {
          person: l.person,
          link_id: res.link.id,
          url: await linkUrl(deps.keys.link, id, res.link.id),
        };
        if (res.link.expiresAt !== null) made["expires_at"] = iso(res.link.expiresAt);
        return made;
      } catch (e) {
        logFailure("kartka_publish: a link failed", e);
        return { person: l.person, error: "internal", reason: next };
      }
    }),
  );
}

const linkCreate = tool({
  name: "link_create",
  title: "Create personal link",
  description: "Create a share link for one person; give them the returned url.",
  input: z.object({
    ref,
    person: z.string().describe(`Who it is for (1-${PERSON_MAX} chars); the page sees it as kartka.me().person.`),
    level: z.enum(["view", "data"]).describe("view reads; data also writes data and uploads files."),
    expires_in: z.number().int().optional().describe("Seconds; omit for no expiry."),
  }),
  annotations: WRITE,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    const person = checkPerson(args.person, "person");
    const at = expiresAt(deps, args.expires_in, "expires_in");
    const res = await deps.artifact(id).createLink(caller, { person, level: args.level, expiresAt: at });
    if (!res.ok) denied(res.error, res.error === "too_large" ? { reason: LINK_CAP_NEXT } : {});
    // About the new link (7.1): no id; created_at is now.
    const l = res.link;
    const body: Structured = {
      link_id: l.id,
      person: l.person,
      level: l.level,
      url: await linkUrl(deps.keys.link, id, l.id),
    };
    if (l.expiresAt !== null) body["expires_at"] = iso(l.expiresAt);
    return ok(body);
  },
});

const linkList = tool({
  name: "link_list",
  title: "List links",
  description: "Every share link of an artifact, oldest first, with the url of each active one; also the members.",
  input: z.object({ ref, cursor }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    const from = keyCursor(args.cursor, CURSOR_KIND.links);
    const res = await deps.artifact(id).listLinks(caller);
    if (!res.ok) denied(res.error);
    // Members (at most MEMBERS_MAX) only on the first page, inside its budget.
    const head: Structured = from === null ? { id, members: memberList(res.members) } : { id };
    // DO order: created_at, then id.
    const order = { kind: CURSOR_KIND.links, key: (l: (typeof res.links)[number]) => ({ t: l.createdAt, i: l.id }) };
    const now = deps.now();
    return ok(await keysetPage(head, "links", res.links, from, order, (l) => linkBody(deps.keys.link, id, l, now)));
  },
});

const linkRevoke = tool({
  name: "link_revoke",
  title: "Revoke link",
  description: "Revoke a share link: it stops working at once and open pages close.",
  input: z.object({ ref, link_id: z.string() }),
  annotations: DESTRUCTIVE,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    if (!isLinkId(args.link_id)) denied("invalid", { field: "link_id", reason: LINK_ID_NEXT });
    const res = await deps.artifact(id).revokeLink(caller, args.link_id);
    // The DO answers not_found for an unknown link and for an artifact the caller cannot reach.
    if (!res.ok)
      denied(res.error, res.error === "not_found" ? { reason: `no such link or artifact; ${LINK_ID_NEXT}` } : {});
    return ok({ id, link_id: res.link.id, person: res.link.person, revoked_at: iso(res.link.revokedAt) });
  },
});

const linkLog = tool({
  name: "link_log",
  title: "Link opens",
  description:
    "Who opened the artifact: one row per person with opens, first, last, via and countries; events: true lists each " +
    "open, newest first. Kept about 3 months.",
  input: z.object({
    ref,
    link_id: z.string().optional(),
    since: z.union([z.string(), z.number()]).optional().describe("ISO time or epoch ms."),
    events: z.boolean().optional(),
    limit: z.number().int().optional().describe(`With events: per page, 1-${OPENS_LIMIT_MAX}.`),
    cursor,
  }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    if (args.link_id !== undefined && !isLinkId(args.link_id))
      denied("invalid", { field: "link_id", reason: LINK_ID_NEXT });
    const since = parseSince(args.since);
    const scope = {
      ...(args.link_id !== undefined ? { id: args.link_id } : {}),
      ...(since !== undefined ? { since } : {}),
    };
    /**
     * The log is outside the DO. The owner check and the query start together; the answer waits for the check
     * first, so a refusal wins and the query's own result or error is dropped (7.1).
     */
    const owned = async <T>(query: Promise<T>): Promise<T> => {
      query.catch(() => undefined);
      const access = await deps.artifact(id).resolveAccess(caller);
      if (!access.ok) denied(access.error);
      if (access.level !== "owner") denied("forbidden");
      return query;
    };
    if (args.events !== true) {
      for (const field of ["limit", "cursor"] as const) {
        if (args[field] !== undefined)
          denied("invalid", { field, reason: "limit and cursor page the raw events: add events: true" });
      }
      const groups = await owned(deps.opens.summary(id, scope));
      const { out, more } = await pack(summarize(groups), listBudget({ id, people: [], cut: true }, 0), (p) => ({
        person: p.person,
        ...(p.subject === "link" ? { link_id: p.id } : { member: true }),
        opens: p.opens,
        first: iso(p.first),
        last: iso(p.last),
        via: p.via,
        ...(p.countries.length > 0 ? { countries: p.countries } : {}),
        ...(p.from !== undefined ? { from: p.from } : {}),
      }));
      const body: Structured = { id, people: out };
      if (more || groups.length >= OPENS_GROUPS_MAX) body["cut"] = true;
      return ok(body);
    }
    const size = args.limit ?? OPENS_LIMIT_DEFAULT;
    if (size < 1 || size > OPENS_LIMIT_MAX) denied("invalid", { field: "limit", reason: `1 to ${OPENS_LIMIT_MAX}` });
    const { before, skip } = args.cursor === undefined ? { before: undefined, skip: 0 } : opensCursor(args.cursor);
    // One row past the page tells whether more follow.
    const events = await owned(
      deps.opens.list(id, {
        limit: size + 1,
        ...scope,
        ...(before !== undefined ? { before } : {}),
        ...(skip > 0 ? { offset: skip } : {}),
      }),
    );
    const page = events.slice(0, size);
    const { out, more } = await pack(page, listBudget({ id, events: [] }, KEY_CURSOR_MAX), (e) => ({
      at: iso(e.at),
      person: e.person,
      via: e.via,
      // A member id is internal.
      ...(e.subject === "link" ? { link_id: e.id } : { member: true }),
      ...(e.country !== null ? { country: e.country } : {}),
      // A follow (4.11 item 10): the card it came through; `link_id` is then a link of that card.
      ...(e.from !== undefined ? { from: e.from } : {}),
    }));
    const body: Structured = { id, events: out };
    const last = page[out.length - 1];
    if ((more || events.length > size) && last !== undefined) {
      // Next page: older than the end of the last event's second, skipping the events of that second
      // already returned (on this page, and on earlier pages that ended in the same second).
      const second = Math.floor(last.at / 1000);
      const b = (second + 1) * 1000;
      let o = page.slice(0, out.length).filter((e) => Math.floor(e.at / 1000) === second).length;
      if (before === b) o += skip;
      body["cursor"] = encodeCursor({ k: CURSOR_KIND.opens, b, o });
    }
    return ok(body);
  },
});

const member = tool({
  name: "member",
  title: "Add or remove editor",
  description:
    "Author only: add an editor (another kartka owner, by email); remove: true removes one. " +
    "An editor passes their own email with remove: true to leave.",
  input: z.object({ ref, email: z.string().max(254), remove: z.boolean().optional() }),
  annotations: DESTRUCTIVE_IDEMPOTENT,
  meta: MODEL_ONLY,
  async call(args, { deps, me }) {
    const { id, caller } = ownerAs(args.ref, me);
    const email = normalizeEmail(args.email);
    if (args.remove === true) {
      const res = await deps.artifact(id).removeMember(caller, email);
      const rule = "the author removes editors, an editor only themselves; never the author";
      if (!res.ok) denied(res.error, memberDetails(res.error, rule));
      const body: Structured = { id, email, removed: res.removed };
      if (res.left) body["left"] = true;
      if (res.members !== undefined) body["members"] = memberList(res.members);
      return ok(body);
    }
    const res = await deps.artifact(id).addMember(caller, email);
    if (!res.ok) denied(res.error, memberDetails(res.error, "author only"));
    return ok({ id, email, added: res.added, members: memberList(res.members) });
  },
});

/** In tools/list order. */
export const SHARING_TOOLS: readonly Tool[] = [linkCreate, linkList, linkRevoke, linkLog, member];
