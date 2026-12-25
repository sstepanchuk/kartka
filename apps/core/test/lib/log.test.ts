// The shape of a failure in the logs (lib/log.ts): `<scope>:` then the error's message alone.
import { afterEach, describe, expect, it, vi } from "vitest";
import { logFailure } from "../../src/lib/log.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logFailure", () => {
  it("writes the scope with a colon and the message, never the stack", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    logFailure("publish: link check failed", new TypeError("bad thing"));
    logFailure("space: staged upload delete failed", "a thrown string");
    logFailure("mcp handler", 42);
    expect(spy.mock.calls).toEqual([
      ["publish: link check failed:", "bad thing"],
      ["space: staged upload delete failed:", "a thrown string"],
      ["mcp handler:", "42"],
    ]);
  });
});
