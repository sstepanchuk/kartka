// mcp/guide.ts: through the guide tool (the basics and the topics), and its text as a unit.
import { describe, expect, it } from "vitest";
import { McpClient, viaHandler } from "../support/mcp.ts";
import { signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";
import { HOST } from "@kartka/site/hosts";
import { AGENT_FIX } from "../../src/view/feedback.ts";
import { AGENT_HTML_CSP } from "../../src/edge/headers.ts";
import { CARD_NOTE, guideText, ALLOWED_CDNS } from "../../src/mcp/guide.ts";

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
}

describe("guide", () => {
  it("answers plain text: the basics by default, kartka.d.ts and the details as topics", async () => {
    const c = await client("guide@example.com");
    const basics = await c.text("guide", {});
    expect(basics.startsWith("# kartka")).toBe(true);
    expect(basics).toContain("https://cdn.jsdelivr.net");
    expect(basics).toContain("textContent");
    expect(basics).not.toContain("interface Kartka");
    const api = await c.text("guide", { topic: "api" });
    expect(api).toContain("interface Kartka");
    expect(api).not.toContain("## Page rules");
    // The old "all" topic is gone: the SDK refuses it against the schema.
    expect((await c.call("guide", { topic: "all" })).isError).toBe(true);
    // Agent uploads (9.8 step 5): one pointer and the outside-images line in the basics, the flow in its topic.
    expect(basics).toContain('guide {topic: "upload"}');
    expect(basics).toContain("Images from other https sites work when the full URL is written");
    expect(basics).toContain("250 MB per version");
    const up = await c.text("guide", { topic: "upload" });
    expect(new TextEncoder().encode(up).byteLength).toBeLessThan(1536);
    for (const s of [
      "sha256sum",
      "stat -c %s",
      "kartka_upload",
      "--data-binary @FILE",
      '{path, upload: "<id>"}',
      "keep: true",
      "HEIC to JPEG at full size",
      "do not compress",
      "allowed domains",
      HOST.shell,
    ]) {
      expect(up, s).toContain(s);
    }
    // Views, Back and scroll (9.12): the rule in the basics, the details as a topic.
    expect(basics).toContain("## Views and Back");
    expect(basics).toContain('"nav": views, Back, the photo viewer, scroll.');
    const nav = await c.text("guide", { topic: "nav" });
    expect(nav.startsWith("# Views, Back and scroll")).toBe(true);
    expect(nav).toContain("data-k-zoom");
    const tools = await c.text("guide", { topic: "tools" });
    expect(tools).toContain("kartka_upload {ref?, files: [{path, size, sha256, type?}]}");
    expect(tools).toContain("unsupported_media");
  });
});

describe("guide: links between cards", () => {
  it("one bullet in the basics, the topic with the example, and the three codes in the tools topic", async () => {
    const c = await client("guide-links@example.com");
    const basics = await c.text("guide", {});
    expect(basics).toContain(
      'Link to your other pages with <a href="kartka:ID"> (kartka:ID#ROW for one row); it holds no token.',
    );
    expect(basics).toContain('<meta name="kartka-reach" content="view">');
    expect(basics).toContain('- "links": links between your pages, with an example.');
    const links = await c.text("guide", { topic: "links" });
    expect(links.startsWith("# Links between your pages")).toBe(true);
    for (const s of [
      "kartka:ID#ROW",
      "At most 100 pages",
      'content="view"',
      '"data"',
      "Example: a shopping list and recipes",
      "unknown_card",
      "not_yours",
      "not_reachable",
    ]) {
      expect(links, s).toContain(s);
    }
    // Moving between cards (9.13): a tap opens the linked page in place, and Back returns; in chat a tap opens the
    // browser. Nothing says "not yet" any more.
    for (const s of [
      "A tap opens the linked page in place",
      "Back returns to this page as it was",
      "Only <a href> opens pages",
      "In Claude chat a tap opens the browser",
    ]) {
      expect(links, s).toContain(s);
    }
    expect(links).not.toContain("the browser does not yet.");
    // The bullet wraps: the words match across the line break.
    expect(basics.replace(/\s+/g, " ")).toContain("a tap opens it in place, Back returns, AI chats read it too.");
    expect(basics).not.toContain("not yet in the browser.");
    // The voucher rule (4.11 item 3): a link stays with the member who added it.
    expect(links).toContain("the link stays theirs while it is in the page");
    // 2,041 B measured after the merge with the MCP optimisation, plus the 71 B of every MCP cap.
    expect(new TextEncoder().encode(links).byteLength).toBeLessThanOrEqual(2_112);
    const tools = await c.text("guide", { topic: "tools" });
    expect(tools).toContain("unknown_card, not_yours, not_reachable");
  });
});

describe("guide text", () => {
  it("the basics carry the page rules, the runtime basics and every CDN the CSP allows; topics hold the rest", () => {
    const basics = guideText();
    for (const cdn of ALLOWED_CDNS) expect(basics).toContain(cdn);
    for (const must of [
      "kartka_publish",
      "link_create",
      'kartka.use("db")',
      "textContent",
      "localStorage",
      "rate_limited",
      "100 files",
    ]) {
      expect(basics).toContain(must);
    }
    expect(basics).not.toContain("declare global");
    expect(guideText("api")).toContain("declare global");
    expect(guideText("tools")).toContain("member {ref, email, remove: true}");
    expect(guideText("tools")).toContain("kartka_trash {ref, restore?}");
    for (const old of ["kartka_delete", "kartka_restore", "member_add", "member_remove"])
      expect(guideText("tools")).not.toContain(old);
    expect(guideText("tools")).toContain("kartka_show {ref}");
    // The tools topic never tells the model to call the card's own tool.
    expect(guideText("tools")).not.toContain("viewer_open");
    expect(guideText("data")).toContain("writeId");
    expect(guideText("data")).toContain("truncated: true");
  });

  it("the basics carry one short paragraph on the chat card (9.7, Q67)", () => {
    expect(new TextEncoder().encode(CARD_NOTE).byteLength).toBeLessThanOrEqual(300);
    expect(guideText().split(CARD_NOTE)).toHaveLength(2);
    // A card on a create and on request; an edit updates the card in place (decision 117).
    for (const must of [
      "kartka_publish shows the page as a live card",
      "kartka_edit updates it",
      "it again when asked",
      "500 px",
      "Open fully",
      "Put what matters first",
      "localStorage lasts only while the card is open",
    ]) {
      expect(CARD_NOTE, must).toContain(must);
    }
    expect(CARD_NOTE).not.toMatch(/kartka_edit and kartka_show|also show/);
  });

  it("the tools and upload topics teach the create-only kartka_publish and kartka_edit replace: true (decision 117)", () => {
    const tools = guideText("tools");
    for (const must of [
      "kartka_publish {title, files, links?} creates an artifact; it never takes ref",
      "kartka_edit {ref, base_version, files, replace: true, title?}: files is the whole new file set",
      "{path, keep: true} keeps the file of base_version",
      "Not with edits, path or delete; no links",
      "kartka_edit shows no new card: the card already in the chat updates itself",
      "Call it only when the person asks to see",
    ]) {
      expect(tools, must).toContain(must);
    }
    expect(tools).not.toContain("{ref, base_version, files, title?, links?} replaces every file");
    expect(tools).not.toContain("kartka_publish and kartka_edit show one too");
    const upload = guideText("upload");
    expect(upload).toContain("With replace: true it keeps only the files it names: {path, keep: true} keeps one");
    expect(upload).not.toContain("{path, keep: true} in kartka_publish");
  });

  it("the basics carry the rules for pages that AI chats read, with one example; the tools topic names every code", () => {
    const basics = guideText();
    const at = basics.indexOf("## Pages that AI chats can read");
    const section = basics.slice(at, basics.indexOf("\n## ", at + 1));
    expect(at).toBeGreaterThan(0);
    // The rules take at most 600 bytes (ARCHITECTURE 6, decision 70); the one example comes on top.
    const example = /```html\n[\s\S]*?```\n/.exec(section)?.[0] ?? "";
    expect(example).toContain("data-k-notes");
    const bytes = (t: string): number => new TextEncoder().encode(t).byteLength;
    expect(bytes(section) - bytes(example)).toBeLessThanOrEqual(600);
    for (const must of [
      'type="application/json"',
      "JSON.parse",
      '"id"',
      "data-k-notes",
      "{{",
      'name="description"',
      "agent_view",
    ]) {
      expect(section).toContain(must);
    }
    for (const code of Object.keys(AGENT_FIX)) expect(guideText("tools")).toContain(code);
    expect(guideText("tools")).toContain("-> id, version, open_url, agent_view.");
    expect(guideText("tools")).toContain("kartka_read {ref}: an outline");
  });

  it("the basics and the nav topic give a top-left header the back pill's room (decision 121, «Розумна»)", () => {
    expect(guideText()).toContain("- A top-left header takes padding-top: var(--kartka-top, 0px) for Back.");
    expect(guideText("nav")).toContain("padding-top: var(--kartka-top, 0px) (52px then, else 0px)");
  });

  it("the basics carry the views rule (9.12) in one short block; the nav topic has the details and the rows example", () => {
    const basics = guideText();
    const at = basics.indexOf("## Views and Back");
    expect(at).toBeGreaterThan(basics.indexOf("## Pages that AI chats can read"));
    expect(at).toBeLessThan(basics.indexOf("## Limits"));
    const block = basics.slice(at, basics.indexOf("\n## Limits"));
    for (const must of [
      "history.pushState",
      "dialog.showModal()",
      "popstate",
      "history.back()",
      "Back closes views",
      '<a href="#id">',
      "data-k-zoom",
      "rows in place by id",
    ]) {
      expect(block, must).toContain(must);
    }
    expect(basics).toContain('- "nav": views, Back, the photo viewer, scroll.');
    // Tokens first (decision 71): the base grows by this block and the More line only (ARCHITECTURE 6: 248 + 48
    // bytes). The rows example and every other detail live in the topic.
    expect(new TextEncoder().encode(block).byteLength).toBeLessThanOrEqual(250);
    const nav = guideText("nav");
    expect(nav.startsWith("# Views, Back and scroll")).toBe(true);
    // Esc closes only a view with a state (decision 97); by link no event brings the hash at start (ARCHITECTURE 6).
    for (const must of [
      'getAttribute("src")',
      "history.back()",
      "16 KB",
      'data-k-zoom="garden"',
      "update rows in place by id",
      "preventDefault()",
      "list.insertBefore(li, list.children[k])",
      "pushed with a state (not null)",
      "At start, read location.hash",
    ]) {
      expect(nav, must).toContain(must);
    }
    // img.src holds the content token and the rev: the example never stores it.
    expect(nav).not.toMatch(/\.src\b(?! =)/);
    // The topic took the rows example from the base (ARCHITECTURE 6): the cap of GUIDE_TOPIC_MAX in mcp/budget.test.ts.
    expect(new TextEncoder().encode(nav).byteLength).toBeLessThanOrEqual(3_726);
  });

  it("the runtime example updates rows in place by id; what the base said in fewer words stays reachable (decision 115)", () => {
    const basics = guideText();
    // apps/shell/test/dom/bridge-integration.test.ts runs this example as a page against the real rt and shell.
    for (const must of [
      "document.getElementById(id)",
      "li.remove()",
      "list.insertBefore(li, list.children[k])",
      "{ ifVersion: d.version }",
    ]) {
      expect(basics, must).toContain(must);
    }
    expect(basics).not.toContain("replaceChildren");
    // An ID selector is case-insensitive in a page without a doctype opened by link (quirks mode); data ids are not.
    expect(basics).not.toContain("querySelector");
    // The topic `nav` removes gone rows first too; a remove at the end would move each later row first.
    const nav = guideText("nav");
    expect(nav).toContain("for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();");
    expect(nav).not.toContain("lastElementChild");
    // Each cut of decision 115 leaves a pointer or a line that an agent follows.
    for (const must of [
      'All types: guide {topic: "api"}.',
      'bigger media: guide {topic: "upload"}.',
      "In JS set them by property or setAttribute.",
      "Write index.html",
    ]) {
      expect(basics, must).toContain(must);
    }
    const limits = guideText("limits");
    for (const must of [
      "one inserted by innerHTML is blocked once (an error event) first",
      "index.html is required",
      "up to 25 MB",
    ]) {
      expect(limits, must).toContain(must);
    }
    expect(guideText("tools")).toContain("each old must occur exactly once");
    expect(guideText("data")).toContain("data_query {ref, collection, since: seq}");
  });

  it("quotes the CSP u.kartka actually sends, and every CDN it names is allowed there", () => {
    expect(guideText("limits")).toContain(AGENT_HTML_CSP);
    for (const cdn of ALLOWED_CDNS) expect(AGENT_HTML_CSP).toContain(cdn);
  });

  it("the basics point to the limits topic, which holds the exact numbers (7.1, decision 79)", () => {
    const basics = guideText();
    // The CSP line and the daily ceilings left the basics; each place that needs them names the topic.
    expect(basics).not.toContain(AGENT_HTML_CSP);
    expect(basics).not.toContain("1,000,000");
    expect(basics).toContain('The exact policy: guide {topic: "limits"}.');
    expect(basics).toContain('rate_limited until 00:00 UTC: guide {topic: "limits"}.');
    expect(basics).toContain('kartka_read {ref, find: "<text>"}');
    expect(basics).toContain("data_query {ref} lists the collections");
    const limits = guideText("limits");
    for (const must of [
      "100 files",
      "250 MB",
      "2 MB each",
      "10 MB in all",
      "25 MB each",
      "24 KB",
      "1 GB",
      "10,000 files",
      "1,000,000",
      "500 uploads",
      "2 GB",
    ]) {
      expect(limits, must).toContain(must);
    }
  });
});
