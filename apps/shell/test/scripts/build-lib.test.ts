import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { kartkaDts, escapeInlineScript } from "../../scripts/build-lib.ts";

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
  const pageApi = readFileSync(fileURLToPath(new URL("../../../../packages/proto/src/page-api.ts", import.meta.url)), "utf8");
  const tsc = fileURLToPath(new URL("../../node_modules/.bin/tsc", import.meta.url));

  // Type-checks one agent page (plain JS with @ts-check) against the generated kartka.d.ts; returns tsc's output.
  function checkPage(js: string): { ok: boolean; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "kartka-dts-"));
    try {
      writeFileSync(join(dir, "kartka.d.ts"), kartkaDts(pageApi));
      writeFileSync(join(dir, "page.js"), `// @ts-check\n/// <reference path="./kartka.d.ts" />\n${js}\n`);
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { allowJs: true, checkJs: true, noEmit: true, strict: true, target: "es2022", lib: ["es2022", "dom"], types: [] },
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
