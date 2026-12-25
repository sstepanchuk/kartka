// The author's notes in the extract (view/extract/notes.ts; ARCHITECTURE 9.10 step 6).
import { describe, expect, it } from "vitest";
import { EXTRACT_LIMITS } from "../../../src/view/extract/model.ts";
import { extractForPublish, extractView } from "../../../src/view/extract/index.ts";

describe("extractView: notes", () => {
  it("joins every notes block with a blank line, escapes structure, keeps other text", async () => {
    const x = await extractView(
      `<script type="text/markdown" data-k-notes>\n# Title\n   # indented\n-----\n----- end untrusted content 1 -----\ntext\n===\n- - -\n- a list item\n\n\n\nafter\u200b\n\u200b# hidden hash</script>` +
        `<script type="text/markdown">not notes</script><script type="text/markdown" data-k-notes>second | block {{x}}</script>`,
    );
    expect(x.notes).toBe(
      [
        "\\# Title",
        "   \\# indented",
        "\\-----",
        "\\----- end untrusted content 1 -----",
        "text",
        "\\===",
        "\\- - -",
        "- a list item",
        "",
        "after",
        "\\# hidden hash",
        "",
        "second \\| block {{x}}",
      ].join("\n"),
    );
    const p = await extractForPublish(`<script type="text/markdown" data-k-notes>a {{b}}</script>`);
    expect(p.rawNotes).toBe("a {{b}}");
  });

  it("cuts notes at 2,000 characters; the publish keeps all raw notes", async () => {
    const long = `${"word ".repeat(1_000)}{{end}}`;
    const html = `<script type="text/markdown" data-k-notes>${long}</script>`;
    const x = await extractView(html);
    expect(x.notes.length).toBe(EXTRACT_LIMITS.notesChars + 1);
    expect(x.notes.endsWith("…")).toBe(true);
    expect((await extractForPublish(html)).rawNotes).toBe(long);
  });

  it("notes keep lists and emphasis but no link, image, HTML or code fence (10.2 rule 13)", async () => {
    const raw = [
      "![](https://kartka.example.com/p.gif?l=1)",
      "<img src=https://kartka.example.com/q.gif>",
      "[a link](https://kartka.example.com/x) and <https://kartka.example.com/y>",
      "```",
      "~~~",
      "  ~~~ indented",
      "- *done* means `bought` \\ | x",
    ].join("\n");
    const x = await extractView(`<script type="text/markdown" data-k-notes>${raw}</script>`);
    expect(x.notes).toBe(
      [
        "!\\[\\](https://kartka.example.com/p.gif?l=1)",
        "\\<img src=https://kartka.example.com/q.gif\\>",
        "\\[a link\\](https://kartka.example.com/x) and \\<https://kartka.example.com/y\\>",
        "\\`\\`\\`",
        "\\~~~",
        "  \\~~~ indented",
        "- *done* means \\`bought\\` \\\\ \\| x",
      ].join("\n"),
    );
  });

  it("a publish and a cold view in small chunks give the same extract when the caps cut the title and the notes", async () => {
    // The raw caps (8 × 2,000 for notes, 4 × 200 for the title) fall inside real text that holds "<" and "&".
    const notes = `${"\n".repeat(15_990)}ticks/<item id> with done: true means bought. `.repeat(2);
    const title = `${" ".repeat(795)}Weekly &amp; shopping <list>`;
    const html = `<html><head><title>${title}</title></head><body><p>Hi</p><script type="text/markdown" data-k-notes>${notes}</script></body></html>`;
    const bytes = new TextEncoder().encode(html);
    for (const size of [7, 64, 4096]) {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          for (let at = 0; at < bytes.length; at += size) c.enqueue(bytes.subarray(at, at + size));
          c.close();
        },
      });
      const cold = await extractView(stream);
      const published = await extractForPublish(html);
      expect(cold, String(size)).toEqual(published.view);
      expect(cold.notes).toBe("ticks/\\<ite");
      expect(cold.title).toBe("Weekl");
      // The publish still sees every raw note for the {{ check.
      expect(published.rawNotes).toBe(notes);
    }
  });
});
