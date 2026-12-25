// kartka_edit's replacements (publish/edit.ts; ARCHITECTURE 9.3): applyEdits in order, each old exactly once.
import { describe, expect, it } from "vitest";
import type { Ok } from "../../src/contracts/fault.ts";
import { applyEdits } from "../../src/publish/edit.ts";
import type { Refused } from "../../src/publish/refusal.ts";

/** The refusal a call returns; a call that succeeds fails the test. */
async function failure(call: () => Ok | Refused): Promise<Refused> {
  const r = call();
  if (r.ok) throw new Error("expected a refusal");
  return r;
}

describe("applyEdits", () => {
  it("applies in order against the text so far", () => {
    expect(
      applyEdits(
        "a b c",
        [
          { old: "b", new: "x" },
          { old: "x c", new: "y" },
        ],
        "f",
      ),
    ).toEqual({ ok: true, text: "a y" });
  });

  it("names the failing edit", async () => {
    expect((await failure(() => applyEdits("aa", [{ old: "a", new: "b" }], "f"))).details).toMatchObject({
      index: 0,
      occurrences: 2,
    });
    expect(
      (
        await failure(() =>
          applyEdits(
            "ab",
            [
              { old: "a", new: "c" },
              { old: "a", new: "d" },
            ],
            "f",
          ),
        )
      ).error,
    ).toBe("edit_not_found");
    expect((await failure(() => applyEdits("ab", [{ old: "", new: "d" }], "f"))).error).toBe("invalid");
  });
});
