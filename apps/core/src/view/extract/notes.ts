// The author's notes (data-k-notes scripts) in the extract: raw for the publish's `{{` check, and the view's form,
// escaped and capped.

import { cutText, escapeInline, stripControls } from "../markdown.ts";
import { EXTRACT_LIMITS as L } from "./model.ts";

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** Raw notes that the view reads, in both modes; see TITLE_RAW_MAX in collector.ts. */
const NOTES_RAW_VIEW_MAX = 8 * L.notesChars;

const LINE_SPLIT_RE = /\r\n|[\n\r\u2028\u2029]/;
/** A notes line that could make a heading, a fence line (ours, or a `~~~` code fence) or a setext underline. */
const NOTES_ESCAPE_RE = /^(?:#|-----|~~~|[=\-\s]+$)/;

/**
 * Controls out, a backslash before inline syntax (as mdValue: no link, image, HTML or code) and where a line could
 * make markdown structure, blank runs as one, cut at notesChars. Lists and emphasis stay.
 */
function processNotes(raw: string): string {
  const out: string[] = [];
  let size = 0;
  let blank = false;
  for (const line of raw.split(LINE_SPLIT_RE)) {
    // Controls go first, so that a zero-width character cannot hide a "#" at the start.
    const t = stripControls(line);
    const body = t.trimStart();
    if (body === "") {
      if (out.length > 0) blank = true;
      continue;
    }
    if (blank) {
      out.push("");
      size += 1;
      blank = false;
    }
    const lead = t.slice(0, t.length - body.length);
    const s = `${lead}${NOTES_ESCAPE_RE.test(body) ? "\\" : ""}${escapeInline(body)}`;
    out.push(s);
    size += s.length + 1;
    if (size > L.notesChars) break;
  }
  const notes = out.join("\n");
  return notes.length > L.notesChars ? `${cutText(notes, L.notesChars)}…` : notes;
}

/** The author's notes: every data-k-notes script, raw for the publish's `{{` check, and the view's form. */
export class Notes {
  private readonly parts: string[] = [];
  private buf = "";
  private rawSize = 0;

  private readonly publish: boolean;

  constructor(publish: boolean) {
    this.publish = publish;
  }

  text(chunk: string): void {
    if (this.publish) this.buf += chunk;
    else if (this.rawSize <= NOTES_RAW_VIEW_MAX) {
      const part = chunk.slice(0, NOTES_RAW_VIEW_MAX + 1 - this.rawSize);
      this.buf += part;
      this.rawSize += part.length;
    }
  }

  /** The end tag of a notes script, or the end of the document. */
  end(): void {
    this.parts.push(this.buf);
    this.buf = "";
  }

  /** Every notes block, joined by a blank line. */
  raw(): string {
    return this.parts.join("\n\n");
  }

  /** The view's notes: the first NOTES_RAW_VIEW_MAX units of the joined notes, the same in both modes. */
  view(): string {
    return processNotes(cutText(this.raw(), NOTES_RAW_VIEW_MAX));
  }
}
