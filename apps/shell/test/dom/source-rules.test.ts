// The source rules of apps/shell/src in one table (CODEMAP 6). Each rule names the files it covers and
// the patterns that their code lines may not hold (a comment line is left out):
// - no markup from strings, anywhere (ARCHITECTURE 10.2 rule 1): text goes in with textContent, elements are built;
// - no style writes on the link shell's page, whose CSP is style-src 'self' (the entry, the chrome, the share panel,
//   the ui kit and the client code): states are classes and attributes, motion is Web Animations. rt (in the card's
//   own page) and the chat viewer (in Claude's frame) size and place things by style, so the rule leaves them out;
// - the share panel's screens are pure (data in, intents out): no clock, no Intl, no fetch, no timer, no panel state;
// - a locale call always takes the chosen tag (Strings.tag): the phone's default locale is not the chrome's.
import { describe, expect, it } from "vitest";

type Fs = {
  readdirSync(p: string, o: { withFileTypes: true }): { name: string; isDirectory(): boolean }[];
  readFileSync(p: string, enc: "utf8"): string;
  existsSync(p: string): boolean;
};

/** Every .ts file of apps/shell/src (generated ones left out), by its path under src/, with its text. */
async function sources(): Promise<Map<string, string>> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as Fs;
  const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const root = [`${cwd}/src`, `${cwd}/apps/shell/src`].find((d) => fs.existsSync(`${d}/shell.ts`))!;
  const out = new Map<string, string>();
  const walk = (rel: string): void => {
    for (const d of fs.readdirSync(`${root}/${rel}`, { withFileTypes: true })) {
      const p = rel === "" ? d.name : `${rel}/${d.name}`;
      if (d.isDirectory()) {
        if (d.name !== "generated") walk(p);
      } else if (d.name.endsWith(".ts")) out.set(p, fs.readFileSync(`${root}/${p}`, "utf8"));
    }
  };
  walk("");
  return out;
}

type Rule = {
  /** The files of src/ it covers. */
  readonly covers: (path: string) => boolean;
  /** What no code line of them may hold. */
  readonly banned: readonly RegExp[];
  /** A line that breaks it, for the check of the checks. */
  readonly breaks: string;
};

const SHELL_PAGE = /^(shell\.ts|paths\.ts|shell\/|share\/|ui\/|client\/)/;
const SCREENS = new Set(["share/view/bits.ts", "share/view/link-screen.ts", "share/view/rows.ts"]);

const RULES: Readonly<Record<string, Rule>> = {
  "no markup from strings": {
    covers: () => true,
    banned: [
      /\binnerHTML\b/,
      /\bouterHTML\b/,
      /insertAdjacentHTML/,
      /document\.write/,
      /createContextualFragment/,
      /\bDOMParser\b/,
    ],
    breaks: "  box.innerHTML = `<b>${name}</b>`;",
  },
  "no style writes on the link shell's page (CSP style-src 'self')": {
    covers: (p) => SHELL_PAGE.test(p),
    banned: [
      /\.style\b/,
      /setAttribute\(\s*["']style["']/,
      /\bsetProperty\(/,
      /\bcommitStyles\(/,
      /\bcssText\b/,
      /\binsertRule\(/,
      /\breplaceSync\(/,
      /\badoptedStyleSheets\b/,
    ],
    breaks: "  sheet.style.transform = `translateY(${y}px)`;",
  },
  "the share panel's screens are pure: no clock, no Intl, no fetch, no timer, no panel state": {
    covers: (p) => SCREENS.has(p),
    banned: [
      /\bDate\b/,
      /\bIntl\b/,
      /\bfetch\b/,
      /setTimeout|setInterval/,
      /from "\.\.\/(panel|links|types)\.ts"|from "\.\/state\.ts"/,
    ],
    breaks: 'import { panelState } from "./state.ts";',
  },
  "a locale call takes the chosen tag (Strings.tag), never the phone's default": {
    covers: () => true,
    banned: [
      /\.toLocale(?:Date|Time)?String\(\s*\)/,
      /\bnew Intl\.\w+\(\s*(?:\)|undefined\b)/,
      /\bIntl\.\w+\(\s*\)/,
      /\.localeCompare\([^,()]*\)/,
    ],
    breaks: "  const day = new Date(t).toLocaleDateString();",
  },
};

/** The code lines of `files` that break `rule`, as "<path>:<line>: <text>". */
function broken(files: ReadonlyMap<string, string>, rule: Rule): string[] {
  const out: string[] = [];
  for (const [path, text] of files) {
    if (!rule.covers(path)) continue;
    for (const [i, line] of text.split("\n").entries()) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      if (rule.banned.some((re) => re.test(line))) out.push(`${path}:${i + 1}: ${line.trim()}`);
    }
  }
  return out;
}

describe("the source rules of apps/shell/src", async () => {
  const files = await sources();

  it("reads the whole tree: the entries and every folder", () => {
    const top = new Set([...files.keys()].map((p) => p.split("/")[0]));
    expect([...top].sort()).toEqual([
      "client",
      "paths.ts",
      "rt",
      "rt.ts",
      "share",
      "shell",
      "shell.ts",
      "ui",
      "viewer",
      "viewer.ts",
    ]);
    expect([...SCREENS].filter((p) => !files.has(p))).toEqual([]);
  });

  for (const [name, rule] of Object.entries(RULES)) {
    it(name, () => {
      expect(broken(files, rule)).toEqual([]);
    });
  }

  it("the checks see a break: each rule's own example, in a file it covers, and not in a comment", () => {
    for (const [name, rule] of Object.entries(RULES)) {
      const at = [...files.keys()].find((p) => rule.covers(p))!;
      expect(broken(new Map([[at, `ok\n${rule.breaks}`]]), rule), name).toEqual([`${at}:2: ${rule.breaks.trim()}`]);
      expect(broken(new Map([[at, `// ${rule.breaks}`]]), rule), name).toEqual([]);
    }
  });
});
