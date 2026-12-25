// view/feedback.ts: the agent_view field of kartka_publish and kartka_edit (ARCHITECTURE 7). Each
// code at its threshold, the `{{` refusal, the orphan_state trigger and rule, the order and cap of the warnings, the
// preview cut, what the minimal field keeps (viewAnswer), and the size bound of the whole field.
import { describe, expect, it } from "vitest";
import { extractForPublish, extractView } from "../../src/view/extract/index.ts";
import { extractUnits, type Extract, type ExtractIsland } from "../../src/view/extract/model.ts";
import {
  AGENT_FIX,
  AGENT_WARNINGS_MAX,
  feedback,
  hasRoom,
  linkWarnings,
  needsOrphanCheck,
  notesTemplateError,
  orphanWarning,
  PREVIEW_MAX_CHARS,
  VIEW_CHANGED_SHARE,
  viewAnswer,
  withWarning,
  type AgentViewFeedback,
  type AgentWarning,
  type AgentWarningCode,
  type LinkCheck,
} from "../../src/view/feedback.ts";
import { renderPagePart } from "../../src/view/render/view.ts";
import { guideText } from "../../src/mcp/guide.ts";
import { CARS_HTML, SHOP_HTML, doc, island, stub, viewData } from "./fixtures.ts";

const enc = new TextEncoder();
const HEAD = `<!doctype html><html><head><title>T</title><meta name="description" content="A test page."></head><body>`;
const page = (body: string, head = HEAD): string => `${head}${body}</body></html>`;
const codes = (fb: AgentViewFeedback): AgentWarningCode[] => fb.warnings.map((w) => w.code);
const run = async (html: string, prev: Extract | null = null): Promise<AgentViewFeedback> =>
  feedback(await extractForPublish(html), prev);
/** A prose literal of exactly `n` characters: words and spaces only. */
const prose = (n: number): string => `${"word ".repeat(Math.ceil(n / 5))}`.slice(0, n - 1) + "x";
const items = (n: number): string => `<ul>${Array.from({ length: n }, (_, i) => `<li>Item ${i}</li>`).join("")}</ul>`;

describe("fixed sentences", () => {
  it("each fix is at most 140 bytes, one per code", () => {
    expect(Object.keys(AGENT_FIX)).toHaveLength(12);
    for (const [code, fix] of Object.entries(AGENT_FIX))
      expect(enc.encode(fix).byteLength, code).toBeLessThanOrEqual(140);
  });
});

describe("notesTemplateError", () => {
  it("refuses {{ inside a notes block only", async () => {
    const bad = await extractForPublish(page(`<script type="text/markdown" data-k-notes>Row {{name}}</script>`));
    expect(notesTemplateError(bad)).toBe("Notes are not a template: remove {{ from the data-k-notes block.");
    const two = await extractForPublish(
      page(`<script type="text/markdown" data-k-notes>a</script><script type="text/markdown" data-k-notes>{{</script>`),
    );
    expect(notesTemplateError(two)).not.toBeNull();
    const elsewhere = await extractForPublish(page(`<p>{{ not notes }}</p><script>const t = "{{x}}";</script>`));
    expect(notesTemplateError(elsewhere)).toBeNull();
    expect(
      notesTemplateError(await extractForPublish(page(`<script type="text/markdown" data-k-notes>{ x }</script>`))),
    ).toBeNull();
  });
});

describe("feedback: a clean page", () => {
  it("the shopping list has no warnings; chars and preview come from the page part", async () => {
    const x = await extractForPublish(SHOP_HTML);
    const fb = feedback(x, null);
    const part = renderPagePart(x.view);
    // No previous extract: changed, so the answer would show the preview.
    expect(fb).toMatchObject({ chars: part.length, warnings: [], changed: true });
    expect(part.startsWith(fb.preview)).toBe(true);
    expect(fb.preview.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
  });

  it("the guide's example passes the lint: a keyed island, notes, no warning", async () => {
    const m = /```html\n([\s\S]*?)```/.exec(guideText());
    expect(m).not.toBeNull();
    const html = page(`<h1>Shopping</h1>\n${m?.[1] ?? ""}`);
    const x = await extractForPublish(html);
    expect(x.view.islands.map((i) => [i.id, i.keyed, i.allIds])).toEqual([["items", true, ["bread", "milk"]]]);
    expect(x.view.notes).toContain("ticks/");
    expect(notesTemplateError(x)).toBeNull();
    expect(feedback(x, null).warnings).toEqual([]);
  });
});

describe("feedback: each code at its threshold", () => {
  it("island_invalid names the island; a hidden island is not checked", async () => {
    const fb = await run(page(island("broken", '[{"id":1,}]')));
    expect(fb.warnings).toEqual([{ code: "island_invalid", where: "broken", fix: AGENT_FIX.island_invalid }]);
    expect(codes(await run(page(island("broken", "[{", ' data-agent="hide"'))))).toEqual([]);
  });

  it("island_shape: not rows, empty, a bad id, too large, the 9th island", async () => {
    expect((await run(page(island("obj", { a: 1 })))).warnings[0]).toMatchObject({
      code: "island_shape",
      where: "obj",
    });
    expect((await run(page(island("empty", [])))).warnings[0]).toMatchObject({ code: "island_shape", where: "empty" });
    expect((await run(page(island("bad id", [{ id: "a" }])))).warnings[0]).toMatchObject({
      code: "island_shape",
      where: "bad id",
    });
    const big = [{ id: "a", text: "x".repeat(256 * 1024) }];
    expect(await run(page(island("big", big)))).toMatchObject({ warnings: [{ code: "island_shape", where: "big" }] });
    const nine = Array.from({ length: 9 }, (_, i) => island(`i${i}`, [{ id: "a" }])).join("");
    expect((await run(page(nine))).warnings).toEqual([
      { code: "island_shape", where: "i8", fix: AGENT_FIX.island_shape },
    ]);
    const eight = Array.from({ length: 8 }, (_, i) => island(`i${i}`, [{ id: "a" }])).join("");
    expect(codes(await run(page(eight)))).toEqual([]);
  });

  it("island_ids: a row without an id, a repeated id, an id that is not a string or a finite number", async () => {
    for (const rows of [[{ id: "a" }, { name: "b" }], [{ id: "a" }, { id: "a" }], [{ id: { x: 1 } }], [{ id: true }]]) {
      expect((await run(page(island("rows", rows)))).warnings, JSON.stringify(rows)).toEqual([
        { code: "island_ids", where: "rows", fix: AGENT_FIX.island_ids },
      ]);
    }
    // Numbers and strings are ids; a row past the table cut still counts.
    expect(codes(await run(page(island("rows", [{ id: 1 }, { id: "2" }, { id: 3.5 }]))))).toEqual([]);
    const many = Array.from({ length: 300 }, (_, i) => ({ id: `r${i}` }));
    expect(codes(await run(page(island("rows", [...many, { name: "no id" }]))))).toEqual(["island_ids"]);
  });

  it("content_in_script: prose literals of 1,000+ characters and at least the page part", async () => {
    const lits = (n: number, each = 100): string =>
      `<script>const t = [${Array.from({ length: n }, () => JSON.stringify(prose(each))).join(",")}];</script>`;
    const at = await extractForPublish(page(`<p>Hi</p>${lits(10)}`));
    expect(at.scriptLiterals.reduce((n, s) => n + s.length, 0)).toBe(1_000);
    expect(codes(feedback(at, null))).toEqual(["content_in_script"]);
    const under = await extractForPublish(
      page(`<p>Hi</p>${lits(9)}${`<script>const u = ${JSON.stringify(prose(99))};</script>`}`),
    );
    expect(under.scriptLiterals.reduce((n, s) => n + s.length, 0)).toBe(999);
    expect(codes(feedback(under, null))).toEqual([]);
    // The page part is longer than the literals: the text is in HTML too.
    const prosePage = `<p>${prose(1_500)}</p>`;
    expect(codes(await run(page(`${prosePage}${lits(10)}`)))).toEqual([]);
    // Comments are not literals.
    expect(codes(await run(page(`<p>Hi</p><script>/* ${prose(2_000)} */ // ${prose(500)}\n</script>`)))).toEqual([]);
  });

  it("content_duplicated: 5 island values also in the page text or equal to a prose literal", async () => {
    const names = ["Brown bread", "Whole milk 1 l", "Eggs, ten pack", "Green apples", "Hard cheese"];
    const rows = names.map((name, i) => ({ id: `r${i}`, name }));
    const html = (k: number): string =>
      page(
        `${island("items", rows)}<ul>${names
          .slice(0, k)
          .map((n) => `<li>${n}</li>`)
          .join("")}</ul>`,
      );
    expect(codes(await run(html(5)))).toEqual(["content_duplicated"]);
    expect(codes(await run(html(4)))).toEqual([]);
    // A substring of a longer line counts; whitespace in the island is collapsed first.
    const spaced = rows.map((r) => ({ ...r, name: r.name.replace(" ", "\n  ") }));
    expect(codes(await run(page(`${island("items", spaced)}<p>${names.join(" and ")}.</p>`)))).toEqual([
      "content_duplicated",
    ]);
    // Values shorter than 8 characters do not count.
    const short = ["Milk", "Eggs", "Bread", "Tea", "Rice"];
    expect(
      codes(
        await run(
          page(
            `${island(
              "items",
              short.map((name, i) => ({ id: `s${i}`, name })),
            )}<p>${short.join(" ")}</p>`,
          ),
        ),
      ),
    ).toEqual([]);
    // Equal to prose literals of a script.
    const phrases = [
      "the first long item name",
      "the second long item name",
      "the third long item name",
      "the fourth long item name",
      "the fifth long item name",
    ];
    const lit = `<script>const x = ${JSON.stringify(phrases)};</script>`;
    const prosy = phrases.map((name, i) => ({ id: `p${i}`, name }));
    expect(codes(await run(page(`<p>List</p>${island("items", prosy)}${lit}`)))).toEqual(["content_duplicated"]);
  });

  it("content_dropped: 10+ units before and fewer than 80 % now; skipped without the previous extract", async () => {
    const prev = await extractView(page(items(10)));
    expect(extractUnits(prev)).toBe(10);
    expect(codes(await run(page(items(7)), prev))).toEqual(["content_dropped"]);
    expect(codes(await run(page(items(8)), prev))).toEqual([]);
    expect(codes(await run(page(items(7)), null))).toEqual([]);
    // Island rows are units too: the list moved into an island is not a drop.
    const moved = page(
      island(
        "items",
        Array.from({ length: 10 }, (_, i) => ({ id: `i${i}`, name: `Item ${i}` })),
      ),
    );
    expect(codes(await run(moved, prev))).toEqual([]);
    const small = await extractView(page(items(9)));
    expect(codes(await run(page(items(1)), small))).toEqual([]);
  });

  it("no_description: missing, empty or blank content", async () => {
    const head = (meta: string): string => `<!doctype html><html><head><title>T</title>${meta}</head><body>`;
    for (const meta of [
      "",
      '<meta name="description">',
      '<meta name="description" content="">',
      '<meta name="description" content="  ">',
    ]) {
      expect(codes(await run(page("<p>Hi</p>", head(meta)))), meta).toEqual(["no_description"]);
    }
    expect(codes(await run(page("<p>Hi</p>", head('<meta name="Description" content="Shop list">'))))).toEqual([]);
  });

  it("inline_media: a data: URL or a 32 KB base64 run in an inline script", async () => {
    expect(codes(await run(page(`<script>img.src = "data:image/png;base64,iVBORw0KGgo=";</script>`)))).toEqual([
      "inline_media",
    ]);
    expect(codes(await run(page(`<script>const b = "${"QUJD".repeat(8 * 1024)}";</script>`)))).toEqual([
      "inline_media",
    ]);
    expect(
      codes(await run(page(`<img src="p/cat.webp" alt="Cat"><script>const b = "${"QUJD".repeat(100)}";</script>`))),
    ).toEqual([]);
  });
});

describe("warnings: order, cap, where", () => {
  const worst = (): string => {
    const id = (c: string): string => c.repeat(64);
    const names = Array.from({ length: 5 }, (_, i) => `Позиція номер ${i} з довгою назвою`);
    const literals = Array.from({ length: 30 }, () => JSON.stringify(`${"слово ".repeat(40)}кінець`));
    return (
      `<!doctype html><html><head><title>T</title></head><body><p>${"ж".repeat(3_000)}</p>` +
      `<ul>${names.map((n) => `<li>${n}</li>`).join("")}</ul>` +
      island(id("a"), "[{") +
      island(id("b"), { not: "rows" }) +
      island(
        id("c"),
        names.map((name) => ({ name })),
      ) +
      `<script>const t = [${literals.join(",")}]; img.src = "data:image/png;base64,iVBORw0KGgo=";</script></body></html>`
    );
  };

  it("seven codes fire: the first six in table order stay, each `where` at most 64 characters", async () => {
    const fb = await run(worst());
    expect(codes(fb)).toEqual([
      "island_invalid",
      "island_shape",
      "island_ids",
      "content_in_script",
      "content_duplicated",
      "no_description",
    ]);
    expect(fb.warnings.map((w) => w.where)).toEqual([
      "a".repeat(64),
      "b".repeat(64),
      "c".repeat(64),
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("withWarning inserts in table order and keeps six; hasRoom tells whether a check is worth a request", async () => {
    const w = (code: AgentWarningCode): AgentWarning => ({ code, fix: AGENT_FIX[code] });
    const fb: AgentViewFeedback = {
      chars: 1,
      preview: "",
      warnings: [w("island_ids"), w("no_description")],
      changed: false,
    };
    expect(codes(withWarning(fb, w("orphan_state")))).toEqual(["island_ids", "orphan_state", "no_description"]);
    expect(withWarning(fb, w("island_ids"))).toBe(fb);
    const six: AgentViewFeedback = {
      ...fb,
      warnings: (
        [
          "island_invalid",
          "island_shape",
          "island_ids",
          "content_in_script",
          "content_duplicated",
          "no_description",
        ] as const
      ).map(w),
    };
    expect(hasRoom(six, "orphan_state")).toBe(true);
    expect(codes(withWarning(six, w("orphan_state")))).toEqual([
      "island_invalid",
      "island_shape",
      "island_ids",
      "content_in_script",
      "content_duplicated",
      "orphan_state",
    ]);
    const full: AgentViewFeedback = {
      ...fb,
      warnings: (
        [
          "island_invalid",
          "island_shape",
          "island_ids",
          "content_in_script",
          "content_duplicated",
          "content_dropped",
        ] as const
      ).map(w),
    };
    expect(hasRoom(full, "orphan_state")).toBe(false);
    expect(withWarning(full, w("orphan_state")).warnings).toEqual(full.warnings);
    expect(AGENT_WARNINGS_MAX).toBe(6);
  });
});

describe("linkWarnings (links between cards, ARCHITECTURE 4.11 and 7)", () => {
  const A = "aaaaaaaaaaaa" as LinkCheck["id"];
  const B = "bbbbbbbbbbbb" as LinkCheck["id"];
  const C = "cccccccccccc" as LinkCheck["id"];

  it("each code once, in table order, `where` the first id in link order that has it; ok gives nothing", () => {
    expect(linkWarnings([])).toEqual([]);
    expect(linkWarnings([{ id: A, state: "ok" }])).toEqual([]);
    const checks: LinkCheck[] = [
      { id: A, state: "not_reachable" },
      { id: B, state: "not_yours" },
      { id: B, state: "not_reachable" },
      { id: C, state: "unknown" },
      { id: A, state: "unknown" },
    ];
    expect(linkWarnings(checks)).toEqual([
      { code: "unknown_card", where: C, fix: AGENT_FIX.unknown_card },
      { code: "not_yours", where: B, fix: AGENT_FIX.not_yours },
      { code: "not_reachable", where: A, fix: AGENT_FIX.not_reachable },
    ]);
  });

  it("they come after every other code: with six others they drop first", () => {
    const w = (code: AgentWarningCode): AgentWarning => ({ code, fix: AGENT_FIX[code] });
    const five: AgentViewFeedback = {
      chars: 1,
      preview: "",
      changed: false,
      warnings: (["island_invalid", "island_shape", "island_ids", "content_in_script", "no_description"] as const).map(
        w,
      ),
    };
    let fb = five;
    for (const x of linkWarnings([
      { id: A, state: "unknown" },
      { id: B, state: "not_reachable" },
    ]))
      fb = withWarning(fb, x);
    expect(codes(fb)).toEqual([
      "island_invalid",
      "island_shape",
      "island_ids",
      "content_in_script",
      "no_description",
      "unknown_card",
    ]);
    expect(fb.warnings.at(-1)?.where).toBe(A);
  });
});

describe("preview", () => {
  it("cut at the last line end within 300 characters; one long line at 300, never inside a surrogate pair", async () => {
    const x = await extractForPublish(page(items(200)));
    const part = renderPagePart(x.view);
    const fb = feedback(x, null);
    expect(part.length).toBeGreaterThan(PREVIEW_MAX_CHARS);
    expect(fb.preview.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
    expect(part.startsWith(`${fb.preview}\n`)).toBe(true);
    expect(fb.preview.length).toBeGreaterThan(PREVIEW_MAX_CHARS - 20);
    // One long line: the page text has a single line, cut by the extractor at 1,000 characters.
    const long = feedback(await extractForPublish(page(`<p>${"😀".repeat(900)}</p>`, "<!doctype html><body>")), null);
    expect(long.preview.length).toBeLessThanOrEqual(PREVIEW_MAX_CHARS);
    expect(long.preview.length).toBeGreaterThan(PREVIEW_MAX_CHARS - 20);
    const last = long.preview.charCodeAt(long.preview.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });
});

describe("viewAnswer: only what has something to say", () => {
  const w = (code: AgentWarningCode): AgentWarning => ({ code, fix: AGENT_FIX[code] });
  const fb = (over: Partial<AgentViewFeedback> = {}): AgentViewFeedback => ({
    chars: 40,
    warnings: [],
    preview: "## Page text",
    changed: false,
    ...over,
  });

  it("no warning and no change: no field; a changed page part (a create, an unknown previous extract): the preview alone", () => {
    expect(viewAnswer(fb())).toBeUndefined();
    expect(viewAnswer(fb({ changed: true }))).toEqual({ preview: "## Page text" });
  });

  it("warnings come alone; chars only next to content_in_script or content_dropped", () => {
    expect(viewAnswer(fb({ warnings: [w("no_description")] }))).toEqual({ warnings: [w("no_description")] });
    expect(viewAnswer(fb({ warnings: [w("island_ids")], changed: true }))).toEqual({
      warnings: [w("island_ids")],
      preview: "## Page text",
    });
    for (const code of ["content_in_script", "content_dropped"] as const) {
      expect(viewAnswer(fb({ warnings: [w(code)] }))).toEqual({ chars: 40, warnings: [w(code)] });
    }
  });

  it("changed: the page part's length moved by 20 % of the previous one; an unknown previous extract is a change", async () => {
    const prev = await extractView(page(items(10)));
    const was = renderPagePart(prev).length;
    expect(VIEW_CHANGED_SHARE).toBe(0.2);
    expect((await run(page(items(10)), prev)).changed).toBe(false);
    expect((await run(page(items(10)), null)).changed).toBe(true);
    // One more item adds a short line, under 20 %; four more pass it.
    const one = await run(page(items(11)), prev);
    expect(Math.abs(one.chars - was)).toBeLessThan(was * VIEW_CHANGED_SHARE);
    expect(one.changed).toBe(false);
    const four = await run(page(items(14)), prev);
    expect(four.chars - was).toBeGreaterThanOrEqual(was * VIEW_CHANGED_SHARE);
    expect(four.changed).toBe(true);
    expect((await run(page(items(4)), prev)).changed).toBe(true);
  });
});

describe("the size of agent_view", () => {
  /**
   * The measured worst case plus the 71 B of headroom that every MCP cap keeps (ARCHITECTURE 7): 2,201 B, then 2,217 B
   * after the merge with links between cards (unknown_card and not_reachable are among the six longest warnings).
   */
  const AGENT_VIEW_MAX = 2_288;

  it("at most 2,288 B of JSON with a 300-character three-byte preview and six warnings", async () => {
    // Every warning gets a 64-character where, though five codes have none. Only island_shape's where can be
    // longer in bytes (a bad id of three-byte characters, 192 B), and the real page below shows that it stays under.
    const longest = (Object.keys(AGENT_FIX) as AgentWarningCode[])
      .map((code) => ({ code, where: "w".repeat(64), fix: AGENT_FIX[code] }))
      .sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length)
      .slice(0, AGENT_WARNINGS_MAX);
    const worstCase = { chars: 999_999_999, warnings: longest, preview: "€".repeat(PREVIEW_MAX_CHARS) };
    const worstBytes = enc.encode(JSON.stringify(worstCase)).byteLength;
    console.log(`agent_view bound: worst case ${worstBytes} B`);
    expect(worstBytes).toBeLessThanOrEqual(AGENT_VIEW_MAX);
    // A real page with seven codes, a bad island id of 64 three-byte characters and a Cyrillic page text.
    const id = (c: string): string => c.repeat(64);
    const fb = await run(
      `<!doctype html><body><h1>${"€".repeat(900)}</h1>${island(id("a"), "[{")}${island(id("€"), [{ id: "x" }])}${island(id("c"), [{ name: "x" }])}` +
        `<script>const t = ${JSON.stringify(Array.from({ length: 20 }, () => `${"слово ".repeat(30)}x`))}; const u = "data:image/png;base64,AA";</script></body>`,
    );
    expect(fb.warnings).toHaveLength(AGENT_WARNINGS_MAX);
    expect(fb.warnings.find((w) => w.code === "island_shape")?.where).toBe(id("€"));
    const field = viewAnswer(fb);
    const realBytes = enc.encode(JSON.stringify(field)).byteLength;
    console.log(`agent_view bound: a real page with six warnings ${realBytes} B`);
    expect(realBytes).toBeLessThanOrEqual(worstBytes);
  });
});

describe("orphan_state", () => {
  const isl = (id: string, ids: string[], over: Partial<ExtractIsland> = {}): ExtractIsland => ({
    id,
    fields: [],
    moreFields: [],
    keyed: true,
    ids,
    allIds: ids,
    partlyKnown: false,
    rows: ids.map(() => []),
    total: ids.length,
    ...over,
  });
  const ext = (...islands: ExtractIsland[]): Extract => ({
    v: 1,
    title: "",
    description: "",
    lines: [],
    lineTotal: 0,
    notes: "",
    islands,
    skipped: [],
  });

  it("the trigger: an existing artifact, a keyed island, and row ids that changed or are unknown", () => {
    const a = ext(isl("items", ["bread", "milk"]));
    expect(needsOrphanCheck(true, a, null)).toBe(false);
    expect(needsOrphanCheck(false, ext(), null)).toBe(false);
    expect(needsOrphanCheck(false, ext(isl("items", ["a", "a"], { keyed: false })), null)).toBe(false);
    expect(needsOrphanCheck(false, a, null)).toBe(true);
    expect(needsOrphanCheck(false, a, ext(isl("other", ["milk", "bread"])))).toBe(false);
    expect(needsOrphanCheck(false, a, ext(isl("items", ["bread"])))).toBe(true);
    expect(needsOrphanCheck(false, a, ext(isl("items", ["bread", "eggs"])))).toBe(true);
    expect(needsOrphanCheck(false, a, ext())).toBe(true);
  });

  it("a document of a linked collection that matches no row; the first collection is `where`", () => {
    const next = ext(isl("items", ["bread", "milk"]));
    const data = viewData([
      doc("answers/x", { v: 1 }),
      doc("ticks/bread", { done: true }),
      stub("ticks/gone", 70_000),
      doc("zz/gone", {}),
    ]);
    expect(orphanWarning(next, null, data)).toEqual({
      code: "orphan_state",
      where: "ticks",
      fix: AGENT_FIX.orphan_state,
    });
    // Nothing of its collection matches a row: an unrelated collection (votes, notes) is not an orphan.
    expect(
      orphanWarning(next, null, viewData([doc("answers/ceed_s", { vote: "yes" }), doc("ticks/bread", {})])),
    ).toBeNull();
    // Unless its id was a row id of the previous version.
    const prev = ext(isl("items", ["bread", "milk", "eggs"]));
    expect(orphanWarning(next, prev, viewData([doc("old/eggs", {})]))).toMatchObject({ where: "old" });
    expect(orphanWarning(next, prev, viewData([doc("old/other", {})]))).toBeNull();
    // An island that is not keyed links nothing.
    expect(orphanWarning(ext(isl("items", ["bread"], { keyed: false })), null, data)).toBeNull();
  });

  it("partly known islands take no part; a long collection path is cut to 64 characters", () => {
    const partly = ext(isl("items", ["bread"], { partlyKnown: true }), isl("cars", ["ceed"]));
    expect(orphanWarning(partly, null, viewData([doc("ticks/bread", {}), doc("ticks/r2500", {})]))).toBeNull();
    expect(orphanWarning(partly, null, viewData([doc("votes/ceed", {}), doc("votes/gone", {})]))).toMatchObject({
      where: "votes",
    });
    const deep = `${"c".repeat(100)}/x/${"d".repeat(100)}`;
    const w = orphanWarning(ext(isl("items", ["a"])), null, viewData([doc(`${deep}/a`, {}), doc(`${deep}/b`, {})]));
    expect(w?.where).toHaveLength(64);
    expect(w?.where?.endsWith("…")).toBe(true);
  });

  it("the car votes stay a separate table: no orphan warning", async () => {
    const next = (await extractForPublish(CARS_HTML)).view;
    const votes = viewData([
      doc("answers/ceed_s", { car: "ceed", vote: "yes" }),
      doc("answers/rio_g", { car: "rio", vote: "no" }),
    ]);
    expect(orphanWarning(next, null, votes)).toBeNull();
  });
});
