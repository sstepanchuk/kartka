// The typed DO stubs (contracts/stubs.ts): each DO by its name, the Space DO also by its hex id.
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  artifactStub,
  spaceStub,
  spaceStubById,
  type NamespaceLike,
  type SpaceNamespaceLike,
} from "../../src/contracts/stubs.ts";

const A = "abc123def456" as ArtifactId;
const SPACE = "0123456789abcdef".repeat(4);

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
