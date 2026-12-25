// domain/policy.ts (U1; decision 119): the surface policies and disclose(), as a literal table and against the access
// matrix that P0.7 recorded through the Artifact DO (test/oracle/golden/access-matrix.json): on a person's route,
// every refusal of a caller that disclose() keeps quiet is `not_found` (a socket: `bye: revoked`), and every refusal
// of one it tells is the reason that MCP hears too.
import type { LinkId, MemberId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import type { Caller, Grant, Proof } from "../../src/domain/caller.ts";
import type { Subject } from "../../src/contracts/artifact-rpc.ts";
import {
  AGENT_TOOL,
  disclose,
  MEMBER_ADMIN,
  MEMBER_ONLY,
  MEMBER_ONLY_TRASHED,
  isAccessRefusal,
  memberOf,
  PERSON_ROUTE,
  quietly,
  quietRows,
  refusalOf,
} from "../../src/domain/policy.ts";
import matrix from "../oracle/golden/access-matrix.json";

const LINK: Grant = { kind: "link", linkId: "Ab3_x-Z9" as LinkId };
const MEMBER: Grant = { kind: "member", mid: "Mm1_x-Z9" as MemberId };

/** The caller kinds of the matrix (test/oracle/access-matrix.test.ts KINDS) as Callers. */
const KIND: Record<string, Caller> = {
  "link-view": { proof: "link", grant: LINK },
  "link-data": { proof: "link", grant: LINK },
  "owner-author": { proof: "owner", grant: MEMBER },
  "owner-editor": { proof: "owner", grant: MEMBER },
  "member-author": { proof: "access", grant: null },
  "member-editor": { proof: "access", grant: null },
  "view-link": { proof: "view", grant: LINK },
  "view-member-author": { proof: "view", grant: MEMBER },
  "view-member-editor": { proof: "view", grant: MEMBER },
  "follow-link": { proof: "follow", grant: LINK },
  "follow-member-in": { proof: "follow", grant: MEMBER },
  "follow-member-out": { proof: "follow", grant: MEMBER },
};

/** The surfaces of the matrix that run on PERSON_ROUTE with no check of their own before access. */
const PERSON_SURFACES = ["canUpload", "recordFile", "forgetFile"] as const;
const ACCESS_ERRORS = new Set(["err:not_found", "err:revoked", "err:expired", "err:trashed"]);

describe("the surface policies", () => {
  it("the five policies, literally", () => {
    const every = ["link", "owner", "view", "access", "follow"];
    const direct = ["link", "owner", "view", "access"];
    expect(PERSON_ROUTE).toEqual({ proofs: every, acts: every, trashedMembers: false, quiet: true });
    expect(AGENT_TOOL).toEqual({ proofs: direct, acts: direct, trashedMembers: false, quiet: false });
    expect(MEMBER_ADMIN).toEqual({ proofs: direct, acts: direct, trashedMembers: true, quiet: false });
    expect(MEMBER_ONLY).toEqual({ proofs: direct, acts: ["access"], trashedMembers: false, quiet: false });
    expect(MEMBER_ONLY_TRASHED).toEqual({ proofs: direct, acts: ["access"], trashedMembers: true, quiet: false });
  });

  it("decision 119's one rule: every access refusal is one answer for a quiet caller, any other refusal is itself", () => {
    expect(quietRows("x")).toEqual({ not_found: "x", revoked: "x", expired: "x", trashed: "x" });
    for (const e of ["not_found", "revoked", "expired", "trashed"]) expect(quietly(e), e).toBe("not_found");
    for (const e of ["not_found", "revoked", "expired", "trashed"]) expect(isAccessRefusal(e), e).toBe(true);
    for (const e of ["forbidden", "invalid", "rate_limited", "unavailable", "toString", "constructor", ""]) {
      expect([quietly(e), isAccessRefusal(e)], e).toEqual([e, false]);
    }
  });

  it("refusalOf: the level first (forbidden), then a proof the surface does not let act (not_found)", () => {
    expect(refusalOf("data", "link", "owner", MEMBER_ONLY)).toBe("forbidden");
    expect(refusalOf("owner", "owner", "owner", MEMBER_ONLY)).toBe("not_found");
    expect(refusalOf("owner", "view", "owner", MEMBER_ONLY)).toBe("not_found");
    expect(refusalOf("owner", "access", "owner", MEMBER_ONLY)).toBeNull();
    expect(refusalOf("owner", "owner", "owner", AGENT_TOOL)).toBeNull();
    expect(refusalOf("view", "link", "data", PERSON_ROUTE)).toBe("forbidden");
    expect(refusalOf("data", "follow", "data", PERSON_ROUTE)).toBeNull();
  });

  it("memberOf: the one member-only guard; with a role, that role only", () => {
    const author: Subject = {
      kind: "member",
      mid: "Mm1_x-Z9" as MemberId,
      email: "a@example.com",
      role: "author",
      person: "a",
      level: "owner",
    };
    const editor: Subject = { ...author, role: "editor" };
    const link: Subject = { kind: "link", linkId: "Ab3_x-Z9" as LinkId, person: "P", level: "data" };
    expect([memberOf(author), memberOf(editor), memberOf(link)]).toEqual([author, editor, null]);
    expect([memberOf(author, "author"), memberOf(editor, "author")]).toEqual([author, null]);
  });

  it("disclose: on a person's route, a link grant and a follow are quiet; every other surface tells", () => {
    const grants: (Grant | null)[] = [LINK, MEMBER, null];
    const proofs: Proof[] = ["link", "owner", "view", "access", "follow"];
    const told = (policy: typeof PERSON_ROUTE) =>
      proofs.flatMap((proof) =>
        grants.filter((g) => disclose({ proof, grant: g }, policy)).map((g) => `${proof}/${g?.kind ?? "none"}`),
      );
    expect(told(PERSON_ROUTE)).toEqual([
      "link/member",
      "link/none",
      "owner/member",
      "owner/none",
      "view/member",
      "view/none",
      "access/member",
      "access/none",
    ]);
    for (const p of [AGENT_TOOL, MEMBER_ADMIN]) expect(told(p)).toHaveLength(proofs.length * grants.length);
  });

  it("keeps every cell of the access matrix (P0.7)", () => {
    // A cell that a kind cannot reach holds its reason (a string) instead.
    const cells = Object.entries(matrix as unknown as Record<string, Record<string, string> | string>).filter(
      (e): e is [string, Record<string, string>] => typeof e[1] === "object",
    );
    let quiet = 0;
    let told = 0;
    for (const [name, cell] of cells) {
      const kind = name.split(" ")[0] as string;
      const c = KIND[kind];
      expect(c, kind).toBeDefined();
      const tells = disclose(c as Caller, PERSON_ROUTE);
      const socket = cell["socket"] as string;
      if (!socket.startsWith("welcome")) {
        if (tells) told++;
        else expect(socket, `${name} socket`).toBe("bye:revoked close:4000");
      }
      for (const surface of PERSON_SURFACES) {
        const got = cell[surface] as string;
        if (!ACCESS_ERRORS.has(got)) continue;
        if (!tells) {
          quiet++;
          expect(got, `${name} ${surface}`).toBe("err:not_found");
        } else if (c?.proof !== "access") {
          // A token's reason, as AGENT_TOOL tells it (resolveAccess).
          expect(got, `${name} ${surface}`).toBe(cell["resolveAccess"]);
        }
      }
    }
    // Both branches ran: the matrix has quiet refusals and told ones.
    expect(quiet).toBeGreaterThan(50);
    expect(told).toBeGreaterThan(10);
  });
});
