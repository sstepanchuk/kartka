// The page's upload (client/upload.ts): an HTTP failure to the page's error code.
import { describe, expect, it } from "vitest";
import { uploadErrorCode } from "../../src/client/upload.ts";

describe("client/upload.ts", () => {
  it("uploadErrorCode", () => {
    expect(uploadErrorCode(410, { error: "expired" })).toBe("expired");
    expect(uploadErrorCode(403, null)).toBe("forbidden");
    expect(uploadErrorCode(411, null)).toBe("invalid");
    expect(uploadErrorCode(415, { error: "invalid", reason: "HEIC" })).toBe("invalid");
    expect(uploadErrorCode(415, null)).toBe("invalid");
    expect(uploadErrorCode(500, null)).toBe("offline");
    // The card that what the person holds no longer reaches (decision 119): this link no longer works.
    expect(uploadErrorCode(404, { error: "not_found" })).toBe("revoked");
    expect(uploadErrorCode(404, null)).toBe("revoked");
    expect(uploadErrorCode(410, { error: "trashed" })).toBe("revoked");
    expect(uploadErrorCode(401, null)).toBe("revoked");
  });
});
