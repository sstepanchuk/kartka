// shell.css on a PC window (PC А, UIK's test: no coarse pointer): the rules that only a PC gets, read from the
// stylesheet's text. How they look is the browser's (a look through test/browser/cdp.ts; the probe's tabs have a
// fine pointer, so its cases see the PC rules).
import { describe, expect, it } from "vitest";

type Fs = { readFileSync(p: string, enc: "utf8"): string; existsSync(p: string): boolean };
async function css(): Promise<string> {
  const fsName = "node:fs";
  const fs = (await import(/* @vite-ignore */ fsName)) as Fs;
  const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
  const at = [`${cwd}/src/shell.css`, `${cwd}/apps/shell/src/shell.css`].find((p) => fs.existsSync(p))!;
  return fs.readFileSync(at, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
}

/** The bodies of the top-level blocks `@media <query> { … }`, in order. */
function media(text: string, query: string): string[] {
  const out: string[] = [];
  const head = `@media ${query} {`;
  for (let i = text.indexOf(head); i !== -1; i = text.indexOf(head, i + 1)) {
    let depth = 0;
    let j = i + head.length - 1;
    do {
      if (text[j] === "{") depth++;
      else if (text[j] === "}") depth--;
      j++;
    } while (depth > 0);
    out.push(text.slice(i + head.length, j - 1));
  }
  return out;
}

/** The declarations of `selector` in `body` (the rules whose selector list is exactly it), joined. */
function rule(body: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s*");
  return [...body.matchAll(new RegExp(`(?:^|})\\s*${esc}\\s*\\{([^}]*)\\}`, "g"))].map((m) => m[1]!.trim()).join(" ");
}

const PC = "not all and (pointer: coarse)";
const END = `:is([data-state="link"], [data-state="net"], [data-state="session"]) .status:has(> span)`;

describe("shell.css on a PC window (PC А)", () => {
  it("the end screen: its 28 px icon in a 56 px tile, a 22 px title, lines 36 characters wide, a 36 px button", async () => {
    const text = await css();
    const pc = media(text, PC).join("\n");
    // The tile is #status's ::after, set before the icon (order); the icon, 28 px in --text-2, is pulled up into its
    // middle: 14 px from the tile's top and bottom (-42 = 14 - 56), and the title 14 px under the tile (28 = 14 + 14).
    expect(rule(pc, ".status::after")).toMatch(
      /content: "";\s*order: -2;\s*width: 56px;\s*height: 56px;\s*border-radius: 16px;\s*background: var\(--fill\);/,
    );
    expect(rule(pc, ".status")).toBe("--s: 28px; --c: var(--text-2); --m: -42px 0 28px;");
    // The phone's icon is 32 px: one size of the strip's cell, which the icon's box and mask both read.
    expect(rule(text, ".status")).toMatch(/^--s: 32px;/);
    expect(rule(text, `${END}::before`)).toMatch(
      /width: var\(--s\);\s*height: var\(--s\);[^}]*mask: var\(--icons\) calc\(var\(--n\) \* var\(--s\) \* -1\) 0 \/ auto var\(--s\) no-repeat;/,
    );
    expect(rule(text, `${END}::before`)).toMatch(
      /order: -1;[^}]*margin: var\(--m, 0 0 16px\);\s*background: var\(--c, var\(--text-3\)\);/,
    );
    expect(rule(pc, ".status span")).toBe("max-width: 36ch; margin-top: 6px; line-height: 22px;");
    expect(rule(pc, ".status span:first-child")).toBe("font: 600 22px/28px var(--font);");
    expect(rule(pc, ".status button")).toBe(
      "display: inline-flex; align-items: center; gap: 8px; min-height: 36px; margin-top: 18px; padding: 0 14px; font: 500 14px/20px var(--font); border-radius: 10px;",
    );
    // The phone keeps its own (9.15 item 11): nothing of these outside the PC block.
    expect(rule(text.replace(media(text, PC)[0]!, ""), ".status::after")).toBe("");
  });

  it("Try again carries the retry icon before its words: rotate-cw, the strip's fourth cell, 16 px, in the button's colour", async () => {
    const text = await css();
    const pc = media(text, PC).join("\n");
    // Only Try again has the R key (status-view.ts), so only it has the icon; Sign in again and Open as member do not.
    const icon = ".status [aria-keyshortcuts]::before";
    expect(rule(pc, icon).replace(/\s+/g, " ")).toBe(
      'content: ""; width: 16px; height: 16px; background: currentColor; -webkit-mask: var(--icons) -48px 0 / auto 16px no-repeat; mask: var(--icons) -48px 0 / auto 16px no-repeat;',
    );
    // The strip's cell 3 (x = 72) is Lucide's rotate-cw.
    expect(text).toContain("transform='translate(72)' d='M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5'");
    // The phone's capsule has none. With forced colours it is drawn in CanvasText, not forced away: that rule names the
    // button too, so it outranks the PC block's (which comes later and would paint the button's own, unforced colour).
    expect(rule(text.replace(media(text, PC)[0]!, ""), icon)).toBe("");
    const forced = media(text, "(forced-colors: active)").join("\n");
    expect(forced).toMatch(
      /\.status button\[aria-keyshortcuts\]::before[^{]*\{\s*forced-color-adjust: none;\s*background: CanvasText;/,
    );
  });

  it("the hint under Try again: hidden on a phone; on a PC window a caption, its key a small key cap", async () => {
    const text = await css();
    const pc = media(text, PC).join("\n");
    // views/status-view.ts draws it with Try again everywhere; only a PC window, which has a keyboard, shows it.
    expect(rule(text.replace(media(text, PC)[0]!, ""), ".status small")).toBe("display: none;");
    expect(rule(pc, ".status small")).toBe("display: block; margin-top: 10px; font: var(--fs-cap);");
    // 18 px high and 20 px wide at least (10 + 2 × 5), on --fill; its words in #status's --text-2.
    expect(rule(pc, ".status kbd")).toBe(
      "display: inline-block; min-width: 10px; padding: 0 5px; border-radius: 5px; font: 500 11px/18px var(--font); background: var(--fill);",
    );
    // Forced colours drop its fill; a border keeps it a key cap.
    expect(rule(media(text, "(forced-colors: active)").join("\n"), ".toast, .back button, .status kbd")).toBe(
      "border: 1px solid;",
    );
  });

  it("the toast at the bottom left, up to 360 px wide (the mockup's 16 px in): the share popover and panel lie on the right", async () => {
    const text = await css();
    expect(rule(media(text, PC).join("\n"), ".toast")).toBe("left: 16px; bottom: 16px; max-width: 360px; margin: 0;");
    // The phone keeps the bottom centre, 12 px in (9.13 item 7); the PC block comes after the toast's own rules, so it
    // wins.
    expect(rule(text, ".toast")).toMatch(
      /left: 12px;\s*right: 12px;\s*bottom: calc\(env\(safe-area-inset-bottom, 0px\) \+ 12px\);[^}]*max-width: 28rem;[^}]*margin: 0 auto;/,
    );
    expect(text.indexOf(`@media ${PC}`)).toBeGreaterThan(text.indexOf(".toast {"));
  });

  it("forced colours draw the end screen's icon in CanvasText: the forced rule is as specific as the icon's own, and later", async () => {
    const text = await css();
    const forced = media(text, "(forced-colors: active)").join("\n");
    // The icon's rule is (0,2,2) in section 3; the forced block (section 6) comes after it, so equal specificity wins.
    expect(forced).toMatch(
      /\[data-state\] \.status:has\(> span\)::before[^{]*\{\s*forced-color-adjust: none;\s*background: CanvasText;/,
    );
    expect(text.indexOf("@media (forced-colors: active)")).toBeGreaterThan(text.indexOf(`${END}::before`));
  });

  it("the tile rises in with the rest of the screen", async () => {
    expect(rule(await css(), ".status::before, .status::after, .status > *")).toBe(
      "animation: rise var(--t-end) var(--ease-out) backwards;",
    );
  });

  it("hover only where a pointer hovers: every :hover sits in @media (hover: hover), and each control of the chrome has one", async () => {
    const text = await css();
    const hover = media(text, "(hover: hover)").join("\n");
    let rest = text;
    for (const b of media(text, "(hover: hover)")) rest = rest.replace(b, "");
    expect(rest).not.toMatch(/:hover/);
    // The pill and the share trigger: the float material turns solid; the accent buttons lighten a little toward the
    // page (the mockup's 84 %); the toast's close darkens its fill.
    expect(rule(hover, ".back button:hover, :is(.share, .copy):hover::before")).toBe("background: var(--float-solid);");
    expect(rule(hover, ".toast .act:not(:disabled):hover, .status button:hover")).toBe(
      "background: color-mix(in srgb, var(--accent-fill) 84%, var(--bg));",
    );
    expect(rule(hover, ".toast .x:hover")).toBe("background: var(--fill-2);");
  });
});
