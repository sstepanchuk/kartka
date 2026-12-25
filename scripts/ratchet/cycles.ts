// The runtime import cycles of a graph (CODEMAP rule 10). A runtime edge is a static import or export-from
// that is not `import type` / `export type`: under verbatimModuleSyntax, `import { type A } from "x"` still loads x.
// A dynamic import() is lazy, so it closes no cycle.

import type { Graph } from "./graph.ts";

/** The runtime edges of each file: the repository files its non-type static imports and re-exports load. */
export function runtimeEdges(g: Graph): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [file, m] of g.modules) {
    const to = new Set<string>();
    for (const u of m.uses)
      if (u.kind === "static" && !u.typeOnly && u.target !== null && g.modules.has(u.target)) to.add(u.target);
    out.set(file, [...to].sort());
  }
  return out;
}

/** Every cycle: a strongly connected component of two or more files, or a file that loads itself; members sorted. */
export function runtimeCycles(g: Graph): string[][] {
  const edges = runtimeEdges(g);
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  let next = 0;
  // Tarjan's algorithm, iterative: the graph has hundreds of files and a deep chain must not overflow the stack.
  for (const start of [...edges.keys()].sort()) {
    if (index.has(start)) continue;
    const work: [string, number][] = [[start, 0]];
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      const [v, i] = top;
      if (i === 0) {
        index.set(v, next);
        low.set(v, next);
        next++;
        stack.push(v);
        onStack.add(v);
      }
      const succ = edges.get(v) ?? [];
      if (i < succ.length) {
        top[1] = i + 1;
        const w = succ[i]!;
        if (!index.has(w)) work.push([w, 0]);
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent[0], Math.min(low.get(parent[0])!, low.get(v)!));
      if (low.get(v) === index.get(v)) {
        const scc: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          scc.push(w);
        } while (w !== v);
        if (scc.length > 1 || succ.includes(v)) out.push(scc.sort());
      }
    }
  }
  return out.sort((a, b) => (a.join(" ") < b.join(" ") ? -1 : 1));
}
