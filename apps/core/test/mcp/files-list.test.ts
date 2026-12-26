// files_list's pages: the Worker asks the DO for one page of rows (LIST_FILES_LIMIT_MAX) after the cursor's row, and
// answers as many of them as fit; the next cursor starts the next DO page at the last row it answered.
import { newFileId, type ArtifactId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIST_FILES_LIMIT_MAX, type ArtifactRPC } from "../../src/contracts/artifact-rpc.ts";
import { McpClient, viaHandler } from "../support/mcp.ts";
import { PAGE } from "../support/seed.ts";
import { signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

const EMAIL = "files-page@example.com";
const N = 1100;

/** The DO, recording each page asked and how many rows it answered. */
function recordingDo(id: ArtifactId, asked: unknown[], rows: number[]): ArtifactRPC {
  const s = realDeps().artifact(id);
  const listFiles: ArtifactRPC["listFiles"] = async (caller, page) => {
    asked.push(page);
    const res = await s.listFiles(caller, page);
    rows.push(res.ok ? res.files.length : -1);
    return res;
  };
  return new Proxy(s, { get: (t, k) => (k === "listFiles" ? listFiles : Reflect.get(t, k)) });
}

async function pages(c: McpClient): Promise<unknown[]> {
  const out: unknown[] = [];
  let cursor: string | undefined;
  do {
    const r = await c.ok("files_list", { ref: ID, ...(cursor === undefined ? {} : { cursor }) });
    const { url_base: _b, url_expires_at: _e, ...rest } = r;
    out.push(rest);
    cursor = r["cursor"] as string | undefined;
  } while (cursor !== undefined && out.length < 40);
  return out;
}

let ID: ArtifactId;

describe("files_list's page", () => {
  it("pages through more rows than one DO page, each row once, in the DO's order", async () => {
    const jwt = await signAccess(EMAIL);
    const publisher = new McpClient(jwt, { transport: viaHandler(realDeps()) });
    ID = (await publisher.ok("kartka_publish", { title: "Files", files: [{ path: "index.html", text: PAGE }] }))[
      "id"
    ] as ArtifactId;
    // More rows than one DO page (LIST_FILES_LIMIT_MAX), so several answers each, two at each `at`.
    await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(ID)), (_i, state) => {
      for (let i = 0; i < N; i++) {
        state.storage.sql.exec(
          "INSERT INTO files (id, name, type, size, by, at) VALUES (?, ?, 'image/webp', 10, 'p', ?)",
          newFileId(),
          `photo-${i}.webp`,
          1_700_000_000_000 + Math.floor(i / 2) * 1000,
        );
      }
    });
    const asked: unknown[] = [];
    const rows: number[] = [];
    const now = await pages(
      new McpClient(jwt, { transport: viaHandler(realDeps({ artifact: (x) => recordingDo(x, asked, rows) })) }),
    );
    expect(now.length).toBeGreaterThan(2);
    const files = now.flatMap((p) => (p as { files: { name: string }[] }).files.map((f) => f.name));
    expect(new Set(files).size).toBe(N);
    // Oldest first: photo-2j and photo-2j+1 share their `at`, so the pairs come in order (within one, by id).
    expect(files.map((f) => Math.floor(Number(f.slice("photo-".length, -".webp".length)) / 2))).toEqual(
      Array.from({ length: N }, (_, i) => Math.floor(i / 2)),
    );
    // The pages asked: the first with no row, each next one after the last row of the answer before. The DO's first
    // answer is cut at the limit, the later ones at the rows left.
    expect(asked[0]).toEqual({ limit: LIST_FILES_LIMIT_MAX });
    expect((asked[1] as { after: { at: number } }).after.at).toBeGreaterThan(1_700_000_000_000);
    expect(rows[0]).toBe(LIST_FILES_LIMIT_MAX);
    expect(rows.slice(1).every((n) => n < N)).toBe(true);
  });
});
