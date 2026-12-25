// Storage goldens (CODEMAP 8): every R2 call that deletes, in call order, on the frozen
// seed (compat-seed.json) woken by the current code. compat-golden/purge-r2.json holds them:
// - the trash purge of T when due (ArtifactDO.alarm, deletePrefix of a/<id>/ then f/<id>/), with 1,005 more objects
//   under a/<id>/ so that the list pages (R2_BATCH 1000) and the delete batches show;
// - T's alarm before it is due (no R2 call), the retry of P's half-done purge, A's purge whose first delete fails
//   (its marker and armed retry, then the retry that finishes), and a purged DO's alarm;
// - the Space's 24-hour purge of staged uploads (dropObjects) and the delete after a use (uploadsUse).
// Each list shows what it returned; a delete of more than 20 keys shows its count, ends and sha256 (r2-record.ts).
import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { artifactStub, spaceStub } from "../../src/contracts/stubs.ts";
import { type Caller } from "../../src/contracts/artifact-rpc.ts";
import { assetKey } from "../../src/contracts/r2-keys.ts";
import { type UploadId } from "../../src/lib/upload-token.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { guardConsole } from "../support/console-guard.ts";
import { recordR2, withDoBucket, type R2Record } from "../support/r2-record.ts";
import { bites, goldenJson, goldens } from "./compat-golden.ts";
import { CARD, artifactDo, loadSeed, nameSpaceIds, plant, row, spaceDo } from "./compat-seed.ts";
import { DAY, HOUR, MIN, goldenDumpOf, installRandom, reseed } from "./compat-support.ts";

guardConsole();

const FILES = import.meta.glob("./compat-golden/*.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, "./compat-golden");
const bite = bites(FILES, "./compat-golden");

const L = "q";
const SEED = loadSeed(L);
const id = (k: keyof typeof CARD): ArtifactId => `${L}${CARD[k]}` as ArtifactId;
const AUTHOR = `author@${L}.seed.example`;
const EDITOR = `editor@${L}.seed.example`;
const { T0 } = SEED;
const R = T0 + HOUR;
const key = (k: keyof typeof CARD): string => `artifact ${id(k)}`;
const member = (email: string): Caller => ({ kind: "member", email });
const BULK = 1005;

function at(t: number, label: string): void {
  ArtifactDO.clock = () => t;
  reseed(label);
}

/** The DO's bucket from now on, recorded (reads too: a list shows what it returned); `failFirst` fails one call. */
async function recording(stub: DurableObjectStub, failFirst?: "delete" | "list"): Promise<R2Record> {
  let rec: R2Record | null = null;
  await withDoBucket(stub, (bucket) => {
    let failed = false;
    const inner =
      failFirst === undefined
        ? bucket
        : new Proxy(bucket, {
            get(t, k) {
              const v = Reflect.get(t, k) as unknown;
              if (typeof v !== "function") return v;
              if (k === failFirst && !failed) {
                failed = true;
                return () => Promise.reject(new Error(`test: R2 ${failFirst} failed`));
              }
              return (v as (...a: unknown[]) => unknown).bind(t);
            },
          });
    rec = recordR2(inner, { reads: true });
    return rec.bucket;
  });
  if (rec === null) throw new Error("withDoBucket did not run");
  return rec;
}

const names = (text: string) => nameSpaceIds(text, [AUTHOR, EDITOR]);
const lines = async (r: R2Record) => (await r.take()).map(names);

beforeAll(async () => {
  installRandom();
  await plant(SEED);
  const extra = Array.from({ length: BULK }, (_, i) =>
    assetKey(id("T"), "v1-dddddddd" as Revision, `bulk/${String(i).padStart(4, "0")}.txt`),
  );
  for (let i = 0; i < extra.length; i += 50)
    await Promise.all(extra.slice(i, i + 50).map((k) => env.BUCKET.put(k, "x")));
});

afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("storage goldens: the R2 deletes", () => {
  it("the trash purge, its retries, and the Space's staged deletes", async () => {
    const out: Record<string, unknown> = {};
    const trashedAt = Number(row(SEED, key("T"), "meta", (r) => r["k"] === "trashed_at")["v"]);
    const due = trashedAt + 30 * DAY;

    // T: before due (re-arms, no R2 call), then when due.
    const tStub = artifactDo(id("T"));
    const t = await recording(tStub);
    at(R, "purge: T early");
    out["T alarm before due"] = { ran: await runDurableObjectAlarm(tStub), r2: await lines(t) };
    at(due, "purge: T due");
    out[`T alarm when due (its seeded objects and ${BULK} more under a/)`] = {
      ran: await runDurableObjectAlarm(tStub),
      r2: await lines(t),
    };
    out["T alarm once purged (gone: no R2 call)"] = { ran: await runDurableObjectAlarm(tStub), r2: await lines(t) };

    // P: the seed's half-done purge (a/ already gone); its armed retry deletes the rest.
    const pStub = artifactDo(id("P"));
    const p = await recording(pStub);
    at(due + HOUR, "purge: P retry");
    out["P alarm retry"] = { ran: await runDurableObjectAlarm(pStub), r2: await lines(p) };

    // A: trashed here; at due its first delete fails: the purge stops, keeps its marker and its armed retry.
    const A = artifactStub(env.ARTIFACT, id("A"));
    const aStub = artifactDo(id("A"));
    at(R, "purge: A trash");
    out["A trash"] = await A.trash(member(AUTHOR) as never);
    const aDue = R + 30 * DAY;
    const aFail = await recording(aStub, "delete");
    at(aDue, "purge: A fails");
    out["A alarm when due, the first delete fails"] = {
      ran: await runDurableObjectAlarm(aStub),
      r2: await lines(aFail),
    };
    const after = await goldenDumpOf(aStub);
    out["A after the failure: its purging marker and its alarm"] = {
      purging: (after.tables["meta"] ?? []).find((r) => r["k"] === "purging") ?? null,
      alarm: after.alarm,
      retryIn: after.alarm === null ? null : after.alarm - aDue,
    };
    const aRetry = await recording(aStub);
    at(aDue + 10 * MIN, "purge: A retry");
    out["A alarm retry"] = { ran: await runDurableObjectAlarm(aStub), r2: await lines(aRetry) };
    out["A alarm once purged"] = { ran: await runDurableObjectAlarm(aStub), r2: await lines(aRetry) };

    // The Space: the 24-hour purge of staged uploads runs inside a claim; a use deletes the staged copy.
    const space = spaceStub(env.SPACE, AUTHOR);
    const s = await recording(spaceDo(AUTHOR));
    const up = (path: string) => row(SEED, `space ${AUTHOR}`, "uploads", (r) => r["path"] === path);
    const uid = (path: string) => up(path)["id"] as UploadId;
    const N = T0 + 5 * MIN;
    out["Space: uploadsClaim old.png (older than 24 hours: purged by this call)"] = {
      answer: await space.uploadsClaim([uid("old.png")], id("A"), N, "v3-purge001"),
      r2: await lines(s),
    };
    out["Space: uploadsUse c.txt (stored)"] = { answer: await space.uploadsUse([uid("c.txt")]), r2: await lines(s) };
    out["Space: uploadsClaim a day later (every upload older than 24 hours goes)"] = {
      answer: await space.uploadsClaim([uid("e.webp")], id("A"), N + DAY + MIN, "v3-purge002"),
      r2: await lines(s),
    };

    const text = goldenJson(out);
    await golden("purge-r2.json", text);
    bite("purge-r2.json", out);
  });
});
