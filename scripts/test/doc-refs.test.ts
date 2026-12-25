// Every reference to a doc resolves: docs to docs, and code comments to docs. A cite names a section, an item, a
// step or a rule that exists; a decision number that DECISIONS has; a file that is in the tree. The frozen records
// (docs/history/) are cited by their own path, never by their old place: "MODULES n.m", "ARCHITECTURE 16 item N"
// and the refactor's plan, phases, brief and answers file, which are not in the repository, are dead by construction
// (the owner's answers are decision 124, cited with their Q or item id). DECISIONS also keeps
// its form: one status per entry, the index equal to the statuses, and each superseding decision a later one.
// Not read: docs/history/ (frozen; its own cites are of its time), frozen copies, golden data, generated files, and
// this file, whose cases are dead on purpose.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

/** A doc's numbered parts: its headings ("2", "9.13") and, per heading, the numbers of its top-level list items. */
type Outline = { readonly sections: ReadonlyMap<string, ReadonlySet<number>> };

/** The headings `## N.` and `### N.M` of a markdown text, each with the numbers its lines start with (`N. `, `**N. `). */
function outline(md: string): Outline {
  const sections = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  let fence = false;
  for (const line of md.split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    if (fence) continue;
    const h = /^#{2,4} (\d+(?:\.\d+)?)\.?(?: |$)/.exec(line);
    if (h) {
      current = new Set();
      sections.set(h[1]!, current);
      continue;
    }
    if (/^#{2,4} /.test(line)) continue;
    const item = /^(?:\*\*)?(\d+)\. /.exec(line);
    if (item && current) current.add(Number(item[1]));
  }
  return { sections };
}

/** The numbered items of a flat record (a list of `N. ` lines, as docs/history/architecture-16.md). */
function items(md: string): Set<number> {
  return new Set([...md.matchAll(/^(?:\*\*)?(\d+)\. /gm)].map((m) => Number(m[1])));
}

/** The docs a reference can name, read once. */
type Docs = {
  readonly architecture: Outline;
  readonly dev: Outline;
  readonly codemap: Outline;
  readonly codemapRules: ReadonlySet<number>;
  readonly verify: ReadonlySet<number>;
  readonly decisions: number;
  readonly history16: ReadonlySet<number>;
  readonly historyModules: Outline;
  /** The refactor's item ids (B…, MG…) that decision 124 names. */
  readonly refactorItems: ReadonlySet<string>;
};

function readDocs(read: (path: string) => string): Docs {
  const codemap = read("docs/CODEMAP.md");
  const rules = /^## 2\.[^\n]*\n([\s\S]*?)^## /m.exec(codemap)?.[1] ?? "";
  return {
    architecture: outline(read("docs/ARCHITECTURE.md")),
    dev: outline(read("docs/DEV.md")),
    codemap: outline(codemap),
    codemapRules: items(rules),
    verify: new Set([...read("docs/VERIFY.md").matchAll(/^- \*\*V(\d+)\./gm)].map((m) => Number(m[1]))),
    decisions: Math.max(0, ...[...read("docs/DECISIONS.md").matchAll(/^(\d+)\. \*Status:/gm)].map((m) => Number(m[1]))),
    history16: items(read("docs/history/architecture-16.md")),
    historyModules: outline(read("docs/history/modules-records.md")),
    refactorItems: new Set(
      /^124\. \*Status:[\s\S]*/m.exec(read("docs/DECISIONS.md"))?.[0].match(/\b(?:B\d{1,2}|MG\d)\b/g) ?? [],
    ),
  };
}

/** The kinds of reference this test resolves, and the forms that may not appear at all. */
type Kind =
  | "path"
  | "link"
  | "architecture"
  | "item"
  | "decision"
  | "dev"
  | "verify"
  | "codemap"
  | "history"
  | "refactor"
  | "dead";

/**
 * A list of numbers after "items", "steps" or "rules": "3", "3, 4 and 7", "4-6", "5 to 10". It stops before a number
 * that is a section ("9.15") or that heads another cite ("16 item 61"). Singular takes one number.
 */
function numberList(text: string, at: number, plural: boolean): { nums: number[]; end: number } {
  const re = /(\d+)(?:(-|–| to )(\d+))?/y;
  const nums: number[] = [];
  let end = at;
  let p = at;
  for (;;) {
    re.lastIndex = p;
    const m = re.exec(text);
    if (!m) break;
    const after = text.slice(re.lastIndex);
    if (/^\.\d/.test(after) || /^,? (items?|steps?|rules?) \d/.test(after)) break;
    const a = Number(m[1]);
    const b = m[3] ? Number(m[3]) : a;
    for (let n = a; n <= b && n - a < 100; n++) nums.push(n);
    end = re.lastIndex;
    if (!plural) break;
    const sep = /^(, and |, | and | or )(?=\d)/.exec(after);
    if (!sep) break;
    p = end + sep[0].length;
  }
  return { nums, end };
}

/**
 * The text with each line break and the next line's indent (and, in code, its comment mark) as one space, so a cite
 * that wraps ("plan\n * 1.1 rule 11") reads as one; `at[i]` is the offset in the source of the flat text's `i`.
 */
function flatten(source: string, code: boolean): { text: string; at: number[] } {
  const wrap = code ? /\n[ \t]*(?:\/\/+|\/?\*+(?!\/)|#)?[ \t]*/y : /\n[ \t]*/y;
  let text = "";
  const at: number[] = [];
  for (let i = 0; i < source.length; ) {
    wrap.lastIndex = i;
    if (source[i] === "\n" && wrap.exec(source)) {
      text += " ";
      at.push(i);
      i = wrap.lastIndex;
      continue;
    }
    text += source[i];
    at.push(i);
    i++;
  }
  return { text, at };
}

/** One problem per dead reference in `source` (a file at `path`), and the count of references of each kind it holds. */
/**
 * Words that head recorded files: a change of them rewrites every recording (sameness counts them as goldens), so an
 * old cite in them stays until a recording changes for its own reason.
 */
const KEYED: readonly (readonly [string, string])[] = [
  ["apps/core/test/sockets/golden/sockets.test.ts", "refactor P0.6; apps/core/test/sockets/golden/transcript.ts"],
  ["apps/shell/test/browser/record/recorder.ts", "refactor P0.6, apps/shell/test/browser/record/recorder.ts"],
];

function check(
  path: string,
  source: string,
  docs: Docs,
  exists: (p: string) => boolean,
): { problems: string[]; counts: Map<Kind, number> } {
  const problems: string[] = [];
  const counts = new Map<Kind, number>();
  const { text, at: origin } = flatten(source, !path.endsWith(".md"));
  const lineOf = (i: number): number => source.slice(0, origin[i] ?? source.length).split("\n").length;
  const seen = (k: Kind): void => void counts.set(k, (counts.get(k) ?? 0) + 1);
  const bad = (i: number, what: string): void => void problems.push(`${path}:${lineOf(i)}: ${what}`);
  const isMd = path.endsWith(".md");

  // The cites of the ARCHITECTURE outline: a section, and the items, steps or rules in it.
  const chained = new Set<number>();
  const archItems = (sec: string, at: number, i: number): number => {
    const kind = /^ (items?|steps?|rules?) (?=\d)/.exec(text.slice(at));
    if (!kind) return at;
    const { nums, end } = numberList(text, at + kind[0]!.length, kind[1]!.endsWith("s"));
    const have = docs.architecture.sections.get(sec);
    for (const n of nums) {
      seen("item");
      if (sec !== "16" && have && !have.has(n)) bad(i, `ARCHITECTURE ${sec} has no ${kind[1]!.replace(/s$/, "")} ${n}`);
    }
    return end;
  };

  // Forms that are dead by construction: the old places of the frozen records, the plan, its packages and the brief.
  const DEAD: readonly [RegExp, string][] = [
    [/\bMODULES(?:\.md\b| \d| ")/g, "MODULES is gone: cite CODEMAP, ARCHITECTURE or docs/history/modules-records.md"],
    [/\bBRIEF\b/g, "there is no brief: cite decisions 120, 121 and 123 and their ARCHITECTURE sections"],
    [
      /(?<!architecture-16\.md`?,? |\.)\b16,? items? \d/g,
      "ARCHITECTURE 16 is frozen: cite docs/history/architecture-16.md item N",
    ],
    [
      /\bARCHITECTURE(?:\.md)?`?,? (?:section )?16\b/g,
      "ARCHITECTURE 16 is frozen: cite docs/history/architecture-16.md",
    ],
    [
      /\b(?:refactor plan|plan (?:\d|[RU]\d))/g,
      "the refactor plan is not in the repository: cite CODEMAP, DEV or a decision",
    ],
    [
      /\brefactor (?:phase \d|P\d|U\d|[A-Z]{1,3}\d?\b)/g,
      "the refactor's packages are not in the repository: cite the model (CODEMAP 1), CODEMAP 8 or a decision",
    ],
    [
      /(?<!refactor )\b[Pp]hase \d/g,
      "the refactor's phases are not in the repository: name the release (R1 is the refactor release, decision 124 Q14)",
    ],
    [
      /\b(?:refactor answers?|answers? Q\d+|answers\.md)\b/gi,
      "the owner's answers on the refactor are not in the repository: cite decision 124 and the id (Q4 b, item B3)",
    ],
  ];
  for (const [re, why] of DEAD) {
    for (const m of text.matchAll(re)) {
      if (KEYED.some(([file, words]) => path === file && text.startsWith(words, m.index))) continue;
      seen("dead");
      bad(m.index, `${JSON.stringify(m[0])}: ${why}`);
    }
  }

  // A doc by name or by path is in the tree.
  for (const m of text.matchAll(/(?<![\w/.-])((?:\.\.\/)*docs\/[\w./-]+\.md|[A-Z][A-Z0-9-]{2,}\.md)\b/g)) {
    seen("path");
    const name = m[1]!;
    const p = name.includes("/")
      ? name.replace(/^(\.\.\/)+/, "")
      : existsSync(join(REPO, name)) || exists(name)
        ? name
        : `docs/${name}`;
    if (!exists(p)) bad(m.index, `${name} is not in the tree`);
  }
  // A repository path in backticks, in a doc, is in the tree (a file or a folder).
  if (isMd) {
    for (const m of text.matchAll(/`((?:apps|packages|scripts|docs)\/[^`\s<>*{}|]+?)(?::\d+)?`/g)) {
      seen("path");
      if (!exists(m[1]!)) bad(m.index, `${m[1]!} is not in the tree`);
    }
    // A relative markdown link.
    for (const m of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/.test(m[1]!)) continue;
      seen("link");
      const p = normalize(join(dirname(path), m[1]!))
        .split("\\")
        .join("/");
      if (!exists(p)) bad(m.index, `link ${m[1]} is not in the tree`);
    }
  }

  // ARCHITECTURE n, n.m, with items, and the list after it: "ARCHITECTURE.md` 4.4, 4.11 item 9, 8 and 9.14".
  for (const m of text.matchAll(/\bARCHITECTURE(?:\.md)?`?,? (?:section |sections )?(?=\d)/g)) {
    let p = m.index + m[0].length;
    for (;;) {
      const s = /\d+(?:\.\d+)?/y;
      s.lastIndex = p;
      const sec = s.exec(text);
      if (!sec) break;
      chained.add(sec.index);
      seen("architecture");
      if (sec[0] !== "16" && !docs.architecture.sections.has(sec[0]))
        bad(m.index, `ARCHITECTURE has no section ${sec[0]}`);
      p = archItems(sec[0], s.lastIndex, m.index);
      const next = /^(, and |, | and )(?=\d+(?:\.\d+)?(?![\d]))/.exec(text.slice(p));
      if (!next) break;
      p += next[0].length;
    }
  }
  // A bare "n.m item(s) N" names ARCHITECTURE's outline (the only doc with numbered sections and items).
  for (const m of text.matchAll(/(?<![\w.]|plan |MODULES |BRIEF )(\d+\.\d+)(?= (?:items?|steps?|rules?) \d)/g)) {
    if (chained.has(m.index)) continue;
    if (!docs.architecture.sections.has(m[1]!)) {
      seen("item");
      bad(m.index, `ARCHITECTURE has no section ${m[1]}`);
      continue;
    }
    archItems(m[1]!, m.index + m[1]!.length, m.index);
  }

  // Decision numbers: "decision 119", "decisions 120, 121 and 123", "DECISIONS 3".
  for (const m of text.matchAll(/\b(?:[Dd]ecisions?|DECISIONS(?:\.md)?`?,?) (?=\d)/g)) {
    const { nums } = numberList(text, m.index + m[0].length, true);
    for (const n of nums) {
      seen("decision");
      if (n < 1 || n > docs.decisions) bad(m.index, `there is no decision ${n}`);
    }
  }
  // DEV n, VERIFY Vn, CODEMAP n and CODEMAP rule n.
  for (const m of text.matchAll(/\b(?:docs\/)?DEV(?:\.md)?`?,? (?:section )?(\d+)\b(?!\.\d)/g)) {
    seen("dev");
    if (!docs.dev.sections.has(m[1]!)) bad(m.index, `DEV has no section ${m[1]!}`);
  }
  for (const m of text.matchAll(/\bVERIFY(?:\.md)?`?,? (V\d+(?:(?:, | and | to |-|–)V\d+)*)/g)) {
    const { nums } = numberList(m[1]!.replaceAll("V", ""), 0, true);
    for (const n of nums) {
      seen("verify");
      if (!docs.verify.has(n)) bad(m.index, `VERIFY has no V${n}`);
    }
  }
  for (const m of text.matchAll(/\b(?:docs\/)?CODEMAP(?:\.md)?`?,? (?:(rules?) )?(\d+)\b(?!\.\d)/g)) {
    seen("codemap");
    if (m[1] ? !docs.codemapRules.has(Number(m[2]!)) : !docs.codemap.sections.has(m[2]!))
      bad(m.index, `CODEMAP has no ${m[1] ? "rule" : "section"} ${m[2]!}`);
  }
  // The frozen records, by their own path.
  for (const m of text.matchAll(/docs\/history\/architecture-16\.md`?,? (items?) (?=\d)/g)) {
    const { nums } = numberList(text, m.index + m[0].length, m[1] === "items");
    for (const n of nums) {
      seen("history");
      if (!docs.history16.has(n)) bad(m.index, `docs/history/architecture-16.md has no item ${n}`);
    }
  }
  for (const m of text.matchAll(/docs\/history\/modules-records\.md`?,? (?:section )?(\d+(?:\.\d+)?)/g)) {
    seen("history");
    if (!docs.historyModules.sections.has(m[1]!))
      bad(m.index, `docs/history/modules-records.md has no section ${m[1]!}`);
  }

  // A refactor item (B…, MG…) is one that decision 124 approved: the plan's other ids are not in the repository.
  for (const m of text.matchAll(/\b(?:B\d{1,2}|MG\d)\b/g)) {
    seen("refactor");
    if (!docs.refactorItems.has(m[0])) bad(m.index, `decision 124 has no item ${m[0]}`);
  }
  return { problems, counts };
}

/** What is wrong with DECISIONS' form, if anything. */
function decisionProblems(md: string): string[] {
  const out: string[] = [];
  const status = new Map<number, string>();
  for (const m of md.matchAll(/^(\d+)\. \*Status: ([^*]+)\.\*$/gm)) status.set(Number(m[1]), m[2]!);
  const max = Math.max(0, ...status.keys());
  for (let n = 1; n <= max; n++) if (!status.has(n)) out.push(`decision ${n} has no status line`);
  const firsts = [...md.matchAll(/^(\d+)\. (?!\*Status:)/gm)].map((m) => Number(m[1]));
  for (const n of firsts) if (n > max || !status.has(n)) out.push(`entry ${n} has no status line`);
  for (const [n, s] of status) {
    const sup = /^(?:live|superseded by (\d+)|superseded in part by ([\d, and]+))$/.exec(s);
    if (!sup) {
      out.push(`decision ${n}: status "${s}" is not live, superseded by N or superseded in part by N`);
      continue;
    }
    for (const k of (sup[1] ?? sup[2] ?? "").match(/\d+/g) ?? []) {
      if (!status.has(Number(k))) out.push(`decision ${n} is superseded by ${k}, which does not exist`);
      else if (Number(k) <= n) out.push(`decision ${n} is superseded by ${k}, which is not later`);
    }
  }
  const index = new Map<number, string>();
  for (const m of md.matchAll(/^\| (\d+) \| [^|\n]+ \| ([^|\n]+) \|$/gm)) index.set(Number(m[1]), m[2]!.trim());
  for (const [n, s] of status)
    if (index.get(n) !== s) out.push(`the index row of decision ${n} says "${index.get(n)}", its entry "${s}"`);
  for (const n of index.keys()) if (!status.has(n)) out.push(`the index has decision ${n}, the entries do not`);
  return out;
}

/** The tracked files that cite docs: the current docs, and the code with its comments. */
function citing(files: readonly string[]): string[] {
  return files.filter((f) => {
    if (f.startsWith("docs/history/") || f.includes("/frozen/") || f.includes("/generated/") || f === "pnpm-lock.yaml")
      return false;
    if (f === "scripts/test/doc-refs.test.ts") return false; // its own cases are dead on purpose
    if (
      /\/golden\/[^/]+\.(txt|json)$/.test(f) ||
      /\/i18n\/[^/]+\.json$/.test(f) ||
      /\.(png|jpg|jpeg|gif|webp|ico|svg|woff2?|bin)$/.test(f)
    )
      return false;
    if (f.startsWith("docs/") || f === "README.md" || f === ".gitignore") return true;
    return /^(apps|packages|scripts)\//.test(f) && /\.(ts|tsx|js|mjs|css|html|jsonc|md|yml|yaml)$/.test(f);
  });
}

const read = (p: string): string => readFileSync(join(REPO, p), "utf8");

describe("doc references", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO, encoding: "utf8" })
    .split("\0")
    .filter((f) => f && existsSync(join(REPO, f)));
  const all = new Set(tracked);
  const dirs = new Set(
    tracked.flatMap((f) =>
      f
        .split("/")
        .slice(0, -1)
        .map((_, i, a) => a.slice(0, i + 1).join("/")),
    ),
  );
  // A generated file (rt.gen.ts, wrangler.jsonc, static/shell.js) is named by its place, which git ignores.
  const ignored = new Map<string, boolean>();
  const isIgnored = (p: string): boolean => {
    if (!ignored.has(p)) {
      let yes = true;
      try {
        execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: REPO });
      } catch {
        yes = false;
      }
      ignored.set(p, yes);
    }
    return ignored.get(p) === true;
  };
  const exists = (p: string): boolean =>
    all.has(p.replace(/\/$/, "")) || dirs.has(p.replace(/\/$/, "")) || isIgnored(p);
  const docs = readDocs(read);

  it("every reference of the docs and the code resolves", () => {
    const problems: string[] = [];
    const counts = new Map<Kind, number>();
    for (const f of citing(tracked)) {
      const r = check(f, read(f), docs, exists);
      problems.push(...r.problems);
      for (const [k, n] of r.counts) counts.set(k, (counts.get(k) ?? 0) + n);
    }
    expect(problems).toEqual([]);
    // Teeth: each kind still finds its cites, so a grammar that matches nothing fails here.
    // The floors are about 80 % of the counts on 2026-12-25 (path 588, link 14, architecture 808, item 712, decision
    // 1131, dev 70, verify 4, codemap 87, history 45, refactor 290). link: 8 since the README rewrite of 2026-12-26
    // (its images are <picture> tags and its docs line is one row), so its floor is 6.
    const least: Readonly<Record<Exclude<Kind, "dead">, number>> = {
      path: 470,
      link: 6,
      architecture: 650,
      item: 570,
      decision: 900,
      dev: 55,
      verify: 3,
      codemap: 45,
      history: 35,
      refactor: 230,
    };
    for (const [k, n] of Object.entries(least)) expect(counts.get(k as Kind) ?? 0, k).toBeGreaterThanOrEqual(n);
  });

  it("DECISIONS: one status per entry, the index equal to the statuses, a superseding decision later", () => {
    expect(docs.decisions).toBeGreaterThanOrEqual(124);
    expect(decisionProblems(read("docs/DECISIONS.md"))).toEqual([]);
  });

  it("the checks see a break: every kind of dead reference is reported", () => {
    const fake: Docs = {
      architecture: outline(
        "## 4. Access\n### 4.11 Links\n**1. One**\n**2. Two**\n## 9. Flows\n### 9.13 Moving\n1. a\n2. b\n",
      ),
      dev: outline("## 2. Checks\n"),
      codemap: outline("## 2. Rules\n1. one\n## 8. Tests\n"),
      codemapRules: new Set([1]),
      verify: new Set([1]),
      decisions: 124,
      history16: new Set([45]),
      historyModules: outline("## 18. Build\n### 18.1 Mangle\n"),
      refactorItems: new Set(["B7", "MG1"]),
    };
    const text = [
      "// ARCHITECTURE 4.12, ARCHITECTURE 4.11 item 3, (9.13 items 1, 2 and 5), 9.14 item 1",
      "// decision 125; decisions 120, 121 and 126; DEV 7; VERIFY V2; CODEMAP 9, CODEMAP rule 2",
      "// docs/history/architecture-16.md item 46, docs/history/modules-records.md 18.2, docs/SPIKE.md, NOTES.md",
      "// MODULES 16.3, BRIEF 3.5, ARCHITECTURE 16 item 45, 16 item 52, refactor plan 2.3, plan 1.1 rule 11, refactor P0.5",
      "// fine: ARCHITECTURE 4.11 items 1 and 2, 9.13 item 2, decision 124, DEV 2, CODEMAP rule 1, Safari 16.4",
      "// fine: docs/history/architecture-16.md items 45, docs/history/modules-records.md 18.1, ARCHITECTURE 9.13, 4.11",
      "// item B7 and MG1 are approved; B16 is not",
      "// phase 4, refactor answer 10, (refactor answers: one screen), answers.md 3, owner answer Q4 b",
      "// fine: decision 124 Q4 b, the owner's answers, it answers Q-ids",
    ].join("\n");
    const { problems } = check(
      "x.ts",
      text,
      fake,
      (p) => p === "docs/history/architecture-16.md" || p === "docs/history/modules-records.md",
    );
    const said = problems.map((p) => p.replace(/^x\.ts:\d+: /, ""));
    expect(said).toEqual(
      expect.arrayContaining([
        "ARCHITECTURE has no section 4.12",
        "ARCHITECTURE 4.11 has no item 3",
        "ARCHITECTURE 9.13 has no item 5",
        "ARCHITECTURE has no section 9.14",
        "there is no decision 125",
        "there is no decision 126",
        "DEV has no section 7",
        "VERIFY has no V2",
        "CODEMAP has no section 9",
        "CODEMAP has no rule 2",
        "docs/history/architecture-16.md has no item 46",
        "docs/history/modules-records.md has no section 18.2",
        "docs/SPIKE.md is not in the tree",
        "NOTES.md is not in the tree",
        "decision 124 has no item B16",
      ]),
    );
    const deads = [
      "MODULES 1",
      "BRIEF",
      "ARCHITECTURE 16",
      "16 item 4",
      "16 item 5",
      "refactor plan",
      "plan 1",
      "refactor P0",
    ];
    deads.push("phase 4", "refactor answer", "refactor answers", "answers.md", "answer Q4");
    for (const dead of deads) {
      expect(
        said.some((p) => p.startsWith(JSON.stringify(dead))),
        dead,
      ).toBe(true);
    }
    expect(said).toHaveLength(15 + deads.length);
    // The words that head recorded files pass where they are, and only there.
    const header = "`socket transcript: ${kind} (refactor P0.6; apps/core/test/sockets/golden/transcript.ts says how`";
    expect(check("apps/core/test/sockets/golden/sockets.test.ts", header, fake, () => true).problems).toEqual([]);
    expect(check("x.ts", header, fake, () => true).problems).toHaveLength(1);
    expect(
      decisionProblems("1. *Status: live.*\n2. *Status: superseded by 1.*\n4. *Status: maybe.*\n| 1 | A | live |\n"),
    ).toEqual([
      "decision 3 has no status line",
      "decision 2 is superseded by 1, which is not later",
      'decision 4: status "maybe" is not live, superseded by N or superseded in part by N',
      'the index row of decision 2 says "undefined", its entry "superseded by 1"',
      'the index row of decision 4 says "undefined", its entry "maybe"',
    ]);
  });
});
