// The browser's fault tables (U3, client/faults.ts): each is a Record over its wire union, so a missing row
// fails the typecheck (the @ts-expect-error lines below fail if it does not); and each table answers what the code
// it replaces answers.
import type { ByeReason } from "@kartka/proto/ws";
import { describe, expect, it } from "vitest";
import {
  CARD_ENDS,
  END_CODE,
  FINAL_LINE,
  finalLineKey,
  linksNotice,
  type CardEnd,
  type LinksFault,
  type PanelNotice,
  type ViewerFinal,
} from "../../src/client/faults.ts";
import type { LinksError } from "../../src/share/links.ts";
import { LINES } from "../../src/shell/strings.ts";
import { Rng } from "../../../core/test/oracle/gen.ts";

// The viewer's old sides, frozen here as they were before the fault tables replaced them (refactor 39a2dad):
// viewer/app.ts finalLine and viewer/session.ts FINAL_CODES.
const FINAL_CODES: readonly string[] = ["not_found", "revoked", "expired", "trashed", "forbidden", "invalid"];
function finalLine(code: string): string {
  switch (code) {
    case "not_found":
      return LINES.notFound;
    case "revoked":
      return LINES.revoked;
    case "expired":
      return LINES.expired;
    case "trashed":
      return LINES.deleted;
    case "forbidden":
      return LINES.forbidden;
    default:
      return LINES.cannotOpen;
  }
}

describe("client/faults.ts", () => {
  it("is keyed by the wire unions: a row missing fails the typecheck", () => {
    // @ts-expect-error no row for "invalid"
    const end: { readonly [E in CardEnd]: string } = { revoked: "", expired: "", deleted: "", closed: "" };
    // @ts-expect-error no row for "trashed"
    const final: { readonly [C in ViewerFinal]: string } = {
      not_found: "",
      revoked: "",
      expired: "",
      forbidden: "",
      invalid: "",
    };
    // Every `bye` reason is an end; every links refusal is a fault of the table; LINES words every end.
    const bye: CardEnd = "deleted" satisfies ByeReason;
    const fault: LinksFault = "cap" satisfies LinksError["error"];
    const words: Record<CardEnd, string> = LINES;
    expect([end, final, bye, fault, Object.keys(words).length > 0]).toBeTruthy();
    expect(Object.keys(END_CODE).sort()).toEqual([...CARD_ENDS].sort());
  });

  it("END_CODE: a page learns revoked or expired only (decision 119)", () => {
    expect(END_CODE).toEqual({
      revoked: "revoked",
      expired: "expired",
      deleted: "revoked",
      closed: "revoked",
      invalid: "revoked",
    });
  });

  it("FINAL_LINE answers as the viewer's old finalLine, and its keys are the old final codes", () => {
    expect(Object.keys(FINAL_LINE).sort()).toEqual([...FINAL_CODES].sort());
    const r = Rng.for("faults-final");
    const codes = [
      ...FINAL_CODES,
      "unreadable",
      "",
      "toString",
      "__proto__",
      "constructor",
      ...Array.from({ length: 200 }, () => r.chars("abcdefghijklmnopqrstuvwxyz_", r.range(0, 12))),
    ];
    for (const code of codes) expect(LINES[finalLineKey(code)], code).toBe(finalLine(code));
  });

  it("linksNotice: a refusal of a field is the panel's unavailable notice, the rest their own", () => {
    const faults: readonly LinksFault[] = ["session", "offline", "rate", "cap", "invalid", "unavailable"];
    for (const f of faults) expect(linksNotice(f)).toBe(f === "invalid" ? "unavailable" : f);
    // A fault that is no notice must be mapped: the return type says so.
    // @ts-expect-error "busy" is no PanelNotice
    const unmapped: (f: LinksFault | "busy") => PanelNotice = (f) => (f === "invalid" ? "unavailable" : f);
    expect(unmapped).toBeTypeOf("function");
  });
});
