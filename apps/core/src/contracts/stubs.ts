// Typed stubs of the two DOs. Pass `env.ARTIFACT` / `env.SPACE` from either Worker.
// The generated `DurableObjectNamespace<T>` cannot type methods whose results hold recursive JSON (TS5114:
// "Serializable ... infinitely circular"), so every stub is typed here.

import type { ArtifactId } from "@kartka/proto/ids";
import type { ArtifactRPC } from "./artifact-rpc.ts";
import type { SpaceRPC } from "./space-rpc.ts";

/** What both Workers' DO namespaces have in common; keeps this file free of `Env`. */
export type NamespaceLike = { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): unknown };

export type ArtifactStub = ArtifactRPC;
export type SpaceStub = SpaceRPC;

/** The Artifact DO of `id` (DO name = artifact id). Only call with an id that passed `isArtifactId`. */
export function artifactStub(ns: NamespaceLike, id: ArtifactId): ArtifactStub {
  return ns.get(ns.idFromName(id)) as ArtifactStub;
}

/** The Space DO of an owner (DO name = lowercase, trimmed email). */
export function spaceStub(ns: NamespaceLike, email: string): SpaceStub {
  return ns.get(ns.idFromName(email.trim().toLowerCase())) as SpaceStub;
}

/** A namespace that also takes hex ids (the shell's `/up` reaches the Space DO without the email, 4.8). */
export type SpaceNamespaceLike = NamespaceLike & { idFromString(id: string): DurableObjectId };

/** The Space DO of a hex id from an upload token, or null when the id is not of this namespace. */
export function spaceStubById(ns: SpaceNamespaceLike, spaceId: string): SpaceStub | null {
  let id: DurableObjectId;
  try {
    id = ns.idFromString(spaceId);
  } catch {
    return null;
  }
  return ns.get(id) as SpaceStub;
}
