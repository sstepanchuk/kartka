// The background Space chain (decision 81, ARCHITECTURE 7.1): each member's Space row follows the card's.

import type { ArtifactId } from "@kartka/proto/ids";
import type { ArtifactMeta, MemberRole, MemberRow } from "../../contracts/artifact-rpc.ts";
import type { SpaceEntry } from "../../contracts/space-rpc.ts";
import { spaceStub, type SpaceStub } from "../../contracts/stubs.ts";
import type { Host } from "./card.ts";

export function spaceEntry(meta: ArtifactMeta, role: MemberRole): SpaceEntry {
  return { id: meta.id, title: meta.title, role, updatedAt: meta.updatedAt, trashedAt: meta.trashedAt };
}

/**
 * Runs Space calls in the background, one batch after another. A caller queues in the same synchronous run as the
 * SQL write it follows, with the rows it read there, so an older upsert never lands after a newer one or after a
 * remove. The answer does not wait; `ctx.waitUntil` keeps the DO up until the chain settles. A batch with a failed
 * call runs once more (every Space call can be repeated); failures after that are logged, never thrown: the artifact
 * change is already committed, and the next publish, trash or restore rewrites the rows. Tests await `chain`.
 */
export class SpaceSync {
  chain: Promise<void> = Promise.resolve();
  readonly #host: Host;

  constructor(host: Host) {
    this.#host = host;
  }

  /** The Space of `email`, from the bindings of the moment the call runs. */
  of(email: string): SpaceStub {
    return spaceStub(this.#host.env.SPACE, email);
  }

  sync(id: ArtifactId, calls: () => Promise<unknown>[]): void {
    // The chain never rejects, so one failure does not stop the calls queued after it.
    const failed = async (): Promise<unknown[]> =>
      (await Promise.allSettled(calls())).flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    const run = async (): Promise<void> => {
      try {
        // One retry, still in order: the next batch waits for it.
        const errors = (await failed()).length > 0 ? await failed() : [];
        for (const e of errors) console.error("space sync failed", id, String(e));
      } catch (e) {
        console.error("space sync failed", id, String(e));
      }
    };
    this.chain = this.chain.then(run);
    this.#host.ctx.waitUntil(this.chain);
  }

  /** Upserts each member's Space row. */
  upsert(meta: ArtifactMeta, members: MemberRow[]): void {
    this.sync(meta.id, () => members.map((m) => this.of(m.email).upsert(spaceEntry(meta, m.role))));
  }
}
