// The data tables and their paging (view/render/data.ts; ARCHITECTURE 9.10 step 5).
import type { LiveDoc } from "@kartka/proto/data";
import { describe, expect, it } from "vitest";
import { VIEW_MAX_CHARS } from "../../../src/view/render/view.ts";
import { AGENT_VIEW_MAX_BYTES, type AgentViewData } from "../../../src/contracts/artifact-rpc.ts";
import { agentView, doc, emptyExtract, fenced, isl, render, viewData } from "../fixtures.ts";

describe("paging: following Next data page never skips a document", () => {
  /** A fake DO: documents after `after` in path order, up to 64 KiB of JSON, with more/after when cut. */
  function doPage(all: LiveDoc[], after?: string): AgentViewData {
    const docs: LiveDoc[] = [];
    let bytes = 0;
    for (const d of all) {
      if (after !== undefined && !(d.path > after)) continue;
      const n = JSON.stringify(d).length + 1;
      if (docs.length > 0 && bytes + n > AGENT_VIEW_MAX_BYTES) {
        return viewData(docs, { counts: countsOf(all), more: true, after: docs.at(-1)?.path });
      }
      bytes += n;
      docs.push(d);
    }
    return viewData(docs, { counts: countsOf(all) });
  }
  function countsOf(all: LiveDoc[]): Record<string, number> {
    const c: Record<string, number> = {};
    for (const d of all) c[d.path.split("/")[0] as string] = (c[d.path.split("/")[0] as string] ?? 0) + 1;
    return c;
  }

  it("over a merged island, plain tables, the answer cap and the DO's cut", () => {
    const all: LiveDoc[] = [];
    for (let i = 0; i < 120; i++) all.push(doc(`a/a${String(i).padStart(3, "0")}`, { text: "a".repeat(180) }));
    for (let i = 0; i < 80; i++)
      all.push(doc(`b/b${String(i).padStart(3, "0")}`, { done: i % 3 === 0, note: "b".repeat(150) }));
    for (let i = 0; i < 400; i++) all.push(doc(`c/c${String(i).padStart(3, "0")}`, { v: i, text: "c".repeat(120) }));
    all.sort((p, q) => (p.path < q.path ? -1 : 1));
    const bIds = Array.from({ length: 80 }, (_, i) => `b${String(i).padStart(3, "0")}`);
    const x = emptyExtract({ islands: [isl("items", ["name"], bIds.slice(0, 50), { allIds: bIds, total: 80 })] });
    const seen = new Set<string>();
    const collect = (out: string): void => {
      for (const l of fenced(out).split("\n")) {
        const m = /^\| ([abc]\d{3}) \|/.exec(l);
        if (m && !/\| \(not loaded\)|\| \(no document\)/.test(l)) seen.add(m[1] as string);
      }
    };
    const next = (out: string): string | null => {
      const m = /^- Next data page: (\S+)$/m.exec(out);
      return m ? (m[1] as string) : null;
    };
    let out = render({ extract: x, view: agentView({}, doPage(all)) });
    collect(out);
    let url = next(out);
    let pages = 1;
    while (url !== null && pages < 50) {
      const u = new URL(url);
      const after = u.searchParams.get("after") ?? undefined;
      out = render({ part: "data", after, view: agentView({}, doPage(all, after)) });
      expect(out.length).toBeLessThanOrEqual(VIEW_MAX_CHARS);
      collect(out);
      url = next(out);
      pages++;
    }
    expect(url).toBeNull();
    expect(pages).toBeGreaterThan(3);
    expect([...all.map((d) => d.id)].filter((id) => !seen.has(id))).toEqual([]);
  });
});
