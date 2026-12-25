// The R2 key layout and the agent files' types (contracts/r2-keys.ts; ARCHITECTURE 3.3). The path grammar is proto's
// (packages/proto/test/files.test.ts).
import type { ArtifactId, FileId } from "@kartka/proto/ids";
import { newRevision } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  artifactPrefixes,
  assetContentType,
  assetKey,
  assetPrefix,
  DEFAULT_ASSET_TYPE,
  fileKey,
  STAGED_PREFIX,
  stagedKey,
} from "../../src/contracts/r2-keys.ts";
import { type UploadId } from "../../src/lib/upload-token.ts";

const A = "abc123def456" as ArtifactId;

describe("R2 keys", () => {
  it("builds the agreed keys", () => {
    const rev = newRevision(2);
    expect(assetPrefix(A, rev)).toBe(`a/${A}/${rev}/`);
    expect(assetKey(A, rev, "img/x.png")).toBe(`a/${A}/${rev}/img/x.png`);
    expect(fileKey(A, "0123456789abcdef" as FileId)).toBe(`f/${A}/0123456789abcdef`);
    expect(artifactPrefixes(A)).toEqual([`a/${A}/`, `f/${A}/`]);
  });

  it("the staged key of an upload: up/<space id>/<upload id>", () => {
    const SPACE = "0123456789abcdef".repeat(4);
    expect(stagedKey(SPACE, "Zmh6rfhivXdsj8GLjp-OIA" as UploadId)).toBe(`up/${SPACE}/Zmh6rfhivXdsj8GLjp-OIA`);
    expect(STAGED_PREFIX).toBe("up/");
  });
});

describe("asset types", () => {
  it("decides types by extension, case-insensitive, defaulting to octet-stream", () => {
    expect(assetContentType("index.html")).toBe("text/html; charset=utf-8");
    expect(assetContentType("A/B.PNG")).toBe("image/png");
    expect(assetContentType("x.svg")).toBe("image/svg+xml");
    expect(assetContentType("Makefile")).toBe(DEFAULT_ASSET_TYPE);
    expect(assetContentType("dir.v2/README")).toBe(DEFAULT_ASSET_TYPE);
    expect(assetContentType("x.exe")).toBe(DEFAULT_ASSET_TYPE);
  });
});
