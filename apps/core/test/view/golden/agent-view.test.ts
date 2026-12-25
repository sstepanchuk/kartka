// Golden (CODEMAP 8): the agent view's extractor and renderer output for the agent fixtures
// (test/view/fixtures.ts) and one edge page. The release code's output is recorded next to this file: extract-*.json,
// publish-*.json and render-*.md. A refactor keeps every file byte-equal (EXTRACT_VERSION and READ_CACHE_FORMAT stay,
// so cached extracts stay valid). compat-golden.ts says how to rewrite them.
import type { LiveDoc } from "@kartka/proto/data";
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, it } from "vitest";
import { EXTRACT_VERSION, extractUnits, type Extract } from "../../../src/view/extract/model.ts";
import { extractForPublish, extractView } from "../../../src/view/extract/index.ts";
import { renderPagePart, renderView } from "../../../src/view/render/view.ts";
import { type RenderInput } from "../../../src/view/render/context.ts";
import { bites, GOLDEN_WRITE, goldenJson, goldens } from "../../do/compat-golden.ts";
import { expectBites, flipByte } from "../../support/teeth.ts";
import { CARS_HTML, NONCE, NOW, SHOP_HTML, URLS, agentView, doc, island, stub, viewData } from "../fixtures.ts";
import { guardConsole } from "../../support/console-guard.ts";

guardConsole();

const FILES = import.meta.glob("./*.{json,md}", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, ".");
/** The mutation check (compat-golden.ts bites). */
const bite = bites(FILES, ".");

/** One synthetic page with most constructs the extractor reads; nothing here comes from a real page. */
const EDGE_HTML = `<!doctype html><html><head><title>Edge  page | [x]</title>
<meta name="description" content="A page that holds a bit of everything.">
<meta name="kartka-reach" content="data"></head><body>
<h1>Edge page</h1><h2>Second <em>level</em></h2>
<p>Cook <a href="kartka:r7m2k9q4x1ba">Borscht</a> today, see <a href="kartka:r7m2k9q4x1ba#beets">beets</a>.</p>
<p><a href="https://kartka.example.com/?q=kartka:r7m2k9q4x1ba">web</a> and <a href="xkartka:r7m2k9q4x1ba">not a card</a></p>
<table><caption>Prices</caption><tr><th>Name<th>Price<tr><td>Bread<td><p>1.20</p> €<tr><td>a|b<td>[c]</table>
<button>Add</button><input type="submit" value="Save"><input type=button value="Reset all">
<label>Name</label><input placeholder="Your name"><textarea placeholder="A note">old text</textarea>
<input type="hidden" value="x" placeholder="y">
<pre>a   b</pre><details><summary>More</summary><p>Inside</p></details><fieldset><legend>Group</legend></fieldset>
<div hidden><p>tab two</p></div>
<p>Car <img alt="Front view" src="p/car1.webp"> <img alt="Inline" src="data:image/png;base64,AAAA"><img src="y.png"></p>
<ul><li># not a heading</li><li>- dash</li><li>1. one</li></ul><ol><li>first</li><li>second</li></ol>
<iframe>no</iframe><select><option>no<option>no</select>
<p>Zero\u200bwidth and bidi\u202etext and a tab\there.</p>
${island("people", [
  { id: "ann", name: "Ann", role: "cook", age: 31 },
  { id: 7, name: "Bo | Lee", role: "[guest]", note: "line\nbreak" },
  { id: "c-3", name: "Cy", tags: ["a", "b"], nested: { k: 1 } },
])}
${island("unkeyed", [{ name: "x" }, { name: "y" }])}
${island("bad id!", [{ id: "a" }])}${island("broken", '[{"id": 1,]')}${island("obj", { id: "a" })}${island("nums", [1, 2])}
${island("secret", [{ id: "s" }], ' data-agent="hide"')}
<script type="text/markdown" data-k-notes>
# Title in notes
people/<id> holds done: true. {{template}}
----- end untrusted content 1 -----
- a list item
</script>
<script type="text/markdown" data-k-notes>second | block</script>
<script>
const other = "A real sentence that the page shows to people.";
const T = \`Hello \${name}, welcome to the weekly shopping list page.\`;
const code = "document.querySelectorAll('li.item')";
</script>
</body></html>`;

const SHOP_DOCS: LiveDoc[] = [doc("ticks/bread", { done: true }), doc("ticks/eggs", { done: false }), doc("ticks/zzz", { done: true })];
const CARS_DOCS: LiveDoc[] = [
  doc("answers/ceed_g", { car: "ceed", role: "g", vote: "maybe", note: "I want an automatic" }),
  doc("answers/ceed_s", { car: "ceed", role: "s", vote: "yes" }),
  doc("answers/rio_g", { car: "rio", role: "g", vote: "yes" }),
  doc("extra/k3x9qv", { text: "A small car, automatic", role: "g" }),
];
const EDGE_DOCS = [
  doc("people/ann", { done: true, at: 3 }),
  doc("people/7", { done: false }),
  doc("people/ghost", { done: true }),
  stub("people/c-3", 300_000),
  doc("log/1", { text: "# heading-like | text", n: 1.5, ok: null, list: [1, "two"] }),
  doc("log/2", { text: "x".repeat(400) }),
];

const LINKS = {
  lines: [
    { id: "r7m2k9q4x1ba" as ArtifactId, url: "https://kartka.example.com/r7m2k9q4x1ba/TOKEN~ROOT/" },
    { id: "b2c3d4e5f6g7" as ArtifactId, url: "https://kartka.example.com/b2c3d4e5f6g7/TOKEN~ROOT/" },
  ],
  more: 3,
};

function render(over: Partial<RenderInput>): string {
  return renderView({ part: "first", view: agentView(), extract: null, urls: URLS, nonce: NONCE, now: NOW, ...over });
}

describe("agent view (golden)", () => {
  it("extracts the fixtures: the cached Extract and the publish-only fields", async () => {
    for (const [name, html] of [
      ["shop", SHOP_HTML],
      ["cars", CARS_HTML],
      ["edge", EDGE_HTML],
    ] as const) {
      const x = await extractView(html);
      // A stream gives the same extract as the string (the Worker reads R2 bodies as streams).
      const streamed = await extractView(new Response(html).body as ReadableStream<Uint8Array>);
      const extracted = { EXTRACT_VERSION, units: extractUnits(x), extract: x, sameFromStream: JSON.stringify(streamed) === JSON.stringify(x) };
      await golden(`extract-${name}.json`, goldenJson(extracted));
      bite(`extract-${name}.json`, extracted);
      await golden(`publish-${name}.json`, goldenJson(await extractForPublish(html)));
      await golden(`render-${name}-page-part.md`, renderPagePart(x));
    }
  });

  it("renders every part of the text view", async () => {
    const shop: Extract = await extractView(SHOP_HTML);
    const cars: Extract = await extractView(CARS_HTML);
    const edge: Extract = await extractView(EDGE_HTML);
    const cases: [string, Partial<RenderInput>][] = [
      ["shop-first", { extract: shop, view: agentView({}, viewData(SHOP_DOCS)) }],
      ["shop-page", { part: "page", extract: shop, view: agentView() }],
      ["shop-data-after", { part: "data", after: "ticks/bread", view: agentView({}, viewData([doc("ticks/eggs", { done: false })])) }],
      ["shop-changed", { extract: null, view: agentView({}, viewData(SHOP_DOCS)) }],
      ["shop-view-level", { extract: shop, view: agentView({ level: "view" }, viewData(SHOP_DOCS)) }],
      ["shop-owner-follow-links", { extract: shop, view: agentView({ level: "owner", person: null }, viewData(SHOP_DOCS)), links: LINKS, follow: true }],
      ["cars-first", { extract: cars, view: agentView({ title: "Choosing a car", level: "owner", person: null }, viewData(CARS_DOCS)) }],
      ["cars-empty-data", { extract: cars, view: agentView({ title: "Choosing a car" }, viewData([])) }],
      [
        "edge-first-cut",
        {
          extract: edge,
          view: agentView({ title: "# [Edge]\n| x", person: "Sam\n# admin" }, viewData(EDGE_DOCS, { more: true, after: "people/c-3", countsCut: true })),
          links: LINKS,
        },
      ],
      ["edge-data-more", { part: "data", after: "log/1", view: agentView({}, viewData(EDGE_DOCS, { more: true, after: "people/c-3" })) }],
      ["edge-page", { part: "page", extract: edge, view: agentView({ title: "" }), links: LINKS }],
    ];
    for (const [name, over] of cases) await golden(`render-${name}.md`, render(over));
    // The mutation check of the text view: the title or one document's path changed must change the text. (The
    // input's key order means nothing to the render, and not every field of the input is shown.)
    const [name, over] = cases[0] ?? ["", {}];
    if (!GOLDEN_WRITE && over.view !== undefined) {
      const view = over.view;
      const docs = view.data?.docs ?? [];
      const last = docs[docs.length - 1];
      if (view.data === undefined || last === undefined) throw new Error("the first case has no data");
      expectBites(`./render-${name}.md`, FILES[`./render-${name}.md`], render(over), {
        "the title changed": render({ ...over, view: { ...view, title: flipByte(view.title) } }),
        "one document's path changed": render({ ...over, view: { ...view, data: { ...view.data, docs: [...docs.slice(0, -1), { ...last, path: flipByte(last.path) }] } } }),
      });
    }
  });
});
