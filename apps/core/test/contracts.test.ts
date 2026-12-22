import type { ArtifactId, FileId } from "@kartka/proto/ids";
import { parseWriteId } from "@kartka/proto/guards";
import { isRevision, newRevision, revisionVersion } from "@kartka/proto/ids";
import { newWriteClient, WRITE_ID_MAX, WRITE_ID_RE } from "@kartka/proto/ws";
import { describe, expect, it } from "vitest";
import {
  ASSET_PATH_MAX,
  ASSET_PATH_RE,
  DEFAULT_ASSET_TYPE,
  MCP_WRITE_CLIENT_MIN,
  artifactPrefixes,
  artifactStub,
  assetContentType,
  assetKey,
  assetPrefix,
  fileKey,
  parseMcpWriteId,
  spaceStub,
  spaceStubById,
  stagedKey,
  formatUploadToken,
  isUploadId,
  newUploadSecret,
  parseUploadToken,
  uploadKeyOf,
  STAGED_PREFIX,
  UPLOAD_DECLARE_MAX,
  UPLOAD_KEEP_MS,
  UPLOAD_TOKEN_TTL_MS,
  type NamespaceLike,
  type SpaceNamespaceLike,
  type UploadId,
} from "../src/contracts.ts";

const A = "abc123def456" as ArtifactId;

describe("revisions (proto ids)", () => {
  it("newRevision makes v<version>-<nonce> and revisionVersion reads it back", () => {
    const r = newRevision(4);
    expect(r).toMatch(/^v4-[a-z0-9]{8}$/);
    expect(isRevision(r)).toBe(true);
    expect(revisionVersion(r)).toBe(4);
    expect(newRevision(4)).not.toBe(r);
    expect(revisionVersion(newRevision(999_999_999))).toBe(999_999_999);
  });

  it("rejects bad versions and shapes", () => {
    for (const v of [0, -1, 1.5, 1_000_000_000, Number.NaN]) expect(() => newRevision(v)).toThrow();
    for (const s of ["v0-abcdefgh", "v01-abcdefgh", "4-abcdefgh", "v4-ABCDEFGH", "v4-abcdefg", "v4", "", 4]) {
      expect(isRevision(s), String(s)).toBe(false);
    }
  });
});

describe("R2 keys", () => {
  it("builds the agreed keys", () => {
    const rev = newRevision(2);
    expect(assetPrefix(A, rev)).toBe(`a/${A}/${rev}/`);
    expect(assetKey(A, rev, "img/x.png")).toBe(`a/${A}/${rev}/img/x.png`);
    expect(fileKey(A, "0123456789abcdef" as FileId)).toBe(`f/${A}/0123456789abcdef`);
    expect(artifactPrefixes(A)).toEqual([`a/${A}/`, `f/${A}/`]);
  });
});

describe("asset paths and types", () => {
  it("accepts ordinary relative paths", () => {
    for (const p of ["index.html", "img/a-b_c.png", "a/b/c.d.js", ".well-known/x", "x..y", "a/.hidden"]) {
      expect(ASSET_PATH_RE.test(p), p).toBe(true);
    }
  });

  it("rejects traversal, absolute, empty segments, reserved and odd characters", () => {
    for (const p of ["", "/index.html", "a//b", "a/", "../x", "a/../b", "./x", "a/./b", ".", "..", "_f/x", "_rt.js",
      "a b.html", "a\\b", "a?b", "%2e%2e/x", "é.html"]) {
      expect(ASSET_PATH_RE.test(p), p).toBe(false);
    }
    expect(ASSET_PATH_MAX).toBe(256);
  });

  it("decides types by extension, case-insensitive, defaulting to octet-stream", () => {
    expect(assetContentType("index.html")).toBe("text/html; charset=utf-8");
    expect(assetContentType("A/B.PNG")).toBe("image/png");
    expect(assetContentType("x.svg")).toBe("image/svg+xml");
    expect(assetContentType("Makefile")).toBe(DEFAULT_ASSET_TYPE);
    expect(assetContentType("dir.v2/README")).toBe(DEFAULT_ASSET_TYPE);
    expect(assetContentType("x.exe")).toBe(DEFAULT_ASSET_TYPE);
  });
});

describe("socket write ids (proto ws.ts grammar)", () => {
  it("accept exactly what the shell sends, <tab id>.<rid>, up to WRITE_ID_MAX characters", () => {
    // The shell's tab client, as the shell makes it.
    const tab = newWriteClient();
    expect(tab).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(parseWriteId(`${tab}.1`)).toEqual({ client: tab, n: 1 });
    expect(parseWriteId(`${tab}.${Number.MAX_SAFE_INTEGER}`)).toEqual({ client: tab, n: Number.MAX_SAFE_INTEGER });
    const max = `${"c".repeat(WRITE_ID_MAX - 2)}.1`;
    expect(parseWriteId(max)).not.toBeNull();
    for (const bad of [`c${max}`, `${tab}.01`, `${tab}.-1`, `${tab}.1.2`, `${tab}=.1`, `${tab}.9007199254740992`, `.1`, `${tab}.`]) {
      expect(parseWriteId(bad), bad).toBeNull();
    }
    // The length bound is separate from the pattern.
    expect(WRITE_ID_RE.test(`c${max}`)).toBe(true);
  });
});

describe("MCP write ids", () => {
  it("use the wid grammar with a client of at least MCP_WRITE_CLIENT_MIN characters", () => {
    expect(parseMcpWriteId("run-0001.1")).toEqual({ client: "run-0001", n: 1 });
    expect(parseMcpWriteId(`${"c".repeat(MCP_WRITE_CLIENT_MIN)}.0`)).toEqual({ client: "c".repeat(MCP_WRITE_CLIENT_MIN), n: 0 });
    expect(parseMcpWriteId(`${"c".repeat(62)}.1`)).not.toBeNull();
    for (const bad of [`${"c".repeat(MCP_WRITE_CLIENT_MIN - 1)}.1`, `${"c".repeat(63)}.1`, "run-0001", "run-0001.01", "run:0001.1", "@m:run-0001.1", 7]) {
      expect(parseMcpWriteId(bad), String(bad)).toBeNull();
    }
  });
});

describe("typed stubs", () => {
  function fakeNamespace(): { ns: NamespaceLike; names: string[] } {
    const names: string[] = [];
    const ns: NamespaceLike = {
      idFromName(name) {
        names.push(name);
        return { toString: () => name, equals: () => false, name } as DurableObjectId;
      },
      get: (id) => ({ id }),
    };
    return { ns, names };
  }

  it("names the Artifact DO by artifact id", () => {
    const { ns, names } = fakeNamespace();
    artifactStub(ns, A);
    expect(names).toEqual([A]);
  });

  it("names the Space DO by lowercase, trimmed email", () => {
    const { ns, names } = fakeNamespace();
    spaceStub(ns, "  Alice@Example.COM ");
    expect(names).toEqual(["alice@example.com"]);
  });
});

describe("upload tokens (4.8)", () => {
  const SPACE = "0123456789abcdef".repeat(4);
  const ZERO = "A".repeat(43); // 32 zero bytes

  it("format and parse <space id>.<secret>; anything else is null", () => {
    expect(formatUploadToken(SPACE, ZERO)).toBe(`${SPACE}.${ZERO}`);
    expect(parseUploadToken(`${SPACE}.${ZERO}`)).toEqual({ spaceId: SPACE, secret: ZERO });
    for (const bad of [
      "",
      SPACE,
      `${SPACE}.`,
      `.${ZERO}`,
      `${SPACE}.${ZERO}.x`,
      `${SPACE.toUpperCase()}.${ZERO}`,
      `${SPACE.slice(1)}.${ZERO}`,
      `${SPACE}0.${ZERO}`,
      `${SPACE}.${ZERO.slice(1)}`,
      `${SPACE}.${ZERO}A`,
      `${SPACE}.${"A".repeat(42)}+`,
      `${SPACE}.${"A".repeat(42)}=`,
    ]) {
      expect(parseUploadToken(bad), bad).toBeNull();
    }
  });

  it("uploadKeyOf: a known secret gives a known id and hash; only canonical 32-byte secrets", async () => {
    // sha256 of 32 zero bytes.
    const hash = "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925";
    expect(await uploadKeyOf(ZERO)).toEqual({ id: "Zmh6rfhivXdsj8GLjp-OIA", tokenHash: hash });
    // The id is base64url of the hash's first 16 bytes.
    const first16 = Uint8Array.from(hash.slice(0, 32).match(/../g) ?? [], (h) => parseInt(h, 16));
    expect(btoa(String.fromCharCode(...first16)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")).toBe("Zmh6rfhivXdsj8GLjp-OIA");
    // The last character carries 2 unused bits: "B" spells the same bytes as "A" and is refused.
    expect(await uploadKeyOf(`${"A".repeat(42)}B`)).toBeNull();
    for (const bad of ["A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`, ""]) expect(await uploadKeyOf(bad), bad).toBeNull();
    const fresh = newUploadSecret();
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const key = await uploadKeyOf(fresh);
    expect(key?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(isUploadId(key?.id)).toBe(true);
    expect(newUploadSecret()).not.toBe(fresh);
  });

  it("ids, keys and limits", () => {
    expect(isUploadId("Zmh6rfhivXdsj8GLjp-OIA")).toBe(true);
    for (const bad of ["Zmh6rfhivXdsj8GLjp-OI", "Zmh6rfhivXdsj8GLjp-OIAA", "Zmh6rfhivXdsj8GLjp+OIA", 7, null]) expect(isUploadId(bad)).toBe(false);
    expect(stagedKey(SPACE, "Zmh6rfhivXdsj8GLjp-OIA" as UploadId)).toBe(`up/${SPACE}/Zmh6rfhivXdsj8GLjp-OIA`);
    expect(STAGED_PREFIX).toBe("up/");
    expect(UPLOAD_DECLARE_MAX).toBe(20);
    expect(UPLOAD_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
    expect(UPLOAD_KEEP_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("spaceStubById: the DO for an id of the namespace; null when idFromString throws", () => {
    const ns: SpaceNamespaceLike = {
      idFromName: () => {
        throw new Error("unused");
      },
      idFromString(id) {
        if (id !== SPACE) throw new TypeError("Invalid Durable Object ID");
        return { toString: () => id, equals: () => false } as DurableObjectId;
      },
      get: (id) => ({ got: id.toString() }),
    };
    expect(spaceStubById(ns, SPACE)).toEqual({ got: SPACE });
    expect(spaceStubById(ns, "f".repeat(64))).toBeNull();
  });
});
