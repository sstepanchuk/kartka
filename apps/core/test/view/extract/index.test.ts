// The extract's entry points (view/extract/index.ts): the input caps, the publish extract (the inline scripts,
// view/extract/scripts.ts) and the units of content_dropped (ARCHITECTURE 9.10 step 6).
import { describe, expect, it } from "vitest";
import { EXTRACT_LIMITS, extractUnits } from "../../../src/view/extract/model.ts";
import { extractForPublish, extractView } from "../../../src/view/extract/index.ts";
import { SHOP_HTML, island, lines } from "../fixtures.ts";

describe("extractView: caps and input", () => {
  it("page text: at most 7,000 characters of lines; lineTotal counts every line; a line stops at 1,000", async () => {
    const html = Array.from({ length: 400 }, (_, i) => `<p>line ${i} ${"x".repeat(30)}</p>`).join("");
    const x = await extractView(`<p>${"y".repeat(1_500)}</p>${html}`);
    expect(x.lineTotal).toBe(401);
    expect(x.lines[0]).toBe(`${"y".repeat(1_000)}…`);
    expect(x.lines.reduce((n, l) => n + l.length + 1, 0)).toBeLessThanOrEqual(EXTRACT_LIMITS.textChars);
    expect(x.lines.length).toBeLessThan(401);
    expect(x.lines.at(-1)).toMatch(/^line \d+ x+$/);
  });

  it("reads at most 2 MiB of input", async () => {
    const pad = `<!--${"z".repeat(EXTRACT_LIMITS.inputBytes)}-->`;
    expect(await lines(`<p>before</p>${pad}<p>after</p>`)).toEqual(["before"]);
  });

  it("a stream split inside a reference, an island and a multi-byte character reads as a whole", async () => {
    const html = `<p>A &amp; B — Ж</p>${island("s", [{ id: "a", name: "Ünï" }])}`;
    const bytes = new TextEncoder().encode(html);
    const enc = (s: string): number => new TextEncoder().encode(s).length;
    // Inside "&amp;", inside the 3-byte "—", and inside the island's JSON (its multi-byte "Ünï").
    const at = [html.indexOf("&amp;") + 2, enc(html.slice(0, html.indexOf("—"))) + 1, bytes.length - 18];
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        let from = 0;
        for (const to of at) {
          c.enqueue(bytes.subarray(from, to));
          from = to;
        }
        c.enqueue(bytes.subarray(from));
        c.close();
      },
    });
    const x = await extractView(stream);
    expect(x.lines).toEqual(["A & B — Ж"]);
    expect(x.islands[0]?.rows).toEqual([["Ünï"]]);
  });

  it("a 2 MB script and 2 MB of markup: pass 1 empties the script, and the markup keeps to the line caps", async () => {
    const line = "for(let i=0;i<n;i++){if(a[i]<b[i])c+=a[i]<<1;}\n";
    const js = line.repeat(Math.floor((EXTRACT_LIMITS.inputBytes - 100) / line.length));
    const scripted = `<p>hello</p><script>${js}</script><p>bye</p>`;
    expect(await lines(scripted)).toEqual(["hello", "bye"]);
    const markup = `<ul>${"<li>item <b>x</b> <a href='https://kartka.example.com/a'>link</a></li>".repeat(28_000)}</ul>`;
    const cards = `<main>${'<div class="card"><div class="name">Kia</div><div class="price">14 500 €</div></div>'.repeat(25_000)}</main>`;
    const x = await extractView(markup);
    expect(x.lineTotal).toBe(1);
    const y = await extractView(cards);
    expect(y.lines[0]?.startsWith("Kia 14 500 € Kia 14 500 €")).toBe(true);
    await extractForPublish(scripted);
  }, 30_000);
});

describe("extractForPublish", () => {
  it("raw lines, island strings, prose literals, inline media", async () => {
    const p = await extractForPublish(SHOP_HTML);
    expect(p.view).toEqual(await extractView(SHOP_HTML));
    expect(p.rawLines).toEqual([
      "Weekly shopping",
      "Prices from the shop's site, as of 20.12. Help (https://kartka.example.com/help)",
      "Hide bought items",
    ]);
    expect(p.islandStrings).toEqual(["Milk, 1 l", "Eggs, 10", "free range | large"]);
    expect(p.scriptLiterals).toEqual([]);
    expect(p.inlineMedia).toBe(false);
  });

  it("prose literals: strings and template pieces of 20+ characters, 2+ spaces, half letters; no comments or regexes", async () => {
    const js = String.raw`
      // "This comment string is long enough to count as prose text"
      /* 'Neither does this block comment with plenty of words in it' */
      const re = /"[^"]*" and 'quoted text that is not a string at all'/g;
      const half = total / 2; const other = "A real sentence that the page shows to people.";
      const T = ${"`"}Hello ${"${"}name${"}"}, welcome to the weekly shopping list page.${"`"};
      const code = "document.querySelectorAll('li.item')";
      const short = "too short text";
      const esc = 'Tab\tand\nnewline in a sentence with words';
      const nested = ${"`"}outer ${"${"}${"`"}inner template piece with enough words${"`"}${"}"} done${"`"};
    `;
    const p = await extractForPublish(
      `<script>${js}</script><script type="application/json" id="d">["Island text is not a script literal at all"]</script><script src="app.js">"External script body is ignored by browsers too"</script>`,
    );
    expect(p.scriptLiterals).toEqual([
      "A real sentence that the page shows to people.",
      ", welcome to the weekly shopping list page.",
      "Tab and newline in a sentence with words",
      "inner template piece with enough words",
    ]);
  });

  it("reach: the first kartka-reach meta, its name without case, its content trimmed and lower-cased; else null", async () => {
    const reach = async (head: string) =>
      (await extractForPublish(`<html><head>${head}</head><body><p>x</p></body></html>`)).reach;
    expect(await reach(`<meta name="kartka-reach" content="view">`)).toBe("view");
    expect(await reach(`<meta name="description" content="d"><meta name=" Kartka-Reach " content=" DATA ">`)).toBe(
      "data",
    );
    // The first one counts, also when it is not valid; a reference is not decoded.
    expect(await reach(`<meta name="kartka-reach" content="all"><meta name="kartka-reach" content="view">`)).toBeNull();
    expect(await reach(`<meta name="kartka-reach" content="&#118;iew">`)).toBeNull();
    expect(await reach(`<meta name="kartka-reach">`)).toBeNull();
    expect(await reach(`<meta name="kartka-reach-x" content="view">`)).toBeNull();
    expect(await reach(``)).toBeNull();
    // Inside a skipped element it is gone with that element.
    expect(await reach(`<template><meta name="kartka-reach" content="view"></template>`)).toBeNull();
    // A reach meta before the description does not hide it; the view extract never holds the reach.
    const p = await extractForPublish(
      `<html><head><meta name="kartka-reach" content="view"><meta name="description" content="Recipes"></head></html>`,
    );
    expect(p.reach).toBe("view");
    expect(p.view.description).toBe("Recipes");
    expect(p.view).not.toHaveProperty("reach");
  });

  it("inline media: a data: URL or a base64 run of 32 KB in an inline script", async () => {
    const small = await extractForPublish(`<script>const a = "${"QUJD".repeat(100)}";</script>`);
    expect(small.inlineMedia).toBe(false);
    const run = await extractForPublish(`<script>const a = "${"QUJD".repeat(8_192)}";</script>`);
    expect(run.inlineMedia).toBe(true);
    const url = await extractForPublish(`<script>img.src = "data:image/webp;base64,AAAA";</script>`);
    expect(url.inlineMedia).toBe(true);
    const json = await extractForPublish(
      `<script type="application/json" id="x">["data:image/png;base64,AAAA"]</script>`,
    );
    expect(json.inlineMedia).toBe(false);
    const attr = await extractForPublish(
      `<img alt="a" src="data:image/png;base64,AAAA"><script>let data = {data: 1};</script>`,
    );
    expect(attr.inlineMedia).toBe(false);
  });
});

describe("extractUnits", () => {
  it("page lines plus all island rows", async () => {
    const x = await extractView(
      `<p>a</p><p>b</p>${island(
        "i",
        Array.from({ length: 250 }, (_, k) => ({ id: `r${k}` })),
      )}`,
    );
    expect(extractUnits(x)).toBe(2 + 250);
  });
});
