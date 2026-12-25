// `pnpm ratchet` (CODEMAP rule 10): no new runtime import cycle and no new unused export. Today's ones are
// allowed by two baseline lists that may only shrink: scripts/ratchet/cycles.allow and exports.allow.
//
//   pnpm ratchet            check: a cycle or an unused export that is not on its list fails; an entry that is gone
//                           is reported (drop it with --update)
//   pnpm ratchet --strict   also fail on an entry that is gone, and on an entry with a lane mark (the close-out X,
//                           and CI once the lists are empty)
//   pnpm ratchet --update   rewrite both lists to the tree as it is, refusing any growth: a new entry is accepted
//                           only as a moved one (an unused export of the same name, a cycle of the same files by
//                           name) in place of an entry that is gone, and it keeps that entry's lane mark
//   pnpm ratchet --init     write the lists when there are none (the first baseline)
//
// The list files: one entry a line, sorted, so parallel lanes that each delete entries merge cleanly. An export is
// `<file>#<name>`, a cycle is its files separated by spaces. A line may end with ` @<lane>`: the lane that is to
// remove the entry (P1-M's new exports carry the lane that adopts them; the close-out X fails if one is left). Lines
// starting with "//" are comments.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeCycles } from "./cycles.ts";
import { unusedExports } from "./exports.ts";
import { runMain } from "../lib/cli.ts";
import { buildGraph } from "./graph.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

type Entry = { readonly key: string; readonly lane: string | null };

type Ratchet = {
  readonly name: "cycles" | "exports";
  readonly file: string;
  readonly header: string;
  /** Two entries are the same thing moved (a pure move renames paths, not names). */
  readonly moved: (a: string, b: string) => boolean;
};

export const RATCHETS: readonly Ratchet[] = [
  {
    name: "cycles",
    file: "scripts/ratchet/cycles.allow",
    header:
      "// Runtime import cycles allowed for now (scripts/ratchet/ratchet.ts): the files of each, sorted. Only shrinks.",
    moved: (a, b) =>
      a
        .split(" ")
        .map((f) => basename(f))
        .sort()
        .join(" ") ===
      b
        .split(" ")
        .map((f) => basename(f))
        .sort()
        .join(" "),
  },
  {
    name: "exports",
    file: "scripts/ratchet/exports.allow",
    header: "// Unused exports allowed for now (scripts/ratchet/ratchet.ts): <file>#<name>, sorted. Only shrinks.",
    moved: (a, b) => a.slice(a.lastIndexOf("#")) === b.slice(b.lastIndexOf("#")),
  },
];

export function parseAllow(text: string): Entry[] {
  const out: Entry[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("//")) continue;
    const m = /^(.*?)(?:\s+@([\w.-]+))?$/.exec(line)!;
    out.push({ key: m[1]!, lane: m[2] ?? null });
  }
  return out;
}

export function formatAllow(header: string, entries: readonly Entry[]): string {
  const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const lines = sorted.map((e) => (e.lane ? `${e.key} @${e.lane}` : e.key));
  return `${header}\n${lines.join("\n")}${lines.length > 0 ? "\n" : ""}`;
}

type Verdict = {
  /** In the tree, not on the list. */
  readonly added: readonly string[];
  /** On the list, gone from the tree. */
  readonly gone: readonly Entry[];
  /** On the list with a lane mark, still in the tree: that lane was to remove it. */
  readonly marked: readonly Entry[];
};

export function verdict(allowed: readonly Entry[], current: readonly string[]): Verdict {
  const keys = new Set(allowed.map((e) => e.key));
  const now = new Set(current);
  return {
    added: current.filter((k) => !keys.has(k)),
    gone: allowed.filter((e) => !now.has(e.key)),
    marked: allowed.filter((e) => e.lane !== null && now.has(e.key)),
  };
}

/**
 * The list for `--update`: the current entries, each new one in place of a gone entry it is a move of (one each, in
 * order); or, when some are new for real, those entries, and the list may not change.
 */
export function updated(
  r: Ratchet,
  allowed: readonly Entry[],
  current: readonly string[],
): { entries: Entry[] } | { refused: string[] } {
  const v = verdict(allowed, current);
  const lanes = new Map(allowed.map((e) => [e.key, e.lane]));
  const free = [...v.gone];
  const refused: string[] = [];
  const entries: Entry[] = [];
  for (const key of current) {
    if (lanes.has(key)) {
      entries.push({ key, lane: lanes.get(key)! });
      continue;
    }
    const i = free.findIndex((g) => r.moved(g.key, key));
    if (i < 0) refused.push(key);
    else entries.push({ key, lane: free.splice(i, 1)[0]!.lane });
  }
  return refused.length > 0 ? { refused } : { entries };
}

async function main(argv: readonly string[]): Promise<number> {
  for (const a of argv) if (!["--strict", "--update", "--init"].includes(a)) throw new Error(`unknown argument ${a}`);
  const graph = await buildGraph(REPO);
  const current: Record<Ratchet["name"], string[]> = {
    cycles: runtimeCycles(graph).map((c) => c.join(" ")),
    exports: unusedExports(graph),
  };
  let failed = false;
  for (const r of RATCHETS) {
    const path = join(REPO, r.file);
    const now = current[r.name];
    if (argv.includes("--init")) {
      if (existsSync(path)) throw new Error(`${r.file} exists: --init writes only the first baseline (use --update)`);
      writeFileSync(
        path,
        formatAllow(
          r.header,
          now.map((key) => ({ key, lane: null })),
        ),
      );
      console.log(`ratchet ${r.name}: ${now.length} entries written to ${r.file}`);
      continue;
    }
    if (!existsSync(path)) throw new Error(`${r.file} is missing (pnpm ratchet --init writes the first baseline)`);
    const allowed = parseAllow(readFileSync(path, "utf8"));
    if (argv.includes("--update")) {
      const u = updated(r, allowed, now);
      if ("refused" in u) {
        failed = true;
        console.log(`ratchet ${r.name}: not updated, ${u.refused.length} new (not a move of an entry that is gone):`);
        for (const k of u.refused) console.log(`  ${k}`);
      } else {
        writeFileSync(path, formatAllow(r.header, u.entries));
        console.log(`ratchet ${r.name}: ${r.file} has ${u.entries.length} entries (was ${allowed.length})`);
      }
      continue;
    }
    const v = verdict(allowed, now);
    const strict = argv.includes("--strict") && (v.gone.length > 0 || v.marked.length > 0);
    if (v.added.length > 0 || strict) failed = true;
    const state = v.added.length > 0 ? "FAIL" : strict ? "FAIL (strict)" : "ok";
    console.log(`ratchet ${r.name}: ${state}, ${now.length} in the tree, ${allowed.length} allowed`);
    for (const k of v.added) console.log(`  new: ${k}`);
    for (const e of v.gone)
      console.log(`  gone (drop it: pnpm ratchet --update): ${e.key}${e.lane ? ` @${e.lane}` : ""}`);
    if (argv.includes("--strict")) for (const e of v.marked) console.log(`  left by lane ${e.lane}: ${e.key}`);
    if (v.added.length > 0) {
      const hint =
        r.name === "cycles"
          ? "Break the cycle: move the shared part to a module both sides import."
          : "Drop the `export`, or use it.";
      console.log(`  ${hint}`);
    }
  }
  return failed ? 1 : 0;
}

runMain(import.meta, "ratchet", main, 2);
