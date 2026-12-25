import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  kartkaDts,
  escapeInlineScript,
  MANGLE_OWN,
  MANGLE_LISTS,
  mangleListProblems,
  mangleShared,
  MANGLED_PROPS,
  mangleConflicts,
  mangleRegExp,
} from "../build/build-lib.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

// What the HTML tokenizer would see: the script ends at the first "</script" (any case) and "<!--" opens the
// escaped states. Neither may survive escaping.
function unsafe(text: string): boolean {
  return /<\/script/i.test(text) || text.includes("<!--");
}

describe("escapeInlineScript", () => {
  const source = [
    'var a="</script><script>alert(1)</script>";',
    "var b='<!-- x -->';",
    "var c=`</SCRIPT >${1}`;",
    "var d=/<\\/script|<!--/;",
    'var e="a</ScRiPt";',
  ].join("");

  it("leaves no closing tag and no comment opener", () => {
    expect(unsafe(source)).toBe(true);
    const out = escapeInlineScript(source);
    expect(unsafe(out)).toBe(false);
    expect(out).toContain("\\x3C/script");
    expect(out).toContain("\\x3C!--");
  });

  it("keeps the program's meaning: strings, templates and regexes read the same", () => {
    const run = (code: string): unknown[] => new Function(`${code};return [a,b,c,d.source,e];`)() as unknown[];
    const before = run(source);
    const after = run(escapeInlineScript(source));
    expect(after.slice(0, 3)).toEqual(before.slice(0, 3));
    expect(after[4]).toEqual(before[4]);
    // The regex source text changes spelling but matches the same inputs.
    const d = new RegExp(String(after[3]));
    expect(d.test("</script")).toBe(true);
    expect(d.test("<!--")).toBe(true);
  });

  it("does not touch safe text", () => {
    const text = 'var x="<script>"; if (a < b) {} // <!- -';
    expect(escapeInlineScript(text)).toBe(text);
  });
});

describe("kartkaDts", () => {
  const pageApi = readFileSync(fileURLToPath(new URL("../../packages/proto/src/page-api.ts", import.meta.url)), "utf8");
  const tsc = fileURLToPath(new URL("../node_modules/.bin/tsc", import.meta.url));

  // Type-checks one agent page (plain JS with @ts-check) against the generated kartka.d.ts; returns tsc's output.
  function checkPage(js: string): { ok: boolean; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "kartka-dts-"));
    try {
      writeFileSync(join(dir, "kartka.d.ts"), kartkaDts(pageApi));
      writeFileSync(join(dir, "page.js"), `// @ts-check\n/// <reference path="./kartka.d.ts" />\n${js}\n`);
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            noEmit: true,
            strict: true,
            target: "es2022",
            lib: ["es2022", "dom"],
            types: [],
          },
          files: ["kartka.d.ts", "page.js"],
        }),
      );
      execFileSync(tsc, ["-p", dir], { encoding: "utf8", stdio: "pipe" });
      return { ok: true, out: "" };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("declares the kartka and claude globals", () => {
    const dts = kartkaDts(pageApi);
    expect(dts).toContain("var kartka: Kartka;");
    expect(dts).toContain("var claude: ClaudeCompat;");
  });

  it("type-checks a page written against the documented API", () => {
    const r = checkPage(`
      async function main() {
        const db = await kartka.use("db");
        const me = await kartka.me();
        if (!db) return;
        db.collection("tasks").orderBy("at").onSnapshot((snap) => {
          for (const d of snap.docs) document.body.append(String(d.data()?.["title"] ?? ""), me.person);
        });
        await db.doc("tasks/t1").update({ done: true, photo: { __delete__: true } }, { ifVersion: 3 });
        const files = await kartka.use("files");
        if (files) img(files.url("abc"));
        const viaClaude = await claude.use("storage");
        await viaClaude?.set("k", 1);
      }
      /** @param {string} src */
      function img(src) { const i = document.createElement("img"); i.src = src; }
      void main();
    `);
    expect(r.out).toBe("");
    expect(r.ok).toBe(true);
  });

  it("rejects a page that misuses the API", () => {
    const r = checkPage(`void kartka.use("nope"); void kartka.me().then((m) => m.level === "admin");`);
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/nope/);
  });
});

describe("MANGLED_PROPS", () => {
  /** The TS lib directory: in the typescript package, or (TypeScript 7) in its platform package next to it. */
  function tsLibDir(): string {
    const ts = dirname(realpathSync(createRequire(import.meta.url).resolve("typescript/package.json")));
    const scoped = join(ts, "..", "@typescript");
    const dirs = [
      join(ts, "lib"),
      ...(existsSync(scoped) ? readdirSync(scoped).map((d) => join(scoped, d, "lib")) : []),
    ];
    const dir = dirs.find((d) => existsSync(join(d, "lib.dom.d.ts")));
    if (dir === undefined) throw new Error(`no lib.dom.d.ts in ${dirs.join(", ")}`);
    return dir;
  }

  it("names no property of the DOM or JS: not a word of any TS lib file", () => {
    const dir = tsLibDir();
    const words = new Set<string>();
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".d.ts"))) {
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(/[A-Za-z_$][\w$]*/g)) words.add(m[0]);
    }
    expect(words.has("addEventListener")).toBe(true);
    expect(MANGLED_PROPS.filter((n) => words.has(n))).toEqual([]);
  });

  /** The texts of mangleShared or MANGLE_OWN, read as build.ts reads them. */
  function texts(rels: readonly string[]): string[] {
    return rels.flatMap((rel) => {
      const path = fileURLToPath(new URL(`../../${rel}`, import.meta.url));
      if (rel.endsWith(".ts")) return [readFileSync(path, "utf8")];
      return readdirSync(path, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts") && !f.startsWith("generated"))
        .map((f) => readFileSync(join(path, f), "utf8"));
    });
  }

  it("is safe for the sources as they are, as the build checks", () => {
    expect(mangleConflicts(MANGLED_PROPS, texts(mangleShared(REPO)), texts(MANGLE_OWN))).toEqual([]);
  });

  it("reads rt as shared: a name of the frame's side of the bridge is never shortened in the shell", () => {
    expect(mangleShared(REPO)).toEqual(
      expect.arrayContaining(["packages/proto/src", "apps/core/src", "apps/shell/src/rt", "apps/shell/src/rt.ts"]),
    );
    const rt = texts(["apps/shell/src/rt"]);
    expect(rt.length).toBeGreaterThan(10);
    // rt's Bridge listens with `onWindowMessage`, so the name may not be on the list, though the shell has one too.
    expect(mangleConflicts(["onWindowMessage"], rt, [])).toEqual(["onWindowMessage: a word of proto, core or rt"]);
  });

  it("mangleConflicts refuses a shared word and a quoted use, not a comment", () => {
    const shared = ["export type Hello = { park: number };"];
    const own = ['const a = x["nudge"];', "// see 'remount'", "const b = `healthy`;", "c.waiters = [];"];
    expect(mangleConflicts(["park", "nudge", "remount", "healthy", "waiters"], shared, own)).toEqual([
      "park: a word of proto, core or rt",
      "nudge: quoted in the browser sources",
      "healthy: quoted in the browser sources",
    ]);
    expect(mangleConflicts(["a-b"], [], [])).toEqual(["a-b: not a name"]);
  });

  it("is one list a lane: the 29 names of the split, less onStatus and onScreen, with the card's hooks (S1), the Shell's parts (F-CLI) and the share view's members (B28), none on two lists, sorted", () => {
    expect(MANGLED_PROPS).toEqual([
      "ackWrite",
      "addSub",
      "applyChanges",
      "canBack",
      "checkCt",
      "clearSubs",
      "closePort",
      "cls",
      "contentBase",
      "docMetadata",
      "endFrames",
      "endedMore",
      "endedOpen",
      "ensureLoaded",
      "failSubs",
      "failWrites",
      "firstShown",
      "frac",
      "frameBase",
      "frameName",
      "frameShown",
      "frameWindow",
      "hasPending",
      "healthy",
      "holdUntil",
      "holder",
      "isLive",
      "labelledBy",
      "loadCollection",
      "makeCard",
      "mountFrame",
      "navReady",
      "nextRid",
      "nudge",
      "onChange",
      "onDocs",
      "onEscape",
      "onMessage",
      "onOnline",
      "onPageHide",
      "onPush",
      "onSecurityViolation",
      "onSignIn",
      "onState",
      "onSubmit",
      "onVisibilityChange",
      "onWindowResize",
      "pageUnloadable",
      "park",
      "pauseSubs",
      "pauseWrites",
      "putCurrent",
      "queryView",
      "queueWrite",
      "refreshSubs",
      "releaseWrites",
      "remount",
      "removeSub",
      "requestCt",
      "resendWrites",
      "resumeSubs",
      "retryPage",
      "sendFrame",
      "setContent",
      "setError",
      "setLocked",
      "setNames",
      "setScroll",
      "setWait",
      "swapFrame",
      "term",
      "unmount",
      "uploadToken",
      "uploadUrl",
      "waiters",
      "welcomed",
      "wsUrl",
    ]);
    expect(Object.keys(MANGLE_LISTS)).toEqual(["client", "shell", "viewer", "share"]);
    expect(mangleListProblems(MANGLE_LISTS)).toEqual([]);
    expect(mangleListProblems({ a: ["park", "nudge"], b: ["park"] })).toEqual(["park: on the a list and the b list"]);
  });

  it("derives the shared sources from the tree: every package's src and every app's but the shell's, a new one too", () => {
    expect(mangleShared(REPO)).toEqual([
      "packages/proto/src",
      "packages/site/src",
      "apps/core/src",
      "apps/shell/src/rt",
      "apps/shell/src/rt.ts",
      "apps/shell/src/share/host.ts",
      "apps/shell/src/share/links.ts",
    ]);
    const tree = mkdtempSync(join(tmpdir(), "kartka-mangle-"));
    try {
      for (const d of [
        "packages/proto/src",
        "packages/site/src",
        "packages/notes",
        "apps/core/src",
        "apps/shell/src",
        "apps/next/src",
      ]) {
        mkdirSync(join(tree, d), { recursive: true });
      }
      expect(mangleShared(tree).slice(0, 4)).toEqual([
        "packages/proto/src",
        "packages/site/src",
        "apps/core/src",
        "apps/next/src",
      ]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it("mangleRegExp matches whole names only", () => {
    const re = mangleRegExp(["park", "onPop"]);
    expect(["park", "onPop"].every((n) => re.test(n))).toBe(true);
    expect(["parked", "xpark", "onPopstate", "onpop"].some((n) => re.test(n))).toBe(false);
  });
});
