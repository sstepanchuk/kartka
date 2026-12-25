// The links section and the autolinks of a view (view/render/links.ts; ARCHITECTURE 9.10 steps 4 and 11).
import { describe, expect, it } from "vitest";
import { FOOTER_MAX_CHARS, renderView, VIEW_MAX_CHARS } from "../../../src/view/render/view.ts";
import { LINKS_HEADING } from "../../../src/view/render/links.ts";
import { type ViewLinks } from "../../../src/view/render/context.ts";
import { autolink } from "../../../src/view/markdown.ts";
import { EDGES_SHOWN_MAX, type AgentView, type AgentViewData } from "../../../src/contracts/artifact-rpc.ts";
import {
  END,
  NONCE,
  NOW,
  SHOP_DOCS,
  URLS,
  agentView,
  doc,
  emptyExtract,
  fenced,
  isl,
  render,
  viewData,
} from "../fixtures.ts";

describe("links between cards (9.10 steps 4 and 11)", () => {
  const A = "k3x9qv7m2p4a";
  const T = "lnkAAAAAAAAAAAAAAAAAAAA.bbbbbbbbbbbbbbbbbbbbbb";
  const target = (i: number) => `t${String(i).padStart(11, "0")}` as AgentView["id"];
  const linksOf = (n: number, more = 0): ViewLinks => ({
    lines: Array.from({ length: n }, (_, i) => ({
      id: target(i),
      url: `https://kartka.example.com/${target(i)}/${A}~${T}/`,
    })),
    more,
  });
  /** The URLs of a view through the follow token `<A>~<T>` of card B. */
  const followUrls = (b: string, token = `${A}~${T}`) => {
    const base = `https://kartka.example.com/${b}/${token}`;
    return { share: `${base}/`, view: `${base}/index.md`, dataJson: `${base}/data.json` };
  };

  it("autolink: a URL with ~ in angle brackets, any other as it is", () => {
    expect(autolink("https://kartka.example.com/a/b~c/")).toBe("<https://kartka.example.com/a/b~c/>");
    expect(autolink(URLS.share)).toBe(URLS.share);
  });

  it("the section sits between the end fence line and the footer: 20 ids with autolinks, then the rest", () => {
    const out = render({ extract: emptyExtract({ lines: ["x"] }), links: linksOf(25, 7) });
    const at = out.indexOf(`${END}\n\n${LINKS_HEADING}\n`);
    expect(at).toBeGreaterThan(0);
    const section = out.slice(at + END.length + 2, out.indexOf("\n\n## What you can do"));
    const lines = section.split("\n");
    expect(lines[0]).toBe("## Other kartka pages this page links to");
    expect(lines[1]).toBe("Fetch a URL to read that page. A page opens only if it allows links.");
    expect(lines.slice(2, 2 + EDGES_SHOWN_MAX)).toEqual(
      Array.from(
        { length: EDGES_SHOWN_MAX },
        (_, i) => `- ${target(i)}: <https://kartka.example.com/${target(i)}/${A}~${T}/>`,
      ),
    );
    expect(lines.slice(2 + EDGES_SHOWN_MAX)).toEqual(["- (12 more not shown)"]);
    expect(fenced(out)).not.toContain(LINKS_HEADING);
    // part=page shows it; a data part, no links and an empty list show none.
    expect(render({ part: "page", extract: emptyExtract(), links: linksOf(1) })).toContain(LINKS_HEADING);
    expect(
      render({ part: "data", extract: null, view: agentView({}, viewData(SHOP_DOCS)), links: linksOf(3) }),
    ).not.toContain(LINKS_HEADING);
    expect(render({ extract: emptyExtract() })).not.toContain(LINKS_HEADING);
    expect(render({ extract: emptyExtract(), links: null })).not.toContain(LINKS_HEADING);
    expect(render({ extract: emptyExtract(), links: { lines: [], more: 0 } })).not.toContain(LINKS_HEADING);
    // Only "more": one line.
    expect(render({ extract: emptyExtract(), links: { lines: [], more: 3 } })).toContain(
      `${LINKS_HEADING}\nFetch a URL to read that page. A page opens only if it allows links.\n- (3 more not shown)\n\n## What you can do`,
    );
    // A view through a follow token: one hop only, so the note names the page that the viewer came from too.
    expect(render({ extract: emptyExtract(), links: linksOf(1), follow: true })).toContain(
      `${LINKS_HEADING}\nFetch a URL to read that page. A page opens only if it allows links and the page you came from links to it too.\n- `,
    );
  });

  it("a view through a follow token: every URL is an autolink, and the footer never offers the URL as a ref", async () => {
    const urls = followUrls("r7m2k9q4x1ba");
    const lines = Array.from({ length: 150 }, (_, i) => `line ${i} ${"x".repeat(40)}`);
    const x = emptyExtract({ lines, lineTotal: 150, notes: "n" });
    for (const level of ["view", "data", "owner"] as const) {
      const view = agentView(
        { id: "r7m2k9q4x1ba" as AgentView["id"], level, person: level === "owner" ? null : "Sam" },
        viewData(SHOP_DOCS, { more: true, after: "ticks/zzz" }),
      );
      const out = renderView({
        part: "first",
        view,
        extract: x,
        urls,
        nonce: NONCE,
        now: NOW,
        follow: true,
        links: linksOf(2),
      });
      // Every URL that the server prints holds the follow token and stands in angle brackets.
      const printed = out.match(/https:\/\/[^\s)>]+/g) ?? [];
      expect(printed.length).toBeGreaterThan(8);
      for (const m of out.matchAll(/https:\/\/[^\s)>]+/g)) expect(out[(m.index ?? 0) - 1], m[0]).toBe("<");
      expect(out).toContain(`- This view: <${urls.view}>`);
      expect(out).toContain(
        `- Data as JSON: <${urls.dataJson}> (changes after this view: <${urls.dataJson}?since=41>)`,
      );
      expect(out).toMatch(
        new RegExp(`^- Next data page: <${urls.view.replace(/[.?]/g, "\\$&")}\\?after=[^>\\s]+>$`, "m"),
      );
      expect(out).toContain(`- The live page, in a browser: <${urls.share}?view=app>`);
      expect(out).toContain(`(page text cut here; all of it: <${urls.view}?part=page>)`);
      const footer = out.slice(out.indexOf("## What you can do"));
      expect(footer).not.toContain("https://");
      expect(footer).not.toContain("data_write");
      expect(footer.length).toBeLessThanOrEqual(FOOTER_MAX_CHARS);
      if (level === "view") expect(footer).toContain("- This link only reads.");
      else expect(footer).toContain("- This view only reads. To change data, open the link in a browser.");
      if (level === "owner")
        expect(footer.endsWith("- kartka_edit with ref r7m2k9q4x1ba changes the page.")).toBe(true);
      else expect(footer).not.toContain("kartka_edit");
    }
    // A direct view prints no angle brackets around its own URLs.
    const direct = render({ extract: x, view: agentView({}, viewData(SHOP_DOCS)) });
    expect(direct).toContain(`- This view: ${URLS.view}\n`);
    expect(direct).not.toContain("<https://");
  });

  it("the cap holds with the longest follow token, every part, and 20 links of the longest URLs", () => {
    // The longest real owner token: "o", a member id of 8, an exp of 11 digits, a MAC of 22 (tokens/mac.ts).
    const owner = `o${"m".repeat(8)}.${"9".repeat(11)}.${"M".repeat(22)}`;
    const token = `${A}~${owner}`;
    expect(token).toHaveLength(57);
    const urls = followUrls("r7m2k9q4x1ba", token);
    const links: ViewLinks = {
      lines: Array.from({ length: EDGES_SHOWN_MAX }, (_, i) => ({
        id: target(i),
        url: `https://kartka.example.com/${target(i)}/${token}/`,
      })),
      more: 80,
    };
    const paras = Array.from({ length: 7 }, () => "l".repeat(1_000));
    const docs = Array.from({ length: 300 }, (_, i) =>
      doc(`ticks/r${i}`, { done: i % 2 === 0, note: "m".repeat(200) }),
    );
    const x = emptyExtract({
      lines: paras,
      lineTotal: 9_999,
      notes: "n".repeat(2_000),
      islands: [
        isl(
          "items",
          ["name"],
          docs.map((d) => d.id),
        ),
      ],
    });
    const view = (data?: AgentViewData) =>
      agentView({ id: "r7m2k9q4x1ba" as AgentView["id"], level: "owner", person: null }, data);
    for (const input of [
      { part: "first" as const, extract: x, view: view(viewData(docs, { more: true, after: "ticks/r299" })) },
      { part: "page" as const, extract: x, view: view() },
      {
        part: "data" as const,
        extract: null,
        view: view(viewData(docs, { more: true, after: "ticks/r299" })),
        after: "ticks/r0",
      },
    ]) {
      const out = renderView({ ...input, urls, nonce: NONCE, now: NOW, follow: true, links });
      expect(out.length, input.part).toBeLessThanOrEqual(VIEW_MAX_CHARS);
      const all = out.split("\n");
      expect(all.filter((l) => l === END)).toHaveLength(1);
      expect(all.at(-1)).toBe("- kartka_edit with ref r7m2k9q4x1ba changes the page.");
      if (input.part !== "data") {
        expect(all.filter((l) => l.startsWith("- t0"))).toHaveLength(EDGES_SHOWN_MAX);
        expect(out).toContain("- (80 more not shown)");
      } else expect(out).not.toContain(LINKS_HEADING);
      for (const m of out.matchAll(/https:\/\/[^\s)>]+/g)) expect(out[(m.index ?? 0) - 1], m[0]).toBe("<");
    }
  });
});
