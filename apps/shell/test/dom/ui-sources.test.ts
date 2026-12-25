// The stylesheet of src/ui (ui.css): every token it reads is defined, and every class it styles is one the modules set
// or document. The rules of the modules' sources (no markup from strings, no style writes) are source-rules.test.ts's.
import { describe, expect, it } from "vitest";

type Fs = {
  readdirSync(p: string): string[];
  readFileSync(p: string, enc: "utf8"): string;
  existsSync(p: string): boolean;
};
async function src(): Promise<{ fs: Fs; dir: string }> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as Fs;
  const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const dir = [`${cwd}/src`, `${cwd}/apps/shell/src`].find((d) => fs.existsSync(`${d}/ui`))!;
  return { fs, dir };
}

describe("src/ui", () => {
  it("ui.css reads only tokens that shell.css, ui.css or share.css define, and every class it styles is one the modules set or document", async () => {
    const { fs, dir } = await src();
    const ui = fs.readFileSync(`${dir}/ui/ui.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const shell = fs.readFileSync(`${dir}/shell.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // The build puts ui.css into share.css (scripts/build/build.ts), whose :root holds the panel's tokens (item B21).
    const share = fs.readFileSync(`${dir}/share/share.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const defined = new Set([...`${shell}\n${ui}\n${share}`.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]!));
    const read = [...ui.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]!);
    expect(read.length).toBeGreaterThan(5);
    expect(read.filter((t) => !defined.has(t))).toEqual([]);
    const styled = new Set([...ui.matchAll(/\.(ui-[\w-]+)/g)].map((m) => m[1]!));
    expect([...styled].sort()).toEqual([
      "ui-bottom",
      "ui-full",
      "ui-grab",
      "ui-on",
      "ui-pop",
      "ui-scroll",
      "ui-sheet",
      "ui-snap",
      "ui-top",
      "ui-up",
    ]);
    // The classes that the modules set are all styled (ui-grab and ui-pop are the owner's to put on).
    const code = ["sheet-drag.ts", "popover.ts"].map((f) => fs.readFileSync(`${dir}/ui/${f}`, "utf8")).join("\n");
    const set = new Set([...code.matchAll(/"(ui-[\w-]+)"/g)].map((m) => m[1]!));
    for (const c of set) expect(styled.has(c), c).toBe(true);
    // No inline styles in the stylesheet's own sense either: no @import, no url() of another origin.
    expect(ui).not.toMatch(/@import|url\(/);
    // ui-snap only stops transitions. Were it to lift the sheet's cap, the landing (the animation cancelled, a layout
    // flush, then ui-snap off) would lay a fitted sheet out at its content's whole height, and the browser would
    // clamp the content's scroll offset to 0 (seen in Chrome).
    const snapRules = [...ui.matchAll(/([^{}]*)\{([^}]*)\}/g)].filter((m) => m[1]!.includes("ui-snap"));
    expect(snapRules.length).toBeGreaterThan(0);
    for (const m of snapRules) expect(m[2]!.trim(), m[1]!.trim()).toBe("transition: none !important;");
  });
});
