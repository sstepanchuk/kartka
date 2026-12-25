// The extract's state machine (ARCHITECTURE 9.10 step 6): the handlers of the second HTMLRewriter pass. It turns the
// page's elements and text into prefixed lines; the islands and the notes keep their own state.

import type { Reach } from "../../contracts/artifact-rpc.ts";
import { parseKartkaLink, reachOf } from "../../domain/edges.ts";
import { cutText, mdValue, oneLine, tableRow } from "../markdown.ts";
import { Islands } from "./islands.ts";
import { EXTRACT_LIMITS as L, EXTRACT_VERSION, type Extract } from "./model.ts";
import { Notes } from "./notes.ts";
import { collapse, decodeRefs, imageSrc, join, linkUrl } from "./text.ts";

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** Raw characters kept from one text node: enough for a full line after entities and whitespace shrink. */
const NODE_RAW_MAX = 4 * L.lineChars;

/**
 * Raw title and raw notes (NOTES_RAW_VIEW_MAX, notes.ts) that the view reads, in both modes. A handler keeps one
 * unit more and result() cuts at the cap, so the cut never depends on the chunks: a publish (a string) and a cold
 * view (an R2 stream) cache the same extract under one immutable key. The publish also keeps all raw notes, for
 * the `{{` check only.
 */
const TITLE_RAW_MAX = 4 * L.titleChars;

const LINE_SELECTOR =
  "h1, h2, h3, h4, h5, h6, li, tr, th, td, button, label, p, dt, dd, caption, figcaption, blockquote, pre, summary, legend";
const MARKER_SELECTOR = "ul, ol, menu, dl, table";
/**
 * Line elements that a sibling start or the end of their container closes. Inside an open container they get no
 * end-tag handler, which saves one JS call for each item and cell.
 */
const CONTAINER: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["li", new Set(["ul", "ol", "menu"])],
  ["dt", new Set(["dl"])],
  ["dd", new Set(["dl"])],
  ["tr", new Set(["table"])],
  ["td", new Set(["table"])],
  ["th", new Set(["table"])],
]);

/** Text that follows a tag without a space: closing punctuation. */
const NO_SPACE_BEFORE_RE = /^[.,;:!?%)\]}»”’…]/;
/** Text that the next node joins without a space: a space, or an opening bracket or quote. */
const NO_SPACE_AFTER_RE = /[\s([{«“‘„/]$/;

const PREFIX: ReadonlyMap<string, string> = new Map([
  ["h1", "### "],
  ["h2", "#### "],
  ["h3", "##### "],
  ["h4", "###### "],
  ["h5", "###### "],
  ["h6", "###### "],
  ["li", "- "],
  ["button", "Button: "],
  ["label", "Field: "],
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const MARKERS = new Set(["ul", "ol", "menu", "dl", "table"]);
/** Start tags that end an open `p` (the HTML parser closes it; lol-html does not). */
const CLOSES_P = new Set([
  ...HEADINGS,
  ...MARKERS,
  "p",
  "pre",
  "blockquote",
  "li",
  "dt",
  "dd",
  "figcaption",
  "summary",
  "caption",
  "legend",
  "tr",
  "td",
  "th",
]);
const ONLY = (...tags: string[]): ReadonlySet<string> => new Set(tags);
const LI = ONLY("li");
const LIST_SCOPE = ONLY("ul", "ol", "menu");
const DT_DD = ONLY("dt", "dd");
const DL_SCOPE = ONLY("dl");
const TR = ONLY("tr");
const TABLE_SCOPE = ONLY("table");
const CELLS = ONLY("td", "th");
const ROW_SCOPE = ONLY("tr", "table");
const P = ONLY("p");

type ScriptKind = "island" | "hidden" | "notes" | "other";

export function scriptKind(e: Element): ScriptKind {
  const type = (e.getAttribute("type") ?? "").trim().toLowerCase();
  if (type === "application/json" && e.hasAttribute("id")) {
    return (e.getAttribute("data-agent") ?? "").trim().toLowerCase() === "hide" ? "hidden" : "island";
  }
  if (type === "text/markdown" && e.hasAttribute("data-k-notes")) return "notes";
  return "other";
}

/** An open element on the line stack. Markers (lists, tables) only bound the implied closes. */
type Entry = { tag: string; line: boolean; owner: boolean; open: boolean };
/** The line being built: text, or the cells of a table row. */
type Cur = { prefix: string; text: string; cells: string[] | null };

const MODE_TEXT = 0;
const MODE_TITLE = 1;
const MODE_ISLAND = 2;
const MODE_NOTES = 3;
const MODE_SKIP = 4;

export class Collector {
  // Page text
  readonly lines: string[] = [];
  readonly rawLines: string[] = [];
  private textUsed = 0;
  private textFull = false;
  lineTotal = 0;
  private lastLine = "";
  private readonly stack: Entry[] = [];
  private lineDepth = 0;
  private cur: Cur | null = null;
  private loose = "";
  private breakPending = false;
  private node = "";
  private mode = MODE_TEXT;
  // Head
  private titleRaw = "";
  private titleSeen = false;
  private descriptionRaw: string | null = null;
  private reachRaw: string | null = null;
  // Scripts
  readonly islands: Islands;
  readonly notes: Notes;

  private readonly publish: boolean;

  constructor(publish: boolean) {
    this.publish = publish;
    this.islands = new Islands(publish);
    this.notes = new Notes(publish);
  }

  rewriter(): HTMLRewriter {
    return (
      new HTMLRewriter()
        .onDocument({ text: (t) => this.text(t), end: () => this.end() })
        .on("title", { element: (e) => this.title(e) })
        .on("meta[name]", { element: (e) => this.meta(e) })
        .on("script", { element: (e) => this.script(e) })
        .on(LINE_SELECTOR, { element: (e) => this.lineStart(e, e.tagName.toLowerCase()) })
        .on(MARKER_SELECTOR, { element: (e) => this.marker(e, e.tagName.toLowerCase()) })
        .on("br, hr", { element: () => this.lineBreak() })
        .on("input", { element: (e) => this.input(e) })
        .on("textarea[placeholder]", { element: (e) => this.voidLine("Field: ", e.getAttribute("placeholder") ?? "") })
        // Only absolute http(s) links get their address: one JS call less for each other link.
        .on('a[href^="http" i]', { element: (e) => this.link(e) })
        .on('a[href*="kartka:" i]', { element: (e) => this.kartkaLink(e) })
        .on("img[alt]", { element: (e) => this.image(e) })
    );
  }

  // --- text -------------------------------------------------------------------------------------------

  private text(t: Text): void {
    const chunk = t.text;
    switch (this.mode) {
      case MODE_TEXT:
        // A whole text node is decoded at once, so that a reference split across chunks still decodes.
        if (this.node.length < NODE_RAW_MAX) {
          this.node += chunk;
          if (this.node.length > NODE_RAW_MAX) this.node = this.node.slice(0, NODE_RAW_MAX);
        }
        if (t.lastInTextNode) {
          const raw = this.node;
          this.node = "";
          if (raw !== "") this.addNode(collapse(decodeRefs(raw)));
        }
        return;
      case MODE_TITLE:
        if (this.titleRaw.length <= TITLE_RAW_MAX)
          this.titleRaw += chunk.slice(0, TITLE_RAW_MAX + 1 - this.titleRaw.length);
        return;
      case MODE_ISLAND:
        this.islands.text(chunk);
        return;
      case MODE_NOTES:
        this.notes.text(chunk);
        return;
      default:
        return;
    }
  }

  /**
   * Adds the text of one text node. A tag always stands between two text nodes, and the extractor does not
   * know whether it is a block (`</div><div>`) or inline (`<b>`). So a space separates the two, except before
   * closing punctuation and after an opening bracket: "Total 12 €", "docs.", "(see)".
   */
  private addNode(s: string): void {
    if (s !== "" && s !== " " && !s.startsWith(" ") && !NO_SPACE_BEFORE_RE.test(s) && this.wantsSpace()) {
      this.addText(` ${s}`);
    } else this.addText(s);
  }

  /** The text that a new node would follow ends with a word character, not a space or an opening bracket. */
  private wantsSpace(): boolean {
    let prev: string;
    if (this.lineDepth === 0) prev = this.loose;
    else if (this.breakPending || this.cur === null) return false;
    else prev = this.cur.cells === null ? this.cur.text : (this.cur.cells.at(-1) ?? "");
    return prev !== "" && !NO_SPACE_AFTER_RE.test(prev);
  }

  /** Adds decoded, collapsed text where it belongs: the open line, or the loose line. */
  private addText(s: string): void {
    if (s === "") return;
    if (this.lineDepth === 0) {
      this.loose = join(this.loose, s);
      return;
    }
    if (this.breakPending && s !== " ") {
      this.flushCur();
      this.breakPending = false;
    }
    if (this.cur === null) {
      if (s === " ") return;
      const owner = this.owner();
      this.cur = {
        prefix: owner ? (PREFIX.get(owner.tag) ?? "") : "",
        text: "",
        cells: owner?.tag === "tr" ? [] : null,
      };
    }
    const cells = this.cur.cells;
    if (cells === null) this.cur.text = join(this.cur.text, s);
    else if (cells.length === 0) cells.push(join("", s));
    else cells[cells.length - 1] = join(cells[cells.length - 1] as string, s);
  }

  /** The nearest open line element that owns a line. */
  private owner(): Entry | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const e = this.stack[i] as Entry;
      if (e.line && e.owner) return e;
    }
    return null;
  }

  // --- lines ------------------------------------------------------------------------------------------

  private keep(line: string, raw: string): void {
    if (line === this.lastLine) return;
    this.lastLine = line;
    this.lineTotal++;
    if (this.textFull) return;
    if (this.textUsed + line.length + 1 > L.textChars) {
      this.textFull = true;
      return;
    }
    this.textUsed += line.length + 1;
    this.lines.push(line);
    if (this.publish) this.rawLines.push(raw);
  }

  private emit(prefix: string, text: string): void {
    let t = text.trim();
    if (t === "") return;
    if (t.length > L.lineChars) t = `${cutText(t, L.lineChars)}…`;
    this.keep(prefix + mdValue(t, Number.POSITIVE_INFINITY), t);
  }

  private emitRow(cells: string[]): void {
    const kept: string[] = [];
    let size = 0;
    for (const c of cells) {
      let t = c.trim();
      if (size + t.length > L.lineChars) {
        kept.push(`${cutText(t, Math.max(0, L.lineChars - size))}…`);
        break;
      }
      size += t.length;
      kept.push(t);
    }
    if (kept.every((c) => c === "")) return;
    this.keep(tableRow(kept.map((c) => mdValue(c, Number.POSITIVE_INFINITY))), kept.join(" | "));
  }

  private flushCur(): void {
    const cur = this.cur;
    if (cur === null) return;
    this.cur = null;
    if (cur.cells !== null) this.emitRow(cur.cells);
    else this.emit(cur.prefix, cur.text);
  }

  private flushLoose(): void {
    const s = this.loose;
    this.loose = "";
    this.emit("", s);
  }

  // --- structure --------------------------------------------------------------------------------------

  private push(entry: Entry, e: Element): void {
    this.stack.push(entry);
    if (entry.line) this.lineDepth++;
    const container = CONTAINER.get(entry.tag);
    if (container && this.stack.some((x) => container.has(x.tag))) return;
    try {
      e.onEndTag(() => this.close(entry));
    } catch {
      // No end tag will come (a self-closing tag): the element holds nothing.
      this.close(entry);
    }
  }

  /** Pops `entry` and every entry above it. End tags come late or never, so each start applies the implied closes. */
  private close(entry: Entry): void {
    if (!entry.open) return;
    for (;;) {
      const top = this.stack.pop();
      if (top === undefined) return;
      top.open = false;
      if (top.line) {
        this.lineDepth--;
        if (top.owner) {
          this.flushCur();
          this.breakPending = false;
        } else if (this.cur !== null && this.cur.cells === null) {
          // Text after a nested element ends goes to a new line with the parent's prefix.
          this.breakPending = true;
        }
      }
      if (top === entry) return;
    }
  }

  /** Closes the nearest open element with a tag in `targets`, unless an element in `stops` comes first. */
  private closeNearest(targets: ReadonlySet<string>, stops: ReadonlySet<string>): void {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const e = this.stack[i] as Entry;
      if (targets.has(e.tag)) return this.close(e);
      if (stops.has(e.tag)) return;
    }
  }

  private impliedCloses(tag: string): void {
    if (tag === "li") this.closeNearest(LI, LIST_SCOPE);
    else if (tag === "dt" || tag === "dd") this.closeNearest(DT_DD, DL_SCOPE);
    else if (tag === "tr") this.closeNearest(TR, TABLE_SCOPE);
    else if (tag === "td" || tag === "th") this.closeNearest(CELLS, ROW_SCOPE);
    if (CLOSES_P.has(tag)) this.closeNearest(P, MARKERS);
    if (HEADINGS.has(tag)) {
      const top = this.stack.at(-1);
      if (top && HEADINGS.has(top.tag)) this.close(top);
    }
  }

  private lineStart(e: Element, tag: string): void {
    if (this.mode !== MODE_TEXT) return;
    this.impliedCloses(tag);
    const entry: Entry = { tag, line: true, owner: false, open: true };
    if (tag === "li" || tag === "tr") {
      // A nested li or tr ends the open line and starts its own.
      this.flushCur();
      this.flushLoose();
      entry.owner = true;
      this.cur = { prefix: PREFIX.get(tag) ?? "", text: "", cells: tag === "tr" ? [] : null };
      this.breakPending = false;
    } else if ((tag === "td" || tag === "th") && this.owner()?.tag === "tr") {
      this.cur ??= { prefix: "", text: "", cells: [] };
      this.cur.cells?.push("");
    } else if (this.lineDepth > 0) {
      // Any other nested line element joins the open line.
      if (this.cur !== null) this.addText(" ");
      this.breakPending = false;
    } else {
      this.flushLoose();
      entry.owner = true;
      this.cur = { prefix: PREFIX.get(tag) ?? "", text: "", cells: null };
      this.breakPending = false;
    }
    this.push(entry, e);
  }

  private marker(e: Element, tag: string): void {
    if (this.mode !== MODE_TEXT) return;
    this.closeNearest(P, MARKERS);
    this.push({ tag, line: false, owner: false, open: true }, e);
  }

  private lineBreak(): void {
    if (this.mode !== MODE_TEXT) return;
    if (this.lineDepth === 0) this.flushLoose();
    else this.addText(" ");
  }

  /** A line element without content (a button or a field): its own line, or a part of the open line. */
  private voidLine(prefix: string, raw: string): void {
    if (this.mode !== MODE_TEXT) return;
    const s = collapse(decodeRefs(raw)).trim();
    if (s === "") return;
    if (this.lineDepth > 0) {
      this.addText(` ${s} `);
      if (this.cur !== null && this.cur.cells === null) this.breakPending = true;
      return;
    }
    this.flushLoose();
    this.emit(prefix, s);
  }

  private input(e: Element): void {
    const type = (e.getAttribute("type") ?? "text").trim().toLowerCase();
    if (type === "hidden") return;
    if (type === "submit" || type === "button") {
      const value = e.getAttribute("value");
      if (value !== null) this.voidLine("Button: ", value);
      return;
    }
    const placeholder = e.getAttribute("placeholder");
    if (placeholder !== null) this.voidLine("Field: ", placeholder);
  }

  private link(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const href = linkUrl(decodeRefs(e.getAttribute("href") ?? ""));
    if (href === null) return;
    try {
      e.onEndTag(() => {
        const target = this.lineDepth === 0 ? this.loose : (this.cur?.cells?.at(-1) ?? this.cur?.text ?? "");
        if (!target.trimEnd().endsWith(href)) this.addText(` (${href})`);
      });
    } catch {
      // A self-closing <a/> has no text to follow.
    }
  }

  /**
   * A link to another card (4.11): ` (kartka:<id>)` or ` (kartka:<id>#<row>)` after its text, when the href as
   * written, trimmed, is a whole `kartka:` link. Like the edge scan, it decodes no character references.
   */
  private kartkaLink(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const link = parseKartkaLink(e.getAttribute("href") ?? "");
    if (link === null) return;
    const ref = `kartka:${link.id}${link.row === null ? "" : `#${link.row}`}`;
    try {
      e.onEndTag(() => {
        const target = this.lineDepth === 0 ? this.loose : (this.cur?.cells?.at(-1) ?? this.cur?.text ?? "");
        if (!target.trimEnd().endsWith(ref)) this.addText(` (${ref})`);
      });
    } catch {
      // A self-closing <a/> has no text to follow.
    }
  }

  private image(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const alt = collapse(decodeRefs(e.getAttribute("alt") ?? "")).trim();
    if (alt === "") return;
    const src = imageSrc(decodeRefs(e.getAttribute("src") ?? ""));
    this.addText(` Image: ${cutText(alt, 300)}${src !== null ? ` (${src})` : ""} `);
  }

  // --- head ---------------------------------------------------------------------------------------------

  private title(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const first = !this.titleSeen;
    this.titleSeen = true;
    this.mode = first ? MODE_TITLE : MODE_SKIP;
    try {
      e.onEndTag(() => {
        this.mode = MODE_TEXT;
      });
    } catch {
      this.mode = MODE_TEXT;
    }
  }

  private meta(e: Element): void {
    const name = (e.getAttribute("name") ?? "").trim().toLowerCase();
    if (name === "description" && this.descriptionRaw === null) this.descriptionRaw = e.getAttribute("content") ?? "";
    // The first kartka-reach meta counts, as written (4.11 item 2). Only the publish extract gives it.
    else if (name === "kartka-reach" && this.reachRaw === null) this.reachRaw = e.getAttribute("content") ?? "";
  }

  /** The card's reach meta (4.11 item 2): "view", "data", or null. */
  reach(): Reach | null {
    return reachOf(this.reachRaw);
  }

  // --- scripts: islands and notes -------------------------------------------------------------------

  private script(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const kind = scriptKind(e);
    if (kind === "island") {
      this.mode = MODE_ISLAND;
      this.islands.start(e.getAttribute("id") ?? "");
    } else if (kind === "notes") this.mode = MODE_NOTES;
    else this.mode = MODE_SKIP;
    try {
      e.onEndTag(() => this.endScript());
    } catch {
      this.endScript();
    }
  }

  private endScript(): void {
    if (this.mode === MODE_ISLAND) this.islands.end();
    else if (this.mode === MODE_NOTES) this.notes.end();
    this.mode = MODE_TEXT;
  }

  // --- the end ------------------------------------------------------------------------------------------

  private end(): void {
    if (this.node !== "") {
      const raw = this.node;
      this.node = "";
      if (this.mode === MODE_TEXT) this.addNode(collapse(decodeRefs(raw)));
    }
    // A script without its end tag runs to the end of the document.
    if (this.mode === MODE_ISLAND || this.mode === MODE_NOTES) this.endScript();
    this.flushCur();
    this.flushLoose();
  }

  result(): Extract {
    return {
      v: EXTRACT_VERSION,
      title: oneLine(decodeRefs(cutText(this.titleRaw, TITLE_RAW_MAX)), L.titleChars),
      description: oneLine(decodeRefs(this.descriptionRaw ?? ""), L.descriptionChars),
      lines: this.lines,
      lineTotal: this.lineTotal,
      notes: this.notes.view(),
      islands: this.islands.kept,
      skipped: this.islands.skipped,
    };
  }
}
