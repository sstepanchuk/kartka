// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/space-sync.ts: the background Space
// chain (decision 81). Fixtures: ./support.ts.
import { newRevision } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { spaceStub } from "../../../src/contracts/stubs.ts";
import { type SpaceEntry } from "../../../src/contracts/space-rpc.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { AUTHOR, EDITOR, addEditor, manifest, member, seed, spaceRow } from "./support.ts";

describe("the background Space chain (decision 81)", () => {
  it("Space calls run in the background, in order: a removal right after a commit leaves no row (decision 81)", async () => {
    const s = await seed();
    await addEditor(s);
    // Two calls with no wait in between: the commit queues an upsert per member, the removal queues after them.
    const c = await s.stub.commitVersion(member(AUTHOR), {
      baseVersion: 1,
      rev: newRevision(2),
      manifest: manifest(),
      title: "Two",
    });
    expect(c.ok).toBe(true);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();
    expect(await spaceRow(s, AUTHOR)).toMatchObject({ role: "author", title: "Two" });
  });

  it("the background chain runs on its own: the Space row lands with no request into the Artifact DO", async () => {
    const s = await seed();
    const c = await s.stub.commitVersion(member(AUTHOR), {
      baseVersion: 1,
      rev: newRevision(2),
      manifest: manifest(),
      title: "Alone",
    });
    expect(c.ok).toBe(true);
    // Poll the Space DO only: runInDurableObject would be a request into the Artifact DO, which could drive the chain.
    const space = spaceStub(env.SPACE, AUTHOR);
    let row: SpaceEntry | undefined;
    for (let i = 0; i < 100 && row?.title !== "Alone"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      row = (await space.list()).find((e) => e.id === s.id);
    }
    expect(row).toMatchObject({ role: "author", title: "Alone" });
  });

  it("a batch with a failed Space call runs once more, in order; a second failure is logged and the chain goes on", async () => {
    const s = await seed();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const runs: string[] = [];
    let flaky = 0;
    const call = async (name: string, fails: () => boolean): Promise<void> => {
      runs.push(name);
      if (fails()) throw new Error(name);
    };
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      const space = i["card"].space;
      await space.chain;
      space.sync(s.id, () => [call("ok", () => false), call(`flaky ${++flaky}`, () => flaky === 1)]);
      space.sync(s.id, () => [call("down", () => true)]);
      space.sync(s.id, () => [call("last", () => false)]);
      await space.chain;
    });
    // The whole batch runs again (every call can be repeated); the next batch waits for the retry.
    expect(runs).toEqual(["ok", "flaky 1", "ok", "flaky 2", "down", "down", "last"]);
    expect(errors.mock.calls.filter((c) => c[0] === "space sync failed")).toHaveLength(1);
    errors.mockRestore();
  });
});
