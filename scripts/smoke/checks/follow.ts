// Links between cards (4.11): a person's link to the source opens the target through the follow URL
// `/<target>/<source>~<token>/`, and opens nothing that the source does not link to.

import { defineCheck } from "../context.ts";
import { expect, expectHeaders, isObj, need, snippet, str } from "../expect.ts";
import { followPage, MARKER_TARGET, PERSON, REACH_META, TITLE } from "../fixtures.ts";
import { PLAIN, TEXT_VIEW_HEADERS } from "../profiles.ts";

// 9a. Links between cards (4.11): a person's link to the source opens the target through the follow URL
// `/<target>/<source>~<token>/`, and opens nothing that the source does not link to. Two requests on the source's
// own link, none on the run's link.
export const publish = defineCheck(
  "links: a target with the reach meta, and a source that links to it, with its share link",
  async (c) => {
    const target = await c.mcp.ok("kartka_publish", {
      title: `${TITLE} target`,
      files: [{ path: "index.html", text: followPage("kartka smoke target", `<p>${MARKER_TARGET}</p>`, REACH_META) }],
    });
    c.state.followTarget = str(target["id"], "target id");
    const other = await c.mcp.ok("kartka_publish", {
      title: `${TITLE} unlinked`,
      files: [
        { path: "index.html", text: followPage("kartka smoke unlinked", "<p>Nothing links here.</p>", REACH_META) },
      ],
    });
    c.state.followOther = str(other["id"], "unlinked id");
    const source = await c.mcp.ok("kartka_publish", {
      title: `${TITLE} source`,
      files: [
        {
          path: "index.html",
          text: followPage("kartka smoke source", `<p><a href="kartka:${c.state.followTarget}">The target</a></p>`),
        },
      ],
      links: [{ person: PERSON, level: "view" }],
    });
    const id = str(source["id"], "source id");
    c.state.followSource = id;
    const links = Array.isArray(source["links"]) ? source["links"].filter(isObj) : [];
    expect(
      links.length === 1 && links[0]?.["error"] === undefined,
      `links ${snippet(JSON.stringify(links.map((l) => [l["person"], l["error"]])))}`,
    );
    c.state.followRoot = c.shareToken(id, str(links[0]?.["url"], "links[0].url"));
    // The target is the publisher's own and opted in: no link warning (7, the link checks).
    const view = source["agent_view"];
    const warned =
      isObj(view) && Array.isArray(view["warnings"])
        ? view["warnings"].filter(isObj).map((w) => String(w["code"]))
        : [];
    const linkCodes = warned.filter((c) => c === "unknown_card" || c === "not_yours" || c === "not_reachable");
    expect(linkCodes.length === 0, `agent_view link warnings ${JSON.stringify(linkCodes)}`);
    return `target ${c.state.followTarget}, unlinked ${c.state.followOther}, source ${id} with a link for "${PERSON}"`;
  },
);

export const opens = defineCheck(
  "links: the target opens through the follow URL; an unlinked page is 404",
  async (c) => {
    const id = need(c.state.followSource, "source id");
    const target = need(c.state.followTarget, "target id");
    const unlinked = need(c.state.followOther, "unlinked id");
    const token = need(c.state.followRoot, "source link token");
    const via = (card: string): string => `${c.cfg.shell}/${card}/${id}~${token}/index.md`;
    const res = await c.http(via(target));
    const text = await res.text();
    expect(res.status === 200, `target: HTTP ${res.status}: ${snippet(text)}`);
    expect(res.headers.get("content-type") === PLAIN, `target: content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, TEXT_VIEW_HEADERS);
    expect(text.includes(MARKER_TARGET), "target: the text view lacks the target's text");
    const no = await c.http(via(unlinked));
    const noText = await no.text();
    expect(no.status === 404, `unlinked: HTTP ${no.status}, want 404`);
    expect(noText === "Not found.", `unlinked: body ${snippet(noText)}`);
    return `200 index.md through the source (${text.length} chars); 404 "Not found." for the unlinked page`;
  },
);
