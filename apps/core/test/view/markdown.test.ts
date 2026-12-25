// The markdown primitives of the text view (view/markdown.ts; ARCHITECTURE 9.10 steps 4 and 5).
import { describe, expect, it } from "vitest";
import { fieldName, mdValue, oneLine } from "../../src/view/markdown.ts";

describe("mdValue, oneLine, fieldName", () => {
  it("backslash before \\ ` | < > [ ]", () => {
    expect(mdValue("a\\b`c|d<e>f[g]h")).toBe("a\\\\b\\`c\\|d\\<e\\>f\\[g\\]h");
  });

  it("a block marker at the start: # > + = ~ * - and a list number with . or )", () => {
    expect(["# x", "> q", "+ a", "===", "~~~", "* a", "- a", "-5 €"].map((s) => mdValue(s))).toEqual([
      "\\# x",
      "\\> q",
      "\\+ a",
      "\\===",
      "\\~~~",
      "\\* a",
      "\\- a",
      "\\-5 €",
    ]);
    expect(mdValue("1. a")).toBe("1\\. a");
    expect(mdValue("12) a")).toBe("12\\) a");
    expect(mdValue("2026.")).toBe("2026\\.");
    expect(mdValue("1.20 €")).toBe("1.20 €");
    expect(mdValue("a # b - c")).toBe("a # b - c");
  });

  it("removes C0, C1, zero-width and bidi controls; keeps the zero-width joiner; a tab is a space", () => {
    expect(mdValue("a\u0000b\u0007c\u0085d\u200be\u200d\u200cf\u202eg\u2066h\ufeffi\u007fj\tk")).toBe(
      "abcde\u200dfghij k",
    );
    expect(mdValue("\u200b# hidden")).toBe("\\# hidden");
  });

  it("each line break becomes ⏎", () => {
    expect(mdValue("a\r\nb\nc\rd\u2028e\u2029f")).toBe("a ⏎ b ⏎ c ⏎ d ⏎ e ⏎ f");
  });

  it("cuts at 300 with … (+N chars), never inside a surrogate pair", () => {
    expect(mdValue("x".repeat(305))).toBe(`${"x".repeat(300)}… (+5 chars)`);
    expect(mdValue(`${"x".repeat(299)}😀y`)).toBe(`${"x".repeat(299)}… (+3 chars)`);
    expect(mdValue("abc\ndef", 4)).toBe("abc… (+4 chars)");
    expect(mdValue("abcdef", 3)).toBe("abc… (+3 chars)");
  });

  it("numbers and booleans as String, null and missing empty, objects and arrays as compact JSON", () => {
    expect([5, -5, 1.5, true, null, undefined].map((v) => mdValue(v))).toEqual(["5", "-5", "1.5", "true", "", ""]);
    expect(mdValue({ a: [1, "x|y"], b: null })).toBe('{"a":\\[1,"x\\|y"\\],"b":null}');
  });

  it("oneLine: controls out, whitespace collapsed, cut with …, escaped", () => {
    expect(oneLine("  A\n\tB \u200b C  ", 200)).toBe("A B C");
    expect(oneLine("x".repeat(250), 200)).toBe(`${"x".repeat(200)}…`);
    expect(oneLine("# [draft] | <b>", 200)).toBe("\\# \\[draft\\] \\| \\<b\\>");
  });

  it("fieldName: mdValue with a cap of 64", () => {
    expect(fieldName("a|b\nc")).toBe("a\\|b ⏎ c");
    expect(fieldName("n".repeat(70))).toBe(`${"n".repeat(64)}… (+6 chars)`);
  });
});
