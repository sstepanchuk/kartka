// The people answers (U3's people table; routes/people/answers.ts): total over every code a DO may send, also one
// this Worker does not know (a DO of another release, CODEMAP rule 11): it answers as a refusal, 404, never a throw.
import { describe, expect, it } from "vitest";
import { CODE } from "../../../src/edge/headers.ts";
import { type Outcome, READ_ANSWERS, refusal } from "../../../src/routes/people/answers.ts";

describe("the people answers", () => {
  it("an unknown code answers as not_found, 404, also a name of Object.prototype", async () => {
    for (const code of ["dummy_fault", "constructor", "toString", "__proto__", ""]) {
      const res = await refusal(
        READ_ANSWERS,
        code as Outcome,
        new Request("https://s.test/"),
        { shellPage: () => Promise.reject(new Error("no page")) },
        CODE,
        false,
      );
      expect(res.status, code).toBe(404);
      expect(await res.json(), code).toEqual({ error: "not_found" });
    }
  });
});
